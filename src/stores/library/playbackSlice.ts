import { invoke } from "@tauri-apps/api/core";
import type { LyricLine, Track } from "../../types/library";
import type { PlayerSnapshot } from "../../types/audio";
import { usePlayerStore } from "../usePlayerStore";
import { toast } from "../useToastStore";
import { sortTracksForView } from "../../utils/trackSort";
import { requestTrackVocalCurve } from "../../utils/lyric/vocalCurveClient";
import {
  BUILTIN_QUEUE_CONTEXT,
  normalizeQueueContextKey,
  translateBackendMessage,
} from "../../i18n";
import {
  dedupeTracksById,
  getLatestPlayRequestId,
  getRemovedCurrentNextTrackId,
  getTrackMediaCache,
  nextPlayRequestId,
  persistQueueState,
  resolveTrackExpectedDurationMs,
  setRemovedCurrentNextTrackId,
  setTrackMediaCache,
  shuffleQueueKeepingCurrent,
} from "./runtime";
import type { LibrarySliceCreator, PlaybackSlice, SwitchDirection } from "./types";

const MAX_AUTO_SKIP_FAILURES = 3;
let consecutiveAutoPlayFailures = 0;

export const createPlaybackSlice: LibrarySliceCreator<PlaybackSlice> = (set, get) => ({
  currentTrack: null,
  currentCoverUrl: null,
  currentLyrics: [],
  isLyricsLoading: false,
  isCoverLoading: false,
  switchDirection: "direct",
  switchSeq: 0,

  playTrack: async (
    track: Track,
    newQueue?: Track[],
    contextName?: string,
    direction: SwitchDirection = "direct",
    options?: { isAutoTrigger?: boolean }
  ) => {
    const requestId = nextPlayRequestId();
    const isAutoTrigger = Boolean(options?.isAutoTrigger);
    if (!isAutoTrigger) {
      consecutiveAutoPlayFailures = 0;
    }
    setRemovedCurrentNextTrackId(null);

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
          queueContextName: contextName
            ? normalizeQueueContextKey(contextName)
            : BUILTIN_QUEUE_CONTEXT.queue,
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
              ? BUILTIN_QUEUE_CONTEXT.all
              : BUILTIN_QUEUE_CONTEXT.queue,
        });
      }

      persistQueueState(get().playbackQueue, get().unshuffledQueue, get().queueContextName);

      const expectedDurationMs = resolveTrackExpectedDurationMs(track);
      usePlayerStore.getState().prepareTrackSwitch(expectedDurationMs, track.id);
      // 切歌第 0ms 即与封面/歌词/音频并行触发人声曲线查缓存与推理，不等舞台渲染与防抖
      requestTrackVocalCurve(track.id, true);

      let nextCover: string | null = null;
      let nextLyrics: LyricLine[] = [];
      const cached = getTrackMediaCache(track.id);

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

        setTrackMediaCache(track.id, { cover: nextCover, lyrics: nextLyrics });
      }

      // 若异步拉取期间产生了更新的切歌请求，丢弃过期回调
      if (requestId !== getLatestPlayRequestId()) return;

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
      invoke<PlayerSnapshot | null>("play_library_track", {
        trackId: track.id,
        requestSeq: requestId,
      })
        .then((snapshot) => {
          if (!snapshot || requestId !== getLatestPlayRequestId()) return;
          consecutiveAutoPlayFailures = 0;
          usePlayerStore.getState().releaseTrackSwitchLock();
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
          if (requestId !== getLatestPlayRequestId()) return;

          usePlayerStore.getState().releaseTrackSwitchLock();
          usePlayerStore.getState().syncPlayerState({
            isPlaying: false,
            positionMs: 0,
          });

          const { playMode, playbackQueue, tracks } = get();
          const effectiveQueue = playbackQueue.length > 0 ? playbackQueue : tracks;
          const canAutoSkip =
            isAutoTrigger &&
            playMode !== "repeat-one" &&
            playMode !== "single-stop" &&
            effectiveQueue.length > 1 &&
            consecutiveAutoPlayFailures < MAX_AUTO_SKIP_FAILURES;

          if (canAutoSkip) {
            consecutiveAutoPlayFailures += 1;
            void get().playNextTrack(true);
            return;
          }

          consecutiveAutoPlayFailures = 0;
          const msg = translateBackendMessage(err, "errors.audioInitFailed");
          if (msg) {
            toast.error(msg);
          }
        });
    } catch (err) {
      console.error("Failed to play library track:", err);
      set({ isLyricsLoading: false, isCoverLoading: false });
      if (requestId === getLatestPlayRequestId()) {
        usePlayerStore.getState().releaseTrackSwitchLock();
        usePlayerStore.getState().syncPlayerState({ isPlaying: false, positionMs: 0 });
      }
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
      setTrackMediaCache(trackId, {
        cover: get().currentCoverUrl,
        lyrics: lyrics || [],
      });
    } catch (err) {
      console.warn("Failed to fetch lyrics:", err);
      set({ currentLyrics: [] });
    }
  },

  playNextTrack: async (isAutoTrigger = false) => {
    const { tracks, currentTrack, playMode, playbackQueue } = get();
    const effectiveQueue = playbackQueue.length > 0 ? playbackQueue : tracks;
    if (effectiveQueue.length === 0) return;
    const playOpts = { isAutoTrigger };
    if (!currentTrack) {
      await get().playTrack(effectiveQueue[0], undefined, undefined, "next", playOpts);
      return;
    }

    if (isAutoTrigger && playMode === "single-stop") {
      await usePlayerStore.getState().stop();
      return;
    }

    if (isAutoTrigger && playMode === "repeat-one") {
      await get().playTrack(currentTrack, undefined, undefined, "next", playOpts);
      return;
    }

    const idx = effectiveQueue.findIndex((t) => t.id === currentTrack.id);
    const removedNextId = getRemovedCurrentNextTrackId();
    if (idx === -1 && removedNextId !== null) {
      const fallbackIdx = effectiveQueue.findIndex((t) => t.id === removedNextId);
      if (fallbackIdx >= 0) {
        setRemovedCurrentNextTrackId(null);
        await get().playTrack(effectiveQueue[fallbackIdx], undefined, undefined, "next", playOpts);
        return;
      }
    }

    if (playMode === "sequential") {
      if (idx >= 0 && idx + 1 < effectiveQueue.length) {
        await get().playTrack(effectiveQueue[idx + 1], undefined, undefined, "next", playOpts);
      } else {
        await usePlayerStore.getState().stop();
      }
      return;
    }

    const nextIdx = idx >= 0 ? (idx + 1) % effectiveQueue.length : 0;
    await get().playTrack(effectiveQueue[nextIdx], undefined, undefined, "next", playOpts);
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

  syncFromSnapshot: async (options?: { skipCover?: boolean }) => {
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
      if (options?.skipCover) {
        const lyrics = await invoke<LyricLine[]>("get_track_lyrics", {
          trackId: snap.track_id,
        }).catch(() => [] as LyricLine[]);
        set({ currentLyrics: lyrics || [] });
        return;
      }
      const [lyrics, cover] = await Promise.all([
        invoke<LyricLine[]>("get_track_lyrics", { trackId: snap.track_id }).catch(
          () => [] as LyricLine[]
        ),
        get().fetchCover(snap.track_id),
      ]);
      set({ currentLyrics: lyrics || [], currentCoverUrl: cover });
      setTrackMediaCache(snap.track_id, { cover, lyrics: lyrics || [] });
    } catch (err) {
      console.warn("syncFromSnapshot 失败:", err);
    }
  },
});
