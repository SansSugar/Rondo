/**
 * 专辑封面白边检测纯计算核心（无 DOM / 存储依赖，可在主线程与 Web Worker 共用）。
 */

export interface CoverCropResult {
  hasWhiteBorder: boolean;
  /** 建议放大倍率，上限 `MAX_CROP_SCALE (1.45)` */
  scale: number;
  /** X 轴居中补偿百分比（%） */
  offsetXPercent: number;
  /** Y 轴居中补偿百分比（%） */
  offsetYPercent: number;
}

interface SideMeasurement {
  side: "top" | "bottom" | "left" | "right";
  depth: number;
  overshot: boolean;
  refR: number;
  refG: number;
  refB: number;
  edgeSpan: number;
}

export const EDGE_ANALYSIS_SIZE = 96;
const MAX_SCAN_RATIO = 0.28; // 最大探测深度 28% (~26px @ 96x96)
const EDGE_MARGIN = 6;
const MIN_BORDER_DEPTH_PX = 2;

// 仅针对白/米白/浅灰边（高明度、低色度），避免误裁黑边与彩色艺术边框
const WHITE_MIN_LUMA = 205;
const WHITE_MAX_CHROMA = 36;

const LINE_MATCH_RATIO = 0.92;
const LINE_CHANNEL_FUZZ = 24;
const LINE_LUMA_FUZZ = 22;
const CROSS_SIDE_COLOR_DIFF = 32;

// 内边界阶跃校验参数（抑制纯白极简封面与渐变雪景误判）
const STEP_CHANNEL_DIFF = 32;
const STEP_LUMA_DIFF = 28;
const MIN_STEP_SPAN_FRAME = 0.45;
const MIN_STEP_SPAN_PAIR = 0.65;

const MAX_CROP_SCALE = 1.45;
const BLEED_MARGIN = 0.015;
const MIN_CONTENT_AXIS = 0.65;
const MIN_CONTENT_AREA = 0.46;

export function createDefaultCropResult(defaultScale: number): CoverCropResult {
  return {
    hasWhiteBorder: false,
    scale: defaultScale,
    offsetXPercent: 0,
    offsetYPercent: 0,
  };
}

function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function maxRgbDiff(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  return Math.max(Math.abs(r1 - r2), Math.abs(g1 - g2), Math.abs(b1 - b2));
}

/**
 * 基于 1:1 方形 RGBA 像素矩阵检测白边并计算居中裁切参数（纯计算函数，无 DOM 依赖）。
 */
