import type { StoreApi } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { LyricLine, Track } from "../../types/library";
import { usePlayerStore } from "../usePlayerStore";
import { useSettingsStore } from "../useSettingsStore";
import {
  invalidateTrackCoverCache,
  setCachedTrackCover,
  toThumbCoverUrl,
} from "../../utils/coverCache";
import {
  getLatestPlayRequestId,
  getTrackMediaCache,
  invalidateTrackMediaCache,
  nextPlayRequestId,
  resolveTrackExpectedDurationMs,
  setRemovedCurrentNextTrackId,
  setTrackMediaCache,
} from "./runtime";
import type { LibraryState } from "./types";

export function registerLibraryStoreListeners(store: StoreApi<LibraryState>): void {
  let windowLabel: string;
  try {
    windowLabel = getCurrentWindow().label;
  } catch {
    // 非 Tauri 运行环境仅保留自动连播回调
    usePlayerStore.getState().setOnTrackEnded(() => {
      store.getState().playNextTrack(true);
    });
    return;
  }

  // 悬浮工具栏仅依赖 lyric://playback-state 广播，无需订阅曲库/歌词/封面事件
  if (windowLabel === "lyric-toolbar") {
    return;
  }

  if (windowLabel === "main") {
    usePlayerStore.getState().setOnTrackEnded(() => {
      store.getState().playNextTrack(true);
    });

    listen<string>("player://control-action", (event) => {
      const action = event.payload;
      if (action === "previous") {
        store.getState().playPreviousTrack();
      } else if (action === "next") {
        store.getState().playNextTrack(false);
      } else if (action === "toggle_play") {
        usePlayerStore.getState().togglePlay();
      } else if (action === "toggle_favorite") {
        const track = store.getState().currentTrack;
        if (track) {
          store.getState().toggleFavorite(track.id);
        }
      }
    }).catch(() => {});

    listen<Track>("player://gapless-switched", (event) => {
      const track = event.payload;
      if (!track) return;
      const requestId = nextPlayRequestId();
      setRemovedCurrentNextTrackId(null);

      const expectedDurationMs = resolveTrackExpectedDurationMs(track);

      usePlayerStore.getState().markTrackSessionChanged();
      usePlayerStore.getState().syncPlayerState({
        isPlaying: true,
        positionMs: 0,
        durationMs: expectedDurationMs,
        currentFile: track.file_path,
        abState: "Idle",
      });

      const cached = getTrackMediaCache(track.id);
      if (cached) {
        store.setState((s) => ({
          currentTrack: track,
          currentCoverUrl: cached.cover,
          currentLyrics: cached.lyrics,
          isLyricsLoading: false,
          isCoverLoading: false,
          switchDirection: "next",
          switchSeq: s.switchSeq + 1,
        }));
        store.getState().syncPreloadNextTrack();
      } else {
        store.setState((s) => ({
          currentTrack: track,
          switchDirection: "next",
          switchSeq: s.switchSeq + 1,
        }));
        Promise.all([
          store.getState().fetchCover(track.id),
          invoke<LyricLine[]>("get_track_lyrics", { trackId: track.id }).catch(
            () => [] as LyricLine[]
          ),
        ]).then(([cover, lyrics]) => {
          if (requestId !== getLatestPlayRequestId()) return;
          const nextLyrics = lyrics || [];
          setTrackMediaCache(track.id, { cover, lyrics: nextLyrics });
          store.setState({
            currentCoverUrl: cover,
            currentLyrics: nextLyrics,
            isLyricsLoading: false,
            isCoverLoading: false,
          });
        });
        store.getState().syncPreloadNextTrack();
      }
    }).catch(() => {});

    let lastGaplessPref = useSettingsStore.getState().gaplessPlayback;
    useSettingsStore.subscribe((st) => {
      if (st.gaplessPlayback !== lastGaplessPref) {
        lastGaplessPref = st.gaplessPlayback;
        store.getState().syncPreloadNextTrack();
      }
    });

    listen<number>("library://recent-updated", () => {
      store.getState().fetchRecentTracks();
    }).catch(() => {});

    listen("library://tracks-updated", () => {
      const current = store.getState();
      void current.fetchTracks();
      void current.fetchPlaylists();
      void current.fetchRecentTracks();
    }).catch(() => {});

    listen<number>("lyric://timing-adjusted", (event) => {
      const trackId = event.payload;
      if (typeof trackId !== "number") return;
      invalidateTrackMediaCache(trackId);
      const { currentTrack } = store.getState();
      if (currentTrack?.id === trackId) {
        store.getState().fetchLyrics(trackId);
      }
    }).catch(() => {});

    listen<number>("library://cover-updated", async (event) => {
      const trackId = event.payload;
      if (typeof trackId !== "number") return;
      invalidateTrackMediaCache(trackId);
      invalidateTrackCoverCache(trackId);
      const { currentTrack } = store.getState();
      if (currentTrack?.id === trackId) {
        const cover = await store.getState().fetchCover(trackId);
        if (store.getState().currentTrack?.id === trackId) {
          setCachedTrackCover(trackId, toThumbCoverUrl(cover));
          store.setState({ currentCoverUrl: cover });
          const cached = getTrackMediaCache(trackId);
          setTrackMediaCache(trackId, {
            cover,
            lyrics: cached?.lyrics ?? store.getState().currentLyrics,
          });
        }
      }
    }).catch(() => {});

    return;
  }

  // desktop-lyric 副窗口：切歌瞬间同步清空旧歌词并仅拉取新歌词，不提取无用封面
  let latestLyricFetchSeq = 0;

  listen<Track>("player://track-changed", (event) => {
    const track = event.payload;
    if (!track) return;
    const { currentTrack } = store.getState();
    if (currentTrack?.id !== track.id) {
      const fetchSeq = ++latestLyricFetchSeq;
      store.setState({ currentTrack: track, currentLyrics: [] });
      invoke<LyricLine[]>("get_track_lyrics", { trackId: track.id })
        .catch(() => [] as LyricLine[])
        .then((lyrics) => {
          if (
            fetchSeq === latestLyricFetchSeq &&
            store.getState().currentTrack?.id === track.id
          ) {
            store.setState({ currentLyrics: lyrics || [] });
          }
        });
    }
  }).catch(() => {});

  listen<number>("lyric://timing-adjusted", (event) => {
    const trackId = event.payload;
    if (typeof trackId !== "number") return;
    invalidateTrackMediaCache(trackId);
    const { currentTrack } = store.getState();
    if (currentTrack?.id === trackId) {
      const fetchSeq = ++latestLyricFetchSeq;
      invoke<LyricLine[]>("get_track_lyrics", { trackId })
        .catch(() => [] as LyricLine[])
        .then((lyrics) => {
          if (
            fetchSeq === latestLyricFetchSeq &&
            store.getState().currentTrack?.id === trackId
          ) {
            store.setState({ currentLyrics: lyrics || [] });
          }
        });
    }
  }).catch(() => {});
}
