import React, { useCallback, useEffect, useRef, useState } from "react";
import { LyricLine } from "../../../types/library";
import { boostLyricScrollFrameRate } from "../../../utils/framePacer";

export interface UseLyricWheelScrubOptions {
  trackId: number | undefined;
  lyrics: LyricLine[];
  activeLyricIndex: number;
  onSeek: (timeMs: number) => void;
}

/**
 * 歌词舞台滚轮寻轨与跳播锁定 Hook：
 * - 区分鼠标离散刻度与触控板惯性滑动，rAF 合批避免高频滚轮引发单帧多次 React diff
 * - 维护 seekLockTargetRef 防止后端 IPC 回传新进度前视图闪回旧行
 * - 指针移出 800ms 自动交由弹簧动画归位
 */
export function useLyricWheelScrub({
  trackId,
  lyrics,
  activeLyricIndex,
  onSeek,
}: UseLyricWheelScrubOptions) {
  const activeLyricIndexRef = useRef<number>(activeLyricIndex);
  activeLyricIndexRef.current = activeLyricIndex;

  const seekLockTargetRef = useRef<{ index: number; timeMs: number } | null>(null);
  const seekTimeoutRef = useRef<number | null>(null);

  const [isScrubbing, setIsScrubbing] = useState<boolean>(false);
  const [scrubIndex, setScrubIndex] = useState<number>(activeLyricIndex);

  const wheelAccumRef = useRef<number>(0);
  const lastWheelTimeRef = useRef<number>(0);
  const lastWheelDeltaAbsRef = useRef<number>(0);
  const pendingWheelStepsRef = useRef<number>(0);
  const wheelRafRef = useRef<number | null>(null);
  const isPointerInsideRef = useRef<boolean>(false);
  const leaveTimerRef = useRef<number | null>(null);

  const clearLeaveTimer = useCallback(() => {
    if (leaveTimerRef.current !== null) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
  }, []);

  const clearSeekLock = useCallback(() => {
    seekLockTargetRef.current = null;
    if (seekTimeoutRef.current !== null) {
      clearTimeout(seekTimeoutRef.current);
      seekTimeoutRef.current = null;
    }
  }, []);

  const resolveSeekLockAtPosition = useCallback((pos: number) => {
    const target = seekLockTargetRef.current;
    if (!target) return;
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
  }, []);

  const lockedIndex = seekLockTargetRef.current ? seekLockTargetRef.current.index : null;
  const viewCenterIndex = isScrubbing
    ? scrubIndex
    : lockedIndex !== null
    ? lockedIndex
    : activeLyricIndex;

  useEffect(() => {
    if (!isScrubbing && !seekLockTargetRef.current) {
      setScrubIndex(activeLyricIndex);
    }
  }, [activeLyricIndex, isScrubbing]);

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
    // 主界面歌词自动滚动或手动滚轮滚动期间，在 >=120Hz 屏上临时提频至最高 120Hz（低刷屏自动保持 60Hz）
    boostLyricScrollFrameRate(800);
  }

  const prevTrackIdForResetRef = useRef<number | undefined>(trackId);

  useEffect(() => {
    // 跳过首次挂载时的强制归零，保留冷启动断点对应的初始歌词索引
    if (prevTrackIdForResetRef.current === trackId) {
      return;
    }
    prevTrackIdForResetRef.current = trackId;

    clearLeaveTimer();
    clearSeekLock();
    if (wheelRafRef.current !== null) {
      cancelAnimationFrame(wheelRafRef.current);
      wheelRafRef.current = null;
    }
    const anchorIdx = activeLyricIndexRef.current;
    epochRef.current = 0;
    prevCenterIndexRef.current = anchorIdx;
    jumpDirRef.current = 1;
    stepDeltaRef.current = 0;
    pendingWheelStepsRef.current = 0;
    wheelAccumRef.current = 0;
    lastWheelDeltaAbsRef.current = 0;
    setIsScrubbing(false);
    setScrubIndex(anchorIdx);
  }, [trackId, clearLeaveTimer, clearSeekLock]);

  useEffect(() => {
    return () => {
      clearLeaveTimer();
      clearSeekLock();
      if (wheelRafRef.current !== null) {
        cancelAnimationFrame(wheelRafRef.current);
        wheelRafRef.current = null;
      }
      pendingWheelStepsRef.current = 0;
    };
  }, [clearLeaveTimer, clearSeekLock]);

  const triggerSnapBack = useCallback(() => {
    boostLyricScrollFrameRate(800);
    setIsScrubbing(false);
    setScrubIndex(activeLyricIndexRef.current);
    stepDeltaRef.current = 0;
  }, []);

  const startLeaveTimer = useCallback(() => {
    clearLeaveTimer();
    leaveTimerRef.current = window.setTimeout(() => {
      if (!seekLockTargetRef.current && !isPointerInsideRef.current) {
        triggerSnapBack();
      }
      leaveTimerRef.current = null;
    }, 800);
  }, [clearLeaveTimer, triggerSnapBack]);

  const handlePointerEnter = useCallback(() => {
    isPointerInsideRef.current = true;
    clearLeaveTimer();
  }, [clearLeaveTimer]);

  const handlePointerLeave = useCallback(() => {
    isPointerInsideRef.current = false;
    if (isScrubbing && !seekLockTargetRef.current) {
      startLeaveTimer();
    }
  }, [isScrubbing, startLeaveTimer]);

  const handleWheel = useCallback(
    (e: React.WheelEvent) => {
      if (!lyrics || lyrics.length === 0) return;
      if (e.deltaY === 0) return;

      isPointerInsideRef.current = true;
      clearLeaveTimer();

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

      // Windows 鼠标滚轮单格像素值常见为 100~150px，区分离散刻度与触控板连续惯性滑动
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

      boostLyricScrollFrameRate(800);
      pendingWheelStepsRef.current += clampedSteps;

      if (wheelRafRef.current === null) {
        wheelRafRef.current = requestAnimationFrame(() => {
          wheelRafRef.current = null;
          const deltaSteps = Math.max(-4, Math.min(4, pendingWheelStepsRef.current));
          pendingWheelStepsRef.current = 0;
          if (deltaSteps === 0) return;

          clearSeekLock();
          setIsScrubbing(true);
          setScrubIndex((prev) => Math.min(Math.max(prev + deltaSteps, 0), lyrics.length - 1));

          if (!isPointerInsideRef.current) {
            startLeaveTimer();
          }
        });
      }
    },
    [lyrics, clearLeaveTimer, clearSeekLock, startLeaveTimer]
  );

  // 仅允许在寻轨状态下点击焦点行跳播，防止普通浏览期间误触
  const handleFocusLineSeek = useCallback(
    (timeMs: number, targetIdx: number, isFocusLine: boolean) => {
      if (!isScrubbing || !isFocusLine) {
        return;
      }

      seekLockTargetRef.current = { index: targetIdx, timeMs };
      setScrubIndex(targetIdx);
      prevCenterIndexRef.current = targetIdx;
      stepDeltaRef.current = 0;

      setIsScrubbing(false);
      clearLeaveTimer();

      onSeek(timeMs);

      if (seekTimeoutRef.current !== null) {
        clearTimeout(seekTimeoutRef.current);
      }
      seekTimeoutRef.current = window.setTimeout(() => {
        seekLockTargetRef.current = null;
        seekTimeoutRef.current = null;
      }, 1200);
    },
    [isScrubbing, clearLeaveTimer, onSeek]
  );

  const isScrubIndicatorActive = isScrubbing && !seekLockTargetRef.current;

  return {
    isScrubbing,
    isScrubIndicatorActive,
    lockedIndex,
    viewCenterIndex,
    epochRef,
    jumpDirRef,
    stepDeltaRef,
    resolveSeekLockAtPosition,
    handlePointerEnter,
    handlePointerLeave,
    handleWheel,
    handleFocusLineSeek,
  };
}
