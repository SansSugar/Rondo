import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCoverFingerprint, toCoverAnalysisUrl } from "./coverEdgeAnalyzer";
import { analyzePaletteInWorker } from "./coverAnalyzerClient";
import {
  AmbientPalette,
  COLOR_SAMPLE_SIZE,
  DEFAULT_AMBIENT_PALETTE,
  extractPaletteFromPixels,
  getContrastRatio,
  getRelativeLuminance,
  MONOCHROME_AMBIENT_PALETTE,
  rgbToOklch,
  solveAccentColorForTargetY,
  solveDesktopLyricColor,
} from "./colorPaletteCore";

export type { AmbientPalette };
export {
  DEFAULT_AMBIENT_PALETTE,
  extractPaletteFromPixels,
  getContrastRatio,
  getRelativeLuminance,
  MONOCHROME_AMBIENT_PALETTE,
  rgbToOklch,
  solveAccentColorForTargetY,
  solveDesktopLyricColor,
};

const PALETTE_STORAGE_KEY = "rondo_cover_palette_cache_v1";
const MAX_PALETTE_CACHE_ENTRIES = 256;
const IMAGE_LOAD_TIMEOUT_MS = 8000;
const PALETTE_PERSIST_DEBOUNCE_MS = 3000;

function isValidAmbientPalette(v: unknown): v is AmbientPalette {
  if (!v || typeof v !== "object") return false;
  const p = v as Record<string, unknown>;
  return (
    typeof p.primaryHue === "number" &&
    typeof p.secondaryHue === "number" &&
    typeof p.blob1Color === "string" &&
    typeof p.blob2Color === "string" &&
    typeof p.blob3Color === "string" &&
    typeof p.darkBlob1Color === "string" &&
    typeof p.darkBlob2Color === "string" &&
    typeof p.darkBlob3Color === "string" &&
    typeof p.accentColor === "string" &&
    typeof p.accentDarkColor === "string" &&
    typeof p.accentDarkRgb === "string" &&
    typeof p.accentDarkGlow === "string" &&
    typeof p.desktopLyricColor === "string" &&
    typeof p.desktopLyricGlowRgb === "string" &&
    typeof p.accentRgb === "string" &&
    typeof p.accentGlow === "string" &&
    typeof p.saturationScale === "number" &&
    typeof p.isMonochrome === "boolean"
  );
}

function loadPersistedPaletteCache(): Map<string, AmbientPalette> {
  const map = new Map<string, AmbientPalette>();
  try {
    if (typeof localStorage === "undefined") return map;
    const raw = localStorage.getItem(PALETTE_STORAGE_KEY);
    if (!raw) return map;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return map;
    for (const [k, v] of Object.entries(parsed)) {
      if (map.size >= MAX_PALETTE_CACHE_ENTRIES) break;
      if (isValidAmbientPalette(v)) {
        map.set(k, v);
      }
    }
  } catch (err) {
    console.warn("[colorExtractor] 读取本地调色板缓存失败，已安全重置:", err);
  }
  return map;
}

let paletteCache: Map<string, AmbientPalette> | null = null;
const inFlightPromises = new Map<string, Promise<AmbientPalette>>();

function ensurePaletteCache(): Map<string, AmbientPalette> {
  if (!paletteCache) {
    paletteCache = loadPersistedPaletteCache();
  }
  return paletteCache;
}

function isMainWindowHost(): boolean {
  try {
    return getCurrentWindow().label === "main";
  } catch {
    return true;
  }
}

let paletteSaveTimer: ReturnType<typeof setTimeout> | null = null;
let paletteSaveIdleId: number | null = null;
let hasDirtyPaletteCache = false;
let palettePagehideRegistered = false;

function flushPersistPaletteCache(): void {
  if (paletteSaveTimer !== null) {
    clearTimeout(paletteSaveTimer);
    paletteSaveTimer = null;
  }
  if (
    paletteSaveIdleId !== null &&
    typeof window !== "undefined" &&
    "cancelIdleCallback" in window
  ) {
    (
      window as Window & { cancelIdleCallback: (id: number) => void }
    ).cancelIdleCallback(paletteSaveIdleId);
    paletteSaveIdleId = null;
  }
  if (!hasDirtyPaletteCache) return;
  hasDirtyPaletteCache = false;

  try {
    if (typeof localStorage !== "undefined" && paletteCache) {
      const obj: Record<string, AmbientPalette> = {};
      paletteCache.forEach((v, k) => {
        obj[k] = v;
      });
      localStorage.setItem(PALETTE_STORAGE_KEY, JSON.stringify(obj));
    }
  } catch (err) {
    console.warn("[colorExtractor] 持久化调色板缓存失败:", err);
  }
}

function schedulePersistPaletteCache(): void {
  if (!isMainWindowHost()) return;
  hasDirtyPaletteCache = true;
  if (!palettePagehideRegistered && typeof window !== "undefined") {
    palettePagehideRegistered = true;
    window.addEventListener("pagehide", () => {
      flushPersistPaletteCache();
    });
  }
  if (paletteSaveTimer !== null || paletteSaveIdleId !== null) return;

  paletteSaveTimer = setTimeout(() => {
    paletteSaveTimer = null;
    if (typeof window !== "undefined" && "requestIdleCallback" in window) {
      paletteSaveIdleId = (
        window as Window & {
          requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => number;
        }
      ).requestIdleCallback(
        () => {
          paletteSaveIdleId = null;
          flushPersistPaletteCache();
        },
        { timeout: 2000 }
      );
    } else {
      flushPersistPaletteCache();
    }
  }, PALETTE_PERSIST_DEBOUNCE_MS);
}

