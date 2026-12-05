use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use parking_lot::{Condvar, Mutex};
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter};

use crate::audio::{AbRepeatState, AudioEngine, SpectrumProcessor, FFT_SIZE};
use crate::config::ConfigManager;
use crate::library::db::LibraryDatabase;
use crate::windows_integration::WindowsIntegrationManager;

const PLAYBACK_POSITION_PERSIST_INTERVAL: Duration = Duration::from_secs(10);
const RECENT_PLAY_THRESHOLD_MS: u64 = 30_000;
const ACTIVE_FRAME_INTERVAL: Duration = Duration::from_millis(16);
const IDLE_POLL_INTERVAL: Duration = Duration::from_millis(200);
const ENDED_NOTIFY_THROTTLE: Duration = Duration::from_millis(1500);

#[cfg(target_os = "windows")]
fn is_hwnd_actively_visible(raw_hwnd: isize) -> bool {
    if raw_hwnd == 0 {
        return true;
    }
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{IsIconic, IsWindowVisible};
    let hwnd = HWND(raw_hwnd as *mut std::ffi::c_void);
    unsafe { IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool() }
}

#[cfg(not(target_os = "windows"))]
fn is_hwnd_actively_visible(_raw_hwnd: isize) -> bool {
    true
}

struct RegisteredChannel {
    id: u64,
    hwnd: isize,
    channel: Channel<RealtimeFrame>,
}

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
    channels: Arc<Mutex<HashMap<String, RegisteredChannel>>>,
    next_channel_id: Arc<AtomicU64>,
    active_generation: Arc<AtomicU64>,
    next_generation: AtomicU64,
    worker: Mutex<Option<JoinHandle<()>>>,
    wake_pair: Arc<(Mutex<bool>, Condvar)>,
}

impl StreamManager {
    pub fn new() -> Self {
        Self {
            channels: Arc::new(Mutex::new(HashMap::new())),
            next_channel_id: Arc::new(AtomicU64::new(1)),
            active_generation: Arc::new(AtomicU64::new(0)),
            next_generation: AtomicU64::new(1),
            worker: Mutex::new(None),
            wake_pair: Arc::new((Mutex::new(false), Condvar::new())),
        }
    }

    fn notify_worker(&self) {
        let (lock, cvar) = &*self.wake_pair;
        let mut signaled = lock.lock();
        *signaled = true;
        cvar.notify_all();
    }

    /// 窗口显隐/最小化状态切换时立即唤醒推流线程，消除 200ms 空闲轮询延迟。
    pub fn wake(&self) {
        self.notify_worker();
    }

