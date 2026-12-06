use std::ffi::c_void;
use std::mem::size_of;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use windows::core::w;
use windows::Win32::Foundation::{BOOL, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, TreeScope_Descendants, UIA_ButtonControlTypeId,
    UIA_CheckBoxControlTypeId, UIA_CONTROLTYPE_ID, UIA_EditControlTypeId,
    UIA_MenuItemControlTypeId, UIA_SplitButtonControlTypeId,
};
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::Shell::{
    SHAppBarMessage, ABM_GETSTATE, ABM_GETTASKBARPOS, ABS_AUTOHIDE, APPBARDATA,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, FindWindowW, GetWindowRect, IsWindowVisible,
};

use super::super::layout::{
    merge_occupied_and_extract_gaps, select_horizontal_slot, select_vertical_slot,
};
use super::super::state::{
    PhysicalRect, TaskbarEdge, TaskbarSlotProbe, TASKBAR_IDEAL_SLOT_DP, TASKBAR_MIN_SLOT_DP,
    TASKBAR_VERTICAL_IDEAL_SLOT_DP, TASKBAR_VERTICAL_MIN_SLOT_DP,
};
use super::hooks_and_window::{class_name_of, ComApartmentGuard};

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

fn read_taskbar_widgets_pref() -> bool {
    read_hkcu_dword(
        w!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced"),
        w!("TaskbarDa"),
    )
    .map(|v| v != 0)
    .unwrap_or(false)
}

