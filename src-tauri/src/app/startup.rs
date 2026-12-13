use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use parking_lot::Mutex;
use tauri::{Emitter, Manager};

use crate::audio::{backend_str_to_code, AudioEngine};
use crate::config::{AppConfig, ConfigManager};
use crate::file_associations;
use crate::hotkey::GlobalHotkeyManager;
use crate::ipc::{
    load_library_track_into_engine, prewarm_track_media, AppAudioState, LyricWindowManager,
    PrewarmedTrackMedia,
};
use crate::library::cover_cache::gc_orphan_cover_cache;
use crate::library::models::Track;
use crate::library::scanner::{
    extract_audio_paths_from_args, import_audio_paths, sync_monitored_folders_on_startup,
};
use crate::library::LibraryDatabase;
use crate::single_instance;

pub(crate) use super::webview_check::{append_bounded_crash_log, show_startup_fatal_error};
#[cfg(target_os = "windows")]
pub(crate) use super::webview_check::{has_webview2_runtime, prompt_missing_webview2_and_exit};

static EXIT_CLEANUP_DONE: AtomicBool = AtomicBool::new(false);
static PANIC_LOG_PATH: OnceLock<Mutex<PathBuf>> = OnceLock::new();

pub(crate) fn install_panic_hook() {
    let fallback_panic_log = std::env::temp_dir().join("rondo_panic.log");
    let panic_path_lock = PANIC_LOG_PATH.get_or_init(|| Mutex::new(fallback_panic_log));

    std::panic::set_hook(Box::new(move |info| {
        let log_file = panic_path_lock.lock().clone();
        append_bounded_crash_log(&log_file, "PANIC", &info.to_string());
        eprintln!("PANIC: {info}");
    }));
}

pub(crate) fn update_panic_log_path(path: PathBuf) {
    if let Some(lock) = PANIC_LOG_PATH.get() {
        *lock.lock() = path;
    }
}

