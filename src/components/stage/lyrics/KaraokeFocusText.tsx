import React, { useLayoutEffect, useRef } from "react";
import { realtimeBus } from "../../../stores/realtimeBus";
import { subscribeStageFrame } from "../../../utils/framePacer";
import { estimateLyricTimingWeight } from "../../../utils/lyricWrap";
import {
  applyLineKaraokeStyle,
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

/** 绕过 React 渲染周期直写 DOM 渐变，保证 60fps 逐字染色不触发整树 diff；窗口隐藏或大面板遮挡期自动休眠。 */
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
  const singleRef = useRef<HTMLSpanElement>(null);
  const lineRefs = useRef<(HTMLSpanElement | null)[]>([]);
  // 跨 effect 记住当前句屏幕已绘制进度：同句内若因模型曲线异步到达导致目标前跳，平滑追赶而非一帧瞬移
  const renderedRef = useRef<{ lineKey: string; prog: number }>({ lineKey: "", prog: 0 });

  const hasMultipleLines = Boolean(lines && lines.length > 1);
  const lineCount = hasMultipleLines ? lines!.length : 1;
  const playedColor = isDark ? KARAOKE_DARK_PLAYED_COLOR : KARAOKE_PLAYED_COLOR;
  const unplayedColor = isDark ? KARAOKE_DARK_UNPLAYED_COLOR : KARAOKE_UNPLAYED_COLOR;

  useLayoutEffect(() => {
    // 暂停态需保持冻结染色以与桌面歌词一致，故仅在寻轨态清除渐变
    if (isScrubbing) {
      if (singleRef.current) {
        singleRef.current.style.backgroundImage = "none";
        singleRef.current.style.backgroundClip = "unset";
        singleRef.current.style.webkitBackgroundClip = "unset";
        singleRef.current.style.color = playedColor;
      }
      for (let i = 0; i < lineCount; i++) {
        const el = lineRefs.current[i];
        if (el) {
          el.style.backgroundImage = "none";
          el.style.backgroundClip = "unset";
          el.style.webkitBackgroundClip = "unset";
          el.style.color = playedColor;
        }
      }
      return;
    }

    const effectiveEndMs =
      typeof vocalEndMs === "number" && vocalEndMs > lineTimeMs
        ? Math.min(nextLineTimeMs, vocalEndMs)
        : nextLineTimeMs;
    const sweepEndMs = Math.max(lineTimeMs + 600, effectiveEndMs);
    const sweepMap = buildLineSweepMap(text, lineTimeMs, sweepEndMs, vocalCurve);

    const weights = hasMultipleLines ? lines!.map((l) => estimateLyricTimingWeight(l)) : [1];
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
    let lastDrawAt = 0;
    let lastCatchupAt = performance.now();
    let displayedProg = isSameLineUpgrade
      ? renderedRef.current.prog
      : evaluateLineSweep(sweepMap, realtimeBus.positionMs, lineTimeMs, sweepEndMs);
    let catchingUp = false;
    const KARAOKE_MIN_INTERVAL_MS = 32; // ~30Hz 同相位扫掠，视觉平滑且将 DOM Paint/Raster 减半

    const renderProgress = (prog01: number) => {
      renderedRef.current = { lineKey, prog: prog01 };
      if (!hasMultipleLines) {
        applyLineKaraokeStyle(singleRef.current, prog01 * 100, accentColor, isDark);
      } else {
        for (let i = 0; i < lines!.length; i++) {
          const { start, span } = intervals[i];
          const prog =
            prog01 <= start
              ? 0
              : prog01 >= start + span
              ? 100
              : ((prog01 - start) / span) * 100;
          applyLineKaraokeStyle(lineRefs.current[i] ?? null, prog, accentColor, isDark);
        }
      }
    };

    const updateProgress = (posMs: number, now: number = performance.now(), allowCatchup: boolean = false) => {
      const targetProgress = evaluateLineSweep(sweepMap, posMs, lineTimeMs, sweepEndMs);
      if (!allowCatchup && posMs === lastWrittenPos && !catchingUp) return;

      const dt = Math.max(16, Math.min(120, now - lastCatchupAt));
      lastCatchupAt = now;

      // 同句内因模型曲线刚就绪导致的向前跳变：用 ~220ms 指数阻尼平滑追赶；向后跳（手动 Seek）或微小偏差直接对齐
      if (allowCatchup && targetProgress - displayedProg > 0.03) {
        catchingUp = true;
      }
      if (catchingUp) {
        if (targetProgress <= displayedProg || targetProgress - displayedProg <= 0.008) {
          displayedProg = targetProgress;
          catchingUp = false;
        } else {
          const alpha = 1 - Math.exp(-dt / 75);
          displayedProg = Math.min(targetProgress, displayedProg + (targetProgress - displayedProg) * alpha);
        }
      } else {
        displayedProg = targetProgress;
      }

      lastWrittenPos = posMs;
      renderProgress(displayedProg);
    };

    // 同步首帧样式：若是同一句升级曲线且正在播放，启动平滑追赶；否则立即对齐
    const initTarget = evaluateLineSweep(sweepMap, realtimeBus.positionMs, lineTimeMs, sweepEndMs);
    if (isSameLineUpgrade && realtimeBus.isPlaying && initTarget - displayedProg > 0.03) {
      catchingUp = true;
      renderProgress(displayedProg);
    } else {
      displayedProg = initTarget;
      lastWrittenPos = realtimeBus.positionMs;
      renderProgress(displayedProg);
    }

    if (suspended) {
      return;
    }

    let unsubFrame: (() => void) | null = null;
    const stopFrame = () => {
      unsubFrame?.();
      unsubFrame = null;
    };

    const tickKaraoke = (now: number) => {
      if (catchingUp || now - lastDrawAt >= KARAOKE_MIN_INTERVAL_MS) {
        lastDrawAt = now;
        updateProgress(realtimeBus.positionMs, now, false);
      }
      if (!realtimeBus.isPlaying && !catchingUp) {
        updateProgress(realtimeBus.positionMs, now, false);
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
        // 暂停态下拖动 Seek 需立即同步静态染色
        catchingUp = false;
        updateProgress(state.positionMs, performance.now(), false);
      }
    });

    return () => {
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
    lines,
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
      {hasMultipleLines ? (
        <span className="flex flex-col items-center max-w-full">
          {lines!.map((subLine, idx) => (
            <span
              key={idx}
              ref={(el) => {
                lineRefs.current[idx] = el;
              }}
              style={idx > 0 ? { color: unplayedColor } : undefined}
              className="block whitespace-nowrap max-w-full leading-snug"
            >
              {subLine}
            </span>
          ))}
        </span>
      ) : (
        <span ref={singleRef} className="block max-w-full text-center leading-snug break-words">
          {lines?.[0] ?? text}
        </span>
      )}
    </span>
  );
};
