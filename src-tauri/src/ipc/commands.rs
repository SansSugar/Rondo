use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{Emitter, Manager, State};

use crate::app_paths::{AppPaths, AppRuntimeInfo};
use crate::audio::{
    backend_str_to_code, enumerate_playback_devices, AbRepeatState, AudioEngine, AudioOutputDevice,
    AudioOutputStatus, EqPreset, EQ_BAND_COUNT,
};
use crate::config::{
    AppConfig, ConfigManager, EqConfig, GlobalHotkeyConfig, LibrarySortConfig,
    PlaybackSessionConfig, PlaybackSessionPatch, SettingsConfig,
};
use crate::file_associations::{self, FileAssociationStatus};
use crate::hotkey::{GlobalHotkeyEntryStatus, GlobalHotkeyManager, GlobalHotkeyProbeResult};
use crate::ipc::stream::{RealtimeFrame, StreamManager};
use crate::ipc::taskbar_lyric::LyricWindowManager;
use crate::library::db::LibraryDatabase;
use crate::library::models::Track;
use crate::windows_integration::WindowsIntegrationManager;

/// Tauri 托管的全局音频与曲库共享状态。
pub struct AppAudioState {
    pub engine: Arc<Mutex<AudioEngine>>,
    pub stream_mgr: Arc<StreamManager>,
    pub db: Arc<LibraryDatabase>,
    pub config_mgr: Arc<ConfigManager>,
    pub win_integration: Arc<WindowsIntegrationManager>,
    pub pending_launch_tracks: Arc<Mutex<Vec<Track>>>,
    pub frontend_ready: Arc<AtomicBool>,
    pub app_paths: AppPaths,
}

/// 播放器瞬时状态快照（时间单位为毫秒，音量范围为 `[0.0, 1.0]`）。
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct PlayerSnapshot {
    pub is_playing: bool,
    pub position_ms: u32,
    pub duration_ms: u32,
    pub volume: f32,
    pub is_muted: bool,
    pub current_file: Option<String>,
    pub ab_state: AbRepeatState,
    pub track_id: Option<i64>,
}

fn eq_preset_name(preset: EqPreset) -> &'static str {
    match preset {
        EqPreset::Flat => "Flat",
        EqPreset::Electronic => "Electronic",
        EqPreset::Pop => "Pop",
        EqPreset::Rock => "Rock",
        EqPreset::Classical => "Classical",
        EqPreset::Vocal => "Vocal",
        EqPreset::DeepBass => "DeepBass",
    }
}

#[tauri::command]
pub async fn play_track(
    path: String,
    state: State<'_, AppAudioState>,
) -> Result<PlayerSnapshot, String> {
    let engine = state.engine.clone();
    let win_integration = state.win_integration.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let snapshot = {
            let mut eng = engine.lock();
            eng.load_file(&path).map_err(|e| e.to_string())?;
            eng.set_current_track_id(None);
            eng.play().map_err(|e| e.to_string())?;

            PlayerSnapshot {
                is_playing: true,
                position_ms: eng.position_ms(),
                duration_ms: eng.duration_ms(),
                volume: eng.volume(),
                is_muted: eng.is_muted(),
                current_file: eng.current_file().map(|s| s.to_string()),
                ab_state: eng.ab_repeat_state(),
                track_id: None,
            }
        };

        win_integration.on_raw_track_changed(
            &path,
            snapshot.position_ms,
            snapshot.duration_ms,
            true,
        );

        Ok(snapshot)
    })
    .await
    .map_err(|e| format!("播放曲目任务调度失败: {e}"))?
}

#[tauri::command]
pub fn pause_track(state: State<'_, AppAudioState>) -> Result<(), String> {
    let (track_id, pos_ms, dur_ms, has_track) = {
        let mut eng = state.engine.lock();
        eng.pause().map_err(|e| e.to_string())?;
        (
            eng.current_track_id(),
            eng.position_ms(),
            eng.duration_ms(),
            eng.current_file().is_some(),
        )
    };
    if let Some(tid) = track_id {
        state.config_mgr.update(|cfg| {
            cfg.playback.last_track_id = Some(tid);
            cfg.playback.last_position_ms = pos_ms;
        });
    }
    state
        .win_integration
        .on_playback_state_changed(false, has_track, pos_ms, dur_ms);
    Ok(())
}

