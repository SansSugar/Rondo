import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { animate, useMotionValue, useTransform } from "framer-motion";
import { realtimeBus } from "../../../stores/realtimeBus";
import { subscribeStageFrame } from "../../../utils/framePacer";
import { formatProgressTime } from "./ProgressPreviewBubble";
import {
  useProgressWaveform,
  WAVEFORM_COLOR_UNPLAYED_DARK,
  WAVEFORM_COLOR_UNPLAYED_LIGHT,
} from "./useProgressWaveform";

export { WAVEFORM_COLOR_UNPLAYED_DARK, WAVEFORM_COLOR_UNPLAYED_LIGHT };

const HOVER_INTENT_DELAY_MS = 220;

export interface UseProgressMotionAndWaveformOptions {
  grooveRef: React.RefObject<HTMLDivElement | null>;
  leftTimeRef: React.RefObject<HTMLSpanElement | null>;
  barRefs: React.MutableRefObject<Array<HTMLSpanElement | null>>;
  durationMs: number;
  trackId: number | undefined;
  isDark: boolean;
  aPercent: number | null;
  bPercent: number | null;
  seek: (ms: number) => void;
}

/**
 * 进度条手势、64 柱波形增量着色、1Hz 时间文本直写与 GPU MotionValue 驱动 Hook：
 * - 统一采用 PointerEvent + setPointerCapture + onPointerCancel + window blur 兜底
 * - 校验 e.button === 0 防止右键/中键误触寻道
 * - 未达 220ms 展开意图前不频繁触发 hoverRatio 状态更新
 */
