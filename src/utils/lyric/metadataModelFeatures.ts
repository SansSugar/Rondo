/**
 * 语言无关的歌词行特征提取与通用确定性结构兜底（与 `lyric_ml/features.py` 1:1 对齐）。
 *
 * 零 DOM / 零 Tauri 依赖，可在 Web Worker、浏览器主线程及 Node 对拍脚本中直接运行。
 */

import type { LyricLineRole } from "./interlude";

export const MODEL_MAX_BYTES = 128;
export const MODEL_HEAD_BYTES = 96;
export const MODEL_TAIL_BYTES = 32;
export const MODEL_NUM_FEAT_DIM = 36;

export const LABEL_SINGING = 0;
export const LABEL_METADATA = 1;
export const LABEL_MARKER = 2;
export const LABEL_EMPTY = 3;

export const ID_TO_ROLE: readonly LyricLineRole[] = [
  "singing",
  "metadata",
  "marker",
  "empty",
];

export interface MinimalLyricLine {
  time_ms: number;
  text: string;
}

export interface TrackMetaInput {
  title?: string;
  artist?: string;
  album?: string;
  durationMs?: number;
}

const textEncoder = new TextEncoder();

const TAG_PREFIX_RE = /^\[[A-Za-z]{1,8}\s*[:：].*\]$/;
const LRC_TAG_GUARD_RE =
  /^\[(?:ti|ar|al|by|hash|sign|qq|total|offset|length|re|ve|id)\s*[:：].*\]$/i;
const COPYRIGHT_GUARD_RE = /(?:©|℗|all\s+rights\s+reserved)/i;
const VERSION_SUFFIX_RE =
  /\s*[\(\[（【][^)\]）】]*(?:live|remaster|ver|version|edit|mix|acoustic|demo|instrumental|ost|伴奏|纯音乐|现场|版)[^)\]）】]*[\)\]）】]\s*$/i;
const VERSION_STRIP_GLOBAL_RE =
  /\s*[\(\[（【][^)\]）】]*(?:live|remaster|ver|version|edit|mix|acoustic|demo|instrumental|radio|伴奏|纯音乐|现场|版)[^)\]）】]*[\)\]）】]\s*/gi;
const FEAT_SUFFIX_RE = /\s+(?:feat\.?|ft\.?)\s+.+$/i;
const STRIP_PUNCT_RE =
  /[\s\.,!?;:\"'`~@#$%^&*()_+\-=\[\]{}|\\/<>·•，。！？；：“”‘’（）【】《》、—–…]+/g;
const SIMPLE_NON_WORD_RE =
  /[^\w\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+/g;
const DASH_SEP_RE = /\s[-–—]\s/;
const DASH_SPLIT_RE = /^(.+?)\s*[-–—]\s*(.+)$/;
const TOKEN_RE =
  /[a-z0-9\u00c0-\u024f\u0400-\u04ff\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+/gi;
const SENTENCE_END_RE = /[。！？!?]/;

const MUSIC_SYMS = new Set(["♪", "♫", "♬", "♩", "🎵", "🎶"]);
const COPYRIGHT_SYMS = new Set(["©", "℗", "®", "™"]);
const SENTENCE_END_SYMS = new Set(["。", "！", "？", "!", "?"]);
const BRACKET_PAIRS: readonly [string, string][] = [
  ["(", ")"],
  ["[", "]"],
  ["（", "）"],
  ["【", "】"],
  ["{", "}"],
];

function encodeUtf8BytesInto(
  text: string,
  target: Uint16Array,
  rowOffset: number
): number {
  const raw = textEncoder.encode(text.trim());
  const n = raw.length;
  if (n === 0) return 0;
  if (n <= MODEL_MAX_BYTES) {
    for (let i = 0; i < n; i++) {
      target[rowOffset + i] = raw[i] + 1;
    }
  } else {
    for (let i = 0; i < MODEL_HEAD_BYTES; i++) {
      target[rowOffset + i] = raw[i] + 1;
    }
    const tailStart = n - MODEL_TAIL_BYTES;
    for (let i = 0; i < MODEL_TAIL_BYTES; i++) {
      target[rowOffset + MODEL_HEAD_BYTES + i] = raw[tailStart + i] + 1;
    }
  }
  return n;
}

function normToken(raw: string): string {
  let s = raw.trim().toLowerCase();
  s = s.replace(VERSION_SUFFIX_RE, "");
  s = s.replace(FEAT_SUFFIX_RE, "");
  s = s.replace(STRIP_PUNCT_RE, " ");
  return s.replace(/\s+/g, " ").trim();
}

function normSimple(raw: string): string {
  let s = raw.trim().toLowerCase().replace(VERSION_STRIP_GLOBAL_RE, "");
  s = s.replace(SIMPLE_NON_WORD_RE, " ");
  return s.replace(/\s+/g, " ").trim();
}

function charBigramsOrTokens(s: string): Set<string> {
  const toks = new Set<string>();
  if (!s) return toks;
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(s)) !== null) {
    if (m[0]) toks.add(m[0].toLowerCase());
  }
  const cjk: string[] = [];
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp >= 0x3400 && cp <= 0x9fff) ||
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0xac00 && cp <= 0xd7af)
    ) {
      cjk.push(ch);
    }
  }
  if (cjk.length >= 2) {
    for (let i = 0; i < cjk.length - 1; i++) {
      toks.add(cjk[i] + cjk[i + 1]);
    }
  } else if (cjk.length === 1) {
    toks.add(cjk[0]);
  }
  return toks;
}

