import React, { useCallback, useEffect, useRef, useState } from "react";
import { animate } from "framer-motion";
import { getPlayModeLabel, PlayMode } from "../../../stores/useLibraryStore";
import { isWindowJustFocused } from "../../../utils/windowFocusGrace";
import { SMALL_MENU_DEFAULT_WIDTH, SMALL_MENU_HEIGHT } from "../../../utils/morphMotion";
import { ActivePopoverState, ControlIslandProps, DockItemId } from "./constants";
import { useIslandHoverTooltip } from "./useIslandHoverTooltip";

export interface UseIslandOverlayCoordinatorOptions {
  activePanel: "library" | "eq" | "settings" | null;
  isPanelExiting: boolean;
  onRequestAction?: ControlIslandProps["onRequestAction"];
  playMode: PlayMode;
  cyclePlayMode: () => PlayMode;
  locale: string;
  isLiked: boolean;
  isDesktopLyricActive: boolean;
  isDesktopModeLyric: boolean;
  t: (key: any) => string;
  draggingIdLiveRef: React.MutableRefObject<DockItemId | null>;
  draggingId: DockItemId | null;
}

/**
 * 底部控制岛浮层协调状态机：
 * - 管理 volume/more 共用形变气泡、mode 900ms 轻提示与大面板双向交接
 * - 组合 useIslandHoverTooltip 处理按钮悬停与 Tooltip 恢复
 */
