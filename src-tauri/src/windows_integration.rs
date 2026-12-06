use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use parking_lot::Mutex;
use tauri::{AppHandle, Emitter, Manager};

use crate::library::db::LibraryDatabase;
use crate::library::load_thumb_cover_bytes_for_track;
use crate::library::metadata::read_embedded_cover;
use crate::library::models::Track;

const TASKBAR_THROTTLE_MS: u64 = 250;
const TASKBAR_PERMILLE_STEP: u64 = 5;
const SMTC_TIMELINE_SYNC_INTERVAL_MS: u64 = 5000;
const MAX_SMTC_COVER_BYTES: usize = 10 * 1024 * 1024;

/// 任务栏图标进度条状态模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskbarProgressMode {
    None,
    Normal,
    Paused,
}

/// 将毫秒转换为 WinRT `TimeSpan.Duration`（100 纳秒单位）。
pub fn ms_to_winrt_timespan(ms: u32) -> i64 {
    (ms as i64).saturating_mul(10_000)
}

/// 将 WinRT `TimeSpan.Duration`（100 纳秒单位）转换为毫秒（负值钳制为 `0`）。
pub fn timespan_to_ms(duration_100ns: i64) -> u32 {
    if duration_100ns <= 0 {
        return 0;
    }
    let ms = duration_100ns / 10_000;
    ms.min(u32::MAX as i64) as u32
}

/// 任务栏进度刷新节流与可见性脏标记状态。
#[derive(Debug)]
pub struct TaskbarThrottleState {
    last_mode: TaskbarProgressMode,
    last_permille: u64,
    last_sent_at: Option<Instant>,
    pub latest_mode: TaskbarProgressMode,
    pub latest_pos_ms: u32,
    pub latest_dur_ms: u32,
    pub dirty_while_hidden: bool,
}

impl Default for TaskbarThrottleState {
    fn default() -> Self {
        Self {
            last_mode: TaskbarProgressMode::None,
            last_permille: 0,
            last_sent_at: None,
            latest_mode: TaskbarProgressMode::None,
            latest_pos_ms: 0,
            latest_dur_ms: 0,
            dirty_while_hidden: false,
        }
    }
}

impl TaskbarThrottleState {
    pub fn compute_mode(is_playing: bool, has_track: bool) -> TaskbarProgressMode {
        if !has_track {
            TaskbarProgressMode::None
        } else if is_playing {
            TaskbarProgressMode::Normal
        } else {
            TaskbarProgressMode::Paused
        }
    }

    pub fn compute_permille(pos_ms: u32, dur_ms: u32) -> u64 {
        if dur_ms == 0 {
            return 0;
        }
        ((pos_ms.min(dur_ms) as u64) * 1000) / (dur_ms as u64)
    }

    /// 评估本次进度更新是否需要下发至任务栏；`force` 为 `true`（切歌/Seek/恢复显示）时绕过节流。
    pub fn should_dispatch(
        &mut self,
        mode: TaskbarProgressMode,
        pos_ms: u32,
        dur_ms: u32,
        now: Instant,
        force: bool,
    ) -> bool {
        self.latest_mode = mode;
        self.latest_pos_ms = pos_ms;
        self.latest_dur_ms = dur_ms;

        let permille = Self::compute_permille(pos_ms, dur_ms);
        if force || mode != self.last_mode {
            self.last_mode = mode;
            self.last_permille = permille;
            self.last_sent_at = Some(now);
            return true;
        }

        if mode == TaskbarProgressMode::None {
            return false;
        }

        let elapsed_ok = self
            .last_sent_at
            .map(|t| now.duration_since(t) >= Duration::from_millis(TASKBAR_THROTTLE_MS))
            .unwrap_or(true);
        let delta_ok = permille.abs_diff(self.last_permille) >= TASKBAR_PERMILLE_STEP;

        if elapsed_ok && delta_ok {
            self.last_permille = permille;
            self.last_sent_at = Some(now);
            return true;
        }

        false
    }
}

fn read_cover_file_bounded(path: &Path, max_bytes: usize) -> Option<Vec<u8>> {
    use std::io::Read;

    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > max_bytes as u64 {
        return None;
    }
    let file = std::fs::File::open(path).ok()?;
    let mut buf = Vec::with_capacity((meta.len() as usize).min(max_bytes));
    let mut limited = file.take((max_bytes + 1) as u64);
    if limited.read_to_end(&mut buf).is_err() || buf.is_empty() || buf.len() > max_bytes {
        return None;
    }
    Some(buf)
}

