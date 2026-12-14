import React, { useCallback, useEffect, useRef, useState } from "react";
import { animate, useSpring } from "framer-motion";
import { realtimeBus } from "../../../stores/realtimeBus";

// 唱臂循迹角度常量（248×248 底座坐标系，轴承圆心 217.5, 30.5，黑胶 210×210，停靠支架 240.22, 148.30）
export const TONEARM_PARK_ANGLE = -19.1;
export const TONEARM_START_ANGLE = -9.6;
export const TONEARM_END_ANGLE = 9.6;
export const TONEARM_SWEEP_SPAN = TONEARM_END_ANGLE - TONEARM_START_ANGLE;

const USER_SEEK_GUARD_MS = 650;
const BASS_ENERGY_STEP_THRESHOLD = 0.02;

export interface UseTurntableKinematicsOptions {
  trackId: number | null;
  trackDurationMs: number;
  durationMs: number;
  positionMs?: number;
  isPlaying: boolean;
  suspended: boolean;
  isFullVinylMode: boolean;
  bassEnergy?: number;
  sleeveRef: React.RefObject<HTMLDivElement | null>;
}

/**
 * 唱机动力学状态机：
 * - 黑胶角速度惯性加减速 rAF 与微翘蝴蝶高光摆动
 * - 切歌换盘、暂停落稳与同曲单曲循环归位（自动排除用户主动 Seek 与无缝切歌首帧）
 * - 唱臂循迹弹簧直驱（零 React 重渲染）
 * - 封套叶子 DOM `--bass-energy` 节流直写（裸盘/暂停/休眠期自动停写）
 */
