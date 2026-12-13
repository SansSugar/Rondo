import { invoke } from "@tauri-apps/api/core";
import type { LyricLine, Track } from "../../types/library";
import { invalidateTrackCoverCache } from "../../utils/coverCache";

// 递增切歌版本号，用于阻断异步封面与歌词竞态覆写
let latestPlayRequestId = 0;

export function nextPlayRequestId(): number {
  return ++latestPlayRequestId;
}

export function getLatestPlayRequestId(): number {
  return latestPlayRequestId;
}

// 当用户将当前播放曲目移出播放列表时，暂存原后继曲目 ID 以便自然切歌/下一首平滑续播
let removedCurrentNextTrackId: number | null = null;

export function getRemovedCurrentNextTrackId(): number | null {
  return removedCurrentNextTrackId;
}

export function setRemovedCurrentNextTrackId(id: number | null): void {
  removedCurrentNextTrackId = id;
}

// 上次已持久化的播放队列签名，用于跳过同队列切歌时的冗余 IPC 上报
let lastPersistedQueueSig = "";

export function computeQueueSignature(
  queue: Track[],
  unshuffledQueue: Track[],
  contextName: string
): string {
  return `${contextName}|${queue.map((t) => t.id).join(",")}|${unshuffledQueue
    .map((t) => t.id)
    .join(",")}`;
}

export function setLastPersistedQueueSig(sig: string): void {
  lastPersistedQueueSig = sig;
}

export function dedupeTracksById(list: Track[]): Track[] {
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
export function shuffleQueueKeepingCurrent(list: Track[], currentTrackId?: number | null): Track[] {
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

export function persistQueueState(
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

export function resolveTrackExpectedDurationMs(track: Track): number {
  return track.cue_start_ms !== null &&
    track.cue_start_ms !== undefined &&
    track.cue_end_ms !== null &&
    track.cue_end_ms !== undefined
    ? Math.max(0, track.cue_end_ms - track.cue_start_ms)
    : (track.duration_ms ?? 0);
}

// 模块级 LRU 媒体缓存（容量 32 首），避免重复切歌时重新读取封面与歌词
const MEDIA_CACHE_LIMIT = 32;

export interface TrackMediaCacheEntry {
  cover: string | null;
  lyrics: LyricLine[];
}

const trackMediaCache = new Map<number, TrackMediaCacheEntry>();

export function getTrackMediaCache(trackId: number): TrackMediaCacheEntry | undefined {
  const hit = trackMediaCache.get(trackId);
  if (!hit) return undefined;
  trackMediaCache.delete(trackId);
  trackMediaCache.set(trackId, hit);
  return hit;
}

export function setTrackMediaCache(trackId: number, entry: TrackMediaCacheEntry): void {
  if (trackMediaCache.has(trackId)) {
    trackMediaCache.delete(trackId);
  } else if (trackMediaCache.size >= MEDIA_CACHE_LIMIT) {
    const oldestKey = trackMediaCache.keys().next().value;
    if (oldestKey !== undefined) trackMediaCache.delete(oldestKey);
  }
  trackMediaCache.set(trackId, entry);
}

/** 失效指定曲目的封面与歌词内存缓存（例如歌词时间轴微调或标签编辑后调用）。 */
export const invalidateTrackMediaCache = (trackId: number) => {
  trackMediaCache.delete(trackId);
  invalidateTrackCoverCache(trackId);
};
