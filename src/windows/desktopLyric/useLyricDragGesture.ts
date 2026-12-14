import React, { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { LyricWindowState } from "../../types/lyric";
import { LYRIC_SERIF_FONT_FAMILY, measureLyricTextWidth } from "../../utils/lyricWrap";

export interface UseLyricDragGestureOptions {
  winState: LyricWindowState;
  isTaskbar: boolean;
  displayMode: "empty" | "line";
  currentText: string;
  secondaryText: string;
  fallbackIdleLabel: string;
  fallbackIdleSub: string;
  effectiveDesktopFontSize: number;
  desktopDisplayScale: number;
  fontVersion: number;
}

/**
 * 双栖歌词拖拽手势与磁吸盒几何 Hook：
 * - 桌面模式：100ms 延迟显影拖拽框（或位移 >= 3px 立即显影），避免后端 isDragging 回推自毁重启定时器
 * - 任务栏模式：PointerCapture 监测 36px 拉出阈值切换回桌面浮窗
 * - 按当前双行歌词精确测量紧凑磁吸盒宽高
 */
export function useLyricDragGesture({
  winState,
  isTaskbar,
  displayMode,
  currentText,
  secondaryText,
  fallbackIdleLabel,
  fallbackIdleSub,
  effectiveDesktopFontSize,
  desktopDisplayScale,
  fontVersion,
}: UseLyricDragGestureOptions) {
  const dragOriginRef = useRef<{
    active: boolean;
    pulledOut: boolean;
    startScreenX: number;
    startScreenY: number;
  }>({
    active: false,
    pulledOut: false,
    startScreenX: 0,
    startScreenY: 0,
  });
  const desktopDragStartRef = useRef<{ active: boolean; x: number; y: number }>({
    active: false,
    x: 0,
    y: 0,
  });
  const dragHoldTimerRef = useRef<number | null>(null);
  const [dragFrameReady, setDragFrameReady] = useState<boolean>(false);

  const clearDragHoldTimer = () => {
    if (dragHoldTimerRef.current !== null) {
      window.clearTimeout(dragHoldTimerRef.current);
      dragHoldTimerRef.current = null;
    }
  };

  // 仅在后端退出拖拽态时清理显影状态，避免 isDragging 刚变 true 时销毁并重启 pointerdown 已启动的定时器
  useEffect(() => {
    if (!winState.isDragging) {
      clearDragHoldTimer();
      desktopDragStartRef.current.active = false;
      setDragFrameReady(false);
    }
  }, [winState.isDragging]);

  useEffect(() => {
    return () => clearDragHoldTimer();
  }, []);

  const dragBoxWidth = useMemo(() => {
    if (isTaskbar) return 264;
    let primaryW = 0;
    let secondaryW = 0;
    if (displayMode === "line") {
      primaryW = measureLyricTextWidth(currentText, {
        fontFamily: LYRIC_SERIF_FONT_FAMILY,
        fontSize: effectiveDesktopFontSize,
        fontWeight: "bold",
        letterSpacingEm: 0.025,
      });
      if (secondaryText) {
        secondaryW = measureLyricTextWidth(secondaryText, {
          fontFamily: LYRIC_SERIF_FONT_FAMILY,
          fontSize: Math.max(12, Math.round(effectiveDesktopFontSize * 0.68)),
          fontWeight: "600",
          letterSpacingEm: 0.025,
        });
      }
    } else {
      primaryW = measureLyricTextWidth(fallbackIdleLabel, {
        fontFamily: LYRIC_SERIF_FONT_FAMILY,
        fontSize: Math.max(15, effectiveDesktopFontSize - 2),
        fontWeight: "600",
        letterSpacingEm: 0.025,
      });
      if (fallbackIdleSub) {
        secondaryW = measureLyricTextWidth(fallbackIdleSub, {
          fontFamily: LYRIC_SERIF_FONT_FAMILY,
          fontSize: Math.max(12, Math.round(effectiveDesktopFontSize * 0.62)),
          fontWeight: "500",
          letterSpacingEm: 0.025,
        });
      }
    }
    const maxContentW = Math.max(primaryW, secondaryW);
    return Math.min(
      Math.round(720 * desktopDisplayScale),
      Math.max(
        Math.round(240 * desktopDisplayScale),
        Math.ceil(maxContentW) + Math.round(64 * desktopDisplayScale)
      )
    );
  }, [
    isTaskbar,
    displayMode,
    currentText,
    secondaryText,
    fallbackIdleLabel,
    fallbackIdleSub,
    effectiveDesktopFontSize,
    desktopDisplayScale,
    fontVersion,
  ]);

  const dragBoxHeight = Math.min(
    Math.round(108 * desktopDisplayScale),
    Math.max(
      Math.round(66 * desktopDisplayScale),
      Math.round(effectiveDesktopFontSize * 2.25 + 24 * desktopDisplayScale)
    )
  );

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || winState.locked) return;
    if ((e.target as HTMLElement).closest("button")) return;

    if (!isTaskbar) {
      clearDragHoldTimer();
      desktopDragStartRef.current = { active: true, x: e.screenX, y: e.screenY };
      setDragFrameReady(false);
      dragHoldTimerRef.current = window.setTimeout(() => {
        dragHoldTimerRef.current = null;
        if (desktopDragStartRef.current.active) {
          setDragFrameReady(true);
        }
      }, 100);
      invoke("start_lyric_window_drag", {
        dragBoxWidth,
        dragBoxHeight,
      }).catch(() => {});
      return;
    }

    e.currentTarget.setPointerCapture(e.pointerId);
    dragOriginRef.current = {
      active: true,
      pulledOut: false,
      startScreenX: e.screenX,
      startScreenY: e.screenY,
    };
  };

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isTaskbar) {
      const ds = desktopDragStartRef.current;
      if (ds.active && !dragFrameReady && Math.hypot(e.screenX - ds.x, e.screenY - ds.y) >= 3) {
        clearDragHoldTimer();
        setDragFrameReady(true);
      }
      return;
    }
    const drag = dragOriginRef.current;
    if (!drag.active || drag.pulledOut || winState.locked) return;

    const dx = e.screenX - drag.startScreenX;
    const dy = e.screenY - drag.startScreenY;
    if (Math.hypot(dx, dy) > 36) {
      drag.pulledOut = true;
      drag.active = false;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // 忽略释放捕获异常
      }
      invoke("pull_out_to_desktop_lyric", {
        cursorScreenX: e.screenX,
        cursorScreenY: e.screenY,
      }).catch(() => {});
    }
  };

  const handleStagePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isTaskbar) {
      clearDragHoldTimer();
      desktopDragStartRef.current.active = false;
      setDragFrameReady(false);
      invoke("finish_lyric_window_drag", { fromCancel: false }).catch(() => {});
      return;
    }
    dragOriginRef.current.active = false;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // 忽略释放捕获异常
    }
  };

  const handleStagePointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isTaskbar) {
      invoke("finish_lyric_window_drag", { fromCancel: true }).catch(() => {});
      return;
    }
    dragOriginRef.current.active = false;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // 忽略释放捕获异常
    }
  };

  return {
    dragFrameReady,
    dragBoxWidth,
    dragBoxHeight,
    handleStagePointerDown,
    handleStagePointerMove,
    handleStagePointerUp,
    handleStagePointerCancel,
  };
}
