import {
  ActiveLyricDisplay,
  buildLineSweepMap,
  evaluateLineSweep,
  findLyricIndexAt,
  LineSweepMap,
  resolveActiveLyricDisplay,
  resolveTaskbarLyricSegment,
} from "../../utils/lyricUtils";
import { LyricMeasureOptions } from "../../utils/lyricWrap";
import { LyricLine, Track } from "../../types/library";
import { DUAL_KARAOKE_FEATHER_PX } from "./DualLayerKaraokeLine";

export interface ResolvedRenderDisplay {
  base: ActiveLyricDisplay;
  segmentIndex: 0 | 1;
  primaryText: string;
  startMs: number;
  endMs: number;
  /** Level 2.5 句内逐字扫掠进度查找表（无曲线或过短句为 null，自动回退线性扫掠） */
  sweepMap: LineSweepMap | null;
  sweepRatioStart: number;
  sweepRatioEnd: number;
  /** 当前展示条目在时间轴上的稳定有效区间 [validFromMs, validUntilMs)，区间内 60fps 回调仅直写遮罩进度 */
  validFromMs: number;
  validUntilMs: number;
}

export function computeLineSweepProgress(d: ResolvedRenderDisplay, posMs: number): number {
  if (d.base.isCompletedHold) return 100;
  if (d.sweepMap) {
    const total = evaluateLineSweep(d.sweepMap, posMs, d.base.startMs, d.base.endMs);
    const span = Math.max(1e-4, d.sweepRatioEnd - d.sweepRatioStart);
    return Math.max(0, Math.min(100, ((total - d.sweepRatioStart) / span) * 100));
  }
  return Math.max(
    0,
    Math.min(100, ((posMs - d.startMs) / Math.max(150, d.endMs - d.startMs)) * 100)
  );
}

export function applyGpuDualLayerSweep(
  clipEl: HTMLSpanElement | null,
  prog: number,
  spanPx: number,
  vertical: boolean
): void {
  if (!clipEl) return;
  const innerEl = clipEl.firstElementChild as HTMLElement | null;
  if (!innerEl) return;

  if (prog <= 0 || spanPx <= 0) {
    clipEl.style.opacity = "0";
    clipEl.style.transform = vertical ? "translate3d(0, -100%, 0)" : "translate3d(-100%, 0, 0)";
    innerEl.style.transform = vertical ? "translate3d(0, 100%, 0)" : "translate3d(100%, 0, 0)";
    return;
  }

  clipEl.style.opacity = "1";
  if (prog >= 100) {
    clipEl.style.transform = "translate3d(0px, 0px, 0px)";
    innerEl.style.transform = "translate3d(0px, 0px, 0px)";
    return;
  }

  const ratio = prog / 100;
  const totalSpan = spanPx + DUAL_KARAOKE_FEATHER_PX;
  const shift = -(1 - ratio) * totalSpan;
  const sStr = shift.toFixed(2);
  const invStr = (-shift).toFixed(2);
  if (vertical) {
    clipEl.style.transform = `translate3d(0px, ${sStr}px, 0px)`;
    innerEl.style.transform = `translate3d(0px, ${invStr}px, 0px)`;
  } else {
    clipEl.style.transform = `translate3d(${sStr}px, 0px, 0px)`;
    innerEl.style.transform = `translate3d(${invStr}px, 0px, 0px)`;
  }
}

export function applySweepDom(
  highlightEl: HTMLSpanElement | null,
  trackEl: HTMLSpanElement | null,
  prog: number,
  overflowPx: number,
  inTaskbar: boolean,
  inVertical: boolean,
  spanPx: number = 0
) {
  applyGpuDualLayerSweep(highlightEl, prog, spanPx, inVertical);
  if (!trackEl) return;

  if (overflowPx > 2) {
    const startHold = inTaskbar ? 18 : 15;
    const spanPct = inTaskbar ? 64 : 70;
    const ratio = Math.max(0, Math.min(1, (prog - startHold) / spanPct));
    const shift = (overflowPx * ratio).toFixed(1);
    trackEl.style.transform =
      inTaskbar && inVertical
        ? `translate3d(0, -${shift}px, 0)`
        : `translate3d(-${shift}px, 0, 0)`;
  } else if (trackEl.style.transform) {
    trackEl.style.transform = "";
  }
}

