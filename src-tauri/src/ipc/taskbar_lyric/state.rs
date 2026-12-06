use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};
use serde::Serialize;
use tauri::menu::MenuItem;
use tauri::{AppHandle, Manager};

use crate::config::ConfigManager;
use crate::locale::LocaleTextsState;
use super::layout::effective_desktop_stage_dp;
#[cfg(target_os = "windows")]
use super::win32 as win32_impl;

pub(super) const TASKBAR_MIN_SLOT_DP: f64 = 160.0;
pub(super) const TASKBAR_RESTORE_SLOT_DP: f64 = 200.0;
pub(super) const TASKBAR_IDEAL_SLOT_DP: f64 = 264.0;
pub(super) const TASKBAR_VERTICAL_MIN_SLOT_DP: f64 = 140.0;
pub(super) const TASKBAR_VERTICAL_RESTORE_SLOT_DP: f64 = 180.0;
pub(super) const TASKBAR_VERTICAL_IDEAL_SLOT_DP: f64 = 264.0;
pub(super) const DESKTOP_STAGE_HEIGHT_DP: f64 = 124.0;
pub(super) const DESKTOP_WIDTH_DP: f64 = 760.0;
pub(super) const DESKTOP_VISIBLE_PAD_V_DP: f64 = 18.0;
pub(super) const DESKTOP_TOOLBAR_GAP_INSET_DP: f64 = 17.0;
pub(super) const REFERENCE_MONITOR_SHORT_SIDE_DP: f64 = 1440.0;
pub(super) const DESKTOP_DISPLAY_SCALE_MIN: f64 = 0.68;
pub(super) const DESKTOP_DISPLAY_SCALE_MAX: f64 = 1.65;
pub(super) const TOOLBAR_VISUAL_WIDTH_DP: f64 = 224.0;
pub(super) const TOOLBAR_VISUAL_HEIGHT_DP: f64 = 34.0;
pub(super) const TOOLBAR_SHADOW_PAD_X_DP: f64 = 18.0;
pub(super) const TOOLBAR_SHADOW_PAD_Y_DP: f64 = 9.0;
pub(crate) const TOOLBAR_CAPSULE_WIDTH_DP: f64 =
    TOOLBAR_VISUAL_WIDTH_DP + TOOLBAR_SHADOW_PAD_X_DP * 2.0;
// 歌词悬浮呼出热区与工具栏视觉宽度共用单一基准，每侧保留 4dp 容错余量
pub(super) const TASKBAR_HOVER_WIDTH_DP: f64 = TOOLBAR_VISUAL_WIDTH_DP + 8.0;
pub(super) const TOOLBAR_UNLOCK_VISUAL_WIDTH_DP: f64 = TOOLBAR_VISUAL_HEIGHT_DP;
pub(super) const TOOLBAR_UNLOCK_HIT_HALF_WIDTH_DP: f64 = TOOLBAR_UNLOCK_VISUAL_WIDTH_DP * 0.5 + 7.0;
pub(crate) const TOOLBAR_HEIGHT_DP: f64 =
    TOOLBAR_VISUAL_HEIGHT_DP + TOOLBAR_SHADOW_PAD_Y_DP * 2.0;
