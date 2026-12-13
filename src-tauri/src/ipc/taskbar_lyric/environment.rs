use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use tauri::AppHandle;

use super::slot_selector::slots_nearly_equal;
use super::state::*;
#[cfg(target_os = "windows")]
use super::win32 as win32_impl;

impl LyricWindowManager {
    pub(super) fn check_fullscreen_fast(&self, app: &AppHandle) {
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
    pub(super) fn check_taskbar_transition_fast(&self, app: &AppHandle) -> bool {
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
                self.request_ui_apply(app);
                return false;
            }

            true
        }
    }

    pub(super) fn run_slow_environment_checks(&self, app: &AppHandle) {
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
                let next_tone =
                    win32_impl::detect_backdrop_tone_for_mode(&effective_mode).to_string();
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

        let prev_state;
        let next_state;
        let need_ui_sync;
        {
            let mut rt = self.inner.lock();
            if rt.transition_started_at.is_some() || rt.mode_switch_pending.is_some() {
                return;
            }
            prev_state = rt.state.clone();
            if let Some(p) = probe_opt.as_ref() {
                rt.last_taskbar_al = Some(p.is_centered_pref);
                rt.last_taskbar_edge = Some(p.edge);
                rt.last_taskbar_autohide = Some(p.is_autohide);
                rt.last_tb_rect_fast = Some(p.taskbar_rect);
            }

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

            // 桌面与任务栏模式均随系统主题变更同步刷新 backdrop_tone，避免切入桌面后明暗僵死
            #[cfg(target_os = "windows")]
            {
                rt.state.backdrop_tone =
                    win32_impl::detect_backdrop_tone_for_mode(&rt.state.effective_mode).to_string();
            }

            Self::recompute_visibility(&mut rt);
            next_state = rt.state.clone();

            let expected_lyric_rect = Self::compute_target_lyric_rect(&rt, probe_opt.as_ref());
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
