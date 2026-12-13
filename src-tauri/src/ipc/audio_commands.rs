use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::Arc;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{Emitter, Manager, State};

use crate::app_paths::AppPaths;
use crate::audio::{
    backend_str_to_code, enumerate_playback_devices, AbRepeatState, AudioEngine, AudioOutputDevice,
    AudioOutputStatus, EqPreset, EQ_BAND_COUNT,
};
use crate::config::{AppConfig, ConfigManager, EqConfig};
use crate::ipc::bootstrap::PrewarmedTrackMedia;
use crate::ipc::stream::{RealtimeFrame, StreamContext, StreamManager};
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
    pub prewarmed_media: Arc<Mutex<Option<PrewarmedTrackMedia>>>,
    pub frontend_ready: Arc<AtomicBool>,
    pub play_request_seq: Arc<AtomicU64>,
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
pub async fn pause_track(state: State<'_, AppAudioState>) -> Result<(), String> {
    let engine = state.engine.clone();
    let config_mgr = state.config_mgr.clone();
    let win_integration = state.win_integration.clone();
    let stream_mgr = state.stream_mgr.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let (track_id, pos_ms, dur_ms, has_track) = {
            let mut eng = engine.lock();
            eng.pause().map_err(|e| e.to_string())?;
            (
                eng.current_track_id(),
                eng.position_ms(),
                eng.duration_ms(),
                eng.current_file().is_some(),
            )
        };
        stream_mgr.wake();
        if let Some(tid) = track_id {
            config_mgr.update_fast(|cfg| {
                let mut changed = false;
                if cfg.playback.last_track_id != Some(tid) {
                    cfg.playback.last_track_id = Some(tid);
                    changed = true;
                }
                if cfg.playback.last_position_ms != pos_ms {
                    cfg.playback.last_position_ms = pos_ms;
                    changed = true;
                }
                changed
            });
        }
        win_integration.on_playback_state_changed(false, has_track, pos_ms, dur_ms);
        Ok(())
    })
    .await
    .map_err(|e| format!("暂停播放任务调度失败: {e}"))?
}

#[tauri::command]
pub async fn resume_track(state: State<'_, AppAudioState>) -> Result<(), String> {
    let engine = state.engine.clone();
    let win_integration = state.win_integration.clone();
    let stream_mgr = state.stream_mgr.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let (pos_ms, dur_ms, has_track) = {
            let mut eng = engine.lock();
            eng.play().map_err(|e| e.to_string())?;
            (
                eng.position_ms(),
                eng.duration_ms(),
                eng.current_file().is_some(),
            )
        };
        stream_mgr.wake();
        win_integration.on_playback_state_changed(true, has_track, pos_ms, dur_ms);
        Ok(())
    })
    .await
    .map_err(|e| format!("恢复播放任务调度失败: {e}"))?
}

#[tauri::command]
pub async fn stop_track(state: State<'_, AppAudioState>) -> Result<(), String> {
    let engine = state.engine.clone();
    let config_mgr = state.config_mgr.clone();
    let win_integration = state.win_integration.clone();
    let stream_mgr = state.stream_mgr.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let (track_id, dur_ms, has_track) = {
            let mut eng = engine.lock();
            eng.stop().map_err(|e| e.to_string())?;
            (
                eng.current_track_id(),
                eng.duration_ms(),
                eng.current_file().is_some(),
            )
        };
        stream_mgr.wake();
        if let Some(tid) = track_id {
            config_mgr.update_fast(|cfg| {
                let mut changed = false;
                if cfg.playback.last_track_id != Some(tid) {
                    cfg.playback.last_track_id = Some(tid);
                    changed = true;
                }
                if cfg.playback.last_position_ms != 0 {
                    cfg.playback.last_position_ms = 0;
                    changed = true;
                }
                changed
            });
        }
        win_integration.on_playback_state_changed(false, has_track, 0, dur_ms);
        Ok(())
    })
    .await
    .map_err(|e| format!("停止播放任务调度失败: {e}"))?
}

