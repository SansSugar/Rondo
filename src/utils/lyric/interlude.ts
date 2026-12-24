/**
 * 歌词结构（`LyricStructure`）构建、基于本地人声模型的句尾判定与前奏/间奏/尾奏二分检索。
 */

import type { LyricLine } from "../../types/library";

export type LyricLineRole = "singing" | "marker" | "empty" | "metadata";
export type InterludePlacement = "above" | "below" | "in-place" | "";

export interface VocalCurveData {
  frameMs: number;
  probsU8: Uint8Array | number[];
  /** 40ms 抗颤音 SuperFlux 音节切换强度（`0..=255`），供 Level 2.5 句内逐字扫掠重映射 */
  fluxU8?: Uint8Array | number[];
}

export interface InterludeSpan {
  kind: "intro" | "marker-line" | "gap" | "outro";
  startMs: number;
  endMs: number;
  hideBeforeEndMs: number;
  anchorLineIndex: number;
  placement: "above" | "below" | "in-place";
}

export interface LyricStructure {
  roles: LyricLineRole[];
  singingIndices: number[];
  firstSingingIdx: number;
  lastSingingIdx: number;
  prevSingingIdxByLine: number[];
  nextSingingIdxByLine: number[];
  /** 每句由本地人声模型实测收尾点（未就绪或非唱词行值为 -1，前端回退至下句起始点） */
  vocalEndMsByLine: number[];
  /** 当前曲目的 40ms 双通道人声曲线引用（未就绪为 null），供主舞台与双栖歌词共享 */
  vocalCurve: VocalCurveData | null;
  spans: InterludeSpan[];
}

export interface InterludeStateInfo {
  isInterlude: boolean;
  progress: number;
  remainSec: number;
  stage: number;
  mode: "intro" | "marker-line" | "gap" | "outro" | "";
  placement?: InterludePlacement;
  anchorLineIndex?: number;
  spanStartMs?: number;
  spanEndMs?: number;
}

const EMPTY_INTERLUDE_STATE: InterludeStateInfo = {
  isInterlude: false,
  progress: 0,
  remainSec: 0,
  stage: 0,
  mode: "",
  placement: "",
  anchorLineIndex: -1,
};

const MODEL_GAP_MIN_MS = 4800;
const MODEL_OUTRO_MIN_MS = 4500;
const MARKER_GAP_MIN_MS = 4000;
const INTRO_MIN_MS = 3000;
const HIDE_LEAD_MS = 450;

export function isJapaneseText(text: string): boolean {
  return /[\u3040-\u309F\u30A0-\u30FF]/.test(text);
}

export function findLyricIndexAt(lyrics: LyricLine[], positionMs: number): number {
  if (!lyrics || lyrics.length === 0 || positionMs < lyrics[0].time_ms) {
    return -1;
  }
  let lo = 0;
  let hi = lyrics.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lyrics[mid].time_ms <= positionMs) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/**
 * 从已知起唱点 `tA` 向后顺延，遇连续 `maxGapMs` 非人声停顿即截断得出本句真实收尾时间（毫秒）。
 * - `maxGapMs` 默认 `2000ms`：桥接句内 1~1.5s 的气口/戏剧停顿，避免歌词半途提前走完并误弹短间奏；
 * - `pickupGuardMs` 默认 `420ms`：忽略非尾句末尾“静音后提前抢拍”的下一句起音，避免桥接时串到下一句开头。
 */
export function resolveLineVocalEndMs(
  curve: VocalCurveData,
  tA: number,
  tB: number,
  isLastLine: boolean = false,
  threshold: number = 0.55,
  maxGapMs: number = 2000,
  pickupGuardMs: number = 420
): number | null {
  const frameMs = curve.frameMs;
  const probs = curve.probsU8;
  const total = probs.length;
  if (!frameMs || frameMs <= 0 || total === 0 || tB <= tA) {
    return null;
  }
  const threshU8 = Math.round(threshold * 255);
  const startIdx = Math.max(0, Math.floor(tA / frameMs));
  const endIdx = Math.min(total, Math.ceil(tB / frameMs));
  if (startIdx >= endIdx) {
    return null;
  }
  const maxGapFrames = Math.max(1, Math.round(maxGapMs / frameMs));
  const cutoffIdx = isLastLine
    ? endIdx
    : Math.max(startIdx, Math.floor((tB - pickupGuardMs) / frameMs));

  let seenVoice = false;
  let lastVoiceEnd = startIdx;
  let silenceRun = 0;

  for (let i = startIdx; i < endIdx; i++) {
    if (probs[i] >= threshU8) {
      if (seenVoice && silenceRun > 0 && i >= cutoffIdx) {
        break;
      }
      seenVoice = true;
      lastVoiceEnd = i + 1;
      silenceRun = 0;
    } else if (seenVoice) {
      silenceRun++;
      if (silenceRun >= maxGapFrames) {
        break;
      }
    }
  }

  if (!seenVoice) {
    return null;
  }
  let resolved = Math.min(tB, Math.max(tA + 600, Math.round(lastVoiceEnd * frameMs)));
  if (!isLastLine && silenceRun === 0 && lastVoiceEnd >= cutoffIdx) {
    resolved = tB;
  }
  return resolved;
}

