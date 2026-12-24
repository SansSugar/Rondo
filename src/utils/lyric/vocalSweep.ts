/**
 * Level 2.5 句内逐字拟真扫掠进度重映射引擎（纯计算、零 UI 依赖）。
 *
 * 结合两层信息把单句 `[startMs, endMs]` 映射为严格单调的 `[0, 1]` 进度查找表：
 * 1. 40ms 声学双通道（`p_vocal` 气口门控 + 抗颤音 SuperFlux `p_flux` 音节切换速率）累积积分：
 *    自动实现换气悬停、元音拖长音放慢、密集快唱加速；
 * 2. 文本分句-声学气口单调锚点锁死：当歌词含明确分句分隔符（CJK 空格/标点、拉丁标点）
 *    且句内存在清晰气口（>=160ms）时，将分句界精准锚定至对应声学气口，彻底消除分句越界或滞后。
 */

import { estimateLyricTimingWeight } from "../lyricWrap";
import type { VocalCurveData } from "./interlude";

export interface LineSweepMap {
  startMs: number;
  endMs: number;
  frameMs: number;
  sampleStartMs: number;
  /** 长度 `numFrames + 1`，对应 `sampleStartMs + k * frameMs` 处的归一化单调进度 `[0, 1]` */
  progress: Float32Array;
}

interface AcousticGap {
  startF: number;
  endF: number;
  midF: number;
  durMs: number;
}

const CJK_CHAR_RE = /[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/;
const CJK_CLAUSE_SPLIT_RE = /[\s\u3000，,、；;。．.！!？?]+/;
const LATIN_CLAUSE_SPLIT_RE = /(?:[,;?!—–]|(?:\s{2,}))+/;

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function sampleProgressAtMs(
  progress: Float32Array,
  sampleStartMs: number,
  frameMs: number,
  posMs: number
): number {
  const lastIdx = progress.length - 1;
  if (lastIdx <= 0) return 0;
  const f = (posMs - sampleStartMs) / frameMs;
  if (f <= 0) return progress[0];
  if (f >= lastIdx) return progress[lastIdx];
  const idx = Math.floor(f);
  const frac = f - idx;
  return progress[idx] + (progress[idx + 1] - progress[idx]) * frac;
}

function extractClauseSplitRatios(text: string): number[] {
  const trimmed = (text || "").trim();
  if (!trimmed) return [];
  const splitter = CJK_CHAR_RE.test(trimmed) ? CJK_CLAUSE_SPLIT_RE : LATIN_CLAUSE_SPLIT_RE;
  const parts = trimmed
    .split(splitter)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length < 2 || parts.length > 4) {
    return [];
  }

  const weights = parts.map((p) => estimateLyricTimingWeight(p));
  const total = weights.reduce((a, b) => a + b, 0);
  if (total <= 0) return [];

  const ratios: number[] = [];
  let acc = 0;
  for (let i = 0; i < weights.length - 1; i++) {
    acc += weights[i];
    const r = acc / total;
    if (r > 0.08 && r < 0.92) {
      ratios.push(r);
    }
  }
  return ratios;
}

function detectInternalGaps(
  probsU8: Uint8Array | number[],
  sIdx: number,
  len: number,
  frameMs: number
): AcousticGap[] {
  const margin = Math.max(2, Math.floor(len * 0.1));
  if (len <= margin * 2 + 4) return [];

  const silThreshU8 = 97; // p_vocal < 0.38
  const rawGaps: Array<{ startF: number; endF: number }> = [];
  let curStart = -1;

  for (let k = margin; k < len - margin; k++) {
    if (probsU8[sIdx + k] < silThreshU8) {
      if (curStart === -1) curStart = k;
    } else if (curStart !== -1) {
      rawGaps.push({ startF: curStart, endF: k });
      curStart = -1;
    }
  }
  if (curStart !== -1) {
    rawGaps.push({ startF: curStart, endF: len - margin });
  }
  if (rawGaps.length === 0) return [];

  // 合并间隔 <= 80ms 的相邻静音碎片
  const maxBridgeFrames = Math.max(1, Math.round(80 / frameMs));
  const merged: Array<{ startF: number; endF: number }> = [];
  for (const g of rawGaps) {
    if (merged.length > 0 && g.startF - merged[merged.length - 1].endF <= maxBridgeFrames) {
      merged[merged.length - 1].endF = g.endF;
    } else {
      merged.push({ ...g });
    }
  }

  const minGapFrames = Math.max(3, Math.round(160 / frameMs));
  const out: AcousticGap[] = [];
  for (const g of merged) {
    const frames = g.endF - g.startF;
    if (frames >= minGapFrames) {
      out.push({
        startF: g.startF,
        endF: g.endF,
        midF: Math.round((g.startF + g.endF) * 0.5),
        durMs: frames * frameMs,
      });
    }
  }
  return out;
}

