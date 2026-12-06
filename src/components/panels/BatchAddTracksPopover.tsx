import React, { useEffect, useState } from "react";
import { motion, MotionStyle, MotionValue } from "framer-motion";
import { Track, Playlist } from "../../types/library";
import { ScrollFadeText } from "../common/ScrollFadeText";
import { useFixedRowVirtualizer } from "../../utils/useFixedRowVirtualizer";
import { useResolvedTheme } from "../../utils/theme";
import { localizeTrackMetaField, useTranslation } from "../../i18n";

export type PickerFilterType = "all" | "favorites" | `playlist-${number}`;

/**
 * 计算候选筛选栏分类项的单调垂直序数，用于驱动候选列表上下切换方向
 */
export function getPickerFilterOrder(
  filter: PickerFilterType,
  selectablePlaylists: Playlist[]
): number {
  if (filter === "all") return 0;
  if (filter === "favorites") return 1;
  const idx = selectablePlaylists.findIndex((p) => `playlist-${p.id}` === filter);
  return 2 + (idx >= 0 ? idx : 0);
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
}

export interface BatchAddCandidateRowsProps {
  filteredCandidates: Track[];
  unaddedTracksCount: number;
  isLibraryEmpty?: boolean;
  selectedIds: Set<number>;
  onToggleSelect: (id: number) => void;
  renderCoverThumb: (trackId: number) => React.ReactNode;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  resetKey?: string;
  animateOpeningSpacer?: boolean;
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
                      : "border-slate-300/95 dark:border-white/25 group-hover:border-slate-400 dark:group-hover:border-white/40 bg-white dark:bg-white/[0.08] shadow-[inset_0_1px_1.5px_rgba(15,23,42,0.05),0_1px_0.5px_rgba(255,255,255,0.9)] dark:shadow-[inset_0_1px_1.5px_rgba(0,0,0,0.3)]"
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
                  text={localizeTrackMetaField(track.title, "title", locale)}
                  className={`min-w-0 text-[13px] leading-tight flex-1 ${
                    isSelected
                      ? "font-semibold text-slate-900 dark:text-[#F8FAFC]"
                      : "font-medium text-slate-700 dark:text-[#CBD5E1] group-hover:text-slate-900 dark:group-hover:text-[#F8FAFC]"
                  }`}
                >
                  {localizeTrackMetaField(track.title, "title", locale)}
                </ScrollFadeText>
                {track.cue_sheet_path && (
                  <span className="text-[8px] px-1 py-[1.5px] rounded-[3px] bg-slate-200/90 dark:bg-white/[0.10] text-slate-600 dark:text-[#94A3B8] font-sans font-bold tracking-wider shrink-0 leading-none">
                    CUE
                  </span>
                )}
              </div>
            </div>

            <div className="relative z-10 px-3 text-slate-500 dark:text-[#94A3B8] text-left min-w-0 overflow-hidden">
              <ScrollFadeText
                text={localizeTrackMetaField(track.album, "album", locale)}
                className="w-full text-slate-500 dark:text-[#94A3B8] text-xs"
              >
                {localizeTrackMetaField(track.album, "album", locale)}
              </ScrollFadeText>
            </div>

