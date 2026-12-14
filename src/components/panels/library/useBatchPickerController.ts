import { useState, useMemo, useCallback, MutableRefObject } from "react";
import { toast } from "../../../stores/useToastStore";
import { Track, Playlist } from "../../../types/library";
import { matchesTrackSearch } from "../../../utils/trackSort";
import { useTranslation } from "../../../i18n";
import { PickerFilterType } from "./BatchAddFilterDrawer";
import { PendingSwapAction } from "./useCollectionSwapMotion";

export interface UseBatchPickerControllerParams {
  tracks: Track[];
  playlistTracksMap: Record<number, Track[]>;
  activeCategory: string;
  isQueueView: boolean;
  isFavoritesView: boolean;
  currentPlaylist: Playlist | null;
  existingTrackIds: Set<number>;
  unaddedTracks: Track[];
  unaddedFavorites: Track[];
  collectionPhaseRef: MutableRefObject<"idle" | "exiting" | "entering">;
  pendingSwapActionRef: MutableRefObject<PendingSwapAction | null>;
  prevExitHadTableHeaderRef: MutableRefObject<boolean>;
  doesCategoryHaveVisibleRowsFresh: (cat: string) => boolean;
  setTransitionInstant: () => void;
  clearFrozenSortState: () => void;
  recoverCollectionToRest: (durationSec?: number) => void;
  updatePendingExitAction: (
    action: PendingSwapAction,
    prevHasHeader: boolean,
    nextHasHeader: boolean
  ) => void;
  beginExitAndCommit: (
    action: PendingSwapAction,
    prevHasHeader: boolean,
    nextHasHeader: boolean,
    animateHeaderExit?: boolean
  ) => void;
  appendTracksToQueue: (tracks: Track[]) => { addedCount: number; skippedCount: number };
  batchSetFavorites: (trackIds: number[], isFavorite: boolean) => Promise<void>;
  addTracksToPlaylist: (playlistId: number, trackIds: number[]) => Promise<number>;
}

/**
 * 批量挑选添加抽屉业务控制器：管理候选过滤、多选状态、抽屉开关与确认添加提交。
 */
