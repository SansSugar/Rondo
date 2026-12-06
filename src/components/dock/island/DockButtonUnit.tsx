import React from "react";
import { AnimatePresence, motion } from "framer-motion";
import type { PlayMode } from "../../../stores/useLibraryStore";
import { DockItemId } from "./constants";
import {
  renderDesktopLyricIcon,
  renderEqIcon,
  renderLibraryIcon,
  renderModeIcon,
  renderMoreIcon,
  renderNextGlyph,
  renderPlayPauseGlyph,
  renderPrevGlyph,
  renderSettingsIcon,
  renderSpeakerIcon,
} from "./IslandIcons";

export interface DockButtonUnitProps {
  id: DockItemId;
  isDragSource: boolean;
  isPlaying: boolean;
  playMode: PlayMode;
  isLiked: boolean;
  isMuted: boolean;
  volume: number;
  isDesktopLyricActive: boolean;
  activePanel: "library" | "eq" | "settings" | null;
  isVolumeOpen: boolean;
  isPodOpen: boolean;
  playShockwaveKey: number;
  onClearPlayShockwave: () => void;
  onPointerDown: (id: DockItemId, e: React.PointerEvent) => void;
  onPrevClick: () => void;
  onPlayClick: () => void;
  onNextClick: () => void;
}

