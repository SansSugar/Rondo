import { getCoverFingerprint } from "./coverEdgeAnalyzer";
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

const MAX_PALETTE_CACHE_ENTRIES = 128;
const IMAGE_LOAD_TIMEOUT_MS = 8000;

const paletteCache = new Map<string, AmbientPalette>();
const inFlightPromises = new Map<string, Promise<AmbientPalette>>();

function getCachedPalette(key: string): AmbientPalette | undefined {
  const hit = paletteCache.get(key);
  if (!hit) return undefined;
  paletteCache.delete(key);
  paletteCache.set(key, hit);
  return hit;
}

function setCachedPalette(key: string, value: AmbientPalette): void {
  if (paletteCache.has(key)) {
    paletteCache.delete(key);
  } else if (paletteCache.size >= MAX_PALETTE_CACHE_ENTRIES) {
    const oldestKey = paletteCache.keys().next().value;
    if (oldestKey !== undefined) {
      paletteCache.delete(oldestKey);
    }
  }
  paletteCache.set(key, value);
}

/** 仅用于测试或诊断获取当前缓存条目数 */
export function getPaletteCacheSize(): number {
  return paletteCache.size;
}

/** 清理内存调色板缓存 */
export function clearPaletteCache(): void {
  paletteCache.clear();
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
 * 从图片 URL 异步萃取动态环境调色板（Worker 优先、主线程降级，含 128 条 64-bit 指纹 LRU 缓存与并发去重）。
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

  const promise = (async (): Promise<AmbientPalette> => {
    try {
      const workerPalette = await analyzePaletteInWorker(imageUrl);
      if (workerPalette) {
        setCachedPalette(cacheKey, workerPalette);
        return workerPalette;
      }

      const outcome = await extractPaletteOnMainThread(imageUrl);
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