/**
 * 仅由歌词元信息模型角色与音频人声活跃曲线驱动结构分析；模型尚未就绪期间不执行旧正则或字数估算兜底。
 */
export function analyzeLyricStructure(
  lyrics: LyricLine[],
  durationMs: number,
  modelRolesOverride?: LyricLineRole[] | null,
  vocalCurveOverride?: VocalCurveData | null
): LyricStructure {
  const n = lyrics ? lyrics.length : 0;
  if (n === 0) {
    return {
      roles: [],
      singingIndices: [],
      firstSingingIdx: -1,
      lastSingingIdx: -1,
      prevSingingIdxByLine: [],
      nextSingingIdxByLine: [],
      vocalEndMsByLine: [],
      vocalCurve: vocalCurveOverride ?? null,
      spans: [],
    };
  }

  const roles: LyricLineRole[] = new Array(n);
  const hasModelRoles = Boolean(modelRolesOverride && modelRolesOverride.length === n);
  for (let i = 0; i < n; i++) {
    if (!(lyrics[i].text || "").trim()) {
      roles[i] = "empty";
    } else if (hasModelRoles) {
      roles[i] = modelRolesOverride![i];
    } else {
      roles[i] = "singing";
    }
  }

  const singingIndices: number[] = [];
  for (let i = 0; i < n; i++) {
    if (roles[i] === "singing") {
      singingIndices.push(i);
    }
  }

  const firstSingingIdx = singingIndices.length > 0 ? singingIndices[0] : -1;
  const lastSingingIdx =
    singingIndices.length > 0 ? singingIndices[singingIndices.length - 1] : -1;

  const prevSingingIdxByLine: number[] = new Array(n).fill(-1);
  let lastSinging = -1;
  for (let i = 0; i < n; i++) {
    if (roles[i] === "singing") {
      lastSinging = i;
    }
    prevSingingIdxByLine[i] = lastSinging;
  }

  const nextSingingIdxByLine: number[] = new Array(n).fill(-1);
  let nextSinging = -1;
  for (let i = n - 1; i >= 0; i--) {
    nextSingingIdxByLine[i] = nextSinging;
    if (roles[i] === "singing") {
      nextSinging = i;
    }
  }

  const vocalEndMsByLine: number[] = new Array(n).fill(-1);
  if (vocalCurveOverride && vocalCurveOverride.probsU8.length > 0) {
    for (let k = 0; k < singingIndices.length; k++) {
      const idx = singingIndices[k];
      const tA = lyrics[idx].time_ms;
      const isLast = k + 1 >= singingIndices.length;
      const tB = !isLast
        ? lyrics[singingIndices[k + 1]].time_ms
        : durationMs > tA
        ? durationMs
        : tA + 5000;
      const detected = resolveLineVocalEndMs(vocalCurveOverride, tA, tB, isLast);
      if (detected !== null) {
        vocalEndMsByLine[idx] = detected;
      }
    }
  }

  const spans: InterludeSpan[] = [];

  if (singingIndices.length === 0 && durationMs >= 6000) {
    const firstMarkerIdx = roles.findIndex((r) => r === "marker");
    if (firstMarkerIdx >= 0) {
      const startMs = lyrics[firstMarkerIdx].time_ms;
      if (startMs < durationMs - 1000) {
        spans.push({
          kind: "marker-line",
          startMs,
          endMs: durationMs,
          hideBeforeEndMs: durationMs - 500,
          anchorLineIndex: firstMarkerIdx,
          placement: "in-place",
        });
      }
    }
  }

  // 前奏仅在元信息模型角色已就绪后启用，避免模型首帧完成前把前导演职员行当成首句唱词
  if (hasModelRoles && firstSingingIdx >= 0) {
    const introEnd = lyrics[firstSingingIdx].time_ms;
    if (introEnd >= INTRO_MIN_MS && introEnd > HIDE_LEAD_MS) {
      spans.push({
        kind: "intro",
        startMs: 0,
        endMs: introEnd,
        hideBeforeEndMs: introEnd - HIDE_LEAD_MS,
        anchorLineIndex: -1,
        placement: "above",
      });
    }
  }

  for (let k = 0; k < singingIndices.length - 1; k++) {
    const a = singingIndices[k];
    const b = singingIndices[k + 1];
    const tA = lyrics[a].time_ms;
    const tB = lyrics[b].time_ms;

    let markerIdx = -1;
    for (let j = a + 1; j < b; j++) {
      if (roles[j] === "marker") {
        markerIdx = j;
        break;
      }
    }

    if (markerIdx !== -1 && tB - lyrics[markerIdx].time_ms >= MARKER_GAP_MIN_MS) {
      spans.push({
        kind: "marker-line",
        startMs: lyrics[markerIdx].time_ms,
        endMs: tB,
        hideBeforeEndMs: tB - HIDE_LEAD_MS,
        anchorLineIndex: markerIdx,
        placement: "in-place",
      });
      continue;
    }

    const vocalEndMs = vocalEndMsByLine[a];
    if (vocalEndMs > tA && tB - vocalEndMs >= MODEL_GAP_MIN_MS && vocalEndMs < tB - HIDE_LEAD_MS) {
      spans.push({
        kind: "gap",
        startMs: vocalEndMs,
        endMs: tB,
        hideBeforeEndMs: tB - HIDE_LEAD_MS,
        anchorLineIndex: a,
        placement: "below",
      });
    }
  }

  if (lastSingingIdx >= 0 && durationMs > 0) {
    const tLast = lyrics[lastSingingIdx].time_ms;
    let markerIdx = -1;
    for (let j = lastSingingIdx + 1; j < n; j++) {
      if (roles[j] === "marker") {
        markerIdx = j;
        break;
      }
    }

    if (markerIdx !== -1 && durationMs - lyrics[markerIdx].time_ms >= MARKER_GAP_MIN_MS) {
      const outroStart = lyrics[markerIdx].time_ms;
      if (outroStart < durationMs - 500) {
        spans.push({
          kind: "outro",
          startMs: outroStart,
          endMs: durationMs,
          hideBeforeEndMs: durationMs - 500,
          anchorLineIndex: lastSingingIdx,
          placement: "below",
        });
      }
    } else {
      const outroStart = vocalEndMsByLine[lastSingingIdx];
      if (
        outroStart > tLast &&
        durationMs - outroStart >= MODEL_OUTRO_MIN_MS &&
        outroStart < durationMs - 500
      ) {
        spans.push({
          kind: "outro",
          startMs: outroStart,
          endMs: durationMs,
          hideBeforeEndMs: durationMs - 500,
          anchorLineIndex: lastSingingIdx,
          placement: "below",
        });
      }
    }
  }

  return {
    roles,
    singingIndices,
    firstSingingIdx,
    lastSingingIdx,
    prevSingingIdxByLine,
    nextSingingIdxByLine,
    vocalEndMsByLine,
    vocalCurve: vocalCurveOverride ?? null,
    spans,
  };
}