export function useTurntableKinematics({
  trackId,
  trackDurationMs,
  durationMs,
  positionMs,
  isPlaying,
  suspended,
  isFullVinylMode,
  bassEnergy,
  sleeveRef,
}: UseTurntableKinematicsOptions) {
  const [isDiscSwapping, setIsDiscSwapping] = useState<boolean>(false);
  const [isCueUp, setIsCueUp] = useState<boolean>(false);
  const [overrideAngle, setOverrideAngle] = useState<number | null>(null);

  const discRef = useRef<HTMLDivElement>(null);
  const sheenRef = useRef<HTMLImageElement>(null);
  const angleRef = useRef<number>(0);
  const velocityRef = useRef<number>(0); // deg/s
  const lastTimeRef = useRef<number>(performance.now());
  const rafIdRef = useRef<number | null>(null);
  const wasSuspendedRef = useRef<boolean>(suspended);

  const applyDiscOpticalPose = useCallback((angleDeg: number) => {
    if (discRef.current) {
      discRef.current.style.transform = `rotate(${angleDeg.toFixed(2)}deg) translateZ(0)`;
    }
    if (sheenRef.current) {
      const rad = (angleDeg * Math.PI) / 180;
      const wobbleDeg = Math.sin(rad) * 3.2 + Math.sin(rad * 2 + 0.85) * 1.2;
      const sheenOpacity =
        0.39 + 0.12 * Math.sin(rad + 0.5) + 0.055 * Math.cos(rad * 2 - 0.7);
      sheenRef.current.style.transform = `rotate(${wobbleDeg.toFixed(2)}deg) translateZ(0)`;
      sheenRef.current.style.opacity = sheenOpacity.toFixed(3);
    }
  }, []);

  useEffect(() => {
    if (suspended) {
      wasSuspendedRef.current = true;
      if (!isPlaying) {
        velocityRef.current = 0;
      }
      return;
    }

    if (wasSuspendedRef.current) {
      wasSuspendedRef.current = false;
      if (isPlaying) {
        velocityRef.current = Math.max(velocityRef.current, 48);
      }
    }

    if (!isPlaying && velocityRef.current === 0) {
      return;
    }

    const loop = (now: number) => {
      const dt = Math.min((now - lastTimeRef.current) / 1000, 0.1);
      lastTimeRef.current = now;

      if (isPlaying) {
        velocityRef.current += (48 - velocityRef.current) * Math.min(dt * 3.5, 1);
      } else {
        velocityRef.current *= Math.pow(0.94, dt * 60);
        if (Math.abs(velocityRef.current) < 0.05) {
          velocityRef.current = 0;
        }
      }

      if (velocityRef.current > 0.001) {
        angleRef.current = (angleRef.current + velocityRef.current * dt) % 360;
        applyDiscOpticalPose(angleRef.current);
      }

      if (!isPlaying && velocityRef.current === 0) {
        rafIdRef.current = null;
        return;
      }

      rafIdRef.current = requestAnimationFrame(loop);
    };

    lastTimeRef.current = performance.now();
    rafIdRef.current = requestAnimationFrame(loop);

    return () => {
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [isPlaying, suspended, applyDiscOpticalPose]);

  useEffect(() => {
    applyDiscOpticalPose(angleRef.current);
  }, [applyDiscOpticalPose]);

  const prevTrackIdRef = useRef<number | null>(trackId);
  const currentTrackIdRef = useRef<number | null>(trackId);
  currentTrackIdRef.current = trackId;
  const prevBusTrackIdRef = useRef<number | null>(realtimeBus.trackId);
  const wasPlayingForCueRef = useRef<boolean>(isPlaying);
  const prevPositionRef = useRef<number>(realtimeBus.positionMs);
  const cueSeqIdRef = useRef<number>(0);
  const activeCueControlsRef = useRef<Array<{ stop: () => void }>>([]);

  const cancelCueSequence = useCallback(() => {
    cueSeqIdRef.current += 1;
    for (const ctrl of activeCueControlsRef.current) {
      ctrl.stop();
    }
    activeCueControlsRef.current = [];
  }, []);

  const awaitMotionBeat = useCallback((durationSec: number, seqId: number): Promise<boolean> => {
    return new Promise((resolve) => {
      if (cueSeqIdRef.current !== seqId) {
        resolve(false);
        return;
      }
      const ctrl = animate(0, 1, {
        duration: durationSec,
        ease: "linear",
        onComplete: () => resolve(cueSeqIdRef.current === seqId),
        onStop: () => resolve(false),
      });
      activeCueControlsRef.current.push(ctrl);
    });
  }, []);

  const runCueToStartSequence = useCallback(
    async (isFirstSpin: boolean, withDiscSwap: boolean) => {
      cancelCueSequence();
      const seqId = cueSeqIdRef.current;

      if (withDiscSwap && !isFirstSpin) {
        setIsDiscSwapping(true);
      }
      setIsCueUp(true);
      setOverrideAngle(TONEARM_START_ANGLE);

      if (withDiscSwap && !isFirstSpin) {
        const swapDone = await awaitMotionBeat(0.16, seqId);
        if (!swapDone) return;
        setIsDiscSwapping(false);
        const cueDownReady = await awaitMotionBeat(0.16, seqId);
        if (!cueDownReady) return;
      } else {
        const cueDownReady = await awaitMotionBeat(0.3, seqId);
        if (!cueDownReady) return;
      }

      setOverrideAngle(null);
      setIsCueUp(false);
    },
    [awaitMotionBeat, cancelCueSequence]
  );

  useEffect(() => {
    const isTrackChanged = trackId !== null && trackId !== prevTrackIdRef.current;
    const isFirstSpin = prevTrackIdRef.current === null;
    const wasPlaying = wasPlayingForCueRef.current;
    prevTrackIdRef.current = trackId;
    wasPlayingForCueRef.current = isPlaying;
    if (isTrackChanged) {
      prevPositionRef.current = 0;
      prevBusTrackIdRef.current = trackId;
    }

    if (!isPlaying) {
      cancelCueSequence();
      setIsDiscSwapping(false);
      setOverrideAngle(null);
      if (wasPlaying) {
        const seqId = cueSeqIdRef.current;
        setIsCueUp(true);
        void awaitMotionBeat(0.3, seqId).then((ok) => {
          if (ok) {
            setIsCueUp(false);
          }
        });
      } else {
        setIsCueUp(false);
      }
      return () => {
        cancelCueSequence();
      };
    }

    if (isTrackChanged) {
      velocityRef.current = Math.min(velocityRef.current, 14);
      void runCueToStartSequence(isFirstSpin, true);
    } else {
      cancelCueSequence();
      const seqId = cueSeqIdRef.current;
      setOverrideAngle(null);
      setIsCueUp(true);
      void awaitMotionBeat(0.32, seqId).then((ok) => {
        if (ok) {
          setIsCueUp(false);
        }
      });
    }

    return () => {
      cancelCueSequence();
    };
  }, [trackId, isPlaying, cancelCueSequence, awaitMotionBeat, runCueToStartSequence]);

  const initialRatio = (() => {
    const dur = durationMs > 0 ? durationMs : trackDurationMs;
    const pos = positionMs ?? realtimeBus.positionMs;
    return dur > 0 ? Math.min(Math.max(pos / dur, 0), 1) : 0;
  })();
  const lastRatioRef = useRef<number>(initialRatio);
  const overrideAngleRef = useRef<number | null>(overrideAngle);
  overrideAngleRef.current = overrideAngle;
  const isPlayingRef = useRef<boolean>(isPlaying);
  isPlayingRef.current = isPlaying;
  const suspendedRef = useRef<boolean>(suspended);
  suspendedRef.current = suspended;
  const isFullVinylModeRef = useRef<boolean>(isFullVinylMode);
  isFullVinylModeRef.current = isFullVinylMode;
  const durationMsRef = useRef<number>(durationMs);
  durationMsRef.current = durationMs;
  const trackDurationRef = useRef<number>(trackDurationMs);
  trackDurationRef.current = trackDurationMs;
  const lastSleeveEnergyRef = useRef<number>(0);

  const initialArmAngle =
    overrideAngle !== null
      ? overrideAngle
      : !isPlaying
      ? TONEARM_PARK_ANGLE
      : TONEARM_START_ANGLE + initialRatio * TONEARM_SWEEP_SPAN;

  const armSpringAngle = useSpring(initialArmAngle, { stiffness: 120, damping: 20 });
  const prevSuspendedForArmRef = useRef<boolean>(suspended);

  useEffect(() => {
    if (bassEnergy !== undefined || suspended || isFullVinylMode || !isPlaying) {
      if (lastSleeveEnergyRef.current !== 0) {
        lastSleeveEnergyRef.current = 0;
        sleeveRef.current?.style.setProperty("--bass-energy", "0");
      }
    }
  }, [bassEnergy, suspended, isFullVinylMode, isPlaying, sleeveRef]);

  useEffect(() => {
    const unsubscribe = realtimeBus.subscribe((state) => {
      // 封套可见且播放中时，按 0.02 阈值节流直写至封套叶子 DOM，避免污染主舞台祖先节点
      if (
        bassEnergy === undefined &&
        !suspendedRef.current &&
        !isFullVinylModeRef.current &&
        sleeveRef.current
      ) {
        let energy = 0;
        if (state.isPlaying && state.spectrumLength > 0) {
          const sampleCount = Math.min(20, state.spectrumLength);
          let sum = 0;
          for (let i = 0; i < sampleCount; i++) {
            sum += state.spectrum[i] || 0;
          }
          energy = Math.min(sum / sampleCount, 1);
        }
        if (
          (energy === 0 && lastSleeveEnergyRef.current !== 0) ||
          Math.abs(energy - lastSleeveEnergyRef.current) >= BASS_ENERGY_STEP_THRESHOLD
        ) {
          lastSleeveEnergyRef.current = energy;
          sleeveRef.current.style.setProperty("--bass-energy", energy.toFixed(2));
        }
      }

      const dur = durationMsRef.current > 0 ? durationMsRef.current : trackDurationRef.current;
      if (dur <= 0) return;

      const busTrackId = state.trackId;
      const trackSwitchedInBus =
        busTrackId !== null &&
        prevBusTrackIdRef.current !== null &&
        busTrackId !== prevBusTrackIdRef.current;
      if (busTrackId !== null) {
        prevBusTrackIdRef.current = busTrackId;
      }

      const isRecentUserSeek =
        performance.now() - realtimeBus.lastUserSeekAt < USER_SEEK_GUARD_MS;
      const isSameTrackAsReact =
        busTrackId === null ||
        currentTrackIdRef.current === null ||
        busTrackId === currentTrackIdRef.current;

      // 仅在同曲自然从末尾回绕至开头且非用户主动 Seek / 切歌首帧时触发单曲循环归位序列
      if (
        !suspendedRef.current &&
        !trackSwitchedInBus &&
        !isRecentUserSeek &&
        isSameTrackAsReact &&
        prevPositionRef.current > dur * 0.9 &&
        state.positionMs < dur * 0.1 &&
        state.isPlaying
      ) {
        void runCueToStartSequence(false, false);
      }
      prevPositionRef.current = state.positionMs;

      const currentR = Math.min(Math.max(state.positionMs / dur, 0), 1);
      if (Math.abs(currentR - lastRatioRef.current) >= 0.001) {
        lastRatioRef.current = currentR;
        if (!suspendedRef.current && overrideAngleRef.current === null && isPlayingRef.current) {
          armSpringAngle.set(TONEARM_START_ANGLE + currentR * TONEARM_SWEEP_SPAN);
        }
      }
    });
    return unsubscribe;
  }, [armSpringAngle, bassEnergy, runCueToStartSequence, sleeveRef]);

  useEffect(() => {
    const justRestored = prevSuspendedForArmRef.current && !suspended;
    prevSuspendedForArmRef.current = suspended;

    const dur = durationMs > 0 ? durationMs : trackDurationMs;
    const pos = realtimeBus.positionMs;
    const freshRatio = dur > 0 ? Math.min(Math.max(pos / dur, 0), 1) : lastRatioRef.current;
    lastRatioRef.current = freshRatio;

    const target =
      overrideAngle !== null
        ? overrideAngle
        : !isPlaying
        ? TONEARM_PARK_ANGLE
        : TONEARM_START_ANGLE + freshRatio * TONEARM_SWEEP_SPAN;

    if (justRestored) {
      armSpringAngle.jump(target);
      return;
    }

    armSpringAngle.set(target);
  }, [armSpringAngle, suspended, durationMs, trackDurationMs, overrideAngle, isPlaying]);

  return {
    discRef,
    sheenRef,
    isDiscSwapping,
    isCueUp,
    armSpringAngle,
  };
}
