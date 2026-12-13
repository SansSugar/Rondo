/**
 * 专辑封面白边检测与居中裁切（Bleed Crop）分析器。
 *
 * 接入范围：
 * - `TurntableDeck`（84x84 盘芯贴纸）：`defaultScale = 1.02`，`priority = "high"`；
 * - `LibraryPanel`（32x32 曲目缩略图与歌单单封/四宫格）：`defaultScale = 1.0`，`priority = "normal"`；
 * - 主舞台 224x224 封套与在线候选预览保持原图展示，不接入本模块。
 */

import { getCurrentWindow } from "@tauri-apps/api/window";
import { analyzeCropInWorker } from "./coverAnalyzerClient";
import {
  analyzeRgbaBorder,
  CoverCropResult,
  createDefaultCropResult,
  EDGE_ANALYSIS_SIZE,
} from "./coverEdgeCore";

export type { CoverCropResult };
export { analyzeRgbaBorder };

export type CropAnalysisPriority = "high" | "normal";

const STORAGE_KEY = "rondo_cover_crop_cache_v2";
const MAX_CACHE_ENTRIES = 1200;
const MAX_CONCURRENT_ANALYSES = 4;
const IMAGE_LOAD_TIMEOUT_MS = 8000;
const PERSIST_DEBOUNCE_MS = 4000;

const RONDO_COVER_URL_RE =
  /^(?:http:\/\/rondo-cover\.localhost|rondo-cover:\/\/localhost)\/([0-9a-f]{16})\/(?:stage|thumb)$/;

/**
 * 将 `rondo-cover` 协议的 stage 规格归一化为 256×256 thumb 规格，供白边检测（64×64）与调色板采样（48×48）轻量解码并复用缓存。
 */
export function toCoverAnalysisUrl(url: string): string {
  if (
    (url.startsWith("http://rondo-cover.localhost/") || url.startsWith("rondo-cover://localhost/")) &&
    url.endsWith("/stage")
  ) {
    return `${url.slice(0, -"/stage".length)}/thumb`;
  }
  return url;
}

/**
 * 计算封面缓存指纹（16 字符十六进制）。
 * 对内容寻址 `rondo-cover` 协议 URL 直接提取其 16 位内容哈希，使 `/stage` 与 `/thumb` 共享同一缓存键；
 * 其余 URL/Base64 回退至 64-bit 双车道 FNV-1a 采样指纹。
 */