export const DockButtonUnit: React.FC<DockButtonUnitProps> = ({
  id,
  isDragSource,
  isPlaying,
  playMode,
  isLiked,
  isMuted,
  volume,
  isDesktopLyricActive,
  activePanel,
  isVolumeOpen,
  isPodOpen,
  playShockwaveKey,
  onClearPlayShockwave,
  onPointerDown,
  onPrevClick,
  onPlayClick,
  onNextClick,
}) => {
  const dragSourceClass = isDragSource ? " is-drag-source" : "";
  switch (id) {
    case "playback":
      return (
        <div
          data-dock-id="playback"
          onPointerDown={(e) => onPointerDown("playback", e)}
          className={`quartz-drag-unit${dragSourceClass}`}
        >
          <div className="quartz-playback-group relative">
            <motion.button
              whileTap={{ scale: 0.88 }}
              className="quartz-icon-btn"
              onClick={(e) => {
                e.stopPropagation();
                (e.currentTarget as HTMLElement)?.blur();
                onPrevClick();
              }}
            >
              {renderPrevGlyph()}
            </motion.button>

            <div className="relative flex items-center justify-center">
              {/* 点击波纹环：挂载时不播放，单次动画结束后清零 key */}
              <AnimatePresence initial={false}>
                {playShockwaveKey > 0 && (
                  <motion.span
                    key={playShockwaveKey}
                    initial={{ scale: 0.6, opacity: 0.65 }}
                    animate={{ scale: 3.4, opacity: 0 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.42, ease: "easeOut" }}
                    onAnimationComplete={onClearPlayShockwave}
                    className="pointer-events-none absolute w-9 h-9 rounded-full border-2 border-[var(--ambient-accent,#0F172A)] z-30"
                  />
                )}
              </AnimatePresence>

              <motion.button
                whileHover={{ scale: 1.04 }}
                whileTap={{ scale: 0.92 }}
                className="quartz-play-btn relative z-10"
                onClick={(e) => {
                  e.stopPropagation();
                  (e.currentTarget as HTMLElement)?.blur();
                  onPlayClick();
                }}
              >
                <AnimatePresence mode="popLayout" initial={false}>
                  <motion.span
                    key={isPlaying ? "pause-icon" : "play-icon"}
                    initial={{ scale: 0.65, rotate: -25, opacity: 0 }}
                    animate={{ scale: 1, rotate: 0, opacity: 1 }}
                    exit={{ scale: 0.65, rotate: 25, opacity: 0 }}
                    transition={{ type: "spring", stiffness: 450, damping: 24 }}
                    className="flex items-center justify-center"
                  >
                    {renderPlayPauseGlyph(isPlaying)}
                  </motion.span>
                </AnimatePresence>
              </motion.button>
            </div>

            <motion.button
              whileTap={{ scale: 0.88 }}
              className="quartz-icon-btn"
              onClick={(e) => {
                e.stopPropagation();
                (e.currentTarget as HTMLElement)?.blur();
                onNextClick();
              }}
            >
              {renderNextGlyph()}
            </motion.button>
          </div>
        </div>
      );

    case "mode":
      return (
        <div
          data-dock-id="mode"
          onPointerDown={(e) => onPointerDown("mode", e)}
          className={`quartz-drag-unit${dragSourceClass}`}
          style={{ position: "relative" }}
        >
          <motion.button
            whileTap={{ scale: 0.88 }}
            className="quartz-icon-btn"
          >
            <div className="relative w-[17px] h-[17px]">
              <AnimatePresence initial={false}>
                <motion.span
                  key={playMode}
                  initial={{ scale: 0.7, rotate: -45, opacity: 0 }}
                  animate={{ scale: 1, rotate: 0, opacity: 1 }}
                  exit={{ scale: 0.7, rotate: 45, opacity: 0 }}
                  transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                  className="absolute inset-0 flex items-center justify-center"
                >
                  {renderModeIcon(playMode)}
                </motion.span>
              </AnimatePresence>
            </div>
          </motion.button>
        </div>
      );

    case "favorite":
      return (
        <div
          data-dock-id="favorite"
          onPointerDown={(e) => onPointerDown("favorite", e)}
          className={`quartz-drag-unit${dragSourceClass}`}
          style={{ position: "relative" }}
        >
          <motion.button
            whileTap={{ scale: 0.85 }}
            className="quartz-icon-btn"
          >
            <motion.svg
              initial={false}
              animate={{ scale: isLiked ? [0.78, 1.12, 1] : [1.08, 0.9, 1] }}
              transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
              width="16.5"
              height="16.5"
              viewBox="0 0 24 24"
              fill={isLiked ? "#EF4444" : "none"}
              stroke={isLiked ? "#EF4444" : "currentColor"}
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="transition-colors duration-150 ease-out"
            >
              <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
            </motion.svg>
          </motion.button>
        </div>
      );

    case "volume":
      return (
        <div
          data-dock-id="volume"
          onPointerDown={(e) => onPointerDown("volume", e)}
          className={`quartz-drag-unit ${isVolumeOpen ? "has-popover" : ""}${dragSourceClass}`}
          style={{ position: "relative" }}
        >
          <motion.button
            whileTap={{ scale: 0.88 }}
            className={`quartz-icon-btn ${isVolumeOpen ? "is-active" : ""}`}
          >
            {renderSpeakerIcon(isMuted || volume === 0, 16.5)}
          </motion.button>
        </div>
      );

    case "eq":
      return (
        <div
          data-dock-id="eq"
          onPointerDown={(e) => onPointerDown("eq", e)}
          className={`quartz-drag-unit${dragSourceClass}`}
          style={{ position: "relative" }}
        >
          <motion.button
            whileTap={{ scale: 0.88 }}
            className={`quartz-icon-btn ${activePanel === "eq" ? "is-active" : ""}`}
          >
            {renderEqIcon()}
          </motion.button>
        </div>
      );

    case "library":
      return (
        <div
          data-dock-id="library"
          onPointerDown={(e) => onPointerDown("library", e)}
          className={`quartz-drag-unit${dragSourceClass}`}
          style={{ position: "relative" }}
        >
          <motion.button
            whileTap={{ scale: 0.88 }}
            className={`quartz-icon-btn ${activePanel === "library" ? "is-active" : ""}`}
          >
            {renderLibraryIcon()}
          </motion.button>
        </div>
      );

    case "desktop-lyric":
      return (
        <div
          data-dock-id="desktop-lyric"
          onPointerDown={(e) => onPointerDown("desktop-lyric", e)}
          className={`quartz-drag-unit${dragSourceClass}`}
          style={{ position: "relative" }}
        >
          <motion.button
            whileTap={{ scale: 0.88 }}
            aria-pressed={isDesktopLyricActive}
            className="quartz-icon-btn"
          >
            {renderDesktopLyricIcon(isDesktopLyricActive, true)}
          </motion.button>
        </div>
      );

    case "more":
      return (
        <div
          data-dock-id="more"
          onPointerDown={(e) => onPointerDown("more", e)}
          className={`quartz-drag-unit ${isPodOpen ? "has-popover" : ""}${dragSourceClass}`}
          style={{ position: "relative" }}
        >
          <motion.button
            whileTap={{ scale: 0.88 }}
            className={`quartz-icon-btn ${isPodOpen ? "is-active" : ""}`}
          >
            {renderMoreIcon()}
          </motion.button>
        </div>
      );

    case "settings":
      return (
        <div
          data-dock-id="settings"
          onPointerDown={(e) => onPointerDown("settings", e)}
          className={`quartz-drag-unit${dragSourceClass}`}
          style={{ position: "relative" }}
        >
          <motion.button
            whileTap={{ scale: 0.88 }}
            className={`quartz-icon-btn ${activePanel === "settings" ? "is-active" : ""}`}
          >
            {renderSettingsIcon()}
          </motion.button>
        </div>
      );
  }
};
