use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::config::GlobalHotkeyConfig;
use crate::locale::{format_i18n, format_i18n_param};

/// 单项系统全局热键注册状态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalHotkeyEntryStatus {
    pub action: String,
    pub combo: String,
    pub registered: bool,
    pub conflict: bool,
    pub error: Option<String>,
}

/// 录制阶段单次热键探测结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalHotkeyProbeResult {
    pub combo: String,
    pub available: bool,
    pub conflict: bool,
    pub reason: Option<String>,
}

const MOD_ALT_BIT: u32 = 0x0001;
const MOD_CTRL_BIT: u32 = 0x0002;
const MOD_SHIFT_BIT: u32 = 0x0004;
const MOD_NOREPEAT_BIT: u32 = 0x4000;

/// 当主键为非功能键/非媒体键时，强制要求至少包含 `Ctrl`、`Alt` 或 `Shift` 修饰键。
pub fn parse_hotkey_combo(combo: &str) -> Result<(u32, u32), String> {
    parse_hotkey_combo_with_repeat(combo, false)
}

/// 音量类动作需允许长按连续触发，因此按 `allow_repeat` 决定是否省略 `MOD_NOREPEAT`。
pub fn parse_hotkey_combo_with_repeat(combo: &str, allow_repeat: bool) -> Result<(u32, u32), String> {
    let trimmed = combo.trim();
    if trimmed.is_empty() {
        return Err(format_i18n("hotkeyEmpty"));
    }

    let mut mods: u32 = 0;
    let mut main_key: Option<&str> = None;

    for raw_part in trimmed.split('+') {
        let part = raw_part.trim();
        if part.is_empty() {
            return Err(format_i18n_param("hotkeyInvalidFormat", "detail", combo));
        }
        if part.eq_ignore_ascii_case("Ctrl") || part.eq_ignore_ascii_case("Control") {
            mods |= MOD_CTRL_BIT;
        } else if part.eq_ignore_ascii_case("Alt") {
            mods |= MOD_ALT_BIT;
        } else if part.eq_ignore_ascii_case("Shift") {
            mods |= MOD_SHIFT_BIT;
        } else if main_key.is_some() {
            return Err(format_i18n_param("hotkeyMultipleMain", "detail", combo));
        } else {
            main_key = Some(part);
        }
    }

    let key = main_key.ok_or_else(|| format_i18n_param("hotkeyMissingMain", "detail", combo))?;
    let (vk, allow_without_mod) = parse_main_key_vk(key)?;

    if mods == 0 && !allow_without_mod {
        return Err(format_i18n("hotkeyNeedModifier"));
    }

    let final_mods = if allow_repeat {
        mods
    } else {
        mods | MOD_NOREPEAT_BIT
    };
    Ok((final_mods, vk))
}

fn parse_main_key_vk(key: &str) -> Result<(u32, bool), String> {
    let upper = key.trim().to_ascii_uppercase();
    if upper.len() == 1 {
        let ch = upper.as_bytes()[0];
        if ch.is_ascii_uppercase() || ch.is_ascii_digit() {
            return Ok((ch as u32, false));
        }
    }

    if let Some(rest) = upper.strip_prefix('F') {
        if let Ok(num) = rest.parse::<u32>() {
            if (1..=12).contains(&num) {
                return Ok((0x70 + (num - 1), true));
            }
        }
    }

    match upper.as_str() {
        "SPACE" => Ok((0x20, false)),
        "LEFT" => Ok((0x25, false)),
        "UP" => Ok((0x26, false)),
        "RIGHT" => Ok((0x27, false)),
        "DOWN" => Ok((0x28, false)),
        "HOME" => Ok((0x24, false)),
        "END" => Ok((0x23, false)),
        "PAGEUP" => Ok((0x21, false)),
        "PAGEDOWN" => Ok((0x22, false)),
        "MEDIAPLAYPAUSE" => Ok((0xB3, true)),
        "MEDIANEXTTRACK" => Ok((0xB0, true)),
        "MEDIAPREVTRACK" => Ok((0xB1, true)),
        "MEDIASTOP" => Ok((0xB2, true)),
        _ => Err(format_i18n_param("hotkeyUnsupportedKey", "detail", key)),
    }
}

