/**
 * 歌词分词（Intl.Segmenter）、Kinsoku 标点禁则合并与音节演唱时长权重估算。
 */

// 模块级单例 Word Segmenter（避免在 60fps 渲染链路中反复初始化 ICU 引擎）
const WORD_SEGMENTER: Intl.Segmenter | null =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "word" })
    : null;

// 绝对行首禁则标点：即使前面隔着空格，也绝不允许出现在折行后的行首
const PUNCT_START_FORBIDDEN = new Set([
  ",", ".", "!", "?", ";", ":", ")", "]", "}", ">",
  "，", "。", "！", "？", "；", "：", "）", "］", "｝", "〉", "》", "」", "』", "】", "〕",
  "、", "·", "・", "…", "—", "～", "〜", "~", "%", "‰", "”", "’",
]);

// 紧邻行首禁则字符：仅当紧贴前一非空白词元时才向后粘合（如连字符、日文长音、小假名）
const ADJACENT_START_FORBIDDEN = new Set([
  "-", "ー", "々", "ゝ", "ゞ", "ヽ", "ヾ",
  "ぁ", "ぃ", "ぅ", "ぇ", "ぉ", "っ", "ゃ", "ゅ", "ょ", "ゎ",
  "ァ", "ィ", "ゥ", "ェ", "ォ", "ッ", "ャ", "ュ", "ョ", "ヮ", "ヵ", "ヶ",
]);

// 行尾禁则字符：绝不允许出现在折行前的行尾（与后一非空白词元紧贴）
const END_FORBIDDEN_CHARS = new Set([
  "(", "[", "{", "<",
  "（", "［", "｛", "〈", "《", "「", "『", "【", "〔", "“", "‘",
]);

export const WHITESPACE_ONLY_RE = /^\s+$/;
export const LATIN_END_RE = /[a-zA-Z0-9\u00C0-\u024F\u1E00-\u1EFF]$/;
export const LATIN_START_RE = /^[a-zA-Z0-9\u00C0-\u024F\u1E00-\u1EFF]/;
export const CLAUSE_END_RE = /[，,、；;。．.！!？?]/;

/**
 * 分词并按 Kinsoku 标点禁则合并词元；处理 ASCII 引号开闭消歧、连续行尾禁则与跨空白行首禁则。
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
          quoteRoles[i] = "start";
        } else if (!openSingle && (prevIsEmptyOrSpace || prevIsOpening) && !nextIsEmptyOrSpace) {
          openSingle = true;
          quoteRoles[i] = "end";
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
  const chunks =
    trimmed.match(
      /[a-zA-Z\u00C0-\u024F\u1E00-\u1EFF']+|[\d]+|[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]|[^\s]/g
    ) || [];

  for (const chunk of chunks) {
    if (/^[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]$/.test(chunk)) {
      weight += 1.0;
    } else if (/^[a-zA-Z\u00C0-\u024F\u1E00-\u1EFF']+$/.test(chunk)) {
      const cleaned = chunk.toLowerCase().replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, "");
      const vowelGroups = cleaned.match(/[aeiouy\u00C0-\u024F]+/g);
      const syllables = Math.max(1, vowelGroups ? vowelGroups.length : 1);
      weight += syllables;
    } else if (/^\d+$/.test(chunk)) {
      weight += Math.max(1, Math.min(chunk.length, 4) * 0.75);
    } else {
      weight += 0.1;
    }
  }

  return Math.max(0.5, Math.round(weight * 100) / 100);
}
