import React, { useState, useEffect, useLayoutEffect, useRef, useCallback } from "react";
import { useMotionValue } from "framer-motion";
import { useLibraryStore } from "../../stores/useLibraryStore";
import { usePlayerStore } from "../../stores/usePlayerStore";
import { toast } from "../../stores/useToastStore";
import { LibraryVisualSortField } from "../../types/settings";
import { UnifiedStageModal } from "./UnifiedStageModal";
import { LibraryHeaderControls } from "./LibraryHeaderControls";
import { getBaseOrderLabel, isSortableCategory } from "../../utils/trackSort";
import { useTranslation } from "../../i18n";
import { QuartzContextMenu } from "../common/QuartzContextMenu";
import { TrackCoverThumb } from "./library/TrackCoverThumb";
import { LibrarySidebar } from "./library/LibrarySidebar";
import { LibraryCollectionHeader } from "./library/LibraryCollectionHeader";
import { LibrarySplitViewport } from "./library/LibrarySplitViewport";
import { useLibraryContextMenus } from "./library/useLibraryContextMenus";
import { useLibraryViewTransitions } from "./library/useLibraryViewTransitions";
import { useLibraryBatchSelection } from "./library/useLibraryBatchSelection";
import { useLibraryRowActions } from "./library/useLibraryRowActions";
import {
  clearSessionLibraryScroll,
  useLibraryCategoryContext,
  useLibraryDerivedList,
} from "./library/useLibraryDerivedView";

interface LibraryPanelProps {
  isOpen?: boolean;
  headless?: boolean;
  onClose: (collapseTarget?: "dock" | "cover") => void;
  openedFromTooltip?: boolean;
  getCollapseTarget?: () => "dock" | "cover";
  shouldRestoreHoverOnDockExit?: () => boolean;
  onRestoreTooltipInstant?: (id: "eq" | "library" | "settings", text: string) => void;
}

const getLatestLibraryState = () => useLibraryStore.getState();

