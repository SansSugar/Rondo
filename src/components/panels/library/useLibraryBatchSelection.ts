import { useState, useEffect, useRef, useCallback } from "react";
import { Track } from "../../../types/library";

export interface UseLibraryBatchSelectionParams {
  activeCategory: string;
  isBatchPickerOpen: boolean;
  filteredTracks: Track[];
  closeBatchPicker: () => void;
}

/**
 * 音乐馆列表批量多选状态 Hook：管理 Shift 连续区间锚点、表头全选以及 Escape / Ctrl+A 快捷键（含 IME 组合态保护）。
 */
export function useLibraryBatchSelection({
  activeCategory,
  isBatchPickerOpen,
  filteredTracks,
  closeBatchPicker,
}: UseLibraryBatchSelectionParams) {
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

  const handleToggleTrackSelection = useCallback(
    (trackId: number, shiftKey = false) => {
      const anchor = batchAnchorRef.current;
      if (shiftKey && anchor !== null) {
        const anchorIndex = filteredTracks.findIndex((track) => track.id === anchor.trackId);
        const currIndex = filteredTracks.findIndex((track) => track.id === trackId);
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
    },
    [filteredTracks, batchSelectedTrackIds, isBatchSelectMode]
  );

  const isAllBatchChecked =
    filteredTracks.length > 0 &&
    filteredTracks.every((track) => batchSelectedTrackIds.has(track.id));
  const isBatchIndeterminate = batchSelectedTrackIds.size > 0 && !isAllBatchChecked;

  const handleToggleAllBatchTracks = useCallback(() => {
    if (filteredTracks.length === 0) return;
    if (isAllBatchChecked) {
      setBatchSelectedTrackIds(new Set());
    } else {
      setBatchSelectedTrackIds(new Set(filteredTracks.map((track) => track.id)));
    }
    batchAnchorRef.current = null;
    if (!isBatchSelectMode) {
      setIsBatchSelectMode(true);
    }
  }, [filteredTracks, isAllBatchChecked, isBatchSelectMode]);

  // 快捷键：Escape 退出批量选择或添加歌曲模式，非输入框聚焦且列表非空时 Ctrl/Cmd+A 全选
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;

      const activeEl = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
      const activeTag = (activeEl?.tagName || "").toLowerCase();
      const isTextInputFocused = activeTag === "input" || activeTag === "textarea";

      if (e.key === "Escape" && isBatchSelectMode) {
        if (isTextInputFocused && activeEl?.value) return;
        e.stopPropagation();
        handleExitBatchMode();
      } else if (e.key === "Escape" && isBatchPickerOpen) {
        // 候选搜索框非空时优先由输入框本身清空文本，避免误关整个添加抽屉
        if (isTextInputFocused && activeEl?.value) return;
        e.stopPropagation();
        closeBatchPicker();
      } else if (
        (e.ctrlKey || e.metaKey) &&
        (e.key === "a" || e.key === "A") &&
        !isBatchPickerOpen
      ) {
        if (isTextInputFocused || filteredTracks.length === 0) {
          return;
        }
        e.preventDefault();
        setIsBatchSelectMode(true);
        setBatchSelectedTrackIds(new Set(filteredTracks.map((track) => track.id)));
        batchAnchorRef.current = null;
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    isBatchSelectMode,
    isBatchPickerOpen,
    filteredTracks,
    handleExitBatchMode,
    closeBatchPicker,
  ]);

  return {
    isBatchSelectMode,
    batchSelectedTrackIds,
    isAllBatchChecked,
    isBatchIndeterminate,
    handleExitBatchMode,
    handleEnterBatchMode,
    handleEnsureTrackBatchSelected,
    handleToggleTrackSelection,
    handleToggleAllBatchTracks,
  };
}
