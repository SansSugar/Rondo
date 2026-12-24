/**
 * 桌面/任务栏双栖歌词激活行解析与任务栏两段折行接力调度。
 * 与主舞台 `LyricsStage` 对齐：切歌与前奏期按时间轴完整展示前导歌名/作词/作曲等元信息行，
 * 正文期遇空行、间奏标记行或尾注演职员行时保持上一句有效唱词完成态。
 */

import type { LyricLine, Track } from "../../types/library";
import {
  estimateLyricTimingWeight,
  LyricMeasureOptions,
  wrapLyricText,
} from "../lyricWrap";
import {
  analyzeLyricStructure,
  findLyricIndexAt,
  LyricLineRole,
  LyricStructure,
  VocalCurveData,
} from "./interlude";
import {
  getCachedLyricModelRoles,
  requestLyricModelRoles,
} from "./metadataModelClient";
import {
  getCachedVocalCurve,
  requestTrackVocalCurve,
} from "./vocalCurveClient";
import { findSweepTimeForRatio, type LineSweepMap } from "./vocalSweep";

export interface ActiveLyricDisplay {
  mode: "empty" | "line";
  lineIndex: number;
  currentLine: LyricLine | null;
  secondaryText: string | null;
  secondaryIsTranslation: boolean;
  nextLineIndex: number;
  startMs: number;
  endMs: number;
  isCompletedHold?: boolean;
  vocalCurve?: VocalCurveData | null;
}

export interface TaskbarLyricSegment {
  segmentIndex: 0 | 1;
  text: string;
  startMs: number;
  endMs: number;
  splitStartRatio: number;
  splitEndRatio: number;
}

// 缓存单条最新折行分段，避免 62.5Hz 实时推流期间反复调用 wrapLyricText 与 Intl.Segmenter
let cachedTaskbarWrapKey = "";
let cachedTaskbarWrapVal: {
  part0: string;
  part1: string;
  midMs: number;
  splitRatio: number;
} | null = null;

export function resolveTaskbarLyricSegment(
  text: string,
  startMs: number,
  endMs: number,
  posMs: number,
  maxTextWidth: number,
  font: string | LyricMeasureOptions,
  lineSweepMap?: LineSweepMap | null
): TaskbarLyricSegment {
  const trimmed = (text || "").trim();
  const safeSpan = Math.max(150, endMs - startMs);
  if (!trimmed || safeSpan < 600 || maxTextWidth <= 40) {
    return {
      segmentIndex: 0,
      text: trimmed,
      startMs,
      endMs,
      splitStartRatio: 0,
      splitEndRatio: 1,
    };
  }

  const fontKey =
    typeof font === "string"
      ? font
      : `${font.font ?? `${font.fontWeight ?? "bold"}_${font.fontSize ?? 22}_${font.fontFamily ?? ""}`}_ls${font.letterSpacingEm ?? 0}_sc${font.scale ?? 1}`;
  const sweepKey = lineSweepMap ? `${lineSweepMap.sampleStartMs}:${lineSweepMap.progress.length}` : "lin";
  const cacheKey = `${trimmed}|${startMs}|${endMs}|${Math.round(maxTextWidth)}|${fontKey}|${sweepKey}`;
  if (cacheKey !== cachedTaskbarWrapKey) {
    cachedTaskbarWrapKey = cacheKey;
    const wrapOpts: string | LyricMeasureOptions =
      typeof font === "string" ? font : { ...font, maxLines: 2 };
    const wrapped = wrapLyricText(trimmed, maxTextWidth, wrapOpts);
    if (wrapped.lines.length < 2) {
      cachedTaskbarWrapVal = null;
    } else {
      const part0 = wrapped.lines[0].trim();
      const part1 = wrapped.lines[1].trim();
      if (!part0 || !part1) {
        cachedTaskbarWrapVal = null;
      } else {
        const w0 = estimateLyricTimingWeight(part0);
        const w1 = estimateLyricTimingWeight(part1);
        const splitRatio = w0 / (w0 + w1);
        const midMs = findSweepTimeForRatio(lineSweepMap, splitRatio, startMs, endMs);
        cachedTaskbarWrapVal = { part0, part1, midMs, splitRatio };
      }
    }
  }

  if (!cachedTaskbarWrapVal) {
    return {
      segmentIndex: 0,
      text: trimmed,
      startMs,
      endMs,
      splitStartRatio: 0,
      splitEndRatio: 1,
    };
  }

  if (posMs < cachedTaskbarWrapVal.midMs) {
    return {
      segmentIndex: 0,
      text: cachedTaskbarWrapVal.part0,
      startMs,
      endMs: cachedTaskbarWrapVal.midMs,
      splitStartRatio: 0,
      splitEndRatio: cachedTaskbarWrapVal.splitRatio,
    };
  }
  return {
    segmentIndex: 1,
    text: cachedTaskbarWrapVal.part1,
    startMs: cachedTaskbarWrapVal.midMs,
    endMs,
    splitStartRatio: cachedTaskbarWrapVal.splitRatio,
    splitEndRatio: 1,
  };
}

