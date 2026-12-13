use std::ffi::c_void;
use std::mem::size_of;

use tauri::WebviewWindow;
use windows::core::{w, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HWND, RECT};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromRect, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    MONITOR_DEFAULTTOPRIMARY,
};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Shell::{
    SHQueryUserNotificationState, QUNS_PRESENTATION_MODE, QUNS_RUNNING_D3D_FULL_SCREEN,
};
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowW, GetForegroundWindow, GetGUIThreadInfo, GetLayeredWindowAttributes, GetTopWindow,
    GetWindow, GetWindowLongPtrW, GetWindowRect, GetWindowThreadProcessId, IsIconic,
    IsWindowVisible, GUITHREADINFO, GUI_INMENUMODE, GUI_POPUPMENUMODE, GWL_EXSTYLE, GWL_STYLE,
    GW_HWNDNEXT, LWA_ALPHA, WS_EX_LAYERED, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
};

use super::super::constants::PhysicalRect;
use super::super::slot_selector::is_active_xaml_taskbar_popup;
use super::window_ops::{class_name_of, get_window_rect_raw, to_win_hwnd};

pub fn is_taskbar_hwnd_raw(raw_hwnd: isize) -> bool {
    if raw_hwnd == 0 {
        return false;
    }
    let cls = class_name_of(HWND(raw_hwnd as *mut c_void));
    matches!(cls.as_str(), "Shell_TrayWnd" | "Shell_SecondaryTrayWnd")
}

pub fn is_system_overlay_class(cls: &str) -> bool {
    matches!(
        cls,
        "#32768"
            | "Windows.UI.Core.CoreWindow"
            | "TopLevelWindowForOverflowXamlIsland"
            | "NotifyIconOverflowWindow"
            | "Xaml_WindowedPopupClass"
            | "PopupHost"
            | "XamlExplorerHostIslandWindow"
            | "ControlCenterWindow"
            | "ScreenClippingWindow"
    )
}

fn is_transparent_zero_alpha_layered(hwnd: HWND, ex: u32) -> bool {
    if (ex & WS_EX_LAYERED.0) == 0 {
        return false;
    }
    let mut alpha: u8 = 255;
    let mut flags = windows::Win32::UI::WindowsAndMessaging::LAYERED_WINDOW_ATTRIBUTES_FLAGS(0);
    unsafe {
        GetLayeredWindowAttributes(hwnd, None, Some(&mut alpha), Some(&mut flags)).is_ok()
            && (flags.0 & LWA_ALPHA.0) != 0
            && alpha == 0
    }
}

