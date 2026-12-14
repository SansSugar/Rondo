import React, { useCallback, useEffect, useRef, useState } from "react";
import { getPlayModeLabel, PlayMode } from "../../../stores/useLibraryStore";
import { ActivePopoverState, DockItemId } from "./constants";

export interface UseIslandHoverTooltipOptions {
  activePanel: "library" | "eq" | "settings" | null;
  activePanelRef: React.MutableRefObject<"library" | "eq" | "settings" | null>;
  isPanelExitingRef: React.MutableRefObject<boolean>;
  isVolumeOpen: boolean;
  isPodOpen: boolean;
  activePopoverIdRef: React.MutableRefObject<"volume" | "more" | "mode" | null>;
  draggingIdLiveRef: React.MutableRefObject<DockItemId | null>;
  slotRefs: React.MutableRefObject<Partial<Record<DockItemId, HTMLDivElement | null>>>;
  playMode: PlayMode;
  locale: string;
  isLiked: boolean;
  isDesktopLyricActive: boolean;
  isDesktopModeLyric: boolean;
  t: (key: any) => string;
  cancelModeAutoHide: () => void;
  setActivePopover: React.Dispatch<React.SetStateAction<ActivePopoverState>>;
  isModeHoveredRef: React.MutableRefObject<boolean>;
  isModeJustClickedRef: React.MutableRefObject<boolean>;
}

