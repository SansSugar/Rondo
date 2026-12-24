/**
 * 曲目 40ms 人声活跃度与音节通量双通道曲线前端调度客户端（LRU 缓存、跨窗口事件同步与失败静默降级）。
 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { VocalCurveData } from "./interlude";

interface BackendVocalCurveDto {
  track_id: number;
  frame_ms: number;
  probs_u8: number[];
  flux_u8?: number[];
}

const MAX_CACHE_SIZE = 64;
const DEBOUNCE_MS = 45;

const cache = new Map<number, VocalCurveData>();
const inFlight = new Set<number>();
const listeners = new Set<() => void>();

let debounceTimer: number | null = null;
let pendingTrackId: number | null = null;
let eventBridgeStarted = false;

function notifyListeners(): void {
  for (const cb of listeners) {
    cb();
  }
}

function touchCache(trackId: number, data: VocalCurveData): void {
  if (cache.has(trackId)) {
    cache.delete(trackId);
  }
  cache.set(trackId, data);
  while (cache.size > MAX_CACHE_SIZE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function ensureEventBridge(): void {
  if (eventBridgeStarted || typeof window === "undefined") return;
  eventBridgeStarted = true;
  listen<number>("library://vocal-curve-ready", (event) => {
    const tid = event.payload;
    if (typeof tid === "number" && tid > 0 && !cache.has(tid) && !inFlight.has(tid)) {
      fetchCurveNow(tid);
    }
  }).catch(() => {
    eventBridgeStarted = false;
  });
}

function fetchCurveNow(trackId: number): void {
  if (cache.has(trackId) || inFlight.has(trackId)) return;
  inFlight.add(trackId);
  invoke<BackendVocalCurveDto | null>("get_track_vocal_curve", { trackId })
    .then((dto) => {
      if (!dto || !dto.probs_u8 || dto.probs_u8.length === 0 || dto.frame_ms <= 0) {
        return;
      }
      touchCache(dto.track_id, {
        frameMs: dto.frame_ms,
        probsU8: Uint8Array.from(dto.probs_u8),
        fluxU8:
          dto.flux_u8 && dto.flux_u8.length === dto.probs_u8.length
            ? Uint8Array.from(dto.flux_u8)
            : undefined,
      });
      notifyListeners();
    })
    .catch(() => {
      // 模型分析失败时静默退回原有歌词估算逻辑，不影响播放
    })
    .finally(() => {
      inFlight.delete(trackId);
    });
}

export function getCachedVocalCurve(trackId: number | null | undefined): VocalCurveData | null {
  if (!trackId || trackId <= 0) return null;
  const hit = cache.get(trackId);
  if (!hit) return null;
  touchCache(trackId, hit);
  return hit;
}

export function requestTrackVocalCurve(
  trackId: number | null | undefined,
  immediate: boolean = false
): void {
  if (!trackId || trackId <= 0) return;
  ensureEventBridge();
  if (cache.has(trackId) || inFlight.has(trackId)) return;

  if (immediate) {
    if (debounceTimer !== null) {
      window.clearTimeout(debounceTimer);
      debounceTimer = null;
      pendingTrackId = null;
    }
    fetchCurveNow(trackId);
    return;
  }

  pendingTrackId = trackId;
  if (debounceTimer !== null) {
    window.clearTimeout(debounceTimer);
  }
  debounceTimer = window.setTimeout(() => {
    debounceTimer = null;
    const tid = pendingTrackId;
    pendingTrackId = null;
    if (tid && tid > 0) {
      fetchCurveNow(tid);
    }
  }, DEBOUNCE_MS);
}

export function subscribeVocalCurve(cb: () => void): () => void {
  ensureEventBridge();
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