pub(super) const TOOLBAR_HIDE_GRACE_MS: u64 = 240;
pub(super) const TOOLBAR_CLOSE_HIDE_MS: u64 = 105;
pub(super) const MODE_SWITCH_EXIT_MS: u64 = 140;
pub(super) const LYRIC_HIDE_EXIT_MS: u64 = 150;
pub(super) const LYRIC_HIDE_EXIT_WITH_TOOLBAR_MS: u64 = 200;
pub(super) const SNAP_DOCK_DURATION_MS: f64 = 140.0;
pub(super) const DRAG_PROBE_REFRESH_MS: u64 = 320;
pub(super) const HOVER_REVEAL_UNLOCKED_MS: u64 = 280;
pub(super) const HOVER_REVEAL_LOCKED_MS: u64 = 900;
pub(super) const HOVER_LEAVE_GRACE_MS: u64 = 50;
pub(super) const SLOT_HYSTERESIS_PHYS: i32 = 8;
pub(super) const TOPMOST_REASSERT_THROTTLE_MS: u64 = 180;
pub(super) const SLOT_TRANSITION_MIN_SETTLE_MS: u64 = 260;
pub(super) const SLOT_TRANSITION_MAX_SETTLE_MS: u64 = 640;
pub(super) const SLOT_SLIDE_DURATION_MS: f64 = 160.0;
pub(super) const FALLBACK_CONSECUTIVE_MISSES: u8 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum TaskbarEdge {
    Bottom,
    Top,
    Left,
    Right,
}

impl TaskbarEdge {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Bottom => "bottom",
            Self::Top => "top",
            Self::Left => "left",
            Self::Right => "right",
        }
    }

    pub(super) fn is_vertical(self) -> bool {
        matches!(self, Self::Left | Self::Right)
    }

    pub(super) fn min_slot_dp(self) -> f64 {
        if self.is_vertical() {
            TASKBAR_VERTICAL_MIN_SLOT_DP
        } else {
            TASKBAR_MIN_SLOT_DP
        }
    }

    pub(super) fn restore_slot_dp(self) -> f64 {
        if self.is_vertical() {
            TASKBAR_VERTICAL_RESTORE_SLOT_DP
        } else {
            TASKBAR_RESTORE_SLOT_DP
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ToolbarSide {
    Top,
    Bottom,
    Left,
    Right,
}

impl ToolbarSide {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Top => "top",
            Self::Bottom => "bottom",
            Self::Left => "left",
            Self::Right => "right",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum DragSnapStage {
    None,
    Approaching,
    Ready,
}

impl DragSnapStage {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Approaching => "approaching",
            Self::Ready => "ready",
        }
    }
}

/// 任务栏/桌面双模歌词窗口状态，通过 Tauri Command 返回并通过 `lyric://window-state` 事件同步至前端。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LyricWindowState {
    /// 用户开关期望的可见状态（未计入全屏避让）
    pub visible: bool,
    /// 实际生效的可见状态（`visible && !fullscreen_hidden`）
    pub effective_visible: bool,
    /// 用户首选模式：`"taskbar"` | `"desktop"`
    pub preferred_mode: String,
    /// 实际生效模式：`"taskbar"` | `"desktop"`
    pub effective_mode: String,
    /// 因任务栏空间不足或开启系统自动隐藏而自动回退至桌面模式
    pub auto_fallback: bool,
    /// 是否启用鼠标穿透锁定
    pub locked: bool,
    /// 悬浮控制栏激活态（未锁定停留 >= 280ms、锁定停留 >= 900ms 触发）
    pub hover_active: bool,
    pub auto_hide_fullscreen: bool,
    pub fullscreen_hidden: bool,
    /// 桌面模式下是否始终置顶（任务栏模式始终置顶）
    pub always_on_top: bool,
    /// 背景明暗感知：`"light"` | `"dark"`
    pub backdrop_tone: String,
    /// 当前物理窗口映射到逻辑像素的参考宽度（dp）
    pub slot_width_logical: f64,
    /// 当前物理窗口映射到逻辑像素的参考高度（dp）
    pub slot_height_logical: f64,
    /// 任务栏逻辑厚度（水平任务栏为高度，垂直任务栏为宽度，单位 dp）
    pub taskbar_height_logical: f64,
    /// 向后兼容字段（控制栏已拆分为独立 `lyric-toolbar` 窗口，固定为 `0.0`）
    pub top_dock_logical: f64,
    pub scale_factor: f64,
    /// 基于当前显示器逻辑分辨率相对 4K@150% (1440dp 短边) 基准的桌面歌词自适应缩放倍率
    pub desktop_display_scale: f64,
    /// 向后兼容字段，工具栏位于歌词窗口上方时为 `true`（新逻辑请使用 `toolbar_side`）
    pub toolbar_above: bool,
    /// 任务栏停靠方位：`"bottom"` | `"top"` | `"left"` | `"right"`
    pub taskbar_edge: String,
    /// 悬浮控制栏相对歌词窗口弹出方位：`"top"` | `"bottom"` | `"left"` | `"right"`
    pub toolbar_side: String,
    /// 任务栏对齐或停靠边切换期间的防碰撞过渡门控态
    pub slot_transitioning: bool,
    /// 桌面与任务栏跨模式切换的离场收拢期（140ms）
    pub mode_switching: bool,
    /// 开关关闭或全屏自动隐藏触发的离场收拢期（150ms）
    pub visibility_exiting: bool,
    /// 系统原生“自动隐藏任务栏”是否已启用（启用时强制回退桌面模式）
    pub taskbar_auto_hide: bool,
    pub is_dragging: bool,
    /// 拖拽磁吸阶段：`"none"` | `"approaching"` | `"ready"`
    pub drag_snap_stage: String,
    /// 松手后 140ms 飞入任务栏槽位的过渡期
    pub snap_docking: bool,
}

