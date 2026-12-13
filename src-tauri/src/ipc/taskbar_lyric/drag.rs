use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

use super::layout::*;
use super::state::*;
#[cfg(target_os = "windows")]
use super::win32 as win32_impl;

impl LyricWindowManager {
    // 拖拽纯位移主线程通道：跳过布局查询与 Z 序重排，仅更新已缓存 HWND 坐标
    pub(super) fn request_drag_move_apply(&self, app: &AppHandle) {
        if self.drag_move_only_queued.swap(true, Ordering::AcqRel) {
            return;
        }
        let mgr = self.clone();
        if let Err(err) = app.run_on_main_thread(move || {
            mgr.drag_move_only_queued.store(false, Ordering::Release);
            let (hwnd, rect_opt, tb_move_opt) = {
                let mut rt = mgr.inner.lock();
                if !rt.is_dragging || !rt.state.effective_visible {
                    return;
                }
                let Some(rect) = rt.drag_current_rect else {
                    return;
                };
                if rt.last_lyric_rect == Some(rect) || rt.lyric_hwnd == 0 {
                    return;
                }
                let tb_move = if rt.toolbar_hwnd != 0
                    && rt
                        .toolbar_hide_deadline
                        .map(|d| Instant::now() < d)
                        .unwrap_or(false)
                {
                    if let (Some(prev_lr), Some(prev_tb)) = (rt.last_lyric_rect, rt.last_toolbar_rect)
                    {
                        let dx = rect.0 - prev_lr.0;
                        let dy = rect.1 - prev_lr.1;
                        if dx != 0 || dy != 0 {
                            let next_tb = (prev_tb.0 + dx, prev_tb.1 + dy, prev_tb.2, prev_tb.3);
                            rt.last_toolbar_rect = Some(next_tb);
                            Some((rt.toolbar_hwnd, next_tb.0, next_tb.1))
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                } else {
                    None
                };
                rt.last_lyric_rect = Some(rect);
                (rt.lyric_hwnd, Some(rect), tb_move)
            };
            #[cfg(target_os = "windows")]
            if let Some((x, y, _w, _h)) = rect_opt {
                win32_impl::move_hwnd_no_zorder(hwnd, x, y);
                if let Some((tb_hwnd, tx, ty)) = tb_move_opt {
                    win32_impl::move_hwnd_no_zorder(tb_hwnd, tx, ty);
                }
            }
            #[cfg(not(target_os = "windows"))]
            let _ = (hwnd, rect_opt, tb_move_opt);
        }) {
            self.drag_move_only_queued.store(false, Ordering::Release);
            tracing::warn!("投递拖拽快速位移任务失败: {err}");
        }
    }

    // 在独立后台线程异步刷新任务栏槽位，避免 UIA 遍历阻塞 4ms 拖拽步进
    pub(super) fn spawn_async_drag_probe(&self) {
        if self.drag_probe_inflight.swap(true, Ordering::AcqRel) {
            return;
        }
        let inner = self.inner.clone();
        let inflight = self.drag_probe_inflight.clone();
        let wake_pair = self.wake_pair.clone();
        if std::thread::Builder::new()
            .name("lyric-drag-probe".to_string())
            .spawn(move || {
                #[cfg(target_os = "windows")]
                let _com_guard = win32_impl::ComApartmentGuard::init();
                let _ = Self::probe_cached_or_fresh(&inner, true);
                inflight.store(false, Ordering::Release);
                let (lock, cvar) = &*wake_pair;
                let mut signaled = lock.lock();
                *signaled = true;
                cvar.notify_all();
            })
            .is_err()
        {
            self.drag_probe_inflight.store(false, Ordering::Release);
        }
    }

    /// 从任务栏模式拖拽拉出至桌面模式，以物理光标坐标为中心启动非阻塞拖拽追踪并开启离栏防回吸护栏。
    pub fn pull_out_to_desktop(
        &self,
        app: &AppHandle,
        cursor_screen_x: f64,
        cursor_screen_y: f64,
    ) -> Result<LyricWindowState, String> {
        if app.get_webview_window("desktop-lyric").is_none() {
            return Err("未找到 desktop-lyric 窗口实例".to_string());
        }

        self.spawn_async_drag_probe();

        #[cfg(target_os = "windows")]
        let cursor_opt = win32_impl::get_cursor_pos();
        #[cfg(not(target_os = "windows"))]
        let cursor_opt: Option<(i32, i32)> = None;

        #[cfg(target_os = "windows")]
        let mouse_down = win32_impl::is_left_mouse_down();
        #[cfg(not(target_os = "windows"))]
        let mouse_down = true;

        let next_state;
        {
            let mut rt = self.inner.lock();
            let scale = rt.state.scale_factor.max(1.0);
            let (desk_w, desk_h) = effective_desktop_stage_dp(rt.state.desktop_display_scale);
            let win_w_phys = (desk_w * scale).round() as i32;
            let stage_h_phys = (desk_h * scale).round() as i32;

            let (cursor_phys_x, cursor_phys_y) = cursor_opt.unwrap_or_else(|| {
                (
                    (cursor_screen_x * scale).round() as i32,
                    (cursor_screen_y * scale).round() as i32,
                )
            });
            let off_x = win_w_phys / 2;
            let off_y = stage_h_phys / 2;
            let target_x = cursor_phys_x - off_x;
            let target_y = cursor_phys_y - off_y;
            let rect = (target_x, target_y, win_w_phys, stage_h_phys);

            rt.state.preferred_mode = "desktop".to_string();
            rt.state.effective_mode = "desktop".to_string();
            rt.state.auto_fallback = false;
            rt.state.hover_active = false;
            rt.state.slot_width_logical = desk_w;
            rt.state.slot_height_logical = desk_h;
            rt.state.toolbar_side = "top".to_string();
            rt.state.toolbar_above = true;
            rt.state.slot_transitioning = false;
            rt.state.mode_switching = false;
            rt.mode_switch_pending = None;
            rt.state.is_dragging = true;
            rt.state.drag_snap_stage = "none".to_string();
            rt.state.snap_docking = false;
            rt.transition_started_at = None;
            rt.slide_anim = None;
            rt.active_slide_rect = None;
            rt.snap_dock_anim = None;
            rt.active_snap_dock_rect = None;
            rt.desktop_pos = Some((target_x, target_y));
            rt.is_dragging = true;
            rt.drag_cursor_offset = Some((off_x, off_y));
            rt.drag_current_rect = Some(rect);
            rt.drag_start_cursor = Some((cursor_phys_x, cursor_phys_y));
            rt.drag_has_moved = true;
            rt.drag_pulled_from_taskbar = true;
            rt.drag_unlocked_resnap = false;
            rt.drag_last_probe_at = Instant::now();
            rt.hover_enter_at = None;
            rt.hover_leave_at = None;
            rt.toolbar_hide_deadline = None;
            rt.cursor_in_toolbar_unlock_zone = false;
            rt.native_drag_press_at = None;
            Self::recompute_visibility(&mut rt);
            next_state = rt.state.clone();
        }

        self.persist_lyric_preferences();
        self.emit_state_if_needed(app);
        self.request_ui_apply(app);
        self.wake_monitor();

        if !mouse_down {
            return self.finish_drag(app, false);
        }

        Ok(next_state)
    }

    /// 启动桌面歌词非阻塞拖拽追踪，可选传入前端实测歌词盒逻辑尺寸（dp）用于磁吸边界计算。
    pub fn start_drag(
        &self,
        app: &AppHandle,
        drag_box_width_dp: Option<f64>,
        drag_box_height_dp: Option<f64>,
    ) -> Result<(), String> {
        if app.get_webview_window("desktop-lyric").is_none() {
            return Err("未找到 desktop-lyric 窗口实例".to_string());
        }

        self.spawn_async_drag_probe();

        #[cfg(target_os = "windows")]
        let cursor_opt = win32_impl::get_cursor_pos();
        #[cfg(not(target_os = "windows"))]
        let cursor_opt: Option<(i32, i32)> = None;

        #[cfg(target_os = "windows")]
        let mouse_down = win32_impl::is_left_mouse_down();
        #[cfg(not(target_os = "windows"))]
        let mouse_down = true;

        let lyric_hwnd = self.inner.lock().lyric_hwnd;
        #[cfg(target_os = "windows")]
        let win_rect_opt = win32_impl::get_window_rect_raw(lyric_hwnd);
        #[cfg(not(target_os = "windows"))]
        let win_rect_opt: Option<PhysicalRect> = None;

        {
            let mut rt = self.inner.lock();
            if rt.state.locked {
                return Ok(());
            }

            let (desk_w, desk_h) = effective_desktop_stage_dp(rt.state.desktop_display_scale);
            if let (Some(bw), Some(bh)) = (drag_box_width_dp, drag_box_height_dp) {
                rt.drag_box_size_dp = (bw.clamp(140.0, desk_w), bh.clamp(40.0, desk_h));
            }

            if rt.is_dragging {
                return Ok(());
            }

            let cur_rect = win_rect_opt
                .map(|rc| (rc.left, rc.top, rc.width(), rc.height()))
                .or(rt.last_lyric_rect)
                .unwrap_or_else(|| {
                    let scale = rt.state.scale_factor.max(1.0);
                    let w = (desk_w * scale).round() as i32;
                    let h = (desk_h * scale).round() as i32;
                    let (dx, dy) = rt.desktop_pos.unwrap_or((320, 720));
                    (dx, dy, w, h)
                });

            let offset = cursor_opt
                .map(|(cx, cy)| (cx - cur_rect.0, cy - cur_rect.1))
                .unwrap_or((cur_rect.2 / 2, cur_rect.3 / 2));

            let now = Instant::now();
            let keep_existing_exit = rt
                .toolbar_hide_deadline
                .map(|d| now < d)
                .unwrap_or(false);
            if rt.state.hover_active {
                rt.toolbar_hide_deadline =
                    Some(now + Duration::from_millis(TOOLBAR_HIDE_GRACE_MS));
            } else if !keep_existing_exit {
                rt.toolbar_hide_deadline = None;
            }

            rt.is_dragging = true;
            rt.state.is_dragging = true;
            rt.state.drag_snap_stage = "none".to_string();
            rt.state.snap_docking = false;
            rt.state.hover_active = false;
            rt.state.slot_transitioning = false;
            rt.state.mode_switching = false;
            rt.mode_switch_pending = None;
            rt.transition_started_at = None;
            rt.slide_anim = None;
            rt.active_slide_rect = None;
            rt.snap_dock_anim = None;
            rt.active_snap_dock_rect = None;
            rt.drag_cursor_offset = Some(offset);
            rt.drag_current_rect = Some(cur_rect);
            rt.drag_start_cursor = cursor_opt;
            rt.drag_has_moved = false;
            rt.drag_pulled_from_taskbar = false;
            rt.drag_unlocked_resnap = true;
            rt.drag_last_probe_at = now;
            rt.hover_enter_at = None;
            rt.hover_leave_at = None;
            rt.cursor_in_toolbar_unlock_zone = false;
            rt.native_drag_press_at = None;
        }

        self.emit_state_if_needed(app);
        self.request_ui_apply(app);
        self.wake_monitor();

        if !mouse_down {
            let _ = self.finish_drag(app, false);
        }

        Ok(())
    }

    /// 结束当前拖拽并结算位置：满足磁吸 `Ready` 条件时启动 140ms 收拢入槽动画，否则按落点显示器真实 DPI 结算尺寸、边界与热区。
    pub fn finish_drag(
        &self,
        app: &AppHandle,
        require_mouse_up: bool,
    ) -> Result<LyricWindowState, String> {
        #[cfg(target_os = "windows")]
        if require_mouse_up && win32_impl::is_left_mouse_down() {
            return Ok(self.snapshot());
        }
        #[cfg(not(target_os = "windows"))]
        let _ = require_mouse_up;

        let (was_dragging, lyric_hwnd, drag_offset, cached_drag_rect, unlocked_resnap) = {
            let rt = self.inner.lock();
            if !rt.is_dragging {
                return Ok(rt.state.clone());
            }
            (
                rt.is_dragging,
                rt.lyric_hwnd,
                rt.drag_cursor_offset,
                rt.drag_current_rect,
                rt.drag_unlocked_resnap,
            )
        };
        let _ = was_dragging;

        #[cfg(target_os = "windows")]
        let cursor_opt = win32_impl::get_cursor_pos();
        #[cfg(not(target_os = "windows"))]
        let cursor_opt: Option<(i32, i32)> = None;

        #[cfg(target_os = "windows")]
        let raw_hwnd_rect = win32_impl::get_window_rect_raw(lyric_hwnd);
        #[cfg(not(target_os = "windows"))]
        let raw_hwnd_rect: Option<PhysicalRect> = None;

        let probe = Self::probe_cached_or_fresh(&self.inner, false);
        let next_state;
        let mut persisted_pos: Option<(i32, i32)> = None;

        {
            let mut rt = self.inner.lock();
            if !rt.is_dragging {
                return Ok(rt.state.clone());
            }

            let scale = rt.state.scale_factor.max(1.0);
            let final_tuple = match (cursor_opt, drag_offset, cached_drag_rect) {
                (Some((cx, cy)), Some((ox, oy)), Some((_, _, w, h))) => {
                    Some((cx - ox, cy - oy, w, h))
                }
                _ => cached_drag_rect
                    .or_else(|| raw_hwnd_rect.map(|r| (r.left, r.top, r.width(), r.height()))),
            };

            let mut snap_ready_target: Option<(TaskbarSlotProbe, (i32, i32, i32, i32))> = None;
            if rt.drag_has_moved {
                if let (Some(ft), Some(p)) = (final_tuple, probe) {
                    let win_rc = PhysicalRect {
                        left: ft.0,
                        top: ft.1,
                        right: ft.0 + ft.2,
                        bottom: ft.1 + ft.3,
                    };
                    let cursor_ref = cursor_opt.unwrap_or((ft.0 + ft.2 / 2, ft.1 + ft.3 / 2));
                    let raw_stage = evaluate_drag_snap_stage(
                        win_rc,
                        cursor_ref,
                        &p,
                        scale,
                        rt.drag_box_size_dp,
                    );
                    let is_unlocked = unlocked_resnap || raw_stage == DragSnapStage::None;
                    if is_unlocked && raw_stage == DragSnapStage::Ready {
                        if let Some(slot) = p.slot_rect {
                            snap_ready_target =
                                Some((p, (slot.left, slot.top, slot.width(), slot.height())));
                        }
                    }
                }
            }

            rt.is_dragging = false;
            rt.state.is_dragging = false;
            rt.state.drag_snap_stage = "none".to_string();
            rt.drag_cursor_offset = None;
            rt.drag_current_rect = None;
            rt.drag_start_cursor = None;
            rt.drag_has_moved = false;
            rt.drag_pulled_from_taskbar = false;
            rt.drag_unlocked_resnap = true;
            rt.native_drag_press_at = None;

            if let (Some(from_rect), Some((target_probe, slot_tuple))) =
                (final_tuple, snap_ready_target)
            {
                rt.state.snap_docking = true;
                rt.state.hover_active = false;
                rt.toolbar_hide_deadline = None;
                rt.state.taskbar_edge = target_probe.edge.as_str().to_string();
                rt.snap_dock_anim = Some(SnapDockAnimState {
                    from: from_rect,
                    to: slot_tuple,
                    started_at: Instant::now(),
                    duration_ms: SNAP_DOCK_DURATION_MS,
                    target_probe,
                });
                rt.active_snap_dock_rect = Some(from_rect);
                rt.desktop_pos = Some((from_rect.0, from_rect.1));
            } else {
                rt.state.snap_docking = false;
                rt.snap_dock_anim = None;
                rt.active_snap_dock_rect = None;
                if let Some(ft) = final_tuple {
                    // 按落点所在目标显示器的真实 DPI 与自适应倍率计算目标物理尺寸，消除跨异构 DPI 屏松手二次跳位与热区脱靶
                    #[cfg(target_os = "windows")]
                    let (target_scale, target_disp_scale) = {
                        let center_probe = (ft.0 + ft.2 / 2, ft.1 + ft.3 / 2, 1, 1);
                        win32_impl::query_monitor_metrics_for_rect(center_probe)
                            .map(|m| (m.dpi_scale, m.desktop_display_scale))
                            .unwrap_or((scale, rt.state.desktop_display_scale))
                    };
                    #[cfg(not(target_os = "windows"))]
                    let (target_scale, target_disp_scale) =
                        (scale, rt.state.desktop_display_scale);

                    let (desk_w, desk_h) = effective_desktop_stage_dp(target_disp_scale);
                    let target_w = (desk_w * target_scale).round() as i32;
                    let target_h = (desk_h * target_scale).round() as i32;
                    let centered_x = ft.0 + (ft.2 - target_w) / 2;
                    let centered_y = ft.1 + (ft.3 - target_h) / 2;

                    #[cfg(target_os = "windows")]
                    let (clamped_x, clamped_y) = win32_impl::clamp_rect_to_nearest_monitor(
                        (centered_x, centered_y, target_w, target_h),
                        target_scale,
                    );
                    #[cfg(not(target_os = "windows"))]
                    let (clamped_x, clamped_y) = (centered_x, centered_y);

                    rt.state.scale_factor = target_scale;
                    rt.state.desktop_display_scale = target_disp_scale;
                    rt.state.slot_width_logical = desk_w;
                    rt.state.slot_height_logical = desk_h;
                    rt.desktop_pos = Some((clamped_x, clamped_y));
                    persisted_pos = Some((clamped_x, clamped_y));

                    if !rt.state.locked {
                        if let Some((cx, cy)) = cursor_opt {
                            let final_win_rc = PhysicalRect {
                                left: clamped_x,
                                top: clamped_y,
                                right: clamped_x + target_w,
                                bottom: clamped_y + target_h,
                            };
                            let hot_rc = compute_hover_trigger_rect(
                                final_win_rc,
                                "desktop",
                                &rt.state.taskbar_edge,
                                target_scale,
                                target_disp_scale,
                            );
                            if hot_rc.contains(cx, cy) {
                                rt.state.hover_active = true;
                                rt.hover_enter_at = None;
                                rt.hover_leave_at = None;
                                rt.toolbar_hide_deadline = None;
                            }
                        }
                    }
                }
                rt.force_slow_check = true;
            }

            Self::recompute_mode_and_layout(&mut rt, probe.as_ref());
            Self::recompute_visibility(&mut rt);
            next_state = rt.state.clone();
        }

        if let Some(pos) = persisted_pos {
            self.persist_desktop_pos(Some(pos));
        }
        self.emit_state_if_needed(app);
        self.force_win32_resync.store(true, Ordering::Release);
        self.request_ui_apply(app);
        self.wake_monitor();
        Ok(next_state)
    }
}
