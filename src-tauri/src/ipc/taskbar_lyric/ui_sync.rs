use std::sync::atomic::Ordering;
use std::time::Instant;

use tauri::{AppHandle, Emitter, Manager};
#[cfg(not(target_os = "windows"))]
use tauri::{PhysicalPosition, PhysicalSize};

use crate::locale::{BackendLocaleTexts, LocaleTextsState};
use super::layout::{compute_desktop_display_scale, effective_desktop_stage_dp};
use super::state::*;
#[cfg(target_os = "windows")]
use super::win32 as win32_impl;

impl LyricWindowManager {
    // 非阻塞投递 UI 同步任务到主线程，合并高频连续触发
    pub(super) fn request_ui_apply(&self, app: &AppHandle) {
        if self.ui_apply_queued.swap(true, Ordering::AcqRel) {
            return;
        }
        let mgr = self.clone();
        let app_clone = app.clone();
        if let Err(err) = app.run_on_main_thread(move || {
            mgr.run_main_thread_ui_sync(&app_clone);
        }) {
            self.ui_apply_queued.store(false, Ordering::Release);
            eprintln!("投递歌词窗口主线程同步任务失败: {}", err);
        }
    }

    pub(super) fn request_topmost_reassert(&self, app: &AppHandle) {
        if self.topmost_reassert_queued.swap(true, Ordering::AcqRel) {
            return;
        }
        let mgr = self.clone();
        let app_clone = app.clone();
        if app
            .run_on_main_thread(move || {
                mgr.topmost_reassert_queued.store(false, Ordering::Release);
                let (vis, tb_mode, always_on_top, dragging, hover, keep_exit) = {
                    let rt = mgr.inner.lock();
                    (
                        rt.state.effective_visible,
                        rt.state.effective_mode == "taskbar",
                        rt.state.always_on_top,
                        rt.is_dragging,
                        rt.state.hover_active,
                        rt.toolbar_hide_deadline
                            .map(|d| Instant::now() < d)
                            .unwrap_or(false),
                    )
                };
                if !vis || dragging || (!tb_mode && !always_on_top) {
                    return;
                }
                #[cfg(target_os = "windows")]
                {
                    if win32_impl::is_taskbar_popup_menu_active() {
                        return;
                    }
                    if let Some(lyric_win) = app_clone.get_webview_window("desktop-lyric") {
                        win32_impl::reassert_topmost(&lyric_win);
                    }
                    if hover || keep_exit {
                        if let Some(tb_win) = app_clone.get_webview_window("lyric-toolbar") {
                            win32_impl::reassert_topmost(&tb_win);
                        }
                    }
                }
            })
            .is_err()
        {
            self.topmost_reassert_queued.store(false, Ordering::Release);
        }
    }

    pub(super) fn apply_tray_labels_on_main_thread(&self, state: &LyricWindowState) {
        let texts = self
            .locale_state
            .lock()
            .as_ref()
            .map(LocaleTextsState::snapshot)
            .unwrap_or_else(BackendLocaleTexts::default);
        let tray = texts.tray;

        let next_labels = [
            if state.visible {
                tray.hide_lyric
            } else {
                tray.show_lyric
            },
            if state.locked {
                tray.unlock_lyric
            } else {
                tray.lock_lyric
            },
            tray.previous,
            tray.play_pause,
            tray.next,
            tray.exit,
        ];
        {
            let mut rt = self.inner.lock();
            if rt.last_tray_labels.as_ref() == Some(&next_labels) {
                return;
            }
            rt.last_tray_labels = Some(next_labels.clone());
        }

        // 仅在无 inner 锁时克隆并更新 MenuItem，避免跨锁等待
        let handles_opt = self.tray_handles.lock().clone();
        if let Some(handles) = handles_opt {
            let _ = handles.toggle_lyric.set_text(&next_labels[0]);
            let _ = handles.toggle_lock.set_text(&next_labels[1]);
            let _ = handles.prev_track.set_text(&next_labels[2]);
            let _ = handles.play_pause.set_text(&next_labels[3]);
            let _ = handles.next_track.set_text(&next_labels[4]);
            let _ = handles.exit.set_text(&next_labels[5]);
        }
    }

