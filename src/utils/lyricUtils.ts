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

/**
 * 识别 LRC 演职员与元数据行。
 * 仅匹配标准 ID 标签、版权/机构句柄与明确演职员词根的 Key-Value，避免误伤正文中含 studio/records/时间/冒号的唱词。
 */
export function isMetadataLine(text: string, _isEarlyPhase: boolean = false): boolean {
  const t = text.trim();
  if (!t) return false;

  if (/^\[?(ti|ar|al|by|hash|sign|qq|total|offset)\s*[:：]/i.test(t)) {
    return true;
  }

  // 仅匹配明确句柄与版权声明，避免对正文中的裸词 studio / records 误判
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

    // 排除时间点 (10:30 ...) 与 URL (http://...)
    if (/^\d{1,2}$/.test(key) && /^\d{2}\b/.test(val)) {
      return false;
    }
    if (/^(https?|ftp)$/i.test(key)) {
      return false;
    }
    // 排除正文中的对话与对唱代词
    if (NON_CREDIT_DIALOGUE_KEY_RE.test(key)) {
      return false;
    }

    if (CREDIT_CHINESE_KEY_RE.test(key) || CREDIT_ENGLISH_KEY_RE.test(key)) {
      return true;
    }
  }

  return false;
}

/**
 * 判断某行歌词是否为纯间奏/伴奏/独奏标记行（空行返回 false，由结构分析归类为 empty）
 */
export function isInstrumentalMarkerLine(text: string): boolean {
  const t = text.trim().replace(/^[\(\[\{（【\s]+|[\)\]\}）】\s]+$/g, "");
  if (!t) return false;
  return /^(?:\/\/+|~+|～+|…+|\.+|-+|—+|=+|\*+|[♪♫♬♩]+(?:\s*[♪♫♬♩]+)*|music|interlude|instrumental|intro|outro|music\s*break|solo|(?:guitar|piano|sax|saxophone|violin|cello|drum|drums|bass|synth|keyboard|flute|trumpet)\s*solo|间奏|前奏|尾奏|伴奏|纯音乐(?:[，,\s]*请欣赏)?|音乐|过门|间奏中|尾奏中)$/i.test(
    t
  );
}

/**
 * 确定性判定某行是否为开场前奏阶段的非演唱介绍行（供外部单行调用兼容，内部优先使用 analyzeLyricStructure）
 */
export function isIntroNonSingingLine(
  line: LyricLine,
  index: number,
  track: Track | null
): boolean {
  const text = (line.text || "").trim();
  if (!text) return true;

  if (isInstrumentalMarkerLine(text)) return true;

  if (isMetadataLine(text, true)) {
    return true;
  }

  if (index < 5 && line.time_ms <= 20000 && track) {
    const title = (track.title || "").trim().toLowerCase();
    const artist = (track.artist || "").trim().toLowerCase();
    const lowerText = text.toLowerCase();
    if (title && artist && lowerText.includes(title) && lowerText.includes(artist)) return true;
    if (index < 3 && line.time_ms <= 10000) {
      if (title && lowerText === title) return true;
      if (artist && lowerText === artist) return true;
    }
  }

  return false;
}

/**
 * 判断是否包含日文假名（用于设置 lang="ja" 与排版断词）
 */
export function isJapaneseText(text: string): boolean {
  return /[\u3040-\u309F\u30A0-\u30FF]/.test(text);
}

export const KARAOKE_UNPLAYED_COLOR = "rgba(15, 23, 42, 0.36)";
export const KARAOKE_PLAYED_COLOR = "#0F172A";
export const KARAOKE_DARK_UNPLAYED_COLOR = "rgba(226, 232, 240, 0.36)";
export const KARAOKE_DARK_PLAYED_COLOR = "#F1F5F9";

/**
 * 为主舞台歌词行设置卡拉 OK 进度渐变样式（prog 范围 [0, 100]）。
 */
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

/**
 * 为任务栏/桌面歌词设置明暗背景自适应的卡拉 OK 进度渐变样式（prog 为 null 或 >= 100 时渲染为已播态）。
 */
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

/**
 * 为双层重叠歌词的顶层高亮文字设置羽化遮罩进度（prog 范围 [0, 100]，null 或 >= 100 时完全显影）。
 * 使用 `mask-image` 替代 `background-clip: text`，避免底层文字阴影穿透并允许 CSS 颜色平滑过渡。
 */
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
};

/**
 * 二分查找当前播放毫秒数对应的歌词行索引（返回满足 time_ms <= positionMs 的最大下标，首句之前返回 -1）
 */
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

/**
 * 根据歌词文本长度估算演唱持续时长（ms），钳制在 [2200, 10000]ms，
 * 避免短叹词漏检间奏或超长句提前触发间奏胶囊。
 */
