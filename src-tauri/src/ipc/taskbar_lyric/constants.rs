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
pub(super) const TOOLBAR_HIDE_GRACE_MS: u64 = 280;
pub(super) const TOOLBAR_CLOSE_HIDE_MS: u64 = 120;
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
pub(super) const TASKBAR_REASSERT_EVENT_THROTTLE_MS: u64 = 32;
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