fn load_folder_sidecar_cover_bytes(audio_path: &Path) -> Option<Vec<u8>> {
    let parent = audio_path.parent()?;
    const SIDE_CAR_COVERS: &[&str] = &[
        "cover.jpg",
        "cover.jpeg",
        "cover.png",
        "folder.jpg",
        "folder.jpeg",
        "folder.png",
        "front.jpg",
        "front.png",
    ];
    for name in SIDE_CAR_COVERS {
        let candidate = parent.join(name);
        if let Some(bytes) = read_cover_file_bounded(&candidate, MAX_SMTC_COVER_BYTES) {
            return Some(bytes);
        }
    }
    None
}

fn load_cover_bytes_for_smtc(
    audio_path: &Path,
    custom_cover_path: Option<&Path>,
) -> Option<Vec<u8>> {
    if let Some(cover_path) = custom_cover_path {
        if let Some(bytes) = read_cover_file_bounded(cover_path, MAX_SMTC_COVER_BYTES) {
            return Some(bytes);
        }
    }
    if let Some(cover) = read_embedded_cover(audio_path) {
        if !cover.data.is_empty() && cover.data.len() <= MAX_SMTC_COVER_BYTES {
            return Some(cover.data);
        }
    }
    for ext in ["jpg", "jpeg", "png"] {
        let same_name = audio_path.with_extension(ext);
        if let Some(bytes) = read_cover_file_bounded(&same_name, MAX_SMTC_COVER_BYTES) {
            return Some(bytes);
        }
    }
    load_folder_sidecar_cover_bytes(audio_path)
}

#[cfg(target_os = "windows")]
mod imp {
    use super::*;
    use std::cell::RefCell;
    use std::ffi::c_void;
    use std::sync::mpsc::{self, Sender};
    use std::sync::Weak;
    use windows::core::{factory, w, HSTRING};
    use windows::Foundation::{TimeSpan, TypedEventHandler};
    use windows::Media::{
        MediaPlaybackStatus, MediaPlaybackType, PlaybackPositionChangeRequestedEventArgs,
        SystemMediaTransportControls, SystemMediaTransportControlsButton,
        SystemMediaTransportControlsButtonPressedEventArgs,
        SystemMediaTransportControlsTimelineProperties,
    };
    use windows::Storage::Streams::{
        DataWriter, InMemoryRandomAccessStream, RandomAccessStreamReference,
    };
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Threading::GetCurrentThreadId;
    use windows::Win32::System::WinRT::ISystemMediaTransportControlsInterop;
    use windows::Win32::UI::Shell::{
        DefSubclassProc, GetWindowSubclass, ITaskbarList3, RemoveWindowSubclass, SetWindowSubclass,
        TaskbarList, TBPF_NOPROGRESS, TBPF_NORMAL, TBPF_PAUSED,
    };
    use windows::Win32::UI::WindowsAndMessaging::{RegisterWindowMessageW, WM_NCDESTROY};

    const TASKBAR_SUBCLASS_ID: usize = 0x524F_4E44;

    thread_local! {
        static TASKBAR_LIST: RefCell<Option<ITaskbarList3>> = const { RefCell::new(None) };
    }

    struct ComMtaGuard(bool);

    impl Drop for ComMtaGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    struct TaskbarSubclassCtx {
        msg_id: u32,
        manager: Weak<WindowsIntegrationManager>,
    }

    enum SmtcCmd {
        UpdateMetadata {
            track_id: Option<i64>,
            title: String,
            artist: String,
            album: String,
            file_path: Option<PathBuf>,
            custom_cover_path: Option<PathBuf>,
        },
        UpdatePlaybackStatus {
            is_playing: bool,
            has_track: bool,
        },
        UpdateTimeline {
            position_ms: u32,
            duration_ms: u32,
        },
        Shutdown,
    }

    #[derive(Default)]
    struct IntegrationRuntime {
        taskbar: TaskbarThrottleState,
        last_smtc_status: Option<(bool, bool)>,
        last_smtc_timeline_at: Option<Instant>,
    }

    pub struct WindowsIntegrationManager {
        app: AppHandle,
        main_hwnd: isize,
        main_thread_id: u32,
        runtime: Mutex<IntegrationRuntime>,
        smtc_tx: Mutex<Option<Sender<SmtcCmd>>>,
        smtc_thread: Mutex<Option<std::thread::JoinHandle<()>>>,
    }

