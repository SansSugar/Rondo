/**
 * 程序化高分辨率拟真唱机表面资产生成器（Worker OffscreenCanvas 优先，主线程同步 Canvas 兜底）。
 * 包含：
 * - 4× 超采样各向异性黑胶表面与轻量旋转微纹理（主题无关，全局单例缓存）
 * - 主题联动唱机硬件组：3× 超采样 3D 超椭圆底座、4× 旋压铝轴承底座/轴帽、4× 液态铬唱臂与双高度阴影
 */

import {
  BEARING_CANVAS_SIZE,
  BearingAssetPair,
  PLINTH_CANVAS_SIZE,
  PlinthAsset,
  renderBearingAssetsToContexts,
  renderPlinthToContext,
  renderTonearmAssetsToContexts,
  renderTonearmRestToContext,
  renderVinylMicroSpinToContext,
  renderVinylSheenToContext,
  renderVinylSurfaceToContext,
  REST_CANVAS_SIZE,
  TONEARM_METAL_SIZE,
  TONEARM_SHADOW_SIZE,
  TonearmAssetPair,
  TurntableTheme,
  VINYL_MICRO_SPIN_SIZE,
  VINYL_SHEEN_SIZE,
  VINYL_SURFACE_SIZE,
} from "./vinylTextureCore";

export type { BearingAssetPair, PlinthAsset, TonearmAssetPair, TurntableTheme };

export interface ThemeDeckAssets {
  plinthUrl: string;
  bearingBaseUrl: string;
  bearingCapUrl: string;
  restUrl: string;
  metalUrl: string;
  shadowUrl: string;
  contactShadowUrl: string;
}

let cachedSurfaceUrl: string | null = null;
let cachedMicroSpinUrl: string | null = null;
let cachedSheenUrl: string | null = null;
const cachedThemeDeckAssets: Partial<Record<TurntableTheme, ThemeDeckAssets>> = {};

let inFlightVinylPromise: Promise<{
  surfaceUrl: string;
  microSpinUrl: string;
  sheenUrl: string;
}> | null = null;
const inFlightThemeDeckPromises: Partial<Record<TurntableTheme, Promise<ThemeDeckAssets>>> = {};

type WorkerResponse =
  | {
      id: number;
      kind: "vinyl";
      ok: true;
      surfaceBlob: Blob;
      microSpinBlob: Blob;
      sheenBlob: Blob;
    }
  | {
      id: number;
      kind: "themeDeck";
      ok: true;
      plinthBlob: Blob;
      bearingBaseBlob: Blob;
      bearingCapBlob: Blob;
      restBlob: Blob;
      metalBlob: Blob;
      shadowBlob: Blob;
      contactShadowBlob: Blob;
    }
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

