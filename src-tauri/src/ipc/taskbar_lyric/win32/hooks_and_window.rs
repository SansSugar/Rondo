use std::ffi::c_void;
use std::mem::size_of;
use std::sync::atomic::Ordering;
use std::sync::OnceLock;

use tauri::{AppHandle, WebviewWindow};
use windows::core::w;
use windows::Win32::Foundation::{BOOL, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMWCP_DONOTROUND, DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE,
    DWMWA_TRANSITIONS_FORCEDISABLED, DWMWA_WINDOW_CORNER_PREFERENCE, DWM_WINDOW_CORNER_PREFERENCE,
};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, InvalidateRect, MonitorFromRect, MonitorFromWindow, MONITORINFO,
    MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTOPRIMARY,
};
use windows::Win32::Media::{timeBeginPeriod, timeEndPeriod};
use windows::Win32::System::Com::{
    CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{
    SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK,
};
use windows::Win32::UI::HiDpi::{
    GetDpiForMonitor, GetDpiForSystem, MDT_EFFECTIVE_DPI,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON};
use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowW, GetClassNameW, GetCursorPos, GetForegroundWindow, GetWindowLongPtrW,
    GetWindowRect, GetWindowThreadProcessId, IsWindow, IsWindowVisible, RegisterWindowMessageW,
    SetWindowLongPtrW, SetWindowPos, ShowWindow, EVENT_OBJECT_LOCATIONCHANGE,
    EVENT_OBJECT_REORDER, EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZEEND,
    EVENT_SYSTEM_MINIMIZESTART, GWLP_HWNDPARENT, GWL_EXSTYLE, GWL_STYLE, HWND_NOTOPMOST,
    HWND_TOPMOST, MINMAXINFO, OBJID_WINDOW, STYLESTRUCT, SWP_FRAMECHANGED, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE, SW_SHOWNOACTIVATE, WINEVENT_OUTOFCONTEXT,
    WINEVENT_SKIPOWNPROCESS, WM_DISPLAYCHANGE, WM_ERASEBKGND, WM_GETMINMAXINFO, WM_NCACTIVATE,
    WM_NCCALCSIZE, WM_NCDESTROY, WM_NCPAINT, WM_SETTINGCHANGE, WM_STYLECHANGING, WS_BORDER,
    WS_CAPTION, WS_CLIPCHILDREN, WS_CLIPSIBLINGS, WS_DLGFRAME, WS_EX_CLIENTEDGE,
    WS_EX_DLGMODALFRAME, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_STATICEDGE, WS_EX_TOOLWINDOW,
    WS_EX_TRANSPARENT, WS_EX_WINDOWEDGE, WS_MAXIMIZEBOX, WS_MINIMIZEBOX,
    WS_POPUP, WS_SYSMENU, WS_THICKFRAME,
};

use super::super::layout::compute_desktop_display_scale;
use super::super::state::{LyricWindowManager, PhysicalRect, DESKTOP_VISIBLE_PAD_V_DP};
use super::taskbar_probe::invalidate_taskbar_theme_cache;
use super::zorder_and_fullscreen::{
    is_system_overlay_foreground, is_taskbar_hwnd_raw, is_taskbar_popup_menu_active,
    is_window_cloaked_raw, is_window_obscured_in_zorder,
};

static HOOK_MANAGER: OnceLock<LyricWindowManager> = OnceLock::new();

