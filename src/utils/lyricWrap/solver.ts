/**
 * 歌词视觉平衡折行求解器：2 行 3:2 平衡搜索 + 多行剪枝 Knuth-Plass 动态规划。
 */

import {
  countGraphemes,
  LYRIC_SERIF_FONT_FAMILY,
  LyricMeasureOptions,
  MEASURE_SAFETY_FACTOR,
  measureWithSpec,
  ResolvedMeasureSpec,
  resolveMeasureSpec,
  splitGraphemes,
  wrapCache,
  WrappedLyricResult,
} from "./measure";
import {
  CLAUSE_END_RE,
  LATIN_END_RE,
  LATIN_START_RE,
  tokenizeLyric,
  WHITESPACE_ONLY_RE,
} from "./tokenizer";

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

/** O(1) 计算 tokens[start..end) 去除首尾空白后的近似像素宽度（与 measureWithSpec 字距口径一致） */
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
    w += joinedBoundaries * spec.fontSize * spec.letterSpacingEm * spec.scale * MEASURE_SAFETY_FACTOR;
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
 * Knuth-Plass 风格多行动态规划（用于 maxLines >= 3 且两行不足以容纳的窄屏/超长句），
 * 内层倒序枚举并在非溢出平衡模式下按 1.35× 上界剪枝，避免极端超长句退化为完整 O(L·N²)。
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
    const pruneUpperBound = maxWidth * 1.35;

    for (let l = 1; l <= targetLines; l++) {
      for (let i = l; i <= n; i++) {
        for (let j = i - 1; j >= l - 1; j--) {
          const w = approxRangeWidth(m, j, i, spec);
          if (!allowOverflowBalance && w > pruneUpperBound) {
            break;
          }
          if (!Number.isFinite(dp[l - 1][j]) || w <= 0) continue;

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
      maxLineWidth: totalWidth,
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
      maxLineWidth: totalWidth,
    };
  }

  const metrics = buildTokenMetrics(tokens, spec);
  const twoLine = solveTwoLines(metrics, maxWidth, spec);

  if (
    spec.maxLines >= 3 &&
    (!twoLine || twoLine.w1 > maxWidth || twoLine.w2 > maxWidth)
  ) {
    const dpLines = solveMultiLinesDP(metrics, totalWidth, maxWidth, spec.maxLines, spec);
    if (dpLines.length >= 2) {
      const widths = dpLines.map((l) => measureWithSpec(l, spec));
      const w1 = widths[0] ?? 0;
      const w2 = widths[1] ?? 0;
      return {
        lines: dpLines,
        isWrapped: true,
        ratio: w2 > 0 ? Math.round((w1 / w2) * 100) / 100 : 1,
        width1: w1,
        width2: w2,
        maxLineWidth: widths.reduce((m, w) => (w > m ? w : m), 0),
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
      maxLineWidth: Math.max(twoLine.w1, twoLine.w2),
    };
  }

  return {
    lines: [trimmed],
    isWrapped: false,
    ratio: 1,
    width1: totalWidth,
    width2: 0,
    maxLineWidth: totalWidth,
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
    return { lines: [""], isWrapped: false, ratio: 1, width1: 0, width2: 0, maxLineWidth: 0 };
  }

  const safeWidth = Math.max(80, Math.floor(maxWidth));
  const spec = resolveMeasureSpec(fontOrOptions);
  const wrapKey = `${spec.cacheKey}::${safeWidth}::${spec.maxLines}::${trimmed}`;
  const cached = wrapCache.get(wrapKey);
  if (cached) return cached;

  try {
    if (trimmed.includes("\n")) {
      const parts = trimmed
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      const resultLines: string[] = [];

      for (let pIdx = 0; pIdx < parts.length; pIdx++) {
        const part = parts[pIdx];
        if (resultLines.length >= spec.maxLines) {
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

      const widths = resultLines.map((l) => measureWithSpec(l || "", spec));
      const w1 = widths[0] ?? 0;
      const w2 = widths[1] ?? 0;
      const out: WrappedLyricResult = {
        lines: resultLines,
        isWrapped: resultLines.length > 1,
        ratio: w2 > 0 ? Math.round((w1 / w2) * 100) / 100 : 1,
        width1: w1,
        width2: w2,
        maxLineWidth: widths.reduce((m, w) => (w > m ? w : m), 0),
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
      maxLineWidth: 0,
    };
  }
}
