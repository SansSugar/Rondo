import { invoke } from "@tauri-apps/api/core";
import { Track } from "../types/library";
import { analyzeCoverCrop, getCachedCoverCrop } from "./coverEdgeAnalyzer";

// 歌曲封面 LRU 缓存（上限 240），避免重复跨 IPC 提取及内存无限增长
const MAX_TRACK_COVER_CACHE = 240;
const trackCoverCache = new Map<number, string | null>();
const inFlightCoverExtracts = new Map<number, Promise<string | null>>();

/** 查询内存缓存中的曲目封面 URI；未命中返回 `undefined`。 */
export function getCachedTrackCover(trackId: number): string | null | undefined {
  if (!trackCoverCache.has(trackId)) return undefined;
  const val = trackCoverCache.get(trackId) ?? null;
  trackCoverCache.delete(trackId);
  trackCoverCache.set(trackId, val);
  return val;
}

/** 写入或更新曲目封面 URI 至 LRU 缓存。 */
export function setCachedTrackCover(trackId: number, val: string | null): void {
  if (trackCoverCache.has(trackId)) {
    trackCoverCache.delete(trackId);
  } else if (trackCoverCache.size >= MAX_TRACK_COVER_CACHE) {
    const oldestKey = trackCoverCache.keys().next().value;
    if (oldestKey !== undefined) {
      trackCoverCache.delete(oldestKey);
    }
  }
  trackCoverCache.set(trackId, val);
}

/** 判断指定曲目是否已写入封面缓存（含确认无封面的 null 结果）。 */
export function hasCachedTrackCover(trackId: number): boolean {
  return trackCoverCache.has(trackId);
}

/** 使指定曲目的封面缓存失效（如在线匹配覆写封面后调用）。 */
export function invalidateTrackCoverCache(trackId: number): void {
  trackCoverCache.delete(trackId);
}

/** 将 `rondo-cover` 的 stage 规格 URL 统一归一化为列表缩略图 thumb 规格，确保歌单封面去重一致。 */
export function toThumbCoverUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  if (
    (url.startsWith("http://rondo-cover.localhost/") || url.startsWith("rondo-cover://localhost/")) &&
    url.endsWith("/stage")
  ) {
    return `${url.slice(0, -"/stage".length)}/thumb`;
  }
  return url;
}

/** 并发去重拉取单曲封面并同步写入缓存。 */
export function fetchAndCacheTrackCover(trackId: number): Promise<string | null> {
  const cached = getCachedTrackCover(trackId);
  if (cached !== undefined) {
    return Promise.resolve(cached);
  }

  const existing = inFlightCoverExtracts.get(trackId);
  if (existing) {
    return existing;
  }

  const req = invoke<string | null>("extract_track_cover", { trackId, size: "thumb" })
    .then((uri) => {
      setCachedTrackCover(trackId, uri);
      return uri;
    })
    .catch(() => {
      // 瞬态 IPC/IO 异常不写入 null 负缓存，避免会话期内封面永久丢失
      return null;
    })
    .finally(() => {
      inFlightCoverExtracts.delete(trackId);
    });

  inFlightCoverExtracts.set(trackId, req);
  return req;
}

let prewarmSerial = 0;

/**
 * 低优先级后台预热自建歌单首批封面与白边裁切参数。
 * 每个歌单仅提取至多 4 张不重复封面并解析对应的裁切结果，确保首次切入歌单时首帧同步直出。
 */
export function preloadPlaylistsCovers(playlistTrackLists: Track[][]): void {
  if (!playlistTrackLists || playlistTrackLists.length === 0) return;

  const mySerial = ++prewarmSerial;
  const nonEmptyLists = playlistTrackLists.filter((list) => list.length > 0);
  if (nonEmptyLists.length === 0) return;

  const runPlaylistPrewarm = async (tracks: Track[]) => {
    const found: string[] = [];
    for (const t of tracks) {
      if (mySerial !== prewarmSerial || found.length >= 4) break;
      const uri = await fetchAndCacheTrackCover(t.id);
      if (uri && !found.includes(uri)) {
        found.push(uri);
      }
    }

    if (mySerial !== prewarmSerial || found.length === 0) return;

    const targets = found.length >= 4 ? found.slice(0, 4) : found.slice(0, 1);
    await Promise.all(
      targets.map((uri) => {
        if (getCachedCoverCrop(uri, 1.0) !== null) return Promise.resolve();
        return analyzeCoverCrop(uri, 1.0, "normal").then(() => undefined);
      })
    );
  };

  let cursor = 0;
  const worker = async () => {
    while (cursor < nonEmptyLists.length && mySerial === prewarmSerial) {
      const idx = cursor++;
      await runPlaylistPrewarm(nonEmptyLists[idx]);
    }
  };

  const start = () => {
    if (mySerial !== prewarmSerial) return;
    const concurrency = Math.min(2, nonEmptyLists.length);
    for (let i = 0; i < concurrency; i++) {
      void worker();
    }
  };

  if (typeof window !== "undefined" && "requestIdleCallback" in window) {
    (window as Window & { requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => number })
      .requestIdleCallback(start, { timeout: 600 });
  } else {
    setTimeout(start, 60);
  }
}
