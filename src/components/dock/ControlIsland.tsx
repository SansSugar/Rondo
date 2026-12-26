import React, { useState, useRef, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { invoke } from "@tauri-apps/api/core";
import { usePlayerStore } from "../../stores/usePlayerStore";
import { useLibraryStore } from "../../stores/useLibraryStore";
import { useTranslation } from "../../i18n";
import { useSettingsStore } from "../../stores/useSettingsStore";
import { ProgressBar } from "./ProgressBar";
import { QuartzPod } from "./QuartzPod";
import { useResolvedTheme } from "../../utils/theme";
import {
  buildIslandBoxShadow,
  ControlIslandProps,
  DockItemId,
  MOTION_CONFIG,
} from "./island/constants";
import { MeasuredModeToastBubble } from "./island/IslandToastBubbles";
import { MorphableSmallMenuBubble } from "./island/MorphableSmallMenuBubble";
import { VolumePopoverContent } from "./island/VolumePopoverContent";
import { FloatingDragOverlay } from "./island/FloatingDragOverlay";
import { DockButtonUnit } from "./island/DockButtonUnit";
import { DockSlotItem } from "./island/DockSlotItem";
import { useDockDragReorder } from "./island/useDockDragReorder";
import { useIslandOpticalEffects } from "./island/useIslandOpticalEffects";
import { useIslandOverlayCoordinator } from "./island/useIslandOverlayCoordinator";

export type { ControlIslandProps } from "./island/constants";

/**
 * 底部主控制岛组件。
 * 组合光学高光/频谱阴影 Hook、浮层串行协调 Hook 与长按拖拽重排 Hook。
 */
export const ControlIsland: React.FC<ControlIslandProps> = ({
  onToggleLibrary,
  onToggleEq,
  onToggleSettings,
  onAdjustLyricOffset,
  activePanel = null,
  isPanelExiting = false,
  onRequestAction,
}) => {
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const volume = usePlayerStore((s) => s.volume);
  const isMuted = usePlayerStore((s) => s.isMuted);
  const togglePlay = usePlayerStore((s) => s.togglePlay);
  const isWindowSuspended = usePlayerStore((s) => s.isWindowSuspended);

  const currentTrack = useLibraryStore((s) => s.currentTrack);
  const toggleFavorite = useLibraryStore((s) => s.toggleFavorite);
  const playNextTrack = useLibraryStore((s) => s.playNextTrack);
  const playPreviousTrack = useLibraryStore((s) => s.playPreviousTrack);
  const playMode = useLibraryStore((s) => s.playMode);
  const cyclePlayMode = useLibraryStore((s) => s.cyclePlayMode);

  const resolvedTheme = useResolvedTheme();
  const isDark = resolvedTheme === "dark";

  const lyricPreferredMode = useSettingsStore((s) => s.lyricPreferredMode);
  const taskbarAutoHide = useSettingsStore((s) => s.taskbarAutoHide);
  const isDesktopLyricActive = useSettingsStore((s) => s.lyricWindowVisible);
  const isDesktopModeLyric = lyricPreferredMode === "desktop" || taskbarAutoHide;
  const isLiked = currentTrack?.is_favorite ?? false;

  const { t, locale } = useTranslation();

  const islandRef = useRef<HTMLDivElement | null>(null);
  const pulseGlowRef = useRef<HTMLDivElement | null>(null);
  const glareRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const volumeWheelHandlerRef = useRef<React.WheelEventHandler<HTMLDivElement> | null>(null);
  const draggingIdLiveRef = useRef<DockItemId | null>(null);

  const [playShockwaveKey, setPlayShockwaveKey] = useState<number>(0);

  const {
    glareOpacity,
    hoverCursorMv,
    handleIslandPointerMove,
    fadeOutGlare,
    handleContainerPointerMove,
    setHoverCursor,
  } = useIslandOpticalEffects({
    islandRef,
    pulseGlowRef,
    glareRef,
    containerRef,
    isDark,
    suspended: isWindowSuspended,
  });

  const handleToggleDesktopLyric = useCallback(async (): Promise<boolean | null> => {
    try {
      const next = await invoke<{ visible: boolean }>("toggle_lyric_window");
      const nextVisible = Boolean(next?.visible);
      useSettingsStore.getState().applyBackendLyricState({ visible: nextVisible });
      return nextVisible;
    } catch (err) {
      console.warn("切换任务栏/桌面歌词窗口失败:", err);
      return null;
    }
  }, []);

  const handlePlayClick = useCallback(() => {
    setPlayShockwaveKey((k) => k + 1);
    if (!currentTrack) {
      onToggleLibrary?.();
    } else {
      togglePlay();
    }
  }, [currentTrack, onToggleLibrary, togglePlay]);

  const handleClearPlayShockwave = useCallback(() => {
    setPlayShockwaveKey(0);
  }, []);

  // 先用 ref 桥接点击回调，避免 useDockDragReorder 与 useIslandOverlayCoordinator 互依赖
  const onItemClickBridgeRef = useRef<(id: DockItemId) => void>(() => {});
  const onDockPointerDownBridgeRef = useRef<(id: DockItemId) => void>(() => {});
  const onDockPointerUpBridgeRef = useRef<() => void>(() => {});
  const onDragStartBridgeRef = useRef<() => void>(() => {});
  const onClearHoveredDockBridgeRef = useRef<() => void>(() => {});

  const {
    displayOrder,
    slotCenters,
    draggingId,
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
  } = useDockDragReorder({
    containerRef,
    onDockPointerDown: (id) => onDockPointerDownBridgeRef.current(id),
    onDockPointerUp: () => onDockPointerUpBridgeRef.current(),
    onDragStart: () => onDragStartBridgeRef.current(),
    onItemClick: (id) => onItemClickBridgeRef.current(id),
    onSetHoverMetrics: setHoverCursor,
    onClearHoveredDock: () => onClearHoveredDockBridgeRef.current(),
  });

  draggingIdLiveRef.current = draggingId;

  const overlay = useIslandOverlayCoordinator({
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
  });

  onDockPointerDownBridgeRef.current = overlay.handleDockPointerDown;
  onDockPointerUpBridgeRef.current = overlay.handleDockPointerUp;
  onDragStartBridgeRef.current = overlay.clearOnDragStart;
  onClearHoveredDockBridgeRef.current = overlay.clearHoveredDock;

  const handleItemClick = async (id: DockItemId) => {
    if (justFinishedDragRef.current) return;

    const hadTooltip = overlay.hoverTooltipRef.current?.id === id;

    switch (id) {
      case "playback":
        break;

      case "mode":
        overlay.performAction(
          { type: "popover", popover: "mode" },
          () => overlay.handleModeClick(),
          "mode"
        );
        break;

      case "favorite": {
        overlay.hoveredDockIdRef.current = "favorite";
        let nextText = overlay.getTooltipTextRef.current("favorite") ?? t("dock.addFavorite");
        if (currentTrack) {
          await toggleFavorite(currentTrack.id);
          const latestTrack = useLibraryStore.getState().currentTrack;
          const latestLiked =
            latestTrack?.id === currentTrack.id
              ? Boolean(latestTrack.is_favorite)
              : isLiked;
          nextText = latestLiked ? t("dock.removeFavorite") : t("dock.addFavorite");
        }
        if (!hadTooltip) {
          overlay.restoreTooltipWithExplicitText("favorite", nextText);
        }
        break;
      }

      case "volume":
        if (overlay.isVolumeOpen) {
          overlay.closeVolumePopover();
          return;
        }
        overlay.performAction(
          { type: "popover", popover: "volume" },
          () => overlay.openVolumePopover(),
          "volume"
        );
        break;

      case "more":
        if (overlay.isPodOpen) {
          overlay.closePodPopover();
          return;
        }
        overlay.performAction(
          { type: "popover", popover: "more" },
          () => overlay.openPodPopover(),
          "more"
        );
        break;

      case "eq":
        overlay.requestPanelWithPopoverHandoff("eq", () => onToggleEq?.(), "eq", hadTooltip);
        break;

      case "library":
        overlay.requestPanelWithPopoverHandoff(
          "library",
          () => onToggleLibrary?.(),
          "library",
          hadTooltip
        );
        break;

      case "desktop-lyric": {
        overlay.hoveredDockIdRef.current = "desktop-lyric";
        const nextVisible = await handleToggleDesktopLyric();
        const fallbackOpen = isDesktopModeLyric
          ? t("dock.openDesktopLyric")
          : t("dock.openTaskbarLyric");
        const nextText =
          nextVisible !== null
            ? isDesktopModeLyric
              ? nextVisible
                ? t("dock.closeDesktopLyric")
                : t("dock.openDesktopLyric")
              : nextVisible
              ? t("dock.closeTaskbarLyric")
              : t("dock.openTaskbarLyric")
            : overlay.getTooltipTextRef.current("desktop-lyric") ?? fallbackOpen;
        if (!hadTooltip) {
          overlay.restoreTooltipWithExplicitText("desktop-lyric", nextText);
        }
        break;
      }

      case "settings":
        overlay.requestPanelWithPopoverHandoff(
          "settings",
          () => onToggleSettings?.(),
          "settings",
          hadTooltip
        );
        break;
    }
  };

  onItemClickBridgeRef.current = (id) => {
    void handleItemClick(id);
  };

  const handleIslandPointerLeave = useCallback(() => {
    fadeOutGlare();
    setHoverCursor(null);
    overlay.clearOnIslandLeave();
  }, [fadeOutGlare, setHoverCursor, overlay.clearOnIslandLeave]);

  const handleContainerPointerLeave = useCallback(() => {
    setHoverCursor(null);
  }, [setHoverCursor]);

  const handlePrevClickSafe = useCallback(() => {
    if (!justFinishedDragRef.current) {
      playPreviousTrack();
    }
  }, [justFinishedDragRef, playPreviousTrack]);

  const handlePlayClickSafe = useCallback(() => {
    if (!justFinishedDragRef.current) {
      handlePlayClick();
    }
  }, [justFinishedDragRef, handlePlayClick]);

  const handleNextClickSafe = useCallback(() => {
    if (!justFinishedDragRef.current) {
      playNextTrack();
    }
  }, [justFinishedDragRef, playNextTrack]);

  const renderActivePopover = () => {
    const activePopover = overlay.activePopover;
    if (!activePopover || draggingId) return null;
    const idx = displayOrder.indexOf(activePopover.id);
    if (idx === -1) return null;
    const slotEl = overlay.slotRefs.current[activePopover.id];
    const containerEl = containerRef.current;
    const centerX =
      slotEl && containerEl
        ? (() => {
            const sRect = slotEl.getBoundingClientRect();
            const cRect = containerEl.getBoundingClientRect();
            return sRect.left + sRect.width / 2 - cRect.left;
          })()
        : (slotCenters[idx] ?? 0);

    if (activePopover.id === "mode") {
      return (
        <div
          key="mode"
          data-dock-popover="mode"
          style={{
            position: "absolute",
            left: centerX,
            bottom: "calc(100% + 45px)",
            transform: "translateX(-50%)",
            zIndex: 70,
            pointerEvents: "none",
          }}
        >
          <MeasuredModeToastBubble
            mode={activePopover.mode}
            text={activePopover.text}
          />
        </div>
      );
    }

    return (
      <MorphableSmallMenuBubble
        key={`small-menu-${activePopover.sessionId}`}
        id={activePopover.id}
        tooltipText={activePopover.id === "volume" ? t("dock.volume") : t("dock.more")}
        openedFromTooltip={activePopover.openedFromTooltip}
        openedFromPanel={Boolean(activePopover.openedFromPanel)}
        targetCenterX={centerX}
        bubbleShellRef={overlay.smallBubbleShellRef}
        onWheel={
          activePopover.id === "volume"
            ? (e) => volumeWheelHandlerRef.current?.(e)
            : undefined
        }
        onPointerEnter={() => setHoverCursor(null)}
        onPointerMove={(e) => {
          e.stopPropagation();
          setHoverCursor(null);
        }}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        consumePanelHandoffExit={overlay.consumePanelHandoffExit}
        shouldRestoreTooltipOnExit={overlay.shouldRestoreSmallPopoverTooltip}
        onRestoreTooltipInstant={overlay.restoreTooltipInstant}
      >
        {activePopover.id === "volume" ? (
          <VolumePopoverContent wheelHandlerRef={volumeWheelHandlerRef} />
        ) : (
          <QuartzPod onAdjustLyricOffset={onAdjustLyricOffset} />
        )}
      </MorphableSmallMenuBubble>
    );
  };

  return (
    <div style={{ position: "relative", display: "flex", flexDirection: "column", alignItems: "center", pointerEvents: "auto" }}>
      <FloatingDragOverlay
        draggingId={draggingId}
        floatingPos={floatingPos}
        flightTarget={flightTarget}
        isFlying={isFlying}
        landingMode={landingMode}
        landScale={landScale}
        activeFlyDurationMs={activeFlyDurationMs}
        isDark={isDark}
        isPlaying={isPlaying}
        playMode={playMode}
        isLiked={isLiked}
        isMuted={isMuted}
        volume={volume}
        isDesktopLyricActive={isDesktopLyricActive}
        onFlightUpdate={handleFlightUpdate}
        onFlightComplete={finalizeFlightLanding}
      />

      <div className="relative">
        {/* 底栏低频呼吸外发光静态阴影叠层：仅通过 GPU opacity 驱动脉冲，避免高频修改 .daylight-quartz-island box-shadow 触发毛玻璃整层重绘 */}
        <div
          ref={pulseGlowRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 rounded-[26px]"
          style={{
            opacity: 0,
            willChange: "opacity",
            transform: "translateZ(0)",
            boxShadow: isDark
              ? "0 24px 52px -10px rgba(0, 0, 0, 0.32), 0 0 32px var(--ambient-glow, rgba(217, 119, 6, 0.22))"
              : "0 22px 48px -10px rgba(15, 23, 42, 0.08), 0 0 28px var(--ambient-glow, rgba(217, 119, 6, 0.18))",
          }}
        />
        <div
          ref={islandRef}
          onPointerMove={handleIslandPointerMove}
          onPointerLeave={handleIslandPointerLeave}
          className="daylight-quartz-island relative"
          style={{
            boxShadow: buildIslandBoxShadow(isDark, 0),
            "--dock-slot-single-size": `${MOTION_CONFIG.singleSlotSize}px`,
            "--dock-slot-playback-w": `${MOTION_CONFIG.playbackSlotWidth}px`,
            "--dock-slot-playback-h": `${MOTION_CONFIG.playbackSlotHeight}px`,
            "--dock-slot-border-width": `${MOTION_CONFIG.borderWidth}px`,
            "--dock-slot-border-opacity": MOTION_CONFIG.borderOpacity,
            "--dock-exit-scale": MOTION_CONFIG.exitScale,
            "--dock-exit-duration": `${MOTION_CONFIG.exitDuration}ms`,
            "--dock-exit-easing": `cubic-bezier(${MOTION_CONFIG.exitEasing.join(", ")})`,
          } as React.CSSProperties}
        >
          <motion.div
            ref={glareRef}
            className="pointer-events-none absolute inset-0 rounded-[26px] z-0 overflow-hidden"
            style={{
              opacity: glareOpacity,
              background:
                "radial-gradient(150px circle at var(--cursor-x, 270px) var(--cursor-y, 44px), var(--ambient-glow, rgba(217, 119, 6, 0.20)), transparent 100%)",
            }}
          />

          <div className="w-full px-0 pt-0 pb-0.5 relative z-40">
            <ProgressBar />
          </div>

          <div
            ref={containerRef}
            onPointerMove={handleContainerPointerMove}
            onPointerLeave={handleContainerPointerLeave}
            className={`relative ${
              overlay.activePopover || overlay.hoverTooltip ? "z-30" : "z-10"
            } w-full h-[42px] min-h-[42px] max-h-[42px] flex items-center justify-center gap-[12px]`}
          >
            <AnimatePresence onExitComplete={overlay.handlePopoverExitComplete}>
              {renderActivePopover()}
            </AnimatePresence>

            {displayOrder.map((itemId, idx) => (
              <DockSlotItem
                key={itemId}
                itemId={itemId}
                itemCenter={slotCenters[idx] ?? 0}
                isDark={isDark}
                draggingId={draggingId}
                isFlying={isFlying}
                landScale={landScale}
                slotMagnetOffset={slotMagnetOffset}
                waveState={waveState}
                hoverCursorMv={hoverCursorMv}
                activePanel={activePanel}
                activePopover={overlay.activePopover}
                hoverTooltip={overlay.hoverTooltip}
                hoveredDockId={overlay.hoveredDockId}
                ripplingSlot={ripplingSlot}
                isRippleTriggered={isRippleTriggered}
                onClearRipplingSlot={clearRipplingSlot}
                onRegisterSlotRef={overlay.handleRegisterSlotRef}
                onPointerEnter={overlay.handleButtonPointerEnter}
                onPointerLeave={overlay.handleButtonPointerLeave}
                buttonContent={
                  <DockButtonUnit
                    id={itemId}
                    isPlaying={isPlaying}
                    playMode={playMode}
                    isLiked={isLiked}
                    isMuted={isMuted}
                    volume={volume}
                    isDesktopLyricActive={isDesktopLyricActive}
                    activePanel={activePanel}
                    isVolumeOpen={overlay.isVolumeOpen}
                    isPodOpen={overlay.isPodOpen}
                    playShockwaveKey={playShockwaveKey}
                    onClearPlayShockwave={handleClearPlayShockwave}
                    onPointerDown={handlePointerDown}
                    onPrevClick={handlePrevClickSafe}
                    onPlayClick={handlePlayClickSafe}
                    onNextClick={handleNextClickSafe}
                  />
                }
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
