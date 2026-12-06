import React, { useRef, useState, useEffect, useLayoutEffect, useCallback, useMemo } from "react";
import { motion, AnimatePresence, useMotionValue, useTransform, animate } from "framer-motion";
import { invoke } from "@tauri-apps/api/core";
import { usePlayerStore } from "../../stores/usePlayerStore";
import { realtimeBus } from "../../stores/realtimeBus";
import { useLibraryStore } from "../../stores/useLibraryStore";
import {
  getCachedTrackWaveform,
  normalizeWaveformPeaks,
  setCachedTrackWaveform,
} from "../../stores/startupBootstrap";
import { useResolvedTheme } from "../../utils/theme";

function formatTime(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
}

/** 生成进度条指示针及 区间循环锚点的同心白瓷外环与投影阴影，保证内芯与外环绝对同心。 */
function getProgressIndicatorShadow({
  isDark,
  isExpanded,
  isDragging = false,
  ringWidth,
  hasGlow = false,
}: {
  isDark: boolean;
  isExpanded: boolean;
  isDragging?: boolean;
  ringWidth: number;
  hasGlow?: boolean;
}): string {
  const outlineWidth = ringWidth + 0.75;
  const outlineColor = isDark
    ? "rgba(15, 23, 42, 0.32)"
    : "rgba(15, 23, 42, 0.13)";
  const dropShadow = isDark
    ? `0 1.5px 5px ${ringWidth}px rgba(0, 0, 0, 0.45)`
    : `0 1.5px 4px ${ringWidth}px rgba(15, 23, 42, 0.20)`;
  const glowShadow = hasGlow
    ? isExpanded
      ? `0 0 ${isDragging ? 13 : 10}px ${ringWidth}px var(--ambient-glow, rgba(217, 119, 6, ${isDark ? 0.55 : 0.45}))`
      : `0 0 7px ${ringWidth}px var(--ambient-glow, rgba(217, 119, 6, ${isDark ? 0.34 : 0.26}))`
    : `0 0 0px ${ringWidth}px transparent`;

  return [
    `0 0 0 ${ringWidth}px #FFFFFF`,
    `0 0 0 ${outlineWidth}px ${outlineColor}`,
    dropShadow,
    glowShadow,
  ].join(", ");
}

// 悬浮意图检测窗口（ms）：过滤鼠标快速掠过时的误展开
const HOVER_INTENT_DELAY_MS = 220;

// 展开/收起统一主曲线：单调无过冲、爆发起步与顺滑收尾，确保所有子层同帧起止、一气呵成
const GROOVE_EXPAND_TRANSITION = {
  duration: 0.24,
  ease: [0.19, 1, 0.22, 1] as const,
};
const GROOVE_COLLAPSE_TRANSITION = {
  duration: 0.19,
  ease: [0.4, 0, 0.15, 1] as const,
};

const BAR_PERCENTAGES = Array.from({ length: 64 }, (_, idx) => (idx / 63) * 100);
const WAVEFORM_COLOR_ACCENT = "var(--ambient-accent, #D97706)";
const WAVEFORM_COLOR_UPCOMING =
  "color-mix(in srgb, var(--ambient-accent, #D97706) 45%, transparent)";
const WAVEFORM_COLOR_PREVIEW_LIGHT = "rgba(15, 23, 42, 0.42)";
const WAVEFORM_COLOR_PREVIEW_DARK = "rgba(255, 255, 255, 0.44)";
const WAVEFORM_COLOR_UNPLAYED_LIGHT = "rgba(15, 23, 42, 0.14)";
const WAVEFORM_COLOR_UNPLAYED_DARK = "rgba(255, 255, 255, 0.16)";

interface WaveformBarsProps {
  waveformHeights: number[];
  barRefs: React.MutableRefObject<Array<HTMLSpanElement | null>>;
  defaultColor: string;
}

const WaveformBars = React.memo<WaveformBarsProps>(({ waveformHeights, barRefs, defaultColor }) => (
  <>
    {waveformHeights.map((hRatio, idx) => (
      <span
        key={idx}
        ref={(el) => {
          barRefs.current[idx] = el;
        }}
        className="w-[2px] rounded-full transition-colors duration-300 ease-out"
        style={{
          height: `${Math.round(hRatio * 11)}px`,
          backgroundColor: defaultColor,
        }}
      />
    ))}
  </>
));

/**
 * 底部控制岛播放进度条组件。
 * 支持悬停展开 64 柱音频波形包络、歌词/时间戳预览浮标、区间循环高亮及拖拽寻道。
 */
