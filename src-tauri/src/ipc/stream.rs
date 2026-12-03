use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter};

use crate::audio::{AbRepeatState, AudioEngine, SpectrumProcessor, FFT_SIZE};
use crate::config::ConfigManager;
use crate::library::db::LibraryDatabase;
use crate::windows_integration::WindowsIntegrationManager;

const PLAYBACK_POSITION_PERSIST_INTERVAL: Duration = Duration::from_secs(10);
const RECENT_PLAY_THRESHOLD_MS: u64 = 30_000;

struct RecentPlayTracker {
    session_id: u64,
    track_id: Option<i64>,
    accumulated_ms: u64,
    recorded: bool,
    last_tick: Instant,
}

impl RecentPlayTracker {
    fn new(now: Instant) -> Self {
        Self {
            session_id: 0,
            track_id: None,
            accumulated_ms: 0,
            recorded: false,
            last_tick: now,
        }
    }

    fn compute_threshold_ms(duration_ms: u32) -> u64 {
        if duration_ms > 0 && (duration_ms as u64) < RECENT_PLAY_THRESHOLD_MS {
            ((duration_ms as u64) * 4 / 5)
                .max(1_000)
                .min(duration_ms as u64)
        } else {
            RECENT_PLAY_THRESHOLD_MS
        }
    }
}

/// 60fps 实时推送帧（时间单位为毫秒，`spectrum` 为 128 段 `[0.0, 1.0]` 能量值）。
#[derive(Clone, Serialize, Deserialize)]
pub struct RealtimeFrame {
    pub position_ms: u32,
    pub duration_ms: u32,
    pub is_playing: bool,
    pub is_ended: bool,
    pub track_id: Option<i64>,
    pub volume: f32,
    pub is_muted: bool,
    pub ab_state: AbRepeatState,
    pub spectrum: Vec<f32>,
}

/// 多窗口高频实时推流管理器，按窗口标签维护 IPC 通道并以单一 60fps 后台线程广播进度与频谱帧。
pub struct StreamManager {
    channels: Arc<Mutex<HashMap<String, Channel<RealtimeFrame>>>>,
    running: Arc<AtomicBool>,
}

impl StreamManager {
    pub fn new() -> Self {
        Self {
            channels: Arc::new(Mutex::new(HashMap::new())),
            running: Arc::new(AtomicBool::new(false)),
        }
    }