unsafe extern "system" fn zorder_win_event_proc(
    _hook: HWINEVENTHOOK,
    event: u32,
    hwnd: HWND,
    id_object: i32,
    id_child: i32,
    _event_thread: u32,
    _event_time: u32,
) {
    let Some(mgr) = HOOK_MANAGER.get() else {
        return;
    };

    // 捕获来自 explorer.exe 的任务栏位移事件
    if event == EVENT_OBJECT_LOCATIONCHANGE {
        if id_object != OBJID_WINDOW.0 || id_child != 0 || hwnd.0.is_null() {
            return;
        }
        if is_taskbar_hwnd_raw(hwnd.0 as isize) {
            mgr.env_dirty.store(true, Ordering::Release);
            mgr.wake_monitor();
        }
        return;
    }

    // 前台切换或最小化变化时（含全屏隐藏态）立即唤醒监控线程
    if matches!(
        event,
        EVENT_SYSTEM_FOREGROUND | EVENT_SYSTEM_MINIMIZESTART | EVENT_SYSTEM_MINIMIZEEND
    ) {
        mgr.env_dirty.store(true, Ordering::Release);
        mgr.wake_monitor();
    }

    if event == EVENT_OBJECT_REORDER {
        if id_object != OBJID_WINDOW.0 {
            return;
        }
        if !hwnd.0.is_null() && !is_taskbar_hwnd_raw(hwnd.0 as isize) {
            return;
        }
        mgr.env_dirty.store(true, Ordering::Release);
        mgr.wake_monitor();
    }

    // 同步纠正 Topmost Z-Order（任务栏防压盖、桌面置顶防恢复窗口遮挡）
    let (active_guard, is_tb, lyric_hwnd, toolbar_hwnd, hover_active) = {
        let rt = mgr.inner.lock();
        let is_tb = rt.state.effective_mode == "taskbar";
        (
            rt.state.effective_visible
                && (is_tb || rt.state.always_on_top)
                && !rt.is_dragging
                && !rt.state.snap_docking
                && !rt.state.slot_transitioning
                && rt.lyric_hwnd != 0,
            is_tb,
            rt.lyric_hwnd,
            rt.toolbar_hwnd,
            rt.state.hover_active,
        )
    };
    if !active_guard {
        return;
    }
    let fg = get_foreground_hwnd_raw();
    if is_system_overlay_foreground(fg) || (is_tb && is_taskbar_popup_menu_active()) {
        return;
    }
    let on_restore_or_fg = matches!(
        event,
        EVENT_SYSTEM_FOREGROUND | EVENT_SYSTEM_MINIMIZEEND | EVENT_OBJECT_REORDER
    );
    if is_window_obscured_in_zorder(lyric_hwnd, toolbar_hwnd, is_tb, on_restore_or_fg) {
        let _ = SetWindowPos(
            HWND(lyric_hwnd as *mut c_void),
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
        if hover_active && toolbar_hwnd != 0 {
            let _ = SetWindowPos(
                HWND(toolbar_hwnd as *mut c_void),
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
    } else if hover_active
        && toolbar_hwnd != 0
        && is_window_obscured_in_zorder(toolbar_hwnd, lyric_hwnd, is_tb, on_restore_or_fg)
    {
        let _ = SetWindowPos(
            HWND(toolbar_hwnd as *mut c_void),
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
    }
}

pub fn find_taskbar_process_id() -> u32 {
    unsafe {
        let Ok(hwnd) = FindWindowW(w!("Shell_TrayWnd"), None) else {
            return 0;
        };
        if hwnd.0.is_null() {
            return 0;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        pid
    }
}

// 在主线程消息循环安装 OUTOFCONTEXT WinEvent 钩子：前台与最小化监听全局，重排与位置变化严格限定为任务栏所在 explorer.exe PID
pub fn install_zorder_event_hook(mgr: &LyricWindowManager, _app: &AppHandle) -> (Vec<isize>, u32) {
    let _ = HOOK_MANAGER.set(mgr.clone());
    let explorer_pid = find_taskbar_process_id();
    unsafe {
        let flags = WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS;
        let mut hooks = Vec::with_capacity(4);
        let global_specs = [
            (EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND),
            (EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND),
        ];
        for (ev_min, ev_max) in global_specs {
            let h = SetWinEventHook(
                ev_min,
                ev_max,
                None,
                Some(zorder_win_event_proc),
                0,
                0,
                flags,
            );
            if !h.0.is_null() {
                hooks.push(h.0 as isize);
            }
        }
        if explorer_pid != 0 {
            let explorer_specs = [
                (EVENT_OBJECT_REORDER, EVENT_OBJECT_REORDER),
                (EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE),
            ];
            for (ev_min, ev_max) in explorer_specs {
                let h = SetWinEventHook(
                    ev_min,
                    ev_max,
                    None,
                    Some(zorder_win_event_proc),
                    explorer_pid,
                    0,
                    flags,
                );
                if !h.0.is_null() {
                    hooks.push(h.0 as isize);
                }
            }
        }
        (hooks, explorer_pid)
    }
}

pub fn unhook_zorder_event_hooks(hooks: &[isize]) {
    unsafe {
        for &raw in hooks {
            if raw != 0 {
                let _ = UnhookWinEvent(HWINEVENTHOOK(raw as *mut c_void));
            }
        }
    }
}

pub fn clear_window_owner_by_raw_hwnd(raw_hwnd: isize) {
    if raw_hwnd == 0 {
        return;
    }
    unsafe {
        let hwnd = HWND(raw_hwnd as *mut c_void);
        if IsWindow(hwnd).as_bool() {
            SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, 0);
        }
    }
}

pub fn find_taskbar_hwnd_raw() -> isize {
    unsafe {
        match FindWindowW(w!("Shell_TrayWnd"), None) {
            Ok(hwnd) if !hwnd.0.is_null() && IsWindowVisible(hwnd).as_bool() => hwnd.0 as isize,
            _ => 0,
        }
    }
}

pub fn get_window_owner_raw(window: &WebviewWindow) -> isize {
    let Some(hwnd) = to_win_hwnd(window) else {
        return 0;
    };
    unsafe { GetWindowLongPtrW(hwnd, GWLP_HWNDPARENT) }
}

pub fn set_window_owner_raw(window: &WebviewWindow, owner_hwnd: isize) {
    let Some(hwnd) = to_win_hwnd(window) else {
        return;
    };
    unsafe {
        if owner_hwnd != 0 && !IsWindow(HWND(owner_hwnd as *mut c_void)).as_bool() {
            return;
        }
        SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, owner_hwnd);
    }
}

pub fn apply_window_rect_atomic(
    window: &WebviewWindow,
    _prev_rect: Option<(i32, i32, i32, i32)>,
    target: (i32, i32, i32, i32),
    insert_topmost: bool,
) -> bool {
    let Some(hwnd) = to_win_hwnd(window) else {
        return false;
    };
    let (x, y, w, h) = target;
    let mut flags = SWP_NOACTIVATE;
    let mut cur_rc = RECT::default();
    if unsafe { GetWindowRect(hwnd, &mut cur_rc).is_ok() } {
        let cw = cur_rc.right - cur_rc.left;
        let ch = cur_rc.bottom - cur_rc.top;
        if cur_rc.left == x && cur_rc.top == y {
            flags |= SWP_NOMOVE;
        }
        if cw == w && ch == h {
            flags |= SWP_NOSIZE;
        }
    }
    let insert_after = if insert_topmost {
        HWND_TOPMOST
    } else {
        flags |= SWP_NOZORDER;
        HWND::default()
    };
    let ok = unsafe { SetWindowPos(hwnd, insert_after, x, y, w, h, flags).is_ok() };
    #[cfg(debug_assertions)]
    if ok && (flags & SWP_NOSIZE).0 == 0 {
        let mut rc = RECT::default();
        if unsafe { GetWindowRect(hwnd, &mut rc).is_ok() } {
            let actual_w = rc.right - rc.left;
            let actual_h = rc.bottom - rc.top;
            if actual_w != w || actual_h != h {
                tracing::warn!(
                    label = window.label(),
                    target_w = w,
                    target_h = h,
                    actual_w,
                    actual_h,
                    "SetWindowPos 实际尺寸与目标尺寸不一致（可能被系统最小尺寸钳位）"
                );
            }
        }
    }
    ok
}

pub fn move_hwnd_no_zorder(raw_hwnd: isize, x: i32, y: i32) {
    if raw_hwnd == 0 {
        return;
    }
    unsafe {
        let _ = SetWindowPos(
            HWND(raw_hwnd as *mut c_void),
            None,
            x,
            y,
            0,
            0,
            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
        );
    }
}

// RAII 1ms 系统时钟粒度守卫（仅在 <= 16ms 高频步进期启用，析构时恢复）
pub struct HighResTimerGuard {
    period_ms: u32,
}

impl HighResTimerGuard {
    pub fn begin_1ms() -> Self {
        unsafe {
            let _ = timeBeginPeriod(1);
        }
        Self { period_ms: 1 }
    }
}

impl Drop for HighResTimerGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = timeEndPeriod(self.period_ms);
        }
    }
}

