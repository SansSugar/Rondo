import React, { useState, useEffect, useRef, useMemo } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Track, LyricLine } from "../../types/library";
import { PoetryQuote } from "../../utils/poetryQuotes";
import { realtimeBus, RealtimeTelemetry } from "../../stores/realtimeBus";
import { useLibraryStore } from "../../stores/useLibraryStore";
import {
  clearLyricMeasureCache,
  estimateLyricTimingWeight,
  LYRIC_SERIF_FONT_FAMILY,
  wrapLyricText,
} from "../../utils/lyricWrap";
import {
  analyzeLyricStructure,
  computeVocalBandEnergy,
  findLyricIndexAt,
  isInstrumentalMarkerLine,
  isJapaneseText,
  KARAOKE_UNPLAYED_COLOR,
  KARAOKE_PLAYED_COLOR,
  KARAOKE_DARK_UNPLAYED_COLOR,
  KARAOKE_DARK_PLAYED_COLOR,
  applyLineKaraokeStyle,
  resolveInterludeStateFromStructure,
  InterludeStateInfo,
} from "../../utils/lyricUtils";
import { InterludeCapsule } from "./InterludeCapsule";
import { localizeTrackMetaField, useTranslation } from "../../i18n";

export interface LyricsStageProps {
  currentTrack: Track | null;
  lyrics: LyricLine[];
  durationMs: number;
  isPlaying: boolean;
  suspended?: boolean;
  accentColor: string;
  isDark?: boolean;
  idlePoetry: PoetryQuote;
  onSeek: (timeMs: number) => void;
  onOpenSettingsLyrics?: () => void;
  isLyricsLoading?: boolean;
  currentLyricIndex?: number;
  positionMs?: number;
}

function formatSeekTime(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
}