function overlapRatio(needle: Set<string>, hay: Set<string>): number {
  if (needle.size === 0 || hay.size === 0) return 0;
  let hit = 0;
  needle.forEach((tok) => {
    if (hay.has(tok)) hit++;
  });
  return hit / needle.size;
}

function findColonIdx(t: string): number {
  const c1 = t.indexOf(":");
  const c2 = t.indexOf("：");
  if (c1 === -1) return c2;
  if (c2 === -1) return c1;
  return Math.min(c1, c2);
}

const UNICODE_ALNUM_RE = /[\p{L}\p{N}]/u;

function isPureSymbol(t: string): boolean {
  if (!t) return false;
  return !UNICODE_ALNUM_RE.test(t);
}

function isBracketWrapped(t: string): boolean {
  if (t.length < 2) return false;
  for (const [lo, hi] of BRACKET_PAIRS) {
    if (t.startsWith(lo) && t.endsWith(hi)) return true;
  }
  return false;
}

function scriptRatios(t: string): [number, number, number, number, number] {
  const n = t.length;
  if (n === 0) return [0, 0, 0, 0, 0];
  let digits = 0;
  let latin = 0;
  let cjk = 0;
  let spaces = 0;
  let upper = 0;
  for (let i = 0; i < n; i++) {
    const ch = t[i];
    if (/\s/.test(ch)) {
      spaces++;
      continue;
    }
    const cp = ch.charCodeAt(0);
    if (cp >= 0x30 && cp <= 0x39) {
      digits++;
    } else if (
      (cp >= 0x41 && cp <= 0x5a) ||
      (cp >= 0x61 && cp <= 0x7a) ||
      (cp >= 0xc0 && cp <= 0x024f)
    ) {
      latin++;
      if (ch !== ch.toLowerCase() && ch === ch.toUpperCase()) {
        upper++;
      }
    } else if (
      (cp >= 0x3400 && cp <= 0x9fff) ||
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0xac00 && cp <= 0xd7af)
    ) {
      cjk++;
    }
  }
  const nonSpace = Math.max(1, n - spaces);
  return [
    digits / nonSpace,
    latin / nonSpace,
    cjk / nonSpace,
    spaces / n,
    upper / Math.max(1, latin),
  ];
}

export interface ExtractedTrackFeatures {
  byteIds: Uint16Array; // [L * 128]
  numFeats: Float32Array; // [L * 36]
  isEmpty: Uint8Array; // [L]
  seqLen: number;
}