    impl WindowsIntegrationManager {
        pub fn new(
            app: AppHandle,
            db: Arc<LibraryDatabase>,
            covers_cache_dir: PathBuf,
        ) -> Arc<Self> {
            let main_hwnd_val = app
                .get_webview_window("main")
                .and_then(|w| w.hwnd().ok())
                .map(|h| h.0 as isize)
                .unwrap_or(0);
            let main_thread_id = unsafe { GetCurrentThreadId() };

            let (tx, rx) = mpsc::channel::<SmtcCmd>();
            let app_for_smtc = app.clone();

            let handle = if main_hwnd_val != 0 {
                Some(
                    std::thread::Builder::new()
                        .name("rondo-smtc-worker".to_string())
                        .spawn(move || {
                            run_smtc_worker(app_for_smtc, main_hwnd_val, db, covers_cache_dir, rx);
                        })
                        .expect("failed to spawn SMTC worker thread"),
                )
            } else {
                None
            };

            let mgr = Arc::new(Self {
                app,
                main_hwnd: main_hwnd_val,
                main_thread_id,
                runtime: Mutex::new(IntegrationRuntime::default()),
                smtc_tx: Mutex::new(if main_hwnd_val != 0 { Some(tx) } else { None }),
                smtc_thread: Mutex::new(handle),
            });

            if main_hwnd_val != 0 {
                install_taskbar_subclass(HWND(main_hwnd_val as *mut c_void), Arc::downgrade(&mgr));
            }

            mgr
        }

        fn send_smtc(&self, cmd: SmtcCmd) {
            if let Some(ref tx) = *self.smtc_tx.lock() {
                let _ = tx.send(cmd);
            }
        }

        fn dispatch_taskbar_update(&self, mode: TaskbarProgressMode, pos_ms: u32, dur_ms: u32) {
            let is_visible = self
                .app
                .get_webview_window("main")
                .and_then(|w| w.is_visible().ok())
                .unwrap_or(false);

            if !is_visible {
                let mut rt = self.runtime.lock();
                rt.taskbar.latest_mode = mode;
                rt.taskbar.latest_pos_ms = pos_ms;
                rt.taskbar.latest_dur_ms = dur_ms;
                rt.taskbar.dirty_while_hidden = true;
                return;
            }

            let app_clone = self.app.clone();
            let _ = self.app.run_on_main_thread(move || {
                apply_taskbar_progress_on_main_thread(&app_clone, mode, pos_ms, dur_ms);
            });
        }

        fn resolve_media_texts(&self) -> crate::locale::MediaLocaleTexts {
            self.app
                .try_state::<crate::locale::LocaleTextsState>()
                .map(|s| s.snapshot().media)
                .unwrap_or_else(|| crate::locale::BackendLocaleTexts::default().media)
        }

        fn localize_meta_field(raw: &str, sentinels: &[&str], fallback: &str) -> String {
            let trimmed = raw.trim();
            if trimmed.is_empty() || sentinels.contains(&trimmed) {
                fallback.to_string()
            } else {
                raw.to_string()
            }
        }

        pub fn on_track_changed(
            &self,
            track: &Track,
            position_ms: u32,
            duration_ms: u32,
            is_playing: bool,
            custom_cover_path: Option<PathBuf>,
        ) {
            let media = self.resolve_media_texts();
            self.send_smtc(SmtcCmd::UpdateMetadata {
                track_id: Some(track.id),
                title: Self::localize_meta_field(
                    &track.title,
                    &["未知歌曲", "Unknown Track"],
                    &media.unknown_track,
                ),
                artist: Self::localize_meta_field(
                    &track.artist,
                    &["未知艺术家", "Unknown Artist"],
                    &media.unknown_artist,
                ),
                album: Self::localize_meta_field(
                    &track.album,
                    &["未知专辑", "Unknown Album"],
                    &media.unknown_album,
                ),
                file_path: Some(PathBuf::from(&track.file_path)),
                custom_cover_path,
            });
            let mode = TaskbarThrottleState::compute_mode(is_playing, true);
            let now = Instant::now();
            let should_dispatch_taskbar = {
                let mut rt = self.runtime.lock();
                rt.last_smtc_status = Some((is_playing, true));
                rt.last_smtc_timeline_at = Some(now);
                rt.taskbar.should_dispatch(mode, position_ms, duration_ms, now, true)
            };
            self.send_smtc(SmtcCmd::UpdatePlaybackStatus {
                is_playing,
                has_track: true,
            });
            self.send_smtc(SmtcCmd::UpdateTimeline {
                position_ms,
                duration_ms,
            });
            if should_dispatch_taskbar {
                self.dispatch_taskbar_update(mode, position_ms, duration_ms);
            }
        }