pub struct ComApartmentGuard {
    should_uninit: bool,
}

impl ComApartmentGuard {
    pub fn init() -> Self {
        unsafe {
            let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
            Self {
                should_uninit: hr.is_ok(),
            }
        }
    }
}

impl Drop for ComApartmentGuard {
    fn drop(&mut self) {
        if self.should_uninit {
            unsafe {
                CoUninitialize();
            }
        }
    }
}

pub fn to_win_hwnd(window: &WebviewWindow) -> Option<HWND> {
    let raw = window.hwnd().ok()?.0 as *mut c_void;
    if raw.is_null() {
        None
    } else {
        Some(HWND(raw))
    }
}

const MIN_TRACK_SUBCLASS_ID: usize = 0x524F_4E44;
const STRIP_NONCLIENT_STYLE: u32 = WS_CAPTION.0
    | WS_BORDER.0
    | WS_DLGFRAME.0
    | WS_THICKFRAME.0
    | WS_MINIMIZEBOX.0
    | WS_MAXIMIZEBOX.0
    | WS_SYSMENU.0;
const ADD_POPUP_STYLE: u32 = WS_POPUP.0 | WS_CLIPSIBLINGS.0 | WS_CLIPCHILDREN.0;
const STRIP_NONCLIENT_EXSTYLE: u32 =
    WS_EX_WINDOWEDGE.0 | WS_EX_CLIENTEDGE.0 | WS_EX_DLGMODALFRAME.0 | WS_EX_STATICEDGE.0;
