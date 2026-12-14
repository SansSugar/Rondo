import React, { useRef, useEffect, useLayoutEffect, useState, useCallback } from "react";
import { realtimeBus } from "../../../stores/realtimeBus";
import { poolSpectrumRange, shapeOrderedSpectrum } from "../../../utils/spectrumShaping";
import { useResolvedTheme } from "../../../utils/theme";
import {
  EQ_BAR_COUNT,
  EQ_CANVAS_PADDING_LEFT,
  EQ_CANVAS_PADDING_RIGHT,
  EQ_CANVAS_PADDING_Y,
  RgbTuple,
  drawEqCurveScene,
  parseRgbTuple,
} from "./drawEqCurveScene";

// 缓存最近测量的容器逻辑尺寸，避免二次切入面板时首帧 Canvas 尺寸跳变
let cachedEqCanvasDims = { width: 718, height: 263 };

export interface EqCurveCanvasProps {
  bands: number[];
  enabled: boolean;
  suspended: boolean;
  hoveredBand: number | null;
  onHoveredBandChange: (bandIndex: number | null) => void;
  onBandChange: (bandIndex: number, gainDb: number) => void;
}

export { EQ_CANVAS_PADDING_LEFT, EQ_CANVAS_PADDING_RIGHT };

/**
 * 10 段均衡器交互式频响曲线画布：
 * - 帧率无关半隐式欧拉弹簧与实时频谱背景；
 * - 静音且全部弹簧/微交互收敛后自动停摆 rAF，按需唤醒零空转；
 * - `--ambient-accent-rgb` 缓存于主色变化时刷新，移出 60fps 帧循环。
 */