        pub fn on_raw_track_changed(
            &self,
            file_path: &str,
            position_ms: u32,
            duration_ms: u32,
            is_playing: bool,
        ) {
            let media = self.resolve_media_texts();
            let title = Path::new(file_path)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(&media.unknown_track)
                .to_string();
            self.send_smtc(SmtcCmd::UpdateMetadata {
                track_id: None,
                title,
                artist: media.unknown_artist,
                album: media.unknown_album,
                file_path: Some(PathBuf::from(file_path)),
                custom_cover_path: None,
            });
            let mode = TaskbarThrottleState::compute_mode(is_playing, true);
            let now = Instant::now();
            let should_dispatch_taskbar = {
                let mut rt = self.runtime.lock();
                rt.last_smtc_status = Some((is_playing, true));
                rt.last_smtc_timeline_at = Some(now);
                rt.taskbar.should_dispatch(mode, position_ms, duration_ms, now, true)
            };
            self.send_smtc(SmtcCmd::UpdatePlaybackStatus {
                is_playing,
                has_track: true,
            });
            self.send_smtc(SmtcCmd::UpdateTimeline {
                position_ms,
                duration_ms,
            });
            if should_dispatch_taskbar {
                self.dispatch_taskbar_update(mode, position_ms, duration_ms);
            }
        }

        pub fn on_cover_updated(&self, track: &Track, custom_cover_path: Option<PathBuf>) {
            let media = self.resolve_media_texts();
            self.send_smtc(SmtcCmd::UpdateMetadata {
                track_id: Some(track.id),
                title: Self::localize_meta_field(
                    &track.title,
                    &["未知歌曲", "Unknown Track"],
                    &media.unknown_track,
                ),
                artist: Self::localize_meta_field(
                    &track.artist,
                    &["未知艺术家", "Unknown Artist"],
                    &media.unknown_artist,
                ),
                album: Self::localize_meta_field(
                    &track.album,
                    &["未知专辑", "Unknown Album"],
                    &media.unknown_album,
                ),
                file_path: Some(PathBuf::from(&track.file_path)),
                custom_cover_path,
            });
        }

        pub fn on_playback_state_changed(
            &self,
            is_playing: bool,
            has_track: bool,
            position_ms: u32,
            duration_ms: u32,
        ) {
            let mode = TaskbarThrottleState::compute_mode(is_playing, has_track);
            let now = Instant::now();
            let should_dispatch_taskbar = {
                let mut rt = self.runtime.lock();
                rt.last_smtc_status = Some((is_playing, has_track));
                rt.last_smtc_timeline_at = Some(now);
                rt.taskbar.should_dispatch(mode, position_ms, duration_ms, now, true)
            };
            self.send_smtc(SmtcCmd::UpdatePlaybackStatus {
                is_playing,
                has_track,
            });
            self.send_smtc(SmtcCmd::UpdateTimeline {
                position_ms,
                duration_ms,
            });
            if should_dispatch_taskbar {
                self.dispatch_taskbar_update(mode, position_ms, duration_ms);
            }
        }

        pub fn on_seek(
            &self,
            is_playing: bool,
            has_track: bool,
            position_ms: u32,
            duration_ms: u32,
        ) {
            let mode = TaskbarThrottleState::compute_mode(is_playing, has_track);
            let now = Instant::now();
            let should_dispatch_taskbar = {
                let mut rt = self.runtime.lock();
                rt.last_smtc_timeline_at = Some(now);
                rt.taskbar.should_dispatch(mode, position_ms, duration_ms, now, true)
            };
            self.send_smtc(SmtcCmd::UpdateTimeline {
                position_ms,
                duration_ms,
            });
            if should_dispatch_taskbar {
                self.dispatch_taskbar_update(mode, position_ms, duration_ms);
            }
        }

