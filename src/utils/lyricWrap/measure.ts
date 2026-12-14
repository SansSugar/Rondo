/**
 * 歌词离屏 Canvas 像素测量、统一字距口径与有界 LRU 缓存。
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
  /** 全行最大实际渲染像素宽度（覆盖 3 行及以上折行） */
  maxLineWidth: number;
}

export interface ResolvedMeasureSpec {
  ctxFont: string;
  fontSize: number;
  letterSpacingEm: number;
  scale: number;
  maxLines: number;
  cacheKey: string;
}

/** 渲染余量倍率：保留 1.5% 亚像素渲染与字体回退微余量 */
export const MEASURE_SAFETY_FACTOR = 1.015;

/** 有界 LRU 缓存（基于 JS Map 插入有序性，O(1) 读写与淘汰） */
export class LruCache<K, V> {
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

const GRAPHEME_SEGMENTER: Intl.Segmenter | null =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

let measurementCanvas: HTMLCanvasElement | null = null;
let measurementCtx: CanvasRenderingContext2D | null = null;

export const widthCache = new LruCache<string, number>(4096);
export const wrapCache = new LruCache<string, WrappedLyricResult>(512);

/** 清空离屏像素度量与折行缓存（WebFont 加载完成后触发重测） */
export function clearLyricMeasureCache(): void {
  widthCache.clear();
  wrapCache.clear();
}

export function resolveMeasureSpec(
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
    // 始终保持 Canvas 2D 原生 letterSpacing 为 0px，避免 Chromium 对每个字素（含末字）追加字距导致前缀和近似值失真
    if (measurementCtx && "letterSpacing" in measurementCtx) {
      try {
        (measurementCtx as unknown as { letterSpacing: string }).letterSpacing = "0px";
      } catch {
        // 忽略不支持写入的环境
      }
    }
  }
  return measurementCtx;
}

export function splitGraphemes(text: string): string[] {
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

export function countGraphemes(text: string): number {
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

export function measureWithSpec(text: string, spec: ResolvedMeasureSpec): number {
  if (!text) return 0;
  const cacheKey = `${spec.cacheKey}:::${text}`;
  const cached = widthCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const lsPx = spec.fontSize * spec.letterSpacingEm;

  try {
    const ctx = getMeasurementContext();
    if (ctx) {
      ctx.font = spec.ctxFont;
      let rawWidth = ctx.measureText(text).width;
      // 统一按字素间实际间隔数 (N - 1) 精确计入字距，使单 token 测量与整句前缀和近似严丝合缝
      if (lsPx !== 0) {
        rawWidth += Math.max(0, countGraphemes(text) - 1) * lsPx;
      }
      const finalWidth = Math.round(rawWidth * spec.scale * MEASURE_SAFETY_FACTOR * 10) / 10;
      widthCache.set(cacheKey, finalWidth);
      return finalWidth;
    }
  } catch (err) {
    console.warn("[lyricWrap] Canvas 测量异常，降级为字宽估算:", err);
  }

  let estimated = 0;
  const graphemes = splitGraphemes(text);
  for (const g of graphemes) {
    const code = g.codePointAt(0) ?? 0;
    estimated += code > 255 ? spec.fontSize : spec.fontSize * 0.55;
  }
  if (lsPx !== 0 && graphemes.length > 1) {
    estimated += (graphemes.length - 1) * lsPx;
  }
  const fallbackWidth = Math.round(estimated * spec.scale * MEASURE_SAFETY_FACTOR * 10) / 10;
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