#[tauri::command]
pub async fn seek_track(position_ms: u32, state: State<'_, AppAudioState>) -> Result<(), String> {
    let engine = state.engine.clone();
    let config_mgr = state.config_mgr.clone();
    let win_integration = state.win_integration.clone();
    let stream_mgr = state.stream_mgr.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let (track_id, actual_pos, dur_ms, is_playing, has_track) = {
            let mut eng = engine.lock();
            eng.seek(position_ms).map_err(|e| e.to_string())?;
            (
                eng.current_track_id(),
                eng.position_ms(),
                eng.duration_ms(),
                eng.is_playing(),
                eng.current_file().is_some(),
            )
        };
        stream_mgr.wake();
        if let Some(tid) = track_id {
            config_mgr.update_fast(|cfg| {
                let mut changed = false;
                if cfg.playback.last_track_id != Some(tid) {
                    cfg.playback.last_track_id = Some(tid);
                    changed = true;
                }
                if cfg.playback.last_position_ms != actual_pos {
                    cfg.playback.last_position_ms = actual_pos;
                    changed = true;
                }
                changed
            });
        }
        win_integration.on_seek(is_playing, has_track, actual_pos, dur_ms);
        Ok(())
    })
    .await
    .map_err(|e| format!("定位播放进度任务调度失败: {e}"))?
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
    state.stream_mgr.wake();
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
    state.stream_mgr.wake();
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
        state.config_mgr.update_fast(|cfg| {
            if cfg.eq.bands[band_idx].to_bits() != clamped.to_bits() {
                cfg.eq.bands[band_idx] = clamped;
                true
            } else {
                false
            }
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
    state.config_mgr.update_fast(|cfg| {
        if cfg.eq.enabled != enabled {
            cfg.eq.enabled = enabled;
            true
        } else {
            false
        }
    });
}

#[tauri::command]
pub fn set_eq_preamp_enabled(enabled: bool, state: State<'_, AppAudioState>) {
    {
        let mut eng = state.engine.lock();
        eng.set_eq_preamp_enabled(enabled);
    }
    state.config_mgr.update_fast(|cfg| {
        if cfg.eq.preamp_enabled != enabled {
            cfg.eq.preamp_enabled = enabled;
            true
        } else {
            false
        }
    });
}

#[tauri::command]
pub fn set_replay_gain(enabled: bool, state: State<'_, AppAudioState>) {
    {
        let mut eng = state.engine.lock();
        eng.set_replay_gain_enabled(enabled);
    }
    state.config_mgr.update_fast(|cfg| {
        if cfg.eq.replay_gain_enabled != enabled {
            cfg.eq.replay_gain_enabled = enabled;
            true
        } else {
            false
        }
    });
}

#[tauri::command]
pub fn cycle_ab_repeat(state: State<'_, AppAudioState>) -> AbRepeatState {
    let next_state = {
        let mut eng = state.engine.lock();
        eng.sync_pending_gapless_transition();
        let pos = eng.position_ms();
        let next_state = eng.ab_repeat_state().cycle_next(pos);
        eng.set_ab_repeat(next_state);
        next_state
    };
    state.stream_mgr.wake();
    next_state
}

#[tauri::command]
pub fn get_player_snapshot(state: State<'_, AppAudioState>) -> PlayerSnapshot {
    let mut eng = state.engine.lock();
    eng.sync_pending_gapless_transition();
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
pub fn start_realtime_stream(
    window: tauri::Window,
    channel: Channel<RealtimeFrame>,
    state: State<'_, AppAudioState>,
) {
    let label = window.label().to_string();
    #[cfg(target_os = "windows")]
    let window_hwnd = window.hwnd().ok().map(|h| h.0 as isize).unwrap_or(0);
    #[cfg(not(target_os = "windows"))]
    let window_hwnd = 0isize;
    state.stream_mgr.register_channel(
        label,
        window_hwnd,
        channel,
        StreamContext {
            engine: state.engine.clone(),
            config_mgr: state.config_mgr.clone(),
            db: state.db.clone(),
            win_integration: state.win_integration.clone(),
            app: window.app_handle().clone(),
        },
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
    let stream_mgr = state.stream_mgr.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let backend_code = backend_str_to_code(&backend);
        let status = engine
            .lock()
            .reconfigure_output(backend_code, buffer_latency_ms, device_id.as_deref())
            .map_err(|e| e.to_string())?;

        stream_mgr.wake();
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
