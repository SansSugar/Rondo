import type { AmbientPalette } from "./colorPaletteCore";
import type { CoverCropResult } from "./coverEdgeCore";

type WorkerResponse =
  | { id: number; kind: "palette"; ok: true; palette: AmbientPalette }
  | { id: number; kind: "crop"; ok: true; crop: CoverCropResult }
  | { id: number; ok: false; error: string };

interface PendingRequest {
  resolve: (res: WorkerResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const WORKER_TIMEOUT_MS = 8000;

let sharedWorker: Worker | null = null;
let nextRequestId = 1;
const pendingRequests = new Map<number, PendingRequest>();

/**
 * 仅允许本地协议与数据 URI 在 Worker 内 fetch（外部 https 交由主线程 new Image() 降级以恪守最小 CSP）。
 */
function canAnalyzeInWorker(url: string): boolean {
  if (
    typeof window === "undefined" ||
    typeof Worker === "undefined" ||
    typeof OffscreenCanvas === "undefined" ||
    typeof createImageBitmap !== "function"
  ) {
    return false;
  }

  return (
    url.startsWith("http://rondo-cover.localhost/") ||
    url.startsWith("rondo-cover://") ||
    url.startsWith("data:") ||
    url.startsWith("blob:") ||
    url.startsWith("/")
  );
}

function getOrCreateWorker(): Worker | null {
  if (sharedWorker) return sharedWorker;
  try {
    const worker = new Worker(new URL("./coverAnalyzer.worker.ts", import.meta.url), {
      type: "module",
    });

    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const res = event.data;
      const pending = pendingRequests.get(res.id);
      if (!pending) return;
      pendingRequests.delete(res.id);
      clearTimeout(pending.timer);
      if (res.ok) {
        pending.resolve(res);
      } else {
        pending.reject(new Error(res.error));
      }
    };

    worker.onerror = (err) => {
      const failure = new Error(err.message || "coverAnalyzer worker failed");
      pendingRequests.forEach((p) => {
        clearTimeout(p.timer);
        p.reject(failure);
      });
      pendingRequests.clear();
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

function runWorkerTask(payload: { kind: "palette" | "crop"; url: string }): Promise<WorkerResponse | null> {
  if (!canAnalyzeInWorker(payload.url)) {
    return Promise.resolve(null);
  }
  const worker = getOrCreateWorker();
  if (!worker) {
    return Promise.resolve(null);
  }

  const id = nextRequestId++;
  return new Promise<WorkerResponse | null>((resolve) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      resolve(null);
    }, WORKER_TIMEOUT_MS);

    pendingRequests.set(id, {
      timer,
      resolve: (res) => resolve(res),
      reject: () => resolve(null),
    });

    try {
      worker.postMessage({ id, ...payload });
    } catch {
      clearTimeout(timer);
      pendingRequests.delete(id);
      resolve(null);
    }
  });
}

/** 在后台 Worker 中提取封面调色板；不可用或失败时返回 `null` 以便调用方降级主线程。 */
export async function analyzePaletteInWorker(url: string): Promise<AmbientPalette | null> {
  const res = await runWorkerTask({ kind: "palette", url });
  if (res && res.ok && res.kind === "palette") {
    return res.palette;
  }
  return null;
}

/** 在后台 Worker 中分析封面白边裁切；不可用或失败时返回 `null` 以便调用方降级主线程。 */
export async function analyzeCropInWorker(url: string): Promise<CoverCropResult | null> {
  const res = await runWorkerTask({ kind: "crop", url });
  if (res && res.ok && res.kind === "crop") {
    return res.crop;
  }
  return null;
}
