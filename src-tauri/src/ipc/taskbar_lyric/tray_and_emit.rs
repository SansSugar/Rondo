use std::sync::atomic::Ordering;
use std::time::Instant;

#[cfg(not(target_os = "windows"))]
use tauri::{PhysicalPosition, PhysicalSize};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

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
            tracing::warn!("投递歌词窗口主线程同步任务失败: {err}");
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

    /// 结合持久化坐标与可用显示器几何计算目标显示器的 DPI 缩放与桌面自适应倍率。
    pub(super) fn resolve_target_monitor_scales(&self, lyric_win: &WebviewWindow) -> (f64, f64) {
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

        if let Some(mon) = chosen_mon {
            let sc = mon.scale_factor().max(1.0);
            let sz = mon.size();
            (sc, compute_desktop_display_scale(sz.width, sz.height, sc))
        } else {
            (win_scale, 1.0)
        }
    }

    pub(super) fn sync_win_event_hooks_on_main_thread(
        &self,
        app: &AppHandle,
        want_hooks: bool,
        win_hook_installed: bool,
        hooked_explorer_pid: u32,
    ) {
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
        let _ = (app, want_hooks, win_hook_installed, hooked_explorer_pid);
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn sync_toolbar_window_on_main_thread(
        tb_win: &WebviewWindow,
        state_snapshot: &LyricWindowState,
        is_dragging: bool,
        keep_tb_for_exit: bool,
        cursor_in_unlock_zone: bool,
        lyric_hwnd_cached: isize,
        target_toolbar_rect: Option<(i32, i32, i32, i32)>,
        snap_preview_slot: Option<(i32, i32, i32, i32)>,
        force_resync: bool,
        suppress_for_taskbar_popup: bool,
        prev_toolbar_rect: Option<(i32, i32, i32, i32)>,
        prev_toolbar_vis: Option<bool>,
        prev_toolbar_ignore_cursor: Option<bool>,
        prev_toolbar_topmost: Option<bool>,
        prev_toolbar_owner: isize,
    ) -> (
        Option<(i32, i32, i32, i32)>,
        Option<bool>,
        Option<bool>,
        Option<bool>,
        isize,
        bool,
    ) {
        let mut next_toolbar_rect = prev_toolbar_rect;
        let mut next_toolbar_vis = prev_toolbar_vis;
        let mut next_toolbar_ignore_cursor = prev_toolbar_ignore_cursor;
        let mut next_toolbar_topmost = prev_toolbar_topmost;
        let mut next_toolbar_owner = prev_toolbar_owner;
        let is_snap_preview = snap_preview_slot.is_some();
        let mut preview_zorder_touched = false;

        let want_tb_visible = state_snapshot.effective_visible
            && !state_snapshot.slot_transitioning
            && (is_snap_preview
                || (keep_tb_for_exit && !state_snapshot.snap_docking)
                || (state_snapshot.hover_active
                    && !is_dragging
                    && !state_snapshot.snap_docking
                    && !state_snapshot.mode_switching
                    && !state_snapshot.visibility_exiting));

        // 退场动画窗口期内避免对可见工具栏窗口翻转 WS_EX_LAYERED，防止 DWM 重建合成树吞掉消失动画；
        // 待退场结束窗口 SW_HIDE 后再统一恢复穿透样式
        let hold_clickable_during_exit = want_tb_visible
            && keep_tb_for_exit
            && !state_snapshot.hover_active
            && !is_snap_preview
            && !is_dragging
            && !state_snapshot.snap_docking
            && prev_toolbar_ignore_cursor == Some(false);

        let want_tb_ignore = if !want_tb_visible || is_snap_preview || is_dragging {
            true
        } else if hold_clickable_during_exit {
            false
        } else if !state_snapshot.hover_active
            || state_snapshot.mode_switching
            || state_snapshot.visibility_exiting
        {
            true
        } else if state_snapshot.locked {
            !cursor_in_unlock_zone
        } else {
            false
        };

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
            if force_resync || prev_toolbar_ignore_cursor != Some(want_tb_ignore) {
                #[cfg(target_os = "windows")]
                win32_impl::set_ignore_cursor_events_raw(tb_win, want_tb_ignore);
                #[cfg(not(target_os = "windows"))]
                {
                    let _ = tb_win.set_ignore_cursor_events(want_tb_ignore);
                }
                next_toolbar_ignore_cursor = Some(want_tb_ignore);
            }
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
            if force_resync || prev_toolbar_ignore_cursor != Some(want_tb_ignore) {
                #[cfg(target_os = "windows")]
                win32_impl::set_ignore_cursor_events_raw(tb_win, want_tb_ignore);
                #[cfg(not(target_os = "windows"))]
                {
                    let _ = tb_win.set_ignore_cursor_events(want_tb_ignore);
                }
                next_toolbar_ignore_cursor = Some(want_tb_ignore);
            }
            // 拖拽吸附预览期间不绑定跨进程 Shell_TrayWnd（防止隐式 AttachThreadInput 干扰主窗任务栏最小化），
            // 仅在常规悬停控制栏模式下绑定同线程的歌词窗口作为 Owner 以维持叠放顺序
            #[cfg(target_os = "windows")]
            let desired_tb_owner = if is_snap_preview {
                0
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
            let tb_owner_changed = force_resync
                || desired_tb_owner != prev_toolbar_owner
                || desired_tb_owner != actual_tb_owner;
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

        (
            next_toolbar_rect,
            next_toolbar_vis,
            next_toolbar_ignore_cursor,
            next_toolbar_topmost,
            next_toolbar_owner,
            preview_zorder_touched,
        )
    }
}
