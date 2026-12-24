use std::sync::atomic::Ordering;
use tauri::{Emitter, State};

use crate::audio::backend_str_to_code;
use crate::config::{
    AppConfig, EqConfig, GlobalHotkeyConfig, LibrarySortConfig, PlaybackSessionConfig,
    PlaybackSessionPatch, SettingsConfig,
};
use crate::file_associations::{self, FileAssociationStatus};
use crate::hotkey::{GlobalHotkeyEntryStatus, GlobalHotkeyManager, GlobalHotkeyProbeResult};
use crate::ipc::audio_commands::AppAudioState;
use crate::ipc::taskbar_lyric::LyricWindowManager;
use crate::library::models::Track;
use crate::locale::{BackendLocaleTexts, LocaleTextsState};

#[tauri::command]
pub fn take_pending_launch_tracks(state: State<'_, AppAudioState>) -> Vec<Track> {
    state.frontend_ready.store(true, Ordering::Release);
    let mut guard = state.pending_launch_tracks.lock();
    std::mem::take(&mut *guard)
}

#[tauri::command]
pub async fn sync_global_hotkeys(
    enabled: bool,
    hotkeys: GlobalHotkeyConfig,
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
    hotkey_mgr: State<'_, GlobalHotkeyManager>,
) -> Result<Vec<GlobalHotkeyEntryStatus>, String> {
    let updated = state.config_mgr.update(|cfg| {
        cfg.settings.global_hotkeys_enabled = enabled;
        cfg.settings.global_hotkeys = hotkeys;
    });
    let mgr = hotkey_mgr.inner().clone();
    let sync_enabled = updated.settings.global_hotkeys_enabled;
    let sync_hotkeys = updated.settings.global_hotkeys.clone();
    let statuses =
        tauri::async_runtime::spawn_blocking(move || mgr.sync(sync_enabled, sync_hotkeys))
            .await
            .map_err(|e| format!("同步全局热键任务调度失败: {e}"))?;
    let _ = app.emit("config://updated", &updated);
    Ok(statuses)
}

#[tauri::command]
pub fn get_global_hotkey_status(
    hotkey_mgr: State<'_, GlobalHotkeyManager>,
) -> Vec<GlobalHotkeyEntryStatus> {
    hotkey_mgr.status()
}

#[tauri::command]
pub async fn set_global_hotkeys_suspended(
    suspended: bool,
    hotkey_mgr: State<'_, GlobalHotkeyManager>,
) -> Result<Vec<GlobalHotkeyEntryStatus>, String> {
    let mgr = hotkey_mgr.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mgr.set_suspended(suspended))
        .await
        .map_err(|e| format!("切换全局热键挂起状态任务调度失败: {e}"))
}

#[tauri::command]
pub async fn probe_global_hotkey(
    combo: String,
    hotkey_mgr: State<'_, GlobalHotkeyManager>,
) -> Result<GlobalHotkeyProbeResult, String> {
    let mgr = hotkey_mgr.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mgr.probe(&combo))
        .await
        .map_err(|e| format!("探测全局热键任务调度失败: {e}"))
}

#[tauri::command]
pub fn get_app_config(state: State<'_, AppAudioState>) -> AppConfig {
    state.config_mgr.snapshot()
}

#[tauri::command]
pub fn update_settings_config(
    settings: SettingsConfig,
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
) -> SettingsConfig {
    let updated = state.config_mgr.update(|cfg| {
        // 音频输出、全局热键与双栖歌词窗口偏好由专用命令托管，保留当前已生效值，防止前端并发提交旧快照引发配置回滚
        let preserved_backend = cfg.settings.audio_backend.clone();
        let preserved_device_id = cfg.settings.audio_device_id.clone();
        let preserved_latency = cfg.settings.buffer_latency_ms;
        let preserved_gapless = cfg.settings.gapless_playback;
        let preserved_ghk_enabled = cfg.settings.global_hotkeys_enabled;
        let preserved_ghk = cfg.settings.global_hotkeys.clone();
        let preserved_lyric_visible = cfg.settings.lyric_window_visible;
        let preserved_lyric_mode = cfg.settings.lyric_preferred_mode.clone();
        let preserved_lyric_locked = cfg.settings.lyric_locked;
        let preserved_lyric_auto_hide = cfg.settings.lyric_auto_hide_on_fullscreen;
        let preserved_lyric_top = cfg.settings.desktop_lyric_always_on_top;

        cfg.settings = settings;

        cfg.settings.audio_backend = preserved_backend;
        cfg.settings.audio_device_id = preserved_device_id;
        cfg.settings.buffer_latency_ms = preserved_latency;
        cfg.settings.gapless_playback = preserved_gapless;
        cfg.settings.global_hotkeys_enabled = preserved_ghk_enabled;
        cfg.settings.global_hotkeys = preserved_ghk;
        cfg.settings.lyric_window_visible = preserved_lyric_visible;
        cfg.settings.lyric_preferred_mode = preserved_lyric_mode;
        cfg.settings.lyric_locked = preserved_lyric_locked;
        cfg.settings.lyric_auto_hide_on_fullscreen = preserved_lyric_auto_hide;
        cfg.settings.desktop_lyric_always_on_top = preserved_lyric_top;
    });
    let _ = app.emit("config://updated", &updated);
    updated.settings
}

