/**
 * 拟真黑胶唱机程序化物理渲染核心（兼容主线程 HTMLCanvasElement 与 Worker OffscreenCanvas）。
 *
 * 几何基准统一为 248×248 逻辑底座坐标系（圆心 124, 124）：
 * - 缎面瓷 / 曜石底座：G2 连续超椭圆 (n=5.4)，含 3D 倒角边缘、下沉凹槽与多尺度柔和阴影（3× 超采样，352×352 含阴影外扩）
 * - 黑胶盘体：210px 直径，4× 超采样 (840×840) 物理各向异性拉丝微沟槽、光滑死蜡环与曲目分隔带
 * - 轴承底座与旋压拉丝铝轴帽：圆心 (217.5, 30.5)，4× 超采样 (240×240) 径向各向异性拉丝金属
 * - 液态铬唱臂管、CNC 拉丝铝唱头与指托：4× 超采样 (992×992) + 双高度物理投影 (496×496)
 */

export type TurntableTheme = "light" | "dark";

export interface PlinthAsset {
  plinthUrl: string;
}

export interface BearingAssetPair {
  baseUrl: string;
  capUrl: string;
}

export interface TonearmAssetPair {
  metalUrl: string;
  shadowUrl: string;
  contactShadowUrl: string;
}

export type Canvas2DContextLike =
  | CanvasRenderingContext2D
  | OffscreenCanvasRenderingContext2D;

/** 底座逻辑含阴影外扩尺寸（248 + 52×2 = 352），3× 超采样 */
export const PLINTH_LOGICAL_SIZE = 352;
export const PLINTH_OVERSCAN = 52;
export const PLINTH_RENDER_SCALE = 3;
export const PLINTH_CANVAS_SIZE = PLINTH_LOGICAL_SIZE * PLINTH_RENDER_SCALE; // 1056

/** 黑胶主体 210px 逻辑直径，4× 超采样；动态微翘高光叠层 2× 超采样 */
export const VINYL_SURFACE_SIZE = 840;
export const VINYL_MICRO_SPIN_SIZE = 840;
export const VINYL_SHEEN_SIZE = 420;

/** 轴承组件 60px 逻辑画布（居中于 217.5, 30.5），4× 超采样 */
export const BEARING_LOGICAL_SIZE = 60;
export const BEARING_RENDER_SCALE = 4;
export const BEARING_CANVAS_SIZE = BEARING_LOGICAL_SIZE * BEARING_RENDER_SCALE; // 240

/** CNC 唱臂休止支架 36px 逻辑画布（居中于停靠位臂管中心 240.22, 148.30），4× 超采样 */
export const REST_LOGICAL_SIZE = 36;
export const REST_RENDER_SCALE = 4;
export const REST_CANVAS_SIZE = REST_LOGICAL_SIZE * REST_RENDER_SCALE; // 144

/** 唱臂组件 248px 逻辑坐标系，金属 4× / 阴影 2× */
export const TONEARM_METAL_SIZE = 248 * 4; // 992
export const TONEARM_SHADOW_SIZE = 248 * 2; // 496

/** 轴承轴心与休止支架几何基准常量（供组件与渲染核心共享，严格标定于 PARK = -19.1°） */
export const DECK_SIZE = 248;
export const BEARING_CENTER_X = 217.5;
export const BEARING_CENTER_Y = 30.5;
export const REST_CENTER_X = 240.22;
export const REST_CENTER_Y = 148.3;
/** 停靠位臂管在支架处的切向倾角（相对竖直向下 +Y 顺时针旋转角度，单位度） */
export const REST_TUBE_ANGLE_DEG = 19.9;

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

export function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** 确定性各向同性高频哈希噪声，返回 [-1, 1] */
export function hashNoise2D(ix: number, iy: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  n = n ^ (n >>> 16);
  return ((n >>> 0) / 2147483647.5) - 1.0;
}

/** 双线性平滑值噪声，返回 [-1, 1] */
export function valueNoise2D(x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const n00 = hashNoise2D(ix, iy);
  const n10 = hashNoise2D(ix + 1, iy);
  const n01 = hashNoise2D(ix, iy + 1);
  const n11 = hashNoise2D(ix + 1, iy + 1);
  return mix(mix(n00, n10, ux), mix(n01, n11, ux), uy);
}

/** 圆角矩形有符号距离函数（中心在 (cx, cy)，半宽高 hw, hh，圆角 r） */
export function sdRoundedBox(
  px: number,
  py: number,
  cx: number,
  cy: number,
  hw: number,
  hh: number,
  r: number
): number {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}
