import React from "react";
import { createPortal } from "react-dom";
import { motion } from "framer-motion";
import type { PlayMode } from "../../../stores/useLibraryStore";
import { DockItemId, MOTION_CONFIG } from "./constants";
import {
  renderDockIconOnly,
  renderNextGlyph,
  renderPlayPauseGlyph,
  renderPrevGlyph,
} from "./IslandIcons";

export interface FloatingDragOverlayProps {
  draggingId: DockItemId | null;
  floatingPos: { x: number; y: number } | null;
  flightTarget: { x: number; y: number } | null;
  isFlying: boolean;
  landingMode: "none" | "hover" | "clean";
  landScale: number;
  activeFlyDurationMs: number;
  isDark: boolean;
  isPlaying: boolean;
  playMode: PlayMode;
  isLiked: boolean;
  isMuted: boolean;
  volume: number;
  isDesktopLyricActive: boolean;
  onFlightUpdate: (left: unknown, top: unknown) => void;
  onFlightComplete: () => void;
}

export const FloatingDragOverlay: React.FC<FloatingDragOverlayProps> = ({
  draggingId,
  floatingPos,
  flightTarget,
  isFlying,
  landingMode,
  landScale,
  activeFlyDurationMs,
  isDark,
  isPlaying,
  playMode,
  isLiked,
  isMuted,
  volume,
  isDesktopLyricActive,
  onFlightUpdate,
  onFlightComplete,
}) => {
  if (!draggingId || (!floatingPos && !flightTarget)) {
    return null;
  }

  const isHoverLanding = isFlying && landingMode === "hover";
  const flySec = Math.max(0.09, activeFlyDurationMs / 1000);

  // 浮动层背景色与落地后静态按钮底色对齐：
  // 单键：拖拽 0.065 -> 落地 hover 0.06 / 离栏透明 0；三联播放组：拖拽 -> 落地回退至凹槽底色
  const glassBaseRgb = isDark ? "255, 255, 255" : "15, 23, 42";
  const dynamicGlassBg = isFlying
    ? draggingId === "playback"
      ? isDark
        ? "rgba(0, 0, 0, 0.28)"
        : "rgba(15, 23, 42, 0.046)"
      : isHoverLanding
      ? `rgba(${glassBaseRgb}, ${isDark ? 0.09 : 0.06})`
      : `rgba(${glassBaseRgb}, 0)`
    : draggingId === "playback"
    ? isDark
      ? "rgba(0, 0, 0, 0.36)"
      : "rgba(15, 23, 42, 0.065)"
    : `rgba(${glassBaseRgb}, ${isDark ? 0.10 : 0.065})`;

  const dynamicGlassShadow = isFlying
    ? "0 0 0 0 rgba(0, 0, 0, 0)"
    : isDark
    ? "0 6px 14px -2px rgba(0, 0, 0, 0.42)"
    : "0 4px 12px -2px rgba(15, 23, 42, 0.06)";

  // backdrop-filter 保持常量并置于独立 z-0 层，通过浮点 opacity 淡出避免逐帧模糊重采样
  const staticGlassBackdrop = `blur(${MOTION_CONFIG.glassBlur}px) saturate(${MOTION_CONFIG.glassSaturate}%)`;

  const portalHost =
    typeof document !== "undefined"
      ? ((document.getElementById("main-window-root") || document.body) as HTMLElement)
      : null;

  if (!portalHost) return null;

  return createPortal(
    <motion.div
      key="floating-drag-layer"
      className={`quartz-floating-drag-layer ${
        isFlying ? `is-flying is-landing-${landingMode}` : ""
      }`}
      style={{
        position: "fixed",
        transformOrigin: "center center",
        pointerEvents: "none",
        zIndex: 9999,
      }}
      initial={{ scale: 0.88, x: "-50%", y: "-50%" }}
      animate={
        isFlying && flightTarget
          ? {
              left: flightTarget.x,
              top: flightTarget.y,
              x: "-50%",
              y: "-50%",
              scale: landScale,
            }
          : {
              left: floatingPos?.x ?? 0,
              top: floatingPos?.y ?? 0,
              x: "-50%",
              y: "-50%",
              scale: 1.0,
            }
      }
      transition={
        isFlying
          ? {
              duration: activeFlyDurationMs / 1000,
              ease: [0.22, 1, 0.36, 1],
            }
          : {
              left: { duration: 0 },
              top: { duration: 0 },
              scale: { type: "spring", stiffness: 440, damping: 28 },
            }
      }
      onUpdate={(latest) => onFlightUpdate(latest.left, latest.top)}
      onAnimationComplete={() => {
        if (isFlying) {
          onFlightComplete();
        }
      }}
    >
      {draggingId === "playback" ? (
        <motion.div
          className="floating-glass-capsule"
          style={{
            position: "relative",
            backdropFilter: "none",
            WebkitBackdropFilter: "none",
          }}
          animate={{
            backgroundColor: dynamicGlassBg,
            boxShadow: dynamicGlassShadow,
          }}
          transition={{ duration: flySec, ease: [0.4, 0, 0.2, 1] }}
        >
          <motion.div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 rounded-full z-0"
            style={{
              backdropFilter: staticGlassBackdrop,
              WebkitBackdropFilter: staticGlassBackdrop,
              transform: "translateZ(0)",
            }}
            initial={false}
            animate={{ opacity: isFlying ? 0 : 1 }}
            transition={{ duration: flySec, ease: [0.4, 0, 0.2, 1] }}
          />
          <span className="capsule-sub-btn relative z-10">
            {renderPrevGlyph()}
          </span>
          <span className="capsule-play-btn relative z-10">
            {renderPlayPauseGlyph(isPlaying)}
          </span>
          <span className="capsule-sub-btn relative z-10">
            {renderNextGlyph()}
          </span>
        </motion.div>
      ) : (
        <motion.div
          className="floating-glass-disc"
          style={{
            position: "relative",
            backdropFilter: "none",
            WebkitBackdropFilter: "none",
          }}
          animate={{
            backgroundColor: dynamicGlassBg,
            boxShadow: dynamicGlassShadow,
          }}
          transition={{ duration: flySec, ease: [0.4, 0, 0.2, 1] }}
        >
          <motion.div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 rounded-full z-0"
            style={{
              backdropFilter: staticGlassBackdrop,
              WebkitBackdropFilter: staticGlassBackdrop,
              transform: "translateZ(0)",
            }}
            initial={false}
            animate={{ opacity: isFlying ? 0 : 1 }}
            transition={{ duration: flySec, ease: [0.4, 0, 0.2, 1] }}
          />
          <span className="relative z-10 flex items-center justify-center w-full h-full">
            {renderDockIconOnly(draggingId, {
              isPlaying,
              playMode,
              isLiked,
              isMuted,
              volume,
              isDesktopLyricActive,
            })}
          </span>
        </motion.div>
      )}
    </motion.div>,
    portalHost
  );
};
