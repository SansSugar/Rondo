/**
 * 零依赖纯 TypeScript 字节级 Line-CNN + Track-BiGRU + Linear-Chain CRF 推理核。
 *
 * 支持直接加载由 `lyric_ml/train_model.py` 导出的对称 INT8 量化二进制包
 * （`v3a_light` 51 KB + `v3b_mid` 162 KB，总计 ~213 KB），无需 ONNX Runtime 或任何外部依赖。
 */

import type { LyricLineRole } from "./interlude";
import {
  LABEL_EMPTY,
  LABEL_SINGING,
  MODEL_MAX_BYTES,
  MODEL_NUM_FEAT_DIM,
  MinimalLyricLine,
  TrackMetaInput,
  applyStructuralGuard,
  extractTrackFeatures,
} from "./metadataModelFeatures";

const NUM_CLASSES = 4;

export interface ModelTensorMeta {
  name: string;
  dtype: "f32" | "i8";
  shape: number[];
  offset: number;
  length: number;
  scale: number;
}

export interface ModelPackageMeta {
  arch: {
    max_bytes: number;
    num_feat_dim: number;
    labels: string[];
    emb_dim: number;
    conv_channels: number;
    line_dim: number;
    gru_hidden: number;
    gru_layers: number;
  };
  singing_bias?: number;
  tensors: ModelTensorMeta[];
  bin_bytes: number;
}

interface GruLayerWeights {
  wIhFwd: Float32Array;
  wHhFwd: Float32Array;
  bIhFwd: Float32Array;
  bHhFwd: Float32Array;
  wIhRev: Float32Array;
  wHhRev: Float32Array;
  bIhRev: Float32Array;
  bHhRev: Float32Array;
}

export interface LoadedLyricModel {
  arch: ModelPackageMeta["arch"];
  byteEmb: Float32Array;
  conv3W: Float32Array;
  conv3B: Float32Array;
  conv5W: Float32Array;
  conv5B: Float32Array;
  lineProjW: Float32Array;
  lineProjB: Float32Array;
  fuseProjW: Float32Array;
  fuseProjB: Float32Array;
  fuseNormW: Float32Array;
  fuseNormB: Float32Array;
  gruLayers: GruLayerWeights[];
  clsW: Float32Array;
  clsB: Float32Array;
  crfTrans: Float32Array; // [4 * 4]
  crfStart: Float32Array; // [4]
  crfEnd: Float32Array; // [4]
}

function silu(x: number): number {
  return x / (1 + Math.exp(-x));
}

function sigmoid(x: number): number {
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

function dequantizeTensor(
  rawBytes: Uint8Array,
  info: ModelTensorMeta
): Float32Array {
  const view = new DataView(
    rawBytes.buffer,
    rawBytes.byteOffset + info.offset,
    info.length
  );
  if (info.dtype === "f32") {
    const count = info.length >> 2;
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = view.getFloat32(i * 4, true);
    }
    return out;
  }
  const scale = info.scale;
  const out = new Float32Array(info.length);
  for (let i = 0; i < info.length; i++) {
    out[i] = view.getInt8(i) * scale;
  }
  return out;
}

export function loadLyricModelFromBuffers(
  meta: ModelPackageMeta,
  binBuffer: ArrayBuffer
): LoadedLyricModel {
  const raw = new Uint8Array(binBuffer);
  const map = new Map<string, Float32Array>();
  for (const t of meta.tensors) {
    map.set(t.name, dequantizeTensor(raw, t));
  }
  const get = (name: string): Float32Array => {
    const arr = map.get(name);
    if (!arr) throw new Error(`Missing tensor in lyric model: ${name}`);
    return arr;
  };

  const gruLayers: GruLayerWeights[] = [];
  for (let l = 0; l < meta.arch.gru_layers; l++) {
    gruLayers.push({
      wIhFwd: get(`gru.weight_ih_l${l}`),
      wHhFwd: get(`gru.weight_hh_l${l}`),
      bIhFwd: get(`gru.bias_ih_l${l}`),
      bHhFwd: get(`gru.bias_hh_l${l}`),
      wIhRev: get(`gru.weight_ih_l${l}_reverse`),
      wHhRev: get(`gru.weight_hh_l${l}_reverse`),
      bIhRev: get(`gru.bias_ih_l${l}_reverse`),
      bHhRev: get(`gru.bias_hh_l${l}_reverse`),
    });
  }

  return {
    arch: meta.arch,
    byteEmb: get("byte_emb.weight"),
    conv3W: get("conv3.proj.weight"),
    conv3B: get("conv3.proj.bias"),
    conv5W: get("conv5.proj.weight"),
    conv5B: get("conv5.proj.bias"),
    lineProjW: get("line_proj.weight"),
    lineProjB: get("line_proj.bias"),
    fuseProjW: get("fuse_proj.weight"),
    fuseProjB: get("fuse_proj.bias"),
    fuseNormW: get("fuse_norm.weight"),
    fuseNormB: get("fuse_norm.bias"),
    gruLayers,
    clsW: get("classifier.weight"),
    clsB: get("classifier.bias"),
    crfTrans: get("crf.transitions"),
    crfStart: get("crf.start_transitions"),
    crfEnd: get("crf.end_transitions"),
  };
}

