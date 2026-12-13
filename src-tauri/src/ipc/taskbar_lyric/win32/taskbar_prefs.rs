use std::ffi::c_void;
use std::mem::size_of;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use windows::core::w;
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
use windows::Win32::UI::Shell::{
    SHAppBarMessage, ABM_GETSTATE, ABM_GETTASKBARPOS, ABS_AUTOHIDE, APPBARDATA,
};
use windows::Win32::UI::WindowsAndMessaging::{FindWindowW, GetWindowRect, IsWindowVisible};

use super::super::constants::{PhysicalRect, TaskbarEdge};

fn read_hkcu_dword(subkey: windows::core::PCWSTR, value: windows::core::PCWSTR) -> Option<u32> {
    unsafe {
        let mut data: u32 = 0;
        let mut size: u32 = size_of::<u32>() as u32;
        let err = RegGetValueW(
            HKEY_CURRENT_USER,
            subkey,
            value,
            RRF_RT_REG_DWORD,
            None,
            Some(&mut data as *mut u32 as *mut c_void),
            Some(&mut size),
        );
        if err.is_ok() {
            Some(data)
        } else {
            None
        }
    }
}

pub fn read_system_uses_light_theme() -> Option<bool> {
    read_hkcu_dword(
        w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"),
        w!("SystemUsesLightTheme"),
    )
    .map(|v| v != 0)
}

static TASKBAR_THEME_DIRTY: AtomicBool = AtomicBool::new(true);
static TASKBAR_THEME_CACHE: Mutex<Option<(bool, Instant)>> = Mutex::new(None);
const TASKBAR_THEME_CACHE_TTL: Duration = Duration::from_secs(3);

pub fn invalidate_taskbar_theme_cache() {
    TASKBAR_THEME_DIRTY.store(true, Ordering::Release);
}

fn detect_taskbar_is_light_uncached() -> bool {
    if read_system_uses_light_theme().unwrap_or(false) {
        return true;
    }
    let prevalence = read_hkcu_dword(
        w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"),
        w!("ColorPrevalence"),
    )
    .unwrap_or(0);
    if prevalence != 0 {
        let accent_abgr = read_hkcu_dword(
            w!("Software\\Microsoft\\Windows\\DWM"),
            w!("AccentColor"),
        )
        .or_else(|| {
            read_hkcu_dword(
                w!("Software\\Microsoft\\Windows\\Explorer\\Accent"),
                w!("AccentColorMenu"),
            )
        });
        if let Some(abgr) = accent_abgr {
            let r = (abgr & 0xFF) as f64;
            let g = ((abgr >> 8) & 0xFF) as f64;
            let b = ((abgr >> 16) & 0xFF) as f64;
            let luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            return luma >= 145.0;
        }
    }
    false
}

/// 综合 `SystemUsesLightTheme` 与任务栏强调色（`ColorPrevalence` + `AccentColor` ABGR 相对亮度）判定任务栏背景亮暗（3 秒 TTL 缓存 + 系统设置变更即时失效）。
pub fn detect_taskbar_is_light() -> bool {
    if !TASKBAR_THEME_DIRTY.swap(false, Ordering::AcqRel) {
        if let Some((cached, at)) = *TASKBAR_THEME_CACHE.lock() {
            if at.elapsed() < TASKBAR_THEME_CACHE_TTL {
                return cached;
            }
        }
    }
    let fresh = detect_taskbar_is_light_uncached();
    *TASKBAR_THEME_CACHE.lock() = Some((fresh, Instant::now()));
    fresh
}

/// 判定桌面/任务栏当前对应的背景明暗（任务栏模式综合强调色亮度，桌面模式跟随系统主题）。
pub fn detect_backdrop_tone_for_mode(effective_mode: &str) -> &'static str {
    let is_light = if effective_mode == "taskbar" {
        detect_taskbar_is_light()
    } else {
        read_system_uses_light_theme().unwrap_or(false)
    };
    if is_light {
        "light"
    } else {
        "dark"
    }
}

pub fn read_taskbar_centered_pref() -> bool {
    read_hkcu_dword(
        w!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced"),
        w!("TaskbarAl"),
    )
    .map(|v| v == 1)
    .unwrap_or(false)
}

pub fn read_taskbar_size_pref() -> (Option<u32>, Option<u32>) {
    let size = read_hkcu_dword(
        w!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced"),
        w!("TaskbarSize"),
    );
    let small_icons = read_hkcu_dword(
        w!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced"),
        w!("TaskbarSmallIcons"),
    );
    (size, small_icons)
}

pub(super) fn read_taskbar_widgets_pref() -> bool {
    read_hkcu_dword(
        w!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced"),
        w!("TaskbarDa"),
    )
    .map(|v| v != 0)
    .unwrap_or(false)
}

pub(super) fn detect_taskbar_edge_and_monitor(
    hwnd_tb: HWND,
    rc_tb: PhysicalRect,
) -> (TaskbarEdge, PhysicalRect) {
    unsafe {
        let hmon = MonitorFromWindow(hwnd_tb, MONITOR_DEFAULTTONEAREST);
        let mut mi = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        let mon_rc = if GetMonitorInfoW(hmon, &mut mi).as_bool() {
            PhysicalRect {
                left: mi.rcMonitor.left,
                top: mi.rcMonitor.top,
                right: mi.rcMonitor.right,
                bottom: mi.rcMonitor.bottom,
            }
        } else {
            rc_tb
        };

        let mut abd = APPBARDATA {
            cbSize: size_of::<APPBARDATA>() as u32,
            hWnd: hwnd_tb,
            ..Default::default()
        };
        let edge = if SHAppBarMessage(ABM_GETTASKBARPOS, &mut abd) != 0 {
            match abd.uEdge {
                0 => TaskbarEdge::Left,
                1 => TaskbarEdge::Top,
                2 => TaskbarEdge::Right,
                _ => TaskbarEdge::Bottom,
            }
        } else if rc_tb.width() < rc_tb.height() {
            if (rc_tb.left - mon_rc.left).abs() <= (mon_rc.right - rc_tb.right).abs() {
                TaskbarEdge::Left
            } else {
                TaskbarEdge::Right
            }
        } else if (rc_tb.top - mon_rc.top).abs() < (mon_rc.bottom - rc_tb.bottom).abs() {
            TaskbarEdge::Top
        } else {
            TaskbarEdge::Bottom
        };

        (edge, mon_rc)
    }
}

pub fn is_taskbar_autohide_fast() -> bool {
    unsafe {
        let mut abd = APPBARDATA {
            cbSize: size_of::<APPBARDATA>() as u32,
            ..Default::default()
        };
        (SHAppBarMessage(ABM_GETSTATE, &mut abd) & ABS_AUTOHIDE as usize) != 0
    }
}

// 无 UIA 遍历的轻量任务栏停靠边与矩形查询，供高频变化检测使用
pub fn read_taskbar_edge_and_rect_fast() -> Option<(TaskbarEdge, PhysicalRect)> {
    unsafe {
        let hwnd_tb = FindWindowW(w!("Shell_TrayWnd"), None).ok()?;
        if hwnd_tb.0.is_null() || !IsWindowVisible(hwnd_tb).as_bool() {
            return None;
        }
        let mut rc = RECT::default();
        GetWindowRect(hwnd_tb, &mut rc).ok()?;
        let rc_tb = PhysicalRect {
            left: rc.left,
            top: rc.top,
            right: rc.right,
            bottom: rc.bottom,
        };
        let (edge, _) = detect_taskbar_edge_and_monitor(hwnd_tb, rc_tb);
        Some((edge, rc_tb))
    }
}