// 按 lyrics 数组引用缓存 LyricStructure，并在模型结果就绪后自动失效旧正则缓存
const structureCache = new WeakMap<
  LyricLine[],
  {
    trackId: number | null;
    durationMs: number;
    modelRoles: LyricLineRole[] | null;
    vocalCurve: VocalCurveData | null;
    structure: LyricStructure;
  }
>();

function getCachedStructure(
  lyrics: LyricLine[],
  currentTrack: Track | null,
  durationMs: number
): LyricStructure {
  const trackId = currentTrack?.id ?? null;
  const modelRoles = getCachedLyricModelRoles(lyrics, currentTrack, durationMs);
  if (!modelRoles) {
    requestLyricModelRoles(lyrics, currentTrack, durationMs);
  }
  const vocalCurve = getCachedVocalCurve(trackId);
  if (!vocalCurve && trackId) {
    requestTrackVocalCurve(trackId);
  }
  const hit = structureCache.get(lyrics);
  if (
    hit &&
    hit.trackId === trackId &&
    hit.durationMs === durationMs &&
    hit.modelRoles === modelRoles &&
    hit.vocalCurve === vocalCurve
  ) {
    return hit.structure;
  }
  const structure = analyzeLyricStructure(
    lyrics,
    durationMs,
    modelRoles,
    vocalCurve
  );
  structureCache.set(lyrics, { trackId, durationMs, modelRoles, vocalCurve, structure });
  return structure;
}

function isDisplayableIntroRole(role: LyricStructure["roles"][number]): boolean {
  return role === "singing" || role === "metadata";
}

function findNextDisplayableAfter(
  structure: LyricStructure,
  fromIdx: number
): number {
  const { roles, firstSingingIdx, nextSingingIdxByLine } = structure;
  // 进入首句正式唱词前，次行按时间轴顺延展示后续元信息行直至首句唱词；进入正文后仅预览下一句有效唱词
  if (firstSingingIdx === -1 || fromIdx < firstSingingIdx) {
    for (let i = fromIdx + 1; i < roles.length; i++) {
      if (isDisplayableIntroRole(roles[i])) {
        return i;
      }
    }
    return -1;
  }
  return nextSingingIdxByLine[fromIdx];
}

function findPrevDisplayableBefore(
  structure: LyricStructure,
  fromIdx: number
): number {
  const { roles } = structure;
  for (let i = fromIdx - 1; i >= 0; i--) {
    if (isDisplayableIntroRole(roles[i])) {
      return i;
    }
  }
  return -1;
}

