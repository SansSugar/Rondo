import {
  AmbientPalette,
  COLOR_SAMPLE_SIZE,
  extractPaletteFromPixels,
} from "./colorPaletteCore";
import {
  analyzeRgbaBorder,
  CoverCropResult,
  EDGE_ANALYSIS_SIZE,
} from "./coverEdgeCore";

type WorkerRequest =
  | { id: number; kind: "palette"; url: string }
  | { id: number; kind: "crop"; url: string };

type WorkerResponse =
  | { id: number; kind: "palette"; ok: true; palette: AmbientPalette }
  | { id: number; kind: "crop"; ok: true; crop: CoverCropResult }
  | { id: number; ok: false; error: string };

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: WorkerResponse) => void;
};

let paletteCanvas: OffscreenCanvas | null = null;
let paletteCtx: OffscreenCanvasRenderingContext2D | null = null;
let cropCanvas: OffscreenCanvas | null = null;
let cropCtx: OffscreenCanvasRenderingContext2D | null = null;

function getPaletteCtx(): OffscreenCanvasRenderingContext2D {
  if (!paletteCanvas || !paletteCtx) {
    paletteCanvas = new OffscreenCanvas(COLOR_SAMPLE_SIZE, COLOR_SAMPLE_SIZE);
    paletteCtx = paletteCanvas.getContext("2d", { willReadFrequently: true });
  }
  if (!paletteCtx) {
    throw new Error("OffscreenCanvas 2d context unavailable for palette");
  }
  return paletteCtx;
}

function getCropCtx(): OffscreenCanvasRenderingContext2D {
  if (!cropCanvas || !cropCtx) {
    cropCanvas = new OffscreenCanvas(EDGE_ANALYSIS_SIZE, EDGE_ANALYSIS_SIZE);
    cropCtx = cropCanvas.getContext("2d", { willReadFrequently: true });
  }
  if (!cropCtx) {
    throw new Error("OffscreenCanvas 2d context unavailable for crop");
  }
  return cropCtx;
}

interface BitmapDecodeEntry {
  promise: Promise<ImageBitmap>;
  refs: number;
}

// 同一封面并发触发调色板萃取与白边检测时复用单次拉取与位图解码，使用完毕立即释放显存
const inFlightBitmaps = new Map<string, BitmapDecodeEntry>();

async function decodeUrlToBitmap(url: string): Promise<ImageBitmap> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Cover fetch failed: ${response.status}`);
  }
  const blob = await response.blob();
  return createImageBitmap(blob);
}

function acquireBitmap(url: string): BitmapDecodeEntry {
  const existing = inFlightBitmaps.get(url);
  if (existing) {
    existing.refs += 1;
    return existing;
  }

  const entry: BitmapDecodeEntry = {
    refs: 1,
    promise: decodeUrlToBitmap(url).finally(() => {
      if (inFlightBitmaps.get(url) === entry) {
        inFlightBitmaps.delete(url);
      }
    }),
  };
  inFlightBitmaps.set(url, entry);
  return entry;
}

workerScope.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  const entry = acquireBitmap(req.url);
  let bitmap: ImageBitmap | null = null;

  try {
    bitmap = await entry.promise;
    const w = bitmap.width;
    const h = bitmap.height;
    if (w <= 0 || h <= 0) {
      throw new Error("Invalid cover image dimensions");
    }

    if (req.kind === "palette") {
      const ctx = getPaletteCtx();
      ctx.clearRect(0, 0, COLOR_SAMPLE_SIZE, COLOR_SAMPLE_SIZE);
      ctx.drawImage(bitmap, 0, 0, COLOR_SAMPLE_SIZE, COLOR_SAMPLE_SIZE);
      const imageData = ctx.getImageData(0, 0, COLOR_SAMPLE_SIZE, COLOR_SAMPLE_SIZE);
      const palette = extractPaletteFromPixels(
        imageData.data,
        COLOR_SAMPLE_SIZE,
        COLOR_SAMPLE_SIZE
      );
      workerScope.postMessage({ id: req.id, kind: "palette", ok: true, palette });
      return;
    }

    // 对齐 CSS object-cover 语义：先取中心 1:1 方形区域再缩放至分析画布
    const side = Math.min(w, h);
    const sx = (w - side) / 2;
    const sy = (h - side) / 2;
    const ctx = getCropCtx();
    ctx.clearRect(0, 0, EDGE_ANALYSIS_SIZE, EDGE_ANALYSIS_SIZE);
    ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, EDGE_ANALYSIS_SIZE, EDGE_ANALYSIS_SIZE);
    const imgData = ctx.getImageData(0, 0, EDGE_ANALYSIS_SIZE, EDGE_ANALYSIS_SIZE).data;
    const crop = analyzeRgbaBorder(imgData, EDGE_ANALYSIS_SIZE, 1.0);
    workerScope.postMessage({ id: req.id, kind: "crop", ok: true, crop });
  } catch (err) {
    workerScope.postMessage({
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    entry.refs -= 1;
    if (entry.refs === 0 && bitmap) {
      bitmap.close();
    }
  }
};
