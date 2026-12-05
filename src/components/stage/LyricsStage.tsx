import React, { useState, useEffect, useRef, useMemo } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Track, LyricLine } from "../../types/library";
import { PoetryQuote } from "../../utils/poetryQuotes";
import { usePlayerStore } from "../../stores/usePlayerStore";
import { useLibraryStore } from "../../stores/useLibraryStore";
import {
  clearLyricMeasureCache,
  estimateLyricTimingWeight,
  LYRIC_SERIF_FONT_FAMILY,
  wrapLyricText,
} from "../../utils/lyricWrap";
import {
  analyzeLyricStructure,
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
  /** 向后兼容可选参数：由外部直接覆写当前高亮歌词索引 */
  currentLyricIndex?: number;
  /** 向后兼容可选参数：保留旧签名，组件内部直接订阅播放进度 */
  positionMs?: number;
}

function formatSeekTime(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
}

// 焦点行逐字进度染色文本：通过 usePlayerStore.subscribe 直写 DOM，绕过 React 重渲染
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
    // 仅在滚轮寻轨预览时清除卡拉 OK 渐变；暂停态仍按当前播放进度冻结染色，与桌面/任务栏歌词保持一致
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

    // 多行模式下按音节时长权重分配各行接力时间区间 [startFrac, endFrac]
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

    // 立即执行一次同步刷新，消除切行帧延迟与旧样式残留
    updateProgress(usePlayerStore.getState());

    const unsubscribe = usePlayerStore.subscribe(updateProgress);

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

// 外层按 track.id 切换，内层按 targetIdx 滚动，避免切歌与滚动动画耦合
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

// 9 行歌词舞台各槽位（offset 0..4）的基准垂直步进、缩放、倾角与透明度
export const BASE_STEP = [58, 54, 46, 40];
export const SCALE_MAP: Record<number, number> = {
  0: 1.04,
  1: 0.82,
  2: 0.70,
  3: 0.62,
  4: 0.55,
};
export const ROTATE_X_MAP: Record<number, number> = {
  0: 0,
  1: -6,
  2: -6,
  3: -6,
  4: -5,
};
export const OPACITY_MAP: Record<number, number> = {
  0: 1.0,
  1: 0.78,
  2: 0.45,
  3: 0.20,
  4: 0,
};

