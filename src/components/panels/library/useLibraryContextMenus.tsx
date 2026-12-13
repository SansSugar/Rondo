import React, { useState, useRef, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { toast } from "../../../stores/useToastStore";
import { Track, Playlist } from "../../../types/library";
import { SwitchDirection } from "../../../stores/library/types";
import { BUILTIN_QUEUE_CONTEXT, localizeTrackMetaField, useTranslation } from "../../../i18n";
import { ContextMenuItem } from "../../common/QuartzContextMenu";

export interface UseLibraryContextMenusParams {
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

export function useLibraryContextMenus({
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

    const items: ContextMenuItem[] = [
      {
        type: "action",
        label: t("library.contextMenu.playAll"),
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <polygon points="5 3 19 12 5 21 5 3" />
          </svg>
        ),
        onClick: () => {
          playPlaylist(pl.id, 0, false);
        },
      },
      {
        type: "action",
        label: t("library.contextMenu.renamePlaylist"),
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
          </svg>
        ),
        onClick: () => {
          setEditingPlaylistId(pl.id);
          setEditingPlaylistName(pl.name);
        },
      },
      {
        type: "action",
        label: t("library.contextMenu.clearPlaylist"),
        danger: true,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="3 6 5 6 21 6" />
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
          </svg>
        ),
        onClick: () => handleClearPlaylist(pl),
      },
      {
        type: "action",
        label: t("library.contextMenu.exportM3u8"),
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
          </svg>
        ),
        onClick: () => handleExportPlaylist(pl),
      },
      { type: "separator" },
      {
        type: "action",
        label: t("library.contextMenu.deletePlaylist"),
        danger: true,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        ),
        onClick: () => handleDeletePlaylist(pl),
      },
    ];

    openContextMenu(e.clientX, e.clientY, items, { sidebarKey: `playlist-${pl.id}` });
  };

  const handleContextMenuQueue = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();

    const items: ContextMenuItem[] = [
      {
        type: "action",
        label: t("library.contextMenu.playAll"),
        disabled: playbackQueue.length === 0,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <polygon points="5 3 19 12 5 21 5 3" />
          </svg>
        ),
        onClick: () => {
          if (playbackQueue.length > 0) {
            playTrack(playbackQueue[0]);
          }
        },
      },
      { type: "separator" },
      {
        type: "action",
        label: t("library.contextMenu.clearQueue"),
        danger: true,
        disabled: playbackQueue.length === 0,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="3 6 5 6 21 6" />
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
          </svg>
        ),
        onClick: () => {
          clearQueue();
          toast.info(t("library.toast.queueCleared"));
        },
      },
    ];

    openContextMenu(e.clientX, e.clientY, items, { sidebarKey: "queue" });
  };

  const handleContextMenuRecent = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();

    const items: ContextMenuItem[] = [
      {
        type: "action",
        label: t("library.contextMenu.playAll"),
        disabled: recentTracks.length === 0,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <polygon points="5 3 19 12 5 21 5 3" />
          </svg>
        ),
        onClick: () => {
          if (recentTracks.length > 0) {
            playTrack(recentTracks[0], recentTracks, BUILTIN_QUEUE_CONTEXT.recent);
          }
        },
      },
      { type: "separator" },
      {
        type: "action",
        label: t("library.contextMenu.clearRecent"),
        danger: true,
        disabled: recentTracks.length === 0,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="3 6 5 6 21 6" />
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
          </svg>
        ),
        onClick: async () => {
          try {
            await clearRecentTracks();
            toast.info(t("library.toast.recentCleared"));
          } catch {
            toast.error(t("library.toast.clearFailed"));
          }
        },
      },
    ];

    openContextMenu(e.clientX, e.clientY, items, { sidebarKey: "recent" });
  };

  const handleContextMenuTrack = (e: React.MouseEvent, track: Track) => {
    e.preventDefault();
    e.stopPropagation();

    if (isBatchSelectMode) {
      const targetIds = batchSelectedTrackIds.has(track.id)
        ? Array.from(batchSelectedTrackIds)
        : handleEnsureTrackBatchSelected(track.id);
      const count = targetIds.length;

      const batchPlaylistSubItems: ContextMenuItem[] = playlists.map((pl) => ({
        type: "action",
        label: pl.name,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="8" y1="6" x2="21" y2="6" /><line x1="8" y1="12" x2="21" y2="12" /><line x1="8" y1="18" x2="21" y2="18" />
          </svg>
        ),
        onClick: async () => {
          try {
            await addTracksToPlaylist(pl.id, targetIds);
            toast.success(t("library.toast.addedToPlaylistCount", { count, name: pl.name }));
            handleExitBatchMode();
          } catch {
            toast.error(t("library.toast.addFailed"));
          }
        },
      }));

      batchPlaylistSubItems.push({ type: "separator" });
      batchPlaylistSubItems.push({
        type: "inline-input",
        triggerLabel: t("library.contextMenu.newPlaylistAndAdd"),
        triggerIcon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
        ),
        placeholder: t("library.contextMenu.newPlaylistPlaceholder"),
        onSubmit: async (newPlaylistName) => {
          try {
            const newId = await createPlaylist(newPlaylistName);
            await addTracksToPlaylist(newId, targetIds);
            toast.success(t("library.toast.createdAndAddedCount", { name: newPlaylistName, count }));
            handleExitBatchMode();
            handleSelectCategory(`playlist-${newId}`);
          } catch {
            toast.error(t("library.toast.playlistCreateFailed"));
          }
        },
      });

      const selectedObjs = filteredTracks.filter((t) => targetIds.includes(t.id));

      const items: ContextMenuItem[] = [
        {
          type: "submenu",
          label: t("library.contextMenu.addToPlaylist"),
          icon: (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          ),
          children: batchPlaylistSubItems,
        },
      ];

      if (isCustomPlaylist && currentPlaylistId !== null) {
        items.push({
          type: "action",
          label: t("library.contextMenu.removeFromPlaylist"),
          danger: true,
          icon: (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          ),
          onClick: async () => {
            try {
              await removeTracksFromPlaylist(currentPlaylistId, targetIds);
              toast.info(t("library.toast.removedFromPlaylistCount", { count }));
              handleExitBatchMode();
            } catch {
              toast.error(t("library.toast.removeFailed"));
            }
          },
        });
      }

      items.push({ type: "separator" });
      if (isQueueView) {
        items.push({
          type: "action",
          label: t("library.contextMenu.removeFromQueue"),
          danger: true,
          icon: (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          ),
          onClick: () => {
            const removed = removeTracksFromQueue(targetIds);
            toast.info(t("library.toast.removedFromQueueCount", { count: removed }));
            handleExitBatchMode();
          },
        });
      } else {
        items.push({
          type: "action",
          label: t("library.contextMenu.addToQueue"),
          icon: (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15V6" />
              <path d="M18.5 18a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z" />
              <path d="M12 12H3" />
              <path d="M16 6H3" />
              <path d="M12 18H3" />
            </svg>
          ),
          onClick: () => {
            const res = appendTracksToQueue(selectedObjs);
            if (res.addedCount > 0) {
              toast.success(t("library.toast.addedToQueueCount", { count: res.addedCount }));
            } else {
              toast.info(t("library.toast.allInQueue"));
            }
            handleExitBatchMode();
          },
        });
      }

      if (isRecentView) {
        items.push({
          type: "action",
          label: t("library.contextMenu.removeFromRecent"),
          danger: true,
          icon: (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          ),
          onClick: async () => {
            try {
              await removeRecentTracks(targetIds);
              toast.info(t("library.toast.removedRecentCount", { count }));
              handleExitBatchMode();
            } catch {
              toast.error(t("library.toast.removeFailed"));
            }
          },
        });
      }

      items.push({ type: "separator" });
      items.push({
        type: "action",
        label: t("library.contextMenu.exitBatchMode"),
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        ),
        onClick: handleExitBatchMode,
      });

      openContextMenu(e.clientX, e.clientY, items, { trackId: track.id });
      return;
    }

    const localizedTrackTitle = localizeTrackMetaField(track.title, "title", locale);

    const playlistSubItems: ContextMenuItem[] = playlists.map((pl) => ({
      type: "action",
      label: pl.name,
      icon: (
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <line x1="8" y1="6" x2="21" y2="6" /><line x1="8" y1="12" x2="21" y2="12" /><line x1="8" y1="18" x2="21" y2="18" />
        </svg>
      ),
      onClick: async () => {
        try {
          await addTracksToPlaylist(pl.id, [track.id]);
          toast.success(t("library.toast.addedToPlaylist", { name: pl.name }));
        } catch {
          toast.error(t("library.toast.addFailed"));
        }
      },
    }));

    playlistSubItems.push({ type: "separator" });
    playlistSubItems.push({
      type: "inline-input",
      triggerLabel: t("library.contextMenu.newPlaylistAndAdd"),
      triggerIcon: (
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <line x1="12" y1="5" x2="12" y2="19" />
          <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
      ),
      placeholder: t("library.contextMenu.newPlaylistPlaceholder"),
      onSubmit: async (newPlaylistName) => {
        try {
          const newId = await createPlaylist(newPlaylistName);
          await addTracksToPlaylist(newId, [track.id]);
          toast.success(t("library.toast.createdAndAdded", { name: newPlaylistName }));
          handleSelectCategory(`playlist-${newId}`);
        } catch {
          toast.error(t("library.toast.playlistCreateFailed"));
        }
      },
    });

    const items: ContextMenuItem[] = [
      {
        type: "submenu",
        label: t("library.contextMenu.addToPlaylist"),
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
        ),
        children: playlistSubItems,
      },
    ];

    if (isCustomPlaylist && currentPlaylistId !== null) {
      items.push({
        type: "action",
        label: t("library.contextMenu.removeFromPlaylist"),
        danger: true,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        ),
        onClick: async () => {
          try {
            await removeTrackFromPlaylist(currentPlaylistId, track.id);
            toast.info(t("library.toast.removedFromPlaylist"));
          } catch {
            toast.error(t("library.toast.removeFailed"));
          }
        },
      });
    }

    items.push({ type: "separator" });
    items.push({
      type: "action",
      label: t("library.contextMenu.playNext"),
      icon: (
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" strokeLinejoin="round">
          <polygon points="5 4 15 12 5 20 5 4" />
          <line x1="19" y1="5" x2="19" y2="19" />
        </svg>
      ),
      onClick: () => {
        const res = insertNextInQueue([track]);
        if (res.skippedCurrentOnly) {
          toast.info(t("library.toast.alreadyPlayingTrack"));
        } else {
          toast.success(t("library.toast.playNextTrack", { title: localizedTrackTitle }));
        }
      },
    });
    if (isQueueView) {
      items.push({
        type: "action",
        label: t("library.contextMenu.removeFromQueue"),
        danger: true,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        ),
        onClick: () => {
          removeTracksFromQueue([track.id]);
          toast.info(t("library.toast.removedFromQueueTrack", { title: localizedTrackTitle }));
        },
      });
    } else {
      items.push({
        type: "action",
        label: t("library.contextMenu.addToQueue"),
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15V6" />
            <path d="M18.5 18a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z" />
            <path d="M12 12H3" />
            <path d="M16 6H3" />
            <path d="M12 18H3" />
          </svg>
        ),
        onClick: () => {
          const res = appendTracksToQueue([track]);
          if (res.addedCount > 0) {
            toast.success(t("library.toast.addedToQueueTrack", { title: localizedTrackTitle }));
          } else {
            toast.info(t("library.toast.alreadyInQueue"));
          }
        },
      });
    }

    items.push({ type: "separator" });
    items.push({
      type: "action",
      label: t("library.contextMenu.batchMode"),
      icon: (
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="9 11 12 14 22 4" />
          <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
        </svg>
      ),
      onClick: () => {
        handleEnterBatchMode(track.id);
      },
    });
    if (isRecentView) {
      items.push({
        type: "action",
        label: t("library.contextMenu.removeFromRecent"),
        danger: true,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        ),
        onClick: async () => {
          try {
            await removeRecentTracks([track.id]);
            toast.info(t("library.toast.removedRecent"));
          } catch {
            toast.error(t("library.toast.removeFailed"));
          }
        },
      });
    }
    items.push({
      type: "action",
      label: t("library.contextMenu.revealInExplorer"),
      icon: (
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
        </svg>
      ),
      onClick: () => {
        invoke("reveal_track_in_explorer", { filePath: track.file_path }).catch((err) => {
          toast.error(t("library.toast.openExplorerFailed", { error: formatBackendMessage(err) }));
        });
      },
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
