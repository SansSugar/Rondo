import { invoke } from "@tauri-apps/api/core";
import { toast } from "../../../stores/useToastStore";
import { Track, Playlist } from "../../../types/library";
import { SwitchDirection } from "../../../stores/library/types";
import { BUILTIN_QUEUE_CONTEXT, localizeTrackMetaField } from "../../../i18n";
import { ContextMenuItem } from "../../common/QuartzContextMenu";

type TranslateFn = (key: string, params?: Record<string, string | number>) => string;
type FormatBackendMsgFn = (err: unknown) => string;

const ICON_PLAY = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <polygon points="5 3 19 12 5 21 5 3" />
  </svg>
);

const ICON_TRASH = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="3 6 5 6 21 6" />
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
  </svg>
);

const ICON_PLUS = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <line x1="12" y1="5" x2="12" y2="19" />
    <line x1="5" y1="12" x2="19" y2="12" />
  </svg>
);

const ICON_CLOSE = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <line x1="18" y1="6" x2="6" y2="18" />
    <line x1="6" y1="6" x2="18" y2="18" />
  </svg>
);

const ICON_PLAYLIST_LINES = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <line x1="8" y1="6" x2="21" y2="6" />
    <line x1="8" y1="12" x2="21" y2="12" />
    <line x1="8" y1="18" x2="21" y2="18" />
  </svg>
);

const ICON_QUEUE_ADD = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 15V6" />
    <path d="M18.5 18a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z" />
    <path d="M12 12H3" />
    <path d="M16 6H3" />
    <path d="M12 18H3" />
  </svg>
);