export function getCoverFingerprint(str: string): string {
  const protocolMatch = RONDO_COVER_URL_RE.exec(str);
  if (protocolMatch) {
    return protocolMatch[1];
  }

  let h1 = 2166136261;
  let h2 = 3359036103;
  const mix = (code: number, idx: number) => {
    h1 ^= code;
    h1 = Math.imul(h1, 16777619);
    h2 ^= code + (idx & 0xff);
    h2 = Math.imul(h2, 16777619) ^ (h1 >>> 16);
  };

  const len = str.length;
  mix(len & 0xffff, 0);
  mix((len >>> 16) & 0xffff, 1);

  if (len <= 4096) {
    for (let i = 0; i < len; i++) {
      mix(str.charCodeAt(i), i);
    }
  } else {
    for (let i = 0; i < 128; i++) {
      mix(str.charCodeAt(i), i);
    }
    const bodyStart = 128;
    const bodySpan = len - 256;
    for (let seg = 0; seg < 16; seg++) {
      const start = bodyStart + Math.floor((bodySpan * (seg + 0.5)) / 16) - 32;
      const clamped = Math.max(128, Math.min(len - 192, start));
      for (let j = 0; j < 64; j++) {
        mix(str.charCodeAt(clamped + j), clamped + j);
      }
    }
    for (let i = len - 128; i < len; i++) {
      mix(str.charCodeAt(i), i);
    }
  }

  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function loadPersistedCache(): Map<string, CoverCropResult> {
  const map = new Map<string, CoverCropResult>();
  try {
    if (typeof localStorage === "undefined") return map;
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return map;

    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return map;

    for (const [k, v] of Object.entries(parsed)) {
      if (map.size >= MAX_CACHE_ENTRIES) break;
      if (
        v &&
        typeof v === "object" &&
        typeof (v as CoverCropResult).hasWhiteBorder === "boolean" &&
        typeof (v as CoverCropResult).scale === "number" &&
        typeof (v as CoverCropResult).offsetXPercent === "number" &&
        typeof (v as CoverCropResult).offsetYPercent === "number"
      ) {
        map.set(k, v as CoverCropResult);
      }
    }
  } catch (err) {
    console.warn("[coverEdgeAnalyzer] 读取本地裁切缓存失败，已安全重置:", err);
  }
  return map;
}

let edgeAnalysisCache: Map<string, CoverCropResult> | null = null;

function ensureEdgeAnalysisCache(): Map<string, CoverCropResult> {
  if (!edgeAnalysisCache) {
    edgeAnalysisCache = loadPersistedCache();
  }
  return edgeAnalysisCache;
}

function isMainWindowHost(): boolean {
  try {
    return getCurrentWindow().label === "main";
  } catch {
    return true;
  }
}

interface PendingAnalysisEntry {
  priority: CropAnalysisPriority;
  promise: Promise<CoverCropResult | null>;
  waiters: number;
  cancelQueued: (() => boolean) | null;
}

const inFlightEntries = new Map<string, PendingAnalysisEntry>();

function getLruEntry(key: string): CoverCropResult | undefined {
  const cache = ensureEdgeAnalysisCache();
  const hit = cache.get(key);
  if (!hit) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function setLruEntry(key: string, value: CoverCropResult): void {
  const cache = ensureEdgeAnalysisCache();
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, value);
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let saveIdleId: number | null = null;
let hasDirtyCache = false;
let pagehideRegistered = false;

function flushPersistCache(): void {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (
    saveIdleId !== null &&
    typeof window !== "undefined" &&
    "cancelIdleCallback" in window
  ) {
    (
      window as Window & { cancelIdleCallback: (id: number) => void }
    ).cancelIdleCallback(saveIdleId);
    saveIdleId = null;
  }
  if (!hasDirtyCache) return;
  hasDirtyCache = false;

  try {
    if (typeof localStorage !== "undefined" && edgeAnalysisCache) {
      const obj: Record<string, CoverCropResult> = {};
      edgeAnalysisCache.forEach((v, k) => {
        obj[k] = v;
      });
      localStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
    }
  } catch (err) {
    console.warn("[coverEdgeAnalyzer] 持久化裁切缓存失败:", err);
  }
}

function persistCache(): void {
  if (!isMainWindowHost()) return;
  hasDirtyCache = true;
  if (!pagehideRegistered && typeof window !== "undefined") {
    pagehideRegistered = true;
    window.addEventListener("pagehide", () => {
      flushPersistCache();
    });
  }
  if (saveTimer !== null || saveIdleId !== null) return;

  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (typeof window !== "undefined" && "requestIdleCallback" in window) {
      saveIdleId = (
        window as Window & {
          requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => number;
        }
      ).requestIdleCallback(
        () => {
          saveIdleId = null;
          flushPersistCache();
        },
        { timeout: 2000 }
      );
    } else {
      flushPersistCache();
    }
  }, PERSIST_DEBOUNCE_MS);
}

// 单例离屏分析画布（Worker 不可用或跨域外部图时主线程降级使用）
let sharedCanvas: HTMLCanvasElement | null = null;
let sharedCtx: CanvasRenderingContext2D | null = null;

function getAnalysisContext(): CanvasRenderingContext2D | null {
  if (typeof document === "undefined") return null;
  if (!sharedCanvas) {
    sharedCanvas = document.createElement("canvas");
    sharedCanvas.width = EDGE_ANALYSIS_SIZE;
    sharedCanvas.height = EDGE_ANALYSIS_SIZE;
    sharedCtx = sharedCanvas.getContext("2d", { willReadFrequently: true });
  }
  return sharedCtx;
}

// 带优先级的并发解码队列（唱机高优先级 FIFO 插队，虚拟列表普通优先级 LIFO 优先服务当前视口且支持卸载取消，并发 <= 4）
interface QueuedTaskItem {
  cancelled: boolean;
  started: boolean;
  run: () => void;
  cancel: () => void;
}

let activeWorkers = 0;
const highPriorityQueue: QueuedTaskItem[] = [];
const normalPriorityQueue: QueuedTaskItem[] = [];