pub(crate) fn persist_and_flush_on_exit(app: &tauri::AppHandle) {
    if EXIT_CLEANUP_DONE.swap(true, Ordering::AcqRel) {
        return;
    }
    if let Some(lyric_mgr) = app.try_state::<LyricWindowManager>() {
        lyric_mgr.shutdown(app);
    }
    if let Some(hotkey_mgr) = app.try_state::<GlobalHotkeyManager>() {
        hotkey_mgr.shutdown();
    }
    if let Some(audio_state) = app.try_state::<AppAudioState>() {
        audio_state.stream_mgr.stop();
        let (track_id, pos_ms) = {
            let eng = audio_state.engine.lock();
            (eng.current_track_id(), eng.position_ms())
        };
        if let Some(tid) = track_id {
            audio_state.config_mgr.update_fast(|cfg| {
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
        audio_state.config_mgr.flush();
        audio_state.win_integration.shutdown();
    }
    if let Some(guard) = app.try_state::<single_instance::SingleInstanceGuard>() {
        guard.release();
    }
}

fn try_load_first_playable_track(
    eng: &mut AudioEngine,
    tracks: &[Track],
) -> Option<(Vec<Track>, Track, u32, u32)> {
    for (idx, candidate) in tracks.iter().enumerate() {
        let replay_gain =
            crate::library::metadata::read_replay_gain_info(Path::new(&candidate.file_path));
        match load_library_track_into_engine(eng, candidate, replay_gain, None, true) {
            Ok(snap) => {
                // 跳过已确认无法解码的前缀坏轨，将首个可播曲目置于队列首位并保留后续曲目
                let ordered = tracks[idx..].to_vec();
                return Some((ordered, candidate.clone(), snap.position_ms, snap.duration_ms));
            }
            Err(err) => {
                tracing::warn!("冷启动加载外部音频失败 ({}): {err}", candidate.file_path);
            }
        }
    }
    None
}

pub(crate) fn handle_forwarded_instance_args(
    app: &tauri::AppHandle,
    argv: &[String],
    cwd: &str,
) {
    super::windows::show_main_window(app);
    if app.try_state::<AppAudioState>().is_none() {
        return;
    }
    let args_vec: Vec<String> = argv.get(1..).unwrap_or(&[]).to_vec();
    if args_vec.is_empty() {
        return;
    }
    let cwd_owned = cwd.to_string();
    let app_handle = app.clone();

    // 避免在主线程 WM_COPYDATA 窗口过程内同步执行磁盘标签解析与 SQLite 写库导致界面未响应
    tauri::async_runtime::spawn_blocking(move || {
        let Some(audio_state) = app_handle.try_state::<AppAudioState>() else {
            return;
        };
        let cwd_path = Path::new(&cwd_owned);
        let audio_paths = extract_audio_paths_from_args(&args_vec, Some(cwd_path));
        if audio_paths.is_empty() {
            return;
        }
        let tracks = import_audio_paths(&audio_paths, &audio_state.db);
        if tracks.is_empty() {
            return;
        }

        if audio_state.frontend_ready.load(Ordering::Acquire) {
            let _ = app_handle.emit("player://open-external-tracks", &tracks);
            return;
        }

        // 前端尚未拉取冷启动列表前收到新实例参数：合入待处理队列，并在空闲时同步加载首曲
        let mut newly_loaded: Option<(Track, u32, u32)> = None;
        {
            let mut pending = audio_state.pending_launch_tracks.lock();
            for t in &tracks {
                if !pending.iter().any(|existing| existing.id == t.id) {
                    pending.push(t.clone());
                }
            }
            let mut eng = audio_state.engine.lock();
            if eng.current_track_id().is_none() {
                if let Some((_, loaded, pos_ms, dur_ms)) =
                    try_load_first_playable_track(&mut eng, &tracks)
                {
                    audio_state.config_mgr.update_fast(|cfg| {
                        let mut changed = false;
                        if cfg.playback.last_track_id != Some(loaded.id) {
                            cfg.playback.last_track_id = Some(loaded.id);
                            changed = true;
                        }
                        if cfg.playback.last_position_ms != 0 {
                            cfg.playback.last_position_ms = 0;
                            changed = true;
                        }
                        changed
                    });
                    newly_loaded = Some((loaded, pos_ms, dur_ms));
                }
            }
        }

        if let Some((loaded, pos_ms, dur_ms)) = newly_loaded {
            let custom_cover = audio_state
                .db
                .get_track_media_binding(loaded.id)
                .ok()
                .flatten()
                .and_then(|(_, c)| c)
                .map(PathBuf::from);
            audio_state
                .win_integration
                .on_track_changed(&loaded, pos_ms, dur_ms, true, custom_cover);
        }
    });
}

pub(crate) struct StartupInitBundle {
    pub engine: Arc<Mutex<AudioEngine>>,
    pub db: Arc<LibraryDatabase>,
    pub startup_cfg: AppConfig,
    pub launch_pending: Vec<Track>,
    pub initial_integration_track: Option<(Track, u32, u32, bool)>,
    pub prewarmed_media: Option<PrewarmedTrackMedia>,
}

enum LastTrackLookup {
    None,
    Ready(Track),
    MissingFile(String),
    NotFound(i64),
    DbError(String),
}

struct DbParallelInitOutput {
    db: LibraryDatabase,
    launch_tracks: Vec<Track>,
    last_track_lookup: LastTrackLookup,
    prewarmed_media: Option<PrewarmedTrackMedia>,
}

pub(crate) fn spawn_background_init(
    config_mgr: Arc<ConfigManager>,
    initial_cfg: AppConfig,
    db_path: PathBuf,
    covers_cache_dir: PathBuf,
    raw_cli_args: Vec<String>,
    current_dir: Option<PathBuf>,
    is_zh_sys: bool,
) -> std::io::Result<std::thread::JoinHandle<Result<StartupInitBundle, String>>> {
    let db_path_bg = db_path.clone();
    std::thread::Builder::new()
        .name("rondo-startup-init".to_string())
        .spawn(move || -> Result<StartupInitBundle, String> {
            let mut startup_cfg = initial_cfg;
            let req_backend_code = backend_str_to_code(&startup_cfg.settings.audio_backend);
            let req_latency_ms = startup_cfg.settings.buffer_latency_ms;
            let req_gapless = startup_cfg.settings.gapless_playback;
            let req_device_id = startup_cfg.settings.audio_device_id.clone();
            let last_track_id_for_db = startup_cfg.playback.last_track_id;

            // 利用 WASAPI 音频设备与主线程 WebView2 初始化的并行窗口，打开 SQLite 后顺手完成首曲封面热缓存、歌词解析与波形读取
            let db_join_handle = std::thread::Builder::new()
                .name("rondo-db-init".to_string())
                .spawn(move || -> Result<DbParallelInitOutput, rusqlite::Error> {
                    let db = LibraryDatabase::new(&db_path_bg)?;
                    let cli_audio_paths =
                        extract_audio_paths_from_args(&raw_cli_args, current_dir.as_deref());
                    let launch_tracks = if !cli_audio_paths.is_empty() {
                        import_audio_paths(&cli_audio_paths, &db)
                    } else {
                        Vec::new()
                    };

                    if let Some(first_launch) = launch_tracks.first() {
                        let prewarmed =
                            prewarm_track_media(&db, &covers_cache_dir, first_launch.clone());
                        return Ok(DbParallelInitOutput {
                            db,
                            launch_tracks,
                            last_track_lookup: LastTrackLookup::None,
                            prewarmed_media: Some(prewarmed),
                        });
                    }

                    let mut prewarmed_media = None;
                    let last_track_lookup = if let Some(track_id) = last_track_id_for_db {
                        match db.get_track_by_id(track_id) {
                            Ok(Some(track)) if Path::new(&track.file_path).is_file() => {
                                prewarmed_media = Some(prewarm_track_media(
                                    &db,
                                    &covers_cache_dir,
                                    track.clone(),
                                ));
                                LastTrackLookup::Ready(track)
                            }
                            Ok(Some(track)) => LastTrackLookup::MissingFile(track.file_path),
                            Ok(None) => LastTrackLookup::NotFound(track_id),
                            Err(err) => LastTrackLookup::DbError(err.to_string()),
                        }
                    } else {
                        LastTrackLookup::None
                    };

                    Ok(DbParallelInitOutput {
                        db,
                        launch_tracks,
                        last_track_lookup,
                        prewarmed_media,
                    })
                });

            let engine = AudioEngine::new_with_config(
                req_backend_code,
                req_latency_ms,
                req_gapless,
                req_device_id.as_deref(),
            )
            .map(|e| Arc::new(Mutex::new(e)))
            .map_err(|err| {
                if is_zh_sys {
                    format!("音频引擎初始化失败: {err}")
                } else {
                    format!("Failed to initialize audio engine: {err}")
                }
            })?;

            {
                let status = engine.lock().output_status();
                if status.exclusive_fallback
                    || status.device_fallback
                    || status.effective_backend != startup_cfg.settings.audio_backend
                    || status.effective_device_id != startup_cfg.settings.audio_device_id
                {
                    tracing::warn!(
                        "音频输出 {:?}/{:?} 初始化受限，已切换至 {} / {:?} (exclusive_fallback={}, device_fallback={})",
                        startup_cfg.settings.audio_backend,
                        startup_cfg.settings.audio_device_id,
                        status.effective_backend,
                        status.effective_device_id,
                        status.exclusive_fallback,
                        status.device_fallback
                    );
                    startup_cfg = config_mgr.update(|cfg| {
                        if status.effective_backend != "Null" {
                            cfg.settings.audio_backend = status.effective_backend.clone();
                        }
                        cfg.settings.buffer_latency_ms = status.buffer_latency_ms;
                        cfg.settings.audio_device_id = status.effective_device_id.clone();
                    });
                }
            }

            let db_init_output = match db_join_handle {
                Ok(h) => h.join().map_err(|_| {
                    if is_zh_sys {
                        "曲库数据库初始化线程异常中止".to_string()
                    } else {
                        "Library database initialization thread terminated unexpectedly".to_string()
                    }
                })?,
                Err(_) => LibraryDatabase::new(&db_path).map(|db| DbParallelInitOutput {
                    db,
                    launch_tracks: Vec::new(),
                    last_track_lookup: LastTrackLookup::None,
                    prewarmed_media: None,
                }),
            }
            .map_err(|err| {
                if is_zh_sys {
                    format!("曲库数据库初始化失败 ({}): {err}", db_path.display())
                } else {
                    format!(
                        "Failed to initialize library database ({}): {err}",
                        db_path.display()
                    )
                }
            })?;

            let DbParallelInitOutput {
                db: raw_db,
                launch_tracks,
                last_track_lookup,
                mut prewarmed_media,
            } = db_init_output;
            let db = Arc::new(raw_db);

            let mut launch_pending = Vec::new();
            let mut initial_integration_track: Option<(Track, u32, u32, bool)> = None;
            {
                let mut eng = engine.lock();
                eng.set_volume(startup_cfg.volume);
                eng.set_muted(startup_cfg.muted);
                eng.set_eq_enabled(startup_cfg.eq.enabled);
                eng.set_eq_preamp_enabled(startup_cfg.eq.preamp_enabled);
                for (i, &gain) in startup_cfg.eq.bands.iter().enumerate() {
                    eng.set_eq_band(i, gain);
                }
                eng.set_replay_gain_enabled(startup_cfg.eq.replay_gain_enabled);

                let loaded_from_launch = if !launch_tracks.is_empty() {
                    if let Some((ordered, loaded, pos_ms, dur_ms)) =
                        try_load_first_playable_track(&mut eng, &launch_tracks)
                    {
                        launch_pending = ordered;
                        config_mgr.update_fast(|cfg| {
                            let mut changed = false;
                            if cfg.playback.last_track_id != Some(loaded.id) {
                                cfg.playback.last_track_id = Some(loaded.id);
                                changed = true;
                            }
                            if cfg.playback.last_position_ms != 0 {
                                cfg.playback.last_position_ms = 0;
                                changed = true;
                            }
                            changed
                        });
                        if prewarmed_media
                            .as_ref()
                            .is_some_and(|media| media.track.id != loaded.id)
                        {
                            prewarmed_media = None;
                        }
                        initial_integration_track = Some((loaded, pos_ms, dur_ms, true));
                        true
                    } else {
                        prewarmed_media = None;
                        false
                    }
                } else {
                    false
                };

                if !loaded_from_launch {
                    match last_track_lookup {
                        LastTrackLookup::Ready(track) => {
                            let track_id = track.id;
                            let replay_gain = crate::library::metadata::read_replay_gain_info(
                                Path::new(&track.file_path),
                            );
                            match load_library_track_into_engine(
                                &mut eng,
                                &track,
                                replay_gain,
                                Some(startup_cfg.playback.last_position_ms),
                                false,
                            ) {
                                Ok(snap) => {
                                    initial_integration_track = Some((
                                        track,
                                        snap.position_ms,
                                        snap.duration_ms,
                                        false,
                                    ));
                                }
                                Err(err) => {
                                    tracing::warn!(
                                        "启动恢复上次曲目失败 (id={track_id}): {err}"
                                    );
                                    prewarmed_media = None;
                                    config_mgr.update_fast(|cfg| {
                                        let changed = cfg.playback.last_track_id.is_some()
                                            || cfg.playback.last_position_ms != 0;
                                        cfg.playback.last_track_id = None;
                                        cfg.playback.last_position_ms = 0;
                                        changed
                                    });
                                }
                            }
                        }
                        LastTrackLookup::MissingFile(path) => {
                            tracing::warn!("启动恢复跳过缺失文件: {path}");
                            prewarmed_media = None;
                            config_mgr.update_fast(|cfg| {
                                let changed = cfg.playback.last_track_id.is_some()
                                    || cfg.playback.last_position_ms != 0;
                                cfg.playback.last_track_id = None;
                                cfg.playback.last_position_ms = 0;
                                changed
                            });
                        }
                        LastTrackLookup::NotFound(track_id) => {
                            tracing::warn!(
                                "启动恢复未找到曲目记录 (id={track_id})，清除失效断点"
                            );
                            prewarmed_media = None;
                            config_mgr.update_fast(|cfg| {
                                let changed = cfg.playback.last_track_id.is_some()
                                    || cfg.playback.last_position_ms != 0;
                                cfg.playback.last_track_id = None;
                                cfg.playback.last_position_ms = 0;
                                changed
                            });
                        }
                        LastTrackLookup::DbError(err) => {
                            if let Some(track_id) = startup_cfg.playback.last_track_id {
                                tracing::warn!("启动查询上次曲目失败 (id={track_id}): {err}");
                            }
                            prewarmed_media = None;
                        }
                        LastTrackLookup::None => {
                            prewarmed_media = None;
                        }
                    }
                }
            }

            Ok(StartupInitBundle {
                engine,
                db,
                startup_cfg,
                launch_pending,
                initial_integration_track,
                prewarmed_media,
            })
        })
}

pub(crate) fn spawn_startup_library_scan(
    app: tauri::AppHandle,
    db: Arc<LibraryDatabase>,
    covers_cache_dir: PathBuf,
) {
    if let Err(err) = std::thread::Builder::new()
        .name("startup-library-scan".to_string())
        .spawn(move || {
            // 错峰让出冷启动首屏渲染与封面/曲库读取的磁盘 IOPS 与 SQLite 锁竞争窗口
            std::thread::sleep(std::time::Duration::from_millis(1800));
            let summary = sync_monitored_folders_on_startup(&db);
            if summary.has_changes() {
                tracing::info!(
                    "启动目录扫描完成：新增/更新 {} 条，移除 {} 条",
                    summary.added_or_updated,
                    summary.removed
                );
                let _ = app.emit("library://tracks-updated", ());
            }
            let _ = gc_orphan_cover_cache(&db, &covers_cache_dir);
            if let Some(app_paths) = app.try_state::<crate::app_paths::AppPaths>() {
                crate::updater::cleanup_stale_update_dirs(&app_paths.updates_dir());
            }
        })
    {
        tracing::warn!("启动目录扫描线程创建失败: {err}");
    }
}

pub(crate) fn spawn_file_association_repair() {
    if let Err(err) = std::thread::Builder::new()
        .name("repair-file-assoc".to_string())
        .spawn(|| {
            file_associations::repair_association_path_if_needed();
        })
    {
        tracing::warn!("启动文件关联自修线程创建失败: {err}");
    }
}
