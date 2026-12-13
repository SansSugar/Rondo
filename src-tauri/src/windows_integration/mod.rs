mod smtc;
mod taskbar_progress;

use std::path::PathBuf;
use std::sync::Arc;
use tauri::AppHandle;

use crate::library::db::LibraryDatabase;
use crate::library::models::Track;

pub use smtc::{ms_to_winrt_timespan, timespan_to_ms};
pub use taskbar_progress::{TaskbarProgressMode, TaskbarThrottleState};

#[cfg(target_os = "windows")]
mod imp {
    use super::*;
    use std::ffi::c_void;
    use std::path::Path;
    use std::sync::mpsc::{self, Sender};
    use std::time::{Duration, Instant};
    use parking_lot::Mutex;
    use tauri::Manager;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Threading::GetCurrentThreadId;

    use super::smtc::{run_smtc_worker, SmtcCmd};
    use super::taskbar_progress::{
        apply_taskbar_progress_on_main_thread, cleanup_taskbar_on_main_thread,
        install_taskbar_subclass,
    };

    const SMTC_TIMELINE_SYNC_INTERVAL_MS: u64 = 5000;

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

        pub(in crate::windows_integration) fn take_taskbar_resync_snapshot(
            &self,
        ) -> (TaskbarProgressMode, u32, u32) {
            let mut rt = self.runtime.lock();
            rt.taskbar.dirty_while_hidden = false;
            (
                rt.taskbar.latest_mode,
                rt.taskbar.latest_pos_ms,
                rt.taskbar.latest_dur_ms,
            )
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
            let (mode, pos_ms, dur_ms) = self.take_taskbar_resync_snapshot();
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
            // SMTC 工作线程绑定于主线程 STA 窗口句柄，严禁在主线程同步阻塞 join 防止跨 COM 套间互锁
            let handle_opt = self.smtc_thread.lock().take();
            let current_tid = unsafe { GetCurrentThreadId() };
            let on_main_thread = current_tid == self.main_thread_id;
            if let Some(handle) = handle_opt {
                if on_main_thread {
                    drop(handle);
                } else {
                    let (done_tx, done_rx) = mpsc::channel::<()>();
                    let _ = std::thread::Builder::new()
                        .name("rondo-smtc-join".to_string())
                        .spawn(move || {
                            let _ = handle.join();
                            let _ = done_tx.send(());
                        });
                    let _ = done_rx.recv_timeout(Duration::from_millis(300));
                }
            }

            let hwnd_val = self.main_hwnd;
            if on_main_thread {
                cleanup_taskbar_on_main_thread(hwnd_val);
            } else {
                let (tx, rx) = mpsc::channel::<()>();
                if self
                    .app
                    .run_on_main_thread(move || {
                        cleanup_taskbar_on_main_thread(hwnd_val);
                        let _ = tx.send(());
                    })
                    .is_ok()
                {
                    let _ = rx.recv_timeout(Duration::from_millis(500));
                }
            }
        }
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
