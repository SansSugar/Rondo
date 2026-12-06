import {
  BEARING_CANVAS_SIZE,
  PLINTH_CANVAS_SIZE,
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
  TurntableTheme,
  VINYL_MICRO_SPIN_SIZE,
  VINYL_SHEEN_SIZE,
  VINYL_SURFACE_SIZE,
} from "./vinylTextureCore";

type WorkerRequest =
  | { id: number; kind: "vinyl" }
  | { id: number; kind: "themeDeck"; theme: TurntableTheme };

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
      const sheenCanvas = new OffscreenCanvas(VINYL_SHEEN_SIZE, VINYL_SHEEN_SIZE);
      const sheenCtx = sheenCanvas.getContext("2d");
      if (!surfaceCtx || !microCtx || !sheenCtx) {
        throw new Error("OffscreenCanvas 2d context unavailable");
      }

      renderVinylSurfaceToContext(surfaceCtx);
      renderVinylMicroSpinToContext(microCtx);
      renderVinylSheenToContext(sheenCtx);

      const [surfaceBlob, microSpinBlob, sheenBlob] = await Promise.all([
        encodeOffscreenPng(surfaceCanvas),
        encodeOffscreenPng(microCanvas),
        encodeOffscreenPng(sheenCanvas),
      ]);

      workerScope.postMessage({
        id: req.id,
        kind: "vinyl",
        ok: true,
        surfaceBlob,
        microSpinBlob,
        sheenBlob,
      });
      return;
    }

    const plinthCanvas = new OffscreenCanvas(PLINTH_CANVAS_SIZE, PLINTH_CANVAS_SIZE);
    const bearingBaseCanvas = new OffscreenCanvas(BEARING_CANVAS_SIZE, BEARING_CANVAS_SIZE);
    const bearingCapCanvas = new OffscreenCanvas(BEARING_CANVAS_SIZE, BEARING_CANVAS_SIZE);
    const restCanvas = new OffscreenCanvas(REST_CANVAS_SIZE, REST_CANVAS_SIZE);
    const metalCanvas = new OffscreenCanvas(TONEARM_METAL_SIZE, TONEARM_METAL_SIZE);
    const shadowCanvas = new OffscreenCanvas(TONEARM_SHADOW_SIZE, TONEARM_SHADOW_SIZE);
    const contactCanvas = new OffscreenCanvas(TONEARM_SHADOW_SIZE, TONEARM_SHADOW_SIZE);

    const ctxP = plinthCanvas.getContext("2d");
    const ctxBB = bearingBaseCanvas.getContext("2d");
    const ctxBC = bearingCapCanvas.getContext("2d");
    const ctxR = restCanvas.getContext("2d");
    const ctxM = metalCanvas.getContext("2d");
    const ctxS = shadowCanvas.getContext("2d");
    const ctxC = contactCanvas.getContext("2d");

    if (!ctxP || !ctxBB || !ctxBC || !ctxR || !ctxM || !ctxS || !ctxC) {
      throw new Error("OffscreenCanvas 2d context unavailable for themeDeck");
    }

    renderPlinthToContext(req.theme, ctxP);
    renderBearingAssetsToContexts(req.theme, ctxBB, ctxBC);
    renderTonearmRestToContext(req.theme, ctxR);
    renderTonearmAssetsToContexts(req.theme, ctxM, ctxS, ctxC);

    const [
      plinthBlob,
      bearingBaseBlob,
      bearingCapBlob,
      restBlob,
      metalBlob,
      shadowBlob,
      contactShadowBlob,
    ] = await Promise.all([
      encodeOffscreenPng(plinthCanvas),
      encodeOffscreenPng(bearingBaseCanvas),
      encodeOffscreenPng(bearingCapCanvas),
      encodeOffscreenPng(restCanvas),
      encodeOffscreenPng(metalCanvas),
      encodeOffscreenPng(shadowCanvas),
      encodeOffscreenPng(contactCanvas),
    ]);

    workerScope.postMessage({
      id: req.id,
      kind: "themeDeck",
      ok: true,
      plinthBlob,
      bearingBaseBlob,
      bearingCapBlob,
      restBlob,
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