/** 主窗口滚动歌词舞台：负责 9 行歌词布局、逐字进度直写、滚轮寻轨及前/间/尾奏胶囊避让。 */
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

  const [interludeState, setInterludeState] = useState<InterludeStateInfo>({
    isInterlude: false,
    progress: 0,
    label: "",
    remainSec: 0,
    stage: 0,
    mode: "",
    placement: "",
    anchorLineIndex: -1,
  });
  const lastInterludeKeyRef = useRef<string>("");

  // 锁定点击跳播目标，避免 IPC 返回前视图闪回旧行
  const seekLockTargetRef = useRef<{ index: number; timeMs: number } | null>(null);
  const seekTimeoutRef = useRef<number | null>(null);

  const [isScrubbing, setIsScrubbing] = useState<boolean>(false);
  const [scrubIndex, setScrubIndex] = useState<number>(0);
  const [isSnappingBack, setIsSnappingBack] = useState<boolean>(false);
  const snapBackRafRef = useRef<number | null>(null);

  const wheelAccumRef = useRef<number>(0);
  const lastWheelTimeRef = useRef<number>(0);
  const isPointerInsideRef = useRef<boolean>(false);
  const scrubIdleTimerRef = useRef<number | null>(null);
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

    const syncAtPosition = (pos: number, force: boolean = false) => {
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
          setInterludeState({
            isInterlude: false,
            progress: 0,
            label: "",
            remainSec: 0,
            stage: 0,
            mode: "",
            placement: "",
            anchorLineIndex: -1,
          });
        }
        return;
      }

      // 实际播放进度抵达目标区间（±600ms 或已越过目标点 3s 内）时释放 seek 锁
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

      const nextInterlude = resolveInterludeStateFromStructure(lyricStructure, pos);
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

    syncAtPosition(usePlayerStore.getState().positionMs, true);

    const unsubscribe = usePlayerStore.subscribe((state) => {
      syncAtPosition(state.positionMs, false);
    });

    return () => {
      unsubscribe();
      clearAllScrubTimers();
      stopSnapBackAnimation();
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

  // 渲染期同步检测跨行跳播，避免 useEffect 延迟一帧产生重影
  const prevCenterIndexRef = useRef<number>(viewCenterIndex);
  const epochRef = useRef<number>(0);
  const jumpDirRef = useRef<number>(1);
  const stepDeltaRef = useRef<number>(0);

  if (viewCenterIndex !== prevCenterIndexRef.current) {
    const delta = viewCenterIndex - prevCenterIndexRef.current;
    stepDeltaRef.current = delta;
    jumpDirRef.current = delta > 0 ? 1 : -1;
    // 非寻轨/非锁定时跨度 >= 5 行，递增 epoch 触发整屏切换过渡
    if (Math.abs(delta) >= 5 && !isScrubbing && lockedIndex === null) {
      epochRef.current += 1;
    }
    prevCenterIndexRef.current = viewCenterIndex;
  }

  useEffect(() => {
    epochRef.current = 0;
    prevCenterIndexRef.current = 0;
    jumpDirRef.current = 1;
    stepDeltaRef.current = 0;
    seekLockTargetRef.current = null;
    setIsScrubbing(false);
    setScrubIndex(0);
  }, [currentTrack?.id]);

  const clearAllScrubTimers = () => {
    if (scrubIdleTimerRef.current !== null) {
      clearTimeout(scrubIdleTimerRef.current);
      scrubIdleTimerRef.current = null;
    }
    if (leaveTimerRef.current !== null) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
  };

  // 退出寻轨态并交由统一弹簧动画归位，避免每帧 rAF 循环重渲染
  const triggerSnapBack = () => {
    stopSnapBackAnimation();
    if (isScrubbing) {
      setIsScrubbing(false);
      setScrubIndex(activeLyricIndex);
      stepDeltaRef.current = 0;
    }
  };

  const resetScrubIdleTimer = () => {
    clearAllScrubTimers();
    scrubIdleTimerRef.current = window.setTimeout(() => {
      if (!seekLockTargetRef.current) {
        triggerSnapBack();
      }
      scrubIdleTimerRef.current = null;
    }, 2500);
  };

  const startLeaveTimer = () => {
    if (leaveTimerRef.current !== null) {
      clearTimeout(leaveTimerRef.current);
    }
    leaveTimerRef.current = window.setTimeout(() => {
      if (!seekLockTargetRef.current) {
        triggerSnapBack();
      }
      leaveTimerRef.current = null;
    }, 800);
  };

  const handlePointerEnter = () => {
    isPointerInsideRef.current = true;
    if (leaveTimerRef.current !== null) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    // 回正期间指针移入不打断归位，仅在正常寻轨态重置 2500ms 闲置计时
    if (isScrubbing && !isSnappingBack && !seekLockTargetRef.current) {
      resetScrubIdleTimer();
    }
  };

  const handlePointerLeave = () => {
    isPointerInsideRef.current = false;
    if (isScrubbing && !seekLockTargetRef.current && !isSnappingBack) {
      startLeaveTimer();
    }
  };

  const handleWheel = (e: React.WheelEvent) => {
    if (!lyrics || lyrics.length === 0) return;

    stopSnapBackAnimation();

    const now = performance.now();
    if (now - lastWheelTimeRef.current > 260) {
      wheelAccumRef.current = 0;
    }
    lastWheelTimeRef.current = now;

    // 滚动方向反转时清空反向累积值，避免反向滚动响应滞后
    if (wheelAccumRef.current !== 0 && Math.sign(e.deltaY) !== Math.sign(wheelAccumRef.current)) {
      wheelAccumRef.current = e.deltaY;
    } else {
      wheelAccumRef.current += e.deltaY;
    }

    // 累积阈值（px），抑制高精度触控板高频连续跳行
    const THRESHOLD = 65;

    if (Math.abs(wheelAccumRef.current) >= THRESHOLD) {
      const step = wheelAccumRef.current > 0 ? 1 : -1;
      wheelAccumRef.current = 0;

      seekLockTargetRef.current = null;
      if (seekTimeoutRef.current !== null) {
        clearTimeout(seekTimeoutRef.current);
        seekTimeoutRef.current = null;
      }

      setIsScrubbing(true);
      setScrubIndex((prev) => Math.min(Math.max(prev + step, 0), lyrics.length - 1));

      if (!isPointerInsideRef.current) {
        startLeaveTimer();
      } else {
        resetScrubIdleTimer();
      }
    }
  };

  // 防误触约束：仅在寻轨态且非回正期间点击焦点行时允许触发跳转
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

    // 1200ms 内未收到播放进度接管则强制释放 seek 锁
    if (seekTimeoutRef.current !== null) {
      clearTimeout(seekTimeoutRef.current);
    }
    seekTimeoutRef.current = window.setTimeout(() => {
      seekLockTargetRef.current = null;
      seekTimeoutRef.current = null;
    }, 1200);
  };

  // 回正或点击锁定期间提前隐藏寻轨指示器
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
      // 安全宽度推导：视口宽减去唱机列(380) + 外层内边距(108) + 列间距(36) + 窗口边距(20) + 留白缓冲(64)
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

  // 统一按焦点行 22px (scale 1.04) 预计算最多 3 行折行并缓存，避免滚动切换焦点时重排跳变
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
    return centerLine ? getAuthoritativeWrap(centerLine.text) : { lines: [""], isWrapped: false, ratio: 1, width1: 0, width2: 0 };
  }, [centerLine, getAuthoritativeWrap]);

  // 焦点行纯文本渲染高度 H0 (每行 32px；双语翻译 22px)
  const centerLineCount = Math.max(1, centerWrapped.lines.length);
  const h0 = centerLineCount * 32 + (centerLine?.translation ? 22 : 0);

  const prevLineObj = lyrics && viewCenterIndex > 0 ? lyrics[viewCenterIndex - 1] : null;
  const prevWrapped = useMemo(() => {
    return prevLineObj ? getAuthoritativeWrap(prevLineObj.text) : { lines: [""], isWrapped: false, ratio: 1, width1: 0, width2: 0 };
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

  // 胶囊中心 Y：前奏置于焦点行上方 (-h0/2 - 27)，间奏/尾奏置于下方 (+h0/2 + 27)，与文本保持 14px 净距
  const interludeCapsuleTargetY =
    capsulePlacement === "below" ? Math.round(h0 / 2 + 27) : Math.round(-h0 / 2 - 27);

  // 上一行（offset -1）与下一行（offset +1）的对称避让目标 Y
  const targetYPrevInterlude = Math.round(interludeCapsuleTargetY - 27 - hPrevHalf);
  const targetYNextInterlude = Math.round(interludeCapsuleTargetY + 27 + hNextHalf);

  // 基于逐行累计半高模型计算各槽位 targetY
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
      const scale = SCALE_MAP[Math.abs(off)] || 0.6;
      const extraH = extraLines * 30 + (hasTrans ? 20 : 0);
      return extraH * scale * 0.46;
    };

    for (let k = 1; k <= 4; k++) {
      const baseGap = BASE_STEP[k - 1];
      const halfPrev = getHalfExtra(k - 1);
      const halfCur = getHalfExtra(k);
      yMap[k] = yMap[k - 1] + baseGap + halfPrev + halfCur;
    }

    for (let k = -1; k >= -4; k--) {
      const baseGap = BASE_STEP[Math.abs(k) - 1];
      const halfNext = getHalfExtra(k + 1);
      const halfCur = getHalfExtra(k);
      yMap[k] = yMap[k + 1] - baseGap - halfNext - halfCur;
    }

    // 寻轨态上下分别扩展 14px / 10px 间距，为焦点时间徽章与胶囊留白
    if (isScrubIndicatorActive) {
      for (let k = -4; k <= -1; k++) {
        yMap[k] -= 14;
      }
      for (let k = 1; k <= 4; k++) {
        yMap[k] += 10;
      }
    }

    // 间奏胶囊避让：前奏向上推开 offset -1..-4，间奏/尾奏向下推开 offset +1..+4
    if (!isScrubbing && interludeState.isInterlude) {
      if (capsulePlacement === "above") {
        const deltaUp = targetYPrevInterlude - yMap[-1];
        for (let k = -1; k >= -4; k--) {
          yMap[k] += deltaUp;
        }
      } else if (capsulePlacement === "below") {
        const deltaDown = targetYNextInterlude - yMap[1];
        for (let k = 1; k <= 4; k++) {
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

  const OFFSETS = [-4, -3, -2, -1, 0, 1, 2, 3, 4];
  const capsuleEnterOffset = capsulePlacement === "below" ? -6 : 6;
  const capsuleExitOffset = capsulePlacement === "below" ? -4 : 4;

  return (
    <div
      style={{ perspective: 900 }}
      className="relative w-full h-full flex flex-col items-center justify-center select-none font-serif overflow-hidden cursor-default"
    >
      {/* 外层 CSS 居中锚点与内层 motion 分离，避免居中 transform 被覆写 */}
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
                  {OFFSETS.map((offset) => {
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

                    // 仅单步自然推进且非寻轨时启用级联延迟，跳转/寻轨/回正时清零以同步对齐
                    const isSingleStepAdvance = stepDeltaRef.current === 1 && !isScrubbing && lockedIndex === null;
                    const cascadeDelay = isSingleStepAdvance ? Math.max(0, (offset + 1) * 0.02) : 0;

                    // 小跨度滚动（<=4 行）时按移动方向偏移 44px 入场
                    const entryDelta = stepDeltaRef.current;
                    const initialY =
                      entryDelta !== 0 && Math.abs(entryDelta) <= 4
                        ? targetY + Math.sign(entryDelta) * 44
                        : targetY;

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
                            filter: "blur(2px)",
                          }}
                          animate={{
                            y: targetY,
                            scale: targetScale,
                            rotateX: targetRotateX,
                            opacity: targetOpacity,
                            filter: `blur(${targetBlur}px)`,
                          }}
                          transition={{
                            type: "spring",
                            stiffness: 380,
                            damping: 36,
                            mass: 0.8,
                            delay: cascadeDelay,
                          }}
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
                            /* 非焦点空标记行使用占位符，避免视觉空白断层 */
                            <span className="text-slate-400/60 dark:text-slate-500/70 tracking-[0.3em] font-sans text-xs select-none py-1">
                              · · ·
                            </span>
                          ) : (
                            (() => {
                              const lineWrapped = getAuthoritativeWrap(line.text);
                              const isThisLineWrapped = lineWrapped.lines.length > 1;

                              return (
                                <div className="relative inline-flex flex-col items-center px-4 py-1.5 rounded-2xl group/lyric mx-auto w-fit">
                                  {/* 外层静态水平居中与内层动画解耦，避免居中 transform 冲突 */}
                                  <AnimatePresence>
                                    {isScrubIndicatorActive && isFocus && (
                                      <div className="absolute bottom-full mb-1 left-1/2 -translate-x-1/2 flex items-center justify-center pointer-events-none whitespace-nowrap z-20">
                                        <motion.div
                                          initial={{ opacity: 0, y: 3, scale: 0.94 }}
                                          animate={{ opacity: 1, y: 0, scale: 1 }}
                                          exit={{
                                            opacity: 0,
                                            y: 3,
                                            scale: 0.94,
                                            transition: { duration: 0.16, ease: [0.22, 1, 0.36, 1] },
                                          }}
                                          transition={{ type: "spring", stiffness: 420, damping: 28 }}
                                          className="flex items-center justify-center"
                                        >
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
                                              {formatSeekTime(line.time_ms)}
                                            </span>
                                          </div>

                                          <div
                                            className="w-10 sm:w-16 h-[1px]"
                                            style={{
                                              background:
                                                "linear-gradient(90deg, color-mix(in srgb, var(--ambient-accent, #6366f1) 22%, transparent) 0%, transparent 100%)",
                                            }}
                                          />
                                        </motion.div>
                                      </div>
                                    )}
                                  </AnimatePresence>

                                  <AnimatePresence>
                                    {isScrubIndicatorActive && isFocus && (
                                      <motion.div
                                        key="focus-glow-capsule"
                                        initial={{ opacity: 0, scale: 0.94 }}
                                        animate={{ opacity: 1, scale: 1 }}
                                        exit={{
                                          opacity: 0,
                                          scale: 0.97,
                                          transition: { duration: 0.18, ease: [0.22, 1, 0.36, 1] },
                                        }}
                                        transition={{ type: "spring", stiffness: 420, damping: 28 }}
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
                                        className="absolute inset-0 rounded-2xl pointer-events-none"
                                      />
                                    )}
                                  </AnimatePresence>

                                  {/* 焦点行始终挂载 KaraokeFocusText 以维持 DOM 稳定 */}
                                  {isFocus ? (
                                    <KaraokeFocusText
                                      text={line.text}
                                      lines={lineWrapped.lines}
                                      lineTimeMs={line.time_ms}
                                      nextLineTimeMs={nextLineTime}
                                      accentColor={accentColor}
                                      isDark={isDark}
                                      isScrubbing={isScrubIndicatorActive}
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
                                        Math.abs(offset) === 1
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