#[tauri::command]
pub fn resume_track(state: State<'_, AppAudioState>) -> Result<(), String> {
    let (pos_ms, dur_ms, has_track) = {
        let mut eng = state.engine.lock();
        eng.play().map_err(|e| e.to_string())?;
        (
            eng.position_ms(),
            eng.duration_ms(),
            eng.current_file().is_some(),
        )
    };
    state
        .win_integration
        .on_playback_state_changed(true, has_track, pos_ms, dur_ms);
    Ok(())
}

#[tauri::command]
pub fn stop_track(state: State<'_, AppAudioState>) -> Result<(), String> {
    let (track_id, dur_ms, has_track) = {
        let mut eng = state.engine.lock();
        eng.stop().map_err(|e| e.to_string())?;
        (
            eng.current_track_id(),
            eng.duration_ms(),
            eng.current_file().is_some(),
        )
    };
    if let Some(tid) = track_id {
        state.config_mgr.update(|cfg| {
            cfg.playback.last_track_id = Some(tid);
            cfg.playback.last_position_ms = 0;
        });
    }
    state
        .win_integration
        .on_playback_state_changed(false, has_track, 0, dur_ms);
    Ok(())
}

#[tauri::command]
pub fn seek_track(position_ms: u32, state: State<'_, AppAudioState>) -> Result<(), String> {
    let (track_id, actual_pos, dur_ms, is_playing, has_track) = {
        let mut eng = state.engine.lock();
        eng.seek(position_ms).map_err(|e| e.to_string())?;
        (
            eng.current_track_id(),
            eng.position_ms(),
            eng.duration_ms(),
            eng.is_playing(),
            eng.current_file().is_some(),
        )
    };
    if let Some(tid) = track_id {
        state.config_mgr.update(|cfg| {
            cfg.playback.last_track_id = Some(tid);
            cfg.playback.last_position_ms = actual_pos;
        });
    }
    state
        .win_integration
        .on_seek(is_playing, has_track, actual_pos, dur_ms);
    Ok(())
}

#[tauri::command]
pub fn set_track_volume(volume: f32, unmute: Option<bool>, state: State<'_, AppAudioState>) {
    let clamped = AppConfig::clamp_volume(volume);
    let should_unmute = unmute.unwrap_or(false);
    {
        let mut eng = state.engine.lock();
        eng.set_volume(clamped);
        if should_unmute {
            eng.set_muted(false);
        }
    }
    if should_unmute {
        state.config_mgr.schedule_save_volume_state(clamped, false);
    } else {
        state.config_mgr.schedule_save_volume(clamped);
    }
}

#[tauri::command]
pub fn set_track_muted(muted: bool, state: State<'_, AppAudioState>) {
    {
        let mut eng = state.engine.lock();
        eng.set_muted(muted);
    }
    state.config_mgr.schedule_save_muted(muted);
}

#[tauri::command]
pub fn set_eq_band(band_idx: usize, gain_db: f32, state: State<'_, AppAudioState>) {
    let clamped = EqConfig::clamp_band(gain_db);
    {
        let mut eng = state.engine.lock();
        eng.set_eq_band(band_idx, clamped);
    }
    if band_idx < EQ_BAND_COUNT {
        state.config_mgr.update(|cfg| {
            cfg.eq.bands[band_idx] = clamped;
        });
    }
}

#[tauri::command]
pub fn set_eq_preset(preset: EqPreset, state: State<'_, AppAudioState>) {
    {
        let mut eng = state.engine.lock();
        eng.set_eq_preset(preset);
    }
    state.config_mgr.update(|cfg| {
        cfg.eq.bands = preset.gains_db();
        cfg.eq.active_preset = eq_preset_name(preset).to_string();
    });
}

#[tauri::command]
pub fn set_eq_enabled(enabled: bool, state: State<'_, AppAudioState>) {
    {
        let mut eng = state.engine.lock();
        eng.set_eq_enabled(enabled);
    }
    state.config_mgr.update(|cfg| {
        cfg.eq.enabled = enabled;
    });
}

#[tauri::command]
pub fn set_replay_gain(enabled: bool, state: State<'_, AppAudioState>) {
    {
        let mut eng = state.engine.lock();
        eng.set_replay_gain_enabled(enabled);
    }
    state.config_mgr.update(|cfg| {
        cfg.eq.replay_gain_enabled = enabled;
    });
}

