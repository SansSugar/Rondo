import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { animate } from "framer-motion";
import { useSettingsStore } from "../../../stores/useSettingsStore";
import {
  computeSlotCenters,
  DEFAULT_ORDER,
  DOCK_FULL_WIDTH,
  DOCK_PADDING_X,
  DockItemId,
  DockWaveState,
  MOTION_CONFIG,
  RipplingSlotState,
} from "./constants";
import {
  computeDockLandingGeometry,
  isPointOutsideDockBar,
  reorderDockList,
  resolveHysteresisSlotIndex,
} from "./dockDragMath";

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
  const [ripplingSlot, setRipplingSlot] = useState<RipplingSlotState | null>(null);
  const rippleSeqRef = useRef<number>(0);
  const [isRippleTriggered, setIsRippleTriggered] = useState(false);
  const pendingNewOrderRef = useRef<DockItemId[] | null>(null);

  const [slotMagnetOffset, setSlotMagnetOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const slotMagnetOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const pickupOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const [activeFlyDurationMs, setActiveFlyDurationMs] = useState<number>(180);
  const hasTriggeredRippleRef = useRef<boolean>(false);
  const flyTargetRef = useRef<{ x: number; y: number } | null>(null);
  const flyTotalDistRef = useRef<number>(0);

  const [waveState, setWaveState] = useState<DockWaveState | null>(null);

  const waveCtrlRef = useRef<{ stop: () => void } | null>(null);
  const justFinishedCtrlRef = useRef<{ stop: () => void } | null>(null);
  const pressTimerRef = useRef<number | null>(null);
  const activeGestureCleanupRef = useRef<(() => void) | null>(null);
  const pointerStartPos = useRef<{ x: number; y: number } | null>(null);
  const grabOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const currentPointerPos = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const exceededSlopRef = useRef<boolean>(false);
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

  const startJustFinishedGuard = useCallback(() => {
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
  }, []);

  useEffect(() => {
    return () => {
      activeGestureCleanupRef.current?.();
      activeGestureCleanupRef.current = null;
      waveCtrlRef.current?.stop();
      waveCtrlRef.current = null;
      justFinishedCtrlRef.current?.stop();
      justFinishedCtrlRef.current = null;
      if (pressTimerRef.current) {
        clearTimeout(pressTimerRef.current);
        pressTimerRef.current = null;
      }
    };
  }, []);

  const slotCenters = useMemo(() => computeSlotCenters(order), [order]);

  const displayOrder = useMemo(() => {
    if (!draggingId) return order;
    const origIdx = order.indexOf(draggingId);
    if (origIdx === -1 || origIdx === targetIndex) return order;
    return reorderDockList(order, draggingId, targetIndex);
  }, [order, draggingId, targetIndex]);

  const triggerLandingWaveAndRipple = useCallback(() => {
    if (hasTriggeredRippleRef.current) return;
    hasTriggeredRippleRef.current = true;
    setIsRippleTriggered(true);

    const activeDragId = draggingIdRef.current;
    if (!activeDragId) return;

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

    const currentList = pendingNewOrderRef.current || orderRef.current;
    const targetCenters = computeSlotCenters(currentList);
    const activeIdx = currentList.indexOf(activeDragId);
    const landingCenterLocal = activeIdx !== -1 ? targetCenters[activeIdx] : 0;

    setWaveState({ phase: "awakening", originX: landingCenterLocal, activeItemId: activeDragId });
    waveCtrlRef.current?.stop();
    waveCtrlRef.current = animate(0, 1, {
      duration: (MOTION_CONFIG.awakeDuration + 140) / 1000,
      ease: "linear",
      onComplete: () => {
        setWaveState(null);
        waveCtrlRef.current = null;
      },
    });
  }, []);

  const finalizeFlightLanding = useCallback(
    (_options?: { skipSettleBounce?: boolean }) => {
      if (!isDraggingActiveRef.current && !isFlyingRef.current) return;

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

      startJustFinishedGuard();
    },
    [triggerLandingWaveAndRipple, startJustFinishedGuard]
  );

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

  const handlePointerDown = useCallback(
    (id: DockItemId, e: React.PointerEvent) => {
      if (e.button !== 0) return;
      if (isFlyingRef.current) return;

      if ((e.target as HTMLElement).closest(".quartz-popover-bubble")) {
        return;
      }

      // 幂等清理可能残留的上一次手势全局监听，防止窗口切出后再按下造成双触发
      activeGestureCleanupRef.current?.();
      activeGestureCleanupRef.current = null;

      pointerStartPos.current = { x: e.clientX, y: e.clientY };
      currentPointerPos.current = { x: e.clientX, y: e.clientY };
      exceededSlopRef.current = false;
      isDraggingActiveRef.current = false;
      callbacksRef.current.onDockPointerDown(id);

      const downRect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      grabOffsetRef.current = {
        x: e.clientX - (downRect.left + downRect.width / 2),
        y: e.clientY - (downRect.top + downRect.height / 2),
      };

      if (pressTimerRef.current) {
        clearTimeout(pressTimerRef.current);
        pressTimerRef.current = null;
      }

      pressTimerRef.current = window.setTimeout(() => {
        pressTimerRef.current = null;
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

        waveCtrlRef.current?.stop();
        waveCtrlRef.current = null;
        setWaveState({ phase: "dimming", originX: originCenter, activeItemId: id });

        const ptr = currentPointerPos.current;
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

        if (!isDraggingActiveRef.current) {
          if (dx > 6 || dy > 6) {
            exceededSlopRef.current = true;
            if (pressTimerRef.current) {
              clearTimeout(pressTimerRef.current);
              pressTimerRef.current = null;
            }
          }
          return;
        }

        const offset = grabOffsetRef.current;
        setFloatingPos({ x: moveEvt.clientX - offset.x, y: moveEvt.clientY - offset.y });

        if (!containerRef.current) return;
        const containerRect = containerRef.current.getBoundingClientRect();
        const isOutside = isPointOutsideDockBar(moveEvt.clientX, moveEvt.clientY, containerRect, 16);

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

        const dockCenterX = (containerRect.left + containerRect.right) / 2;
        const contentLeft = dockCenterX - (DOCK_FULL_WIDTH / 2 - DOCK_PADDING_X);
        const draggedCenterX = moveEvt.clientX - offset.x - contentLeft;
        const currentCenters = computeSlotCenters(orderRef.current);

        const curTarget = targetIndexRef.current;
        const bestIdx = resolveHysteresisSlotIndex(draggedCenterX, currentCenters, curTarget);
        if (bestIdx !== curTarget) {
          targetIndexRef.current = bestIdx;
          setTargetIndex(bestIdx);
        }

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

      const cleanupListeners = () => {
        window.removeEventListener("pointermove", handleWindowMove);
        window.removeEventListener("pointerup", handleWindowEnd);
        window.removeEventListener("pointercancel", handleWindowEnd);
        window.removeEventListener("blur", handleWindowEnd);
        if (activeGestureCleanupRef.current === cleanupListeners) {
          activeGestureCleanupRef.current = null;
        }
      };

      const handleWindowEnd = (endEvt: PointerEvent | FocusEvent) => {
        cleanupListeners();
        callbacksRef.current.onDockPointerUp();

        if (pressTimerRef.current) {
          clearTimeout(pressTimerRef.current);
          pressTimerRef.current = null;
        }

        const isCancelled = endEvt.type === "pointercancel" || endEvt.type === "blur";
        const pointerUpEvt = endEvt.type === "pointerup" ? (endEvt as PointerEvent) : null;

        if (isDraggingActiveRef.current) {
          // 归位后防误触窗口统一交由 finalizeFlightLanding 中的 justFinishedCtrlRef 维护
          justFinishedDragRef.current = true;

          const activeDragId = draggingIdRef.current;
          const finalTargetIdx = targetIndexRef.current;
          const origIdx = activeDragId ? orderRef.current.indexOf(activeDragId) : -1;

          if (!activeDragId || origIdx === -1 || !containerRef.current) {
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
            startJustFinishedGuard();
            pointerStartPos.current = null;
            return;
          }

          const startPos = pointerStartPos.current;
          const endPos = pointerUpEvt
            ? { x: pointerUpEvt.clientX, y: pointerUpEvt.clientY }
            : currentPointerPos.current;
          currentPointerPos.current = endPos;
          const moveDist = startPos
            ? Math.hypot(endPos.x - startPos.x, endPos.y - startPos.y)
            : 0;

          const isInPlaceRelease = !isCancelled && moveDist < 6 && finalTargetIdx === origIdx;

          const containerRect = containerRef.current.getBoundingClientRect();
          const isReleaseOutside =
            isCancelled ||
            isOutOfBarRef.current ||
            isPointOutsideDockBar(endPos.x, endPos.y, containerRect, 14);

          releaseOutsideRef.current = isReleaseOutside;

          if (!isReleaseOutside) {
            callbacksRef.current.onSetHoverMetrics({
              contentX: endPos.x - containerRect.left,
              mouseY: endPos.y - containerRect.top,
            });
          } else {
            callbacksRef.current.onSetHoverMetrics(null);
          }

          const landing = computeDockLandingGeometry({
            order: orderRef.current,
            activeDragId,
            origIdx,
            finalTargetIdx,
            containerRect,
            endPos,
            grabOffset: grabOffsetRef.current,
            isReleaseOutside,
          });

          pendingNewOrderRef.current = landing.nextOrder;
          setIsOutOfBar(false);
          isOutOfBarRef.current = false;
          targetIndexRef.current = landing.nextOrder ? finalTargetIdx : origIdx;
          setTargetIndex(landing.nextOrder ? finalTargetIdx : origIdx);
          setLandingMode(isReleaseOutside ? "clean" : "hover");

          if (isInPlaceRelease) {
            hasTriggeredRippleRef.current = false;
            slotMagnetOffsetRef.current = pickupOffsetRef.current;
            triggerLandingWaveAndRipple();
            finalizeFlightLanding({ skipSettleBounce: true });
          } else {
            setLandScale(landing.landScale);
            slotMagnetOffsetRef.current = landing.landOffset;
            setSlotMagnetOffset(landing.landOffset);

            setActiveFlyDurationMs(MOTION_CONFIG.dragFlyDuration);
            hasTriggeredRippleRef.current = false;
            flyTargetRef.current = landing.dest;
            flyTotalDistRef.current = landing.totalDist;

            isFlyingRef.current = true;
            setIsFlying(true);
            setFlightTarget(landing.dest);
          }
        } else if (pointerUpEvt && !exceededSlopRef.current) {
          // 仅正常抬起、未越过位移死区且指针仍落在原按钮矩形内时触发点击，拖出取消/失焦绝不误触
          const withinButton =
            pointerUpEvt.clientX >= downRect.left - 4 &&
            pointerUpEvt.clientX <= downRect.right + 4 &&
            pointerUpEvt.clientY >= downRect.top - 4 &&
            pointerUpEvt.clientY <= downRect.bottom + 4;
          if (withinButton) {
            callbacksRef.current.onItemClick(id);
          }
        }

        pointerStartPos.current = null;
      };

      activeGestureCleanupRef.current = cleanupListeners;
      window.addEventListener("pointermove", handleWindowMove);
      window.addEventListener("pointerup", handleWindowEnd);
      window.addEventListener("pointercancel", handleWindowEnd);
      window.addEventListener("blur", handleWindowEnd);
    },
    [containerRef, finalizeFlightLanding, startJustFinishedGuard, triggerLandingWaveAndRipple]
  );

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