const ADD_TOOL_EXSTYLE: u32 = WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0;
static TASKBAR_CREATED_MSG: OnceLock<u32> = OnceLock::new();

fn taskbar_created_msg_id() -> u32 {
    *TASKBAR_CREATED_MSG.get_or_init(|| unsafe { RegisterWindowMessageW(w!("TaskbarCreated")) })
}

// 覆写 WM_GETMINMAXINFO 解除窄窗口系统最小宽度钳位；
// 同时永久封锁非客户区样式回写与标题栏/背景绘制（防止 Win+Shift+S 等截屏叠加态或 tao 内部刷新暴露白色标题栏），
// 并捕获 WM_SETTINGCHANGE / WM_DISPLAYCHANGE / TaskbarCreated 以无锁标记强制重同步
unsafe extern "system" fn min_track_subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    uid_subclass: usize,
    _ref_data: usize,
) -> LRESULT {
    let tb_created = taskbar_created_msg_id();
    if msg == WM_SETTINGCHANGE
        || msg == WM_DISPLAYCHANGE
        || (tb_created != 0 && msg == tb_created)
    {
        if msg == WM_SETTINGCHANGE || (tb_created != 0 && msg == tb_created) {
            invalidate_taskbar_theme_cache();
        }
        if let Some(mgr) = HOOK_MANAGER.get() {
            mgr.force_win32_resync.store(true, Ordering::Release);
            mgr.env_dirty.store(true, Ordering::Release);
            mgr.wake_monitor();
        }
        return DefSubclassProc(hwnd, msg, wparam, lparam);
    }
    match msg {
        WM_STYLECHANGING => {
            if lparam.0 != 0 {
                let ss = &mut *(lparam.0 as *mut STYLESTRUCT);
                let style_index = wparam.0 as i32;
                if style_index == GWL_STYLE.0 {
                    ss.styleNew = (ss.styleNew & !STRIP_NONCLIENT_STYLE) | ADD_POPUP_STYLE;
                } else if style_index == GWL_EXSTYLE.0 {
                    ss.styleNew = (ss.styleNew & !STRIP_NONCLIENT_EXSTYLE) | ADD_TOOL_EXSTYLE;
                }
            }
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }
        WM_NCCALCSIZE => LRESULT(0),
        WM_NCPAINT => LRESULT(0),
        WM_NCACTIVATE => LRESULT(1),
        WM_ERASEBKGND => LRESULT(1),
        WM_GETMINMAXINFO => {
            let res = DefSubclassProc(hwnd, msg, wparam, lparam);
            if lparam.0 != 0 {
                let mmi = lparam.0 as *mut MINMAXINFO;
                (*mmi).ptMinTrackSize = POINT { x: 1, y: 1 };
            }
            let _ = res;
            LRESULT(0)
        }
        WM_NCDESTROY => {
            let _ = RemoveWindowSubclass(hwnd, Some(min_track_subclass_proc), uid_subclass);
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }
        _ => DefSubclassProc(hwnd, msg, wparam, lparam),
    }
}

