/**
 * 歌词折行与平衡排版模块。
 *
 * 1. 词元切分：基于模块级单例 ECMA-402 `Intl.Segmenter`（word + grapheme），保留中日英文词界；
 * 2. 标点禁则（Kinsoku Shori）：状态机处理 ASCII 引号开闭消歧、连续行尾禁则前向粘合与行首禁则跨空白后向粘合；
 * 3. 像素度量：对齐 CSS serif 字体栈、`letter-spacing` 与缩放倍率，配以有界 LRU 缓存；
 * 4. 折行模型：2 行模式目标上下行宽比 3:2（1.5:1）；`maxLines > 2` 且两行溢出时切换 Knuth-Plass 多行动态规划；
 * 5. 时序估算：按 CJK/拉丁音节估算演唱权重，用于多行卡拉 OK 扫掠与任务栏两段接力。
 */

/** 与 Tailwind font-serif 完全一致的中英文衬线字体栈 */
export const LYRIC_SERIF_FONT_FAMILY =
  '"Noto Serif SC Variable", "Noto Serif SC", "Source Han Serif SC", "Songti SC", "STSong", Georgia, Cambria, "Times New Roman", "SimSun", serif';

export interface LyricMeasureOptions {
  /** 完整 Canvas 字体字符串（提供时优先覆盖 fontWeight/fontSize/fontFamily） */
  font?: string;
  /** CSS font-family 字体栈，默认使用 LYRIC_SERIF_FONT_FAMILY */
  fontFamily?: string;
  /** 字号（px），默认 22 */
  fontSize?: number;
  /** 字重，默认 "bold" */
  fontWeight?: string | number;
  /** 字距（em），如 Tailwind tracking-wide 对应 0.025 */
  letterSpacingEm?: number;
  /** 渲染缩放倍率，如焦点行 scale: 1.04 */
  scale?: number;
  /** 最大允许折行数，默认 2；主舞台可传 3 */
  maxLines?: number;
}

export interface WrappedLyricResult {
  /** 折行后的文本行列表 */
  lines: string[];
  /** 是否发生了折行 */
  isWrapped: boolean;
  /** 首行与次行渲染宽度比 (width1 / width2) */
  ratio: number;
  /** 首行实际渲染像素宽度 */
  width1: number;
  /** 次行实际渲染像素宽度 */
  width2: number;
}

interface ResolvedMeasureSpec {
  ctxFont: string;
  fontSize: number;
  letterSpacingEm: number;
  scale: number;
  maxLines: number;
  cacheKey: string;
}

/** 有界 LRU 缓存（基于 JS Map 插入有序性，O(1) 读写与淘汰） */
class LruCache<K, V> {
  private readonly map = new Map<K, V>();
  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  get(key: K): V | undefined {
    const val = this.map.get(key);
    if (val === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.capacity) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, value);
  }

  clear(): void {
    this.map.clear();
  }
}

// 模块级单例 Segmenter（避免在 60fps 渲染链路中反复初始化 ICU 引擎）
const WORD_SEGMENTER: Intl.Segmenter | null =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "word" })
    : null;

const GRAPHEME_SEGMENTER: Intl.Segmenter | null =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

let measurementCanvas: HTMLCanvasElement | null = null;
let measurementCtx: CanvasRenderingContext2D | null = null;
let supportsCanvasLetterSpacing: boolean | null = null;

const widthCache = new LruCache<string, number>(4096);
const wrapCache = new LruCache<string, WrappedLyricResult>(512);

/** 清空离屏像素度量与折行缓存（WebFont 加载完成后触发重测） */
export function clearLyricMeasureCache(): void {
  widthCache.clear();
  wrapCache.clear();
}

