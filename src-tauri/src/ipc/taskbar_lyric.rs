use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};
use serde::Serialize;
use tauri::menu::MenuItem;
use tauri::{AppHandle, Emitter, Manager, State};
#[cfg(not(target_os = "windows"))]
use tauri::{PhysicalPosition, PhysicalSize};

use crate::config::{ConfigManager, SettingsConfig};
use crate::locale::{BackendLocaleTexts, LocaleTextsState};

const TASKBAR_MIN_SLOT_DP: f64 = 160.0;
const TASKBAR_RESTORE_SLOT_DP: f64 = 200.0;
const TASKBAR_IDEAL_SLOT_DP: f64 = 264.0;
const TASKBAR_VERTICAL_MIN_SLOT_DP: f64 = 140.0;
const TASKBAR_VERTICAL_RESTORE_SLOT_DP: f64 = 180.0;
const TASKBAR_VERTICAL_IDEAL_SLOT_DP: f64 = 264.0;
const DESKTOP_STAGE_HEIGHT_DP: f64 = 124.0;
const DESKTOP_WIDTH_DP: f64 = 760.0;
const DESKTOP_VISIBLE_PAD_V_DP: f64 = 18.0;
const DESKTOP_TOOLBAR_GAP_INSET_DP: f64 = 17.0;
const REFERENCE_MONITOR_SHORT_SIDE_DP: f64 = 1440.0;
const DESKTOP_DISPLAY_SCALE_MIN: f64 = 0.68;
const DESKTOP_DISPLAY_SCALE_MAX: f64 = 1.65;
const TOOLBAR_VISUAL_WIDTH_DP: f64 = 224.0;
const TOOLBAR_VISUAL_HEIGHT_DP: f64 = 34.0;
const TOOLBAR_SHADOW_PAD_X_DP: f64 = 18.0;
const TOOLBAR_SHADOW_PAD_Y_DP: f64 = 9.0;
pub(crate) const TOOLBAR_CAPSULE_WIDTH_DP: f64 =
    TOOLBAR_VISUAL_WIDTH_DP + TOOLBAR_SHADOW_PAD_X_DP * 2.0;
// 歌词悬浮呼出热区与工具栏视觉宽度共用单一基准，每侧保留 4dp 容错余量
const TASKBAR_HOVER_WIDTH_DP: f64 = TOOLBAR_VISUAL_WIDTH_DP + 8.0;
const TOOLBAR_UNLOCK_VISUAL_WIDTH_DP: f64 = TOOLBAR_VISUAL_HEIGHT_DP;
const TOOLBAR_UNLOCK_HIT_HALF_WIDTH_DP: f64 = TOOLBAR_UNLOCK_VISUAL_WIDTH_DP * 0.5 + 7.0;
pub(crate) const TOOLBAR_HEIGHT_DP: f64 =
    TOOLBAR_VISUAL_HEIGHT_DP + TOOLBAR_SHADOW_PAD_Y_DP * 2.0;
const TOOLBAR_HIDE_GRACE_MS: u64 = 240;
const TOOLBAR_CLOSE_HIDE_MS: u64 = 105;
const MODE_SWITCH_EXIT_MS: u64 = 140;
const LYRIC_HIDE_EXIT_MS: u64 = 150;
const LYRIC_HIDE_EXIT_WITH_TOOLBAR_MS: u64 = 200;
const SNAP_DOCK_DURATION_MS: f64 = 140.0;
const DRAG_PROBE_REFRESH_MS: u64 = 320;
const HOVER_REVEAL_UNLOCKED_MS: u64 = 280;
const HOVER_REVEAL_LOCKED_MS: u64 = 900;
const HOVER_LEAVE_GRACE_MS: u64 = 50;
const SLOT_HYSTERESIS_PHYS: i32 = 8;
const TOPMOST_REASSERT_THROTTLE_MS: u64 = 180;
const SLOT_TRANSITION_MIN_SETTLE_MS: u64 = 260;
const SLOT_TRANSITION_MAX_SETTLE_MS: u64 = 640;
const SLOT_SLIDE_DURATION_MS: f64 = 160.0;
const FALLBACK_CONSECUTIVE_MISSES: u8 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TaskbarEdge {
    Bottom,
    Top,
    Left,
    Right,
}