function postWorkerTask(
  payload: { kind: "vinyl" } | { kind: "themeDeck"; theme: TurntableTheme }
): Promise<WorkerResponse> {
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

/** 同步生成或读取已缓存的 840×840 静止黑胶表面纹理 URL */
export function getVinylSurfaceDataUrl(): string {
  if (cachedSurfaceUrl) return cachedSurfaceUrl;
  if (typeof document === "undefined") return "";

  const [canvas, ctx] = createDomCanvas(VINYL_SURFACE_SIZE);
  if (!ctx) return "";

  renderVinylSurfaceToContext(ctx);
  cachedSurfaceUrl = canvas.toDataURL("image/png");
  return cachedSurfaceUrl;
}

/** 同步生成或读取已缓存的 840×840 旋转微纹理 URL */
export function getVinylMicroSpinDataUrl(): string {
  if (cachedMicroSpinUrl) return cachedMicroSpinUrl;
  if (typeof document === "undefined") return "";

  const [canvas, ctx] = createDomCanvas(VINYL_MICRO_SPIN_SIZE);
  if (!ctx) return "";

  renderVinylMicroSpinToContext(ctx);
  cachedMicroSpinUrl = canvas.toDataURL("image/png");
  return cachedMicroSpinUrl;
}

/** 同步生成或读取已缓存的 420×420 动态微翘高光呼吸叠层 URL */
export function getVinylSheenDataUrl(): string {
  if (cachedSheenUrl) return cachedSheenUrl;
  if (typeof document === "undefined") return "";

  const [canvas, ctx] = createDomCanvas(VINYL_SHEEN_SIZE);
  if (!ctx) return "";

  renderVinylSheenToContext(ctx);
  cachedSheenUrl = canvas.toDataURL("image/png");
  return cachedSheenUrl;
}

/** 同步生成或读取已缓存的主题唱机全套硬件资产（底座 + 轴承 + 唱臂 + 双影） */
export function getThemeDeckAssets(theme: TurntableTheme): ThemeDeckAssets {
  const existing = cachedThemeDeckAssets[theme];
  if (existing) return existing;
  if (typeof document === "undefined") {
    return {
      plinthUrl: "",
      bearingBaseUrl: "",
      bearingCapUrl: "",
      restUrl: "",
      metalUrl: "",
      shadowUrl: "",
      contactShadowUrl: "",
    };
  }

  const [canvasP, ctxP] = createDomCanvas(PLINTH_CANVAS_SIZE);
  const [canvasBB, ctxBB] = createDomCanvas(BEARING_CANVAS_SIZE);
  const [canvasBC, ctxBC] = createDomCanvas(BEARING_CANVAS_SIZE);
  const [canvasR, ctxR] = createDomCanvas(REST_CANVAS_SIZE);
  const [canvasM, ctxM] = createDomCanvas(TONEARM_METAL_SIZE);
  const [canvasS, ctxS] = createDomCanvas(TONEARM_SHADOW_SIZE);
  const [canvasC, ctxC] = createDomCanvas(TONEARM_SHADOW_SIZE);

  if (ctxP) renderPlinthToContext(theme, ctxP);
  renderBearingAssetsToContexts(theme, ctxBB, ctxBC);
  if (ctxR) renderTonearmRestToContext(theme, ctxR);
  renderTonearmAssetsToContexts(theme, ctxM, ctxS, ctxC);

  const assets: ThemeDeckAssets = {
    plinthUrl: ctxP ? canvasP.toDataURL("image/png") : "",
    bearingBaseUrl: ctxBB ? canvasBB.toDataURL("image/png") : "",
    bearingCapUrl: ctxBC ? canvasBC.toDataURL("image/png") : "",
    restUrl: ctxR ? canvasR.toDataURL("image/png") : "",
    metalUrl: ctxM ? canvasM.toDataURL("image/png") : "",
    shadowUrl: ctxS ? canvasS.toDataURL("image/png") : "",
    contactShadowUrl: ctxC ? canvasC.toDataURL("image/png") : "",
  };
  cachedThemeDeckAssets[theme] = assets;
  return assets;
}

export function getCachedVinylSurfaceUrl(): string | null {
  return cachedSurfaceUrl;
}

export function getCachedVinylMicroSpinUrl(): string | null {
  return cachedMicroSpinUrl;
}

export function getCachedVinylSheenUrl(): string | null {
  return cachedSheenUrl;
}

export function getCachedThemeDeckAssets(theme: TurntableTheme): ThemeDeckAssets | null {
  return cachedThemeDeckAssets[theme] ?? null;
}

/** 异步在离屏 Worker 中生成黑胶表面、旋转微纹理与微翘高光 Blob URL（自动去重并降级回主线程同步渲染） */
export function loadVinylDiscAssets(): Promise<{
  surfaceUrl: string;
  microSpinUrl: string;
  sheenUrl: string;
}> {
  if (cachedSurfaceUrl && cachedMicroSpinUrl && cachedSheenUrl) {
    return Promise.resolve({
      surfaceUrl: cachedSurfaceUrl,
      microSpinUrl: cachedMicroSpinUrl,
      sheenUrl: cachedSheenUrl,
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
      if (!cachedSheenUrl) {
        cachedSheenUrl = URL.createObjectURL(res.sheenBlob);
      }
      return {
        surfaceUrl: cachedSurfaceUrl,
        microSpinUrl: cachedMicroSpinUrl,
        sheenUrl: cachedSheenUrl,
      };
    })
    .catch(() => ({
      surfaceUrl: getVinylSurfaceDataUrl(),
      microSpinUrl: getVinylMicroSpinDataUrl(),
      sheenUrl: getVinylSheenDataUrl(),
    }))
    .finally(() => {
      inFlightVinylPromise = null;
    });

  inFlightVinylPromise = req;
  return req;
}

/** 异步在离屏 Worker 中生成指定主题的唱机全套硬件资产 Blob URL（自动去重并降级回主线程） */
export function loadThemeDeckAssets(theme: TurntableTheme): Promise<ThemeDeckAssets> {
  const cached = cachedThemeDeckAssets[theme];
  if (cached) {
    return Promise.resolve(cached);
  }

  const existing = inFlightThemeDeckPromises[theme];
  if (existing) {
    return existing;
  }

  const req = postWorkerTask({ kind: "themeDeck", theme })
    .then((res) => {
      if (!res.ok || res.kind !== "themeDeck") {
        throw new Error("Unexpected worker response");
      }
      const assets: ThemeDeckAssets = cachedThemeDeckAssets[theme] ?? {
        plinthUrl: URL.createObjectURL(res.plinthBlob),
        bearingBaseUrl: URL.createObjectURL(res.bearingBaseBlob),
        bearingCapUrl: URL.createObjectURL(res.bearingCapBlob),
        restUrl: URL.createObjectURL(res.restBlob),
        metalUrl: URL.createObjectURL(res.metalBlob),
        shadowUrl: URL.createObjectURL(res.shadowBlob),
        contactShadowUrl: URL.createObjectURL(res.contactShadowBlob),
      };
      cachedThemeDeckAssets[theme] = assets;
      return assets;
    })
    .catch(() => getThemeDeckAssets(theme))
    .finally(() => {
      delete inFlightThemeDeckPromises[theme];
    });

  inFlightThemeDeckPromises[theme] = req;
  return req;
}

/** 空闲时静默预热另一套明暗主题硬件资产，切换主题时零延迟直出 */
export function preloadOtherThemeDeck(currentTheme: TurntableTheme): void {
  const otherTheme: TurntableTheme = currentTheme === "dark" ? "light" : "dark";
  if (cachedThemeDeckAssets[otherTheme] || inFlightThemeDeckPromises[otherTheme]) {
    return;
  }

  const run = () => {
    void loadThemeDeckAssets(otherTheme);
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
