import { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, RefObject } from "react";
import { useLibraryStore } from "../../../stores/useLibraryStore";
import { toast } from "../../../stores/useToastStore";
import { Track, Playlist } from "../../../types/library";
import { LibraryViewSortState, PlayMode } from "../../../types/settings";
import { useTranslation } from "../../../i18n";
import {
  getCategoryOrder,
  isCollectionCategory,
  resolveCollectionHeaderMeta,
} from "./utils";
import {
  PendingSwapAction,
  useCollectionSwapMotion,
} from "./useCollectionSwapMotion";
import { useBatchPickerController } from "./useBatchPickerController";

export interface UseLibraryViewTransitionsParams {
  tracks: Track[];
  playlists: Playlist[];
  playbackQueue: Track[];
  playMode: PlayMode;
  recentTracks: Track[];
  playlistTracksMap: Record<number, Track[]>;
  activeCategory: string;
  searchQuery: string;
  currentSortState: LibraryViewSortState | null;
  isQueueView: boolean;
  isFavoritesView: boolean;
  currentPlaylist: Playlist | null;
  existingTrackIds: Set<number>;
  unaddedTracks: Track[];
  unaddedFavorites: Track[];
  normalListScrollRef: RefObject<HTMLDivElement>;
  clearSessionScroll: () => void;
  setActiveCategory: (category: string) => void;
  createPlaylist: (name: string) => Promise<number>;
  appendTracksToQueue: (tracks: Track[]) => { addedCount: number; skippedCount: number };
  batchSetFavorites: (trackIds: number[], isFavorite: boolean) => Promise<void>;
  addTracksToPlaylist: (playlistId: number, trackIds: number[]) => Promise<number>;
}

/**
 * 音乐馆视图切换总编排 Hook：
 * 组合 Framer Motion 两段式过渡原语（useCollectionSwapMotion）与批量挑选器控制器（useBatchPickerController），
 * 统一处理分类切换、播放模式队列刷新与表头排序过渡。
 */
