import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Track, Playlist, LyricLine, RecentTrack } from "../types/library";
import { PlayerSnapshot } from "../types/audio";
import {
  PlayMode,
  PlaybackSessionConfig,
  LibraryBaseOrder,
  LibrarySortConfig,
  LibraryVisualSortField,
} from "../types/settings";
import { usePlayerStore } from "./usePlayerStore";
import { useSettingsStore } from "./useSettingsStore";
import {
  invalidateTrackCoverCache,
  preloadPlaylistsCovers,
  setCachedTrackCover,
  toThumbCoverUrl,
} from "../utils/coverCache";
import {
  DEFAULT_LIBRARY_SORT_CONFIG,
  DEFAULT_VIEW_SORT_STATE,
  getViewSortState,
  isSortableCategory,
  sanitizeViewSortState,
  sortTracksForView,
} from "../utils/trackSort";
import { translate } from "../i18n";

export type { PlayMode };

// 递增切歌版本号，用于阻断异步封面与歌词竞态覆写
let latestPlayRequestId = 0;

// 当用户将当前播放曲目移出播放列表时，暂存原后继曲目 ID 以便自然切歌/下一首平滑续播
let removedCurrentNextTrackId: number | null = null;

// 上次已持久化的播放队列签名，用于跳过同队列切歌时的冗余 IPC 上报
let lastPersistedQueueSig = "";

function computeQueueSignature(
  queue: Track[],
  unshuffledQueue: Track[],
  contextName: string
): string {
  return `${contextName}|${queue.map((t) => t.id).join(",")}|${unshuffledQueue
    .map((t) => t.id)
    .join(",")}`;
}

function dedupeTracksById(list: Track[]): Track[] {
  const seen = new Set<number>();
  const res: Track[] = [];
  for (const t of list) {
    if (!seen.has(t.id)) {
      seen.add(t.id);
      res.push(t);
    }
  }
  return res;
}

/**
 * Fisher-Yates 洗牌：若存在正在播放的曲目且在队列中，固定将其置于索引 0，其余曲目随机排布于后续位置。
 */
function shuffleQueueKeepingCurrent(list: Track[], currentTrackId?: number | null): Track[] {
  const deduped = dedupeTracksById(list);
  if (deduped.length <= 1) return deduped;

  let currentItem: Track | null = null;
  const rest: Track[] = [];
  for (const item of deduped) {
    if (currentTrackId != null && item.id === currentTrackId && !currentItem) {
      currentItem = item;
    } else {
      rest.push(item);
    }
  }

  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }

  return currentItem ? [currentItem, ...rest] : rest;
}

function persistQueueState(
  playbackQueue: Track[],
  unshuffledQueue: Track[],
  contextName: string
) {
  const sig = computeQueueSignature(playbackQueue, unshuffledQueue, contextName);
  if (sig === lastPersistedQueueSig) return;
  lastPersistedQueueSig = sig;
  invoke("update_playback_session", {
    patch: {
      queueTrackIds: playbackQueue.map((t) => t.id),
      unshuffledQueueTrackIds: unshuffledQueue.map((t) => t.id),
      queueContextName: contextName,
    },
  }).catch(() => {});
}

// 按歌单 ID 并发去重映射，防止高速切换或重复刷新时并发拉取同一歌单
const inFlightPlaylistFetches = new Map<number, Promise<Track[]>>();

// 比较曲目列表核心字段与顺序，用于跳过无变更时的 Store 引用重建
function areTrackListsEquivalent(a: Track[] | undefined, b: Track[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].id !== b[i].id ||
      a[i].is_favorite !== b[i].is_favorite ||
      a[i].title !== b[i].title ||
      a[i].duration_ms !== b[i].duration_ms
    ) {
      return false;
    }
  }
  return true;
}

// 模块级 LRU 媒体缓存（容量 32 首），避免重复切歌时重新读取封面与歌词
const MEDIA_CACHE_LIMIT = 32;
const trackMediaCache = new Map<number, { cover: string | null; lyrics: LyricLine[] }>();

/** 失效指定曲目的封面与歌词内存缓存（例如歌词时间轴微调或标签编辑后调用）。 */
export const invalidateTrackMediaCache = (trackId: number) => {
  trackMediaCache.delete(trackId);
  invalidateTrackCoverCache(trackId);
};

export type SwitchDirection = "next" | "prev" | "direct";

export const PLAY_MODE_KEY_MAP: Record<PlayMode, string> = {
  "repeat-all": "playMode.repeatAll",
  "repeat-one": "playMode.repeatOne",
  "shuffle": "playMode.shuffle",
  "sequential": "playMode.sequential",
  "single-stop": "playMode.singleStop",
};

export function getPlayModeLabel(mode: PlayMode, localeOverride?: string): string {
  return translate(PLAY_MODE_KEY_MAP[mode], undefined, localeOverride);
}

interface LibraryState {
  tracks: Track[];
  recentTracks: RecentTrack[];
  playlists: Playlist[];
  playlistTracksMap: Record<number, Track[]>;
  currentPlaylistTracks: Track[];
  playbackQueue: Track[];
  unshuffledQueue: Track[];
  queueContextName: string;
  currentTrack: Track | null;
  currentCoverUrl: string | null;
  currentLyrics: LyricLine[];
  activeCategory: "all" | "favorites" | "queue" | "recent" | string;
  searchQuery: string;
  librarySort: LibrarySortConfig;
  isLoading: boolean;
  isLyricsLoading: boolean;
  isCoverLoading: boolean;
  switchDirection: SwitchDirection;
  switchSeq: number;
  playMode: PlayMode;