export function extractTrackFeatures(
  lines: readonly MinimalLyricLine[],
  meta: TrackMetaInput
): ExtractedTrackFeatures {
  const n = lines.length;
  const byteIds = new Uint16Array(n * MODEL_MAX_BYTES);
  const numFeats = new Float32Array(n * MODEL_NUM_FEAT_DIM);
  const isEmpty = new Uint8Array(n);
  if (n === 0) {
    return { byteIds, numFeats, isEmpty, seqLen: 0 };
  }

  const texts = new Array<string>(n);
  const times = new Array<number>(n);
  const nonEmptyLens: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = (lines[i].text || "").trim();
    texts[i] = t;
    times[i] = Math.trunc(lines[i].time_ms || 0);
    if (t) nonEmptyLens.push(t.length);
  }

  nonEmptyLens.sort((a, b) => a - b);
  const medianLen = Math.max(
    1,
    nonEmptyLens.length > 0 ? nonEmptyLens[nonEmptyLens.length >> 1] : 1
  );

  const title = meta.title || "";
  const artist = meta.artist || "";
  const album = meta.album || "";
  const durationMs = Math.trunc(meta.durationMs || 0);

  const normTitle = normToken(title);
  const normArtist = normToken(artist);
  const normAlbum = normToken(album);
  const titleToks = charBigramsOrTokens(normTitle);
  const artistParts = artist
    .split(/[/、,&]/)
    .map((p) => normToken(p))
    .filter(Boolean);
  const artistToks = charBigramsOrTokens(normArtist);
  const albumToks = charBigramsOrTokens(normAlbum);

  const colonFlags = new Uint8Array(n);
  const slashFlags = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const t = texts[i];
    if (findColonIdx(t) >= 0) colonFlags[i] = 1;
    if (t.includes("/") || t.includes("／")) slashFlags[i] = 1;
  }

  const invDenomN = 1 / Math.max(1, n - 1);

  for (let i = 0; i < n; i++) {
    const t = texts[i];
    const ts = times[i];
    const fo = i * MODEL_NUM_FEAT_DIM;

    if (!t) {
      isEmpty[i] = 1;
      numFeats[fo + 0] = i * invDenomN;
      numFeats[fo + 1] = Math.log1p(i) / 5.0;
      numFeats[fo + 2] = Math.log1p(n - 1 - i) / 5.0;
      numFeats[fo + 3] = i === 0 ? 1 : 0;
      numFeats[fo + 4] = i === n - 1 ? 1 : 0;
      numFeats[fo + 5] = Math.min(1.5, Math.log1p(Math.max(0, ts) / 1000) / 6.0);
      numFeats[fo + 10] = 1;
      continue;
    }

    const rawBytesLen = encodeUtf8BytesInto(t, byteIds, i * MODEL_MAX_BYTES);
    const charLen = t.length;

    const dtPrev = i > 0 ? ts - times[i - 1] : ts;
    const dtNext =
      i < n - 1 ? times[i + 1] - ts : durationMs > ts ? durationMs - ts : 0;

    const colonIdx = findColonIdx(t);
    const hasColon = colonIdx >= 0;
    const colonPosRatio = hasColon ? colonIdx / Math.max(1, charLen) : -0.1;
    const colonLeftShort =
      hasColon &&
      colonIdx > 0 &&
      colonIdx <= 16 &&
      !SENTENCE_END_RE.test(t.slice(0, colonIdx))
        ? 1
        : 0;

    const [digitR, latinR, cjkR, spaceR, upperR] = scriptRatios(t);
    const normT = normToken(t);
    const tToks = charBigramsOrTokens(normT);

    const exactTitle = normTitle && normT === normTitle ? 1 : 0;
    const hasTitle =
      normTitle && normTitle.length >= 2 && normT.includes(normTitle) ? 1 : 0;
    const exactArtist =
      (normArtist && normT === normArtist) ||
      artistParts.some((p) => p && normT === p)
        ? 1
        : 0;
    const hasArtist =
      (normArtist && normArtist.length >= 2 && normT.includes(normArtist)) ||
      artistParts.some((p) => p.length >= 2 && normT.includes(p))
        ? 1
        : 0;
    const hasAlbum =
      normAlbum && normAlbum.length >= 3 && normT.includes(normAlbum) ? 1 : 0;

    let hasMusic = 0;
    let hasCopyright = 0;
    let hasSentEnd = 0;
    for (const ch of t) {
      if (!hasMusic && MUSIC_SYMS.has(ch)) hasMusic = 1;
      if (!hasCopyright && COPYRIGHT_SYMS.has(ch)) hasCopyright = 1;
      if (!hasSentEnd && SENTENCE_END_SYMS.has(ch)) hasSentEnd = 1;
    }

    numFeats[fo + 0] = i * invDenomN;
    numFeats[fo + 1] = Math.min(1.5, Math.log1p(i) / 5.0);
    numFeats[fo + 2] = Math.min(1.5, Math.log1p(n - 1 - i) / 5.0);
    numFeats[fo + 3] = i === 0 ? 1 : 0;
    numFeats[fo + 4] = i === n - 1 ? 1 : 0;
    numFeats[fo + 5] = Math.min(1.5, Math.log1p(Math.max(0, ts) / 1000) / 6.0);
    numFeats[fo + 6] = Math.min(
      1.5,
      Math.log1p(Math.max(0, dtPrev) / 1000) / 5.0
    );
    numFeats[fo + 7] = Math.min(
      1.5,
      Math.log1p(Math.max(0, dtNext) / 1000) / 5.0
    );
    numFeats[fo + 8] = i > 0 && dtPrev >= 0 && dtPrev <= 1100 ? 1 : 0;
    numFeats[fo + 9] = i < n - 1 && dtNext >= 0 && dtNext <= 1100 ? 1 : 0;
    numFeats[fo + 10] = 0;
    numFeats[fo + 11] = Math.min(1.5, Math.log1p(charLen) / 5.0);
    numFeats[fo + 12] = Math.min(1.5, Math.log1p(rawBytesLen) / 5.5);
    numFeats[fo + 13] = TAG_PREFIX_RE.test(t) ? 1 : 0;
    numFeats[fo + 14] = hasColon ? 1 : 0;
    numFeats[fo + 15] = colonPosRatio;
    numFeats[fo + 16] = colonLeftShort;
    numFeats[fo + 17] = slashFlags[i];
    numFeats[fo + 18] = t.includes("｜") || t.includes("|") ? 1 : 0;
    numFeats[fo + 19] = t.includes("@") ? 1 : 0;
    numFeats[fo + 20] = hasCopyright;
    numFeats[fo + 21] = DASH_SEP_RE.test(t) ? 1 : 0;
    numFeats[fo + 22] = isBracketWrapped(t) ? 1 : 0;
    numFeats[fo + 23] = hasMusic;
    numFeats[fo + 24] = hasSentEnd;
    numFeats[fo + 25] = isPureSymbol(t) ? 1 : 0;
    numFeats[fo + 26] = digitR;
    numFeats[fo + 27] = latinR;
    numFeats[fo + 28] = cjkR;
    numFeats[fo + 29] = spaceR;
    numFeats[fo + 30] = upperR;
    numFeats[fo + 31] = Math.max(
      exactTitle,
      hasTitle * 0.7,
      overlapRatio(titleToks, tToks) * 0.6
    );
    numFeats[fo + 32] = Math.max(
      exactArtist,
      hasArtist * 0.7,
      overlapRatio(artistToks, tToks) * 0.6
    );
    numFeats[fo + 33] = Math.max(
      hasAlbum * 0.7,
      overlapRatio(albumToks, tToks) * 0.5
    );
    numFeats[fo + 34] = Math.min(3.0, charLen / medianLen) / 3.0;
    const prevSep = i > 0 && (colonFlags[i - 1] === 1 || slashFlags[i - 1] === 1);
    const nextSep =
      i < n - 1 && (colonFlags[i + 1] === 1 || slashFlags[i + 1] === 1);
    numFeats[fo + 35] = 0.5 * (prevSep ? 1 : 0) + 0.5 * (nextSep ? 1 : 0);
  }

  return { byteIds, numFeats, isEmpty, seqLen: n };
}

