import React, { useCallback, useEffect, useRef } from "react";
import { animate, useMotionValue } from "framer-motion";
import { realtimeBus } from "../../../stores/realtimeBus";
import { subscribeStageFrame } from "../../../utils/framePacer";
import type { DockHoverCursor } from "./DockSlotItem";

export interface UseIslandOpticalEffectsOptions {
  islandRef: React.RefObject<HTMLDivElement | null>;
  pulseGlowRef: React.RefObject<HTMLDivElement | null>;
  glareRef: React.RefObject<HTMLDivElement | null>;
  containerRef: React.RefObject<HTMLDivElement | null>;
  isDark: boolean;
  suspended: boolean;
}

/**
 * 底部控制岛高频光学与悬停坐标采样 Hook：
 * - 频谱外发光由独立静态阴影叠层的 GPU opacity 驱动（同相位 60Hz 节流，零 box-shadow 重绘）
 * - 缓存控制岛与按钮行 DOMRect（ResizeObserver + resize 更新），指针滑过零强制重排
 * - 以 MotionValue 驱动光标高光与 9 个槽位高斯力场，实现滑过底栏零 React 重渲染
 */
export function useIslandOpticalEffects({
  islandRef,
  pulseGlowRef,
  glareRef,
  containerRef,
  isDark,
  suspended,
}: UseIslandOpticalEffectsOptions) {
  const isDarkRef = useRef(isDark);
  isDarkRef.current = isDark;
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;

  const glareOpacity = useMotionValue(0);
  const hoverCursorMv = useMotionValue<DockHoverCursor>(null);
  const islandRectRef = useRef<DOMRect | null>(null);
  const containerRectRef = useRef<DOMRect | null>(null);
  const glareAnimCtrlRef = useRef<{ stop: () => void } | null>(null);

  useEffect(() => {
    const refreshRects = () => {
      islandRectRef.current = islandRef.current?.getBoundingClientRect() ?? null;
      containerRectRef.current = containerRef.current?.getBoundingClientRect() ?? null;
    };
    refreshRects();
    window.addEventListener("resize", refreshRects);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(refreshRects);
      if (islandRef.current) ro.observe(islandRef.current);
      if (containerRef.current) ro.observe(containerRef.current);
    }
    return () => {
      window.removeEventListener("resize", refreshRects);
      ro?.disconnect();
      glareAnimCtrlRef.current?.stop();
    };
  }, [islandRef, containerRef]);

  useEffect(() => {
    let lastOpacity = -1;
    let unsubFrame: (() => void) | null = null;

    const applyOpacity = (val: number) => {
      if (!pulseGlowRef.current) return;
      pulseGlowRef.current.style.opacity = val.toFixed(2);
    };

    const stopFrame = () => {
      unsubFrame?.();
      unsubFrame = null;
    };

    const tickGlow = () => {
      if (suspendedRef.current || !pulseGlowRef.current) return;
      if (!realtimeBus.isPlaying || realtimeBus.spectrumLength === 0) {
        if (lastOpacity !== 0) {
          lastOpacity = 0;
          applyOpacity(0);
        }
        stopFrame();
        return;
      }
      const count = Math.min(20, realtimeBus.spectrumLength);
      let sum = 0;
      for (let i = 0; i < count; i++) sum += realtimeBus.spectrum[i] || 0;
      const energy = Math.min(sum / count, 1);
      const nextOpacity = energy * 0.55;
      if (Math.abs(nextOpacity - lastOpacity) >= 0.03) {
        lastOpacity = nextOpacity;
        applyOpacity(nextOpacity);
      }
    };

    const ensureFrame = () => {
      if (!unsubFrame) {
        unsubFrame = subscribeStageFrame(tickGlow);
      }
    };

    if (realtimeBus.isPlaying && !suspendedRef.current) {
      ensureFrame();
    } else {
      lastOpacity = 0;
      applyOpacity(0);
    }

    const unsubscribe = realtimeBus.subscribe((state) => {
      if (suspendedRef.current) return;
      if (state.isPlaying) {
        ensureFrame();
      } else if (lastOpacity !== 0) {
        lastOpacity = 0;
        applyOpacity(0);
        stopFrame();
      }
    });

    return () => {
      unsubscribe();
      stopFrame();
    };
  }, [isDark, pulseGlowRef]);

  const handleIslandPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!islandRef.current || !glareRef.current) return;
      let rect = islandRectRef.current;
      if (!rect || rect.width <= 0) {
        rect = islandRef.current.getBoundingClientRect();
        islandRectRef.current = rect;
      }
      glareRef.current.style.setProperty("--cursor-x", `${e.clientX - rect.left}px`);
      glareRef.current.style.setProperty("--cursor-y", `${e.clientY - rect.top}px`);
      if (glareOpacity.get() < 0.99) {
        glareAnimCtrlRef.current?.stop();
        glareAnimCtrlRef.current = animate(glareOpacity, 1, { duration: 0.25, ease: "easeOut" });
      }
    },
    [islandRef, glareRef, glareOpacity]
  );

  const fadeOutGlare = useCallback(() => {
    glareAnimCtrlRef.current?.stop();
    glareAnimCtrlRef.current = animate(glareOpacity, 0, { duration: 0.3, ease: "easeOut" });
  }, [glareOpacity]);

  const handleContainerPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!containerRef.current) return;
      let rect = containerRectRef.current;
      if (!rect || rect.width <= 0) {
        rect = containerRef.current.getBoundingClientRect();
        containerRectRef.current = rect;
      }
      hoverCursorMv.set({
        contentX: e.clientX - rect.left,
        mouseY: e.clientY - rect.top,
      });
    },
    [containerRef, hoverCursorMv]
  );

  const setHoverCursor = useCallback(
    (metrics: DockHoverCursor) => {
      hoverCursorMv.set(metrics);
    },
    [hoverCursorMv]
  );

  return {
    glareOpacity,
    hoverCursorMv,
    handleIslandPointerMove,
    fadeOutGlare,
    handleContainerPointerMove,
    setHoverCursor,
  };
}
