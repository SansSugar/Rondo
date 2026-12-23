/**
 * 歌词元信息小模型后台推理 Worker。
 *
 * 设计要点：
 * - 权重（`v3a_light` + `v3b_mid` INT8，总计 ~213 KB）懒加载并常驻内存；
 * - 单槽位最新优先（Coalescing）：快速切歌期间仅保留最新一首待算任务，
 *   避免 Worker 消息队列堆积造成切歌停下后迟迟无法收敛。
 */

import type { LyricLineRole } from "./interlude";
import {
  EnsembleMember,
  ModelPackageMeta,
  loadLyricModelFromBuffers,
  predictLyricRolesEnsemble,
} from "./metadataModelCore";
import type { MinimalLyricLine, TrackMetaInput } from "./metadataModelFeatures";

const MODEL_SPECS: readonly { name: string; weight: number }[] = [
  { name: "v3a_light", weight: 0.4 },
  { name: "v3b_mid", weight: 0.6 },
];
const ENSEMBLE_SINGING_BIAS = 0.8;

export type WorkerInboundMessage =
  | { type: "warmup" }
  | {
      type: "predict";
      reqId: number;
      key: string;
      lines: MinimalLyricLine[];
      meta: TrackMetaInput;
    };

export type WorkerOutboundMessage =
  | { type: "ready"; ok: boolean; error?: string }
  | {
      type: "result";
      reqId: number;
      key: string;
      ok: true;
      roles: LyricLineRole[];
    }
  | { type: "result"; reqId: number; key: string; ok: false; error: string };

let loadedMembers: EnsembleMember[] | null = null;
let loadPromise: Promise<EnsembleMember[]> | null = null;
let loadFailed = false;

let isProcessing = false;
let pendingTask: Extract<WorkerInboundMessage, { type: "predict" }> | null = null;

async function ensureModelsLoaded(): Promise<EnsembleMember[]> {
  if (loadedMembers) return loadedMembers;
  if (loadFailed) {
    throw new Error("lyric metadata model previously failed to load");
  }
  if (!loadPromise) {
    loadPromise = (async () => {
      const members = await Promise.all(
        MODEL_SPECS.map(async ({ name, weight }) => {
          const [metaRes, binRes] = await Promise.all([
            fetch(`/lyric-model/${name}.json`),
            fetch(`/lyric-model/${name}.bin`),
          ]);
          if (!metaRes.ok || !binRes.ok) {
            throw new Error(`Failed to fetch lyric model asset: ${name}`);
          }
          const [meta, buf] = await Promise.all([
            metaRes.json() as Promise<ModelPackageMeta>,
            binRes.arrayBuffer(),
          ]);
          return {
            model: loadLyricModelFromBuffers(meta, buf),
            weight,
          };
        })
      );
      loadedMembers = members;
      return members;
    })().catch((err) => {
      loadFailed = true;
      loadPromise = null;
      throw err;
    });
  }
  return loadPromise;
}

async function flushLatestTask(): Promise<void> {
  if (isProcessing) return;
  isProcessing = true;
  try {
    while (pendingTask) {
      // 取出最新任务并清空槽位；推理期间若又收到新切歌请求，会覆盖 pendingTask 供下轮直接消费
      const task = pendingTask;
      pendingTask = null;
      try {
        const members = await ensureModelsLoaded();
        const roles = predictLyricRolesEnsemble(
          members,
          task.lines,
          task.meta,
          ENSEMBLE_SINGING_BIAS
        );
        const msg: WorkerOutboundMessage = {
          type: "result",
          reqId: task.reqId,
          key: task.key,
          ok: true,
          roles,
        };
        self.postMessage(msg);
      } catch (err) {
        const msg: WorkerOutboundMessage = {
          type: "result",
          reqId: task.reqId,
          key: task.key,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
        self.postMessage(msg);
      }
    }
  } finally {
    isProcessing = false;
  }
}

self.onmessage = (event: MessageEvent<WorkerInboundMessage>) => {
  const data = event.data;
  if (!data) return;

  if (data.type === "warmup") {
    void ensureModelsLoaded()
      .then(() => {
        const msg: WorkerOutboundMessage = { type: "ready", ok: true };
        self.postMessage(msg);
      })
      .catch((err) => {
        const msg: WorkerOutboundMessage = {
          type: "ready",
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
        self.postMessage(msg);
      });
    return;
  }

  if (data.type === "predict") {
    pendingTask = data;
    void flushLatestTask();
  }
};