export const EqCurveCanvas: React.FC<EqCurveCanvasProps> = ({
  bands,
  enabled,
  suspended,
  hoveredBand,
  onHoveredBandChange,
  onBandChange,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [canvasDimensions, setCanvasDimensions] = useState(cachedEqCanvasDims);
  const [isDragging, setIsDragging] = useState(false);

  const isDark = useResolvedTheme() === "dark";
  const isDarkRef = useRef(isDark);
  isDarkRef.current = isDark;

  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;

  const bandsRef = useRef(bands);
  const enabledRef = useRef(enabled);
  const hoveredBandRef = useRef(hoveredBand);
  const isDraggingRef = useRef(isDragging);
  const dragBandRef = useRef<number | null>(null);
  const dragStartYRef = useRef<number>(0);
  const dragMovedRef = useRef<boolean>(false);

  enabledRef.current = enabled;
  hoveredBandRef.current = hoveredBand;
  isDraggingRef.current = isDragging;

  // 弹簧与微交互动画状态（全量驻留 ref，避免状态变更触发 rAF 循环重建）
  const currentBandsRef = useRef<number[]>(bands.map(() => 0));
  const bandVelocitiesRef = useRef<number[]>(bands.map(() => 0));
  const bandDelaysRef = useRef<number[]>(bands.map((_, idx) => idx * 0.012));
  const hoverProgressRef = useRef<number[]>(bands.map(() => 0));
  const dragProgressRef = useRef<number[]>(bands.map(() => 0));
  const pulseProgressRef = useRef<number[]>(bands.map(() => 0));
  const labelSideRef = useRef<number[]>(bands.map((g) => (g >= -0.05 ? -1 : 1)));
  const enabledProgressRef = useRef<number>(enabled ? 1 : 0);

  const displayBarsRef = useRef<Float32Array>(new Float32Array(EQ_BAR_COUNT));
  const rawSpectrumBufRef = useRef<Float32Array>(new Float32Array(EQ_BAR_COUNT));
  const shapedSpectrumBufRef = useRef<Float32Array>(new Float32Array(EQ_BAR_COUNT));
  const lastFrameTimeRef = useRef<number>(performance.now());
  const rafIdRef = useRef<number | null>(null);
  const accentTupleRef = useRef<RgbTuple>(isDark ? [245, 158, 11] : [162, 99, 7]);
  const wakeLoopRef = useRef<() => void>(() => {});

  const refreshAccentTuple = useCallback(() => {
    const rootEl = document.getElementById("main-window-root");
    const fallback: RgbTuple = isDarkRef.current ? [245, 158, 11] : [162, 99, 7];
    accentTupleRef.current = parseRgbTuple(
      rootEl?.style.getPropertyValue("--ambient-accent-rgb")?.trim(),
      fallback
    );
  }, []);

  // 绘制前通过 clientWidth/clientHeight 测量未受 transform 影响的布局尺寸，避免首帧尺寸跳变
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const applyDims = (rawW: number, rawH: number) => {
      const nextW = Math.floor(rawW);
      const nextH = Math.floor(rawH);
      if (nextW > 0 && nextH > 0) {
        cachedEqCanvasDims = { width: nextW, height: nextH };
        setCanvasDimensions((prev) =>
          prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }
        );
      }
    };

    applyDims(container.clientWidth, container.clientHeight);

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        applyDims(width, height);
      }
    });

    ro.observe(container);
    return () => ro.disconnect();
  }, []);

  const getGeometry = useCallback(() => {
    const width = canvasDimensions.width;
    const height = canvasDimensions.height;
    const usableWidth = Math.max(1, width - EQ_CANVAS_PADDING_LEFT - EQ_CANVAS_PADDING_RIGHT);
    const usableHeight = Math.max(1, height - EQ_CANVAS_PADDING_Y * 2);
    const centerY = height / 2;
    return { width, height, usableWidth, usableHeight, centerY };
  }, [canvasDimensions]);

  const getX = useCallback(
    (index: number, count: number) => {
      const { usableWidth } = getGeometry();
      return EQ_CANVAS_PADDING_LEFT + (index / Math.max(1, count - 1)) * usableWidth;
    },
    [getGeometry]
  );

  const getY = useCallback(
    (db: number) => {
      const { centerY, usableHeight } = getGeometry();
      const halfHeight = usableHeight / 2;
      const clamped = Math.max(-12, Math.min(12, db));
      return centerY - (clamped / 12) * halfHeight;
    },
    [getGeometry]
  );

  const getDbFromY = useCallback(
    (y: number) => {
      const { centerY, usableHeight } = getGeometry();
      const halfHeight = usableHeight / 2;
      const ratio = (centerY - y) / halfHeight;
      return Math.max(-12, Math.min(12, ratio * 12));
    },
    [getGeometry]
  );

  useEffect(() => {
    if (suspended) return;

    refreshAccentTuple();

    const renderLoop = (now: number) => {
      rafIdRef.current = null;
      if (suspendedRef.current) return;

      const dt = Math.min(Math.max((now - lastFrameTimeRef.current) / 1000, 0.001), 0.05);
      lastFrameTimeRef.current = now;

      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const dpr = window.devicePixelRatio || 1;
      const { width, height, usableWidth, centerY } = getGeometry();

      if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
        canvas.width = width * dpr;
        canvas.height = height * dpr;
      }

      const targetBands = bandsRef.current;
      const bandCount = targetBands.length;
      const current = currentBandsRef.current;
      const velocities = bandVelocitiesRef.current;
      const delays = bandDelaysRef.current;
      const hoverProgress = hoverProgressRef.current;
      const dragProgress = dragProgressRef.current;
      const pulseProgress = pulseProgressRef.current;
      const labelSides = labelSideRef.current;
      const activeDragBand = isDraggingRef.current ? dragBandRef.current : null;
      const activeHoverBand = hoveredBandRef.current;

      // 半隐式欧拉固定子步积分：在 60Hz~240Hz 显示器上保持一致的琴弦阻尼物理质感
      const subSteps = Math.max(1, Math.ceil(dt / (1 / 120)));
      const stepDt = dt / subSteps;
      const stiffness = 230;
      const damping = 21.5;

      let allSpringsSettled = true;
      let allInterpolationsSettled = true;
      let allLabelsSettled = true;

      for (let i = 0; i < bandCount; i++) {
        if (activeDragBand === i && dragMovedRef.current) {
          current[i] = targetBands[i];
          velocities[i] = 0;
          delays[i] = 0;
        } else if (delays[i] > 0) {
          delays[i] = Math.max(0, delays[i] - dt);
          allSpringsSettled = false;
        } else {
          const target = targetBands[i];
          let pos = current[i];
          let vel = velocities[i];
          for (let s = 0; s < subSteps; s++) {
            const force = (target - pos) * stiffness - vel * damping;
            vel += force * stepDt;
            pos += vel * stepDt;
          }
          if (Math.abs(target - pos) < 0.004 && Math.abs(vel) < 0.02) {
            pos = target;
            vel = 0;
          } else {
            allSpringsSettled = false;
          }
          current[i] = Math.max(-12.6, Math.min(12.6, pos));
          velocities[i] = vel;
        }

        const hoverTarget = activeHoverBand === i || activeDragBand === i ? 1 : 0;
        const hoverRate = hoverTarget > hoverProgress[i] ? 24 : 16;
        hoverProgress[i] += (hoverTarget - hoverProgress[i]) * (1 - Math.exp(-hoverRate * dt));
        if (Math.abs(hoverTarget - hoverProgress[i]) < 0.003) {
          hoverProgress[i] = hoverTarget;
        } else {
          allInterpolationsSettled = false;
        }

        const dragTarget = activeDragBand === i ? 1 : 0;
        const dragRate = dragTarget > dragProgress[i] ? 28 : 18;
        dragProgress[i] += (dragTarget - dragProgress[i]) * (1 - Math.exp(-dragRate * dt));
        if (Math.abs(dragTarget - dragProgress[i]) < 0.003) {
          dragProgress[i] = dragTarget;
        } else {
          allInterpolationsSettled = false;
        }

        if (pulseProgress[i] > 0) {
          pulseProgress[i] = Math.max(0, pulseProgress[i] - dt * 2.6);
          if (pulseProgress[i] > 0) {
            allInterpolationsSettled = false;
          }
        }

        const py = getY(current[i]);
        const targetGain = targetBands[i];
        const displayGain = Math.abs(current[i] - targetGain) < 0.04 ? targetGain : current[i];
        const targetSide =
          py < EQ_CANVAS_PADDING_Y + 24
            ? 1
            : py > height - EQ_CANVAS_PADDING_Y - 24
              ? -1
              : displayGain >= -0.05
                ? -1
                : 1;
        labelSides[i] += (targetSide - labelSides[i]) * (1 - Math.exp(-16 * dt));
        if (Math.abs(targetSide - labelSides[i]) < 0.004) {
          labelSides[i] = targetSide;
        } else {
          allLabelsSettled = false;
        }
      }

      const enabledTarget = enabledRef.current ? 1 : 0;
      enabledProgressRef.current +=
        (enabledTarget - enabledProgressRef.current) * (1 - Math.exp(-14 * dt));
      let enabledSettled = true;
      if (Math.abs(enabledTarget - enabledProgressRef.current) < 0.003) {
        enabledProgressRef.current = enabledTarget;
      } else {
        enabledSettled = false;
      }

      // 实时频谱包络衰减计算
      const liveSpectrum = realtimeBus.spectrum;
      const liveSpectrumLen = realtimeBus.spectrumLength;
      const displayBars = displayBarsRef.current;
      const rawBuf = rawSpectrumBufRef.current;
      const shapedBuf = shapedSpectrumBufRef.current;
      const attackFactor = 1 - Math.exp(-50 * dt);
      const decayFactor = 1 - Math.exp(-20 * dt);
      const hasSpectrum = liveSpectrumLen > 0;
      if (hasSpectrum) {
        poolSpectrumRange(liveSpectrum, liveSpectrumLen, EQ_BAR_COUNT, rawBuf);
        shapeOrderedSpectrum(rawBuf, shapedBuf, EQ_BAR_COUNT);
      }
      let hasVisibleBar = false;

      for (let i = 0; i < EQ_BAR_COUNT; i++) {
        const target = hasSpectrum ? shapedBuf[i] : 0;
        const factor = target > displayBars[i] ? attackFactor : decayFactor;
        displayBars[i] += (target - displayBars[i]) * factor;
        if (displayBars[i] > 0.005) {
          hasVisibleBar = true;
        } else if (!hasSpectrum) {
          displayBars[i] = 0;
        }
      }

      drawEqCurveScene({
        ctx,
        dpr,
        width,
        height,
        usableWidth,
        centerY,
        dark: isDarkRef.current,
        accentTuple: accentTupleRef.current,
        enabledMix: enabledProgressRef.current,
        displayBars,
        hasVisibleBar,
        currentBands: current,
        targetBands,
        hoverProgress,
        dragProgress,
        pulseProgress,
        labelSides,
        getX,
        getY,
      });

      const shouldContinue =
        isDraggingRef.current ||
        hasSpectrum ||
        hasVisibleBar ||
        !allSpringsSettled ||
        !allInterpolationsSettled ||
        !allLabelsSettled ||
        !enabledSettled;

      if (shouldContinue) {
        rafIdRef.current = requestAnimationFrame(renderLoop);
      }
    };

    const startLoopIfNeeded = () => {
      if (suspendedRef.current || rafIdRef.current !== null) return;
      lastFrameTimeRef.current = performance.now();
      rafIdRef.current = requestAnimationFrame(renderLoop);
    };

    wakeLoopRef.current = startLoopIfNeeded;
    startLoopIfNeeded();

    const unsubRealtime = realtimeBus.subscribe(() => {
      if (realtimeBus.spectrumLength > 0) {
        startLoopIfNeeded();
      }
    });

    // 监听主窗口主题色变量变更，暂停态下切歌也能即时刷新曲线染色
    const rootEl = document.getElementById("main-window-root");
    let styleObserver: MutationObserver | null = null;
    if (rootEl && typeof MutationObserver !== "undefined") {
      styleObserver = new MutationObserver(() => {
        const prev = accentTupleRef.current;
        refreshAccentTuple();
        const next = accentTupleRef.current;
        if (prev[0] !== next[0] || prev[1] !== next[1] || prev[2] !== next[2]) {
          startLoopIfNeeded();
        }
      });
      styleObserver.observe(rootEl, { attributes: true, attributeFilter: ["style"] });
    }

    return () => {
      unsubRealtime();
      styleObserver?.disconnect();
      wakeLoopRef.current = () => {};
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [suspended, getGeometry, getX, getY, refreshAccentTuple]);

  // 区分多段切换（预设/重置，施加波浪错峰）与单段调节（零延迟即时弹性响应），并按需唤醒休眠画布
  useEffect(() => {
    const prev = bandsRef.current;
    let changedCount = 0;
    for (let i = 0; i < bands.length; i++) {
      if (Math.abs(bands[i] - (prev[i] ?? 0)) > 0.01) {
        changedCount++;
      }
    }
    bandsRef.current = bands;

    if (changedCount >= 2) {
      let waveIdx = 0;
      for (let i = 0; i < bands.length; i++) {
        if (Math.abs(bands[i] - currentBandsRef.current[i]) > 0.01) {
          bandDelaysRef.current[i] = waveIdx * 0.014;
          waveIdx++;
        } else {
          bandDelaysRef.current[i] = 0;
        }
      }
    } else if (changedCount === 1) {
      for (let i = 0; i < bands.length; i++) {
        bandDelaysRef.current[i] = 0;
      }
    }
    wakeLoopRef.current();
  }, [bands]);

  useEffect(() => {
    refreshAccentTuple();
    wakeLoopRef.current();
  }, [enabled, hoveredBand, isDark, refreshAccentTuple]);

  const findNearestBand = useCallback(
    (x: number, y: number, maxRadius: number): number => {
      const current = currentBandsRef.current;
      const count = bandsRef.current.length;
      let nearestIdx = -1;
      let minDist = maxRadius;
      for (let i = 0; i < count; i++) {
        const px = getX(i, count);
        const py = getY(current[i] ?? bandsRef.current[i]);
        const dist = Math.hypot(x - px, y - py);
        if (dist < minDist) {
          minDist = dist;
          nearestIdx = i;
        }
      }
      return nearestIdx;
    },
    [getX, getY]
  );

  // 使用 Pointer Capture 锁定左键拖拽指针；按下时先保持原位（防点击/双击误偏），产生拖动位移后再即时跟手
  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    const nearestIdx = findNearestBand(x, y, 28);
    if (nearestIdx !== -1) {
      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      } catch {}
      setIsDragging(true);
      dragBandRef.current = nearestIdx;
      dragStartYRef.current = y;
      dragMovedRef.current = false;
      onHoveredBandChange(nearestIdx);
      wakeLoopRef.current();
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    if (isDraggingRef.current && dragBandRef.current !== null) {
      if (!dragMovedRef.current && Math.abs(y - dragStartYRef.current) < 2) {
        return;
      }
      dragMovedRef.current = true;
      const bandIdx = dragBandRef.current;
      const newDb = getDbFromY(y);
      const roundedDb = Math.round(newDb * 10) / 10;
      currentBandsRef.current[bandIdx] = roundedDb;
      bandVelocitiesRef.current[bandIdx] = 0;
      onBandChange(bandIdx, roundedDb);
      wakeLoopRef.current();
      return;
    }

    const nearestIdx = findNearestBand(x, y, 22);
    const nextHover = nearestIdx !== -1 ? nearestIdx : null;
    if (nextHover !== hoveredBandRef.current) {
      onHoveredBandChange(nextHover);
      wakeLoopRef.current();
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (isDraggingRef.current && dragBandRef.current !== null && dragMovedRef.current) {
      const idx = dragBandRef.current;
      currentBandsRef.current[idx] = bandsRef.current[idx];
      bandVelocitiesRef.current[idx] = 0;
    }
    setIsDragging(false);
    dragBandRef.current = null;
    dragMovedRef.current = false;
    wakeLoopRef.current();
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {}
  };

  const handlePointerLeave = () => {
    if (!isDraggingRef.current && hoveredBandRef.current !== null) {
      onHoveredBandChange(null);
      wakeLoopRef.current();
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const nearestIdx = findNearestBand(e.clientX - rect.left, e.clientY - rect.top, 24);
    if (nearestIdx !== -1) {
      bandDelaysRef.current[nearestIdx] = 0;
      pulseProgressRef.current[nearestIdx] = 1;
      onBandChange(nearestIdx, 0);
      wakeLoopRef.current();
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const nearestIdx = findNearestBand(e.clientX - rect.left, e.clientY - rect.top, 24);
    if (nearestIdx !== -1 && e.deltaY !== 0) {
      const step = e.deltaY < 0 ? 0.5 : -0.5;
      const nextDb = Math.max(
        -12,
        Math.min(12, Math.round((bandsRef.current[nearestIdx] + step) * 10) / 10)
      );
      bandDelaysRef.current[nearestIdx] = 0;
      onBandChange(nearestIdx, nextDb);
      wakeLoopRef.current();
    }
  };

  return (
    <div
      ref={containerRef}
      className="relative w-full flex-1 min-h-[180px] quartz-card overflow-hidden"
    >
      <canvas
        ref={canvasRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={handlePointerLeave}
        onDoubleClick={handleDoubleClick}
        onWheel={handleWheel}
        className="w-full h-full block touch-none"
      />
    </div>
  );
};
