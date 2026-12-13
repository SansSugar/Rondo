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
use crate::locale::is_system_chinese;
use crate::single_instance;

static EXIT_CLEANUP_DONE: AtomicBool = AtomicBool::new(false);
static PANIC_LOG_PATH: OnceLock<Mutex<PathBuf>> = OnceLock::new();

pub(crate) fn install_panic_hook() {
    let fallback_panic_log = std::env::temp_dir().join("rondo_panic.log");
    let panic_path_lock = PANIC_LOG_PATH.get_or_init(|| Mutex::new(fallback_panic_log));

    std::panic::set_hook(Box::new(move |info| {
        let err = format!("PANIC: {info}\n");
        let log_file = panic_path_lock.lock().clone();
        if let Some(parent) = log_file.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(&log_file, err);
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

fn cleanup_guard_and_exit(app: &tauri::AppHandle, code: i32) -> ! {
    if let Some(guard) = app.try_state::<single_instance::SingleInstanceGuard>() {
        guard.release();
    }
    app.cleanup_before_exit();
    std::process::exit(code);
}

#[cfg(target_os = "windows")]
fn to_wide_null(s: &str) -> Vec<u16> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(target_os = "windows")]
pub(crate) fn has_webview2_runtime(exe_dir: &Path) -> bool {
    if exe_dir.join("msedgewebview2.exe").is_file() {
        return true;
    }

    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, REG_SZ, RegCloseKey,
        RegOpenKeyExW, RegQueryValueExW,
    };

    fn query_non_empty_pv(root: HKEY, subkey: &str) -> bool {
        let wide_key = to_wide_null(subkey);
        let wide_val = to_wide_null("pv");
        let mut hkey = HKEY::default();
        let open_res =
            unsafe { RegOpenKeyExW(root, PCWSTR(wide_key.as_ptr()), 0, KEY_READ, &mut hkey) };
        if open_res.0 != 0 || hkey.is_invalid() {
            return false;
        }

        let mut reg_type = 0u32;
        let mut byte_len = 0u32;
        let query_res = unsafe {
            RegQueryValueExW(
                hkey,
                PCWSTR(wide_val.as_ptr()),
                None,
                Some(&mut reg_type as *mut u32 as *mut _),
                None,
                Some(&mut byte_len),
            )
        };

        let mut has_value = false;
        if query_res.0 == 0 && reg_type == REG_SZ.0 && byte_len > 2 {
            let mut buf = vec![0u16; (byte_len as usize).div_ceil(2)];
            let mut read_bytes = (buf.len() * 2) as u32;
            let read_res = unsafe {
                RegQueryValueExW(
                    hkey,
                    PCWSTR(wide_val.as_ptr()),
                    None,
                    Some(&mut reg_type as *mut u32 as *mut _),
                    Some(buf.as_mut_ptr() as *mut u8),
                    Some(&mut read_bytes),
                )
            };
            if read_res.0 == 0 {
                let actual_u16 = (read_bytes as usize / 2).min(buf.len());
                let ver = String::from_utf16_lossy(&buf[..actual_u16]);
                let trimmed = ver.trim_end_matches('\0').trim();
                has_value = !trimmed.is_empty() && trimmed != "0.0.0.0";
            }
        }

        unsafe {
            let _ = RegCloseKey(hkey);
        }
        has_value
    }

    const CLIENT_SUBKEY_WOW64: &str =
        r"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    const CLIENT_SUBKEY_NATIVE: &str =
        r"SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";

    query_non_empty_pv(HKEY_LOCAL_MACHINE, CLIENT_SUBKEY_WOW64)
        || query_non_empty_pv(HKEY_LOCAL_MACHINE, CLIENT_SUBKEY_NATIVE)
        || query_non_empty_pv(HKEY_CURRENT_USER, CLIENT_SUBKEY_NATIVE)
}

#[cfg(target_os = "windows")]
pub(crate) fn prompt_missing_webview2_and_exit(app: &tauri::AppHandle) -> ! {
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::{
        IDYES, MB_ICONWARNING, MB_SETFOREGROUND, MB_YESNO, MessageBoxW, SW_SHOWNORMAL,
    };

    const WEBVIEW2_URL: &str = "https://developer.microsoft.com/microsoft-edge/webview2/";
    let is_zh = is_system_chinese();
    let title = to_wide_null(if is_zh {
        "Rondo 缺少 WebView2 运行环境"
    } else {
        "Rondo - WebView2 Runtime Missing"
    });
    let body = to_wide_null(if is_zh {
        "未检测到 Microsoft Edge WebView2 Runtime，Rondo 需要此组件才能正常显示界面。\n\n\
         是否立即打开微软官方下载页面？\n\
         请在页面中下载并安装「常青引导程序」，完成后重新启动 Rondo 即可。"
    } else {
        "Microsoft Edge WebView2 Runtime was not detected. Rondo requires it to display its interface.\n\n\
         Open Microsoft's official download page now?\n\
         Download and install the Evergreen Bootstrapper, then relaunch Rondo."
    });

    let choice = unsafe {
        MessageBoxW(
            None,
            PCWSTR(body.as_ptr()),
            PCWSTR(title.as_ptr()),
            MB_YESNO | MB_ICONWARNING | MB_SETFOREGROUND,
        )
    };

    if choice == IDYES {
        let url_wide = to_wide_null(WEBVIEW2_URL);
        unsafe {
            ShellExecuteW(
                HWND::default(),
                w!("open"),
                PCWSTR(url_wide.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            );
        }
    }

    cleanup_guard_and_exit(app, 1);
}

pub(crate) fn show_startup_fatal_error(
    app: &tauri::AppHandle,
    log_path: &Path,
    message: &str,
) -> ! {
    if let Some(parent) = log_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(log_path, format!("FATAL: {message}\n"));
    eprintln!("FATAL: {message}");

    #[cfg(target_os = "windows")]
    {
        use windows::core::PCWSTR;
        use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};

        let is_zh = is_system_chinese();
        let title = to_wide_null(if is_zh {
            "Rondo 启动失败"
        } else {
            "Rondo Startup Error"
        });
        let body = to_wide_null(&if is_zh {
            format!("{message}\n\n错误日志已写入:\n{}", log_path.display())
        } else {
            format!("{message}\n\nError log written to:\n{}", log_path.display())
        });
        unsafe {
            MessageBoxW(
                None,
                PCWSTR(body.as_ptr()),
                PCWSTR(title.as_ptr()),
                MB_OK | MB_ICONERROR,
            );
        }
    }

    cleanup_guard_and_exit(app, 1);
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
    let Some(audio_state) = app.try_state::<AppAudioState>() else {
        return;
    };
    let args_slice = argv.get(1..).unwrap_or(&[]);
    let cwd_path = Path::new(cwd);
    let audio_paths = extract_audio_paths_from_args(args_slice, Some(cwd_path));
    if audio_paths.is_empty() {
        return;
    }
    let tracks = import_audio_paths(&audio_paths, &audio_state.db);
    if tracks.is_empty() {
        return;
    }

    if audio_state.frontend_ready.load(Ordering::Acquire) {
        let _ = app.emit("player://open-external-tracks", &tracks);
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
