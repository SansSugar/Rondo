use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

use crate::config::SettingsConfig;
use super::state::*;
#[cfg(target_os = "windows")]
use super::win32 as win32_impl;

impl LyricWindowManager {
    /// 刷新任务栏槽位探测、重算模式与可见性，并异步投递主线程同步窗口状态。
    /// 若副窗尚未创建且处于隐藏态，仅同步内存状态与托盘文案，不提前实例化 WebView2。
    pub fn sync_now(&self, app: &AppHandle) -> Result<LyricWindowState, String> {
        if app.get_webview_window("desktop-lyric").is_none() {
            let want_visible = self.inner.lock().state.visible;
            if want_visible {
                self.ensure_lyric_windows_created(app)?;
            } else {
                let next_state = {
                    let mut rt = self.inner.lock();
                    Self::recompute_mode_and_layout(&mut rt, None);
                    Self::recompute_visibility(&mut rt);
                    rt.state.clone()
                };
                self.emit_state_if_needed(app);
                self.request_ui_apply(app);
                return Ok(next_state);
            }
        }

        #[cfg(target_os = "windows")]
        win32_impl::invalidate_taskbar_theme_cache();
        let probe = Self::probe_cached_or_fresh(&self.inner, true);
        let next_state;

        {
            let mut rt = self.inner.lock();
            if let Some(p) = probe.as_ref() {
                rt.last_taskbar_al = Some(p.is_centered_pref);
                rt.last_taskbar_edge = Some(p.edge);
                rt.last_tb_rect_fast = Some(p.taskbar_rect);
            }
            #[cfg(target_os = "windows")]
            {
                rt.last_taskbar_size_pref = Some(win32_impl::read_taskbar_size_pref());
            }
            Self::invalidate_win32_caches(&mut rt);
            Self::recompute_mode_and_layout(&mut rt, probe.as_ref());
            Self::recompute_visibility(&mut rt);

            #[cfg(target_os = "windows")]
            {
                rt.state.backdrop_tone =
                    win32_impl::detect_backdrop_tone_for_mode(&rt.state.effective_mode).to_string();
            }

            next_state = rt.state.clone();
        }

        self.force_win32_resync.store(true, Ordering::Release);
        self.request_ui_apply(app);
        self.wake_monitor();
        Ok(next_state)
    }

    /// 设置用户期望的歌词窗口可见状态；若当前处于可见态且转为隐藏，先进入 150ms 退场收拢期再执行原生隐藏。
    pub fn set_visible(&self, app: &AppHandle, visible: bool) -> Result<LyricWindowState, String> {
        if visible {
            self.ensure_lyric_windows_created(app)?;
        }
        let mut delayed_exit_state: Option<LyricWindowState> = None;
        {
            let mut rt = self.inner.lock();
            rt.taskbar_slot_miss_streak = 0;
            if visible {
                rt.state.visible = true;
                Self::reset_transient_motion_and_hover(&mut rt);
                rt.visibility_exit_deadline = None;
                rt.toolbar_hide_deadline = None;
                rt.force_slow_check = true;
                Self::recompute_visibility(&mut rt);
            } else {
                let should_animate_exit =
                    (rt.state.effective_visible && !rt.state.visibility_exiting)
                        || rt.visibility_exit_deadline.is_some();
                rt.state.visible = false;
                if should_animate_exit {
                    Self::begin_visibility_exit(&mut rt);
                    delayed_exit_state = Some(rt.state.clone());
                } else {
                    Self::reset_transient_motion_and_hover(&mut rt);
                    rt.visibility_exit_deadline = None;
                    rt.toolbar_hide_deadline = None;
                    rt.last_lyric_rect = None;
                    rt.last_toolbar_rect = None;
                    Self::recompute_visibility(&mut rt);
                }
            }
        }
        self.persist_lyric_preferences();
        if let Some(next_state) = delayed_exit_state {
            self.emit_state_if_needed(app);
            self.request_ui_apply(app);
            self.wake_monitor();
            return Ok(next_state);
        }
        self.sync_now(app)
    }

    /// 切换歌词窗口可见状态。
    pub fn toggle_visible(&self, app: &AppHandle) -> Result<LyricWindowState, String> {
        let target = !self.inner.lock().state.visible;
        self.set_visible(app, target)
    }

