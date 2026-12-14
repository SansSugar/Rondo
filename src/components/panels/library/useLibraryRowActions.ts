import React, { useState, useRef, useCallback, MutableRefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { usePlayerStore } from "../../../stores/usePlayerStore";
import { toast } from "../../../stores/useToastStore";
import { Track, Playlist } from "../../../types/library";
import { SwitchDirection } from "../../../stores/library/types";
import { BUILTIN_QUEUE_CONTEXT, useTranslation } from "../../../i18n";

export interface UseLibraryRowActionsParams {
  activeCategory: string;
  isQueueView: boolean;
  isRecentView: boolean;
  isCustomPlaylist: boolean;
  currentPlaylist: Playlist | null;
  sortedSourceTracks: Track[];
  currentTrack: Track | null;
  isBatchSelectMode: boolean;
  suppressNextDblClickUntilRef: MutableRefObject<number>;
  scanFolder: (folderPath: string) => Promise<number>;
  renamePlaylist: (playlistId: number, newName: string) => Promise<void>;
  playTrack: (
    track: Track,
    newQueue?: Track[],
    contextName?: string,
    direction?: SwitchDirection
  ) => Promise<void>;
  togglePlay: () => void;
  handleToggleTrackSelection: (trackId: number, shiftKey?: boolean) => void;
  handleContextMenuTrack: (e: React.MouseEvent, track: Track) => void;
  setCollapseTarget: (target: "dock" | "cover") => void;
  onClose: (collapseTarget?: "dock" | "cover") => void;
}

/**
 * 音乐馆列表行交互、目录导入与歌单重命名动作 Hook：
 * - 普通单击拦截 `e.detail > 1` 防止双击伴生二次 click 引发并发三连发 IPC；
 * - 双击当前在播歌曲不再误反手暂停，仅在暂停态恢复播放后坍缩收起面板。
 */
export function useLibraryRowActions({
  activeCategory,
  isQueueView,
  isRecentView,
  isCustomPlaylist,
  currentPlaylist,
  sortedSourceTracks,
  currentTrack,
  isBatchSelectMode,
  suppressNextDblClickUntilRef,
  scanFolder,
  renamePlaylist,
  playTrack,
  togglePlay,
  handleToggleTrackSelection,
  handleContextMenuTrack,
  setCollapseTarget,
  onClose,
}: UseLibraryRowActionsParams) {
  const { t } = useTranslation();

  const [isAddingFolder, setIsAddingFolder] = useState(false);
  const [editingPlaylistId, setEditingPlaylistId] = useState<number | null>(null);
  const [editingPlaylistName, setEditingPlaylistName] = useState("");
  const isSavingRenameRef = useRef(false);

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

  const handleSaveRename = useCallback(async () => {
    if (isSavingRenameRef.current || editingPlaylistId === null) return;
    isSavingRenameRef.current = true;
    const targetId = editingPlaylistId;
    const trimmed = editingPlaylistName.trim();
    if (!trimmed) {
      setEditingPlaylistId(null);
      isSavingRenameRef.current = false;
      return;
    }
    try {
      await renamePlaylist(targetId, trimmed);
      toast.success(t("library.toast.playlistRenamed"));
    } catch {
      toast.error(t("library.toast.playlistRenameFailed"));
    } finally {
      setEditingPlaylistId(null);
      isSavingRenameRef.current = false;
    }
  }, [editingPlaylistId, editingPlaylistName, renamePlaylist, t]);

  const handleCancelRename = useCallback(() => {
    isSavingRenameRef.current = false;
    setEditingPlaylistId(null);
  }, []);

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
    [setCollapseTarget, playFromCurrentView, onClose]
  );

  const handleSingleClickPlay = useCallback(
    (e: React.MouseEvent, track: Track) => {
      e.stopPropagation();
      if (e.detail > 1) return;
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
        // 屏蔽双击第 2 击伴生 click，避免 100ms 内并发触发 play -> pause -> resume
        if (e.detail > 1) return;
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
          if (!usePlayerStore.getState().isPlaying) {
            togglePlay();
          }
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
      if (e.detail > 1) return;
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

  return {
    isAddingFolder,
    editingPlaylistId,
    setEditingPlaylistId,
    editingPlaylistName,
    setEditingPlaylistName,
    handleAddFolderToLibrary,
    handleSaveRename,
    handleCancelRename,
    handleRowClick,
    handleRowDoubleClick,
    handleRowContextMenu,
    handleToggleCurrentTrack,
    handleSingleClickPlayMemo,
  };
}
