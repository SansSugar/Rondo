import React from "react";
import { motion, MotionStyle } from "framer-motion";
import { Track } from "../../../types/library";
import { ScrollFadeText } from "../../common/ScrollFadeText";
import { useFixedRowVirtualizer } from "../../../utils/useFixedRowVirtualizer";
import { useResolvedTheme } from "../../../utils/theme";
import { localizeTrackMetaField, useTranslation } from "../../../i18n";
import { formatDuration } from "./utils";

export interface BatchAddCandidateRowsProps {
  filteredCandidates: Track[];
  unaddedTracksCount: number;
  isLibraryEmpty?: boolean;
  selectedIds: Set<number>;
  onToggleSelect: (id: number) => void;
  renderCoverThumb: (trackId: number) => React.ReactNode;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  resetKey?: string;
  emptyTargetLabel?: string;
  emptyContentStyle?: MotionStyle;
}

/**
 * 歌单批量添加的候选歌曲列表视图。
 * 与外层共享表头采用相同的 6 列 CSS Grid 权重配比（32px / 40px / 28fr / 28fr / 26fr / 18fr）以避免列宽错位。
 */
export const BatchAddCandidateRows: React.FC<BatchAddCandidateRowsProps> = ({
  filteredCandidates,
  unaddedTracksCount,
  isLibraryEmpty = false,
  selectedIds,
  onToggleSelect,
  renderCoverThumb,
  scrollContainerRef,
  resetKey,
  emptyTargetLabel,
  emptyContentStyle,
}) => {
  const isDark = useResolvedTheme() === "dark";
  const { t, locale } = useTranslation();
  const resolvedEmptyTarget = emptyTargetLabel ?? t("library.categories.thisPlaylist");
  const { startIndex, endIndex, totalHeight } = useFixedRowVirtualizer(
    filteredCandidates.length,
    scrollContainerRef,
    { rowHeight: 44, gap: 4, overscan: 6, resetKey }
  );

  if (filteredCandidates.length === 0) {
    return (
      <div className="flex-1 w-full flex items-center justify-center">
        <motion.div
          style={emptyContentStyle}
          className={`inline-flex flex-col items-center justify-center text-xs text-slate-500 dark:text-[#94A3B8] gap-3 p-6 text-center max-w-full transform-gpu ${
            unaddedTracksCount === 0 ? "-translate-y-4" : ""
          }`}
        >
          <div className="quartz-empty-icon">
            {isLibraryEmpty ? (
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M9 18V5l12-2v13" />
                <circle cx="6" cy="18" r="3" />
                <circle cx="18" cy="16" r="3" />
              </svg>
            ) : (
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <circle cx="11" cy="11" r="8" />
                <line x1="21" y1="21" x2="16.65" y2="16.65" />
              </svg>
            )}
          </div>
          <div className="flex flex-col items-center gap-1">
            <p className="font-semibold text-slate-700 dark:text-[#E2E8F0] text-sm">
              {isLibraryEmpty
                ? t("library.empty.noTracks")
                : unaddedTracksCount === 0
                ? t("library.batchPicker.noAddableTitle")
                : t("library.batchPicker.noMatchTitle")}
            </p>
            <p className="text-[11px] text-slate-400 dark:text-[#94A3B8] max-w-md leading-relaxed">
              {isLibraryEmpty
                ? t("library.batchPicker.emptyLibraryHint")
                : unaddedTracksCount === 0
                ? t("library.batchPicker.allAddedHint", { target: resolvedEmptyTarget })
                : t("library.batchPicker.noMatchHint")}
            </p>
          </div>
        </motion.div>
      </div>
    );
  }

  const visibleCandidates = filteredCandidates.slice(startIndex, endIndex);

  return (
    <div
      style={{ height: `${totalHeight}px` }}
      className="relative w-full text-xs text-left select-none"
    >
      {visibleCandidates.map((track, offset) => {
        const idx = startIndex + offset;
        const isSelected = selectedIds.has(track.id);
        const displayTitle = localizeTrackMetaField(track.title, "title", locale);
        const displayAlbum = localizeTrackMetaField(track.album, "album", locale);
        const displayArtist = localizeTrackMetaField(track.artist, "artist", locale);

        return (
          <div
            role="row"
            key={track.id}
            onClick={() => onToggleSelect(track.id)}
            style={{
              position: "absolute",
              top: `${idx * 48}px`,
              left: 0,
              right: 0,
              contain: "layout style paint",
              ...(isSelected
                ? {
                    background: isDark
                      ? "rgba(255, 255, 255, 0.06)"
                      : "rgba(15, 23, 42, 0.045)",
                  }
                : undefined),
            }}
            className="group quartz-hover-surface relative grid grid-cols-[32px_40px_28fr_28fr_26fr_18fr] items-center h-11 px-1 rounded-[10px] text-xs select-none border border-transparent w-full"
          >
            <div className="w-[32px] relative z-10 px-1 flex items-center justify-center">
              <div className="flex items-center justify-center w-5 h-5 mx-auto">
                <div
                  style={
                    isSelected
                      ? {
                          backgroundColor: "var(--ambient-accent, #0F172A)",
                          borderColor: "var(--ambient-accent, #0F172A)",
                          boxShadow:
                            "0 1px 2.5px var(--ambient-glow, rgba(15, 23, 42, 0.15)), inset 0 1px 0.5px rgba(255, 255, 255, 0.35)",
                        }
                      : undefined
                  }
                  className={`w-[15px] h-[15px] rounded-[4.5px] flex items-center justify-center border transition-colors ${
                    isSelected
                      ? "border-transparent text-white"
                      : "border-slate-900/[0.18] dark:border-white/25 group-hover:border-slate-900/[0.30] dark:group-hover:border-white/40 bg-white dark:bg-white/[0.08] shadow-[inset_0_1px_1.5px_rgba(15,23,42,0.05),0_1px_0.5px_rgba(255,255,255,0.9)] dark:shadow-[inset_0_1px_1.5px_rgba(0,0,0,0.3)]"
                  }`}
                >
                  {isSelected && (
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

            <div className="w-[40px] relative z-10 px-1 flex items-center justify-center">
              <div className="flex items-center justify-center">
                {renderCoverThumb(track.id)}
              </div>
            </div>

            <div className="relative z-10 px-3 overflow-hidden min-w-0">
              <div className="flex items-center gap-1.5 min-w-0 overflow-hidden text-left">
                <ScrollFadeText
                  text={displayTitle}
                  className={`min-w-0 text-[13px] leading-tight flex-1 ${
                    isSelected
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
            </div>

            <div className="relative z-10 px-3 text-slate-500 dark:text-[#94A3B8] text-left min-w-0 overflow-hidden">
              <ScrollFadeText
                text={displayAlbum}
                className="w-full text-slate-500 dark:text-[#94A3B8] text-xs"
              >
                {displayAlbum}
              </ScrollFadeText>
            </div>

            <div className="relative z-10 px-3 text-slate-600 dark:text-[#CBD5E1] text-left min-w-0 overflow-hidden">
              <ScrollFadeText
                text={displayArtist}
                className="w-full text-slate-600 dark:text-[#CBD5E1] text-xs"
              >
                {displayArtist}
              </ScrollFadeText>
            </div>

            <div className="relative z-10 px-1 text-center font-sans font-medium tabular-nums text-[11px] text-slate-500 dark:text-[#94A3B8] whitespace-nowrap overflow-hidden min-w-0">
              {formatDuration(track.duration_ms)}
            </div>
          </div>
        );
      })}
    </div>
  );
};