    /// 注册或覆盖窗口的实时推流通道；首次注册时按需启动全局 60fps 推流线程，发送失败的通道自动移除。
    pub fn register_channel(
        &self,
        window_label: String,
        window_hwnd: isize,
        channel: Channel<RealtimeFrame>,
        engine: Arc<Mutex<AudioEngine>>,
        config_mgr: Arc<ConfigManager>,
        db: Arc<LibraryDatabase>,
        win_integration: Arc<WindowsIntegrationManager>,
        app: AppHandle,
    ) {
        let chan_id = self.next_channel_id.fetch_add(1, Ordering::Relaxed);
        {
            let mut chans = self.channels.lock();
            chans.insert(
                window_label,
                RegisteredChannel {
                    id: chan_id,
                    hwnd: window_hwnd,
                    channel,
                },
            );
        }
        self.notify_worker();

        let mut worker_guard = self.worker.lock();
        if worker_guard.is_none() {
            let my_gen = self.next_generation.fetch_add(1, Ordering::Relaxed);
            self.active_generation.store(my_gen, Ordering::Release);

            let active_generation = self.active_generation.clone();
            let channels = self.channels.clone();
            let wake_pair = self.wake_pair.clone();

            match thread::Builder::new()
                .name("rondo-realtime-stream".to_string())
                .spawn(move || {
                    let mut sp = SpectrumProcessor::new();
                    let mut last_position_persist_at = Instant::now();
                    let mut recent_tracker = RecentPlayTracker::new(Instant::now());
                    let mut last_ended_notify: Option<(u64, Option<i64>, Instant)> = None;
                    let mut last_main_active: Option<bool> = None;

                    while active_generation.load(Ordering::Acquire) == my_gen {
                        let start_time = Instant::now();

                        let channel_snapshot: Vec<(String, u64, bool, Channel<RealtimeFrame>)> = {
                            let chans = channels.lock();
                            chans
                                .iter()
                                .map(|(label, entry)| {
                                    (
                                        label.clone(),
                                        entry.id,
                                        is_hwnd_actively_visible(entry.hwnd),
                                        entry.channel.clone(),
                                    )
                                })
                                .collect()
                        };
                        let has_channels = !channel_snapshot.is_empty();
                        let has_main_channel = channel_snapshot
                            .iter()
                            .any(|(label, ..)| label == "main");
                        let main_active = channel_snapshot
                            .iter()
                            .any(|(label, _, active, _)| label == "main" && *active);
                        let any_active_channel = channel_snapshot
                            .iter()
                            .any(|(_, _, active, _)| *active);
                        // 仅主窗口渲染频谱；桌面歌词与最小化/托盘隐藏期间跳过 1024 点 FFT
                        let need_fft = main_active;

                        let (
                            gapless_new_track_id,
                            play_session_id,
                            is_playing,
                            is_ended,
                            track_id,
                            position_ms,
                            duration_ms,
                            sample_rate,
                            channel_payload,
                        ) = {
                            let mut eng = engine.lock();
                            let gapless_tid = eng.poll_gapless_transition();
                            eng.poll_device_health();
                            let is_playing = eng.is_playing();
                            let is_ended = eng.is_track_ended();
                            let track_id = eng.current_track_id();
                            let session_id = eng.play_session_id();
                            let pos_ms = eng.position_ms();
                            let dur_ms = eng.duration_ms();
                            let sr = eng.sample_rate();

                            let payload = if has_channels {
                                let samples = if need_fft && is_playing {
                                    eng.get_fft_samples()
                                } else {
                                    [0.0f32; FFT_SIZE]
                                };
                                Some((eng.volume(), eng.is_muted(), eng.ab_repeat_state(), samples))
                            } else {
                                None
                            };

                            (
                                gapless_tid,
                                session_id,
                                is_playing,
                                is_ended,
                                track_id,
                                pos_ms,
                                dur_ms,
                                sr,
                                payload,
                            )
                        };

                        let dt_ms = start_time
                            .saturating_duration_since(recent_tracker.last_tick)
                            .as_millis()
                            .min(250) as u64;
                        recent_tracker.last_tick = start_time;

                        if play_session_id != recent_tracker.session_id
                            || track_id != recent_tracker.track_id
                        {
                            recent_tracker.session_id = play_session_id;
                            recent_tracker.track_id = track_id;
                            recent_tracker.accumulated_ms = 0;
                            recent_tracker.recorded = false;
                        }

                        if !recent_tracker.recorded && is_playing {
                            if let Some(tid) = track_id {
                                recent_tracker.accumulated_ms =
                                    recent_tracker.accumulated_ms.saturating_add(dt_ms);
                                let threshold_ms =
                                    RecentPlayTracker::compute_threshold_ms(duration_ms);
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
                                    duration_ms,
                                    true,
                                    custom_cover,
                                );
                                let _ = app.emit("player://gapless-switched", &track);
                                let _ = app.emit("player://track-changed", &track);
                            }
                        } else {
                            win_integration.on_realtime_tick(
                                is_playing,
                                track_id.is_some() || duration_ms > 0,
                                position_ms,
                                duration_ms,
                            );
                            if is_playing
                                && start_time.duration_since(last_position_persist_at)
                                    >= PLAYBACK_POSITION_PERSIST_INTERVAL
                            {
                                last_position_persist_at = start_time;
                                if let Some(tid) = track_id {
                                    config_mgr.update(|cfg| {
                                        cfg.playback.last_track_id = Some(tid);
                                        cfg.playback.last_position_ms = position_ms;
                                    });
                                }
                            }
                        }

                        let track_ended_now =
                            is_ended || (duration_ms > 0 && position_ms >= duration_ms);
                        let should_notify_main_ended = if !main_active
                            && has_main_channel
                            && track_ended_now
                        {
                            let due = match last_ended_notify {
                                None => true,
                                Some((prev_sid, prev_tid, prev_at)) => {
                                    prev_sid != play_session_id
                                        || prev_tid != track_id
                                        || start_time.duration_since(prev_at)
                                            >= ENDED_NOTIFY_THROTTLE
                                }
                            };
                            if due {
                                last_ended_notify =
                                    Some((play_session_id, track_id, start_time));
                            }
                            due
                        } else {
                            if !track_ended_now {
                                last_ended_notify = None;
                            }
                            false
                        };

                        if let Some((volume, is_muted, ab_state, samples)) = channel_payload {
                            if any_active_channel || should_notify_main_ended {
                                let main_spectrum = if need_fft {
                                    sp.compute_spectrum(&samples, sample_rate).to_vec()
                                } else {
                                    Vec::new()
                                };
                                let lite_frame = RealtimeFrame {
                                    position_ms,
                                    duration_ms,
                                    is_playing,
                                    is_ended,
                                    track_id,
                                    volume,
                                    is_muted,
                                    ab_state: ab_state.clone(),
                                    spectrum: Vec::new(),
                                };
                                let main_frame = if main_active {
                                    Some(RealtimeFrame {
                                        position_ms,
                                        duration_ms,
                                        is_playing,
                                        is_ended,
                                        track_id,
                                        volume,
                                        is_muted,
                                        ab_state,
                                        spectrum: main_spectrum,
                                    })
                                } else {
                                    None
                                };

                                let mut dead_channels: Vec<(String, u64)> = Vec::new();
                                for (label, cid, active, ch) in &channel_snapshot {
                                    let send_res = if label == "main" {
                                        if let Some(ref frame) = main_frame {
                                            Some(ch.send(frame.clone()))
                                        } else if should_notify_main_ended {
                                            Some(ch.send(lite_frame.clone()))
                                        } else {
                                            None
                                        }
                                    } else if *active {
                                        Some(ch.send(lite_frame.clone()))
                                    } else {
                                        None
                                    };
                                    if matches!(send_res, Some(Err(_))) {
                                        dead_channels.push((label.clone(), *cid));
                                    }
                                }
                                if !dead_channels.is_empty() {
                                    let mut chans = channels.lock();
                                    for (label, cid) in dead_channels {
                                        if chans.get(&label).map(|entry| entry.id) == Some(cid) {
                                            chans.remove(&label);
                                        }
                                    }
                                }
                            }
                        }

                        // 恢复可见时先推送完首帧最新进度与频谱，再通知前端恢复动效，避免首帧旧值跳变
                        if has_main_channel {
                            if last_main_active != Some(main_active) {
                                last_main_active = Some(main_active);
                                let _ = app.emit_to("main", "window://visibility-active", main_active);
                            }
                        } else {
                            last_main_active = None;
                        }

                        if active_generation.load(Ordering::Acquire) != my_gen {
                            break;
                        }

                        let target_interval = if any_active_channel {
                            ACTIVE_FRAME_INTERVAL
                        } else {
                            IDLE_POLL_INTERVAL
                        };
                        let elapsed = start_time.elapsed();
                        if elapsed < target_interval {
                            let wait_dur = target_interval - elapsed;
                            let (lock, cvar) = &*wake_pair;
                            let mut signaled = lock.lock();
                            if !*signaled {
                                cvar.wait_for(&mut signaled, wait_dur);
                            }
                            *signaled = false;
                        }
                    }
                }) {
                Ok(handle) => {
                    *worker_guard = Some(handle);
                }
                Err(err) => {
                    self.active_generation.store(0, Ordering::Release);
                    tracing::error!("启动 60fps 实时推流线程失败: {err}");
                }
            }
        }
    }

    pub fn stop(&self) {
        let mut worker_guard = self.worker.lock();
        self.active_generation.store(0, Ordering::Release);
        {
            let mut chans = self.channels.lock();
            chans.clear();
        }
        self.notify_worker();
        if let Some(handle) = worker_guard.take() {
            let _ = handle.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_stream_manager_stop_is_idempotent_without_worker() {
        let mgr = StreamManager::new();
        assert_eq!(mgr.active_generation.load(Ordering::Acquire), 0);
        mgr.stop();
        mgr.stop();
        assert!(mgr.worker.lock().is_none());
        assert!(mgr.channels.lock().is_empty());
    }

    #[test]
    fn test_stream_manager_stop_joins_active_worker_and_resets_generation() {
        let mgr = StreamManager::new();
        let active_gen = mgr.active_generation.clone();
        let wake_pair = mgr.wake_pair.clone();
        let my_gen = mgr.next_generation.fetch_add(1, Ordering::Relaxed);
        active_gen.store(my_gen, Ordering::Release);

        let handle = thread::spawn(move || {
            while active_gen.load(Ordering::Acquire) == my_gen {
                let (lock, cvar) = &*wake_pair;
                let mut signaled = lock.lock();
                if !*signaled {
                    cvar.wait_for(&mut signaled, Duration::from_millis(200));
                }
                *signaled = false;
            }
        });
        *mgr.worker.lock() = Some(handle);

        mgr.stop();
        assert_eq!(mgr.active_generation.load(Ordering::Acquire), 0);
        assert!(mgr.worker.lock().is_none());
    }
}
