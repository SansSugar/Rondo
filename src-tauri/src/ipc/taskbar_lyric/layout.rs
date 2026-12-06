use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use super::state::*;
#[cfg(target_os = "windows")]
use super::win32 as win32_impl;

pub(super) fn compute_desktop_display_scale(mon_width_phys: u32, mon_height_phys: u32, dpi_scale: f64) -> f64 {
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
        // 当本次 UIA 探测处于盲态（返回 None），但任务栏仍可见且位置未变时保留上一次有效槽位缓存，防止误触发桌面回退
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

        // 对任务栏槽位应用 8px 主轴迟滞防抖；若任务栏矩形、停靠边或横轴厚度变化则立即失效缓存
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

    pub(super) fn recompute_mode_and_layout(rt: &mut RuntimeInternal, probe_opt: Option<&TaskbarSlotProbe>) {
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
            // 任务栏空间不足或暂不可探测：回退桌面模式并保留 auto_fallback 标记以便空间恢复后自动嵌回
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
            // 关闭退场时工具栏先行快速收拢隐藏（105ms），先于歌词本体（200ms）结束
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

        // 桌面悬浮模式：纯双行舞台尺寸（随屏幕逻辑分辨率相对 4K@150% 基准自适应）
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
                let ds = desktop_display_scale.clamp(DESKTOP_DISPLAY_SCALE_MIN, DESKTOP_DISPLAY_SCALE_MAX);
                let inset = if taskbar_edge.is_none() {
                    (DESKTOP_TOOLBAR_GAP_INSET_DP * ds * scale).round() as i32
                } else {
                    0
                };

                // 优先在歌词顶缘上方弹出（桌面模式扣减透明边距以消除间隙）；距工作区顶边不足 4px 时向下翻转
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

// 计算呼出悬浮功能栏的交互触发热区：
// - 任务栏与桌面模式均将主轴宽度收束至 TASKBAR_HOVER_WIDTH_DP（由 TOOLBAR_VISUAL_WIDTH_DP + 每侧 4dp 余量派生）；
// - 桌面模式同时扣减上下按当前桌面自适应缩放的 DESKTOP_TOOLBAR_GAP_INSET_DP 透明留白，与工具栏零间隙桥接。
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
            let ds = desktop_display_scale.clamp(DESKTOP_DISPLAY_SCALE_MIN, DESKTOP_DISPLAY_SCALE_MAX);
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
    let box_w = ((drag_box_size_dp.0 * safe_scale).round() as i32).clamp(160, win_rect.width().max(160));
    let box_h = ((drag_box_size_dp.1 * safe_scale).round() as i32).clamp(48, win_rect.height().max(48));
    let pad_h = ((win_rect.width() - box_w) / 2).max(0);
    let pad_v = ((win_rect.height() - box_h) / 2).max(0);
    PhysicalRect {
        left: win_rect.left + pad_h,
        top: win_rect.top + pad_v,
        right: win_rect.right - pad_h,
        bottom: win_rect.bottom - pad_v,
    }
}

// 四方位 1/3 任务栏厚度磁吸判定：
// - Approaching：可见拖拽框边缘进入任务栏外侧 16dp 预警带但未越过 1/3 厚度；
// - Ready：拖拽框对应侧边缘越过任务栏 1/3 厚度（左/右任务栏同时允许光标横坐标触发）；
// - 任务栏自动隐藏或无满足最小长度的空槽时返回 None。
pub(super) fn evaluate_drag_snap_stage(
    win_rect: PhysicalRect,
    cursor_pos: (i32, i32),
    probe: &TaskbarSlotProbe,
    scale: f64,
    drag_box_size_dp: (f64, f64),
) -> DragSnapStage {
    if probe.is_autohide || probe.slot_rect.is_none() || probe.slot_length_dp < probe.edge.min_slot_dp() {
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

pub(super) fn slots_nearly_equal(a: PhysicalRect, b: PhysicalRect, tol: i32) -> bool {
    (a.left - b.left).abs() <= tol
        && (a.top - b.top).abs() <= tol
        && (a.right - b.right).abs() <= tol
        && (a.bottom - b.bottom).abs() <= tol
}

// 仅在任务栏外框与停靠边完全一致且横轴厚度零变化时，才允许对主轴应用 8px 迟滞防抖
pub(super) fn should_reuse_anchored_slot(
    prev_tb_rect: PhysicalRect,
    prev_edge: TaskbarEdge,
    prev_slot: PhysicalRect,
    new_probe: &TaskbarSlotProbe,
    new_slot: PhysicalRect,
) -> bool {
    if prev_tb_rect != new_probe.taskbar_rect || prev_edge != new_probe.edge {
        return false;
    }
    let same_orient =
        (new_slot.width() > new_slot.height()) == (prev_slot.width() > prev_slot.height());
    if !same_orient {
        return false;
    }
    if new_probe.edge.is_vertical() {
        new_slot.left == prev_slot.left
            && new_slot.right == prev_slot.right
            && (new_slot.top - prev_slot.top).abs() <= SLOT_HYSTERESIS_PHYS
            && (new_slot.height() - prev_slot.height()).abs() <= SLOT_HYSTERESIS_PHYS
    } else {
        new_slot.top == prev_slot.top
            && new_slot.bottom == prev_slot.bottom
            && (new_slot.left - prev_slot.left).abs() <= SLOT_HYSTERESIS_PHYS
            && (new_slot.width() - prev_slot.width()).abs() <= SLOT_HYSTERESIS_PHYS
    }
}

// 判定 Win11 任务栏 XAML 浮层窗口是否属于真实打开的右键/系统弹出菜单，避免未激活的残留宿主误触发
pub(super) fn is_active_xaml_taskbar_popup(
    passed_taskbar: bool,
    is_fg_window: bool,
    fg_is_taskbar_or_shell: bool,
    width: i32,
    height: i32,
    min_w: i32,
    min_h: i32,
) -> bool {
    !passed_taskbar
        && width > min_w
        && height > min_h
        && (is_fg_window || fg_is_taskbar_or_shell)
}

pub(super) fn merge_occupied_and_extract_gaps(
    axis_start: i32,
    axis_end: i32,
    mut occupied: Vec<(i32, i32)>,
    pad: i32,
    min_len_phys: i32,
) -> Vec<(i32, i32)> {
    let mut free_gaps = Vec::new();
    if occupied.is_empty() {
        let gl = axis_start + pad;
        let gr = axis_end - pad;
        if gr - gl >= min_len_phys {
            free_gaps.push((gl, gr));
        }
        return free_gaps;
    }

    occupied.sort_by_key(|a| a.0);
    let mut merged: Vec<(i32, i32)> = Vec::with_capacity(occupied.len());
    for (l, r) in occupied {
        if let Some(last) = merged.last_mut() {
            if l <= last.1 + pad {
                last.1 = last.1.max(r);
                continue;
            }
        }
        merged.push((l, r));
    }

    if let Some(first) = merged.first() {
        let gl = axis_start + pad;
        let gr = first.0 - pad;
        if gr - gl >= min_len_phys {
            free_gaps.push((gl, gr));
        }
    }

    for win in merged.windows(2) {
        let gl = win[0].1 + pad;
        let gr = win[1].0 - pad;
        if gr - gl >= min_len_phys {
            free_gaps.push((gl, gr));
        }
    }

    if let Some(last) = merged.last() {
        let gl = last.1 + pad;
        let gr = axis_end - pad;
        if gr - gl >= min_len_phys {
            free_gaps.push((gl, gr));
        }
    }

    free_gaps
}

// 水平任务栏选槽策略：
// - 左侧任务栏（!is_centered_pref）：优先居中于任务栏中心，其次取最宽空隙居中；
// - 居中任务栏（is_centered_pref）：优先取中心线左侧最宽空隙并居中停靠，避免仅因右侧更宽而被挤至右侧。
pub(super) fn select_horizontal_slot(
    rc_tb: PhysicalRect,
    free_gaps: &[(i32, i32)],
    is_centered_pref: bool,
    min_w_phys: i32,
    ideal_w_phys: i32,
) -> Option<(i32, i32)> {
    let valid_gaps: Vec<(i32, i32)> = free_gaps
        .iter()
        .copied()
        .filter(|&(gl, gr)| gr - gl >= min_w_phys)
        .collect();
    if valid_gaps.is_empty() {
        return None;
    }

    let tb_center_x = rc_tb.left + rc_tb.width() / 2;

    if is_centered_pref {
        if let Some(&(gl, gr)) = valid_gaps
            .iter()
            .filter(|&&(gl, gr)| (gl + gr) / 2 < tb_center_x && gl < tb_center_x - min_w_phys / 2)
            .max_by_key(|&&(l, r)| r - l)
        {
            let gw = gr - gl;
            let w = gw.min(ideal_w_phys);
            let l = gl + (gw - w) / 2;
            return Some((l, w));
        }
        let &(gl, gr) = valid_gaps.iter().max_by_key(|&&(l, r)| r - l)?;
        let gw = gr - gl;
        let w = gw.min(ideal_w_phys);
        let l = gl + (gw - w) / 2;
        return Some((l, w));
    }

    if let Some(&(gl, gr)) = valid_gaps
        .iter()
        .find(|&&(gl, gr)| gl <= tb_center_x - min_w_phys / 2 && gr >= tb_center_x + min_w_phys / 2)
    {
        let gw = gr - gl;
        let w = gw.min(ideal_w_phys);
        let l = (tb_center_x - w / 2).clamp(gl, gr - w);
        return Some((l, w));
    }

    let &(gl, gr) = valid_gaps.iter().max_by_key(|&&(l, r)| r - l)?;
    let gw = gr - gl;
    let w = gw.min(ideal_w_phys);
    let l = gl + (gw - w) / 2;
    Some((l, w))
}

pub(super) fn select_vertical_slot(
    rc_tb: PhysicalRect,
    free_gaps: &[(i32, i32)],
    is_centered_pref: bool,
    min_h_phys: i32,
    ideal_h_phys: i32,
) -> Option<(i32, i32)> {
    let valid_gaps: Vec<(i32, i32)> = free_gaps
        .iter()
        .copied()
        .filter(|&(gt, gb)| gb - gt >= min_h_phys)
        .collect();
    if valid_gaps.is_empty() {
        return None;
    }

    let tb_center_y = rc_tb.top + rc_tb.height() / 2;

    if is_centered_pref {
        if let Some(&(gt, gb)) = valid_gaps
            .iter()
            .filter(|&&(gt, gb)| (gt + gb) / 2 < tb_center_y && gt < tb_center_y - min_h_phys / 2)
            .max_by_key(|&&(t, b)| b - t)
        {
            let gh = gb - gt;
            let h = gh.min(ideal_h_phys);
            let t = gt + (gh - h) / 2;
            return Some((t, h));
        }
    } else if let Some(&(gt, gb)) = valid_gaps
        .iter()
        .find(|&&(gt, gb)| gt <= tb_center_y - min_h_phys / 2 && gb >= tb_center_y + min_h_phys / 2)
    {
        let gh = gb - gt;
        let h = gh.min(ideal_h_phys);
        let t = (tb_center_y - h / 2).clamp(gt, gb - h);
        return Some((t, h));
    }

    let &(gt, gb) = valid_gaps.iter().max_by_key(|&&(t, b)| b - t)?;
    let gh = gb - gt;
    let h = gh.min(ideal_h_phys);
    let t = gt + (gh - h) / 2;
    Some((t, h))
}