export function useIslandOverlayCoordinator({
  activePanel,
  isPanelExiting,
  onRequestAction,
  playMode,
  cyclePlayMode,
  locale,
  isLiked,
  isDesktopLyricActive,
  isDesktopModeLyric,
  t,
  draggingIdLiveRef,
  draggingId,
}: UseIslandOverlayCoordinatorOptions) {
  const [activePopover, setActivePopover] = useState<ActivePopoverState>(null);
  const activePopoverRef = useRef<ActivePopoverState>(null);
  activePopoverRef.current = activePopover;
  const activePopoverIdRef = useRef<"volume" | "more" | "mode" | null>(null);
  activePopoverIdRef.current = activePopover?.id ?? null;

  const smallMenuSessionCounterRef = useRef<number>(0);
  const popoverExitModeRef = useRef<"normal" | "panel-handoff">("normal");
  const smallBubbleShellRef = useRef<HTMLDivElement | null>(null);

  const isVolumeOpen = activePopover?.id === "volume";
  const isPodOpen = activePopover?.id === "more";
  const isModePopoverOpen = activePopover?.id === "mode";

  const pendingPanelActionRef = useRef<{
    panel: "library" | "eq" | "settings";
    executor: () => void;
    dockId: DockItemId;
    openedFromTooltip?: boolean;
  } | null>(null);

  const slotRefs = useRef<Partial<Record<DockItemId, HTMLDivElement | null>>>({});
  const modeSlotRef = useRef<HTMLDivElement | null>(null);
  const wasDraggingRef = useRef<boolean>(false);
  const isModeHoveredRef = useRef<boolean>(false);
  const isModeJustClickedRef = useRef<boolean>(false);
  const modeAutoHideCtrlRef = useRef<{ stop: () => void } | null>(null);

  const activePanelRef = useRef(activePanel);
  activePanelRef.current = activePanel;
  const isPanelExitingRef = useRef(isPanelExiting);
  isPanelExitingRef.current = isPanelExiting;

  const cancelModeAutoHide = useCallback(() => {
    if (modeAutoHideCtrlRef.current) {
      modeAutoHideCtrlRef.current.stop();
      modeAutoHideCtrlRef.current = null;
    }
  }, []);

  const hover = useIslandHoverTooltip({
    activePanel,
    activePanelRef,
    isPanelExitingRef,
    isVolumeOpen,
    isPodOpen,
    activePopoverIdRef,
    draggingIdLiveRef,
    slotRefs,
    playMode,
    locale,
    isLiked,
    isDesktopLyricActive,
    isDesktopModeLyric,
    t,
    cancelModeAutoHide,
    setActivePopover,
    isModeHoveredRef,
    isModeJustClickedRef,
  });

  const openSmallMenu = useCallback(
    (
      id: "volume" | "more",
      opts: { openedFromTooltip: boolean; openedFromPanel?: boolean }
    ) => {
      cancelModeAutoHide();
      isModeJustClickedRef.current = false;
      isModeHoveredRef.current = false;
      pendingPanelActionRef.current = null;
      popoverExitModeRef.current = "normal";
      hover.setHoverTooltip(null);

      const prev = activePopoverRef.current;
      const sessionId =
        prev && (prev.id === "volume" || prev.id === "more")
          ? prev.sessionId
          : ++smallMenuSessionCounterRef.current;

      const next: ActivePopoverState = {
        id,
        openedFromTooltip: opts.openedFromTooltip,
        openedFromPanel: opts.openedFromPanel,
        sessionId,
      };
      activePopoverRef.current = next;
      activePopoverIdRef.current = id;
      setActivePopover(next);
    },
    [cancelModeAutoHide, hover.setHoverTooltip]
  );

  const closeSmallMenu = useCallback(
    (expectedId?: "volume" | "more", exitMode: "normal" | "panel-handoff" = "normal") => {
      pendingPanelActionRef.current = null;
      const prev = activePopoverRef.current;
      if (!prev || (prev.id !== "volume" && prev.id !== "more")) return;
      if (expectedId && prev.id !== expectedId) return;
      popoverExitModeRef.current = exitMode;
      activePopoverRef.current = null;
      activePopoverIdRef.current = null;
      setActivePopover(null);
    },
    []
  );

  const openVolumePopover = useCallback(
    (openedFromPanel = false) => {
      const fromTooltip = !openedFromPanel && hover.hoverTooltipRef.current?.id === "volume";
      openSmallMenu("volume", { openedFromTooltip: fromTooltip, openedFromPanel });
    },
    [openSmallMenu, hover.hoverTooltipRef]
  );

  const closeVolumePopover = useCallback(() => {
    closeSmallMenu("volume", "normal");
  }, [closeSmallMenu]);

  const openPodPopover = useCallback(
    (openedFromPanel = false) => {
      const fromTooltip = !openedFromPanel && hover.hoverTooltipRef.current?.id === "more";
      openSmallMenu("more", { openedFromTooltip: fromTooltip, openedFromPanel });
    },
    [openSmallMenu, hover.hoverTooltipRef]
  );

  const closePodPopover = useCallback(() => {
    closeSmallMenu("more", "normal");
  }, [closeSmallMenu]);

  useEffect(() => {
    const handleGlobalPointerDown = (e: MouseEvent | PointerEvent) => {
      if (isWindowJustFocused()) return;

      const target = e.target as HTMLElement;
      if (
        target.closest(
          "[data-dock-id='eq'], [data-dock-id='library'], [data-dock-id='settings'], [data-dock-id='volume'], [data-dock-id='more'], [data-dock-id='mode']"
        )
      ) {
        return;
      }

      if (isVolumeOpen) {
        const isInsideVol =
          Boolean(target.closest("[data-dock-id='volume']")) ||
          Boolean(target.closest("[data-dock-popover='volume']"));
        if (!isInsideVol) closeVolumePopover();
      }

      if (isPodOpen) {
        const isInsidePod =
          Boolean(target.closest("[data-dock-id='more']")) ||
          Boolean(target.closest("[data-dock-popover='more']")) ||
          Boolean(target.closest("[data-dock-progress='true']"));
        if (!isInsidePod) closePodPopover();
      }

      if (isModePopoverOpen) {
        const isInsideMode =
          Boolean(target.closest("[data-dock-id='mode']")) ||
          Boolean(target.closest("[data-dock-popover='mode']"));
        if (!isInsideMode) {
          cancelModeAutoHide();
          isModeHoveredRef.current = false;
          isModeJustClickedRef.current = false;
          setActivePopover((prev) => (prev?.id === "mode" ? null : prev));
        }
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        pendingPanelActionRef.current = null;
        if (isVolumeOpen) closeVolumePopover();
        if (isPodOpen) closePodPopover();
        if (isModePopoverOpen) {
          cancelModeAutoHide();
          isModeHoveredRef.current = false;
          isModeJustClickedRef.current = false;
          setActivePopover((prev) => (prev?.id === "mode" ? null : prev));
        }
      }
    };

    window.addEventListener("pointerdown", handleGlobalPointerDown);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("blur", hover.clearHoveredDock);
    return () => {
      window.removeEventListener("pointerdown", handleGlobalPointerDown);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("blur", hover.clearHoveredDock);
    };
  }, [
    isVolumeOpen,
    isPodOpen,
    isModePopoverOpen,
    closeVolumePopover,
    closePodPopover,
    cancelModeAutoHide,
    hover.clearHoveredDock,
  ]);

  useEffect(() => cancelModeAutoHide, [cancelModeAutoHide]);

  const handleModeClick = useCallback(() => {
    pendingPanelActionRef.current = null;
    popoverExitModeRef.current = "normal";
    hover.setHoverTooltip(null);

    if (activePanelRef.current !== null) {
      cancelModeAutoHide();
      isModeJustClickedRef.current = false;
      if (activePopoverIdRef.current === "mode") {
        activePopoverRef.current = null;
        activePopoverIdRef.current = null;
      }
      setActivePopover((prev) => (prev?.id === "mode" ? null : prev));
      cyclePlayMode();
      return;
    }

    if (hover.hoveredDockIdRef.current === "mode" || modeSlotRef.current?.matches(":hover")) {
      hover.hoveredDockIdRef.current = "mode";
      isModeHoveredRef.current = true;
    }

    const nextMode = cyclePlayMode();
    const label = getPlayModeLabel(nextMode, locale);
    const nextPop: ActivePopoverState = { id: "mode", text: label, mode: nextMode };
    activePopoverRef.current = nextPop;
    activePopoverIdRef.current = "mode";
    setActivePopover(nextPop);

    isModeJustClickedRef.current = true;
    cancelModeAutoHide();
    modeAutoHideCtrlRef.current = animate(0, 1, {
      duration: 0.9,
      ease: "linear",
      onComplete: () => {
        isModeJustClickedRef.current = false;
        const stillHovered =
          !activePanelRef.current &&
          (isModeHoveredRef.current ||
            hover.hoveredDockIdRef.current === "mode" ||
            Boolean(modeSlotRef.current?.matches(":hover")));
        if (!stillHovered) {
          setActivePopover((prev) => (prev?.id === "mode" ? null : prev));
        }
        modeAutoHideCtrlRef.current = null;
      },
    });
  }, [cyclePlayMode, locale, cancelModeAutoHide, hover.setHoverTooltip, hover.hoveredDockIdRef]);

  useEffect(() => {
    const handleOpenPopover = (e: Event) => {
      const customEvt = e as CustomEvent<{ popover: "volume" | "more" | "mode" }>;
      const type = customEvt.detail?.popover;
      if (type === "volume") openVolumePopover(false);
      else if (type === "more") openPodPopover(false);
      else if (type === "mode") handleModeClick();
    };

    const handleHandoffOpenPopover = (e: Event) => {
      const customEvt = e as CustomEvent<{ popover: "volume" | "more" }>;
      const type = customEvt.detail?.popover;
      if (type === "volume") openVolumePopover(true);
      else if (type === "more") openPodPopover(true);
    };

    window.addEventListener("dock:open-popover", handleOpenPopover);
    window.addEventListener("dock:handoff-open-popover", handleHandoffOpenPopover);
    return () => {
      window.removeEventListener("dock:open-popover", handleOpenPopover);
      window.removeEventListener("dock:handoff-open-popover", handleHandoffOpenPopover);
    };
  }, [openVolumePopover, openPodPopover, handleModeClick]);

  const performAction = useCallback(
    (
      action:
        | {
            type: "panel";
            panel: "library" | "eq" | "settings";
            openedFromTooltip?: boolean;
            openedFromPopover?: { id: "volume" | "more"; width: number; height: number; radius: number };
          }
        | { type: "popover"; popover: "volume" | "more" | "mode" },
      defaultExecutor: () => void,
      dockId: DockItemId
    ) => {
      pendingPanelActionRef.current = null;
      const btnEl = document.querySelector(`[data-dock-id="${dockId}"]`);
      const rect = btnEl?.getBoundingClientRect();
      if (onRequestAction && onRequestAction(action, rect)) {
        return;
      }
      defaultExecutor();
    },
    [onRequestAction]
  );

  const flushPendingPanelAction = useCallback(() => {
    const pending = pendingPanelActionRef.current;
    if (!pending) return;
    pendingPanelActionRef.current = null;
    performAction(
      {
        type: "panel",
        panel: pending.panel,
        openedFromTooltip: pending.openedFromTooltip,
      },
      pending.executor,
      pending.dockId
    );
  }, [performAction]);

  const handlePopoverExitComplete = useCallback(() => {
    popoverExitModeRef.current = "normal";
    if (pendingPanelActionRef.current) {
      flushPendingPanelAction();
      return;
    }
    if (
      !activePopoverIdRef.current &&
      !activePanelRef.current &&
      !isPanelExitingRef.current &&
      !draggingIdLiveRef.current &&
      !hover.hoverTooltipRef.current &&
      hover.isPointerDownOnDockRef.current === null
    ) {
      const hoveredId = hover.hoveredDockIdRef.current;
      if (hoveredId) {
        hover.scheduleRestoreHoverTip(hoveredId, 40);
      }
    }
  }, [
    flushPendingPanelAction,
    draggingIdLiveRef,
    hover.hoverTooltipRef,
    hover.isPointerDownOnDockRef,
    hover.hoveredDockIdRef,
    hover.scheduleRestoreHoverTip,
  ]);

  const consumePanelHandoffExit = useCallback(() => {
    if (popoverExitModeRef.current === "panel-handoff") {
      popoverExitModeRef.current = "normal";
      return true;
    }
    return false;
  }, []);

  const shouldRestoreSmallPopoverTooltip = useCallback(
    (exitingId: "volume" | "more") => {
      if (
        pendingPanelActionRef.current !== null ||
        activePopoverIdRef.current !== null ||
        activePanelRef.current !== null ||
        isPanelExitingRef.current ||
        draggingIdLiveRef.current !== null
      ) {
        return false;
      }
      const slotEl = slotRefs.current[exitingId];
      return hover.hoveredDockIdRef.current === exitingId || Boolean(slotEl?.matches(":hover"));
    },
    [draggingIdLiveRef, hover.hoveredDockIdRef]
  );

  const requestPanelWithPopoverHandoff = useCallback(
    (
      panel: "library" | "eq" | "settings",
      executor: () => void,
      dockId: DockItemId,
      openedFromTooltip: boolean
    ) => {
      hover.setHoverTooltip(null);
      const currentPopId = activePopoverIdRef.current;
      if (currentPopId === "volume" || currentPopId === "more") {
        const rect = smallBubbleShellRef.current?.getBoundingClientRect();
        const measuredWidth =
          rect && rect.width > 0
            ? Math.round(rect.width * 100) / 100
            : SMALL_MENU_DEFAULT_WIDTH[currentPopId];
        const measuredHeight =
          rect && rect.height > 0 ? Math.round(rect.height * 100) / 100 : SMALL_MENU_HEIGHT;
        const handoffOrigin = {
          id: currentPopId,
          width: measuredWidth,
          height: measuredHeight,
          radius: Math.round(measuredHeight * 0.5 * 100) / 100,
        };
        closeSmallMenu(currentPopId, "panel-handoff");
        performAction(
          {
            type: "panel",
            panel,
            openedFromTooltip: false,
            openedFromPopover: handoffOrigin,
          },
          executor,
          dockId
        );
        return;
      }

      if (currentPopId === "mode") {
        cancelModeAutoHide();
        isModeJustClickedRef.current = false;
        isModeHoveredRef.current = false;
        activePopoverRef.current = null;
        activePopoverIdRef.current = null;
        setActivePopover(null);
        performAction({ type: "panel", panel, openedFromTooltip: false }, executor, dockId);
        return;
      }

      performAction({ type: "panel", panel, openedFromTooltip }, executor, dockId);
    },
    [cancelModeAutoHide, closeSmallMenu, performAction, hover.setHoverTooltip]
  );

  useEffect(() => {
    const isOverlayActive = Boolean(
      activePanel || isPanelExiting || isVolumeOpen || isPodOpen || draggingId
    );
    if (draggingId) wasDraggingRef.current = true;
    if (isOverlayActive) {
      hover.setHoverTooltip(null);
      if (activePanel) {
        if (activePopoverIdRef.current === "volume" || activePopoverIdRef.current === "more") {
          closeSmallMenu();
        } else if (!isModeJustClickedRef.current && activePopoverIdRef.current === "mode") {
          activePopoverRef.current = null;
          activePopoverIdRef.current = null;
          setActivePopover(null);
        }
      } else if (draggingId && !isModeJustClickedRef.current) {
        setActivePopover((prev) => (prev?.id === "mode" ? null : prev));
      }
      hover.clearTooltipTimer();
      return;
    }

    if (wasDraggingRef.current) {
      wasDraggingRef.current = false;
      if (hover.isPointerDownOnDockRef.current !== null) return;
      const hoveredId = hover.hoveredDockIdRef.current;
      if (hoveredId) hover.scheduleRestoreHoverTip(hoveredId, 110);
    }
  }, [
    activePanel,
    isPanelExiting,
    isVolumeOpen,
    isPodOpen,
    draggingId,
    closeSmallMenu,
    hover.setHoverTooltip,
    hover.clearTooltipTimer,
    hover.isPointerDownOnDockRef,
    hover.hoveredDockIdRef,
    hover.scheduleRestoreHoverTip,
  ]);

  const handleRegisterSlotRef = useCallback((id: DockItemId, el: HTMLDivElement | null) => {
    slotRefs.current[id] = el;
    if (id === "mode") modeSlotRef.current = el;
  }, []);

  const clearOnIslandLeave = useCallback(() => {
    hover.setHoverTooltip(null);
    cancelModeAutoHide();
    hover.clearHoveredDock();
    isModeJustClickedRef.current = false;
    isModeHoveredRef.current = false;
    setActivePopover((prev) => (prev?.id === "mode" ? null : prev));
  }, [cancelModeAutoHide, hover.setHoverTooltip, hover.clearHoveredDock]);

  const clearOnDragStart = useCallback(() => {
    pendingPanelActionRef.current = null;
    cancelModeAutoHide();
    isModeJustClickedRef.current = false;
    isModeHoveredRef.current = false;
    popoverExitModeRef.current = "normal";
    activePopoverRef.current = null;
    activePopoverIdRef.current = null;
    setActivePopover(null);
    hover.setHoverTooltip(null);
  }, [cancelModeAutoHide, hover.setHoverTooltip]);

  return {
    activePopover,
    isVolumeOpen,
    isPodOpen,
    hoverTooltip: hover.hoverTooltip,
    hoverTooltipRef: hover.hoverTooltipRef,
    hoveredDockId: hover.hoveredDockId,
    hoveredDockIdRef: hover.hoveredDockIdRef,
    slotRefs,
    smallBubbleShellRef,
    getTooltipTextRef: hover.getTooltipTextRef,
    openVolumePopover,
    closeVolumePopover,
    openPodPopover,
    closePodPopover,
    handleModeClick,
    performAction,
    requestPanelWithPopoverHandoff,
    handlePopoverExitComplete,
    consumePanelHandoffExit,
    shouldRestoreSmallPopoverTooltip,
    restoreTooltipInstant: hover.restoreTooltipInstant,
    restoreTooltipWithExplicitText: hover.restoreTooltipWithExplicitText,
    handleButtonPointerEnter: hover.handleButtonPointerEnter,
    handleButtonPointerLeave: hover.handleButtonPointerLeave,
    handleRegisterSlotRef,
    clearOnIslandLeave,
    clearOnDragStart,
    clearHoveredDock: hover.clearHoveredDock,
    handleDockPointerDown: hover.handleDockPointerDown,
    handleDockPointerUp: hover.handleDockPointerUp,
  };
}