        pub fn on_realtime_tick(
            &self,
            is_playing: bool,
            has_track: bool,
            position_ms: u32,
            duration_ms: u32,
        ) {
            let mode = TaskbarThrottleState::compute_mode(is_playing, has_track);
            let now = Instant::now();
            let (should_dispatch_taskbar, should_send_status, should_send_timeline) = {
                let mut rt = self.runtime.lock();
                let dispatch_tb = rt.taskbar.should_dispatch(mode, position_ms, duration_ms, now, false);
                let send_status = if rt.last_smtc_status != Some((is_playing, has_track)) {
                    rt.last_smtc_status = Some((is_playing, has_track));
                    true
                } else {
                    false
                };
                let send_tl = if is_playing && has_track {
                    let elapsed_ok = rt
                        .last_smtc_timeline_at
                        .map(|t| now.duration_since(t) >= Duration::from_millis(SMTC_TIMELINE_SYNC_INTERVAL_MS))
                        .unwrap_or(true);
                    if elapsed_ok {
                        rt.last_smtc_timeline_at = Some(now);
                        true
                    } else {
                        false
                    }
                } else {
                    false
                };
                (dispatch_tb, send_status, send_tl)
            };

            if should_dispatch_taskbar {
                self.dispatch_taskbar_update(mode, position_ms, duration_ms);
            }
            if should_send_status {
                self.send_smtc(SmtcCmd::UpdatePlaybackStatus {
                    is_playing,
                    has_track,
                });
            }
            if should_send_timeline {
                self.send_smtc(SmtcCmd::UpdateTimeline {
                    position_ms,
                    duration_ms,
                });
            }
        }

        pub fn resync_taskbar(&self) {
            let (mode, pos_ms, dur_ms) = {
                let mut rt = self.runtime.lock();
                rt.taskbar.dirty_while_hidden = false;
                (rt.taskbar.latest_mode, rt.taskbar.latest_pos_ms, rt.taskbar.latest_dur_ms)
            };
            let app_clone = self.app.clone();
            let _ = self.app.run_on_main_thread(move || {
                apply_taskbar_progress_on_main_thread(&app_clone, mode, pos_ms, dur_ms);
            });
        }

        pub fn resync_taskbar_if_dirty(&self) {
            let snapshot = {
                let mut rt = self.runtime.lock();
                if !rt.taskbar.dirty_while_hidden {
                    None
                } else {
                    rt.taskbar.dirty_while_hidden = false;
                    Some((rt.taskbar.latest_mode, rt.taskbar.latest_pos_ms, rt.taskbar.latest_dur_ms))
                }
            };
            if let Some((mode, pos_ms, dur_ms)) = snapshot {
                let app_clone = self.app.clone();
                let _ = self.app.run_on_main_thread(move || {
                    apply_taskbar_progress_on_main_thread(&app_clone, mode, pos_ms, dur_ms);
                });
            }
        }

        pub fn shutdown(&self) {
            if let Some(tx) = self.smtc_tx.lock().take() {
                let _ = tx.send(SmtcCmd::Shutdown);
            }
            if let Some(handle) = self.smtc_thread.lock().take() {
                let _ = handle.join();
            }

            let hwnd_val = self.main_hwnd;
            let current_tid = unsafe { GetCurrentThreadId() };
            if current_tid == self.main_thread_id {
                cleanup_taskbar_on_main_thread(hwnd_val);
            } else {
                let _ = self.app.run_on_main_thread(move || {
                    cleanup_taskbar_on_main_thread(hwnd_val);
                });
            }
        }
    }

    fn cleanup_taskbar_on_main_thread(main_hwnd_val: isize) {
        TASKBAR_LIST.with(|cell| {
            *cell.borrow_mut() = None;
        });
        if main_hwnd_val != 0 {
            remove_taskbar_subclass(HWND(main_hwnd_val as *mut c_void));
        }
    }

    fn install_taskbar_subclass(hwnd: HWND, manager: Weak<WindowsIntegrationManager>) {
        let msg_id = unsafe { RegisterWindowMessageW(w!("TaskbarButtonCreated")) };
        if msg_id == 0 {
            return;
        }
        let ctx = Box::into_raw(Box::new(TaskbarSubclassCtx { msg_id, manager }));
        let ok = unsafe {
            SetWindowSubclass(
                hwnd,
                Some(taskbar_subclass_proc),
                TASKBAR_SUBCLASS_ID,
                ctx as usize,
            )
        };
        if !ok.as_bool() {
            unsafe {
                drop(Box::from_raw(ctx));
            }
        }
    }

    fn remove_taskbar_subclass(hwnd: HWND) {
        let mut ref_data = 0usize;
        unsafe {
            if GetWindowSubclass(
                hwnd,
                Some(taskbar_subclass_proc),
                TASKBAR_SUBCLASS_ID,
                Some(&mut ref_data),
            )
            .as_bool()
            {
                if RemoveWindowSubclass(hwnd, Some(taskbar_subclass_proc), TASKBAR_SUBCLASS_ID)
                    .as_bool()
                    && ref_data != 0
                {
                    drop(Box::from_raw(ref_data as *mut TaskbarSubclassCtx));
                }
            }
        }
    }