fn build_action_entries(config: &GlobalHotkeyConfig) -> [(&'static str, i32, &str, bool); 8] {
    [
        ("playPause", 1, config.play_pause.as_str(), false),
        ("previous", 2, config.previous.as_str(), false),
        ("next", 3, config.next.as_str(), false),
        ("volumeUp", 4, config.volume_up.as_str(), true),
        ("volumeDown", 5, config.volume_down.as_str(), true),
        ("toggleMute", 6, config.toggle_mute.as_str(), false),
        ("abRepeat", 7, config.ab_repeat.as_str(), false),
        ("toggleLyric", 8, config.toggle_lyric.as_str(), false),
    ]
}

#[cfg(target_os = "windows")]
mod imp {
    use super::*;
    use std::collections::{HashMap, HashSet, VecDeque};
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::{mpsc, Arc};
    use parking_lot::Mutex;
    use windows::Win32::Foundation::{LPARAM, WPARAM};
    use windows::Win32::System::Threading::GetCurrentThreadId;
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        RegisterHotKey, UnregisterHotKey, HOT_KEY_MODIFIERS,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetMessageW, PeekMessageW, PostThreadMessageW, MSG, PM_NOREMOVE, WM_APP, WM_HOTKEY,
        WM_QUIT, WM_USER,
    };

    const WM_APP_SYNC: u32 = WM_APP + 1;
    const WM_APP_PROBE: u32 = WM_APP + 2;
    const PROBE_HOTKEY_ID: i32 = 99;
    const WIN32_ERROR_HOTKEY_ALREADY_REGISTERED: u32 = 1409;

    fn classify_register_hotkey_error(err: &windows::core::Error) -> (bool, String) {
        let code = err.code().0 as u32;
        if (code & 0xFFFF) == WIN32_ERROR_HOTKEY_ALREADY_REGISTERED {
            (true, format_i18n("hotkeyOccupied"))
        } else {
            (
                false,
                format_i18n_param("hotkeyRegisterFailed", "detail", &format!("0x{code:08X}")),
            )
        }
    }

    struct SharedState {
        enabled: bool,
        suspended: bool,
        config: GlobalHotkeyConfig,
        statuses: Vec<GlobalHotkeyEntryStatus>,
        active_combos: HashSet<(u32, u32)>,
        pending_acks: Vec<mpsc::Sender<Vec<GlobalHotkeyEntryStatus>>>,
        pending_probes: VecDeque<(String, mpsc::Sender<GlobalHotkeyProbeResult>)>,
    }

    #[derive(Clone)]
    pub struct GlobalHotkeyManager {
        thread_id: Arc<AtomicU32>,
        shared: Arc<Mutex<SharedState>>,
        thread_handle: Arc<Mutex<Option<std::thread::JoinHandle<()>>>>,
    }

    impl GlobalHotkeyManager {
        pub fn new(app: AppHandle, enabled: bool, config: GlobalHotkeyConfig) -> Self {
            let shared = Arc::new(Mutex::new(SharedState {
                enabled,
                suspended: false,
                config,
                statuses: Vec::new(),
                active_combos: HashSet::new(),
                pending_acks: Vec::new(),
                pending_probes: VecDeque::new(),
            }));

            let (ready_tx, ready_rx) = mpsc::channel::<u32>();
            let shared_worker = shared.clone();

            let handle = std::thread::Builder::new()
                .name("rondo-global-hotkey".to_string())
                .spawn(move || {
                    unsafe {
                        // 强制初始化 Win32 线程消息队列，确保外部 PostThreadMessageW 立即可用
                        let mut dummy = MSG::default();
                        let _ = PeekMessageW(&mut dummy, None, WM_USER, WM_USER, PM_NOREMOVE);
                    }
                    let tid = unsafe { GetCurrentThreadId() };

                    let (initial_statuses, initial_active) = {
                        let st = shared_worker.lock();
                        apply_registrations(st.enabled && !st.suspended, &st.config)
                    };
                    {
                        let mut st = shared_worker.lock();
                        st.statuses = initial_statuses;
                        st.active_combos = initial_active;
                    }
                    let _ = ready_tx.send(tid);

                    let mut msg = MSG::default();
                    unsafe {
                        loop {
                            let ret = GetMessageW(&mut msg, None, 0, 0).0;
                            if ret <= 0 {
                                if ret < 0 {
                                    tracing::warn!("全局热键 GetMessageW 返回错误: {ret}");
                                }
                                break;
                            }
                            match msg.message {
                                WM_HOTKEY => {
                                    let is_active = {
                                        let st = shared_worker.lock();
                                        st.enabled && !st.suspended
                                    };
                                    if is_active {
                                        if let Some(action) = id_to_action(msg.wParam.0 as i32) {
                                            let _ = app.emit("player://hotkey-action", action);
                                        }
                                    }
                                }
                                WM_APP_SYNC => {
                                    let (active, cfg_snapshot, acks) = {
                                        let mut st = shared_worker.lock();
                                        (
                                            st.enabled && !st.suspended,
                                            st.config.clone(),
                                            std::mem::take(&mut st.pending_acks),
                                        )
                                    };
                                    let (statuses, active_combos) =
                                        apply_registrations(active, &cfg_snapshot);
                                    {
                                        let mut st = shared_worker.lock();
                                        st.statuses = statuses.clone();
                                        st.active_combos = active_combos;
                                    }
                                    for tx in acks {
                                        let _ = tx.send(statuses.clone());
                                    }
                                }
                                WM_APP_PROBE => loop {
                                    let next_req = shared_worker.lock().pending_probes.pop_front();
                                    let Some((combo, tx)) = next_req else {
                                        break;
                                    };
                                    let active_combos = shared_worker.lock().active_combos.clone();
                                    let result = probe_registration(&combo, &active_combos);
                                    let _ = tx.send(result);
                                },
                                _ => {}
                            }
                        }
                    }

                    unregister_all();
                })
                .expect("failed to spawn global hotkey thread");

            let thread_id = ready_rx.recv().unwrap_or(0);

            Self {
                thread_id: Arc::new(AtomicU32::new(thread_id)),
                shared,
                thread_handle: Arc::new(Mutex::new(Some(handle))),
            }
        }

        pub fn sync(&self, enabled: bool, config: GlobalHotkeyConfig) -> Vec<GlobalHotkeyEntryStatus> {
            let tid = self.thread_id.load(Ordering::Acquire);
            if tid == 0 {
                let mut st = self.shared.lock();
                st.enabled = enabled;
                st.config = config;
                return st.statuses.clone();
            }
            let (ack_tx, ack_rx) = mpsc::channel();
            {
                let mut st = self.shared.lock();
                st.enabled = enabled;
                st.config = config;
                st.pending_acks.push(ack_tx);
            }
            unsafe {
                let _ = PostThreadMessageW(tid, WM_APP_SYNC, WPARAM(0), LPARAM(0));
            }
            ack_rx
                .recv_timeout(std::time::Duration::from_millis(800))
                .unwrap_or_else(|_| self.status())
        }

        pub fn probe(&self, combo: &str) -> GlobalHotkeyProbeResult {
            let trimmed = combo.trim().to_string();
            if let Err(err) = parse_hotkey_combo(&trimmed) {
                return GlobalHotkeyProbeResult {
                    combo: trimmed,
                    available: false,
                    conflict: false,
                    reason: Some(err),
                };
            }
            let tid = self.thread_id.load(Ordering::Acquire);
            if tid == 0 {
                return GlobalHotkeyProbeResult {
                    combo: trimmed,
                    available: false,
                    conflict: false,
                    reason: Some(format_i18n("hotkeyServiceStopped")),
                };
            }
            let (ack_tx, ack_rx) = mpsc::channel();
            {
                let mut st = self.shared.lock();
                st.pending_probes.push_back((trimmed.clone(), ack_tx));
            }
            unsafe {
                let _ = PostThreadMessageW(tid, WM_APP_PROBE, WPARAM(0), LPARAM(0));
            }
            ack_rx
                .recv_timeout(std::time::Duration::from_millis(800))
                .unwrap_or(GlobalHotkeyProbeResult {
                    combo: trimmed,
                    available: false,
                    conflict: false,
                    reason: Some(format_i18n("hotkeyProbeTimeout")),
                })
        }

        pub fn set_suspended(&self, suspended: bool) -> Vec<GlobalHotkeyEntryStatus> {
            let tid = self.thread_id.load(Ordering::Acquire);
            let (ack_tx, ack_rx) = mpsc::channel();
            {
                let mut st = self.shared.lock();
                if st.suspended == suspended {
                    return st.statuses.clone();
                }
                st.suspended = suspended;
                if tid == 0 {
                    return st.statuses.clone();
                }
                st.pending_acks.push(ack_tx);
            }
            unsafe {
                let _ = PostThreadMessageW(tid, WM_APP_SYNC, WPARAM(0), LPARAM(0));
            }
            ack_rx
                .recv_timeout(std::time::Duration::from_millis(800))
                .unwrap_or_else(|_| self.status())
        }

        pub fn status(&self) -> Vec<GlobalHotkeyEntryStatus> {
            self.shared.lock().statuses.clone()
        }

        pub fn shutdown(&self) {
            let tid = self.thread_id.swap(0, Ordering::AcqRel);
            if tid != 0 {
                unsafe {
                    let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
                }
            }
            if let Some(handle) = self.thread_handle.lock().take() {
                let _ = handle.join();
            }
        }
    }

    fn id_to_action(id: i32) -> Option<&'static str> {
        match id {
            1 => Some("playPause"),
            2 => Some("previous"),
            3 => Some("next"),
            4 => Some("volumeUp"),
            5 => Some("volumeDown"),
            6 => Some("toggleMute"),
            7 => Some("abRepeat"),
            8 => Some("toggleLyric"),
            _ => None,
        }
    }

    fn unregister_all() {
        for id in 1..=8 {
            unsafe {
                let _ = UnregisterHotKey(None, id);
            }
        }
    }

    fn probe_registration(
        combo: &str,
        active_combos: &HashSet<(u32, u32)>,
    ) -> GlobalHotkeyProbeResult {
        let trimmed = combo.trim();
        match parse_hotkey_combo(trimmed) {
            Ok((mods, vk)) => {
                // 剥离 MOD_NOREPEAT 再比对，确保允许连发的音量热键与普通热键按同一键位判重
                let canonical = (mods & !MOD_NOREPEAT_BIT, vk);
                if active_combos.contains(&canonical) {
                    return GlobalHotkeyProbeResult {
                        combo: trimmed.to_string(),
                        available: true,
                        conflict: false,
                        reason: None,
                    };
                }
                let res = unsafe {
                    RegisterHotKey(None, PROBE_HOTKEY_ID, HOT_KEY_MODIFIERS(mods), vk)
                };
                match res {
                    Ok(()) => {
                        unsafe {
                            let _ = UnregisterHotKey(None, PROBE_HOTKEY_ID);
                        }
                        GlobalHotkeyProbeResult {
                            combo: trimmed.to_string(),
                            available: true,
                            conflict: false,
                            reason: None,
                        }
                    }
                    Err(err) => {
                        let (conflict, reason) = classify_register_hotkey_error(&err);
                        GlobalHotkeyProbeResult {
                            combo: trimmed.to_string(),
                            available: false,
                            conflict,
                            reason: Some(reason),
                        }
                    }
                }
            }
            Err(err) => GlobalHotkeyProbeResult {
                combo: trimmed.to_string(),
                available: false,
                conflict: false,
                reason: Some(err),
            },
        }
    }

    fn apply_registrations(
        active: bool,
        config: &GlobalHotkeyConfig,
    ) -> (Vec<GlobalHotkeyEntryStatus>, HashSet<(u32, u32)>) {
        unregister_all();
        let entries = build_action_entries(config);
        let mut results = Vec::with_capacity(entries.len());
        let mut seen_combos: HashMap<(u32, u32), &str> = HashMap::new();
        let mut active_combos: HashSet<(u32, u32)> = HashSet::new();

        for (action, id, combo, allow_repeat) in entries {
            let trimmed = combo.trim();
            if !active || trimmed.is_empty() {
                results.push(GlobalHotkeyEntryStatus {
                    action: action.to_string(),
                    combo: trimmed.to_string(),
                    registered: false,
                    conflict: false,
                    error: None,
                });
                continue;
            }

            match parse_hotkey_combo_with_repeat(trimmed, allow_repeat) {
                Ok((mods, vk)) => {
                    let canonical = (mods & !MOD_NOREPEAT_BIT, vk);
                    if let Some(prev_action) = seen_combos.get(&canonical) {
                        results.push(GlobalHotkeyEntryStatus {
                            action: action.to_string(),
                            combo: trimmed.to_string(),
                            registered: false,
                            conflict: true,
                            error: Some(format_i18n_param("hotkeyDuplicate", "action", prev_action)),
                        });
                        continue;
                    }
                    seen_combos.insert(canonical, action);

                    let res = unsafe { RegisterHotKey(None, id, HOT_KEY_MODIFIERS(mods), vk) };
                    match res {
                        Ok(()) => {
                            active_combos.insert(canonical);
                            results.push(GlobalHotkeyEntryStatus {
                                action: action.to_string(),
                                combo: trimmed.to_string(),
                                registered: true,
                                conflict: false,
                                error: None,
                            });
                        }
                        Err(err) => {
                            let (conflict, msg) = classify_register_hotkey_error(&err);
                            tracing::warn!("注册全局热键失败 ({action} = {trimmed}): {err}");
                            results.push(GlobalHotkeyEntryStatus {
                                action: action.to_string(),
                                combo: trimmed.to_string(),
                                registered: false,
                                conflict,
                                error: Some(msg),
                            });
                        }
                    }
                }
                Err(err) => results.push(GlobalHotkeyEntryStatus {
                    action: action.to_string(),
                    combo: trimmed.to_string(),
                    registered: false,
                    conflict: false,
                    error: Some(err),
                }),
            }
        }

        (results, active_combos)
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use super::*;
    use parking_lot::Mutex;

    #[derive(Clone)]
    pub struct GlobalHotkeyManager {
        statuses: Arc<Mutex<Vec<GlobalHotkeyEntryStatus>>>,
    }

    impl GlobalHotkeyManager {
        pub fn new(_app: AppHandle, _enabled: bool, config: GlobalHotkeyConfig) -> Self {
            let statuses = build_action_entries(&config)
                .into_iter()
                .map(|(action, _, combo, _)| GlobalHotkeyEntryStatus {
                    action: action.to_string(),
                    combo: combo.trim().to_string(),
                    registered: false,
                    conflict: false,
                    error: None,
                })
                .collect();
            Self {
                statuses: Arc::new(Mutex::new(statuses)),
            }
        }

        pub fn sync(&self, _enabled: bool, config: GlobalHotkeyConfig) -> Vec<GlobalHotkeyEntryStatus> {
            let next: Vec<_> = build_action_entries(&config)
                .into_iter()
                .map(|(action, _, combo, _)| GlobalHotkeyEntryStatus {
                    action: action.to_string(),
                    combo: combo.trim().to_string(),
                    registered: false,
                    conflict: false,
                    error: None,
                })
                .collect();
            *self.statuses.lock() = next.clone();
            next
        }

        pub fn probe(&self, combo: &str) -> GlobalHotkeyProbeResult {
            let trimmed = combo.trim().to_string();
            match parse_hotkey_combo(&trimmed) {
                Ok(_) => GlobalHotkeyProbeResult {
                    combo: trimmed,
                    available: true,
                    conflict: false,
                    reason: None,
                },
                Err(err) => GlobalHotkeyProbeResult {
                    combo: trimmed,
                    available: false,
                    conflict: false,
                    reason: Some(err),
                },
            }
        }

        pub fn set_suspended(&self, _suspended: bool) -> Vec<GlobalHotkeyEntryStatus> {
            self.status()
        }

        pub fn status(&self) -> Vec<GlobalHotkeyEntryStatus> {
            self.statuses.lock().clone()
        }

        pub fn shutdown(&self) {}
    }
}

