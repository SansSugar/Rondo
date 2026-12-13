use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;

pub(super) use super::slot_selector::*;
use super::state::*;
#[cfg(target_os = "windows")]
use super::win32 as win32_impl;

pub(super) fn compute_desktop_display_scale(
    mon_width_phys: u32,
    mon_height_phys: u32,
    dpi_scale: f64,
) -> f64 {
    let safe_dpi = dpi_scale.max(1.0);
    let w_dp = mon_width_phys as f64 / safe_dpi;
    let h_dp = mon_height_phys as f64 / safe_dpi;
    let short_dp = w_dp.min(h_dp);
    if short_dp <= 100.0 {
        return 1.0;
    }
    (short_dp / REFERENCE_MONITOR_SHORT_SIDE_DP)
        .clamp(DESKTOP_DISPLAY_SCALE_MIN, DESKTOP_DISPLAY_SCALE_MAX)
}

pub(super) fn effective_desktop_stage_dp(desktop_display_scale: f64) -> (f64, f64) {
    let ds = desktop_display_scale.clamp(DESKTOP_DISPLAY_SCALE_MIN, DESKTOP_DISPLAY_SCALE_MAX);
    (
        (DESKTOP_WIDTH_DP * ds).round(),
        (DESKTOP_STAGE_HEIGHT_DP * ds).round(),
    )
}

impl LyricWindowManager {
    pub(super) fn probe_cached_or_fresh(
        inner: &Arc<Mutex<RuntimeInternal>>,
        force: bool,
    ) -> Option<TaskbarSlotProbe> {
        let need_refresh = {
            let rt = inner.lock();
            force
                || rt.cached_probe.is_none()
                || rt.last_probe_at.elapsed() >= Duration::from_millis(450)
        };
        if !need_refresh {
            return inner.lock().cached_probe;
        }

        #[cfg(target_os = "windows")]
        let fresh = win32_impl::probe_taskbar_slot();
        #[cfg(not(target_os = "windows"))]
        let fresh = None;

        #[cfg(target_os = "windows")]
        let fallback_keep_prev = if fresh.is_none() && !win32_impl::is_taskbar_autohide_fast() {
            win32_impl::read_taskbar_edge_and_rect_fast()
        } else {
            None
        };
        #[cfg(not(target_os = "windows"))]
        let fallback_keep_prev: Option<(TaskbarEdge, PhysicalRect)> = None;

        let mut rt = inner.lock();
        if fresh.is_none() {
            if let (Some((edge_now, rc_tb_now)), Some(prev)) = (fallback_keep_prev, rt.cached_probe)
            {
                if !prev.is_autohide
                    && prev.slot_rect.is_some()
                    && prev.edge == edge_now
                    && prev.taskbar_rect == rc_tb_now
                {
                    rt.last_probe_at = Instant::now();
                    return Some(prev);
                }
            }
        }

        let prev_probe = rt.cached_probe;
        let stabilized = fresh.map(|mut p| {
            if let (Some(new_slot), Some(prev_slot), Some(prev_p)) =
                (p.slot_rect, rt.last_anchored_slot, prev_probe)
            {
                if should_reuse_anchored_slot(
                    prev_p.taskbar_rect,
                    prev_p.edge,
                    prev_slot,
                    &p,
                    new_slot,
                ) {
                    p.slot_rect = Some(prev_slot);
                    p.slot_width_dp = prev_slot.width() as f64 / p.tb_scale;
                    p.slot_height_dp = prev_slot.height() as f64 / p.tb_scale;
                    p.slot_length_dp = if p.edge.is_vertical() {
                        p.slot_height_dp
                    } else {
                        p.slot_width_dp
                    };
                } else {
                    rt.last_anchored_slot = Some(new_slot);
                }
            } else {
                rt.last_anchored_slot = p.slot_rect;
            }
            p
        });

        rt.cached_probe = stabilized;
        rt.last_probe_at = Instant::now();
        stabilized
    }

