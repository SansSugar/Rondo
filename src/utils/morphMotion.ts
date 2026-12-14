/** 小型二级弹出菜单默认尺寸与圆角常量（供 ControlIsland、MainWindow 与 UnifiedStageModal 共享）。 */
export const SMALL_MENU_DEFAULT_WIDTH: Record<"volume" | "more", number> = {
  volume: 186,
  more: 160,
};

export const SMALL_MENU_HEIGHT = 32;
export const SMALL_MENU_RADIUS = 16;
export const TOOLTIP_HEIGHT = 27;
export const TOOLTIP_RADIUS = 13.5;

export type CubicBezierTuple = readonly [number, number, number, number];

/** 最终定稿的「轻快凌厉」容器形变曲线与内部错峰时序常量。 */
export const MORPH_CURVES = {
  modalOpenSize: [0.42, 0.06, 0.84, 1] as CubicBezierTuple,
  modalOpenPosX: [0.38, 0.06, 0.8, 1] as CubicBezierTuple,
  modalOpenDuration: 0.28,

  modalCloseSize: [0.24, 0.45, 0.64, 1] as CubicBezierTuple,
  modalClosePosX: [0.26, 0.44, 0.66, 1] as CubicBezierTuple,
  modalCloseDuration: 0.24,

  modalDismissSize: [0.36, 0.08, 0.68, 1] as CubicBezierTuple,
  modalDismissPosX: [0.34, 0.08, 0.66, 1] as CubicBezierTuple,
  modalDismissDuration: 0.22,

  smallMenuOpen: [0.4, 0.06, 0.82, 1] as CubicBezierTuple,
  smallMenuOpenDuration: 0.22,

  smallMenuClose: [0.24, 0.45, 0.64, 1] as CubicBezierTuple,
  smallMenuCloseDuration: 0.19,

  smallMenuDismiss: [0.34, 0.08, 0.64, 1] as CubicBezierTuple,
  smallMenuDismissDuration: 0.18,

  smallMenuSwitch: [0.36, 0, 0.2, 1] as CubicBezierTuple,
  smallMenuSwitchDuration: 0.26,

  /** 大面板内部内容方案一错峰时序（旧文字 0~65ms 退尽，65~110ms 纯玻璃过渡，110~275ms 新内容浮现） */
  modalContentEnterDelay: 0.11,
  modalContentEnterDuration: 0.165,
  modalContentScaleStart: 0.92,
  modalContentExitDuration: 0.06,
  modalTipExitDuration: 0.065,
  modalTipEnterDelay: 0.16,
  modalTipEnterDuration: 0.08,

  /** 小菜单内部控件方案一错峰时序（旧文字 0~55ms 退尽，55~85ms 纯玻璃过渡，85~215ms 新控件浮现） */
  smallTipExitDuration: 0.055,
  smallContentEnterDelay: 0.085,
  smallContentEnterDuration: 0.13,
  smallContentScaleStart: 0.92,
  smallContentExitDuration: 0.055,
  smallTipEnterDelay: 0.13,
  smallTipEnterDuration: 0.06,
} as const;

function sampleBezierCoord(a1: number, a2: number, u: number): number {
  const inv = 1 - u;
  return 3 * inv * inv * u * a1 + 3 * inv * u * u * a2 + u * u * u;
}

function sampleBezierSlope(a1: number, a2: number, u: number): number {
  const inv = 1 - u;
  return 3 * inv * inv * a1 + 6 * inv * u * (a2 - a1) + 3 * u * u * (1 - a2);
}

/** 对标准 1D 三次贝塞尔曲线在进度 `t ∈ [0, 1]` 处进行零分配求值。 */
export function evalCubicBezier(bezier: CubicBezierTuple, t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;

  const [x1, y1, x2, y2] = bezier;
  let u = t;

  for (let i = 0; i < 6; i++) {
    const err = sampleBezierCoord(x1, x2, u) - t;
    if (Math.abs(err) < 1e-4) {
      return sampleBezierCoord(y1, y2, u);
    }
    const slope = sampleBezierSlope(x1, x2, u);
    if (Math.abs(slope) < 1e-5) break;
    u -= err / slope;
  }

  let lo = 0;
  let hi = 1;
  u = t;
  for (let i = 0; i < 10; i++) {
    const x = sampleBezierCoord(x1, x2, u);
    if (Math.abs(x - t) < 1e-4) break;
    if (x < t) lo = u;
    else hi = u;
    u = (lo + hi) * 0.5;
  }

  return sampleBezierCoord(y1, y2, u);
}

/** 计算形变中段随短边尺度自适应的钟形圆角增量，保持小到大全程圆润。 */
export function computeOrganicRadius(
  fromRadius: number,
  toRadius: number,
  sizeProgress: number,
  width: number,
  height: number
): number {
  const p = Math.max(0, Math.min(1, sizeProgress));
  const linear = fromRadius + (toRadius - fromRadius) * p;
  const shortSide = Math.min(width, height);
  const organicBoost = Math.max(36, shortSide * 0.16) * Math.sin(Math.PI * p);
  const maxAllowed = Math.max(0, shortSide * 0.5);
  return Math.round(Math.min(maxAllowed, linear + organicBoost) * 100) / 100;
}

/** 胶囊宽高形变连续浮点插值：消除 2px/1px 阶梯量化引起的边框与内层图标跳动。 */
export function interpolateSmallMenuSize(
  fromW: number,
  toW: number,
  fromH: number,
  toH: number,
  p: number
): { width: number; height: number } {
  const width = Math.round((fromW + (toW - fromW) * p) * 100) / 100;
  const height = Math.round((fromH + (toH - fromH) * p) * 100) / 100;
  return { width, height };
}
