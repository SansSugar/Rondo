/**
 * 全曲语速回归、歌词结构（`LyricStructure`）构建与前奏/间奏/尾奏二分检索。
 */

import type { LyricLine, Track } from "../../types/library";
import {
  isInstrumentalMarkerLine,
  isLooseCreditLine,
  isMetadataLine,
  isTrackHeaderDashLine,
  normalizeTrackToken,
} from "./creditsAndRoles";

export type LyricLineRole = "singing" | "marker" | "empty" | "metadata";
export type InterludePlacement = "above" | "below" | "in-place" | "";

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

function computeLyricUnits(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const cjkMatches = trimmed.match(/[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/g);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkText = trimmed.replace(/[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/g, " ");
  const latinMatches = nonCjkText.match(/[A-Za-z0-9']+/g);
  const latinWords = latinMatches ? latinMatches.length : 0;
  // 为拖音拉长符号与多段拟声连接给予额外权重，减少慢歌尾音被低估的概率
  const sustainMatches = trimmed.match(/(?:~+|～+|ー+|-+(?=[A-Za-z]))/g);
  const sustainBonus = sustainMatches ? sustainMatches.length * 1.4 : 0;
  return Math.max(1, cjkCount + latinWords * 1.2 + sustainBonus);
}

// 钳制在合理区间内，防止短叹词漏检间奏或超长句提前触发胶囊
export function estimateVocalDurationMs(
  line: LyricLine,
  msPerUnit: number = 300
): number {
  const text = (line.text || "").trim();
  if (!text) return 2200;
  const units = computeLyricUnits(text);
  const baseLeadMs = msPerUnit > 380 ? 1500 : 1250;
  const rawEst = baseLeadMs + units * msPerUnit;
  return Math.min(11500, Math.max(1800, Math.round(rawEst)));
}

function resolveLineVocalEnd(
  line: LyricLine,
  msPerUnit: number
): { endMs: number; isEstimated: boolean } {
  // 增强 LRC 最后一个逐字标签通常指向末字起始点，补 350ms 尾音余量避免早退
  if (
    typeof line.end_time_ms === "number" &&
    Number.isFinite(line.end_time_ms) &&
    line.end_time_ms > line.time_ms
  ) {
    return {
      endMs: Math.max(line.end_time_ms + 350, line.time_ms + 900),
      isEstimated: false,
    };
  }
  return {
    endMs: line.time_ms + estimateVocalDurationMs(line, msPerUnit),
    isEstimated: true,
  };
}

function pickQuantile(sortedAsc: number[], q: number): number {
  if (sortedAsc.length === 0) return 0;
  const pos = (sortedAsc.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.min(sortedAsc.length - 1, Math.ceil(pos));
  if (lo === hi) return sortedAsc[lo];
  const frac = pos - lo;
  return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * frac;
}

export function analyzeLyricStructure(
  lyrics: LyricLine[],
  currentTrack: Track | null,
  durationMs: number,
  modelRolesOverride?: LyricLineRole[] | null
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
      spans: [],
    };
  }

  let roles: LyricLineRole[];
  if (modelRolesOverride && modelRolesOverride.length === n) {
    // 命中前端小模型结果时直接使用，仅强制保证实际空文本行归为 empty
    roles = new Array(n);
    for (let i = 0; i < n; i++) {
      roles[i] = (lyrics[i].text || "").trim() ? modelRolesOverride[i] : "empty";
    }
  } else {
    roles = new Array(n);
    for (let i = 0; i < n; i++) {
      const text = (lyrics[i].text || "").trim();
      if (!text) {
        roles[i] = "empty";
      } else if (isInstrumentalMarkerLine(text)) {
        roles[i] = "marker";
      } else if (isMetadataLine(text, false)) {
        roles[i] = "metadata";
      } else {
        roles[i] = "singing";
      }
    }

    // 仅在连续前导块内放宽演职员与歌名识别，遇首句真正唱词即停，防止误伤正文
    const trackTitle = normalizeTrackToken(currentTrack?.title || "");
    const trackArtist = normalizeTrackToken(currentTrack?.artist || "");
    for (let i = 0; i < n; i++) {
      if (roles[i] !== "singing") continue;
      const line = lyrics[i];
      const text = (line.text || "").trim();
      const lowerText = normalizeTrackToken(text);

      let isHeaderTrackInfo = false;
      if (i < 8 && line.time_ms <= 25000) {
        if (isLooseCreditLine(text)) {
          isHeaderTrackInfo = true;
        } else if (
          trackTitle &&
          trackArtist &&
          lowerText.includes(trackTitle) &&
          lowerText.includes(trackArtist)
        ) {
          isHeaderTrackInfo = true;
        } else if (i < 3 && line.time_ms <= 10000) {
          if ((trackTitle && lowerText === trackTitle) || (trackArtist && lowerText === trackArtist)) {
            isHeaderTrackInfo = true;
          }
        }
        if (
          !isHeaderTrackInfo &&
          isTrackHeaderDashLine(text, i, lyrics, trackTitle, trackArtist)
        ) {
          isHeaderTrackInfo = true;
        }
      }

      if (isHeaderTrackInfo) {
        roles[i] = "metadata";
      } else {
        break;
      }
    }

    // 从末尾连续向前清理无冒号鸣谢/制作人行，避免尾奏被尾注文本截断
    let tailChecked = 0;
    for (let i = n - 1; i >= 0 && tailChecked < 6; i--) {
      if (roles[i] === "empty" || roles[i] === "marker" || roles[i] === "metadata") {
        continue;
      }
      tailChecked++;
      if (isLooseCreditLine(lyrics[i].text || "")) {
        roles[i] = "metadata";
      } else {
        break;
      }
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

  // 用整曲常规相邻句间距的中位数回归专属语速，避免慢歌提前弹胶囊、快歌漏检间奏
  const paceSamples: number[] = [];
  const normalGaps: number[] = [];
  for (let k = 0; k < singingIndices.length - 1; k++) {
    const a = singingIndices[k];
    const b = singingIndices[k + 1];
    const gap = lyrics[b].time_ms - lyrics[a].time_ms;
    if (gap >= 800 && gap <= 12000) {
      normalGaps.push(gap);
      const units = computeLyricUnits(lyrics[a].text || "");
      if (units >= 2) {
        paceSamples.push(gap / units);
      }
    }
  }

  let trackMsPerUnit = 300;
  if (paceSamples.length >= 4) {
    paceSamples.sort((x, y) => x - y);
    const medianPace = Math.min(720, Math.max(160, pickQuantile(paceSamples, 0.5)));
    trackMsPerUnit = Math.round(medianPace * 0.72 + 300 * 0.28);
  }

  let minGapInstrumentalMs = 9000;
  if (normalGaps.length >= 4) {
    normalGaps.sort((x, y) => x - y);
    const gapP75 = pickQuantile(normalGaps, 0.75);
    minGapInstrumentalMs = Math.min(10500, Math.max(7200, Math.round(gapP75 * 1.65)));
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

  // 提前 450ms 退出给首句歌词留出视觉入场缓冲
  if (firstSingingIdx >= 0) {
    const introEnd = lyrics[firstSingingIdx].time_ms;
    if (introEnd >= 3000 && introEnd > 450) {
      spans.push({
        kind: "intro",
        startMs: 0,
        endMs: introEnd,
        hideBeforeEndMs: introEnd - 450,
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
    let firstEmptyIdx = -1;
    for (let j = a + 1; j < b; j++) {
      if (roles[j] === "marker" && markerIdx === -1) {
        markerIdx = j;
      } else if (roles[j] === "empty" && firstEmptyIdx === -1 && markerIdx === -1) {
        firstEmptyIdx = j;
      }
    }

    if (markerIdx !== -1 && tB - lyrics[markerIdx].time_ms >= 4000) {
      const markerStart = lyrics[markerIdx].time_ms;
      spans.push({
        kind: "marker-line",
        startMs: markerStart,
        endMs: tB,
        hideBeforeEndMs: tB - 450,
        anchorLineIndex: markerIdx,
        placement: "in-place",
      });
      continue;
    }

    const resolvedEnd = resolveLineVocalEnd(lyrics[a], trackMsPerUnit);
    const estVocalDur = resolvedEnd.endMs - tA;
    let vocalEndMs = resolvedEnd.endMs;
    let isEstimated = resolvedEnd.isEstimated;

    if (firstEmptyIdx !== -1) {
      const emptyMs = lyrics[firstEmptyIdx].time_ms;
      const maxReasonableEnd = tA + Math.max(12000, Math.round(estVocalDur * 1.8));
      const isValidTrailingEmpty =
        emptyMs >= tA + 1000 && emptyMs <= maxReasonableEnd && tB - emptyMs >= 3000;
      if (isValidTrailingEmpty) {
        vocalEndMs = emptyMs;
        isEstimated = false;
      }
    }

    const instrumentalMs = tB - vocalEndMs;
    const requiredGapMs = isEstimated ? minGapInstrumentalMs : Math.min(minGapInstrumentalMs, 6500);

    if (instrumentalMs >= requiredGapMs && vocalEndMs < tB - 450) {
      spans.push({
        kind: "gap",
        startMs: vocalEndMs,
        endMs: tB,
        hideBeforeEndMs: tB - 450,
        anchorLineIndex: a,
        placement: "below",
      });
    }
  }

  if (lastSingingIdx >= 0 && durationMs > 0) {
    const tLast = lyrics[lastSingingIdx].time_ms;
    let markerIdx = -1;
    let firstEmptyIdx = -1;
    for (let j = lastSingingIdx + 1; j < n; j++) {
      if (roles[j] === "marker" && markerIdx === -1) {
        markerIdx = j;
      } else if (roles[j] === "empty" && firstEmptyIdx === -1 && markerIdx === -1) {
        firstEmptyIdx = j;
      }
    }

    if (markerIdx !== -1 && durationMs - lyrics[markerIdx].time_ms >= 4000) {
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
      const resolvedEnd = resolveLineVocalEnd(lyrics[lastSingingIdx], trackMsPerUnit);
      const estVocalDur = resolvedEnd.endMs - tLast;
      let outroStart = resolvedEnd.endMs;

      if (firstEmptyIdx !== -1) {
        const emptyMs = lyrics[firstEmptyIdx].time_ms;
        const maxReasonableEnd = tLast + Math.max(12000, Math.round(estVocalDur * 1.8));
        if (emptyMs >= tLast + 1000 && emptyMs <= maxReasonableEnd && durationMs - emptyMs >= 2000) {
          outroStart = emptyMs;
        }
      }

      if (
        durationMs - outroStart >= 5000 &&
        durationMs - tLast >= 7500 &&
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

export function resolveInterludeState(
  lyrics: LyricLine[],
  positionMs: number,
  durationMs: number,
  _curIdx: number,
  currentTrack: Track | null,
  _firstSingIdxOverride?: number,
  structureOverride?: LyricStructure
): InterludeStateInfo {
  if (!lyrics || lyrics.length === 0) {
    return EMPTY_INTERLUDE_STATE;
  }
  const structure =
    structureOverride ?? analyzeLyricStructure(lyrics, currentTrack, durationMs);
  return resolveInterludeStateFromStructure(structure, positionMs);
}