function remapSegmentWithRawShape(
  rawCdf: Float32Array,
  out: Float32Array,
  f0: number,
  f1: number,
  y0: number,
  y1: number
): void {
  if (f1 <= f0) return;
  const r0 = rawCdf[f0];
  const r1 = rawCdf[f1];
  const rSpan = r1 - r0;
  const ySpan = Math.max(0, y1 - y0);

  for (let k = f0; k <= f1; k++) {
    const localT =
      rSpan > 1e-5 ? (rawCdf[k] - r0) / rSpan : (k - f0) / Math.max(1, f1 - f0);
    out[k] = y0 + localT * ySpan;
  }
}

/**
 * 为单句歌词构建 40ms 粒度的单调扫掠进度查找表；曲线未就绪、无 `fluxU8` 或句长过短时返回 `null`。
 */
export function buildLineSweepMap(
  text: string,
  startMs: number,
  endMs: number,
  curve: VocalCurveData | null | undefined
): LineSweepMap | null {
  if (!curve || !curve.fluxU8 || curve.frameMs <= 0 || endMs - startMs < 400) {
    return null;
  }
  const probs = curve.probsU8;
  const flux = curve.fluxU8;
  const total = Math.min(probs.length, flux.length);
  if (total === 0) return null;

  const frameMs = curve.frameMs;
  const sIdx = Math.max(0, Math.floor(startMs / frameMs));
  const eIdx = Math.min(total, Math.ceil(endMs / frameMs));
  const len = eIdx - sIdx;
  if (len < 4) return null;

  // 1. 计算逐帧软门控瞬时演唱速率
  const rawRates = new Float32Array(len);
  let gateSum = 0;
  for (let k = 0; k < len; k++) {
    const p = probs[sIdx + k] / 255;
    const f = flux[sIdx + k] / 255;
    const g = smoothstep(0.25, 0.58, p);
    gateSum += g;
    const fluxBoost = Math.pow(f, 1.15);
    rawRates[k] = g * (0.14 + 0.86 * fluxBoost) + (1 - g) * 0.008;
  }

  // 整句几乎没有检测到人声（如错配或纯乐段）时优雅退回线性扫掠
  if (gateSum / len < 0.06) {
    return null;
  }

  // 轻度 3-tap 三角平滑消除 40ms 阶跃感，同时保持气口与长音边界清晰
  const rates = new Float32Array(len);
  for (let k = 0; k < len; k++) {
    const prev = k > 0 ? rawRates[k - 1] : rawRates[k];
    const next = k + 1 < len ? rawRates[k + 1] : rawRates[k];
    rates[k] = 0.2 * prev + 0.6 * rawRates[k] + 0.2 * next;
  }

  const rawCdf = new Float32Array(len + 1);
  let acc = 0;
  for (let k = 0; k < len; k++) {
    acc += rates[k];
    rawCdf[k + 1] = acc;
  }
  if (acc <= 1e-6) return null;
  for (let k = 1; k <= len; k++) {
    rawCdf[k] /= acc;
  }
  rawCdf[len] = 1;

  // 2. Level 2.5：若歌词含明确分句且声学存在清晰气口，将分句断点锁死到对应气口
  const progress = new Float32Array(rawCdf);
  const splitRatios = extractClauseSplitRatios(text);
  if (splitRatios.length > 0) {
    const gaps = detectInternalGaps(probs, sIdx, len, frameMs);
    if (gaps.length > 0) {
      const matched: Array<{ gap: AcousticGap; ratio: number }> = [];
      let minGapIdx = 0;

      for (const targetRatio of splitRatios) {
        let bestIdx = -1;
        let bestScore = Infinity;
        for (let gi = minGapIdx; gi < gaps.length; gi++) {
          const g = gaps[gi];
          const acousticRatio = rawCdf[g.midF];
          const diff = Math.abs(acousticRatio - targetRatio);
          if (diff > 0.28) continue;
          const durBonus = Math.min(0.08, g.durMs / 6000);
          const score = diff - durBonus;
          if (score < bestScore) {
            bestScore = score;
            bestIdx = gi;
          }
        }
        if (bestIdx !== -1) {
          matched.push({ gap: gaps[bestIdx], ratio: targetRatio });
          minGapIdx = bestIdx + 1;
        }
      }

      if (matched.length > 0) {
        let curF = 0;
        let curY = 0;
        for (const { gap, ratio } of matched) {
          if (gap.startF - curF >= 2 && ratio > curY + 0.02) {
            const gapY0 = Math.max(curY + 0.01, ratio - 0.004);
            const gapY1 = Math.min(0.99, ratio + 0.004);
            remapSegmentWithRawShape(rawCdf, progress, curF, gap.startF, curY, gapY0);
            remapSegmentWithRawShape(rawCdf, progress, gap.startF, gap.endF, gapY0, gapY1);
            curF = gap.endF;
            curY = gapY1;
          }
        }
        if (curF < len) {
          remapSegmentWithRawShape(rawCdf, progress, curF, len, curY, 1);
        }
      }
    }
  }

  // 3. 按精确的 [startMs, endMs] 端点重归一化，保证起唱 0.0、收尾 1.0 且全程严格单调
  const sampleStartMs = sIdx * frameMs;
  const pStart = sampleProgressAtMs(progress, sampleStartMs, frameMs, startMs);
  const pEnd = sampleProgressAtMs(progress, sampleStartMs, frameMs, endMs);
  const span = pEnd - pStart;
  if (span > 1e-4) {
    let prev = 0;
    for (let k = 0; k <= len; k++) {
      const norm = Math.max(0, Math.min(1, (progress[k] - pStart) / span));
      const mono = norm < prev ? prev : norm;
      progress[k] = mono;
      prev = mono;
    }
  }

  return {
    startMs,
    endMs,
    frameMs,
    sampleStartMs,
    progress,
  };
}