#[tauri::command]
pub fn cycle_ab_repeat(state: State<'_, AppAudioState>) -> AbRepeatState {
    let mut eng = state.engine.lock();
    let pos = eng.position_ms();
    let next_state = eng.ab_repeat_state().cycle_next(pos);
    eng.set_ab_repeat(next_state);
    next_state
}

#[tauri::command]
pub fn get_player_snapshot(state: State<'_, AppAudioState>) -> PlayerSnapshot {
    let eng = state.engine.lock();
    PlayerSnapshot {
        is_playing: eng.is_playing(),
        position_ms: eng.position_ms(),
        duration_ms: eng.duration_ms(),
        volume: eng.volume(),
        is_muted: eng.is_muted(),
        current_file: eng.current_file().map(|s| s.to_string()),
        ab_state: eng.ab_repeat_state(),
        track_id: eng.current_track_id(),
    }
}

#[tauri::command]
pub fn take_pending_launch_tracks(state: State<'_, AppAudioState>) -> Vec<Track> {
    state.frontend_ready.store(true, Ordering::Release);
    let mut guard = state.pending_launch_tracks.lock();
    std::mem::take(&mut *guard)
}

#[tauri::command]
pub fn start_realtime_stream(
    window: tauri::Window,
    channel: Channel<RealtimeFrame>,
    state: State<'_, AppAudioState>,
) {
    let label = window.label().to_string();
    state.stream_mgr.register_channel(
        label,
        channel,
        state.engine.clone(),
        state.config_mgr.clone(),
        state.db.clone(),
        state.win_integration.clone(),
        window.app_handle().clone(),
    );
}

#[tauri::command]
pub async fn list_audio_output_devices(
    backend: Option<String>,
    state: State<'_, AppAudioState>,
) -> Result<Vec<AudioOutputDevice>, String> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let backend_code = match backend.as_deref() {
            Some(b) => backend_str_to_code(b),
            None => {
                let status = engine.lock().output_status();
                backend_str_to_code(&status.requested_backend)
            }
        };
        enumerate_playback_devices(backend_code)
    })
    .await
    .map_err(|e| format!("枚举音频设备任务调度失败: {e}"))
}

#[tauri::command]
pub async fn reconfigure_audio_output(
    backend: String,
    buffer_latency_ms: u32,
    device_id: Option<String>,
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
) -> Result<AudioOutputStatus, String> {
    let engine = state.engine.clone();
    let config_mgr = state.config_mgr.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let backend_code = backend_str_to_code(&backend);
        let status = engine
            .lock()
            .reconfigure_output(backend_code, buffer_latency_ms, device_id.as_deref())
            .map_err(|e| e.to_string())?;

        let updated = config_mgr.update(|cfg| {
            if status.effective_backend != "Null" {
                cfg.settings.audio_backend = status.effective_backend.clone();
            }
            cfg.settings.buffer_latency_ms = status.buffer_latency_ms;
            cfg.settings.audio_device_id = status.effective_device_id.clone();
        });
        let _ = app.emit("config://updated", &updated);
        Ok(status)
    })
    .await
    .map_err(|e| format!("重配音频输出任务调度失败: {e}"))?
}

#[tauri::command]
pub fn set_gapless_playback(
    enabled: bool,
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
) -> bool {
    state.engine.lock().set_gapless_enabled(enabled);
    let updated = state.config_mgr.update(|cfg| {
        cfg.settings.gapless_playback = enabled;
    });
    let _ = app.emit("config://updated", &updated);
    updated.settings.gapless_playback
}

#[tauri::command]
pub fn get_audio_output_status(state: State<'_, AppAudioState>) -> AudioOutputStatus {
    state.engine.lock().output_status()
}

#[tauri::command]
pub fn sync_global_hotkeys(
    enabled: bool,
    hotkeys: GlobalHotkeyConfig,
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
    hotkey_mgr: State<'_, GlobalHotkeyManager>,
) -> Vec<GlobalHotkeyEntryStatus> {
    let updated = state.config_mgr.update(|cfg| {
        cfg.settings.global_hotkeys_enabled = enabled;
        cfg.settings.global_hotkeys = hotkeys;
    });
    let statuses = hotkey_mgr.sync(
        updated.settings.global_hotkeys_enabled,
        updated.settings.global_hotkeys.clone(),
    );
    let _ = app.emit("config://updated", &updated);
    statuses
}