  fetchTracks: () => Promise<void>;
  fetchRecentTracks: () => Promise<void>;
  removeRecentTracks: (trackIds: number[]) => Promise<void>;
  clearRecentTracks: () => Promise<void>;
  fetchPlaylists: () => Promise<void>;
  /** 拉取指定歌单曲目列表（按 playlistId 并发去重，内容未变时跳过 Store 更新） */
  fetchPlaylistTracks: (playlistId: number) => Promise<Track[]>;
  scanFolder: (path: string) => Promise<number>;
  toggleFavorite: (trackId: number) => Promise<void>;
  batchSetFavorites: (trackIds: number[], isFavorite: boolean) => Promise<void>;
  createPlaylist: (name: string) => Promise<number>;
  deletePlaylist: (playlistId: number) => Promise<void>;
  renamePlaylist: (playlistId: number, newName: string) => Promise<void>;
  addToPlaylist: (playlistId: number, trackId: number) => Promise<void>;
  addTracksToPlaylist: (playlistId: number, trackIds: number[]) => Promise<number>;
  removeFromPlaylist: (playlistId: number, trackId: number) => Promise<void>;
  removeTrackFromPlaylist: (playlistId: number, trackId: number) => Promise<void>;
  removeTracksFromPlaylist: (playlistId: number, trackIds: number[]) => Promise<void>;
  clearPlaylist: (playlistId: number) => Promise<void>;
  reorderPlaylistTracks: (playlistId: number, trackIds: number[]) => Promise<void>;
  playPlaylist: (playlistId: number, startIndex?: number, shuffle?: boolean) => Promise<void>;
  /** 切换并播放曲目：传入 newQueue 时覆写当前播放队列，否则仅切换曲目并保留原队列 */
  playTrack: (track: Track, newQueue?: Track[], contextName?: string, direction?: SwitchDirection) => Promise<void>;
  /** 将指定曲目按序插队至当前播放曲目之后（去重并刷新无缝预加载） */
  insertNextInQueue: (tracks: Track[]) => { insertedCount: number; skippedCurrentOnly: boolean };
  /** 将指定曲目过滤去重后追加至播放列表末尾 */
  appendTracksToQueue: (tracks: Track[]) => { addedCount: number; skippedCount: number };
  /** 从播放列表移除指定曲目，返回实际移除数量 */
  removeTracksFromQueue: (trackIds: number[]) => number;
  /** 清空当前播放列表 */
  clearQueue: () => void;
  /** 从持久化配置水合各视图排序规则 */
  hydrateSortConfig: (cfg?: Partial<LibrarySortConfig>) => void;
  /** 切换当前视图/歌单数据层 # 基准排序方式（添加时间 ↔ 音轨序号），返回切换后模式 */
  toggleBaseOrderForCategory: (category: string) => LibraryBaseOrder | null;
  /** 循环切换当前视图/歌单显示层表头排序：升序 → 降序 → 恢复默认 */
  cycleVisualSortForCategory: (category: string, field: LibraryVisualSortField) => void;
  fetchCover: (trackId: number) => Promise<string | null>;
  fetchLyrics: (trackId: number) => Promise<void>;
  /** 从后端快照恢复播放进度、当前曲目、封面与歌词（用于窗口冷启动或重载恢复） */
  syncFromSnapshot: () => Promise<void>;
  /** 启动阶段从 `./data/config.json` 恢复播放模式、队列与上次曲目断点 */
  restoreSession: (playback: PlaybackSessionConfig) => Promise<void>;
  /** 接管冷启动命令行传入并已起播的外部曲目队列，避免二次打断音频流 */
  adoptExternalLaunchTracks: (tracks: Track[], playMode?: PlayMode) => Promise<void>;
  /** 计算并同步预加载下一曲至 C 层备用槽位，实现零间隙无缝切换 */
  syncPreloadNextTrack: () => Promise<void>;
  /** 按当前 playMode 切换下一曲；isAutoTrigger 为 true 时遵循 single-stop 与 repeat-one 策略 */
  playNextTrack: (isAutoTrigger?: boolean) => Promise<void>;
  playPreviousTrack: () => Promise<void>;
  setPlayMode: (mode: PlayMode) => void;
  cyclePlayMode: () => PlayMode;
  setActiveCategory: (category: string) => void;
  setSearchQuery: (query: string) => void;
}