/** 底栏按钮悬停槽位追踪、Tooltip 延迟/即时恢复与面板退场恢复监听 Hook。 */
export function useIslandHoverTooltip({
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
}: UseIslandHoverTooltipOptions) {
  const hoveredDockIdRef = useRef<DockItemId | null>(null);
  const [hoveredDockId, setHoveredDockId] = useState<DockItemId | null>(null);
  const [hoverTooltip, setHoverTooltip] = useState<{
    id: DockItemId;
    text: string;
    instant?: boolean;
  } | null>(null);
  const hoverTooltipRef = useRef<{
    id: DockItemId;
    text: string;
    instant?: boolean;
  } | null>(null);
  hoverTooltipRef.current = hoverTooltip;

  const isPointerDownOnDockRef = useRef<DockItemId | null>(null);
  const tooltipTimerRef = useRef<number | null>(null);

  const clearTooltipTimer = useCallback(() => {
    if (tooltipTimerRef.current) {
      clearTimeout(tooltipTimerRef.current);
      tooltipTimerRef.current = null;
    }
  }, []);

  const getTooltipText = useCallback(
    (id: DockItemId): string | null => {
      if (id === "favorite") {
        return isLiked ? t("dock.removeFavorite") : t("dock.addFavorite");
      }
      if (id === "volume") return t("dock.volume");
      if (id === "eq") return t("dock.eq");
      if (id === "library") return t("dock.library");
      if (id === "desktop-lyric") {
        if (isDesktopModeLyric) {
          return isDesktopLyricActive ? t("dock.closeDesktopLyric") : t("dock.openDesktopLyric");
        }
        return isDesktopLyricActive ? t("dock.closeTaskbarLyric") : t("dock.openTaskbarLyric");
      }
      if (id === "more") return t("dock.more");
      if (id === "settings") return t("dock.settings");
      return null;
    },
    [isLiked, isDesktopLyricActive, isDesktopModeLyric, t]
  );

  const getTooltipTextRef = useRef(getTooltipText);
  getTooltipTextRef.current = getTooltipText;
  const playModeRef = useRef(playMode);
  playModeRef.current = playMode;

  const scheduleRestoreHoverTip = useCallback(
    (id: DockItemId, delayMs = 100) => {
      if (id === "playback") return;
      clearTooltipTimer();
      tooltipTimerRef.current = window.setTimeout(() => {
        tooltipTimerRef.current = null;
        if (
          activePanelRef.current ||
          isPanelExitingRef.current ||
          activePopoverIdRef.current === "volume" ||
          activePopoverIdRef.current === "more" ||
          draggingIdLiveRef.current
        ) {
          return;
        }
        const slotEl = slotRefs.current[id];
        const stillHovered =
          hoveredDockIdRef.current === id || Boolean(slotEl?.matches(":hover"));
        if (!stillHovered) return;

        if (id === "mode") {
          isModeHoveredRef.current = true;
          setHoverTooltip(null);
          const mode = playModeRef.current;
          setActivePopover((prev) =>
            prev === null ? { id: "mode", text: getPlayModeLabel(mode, locale), mode } : prev
          );
          return;
        }

        const text = getTooltipTextRef.current(id);
        if (text) setHoverTooltip({ id, text });
      }, delayMs);
    },
    [
      clearTooltipTimer,
      locale,
      activePanelRef,
      isPanelExitingRef,
      activePopoverIdRef,
      draggingIdLiveRef,
      slotRefs,
      isModeHoveredRef,
      setActivePopover,
    ]
  );

  const restoreTooltipWithExplicitText = useCallback(
    (id: DockItemId, text: string) => {
      if (id === "playback" || id === "mode") return;
      clearTooltipTimer();
      if (
        activePanelRef.current ||
        isPanelExitingRef.current ||
        activePopoverIdRef.current === "volume" ||
        activePopoverIdRef.current === "more" ||
        draggingIdLiveRef.current ||
        hoverTooltipRef.current
      ) {
        return;
      }
      const slotEl = slotRefs.current[id];
      const stillHovered =
        hoveredDockIdRef.current === id || Boolean(slotEl?.matches(":hover"));
      if (!stillHovered) return;
      setHoverTooltip({ id, text });
    },
    [clearTooltipTimer, activePanelRef, isPanelExitingRef, activePopoverIdRef, draggingIdLiveRef, slotRefs]
  );

  const restoreTooltipInstant = useCallback(
    (id: DockItemId, text: string) => {
      clearTooltipTimer();
      if (
        activePanelRef.current ||
        activePopoverIdRef.current !== null ||
        draggingIdLiveRef.current
      ) {
        return;
      }
      const slotEl = slotRefs.current[id];
      const stillHovered =
        hoveredDockIdRef.current === id || Boolean(slotEl?.matches(":hover"));
      if (!stillHovered) return;
      hoveredDockIdRef.current = id;
      setHoverTooltip({ id, text, instant: true });
    },
    [clearTooltipTimer, activePanelRef, activePopoverIdRef, draggingIdLiveRef, slotRefs]
  );

  useEffect(() => {
    const handleRestoreInstantEvent = (e: Event) => {
      const customEvt = e as CustomEvent<{ id: DockItemId; text: string }>;
      if (customEvt.detail?.id && customEvt.detail?.text) {
        restoreTooltipInstant(customEvt.detail.id, customEvt.detail.text);
      }
    };

    const handlePanelExitCompleteEvent = () => {
      if (
        activePanelRef.current ||
        activePopoverIdRef.current !== null ||
        draggingIdLiveRef.current ||
        hoverTooltipRef.current ||
        isPointerDownOnDockRef.current !== null
      ) {
        return;
      }
      const hoveredId = hoveredDockIdRef.current;
      if (hoveredId) {
        scheduleRestoreHoverTip(hoveredId, 40);
      }
    };

    window.addEventListener("dock:restore-tooltip-instant", handleRestoreInstantEvent);
    window.addEventListener("dock:panel-exit-complete", handlePanelExitCompleteEvent);
    return () => {
      window.removeEventListener("dock:restore-tooltip-instant", handleRestoreInstantEvent);
      window.removeEventListener("dock:panel-exit-complete", handlePanelExitCompleteEvent);
    };
  }, [
    restoreTooltipInstant,
    scheduleRestoreHoverTip,
    activePanelRef,
    activePopoverIdRef,
    draggingIdLiveRef,
  ]);

  useEffect(() => clearTooltipTimer, [clearTooltipTimer]);

  useEffect(() => {
    if (hoverTooltip) {
      const nextText = getTooltipText(hoverTooltip.id);
      if (nextText && nextText !== hoverTooltip.text) {
        setHoverTooltip({ id: hoverTooltip.id, text: nextText });
      }
    }
  }, [isLiked, isDesktopLyricActive, getTooltipText, hoverTooltip]);

  const handleButtonPointerEnter = useCallback(
    (id: DockItemId) => {
      hoveredDockIdRef.current = id;
      setHoveredDockId(id);
      isModeHoveredRef.current = id === "mode";

      if (
        activePanel ||
        isPanelExitingRef.current ||
        isVolumeOpen ||
        isPodOpen ||
        draggingIdLiveRef.current
      ) {
        return;
      }

      if (id !== "mode") {
        isModeHoveredRef.current = false;
        isModeJustClickedRef.current = false;
        cancelModeAutoHide();
        setActivePopover((prev) => (prev?.id === "mode" ? null : prev));
      }

      if (id === "playback") return;

      if (id === "mode") {
        setHoverTooltip(null);
        clearTooltipTimer();
        tooltipTimerRef.current = window.setTimeout(() => {
          if (
            activePanelRef.current ||
            isPanelExitingRef.current ||
            activePopoverIdRef.current === "volume" ||
            activePopoverIdRef.current === "more" ||
            draggingIdLiveRef.current
          ) {
            return;
          }
          setActivePopover({
            id: "mode",
            text: getPlayModeLabel(playMode, locale),
            mode: playMode,
          });
        }, 80);
        return;
      }

      const text = getTooltipText(id);
      if (!text) return;

      clearTooltipTimer();
      tooltipTimerRef.current = window.setTimeout(() => {
        if (
          activePanelRef.current ||
          isPanelExitingRef.current ||
          activePopoverIdRef.current === "volume" ||
          activePopoverIdRef.current === "more" ||
          draggingIdLiveRef.current
        ) {
          return;
        }
        setHoverTooltip({ id, text });
      }, 80);
    },
    [
      activePanel,
      isPanelExitingRef,
      isVolumeOpen,
      isPodOpen,
      draggingIdLiveRef,
      isModeHoveredRef,
      isModeJustClickedRef,
      cancelModeAutoHide,
      setActivePopover,
      clearTooltipTimer,
      activePanelRef,
      activePopoverIdRef,
      playMode,
      locale,
      getTooltipText,
    ]
  );

  const handleButtonPointerLeave = useCallback(
    (id: DockItemId) => {
      if (hoveredDockIdRef.current === id) hoveredDockIdRef.current = null;
      setHoveredDockId((prev) => (prev === id ? null : prev));
      clearTooltipTimer();

      if (id === "mode") {
        isModeHoveredRef.current = false;
        isModeJustClickedRef.current = false;
        cancelModeAutoHide();
        setActivePopover((prev) => (prev?.id === "mode" ? null : prev));
        return;
      }

      setHoverTooltip((prev) => (prev?.id === id ? null : prev));
    },
    [clearTooltipTimer, isModeHoveredRef, isModeJustClickedRef, cancelModeAutoHide, setActivePopover]
  );

  const clearHoveredDock = useCallback(() => {
    hoveredDockIdRef.current = null;
    setHoveredDockId(null);
  }, []);

  const handleDockPointerDown = useCallback(
    (id: DockItemId) => {
      isPointerDownOnDockRef.current = id;
      if ((id === "favorite" || id === "desktop-lyric") && !hoverTooltipRef.current) {
        clearTooltipTimer();
      }
    },
    [clearTooltipTimer]
  );

  const handleDockPointerUp = useCallback(() => {
    isPointerDownOnDockRef.current = null;
  }, []);

  return {
    hoverTooltip,
    setHoverTooltip,
    hoverTooltipRef,
    hoveredDockId,
    hoveredDockIdRef,
    isPointerDownOnDockRef,
    getTooltipTextRef,
    clearTooltipTimer,
    scheduleRestoreHoverTip,
    restoreTooltipWithExplicitText,
    restoreTooltipInstant,
    handleButtonPointerEnter,
    handleButtonPointerLeave,
    clearHoveredDock,
    handleDockPointerDown,
    handleDockPointerUp,
  };
}
