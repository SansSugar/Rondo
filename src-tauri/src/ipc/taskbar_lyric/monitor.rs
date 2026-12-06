use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use tauri::AppHandle;

use super::layout::*;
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

                let mut slow_tick_counter: u32 = 0;
                while !mgr.monitor_stop.load(Ordering::Acquire) {
                    let env_triggered = mgr.env_dirty.swap(false, Ordering::AcqRel);
                    let sleep_opt =
                        mgr.tick_monitor(&app, env_triggered || slow_tick_counter % 8 == 0);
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
                            // 歌词窗口完全隐藏且无待完成退场动画/拖拽时，无限期休眠直到 wake_monitor 唤醒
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

    /// 退出前优雅停止监控线程、注销 WinEventHook 并解除跨进程任务栏 owner 绑定。
    pub fn shutdown(&self, _app: &AppHandle) {
        self.monitor_stop.store(true, Ordering::Release);
        self.wake_monitor();
        if let Some(handle) = self.monitor_handle.lock().take() {
            let _ = handle.join();
        }
        self.monitor_started.store(false, Ordering::Release);

        #[cfg(target_os = "windows")]
        {
            let (hooks, lyric_hwnd, had_owner) = {
                let mut rt = self.inner.lock();
                rt.win_hook_installed = false;
                rt.hooked_explorer_pid = 0;
                let hooks = std::mem::take(&mut rt.win_event_hooks);
                let l_hwnd = rt.lyric_hwnd;
                let had = rt.last_lyric_owner_hwnd != 0;
                rt.last_lyric_owner_hwnd = 0;
                (hooks, l_hwnd, had)
            };
            win32_impl::unhook_zorder_event_hooks(&hooks);
            if had_owner && lyric_hwnd != 0 {
                win32_impl::clear_window_owner_by_raw_hwnd(lyric_hwnd);
            }
        }
    }

    fn check_fullscreen_fast(&self, app: &AppHandle) {
        let (visible, auto_hide, prev_fs, is_dragging, lyric_hwnd, last_rect) = {
            let rt = self.inner.lock();
            (
                rt.state.visible,
                rt.state.auto_hide_fullscreen,
                rt.state.fullscreen_hidden,
                rt.is_dragging,
                rt.lyric_hwnd,
                rt.last_lyric_rect,
            )
        };
        if !visible || is_dragging {
            return;
        }

        #[cfg(target_os = "windows")]
        let fs_now = if auto_hide {
            win32_impl::is_foreground_fullscreen(lyric_hwnd, last_rect)
        } else {
            false
        };
        #[cfg(not(target_os = "windows"))]
        let fs_now = {
            let _ = (lyric_hwnd, last_rect);
            false
        };

        if fs_now != prev_fs {
            {
                let mut rt = self.inner.lock();
                rt.state.fullscreen_hidden = fs_now;
                if fs_now {
                    let should_animate_exit =
                        (rt.state.effective_visible && !rt.state.visibility_exiting)
                            || rt.visibility_exit_deadline.is_some();
                    if should_animate_exit {
                        Self::begin_visibility_exit(&mut rt);
                    } else {
                        Self::reset_transient_motion_and_hover(&mut rt);
                        rt.visibility_exit_deadline = None;
                        rt.toolbar_hide_deadline = None;
                        Self::recompute_visibility(&mut rt);
                    }
                } else {
                    rt.visibility_exit_deadline = None;
                    rt.toolbar_hide_deadline = None;
                    rt.force_slow_check = true;
                    Self::recompute_visibility(&mut rt);
                }
            }
            self.emit_state_if_needed(app);
            self.request_ui_apply(app);
        }
    }

    // 检测任务栏对齐偏好（TaskbarAl）、任务栏大小（TaskbarSize/厚度）与停靠边切换，期间开启防碰撞过渡门控直至几何稳定
    fn check_taskbar_transition_fast(&self, app: &AppHandle) -> bool {
        #[cfg(not(target_os = "windows"))]
        {
            let _ = app;
            return false;
        }

        #[cfg(target_os = "windows")]
        {
            let (
                visible,
                fullscreen_hidden,
                visibility_exiting,
                preferred_mode,
                is_dragging,
                in_transition,
            ) = {
                let rt = self.inner.lock();
                (
                    rt.state.visible,
                    rt.state.fullscreen_hidden,
                    rt.state.visibility_exiting,
                    rt.state.preferred_mode.clone(),
                    rt.is_dragging,
                    rt.transition_started_at.is_some(),
                )
            };

            if !visible
                || fullscreen_hidden
                || visibility_exiting
                || preferred_mode != "taskbar"
                || is_dragging
            {
                if in_transition {
                    let mut rt = self.inner.lock();
                    rt.transition_started_at = None;
                    rt.transition_last_candidate = None;
                    rt.transition_last_tb_rect = None;
                    rt.transition_stable_ticks = 0;
                    rt.state.slot_transitioning = false;
                }
                return false;
            }

            let autohide_now = win32_impl::is_taskbar_autohide_fast();
            {
                let mut rt = self.inner.lock();
                let prev_ah = rt.last_taskbar_autohide;
                if prev_ah != Some(autohide_now) {
                    rt.last_taskbar_autohide = Some(autohide_now);
                    if prev_ah.is_some() {
                        rt.force_slow_check = true;
                        Self::invalidate_win32_caches(&mut rt);
                        rt.slide_anim = None;
                        rt.active_slide_rect = None;
                        self.force_win32_resync.store(true, Ordering::Release);
                    }
                }
                if autohide_now {
                    if rt.transition_started_at.is_some() || rt.state.slot_transitioning {
                        rt.transition_started_at = None;
                        rt.transition_last_candidate = None;
                        rt.transition_last_tb_rect = None;
                        rt.transition_stable_ticks = 0;
                        rt.state.slot_transitioning = false;
                    }
                    return false;
                }
            }

            let al_now = win32_impl::read_taskbar_centered_pref();
            let size_pref_now = win32_impl::read_taskbar_size_pref();
            let tb_fast = win32_impl::read_taskbar_edge_and_rect_fast();

            let mut started_transition = false;
            let mut rect_changed_no_mode = false;
            let mut transition_elapsed: Option<Duration> = None;

            {
                let mut rt = self.inner.lock();
                if let Some((edge_now, rc_tb_now)) = tb_fast {
                    let prev_al = rt.last_taskbar_al;
                    let prev_edge = rt.last_taskbar_edge;
                    let prev_size_pref = rt.last_taskbar_size_pref;
                    let prev_tb_rc = rt.last_tb_rect_fast;

                    let mode_or_edge_flipped = (prev_al.is_some() && prev_al != Some(al_now))
                        || (prev_edge.is_some() && prev_edge != Some(edge_now));
                    let size_pref_flipped =
                        prev_size_pref.is_some() && prev_size_pref != Some(size_pref_now);
                    let thickness_changed = prev_tb_rc.is_some_and(|prev_rc| {
                        if edge_now.is_vertical() {
                            prev_rc.left != rc_tb_now.left || prev_rc.right != rc_tb_now.right
                        } else {
                            prev_rc.top != rc_tb_now.top || prev_rc.bottom != rc_tb_now.bottom
                        }
                    });

                    if mode_or_edge_flipped || size_pref_flipped || thickness_changed {
                        tracing::debug!(
                            ?edge_now,
                            ?rc_tb_now,
                            mode_or_edge_flipped,
                            size_pref_flipped,
                            thickness_changed,
                            "检测到任务栏布局或尺寸变化，进入防碰撞过渡期"
                        );
                        rt.last_taskbar_al = Some(al_now);
                        rt.last_taskbar_edge = Some(edge_now);
                        rt.last_taskbar_size_pref = Some(size_pref_now);
                        rt.last_tb_rect_fast = Some(rc_tb_now);
                        rt.transition_started_at = Some(Instant::now());
                        rt.transition_last_candidate = None;
                        rt.transition_last_tb_rect = None;
                        rt.transition_stable_ticks = 0;
                        rt.last_anchored_slot = None;
                        rt.slide_anim = None;
                        rt.active_slide_rect = None;
                        Self::invalidate_win32_caches(&mut rt);
                        self.force_win32_resync.store(true, Ordering::Release);
                        rt.state.slot_transitioning = true;
                        rt.state.hover_active = false;
                        rt.hover_enter_at = None;
                        rt.hover_leave_at = None;
                        rt.toolbar_hide_deadline = None;
                        started_transition = true;
                    } else {
                        if prev_al.is_none() {
                            rt.last_taskbar_al = Some(al_now);
                        }
                        if prev_edge.is_none() {
                            rt.last_taskbar_edge = Some(edge_now);
                        }
                        if prev_size_pref.is_none() {
                            rt.last_taskbar_size_pref = Some(size_pref_now);
                        }
                        if prev_tb_rc != Some(rc_tb_now) {
                            rt.last_tb_rect_fast = Some(rc_tb_now);
                            if prev_tb_rc.is_some() {
                                rect_changed_no_mode = true;
                                rt.force_slow_check = true;
                            }
                        }
                    }
                }

                if let Some(t0) = rt.transition_started_at {
                    transition_elapsed = Some(t0.elapsed());
                }
            }

            if started_transition {
                // 立即向前端广播 slotTransitioning = true，触发 100ms 原地淡出
                self.emit_state_if_needed(app);
                self.request_ui_apply(app);
                return true;
            }

            let Some(elapsed) = transition_elapsed else {
                let _ = rect_changed_no_mode;
                return false;
            };

            if elapsed < Duration::from_millis(SLOT_TRANSITION_MIN_SETTLE_MS) {
                return true;
            }

            // 已度过图标滑动与任务栏尺寸动画期，采样并校验连续两次槽位与任务栏矩形稳定性
            let fresh_probe = win32_impl::probe_taskbar_slot();
            let mut finished_transition = false;

            {
                let mut rt = self.inner.lock();
                let cand = fresh_probe.and_then(|p| p.slot_rect);
                let cand_tb = fresh_probe.map(|p| p.taskbar_rect);
                let slot_stable = match (cand, rt.transition_last_candidate) {
                    (Some(a), Some(b)) => slots_nearly_equal(a, b, 4),
                    (None, None) => true,
                    _ => false,
                };
                let tb_stable = cand_tb.is_some() && cand_tb == rt.transition_last_tb_rect;

                if slot_stable && tb_stable {
                    rt.transition_stable_ticks = rt.transition_stable_ticks.saturating_add(1);
                } else {
                    rt.transition_last_candidate = cand;
                    rt.transition_last_tb_rect = cand_tb;
                    rt.transition_stable_ticks = 0;
                }

                if rt.transition_stable_ticks >= 2
                    || elapsed >= Duration::from_millis(SLOT_TRANSITION_MAX_SETTLE_MS)
                {
                    rt.transition_started_at = None;
                    rt.transition_last_candidate = None;
                    rt.transition_last_tb_rect = None;
                    rt.transition_stable_ticks = 0;
                    rt.last_anchored_slot = cand;
                    rt.cached_probe = fresh_probe;
                    rt.last_probe_at = Instant::now();
                    rt.last_taskbar_al = Some(al_now);
                    rt.last_taskbar_size_pref = Some(win32_impl::read_taskbar_size_pref());
                    if let Some(p) = fresh_probe.as_ref() {
                        rt.last_taskbar_edge = Some(p.edge);
                        rt.last_tb_rect_fast = Some(p.taskbar_rect);
                    }
                    Self::invalidate_win32_caches(&mut rt);
                    self.force_win32_resync.store(true, Ordering::Release);
                    rt.slide_anim = None;
                    rt.active_slide_rect = None;
                    Self::recompute_mode_and_layout(&mut rt, fresh_probe.as_ref());
                    Self::recompute_visibility(&mut rt);
                    rt.state.slot_transitioning = false;
                    finished_transition = true;
                    tracing::debug!(
                        effective_mode = %rt.state.effective_mode,
                        slot_rect = ?cand,
                        tb_rect = ?cand_tb,
                        "任务栏过渡期结束，重新同步歌词窗口"
                    );
                }
            }

            if finished_transition {
                // 先投递主线程原子落位 HWND，再由 run_main_thread_ui_sync 广播 slotTransitioning = false 淡入
                self.request_ui_apply(app);
                return false;
            }

            true
        }
    }

    // 后台监护单步执行（不阻塞 UI 线程），返回下一周期建议休眠毫秒数；None 表示进入无超时深度休眠
    fn tick_monitor(&self, app: &AppHandle, run_slow_checks: bool) -> Option<u64> {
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

        // 退场收拢期间仅监听全屏恢复与定时器到期，工具栏先到期时先行隐藏，总截止到期后再隐藏歌词窗口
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

        // 拖拽期间以 4ms 步进追踪指针并跳过悬停与低频采样
        if self.step_active_drag(app) {
            return Some(4);
        }

        let animating_snap_dock = self.step_snap_dock_animation(app);
        if animating_snap_dock {
            return Some(16);
        }

        // 跨模式切换离场收拢期到期后原子切换至目标模式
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
                if rt.state.effective_mode == "taskbar" {
                    rt.state.backdrop_tone = if win32_impl::detect_taskbar_is_light() {
                        "light".to_string()
                    } else {
                        "dark".to_string()
                    };
                }
            }
            // 先由主线程原子落位 HWND，再在 run_main_thread_ui_sync 末尾广播状态触发前端入场
            self.request_ui_apply(app);
            return Some(16);
        }

        self.check_fullscreen_fast(app);
        let in_transition = self.check_taskbar_transition_fast(app);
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

            // 定期自愈：若目标应可见却意外被隐藏或 DWM cloaked，立即强制全量重同步 Win32 状态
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

        // 悬停检测与原生左键拖拽兜底（仅通过只读 GetWindowRect 查询坐标，避免主线程互锁）
        let near = self.update_hover_state(app);
        if animating_slide || in_transition || has_pending_timers {
            Some(16)
        } else if near {
            Some(35)
        } else {
            Some(55)
        }
    }

    fn run_slow_environment_checks(&self, app: &AppHandle) {
        let (
            preferred_mode,
            effective_mode,
            auto_fallback,
            is_dragging,
            in_transition,
            mode_switching,
            visibility_exiting,
            hover_pinned,
        ) = {
            let rt = self.inner.lock();
            let hover_pinned = rt.state.effective_mode == "taskbar"
                && (rt.state.hover_active
                    || rt.hover_enter_at.is_some()
                    || rt.toolbar_hide_deadline.is_some());
            (
                rt.state.preferred_mode.clone(),
                rt.state.effective_mode.clone(),
                rt.state.auto_fallback,
                rt.is_dragging,
                rt.transition_started_at.is_some(),
                rt.mode_switch_pending.is_some(),
                rt.state.visibility_exiting,
                hover_pinned,
            )
        };

        if is_dragging || in_transition || mode_switching || visibility_exiting {
            return;
        }

        #[cfg(target_os = "windows")]
        let tb_rect_changed_fast = win32_impl::read_taskbar_edge_and_rect_fast()
            .map(|(_, rc)| Some(rc) != self.inner.lock().last_tb_rect_fast)
            .unwrap_or(false);
        #[cfg(not(target_os = "windows"))]
        let tb_rect_changed_fast = false;

        #[cfg(target_os = "windows")]
        let menu_pinned = effective_mode == "taskbar"
            && !self.force_win32_resync.load(Ordering::Acquire)
            && !tb_rect_changed_fast
            && win32_impl::is_taskbar_popup_menu_active();
        #[cfg(not(target_os = "windows"))]
        let menu_pinned = false;

        // 鼠标悬停或任务栏右键菜单/弹出浮层打开期间锁定当前槽位，防止模态 UIA 遮蔽触发误切桌面歌词
        if hover_pinned || menu_pinned {
            #[cfg(target_os = "windows")]
            {
                let next_tone = if win32_impl::detect_taskbar_is_light() {
                    "light".to_string()
                } else {
                    "dark".to_string()
                };
                let changed = {
                    let mut rt = self.inner.lock();
                    if rt.state.backdrop_tone != next_tone {
                        rt.state.backdrop_tone = next_tone;
                        true
                    } else {
                        false
                    }
                };
                if changed {
                    self.emit_state_if_needed(app);
                }
            }
            return;
        }

        // 桌面模式跳过 UIA 任务栏树遍历
        let probe_opt = if preferred_mode == "taskbar" || effective_mode == "taskbar" {
            Self::probe_cached_or_fresh(&self.inner, true)
        } else {
            self.inner.lock().cached_probe
        };

        #[cfg(target_os = "windows")]
        let next_tone = if effective_mode == "taskbar" {
            if win32_impl::detect_taskbar_is_light() {
                "light".to_string()
            } else {
                "dark".to_string()
            }
        } else {
            self.inner.lock().state.backdrop_tone.clone()
        };
        #[cfg(not(target_os = "windows"))]
        let next_tone = "dark".to_string();

        let prev_state;
        let next_state;
        let need_ui_sync;
        {
            let mut rt = self.inner.lock();
            if rt.transition_started_at.is_some() || rt.mode_switch_pending.is_some() {
                return;
            }
            prev_state = rt.state.clone();
            rt.state.backdrop_tone = next_tone;
            if let Some(p) = probe_opt.as_ref() {
                rt.last_taskbar_al = Some(p.is_centered_pref);
                rt.last_taskbar_edge = Some(p.edge);
                rt.last_taskbar_autohide = Some(p.is_autohide);
                rt.last_tb_rect_fast = Some(p.taskbar_rect);
            }

            // 自动回退桌面后使用更高的 restore_slot_dp 阈值滞回嵌回任务栏，防止临界宽度反复抖动
            if preferred_mode == "taskbar" && auto_fallback {
                if let Some(p) = probe_opt.as_ref() {
                    rt.state.taskbar_auto_hide = p.is_autohide;
                    if !p.is_autohide
                        && p.slot_rect.is_some()
                        && p.slot_length_dp >= p.edge.restore_slot_dp()
                    {
                        rt.taskbar_slot_miss_streak = 0;
                        rt.state.effective_mode = "taskbar".to_string();
                        rt.state.auto_fallback = false;
                        rt.last_lyric_rect = None;
                        rt.last_toolbar_rect = None;
                        Self::recompute_mode_and_layout(&mut rt, probe_opt.as_ref());
                    }
                }
            } else {
                // 非自动隐藏的任务栏模式遇到单次空槽探测时执行连续确认去抖，过滤瞬态 UIA 扰动
                let transient_slot_miss = preferred_mode == "taskbar"
                    && effective_mode == "taskbar"
                    && !auto_fallback
                    && match probe_opt.as_ref() {
                        Some(p) => {
                            !p.is_autohide
                                && (p.slot_rect.is_none()
                                    || p.slot_length_dp < p.edge.min_slot_dp())
                        }
                        None => !rt.state.taskbar_auto_hide,
                    };

                if transient_slot_miss {
                    rt.taskbar_slot_miss_streak = rt.taskbar_slot_miss_streak.saturating_add(1);
                    if rt.taskbar_slot_miss_streak >= FALLBACK_CONSECUTIVE_MISSES {
                        Self::recompute_mode_and_layout(&mut rt, probe_opt.as_ref());
                    }
                } else {
                    rt.taskbar_slot_miss_streak = 0;
                    Self::recompute_mode_and_layout(&mut rt, probe_opt.as_ref());
                }
            }

            Self::recompute_visibility(&mut rt);
            next_state = rt.state.clone();

            let expected_lyric_rect = Self::compute_target_lyric_rect(&rt, probe_opt.as_ref());
            // 同任务栏边缘纯平移（尺寸不变且位移 <= 240px）时启用 160ms 缓出滑移
            if prev_state.effective_mode == "taskbar"
                && next_state.effective_mode == "taskbar"
                && prev_state.taskbar_edge == next_state.taskbar_edge
                && rt.state.effective_visible
                && !rt.state.slot_transitioning
            {
                if let (Some(prev_rc), Some(next_rc)) = (rt.last_lyric_rect, expected_lyric_rect) {
                    let same_size = prev_rc.2 == next_rc.2 && prev_rc.3 == next_rc.3;
                    let shift = (prev_rc.0 - next_rc.0)
                        .abs()
                        .max((prev_rc.1 - next_rc.1).abs());
                    if prev_rc != next_rc && same_size && shift <= 240 {
                        let already_targeting =
                            rt.slide_anim.map(|a| a.to == next_rc).unwrap_or(false);
                        if !already_targeting {
                            rt.slide_anim = Some(SlideAnimState {
                                from: prev_rc,
                                to: next_rc,
                                started_at: Instant::now(),
                                duration_ms: SLOT_SLIDE_DURATION_MS,
                            });
                        }
                    }
                }
            }

            #[cfg(target_os = "windows")]
            let owner_changed = rt.state.effective_visible
                && rt.state.effective_mode == "taskbar"
                && !rt.is_dragging
                && win32_impl::find_taskbar_hwnd_raw() != rt.last_lyric_owner_hwnd;
            #[cfg(not(target_os = "windows"))]
            let owner_changed = false;

            #[cfg(target_os = "windows")]
            let actual_lyric_rect_drifted = rt.state.effective_visible
                && !rt.state.slot_transitioning
                && !rt.is_dragging
                && !rt.state.snap_docking
                && rt.slide_anim.is_none()
                && rt.lyric_hwnd != 0
                && expected_lyric_rect.is_some_and(|exp| {
                    win32_impl::get_window_rect_raw(rt.lyric_hwnd)
                        .map(|r| (r.left, r.top, r.width(), r.height()))
                        != Some(exp)
                });
            #[cfg(not(target_os = "windows"))]
            let actual_lyric_rect_drifted = false;

            need_ui_sync = prev_state != next_state
                || (rt.last_lyric_rect != expected_lyric_rect && rt.slide_anim.is_none())
                || actual_lyric_rect_drifted
                || self.force_win32_resync.load(Ordering::Acquire)
                || owner_changed;
        }

        self.emit_state_if_needed(app);
        if need_ui_sync {
            self.request_ui_apply(app);
        }
    }
}