    pub(super) fn invalidate_win32_caches(rt: &mut RuntimeInternal) {
        rt.last_lyric_rect = None;
        rt.last_toolbar_rect = None;
        rt.last_lyric_visible = None;
        rt.last_toolbar_visible = None;
        rt.last_ignore_cursor = None;
        rt.last_toolbar_ignore_cursor = None;
        rt.last_lyric_topmost = None;
        rt.last_toolbar_topmost = None;
        rt.last_lyric_owner_hwnd = 0;
        rt.last_toolbar_owner_hwnd = 0;
    }

    pub(super) fn recompute_mode_and_layout(
        rt: &mut RuntimeInternal,
        probe_opt: Option<&TaskbarSlotProbe>,
    ) {
        #[cfg(target_os = "windows")]
        let autohide = probe_opt
            .map(|p| p.is_autohide)
            .unwrap_or_else(win32_impl::is_taskbar_autohide_fast);
        #[cfg(not(target_os = "windows"))]
        let autohide = false;

        rt.state.taskbar_auto_hide = autohide;

        if autohide {
            let (desk_w, desk_h) = effective_desktop_stage_dp(rt.state.desktop_display_scale);
            rt.taskbar_slot_miss_streak = 0;
            rt.state.effective_mode = "desktop".to_string();
            rt.state.auto_fallback = rt.state.preferred_mode == "taskbar";
            rt.state.slot_width_logical = desk_w;
            rt.state.slot_height_logical = desk_h;
            rt.state.top_dock_logical = 0.0;
            return;
        }

        if rt.state.preferred_mode == "taskbar" {
            if let Some(p) = probe_opt {
                if p.slot_rect.is_some() && p.slot_length_dp >= p.edge.min_slot_dp() {
                    let tb_side = match p.edge {
                        TaskbarEdge::Bottom => ToolbarSide::Top,
                        TaskbarEdge::Top => ToolbarSide::Bottom,
                        TaskbarEdge::Left => ToolbarSide::Right,
                        TaskbarEdge::Right => ToolbarSide::Left,
                    };
                    rt.taskbar_slot_miss_streak = 0;
                    rt.state.effective_mode = "taskbar".to_string();
                    rt.state.auto_fallback = false;
                    rt.state.slot_width_logical = p.slot_width_dp;
                    rt.state.slot_height_logical = p.slot_height_dp;
                    rt.state.taskbar_height_logical = p.taskbar_height_dp;
                    rt.state.top_dock_logical = 0.0;
                    rt.state.scale_factor = p.tb_scale;
                    rt.state.taskbar_edge = p.edge.as_str().to_string();
                    rt.state.toolbar_side = tb_side.as_str().to_string();
                    rt.state.toolbar_above = tb_side == ToolbarSide::Top;
                    return;
                }
            }
            let (desk_w, desk_h) = effective_desktop_stage_dp(rt.state.desktop_display_scale);
            rt.state.effective_mode = "desktop".to_string();
            rt.state.auto_fallback = true;
            rt.state.slot_width_logical = desk_w;
            rt.state.slot_height_logical = desk_h;
            rt.state.top_dock_logical = 0.0;
            return;
        }

        let (desk_w, desk_h) = effective_desktop_stage_dp(rt.state.desktop_display_scale);
        rt.taskbar_slot_miss_streak = 0;
        rt.state.effective_mode = "desktop".to_string();
        rt.state.auto_fallback = false;
        rt.state.slot_width_logical = desk_w;
        rt.state.slot_height_logical = desk_h;
        rt.state.top_dock_logical = 0.0;
    }

    pub(super) fn reset_transient_motion_and_hover(rt: &mut RuntimeInternal) {
        rt.transition_started_at = None;
        rt.transition_last_candidate = None;
        rt.transition_last_tb_rect = None;
        rt.transition_stable_ticks = 0;
        rt.state.slot_transitioning = false;
        rt.state.mode_switching = false;
        rt.mode_switch_pending = None;
        rt.slide_anim = None;
        rt.active_slide_rect = None;
        rt.is_dragging = false;
        rt.state.is_dragging = false;
        rt.state.drag_snap_stage = "none".to_string();
        rt.state.snap_docking = false;
        rt.drag_cursor_offset = None;
        rt.drag_current_rect = None;
        rt.drag_start_cursor = None;
        rt.drag_has_moved = false;
        rt.drag_pulled_from_taskbar = false;
        rt.drag_unlocked_resnap = true;
        rt.snap_dock_anim = None;
        rt.active_snap_dock_rect = None;
        rt.native_drag_press_at = None;
        rt.state.hover_active = false;
        rt.hover_enter_at = None;
        rt.hover_leave_at = None;
        rt.cursor_in_toolbar_unlock_zone = false;
    }

