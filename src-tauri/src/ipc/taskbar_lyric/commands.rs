use tauri::{AppHandle, State};

use super::state::{LyricWindowManager, LyricWindowState};
#[cfg(target_os = "windows")]
use super::win32 as win32_impl;

/// 获取当前任务栏/桌面歌词窗口状态快照。
#[tauri::command]
pub async fn get_lyric_window_state(
    state: State<'_, LyricWindowManager>,
) -> Result<LyricWindowState, String> {
    Ok(state.snapshot())
}

/// 在歌词副窗刚创建完成时立即锁死纯无边框 WS_POPUP 样式与非客户区消息拦截（主线程调用）。
pub(crate) fn init_lyric_window_frame_on_create(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "windows")]
    {
        let _ = win32_impl::init_tool_noactivate_style_once(window);
    }
    #[cfg(not(target_os = "windows"))]
    let _ = window;
}

/// 切换歌词窗口可见状态并返回更新后的状态快照；窗口实例缺失时返回 `Err`。
#[tauri::command]
pub async fn toggle_lyric_window(
    app: AppHandle,
    state: State<'_, LyricWindowManager>,
) -> Result<LyricWindowState, String> {
    let mgr = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mgr.toggle_visible(&app))
        .await
        .map_err(|e| format!("歌词窗口任务调度失败: {e}"))?
}

/// 设置歌词窗口可见状态并触发全量同步；窗口实例缺失时返回 `Err`。
#[tauri::command]
pub async fn set_lyric_window_visible(
    visible: bool,
    app: AppHandle,
    state: State<'_, LyricWindowManager>,
) -> Result<LyricWindowState, String> {
    let mgr = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mgr.set_visible(&app, visible))
        .await
        .map_err(|e| format!("歌词窗口任务调度失败: {e}"))?
}

/// 设置首选显示模式（`"taskbar"` 或 `"desktop"`）；可见态跨模式切换先进入 140ms 离场收拢期。
#[tauri::command]
pub async fn set_lyric_window_mode(
    mode: String,
    app: AppHandle,
    state: State<'_, LyricWindowManager>,
) -> Result<LyricWindowState, String> {
    let mgr = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mgr.set_preferred_mode(&app, &mode))
        .await
        .map_err(|e| format!("歌词窗口任务调度失败: {e}"))?
}

/// 切换歌词窗口鼠标穿透锁定状态并异步更新窗口扩展样式。
#[tauri::command]
pub async fn set_lyric_window_locked(
    locked: bool,
    app: AppHandle,
    state: State<'_, LyricWindowManager>,
) -> Result<LyricWindowState, String> {
    state.set_locked(&app, locked)
}

/// 设置前景全屏应用时是否自动隐藏歌词窗口。
#[tauri::command]
pub async fn set_lyric_auto_hide_fullscreen(
    enabled: bool,
    app: AppHandle,
    state: State<'_, LyricWindowManager>,
) -> Result<LyricWindowState, String> {
    let mgr = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mgr.set_auto_hide_fullscreen(&app, enabled))
        .await
        .map_err(|e| format!("歌词窗口任务调度失败: {e}"))?
}

/// 设置桌面悬浮模式下歌词窗口是否始终置顶（任务栏模式始终置顶）。
#[tauri::command]
pub async fn set_lyric_window_always_on_top(
    enabled: bool,
    app: AppHandle,
    state: State<'_, LyricWindowManager>,
) -> Result<LyricWindowState, String> {
    let mgr = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mgr.set_always_on_top(&app, enabled))
        .await
        .map_err(|e| format!("歌词窗口任务调度失败: {e}"))?
}

/// 从任务栏模式拖拽拉出至桌面模式，以物理屏幕坐标 `(cursor_screen_x, cursor_screen_y)` 启动非阻塞拖拽追踪。
#[tauri::command]
pub async fn pull_out_to_desktop_lyric(
    cursor_screen_x: f64,
    cursor_screen_y: f64,
    app: AppHandle,
    state: State<'_, LyricWindowManager>,
) -> Result<LyricWindowState, String> {
    state.pull_out_to_desktop(&app, cursor_screen_x, cursor_screen_y)
}

/// 启动桌面歌词非阻塞拖拽，可选传入可见歌词盒逻辑宽高（dp）作为磁吸判定边界。
#[tauri::command]
pub async fn start_lyric_window_drag(
    drag_box_width: Option<f64>,
    drag_box_height: Option<f64>,
    app: AppHandle,
    state: State<'_, LyricWindowManager>,
) -> Result<(), String> {
    state.start_drag(&app, drag_box_width, drag_box_height)
}

/// 结束当前拖拽；`from_cancel` 为 `true` 时若物理左键仍按下则忽略取消事件，否则结算桌面坐标或启动 140ms 入槽动画。
#[tauri::command]
pub async fn finish_lyric_window_drag(
    from_cancel: Option<bool>,
    app: AppHandle,
    state: State<'_, LyricWindowManager>,
) -> Result<LyricWindowState, String> {
    let mgr = state.inner().clone();
    let cancel = from_cancel.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || mgr.finish_drag(&app, cancel))
        .await
        .map_err(|e| format!("歌词窗口任务调度失败: {e}"))?
}