/**
 * 零语种词表偏置的通用确定性结构兜底（1:1 复刻 `eval_v3_and_guard.py`）。
 */
export function applyStructuralGuard(
  lines: readonly MinimalLyricLine[],
  meta: TrackMetaInput,
  predIds: Int32Array
): LyricLineRole[] {
  const n = predIds.length;
  const out = new Int32Array(predIds);
  if (n === 0) return [];

  const normTitle = normSimple(meta.title || "");
  const normArtist = normSimple(meta.artist || "");
  const artistParts = new Set(
    (meta.artist || "")
      .split(/[/、,&]/)
      .map((p) => normSimple(p))
      .filter(Boolean)
  );

  // 1. 标准 LRC 头标签 & 明确版权符号兜底
  for (let i = 0; i < n; i++) {
    if (out[i] === LABEL_EMPTY) continue;
    const txt = (lines[i].text || "").trim();
    if (LRC_TAG_GUARD_RE.test(txt) || COPYRIGHT_GUARD_RE.test(txt)) {
      out[i] = LABEL_METADATA;
    }
  }

  // 2. 首行双向精确匹配 `title - artist` 或 `artist - title`（不伤纯歌名首句）
  if (normTitle && (normArtist || artistParts.size > 0)) {
    const checkCount = Math.min(2, n);
    for (let i = 0; i < checkCount; i++) {
      if (out[i] !== LABEL_SINGING) continue;
      if ((lines[i].time_ms || 0) > 6000) continue;
      const txt = (lines[i].text || "").trim();
      if (txt.length > 60 || SENTENCE_END_RE.test(txt)) continue;
      const m = DASH_SPLIT_RE.exec(txt);
      if (!m) continue;
      const left = normSimple(m[1]);
      const right = normSimple(m[2]);
      const matchTA =
        left === normTitle && (right === normArtist || artistParts.has(right));
      const matchAT =
        right === normTitle && (left === normArtist || artistParts.has(left));
      if (matchTA || matchAT) {
        out[i] = LABEL_METADATA;
      }
    }
  }

  // 3. 前导夹心修复：第 0..11 行前面全是非唱词、自身短无句末标点且紧接 >=2 行连续 metadata
  let changed = true;
  while (changed) {
    changed = false;
    const limit = Math.min(12, n);
    for (let i = 0; i < limit; i++) {
      if (out[i] !== LABEL_SINGING) continue;
      let hasPrevSinging = false;
      for (let k = 0; k < i; k++) {
        if (out[k] === LABEL_SINGING) {
          hasPrevSinging = true;
          break;
        }
      }
      if (hasPrevSinging) break;
      if ((lines[i].time_ms || 0) > 25000) break;
      const txt = (lines[i].text || "").trim();
      if (txt.length > 32 || SENTENCE_END_RE.test(txt)) break;
      let metaRun = 0;
      const endJ = Math.min(n, i + 7);
      for (let j = i + 1; j < endJ; j++) {
        if (out[j] === LABEL_METADATA) {
          metaRun++;
        } else if (out[j] === LABEL_EMPTY || out[j] === LABEL_MARKER) {
          continue;
        } else {
          break;
        }
      }
      if (metaRun >= 2) {
        out[i] = LABEL_METADATA;
        changed = true;
        break;
      }
    }
  }

  // 4. 尾部孤立夹心修复：末 8 行内被 metadata 前后包夹的短无句末标点行
  if (n >= 3) {
    const startTail = Math.max(1, n - 8);
    for (let i = startTail; i < n - 1; i++) {
      if (out[i] !== LABEL_SINGING) continue;
      const txt = (lines[i].text || "").trim();
      if (txt.length > 28 || SENTENCE_END_RE.test(txt)) continue;
      if (out[i - 1] === LABEL_METADATA && out[i + 1] === LABEL_METADATA) {
        out[i] = LABEL_METADATA;
      }
    }
  }

  // 5. 前导同值 KV 顺延：紧跟在前导 metadata 块后的短键 KV 行，若右侧值（长度 >= 2）
  // 已在该块内某条 metadata 的右侧值中出现过（如公司/团队/制作人兼任罕见职衔），顺延标为 metadata
  const leadingMetaVals = new Set<string>();
  for (let i = 0; i < n; i++) {
    if (out[i] === LABEL_EMPTY || out[i] === LABEL_MARKER) continue;
    const txt = (lines[i].text || "").trim();
    const colonIdx = findColonIdx(txt);
    if (out[i] === LABEL_METADATA) {
      if (colonIdx > 0) {
        const val = txt.slice(colonIdx + 1).trim().toLowerCase().replace(/\s+/g, " ");
        if (val.length >= 2) leadingMetaVals.add(val);
      }
      continue;
    }
    if (out[i] === LABEL_SINGING && leadingMetaVals.size > 0 && colonIdx > 0 && colonIdx <= 12) {
      const key = txt.slice(0, colonIdx).trim();
      const val = txt.slice(colonIdx + 1).trim().toLowerCase().replace(/\s+/g, " ");
      if (
        val.length >= 2 &&
        !SENTENCE_END_RE.test(key) &&
        !key.startsWith("【") &&
        !key.startsWith("[") &&
        leadingMetaVals.has(val)
      ) {
        out[i] = LABEL_METADATA;
        continue;
      }
    }
    break;
  }

  const roles = new Array<LyricLineRole>(n);
  for (let i = 0; i < n; i++) {
    roles[i] = ID_TO_ROLE[out[i]] ?? "singing";
  }
  return roles;
}