#[tauri::command]
pub fn get_global_hotkey_status(
    hotkey_mgr: State<'_, GlobalHotkeyManager>,
) -> Vec<GlobalHotkeyEntryStatus> {
    hotkey_mgr.status()
}

#[tauri::command]
pub fn set_global_hotkeys_suspended(
    suspended: bool,
    hotkey_mgr: State<'_, GlobalHotkeyManager>,
) -> Vec<GlobalHotkeyEntryStatus> {
    hotkey_mgr.set_suspended(suspended)
}

#[tauri::command]
pub fn probe_global_hotkey(
    combo: String,
    hotkey_mgr: State<'_, GlobalHotkeyManager>,
) -> GlobalHotkeyProbeResult {
    hotkey_mgr.probe(&combo)
}

#[tauri::command]
pub fn recheck_global_hotkeys(
    hotkey_mgr: State<'_, GlobalHotkeyManager>,
) -> Vec<GlobalHotkeyEntryStatus> {
    hotkey_mgr.recheck()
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
        cfg.settings = settings;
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

    hotkey_mgr.sync(
        updated.settings.global_hotkeys_enabled,
        updated.settings.global_hotkeys.clone(),
    );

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
    let mut should_broadcast = false;
    let updated = state.config_mgr.update(|cfg| {
        if patch.clear_last_track.unwrap_or(false) {
            cfg.playback.last_track_id = None;
            cfg.playback.last_position_ms = 0;
        } else if let Some(tid) = patch.last_track_id {
            cfg.playback.last_track_id = Some(tid);
        }
        if let Some(pos) = patch.last_position_ms {
            cfg.playback.last_position_ms = pos;
        }
        if let Some(ids) = patch.queue_track_ids {
            cfg.playback.queue_track_ids = ids;
        }
        if let Some(ids) = patch.unshuffled_queue_track_ids {
            cfg.playback.unshuffled_queue_track_ids = ids;
        }
        if let Some(ctx_name) = patch.queue_context_name {
            cfg.playback.queue_context_name = ctx_name;
        }
        if let Some(mode) = patch.play_mode {
            let normalized = PlaybackSessionConfig::sanitize_play_mode(&mode);
            if cfg.playback.play_mode != normalized {
                cfg.playback.play_mode = normalized;
                should_broadcast = true;
            }
        }
    });
    if should_broadcast {
        let _ = app.emit("config://updated", &updated);
    }
    updated.playback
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

/// 返回当前应用版本号、运行模式（便携版/安装版）与数据/缓存目录路径。
#[tauri::command]
pub fn get_app_runtime_info(
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
) -> AppRuntimeInfo {
    let exe_path = std::env::current_exe()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    AppRuntimeInfo {
        version: app.package_info().version.to_string(),
        is_portable: state.app_paths.is_portable,
        data_dir: state.app_paths.data_dir.to_string_lossy().into_owned(),
        webview_dir: state.app_paths.webview_dir.to_string_lossy().into_owned(),
        exe_path,
    }
}

/// 在系统文件管理器中打开当前运行模式的业务数据目录。
#[tauri::command]
pub fn open_data_directory(state: State<'_, AppAudioState>) -> Result<(), String> {
    let dir = &state.app_paths.data_dir;
    std::fs::create_dir_all(dir).map_err(|e| format!("无法创建数据目录: {e}"))?;

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let win_path = dir.to_string_lossy().replace('/', "\\");
        std::process::Command::new("explorer")
            .arg(win_path)
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|e| format!("无法打开数据目录: {e}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = dir;
        Err("当前操作系统不支持打开 Windows 资源管理器".to_string())
    }
}

#[tauri::command]
pub fn get_file_association_status() -> Result<FileAssociationStatus, String> {
    file_associations::get_file_association_status()
}

#[tauri::command]
pub fn apply_file_associations(extensions: Vec<String>) -> Result<FileAssociationStatus, String> {
    file_associations::apply_file_associations(extensions)
}

#[tauri::command]
pub fn clear_file_associations() -> Result<FileAssociationStatus, String> {
    file_associations::clear_file_associations()
}

#[tauri::command]
pub fn open_windows_default_apps() -> Result<(), String> {
    file_associations::open_windows_default_apps()
}