export function useProgressMotionAndWaveform({
  grooveRef,
  leftTimeRef,
  barRefs,
  durationMs,
  trackId,
  isDark,
  aPercent,
  bPercent,
  seek,
}: UseProgressMotionAndWaveformOptions) {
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
  const pendingHoverRatioRef = useRef<number | null>(null);
  const activePointerIdRef = useRef<number | null>(null);

  const [optimisticSeekMs, setOptimisticSeekMs] = useState<number | null>(null);
  const seekTimeoutRef = useRef<number | null>(null);
  const optimisticSeekMsRef = useRef<number | null>(null);
  optimisticSeekMsRef.current = optimisticSeekMs;
  const isDraggingRef = useRef<boolean>(false);
  isDraggingRef.current = isDragging;
  const durationMsRef = useRef<number>(durationMs);
  durationMsRef.current = durationMs;
  const lastRenderedSecRef = useRef<number>(-1);

  const isExpanded = isHovered || isDragging;
  const isExpandedRef = useRef<boolean>(isExpanded);
  isExpandedRef.current = isExpanded;
  const hoverRatioRef = useRef<number | null>(hoverRatio);
  hoverRatioRef.current = hoverRatio;
  const isDarkRef = useRef<boolean>(isDark);
  isDarkRef.current = isDark;
  const aPercentRef = useRef<number | null>(aPercent);
  aPercentRef.current = aPercent;
  const bPercentRef = useRef<number | null>(bPercent);
  bPercentRef.current = bPercent;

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
  }, [grooveRef]);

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
  }, [grooveRef, measureGrooveMetrics]);

  // 失焦或快速划出槽位导致 leave 漏触发时，安全收起悬停态或中止拖拽
  useEffect(() => {
    if (!isHovered && !isDragging) return;

    const handleWindowBlur = () => {
      if (hoverTimerRef.current) {
        clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
      if (activePointerIdRef.current !== null && grooveRef.current) {
        try {
          if (grooveRef.current.hasPointerCapture(activePointerIdRef.current)) {
            grooveRef.current.releasePointerCapture(activePointerIdRef.current);
          }
        } catch {
          // 忽略释放捕获异常
        }
        activePointerIdRef.current = null;
      }
      setIsDragging(false);
      setDragRatio(null);
      setIsHovered(false);
      setHoverRatio(null);
      pendingHoverRatioRef.current = null;
    };

    const handleGlobalPointerMove = (e: PointerEvent) => {
      if (isDraggingRef.current) return;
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
        pendingHoverRatioRef.current = null;
      }
    };

    window.addEventListener("blur", handleWindowBlur);
    window.addEventListener("pointermove", handleGlobalPointerMove);
    return () => {
      window.removeEventListener("blur", handleWindowBlur);
      window.removeEventListener("pointermove", handleGlobalPointerMove);
    };
  }, [isHovered, isDragging, grooveRef]);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
      if (seekTimeoutRef.current) clearTimeout(seekTimeoutRef.current);
    };
  }, []);

  const { waveformHeights, syncWaveformColors } = useProgressWaveform({
    trackId,
    barRefs,
    isExpandedRef,
    hoverRatioRef,
    isDarkRef,
    aPercentRef,
    bPercentRef,
  });

  const computeRatioFromClientX = useCallback(
    (clientX: number): number => {
      if (durationMsRef.current <= 0) return 0;
      const rect = grooveRectRef.current ?? grooveRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return 0;
      return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    },
    [grooveRef]
  );

  const handlePointerEnter = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      measureGrooveMetrics();
      const r = computeRatioFromClientX(e.clientX);
      pendingHoverRatioRef.current = r;

      if (isDraggingRef.current) {
        setIsHovered(true);
        setHoverRatio(r);
        return;
      }
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        setIsHovered(true);
        if (pendingHoverRatioRef.current !== null) {
          setHoverRatio(pendingHoverRatioRef.current);
        }
      }, HOVER_INTENT_DELAY_MS);
    },
    [measureGrooveMetrics, computeRatioFromClientX]
  );

  const handlePointerLeave = useCallback(() => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setIsHovered(false);
    pendingHoverRatioRef.current = null;
    if (!isDraggingRef.current) {
      setHoverRatio(null);
    }
  }, []);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      // 仅允许左键寻道，避免右键/中键误触发进度跳转
      if (e.button !== 0 || durationMsRef.current <= 0) return;
      measureGrooveMetrics();
      if (hoverTimerRef.current) {
        clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
      if (seekTimeoutRef.current) {
        clearTimeout(seekTimeoutRef.current);
        seekTimeoutRef.current = null;
      }
      activePointerIdRef.current = e.pointerId;
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // 忽略捕获异常
      }
      setOptimisticSeekMs(null);
      setIsDragging(true);
      setIsHovered(true);
      const r = computeRatioFromClientX(e.clientX);
      pendingHoverRatioRef.current = r;
      setDragRatio(r);
      setHoverRatio(r);
    },
    [measureGrooveMetrics, computeRatioFromClientX]
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (durationMsRef.current <= 0) return;
      const r = computeRatioFromClientX(e.clientX);
      pendingHoverRatioRef.current = r;
      if (isDraggingRef.current) {
        setDragRatio(r);
        setHoverRatio(r);
        return;
      }
      // 未达到 220ms 展开意图前不写入 React state，消除快速划过底栏时的无效重渲染
      if (isExpandedRef.current) {
        setHoverRatio(r);
      }
    },
    [computeRatioFromClientX]
  );

  const releaseDragCapture = useCallback((el: HTMLDivElement, pointerId: number) => {
    if (activePointerIdRef.current === pointerId) {
      activePointerIdRef.current = null;
    }
    try {
      if (el.hasPointerCapture(pointerId)) {
        el.releasePointerCapture(pointerId);
      }
    } catch {
      // 忽略释放捕获异常
    }
  }, []);

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isDraggingRef.current) return;
      releaseDragCapture(e.currentTarget, e.pointerId);
      const r = computeRatioFromClientX(e.clientX);
      setIsDragging(false);
      setDragRatio(null);

      const dur = durationMsRef.current;
      if (dur > 0) {
        const targetMs = Math.round(r * dur);
        setOptimisticSeekMs(targetMs);
        seek(targetMs);

        if (seekTimeoutRef.current) clearTimeout(seekTimeoutRef.current);
        seekTimeoutRef.current = window.setTimeout(() => {
          setOptimisticSeekMs(null);
          seekTimeoutRef.current = null;
        }, 400);
      }

      const rect = grooveRectRef.current;
      if (
        !rect ||
        e.clientX < rect.left ||
        e.clientX > rect.right ||
        e.clientY < rect.top ||
        e.clientY > rect.bottom
      ) {
        setIsHovered(false);
        setHoverRatio(null);
      }
    },
    [releaseDragCapture, computeRatioFromClientX, seek]
  );

  const handlePointerCancel = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isDraggingRef.current) return;
      releaseDragCapture(e.currentTarget, e.pointerId);
      setIsDragging(false);
      setDragRatio(null);
      setIsHovered(false);
      setHoverRatio(null);
      pendingHoverRatioRef.current = null;
    },
    [releaseDragCapture]
  );

  const syncLeftTimeMs = useCallback(
    (ms: number, force = false) => {
      const el = leftTimeRef.current;
      if (!el) return;
      const sec = Math.max(0, Math.floor(ms / 1000));
      if (!force && sec === lastRenderedSecRef.current) return;
      lastRenderedSecRef.current = sec;
      el.textContent = formatProgressTime(ms);
    },
    [leftTimeRef]
  );

  const activePositionMs =
    optimisticSeekMs !== null ? optimisticSeekMs : realtimeBus.positionMs;
  const displayRatio =
    isDragging && dragRatio !== null
      ? dragRatio
      : durationMs > 0
      ? Math.max(0, Math.min(1, activePositionMs / durationMs))
      : 0;

  const gw = grooveMetrics.width > 0 ? grooveMetrics.width : 440;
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
        rewindCtrlRef.current?.stop();
        rewindCtrlRef.current = null;
        isRewindingRef.current = false;
        visualRatio.set(nextRatio);
        prevRatioRef.current = nextRatio;
        return;
      }

      const prevRatio = prevRatioRef.current;
      prevRatioRef.current = nextRatio;

      const isAbLoopWrap = bPercentRef.current !== null && prevRatio - nextRatio > 0.008;
      const isResetToStart = prevRatio - nextRatio > 0.04 && nextRatio <= 0.02;
      if (allowRewind && (isResetToStart || isAbLoopWrap)) {
        rewindCtrlRef.current?.stop();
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

  useEffect(() => {
    // 播放中将进度条 3 处 transform 写入对齐主舞台 60Hz 同相位 VSync 帧，消除与后端 16ms 推流错相导致的双倍合成
    let unsubFrame: (() => void) | null = null;
    let lastSyncedPos = -1;
    let lastSyncedDur = -1;

    const stopFrame = () => {
      unsubFrame?.();
      unsubFrame = null;
    };

    const syncFromTelemetry = (posMs: number, dataDurMs: number, force = false) => {
      if (isDraggingRef.current || optimisticSeekMsRef.current !== null) {
        return;
      }
      if (!force && posMs === lastSyncedPos && dataDurMs === lastSyncedDur) {
        return;
      }
      lastSyncedPos = posMs;
      lastSyncedDur = dataDurMs;
      const dur = dataDurMs > 0 ? dataDurMs : durationMsRef.current;
      const liveRatio = dur > 0 ? Math.max(0, Math.min(1, posMs / dur)) : 0;
      syncLeftTimeMs(posMs);
      syncWaveformColors(liveRatio);

      // 被动播放期间仅当轨道物理位移 >= 0.35px 或发生回卷时推进 MotionValue，消除亚像素级高频 Framer Motion 错相提交
      const trackW = grooveWidthMv.get() || 440;
      const prevR = prevRatioRef.current;
      const isWrapBack = prevR - liveRatio > 0.008;
      if (force || isWrapBack || Math.abs(liveRatio - prevR) * trackW >= 0.35) {
        applyVisualRatio(liveRatio, true);
      }
    };

    const tickProgress = () => {
      syncFromTelemetry(realtimeBus.positionMs, realtimeBus.durationMs);
      if (!realtimeBus.isPlaying) {
        stopFrame();
      }
    };

    const ensureFrame = () => {
      if (!unsubFrame) {
        unsubFrame = subscribeStageFrame(tickProgress);
      }
    };

    if (realtimeBus.isPlaying) {
      ensureFrame();
    }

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

      if (data.isPlaying) {
        ensureFrame();
      } else {
        syncFromTelemetry(data.positionMs, data.durationMs, true);
      }
    });

    return () => {
      unsubscribe();
      stopFrame();
    };
  }, [applyVisualRatio, grooveWidthMv, syncLeftTimeMs, syncWaveformColors]);

  useLayoutEffect(() => {
    if (isDragging && dragRatio !== null) {
      const targetMs = Math.round(dragRatio * (durationMs || 0));
      applyVisualRatio(dragRatio, false);
      syncLeftTimeMs(targetMs, true);
      syncWaveformColors(dragRatio, true);
      return;
    }
    if (optimisticSeekMs !== null) {
      const targetRatio =
        durationMs > 0 ? Math.max(0, Math.min(1, optimisticSeekMs / durationMs)) : 0;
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
      rewindCtrlRef.current?.stop();
      rewindCtrlRef.current = null;
    };
  }, []);

  const abLeftPercent = useTransform([visualRatio, aRatioMv, bRatioMv], (values: number[]) => {
    const [cur, a, b] = values;
    if (a < 0) return "0%";
    const left = b >= 0 ? Math.min(a, b) : Math.min(a, cur);
    return `${left * 100}%`;
  });
  const abWidthPercent = useTransform([visualRatio, aRatioMv, bRatioMv], (values: number[]) => {
    const [cur, a, b] = values;
    if (a < 0) return "0%";
    const width = b >= 0 ? Math.abs(b - a) : Math.abs(cur - a);
    return `${width * 100}%`;
  });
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

  return {
    grooveMetrics,
    isDragging,
    isExpanded,
    hoverRatio,
    activePositionMs,
    waveformHeights,
    abLeftPercent,
    abWidthPercent,
    playedBarTransform,
    glowTransform,
    thumbTransform,
    handlePointerEnter,
    handlePointerLeave,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
  };
}