            <div className="relative z-10 px-3 text-slate-600 dark:text-[#CBD5E1] text-left min-w-0 overflow-hidden">
              <ScrollFadeText
                text={localizeTrackMetaField(track.artist, "artist", locale)}
                className="w-full text-slate-600 dark:text-[#CBD5E1] text-xs"
              >
                {localizeTrackMetaField(track.artist, "artist", locale)}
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

export interface BatchAddFilterDrawerProps {
  selectablePlaylists: Playlist[];
  playlistTracksMap: Record<number, Track[]>;
  fetchPlaylistTracks: (playlistId: number) => Promise<Track[]>;
  unaddedTracksCount: number;
  unaddedFavoritesCount: number;
  hideFavoritesFilter?: boolean;
  search: string;
  onSearchChange: (val: string) => void;
  filterType: PickerFilterType;
  onFilterTypeChange: (nextFilter: PickerFilterType) => void;
  selectedCount: number;
  onConfirmAdd: () => void;
  onClose: () => void;
  enterDelay?: number;
  enterDuration?: number;
  exitDuration?: number;
  widthMv?: MotionValue<number>;
  onDrawerEntered?: () => void;
}

const DRAWER_EASE: [number, number, number, number] = [0.1, 0.9, 0.2, 1];
export const BATCH_ADD_DRAWER_WIDTH = 162;

/**
 * 歌单批量添加的右侧 162px 筛选抽屉。
 * 仅由外层容器执行 width: 0 <-> 162px 与 opacity 过渡，内层保持静态定宽 162px 并紧贴外层左缘，
 * 确保抽屉与左侧列表全程零缝隙贴合、无挤压变形，且进退场与左侧列表上移刷新时序严格同拍。
 */
export const BatchAddFilterDrawer: React.FC<BatchAddFilterDrawerProps> = ({
  selectablePlaylists,
  playlistTracksMap,
  fetchPlaylistTracks,
  unaddedTracksCount,
  unaddedFavoritesCount,
  hideFavoritesFilter = false,
  search,
  onSearchChange,
  filterType,
  onFilterTypeChange,
  selectedCount,
  onConfirmAdd,
  enterDelay = 0,
  enterDuration = 0.28,
  exitDuration = 0.28,
  widthMv,
  onDrawerEntered,
}) => {
  const [isDrawerEntered, setIsDrawerEntered] = useState(false);
  const { t } = useTranslation();

  // 抽屉彻底卸载后兜底归零共享宽度，防止异常中断导致表头轨道停留在收缩态
  useEffect(() => {
    return () => {
      widthMv?.set(0);
    };
  }, [widthMv]);

  const drawerVariants = {
    initial: { width: 0, opacity: 0 },
    animate: {
      width: BATCH_ADD_DRAWER_WIDTH,
      opacity: 1,
      transition: {
        width: { delay: enterDelay, duration: enterDuration, ease: DRAWER_EASE },
        opacity: { delay: enterDelay, duration: 0.08, ease: "easeOut" as const },
      },
    },
    exit: {
      width: 0,
      opacity: 0,
      transition: {
        width: { duration: exitDuration, ease: DRAWER_EASE },
        opacity: { duration: exitDuration, ease: DRAWER_EASE },
      },
    },
  };

  return (
    <motion.div
      style={widthMv ? { width: widthMv } : undefined}
      variants={drawerVariants}
      initial="initial"
      animate="animate"
      exit="exit"
      onAnimationComplete={(definition) => {
        if (
          definition === "animate" ||
          (typeof definition === "object" &&
            definition !== null &&
            "width" in definition &&
            (definition as { width?: number }).width === BATCH_ADD_DRAWER_WIDTH)
        ) {
          setIsDrawerEntered(true);
          onDrawerEntered?.();
        }
      }}
      onClick={(e) => e.stopPropagation()}
      className="h-full shrink-0 overflow-hidden relative z-20 select-none"
    >
      <div
        style={{
          background: "var(--quartz-drawer-bg)",
        }}
        className="w-[162px] h-full px-3 pt-1.5 pb-2 flex flex-col shrink-0 border-l border-slate-900/[0.085] dark:border-white/[0.09] shadow-[inset_1px_0_0_rgba(255,255,255,0.9),-8px_0_20px_-10px_rgba(15,23,42,0.06)] dark:shadow-[inset_1px_0_0_rgba(255,255,255,0.06),-8px_0_20px_-10px_rgba(0,0,0,0.45)] overflow-hidden transform-gpu"
      >
        <div className="relative w-full h-7 flex items-center shrink-0">
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.0"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="text-slate-400 dark:text-[#64748B] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none z-10"
          >
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          <input
            type="text"
            placeholder={t("library.batchPicker.searchPlaceholder")}
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            className="quartz-input w-full h-[27px] pl-7 pr-6 text-xs rounded-lg"
          />
          {search && (
            <button
              type="button"
              onClick={() => onSearchChange("")}
              className="quartz-hover-surface quartz-hover-subtle absolute right-1.5 top-1/2 -translate-y-1/2 w-4 h-4 rounded-full flex items-center justify-center text-slate-400 dark:text-[#64748B] hover:text-slate-700 dark:hover:text-[#F1F5F9] transition-colors z-10"
              title={t("common.clearSearch")}
            >
              <svg
                width="10"
                height="10"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="relative z-10"
              >
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          )}
        </div>

        <div className="my-1 quartz-divider shrink-0" />

        <div className="flex-1 min-h-0 flex flex-col gap-0.5">
          <button
            type="button"
            onClick={() => onFilterTypeChange("all")}
            data-hover-disabled={filterType === "all" ? "true" : undefined}
            className={`quartz-hover-surface relative w-full h-[27px] pl-2 pr-[13.5px] rounded-[9px] text-xs flex items-center justify-between select-none focus:outline-none shrink-0 ${
              filterType === "all"
                ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                : "text-[#475569] dark:text-[#94A3B8] font-medium hover:text-[#0F172A] dark:hover:text-[#F1F5F9]"
            }`}
          >
            {filterType === "all" && (
              <motion.div
                layoutId={isDrawerEntered ? "batchPickerActiveFilter" : undefined}
                initial={false}
                className="absolute inset-0 quartz-active-tile rounded-[9px] z-0"
                transition={{ type: "spring", damping: 28, stiffness: 400 }}
              />
            )}
            <div className="relative z-10 flex items-center gap-1.5 min-w-0 flex-1 pr-1 text-left">
              <span
                className={`shrink-0 flex items-center justify-center w-3.5 h-3.5 ${
                  filterType === "all" ? "text-[#0F172A] dark:text-[#F1F5F9]" : "text-slate-400 dark:text-[#64748B]"
                }`}
              >
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.0"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M9 18V5l12-2v13" />
                  <circle cx="6" cy="18" r="3" />
                  <circle cx="18" cy="16" r="3" />
                </svg>
              </span>
              <span className="truncate flex-1 min-w-0">{t("library.categories.all")}</span>
            </div>
            <span className="relative z-10 min-w-[24px] text-right font-sans font-medium tabular-nums text-xs text-[#64748B] dark:text-[#94A3B8] shrink-0 ml-2">
              {unaddedTracksCount}
            </span>
          </button>

          {!hideFavoritesFilter && (
            <button
              type="button"
              onClick={() => onFilterTypeChange("favorites")}
              data-hover-disabled={filterType === "favorites" ? "true" : undefined}
              className={`quartz-hover-surface relative w-full h-[27px] pl-2 pr-[13.5px] rounded-[9px] text-xs flex items-center justify-between select-none focus:outline-none shrink-0 ${
                filterType === "favorites"
                  ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                  : "text-[#475569] dark:text-[#94A3B8] font-medium hover:text-[#0F172A] dark:hover:text-[#F1F5F9]"
              }`}
            >
              {filterType === "favorites" && (
                <motion.div
                  layoutId={isDrawerEntered ? "batchPickerActiveFilter" : undefined}
                  initial={false}
                  className="absolute inset-0 quartz-active-tile rounded-[9px] z-0"
                  transition={{ type: "spring", damping: 28, stiffness: 400 }}
                />
              )}
              <div className="relative z-10 flex items-center gap-1.5 min-w-0 flex-1 pr-1 text-left">
                <span
                  className={`shrink-0 flex items-center justify-center w-3.5 h-3.5 ${
                    filterType === "favorites" ? "text-[#0F172A] dark:text-[#F1F5F9]" : "text-slate-400 dark:text-[#64748B]"
                  }`}
                >
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.0"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
                  </svg>
                </span>
                <span className="truncate flex-1 min-w-0">{t("library.categories.favorites")}</span>
              </div>
              <span className="relative z-10 min-w-[24px] text-right font-sans font-medium tabular-nums text-xs text-[#64748B] dark:text-[#94A3B8] shrink-0 ml-2">
                {unaddedFavoritesCount}
              </span>
            </button>
          )}

          <div
            className={`flex items-center gap-1.5 pl-2 pr-[13.5px] h-[22px] text-xs transition-colors select-none shrink-0 ${
              filterType.startsWith("playlist-")
                ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                : "text-[#475569] dark:text-[#94A3B8] font-medium"
            }`}
          >
            <span
              className={`shrink-0 flex items-center justify-center w-3.5 h-3.5 transition-colors ${
                filterType.startsWith("playlist-") ? "text-[#0F172A] dark:text-[#F1F5F9]" : "text-slate-400 dark:text-[#64748B]"
              }`}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.0"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
              </svg>
            </span>
            <span className="truncate">{t("library.categories.playlists")}</span>
          </div>

          <div
            style={{ scrollbarGutter: "stable" }}
            className="flex-1 min-h-0 quartz-well p-1 overflow-y-auto custom-scrollbar flex flex-col gap-0.5"
          >
            {selectablePlaylists.length === 0 ? (
              <div className="h-full flex items-center justify-center text-xs text-slate-400 dark:text-[#64748B] text-center px-2">
                {t("library.batchPicker.noOtherPlaylists")}
              </div>
            ) : (
              selectablePlaylists.map((pl) => {
                const isActive = filterType === `playlist-${pl.id}`;
                return (
                  <button
                    key={pl.id}
                    type="button"
                    onClick={() => {
                      onFilterTypeChange(`playlist-${pl.id}`);
                      if (!playlistTracksMap[pl.id]) {
                        fetchPlaylistTracks(pl.id);
                      }
                    }}
                    data-hover-disabled={isActive ? "true" : undefined}
                    className={`quartz-hover-surface relative w-full h-[25px] pl-1.5 pr-[6.5px] rounded-lg text-xs flex items-center justify-between select-none focus:outline-none shrink-0 ${
                      isActive
                        ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                        : "text-[#475569] dark:text-[#94A3B8] font-medium hover:text-[#0F172A] dark:hover:text-[#F1F5F9]"
                    }`}
                  >
                    {isActive && (
                      <motion.div
                        layoutId={isDrawerEntered ? "batchPickerActiveFilter" : undefined}
                        initial={false}
                        className="absolute inset-0 quartz-active-tile rounded-lg z-0"
                        transition={{ type: "spring", damping: 28, stiffness: 400 }}
                      />
                    )}
                    <div className="relative z-10 flex items-center gap-1.5 min-w-0 flex-1 text-left">
                      <span
                        className={`shrink-0 flex items-center justify-center w-3 h-3 ${
                          isActive ? "text-[#0F172A] dark:text-[#F1F5F9]" : "text-slate-400 dark:text-[#64748B]"
                        }`}
                      >
                        <svg
                          width="12"
                          height="12"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2.1"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <line x1="8" y1="6" x2="21" y2="6" />
                          <line x1="8" y1="12" x2="21" y2="12" />
                          <line x1="8" y1="18" x2="21" y2="18" />
                          <line x1="3" y1="6" x2="3.01" y2="6" />
                          <line x1="3" y1="12" x2="3.01" y2="12" />
                          <line x1="3" y1="18" x2="3.01" y2="18" />
                        </svg>
                      </span>
                      <ScrollFadeText
                        text={pl.name}
                        className="flex-1 min-w-0 text-left font-medium"
                        maskWidth={14}
                      >
                        {pl.name}
                      </ScrollFadeText>
                    </div>

                    <span className="relative z-10 min-w-[20px] text-right font-sans font-medium tabular-nums text-xs text-[#64748B] dark:text-[#94A3B8] shrink-0 ml-1.5">
                      {pl.track_count}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>

        <div className="pt-1.5 shrink-0">
          <button
            type="button"
            disabled={selectedCount === 0}
            onClick={onConfirmAdd}
            className="w-full quartz-btn quartz-btn-primary quartz-btn-capsule"
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="transition-colors"
            >
              <polyline points="20 6 9 17 4 12" />
            </svg>
            <span className="truncate">{t("library.batchPicker.confirmAdd")}</span>
          </button>
        </div>
      </div>
    </motion.div>
  );
};
