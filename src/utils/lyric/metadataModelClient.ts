/**
 * 歌词元信息小模型调度客户端（LRU 缓存 + 快速切歌防抖/最新优先 + 世代号防串歌 + 主副窗跨窗口同步）。
 *
 * 使用策略：
 * - 仅主窗口 (`main`) 持有唯一的 Worker 实例并执行推理，结果通过 Tauri 事件广播给副窗，
 *   彻底避免 `desktop-lyric` 等副窗重复拉起独立 Worker 线程与加载模型权重；
 * - 首帧同步读取 LRU 缓存：命中则零闪烁直接返回模型角色，未命中则由调用方回退正则兜底；
 * - 切歌时经过 45ms 轻防抖再投递 Worker：狂按“下一首”连切时自动丢弃中间无用计算；
 * - Worker 异步完成时严格核验 key 归属：结果一律沉淀进 LRU 缓存，
 *   但仅在当前仍被关注时才通知 UI 更新，避免旧曲回包污染当前舞台。
 */

import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { LyricLine, Track } from "../../types/library";
import type { LyricLineRole } from "./interlude";
import type {
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from "./metadataModel.worker";

interface MetadataRolesBroadcastPayload {
  key: string;
  roles: LyricLineRole[];
}

const EVENT_ROLES_BROADCAST = "lyric://metadata-roles";
const EVENT_ROLES_REQUEST = "lyric://request-metadata-roles";

const MAX_CACHE_ENTRIES = 64;
const RAPID_SKIP_DEBOUNCE_MS = 45;

const rolesCache = new Map<string, LyricLineRole[]>();
const inflightKeys = new Set<string>();
const subscribers = new Set<() => void>();

let sharedWorker: Worker | null = null;
let workerDisabled = false;
let nextReqId = 1;
let activeKey = "";
let activeReqId = 0;
let dispatchTimer: ReturnType<typeof setTimeout> | null = null;
let mainBridgeStarted = false;
let auxBridgeStarted = false;
let lastRequestedAuxKey = "";

const IS_MAIN_WINDOW: boolean = (() => {
  if (typeof window === "undefined") return true;
  try {
    return getCurrentWindow().label === "main";
  } catch {
    return true;
  }
})();

function canUseWorker(): boolean {
  return (
    IS_MAIN_WINDOW &&
    !workerDisabled &&
    typeof window !== "undefined" &&
    typeof Worker !== "undefined"
  );
}

function getCache(key: string): LyricLineRole[] | null {
  const hit = rolesCache.get(key);
  if (!hit) return null;
  // 刷新 LRU 位置
  rolesCache.delete(key);
  rolesCache.set(key, hit);
  return hit;
}

function setCache(key: string, roles: LyricLineRole[]): void {
  if (rolesCache.has(key)) {
    rolesCache.delete(key);
  } else if (rolesCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = rolesCache.keys().next().value;
    if (oldestKey !== undefined) {
      rolesCache.delete(oldestKey);
    }
  }
  rolesCache.set(key, roles);
}

function notifySubscribers(): void {
  subscribers.forEach((fn) => {
    try {
      fn();
    } catch {
      // 单个订阅者异常不影响其余窗口/组件接收刷新
    }
  });
}

function broadcastRolesToAuxWindows(key: string, roles: LyricLineRole[]): void {
  if (!IS_MAIN_WINDOW) return;
  emit<MetadataRolesBroadcastPayload>(EVENT_ROLES_BROADCAST, { key, roles }).catch(() => {});
}

function ensureMainWindowBridge(): void {
  if (!IS_MAIN_WINDOW || mainBridgeStarted || typeof window === "undefined") return;
  mainBridgeStarted = true;
  listen<string>(EVENT_ROLES_REQUEST, (event) => {
    const requestedKey = event.payload;
    if (typeof requestedKey !== "string" || !requestedKey) return;
    const hit = getCache(requestedKey);
    if (hit) {
      broadcastRolesToAuxWindows(requestedKey, hit);
    }
  }).catch(() => {
    mainBridgeStarted = false;
  });
}

function ensureAuxWindowBridge(): void {
  if (IS_MAIN_WINDOW || auxBridgeStarted || typeof window === "undefined") return;
  auxBridgeStarted = true;
  listen<MetadataRolesBroadcastPayload>(EVENT_ROLES_BROADCAST, (event) => {
    const payload = event.payload;
    if (!payload || typeof payload.key !== "string" || !Array.isArray(payload.roles)) return;
    setCache(payload.key, payload.roles);
    if (payload.key === activeKey) {
      notifySubscribers();
    }
  }).catch(() => {
    auxBridgeStarted = false;
  });
}

function getOrCreateWorker(): Worker | null {
  if (!canUseWorker()) return null;
  ensureMainWindowBridge();
  if (sharedWorker) return sharedWorker;
  try {
    const worker = new Worker(
      new URL("./metadataModel.worker.ts", import.meta.url),
      { type: "module" }
    );
    worker.onmessage = (event: MessageEvent<WorkerOutboundMessage>) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === "ready") {
        if (!msg.ok) {
          workerDisabled = true;
          worker.terminate();
          if (sharedWorker === worker) sharedWorker = null;
        }
        return;
      }
      if (msg.type === "result") {
        inflightKeys.delete(msg.key);
        if (!msg.ok) return;
        setCache(msg.key, msg.roles);
        broadcastRolesToAuxWindows(msg.key, msg.roles);
        // 即使旧曲回包晚到，只要命中缓存下次切回即可 0ms 复用；
        // 但仅当仍匹配当前活跃 key（且未落后于最新请求）时才触发 UI 重算
        if (msg.key === activeKey && msg.reqId >= activeReqId) {
          notifySubscribers();
        }
      }
    };
    worker.onerror = () => {
      workerDisabled = true;
      inflightKeys.clear();
      worker.terminate();
      if (sharedWorker === worker) {
        sharedWorker = null;
      }
    };
    sharedWorker = worker;
    return worker;
  } catch {
    workerDisabled = true;
    return null;
  }
}

