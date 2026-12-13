/**
 * 桌面/任务栏双栖歌词激活行解析与任务栏两段折行接力调度。
 * 复用 `LyricStructure` 过滤演职员表（`metadata`）与间奏标记行（`marker`），避免次行预演或前奏挂出非唱词。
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
  LyricStructure,
} from "./interlude";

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
}

export interface TaskbarLyricSegment {
  segmentIndex: 0 | 1;
  text: string;
  startMs: number;
  endMs: number;
}

// 缓存单条最新折行分段，避免 62.5Hz 实时推流期间反复调用 wrapLyricText 与 Intl.Segmenter
let cachedTaskbarWrapKey = "";
let cachedTaskbarWrapVal: { part0: string; part1: string; midMs: number } | null = null;

export function resolveTaskbarLyricSegment(
  text: string,
  startMs: number,
  endMs: number,
  posMs: number,
  maxTextWidth: number,
  font: string | LyricMeasureOptions
): TaskbarLyricSegment {
  const trimmed = (text || "").trim();
  const safeSpan = Math.max(150, endMs - startMs);
  if (!trimmed || safeSpan < 600 || maxTextWidth <= 40) {
    return { segmentIndex: 0, text: trimmed, startMs, endMs };
  }

  const fontKey =
    typeof font === "string"
      ? font
      : `${font.font ?? `${font.fontWeight ?? "bold"}_${font.fontSize ?? 22}_${font.fontFamily ?? ""}`}_ls${font.letterSpacingEm ?? 0}_sc${font.scale ?? 1}`;
  const cacheKey = `${trimmed}|${startMs}|${endMs}|${Math.round(maxTextWidth)}|${fontKey}`;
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
        const midMs = Math.round(startMs + safeSpan * splitRatio);
        cachedTaskbarWrapVal = { part0, part1, midMs };
      }
    }
  }

  if (!cachedTaskbarWrapVal) {
    return { segmentIndex: 0, text: trimmed, startMs, endMs };
  }

  if (posMs < cachedTaskbarWrapVal.midMs) {
    return {
      segmentIndex: 0,
      text: cachedTaskbarWrapVal.part0,
      startMs,
      endMs: cachedTaskbarWrapVal.midMs,
    };
  }
  return {
    segmentIndex: 1,
    text: cachedTaskbarWrapVal.part1,
    startMs: cachedTaskbarWrapVal.midMs,
    endMs,
  };
}

// 按 lyrics 数组引用缓存 LyricStructure，避免 60fps 帧循环重复扫描全曲演职员与语速回归
const structureCache = new WeakMap<
  LyricLine[],
  { trackId: number | null; durationMs: number; structure: LyricStructure }
>();

function getCachedStructure(
  lyrics: LyricLine[],
  currentTrack: Track | null,
  durationMs: number
): LyricStructure {
  const trackId = currentTrack?.id ?? null;
  const hit = structureCache.get(lyrics);
  if (hit && hit.trackId === trackId && hit.durationMs === durationMs) {
    return hit.structure;
  }
  const structure = analyzeLyricStructure(lyrics, currentTrack, durationMs);
  structureCache.set(lyrics, { trackId, durationMs, structure });
  return structure;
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

  if (firstSingingIdx === -1) {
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

  const curIdx = findLyricIndexAt(lyrics, positionMs);

  // 前奏期（含前导作词/作曲演职员与纯音乐标记行）：直接锚定首句真正唱词，不把演职员表挂在任务栏
  if (curIdx < firstSingingIdx) {
    const firstLine = lyrics[firstSingingIdx];
    const nextRaw = firstSingingIdx + 1 < lyrics.length ? lyrics[firstSingingIdx + 1] : null;
    const nextSingingIdx = structure.nextSingingIdxByLine[firstSingingIdx];
    const nextSinging = nextSingingIdx >= 0 ? lyrics[nextSingingIdx] : null;
    const transText = firstLine.translation?.trim() || "";
    const hasTrans = Boolean(transText);
    return {
      mode: "line",
      lineIndex: firstSingingIdx,
      currentLine: firstLine,
      secondaryText: transText || nextSinging?.text.trim() || null,
      secondaryIsTranslation: hasTrans,
      nextLineIndex: hasTrans ? -1 : nextSingingIdx,
      startMs: firstLine.time_ms,
      endMs: nextRaw
        ? nextRaw.time_ms
        : Math.max(durationMs, firstLine.time_ms + 3000),
    };
  }

  const cur = lyrics[curIdx];
  const nextRaw = curIdx + 1 < lyrics.length ? lyrics[curIdx + 1] : null;
  const rawLineEnd = nextRaw
    ? nextRaw.time_ms
    : Math.max(durationMs, cur.time_ms + 3500);
  const nextSingingIdx = structure.nextSingingIdxByLine[curIdx];
  const nextSinging = nextSingingIdx >= 0 ? lyrics[nextSingingIdx] : null;

  // 当前时间点落在空行、间奏标记行或曲尾演职员行时，保持上一句有效唱词完成态，不串显非唱词文本
  if (structure.roles[curIdx] !== "singing") {
    const prevSingingIdx = structure.prevSingingIdxByLine[curIdx];
    if (prevSingingIdx >= 0) {
      const prevLine = lyrics[prevSingingIdx];
      const prevTrans = prevLine.translation?.trim() || "";
      const hasTrans = Boolean(prevTrans);
      return {
        mode: "line",
        lineIndex: prevSingingIdx,
        currentLine: prevLine,
        secondaryText: prevTrans || nextSinging?.text.trim() || null,
        secondaryIsTranslation: hasTrans,
        nextLineIndex: hasTrans ? -1 : nextSingingIdx,
        startMs: prevLine.time_ms,
        endMs: cur.time_ms,
        isCompletedHold: true,
      };
    }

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

  const curTrans = cur.translation?.trim() || "";
  const hasTrans = Boolean(curTrans);

  return {
    mode: "line",
    lineIndex: curIdx,
    currentLine: cur,
    secondaryText: curTrans || nextSinging?.text.trim() || null,
    secondaryIsTranslation: hasTrans,
    nextLineIndex: hasTrans ? -1 : nextSingingIdx,
    startMs: cur.time_ms,
    endMs: rawLineEnd,
  };
}
