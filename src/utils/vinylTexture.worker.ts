import {
  renderTonearmAssetsToContexts,
  renderVinylMicroSpinToContext,
  renderVinylSurfaceToContext,
  TONEARM_METAL_SIZE,
  TONEARM_SHADOW_SIZE,
  TurntableTheme,
  VINYL_MICRO_SPIN_SIZE,
  VINYL_SURFACE_SIZE,
} from "./vinylTextureCore";

type WorkerRequest =
  | { id: number; kind: "vinyl" }
  | { id: number; kind: "tonearm"; theme: TurntableTheme };

type WorkerResponse =
  | { id: number; kind: "vinyl"; ok: true; surfaceBlob: Blob; microSpinBlob: Blob }
  | { id: number; kind: "tonearm"; ok: true; metalBlob: Blob; shadowBlob: Blob; contactShadowBlob: Blob }
  | { id: number; ok: false; error: string };

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: WorkerResponse) => void;
};

async function encodeOffscreenPng(canvas: OffscreenCanvas): Promise<Blob> {
  return canvas.convertToBlob({ type: "image/png" });
}

workerScope.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  try {
    if (req.kind === "vinyl") {
      const surfaceCanvas = new OffscreenCanvas(VINYL_SURFACE_SIZE, VINYL_SURFACE_SIZE);
      const surfaceCtx = surfaceCanvas.getContext("2d");
      const microCanvas = new OffscreenCanvas(VINYL_MICRO_SPIN_SIZE, VINYL_MICRO_SPIN_SIZE);
      const microCtx = microCanvas.getContext("2d");
      if (!surfaceCtx || !microCtx) {
        throw new Error("OffscreenCanvas 2d context unavailable");
      }

      renderVinylSurfaceToContext(surfaceCtx);
      renderVinylMicroSpinToContext(microCtx);

      const [surfaceBlob, microSpinBlob] = await Promise.all([
        encodeOffscreenPng(surfaceCanvas),
        encodeOffscreenPng(microCanvas),
      ]);

      workerScope.postMessage({
        id: req.id,
        kind: "vinyl",
        ok: true,
        surfaceBlob,
        microSpinBlob,
      });
      return;
    }

    const metalCanvas = new OffscreenCanvas(TONEARM_METAL_SIZE, TONEARM_METAL_SIZE);
    const shadowCanvas = new OffscreenCanvas(TONEARM_SHADOW_SIZE, TONEARM_SHADOW_SIZE);
    const contactCanvas = new OffscreenCanvas(TONEARM_SHADOW_SIZE, TONEARM_SHADOW_SIZE);

    const ctxM = metalCanvas.getContext("2d");
    const ctxS = shadowCanvas.getContext("2d");
    const ctxC = contactCanvas.getContext("2d");
    if (!ctxM || !ctxS || !ctxC) {
      throw new Error("OffscreenCanvas 2d context unavailable for tonearm");
    }

    renderTonearmAssetsToContexts(req.theme, ctxM, ctxS, ctxC);

    const [metalBlob, shadowBlob, contactShadowBlob] = await Promise.all([
      encodeOffscreenPng(metalCanvas),
      encodeOffscreenPng(shadowCanvas),
      encodeOffscreenPng(contactCanvas),
    ]);

    workerScope.postMessage({
      id: req.id,
      kind: "tonearm",
      ok: true,
      metalBlob,
      shadowBlob,
      contactShadowBlob,
    });
  } catch (err) {
    workerScope.postMessage({
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
