import type { StoreApi } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { LyricLine, Track } from "../../types/library";
import { usePlayerStore } from "../usePlayerStore";
import { useSettingsStore } from "../useSettingsStore";
import { setCachedTrackCover, toThumbCoverUrl } from "../../utils/coverCache";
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
  // 仅主窗口注册自动切歌与远端控制监听，防止歌词副窗口重复触发切歌
  try {
    if (getCurrentWindow().label === "main") {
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
      });

      listen<Track>("player://gapless-switched", (event) => {
        const track = event.payload;
        if (!track) return;
        const requestId = nextPlayRequestId();
        setRemovedCurrentNextTrackId(null);

        const expectedDurationMs = resolveTrackExpectedDurationMs(track);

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
      });

      let lastGaplessPref = useSettingsStore.getState().gaplessPlayback;
      useSettingsStore.subscribe((st) => {
        if (st.gaplessPlayback !== lastGaplessPref) {
          lastGaplessPref = st.gaplessPlayback;
          store.getState().syncPreloadNextTrack();
        }
      });

      listen<number>("library://recent-updated", () => {
        store.getState().fetchRecentTracks();
      });

      listen("library://tracks-updated", () => {
        const current = store.getState();
        void current.fetchTracks();
        void current.fetchPlaylists();
        void current.fetchRecentTracks();
      });
    }
  } catch {
    usePlayerStore.getState().setOnTrackEnded(() => {
      store.getState().playNextTrack(true);
    });
  }

  // 跨窗口同步切歌与歌词时间轴微调广播
  try {
    listen<Track>("player://track-changed", (event) => {
      const track = event.payload;
      if (!track) return;
      const { currentTrack } = store.getState();
      if (currentTrack?.id !== track.id) {
        store.setState({ currentTrack: track });
        Promise.all([
          invoke<LyricLine[]>("get_track_lyrics", { trackId: track.id }).catch(
            () => [] as LyricLine[]
          ),
          store.getState().fetchCover(track.id),
        ]).then(([lyrics, cover]) => {
          if (store.getState().currentTrack?.id === track.id) {
            store.setState({ currentLyrics: lyrics || [], currentCoverUrl: cover });
            setTrackMediaCache(track.id, { cover, lyrics: lyrics || [] });
          }
        });
      }
    });

    listen<number>("lyric://timing-adjusted", (event) => {
      const trackId = event.payload;
      if (typeof trackId !== "number") return;
      invalidateTrackMediaCache(trackId);
      const { currentTrack } = store.getState();
      if (currentTrack?.id === trackId) {
        store.getState().fetchLyrics(trackId);
      }
    });

    listen<number>("library://cover-updated", async (event) => {
      const trackId = event.payload;
      if (typeof trackId !== "number") return;
      invalidateTrackMediaCache(trackId);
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
    });
  } catch {
    // 忽略非 Tauri 运行环境
  }
}