export function resolveActiveLyricDisplay(
  lyrics: LyricLine[],
  positionMs: number,
  durationMs: number,
  currentTrack: Track | null = null,
  structureOverride?: LyricStructure
): ActiveLyricDisplay {
  if (!lyrics || lyrics.length === 0) {
    return {
      mode: "empty",
      lineIndex: -1,
      currentLine: null,
      secondaryText: null,
      secondaryIsTranslation: false,
      nextLineIndex: -1,
      startMs: 0,
      endMs: Math.max(durationMs, 1000),
    };
  }

  const structure =
    structureOverride ?? getCachedStructure(lyrics, currentTrack, durationMs);
  const firstSingingIdx = structure.firstSingingIdx;
  const firstDisplayableIdx = structure.roles.findIndex(isDisplayableIntroRole);

  if (firstDisplayableIdx === -1) {
    return {
      mode: "empty",
      lineIndex: -1,
      currentLine: null,
      secondaryText: null,
      secondaryIsTranslation: false,
      nextLineIndex: -1,
      startMs: 0,
      endMs: Math.max(durationMs, 1000),
    };
  }

  const buildLineResult = (
    idx: number,
    endMs: number,
    isCompletedHold?: boolean
  ): ActiveLyricDisplay => {
    const line = lyrics[idx];
    const nextIdx = findNextDisplayableAfter(structure, idx);
    const nextLine = nextIdx >= 0 ? lyrics[nextIdx] : null;
    const transText = line.translation?.trim() || "";
    const hasTrans = Boolean(transText);
    return {
      mode: "line",
      lineIndex: idx,
      currentLine: line,
      secondaryText: transText || nextLine?.text.trim() || null,
      secondaryIsTranslation: hasTrans,
      nextLineIndex: hasTrans ? -1 : nextIdx,
      startMs: line.time_ms,
      endMs,
      vocalCurve: structure.vocalCurve,
      ...(isCompletedHold ? { isCompletedHold: true } : {}),
    };
  };

  const curIdx = findLyricIndexAt(lyrics, positionMs);

  // 尚未到达首条可展示歌词（含首行歌名/作词/作曲元信息）的时间点时，锚定首条可展示行（与主界面一致）
  if (curIdx < firstDisplayableIdx) {
    const firstLine = lyrics[firstDisplayableIdx];
    const nextRaw = firstDisplayableIdx + 1 < lyrics.length ? lyrics[firstDisplayableIdx + 1] : null;
    const endMs = nextRaw
      ? nextRaw.time_ms
      : Math.max(durationMs, firstLine.time_ms + 3000);
    return buildLineResult(firstDisplayableIdx, endMs);
  }

  const cur = lyrics[curIdx];
  const nextRaw = curIdx + 1 < lyrics.length ? lyrics[curIdx + 1] : null;
  const rawLineEnd = nextRaw
    ? nextRaw.time_ms
    : Math.max(durationMs, cur.time_ms + 3500);
  const role = structure.roles[curIdx];
  const inIntroPhase = firstSingingIdx === -1 || curIdx < firstSingingIdx;

  // 前奏/开场阶段：正常按时间轴展示元信息与唱词，仅在穿插空行或间奏标记行时保持前一条已完成文本
  if (inIntroPhase) {
    if (isDisplayableIntroRole(role)) {
      const detectedEnd = structure.vocalEndMsByLine[curIdx];
  if (detectedEnd > cur.time_ms && detectedEnd < rawLineEnd) {
    return buildLineResult(curIdx, detectedEnd, positionMs >= detectedEnd);
  }

  return buildLineResult(curIdx, rawLineEnd);
    }
    const prevIdx = findPrevDisplayableBefore(structure, curIdx);
    if (prevIdx >= 0) {
      return buildLineResult(prevIdx, cur.time_ms, true);
    }
    const nextIdx = findNextDisplayableAfter(structure, curIdx);
    if (nextIdx >= 0) {
      const nextRawAfter = nextIdx + 1 < lyrics.length ? lyrics[nextIdx + 1] : null;
      return buildLineResult(
        nextIdx,
        nextRawAfter ? nextRawAfter.time_ms : Math.max(durationMs, lyrics[nextIdx].time_ms + 3000)
      );
    }
    return {
      mode: "empty",
      lineIndex: -1,
      currentLine: null,
      secondaryText: null,
      secondaryIsTranslation: false,
      nextLineIndex: -1,
      startMs: cur.time_ms,
      endMs: rawLineEnd,
    };
  }

  // 进入正式唱词后：当前时间点落在空行、间奏标记行或曲尾演职员行时，保持上一句有效唱词完成态
  if (role !== "singing") {
    const prevSingingIdx = structure.prevSingingIdxByLine[curIdx];
    if (prevSingingIdx >= 0) {
      return buildLineResult(prevSingingIdx, cur.time_ms, true);
    }

    const nextSingingIdx = structure.nextSingingIdxByLine[curIdx];
    const nextSinging = nextSingingIdx >= 0 ? lyrics[nextSingingIdx] : null;
    return {
      mode: "empty",
      lineIndex: -1,
      currentLine: null,
      secondaryText: nextSinging?.text.trim() || null,
      secondaryIsTranslation: false,
      nextLineIndex: nextSingingIdx,
      startMs: cur.time_ms,
      endMs: rawLineEnd,
    };
  }

  const detectedEnd = structure.vocalEndMsByLine[curIdx];
  if (detectedEnd > cur.time_ms && detectedEnd < rawLineEnd) {
    return buildLineResult(curIdx, detectedEnd, positionMs >= detectedEnd);
  }

  return buildLineResult(curIdx, rawLineEnd);
}
