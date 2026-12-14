import { useEffect, useLayoutEffect, useMemo, useRef, useCallback, RefObject } from "react";
import { Track, Playlist } from "../../../types/library";
import { LibrarySortConfig, LibraryViewSortState } from "../../../types/settings";
import {
  getViewSortState,
  matchesTrackSearch,
  sortTracksForView,
} from "../../../utils/trackSort";
import { useFixedRowVirtualizer } from "../../../utils/useFixedRowVirtualizer";
import { PickerFilterType } from "./BatchAddFilterDrawer";
import {
  EMPTY_TRACKS,
  NormalEmptyKind,
  resolveCollectionHeaderMeta,
} from "./utils";

// 仅在软件运行期内存保留关闭面板前的最后列表滚动位置；面板内切分类或软件彻底重启后重置回顶部
let sessionLastLibraryView: { key: string; scrollTop: number } | null = null;

export function clearSessionLibraryScroll(): void {
  sessionLastLibraryView = null;
}

export interface UseLibraryCategoryContextParams {
  activeCategory: string;
  tracks: Track[];
  playlists: Playlist[];
  playbackQueue: Track[];
  playlistTracksMap: Record<number, Track[]>;
  librarySort: LibrarySortConfig;
  fetchTracks: () => Promise<void>;
  fetchPlaylists: () => Promise<void>;
  fetchRecentTracks: () => Promise<void>;
  fetchPlaylistTracks: (playlistId: number) => Promise<Track[]>;
  getLatestStoreState: () => {
    tracks: Track[];
    playlists: Playlist[];
    playlistTracksMap: Record<number, Track[]>;
  };
}

/**
 * 解析当前音乐馆分类上下文、歌单预热与未收录候选集合（供视图切换 Hook 与视口共用）。
 */
export function useLibraryCategoryContext({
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
  getLatestStoreState,
}: UseLibraryCategoryContextParams) {
  const favoriteTracks = useMemo(() => tracks.filter((track) => track.is_favorite), [tracks]);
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
        ? new Set(playbackQueue.map((track) => track.id))
        : isFavoritesView
        ? new Set(favoriteTracks.map((track) => track.id))
        : new Set(displayPlaylistTracks.map((track) => track.id)),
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

  useEffect(() => {
    const state = getLatestStoreState();
    if (state.tracks.length === 0) fetchTracks();
    if (state.playlists.length === 0) fetchPlaylists();
    fetchRecentTracks();
  }, [getLatestStoreState, fetchTracks, fetchPlaylists, fetchRecentTracks]);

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
      getLatestStoreState().playlistTracksMap[currentPlaylistId] === undefined
    ) {
      fetchPlaylistTracks(currentPlaylistId);
    }
  }, [currentPlaylistId, getLatestStoreState, fetchPlaylistTracks]);

  return {
    favoriteTracks,
    favoriteCount: favoriteTracks.length,
    isFavoritesView,
    isQueueView,
    isRecentView,
    isCustomPlaylist,
    currentPlaylistId,
    currentPlaylist,
    displayPlaylistTracks,
    currentSortState,
    existingTrackIds,
    selectablePlaylists,
    unaddedTracks,
    unaddedFavorites,
  };
}

export interface UseLibraryDerivedListParams {
  activeCategory: string;
  visualCategory: string;
  tracks: Track[];
  favoriteTracks: Track[];
  recentTracks: Track[];
  playbackQueue: Track[];
  playlists: Playlist[];
  playlistTracksMap: Record<number, Track[]>;
  displayPlaylistTracks: Track[];
  searchQuery: string;
  librarySort: LibrarySortConfig;
  isLoading: boolean;
  locale: string;
  isQueueView: boolean;
  isRecentView: boolean;
  isCustomPlaylist: boolean;
  isFavoritesView: boolean;
  currentPlaylistId: number | null;
  currentSortState: LibraryViewSortState | null;
  frozenSortState: LibraryViewSortState | null;
  frozenQueueTracks: Track[] | null;
  isShowingCandidateView: boolean;
  effectiveCandidates: Track[];
  unaddedTracksCount: number;
  pickerSearch: string;
  pickerFilterType: PickerFilterType;
  normalListScrollRef: RefObject<HTMLDivElement>;
  collectionPhaseRef: RefObject<"idle" | "exiting" | "entering">;
}

/**
 * 派生当前视图曲目列表、排序过滤、集合顶栏元信息、空状态分支与虚拟滚动窗口。
 */
export function useLibraryDerivedList({
  activeCategory,
  visualCategory,
  tracks,
  favoriteTracks,
  recentTracks,
  playbackQueue,
  playlists,
  playlistTracksMap,
  displayPlaylistTracks,
  searchQuery,
  librarySort,
  isLoading,
  locale,
  isQueueView,
  isRecentView,
  isCustomPlaylist,
  isFavoritesView,
  currentPlaylistId,
  currentSortState,
  frozenSortState,
  frozenQueueTracks,
  isShowingCandidateView,
  effectiveCandidates,
  unaddedTracksCount,
  pickerSearch,
  pickerFilterType,
  normalListScrollRef,
  collectionPhaseRef,
}: UseLibraryDerivedListParams) {
  const effectiveQueueTracks = frozenQueueTracks ?? playbackQueue;

  const sourceTracks = useMemo(() => {
    if (isQueueView) return effectiveQueueTracks;
    if (isRecentView) return recentTracks;
    if (isCustomPlaylist) return displayPlaylistTracks;
    if (isFavoritesView) return favoriteTracks;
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

  const effectiveSortState = frozenSortState ?? currentSortState;

  const sortedSourceTracks = useMemo(() => {
    if (!effectiveSortState) return sourceTracks;
    return sortTracksForView(sourceTracks, effectiveSortState, activeCategory);
  }, [sourceTracks, effectiveSortState, activeCategory, locale]);

  const filteredTracks = useMemo(() => {
    if (!searchQuery.trim()) return sortedSourceTracks;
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

  const showDockedTableHeader = isShowingCandidateView
    ? effectiveCandidates.length > 0
    : normalEmptyKind === null && filteredTracks.length > 0;

  const bodyViewKey = isShowingCandidateView
    ? effectiveCandidates.length === 0 && !pickerSearch.trim()
      ? `picker-empty-${unaddedTracksCount === 0 ? "all-added" : "no-match"}`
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
    !showFullEmptyOverlay && !isShowingCandidateView ? filteredTracks.length : 0,
    normalListScrollRef,
    {
      rowHeight: 44,
      gap: 4,
      overscan: 6,
      resetKey: bodyViewKey,
      getInitialScrollTop: resolveLibraryScrollTop,
    }
  );

  const handleListScroll = useCallback(
    (scrollTop: number) => {
      if (
        !isShowingCandidateView &&
        !showFullEmptyOverlay &&
        filteredTracks.length > 0 &&
        collectionPhaseRef.current !== "exiting" &&
        bodyViewKey.startsWith("normal-")
      ) {
        sessionLastLibraryView = { key: bodyViewKey, scrollTop };
      }
    },
    [
      isShowingCandidateView,
      showFullEmptyOverlay,
      filteredTracks.length,
      collectionPhaseRef,
      bodyViewKey,
    ]
  );

  return {
    sortedSourceTracks,
    filteredTracks,
    headerViewMeta,
    visualHeaderMeta,
    normalEmptyKind,
    showFullEmptyOverlay,
    emptyOverlayKey,
    showDockedTableHeader,
    bodyViewKey,
    virtualStartIndex,
    virtualEndIndex,
    virtualTotalHeight,
    handleListScroll,
  };
}