impl Default for LyricWindowState {
    fn default() -> Self {
        Self {
            visible: false,
            effective_visible: false,
            preferred_mode: "taskbar".to_string(),
            effective_mode: "taskbar".to_string(),
            auto_fallback: false,
            locked: false,
            hover_active: false,
            auto_hide_fullscreen: true,
            fullscreen_hidden: false,
            always_on_top: true,
            backdrop_tone: "dark".to_string(),
            slot_width_logical: TASKBAR_IDEAL_SLOT_DP,
            slot_height_logical: 48.0,
            taskbar_height_logical: 48.0,
            top_dock_logical: 0.0,
            scale_factor: 1.0,
            desktop_display_scale: 1.0,
            toolbar_above: true,
            taskbar_edge: "bottom".to_string(),
            toolbar_side: "top".to_string(),
            slot_transitioning: false,
            mode_switching: false,
            visibility_exiting: false,
            taskbar_auto_hide: false,
            is_dragging: false,
            drag_snap_stage: "none".to_string(),
            snap_docking: false,
        }
    }
}

/// 系统托盘菜单项句柄（供歌词状态与语言热切换时实时刷新文案）
#[derive(Clone)]
pub struct TrayMenuHandles {
    pub toggle_lyric: MenuItem<tauri::Wry>,
    pub toggle_lock: MenuItem<tauri::Wry>,
    pub prev_track: MenuItem<tauri::Wry>,
    pub play_pause: MenuItem<tauri::Wry>,
    pub next_track: MenuItem<tauri::Wry>,
    pub exit: MenuItem<tauri::Wry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct PhysicalRect {
    pub(super) left: i32,
    pub(super) top: i32,
    pub(super) right: i32,
    pub(super) bottom: i32,
}

impl PhysicalRect {
    pub(super) fn width(self) -> i32 {
        (self.right - self.left).max(0)
    }

    pub(super) fn height(self) -> i32 {
        (self.bottom - self.top).max(0)
    }

    pub(super) fn contains(self, x: i32, y: i32) -> bool {
        x >= self.left && x <= self.right && y >= self.top && y <= self.bottom
    }

