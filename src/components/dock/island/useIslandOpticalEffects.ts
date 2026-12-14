import React, { useCallback, useEffect, useRef } from "react";
import { animate, useMotionValue } from "framer-motion";
import { realtimeBus } from "../../../stores/realtimeBus";
import { buildIslandBoxShadow } from "./constants";
import type { DockHoverCursor } from "./DockSlotItem";

export interface UseIslandOpticalEffectsOptions {
  islandRef: React.RefObject<HTMLDivElement | null>;
  glareRef: React.RefObject<HTMLDivElement | null>;
  containerRef: React.RefObject<HTMLDivElement | null>;
  isDark: boolean;
  suspended: boolean;
}

/**
 * 底部控制岛高频光学与悬停坐标采样 Hook：
 * - 频谱阴影 0.02 阈值节流直写（窗口休眠期短路）
 * - 缓存控制岛与按钮行 DOMRect（ResizeObserver + resize 更新），指针滑过零强制重排
 * - 以 MotionValue 驱动光标高光与 9 个槽位高斯力场，实现滑过底栏零 React 重渲染
 */
export function useIslandOpticalEffects({
  islandRef,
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
    let lastPulse = -1;
    const applyShadow = (pulse: number) => {
      if (!islandRef.current) return;
      islandRef.current.style.boxShadow = buildIslandBoxShadow(isDarkRef.current, pulse);
    };
    applyShadow(0);

    const unsubscribe = realtimeBus.subscribe((state) => {
      if (suspendedRef.current || !islandRef.current) return;
      if (!state.isPlaying || state.spectrumLength === 0) {
        if (lastPulse !== 0) {
          lastPulse = 0;
          applyShadow(0);
        }
        return;
      }
      const count = Math.min(20, state.spectrumLength);
      let sum = 0;
      for (let i = 0; i < count; i++) sum += state.spectrum[i] || 0;
      const energy = Math.min(sum / count, 1);
      const pulse = energy * 0.28;
      if (Math.abs(pulse - lastPulse) > 0.02) {
        lastPulse = pulse;
        applyShadow(pulse);
      }
    });

    return () => unsubscribe();
  }, [isDark, islandRef]);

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
