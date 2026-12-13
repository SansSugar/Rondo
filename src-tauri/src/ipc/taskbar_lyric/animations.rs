use std::time::{Duration, Instant};

use tauri::AppHandle;

use super::layout::{effective_desktop_stage_dp, evaluate_drag_snap_stage};
use super::state::*;
#[cfg(target_os = "windows")]
use super::win32 as win32_impl;

impl LyricWindowManager {
    pub(super) fn step_active_drag(&self, app: &AppHandle) -> bool {
        #[cfg(not(target_os = "windows"))]
        {
            let _ = app;
            return false;
        }

        #[cfg(target_os = "windows")]
        {
            let (is_dragging, need_probe, scale, drag_offset, cur_rect, prev_probe, need_theme_check) = {
                let rt = self.inner.lock();
                if !rt.is_dragging {
                    return false;
                }
                (
                    rt.is_dragging,
                    rt.drag_last_probe_at.elapsed() >= Duration::from_millis(DRAG_PROBE_REFRESH_MS),
                    rt.state.scale_factor.max(1.0),
                    rt.drag_cursor_offset,
                    rt.drag_current_rect,
                    rt.cached_probe,
                    rt.drag_last_theme_check_at.elapsed() >= Duration::from_millis(450),
                )
            };
            if !is_dragging {
                return false;
            }

            if !win32_impl::is_left_mouse_down() {
                let _ = self.finish_drag(app, false);
                return false;
            }

            if need_probe {
                self.inner.lock().drag_last_probe_at = Instant::now();
                self.spawn_async_drag_probe();
            }
            let probe = prev_probe;

            let Some((cx, cy)) = win32_impl::get_cursor_pos() else {
                return true;
            };

            let mut need_emit = false;
            let mut need_apply = false;
            let mut stage_or_meta_changed = false;
            let mut check_snap_theme = false;

            {
                let mut rt = self.inner.lock();
                if !rt.is_dragging {
                    return false;
                }

                let now = Instant::now();
                if let Some(deadline) = rt.toolbar_hide_deadline {
                    if now >= deadline {
                        rt.toolbar_hide_deadline = None;
                        stage_or_meta_changed = true;
                        need_apply = true;
                    }
                }
                let keep_toolbar_exiting = rt
                    .toolbar_hide_deadline
                    .map(|d| now < d)
                    .unwrap_or(false);

                let moved_enough = if rt.drag_has_moved {
                    true
                } else if let Some((sx, sy)) = rt.drag_start_cursor {
                    let dist2 = (cx - sx) * (cx - sx) + (cy - sy) * (cy - sy);
                    if dist2 >= 9 {
                        rt.drag_has_moved = true;
                        true
                    } else {
                        false
                    }
                } else {
                    false
                };

                let base_rect = cur_rect.unwrap_or_else(|| {
                    let (desk_w, desk_h) = effective_desktop_stage_dp(rt.state.desktop_display_scale);
                    let w = (desk_w * scale).round() as i32;
                    let h = (desk_h * scale).round() as i32;
                    let (dx, dy) = rt.desktop_pos.unwrap_or((320, 720));
                    (dx, dy, w, h)
                });
                let (off_x, off_y) = drag_offset.unwrap_or((base_rect.2 / 2, base_rect.3 / 2));
                let new_x = cx - off_x;
                let new_y = cy - off_y;
                let new_tuple = (new_x, new_y, base_rect.2, base_rect.3);
                let win_rc = PhysicalRect {
                    left: new_x,
                    top: new_y,
                    right: new_x + base_rect.2,
                    bottom: new_y + base_rect.3,
                };

                let raw_stage = if moved_enough {
                    probe
                        .as_ref()
                        .map(|p| {
                            evaluate_drag_snap_stage(
                                win_rc,
                                (cx, cy),
                                p,
                                scale,
                                rt.drag_box_size_dp,
                            )
                        })
                        .unwrap_or(DragSnapStage::None)
                } else {
                    DragSnapStage::None
                };

                if !rt.drag_unlocked_resnap && raw_stage == DragSnapStage::None {
                    rt.drag_unlocked_resnap = true;
                }

                let effective_stage = if rt.drag_unlocked_resnap && !keep_toolbar_exiting {
                    raw_stage
                } else {
                    DragSnapStage::None
                };

                let prev_stage_str = rt.state.drag_snap_stage.clone();
                let next_stage_str = effective_stage.as_str().to_string();

                if rt.drag_current_rect != Some(new_tuple) {
                    rt.drag_current_rect = Some(new_tuple);
                    rt.desktop_pos = Some((new_x, new_y));
                    need_apply = true;
                }

                if prev_stage_str != next_stage_str {
                    rt.state.drag_snap_stage = next_stage_str.clone();
                    need_emit = true;
                    need_apply = true;
                    stage_or_meta_changed = true;
                    if prev_stage_str != "none" && next_stage_str == "none" {
                        rt.force_slow_check = true;
                    }
                }

                if effective_stage != DragSnapStage::None {
                    if let Some(ref p) = probe {
                        let edge_str = p.edge.as_str();
                        if rt.state.taskbar_edge != edge_str {
                            rt.state.taskbar_edge = edge_str.to_string();
                            need_emit = true;
                            stage_or_meta_changed = true;
                        }
                    }
                    if need_theme_check || stage_or_meta_changed {
                        rt.drag_last_theme_check_at = now;
                        check_snap_theme = true;
                    }
                }
            }

            if check_snap_theme {
                let next_tone = if win32_impl::detect_taskbar_is_light() {
                    "light"
                } else {
                    "dark"
                };
                let mut rt = self.inner.lock();
                if rt.state.backdrop_tone != next_tone {
                    rt.state.backdrop_tone = next_tone.to_string();
                    need_emit = true;
                    stage_or_meta_changed = true;
                }
            }

            if need_emit {
                self.emit_state_if_needed(app);
            }
            if stage_or_meta_changed {
                self.request_ui_apply(app);
            } else if need_apply {
                self.request_drag_move_apply(app);
            }
            true
        }
    }