/** O(1) 零分配查询任意毫秒时刻的逐字扫掠进度 `[0, 1]`；无 `map` 时回退线性插值。 */
export function evaluateLineSweep(
  map: LineSweepMap | null | undefined,
  posMs: number,
  startMs: number,
  endMs: number
): number {
  if (posMs <= startMs) return 0;
  if (posMs >= endMs) return 1;
  if (!map) {
    return Math.max(0, Math.min(1, (posMs - startMs) / Math.max(150, endMs - startMs)));
  }
  return Math.max(0, Math.min(1, sampleProgressAtMs(map.progress, map.sampleStartMs, map.frameMs, posMs)));
}

/** 二分反查指定进度占比 `targetRatio ∈ (0, 1)` 对应的真实毫秒时刻（供任务栏两段接力精准分拍）。 */
export function findSweepTimeForRatio(
  map: LineSweepMap | null | undefined,
  targetRatio: number,
  startMs: number,
  endMs: number
): number {
  const clamped = Math.max(0.05, Math.min(0.95, targetRatio));
  const safeSpan = Math.max(150, endMs - startMs);
  if (!map || map.progress.length < 2) {
    return Math.round(startMs + safeSpan * clamped);
  }
  const prog = map.progress;
  let lo = 0;
  let hi = prog.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (prog[mid] < clamped) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  let ms: number;
  if (lo === 0) {
    ms = map.sampleStartMs;
  } else {
    const p0 = prog[lo - 1];
    const p1 = prog[lo];
    const frac = p1 > p0 + 1e-6 ? (clamped - p0) / (p1 - p0) : 0;
    ms = map.sampleStartMs + (lo - 1 + frac) * map.frameMs;
  }
  return Math.round(Math.max(startMs + 60, Math.min(endMs - 60, ms)));
}
