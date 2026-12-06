import type { PlayMode } from "../../../stores/useLibraryStore";

export interface ControlIslandProps {
  onToggleLibrary?: () => void;
  onToggleEq?: () => void;
  onToggleSettings?: () => void;
  onAdjustLyricOffset?: (deltaMs: number) => void;
  activePanel?: "library" | "eq" | "settings" | null;
  isPanelExiting?: boolean;
  onRequestAction?: (
    action:
      | {
          type: "panel";
          panel: "library" | "eq" | "settings";
          openedFromTooltip?: boolean;
          openedFromPopover?: { id: "volume" | "more"; width: number; height: number; radius: number };
        }
      | { type: "popover"; popover: "volume" | "more" | "mode" },
    buttonRect?: DOMRect
  ) => boolean;
}

export type DockItemId =
  | "playback"
  | "mode"
  | "favorite"
  | "volume"
  | "eq"
  | "library"
  | "desktop-lyric"
  | "more"
  | "settings";

// 底栏独占气泡状态（volume/more 复用 sessionId 维持单胶囊互切）
export type ActivePopoverState =
  | {
      id: "volume" | "more";
      openedFromTooltip: boolean;
      openedFromPanel?: boolean;
      sessionId: number;
    }
  | { id: "mode"; text: string; mode: PlayMode }
  | null;

export interface RipplingSlotState {
  id: DockItemId;
  isPlayback: boolean;
  offsetX: number;
  offsetY: number;
  seq: number;
}

export interface DockWaveState {
  phase: "idle" | "dimming" | "awakening";
  originX: number;
  activeItemId?: DockItemId;
}

export const DEFAULT_ORDER: DockItemId[] = [
  "library",
  "desktop-lyric",
  "favorite",
  "mode",
  "playback",
  "volume",
  "eq",
  "more",
  "settings",
];

// 存在二级菜单/面板的控件栏按钮集合（底部显示悬停短条与激活生长长条）
export const SUBMENU_DOCK_IDS = new Set<DockItemId>([
  "volume",
  "eq",
  "library",
  "more",
  "settings",
]);

export const ITEM_WIDTH_PLAYBACK = 128;
export const ITEM_WIDTH_SINGLE = 36;
export const ITEM_GAP = 12;
export const DOCK_PADDING_X = 14;
export const DOCK_FULL_WIDTH = 540;

export const MOTION_CONFIG = {
  singleSlotSize: 40,
  playbackSlotWidth: 132,
  playbackSlotHeight: 44,
  borderWidth: 1.5,
  borderOpacity: 0.46,
  dashPattern: "4 4",
  glassBlur: 8,
  glassSaturate: 140,
  dimGrayscale: 22,
  dimBlur: 0,
  dimDelayFactor: 24,
  dimDuration: 220,
  dimOpacity: 0.42,
  awakeDelayFactor: 28,
  awakeDuration: 260,
  exitScale: 1.28,
  exitDuration: 320,
  exitBlur: 1.5,
  exitEasing: [0.16, 1, 0.3, 1] as [number, number, number, number],
  inPlaceFlyDuration: 120,
  dragFlyDuration: 180,
} as const;

export const getItemWidth = (id: DockItemId): number => {
  return id === "playback" ? ITEM_WIDTH_PLAYBACK : ITEM_WIDTH_SINGLE;
};

// 计算指定排序下各插槽中心 X 坐标（以内容区左缘为原点）
export const computeSlotCenters = (orderList: DockItemId[]): number[] => {
  let cur = 0;
  return orderList.map((id) => {
    const w = getItemWidth(id);
    const center = cur + w / 2;
    cur += w + ITEM_GAP;
    return center;
  });
};

/** 构建控制岛多层光学阴影，保留顶沿高光、亚像素切边与底部环境折射，同时承接低频能量呼吸脉冲。 */
export const buildIslandBoxShadow = (dark: boolean, pulse: number): string => {
  if (dark) {
    const outerAlpha = (0.5 + pulse * 0.16).toFixed(3);
    const glowSpread = (22 * (1 + pulse)).toFixed(1);
    return [
      `0 24px 50px -12px rgba(0, 0, 0, ${outerAlpha})`,
      "0 6px 16px -4px rgba(0, 0, 0, 0.34)",
      `0 0 ${glowSpread}px var(--ambient-glow, rgba(217, 119, 6, 0.12))`,
      "0 0 0 0.5px rgba(0, 0, 0, 0.45)",
      "inset 0 1px 0.5px rgba(255, 255, 255, 0.20)",
      "inset 0 -1px 2px hsla(var(--ambient-hue, 38), calc(44% * var(--ambient-sat, 1)), 58%, 0.14)",
    ].join(", ");
  }

  const outerAlpha = (0.095 + pulse * 0.08).toFixed(3);
  const glowSpread = (20 * (1 + pulse)).toFixed(1);
  return [
    `0 22px 46px -12px rgba(15, 23, 42, ${outerAlpha})`,
    "0 6px 16px -4px rgba(15, 23, 42, 0.06)",
    `0 0 ${glowSpread}px var(--ambient-glow, rgba(217, 119, 6, 0.10))`,
    "0 0 0 0.5px rgba(15, 23, 42, 0.08)",
    "inset 0 1.25px 0.5px rgba(255, 255, 255, 0.96)",
    "inset 0 -1.5px 2px hsla(var(--ambient-hue, 38), calc(40% * var(--ambient-sat, 1)), 78%, 0.09)",
  ].join(", ");
};

export const computeSlotHoverOffset = (
  contentX: number,
  mouseY: number,
  itemCenter: number,
  targetWidth: number,
  isPlayback: boolean
) => {
  let waveLiftY = 0;
  let waveScale = 1;
  let magPullX = 0;
  let magPullY = 0;

  const dist = Math.abs(contentX - itemCenter);
  const WAVE_RADIUS = 76;
  if (dist < WAVE_RADIUS) {
    const cosVal = (1 + Math.cos((Math.PI * dist) / WAVE_RADIUS)) * 0.5;
    const wave = cosVal * cosVal;
    waveLiftY = -3.6 * wave;
    waveScale = isPlayback ? 1 + 0.045 * wave : 1 + 0.13 * wave;
  }

  const pullRadius = targetWidth * 0.65;
  if (dist < pullRadius) {
    const pullEnv = 1 - (dist / pullRadius) * (dist / pullRadius);
    const slotOffsetX = contentX - itemCenter;
    const slotOffsetY = mouseY - 21;
    magPullX = Math.max(-2.8, Math.min(2.8, slotOffsetX * 0.18 * pullEnv));
    magPullY = Math.max(-2.2, Math.min(2.2, slotOffsetY * 0.18 * pullEnv));
  }

  return {
    waveLiftY,
    waveScale,
    magPullX,
    magPullY,
    totalX: magPullX,
    totalY: waveLiftY + magPullY,
  };
};
