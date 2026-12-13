use std::sync::atomic::Ordering;
use std::time::Instant;

use tauri::{AppHandle, Manager};
#[cfg(not(target_os = "windows"))]
use tauri::{PhysicalPosition, PhysicalSize};

use super::layout::effective_desktop_stage_dp;
use super::state::*;
#[cfg(target_os = "windows")]
use super::win32 as win32_impl;

impl LyricWindowManager {
    // 前置条件：必须在 Tauri 主线程执行，且调用方未持有任何 Mutex 锁
    pub(super) fn run_main_thread_ui_sync(&self, app: &AppHandle) {
        // 先复位队列标记，确保执行期间产生的新状态变更必定触发下一次投递
        self.ui_apply_queued.store(false, Ordering::Release);

        let Some(lyric_win) = app.get_webview_window("desktop-lyric") else {
            let snap = self.inner.lock().state.clone();
            self.apply_tray_labels_on_main_thread(&snap);
            return;
        };
        let toolbar_win = app.get_webview_window("lyric-toolbar");

        let (mon_scale, mon_display_scale) = self.resolve_target_monitor_scales(&lyric_win);

        // 收集初始化标记后立即释放锁，避免持锁期间调用 Win32 API
        let mut reclamped_desktop_pos: Option<(i32, i32)> = None;
        let (
            need_init_lyric_style,
            need_init_toolbar_style,
            want_hooks,
            win_hook_installed,
            hooked_explorer_pid,
        ) = {
            let mut rt = self.inner.lock();
            rt.state.desktop_display_scale = mon_display_scale;
            if rt.state.effective_mode == "desktop" {
                let (desk_w, desk_h) = effective_desktop_stage_dp(mon_display_scale);
                let new_w = (desk_w * mon_scale).round() as i32;
                let new_h = (desk_h * mon_scale).round() as i32;
                if !rt.is_dragging && !rt.state.snap_docking {
                    if let Some((dx, dy)) = rt.desktop_pos {
                        let (next_x, next_y) = match rt.last_lyric_rect {
                            Some((_, _, pw, ph))
                                if (pw != new_w || ph != new_h) && pw > 0 && ph > 0 =>
                            {
                                (dx + (pw - new_w) / 2, dy + (ph - new_h) / 2)
                            }
                            _ => (dx, dy),
                        };
                        #[cfg(target_os = "windows")]
                        let clamped = win32_impl::clamp_rect_to_nearest_monitor(
                            (next_x, next_y, new_w, new_h),
                            mon_scale,
                        );
                        #[cfg(not(target_os = "windows"))]
                        let clamped = (next_x, next_y);
                        if clamped != (dx, dy) {
                            rt.desktop_pos = Some(clamped);
                            reclamped_desktop_pos = Some(clamped);
                        }
                    }
                }
                rt.state.scale_factor = mon_scale;
                rt.state.slot_width_logical = desk_w;
                rt.state.slot_height_logical = desk_h;
            }
            (
                !rt.lyric_style_initialized,
                !rt.toolbar_style_initialized,
                rt.state.visible || rt.visibility_exit_deadline.is_some(),
                rt.win_hook_installed,
                rt.hooked_explorer_pid,
            )
        };

        if let Some(pos) = reclamped_desktop_pos {
            self.persist_desktop_pos(Some(pos));
        }

        self.sync_win_event_hooks_on_main_thread(
            app,
            want_hooks,
            win_hook_installed,
            hooked_explorer_pid,
        );

        #[cfg(target_os = "windows")]
        if need_init_lyric_style {
            let hwnd = win32_impl::init_tool_noactivate_style_once(&lyric_win);
            if hwnd != 0 {
                let mut rt = self.inner.lock();
                rt.lyric_hwnd = hwnd;
                rt.lyric_style_initialized = true;
            }
        }
        #[cfg(target_os = "windows")]
        if need_init_toolbar_style {
            if let Some(ref tb_win) = toolbar_win {
                let hwnd = win32_impl::init_tool_noactivate_style_once(tb_win);
                if hwnd != 0 {
                    let mut rt = self.inner.lock();
                    rt.toolbar_hwnd = hwnd;
                    rt.toolbar_style_initialized = true;
                }
            }
        }

        #[cfg(target_os = "windows")]
        let work_area = win32_impl::get_primary_work_area();
        #[cfg(not(target_os = "windows"))]
        let work_area: Option<PhysicalRect> = None;

        // 持短锁集中计算本帧目标状态后立即释放，避免持锁执行 Win32 窗口操作
        let (
            state_snapshot,
            is_dragging,
            keep_tb_for_exit,
            cursor_in_unlock_zone,
            lyric_hwnd_cached,
            prev_lyric_owner,
            prev_toolbar_owner,
            target_lyric_rect,
            prev_lyric_rect,
            prev_lyric_vis,
            prev_ignore_cursor,
            prev_lyric_topmost,
            target_toolbar_rect,
            snap_preview_slot,
            prev_toolbar_rect,
            prev_toolbar_vis,
            prev_toolbar_ignore_cursor,
            prev_toolbar_topmost,
        ) = {
            let mut rt = self.inner.lock();
            let probe = rt.cached_probe;
            if rt.desktop_pos.is_none() {
                if let Some(work) = work_area {
                    let scale = rt.state.scale_factor.max(1.0);
                    let (desk_w, desk_h) =
                        effective_desktop_stage_dp(rt.state.desktop_display_scale);
                    let w = (desk_w * scale).round() as i32;
                    let h = (desk_h * scale).round() as i32;
                    let x = work.left + (work.width() - w) / 2;
                    let margin = (16.0 * scale).round() as i32;
                    let y = (work.bottom - h - margin).max(work.top + 8);
                    rt.desktop_pos = Some((x, y));
                }
            }

            let lyric_rect = if rt.state.slot_transitioning {
                None
            } else if rt.is_dragging {
                rt.drag_current_rect
                    .or_else(|| Self::compute_target_lyric_rect(&rt, probe.as_ref()))
            } else if rt.state.snap_docking {
                rt.active_snap_dock_rect
                    .or_else(|| Self::compute_target_lyric_rect(&rt, probe.as_ref()))
            } else {
                rt.active_slide_rect
                    .or_else(|| Self::compute_target_lyric_rect(&rt, probe.as_ref()))
            };

            let now = Instant::now();
            let keep_for_exit = rt
                .toolbar_hide_deadline
                .map(|d| now < d)
                .unwrap_or(false);

            let snap_preview_slot = if rt.state.snap_docking {
                rt.snap_dock_anim.map(|a| a.to).or_else(|| {
                    probe
                        .and_then(|p| p.slot_rect)
                        .map(|s| (s.left, s.top, s.width(), s.height()))
                })
            } else if rt.is_dragging
                && rt.drag_has_moved
                && !keep_for_exit
                && rt.state.drag_snap_stage != "none"
            {
                probe
                    .and_then(|p| p.slot_rect)
                    .map(|s| (s.left, s.top, s.width(), s.height()))
            } else {
                None
            };
            let tb_edge = if rt.state.effective_mode == "taskbar" {
                probe.map(|p| p.edge)
            } else {
                None
            };
            let tb_calc = lyric_rect.map(|lr| {
                #[cfg(target_os = "windows")]
                let active_work = win32_impl::get_work_area_for_rect(lr).or(work_area);
                #[cfg(not(target_os = "windows"))]
                let active_work = work_area;
                Self::compute_target_toolbar_rect(
                    lr,
                    rt.state.scale_factor.max(1.0),
                    rt.state.desktop_display_scale,
                    active_work,
                    tb_edge,
                )
            });
            if !rt.is_dragging && !rt.state.snap_docking {
                if let Some((_, s)) = tb_calc {
                    rt.state.toolbar_above = s == ToolbarSide::Top;
                    rt.state.toolbar_side = s.as_str().to_string();
                }
            }
            let tb_rect = tb_calc.map(|(r, _)| r);

            (
                rt.state.clone(),
                rt.is_dragging,
                keep_for_exit,
                rt.cursor_in_toolbar_unlock_zone,
                rt.lyric_hwnd,
                rt.last_lyric_owner_hwnd,
                rt.last_toolbar_owner_hwnd,
                lyric_rect,
                rt.last_lyric_rect,
                rt.last_lyric_visible,
                rt.last_ignore_cursor,
                rt.last_lyric_topmost,
                tb_rect,
                snap_preview_slot,
                rt.last_toolbar_rect,
                rt.last_toolbar_visible,
                rt.last_toolbar_ignore_cursor,
                rt.last_toolbar_topmost,
            )
        };

        self.apply_tray_labels_on_main_thread(&state_snapshot);
        let force_resync = self.force_win32_resync.swap(false, Ordering::AcqRel);

        let is_snap_preview = snap_preview_slot.is_some();
        #[cfg(target_os = "windows")]
        let taskbar_popup_open = win32_impl::is_taskbar_popup_menu_active();
        #[cfg(not(target_os = "windows"))]
        let taskbar_popup_open = false;
        let suppress_for_taskbar_popup =
            taskbar_popup_open && (state_snapshot.effective_mode == "taskbar" || is_snap_preview);

        let (
            next_toolbar_rect,
            next_toolbar_vis,
            next_toolbar_ignore_cursor,
            next_toolbar_topmost,
            next_toolbar_owner,
            preview_zorder_touched,
        ) = if let Some(ref tb_win) = toolbar_win {
            Self::sync_toolbar_window_on_main_thread(
                tb_win,
                &state_snapshot,
                is_dragging,
                keep_tb_for_exit,
                cursor_in_unlock_zone,
                lyric_hwnd_cached,
                target_toolbar_rect,
                snap_preview_slot,
                force_resync,
                suppress_for_taskbar_popup,
                prev_toolbar_rect,
                prev_toolbar_vis,
                prev_toolbar_ignore_cursor,
                prev_toolbar_topmost,
                prev_toolbar_owner,
            )
        } else {
            (
                prev_toolbar_rect,
                prev_toolbar_vis,
                prev_toolbar_ignore_cursor,
                prev_toolbar_topmost,
                prev_toolbar_owner,
                false,
            )
        };

        let mut next_lyric_rect = prev_lyric_rect;
        let mut next_lyric_vis = prev_lyric_vis;
        let mut next_ignore_cursor = prev_ignore_cursor;
        let mut next_lyric_topmost = prev_lyric_topmost;
        let mut next_lyric_owner = prev_lyric_owner;

        if !state_snapshot.effective_visible {
            #[cfg(target_os = "windows")]
            {
                let actual_lyric_owner = win32_impl::get_window_owner_raw(&lyric_win);
                if prev_lyric_owner != 0 || actual_lyric_owner != 0 {
                    win32_impl::set_window_owner_raw(&lyric_win, 0);
                }
                next_lyric_owner = 0;
            }
            #[cfg(target_os = "windows")]
            let is_vis = win32_impl::is_window_visible_raw(&lyric_win);
            #[cfg(not(target_os = "windows"))]
            let is_vis = lyric_win.is_visible().unwrap_or(false);
            if prev_lyric_vis != Some(false) || is_vis {
                #[cfg(target_os = "windows")]
                win32_impl::hide_window_raw(&lyric_win);
                #[cfg(not(target_os = "windows"))]
                let _ = lyric_win.hide();
            }
            next_lyric_vis = Some(false);
        } else {
            #[cfg(target_os = "windows")]
            let desired_lyric_owner = if state_snapshot.effective_mode == "taskbar"
                && !is_dragging
                && !state_snapshot.snap_docking
            {
                win32_impl::find_taskbar_hwnd_raw()
            } else {
                0
            };
            #[cfg(not(target_os = "windows"))]
            let desired_lyric_owner = 0;

            #[cfg(target_os = "windows")]
            let actual_lyric_owner = win32_impl::get_window_owner_raw(&lyric_win);
            #[cfg(target_os = "windows")]
            let owner_changed = force_resync
                || desired_lyric_owner != prev_lyric_owner
                || desired_lyric_owner != actual_lyric_owner;
            #[cfg(target_os = "windows")]
            if owner_changed {
                if actual_lyric_owner != desired_lyric_owner
                    && win32_impl::is_window_visible_raw(&lyric_win)
                {
                    win32_impl::hide_window_raw(&lyric_win);
                }
                win32_impl::set_window_owner_raw(&lyric_win, desired_lyric_owner);
                next_lyric_owner = desired_lyric_owner;
            }

            let insert_lyric_topmost = !suppress_for_taskbar_popup
                && (state_snapshot.effective_mode == "taskbar"
                    || is_dragging
                    || state_snapshot.snap_docking
                    || state_snapshot.always_on_top);
            let mut lyric_zorder_updated = false;

            if !state_snapshot.slot_transitioning {
                if let Some(rect) = target_lyric_rect {
                    #[cfg(target_os = "windows")]
                    let actual_lyric_rect = win32_impl::get_window_rect_raw(lyric_hwnd_cached);
                    #[cfg(not(target_os = "windows"))]
                    let actual_lyric_rect: Option<PhysicalRect> = None;
                    let actual_lyric_tuple =
                        actual_lyric_rect.map(|r| (r.left, r.top, r.width(), r.height()));
                    if force_resync
                        || prev_lyric_rect != Some(rect)
                        || actual_lyric_tuple != Some(rect)
                    {
                        #[cfg(target_os = "windows")]
                        let applied = win32_impl::apply_window_rect_atomic(
                            &lyric_win,
                            prev_lyric_rect,
                            rect,
                            insert_lyric_topmost,
                        );
                        #[cfg(not(target_os = "windows"))]
                        let applied = {
                            let (x, y, w, h) = rect;
                            let _ = lyric_win.set_size(PhysicalSize::new(w as u32, h as u32));
                            let _ = lyric_win.set_position(PhysicalPosition::new(x, y));
                            true
                        };
                        if applied {
                            next_lyric_rect = Some(rect);
                            if insert_lyric_topmost {
                                lyric_zorder_updated = true;
                            }
                        }
                    }
                }
            }

            let want_ignore = state_snapshot.visibility_exiting
                || (state_snapshot.locked && !is_dragging && !state_snapshot.snap_docking);
            if force_resync || prev_ignore_cursor != Some(want_ignore) {
                #[cfg(target_os = "windows")]
                win32_impl::set_ignore_cursor_events_raw(&lyric_win, want_ignore);
                #[cfg(not(target_os = "windows"))]
                if force_resync || prev_ignore_cursor != Some(want_ignore) {
                    let _ = lyric_win.set_ignore_cursor_events(want_ignore);
                }
                next_ignore_cursor = Some(want_ignore);
            }

            let want_topmost = state_snapshot.effective_mode == "taskbar"
                || is_dragging
                || state_snapshot.snap_docking
                || state_snapshot.always_on_top;
            #[cfg(target_os = "windows")]
            let actual_lyric_topmost = win32_impl::has_topmost_style_by_webview(&lyric_win);
            #[cfg(not(target_os = "windows"))]
            let actual_lyric_topmost = want_topmost;
            if (force_resync
                || prev_lyric_topmost != Some(want_topmost)
                || actual_lyric_topmost != want_topmost)
                && !(want_topmost && suppress_for_taskbar_popup)
            {
                #[cfg(target_os = "windows")]
                win32_impl::set_always_on_top_raw(&lyric_win, want_topmost);
                #[cfg(not(target_os = "windows"))]
                let _ = lyric_win.set_always_on_top(want_topmost);
                next_lyric_topmost = Some(want_topmost);
                if want_topmost {
                    lyric_zorder_updated = true;
                }
            }
            #[cfg(target_os = "windows")]
            if (owner_changed || force_resync || (preview_zorder_touched && !lyric_zorder_updated))
                && want_topmost
                && !suppress_for_taskbar_popup
            {
                win32_impl::reassert_topmost(&lyric_win);
                lyric_zorder_updated = true;
            }

            #[cfg(target_os = "windows")]
            let currently_visible = win32_impl::is_window_visible_raw(&lyric_win)
                && !win32_impl::is_window_cloaked_by_webview(&lyric_win);
            #[cfg(not(target_os = "windows"))]
            let currently_visible = lyric_win.is_visible().unwrap_or(false);
            if force_resync || prev_lyric_vis != Some(true) || !currently_visible {
                #[cfg(target_os = "windows")]
                {
                    win32_impl::show_window_noactivate(&lyric_win);
                    if want_topmost && !suppress_for_taskbar_popup {
                        win32_impl::reassert_topmost(&lyric_win);
                        lyric_zorder_updated = true;
                    }
                }
                #[cfg(not(target_os = "windows"))]
                {
                    let _ = lyric_win.show();
                }
                next_lyric_vis = Some(true);
                if let Some(st) = app.try_state::<crate::ipc::AppAudioState>() {
                    st.stream_mgr.wake();
                }
            }

            #[cfg(target_os = "windows")]
            if (lyric_zorder_updated || force_resync)
                && !is_snap_preview
                && !suppress_for_taskbar_popup
                && next_toolbar_vis == Some(true)
            {
                if let Some(ref tb_win) = toolbar_win {
                    win32_impl::reassert_topmost(tb_win);
                }
            }
            let _ = lyric_zorder_updated;
        }

        // 回写实际应用的缓存状态，再向前端广播状态（保证过渡结束时 HWND 已落位后再执行前端淡入）
        {
            let mut rt = self.inner.lock();
            rt.last_lyric_rect = next_lyric_rect;
            rt.last_lyric_visible = next_lyric_vis;
            rt.last_ignore_cursor = next_ignore_cursor;
            rt.last_lyric_topmost = next_lyric_topmost;
            rt.last_lyric_owner_hwnd = next_lyric_owner;
            rt.last_toolbar_rect = next_toolbar_rect;
            rt.last_toolbar_visible = next_toolbar_vis;
            rt.last_toolbar_ignore_cursor = next_toolbar_ignore_cursor;
            rt.last_toolbar_topmost = next_toolbar_topmost;
            rt.last_toolbar_owner_hwnd = next_toolbar_owner;
        }
        self.emit_state_if_needed(app);
    }
}
