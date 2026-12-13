use std::cell::RefCell;

use windows::core::{w, VARIANT};
use windows::Win32::Foundation::{BOOL, HWND, LPARAM, RECT};
use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationCacheRequest, IUIAutomationCondition,
    TreeScope_Descendants, UIA_BoundingRectanglePropertyId, UIA_ButtonControlTypeId,
    UIA_CheckBoxControlTypeId, UIA_ControlTypePropertyId, UIA_EditControlTypeId,
    UIA_IsOffscreenPropertyId, UIA_MenuItemControlTypeId, UIA_ProcessIdPropertyId,
    UIA_SplitButtonControlTypeId, UIA_CONTROLTYPE_ID,
};
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, FindWindowW, GetWindowRect, IsWindowVisible,
};

use super::super::constants::{
    PhysicalRect, TaskbarEdge, TASKBAR_IDEAL_SLOT_DP, TASKBAR_MIN_SLOT_DP,
    TASKBAR_VERTICAL_IDEAL_SLOT_DP, TASKBAR_VERTICAL_MIN_SLOT_DP,
};
use super::super::slot_selector::{
    merge_occupied_and_extract_gaps, select_horizontal_slot, select_vertical_slot,
};
use super::super::state::TaskbarSlotProbe;
use super::hooks::ComApartmentGuard;
use super::taskbar_prefs::{
    detect_taskbar_edge_and_monitor, is_taskbar_autohide_fast, read_taskbar_centered_pref,
    read_taskbar_widgets_pref,
};
use super::window_ops::class_name_of;

struct CachedUiaClient {
    uia: IUIAutomation,
    condition: IUIAutomationCondition,
    cache_req: IUIAutomationCacheRequest,
}

impl CachedUiaClient {
    unsafe fn create() -> windows::core::Result<Self> {
        let uia: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)?;
        let not_offscreen =
            uia.CreatePropertyCondition(UIA_IsOffscreenPropertyId, &VARIANT::from(false))?;

        let leaf_types = [
            UIA_ButtonControlTypeId,
            UIA_EditControlTypeId,
            UIA_MenuItemControlTypeId,
            UIA_CheckBoxControlTypeId,
            UIA_SplitButtonControlTypeId,
        ];
        let mut type_cond = uia.CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            &VARIANT::from(leaf_types[0].0 as i32),
        )?;
        for &ct in &leaf_types[1..] {
            let next_cond = uia.CreatePropertyCondition(
                UIA_ControlTypePropertyId,
                &VARIANT::from(ct.0 as i32),
            )?;
            type_cond = uia.CreateOrCondition(&type_cond, &next_cond)?;
        }
        let condition = uia.CreateAndCondition(&not_offscreen, &type_cond)?;

        let cache_req = uia.CreateCacheRequest()?;
        cache_req.AddProperty(UIA_ProcessIdPropertyId)?;
        cache_req.AddProperty(UIA_ControlTypePropertyId)?;
        cache_req.AddProperty(UIA_IsOffscreenPropertyId)?;
        cache_req.AddProperty(UIA_BoundingRectanglePropertyId)?;

        Ok(Self {
            uia,
            condition,
            cache_req,
        })
    }
}

thread_local! {
    static UIA_CLIENT_CACHE: RefCell<Option<CachedUiaClient>> = const { RefCell::new(None) };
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

unsafe fn query_uia_intervals_with_client(
    client: &CachedUiaClient,
    hwnd_tb: HWND,
    rc_tb: PhysicalRect,
    tb_scale: f64,
    is_vertical: bool,
) -> windows::core::Result<Vec<(i32, i32)>> {
    let root = client.uia.ElementFromHandle(hwnd_tb)?;
    let arr = root.FindAllBuildCache(TreeScope_Descendants, &client.condition, &client.cache_req)?;
    let count = arr.Length().unwrap_or(0).min(1024);
    let own_pid = std::process::id() as i32;
    let max_span_main = (360.0 * tb_scale).round() as i32;
    let min_span_cross = (12.0 * tb_scale).round() as i32;

    let mut intervals = Vec::new();
    for i in 0..count {
        let Ok(el) = arr.GetElement(i) else {
            continue;
        };
        if let Ok(pid) = el.CachedProcessId() {
            if pid == own_pid {
                continue;
            }
        }
        if el.CachedIsOffscreen().map(|b| b.as_bool()).unwrap_or(true) {
            continue;
        }
        let Ok(ctrl_type): windows::core::Result<UIA_CONTROLTYPE_ID> = el.CachedControlType()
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
        let Ok(rc) = el.CachedBoundingRectangle() else {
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
    Ok(intervals)
}

// 通过每线程复用的 UIA 客户端 + 服务端复合过滤 + FindAllBuildCache 单次跨进程拉取任务栏叶子控件占用区间
fn collect_taskbar_occupied_intervals(
    hwnd_tb: HWND,
    rc_tb: PhysicalRect,
    tb_scale: f64,
    is_vertical: bool,
) -> Vec<(i32, i32)> {
    UIA_CLIENT_CACHE.with(|cell| {
        let mut slot = cell.borrow_mut();
        for attempt in 0..2 {
            if slot.is_none() {
                match unsafe { CachedUiaClient::create() } {
                    Ok(client) => *slot = Some(client),
                    Err(_) => return Vec::new(),
                }
            }
            if let Some(ref client) = *slot {
                match unsafe {
                    query_uia_intervals_with_client(client, hwnd_tb, rc_tb, tb_scale, is_vertical)
                } {
                    Ok(intervals) => return intervals,
                    Err(_) => {
                        // COM RPC 断连或 explorer 重启时重置线程缓存并在首轮重试一次
                        *slot = None;
                        if attempt == 1 {
                            return Vec::new();
                        }
                    }
                }
            }
        }
        Vec::new()
    })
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