    pub(super) fn emit_state_if_needed(&self, app: &AppHandle) {
        let next_opt = {
            let mut rt = self.inner.lock();
            if rt.state != rt.last_emitted_state {
                let next = rt.state.clone();
                rt.last_emitted_state = next.clone();
                Some(next)
            } else {
                None
            }
        };
        if let Some(next) = next_opt {
            let _ = app.emit("lyric://window-state", &next);
        }
    }

    // 前置条件：必须在 Tauri 主线程执行，且调用方未持有任何 Mutex 锁
    fn run_main_thread_ui_sync(&self, app: &AppHandle) {
        // 先复位队列标记，确保执行期间产生的新状态变更必定触发下一次投递
        self.ui_apply_queued.store(false, Ordering::Release);

        let Some(lyric_win) = app.get_webview_window("desktop-lyric") else {
            let snap = self.inner.lock().state.clone();
            self.apply_tray_labels_on_main_thread(&snap);
            return;
        };
        let toolbar_win = app.get_webview_window("lyric-toolbar");

        #[cfg(target_os = "windows")]
        let win_scale = lyric_win.scale_factor().unwrap_or(1.0).max(1.0);
        #[cfg(not(target_os = "windows"))]
        let win_scale = 1.0;

        let chosen_mon = {
            let (pos_opt, last_rect_opt, desk_scale, scale_factor) = {
                let rt = self.inner.lock();
                (
                    rt.desktop_pos,
                    rt.last_lyric_rect,
                    rt.state.desktop_display_scale,
                    rt.state.scale_factor.max(1.0),
                )
            };
            if let (Some((dx, dy)), Ok(mons)) = (pos_opt, lyric_win.available_monitors()) {
                let (win_w, win_h) = match last_rect_opt {
                    Some((_, _, pw, ph)) if pw > 0 && ph > 0 => (pw, ph),
                    _ => {
                        let (dw, dh) = effective_desktop_stage_dp(desk_scale);
                        (
                            (dw * scale_factor).round() as i32,
                            (dh * scale_factor).round() as i32,
                        )
                    }
                };
                let probe_x = dx + win_w / 2;
                let probe_y = dy + win_h / 2;
                mons.into_iter().find(|m| {
                    let mp = m.position();
                    let ms = m.size();
                    probe_x >= mp.x
                        && probe_x < mp.x + ms.width as i32
                        && probe_y >= mp.y
                        && probe_y < mp.y + ms.height as i32
                })
            } else {
                None
            }
        }
        .or_else(|| lyric_win.current_monitor().ok().flatten())
        .or_else(|| lyric_win.primary_monitor().ok().flatten());

        let (mon_scale, mon_display_scale) = if let Some(mon) = chosen_mon {
            let sc = mon.scale_factor().max(1.0);
            let sz = mon.size();
            (sc, compute_desktop_display_scale(sz.width, sz.height, sc))
        } else {
            (win_scale, 1.0)
        };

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
                            Some((_, _, pw, ph)) if (pw != new_w || ph != new_h) && pw > 0 && ph > 0 => {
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

        #[cfg(target_os = "windows")]
        if !want_hooks && win_hook_installed {
            let old_hooks = {
                let mut rt = self.inner.lock();
                rt.win_hook_installed = false;
                rt.hooked_explorer_pid = 0;
                std::mem::take(&mut rt.win_event_hooks)
            };
            win32_impl::unhook_zorder_event_hooks(&old_hooks);
        } else if want_hooks {
            let cur_explorer_pid = win32_impl::find_taskbar_process_id();
            let need_reinstall = !win_hook_installed
                || (cur_explorer_pid != 0 && cur_explorer_pid != hooked_explorer_pid);
            if need_reinstall {
                if win_hook_installed {
                    let old_hooks = {
                        let mut rt = self.inner.lock();
                        rt.win_hook_installed = false;
                        rt.hooked_explorer_pid = 0;
                        std::mem::take(&mut rt.win_event_hooks)
                    };
                    win32_impl::unhook_zorder_event_hooks(&old_hooks);
                }
                let (hooks, installed_pid) = win32_impl::install_zorder_event_hook(self, app);
                if !hooks.is_empty() {
                    let mut rt = self.inner.lock();
                    rt.win_hook_installed = true;
                    rt.win_event_hooks = hooks;
                    rt.hooked_explorer_pid = installed_pid;
                }
            }
        }
        #[cfg(not(target_os = "windows"))]
        let _ = (want_hooks, win_hook_installed, hooked_explorer_pid);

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
            active_toolbar_side,
        ) = {
            let mut rt = self.inner.lock();
            let probe = rt.cached_probe;
            if rt.desktop_pos.is_none() {
                if let Some(work) = work_area {
                    let scale = rt.state.scale_factor.max(1.0);
                    let (desk_w, desk_h) = effective_desktop_stage_dp(rt.state.desktop_display_scale);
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
            let side = tb_calc.map(|(_, s)| s).unwrap_or(ToolbarSide::Top);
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
                side,
            )
        };

        let _ = active_toolbar_side;
        self.apply_tray_labels_on_main_thread(&state_snapshot);
        let force_resync = self.force_win32_resync.swap(false, Ordering::AcqRel);

        // 先更新独立控制栏/停泊预览窗口 lyric-toolbar，再更新 desktop-lyric，确保拖拽期间歌词始终位于预览槽之上
        let mut next_toolbar_rect = prev_toolbar_rect;
        let mut next_toolbar_vis = prev_toolbar_vis;
        let mut next_toolbar_ignore_cursor = prev_toolbar_ignore_cursor;
        let mut next_toolbar_topmost = prev_toolbar_topmost;
        let mut next_toolbar_owner = prev_toolbar_owner;
        let is_snap_preview = snap_preview_slot.is_some();
        let mut preview_zorder_touched = false;
        #[cfg(target_os = "windows")]
        let taskbar_popup_open = win32_impl::is_taskbar_popup_menu_active();
        #[cfg(not(target_os = "windows"))]
        let taskbar_popup_open = false;
        let suppress_for_taskbar_popup =
            taskbar_popup_open && (state_snapshot.effective_mode == "taskbar" || is_snap_preview);

        if let Some(ref tb_win) = toolbar_win {
            let want_tb_visible = state_snapshot.effective_visible
                && !state_snapshot.slot_transitioning
                && (is_snap_preview
                    || (keep_tb_for_exit && !state_snapshot.snap_docking)
                    || (state_snapshot.hover_active
                        && !is_dragging
                        && !state_snapshot.snap_docking
                        && !state_snapshot.mode_switching
                        && !state_snapshot.visibility_exiting));

            let want_tb_ignore = if !want_tb_visible
                || is_snap_preview
                || !state_snapshot.hover_active
                || is_dragging
                || state_snapshot.mode_switching
                || state_snapshot.visibility_exiting
            {
                true
            } else if state_snapshot.locked {
                !cursor_in_unlock_zone
            } else {
                false
            };

            if force_resync || want_tb_visible || prev_toolbar_ignore_cursor != Some(want_tb_ignore) {
                #[cfg(target_os = "windows")]
                win32_impl::set_ignore_cursor_events_raw(tb_win, want_tb_ignore);
                #[cfg(not(target_os = "windows"))]
                if force_resync || prev_toolbar_ignore_cursor != Some(want_tb_ignore) {
                    let _ = tb_win.set_ignore_cursor_events(want_tb_ignore);
                }
                next_toolbar_ignore_cursor = Some(want_tb_ignore);
            }

            if !want_tb_visible {
                #[cfg(target_os = "windows")]
                {
                    let actual_tb_owner = win32_impl::get_window_owner_raw(tb_win);
                    if prev_toolbar_owner != 0 || actual_tb_owner != 0 {
                        win32_impl::set_window_owner_raw(tb_win, 0);
                    }
                    next_toolbar_owner = 0;
                }
                #[cfg(target_os = "windows")]
                let tb_is_vis = win32_impl::is_window_visible_raw(tb_win);
                #[cfg(not(target_os = "windows"))]
                let tb_is_vis = tb_win.is_visible().unwrap_or(false);
                if prev_toolbar_vis != Some(false) || tb_is_vis {
                    #[cfg(target_os = "windows")]
                    win32_impl::hide_window_raw(tb_win);
                    #[cfg(not(target_os = "windows"))]
                    let _ = tb_win.hide();
                }
                next_toolbar_vis = Some(false);
                // 隐藏态提前同步常规控制栏尺寸/锚位，下次悬停显示时零跳变
                if !is_dragging && !state_snapshot.snap_docking {
                    if let Some(rect) = target_toolbar_rect {
                        #[cfg(target_os = "windows")]
                        let actual_tb_rect = win32_impl::get_window_rect_raw(
                            tb_win.hwnd().ok().map(|h| h.0 as isize).unwrap_or(0),
                        );
                        #[cfg(not(target_os = "windows"))]
                        let actual_tb_rect: Option<PhysicalRect> = None;
                        let actual_tb_tuple =
                            actual_tb_rect.map(|r| (r.left, r.top, r.width(), r.height()));
                        if force_resync
                            || prev_toolbar_rect != Some(rect)
                            || actual_tb_tuple != Some(rect)
                        {
                            #[cfg(target_os = "windows")]
                            let applied = win32_impl::apply_window_rect_atomic(
                                tb_win,
                                prev_toolbar_rect,
                                rect,
                                false,
                            );
                            #[cfg(not(target_os = "windows"))]
                            let applied = {
                                let (x, y, w, h) = rect;
                                let _ = tb_win.set_size(PhysicalSize::new(w as u32, h as u32));
                                let _ = tb_win.set_position(PhysicalPosition::new(x, y));
                                true
                            };
                            if applied {
                                next_toolbar_rect = Some(rect);
                            }
                        }
                    }
                }
            } else {
                #[cfg(target_os = "windows")]
                let desired_tb_owner = if is_snap_preview {
                    win32_impl::find_taskbar_hwnd_raw()
                } else if lyric_hwnd_cached != 0 {
                    lyric_hwnd_cached
                } else {
                    0
                };
                #[cfg(not(target_os = "windows"))]
                let desired_tb_owner = 0;

                #[cfg(target_os = "windows")]
                let actual_tb_owner = win32_impl::get_window_owner_raw(tb_win);
                #[cfg(target_os = "windows")]
                let tb_owner_changed =
                    force_resync || desired_tb_owner != prev_toolbar_owner || desired_tb_owner != actual_tb_owner;
                #[cfg(target_os = "windows")]
                if tb_owner_changed {
                    win32_impl::set_window_owner_raw(tb_win, desired_tb_owner);
                    next_toolbar_owner = desired_tb_owner;
                }

                let desired_tb_rect = snap_preview_slot.or(target_toolbar_rect);
                if let Some(rect) = desired_tb_rect {
                    #[cfg(target_os = "windows")]
                    let actual_tb_rect = win32_impl::get_window_rect_raw(
                        tb_win.hwnd().ok().map(|h| h.0 as isize).unwrap_or(0),
                    );
                    #[cfg(not(target_os = "windows"))]
                    let actual_tb_rect: Option<PhysicalRect> = None;
                    let actual_tb_tuple =
                        actual_tb_rect.map(|r| (r.left, r.top, r.width(), r.height()));
                    if force_resync
                        || prev_toolbar_rect != Some(rect)
                        || actual_tb_tuple != Some(rect)
                    {
                        #[cfg(target_os = "windows")]
                        let applied = win32_impl::apply_window_rect_atomic(
                            tb_win,
                            prev_toolbar_rect,
                            rect,
                            !suppress_for_taskbar_popup,
                        );
                        #[cfg(not(target_os = "windows"))]
                        let applied = {
                            let (x, y, w, h) = rect;
                            let _ = tb_win.set_size(PhysicalSize::new(w as u32, h as u32));
                            let _ = tb_win.set_position(PhysicalPosition::new(x, y));
                            true
                        };
                        if applied {
                            next_toolbar_rect = Some(rect);
                            if is_snap_preview {
                                preview_zorder_touched = true;
                            }
                        }
                    }
                }
                #[cfg(target_os = "windows")]
                let tb_has_topmost = win32_impl::has_topmost_style_by_webview(tb_win);
                #[cfg(not(target_os = "windows"))]
                let tb_has_topmost = true;
                if (force_resync || prev_toolbar_topmost != Some(true) || !tb_has_topmost)
                    && !suppress_for_taskbar_popup
                {
                    #[cfg(target_os = "windows")]
                    win32_impl::set_always_on_top_raw(tb_win, true);
                    #[cfg(not(target_os = "windows"))]
                    let _ = tb_win.set_always_on_top(true);
                    next_toolbar_topmost = Some(true);
                    if is_snap_preview {
                        preview_zorder_touched = true;
                    }
                }
                #[cfg(target_os = "windows")]
                if tb_owner_changed && !suppress_for_taskbar_popup {
                    win32_impl::reassert_topmost(tb_win);
                    if is_snap_preview {
                        preview_zorder_touched = true;
                    }
                }
                #[cfg(target_os = "windows")]
                let tb_is_vis = win32_impl::is_window_visible_raw(tb_win)
                    && !win32_impl::is_window_cloaked_by_webview(tb_win);
                #[cfg(not(target_os = "windows"))]
                let tb_is_vis = tb_win.is_visible().unwrap_or(false);
                if force_resync || prev_toolbar_vis != Some(true) || !tb_is_vis {
                    #[cfg(target_os = "windows")]
                    {
                        win32_impl::show_window_noactivate(tb_win);
                        if !suppress_for_taskbar_popup {
                            win32_impl::reassert_topmost(tb_win);
                        }
                    }
                    #[cfg(not(target_os = "windows"))]
                    {
                        let _ = tb_win.show();
                    }
                    next_toolbar_vis = Some(true);
                    if is_snap_preview {
                        preview_zorder_touched = true;
                    }
                }
            }
        }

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
            let desired_lyric_owner =
                if state_snapshot.effective_mode == "taskbar" && !is_dragging && !state_snapshot.snap_docking {
                    win32_impl::find_taskbar_hwnd_raw()
                } else {
                    0
                };
            #[cfg(not(target_os = "windows"))]
            let desired_lyric_owner = 0;

            #[cfg(target_os = "windows")]
            let actual_lyric_owner = win32_impl::get_window_owner_raw(&lyric_win);
            #[cfg(target_os = "windows")]
            let owner_changed =
                force_resync || desired_lyric_owner != prev_lyric_owner || desired_lyric_owner != actual_lyric_owner;
            #[cfg(target_os = "windows")]
            if owner_changed {
                // 跨进程变更 GWLP_HWNDPARENT 前先隐藏，避免 DWM 残留任务栏属主 Z 序导致桌面模式不可见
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

            // 点击穿透仅随 locked <-> unlocked 状态改变切换一次，严禁在鼠标移动期间切换；退场期强制穿透防误触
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
