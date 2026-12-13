use std::ffi::c_void;
use std::mem::size_of;

use tauri::WebviewWindow;
use windows::core::w;
use windows::Win32::Foundation::{HWND, POINT, RECT};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromRect, MonitorFromWindow, HMONITOR, MONITORINFO,
    MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTOPRIMARY,
};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, GetDpiForSystem, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON};
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowW, GetClassNameW, GetCursorPos, GetForegroundWindow, GetWindowLongPtrW,
    GetWindowRect, IsWindow, IsWindowVisible, SetWindowLongPtrW, SetWindowPos, ShowWindow,
    GWLP_HWNDPARENT, GWL_EXSTYLE, HWND_NOTOPMOST, HWND_TOPMOST, SWP_FRAMECHANGED, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE, SW_SHOWNOACTIVATE, WS_EX_LAYERED,
    WS_EX_TRANSPARENT,
};

use super::super::constants::{PhysicalRect, DESKTOP_VISIBLE_PAD_V_DP};
use super::super::layout::compute_desktop_display_scale;
use super::hooks::{ADD_TOOL_EXSTYLE, STRIP_NONCLIENT_EXSTYLE};
use super::zorder_and_fullscreen::is_window_cloaked_raw;

#[derive(Debug, Clone, Copy)]
pub struct MonitorMetrics {
    pub monitor_rect: PhysicalRect,
    pub work_rect: PhysicalRect,
    pub dpi_scale: f64,
    pub desktop_display_scale: f64,
}

fn query_monitor_metrics_for_hmon(hmon: HMONITOR) -> Option<MonitorMetrics> {
    unsafe {
        let mut mi = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(hmon, &mut mi).as_bool() {
            return None;
        }
        let mut dpi_x: u32 = 0;
        let mut dpi_y: u32 = 0;
        let dpi = if GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y).is_ok()
            && dpi_x >= 96
        {
            dpi_x
        } else {
            GetDpiForSystem()
        };
        let dpi_scale = if dpi >= 96 { dpi as f64 / 96.0 } else { 1.0 };
        let monitor_rect = PhysicalRect {
            left: mi.rcMonitor.left,
            top: mi.rcMonitor.top,
            right: mi.rcMonitor.right,
            bottom: mi.rcMonitor.bottom,
        };
        let work_rect = PhysicalRect {
            left: mi.rcWork.left,
            top: mi.rcWork.top,
            right: mi.rcWork.right,
            bottom: mi.rcWork.bottom,
        };
        let desktop_display_scale = compute_desktop_display_scale(
            monitor_rect.width() as u32,
            monitor_rect.height() as u32,
            dpi_scale,
        );
        Some(MonitorMetrics {
            monitor_rect,
            work_rect,
            dpi_scale,
            desktop_display_scale,
        })
    }
}

/// 一次性查询指定物理矩形所在最近显示器的边界、工作区、DPI 缩放与桌面自适应缩放倍率。
pub fn query_monitor_metrics_for_rect(rect: (i32, i32, i32, i32)) -> Option<MonitorMetrics> {
    unsafe {
        let rc = RECT {
            left: rect.0,
            top: rect.1,
            right: rect.0 + rect.2.max(1),
            bottom: rect.1 + rect.3.max(1),
        };
        let hmon = MonitorFromRect(&rc, MONITOR_DEFAULTTONEAREST);
        query_monitor_metrics_for_hmon(hmon)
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

// 纯 Win32 切换鼠标穿透扩展样式：同步开关 WS_EX_TRANSPARENT | WS_EX_LAYERED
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
    let hmon = unsafe { MonitorFromWindow(HWND(std::ptr::null_mut()), MONITOR_DEFAULTTOPRIMARY) };
    query_monitor_metrics_for_hmon(hmon).map(|m| m.work_rect)
}

pub fn get_work_area_for_rect(rect: (i32, i32, i32, i32)) -> Option<PhysicalRect> {
    query_monitor_metrics_for_rect(rect).map(|m| m.work_rect)
}

pub fn get_primary_monitor_display_scale_and_dpi() -> (f64, f64) {
    let hmon = unsafe { MonitorFromWindow(HWND(std::ptr::null_mut()), MONITOR_DEFAULTTOPRIMARY) };
    if let Some(m) = query_monitor_metrics_for_hmon(hmon) {
        (m.desktop_display_scale, m.dpi_scale)
    } else {
        (1.0, 1.0)
    }
}

// 将桌面歌词坐标钳制至最近显示器物理边界：允许垂直透明边距溢出，水平保留 >= 120dp 可见宽以防拖出屏外
pub fn clamp_rect_to_nearest_monitor(rect: (i32, i32, i32, i32), scale: f64) -> (i32, i32) {
    let (x, y, w, h) = rect;
    if let Some(metrics) = query_monitor_metrics_for_rect(rect) {
        let mon = metrics.monitor_rect;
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