impl TaskbarEdge {
    fn as_str(self) -> &'static str {
        match self {
            Self::Bottom => "bottom",
            Self::Top => "top",
            Self::Left => "left",
            Self::Right => "right",
        }
    }

    fn is_vertical(self) -> bool {
        matches!(self, Self::Left | Self::Right)
    }

    fn min_slot_dp(self) -> f64 {
        if self.is_vertical() {
            TASKBAR_VERTICAL_MIN_SLOT_DP
        } else {
            TASKBAR_MIN_SLOT_DP
        }
    }

    fn restore_slot_dp(self) -> f64 {
        if self.is_vertical() {
            TASKBAR_VERTICAL_RESTORE_SLOT_DP
        } else {
            TASKBAR_RESTORE_SLOT_DP
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ToolbarSide {
    Top,
    Bottom,
    Left,
    Right,
}

impl ToolbarSide {
    fn as_str(self) -> &'static str {
        match self {
            Self::Top => "top",
            Self::Bottom => "bottom",
            Self::Left => "left",
            Self::Right => "right",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DragSnapStage {
    None,
    Approaching,
    Ready,
}

impl DragSnapStage {
    fn as_str(self) -> &'static str {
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
struct PhysicalRect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

impl PhysicalRect {
    fn width(self) -> i32 {
        (self.right - self.left).max(0)
    }

    fn height(self) -> i32 {
        (self.bottom - self.top).max(0)
    }

    fn contains(self, x: i32, y: i32) -> bool {
        x >= self.left && x <= self.right && y >= self.top && y <= self.bottom
    }

    fn padded(self, pad: i32) -> Self {
        Self {
            left: self.left - pad,
            top: self.top - pad,
            right: self.right + pad,
            bottom: self.bottom + pad,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct TaskbarSlotProbe {
    taskbar_rect: PhysicalRect,
    edge: TaskbarEdge,
    is_centered_pref: bool,
    is_autohide: bool,
    slot_rect: Option<PhysicalRect>,
    slot_width_dp: f64,
    slot_height_dp: f64,
    slot_length_dp: f64,
    taskbar_height_dp: f64,
    tb_scale: f64,
}

#[derive(Debug, Clone, Copy)]
struct SlideAnimState {
    from: (i32, i32, i32, i32),
    to: (i32, i32, i32, i32),
    started_at: Instant,
    duration_ms: f64,
}

#[derive(Debug, Clone, Copy)]
struct SnapDockAnimState {
    from: (i32, i32, i32, i32),
    to: (i32, i32, i32, i32),
    started_at: Instant,
    duration_ms: f64,
    target_probe: TaskbarSlotProbe,
}

struct RuntimeInternal {
    state: LyricWindowState,
    last_emitted_state: LyricWindowState,
    desktop_pos: Option<(i32, i32)>,
    is_dragging: bool,
    drag_cursor_offset: Option<(i32, i32)>,
    drag_current_rect: Option<(i32, i32, i32, i32)>,
    drag_start_cursor: Option<(i32, i32)>,
    drag_has_moved: bool,
    drag_box_size_dp: (f64, f64),
    drag_pulled_from_taskbar: bool,
    drag_unlocked_resnap: bool,
    drag_last_probe_at: Instant,
    drag_last_theme_check_at: Instant,
    snap_dock_anim: Option<SnapDockAnimState>,
    active_snap_dock_rect: Option<(i32, i32, i32, i32)>,
    mode_switch_pending: Option<(String, Instant)>,
    // 开关关闭或全屏自动隐藏后延后执行 SW_HIDE 的截止时间，等待前端完成 140ms 退场动画
    visibility_exit_deadline: Option<Instant>,
    // 主线程应用的窗口几何与样式状态缓存（边沿触发，避免重复调用引发 DWM 重绘闪烁）
    last_lyric_rect: Option<(i32, i32, i32, i32)>,
    last_toolbar_rect: Option<(i32, i32, i32, i32)>,
    last_lyric_visible: Option<bool>,
    last_toolbar_visible: Option<bool>,
    last_ignore_cursor: Option<bool>,
    last_toolbar_ignore_cursor: Option<bool>,
    last_lyric_topmost: Option<bool>,
    last_toolbar_topmost: Option<bool>,
    last_lyric_owner_hwnd: isize,
    last_toolbar_owner_hwnd: isize,
    // 原始 Win32 HWND 缓存（0 表示尚未初始化，后台监控线程仅调用只读 GetWindowRect）
    lyric_hwnd: isize,
    toolbar_hwnd: isize,
    lyric_style_initialized: bool,
    toolbar_style_initialized: bool,
    win_hook_installed: bool,
    win_event_hooks: Vec<isize>,
    hooked_explorer_pid: u32,
    last_anchored_slot: Option<PhysicalRect>,
    last_taskbar_al: Option<bool>,
    last_taskbar_edge: Option<TaskbarEdge>,
    last_taskbar_size_pref: Option<(Option<u32>, Option<u32>)>,
    last_taskbar_autohide: Option<bool>,
    last_tb_rect_fast: Option<PhysicalRect>,
    transition_started_at: Option<Instant>,
    transition_last_candidate: Option<PhysicalRect>,
    transition_last_tb_rect: Option<PhysicalRect>,
    transition_stable_ticks: u8,
    slide_anim: Option<SlideAnimState>,
    active_slide_rect: Option<(i32, i32, i32, i32)>,
    hover_enter_at: Option<Instant>,
    hover_leave_at: Option<Instant>,
    cursor_in_toolbar_unlock_zone: bool,
    // 悬停退出后延后隐藏工具栏 HWND 的截止时间，等待前端收起动画完成
    toolbar_hide_deadline: Option<Instant>,
    last_fg_hwnd: isize,
    last_probe_at: Instant,
    cached_probe: Option<TaskbarSlotProbe>,
    prev_lbutton_down: bool,
    native_drag_press_at: Option<(Instant, i32, i32)>,
    last_tray_labels: Option<[String; 6]>,
    force_slow_check: bool,
    last_topmost_reassert_at: Instant,
    // 非自动隐藏任务栏模式下连续探测不到可用槽位的次数，用于过滤瞬态 UIA 扰动
    taskbar_slot_miss_streak: u8,
}

fn compute_desktop_display_scale(mon_width_phys: u32, mon_height_phys: u32, dpi_scale: f64) -> f64 {
    let safe_dpi = dpi_scale.max(1.0);
    let w_dp = mon_width_phys as f64 / safe_dpi;
    let h_dp = mon_height_phys as f64 / safe_dpi;
    let short_dp = w_dp.min(h_dp);
    if short_dp <= 100.0 {
        return 1.0;
    }
    (short_dp / REFERENCE_MONITOR_SHORT_SIDE_DP)
        .clamp(DESKTOP_DISPLAY_SCALE_MIN, DESKTOP_DISPLAY_SCALE_MAX)
}

fn effective_desktop_stage_dp(desktop_display_scale: f64) -> (f64, f64) {
    let ds = desktop_display_scale.clamp(DESKTOP_DISPLAY_SCALE_MIN, DESKTOP_DISPLAY_SCALE_MAX);
    (
        (DESKTOP_WIDTH_DP * ds).round(),
        (DESKTOP_STAGE_HEIGHT_DP * ds).round(),
    )
}

impl RuntimeInternal {
    fn new() -> Self {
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
    inner: Arc<Mutex<RuntimeInternal>>,
    tray_handles: Arc<Mutex<Option<TrayMenuHandles>>>,
    locale_state: Arc<Mutex<Option<LocaleTextsState>>>,
    config_mgr: Arc<Mutex<Option<Arc<ConfigManager>>>>,
    monitor_started: Arc<AtomicBool>,
    monitor_stop: Arc<AtomicBool>,
    monitor_handle: Arc<Mutex<Option<std::thread::JoinHandle<()>>>>,
    ui_apply_queued: Arc<AtomicBool>,
    drag_move_only_queued: Arc<AtomicBool>,
    drag_probe_inflight: Arc<AtomicBool>,
    topmost_reassert_queued: Arc<AtomicBool>,
    env_dirty: Arc<AtomicBool>,
    force_win32_resync: Arc<AtomicBool>,
    wake_pair: Arc<(Mutex<bool>, Condvar)>,
    main_thread_id: std::thread::ThreadId,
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

    fn ensure_lyric_windows_created(&self, app: &AppHandle) -> Result<(), String> {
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

    fn persist_desktop_pos(&self, pos: Option<(i32, i32)>) {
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

    // 拖拽纯位移主线程通道：跳过布局查询与 Z 序重排，仅更新已缓存 HWND 坐标
    fn request_drag_move_apply(&self, app: &AppHandle) {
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
            eprintln!("投递拖拽快速位移任务失败: {}", err);
        }
    }

    // 在独立后台线程异步刷新任务栏槽位，避免 UIA 遍历阻塞 4ms 拖拽步进
    fn spawn_async_drag_probe(&self) {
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

    // 非阻塞投递 UI 同步任务到主线程，合并高频连续触发
    fn request_ui_apply(&self, app: &AppHandle) {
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

    fn request_topmost_reassert(&self, app: &AppHandle) {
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

    fn apply_tray_labels_on_main_thread(&self, state: &LyricWindowState) {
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

    fn emit_state_if_needed(&self, app: &AppHandle) {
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
            if rt.state.effective_mode == "taskbar" {
                rt.state.backdrop_tone = if win32_impl::detect_taskbar_is_light() {
                    "light".to_string()
                } else {
                    "dark".to_string()
                };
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
        }
        let next = self.sync_now(app)?;
        self.emit_state_if_needed(app);
        Ok(next)
    }

    /// 从任务栏模式拖拽拉出至桌面模式，以物理光标坐标为中心启动非阻塞拖拽追踪并开启离栏防回吸护栏。
    /// 若调用时物理左键已抬起则立即结算拖拽；未找到 `desktop-lyric` 窗口时返回 `Err`。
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

        self.emit_state_if_needed(app);
        self.request_ui_apply(app);
        self.wake_monitor();

        if !mouse_down {
            return self.finish_drag(app, false);
        }

        Ok(next_state)
    }

    /// 启动桌面歌词非阻塞拖拽追踪，可选传入前端实测歌词盒逻辑尺寸（dp）用于磁吸边界计算。
    /// 锁定态下直接返回 `Ok(())`；若调用时物理左键已抬起则立即结算拖拽；未找到窗口返回 `Err`。
    pub fn start_drag(
        &self,
        app: &AppHandle,
        drag_box_width_dp: Option<f64>,
        drag_box_height_dp: Option<f64>,
    ) -> Result<(), String> {
        if app.get_webview_window("desktop-lyric").is_none() {
            return Err("未找到 desktop-lyric 窗口实例".to_string());
        }

        // 在独立已初始化 COM 的后台线程异步刷新槽位，严禁阻塞 Tokio 线程或失败污染缓存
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
                rt.drag_box_size_dp = (
                    bw.clamp(140.0, desk_w),
                    bh.clamp(40.0, desk_h),
                );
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

    /// 结束当前拖拽并结算位置：满足磁吸 `Ready` 条件时启动 140ms 收拢入槽动画，否则钳制至最近显示器边界保存坐标。
    /// `require_mouse_up` 为 `true` 且 Windows 物理左键仍按下时忽略本次结束请求。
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
                    #[cfg(target_os = "windows")]
                    let (clamped_x, clamped_y) =
                        win32_impl::clamp_rect_to_nearest_monitor(ft, scale);
                    #[cfg(not(target_os = "windows"))]
                    let (clamped_x, clamped_y) = (ft.0, ft.1);
                    rt.desktop_pos = Some((clamped_x, clamped_y));
                    persisted_pos = Some((clamped_x, clamped_y));

                    // 松手后若光标仍落在桌面歌词交互热区内，零延迟立即重现上方功能区
                    if !rt.state.locked {
                        if let Some((cx, cy)) = cursor_opt {
                            let final_win_rc = PhysicalRect {
                                left: clamped_x,
                                top: clamped_y,
                                right: clamped_x + ft.2,
                                bottom: clamped_y + ft.3,
                            };
                            let hot_rc = compute_hover_trigger_rect(
                                final_win_rc,
                                "desktop",
                                &rt.state.taskbar_edge,
                                scale,
                                rt.state.desktop_display_scale,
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

    fn probe_cached_or_fresh(
        inner: &Arc<Mutex<RuntimeInternal>>,
        force: bool,
    ) -> Option<TaskbarSlotProbe> {
        let need_refresh = {
            let rt = inner.lock();
            force
                || rt.cached_probe.is_none()
                || rt.last_probe_at.elapsed() >= Duration::from_millis(450)
        };
        if !need_refresh {
            return inner.lock().cached_probe;
        }

        #[cfg(target_os = "windows")]
        let fresh = win32_impl::probe_taskbar_slot();
        #[cfg(not(target_os = "windows"))]
        let fresh = None;

        #[cfg(target_os = "windows")]
        let fallback_keep_prev = if fresh.is_none() && !win32_impl::is_taskbar_autohide_fast() {
            win32_impl::read_taskbar_edge_and_rect_fast()
        } else {
            None
        };
        #[cfg(not(target_os = "windows"))]
        let fallback_keep_prev: Option<(TaskbarEdge, PhysicalRect)> = None;

        let mut rt = inner.lock();
        // 当本次 UIA 探测处于盲态（返回 None），但任务栏仍可见且位置未变时保留上一次有效槽位缓存，防止误触发桌面回退
        if fresh.is_none() {
            if let (Some((edge_now, rc_tb_now)), Some(prev)) = (fallback_keep_prev, rt.cached_probe)
            {
                if !prev.is_autohide
                    && prev.slot_rect.is_some()
                    && prev.edge == edge_now
                    && prev.taskbar_rect == rc_tb_now
                {
                    rt.last_probe_at = Instant::now();
                    return Some(prev);
                }
            }
        }

        // 对任务栏槽位应用 8px 主轴迟滞防抖；若任务栏矩形、停靠边或横轴厚度变化则立即失效缓存
        let prev_probe = rt.cached_probe;
        let stabilized = fresh.map(|mut p| {
            if let (Some(new_slot), Some(prev_slot), Some(prev_p)) =
                (p.slot_rect, rt.last_anchored_slot, prev_probe)
            {
                if should_reuse_anchored_slot(
                    prev_p.taskbar_rect,
                    prev_p.edge,
                    prev_slot,
                    &p,
                    new_slot,
                ) {
                    p.slot_rect = Some(prev_slot);
                    p.slot_width_dp = prev_slot.width() as f64 / p.tb_scale;
                    p.slot_height_dp = prev_slot.height() as f64 / p.tb_scale;
                    p.slot_length_dp = if p.edge.is_vertical() {
                        p.slot_height_dp
                    } else {
                        p.slot_width_dp
                    };
                } else {
                    rt.last_anchored_slot = Some(new_slot);
                }
            } else {
                rt.last_anchored_slot = p.slot_rect;
            }
            p
        });

        rt.cached_probe = stabilized;
        rt.last_probe_at = Instant::now();
        stabilized
    }

    fn invalidate_win32_caches(rt: &mut RuntimeInternal) {
        rt.last_lyric_rect = None;
        rt.last_toolbar_rect = None;
        rt.last_lyric_visible = None;
        rt.last_toolbar_visible = None;
        rt.last_ignore_cursor = None;
        rt.last_toolbar_ignore_cursor = None;
        rt.last_lyric_topmost = None;
        rt.last_toolbar_topmost = None;
        rt.last_lyric_owner_hwnd = 0;
        rt.last_toolbar_owner_hwnd = 0;
    }

    fn recompute_mode_and_layout(rt: &mut RuntimeInternal, probe_opt: Option<&TaskbarSlotProbe>) {
        #[cfg(target_os = "windows")]
        let autohide = probe_opt
            .map(|p| p.is_autohide)
            .unwrap_or_else(win32_impl::is_taskbar_autohide_fast);
        #[cfg(not(target_os = "windows"))]
        let autohide = false;

        rt.state.taskbar_auto_hide = autohide;

        if autohide {
            let (desk_w, desk_h) = effective_desktop_stage_dp(rt.state.desktop_display_scale);
            rt.taskbar_slot_miss_streak = 0;
            rt.state.effective_mode = "desktop".to_string();
            rt.state.auto_fallback = rt.state.preferred_mode == "taskbar";
            rt.state.slot_width_logical = desk_w;
            rt.state.slot_height_logical = desk_h;
            rt.state.top_dock_logical = 0.0;
            return;
        }

        if rt.state.preferred_mode == "taskbar" {
            if let Some(p) = probe_opt {
                if p.slot_rect.is_some() && p.slot_length_dp >= p.edge.min_slot_dp() {
                    let tb_side = match p.edge {
                        TaskbarEdge::Bottom => ToolbarSide::Top,
                        TaskbarEdge::Top => ToolbarSide::Bottom,
                        TaskbarEdge::Left => ToolbarSide::Right,
                        TaskbarEdge::Right => ToolbarSide::Left,
                    };
                    rt.taskbar_slot_miss_streak = 0;
                    rt.state.effective_mode = "taskbar".to_string();
                    rt.state.auto_fallback = false;
                    rt.state.slot_width_logical = p.slot_width_dp;
                    rt.state.slot_height_logical = p.slot_height_dp;
                    rt.state.taskbar_height_logical = p.taskbar_height_dp;
                    rt.state.top_dock_logical = 0.0;
                    rt.state.scale_factor = p.tb_scale;
                    rt.state.taskbar_edge = p.edge.as_str().to_string();
                    rt.state.toolbar_side = tb_side.as_str().to_string();
                    rt.state.toolbar_above = tb_side == ToolbarSide::Top;
                    return;
                }
            }
            // 任务栏空间不足或暂不可探测：回退桌面模式并保留 auto_fallback 标记以便空间恢复后自动嵌回
            let (desk_w, desk_h) = effective_desktop_stage_dp(rt.state.desktop_display_scale);
            rt.state.effective_mode = "desktop".to_string();
            rt.state.auto_fallback = true;
            rt.state.slot_width_logical = desk_w;
            rt.state.slot_height_logical = desk_h;
            rt.state.top_dock_logical = 0.0;
            return;
        }

        let (desk_w, desk_h) = effective_desktop_stage_dp(rt.state.desktop_display_scale);
        rt.taskbar_slot_miss_streak = 0;
        rt.state.effective_mode = "desktop".to_string();
        rt.state.auto_fallback = false;
        rt.state.slot_width_logical = desk_w;
        rt.state.slot_height_logical = desk_h;
        rt.state.top_dock_logical = 0.0;
    }

    fn reset_transient_motion_and_hover(rt: &mut RuntimeInternal) {
        rt.transition_started_at = None;
        rt.transition_last_candidate = None;
        rt.transition_last_tb_rect = None;
        rt.transition_stable_ticks = 0;
        rt.state.slot_transitioning = false;
        rt.state.mode_switching = false;
        rt.mode_switch_pending = None;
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
        rt.state.hover_active = false;
        rt.hover_enter_at = None;
        rt.hover_leave_at = None;
        rt.cursor_in_toolbar_unlock_zone = false;
    }

    fn begin_visibility_exit(rt: &mut RuntimeInternal) {
        let now = Instant::now();
        let had_toolbar = rt.state.hover_active
            || rt
                .toolbar_hide_deadline
                .map(|d| now < d)
                .unwrap_or(false);
        Self::reset_transient_motion_and_hover(rt);
        let lyric_exit_ms = if had_toolbar {
            LYRIC_HIDE_EXIT_WITH_TOOLBAR_MS
        } else {
            LYRIC_HIDE_EXIT_MS
        };
        let lyric_exit_deadline = now + Duration::from_millis(lyric_exit_ms);
        if had_toolbar {
            // 关闭退场时工具栏先行快速收拢隐藏（105ms），先于歌词本体（200ms）结束
            let tb_exit_deadline = now + Duration::from_millis(TOOLBAR_CLOSE_HIDE_MS);
            rt.toolbar_hide_deadline = Some(
                rt.toolbar_hide_deadline
                    .map(|prev| prev.min(tb_exit_deadline))
                    .unwrap_or(tb_exit_deadline),
            );
        } else {
            rt.toolbar_hide_deadline = None;
        }
        if rt.visibility_exit_deadline.is_none() {
            rt.visibility_exit_deadline = Some(lyric_exit_deadline);
        }
        Self::recompute_visibility(rt);
    }

    fn recompute_visibility(rt: &mut RuntimeInternal) {
        if rt.state.visible && !rt.state.fullscreen_hidden {
            rt.visibility_exit_deadline = None;
            rt.state.visibility_exiting = false;
            rt.state.effective_visible = true;
        } else if let Some(deadline) = rt.visibility_exit_deadline {
            if Instant::now() < deadline {
                rt.state.visibility_exiting = true;
                rt.state.effective_visible = true;
            } else {
                rt.visibility_exit_deadline = None;
                rt.state.visibility_exiting = false;
                rt.state.effective_visible = false;
            }
        } else {
            rt.state.visibility_exiting = false;
            rt.state.effective_visible = false;
        }
    }

    fn compute_target_lyric_rect(
        rt: &RuntimeInternal,
        probe_opt: Option<&TaskbarSlotProbe>,
    ) -> Option<(i32, i32, i32, i32)> {
        if rt.state.effective_mode == "taskbar" {
            if let Some(p) = probe_opt {
                if let Some(slot) = p.slot_rect {
                    return Some((slot.left, slot.top, slot.width(), slot.height()));
                }
            }
            return None;
        }

        // 桌面悬浮模式：纯双行舞台尺寸（随屏幕逻辑分辨率相对 4K@150% 基准自适应）
        let scale = rt.state.scale_factor.max(1.0);
        let (desk_w, desk_h) = effective_desktop_stage_dp(rt.state.desktop_display_scale);
        let w = (desk_w * scale).round() as i32;
        let h = (desk_h * scale).round() as i32;

        if let Some((dx, dy)) = rt.desktop_pos {
            return Some((dx, dy, w, h));
        }

        Some((320, 720, w, h))
    }

    fn compute_target_toolbar_rect(
        lyric_rect: (i32, i32, i32, i32),
        scale: f64,
        desktop_display_scale: f64,
        work_area: Option<PhysicalRect>,
        taskbar_edge: Option<TaskbarEdge>,
    ) -> ((i32, i32, i32, i32), ToolbarSide) {
        let (lx, ly, lw, lh) = lyric_rect;
        let bounds = work_area.unwrap_or(PhysicalRect {
            left: 0,
            top: 0,
            right: lx + lw + 600,
            bottom: ly + lh + 200,
        });

        match taskbar_edge {
            Some(TaskbarEdge::Left) => {
                let tb_w = (TOOLBAR_HEIGHT_DP * scale).round() as i32;
                let tb_h = (TOOLBAR_CAPSULE_WIDTH_DP * scale).round() as i32;
                let tb_x = (lx + lw).min(bounds.right - 4 - tb_w);
                let center_y = ly + lh / 2;
                let max_y = (bounds.bottom - 4 - tb_h).max(bounds.top + 4);
                let tb_y = (center_y - tb_h / 2).clamp(bounds.top + 4, max_y);
                ((tb_x, tb_y, tb_w, tb_h), ToolbarSide::Right)
            }
            Some(TaskbarEdge::Right) => {
                let tb_w = (TOOLBAR_HEIGHT_DP * scale).round() as i32;
                let tb_h = (TOOLBAR_CAPSULE_WIDTH_DP * scale).round() as i32;
                let tb_x = (lx - tb_w).max(bounds.left + 4);
                let center_y = ly + lh / 2;
                let max_y = (bounds.bottom - 4 - tb_h).max(bounds.top + 4);
                let tb_y = (center_y - tb_h / 2).clamp(bounds.top + 4, max_y);
                ((tb_x, tb_y, tb_w, tb_h), ToolbarSide::Left)
            }
            Some(TaskbarEdge::Top) => {
                let tb_w = (TOOLBAR_CAPSULE_WIDTH_DP * scale).round() as i32;
                let tb_h = (TOOLBAR_HEIGHT_DP * scale).round() as i32;
                let center_x = lx + lw / 2;
                let max_x = (bounds.right - 4 - tb_w).max(bounds.left + 4);
                let tb_x = (center_x - tb_w / 2).clamp(bounds.left + 4, max_x);
                ((tb_x, ly + lh, tb_w, tb_h), ToolbarSide::Bottom)
            }
            _ => {
                let tb_w = (TOOLBAR_CAPSULE_WIDTH_DP * scale).round() as i32;
                let tb_h = (TOOLBAR_HEIGHT_DP * scale).round() as i32;
                let center_x = lx + lw / 2;
                let max_x = (bounds.right - 4 - tb_w).max(bounds.left + 4);
                let tb_x = (center_x - tb_w / 2).clamp(bounds.left + 4, max_x);
                let ds = desktop_display_scale.clamp(DESKTOP_DISPLAY_SCALE_MIN, DESKTOP_DISPLAY_SCALE_MAX);
                let inset = if taskbar_edge.is_none() {
                    (DESKTOP_TOOLBAR_GAP_INSET_DP * ds * scale).round() as i32
                } else {
                    0
                };

                // 优先在歌词顶缘上方弹出（桌面模式扣减透明边距以消除间隙）；距工作区顶边不足 4px 时向下翻转
                let above_y = ly - tb_h + inset;
                if above_y >= bounds.top + 4 {
                    ((tb_x, above_y, tb_w, tb_h), ToolbarSide::Top)
                } else {
                    ((tb_x, ly + lh - inset, tb_w, tb_h), ToolbarSide::Bottom)
                }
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

    fn step_active_drag(&self, app: &AppHandle) -> bool {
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

            // 严禁在拖拽步进线程同步调用 UIA probe_taskbar_slot()，改由后台线程异步刷新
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
    fn step_snap_dock_animation(&self, app: &AppHandle) -> bool {
        let mut need_apply = false;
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
                        if rt.state.effective_mode == "taskbar" {
                            rt.state.backdrop_tone = if win32_impl::detect_taskbar_is_light() {
                                "light".to_string()
                            } else {
                                "dark".to_string()
                            };
                        }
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

    fn step_slide_animation(&self, app: &AppHandle) -> bool {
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

    fn update_hover_state(&self, app: &AppHandle) -> bool {
        #[cfg(target_os = "windows")]
        let cursor_opt = win32_impl::get_cursor_pos();
        #[cfg(not(target_os = "windows"))]
        let cursor_opt: Option<(i32, i32)> = None;

        let Some((cx, cy)) = cursor_opt else {
            return false;
        };

        #[cfg(target_os = "windows")]
        let lbutton_down = win32_impl::is_left_mouse_down();
        #[cfg(not(target_os = "windows"))]
        let lbutton_down = false;

        let (
            effective_visible,
            visibility_exiting,
            effective_mode,
            is_dragging,
            slot_transitioning,
            mode_switching,
            hover_active,
            locked,
            toolbar_side,
            taskbar_edge,
            scale,
            desktop_display_scale,
            lyric_hwnd,
            toolbar_hwnd,
            drag_box_size_dp,
            prev_lbutton_down,
        ) = {
            let rt = self.inner.lock();
            (
                rt.state.effective_visible,
                rt.state.visibility_exiting,
                rt.state.effective_mode.clone(),
                rt.is_dragging,
                rt.state.slot_transitioning,
                rt.state.mode_switching,
                rt.state.hover_active,
                rt.state.locked,
                rt.state.toolbar_side.clone(),
                rt.state.taskbar_edge.clone(),
                rt.state.scale_factor.max(1.0),
                rt.state.desktop_display_scale,
                rt.lyric_hwnd,
                rt.toolbar_hwnd,
                rt.drag_box_size_dp,
                rt.prev_lbutton_down,
            )
        };

        if !effective_visible
            || visibility_exiting
            || is_dragging
            || slot_transitioning
            || mode_switching
            || lyric_hwnd == 0
        {
            let mut rt = self.inner.lock();
            rt.prev_lbutton_down = lbutton_down;
            rt.native_drag_press_at = None;
            return false;
        }

        #[cfg(target_os = "windows")]
        let Some(lyric_rc) = win32_impl::get_window_rect_raw(lyric_hwnd) else {
            return false;
        };
        #[cfg(not(target_os = "windows"))]
        let lyric_rc = PhysicalRect {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };

        #[cfg(target_os = "windows")]
        let toolbar_rc_opt = if hover_active && toolbar_hwnd != 0 {
            win32_impl::get_window_rect_raw(toolbar_hwnd)
        } else {
            None
        };
        #[cfg(not(target_os = "windows"))]
        let toolbar_rc_opt: Option<PhysicalRect> = None;

        let near_pad = (24.0 * scale).round() as i32;
        let near = lyric_rc.padded(near_pad).contains(cx, cy)
            || toolbar_rc_opt
                .map(|r| r.padded(near_pad).contains(cx, cy))
                .unwrap_or(false)
            || self.inner.lock().toolbar_hide_deadline.is_some();

        let active_lyric_rc = compute_hover_trigger_rect(
            lyric_rc,
            &effective_mode,
            &taskbar_edge,
            scale,
            desktop_display_scale,
        );

        let in_lyric = active_lyric_rc.contains(cx, cy);
        let drag_box_rc = compute_drag_box_rect(lyric_rc, scale, drag_box_size_dp);
        let drag_hit_rc = PhysicalRect {
            left: active_lyric_rc.left.min(drag_box_rc.left),
            top: active_lyric_rc.top.min(drag_box_rc.top),
            right: active_lyric_rc.right.max(drag_box_rc.right),
            bottom: active_lyric_rc.bottom.max(drag_box_rc.bottom),
        };
        let in_drag_hit = drag_hit_rc.contains(cx, cy);

        let is_vertical_toolbar =
            effective_mode == "taskbar" && (toolbar_side == "left" || toolbar_side == "right");

        // 工具栏热区剔除两端与外沿透明阴影边距，贴合可见胶囊并保持与歌词窗口零间隙桥接
        let in_toolbar = toolbar_rc_opt
            .map(|r| {
                let visual_len_dp = if locked {
                    TOOLBAR_UNLOCK_VISUAL_WIDTH_DP + 8.0
                } else {
                    TOOLBAR_VISUAL_WIDTH_DP + 8.0
                };
                let pad_edge = ((TOOLBAR_SHADOW_PAD_Y_DP - 2.0).max(0.0) * scale).round() as i32;
                if is_vertical_toolbar {
                    let hit_h = ((visual_len_dp * scale).round() as i32).min(r.height());
                    let center_y = r.top + r.height() / 2;
                    let half_h = hit_h / 2;
                    let hit_w = ((TOOLBAR_HEIGHT_DP * scale).round() as i32).min(r.width());
                    let (left, right) = if toolbar_side == "right" {
                        (r.left, (r.left + hit_w - pad_edge).max(r.left + 1))
                    } else {
                        ((r.right - hit_w + pad_edge).min(r.right - 1), r.right)
                    };
                    PhysicalRect {
                        left,
                        top: center_y - half_h,
                        right,
                        bottom: center_y - half_h + hit_h,
                    }
                    .contains(cx, cy)
                } else {
                    let hit_w = ((visual_len_dp * scale).round() as i32).min(r.width());
                    let center_x = r.left + r.width() / 2;
                    let half_w = hit_w / 2;
                    let (top, bottom) = if toolbar_side == "top" {
                        (r.top + pad_edge, r.bottom)
                    } else {
                        (r.top, r.bottom - pad_edge)
                    };
                    PhysicalRect {
                        left: center_x - half_w,
                        top,
                        right: center_x - half_w + hit_w,
                        bottom,
                    }
                    .contains(cx, cy)
                }
            })
            .unwrap_or(false);

        let covered_by_other = if effective_mode == "desktop"
            && !locked
            && !prev_lbutton_down
            && lbutton_down
            && in_drag_hit
            && !in_toolbar
        {
            #[cfg(target_os = "windows")]
            {
                win32_impl::is_point_covered_by_other_window(cx, cy, lyric_hwnd, toolbar_hwnd)
            }
            #[cfg(not(target_os = "windows"))]
            {
                false
            }
        } else {
            false
        };

        let unlock_half = (TOOLBAR_UNLOCK_HIT_HALF_WIDTH_DP * scale).round() as i32;
        let in_unlock_zone = if is_vertical_toolbar {
            let tb_center_y = toolbar_rc_opt
                .map(|r| r.top + r.height() / 2)
                .unwrap_or_else(|| lyric_rc.top + lyric_rc.height() / 2);
            (in_lyric || in_toolbar) && (cy - tb_center_y).abs() <= unlock_half
        } else {
            let tb_center_x = toolbar_rc_opt
                .map(|r| r.left + r.width() / 2)
                .unwrap_or_else(|| lyric_rc.left + lyric_rc.width() / 2);
            (in_lyric || in_toolbar) && (cx - tb_center_x).abs() <= unlock_half
        };

        #[cfg(target_os = "windows")]
        let suppress_hover_reveal = !hover_active
            && effective_mode == "taskbar"
            && in_lyric
            && (win32_impl::is_right_mouse_down() || win32_impl::is_taskbar_popup_menu_active());
        #[cfg(not(target_os = "windows"))]
        let suppress_hover_reveal = false;

        let need_unlock_hit_sync;
        let state_changed;
        let mut trigger_native_drag = false;
        {
            let mut rt = self.inner.lock();
            let prev_state = rt.state.clone();
            let prev_unlock_zone = rt.cursor_in_toolbar_unlock_zone;
            rt.cursor_in_toolbar_unlock_zone = in_unlock_zone;
            rt.prev_lbutton_down = lbutton_down;
            let now = Instant::now();

            if !lbutton_down
                || rt.state.locked
                || rt.is_dragging
                || rt.state.effective_mode != "desktop"
                || !rt.state.effective_visible
            {
                rt.native_drag_press_at = None;
            } else if !prev_lbutton_down && lbutton_down {
                if in_drag_hit && !in_toolbar && !covered_by_other {
                    rt.native_drag_press_at = Some((now, cx, cy));
                } else {
                    rt.native_drag_press_at = None;
                }
            } else if let Some((press_at, px, py)) = rt.native_drag_press_at {
                let dist2 = (cx - px) * (cx - px) + (cy - py) * (cy - py);
                if press_at.elapsed() >= Duration::from_millis(50) || dist2 >= 9 {
                    rt.native_drag_press_at = None;
                    trigger_native_drag = true;
                }
            }

            if !rt.state.hover_active {
                if in_lyric && !suppress_hover_reveal {
                    let reveal_ms = if rt.state.locked {
                        HOVER_REVEAL_LOCKED_MS
                    } else {
                        HOVER_REVEAL_UNLOCKED_MS
                    };
                    let entered = rt.hover_enter_at.get_or_insert(now);
                    if entered.elapsed() >= Duration::from_millis(reveal_ms) {
                        rt.state.hover_active = true;
                        rt.hover_leave_at = None;
                        rt.toolbar_hide_deadline = None;
                    }
                } else {
                    rt.hover_enter_at = None;
                }
            } else if in_lyric || in_toolbar {
                rt.hover_leave_at = None;
            } else {
                let left_at = rt.hover_leave_at.get_or_insert(now);
                if left_at.elapsed() >= Duration::from_millis(HOVER_LEAVE_GRACE_MS) {
                    rt.state.hover_active = false;
                    rt.hover_enter_at = None;
                    rt.hover_leave_at = None;
                    rt.toolbar_hide_deadline =
                        Some(now + Duration::from_millis(TOOLBAR_HIDE_GRACE_MS));
                }
            }

            need_unlock_hit_sync =
                rt.state.locked && rt.state.hover_active && prev_unlock_zone != in_unlock_zone;
            state_changed = prev_state != rt.state;
        }

        if trigger_native_drag {
            let _ = self.start_drag(app, None, None);
            return true;
        }

        // 统一交由主线程先完成 SW_SHOWNOACTIVATE / 穿透切换，再于 run_main_thread_ui_sync 末尾广播状态，避免入场动画在隐藏窗口期被吞掉
        #[cfg(target_os = "windows")]
        let toolbar_needs_resync = hover_active
            && toolbar_hwnd != 0
            && (!win32_impl::is_window_visible_by_raw_hwnd(toolbar_hwnd)
                || win32_impl::is_window_cloaked_by_raw_hwnd(toolbar_hwnd));
        #[cfg(not(target_os = "windows"))]
        let toolbar_needs_resync = false;

        if toolbar_needs_resync {
            tracing::debug!("检测到悬停工具栏处于隐藏或 cloaked 状态，触发强制重同步");
            self.force_win32_resync.store(true, Ordering::Release);
            self.request_ui_apply(app);
        } else if state_changed || need_unlock_hit_sync {
            self.request_ui_apply(app);
        }
        near
    }
}

// 计算呼出悬浮功能栏的交互触发热区：
// - 任务栏与桌面模式均将主轴宽度收束至 TASKBAR_HOVER_WIDTH_DP（由 TOOLBAR_VISUAL_WIDTH_DP + 每侧 4dp 余量派生）；
// - 桌面模式同时扣减上下按当前桌面自适应缩放的 DESKTOP_TOOLBAR_GAP_INSET_DP 透明留白，与工具栏零间隙桥接。
fn compute_hover_trigger_rect(
    lyric_rc: PhysicalRect,
    effective_mode: &str,
    taskbar_edge: &str,
    scale: f64,
    desktop_display_scale: f64,
) -> PhysicalRect {
    let safe_scale = scale.max(1.0);
    let max_hot_len = (TASKBAR_HOVER_WIDTH_DP * safe_scale).round() as i32;
    let is_vertical_tb =
        effective_mode == "taskbar" && (taskbar_edge == "left" || taskbar_edge == "right");

    if is_vertical_tb {
        if lyric_rc.height() > max_hot_len {
            let center_y = lyric_rc.top + lyric_rc.height() / 2;
            let half_h = max_hot_len / 2;
            PhysicalRect {
                left: lyric_rc.left,
                top: center_y - half_h,
                right: lyric_rc.right,
                bottom: center_y - half_h + max_hot_len,
            }
        } else {
            lyric_rc
        }
    } else {
        let (left, right) = if lyric_rc.width() > max_hot_len {
            let center_x = lyric_rc.left + lyric_rc.width() / 2;
            let half_w = max_hot_len / 2;
            (center_x - half_w, center_x - half_w + max_hot_len)
        } else {
            (lyric_rc.left, lyric_rc.right)
        };

        if effective_mode == "desktop" {
            let ds = desktop_display_scale.clamp(DESKTOP_DISPLAY_SCALE_MIN, DESKTOP_DISPLAY_SCALE_MAX);
            let inset_v = (DESKTOP_TOOLBAR_GAP_INSET_DP * ds * safe_scale).round() as i32;
            let min_h = (24.0 * safe_scale).round() as i32;
            if lyric_rc.height() - inset_v * 2 >= min_h {
                PhysicalRect {
                    left,
                    top: lyric_rc.top + inset_v,
                    right,
                    bottom: lyric_rc.bottom - inset_v,
                }
            } else {
                PhysicalRect {
                    left,
                    top: lyric_rc.top,
                    right,
                    bottom: lyric_rc.bottom,
                }
            }
        } else {
            PhysicalRect {
                left,
                top: lyric_rc.top,
                right,
                bottom: lyric_rc.bottom,
            }
        }
    }
}

fn compute_drag_box_rect(
    win_rect: PhysicalRect,
    scale: f64,
    drag_box_size_dp: (f64, f64),
) -> PhysicalRect {
    let safe_scale = scale.max(1.0);
    let box_w = ((drag_box_size_dp.0 * safe_scale).round() as i32).clamp(160, win_rect.width().max(160));
    let box_h = ((drag_box_size_dp.1 * safe_scale).round() as i32).clamp(48, win_rect.height().max(48));
    let pad_h = ((win_rect.width() - box_w) / 2).max(0);
    let pad_v = ((win_rect.height() - box_h) / 2).max(0);
    PhysicalRect {
        left: win_rect.left + pad_h,
        top: win_rect.top + pad_v,
        right: win_rect.right - pad_h,
        bottom: win_rect.bottom - pad_v,
    }
}

// 四方位 1/3 任务栏厚度磁吸判定：
// - Approaching：可见拖拽框边缘进入任务栏外侧 16dp 预警带但未越过 1/3 厚度；
// - Ready：拖拽框对应侧边缘越过任务栏 1/3 厚度（左/右任务栏同时允许光标横坐标触发）；
// - 任务栏自动隐藏或无满足最小长度的空槽时返回 None。
fn evaluate_drag_snap_stage(
    win_rect: PhysicalRect,
    cursor_pos: (i32, i32),
    probe: &TaskbarSlotProbe,
    scale: f64,
    drag_box_size_dp: (f64, f64),
) -> DragSnapStage {
    if probe.is_autohide || probe.slot_rect.is_none() || probe.slot_length_dp < probe.edge.min_slot_dp() {
        return DragSnapStage::None;
    }

    let safe_scale = scale.max(1.0);
    let box_rc = compute_drag_box_rect(win_rect, safe_scale, drag_box_size_dp);
    let approach_margin = (16.0 * safe_scale).round() as i32;
    let tb = probe.taskbar_rect;

    match probe.edge {
        TaskbarEdge::Bottom => {
            if box_rc.right <= tb.left || box_rc.left >= tb.right {
                return DragSnapStage::None;
            }
            let ready_y = tb.top + (tb.height() as f64 / 3.0).round() as i32;
            if box_rc.bottom >= ready_y {
                DragSnapStage::Ready
            } else if box_rc.bottom >= tb.top - approach_margin {
                DragSnapStage::Approaching
            } else {
                DragSnapStage::None
            }
        }
        TaskbarEdge::Top => {
            if box_rc.right <= tb.left || box_rc.left >= tb.right {
                return DragSnapStage::None;
            }
            let ready_y = tb.bottom - (tb.height() as f64 / 3.0).round() as i32;
            if box_rc.top <= ready_y {
                DragSnapStage::Ready
            } else if box_rc.top <= tb.bottom + approach_margin {
                DragSnapStage::Approaching
            } else {
                DragSnapStage::None
            }
        }
        TaskbarEdge::Left => {
            if box_rc.bottom <= tb.top || box_rc.top >= tb.bottom {
                return DragSnapStage::None;
            }
            let ready_x = tb.right - (tb.width() as f64 / 3.0).round() as i32;
            if box_rc.left <= ready_x || cursor_pos.0 <= ready_x {
                DragSnapStage::Ready
            } else if box_rc.left <= tb.right + approach_margin {
                DragSnapStage::Approaching
            } else {
                DragSnapStage::None
            }
        }
        TaskbarEdge::Right => {
            if box_rc.bottom <= tb.top || box_rc.top >= tb.bottom {
                return DragSnapStage::None;
            }
            let ready_x = tb.left + (tb.width() as f64 / 3.0).round() as i32;
            if box_rc.right >= ready_x || cursor_pos.0 >= ready_x {
                DragSnapStage::Ready
            } else if box_rc.right >= tb.left - approach_margin {
                DragSnapStage::Approaching
            } else {
                DragSnapStage::None
            }
        }
    }
}

fn slots_nearly_equal(a: PhysicalRect, b: PhysicalRect, tol: i32) -> bool {
    (a.left - b.left).abs() <= tol
        && (a.top - b.top).abs() <= tol
        && (a.right - b.right).abs() <= tol
        && (a.bottom - b.bottom).abs() <= tol
}

// 仅在任务栏外框与停靠边完全一致且横轴厚度零变化时，才允许对主轴应用 8px 迟滞防抖
fn should_reuse_anchored_slot(
    prev_tb_rect: PhysicalRect,
    prev_edge: TaskbarEdge,
    prev_slot: PhysicalRect,
    new_probe: &TaskbarSlotProbe,
    new_slot: PhysicalRect,
) -> bool {
    if prev_tb_rect != new_probe.taskbar_rect || prev_edge != new_probe.edge {
        return false;
    }
    let same_orient =
        (new_slot.width() > new_slot.height()) == (prev_slot.width() > prev_slot.height());
    if !same_orient {
        return false;
    }
    if new_probe.edge.is_vertical() {
        new_slot.left == prev_slot.left
            && new_slot.right == prev_slot.right
            && (new_slot.top - prev_slot.top).abs() <= SLOT_HYSTERESIS_PHYS
            && (new_slot.height() - prev_slot.height()).abs() <= SLOT_HYSTERESIS_PHYS
    } else {
        new_slot.top == prev_slot.top
            && new_slot.bottom == prev_slot.bottom
            && (new_slot.left - prev_slot.left).abs() <= SLOT_HYSTERESIS_PHYS
            && (new_slot.width() - prev_slot.width()).abs() <= SLOT_HYSTERESIS_PHYS
    }
}

// 判定 Win11 任务栏 XAML 浮层窗口是否属于真实打开的右键/系统弹出菜单，避免未激活的残留宿主误触发
fn is_active_xaml_taskbar_popup(
    passed_taskbar: bool,
    is_fg_window: bool,
    fg_is_taskbar_or_shell: bool,
    width: i32,
    height: i32,
    min_w: i32,
    min_h: i32,
) -> bool {
    !passed_taskbar
        && width > min_w
        && height > min_h
        && (is_fg_window || fg_is_taskbar_or_shell)
}

fn merge_occupied_and_extract_gaps(
    axis_start: i32,
    axis_end: i32,
    mut occupied: Vec<(i32, i32)>,
    pad: i32,
    min_len_phys: i32,
) -> Vec<(i32, i32)> {
    let mut free_gaps = Vec::new();
    if occupied.is_empty() {
        let gl = axis_start + pad;
        let gr = axis_end - pad;
        if gr - gl >= min_len_phys {
            free_gaps.push((gl, gr));
        }
        return free_gaps;
    }

    occupied.sort_by_key(|a| a.0);
    let mut merged: Vec<(i32, i32)> = Vec::with_capacity(occupied.len());
    for (l, r) in occupied {
        if let Some(last) = merged.last_mut() {
            if l <= last.1 + pad {
                last.1 = last.1.max(r);
                continue;
            }
        }
        merged.push((l, r));
    }

    if let Some(first) = merged.first() {
        let gl = axis_start + pad;
        let gr = first.0 - pad;
        if gr - gl >= min_len_phys {
            free_gaps.push((gl, gr));
        }
    }

    for win in merged.windows(2) {
        let gl = win[0].1 + pad;
        let gr = win[1].0 - pad;
        if gr - gl >= min_len_phys {
            free_gaps.push((gl, gr));
        }
    }

    if let Some(last) = merged.last() {
        let gl = last.1 + pad;
        let gr = axis_end - pad;
        if gr - gl >= min_len_phys {
            free_gaps.push((gl, gr));
        }
    }

    free_gaps
}

// 水平任务栏选槽策略：
// - 左侧任务栏（!is_centered_pref）：优先居中于任务栏中心，其次取最宽空隙居中；
// - 居中任务栏（is_centered_pref）：优先取中心线左侧最宽空隙并居中停靠，避免仅因右侧更宽而被挤至右侧。
fn select_horizontal_slot(
    rc_tb: PhysicalRect,
    free_gaps: &[(i32, i32)],
    is_centered_pref: bool,
    min_w_phys: i32,
    ideal_w_phys: i32,
) -> Option<(i32, i32)> {
    let valid_gaps: Vec<(i32, i32)> = free_gaps
        .iter()
        .copied()
        .filter(|&(gl, gr)| gr - gl >= min_w_phys)
        .collect();
    if valid_gaps.is_empty() {
        return None;
    }

    let tb_center_x = rc_tb.left + rc_tb.width() / 2;

    if is_centered_pref {
        if let Some(&(gl, gr)) = valid_gaps
            .iter()
            .filter(|&&(gl, gr)| (gl + gr) / 2 < tb_center_x && gl < tb_center_x - min_w_phys / 2)
            .max_by_key(|&&(l, r)| r - l)
        {
            let gw = gr - gl;
            let w = gw.min(ideal_w_phys);
            let l = gl + (gw - w) / 2;
            return Some((l, w));
        }
        let &(gl, gr) = valid_gaps.iter().max_by_key(|&&(l, r)| r - l)?;
        let gw = gr - gl;
        let w = gw.min(ideal_w_phys);
        let l = gl + (gw - w) / 2;
        return Some((l, w));
    }

    if let Some(&(gl, gr)) = valid_gaps
        .iter()
        .find(|&&(gl, gr)| gl <= tb_center_x - min_w_phys / 2 && gr >= tb_center_x + min_w_phys / 2)
    {
        let gw = gr - gl;
        let w = gw.min(ideal_w_phys);
        let l = (tb_center_x - w / 2).clamp(gl, gr - w);
        return Some((l, w));
    }

    let &(gl, gr) = valid_gaps.iter().max_by_key(|&&(l, r)| r - l)?;
    let gw = gr - gl;
    let w = gw.min(ideal_w_phys);
    let l = gl + (gw - w) / 2;
    Some((l, w))
}

fn select_vertical_slot(
    rc_tb: PhysicalRect,
    free_gaps: &[(i32, i32)],
    is_centered_pref: bool,
    min_h_phys: i32,
    ideal_h_phys: i32,
) -> Option<(i32, i32)> {
    let valid_gaps: Vec<(i32, i32)> = free_gaps
        .iter()
        .copied()
        .filter(|&(gt, gb)| gb - gt >= min_h_phys)
        .collect();
    if valid_gaps.is_empty() {
        return None;
    }

    let tb_center_y = rc_tb.top + rc_tb.height() / 2;

    if is_centered_pref {
        if let Some(&(gt, gb)) = valid_gaps
            .iter()
            .filter(|&&(gt, gb)| (gt + gb) / 2 < tb_center_y && gt < tb_center_y - min_h_phys / 2)
            .max_by_key(|&&(t, b)| b - t)
        {
            let gh = gb - gt;
            let h = gh.min(ideal_h_phys);
            let t = gt + (gh - h) / 2;
            return Some((t, h));
        }
    } else if let Some(&(gt, gb)) = valid_gaps
        .iter()
        .find(|&&(gt, gb)| gt <= tb_center_y - min_h_phys / 2 && gb >= tb_center_y + min_h_phys / 2)
    {
        let gh = gb - gt;
        let h = gh.min(ideal_h_phys);
        let t = (tb_center_y - h / 2).clamp(gt, gb - h);
        return Some((t, h));
    }

    let &(gt, gb) = valid_gaps.iter().max_by_key(|&&(t, b)| b - t)?;
    let gh = gb - gt;
    let h = gh.min(ideal_h_phys);
    let t = gt + (gh - h) / 2;
    Some((t, h))
}

#[cfg(target_os = "windows")]
mod win32_impl {
    use super::{
        is_active_xaml_taskbar_popup, merge_occupied_and_extract_gaps, select_horizontal_slot,
        select_vertical_slot, LyricWindowManager, PhysicalRect, TaskbarEdge, TaskbarSlotProbe,
        DESKTOP_VISIBLE_PAD_V_DP, TASKBAR_IDEAL_SLOT_DP, TASKBAR_MIN_SLOT_DP,
        TASKBAR_VERTICAL_IDEAL_SLOT_DP, TASKBAR_VERTICAL_MIN_SLOT_DP,
    };
    use parking_lot::Mutex;
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::OnceLock;
    use std::time::{Duration, Instant};
    use tauri::{AppHandle, WebviewWindow};
    use windows::core::{w, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, BOOL, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows::Win32::Graphics::Dwm::{
        DwmGetWindowAttribute, DwmSetWindowAttribute, DWMWCP_DONOTROUND, DWMWA_BORDER_COLOR,
        DWMWA_CLOAKED, DWMWA_COLOR_NONE, DWMWA_TRANSITIONS_FORCEDISABLED,
        DWMWA_WINDOW_CORNER_PREFERENCE, DWM_WINDOW_CORNER_PREFERENCE,
    };
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, InvalidateRect, MonitorFromRect, MonitorFromWindow, MONITORINFO,
        MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTOPRIMARY,
    };
    use windows::Win32::Media::{timeBeginPeriod, timeEndPeriod};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, SetWinEventHook, TreeScope_Descendants, UnhookWinEvent,
        HWINEVENTHOOK, UIA_ButtonControlTypeId, UIA_CheckBoxControlTypeId, UIA_CONTROLTYPE_ID,
        UIA_EditControlTypeId, UIA_MenuItemControlTypeId, UIA_SplitButtonControlTypeId,
    };
    use windows::Win32::UI::HiDpi::{
        GetDpiForMonitor, GetDpiForSystem, GetDpiForWindow, MDT_EFFECTIVE_DPI,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON};
    use windows::Win32::UI::Shell::{
        DefSubclassProc, RemoveWindowSubclass, SHAppBarMessage, SHQueryUserNotificationState,
        SetWindowSubclass, ABM_GETSTATE, ABM_GETTASKBARPOS, ABS_AUTOHIDE, APPBARDATA,
        QUNS_PRESENTATION_MODE, QUNS_RUNNING_D3D_FULL_SCREEN,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumChildWindows, FindWindowW, GetClassNameW, GetCursorPos, GetForegroundWindow,
        GetGUIThreadInfo, GetLayeredWindowAttributes, GetTopWindow, GetWindow, GetWindowLongPtrW,
        GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible,
        RegisterWindowMessageW, SetWindowLongPtrW, SetWindowPos, ShowWindow,
        EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_REORDER, EVENT_SYSTEM_FOREGROUND,
        EVENT_SYSTEM_MINIMIZEEND, EVENT_SYSTEM_MINIMIZESTART, GUITHREADINFO, GUI_INMENUMODE,
        GUI_POPUPMENUMODE, GWLP_HWNDPARENT, GWL_EXSTYLE, GWL_STYLE, GW_HWNDNEXT, HWND_NOTOPMOST,
        HWND_TOPMOST, LWA_ALPHA, MINMAXINFO, OBJID_WINDOW, STYLESTRUCT, SWP_FRAMECHANGED,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE, SW_SHOWNOACTIVATE,
        WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS, WM_DISPLAYCHANGE, WM_ERASEBKGND,
        WM_GETMINMAXINFO, WM_NCACTIVATE, WM_NCCALCSIZE, WM_NCDESTROY, WM_NCPAINT,
        WM_SETTINGCHANGE, WM_STYLECHANGING, WS_BORDER, WS_CAPTION, WS_CLIPCHILDREN,
        WS_CLIPSIBLINGS, WS_DLGFRAME, WS_EX_CLIENTEDGE, WS_EX_DLGMODALFRAME, WS_EX_LAYERED,
        WS_EX_NOACTIVATE, WS_EX_STATICEDGE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT,
        WS_EX_WINDOWEDGE, WS_MAXIMIZEBOX, WS_MINIMIZEBOX, WS_POPUP, WS_SYSMENU, WS_THICKFRAME,
    };

    static HOOK_MANAGER: OnceLock<LyricWindowManager> = OnceLock::new();

    unsafe extern "system" fn zorder_win_event_proc(
        _hook: HWINEVENTHOOK,
        event: u32,
        hwnd: HWND,
        id_object: i32,
        id_child: i32,
        _event_thread: u32,
        _event_time: u32,
    ) {
        let Some(mgr) = HOOK_MANAGER.get() else {
            return;
        };

        // 捕获来自 explorer.exe 的任务栏位移事件
        if event == EVENT_OBJECT_LOCATIONCHANGE {
            if id_object != OBJID_WINDOW.0 || id_child != 0 || hwnd.0.is_null() {
                return;
            }
            if is_taskbar_hwnd_raw(hwnd.0 as isize) {
                mgr.env_dirty.store(true, Ordering::Release);
                mgr.wake_monitor();
            }
            return;
        }

        // 前台切换或最小化变化时（含全屏隐藏态）立即唤醒监控线程
        if matches!(
            event,
            EVENT_SYSTEM_FOREGROUND | EVENT_SYSTEM_MINIMIZESTART | EVENT_SYSTEM_MINIMIZEEND
        ) {
            mgr.env_dirty.store(true, Ordering::Release);
            mgr.wake_monitor();
        }

        if event == EVENT_OBJECT_REORDER {
            if id_object != OBJID_WINDOW.0 {
                return;
            }
            if !hwnd.0.is_null() && !is_taskbar_hwnd_raw(hwnd.0 as isize) {
                return;
            }
            mgr.env_dirty.store(true, Ordering::Release);
            mgr.wake_monitor();
        }

        // 同步纠正 Topmost Z-Order（任务栏防压盖、桌面置顶防恢复窗口遮挡）
        let (active_guard, is_tb, lyric_hwnd, toolbar_hwnd, hover_active) = {
            let rt = mgr.inner.lock();
            let is_tb = rt.state.effective_mode == "taskbar";
            (
                rt.state.effective_visible
                    && (is_tb || rt.state.always_on_top)
                    && !rt.is_dragging
                    && !rt.state.snap_docking
                    && !rt.state.slot_transitioning
                    && rt.lyric_hwnd != 0,
                is_tb,
                rt.lyric_hwnd,
                rt.toolbar_hwnd,
                rt.state.hover_active,
            )
        };
        if !active_guard {
            return;
        }
        let fg = get_foreground_hwnd_raw();
        if is_system_overlay_foreground(fg) || (is_tb && is_taskbar_popup_menu_active()) {
            return;
        }
        let on_restore_or_fg = matches!(
            event,
            EVENT_SYSTEM_FOREGROUND | EVENT_SYSTEM_MINIMIZEEND | EVENT_OBJECT_REORDER
        );
        if is_window_obscured_in_zorder(lyric_hwnd, toolbar_hwnd, is_tb, on_restore_or_fg) {
            let _ = SetWindowPos(
                HWND(lyric_hwnd as *mut c_void),
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
            if hover_active && toolbar_hwnd != 0 {
                let _ = SetWindowPos(
                    HWND(toolbar_hwnd as *mut c_void),
                    HWND_TOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                );
            }
        } else if hover_active
            && toolbar_hwnd != 0
            && is_window_obscured_in_zorder(toolbar_hwnd, lyric_hwnd, is_tb, on_restore_or_fg)
        {
            let _ = SetWindowPos(
                HWND(toolbar_hwnd as *mut c_void),
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
    }

    pub fn find_taskbar_process_id() -> u32 {
        unsafe {
            let Ok(hwnd) = FindWindowW(w!("Shell_TrayWnd"), None) else {
                return 0;
            };
            if hwnd.0.is_null() {
                return 0;
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            pid
        }
    }

    // 在主线程消息循环安装 OUTOFCONTEXT WinEvent 钩子：前台与最小化监听全局，重排与位置变化严格限定为任务栏所在 explorer.exe PID
    pub fn install_zorder_event_hook(mgr: &LyricWindowManager, _app: &AppHandle) -> (Vec<isize>, u32) {
        let _ = HOOK_MANAGER.set(mgr.clone());
        let explorer_pid = find_taskbar_process_id();
        unsafe {
            let flags = WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS;
            let mut hooks = Vec::with_capacity(4);
            let global_specs = [
                (EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND),
                (EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND),
            ];
            for (ev_min, ev_max) in global_specs {
                let h = SetWinEventHook(
                    ev_min,
                    ev_max,
                    None,
                    Some(zorder_win_event_proc),
                    0,
                    0,
                    flags,
                );
                if !h.0.is_null() {
                    hooks.push(h.0 as isize);
                }
            }
            if explorer_pid != 0 {
                let explorer_specs = [
                    (EVENT_OBJECT_REORDER, EVENT_OBJECT_REORDER),
                    (EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE),
                ];
                for (ev_min, ev_max) in explorer_specs {
                    let h = SetWinEventHook(
                        ev_min,
                        ev_max,
                        None,
                        Some(zorder_win_event_proc),
                        explorer_pid,
                        0,
                        flags,
                    );
                    if !h.0.is_null() {
                        hooks.push(h.0 as isize);
                    }
                }
            }
            (hooks, explorer_pid)
        }
    }

    pub fn unhook_zorder_event_hooks(hooks: &[isize]) {
        unsafe {
            for &raw in hooks {
                if raw != 0 {
                    let _ = UnhookWinEvent(HWINEVENTHOOK(raw as *mut c_void));
                }
            }
        }
    }

    pub fn clear_window_owner_by_raw_hwnd(raw_hwnd: isize) {
        if raw_hwnd == 0 {
            return;
        }
        unsafe {
            let hwnd = HWND(raw_hwnd as *mut c_void);
            if IsWindow(hwnd).as_bool() {
                SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, 0);
            }
        }
    }

    pub fn find_taskbar_hwnd_raw() -> isize {
        unsafe {
            match FindWindowW(w!("Shell_TrayWnd"), None) {
                Ok(hwnd) if !hwnd.0.is_null() && IsWindowVisible(hwnd).as_bool() => hwnd.0 as isize,
                _ => 0,
            }
        }
    }

    pub fn get_window_owner_raw(window: &WebviewWindow) -> isize {
        let Some(hwnd) = to_win_hwnd(window) else {
            return 0;
        };
        unsafe { GetWindowLongPtrW(hwnd, GWLP_HWNDPARENT) }
    }

    pub fn set_window_owner_raw(window: &WebviewWindow, owner_hwnd: isize) {
        let Some(hwnd) = to_win_hwnd(window) else {
            return;
        };
        unsafe {
            if owner_hwnd != 0 && !IsWindow(HWND(owner_hwnd as *mut c_void)).as_bool() {
                return;
            }
            SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, owner_hwnd);
        }
    }

    pub fn apply_window_rect_atomic(
        window: &WebviewWindow,
        _prev_rect: Option<(i32, i32, i32, i32)>,
        target: (i32, i32, i32, i32),
        insert_topmost: bool,
    ) -> bool {
        let Some(hwnd) = to_win_hwnd(window) else {
            return false;
        };
        let (x, y, w, h) = target;
        let mut flags = SWP_NOACTIVATE;
        let mut cur_rc = RECT::default();
        if unsafe { GetWindowRect(hwnd, &mut cur_rc).is_ok() } {
            let cw = cur_rc.right - cur_rc.left;
            let ch = cur_rc.bottom - cur_rc.top;
            if cur_rc.left == x && cur_rc.top == y {
                flags |= SWP_NOMOVE;
            }
            if cw == w && ch == h {
                flags |= SWP_NOSIZE;
            }
        }
        let insert_after = if insert_topmost {
            HWND_TOPMOST
        } else {
            flags |= SWP_NOZORDER;
            HWND::default()
        };
        let ok = unsafe { SetWindowPos(hwnd, insert_after, x, y, w, h, flags).is_ok() };
        #[cfg(debug_assertions)]
        if ok && (flags & SWP_NOSIZE).0 == 0 {
            let mut rc = RECT::default();
            if unsafe { GetWindowRect(hwnd, &mut rc).is_ok() } {
                let actual_w = rc.right - rc.left;
                let actual_h = rc.bottom - rc.top;
                if actual_w != w || actual_h != h {
                    tracing::warn!(
                        label = window.label(),
                        target_w = w,
                        target_h = h,
                        actual_w,
                        actual_h,
                        "SetWindowPos 实际尺寸与目标尺寸不一致（可能被系统最小尺寸钳位）"
                    );
                }
            }
        }
        ok
    }

    pub fn move_hwnd_no_zorder(raw_hwnd: isize, x: i32, y: i32) {
        if raw_hwnd == 0 {
            return;
        }
        unsafe {
            let _ = SetWindowPos(
                HWND(raw_hwnd as *mut c_void),
                None,
                x,
                y,
                0,
                0,
                SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
    }

    // RAII 1ms 系统时钟粒度守卫（仅在 <= 16ms 高频步进期启用，析构时恢复）
    pub struct HighResTimerGuard {
        period_ms: u32,
    }

    impl HighResTimerGuard {
        pub fn begin_1ms() -> Self {
            unsafe {
                let _ = timeBeginPeriod(1);
            }
            Self { period_ms: 1 }
        }
    }

    impl Drop for HighResTimerGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = timeEndPeriod(self.period_ms);
            }
        }
    }

    pub struct ComApartmentGuard {
        should_uninit: bool,
    }

    impl ComApartmentGuard {
        pub fn init() -> Self {
            unsafe {
                let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
                Self {
                    should_uninit: hr.is_ok(),
                }
            }
        }
    }

    impl Drop for ComApartmentGuard {
        fn drop(&mut self) {
            if self.should_uninit {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    fn to_win_hwnd(window: &WebviewWindow) -> Option<HWND> {
        let raw = window.hwnd().ok()?.0 as *mut c_void;
        if raw.is_null() {
            None
        } else {
            Some(HWND(raw))
        }
    }

    const MIN_TRACK_SUBCLASS_ID: usize = 0x524F_4E44;
    const STRIP_NONCLIENT_STYLE: u32 = WS_CAPTION.0
        | WS_BORDER.0
        | WS_DLGFRAME.0
        | WS_THICKFRAME.0
        | WS_MINIMIZEBOX.0
        | WS_MAXIMIZEBOX.0
        | WS_SYSMENU.0;
    const ADD_POPUP_STYLE: u32 = WS_POPUP.0 | WS_CLIPSIBLINGS.0 | WS_CLIPCHILDREN.0;
    const STRIP_NONCLIENT_EXSTYLE: u32 =
        WS_EX_WINDOWEDGE.0 | WS_EX_CLIENTEDGE.0 | WS_EX_DLGMODALFRAME.0 | WS_EX_STATICEDGE.0;
    const ADD_TOOL_EXSTYLE: u32 = WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0;
    static TASKBAR_CREATED_MSG: OnceLock<u32> = OnceLock::new();

    fn taskbar_created_msg_id() -> u32 {
        *TASKBAR_CREATED_MSG.get_or_init(|| unsafe { RegisterWindowMessageW(w!("TaskbarCreated")) })
    }

    // 覆写 WM_GETMINMAXINFO 解除窄窗口系统最小宽度钳位；
    // 同时永久封锁非客户区样式回写与标题栏/背景绘制（防止 Win+Shift+S 等截屏叠加态或 tao 内部刷新暴露白色标题栏），
    // 并捕获 WM_SETTINGCHANGE / WM_DISPLAYCHANGE / TaskbarCreated 以无锁标记强制重同步
    unsafe extern "system" fn min_track_subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        uid_subclass: usize,
        _ref_data: usize,
    ) -> LRESULT {
        let tb_created = taskbar_created_msg_id();
        if msg == WM_SETTINGCHANGE
            || msg == WM_DISPLAYCHANGE
            || (tb_created != 0 && msg == tb_created)
        {
            if msg == WM_SETTINGCHANGE || (tb_created != 0 && msg == tb_created) {
                invalidate_taskbar_theme_cache();
            }
            if let Some(mgr) = HOOK_MANAGER.get() {
                mgr.force_win32_resync.store(true, Ordering::Release);
                mgr.env_dirty.store(true, Ordering::Release);
                mgr.wake_monitor();
            }
            return DefSubclassProc(hwnd, msg, wparam, lparam);
        }
        match msg {
            WM_STYLECHANGING => {
                if lparam.0 != 0 {
                    let ss = &mut *(lparam.0 as *mut STYLESTRUCT);
                    let style_index = wparam.0 as i32;
                    if style_index == GWL_STYLE.0 {
                        ss.styleNew = (ss.styleNew & !STRIP_NONCLIENT_STYLE) | ADD_POPUP_STYLE;
                    } else if style_index == GWL_EXSTYLE.0 {
                        ss.styleNew = (ss.styleNew & !STRIP_NONCLIENT_EXSTYLE) | ADD_TOOL_EXSTYLE;
                    }
                }
                DefSubclassProc(hwnd, msg, wparam, lparam)
            }
            WM_NCCALCSIZE => LRESULT(0),
            WM_NCPAINT => LRESULT(0),
            WM_NCACTIVATE => LRESULT(1),
            WM_ERASEBKGND => LRESULT(1),
            WM_GETMINMAXINFO => {
                let res = DefSubclassProc(hwnd, msg, wparam, lparam);
                if lparam.0 != 0 {
                    let mmi = lparam.0 as *mut MINMAXINFO;
                    (*mmi).ptMinTrackSize = POINT { x: 1, y: 1 };
                }
                let _ = res;
                LRESULT(0)
            }
            WM_NCDESTROY => {
                let _ = RemoveWindowSubclass(hwnd, Some(min_track_subclass_proc), uid_subclass);
                DefSubclassProc(hwnd, msg, wparam, lparam)
            }
            _ => DefSubclassProc(hwnd, msg, wparam, lparam),
        }
    }

    // 初始化纯无边框 WS_POPUP 与工具窗扩展样式、安装非客户区与最小尺寸拦截子类化并禁用 DWM 显隐过渡与系统边框
    pub fn init_tool_noactivate_style_once(window: &WebviewWindow) -> isize {
        let Some(hwnd) = to_win_hwnd(window) else {
            return 0;
        };
        unsafe {
            // 先安装子类化再触发 SWP_FRAMECHANGED，确保框架重算阶段全程阻断非客户区标题栏绘制
            let _ = SetWindowSubclass(
                hwnd,
                Some(min_track_subclass_proc),
                MIN_TRACK_SUBCLASS_ID,
                0,
            );

            let mut frame_changed = false;
            let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
            let next_style =
                (style & !(STRIP_NONCLIENT_STYLE as isize)) | (ADD_POPUP_STYLE as isize);
            if next_style != style {
                SetWindowLongPtrW(hwnd, GWL_STYLE, next_style);
                frame_changed = true;
            }

            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let next_ex =
                (ex & !(STRIP_NONCLIENT_EXSTYLE as isize)) | (ADD_TOOL_EXSTYLE as isize);
            if next_ex != ex {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next_ex);
                frame_changed = true;
            }

            let disable_transitions = BOOL(1);
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_TRANSITIONS_FORCEDISABLED,
                &disable_transitions as *const BOOL as *const c_void,
                size_of::<BOOL>() as u32,
            );

            let corner_pref: DWM_WINDOW_CORNER_PREFERENCE = DWMWCP_DONOTROUND;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &corner_pref as *const DWM_WINDOW_CORNER_PREFERENCE as *const c_void,
                size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
            );

            let no_border = DWMWA_COLOR_NONE;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_BORDER_COLOR,
                &no_border as *const u32 as *const c_void,
                size_of::<u32>() as u32,
            );

            if frame_changed {
                let _ = SetWindowPos(
                    hwnd,
                    None,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
                // 通知 softbuffer 在 0px 非客户区下重刷全窗透明表面，洗净 CreateWindowExW 瞬间可能残留的顶部重定向像素
                let _ = InvalidateRect(hwnd, None, false);
            }
        }
        hwnd.0 as isize
    }

    // 只读 Win32 GetWindowRect 查询，不向目标窗口消息队列发送阻塞 SendMessage
    pub fn get_window_rect_raw(raw_hwnd: isize) -> Option<PhysicalRect> {
        if raw_hwnd == 0 {
            return None;
        }
        unsafe {
            let hwnd = HWND(raw_hwnd as *mut c_void);
            let mut rc = RECT::default();
            if GetWindowRect(hwnd, &mut rc).is_ok() {
                Some(PhysicalRect {
                    left: rc.left,
                    top: rc.top,
                    right: rc.right,
                    bottom: rc.bottom,
                })
            } else {
                None
            }
        }
    }

    pub fn is_taskbar_hwnd_raw(raw_hwnd: isize) -> bool {
        if raw_hwnd == 0 {
            return false;
        }
        let cls = class_name_of(HWND(raw_hwnd as *mut c_void));
        matches!(cls.as_str(), "Shell_TrayWnd" | "Shell_SecondaryTrayWnd")
    }

    pub(super) fn is_system_overlay_class(cls: &str) -> bool {
        matches!(
            cls,
            "#32768"
                | "Windows.UI.Core.CoreWindow"
                | "TopLevelWindowForOverflowXamlIsland"
                | "NotifyIconOverflowWindow"
                | "Xaml_WindowedPopupClass"
                | "PopupHost"
                | "XamlExplorerHostIslandWindow"
                | "ControlCenterWindow"
                | "ScreenClippingWindow"
        )
    }

    fn is_transparent_zero_alpha_layered(hwnd: HWND, ex: u32) -> bool {
        if (ex & WS_EX_LAYERED.0) == 0 {
            return false;
        }
        let mut alpha: u8 = 255;
        let mut flags = windows::Win32::UI::WindowsAndMessaging::LAYERED_WINDOW_ATTRIBUTES_FLAGS(0);
        unsafe {
            GetLayeredWindowAttributes(hwnd, None, Some(&mut alpha), Some(&mut flags)).is_ok()
                && (flags.0 & LWA_ALPHA.0) != 0
                && alpha == 0
        }
    }

    // 检测任务栏右键菜单（Win10 #32768 / Win11 XAML 弹出菜单）或系统壳层弹出面板是否打开
    pub fn is_taskbar_popup_menu_active() -> bool {
        unsafe {
            let hwnd_tb = match FindWindowW(w!("Shell_TrayWnd"), None) {
                Ok(h) if !h.0.is_null() => h,
                _ => HWND(std::ptr::null_mut()),
            };
            let mut tb_pid: u32 = 0;
            let tb_tid = if !hwnd_tb.0.is_null() {
                GetWindowThreadProcessId(hwnd_tb, Some(&mut tb_pid))
            } else {
                0
            };

            // 1. 原生 Win32 菜单循环检测（任务栏线程）
            if tb_tid != 0 {
                let mut gti = GUITHREADINFO {
                    cbSize: size_of::<GUITHREADINFO>() as u32,
                    ..Default::default()
                };
                if GetGUIThreadInfo(tb_tid, &mut gti).is_ok() {
                    let in_menu = (gti.flags.0 & (GUI_INMENUMODE.0 | GUI_POPUPMENUMODE.0)) != 0
                        || !gti.hwndMenuOwner.0.is_null();
                    if in_menu {
                        return true;
                    }
                }
            }

            let fg = GetForegroundWindow();
            let fg_cls = if !fg.0.is_null() {
                class_name_of(fg)
            } else {
                String::new()
            };
            let mut fg_pid: u32 = 0;
            if !fg.0.is_null() {
                GetWindowThreadProcessId(fg, Some(&mut fg_pid));
            }
            let fg_is_taskbar_or_shell = !fg.0.is_null()
                && (matches!(
                    fg_cls.as_str(),
                    "Shell_TrayWnd"
                        | "Shell_SecondaryTrayWnd"
                        | "Xaml_WindowedPopupClass"
                        | "PopupHost"
                        | "XamlExplorerHostIslandWindow"
                        | "Windows.UI.Core.CoreWindow"
                        | "#32768"
                ) || (tb_pid != 0 && fg_pid == tb_pid && is_system_overlay_class(fg_cls.as_str())));

            // 2. 前台线程处于系统/任务栏菜单态
            if fg_is_taskbar_or_shell {
                let mut fg_gti = GUITHREADINFO {
                    cbSize: size_of::<GUITHREADINFO>() as u32,
                    ..Default::default()
                };
                if GetGUIThreadInfo(0, &mut fg_gti).is_ok()
                    && ((fg_gti.flags.0 & (GUI_INMENUMODE.0 | GUI_POPUPMENUMODE.0)) != 0
                        || !fg_gti.hwndMenuOwner.0.is_null())
                {
                    return true;
                }
            }

            // 3. 沿 Z 序顶部轻量扫描可见非穿透的任务栏右键菜单与壳层弹出浮层（排除鼠标悬停 Tooltip 与未激活 XAML 残留宿主）
            let Ok(mut cur) = GetTopWindow(None) else {
                return false;
            };
            let own_pid = std::process::id();
            let mut visited = 0u32;
            let mut passed_taskbar = false;
            while !cur.0.is_null() && visited < 48 {
                visited += 1;
                if cur == hwnd_tb {
                    passed_taskbar = true;
                } else if IsWindowVisible(cur).as_bool()
                    && !IsIconic(cur).as_bool()
                    && !is_window_cloaked_raw(cur)
                {
                    let mut pid: u32 = 0;
                    GetWindowThreadProcessId(cur, Some(&mut pid));
                    if pid != own_pid {
                        let ex = GetWindowLongPtrW(cur, GWL_EXSTYLE) as u32;
                        if (ex & WS_EX_TRANSPARENT.0) == 0
                            && !is_transparent_zero_alpha_layered(cur, ex)
                        {
                            let cls = class_name_of(cur);
                            if cls == "#32768" {
                                if (tb_pid != 0 && pid == tb_pid) || fg_is_taskbar_or_shell {
                                    return true;
                                }
                            } else if matches!(
                                cls.as_str(),
                                "TopLevelWindowForOverflowXamlIsland"
                                    | "NotifyIconOverflowWindow"
                                    | "ControlCenterWindow"
                            ) {
                                if let Some(rc) = get_window_rect_raw(cur.0 as isize) {
                                    if is_active_xaml_taskbar_popup(
                                        passed_taskbar,
                                        cur == fg,
                                        fg_is_taskbar_or_shell,
                                        rc.width(),
                                        rc.height(),
                                        24,
                                        24,
                                    ) {
                                        return true;
                                    }
                                }
                            } else if matches!(
                                cls.as_str(),
                                "Xaml_WindowedPopupClass"
                                    | "PopupHost"
                                    | "XamlExplorerHostIslandWindow"
                            ) && tb_pid != 0
                                && pid == tb_pid
                            {
                                if let Some(rc) = get_window_rect_raw(cur.0 as isize) {
                                    if is_active_xaml_taskbar_popup(
                                        passed_taskbar,
                                        cur == fg,
                                        fg_is_taskbar_or_shell,
                                        rc.width(),
                                        rc.height(),
                                        32,
                                        24,
                                    ) {
                                        return true;
                                    }
                                }
                            } else if !passed_taskbar
                                && tb_pid != 0
                                && pid == tb_pid
                                && fg_is_taskbar_or_shell
                                && !matches!(
                                    cls.as_str(),
                                    "Shell_TrayWnd"
                                        | "Shell_SecondaryTrayWnd"
                                        | "TaskListThumbnailWnd"
                                        | "tooltips_class32"
                                        | "Progman"
                                        | "WorkerW"
                                        | "CabinetWClass"
                                )
                            {
                                let style = GetWindowLongPtrW(cur, GWL_STYLE) as u32;
                                if (style & WS_POPUP.0) != 0 {
                                    if let Some(rc) = get_window_rect_raw(cur.0 as isize) {
                                        if rc.width() > 60 && rc.height() > 24 {
                                            return true;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                match GetWindow(cur, GW_HWNDNEXT) {
                    Ok(next) => cur = next,
                    Err(_) => break,
                }
            }
            false
        }
    }

    fn is_screenshot_process_pid(pid: u32) -> bool {
        if pid == 0 {
            return false;
        }
        unsafe {
            let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                return false;
            };
            let mut buf = [0u16; 512];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_FORMAT(0),
                PWSTR(buf.as_mut_ptr()),
                &mut len,
            )
            .is_ok();
            let _ = CloseHandle(handle);
            if !ok || len == 0 {
                return false;
            }
            let full = String::from_utf16_lossy(&buf[..len as usize]);
            matches!(
                full.rsplit(['\\', '/'])
                    .next()
                    .map(|s| s.to_ascii_lowercase())
                    .as_deref(),
                Some("snippingtool.exe") | Some("screenclippinghost.exe")
            )
        }
    }

    fn is_desktop_or_ime_helper_class(cls: &str) -> bool {
        matches!(
            cls,
            "Progman" | "WorkerW" | "IME" | "MSCTFIME UI" | "EdgeUiInputWndClass" | "tooltips_class32"
        )
    }

    fn rects_intersect(a: PhysicalRect, b: PhysicalRect) -> bool {
        a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
    }

    fn is_window_cloaked_raw(hwnd: HWND) -> bool {
        unsafe {
            let mut cloaked: u32 = 0;
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED,
                &mut cloaked as *mut u32 as *mut c_void,
                size_of::<u32>() as u32,
            )
            .is_ok()
                && cloaked != 0
        }
    }

    pub fn is_window_cloaked_by_raw_hwnd(raw_hwnd: isize) -> bool {
        if raw_hwnd == 0 {
            return false;
        }
        is_window_cloaked_raw(HWND(raw_hwnd as *mut c_void))
    }

    pub fn is_window_cloaked_by_webview(window: &WebviewWindow) -> bool {
        let Some(hwnd) = to_win_hwnd(window) else {
            return false;
        };
        is_window_cloaked_raw(hwnd)
    }

    fn has_topmost_style_raw(raw_hwnd: isize) -> bool {
        if raw_hwnd == 0 {
            return false;
        }
        unsafe {
            let ex = GetWindowLongPtrW(HWND(raw_hwnd as *mut c_void), GWL_EXSTYLE) as u32;
            (ex & WS_EX_TOPMOST.0) != 0
        }
    }

    pub fn has_topmost_style_by_webview(window: &WebviewWindow) -> bool {
        let Some(hwnd) = to_win_hwnd(window) else {
            return false;
        };
        has_topmost_style_raw(hwnd.0 as isize)
    }

    // 识别开始菜单、右键菜单、托盘弹出面板与系统截图遮罩，避免歌词窗口抢占其上方 Z 序
    pub fn is_system_overlay_foreground(fg_hwnd: isize) -> bool {
        if fg_hwnd == 0 {
            return false;
        }
        let hwnd = HWND(fg_hwnd as *mut c_void);
        let cls = class_name_of(hwnd);
        if is_system_overlay_class(cls.as_str()) {
            return true;
        }
        static LAST_FG_OVERLAY_CACHE: std::sync::Mutex<(isize, bool)> =
            std::sync::Mutex::new((0, false));
        if let Ok(guard) = LAST_FG_OVERLAY_CACHE.lock() {
            if guard.0 == fg_hwnd {
                return guard.1;
            }
        }
        let mut pid: u32 = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        let is_overlay = is_screenshot_process_pid(pid);
        if let Ok(mut guard) = LAST_FG_OVERLAY_CACHE.lock() {
            *guard = (fg_hwnd, is_overlay);
        }
        is_overlay
    }

    // 只读 Z-Order 探针：检测目标窗口是否丢失置顶属性、被任务栏压盖或被普通/刚恢复窗口遮挡
    pub fn is_window_obscured_in_zorder(
        target_hwnd: isize,
        companion_hwnd: isize,
        is_taskbar_mode: bool,
        check_topmost_fg: bool,
    ) -> bool {
        if target_hwnd == 0 {
            return false;
        }
        if !has_topmost_style_raw(target_hwnd) {
            return true;
        }
        let Some(target_rc) = get_window_rect_raw(target_hwnd) else {
            return false;
        };
        unsafe {
            let Ok(mut cur) = GetTopWindow(None) else {
                return false;
            };
            let target_ptr = target_hwnd as *mut c_void;
            let companion_ptr = companion_hwnd as *mut c_void;
            let fg_ptr = GetForegroundWindow().0;
            let own_pid = std::process::id();
            let mut visited = 0u32;
            while !cur.0.is_null() && visited < 256 {
                visited += 1;
                if cur.0 == target_ptr {
                    return false;
                }
                if cur.0 != companion_ptr && IsWindowVisible(cur).as_bool() && !IsIconic(cur).as_bool() {
                    let cls = class_name_of(cur);
                    if cls == "Shell_TrayWnd" {
                        if is_taskbar_mode {
                            return true;
                        }
                        if let Some(cur_rc) = get_window_rect_raw(cur.0 as isize) {
                            if rects_intersect(cur_rc, target_rc) {
                                return true;
                            }
                        }
                    } else if cls == "Shell_SecondaryTrayWnd" {
                        if let Some(cur_rc) = get_window_rect_raw(cur.0 as isize) {
                            if rects_intersect(cur_rc, target_rc) {
                                return true;
                            }
                        }
                    } else if !is_taskbar_mode
                        && !is_system_overlay_class(cls.as_str())
                        && !is_desktop_or_ime_helper_class(cls.as_str())
                        && !is_window_cloaked_raw(cur)
                    {
                        let mut pid: u32 = 0;
                        GetWindowThreadProcessId(cur, Some(&mut pid));
                        if pid != own_pid {
                            let ex = GetWindowLongPtrW(cur, GWL_EXSTYLE) as u32;
                            if (ex & WS_EX_TRANSPARENT.0) == 0 {
                                if let Some(cur_rc) = get_window_rect_raw(cur.0 as isize) {
                                    if cur_rc.width() > 16
                                        && cur_rc.height() > 16
                                        && rects_intersect(cur_rc, target_rc)
                                    {
                                        if (ex & WS_EX_TOPMOST.0) == 0
                                            || (check_topmost_fg && cur.0 == fg_ptr)
                                        {
                                            return true;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                match GetWindow(cur, GW_HWNDNEXT) {
                    Ok(next) => cur = next,
                    Err(_) => break,
                }
            }
            false
        }
    }

    pub fn is_point_covered_by_other_window(
        cx: i32,
        cy: i32,
        lyric_hwnd: isize,
        toolbar_hwnd: isize,
    ) -> bool {
        if lyric_hwnd == 0 {
            return false;
        }
        unsafe {
            let Ok(mut cur) = GetTopWindow(None) else {
                return false;
            };
            let lyric_ptr = lyric_hwnd as *mut c_void;
            let toolbar_ptr = toolbar_hwnd as *mut c_void;
            let mut visited = 0u32;
            while !cur.0.is_null() && visited < 256 {
                visited += 1;
                if cur.0 == lyric_ptr || (toolbar_hwnd != 0 && cur.0 == toolbar_ptr) {
                    return false;
                }
                if IsWindowVisible(cur).as_bool() && !IsIconic(cur).as_bool() {
                    if let Some(rc) = get_window_rect_raw(cur.0 as isize) {
                        if rc.contains(cx, cy) && !is_window_cloaked_raw(cur) {
                            let ex = GetWindowLongPtrW(cur, GWL_EXSTYLE) as u32;
                            if (ex & WS_EX_TRANSPARENT.0) == 0 {
                                let cls = class_name_of(cur);
                                if !is_desktop_or_ime_helper_class(cls.as_str()) {
                                    return true;
                                }
                            }
                        }
                    }
                }
                match GetWindow(cur, GW_HWNDNEXT) {
                    Ok(next) => cur = next,
                    Err(_) => break,
                }
            }
            false
        }
    }

    pub fn is_window_visible_raw(window: &WebviewWindow) -> bool {
        let Some(hwnd) = to_win_hwnd(window) else {
            return window.is_visible().unwrap_or(false);
        };
        unsafe { IsWindowVisible(hwnd).as_bool() }
    }

    pub fn is_window_visible_by_raw_hwnd(raw_hwnd: isize) -> bool {
        if raw_hwnd == 0 {
            return false;
        }
        unsafe { IsWindowVisible(HWND(raw_hwnd as *mut c_void)).as_bool() }
    }

    pub fn hide_window_raw(window: &WebviewWindow) {
        let Some(hwnd) = to_win_hwnd(window) else {
            return;
        };
        unsafe {
            if IsWindowVisible(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_HIDE);
            }
        }
    }

    // 纯 Win32 无激活显示，绕过 tao::Window::set_visible 覆写 GWL_EXSTYLE 并发送 SW_SHOW 抢占焦点的问题
    pub fn show_window_noactivate(window: &WebviewWindow) {
        let Some(hwnd) = to_win_hwnd(window) else {
            return;
        };
        unsafe {
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let next_ex =
                (ex & !(STRIP_NONCLIENT_EXSTYLE as isize)) | (ADD_TOOL_EXSTYLE as isize);
            if next_ex != ex {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next_ex);
            }
            if is_window_cloaked_raw(hwnd) {
                let _ = ShowWindow(hwnd, SW_HIDE);
            }
            if !IsWindowVisible(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            }
        }
    }

    // 纯 Win32 切换鼠标穿透扩展样式：同步开关 WS_EX_TRANSPARENT | WS_EX_LAYERED（与 tao 保持一致）。
    // 若取消穿透时残留 WS_EX_LAYERED，窗口从横向 236×44 变为竖向 44×236 后，分层命中表面会滞留在旧高度导致下方按钮穿透至桌面。
    pub fn set_ignore_cursor_events_raw(window: &WebviewWindow, ignore: bool) {
        let Some(hwnd) = to_win_hwnd(window) else {
            return;
        };
        unsafe {
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let base_ex =
                (ex & !(STRIP_NONCLIENT_EXSTYLE as isize)) | (ADD_TOOL_EXSTYLE as isize);
            let ignore_bits = (WS_EX_TRANSPARENT.0 | WS_EX_LAYERED.0) as isize;
            let desired = if ignore {
                base_ex | ignore_bits
            } else {
                base_ex & !ignore_bits
            };
            if desired != ex {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, desired);
                let _ = SetWindowPos(
                    hwnd,
                    None,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }
        }
    }

    // 纯 Win32 切换置顶状态（SWP_NOACTIVATE，不覆写 GWL_EXSTYLE）
    pub fn set_always_on_top_raw(window: &WebviewWindow, topmost: bool) {
        let Some(hwnd) = to_win_hwnd(window) else {
            return;
        };
        unsafe {
            let insert_after = if topmost {
                HWND_TOPMOST
            } else {
                HWND_NOTOPMOST
            };
            let _ = SetWindowPos(
                hwnd,
                insert_after,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
    }

    pub fn reassert_topmost(window: &WebviewWindow) {
        let Some(hwnd) = to_win_hwnd(window) else {
            return;
        };
        unsafe {
            let _ = SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
    }

    pub fn get_cursor_pos() -> Option<(i32, i32)> {
        unsafe {
            let mut pt = POINT::default();
            if GetCursorPos(&mut pt).is_ok() {
                Some((pt.x, pt.y))
            } else {
                None
            }
        }
    }

    pub fn is_left_mouse_down() -> bool {
        unsafe { (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0 }
    }

    pub fn is_right_mouse_down() -> bool {
        unsafe { (GetAsyncKeyState(VK_RBUTTON.0 as i32) as u16 & 0x8000) != 0 }
    }

    pub fn get_foreground_hwnd_raw() -> isize {
        unsafe { GetForegroundWindow().0 as isize }
    }

    pub fn get_primary_work_area() -> Option<PhysicalRect> {
        unsafe {
            let hmon = MonitorFromWindow(HWND(std::ptr::null_mut()), MONITOR_DEFAULTTOPRIMARY);
            let mut mi = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if GetMonitorInfoW(hmon, &mut mi).as_bool() {
                Some(PhysicalRect {
                    left: mi.rcWork.left,
                    top: mi.rcWork.top,
                    right: mi.rcWork.right,
                    bottom: mi.rcWork.bottom,
                })
            } else {
                None
            }
        }
    }

    pub fn get_work_area_for_rect(rect: (i32, i32, i32, i32)) -> Option<PhysicalRect> {
        unsafe {
            let rc = RECT {
                left: rect.0,
                top: rect.1,
                right: rect.0 + rect.2,
                bottom: rect.1 + rect.3,
            };
            let hmon = MonitorFromRect(&rc, MONITOR_DEFAULTTONEAREST);
            let mut mi = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if GetMonitorInfoW(hmon, &mut mi).as_bool() {
                Some(PhysicalRect {
                    left: mi.rcWork.left,
                    top: mi.rcWork.top,
                    right: mi.rcWork.right,
                    bottom: mi.rcWork.bottom,
                })
            } else {
                None
            }
        }
    }

    pub fn get_primary_monitor_display_scale_and_dpi() -> (f64, f64) {
        unsafe {
            let hmon = MonitorFromWindow(HWND(std::ptr::null_mut()), MONITOR_DEFAULTTOPRIMARY);
            let mut dpi_x: u32 = 0;
            let mut dpi_y: u32 = 0;
            let dpi = if GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y).is_ok()
                && dpi_x >= 96
            {
                dpi_x
            } else {
                GetDpiForSystem()
            };
            let scale = if dpi >= 96 { dpi as f64 / 96.0 } else { 1.0 };
            let mut mi = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if GetMonitorInfoW(hmon, &mut mi).as_bool() {
                let w = (mi.rcMonitor.right - mi.rcMonitor.left).max(0) as u32;
                let h = (mi.rcMonitor.bottom - mi.rcMonitor.top).max(0) as u32;
                return (super::compute_desktop_display_scale(w, h, scale), scale);
            }
            (1.0, scale)
        }
    }

    // 将桌面歌词坐标钳制至最近显示器物理边界：允许垂直透明边距溢出，水平保留 >= 120dp 可见宽以防拖出屏外
    pub fn clamp_rect_to_nearest_monitor(rect: (i32, i32, i32, i32), scale: f64) -> (i32, i32) {
        let (x, y, w, h) = rect;
        unsafe {
            let r = RECT {
                left: x,
                top: y,
                right: x + w,
                bottom: y + h,
            };
            let hmon = MonitorFromRect(&r, MONITOR_DEFAULTTONEAREST);
            let mut mi = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if GetMonitorInfoW(hmon, &mut mi).as_bool() {
                let mon = mi.rcMonitor;
                let safe_scale = scale.max(1.0);
                let min_vis_w = (120.0 * safe_scale).round() as i32;
                let min_x = mon.left + min_vis_w - w;
                let max_x = mon.right - min_vis_w;
                let pad_v = (DESKTOP_VISIBLE_PAD_V_DP * safe_scale).round() as i32;
                let min_y = mon.top - pad_v;
                let max_y = mon.bottom - h + pad_v;
                let cx = if min_x <= max_x { x.clamp(min_x, max_x) } else { x };
                let cy = if min_y <= max_y { y.clamp(min_y, max_y) } else { y };
                return (cx, cy);
            }
        }
        (x, y)
    }

    fn read_hkcu_dword(subkey: windows::core::PCWSTR, value: windows::core::PCWSTR) -> Option<u32> {
        unsafe {
            let mut data: u32 = 0;
            let mut size: u32 = size_of::<u32>() as u32;
            let err = RegGetValueW(
                HKEY_CURRENT_USER,
                subkey,
                value,
                RRF_RT_REG_DWORD,
                None,
                Some(&mut data as *mut u32 as *mut c_void),
                Some(&mut size),
            );
            if err.is_ok() {
                Some(data)
            } else {
                None
            }
        }
    }

    pub fn read_system_uses_light_theme() -> Option<bool> {
        read_hkcu_dword(
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"),
            w!("SystemUsesLightTheme"),
        )
        .map(|v| v != 0)
    }

    static TASKBAR_THEME_DIRTY: AtomicBool = AtomicBool::new(true);
    static TASKBAR_THEME_CACHE: Mutex<Option<(bool, Instant)>> = Mutex::new(None);
    const TASKBAR_THEME_CACHE_TTL: Duration = Duration::from_secs(3);

    pub fn invalidate_taskbar_theme_cache() {
        TASKBAR_THEME_DIRTY.store(true, Ordering::Release);
    }

    fn detect_taskbar_is_light_uncached() -> bool {
        if read_system_uses_light_theme().unwrap_or(false) {
            return true;
        }
        let prevalence = read_hkcu_dword(
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"),
            w!("ColorPrevalence"),
        )
        .unwrap_or(0);
        if prevalence != 0 {
            let accent_abgr = read_hkcu_dword(
                w!("Software\\Microsoft\\Windows\\DWM"),
                w!("AccentColor"),
            )
            .or_else(|| {
                read_hkcu_dword(
                    w!("Software\\Microsoft\\Windows\\Explorer\\Accent"),
                    w!("AccentColorMenu"),
                )
            });
            if let Some(abgr) = accent_abgr {
                let r = (abgr & 0xFF) as f64;
                let g = ((abgr >> 8) & 0xFF) as f64;
                let b = ((abgr >> 16) & 0xFF) as f64;
                let luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
                return luma >= 145.0;
            }
        }
        false
    }

    /// 综合 `SystemUsesLightTheme` 与任务栏强调色（`ColorPrevalence` + `AccentColor` ABGR 相对亮度）判定任务栏背景亮暗（3 秒 TTL 缓存 + 系统设置变更即时失效）。
    pub fn detect_taskbar_is_light() -> bool {
        if !TASKBAR_THEME_DIRTY.swap(false, Ordering::AcqRel) {
            if let Some((cached, at)) = *TASKBAR_THEME_CACHE.lock() {
                if at.elapsed() < TASKBAR_THEME_CACHE_TTL {
                    return cached;
                }
            }
        }
        let fresh = detect_taskbar_is_light_uncached();
        *TASKBAR_THEME_CACHE.lock() = Some((fresh, Instant::now()));
        fresh
    }

    pub fn read_taskbar_centered_pref() -> bool {
        read_hkcu_dword(
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced"),
            w!("TaskbarAl"),
        )
        .map(|v| v == 1)
        .unwrap_or(false)
    }

    pub fn read_taskbar_size_pref() -> (Option<u32>, Option<u32>) {
        let size = read_hkcu_dword(
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced"),
            w!("TaskbarSize"),
        );
        let small_icons = read_hkcu_dword(
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced"),
            w!("TaskbarSmallIcons"),
        );
        (size, small_icons)
    }

    fn read_taskbar_widgets_pref() -> bool {
        read_hkcu_dword(
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced"),
            w!("TaskbarDa"),
        )
        .map(|v| v != 0)
        .unwrap_or(false)
    }

    fn detect_taskbar_edge_and_monitor(
        hwnd_tb: HWND,
        rc_tb: PhysicalRect,
    ) -> (TaskbarEdge, PhysicalRect) {
        unsafe {
            let hmon = MonitorFromWindow(hwnd_tb, MONITOR_DEFAULTTONEAREST);
            let mut mi = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            let mon_rc = if GetMonitorInfoW(hmon, &mut mi).as_bool() {
                PhysicalRect {
                    left: mi.rcMonitor.left,
                    top: mi.rcMonitor.top,
                    right: mi.rcMonitor.right,
                    bottom: mi.rcMonitor.bottom,
                }
            } else {
                rc_tb
            };

            let mut abd = APPBARDATA {
                cbSize: size_of::<APPBARDATA>() as u32,
                hWnd: hwnd_tb,
                ..Default::default()
            };
            let edge = if SHAppBarMessage(ABM_GETTASKBARPOS, &mut abd) != 0 {
                match abd.uEdge {
                    0 => TaskbarEdge::Left,
                    1 => TaskbarEdge::Top,
                    2 => TaskbarEdge::Right,
                    _ => TaskbarEdge::Bottom,
                }
            } else if rc_tb.width() < rc_tb.height() {
                if (rc_tb.left - mon_rc.left).abs() <= (mon_rc.right - rc_tb.right).abs() {
                    TaskbarEdge::Left
                } else {
                    TaskbarEdge::Right
                }
            } else if (rc_tb.top - mon_rc.top).abs() < (mon_rc.bottom - rc_tb.bottom).abs() {
                TaskbarEdge::Top
            } else {
                TaskbarEdge::Bottom
            };

            (edge, mon_rc)
        }
    }

    pub fn is_taskbar_autohide_fast() -> bool {
        unsafe {
            let mut abd = APPBARDATA {
                cbSize: size_of::<APPBARDATA>() as u32,
                ..Default::default()
            };
            (SHAppBarMessage(ABM_GETSTATE, &mut abd) & ABS_AUTOHIDE as usize) != 0
        }
    }

    // 无 UIA 遍历的轻量任务栏停靠边与矩形查询，供高频变化检测使用
    pub fn read_taskbar_edge_and_rect_fast() -> Option<(TaskbarEdge, PhysicalRect)> {
        unsafe {
            let hwnd_tb = FindWindowW(w!("Shell_TrayWnd"), None).ok()?;
            if hwnd_tb.0.is_null() || !IsWindowVisible(hwnd_tb).as_bool() {
                return None;
            }
            let mut rc = RECT::default();
            GetWindowRect(hwnd_tb, &mut rc).ok()?;
            let rc_tb = PhysicalRect {
                left: rc.left,
                top: rc.top,
                right: rc.right,
                bottom: rc.bottom,
            };
            let (edge, _) = detect_taskbar_edge_and_monitor(hwnd_tb, rc_tb);
            Some((edge, rc_tb))
        }
    }

    fn class_name_of(hwnd: HWND) -> String {
        unsafe {
            let mut buf = [0u16; 128];
            let len = GetClassNameW(hwnd, &mut buf);
            if len > 0 {
                String::from_utf16_lossy(&buf[..len as usize])
            } else {
                String::new()
            }
        }
    }

    struct EnumChildCollector {
        tray_rect: Option<PhysicalRect>,
        tasklist_rect: Option<PhysicalRect>,
    }

    unsafe extern "system" fn enum_tb_children(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam.0 as *mut EnumChildCollector);
        if !IsWindowVisible(hwnd).as_bool() {
            return BOOL(1);
        }
        let mut rc = RECT::default();
        if GetWindowRect(hwnd, &mut rc).is_err() {
            return BOOL(1);
        }
        let cls = class_name_of(hwnd);
        if cls == "TrayNotifyWnd" {
            state.tray_rect = Some(PhysicalRect {
                left: rc.left,
                top: rc.top,
                right: rc.right,
                bottom: rc.bottom,
            });
        } else if cls == "MSTaskListWClass" {
            state.tasklist_rect = Some(PhysicalRect {
                left: rc.left,
                top: rc.top,
                right: rc.right,
                bottom: rc.bottom,
            });
        }
        BOOL(1)
    }

    // 通过 UI Automation 采集任务栏叶子交互控件在主轴上的占用区间（水平采集 X，垂直采集 Y）
    fn collect_taskbar_occupied_intervals(
        hwnd_tb: HWND,
        rc_tb: PhysicalRect,
        tb_scale: f64,
        is_vertical: bool,
    ) -> Vec<(i32, i32)> {
        let mut intervals = Vec::new();
        unsafe {
            let Ok(uia): windows::core::Result<IUIAutomation> =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
            else {
                return intervals;
            };
            let Ok(root) = uia.ElementFromHandle(hwnd_tb) else {
                return intervals;
            };
            let Ok(cond) = uia.CreateTrueCondition() else {
                return intervals;
            };
            let Ok(arr) = root.FindAll(TreeScope_Descendants, &cond) else {
                return intervals;
            };
            let count = arr.Length().unwrap_or(0).min(1024);
            let own_pid = std::process::id() as i32;
            let max_span_main = (360.0 * tb_scale).round() as i32;
            let min_span_cross = (12.0 * tb_scale).round() as i32;

            for i in 0..count {
                let Ok(el) = arr.GetElement(i) else {
                    continue;
                };
                if let Ok(pid) = el.CurrentProcessId() {
                    if pid == own_pid {
                        continue;
                    }
                }
                if el.CurrentIsOffscreen().map(|b| b.as_bool()).unwrap_or(true) {
                    continue;
                }
                let Ok(ctrl_type): windows::core::Result<UIA_CONTROLTYPE_ID> =
                    el.CurrentControlType()
                else {
                    continue;
                };
                let is_leaf_widget = ctrl_type == UIA_ButtonControlTypeId
                    || ctrl_type == UIA_EditControlTypeId
                    || ctrl_type == UIA_MenuItemControlTypeId
                    || ctrl_type == UIA_CheckBoxControlTypeId
                    || ctrl_type == UIA_SplitButtonControlTypeId;
                if !is_leaf_widget {
                    continue;
                }
                let Ok(rc) = el.CurrentBoundingRectangle() else {
                    continue;
                };
                let w = rc.right - rc.left;
                let h = rc.bottom - rc.top;
                let mid_x = (rc.left + rc.right) / 2;
                let mid_y = (rc.top + rc.bottom) / 2;
                if is_vertical {
                    if h <= 4
                        || w < min_span_cross
                        || h > max_span_main
                        || mid_x < rc_tb.left
                        || mid_x > rc_tb.right
                        || rc.bottom <= rc_tb.top
                        || rc.top >= rc_tb.bottom
                    {
                        continue;
                    }
                    intervals.push((rc.top.max(rc_tb.top), rc.bottom.min(rc_tb.bottom)));
                } else {
                    if w <= 4
                        || h < min_span_cross
                        || w > max_span_main
                        || mid_y < rc_tb.top
                        || mid_y > rc_tb.bottom
                        || rc.right <= rc_tb.left
                        || rc.left >= rc_tb.right
                    {
                        continue;
                    }
                    intervals.push((rc.left.max(rc_tb.left), rc.right.min(rc_tb.right)));
                }
            }
        }
        intervals
    }

    pub fn probe_taskbar_slot() -> Option<TaskbarSlotProbe> {
        let _com_guard = ComApartmentGuard::init();
        unsafe {
            let is_centered_pref = read_taskbar_centered_pref();
            if is_taskbar_autohide_fast() {
                return Some(TaskbarSlotProbe {
                    taskbar_rect: PhysicalRect {
                        left: 0,
                        top: 0,
                        right: 0,
                        bottom: 0,
                    },
                    edge: TaskbarEdge::Bottom,
                    is_centered_pref,
                    is_autohide: true,
                    slot_rect: None,
                    slot_width_dp: 0.0,
                    slot_height_dp: 0.0,
                    slot_length_dp: 0.0,
                    taskbar_height_dp: 48.0,
                    tb_scale: 1.0,
                });
            }

            let hwnd_tb = FindWindowW(w!("Shell_TrayWnd"), None).ok()?;
            if hwnd_tb.0.is_null() || !IsWindowVisible(hwnd_tb).as_bool() {
                return None;
            }

            let mut rc = RECT::default();
            GetWindowRect(hwnd_tb, &mut rc).ok()?;
            let rc_tb = PhysicalRect {
                left: rc.left,
                top: rc.top,
                right: rc.right,
                bottom: rc.bottom,
            };

            let dpi = GetDpiForWindow(hwnd_tb);
            let tb_scale = if dpi >= 96 { dpi as f64 / 96.0 } else { 1.0 };

            let tb_w = rc_tb.width();
            let tb_h = rc_tb.height();
            if tb_w <= 16 || tb_h <= 16 {
                return None;
            }

            let (edge, _mon_rc) = detect_taskbar_edge_and_monitor(hwnd_tb, rc_tb);
            let is_vertical = edge.is_vertical();
            let thickness_dp = if is_vertical {
                tb_w as f64 / tb_scale
            } else {
                tb_h as f64 / tb_scale
            };

            let mut collector = EnumChildCollector {
                tray_rect: None,
                tasklist_rect: None,
            };
            let _ = EnumChildWindows(
                hwnd_tb,
                Some(enum_tb_children),
                LPARAM(&mut collector as *mut EnumChildCollector as isize),
            );

            let pad = (12.0 * tb_scale).round() as i32;

            if is_vertical {
                let tray_top = collector
                    .tray_rect
                    .map(|r| r.top)
                    .unwrap_or_else(|| rc_tb.bottom - (180.0 * tb_scale).round() as i32);
                let ideal_h_phys = (TASKBAR_VERTICAL_IDEAL_SLOT_DP * tb_scale).round() as i32;
                let min_h_phys = (TASKBAR_VERTICAL_MIN_SLOT_DP * tb_scale).round() as i32;

                let uia_intervals =
                    collect_taskbar_occupied_intervals(hwnd_tb, rc_tb, tb_scale, true);
                let used_uia = !uia_intervals.is_empty();
                let mut free_gaps = if used_uia {
                    let mut occupied = uia_intervals;
                    occupied.push((tray_top.min(rc_tb.bottom), rc_tb.bottom));
                    merge_occupied_and_extract_gaps(
                        rc_tb.top,
                        rc_tb.bottom,
                        occupied,
                        pad,
                        min_h_phys,
                    )
                } else {
                    let mut gaps = Vec::new();
                    if let Some(tl) = collector.tasklist_rect {
                        if tl.bottom < tray_top - pad * 2 {
                            let gt = tl.bottom + pad;
                            let gb = tray_top - pad;
                            if gb - gt >= min_h_phys {
                                gaps.push((gt, gb));
                            }
                        }
                        if tl.top > rc_tb.top + (140.0 * tb_scale).round() as i32 {
                            let gt = rc_tb.top + pad;
                            let gb = tl.top - pad;
                            if gb - gt >= min_h_phys {
                                gaps.push((gt, gb));
                            }
                        }
                    }
                    if gaps.is_empty() {
                        let gt = rc_tb.top + (72.0 * tb_scale).round() as i32;
                        let gb = tray_top - pad;
                        if gb - gt >= min_h_phys {
                            gaps.push((gt, gb));
                        }
                    }
                    gaps
                };

                free_gaps.retain(|&(gt, gb)| gb - gt >= min_h_phys);

                let Some((slot_t, slot_h)) = select_vertical_slot(
                    rc_tb,
                    &free_gaps,
                    is_centered_pref,
                    min_h_phys,
                    ideal_h_phys,
                ) else {
                    if !used_uia && collector.tasklist_rect.is_none() {
                        return None;
                    }
                    return Some(TaskbarSlotProbe {
                        taskbar_rect: rc_tb,
                        edge,
                        is_centered_pref,
                        is_autohide: false,
                        slot_rect: None,
                        slot_width_dp: 0.0,
                        slot_height_dp: 0.0,
                        slot_length_dp: 0.0,
                        taskbar_height_dp: thickness_dp,
                        tb_scale,
                    });
                };

                let slot_rect = PhysicalRect {
                    left: rc_tb.left,
                    top: slot_t,
                    right: rc_tb.right,
                    bottom: slot_t + slot_h,
                };
                let slot_h_dp = slot_h as f64 / tb_scale;

                return Some(TaskbarSlotProbe {
                    taskbar_rect: rc_tb,
                    edge,
                    is_centered_pref,
                    is_autohide: false,
                    slot_rect: Some(slot_rect),
                    slot_width_dp: thickness_dp,
                    slot_height_dp: slot_h_dp,
                    slot_length_dp: slot_h_dp,
                    taskbar_height_dp: thickness_dp,
                    tb_scale,
                });
            }

            // 水平任务栏（Bottom / Top）
            let tray_left = collector
                .tray_rect
                .map(|r| r.left)
                .unwrap_or_else(|| rc_tb.right - (200.0 * tb_scale).round() as i32);

            let ideal_w_phys = (TASKBAR_IDEAL_SLOT_DP * tb_scale).round() as i32;
            let min_w_phys = (TASKBAR_MIN_SLOT_DP * tb_scale).round() as i32;

            let uia_intervals =
                collect_taskbar_occupied_intervals(hwnd_tb, rc_tb, tb_scale, false);
            let used_uia = !uia_intervals.is_empty();
            let mut free_gaps = if used_uia {
                let mut occupied = uia_intervals;
                occupied.push((tray_left.min(rc_tb.right), rc_tb.right));
                merge_occupied_and_extract_gaps(
                    rc_tb.left,
                    rc_tb.right,
                    occupied,
                    pad,
                    min_w_phys,
                )
            } else {
                let mut gaps = Vec::new();
                if let Some(tl) = collector.tasklist_rect {
                    if tl.right < tray_left - pad * 2 {
                        let gl = tl.right + pad;
                        let gr = tray_left - pad;
                        if gr - gl >= min_w_phys {
                            gaps.push((gl, gr));
                        }
                    }
                    if tl.left > rc_tb.left + (180.0 * tb_scale).round() as i32 {
                        let gl = rc_tb.left + pad;
                        let gr = tl.left - pad;
                        if gr - gl >= min_w_phys {
                            gaps.push((gl, gr));
                        }
                    }
                }
                if gaps.is_empty() && is_centered_pref {
                    let widget_reserve = if read_taskbar_widgets_pref() {
                        (180.0 * tb_scale).round() as i32
                    } else {
                        pad
                    };
                    let est_center_left =
                        rc_tb.left + (tb_w / 2) - (260.0 * tb_scale).round() as i32;
                    if est_center_left - (rc_tb.left + widget_reserve) >= min_w_phys {
                        gaps.push((rc_tb.left + widget_reserve, est_center_left - pad));
                    }
                }
                gaps
            };

            free_gaps.retain(|&(gl, gr)| gr - gl >= min_w_phys);

            let Some((slot_l, slot_w)) = select_horizontal_slot(
                rc_tb,
                &free_gaps,
                is_centered_pref,
                min_w_phys,
                ideal_w_phys,
            ) else {
                // UIA 返回 0 控件且无经典任务列表句柄时属瞬态探测盲态（如任务栏模态菜单打开），不可误判为空间挤满
                if !used_uia && collector.tasklist_rect.is_none() {
                    return None;
                }
                return Some(TaskbarSlotProbe {
                    taskbar_rect: rc_tb,
                    edge,
                    is_centered_pref,
                    is_autohide: false,
                    slot_rect: None,
                    slot_width_dp: 0.0,
                    slot_height_dp: 0.0,
                    slot_length_dp: 0.0,
                    taskbar_height_dp: thickness_dp,
                    tb_scale,
                });
            };

            let slot_rect = PhysicalRect {
                left: slot_l,
                top: rc_tb.top,
                right: slot_l + slot_w,
                bottom: rc_tb.bottom,
            };
            let slot_w_dp = slot_w as f64 / tb_scale;

            Some(TaskbarSlotProbe {
                taskbar_rect: rc_tb,
                edge,
                is_centered_pref,
                is_autohide: false,
                slot_rect: Some(slot_rect),
                slot_width_dp: slot_w_dp,
                slot_height_dp: thickness_dp,
                slot_length_dp: slot_w_dp,
                taskbar_height_dp: thickness_dp,
                tb_scale,
            })
        }
    }

    pub fn is_foreground_fullscreen(
        lyric_hwnd: isize,
        fallback_rect: Option<(i32, i32, i32, i32)>,
    ) -> bool {
        unsafe {
            let lyric_hmon = if let Some((x, y, w, h)) = fallback_rect {
                let rc = RECT {
                    left: x,
                    top: y,
                    right: x + w,
                    bottom: y + h,
                };
                MonitorFromRect(&rc, MONITOR_DEFAULTTONEAREST)
            } else if lyric_hwnd != 0 {
                MonitorFromWindow(HWND(lyric_hwnd as *mut c_void), MONITOR_DEFAULTTOPRIMARY)
            } else {
                MonitorFromWindow(HWND(std::ptr::null_mut()), MONITOR_DEFAULTTOPRIMARY)
            };

            let fg = GetForegroundWindow();

            if let Ok(state) = SHQueryUserNotificationState() {
                if state == QUNS_PRESENTATION_MODE {
                    return true;
                }
                if state == QUNS_RUNNING_D3D_FULL_SCREEN {
                    if !fg.0.is_null() && IsWindowVisible(fg).as_bool() && !IsIconic(fg).as_bool() {
                        let mut fg_pid: u32 = 0;
                        GetWindowThreadProcessId(fg, Some(&mut fg_pid));
                        if fg_pid != std::process::id()
                            && MonitorFromWindow(fg, MONITOR_DEFAULTTOPRIMARY) != lyric_hmon
                        {
                            return false;
                        }
                    }
                    return true;
                }
            }

            if fg.0.is_null() || !IsWindowVisible(fg).as_bool() || IsIconic(fg).as_bool() {
                return false;
            }

            let mut pid: u32 = 0;
            GetWindowThreadProcessId(fg, Some(&mut pid));
            if pid == std::process::id() {
                return false;
            }

            let cls = class_name_of(fg);
            if matches!(
                cls.as_str(),
                "Progman"
                    | "WorkerW"
                    | "Shell_TrayWnd"
                    | "Shell_SecondaryTrayWnd"
                    | "Windows.UI.Core.CoreWindow"
                    | "ScreenClippingWindow"
            ) {
                return false;
            }

            let mut fg_rc = RECT::default();
            if GetWindowRect(fg, &mut fg_rc).is_err() {
                return false;
            }

            let hmon = MonitorFromWindow(fg, MONITOR_DEFAULTTOPRIMARY);
            if hmon != lyric_hmon {
                return false;
            }
            let mut mi = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if !GetMonitorInfoW(hmon, &mut mi).as_bool() {
                return false;
            }

            // 仅当客户窗口完全覆盖歌词所在显示器的物理边界（不含普通最大化窗口露出的任务栏）才认定全屏
            let covers_monitor = fg_rc.left <= mi.rcMonitor.left
                && fg_rc.top <= mi.rcMonitor.top
                && fg_rc.right >= mi.rcMonitor.right
                && fg_rc.bottom >= mi.rcMonitor.bottom;
            if !covers_monitor {
                return false;
            }

            // 排除 Windows 截图工具（SnippingTool.exe / ScreenClippingHost.exe）全屏选区遮罩，避免截图后重播歌词出现动画
            !is_screenshot_process_pid(pid)
        }
    }
}

/// 获取当前任务栏/桌面歌词窗口状态快照。
#[tauri::command]
pub async fn get_lyric_window_state(
    state: State<'_, LyricWindowManager>,
) -> Result<LyricWindowState, String> {
    Ok(state.snapshot())
}

/// 在歌词副窗刚创建完成时立即锁死纯无边框 WS_POPUP 样式与非客户区消息拦截（主线程调用）。
pub(crate) fn init_lyric_window_frame_on_create(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "windows")]
    {
        let _ = win32_impl::init_tool_noactivate_style_once(window);
    }
    #[cfg(not(target_os = "windows"))]
    let _ = window;
}

/// 切换歌词窗口可见状态并返回更新后的状态快照；窗口实例缺失时返回 `Err`。
#[tauri::command]
pub async fn toggle_lyric_window(
    app: AppHandle,
    state: State<'_, LyricWindowManager>,
) -> Result<LyricWindowState, String> {
    let mgr = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mgr.toggle_visible(&app))
        .await
        .map_err(|e| format!("歌词窗口任务调度失败: {e}"))?
}

/// 设置歌词窗口可见状态并触发全量同步；窗口实例缺失时返回 `Err`。
#[tauri::command]
pub async fn set_lyric_window_visible(
    visible: bool,
    app: AppHandle,
    state: State<'_, LyricWindowManager>,
) -> Result<LyricWindowState, String> {
    let mgr = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mgr.set_visible(&app, visible))
        .await
        .map_err(|e| format!("歌词窗口任务调度失败: {e}"))?
}

/// 设置首选显示模式（`"taskbar"` 或 `"desktop"`）；可见态跨模式切换先进入 140ms 离场收拢期。
#[tauri::command]
pub async fn set_lyric_window_mode(
    mode: String,
    app: AppHandle,
    state: State<'_, LyricWindowManager>,
) -> Result<LyricWindowState, String> {
    let mgr = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mgr.set_preferred_mode(&app, &mode))
        .await
        .map_err(|e| format!("歌词窗口任务调度失败: {e}"))?
}

/// 切换歌词窗口鼠标穿透锁定状态并异步更新窗口扩展样式。
#[tauri::command]
pub async fn set_lyric_window_locked(
    locked: bool,
    app: AppHandle,
    state: State<'_, LyricWindowManager>,
) -> Result<LyricWindowState, String> {
    state.set_locked(&app, locked)
}

/// 设置前景全屏应用时是否自动隐藏歌词窗口。
#[tauri::command]
pub async fn set_lyric_auto_hide_fullscreen(
    enabled: bool,
    app: AppHandle,
    state: State<'_, LyricWindowManager>,
) -> Result<LyricWindowState, String> {
    let mgr = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mgr.set_auto_hide_fullscreen(&app, enabled))
        .await
        .map_err(|e| format!("歌词窗口任务调度失败: {e}"))?
}

/// 设置桌面悬浮模式下歌词窗口是否始终置顶（任务栏模式始终置顶）。
#[tauri::command]
pub async fn set_lyric_window_always_on_top(
    enabled: bool,
    app: AppHandle,
    state: State<'_, LyricWindowManager>,
) -> Result<LyricWindowState, String> {
    let mgr = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || mgr.set_always_on_top(&app, enabled))
        .await
        .map_err(|e| format!("歌词窗口任务调度失败: {e}"))?
}

/// 从任务栏模式拖拽拉出至桌面模式，以物理屏幕坐标 `(cursor_screen_x, cursor_screen_y)` 启动非阻塞拖拽追踪。
#[tauri::command]
pub async fn pull_out_to_desktop_lyric(
    cursor_screen_x: f64,
    cursor_screen_y: f64,
    app: AppHandle,
    state: State<'_, LyricWindowManager>,
) -> Result<LyricWindowState, String> {
    state.pull_out_to_desktop(&app, cursor_screen_x, cursor_screen_y)
}

/// 启动桌面歌词非阻塞拖拽，可选传入可见歌词盒逻辑宽高（dp）作为磁吸判定边界。
#[tauri::command]
pub async fn start_lyric_window_drag(
    drag_box_width: Option<f64>,
    drag_box_height: Option<f64>,
    app: AppHandle,
    state: State<'_, LyricWindowManager>,
) -> Result<(), String> {
    state.start_drag(&app, drag_box_width, drag_box_height)
}

/// 结束当前拖拽；`from_cancel` 为 `true` 时若物理左键仍按下则忽略取消事件，否则结算桌面坐标或启动 140ms 入槽动画。
#[tauri::command]
pub async fn finish_lyric_window_drag(
    from_cancel: Option<bool>,
    app: AppHandle,
    state: State<'_, LyricWindowManager>,
) -> Result<LyricWindowState, String> {
    let mgr = state.inner().clone();
    let cancel = from_cancel.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || mgr.finish_drag(&app, cancel))
        .await
        .map_err(|e| format!("歌词窗口任务调度失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tb_bottom() -> PhysicalRect {
        PhysicalRect {
            left: 0,
            top: 1032,
            right: 1920,
            bottom: 1080,
        }
    }

    #[test]
    fn win11_left_taskbar_centers_lyric_on_taskbar() {
        // 左侧任务栏：图标集中在 [12, 420]，托盘在 [1700, 1920]，中心 960 空闲
        let gaps = vec![(432, 1688)];
        let (l, w) = select_horizontal_slot(tb_bottom(), &gaps, false, 160, 264)
            .expect("should find centered slot");
        assert_eq!(w, 264);
        assert_eq!(l + w / 2, 960);
    }

    #[test]
    fn win11_centered_taskbar_prefers_left_gap_even_when_right_gap_is_wider() {
        // 居中任务栏：左侧空隙 [180, 680]（宽 500），右侧空隙 [1220, 1800]（宽 580）
        let gaps = vec![(180, 680), (1220, 1800)];
        let (l, w) = select_horizontal_slot(tb_bottom(), &gaps, true, 160, 264)
            .expect("should pick left gap");
        assert_eq!(w, 264);
        // 停靠于左侧空隙居中：180 + (500 - 264) / 2 = 298
        assert!(l + w <= 680);
        assert_eq!(l, 298);
    }

    #[test]
    fn win11_centered_taskbar_falls_back_to_right_only_when_left_too_narrow() {
        // 左侧仅剩 100px (< 160px)，右侧有 500px
        let gaps = vec![(180, 280), (1220, 1720)];
        let (l, w) = select_horizontal_slot(tb_bottom(), &gaps, true, 160, 264)
            .expect("should fallback to right gap");
        assert_eq!(w, 264);
        assert!(l >= 1220);
    }

    #[test]
    fn vertical_left_and_right_taskbars_pick_vertical_slot_and_toolbar_side() {
        let tb_left = PhysicalRect {
            left: 0,
            top: 0,
            right: 48,
            bottom: 1080,
        };
        let gaps = vec![(320, 880)];
        let (t, h) = select_vertical_slot(tb_left, &gaps, false, 140, 264)
            .expect("should find vertical slot");
        assert_eq!(h, 264);
        assert_eq!(t + h / 2, 540);

        let work = PhysicalRect {
            left: 48,
            top: 0,
            right: 1920,
            bottom: 1080,
        };
        let ((tb_x, tb_y, tb_w, tb_h), side) = LyricWindowManager::compute_target_toolbar_rect(
            (0, t, 48, h),
            1.0,
            1.0,
            Some(work),
            Some(TaskbarEdge::Left),
        );
        assert_eq!(side, ToolbarSide::Right);
        assert_eq!(tb_x, 48);
        assert_eq!(tb_w, TOOLBAR_HEIGHT_DP as i32);
        assert_eq!(tb_h, TOOLBAR_CAPSULE_WIDTH_DP as i32);
        assert_eq!(tb_y, t + (h - TOOLBAR_CAPSULE_WIDTH_DP as i32) / 2);

        let work_r = PhysicalRect {
            left: 0,
            top: 0,
            right: 1872,
            bottom: 1080,
        };
        let ((rtb_x, rtb_y, rtb_w, rtb_h), rside) = LyricWindowManager::compute_target_toolbar_rect(
            (1872, t, 48, h),
            1.0,
            1.0,
            Some(work_r),
            Some(TaskbarEdge::Right),
        );
        assert_eq!(rside, ToolbarSide::Left);
        assert_eq!(rtb_x, 1872 - TOOLBAR_HEIGHT_DP as i32);
        assert_eq!(rtb_w, TOOLBAR_HEIGHT_DP as i32);
        assert_eq!(rtb_h, TOOLBAR_CAPSULE_WIDTH_DP as i32);
        assert_eq!(rtb_y, t + (h - TOOLBAR_CAPSULE_WIDTH_DP as i32) / 2);
    }

    fn make_probe(edge: TaskbarEdge, taskbar_rect: PhysicalRect, slot_rect: Option<PhysicalRect>, slot_len: f64, is_autohide: bool) -> TaskbarSlotProbe {
        TaskbarSlotProbe {
            taskbar_rect,
            edge,
            is_centered_pref: false,
            is_autohide,
            slot_rect,
            slot_width_dp: if edge.is_vertical() { 48.0 } else { slot_len },
            slot_height_dp: if edge.is_vertical() { slot_len } else { 48.0 },
            slot_length_dp: slot_len,
            taskbar_height_dp: 48.0,
            tb_scale: 1.0,
        }
    }

    #[test]
    fn drag_snap_bottom_taskbar_respects_one_third_box_edge_threshold() {
        let tb = tb_bottom(); // top=1032, bottom=1080 (height=48 -> 1/3=16 -> ready_y=1048)
        let slot = Some(PhysicalRect { left: 828, top: 1032, right: 1092, bottom: 1080 });
        let probe = make_probe(TaskbarEdge::Bottom, tb, slot, 264.0, false);
        let box_sz = (360.0, 76.0); // win=760x112 -> pad_v=18 (box.bottom = win.bottom - 18)

        // 1. 方框下边缘 (1028 - 18 = 1010) < 1032 - 16 = 1016：None
        let win_far = PhysicalRect { left: 580, top: 916, right: 1340, bottom: 1028 };
        assert_eq!(
            evaluate_drag_snap_stage(win_far, (960, 972), &probe, 1.0, box_sz),
            DragSnapStage::None
        );

        // 2. 方框下边缘 (1058 - 18 = 1040) 已入任务栏但未过 1/3 高度 (1048)：Approaching
        let win_approaching = PhysicalRect { left: 580, top: 946, right: 1340, bottom: 1058 };
        assert_eq!(
            evaluate_drag_snap_stage(win_approaching, (960, 1002), &probe, 1.0, box_sz),
            DragSnapStage::Approaching
        );

        // 3. 方框下边缘 (1066 - 18 = 1048) 恰好越过任务栏 1/3 高度 (1032 + 16 = 1048)：Ready
        let win_ready = PhysicalRect { left: 580, top: 954, right: 1340, bottom: 1066 };
        assert_eq!(
            evaluate_drag_snap_stage(win_ready, (960, 1010), &probe, 1.0, box_sz),
            DragSnapStage::Ready
        );

        // 4. 在副屏水平区域（box.left >= 1920）即使 Y 深度足够也不触发主屏任务栏吸附
        let win_other_screen = PhysicalRect { left: 1940, top: 954, right: 2700, bottom: 1066 };
        assert_eq!(
            evaluate_drag_snap_stage(win_other_screen, (2320, 1010), &probe, 1.0, box_sz),
            DragSnapStage::None
        );
    }

    #[test]
    fn drag_snap_top_and_vertical_taskbars_thresholds() {
        let box_sz = (360.0, 76.0); // win=760x112 -> pad_h=200, pad_v=18

        let tb_top = PhysicalRect { left: 0, top: 0, right: 1920, bottom: 48 };
        let probe_top = make_probe(
            TaskbarEdge::Top,
            tb_top,
            Some(PhysicalRect { left: 828, top: 0, right: 1092, bottom: 48 }),
            264.0,
            false,
        );
        // top=48 -> box.top = 66 > 48+16 (64) -> None
        assert_eq!(
            evaluate_drag_snap_stage(
                PhysicalRect { left: 580, top: 48, right: 1340, bottom: 160 },
                (960, 104),
                &probe_top,
                1.0,
                box_sz
            ),
            DragSnapStage::None
        );
        // top=22 -> box.top = 40 (32 < 40 <= 64) -> Approaching
        assert_eq!(
            evaluate_drag_snap_stage(
                PhysicalRect { left: 580, top: 22, right: 1340, bottom: 134 },
                (960, 78),
                &probe_top,
                1.0,
                box_sz
            ),
            DragSnapStage::Approaching
        );
        // top=14 -> box.top = 32 <= 48 - 16 (32) -> Ready
        assert_eq!(
            evaluate_drag_snap_stage(
                PhysicalRect { left: 580, top: 14, right: 1340, bottom: 126 },
                (960, 70),
                &probe_top,
                1.0,
                box_sz
            ),
            DragSnapStage::Ready
        );

        let tb_left = PhysicalRect { left: 0, top: 0, right: 48, bottom: 1080 };
        let probe_left = make_probe(
            TaskbarEdge::Left,
            tb_left,
            Some(PhysicalRect { left: 0, top: 400, right: 48, bottom: 664 }),
            264.0,
            false,
        );
        // box.left = -160 + 200 = 40 (32 < 40 <= 64) 且光标在栏外 x=200 -> Approaching
        assert_eq!(
            evaluate_drag_snap_stage(
                PhysicalRect { left: -160, top: 480, right: 600, bottom: 592 },
                (200, 536),
                &probe_left,
                1.0,
                box_sz
            ),
            DragSnapStage::Approaching
        );
        // box.left = -168 + 200 = 32 <= 48 - 16 (32) -> Ready
        assert_eq!(
            evaluate_drag_snap_stage(
                PhysicalRect { left: -168, top: 480, right: 592, bottom: 592 },
                (200, 536),
                &probe_left,
                1.0,
                box_sz
            ),
            DragSnapStage::Ready
        );
        // box.left = -150 + 200 = 50 (> 32) 但光标越过 1/3 宽度 x=24 <= 32 -> Ready
        assert_eq!(
            evaluate_drag_snap_stage(
                PhysicalRect { left: -150, top: 480, right: 610, bottom: 592 },
                (24, 536),
                &probe_left,
                1.0,
                box_sz
            ),
            DragSnapStage::Ready
        );

        let tb_right = PhysicalRect { left: 1872, top: 0, right: 1920, bottom: 1080 };
        let probe_right = make_probe(
            TaskbarEdge::Right,
            tb_right,
            Some(PhysicalRect { left: 1872, top: 400, right: 1920, bottom: 664 }),
            264.0,
            false,
        );
        // box.right = 2080 - 200 = 1880 (1856 <= 1880 < 1888) 且光标在栏外 x=1700 -> Approaching
        assert_eq!(
            evaluate_drag_snap_stage(
                PhysicalRect { left: 1320, top: 480, right: 2080, bottom: 592 },
                (1700, 536),
                &probe_right,
                1.0,
                box_sz
            ),
            DragSnapStage::Approaching
        );
        // box.right = 2088 - 200 = 1888 >= 1872 + 16 (1888) -> Ready
        assert_eq!(
            evaluate_drag_snap_stage(
                PhysicalRect { left: 1328, top: 480, right: 2088, bottom: 592 },
                (1700, 536),
                &probe_right,
                1.0,
                box_sz
            ),
            DragSnapStage::Ready
        );
    }

    #[test]
    fn drag_snap_blocks_autohide_or_insufficient_slot() {
        let tb = tb_bottom();
        let win_ready = PhysicalRect { left: 580, top: 976, right: 1340, bottom: 1088 };
        let box_sz = (360.0, 76.0);

        let probe_autohide = make_probe(
            TaskbarEdge::Bottom,
            tb,
            Some(PhysicalRect { left: 828, top: 1032, right: 1092, bottom: 1080 }),
            264.0,
            true,
        );
        assert_eq!(
            evaluate_drag_snap_stage(win_ready, (960, 1032), &probe_autohide, 1.0, box_sz),
            DragSnapStage::None
        );

        let probe_no_slot = make_probe(TaskbarEdge::Bottom, tb, None, 0.0, false);
        assert_eq!(
            evaluate_drag_snap_stage(win_ready, (960, 1032), &probe_no_slot, 1.0, box_sz),
            DragSnapStage::None
        );

        let probe_narrow = make_probe(
            TaskbarEdge::Bottom,
            tb,
            Some(PhysicalRect { left: 880, top: 1032, right: 1000, bottom: 1080 }),
            120.0,
            false,
        );
        assert_eq!(
            evaluate_drag_snap_stage(win_ready, (960, 1032), &probe_narrow, 1.0, box_sz),
            DragSnapStage::None
        );
    }

    #[test]
    fn desktop_toolbar_applies_transparent_pad_inset_without_affecting_taskbar() {
        let work = PhysicalRect { left: 0, top: 0, right: 1920, bottom: 1032 };
        let ((_, desktop_tb_y, _, _), desktop_side) = LyricWindowManager::compute_target_toolbar_rect(
            (580, 600, 760, 124),
            1.0,
            1.0,
            Some(work),
            None,
        );
        assert_eq!(desktop_side, ToolbarSide::Top);
        assert_eq!(desktop_tb_y, 600 - TOOLBAR_HEIGHT_DP as i32 + 17);

        let ((_, taskbar_tb_y, _, _), taskbar_side) = LyricWindowManager::compute_target_toolbar_rect(
            (828, 1032, 264, 48),
            1.0,
            1.0,
            Some(work),
            Some(TaskbarEdge::Bottom),
        );
        assert_eq!(taskbar_side, ToolbarSide::Top);
        assert_eq!(taskbar_tb_y, 1032 - TOOLBAR_HEIGHT_DP as i32);
    }

    #[test]
    fn desktop_hover_trigger_width_matches_taskbar_and_bridges_toolbar() {
        let desktop_rc = PhysicalRect {
            left: 580,
            top: 600,
            right: 580 + 760,
            bottom: 600 + 124,
        };
        let taskbar_rc = PhysicalRect {
            left: 828,
            top: 1032,
            right: 828 + 264,
            bottom: 1080,
        };

        let desk_hot = compute_hover_trigger_rect(desktop_rc, "desktop", "bottom", 1.0, 1.0);
        let tb_hot = compute_hover_trigger_rect(taskbar_rc, "taskbar", "bottom", 1.0, 1.0);

        assert_eq!(desk_hot.width(), TASKBAR_HOVER_WIDTH_DP as i32);
        assert_eq!(tb_hot.width(), TASKBAR_HOVER_WIDTH_DP as i32);
        assert_eq!(desk_hot.left + desk_hot.width() / 2, desktop_rc.left + desktop_rc.width() / 2);
        // 垂直方向与桌面工具栏底缘 (600 - 44 + 17 + 44 = 617) 零间隙桥接
        assert_eq!(desk_hot.top, 617);
        assert_eq!(desk_hot.bottom, 707);
        // 左右两侧空白透明区不得触发呼出工具栏
        assert!(!desk_hot.contains(600, 662));
        assert!(!desk_hot.contains(1300, 662));
        assert!(desk_hot.contains(960, 662));
    }

    #[test]
    fn desktop_display_scale_matches_4k_150_baseline_and_adapts_other_monitors() {
        // 4K @ 150% -> 2560x1440 dp -> 1.0
        assert!((compute_desktop_display_scale(3840, 2160, 1.5) - 1.0).abs() < 1e-6);
        // 2K @ 100% -> 2560x1440 dp -> 1.0
        assert!((compute_desktop_display_scale(2560, 1440, 1.0) - 1.0).abs() < 1e-6);
        // 1080p @ 100% -> 1920x1080 dp -> 0.75
        assert!((compute_desktop_display_scale(1920, 1080, 1.0) - 0.75).abs() < 1e-6);
        // 4K @ 100% -> 3840x2160 dp -> 1.50
        assert!((compute_desktop_display_scale(3840, 2160, 1.0) - 1.5).abs() < 1e-6);
        // 1080p @ 125% -> 864dp -> clamped to 0.68
        assert!((compute_desktop_display_scale(1920, 1080, 1.25) - 0.68).abs() < 1e-6);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn system_overlay_class_covers_win11_taskbar_context_menus() {
        assert!(win32_impl::is_system_overlay_class("#32768"));
        assert!(win32_impl::is_system_overlay_class("Xaml_WindowedPopupClass"));
        assert!(win32_impl::is_system_overlay_class("PopupHost"));
        assert!(win32_impl::is_system_overlay_class("XamlExplorerHostIslandWindow"));
        assert!(!win32_impl::is_system_overlay_class("CabinetWClass"));
        assert!(!win32_impl::is_system_overlay_class("Shell_TrayWnd"));
    }

    #[test]
    fn visibility_exit_delays_effective_hide_and_cancels_on_restore() {
        let mut rt = RuntimeInternal::new();
        rt.state.visible = true;
        rt.state.hover_active = true;
        LyricWindowManager::recompute_visibility(&mut rt);
        assert!(rt.state.effective_visible);
        assert!(!rt.state.visibility_exiting);

        // 触发关闭退场：立即进入 visibility_exiting，保持 effective_visible 与工具栏退出窗口期
        rt.state.visible = false;
        LyricWindowManager::begin_visibility_exit(&mut rt);
        assert!(!rt.state.visible);
        assert!(rt.state.visibility_exiting);
        assert!(rt.state.effective_visible);
        assert!(!rt.state.hover_active);
        assert!(rt.visibility_exit_deadline.is_some());
        assert!(rt.toolbar_hide_deadline.is_some());
        assert!(
            rt.toolbar_hide_deadline.unwrap() < rt.visibility_exit_deadline.unwrap(),
            "工具栏退场窗口应早于歌词本体结束"
        );

        // 退场期间重新显示：立即取消退场并恢复显示
        rt.state.visible = true;
        LyricWindowManager::recompute_visibility(&mut rt);
        assert!(!rt.state.visibility_exiting);
        assert!(rt.state.effective_visible);
        assert!(rt.visibility_exit_deadline.is_none());

        // 全屏自动隐藏同样触发退场期，并在截止时间到期后落回 effective_visible = false
        rt.state.fullscreen_hidden = true;
        LyricWindowManager::begin_visibility_exit(&mut rt);
        assert!(rt.state.visibility_exiting);
        assert!(rt.state.effective_visible);
        rt.visibility_exit_deadline = Some(Instant::now() - Duration::from_millis(1));
        LyricWindowManager::recompute_visibility(&mut rt);
        assert!(!rt.state.visibility_exiting);
        assert!(!rt.state.effective_visible);
        assert!(rt.visibility_exit_deadline.is_none());
    }

    #[test]
    fn taskbar_thickness_change_bypasses_slot_hysteresis() {
        let tb_default = PhysicalRect {
            left: 0,
            top: 1032,
            right: 1920,
            bottom: 1080,
        };
        let slot_default = PhysicalRect {
            left: 828,
            top: 1032,
            right: 1092,
            bottom: 1080,
        };
        let probe_same_tb = make_probe(
            TaskbarEdge::Bottom,
            tb_default,
            Some(PhysicalRect {
                left: 832,
                top: 1032,
                right: 1096,
                bottom: 1080,
            }),
            264.0,
            false,
        );
        assert!(should_reuse_anchored_slot(
            tb_default,
            TaskbarEdge::Bottom,
            slot_default,
            &probe_same_tb,
            probe_same_tb.slot_rect.unwrap(),
        ));

        // 水平任务栏从默认 (48px) 切换为小任务栏 (40px)：横轴厚度变化 <= 8px 时绝不可复用旧槽位
        let tb_small = PhysicalRect {
            left: 0,
            top: 1040,
            right: 1920,
            bottom: 1080,
        };
        let slot_small = PhysicalRect {
            left: 828,
            top: 1040,
            right: 1092,
            bottom: 1080,
        };
        let probe_small = make_probe(
            TaskbarEdge::Bottom,
            tb_small,
            Some(slot_small),
            264.0,
            false,
        );
        assert!(!should_reuse_anchored_slot(
            tb_default,
            TaskbarEdge::Bottom,
            slot_default,
            &probe_small,
            slot_small,
        ));
    }

    #[test]
    fn inactive_xaml_host_is_not_treated_as_taskbar_popup() {
        // 即使窗口尺寸够大且在 Shell_TrayWnd 之上，只要既不是前台也不是壳层前景态，就不得判定为弹出菜单
        assert!(!is_active_xaml_taskbar_popup(false, false, false, 320, 400, 32, 24));
        // 在任务栏 Z 序下方时也不得判定为弹出菜单
        assert!(!is_active_xaml_taskbar_popup(true, true, true, 320, 400, 32, 24));
        // 真正作为前景或在任务栏前景态且位于任务栏之上时判定为弹出菜单
        assert!(is_active_xaml_taskbar_popup(false, true, false, 320, 400, 32, 24));
        assert!(is_active_xaml_taskbar_popup(false, false, true, 320, 400, 32, 24));
    }
}