export const useLibraryStore = create<LibraryState>((set, get) => ({
  tracks: [],
  recentTracks: [],
  playlists: [],
  playlistTracksMap: {},
  currentPlaylistTracks: [],
  playbackQueue: [],
  unshuffledQueue: [],
  queueContextName: translate("library.categories.all"),
  currentTrack: null,
  currentCoverUrl: null,
  currentLyrics: [],
  activeCategory: "all",
  searchQuery: "",
  librarySort: {
    all: { ...DEFAULT_LIBRARY_SORT_CONFIG.all },
    favorites: { ...DEFAULT_LIBRARY_SORT_CONFIG.favorites },
    playlists: {},
  },
  isLoading: false,
  isLyricsLoading: false,
  isCoverLoading: false,
  switchDirection: "direct",
  switchSeq: 0,
  playMode: "repeat-all",

  fetchTracks: async () => {
    try {
      // 仅首次冷加载且曲库为空时展示加载态，避免二次打开音乐库时表头与列表闪烁重排
      if (get().tracks.length === 0) {
        set({ isLoading: true });
      }
      const tracks = await invoke<Track[]>("get_library_tracks");
      const trackById = new Map<number, Track>();
      for (const t of tracks) {
        trackById.set(t.id, t);
      }

      const prevQueue = get().playbackQueue;
      const prevUnshuffled = get().unshuffledQueue;
      const nextQueue = prevQueue
        .map((t) => trackById.get(t.id))
        .filter((t): t is Track => Boolean(t));
      const nextUnshuffled = prevUnshuffled
        .map((t) => trackById.get(t.id))
        .filter((t): t is Track => Boolean(t));

      set((state) => ({
        tracks,
        playbackQueue: prevQueue.length > 0 ? nextQueue : state.playbackQueue,
        unshuffledQueue: prevUnshuffled.length > 0 ? nextUnshuffled : state.unshuffledQueue,
        currentTrack: state.currentTrack
          ? trackById.get(state.currentTrack.id) ?? state.currentTrack
          : null,
        isLoading: false,
      }));
    } catch (err) {
      console.error("Failed to fetch library tracks:", err);
      set({ isLoading: false });
    }
  },

  fetchRecentTracks: async () => {
    try {
      const recentTracks = await invoke<RecentTrack[]>("get_recent_tracks", { limit: 200 });
      set({ recentTracks });
    } catch (err) {
      console.error("Failed to fetch recent tracks:", err);
    }
  },

  removeRecentTracks: async (trackIds: number[]) => {
    if (trackIds.length === 0) return;
    try {
      await invoke("remove_recent_tracks", { trackIds });
      const removeSet = new Set(trackIds);
      set((state) => ({
        recentTracks: state.recentTracks.filter((t) => !removeSet.has(t.id)),
      }));
    } catch (err) {
      console.error("Failed to remove recent tracks:", err);
      throw err;
    }
  },

  clearRecentTracks: async () => {
    try {
      await invoke("clear_recent_tracks");
      set({ recentTracks: [] });
    } catch (err) {
      console.error("Failed to clear recent tracks:", err);
      throw err;
    }
  },

  fetchPlaylists: async () => {
    try {
      const playlists = await invoke<Playlist[]>("get_library_playlists");
      set({ playlists });

      // 后台预热歌单曲目映射，避免切换歌单时等待 IPC 产生空态闪烁
      Promise.all(
        playlists.map(async (pl) => {
          try {
            const t = await invoke<Track[]>("get_playlist_tracks", { playlistId: pl.id });
            return { id: pl.id, tracks: t };
          } catch {
            return { id: pl.id, tracks: [] };
          }
        })
      ).then((results) => {
        set((state) => {
          const nextMap = { ...state.playlistTracksMap };
          for (const r of results) {
            nextMap[r.id] = r.tracks;
          }
          return { playlistTracksMap: nextMap };
        });
        preloadPlaylistsCovers(results.map((r) => r.tracks));
      });
    } catch (err) {
      console.error("Failed to fetch playlists:", err);
    }
  },

  fetchPlaylistTracks: async (playlistId: number) => {
    const existingPromise = inFlightPlaylistFetches.get(playlistId);
    if (existingPromise) {
      return existingPromise;
    }

    const request = (async () => {
      try {
        const tracks = await invoke<Track[]>("get_playlist_tracks", { playlistId });
        set((state) => {
          const prevCached = state.playlistTracksMap[playlistId];
          const isCurrentPl = state.activeCategory === `playlist-${playlistId}`;
          const cacheUnchanged = areTrackListsEquivalent(prevCached, tracks);
          const currentUnchanged =
            !isCurrentPl || areTrackListsEquivalent(state.currentPlaylistTracks, tracks);

          if (cacheUnchanged && currentUnchanged) {
            return state;
          }

          return {
            currentPlaylistTracks: isCurrentPl ? tracks : state.currentPlaylistTracks,
            playlistTracksMap: cacheUnchanged
              ? state.playlistTracksMap
              : { ...state.playlistTracksMap, [playlistId]: tracks },
          };
        });
        return tracks;
      } catch (err) {
        console.error("Failed to fetch playlist tracks:", err);
        set((state) => {
          const isCurrentPl = state.activeCategory === `playlist-${playlistId}`;
          return {
            currentPlaylistTracks: isCurrentPl ? [] : state.currentPlaylistTracks,
            playlistTracksMap: { ...state.playlistTracksMap, [playlistId]: [] },
          };
        });
        return [];
      } finally {
        inFlightPlaylistFetches.delete(playlistId);
      }
    })();

    inFlightPlaylistFetches.set(playlistId, request);
    return request;
  },

  scanFolder: async (path: string) => {
    try {
      set({ isLoading: true });
      const count = await invoke<number>("scan_library_folder", { folderPath: path });
      await get().fetchTracks();
      await get().fetchPlaylists();
      set({ isLoading: false });
      return count;
    } catch (err) {
      console.error("Failed to scan folder:", err);
      set({ isLoading: false });
      throw err;
    }
  },

  toggleFavorite: async (trackId: number) => {
    try {
      const isFav = await invoke<boolean>("toggle_track_favorite", { trackId });
      const favAddedAt = isFav ? Math.floor(Date.now() / 1000) : null;
      set((state) => {
        const nextPlaylistTracksMap = { ...state.playlistTracksMap };
        for (const plId in nextPlaylistTracksMap) {
          nextPlaylistTracksMap[plId] = nextPlaylistTracksMap[plId].map((t) =>
            t.id === trackId ? { ...t, is_favorite: isFav, favorite_added_at: favAddedAt } : t
          );
        }
        return {
          tracks: state.tracks.map((t) =>
            t.id === trackId ? { ...t, is_favorite: isFav, favorite_added_at: favAddedAt } : t
          ),
          currentPlaylistTracks: state.currentPlaylistTracks.map((t) =>
            t.id === trackId ? { ...t, is_favorite: isFav, favorite_added_at: favAddedAt } : t
          ),
          playbackQueue: state.playbackQueue.map((t) =>
            t.id === trackId ? { ...t, is_favorite: isFav, favorite_added_at: favAddedAt } : t
          ),
          unshuffledQueue: state.unshuffledQueue.map((t) =>
            t.id === trackId ? { ...t, is_favorite: isFav, favorite_added_at: favAddedAt } : t
          ),
          recentTracks: state.recentTracks.map((t) =>
            t.id === trackId ? { ...t, is_favorite: isFav, favorite_added_at: favAddedAt } : t
          ),
          playlistTracksMap: nextPlaylistTracksMap,
          currentTrack:
            state.currentTrack?.id === trackId
              ? { ...state.currentTrack, is_favorite: isFav, favorite_added_at: favAddedAt }
              : state.currentTrack,
        };
      });
    } catch (err) {
      console.error("Failed to toggle favorite:", err);
    }
  },

  batchSetFavorites: async (trackIds: number[], isFavorite: boolean) => {
    if (trackIds.length === 0) return;
    try {
      await invoke("batch_set_tracks_favorite", { trackIds, isFavorite });
      const idSet = new Set(trackIds);
      const favAddedAt = isFavorite ? Math.floor(Date.now() / 1000) : null;
      set((state) => {
        const nextPlaylistTracksMap = { ...state.playlistTracksMap };
        for (const plId in nextPlaylistTracksMap) {
          nextPlaylistTracksMap[plId] = nextPlaylistTracksMap[plId].map((t) =>
            idSet.has(t.id)
              ? { ...t, is_favorite: isFavorite, favorite_added_at: favAddedAt }
              : t
          );
        }
        return {
          tracks: state.tracks.map((t) =>
            idSet.has(t.id)
              ? { ...t, is_favorite: isFavorite, favorite_added_at: favAddedAt }
              : t
          ),
          currentPlaylistTracks: state.currentPlaylistTracks.map((t) =>
            idSet.has(t.id)
              ? { ...t, is_favorite: isFavorite, favorite_added_at: favAddedAt }
              : t
          ),
          playbackQueue: state.playbackQueue.map((t) =>
            idSet.has(t.id)
              ? { ...t, is_favorite: isFavorite, favorite_added_at: favAddedAt }
              : t
          ),
          unshuffledQueue: state.unshuffledQueue.map((t) =>
            idSet.has(t.id)
              ? { ...t, is_favorite: isFavorite, favorite_added_at: favAddedAt }
              : t
          ),
          recentTracks: state.recentTracks.map((t) =>
            idSet.has(t.id)
              ? { ...t, is_favorite: isFavorite, favorite_added_at: favAddedAt }
              : t
          ),
          playlistTracksMap: nextPlaylistTracksMap,
          currentTrack:
            state.currentTrack && idSet.has(state.currentTrack.id)
              ? { ...state.currentTrack, is_favorite: isFavorite, favorite_added_at: favAddedAt }
              : state.currentTrack,
        };
      });
    } catch (err) {
      console.error("Failed to batch set favorites:", err);
      throw err;
    }
  },

  createPlaylist: async (name: string) => {
    try {
      const id = await invoke<number>("create_library_playlist", { name });
      await get().fetchPlaylists();
      return id;
    } catch (err) {
      console.error("Failed to create playlist:", err);
      throw err;
    }
  },

  deletePlaylist: async (playlistId: number) => {
    try {
      await invoke("delete_library_playlist", { playlistId });
      let nextSortConfig: LibrarySortConfig | null = null;
      set((state) => {
        const nextMap = { ...state.playlistTracksMap };
        delete nextMap[playlistId];
        const currentActive = state.activeCategory;
        const plKey = String(playlistId);
        let nextSort = state.librarySort;
        if (plKey in state.librarySort.playlists) {
          const nextPlaylistsSort = { ...state.librarySort.playlists };
          delete nextPlaylistsSort[plKey];
          nextSort = { ...state.librarySort, playlists: nextPlaylistsSort };
          nextSortConfig = nextSort;
        }
        return {
          playlistTracksMap: nextMap,
          librarySort: nextSort,
          activeCategory: currentActive === `playlist-${playlistId}` ? "all" : currentActive,
        };
      });
      if (nextSortConfig) {
        invoke("update_library_sort_config", { sortConfig: nextSortConfig }).catch(() => {});
      }
      await get().fetchPlaylists();
    } catch (err) {
      console.error("Failed to delete playlist:", err);
      throw err;
    }
  },

  renamePlaylist: async (playlistId: number, newName: string) => {
    try {
      await invoke("rename_library_playlist", { playlistId, newName });
      await get().fetchPlaylists();
    } catch (err) {
      console.error("Failed to rename playlist:", err);
      throw err;
    }
  },

  addToPlaylist: async (playlistId: number, trackId: number) => {
    try {
      await invoke("add_track_to_playlist", { playlistId, trackId });
      await get().fetchPlaylists();
      if (get().activeCategory === `playlist-${playlistId}`) {
        await get().fetchPlaylistTracks(playlistId);
      }
    } catch (err) {
      console.error("Failed to add to playlist:", err);
      throw err;
    }
  },

  addTracksToPlaylist: async (playlistId: number, trackIds: number[]) => {
    try {
      const count = await invoke<number>("add_tracks_to_playlist", { playlistId, trackIds });
      await get().fetchPlaylists();
      if (get().activeCategory === `playlist-${playlistId}`) {
        await get().fetchPlaylistTracks(playlistId);
      }
      return count;
    } catch (err) {
      console.error("Failed to add tracks to playlist:", err);
      throw err;
    }
  },

  removeFromPlaylist: async (playlistId: number, trackId: number) => {
    try {
      await invoke("remove_track_from_playlist", { playlistId, trackId });
      await get().fetchPlaylists();
      if (get().activeCategory === `playlist-${playlistId}`) {
        await get().fetchPlaylistTracks(playlistId);
      }
    } catch (err) {
      console.error("Failed to remove from playlist:", err);
      throw err;
    }
  },

  removeTrackFromPlaylist: async (playlistId: number, trackId: number) => {
    await get().removeFromPlaylist(playlistId, trackId);
  },

  removeTracksFromPlaylist: async (playlistId: number, trackIds: number[]) => {
    if (trackIds.length === 0) return;
    try {
      await invoke("remove_tracks_from_playlist", { playlistId, trackIds });
      await get().fetchPlaylists();
      if (get().activeCategory === `playlist-${playlistId}`) {
        await get().fetchPlaylistTracks(playlistId);
      }
    } catch (err) {
      console.error("Failed to remove tracks from playlist:", err);
      throw err;
    }
  },

  clearPlaylist: async (playlistId: number) => {
    try {
      await invoke("clear_playlist_tracks", { playlistId });
      set((state) => ({
        playlistTracksMap: { ...state.playlistTracksMap, [playlistId]: [] },
        currentPlaylistTracks: state.activeCategory === `playlist-${playlistId}` ? [] : state.currentPlaylistTracks,
      }));
      await get().fetchPlaylists();
    } catch (err) {
      console.error("Failed to clear playlist:", err);
      throw err;
    }
  },

  reorderPlaylistTracks: async (playlistId: number, trackIds: number[]) => {
    try {
      await invoke("reorder_playlist_tracks", { playlistId, trackIds });
      if (get().activeCategory === `playlist-${playlistId}`) {
        await get().fetchPlaylistTracks(playlistId);
      }
    } catch (err) {
      console.error("Failed to reorder playlist tracks:", err);
      throw err;
    }
  },

  playPlaylist: async (playlistId: number, startIndex = 0, shuffle = false) => {
    const playlistTracks = await get().fetchPlaylistTracks(playlistId);
    if (playlistTracks.length === 0) return;

    // 严格遵循该歌单当前显示层/基准层排序结果生成播放队列（所见即所得）
    const category = `playlist-${playlistId}`;
    const sortState = getViewSortState(get().librarySort, category);
    const orderedTracks = sortTracksForView(playlistTracks, sortState, category);

    const targetPl = get().playlists.find((p) => p.id === playlistId);
    const queueName = targetPl ? targetPl.name : translate("library.categories.customPlaylist");

    let trackToPlay = orderedTracks[startIndex] || orderedTracks[0];
    if (shuffle) {
      if (orderedTracks.length > 1) {
        const randIdx = Math.floor(Math.random() * orderedTracks.length);
        trackToPlay = orderedTracks[randIdx];
      }
      if (get().playMode !== "shuffle") {
        set({ playMode: "shuffle" });
        invoke("update_playback_session", { patch: { playMode: "shuffle" } }).catch(() => {});
      }
    }

    await get().playTrack(trackToPlay, orderedTracks, queueName);
  },

  playTrack: async (
    track: Track,
    newQueue?: Track[],
    contextName?: string,
    direction: SwitchDirection = "direct"
  ) => {
    const requestId = ++latestPlayRequestId;
    removedCurrentNextTrackId = null;

    try {
      if (newQueue && newQueue.length > 0) {
        const deduped = dedupeTracksById(newQueue);
        const nextPlayback =
          get().playMode === "shuffle"
            ? shuffleQueueKeepingCurrent(deduped, track.id)
            : deduped;
        set({
          playbackQueue: nextPlayback,
          unshuffledQueue: deduped,
          queueContextName: contextName || translate("library.categories.queue"),
        });
      } else if (get().playbackQueue.length === 0) {
        const orderedAll = sortTracksForView(get().tracks, get().librarySort.all, "all");
        const fallbackAll = dedupeTracksById(orderedAll);
        const fallbackBase =
          fallbackAll.length > 0
            ? fallbackAll.some((t) => t.id === track.id)
              ? fallbackAll
              : [track, ...fallbackAll]
            : [track];
        const nextPlayback =
          get().playMode === "shuffle"
            ? shuffleQueueKeepingCurrent(fallbackBase, track.id)
            : fallbackBase;
        set({
          playbackQueue: nextPlayback,
          unshuffledQueue: fallbackBase,
          queueContextName:
            fallbackAll.length > 0
              ? translate("library.categories.all")
              : translate("library.categories.queue"),
        });
      }

      persistQueueState(get().playbackQueue, get().unshuffledQueue, get().queueContextName);

      const expectedDurationMs =
        track.cue_start_ms !== null &&
        track.cue_start_ms !== undefined &&
        track.cue_end_ms !== null &&
        track.cue_end_ms !== undefined
          ? Math.max(0, track.cue_end_ms - track.cue_start_ms)
          : (track.duration_ms ?? 0);

      usePlayerStore.getState().prepareTrackSwitch(expectedDurationMs);

      let nextCover: string | null = null;
      let nextLyrics: LyricLine[] = [];
      const cached = trackMediaCache.get(track.id);

      if (cached) {
        nextCover = cached.cover;
        nextLyrics = cached.lyrics;
      } else {
        // 未命中缓存时仅并发拉取封面与歌词，不阻塞等待音频引擎启动
        const [cover, lyrics] = await Promise.all([
          get().fetchCover(track.id),
          invoke<LyricLine[]>("get_track_lyrics", { trackId: track.id }).catch(() => [] as LyricLine[]),
        ]);
        nextCover = cover;
        nextLyrics = lyrics || [];

        if (trackMediaCache.size >= MEDIA_CACHE_LIMIT) {
          const oldestKey = trackMediaCache.keys().next().value;
          if (oldestKey !== undefined) trackMediaCache.delete(oldestKey);
        }
        trackMediaCache.set(track.id, { cover: nextCover, lyrics: nextLyrics });
      }

      // 若异步拉取期间产生了更新的切歌请求，丢弃过期回调
      if (requestId !== latestPlayRequestId) return;

      // 单次 set 原子提交元数据、封面、歌词与切换序列号，避免标题/封面/歌词分帧更新导致的画面撕裂
      set({
        currentTrack: track,
        currentCoverUrl: nextCover,
        currentLyrics: nextLyrics,
        isLyricsLoading: false,
        isCoverLoading: false,
        switchDirection: direction,
        switchSeq: get().switchSeq + 1,
      });

      // 音频引擎切换与 UI 状态更新解耦并行，避免解码启动阻塞切歌动画
      invoke<PlayerSnapshot>("play_library_track", { trackId: track.id })
        .then((snapshot) => {
          if (requestId !== latestPlayRequestId) return;
          usePlayerStore.getState().syncPlayerState({
            isPlaying: snapshot.is_playing,
            positionMs: snapshot.position_ms,
            durationMs: snapshot.duration_ms,
            volume: snapshot.volume,
            isMuted: snapshot.is_muted,
            currentFile: snapshot.current_file,
            abState: snapshot.ab_state,
          });
          get().syncPreloadNextTrack();
        })
        .catch((err) => {
          console.error("Failed to play library track audio stream:", err);
        });
    } catch (err) {
      console.error("Failed to play library track:", err);
      set({ isLyricsLoading: false, isCoverLoading: false });
    }
  },

  fetchCover: async (trackId: number) => {
    try {
      const uri = await invoke<string | null>("extract_track_cover", { trackId, size: "stage" });
      return uri;
    } catch (err) {
      console.error("Failed to fetch cover:", err);
      return null;
    }
  },

  fetchLyrics: async (trackId: number) => {
    try {
      const lyrics = await invoke<LyricLine[]>("get_track_lyrics", { trackId });
      set({ currentLyrics: lyrics || [] });
      trackMediaCache.set(trackId, {
        cover: get().currentCoverUrl,
        lyrics: lyrics || [],
      });
    } catch (err) {
      console.warn("Failed to fetch lyrics:", err);
      set({ currentLyrics: [] });
    }
  },

  insertNextInQueue: (incomingTracks: Track[]) => {
    const currentId = get().currentTrack?.id ?? null;
    const uniqueIncoming = dedupeTracksById(incomingTracks);
    const toInsert = uniqueIncoming.filter((t) => t.id !== currentId);
    if (toInsert.length === 0) {
      return {
        insertedCount: 0,
        skippedCurrentOnly: uniqueIncoming.length > 0 && currentId !== null,
      };
    }

    const insertIdSet = new Set(toInsert.map((t) => t.id));
    const { playbackQueue, unshuffledQueue, queueContextName } = get();

    const filteredQueue = playbackQueue.filter((t) => !insertIdSet.has(t.id));
    const curIdx = currentId !== null ? filteredQueue.findIndex((t) => t.id === currentId) : -1;
    const insertAt = curIdx >= 0 ? curIdx + 1 : 0;
    const nextQueue = [
      ...filteredQueue.slice(0, insertAt),
      ...toInsert,
      ...filteredQueue.slice(insertAt),
    ];

    const baseUnshuffled = unshuffledQueue.length > 0 ? unshuffledQueue : playbackQueue;
    const filteredUnshuffled = baseUnshuffled.filter((t) => !insertIdSet.has(t.id));
    const unshufCurIdx =
      currentId !== null ? filteredUnshuffled.findIndex((t) => t.id === currentId) : -1;
    const unshufInsertAt =
      unshufCurIdx >= 0 ? unshufCurIdx + 1 : filteredUnshuffled.length;
    const nextUnshuffled = [
      ...filteredUnshuffled.slice(0, unshufInsertAt),
      ...toInsert,
      ...filteredUnshuffled.slice(unshufInsertAt),
    ];

    if (currentId !== null && curIdx === -1) {
      removedCurrentNextTrackId = toInsert[0].id;
    }

    set({ playbackQueue: nextQueue, unshuffledQueue: nextUnshuffled });
    persistQueueState(nextQueue, nextUnshuffled, queueContextName);
    get().syncPreloadNextTrack();

    return { insertedCount: toInsert.length, skippedCurrentOnly: false };
  },

  appendTracksToQueue: (incomingTracks: Track[]) => {
    const uniqueIncoming = dedupeTracksById(incomingTracks);
    if (uniqueIncoming.length === 0) {
      return { addedCount: 0, skippedCount: 0 };
    }

    const { playbackQueue, unshuffledQueue, queueContextName } = get();
    const existingSet = new Set(playbackQueue.map((t) => t.id));
    const toAppend = uniqueIncoming.filter((t) => !existingSet.has(t.id));
    if (toAppend.length === 0) {
      return { addedCount: 0, skippedCount: uniqueIncoming.length };
    }

    const nextQueue = [...playbackQueue, ...toAppend];
    const baseUnshuffled = unshuffledQueue.length > 0 ? unshuffledQueue : playbackQueue;
    const unshufSet = new Set(baseUnshuffled.map((t) => t.id));
    const nextUnshuffled = [
      ...baseUnshuffled,
      ...toAppend.filter((t) => !unshufSet.has(t.id)),
    ];

    set({ playbackQueue: nextQueue, unshuffledQueue: nextUnshuffled });
    persistQueueState(nextQueue, nextUnshuffled, queueContextName);
    get().syncPreloadNextTrack();

    return {
      addedCount: toAppend.length,
      skippedCount: uniqueIncoming.length - toAppend.length,
    };
  },

  removeTracksFromQueue: (trackIds: number[]) => {
    if (trackIds.length === 0) return 0;
    const removeSet = new Set(trackIds);
    const { playbackQueue, unshuffledQueue, currentTrack, queueContextName } = get();

    if (currentTrack && removeSet.has(currentTrack.id)) {
      const curIdx = playbackQueue.findIndex((t) => t.id === currentTrack.id);
      let nextCandidate: number | null = null;
      if (curIdx >= 0 && playbackQueue.length > 0) {
        for (let step = 1; step < playbackQueue.length; step++) {
          const item = playbackQueue[(curIdx + step) % playbackQueue.length];
          if (!removeSet.has(item.id)) {
            nextCandidate = item.id;
            break;
          }
        }
      }
      removedCurrentNextTrackId = nextCandidate;
    }

    const nextQueue = playbackQueue.filter((t) => !removeSet.has(t.id));
    const nextUnshuffled = unshuffledQueue.filter((t) => !removeSet.has(t.id));
    const removedCount = playbackQueue.length - nextQueue.length;

    set({ playbackQueue: nextQueue, unshuffledQueue: nextUnshuffled });
    persistQueueState(nextQueue, nextUnshuffled, queueContextName);
    get().syncPreloadNextTrack();

    return removedCount;
  },

  clearQueue: () => {
    removedCurrentNextTrackId = null;
    set({ playbackQueue: [], unshuffledQueue: [] });
    persistQueueState([], [], get().queueContextName);
    get().syncPreloadNextTrack();
  },

  hydrateSortConfig: (cfg?: Partial<LibrarySortConfig>) => {
    const nextPlaylists: LibrarySortConfig["playlists"] = {};
    if (cfg?.playlists && typeof cfg.playlists === "object") {
      for (const [key, val] of Object.entries(cfg.playlists)) {
        if (/^\d+$/.test(key) && Number(key) > 0) {
          nextPlaylists[key] = sanitizeViewSortState(val);
        }
      }
    }
    set({
      librarySort: {
        all: sanitizeViewSortState(cfg?.all),
        favorites: sanitizeViewSortState(cfg?.favorites),
        playlists: nextPlaylists,
      },
    });
  },

  toggleBaseOrderForCategory: (category: string) => {
    if (!isSortableCategory(category)) return null;
    const currentConfig = get().librarySort;
    const curState = getViewSortState(currentConfig, category) ?? {
      ...DEFAULT_VIEW_SORT_STATE,
    };
    const nextBaseOrder: LibraryBaseOrder =
      curState.baseOrder === "added" ? "track_number" : "added";
    const nextState = {
      baseOrder: nextBaseOrder,
      visualSort: null,
    };

    const nextConfig: LibrarySortConfig =
      category === "all"
        ? { ...currentConfig, all: nextState }
        : category === "favorites"
        ? { ...currentConfig, favorites: nextState }
        : {
            ...currentConfig,
            playlists: {
              ...currentConfig.playlists,
              [category.replace("playlist-", "")]: nextState,
            },
          };

    set({ librarySort: nextConfig });
    invoke("update_library_sort_config", { sortConfig: nextConfig }).catch(() => {});
    return nextBaseOrder;
  },

  cycleVisualSortForCategory: (category: string, field: LibraryVisualSortField) => {
    if (!isSortableCategory(category)) return;
    const currentConfig = get().librarySort;
    const curState = getViewSortState(currentConfig, category) ?? {
      ...DEFAULT_VIEW_SORT_STATE,
    };

    let nextVisualSort = curState.visualSort;
    if (curState.visualSort?.field === field) {
      if (curState.visualSort.direction === "asc") {
        nextVisualSort = { field, direction: "desc" };
      } else {
        // 升序 → 降序 → 恢复默认（清除显示层覆盖，回归数据层 # 基准序）
        nextVisualSort = null;
      }
    } else {
      nextVisualSort = { field, direction: "asc" };
    }

    const nextState = {
      baseOrder: curState.baseOrder,
      visualSort: nextVisualSort,
    };

    const nextConfig: LibrarySortConfig =
      category === "all"
        ? { ...currentConfig, all: nextState }
        : category === "favorites"
        ? { ...currentConfig, favorites: nextState }
        : {
            ...currentConfig,
            playlists: {
              ...currentConfig.playlists,
              [category.replace("playlist-", "")]: nextState,
            },
          };

    set({ librarySort: nextConfig });
    invoke("update_library_sort_config", { sortConfig: nextConfig }).catch(() => {});
  },

  playNextTrack: async (isAutoTrigger = false) => {
    const { tracks, currentTrack, playMode, playbackQueue } = get();
    const effectiveQueue = playbackQueue.length > 0 ? playbackQueue : tracks;
    if (effectiveQueue.length === 0) return;
    if (!currentTrack) {
      await get().playTrack(effectiveQueue[0], undefined, undefined, "next");
      return;
    }

    if (isAutoTrigger && playMode === "single-stop") {
      await usePlayerStore.getState().stop();
      return;
    }

    if (isAutoTrigger && playMode === "repeat-one") {
      await get().playTrack(currentTrack, undefined, undefined, "next");
      return;
    }

    let idx = effectiveQueue.findIndex((t) => t.id === currentTrack.id);
    if (idx === -1 && removedCurrentNextTrackId !== null) {
      const fallbackIdx = effectiveQueue.findIndex((t) => t.id === removedCurrentNextTrackId);
      if (fallbackIdx >= 0) {
        removedCurrentNextTrackId = null;
        await get().playTrack(effectiveQueue[fallbackIdx], undefined, undefined, "next");
        return;
      }
    }

    if (playMode === "sequential") {
      if (idx >= 0 && idx + 1 < effectiveQueue.length) {
        await get().playTrack(effectiveQueue[idx + 1], undefined, undefined, "next");
      } else {
        await usePlayerStore.getState().stop();
      }
      return;
    }

    const nextIdx = idx >= 0 ? (idx + 1) % effectiveQueue.length : 0;
    await get().playTrack(effectiveQueue[nextIdx], undefined, undefined, "next");
  },

  playPreviousTrack: async () => {
    const { tracks, currentTrack, playbackQueue } = get();
    const effectiveQueue = playbackQueue.length > 0 ? playbackQueue : tracks;
    if (effectiveQueue.length === 0) return;
    if (!currentTrack) {
      await get().playTrack(effectiveQueue[0], undefined, undefined, "prev");
      return;
    }

    const idx = effectiveQueue.findIndex((t) => t.id === currentTrack.id);
    const prevIdx = idx >= 0 ? (idx - 1 + effectiveQueue.length) % effectiveQueue.length : 0;
    await get().playTrack(effectiveQueue[prevIdx], undefined, undefined, "prev");
  },

  setPlayMode: (mode: PlayMode) => {
    const prevMode = get().playMode;
    const { playbackQueue, unshuffledQueue, currentTrack, tracks, queueContextName } = get();

    if (mode === "shuffle" && prevMode !== "shuffle") {
      const baseSource =
        unshuffledQueue.length > 0
          ? unshuffledQueue
          : playbackQueue.length > 0
          ? playbackQueue
          : tracks;
      const cleanBase = dedupeTracksById(baseSource);
      const shuffled = shuffleQueueKeepingCurrent(cleanBase, currentTrack?.id ?? null);
      set({
        playMode: mode,
        unshuffledQueue: cleanBase,
        playbackQueue: shuffled,
      });
      lastPersistedQueueSig = computeQueueSignature(shuffled, cleanBase, queueContextName);
      invoke("update_playback_session", {
        patch: {
          playMode: mode,
          queueTrackIds: shuffled.map((t) => t.id),
          unshuffledQueueTrackIds: cleanBase.map((t) => t.id),
          queueContextName,
        },
      }).catch(() => {});
      get().syncPreloadNextTrack();
      return;
    }

    if (prevMode === "shuffle" && mode !== "shuffle") {
      const restored =
        unshuffledQueue.length > 0 ? dedupeTracksById(unshuffledQueue) : playbackQueue;
      set({
        playMode: mode,
        playbackQueue: restored,
      });
      lastPersistedQueueSig = computeQueueSignature(restored, unshuffledQueue, queueContextName);
      invoke("update_playback_session", {
        patch: {
          playMode: mode,
          queueTrackIds: restored.map((t) => t.id),
          unshuffledQueueTrackIds: unshuffledQueue.map((t) => t.id),
          queueContextName,
        },
      }).catch(() => {});
      get().syncPreloadNextTrack();
      return;
    }

    set({ playMode: mode });
    invoke("update_playback_session", { patch: { playMode: mode } }).catch(() => {});
    get().syncPreloadNextTrack();
  },

  cyclePlayMode: () => {
    const modes: PlayMode[] = ["repeat-all", "repeat-one", "shuffle", "sequential", "single-stop"];
    const current = get().playMode;
    const currentIndex = modes.indexOf(current);
    const nextMode = modes[(currentIndex + 1) % modes.length];
    get().setPlayMode(nextMode);
    return nextMode;
  },

  setActiveCategory: (category: string) => {
    if (get().activeCategory === category) return;
    if (category.startsWith("playlist-")) {
      const plId = parseInt(category.replace("playlist-", ""), 10);
      if (!isNaN(plId)) {
        // 优先复用预热缓存，避免频繁切换侧栏时重复触发 SQLite IPC 查询
        const cached = get().playlistTracksMap[plId];
        set({
          activeCategory: category,
          currentPlaylistTracks: cached ?? [],
        });
        if (cached === undefined) {
          get().fetchPlaylistTracks(plId);
        }
        return;
      }
    }
    set({ activeCategory: category });
  },
  setSearchQuery: (query: string) => set({ searchQuery: query }),

  syncFromSnapshot: async () => {
    try {
      const snap = await invoke<PlayerSnapshot>("get_player_snapshot");
      usePlayerStore.getState().syncPlayerState({
        isPlaying: snap.is_playing,
        positionMs: snap.position_ms,
        durationMs: snap.duration_ms,
        volume: snap.volume,
        isMuted: snap.is_muted,
        currentFile: snap.current_file,
        abState: snap.ab_state,
      });

      if (snap.track_id == null) {
        set({ currentTrack: null, currentLyrics: [], currentCoverUrl: null });
        return;
      }

      if (get().tracks.length === 0) {
        await get().fetchTracks();
      }
      const matched = get().tracks.find((t) => t.id === snap.track_id) ?? null;
      if (matched) {
        set({ currentTrack: matched });
      }
      const [lyrics, cover] = await Promise.all([
        invoke<LyricLine[]>("get_track_lyrics", { trackId: snap.track_id }).catch(
          () => [] as LyricLine[]
        ),
        get().fetchCover(snap.track_id),
      ]);
      set({ currentLyrics: lyrics || [], currentCoverUrl: cover });
      trackMediaCache.set(snap.track_id, { cover, lyrics: lyrics || [] });
    } catch (err) {
      console.warn("syncFromSnapshot 失败:", err);
    }
  },

  restoreSession: async (playback: PlaybackSessionConfig) => {
    const allTracks = get().tracks;
    const trackMap = new Map<number, Track>();
    for (const t of allTracks) {
      trackMap.set(t.id, t);
    }

    const resolveIds = (ids?: number[]): Track[] => {
      if (!Array.isArray(ids)) return [];
      const res: Track[] = [];
      for (const id of ids) {
        const found = trackMap.get(id);
        if (found) res.push(found);
      }
      return dedupeTracksById(res);
    };

    const restoredFromIds = resolveIds(playback.queueTrackIds);
    const restoredUnshuffledIds = resolveIds(playback.unshuffledQueueTrackIds);

    const restoredMode: PlayMode = playback.playMode || "repeat-all";
    const defaultOrderedAll = sortTracksForView(allTracks, get().librarySort.all, "all");
    const restoredQueue = restoredFromIds.length > 0 ? restoredFromIds : defaultOrderedAll;
    const restoredUnshuffled =
      restoredUnshuffledIds.length > 0 ? restoredUnshuffledIds : restoredQueue;
    const restoredContext = playback.queueContextName || translate("library.categories.all");

    if (restoredFromIds.length > 0) {
      lastPersistedQueueSig = computeQueueSignature(
        restoredQueue,
        restoredUnshuffled,
        restoredContext
      );
    }

    set({
      playMode: restoredMode,
      playbackQueue: restoredQueue,
      unshuffledQueue: restoredUnshuffled,
      queueContextName: restoredContext,
    });

    await get().syncFromSnapshot();
    await get().syncPreloadNextTrack();
  },

  adoptExternalLaunchTracks: async (tracks: Track[], playMode?: PlayMode) => {
    if (tracks.length === 0) return;
    const contextName = translate("library.categories.externalOpen");
    const deduped = dedupeTracksById(tracks);
    const effectiveMode = playMode || get().playMode || "repeat-all";
    const nextQueue =
      effectiveMode === "shuffle"
        ? shuffleQueueKeepingCurrent(deduped, deduped[0]?.id ?? null)
        : deduped;

    removedCurrentNextTrackId = null;
    lastPersistedQueueSig = computeQueueSignature(nextQueue, deduped, contextName);

    set({
      playMode: effectiveMode,
      playbackQueue: nextQueue,
      unshuffledQueue: deduped,
      queueContextName: contextName,
    });

    invoke("update_playback_session", {
      patch: {
        queueTrackIds: nextQueue.map((t) => t.id),
        unshuffledQueueTrackIds: deduped.map((t) => t.id),
        queueContextName: contextName,
      },
    }).catch(() => {});

    await get().syncFromSnapshot();
    await get().syncPreloadNextTrack();
  },

  syncPreloadNextTrack: async () => {
    if (!useSettingsStore.getState().gaplessPlayback) {
      await invoke("preload_next_library_track", { trackId: null }).catch(() => {});
      return;
    }

    const { tracks, currentTrack, playMode, playbackQueue } = get();
    const effectiveQueue = playbackQueue.length > 0 ? playbackQueue : tracks;
    if (!currentTrack || effectiveQueue.length === 0 || playMode === "single-stop") {
      await invoke("preload_next_library_track", { trackId: null }).catch(() => {});
      return;
    }

    let nextId: number | null = null;
    if (playMode === "repeat-one") {
      nextId = currentTrack.id;
    } else {
      const idx = effectiveQueue.findIndex((t) => t.id === currentTrack.id);
      if (idx === -1 && removedCurrentNextTrackId !== null) {
        const fallback = effectiveQueue.find((t) => t.id === removedCurrentNextTrackId);
        if (fallback) {
          nextId = fallback.id;
        }
      }
      if (nextId === null) {
        if (playMode === "sequential") {
          if (idx >= 0 && idx + 1 < effectiveQueue.length) {
            nextId = effectiveQueue[idx + 1].id;
          }
        } else {
          const nextIdx = idx >= 0 ? (idx + 1) % effectiveQueue.length : 0;
          nextId = effectiveQueue[nextIdx].id;
        }
      }
    }

    await invoke("preload_next_library_track", { trackId: nextId }).catch(() => {});
  },
}));