#[tauri::command]
pub async fn reset_settings_config(
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
    hotkey_mgr: State<'_, GlobalHotkeyManager>,
    lyric_mgr: State<'_, LyricWindowManager>,
) -> Result<SettingsConfig, String> {
    let mut updated = state.config_mgr.update(|cfg| {
        cfg.settings = SettingsConfig::default();
        cfg.desktop_lyric_pos = None;
    });

    let engine = state.engine.clone();
    let config_mgr = state.config_mgr.clone();
    let target_backend = updated.settings.audio_backend.clone();
    let target_latency = updated.settings.buffer_latency_ms;
    let target_device_id = updated.settings.audio_device_id.clone();
    let target_gapless = updated.settings.gapless_playback;

    let reconfig_res = tauri::async_runtime::spawn_blocking(move || {
        let mut eng = engine.lock();
        eng.set_gapless_enabled(target_gapless);
        eng.reconfigure_output(
            backend_str_to_code(&target_backend),
            target_latency,
            target_device_id.as_deref(),
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("重置音频输出任务调度失败: {e}"))?;

    match reconfig_res {
        Ok(status) => {
            state.stream_mgr.wake();
            if status.exclusive_fallback
                || status.device_fallback
                || (status.effective_backend != "Null"
                    && status.effective_backend != updated.settings.audio_backend)
                || status.buffer_latency_ms != updated.settings.buffer_latency_ms
                || status.effective_device_id != updated.settings.audio_device_id
            {
                updated = config_mgr.update(|cfg| {
                    if status.effective_backend != "Null" {
                        cfg.settings.audio_backend = status.effective_backend.clone();
                    }
                    cfg.settings.buffer_latency_ms = status.buffer_latency_ms;
                    cfg.settings.audio_device_id = status.effective_device_id.clone();
                });
            }
        }
        Err(err) => {
            tracing::warn!("重置设置时重配音频输出失败: {}", err);
        }
    }

    let hotkey_mgr_cloned = hotkey_mgr.inner().clone();
    let hk_enabled = updated.settings.global_hotkeys_enabled;
    let hk_cfg = updated.settings.global_hotkeys.clone();
    if let Err(err) = tauri::async_runtime::spawn_blocking(move || {
        hotkey_mgr_cloned.sync(hk_enabled, hk_cfg);
    })
    .await
    {
        tracing::warn!("重置设置时同步全局热键任务失败: {err}");
    }

    let lyric_mgr_cloned = lyric_mgr.inner().clone();
    let app_for_lyric = app.clone();
    let settings_for_lyric = updated.settings.clone();
    match tauri::async_runtime::spawn_blocking(move || {
        lyric_mgr_cloned.apply_settings_reset(&app_for_lyric, &settings_for_lyric)
    })
    .await
    {
        Ok(Ok(_)) => {}
        Ok(Err(err)) => {
            tracing::warn!("重置设置时同步双栖歌词窗口失败: {}", err);
        }
        Err(err) => {
            tracing::warn!("重置设置时调度歌词窗口同步任务失败: {}", err);
        }
    }

    let _ = app.emit("config://updated", &updated);
    Ok(updated.settings)
}

#[tauri::command]
pub fn update_eq_config(
    eq: EqConfig,
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
) -> EqConfig {
    let updated = state.config_mgr.update(|cfg| {
        cfg.eq = eq;
    });
    {
        let mut eng = state.engine.lock();
        eng.set_eq_enabled(updated.eq.enabled);
        eng.set_eq_preamp_enabled(updated.eq.preamp_enabled);
        for (i, &gain) in updated.eq.bands.iter().enumerate() {
            eng.set_eq_band(i, gain);
        }
        eng.set_replay_gain_enabled(updated.eq.replay_gain_enabled);
    }
    let _ = app.emit("config://updated", &updated);
    updated.eq
}

#[tauri::command]
pub fn update_playback_session(
    patch: PlaybackSessionPatch,
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
) -> PlaybackSessionConfig {
    let (session, broadcast_core) = state.config_mgr.update_playback_session(patch);
    if let Some(ref updated) = broadcast_core {
        let _ = app.emit("config://updated", updated);
    }
    session
}

#[tauri::command]
pub fn update_library_sort_config(
    sort_config: LibrarySortConfig,
    state: State<'_, AppAudioState>,
) -> LibrarySortConfig {
    let updated = state.config_mgr.update(|cfg| {
        cfg.library_sort = sort_config;
    });
    updated.library_sort
}

#[tauri::command]
pub fn update_dock_button_order(
    order: Vec<String>,
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
) -> Vec<String> {
    let updated = state.config_mgr.update(|cfg| {
        if AppConfig::is_valid_dock_button_order(&order) {
            cfg.dock_button_order = order;
        }
    });
    let _ = app.emit("config://updated", &updated);
    updated.dock_button_order
}

#[tauri::command]
pub fn get_file_association_status() -> Result<FileAssociationStatus, String> {
    file_associations::get_file_association_status()
}

#[tauri::command]
pub fn apply_file_associations(
    extensions: Vec<String>,
    locale_state: State<'_, LocaleTextsState>,
) -> Result<FileAssociationStatus, String> {
    file_associations::apply_file_associations(extensions, locale_state.is_chinese())
}

#[tauri::command]
pub fn clear_file_associations() -> Result<FileAssociationStatus, String> {
    file_associations::clear_file_associations()
}

#[tauri::command]
pub fn open_windows_default_apps() -> Result<(), String> {
    file_associations::open_windows_default_apps()
}

/// 接收前端同步的当前语言托盘菜单、原生文件对话框与媒体占位词表，并立即刷新系统托盘。
#[tauri::command]
pub fn sync_locale_texts(
    app: tauri::AppHandle,
    locale_state: State<'_, LocaleTextsState>,
    lyric_mgr: State<'_, LyricWindowManager>,
    texts: BackendLocaleTexts,
) {
    locale_state.update(texts);
    lyric_mgr.refresh_tray_labels(&app);
}
