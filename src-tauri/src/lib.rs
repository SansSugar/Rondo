use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use parking_lot::Mutex;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, WebviewUrl, WebviewWindowBuilder,
};

pub mod app_paths;
pub mod audio;
pub mod config;
pub mod file_associations;
pub mod hotkey;
pub mod ipc;
pub mod library;
pub mod locale;
pub mod single_instance;
pub mod updater;
pub mod windows_integration;

use app_paths::{resolve_app_paths, AppPaths};
use audio::{backend_str_to_code, AudioEngine};
use config::ConfigManager;
use hotkey::GlobalHotkeyManager;
use ipc::{
    add_track_to_playlist, add_tracks_to_playlist, adjust_track_lyric_offset, apply_file_associations, batch_set_tracks_favorite,
    bind_track_cover_dialog, bind_track_lyric_dialog, clean_missing_tracks, clear_file_associations, clear_playlist_tracks, clear_recent_tracks,
    create_library_playlist, cycle_ab_repeat, delete_library_playlist, export_playlist_to_m3u8, extract_track_cover,
    fetch_and_apply_online_cover, fetch_and_apply_online_lyric, get_app_config, get_audio_output_status,
    get_file_association_status, get_global_hotkey_status, get_library_playlists,
    get_library_tracks, get_monitored_folders, get_player_snapshot, get_playlist_tracks, get_recent_tracks, get_track_lyrics, get_track_waveform,
    list_audio_output_devices, load_library_track_into_engine, open_windows_default_apps, pause_track, pick_folder, play_library_track, play_track,
    preload_next_library_track, probe_global_hotkey, reconfigure_audio_output, remove_monitored_folder, remove_recent_tracks,
    remove_track_from_playlist, remove_tracks_from_playlist, rename_library_playlist, reorder_playlist_tracks, reset_settings_config, resume_track,
    reveal_track_in_explorer, scan_library_folder, search_online_metadata,
    seek_track, set_eq_band, set_eq_enabled, set_eq_preamp_enabled, set_eq_preset, set_gapless_playback, set_global_hotkeys_suspended,
    set_replay_gain, set_track_muted, set_track_volume,
    finish_lyric_window_drag, get_lyric_window_state, pull_out_to_desktop_lyric,
    set_lyric_auto_hide_fullscreen, set_lyric_window_always_on_top, set_lyric_window_locked,
    set_lyric_window_mode, set_lyric_window_visible, start_lyric_window_drag,
    start_realtime_stream, stop_track, sync_global_hotkeys, sync_locale_texts,
    take_pending_launch_tracks,
    toggle_lyric_window, toggle_track_favorite,
    update_dock_button_order, update_eq_config, update_library_sort_config, update_playback_session, update_settings_config,
    AppAudioState, LyricWindowManager, StreamManager, TrayMenuHandles,
};
use library::models::Track;
use library::scanner::{
    extract_audio_paths_from_args, import_audio_paths, sync_monitored_folders_on_startup,
};
use library::LibraryDatabase;
use locale::{is_system_chinese, BackendLocaleTexts, LocaleTextsState};
use windows_integration::WindowsIntegrationManager;

#[tauri::command]
fn app_minimize(window: tauri::Window) {
    let _ = window.minimize();
    if let Some(st) = window.app_handle().try_state::<AppAudioState>() {
        st.stream_mgr.wake();
    }
}

#[tauri::command]
fn app_toggle_maximize(window: tauri::Window) {
    if let Ok(is_max) = window.is_maximized() {
        if is_max {
            let _ = window.unmaximize();
        } else {
            let _ = window.maximize();
        }
    }
}

#[tauri::command]
fn app_close(window: tauri::Window) {
    // 关闭按钮仅隐藏至系统托盘以保持后台播放
    let _ = window.hide();
    if let Some(st) = window.app_handle().try_state::<AppAudioState>() {
        st.stream_mgr.wake();
    }
}