function getCachedPalette(key: string): AmbientPalette | undefined {
  const cache = ensurePaletteCache();
  const hit = cache.get(key);
  if (!hit) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function setCachedPalette(key: string, value: AmbientPalette): void {
  const cache = ensurePaletteCache();
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_PALETTE_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, value);
  schedulePersistPaletteCache();
}

/** 同步查询内存/本地持久化调色板缓存（供冷启动首帧零延迟直出动态配色）；未命中返回 `null`。 */
export function getCachedPaletteSync(imageUrl: string | null | undefined): AmbientPalette | null {
  if (!imageUrl) {
    return DEFAULT_AMBIENT_PALETTE;
  }
  const cacheKey = getCoverFingerprint(imageUrl);
  return getCachedPalette(cacheKey) ?? null;
}

/** 仅用于测试或诊断获取当前缓存条目数 */
export function getPaletteCacheSize(): number {
  return ensurePaletteCache().size;
}

/** 清理内存与持久化调色板缓存 */
export function clearPaletteCache(): void {
  ensurePaletteCache().clear();
  hasDirtyPaletteCache = false;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(PALETTE_STORAGE_KEY);
    }
  } catch {
    // 忽略本地存储清理异常
  }
}

let sharedCanvas: HTMLCanvasElement | null = null;
let sharedCtx: CanvasRenderingContext2D | null = null;

function getSharedCanvasContext(): CanvasRenderingContext2D | null {
  if (typeof document === "undefined") return null;
  if (!sharedCanvas) {
    sharedCanvas = document.createElement("canvas");
    sharedCanvas.width = COLOR_SAMPLE_SIZE;
    sharedCanvas.height = COLOR_SAMPLE_SIZE;
    sharedCtx = sharedCanvas.getContext("2d", { willReadFrequently: true });
  }
  return sharedCtx;
}

function extractPaletteOnMainThread(imageUrl: string): Promise<{ ok: boolean; palette: AmbientPalette }> {
  return new Promise<{ ok: boolean; palette: AmbientPalette }>((resolve) => {
    if (typeof Image === "undefined") {
      resolve({ ok: false, palette: DEFAULT_AMBIENT_PALETTE });
      return;
    }

    const img = new Image();
    let settled = false;

    const finish = (ok: boolean, palette: AmbientPalette) => {
      if (settled) return;
      settled = true;
      clearTimeout(timerId);
      img.onload = null;
      img.onerror = null;
      resolve({ ok, palette });
    };

    const timerId = setTimeout(() => {
      finish(false, DEFAULT_AMBIENT_PALETTE);
    }, IMAGE_LOAD_TIMEOUT_MS);

    if (imageUrl.startsWith("http://") || imageUrl.startsWith("https://")) {
      img.crossOrigin = "Anonymous";
    }

    img.onload = () => {
      try {
        const ctx = getSharedCanvasContext();
        if (!ctx) {
          finish(false, DEFAULT_AMBIENT_PALETTE);
          return;
        }
        ctx.clearRect(0, 0, COLOR_SAMPLE_SIZE, COLOR_SAMPLE_SIZE);
        ctx.drawImage(img, 0, 0, COLOR_SAMPLE_SIZE, COLOR_SAMPLE_SIZE);
        const imageData = ctx.getImageData(0, 0, COLOR_SAMPLE_SIZE, COLOR_SAMPLE_SIZE);
        const extracted = extractPaletteFromPixels(
          imageData.data,
          COLOR_SAMPLE_SIZE,
          COLOR_SAMPLE_SIZE
        );
        finish(true, extracted);
      } catch {
        finish(false, DEFAULT_AMBIENT_PALETTE);
      }
    };

    img.onerror = () => {
      finish(false, DEFAULT_AMBIENT_PALETTE);
    };

    img.src = imageUrl;
  });
}

/**
 * 从图片 URL 异步萃取动态环境调色板（Worker 优先、主线程降级，含 256 条 64-bit 指纹 LRU 缓存与并发去重）。
 * URL 为空、加载失败或超过 8000ms 超时时回退 `DEFAULT_AMBIENT_PALETTE` 且不写入缓存。
 */
export async function extractPaletteFromImage(
  imageUrl: string | null
): Promise<AmbientPalette> {
  if (!imageUrl) {
    return DEFAULT_AMBIENT_PALETTE;
  }

  const cacheKey = getCoverFingerprint(imageUrl);
  const cached = getCachedPalette(cacheKey);
  if (cached) {
    return cached;
  }

  const existingPromise = inFlightPromises.get(cacheKey);
  if (existingPromise) {
    return existingPromise;
  }

  const analysisUrl = toCoverAnalysisUrl(imageUrl);
  const promise = (async (): Promise<AmbientPalette> => {
    try {
      const workerPalette = await analyzePaletteInWorker(analysisUrl);
      if (workerPalette) {
        setCachedPalette(cacheKey, workerPalette);
        return workerPalette;
      }

      const outcome = await extractPaletteOnMainThread(analysisUrl);
      if (outcome.ok) {
        setCachedPalette(cacheKey, outcome.palette);
      }
      return outcome.palette;
    } catch {
      return DEFAULT_AMBIENT_PALETTE;
    } finally {
      inFlightPromises.delete(cacheKey);
    }
  })();

  inFlightPromises.set(cacheKey, promise);
  return promise;
}
