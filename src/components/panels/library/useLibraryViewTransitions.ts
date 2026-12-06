import { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, RefObject } from "react";
import { useMotionValue, animate } from "framer-motion";
import { useLibraryStore } from "../../../stores/useLibraryStore";
import { toast } from "../../../stores/useToastStore";
import { Track, Playlist } from "../../../types/library";
import { LibraryViewSortState, PlayMode } from "../../../types/settings";
import { matchesTrackSearch } from "../../../utils/trackSort";
import { useTranslation } from "../../../i18n";
import { PickerFilterType } from "../BatchAddTracksPopover";
import {
  COLLECTION_EXIT_MS,
  COLLECTION_ENTER_SEC,
  COLLECTION_OPACITY_SEC,
  COLLECTION_ENTER_OFFSET_Y,
  COLLECTION_EXIT_EASE,
  COLLECTION_ENTER_EASE,
  getCategoryOrder,
  isCollectionCategory,
  resolveCollectionHeaderMeta,
} from "./utils";

type PendingSwapAction =
  | { type: "category"; target: string }
  | { type: "picker-open" }
  | { type: "picker-close" }
  | { type: "picker-filter"; target: PickerFilterType }
  | { type: "sort" }
  | { type: "queue-refresh" };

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

  const [isBatchPickerOpen, setIsBatchPickerOpen] = useState(false);
  const [renderedCandidateView, setRenderedCandidateView] = useState(false);
  const [pickerHasDrawer, setPickerHasDrawer] = useState(false);
  const [frozenPickerCandidates, setFrozenPickerCandidates] = useState<Track[] | null>(null);
  const [batchSelectedIds, setBatchSelectedIds] = useState<Set<number>>(new Set());
  const [pickerSearch, setPickerSearch] = useState("");
  const [pickerFilterType, setPickerFilterType] = useState<PickerFilterType>("all");
  const [visualPickerFilterType, setVisualPickerFilterType] = useState<PickerFilterType>("all");

  const [visualCategory, setVisualCategory] = useState<string>(activeCategory);
  const [transitionState, setTransitionState] = useState<{
    x: number;
    y: number;
    instant: boolean;
  }>({
    x: 0,
    y: 0,
    instant: false,
  });

  // 列表/空态两段式清场与 Win11 刚体上浮入场 MotionValue 控制器
  const listBodyOpacityMv = useMotionValue(1);
  const listBodyYMv = useMotionValue(0);
  const tableHeaderOpacityMv = useMotionValue(1);

  const [frozenSortState, setFrozenSortState] = useState<LibraryViewSortState | null>(null);
  const frozenSortStateRef = useRef<LibraryViewSortState | null>(null);
  frozenSortStateRef.current = frozenSortState;
  const [frozenQueueTracks, setFrozenQueueTracks] = useState<Track[] | null>(null);

  const collectionPhaseRef = useRef<"idle" | "exiting" | "entering">("idle");
  const pendingSwapActionRef = useRef<PendingSwapAction | null>(null);
  const expectedTimerCommitRef = useRef<string | null>(null);
  const collectionSwapTimerRef = useRef<number | null>(null);
  const collectionEnterTokenRef = useRef<number>(0);
  const handledEnterTokenRef = useRef<number>(0);
  const enterDelaySecRef = useRef<number>(0);
  const [collectionEnterSeq, setCollectionEnterSeq] = useState<number>(0);
  const animateTableHeaderOnEnterRef = useRef<boolean>(false);
  const prevExitHadTableHeaderRef = useRef<boolean>(false);
  const collectionMotionCtrlsRef = useRef<Array<{ stop: () => void }>>([]);

  const stopCollectionAnimations = useCallback(() => {
    for (const ctrl of collectionMotionCtrlsRef.current) {
      ctrl.stop();
    }
    collectionMotionCtrlsRef.current = [];
  }, []);

  const clearCollectionSwapTimer = useCallback(() => {
    if (collectionSwapTimerRef.current !== null) {
      window.clearTimeout(collectionSwapTimerRef.current);
      collectionSwapTimerRef.current = null;
    }
  }, []);

  const resetCollectionMotionImmediate = useCallback(() => {
    clearCollectionSwapTimer();
    stopCollectionAnimations();
    collectionPhaseRef.current = "idle";
    pendingSwapActionRef.current = null;
    animateTableHeaderOnEnterRef.current = false;
    enterDelaySecRef.current = 0;
    setFrozenSortState(null);
    setFrozenQueueTracks(null);
    setFrozenPickerCandidates(null);
    listBodyOpacityMv.set(1);
    listBodyYMv.set(0);
    tableHeaderOpacityMv.set(1);
  }, [
    clearCollectionSwapTimer,
    stopCollectionAnimations,
    listBodyOpacityMv,
    listBodyYMv,
    tableHeaderOpacityMv,
  ]);

  const recoverCollectionToRest = useCallback(
    (durationSec = 0.14) => {
      stopCollectionAnimations();
      collectionPhaseRef.current = "idle";
      pendingSwapActionRef.current = null;
      animateTableHeaderOnEnterRef.current = false;
      enterDelaySecRef.current = 0;
      setFrozenSortState(null);
      setFrozenQueueTracks(null);
      setFrozenPickerCandidates(null);
      collectionMotionCtrlsRef.current = [
        animate(listBodyOpacityMv, 1, { duration: durationSec, ease: COLLECTION_ENTER_EASE }),
        animate(listBodyYMv, 0, { duration: durationSec, ease: COLLECTION_ENTER_EASE }),
        animate(tableHeaderOpacityMv, 1, { duration: durationSec, ease: COLLECTION_ENTER_EASE }),
      ];
    },
    [
      stopCollectionAnimations,
      listBodyOpacityMv,
      listBodyYMv,
      tableHeaderOpacityMv,
    ]
  );

  // 同步外部触发的分类变更（如删除当前歌单自动回退至 "all"）
  useEffect(() => {
    if (expectedTimerCommitRef.current === activeCategory) {
      expectedTimerCommitRef.current = null;
      return;
    }
    resetCollectionMotionImmediate();
    setIsBatchPickerOpen(false);
    setRenderedCandidateView(false);
    setPickerHasDrawer(false);
    setBatchSelectedIds(new Set());
    setPickerSearch("");
    setPickerFilterType("all");
    setVisualPickerFilterType("all");
    setVisualCategory(activeCategory);
  }, [activeCategory, resetCollectionMotionImmediate]);

  // 组件卸载时清理计时器与动画，若尚有挂起目标分类则刷盘提交给 Store
  useEffect(() => {
    return () => {
      if (collectionSwapTimerRef.current !== null) {
        window.clearTimeout(collectionSwapTimerRef.current);
        collectionSwapTimerRef.current = null;
      }
      for (const ctrl of collectionMotionCtrlsRef.current) {
        ctrl.stop();
      }
      collectionMotionCtrlsRef.current = [];
      const pending = pendingSwapActionRef.current;
      pendingSwapActionRef.current = null;
      if (
        pending?.type === "category" &&
        pending.target !== useLibraryStore.getState().activeCategory
      ) {
        useLibraryStore.getState().setActiveCategory(pending.target);
      }
    };
  }, []);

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

  const scheduleEnterSweep = useCallback(
    (animateHeader: boolean, delaySec = 0) => {
      animateTableHeaderOnEnterRef.current = animateHeader;
      enterDelaySecRef.current = delaySec;
      collectionPhaseRef.current = "entering";
      collectionEnterTokenRef.current += 1;
      setCollectionEnterSeq((s) => s + 1);
    },
    []
  );

  const startCollectionTransition = useCallback(
    (nextCategory: string, immediateCommit = false) => {
      setFrozenSortState(null);
      setTransitionState({ x: 0, y: 0, instant: true });
      setVisualCategory(nextCategory);

      if (immediateCommit) {
        clearCollectionSwapTimer();
        stopCollectionAnimations();
        setFrozenQueueTracks(null);
        const prevHasHeader = doesCategoryHaveVisibleRows(activeCategory);
        const nextHasHeader = doesCategoryHaveVisibleRows(nextCategory);
        pendingSwapActionRef.current = null;
        expectedTimerCommitRef.current = nextCategory;
        scheduleEnterSweep(!prevHasHeader && nextHasHeader);
        setActiveCategory(nextCategory);
        return;
      }

      const prevHasHeader =
        collectionPhaseRef.current === "exiting"
          ? prevExitHadTableHeaderRef.current
          : doesCategoryHaveVisibleRows(activeCategory);
      const nextHasHeader = doesCategoryHaveVisibleRows(nextCategory);

      // 退场途中高频连点：只刷新挂起目标，不重置 80ms 倒计时
      if (collectionPhaseRef.current === "exiting") {
        if (nextCategory === activeCategory && pendingSwapActionRef.current?.type === "category") {
          clearCollectionSwapTimer();
          recoverCollectionToRest(0.14);
          return;
        }
        pendingSwapActionRef.current = { type: "category", target: nextCategory };
        if (prevHasHeader && nextHasHeader) {
          tableHeaderOpacityMv.set(1);
        } else if (prevHasHeader && !nextHasHeader) {
          collectionMotionCtrlsRef.current.push(
            animate(tableHeaderOpacityMv, 0, { duration: 0.05, ease: COLLECTION_EXIT_EASE })
          );
        }
        return;
      }

      // 空闲或进场被打断：先原地快退清场，再在 opacity=0 帧提交新分类
      stopCollectionAnimations();
      setFrozenQueueTracks(null);
      prevExitHadTableHeaderRef.current = prevHasHeader;
      const currentVis = Math.max(listBodyOpacityMv.get(), 0.25);
      const exitMs =
        collectionPhaseRef.current === "entering"
          ? Math.max(30, Math.round(COLLECTION_EXIT_MS * Math.min(1, currentVis)))
          : COLLECTION_EXIT_MS;
      const exitSec = exitMs / 1000;

      collectionPhaseRef.current = "exiting";
      pendingSwapActionRef.current = { type: "category", target: nextCategory };

      const ctrls: Array<{ stop: () => void }> = [
        animate(listBodyOpacityMv, 0, {
          duration: exitSec,
          ease: COLLECTION_EXIT_EASE,
        }),
      ];

      if (prevHasHeader && !nextHasHeader) {
        ctrls.push(
          animate(tableHeaderOpacityMv, 0, {
            duration: exitSec,
            ease: COLLECTION_EXIT_EASE,
          })
        );
      } else if (prevHasHeader && nextHasHeader) {
        tableHeaderOpacityMv.set(1);
      }
      collectionMotionCtrlsRef.current = ctrls;

      clearCollectionSwapTimer();
      collectionSwapTimerRef.current = window.setTimeout(() => {
        collectionSwapTimerRef.current = null;
        setFrozenQueueTracks(null);
        const pending = pendingSwapActionRef.current;
        pendingSwapActionRef.current = null;
        if (
          !pending ||
          pending.type !== "category" ||
          pending.target === useLibraryStore.getState().activeCategory
        ) {
          recoverCollectionToRest(0.12);
          return;
        }
        const targetHasHeader = doesCategoryHaveVisibleRows(pending.target);
        expectedTimerCommitRef.current = pending.target;
        scheduleEnterSweep(!prevExitHadTableHeaderRef.current && targetHasHeader);
        setActiveCategory(pending.target);
      }, exitMs);
    },
    [
      activeCategory,
      clearCollectionSwapTimer,
      stopCollectionAnimations,
      doesCategoryHaveVisibleRows,
      recoverCollectionToRest,
      scheduleEnterSweep,
      setActiveCategory,
      listBodyOpacityMv,
      tableHeaderOpacityMv,
    ]
  );

  // 集合切换、排序刷新或添加态列表提交后的首帧（绘制前）：复位至下方 96px 并启动 Win11 刚体上浮入场
  useLayoutEffect(() => {
    if (collectionEnterTokenRef.current === handledEnterTokenRef.current) {
      return;
    }
    handledEnterTokenRef.current = collectionEnterTokenRef.current;

    stopCollectionAnimations();

    const animateHeader = animateTableHeaderOnEnterRef.current;
    animateTableHeaderOnEnterRef.current = false;
    const enterDelay = enterDelaySecRef.current;
    enterDelaySecRef.current = 0;
    const enterToken = collectionEnterTokenRef.current;

    listBodyOpacityMv.set(0);
    listBodyYMv.set(COLLECTION_ENTER_OFFSET_Y);

    const ctrls: Array<{ stop: () => void }> = [
      animate(listBodyOpacityMv, 1, {
        duration: COLLECTION_OPACITY_SEC,
        delay: enterDelay,
        ease: "easeOut",
      }),
      animate(listBodyYMv, 0, {
        duration: COLLECTION_ENTER_SEC,
        delay: enterDelay,
        ease: COLLECTION_ENTER_EASE,
        onComplete: () => {
          if (collectionEnterTokenRef.current === enterToken && collectionPhaseRef.current === "entering") {
            collectionPhaseRef.current = "idle";
          }
        },
      }),
    ];

    if (animateHeader) {
      tableHeaderOpacityMv.set(0);
      ctrls.push(
        animate(tableHeaderOpacityMv, 1, {
          duration: 0.12,
          delay: enterDelay,
          ease: "easeOut",
        })
      );
    } else {
      tableHeaderOpacityMv.set(1);
    }

    collectionMotionCtrlsRef.current = ctrls;
  }, [
    collectionEnterSeq,
    stopCollectionAnimations,
    listBodyOpacityMv,
    listBodyYMv,
    tableHeaderOpacityMv,
  ]);

  const handleCreatePlaylistDirect = useCallback(async (name: string) => {
    try {
      const newId = await createPlaylist(name);
      toast.success(t("library.toast.playlistCreated", { name }));
      const nextCat = `playlist-${newId}`;
      if (isBatchPickerOpen || renderedCandidateView) {
        setIsBatchPickerOpen(false);
        setRenderedCandidateView(false);
        setPickerHasDrawer(false);
        setFrozenPickerCandidates(null);
        setBatchSelectedIds(new Set());
        setPickerSearch("");
        setPickerFilterType("all");
        setVisualPickerFilterType("all");
      }
      if (isCollectionCategory(activeCategory)) {
        startCollectionTransition(nextCat, isBatchPickerOpen || renderedCandidateView);
        return;
      }
      resetCollectionMotionImmediate();
      setTransitionState({ x: 0, y: 4, instant: false });
      expectedTimerCommitRef.current = nextCat;
      setVisualCategory(nextCat);
      setActiveCategory(nextCat);
    } catch {
      toast.error(t("library.toast.playlistCreateFailed"));
    }
  }, [
    activeCategory,
    createPlaylist,
    isBatchPickerOpen,
    renderedCandidateView,
    resetCollectionMotionImmediate,
    setActiveCategory,
    startCollectionTransition,
    t,
  ]);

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
      expectedTimerCommitRef.current = nextCategory;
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

  const filteredCandidates = useMemo(() => {
    let baseList = unaddedTracks;
    if (pickerFilterType === "favorites") {
      baseList = unaddedFavorites;
    } else if (pickerFilterType.startsWith("playlist-")) {
      const plId = parseInt(pickerFilterType.replace("playlist-", ""), 10);
      const plTracks = playlistTracksMap[plId] || [];
      baseList = plTracks.filter((track) => !existingTrackIds.has(track.id));
    }

    if (!pickerSearch.trim()) return baseList;

    const q = pickerSearch.toLowerCase();
    return baseList.filter((track) => matchesTrackSearch(track, q));
  }, [
    pickerFilterType,
    unaddedTracks,
    unaddedFavorites,
    playlistTracksMap,
    existingTrackIds,
    pickerSearch,
  ]);

  const effectiveCandidates = frozenPickerCandidates ?? filteredCandidates;

  const handleToggleBatchSelect = (id: number) => {
    const next = new Set(batchSelectedIds);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    setBatchSelectedIds(next);
  };

  const isAllSelectableChecked =
    effectiveCandidates.length > 0 &&
    effectiveCandidates.every((t) => batchSelectedIds.has(t.id));

  const handleToggleSelectAll = () => {
    if (effectiveCandidates.length === 0) return;
    const next = new Set(batchSelectedIds);
    if (isAllSelectableChecked) {
      effectiveCandidates.forEach((t) => next.delete(t.id));
    } else {
      effectiveCandidates.forEach((t) => next.add(t.id));
    }
    setBatchSelectedIds(next);
  };

  const hasCandidatesForFilter = useCallback(
    (filter: PickerFilterType) => {
      let baseList = unaddedTracks;
      if (filter === "favorites") {
        baseList = unaddedFavorites;
      } else if (filter.startsWith("playlist-")) {
        const plId = parseInt(filter.replace("playlist-", ""), 10);
        const plTracks = playlistTracksMap[plId] || [];
        baseList = plTracks.filter((track) => !existingTrackIds.has(track.id));
      }
      if (!pickerSearch.trim()) return baseList.length > 0;
      const q = pickerSearch.toLowerCase();
      return baseList.some((t) => matchesTrackSearch(t, q));
    },
    [unaddedTracks, unaddedFavorites, playlistTracksMap, existingTrackIds, pickerSearch]
  );

  const startPickerBodyExitAndSwap = useCallback(
    (
      action:
        | { type: "picker-open" }
        | { type: "picker-close" }
        | { type: "picker-filter"; target: PickerFilterType },
      prevHasHeader: boolean,
      nextHasHeader: boolean
    ) => {
      stopCollectionAnimations();
      setFrozenSortState(null);
      prevExitHadTableHeaderRef.current = prevHasHeader;
      const currentVis = Math.max(listBodyOpacityMv.get(), 0.25);
      const exitMs =
        collectionPhaseRef.current === "entering"
          ? Math.max(30, Math.round(COLLECTION_EXIT_MS * Math.min(1, currentVis)))
          : COLLECTION_EXIT_MS;
      const exitSec = exitMs / 1000;

      collectionPhaseRef.current = "exiting";
      pendingSwapActionRef.current = action;

      const ctrls: Array<{ stop: () => void }> = [
        animate(listBodyOpacityMv, 0, {
          duration: exitSec,
          ease: COLLECTION_EXIT_EASE,
        }),
      ];
      if (prevHasHeader && !nextHasHeader) {
        ctrls.push(
          animate(tableHeaderOpacityMv, 0, {
            duration: exitSec,
            ease: COLLECTION_EXIT_EASE,
          })
        );
      } else if (prevHasHeader && nextHasHeader) {
        tableHeaderOpacityMv.set(1);
      }
      collectionMotionCtrlsRef.current = ctrls;

      clearCollectionSwapTimer();
      collectionSwapTimerRef.current = window.setTimeout(() => {
        collectionSwapTimerRef.current = null;
        setFrozenQueueTracks(null);
        const pending = pendingSwapActionRef.current;
        pendingSwapActionRef.current = null;
        if (
          !pending ||
          pending.type === "category" ||
          pending.type === "sort" ||
          pending.type === "queue-refresh"
        ) {
          recoverCollectionToRest(0.12);
          return;
        }
        if (pending.type === "picker-open") {
          setRenderedCandidateView(true);
          scheduleEnterSweep(!prevExitHadTableHeaderRef.current && nextHasHeader);
          return;
        }
        if (pending.type === "picker-close") {
          setRenderedCandidateView(false);
          setPickerHasDrawer(false);
          setFrozenPickerCandidates(null);
          setPickerFilterType("all");
          setVisualPickerFilterType("all");
          const targetHasHeader = doesCategoryHaveVisibleRowsFresh(
            useLibraryStore.getState().activeCategory
          );
          scheduleEnterSweep(!prevExitHadTableHeaderRef.current && targetHasHeader);
          return;
        }
        setPickerFilterType(pending.target);
        scheduleEnterSweep(!prevExitHadTableHeaderRef.current && nextHasHeader);
      }, exitMs);
    },
    [
      clearCollectionSwapTimer,
      stopCollectionAnimations,
      recoverCollectionToRest,
      scheduleEnterSweep,
      doesCategoryHaveVisibleRowsFresh,
      listBodyOpacityMv,
      tableHeaderOpacityMv,
    ]
  );

  const handleOpenBatchPicker = useCallback(() => {
    const hasAddable = unaddedTracks.length > 0;
    setPickerSearch("");
    setPickerFilterType("all");
    setVisualPickerFilterType("all");
    setBatchSelectedIds(new Set());
    setTransitionState({ x: 0, y: 0, instant: true });
    setFrozenPickerCandidates(null);
    setPickerHasDrawer(hasAddable);
    setIsBatchPickerOpen(true);

    if (
      collectionPhaseRef.current === "exiting" &&
      pendingSwapActionRef.current?.type === "picker-close"
    ) {
      clearCollectionSwapTimer();
      recoverCollectionToRest(0.14);
      return;
    }

    const prevHasHeader = doesCategoryHaveVisibleRowsFresh(activeCategory);
    startPickerBodyExitAndSwap({ type: "picker-open" }, prevHasHeader, hasAddable);
  }, [
    unaddedTracks.length,
    activeCategory,
    clearCollectionSwapTimer,
    recoverCollectionToRest,
    doesCategoryHaveVisibleRowsFresh,
    startPickerBodyExitAndSwap,
  ]);

  const closeBatchPicker = useCallback(() => {
    setTransitionState({ x: 0, y: 0, instant: true });
    setIsBatchPickerOpen(false);
    setBatchSelectedIds(new Set());
    setPickerSearch("");

    if (
      collectionPhaseRef.current === "exiting" &&
      pendingSwapActionRef.current?.type === "picker-open"
    ) {
      clearCollectionSwapTimer();
      setPickerHasDrawer(false);
      setFrozenPickerCandidates(null);
      setPickerFilterType("all");
      setVisualPickerFilterType("all");
      recoverCollectionToRest(0.14);
      return;
    }

    const prevHasHeader = effectiveCandidates.length > 0;
    const nextHasHeader = doesCategoryHaveVisibleRowsFresh(activeCategory);
    startPickerBodyExitAndSwap({ type: "picker-close" }, prevHasHeader, nextHasHeader);
  }, [
    effectiveCandidates.length,
    activeCategory,
    clearCollectionSwapTimer,
    recoverCollectionToRest,
    doesCategoryHaveVisibleRowsFresh,
    startPickerBodyExitAndSwap,
  ]);

  const handleSelectCategory = useCallback(
    (nextCategory: string) => {
      if (isBatchPickerOpen || renderedCandidateView) {
        if (nextCategory === visualCategory) {
          closeBatchPicker();
          return;
        }

        clearCollectionSwapTimer();
        stopCollectionAnimations();
        pendingSwapActionRef.current = null;
        setIsBatchPickerOpen(false);
        setRenderedCandidateView(false);
        setPickerHasDrawer(false);
        setFrozenPickerCandidates(null);
        setBatchSelectedIds(new Set());
        setPickerSearch("");
        setPickerFilterType("all");
        setVisualPickerFilterType("all");
        commitCategorySwitch(nextCategory, true);
        return;
      }

      if (nextCategory === visualCategory) return;
      commitCategorySwitch(nextCategory);
    },
    [
      isBatchPickerOpen,
      renderedCandidateView,
      visualCategory,
      clearCollectionSwapTimer,
      stopCollectionAnimations,
      closeBatchPicker,
      commitCategorySwitch,
    ]
  );

  const handleChangePickerFilter = useCallback(
    (nextFilter: PickerFilterType) => {
      if (nextFilter === visualPickerFilterType) return;
      setVisualPickerFilterType(nextFilter);
      setTransitionState({ x: 0, y: 0, instant: true });

      const prevHasHeader =
        collectionPhaseRef.current === "exiting"
          ? prevExitHadTableHeaderRef.current
          : effectiveCandidates.length > 0;
      const nextHasHeader = hasCandidatesForFilter(nextFilter);

      if (
        collectionPhaseRef.current === "exiting" &&
        pendingSwapActionRef.current?.type === "picker-filter"
      ) {
        if (nextFilter === pickerFilterType) {
          clearCollectionSwapTimer();
          recoverCollectionToRest(0.14);
          return;
        }
        pendingSwapActionRef.current = { type: "picker-filter", target: nextFilter };
        if (prevHasHeader && nextHasHeader) {
          tableHeaderOpacityMv.set(1);
        } else if (prevHasHeader && !nextHasHeader) {
          collectionMotionCtrlsRef.current.push(
            animate(tableHeaderOpacityMv, 0, { duration: 0.05, ease: COLLECTION_EXIT_EASE })
          );
        }
        return;
      }

      startPickerBodyExitAndSwap({ type: "picker-filter", target: nextFilter }, prevHasHeader, nextHasHeader);
    },
    [
      visualPickerFilterType,
      pickerFilterType,
      effectiveCandidates.length,
      hasCandidatesForFilter,
      clearCollectionSwapTimer,
      recoverCollectionToRest,
      startPickerBodyExitAndSwap,
      tableHeaderOpacityMv,
    ]
  );

  const handleConfirmBatchAdd = async () => {
    if (batchSelectedIds.size === 0) return;

    // 确认添加写入 Store 前先冻结当前候选列表，防止 80ms 淡出阶段列表跳变或闪出空提示
    setFrozenPickerCandidates(filteredCandidates);
    try {
      if (isQueueView) {
        const orderedSelected = filteredCandidates.filter((t) => batchSelectedIds.has(t.id));
        const extraSelected =
          orderedSelected.length < batchSelectedIds.size
            ? tracks.filter(
                (t) =>
                  batchSelectedIds.has(t.id) &&
                  !orderedSelected.some((o) => o.id === t.id)
              )
            : [];
        const finalTracks = [...orderedSelected, ...extraSelected];
        const { addedCount } = appendTracksToQueue(finalTracks);
        toast.success(t("library.toast.addedToQueueCount", { count: addedCount }));
        closeBatchPicker();
        return;
      }

      if (isFavoritesView) {
        const ids = Array.from(batchSelectedIds);
        await batchSetFavorites(ids, true);
        toast.success(t("library.toast.addedToFavoritesCount", { count: ids.length }));
        closeBatchPicker();
        return;
      }

      if (!currentPlaylist) {
        setFrozenPickerCandidates(null);
        return;
      }
      const ids = Array.from(batchSelectedIds);
      const count = await addTracksToPlaylist(currentPlaylist.id, ids);
      toast.success(t("library.toast.addedToPlaylistCount", { count, name: currentPlaylist.name }));
      closeBatchPicker();
    } catch {
      setFrozenPickerCandidates(null);
      toast.error(t("library.toast.addTracksFailed"));
    }
  };

  const queueOrderSig = useMemo(
    () => playbackQueue.map((t) => t.id).join(","),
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

    const modeChanged = prevMode !== playMode;
    const queueChanged = prevSig !== queueOrderSig;

    if (
      !modeChanged ||
      !queueChanged ||
      activeCategory !== "queue" ||
      isBatchPickerOpen ||
      renderedCandidateView
    ) {
      return;
    }

    if (collectionPhaseRef.current === "exiting") {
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
    stopCollectionAnimations();
    prevExitHadTableHeaderRef.current = prevHasHeader;

    const currentVis = Math.max(listBodyOpacityMv.get(), 0.25);
    const exitMs =
      collectionPhaseRef.current === "entering"
        ? Math.max(30, Math.round(COLLECTION_EXIT_MS * Math.min(1, currentVis)))
        : COLLECTION_EXIT_MS;
    const exitSec = exitMs / 1000;

    collectionPhaseRef.current = "exiting";
    pendingSwapActionRef.current = { type: "queue-refresh" };

    const ctrls: Array<{ stop: () => void }> = [
      animate(listBodyOpacityMv, 0, {
        duration: exitSec,
        ease: COLLECTION_EXIT_EASE,
      }),
    ];
    if (prevHasHeader && !nextHasHeader) {
      ctrls.push(
        animate(tableHeaderOpacityMv, 0, {
          duration: exitSec,
          ease: COLLECTION_EXIT_EASE,
        })
      );
    } else if (prevHasHeader && nextHasHeader) {
      tableHeaderOpacityMv.set(1);
    }
    collectionMotionCtrlsRef.current = ctrls;

    clearCollectionSwapTimer();
    collectionSwapTimerRef.current = window.setTimeout(() => {
      collectionSwapTimerRef.current = null;
      const pending = pendingSwapActionRef.current;
      pendingSwapActionRef.current = null;
      if (!pending || pending.type !== "queue-refresh") {
        setFrozenQueueTracks(null);
        recoverCollectionToRest(0.12);
        return;
      }
      clearSessionScroll();
      if (normalListScrollRef.current) {
        normalListScrollRef.current.scrollTop = 0;
      }
      setFrozenQueueTracks(null);
      const latest = useLibraryStore.getState();
      const targetHasHeader = Boolean(
        resolveCollectionHeaderMeta(
          "queue",
          latest.tracks,
          latest.playlists,
          latest.playbackQueue,
          latest.recentTracks,
          latest.playlistTracksMap,
          latest.searchQuery
        )?.hasVisibleRows
      );
      scheduleEnterSweep(!prevExitHadTableHeaderRef.current && targetHasHeader, 0);
    }, exitMs);
  }, [
    playMode,
    queueOrderSig,
    playbackQueue,
    activeCategory,
    isBatchPickerOpen,
    renderedCandidateView,
    tracks,
    playlists,
    recentTracks,
    playlistTracksMap,
    searchQuery,
    stopCollectionAnimations,
    clearCollectionSwapTimer,
    recoverCollectionToRest,
    scheduleEnterSweep,
    clearSessionScroll,
    normalListScrollRef,
    listBodyOpacityMv,
    tableHeaderOpacityMv,
  ]);

  // 点击表头列排序或 # 基准排序时复用 Win11 切页动效：冻结旧序原地 80ms 淡出 → 归零切新序 280ms 上浮
  const runSortTransition = useCallback(
    (applySort: () => void, visibleTrackCount: number) => {
      if (renderedCandidateView || visibleTrackCount <= 1) {
        applySort();
        return;
      }

      // 若正在执行分类或批量添加退场，不打断其倒计时，直接提交排序状态
      if (
        collectionPhaseRef.current === "exiting" &&
        pendingSwapActionRef.current?.type !== "sort"
      ) {
        applySort();
        return;
      }

      // 同一次排序退场途中连点：保持冻结旧序与既有 80ms 计时，即时刷新表头箭头与目标排序
      if (
        collectionPhaseRef.current === "exiting" &&
        pendingSwapActionRef.current?.type === "sort"
      ) {
        applySort();
        return;
      }

      const snapshot = frozenSortStateRef.current ?? currentSortState;
      setFrozenSortState(snapshot);
      applySort();

      stopCollectionAnimations();
      const currentVis = Math.max(listBodyOpacityMv.get(), 0.25);
      const exitMs =
        collectionPhaseRef.current === "entering"
          ? Math.max(30, Math.round(COLLECTION_EXIT_MS * Math.min(1, currentVis)))
          : COLLECTION_EXIT_MS;
      const exitSec = exitMs / 1000;

      collectionPhaseRef.current = "exiting";
      pendingSwapActionRef.current = { type: "sort" };

      collectionMotionCtrlsRef.current = [
        animate(listBodyOpacityMv, 0, {
          duration: exitSec,
          ease: COLLECTION_EXIT_EASE,
        }),
      ];

      clearCollectionSwapTimer();
      collectionSwapTimerRef.current = window.setTimeout(() => {
        collectionSwapTimerRef.current = null;
        setFrozenQueueTracks(null);
        const pending = pendingSwapActionRef.current;
        pendingSwapActionRef.current = null;
        if (!pending || pending.type !== "sort") {
          setFrozenSortState(null);
          recoverCollectionToRest(0.12);
          return;
        }
        clearSessionScroll();
        if (normalListScrollRef.current) {
          normalListScrollRef.current.scrollTop = 0;
        }
        setFrozenSortState(null);
        scheduleEnterSweep(false, 0);
      }, exitMs);
    },
    [
      renderedCandidateView,
      currentSortState,
      stopCollectionAnimations,
      clearCollectionSwapTimer,
      recoverCollectionToRest,
      scheduleEnterSweep,
      clearSessionScroll,
      normalListScrollRef,
      listBodyOpacityMv,
    ]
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
  };
}