    pub(super) fn begin_visibility_exit(rt: &mut RuntimeInternal) {
        let now = Instant::now();
        let had_toolbar = rt.state.hover_active
            || rt
                .toolbar_hide_deadline
                .map(|d| now < d)
                .unwrap_or(false);
        Self::reset_transient_motion_and_hover(rt);
        let lyric_exit_ms = if had_toolbar {
            LYRIC_HIDE_EXIT_WITH_TOOLBAR_MS
        } else {
            LYRIC_HIDE_EXIT_MS
        };
        let lyric_exit_deadline = now + Duration::from_millis(lyric_exit_ms);
        if had_toolbar {
            let tb_exit_deadline = now + Duration::from_millis(TOOLBAR_CLOSE_HIDE_MS);
            rt.toolbar_hide_deadline = Some(
                rt.toolbar_hide_deadline
                    .map(|prev| prev.min(tb_exit_deadline))
                    .unwrap_or(tb_exit_deadline),
            );
        } else {
            rt.toolbar_hide_deadline = None;
        }
        if rt.visibility_exit_deadline.is_none() {
            rt.visibility_exit_deadline = Some(lyric_exit_deadline);
        }
        Self::recompute_visibility(rt);
    }

    pub(super) fn recompute_visibility(rt: &mut RuntimeInternal) {
        if rt.state.visible && !rt.state.fullscreen_hidden {
            rt.visibility_exit_deadline = None;
            rt.state.visibility_exiting = false;
            rt.state.effective_visible = true;
        } else if let Some(deadline) = rt.visibility_exit_deadline {
            if Instant::now() < deadline {
                rt.state.visibility_exiting = true;
                rt.state.effective_visible = true;
            } else {
                rt.visibility_exit_deadline = None;
                rt.state.visibility_exiting = false;
                rt.state.effective_visible = false;
            }
        } else {
            rt.state.visibility_exiting = false;
            rt.state.effective_visible = false;
        }
    }

    pub(super) fn compute_target_lyric_rect(
        rt: &RuntimeInternal,
        probe_opt: Option<&TaskbarSlotProbe>,
    ) -> Option<(i32, i32, i32, i32)> {
        if rt.state.effective_mode == "taskbar" {
            if let Some(p) = probe_opt {
                if let Some(slot) = p.slot_rect {
                    return Some((slot.left, slot.top, slot.width(), slot.height()));
                }
            }
            return None;
        }

        let scale = rt.state.scale_factor.max(1.0);
        let (desk_w, desk_h) = effective_desktop_stage_dp(rt.state.desktop_display_scale);
        let w = (desk_w * scale).round() as i32;
        let h = (desk_h * scale).round() as i32;

        if let Some((dx, dy)) = rt.desktop_pos {
            return Some((dx, dy, w, h));
        }

        Some((320, 720, w, h))
    }

