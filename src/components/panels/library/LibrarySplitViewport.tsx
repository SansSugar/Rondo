import React, { MutableRefObject, RefObject } from "react";
import { motion, AnimatePresence, MotionValue } from "framer-motion";
import { Track, Playlist } from "../../../types/library";
import { LibraryViewSortState, LibraryVisualSortField } from "../../../types/settings";
import { useTranslation } from "../../../i18n";
import { BatchAddCandidateRows } from "./BatchAddCandidateRows";
import { BatchAddFilterDrawer, PickerFilterType } from "./BatchAddFilterDrawer";
import { LibraryTrackRow } from "./LibraryTrackRow";
import { LibraryTableHeader } from "./LibraryTableHeader";
import { LibraryEmptyState } from "./LibraryEmptyState";
import {
  COLLECTION_ENTER_SEC,
  NormalEmptyKind,
  emptyOverlayExitVariants,
  isCollectionCategory,
} from "./utils";

export interface LibrarySplitViewportProps {
  activeCategory: string;
  searchQuery: string;
  tracksCount: number;
  filteredTracks: Track[];
  currentTrackId: number | null;
  currentCoverUrl: string | null;
  isPlaying: boolean;
  contextMenuTrackId: number | null;
  isMountedRef: MutableRefObject<boolean>;
  transitionState: { x: number; y: number; instant: boolean };
  listBodyOpacityMv: MotionValue<number>;
  listBodyYMv: MotionValue<number>;
  tableHeaderOpacityMv: MotionValue<number>;
  pickerDrawerWidthMv: MotionValue<number>;
  normalListScrollRef: RefObject<HTMLDivElement>;
  bodyViewKey: string;
  showFullEmptyOverlay: boolean;
  emptyOverlayKey: string;
  normalEmptyKind: NormalEmptyKind | null;
  showDockedTableHeader: boolean;
  isShowingCandidateView: boolean;
  isBatchSelectMode: boolean;
  batchSelectedTrackIds: Set<number>;
  currentSortState: LibraryViewSortState | null;
  isAllSelectableChecked: boolean;
  isAllBatchChecked: boolean;
  isBatchIndeterminate: boolean;
  effectiveCandidates: Track[];
  unaddedTracksCount: number;
  unaddedFavoritesCount: number;
  batchSelectedIds: Set<number>;
  pickerHasDrawer: boolean;
  isQueueView: boolean;
  isFavoritesView: boolean;
  hasCurrentPlaylist: boolean;
  selectablePlaylists: Playlist[];
  playlistTracksMap: Record<number, Track[]>;
  fetchPlaylistTracks: (playlistId: number) => Promise<Track[]>;
  pickerSearch: string;
  visualPickerFilterType: PickerFilterType;
  virtualStartIndex: number;
  virtualEndIndex: number;
  virtualTotalHeight: number;
  onListScroll: (scrollTop: number) => void;
  onToggleSelectAll: () => void;
  onToggleAllBatchTracks: () => void;
  onVisualSort: (field: LibraryVisualSortField) => void;
  onToggleBaseOrder: () => void;
  onToggleBatchSelect: (id: number) => void;
  renderCandidateCoverThumb: (trackId: number) => React.ReactNode;
  onRowClick: (e: React.MouseEvent, track: Track) => void;
  onRowDoubleClick: (track: Track) => void;
  onRowContextMenu: (e: React.MouseEvent, track: Track) => void;
  onSingleClickPlay: (e: React.MouseEvent, track: Track) => void;
  onToggleCurrentTrack: (e: React.MouseEvent) => void;
  onToggleFavorite: (trackId: number) => void;
  onPickerSearchChange: (val: string) => void;
  onPickerFilterChange: (nextFilter: PickerFilterType) => void;
  onConfirmBatchAdd: () => void;
  onCloseBatchPicker: () => void;
}

/**
 * 音乐馆列表分屏视口：承载全宽空状态层、常驻共享表头、虚拟滚动曲目列表与右侧批量挑选抽屉。
 */
