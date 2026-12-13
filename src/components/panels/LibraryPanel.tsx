import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from "react";
import { motion, AnimatePresence, useMotionValue } from "framer-motion";
import { invoke } from "@tauri-apps/api/core";
import { useLibraryStore } from "../../stores/useLibraryStore";
import { usePlayerStore } from "../../stores/usePlayerStore";
import { toast } from "../../stores/useToastStore";
import { Track } from "../../types/library";
import { LibraryVisualSortField } from "../../types/settings";
import { UnifiedStageModal } from "./UnifiedStageModal";
import { LibraryHeaderControls } from "./LibraryHeaderControls";
import {
  getBaseOrderLabel,
  getViewSortState,
  isSortableCategory,
  matchesTrackSearch,
  sortTracksForView,
} from "../../utils/trackSort";
import { BUILTIN_QUEUE_CONTEXT, useTranslation } from "../../i18n";
import { useFixedRowVirtualizer } from "../../utils/useFixedRowVirtualizer";
import { QuartzContextMenu } from "../common/QuartzContextMenu";
import {
  BatchAddCandidateRows,
  BatchAddFilterDrawer,
} from "./BatchAddTracksPopover";
import {
  COLLECTION_ENTER_SEC,
  EMPTY_TRACKS,
  NormalEmptyKind,
  emptyOverlayExitVariants,
  isCollectionCategory,
  resolveCollectionHeaderMeta,
} from "./library/utils";
import { TrackCoverThumb } from "./library/TrackCoverThumb";
import { LibrarySidebar } from "./library/LibrarySidebar";
import { LibraryTrackRow } from "./library/LibraryTrackRow";
import { LibraryTableHeader } from "./library/LibraryTableHeader";
import { LibraryEmptyState } from "./library/LibraryEmptyState";
import { LibraryCollectionHeader } from "./library/LibraryCollectionHeader";
import { useLibraryContextMenus } from "./library/useLibraryContextMenus";
import { useLibraryViewTransitions } from "./library/useLibraryViewTransitions";

// 仅在软件运行期内存保留关闭面板前的最后列表滚动位置；面板内切分类或软件彻底重启后重置回顶部
let sessionLastLibraryView: { key: string; scrollTop: number } | null = null;

interface LibraryPanelProps {
  isOpen?: boolean;
  headless?: boolean;
  onClose: (collapseTarget?: "dock" | "cover") => void;
  openedFromTooltip?: boolean;
  getCollapseTarget?: () => "dock" | "cover";
  shouldRestoreHoverOnDockExit?: () => boolean;
  onRestoreTooltipInstant?: (id: "eq" | "library" | "settings", text: string) => void;
}