export function buildPlaylistContextMenuItems(params: {
  pl: Playlist;
  t: TranslateFn;
  playPlaylist: (playlistId: number, startIndex?: number, shuffle?: boolean) => Promise<void>;
  setEditingPlaylistId: (id: number | null) => void;
  setEditingPlaylistName: (name: string) => void;
  onClearPlaylist: (pl: Playlist) => void;
  onExportPlaylist: (pl: Playlist) => void;
  onDeletePlaylist: (pl: Playlist) => void;
}): ContextMenuItem[] {
  const {
    pl,
    t,
    playPlaylist,
    setEditingPlaylistId,
    setEditingPlaylistName,
    onClearPlaylist,
    onExportPlaylist,
    onDeletePlaylist,
  } = params;
  const isEmpty = pl.track_count === 0;

  return [
    {
      type: "action",
      label: t("library.contextMenu.playAll"),
      disabled: isEmpty,
      icon: ICON_PLAY,
      onClick: () => {
        if (!isEmpty) {
          playPlaylist(pl.id, 0, false);
        }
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
      disabled: isEmpty,
      icon: ICON_TRASH,
      onClick: () => onClearPlaylist(pl),
    },
    {
      type: "action",
      label: t("library.contextMenu.exportM3u8"),
      disabled: isEmpty,
      icon: (
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
      ),
      onClick: () => onExportPlaylist(pl),
    },
    { type: "separator" },
    {
      type: "action",
      label: t("library.contextMenu.deletePlaylist"),
      danger: true,
      icon: ICON_CLOSE,
      onClick: () => onDeletePlaylist(pl),
    },
  ];
}

export function buildQueueContextMenuItems(params: {
  playbackQueue: Track[];
  t: TranslateFn;
  playTrack: (
    track: Track,
    newQueue?: Track[],
    contextName?: string,
    direction?: SwitchDirection
  ) => Promise<void>;
  clearQueue: () => void;
}): ContextMenuItem[] {
  const { playbackQueue, t, playTrack, clearQueue } = params;
  return [
    {
      type: "action",
      label: t("library.contextMenu.playAll"),
      disabled: playbackQueue.length === 0,
      icon: ICON_PLAY,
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
      icon: ICON_TRASH,
      onClick: () => {
        clearQueue();
        toast.info(t("library.toast.queueCleared"));
      },
    },
  ];
}

export function buildRecentContextMenuItems(params: {
  recentTracks: Track[];
  t: TranslateFn;
  playTrack: (
    track: Track,
    newQueue?: Track[],
    contextName?: string,
    direction?: SwitchDirection
  ) => Promise<void>;
  clearRecentTracks: () => Promise<void>;
}): ContextMenuItem[] {
  const { recentTracks, t, playTrack, clearRecentTracks } = params;
  return [
    {
      type: "action",
      label: t("library.contextMenu.playAll"),
      disabled: recentTracks.length === 0,
      icon: ICON_PLAY,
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
      icon: ICON_TRASH,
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
}

export function buildBatchTrackContextMenuItems(params: {
  targetIds: number[];
  selectedObjs: Track[];
  playlists: Playlist[];
  isQueueView: boolean;
  isRecentView: boolean;
  isCustomPlaylist: boolean;
  currentPlaylistId: number | null;
  t: TranslateFn;
  createPlaylist: (name: string) => Promise<number>;
  addTracksToPlaylist: (playlistId: number, trackIds: number[]) => Promise<number>;
  removeTracksFromPlaylist: (playlistId: number, trackIds: number[]) => Promise<void>;
  appendTracksToQueue: (tracks: Track[]) => { addedCount: number; skippedCount: number };
  removeTracksFromQueue: (trackIds: number[]) => number;
  removeRecentTracks: (trackIds: number[]) => Promise<void>;
  handleExitBatchMode: () => void;
  handleSelectCategory: (cat: string) => void;
}): ContextMenuItem[] {
  const {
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
  } = params;

  const count = targetIds.length;

  const batchPlaylistSubItems: ContextMenuItem[] = playlists.map((pl) => ({
    type: "action",
    label: pl.name,
    icon: ICON_PLAYLIST_LINES,
    onClick: async () => {
      try {
        const addedCount = await addTracksToPlaylist(pl.id, targetIds);
        if (addedCount > 0) {
          toast.success(
            t("library.toast.addedToPlaylistCount", { count: addedCount, name: pl.name })
          );
        } else {
          toast.info(t("library.toast.allInPlaylist", { name: pl.name }));
        }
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
    triggerIcon: ICON_PLUS,
    placeholder: t("library.contextMenu.newPlaylistPlaceholder"),
    onSubmit: async (newPlaylistName) => {
      try {
        const newId = await createPlaylist(newPlaylistName);
        const addedCount = await addTracksToPlaylist(newId, targetIds);
        toast.success(
          t("library.toast.createdAndAddedCount", {
            name: newPlaylistName,
            count: addedCount || count,
          })
        );
        handleExitBatchMode();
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
      icon: ICON_PLUS,
      children: batchPlaylistSubItems,
    },
  ];

  if (isCustomPlaylist && currentPlaylistId !== null) {
    items.push({
      type: "action",
      label: t("library.contextMenu.removeFromPlaylist"),
      danger: true,
      icon: ICON_CLOSE,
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
      icon: ICON_CLOSE,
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
      icon: ICON_QUEUE_ADD,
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
      icon: ICON_CLOSE,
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
    icon: ICON_CLOSE,
    onClick: handleExitBatchMode,
  });

  return items;
}

export function buildSingleTrackContextMenuItems(params: {
  track: Track;
  playlists: Playlist[];
  isQueueView: boolean;
  isRecentView: boolean;
  isCustomPlaylist: boolean;
  currentPlaylistId: number | null;
  t: TranslateFn;
  locale: string;
  formatBackendMessage: FormatBackendMsgFn;
  createPlaylist: (name: string) => Promise<number>;
  addTracksToPlaylist: (playlistId: number, trackIds: number[]) => Promise<number>;
  removeTrackFromPlaylist: (playlistId: number, trackId: number) => Promise<void>;
  insertNextInQueue: (tracks: Track[]) => { insertedCount: number; skippedCurrentOnly: boolean };
  appendTracksToQueue: (tracks: Track[]) => { addedCount: number; skippedCount: number };
  removeTracksFromQueue: (trackIds: number[]) => number;
  removeRecentTracks: (trackIds: number[]) => Promise<void>;
  handleEnterBatchMode: (trackId: number) => void;
  handleSelectCategory: (cat: string) => void;
}): ContextMenuItem[] {
  const {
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
  } = params;

  const localizedTrackTitle = localizeTrackMetaField(track.title, "title", locale);

  const playlistSubItems: ContextMenuItem[] = playlists.map((pl) => ({
    type: "action",
    label: pl.name,
    icon: ICON_PLAYLIST_LINES,
    onClick: async () => {
      try {
        const addedCount = await addTracksToPlaylist(pl.id, [track.id]);
        if (addedCount > 0) {
          toast.success(t("library.toast.addedToPlaylist", { name: pl.name }));
        } else {
          toast.info(t("library.toast.alreadyInPlaylist", { name: pl.name }));
        }
      } catch {
        toast.error(t("library.toast.addFailed"));
      }
    },
  }));

  playlistSubItems.push({ type: "separator" });
  playlistSubItems.push({
    type: "inline-input",
    triggerLabel: t("library.contextMenu.newPlaylistAndAdd"),
    triggerIcon: ICON_PLUS,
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
      icon: ICON_PLUS,
      children: playlistSubItems,
    },
  ];

  if (isCustomPlaylist && currentPlaylistId !== null) {
    items.push({
      type: "action",
      label: t("library.contextMenu.removeFromPlaylist"),
      danger: true,
      icon: ICON_CLOSE,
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
      icon: ICON_CLOSE,
      onClick: () => {
        removeTracksFromQueue([track.id]);
        toast.info(t("library.toast.removedFromQueueTrack", { title: localizedTrackTitle }));
      },
    });
  } else {
    items.push({
      type: "action",
      label: t("library.contextMenu.addToQueue"),
      icon: ICON_QUEUE_ADD,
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
      icon: ICON_CLOSE,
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

  return items;
}