function runGruDirection(
  input: Float32Array, // [seqLen * inDim]
  seqLen: number,
  inDim: number,
  hidden: number,
  wIh: Float32Array,
  wHh: Float32Array,
  bIh: Float32Array,
  bHh: Float32Array,
  reverse: boolean,
  out: Float32Array, // [seqLen * 2 * hidden]
  outColOffset: number
): void {
  const gateDim = hidden * 3;
  const h = new Float32Array(hidden);
  const hNext = new Float32Array(hidden);
  const xGate = new Float32Array(gateDim);
  const hGate = new Float32Array(gateDim);
  const outStride = hidden * 2;

  for (let step = 0; step < seqLen; step++) {
    const t = reverse ? seqLen - 1 - step : step;
    const xBase = t * inDim;

    for (let g = 0; g < gateDim; g++) {
      let sx = bIh[g];
      const wRow = g * inDim;
      for (let i = 0; i < inDim; i++) {
        sx += wIh[wRow + i] * input[xBase + i];
      }
      xGate[g] = sx;

      let sh = bHh[g];
      const whRow = g * hidden;
      for (let j = 0; j < hidden; j++) {
        sh += wHh[whRow + j] * h[j];
      }
      hGate[g] = sh;
    }

    const oBase = t * outStride + outColOffset;
    for (let j = 0; j < hidden; j++) {
      const r = sigmoid(xGate[j] + hGate[j]);
      const z = sigmoid(xGate[hidden + j] + hGate[hidden + j]);
      const n = Math.tanh(
        xGate[hidden * 2 + j] + r * hGate[hidden * 2 + j]
      );
      const val = (1 - z) * n + z * h[j];
      hNext[j] = val;
      out[oBase + j] = val;
    }
    h.set(hNext);
  }
}

