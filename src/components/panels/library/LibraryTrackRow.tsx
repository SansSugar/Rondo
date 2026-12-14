import React from "react";
import { motion } from "framer-motion";
import { Track } from "../../../types/library";
import { localizeTrackMetaField, useTranslation } from "../../../i18n";
import { useResolvedTheme } from "../../../utils/theme";
import { ScrollFadeText } from "../../common/ScrollFadeText";
import { TrackCoverThumb } from "./TrackCoverThumb";
import { formatDuration } from "./utils";

export interface LibraryTrackRowProps {
  track: Track;
  index: number;
  topPx: number;
  isCurrent: boolean;
  isPlaying: boolean;
  currentCoverUrl: string | null;
  isContextActive: boolean;
  isBatchSelectMode: boolean;
  isBatchSelected: boolean;
  onRowClick: (e: React.MouseEvent, track: Track) => void;
  onRowDoubleClick: (track: Track) => void;
  onRowContextMenu: (e: React.MouseEvent, track: Track) => void;
  onSingleClickPlay: (e: React.MouseEvent, track: Track) => void;
  onToggleCurrentTrack: (e: React.MouseEvent) => void;
  onToggleFavorite: (trackId: number) => void;
}

export const LibraryTrackRow: React.FC<LibraryTrackRowProps> = React.memo(({
  track,
  index,
  topPx,
  isCurrent,
  isPlaying,
  currentCoverUrl,
  isContextActive,
  isBatchSelectMode,
  isBatchSelected,
  onRowClick,
  onRowDoubleClick,
  onRowContextMenu,
  onSingleClickPlay,
  onToggleCurrentTrack,
  onToggleFavorite,
}) => {
  const { t, locale } = useTranslation();
  const isDark = useResolvedTheme() === "dark";
  const displayTitle = localizeTrackMetaField(track.title, "title", locale);
  const displayAlbum = localizeTrackMetaField(track.album, "album", locale);
  const displayArtist = localizeTrackMetaField(track.artist, "artist", locale);
  const rowStyle: React.CSSProperties = {
    position: "absolute",
    top: `${topPx}px`,
    left: 0,
    right: 0,
    contain: "layout style paint",
    ...(isBatchSelected
      ? { background: isDark ? "rgba(255, 255, 255, 0.06)" : "rgba(15, 23, 42, 0.045)" }
      : undefined),
  };

  return (
    <div
      role="row"
      data-context-menu-target="true"
      data-hover-disabled={isCurrent ? "true" : undefined}
      data-context-active={isContextActive ? "true" : undefined}
      style={rowStyle}
      onClick={(e) => onRowClick(e, track)}
      onDoubleClick={() => onRowDoubleClick(track)}
      onContextMenu={(e) => onRowContextMenu(e, track)}
      className={`group quartz-hover-surface grid grid-cols-[32px_40px_21fr_21fr_19fr_13fr_13fr_13fr] items-center h-11 px-1 rounded-[10px] text-xs select-none border border-transparent ${
        isCurrent ? "quartz-playing-row font-medium" : ""
      }`}
    >
      <div className="relative z-10 flex items-center justify-center px-1">
        {isBatchSelectMode ? (
          <div className="flex items-center justify-center w-6 h-5 mx-auto">
            <div className="flex items-center justify-center w-5 h-5 mx-auto">
              <div
                style={
                  isBatchSelected
                    ? {
                        backgroundColor: "var(--ambient-accent, #0F172A)",
                        borderColor: "var(--ambient-accent, #0F172A)",
                        boxShadow:
                          "0 1px 2.5px var(--ambient-glow, rgba(15, 23, 42, 0.15)), inset 0 1px 0.5px rgba(255, 255, 255, 0.35)",
                      }
                    : undefined
                }
                className={`w-[15px] h-[15px] rounded-[4.5px] flex items-center justify-center border transition-colors ${
                  isBatchSelected
                    ? "border-transparent text-white"
                    : "border-slate-900/[0.18] dark:border-white/25 group-hover:border-slate-900/[0.30] dark:group-hover:border-white/40 bg-white dark:bg-white/[0.08] shadow-[inset_0_1px_1.5px_rgba(15,23,42,0.05),0_1px_0.5px_rgba(255,255,255,0.9)] dark:shadow-[inset_0_1px_1.5px_rgba(0,0,0,0.3)]"
                }`}
              >
                {isBatchSelected && (
                  <svg
                    width="9.5"
                    height="9.5"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="3.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div
            className="track-left-icon-stage"
            data-current={isCurrent ? "true" : "false"}
            data-playing={isPlaying ? "true" : "false"}
          >
            {/* 1. 默认数字序号层 */}
            <span className="track-left-icon-layer is-index text-slate-400 dark:text-[#64748B] font-mono font-medium tabular-nums text-[11px]">
              {index + 1}
            </span>

            {/* 2. 当前曲目声波三竖线层（仅在播放中运行 GPU scaleY 关键帧） */}
            <div className="track-left-icon-layer is-eq" aria-hidden="true">
              <div className="flex items-end justify-center gap-[2px] h-3.5 w-3.5">
                <span className="track-eq-bar is-bar-1" />
                <span className="track-eq-bar is-bar-2" />
                <span className="track-eq-bar is-bar-3" />
              </div>
            </div>

            {/* 3. 悬浮/右键激活交互按钮：承载播放三角形与暂停双竖线错峰切换（与声波柱统一接入 --ambient-accent） */}
            <button
              type="button"
              onClick={isCurrent ? onToggleCurrentTrack : (e) => onSingleClickPlay(e, track)}
              aria-label={isCurrent && isPlaying ? t("library.actions.pause") : t("library.actions.play")}
              className="track-left-icon-btn"
            >
              <span className="track-left-icon-layer is-play">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" stroke="none">
                  <polygon points="6 4 20 12 6 20 6 4" />
                </svg>
              </span>
              <span className="track-left-icon-layer is-pause">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor">
                  <rect x="6" y="4" width="4" height="16" rx="1" />
                  <rect x="14" y="4" width="4" height="16" rx="1" />
                </svg>
              </span>
            </button>
          </div>
        )}
      </div>

      <div className="relative z-10 flex items-center justify-center px-1">
        <TrackCoverThumb
          trackId={track.id}
          isCurrent={isCurrent}
          currentCoverUrl={currentCoverUrl}
        />
      </div>

      <div className="relative z-10 px-3 flex items-center gap-1.5 min-w-0 overflow-hidden text-left">
        <ScrollFadeText
          text={displayTitle}
          className={`min-w-0 text-[13px] leading-tight flex-1 ${
            isCurrent || isContextActive
              ? "font-semibold text-slate-900 dark:text-[#F8FAFC]"
              : "font-medium text-slate-700 dark:text-[#CBD5E1] group-hover:text-slate-900 dark:group-hover:text-[#F8FAFC]"
          }`}
        >
          {displayTitle}
        </ScrollFadeText>
        {track.cue_sheet_path && (
          <span className="quartz-badge text-[8px] px-1 py-[1.5px] rounded-[4px] text-slate-600 dark:text-[#94A3B8] font-sans font-bold tracking-wider shrink-0 leading-none">
            CUE
          </span>
        )}
      </div>

      <div className="relative z-10 px-3 text-left min-w-0 overflow-hidden">
        <ScrollFadeText text={displayAlbum} className="text-slate-500 dark:text-[#94A3B8] text-xs w-full">
          {displayAlbum}
        </ScrollFadeText>
      </div>

      <div className="relative z-10 px-3 text-left min-w-0 overflow-hidden">
        <ScrollFadeText text={displayArtist} className="text-slate-600 dark:text-[#CBD5E1] text-xs w-full">
          {displayArtist}
        </ScrollFadeText>
      </div>

      <div
        className={`relative z-10 px-1 text-center font-sans font-medium tabular-nums text-[11px] whitespace-nowrap overflow-hidden ${
          isCurrent || isContextActive ? "text-slate-600 dark:text-[#CBD5E1]" : "text-slate-500 dark:text-[#94A3B8]"
        }`}
      >
        {formatDuration(track.duration_ms)}
      </div>

      <div className="relative z-10 px-1 flex items-center justify-center">
        <motion.button
          type="button"
          whileTap={{ scale: 0.8 }}
          onClick={(e) => {
            e.stopPropagation();
            onToggleFavorite(track.id);
          }}
          className={`w-6 h-6 rounded-full flex items-center justify-center transition-colors mx-auto ${
            track.is_favorite
              ? "text-[#EF4444]"
              : isContextActive
              ? "text-slate-500 dark:text-[#94A3B8]"
              : "text-slate-400/80 dark:text-[#64748B] hover:text-slate-600 dark:hover:text-[#CBD5E1]"
          }`}
        >
          <svg
            viewBox="0 0 24 24"
            fill={track.is_favorite ? "currentColor" : "none"}
            stroke="currentColor"
            strokeWidth="2"
            className="w-3.5 h-3.5"
          >
            <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" />
          </svg>
        </motion.button>
      </div>

      <div className="relative z-10 px-1 flex items-center justify-center">
        <span
          style={
            isCurrent
              ? {
                  background: isDark
                    ? "hsla(var(--ambient-hue, 38), calc(45% * var(--ambient-sat, 1)), 28%, 0.45)"
                    : "hsla(var(--ambient-hue, 38), calc(45% * var(--ambient-sat, 1)), 92%, 0.8)",
                  color: "var(--ambient-accent, #B45309)",
                }
              : isContextActive
              ? {
                  background: isDark ? "rgba(255, 255, 255, 0.10)" : "rgba(15, 23, 42, 0.08)",
                  color: isDark ? "#E2E8F0" : "#334155",
                }
              : {
                  background: isDark ? "rgba(255, 255, 255, 0.05)" : "rgba(15, 23, 42, 0.04)",
                  color: isDark ? "#94A3B8" : "#64748B",
                }
          }
          className="inline-flex items-center justify-center px-1.5 py-0.5 rounded-md border border-slate-900/[0.09] dark:border-white/[0.10] font-sans font-bold uppercase tracking-wider text-[9.5px] leading-none transition-colors"
        >
          {track.format}
        </span>
      </div>
    </div>
  );
});