    unsafe extern "system" fn taskbar_subclass_proc(
        hwnd: HWND,
        umsg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _uid_subclass: usize,
        dw_ref_data: usize,
    ) -> LRESULT {
        if dw_ref_data != 0 {
            let ctx = &*(dw_ref_data as *const TaskbarSubclassCtx);
            if umsg == ctx.msg_id {
                TASKBAR_LIST.with(|cell| {
                    *cell.borrow_mut() = None;
                });
                if let Some(mgr) = ctx.manager.upgrade() {
                    let (mode, pos_ms, dur_ms) = {
                        let mut rt = mgr.runtime.lock();
                        rt.taskbar.dirty_while_hidden = false;
                        (rt.taskbar.latest_mode, rt.taskbar.latest_pos_ms, rt.taskbar.latest_dur_ms)
                    };
                    apply_taskbar_progress_to_hwnd(hwnd, mode, pos_ms, dur_ms);
                }
            } else if umsg == WM_NCDESTROY {
                remove_taskbar_subclass(hwnd);
            }
        }
        DefSubclassProc(hwnd, umsg, wparam, lparam)
    }

    fn apply_taskbar_progress_on_main_thread(
        app: &AppHandle,
        mode: TaskbarProgressMode,
        pos_ms: u32,
        dur_ms: u32,
    ) {
        let Some(win) = app.get_webview_window("main") else {
            return;
        };
        if !win.is_visible().unwrap_or(false) {
            return;
        }
        let Ok(raw_hwnd) = win.hwnd() else {
            return;
        };
        apply_taskbar_progress_to_hwnd(HWND(raw_hwnd.0 as *mut c_void), mode, pos_ms, dur_ms);
    }

    fn apply_taskbar_progress_to_hwnd(
        hwnd: HWND,
        mode: TaskbarProgressMode,
        pos_ms: u32,
        dur_ms: u32,
    ) {
        TASKBAR_LIST.with(|cell| {
            let mut slot = cell.borrow_mut();
            if slot.is_none() {
                unsafe {
                    if let Ok(list) =
                        CoCreateInstance::<_, ITaskbarList3>(&TaskbarList, None, CLSCTX_INPROC_SERVER)
                    {
                        if list.HrInit().is_ok() {
                            *slot = Some(list);
                        }
                    }
                }
            }

            let failed = if let Some(ref tb) = *slot {
                unsafe {
                    match mode {
                        TaskbarProgressMode::None => tb.SetProgressState(hwnd, TBPF_NOPROGRESS).is_err(),
                        TaskbarProgressMode::Normal => {
                            let total = (dur_ms as u64).max(1);
                            let completed = (pos_ms as u64).min(total);
                            tb.SetProgressState(hwnd, TBPF_NORMAL).is_err()
                                || tb.SetProgressValue(hwnd, completed, total).is_err()
                        }
                        TaskbarProgressMode::Paused => {
                            let total = (dur_ms as u64).max(1);
                            let completed = (pos_ms as u64).min(total);
                            tb.SetProgressState(hwnd, TBPF_PAUSED).is_err()
                                || tb.SetProgressValue(hwnd, completed, total).is_err()
                        }
                    }
                }
            } else {
                false
            };

            if failed {
                *slot = None;
            }
        });
    }