// 仅主窗口注册自动切歌与远端控制监听，防止歌词副窗口重复触发切歌
try {
  if (getCurrentWindow().label === "main") {
    usePlayerStore.getState().setOnTrackEnded(() => {
      useLibraryStore.getState().playNextTrack(true);
    });

    listen<string>("player://control-action", (event) => {
      const action = event.payload;
      if (action === "previous") {
        useLibraryStore.getState().playPreviousTrack();
      } else if (action === "next") {
        useLibraryStore.getState().playNextTrack(false);
      } else if (action === "toggle_play") {
        usePlayerStore.getState().togglePlay();
      } else if (action === "toggle_favorite") {
        const track = useLibraryStore.getState().currentTrack;
        if (track) {
          useLibraryStore.getState().toggleFavorite(track.id);
        }
      }
    });

    listen<Track>("player://gapless-switched", (event) => {
      const track = event.payload;
      if (!track) return;
      const requestId = ++latestPlayRequestId;
      removedCurrentNextTrackId = null;

      const expectedDurationMs =
        track.cue_start_ms !== null &&
        track.cue_start_ms !== undefined &&
        track.cue_end_ms !== null &&
        track.cue_end_ms !== undefined
          ? Math.max(0, track.cue_end_ms - track.cue_start_ms)
          : (track.duration_ms ?? 0);

      usePlayerStore.getState().syncPlayerState({
        isPlaying: true,
        positionMs: 0,
        durationMs: expectedDurationMs,
        currentFile: track.file_path,
        abState: "Idle",
      });

      const cached = trackMediaCache.get(track.id);
      if (cached) {
        useLibraryStore.setState((s) => ({
          currentTrack: track,
          currentCoverUrl: cached.cover,
          currentLyrics: cached.lyrics,
          isLyricsLoading: false,
          isCoverLoading: false,
          switchDirection: "next",
          switchSeq: s.switchSeq + 1,
        }));
        useLibraryStore.getState().syncPreloadNextTrack();
      } else {
        useLibraryStore.setState((s) => ({
          currentTrack: track,
          switchDirection: "next",
          switchSeq: s.switchSeq + 1,
        }));
        Promise.all([
          useLibraryStore.getState().fetchCover(track.id),
          invoke<LyricLine[]>("get_track_lyrics", { trackId: track.id }).catch(
            () => [] as LyricLine[]
          ),
        ]).then(([cover, lyrics]) => {
          if (requestId !== latestPlayRequestId) return;
          const nextLyrics = lyrics || [];
          if (trackMediaCache.size >= MEDIA_CACHE_LIMIT) {
            const oldestKey = trackMediaCache.keys().next().value;
            if (oldestKey !== undefined) trackMediaCache.delete(oldestKey);
          }
          trackMediaCache.set(track.id, { cover, lyrics: nextLyrics });
          useLibraryStore.setState({
            currentCoverUrl: cover,
            currentLyrics: nextLyrics,
            isLyricsLoading: false,
            isCoverLoading: false,
          });
        });
        useLibraryStore.getState().syncPreloadNextTrack();
      }
    });

    let lastGaplessPref = useSettingsStore.getState().gaplessPlayback;
    useSettingsStore.subscribe((st) => {
      if (st.gaplessPlayback !== lastGaplessPref) {
        lastGaplessPref = st.gaplessPlayback;
        useLibraryStore.getState().syncPreloadNextTrack();
      }
    });

    listen<number>("library://recent-updated", () => {
      useLibraryStore.getState().fetchRecentTracks();
    });

    listen("library://tracks-updated", () => {
      const store = useLibraryStore.getState();
      void store.fetchTracks();
      void store.fetchPlaylists();
      void store.fetchRecentTracks();
    });
  }
} catch {
  usePlayerStore.getState().setOnTrackEnded(() => {
    useLibraryStore.getState().playNextTrack(true);
  });
}