// 检测任务栏右键菜单（Win10 #32768 / Win11 XAML 弹出菜单）或系统壳层弹出面板是否打开
pub fn is_taskbar_popup_menu_active() -> bool {
    unsafe {
        let hwnd_tb = match FindWindowW(w!("Shell_TrayWnd"), None) {
            Ok(h) if !h.0.is_null() => h,
            _ => HWND(std::ptr::null_mut()),
        };
        let mut tb_pid: u32 = 0;
        let tb_tid = if !hwnd_tb.0.is_null() {
            GetWindowThreadProcessId(hwnd_tb, Some(&mut tb_pid))
        } else {
            0
        };

        // 1. 原生 Win32 菜单循环检测（任务栏线程）
        if tb_tid != 0 {
            let mut gti = GUITHREADINFO {
                cbSize: size_of::<GUITHREADINFO>() as u32,
                ..Default::default()
            };
            if GetGUIThreadInfo(tb_tid, &mut gti).is_ok() {
                let in_menu = (gti.flags.0 & (GUI_INMENUMODE.0 | GUI_POPUPMENUMODE.0)) != 0
                    || !gti.hwndMenuOwner.0.is_null();
                if in_menu {
                    return true;
                }
            }
        }

        let fg = GetForegroundWindow();
        let fg_cls = if !fg.0.is_null() {
            class_name_of(fg)
        } else {
            String::new()
        };
        let mut fg_pid: u32 = 0;
        if !fg.0.is_null() {
            GetWindowThreadProcessId(fg, Some(&mut fg_pid));
        }
        let fg_is_taskbar_or_shell = !fg.0.is_null()
            && (matches!(
                fg_cls.as_str(),
                "Shell_TrayWnd"
                    | "Shell_SecondaryTrayWnd"
                    | "Xaml_WindowedPopupClass"
                    | "PopupHost"
                    | "XamlExplorerHostIslandWindow"
                    | "Windows.UI.Core.CoreWindow"
                    | "#32768"
            ) || (tb_pid != 0 && fg_pid == tb_pid && is_system_overlay_class(fg_cls.as_str())));

        // 2. 前台线程处于系统/任务栏菜单态
        if fg_is_taskbar_or_shell {
            let mut fg_gti = GUITHREADINFO {
                cbSize: size_of::<GUITHREADINFO>() as u32,
                ..Default::default()
            };
            if GetGUIThreadInfo(0, &mut fg_gti).is_ok()
                && ((fg_gti.flags.0 & (GUI_INMENUMODE.0 | GUI_POPUPMENUMODE.0)) != 0
                    || !fg_gti.hwndMenuOwner.0.is_null())
            {
                return true;
            }
        }

        // 3. 沿 Z 序顶部轻量扫描可见非穿透的任务栏右键菜单与壳层弹出浮层（排除鼠标悬停 Tooltip 与未激活 XAML 残留宿主）
        let Ok(mut cur) = GetTopWindow(None) else {
            return false;
        };
        let own_pid = std::process::id();
        let mut visited = 0u32;
        let mut passed_taskbar = false;
        while !cur.0.is_null() && visited < 48 {
            visited += 1;
            if cur == hwnd_tb {
                passed_taskbar = true;
            } else if IsWindowVisible(cur).as_bool()
                && !IsIconic(cur).as_bool()
                && !is_window_cloaked_raw(cur)
            {
                let mut pid: u32 = 0;
                GetWindowThreadProcessId(cur, Some(&mut pid));
                if pid != own_pid {
                    let ex = GetWindowLongPtrW(cur, GWL_EXSTYLE) as u32;
                    if (ex & WS_EX_TRANSPARENT.0) == 0
                        && !is_transparent_zero_alpha_layered(cur, ex)
                    {
                        let cls = class_name_of(cur);
                        if cls == "#32768" {
                            if (tb_pid != 0 && pid == tb_pid) || fg_is_taskbar_or_shell {
                                return true;
                            }
                        } else if matches!(
                            cls.as_str(),
                            "TopLevelWindowForOverflowXamlIsland"
                                | "NotifyIconOverflowWindow"
                                | "ControlCenterWindow"
                        ) {
                            if let Some(rc) = get_window_rect_raw(cur.0 as isize) {
                                if is_active_xaml_taskbar_popup(
                                    passed_taskbar,
                                    cur == fg,
                                    fg_is_taskbar_or_shell,
                                    rc.width(),
                                    rc.height(),
                                    24,
                                    24,
                                ) {
                                    return true;
                                }
                            }
                        } else if matches!(
                            cls.as_str(),
                            "Xaml_WindowedPopupClass"
                                | "PopupHost"
                                | "XamlExplorerHostIslandWindow"
                        ) && tb_pid != 0
                            && pid == tb_pid
                        {
                            if let Some(rc) = get_window_rect_raw(cur.0 as isize) {
                                if is_active_xaml_taskbar_popup(
                                    passed_taskbar,
                                    cur == fg,
                                    fg_is_taskbar_or_shell,
                                    rc.width(),
                                    rc.height(),
                                    32,
                                    24,
                                ) {
                                    return true;
                                }
                            }
                        } else if !passed_taskbar
                            && tb_pid != 0
                            && pid == tb_pid
                            && fg_is_taskbar_or_shell
                            && !matches!(
                                cls.as_str(),
                                "Shell_TrayWnd"
                                    | "Shell_SecondaryTrayWnd"
                                    | "TaskListThumbnailWnd"
                                    | "tooltips_class32"
                                    | "Progman"
                                    | "WorkerW"
                                    | "CabinetWClass"
                            )
                        {
                            let style = GetWindowLongPtrW(cur, GWL_STYLE) as u32;
                            if (style & WS_POPUP.0) != 0 {
                                if let Some(rc) = get_window_rect_raw(cur.0 as isize) {
                                    if rc.width() > 60 && rc.height() > 24 {
                                        return true;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            match GetWindow(cur, GW_HWNDNEXT) {
                Ok(next) => cur = next,
                Err(_) => break,
            }
        }
        false
    }
}

fn is_screenshot_process_pid(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return false;
        };
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_FORMAT(0),
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .is_ok();
        let _ = CloseHandle(handle);
        if !ok || len == 0 {
            return false;
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        matches!(
            full.rsplit(['\\', '/'])
                .next()
                .map(|s| s.to_ascii_lowercase())
                .as_deref(),
            Some("snippingtool.exe") | Some("screenclippinghost.exe")
        )
    }
}

fn is_desktop_or_ime_helper_class(cls: &str) -> bool {
    matches!(
        cls,
        "Progman" | "WorkerW" | "IME" | "MSCTFIME UI" | "EdgeUiInputWndClass" | "tooltips_class32"
    )
}

fn rects_intersect(a: PhysicalRect, b: PhysicalRect) -> bool {
    a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
}

pub(super) fn is_window_cloaked_raw(hwnd: HWND) -> bool {
    unsafe {
        let mut cloaked: u32 = 0;
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut c_void,
            size_of::<u32>() as u32,
        )
        .is_ok()
            && cloaked != 0
    }
}

pub fn is_window_cloaked_by_raw_hwnd(raw_hwnd: isize) -> bool {
    if raw_hwnd == 0 {
        return false;
    }
    is_window_cloaked_raw(HWND(raw_hwnd as *mut c_void))
}

pub fn is_window_cloaked_by_webview(window: &WebviewWindow) -> bool {
    let Some(hwnd) = to_win_hwnd(window) else {
        return false;
    };
    is_window_cloaked_raw(hwnd)
}

fn has_topmost_style_raw(raw_hwnd: isize) -> bool {
    if raw_hwnd == 0 {
        return false;
    }
    unsafe {
        let ex = GetWindowLongPtrW(HWND(raw_hwnd as *mut c_void), GWL_EXSTYLE) as u32;
        (ex & WS_EX_TOPMOST.0) != 0
    }
}

pub fn has_topmost_style_by_webview(window: &WebviewWindow) -> bool {
    let Some(hwnd) = to_win_hwnd(window) else {
        return false;
    };
    has_topmost_style_raw(hwnd.0 as isize)
}

// 识别开始菜单、右键菜单、托盘弹出面板与系统截图遮罩，避免歌词窗口抢占其上方 Z 序
pub fn is_system_overlay_foreground(fg_hwnd: isize) -> bool {
    if fg_hwnd == 0 {
        return false;
    }
    let hwnd = HWND(fg_hwnd as *mut c_void);
    let cls = class_name_of(hwnd);
    if is_system_overlay_class(cls.as_str()) {
        return true;
    }
    static LAST_FG_OVERLAY_CACHE: std::sync::Mutex<(isize, bool)> =
        std::sync::Mutex::new((0, false));
    if let Ok(guard) = LAST_FG_OVERLAY_CACHE.lock() {
        if guard.0 == fg_hwnd {
            return guard.1;
        }
    }
    let mut pid: u32 = 0;
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    let is_overlay = is_screenshot_process_pid(pid);
    if let Ok(mut guard) = LAST_FG_OVERLAY_CACHE.lock() {
        *guard = (fg_hwnd, is_overlay);
    }
    is_overlay
}

// 只读 Z-Order 探针：检测目标窗口是否丢失置顶属性、被任务栏压盖或被普通/刚恢复窗口遮挡
pub fn is_window_obscured_in_zorder(
    target_hwnd: isize,
    companion_hwnd: isize,
    is_taskbar_mode: bool,
    check_topmost_fg: bool,
) -> bool {
    if target_hwnd == 0 {
        return false;
    }
    if !has_topmost_style_raw(target_hwnd) {
        return true;
    }
    let Some(target_rc) = get_window_rect_raw(target_hwnd) else {
        return false;
    };
    unsafe {
        let Ok(mut cur) = GetTopWindow(None) else {
            return false;
        };
        let target_ptr = target_hwnd as *mut c_void;
        let companion_ptr = companion_hwnd as *mut c_void;
        let fg_ptr = GetForegroundWindow().0;
        let own_pid = std::process::id();
        let mut visited = 0u32;
        while !cur.0.is_null() && visited < 256 {
            visited += 1;
            if cur.0 == target_ptr {
                return false;
            }
            if cur.0 != companion_ptr && IsWindowVisible(cur).as_bool() && !IsIconic(cur).as_bool() {
                let cls = class_name_of(cur);
                if cls == "Shell_TrayWnd" {
                    if is_taskbar_mode {
                        return true;
                    }
                    if let Some(cur_rc) = get_window_rect_raw(cur.0 as isize) {
                        if rects_intersect(cur_rc, target_rc) {
                            return true;
                        }
                    }
                } else if cls == "Shell_SecondaryTrayWnd" {
                    if let Some(cur_rc) = get_window_rect_raw(cur.0 as isize) {
                        if rects_intersect(cur_rc, target_rc) {
                            return true;
                        }
                    }
                } else if !is_taskbar_mode
                    && !is_system_overlay_class(cls.as_str())
                    && !is_desktop_or_ime_helper_class(cls.as_str())
                    && !is_window_cloaked_raw(cur)
                {
                    let mut pid: u32 = 0;
                    GetWindowThreadProcessId(cur, Some(&mut pid));
                    if pid != own_pid {
                        let ex = GetWindowLongPtrW(cur, GWL_EXSTYLE) as u32;
                        if (ex & WS_EX_TRANSPARENT.0) == 0 {
                            if let Some(cur_rc) = get_window_rect_raw(cur.0 as isize) {
                                if cur_rc.width() > 16
                                    && cur_rc.height() > 16
                                    && rects_intersect(cur_rc, target_rc)
                                {
                                    if (ex & WS_EX_TOPMOST.0) == 0
                                        || (check_topmost_fg && cur.0 == fg_ptr)
                                    {
                                        return true;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            match GetWindow(cur, GW_HWNDNEXT) {
                Ok(next) => cur = next,
                Err(_) => break,
            }
        }
        false
    }
}

pub fn is_point_covered_by_other_window(
    cx: i32,
    cy: i32,
    lyric_hwnd: isize,
    toolbar_hwnd: isize,
) -> bool {
    if lyric_hwnd == 0 {
        return false;
    }
    unsafe {
        let Ok(mut cur) = GetTopWindow(None) else {
            return false;
        };
        let lyric_ptr = lyric_hwnd as *mut c_void;
        let toolbar_ptr = toolbar_hwnd as *mut c_void;
        let mut visited = 0u32;
        while !cur.0.is_null() && visited < 256 {
            visited += 1;
            if cur.0 == lyric_ptr || (toolbar_hwnd != 0 && cur.0 == toolbar_ptr) {
                return false;
            }
            if IsWindowVisible(cur).as_bool() && !IsIconic(cur).as_bool() {
                if let Some(rc) = get_window_rect_raw(cur.0 as isize) {
                    if rc.contains(cx, cy) && !is_window_cloaked_raw(cur) {
                        let ex = GetWindowLongPtrW(cur, GWL_EXSTYLE) as u32;
                        if (ex & WS_EX_TRANSPARENT.0) == 0 {
                            let cls = class_name_of(cur);
                            if !is_desktop_or_ime_helper_class(cls.as_str()) {
                                return true;
                            }
                        }
                    }
                }
            }
            match GetWindow(cur, GW_HWNDNEXT) {
                Ok(next) => cur = next,
                Err(_) => break,
            }
        }
        false
    }
}

pub fn is_foreground_fullscreen(
    lyric_hwnd: isize,
    fallback_rect: Option<(i32, i32, i32, i32)>,
) -> bool {
    unsafe {
        let lyric_hmon = if let Some((x, y, w, h)) = fallback_rect {
            let rc = RECT {
                left: x,
                top: y,
                right: x + w,
                bottom: y + h,
            };
            MonitorFromRect(&rc, MONITOR_DEFAULTTONEAREST)
        } else if lyric_hwnd != 0 {
            MonitorFromWindow(HWND(lyric_hwnd as *mut c_void), MONITOR_DEFAULTTOPRIMARY)
        } else {
            MonitorFromWindow(HWND(std::ptr::null_mut()), MONITOR_DEFAULTTOPRIMARY)
        };

        let fg = GetForegroundWindow();

        if let Ok(state) = SHQueryUserNotificationState() {
            if state == QUNS_PRESENTATION_MODE {
                return true;
            }
            if state == QUNS_RUNNING_D3D_FULL_SCREEN {
                if !fg.0.is_null() && IsWindowVisible(fg).as_bool() && !IsIconic(fg).as_bool() {
                    let mut fg_pid: u32 = 0;
                    GetWindowThreadProcessId(fg, Some(&mut fg_pid));
                    if fg_pid != std::process::id()
                        && MonitorFromWindow(fg, MONITOR_DEFAULTTOPRIMARY) != lyric_hmon
                    {
                        return false;
                    }
                }
                return true;
            }
        }

        if fg.0.is_null() || !IsWindowVisible(fg).as_bool() || IsIconic(fg).as_bool() {
            return false;
        }

        let mut pid: u32 = 0;
        GetWindowThreadProcessId(fg, Some(&mut pid));
        if pid == std::process::id() {
            return false;
        }

        let cls = class_name_of(fg);
        if matches!(
            cls.as_str(),
            "Progman"
                | "WorkerW"
                | "Shell_TrayWnd"
                | "Shell_SecondaryTrayWnd"
                | "Windows.UI.Core.CoreWindow"
                | "ScreenClippingWindow"
        ) {
            return false;
        }

        let mut fg_rc = RECT::default();
        if GetWindowRect(fg, &mut fg_rc).is_err() {
            return false;
        }

        let hmon = MonitorFromWindow(fg, MONITOR_DEFAULTTOPRIMARY);
        if hmon != lyric_hmon {
            return false;
        }
        let mut mi = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(hmon, &mut mi).as_bool() {
            return false;
        }

        // 仅当客户窗口完全覆盖歌词所在显示器的物理边界（不含普通最大化窗口露出的任务栏）才认定全屏
        let covers_monitor = fg_rc.left <= mi.rcMonitor.left
            && fg_rc.top <= mi.rcMonitor.top
            && fg_rc.right >= mi.rcMonitor.right
            && fg_rc.bottom >= mi.rcMonitor.bottom;
        if !covers_monitor {
            return false;
        }

        // 排除 Windows 截图工具（SnippingTool.exe / ScreenClippingHost.exe）全屏选区遮罩，避免截图后重播歌词出现动画
        !is_screenshot_process_pid(pid)
    }
}