// 初始化纯无边框 WS_POPUP 与工具窗扩展样式、安装非客户区与最小尺寸拦截子类化并禁用 DWM 显隐过渡与系统边框
pub fn init_tool_noactivate_style_once(window: &WebviewWindow) -> isize {
    let Some(hwnd) = to_win_hwnd(window) else {
        return 0;
    };
    unsafe {
        // 先安装子类化再触发 SWP_FRAMECHANGED，确保框架重算阶段全程阻断非客户区标题栏绘制
        let _ = SetWindowSubclass(
            hwnd,
            Some(min_track_subclass_proc),
            MIN_TRACK_SUBCLASS_ID,
            0,
        );

        let mut frame_changed = false;
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
        let next_style =
            (style & !(STRIP_NONCLIENT_STYLE as isize)) | (ADD_POPUP_STYLE as isize);
        if next_style != style {
            SetWindowLongPtrW(hwnd, GWL_STYLE, next_style);
            frame_changed = true;
        }

        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let next_ex =
            (ex & !(STRIP_NONCLIENT_EXSTYLE as isize)) | (ADD_TOOL_EXSTYLE as isize);
        if next_ex != ex {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next_ex);
            frame_changed = true;
        }

        let disable_transitions = BOOL(1);
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_TRANSITIONS_FORCEDISABLED,
            &disable_transitions as *const BOOL as *const c_void,
            size_of::<BOOL>() as u32,
        );

        let corner_pref: DWM_WINDOW_CORNER_PREFERENCE = DWMWCP_DONOTROUND;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &corner_pref as *const DWM_WINDOW_CORNER_PREFERENCE as *const c_void,
            size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
        );

        let no_border = DWMWA_COLOR_NONE;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR,
            &no_border as *const u32 as *const c_void,
            size_of::<u32>() as u32,
        );

        if frame_changed {
            let _ = SetWindowPos(
                hwnd,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
            // 通知 softbuffer 在 0px 非客户区下重刷全窗透明表面，洗净 CreateWindowExW 瞬间可能残留的顶部重定向像素
            let _ = InvalidateRect(hwnd, None, false);
        }
    }
    hwnd.0 as isize
}

// 只读 Win32 GetWindowRect 查询，不向目标窗口消息队列发送阻塞 SendMessage
pub fn get_window_rect_raw(raw_hwnd: isize) -> Option<PhysicalRect> {
    if raw_hwnd == 0 {
        return None;
    }
    unsafe {
        let hwnd = HWND(raw_hwnd as *mut c_void);
        let mut rc = RECT::default();
        if GetWindowRect(hwnd, &mut rc).is_ok() {
            Some(PhysicalRect {
                left: rc.left,
                top: rc.top,
                right: rc.right,
                bottom: rc.bottom,
            })
        } else {
            None
        }
    }
}

