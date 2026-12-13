/**
 * 歌词演职员表、元数据行、纯音乐间奏标记识别与标题归一化。
 */

import type { LyricLine, Track } from "../../types/library";

const CREDIT_CHINESE_KEY_RE =
  /(?:作词|填词|谱曲|作曲|编曲|演唱|原唱|翻唱|主唱|和声|和音|伴唱|混音|缩混|母带|录音|制作|监制|吉他|贝斯|鼓|钢琴|键盘|弦乐|管乐|小提琴|大提琴|萨克斯|策划|企划|统筹|文案|设计|美工|视觉|发行|出品|厂牌|版权|鸣谢|感谢|翻译|校对|后期|总监|指导|工作室|录音棚|录音室|混音室|母带室|^词$|^曲$|^唱$|^编$|^混$|^录$|.*(?:手|师)$)/;

const CREDIT_ENGLISH_KEY_RE =
  /\b(?:lyrics?|lyricist|words|music|composer|composed\s+by|arranger?|arranged\s+by|vocal|vocals|singer|artist|feat\.?|producer|produced\s+by|executive_producer|mix|mixed\s+by|mixing|master|mastering|mastered\s+by|engineer|recording|recorded\s+at|studios?|records?|label|publisher|copyright|credits?|op|sp|translator|translation|guitar|piano|bass|drums?|violin|cello|sax|synth)\b/i;

const NON_CREDIT_DIALOGUE_KEY_RE =
  /^(男|女|合|齐|童|众人|旁白|问|答|他说|她说|我说|boy|girl|chorus|note|he\s+said|she\s+said|i\s+said)$/i;

const LOOSE_CHINESE_CREDIT_PREFIX_RE =
  /^(?:作词|填词|谱曲|作曲|编曲|演唱|原唱|翻唱|主唱|和声|和音|伴唱|混音|缩混|母带|录音|制作人?|监制|吉他|贝斯|钢琴|键盘|弦乐|管乐|小提琴|大提琴|萨克斯|策划|企划|统筹|发行|出品|厂牌|版权|鸣谢|录音棚|录音室|混音室|母带室|词|曲|唱|编|混|录)\s+(.+)$/;

const LOOSE_ENGLISH_CREDIT_PREFIX_RE =
  /^(?:lyrics?(?:\s+by)?|lyricist|words(?:\s+by)?|music(?:\s+by)?|composed\s+by|composer|arranged\s+by|arranger|produced\s+by|executive_producer|producer|mixed\s+by|mixing|mastered\s+by|mastering|recorded\s+at|recording|vocals?\s+by|op|sp)\s+(.+)$/i;

// 剥离版本括号与合作歌手尾注，避免音频标签带 "(Live)" 等后缀时无法命中歌词首行歌名
export function normalizeTrackToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(
      /\s*[\(\[（【][^)\]）】]*(?:live|remaster|ver|version|edit|mix|acoustic|demo|instrumental|伴奏|纯音乐|现场|版)[^)\]）】]*[\)\]）】]\s*$/gi,
      ""
    )
    .replace(/\s+(?:feat\.?|ft\.?)\s+.+$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

// 仅限前导块或尾部块调用，避免在正文区把以“吉他/钢琴”等词开头的正常唱词误判为演职员行
export function isLooseCreditLine(text: string): boolean {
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

export function isTrackHeaderDashLine(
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

export function isJapaneseText(text: string): boolean {
  return /[\u3040-\u309F\u30A0-\u30FF]/.test(text);
}