pub use imp::GlobalHotkeyManager;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_hotkey_combo_valid() {
        assert_eq!(parse_hotkey_combo("Ctrl + Alt + Space"), Ok((0x4003, 0x20)));
        assert_eq!(parse_hotkey_combo("ctrl+alt+left"), Ok((0x4003, 0x25)));
        assert_eq!(parse_hotkey_combo("Shift + F9"), Ok((0x4004, 0x78)));
        assert_eq!(parse_hotkey_combo("F8"), Ok((0x4000, 0x77)));
        assert_eq!(parse_hotkey_combo("MediaPlayPause"), Ok((0x4000, 0xB3)));
        assert_eq!(parse_hotkey_combo("Ctrl + Shift + A"), Ok((0x4006, 0x41)));
        assert_eq!(parse_hotkey_combo_with_repeat("Ctrl + Alt + E", true), Ok((0x0003, 0x45)));
    }

    #[test]
    fn test_parse_hotkey_combo_rejects_unmodified_global_keys() {
        assert!(parse_hotkey_combo("Space").is_err());
        assert!(parse_hotkey_combo("Left").is_err());
        assert!(parse_hotkey_combo("A").is_err());
        assert!(parse_hotkey_combo("").is_err());
        assert!(parse_hotkey_combo("Ctrl +").is_err());
        assert!(parse_hotkey_combo("Ctrl + Alt").is_err());
        assert!(parse_hotkey_combo("Ctrl + UnknownKey").is_err());
    }
}
