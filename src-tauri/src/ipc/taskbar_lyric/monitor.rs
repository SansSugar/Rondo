use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

use super::state::*;
#[cfg(target_os = "windows")]
use super::win32 as win32_impl;

impl LyricWindowManager {
    /// 启动后台事件唤醒与轮询监护线程（幂等）。
    /// 后台线程不直接调用 `WebviewWindow`/`MenuItem` 方法，所有 UI 变更通过主线程队列异步应用。
    pub fn start_monitor(&self, app: AppHandle) {
        if self.monitor_started.swap(true, Ordering::SeqCst) {
            return;
        }
        self.monitor_stop.store(false, Ordering::Release);
        self.request_ui_apply(&app);

        let mgr = self.clone();
        match std::thread::Builder::new()
            .name("lyric-window-monitor".to_string())
            .spawn(move || {
                #[cfg(target_os = "windows")]
                let _com_guard = win32_impl::ComApartmentGuard::init();
                #[cfg(target_os = "windows")]
                let mut high_res_timer: Option<win32_impl::HighResTimerGuard> = None;

                // 启动恢复为开启态时副窗尚未懒创建，在后台首拍触发 sync_now 异步拉起副窗以免阻塞主窗首屏
                if mgr.inner.lock().state.visible
                    && app.get_webview_window("desktop-lyric").is_none()
                {
                    if let Err(err) = mgr.sync_now(&app) {
                        tracing::warn!("启动恢复歌词副窗失败: {err}");
                    }
                }

                let mut slow_tick_counter: u32 = 0;
                while !mgr.monitor_stop.load(Ordering::Acquire) {
                    let env_triggered = mgr.env_dirty.swap(false, Ordering::AcqRel);
                    // WinEvent/WM_SETTINGCHANGE 立即触发零延迟检查；无事件稳态期将兜底注册表/RPC 与跨进程 UIA 探测拉长至 ~275ms / ~1.8s
                    let run_fast_env = env_triggered || slow_tick_counter % 5 == 0;
                    let run_slow_env = env_triggered || slow_tick_counter % 32 == 0;
                    let sleep_opt = mgr.tick_monitor(&app, run_fast_env, run_slow_env);
                    slow_tick_counter = slow_tick_counter.wrapping_add(1);

                    if mgr.monitor_stop.load(Ordering::Acquire) {
                        break;
                    }

                    #[cfg(target_os = "windows")]
                    {
                        let want_high_res = sleep_opt.map(|ms| ms <= 16).unwrap_or(false);
                        if want_high_res && high_res_timer.is_none() {
                            high_res_timer = Some(win32_impl::HighResTimerGuard::begin_1ms());
                        } else if !want_high_res && high_res_timer.is_some() {
                            high_res_timer = None;
                        }
                    }

                    let (lock, cvar) = &*mgr.wake_pair;
                    let mut signaled = lock.lock();
                    if !*signaled && !mgr.monitor_stop.load(Ordering::Acquire) {
                        if let Some(sleep_ms) = sleep_opt {
                            cvar.wait_for(&mut signaled, Duration::from_millis(sleep_ms));
                        } else {
                            cvar.wait(&mut signaled);
                        }
                    }
                    *signaled = false;
                }
            }) {
            Ok(handle) => {
                *self.monitor_handle.lock() = Some(handle);
            }
            Err(err) => {
                self.monitor_started.store(false, Ordering::Release);
                tracing::error!("启动歌词监控线程失败: {err}");
            }
        }
    }

    /// 退出前优雅停止监控线程，并在主线程注销 WinEventHook 及解除歌词与工具栏双窗口的跨进程任务栏 owner 绑定。
    pub fn shutdown(&self, app: &AppHandle) {
        self.monitor_stop.store(true, Ordering::Release);
        self.wake_monitor();
        if let Some(handle) = self.monitor_handle.lock().take() {
            let _ = handle.join();
        }
        self.monitor_started.store(false, Ordering::Release);

        #[cfg(target_os = "windows")]
        {
            let (hooks, lyric_hwnd, had_lyric_owner, toolbar_hwnd, had_toolbar_owner) = {
                let mut rt = self.inner.lock();
                rt.win_hook_installed = false;
                rt.hooked_explorer_pid = 0;
                let hooks = std::mem::take(&mut rt.win_event_hooks);
                let l_hwnd = rt.lyric_hwnd;
                let had_l = rt.last_lyric_owner_hwnd != 0;
                rt.last_lyric_owner_hwnd = 0;
                let t_hwnd = rt.toolbar_hwnd;
                let had_t = rt.last_toolbar_owner_hwnd != 0;
                rt.last_toolbar_owner_hwnd = 0;
                (hooks, l_hwnd, had_l, t_hwnd, had_t)
            };

            let do_cleanup = move || {
                win32_impl::unhook_zorder_event_hooks(&hooks);
                if had_lyric_owner && lyric_hwnd != 0 {
                    win32_impl::clear_window_owner_by_raw_hwnd(lyric_hwnd);
                }
                if had_toolbar_owner && toolbar_hwnd != 0 {
                    win32_impl::clear_window_owner_by_raw_hwnd(toolbar_hwnd);
                }
            };

            // UnhookWinEvent 与跨进程 owner 清理须在安装线程（Tauri 主线程）执行
            if std::thread::current().id() == self.main_thread_id {
                do_cleanup();
            } else {
                let (tx, rx) = std::sync::mpsc::channel::<()>();
                if app
                    .run_on_main_thread(move || {
                        do_cleanup();
                        let _ = tx.send(());
                    })
                    .is_ok()
                {
                    let _ = rx.recv_timeout(Duration::from_millis(500));
                }
            }
        }
        #[cfg(not(target_os = "windows"))]
        let _ = app;
    }

