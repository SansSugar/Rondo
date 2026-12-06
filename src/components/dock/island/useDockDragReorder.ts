import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { animate } from "framer-motion";
import { useSettingsStore } from "../../../stores/useSettingsStore";
import {
  computeSlotCenters,
  computeSlotHoverOffset,
  DEFAULT_ORDER,
  DOCK_FULL_WIDTH,
  DOCK_PADDING_X,
  DockItemId,
  DockWaveState,
  getItemWidth,
  MOTION_CONFIG,
  RipplingSlotState,
} from "./constants";

export interface UseDockDragReorderOptions {
  containerRef: React.RefObject<HTMLDivElement | null>;
  onDockPointerDown: (id: DockItemId) => void;
  onDockPointerUp: () => void;
  onDragStart: () => void;
  onItemClick: (id: DockItemId) => void;
  onSetHoverMetrics: (metrics: { contentX: number; mouseY: number } | null) => void;
  onClearHoveredDock: () => void;
}

export function useDockDragReorder({
  containerRef,
  onDockPointerDown,
  onDockPointerUp,
  onDragStart,
  onItemClick,
  onSetHoverMetrics,
  onClearHoveredDock,
}: UseDockDragReorderOptions) {
  const persistedDockOrder = useSettingsStore((s) => s.dockButtonOrder);

  const callbacksRef = useRef({
    onDockPointerDown,
    onDockPointerUp,
    onDragStart,
    onItemClick,
    onSetHoverMetrics,
    onClearHoveredDock,
  });
  callbacksRef.current = {
    onDockPointerDown,
    onDockPointerUp,
    onDragStart,
    onItemClick,
    onSetHoverMetrics,
    onClearHoveredDock,
  };

  const [order, setOrder] = useState<DockItemId[]>(() => {
    if (
      persistedDockOrder.length === DEFAULT_ORDER.length &&
      DEFAULT_ORDER.every((id) => persistedDockOrder.includes(id))
    ) {
      return persistedDockOrder as DockItemId[];
    }
    return DEFAULT_ORDER;
  });

  const [draggingId, setDraggingId] = useState<DockItemId | null>(null);
  const [targetIndex, setTargetIndex] = useState<number>(0);
  const [floatingPos, setFloatingPos] = useState<{ x: number; y: number } | null>(null);
  const [flightTarget, setFlightTarget] = useState<{ x: number; y: number } | null>(null);
  const [isOutOfBar, setIsOutOfBar] = useState(false);
  const [isFlying, setIsFlying] = useState(false);
  const [landScale, setLandScale] = useState<number>(1);
  const [landingMode, setLandingMode] = useState<"none" | "hover" | "clean">("none");
  const [isFocusDimmed, setIsFocusDimmed] = useState(false);
  const [ripplingSlot, setRipplingSlot] = useState<RipplingSlotState | null>(null);
  const rippleSeqRef = useRef<number>(0);
  const [isRippleTriggered, setIsRippleTriggered] = useState(false);
  const pendingNewOrderRef = useRef<DockItemId[] | null>(null);

  // 虚线占位槽相对静态中心的偏移：拾起时承接悬停偏移，拖离 36px 内衰减归零，落地时对齐目标悬停偏移
  const [slotMagnetOffset, setSlotMagnetOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const slotMagnetOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const pickupOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const [activeFlyDurationMs, setActiveFlyDurationMs] = useState<number>(180);
  const activeFlyDurationRef = useRef<number>(180);
  const isInPlaceReleaseRef = useRef<boolean>(false);
  const hasTriggeredRippleRef = useRef<boolean>(false);
  const flyTargetRef = useRef<{ x: number; y: number } | null>(null);
  const flyTotalDistRef = useRef<number>(0);

  // 拖拽拾起/落地时驱动周边按钮级联退暗与恢复的波次状态
  const [waveState, setWaveState] = useState<DockWaveState | null>(null);

  const waveCtrlRef = useRef<{ stop: () => void } | null>(null);
  const justFinishedCtrlRef = useRef<{ stop: () => void } | null>(null);
  const pressTimerRef = useRef<number | null>(null);
  const pointerStartPos = useRef<{ x: number; y: number } | null>(null);
  const grabOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const currentPointerPos = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const isDraggingActiveRef = useRef<boolean>(false);
  const justFinishedDragRef = useRef<boolean>(false);
  const isFlyingRef = useRef<boolean>(false);

  const orderRef = useRef<DockItemId[]>(order);
  const targetIndexRef = useRef<number>(0);
  const isOutOfBarRef = useRef<boolean>(false);
  const releaseOutsideRef = useRef<boolean>(false);
  const draggingIdRef = useRef<DockItemId | null>(null);

  useEffect(() => {
    orderRef.current = order;
  }, [order]);

  useEffect(() => {
    if (isDraggingActiveRef.current || isFlyingRef.current) return;
    if (
      persistedDockOrder.length === DEFAULT_ORDER.length &&
      DEFAULT_ORDER.every((id) => persistedDockOrder.includes(id))
    ) {
      const next = persistedDockOrder as DockItemId[];
      const same = next.every((id, i) => orderRef.current[i] === id);
      if (!same) {
        orderRef.current = next;
        setOrder(next);
      }
    }
  }, [persistedDockOrder]);

  useEffect(() => {
    targetIndexRef.current = targetIndex;
  }, [targetIndex]);

  useEffect(() => {
    isOutOfBarRef.current = isOutOfBar;
  }, [isOutOfBar]);

  useEffect(() => {
    draggingIdRef.current = draggingId;
  }, [draggingId]);

  useEffect(() => {
    return () => {
      if (waveCtrlRef.current) {
        waveCtrlRef.current.stop();
        waveCtrlRef.current = null;
      }
      if (justFinishedCtrlRef.current) {
        justFinishedCtrlRef.current.stop();
        justFinishedCtrlRef.current = null;
      }
      if (pressTimerRef.current) {
        clearTimeout(pressTimerRef.current);
        pressTimerRef.current = null;
      }
    };
  }, []);

  const slotCenters = useMemo(() => computeSlotCenters(order), [order]);

  // 拖拽时的实时预览排序，驱动 Framer Motion layout 自动补位
  const displayOrder = useMemo(() => {
    if (!draggingId) return order;
    const origIdx = order.indexOf(draggingId);
    if (origIdx === -1 || origIdx === targetIndex) return order;
    const remaining = order.filter((id) => id !== draggingId);
    const safeIdx = Math.max(0, Math.min(targetIndex, remaining.length));
    const next = [...remaining];
    next.splice(safeIdx, 0, draggingId);
    return next;
  }, [order, draggingId, targetIndex]);

  // 拖拽归位尾部（剩余距离 <= 8%）或原地松手时触发落地波纹与邻座恢复波
  const triggerLandingWaveAndRipple = useCallback(() => {
    if (hasTriggeredRippleRef.current) return;
    hasTriggeredRippleRef.current = true;
    setIsRippleTriggered(true);

    const activeDragId = draggingIdRef.current;
    if (!activeDragId) return;

    // 触发落点双层扩散波纹，生命周期由外环 onAnimationComplete 清理
    const isPlayback = activeDragId === "playback";
    const currentOffset = slotMagnetOffsetRef.current;
    const nextSeq = rippleSeqRef.current + 1;
    rippleSeqRef.current = nextSeq;
    setRipplingSlot({
      id: activeDragId,
      isPlayback,
      offsetX: currentOffset.x,
      offsetY: currentOffset.y,
      seq: nextSeq,
    });

    // 以落点为起点向两侧扩散恢复周边按钮透明度与位移
    const currentList = pendingNewOrderRef.current || orderRef.current;
    const targetCenters = computeSlotCenters(currentList);
    const activeIdx = currentList.indexOf(activeDragId);
    const landingCenterLocal = activeIdx !== -1 ? targetCenters[activeIdx] : 0;

    setIsFocusDimmed(false);
    setWaveState({ phase: "awakening", originX: landingCenterLocal, activeItemId: activeDragId });
    if (waveCtrlRef.current) {
      waveCtrlRef.current.stop();
      waveCtrlRef.current = null;
    }
    waveCtrlRef.current = animate(0, 1, {
      duration: (MOTION_CONFIG.awakeDuration + 140) / 1000,
      ease: "linear",
      onComplete: () => {
        setWaveState(null);
        waveCtrlRef.current = null;
      },
    });
  }, []);

  // 归位飞行结束时提交新排序、销毁浮动层，并在 200ms 内抑制尾随 click 误触发
  const finalizeFlightLanding = useCallback((_options?: { skipSettleBounce?: boolean }) => {
    if (!isDraggingActiveRef.current && !isFlyingRef.current) return;

    // 兜底：若飞行 onUpdate 未触发落地波纹，在此补发
    if (!hasTriggeredRippleRef.current) {
      triggerLandingWaveAndRipple();
    }

    const nextOrder = pendingNewOrderRef.current;

    if (nextOrder) {
      setOrder(nextOrder);
      orderRef.current = nextOrder;
      pendingNewOrderRef.current = null;
      useSettingsStore.getState().setDockButtonOrder(nextOrder);
    }

    flyTargetRef.current = null;
    flyTotalDistRef.current = 0;
    isDraggingActiveRef.current = false;
    draggingIdRef.current = null;
    setDraggingId(null);
    setFloatingPos(null);
    setFlightTarget(null);
    setIsFlying(false);
    isFlyingRef.current = false;
    setIsRippleTriggered(false);
    setLandingMode("none");
    setSlotMagnetOffset({ x: 0, y: 0 });
    slotMagnetOffsetRef.current = { x: 0, y: 0 };
    pickupOffsetRef.current = { x: 0, y: 0 };
    if (releaseOutsideRef.current) {
      callbacksRef.current.onClearHoveredDock();
    }

    justFinishedDragRef.current = true;
    if (justFinishedCtrlRef.current) {
      justFinishedCtrlRef.current.stop();
      justFinishedCtrlRef.current = null;
    }
    justFinishedCtrlRef.current = animate(0, 1, {
      duration: 0.2,
      ease: "linear",
      onComplete: () => {
        justFinishedDragRef.current = false;
        justFinishedCtrlRef.current = null;
      },
    });
  }, [triggerLandingWaveAndRipple]);

  const handleFlightUpdate = useCallback(
    (latestLeft: unknown, latestTop: unknown) => {
      if (
        isFlyingRef.current &&
        !hasTriggeredRippleRef.current &&
        flyTargetRef.current &&
        typeof latestLeft === "number" &&
        typeof latestTop === "number"
      ) {
        const rem = Math.hypot(
          flyTargetRef.current.x - latestLeft,
          flyTargetRef.current.y - latestTop
        );
        if (
          flyTotalDistRef.current <= 6 ||
          rem <= Math.max(6, flyTotalDistRef.current * 0.08)
        ) {
          triggerLandingWaveAndRipple();
        }
      }
    },
    [triggerLandingWaveAndRipple]
  );

  const clearRipplingSlot = useCallback((completedSeq: number) => {
    setRipplingSlot((prev) => (prev?.seq === completedSeq ? null : prev));
  }, []);

  const handlePointerDown = (id: DockItemId, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if (isFlyingRef.current) return;

    // 忽略弹窗气泡内部触发的指针按下，防止误启动按钮拖拽
    if ((e.target as HTMLElement).closest(".quartz-popover-bubble")) {
      return;
    }

    pointerStartPos.current = { x: e.clientX, y: e.clientY };
    currentPointerPos.current = { x: e.clientX, y: e.clientY };
    isDraggingActiveRef.current = false;
    callbacksRef.current.onDockPointerDown(id);

    // 记录按下点相对按钮中心的偏移，使拖拽拾起时浮动层不跳变
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    grabOffsetRef.current = {
      x: e.clientX - (rect.left + rect.width / 2),
      y: e.clientY - (rect.top + rect.height / 2),
    };

    if (pressTimerRef.current) {
      clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
    }

    // 长按 320ms 且移动未超过 6px 死区时进入拖拽排序态
    pressTimerRef.current = window.setTimeout(() => {
      callbacksRef.current.onDockPointerUp();
      isDraggingActiveRef.current = true;
      draggingIdRef.current = id;
      setDraggingId(id);
      setIsRippleTriggered(false);
      hasTriggeredRippleRef.current = false;

      callbacksRef.current.onDragStart();

      const currentIdx = orderRef.current.indexOf(id);
      const initialTargetIdx = currentIdx !== -1 ? currentIdx : 0;
      targetIndexRef.current = initialTargetIdx;
      setTargetIndex(initialTargetIdx);

      const currentCenters = computeSlotCenters(orderRef.current);
      const originCenter =
        currentIdx !== -1 && currentCenters[currentIdx] !== undefined
          ? currentCenters[currentIdx]
          : 0;

      if (waveCtrlRef.current) {
        waveCtrlRef.current.stop();
        waveCtrlRef.current = null;
      }
      setWaveState({ phase: "dimming", originX: originCenter, activeItemId: id });
      setIsFocusDimmed(true);

      const ptr = currentPointerPos.current;

      // 浮动层初始位置承接当前悬停偏移后的实际渲染中心，避免拾起瞬间跳回静态槽位中心
      const initX = ptr.x - grabOffsetRef.current.x;
      const initY = ptr.y - grabOffsetRef.current.y;

      setFloatingPos({ x: initX, y: initY });
      isOutOfBarRef.current = false;
      setIsOutOfBar(false);

      if (containerRef.current) {
        const cRect = containerRef.current.getBoundingClientRect();
        const dockCenterX = (cRect.left + cRect.right) / 2;
        const contentLeft = dockCenterX - (DOCK_FULL_WIDTH / 2 - DOCK_PADDING_X);
        const slotScreenX = contentLeft + originCenter;
        const slotScreenY = (cRect.top + cRect.bottom) / 2;
        const pickupOffset = {
          x: initX - slotScreenX,
          y: initY - slotScreenY,
        };
        pickupOffsetRef.current = pickupOffset;
        slotMagnetOffsetRef.current = pickupOffset;
        setSlotMagnetOffset(pickupOffset);
      }
    }, 320);

    const handleWindowMove = (moveEvt: PointerEvent) => {
      if (isFlyingRef.current) return;

      currentPointerPos.current = { x: moveEvt.clientX, y: moveEvt.clientY };
      const dx = Math.abs(moveEvt.clientX - (pointerStartPos.current?.x ?? moveEvt.clientX));
      const dy = Math.abs(moveEvt.clientY - (pointerStartPos.current?.y ?? moveEvt.clientY));

      // 未满 320ms 前位移超过 6px 判定为非长按，取消拖拽计时
      if (!isDraggingActiveRef.current) {
        if (dx > 6 || dy > 6) {
          if (pressTimerRef.current) {
            clearTimeout(pressTimerRef.current);
            pressTimerRef.current = null;
          }
        }
        return;
      }

      const offset = grabOffsetRef.current;
      const curFloatingX = moveEvt.clientX - offset.x;
      const curFloatingY = moveEvt.clientY - offset.y;
      setFloatingPos({ x: curFloatingX, y: curFloatingY });

      if (!containerRef.current) return;
      const containerRect = containerRef.current.getBoundingClientRect();
      const dockCenterX = (containerRect.left + containerRect.right) / 2;
      const dockHalfWidth = DOCK_FULL_WIDTH / 2;
      const dockTop = containerRect.top;
      const dockBottom = containerRect.bottom;

      // 检测指针是否移出底栏外扩 16px 边界
      const isOutside =
        moveEvt.clientY < dockTop - 16 ||
        moveEvt.clientY > dockBottom + 16 ||
        moveEvt.clientX < dockCenterX - dockHalfWidth - 16 ||
        moveEvt.clientX > dockCenterX + dockHalfWidth + 16;

      const currentDragId = draggingIdRef.current;
      if (!currentDragId) return;

      if (isOutside) {
        if (!isOutOfBarRef.current) {
          isOutOfBarRef.current = true;
          setIsOutOfBar(true);
        }
        if (slotMagnetOffsetRef.current.x !== 0 || slotMagnetOffsetRef.current.y !== 0) {
          const zeroOffset = { x: 0, y: 0 };
          slotMagnetOffsetRef.current = zeroOffset;
          setSlotMagnetOffset(zeroOffset);
        }
        return;
      }

      if (isOutOfBarRef.current) {
        isOutOfBarRef.current = false;
        setIsOutOfBar(false);
      }

      const contentLeft = dockCenterX - (DOCK_FULL_WIDTH / 2 - DOCK_PADDING_X);
      const draggedCenterX = moveEvt.clientX - offset.x - contentLeft;
      const currentCenters = computeSlotCenters(orderRef.current);

      // 带 10px 磁滞死区的目标插槽匹配，防止在两槽中线附近频繁抖动换位
      const curTarget = targetIndexRef.current;
      let bestIdx = curTarget;
      let minDiscrepancy = Math.abs(draggedCenterX - currentCenters[curTarget]);

      for (let i = 0; i < currentCenters.length; i++) {
        if (i === curTarget) continue;
        const dist = Math.abs(draggedCenterX - currentCenters[i]);
        if (dist < minDiscrepancy - 10) {
          minDiscrepancy = dist;
          bestIdx = i;
        }
      }

      if (bestIdx !== curTarget) {
        targetIndexRef.current = bestIdx;
        setTargetIndex(bestIdx);
      }

      // 虚线占位槽在原槽拖离 36px 内按二次曲线衰减归零，跨槽后直接回正
      const origIdx = orderRef.current.indexOf(currentDragId);
      const totalMove = Math.hypot(dx, dy);

      if (bestIdx !== origIdx || totalMove >= 36) {
        if (slotMagnetOffsetRef.current.x !== 0 || slotMagnetOffsetRef.current.y !== 0) {
          const zeroOffset = { x: 0, y: 0 };
          slotMagnetOffsetRef.current = zeroOffset;
          setSlotMagnetOffset(zeroOffset);
        }
      } else {
        const keep = 1 - (totalMove / 36) * (totalMove / 36);
        const nextOffset = {
          x: pickupOffsetRef.current.x * keep,
          y: pickupOffsetRef.current.y * keep,
        };
        setSlotMagnetOffset(nextOffset);
        slotMagnetOffsetRef.current = nextOffset;
      }
    };

    const handleWindowUp = () => {
      callbacksRef.current.onDockPointerUp();
      if (pressTimerRef.current) {
        clearTimeout(pressTimerRef.current);
        pressTimerRef.current = null;
      }

      if (isDraggingActiveRef.current) {
        justFinishedDragRef.current = true;
        setTimeout(() => {
          justFinishedDragRef.current = false;
        }, 300);

        const activeDragId = draggingIdRef.current;
        const finalTargetIdx = targetIndexRef.current;
        const origIdx = activeDragId ? orderRef.current.indexOf(activeDragId) : -1;

        if (!activeDragId || origIdx === -1 || !containerRef.current) {
          setIsFocusDimmed(false);
          setWaveState(null);
          isDraggingActiveRef.current = false;
          draggingIdRef.current = null;
          setDraggingId(null);
          setFloatingPos(null);
          setFlightTarget(null);
          setIsOutOfBar(false);
          isOutOfBarRef.current = false;
          setSlotMagnetOffset({ x: 0, y: 0 });
          slotMagnetOffsetRef.current = { x: 0, y: 0 };
          pickupOffsetRef.current = { x: 0, y: 0 };
          return;
        }

        const startPos = pointerStartPos.current;
        const endPos = currentPointerPos.current;
        const moveDist = startPos
          ? Math.hypot(endPos.x - startPos.x, endPos.y - startPos.y)
          : 0;

        // 位移 < 6px 且仍在原槽视为原地松手，跳过飞行动画直接落地
        const isInPlaceRelease = moveDist < 6 && finalTargetIdx === origIdx;

        const containerRect = containerRef.current.getBoundingClientRect();
        const dockCenterX = (containerRect.left + containerRect.right) / 2;
        const dockHalfWidth = DOCK_FULL_WIDTH / 2;
        const dockTop = containerRect.top;
        const dockBottom = containerRect.bottom;
        const contentLeft = dockCenterX - (dockHalfWidth - DOCK_PADDING_X);
        const targetY = (dockTop + dockBottom) / 2;

        const releasePtr = currentPointerPos.current;
        const isReleaseOutside =
          isOutOfBarRef.current ||
          releasePtr.y < dockTop - 14 ||
          releasePtr.y > dockBottom + 14 ||
          releasePtr.x < dockCenterX - dockHalfWidth - 14 ||
          releasePtr.x > dockCenterX + dockHalfWidth + 14;

        releaseOutsideRef.current = isReleaseOutside;

        // 底栏内松手时立即按松手坐标恢复 hoverMetrics，使落地缩放与悬停态衔接
        if (!isReleaseOutside && containerRef.current) {
          callbacksRef.current.onSetHoverMetrics({
            contentX: releasePtr.x - containerRect.left,
            mouseY: releasePtr.y - containerRect.top,
          });
        } else {
          callbacksRef.current.onSetHoverMetrics(null);
        }

        const currentCenters = computeSlotCenters(orderRef.current);
        let targetX: number;
        let nextOrder: DockItemId[] | null = null;

        if (finalTargetIdx !== origIdx) {
          const remaining = orderRef.current.filter((item) => item !== activeDragId);
          const safeIdx = Math.max(0, Math.min(finalTargetIdx, remaining.length));
          const newOrder = [...remaining];
          newOrder.splice(safeIdx, 0, activeDragId);
          nextOrder = newOrder;

          const newCenters = computeSlotCenters(newOrder);
          targetX = contentLeft + newCenters[safeIdx];
        } else {
          targetX = contentLeft + currentCenters[origIdx];
        }

        pendingNewOrderRef.current = nextOrder;

        setIsOutOfBar(false);
        isOutOfBarRef.current = false;
        targetIndexRef.current = nextOrder ? finalTargetIdx : origIdx;
        setTargetIndex(nextOrder ? finalTargetIdx : origIdx);
        setLandingMode(isReleaseOutside ? "clean" : "hover");

        if (isInPlaceRelease) {
          hasTriggeredRippleRef.current = false;
          slotMagnetOffsetRef.current = pickupOffsetRef.current;
          triggerLandingWaveAndRipple();
          finalizeFlightLanding({ skipSettleBounce: true });
        } else {
          let landOffset = { x: 0, y: 0 };
          let currentLandScale = 1;
          if (!isReleaseOutside) {
            const targetSlotLocalCenter = nextOrder
              ? computeSlotCenters(nextOrder)[finalTargetIdx] ?? 0
              : currentCenters[origIdx] ?? 0;
            const isPlayback = activeDragId === "playback";
            const targetWidth = getItemWidth(activeDragId);
            const hoverRes = computeSlotHoverOffset(
              releasePtr.x - containerRect.left,
              releasePtr.y - containerRect.top,
              targetSlotLocalCenter,
              targetWidth,
              isPlayback
            );
            landOffset = { x: hoverRes.totalX, y: hoverRes.totalY };
            currentLandScale = hoverRes.waveScale;
          }

          setLandScale(currentLandScale);
          slotMagnetOffsetRef.current = landOffset;
          setSlotMagnetOffset(landOffset);

          const flyDuration = MOTION_CONFIG.dragFlyDuration;
          setActiveFlyDurationMs(flyDuration);
          activeFlyDurationRef.current = flyDuration;
          isInPlaceReleaseRef.current = false;
          hasTriggeredRippleRef.current = false;

          const destX = targetX + landOffset.x;
          const destY = targetY + landOffset.y;
          flyTargetRef.current = { x: destX, y: destY };
          flyTotalDistRef.current = Math.hypot(
            destX - (releasePtr.x - grabOffsetRef.current.x),
            destY - (releasePtr.y - grabOffsetRef.current.y)
          );

          // 启动归位飞行：onUpdate 在剩余距离 <= 8% 时预触发落地波纹，onAnimationComplete 完成落地
          isFlyingRef.current = true;
          setIsFlying(true);
          setFlightTarget({ x: destX, y: destY });
        }
      } else {
        callbacksRef.current.onItemClick(id);
      }

      pointerStartPos.current = null;

      window.removeEventListener("pointermove", handleWindowMove);
      window.removeEventListener("pointerup", handleWindowUp);
      window.removeEventListener("pointercancel", handleWindowUp);
    };

    window.addEventListener("pointermove", handleWindowMove);
    window.addEventListener("pointerup", handleWindowUp);
    window.addEventListener("pointercancel", handleWindowUp);
  };

  return {
    displayOrder,
    slotCenters,
    draggingId,
    draggingIdRef,
    floatingPos,
    flightTarget,
    isFlying,
    landScale,
    landingMode,
    isFocusDimmed,
    ripplingSlot,
    clearRipplingSlot,
    isRippleTriggered,
    slotMagnetOffset,
    activeFlyDurationMs,
    waveState,
    justFinishedDragRef,
    handlePointerDown,
    handleFlightUpdate,
    finalizeFlightLanding,
  };
}