function dequeueNextTask(): QueuedTaskItem | undefined {
  while (highPriorityQueue.length > 0) {
    const item = highPriorityQueue.shift()!;
    if (!item.cancelled) return item;
  }
  while (normalPriorityQueue.length > 0) {
    const item = normalPriorityQueue.pop()!;
    if (!item.cancelled) return item;
  }
  return undefined;
}

function pumpQueue(): void {
  while (activeWorkers < MAX_CONCURRENT_ANALYSES) {
    const next = dequeueNextTask();
    if (!next) break;
    next.started = true;
    activeWorkers++;
    next.run();
  }
}

function scheduleAnalysisTask<T>(
  priority: CropAnalysisPriority,
  task: () => Promise<T>,
  onCancelValue: T
): { promise: Promise<T>; cancelIfQueued: () => boolean } {
  let itemRef: QueuedTaskItem | null = null;
  const promise = new Promise<T>((resolve, reject) => {
    const item: QueuedTaskItem = {
      cancelled: false,
      started: false,
      run: () => {
        task()
          .then(resolve, reject)
          .finally(() => {
            activeWorkers--;
            pumpQueue();
          });
      },
      cancel: () => {
        resolve(onCancelValue);
      },
    };
    itemRef = item;
    if (priority === "high") {
      highPriorityQueue.push(item);
    } else {
      normalPriorityQueue.push(item);
    }
    pumpQueue();
  });

  const cancelIfQueued = (): boolean => {
    if (!itemRef || itemRef.started || itemRef.cancelled) {
      return false;
    }
    itemRef.cancelled = true;
    const queue = priority === "high" ? highPriorityQueue : normalPriorityQueue;
    const idx = queue.indexOf(itemRef);
    if (idx >= 0) {
      queue.splice(idx, 1);
    }
    itemRef.cancel();
    return true;
  };

  return { promise, cancelIfQueued };
}

function analyzeCoverOnMainThread(coverUrl: string): Promise<CoverCropResult | null> {
  return new Promise<CoverCropResult | null>((resolve) => {
    if (typeof Image === "undefined") {
      resolve(null);
      return;
    }

    const img = new Image();
    let settled = false;

    const finish = (res: CoverCropResult | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish(null);
    }, IMAGE_LOAD_TIMEOUT_MS);

    // 仅对外部网络 URL 挂载 crossOrigin，本地 Base64 / data: / blob: / asset: 严格不加
    if (coverUrl.startsWith("http://") || coverUrl.startsWith("https://")) {
      img.crossOrigin = "Anonymous";
    }

    img.onload = () => {
      try {
        const ctx = getAnalysisContext();
        const nw = img.naturalWidth || img.width;
        const nh = img.naturalHeight || img.height;
        if (!ctx || nw <= 0 || nh <= 0) {
          finish(null);
          return;
        }

        // 对齐 CSS object-cover 语义：先取中心 1:1 方形区域再缩放至分析画布
        const side = Math.min(nw, nh);
        const sx = (nw - side) / 2;
        const sy = (nh - side) / 2;

        ctx.clearRect(0, 0, EDGE_ANALYSIS_SIZE, EDGE_ANALYSIS_SIZE);
        ctx.drawImage(img, sx, sy, side, side, 0, 0, EDGE_ANALYSIS_SIZE, EDGE_ANALYSIS_SIZE);
        const imgData = ctx.getImageData(0, 0, EDGE_ANALYSIS_SIZE, EDGE_ANALYSIS_SIZE).data;

        const analyzed = analyzeRgbaBorder(imgData, EDGE_ANALYSIS_SIZE, 1.0);
        finish(analyzed);
      } catch (err) {
        console.warn("[coverEdgeAnalyzer] 像素分析异常:", err);
        finish(null);
      }
    };

    img.onerror = () => {
      finish(null);
    };

    img.src = coverUrl;
  });
}

