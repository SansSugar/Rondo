import { BackdropTone } from "../utils/lyricUtils";

export type TaskbarEdge = "bottom" | "top" | "left" | "right";
export type ToolbarSide = "top" | "bottom" | "left" | "right";
/** 桌面歌词拖拽靠近任务栏时的磁吸阶段。 */
export type DragSnapStage = "none" | "approaching" | "ready";

/** 后端下发的桌面/任务栏双栖歌词窗口运行态与几何参数。 */
export interface LyricWindowState {
  visible: boolean;
  /** 综合可见开关与全屏自动隐藏后的实际可见状态 */
  effectiveVisible: boolean;
  preferredMode: "taskbar" | "desktop";
  effectiveMode: "taskbar" | "desktop";
  /** 任务栏槽位不可用时是否已自动回退至桌面悬浮模式 */
  autoFallback: boolean;
  locked: boolean;
  hoverActive: boolean;
  autoHideFullscreen: boolean;
  fullscreenHidden: boolean;
  alwaysOnTop: boolean;
  backdropTone: BackdropTone;
  /** 任务栏歌词槽位宽度（逻辑像素） */
  slotWidthLogical: number;
  /** 任务栏歌词槽位高度（逻辑像素） */
  slotHeightLogical: number;
  /** 系统任务栏厚度（逻辑像素） */
  taskbarHeightLogical: number;
  /** 顶部停靠预留偏移（逻辑像素） */
  topDockLogical: number;
  /** 窗口所在显示器的 DPI 缩放倍率 */
  scaleFactor: number;
  /** 基于当前显示器逻辑分辨率相对 4K@150% (1440dp 短边) 基准的桌面歌词自适应缩放倍率 */
  desktopDisplayScale?: number;
  toolbarAbove?: boolean;
  taskbarEdge: TaskbarEdge;
  toolbarSide: ToolbarSide;
  slotTransitioning: boolean;
  modeSwitching?: boolean;
  /** 开关关闭或全屏自动隐藏触发的退场动画期 */
  visibilityExiting?: boolean;
  taskbarAutoHide: boolean;
  isDragging: boolean;
  dragSnapStage: DragSnapStage;
  snapDocking: boolean;
}

export const DEFAULT_LYRIC_WINDOW_STATE: LyricWindowState = {
  visible: false,
  effectiveVisible: false,
  preferredMode: "taskbar",
  effectiveMode: "taskbar",
  autoFallback: false,
  locked: false,
  hoverActive: false,
  autoHideFullscreen: true,
  fullscreenHidden: false,
  alwaysOnTop: true,
  backdropTone: "dark",
  slotWidthLogical: 440,
  slotHeightLogical: 48,
  taskbarHeightLogical: 48,
  topDockLogical: 0,
  scaleFactor: 1,
  desktopDisplayScale: 1,
  toolbarAbove: true,
  taskbarEdge: "bottom",
  toolbarSide: "top",
  slotTransitioning: false,
  modeSwitching: false,
  visibilityExiting: false,
  taskbarAutoHide: false,
  isDragging: false,
  dragSnapStage: "none",
  snapDocking: false,
};

/** 主窗口广播至歌词窗口与工具栏的播放态与封面动态配色载荷。 */
export interface LyricPlaybackStatePayload {
  isPlaying: boolean;
  isFavorite?: boolean;
  hasTrack?: boolean;
  accentColor?: string;
  accentDarkColor?: string;
  desktopLyricColor?: string;
  /** `"r, g, b"` 格式字符串，供 CSS `rgba()` 拼装发光色 */
  desktopLyricGlowRgb?: string;
  /** 标准 HSL 主色相，范围 [0, 360) */
  ambientHue?: number;
  /** `1` 表示彩色封面，`0` 表示黑白/低饱和度封面 */
  saturationScale?: number;
}
