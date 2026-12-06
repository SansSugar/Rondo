/**
 * 程序化高分辨率拟真唱机表面资产生成器（Worker OffscreenCanvas 优先，主线程同步 Canvas 兜底）。
 * 包含：3× 超采样各向异性黑胶表面、轻量旋转微纹理，以及 4× 解析圆柱唱臂贴图。
 * 全部按主题做模块级单例缓存，零主线程长任务阻塞与零逐帧 CPU 开销。
 */

import {
  renderTonearmAssetsToContexts,
  renderVinylMicroSpinToContext,
  renderVinylSurfaceToContext,
  TONEARM_METAL_SIZE,
  TONEARM_SHADOW_SIZE,
  TonearmAssetPair,
  TurntableTheme,
  VINYL_MICRO_SPIN_SIZE,
  VINYL_SURFACE_SIZE,
} from "./vinylTextureCore";

export type { TonearmAssetPair, TurntableTheme };

let cachedSurfaceUrl: string | null = null;
let cachedMicroSpinUrl: string | null = null;
const cachedTonearmAssets: Partial<Record<TurntableTheme, TonearmAssetPair>> = {};

let inFlightVinylPromise: Promise<{ surfaceUrl: string; microSpinUrl: string }> | null = null;
const inFlightTonearmPromises: Partial<Record<TurntableTheme, Promise<TonearmAssetPair>>> = {};

type WorkerResponse =
  | { id: number; kind: "vinyl"; ok: true; surfaceBlob: Blob; microSpinBlob: Blob }
  | { id: number; kind: "tonearm"; ok: true; metalBlob: Blob; shadowBlob: Blob; contactShadowBlob: Blob }
  | { id: number; ok: false; error: string };

let sharedWorker: Worker | null = null;
let nextRequestId = 1;
const pendingWorkerRequests = new Map<
  number,
  { resolve: (res: WorkerResponse) => void; reject: (err: Error) => void }
>();

function canUseOffscreenWorker(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof Worker !== "undefined" &&
    typeof OffscreenCanvas !== "undefined"
  );
}

function getOrCreateVinylWorker(): Worker | null {
  if (!canUseOffscreenWorker()) return null;
  if (sharedWorker) return sharedWorker;

  try {
    const worker = new Worker(new URL("./vinylTexture.worker.ts", import.meta.url), {
      type: "module",
    });

    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const res = event.data;
      const pending = pendingWorkerRequests.get(res.id);
      if (!pending) return;
      pendingWorkerRequests.delete(res.id);
      if (res.ok) {
        pending.resolve(res);
      } else {
        pending.reject(new Error(res.error));
      }
    };

    worker.onerror = (err) => {
      const failure = new Error(err.message || "vinylTexture worker failed");
      pendingWorkerRequests.forEach((p) => p.reject(failure));
      pendingWorkerRequests.clear();
      worker.terminate();
      if (sharedWorker === worker) {
        sharedWorker = null;
      }
    };

    sharedWorker = worker;
    return worker;
  } catch {
    return null;
  }
}