export function analyzeRgbaBorder(
  data: Uint8ClampedArray,
  size: number = EDGE_ANALYSIS_SIZE,
  defaultScale: number = 1.0
): CoverCropResult {
  if (size < 16 || data.length < size * size * 4) {
    return createDefaultCropResult(defaultScale);
  }

  const maxScanDepth = Math.floor(size * MAX_SCAN_RATIO);
  const margin = Math.min(EDGE_MARGIN, Math.floor(size * 0.08));
  const spanStart = margin;
  const spanEnd = size - 1 - margin;
  const spanLen = Math.max(1, spanEnd - spanStart + 1);

  const getCoord = (
    side: "top" | "bottom" | "left" | "right",
    depth: number,
    pos: number
  ): [number, number] => {
    switch (side) {
      case "top":
        return [pos, depth];
      case "bottom":
        return [pos, size - 1 - depth];
      case "left":
        return [depth, pos];
      case "right":
        return [size - 1 - depth, pos];
    }
  };

  const scanSide = (side: "top" | "bottom" | "left" | "right"): SideMeasurement => {
    const empty: SideMeasurement = {
      side,
      depth: 0,
      overshot: false,
      refR: 0,
      refG: 0,
      refB: 0,
      edgeSpan: 0,
    };

    // 1. 在 d=1 提取稳健基线色（避开 d=0 外沿 1px 抗锯齿或扫描线噪点）
    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    for (let pos = spanStart; pos <= spanEnd; pos++) {
      const [px, py] = getCoord(side, 1, pos);
      const idx = (py * size + px) * 4;
      if (data[idx + 3] >= 128) {
        rs.push(data[idx]);
        gs.push(data[idx + 1]);
        bs.push(data[idx + 2]);
      }
    }

    if (rs.length < spanLen * 0.8) {
      return empty;
    }

    const refR = medianOf(rs);
    const refG = medianOf(gs);
    const refB = medianOf(bs);
    const refLuma = 0.299 * refR + 0.587 * refG + 0.114 * refB;
    const refChroma = Math.max(refR, refG, refB) - Math.min(refR, refG, refB);

    if (refLuma < WHITE_MIN_LUMA || refChroma > WHITE_MAX_CHROMA) {
      return empty;
    }

    const isLineUniform = (depth: number): boolean => {
      let matched = 0;
      for (let pos = spanStart; pos <= spanEnd; pos++) {
        const [px, py] = getCoord(side, depth, pos);
        const idx = (py * size + px) * 4;
        const a = data[idx + 3];
        if (a < 128) continue;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        if (
          maxRgbDiff(r, g, b, refR, refG, refB) <= LINE_CHANNEL_FUZZ &&
          Math.abs(luma - refLuma) <= LINE_LUMA_FUZZ
        ) {
          matched++;
        }
      }
      return matched / spanLen >= LINE_MATCH_RATIO;
    };

    // 2. 逐行/逐列向内推进，容忍 d=0 单像素外沿瑕疵
    const d0Ok = isLineUniform(0);
    const d1Ok = isLineUniform(1);
    const d2Ok = isLineUniform(2);
    if (!d1Ok || (!d0Ok && !d2Ok)) {
      return empty;
    }

    let depth = 0;
    let overshot = true;
    const startDepth = d0Ok ? 1 : 2;
    for (let d = startDepth; d <= maxScanDepth; d++) {
      if (!isLineUniform(d)) {
        depth = d;
        overshot = false;
        break;
      }
    }

    if (overshot) {
      return {
        side,
        depth: maxScanDepth + 1,
        overshot: true,
        refR,
        refG,
        refB,
        edgeSpan: 0,
      };
    }

    if (depth < MIN_BORDER_DEPTH_PX) {
      return empty;
    }

    // 3. 计算停靠内边界 [depth, depth+1] 处相对基线色的阶跃跨度
    let stepHits = 0;
    const dNext = Math.min(size - 1, depth + 1);
    for (let pos = spanStart; pos <= spanEnd; pos++) {
      const [px1, py1] = getCoord(side, depth, pos);
      const [px2, py2] = getCoord(side, dNext, pos);
      const idx1 = (py1 * size + px1) * 4;
      const idx2 = (py2 * size + px2) * 4;

      const hit1 =
        data[idx1 + 3] >= 128 &&
        (maxRgbDiff(data[idx1], data[idx1 + 1], data[idx1 + 2], refR, refG, refB) >=
          STEP_CHANNEL_DIFF ||
          Math.abs(
            0.299 * data[idx1] + 0.587 * data[idx1 + 1] + 0.114 * data[idx1 + 2] - refLuma
          ) >= STEP_LUMA_DIFF);
      const hit2 =
        data[idx2 + 3] >= 128 &&
        (maxRgbDiff(data[idx2], data[idx2 + 1], data[idx2 + 2], refR, refG, refB) >=
          STEP_CHANNEL_DIFF ||
          Math.abs(
            0.299 * data[idx2] + 0.587 * data[idx2 + 1] + 0.114 * data[idx2 + 2] - refLuma
          ) >= STEP_LUMA_DIFF);

      if (hit1 || hit2) {
        stepHits++;
      }
    }

    return {
      side,
      depth,
      overshot: false,
      refR,
      refG,
      refB,
      edgeSpan: stepHits / spanLen,
    };
  };

  const sides: Record<"top" | "bottom" | "left" | "right", SideMeasurement> = {
    top: scanSide("top"),
    bottom: scanSide("bottom"),
    left: scanSide("left"),
    right: scanSide("right"),
  };

  const allList = [sides.top, sides.bottom, sides.left, sides.right];
  let validFrames = allList.filter(
    (s) => !s.overshot && s.depth >= MIN_BORDER_DEPTH_PX && s.edgeSpan >= MIN_STEP_SPAN_FRAME
  );

  // 跨边色差一致性过滤：剔除与主体白边基线色差过大的离群边
  if (validFrames.length >= 2) {
    const avgR = validFrames.reduce((acc, s) => acc + s.refR, 0) / validFrames.length;
    const avgG = validFrames.reduce((acc, s) => acc + s.refG, 0) / validFrames.length;
    const avgB = validFrames.reduce((acc, s) => acc + s.refB, 0) / validFrames.length;
    validFrames = validFrames.filter(
      (s) => maxRgbDiff(s.refR, s.refG, s.refB, avgR, avgG, avgB) <= CROSS_SIDE_COLOR_DIFF
    );
  }

  let topPx = 0;
  let bottomPx = 0;
  let leftPx = 0;
  let rightPx = 0;

  if (validFrames.length >= 3) {
    // 若恰好 3 边有效且第 4 边一路纯白过冲（如白框内顶部恰为纯白天空），用其余 3 边中位数补齐对称裁切
    const resolved = new Map<"top" | "bottom" | "left" | "right", number>();
    for (const s of validFrames) {
      resolved.set(s.side, s.depth);
    }

    if (validFrames.length === 4) {
      for (const s of validFrames) {
        const others = validFrames.filter((o) => o.side !== s.side).map((o) => o.depth);
        const otherMedian = medianOf(others);
        if (s.depth > otherMedian * 2.5 && s.depth > 10 && s.edgeSpan < 0.75) {
          resolved.set(s.side, otherMedian);
        }
      }
    } else if (validFrames.length === 3) {
      const missing = allList.find((s) => !resolved.has(s.side));
      if (missing && missing.overshot) {
        const avgR = validFrames.reduce((acc, s) => acc + s.refR, 0) / validFrames.length;
        const avgG = validFrames.reduce((acc, s) => acc + s.refG, 0) / validFrames.length;
        const avgB = validFrames.reduce((acc, s) => acc + s.refB, 0) / validFrames.length;
        if (maxRgbDiff(missing.refR, missing.refG, missing.refB, avgR, avgG, avgB) <= CROSS_SIDE_COLOR_DIFF) {
          resolved.set(missing.side, medianOf(validFrames.map((s) => s.depth)));
        }
      }
    }

    topPx = resolved.get("top") ?? 0;
    bottomPx = resolved.get("bottom") ?? 0;
    leftPx = resolved.get("left") ?? 0;
    rightPx = resolved.get("right") ?? 0;
  } else {
    // 2 边对称白条检测（仅上下或仅左右），需满足严格对边色彩一致与高平直阶跃
    const isTopBottomPair =
      !sides.top.overshot &&
      !sides.bottom.overshot &&
      sides.top.depth >= MIN_BORDER_DEPTH_PX &&
      sides.bottom.depth >= MIN_BORDER_DEPTH_PX &&
      sides.top.edgeSpan >= MIN_STEP_SPAN_PAIR &&
      sides.bottom.edgeSpan >= MIN_STEP_SPAN_PAIR &&
      maxRgbDiff(
        sides.top.refR,
        sides.top.refG,
        sides.top.refB,
        sides.bottom.refR,
        sides.bottom.refG,
        sides.bottom.refB
      ) <= 28 &&
      sides.left.depth === 0 &&
      sides.right.depth === 0;

    const isLeftRightPair =
      !sides.left.overshot &&
      !sides.right.overshot &&
      sides.left.depth >= MIN_BORDER_DEPTH_PX &&
      sides.right.depth >= MIN_BORDER_DEPTH_PX &&
      sides.left.edgeSpan >= MIN_STEP_SPAN_PAIR &&
      sides.right.edgeSpan >= MIN_STEP_SPAN_PAIR &&
      maxRgbDiff(
        sides.left.refR,
        sides.left.refG,
        sides.left.refB,
        sides.right.refR,
        sides.right.refG,
        sides.right.refB
      ) <= 28 &&
      sides.top.depth === 0 &&
      sides.bottom.depth === 0;

    if (isTopBottomPair) {
      topPx = sides.top.depth;
      bottomPx = sides.bottom.depth;
    } else if (isLeftRightPair) {
      leftPx = sides.left.depth;
      rightPx = sides.right.depth;
    } else {
      return createDefaultCropResult(defaultScale);
    }
  }

  const t = topPx / size;
  const b = bottomPx / size;
  const l = leftPx / size;
  const r = rightPx / size;

  const contentW = 1 - l - r;
  const contentH = 1 - t - b;
  if (
    contentW < MIN_CONTENT_AXIS ||
    contentH < MIN_CONTENT_AXIS ||
    contentW * contentH < MIN_CONTENT_AREA
  ) {
    return createDefaultCropResult(defaultScale);
  }

  const rawScale = Math.max(1 / contentW, 1 / contentH);
  const scale = Number(Math.min(MAX_CROP_SCALE, Math.max(defaultScale, rawScale + BLEED_MARGIN)).toFixed(3));
  const offsetXPercent = Number((scale * ((r - l) / 2) * 100).toFixed(2));
  const offsetYPercent = Number((scale * ((b - t) / 2) * 100).toFixed(2));

  return {
    hasWhiteBorder: true,
    scale,
    offsetXPercent,
    offsetYPercent,
  };
}