export function forwardEmissions(
  model: LoadedLyricModel,
  byteIds: Uint16Array,
  numFeats: Float32Array,
  isEmpty: Uint8Array,
  seqLen: number
): Float32Array {
  const { emb_dim: embDim, conv_channels: convCh, line_dim: lineDim, gru_hidden: gruH } =
    model.arch;
  const emissions = new Float32Array(seqLen * NUM_CLASSES);
  if (seqLen === 0) return emissions;

  // 复用单行编码临时缓冲，避免整首歌内高频小分配
  const embBuf = new Float32Array(MODEL_MAX_BYTES * embDim);
  const h3Mean = new Float32Array(convCh);
  const h3Max = new Float32Array(convCh);
  const h5Mean = new Float32Array(convCh);
  const h5Max = new Float32Array(convCh);
  const pooled = new Float32Array(convCh * 4);
  const lineVec = new Float32Array(lineDim);
  const fuseInDim = lineDim + MODEL_NUM_FEAT_DIM;
  const fuseIn = new Float32Array(fuseInDim);
  const fused = new Float32Array(seqLen * lineDim);

  const w3Stride = embDim * 3;
  const w5Stride = embDim * 5;

  for (let row = 0; row < seqLen; row++) {
    const fBase = row * MODEL_NUM_FEAT_DIM;
    const outBase = row * lineDim;

    if (isEmpty[row] === 1) {
      lineVec.fill(0);
    } else {
      const bBase = row * MODEL_MAX_BYTES;
      let validBytes = 0;
      for (let p = 0; p < MODEL_MAX_BYTES; p++) {
        const id = byteIds[bBase + p];
        if (id !== 0) validBytes++;
        const embSrc = id * embDim;
        const embDst = p * embDim;
        for (let e = 0; e < embDim; e++) {
          embBuf[embDst + e] = model.byteEmb[embSrc + e];
        }
      }

      const denom = Math.max(1, validBytes);
      h3Mean.fill(0);
      h5Mean.fill(0);
      h3Max.fill(-1e4);
      h5Max.fill(-1e4);

      if (validBytes > 0) {
        for (let p = 0; p < MODEL_MAX_BYTES; p++) {
          if (byteIds[bBase + p] === 0) continue;

          // Conv1d k=3 (padding=1)
          for (let o = 0; o < convCh; o++) {
            let acc3 = model.conv3B[o];
            const w3Row = o * w3Stride;
            for (let c = 0; c < embDim; c++) {
              const wc = w3Row + c * 3;
              if (p > 0) acc3 += embBuf[(p - 1) * embDim + c] * model.conv3W[wc];
              acc3 += embBuf[p * embDim + c] * model.conv3W[wc + 1];
              if (p < MODEL_MAX_BYTES - 1) {
                acc3 += embBuf[(p + 1) * embDim + c] * model.conv3W[wc + 2];
              }
            }
            const v3 = silu(acc3);
            h3Mean[o] += v3;
            if (v3 > h3Max[o]) h3Max[o] = v3;
          }

          // Conv1d k=5 (padding=2)
          for (let o = 0; o < convCh; o++) {
            let acc5 = model.conv5B[o];
            const w5Row = o * w5Stride;
            for (let c = 0; c < embDim; c++) {
              const wc = w5Row + c * 5;
              if (p >= 2) acc5 += embBuf[(p - 2) * embDim + c] * model.conv5W[wc];
              if (p >= 1) acc5 += embBuf[(p - 1) * embDim + c] * model.conv5W[wc + 1];
              acc5 += embBuf[p * embDim + c] * model.conv5W[wc + 2];
              if (p + 1 < MODEL_MAX_BYTES) {
                acc5 += embBuf[(p + 1) * embDim + c] * model.conv5W[wc + 3];
              }
              if (p + 2 < MODEL_MAX_BYTES) {
                acc5 += embBuf[(p + 2) * embDim + c] * model.conv5W[wc + 4];
              }
            }
            const v5 = silu(acc5);
            h5Mean[o] += v5;
            if (v5 > h5Max[o]) h5Max[o] = v5;
          }
        }

        const invDenom = 1 / denom;
        for (let o = 0; o < convCh; o++) {
          pooled[o] = h3Mean[o] * invDenom;
          pooled[convCh + o] = h3Max[o];
          pooled[convCh * 2 + o] = h5Mean[o] * invDenom;
          pooled[convCh * 3 + o] = h5Max[o];
        }
      } else {
        pooled.fill(0);
      }

      const poolDim = convCh * 4;
      for (let d = 0; d < lineDim; d++) {
        let acc = model.lineProjB[d];
        const wRow = d * poolDim;
        for (let k = 0; k < poolDim; k++) {
          acc += model.lineProjW[wRow + k] * pooled[k];
        }
        lineVec[d] = silu(acc);
      }
    }

    fuseIn.set(lineVec, 0);
    for (let k = 0; k < MODEL_NUM_FEAT_DIM; k++) {
      fuseIn[lineDim + k] = numFeats[fBase + k];
    }

    let sum = 0;
    for (let d = 0; d < lineDim; d++) {
      let acc = model.fuseProjB[d];
      const wRow = d * fuseInDim;
      for (let k = 0; k < fuseInDim; k++) {
        acc += model.fuseProjW[wRow + k] * fuseIn[k];
      }
      fused[outBase + d] = acc;
      sum += acc;
    }
    const mean = sum / lineDim;
    let varSum = 0;
    for (let d = 0; d < lineDim; d++) {
      const diff = fused[outBase + d] - mean;
      varSum += diff * diff;
    }
    const invStd = 1 / Math.sqrt(varSum / lineDim + 1e-5);
    for (let d = 0; d < lineDim; d++) {
      const norm =
        (fused[outBase + d] - mean) * invStd * model.fuseNormW[d] +
        model.fuseNormB[d];
      fused[outBase + d] = silu(norm);
    }
  }

  // 多层双向 GRU
  let curIn = fused;
  let curInDim = lineDim;
  let gruOut = new Float32Array(seqLen * gruH * 2);
  for (let l = 0; l < model.gruLayers.length; l++) {
    const lw = model.gruLayers[l];
    if (l > 0) {
      gruOut = new Float32Array(seqLen * gruH * 2);
    }
    runGruDirection(curIn, seqLen, curInDim, gruH, lw.wIhFwd, lw.wHhFwd, lw.bIhFwd, lw.bHhFwd, false, gruOut, 0);
    runGruDirection(curIn, seqLen, curInDim, gruH, lw.wIhRev, lw.wHhRev, lw.bIhRev, lw.bHhRev, true, gruOut, gruH);
    curIn = gruOut;
    curInDim = gruH * 2;
  }

  // Classifier + 空行硬掩码
  const clsInDim = gruH * 2;
  for (let t = 0; t < seqLen; t++) {
    const eBase = t * NUM_CLASSES;
    if (isEmpty[t] === 1) {
      emissions[eBase + 0] = -30;
      emissions[eBase + 1] = -30;
      emissions[eBase + 2] = -30;
      emissions[eBase + LABEL_EMPTY] = 30;
      continue;
    }
    const gBase = t * clsInDim;
    for (let c = 0; c < NUM_CLASSES; c++) {
      let acc = model.clsB[c];
      const wRow = c * clsInDim;
      for (let k = 0; k < clsInDim; k++) {
        acc += model.clsW[wRow + k] * gruOut[gBase + k];
      }
      emissions[eBase + c] = c === LABEL_EMPTY ? acc - 30 : acc;
    }
  }

  return emissions;
}

