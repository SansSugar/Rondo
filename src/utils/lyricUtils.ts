import { LyricLine, Track } from "../types/library";
import {
  estimateLyricTimingWeight,
  LyricMeasureOptions,
  wrapLyricText,
} from "./lyricWrap";

const CREDIT_CHINESE_KEY_RE =
  /(?:作词|填词|谱曲|作曲|编曲|演唱|原唱|翻唱|主唱|和声|和音|伴唱|混音|缩混|母带|录音|制作|监制|吉他|贝斯|鼓|钢琴|键盘|弦乐|管乐|小提琴|大提琴|萨克斯|策划|企划|统筹|文案|设计|美工|视觉|发行|出品|厂牌|版权|鸣谢|感谢|翻译|校对|后期|总监|指导|工作室|录音棚|录音室|混音室|母带室|^词$|^曲$|^唱$|^编$|^混$|^录$|.*(?:手|师)$)/;

const CREDIT_ENGLISH_KEY_RE =
  /\b(?:lyrics?|lyricist|words|music|composer|composed\s+by|arranger?|arranged\s+by|vocal|vocals|singer|artist|feat\.?|producer|produced\s+by|executive\s+producer|mix|mixed\s+by|mixing|master|mastering|mastered\s+by|engineer|recording|recorded\s+at|studios?|records?|label|publisher|copyright|credits?|op|sp|translator|translation|guitar|piano|bass|drums?|violin|cello|sax|synth)\b/i;

const NON_CREDIT_DIALOGUE_KEY_RE =
  /^(男|女|合|齐|童|众人|旁白|问|答|他说|她说|我说|boy|girl|chorus|note|he\s+said|she\s+said|i\s+said)$/i;

const LOOSE_CHINESE_CREDIT_PREFIX_RE =
  /^(?:作词|填词|谱曲|作曲|编曲|演唱|原唱|翻唱|主唱|和声|和音|伴唱|混音|缩混|母带|录音|制作人?|监制|吉他|贝斯|钢琴|键盘|弦乐|管乐|小提琴|大提琴|萨克斯|策划|企划|统筹|发行|出品|厂牌|版权|鸣谢|录音棚|录音室|混音室|母带室|词|曲|唱|编|混|录)\s+(.+)$/;

const LOOSE_ENGLISH_CREDIT_PREFIX_RE =
  /^(?:lyrics?(?:\s+by)?|lyricist|words(?:\s+by)?|music(?:\s+by)?|composed\s+by|composer|arranged\s+by|arranger|produced\s+by|executive\s+producer|producer|mixed\s+by|mixing|mastered\s+by|mastering|recorded\s+at|recording|vocals?\s+by|op|sp)\s+(.+)$/i;

// 剥离版本括号与合作歌手尾注，避免音频标签带 "(Live)" 等后缀时无法命中歌词首行歌名
function normalizeTrackToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s*[\(\[（【][^)\]）】]*(?:live|remaster|ver|version|edit|mix|acoustic|demo|instrumental|伴奏|纯音乐|现场|版)[^)\]）】]*[\)\]）】]\s*$/gi, "")
    .replace(/\s+(?:feat\.?|ft\.?)\s+.+$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

// 仅限前导块或尾部块调用，避免在正文区把以“吉他/钢琴”等词开头的正常唱词误判为演职员行
function isLooseCreditLine(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 44) return false;
  if (isMetadataLine(t, true)) return true;
  if (/[。！？!?]/.test(t)) return false;

  const cnMatch = t.match(LOOSE_CHINESE_CREDIT_PREFIX_RE);
  if (cnMatch) {
    const val = cnMatch[1].trim();
    if (val.length > 0 && val.length <= 32) return true;
  }

  const enMatch = t.match(LOOSE_ENGLISH_CREDIT_PREFIX_RE);
  if (enMatch) {
    const val = enMatch[1].trim();
    if (val.length > 0 && val.length <= 36) return true;
  }

  return false;
}