// 失败或超时返回 null 以跳过持久化缓存，避免瞬时加载失败污染缓存
async function runEdgeAnalysis(
  coverUrl: string,
  priority: CropAnalysisPriority,
  signal?: AbortSignal
): Promise<CoverCropResult | null> {
  if (signal?.aborted) return null;
  const key = getCoverFingerprint(coverUrl);
  const cached = getLruEntry(key);
  if (cached) return cached;

  let entry = inFlightEntries.get(key);
  if (!entry) {
    const analysisUrl = toCoverAnalysisUrl(coverUrl);
    const scheduled = scheduleAnalysisTask<CoverCropResult | null>(
      priority,
      async () => {
        // 排队等待期间可能已被前置任务写缓存
        const hitAfterWait = getLruEntry(key);
        if (hitAfterWait) return hitAfterWait;

        const workerCrop = await analyzeCropInWorker(analysisUrl);
        if (workerCrop) {
          return workerCrop;
        }

        return analyzeCoverOnMainThread(analysisUrl);
      },
      null
    );

    const promise = scheduled.promise
      .then((result) => {
        if (result) {
          setLruEntry(key, result);
          persistCache();
        }
        return result;
      })
      .finally(() => {
        if (inFlightEntries.get(key)?.promise === promise) {
          inFlightEntries.delete(key);
        }
      });

    entry = {
      priority,
      promise,
      waiters: 0,
      cancelQueued: scheduled.cancelIfQueued,
    };
    inFlightEntries.set(key, entry);
  }

  entry.waiters += 1;
  const activeEntry = entry;

  if (!signal) {
    try {
      return await activeEntry.promise;
    } finally {
      activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
    }
  }

  return new Promise<CoverCropResult | null>((resolve) => {
    let settled = false;
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
      if (activeEntry.waiters === 0 && activeEntry.cancelQueued?.()) {
        if (inFlightEntries.get(key) === activeEntry) {
          inFlightEntries.delete(key);
        }
      }
      resolve(null);
    };

    if (signal.aborted) {
      onAbort();
      return;
    }

    signal.addEventListener("abort", onAbort, { once: true });
    activeEntry.promise.then(
      (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
        resolve(res);
      },
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
        resolve(null);
      }
    );
  });
}

function applyDefaultScale(result: CoverCropResult, defaultScale: number): CoverCropResult {
  if (!result.hasWhiteBorder) {
    return createDefaultCropResult(defaultScale);
  }
  return {
    hasWhiteBorder: true,
    scale: Math.max(defaultScale, result.scale),
    offsetXPercent: result.offsetXPercent,
    offsetYPercent: result.offsetYPercent,
  };
}

/**
 * 将裁切结果转换为 CSS `transform` 字符串；无平移且无缩放时返回 `undefined`。
 */
export function getCoverCropTransform(
  crop: Pick<CoverCropResult, "scale" | "offsetXPercent" | "offsetYPercent">
): string | undefined {
  const hasTranslate = Math.abs(crop.offsetXPercent) > 0.01 || Math.abs(crop.offsetYPercent) > 0.01;
  const hasScale = crop.scale > 1.001;
  if (!hasTranslate && !hasScale) return undefined;
  if (hasTranslate) {
    return `translate(${crop.offsetXPercent}%, ${crop.offsetYPercent}%) scale(${crop.scale})`;
  }
  return `scale(${crop.scale})`;
}

/**
 * 同步检索内存/本地 LRU 缓存中的封面裁切参数；未命中返回 `null`（供首帧防闪烁判断）。
 */
export function getCachedCoverCrop(
  coverUrl: string | null | undefined,
  defaultScale: number = 1.0
): CoverCropResult | null {
  if (!coverUrl) return createDefaultCropResult(defaultScale);
  const key = getCoverFingerprint(coverUrl);
  const cached = getLruEntry(key);
  if (!cached) return null;
  return applyDefaultScale(cached, defaultScale);
}

/**
 * 异步分析封面四周或对边白边并返回居中裁切参数；URL 为空、加载失败或取消时返回默认无裁切结果。
 */
export async function analyzeCoverCrop(
  coverUrl: string | null | undefined,
  defaultScale: number = 1.0,
  priority: CropAnalysisPriority = "normal",
  signal?: AbortSignal
): Promise<CoverCropResult> {
  if (!coverUrl || signal?.aborted) return createDefaultCropResult(defaultScale);
  const result = await runEdgeAnalysis(coverUrl, priority, signal);
  if (!result) return createDefaultCropResult(defaultScale);
  return applyDefaultScale(result, defaultScale);
}