pub fn is_window_visible_raw(window: &WebviewWindow) -> bool {
    let Some(hwnd) = to_win_hwnd(window) else {
        return window.is_visible().unwrap_or(false);
    };
    unsafe { IsWindowVisible(hwnd).as_bool() }
}

pub fn is_window_visible_by_raw_hwnd(raw_hwnd: isize) -> bool {
    if raw_hwnd == 0 {
        return false;
    }
    unsafe { IsWindowVisible(HWND(raw_hwnd as *mut c_void)).as_bool() }
}

pub fn hide_window_raw(window: &WebviewWindow) {
    let Some(hwnd) = to_win_hwnd(window) else {
        return;
    };
    unsafe {
        if IsWindowVisible(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_HIDE);
        }
    }
}

// 纯 Win32 无激活显示，绕过 tao::Window::set_visible 覆写 GWL_EXSTYLE 并发送 SW_SHOW 抢占焦点的问题
pub fn show_window_noactivate(window: &WebviewWindow) {
    let Some(hwnd) = to_win_hwnd(window) else {
        return;
    };
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let next_ex =
            (ex & !(STRIP_NONCLIENT_EXSTYLE as isize)) | (ADD_TOOL_EXSTYLE as isize);
        if next_ex != ex {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next_ex);
        }
        if is_window_cloaked_raw(hwnd) {
            let _ = ShowWindow(hwnd, SW_HIDE);
        }
        if !IsWindowVisible(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
    }
}

// 纯 Win32 切换鼠标穿透扩展样式：同步开关 WS_EX_TRANSPARENT | WS_EX_LAYERED（与 tao 保持一致）。
// 若取消穿透时残留 WS_EX_LAYERED，窗口从横向 236×44 变为竖向 44×236 后，分层命中表面会滞留在旧高度导致下方按钮穿透至桌面。
pub fn set_ignore_cursor_events_raw(window: &WebviewWindow, ignore: bool) {
    let Some(hwnd) = to_win_hwnd(window) else {
        return;
    };
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let base_ex =
            (ex & !(STRIP_NONCLIENT_EXSTYLE as isize)) | (ADD_TOOL_EXSTYLE as isize);
        let ignore_bits = (WS_EX_TRANSPARENT.0 | WS_EX_LAYERED.0) as isize;
        let desired = if ignore {
            base_ex | ignore_bits
        } else {
            base_ex & !ignore_bits
        };
        if desired != ex {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, desired);
            let _ = SetWindowPos(
                hwnd,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }
}