/** 音乐库与歌单管理面板主协调层（组合侧栏、集合顶栏、分屏视口、批量选择与右键菜单子模块）。 */
export const LibraryPanel: React.FC<LibraryPanelProps> = ({
  headless = false,
  onClose,
  openedFromTooltip,
  getCollapseTarget,
  shouldRestoreHoverOnDockExit,
  onRestoreTooltipInstant,
}) => {
  const tracks = useLibraryStore((s) => s.tracks);
  const recentTracks = useLibraryStore((s) => s.recentTracks);
  const playbackQueue = useLibraryStore((s) => s.playbackQueue);
  const playMode = useLibraryStore((s) => s.playMode);
  const playlists = useLibraryStore((s) => s.playlists);
  const playlistTracksMap = useLibraryStore((s) => s.playlistTracksMap);
  const activeCategory = useLibraryStore((s) => s.activeCategory);
  const searchQuery = useLibraryStore((s) => s.searchQuery);
  const librarySort = useLibraryStore((s) => s.librarySort);
  const isLoading = useLibraryStore((s) => s.isLoading);
  const currentTrack = useLibraryStore((s) => s.currentTrack);
  const currentCoverUrl = useLibraryStore((s) => s.currentCoverUrl);
  const fetchTracks = useLibraryStore((s) => s.fetchTracks);
  const fetchRecentTracks = useLibraryStore((s) => s.fetchRecentTracks);
  const removeRecentTracks = useLibraryStore((s) => s.removeRecentTracks);
  const clearRecentTracks = useLibraryStore((s) => s.clearRecentTracks);
  const fetchPlaylists = useLibraryStore((s) => s.fetchPlaylists);
  const fetchPlaylistTracks = useLibraryStore((s) => s.fetchPlaylistTracks);
  const toggleFavorite = useLibraryStore((s) => s.toggleFavorite);
  const batchSetFavorites = useLibraryStore((s) => s.batchSetFavorites);
  const scanFolder = useLibraryStore((s) => s.scanFolder);
  const createPlaylist = useLibraryStore((s) => s.createPlaylist);
  const deletePlaylist = useLibraryStore((s) => s.deletePlaylist);
  const renamePlaylist = useLibraryStore((s) => s.renamePlaylist);
  const addTracksToPlaylist = useLibraryStore((s) => s.addTracksToPlaylist);
  const removeTrackFromPlaylist = useLibraryStore((s) => s.removeTrackFromPlaylist);
  const removeTracksFromPlaylist = useLibraryStore((s) => s.removeTracksFromPlaylist);
  const clearPlaylist = useLibraryStore((s) => s.clearPlaylist);
  const playPlaylist = useLibraryStore((s) => s.playPlaylist);
  const playTrack = useLibraryStore((s) => s.playTrack);
  const insertNextInQueue = useLibraryStore((s) => s.insertNextInQueue);
  const appendTracksToQueue = useLibraryStore((s) => s.appendTracksToQueue);
  const removeTracksFromQueue = useLibraryStore((s) => s.removeTracksFromQueue);
  const clearQueue = useLibraryStore((s) => s.clearQueue);
  const setPlayMode = useLibraryStore((s) => s.setPlayMode);
  const toggleBaseOrderForCategory = useLibraryStore((s) => s.toggleBaseOrderForCategory);
  const cycleVisualSortForCategory = useLibraryStore((s) => s.cycleVisualSortForCategory);
  const setActiveCategory = useLibraryStore((s) => s.setActiveCategory);

  const { t, locale } = useTranslation();
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const togglePlay = usePlayerStore((s) => s.togglePlay);

  const isMountedRef = useRef(false);
  useEffect(() => {
    isMountedRef.current = true;
  }, []);

  const normalListScrollRef = useRef<HTMLDivElement>(null);
  const pickerDrawerWidthMv = useMotionValue(0);
  const [collapseTarget, setCollapseTarget] = useState<"dock" | "cover">("dock");

  const catCtx = useLibraryCategoryContext({
    activeCategory,
    tracks,
    playlists,
    playbackQueue,
    playlistTracksMap,
    librarySort,
    fetchTracks,
    fetchPlaylists,
    fetchRecentTracks,
    fetchPlaylistTracks,
    getLatestStoreState: getLatestLibraryState,
  });

  const viewTransition = useLibraryViewTransitions({
    tracks,
    playlists,
    playbackQueue,
    playMode,
    recentTracks,
    playlistTracksMap,
    activeCategory,
    searchQuery,
    currentSortState: catCtx.currentSortState,
    isQueueView: catCtx.isQueueView,
    isFavoritesView: catCtx.isFavoritesView,
    currentPlaylist: catCtx.currentPlaylist,
    existingTrackIds: catCtx.existingTrackIds,
    unaddedTracks: catCtx.unaddedTracks,
    unaddedFavorites: catCtx.unaddedFavorites,
    normalListScrollRef,
    clearSessionScroll: clearSessionLibraryScroll,
    setActiveCategory,
    createPlaylist,
    appendTracksToQueue,
    batchSetFavorites,
    addTracksToPlaylist,
  });

  const derived = useLibraryDerivedList({
    activeCategory,
    visualCategory: viewTransition.visualCategory,
    tracks,
    favoriteTracks: catCtx.favoriteTracks,
    recentTracks,
    playbackQueue,
    playlists,
    playlistTracksMap,
    displayPlaylistTracks: catCtx.displayPlaylistTracks,
    searchQuery,
    librarySort,
    isLoading,
    locale,
    isQueueView: catCtx.isQueueView,
    isRecentView: catCtx.isRecentView,
    isCustomPlaylist: catCtx.isCustomPlaylist,
    isFavoritesView: catCtx.isFavoritesView,
    currentPlaylistId: catCtx.currentPlaylistId,
    currentSortState: catCtx.currentSortState,
    frozenSortState: viewTransition.frozenSortState,
    frozenQueueTracks: viewTransition.frozenQueueTracks,
    isShowingCandidateView: viewTransition.renderedCandidateView,
    effectiveCandidates: viewTransition.effectiveCandidates,
    unaddedTracksCount: catCtx.unaddedTracks.length,
    pickerSearch: viewTransition.pickerSearch,
    pickerFilterType: viewTransition.pickerFilterType,
    normalListScrollRef,
    collectionPhaseRef: viewTransition.collectionPhaseRef,
  });

  useLayoutEffect(() => {
    if (derived.showDockedTableHeader && viewTransition.collectionPhaseRef.current === "idle") {
      viewTransition.tableHeaderOpacityMv.set(1);
    }
  }, [
    derived.showDockedTableHeader,
    viewTransition.collectionPhaseRef,
    viewTransition.tableHeaderOpacityMv,
  ]);

  const batchSel = useLibraryBatchSelection({
    activeCategory,
    isBatchPickerOpen: viewTransition.isBatchPickerOpen,
    filteredTracks: derived.filteredTracks,
    closeBatchPicker: viewTransition.closeBatchPicker,
  });

  const renameSettersRef = useRef<{
    setEditingPlaylistId: (id: number | null) => void;
    setEditingPlaylistName: (name: string) => void;
  }>({
    setEditingPlaylistId: () => {},
    setEditingPlaylistName: () => {},
  });

  const setEditingPlaylistIdProxy = useCallback((id: number | null) => {
    renameSettersRef.current.setEditingPlaylistId(id);
  }, []);

  const setEditingPlaylistNameProxy = useCallback((name: string) => {
    renameSettersRef.current.setEditingPlaylistName(name);
  }, []);

  const menus = useLibraryContextMenus({
    tracks,
    playlists,
    playbackQueue,
    recentTracks,
    filteredTracks: derived.filteredTracks,
    isQueueView: catCtx.isQueueView,
    isRecentView: catCtx.isRecentView,
    isCustomPlaylist: catCtx.isCustomPlaylist,
    currentPlaylistId: catCtx.currentPlaylistId,
    isBatchSelectMode: batchSel.isBatchSelectMode,
    batchSelectedTrackIds: batchSel.batchSelectedTrackIds,
    setEditingPlaylistId: setEditingPlaylistIdProxy,
    setEditingPlaylistName: setEditingPlaylistNameProxy,
    handleEnterBatchMode: batchSel.handleEnterBatchMode,
    handleEnsureTrackBatchSelected: batchSel.handleEnsureTrackBatchSelected,
    handleExitBatchMode: batchSel.handleExitBatchMode,
    handleSelectCategory: viewTransition.handleSelectCategory,
    playPlaylist,
    playTrack,
    createPlaylist,
    deletePlaylist,
    clearPlaylist,
    addTracksToPlaylist,
    removeTrackFromPlaylist,
    removeTracksFromPlaylist,
    insertNextInQueue,
    appendTracksToQueue,
    removeTracksFromQueue,
    clearQueue,
    removeRecentTracks,
    clearRecentTracks,
  });

  const rowActions = useLibraryRowActions({
    activeCategory,
    isQueueView: catCtx.isQueueView,
    isRecentView: catCtx.isRecentView,
    isCustomPlaylist: catCtx.isCustomPlaylist,
    currentPlaylist: catCtx.currentPlaylist,
    sortedSourceTracks: derived.sortedSourceTracks,
    currentTrack,
    isBatchSelectMode: batchSel.isBatchSelectMode,
    suppressNextDblClickUntilRef: menus.suppressNextDblClickUntilRef,
    scanFolder,
    renamePlaylist,
    playTrack,
    togglePlay,
    handleToggleTrackSelection: batchSel.handleToggleTrackSelection,
    handleContextMenuTrack: menus.handleContextMenuTrack,
    setCollapseTarget,
    onClose,
  });

  renameSettersRef.current = {
    setEditingPlaylistId: rowActions.setEditingPlaylistId,
    setEditingPlaylistName: rowActions.setEditingPlaylistName,
  };

  const renderCandidateCoverThumb = useCallback(
    (id: number) => (
      <TrackCoverThumb
        trackId={id}
        isCurrent={id === currentTrack?.id}
        currentCoverUrl={currentCoverUrl}
      />
    ),
    [currentTrack?.id, currentCoverUrl]
  );

  const handleVisualSort = useCallback(
    (field: LibraryVisualSortField) => {
      viewTransition.runSortTransition(() => {
        cycleVisualSortForCategory(activeCategory, field);
      }, derived.filteredTracks.length);
    },
    [
      viewTransition.runSortTransition,
      cycleVisualSortForCategory,
      activeCategory,
      derived.filteredTracks.length,
    ]
  );

  const handleToggleBaseOrder = useCallback(() => {
    if (viewTransition.renderedCandidateView || !isSortableCategory(activeCategory)) return;
    viewTransition.runSortTransition(() => {
      const nextOrder = toggleBaseOrderForCategory(activeCategory);
      if (nextOrder) {
        toast.info(
          t("library.toast.defaultSortChanged", {
            order: getBaseOrderLabel(nextOrder, locale),
          })
        );
      }
    }, derived.filteredTracks.length);
  }, [
    viewTransition.renderedCandidateView,
    activeCategory,
    viewTransition.runSortTransition,
    toggleBaseOrderForCategory,
    t,
    locale,
    derived.filteredTracks.length,
  ]);

  const panelBody = (
    <div className="flex-1 min-h-0 flex overflow-hidden relative">
      {/* 绑定 visualCategory 使侧栏激活滑块与点击同步响应，不等待列表切页完成 */}
      <LibrarySidebar
        totalTrackCount={tracks.length}
        favoriteCount={catCtx.favoriteCount}
        queueCount={playbackQueue.length}
        recentCount={recentTracks.length}
        playlists={playlists}
        activeCategory={viewTransition.visualCategory}
        setActiveCategory={viewTransition.handleSelectCategory}
        onCreatePlaylist={viewTransition.handleCreatePlaylistDirect}
        onContextMenuPlaylist={menus.handleContextMenuPlaylist}
        onContextMenuQueue={menus.handleContextMenuQueue}
        onContextMenuRecent={menus.handleContextMenuRecent}
        contextMenuTargetKey={menus.contextMenuSidebarKey}
        editingPlaylistId={rowActions.editingPlaylistId}
        editingPlaylistName={rowActions.editingPlaylistName}
        setEditingPlaylistName={rowActions.setEditingPlaylistName}
        onSaveRename={rowActions.handleSaveRename}
        onCancelRename={rowActions.handleCancelRename}
      />

      <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-white/55 dark:bg-[#0D1320]/55 relative">
        <LibraryCollectionHeader
          headerViewMeta={derived.headerViewMeta}
          visualHeaderMeta={derived.visualHeaderMeta}
          activeCategory={activeCategory}
          visualCategory={viewTransition.visualCategory}
          tracks={tracks}
          favoriteTracks={catCtx.favoriteTracks}
          playbackQueue={playbackQueue}
          recentTracks={recentTracks}
          sortedSourceTracks={derived.sortedSourceTracks}
          currentTrackId={currentTrack?.id ?? null}
          currentCoverUrl={currentCoverUrl}
          isBatchPickerOpen={viewTransition.isBatchPickerOpen}
          isAddingFolder={rowActions.isAddingFolder}
          onPlayTrack={playTrack}
          onPlayPlaylist={playPlaylist}
          onClearQueue={clearQueue}
          onSetPlayMode={setPlayMode}
          onClearRecentTracks={clearRecentTracks}
          onAddFolderToLibrary={rowActions.handleAddFolderToLibrary}
          onOpenBatchPicker={viewTransition.handleOpenBatchPicker}
          onCloseBatchPicker={viewTransition.closeBatchPicker}
        />

        <LibrarySplitViewport
          activeCategory={activeCategory}
          searchQuery={searchQuery}
          tracksCount={tracks.length}
          filteredTracks={derived.filteredTracks}
          currentTrackId={currentTrack?.id ?? null}
          currentCoverUrl={currentCoverUrl}
          isPlaying={isPlaying}
          contextMenuTrackId={menus.contextMenuTrackId}
          isMountedRef={isMountedRef}
          transitionState={viewTransition.transitionState}
          listBodyOpacityMv={viewTransition.listBodyOpacityMv}
          listBodyYMv={viewTransition.listBodyYMv}
          tableHeaderOpacityMv={viewTransition.tableHeaderOpacityMv}
          pickerDrawerWidthMv={pickerDrawerWidthMv}
          normalListScrollRef={normalListScrollRef}
          bodyViewKey={derived.bodyViewKey}
          showFullEmptyOverlay={derived.showFullEmptyOverlay}
          emptyOverlayKey={derived.emptyOverlayKey}
          normalEmptyKind={derived.normalEmptyKind}
          showDockedTableHeader={derived.showDockedTableHeader}
          isShowingCandidateView={viewTransition.renderedCandidateView}
          isBatchSelectMode={batchSel.isBatchSelectMode}
          batchSelectedTrackIds={batchSel.batchSelectedTrackIds}
          currentSortState={catCtx.currentSortState}
          isAllSelectableChecked={viewTransition.isAllSelectableChecked}
          isAllBatchChecked={batchSel.isAllBatchChecked}
          isBatchIndeterminate={batchSel.isBatchIndeterminate}
          effectiveCandidates={viewTransition.effectiveCandidates}
          unaddedTracksCount={catCtx.unaddedTracks.length}
          unaddedFavoritesCount={catCtx.unaddedFavorites.length}
          batchSelectedIds={viewTransition.batchSelectedIds}
          pickerHasDrawer={viewTransition.pickerHasDrawer}
          isQueueView={catCtx.isQueueView}
          isFavoritesView={catCtx.isFavoritesView}
          hasCurrentPlaylist={Boolean(catCtx.currentPlaylist)}
          selectablePlaylists={catCtx.selectablePlaylists}
          playlistTracksMap={playlistTracksMap}
          fetchPlaylistTracks={fetchPlaylistTracks}
          pickerSearch={viewTransition.pickerSearch}
          visualPickerFilterType={viewTransition.visualPickerFilterType}
          virtualStartIndex={derived.virtualStartIndex}
          virtualEndIndex={derived.virtualEndIndex}
          virtualTotalHeight={derived.virtualTotalHeight}
          onListScroll={derived.handleListScroll}
          onToggleSelectAll={viewTransition.handleToggleSelectAll}
          onToggleAllBatchTracks={batchSel.handleToggleAllBatchTracks}
          onVisualSort={handleVisualSort}
          onToggleBaseOrder={handleToggleBaseOrder}
          onToggleBatchSelect={viewTransition.handleToggleBatchSelect}
          renderCandidateCoverThumb={renderCandidateCoverThumb}
          onRowClick={rowActions.handleRowClick}
          onRowDoubleClick={rowActions.handleRowDoubleClick}
          onRowContextMenu={rowActions.handleRowContextMenu}
          onSingleClickPlay={rowActions.handleSingleClickPlayMemo}
          onToggleCurrentTrack={rowActions.handleToggleCurrentTrack}
          onToggleFavorite={toggleFavorite}
          onPickerSearchChange={viewTransition.setPickerSearch}
          onPickerFilterChange={viewTransition.handleChangePickerFilter}
          onConfirmBatchAdd={viewTransition.handleConfirmBatchAdd}
          onCloseBatchPicker={viewTransition.closeBatchPicker}
        />
      </div>
    </div>
  );

  return (
    <>
      {headless ? (
        panelBody
      ) : (
        <UnifiedStageModal
          id="library"
          title={t("library.title")}
          icon={
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="9.5" />
              <circle cx="12" cy="12" r="2.6" />
              <path d="M12 6a6 6 0 0 1 6 6" />
            </svg>
          }
          headerRightExtra={<LibraryHeaderControls />}
          onClose={onClose}
          maxWidthClass="max-w-3xl"
          maxHeightPx={508}
          collapseTarget={collapseTarget}
          openedFromTooltip={openedFromTooltip}
          getCollapseTarget={getCollapseTarget}
          shouldRestoreHoverOnDockExit={shouldRestoreHoverOnDockExit}
          onRestoreTooltipInstant={onRestoreTooltipInstant}
        >
          {panelBody}
        </UnifiedStageModal>
      )}

      {menus.contextMenuState && (
        <QuartzContextMenu
          open={menus.contextMenuState.open}
          menuKey={menus.contextMenuState.menuKey}
          x={menus.contextMenuState.x}
          y={menus.contextMenuState.y}
          items={menus.contextMenuState.items}
          onDismiss={menus.handleDismissContextMenu}
          onReleaseHighlight={menus.handleReleaseContextHighlight}
          onExitComplete={menus.handleContextMenuExitComplete}
        />
      )}
    </>
  );
};