    pub(super) fn compute_target_toolbar_rect(
        lyric_rect: (i32, i32, i32, i32),
        scale: f64,
        desktop_display_scale: f64,
        work_area: Option<PhysicalRect>,
        taskbar_edge: Option<TaskbarEdge>,
    ) -> ((i32, i32, i32, i32), ToolbarSide) {
        let (lx, ly, lw, lh) = lyric_rect;
        let bounds = work_area.unwrap_or(PhysicalRect {
            left: 0,
            top: 0,
            right: lx + lw + 600,
            bottom: ly + lh + 200,
        });

        match taskbar_edge {
            Some(TaskbarEdge::Left) => {
                let tb_w = (TOOLBAR_HEIGHT_DP * scale).round() as i32;
                let tb_h = (TOOLBAR_CAPSULE_WIDTH_DP * scale).round() as i32;
                let tb_x = (lx + lw).min(bounds.right - 4 - tb_w);
                let center_y = ly + lh / 2;
                let max_y = (bounds.bottom - 4 - tb_h).max(bounds.top + 4);
                let tb_y = (center_y - tb_h / 2).clamp(bounds.top + 4, max_y);
                ((tb_x, tb_y, tb_w, tb_h), ToolbarSide::Right)
            }
            Some(TaskbarEdge::Right) => {
                let tb_w = (TOOLBAR_HEIGHT_DP * scale).round() as i32;
                let tb_h = (TOOLBAR_CAPSULE_WIDTH_DP * scale).round() as i32;
                let tb_x = (lx - tb_w).max(bounds.left + 4);
                let center_y = ly + lh / 2;
                let max_y = (bounds.bottom - 4 - tb_h).max(bounds.top + 4);
                let tb_y = (center_y - tb_h / 2).clamp(bounds.top + 4, max_y);
                ((tb_x, tb_y, tb_w, tb_h), ToolbarSide::Left)
            }
            Some(TaskbarEdge::Top) => {
                let tb_w = (TOOLBAR_CAPSULE_WIDTH_DP * scale).round() as i32;
                let tb_h = (TOOLBAR_HEIGHT_DP * scale).round() as i32;
                let center_x = lx + lw / 2;
                let max_x = (bounds.right - 4 - tb_w).max(bounds.left + 4);
                let tb_x = (center_x - tb_w / 2).clamp(bounds.left + 4, max_x);
                ((tb_x, ly + lh, tb_w, tb_h), ToolbarSide::Bottom)
            }
            _ => {
                let tb_w = (TOOLBAR_CAPSULE_WIDTH_DP * scale).round() as i32;
                let tb_h = (TOOLBAR_HEIGHT_DP * scale).round() as i32;
                let center_x = lx + lw / 2;
                let max_x = (bounds.right - 4 - tb_w).max(bounds.left + 4);
                let tb_x = (center_x - tb_w / 2).clamp(bounds.left + 4, max_x);
                let ds = desktop_display_scale
                    .clamp(DESKTOP_DISPLAY_SCALE_MIN, DESKTOP_DISPLAY_SCALE_MAX);
                let inset = if taskbar_edge.is_none() {
                    (DESKTOP_TOOLBAR_GAP_INSET_DP * ds * scale).round() as i32
                } else {
                    0
                };

                let above_y = ly - tb_h + inset;
                if above_y >= bounds.top + 4 {
                    ((tb_x, above_y, tb_w, tb_h), ToolbarSide::Top)
                } else {
                    ((tb_x, ly + lh - inset, tb_w, tb_h), ToolbarSide::Bottom)
                }
            }
        }
    }
}

pub(super) fn compute_hover_trigger_rect(
    lyric_rc: PhysicalRect,
    effective_mode: &str,
    taskbar_edge: &str,
    scale: f64,
    desktop_display_scale: f64,
) -> PhysicalRect {
    let safe_scale = scale.max(1.0);
    let max_hot_len = (TASKBAR_HOVER_WIDTH_DP * safe_scale).round() as i32;
    let is_vertical_tb =
        effective_mode == "taskbar" && (taskbar_edge == "left" || taskbar_edge == "right");

    if is_vertical_tb {
        if lyric_rc.height() > max_hot_len {
            let center_y = lyric_rc.top + lyric_rc.height() / 2;
            let half_h = max_hot_len / 2;
            PhysicalRect {
                left: lyric_rc.left,
                top: center_y - half_h,
                right: lyric_rc.right,
                bottom: center_y - half_h + max_hot_len,
            }
        } else {
            lyric_rc
        }
    } else {
        let (left, right) = if lyric_rc.width() > max_hot_len {
            let center_x = lyric_rc.left + lyric_rc.width() / 2;
            let half_w = max_hot_len / 2;
            (center_x - half_w, center_x - half_w + max_hot_len)
        } else {
            (lyric_rc.left, lyric_rc.right)
        };

        if effective_mode == "desktop" {
            let ds = desktop_display_scale
                .clamp(DESKTOP_DISPLAY_SCALE_MIN, DESKTOP_DISPLAY_SCALE_MAX);
            let inset_v = (DESKTOP_TOOLBAR_GAP_INSET_DP * ds * safe_scale).round() as i32;
            let min_h = (24.0 * safe_scale).round() as i32;
            if lyric_rc.height() - inset_v * 2 >= min_h {
                PhysicalRect {
                    left,
                    top: lyric_rc.top + inset_v,
                    right,
                    bottom: lyric_rc.bottom - inset_v,
                }
            } else {
                PhysicalRect {
                    left,
                    top: lyric_rc.top,
                    right,
                    bottom: lyric_rc.bottom,
                }
            }
        } else {
            PhysicalRect {
                left,
                top: lyric_rc.top,
                right,
                bottom: lyric_rc.bottom,
            }
        }
    }
}