    /// 注册或覆盖窗口的实时推流通道；首次注册时按需启动全局 60fps 推流线程，发送失败的通道自动移除。
    pub fn register_channel(
        &self,
        window_label: String,
        channel: Channel<RealtimeFrame>,
        engine: Arc<Mutex<AudioEngine>>,
        config_mgr: Arc<ConfigManager>,
        db: Arc<LibraryDatabase>,
        win_integration: Arc<WindowsIntegrationManager>,
        app: AppHandle,
    ) {
        {
            let mut chans = self.channels.lock();
            chans.insert(window_label, channel);
        }

        // CAS 保证全局仅启动单一 60fps 推流线程
        if !self.running.swap(true, Ordering::SeqCst) {
            let running = self.running.clone();
            let channels = self.channels.clone();

            thread::spawn(move || {
                let mut sp = SpectrumProcessor::new();
                let mut last_position_persist_at = Instant::now();
                let mut recent_tracker = RecentPlayTracker::new(Instant::now());

                while running.load(Ordering::Relaxed) {
                    let start_time = Instant::now();

                    let has_channels = {
                        let chans = channels.lock();
                        !chans.is_empty()
                    };

                    if has_channels {
                        let (frame, gapless_new_track_id, play_session_id) = {
                            let mut eng = engine.lock();
                            let gapless_tid = eng.poll_gapless_transition();
                            eng.poll_device_health();
                            let is_playing = eng.is_playing();
                            let is_ended = eng.is_track_ended();
                            let track_id = eng.current_track_id();
                            let session_id = eng.play_session_id();

                            let sample_rate = eng.sample_rate();
                            let frame = if is_playing {
                                let samples = eng.get_fft_samples();
                                let spectrum = sp.compute_spectrum(&samples, sample_rate);
                                RealtimeFrame {
                                    position_ms: eng.position_ms(),
                                    duration_ms: eng.duration_ms(),
                                    is_playing: true,
                                    is_ended,
                                    track_id,
                                    volume: eng.volume(),
                                    is_muted: eng.is_muted(),
                                    ab_state: eng.ab_repeat_state(),
                                    spectrum: spectrum.to_vec(),
                                }
                            } else {
                                let samples = [0.0f32; FFT_SIZE];
                                let spectrum = sp.compute_spectrum(&samples, sample_rate);
                                RealtimeFrame {
                                    position_ms: eng.position_ms(),
                                    duration_ms: eng.duration_ms(),
                                    is_playing: false,
                                    is_ended,
                                    track_id,
                                    volume: eng.volume(),
                                    is_muted: eng.is_muted(),
                                    ab_state: eng.ab_repeat_state(),
                                    spectrum: spectrum.to_vec(),
                                }
                            };
                            (frame, gapless_tid, session_id)
                        };

                        let dt_ms = start_time
                            .saturating_duration_since(recent_tracker.last_tick)
                            .as_millis()
                            .min(250) as u64;
                        recent_tracker.last_tick = start_time;

                        if play_session_id != recent_tracker.session_id
                            || frame.track_id != recent_tracker.track_id
                        {
                            recent_tracker.session_id = play_session_id;
                            recent_tracker.track_id = frame.track_id;
                            recent_tracker.accumulated_ms = 0;
                            recent_tracker.recorded = false;
                        }

                        if !recent_tracker.recorded && frame.is_playing {
                            if let Some(tid) = frame.track_id {
                                recent_tracker.accumulated_ms =
                                    recent_tracker.accumulated_ms.saturating_add(dt_ms);
                                let threshold_ms =
                                    RecentPlayTracker::compute_threshold_ms(frame.duration_ms);
                                if recent_tracker.accumulated_ms >= threshold_ms {
                                    recent_tracker.recorded = true;
                                    if let Err(e) = db.record_track_play(tid) {
                                        tracing::warn!(
                                            "记录最近播放失败 (track_id={}): {}",
                                            tid,
                                            e
                                        );
                                    } else {
                                        let _ = app.emit("library://recent-updated", tid);
                                    }
                                }
                            }
                        }

                        if let Some(new_tid) = gapless_new_track_id {
                            last_position_persist_at = start_time;
                            config_mgr.update(|cfg| {
                                cfg.playback.last_track_id = Some(new_tid);
                                cfg.playback.last_position_ms = 0;
                            });
                            if let Ok(Some(track)) = db.get_track_by_id(new_tid) {
                                let custom_cover = db
                                    .get_track_media_binding(track.id)
                                    .ok()
                                    .flatten()
                                    .and_then(|(_, c)| c)
                                    .map(std::path::PathBuf::from);
                                win_integration.on_track_changed(
                                    &track,
                                    0,
                                    frame.duration_ms,
                                    true,
                                    custom_cover,
                                );
                                let _ = app.emit("player://gapless-switched", &track);
                                let _ = app.emit("player://track-changed", &track);
                            }
                        } else {
                            win_integration.on_realtime_tick(
                                frame.is_playing,
                                frame.track_id.is_some() || frame.duration_ms > 0,
                                frame.position_ms,
                                frame.duration_ms,
                            );
                            if frame.is_playing
                                && start_time.duration_since(last_position_persist_at)
                                    >= PLAYBACK_POSITION_PERSIST_INTERVAL
                            {
                                last_position_persist_at = start_time;
                                if let Some(tid) = frame.track_id {
                                    config_mgr.update(|cfg| {
                                        cfg.playback.last_track_id = Some(tid);
                                        cfg.playback.last_position_ms = frame.position_ms;
                                    });
                                }
                            }
                        }

                        let mut chans = channels.lock();
                        chans.retain(|_label, ch| ch.send(frame.clone()).is_ok());
                    } else {
                        recent_tracker.last_tick = start_time;
                    }

                    let elapsed = start_time.elapsed();
                    let target_interval = Duration::from_millis(16);
                    if elapsed < target_interval {
                        thread::sleep(target_interval - elapsed);
                    }
                }
            });
        }
    }

    pub fn start_stream(
        &self,
        engine: Arc<Mutex<AudioEngine>>,
        config_mgr: Arc<ConfigManager>,
        db: Arc<LibraryDatabase>,
        win_integration: Arc<WindowsIntegrationManager>,
        app: AppHandle,
        channel: Channel<RealtimeFrame>,
    ) {
        self.register_channel(
            "main".to_string(),
            channel,
            engine,
            config_mgr,
            db,
            win_integration,
            app,
        );
    }

    pub fn stop(&self) {
        self.running.store(false, Ordering::SeqCst);
        let mut chans = self.channels.lock();
        chans.clear();
    }
}