export function resolveInterludeStateFromStructure(
  structure: LyricStructure,
  positionMs: number
): InterludeStateInfo {
  const spans = structure.spans;
  if (!spans || spans.length === 0) {
    return EMPTY_INTERLUDE_STATE;
  }

  let lo = 0;
  let hi = spans.length - 1;
  let matched: InterludeSpan | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const span = spans[mid];
    if (positionMs < span.startMs) {
      hi = mid - 1;
    } else if (positionMs >= span.hideBeforeEndMs) {
      lo = mid + 1;
    } else {
      matched = span;
      break;
    }
  }

  if (!matched) {
    return EMPTY_INTERLUDE_STATE;
  }

  const totalSpan = Math.max(1, matched.endMs - matched.startMs);
  const progress = Math.min(Math.max((positionMs - matched.startMs) / totalSpan, 0), 1);
  const remainSec = Math.max(1, Math.ceil((matched.endMs - positionMs) / 1000));
  const stage = progress >= 0.85 ? 3 : progress >= 0.55 ? 2 : progress >= 0.25 ? 1 : 0;

  return {
    isInterlude: true,
    progress,
    remainSec,
    stage,
    mode: matched.kind,
    placement: matched.placement,
    anchorLineIndex: matched.anchorLineIndex,
    spanStartMs: matched.startMs,
    spanEndMs: matched.endMs,
  };
}
