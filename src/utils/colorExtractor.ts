import { getCoverFingerprint } from "./coverEdgeAnalyzer";

/**
 * 封面动态调色板萃取模块。
 * 基于 OKLab/OKLCH 感知色彩空间、72 桶循环平滑色相直方图与 WCAG 2.1 相对亮度 Y 钳制，
 * 稳定提取主/次/三色相，避免极暗/极亮 HSL 饱和度失真、0°/360° 红色边界割裂与跨色相亮度失衡。
 */

export interface AmbientPalette {
  /** 标准 HSL 主色相，范围 [0, 360) */
  primaryHue: number;
  /** 标准 HSL 次色相，范围 [0, 360) */
  secondaryHue: number;
  /** 散景光斑 1（高明度低色度 rgba） */
  blob1Color: string;
  /** 散景光斑 2（高明度低色度 rgba） */
  blob2Color: string;
  /** 散景光斑 3（高明度低色度 rgba） */
  blob3Color: string;
  /** 深色模式散景光斑 1（低明度低色度 rgba） */
  darkBlob1Color: string;
  /** 深色模式散景光斑 2（低明度低色度 rgba） */
  darkBlob2Color: string;
  /** 深色模式散景光斑 3（低明度低色度 rgba） */
  darkBlob3Color: string;
  /** 亮底高对比度点缀色 `#RRGGBB`（WCAG Y ≈ 0.150，CR >= 4.78:1） */
  accentColor: string;
  /** 深底高对比度点缀色 `#RRGGBB`（WCAG Y ≈ 0.560，供暗色任务栏与深色模式使用） */
  accentDarkColor: string;
  /** 深底点缀色 `"r, g, b"` 格式字符串 */
  accentDarkRgb: string;
  /** 深底半透明光晕色 `rgba(...)` */
  accentDarkGlow: string;
  /** 桌面歌词与深色任务栏高亮色 `#RRGGBB`（OKLCH L ∈ [0.835, 0.868]，C <= 0.115） */
  desktopLyricColor: string;
  /** `"r, g, b"` 格式字符串，供桌面歌词发光与停泊槽预览复用 */
  desktopLyricGlowRgb: string;
  /** `"r, g, b"` 格式字符串，供 Canvas 渐变拼装 rgba */
  accentRgb: string;
  /** 半透明光晕色 `rgba(...)` */
  accentGlow: string;
  /** `1` 表示彩色封面，`0` 表示黑白/低饱和度封面，映射至 `--ambient-sat` */
  saturationScale: number;
  /** 是否判定为黑白或极低饱和度封面 */
  isMonochrome: boolean;
}

const SAMPLE_SIZE = 48;
const HUE_BIN_COUNT = 72; // 每桶 5°
const BIN_STEP_DEG = 360 / HUE_BIN_COUNT;
const SMOOTH_KERNEL = [0.06, 0.15, 0.24, 0.30, 0.24, 0.15, 0.06] as const;

const MIN_CHROMATIC_OKLCH_C = 0.045;
const MIN_CHROMATIC_OKLCH_L = 0.24;
const MAX_CHROMATIC_OKLCH_L = 0.96;
const MIN_CHROMATIC_AREA_RATIO = 0.035;
const MIN_CHROMATIC_PIXEL_COUNT = 20;

const MIN_PEAK_ANGLE_DEG = 32;
const MIN_SECONDARY_PEAK_RATIO = 0.10;

const TARGET_LIGHT_ACCENT_Y = 0.150;
const TARGET_DARK_ACCENT_Y = 0.560;

const MAX_PALETTE_CACHE_ENTRIES = 128;
const IMAGE_LOAD_TIMEOUT_MS = 8000;