function postWorkerTask(payload: { kind: "vinyl" } | { kind: "tonearm"; theme: TurntableTheme }): Promise<WorkerResponse> {
  const worker = getOrCreateVinylWorker();
  if (!worker) {
    return Promise.reject(new Error("Offscreen worker unavailable"));
  }
  const id = nextRequestId++;
  return new Promise<WorkerResponse>((resolve, reject) => {
    pendingWorkerRequests.set(id, { resolve, reject });
    try {
      worker.postMessage({ id, ...payload });
    } catch (err) {
      pendingWorkerRequests.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function createDomCanvas(size: number): [HTMLCanvasElement, CanvasRenderingContext2D | null] {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  return [canvas, canvas.getContext("2d")];
}

/** 同步生成或读取已缓存的 624×624 静止黑胶表面纹理 URL */
export function getVinylSurfaceDataUrl(): string {
  if (cachedSurfaceUrl) return cachedSurfaceUrl;
  if (typeof document === "undefined") return "";

  const [canvas, ctx] = createDomCanvas(VINYL_SURFACE_SIZE);
  if (!ctx) return "";

  renderVinylSurfaceToContext(ctx);
  cachedSurfaceUrl = canvas.toDataURL("image/png");
  return cachedSurfaceUrl;
}

/** 同步生成或读取已缓存的 312×312 旋转微纹理 URL */
export function getVinylMicroSpinDataUrl(): string {
  if (cachedMicroSpinUrl) return cachedMicroSpinUrl;
  if (typeof document === "undefined") return "";

  const [canvas, ctx] = createDomCanvas(VINYL_MICRO_SPIN_SIZE);
  if (!ctx) return "";

  renderVinylMicroSpinToContext(ctx);
  cachedMicroSpinUrl = canvas.toDataURL("image/png");
  return cachedMicroSpinUrl;
}

/** 同步生成或读取已缓存的唱臂资产组 */
export function getTonearmAssets(theme: TurntableTheme): TonearmAssetPair {
  const existing = cachedTonearmAssets[theme];
  if (existing) return existing;
  if (typeof document === "undefined") {
    return { metalUrl: "", shadowUrl: "", contactShadowUrl: "" };
  }

  const [canvasM, ctxM] = createDomCanvas(TONEARM_METAL_SIZE);
  const [canvasS, ctxS] = createDomCanvas(TONEARM_SHADOW_SIZE);
  const [canvasC, ctxC] = createDomCanvas(TONEARM_SHADOW_SIZE);

  renderTonearmAssetsToContexts(theme, ctxM, ctxS, ctxC);

  const pair: TonearmAssetPair = {
    metalUrl: ctxM ? canvasM.toDataURL("image/png") : "",
    shadowUrl: ctxS ? canvasS.toDataURL("image/png") : "",
    contactShadowUrl: ctxC ? canvasC.toDataURL("image/png") : "",
  };
  cachedTonearmAssets[theme] = pair;
  return pair;
}

export function getCachedVinylSurfaceUrl(): string | null {
  return cachedSurfaceUrl;
}

export function getCachedVinylMicroSpinUrl(): string | null {
  return cachedMicroSpinUrl;
}

export function getCachedTonearmAssets(theme: TurntableTheme): TonearmAssetPair | null {
  return cachedTonearmAssets[theme] ?? null;
}

/** 异步在离屏 Worker 中生成黑胶表面与微纹理 Blob URL（自动去重并降级回主线程同步渲染） */
export function loadVinylDiscAssets(): Promise<{ surfaceUrl: string; microSpinUrl: string }> {
  if (cachedSurfaceUrl && cachedMicroSpinUrl) {
    return Promise.resolve({
      surfaceUrl: cachedSurfaceUrl,
      microSpinUrl: cachedMicroSpinUrl,
    });
  }

  if (inFlightVinylPromise) {
    return inFlightVinylPromise;
  }

  const req = postWorkerTask({ kind: "vinyl" })
    .then((res) => {
      if (!res.ok || res.kind !== "vinyl") {
        throw new Error("Unexpected worker response");
      }
      if (!cachedSurfaceUrl) {
        cachedSurfaceUrl = URL.createObjectURL(res.surfaceBlob);
      }
      if (!cachedMicroSpinUrl) {
        cachedMicroSpinUrl = URL.createObjectURL(res.microSpinBlob);
      }
      return {
        surfaceUrl: cachedSurfaceUrl,
        microSpinUrl: cachedMicroSpinUrl,
      };
    })
    .catch(() => ({
      surfaceUrl: getVinylSurfaceDataUrl(),
      microSpinUrl: getVinylMicroSpinDataUrl(),
    }))
    .finally(() => {
      inFlightVinylPromise = null;
    });

  inFlightVinylPromise = req;
  return req;
}

/** 异步在离屏 Worker 中生成指定主题的 4× 唱臂资产组 Blob URL（自动去重并降级回主线程） */
export function loadTonearmAssets(theme: TurntableTheme): Promise<TonearmAssetPair> {
  const cached = cachedTonearmAssets[theme];
  if (cached) {
    return Promise.resolve(cached);
  }

  const existing = inFlightTonearmPromises[theme];
  if (existing) {
    return existing;
  }

  const req = postWorkerTask({ kind: "tonearm", theme })
    .then((res) => {
      if (!res.ok || res.kind !== "tonearm") {
        throw new Error("Unexpected worker response");
      }
      const pair: TonearmAssetPair = cachedTonearmAssets[theme] ?? {
        metalUrl: URL.createObjectURL(res.metalBlob),
        shadowUrl: URL.createObjectURL(res.shadowBlob),
        contactShadowUrl: URL.createObjectURL(res.contactShadowBlob),
      };
      cachedTonearmAssets[theme] = pair;
      return pair;
    })
    .catch(() => getTonearmAssets(theme))
    .finally(() => {
      delete inFlightTonearmPromises[theme];
    });

  inFlightTonearmPromises[theme] = req;
  return req;
}

/** 空闲时静默预热另一套明暗主题唱臂资产，切换主题时零延迟直出 */
export function preloadOtherTonearmTheme(currentTheme: TurntableTheme): void {
  const otherTheme: TurntableTheme = currentTheme === "dark" ? "light" : "dark";
  if (cachedTonearmAssets[otherTheme] || inFlightTonearmPromises[otherTheme]) {
    return;
  }

  const run = () => {
    void loadTonearmAssets(otherTheme);
  };

  if (typeof window !== "undefined" && "requestIdleCallback" in window) {
    (
      window as Window & {
        requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => number;
      }
    ).requestIdleCallback(run, { timeout: 2000 });
  } else if (typeof setTimeout !== "undefined") {
    setTimeout(run, 120);
  }
}