export function useBatchPickerController({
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
}: UseBatchPickerControllerParams) {
  const { t } = useTranslation();

  const [isBatchPickerOpen, setIsBatchPickerOpen] = useState(false);
  const [renderedCandidateView, setRenderedCandidateView] = useState(false);
  const [pickerHasDrawer, setPickerHasDrawer] = useState(false);
  const [frozenPickerCandidates, setFrozenPickerCandidates] = useState<Track[] | null>(null);
  const [batchSelectedIds, setBatchSelectedIds] = useState<Set<number>>(new Set());
  const [pickerSearch, setPickerSearch] = useState("");
  const [pickerFilterType, setPickerFilterType] = useState<PickerFilterType>("all");
  const [visualPickerFilterType, setVisualPickerFilterType] = useState<PickerFilterType>("all");

  const resetPickerStateImmediate = useCallback(() => {
    setIsBatchPickerOpen(false);
    setRenderedCandidateView(false);
    setPickerHasDrawer(false);
    setFrozenPickerCandidates(null);
    setBatchSelectedIds(new Set());
    setPickerSearch("");
    setPickerFilterType("all");
    setVisualPickerFilterType("all");
  }, []);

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

  const handleToggleBatchSelect = useCallback((id: number) => {
    setBatchSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const isAllSelectableChecked =
    effectiveCandidates.length > 0 &&
    effectiveCandidates.every((track) => batchSelectedIds.has(track.id));

  const handleToggleSelectAll = useCallback(() => {
    if (effectiveCandidates.length === 0) return;
    setBatchSelectedIds((prev) => {
      const next = new Set(prev);
      if (isAllSelectableChecked) {
        effectiveCandidates.forEach((track) => next.delete(track.id));
      } else {
        effectiveCandidates.forEach((track) => next.add(track.id));
      }
      return next;
    });
  }, [effectiveCandidates, isAllSelectableChecked]);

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
      return baseList.some((track) => matchesTrackSearch(track, q));
    },
    [unaddedTracks, unaddedFavorites, playlistTracksMap, existingTrackIds, pickerSearch]
  );

  const handleOpenBatchPicker = useCallback(() => {
    const hasAddable = unaddedTracks.length > 0;
    setPickerSearch("");
    setPickerFilterType("all");
    setVisualPickerFilterType("all");
    setBatchSelectedIds(new Set());
    setTransitionInstant();
    setFrozenPickerCandidates(null);
    setPickerHasDrawer(hasAddable);
    setIsBatchPickerOpen(true);

    if (
      collectionPhaseRef.current === "exiting" &&
      pendingSwapActionRef.current?.type === "picker-close"
    ) {
      recoverCollectionToRest(0.14);
      return;
    }

    const prevHasHeader = doesCategoryHaveVisibleRowsFresh(activeCategory);
    clearFrozenSortState();
    beginExitAndCommit({ type: "picker-open", nextHasHeader: hasAddable }, prevHasHeader, hasAddable);
  }, [
    unaddedTracks.length,
    activeCategory,
    collectionPhaseRef,
    pendingSwapActionRef,
    doesCategoryHaveVisibleRowsFresh,
    setTransitionInstant,
    clearFrozenSortState,
    recoverCollectionToRest,
    beginExitAndCommit,
  ]);

  const closeBatchPicker = useCallback(() => {
    setTransitionInstant();
    setIsBatchPickerOpen(false);
    setBatchSelectedIds(new Set());
    setPickerSearch("");

    if (
      collectionPhaseRef.current === "exiting" &&
      pendingSwapActionRef.current?.type === "picker-open"
    ) {
      setPickerHasDrawer(false);
      setFrozenPickerCandidates(null);
      setPickerFilterType("all");
      setVisualPickerFilterType("all");
      recoverCollectionToRest(0.14);
      return;
    }

    const prevHasHeader = effectiveCandidates.length > 0;
    const nextHasHeader = doesCategoryHaveVisibleRowsFresh(activeCategory);
    clearFrozenSortState();
    beginExitAndCommit({ type: "picker-close" }, prevHasHeader, nextHasHeader);
  }, [
    effectiveCandidates.length,
    activeCategory,
    collectionPhaseRef,
    pendingSwapActionRef,
    doesCategoryHaveVisibleRowsFresh,
    setTransitionInstant,
    clearFrozenSortState,
    recoverCollectionToRest,
    beginExitAndCommit,
  ]);

  const handleChangePickerFilter = useCallback(
    (nextFilter: PickerFilterType) => {
      if (nextFilter === visualPickerFilterType) return;
      setVisualPickerFilterType(nextFilter);
      setTransitionInstant();

      const prevHasHeader =
        collectionPhaseRef.current === "exiting"
          ? prevExitHadTableHeaderRef.current
          : effectiveCandidates.length > 0;
      const nextHasHeader = hasCandidatesForFilter(nextFilter);

      if (collectionPhaseRef.current === "exiting") {
        if (
          pendingSwapActionRef.current?.type === "picker-filter" &&
          nextFilter === pickerFilterType
        ) {
          recoverCollectionToRest(0.14);
          return;
        }
        updatePendingExitAction(
          { type: "picker-filter", target: nextFilter, nextHasHeader },
          prevHasHeader,
          nextHasHeader
        );
        return;
      }

      clearFrozenSortState();
      beginExitAndCommit(
        { type: "picker-filter", target: nextFilter, nextHasHeader },
        prevHasHeader,
        nextHasHeader
      );
    },
    [
      visualPickerFilterType,
      pickerFilterType,
      effectiveCandidates.length,
      hasCandidatesForFilter,
      collectionPhaseRef,
      pendingSwapActionRef,
      prevExitHadTableHeaderRef,
      setTransitionInstant,
      clearFrozenSortState,
      recoverCollectionToRest,
      updatePendingExitAction,
      beginExitAndCommit,
    ]
  );

  const handleConfirmBatchAdd = useCallback(async () => {
    if (batchSelectedIds.size === 0) return;

    // 确认添加写入 Store 前先冻结当前候选列表，防止 80ms 淡出阶段列表跳变或闪出空提示
    setFrozenPickerCandidates(filteredCandidates);
    try {
      if (isQueueView) {
        const orderedSelected = filteredCandidates.filter((track) =>
          batchSelectedIds.has(track.id)
        );
        const extraSelected =
          orderedSelected.length < batchSelectedIds.size
            ? tracks.filter(
                (track) =>
                  batchSelectedIds.has(track.id) &&
                  !orderedSelected.some((o) => o.id === track.id)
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
  }, [
    batchSelectedIds,
    filteredCandidates,
    isQueueView,
    isFavoritesView,
    currentPlaylist,
    tracks,
    appendTracksToQueue,
    batchSetFavorites,
    addTracksToPlaylist,
    closeBatchPicker,
    t,
  ]);

  return {
    isBatchPickerOpen,
    renderedCandidateView,
    setRenderedCandidateView,
    pickerHasDrawer,
    setPickerHasDrawer,
    setFrozenPickerCandidates,
    batchSelectedIds,
    pickerSearch,
    setPickerSearch,
    pickerFilterType,
    setPickerFilterType,
    visualPickerFilterType,
    setVisualPickerFilterType,
    effectiveCandidates,
    isAllSelectableChecked,
    resetPickerStateImmediate,
    handleToggleBatchSelect,
    handleToggleSelectAll,
    handleOpenBatchPicker,
    closeBatchPicker,
    handleChangePickerFilter,
    handleConfirmBatchAdd,
  };
}