interface RgbTuple {
  r: number;
  g: number;
  b: number;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function clampByte(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function srgbChannelToLinear(cNorm: number): number {
  return cNorm <= 0.04045 ? cNorm / 12.92 : Math.pow((cNorm + 0.055) / 1.055, 2.4);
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
  const rLin = srgbChannelToLinear(clamp01(r / 255));
  const gLin = srgbChannelToLinear(clamp01(g / 255));
  const bLin = srgbChannelToLinear(clamp01(b / 255));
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
  const rLin = srgbChannelToLinear(r / 255);
  const gLin = srgbChannelToLinear(g / 255);
  const bLin = srgbChannelToLinear(b / 255);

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

function oklchToClampedSrgb(L: number, desiredC: number, hDeg: number): RgbTuple {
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

function rgbToHex({ r, g, b }: RgbTuple): string {
  const toHex = (n: number) => clampByte(n).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function rgbToRgbaString({ r, g, b }: RgbTuple, alpha: number): string {
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// 从最终 sRGB 回算 HSL 色相 [0, 360)，确保 CSS hsla(var(--ambient-hue), ...) 与前景色同源
function rgbToHslHue(r: number, g: number, b: number): number {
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

function getHueDistance(h1: number, h2: number): number {
  const diff = Math.abs(h1 - h2) % 360;
  return diff > 180 ? 360 - diff : diff;
}

function clampRange(val: number, min: number, max: number): number {
  return val < min ? min : val > max ? max : val;
}

/**
 * 求解桌面歌词与深色任务栏高亮色：
 * 钳制 OKLCH 明度 L ∈ [0.835, 0.868]、色度 C ∈ [0.075, 0.115]，
 * 对 sRGB 高明度不对称区（蓝紫 270°、黄绿 108°）做明度补偿；peakChroma < 0.03 时回退 `#F8FAFC`。
 */
export function solveDesktopLyricColor(hDeg: number, peakChroma: number): RgbTuple {
  if (!Number.isFinite(peakChroma) || peakChroma < 0.03) {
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
  const desiredC = clampRange(peakChroma * 0.72, 0.075, 0.115);
  return oklchToClampedSrgb(targetL, desiredC, hDeg);
}

function buildDefaultPalette(): AmbientPalette {
  const lightAccentRgb = solveAccentColorForTargetY(68, 0.165, 0.153);
  const darkAccentRgb = solveAccentColorForTargetY(72, 0.155, TARGET_DARK_ACCENT_Y);
  const desktopLyricRgb = oklchToClampedSrgb(0.865, 0.042, 74);
  const blob1Rgb = oklchToClampedSrgb(0.915, 0.048, 74);
  const blob2Rgb = oklchToClampedSrgb(0.925, 0.036, 252);
  const blob3Rgb = oklchToClampedSrgb(0.935, 0.026, 248);
  const darkBlob1Rgb = oklchToClampedSrgb(0.25, 0.056, 74);
  const darkBlob2Rgb = oklchToClampedSrgb(0.22, 0.044, 252);
  const darkBlob3Rgb = oklchToClampedSrgb(0.20, 0.036, 248);

  return {
    primaryHue: 38,
    secondaryHue: 215,
    blob1Color: rgbToRgbaString(blob1Rgb, 0.92),
    blob2Color: rgbToRgbaString(blob2Rgb, 0.88),
    blob3Color: rgbToRgbaString(blob3Rgb, 0.78),
    darkBlob1Color: rgbToRgbaString(darkBlob1Rgb, 0.86),
    darkBlob2Color: rgbToRgbaString(darkBlob2Rgb, 0.80),
    darkBlob3Color: rgbToRgbaString(darkBlob3Rgb, 0.72),
    accentColor: rgbToHex(lightAccentRgb),
    accentDarkColor: rgbToHex(darkAccentRgb),
    accentDarkRgb: `${darkAccentRgb.r}, ${darkAccentRgb.g}, ${darkAccentRgb.b}`,
    accentDarkGlow: rgbToRgbaString(darkAccentRgb, 0.34),
    desktopLyricColor: rgbToHex(desktopLyricRgb),
    desktopLyricGlowRgb: `${desktopLyricRgb.r}, ${desktopLyricRgb.g}, ${desktopLyricRgb.b}`,
    accentRgb: `${lightAccentRgb.r}, ${lightAccentRgb.g}, ${lightAccentRgb.b}`,
    accentGlow: rgbToRgbaString(lightAccentRgb, 0.28),
    saturationScale: 1,
    isMonochrome: false,
  };
}

/** 无封面或图片加载失败时的默认调色板（琥珀金主色）。 */
export const DEFAULT_AMBIENT_PALETTE: AmbientPalette = buildDefaultPalette();

/** 黑白或极低饱和度封面专用中性色调色板。 */
export const MONOCHROME_AMBIENT_PALETTE: AmbientPalette = {
  primaryHue: 215,
  secondaryHue: 220,
  blob1Color: "rgba(226, 232, 240, 0.92)",
  blob2Color: "rgba(232, 236, 242, 0.88)",
  blob3Color: "rgba(241, 245, 249, 0.80)",
  darkBlob1Color: "rgba(30, 41, 59, 0.82)",
  darkBlob2Color: "rgba(23, 32, 48, 0.78)",
  darkBlob3Color: "rgba(18, 25, 38, 0.72)",
  accentColor: "#334155",
  accentDarkColor: "#E2E8F0",
  accentDarkRgb: "226, 232, 240",
  accentDarkGlow: "rgba(226, 232, 240, 0.28)",
  desktopLyricColor: "#F8FAFC",
  desktopLyricGlowRgb: "248, 250, 252",
  accentRgb: "51, 65, 85",
  accentGlow: "rgba(51, 65, 85, 0.24)",
  saturationScale: 0,
  isMonochrome: true,
};

const paletteCache = new Map<string, AmbientPalette>();
const inFlightPromises = new Map<string, Promise<AmbientPalette>>();

function getCachedPalette(key: string): AmbientPalette | undefined {
  const hit = paletteCache.get(key);
  if (!hit) return undefined;
  paletteCache.delete(key);
  paletteCache.set(key, hit);
  return hit;
}

function setCachedPalette(key: string, value: AmbientPalette): void {
  if (paletteCache.has(key)) {
    paletteCache.delete(key);
  } else if (paletteCache.size >= MAX_PALETTE_CACHE_ENTRIES) {
    const oldestKey = paletteCache.keys().next().value;
    if (oldestKey !== undefined) {
      paletteCache.delete(oldestKey);
    }
  }
  paletteCache.set(key, value);
}

/** 仅用于测试或诊断获取当前缓存条目数 */
export function getPaletteCacheSize(): number {
  return paletteCache.size;
}

/** 清理内存调色板缓存 */
export function clearPaletteCache(): void {
  paletteCache.clear();
}

let sharedCanvas: HTMLCanvasElement | null = null;
let sharedCtx: CanvasRenderingContext2D | null = null;

function getSharedCanvasContext(): CanvasRenderingContext2D | null {
  if (typeof document === "undefined") return null;
  if (!sharedCanvas) {
    sharedCanvas = document.createElement("canvas");
    sharedCanvas.width = SAMPLE_SIZE;
    sharedCanvas.height = SAMPLE_SIZE;
    sharedCtx = sharedCanvas.getContext("2d", { willReadFrequently: true });
  }
  return sharedCtx;
}

interface ExtractedPeak {
  bin: number;
  weight: number;
  hOk: number;
  cOk: number;
}

/**
 * 从 RGBA 像素缓冲区萃取动态环境调色板（纯计算函数，无 DOM 依赖）。
 * 缓冲区无效时回退 `DEFAULT_AMBIENT_PALETTE`；彩色像素占比低于阈值时回退 `MONOCHROME_AMBIENT_PALETTE`。
 */
export function extractPaletteFromPixels(
  data: Uint8ClampedArray,
  width: number,
  height: number
): AmbientPalette {
  if (!data || width <= 0 || height <= 0 || data.length < width * height * 4) {
    return DEFAULT_AMBIENT_PALETTE;
  }

  const binWeights = new Float64Array(HUE_BIN_COUNT);
  const binChromaSum = new Float64Array(HUE_BIN_COUNT);
  const binCosSum = new Float64Array(HUE_BIN_COUNT);
  const binSinSum = new Float64Array(HUE_BIN_COUNT);

  let totalValidWeight = 0;
  let chromaticSpatialWeight = 0;
  let chromaticPixelCount = 0;

  const halfW = Math.max(1, width * 0.5);
  const halfH = Math.max(1, height * 0.5);
  const centerX = (width - 1) * 0.5;
  const centerY = (height - 1) * 0.5;
  const applyBorderPenalty = width >= 16 && height >= 16;

  for (let y = 0; y < height; y++) {
    const ny = (y - centerY) / halfH;
    const isRowBorder = applyBorderPenalty && (y < 2 || y >= height - 2);

    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const a = data[idx + 3];
      if (a < 128) continue;

      const nx = (x - centerX) / halfW;
      const radial2 = Math.min(1, (nx * nx + ny * ny) * 0.5);
      let spatialWeight = 1.0 - 0.65 * radial2;
      if (isRowBorder || (applyBorderPenalty && (x < 2 || x >= width - 2))) {
        spatialWeight *= 0.35;
      }

      totalValidWeight += spatialWeight;

      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];

      const [L, C, h] = rgbToOklch(r, g, b);

      // 过滤过暗、过亮与低感知色度的近黑/近白/灰度噪声像素
      if (
        L < MIN_CHROMATIC_OKLCH_L ||
        L > MAX_CHROMATIC_OKLCH_L ||
        C < MIN_CHROMATIC_OKLCH_C
      ) {
        continue;
      }

      chromaticSpatialWeight += spatialWeight;
      chromaticPixelCount += 1;

      const lightnessWeight = Math.max(0.15, 1.0 - Math.abs(L - 0.58) * 1.15);
      const weight = Math.pow(C, 1.35) * lightnessWeight * spatialWeight;

      const bin = Math.min(HUE_BIN_COUNT - 1, Math.floor((h % 360) / BIN_STEP_DEG));
      const hRad = (h * Math.PI) / 180;

      binWeights[bin] += weight;
      binChromaSum[bin] += C * weight;
      binCosSum[bin] += Math.cos(hRad) * weight;
      binSinSum[bin] += Math.sin(hRad) * weight;
    }
  }

  if (totalValidWeight <= 0) {
    return DEFAULT_AMBIENT_PALETTE;
  }

  // 黑白 / 极低饱和度封面识别：防止角落小印章或彩色文字劫持全应用配色
  if (
    chromaticPixelCount < MIN_CHROMATIC_PIXEL_COUNT ||
    chromaticSpatialWeight / totalValidWeight < MIN_CHROMATIC_AREA_RATIO
  ) {
    return MONOCHROME_AMBIENT_PALETTE;
  }

  // 循环高斯核平滑（跨越 0°/360° 无缝卷积，彻底消除正红桶边界割裂）
  const smoothed = new Float64Array(HUE_BIN_COUNT);
  const radius = 3;
  for (let i = 0; i < HUE_BIN_COUNT; i++) {
    let acc = 0;
    for (let offset = -radius; offset <= radius; offset++) {
      const targetBin = (i + offset + HUE_BIN_COUNT) % HUE_BIN_COUNT;
      acc += binWeights[targetBin] * SMOOTH_KERNEL[offset + radius];
    }
    smoothed[i] = acc;
  }

  const resolvePeakStats = (centerBin: number): ExtractedPeak | null => {
    let wSum = 0;
    let cSum = 0;
    let cosSum = 0;
    let sinSum = 0;
    for (let offset = -radius; offset <= radius; offset++) {
      const b = (centerBin + offset + HUE_BIN_COUNT) % HUE_BIN_COUNT;
      wSum += binWeights[b];
      cSum += binChromaSum[b];
      cosSum += binCosSum[b];
      sinSum += binSinSum[b];
    }
    if (wSum <= 0) return null;
    const hOk = ((Math.atan2(sinSum, cosSum) * 180) / Math.PI + 360) % 360;
    const cOk = cSum / wSum;
    return {
      bin: centerBin,
      weight: smoothed[centerBin],
      hOk,
      cOk,
    };
  };

  let bestBin1 = -1;
  let bestSmooth1 = 0;
  for (let i = 0; i < HUE_BIN_COUNT; i++) {
    if (smoothed[i] > bestSmooth1) {
      bestSmooth1 = smoothed[i];
      bestBin1 = i;
    }
  }

  const peak1 = bestBin1 >= 0 ? resolvePeakStats(bestBin1) : null;
  if (!peak1) {
    return MONOCHROME_AMBIENT_PALETTE;
  }

  const minProminentWeight = peak1.weight * MIN_SECONDARY_PEAK_RATIO;

  // 次峰与主峰圆周角距 >= 32° 且平滑权重 >= 主峰 10%
  let bestBin2 = -1;
  let bestSmooth2 = 0;
  for (let i = 0; i < HUE_BIN_COUNT; i++) {
    if (smoothed[i] < minProminentWeight) continue;
    const candidateHue = (i + 0.5) * BIN_STEP_DEG;
    if (getHueDistance(candidateHue, peak1.hOk) >= MIN_PEAK_ANGLE_DEG && smoothed[i] > bestSmooth2) {
      bestSmooth2 = smoothed[i];
      bestBin2 = i;
    }
  }
  const peak2 = bestBin2 >= 0 ? resolvePeakStats(bestBin2) : null;

  let bestBin3 = -1;
  let bestSmooth3 = 0;
  if (peak2) {
    for (let i = 0; i < HUE_BIN_COUNT; i++) {
      if (smoothed[i] < minProminentWeight) continue;
      const candidateHue = (i + 0.5) * BIN_STEP_DEG;
      if (
        getHueDistance(candidateHue, peak1.hOk) >= MIN_PEAK_ANGLE_DEG &&
        getHueDistance(candidateHue, peak2.hOk) >= MIN_PEAK_ANGLE_DEG &&
        smoothed[i] > bestSmooth3
      ) {
        bestSmooth3 = smoothed[i];
        bestBin3 = i;
      }
    }
  }
  const peak3 = bestBin3 >= 0 ? resolvePeakStats(bestBin3) : null;

  const accentDesiredC = clampRange(peak1.cOk * 1.12, 0.115, 0.215);
  const accentLightRgb = solveAccentColorForTargetY(peak1.hOk, accentDesiredC, TARGET_LIGHT_ACCENT_Y);
  const accentDarkRgb = solveAccentColorForTargetY(
    peak1.hOk,
    clampRange(peak1.cOk * 1.05, 0.105, 0.195),
    TARGET_DARK_ACCENT_Y
  );
  const desktopLyricRgb = solveDesktopLyricColor(peak1.hOk, peak1.cOk);

  // 回算标准 HSL 色相供所有 CSS hsla(var(--ambient-hue), ...) 消费方使用
  const primaryHue = rgbToHslHue(accentLightRgb.r, accentLightRgb.g, accentLightRgb.b);

  let secondaryHue: number;
  if (peak2) {
    const secRepRgb = solveAccentColorForTargetY(
      peak2.hOk,
      clampRange(peak2.cOk, 0.09, 0.18),
      0.20
    );
    secondaryHue = rgbToHslHue(secRepRgb.r, secRepRgb.g, secRepRgb.b);
  } else {
    secondaryHue = (primaryHue + 26) % 360;
  }

  // 散景光斑采用高明度低色度 OKLCH；缺少第 2/3 色相峰时取 +26°/-24° 邻近色，避免 180° 互补色割裂
  const hOk1 = peak1.hOk;
  const hOk2 = peak2 ? peak2.hOk : (hOk1 + 26) % 360;
  const hOk3 = peak3 ? peak3.hOk : (hOk1 - 24 + 360) % 360;

  const blob1C = clampRange(peak1.cOk * 0.34, 0.038, 0.056);
  const blob2C = peak2 ? clampRange(peak2.cOk * 0.32, 0.034, 0.050) : 0.042;
  const blob3C = peak3 ? clampRange(peak3.cOk * 0.28, 0.028, 0.044) : 0.032;

  const blob1Rgb = oklchToClampedSrgb(0.915, blob1C, hOk1);
  const blob2Rgb = oklchToClampedSrgb(0.925, blob2C, hOk2);
  const blob3Rgb = oklchToClampedSrgb(0.935, blob3C, hOk3);

  const darkBlob1C = clampRange(peak1.cOk * 0.42, 0.042, 0.068);
  const darkBlob2C = peak2 ? clampRange(peak2.cOk * 0.38, 0.038, 0.060) : 0.046;
  const darkBlob3C = peak3 ? clampRange(peak3.cOk * 0.34, 0.032, 0.052) : 0.038;

  const darkBlob1Rgb = oklchToClampedSrgb(0.25, darkBlob1C, hOk1);
  const darkBlob2Rgb = oklchToClampedSrgb(0.22, darkBlob2C, hOk2);
  const darkBlob3Rgb = oklchToClampedSrgb(0.20, darkBlob3C, hOk3);

  return {
    primaryHue,
    secondaryHue,
    blob1Color: rgbToRgbaString(blob1Rgb, 0.92),
    blob2Color: rgbToRgbaString(blob2Rgb, 0.88),
    blob3Color: rgbToRgbaString(blob3Rgb, 0.78),
    darkBlob1Color: rgbToRgbaString(darkBlob1Rgb, 0.86),
    darkBlob2Color: rgbToRgbaString(darkBlob2Rgb, 0.80),
    darkBlob3Color: rgbToRgbaString(darkBlob3Rgb, 0.72),
    accentColor: rgbToHex(accentLightRgb),
    accentDarkColor: rgbToHex(accentDarkRgb),
    accentDarkRgb: `${accentDarkRgb.r}, ${accentDarkRgb.g}, ${accentDarkRgb.b}`,
    accentDarkGlow: rgbToRgbaString(accentDarkRgb, 0.34),
    desktopLyricColor: rgbToHex(desktopLyricRgb),
    desktopLyricGlowRgb: `${desktopLyricRgb.r}, ${desktopLyricRgb.g}, ${desktopLyricRgb.b}`,
    accentRgb: `${accentLightRgb.r}, ${accentLightRgb.g}, ${accentLightRgb.b}`,
    accentGlow: rgbToRgbaString(accentLightRgb, 0.28),
    saturationScale: 1,
    isMonochrome: false,
  };
}

/**
 * 从图片 URL 异步萃取动态环境调色板（含 128 条 64-bit 指纹 LRU 缓存与并发去重）。
 * URL 为空、加载失败或超过 8000ms 超时时回退 `DEFAULT_AMBIENT_PALETTE` 且不写入缓存。
 */
export async function extractPaletteFromImage(
  imageUrl: string | null
): Promise<AmbientPalette> {
  if (!imageUrl) {
    return DEFAULT_AMBIENT_PALETTE;
  }

  const cacheKey = getCoverFingerprint(imageUrl);
  const cached = getCachedPalette(cacheKey);
  if (cached) {
    return cached;
  }

  const existingPromise = inFlightPromises.get(cacheKey);
  if (existingPromise) {
    return existingPromise;
  }

  const promise = (async (): Promise<AmbientPalette> => {
    try {
      const outcome = await new Promise<{ ok: boolean; palette: AmbientPalette }>((resolve) => {
        if (typeof Image === "undefined") {
          resolve({ ok: false, palette: DEFAULT_AMBIENT_PALETTE });
          return;
        }

        const img = new Image();
        let settled = false;

        const finish = (ok: boolean, palette: AmbientPalette) => {
          if (settled) return;
          settled = true;
          clearTimeout(timerId);
          img.onload = null;
          img.onerror = null;
          resolve({ ok, palette });
        };

        const timerId = setTimeout(() => {
          finish(false, DEFAULT_AMBIENT_PALETTE);
        }, IMAGE_LOAD_TIMEOUT_MS);

        if (imageUrl.startsWith("http://") || imageUrl.startsWith("https://")) {
          img.crossOrigin = "Anonymous";
        }

        img.onload = () => {
          try {
            const ctx = getSharedCanvasContext();
            if (!ctx) {
              finish(false, DEFAULT_AMBIENT_PALETTE);
              return;
            }
            ctx.clearRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
            ctx.drawImage(img, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
            const imageData = ctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
            const extracted = extractPaletteFromPixels(
              imageData.data,
              SAMPLE_SIZE,
              SAMPLE_SIZE
            );
            finish(true, extracted);
          } catch {
            finish(false, DEFAULT_AMBIENT_PALETTE);
          }
        };

        img.onerror = () => {
          finish(false, DEFAULT_AMBIENT_PALETTE);
        };

        img.src = imageUrl;
      });

      if (outcome.ok) {
        setCachedPalette(cacheKey, outcome.palette);
      }
      return outcome.palette;
    } catch {
      return DEFAULT_AMBIENT_PALETTE;
    } finally {
      inFlightPromises.delete(cacheKey);
    }
  })();

  inFlightPromises.set(cacheKey, promise);
  return promise;
}