    fn run_smtc_worker(
        app: AppHandle,
        main_hwnd_val: isize,
        db: Arc<LibraryDatabase>,
        covers_cache_dir: PathBuf,
        rx: mpsc::Receiver<SmtcCmd>,
    ) {
        let com_hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if com_hr.is_err() {
            tracing::warn!("SMTC 工作线程 COM MTA 初始化失败: {:?}", com_hr);
        }
        // 必须在任何 WinRT/COM 对象之前构造，保证逆序析构时先释放 smtc 再 CoUninitialize
        let _com_guard = ComMtaGuard(com_hr.is_ok());

        let smtc_res: windows::core::Result<SystemMediaTransportControls> = unsafe {
            factory::<SystemMediaTransportControls, ISystemMediaTransportControlsInterop>()
                .and_then(|interop| interop.GetForWindow(HWND(main_hwnd_val as *mut c_void)))
        };

        let smtc = match smtc_res {
            Ok(ctrl) => ctrl,
            Err(err) => {
                tracing::warn!("获取 Windows SMTC 实例失败: {err}");
                return;
            }
        };

        let _ = smtc.SetIsEnabled(true);
        let _ = smtc.SetIsPlayEnabled(true);
        let _ = smtc.SetIsPauseEnabled(true);
        let _ = smtc.SetIsStopEnabled(true);
        let _ = smtc.SetIsNextEnabled(true);
        let _ = smtc.SetIsPreviousEnabled(true);
        let _ = smtc.SetPlaybackStatus(MediaPlaybackStatus::Closed);

        let app_btn = app.clone();
        let btn_token = smtc
            .ButtonPressed(&TypedEventHandler::<
                SystemMediaTransportControls,
                SystemMediaTransportControlsButtonPressedEventArgs,
            >::new(move |_sender, args| {
                if let Some(args) = args {
                    if let Ok(button) = args.Button() {
                        let action = match button {
                            SystemMediaTransportControlsButton::Play => Some("play"),
                            SystemMediaTransportControlsButton::Pause => Some("pause"),
                            SystemMediaTransportControlsButton::Stop => Some("stop"),
                            SystemMediaTransportControlsButton::Next => Some("next"),
                            SystemMediaTransportControlsButton::Previous => Some("previous"),
                            _ => None,
                        };
                        if let Some(act) = action {
                            let _ = app_btn.emit("player://smtc-action", act);
                        }
                    }
                }
                Ok(())
            }))
            .ok();

        let app_seek = app.clone();
        let pos_token = smtc
            .PlaybackPositionChangeRequested(&TypedEventHandler::<
                SystemMediaTransportControls,
                PlaybackPositionChangeRequestedEventArgs,
            >::new(move |_sender, args| {
                if let Some(args) = args {
                    if let Ok(ts) = args.RequestedPlaybackPosition() {
                        let target_ms = timespan_to_ms(ts.Duration);
                        let _ = app_seek.emit("player://smtc-seek", target_ms);
                    }
                }
                Ok(())
            }))
            .ok();

        while let Ok(cmd) = rx.recv() {
            match cmd {
                SmtcCmd::UpdateMetadata {
                    track_id,
                    title,
                    artist,
                    album,
                    file_path,
                    custom_cover_path,
                } => {
                    if let Err(err) = apply_smtc_metadata(
                        &smtc,
                        &db,
                        &covers_cache_dir,
                        track_id,
                        &title,
                        &artist,
                        &album,
                        file_path.as_deref(),
                        custom_cover_path.as_deref(),
                    ) {
                        tracing::warn!("更新 SMTC 媒体信息失败: {err}");
                    }
                }
                SmtcCmd::UpdatePlaybackStatus {
                    is_playing,
                    has_track,
                } => {
                    let status = if !has_track {
                        MediaPlaybackStatus::Stopped
                    } else if is_playing {
                        MediaPlaybackStatus::Playing
                    } else {
                        MediaPlaybackStatus::Paused
                    };
                    let _ = smtc.SetPlaybackStatus(status);
                }
                SmtcCmd::UpdateTimeline {
                    position_ms,
                    duration_ms,
                } => {
                    if let Ok(timeline) = SystemMediaTransportControlsTimelineProperties::new() {
                        let clamped_pos = position_ms.min(duration_ms);
                        let _ = timeline.SetStartTime(TimeSpan { Duration: 0 });
                        let _ = timeline.SetMinSeekTime(TimeSpan { Duration: 0 });
                        let _ = timeline.SetEndTime(TimeSpan {
                            Duration: ms_to_winrt_timespan(duration_ms),
                        });
                        let _ = timeline.SetMaxSeekTime(TimeSpan {
                            Duration: ms_to_winrt_timespan(duration_ms),
                        });
                        let _ = timeline.SetPosition(TimeSpan {
                            Duration: ms_to_winrt_timespan(clamped_pos),
                        });
                        let _ = smtc.UpdateTimelineProperties(&timeline);
                    }
                }
                SmtcCmd::Shutdown => break,
            }
        }

        if let Some(token) = btn_token {
            let _ = smtc.RemoveButtonPressed(token);
        }
        if let Some(token) = pos_token {
            let _ = smtc.RemovePlaybackPositionChangeRequested(token);
        }
        let _ = smtc.SetIsEnabled(false);
    }

    fn apply_smtc_metadata(
        smtc: &SystemMediaTransportControls,
        db: &LibraryDatabase,
        covers_cache_dir: &Path,
        track_id: Option<i64>,
        title: &str,
        artist: &str,
        album: &str,
        file_path: Option<&Path>,
        custom_cover_path: Option<&Path>,
    ) -> windows::core::Result<()> {
        let updater = smtc.DisplayUpdater()?;
        let _ = updater.ClearAll();
        updater.SetType(MediaPlaybackType::Music)?;

        let music = updater.MusicProperties()?;
        music.SetTitle(&HSTRING::from(title))?;
        music.SetArtist(&HSTRING::from(artist))?;
        music.SetAlbumTitle(&HSTRING::from(album))?;

        let cover_bytes = if let Some(tid) = track_id {
            load_thumb_cover_bytes_for_track(db, covers_cache_dir, tid)
                .or_else(|| file_path.and_then(load_folder_sidecar_cover_bytes))
        } else {
            file_path.and_then(|path| load_cover_bytes_for_smtc(path, custom_cover_path))
        };
        if let Some(bytes) = cover_bytes {
            if let Err(err) = apply_smtc_thumbnail(&updater, &bytes) {
                tracing::warn!("写入 SMTC 封面缩略图失败: {err}");
            }
        }

        updater.Update()?;
        Ok(())
    }