    pub(super) fn padded(self, pad: i32) -> Self {
        Self {
            left: self.left - pad,
            top: self.top - pad,
            right: self.right + pad,
            bottom: self.bottom + pad,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub(super) struct TaskbarSlotProbe {
    pub(super) taskbar_rect: PhysicalRect,
    pub(super) edge: TaskbarEdge,
    pub(super) is_centered_pref: bool,
    pub(super) is_autohide: bool,
    pub(super) slot_rect: Option<PhysicalRect>,
    pub(super) slot_width_dp: f64,
    pub(super) slot_height_dp: f64,
    pub(super) slot_length_dp: f64,
    pub(super) taskbar_height_dp: f64,
    pub(super) tb_scale: f64,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct SlideAnimState {
    pub(super) from: (i32, i32, i32, i32),
    pub(super) to: (i32, i32, i32, i32),
    pub(super) started_at: Instant,
    pub(super) duration_ms: f64,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct SnapDockAnimState {
    pub(super) from: (i32, i32, i32, i32),
    pub(super) to: (i32, i32, i32, i32),
    pub(super) started_at: Instant,
    pub(super) duration_ms: f64,
    pub(super) target_probe: TaskbarSlotProbe,
}

pub(super) struct RuntimeInternal {
    pub(super) state: LyricWindowState,
    pub(super) last_emitted_state: LyricWindowState,
    pub(super) desktop_pos: Option<(i32, i32)>,
    pub(super) is_dragging: bool,
    pub(super) drag_cursor_offset: Option<(i32, i32)>,
    pub(super) drag_current_rect: Option<(i32, i32, i32, i32)>,
    pub(super) drag_start_cursor: Option<(i32, i32)>,
    pub(super) drag_has_moved: bool,
    pub(super) drag_box_size_dp: (f64, f64),
    pub(super) drag_pulled_from_taskbar: bool,
    pub(super) drag_unlocked_resnap: bool,
    pub(super) drag_last_probe_at: Instant,
    pub(super) drag_last_theme_check_at: Instant,
    pub(super) snap_dock_anim: Option<SnapDockAnimState>,
    pub(super) active_snap_dock_rect: Option<(i32, i32, i32, i32)>,
    pub(super) mode_switch_pending: Option<(String, Instant)>,
    // 开关关闭或全屏自动隐藏后延后执行 SW_HIDE 的截止时间，等待前端完成 140ms 退场动画
    pub(super) visibility_exit_deadline: Option<Instant>,
    // 主线程应用的窗口几何与样式状态缓存（边沿触发，避免重复调用引发 DWM 重绘闪烁）
    pub(super) last_lyric_rect: Option<(i32, i32, i32, i32)>,
    pub(super) last_toolbar_rect: Option<(i32, i32, i32, i32)>,
    pub(super) last_lyric_visible: Option<bool>,
    pub(super) last_toolbar_visible: Option<bool>,
    pub(super) last_ignore_cursor: Option<bool>,
    pub(super) last_toolbar_ignore_cursor: Option<bool>,
    pub(super) last_lyric_topmost: Option<bool>,
    pub(super) last_toolbar_topmost: Option<bool>,
    pub(super) last_lyric_owner_hwnd: isize,
    pub(super) last_toolbar_owner_hwnd: isize,
    // 原始 Win32 HWND 缓存（0 表示尚未初始化，后台监控线程仅调用只读 GetWindowRect）
    pub(super) lyric_hwnd: isize,
    pub(super) toolbar_hwnd: isize,
    pub(super) lyric_style_initialized: bool,
    pub(super) toolbar_style_initialized: bool,
    pub(super) win_hook_installed: bool,
    pub(super) win_event_hooks: Vec<isize>,
    pub(super) hooked_explorer_pid: u32,
    pub(super) last_anchored_slot: Option<PhysicalRect>,
    pub(super) last_taskbar_al: Option<bool>,
    pub(super) last_taskbar_edge: Option<TaskbarEdge>,
    pub(super) last_taskbar_size_pref: Option<(Option<u32>, Option<u32>)>,
    pub(super) last_taskbar_autohide: Option<bool>,
    pub(super) last_tb_rect_fast: Option<PhysicalRect>,
    pub(super) transition_started_at: Option<Instant>,
    pub(super) transition_last_candidate: Option<PhysicalRect>,
    pub(super) transition_last_tb_rect: Option<PhysicalRect>,
    pub(super) transition_stable_ticks: u8,
    pub(super) slide_anim: Option<SlideAnimState>,
    pub(super) active_slide_rect: Option<(i32, i32, i32, i32)>,
    pub(super) hover_enter_at: Option<Instant>,
    pub(super) hover_leave_at: Option<Instant>,
    pub(super) cursor_in_toolbar_unlock_zone: bool,
    // 悬停退出后延后隐藏工具栏 HWND 的截止时间，等待前端收起动画完成
    pub(super) toolbar_hide_deadline: Option<Instant>,
    pub(super) last_fg_hwnd: isize,
    pub(super) last_probe_at: Instant,
    pub(super) cached_probe: Option<TaskbarSlotProbe>,
    pub(super) prev_lbutton_down: bool,
    pub(super) native_drag_press_at: Option<(Instant, i32, i32)>,
    pub(super) last_tray_labels: Option<[String; 6]>,
    pub(super) force_slow_check: bool,
    pub(super) last_topmost_reassert_at: Instant,
    // 非自动隐藏任务栏模式下连续探测不到可用槽位的次数，用于过滤瞬态 UIA 扰动
    pub(super) taskbar_slot_miss_streak: u8,
}

impl RuntimeInternal {
    pub(super) fn new() -> Self {
        let mut state = LyricWindowState::default();
        #[cfg(target_os = "windows")]
        {
            let (desk_scale, dpi_scale) = win32_impl::get_primary_monitor_display_scale_and_dpi();
            state.desktop_display_scale = desk_scale;
            state.scale_factor = dpi_scale;
            state.backdrop_tone = if win32_impl::detect_taskbar_is_light() {
                "light".to_string()
            } else {
                "dark".to_string()
            };
            state.taskbar_auto_hide = win32_impl::is_taskbar_autohide_fast();
            if state.taskbar_auto_hide {
                let (desk_w, desk_h) = effective_desktop_stage_dp(state.desktop_display_scale);
                state.effective_mode = "desktop".to_string();
                state.auto_fallback = true;
                state.slot_width_logical = desk_w;
                state.slot_height_logical = desk_h;
            }
        }
        let last_emitted_state = state.clone();
        Self {
            state,
            last_emitted_state,
            desktop_pos: None,
            is_dragging: false,
            drag_cursor_offset: None,
            drag_current_rect: None,
            drag_start_cursor: None,
            drag_has_moved: false,
            drag_box_size_dp: (360.0, 76.0),
            drag_pulled_from_taskbar: false,
            drag_unlocked_resnap: true,
            drag_last_probe_at: Instant::now() - Duration::from_secs(10),
            drag_last_theme_check_at: Instant::now() - Duration::from_secs(10),
            snap_dock_anim: None,
            active_snap_dock_rect: None,
            mode_switch_pending: None,
            visibility_exit_deadline: None,
            last_lyric_rect: None,
            last_toolbar_rect: None,
            last_lyric_visible: None,
            last_toolbar_visible: None,
            last_ignore_cursor: None,
            last_toolbar_ignore_cursor: None,
            last_lyric_topmost: None,
            last_toolbar_topmost: None,
            last_lyric_owner_hwnd: 0,
            last_toolbar_owner_hwnd: 0,
            lyric_hwnd: 0,
            toolbar_hwnd: 0,
            lyric_style_initialized: false,
            toolbar_style_initialized: false,
            win_hook_installed: false,
            win_event_hooks: Vec::new(),
            hooked_explorer_pid: 0,
            last_anchored_slot: None,
            last_taskbar_al: None,
            last_taskbar_edge: None,
            last_taskbar_size_pref: None,
            last_taskbar_autohide: None,
            last_tb_rect_fast: None,
            transition_started_at: None,
            transition_last_candidate: None,
            transition_last_tb_rect: None,
            transition_stable_ticks: 0,
            slide_anim: None,
            active_slide_rect: None,
            hover_enter_at: None,
            hover_leave_at: None,
            cursor_in_toolbar_unlock_zone: false,
            toolbar_hide_deadline: None,
            last_fg_hwnd: 0,
            last_probe_at: Instant::now() - Duration::from_secs(10),
            cached_probe: None,
            prev_lbutton_down: false,
            native_drag_press_at: None,
            last_tray_labels: None,
            force_slow_check: false,
            last_topmost_reassert_at: Instant::now() - Duration::from_secs(10),
            taskbar_slot_miss_streak: 0,
        }
    }
}

/// 任务栏/桌面双栖歌词双窗口状态机，负责槽位探测、自动回退、点击穿透与非阻塞主线程调度。
#[derive(Clone)]
pub struct LyricWindowManager {
    pub(super) inner: Arc<Mutex<RuntimeInternal>>,
    pub(super) tray_handles: Arc<Mutex<Option<TrayMenuHandles>>>,
    pub(super) locale_state: Arc<Mutex<Option<LocaleTextsState>>>,
    pub(super) config_mgr: Arc<Mutex<Option<Arc<ConfigManager>>>>,
    pub(super) monitor_started: Arc<AtomicBool>,
    pub(super) monitor_stop: Arc<AtomicBool>,
    pub(super) monitor_handle: Arc<Mutex<Option<std::thread::JoinHandle<()>>>>,
    pub(super) ui_apply_queued: Arc<AtomicBool>,
    pub(super) drag_move_only_queued: Arc<AtomicBool>,
    pub(super) drag_probe_inflight: Arc<AtomicBool>,
    pub(super) topmost_reassert_queued: Arc<AtomicBool>,
    pub(super) env_dirty: Arc<AtomicBool>,
    pub(super) force_win32_resync: Arc<AtomicBool>,
    pub(super) wake_pair: Arc<(Mutex<bool>, Condvar)>,
    pub(super) main_thread_id: std::thread::ThreadId,
}

impl LyricWindowManager {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(RuntimeInternal::new())),
            tray_handles: Arc::new(Mutex::new(None)),
            locale_state: Arc::new(Mutex::new(None)),
            config_mgr: Arc::new(Mutex::new(None)),
            monitor_started: Arc::new(AtomicBool::new(false)),
            monitor_stop: Arc::new(AtomicBool::new(false)),
            monitor_handle: Arc::new(Mutex::new(None)),
            ui_apply_queued: Arc::new(AtomicBool::new(false)),
            drag_move_only_queued: Arc::new(AtomicBool::new(false)),
            drag_probe_inflight: Arc::new(AtomicBool::new(false)),
            topmost_reassert_queued: Arc::new(AtomicBool::new(false)),
            env_dirty: Arc::new(AtomicBool::new(false)),
            force_win32_resync: Arc::new(AtomicBool::new(false)),
            wake_pair: Arc::new((Mutex::new(false), Condvar::new())),
            main_thread_id: std::thread::current().id(),
        }
    }

    pub(super) fn ensure_lyric_windows_created(&self, app: &AppHandle) -> Result<(), String> {
        if app.get_webview_window("desktop-lyric").is_some()
            && app.get_webview_window("lyric-toolbar").is_some()
        {
            return Ok(());
        }
        if std::thread::current().id() == self.main_thread_id {
            return crate::build_lyric_windows_on_main_thread(app);
        }
        let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
        let app_clone = app.clone();
        app.run_on_main_thread(move || {
            let res = crate::build_lyric_windows_on_main_thread(&app_clone);
            let _ = tx.send(res);
        })
        .map_err(|e| format!("投递歌词副窗创建任务失败: {e}"))?;
        rx.recv()
            .map_err(|_| "歌词副窗创建线程响应通道意外关闭".to_string())?
    }

    /// 绑定配置管理器，用于持久化桌面歌词落位坐标。
    pub fn bind_config_manager(&self, config_mgr: Arc<ConfigManager>) {
        *self.config_mgr.lock() = Some(config_mgr);
    }

    /// 绑定多语言文案状态，用于实时刷新系统托盘菜单文字。
    pub fn bind_locale_state(&self, locale_state: LocaleTextsState) {
        *self.locale_state.lock() = Some(locale_state);
    }

    /// 语言切换后异步切回主线程刷新全部托盘菜单文案。
    pub fn refresh_tray_labels(&self, app: &AppHandle) {
        let mgr = self.clone();
        let _ = app.run_on_main_thread(move || {
            let state = mgr.inner.lock().state.clone();
            mgr.apply_tray_labels_on_main_thread(&state);
        });
    }

    pub(super) fn persist_desktop_pos(&self, pos: Option<(i32, i32)>) {
        let cfg_opt = self.config_mgr.lock().clone();
        if let Some(cfg_mgr) = cfg_opt {
            let next_arr = pos.map(|(x, y)| [x, y]);
            cfg_mgr.update_fast(|cfg| {
                if cfg.desktop_lyric_pos != next_arr {
                    cfg.desktop_lyric_pos = next_arr;
                    true
                } else {
                    false
                }
            });
        }
    }

    /// 立即唤醒后台监控线程（由 WinEventHook 在前台、窗口尺寸或任务栏变化时触发）。
    pub fn wake_monitor(&self) {
        let (lock, cvar) = &*self.wake_pair;
        let mut signaled = lock.lock();
        *signaled = true;
        cvar.notify_all();
    }

    /// 启动阶段从持久化配置注入初始歌词窗口偏好（须在 `bind_tray_handles` 与 `sync_now` 之前调用）。
    pub fn apply_initial_preferences(
        &self,
        preferred_mode: &str,
        locked: bool,
        auto_hide_fullscreen: bool,
        always_on_top: bool,
        initial_desktop_pos: Option<[i32; 2]>,
    ) {
        let normalized_mode = if preferred_mode == "desktop" {
            "desktop"
        } else {
            "taskbar"
        };
        let mut rt = self.inner.lock();
        rt.state.preferred_mode = normalized_mode.to_string();
        if normalized_mode == "desktop" || rt.state.taskbar_auto_hide {
            let (desk_w, desk_h) = effective_desktop_stage_dp(rt.state.desktop_display_scale);
            rt.state.effective_mode = "desktop".to_string();
            rt.state.auto_fallback = normalized_mode == "taskbar" && rt.state.taskbar_auto_hide;
            rt.state.slot_width_logical = desk_w;
            rt.state.slot_height_logical = desk_h;
        } else {
            rt.state.effective_mode = "taskbar".to_string();
            rt.state.auto_fallback = false;
        }
        if let Some([x, y]) = initial_desktop_pos {
            let scale = rt.state.scale_factor.max(1.0);
            let (desk_w, desk_h) = effective_desktop_stage_dp(rt.state.desktop_display_scale);
            let w = (desk_w * scale).round() as i32;
            let h = (desk_h * scale).round() as i32;
            #[cfg(target_os = "windows")]
            let clamped = win32_impl::clamp_rect_to_nearest_monitor((x, y, w, h), scale);
            #[cfg(not(target_os = "windows"))]
            let clamped = (x, y);
            rt.desktop_pos = Some(clamped);
        }
        rt.state.locked = locked;
        rt.state.auto_hide_fullscreen = auto_hide_fullscreen;
        rt.state.always_on_top = always_on_top;
        rt.last_emitted_state = rt.state.clone();
    }

    /// 绑定系统托盘菜单句柄并同步初始文案（须在主线程 setup 中调用）。
    pub fn bind_tray_handles(&self, handles: TrayMenuHandles) {
        *self.tray_handles.lock() = Some(handles);
        let state = self.inner.lock().state.clone();
        self.apply_tray_labels_on_main_thread(&state);
    }

    /// 读取当前歌词窗口状态快照。
    pub fn snapshot(&self) -> LyricWindowState {
        self.inner.lock().state.clone()
    }
}
