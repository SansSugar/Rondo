use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use tauri::AppHandle;

use super::layout::*;
use super::state::*;
#[cfg(target_os = "windows")]
use super::win32 as win32_impl;

impl LyricWindowManager {
    pub(super) fn update_hover_state(&self, app: &AppHandle) -> bool {
        #[cfg(target_os = "windows")]
        let cursor_opt = win32_impl::get_cursor_pos();
        #[cfg(not(target_os = "windows"))]
        let cursor_opt: Option<(i32, i32)> = None;

        let Some((cx, cy)) = cursor_opt else {
            return false;
        };

        #[cfg(target_os = "windows")]
        let lbutton_down = win32_impl::is_left_mouse_down();
        #[cfg(not(target_os = "windows"))]
        let lbutton_down = false;

        let (
            effective_visible,
            visibility_exiting,
            effective_mode,
            is_dragging,
            slot_transitioning,
            mode_switching,
            hover_active,
            locked,
            toolbar_side,
            taskbar_edge,
            scale,
            desktop_display_scale,
            lyric_hwnd,
            toolbar_hwnd,
            drag_box_size_dp,
            prev_lbutton_down,
        ) = {
            let rt = self.inner.lock();
            (
                rt.state.effective_visible,
                rt.state.visibility_exiting,
                rt.state.effective_mode.clone(),
                rt.is_dragging,
                rt.state.slot_transitioning,
                rt.state.mode_switching,
                rt.state.hover_active,
                rt.state.locked,
                rt.state.toolbar_side.clone(),
                rt.state.taskbar_edge.clone(),
                rt.state.scale_factor.max(1.0),
                rt.state.desktop_display_scale,
                rt.lyric_hwnd,
                rt.toolbar_hwnd,
                rt.drag_box_size_dp,
                rt.prev_lbutton_down,
            )
        };

        if !effective_visible
            || visibility_exiting
            || is_dragging
            || slot_transitioning
            || mode_switching
            || lyric_hwnd == 0
        {
            let mut rt = self.inner.lock();
            rt.prev_lbutton_down = lbutton_down;
            rt.native_drag_press_at = None;
            return false;
        }

        #[cfg(target_os = "windows")]
        let Some(lyric_rc) = win32_impl::get_window_rect_raw(lyric_hwnd) else {
            return false;
        };
        #[cfg(not(target_os = "windows"))]
        let lyric_rc = PhysicalRect {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };

        #[cfg(target_os = "windows")]
        let toolbar_rc_opt = if hover_active && toolbar_hwnd != 0 {
            win32_impl::get_window_rect_raw(toolbar_hwnd)
        } else {
            None
        };
        #[cfg(not(target_os = "windows"))]
        let toolbar_rc_opt: Option<PhysicalRect> = None;

        let near_pad = (24.0 * scale).round() as i32;
        let near = lyric_rc.padded(near_pad).contains(cx, cy)
            || toolbar_rc_opt
                .map(|r| r.padded(near_pad).contains(cx, cy))
                .unwrap_or(false)
            || self.inner.lock().toolbar_hide_deadline.is_some();

        let active_lyric_rc = compute_hover_trigger_rect(
            lyric_rc,
            &effective_mode,
            &taskbar_edge,
            scale,
            desktop_display_scale,
        );

        let in_lyric = active_lyric_rc.contains(cx, cy);
        let drag_box_rc = compute_drag_box_rect(lyric_rc, scale, drag_box_size_dp);
        let drag_hit_rc = PhysicalRect {
            left: active_lyric_rc.left.min(drag_box_rc.left),
            top: active_lyric_rc.top.min(drag_box_rc.top),
            right: active_lyric_rc.right.max(drag_box_rc.right),
            bottom: active_lyric_rc.bottom.max(drag_box_rc.bottom),
        };
        let in_drag_hit = drag_hit_rc.contains(cx, cy);

        let is_vertical_toolbar =
            effective_mode == "taskbar" && (toolbar_side == "left" || toolbar_side == "right");

        // 工具栏热区剔除两端与外沿透明阴影边距，贴合可见胶囊并保持与歌词窗口零间隙桥接
        let in_toolbar = toolbar_rc_opt
            .map(|r| {
                let visual_len_dp = if locked {
                    TOOLBAR_UNLOCK_VISUAL_WIDTH_DP + 8.0
                } else {
                    TOOLBAR_VISUAL_WIDTH_DP + 8.0
                };
                let pad_edge = ((TOOLBAR_SHADOW_PAD_Y_DP - 2.0).max(0.0) * scale).round() as i32;
                if is_vertical_toolbar {
                    let hit_h = ((visual_len_dp * scale).round() as i32).min(r.height());
                    let center_y = r.top + r.height() / 2;
                    let half_h = hit_h / 2;
                    let hit_w = ((TOOLBAR_HEIGHT_DP * scale).round() as i32).min(r.width());
                    let (left, right) = if toolbar_side == "right" {
                        (r.left, (r.left + hit_w - pad_edge).max(r.left + 1))
                    } else {
                        ((r.right - hit_w + pad_edge).min(r.right - 1), r.right)
                    };
                    PhysicalRect {
                        left,
                        top: center_y - half_h,
                        right,
                        bottom: center_y - half_h + hit_h,
                    }
                    .contains(cx, cy)
                } else {
                    let hit_w = ((visual_len_dp * scale).round() as i32).min(r.width());
                    let center_x = r.left + r.width() / 2;
                    let half_w = hit_w / 2;
                    let (top, bottom) = if toolbar_side == "top" {
                        (r.top + pad_edge, r.bottom)
                    } else {
                        (r.top, r.bottom - pad_edge)
                    };
                    PhysicalRect {
                        left: center_x - half_w,
                        top,
                        right: center_x - half_w + hit_w,
                        bottom,
                    }
                    .contains(cx, cy)
                }
            })
            .unwrap_or(false);

        let covered_by_other = if effective_mode == "desktop"
            && !locked
            && !prev_lbutton_down
            && lbutton_down
            && in_drag_hit
            && !in_toolbar
        {
            #[cfg(target_os = "windows")]
            {
                win32_impl::is_point_covered_by_other_window(cx, cy, lyric_hwnd, toolbar_hwnd)
            }
            #[cfg(not(target_os = "windows"))]
            {
                false
            }
        } else {
            false
        };

        let unlock_half = (TOOLBAR_UNLOCK_HIT_HALF_WIDTH_DP * scale).round() as i32;
        let in_unlock_zone = if is_vertical_toolbar {
            let tb_center_y = toolbar_rc_opt
                .map(|r| r.top + r.height() / 2)
                .unwrap_or_else(|| lyric_rc.top + lyric_rc.height() / 2);
            (in_lyric || in_toolbar) && (cy - tb_center_y).abs() <= unlock_half
        } else {
            let tb_center_x = toolbar_rc_opt
                .map(|r| r.left + r.width() / 2)
                .unwrap_or_else(|| lyric_rc.left + lyric_rc.width() / 2);
            (in_lyric || in_toolbar) && (cx - tb_center_x).abs() <= unlock_half
        };

        #[cfg(target_os = "windows")]
        let suppress_hover_reveal = !hover_active
            && effective_mode == "taskbar"
            && in_lyric
            && (win32_impl::is_right_mouse_down() || win32_impl::is_taskbar_popup_menu_active());
        #[cfg(not(target_os = "windows"))]
        let suppress_hover_reveal = false;

        let need_unlock_hit_sync;
        let state_changed;
        let mut trigger_native_drag = false;
        {
            let mut rt = self.inner.lock();
            let prev_state = rt.state.clone();
            let prev_unlock_zone = rt.cursor_in_toolbar_unlock_zone;
            rt.cursor_in_toolbar_unlock_zone = in_unlock_zone;
            rt.prev_lbutton_down = lbutton_down;
            let now = Instant::now();

            if !lbutton_down
                || rt.state.locked
                || rt.is_dragging
                || rt.state.effective_mode != "desktop"
                || !rt.state.effective_visible
            {
                rt.native_drag_press_at = None;
            } else if !prev_lbutton_down && lbutton_down {
                if in_drag_hit && !in_toolbar && !covered_by_other {
                    rt.native_drag_press_at = Some((now, cx, cy));
                } else {
                    rt.native_drag_press_at = None;
                }
            } else if let Some((press_at, px, py)) = rt.native_drag_press_at {
                let dist2 = (cx - px) * (cx - px) + (cy - py) * (cy - py);
                if press_at.elapsed() >= Duration::from_millis(50) || dist2 >= 9 {
                    rt.native_drag_press_at = None;
                    trigger_native_drag = true;
                }
            }

            if !rt.state.hover_active {
                if in_lyric && !suppress_hover_reveal {
                    let reveal_ms = if rt.state.locked {
                        HOVER_REVEAL_LOCKED_MS
                    } else {
                        HOVER_REVEAL_UNLOCKED_MS
                    };
                    let entered = rt.hover_enter_at.get_or_insert(now);
                    if entered.elapsed() >= Duration::from_millis(reveal_ms) {
                        rt.state.hover_active = true;
                        rt.hover_leave_at = None;
                        rt.toolbar_hide_deadline = None;
                    }
                } else {
                    rt.hover_enter_at = None;
                }
            } else if in_lyric || in_toolbar {
                rt.hover_leave_at = None;
            } else {
                let left_at = rt.hover_leave_at.get_or_insert(now);
                if left_at.elapsed() >= Duration::from_millis(HOVER_LEAVE_GRACE_MS) {
                    rt.state.hover_active = false;
                    rt.hover_enter_at = None;
                    rt.hover_leave_at = None;
                    rt.toolbar_hide_deadline =
                        Some(now + Duration::from_millis(TOOLBAR_HIDE_GRACE_MS));
                }
            }

            need_unlock_hit_sync =
                rt.state.locked && rt.state.hover_active && prev_unlock_zone != in_unlock_zone;
            state_changed = prev_state != rt.state;
        }

        if trigger_native_drag {
            let _ = self.start_drag(app, None, None);
            return true;
        }

        // 统一交由主线程先完成 SW_SHOWNOACTIVATE / 穿透切换，再于 run_main_thread_ui_sync 末尾广播状态，避免入场动画在隐藏窗口期被吞掉
        #[cfg(target_os = "windows")]
        let toolbar_needs_resync = hover_active
            && toolbar_hwnd != 0
            && (!win32_impl::is_window_visible_by_raw_hwnd(toolbar_hwnd)
                || win32_impl::is_window_cloaked_by_raw_hwnd(toolbar_hwnd));
        #[cfg(not(target_os = "windows"))]
        let toolbar_needs_resync = false;

        if toolbar_needs_resync {
            tracing::debug!("检测到悬停工具栏处于隐藏或 cloaked 状态，触发强制重同步");
            self.force_win32_resync.store(true, Ordering::Release);
            self.request_ui_apply(app);
        } else if state_changed || need_unlock_hit_sync {
            self.request_ui_apply(app);
        }
        near
    }
}