export function computeRenderDisplay(
  lyrics: LyricLine[],
  posMs: number,
  durationMs: number,
  isTaskbarMode: boolean,
  maxTextWidth: number,
  fontOpt: string | LyricMeasureOptions,
  currentTrack: Track | null = null
): ResolvedRenderDisplay {
  const base = resolveActiveLyricDisplay(lyrics, posMs, durationMs, currentTrack);
  let rawFrom = -Infinity;
  let rawUntil = Infinity;
  if (lyrics && lyrics.length > 0) {
    const rawIdx = findLyricIndexAt(lyrics, posMs);
    rawFrom = rawIdx >= 0 ? lyrics[rawIdx].time_ms : -Infinity;
    rawUntil = rawIdx + 1 < lyrics.length ? lyrics[rawIdx + 1].time_ms : Infinity;
  }

  // 当句尾提前由人声模型收束时，需在越过 endMs 瞬间重新计算以切换到完成保持态
  if (base.mode === "line" && !base.isCompletedHold && base.endMs < rawUntil && posMs < base.endMs) {
    rawUntil = base.endMs;
  }

  if (base.mode !== "line" || !base.currentLine) {
    return {
      base,
      segmentIndex: 0,
      primaryText: base.currentLine?.text?.trim() ?? "",
      startMs: base.startMs,
      endMs: base.endMs,
      sweepMap: null,
      sweepRatioStart: 0,
      sweepRatioEnd: 1,
      validFromMs: rawFrom,
      validUntilMs: rawUntil,
    };
  }

  const fullText = base.currentLine.text.trim();
  const sweepMap = buildLineSweepMap(fullText, base.startMs, base.endMs, base.vocalCurve);

  if (!isTaskbarMode) {
    return {
      base,
      segmentIndex: 0,
      primaryText: fullText,
      startMs: base.startMs,
      endMs: base.endMs,
      sweepMap,
      sweepRatioStart: 0,
      sweepRatioEnd: 1,
      validFromMs: rawFrom,
      validUntilMs: rawUntil,
    };
  }

  const effectivePos = base.isCompletedHold ? base.endMs : posMs;
  const seg = resolveTaskbarLyricSegment(
    fullText,
    base.startMs,
    base.endMs,
    effectivePos,
    maxTextWidth,
    fontOpt,
    sweepMap
  );

  const validFromMs = base.isCompletedHold ? rawFrom : Math.max(rawFrom, seg.startMs);
  const validUntilMs = base.isCompletedHold ? rawUntil : Math.min(rawUntil, seg.endMs);

  return {
    base,
    segmentIndex: seg.segmentIndex,
    primaryText: seg.text,
    startMs: seg.startMs,
    endMs: seg.endMs,
    sweepMap,
    sweepRatioStart: seg.splitStartRatio,
    sweepRatioEnd: seg.splitEndRatio,
    validFromMs,
    validUntilMs,
  };
}

export function buildDisplayKey(d: ResolvedRenderDisplay): string {
  const b = d.base;
  const lineKey = b.currentLine ? `${b.currentLine.time_ms}:${b.currentLine.text}` : "";
  return `${b.mode}|${b.lineIndex}|${lineKey}|${d.segmentIndex}|${d.primaryText}|${b.secondaryText ?? ""}|${b.secondaryIsTranslation ? 1 : 0}|${b.nextLineIndex}|${d.startMs}|${d.endMs}|${b.isCompletedHold ? 1 : 0}|${d.sweepMap ? 1 : 0}`;
}