function resolveMeasureSpec(
  fontOrOptions?: string | LyricMeasureOptions
): ResolvedMeasureSpec {
  if (!fontOrOptions || typeof fontOrOptions === "string") {
    const rawFont = fontOrOptions || `bold 22px ${LYRIC_SERIF_FONT_FAMILY}`;
    const sizeMatch = rawFont.match(/(\d+(?:\.\d+)?)px/);
    const fontSize = sizeMatch ? parseFloat(sizeMatch[1]) : 22;
    return {
      ctxFont: rawFont,
      fontSize,
      letterSpacingEm: 0,
      scale: 1,
      maxLines: 2,
      cacheKey: `${rawFont}|ls=0|sc=1`,
    };
  }

  const fontFamily = fontOrOptions.fontFamily ?? LYRIC_SERIF_FONT_FAMILY;
  const fontSize = fontOrOptions.fontSize ?? 22;
  const fontWeight = fontOrOptions.fontWeight ?? "bold";
  const letterSpacingEm = fontOrOptions.letterSpacingEm ?? 0;
  const scale = fontOrOptions.scale ?? 1;
  const maxLines = Math.max(1, Math.floor(fontOrOptions.maxLines ?? 2));
  const ctxFont = fontOrOptions.font ?? `${fontWeight} ${fontSize}px ${fontFamily}`;

  return {
    ctxFont,
    fontSize,
    letterSpacingEm,
    scale,
    maxLines,
    cacheKey: `${ctxFont}|ls=${letterSpacingEm}|sc=${scale}`,
  };
}

function getMeasurementContext(): CanvasRenderingContext2D | null {
  if (typeof document === "undefined") return null;
  if (!measurementCanvas) {
    measurementCanvas = document.createElement("canvas");
    measurementCtx = measurementCanvas.getContext("2d");
  }
  if (measurementCtx && supportsCanvasLetterSpacing === null) {
    try {
      const ctxAny = measurementCtx as unknown as { letterSpacing?: string };
      if ("letterSpacing" in measurementCtx) {
        ctxAny.letterSpacing = "1px";
        supportsCanvasLetterSpacing = ctxAny.letterSpacing === "1px";
        ctxAny.letterSpacing = "0px";
      } else {
        supportsCanvasLetterSpacing = false;
      }
    } catch {
      supportsCanvasLetterSpacing = false;
    }
  }
  return measurementCtx;
}

function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (GRAPHEME_SEGMENTER) {
    const out: string[] = [];
    for (const seg of GRAPHEME_SEGMENTER.segment(text)) {
      out.push(seg.segment);
    }
    return out;
  }
  return Array.from(text);
}

function countGraphemes(text: string): number {
  if (!text) return 0;
  if (GRAPHEME_SEGMENTER) {
    let count = 0;
    for (const _ of GRAPHEME_SEGMENTER.segment(text)) {
      count++;
    }
    return count;
  }
  return Array.from(text).length;
}

function measureWithSpec(text: string, spec: ResolvedMeasureSpec): number {
  if (!text) return 0;
  const cacheKey = `${spec.cacheKey}:::${text}`;
  const cached = widthCache.get(cacheKey);
  if (cached !== undefined) return cached;

  try {
    const ctx = getMeasurementContext();
    if (ctx) {
      ctx.font = spec.ctxFont;
      const lsPx = spec.fontSize * spec.letterSpacingEm;
      if (supportsCanvasLetterSpacing) {
        (ctx as unknown as { letterSpacing: string }).letterSpacing = `${lsPx.toFixed(3)}px`;
      }
      const metrics = ctx.measureText(text);
      let rawWidth = metrics.width;
      if (!supportsCanvasLetterSpacing && lsPx !== 0) {
        rawWidth += Math.max(0, countGraphemes(text) - 1) * lsPx;
      }
      // 保留 1.5% 亚像素渲染与字体回退微余量，取代粗暴的 10% 冗余放大
      const finalWidth = Math.round(rawWidth * spec.scale * 1.015 * 10) / 10;
      widthCache.set(cacheKey, finalWidth);
      return finalWidth;
    }
  } catch (err) {
    console.warn("[lyricWrap] Canvas 测量异常，降级为字宽估算:", err);
  }

  // 兜底降级估算：方块字按全角，西文按半角，累加字距与缩放
  let estimated = 0;
  const graphemes = splitGraphemes(text);
  for (const g of graphemes) {
    const code = g.codePointAt(0) ?? 0;
    estimated += code > 255 ? spec.fontSize : spec.fontSize * 0.55;
  }
  if (spec.letterSpacingEm !== 0 && graphemes.length > 1) {
    estimated += (graphemes.length - 1) * spec.fontSize * spec.letterSpacingEm;
  }
  const fallbackWidth = Math.round(estimated * spec.scale * 1.015 * 10) / 10;
  widthCache.set(cacheKey, fallbackWidth);
  return fallbackWidth;
}