const ProgressBarInner: React.FC = () => {
  const durationMs = usePlayerStore((s) => s.durationMs);
  const seek = usePlayerStore((s) => s.seek);
  const abState = usePlayerStore((s) => s.abState);
  const currentLyrics = useLibraryStore((s) => s.currentLyrics);
  const currentTrack = useLibraryStore((s) => s.currentTrack);
  const resolvedTheme = useResolvedTheme();
  const isDark = resolvedTheme === "dark";

  const grooveRef = useRef<HTMLDivElement>(null);
  const leftTimeRef = useRef<HTMLSpanElement>(null);
  const barRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const barColorCodesRef = useRef<Uint8Array>(new Uint8Array(64).fill(255));
  const grooveRectRef = useRef<{
    left: number;
    right: number;
    top: number;
    bottom: number;
    width: number;
  } | null>(null);
  const [grooveMetrics, setGrooveMetrics] = useState<{
    width: number;
    left: number;
    winWidth: number;
  }>(() => ({
    width: 0,
    left: 0,
    winWidth: typeof window !== "undefined" ? window.innerWidth : 840,
  }));
  const [isDragging, setIsDragging] = useState(false);
  const [dragRatio, setDragRatio] = useState<number | null>(null);
  const [isHovered, setIsHovered] = useState(false);
  const [hoverRatio, setHoverRatio] = useState<number | null>(null);
  const hoverTimerRef = useRef<number | null>(null);

  // 乐观寻道锁：松手至后端进度同步完成前锁定显示值，避免进度条短暂回弹
  const [optimisticSeekMs, setOptimisticSeekMs] = useState<number | null>(null);
  const seekTimeoutRef = useRef<number | null>(null);
  const optimisticSeekMsRef = useRef<number | null>(null);
  optimisticSeekMsRef.current = optimisticSeekMs;
  const isDraggingRef = useRef<boolean>(false);
  isDraggingRef.current = isDragging;
  const durationMsRef = useRef<number>(durationMs);
  durationMsRef.current = durationMs;
  const lastRenderedSecRef = useRef<number>(-1);

  const measureGrooveMetrics = useCallback(() => {
    const el = grooveRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    grooveRectRef.current = {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
    };
    const winWidth = typeof window !== "undefined" ? window.innerWidth : 840;
    setGrooveMetrics((prev) =>
      prev.width === rect.width && prev.left === rect.left && prev.winWidth === winWidth
        ? prev
        : { width: rect.width, left: rect.left, winWidth }
    );
  }, []);

  useLayoutEffect(() => {
    if (!grooveRef.current) return;
    measureGrooveMetrics();
    window.addEventListener("resize", measureGrooveMetrics);
    const ro = new ResizeObserver(measureGrooveMetrics);
    ro.observe(grooveRef.current);
    return () => {
      window.removeEventListener("resize", measureGrooveMetrics);
      ro.disconnect();
    };
  }, [measureGrooveMetrics]);

  // 全局指针边界守护：快速划出槽位导致 mouseleave 漏触发时兜底收起悬停态
  useEffect(() => {
    if (!isHovered || isDragging) return;

    const handleGlobalPointerMove = (e: PointerEvent | MouseEvent) => {
      const rect = grooveRectRef.current ?? grooveRef.current?.getBoundingClientRect();
      if (!rect) return;
      if (
        e.clientX < rect.left ||
        e.clientX > rect.right ||
        e.clientY < rect.top ||
        e.clientY > rect.bottom
      ) {
        setIsHovered(false);
        setHoverRatio(null);
      }
    };

    window.addEventListener("pointermove", handleGlobalPointerMove);
    return () => {
      window.removeEventListener("pointermove", handleGlobalPointerMove);
    };
  }, [isHovered, isDragging]);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
      if (seekTimeoutRef.current) clearTimeout(seekTimeoutRef.current);
    };
  }, []);

  // 显示进度优先级：拖拽中比率 > 乐观寻道目标 > 实时总线瞬态进度
  const isExpanded = isHovered || isDragging;
  const isExpandedRef = useRef<boolean>(isExpanded);
  isExpandedRef.current = isExpanded;
  const hoverRatioRef = useRef<number | null>(hoverRatio);
  hoverRatioRef.current = hoverRatio;
  const isDarkRef = useRef<boolean>(isDark);
  isDarkRef.current = isDark;

  const activePositionMs =
    optimisticSeekMs !== null ? optimisticSeekMs : realtimeBus.positionMs;

  const displayRatio =
    isDragging && dragRatio !== null
      ? dragRatio
      : durationMs > 0
      ? Math.max(0, Math.min(1, activePositionMs / durationMs))
      : 0;

  let aPercent: number | null = null;
  let bPercent: number | null = null;

  if (typeof abState === "object" && abState !== null && durationMs > 0) {
    if ("MarkedA" in abState) {
      aPercent = Math.max(0, Math.min(100, (abState.MarkedA.point_a_ms / durationMs) * 100));
    } else if ("ActiveLoop" in abState) {
      aPercent = Math.max(0, Math.min(100, (abState.ActiveLoop.point_a_ms / durationMs) * 100));
      bPercent = Math.max(0, Math.min(100, (abState.ActiveLoop.point_b_ms / durationMs) * 100));
    }
  }

  const abStage: "idle" | "marked-a" | "active" =
    aPercent === null ? "idle" : bPercent !== null ? "active" : "marked-a";
  const aPercentRef = useRef<number | null>(aPercent);
  aPercentRef.current = aPercent;
  const bPercentRef = useRef<number | null>(bPercent);
  bPercentRef.current = bPercent;
  const prevAbStageRef = useRef(abStage);
  const prevAbStage = prevAbStageRef.current;
  useEffect(() => {
    prevAbStageRef.current = abStage;
  }, [abStage]);

  const syncLeftTimeMs = useCallback((ms: number, force = false) => {
    const el = leftTimeRef.current;
    if (!el) return;
    const sec = Math.max(0, Math.floor(ms / 1000));
    if (!force && sec === lastRenderedSecRef.current) return;
    lastRenderedSecRef.current = sec;
    el.textContent = formatTime(ms);
  }, []);

  const syncWaveformColors = useCallback((ratio: number, force = false) => {
    if (!isExpandedRef.current) return;
    const progressPercent = ratio * 100;
    const hoverPct = hoverRatioRef.current !== null ? hoverRatioRef.current * 100 : null;
    const aPct = aPercentRef.current;
    const bPct = bPercentRef.current;
    const isAbActive = aPct !== null;
    const darkNow = isDarkRef.current;
    const codes = barColorCodesRef.current;

    const unplayedColor = darkNow ? WAVEFORM_COLOR_UNPLAYED_DARK : WAVEFORM_COLOR_UNPLAYED_LIGHT;
    const previewColor = darkNow ? WAVEFORM_COLOR_PREVIEW_DARK : WAVEFORM_COLOR_PREVIEW_LIGHT;

    for (let idx = 0; idx < 64; idx++) {
      const barPercent = BAR_PERCENTAGES[idx];
      const isPlayed = barPercent <= progressPercent;
      const isUpcomingEdge = !isPlayed && barPercent - progressPercent <= 3.5;
      const isHoverPreview =
        hoverPct !== null && barPercent > progressPercent && barPercent <= hoverPct;
      const isInsideAb =
        aPct !== null &&
        (bPct !== null
          ? barPercent >= Math.min(aPct, bPct) && barPercent <= Math.max(aPct, bPct)
          : barPercent >= Math.min(aPct, progressPercent) &&
            barPercent <= Math.max(aPct, progressPercent));

      // 色码：0 未播 / 1 悬停预览 / 2 前瞻柔光 / 3 已播或区间内
      let code = 0;
      let color = unplayedColor;
      if (isInsideAb || (!isAbActive && isPlayed)) {
        code = 3;
        color = WAVEFORM_COLOR_ACCENT;
      } else if (!isAbActive && isUpcomingEdge) {
        code = 2;
        color = WAVEFORM_COLOR_UPCOMING;
      } else if (isHoverPreview) {
        code = 1;
        color = previewColor;
      }

      if (force || codes[idx] !== code) {
        codes[idx] = code;
        const el = barRefs.current[idx];
        if (el) {
          el.style.backgroundColor = color;
        }
      }
    }
  }, []);

  // 64 柱音频波形包络（优先命中冷启动与前端 LRU 缓存，未命中时再由后端异步读取/解码）
  const [waveformHeights, setWaveformHeights] = useState<number[]>(() => {
    const initialId = currentTrack?.id;
    const cached = initialId ? getCachedTrackWaveform(initialId) : undefined;
    return cached ?? Array(64).fill(0.42);
  });

  useEffect(() => {
    const trackId = currentTrack?.id;
    if (!trackId) {
      setWaveformHeights(Array(64).fill(0.42));
      return;
    }

    const cached = getCachedTrackWaveform(trackId);
    if (cached) {
      setWaveformHeights((prev) => (prev === cached ? prev : cached));
      return;
    }

    let cancelled = false;
    setWaveformHeights(Array(64).fill(0.42));

    invoke<number[]>("get_track_waveform", { trackId })
      .then((peaks) => {
        if (cancelled || !Array.isArray(peaks) || peaks.length === 0) return;
        const normalized = normalizeWaveformPeaks(peaks);
        setCachedTrackWaveform(trackId, normalized);
        setWaveformHeights(normalized);
      })
      .catch((err) => {
        if (!cancelled) {
          console.warn("获取曲目真实波形包络失败，回退占位波形:", err);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [currentTrack?.id]);

  const updateSeekFromEvent = useCallback((e: MouseEvent | React.MouseEvent) => {
    if (durationMs <= 0) return 0;
    const rect = grooveRectRef.current ?? grooveRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    const clickX = e.clientX - rect.left;
    return Math.max(0, Math.min(1, clickX / rect.width));
  }, [durationMs]);

  const handleMouseEnter = useCallback(() => {
    measureGrooveMetrics();
    if (isDragging) {
      setIsHovered(true);
      return;
    }
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    // 220ms 悬浮意图窗口：过滤鼠标快速掠过时的误展开
    hoverTimerRef.current = window.setTimeout(() => {
      setIsHovered(true);
      hoverTimerRef.current = null;
    }, HOVER_INTENT_DELAY_MS);
  }, [isDragging, measureGrooveMetrics]);

  const handleMouseLeave = useCallback(() => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setIsHovered(false);
    if (!isDragging) setHoverRatio(null);
  }, [isDragging]);

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (durationMs <= 0) return;
    measureGrooveMetrics();
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (seekTimeoutRef.current) {
      clearTimeout(seekTimeoutRef.current);
      seekTimeoutRef.current = null;
    }
    setOptimisticSeekMs(null);
    setIsDragging(true);
    setIsHovered(true);
    const r = updateSeekFromEvent(e);
    setDragRatio(r);
    setHoverRatio(r);
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (durationMs <= 0) return;
    const rect = grooveRectRef.current ?? grooveRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const clickX = e.clientX - rect.left;
    const r = Math.max(0, Math.min(1, clickX / rect.width));
    setHoverRatio(r);
  };

  useEffect(() => {
    if (!isDragging) return;

    const onGlobalMove = (e: MouseEvent) => {
      const r = updateSeekFromEvent(e);
      setDragRatio(r);
      setHoverRatio(r);
    };

    const onGlobalUp = (e: MouseEvent) => {
      const r = updateSeekFromEvent(e);
      setIsDragging(false);
      setDragRatio(null);
      if (durationMs > 0) {
        const targetMs = Math.round(r * durationMs);
        setOptimisticSeekMs(targetMs);
        seek(targetMs);

        if (seekTimeoutRef.current) clearTimeout(seekTimeoutRef.current);
        seekTimeoutRef.current = window.setTimeout(() => {
          setOptimisticSeekMs(null);
          seekTimeoutRef.current = null;
        }, 400);
      }
    };

    window.addEventListener("mousemove", onGlobalMove);
    window.addEventListener("mouseup", onGlobalUp);

    return () => {
      window.removeEventListener("mousemove", onGlobalMove);
      window.removeEventListener("mouseup", onGlobalUp);
    };
  }, [isDragging, durationMs, seek, updateSeekFromEvent]);

  const previewState = useMemo(() => {
    if (hoverRatio === null || durationMs <= 0) return null;
    const previewMs = Math.round(hoverRatio * durationMs);

    let previewLyric: string | null = null;
    if (currentLyrics && currentLyrics.length > 0) {
      for (let i = 0; i < currentLyrics.length; i++) {
        if (currentLyrics[i].time_ms <= previewMs) {
          const text = currentLyrics[i].text.trim();
          previewLyric = text.length > 0 ? text : null;
        } else {
          break;
        }
      }
    }

    return { previewMs, previewLyric };
  }, [hoverRatio, durationMs, currentLyrics]);

  // 测量预览浮标内容宽度：首次展开直设目标宽度，仅在已展开滑动切换歌词时平滑伸缩
  const measureRef = useRef<HTMLDivElement>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>(56);
  const bubbleWidthMv = useMotionValue<number>(56);
  const bubbleWidthCtrlRef = useRef<ReturnType<typeof animate> | null>(null);
  const prevBubbleVisibleRef = useRef<boolean>(false);

  const isBubbleVisible = isExpanded && previewState !== null;

  useLayoutEffect(() => {
    let targetW = measuredWidth;
    if (previewState && measureRef.current) {
      const w = measureRef.current.getBoundingClientRect().width;
      if (w > 0) {
        // 预留 1px 亚像素余量，防止贴边时误触发 text-overflow: ellipsis
        targetW = Math.min(280, Math.ceil(w) + 1);
        if (targetW !== measuredWidth) {
          setMeasuredWidth(targetW);
        }
      }
    }

    const wasVisible = prevBubbleVisibleRef.current;
    prevBubbleVisibleRef.current = isBubbleVisible;

    if (!isBubbleVisible || !wasVisible) {
      bubbleWidthCtrlRef.current?.stop();
      bubbleWidthCtrlRef.current = null;
      bubbleWidthMv.set(targetW);
      return;
    }

    if (Math.abs(bubbleWidthMv.get() - targetW) > 0.5) {
      bubbleWidthCtrlRef.current?.stop();
      bubbleWidthCtrlRef.current = animate(bubbleWidthMv, targetW, {
        duration: 0.18,
        ease: [0.19, 1, 0.22, 1],
      });
    }
  }, [
    isBubbleVisible,
    previewState?.previewMs,
    previewState?.previewLyric,
    measuredWidth,
    bubbleWidthMv,
  ]);

  // 将预览浮标中心钳位在窗口左右 12px 安全边距内，再换算为进度槽局部 X 坐标（读取缓存度量，零强制重排）
  const gw = grooveMetrics.width > 0 ? grooveMetrics.width : 440;
  const r = hoverRatio ?? 0;
  const rawX = r * gw;
  const halfW = measuredWidth / 2;
  const grooveLeftInWindow = grooveMetrics.left;
  const cursorScreenX = grooveLeftInWindow + rawX;
  const winWidth = grooveMetrics.winWidth;
  const safeScreenX = Math.min(Math.max(cursorScreenX, halfW + 12), winWidth - halfW - 12);
  const clampedCenterX = safeScreenX - grooveLeftInWindow;

  // 使用 MotionValue 同步驱动已播轨道、前瞻渐变、区间循环标记与读取针，支持切歌/重播归零时的回卷过渡
  const visualRatio = useMotionValue(displayRatio);
  const grooveWidthMv = useMotionValue(gw);
  const aRatioMv = useMotionValue(aPercent !== null ? aPercent / 100 : -1);
  const bRatioMv = useMotionValue(bPercent !== null ? bPercent / 100 : -1);
  const prevRatioRef = useRef<number>(displayRatio);
  const latestRatioRef = useRef<number>(displayRatio);
  const isRewindingRef = useRef<boolean>(false);
  const rewindCtrlRef = useRef<ReturnType<typeof animate> | null>(null);

  useLayoutEffect(() => {
    grooveWidthMv.set(gw);
  }, [gw, grooveWidthMv]);

  useLayoutEffect(() => {
    aRatioMv.set(aPercent !== null ? aPercent / 100 : -1);
    bRatioMv.set(bPercent !== null ? bPercent / 100 : -1);
  }, [aPercent, bPercent, aRatioMv, bRatioMv]);

  const applyVisualRatio = useCallback(
    (nextRatio: number, allowRewind: boolean) => {
      latestRatioRef.current = nextRatio;

      if (isDraggingRef.current || optimisticSeekMsRef.current !== null) {
        if (rewindCtrlRef.current) {
          rewindCtrlRef.current.stop();
          rewindCtrlRef.current = null;
        }
        isRewindingRef.current = false;
        visualRatio.set(nextRatio);
        prevRatioRef.current = nextRatio;
        return;
      }

      const prevRatio = prevRatioRef.current;
      prevRatioRef.current = nextRatio;

      // 播放结束/切歌归零，或区间循环从终点回跳至起点时，执行平滑回卷动画
      const isAbLoopWrap = bPercentRef.current !== null && prevRatio - nextRatio > 0.008;
      const isResetToStart = prevRatio - nextRatio > 0.04 && nextRatio <= 0.02;
      if (allowRewind && (isResetToStart || isAbLoopWrap)) {
        if (rewindCtrlRef.current) {
          rewindCtrlRef.current.stop();
        }
        isRewindingRef.current = true;
        rewindCtrlRef.current = animate(visualRatio, nextRatio, {
          duration: isAbLoopWrap && !isResetToStart ? 0.2 : 0.36,
          ease: [0.22, 1, 0.36, 1],
          onUpdate: (latest) => {
            if (latestRatioRef.current > 0 && latest <= latestRatioRef.current) {
              rewindCtrlRef.current?.stop();
              rewindCtrlRef.current = null;
              isRewindingRef.current = false;
              visualRatio.set(latestRatioRef.current);
            }
          },
          onComplete: () => {
            rewindCtrlRef.current = null;
            isRewindingRef.current = false;
            visualRatio.set(latestRatioRef.current);
          },
        });
        return;
      }

      // 回卷过程中不被新曲目起始帧微小推进打断，待动画追平实际进度后再交接
      if (isRewindingRef.current) {
        if (visualRatio.get() <= nextRatio) {
          rewindCtrlRef.current?.stop();
          rewindCtrlRef.current = null;
          isRewindingRef.current = false;
          visualRatio.set(nextRatio);
        }
        return;
      }

      visualRatio.set(nextRatio);
    },
    [visualRatio]
  );

  // 订阅 60fps 实时总线：零 React 重渲染驱动 GPU 轨道、1Hz 时间文本、读取针与按需波形着色
  useEffect(() => {
    const unsubscribe = realtimeBus.subscribe((data) => {
      if (
        optimisticSeekMsRef.current !== null &&
        Math.abs(data.positionMs - optimisticSeekMsRef.current) < 600
      ) {
        if (seekTimeoutRef.current) {
          clearTimeout(seekTimeoutRef.current);
          seekTimeoutRef.current = null;
        }
        optimisticSeekMsRef.current = null;
        setOptimisticSeekMs(null);
      }

      if (isDraggingRef.current || optimisticSeekMsRef.current !== null) {
        return;
      }

      const dur = data.durationMs > 0 ? data.durationMs : durationMsRef.current;
      const liveRatio = dur > 0 ? Math.max(0, Math.min(1, data.positionMs / dur)) : 0;
      applyVisualRatio(liveRatio, true);
      syncLeftTimeMs(data.positionMs);
      syncWaveformColors(liveRatio);
    });

    return unsubscribe;
  }, [applyVisualRatio, syncLeftTimeMs, syncWaveformColors]);

  useLayoutEffect(() => {
    // 拖拽、乐观寻道或离散时长同步时，刷新时间文本、视觉比率与展开波形颜色
    if (isDragging && dragRatio !== null) {
      const targetMs = Math.round(dragRatio * (durationMs || 0));
      applyVisualRatio(dragRatio, false);
      syncLeftTimeMs(targetMs, true);
      syncWaveformColors(dragRatio, true);
      return;
    }
    if (optimisticSeekMs !== null) {
      const targetRatio = durationMs > 0 ? Math.max(0, Math.min(1, optimisticSeekMs / durationMs)) : 0;
      applyVisualRatio(targetRatio, false);
      syncLeftTimeMs(optimisticSeekMs, true);
      syncWaveformColors(targetRatio, true);
      return;
    }

    const busDur = realtimeBus.durationMs > 0 ? realtimeBus.durationMs : durationMs;
    const livePos = realtimeBus.positionMs;
    const liveRatio = busDur > 0 ? Math.max(0, Math.min(1, livePos / busDur)) : 0;
    applyVisualRatio(liveRatio, true);
    syncLeftTimeMs(livePos, true);
    syncWaveformColors(liveRatio, true);
  }, [
    isDragging,
    dragRatio,
    optimisticSeekMs,
    durationMs,
    isExpanded,
    hoverRatio,
    aPercent,
    bPercent,
    isDark,
    waveformHeights,
    applyVisualRatio,
    syncLeftTimeMs,
    syncWaveformColors,
  ]);

  useEffect(() => {
    return () => {
      if (rewindCtrlRef.current) {
        rewindCtrlRef.current.stop();
        rewindCtrlRef.current = null;
      }
      if (bubbleWidthCtrlRef.current) {
        bubbleWidthCtrlRef.current.stop();
        bubbleWidthCtrlRef.current = null;
      }
    };
  }, []);

  const abLeftPercent = useTransform(
    [visualRatio, aRatioMv, bRatioMv],
    (values: number[]) => {
      const cur = values[0];
      const a = values[1];
      const b = values[2];
      if (a < 0) return "0%";
      const left = b >= 0 ? Math.min(a, b) : Math.min(a, cur);
      return `${left * 100}%`;
    }
  );
  const abWidthPercent = useTransform(
    [visualRatio, aRatioMv, bRatioMv],
    (values: number[]) => {
      const cur = values[0];
      const a = values[1];
      const b = values[2];
      if (a < 0) return "0%";
      const width = b >= 0 ? Math.abs(b - a) : Math.abs(cur - a);
      return `${width * 100}%`;
    }
  );
  const playedBarTransform = useTransform(
    visualRatio,
    (ratio) => `translate3d(${(ratio - 1) * 100}%, 0, 0)`
  );
  const glowTransform = useTransform(
    [visualRatio, grooveWidthMv],
    (values: number[]) => `translate3d(${values[0] * values[1]}px, 0, 0)`
  );
  const thumbTransform = useTransform(
    [visualRatio, grooveWidthMv],
    (values: number[]) => `translate3d(calc(${values[0] * values[1]}px - 50%), -50%, 0)`
  );

  const defaultWaveformColor = isDark
    ? WAVEFORM_COLOR_UNPLAYED_DARK
    : WAVEFORM_COLOR_UNPLAYED_LIGHT;

  return (
    <div className="relative w-full flex items-center gap-[6px] select-none px-0">
      {/* 隐藏测宽层：须与预览胶囊保持一致的 32px 高度、1px border、内边距与字号，避免测量误差 */}
      <div
        ref={measureRef}
        aria-hidden="true"
        className="fixed pointer-events-none invisible flex items-center h-[32px] px-3 border border-transparent box-border text-[11px] whitespace-nowrap max-w-[280px]"
        style={{ left: -9999, top: -9999 }}
      >
        <span className="font-sans font-semibold tabular-nums shrink-0">
          {previewState ? formatTime(previewState.previewMs) : "00:00"}
        </span>
        {previewState?.previewLyric && (
          <span className="font-medium ml-1.5 min-w-0 truncate">
            {previewState.previewLyric}
          </span>
        )}
      </div>

      {/* 左端时间码：36px 居中对齐最左按钮中心，1Hz 直写 DOM 文本节点避免触发组件重渲染 */}
      <span
        ref={leftTimeRef}
        className="text-[10.5px] font-sans font-medium tracking-[0.01em] tabular-nums text-slate-500/90 dark:text-slate-400/90 w-9 shrink-0 text-center"
      >
        {formatTime(activePositionMs)}
      </span>

      <div
        ref={grooveRef}
        data-dock-progress="true"
        onMouseDown={handleMouseDown}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onMouseMove={handleMouseMove}
        className="relative flex-1 h-5 flex items-center"
      >
        {/* 预览浮标双层解耦：外层固定水平居中锚点（底边与高度与二级菜单齐平），内层仅执行宽度与缩放弹簧过渡 */}
        <AnimatePresence>
          {isExpanded && previewState && (
            <div
              style={{
                position: "absolute",
                left: `${clampedCenterX}px`,
                bottom: "calc(100% + 19px)",
                transform: "translateX(-50%)",
                zIndex: 80,
                pointerEvents: "none",
              }}
            >
              <motion.div
                initial={{ opacity: 0, y: 7, scale: 0.9 }}
                animate={{
                  opacity: 1,
                  y: 0,
                  scale: 1,
                }}
                exit={{
                  opacity: 0,
                  y: 4,
                  scale: 0.92,
                  transition: { duration: 0.15, ease: [0.4, 0, 0.15, 1] },
                }}
                transition={{
                  duration: 0.24,
                  ease: [0.19, 1, 0.22, 1],
                  opacity: { duration: 0.16, ease: "easeOut" },
                }}
                style={{
                  position: "relative",
                  left: "auto",
                  bottom: "auto",
                  transform: "none",
                  width: bubbleWidthMv,
                  pointerEvents: "none",
                }}
                className="quartz-popover-bubble quartz-preview-pill-opaque h-[32px] px-3 rounded-full text-[11px] flex items-center justify-center whitespace-nowrap overflow-hidden max-w-[280px]"
              >
                <span
                  style={{ color: "var(--ambient-accent, #D97706)" }}
                  className="font-sans font-semibold tabular-nums shrink-0"
                >
                  {formatTime(previewState.previewMs)}
                </span>
                <AnimatePresence mode="wait" initial={false}>
                  {previewState.previewLyric && (
                    <motion.span
                      key={previewState.previewLyric}
                      initial={{ opacity: 0, y: 3 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -3 }}
                      transition={{ duration: 0.12 }}
                      className="text-slate-700/90 dark:text-slate-200/90 font-medium ml-1.5 min-w-0 truncate"
                    >
                      {previewState.previewLyric}
                    </motion.span>
                  )}
                </AnimatePresence>
              </motion.div>
            </div>
          )}
        </AnimatePresence>

        {/* 轨道高度、波形包络与指示针同频起止（无超冲、无延迟阶跃） */}
        <motion.div
          animate={{ height: isExpanded ? 14 : 3 }}
          transition={
            isExpanded ? GROOVE_EXPAND_TRANSITION : GROOVE_COLLAPSE_TRANSITION
          }
          className="relative w-full rounded-full overflow-hidden flex items-center justify-between"
          style={{
            background: isDark ? "rgba(255, 255, 255, 0.13)" : "rgba(15, 23, 42, 0.085)",
            boxShadow: isExpanded
              ? "none"
              : isDark
              ? "inset 0 0.75px 1.5px rgba(0, 0, 0, 0.40), 0 0.5px 0 rgba(255, 255, 255, 0.06)"
              : "inset 0 0.75px 1.5px rgba(15, 23, 42, 0.12), 0 0.5px 0 rgba(255, 255, 255, 0.84)",
          }}
        >
          {/* 区间循环底带：MarkedA 覆盖 [A, 当前进度]，ActiveLoop 覆盖 [A, B] */}
          <AnimatePresence initial={false}>
            {aPercent !== null && (
              <motion.div
                key="ab-groove-band"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
                className="absolute top-0 bottom-0 rounded-full z-0 pointer-events-none"
                style={{
                  left: abLeftPercent,
                  width: abWidthPercent,
                  backgroundColor:
                    "color-mix(in srgb, var(--ambient-accent, #D97706) 26%, transparent)",
                }}
              />
            )}
          </AnimatePresence>

          {/* 常态 3px 细轨层：与波形包络同周期平滑溶变交接 */}
          <motion.div
            initial={false}
            animate={{ opacity: isExpanded ? 0 : 1 }}
            transition={
              isExpanded
                ? { duration: 0.1, ease: [0.4, 0, 0.2, 1] }
                : { duration: 0.14, delay: 0.05, ease: [0.4, 0, 0.15, 1] }
            }
            className="absolute left-0 right-0 top-1/2 -translate-y-1/2 h-[3px] rounded-full overflow-hidden pointer-events-none"
          >
            {/* 区间循环高亮段置于底层（保持完整 3px 高度，避免退出时纵向压缩产生细线残影） */}
            <AnimatePresence initial={false}>
              {aPercent !== null && (
                <motion.div
                  key="ab-thin-range"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
                  className="absolute top-0 bottom-0 z-0 rounded-full pointer-events-none"
                  style={{
                    left: abLeftPercent,
                    width: abWidthPercent,
                    backgroundColor: "var(--ambient-accent, #D97706)",
                  }}
                />
              )}
            </AnimatePresence>
            {/* 常规已播条与前瞻渐变置于上层：区间模式时淡出使起点前回归未唱样式，退出时自上层平滑覆回原貌 */}
            <motion.div
              initial={false}
              animate={{ opacity: aPercent === null ? 1 : 0 }}
              transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
              className="absolute inset-0 z-10 pointer-events-none"
            >
              <motion.div
                className="absolute inset-0 rounded-full"
                style={{
                  background:
                    "linear-gradient(90deg, color-mix(in srgb, var(--ambient-accent, #D97706) 62%, transparent) 0%, var(--ambient-accent, #D97706) 86%, color-mix(in srgb, var(--ambient-accent, #D97706) 84%, #FFFFFF) 100%)",
                  transform: playedBarTransform,
                  willChange: "transform",
                  transition:
                    "background 280ms cubic-bezier(0.22, 1, 0.36, 1)",
                }}
              />
              <motion.div
                className="absolute top-0 bottom-0 left-0 w-3.5 pointer-events-none"
                style={{
                  transform: glowTransform,
                  willChange: "transform",
                  background:
                    "linear-gradient(90deg, color-mix(in srgb, var(--ambient-accent, #D97706) 45%, transparent), transparent)",
                }}
              />
            </motion.div>
          </motion.div>

          {/* 64 柱波形包络层：GPU scaleY 零延迟同步槽体展开与收起；仅展开态按需就地更新状态跃迁柱色 */}
          <motion.div
            initial={false}
            animate={{
              opacity: isExpanded ? 1 : 0,
              scaleY: isExpanded ? 1 : 0.28,
            }}
            transition={
              isExpanded
                ? {
                    opacity: { duration: 0.16, ease: [0.19, 1, 0.22, 1] },
                    scaleY: GROOVE_EXPAND_TRANSITION,
                  }
                : {
                    opacity: { duration: 0.12, ease: [0.4, 0, 1, 1] },
                    scaleY: GROOVE_COLLAPSE_TRANSITION,
                  }
            }
            className="absolute inset-0 px-1 flex items-center justify-between pointer-events-none z-10 transform-gpu"
          >
            <WaveformBars
              waveformHeights={waveformHeights}
              barRefs={barRefs}
              defaultColor={defaultWaveformColor}
            />
          </motion.div>
        </motion.div>

        {/* 进度指示针：内芯直接通过同心 box-shadow 生成白瓷外环，彻底消除双层 DOM 居中在亚像素位移下的偏心；使用 GPU translate3d 位移避免 60fps 播放重排 */}
        <motion.div
          className="pointer-events-none absolute left-0 z-20 flex items-center justify-center"
          style={{
            top: "50%",
            transform: thumbTransform,
            willChange: "transform",
          }}
        >
          <motion.span
            initial={false}
            animate={
              isExpanded
                ? { width: 2.5, height: 14, borderRadius: 999 }
                : { width: 2.5, height: 7.5, borderRadius: 999 }
            }
            transition={
              isExpanded ? GROOVE_EXPAND_TRANSITION : GROOVE_COLLAPSE_TRANSITION
            }
            style={{
              display: "block",
              backgroundColor: "var(--ambient-accent, #D97706)",
              boxShadow: getProgressIndicatorShadow({
                isDark,
                isExpanded,
                isDragging,
                ringWidth: 2,
                hasGlow: true,
              }),
              transition: isExpanded
                ? "background-color 280ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 240ms cubic-bezier(0.19, 1, 0.22, 1)"
                : "background-color 280ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 190ms cubic-bezier(0.4, 0, 0.15, 1)",
            }}
          />
        </motion.div>

        <AnimatePresence initial={false}>
          {[
            {
              id: "ab-point-a",
              percent: aPercent,
              skipEnterAnim: prevAbStage !== "idle",
            },
            {
              id: "ab-point-b",
              percent: bPercent,
              // MarkedA -> ActiveLoop 时终点图标直接承接当前播放指示针位置，禁用入场缩放以避免终点处闪烁刷新
              skipEnterAnim: prevAbStage === "marked-a",
            },
          ].map(
            (marker) =>
              marker.percent !== null && (
                <motion.div
                  key={marker.id}
                  initial={marker.skipEnterAnim ? false : "initial"}
                  animate="animate"
                  exit="exit"
                  variants={{
                    initial: { opacity: 0.7 },
                    animate: {
                      opacity: 1,
                      transition: { duration: 0.2, ease: [0.22, 1, 0.36, 1] },
                    },
                    exit: {
                      opacity: 0,
                      transition: { duration: 0.24, ease: [0.4, 0, 0.2, 1] },
                    },
                  }}
                  className="pointer-events-none absolute z-20 flex items-center justify-center"
                  style={{
                    left: `${marker.percent}%`,
                    top: "50%",
                    transform: "translate(-50%, -50%)",
                    transition: "left 240ms cubic-bezier(0.22, 1, 0.36, 1)",
                  }}
                >
                  <motion.span
                    variants={{
                      initial: { scale: 0.85 },
                      animate: {
                        scale: 1,
                        transition: { duration: 0.22, ease: [0.22, 1, 0.36, 1] },
                      },
                      exit: {
                        scale: 0.2,
                        transition: { duration: 0.24, ease: [0.4, 0, 0.2, 1] },
                      },
                    }}
                    className="block"
                  >
                    <motion.span
                      initial={false}
                      animate={
                        isExpanded
                          ? { width: 2, height: 12, borderRadius: 999 }
                          : { width: 2, height: 6.5, borderRadius: 999 }
                      }
                      transition={
                        isExpanded ? GROOVE_EXPAND_TRANSITION : GROOVE_COLLAPSE_TRANSITION
                      }
                      style={{
                        display: "block",
                        backgroundColor: "var(--ambient-accent, #D97706)",
                        boxShadow: getProgressIndicatorShadow({
                          isDark,
                          isExpanded,
                          ringWidth: 1.75,
                        }),
                        transition: isExpanded
                          ? "background-color 280ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 240ms cubic-bezier(0.19, 1, 0.22, 1)"
                          : "background-color 280ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 190ms cubic-bezier(0.4, 0, 0.15, 1)",
                      }}
                    />
                  </motion.span>
                </motion.div>
              )
          )}
        </AnimatePresence>
      </div>

      {/* 右端时间码：36px 居中对齐最右按钮中心，配合 6px 间距使进度槽终点落在倒数第 1、2 按钮中点 42px 处 */}
      <span className="text-[10.5px] font-sans font-medium tracking-[0.01em] tabular-nums text-slate-500/90 dark:text-slate-400/90 w-9 shrink-0 text-center">
        {formatTime(durationMs || 0)}
      </span>
    </div>
  );
};

export const ProgressBar = React.memo(ProgressBarInner);
