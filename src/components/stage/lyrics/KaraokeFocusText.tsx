import React, { useLayoutEffect, useRef } from "react";
import { realtimeBus } from "../../../stores/realtimeBus";
import { subscribeStageFrame } from "../../../utils/framePacer";
import { estimateLyricTimingWeight } from "../../../utils/lyricWrap";
import {
  applyLineKaraokeStyle,
  KARAOKE_DARK_PLAYED_COLOR,
  KARAOKE_DARK_UNPLAYED_COLOR,
  KARAOKE_PLAYED_COLOR,
  KARAOKE_UNPLAYED_COLOR,
} from "../../../utils/lyricUtils";

export interface KaraokeFocusTextProps {
  text: string;
  lines?: string[];
  lineTimeMs: number;
  nextLineTimeMs: number;
  vocalEndMs?: number;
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
  accentColor,
  isDark = false,
  isScrubbing,
  suspended = false,
  lang,
  className,
}) => {
  const singleRef = useRef<HTMLSpanElement>(null);
  const lineRefs = useRef<(HTMLSpanElement | null)[]>([]);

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
    const lineSpan = Math.max(600, effectiveEndMs - lineTimeMs);

    const weights = hasMultipleLines ? lines!.map((l) => estimateLyricTimingWeight(l)) : [1];
    const totalWeight = Math.max(0.5, weights.reduce((acc, w) => acc + w, 0));
    const intervals: Array<{ start: number; span: number }> = [];
    let acc = 0;
    for (const w of weights) {
      const span = w / totalWeight;
      intervals.push({ start: acc, span: Math.max(1e-4, span) });
      acc += span;
    }

    let lastWrittenPos = -1;
    let lastDrawAt = 0;
    const KARAOKE_MIN_INTERVAL_MS = 32; // ~30Hz 同相位扫掠，视觉平滑且将 DOM Paint/Raster 减半

    const updateProgress = (posMs: number) => {
      if (posMs === lastWrittenPos) return;
      lastWrittenPos = posMs;
      const elapsed = posMs - lineTimeMs;
      const totalProgress = Math.min(Math.max(elapsed / lineSpan, 0), 1);

      if (!hasMultipleLines) {
        applyLineKaraokeStyle(singleRef.current, totalProgress * 100, accentColor, isDark);
      } else {
        for (let i = 0; i < lines!.length; i++) {
          const { start, span } = intervals[i];
          const prog =
            totalProgress <= start
              ? 0
              : totalProgress >= start + span
              ? 100
              : ((totalProgress - start) / span) * 100;
          applyLineKaraokeStyle(lineRefs.current[i] ?? null, prog, accentColor, isDark);
        }
      }
    };

    // 同步首帧样式，消除切行瞬间或唤醒瞬间残留旧渐变
    updateProgress(realtimeBus.positionMs);

    if (suspended) {
      return;
    }

    let unsubFrame: (() => void) | null = null;
    const stopFrame = () => {
      unsubFrame?.();
      unsubFrame = null;
    };

    const tickKaraoke = (now: number) => {
      if (now - lastDrawAt >= KARAOKE_MIN_INTERVAL_MS) {
        lastDrawAt = now;
        updateProgress(realtimeBus.positionMs);
      }
      if (!realtimeBus.isPlaying) {
        updateProgress(realtimeBus.positionMs);
        stopFrame();
      }
    };

    const ensureFrame = () => {
      if (!unsubFrame) {
        unsubFrame = subscribeStageFrame(tickKaraoke);
      }
    };

    if (realtimeBus.isPlaying) {
      ensureFrame();
    }

    const unsubBus = realtimeBus.subscribe((state) => {
      if (state.isPlaying) {
        ensureFrame();
      } else {
        // 暂停态下拖动 Seek 需立即同步静态染色
        updateProgress(state.positionMs);
      }
    });

    return () => {
      unsubBus();
      stopFrame();
    };
  }, [
    lineTimeMs,
    nextLineTimeMs,
    vocalEndMs,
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
