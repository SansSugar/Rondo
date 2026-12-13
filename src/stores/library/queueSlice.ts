import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../../types/library";
import type { PlaybackSessionConfig, PlayMode } from "../../types/settings";
import { useSettingsStore } from "../useSettingsStore";
import { sortTracksForView } from "../../utils/trackSort";
import { BUILTIN_QUEUE_CONTEXT, normalizeQueueContextKey } from "../../i18n";
import {
  computeQueueSignature,
  dedupeTracksById,
  getRemovedCurrentNextTrackId,
  persistQueueState,
  setLastPersistedQueueSig,
  setRemovedCurrentNextTrackId,
  shuffleQueueKeepingCurrent,
} from "./runtime";
import type { LibrarySliceCreator, QueueSlice } from "./types";

export const createQueueSlice: LibrarySliceCreator<QueueSlice> = (set, get) => ({
  playbackQueue: [],
  unshuffledQueue: [],
  queueContextName: BUILTIN_QUEUE_CONTEXT.all,
  playMode: "repeat-all",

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
      setRemovedCurrentNextTrackId(toInsert[0].id);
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
      setRemovedCurrentNextTrackId(nextCandidate);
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
    setRemovedCurrentNextTrackId(null);
    set({ playbackQueue: [], unshuffledQueue: [] });
    persistQueueState([], [], get().queueContextName);
    get().syncPreloadNextTrack();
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
      setLastPersistedQueueSig(computeQueueSignature(shuffled, cleanBase, queueContextName));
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
      setLastPersistedQueueSig(computeQueueSignature(restored, unshuffledQueue, queueContextName));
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

  restoreSession: async (
    playback: PlaybackSessionConfig,
    options?: { skipSnapshotSync?: boolean }
  ) => {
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
    const restoredContext = normalizeQueueContextKey(playback.queueContextName);

    if (restoredFromIds.length > 0) {
      setLastPersistedQueueSig(
        computeQueueSignature(restoredQueue, restoredUnshuffled, restoredContext)
      );
    }

    set({
      playMode: restoredMode,
      playbackQueue: restoredQueue,
      unshuffledQueue: restoredUnshuffled,
      queueContextName: restoredContext,
    });

    if (!options?.skipSnapshotSync) {
      await get().syncFromSnapshot();
    }
    await get().syncPreloadNextTrack();
  },

  adoptExternalLaunchTracks: async (
    tracks: Track[],
    playMode?: PlayMode,
    options?: { skipSnapshotSync?: boolean }
  ) => {
    if (tracks.length === 0) return;
    const contextName = BUILTIN_QUEUE_CONTEXT.external;
    const deduped = dedupeTracksById(tracks);
    const effectiveMode = playMode || get().playMode || "repeat-all";
    const nextQueue =
      effectiveMode === "shuffle"
        ? shuffleQueueKeepingCurrent(deduped, deduped[0]?.id ?? null)
        : deduped;

    setRemovedCurrentNextTrackId(null);
    setLastPersistedQueueSig(computeQueueSignature(nextQueue, deduped, contextName));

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

    if (!options?.skipSnapshotSync) {
      await get().syncFromSnapshot();
    }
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
      const removedNextId = getRemovedCurrentNextTrackId();
      if (idx === -1 && removedNextId !== null) {
        const fallback = effectiveQueue.find((t) => t.id === removedNextId);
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
});