pub(super) fn compute_drag_box_rect(
    win_rect: PhysicalRect,
    scale: f64,
    drag_box_size_dp: (f64, f64),
) -> PhysicalRect {
    let safe_scale = scale.max(1.0);
    let box_w =
        ((drag_box_size_dp.0 * safe_scale).round() as i32).clamp(160, win_rect.width().max(160));
    let box_h =
        ((drag_box_size_dp.1 * safe_scale).round() as i32).clamp(48, win_rect.height().max(48));
    let pad_h = ((win_rect.width() - box_w) / 2).max(0);
    let pad_v = ((win_rect.height() - box_h) / 2).max(0);
    PhysicalRect {
        left: win_rect.left + pad_h,
        top: win_rect.top + pad_v,
        right: win_rect.right - pad_h,
        bottom: win_rect.bottom - pad_v,
    }
}

pub(super) fn evaluate_drag_snap_stage(
    win_rect: PhysicalRect,
    cursor_pos: (i32, i32),
    probe: &TaskbarSlotProbe,
    scale: f64,
    drag_box_size_dp: (f64, f64),
) -> DragSnapStage {
    if probe.is_autohide
        || probe.slot_rect.is_none()
        || probe.slot_length_dp < probe.edge.min_slot_dp()
    {
        return DragSnapStage::None;
    }

    let safe_scale = scale.max(1.0);
    let box_rc = compute_drag_box_rect(win_rect, safe_scale, drag_box_size_dp);
    let approach_margin = (16.0 * safe_scale).round() as i32;
    let tb = probe.taskbar_rect;

    match probe.edge {
        TaskbarEdge::Bottom => {
            if box_rc.right <= tb.left || box_rc.left >= tb.right {
                return DragSnapStage::None;
            }
            let ready_y = tb.top + (tb.height() as f64 / 3.0).round() as i32;
            if box_rc.bottom >= ready_y {
                DragSnapStage::Ready
            } else if box_rc.bottom >= tb.top - approach_margin {
                DragSnapStage::Approaching
            } else {
                DragSnapStage::None
            }
        }
        TaskbarEdge::Top => {
            if box_rc.right <= tb.left || box_rc.left >= tb.right {
                return DragSnapStage::None;
            }
            let ready_y = tb.bottom - (tb.height() as f64 / 3.0).round() as i32;
            if box_rc.top <= ready_y {
                DragSnapStage::Ready
            } else if box_rc.top <= tb.bottom + approach_margin {
                DragSnapStage::Approaching
            } else {
                DragSnapStage::None
            }
        }
        TaskbarEdge::Left => {
            if box_rc.bottom <= tb.top || box_rc.top >= tb.bottom {
                return DragSnapStage::None;
            }
            let ready_x = tb.right - (tb.width() as f64 / 3.0).round() as i32;
            if box_rc.left <= ready_x || cursor_pos.0 <= ready_x {
                DragSnapStage::Ready
            } else if box_rc.left <= tb.right + approach_margin {
                DragSnapStage::Approaching
            } else {
                DragSnapStage::None
            }
        }
        TaskbarEdge::Right => {
            if box_rc.bottom <= tb.top || box_rc.top >= tb.bottom {
                return DragSnapStage::None;
            }
            let ready_x = tb.left + (tb.width() as f64 / 3.0).round() as i32;
            if box_rc.right >= ready_x || cursor_pos.0 >= ready_x {
                DragSnapStage::Ready
            } else if box_rc.right >= tb.left - approach_margin {
                DragSnapStage::Approaching
            } else {
                DragSnapStage::None
            }
        }
    }
}