static EXIT_CLEANUP_DONE: AtomicBool = AtomicBool::new(false);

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
fn has_webview2_runtime(exe_dir: &Path) -> bool {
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
fn prompt_missing_webview2_and_exit(app: &tauri::AppHandle) -> ! {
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

fn show_startup_fatal_error(app: &tauri::AppHandle, log_path: &Path, message: &str) -> ! {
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
        match load_library_track_into_engine(eng, candidate, None, true) {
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

fn handle_forwarded_instance_args(app: &tauri::AppHandle, argv: &[String], cwd: &str) {
    show_main_window(app);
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
            if let Some((_, loaded, pos_ms, dur_ms)) = try_load_first_playable_track(&mut eng, &tracks) {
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

#[tauri::command]
fn app_exit(app: tauri::AppHandle) {
    persist_and_flush_on_exit(&app);
    app.exit(0);
}

#[tauri::command]
fn app_start_dragging(window: tauri::Window) {
    let _ = window.start_dragging();
}

/// 唤醒并聚焦主窗口（用于单实例唤醒与系统托盘左键点击，仅展示不隐藏）。
fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    if let Some(st) = app.try_state::<AppAudioState>() {
        st.win_integration.resync_taskbar();
        st.stream_mgr.wake();
    }
}

static PANIC_LOG_PATH: OnceLock<Mutex<PathBuf>> = OnceLock::new();

#[cfg(target_os = "windows")]
pub(crate) fn apply_native_window_icon_raw(raw_hwnd: isize) {
    if raw_hwnd == 0 {
        return;
    }

    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, LoadImageW, SendMessageW, ICON_BIG, ICON_SMALL, IMAGE_ICON, LR_SHARED,
        SM_CXICON, SM_CXSMICON, SM_CYICON, SM_CYSMICON, SYSTEM_METRICS_INDEX, WM_SETICON,
    };

    const APP_ICON_RES_ID: usize = 32512;

    let hwnd = HWND(raw_hwnd as *mut std::ffi::c_void);
    let Ok(hmodule) = (unsafe { GetModuleHandleW(None) }) else {
        return;
    };
    let hinst = HINSTANCE(hmodule.0);

    let dpi = match unsafe { GetDpiForWindow(hwnd) } {
        0 => 96,
        d => d,
    };

    let metric = |index: SYSTEM_METRICS_INDEX, fallback: i32| -> i32 {
        let v = unsafe { GetSystemMetricsForDpi(index, dpi) };
        if v > 0 {
            return v;
        }
        let sys = unsafe { GetSystemMetrics(index) };
        if sys > 0 {
            sys
        } else {
            fallback
        }
    };

    // 覆盖 tao 通过 CreateIcon(8-bpp AND mask) 生成的破损窗口图标，改用 PE 内嵌原生图标资源
    let icon_targets = [
        (
            ICON_SMALL,
            metric(SM_CXSMICON, 16),
            metric(SM_CYSMICON, 16),
        ),
        (ICON_BIG, metric(SM_CXICON, 32), metric(SM_CYICON, 32)),
    ];

    for (icon_slot, cx, cy) in icon_targets {
        if let Ok(handle) = unsafe {
            LoadImageW(
                hinst,
                PCWSTR(APP_ICON_RES_ID as *const u16),
                IMAGE_ICON,
                cx,
                cy,
                LR_SHARED,
            )
        } {
            if !handle.is_invalid() {
                unsafe {
                    SendMessageW(
                        hwnd,
                        WM_SETICON,
                        WPARAM(icon_slot as usize),
                        LPARAM(handle.0 as isize),
                    );
                }
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn apply_native_window_icon_raw(_raw_hwnd: isize) {}

fn build_main_window(app: &tauri::App, app_paths: &AppPaths) -> tauri::Result<()> {
    let webview_dir = &app_paths.webview_dir;

    let main_window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
        .title("Rondo")
        .inner_size(980.0, 620.0)
        .min_inner_size(840.0, 560.0)
        .resizable(true)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .disable_drag_drop_handler()
        .center()
        .data_directory(webview_dir.clone())
        .build()?;
    let _ = main_window.set_shadow(false);
    apply_native_window_icon_raw(main_window.hwnd().ok().map(|h| h.0 as isize).unwrap_or(0));

    Ok(())
}

/// 在主线程按需幂等创建 `desktop-lyric` 与 `lyric-toolbar` 副窗（严禁在未开启桌面歌词时冷启动预创建）。
pub(crate) fn build_lyric_windows_on_main_thread(app: &tauri::AppHandle) -> Result<(), String> {
    let app_paths = app
        .try_state::<AppPaths>()
        .ok_or_else(|| "应用路径尚未初始化，无法创建歌词副窗".to_string())?;
    let webview_dir = app_paths.webview_dir.clone();

    if app.get_webview_window("desktop-lyric").is_none() {
        let desktop_lyric = WebviewWindowBuilder::new(app, "desktop-lyric", WebviewUrl::default())
            .title("Rondo 桌面/任务栏歌词")
            .inner_size(440.0, 48.0)
            .resizable(false)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .focused(false)
            .focusable(false)
            .shadow(false)
            .visible(false)
            .data_directory(webview_dir.clone())
            .build()
            .map_err(|e| format!("创建 desktop-lyric 窗口失败: {e}"))?;
        // 透明浮层无需任务栏图标，避免在剥离 WS_CAPTION 前发送 WM_SETICON 触发非客户区绘制；
        // 创建后立即锁死纯 WS_POPUP 无边框样式与非客户区消息拦截
        ipc::taskbar_lyric::init_lyric_window_frame_on_create(&desktop_lyric);
    }

    if app.get_webview_window("lyric-toolbar").is_none() {
        let lyric_toolbar = WebviewWindowBuilder::new(app, "lyric-toolbar", WebviewUrl::default())
            .title("Rondo 歌词悬浮控制栏")
            .inner_size(
                ipc::taskbar_lyric::TOOLBAR_CAPSULE_WIDTH_DP,
                ipc::taskbar_lyric::TOOLBAR_HEIGHT_DP,
            )
            .resizable(false)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .focused(false)
            .focusable(false)
            .shadow(false)
            .visible(false)
            .data_directory(webview_dir)
            .build()
            .map_err(|e| format!("创建 lyric-toolbar 窗口失败: {e}"))?;
        ipc::taskbar_lyric::init_lyric_window_frame_on_create(&lyric_toolbar);
    }

    Ok(())
}

fn build_cover_http_response(
    status: u16,
    mime: &str,
    cache_control: &str,
    body: Vec<u8>,
) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", mime)
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Allow-Methods", "GET, OPTIONS")
        .header("Cross-Origin-Resource-Policy", "cross-origin")
        .header("Cache-Control", cache_control)
        .body(body)
        .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
}

pub fn run() {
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

    tracing_subscriber::fmt::init();

    tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("rondo-cover", move |ctx, request, responder| {
            if request.method() == tauri::http::Method::OPTIONS {
                responder.respond(build_cover_http_response(
                    204,
                    "text/plain",
                    "public, max-age=31536000",
                    Vec::new(),
                ));
                return;
            }

            let path = request.uri().path().trim_matches('/');
            let mut parts = path.split('/');
            let parsed = match (parts.next(), parts.next(), parts.next()) {
                (Some(hash), Some(tier_str), None) if library::is_valid_cover_hash(hash) => {
                    library::CoverSizeTier::from_str_strict(tier_str)
                        .map(|tier| (hash.to_string(), tier))
                }
                _ => None,
            };

            let Some((hash, tier)) = parsed else {
                responder.respond(build_cover_http_response(
                    404,
                    "text/plain",
                    "no-store",
                    Vec::new(),
                ));
                return;
            };

            let app_handle = ctx.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                let Some(app_paths) = app_handle.try_state::<AppPaths>() else {
                    responder.respond(build_cover_http_response(
                        404,
                        "text/plain",
                        "no-store",
                        Vec::new(),
                    ));
                    return;
                };
                let cache_dir = app_paths.covers_cache_dir();
                let audio_state = app_handle.try_state::<AppAudioState>();
                let db_ref = audio_state.as_ref().map(|st| st.db.as_ref());
                match library::load_cached_cover_response(&cache_dir, db_ref, &hash, tier) {
                    Some((mime, bytes)) => responder.respond(build_cover_http_response(
                        200,
                        mime,
                        "public, max-age=31536000, immutable",
                        bytes,
                    )),
                    None => responder.respond(build_cover_http_response(
                        404,
                        "text/plain",
                        "no-store",
                        Vec::new(),
                    )),
                }
            });
        })
        .setup(|app| {
            let app_paths = resolve_app_paths(app.handle());
            let early_forwarded_args: Arc<Mutex<Vec<(Vec<String>, String)>>> =
                Arc::new(Mutex::new(Vec::new()));
            let early_forwarded_for_cb = early_forwarded_args.clone();

            match single_instance::acquire_or_forward(
                app.handle().clone(),
                &app_paths.data_dir,
                move |app_handle, argv, cwd| {
                    tracing::info!("检测到同数据目录新实例启动，将已有实例窗口置顶唤醒");
                    if app_handle.try_state::<AppAudioState>().is_some() {
                        handle_forwarded_instance_args(app_handle, &argv, &cwd);
                    } else {
                        show_main_window(app_handle);
                        early_forwarded_for_cb.lock().push((argv, cwd));
                    }
                },
            ) {
                single_instance::AcquireResult::Forwarded => {
                    app.handle().cleanup_before_exit();
                    std::process::exit(0);
                }
                single_instance::AcquireResult::Primary(guard) => {
                    app.manage(guard);
                }
            }

            #[cfg(target_os = "windows")]
            if !has_webview2_runtime(&app_paths.exe_dir) {
                tracing::error!("未检测到 WebView2 Runtime，弹出官方下载引导");
                prompt_missing_webview2_and_exit(app.handle());
            }

            let is_zh_sys = is_system_chinese();
            if let Err(err) = std::fs::create_dir_all(&app_paths.data_dir) {
                show_startup_fatal_error(
                    app.handle(),
                    &app_paths.panic_log_path(),
                    &if is_zh_sys {
                        format!("无法创建应用数据目录 ({}): {err}", app_paths.data_dir.display())
                    } else {
                        format!(
                            "Failed to create application data directory ({}): {err}",
                            app_paths.data_dir.display()
                        )
                    },
                );
            }
            if let Err(err) = std::fs::create_dir_all(&app_paths.webview_dir) {
                show_startup_fatal_error(
                    app.handle(),
                    &app_paths.panic_log_path(),
                    &if is_zh_sys {
                        format!(
                            "无法创建 WebView 缓存目录 ({}): {err}",
                            app_paths.webview_dir.display()
                        )
                    } else {
                        format!(
                            "Failed to create WebView cache directory ({}): {err}",
                            app_paths.webview_dir.display()
                        )
                    },
                );
            }
            if let Some(lock) = PANIC_LOG_PATH.get() {
                *lock.lock() = app_paths.panic_log_path();
            }
            app.manage(app_paths.clone());

            let db_path = app_paths.db_path();
            let config_path = app_paths.config_path();
            let config_mgr = Arc::new(ConfigManager::new(config_path));
            let initial_cfg = config_mgr.snapshot_core();

            let raw_cli_args: Vec<String> = std::env::args().skip(1).collect();
            let current_dir = std::env::current_dir().ok();

            struct StartupInitBundle {
                engine: Arc<Mutex<AudioEngine>>,
                db: Arc<LibraryDatabase>,
                startup_cfg: config::AppConfig,
                launch_pending: Vec<Track>,
                initial_integration_track: Option<(Track, u32, u32, bool)>,
            }

            let config_mgr_bg = config_mgr.clone();
            let db_path_bg = db_path.clone();
            let bg_init_handle = std::thread::Builder::new()
                .name("rondo-startup-init".to_string())
                .spawn(move || -> Result<StartupInitBundle, String> {
                    let mut startup_cfg = initial_cfg;
                    let req_backend_code = backend_str_to_code(&startup_cfg.settings.audio_backend);
                    let req_latency_ms = startup_cfg.settings.buffer_latency_ms;
                    let req_gapless = startup_cfg.settings.gapless_playback;
                    let req_device_id = startup_cfg.settings.audio_device_id.clone();

                    // 并行初始化音频引擎与 SQLite 曲库，并与主线程 WebView2 创建形成三路并发
                    let db_join_handle = std::thread::Builder::new()
                        .name("rondo-db-init".to_string())
                        .spawn(move || LibraryDatabase::new(&db_path_bg));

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
                            startup_cfg = config_mgr_bg.update(|cfg| {
                                if status.effective_backend != "Null" {
                                    cfg.settings.audio_backend = status.effective_backend.clone();
                                }
                                cfg.settings.buffer_latency_ms = status.buffer_latency_ms;
                                cfg.settings.audio_device_id = status.effective_device_id.clone();
                            });
                        }
                    }

                    let db_res = match db_join_handle {
                        Ok(h) => h.join().map_err(|_| {
                            if is_zh_sys {
                                "曲库数据库初始化线程异常中止".to_string()
                            } else {
                                "Library database initialization thread terminated unexpectedly"
                                    .to_string()
                            }
                        })?,
                        Err(_) => LibraryDatabase::new(&db_path),
                    };
                    let db = db_res.map(Arc::new).map_err(|err| {
                        if is_zh_sys {
                            format!("曲库数据库初始化失败 ({}): {err}", db_path.display())
                        } else {
                            format!(
                                "Failed to initialize library database ({}): {err}",
                                db_path.display()
                            )
                        }
                    })?;

                    let cli_audio_paths =
                        extract_audio_paths_from_args(&raw_cli_args, current_dir.as_deref());
                    let launch_tracks = if !cli_audio_paths.is_empty() {
                        import_audio_paths(&cli_audio_paths, &db)
                    } else {
                        Vec::new()
                    };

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
                                config_mgr_bg.update_fast(|cfg| {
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
                                initial_integration_track = Some((loaded, pos_ms, dur_ms, true));
                                true
                            } else {
                                false
                            }
                        } else {
                            false
                        };

                        if !loaded_from_launch {
                            if let Some(track_id) = startup_cfg.playback.last_track_id {
                                match db.get_track_by_id(track_id) {
                                    Ok(Some(track))
                                        if std::path::Path::new(&track.file_path).is_file() =>
                                    {
                                        match load_library_track_into_engine(
                                            &mut eng,
                                            &track,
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
                                                config_mgr_bg.update_fast(|cfg| {
                                                    let changed = cfg.playback.last_track_id.is_some()
                                                        || cfg.playback.last_position_ms != 0;
                                                    cfg.playback.last_track_id = None;
                                                    cfg.playback.last_position_ms = 0;
                                                    changed
                                                });
                                            }
                                        }
                                    }
                                    Ok(Some(track)) => {
                                        tracing::warn!(
                                            "启动恢复跳过缺失文件: {}",
                                            track.file_path
                                        );
                                        config_mgr_bg.update_fast(|cfg| {
                                            let changed = cfg.playback.last_track_id.is_some()
                                                || cfg.playback.last_position_ms != 0;
                                            cfg.playback.last_track_id = None;
                                            cfg.playback.last_position_ms = 0;
                                            changed
                                        });
                                    }
                                    Ok(None) => {
                                        tracing::warn!(
                                            "启动恢复未找到曲目记录 (id={track_id})，清除失效断点"
                                        );
                                        config_mgr_bg.update_fast(|cfg| {
                                            let changed = cfg.playback.last_track_id.is_some()
                                                || cfg.playback.last_position_ms != 0;
                                            cfg.playback.last_track_id = None;
                                            cfg.playback.last_position_ms = 0;
                                            changed
                                        });
                                    }
                                    Err(err) => {
                                        tracing::warn!(
                                            "启动查询上次曲目失败 (id={track_id}): {err}"
                                        );
                                    }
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
                    })
                });

            // 主线程并行创建主 WebView2 窗口并注入 data_directory，副窗（desktop-lyric / lyric-toolbar）按需懒创建
            if let Err(err) = build_main_window(app, &app_paths) {
                #[cfg(target_os = "windows")]
                {
                    let err_lower = err.to_string().to_ascii_lowercase();
                    if !has_webview2_runtime(&app_paths.exe_dir)
                        || err_lower.contains("webview")
                    {
                        tracing::error!("WebView2 窗口初始化失败，触发官方下载引导: {err}");
                        prompt_missing_webview2_and_exit(app.handle());
                    }
                }
                show_startup_fatal_error(
                    app.handle(),
                    &app_paths.panic_log_path(),
                    &if is_zh_sys {
                        format!("应用窗口初始化失败: {err}")
                    } else {
                        format!("Failed to initialize application window: {err}")
                    },
                );
            }

            let StartupInitBundle {
                engine,
                db,
                startup_cfg,
                launch_pending,
                initial_integration_track,
            } = match bg_init_handle {
                Ok(handle) => match handle.join() {
                    Ok(Ok(bundle)) => bundle,
                    Ok(Err(msg)) => {
                        show_startup_fatal_error(app.handle(), &app_paths.panic_log_path(), &msg);
                    }
                    Err(_) => {
                        show_startup_fatal_error(
                            app.handle(),
                            &app_paths.panic_log_path(),
                            if is_zh_sys {
                                "启动初始化线程异常中止"
                            } else {
                                "Startup initialization thread terminated unexpectedly"
                            },
                        );
                    }
                },
                Err(err) => {
                    show_startup_fatal_error(
                        app.handle(),
                        &app_paths.panic_log_path(),
                        &if is_zh_sys {
                            format!("启动初始化线程创建失败: {err}")
                        } else {
                            format!("Failed to spawn startup initialization thread: {err}")
                        },
                    );
                }
            };

            let win_integration = WindowsIntegrationManager::new(
                app.handle().clone(),
                db.clone(),
                app_paths.covers_cache_dir(),
            );
            let pending_launch_tracks: Arc<Mutex<Vec<Track>>> = Arc::new(Mutex::new(launch_pending));
            let frontend_ready = Arc::new(AtomicBool::new(false));

            let config_mgr_for_lyric = config_mgr.clone();
            let stream_mgr = Arc::new(StreamManager::new());
            let startup_scan_db = db.clone();
            let audio_state = AppAudioState {
                engine,
                stream_mgr,
                db: db.clone(),
                config_mgr,
                win_integration: win_integration.clone(),
                pending_launch_tracks,
                frontend_ready,
                app_paths: app_paths.clone(),
            };

            app.manage(audio_state);

            let buffered_forwarded = std::mem::take(&mut *early_forwarded_args.lock());
            for (argv, cwd) in buffered_forwarded {
                handle_forwarded_instance_args(app.handle(), &argv, &cwd);
            }

            let startup_scan_app = app.handle().clone();
            if let Err(err) = std::thread::Builder::new()
                .name("startup-library-scan".to_string())
                .spawn(move || {
                    let summary = sync_monitored_folders_on_startup(&startup_scan_db);
                    if summary.has_changes() {
                        tracing::info!(
                            "启动目录扫描完成：新增/更新 {} 条，移除 {} 条",
                            summary.added_or_updated,
                            summary.removed
                        );
                        let _ = startup_scan_app.emit("library://tracks-updated", ());
                    }
                })
            {
                tracing::warn!("启动目录扫描线程创建失败: {err}");
            }

            if let Some((ref track, pos_ms, dur_ms, is_playing)) = initial_integration_track {
                let custom_cover = db
                    .get_track_media_binding(track.id)
                    .ok()
                    .flatten()
                    .and_then(|(_, c)| c)
                    .map(std::path::PathBuf::from);
                win_integration.on_track_changed(track, pos_ms, dur_ms, is_playing, custom_cover);
            }

            let hotkey_mgr = GlobalHotkeyManager::new(
                app.handle().clone(),
                startup_cfg.settings.global_hotkeys_enabled,
                startup_cfg.settings.global_hotkeys.clone(),
            );
            app.manage(hotkey_mgr);

            let locale_state = LocaleTextsState::new(
                BackendLocaleTexts::default_for_preference(&startup_cfg.settings.language),
            );
            app.manage(locale_state.clone());

            let lyric_mgr = LyricWindowManager::new();
            lyric_mgr.bind_config_manager(config_mgr_for_lyric);
            lyric_mgr.bind_locale_state(locale_state.clone());
            lyric_mgr.apply_initial_preferences(
                &startup_cfg.settings.lyric_preferred_mode,
                startup_cfg.settings.lyric_locked,
                startup_cfg.settings.lyric_auto_hide_on_fullscreen,
                startup_cfg.settings.desktop_lyric_always_on_top,
                startup_cfg.desktop_lyric_pos,
            );
            app.manage(lyric_mgr.clone());

            let initial_tray = locale_state.snapshot().tray;
            let toggle_lyric_item = MenuItem::with_id(
                app,
                "toggle_lyric",
                &initial_tray.show_lyric,
                true,
                None::<&str>,
            )?;
            let toggle_lock_item = MenuItem::with_id(
                app,
                "toggle_lyric_lock",
                &initial_tray.lock_lyric,
                true,
                None::<&str>,
            )?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let prev_item =
                MenuItem::with_id(app, "prev_track", &initial_tray.previous, true, None::<&str>)?;
            let play_pause_item = MenuItem::with_id(
                app,
                "play_pause",
                &initial_tray.play_pause,
                true,
                None::<&str>,
            )?;
            let next_item =
                MenuItem::with_id(app, "next_track", &initial_tray.next, true, None::<&str>)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let exit_item =
                MenuItem::with_id(app, "exit", &initial_tray.exit, true, None::<&str>)?;

            let menu = Menu::with_items(
                app,
                &[
                    &toggle_lyric_item,
                    &toggle_lock_item,
                    &sep1,
                    &prev_item,
                    &play_pause_item,
                    &next_item,
                    &sep2,
                    &exit_item,
                ],
            )?;

            lyric_mgr.bind_tray_handles(TrayMenuHandles {
                toggle_lyric: toggle_lyric_item,
                toggle_lock: toggle_lock_item,
                prev_track: prev_item,
                play_pause: play_pause_item,
                next_track: next_item,
                exit: exit_item,
            });

            let mut builder = TrayIconBuilder::new()
                .tooltip("Rondo")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| {
                    match event.id.as_ref() {
                        "prev_track" => {
                            let _ = app.emit("player://control-action", "previous");
                        }
                        "play_pause" => {
                            let _ = app.emit("player://control-action", "toggle_play");
                        }
                        "next_track" => {
                            let _ = app.emit("player://control-action", "next");
                        }
                        "toggle_lyric" => {
                            let mgr = app.state::<LyricWindowManager>();
                            let _ = mgr.toggle_visible(app);
                        }
                        "toggle_lyric_lock" => {
                            let mgr = app.state::<LyricWindowManager>();
                            let cur = mgr.snapshot();
                            let _ = mgr.set_locked(app, !cur.locked);
                        }
                        "exit" => {
                            persist_and_flush_on_exit(app);
                            app.exit(0);
                        }
                        _ => {}
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } | TrayIconEvent::DoubleClick {
                            button: MouseButton::Left,
                            ..
                        }
                    ) {
                        show_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                builder = builder.icon(icon.clone());
            }

            let _tray = builder.build(app)?;

            lyric_mgr.start_monitor(app.handle().clone());

            if let Err(err) = std::thread::Builder::new()
                .name("repair-file-assoc".to_string())
                .spawn(|| {
                    file_associations::repair_association_path_if_needed();
                })
            {
                tracing::warn!("启动文件关联自修线程创建失败: {err}");
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                match event {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        // 拦截 Alt+F4 与任务栏“关闭窗口”操作，统一隐藏至托盘而非销毁主窗口
                        api.prevent_close();
                        let _ = window.hide();
                        if let Some(st) = window.app_handle().try_state::<AppAudioState>() {
                            st.stream_mgr.wake();
                        }
                    }
                    tauri::WindowEvent::Focused(focused) => {
                        if let Some(st) = window.app_handle().try_state::<AppAudioState>() {
                            if *focused && window.is_visible().unwrap_or(false) {
                                st.win_integration.resync_taskbar_if_dirty();
                            }
                            st.stream_mgr.wake();
                        }
                    }
                    tauri::WindowEvent::Resized(_) => {
                        if let Some(st) = window.app_handle().try_state::<AppAudioState>() {
                            if window.is_visible().unwrap_or(false) {
                                st.win_integration.resync_taskbar_if_dirty();
                            }
                            st.stream_mgr.wake();
                        }
                    }
                    tauri::WindowEvent::ScaleFactorChanged { .. } => {
                        apply_native_window_icon_raw(
                            window.hwnd().ok().map(|h| h.0 as isize).unwrap_or(0),
                        );
                    }
                    _ => {}
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            play_track,
            pause_track,
            resume_track,
            stop_track,
            seek_track,
            set_track_volume,
            set_track_muted,
            set_eq_band,
            set_eq_preset,
            set_eq_enabled,
            set_eq_preamp_enabled,
            set_replay_gain,
            cycle_ab_repeat,
            get_player_snapshot,
            start_realtime_stream,
            get_library_tracks,
            scan_library_folder,
            pick_folder,
            toggle_track_favorite,
            batch_set_tracks_favorite,
            get_library_playlists,
            create_library_playlist,
            get_playlist_tracks,
            delete_library_playlist,
            rename_library_playlist,
            add_track_to_playlist,
            add_tracks_to_playlist,
            remove_track_from_playlist,
            remove_tracks_from_playlist,
            clear_playlist_tracks,
            clear_recent_tracks,
            reorder_playlist_tracks,
            reveal_track_in_explorer,
            export_playlist_to_m3u8,
            extract_track_cover,
            play_library_track,
            get_recent_tracks,
            remove_recent_tracks,
            get_monitored_folders,
            remove_monitored_folder,
            clean_missing_tracks,
            search_online_metadata,
            fetch_and_apply_online_lyric,
            fetch_and_apply_online_cover,
            get_track_lyrics,
            get_track_waveform,
            adjust_track_lyric_offset,
            bind_track_lyric_dialog,
            bind_track_cover_dialog,
            app_minimize,
            app_toggle_maximize,
            app_close,
            app_exit,
            get_lyric_window_state,
            toggle_lyric_window,
            set_lyric_window_visible,
            set_lyric_window_mode,
            set_lyric_window_locked,
            set_lyric_auto_hide_fullscreen,
            set_lyric_window_always_on_top,
            pull_out_to_desktop_lyric,
            start_lyric_window_drag,
            finish_lyric_window_drag,
            app_start_dragging,
            get_app_config,
            update_settings_config,
            reset_settings_config,
            update_eq_config,
            update_library_sort_config,
            update_playback_session,
            update_dock_button_order,
            reconfigure_audio_output,
            list_audio_output_devices,
            set_gapless_playback,
            get_audio_output_status,
            preload_next_library_track,
            sync_global_hotkeys,
            sync_locale_texts,
            get_global_hotkey_status,
            set_global_hotkeys_suspended,
            probe_global_hotkey,
            take_pending_launch_tracks,
            get_file_association_status,
            apply_file_associations,
            clear_file_associations,
            open_windows_default_apps,
            updater::get_app_version,
            updater::open_external_url,
            updater::check_for_updates,
            updater::install_app_update
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if matches!(event, tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit) {
                persist_and_flush_on_exit(app_handle);
            }
        });
}
