import { invoke } from "@tauri-apps/api/core";
import type { Playlist, Track } from "../../types/library";
import type { LibrarySortConfig } from "../../types/settings";
import { preloadPlaylistsCovers } from "../../utils/coverCache";
import { getViewSortState, sortTracksForView } from "../../utils/trackSort";
import { BUILTIN_QUEUE_CONTEXT } from "../../i18n";
import type { LibrarySliceCreator, PlaylistsSlice } from "./types";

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

export const createPlaylistsSlice: LibrarySliceCreator<PlaylistsSlice> = (set, get) => ({
  playlists: [],
  playlistTracksMap: {},
  currentPlaylistTracks: [],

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
        const sortConfig = get().librarySort;
        preloadPlaylistsCovers(
          results.map((r) => {
            const category = `playlist-${r.id}`;
            const baseOrder = getViewSortState(sortConfig, category)?.baseOrder ?? "added";
            return sortTracksForView(r.tracks, { baseOrder, visualSort: null }, category);
          })
        );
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
        currentPlaylistTracks:
          state.activeCategory === `playlist-${playlistId}` ? [] : state.currentPlaylistTracks,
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
    const queueName = targetPl ? targetPl.name : BUILTIN_QUEUE_CONTEXT.customPlaylist;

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
});
