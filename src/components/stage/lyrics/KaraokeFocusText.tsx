import React, { useLayoutEffect, useRef } from "react";
import { realtimeBus } from "../../../stores/realtimeBus";
import { subscribeStageFrame } from "../../../utils/framePacer";
import { estimateLyricTimingWeight } from "../../../utils/lyricWrap";
import {
  buildLineSweepMap,
  evaluateLineSweep,
  KARAOKE_DARK_PLAYED_COLOR,
  KARAOKE_DARK_UNPLAYED_COLOR,
  KARAOKE_PLAYED_COLOR,
  KARAOKE_UNPLAYED_COLOR,
  type VocalCurveData,
} from "../../../utils/lyricUtils";

export interface KaraokeFocusTextProps {
  text: string;
  lines?: string[];
  lineTimeMs: number;
  nextLineTimeMs: number;
  vocalEndMs?: number;
  vocalCurve?: VocalCurveData | null;
  accentColor: string;
  isDark?: boolean;
  isScrubbing: boolean;
  suspended?: boolean;
  lang?: string;
  className?: string;
}

const FEATHER_PX = 16;
const ACCENT_BAND_PX = 24;
const CLIP_MASK_CSS = `linear-gradient(90deg, #000 0%, #000 calc(100% - ${FEATHER_PX}px), transparent 100%)`;
const ACCENT_MASK_CSS =
  "linear-gradient(90deg, transparent 0%, #000 44%, #000 56%, transparent 100%)";

interface LineSlotRefs {
  row: HTMLSpanElement | null;
  clip: HTMLSpanElement | null;
  inner: HTMLSpanElement | null;
  accentClip: HTMLSpanElement | null;
  accentInner: HTMLSpanElement | null;
  width: number;
  lastBucket: number;
}

function applyGpuKaraokeRow(slot: LineSlotRefs | undefined, prog01: number): void {
  if (!slot || !slot.clip || !slot.inner) return;
  const clamped = prog01 <= 0 ? 0 : prog01 >= 1 ? 1 : prog01;
  // 按 0.25% 量化去重，静止/边界帧零冗余写样
  const bucket = Math.round(clamped * 400);
  if (bucket === slot.lastBucket) return;
  slot.lastBucket = bucket;

  const w = slot.width;
  if (clamped <= 0 || w <= 0) {
    slot.clip.style.opacity = "0";
    slot.clip.style.transform = "translate3d(-100%, 0, 0)";
    slot.inner.style.transform = "translate3d(0px, 0, 0)";
    if (slot.accentClip) {
      slot.accentClip.style.opacity = "0";
    }
    return;
  }

  slot.clip.style.opacity = "1";
  if (clamped >= 1) {
    slot.clip.style.transform = "translate3d(0px, 0, 0)";
    slot.inner.style.transform = "translate3d(0px, 0, 0)";
    if (slot.accentClip) {
      slot.accentClip.style.opacity = "0";
    }
    return;
  }

  const totalSpan = w + FEATHER_PX;
  const tx = -(1 - clamped) * totalSpan;
  const txStr = tx.toFixed(2);
  const invTxStr = (-tx).toFixed(2);
  slot.clip.style.transform = `translate3d(${txStr}px, 0, 0)`;
  slot.inner.style.transform = `translate3d(${invTxStr}px, 0, 0)`;

  if (slot.accentClip && slot.accentInner) {
    // 句首/句尾 6% 区间平滑淡入淡出，避免接近 0% 或 100%（如进入间奏驻留）时强调色流光悬停在首尾字上
    const edgeFade = Math.min(1, clamped * 16, (1 - clamped) * 16);
    if (edgeFade <= 0.01) {
      slot.accentClip.style.opacity = "0";
    } else {
      const edgeX = clamped * w - ACCENT_BAND_PX * 0.5;
      const exStr = edgeX.toFixed(2);
      const invExStr = (-edgeX).toFixed(2);
      slot.accentClip.style.opacity = (0.92 * edgeFade).toFixed(3);
      slot.accentClip.style.transform = `translate3d(${exStr}px, 0, 0)`;
      slot.accentInner.style.transform = `translate3d(${invExStr}px, 0, 0)`;
    }
  }
}

/**
 * 纯 GPU 反向滑窗逐字染色组件：
 * - 底层静态未唱文本 + 顶层静态羽化裁切滑窗（外层正向 translate3d、内层等量反向 translate3d）
 * - 前沿叠加窄幅强调色流光滑窗，全程只更新 GPU transform/opacity，彻底消除 background-image 逐帧 Paint/Raster
 * - 三层统一使用 whitespace-nowrap + text-left 且不向内层写入取整 width，杜绝亚像素宽度舍入引发的二次折行重影
 */
