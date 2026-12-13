use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

use crate::app_paths::AppPaths;
use crate::ipc::{self, AppAudioState};
use crate::library;

/// 唤醒并聚焦主窗口（用于单实例唤醒与系统托盘左键点击，仅展示不隐藏）。
pub(crate) fn show_main_window(app: &tauri::AppHandle) {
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

pub(crate) fn build_main_window(app: &tauri::App, app_paths: &AppPaths) -> tauri::Result<()> {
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

fn resolve_cover_cors_origin(request: &tauri::http::Request<Vec<u8>>) -> &'static str {
    let origin = request
        .headers()
        .get("origin")
        .and_then(|v| v.to_str().ok())
        .map(str::trim);
    match origin {
        Some("https://tauri.localhost") => "https://tauri.localhost",
        Some("http://127.0.0.1:14200") if cfg!(debug_assertions) => "http://127.0.0.1:14200",
        Some("http://localhost:14200") if cfg!(debug_assertions) => "http://localhost:14200",
        _ => "http://tauri.localhost",
    }
}

fn build_cover_http_response(
    status: u16,
    mime: &str,
    cache_control: &str,
    cors_origin: &str,
    body: Vec<u8>,
) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", mime)
        .header("Access-Control-Allow-Origin", cors_origin)
        .header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        .header("Vary", "Origin")
        .header("Cross-Origin-Resource-Policy", "cross-origin")
        .header("Cache-Control", cache_control)
        .body(body)
        .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
}

pub(crate) fn handle_cover_protocol_request(
    app_handle: tauri::AppHandle,
    request: tauri::http::Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    let cors_origin = resolve_cover_cors_origin(&request);
    let method = request.method().clone();
    if method == tauri::http::Method::OPTIONS {
        responder.respond(build_cover_http_response(
            204,
            "text/plain",
            "public, max-age=31536000",
            cors_origin,
            Vec::new(),
        ));
        return;
    }

    let is_head = method == tauri::http::Method::HEAD;
    if method != tauri::http::Method::GET && !is_head {
        responder.respond(
            tauri::http::Response::builder()
                .status(405)
                .header("Allow", "GET, HEAD, OPTIONS")
                .header("Content-Type", "text/plain")
                .header("Access-Control-Allow-Origin", cors_origin)
                .header("Vary", "Origin")
                .header("Cache-Control", "no-store")
                .body(Vec::new())
                .unwrap_or_else(|_| tauri::http::Response::new(Vec::new())),
        );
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
            cors_origin,
            Vec::new(),
        ));
        return;
    };

    // 命中冷启动或近期封面内存热缓存时直接同步响应，免去线程池切换与磁盘 stat/read
    if let Some((mime, bytes)) = library::lookup_hot_cover_cache(&hash, tier) {
        responder.respond(build_cover_http_response(
            200,
            mime,
            "public, max-age=31536000, immutable",
            cors_origin,
            if is_head { Vec::new() } else { bytes },
        ));
        return;
    }

    tauri::async_runtime::spawn_blocking(move || {
        let Some(app_paths) = app_handle.try_state::<AppPaths>() else {
            responder.respond(build_cover_http_response(
                404,
                "text/plain",
                "no-store",
                cors_origin,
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
                cors_origin,
                if is_head { Vec::new() } else { bytes },
            )),
            None => responder.respond(build_cover_http_response(
                404,
                "text/plain",
                "no-store",
                cors_origin,
                Vec::new(),
            )),
        }
    });
}

pub(crate) fn handle_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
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
}