/** 音乐库与歌单管理面板（含全部歌曲、收藏、自建歌单、批量挑选添加及批量多选操作）。 */
export const LibraryPanel: React.FC<LibraryPanelProps> = ({
  headless = false,
  onClose,
  openedFromTooltip,
  getCollapseTarget,
  shouldRestoreHoverOnDockExit,
  onRestoreTooltipInstant,
}) => {
  // 细粒度订阅 Store 字段，避免 currentLyrics / switchSeq 等无关更新引发整面板重渲染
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

  const favoriteTracks = useMemo(
    () => tracks.filter((t) => t.is_favorite),
    [tracks]
  );
  const favoriteCount = favoriteTracks.length;

  const [isAddingFolder, setIsAddingFolder] = useState(false);
  const handleAddFolderToLibrary = useCallback(async () => {
    if (isAddingFolder) return;
    try {
      setIsAddingFolder(true);
      const selected = await invoke<string | null>("pick_folder");
      if (selected) {
        const toastId = toast.loading(t("library.toast.scanningFolder"));
        try {
          const count = await scanFolder(selected);
          toast.update(toastId, t("library.toast.scannedTracks", { count }), "success");
        } catch {
          toast.update(toastId, t("library.toast.scanFailed"), "error");
        }
      }
    } catch {
      toast.error(t("library.toast.pickFolderFailed"));
    } finally {
      setIsAddingFolder(false);
    }
  }, [isAddingFolder, scanFolder, t]);

  const [editingPlaylistId, setEditingPlaylistId] = useState<number | null>(null);
  const [editingPlaylistName, setEditingPlaylistName] = useState("");

  // 区分面板首次挂载与面板内局部状态切换：首次挂载由外层 UnifiedStageModal 统一驱动方向转场，内部禁止叠播位移/淡入动画
  const isMountedRef = useRef(false);
  useEffect(() => {
    isMountedRef.current = true;
  }, []);

  const isFavoritesView = activeCategory === "favorites";
  const isQueueView = activeCategory === "queue";
  const isRecentView = activeCategory === "recent";
  const isCustomPlaylist = activeCategory.startsWith("playlist-");
  const currentPlaylistId = isCustomPlaylist
    ? parseInt(activeCategory.replace("playlist-", ""), 10)
    : null;
  const currentPlaylist = isCustomPlaylist
    ? playlists.find((p) => p.id === currentPlaylistId) || null
    : null;

  // 歌单曲目同步读取：不回退至上一歌单缓存，空歌单直接返回稳定常量 EMPTY_TRACKS
  const displayPlaylistTracks = useMemo(() => {
    if (!currentPlaylistId || currentPlaylist?.track_count === 0) return EMPTY_TRACKS;
    return playlistTracksMap[currentPlaylistId] ?? EMPTY_TRACKS;
  }, [currentPlaylistId, currentPlaylist?.track_count, playlistTracksMap]);

  const currentSortState = useMemo(
    () => getViewSortState(librarySort, activeCategory),
    [librarySort, activeCategory]
  );

  const existingTrackIds = useMemo(
    () =>
      isQueueView
        ? new Set(playbackQueue.map((t) => t.id))
        : isFavoritesView
        ? new Set(favoriteTracks.map((t) => t.id))
        : new Set(displayPlaylistTracks.map((t) => t.id)),
    [isQueueView, isFavoritesView, playbackQueue, favoriteTracks, displayPlaylistTracks]
  );

  const selectablePlaylists = useMemo(
    () =>
      isCustomPlaylist
        ? playlists.filter((p) => p.id !== currentPlaylistId)
        : playlists,
    [isCustomPlaylist, playlists, currentPlaylistId]
  );

  const unaddedTracks = useMemo(
    () => tracks.filter((track) => !existingTrackIds.has(track.id)),
    [tracks, existingTrackIds]
  );

  const unaddedFavorites = useMemo(
    () => unaddedTracks.filter((track) => track.is_favorite),
    [unaddedTracks]
  );

  const normalListScrollRef = useRef<HTMLDivElement>(null);
  const pickerDrawerWidthMv = useMotionValue(0);
  const clearSessionScroll = useCallback(() => {
    sessionLastLibraryView = null;
  }, []);

  const {
    visualCategory,
    transitionState,
    listBodyOpacityMv,
    listBodyYMv,
    tableHeaderOpacityMv,
    collectionPhaseRef,
    frozenSortState,
    frozenQueueTracks,
    isBatchPickerOpen,
    renderedCandidateView,
    pickerHasDrawer,
    batchSelectedIds,
    pickerSearch,
    setPickerSearch,
    pickerFilterType,
    visualPickerFilterType,
    effectiveCandidates,
    isAllSelectableChecked,
    handleToggleBatchSelect,
    handleToggleSelectAll,
    handleOpenBatchPicker,
    closeBatchPicker,
    handleSelectCategory,
    handleChangePickerFilter,
    handleConfirmBatchAdd,
    handleCreatePlaylistDirect,
    runSortTransition,
  } = useLibraryViewTransitions({
    tracks,
    playlists,
    playbackQueue,
    playMode,
    recentTracks,
    playlistTracksMap,
    activeCategory,
    searchQuery,
    currentSortState,
    isQueueView,
    isFavoritesView,
    currentPlaylist,
    existingTrackIds,
    unaddedTracks,
    unaddedFavorites,
    normalListScrollRef,
    clearSessionScroll,
    setActiveCategory,
    createPlaylist,
    appendTracksToQueue,
    batchSetFavorites,
    addTracksToPlaylist,
  });

  // 面板退场目标：常规关闭收缩至底栏按钮，双击切歌收缩至左侧封面画框
  const [collapseTarget, setCollapseTarget] = useState<"dock" | "cover">("dock");

  useEffect(() => {
    const state = useLibraryStore.getState();
    if (state.tracks.length === 0) {
      fetchTracks();
    }
    if (state.playlists.length === 0) {
      fetchPlaylists();
    }
    fetchRecentTracks();
  }, [fetchTracks, fetchPlaylists, fetchRecentTracks]);

  // 预热所有非空自建歌单的曲目缓存，确保跨歌单切换时首帧同步直出
  useEffect(() => {
    playlists.forEach((pl) => {
      if (pl.track_count > 0 && playlistTracksMap[pl.id] === undefined) {
        fetchPlaylistTracks(pl.id);
      }
    });
  }, [playlists, playlistTracksMap, fetchPlaylistTracks]);

  useEffect(() => {
    if (
      currentPlaylistId !== null &&
      !isNaN(currentPlaylistId) &&
      useLibraryStore.getState().playlistTracksMap[currentPlaylistId] === undefined
    ) {
      fetchPlaylistTracks(currentPlaylistId);
    }
  }, [currentPlaylistId, fetchPlaylistTracks]);

  const effectiveQueueTracks = frozenQueueTracks ?? playbackQueue;

  const sourceTracks = useMemo(() => {
    if (isQueueView) {
      return effectiveQueueTracks;
    }
    if (isRecentView) {
      return recentTracks;
    }
    if (isCustomPlaylist) {
      return displayPlaylistTracks;
    }
    if (isFavoritesView) {
      return favoriteTracks;
    }
    return tracks;
  }, [
    isQueueView,
    isRecentView,
    isCustomPlaylist,
    isFavoritesView,
    effectiveQueueTracks,
    recentTracks,
    displayPlaylistTracks,
    favoriteTracks,
    tracks,
  ]);

  // 排序退场淡出的 80ms 内保持旧排序快照渲染，待淡出归零后再切至新排序上浮入场
  const effectiveSortState = frozenSortState ?? currentSortState;

  const sortedSourceTracks = useMemo(() => {
    if (!effectiveSortState) {
      return sourceTracks;
    }
    return sortTracksForView(sourceTracks, effectiveSortState, activeCategory);
  }, [sourceTracks, effectiveSortState, activeCategory, locale]);

  const filteredTracks = useMemo(() => {
    if (!searchQuery.trim()) {
      return sortedSourceTracks;
    }
    const q = searchQuery.toLowerCase();
    return sortedSourceTracks.filter((track) => matchesTrackSearch(track, q));
  }, [sortedSourceTracks, searchQuery]);

  const headerViewMeta = useMemo(
    () =>
      resolveCollectionHeaderMeta(
        activeCategory,
        tracks,
        playlists,
        playbackQueue,
        recentTracks,
        playlistTracksMap,
        searchQuery,
        locale,
        librarySort
      ),
    [
      activeCategory,
      tracks,
      playlists,
      playbackQueue,
      recentTracks,
      playlistTracksMap,
      searchQuery,
      locale,
      librarySort,
    ]
  );

  const visualHeaderMeta = useMemo(
    () =>
      visualCategory === activeCategory
        ? headerViewMeta
        : resolveCollectionHeaderMeta(
            visualCategory,
            tracks,
            playlists,
            playbackQueue,
            recentTracks,
            playlistTracksMap,
            searchQuery,
            locale,
            librarySort
          ),
    [
      visualCategory,
      activeCategory,
      headerViewMeta,
      tracks,
      playlists,
      playbackQueue,
      recentTracks,
      playlistTracksMap,
      searchQuery,
      locale,
      librarySort,
    ]
  );

  const [isBatchSelectMode, setIsBatchSelectMode] = useState(false);
  const [batchSelectedTrackIds, setBatchSelectedTrackIds] = useState<Set<number>>(new Set());
  // 记录最近一次单击确立的锚点、意图（勾选/取消）及基准选区，使连续 Shift 可自由拉伸、回缩或批量取消
  const batchAnchorRef = useRef<{
    trackId: number;
    mode: "add" | "remove";
    baseSelection: Set<number>;
  } | null>(null);

  const handleExitBatchMode = useCallback(() => {
    setIsBatchSelectMode(false);
    setBatchSelectedTrackIds(new Set());
    batchAnchorRef.current = null;
  }, []);

  const handleEnterBatchMode = useCallback((trackId: number) => {
    const initialSet = new Set([trackId]);
    setIsBatchSelectMode(true);
    setBatchSelectedTrackIds(initialSet);
    batchAnchorRef.current = {
      trackId,
      mode: "add",
      baseSelection: new Set(initialSet),
    };
  }, []);

  const handleEnsureTrackBatchSelected = useCallback(
    (trackId: number) => {
      const next = new Set(batchSelectedTrackIds);
      if (!next.has(trackId)) {
        next.add(trackId);
        setBatchSelectedTrackIds(next);
        batchAnchorRef.current = {
          trackId,
          mode: "add",
          baseSelection: new Set(next),
        };
      }
      return Array.from(next);
    },
    [batchSelectedTrackIds]
  );

  useEffect(() => {
    if (isBatchSelectMode) {
      handleExitBatchMode();
    }
  }, [activeCategory, isBatchPickerOpen, handleExitBatchMode]);

  const handleToggleTrackSelection = (trackId: number, shiftKey = false) => {
    const anchor = batchAnchorRef.current;
    if (shiftKey && anchor !== null) {
      const anchorIndex = filteredTracks.findIndex((t) => t.id === anchor.trackId);
      const currIndex = filteredTracks.findIndex((t) => t.id === trackId);
      if (anchorIndex !== -1 && currIndex !== -1) {
        const next = new Set(anchor.baseSelection);
        const start = Math.min(anchorIndex, currIndex);
        const end = Math.max(anchorIndex, currIndex);
        for (let i = start; i <= end; i++) {
          if (anchor.mode === "add") {
            next.add(filteredTracks[i].id);
          } else {
            next.delete(filteredTracks[i].id);
          }
        }
        setBatchSelectedTrackIds(next);
        if (!isBatchSelectMode) {
          setIsBatchSelectMode(true);
        }
        return;
      }
    }

    const next = new Set(batchSelectedTrackIds);
    const mode: "add" | "remove" = next.has(trackId) ? "remove" : "add";
    if (mode === "remove") {
      next.delete(trackId);
    } else {
      next.add(trackId);
    }
    setBatchSelectedTrackIds(next);
    batchAnchorRef.current = {
      trackId,
      mode,
      baseSelection: new Set(next),
    };
    if (!isBatchSelectMode) {
      setIsBatchSelectMode(true);
    }
  };

  const isAllBatchChecked =
    filteredTracks.length > 0 &&
    filteredTracks.every((t) => batchSelectedTrackIds.has(t.id));
  const isBatchIndeterminate =
    batchSelectedTrackIds.size > 0 && !isAllBatchChecked;

  const handleToggleAllBatchTracks = () => {
    if (filteredTracks.length === 0) return;
    if (isAllBatchChecked) {
      setBatchSelectedTrackIds(new Set());
    } else {
      setBatchSelectedTrackIds(new Set(filteredTracks.map((t) => t.id)));
    }
    batchAnchorRef.current = null;
    if (!isBatchSelectMode) {
      setIsBatchSelectMode(true);
    }
  };

  // 快捷键：Escape 退出批量选择或添加歌曲模式，非输入框聚焦时 Ctrl/Cmd+A 全选当前列表
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isBatchSelectMode) {
        e.stopPropagation();
        handleExitBatchMode();
      } else if (e.key === "Escape" && isBatchPickerOpen) {
        e.stopPropagation();
        closeBatchPicker();
      } else if (
        (e.ctrlKey || e.metaKey) &&
        (e.key === "a" || e.key === "A") &&
        !isBatchPickerOpen
      ) {
        const activeTag = (document.activeElement?.tagName || "").toLowerCase();
        if (activeTag === "input" || activeTag === "textarea") {
          return;
        }
        e.preventDefault();
        setIsBatchSelectMode(true);
        setBatchSelectedTrackIds(new Set(filteredTracks.map((t) => t.id)));
        batchAnchorRef.current = null;
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isBatchSelectMode, isBatchPickerOpen, filteredTracks, handleExitBatchMode, closeBatchPicker]);

  const isShowingCandidateView = renderedCandidateView;

  const normalEmptyKind: NormalEmptyKind | null =
    isLoading && tracks.length === 0 && !isQueueView && !isRecentView
      ? "loading"
      : activeCategory === "all" && tracks.length === 0
      ? "zero"
      : isQueueView && effectiveQueueTracks.length === 0
      ? "queue-empty"
      : isRecentView && recentTracks.length === 0
      ? "recent-empty"
      : filteredTracks.length === 0
      ? searchQuery.trim()
        ? "no-search"
        : activeCategory === "favorites"
        ? "favorites-empty"
        : isCustomPlaylist
        ? "playlist-empty"
        : null
      : null;

  const showFullEmptyOverlay = !isShowingCandidateView && normalEmptyKind !== null;

  // 播放列表、最近播放与空自建歌单复用同一空状态键，避免三者互切时重复播放空状态进退场动画
  const emptyOverlayKey =
    normalEmptyKind === "playlist-empty" ||
    normalEmptyKind === "queue-empty" ||
    normalEmptyKind === "recent-empty"
      ? "empty-collection"
      : normalEmptyKind === "favorites-empty"
      ? "empty-favorites"
      : normalEmptyKind === "zero"
      ? "empty-zero"
      : normalEmptyKind === "no-search"
      ? "empty-no-search"
      : normalEmptyKind === "loading"
      ? "empty-loading"
      : "empty-none";

  // 常驻共享表头仅在常规有歌列表或有可选歌曲的添加态挂载，避免列表转空时执行 height 收缩挤压
  const showDockedTableHeader = isShowingCandidateView
    ? effectiveCandidates.length > 0
    : normalEmptyKind === null && filteredTracks.length > 0;

  // 确保非切换态下表头始终保持可见，防止空歌单补歌后停留在透明态
  useLayoutEffect(() => {
    if (showDockedTableHeader && collectionPhaseRef.current === "idle") {
      tableHeaderOpacityMv.set(1);
    }
  }, [showDockedTableHeader, collectionPhaseRef, tableHeaderOpacityMv]);

  const bodyViewKey = isShowingCandidateView
    ? effectiveCandidates.length === 0 && !pickerSearch.trim()
      ? `picker-empty-${unaddedTracks.length === 0 ? "all-added" : "no-match"}`
      : `picker-${currentPlaylistId ?? "none"}-${pickerFilterType}-${
          effectiveCandidates.length === 0 ? "search-empty" : "list"
        }`
    : `normal-${activeCategory}-list`;

  const prevScrollCategoryRef = useRef<string>(activeCategory);
  useLayoutEffect(() => {
    if (prevScrollCategoryRef.current !== activeCategory) {
      prevScrollCategoryRef.current = activeCategory;
      sessionLastLibraryView = null;
    }
  }, [activeCategory]);

  const resolveLibraryScrollTop = useCallback((viewKey?: string) => {
    if (!viewKey || !viewKey.startsWith("normal-")) return 0;
    return sessionLastLibraryView?.key === viewKey ? sessionLastLibraryView.scrollTop : 0;
  }, []);

  const {
    startIndex: virtualStartIndex,
    endIndex: virtualEndIndex,
    totalHeight: virtualTotalHeight,
  } = useFixedRowVirtualizer(
    !showFullEmptyOverlay && !isShowingCandidateView
      ? filteredTracks.length
      : 0,
    normalListScrollRef,
    {
      rowHeight: 44,
      gap: 4,
      overscan: 6,
      resetKey: bodyViewKey,
      getInitialScrollTop: resolveLibraryScrollTop,
    }
  );

  const handleSaveRename = async () => {
    if (editingPlaylistId === null) return;
    const trimmed = editingPlaylistName.trim();
    if (!trimmed) {
      setEditingPlaylistId(null);
      return;
    }
    try {
      await renamePlaylist(editingPlaylistId, trimmed);
      toast.success(t("library.toast.playlistRenamed"));
    } catch {
      toast.error(t("library.toast.playlistRenameFailed"));
    } finally {
      setEditingPlaylistId(null);
    }
  };

  const handleCancelRename = useCallback(() => {
    setEditingPlaylistId(null);
  }, []);

  const {
    contextMenuState,
    contextMenuTrackId,
    contextMenuSidebarKey,
    suppressNextDblClickUntilRef,
    handleDismissContextMenu,
    handleReleaseContextHighlight,
    handleContextMenuExitComplete,
    handleContextMenuPlaylist,
    handleContextMenuQueue,
    handleContextMenuRecent,
    handleContextMenuTrack,
  } = useLibraryContextMenus({
    playlists,
    playbackQueue,
    recentTracks,
    filteredTracks,
    isQueueView,
    isRecentView,
    isCustomPlaylist,
    currentPlaylistId,
    isBatchSelectMode,
    batchSelectedTrackIds,
    setEditingPlaylistId,
    setEditingPlaylistName,
    handleEnterBatchMode,
    handleEnsureTrackBatchSelected,
    handleExitBatchMode,
    handleSelectCategory,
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

  const playFromCurrentView = useCallback(
    (track: Track) => {
      if (isQueueView) {
        playTrack(track);
        return;
      }
      const ctxName = isCustomPlaylist
        ? currentPlaylist?.name || BUILTIN_QUEUE_CONTEXT.customPlaylist
        : isRecentView
        ? BUILTIN_QUEUE_CONTEXT.recent
        : activeCategory === "favorites"
        ? BUILTIN_QUEUE_CONTEXT.favorites
        : BUILTIN_QUEUE_CONTEXT.all;
      playTrack(track, sortedSourceTracks, ctxName);
    },
    [
      isQueueView,
      isCustomPlaylist,
      isRecentView,
      activeCategory,
      currentPlaylist?.name,
      sortedSourceTracks,
      playTrack,
    ]
  );

  const handleDoubleClickTrack = useCallback(
    (track: Track) => {
      setCollapseTarget("cover");
      playFromCurrentView(track);
      onClose("cover");
    },
    [playFromCurrentView, onClose]
  );

  const handleSingleClickPlay = useCallback(
    (e: React.MouseEvent, track: Track) => {
      e.stopPropagation();
      if (currentTrack?.id === track.id) {
        togglePlay();
        return;
      }
      playFromCurrentView(track);
    },
    [currentTrack?.id, togglePlay, playFromCurrentView]
  );

  const rowActionsRef = useRef({
    onRowClick: (_e: React.MouseEvent, _track: Track) => {},
    onRowDoubleClick: (_track: Track) => {},
    onRowContextMenu: (_e: React.MouseEvent, _track: Track) => {},
    onToggleCurrentTrack: (_e: React.MouseEvent) => {},
    onSingleClickPlay: (_e: React.MouseEvent, _track: Track) => {},
  });
  rowActionsRef.current = {
    onRowClick: (e: React.MouseEvent, track: Track) => {
      if (isBatchSelectMode) {
        handleToggleTrackSelection(track.id, e.shiftKey);
      } else if (e.ctrlKey || e.metaKey) {
        handleToggleTrackSelection(track.id, false);
      } else {
        // 单击切歌/启停保持音乐库开启，便于连续试听
        if (currentTrack?.id === track.id) {
          togglePlay();
          return;
        }
        playFromCurrentView(track);
      }
    },
    onRowDoubleClick: (track: Track) => {
      if (performance.now() <= suppressNextDblClickUntilRef.current) {
        suppressNextDblClickUntilRef.current = 0;
        return;
      }
      if (!isBatchSelectMode) {
        if (currentTrack?.id === track.id) {
          togglePlay();
          setCollapseTarget("cover");
          onClose("cover");
        } else {
          handleDoubleClickTrack(track);
        }
      }
    },
    onRowContextMenu: (e: React.MouseEvent, track: Track) => {
      handleContextMenuTrack(e, track);
    },
    onToggleCurrentTrack: (e: React.MouseEvent) => {
      e.stopPropagation();
      togglePlay();
    },
    onSingleClickPlay: (e: React.MouseEvent, track: Track) => {
      handleSingleClickPlay(e, track);
    },
  };

  const handleRowClick = useCallback((e: React.MouseEvent, track: Track) => {
    rowActionsRef.current.onRowClick(e, track);
  }, []);

  const handleRowDoubleClick = useCallback((track: Track) => {
    rowActionsRef.current.onRowDoubleClick(track);
  }, []);

  const handleRowContextMenu = useCallback((e: React.MouseEvent, track: Track) => {
    rowActionsRef.current.onRowContextMenu(e, track);
  }, []);

  const handleToggleCurrentTrack = useCallback((e: React.MouseEvent) => {
    rowActionsRef.current.onToggleCurrentTrack(e);
  }, []);

  const handleSingleClickPlayMemo = useCallback((e: React.MouseEvent, track: Track) => {
    rowActionsRef.current.onSingleClickPlay(e, track);
  }, []);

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
      runSortTransition(() => {
        cycleVisualSortForCategory(activeCategory, field);
      }, filteredTracks.length);
    },
    [runSortTransition, cycleVisualSortForCategory, activeCategory, filteredTracks.length]
  );

  const handleToggleBaseOrder = useCallback(() => {
    if (isShowingCandidateView || !isSortableCategory(activeCategory)) return;
    runSortTransition(() => {
      const nextOrder = toggleBaseOrderForCategory(activeCategory);
      if (nextOrder) {
        toast.info(
          t("library.toast.defaultSortChanged", {
            order: getBaseOrderLabel(nextOrder, locale),
          })
        );
      }
    }, filteredTracks.length);
  }, [
    isShowingCandidateView,
    activeCategory,
    runSortTransition,
    toggleBaseOrderForCategory,
    t,
    locale,
    filteredTracks.length,
  ]);

  const panelBody = (
    <div className="flex-1 min-h-0 flex overflow-hidden relative">
      {/* 绑定 visualCategory 使侧栏激活滑块与点击同步响应，不等待列表切页完成 */}
      <LibrarySidebar
        totalTrackCount={tracks.length}
        favoriteCount={favoriteCount}
        queueCount={playbackQueue.length}
        recentCount={recentTracks.length}
        playlists={playlists}
        activeCategory={visualCategory}
        setActiveCategory={handleSelectCategory}
        onCreatePlaylist={handleCreatePlaylistDirect}
        onContextMenuPlaylist={handleContextMenuPlaylist}
        onContextMenuQueue={handleContextMenuQueue}
        onContextMenuRecent={handleContextMenuRecent}
        contextMenuTargetKey={contextMenuSidebarKey}
        editingPlaylistId={editingPlaylistId}
        editingPlaylistName={editingPlaylistName}
        setEditingPlaylistName={setEditingPlaylistName}
        onSaveRename={handleSaveRename}
        onCancelRename={handleCancelRename}
      />

      <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-white/55 dark:bg-[#0D1320]/55 relative">
        <LibraryCollectionHeader
          headerViewMeta={headerViewMeta}
          visualHeaderMeta={visualHeaderMeta}
          activeCategory={activeCategory}
          visualCategory={visualCategory}
          tracks={tracks}
          favoriteTracks={favoriteTracks}
          playbackQueue={playbackQueue}
          recentTracks={recentTracks}
          sortedSourceTracks={sortedSourceTracks}
          currentTrackId={currentTrack?.id ?? null}
          currentCoverUrl={currentCoverUrl}
          isBatchPickerOpen={isBatchPickerOpen}
          isAddingFolder={isAddingFolder}
          onPlayTrack={playTrack}
          onPlayPlaylist={playPlaylist}
          onClearQueue={clearQueue}
          onSetPlayMode={setPlayMode}
          onClearRecentTracks={clearRecentTracks}
          onAddFolderToLibrary={handleAddFolderToLibrary}
          onOpenBatchPicker={handleOpenBatchPicker}
          onCloseBatchPicker={closeBatchPicker}
        />

        <div data-library-split-pane="true" className="flex-1 min-h-0 flex flex-row overflow-hidden relative bg-white dark:bg-[#0E1422]">
          {/* 全宽独立空状态层：绝对定位覆盖 split-pane，避免受表头高度与右侧抽屉伸缩挤压 */}
          <AnimatePresence
            initial={false}
            custom={{ instant: transitionState.instant }}
          >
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

          <div data-library-left-pane="true" className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden bg-white dark:bg-[#0E1422] relative">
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
                      onToggleSelectAll={handleToggleSelectAll}
                      onToggleAllBatchTracks={handleToggleAllBatchTracks}
                      onVisualSort={handleVisualSort}
                      onToggleBaseOrder={handleToggleBaseOrder}
                    />
                  </motion.div>
                )}

                <motion.div
                  style={{ opacity: listBodyOpacityMv, y: listBodyYMv }}
                  className="flex-1 min-h-0 flex flex-col overflow-hidden transform-gpu"
                >
                  <div
                    ref={normalListScrollRef}
                    onScroll={(e) => {
                      if (
                        !isShowingCandidateView &&
                        !showFullEmptyOverlay &&
                        filteredTracks.length > 0 &&
                        collectionPhaseRef.current !== "exiting" &&
                        bodyViewKey.startsWith("normal-")
                      ) {
                        sessionLastLibraryView = {
                          key: bodyViewKey,
                          scrollTop: e.currentTarget.scrollTop,
                        };
                      }
                    }}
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
                            unaddedTracksCount={unaddedTracks.length}
                            isLibraryEmpty={tracks.length === 0}
                            selectedIds={batchSelectedIds}
                            onToggleSelect={handleToggleBatchSelect}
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
                            const isCurrent = currentTrack?.id === track.id;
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
                                onRowClick={handleRowClick}
                                onRowDoubleClick={handleRowDoubleClick}
                                onRowContextMenu={handleRowContextMenu}
                                onSingleClickPlay={handleSingleClickPlayMemo}
                                onToggleCurrentTrack={handleToggleCurrentTrack}
                                onToggleFavorite={toggleFavorite}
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
              (Boolean(currentPlaylist) || isQueueView || isFavoritesView) && (
              <BatchAddFilterDrawer
                key="batch-add-filter-drawer"
                selectablePlaylists={selectablePlaylists}
                playlistTracksMap={playlistTracksMap}
                fetchPlaylistTracks={fetchPlaylistTracks}
                unaddedTracksCount={unaddedTracks.length}
                unaddedFavoritesCount={unaddedFavorites.length}
                hideFavoritesFilter={isFavoritesView}
                search={pickerSearch}
                onSearchChange={setPickerSearch}
                filterType={visualPickerFilterType}
                onFilterTypeChange={handleChangePickerFilter}
                selectedCount={batchSelectedIds.size}
                onConfirmAdd={handleConfirmBatchAdd}
                onClose={closeBatchPicker}
                enterDelay={0}
                enterDuration={COLLECTION_ENTER_SEC}
                exitDuration={COLLECTION_ENTER_SEC}
                widthMv={pickerDrawerWidthMv}
              />
            )}
          </AnimatePresence>
        </div>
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

      {contextMenuState && (
        <QuartzContextMenu
          open={contextMenuState.open}
          menuKey={contextMenuState.menuKey}
          x={contextMenuState.x}
          y={contextMenuState.y}
          items={contextMenuState.items}
          onDismiss={handleDismissContextMenu}
          onReleaseHighlight={handleReleaseContextHighlight}
          onExitComplete={handleContextMenuExitComplete}
        />
      )}
    </>
  );
};