/**
 * 测量指定文本在特定字体配置下的真实渲染像素宽度
 */
export function measureLyricTextWidth(
  text: string,
  fontOrOptions: string | LyricMeasureOptions = `bold 22px ${LYRIC_SERIF_FONT_FAMILY}`
): number {
  return measureWithSpec(text, resolveMeasureSpec(fontOrOptions));
}

// 绝对行首禁则标点：即使前面隔着空格，也绝不允许出现在折行后的行首
const PUNCT_START_FORBIDDEN = new Set([
  ",", ".", "!", "?", ";", ":", ")", "]", "}", ">",
  "，", "。", "！", "？", "；", "：", "）", "］", "｝", "〉", "》", "」", "』", "】", "〕",
  "、", "·", "・", "…", "—", "～", "〜", "~", "%", "‰", "”", "’"
]);

// 紧邻行首禁则字符：仅当紧贴前一非空白词元时才向后粘合（如连字符、日文长音、小假名）
const ADJACENT_START_FORBIDDEN = new Set([
  "-", "ー", "々", "ゝ", "ゞ", "ヽ", "ヾ",
  "ぁ", "ぃ", "ぅ", "ぇ", "ぉ", "っ", "ゃ", "ゅ", "ょ", "ゎ",
  "ァ", "ィ", "ゥ", "ェ", "ォ", "ッ", "ャ", "ュ", "ョ", "ヮ", "ヵ", "ヶ"
]);

// 行尾禁则字符：绝不允许出现在折行前的行尾（与后一非空白词元紧贴）
const END_FORBIDDEN_CHARS = new Set([
  "(", "[", "{", "<",
  "（", "［", "｛", "〈", "《", "「", "『", "【", "〔", "“", "‘"
]);

const WHITESPACE_ONLY_RE = /^\s+$/;
const LATIN_END_RE = /[a-zA-Z0-9\u00C0-\u024F\u1E00-\u1EFF]$/;
const LATIN_START_RE = /^[a-zA-Z0-9\u00C0-\u024F\u1E00-\u1EFF]/;
const CLAUSE_END_RE = /[，,、；;。．.！!？?]/;

/**
 * 分词并按 Kinsoku 标点禁则合并词元；异常处理 ASCII 引号开闭消歧、连续行尾禁则与跨空白行首禁则。
 * 异常时降级为空白切分。
 */
