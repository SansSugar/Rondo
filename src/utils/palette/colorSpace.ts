/**
 * OKLab / OKLCH 感知色彩空间转换、sRGB 色域二分钳制与 WCAG 2.1 相对亮度求解器（无 DOM 依赖）。
 */

export interface RgbTuple {
  r: number;
  g: number;
  b: number;
}

// 256 项 sRGB -> Linear 查找表（Float64 保证与 IEEE-754 Math.pow 逐比特等价）
const SRGB_TO_LINEAR_LUT = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LINEAR_LUT[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function clampByte(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
}

export function clampRange(val: number, min: number, max: number): number {
  return val < min ? min : val > max ? max : val;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

export function getHueDistance(h1: number, h2: number): number {
  const diff = Math.abs(h1 - h2) % 360;
  return diff > 180 ? 360 - diff : diff;
}

function srgbChannelToLinear(cNorm: number): number {
  return cNorm <= 0.04045 ? cNorm / 12.92 : Math.pow((cNorm + 0.055) / 1.055, 2.4);
}

function srgbByteToLinear(v: number): number {
  if (Number.isInteger(v) && v >= 0 && v <= 255) {
    return SRGB_TO_LINEAR_LUT[v];
  }
  return srgbChannelToLinear(clamp01(v / 255));
}

function linearChannelToSrgb(cLin: number): number {
  const c = clamp01(cLin);
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

function relativeLuminanceFromLinear(rLin: number, gLin: number, bLin: number): number {
  return 0.2126 * rLin + 0.7152 * gLin + 0.0722 * bLin;
}

/**
 * 计算 sRGB 颜色的 WCAG 2.1 相对亮度 Y，范围 [0, 1]。
 */
export function getRelativeLuminance(r: number, g: number, b: number): number {
  const rLin = srgbByteToLinear(r);
  const gLin = srgbByteToLinear(g);
  const bLin = srgbByteToLinear(b);
  return relativeLuminanceFromLinear(rLin, gLin, bLin);
}

/**
 * 计算两个 sRGB 颜色之间的 WCAG 2.1 对比度，范围 [1, 21]。
 */
export function getContrastRatio(rgb1: RgbTuple, rgb2: RgbTuple): number {
  const y1 = getRelativeLuminance(rgb1.r, rgb1.g, rgb1.b);
  const y2 = getRelativeLuminance(rgb2.r, rgb2.g, rgb2.b);
  const lighter = Math.max(y1, y2);
  const darker = Math.min(y1, y2);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * 将 sRGB（0..255）转换至 OKLCH `[L(0..1), C(>=0), h(0..360)]`。
 */
export function rgbToOklch(r: number, g: number, b: number): [number, number, number] {
  const rLin = srgbByteToLinear(r);
  const gLin = srgbByteToLinear(g);
  const bLin = srgbByteToLinear(b);

  const l = 0.412165612 * rLin + 0.536275208 * gLin + 0.0514575653 * bLin;
  const m = 0.211859107 * rLin + 0.6807189584 * gLin + 0.107406579 * bLin;
  const s = 0.0883097947 * rLin + 0.2818474174 * gLin + 0.6302613616 * bLin;

  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);

  const okL = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
  const okA = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_;
  const okB = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_;

  const C = Math.hypot(okA, okB);
  let h = (Math.atan2(okB, okA) * 180) / Math.PI;
  if (h < 0) h += 360;

  return [okL, C, h];
}

function oklchToLinearSrgb(L: number, C: number, hDeg: number): [number, number, number] {
  const hRad = (hDeg * Math.PI) / 180;
  const a = C * Math.cos(hRad);
  const b = C * Math.sin(hRad);

  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const rLin = +4.0767245293 * l - 3.3072168827 * m + 0.2307590544 * s;
  const gLin = -1.2681437731 * l + 2.6093323231 * m - 0.341134429 * s;
  const bLin = -0.0041119885 * l - 0.70347631 * m + 1.7068625689 * s;

  return [rLin, gLin, bLin];
}

function isInLinearSrgbGamut(r: number, g: number, b: number): boolean {
  const eps = 1e-4;
  return r >= -eps && r <= 1 + eps && g >= -eps && g <= 1 + eps && b >= -eps && b <= 1 + eps;
}

// 固定 OKLCH (L, h) 对色度 C 做 12 轮二分收缩至 sRGB 色域内，避免通道硬截断导致色相偏移
function oklchToClampedLinearSrgb(
  L: number,
  desiredC: number,
  hDeg: number
): [number, number, number] {
  const full = oklchToLinearSrgb(L, desiredC, hDeg);
  if (isInLinearSrgbGamut(full[0], full[1], full[2])) {
    return [clamp01(full[0]), clamp01(full[1]), clamp01(full[2])];
  }

  let low = 0;
  let high = desiredC;
  for (let i = 0; i < 12; i++) {
    const mid = (low + high) * 0.5;
    const probe = oklchToLinearSrgb(L, mid, hDeg);
    if (isInLinearSrgbGamut(probe[0], probe[1], probe[2])) {
      low = mid;
    } else {
      high = mid;
    }
  }
  const best = oklchToLinearSrgb(L, low, hDeg);
  return [clamp01(best[0]), clamp01(best[1]), clamp01(best[2])];
}

function linearSrgbToByteRgb(rLin: number, gLin: number, bLin: number): RgbTuple {
  return {
    r: clampByte(linearChannelToSrgb(rLin) * 255),
    g: clampByte(linearChannelToSrgb(gLin) * 255),
    b: clampByte(linearChannelToSrgb(bLin) * 255),
  };
}

export function oklchToClampedSrgb(L: number, desiredC: number, hDeg: number): RgbTuple {
  const [rLin, gLin, bLin] = oklchToClampedLinearSrgb(L, desiredC, hDeg);
  return linearSrgbToByteRgb(rLin, gLin, bLin);
}

/**
 * 保持 OKLCH 色相 hDeg 与最大可用色度，通过 18 轮二分搜索 L 收敛至目标 WCAG 相对亮度 targetY。
 */
export function solveAccentColorForTargetY(
  hDeg: number,
  desiredC: number,
  targetY: number
): RgbTuple {
  let lowL = 0.15;
  let highL = 0.96;

  for (let i = 0; i < 18; i++) {
    const midL = (lowL + highL) * 0.5;
    const [rLin, gLin, bLin] = oklchToClampedLinearSrgb(midL, desiredC, hDeg);
    const y = relativeLuminanceFromLinear(rLin, gLin, bLin);
    if (y < targetY) {
      lowL = midL;
    } else {
      highL = midL;
    }
  }

  const finalL = (lowL + highL) * 0.5;
  const [rLin, gLin, bLin] = oklchToClampedLinearSrgb(finalL, desiredC, hDeg);
  return linearSrgbToByteRgb(rLin, gLin, bLin);
}

export function rgbToHex({ r, g, b }: RgbTuple): string {
  const toHex = (n: number) => clampByte(n).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function rgbToRgbaString({ r, g, b }: RgbTuple, alpha: number): string {
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// 从最终 sRGB 回算 HSL 色相 [0, 360)，确保 CSS hsla(var(--ambient-hue), ...) 与前景色同源
export function rgbToHslHue(r: number, g: number, b: number): number {
  const normR = r / 255;
  const normG = g / 255;
  const normB = b / 255;
  const max = Math.max(normR, normG, normB);
  const min = Math.min(normR, normG, normB);
  if (max === min) return 0;

  const d = max - min;
  let h = 0;
  switch (max) {
    case normR:
      h = (normG - normB) / d + (normG < normB ? 6 : 0);
      break;
    case normG:
      h = (normB - normR) / d + 2;
      break;
    case normB:
      h = (normR - normG) / d + 4;
      break;
  }
  return Math.round((h / 6) * 360) % 360;
}

/**
 * 求解桌面歌词与深色任务栏高亮色：
 * 钳制 OKLCH 明度 L ∈ [0.835, 0.868]、色度 C ∈ [0.038, 0.115]（随峰值色度平滑收敛），
 * 对 sRGB 高明度不对称区（蓝紫 270°、黄绿 108°）做明度补偿；peakChroma < 0.026 时回退 `#F8FAFC`。
 */
export function solveDesktopLyricColor(hDeg: number, peakChroma: number): RgbTuple {
  if (!Number.isFinite(peakChroma) || peakChroma < 0.026) {
    return { r: 248, g: 250, b: 252 };
  }

  let targetL = 0.855;
  const blueDist = getHueDistance(hDeg, 270);
  const yellowGreenDist = getHueDistance(hDeg, 108);

  if (blueDist < 55) {
    targetL -= ((55 - blueDist) / 55) * 0.020;
  } else if (yellowGreenDist < 40) {
    targetL += ((40 - yellowGreenDist) / 40) * 0.010;
  }

  targetL = clampRange(targetL, 0.835, 0.868);
  const desiredC = clampRange(peakChroma * 0.85, 0.038, 0.115);
  return oklchToClampedSrgb(targetL, desiredC, hDeg);
}