/**
 * 为当前歌曲与歌词生成紧凑指纹键：涵盖曲目元信息与歌词首/中/末行快照，
 * 确保歌词重抓、手改或时间轴偏移后自动失效旧缓存。
 */
export function buildLyricModelKey(
  lyrics: readonly LyricLine[] | null | undefined,
  track: Track | null | undefined,
  durationMs: number
): string {
  const n = lyrics ? lyrics.length : 0;
  if (n === 0 || !lyrics) return "";
  const first = lyrics[0];
  const mid = lyrics[n >> 1];
  const last = lyrics[n - 1];
  const durBucket = Math.round((durationMs || 0) / 1000);
  const tid = track?.id ?? 0;
  const title = track?.title ?? "";
  const artist = track?.artist ?? "";
  return `${tid}|${title}|${artist}|${durBucket}|${n}|${first.time_ms}:${first.text.slice(0, 16)}|${mid.time_ms}:${mid.text.slice(0, 12)}|${last.time_ms}:${last.text.slice(0, 16)}`;
}

/** 同步读取已缓存的模型角色数组；长度与歌词行数不一致时视为失效。 */
export function getCachedLyricModelRoles(
  lyrics: readonly LyricLine[] | null | undefined,
  track: Track | null | undefined,
  durationMs: number
): LyricLineRole[] | null {
  if (!lyrics || lyrics.length === 0) return null;
  const key = buildLyricModelKey(lyrics, track, durationMs);
  if (!key) return null;
  const hit = getCache(key);
  if (!hit || hit.length !== lyrics.length) return null;
  return hit;
}

/** 静默预热主窗口 Worker 并拉取 213 KB 权重（副窗自动跳过）。 */
export function warmupLyricMetadataModel(): void {
  if (!IS_MAIN_WINDOW) return;
  const worker = getOrCreateWorker();
  if (!worker) return;
  const msg: WorkerInboundMessage = { type: "warmup" };
  worker.postMessage(msg);
}

/**
 * 请求为当前活跃曲目执行异步角色识别：
 * - 主窗口：45ms 轻防抖后投递唯一 Worker，完成后同步广播至副窗；
 * - 副窗口：不创建 Worker，仅向主窗口按 key 拉取缓存或静候广播。
 */
export function requestLyricModelRoles(
  lyrics: readonly LyricLine[] | null | undefined,
  track: Track | null | undefined,
  durationMs: number
): void {
  if (!lyrics || lyrics.length === 0) return;
  const key = buildLyricModelKey(lyrics, track, durationMs);
  if (!key) return;

  activeKey = key;
  const cached = getCache(key);
  if (cached?.length === lyrics.length) {
    if (dispatchTimer) {
      clearTimeout(dispatchTimer);
      dispatchTimer = null;
    }
    return;
  }

  if (!IS_MAIN_WINDOW) {
    ensureAuxWindowBridge();
    if (lastRequestedAuxKey !== key) {
      lastRequestedAuxKey = key;
      emit<string>(EVENT_ROLES_REQUEST, key).catch(() => {});
    }
    return;
  }

  if (!canUseWorker()) return;

  // 若仍在防抖窗口内又切换到了新曲目，取消上一首投递，避免狂切时做无用功
  if (dispatchTimer) {
    clearTimeout(dispatchTimer);
    dispatchTimer = null;
  }

  const reqId = nextReqId++;
  activeReqId = reqId;

  // 快照最小字段（避免把 translation/words 等冗余大对象结构化克隆进 Worker）
  const linesSnapshot = lyrics.map((ln) => ({
    time_ms: ln.time_ms,
    text: ln.text,
  }));
  const metaSnapshot = {
    title: track?.title ?? "",
    artist: track?.artist ?? "",
    album: track?.album ?? "",
    durationMs,
  };

  dispatchTimer = setTimeout(() => {
    dispatchTimer = null;
    if (activeKey !== key || activeReqId !== reqId) return;
    const hit = getCache(key);
    if (hit?.length === linesSnapshot.length) {
      broadcastRolesToAuxWindows(key, hit);
      notifySubscribers();
      return;
    }
    if (inflightKeys.has(key)) return;
    const worker = getOrCreateWorker();
    if (!worker) return;
    inflightKeys.add(key);
    const msg: WorkerInboundMessage = {
      type: "predict",
      reqId,
      key,
      lines: linesSnapshot,
      meta: metaSnapshot,
    };
    worker.postMessage(msg);
  }, RAPID_SKIP_DEBOUNCE_MS);
}

/** 订阅活跃曲目模型角色计算完成事件，返回取消订阅函数。 */
export function subscribeLyricModelRoles(listener: () => void): () => void {
  if (IS_MAIN_WINDOW) {
    ensureMainWindowBridge();
  } else {
    ensureAuxWindowBridge();
  }
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}
