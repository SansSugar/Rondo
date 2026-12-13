import { invoke } from "@tauri-apps/api/core";
import type { RecentTrack, Track } from "../../types/library";
import type {
  LibraryBaseOrder,
  LibrarySortConfig,
  LibraryVisualSortField,
} from "../../types/settings";
import { usePlayerStore } from "../usePlayerStore";
import { getLatestPlayRequestId } from "./runtime";
import {
  DEFAULT_LIBRARY_SORT_CONFIG,
  DEFAULT_VIEW_SORT_STATE,
  getViewSortState,
  isSortableCategory,
  sanitizeViewSortState,
} from "../../utils/trackSort";
import type { LibrarySliceCreator, TracksSlice } from "./types";

export const createTracksSlice: LibrarySliceCreator<TracksSlice> = (set, get) => ({
  tracks: [],
  recentTracks: [],
  activeCategory: "all",
  searchQuery: "",
  librarySort: {
    all: { ...DEFAULT_LIBRARY_SORT_CONFIG.all },
    favorites: { ...DEFAULT_LIBRARY_SORT_CONFIG.favorites },
    playlists: {},
  },
  isLoading: false,

  fetchTracks: async () => {
    try {
      const playReqBefore = getLatestPlayRequestId();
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

      let removedCurrentTrack = false;
      set((state) => {
        const cur = state.currentTrack;
        if (cur && !trackById.has(cur.id) && getLatestPlayRequestId() === playReqBefore) {
          removedCurrentTrack = true;
          return {
            tracks,
            playbackQueue: prevQueue.length > 0 ? nextQueue : state.playbackQueue,
            unshuffledQueue: prevUnshuffled.length > 0 ? nextUnshuffled : state.unshuffledQueue,
            currentTrack: null,
            currentLyrics: [],
            currentCoverUrl: null,
            isLoading: false,
          };
        }
        return {
          tracks,
          playbackQueue: prevQueue.length > 0 ? nextQueue : state.playbackQueue,
          unshuffledQueue: prevUnshuffled.length > 0 ? nextUnshuffled : state.unshuffledQueue,
          currentTrack: cur ? trackById.get(cur.id) ?? cur : null,
          isLoading: false,
        };
      });

      if (removedCurrentTrack) {
        void usePlayerStore.getState().stop();
        invoke("update_playback_session", { patch: { clearLastTrack: true } }).catch(() => {});
      }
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
});