function viterbiDecode(
  emissions: Float32Array,
  seqLen: number,
  trans: Float32Array,
  startTrans: Float32Array,
  endTrans: Float32Array
): Int32Array {
  const path = new Int32Array(seqLen);
  if (seqLen === 0) return path;

  const score = new Float32Array(NUM_CLASSES);
  const nextScore = new Float32Array(NUM_CLASSES);
  const backptr = new Int32Array(seqLen * NUM_CLASSES);

  for (let c = 0; c < NUM_CLASSES; c++) {
    score[c] = startTrans[c] + emissions[c];
  }

  for (let t = 1; t < seqLen; t++) {
    const eBase = t * NUM_CLASSES;
    const bpBase = t * NUM_CLASSES;
    for (let to = 0; to < NUM_CLASSES; to++) {
      let bestVal = -Infinity;
      let bestPrev = 0;
      for (let from = 0; from < NUM_CLASSES; from++) {
        const cand = score[from] + trans[from * NUM_CLASSES + to];
        if (cand > bestVal) {
          bestVal = cand;
          bestPrev = from;
        }
      }
      nextScore[to] = bestVal + emissions[eBase + to];
      backptr[bpBase + to] = bestPrev;
    }
    score.set(nextScore);
  }

  let bestLast = 0;
  let bestEnd = -Infinity;
  for (let c = 0; c < NUM_CLASSES; c++) {
    const cand = score[c] + endTrans[c];
    if (cand > bestEnd) {
      bestEnd = cand;
      bestLast = c;
    }
  }

  path[seqLen - 1] = bestLast;
  for (let t = seqLen - 2; t >= 0; t--) {
    path[t] = backptr[(t + 1) * NUM_CLASSES + path[t + 1]];
  }
  return path;
}

export interface EnsembleMember {
  model: LoadedLyricModel;
  weight: number;
}

/**
 * 双模型加权融合推理 + 偏置校准 + 通用确定性结构兜底。
 */
export function predictLyricRolesEnsemble(
  members: readonly EnsembleMember[],
  lines: readonly MinimalLyricLine[],
  meta: TrackMetaInput,
  singingBias = 0.8
): LyricLineRole[] {
  if (lines.length === 0 || members.length === 0) return [];
  const feat = extractTrackFeatures(lines, meta);
  const seqLen = feat.seqLen;

  const avgEm = new Float32Array(seqLen * NUM_CLASSES);
  const avgTrans = new Float32Array(NUM_CLASSES * NUM_CLASSES);
  const avgStart = new Float32Array(NUM_CLASSES);
  const avgEnd = new Float32Array(NUM_CLASSES);

  for (const { model, weight } of members) {
    const em = forwardEmissions(
      model,
      feat.byteIds,
      feat.numFeats,
      feat.isEmpty,
      seqLen
    );
    for (let i = 0; i < avgEm.length; i++) {
      avgEm[i] += weight * em[i];
    }
    for (let i = 0; i < avgTrans.length; i++) {
      avgTrans[i] += weight * model.crfTrans[i];
    }
    for (let i = 0; i < NUM_CLASSES; i++) {
      avgStart[i] += weight * model.crfStart[i];
      avgEnd[i] += weight * model.crfEnd[i];
    }
  }

  if (singingBias !== 0) {
    for (let t = 0; t < seqLen; t++) {
      if (feat.isEmpty[t] === 0) {
        avgEm[t * NUM_CLASSES + LABEL_SINGING] += singingBias;
      }
    }
  }

  const predIds = viterbiDecode(avgEm, seqLen, avgTrans, avgStart, avgEnd);
  return applyStructuralGuard(lines, meta, predIds);
}