// 跨窗口同步切歌与歌词时间轴微调广播
try {
  listen<Track>("player://track-changed", (event) => {
    const track = event.payload;
    if (!track) return;
    const { currentTrack } = useLibraryStore.getState();
    if (currentTrack?.id !== track.id) {
      useLibraryStore.setState({ currentTrack: track });
      Promise.all([
        invoke<LyricLine[]>("get_track_lyrics", { trackId: track.id }).catch(
          () => [] as LyricLine[]
        ),
        useLibraryStore.getState().fetchCover(track.id),
      ]).then(([lyrics, cover]) => {
        if (useLibraryStore.getState().currentTrack?.id === track.id) {
          useLibraryStore.setState({ currentLyrics: lyrics || [], currentCoverUrl: cover });
          trackMediaCache.set(track.id, { cover, lyrics: lyrics || [] });
        }
      });
    }
  });

  listen<number>("lyric://timing-adjusted", (event) => {
    const trackId = event.payload;
    if (typeof trackId !== "number") return;
    invalidateTrackMediaCache(trackId);
    const { currentTrack } = useLibraryStore.getState();
    if (currentTrack?.id === trackId) {
      useLibraryStore.getState().fetchLyrics(trackId);
    }
  });

  listen<number>("library://cover-updated", async (event) => {
    const trackId = event.payload;
    if (typeof trackId !== "number") return;
    invalidateTrackMediaCache(trackId);
    const { currentTrack } = useLibraryStore.getState();
    if (currentTrack?.id === trackId) {
      const cover = await useLibraryStore.getState().fetchCover(trackId);
      if (useLibraryStore.getState().currentTrack?.id === trackId) {
        setCachedTrackCover(trackId, toThumbCoverUrl(cover));
        useLibraryStore.setState({ currentCoverUrl: cover });
        const cached = trackMediaCache.get(trackId);
        trackMediaCache.set(trackId, {
          cover,
          lyrics: cached?.lyrics ?? useLibraryStore.getState().currentLyrics,
        });
      }
    }
  });
} catch {
  // 忽略非 Tauri 运行环境
}
