/**
 * 封面 72 桶循环高斯平滑色相直方图与三光斑动态环境调色板合成核心（无 DOM 依赖）。
 */

import {
  clampRange,
  getHueDistance,
  oklchToClampedSrgb,
  rgbToHex,
  rgbToHslHue,
  rgbToOklch,
  rgbToRgbaString,
  smoothstep,
  solveAccentColorForTargetY,
  solveDesktopLyricColor,
} from "./colorSpace";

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
  /** 彩色丰度系数 `[0, 1]`：`0` 为黑白封面，低饱和封面平滑衰减，高饱和封面为 `1`，映射至 `--ambient-sat` */
  saturationScale: number;
  /** 是否判定为黑白或极低饱和度封面 */
  isMonochrome: boolean;
}

export const COLOR_SAMPLE_SIZE = 48;
const HUE_BIN_COUNT = 72; // 每桶 5°
const BIN_STEP_DEG = 360 / HUE_BIN_COUNT;
const SMOOTH_KERNEL = [0.06, 0.15, 0.24, 0.30, 0.24, 0.15, 0.06] as const;

const MIN_BG_TINT_OKLCH_C = 0.012;
const MAX_BG_TINT_OKLCH_C = 0.055;
const MIN_BG_TINT_OKLCH_L = 0.48;
const MAX_BG_TINT_OKLCH_L = 0.94;
const MIN_BG_TINT_AREA_RATIO = 0.10;
const MIN_BG_TINT_ANGLE_DEG = 45;

const MIN_SIGNAL_OKLCH_C = 0.018;
const SOFT_FULL_OKLCH_C = 0.052;
const STRONG_CHROMATIC_OKLCH_C = 0.042;
const MIN_CHROMATIC_OKLCH_L = 0.18;
const MAX_CHROMATIC_OKLCH_L = 0.97;

const MIN_SOFT_CHROMATIC_PIXEL_COUNT = 24;
const MIN_STRONG_CHROMATIC_PIXEL_COUNT = 12;
const MIN_EFFECTIVE_CHROMA_AREA = 0.025;
const MIN_STRONG_CHROMA_AREA = 0.022;
const MIN_SOFT_ONLY_CHROMA_AREA = 0.045;

const MIN_PEAK_ANGLE_DEG = 32;
const MIN_SECONDARY_PEAK_RATIO = 0.10;