export const LibrarySplitViewport: React.FC<LibrarySplitViewportProps> = ({
  activeCategory,
  searchQuery,
  tracksCount,
  filteredTracks,
  currentTrackId,
  currentCoverUrl,
  isPlaying,
  contextMenuTrackId,
  isMountedRef,
  transitionState,
  listBodyOpacityMv,
  listBodyYMv,
  tableHeaderOpacityMv,
  pickerDrawerWidthMv,
  normalListScrollRef,
  bodyViewKey,
  showFullEmptyOverlay,
  emptyOverlayKey,
  normalEmptyKind,
  showDockedTableHeader,
  isShowingCandidateView,
  isBatchSelectMode,
  batchSelectedTrackIds,
  currentSortState,
  isAllSelectableChecked,
  isAllBatchChecked,
  isBatchIndeterminate,
  effectiveCandidates,
  unaddedTracksCount,
  unaddedFavoritesCount,
  batchSelectedIds,
  pickerHasDrawer,
  isQueueView,
  isFavoritesView,
  hasCurrentPlaylist,
  selectablePlaylists,
  playlistTracksMap,
  fetchPlaylistTracks,
  pickerSearch,
  visualPickerFilterType,
  virtualStartIndex,
  virtualEndIndex,
  virtualTotalHeight,
  onListScroll,
  onToggleSelectAll,
  onToggleAllBatchTracks,
  onVisualSort,
  onToggleBaseOrder,
  onToggleBatchSelect,
  renderCandidateCoverThumb,
  onRowClick,
  onRowDoubleClick,
  onRowContextMenu,
  onSingleClickPlay,
  onToggleCurrentTrack,
  onToggleFavorite,
  onPickerSearchChange,
  onPickerFilterChange,
  onConfirmBatchAdd,
  onCloseBatchPicker,
}) => {
  const { t } = useTranslation();

  return (
    <div
      data-library-split-pane="true"
      className="flex-1 min-h-0 flex flex-row overflow-hidden relative bg-white dark:bg-[#0E1422]"
    >
      {/* 全宽独立空状态层：绝对定位覆盖 split-pane，避免受表头高度与右侧抽屉伸缩挤压 */}
      <AnimatePresence initial={false} custom={{ instant: transitionState.instant }}>
        {showFullEmptyOverlay && (
          <motion.div
            key={emptyOverlayKey}
            custom={{ instant: transitionState.instant }}
            variants={emptyOverlayExitVariants}
            initial={
              !isMountedRef.current || transitionState.instant
                ? false
                : { opacity: 0, y: transitionState.y }
            }
            animate={{
              opacity: 1,
              x: 0,
              y: 0,
              transition: {
                duration: transitionState.instant ? 0 : 0.16,
                ease: [0.22, 1, 0.36, 1],
              },
            }}
            exit="exit"
            className="absolute inset-0 z-10 flex items-center justify-center transform-gpu"
          >
            <motion.div
              style={
                isCollectionCategory(activeCategory)
                  ? { opacity: listBodyOpacityMv, y: listBodyYMv }
                  : undefined
              }
              className="w-full h-full flex items-center justify-center transform-gpu"
            >
              <div className="inline-flex items-center justify-center max-w-full">
                <LibraryEmptyState kind={normalEmptyKind} searchQuery={searchQuery} />
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      <div
        data-library-left-pane="true"
        className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden bg-white dark:bg-[#0E1422] relative"
      >
        {!showFullEmptyOverlay && (
          <>
            {showDockedTableHeader && (
              <motion.div
                style={{ opacity: tableHeaderOpacityMv }}
                className="relative shrink-0 z-20 overflow-hidden transform-gpu"
              >
                <LibraryTableHeader
                  candidateMode={isShowingCandidateView}
                  drawerWidthMv={pickerDrawerWidthMv}
                  activeCategory={activeCategory}
                  isBatchSelectMode={isBatchSelectMode}
                  currentSortState={currentSortState}
                  isAllSelectableChecked={isAllSelectableChecked}
                  isAllBatchChecked={isAllBatchChecked}
                  isBatchIndeterminate={isBatchIndeterminate}
                  candidatesCount={effectiveCandidates.length}
                  filteredTracksCount={filteredTracks.length}
                  onToggleSelectAll={onToggleSelectAll}
                  onToggleAllBatchTracks={onToggleAllBatchTracks}
                  onVisualSort={onVisualSort}
                  onToggleBaseOrder={onToggleBaseOrder}
                />
              </motion.div>
            )}

            <motion.div
              style={{ opacity: listBodyOpacityMv, y: listBodyYMv }}
              className="flex-1 min-h-0 flex flex-col overflow-hidden transform-gpu"
            >
              <div
                ref={normalListScrollRef}
                onScroll={(e) => onListScroll(e.currentTarget.scrollTop)}
                style={
                  isShowingCandidateView && effectiveCandidates.length === 0
                    ? undefined
                    : { scrollbarGutter: "stable" }
                }
                className={`flex-1 min-h-0 overflow-y-auto overflow-x-hidden flex flex-col custom-scrollbar relative ${
                  isShowingCandidateView && effectiveCandidates.length === 0
                    ? "px-3 py-0"
                    : "px-3 pb-1.5 pt-1"
                }`}
              >
                <motion.div
                  key={bodyViewKey}
                  initial={
                    !isMountedRef.current ||
                    transitionState.instant ||
                    (transitionState.x === 0 && transitionState.y === 0)
                      ? false
                      : {
                          opacity: 0,
                          x: transitionState.x,
                          y: transitionState.y,
                        }
                  }
                  animate={{
                    opacity: 1,
                    x: 0,
                    y: 0,
                  }}
                  transition={
                    transitionState.instant
                      ? { duration: 0 }
                      : {
                          duration: 0.15,
                          ease: [0.22, 1, 0.36, 1],
                        }
                  }
                  className="w-full flex-1 flex flex-col transform-gpu"
                >
                  {isShowingCandidateView ? (
                    <div className="flex-1 flex flex-col">
                      <BatchAddCandidateRows
                        filteredCandidates={effectiveCandidates}
                        unaddedTracksCount={unaddedTracksCount}
                        isLibraryEmpty={tracksCount === 0}
                        selectedIds={batchSelectedIds}
                        onToggleSelect={onToggleBatchSelect}
                        renderCoverThumb={renderCandidateCoverThumb}
                        scrollContainerRef={normalListScrollRef}
                        resetKey={bodyViewKey}
                        emptyTargetLabel={
                          isQueueView
                            ? t("library.categories.queue")
                            : isFavoritesView
                            ? t("library.categories.favorites")
                            : t("library.categories.thisPlaylist")
                        }
                      />
                    </div>
                  ) : (
                    <div
                      style={{ height: `${virtualTotalHeight}px` }}
                      className="relative w-full text-xs text-left select-none"
                    >
                      {filteredTracks.slice(virtualStartIndex, virtualEndIndex).map((track, offset) => {
                        const idx = virtualStartIndex + offset;
                        const isCurrent = currentTrackId === track.id;
                        const isContextActive = contextMenuTrackId === track.id;
                        const isBatchSelected = isBatchSelectMode && batchSelectedTrackIds.has(track.id);

                        return (
                          <LibraryTrackRow
                            key={`${activeCategory}-${track.id}`}
                            track={track}
                            index={idx}
                            topPx={idx * 48}
                            isCurrent={isCurrent}
                            isPlaying={isCurrent && isPlaying}
                            currentCoverUrl={isCurrent ? currentCoverUrl : null}
                            isContextActive={isContextActive}
                            isBatchSelectMode={isBatchSelectMode}
                            isBatchSelected={isBatchSelected}
                            onRowClick={onRowClick}
                            onRowDoubleClick={onRowDoubleClick}
                            onRowContextMenu={onRowContextMenu}
                            onSingleClickPlay={onSingleClickPlay}
                            onToggleCurrentTrack={onToggleCurrentTrack}
                            onToggleFavorite={onToggleFavorite}
                          />
                        );
                      })}
                    </div>
                  )}
                </motion.div>
              </div>
            </motion.div>
          </>
        )}
      </div>

      <AnimatePresence initial={false}>
        {isShowingCandidateView &&
          pickerHasDrawer &&
          (hasCurrentPlaylist || isQueueView || isFavoritesView) && (
            <BatchAddFilterDrawer
              key="batch-add-filter-drawer"
              selectablePlaylists={selectablePlaylists}
              playlistTracksMap={playlistTracksMap}
              fetchPlaylistTracks={fetchPlaylistTracks}
              unaddedTracksCount={unaddedTracksCount}
              unaddedFavoritesCount={unaddedFavoritesCount}
              hideFavoritesFilter={isFavoritesView}
              search={pickerSearch}
              onSearchChange={onPickerSearchChange}
              filterType={visualPickerFilterType}
              onFilterTypeChange={onPickerFilterChange}
              selectedCount={batchSelectedIds.size}
              onConfirmAdd={onConfirmBatchAdd}
              onClose={onCloseBatchPicker}
              enterDelay={0}
              enterDuration={COLLECTION_ENTER_SEC}
              exitDuration={COLLECTION_ENTER_SEC}
              widthMv={pickerDrawerWidthMv}
            />
          )}
      </AnimatePresence>
    </div>
  );
};