export function estimateVocalDurationMs(line: LyricLine): number {
  const text = (line.text || "").trim();
  if (!text) return 2200;
  const cjkMatches = text.match(/[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/g);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkText = text.replace(/[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/g, " ");
  const latinMatches = nonCjkText.match(/[A-Za-z0-9']+/g);
  const latinWords = latinMatches ? latinMatches.length : 0;
  const rawEst = 1600 + cjkCount * 300 + latinWords * 360;
  return Math.min(10000, Math.max(2200, rawEst));
}

function isTrackHeaderDashLine(
  text: string,
  index: number,
  lines: LyricLine[]
): boolean {
  if (index !== 0 || lines[0].time_ms > 3000 || text.length > 40) return false;
  const match = text.match(/^(.+?)\s*[-–—/]\s*(.+)$/);
  if (!match) return false;
  const left = match[1].trim().toLowerCase();
  const right = match[2].trim().toLowerCase();
  if (!left || !right || left === right) return false;
  if (/^(la|na|oh|ah|yeah|hey|da|do)$/i.test(left) || /^(la|na|oh|ah|yeah|hey|da|do)$/i.test(right)) {
    return false;
  }
  for (let j = 1; j < Math.min(lines.length, 5); j++) {
    if (isMetadataLine(lines[j].text || "", false)) {
      return true;
    }
  }
  return false;
}

/**
 * 对整份歌词执行一次结构化预分析：
 * 1) 基于连续前导块/尾注块与词根校验精确分类行角色；
 * 2) 锚定有效演唱行并合并中间空行/标记行/尾注行；
 * 3) 生成互不重叠的 intro / marker-line / gap / outro 区间表。
 */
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

  // 仅在连续前导块内执行歌曲标题/歌手识别，遇到首句真正演唱行即停止
  const trackTitle = (currentTrack?.title || "").trim().toLowerCase();
  const trackArtist = (currentTrack?.artist || "").trim().toLowerCase();
  for (let i = 0; i < n; i++) {
    if (roles[i] !== "singing") continue;
    const line = lyrics[i];
    const text = (line.text || "").trim();
    const lowerText = text.toLowerCase();

    let isHeaderTrackInfo = false;
    if (i < 5 && line.time_ms <= 20000) {
      if (trackTitle && trackArtist && lowerText.includes(trackTitle) && lowerText.includes(trackArtist)) {
        isHeaderTrackInfo = true;
      } else if (i < 3 && line.time_ms <= 10000) {
        if ((trackTitle && lowerText === trackTitle) || (trackArtist && lowerText === trackArtist)) {
          isHeaderTrackInfo = true;
        }
      }
      if (!isHeaderTrackInfo && isTrackHeaderDashLine(text, i, lyrics)) {
        isHeaderTrackInfo = true;
      }
    }

    if (isHeaderTrackInfo) {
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

  const spans: InterludeSpan[] = [];

  // 前奏区间：首句演唱行 >= 3000ms 时生效，提前 450ms 退出给首句留出切换缓冲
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
      });
    }
  }

  // 句间间奏：以相邻演唱行 a -> b 为锚点，合并中间空行/标记行/元数据行（marker >= 4000ms，纯间隔 >= 9000ms）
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
      });
      continue;
    }

    const estEnd = tA + estimateVocalDurationMs(lyrics[a]);
    const vocalEndMs =
      firstEmptyIdx !== -1
        ? Math.min(Math.max(lyrics[firstEmptyIdx].time_ms, tA + 1200), tA + 12000)
        : estEnd;
    const instrumentalMs = tB - vocalEndMs;

    if (instrumentalMs >= 9000 && vocalEndMs < tB - 450) {
      spans.push({
        kind: "gap",
        startMs: vocalEndMs,
        endMs: tB,
        hideBeforeEndMs: tB - 450,
        anchorLineIndex: a,
        placement: "below",
      });
    }
  }

  // 尾奏区间：以末句演唱行为锚点，覆盖末尾空行/尾奏标记/鸣谢行并提前 500ms 退出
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
        });
      }
    } else {
      const estEnd = tLast + estimateVocalDurationMs(lyrics[lastSingingIdx]);
      const outroStart =
        firstEmptyIdx !== -1
          ? Math.min(Math.max(lyrics[firstEmptyIdx].time_ms, tLast + 1200), tLast + 12000)
          : estEnd;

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

/**
 * 基于预计算结构 O(log S) 查询当前毫秒点所处的前奏/间奏/尾奏状态
 */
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
  };
}

/**
 * 统一计算当前播放时间点是否处于前奏、间奏或尾奏区间（供主歌词舞台与任务栏/桌面歌词共用）
 */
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
  /** 处于纯空行期间定格保持上一句已唱完歌词（进度固定 100%） */
  isCompletedHold?: boolean;
}

export interface TaskbarLyricSegment {
  segmentIndex: 0 | 1;
  text: string;
  startMs: number;
  endMs: number;
}

// 单条最新折行分段缓存，避免 62.5Hz 实时推流期间反复调用 wrapLyricText 与 Intl.Segmenter
let cachedTaskbarWrapKey = "";
let cachedTaskbarWrapVal: { part0: string; part1: string; midMs: number } | null = null;

/**
 * 任务栏单行超长歌词均衡拆分与两句接力播放解析器
 * 复用主界面 3:2 视觉均衡折行算法，将超长单行拆分为两句虚拟歌词并按音节时长权重分配比例
 */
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

/**
 * 解析当前播放进度下任务栏与桌面歌词应展示的歌词条目
 * - 不渲染前奏/间奏/尾奏胶囊
 * - 不跳过作词、作曲等歌曲元数据行，所有非空行均按时间轴正常顺序切换
 */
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

  // 1. 播放进度早于首句非空歌词时间戳：直接切入首句待唱态（进度 0%）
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

  // 2. 纯空白时间戳行：定格保持上一句非空歌词（进度 100%），副行预告下一句非空歌词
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

  // 3. 常规非空歌词行（含作词、作曲等歌曲元数据行）：按时间轴正常切换与推进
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