export const KaraokeFocusText: React.FC<KaraokeFocusTextProps> = ({
  text,
  lines,
  lineTimeMs,
  nextLineTimeMs,
  vocalEndMs,
  vocalCurve,
  accentColor,
  isDark = false,
  isScrubbing,
  suspended = false,
  lang,
  className,
}) => {
  const slotsRef = useRef<LineSlotRefs[]>([]);
  // 跨 effect 记住当前句屏幕已绘制进度：同句内若因模型曲线异步到达导致目标前跳，平滑追赶而非一帧瞬移
  const renderedRef = useRef<{ lineKey: string; prog: number }>({ lineKey: "", prog: 0 });

  const displayLines = lines && lines.length > 0 ? lines : [text];
  const hasMultipleLines = displayLines.length > 1;
  const lineCount = displayLines.length;
  const playedColor = isDark ? KARAOKE_DARK_PLAYED_COLOR : KARAOKE_PLAYED_COLOR;
  const unplayedColor = isDark ? KARAOKE_DARK_UNPLAYED_COLOR : KARAOKE_UNPLAYED_COLOR;

  const ensureSlot = (idx: number): LineSlotRefs => {
    let slot = slotsRef.current[idx];
    if (!slot) {
      slot = {
        row: null,
        clip: null,
        inner: null,
        accentClip: null,
        accentInner: null,
        width: 0,
        lastBucket: -1,
      };
      slotsRef.current[idx] = slot;
    }
    return slot;
  };

  useLayoutEffect(() => {
    slotsRef.current.length = lineCount;

    const measureRowWidths = () => {
      for (let i = 0; i < lineCount; i++) {
        const slot = slotsRef.current[i];
        if (!slot || !slot.row) continue;
        // 仅读取本地未缩放宽度用于计算滑窗位移，绝不写回内层 style.width 以防亚像素舍入触发折行
        const w = slot.row.offsetWidth;
        if (w !== slot.width) {
          slot.width = w;
          slot.lastBucket = -1;
        }
      }
    };

    measureRowWidths();

    // 寻轨态直接全亮展示
    if (isScrubbing) {
      for (let i = 0; i < lineCount; i++) {
        const slot = slotsRef.current[i];
        if (slot) slot.lastBucket = -1;
        applyGpuKaraokeRow(slot, 1);
      }
      return;
    }

    const effectiveEndMs =
      typeof vocalEndMs === "number" && vocalEndMs > lineTimeMs
        ? Math.min(nextLineTimeMs, vocalEndMs)
        : nextLineTimeMs;
    const sweepEndMs = Math.max(lineTimeMs + 600, effectiveEndMs);
    const sweepMap = buildLineSweepMap(text, lineTimeMs, sweepEndMs, vocalCurve);

    const weights = hasMultipleLines ? displayLines.map((l) => estimateLyricTimingWeight(l)) : [1];
    const totalWeight = Math.max(0.5, weights.reduce((acc, w) => acc + w, 0));
    const intervals: Array<{ start: number; span: number }> = [];
    let acc = 0;
    for (const w of weights) {
      const span = w / totalWeight;
      intervals.push({ start: acc, span: Math.max(1e-4, span) });
      acc += span;
    }

    const lineKey = `${lineTimeMs}:${text}`;
    const isSameLineUpgrade = renderedRef.current.lineKey === lineKey;

    let lastWrittenPos = -1;
    let lastCatchupAt = performance.now();
    let displayedProg = isSameLineUpgrade
      ? renderedRef.current.prog
      : evaluateLineSweep(sweepMap, realtimeBus.positionMs, lineTimeMs, sweepEndMs);
    let catchingUp = false;

    const renderProgress = (prog01: number) => {
      renderedRef.current = { lineKey, prog: prog01 };
      if (!hasMultipleLines) {
        applyGpuKaraokeRow(slotsRef.current[0], prog01);
      } else {
        for (let i = 0; i < lineCount; i++) {
          const { start, span } = intervals[i];
          const rowProg =
            prog01 <= start
              ? 0
              : prog01 >= start + span
              ? 1
              : (prog01 - start) / span;
          applyGpuKaraokeRow(slotsRef.current[i], rowProg);
        }
      }
    };

    const updateProgress = (
      posMs: number,
      now: number = performance.now(),
      allowCatchup: boolean = false
    ) => {
      const targetProgress = evaluateLineSweep(sweepMap, posMs, lineTimeMs, sweepEndMs);
      if (!allowCatchup && posMs === lastWrittenPos && !catchingUp) return;

      const dt = Math.max(16, Math.min(120, now - lastCatchupAt));
      lastCatchupAt = now;

      if (allowCatchup && targetProgress - displayedProg > 0.03) {
        catchingUp = true;
      }
      if (catchingUp) {
        if (targetProgress <= displayedProg || targetProgress - displayedProg <= 0.008) {
          displayedProg = targetProgress;
          catchingUp = false;
        } else {
          const alpha = 1 - Math.exp(-dt / 75);
          displayedProg = Math.min(
            targetProgress,
            displayedProg + (targetProgress - displayedProg) * alpha
          );
        }
      } else {
        displayedProg = targetProgress;
      }

      lastWrittenPos = posMs;
      renderProgress(displayedProg);
    };

    for (let i = 0; i < lineCount; i++) {
      const slot = slotsRef.current[i];
      if (slot) slot.lastBucket = -1;
    }

    const initTarget = evaluateLineSweep(sweepMap, realtimeBus.positionMs, lineTimeMs, sweepEndMs);
    if (isSameLineUpgrade && realtimeBus.isPlaying && initTarget - displayedProg > 0.03) {
      catchingUp = true;
      renderProgress(displayedProg);
    } else {
      displayedProg = initTarget;
      lastWrittenPos = realtimeBus.positionMs;
      renderProgress(displayedProg);
    }

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        measureRowWidths();
        renderProgress(displayedProg);
      });
      for (let i = 0; i < lineCount; i++) {
        const rowEl = slotsRef.current[i]?.row;
        if (rowEl) ro.observe(rowEl);
      }
    }

    if (suspended) {
      return () => {
        ro?.disconnect();
      };
    }

    let unsubFrame: (() => void) | null = null;
    const stopFrame = () => {
      unsubFrame?.();
      unsubFrame = null;
    };

    const tickKaraoke = (now: number) => {
      updateProgress(realtimeBus.positionMs, now, false);
      if (!realtimeBus.isPlaying && !catchingUp) {
        stopFrame();
      }
    };

    const ensureFrame = () => {
      if (!unsubFrame) {
        unsubFrame = subscribeStageFrame(tickKaraoke);
      }
    };

    if (realtimeBus.isPlaying || catchingUp) {
      ensureFrame();
    }

    const unsubBus = realtimeBus.subscribe((state) => {
      if (state.isPlaying) {
        ensureFrame();
      } else {
        catchingUp = false;
        updateProgress(state.positionMs, performance.now(), false);
      }
    });

    return () => {
      ro?.disconnect();
      unsubBus();
      stopFrame();
    };
  }, [
    text,
    lineTimeMs,
    nextLineTimeMs,
    vocalEndMs,
    vocalCurve,
    accentColor,
    isDark,
    playedColor,
    isScrubbing,
    suspended,
    hasMultipleLines,
    lineCount,
    displayLines,
  ]);

  return (
    <span
      lang={lang}
      style={{
        wordBreak: "keep-all",
        overflowWrap: "break-word",
        ...(lang === "ja" ? { lineBreak: "strict" as const } : {}),
      }}
      className={`inline-block text-center leading-snug tracking-wide max-w-full ${className || ""}`}
    >
      <span className="flex flex-col items-center max-w-full">
        {displayLines.map((subLine, idx) => (
          <span
            key={idx}
            ref={(el) => {
              ensureSlot(idx).row = el;
            }}
            className="relative inline-block max-w-full leading-snug whitespace-nowrap text-left"
          >
            <span className="block whitespace-nowrap text-left" style={{ color: unplayedColor }}>
              {subLine}
            </span>
            <span
              ref={(el) => {
                ensureSlot(idx).clip = el;
              }}
              aria-hidden="true"
              className="pointer-events-none select-none absolute top-0 bottom-0 left-0 overflow-hidden"
              style={{
                right: `-${FEATHER_PX}px`,
                maskImage: CLIP_MASK_CSS,
                WebkitMaskImage: CLIP_MASK_CSS,
                willChange: "transform, opacity",
                opacity: 0,
                transform: "translate3d(-100%, 0, 0)",
              }}
            >
              <span
                ref={(el) => {
                  ensureSlot(idx).inner = el;
                }}
                className="block whitespace-nowrap text-left"
                style={{
                  color: playedColor,
                  willChange: "transform",
                  transform: "translate3d(0px, 0, 0)",
                }}
              >
                {subLine}
              </span>
            </span>
            <span
              ref={(el) => {
                ensureSlot(idx).accentClip = el;
              }}
              aria-hidden="true"
              className="pointer-events-none select-none absolute top-0 bottom-0 left-0 overflow-hidden"
              style={{
                width: `${ACCENT_BAND_PX}px`,
                maskImage: ACCENT_MASK_CSS,
                WebkitMaskImage: ACCENT_MASK_CSS,
                willChange: "transform, opacity",
                opacity: 0,
                transform: "translate3d(0px, 0, 0)",
              }}
            >
              <span
                ref={(el) => {
                  ensureSlot(idx).accentInner = el;
                }}
                className="block whitespace-nowrap text-left"
                style={{
                  color: accentColor,
                  willChange: "transform",
                  transform: "translate3d(0px, 0, 0)",
                }}
              >
                {subLine}
              </span>
            </span>
          </span>
        ))}
      </span>
    </span>
  );
};