// 绕过 React 渲染周期直写 DOM 渐变，保证 60fps 逐字染色不触发整树 diff
const KaraokeFocusText: React.FC<{
  text: string;
  lines?: string[];
  lineTimeMs: number;
  nextLineTimeMs: number;
  accentColor: string;
  isDark?: boolean;
  isScrubbing: boolean;
  lang?: string;
  className?: string;
}> = ({ text, lines, lineTimeMs, nextLineTimeMs, accentColor, isDark = false, isScrubbing, lang, className }) => {
  const singleRef = useRef<HTMLSpanElement>(null);
  const lineRefs = useRef<(HTMLSpanElement | null)[]>([]);

  const hasMultipleLines = !!(lines && lines.length > 1);
  const lineCount = hasMultipleLines ? lines!.length : 1;
  const playedColor = isDark ? KARAOKE_DARK_PLAYED_COLOR : KARAOKE_PLAYED_COLOR;
  const unplayedColor = isDark ? KARAOKE_DARK_UNPLAYED_COLOR : KARAOKE_UNPLAYED_COLOR;

  useEffect(() => {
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

    const lineSpan = Math.max(600, nextLineTimeMs - lineTimeMs);

    const weights = hasMultipleLines ? lines!.map((l) => estimateLyricTimingWeight(l)) : [1];
    const totalWeight = Math.max(0.5, weights.reduce((acc, w) => acc + w, 0));
    const intervals: Array<{ start: number; span: number }> = [];
    let acc = 0;
    for (const w of weights) {
      const span = w / totalWeight;
      intervals.push({ start: acc, span: Math.max(1e-4, span) });
      acc += span;
    }

    const updateProgress = (state: { positionMs: number }) => {
      const pos = state.positionMs;
      const elapsed = pos - lineTimeMs;
      const totalProgress = Math.min(Math.max(elapsed / lineSpan, 0), 1);

      if (!hasMultipleLines) {
        const p = totalProgress * 100;
        applyLineKaraokeStyle(singleRef.current, p, accentColor, isDark);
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

    // 同步首帧样式，消除切行瞬间残留上一行渐变
    updateProgress({ positionMs: realtimeBus.positionMs });

    const unsubscribe = realtimeBus.subscribe(updateProgress);

    return unsubscribe;
  }, [lineTimeMs, nextLineTimeMs, accentColor, isDark, playedColor, isScrubbing, hasMultipleLines, lineCount, lines]);

  return (
    <span
      lang={lang}
      style={{
        wordBreak: "keep-all",
        overflowWrap: "break-word",
        ...(lang === "ja" ? { lineBreak: "strict" as any } : {}),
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
        <span ref={singleRef} className="block max-w-full text-center leading-snug break-words">{lines?.[0] ?? text}</span>
      )}
    </span>
  );
};

// 外层按 track.id 与内层滚动动画解耦，避免切歌过渡被行切换打断
const lyricStageVariants = {
  initial: (dir: string) => ({
    opacity: 0,
    x: dir === "next" ? 22 : dir === "prev" ? -22 : 0,
    scale: 0.98,
    filter: "blur(3px)",
  }),
  animate: {
    opacity: 1,
    x: 0,
    scale: 1,
    filter: "blur(0px)",
    transition: { type: "spring" as const, stiffness: 380, damping: 32, mass: 0.75 },
  },
  exit: (dir: string) => ({
    opacity: 0,
    x: dir === "next" ? -22 : dir === "prev" ? 22 : 0,
    scale: 0.98,
    filter: "blur(4px)",
    transition: { duration: 0.2, ease: "easeOut" as const },
  }),
};

const warpStageVariants = {
  initial: (dir: number) => ({
    opacity: 0,
    y: dir * 68,
  }),
  animate: {
    opacity: 1,
    y: 0,
    transition: { type: "spring" as const, stiffness: 360, damping: 36, mass: 0.8 },
  },
  exit: (dir: number) => ({
    opacity: 0,
    y: -dir * 54,
    transition: { duration: 0.16, ease: [0.22, 1, 0.36, 1] as const },
  }),
};

// 第 5 级为快滚离场缓冲槽，防止边缘行尚未淡出就被直接卸载闪消
export const BASE_STEP = [58, 54, 46, 40, 34];
export const SCALE_MAP: Record<number, number> = {
  0: 1.04,
  1: 0.82,
  2: 0.70,
  3: 0.62,
  4: 0.55,
  5: 0.50,
};
export const ROTATE_X_MAP: Record<number, number> = {
  0: 0,
  1: -6,
  2: -6,
  3: -6,
  4: -5,
  5: -5,
};
export const OPACITY_MAP: Record<number, number> = {
  0: 1.0,
  1: 0.78,
  2: 0.45,
  3: 0.20,
  4: 0,
  5: 0,
};

const NORMAL_OFFSETS = [-4, -3, -2, -1, 0, 1, 2, 3, 4];
const SCRUB_OFFSETS = [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5];

const EMPTY_INTERLUDE: InterludeStateInfo = {
  isInterlude: false,
  progress: 0,
  label: "",
  remainSec: 0,
  stage: 0,
  mode: "",
  placement: "",
  anchorLineIndex: -1,
  isEstimated: false,
};

// 实时声学微调阈值：抑制慢歌拖音提前弹胶囊与尾奏纯静音期间继续倒计时
const VOCAL_HOLD_ENERGY_THRESHOLD = 0.24;
const VOCAL_HOLD_MAX_DELAY_MS = 2200;
const OUTRO_SILENCE_PEAK_THRESHOLD = 0.015;
const OUTRO_SILENCE_HOLD_MS = 1400;

export const LyricsStage: React.FC<LyricsStageProps> = ({
  currentTrack,
  lyrics,
  durationMs,
  isPlaying,
  suspended = false,
  accentColor,
  isDark = false,
  idlePoetry,
  onSeek,
  onOpenSettingsLyrics,
  isLyricsLoading: propLyricsLoading,
  currentLyricIndex: externalLyricIndex,
}) => {
  const storeLyricsLoading = useLibraryStore((s) => s.isLyricsLoading);
  const isLyricsLoading = propLyricsLoading ?? storeLyricsLoading;
  const switchDirection = useLibraryStore((s) => s.switchDirection);
  const { t, locale } = useTranslation();

  const lyricStructure = useMemo(
    () => analyzeLyricStructure(lyrics, currentTrack, durationMs),
    [lyrics, currentTrack, durationMs]
  );

  const [internalLyricIndex, setInternalLyricIndex] = useState<number>(-1);
  const lyricIndexRef = useRef<number>(-1);
  const lastTrackedPosRef = useRef<number>(-1);

  const [interludeState, setInterludeState] = useState<InterludeStateInfo>(EMPTY_INTERLUDE);
  const lastInterludeKeyRef = useRef<string>("");
  const outroSilenceStartRef = useRef<number | null>(null);

  // 锁定跳播目标，避免后端 IPC 尚未回传新进度前视图闪回旧行
  const seekLockTargetRef = useRef<{ index: number; timeMs: number } | null>(null);
  const seekTimeoutRef = useRef<number | null>(null);

  const [isScrubbing, setIsScrubbing] = useState<boolean>(false);
  const [scrubIndex, setScrubIndex] = useState<number>(0);
  const [isSnappingBack, setIsSnappingBack] = useState<boolean>(false);
  const snapBackRafRef = useRef<number | null>(null);

  const wheelAccumRef = useRef<number>(0);
  const lastWheelTimeRef = useRef<number>(0);
  const lastWheelDeltaAbsRef = useRef<number>(0);
  const pendingWheelStepsRef = useRef<number>(0);
  const wheelRafRef = useRef<number | null>(null);
  const isPointerInsideRef = useRef<boolean>(false);
  const leaveTimerRef = useRef<number | null>(null);

  const stopSnapBackAnimation = () => {
    if (snapBackRafRef.current !== null) {
      cancelAnimationFrame(snapBackRafRef.current);
      snapBackRafRef.current = null;
    }
    setIsSnappingBack(false);
  };

  useEffect(() => {
    lastTrackedPosRef.current = -1;
    outroSilenceStartRef.current = null;

    const syncAtPosition = (
      state: Pick<RealtimeTelemetry, "positionMs" | "isPlaying" | "spectrum" | "spectrumLength">,
      force: boolean = false
    ) => {
      const pos = state.positionMs;
      if (!force && pos === lastTrackedPosRef.current) {
        return;
      }
      lastTrackedPosRef.current = pos;

      if (!lyrics || lyrics.length === 0) {
        if (lyricIndexRef.current !== -1) {
          lyricIndexRef.current = -1;
          setInternalLyricIndex(-1);
        }
        if (lastInterludeKeyRef.current !== "none") {
          lastInterludeKeyRef.current = "none";
          setInterludeState(EMPTY_INTERLUDE);
        }
        outroSilenceStartRef.current = null;
        return;
      }

      if (seekLockTargetRef.current) {
        const target = seekLockTargetRef.current;
        if (
          Math.abs(pos - target.timeMs) < 600 ||
          (pos >= target.timeMs && pos < target.timeMs + 3000)
        ) {
          seekLockTargetRef.current = null;
          if (seekTimeoutRef.current !== null) {
            clearTimeout(seekTimeoutRef.current);
            seekTimeoutRef.current = null;
          }
          setIsScrubbing(false);
        }
      }

      const idx = findLyricIndexAt(lyrics, pos);
      if (idx !== lyricIndexRef.current) {
        lyricIndexRef.current = idx;
        setInternalLyricIndex(idx);
      }

      let nextInterlude = resolveInterludeStateFromStructure(lyricStructure, pos);

      if (nextInterlude.isInterlude && state.isPlaying && state.spectrumLength > 0) {
        const { vocalMean, overallPeak } = computeVocalBandEnergy(
          state.spectrum,
          state.spectrumLength
        );
        const spanStartMs = nextInterlude.spanStartMs ?? pos;

        // 仅对字数估算起点启用人声延后保护，避免慢歌长拖音期间提前弹胶囊且不影响显式标记行
        if (
          nextInterlude.isEstimated &&
          (nextInterlude.mode === "gap" || nextInterlude.mode === "outro") &&
          pos - spanStartMs < VOCAL_HOLD_MAX_DELAY_MS &&
          vocalMean >= VOCAL_HOLD_ENERGY_THRESHOLD
        ) {
          nextInterlude = EMPTY_INTERLUDE;
        }

        // 音频末尾持续静音后提前收束尾奏胶囊，避免曲终淡出无声时仍在倒计时
        if (nextInterlude.isInterlude && nextInterlude.mode === "outro") {
          if (overallPeak < OUTRO_SILENCE_PEAK_THRESHOLD) {
            if (outroSilenceStartRef.current === null || pos < outroSilenceStartRef.current) {
              outroSilenceStartRef.current = pos;
            } else if (pos - outroSilenceStartRef.current >= OUTRO_SILENCE_HOLD_MS) {
              nextInterlude = EMPTY_INTERLUDE;
            }
          } else {
            outroSilenceStartRef.current = null;
          }
        } else {
          outroSilenceStartRef.current = null;
        }
      } else {
        outroSilenceStartRef.current = null;
      }

      if (nextInterlude.isInterlude) {
        const key = `${nextInterlude.mode}-${nextInterlude.remainSec}-${nextInterlude.stage}-${nextInterlude.anchorLineIndex ?? -1}`;
        if (key !== lastInterludeKeyRef.current) {
          lastInterludeKeyRef.current = key;
          setInterludeState(nextInterlude);
        }
      } else if (lastInterludeKeyRef.current !== "none") {
        lastInterludeKeyRef.current = "none";
        setInterludeState(nextInterlude);
      }
    };

    syncAtPosition(
      {
        positionMs: realtimeBus.positionMs,
        isPlaying: realtimeBus.isPlaying,
        spectrum: realtimeBus.spectrum,
        spectrumLength: realtimeBus.spectrumLength,
      },
      true
    );

    const unsubscribe = realtimeBus.subscribe((state) => {
      syncAtPosition(state, false);
    });

    return () => {
      unsubscribe();
      clearAllScrubTimers();
      stopSnapBackAnimation();
      if (wheelRafRef.current !== null) {
        cancelAnimationFrame(wheelRafRef.current);
        wheelRafRef.current = null;
      }
      pendingWheelStepsRef.current = 0;
      if (seekTimeoutRef.current !== null) clearTimeout(seekTimeoutRef.current);
    };
  }, [lyrics, lyricStructure]);

  const activeLyricIndex = useMemo(() => {
    if (externalLyricIndex !== undefined) {
      return externalLyricIndex;
    }
    if (!lyrics || lyrics.length === 0) {
      return 0;
    }
    if (
      interludeState.isInterlude &&
      interludeState.anchorLineIndex !== undefined &&
      interludeState.anchorLineIndex >= 0
    ) {
      return interludeState.anchorLineIndex;
    }
    if (internalLyricIndex < 0) {
      return 0;
    }
    if (
      lyricStructure.firstSingingIdx >= 0 &&
      internalLyricIndex < lyricStructure.firstSingingIdx
    ) {
      return internalLyricIndex;
    }
    const role = lyricStructure.roles[internalLyricIndex];
    if (role === "empty" || role === "metadata") {
      const prev = lyricStructure.prevSingingIdxByLine[internalLyricIndex];
      return prev >= 0 ? prev : Math.max(0, lyricStructure.firstSingingIdx);
    }
    return internalLyricIndex;
  }, [externalLyricIndex, lyrics, interludeState, lyricStructure, internalLyricIndex]);

  const activeLyricIndexRef = useRef<number>(activeLyricIndex);
  activeLyricIndexRef.current = activeLyricIndex;

  const lockedIndex = seekLockTargetRef.current ? seekLockTargetRef.current.index : null;
  const viewCenterIndex = isScrubbing
    ? scrubIndex
    : lockedIndex !== null
    ? lockedIndex
    : activeLyricIndex;

  useEffect(() => {
    if (!isScrubbing && !seekLockTargetRef.current && !isSnappingBack) {
      setScrubIndex(activeLyricIndex);
    }
  }, [activeLyricIndex, isScrubbing, isSnappingBack]);

  // 在渲染期同步计算跳播跨度，避免 useEffect 晚一帧触发整屏切换产生重影
  const prevCenterIndexRef = useRef<number>(viewCenterIndex);
  const epochRef = useRef<number>(0);
  const jumpDirRef = useRef<number>(1);
  const stepDeltaRef = useRef<number>(0);

  if (viewCenterIndex !== prevCenterIndexRef.current) {
    const delta = viewCenterIndex - prevCenterIndexRef.current;
    stepDeltaRef.current = delta;
    jumpDirRef.current = delta > 0 ? 1 : -1;
    if (Math.abs(delta) >= 5 && !isScrubbing && lockedIndex === null) {
      epochRef.current += 1;
    }
    prevCenterIndexRef.current = viewCenterIndex;
  }

  useEffect(() => {
    clearAllScrubTimers();
    stopSnapBackAnimation();
    if (wheelRafRef.current !== null) {
      cancelAnimationFrame(wheelRafRef.current);
      wheelRafRef.current = null;
    }
    if (seekTimeoutRef.current !== null) {
      clearTimeout(seekTimeoutRef.current);
      seekTimeoutRef.current = null;
    }
    epochRef.current = 0;
    prevCenterIndexRef.current = 0;
    jumpDirRef.current = 1;
    stepDeltaRef.current = 0;
    seekLockTargetRef.current = null;
    outroSilenceStartRef.current = null;
    pendingWheelStepsRef.current = 0;
    wheelAccumRef.current = 0;
    lastWheelDeltaAbsRef.current = 0;
    setIsScrubbing(false);
    setScrubIndex(0);
  }, [currentTrack?.id]);

  const clearAllScrubTimers = () => {
    if (leaveTimerRef.current !== null) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
  };

  // 交由统一弹簧动画归位，避免每帧 rAF 手动驱动 React 状态重渲染
  const triggerSnapBack = () => {
    stopSnapBackAnimation();
    setIsScrubbing(false);
    setScrubIndex(activeLyricIndexRef.current);
    stepDeltaRef.current = 0;
  };

  const startLeaveTimer = () => {
    if (leaveTimerRef.current !== null) {
      clearTimeout(leaveTimerRef.current);
    }
    leaveTimerRef.current = window.setTimeout(() => {
      if (!seekLockTargetRef.current && !isPointerInsideRef.current) {
        triggerSnapBack();
      }
      leaveTimerRef.current = null;
    }, 800);
  };

  const handlePointerEnter = () => {
    isPointerInsideRef.current = true;
    clearAllScrubTimers();
  };

  const handlePointerLeave = () => {
    isPointerInsideRef.current = false;
    if (isScrubbing && !seekLockTargetRef.current && !isSnappingBack) {
      startLeaveTimer();
    }
  };

  const handleWheel = (e: React.WheelEvent) => {
    if (!lyrics || lyrics.length === 0) return;
    if (e.deltaY === 0) return;

    stopSnapBackAnimation();

    // 能触发容器滚轮事件时指针必然位于歌词区域内，先取消移出回正，避免窗口刚聚焦未触发 pointerenter 时误回正
    isPointerInsideRef.current = true;
    clearAllScrubTimers();

    const now = performance.now();
    const dt = now - lastWheelTimeRef.current;
    if (dt > 260) {
      wheelAccumRef.current = 0;
      lastWheelDeltaAbsRef.current = 0;
    }
    lastWheelTimeRef.current = now;

    const absDeltaY = Math.abs(e.deltaY);
    const prevAbsDeltaY = lastWheelDeltaAbsRef.current;
    lastWheelDeltaAbsRef.current = absDeltaY;

    // Windows 鼠标滚轮单格像素值常见为 100~150px，若直接除以小阈值会导致每拨一格隔行跳 2 行；
    // 通过离散刻度特征与触控板连续惯性滑动分流，确保鼠标逐格精确选行且触控板仍可高速多步推进
    const isDiscreteWheelNotch =
      e.deltaMode !== 0 ||
      (e.deltaX === 0 &&
        absDeltaY >= 80 &&
        (dt > 35 || (prevAbsDeltaY > 0 && Math.abs(absDeltaY - prevAbsDeltaY) < 2)));

    let clampedSteps = 0;
    if (isDiscreteWheelNotch) {
      wheelAccumRef.current = 0;
      clampedSteps = Math.sign(e.deltaY);
    } else {
      // 方向反转时立刻清空反向余量，消除触控板来回微调时的响应滞后
      if (
        wheelAccumRef.current !== 0 &&
        Math.sign(e.deltaY) !== Math.sign(wheelAccumRef.current)
      ) {
        wheelAccumRef.current = e.deltaY;
      } else {
        wheelAccumRef.current += e.deltaY;
      }

      const TOUCHPAD_THRESHOLD = 55;
      if (Math.abs(wheelAccumRef.current) < TOUCHPAD_THRESHOLD) return;

      const rawSteps = Math.trunc(wheelAccumRef.current / TOUCHPAD_THRESHOLD);
      wheelAccumRef.current %= TOUCHPAD_THRESHOLD;
      clampedSteps = Math.max(-3, Math.min(3, rawSteps));
    }

    if (clampedSteps === 0) return;

    pendingWheelStepsRef.current += clampedSteps;

    // 按屏幕刷新率合批高频滚轮事件，避免 120Hz+ 触控板或高速连滚在单帧内反复触发 React diff
    if (wheelRafRef.current === null) {
      wheelRafRef.current = requestAnimationFrame(() => {
        wheelRafRef.current = null;
        const deltaSteps = Math.max(-4, Math.min(4, pendingWheelStepsRef.current));
        pendingWheelStepsRef.current = 0;
        if (deltaSteps === 0) return;

        seekLockTargetRef.current = null;
        if (seekTimeoutRef.current !== null) {
          clearTimeout(seekTimeoutRef.current);
          seekTimeoutRef.current = null;
        }

        setIsScrubbing(true);
        setScrubIndex((prev) => Math.min(Math.max(prev + deltaSteps, 0), lyrics.length - 1));

        if (!isPointerInsideRef.current) {
          startLeaveTimer();
        }
      });
    }
  };

  // 仅允许在寻轨静止状态下点击焦点行跳播，防止普通浏览或回正期间误触
  const handleFocusLineSeek = (timeMs: number, targetIdx: number, isFocusLine: boolean) => {
    if (!isScrubbing || isSnappingBack || !isFocusLine) {
      return;
    }

    stopSnapBackAnimation();

    seekLockTargetRef.current = { index: targetIdx, timeMs };
    setScrubIndex(targetIdx);
    prevCenterIndexRef.current = targetIdx;
    stepDeltaRef.current = 0;

    setIsScrubbing(false);
    clearAllScrubTimers();

    onSeek(timeMs);

    if (seekTimeoutRef.current !== null) {
      clearTimeout(seekTimeoutRef.current);
    }
    seekTimeoutRef.current = window.setTimeout(() => {
      seekLockTargetRef.current = null;
      seekTimeoutRef.current = null;
    }, 1200);
  };

  const isScrubIndicatorActive = isScrubbing && !isSnappingBack && !seekLockTargetRef.current;

  const stageContainerRef = useRef<HTMLDivElement>(null);
  const [availableWidth, setAvailableWidth] = useState<number>(() => {
    if (typeof window !== "undefined") {
      return Math.max(160, Math.floor(window.innerWidth - 608));
    }
    return 340;
  });

  useEffect(() => {
    const updateWidth = () => {
      // 扣除左侧唱机列与外层边距以防大字号焦点行溢出遮挡
      const winSafe = Math.max(160, Math.floor(window.innerWidth - 608));
      const stageRect = stageContainerRef.current?.getBoundingClientRect();
      const stageSafe = stageRect ? Math.max(160, Math.floor(stageRect.width - 96)) : winSafe;
      const finalWidth = Math.min(winSafe, stageSafe);

      setAvailableWidth((prev) => (Math.abs(prev - finalWidth) >= 2 ? finalWidth : prev));
    };

    updateWidth();
    window.addEventListener("resize", updateWidth);

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && stageContainerRef.current) {
      observer = new ResizeObserver(updateWidth);
      observer.observe(stageContainerRef.current);
    }

    return () => {
      window.removeEventListener("resize", updateWidth);
      if (observer) observer.disconnect();
    };
  }, []);

  const [fontVersion, setFontVersion] = useState(0);

  useEffect(() => {
    if (typeof document === "undefined" || !("fonts" in document)) return;
    let disposed = false;
    const handleFontsReady = () => {
      if (disposed) return;
      clearLyricMeasureCache();
      setFontVersion((v) => v + 1);
    };
    document.fonts.ready.then(handleFontsReady).catch(() => {});
    document.fonts.addEventListener("loadingdone", handleFontsReady);
    return () => {
      disposed = true;
      document.fonts.removeEventListener("loadingdone", handleFontsReady);
    };
  }, []);

  // 按焦点行 22px (scale 1.04) 统一折行并缓存，避免行切换为焦点时因字号变化产生重排跳变
  const getAuthoritativeWrap = useMemo(() => {
    const cache = new Map<string, ReturnType<typeof wrapLyricText>>();
    return (text: string) => {
      if (!text || isInstrumentalMarkerLine(text)) {
        return { lines: [text || ""], isWrapped: false, ratio: 1, width1: 0, width2: 0 };
      }
      const cached = cache.get(text);
      if (cached) return cached;
      const res = wrapLyricText(text, availableWidth, {
        fontFamily: LYRIC_SERIF_FONT_FAMILY,
        fontSize: 22,
        fontWeight: "bold",
        letterSpacingEm: 0.025,
        scale: 1.04,
        maxLines: 3,
      });
      cache.set(text, res);
      return res;
    };
  }, [availableWidth, fontVersion]);

  const centerLine = lyrics && lyrics[viewCenterIndex] ? lyrics[viewCenterIndex] : null;
  const centerWrapped = useMemo(() => {
    return centerLine
      ? getAuthoritativeWrap(centerLine.text)
      : { lines: [""], isWrapped: false, ratio: 1, width1: 0, width2: 0 };
  }, [centerLine, getAuthoritativeWrap]);

  const centerLineCount = Math.max(1, centerWrapped.lines.length);
  const h0 = centerLineCount * 32 + (centerLine?.translation ? 22 : 0);

  // 为固定在舞台中央的寻轨毛玻璃底托计算包围宽与高，避免随每行 DOM 销毁重建
  const centerCapsuleWidth = useMemo(() => {
    const transEstW = centerLine?.translation ? Math.min(availableWidth, centerLine.translation.length * 10.5) : 0;
    const textMaxW = Math.max(centerWrapped.width1 || 0, centerWrapped.width2 || 0, transEstW, 140);
    return Math.min(availableWidth + 44, Math.max(180, Math.ceil(textMaxW + 40)));
  }, [centerWrapped, centerLine?.translation, availableWidth]);
  const centerCapsuleHeight = Math.max(46, Math.round(h0 * 1.04 + 18));

  const prevLineObj = lyrics && viewCenterIndex > 0 ? lyrics[viewCenterIndex - 1] : null;
  const prevWrapped = useMemo(() => {
    return prevLineObj
      ? getAuthoritativeWrap(prevLineObj.text)
      : { lines: [""], isWrapped: false, ratio: 1, width1: 0, width2: 0 };
  }, [prevLineObj, getAuthoritativeWrap]);
  const prevLineCount = Math.max(1, prevWrapped.lines.length);
  const hPrev = prevLineCount * 26 + (prevLineObj?.translation ? 20 : 0);
  const hPrevHalf = hPrev / 2;

  const nextLineObj =
    lyrics && viewCenterIndex + 1 < lyrics.length ? lyrics[viewCenterIndex + 1] : null;
  const nextWrapped = useMemo(() => {
    return nextLineObj
      ? getAuthoritativeWrap(nextLineObj.text)
      : { lines: [""], isWrapped: false, ratio: 1, width1: 0, width2: 0 };
  }, [nextLineObj, getAuthoritativeWrap]);
  const nextLineCount = Math.max(1, nextWrapped.lines.length);
  const hNext = nextLineCount * 26 + (nextLineObj?.translation ? 20 : 0);
  const hNextHalf = hNext / 2;

  const capsulePlacement =
    interludeState.placement ||
    (interludeState.mode === "intro"
      ? "above"
      : interludeState.mode === "gap" || interludeState.mode === "outro"
      ? "below"
      : "in-place");

  const interludeCapsuleTargetY =
    capsulePlacement === "below" ? Math.round(h0 / 2 + 27) : Math.round(-h0 / 2 - 27);

  const targetYPrevInterlude = Math.round(interludeCapsuleTargetY - 27 - hPrevHalf);
  const targetYNextInterlude = Math.round(interludeCapsuleTargetY + 27 + hNextHalf);

  const maxOffset = isScrubbing ? 5 : 4;

  const computedTargetY = useMemo(() => {
    const yMap: Record<number, number> = { 0: 0 };
    if (!lyrics || lyrics.length === 0) return yMap;

    const getHalfExtra = (off: number) => {
      const idx = viewCenterIndex + off;
      if (idx < 0 || idx >= lyrics.length) return 0;
      const l = lyrics[idx];
      const wrap = getAuthoritativeWrap(l.text);
      const extraLines = Math.max(0, wrap.lines.length - 1);
      const hasTrans = Boolean(l.translation);
      const scale = SCALE_MAP[Math.abs(off)] || 0.55;
      const extraH = extraLines * 30 + (hasTrans ? 20 : 0);
      return extraH * scale * 0.46;
    };

    for (let k = 1; k <= maxOffset; k++) {
      const baseGap = BASE_STEP[k - 1] ?? 34;
      const halfPrev = getHalfExtra(k - 1);
      const halfCur = getHalfExtra(k);
      yMap[k] = yMap[k - 1] + baseGap + halfPrev + halfCur;
    }

    for (let k = -1; k >= -maxOffset; k--) {
      const baseGap = BASE_STEP[Math.abs(k) - 1] ?? 34;
      const halfNext = getHalfExtra(k + 1);
      const halfCur = getHalfExtra(k);
      yMap[k] = yMap[k + 1] - baseGap - halfNext - halfCur;
    }

    // 寻轨态上下拉开额外净距，为中央准星时间徽章与底托留白
    if (isScrubIndicatorActive) {
      for (let k = -maxOffset; k <= -1; k++) {
        yMap[k] -= 14;
      }
      for (let k = 1; k <= maxOffset; k++) {
        yMap[k] += 10;
      }
    }

    if (!isScrubbing && interludeState.isInterlude) {
      if (capsulePlacement === "above") {
        const deltaUp = targetYPrevInterlude - yMap[-1];
        for (let k = -1; k >= -maxOffset; k--) {
          yMap[k] += deltaUp;
        }
      } else if (capsulePlacement === "below") {
        const deltaDown = targetYNextInterlude - yMap[1];
        for (let k = 1; k <= maxOffset; k++) {
          yMap[k] += deltaDown;
        }
      }
    }

    return yMap;
  }, [
    lyrics,
    viewCenterIndex,
    getAuthoritativeWrap,
    isScrubIndicatorActive,
    isScrubbing,
    interludeState.isInterlude,
    capsulePlacement,
    targetYPrevInterlude,
    targetYNextInterlude,
    maxOffset,
  ]);

  const interludeDisplayLabel =
    interludeState.mode === "intro"
      ? t("lyrics.interludeIntro")
      : interludeState.mode === "outro"
      ? t("lyrics.interludeOutro")
      : t("lyrics.interludeGap");

  const renderInterludeCapsule = () => (
    <InterludeCapsule
      label={interludeDisplayLabel}
      progress={interludeState.progress}
      remainSec={interludeState.remainSec}
      isPlaying={isPlaying && !suspended}
      accentColor={accentColor}
      tone={isDark ? "dark" : "light"}
      className="z-20"
    />
  );

  const offsetsToRender = isScrubbing ? SCRUB_OFFSETS : NORMAL_OFFSETS;
  const capsuleEnterOffset = capsulePlacement === "below" ? -6 : 6;
  const capsuleExitOffset = capsulePlacement === "below" ? -4 : 4;
  const showCenterScrubReticle =
    isScrubIndicatorActive &&
    Boolean(centerLine) &&
    !isInstrumentalMarkerLine(centerLine?.text || "");

  return (
    <div
      style={{ perspective: 900 }}
      className="relative w-full h-full flex flex-col items-center justify-center select-none font-serif overflow-hidden cursor-default"
    >
      {/* 外层静态居中与内层 motion 隔离，防止居中 translateY 被 Framer Motion 覆写 */}
      <AnimatePresence>
        {!isScrubbing &&
          interludeState.isInterlude &&
          (capsulePlacement === "above" || capsulePlacement === "below") && (
            <div className="absolute top-1/2 left-0 right-0 -translate-y-1/2 flex justify-center pointer-events-none z-20">
              <motion.div
                key={`interlude-capsule-${capsulePlacement}-${interludeState.mode}`}
                initial={{
                  opacity: 0,
                  y: interludeCapsuleTargetY + capsuleEnterOffset,
                  scale: 0.94,
                }}
                animate={{ opacity: 1, y: interludeCapsuleTargetY, scale: 1 }}
                exit={{
                  opacity: 0,
                  y: interludeCapsuleTargetY + capsuleExitOffset,
                  scale: 0.95,
                  transition: { duration: 0.22, ease: "easeOut" },
                }}
                transition={{ type: "spring", stiffness: 380, damping: 28 }}
                style={{ transform: "none" }}
              >
                {renderInterludeCapsule()}
              </motion.div>
            </div>
          )}
      </AnimatePresence>

      <div
        ref={stageContainerRef}
        onWheel={handleWheel}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        className="relative w-full max-w-[920px] h-[360px] md:h-[420px] flex items-center justify-center pointer-events-auto"
      >
        {/* 将寻轨毛玻璃准星固定在舞台中心，避免快滚切行时反复挂载卸载 backdrop-filter 导致掉帧闪烁 */}
        <AnimatePresence>
          {showCenterScrubReticle && centerLine && (
            <div className="absolute top-1/2 left-0 right-0 -translate-y-1/2 flex items-center justify-center pointer-events-none z-0">
              <motion.div
                key="stage-scrub-reticle"
                initial={{ opacity: 0, scale: 0.95 }}
                animate={{
                  opacity: 1,
                  scale: 1,
                  width: centerCapsuleWidth,
                  height: centerCapsuleHeight,
                }}
                exit={{
                  opacity: 0,
                  scale: 0.97,
                  transition: { duration: 0.16, ease: [0.22, 1, 0.36, 1] },
                }}
                transition={{ type: "spring", stiffness: 460, damping: 34, mass: 0.7 }}
                className="relative rounded-2xl flex items-center justify-center"
                style={{
                  background: isDark
                    ? "linear-gradient(135deg, rgba(24, 31, 48, 0.62) 0%, color-mix(in srgb, var(--ambient-glow, rgba(99, 102, 241, 0.24)) 22%, rgba(15, 23, 42, 0.50)) 100%)"
                    : "linear-gradient(135deg, rgba(255, 255, 255, 0.55) 0%, color-mix(in srgb, var(--ambient-glow, rgba(99, 102, 241, 0.2)) 20%, rgba(255, 255, 255, 0.45)) 100%)",
                  backdropFilter: "blur(12px) saturate(160%)",
                  WebkitBackdropFilter: "blur(12px) saturate(160%)",
                  border: isDark
                    ? "1px solid color-mix(in srgb, var(--ambient-accent, #6366f1) 20%, rgba(255, 255, 255, 0.14))"
                    : "1px solid color-mix(in srgb, var(--ambient-accent, #6366f1) 12%, rgba(255, 255, 255, 0.65))",
                  boxShadow: isDark
                    ? "inset 0 1px 0.5px rgba(255, 255, 255, 0.12), 0 4px 14px -2px rgba(0, 0, 0, 0.40)"
                    : "inset 0 1px 0.5px rgba(255, 255, 255, 0.8), 0 3px 12px -2px color-mix(in srgb, var(--ambient-accent, rgba(15, 23, 42, 0.08)) 10%, transparent)",
                }}
              >
                <div className="absolute bottom-full mb-1.5 left-1/2 -translate-x-1/2 flex items-center justify-center pointer-events-none whitespace-nowrap z-20">
                  <div
                    className="w-10 sm:w-16 h-[1px]"
                    style={{
                      background:
                        "linear-gradient(90deg, transparent 0%, color-mix(in srgb, var(--ambient-accent, #6366f1) 22%, transparent) 100%)",
                    }}
                  />
                  <div
                    style={{
                      background: isDark
                        ? "linear-gradient(135deg, rgba(22, 29, 45, 0.88) 0%, hsla(var(--ambient-hue, 38), calc(26% * var(--ambient-sat, 1)), 16%, 0.84) 100%)"
                        : "linear-gradient(135deg, rgba(255, 255, 255, 0.88) 0%, hsla(var(--ambient-hue, 38), calc(34% * var(--ambient-sat, 1)), 94%, 0.78) 100%)",
                      backdropFilter: "blur(20px) saturate(180%)",
                      WebkitBackdropFilter: "blur(20px) saturate(180%)",
                      border: isDark
                        ? "1px solid rgba(255, 255, 255, 0.16)"
                        : "1px solid rgba(255, 255, 255, 0.9)",
                      boxShadow: isDark
                        ? "inset 0 1px 0.5px rgba(255, 255, 255, 0.14), inset 0 -1px 1px rgba(0, 0, 0, 0.28), 0 4px 12px -2px rgba(0, 0, 0, 0.42)"
                        : "inset 0 1px 0.5px rgba(255, 255, 255, 0.95), inset 0 -1px 1px rgba(15, 23, 42, 0.03), 0 3px 10px -2px rgba(15, 23, 42, 0.08), 0 0 0 0.5px rgba(15, 23, 42, 0.06)",
                    }}
                    className="h-[22px] px-2.5 mx-1 rounded-full flex items-center justify-center select-none"
                  >
                    <span
                      className="font-sans font-semibold text-[10.5px] tabular-nums tracking-wider leading-none"
                      style={{ color: accentColor }}
                    >
                      {formatSeekTime(centerLine.time_ms)}
                    </span>
                  </div>
                  <div
                    className="w-10 sm:w-16 h-[1px]"
                    style={{
                      background:
                        "linear-gradient(90deg, color-mix(in srgb, var(--ambient-accent, #6366f1) 22%, transparent) 0%, transparent 100%)",
                    }}
                  />
                </div>
              </motion.div>
            </div>
          )}
        </AnimatePresence>

        <AnimatePresence mode="popLayout" custom={switchDirection} initial={false}>
          {!currentTrack ? (
            <motion.div
              key="stage-idle-poetry"
              custom={switchDirection}
              variants={lyricStageVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              className="relative w-full h-full flex flex-col items-center justify-center text-center select-none font-serif px-8 pointer-events-none"
            >
              <div className="flex flex-col items-center justify-center max-w-lg space-y-4">
                <span className="text-xl md:text-2xl font-serif text-slate-800 dark:text-[#F1F5F9] tracking-wide leading-relaxed">
                  {idlePoetry.focusLine}
                </span>
                {idlePoetry.focusTrans && (
                  <span className="text-sm font-sans text-slate-400 dark:text-[#94A3B8] tracking-wider">
                    {idlePoetry.focusTrans}
                  </span>
                )}
                <div className="pt-2 flex items-center gap-2 text-xs font-sans text-slate-400 dark:text-[#94A3B8] italic">
                  <span>——</span>
                  <span>{idlePoetry.author}</span>
                </div>
              </div>
            </motion.div>
          ) : lyrics.length === 0 ? (
            <motion.div
              key={`no-lyrics-${currentTrack.id}`}
              custom={switchDirection}
              variants={lyricStageVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              className="relative w-full h-full flex flex-col items-center justify-center text-center select-none font-sans px-8 pointer-events-auto"
            >
              <div className="flex flex-col items-center max-w-md">
                <p className="text-2xl font-serif font-bold text-slate-800 dark:text-[#F1F5F9] tracking-wide mb-2">
                  {localizeTrackMetaField(currentTrack.title, "title", locale)}
                </p>
                <p className="text-sm text-slate-500 dark:text-[#94A3B8] font-sans mb-6">
                  {localizeTrackMetaField(currentTrack.artist, "artist", locale)} · {localizeTrackMetaField(currentTrack.album, "album", locale)}
                </p>
                {!isLyricsLoading && (
                  <div className="p-4 rounded-2xl bg-white/70 dark:bg-[#131926]/75 border border-white/60 dark:border-white/[0.10] shadow-sm dark:shadow-[0_4px_16px_rgba(0,0,0,0.3)] flex flex-col items-center gap-3">
                    <span className="text-xs text-slate-400 dark:text-[#94A3B8]">
                      {t("lyrics.noLyrics")}
                    </span>
                    {onOpenSettingsLyrics && (
                      <button
                        type="button"
                        onClick={onOpenSettingsLyrics}
                        className="quartz-btn-secondary quartz-btn-capsule px-4 py-1.5 text-xs"
                      >
                        {t("lyrics.goMatchLyrics")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </motion.div>
          ) : (
            <motion.div
              key={`lyric-track-stage-${currentTrack.id}`}
              custom={switchDirection}
              variants={lyricStageVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              className="relative w-full h-full flex items-center justify-center pointer-events-none"
            >
              <AnimatePresence mode="popLayout" custom={jumpDirRef.current} initial={false}>
                <motion.div
                  key={`lyric-epoch-${epochRef.current}`}
                  custom={jumpDirRef.current}
                  variants={warpStageVariants}
                  initial="initial"
                  animate="animate"
                  exit="exit"
                  style={{ position: "absolute", width: "100%", height: "100%" }}
                  className="flex items-center justify-center pointer-events-none"
                >
                  {offsetsToRender.map((offset) => {
                    const targetIdx = viewCenterIndex + offset;
                    if (targetIdx < 0 || targetIdx >= lyrics.length) {
                      return null;
                    }

                    const line = lyrics[targetIdx];
                    const isFocus = offset === 0;
                    const isMarker = isInstrumentalMarkerLine(line.text);
                    const isJa = isJapaneseText(line.text);

                    const nextLineTime =
                      targetIdx + 1 < lyrics.length
                        ? lyrics[targetIdx + 1].time_ms
                        : durationMs > 0
                        ? durationMs
                        : line.time_ms + 5000;

                    const targetY = computedTargetY[offset] ?? 0;
                    const targetScale = SCALE_MAP[Math.abs(offset)] || 1.0;
                    const targetRotateX =
                      offset > 0 ? (ROTATE_X_MAP[offset] || 0) : -(ROTATE_X_MAP[Math.abs(offset)] || 0);
                    const targetOpacity = OPACITY_MAP[Math.abs(offset)] ?? 1.0;
                    const targetBlur = isScrubbing
                      ? 0
                      : Math.abs(offset) === 2
                      ? 0.6
                      : Math.abs(offset) === 3
                      ? 1.2
                      : Math.abs(offset) >= 4
                      ? 2.0
                      : 0;

                    // 仅自然单步推进时启用多米诺级联延迟，避免寻轨与跳转时各行错位滞后
                    const isSingleStepAdvance = stepDeltaRef.current === 1 && !isScrubbing && lockedIndex === null;
                    const cascadeDelay = isSingleStepAdvance ? Math.max(0, (offset + 1) * 0.02) : 0;

                    const entryDelta = stepDeltaRef.current;
                    const initialY =
                      entryDelta !== 0 && Math.abs(entryDelta) <= 4
                        ? targetY + Math.sign(entryDelta) * 44
                        : targetY;

                    // 寻轨态跳过 filter 模糊插值并显式归零弹簧初速度，防止 Framer Motion 继承残余负速度尖峰导致反转滚动时首帧反向瞬移
                    const initialFilter = isScrubbing ? "none" : "blur(2px)";
                    const animateFilter = targetBlur > 0 ? `blur(${targetBlur}px)` : "none";
                    const lineTransition = isScrubbing
                      ? {
                          type: "spring" as const,
                          stiffness: 520,
                          damping: 42,
                          mass: 0.6,
                          velocity: 0,
                          delay: 0,
                        }
                      : {
                          type: "spring" as const,
                          stiffness: 380,
                          damping: 36,
                          mass: 0.8,
                          velocity: 0,
                          delay: cascadeDelay,
                        };

                    return (
                      <div
                        key={`lyric-anchor-${targetIdx}`}
                        className="absolute top-1/2 left-0 right-0 -translate-y-1/2 flex items-center justify-center pointer-events-none w-full"
                      >
                        <motion.div
                          key={`lyric-line-${targetIdx}`}
                          initial={{
                            y: initialY,
                            scale: targetScale,
                            rotateX: targetRotateX,
                            opacity: 0,
                            filter: initialFilter,
                          }}
                          animate={{
                            y: targetY,
                            scale: targetScale,
                            rotateX: targetRotateX,
                            opacity: targetOpacity,
                            filter: animateFilter,
                          }}
                          transition={lineTransition}
                          style={{
                            transformOrigin: "center center",
                          }}
                          onClick={() => handleFocusLineSeek(line.time_ms, targetIdx, isFocus)}
                          className={`pointer-events-auto group flex flex-col items-center justify-center text-center py-1 px-6 w-full cursor-default ${
                            isFocus ? "z-10" : "z-0"
                          }`}
                        >
                          {isFocus &&
                          !isScrubbing &&
                          interludeState.isInterlude &&
                          interludeState.mode === "marker-line" ? (
                            renderInterludeCapsule()
                          ) : isMarker ? (
                            <span className="text-slate-400/60 dark:text-slate-500/70 tracking-[0.3em] font-sans text-xs select-none py-1">
                              · · ·
                            </span>
                          ) : (
                            (() => {
                              const lineWrapped = getAuthoritativeWrap(line.text);
                              const isThisLineWrapped = lineWrapped.lines.length > 1;
                              // 寻轨态下不挂载 KaraokeFocusText，避免快滚时高频注册/销毁 store 订阅
                              const shouldMountKaraoke = isFocus && !isScrubIndicatorActive;

                              return (
                                <div className="relative inline-flex flex-col items-center px-4 py-1.5 rounded-2xl group/lyric mx-auto w-fit">
                                  {shouldMountKaraoke ? (
                                    <KaraokeFocusText
                                      text={line.text}
                                      lines={lineWrapped.lines}
                                      lineTimeMs={line.time_ms}
                                      nextLineTimeMs={nextLineTime}
                                      accentColor={accentColor}
                                      isDark={isDark}
                                      isScrubbing={false}
                                      lang={isJa ? "ja" : undefined}
                                      className="relative z-10 text-xl md:text-[22px] font-bold text-[#0F172A] dark:text-slate-100"
                                    />
                                  ) : (
                                    <span
                                      lang={isJa ? "ja" : undefined}
                                      style={{
                                        wordBreak: "keep-all",
                                        overflowWrap: "break-word",
                                        ...(isJa ? { lineBreak: "strict" as any } : {}),
                                      }}
                                      className={`relative z-10 inline-block text-center transition-colors duration-150 leading-snug tracking-wide text-xl md:text-[22px] ${
                                        isFocus
                                          ? "font-bold text-[#0F172A] dark:text-slate-100"
                                          : Math.abs(offset) === 1
                                          ? "font-medium text-[#1E293B] dark:text-slate-200"
                                          : "font-normal text-slate-500 dark:text-slate-400"
                                      }`}
                                    >
                                      {isThisLineWrapped ? (
                                        <span className="flex flex-col items-center max-w-full">
                                          {lineWrapped.lines.map((subLine, idx) => (
                                            <span key={idx} className="block whitespace-nowrap max-w-full leading-snug">
                                              {subLine}
                                            </span>
                                          ))}
                                        </span>
                                      ) : (
                                        <span className="block max-w-full text-center leading-snug break-words">{lineWrapped.lines[0]}</span>
                                      )}
                                    </span>
                                  )}

                                  {line.translation && (
                                    <span
                                      lang={isJapaneseText(line.translation) ? "ja" : undefined}
                                      style={{
                                        textWrap: "pretty" as any,
                                        wordBreak: "normal",
                                      }}
                                      className={`relative z-10 mt-1 font-sans text-xs tracking-wider break-words [overflow-wrap:break-word] transition-opacity duration-150 ${
                                        isFocus
                                          ? "text-slate-600 dark:text-slate-300 opacity-90"
                                          : "text-slate-400 dark:text-slate-500 opacity-70"
                                      }`}
                                    >
                                      {line.translation}
                                    </span>
                                  )}
                                </div>
                              );
                            })()
                          )}
                        </motion.div>
                      </div>
                    );
                  })}
                </motion.div>
              </AnimatePresence>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
};