const TARGET_LIGHT_ACCENT_Y = 0.150;
const TARGET_DARK_ACCENT_Y = 0.560;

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

  // 低饱和环境底色直方图：供单主色封面拾取大面积冷/暖灰底或淡天空色，避免兜底捏造色相
  const bgWeights = new Float64Array(HUE_BIN_COUNT);
  const bgChromaSum = new Float64Array(HUE_BIN_COUNT);
  const bgCosSum = new Float64Array(HUE_BIN_COUNT);
  const bgSinSum = new Float64Array(HUE_BIN_COUNT);
  const bgAreaBins = new Float64Array(HUE_BIN_COUNT);

  let totalValidWeight = 0;
  let softChromaticSpatialWeight = 0;
  let strongChromaticSpatialWeight = 0;
  let softChromaticPixelCount = 0;
  let strongChromaticPixelCount = 0;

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
      // 温和径向衰减（角落仍保留 70% 权重），防止人像居中肤色压制四周天空与环境背景
      let spatialWeight = 1.0 - 0.30 * radial2;
      if (isRowBorder || (applyBorderPenalty && (x < 2 || x >= width - 2))) {
        spatialWeight *= 0.45;
      }

      totalValidWeight += spatialWeight;

      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];

      const [L, C, h] = rgbToOklch(r, g, b);

      if (L < MIN_CHROMATIC_OKLCH_L || L > MAX_CHROMATIC_OKLCH_L || C < MIN_BG_TINT_OKLCH_C) {
        continue;
      }

      const bin = Math.min(HUE_BIN_COUNT - 1, Math.floor((h % 360) / BIN_STEP_DEG));
      const hRad = (h * Math.PI) / 180;
      const cosH = Math.cos(hRad);
      const sinH = Math.sin(hRad);

      // 仅采样中亮中性画布域（L >= 0.48），物理隔绝黑皮衣/深阴影反光偏色被误判为浅色背景
      if (C < MAX_BG_TINT_OKLCH_C && L >= MIN_BG_TINT_OKLCH_L && L <= MAX_BG_TINT_OKLCH_L) {
        const bgW = spatialWeight * smoothstep(MIN_BG_TINT_OKLCH_C, 0.024, C) * C;
        bgWeights[bin] += bgW;
        bgChromaSum[bin] += C * bgW;
        bgCosSum[bin] += cosH * bgW;
        bgSinSum[bin] += sinH * bgW;
        bgAreaBins[bin] += spatialWeight;
      }

      if (C < MIN_SIGNAL_OKLCH_C) {
        continue;
      }

      // 软色度门控：让大片低饱和天空/胶片灰蓝平滑入桶，避免单点硬阈值一刀切丢失
      const chromaGate = smoothstep(MIN_SIGNAL_OKLCH_C, SOFT_FULL_OKLCH_C, C);
      softChromaticSpatialWeight += spatialWeight * chromaGate;
      if (chromaGate > 0.15) {
        softChromaticPixelCount += 1;
      }
      if (C >= STRONG_CHROMATIC_OKLCH_C && L >= 0.22) {
        strongChromaticSpatialWeight += spatialWeight;
        strongChromaticPixelCount += 1;
      }

      // 平顶梯形明度权重：L ∈ [0.34, 0.78] 满权，对深蓝服装与明亮天空保持公平
      let lightnessWeight = 1.0;
      if (L < 0.34) {
        lightnessWeight = clampRange(
          0.30 + 0.70 * ((L - MIN_CHROMATIC_OKLCH_L) / (0.34 - MIN_CHROMATIC_OKLCH_L)),
          0.30,
          1.0
        );
      } else if (L > 0.78) {
        lightnessWeight = clampRange(
          0.25 + 0.75 * ((MAX_CHROMATIC_OKLCH_L - L) / (MAX_CHROMATIC_OKLCH_L - 0.78)),
          0.25,
          1.0
        );
      }

      const weight = chromaGate * Math.pow(C, 1.25) * lightnessWeight * spatialWeight;

      binWeights[bin] += weight;
      binChromaSum[bin] += C * weight;
      binCosSum[bin] += cosH * weight;
      binSinSum[bin] += sinH * weight;
    }
  }

  if (totalValidWeight <= 0) {
    return DEFAULT_AMBIENT_PALETTE;
  }

  const effectiveChromaArea = softChromaticSpatialWeight / totalValidWeight;
  const strongChromaArea = strongChromaticSpatialWeight / totalValidWeight;

  // 黑白 / 极低饱和度封面识别：防止角落小印章或扫描灰噪劫持全应用配色，同时保留大片莫兰迪低饱和封面
  if (
    softChromaticPixelCount < MIN_SOFT_CHROMATIC_PIXEL_COUNT ||
    (effectiveChromaArea < MIN_EFFECTIVE_CHROMA_AREA && strongChromaArea < MIN_STRONG_CHROMA_AREA) ||
    (strongChromaticPixelCount < MIN_STRONG_CHROMATIC_PIXEL_COUNT &&
      effectiveChromaArea < MIN_SOFT_ONLY_CHROMA_AREA)
  ) {
    return MONOCHROME_AMBIENT_PALETTE;
  }

  const radius = 3;
  const smoothHistogram = (source: Float64Array): Float64Array => {
    const out = new Float64Array(HUE_BIN_COUNT);
    for (let i = 0; i < HUE_BIN_COUNT; i++) {
      let acc = 0;
      for (let offset = -radius; offset <= radius; offset++) {
        const targetBin = (i + offset + HUE_BIN_COUNT) % HUE_BIN_COUNT;
        acc += source[targetBin] * SMOOTH_KERNEL[offset + radius];
      }
      out[i] = acc;
    }
    return out;
  };

  const resolvePeakFrom = (
    centerBin: number,
    weights: Float64Array,
    chromaSum: Float64Array,
    cosSum: Float64Array,
    sinSum: Float64Array,
    smoothedWeights: Float64Array
  ): ExtractedPeak | null => {
    let wSum = 0;
    let cSum = 0;
    let cosAcc = 0;
    let sinAcc = 0;
    for (let offset = -radius; offset <= radius; offset++) {
      const b = (centerBin + offset + HUE_BIN_COUNT) % HUE_BIN_COUNT;
      wSum += weights[b];
      cSum += chromaSum[b];
      cosAcc += cosSum[b];
      sinAcc += sinSum[b];
    }
    if (wSum <= 0) return null;
    const hOk = ((Math.atan2(sinAcc, cosAcc) * 180) / Math.PI + 360) % 360;
    const cOk = cSum / wSum;
    return {
      bin: centerBin,
      weight: smoothedWeights[centerBin],
      hOk,
      cOk,
    };
  };

  // 循环高斯核平滑（跨越 0°/360° 无缝卷积，彻底消除正红桶边界割裂）
  const smoothed = smoothHistogram(binWeights);

  let bestBin1 = -1;
  let bestSmooth1 = 0;
  for (let i = 0; i < HUE_BIN_COUNT; i++) {
    if (smoothed[i] > bestSmooth1) {
      bestSmooth1 = smoothed[i];
      bestBin1 = i;
    }
  }

  const peak1 =
    bestBin1 >= 0
      ? resolvePeakFrom(bestBin1, binWeights, binChromaSum, binCosSum, binSinSum, smoothed)
      : null;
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
  const peak2 =
    bestBin2 >= 0
      ? resolvePeakFrom(bestBin2, binWeights, binChromaSum, binCosSum, binSinSum, smoothed)
      : null;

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
  const peak3 =
    bestBin3 >= 0
      ? resolvePeakFrom(bestBin3, binWeights, binChromaSum, binCosSum, binSinSum, smoothed)
      : null;

  // 单主色封面无次峰时，尝试从低饱和背景底色拾取真实冷/暖中性倾向（如大片冷灰底）
  let bgTintPeak: ExtractedPeak | null = null;
  if (!peak2) {
    const bgSmoothed = smoothHistogram(bgWeights);
    let bestBgBin = -1;
    let bestBgSmooth = 0;
    for (let i = 0; i < HUE_BIN_COUNT; i++) {
      if (bgSmoothed[i] <= 0) continue;
      const candidateHue = (i + 0.5) * BIN_STEP_DEG;
      if (
        getHueDistance(candidateHue, peak1.hOk) >= MIN_BG_TINT_ANGLE_DEG &&
        bgSmoothed[i] > bestBgSmooth
      ) {
        bestBgSmooth = bgSmoothed[i];
        bestBgBin = i;
      }
    }
    if (bestBgBin >= 0) {
      let bgWindowArea = 0;
      for (let offset = -4; offset <= 4; offset++) {
        bgWindowArea += bgAreaBins[(bestBgBin + offset + HUE_BIN_COUNT) % HUE_BIN_COUNT];
      }
      if (bgWindowArea / totalValidWeight >= MIN_BG_TINT_AREA_RATIO) {
        bgTintPeak = resolvePeakFrom(
          bestBgBin,
          bgWeights,
          bgChromaSum,
          bgCosSum,
          bgSinSum,
          bgSmoothed
        );
      }
    }
  }

  // 连续鲜艳度因子：低饱和胶片/莫兰迪封面自动克制收敛，高饱和封面维持通透饱满
  const peakFactor = smoothstep(0.026, 0.100, peak1.cOk);
  const areaFactor = smoothstep(0.035, 0.25, effectiveChromaArea);
  const vividness = clampRange(0.25 + 0.75 * (0.65 * peakFactor + 0.35 * areaFactor), 0.25, 1.0);
  const saturationScale = Math.round(clampRange(0.32 + 0.68 * vividness, 0.35, 1.0) * 1000) / 1000;

  const lightAccentMinC = 0.048 + 0.067 * vividness;
  const darkAccentMinC = 0.044 + 0.061 * vividness;
  const accentDesiredC = clampRange(peak1.cOk * 1.12, lightAccentMinC, 0.215);
  const accentLightRgb = solveAccentColorForTargetY(peak1.hOk, accentDesiredC, TARGET_LIGHT_ACCENT_Y);
  const accentDarkRgb = solveAccentColorForTargetY(
    peak1.hOk,
    clampRange(peak1.cOk * 1.05, darkAccentMinC, 0.195),
    TARGET_DARK_ACCENT_Y
  );
  const desktopLyricRgb = solveDesktopLyricColor(peak1.hOk, peak1.cOk);

  // 回算标准 HSL 色相供所有 CSS hsla(var(--ambient-hue), ...) 消费方使用
  const primaryHue = rgbToHslHue(accentLightRgb.r, accentLightRgb.g, accentLightRgb.b);

  const secondarySource = peak2 ?? bgTintPeak;
  const isRedZone = peak1.hOk <= 38 || peak1.hOk >= 345;
  // 红色系兜底向品红/玫红方向微偏，避免 +偏移滑向封面不存在的橘黄色
  const fallbackShift2 = isRedZone ? -14 : 14;
  const fallbackShift3 = isRedZone ? 12 : -18;

  let secondaryHue: number;
  if (secondarySource) {
    const secRepRgb = solveAccentColorForTargetY(
      secondarySource.hOk,
      clampRange(secondarySource.cOk, 0.06, 0.18),
      0.20
    );
    secondaryHue = rgbToHslHue(secRepRgb.r, secRepRgb.g, secRepRgb.b);
  } else {
    secondaryHue = (primaryHue + fallbackShift2 + 360) % 360;
  }

  const hOk1 = peak1.hOk;
  const blob1MinC = 0.016 + 0.022 * vividness;
  const blob1C = clampRange(peak1.cOk * 0.36, blob1MinC, 0.056);
  const darkBlob1MinC = 0.018 + 0.024 * vividness;
  const darkBlob1C = clampRange(peak1.cOk * 0.42, darkBlob1MinC, 0.068);

  let hOk2: number;
  let blob2C: number;
  let darkBlob2C: number;
  if (peak2) {
    hOk2 = peak2.hOk;
    const p2Vivid = clampRange(0.25 + 0.75 * smoothstep(0.024, 0.095, peak2.cOk), 0.25, 1.0);
    blob2C = clampRange(peak2.cOk * 0.38, 0.016 + 0.018 * p2Vivid, 0.050);
    darkBlob2C = clampRange(peak2.cOk * 0.44, 0.018 + 0.020 * p2Vivid, 0.060);
  } else if (bgTintPeak) {
    hOk2 = bgTintPeak.hOk;
    blob2C = clampRange(bgTintPeak.cOk * 0.85, 0.014, 0.024);
    darkBlob2C = clampRange(bgTintPeak.cOk * 0.95, 0.016, 0.028);
  } else {
    hOk2 = (hOk1 + fallbackShift2 + 360) % 360;
    blob2C = clampRange(blob1C * 0.62, 0.012, 0.032);
    darkBlob2C = clampRange(darkBlob1C * 0.62, 0.014, 0.038);
  }

  let hOk3: number;
  let blob3C: number;
  let darkBlob3C: number;
  if (peak3) {
    hOk3 = peak3.hOk;
    const p3Vivid = clampRange(0.25 + 0.75 * smoothstep(0.024, 0.095, peak3.cOk), 0.25, 1.0);
    blob3C = clampRange(peak3.cOk * 0.32, 0.012 + 0.016 * p3Vivid, 0.044);
    darkBlob3C = clampRange(peak3.cOk * 0.38, 0.014 + 0.018 * p3Vivid, 0.052);
  } else if (bgTintPeak) {
    hOk3 = bgTintPeak.hOk;
    blob3C = clampRange(blob2C * 0.78, 0.010, 0.020);
    darkBlob3C = clampRange(darkBlob2C * 0.78, 0.012, 0.024);
  } else if (peak2) {
    // 双色封面缺少第三峰时，中间过渡光斑压低色度做空气感衔接，避免干扰主次冷暖格局
    hOk3 = (hOk1 + fallbackShift3 + 360) % 360;
    blob3C = clampRange(Math.min(blob1C, blob2C) * 0.68, 0.012, 0.026);
    darkBlob3C = clampRange(Math.min(darkBlob1C, darkBlob2C) * 0.68, 0.014, 0.030);
  } else {
    hOk3 = (hOk1 + fallbackShift3 + 360) % 360;
    blob3C = clampRange(blob1C * 0.48, 0.010, 0.026);
    darkBlob3C = clampRange(darkBlob1C * 0.48, 0.012, 0.030);
  }

  const blob1Rgb = oklchToClampedSrgb(0.915, blob1C, hOk1);
  const blob2Rgb = oklchToClampedSrgb(0.925, blob2C, hOk2);
  const blob3Rgb = oklchToClampedSrgb(0.935, blob3C, hOk3);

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
    saturationScale,
    isMonochrome: false,
  };
}
