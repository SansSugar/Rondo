import React, { useState, useRef, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { toast } from "../../../stores/useToastStore";
import { Track, Playlist } from "../../../types/library";
import { SwitchDirection } from "../../../stores/library/types";
import { useTranslation } from "../../../i18n";
import { ContextMenuItem } from "../../common/QuartzContextMenu";
import {
  buildBatchTrackContextMenuItems,
  buildPlaylistContextMenuItems,
  buildQueueContextMenuItems,
  buildRecentContextMenuItems,
  buildSingleTrackContextMenuItems,
} from "./contextMenuBuilders";

export interface UseLibraryContextMenusParams {
  tracks: Track[];
  playlists: Playlist[];
  playbackQueue: Track[];
  recentTracks: Track[];
  filteredTracks: Track[];
  isQueueView: boolean;
  isRecentView: boolean;
  isCustomPlaylist: boolean;
  currentPlaylistId: number | null;
  isBatchSelectMode: boolean;
  batchSelectedTrackIds: Set<number>;
  setEditingPlaylistId: (id: number | null) => void;
  setEditingPlaylistName: (name: string) => void;
  handleEnterBatchMode: (trackId: number) => void;
  handleEnsureTrackBatchSelected: (trackId: number) => number[];
  handleExitBatchMode: () => void;
  handleSelectCategory: (cat: string) => void;
  playPlaylist: (playlistId: number, startIndex?: number, shuffle?: boolean) => Promise<void>;
  playTrack: (
    track: Track,
    newQueue?: Track[],
    contextName?: string,
    direction?: SwitchDirection
  ) => Promise<void>;
  createPlaylist: (name: string) => Promise<number>;
  deletePlaylist: (playlistId: number) => Promise<void>;
  clearPlaylist: (playlistId: number) => Promise<void>;
  addTracksToPlaylist: (playlistId: number, trackIds: number[]) => Promise<number>;
  removeTrackFromPlaylist: (playlistId: number, trackId: number) => Promise<void>;
  removeTracksFromPlaylist: (playlistId: number, trackIds: number[]) => Promise<void>;
  insertNextInQueue: (tracks: Track[]) => { insertedCount: number; skippedCurrentOnly: boolean };
  appendTracksToQueue: (tracks: Track[]) => { addedCount: number; skippedCount: number };
  removeTracksFromQueue: (trackIds: number[]) => number;
  clearQueue: () => void;
  removeRecentTracks: (trackIds: number[]) => Promise<void>;
  clearRecentTracks: () => Promise<void>;
}

/**
 * 音乐馆右键上下文菜单状态与分发 Hook（菜单项构建委托给 contextMenuBuilders.tsx）。
 */
export function useLibraryContextMenus({
  tracks,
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
}: UseLibraryContextMenusParams) {
  const { t, locale, formatBackendMessage } = useTranslation();

  const [contextMenuState, setContextMenuState] = useState<{
    open: boolean;
    menuKey: number;
    x: number;
    y: number;
    items: ContextMenuItem[];
  } | null>(null);
  const [contextMenuTrackId, setContextMenuTrackId] = useState<number | null>(null);
  const [contextMenuSidebarKey, setContextMenuSidebarKey] = useState<string | null>(null);
  const contextMenuSeqRef = useRef(0);
  // 点击外部关闭菜单后的短暂窗口内屏蔽浏览器合成的 dblclick：
  // 第 1 次左击已被遮罩消费用于关闭菜单，第 2 次左击仅作为单击播放，不能误触发双击关闭音乐库
  const suppressNextDblClickUntilRef = useRef<number>(0);

  const openContextMenu = useCallback(
    (
      x: number,
      y: number,
      items: ContextMenuItem[],
      target: { trackId?: number | null; sidebarKey?: string | null }
    ) => {
      contextMenuSeqRef.current += 1;
      suppressNextDblClickUntilRef.current = 0;
      setContextMenuTrackId(target.trackId ?? null);
      setContextMenuSidebarKey(target.sidebarKey ?? null);
      setContextMenuState({
        open: true,
        menuKey: contextMenuSeqRef.current,
        x,
        y,
        items,
      });
    },
    []
  );

  const handleDismissContextMenu = useCallback((reason?: "outside-pointer" | "other") => {
    if (reason === "outside-pointer") {
      suppressNextDblClickUntilRef.current = performance.now() + 650;
    }
    setContextMenuState((prev) => (prev ? { ...prev, open: false } : null));
  }, []);

  const handleReleaseContextHighlight = useCallback((releasedKey: number) => {
    if (contextMenuSeqRef.current !== releasedKey) return;
    setContextMenuTrackId(null);
    setContextMenuSidebarKey(null);
  }, []);

  const handleContextMenuExitComplete = useCallback((exitedKey: number) => {
    if (contextMenuSeqRef.current === exitedKey) {
      setContextMenuTrackId(null);
      setContextMenuSidebarKey(null);
    }
    setContextMenuState((prev) => {
      if (!prev || prev.open || prev.menuKey !== exitedKey) {
        return prev;
      }
      return null;
    });
  }, []);

  const handleDeletePlaylist = async (pl: Playlist) => {
    try {
      await deletePlaylist(pl.id);
      toast.success(t("library.toast.playlistDeleted", { name: pl.name }));
    } catch {
      toast.error(t("library.toast.playlistDeleteFailed"));
    }
  };

  const handleExportPlaylist = async (pl: Playlist) => {
    try {
      const path = await invoke<string>("export_playlist_to_m3u8", { playlistId: pl.id });
      toast.success(t("library.toast.exportedM3u8", { path }));
    } catch (err) {
      toast.error(t("library.toast.exportFailed", { error: formatBackendMessage(err) }));
    }
  };

  const handleClearPlaylist = async (pl: Playlist) => {
    try {
      await clearPlaylist(pl.id);
      toast.info(t("library.toast.playlistCleared", { name: pl.name }));
    } catch {
      toast.error(t("library.toast.playlistClearFailed"));
    }
  };

  const handleContextMenuPlaylist = (e: React.MouseEvent, pl: Playlist) => {
    e.preventDefault();
    e.stopPropagation();

    const items = buildPlaylistContextMenuItems({
      pl,
      t,
      playPlaylist,
      setEditingPlaylistId,
      setEditingPlaylistName,
      onClearPlaylist: handleClearPlaylist,
      onExportPlaylist: handleExportPlaylist,
      onDeletePlaylist: handleDeletePlaylist,
    });
    openContextMenu(e.clientX, e.clientY, items, { sidebarKey: `playlist-${pl.id}` });
  };

  const handleContextMenuQueue = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();

    const items = buildQueueContextMenuItems({
      playbackQueue,
      t,
      playTrack,
      clearQueue,
    });
    openContextMenu(e.clientX, e.clientY, items, { sidebarKey: "queue" });
  };

  const handleContextMenuRecent = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();

    const items = buildRecentContextMenuItems({
      recentTracks,
      t,
      playTrack,
      clearRecentTracks,
    });
    openContextMenu(e.clientX, e.clientY, items, { sidebarKey: "recent" });
  };

  const handleContextMenuTrack = (e: React.MouseEvent, track: Track) => {
    e.preventDefault();
    e.stopPropagation();

    if (isBatchSelectMode) {
      const targetIds = batchSelectedTrackIds.has(track.id)
        ? Array.from(batchSelectedTrackIds)
        : handleEnsureTrackBatchSelected(track.id);

      // 优先保持当前视图可见顺序，并从全量曲库/队列/最近播放补齐跨搜索累积勾选的曲目
      const trackMap = new Map<number, Track>();
      for (const item of tracks) trackMap.set(item.id, item);
      for (const item of playbackQueue) trackMap.set(item.id, item);
      for (const item of recentTracks) trackMap.set(item.id, item);
      for (const item of filteredTracks) trackMap.set(item.id, item);

      const targetIdSet = new Set(targetIds);
      const selectedObjs: Track[] = [];
      const seenIds = new Set<number>();
      for (const item of filteredTracks) {
        if (targetIdSet.has(item.id) && !seenIds.has(item.id)) {
          selectedObjs.push(item);
          seenIds.add(item.id);
        }
      }
      for (const id of targetIds) {
        if (!seenIds.has(id)) {
          const found = trackMap.get(id);
          if (found) {
            selectedObjs.push(found);
            seenIds.add(id);
          }
        }
      }

      const items = buildBatchTrackContextMenuItems({
        targetIds,
        selectedObjs,
        playlists,
        isQueueView,
        isRecentView,
        isCustomPlaylist,
        currentPlaylistId,
        t,
        createPlaylist,
        addTracksToPlaylist,
        removeTracksFromPlaylist,
        appendTracksToQueue,
        removeTracksFromQueue,
        removeRecentTracks,
        handleExitBatchMode,
        handleSelectCategory,
      });
      openContextMenu(e.clientX, e.clientY, items, { trackId: track.id });
      return;
    }

    const items = buildSingleTrackContextMenuItems({
      track,
      playlists,
      isQueueView,
      isRecentView,
      isCustomPlaylist,
      currentPlaylistId,
      t,
      locale,
      formatBackendMessage,
      createPlaylist,
      addTracksToPlaylist,
      removeTrackFromPlaylist,
      insertNextInQueue,
      appendTracksToQueue,
      removeTracksFromQueue,
      removeRecentTracks,
      handleEnterBatchMode,
      handleSelectCategory,
    });
    openContextMenu(e.clientX, e.clientY, items, { trackId: track.id });
  };

  return {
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
  };
}
