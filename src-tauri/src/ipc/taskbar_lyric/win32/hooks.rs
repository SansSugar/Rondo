use std::ffi::c_void;
use std::mem::size_of;
use std::sync::atomic::Ordering;
use std::sync::OnceLock;

use tauri::{AppHandle, WebviewWindow};
use windows::core::w;
use windows::Win32::Foundation::{BOOL, HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMWCP_DONOTROUND, DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE,
    DWMWA_TRANSITIONS_FORCEDISABLED, DWMWA_WINDOW_CORNER_PREFERENCE, DWM_WINDOW_CORNER_PREFERENCE,
};
use windows::Win32::Graphics::Gdi::InvalidateRect;
use windows::Win32::Media::{timeBeginPeriod, timeEndPeriod};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};
use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowW, GetWindowLongPtrW, GetWindowThreadProcessId, RegisterWindowMessageW,
    SetWindowLongPtrW, SetWindowPos, EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_REORDER,
    EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZEEND, EVENT_SYSTEM_MINIMIZESTART, GWL_EXSTYLE,
    GWL_STYLE, MINMAXINFO, OBJID_WINDOW, STYLESTRUCT, SWP_FRAMECHANGED, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS,
    WM_DISPLAYCHANGE, WM_ERASEBKGND, WM_GETMINMAXINFO, WM_NCACTIVATE, WM_NCCALCSIZE, WM_NCDESTROY,
    WM_NCPAINT, WM_SETTINGCHANGE, WM_STYLECHANGING, WS_BORDER, WS_CAPTION, WS_CLIPCHILDREN,
    WS_CLIPSIBLINGS, WS_DLGFRAME, WS_EX_APPWINDOW, WS_EX_CLIENTEDGE, WS_EX_DLGMODALFRAME,
    WS_EX_NOACTIVATE, WS_EX_STATICEDGE, WS_EX_TOOLWINDOW, WS_EX_WINDOWEDGE, WS_MAXIMIZEBOX,
    WS_MINIMIZEBOX, WS_POPUP, WS_SYSMENU, WS_THICKFRAME,
};

use super::super::state::LyricWindowManager;
use super::taskbar_prefs::invalidate_taskbar_theme_cache;
use super::window_ops::to_win_hwnd;
use super::zorder_and_fullscreen::is_taskbar_hwnd_raw;

static HOOK_MANAGER: OnceLock<LyricWindowManager> = OnceLock::new();

pub(super) const STRIP_NONCLIENT_STYLE: u32 = WS_CAPTION.0
    | WS_BORDER.0
    | WS_DLGFRAME.0
    | WS_THICKFRAME.0
    | WS_MINIMIZEBOX.0
    | WS_MAXIMIZEBOX.0
    | WS_SYSMENU.0;
pub(super) const ADD_POPUP_STYLE: u32 = WS_POPUP.0 | WS_CLIPSIBLINGS.0 | WS_CLIPCHILDREN.0;
// 同时剥离 tao 默认附带的 WS_EX_APPWINDOW，避免歌词/工具栏副窗被 Windows 任务栏识别为应用窗口
pub const STRIP_NONCLIENT_EXSTYLE: u32 = WS_EX_WINDOWEDGE.0
    | WS_EX_CLIENTEDGE.0
    | WS_EX_DLGMODALFRAME.0
    | WS_EX_STATICEDGE.0
    | WS_EX_APPWINDOW.0;
pub const ADD_TOOL_EXSTYLE: u32 = WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0;

const MIN_TRACK_SUBCLASS_ID: usize = 0x524F_4E44;
static TASKBAR_CREATED_MSG: OnceLock<u32> = OnceLock::new();

fn taskbar_created_msg_id() -> u32 {
    *TASKBAR_CREATED_MSG.get_or_init(|| unsafe { RegisterWindowMessageW(w!("TaskbarCreated")) })
}

// 保持 WinEventHook 回调纯无阻塞：仅设置脏标志并唤醒监护线程，由监护线程与主线程防重入队列执行 Z 序恢复，避免主线程消息栈重入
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

    if matches!(
        event,
        EVENT_SYSTEM_FOREGROUND | EVENT_SYSTEM_MINIMIZESTART | EVENT_SYSTEM_MINIMIZEEND
    ) {
        mgr.env_dirty.store(true, Ordering::Release);
        mgr.wake_monitor();
        return;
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

// 覆写 WM_GETMINMAXINFO 解除窄窗口系统最小宽度钳位；
// 同时永久封锁非客户区样式回写与标题栏/背景绘制，并捕获 WM_SETTINGCHANGE / WM_DISPLAYCHANGE / TaskbarCreated 强制重同步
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
            let _ = InvalidateRect(hwnd, None, false);
        }
    }
    hwnd.0 as isize
}