    /// 设置首选显示模式（`"desktop"` 或 `"taskbar"`，其余值归一化为 `"taskbar"`）。
    /// 窗口可见且发生跨模式切换时先进入 140ms 离场收拢期，到期后由监控线程原子切换。
    pub fn set_preferred_mode(
        &self,
        app: &AppHandle,
        mode: &str,
    ) -> Result<LyricWindowState, String> {
        let normalized = match mode {
            "desktop" => "desktop",
            _ => "taskbar",
        };
        let mut delayed_switch = false;
        {
            let mut rt = self.inner.lock();
            if rt.state.effective_visible
                && rt.state.visible
                && !rt.state.fullscreen_hidden
                && !rt.state.visibility_exiting
                && !rt.is_dragging
                && !rt.state.snap_docking
                && !rt.state.slot_transitioning
                && rt.state.effective_mode != normalized
                && !(normalized == "taskbar" && rt.state.taskbar_auto_hide)
            {
                let now = Instant::now();
                if rt.state.hover_active {
                    rt.toolbar_hide_deadline =
                        Some(now + Duration::from_millis(TOOLBAR_HIDE_GRACE_MS));
                }
                rt.state.hover_active = false;
                rt.hover_enter_at = None;
                rt.hover_leave_at = None;
                rt.cursor_in_toolbar_unlock_zone = false;
                rt.state.preferred_mode = normalized.to_string();
                if normalized == "taskbar" {
                    rt.state.auto_fallback = false;
                }
                rt.state.mode_switching = true;
                rt.mode_switch_pending = Some((
                    normalized.to_string(),
                    now + Duration::from_millis(MODE_SWITCH_EXIT_MS),
                ));
                delayed_switch = true;
            } else {
                rt.mode_switch_pending = None;
                rt.state.mode_switching = false;
                rt.state.preferred_mode = normalized.to_string();
                if normalized == "taskbar" {
                    rt.state.auto_fallback = false;
                    rt.last_anchored_slot = None;
                }
                rt.transition_started_at = None;
                rt.state.slot_transitioning = false;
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
                rt.taskbar_slot_miss_streak = 0;
                rt.force_slow_check = true;
                rt.state.hover_active = false;
                rt.hover_enter_at = None;
                rt.hover_leave_at = None;
                rt.cursor_in_toolbar_unlock_zone = false;
                rt.toolbar_hide_deadline = None;
                Self::invalidate_win32_caches(&mut rt);
            }
        }
        self.persist_lyric_preferences();
        if delayed_switch {
            let snap = self.snapshot();
            self.emit_state_if_needed(app);
            self.request_ui_apply(app);
            self.wake_monitor();
            return Ok(snap);
        }
        self.sync_now(app)
    }

    /// 切换鼠标穿透锁定状态并异步同步窗口扩展样式。
    pub fn set_locked(&self, app: &AppHandle, locked: bool) -> Result<LyricWindowState, String> {
        let next_state;
        {
            let mut rt = self.inner.lock();
            rt.state.locked = locked;
            rt.toolbar_hide_deadline = None;
            if locked {
                // 若当前工具栏正处于显示态，保持激活以完整呈现向心收起动画
                if !rt.state.effective_visible || !rt.state.hover_active {
                    rt.state.hover_active = false;
                }
            } else {
                rt.state.hover_active =
                    rt.state.effective_visible && !rt.state.visibility_exiting;
            }
            rt.hover_enter_at = None;
            rt.hover_leave_at = None;
            Self::recompute_visibility(&mut rt);
            next_state = rt.state.clone();
        }
        self.persist_lyric_preferences();
        self.emit_state_if_needed(app);
        self.request_ui_apply(app);
        Ok(next_state)
    }

    /// 开关前景全屏应用自动隐藏策略并重新同步可见性。
    pub fn set_auto_hide_fullscreen(
        &self,
        app: &AppHandle,
        enabled: bool,
    ) -> Result<LyricWindowState, String> {
        {
            let mut rt = self.inner.lock();
            rt.state.auto_hide_fullscreen = enabled;
            if !enabled {
                rt.state.fullscreen_hidden = false;
            }
        }
        self.persist_lyric_preferences();
        self.sync_now(app)
    }

    /// 设置桌面悬浮模式下的始终置顶属性（任务栏模式始终置顶）。
    pub fn set_always_on_top(
        &self,
        app: &AppHandle,
        enabled: bool,
    ) -> Result<LyricWindowState, String> {
        {
            let mut rt = self.inner.lock();
            rt.state.always_on_top = enabled;
        }
        self.persist_lyric_preferences();
        self.sync_now(app)
    }

    /// 将设置重置后的默认歌词参数一次性同步至运行态并复位桌面坐标。
    pub fn apply_settings_reset(
        &self,
        app: &AppHandle,
        settings: &SettingsConfig,
    ) -> Result<LyricWindowState, String> {
        let normalized = if settings.lyric_preferred_mode == "desktop" {
            "desktop"
        } else {
            "taskbar"
        };
        {
            let mut rt = self.inner.lock();
            Self::reset_transient_motion_and_hover(&mut rt);
            rt.mode_switch_pending = None;
            rt.visibility_exit_deadline = None;
            rt.toolbar_hide_deadline = None;
            rt.desktop_pos = None;
            rt.last_lyric_rect = None;
            rt.last_toolbar_rect = None;
            rt.taskbar_slot_miss_streak = 0;
            rt.force_slow_check = true;
            rt.state.preferred_mode = normalized.to_string();
            if normalized == "taskbar" {
                rt.state.auto_fallback = false;
                rt.last_anchored_slot = None;
            }
            rt.state.locked = settings.lyric_locked;
            rt.state.auto_hide_fullscreen = settings.lyric_auto_hide_on_fullscreen;
            if !settings.lyric_auto_hide_on_fullscreen {
                rt.state.fullscreen_hidden = false;
            }
            rt.state.always_on_top = settings.desktop_lyric_always_on_top;
            rt.state.visible = settings.lyric_window_visible;
            Self::recompute_visibility(&mut rt);
        }
        let next = self.sync_now(app)?;
        self.emit_state_if_needed(app);
        Ok(next)
    }
}