    fn apply_smtc_thumbnail(
        updater: &windows::Media::SystemMediaTransportControlsDisplayUpdater,
        bytes: &[u8],
    ) -> windows::core::Result<()> {
        let stream = InMemoryRandomAccessStream::new()?;
        let writer = DataWriter::CreateDataWriter(&stream)?;
        writer.WriteBytes(bytes)?;
        writer.StoreAsync()?.get()?;
        writer.FlushAsync()?.get()?;
        let _ = writer.DetachStream();
        stream.Seek(0)?;
        let thumb = RandomAccessStreamReference::CreateFromStream(&stream)?;
        updater.SetThumbnail(&thumb)?;
        Ok(())
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use super::*;

    pub struct WindowsIntegrationManager;

    impl WindowsIntegrationManager {
        pub fn new(
            _app: AppHandle,
            _db: Arc<LibraryDatabase>,
            _covers_cache_dir: PathBuf,
        ) -> Arc<Self> {
            Arc::new(Self)
        }

        pub fn on_track_changed(
            &self,
            _track: &Track,
            _position_ms: u32,
            _duration_ms: u32,
            _is_playing: bool,
            _custom_cover_path: Option<PathBuf>,
        ) {
        }

        pub fn on_raw_track_changed(
            &self,
            _file_path: &str,
            _position_ms: u32,
            _duration_ms: u32,
            _is_playing: bool,
        ) {
        }

        pub fn on_cover_updated(&self, _track: &Track, _custom_cover_path: Option<PathBuf>) {}

        pub fn on_playback_state_changed(
            &self,
            _is_playing: bool,
            _has_track: bool,
            _position_ms: u32,
            _duration_ms: u32,
        ) {
        }

        pub fn on_seek(
            &self,
            _is_playing: bool,
            _has_track: bool,
            _position_ms: u32,
            _duration_ms: u32,
        ) {
        }

        pub fn on_realtime_tick(
            &self,
            _is_playing: bool,
            _has_track: bool,
            _position_ms: u32,
            _duration_ms: u32,
        ) {
        }

        pub fn resync_taskbar(&self) {}

        pub fn resync_taskbar_if_dirty(&self) {}

        pub fn shutdown(&self) {}
    }
}

pub use imp::WindowsIntegrationManager;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_winrt_timespan_conversion() {
        assert_eq!(ms_to_winrt_timespan(0), 0);
        assert_eq!(ms_to_winrt_timespan(12_345), 123_450_000);
        assert_eq!(timespan_to_ms(-500), 0);
        assert_eq!(timespan_to_ms(123_450_000), 12_345);
    }

    #[test]
    fn test_taskbar_throttle_state() {
        let mut st = TaskbarThrottleState::default();
        let t0 = Instant::now();

        // 状态由 None -> Normal 立即触发
        assert!(st.should_dispatch(TaskbarProgressMode::Normal, 0, 100_000, t0, false));
        // 100ms 后且进度仅走 0.1%（1 permille），应节流跳过
        assert!(!st.should_dispatch(
            TaskbarProgressMode::Normal,
            100,
            100_000,
            t0 + Duration::from_millis(100),
            false
        ));
        // 300ms 后但进度仅走 0.2%（< 0.5%），仍节流跳过
        assert!(!st.should_dispatch(
            TaskbarProgressMode::Normal,
            200,
            100_000,
            t0 + Duration::from_millis(300),
            false
        ));
        // 300ms 后且进度前进 1.0%（10 permille >= 5），放行更新
        assert!(st.should_dispatch(
            TaskbarProgressMode::Normal,
            1_000,
            100_000,
            t0 + Duration::from_millis(300),
            false
        ));
        // 切换为 Paused 立即触发
        assert!(st.should_dispatch(
            TaskbarProgressMode::Paused,
            1_050,
            100_000,
            t0 + Duration::from_millis(310),
            false
        ));
    }
}
