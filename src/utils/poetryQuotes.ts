import {
  getLocaleIdleThemes,
  getLocalePoetryQuotes,
  IdlePoeticTheme,
  PoetryQuote,
} from "../i18n";

export type { IdlePoeticTheme, PoetryQuote };

export const IDLE_THEME_STORAGE_KEY = "rondo_idle_poetic_theme";
export const IDLE_THEME_INDEX_STORAGE_KEY = "rondo_idle_poetic_theme_index";

export function getIdlePoeticThemeAt(index: number, localeCode?: string): IdlePoeticTheme {
  const list = getLocaleIdleThemes(localeCode);
  if (list.length === 0) {
    return { title: "Rondo", subtitle: "", badge: "OPUS" };
  }
  const safeIdx = ((Math.floor(index) % list.length) + list.length) % list.length;
  return list[safeIdx];
}

export function getRandomIdleThemeIndex(localeCode?: string): number {
  const list = getLocaleIdleThemes(localeCode);
  return list.length > 0 ? Math.floor(Math.random() * list.length) : 0;
}

export function getRandomIdlePoeticTheme(localeCode?: string): IdlePoeticTheme {
  return getIdlePoeticThemeAt(getRandomIdleThemeIndex(localeCode), localeCode);
}

export function getStoredIdleThemeIndex(): number {
  try {
    const rawIdx = localStorage.getItem(IDLE_THEME_INDEX_STORAGE_KEY);
    if (rawIdx !== null) {
      const parsed = Number.parseInt(rawIdx, 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return parsed;
      }
    }
  } catch {
    // 忽略本地存储读取异常
  }
  return 0;
}

export function getStoredIdlePoeticTheme(localeCode?: string): IdlePoeticTheme {
  return getIdlePoeticThemeAt(getStoredIdleThemeIndex(), localeCode);
}

export function getPoetryQuoteAt(index: number, localeCode?: string): PoetryQuote {
  const list = getLocalePoetryQuotes(localeCode);
  if (list.length === 0) {
    return {
      line1: "",
      focusLine: "Rondo",
      line3: "",
      author: "",
    };
  }
  const safeIdx = ((Math.floor(index) % list.length) + list.length) % list.length;
  return list[safeIdx];
}

export function getRandomPoetryIndex(localeCode?: string): number {
  const list = getLocalePoetryQuotes(localeCode);
  return list.length > 0 ? Math.floor(Math.random() * list.length) : 0;
}

export function getRandomPoetry(localeCode?: string): PoetryQuote {
  return getPoetryQuoteAt(getRandomPoetryIndex(localeCode), localeCode);
}