export function tokenizeLyric(text: string): string[] {
  if (!text) return [];

  try {
    const rawSegments: string[] = [];

    if (WORD_SEGMENTER) {
      for (const seg of WORD_SEGMENTER.segment(text)) {
        rawSegments.push(seg.segment);
      }
    } else {
      const matches =
        text.match(/[a-zA-Z0-9\u00C0-\u024F\u1E00-\u1EFF'-]+|\s+|[^\s]/g) || [text];
      rawSegments.push(...matches);
    }

    // 预扫描：对 ASCII 直引号 (' / ") 按上下文与开闭配对栈判定角色
    const quoteRoles = new Array<"start" | "end" | "word" | null>(rawSegments.length).fill(null);
    let openDouble = false;
    let openSingle = false;

    for (let i = 0; i < rawSegments.length; i++) {
      const seg = rawSegments[i];
      if (seg !== '"' && seg !== "'") continue;

      const prev = i > 0 ? rawSegments[i - 1] : "";
      const next = i + 1 < rawSegments.length ? rawSegments[i + 1] : "";
      const prevIsEmptyOrSpace = !prev || WHITESPACE_ONLY_RE.test(prev);
      const prevIsOpening = prev.length > 0 && END_FORBIDDEN_CHARS.has(prev);
      const nextIsEmptyOrSpace = !next || WHITESPACE_ONLY_RE.test(next);

      if (seg === "'") {
        // 单词内部缩写（如 don't 被拆开时）粘合为整体词
        if (!prevIsEmptyOrSpace && !prevIsOpening && !nextIsEmptyOrSpace && LATIN_START_RE.test(next)) {
          quoteRoles[i] = "word";
        } else if (!prevIsEmptyOrSpace && !prevIsOpening && (nextIsEmptyOrSpace || PUNCT_START_FORBIDDEN.has(next))) {
          openSingle = false;
          quoteRoles[i] = "start"; // 行首禁则：向右闭合绑定到前词
        } else if (!openSingle && (prevIsEmptyOrSpace || prevIsOpening) && !nextIsEmptyOrSpace) {
          openSingle = true;
          quoteRoles[i] = "end"; // 行尾禁则：向左开启绑定到后词
        } else if (openSingle && !prevIsEmptyOrSpace) {
          openSingle = false;
          quoteRoles[i] = "start";
        } else {
          quoteRoles[i] = !nextIsEmptyOrSpace ? "end" : "start";
        }
      } else {
        if (!openDouble && (prevIsEmptyOrSpace || prevIsOpening) && !nextIsEmptyOrSpace) {
          openDouble = true;
          quoteRoles[i] = "end";
        } else if (openDouble && !prevIsEmptyOrSpace) {
          openDouble = false;
          quoteRoles[i] = "start";
        } else if (!prevIsEmptyOrSpace) {
          quoteRoles[i] = "start";
        } else {
          quoteRoles[i] = "end";
        }
      }
    }

    const mergedTokens: string[] = [];
    let pendingPrefix = "";

    for (let i = 0; i < rawSegments.length; i++) {
      let cur = rawSegments[i];
      const role = quoteRoles[i];

      // 单词内撇号与前后字母粘合（如 ["don", "'", "t"] -> "don't"）
      if (role === "word" && mergedTokens.length > 0 && i + 1 < rawSegments.length) {
        mergedTokens[mergedTokens.length - 1] += cur + rawSegments[i + 1];
        i++;
        continue;
      }

      const isEndForbidden = END_FORBIDDEN_CHARS.has(cur) || role === "end";
      if (isEndForbidden && i + 1 < rawSegments.length) {
        // 连续行尾禁则字符累积至 pendingPrefix（如 "「（"）
        pendingPrefix += cur;
        continue;
      }

      // 若 pendingPrefix 非空且紧随空白（如 "( "），把空白一起留给后续实质词元，避免 "(" 留尾
      if (pendingPrefix && WHITESPACE_ONLY_RE.test(cur)) {
        pendingPrefix += cur;
        continue;
      }

      const isPunctStartForbidden = PUNCT_START_FORBIDDEN.has(cur) || role === "start";
      if (isPunctStartForbidden && !pendingPrefix && mergedTokens.length > 0) {
        const lastIdx = mergedTokens.length - 1;
        // 若前一 token 是空白且更前方存在实质 token，跨空白粘合（如 "world" + " " + ")" -> "world )"）
        if (WHITESPACE_ONLY_RE.test(mergedTokens[lastIdx]) && mergedTokens.length >= 2) {
          const spaceTok = mergedTokens.pop()!;
          mergedTokens[mergedTokens.length - 1] += spaceTok + cur;
        } else {
          mergedTokens[lastIdx] += cur;
        }
        continue;
      }

      if (
        ADJACENT_START_FORBIDDEN.has(cur) &&
        !pendingPrefix &&
        mergedTokens.length > 0 &&
        !WHITESPACE_ONLY_RE.test(mergedTokens[mergedTokens.length - 1])
      ) {
        mergedTokens[mergedTokens.length - 1] += cur;
        continue;
      }

      if (pendingPrefix) {
        cur = pendingPrefix + cur;
        pendingPrefix = "";
      }

      mergedTokens.push(cur);
    }

    if (pendingPrefix) {
      if (mergedTokens.length > 0) {
        mergedTokens[mergedTokens.length - 1] += pendingPrefix;
      } else {
        mergedTokens.push(pendingPrefix);
      }
    }

    return mergedTokens;
  } catch (err) {
    console.warn("[lyricWrap] tokenizeLyric 出现异常，执行保底分词:", err);
    return text.split(/\s+/).filter(Boolean);
  }
}

/**
 * 音节感知的歌词片段时长权重估算（供主舞台多行卡拉 OK 扫掠与任务栏接力共用）
 * 避免中英混排时 UTF-16 `.length` 让英文字符虚占 80%+ 时长
 */
export function estimateLyricTimingWeight(text: string): number {
  const trimmed = (text || "").trim();
  if (!trimmed) return 0;

  let weight = 0;
  // 匹配连续拉丁词、连续数字、单个 CJK 字符或符号
  const chunks =
    trimmed.match(
      /[a-zA-Z\u00C0-\u024F\u1E00-\u1EFF']+|[\d]+|[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]|[^\s]/g
    ) || [];

  for (const chunk of chunks) {
    if (/^[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]$/.test(chunk)) {
      // 汉字 / 假名 / 韩文音节：约 1 拍
      weight += 1.0;
    } else if (/^[a-zA-Z\u00C0-\u024F\u1E00-\u1EFF']+$/.test(chunk)) {
      // 英文单词按元音簇粗略估算音节数，去除静音词尾 e 偏差
      const cleaned = chunk.toLowerCase().replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, "");
      const vowelGroups = cleaned.match(/[aeiouy\u00C0-\u024F]+/g);
      const syllables = Math.max(1, vowelGroups ? vowelGroups.length : 1);
      weight += syllables;
    } else if (/^\d+$/.test(chunk)) {
      weight += Math.max(1, Math.min(chunk.length, 4) * 0.75);
    } else {
      // 标点符号几乎不占演唱时长
      weight += 0.1;
    }
  }

  return Math.max(0.5, Math.round(weight * 100) / 100);
}

/** 拆解单 token 超过 maxWidth 的极端无空格长串，防止渲染溢出 */
function expandOversizedTokens(
  tokens: string[],
  maxWidth: number,
  spec: ResolvedMeasureSpec
): string[] {
  let hasOversized = false;
  for (const t of tokens) {
    if (!WHITESPACE_ONLY_RE.test(t) && measureWithSpec(t, spec) > maxWidth) {
      hasOversized = true;
      break;
    }
  }
  if (!hasOversized) return tokens;

  const expanded: string[] = [];
  for (const t of tokens) {
    if (WHITESPACE_ONLY_RE.test(t) || measureWithSpec(t, spec) <= maxWidth) {
      expanded.push(t);
      continue;
    }
    const graphemes = splitGraphemes(t);
    if (graphemes.length <= 1) {
      expanded.push(t);
    } else {
      expanded.push(...graphemes);
    }
  }
  return expanded;
}

interface TokenMetrics {
  tokens: string[];
  isSpace: boolean[];
  prefixSum: number[];
  nonSpaceCountPrefix: number[];
}

function buildTokenMetrics(tokens: string[], spec: ResolvedMeasureSpec): TokenMetrics {
  const n = tokens.length;
  const isSpace = new Array<boolean>(n);
  const prefixSum = new Array<number>(n + 1);
  const nonSpaceCountPrefix = new Array<number>(n + 1);
  prefixSum[0] = 0;
  nonSpaceCountPrefix[0] = 0;

  for (let i = 0; i < n; i++) {
    const t = tokens[i];
    const sp = WHITESPACE_ONLY_RE.test(t);
    isSpace[i] = sp;
    prefixSum[i + 1] = prefixSum[i] + measureWithSpec(t, spec);
    nonSpaceCountPrefix[i + 1] = nonSpaceCountPrefix[i] + (sp ? 0 : 1);
  }

  return { tokens, isSpace, prefixSum, nonSpaceCountPrefix };
}

/** O(1) 计算 tokens[start..end) 去除首尾空白后的近似像素宽度 */
function approxRangeWidth(
  m: TokenMetrics,
  start: number,
  end: number,
  spec: ResolvedMeasureSpec
): number {
  let s = start;
  while (s < end && m.isSpace[s]) s++;
  let e = end;
  while (e > s && m.isSpace[e - 1]) e--;
  if (s >= e) return 0;

  let w = m.prefixSum[e] - m.prefixSum[s];
  if (spec.letterSpacingEm !== 0) {
    const joinedBoundaries = Math.max(0, e - s - 1);
    w += joinedBoundaries * spec.fontSize * spec.letterSpacingEm * spec.scale;
  }
  return w;
}

function joinTrimmedRange(tokens: string[], start: number, end: number): string {
  let raw = "";
  for (let i = start; i < end; i++) {
    raw += tokens[i];
  }
  return raw.trim();
}

/** 局部切分边界惩罚：彻底取代全局 hasSpaces 误杀逻辑 */
function computeBoundaryPenalty(tokens: string[], isSpace: boolean[], k: number): number {
  const prev = tokens[k - 1];
  const next = tokens[k];
  if (isSpace[k - 1] || isSpace[k] || /\s$/.test(prev) || /^\s/.test(next)) {
    return -80;
  }
  if (CLAUSE_END_RE.test(prev.slice(-1))) {
    return -40;
  }
  // 仅当左右紧邻均为拉丁字母/数字且无空白分隔时，施加重罚防止腰斩单词
  if (LATIN_END_RE.test(prev) && LATIN_START_RE.test(next)) {
    return 1500;
  }
  // 连字符后断点仅轻微惩罚，优先于字素硬切
  if (prev.endsWith("-")) {
    return 120;
  }
  return 0;
}

function evaluateTwoLineCost(
  w1: number,
  w2: number,
  len2: number,
  maxWidth: number,
  fontSize: number,
  boundaryCost: number
): number {
  const TARGET_RATIO = 1.5; // 目标上下行宽比 3:2
  const ratio = w2 > 0 ? w1 / w2 : 999;
  let cost = Math.abs(ratio - TARGET_RATIO) * 120;

  // 硬约束：上行宽于下行 (W1 >= W2)，避免倒梯形排版
  if (w1 < w2) {
    cost += 20000 + (w2 - w1) * 30;
  }

  if (w1 > maxWidth) {
    cost += 1500 + (w1 - maxWidth) * 5;
  }
  if (w2 > maxWidth) {
    cost += 1500 + (w2 - maxWidth) * 5;
  }

  if (len2 <= 1) {
    cost += 3500;
  } else if (len2 === 2 && w2 < fontSize * 2.1) {
    cost += 1800;
  }

  return cost + boundaryCost;
}

// 2 行 3:2 平衡搜索：前缀和 O(N) 初筛后对 Top-5 候选执行精确 Canvas 测量校验
function solveTwoLines(
  m: TokenMetrics,
  maxWidth: number,
  spec: ResolvedMeasureSpec
): { lines: [string, string]; w1: number; w2: number } | null {
  const n = m.tokens.length;
  const candidates: Array<{ k: number; approxCost: number; boundaryCost: number }> = [];

  for (let k = 1; k < n; k++) {
    const w1 = approxRangeWidth(m, 0, k, spec);
    const w2 = approxRangeWidth(m, k, n, spec);
    if (w1 <= 0 || w2 <= 0) continue;

    let charLen2 = 0;
    for (let i = k; i < n; i++) {
      if (!m.isSpace[i]) charLen2 += m.tokens[i].length;
    }

    const boundaryCost = computeBoundaryPenalty(m.tokens, m.isSpace, k);
    const approxCost = evaluateTwoLineCost(
      w1,
      w2,
      charLen2,
      maxWidth,
      spec.fontSize,
      boundaryCost
    );
    candidates.push({ k, approxCost, boundaryCost });
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => a.approxCost - b.approxCost);
  const topK = candidates.slice(0, Math.min(5, candidates.length));

  let bestLines: [string, string] | null = null;
  let bestW1 = 0;
  let bestW2 = 0;
  let bestExactCost = Infinity;

  for (const cand of topK) {
    const line1 = joinTrimmedRange(m.tokens, 0, cand.k);
    const line2 = joinTrimmedRange(m.tokens, cand.k, n);
    if (!line1 || !line2) continue;

    const exactW1 = measureWithSpec(line1, spec);
    const exactW2 = measureWithSpec(line2, spec);
    const cost = evaluateTwoLineCost(
      exactW1,
      exactW2,
      countGraphemes(line2),
      maxWidth,
      spec.fontSize,
      cand.boundaryCost
    );

    if (cost < bestExactCost) {
      bestExactCost = cost;
      bestLines = [line1, line2];
      bestW1 = exactW1;
      bestW2 = exactW2;
    }
  }

  return bestLines ? { lines: bestLines, w1: bestW1, w2: bestW2 } : null;
}

/**
 * Knuth-Plass 风格多行动态规划（用于 maxLines >= 3 且两行不足以容纳的窄屏/超长句）
 */
function solveMultiLinesDP(
  m: TokenMetrics,
  totalWidth: number,
  maxWidth: number,
  maxLines: number,
  spec: ResolvedMeasureSpec
): string[] {
  const n = m.tokens.length;
  const maxL = Math.max(2, Math.min(maxLines, n));

  let chosenLines: string[] | null = null;
  let bestOverallScore = Infinity;

  // 优先寻找能将所有行控制在 maxWidth 内的最小行数；若均无法完全容纳则取 maxL
  for (let targetLines = 3; targetLines <= maxL; targetLines++) {
    const idealW = Math.min(maxWidth, totalWidth / targetLines);
    const dp: number[][] = Array.from({ length: targetLines + 1 }, () =>
      new Array<number>(n + 1).fill(Infinity)
    );
    const prev: number[][] = Array.from({ length: targetLines + 1 }, () =>
      new Array<number>(n + 1).fill(-1)
    );
    dp[0][0] = 0;

    const allowOverflowBalance = totalWidth > targetLines * maxWidth * 0.95;
    for (let l = 1; l <= targetLines; l++) {
      for (let i = l; i <= n; i++) {
        for (let j = l - 1; j < i; j++) {
          if (!Number.isFinite(dp[l - 1][j])) continue;
          const w = approxRangeWidth(m, j, i, spec);
          if (w <= 0) continue;

          let lineCost = 0;
          if (w > maxWidth) {
            const overRatio = (w - maxWidth) / maxWidth;
            const diffRatio = (w - idealW) / maxWidth;
            lineCost += allowOverflowBalance
              ? overRatio * overRatio * 12000 + diffRatio * diffRatio * 4000
              : 50000 + (w - maxWidth) * 60;
          } else {
            const slackRatio = (maxWidth - w) / maxWidth;
            const diffRatio = (w - idealW) / maxWidth;
            lineCost += slackRatio * slackRatio * 300 + diffRatio * diffRatio * 700;
          }

          // 避免最后一行孤字
          if (l === targetLines && i === n) {
            let charLen = 0;
            for (let t = j; t < i; t++) {
              if (!m.isSpace[t]) charLen += m.tokens[t].length;
            }
            if (charLen <= 1) lineCost += 3500;
            else if (charLen === 2 && w < spec.fontSize * 2.1) lineCost += 1800;
          }

          if (j > 0) {
            lineCost += computeBoundaryPenalty(m.tokens, m.isSpace, j);
          }

          const totalCost = dp[l - 1][j] + lineCost;
          if (totalCost < dp[l][i]) {
            dp[l][i] = totalCost;
            prev[l][i] = j;
          }
        }
      }
    }

    const endCost = dp[targetLines][n];
    if (!Number.isFinite(endCost)) continue;

    // 重建切分路径并用真实测量校验是否无溢出
    const indices: number[] = [n];
    let cur = n;
    for (let l = targetLines; l >= 1; l--) {
      cur = prev[l][cur];
      indices.push(cur);
    }
    indices.reverse();

    const candidateLines: string[] = [];
    let hasOverflow = false;
    for (let l = 0; l < targetLines; l++) {
      const text = joinTrimmedRange(m.tokens, indices[l], indices[l + 1]);
      if (text) {
        if (measureWithSpec(text, spec) > maxWidth) {
          hasOverflow = true;
        }
        candidateLines.push(text);
      }
    }

    if (!hasOverflow && candidateLines.length > 0) {
      return candidateLines;
    }

    if (endCost < bestOverallScore && candidateLines.length > 0) {
      bestOverallScore = endCost;
      chosenLines = candidateLines;
    }
  }

  return chosenLines ?? [joinTrimmedRange(m.tokens, 0, n)];
}

function wrapSingleParagraph(
  trimmed: string,
  maxWidth: number,
  spec: ResolvedMeasureSpec
): WrappedLyricResult {
  const totalWidth = measureWithSpec(trimmed, spec);

  if (totalWidth <= maxWidth || spec.maxLines <= 1) {
    return {
      lines: [trimmed],
      isWrapped: false,
      ratio: 1,
      width1: totalWidth,
      width2: 0,
    };
  }

  let tokens = tokenizeLyric(trimmed);
  tokens = expandOversizedTokens(tokens, maxWidth, spec);

  if (tokens.length <= 1) {
    return {
      lines: [trimmed],
      isWrapped: false,
      ratio: 1,
      width1: totalWidth,
      width2: 0,
    };
  }

  const metrics = buildTokenMetrics(tokens, spec);
  const twoLine = solveTwoLines(metrics, maxWidth, spec);

  // 若允许 3 行及以上，且两行方案任一行仍明显超出容器，自动切入多行 Knuth-Plass DP
  if (
    spec.maxLines >= 3 &&
    (!twoLine || twoLine.w1 > maxWidth || twoLine.w2 > maxWidth)
  ) {
    const dpLines = solveMultiLinesDP(metrics, totalWidth, maxWidth, spec.maxLines, spec);
    if (dpLines.length >= 2) {
      const w1 = measureWithSpec(dpLines[0], spec);
      const w2 = measureWithSpec(dpLines[1], spec);
      return {
        lines: dpLines,
        isWrapped: true,
        ratio: w2 > 0 ? Math.round((w1 / w2) * 100) / 100 : 1,
        width1: w1,
        width2: w2,
      };
    }
  }

  if (twoLine) {
    return {
      lines: twoLine.lines,
      isWrapped: true,
      ratio: twoLine.w2 > 0 ? Math.round((twoLine.w1 / twoLine.w2) * 100) / 100 : 1.5,
      width1: twoLine.w1,
      width2: twoLine.w2,
    };
  }

  return {
    lines: [trimmed],
    isWrapped: false,
    ratio: 1,
    width1: totalWidth,
    width2: 0,
  };
}

/**
 * 歌词视觉平衡折行入口；含 512 条 LRU 缓存，异常时降级返回单行原文。
 *
 * @param maxWidth 容器单行安全像素宽度（下限钳制为 80px，默认 520px）
 * @param fontOrOptions Canvas 字体字符串或结构化测量配置（含字距、缩放与 `maxLines`）
 */
export function wrapLyricText(
  text: string,
  maxWidth: number = 520,
  fontOrOptions: string | LyricMeasureOptions = `bold 22px ${LYRIC_SERIF_FONT_FAMILY}`
): WrappedLyricResult {
  const trimmed = (text || "").trim();
  if (!trimmed) {
    return { lines: [""], isWrapped: false, ratio: 1, width1: 0, width2: 0 };
  }

  const safeWidth = Math.max(80, Math.floor(maxWidth));
  const spec = resolveMeasureSpec(fontOrOptions);
  const wrapKey = `${spec.cacheKey}::${safeWidth}::${spec.maxLines}::${trimmed}`;
  const cached = wrapCache.get(wrapKey);
  if (cached) return cached;

  try {
    // 显式换行：对每一段各自校验宽度并在预算内折行，不静默丢弃或跳过宽度检查
    if (trimmed.includes("\n")) {
      const parts = trimmed
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      const resultLines: string[] = [];

      for (let pIdx = 0; pIdx < parts.length; pIdx++) {
        const part = parts[pIdx];
        if (resultLines.length >= spec.maxLines) {
          // 超出上限时合并到末行，确保歌词内容不丢失
          resultLines[resultLines.length - 1] = `${resultLines[resultLines.length - 1]} ${part}`;
          continue;
        }
        const remainingPartsAfter = parts.length - 1 - pIdx;
        const remainingBudget = Math.max(
          1,
          spec.maxLines - resultLines.length - remainingPartsAfter
        );
        const subRes = wrapSingleParagraph(part, safeWidth, {
          ...spec,
          maxLines: remainingBudget,
        });
        resultLines.push(...subRes.lines);
      }

      const w1 = measureWithSpec(resultLines[0] || "", spec);
      const w2 = measureWithSpec(resultLines[1] || "", spec);
      const out: WrappedLyricResult = {
        lines: resultLines,
        isWrapped: resultLines.length > 1,
        ratio: w2 > 0 ? Math.round((w1 / w2) * 100) / 100 : 1,
        width1: w1,
        width2: w2,
      };
      wrapCache.set(wrapKey, out);
      return out;
    }

    const out = wrapSingleParagraph(trimmed, safeWidth, spec);
    wrapCache.set(wrapKey, out);
    return out;
  } catch (err) {
    console.warn("[lyricWrap] wrapLyricText 异常，安全降级为单行:", err);
    return {
      lines: [trimmed],
      isWrapped: false,
      ratio: 1,
      width1: 0,
      width2: 0,
    };
  }
}