fn detect_taskbar_edge_and_monitor(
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

struct EnumChildCollector {
    tray_rect: Option<PhysicalRect>,
    tasklist_rect: Option<PhysicalRect>,
}

unsafe extern "system" fn enum_tb_children(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let state = &mut *(lparam.0 as *mut EnumChildCollector);
    if !IsWindowVisible(hwnd).as_bool() {
        return BOOL(1);
    }
    let mut rc = RECT::default();
    if GetWindowRect(hwnd, &mut rc).is_err() {
        return BOOL(1);
    }
    let cls = class_name_of(hwnd);
    if cls == "TrayNotifyWnd" {
        state.tray_rect = Some(PhysicalRect {
            left: rc.left,
            top: rc.top,
            right: rc.right,
            bottom: rc.bottom,
        });
    } else if cls == "MSTaskListWClass" {
        state.tasklist_rect = Some(PhysicalRect {
            left: rc.left,
            top: rc.top,
            right: rc.right,
            bottom: rc.bottom,
        });
    }
    BOOL(1)
}

// 通过 UI Automation 采集任务栏叶子交互控件在主轴上的占用区间（水平采集 X，垂直采集 Y）
fn collect_taskbar_occupied_intervals(
    hwnd_tb: HWND,
    rc_tb: PhysicalRect,
    tb_scale: f64,
    is_vertical: bool,
) -> Vec<(i32, i32)> {
    let mut intervals = Vec::new();
    unsafe {
        let Ok(uia): windows::core::Result<IUIAutomation> =
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
        else {
            return intervals;
        };
        let Ok(root) = uia.ElementFromHandle(hwnd_tb) else {
            return intervals;
        };
        let Ok(cond) = uia.CreateTrueCondition() else {
            return intervals;
        };
        let Ok(arr) = root.FindAll(TreeScope_Descendants, &cond) else {
            return intervals;
        };
        let count = arr.Length().unwrap_or(0).min(1024);
        let own_pid = std::process::id() as i32;
        let max_span_main = (360.0 * tb_scale).round() as i32;
        let min_span_cross = (12.0 * tb_scale).round() as i32;

        for i in 0..count {
            let Ok(el) = arr.GetElement(i) else {
                continue;
            };
            if let Ok(pid) = el.CurrentProcessId() {
                if pid == own_pid {
                    continue;
                }
            }
            if el.CurrentIsOffscreen().map(|b| b.as_bool()).unwrap_or(true) {
                continue;
            }
            let Ok(ctrl_type): windows::core::Result<UIA_CONTROLTYPE_ID> =
                el.CurrentControlType()
            else {
                continue;
            };
            let is_leaf_widget = ctrl_type == UIA_ButtonControlTypeId
                || ctrl_type == UIA_EditControlTypeId
                || ctrl_type == UIA_MenuItemControlTypeId
                || ctrl_type == UIA_CheckBoxControlTypeId
                || ctrl_type == UIA_SplitButtonControlTypeId;
            if !is_leaf_widget {
                continue;
            }
            let Ok(rc) = el.CurrentBoundingRectangle() else {
                continue;
            };
            let w = rc.right - rc.left;
            let h = rc.bottom - rc.top;
            let mid_x = (rc.left + rc.right) / 2;
            let mid_y = (rc.top + rc.bottom) / 2;
            if is_vertical {
                if h <= 4
                    || w < min_span_cross
                    || h > max_span_main
                    || mid_x < rc_tb.left
                    || mid_x > rc_tb.right
                    || rc.bottom <= rc_tb.top
                    || rc.top >= rc_tb.bottom
                {
                    continue;
                }
                intervals.push((rc.top.max(rc_tb.top), rc.bottom.min(rc_tb.bottom)));
            } else {
                if w <= 4
                    || h < min_span_cross
                    || w > max_span_main
                    || mid_y < rc_tb.top
                    || mid_y > rc_tb.bottom
                    || rc.right <= rc_tb.left
                    || rc.left >= rc_tb.right
                {
                    continue;
                }
                intervals.push((rc.left.max(rc_tb.left), rc.right.min(rc_tb.right)));
            }
        }
    }
    intervals
}

pub fn probe_taskbar_slot() -> Option<TaskbarSlotProbe> {
    let _com_guard = ComApartmentGuard::init();
    unsafe {
        let is_centered_pref = read_taskbar_centered_pref();
        if is_taskbar_autohide_fast() {
            return Some(TaskbarSlotProbe {
                taskbar_rect: PhysicalRect {
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: 0,
                },
                edge: TaskbarEdge::Bottom,
                is_centered_pref,
                is_autohide: true,
                slot_rect: None,
                slot_width_dp: 0.0,
                slot_height_dp: 0.0,
                slot_length_dp: 0.0,
                taskbar_height_dp: 48.0,
                tb_scale: 1.0,
            });
        }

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

        let dpi = GetDpiForWindow(hwnd_tb);
        let tb_scale = if dpi >= 96 { dpi as f64 / 96.0 } else { 1.0 };

        let tb_w = rc_tb.width();
        let tb_h = rc_tb.height();
        if tb_w <= 16 || tb_h <= 16 {
            return None;
        }

        let (edge, _mon_rc) = detect_taskbar_edge_and_monitor(hwnd_tb, rc_tb);
        let is_vertical = edge.is_vertical();
        let thickness_dp = if is_vertical {
            tb_w as f64 / tb_scale
        } else {
            tb_h as f64 / tb_scale
        };

        let mut collector = EnumChildCollector {
            tray_rect: None,
            tasklist_rect: None,
        };
        let _ = EnumChildWindows(
            hwnd_tb,
            Some(enum_tb_children),
            LPARAM(&mut collector as *mut EnumChildCollector as isize),
        );

        let pad = (12.0 * tb_scale).round() as i32;

        if is_vertical {
            let tray_top = collector
                .tray_rect
                .map(|r| r.top)
                .unwrap_or_else(|| rc_tb.bottom - (180.0 * tb_scale).round() as i32);
            let ideal_h_phys = (TASKBAR_VERTICAL_IDEAL_SLOT_DP * tb_scale).round() as i32;
            let min_h_phys = (TASKBAR_VERTICAL_MIN_SLOT_DP * tb_scale).round() as i32;

            let uia_intervals =
                collect_taskbar_occupied_intervals(hwnd_tb, rc_tb, tb_scale, true);
            let used_uia = !uia_intervals.is_empty();
            let mut free_gaps = if used_uia {
                let mut occupied = uia_intervals;
                occupied.push((tray_top.min(rc_tb.bottom), rc_tb.bottom));
                merge_occupied_and_extract_gaps(
                    rc_tb.top,
                    rc_tb.bottom,
                    occupied,
                    pad,
                    min_h_phys,
                )
            } else {
                let mut gaps = Vec::new();
                if let Some(tl) = collector.tasklist_rect {
                    if tl.bottom < tray_top - pad * 2 {
                        let gt = tl.bottom + pad;
                        let gb = tray_top - pad;
                        if gb - gt >= min_h_phys {
                            gaps.push((gt, gb));
                        }
                    }
                    if tl.top > rc_tb.top + (140.0 * tb_scale).round() as i32 {
                        let gt = rc_tb.top + pad;
                        let gb = tl.top - pad;
                        if gb - gt >= min_h_phys {
                            gaps.push((gt, gb));
                        }
                    }
                }
                if gaps.is_empty() {
                    let gt = rc_tb.top + (72.0 * tb_scale).round() as i32;
                    let gb = tray_top - pad;
                    if gb - gt >= min_h_phys {
                        gaps.push((gt, gb));
                    }
                }
                gaps
            };

            free_gaps.retain(|&(gt, gb)| gb - gt >= min_h_phys);

            let Some((slot_t, slot_h)) = select_vertical_slot(
                rc_tb,
                &free_gaps,
                is_centered_pref,
                min_h_phys,
                ideal_h_phys,
            ) else {
                if !used_uia && collector.tasklist_rect.is_none() {
                    return None;
                }
                return Some(TaskbarSlotProbe {
                    taskbar_rect: rc_tb,
                    edge,
                    is_centered_pref,
                    is_autohide: false,
                    slot_rect: None,
                    slot_width_dp: 0.0,
                    slot_height_dp: 0.0,
                    slot_length_dp: 0.0,
                    taskbar_height_dp: thickness_dp,
                    tb_scale,
                });
            };

            let slot_rect = PhysicalRect {
                left: rc_tb.left,
                top: slot_t,
                right: rc_tb.right,
                bottom: slot_t + slot_h,
            };
            let slot_h_dp = slot_h as f64 / tb_scale;

            return Some(TaskbarSlotProbe {
                taskbar_rect: rc_tb,
                edge,
                is_centered_pref,
                is_autohide: false,
                slot_rect: Some(slot_rect),
                slot_width_dp: thickness_dp,
                slot_height_dp: slot_h_dp,
                slot_length_dp: slot_h_dp,
                taskbar_height_dp: thickness_dp,
                tb_scale,
            });
        }

        // 水平任务栏（Bottom / Top）
        let tray_left = collector
            .tray_rect
            .map(|r| r.left)
            .unwrap_or_else(|| rc_tb.right - (200.0 * tb_scale).round() as i32);

        let ideal_w_phys = (TASKBAR_IDEAL_SLOT_DP * tb_scale).round() as i32;
        let min_w_phys = (TASKBAR_MIN_SLOT_DP * tb_scale).round() as i32;

        let uia_intervals =
            collect_taskbar_occupied_intervals(hwnd_tb, rc_tb, tb_scale, false);
        let used_uia = !uia_intervals.is_empty();
        let mut free_gaps = if used_uia {
            let mut occupied = uia_intervals;
            occupied.push((tray_left.min(rc_tb.right), rc_tb.right));
            merge_occupied_and_extract_gaps(
                rc_tb.left,
                rc_tb.right,
                occupied,
                pad,
                min_w_phys,
            )
        } else {
            let mut gaps = Vec::new();
            if let Some(tl) = collector.tasklist_rect {
                if tl.right < tray_left - pad * 2 {
                    let gl = tl.right + pad;
                    let gr = tray_left - pad;
                    if gr - gl >= min_w_phys {
                        gaps.push((gl, gr));
                    }
                }
                if tl.left > rc_tb.left + (180.0 * tb_scale).round() as i32 {
                    let gl = rc_tb.left + pad;
                    let gr = tl.left - pad;
                    if gr - gl >= min_w_phys {
                        gaps.push((gl, gr));
                    }
                }
            }
            if gaps.is_empty() && is_centered_pref {
                let widget_reserve = if read_taskbar_widgets_pref() {
                    (180.0 * tb_scale).round() as i32
                } else {
                    pad
                };
                let est_center_left =
                    rc_tb.left + (tb_w / 2) - (260.0 * tb_scale).round() as i32;
                if est_center_left - (rc_tb.left + widget_reserve) >= min_w_phys {
                    gaps.push((rc_tb.left + widget_reserve, est_center_left - pad));
                }
            }
            gaps
        };

        free_gaps.retain(|&(gl, gr)| gr - gl >= min_w_phys);

        let Some((slot_l, slot_w)) = select_horizontal_slot(
            rc_tb,
            &free_gaps,
            is_centered_pref,
            min_w_phys,
            ideal_w_phys,
        ) else {
            // UIA 返回 0 控件且无经典任务列表句柄时属瞬态探测盲态（如任务栏模态菜单打开），不可误判为空间挤满
            if !used_uia && collector.tasklist_rect.is_none() {
                return None;
            }
            return Some(TaskbarSlotProbe {
                taskbar_rect: rc_tb,
                edge,
                is_centered_pref,
                is_autohide: false,
                slot_rect: None,
                slot_width_dp: 0.0,
                slot_height_dp: 0.0,
                slot_length_dp: 0.0,
                taskbar_height_dp: thickness_dp,
                tb_scale,
            });
        };

        let slot_rect = PhysicalRect {
            left: slot_l,
            top: rc_tb.top,
            right: slot_l + slot_w,
            bottom: rc_tb.bottom,
        };
        let slot_w_dp = slot_w as f64 / tb_scale;

        Some(TaskbarSlotProbe {
            taskbar_rect: rc_tb,
            edge,
            is_centered_pref,
            is_autohide: false,
            slot_rect: Some(slot_rect),
            slot_width_dp: slot_w_dp,
            slot_height_dp: thickness_dp,
            slot_length_dp: slot_w_dp,
            taskbar_height_dp: thickness_dp,
            tb_scale,
        })
    }
}