    // 推进 140ms 收拢入槽动画：过渡帧保持 HWND 尺寸不变以避免 WebView 表面重分配，终帧原子切入任务栏槽位
    pub(super) fn step_snap_dock_animation(&self, app: &AppHandle) -> bool {
        let mut need_apply = false;
        let mut completed_snap_dock = false;
        let still_animating = {
            let mut rt = self.inner.lock();
            if let Some(anim) = rt.snap_dock_anim {
                if rt.is_dragging || !rt.state.effective_visible {
                    rt.snap_dock_anim = None;
                    rt.active_snap_dock_rect = None;
                    rt.state.snap_docking = false;
                    false
                } else {
                    let t = (anim.started_at.elapsed().as_secs_f64() * 1000.0 / anim.duration_ms)
                        .clamp(0.0, 1.0);
                    let eased = 1.0 - (1.0 - t).powi(3);
                    let target_x = anim.to.0 + (anim.to.2 - anim.from.2) / 2;
                    let target_y = anim.to.1 + (anim.to.3 - anim.from.3) / 2;
                    let cur_x =
                        anim.from.0 + ((target_x - anim.from.0) as f64 * eased).round() as i32;
                    let cur_y =
                        anim.from.1 + ((target_y - anim.from.1) as f64 * eased).round() as i32;
                    let rect_now = (cur_x, cur_y, anim.from.2, anim.from.3);
                    if rt.active_snap_dock_rect != Some(rect_now) {
                        rt.active_snap_dock_rect = Some(rect_now);
                        need_apply = true;
                    }
                    if t >= 1.0 {
                        rt.state.preferred_mode = "taskbar".to_string();
                        rt.state.auto_fallback = false;
                        rt.state.hover_active = false;
                        rt.state.snap_docking = false;
                        rt.state.drag_snap_stage = "none".to_string();
                        rt.last_anchored_slot = anim.target_probe.slot_rect;
                        rt.cached_probe = Some(anim.target_probe);
                        rt.last_probe_at = Instant::now();
                        rt.last_taskbar_al = Some(anim.target_probe.is_centered_pref);
                        rt.last_taskbar_edge = Some(anim.target_probe.edge);
                        rt.last_tb_rect_fast = Some(anim.target_probe.taskbar_rect);
                        rt.last_lyric_rect = None;
                        rt.last_toolbar_rect = None;
                        rt.snap_dock_anim = None;
                        rt.active_snap_dock_rect = None;
                        Self::recompute_mode_and_layout(&mut rt, Some(&anim.target_probe));
                        Self::recompute_visibility(&mut rt);
                        #[cfg(target_os = "windows")]
                        {
                            rt.state.backdrop_tone = win32_impl::detect_backdrop_tone_for_mode(
                                &rt.state.effective_mode,
                            )
                            .to_string();
                        }
                        need_apply = true;
                        completed_snap_dock = true;
                        false
                    } else {
                        true
                    }
                }
            } else {
                false
            }
        };

        if completed_snap_dock {
            self.persist_lyric_preferences();
        }
        if need_apply {
            self.request_ui_apply(app);
        }
        still_animating
    }

    pub(super) fn step_slide_animation(&self, app: &AppHandle) -> bool {
        let mut need_apply = false;
        let still_animating = {
            let mut rt = self.inner.lock();
            if let Some(anim) = rt.slide_anim {
                if rt.is_dragging || rt.state.slot_transitioning || !rt.state.effective_visible {
                    rt.slide_anim = None;
                    rt.active_slide_rect = None;
                    false
                } else {
                    let t = (anim.started_at.elapsed().as_secs_f64() * 1000.0 / anim.duration_ms)
                        .clamp(0.0, 1.0);
                    let eased = 1.0 - (1.0 - t).powi(3);
                    let cur_x =
                        anim.from.0 + ((anim.to.0 - anim.from.0) as f64 * eased).round() as i32;
                    let cur_y =
                        anim.from.1 + ((anim.to.1 - anim.from.1) as f64 * eased).round() as i32;
                    let rect_now = (cur_x, cur_y, anim.to.2, anim.to.3);
                    if rt.active_slide_rect != Some(rect_now) {
                        rt.active_slide_rect = Some(rect_now);
                        need_apply = true;
                    }
                    if t >= 1.0 {
                        rt.slide_anim = None;
                        rt.active_slide_rect = None;
                        need_apply = true;
                        false
                    } else {
                        true
                    }
                }
            } else {
                false
            }
        };

        if need_apply {
            self.request_ui_apply(app);
        }
        still_animating
    }
}