// 纯 Win32 切换置顶状态（SWP_NOACTIVATE，不覆写 GWL_EXSTYLE）
pub fn set_always_on_top_raw(window: &WebviewWindow, topmost: bool) {
    let Some(hwnd) = to_win_hwnd(window) else {
        return;
    };
    unsafe {
        let insert_after = if topmost {
            HWND_TOPMOST
        } else {
            HWND_NOTOPMOST
        };
        let _ = SetWindowPos(
            hwnd,
            insert_after,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
    }
}

pub fn reassert_topmost(window: &WebviewWindow) {
    let Some(hwnd) = to_win_hwnd(window) else {
        return;
    };
    unsafe {
        let _ = SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
    }
}

pub fn get_cursor_pos() -> Option<(i32, i32)> {
    unsafe {
        let mut pt = POINT::default();
        if GetCursorPos(&mut pt).is_ok() {
            Some((pt.x, pt.y))
        } else {
            None
        }
    }
}

pub fn is_left_mouse_down() -> bool {
    unsafe { (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0 }
}

pub fn is_right_mouse_down() -> bool {
    unsafe { (GetAsyncKeyState(VK_RBUTTON.0 as i32) as u16 & 0x8000) != 0 }
}

pub fn get_foreground_hwnd_raw() -> isize {
    unsafe { GetForegroundWindow().0 as isize }
}

pub fn get_primary_work_area() -> Option<PhysicalRect> {
    unsafe {
        let hmon = MonitorFromWindow(HWND(std::ptr::null_mut()), MONITOR_DEFAULTTOPRIMARY);
        let mut mi = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(hmon, &mut mi).as_bool() {
            Some(PhysicalRect {
                left: mi.rcWork.left,
                top: mi.rcWork.top,
                right: mi.rcWork.right,
                bottom: mi.rcWork.bottom,
            })
        } else {
            None
        }
    }
}

pub fn get_work_area_for_rect(rect: (i32, i32, i32, i32)) -> Option<PhysicalRect> {
    unsafe {
        let rc = RECT {
            left: rect.0,
            top: rect.1,
            right: rect.0 + rect.2,
            bottom: rect.1 + rect.3,
        };
        let hmon = MonitorFromRect(&rc, MONITOR_DEFAULTTONEAREST);
        let mut mi = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(hmon, &mut mi).as_bool() {
            Some(PhysicalRect {
                left: mi.rcWork.left,
                top: mi.rcWork.top,
                right: mi.rcWork.right,
                bottom: mi.rcWork.bottom,
            })
        } else {
            None
        }
    }
}

pub fn get_primary_monitor_display_scale_and_dpi() -> (f64, f64) {
    unsafe {
        let hmon = MonitorFromWindow(HWND(std::ptr::null_mut()), MONITOR_DEFAULTTOPRIMARY);
        let mut dpi_x: u32 = 0;
        let mut dpi_y: u32 = 0;
        let dpi = if GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y).is_ok()
            && dpi_x >= 96
        {
            dpi_x
        } else {
            GetDpiForSystem()
        };
        let scale = if dpi >= 96 { dpi as f64 / 96.0 } else { 1.0 };
        let mut mi = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(hmon, &mut mi).as_bool() {
            let w = (mi.rcMonitor.right - mi.rcMonitor.left).max(0) as u32;
            let h = (mi.rcMonitor.bottom - mi.rcMonitor.top).max(0) as u32;
            return (compute_desktop_display_scale(w, h, scale), scale);
        }
        (1.0, scale)
    }
}

// 将桌面歌词坐标钳制至最近显示器物理边界：允许垂直透明边距溢出，水平保留 >= 120dp 可见宽以防拖出屏外
pub fn clamp_rect_to_nearest_monitor(rect: (i32, i32, i32, i32), scale: f64) -> (i32, i32) {
    let (x, y, w, h) = rect;
    unsafe {
        let r = RECT {
            left: x,
            top: y,
            right: x + w,
            bottom: y + h,
        };
        let hmon = MonitorFromRect(&r, MONITOR_DEFAULTTONEAREST);
        let mut mi = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(hmon, &mut mi).as_bool() {
            let mon = mi.rcMonitor;
            let safe_scale = scale.max(1.0);
            let min_vis_w = (120.0 * safe_scale).round() as i32;
            let min_x = mon.left + min_vis_w - w;
            let max_x = mon.right - min_vis_w;
            let pad_v = (DESKTOP_VISIBLE_PAD_V_DP * safe_scale).round() as i32;
            let min_y = mon.top - pad_v;
            let max_y = mon.bottom - h + pad_v;
            let cx = if min_x <= max_x { x.clamp(min_x, max_x) } else { x };
            let cy = if min_y <= max_y { y.clamp(min_y, max_y) } else { y };
            return (cx, cy);
        }
    }
    (x, y)
}

pub fn class_name_of(hwnd: HWND) -> String {
    unsafe {
        let mut buf = [0u16; 128];
        let len = GetClassNameW(hwnd, &mut buf);
        if len > 0 {
            String::from_utf16_lossy(&buf[..len as usize])
        } else {
            String::new()
        }
    }
}