    // 后台监护单步执行（不阻塞 UI 线程），返回下一周期建议休眠毫秒数；None 表示进入无超时深度休眠
    fn tick_monitor(
        &self,
        app: &AppHandle,
        run_fast_env_checks: bool,
        run_slow_checks: bool,
    ) -> Option<u64> {
        let (visible_flag, is_exiting_visibility) = {
            let rt = self.inner.lock();
            (rt.state.visible, rt.visibility_exit_deadline.is_some())
        };
        if !visible_flag && !is_exiting_visibility {
            #[cfg(target_os = "windows")]
            {
                let was_dragging = self.inner.lock().is_dragging;
                if was_dragging && !win32_impl::is_left_mouse_down() {
                    let _ = self.finish_drag(app, false);
                }
            }
            if self.inner.lock().is_dragging {
                return Some(55);
            }
            return None;
        }

        if is_exiting_visibility {
            self.check_fullscreen_fast(app);
            let now = Instant::now();
            let (exit_finished, toolbar_exit_finished, still_exiting) = {
                let mut rt = self.inner.lock();
                let tb_expired = rt
                    .toolbar_hide_deadline
                    .map(|d| now >= d)
                    .unwrap_or(false);
                if tb_expired {
                    rt.toolbar_hide_deadline = None;
                }
                if let Some(deadline) = rt.visibility_exit_deadline {
                    if now >= deadline {
                        rt.visibility_exit_deadline = None;
                        rt.toolbar_hide_deadline = None;
                        Self::recompute_visibility(&mut rt);
                        if !rt.state.effective_visible {
                            rt.last_lyric_rect = None;
                            rt.last_toolbar_rect = None;
                        }
                        (true, tb_expired, false)
                    } else {
                        (false, tb_expired, true)
                    }
                } else {
                    (false, tb_expired, false)
                }
            };
            if exit_finished {
                self.request_ui_apply(app);
                return Some(55);
            }
            if toolbar_exit_finished {
                self.request_ui_apply(app);
            }
            if still_exiting {
                return Some(16);
            }
        }

        if self.step_active_drag(app) {
            return Some(4);
        }

        if self.step_snap_dock_animation(app) {
            return Some(16);
        }

        let mode_switch_target = {
            let rt = self.inner.lock();
            if let Some((ref target, deadline)) = rt.mode_switch_pending {
                if Instant::now() >= deadline {
                    Some(target.clone())
                } else {
                    None
                }
            } else {
                None
            }
        };
        if let Some(target_mode) = mode_switch_target {
            let probe = if target_mode == "taskbar" {
                Self::probe_cached_or_fresh(&self.inner, true)
            } else {
                self.inner.lock().cached_probe
            };
            {
                let mut rt = self.inner.lock();
                rt.mode_switch_pending = None;
                rt.state.mode_switching = false;
                rt.state.preferred_mode = target_mode.clone();
                if target_mode == "taskbar" {
                    rt.state.auto_fallback = false;
                    rt.last_anchored_slot = None;
                }
                rt.toolbar_hide_deadline = None;
                Self::invalidate_win32_caches(&mut rt);
                self.force_win32_resync.store(true, Ordering::Release);
                rt.slide_anim = None;
                rt.active_slide_rect = None;
                rt.force_slow_check = true;
                Self::recompute_mode_and_layout(&mut rt, probe.as_ref());
                Self::recompute_visibility(&mut rt);
                #[cfg(target_os = "windows")]
                {
                    rt.state.backdrop_tone = win32_impl::detect_backdrop_tone_for_mode(
                        &rt.state.effective_mode,
                    )
                    .to_string();
                }
            }
            self.request_ui_apply(app);
            return Some(16);
        }

        let already_in_transition = self.inner.lock().transition_started_at.is_some();
        if run_fast_env_checks || already_in_transition {
            self.check_fullscreen_fast(app);
        }
        let in_transition = if run_fast_env_checks || already_in_transition {
            self.check_taskbar_transition_fast(app)
        } else {
            false
        };
        let animating_slide = self.step_slide_animation(app);

        let (deadline_expired, has_pending_timers) = {
            let mut rt = self.inner.lock();
            let now = Instant::now();
            let hide_expired = rt
                .toolbar_hide_deadline
                .map(|d| now >= d)
                .unwrap_or(false);
            if hide_expired {
                rt.toolbar_hide_deadline = None;
            }
            let pending = rt.toolbar_hide_deadline.is_some()
                || rt.mode_switch_pending.is_some()
                || rt.native_drag_press_at.is_some();
            (hide_expired, pending)
        };
        if deadline_expired {
            self.request_ui_apply(app);
        }

        let force_slow = {
            let mut rt = self.inner.lock();
            if rt.force_slow_check {
                rt.force_slow_check = false;
                true
            } else {
                false
            }
        };

        if !in_transition && (run_slow_checks || force_slow) {
            self.run_slow_environment_checks(app);
        }

        // 主动 Z-Order 监护：任务栏模式防任务栏压盖，桌面置顶模式防切窗/恢复窗口抢占置顶序
        #[cfg(target_os = "windows")]
        {
            let fg = win32_impl::get_foreground_hwnd_raw();
            let (
                active_guard,
                is_taskbar_mode,
                lyric_hwnd,
                toolbar_hwnd,
                hover_active,
                fg_changed,
                throttled_ok,
            ) = {
                let mut rt = self.inner.lock();
                let fg_changed = fg != rt.last_fg_hwnd;
                if fg_changed {
                    rt.last_fg_hwnd = fg;
                }
                let is_tb = rt.state.effective_mode == "taskbar";
                let active_guard = rt.state.effective_visible
                    && !rt.state.visibility_exiting
                    && (is_tb || rt.state.always_on_top)
                    && !rt.is_dragging
                    && !rt.state.snap_docking
                    && !rt.state.slot_transitioning
                    && rt.lyric_hwnd != 0;
                let throttled_ok = rt.last_topmost_reassert_at.elapsed()
                    >= Duration::from_millis(TOPMOST_REASSERT_THROTTLE_MS);
                (
                    active_guard,
                    is_tb,
                    rt.lyric_hwnd,
                    rt.toolbar_hwnd,
                    rt.state.hover_active,
                    fg_changed,
                    throttled_ok,
                )
            };

            if active_guard
                && !win32_impl::is_system_overlay_foreground(fg)
                && (!is_taskbar_mode || !win32_impl::is_taskbar_popup_menu_active())
            {
                let check_topmost_fg = run_slow_checks && fg_changed;
                let obscured = win32_impl::is_window_obscured_in_zorder(
                    lyric_hwnd,
                    toolbar_hwnd,
                    is_taskbar_mode,
                    check_topmost_fg,
                ) || (hover_active
                    && toolbar_hwnd != 0
                    && win32_impl::is_window_obscured_in_zorder(
                        toolbar_hwnd,
                        lyric_hwnd,
                        is_taskbar_mode,
                        check_topmost_fg,
                    ));
                if obscured && (fg_changed || throttled_ok) {
                    self.inner.lock().last_topmost_reassert_at = Instant::now();
                    self.request_topmost_reassert(app);
                }
            }

            if run_slow_checks {
                let (should_be_vis, l_hwnd) = {
                    let rt = self.inner.lock();
                    (
                        rt.state.effective_visible
                            && !rt.state.visibility_exiting
                            && !rt.state.slot_transitioning
                            && !rt.is_dragging
                            && !rt.state.snap_docking,
                        rt.lyric_hwnd,
                    )
                };
                if should_be_vis
                    && l_hwnd != 0
                    && (!win32_impl::is_window_visible_by_raw_hwnd(l_hwnd)
                        || win32_impl::is_window_cloaked_by_raw_hwnd(l_hwnd))
                {
                    tracing::debug!("检测到歌词窗口处于异常隐藏或 cloaked 状态，触发强制重同步");
                    self.force_win32_resync.store(true, Ordering::Release);
                    self.request_ui_apply(app);
                }
            }
        }

        let near = self.update_hover_state(app);
        if animating_slide || in_transition || has_pending_timers {
            Some(16)
        } else if near {
            Some(35)
        } else {
            Some(55)
        }
    }
}