export function useLibraryViewTransitions({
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
}: UseLibraryViewTransitionsParams) {
  const { t } = useTranslation();

  const [visualCategory, setVisualCategory] = useState<string>(activeCategory);
  const [transitionState, setTransitionState] = useState<{
    x: number;
    y: number;
    instant: boolean;
  }>({ x: 0, y: 0, instant: false });

  const [frozenSortState, setFrozenSortState] = useState<LibraryViewSortState | null>(null);
  const frozenSortStateRef = useRef<LibraryViewSortState | null>(null);
  frozenSortStateRef.current = frozenSortState;
  const [frozenQueueTracks, setFrozenQueueTracks] = useState<Track[] | null>(null);
  const expectedCommitCategoryRef = useRef<string | null>(null);

  const pickerResetRef = useRef<() => void>(() => {});
  const pickerCommitApiRef = useRef<{
    setRenderedCandidateView: (v: boolean) => void;
    setPickerHasDrawer: (v: boolean) => void;
    setFrozenPickerCandidates: (v: Track[] | null) => void;
    setPickerFilterType: (v: "all" | "favorites" | `playlist-${number}`) => void;
    setVisualPickerFilterType: (v: "all" | "favorites" | `playlist-${number}`) => void;
  } | null>(null);

  const doesCategoryHaveVisibleRows = useCallback(
    (cat: string) =>
      Boolean(
        resolveCollectionHeaderMeta(
          cat,
          tracks,
          playlists,
          playbackQueue,
          recentTracks,
          playlistTracksMap,
          searchQuery
        )?.hasVisibleRows
      ),
    [tracks, playlists, playbackQueue, recentTracks, playlistTracksMap, searchQuery]
  );

  const doesCategoryHaveVisibleRowsFresh = useCallback((cat: string) => {
    const latest = useLibraryStore.getState();
    return Boolean(
      resolveCollectionHeaderMeta(
        cat,
        latest.tracks,
        latest.playlists,
        latest.playbackQueue,
        latest.recentTracks,
        latest.playlistTracksMap,
        latest.searchQuery
      )?.hasVisibleRows
    );
  }, []);

  const cleanupFrozenState = useCallback(() => {
    setFrozenSortState(null);
    setFrozenQueueTracks(null);
    pickerCommitApiRef.current?.setFrozenPickerCandidates(null);
  }, []);

  // 持有 motion 返回方法引用供单一分发器调用，避免循环依赖
  const motionControlRef = useRef<{
    recoverCollectionToRest: (durationSec?: number) => void;
    scheduleEnterSweep: (animateHeader: boolean, delaySec?: number) => void;
  }>({
    recoverCollectionToRest: () => {},
    scheduleEnterSweep: () => {},
  });

  /**
   * 统一挂起动作提交分发器：处理全部 6 种退场结束后的原子切换分支，
   * 彻底杜绝跨动作打断时因定时器类型失配吞没挂起指令的问题。
   */
  const commitPendingSwapAction = useCallback(
    (pending: PendingSwapAction, prevExitHadTableHeader: boolean) => {
      switch (pending.type) {
        case "category": {
          setFrozenQueueTracks(null);
          setFrozenSortState(null);
          if (pending.target === useLibraryStore.getState().activeCategory) {
            motionControlRef.current.recoverCollectionToRest(0.12);
            return;
          }
          const targetHasHeader = doesCategoryHaveVisibleRowsFresh(pending.target);
          expectedCommitCategoryRef.current = pending.target;
          motionControlRef.current.scheduleEnterSweep(!prevExitHadTableHeader && targetHasHeader);
          setActiveCategory(pending.target);
          return;
        }
        case "picker-open": {
          setFrozenQueueTracks(null);
          setFrozenSortState(null);
          pickerCommitApiRef.current?.setRenderedCandidateView(true);
          motionControlRef.current.scheduleEnterSweep(
            !prevExitHadTableHeader && pending.nextHasHeader
          );
          return;
        }
        case "picker-close": {
          setFrozenQueueTracks(null);
          setFrozenSortState(null);
          pickerCommitApiRef.current?.setRenderedCandidateView(false);
          pickerCommitApiRef.current?.setPickerHasDrawer(false);
          pickerCommitApiRef.current?.setFrozenPickerCandidates(null);
          pickerCommitApiRef.current?.setPickerFilterType("all");
          pickerCommitApiRef.current?.setVisualPickerFilterType("all");
          const targetHasHeader = doesCategoryHaveVisibleRowsFresh(
            useLibraryStore.getState().activeCategory
          );
          motionControlRef.current.scheduleEnterSweep(!prevExitHadTableHeader && targetHasHeader);
          return;
        }
        case "picker-filter": {
          setFrozenQueueTracks(null);
          setFrozenSortState(null);
          pickerCommitApiRef.current?.setPickerFilterType(pending.target);
          motionControlRef.current.scheduleEnterSweep(
            !prevExitHadTableHeader && pending.nextHasHeader
          );
          return;
        }
        case "queue-refresh": {
          clearSessionScroll();
          if (normalListScrollRef.current) {
            normalListScrollRef.current.scrollTop = 0;
          }
          setFrozenQueueTracks(null);
          setFrozenSortState(null);
          const targetHasHeader = doesCategoryHaveVisibleRowsFresh("queue");
          motionControlRef.current.scheduleEnterSweep(
            !prevExitHadTableHeader && targetHasHeader,
            0
          );
          return;
        }
        case "sort": {
          clearSessionScroll();
          if (normalListScrollRef.current) {
            normalListScrollRef.current.scrollTop = 0;
          }
          setFrozenQueueTracks(null);
          setFrozenSortState(null);
          motionControlRef.current.scheduleEnterSweep(false, 0);
          return;
        }
      }
    },
    [doesCategoryHaveVisibleRowsFresh, setActiveCategory, clearSessionScroll, normalListScrollRef]
  );

  const handleUnmountPending = useCallback((pending: PendingSwapAction | null) => {
    if (
      pending?.type === "category" &&
      pending.target !== useLibraryStore.getState().activeCategory
    ) {
      useLibraryStore.getState().setActiveCategory(pending.target);
    }
  }, []);

  const {
    listBodyOpacityMv,
    listBodyYMv,
    tableHeaderOpacityMv,
    collectionPhaseRef,
    pendingSwapActionRef,
    prevExitHadTableHeaderRef,
    stopCollectionAnimations,
    resetCollectionMotionImmediate,
    recoverCollectionToRest,
    scheduleEnterSweep,
    updatePendingExitAction,
    beginExitAndCommit,
  } = useCollectionSwapMotion({
    onCommitPendingSwap: commitPendingSwapAction,
    onCleanupFrozenState: cleanupFrozenState,
    onUnmountPending: handleUnmountPending,
  });

  motionControlRef.current = {
    recoverCollectionToRest,
    scheduleEnterSweep,
  };

  const setTransitionInstant = useCallback(() => {
    setTransitionState({ x: 0, y: 0, instant: true });
  }, []);

  const clearFrozenSortState = useCallback(() => {
    setFrozenSortState(null);
  }, []);

  const picker = useBatchPickerController({
    tracks,
    playlistTracksMap,
    activeCategory,
    isQueueView,
    isFavoritesView,
    currentPlaylist,
    existingTrackIds,
    unaddedTracks,
    unaddedFavorites,
    collectionPhaseRef,
    pendingSwapActionRef,
    prevExitHadTableHeaderRef,
    doesCategoryHaveVisibleRowsFresh,
    setTransitionInstant,
    clearFrozenSortState,
    recoverCollectionToRest,
    updatePendingExitAction,
    beginExitAndCommit,
    appendTracksToQueue,
    batchSetFavorites,
    addTracksToPlaylist,
  });

  pickerResetRef.current = picker.resetPickerStateImmediate;
  pickerCommitApiRef.current = {
    setRenderedCandidateView: picker.setRenderedCandidateView,
    setPickerHasDrawer: picker.setPickerHasDrawer,
    setFrozenPickerCandidates: picker.setFrozenPickerCandidates,
    setPickerFilterType: picker.setPickerFilterType,
    setVisualPickerFilterType: picker.setVisualPickerFilterType,
  };

  // 同步外部触发的分类变更（如删除当前歌单自动回退至 "all"）
  useEffect(() => {
    if (expectedCommitCategoryRef.current === activeCategory) {
      expectedCommitCategoryRef.current = null;
      return;
    }
    resetCollectionMotionImmediate();
    pickerResetRef.current();
    setVisualCategory(activeCategory);
  }, [activeCategory, resetCollectionMotionImmediate]);

  const startCollectionTransition = useCallback(
    (nextCategory: string, immediateCommit = false) => {
      setFrozenSortState(null);
      setTransitionState({ x: 0, y: 0, instant: true });
      setVisualCategory(nextCategory);

      if (immediateCommit) {
        stopCollectionAnimations();
        setFrozenQueueTracks(null);
        const prevHasHeader = doesCategoryHaveVisibleRows(activeCategory);
        const nextHasHeader = doesCategoryHaveVisibleRows(nextCategory);
        pendingSwapActionRef.current = null;
        expectedCommitCategoryRef.current = nextCategory;
        scheduleEnterSweep(!prevHasHeader && nextHasHeader);
        setActiveCategory(nextCategory);
        return;
      }

      const prevHasHeader =
        collectionPhaseRef.current === "exiting"
          ? prevExitHadTableHeaderRef.current
          : doesCategoryHaveVisibleRows(activeCategory);
      const nextHasHeader = doesCategoryHaveVisibleRows(nextCategory);

      if (collectionPhaseRef.current === "exiting") {
        if (nextCategory === activeCategory && pendingSwapActionRef.current?.type === "category") {
          recoverCollectionToRest(0.14);
          return;
        }
        updatePendingExitAction(
          { type: "category", target: nextCategory },
          prevHasHeader,
          nextHasHeader
        );
        return;
      }

      setFrozenQueueTracks(null);
      beginExitAndCommit({ type: "category", target: nextCategory }, prevHasHeader, nextHasHeader);
    },
    [
      activeCategory,
      stopCollectionAnimations,
      doesCategoryHaveVisibleRows,
      collectionPhaseRef,
      pendingSwapActionRef,
      prevExitHadTableHeaderRef,
      scheduleEnterSweep,
      setActiveCategory,
      recoverCollectionToRest,
      updatePendingExitAction,
      beginExitAndCommit,
    ]
  );

  const commitCategorySwitch = useCallback(
    (nextCategory: string, immediateCollection = false) => {
      if (isCollectionCategory(activeCategory) && isCollectionCategory(nextCategory)) {
        startCollectionTransition(nextCategory, immediateCollection);
        return;
      }
      resetCollectionMotionImmediate();
      const prevOrder = getCategoryOrder(activeCategory, playlists);
      const nextOrder = getCategoryOrder(nextCategory, playlists);
      const dir: 1 | -1 = nextOrder >= prevOrder ? 1 : -1;
      setTransitionState({ x: 0, y: dir * 6, instant: false });
      expectedCommitCategoryRef.current = nextCategory;
      setVisualCategory(nextCategory);
      setActiveCategory(nextCategory);
    },
    [
      activeCategory,
      playlists,
      resetCollectionMotionImmediate,
      setActiveCategory,
      startCollectionTransition,
    ]
  );

  const handleCreatePlaylistDirect = useCallback(
    async (name: string) => {
      try {
        const newId = await createPlaylist(name);
        toast.success(t("library.toast.playlistCreated", { name }));
        const nextCat = `playlist-${newId}`;
        const wasPickerActive = picker.isBatchPickerOpen || picker.renderedCandidateView;
        if (wasPickerActive) {
          picker.resetPickerStateImmediate();
        }
        if (isCollectionCategory(activeCategory)) {
          startCollectionTransition(nextCat, wasPickerActive);
          return;
        }
        resetCollectionMotionImmediate();
        setTransitionState({ x: 0, y: 4, instant: false });
        expectedCommitCategoryRef.current = nextCat;
        setVisualCategory(nextCat);
        setActiveCategory(nextCat);
      } catch {
        toast.error(t("library.toast.playlistCreateFailed"));
      }
    },
    [
      activeCategory,
      createPlaylist,
      picker,
      resetCollectionMotionImmediate,
      setActiveCategory,
      startCollectionTransition,
      t,
    ]
  );

  const handleSelectCategory = useCallback(
    (nextCategory: string) => {
      if (picker.isBatchPickerOpen || picker.renderedCandidateView) {
        if (nextCategory === visualCategory) {
          picker.closeBatchPicker();
          return;
        }

        stopCollectionAnimations();
        pendingSwapActionRef.current = null;
        picker.resetPickerStateImmediate();
        commitCategorySwitch(nextCategory, true);
        return;
      }

      if (nextCategory === visualCategory) return;
      commitCategorySwitch(nextCategory);
    },
    [
      picker,
      visualCategory,
      stopCollectionAnimations,
      pendingSwapActionRef,
      commitCategorySwitch,
    ]
  );

  const queueOrderSig = useMemo(
    () => playbackQueue.map((track) => track.id).join(","),
    [playbackQueue]
  );
  const prevPlayModeRef = useRef(playMode);
  const prevQueueOrderSigRef = useRef(queueOrderSig);
  const prevQueueTracksRef = useRef(playbackQueue);

  // 播放模式切换导致当前播放列表内容或顺序变化时，在播放列表视图内同步执行两段式刷新动画
  useLayoutEffect(() => {
    const prevMode = prevPlayModeRef.current;
    const prevSig = prevQueueOrderSigRef.current;
    const prevTracks = prevQueueTracksRef.current;
    prevPlayModeRef.current = playMode;
    prevQueueOrderSigRef.current = queueOrderSig;
    prevQueueTracksRef.current = playbackQueue;

    if (
      prevMode === playMode ||
      prevSig === queueOrderSig ||
      activeCategory !== "queue" ||
      picker.isBatchPickerOpen ||
      picker.renderedCandidateView ||
      collectionPhaseRef.current === "exiting"
    ) {
      return;
    }

    const prevHasHeader = Boolean(
      resolveCollectionHeaderMeta(
        "queue",
        tracks,
        playlists,
        prevTracks,
        recentTracks,
        playlistTracksMap,
        searchQuery
      )?.hasVisibleRows
    );
    const nextHasHeader = Boolean(
      resolveCollectionHeaderMeta(
        "queue",
        tracks,
        playlists,
        playbackQueue,
        recentTracks,
        playlistTracksMap,
        searchQuery
      )?.hasVisibleRows
    );

    setTransitionState({ x: 0, y: 0, instant: true });
    setFrozenQueueTracks(prevTracks);
    beginExitAndCommit({ type: "queue-refresh" }, prevHasHeader, nextHasHeader);
  }, [
    playMode,
    queueOrderSig,
    playbackQueue,
    activeCategory,
    picker.isBatchPickerOpen,
    picker.renderedCandidateView,
    collectionPhaseRef,
    tracks,
    playlists,
    recentTracks,
    playlistTracksMap,
    searchQuery,
    beginExitAndCommit,
  ]);

  // 点击表头列排序或 # 基准排序时复用 Win11 切页动效：冻结旧序原地 80ms 淡出 → 归零切新序 280ms 上浮
  const runSortTransition = useCallback(
    (applySort: () => void, visibleTrackCount: number) => {
      if (picker.renderedCandidateView || visibleTrackCount <= 1) {
        applySort();
        return;
      }

      if (collectionPhaseRef.current === "exiting") {
        applySort();
        return;
      }

      const snapshot = frozenSortStateRef.current ?? currentSortState;
      setFrozenSortState(snapshot);
      applySort();
      beginExitAndCommit({ type: "sort" }, true, true, false);
    },
    [picker.renderedCandidateView, collectionPhaseRef, currentSortState, beginExitAndCommit]
  );

  return {
    visualCategory,
    transitionState,
    listBodyOpacityMv,
    listBodyYMv,
    tableHeaderOpacityMv,
    collectionPhaseRef,
    frozenSortState,
    frozenQueueTracks,
    isBatchPickerOpen: picker.isBatchPickerOpen,
    renderedCandidateView: picker.renderedCandidateView,
    pickerHasDrawer: picker.pickerHasDrawer,
    batchSelectedIds: picker.batchSelectedIds,
    pickerSearch: picker.pickerSearch,
    setPickerSearch: picker.setPickerSearch,
    pickerFilterType: picker.pickerFilterType,
    visualPickerFilterType: picker.visualPickerFilterType,
    effectiveCandidates: picker.effectiveCandidates,
    isAllSelectableChecked: picker.isAllSelectableChecked,
    handleToggleBatchSelect: picker.handleToggleBatchSelect,
    handleToggleSelectAll: picker.handleToggleSelectAll,
    handleOpenBatchPicker: picker.handleOpenBatchPicker,
    closeBatchPicker: picker.closeBatchPicker,
    handleSelectCategory,
    handleChangePickerFilter: picker.handleChangePickerFilter,
    handleConfirmBatchAdd: picker.handleConfirmBatchAdd,
    handleCreatePlaylistDirect,
    runSortTransition,
  };
}