// 严格要求标准标签、明确版权句柄或带冒号的演职员词根，避免误伤正文中含 studio/records/时间/冒号的唱词
export function isMetadataLine(text: string, _isEarlyPhase: boolean = false): boolean {
  const t = text.trim();
  if (!t) return false;

  if (/^\[?(ti|ar|al|by|hash|sign|qq|total|offset)\s*[:：]/i.test(t)) {
    return true;
  }

  if (
    /@\s*[\w.-]+/.test(t) ||
    /(?:copyright|\(c\)|\(p\)|©|℗|all\s+rights\s+reserved)/i.test(t)
  ) {
    return true;
  }

  const kvMatch = t.match(/^([^\n:：,，.。!！?？"“'”\(\)\[\]]{1,28})\s*[:：]\s*(.+)$/);
  if (kvMatch) {
    const key = kvMatch[1].trim();
    const val = kvMatch[2].trim();

    if (/^\d{1,2}$/.test(key) && /^\d{2}\b/.test(val)) {
      return false;
    }
    if (/^(https?|ftp)$/i.test(key)) {
      return false;
    }
    if (NON_CREDIT_DIALOGUE_KEY_RE.test(key)) {
      return false;
    }

    if (CREDIT_CHINESE_KEY_RE.test(key) || CREDIT_ENGLISH_KEY_RE.test(key)) {
      return true;
    }
  }

  return false;
}

export function isInstrumentalMarkerLine(text: string): boolean {
  const t = text.trim().replace(/^[\(\[\{（【\s]+|[\)\]\}）】\s]+$/g, "");
  if (!t) return false;
  return /^(?:\/\/+|~+|～+|…+|\.+|-+|—+|=+|\*+|[♪♫♬♩]+(?:\s*[♪♫♬♩]+)*|music|interlude|instrumental|intro|outro|music\s*break|solo|(?:guitar|piano|sax|saxophone|violin|cello|drum|drums|bass|synth|keyboard|flute|trumpet)\s*solo|间奏|前奏|尾奏|伴奏|纯音乐(?:[，,\s]*请欣赏)?|音乐|过门|间奏中|尾奏中)$/i.test(
    t
  );
}

export function isIntroNonSingingLine(
  line: LyricLine,
  index: number,
  track: Track | null
): boolean {
  const text = (line.text || "").trim();
  if (!text) return true;

  if (isInstrumentalMarkerLine(text)) return true;

  if (isLooseCreditLine(text)) {
    return true;
  }

  if (index < 8 && line.time_ms <= 25000 && track) {
    const title = normalizeTrackToken(track.title || "");
    const artist = normalizeTrackToken(track.artist || "");
    const lowerText = normalizeTrackToken(text);
    if (title && artist && lowerText.includes(title) && lowerText.includes(artist)) return true;
    if (index < 3 && line.time_ms <= 10000) {
      if (title && lowerText === title) return true;
      if (artist && lowerText === artist) return true;
    }
  }

  return false;
}

export function isJapaneseText(text: string): boolean {
  return /[\u3040-\u309F\u30A0-\u30FF]/.test(text);
}

export const KARAOKE_UNPLAYED_COLOR = "rgba(15, 23, 42, 0.36)";
export const KARAOKE_PLAYED_COLOR = "#0F172A";
export const KARAOKE_DARK_UNPLAYED_COLOR = "rgba(226, 232, 240, 0.36)";
export const KARAOKE_DARK_PLAYED_COLOR = "#F1F5F9";

export function applyLineKaraokeStyle(
  el: HTMLSpanElement | null,
  prog: number,
  accentColor: string,
  isDark: boolean = false
) {
  if (!el) return;

  const playedColor = isDark ? KARAOKE_DARK_PLAYED_COLOR : KARAOKE_PLAYED_COLOR;
  const unplayedColor = isDark ? KARAOKE_DARK_UNPLAYED_COLOR : KARAOKE_UNPLAYED_COLOR;

  if (prog <= 0) {
    el.style.backgroundImage = "none";
    el.style.backgroundClip = "unset";
    el.style.webkitBackgroundClip = "unset";
    el.style.color = unplayedColor;
    return;
  }

  if (prog >= 100) {
    el.style.backgroundImage = "none";
    el.style.backgroundClip = "unset";
    el.style.webkitBackgroundClip = "unset";
    el.style.color = playedColor;
    return;
  }

  const leadWidth = Math.min(8, prog * 1.5);
  const trailWidth = Math.min(6, (100 - prog) * 1.5);

  const p1 = Math.max(0, prog - trailWidth).toFixed(1);
  const p2 = prog.toFixed(1);
  const p3 = Math.min(100, prog + leadWidth).toFixed(1);

  el.style.backgroundImage = `linear-gradient(90deg, ${playedColor} 0%, ${playedColor} ${p1}%, ${accentColor} ${p2}%, ${unplayedColor} ${p3}%, ${unplayedColor} 100%)`;
  el.style.backgroundClip = "text";
  el.style.webkitBackgroundClip = "text";
  el.style.color = "transparent";
}

export type BackdropTone = "light" | "dark";

export function applyAdaptiveKaraokeStyle(
  el: HTMLElement | null,
  prog: number | null,
  backdropTone: BackdropTone,
  accentColor: string,
  vertical: boolean = false
) {
  if (!el) return;

  const playedColor = backdropTone === "light" ? "#0F172A" : "#F8FAFC";
  const unplayedColor =
    backdropTone === "light" ? "rgba(15, 23, 42, 0.35)" : "rgba(248, 250, 252, 0.44)";

  if (prog === null || prog >= 100) {
    el.style.backgroundImage = "none";
    el.style.backgroundClip = "unset";
    el.style.webkitBackgroundClip = "unset";
    el.style.color = playedColor;
    return;
  }

  if (prog <= 0) {
    el.style.backgroundImage = "none";
    el.style.backgroundClip = "unset";
    el.style.webkitBackgroundClip = "unset";
    el.style.color = unplayedColor;
    return;
  }

  const leadWidth = Math.min(8, prog * 1.5);
  const trailWidth = Math.min(6, (100 - prog) * 1.5);

  const p1 = Math.max(0, prog - trailWidth).toFixed(1);
  const p2 = prog.toFixed(1);
  const p3 = Math.min(100, prog + leadWidth).toFixed(1);
  const deg = vertical ? "180deg" : "90deg";

  el.style.backgroundImage = `linear-gradient(${deg}, ${playedColor} 0%, ${playedColor} ${p1}%, ${accentColor} ${p2}%, ${unplayedColor} ${p3}%, ${unplayedColor} 100%)`;
  el.style.backgroundClip = "text";
  el.style.webkitBackgroundClip = "text";
  el.style.color = "transparent";
}

// 使用 mask-image 替代 background-clip: text，避免底层文字阴影穿透并允许 CSS 颜色平滑过渡
export function applyFeatheredMaskProgress(
  el: HTMLElement | null,
  prog: number | null,
  vertical: boolean = false
) {
  if (!el) return;

  if (prog === null || prog >= 100) {
    el.style.opacity = "1";
    el.style.maskImage = "none";
    el.style.webkitMaskImage = "none";
    return;
  }

  if (prog <= 0) {
    el.style.opacity = "0";
    el.style.maskImage = "none";
    el.style.webkitMaskImage = "none";
    return;
  }

  const trail = Math.min(4.5, prog * 0.9);
  const lead = Math.min(5.5, (100 - prog) * 0.9);
  const pStart = Math.max(0, prog - trail).toFixed(2);
  const pEnd = Math.min(100, prog + lead).toFixed(2);
  const deg = vertical ? "180deg" : "90deg";
  const mask = `linear-gradient(${deg}, #000 0%, #000 ${pStart}%, transparent ${pEnd}%, transparent 100%)`;

  el.style.opacity = "1";
  el.style.maskImage = mask;
  el.style.webkitMaskImage = mask;
}

export type LyricLineRole = "singing" | "marker" | "empty" | "metadata";
export type InterludePlacement = "above" | "below" | "in-place" | "";

export interface InterludeSpan {
  kind: "intro" | "marker-line" | "gap" | "outro";
  startMs: number;
  endMs: number;
  hideBeforeEndMs: number;
  anchorLineIndex: number;
  placement: "above" | "below" | "in-place";
  /** 起点是否为字数估算所得；用于决定播放期是否启用实时频谱人声延后保护 */
  isEstimated?: boolean;
}

export interface LyricStructure {
  roles: LyricLineRole[];
  singingIndices: number[];
  firstSingingIdx: number;
  lastSingingIdx: number;
  prevSingingIdxByLine: number[];
  nextSingingIdxByLine: number[];
  spans: InterludeSpan[];
}

export interface InterludeStateInfo {
  isInterlude: boolean;
  progress: number;
  label: "前奏" | "间奏" | "尾奏" | "";
  remainSec: number;
  stage: number;
  mode: "intro" | "marker-line" | "gap" | "outro" | "";
  placement?: InterludePlacement;
  anchorLineIndex?: number;
  spanStartMs?: number;
  spanEndMs?: number;
  isEstimated?: boolean;
}

const EMPTY_INTERLUDE_STATE: InterludeStateInfo = {
  isInterlude: false,
  progress: 0,
  label: "",
  remainSec: 0,
  stage: 0,
  mode: "",
  placement: "",
  anchorLineIndex: -1,
  isEstimated: false,
};

export function findLyricIndexAt(lyrics: LyricLine[], positionMs: number): number {
  if (!lyrics || lyrics.length === 0 || positionMs < lyrics[0].time_ms) {
    return -1;
  }
  let lo = 0;
  let hi = lyrics.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lyrics[mid].time_ms <= positionMs) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function computeLyricUnits(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const cjkMatches = trimmed.match(/[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/g);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkText = trimmed.replace(/[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/g, " ");
  const latinMatches = nonCjkText.match(/[A-Za-z0-9']+/g);
  const latinWords = latinMatches ? latinMatches.length : 0;
  // 为拖音拉长符号与多段拟声连接给予额外权重，减少慢歌尾音被低估的概率
  const sustainMatches = trimmed.match(/(?:~+|～+|ー+|-+(?=[A-Za-z]))/g);
  const sustainBonus = sustainMatches ? sustainMatches.length * 1.4 : 0;
  return Math.max(1, cjkCount + latinWords * 1.2 + sustainBonus);
}

// 钳制在合理区间内，防止短叹词漏检间奏或超长句提前触发胶囊
export function estimateVocalDurationMs(
  line: LyricLine,
  msPerUnit: number = 300
): number {
  const text = (line.text || "").trim();
  if (!text) return 2200;
  const units = computeLyricUnits(text);
  const baseLeadMs = msPerUnit > 380 ? 1500 : 1250;
  const rawEst = baseLeadMs + units * msPerUnit;
  return Math.min(11500, Math.max(1800, Math.round(rawEst)));
}

function resolveLineVocalEnd(
  line: LyricLine,
  msPerUnit: number
): { endMs: number; isEstimated: boolean } {
  // 增强 LRC 最后一个逐字标签通常指向末字起始点，补 350ms 尾音余量避免早退
  if (
    typeof line.end_time_ms === "number" &&
    Number.isFinite(line.end_time_ms) &&
    line.end_time_ms > line.time_ms
  ) {
    return {
      endMs: Math.max(line.end_time_ms + 350, line.time_ms + 900),
      isEstimated: false,
    };
  }
  return {
    endMs: line.time_ms + estimateVocalDurationMs(line, msPerUnit),
    isEstimated: true,
  };
}

function pickQuantile(sortedAsc: number[], q: number): number {
  if (sortedAsc.length === 0) return 0;
  const pos = (sortedAsc.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.min(sortedAsc.length - 1, Math.ceil(pos));
  if (lo === hi) return sortedAsc[lo];
  const frac = pos - lo;
  return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * frac;
}

function isTrackHeaderDashLine(
  text: string,
  index: number,
  lines: LyricLine[],
  normalizedTitle: string,
  normalizedArtist: string
): boolean {
  if (index > 1 || lines[index].time_ms > 5000 || text.length > 48) return false;
  const match = text.match(/^(.+?)\s*[-–—/]\s*(.+)$/);
  if (!match) return false;
  const left = normalizeTrackToken(match[1]);
  const right = normalizeTrackToken(match[2]);
  if (!left || !right || left === right) return false;
  if (
    /^(la|na|oh|ah|yeah|hey|da|do)$/i.test(left) ||
    /^(la|na|oh|ah|yeah|hey|da|do)$/i.test(right)
  ) {
    return false;
  }

  if (
    (normalizedTitle && (left === normalizedTitle || right === normalizedTitle)) ||
    (normalizedArtist && (left === normalizedArtist || right === normalizedArtist))
  ) {
    return true;
  }

  for (let j = index + 1; j < Math.min(lines.length, index + 5); j++) {
    if (isLooseCreditLine(lines[j].text || "")) {
      return true;
    }
  }
  return false;
}

// 基于 31.25Hz–16kHz 128 桶对数频谱（与后端 spectrum.rs 对齐）采样 300Hz–3.4kHz 人声核心频带
const VOCAL_BAND_START = 46;
const VOCAL_BAND_END = 95;

export function computeVocalBandEnergy(
  spectrum: ArrayLike<number>,
  length?: number
): {
  vocalMean: number;
  overallPeak: number;
} {
  const effectiveLen =
    length !== undefined ? Math.min(length, spectrum?.length ?? 0) : (spectrum?.length ?? 0);
  if (!spectrum || effectiveLen <= 0) {
    return { vocalMean: 0, overallPeak: 0 };
  }

  let peak = 0;
  for (let i = 0; i < effectiveLen; i++) {
    const v = spectrum[i];
    if (v > peak) peak = v;
  }

  const start = Math.min(VOCAL_BAND_START, effectiveLen - 1);
  const end = Math.min(VOCAL_BAND_END, effectiveLen - 1);
  if (end < start) {
    return { vocalMean: 0, overallPeak: peak };
  }

  let sum = 0;
  const count = end - start + 1;
  for (let i = start; i <= end; i++) {
    sum += spectrum[i];
  }
  return { vocalMean: sum / count, overallPeak: peak };
}

export function analyzeLyricStructure(
  lyrics: LyricLine[],
  currentTrack: Track | null,
  durationMs: number
): LyricStructure {
  const n = lyrics ? lyrics.length : 0;
  if (n === 0) {
    return {
      roles: [],
      singingIndices: [],
      firstSingingIdx: -1,
      lastSingingIdx: -1,
      prevSingingIdxByLine: [],
      nextSingingIdxByLine: [],
      spans: [],
    };
  }

  const roles: LyricLineRole[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const text = (lyrics[i].text || "").trim();
    if (!text) {
      roles[i] = "empty";
    } else if (isInstrumentalMarkerLine(text)) {
      roles[i] = "marker";
    } else if (isMetadataLine(text, false)) {
      roles[i] = "metadata";
    } else {
      roles[i] = "singing";
    }
  }

  // 仅在连续前导块内放宽演职员与歌名识别，遇首句真正唱词即停，防止误伤正文
  const trackTitle = normalizeTrackToken(currentTrack?.title || "");
  const trackArtist = normalizeTrackToken(currentTrack?.artist || "");
  for (let i = 0; i < n; i++) {
    if (roles[i] !== "singing") continue;
    const line = lyrics[i];
    const text = (line.text || "").trim();
    const lowerText = normalizeTrackToken(text);

    let isHeaderTrackInfo = false;
    if (i < 8 && line.time_ms <= 25000) {
      if (isLooseCreditLine(text)) {
        isHeaderTrackInfo = true;
      } else if (
        trackTitle &&
        trackArtist &&
        lowerText.includes(trackTitle) &&
        lowerText.includes(trackArtist)
      ) {
        isHeaderTrackInfo = true;
      } else if (i < 3 && line.time_ms <= 10000) {
        if ((trackTitle && lowerText === trackTitle) || (trackArtist && lowerText === trackArtist)) {
          isHeaderTrackInfo = true;
        }
      }
      if (
        !isHeaderTrackInfo &&
        isTrackHeaderDashLine(text, i, lyrics, trackTitle, trackArtist)
      ) {
        isHeaderTrackInfo = true;
      }
    }

    if (isHeaderTrackInfo) {
      roles[i] = "metadata";
    } else {
      break;
    }
  }

  // 从末尾连续向前清理无冒号鸣谢/制作人行，避免尾奏被尾注文本截断
  let tailChecked = 0;
  for (let i = n - 1; i >= 0 && tailChecked < 6; i--) {
    if (roles[i] === "empty" || roles[i] === "marker" || roles[i] === "metadata") {
      continue;
    }
    tailChecked++;
    if (isLooseCreditLine(lyrics[i].text || "")) {
      roles[i] = "metadata";
    } else {
      break;
    }
  }

  const singingIndices: number[] = [];
  for (let i = 0; i < n; i++) {
    if (roles[i] === "singing") {
      singingIndices.push(i);
    }
  }

  const firstSingingIdx = singingIndices.length > 0 ? singingIndices[0] : -1;
  const lastSingingIdx =
    singingIndices.length > 0 ? singingIndices[singingIndices.length - 1] : -1;

  const prevSingingIdxByLine: number[] = new Array(n).fill(-1);
  let lastSinging = -1;
  for (let i = 0; i < n; i++) {
    if (roles[i] === "singing") {
      lastSinging = i;
    }
    prevSingingIdxByLine[i] = lastSinging;
  }

  const nextSingingIdxByLine: number[] = new Array(n).fill(-1);
  let nextSinging = -1;
  for (let i = n - 1; i >= 0; i--) {
    nextSingingIdxByLine[i] = nextSinging;
    if (roles[i] === "singing") {
      nextSinging = i;
    }
  }

  // 用整曲常规相邻句间距的中位数回归专属语速，避免慢歌提前弹胶囊、快歌漏检间奏
  const paceSamples: number[] = [];
  const normalGaps: number[] = [];
  for (let k = 0; k < singingIndices.length - 1; k++) {
    const a = singingIndices[k];
    const b = singingIndices[k + 1];
    const gap = lyrics[b].time_ms - lyrics[a].time_ms;
    if (gap >= 800 && gap <= 12000) {
      normalGaps.push(gap);
      const units = computeLyricUnits(lyrics[a].text || "");
      if (units >= 2) {
        paceSamples.push(gap / units);
      }
    }
  }

  let trackMsPerUnit = 300;
  if (paceSamples.length >= 4) {
    paceSamples.sort((x, y) => x - y);
    const medianPace = Math.min(720, Math.max(160, pickQuantile(paceSamples, 0.5)));
    trackMsPerUnit = Math.round(medianPace * 0.72 + 300 * 0.28);
  }

  let minGapInstrumentalMs = 9000;
  if (normalGaps.length >= 4) {
    normalGaps.sort((x, y) => x - y);
    const gapP75 = pickQuantile(normalGaps, 0.75);
    minGapInstrumentalMs = Math.min(10500, Math.max(7200, Math.round(gapP75 * 1.65)));
  }

  const spans: InterludeSpan[] = [];

  // 纯音乐 LRC（仅有“纯音乐，请欣赏”等标记行而无唱词）兜底生成全曲伴奏区间，避免主舞台只显示孤立省略点
  if (singingIndices.length === 0 && durationMs >= 6000) {
    const firstMarkerIdx = roles.findIndex((r) => r === "marker");
    if (firstMarkerIdx >= 0) {
      const startMs = lyrics[firstMarkerIdx].time_ms;
      if (startMs < durationMs - 1000) {
        spans.push({
          kind: "marker-line",
          startMs,
          endMs: durationMs,
          hideBeforeEndMs: durationMs - 500,
          anchorLineIndex: firstMarkerIdx,
          placement: "in-place",
          isEstimated: false,
        });
      }
    }
  }

  // 提前 450ms 退出给首句歌词留出视觉入场缓冲
  if (firstSingingIdx >= 0) {
    const introEnd = lyrics[firstSingingIdx].time_ms;
    if (introEnd >= 3000 && introEnd > 450) {
      spans.push({
        kind: "intro",
        startMs: 0,
        endMs: introEnd,
        hideBeforeEndMs: introEnd - 450,
        anchorLineIndex: -1,
        placement: "above",
        isEstimated: false,
      });
    }
  }

  for (let k = 0; k < singingIndices.length - 1; k++) {
    const a = singingIndices[k];
    const b = singingIndices[k + 1];
    const tA = lyrics[a].time_ms;
    const tB = lyrics[b].time_ms;

    let markerIdx = -1;
    let firstEmptyIdx = -1;
    for (let j = a + 1; j < b; j++) {
      if (roles[j] === "marker" && markerIdx === -1) {
        markerIdx = j;
      } else if (roles[j] === "empty" && firstEmptyIdx === -1 && markerIdx === -1) {
        firstEmptyIdx = j;
      }
    }

    if (markerIdx !== -1 && tB - lyrics[markerIdx].time_ms >= 4000) {
      const markerStart = lyrics[markerIdx].time_ms;
      spans.push({
        kind: "marker-line",
        startMs: markerStart,
        endMs: tB,
        hideBeforeEndMs: tB - 450,
        anchorLineIndex: markerIdx,
        placement: "in-place",
        isEstimated: false,
      });
      continue;
    }

    const resolvedEnd = resolveLineVocalEnd(lyrics[a], trackMsPerUnit);
    const estVocalDur = resolvedEnd.endMs - tA;
    let vocalEndMs = resolvedEnd.endMs;
    let isEstimated = resolvedEnd.isEstimated;

    // 仅采信落在合理句尾窗口且未紧贴下一句的空行时间戳，避免把“句前占位空行”误当成本句唱完时刻
    if (firstEmptyIdx !== -1) {
      const emptyMs = lyrics[firstEmptyIdx].time_ms;
      const maxReasonableEnd = tA + Math.max(12000, Math.round(estVocalDur * 1.8));
      const isValidTrailingEmpty =
        emptyMs >= tA + 1000 && emptyMs <= maxReasonableEnd && tB - emptyMs >= 3000;
      if (isValidTrailingEmpty) {
        vocalEndMs = emptyMs;
        isEstimated = false;
      }
    }

    const instrumentalMs = tB - vocalEndMs;
    const requiredGapMs = isEstimated ? minGapInstrumentalMs : Math.min(minGapInstrumentalMs, 6500);

    if (instrumentalMs >= requiredGapMs && vocalEndMs < tB - 450) {
      spans.push({
        kind: "gap",
        startMs: vocalEndMs,
        endMs: tB,
        hideBeforeEndMs: tB - 450,
        anchorLineIndex: a,
        placement: "below",
        isEstimated,
      });
    }
  }

  if (lastSingingIdx >= 0 && durationMs > 0) {
    const tLast = lyrics[lastSingingIdx].time_ms;
    let markerIdx = -1;
    let firstEmptyIdx = -1;
    for (let j = lastSingingIdx + 1; j < n; j++) {
      if (roles[j] === "marker" && markerIdx === -1) {
        markerIdx = j;
      } else if (roles[j] === "empty" && firstEmptyIdx === -1 && markerIdx === -1) {
        firstEmptyIdx = j;
      }
    }

    if (markerIdx !== -1 && durationMs - lyrics[markerIdx].time_ms >= 4000) {
      const outroStart = lyrics[markerIdx].time_ms;
      if (outroStart < durationMs - 500) {
        spans.push({
          kind: "outro",
          startMs: outroStart,
          endMs: durationMs,
          hideBeforeEndMs: durationMs - 500,
          anchorLineIndex: lastSingingIdx,
          placement: "below",
          isEstimated: false,
        });
      }
    } else {
      const resolvedEnd = resolveLineVocalEnd(lyrics[lastSingingIdx], trackMsPerUnit);
      const estVocalDur = resolvedEnd.endMs - tLast;
      let outroStart = resolvedEnd.endMs;
      let isEstimated = resolvedEnd.isEstimated;

      if (firstEmptyIdx !== -1) {
        const emptyMs = lyrics[firstEmptyIdx].time_ms;
        const maxReasonableEnd = tLast + Math.max(12000, Math.round(estVocalDur * 1.8));
        if (emptyMs >= tLast + 1000 && emptyMs <= maxReasonableEnd && durationMs - emptyMs >= 2000) {
          outroStart = emptyMs;
          isEstimated = false;
        }
      }

      if (
        durationMs - outroStart >= 5000 &&
        durationMs - tLast >= 7500 &&
        outroStart < durationMs - 500
      ) {
        spans.push({
          kind: "outro",
          startMs: outroStart,
          endMs: durationMs,
          hideBeforeEndMs: durationMs - 500,
          anchorLineIndex: lastSingingIdx,
          placement: "below",
          isEstimated,
        });
      }
    }
  }

  return {
    roles,
    singingIndices,
    firstSingingIdx,
    lastSingingIdx,
    prevSingingIdxByLine,
    nextSingingIdxByLine,
    spans,
  };
}

export function resolveInterludeStateFromStructure(
  structure: LyricStructure,
  positionMs: number
): InterludeStateInfo {
  const spans = structure.spans;
  if (!spans || spans.length === 0) {
    return EMPTY_INTERLUDE_STATE;
  }

  let lo = 0;
  let hi = spans.length - 1;
  let matched: InterludeSpan | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const span = spans[mid];
    if (positionMs < span.startMs) {
      hi = mid - 1;
    } else if (positionMs >= span.hideBeforeEndMs) {
      lo = mid + 1;
    } else {
      matched = span;
      break;
    }
  }

  if (!matched) {
    return EMPTY_INTERLUDE_STATE;
  }

  const totalSpan = Math.max(1, matched.endMs - matched.startMs);
  const progress = Math.min(Math.max((positionMs - matched.startMs) / totalSpan, 0), 1);
  const remainSec = Math.max(1, Math.ceil((matched.endMs - positionMs) / 1000));
  const stage = progress >= 0.85 ? 3 : progress >= 0.55 ? 2 : progress >= 0.25 ? 1 : 0;
  const label: "前奏" | "间奏" | "尾奏" =
    matched.kind === "intro" ? "前奏" : matched.kind === "outro" ? "尾奏" : "间奏";

  return {
    isInterlude: true,
    progress,
    label,
    remainSec,
    stage,
    mode: matched.kind,
    placement: matched.placement,
    anchorLineIndex: matched.anchorLineIndex,
    spanStartMs: matched.startMs,
    spanEndMs: matched.endMs,
    isEstimated: matched.isEstimated,
  };
}

export function resolveInterludeState(
  lyrics: LyricLine[],
  positionMs: number,
  durationMs: number,
  _curIdx: number,
  currentTrack: Track | null,
  _firstSingIdxOverride?: number,
  structureOverride?: LyricStructure
): InterludeStateInfo {
  if (!lyrics || lyrics.length === 0) {
    return EMPTY_INTERLUDE_STATE;
  }
  const structure =
    structureOverride ?? analyzeLyricStructure(lyrics, currentTrack, durationMs);
  return resolveInterludeStateFromStructure(structure, positionMs);
}

export interface ActiveLyricDisplay {
  mode: "empty" | "line";
  lineIndex: number;
  currentLine: LyricLine | null;
  secondaryText: string | null;
  secondaryIsTranslation: boolean;
  nextLineIndex: number;
  startMs: number;
  endMs: number;
  isCompletedHold?: boolean;
}

export interface TaskbarLyricSegment {
  segmentIndex: 0 | 1;
  text: string;
  startMs: number;
  endMs: number;
}

// 缓存单条最新折行分段，避免 62.5Hz 实时推流期间反复调用 wrapLyricText 与 Intl.Segmenter
let cachedTaskbarWrapKey = "";
let cachedTaskbarWrapVal: { part0: string; part1: string; midMs: number } | null = null;

export function resolveTaskbarLyricSegment(
  text: string,
  startMs: number,
  endMs: number,
  posMs: number,
  maxTextWidth: number,
  font: string | LyricMeasureOptions
): TaskbarLyricSegment {
  const trimmed = (text || "").trim();
  const safeSpan = Math.max(150, endMs - startMs);
  if (!trimmed || safeSpan < 600 || maxTextWidth <= 40) {
    return { segmentIndex: 0, text: trimmed, startMs, endMs };
  }

  const fontKey =
    typeof font === "string"
      ? font
      : `${font.font ?? `${font.fontWeight ?? "bold"}_${font.fontSize ?? 22}_${font.fontFamily ?? ""}`}_ls${font.letterSpacingEm ?? 0}_sc${font.scale ?? 1}`;
  const cacheKey = `${trimmed}|${startMs}|${endMs}|${Math.round(maxTextWidth)}|${fontKey}`;
  if (cacheKey !== cachedTaskbarWrapKey) {
    cachedTaskbarWrapKey = cacheKey;
    const wrapOpts: string | LyricMeasureOptions =
      typeof font === "string" ? font : { ...font, maxLines: 2 };
    const wrapped = wrapLyricText(trimmed, maxTextWidth, wrapOpts);
    if (wrapped.lines.length < 2) {
      cachedTaskbarWrapVal = null;
    } else {
      const part0 = wrapped.lines[0].trim();
      const part1 = wrapped.lines[1].trim();
      if (!part0 || !part1) {
        cachedTaskbarWrapVal = null;
      } else {
        const w0 = estimateLyricTimingWeight(part0);
        const w1 = estimateLyricTimingWeight(part1);
        const splitRatio = w0 / (w0 + w1);
        const midMs = Math.round(startMs + safeSpan * splitRatio);
        cachedTaskbarWrapVal = { part0, part1, midMs };
      }
    }
  }

  if (!cachedTaskbarWrapVal) {
    return { segmentIndex: 0, text: trimmed, startMs, endMs };
  }

  if (posMs < cachedTaskbarWrapVal.midMs) {
    return {
      segmentIndex: 0,
      text: cachedTaskbarWrapVal.part0,
      startMs,
      endMs: cachedTaskbarWrapVal.midMs,
    };
  }
  return {
    segmentIndex: 1,
    text: cachedTaskbarWrapVal.part1,
    startMs: cachedTaskbarWrapVal.midMs,
    endMs,
  };
}

function findNextNonEmptyLineIndex(lyrics: LyricLine[], fromIndex: number): number {
  for (let i = Math.max(0, fromIndex); i < lyrics.length; i++) {
    if ((lyrics[i].text || "").trim().length > 0) {
      return i;
    }
  }
  return -1;
}

function findPrevNonEmptyLineIndex(lyrics: LyricLine[], fromIndex: number): number {
  for (let i = Math.min(lyrics.length - 1, fromIndex); i >= 0; i--) {
    if ((lyrics[i].text || "").trim().length > 0) {
      return i;
    }
  }
  return -1;
}

export function resolveActiveLyricDisplay(
  lyrics: LyricLine[],
  positionMs: number,
  durationMs: number
): ActiveLyricDisplay {
  if (!lyrics || lyrics.length === 0) {
    return {
      mode: "empty",
      lineIndex: -1,
      currentLine: null,
      secondaryText: null,
      secondaryIsTranslation: false,
      nextLineIndex: -1,
      startMs: 0,
      endMs: Math.max(durationMs, 1000),
    };
  }

  const firstValidIdx = findNextNonEmptyLineIndex(lyrics, 0);
  if (firstValidIdx === -1) {
    return {
      mode: "empty",
      lineIndex: -1,
      currentLine: null,
      secondaryText: null,
      secondaryIsTranslation: false,
      nextLineIndex: -1,
      startMs: 0,
      endMs: Math.max(durationMs, 1000),
    };
  }

  const curIdx = findLyricIndexAt(lyrics, positionMs);

  if (curIdx < firstValidIdx) {
    const firstLine = lyrics[firstValidIdx];
    const nextRaw = firstValidIdx + 1 < lyrics.length ? lyrics[firstValidIdx + 1] : null;
    const nextValidIdx = findNextNonEmptyLineIndex(lyrics, firstValidIdx + 1);
    const nextValid = nextValidIdx >= 0 ? lyrics[nextValidIdx] : null;
    const transText = firstLine.translation?.trim() || "";
    const hasTrans = Boolean(transText);
    return {
      mode: "line",
      lineIndex: firstValidIdx,
      currentLine: firstLine,
      secondaryText: transText || nextValid?.text.trim() || null,
      secondaryIsTranslation: hasTrans,
      nextLineIndex: hasTrans ? -1 : nextValidIdx,
      startMs: firstLine.time_ms,
      endMs: nextRaw
        ? nextRaw.time_ms
        : Math.max(durationMs, firstLine.time_ms + 3000),
    };
  }

  const cur = lyrics[curIdx];
  const nextRaw = curIdx + 1 < lyrics.length ? lyrics[curIdx + 1] : null;
  const rawLineEnd = nextRaw
    ? nextRaw.time_ms
    : Math.max(durationMs, cur.time_ms + 3500);
  const nextValidIdx = findNextNonEmptyLineIndex(lyrics, curIdx + 1);
  const nextValid = nextValidIdx >= 0 ? lyrics[nextValidIdx] : null;

  if ((cur.text || "").trim().length === 0) {
    const prevValidIdx = findPrevNonEmptyLineIndex(lyrics, curIdx - 1);
    if (prevValidIdx >= 0) {
      const prevLine = lyrics[prevValidIdx];
      const prevTrans = prevLine.translation?.trim() || "";
      const hasTrans = Boolean(prevTrans);
      return {
        mode: "line",
        lineIndex: prevValidIdx,
        currentLine: prevLine,
        secondaryText: prevTrans || nextValid?.text.trim() || null,
        secondaryIsTranslation: hasTrans,
        nextLineIndex: hasTrans ? -1 : nextValidIdx,
        startMs: prevLine.time_ms,
        endMs: cur.time_ms,
        isCompletedHold: true,
      };
    }

    return {
      mode: "empty",
      lineIndex: -1,
      currentLine: null,
      secondaryText: nextValid?.text.trim() || null,
      secondaryIsTranslation: false,
      nextLineIndex: nextValidIdx,
      startMs: cur.time_ms,
      endMs: rawLineEnd,
    };
  }

  const curTrans = cur.translation?.trim() || "";
  const hasTrans = Boolean(curTrans);

  return {
    mode: "line",
    lineIndex: curIdx,
    currentLine: cur,
    secondaryText: curTrans || nextValid?.text.trim() || null,
    secondaryIsTranslation: hasTrans,
    nextLineIndex: hasTrans ? -1 : nextValidIdx,
    startMs: cur.time_ms,
    endMs: rawLineEnd,
  };
}
