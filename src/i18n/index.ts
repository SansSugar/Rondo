/// <reference types="vite/client" />
import { useCallback, useEffect, useLayoutEffect, useMemo } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useSettingsStore } from "../stores/useSettingsStore";
import type zhCNMessages from "../locales/zh-CN.json";

export interface LocaleMeta {
  code: string;
  name: string;
  nativeName: string;
  bcp47: string;
  order?: number;
  matchPrefixes?: string[];
}

export interface IdlePoeticTheme {
  title: string;
  subtitle: string;
  badge: string;
}

export interface PoetryQuote {
  line1: string;
  trans1?: string;
  focusLine: string;
  focusTrans?: string;
  line3: string;
  trans3?: string;
  author: string;
}

export interface LocaleBundle {
  _meta: LocaleMeta;
  poetry?: {
    idleThemes?: IdlePoeticTheme[];
    quotes?: PoetryQuote[];
  };
  [key: string]: unknown;
}

export interface BackendLocaleTexts {
  localeCode: string;
  tray: {
    showLyric: string;
    hideLyric: string;
    lockLyric: string;
    unlockLyric: string;
    previous: string;
    playPause: string;
    next: string;
    exit: string;
  };
  dialog: {
    pickFolderTitle: string;
    pickLyricTitle: string;
    pickCoverTitle: string;
    filterLyric: string;
    filterImage: string;
    filterAll: string;
  };
  media: {
    unknownTrack: string;
    unknownArtist: string;
    unknownAlbum: string;
  };
}

type StringLeafPaths<T, Prefix extends string = ""> = T extends string
  ? Prefix
  : T extends Record<string, unknown>
  ? {
      [K in keyof T & string]: K extends "_meta" | "poetry"
        ? never
        : StringLeafPaths<T[K], Prefix extends "" ? K : `${Prefix}.${K}`>;
    }[keyof T & string]
  : never;

export type TranslationKey = StringLeafPaths<typeof zhCNMessages>;
export type TranslationParams = Record<string, string | number | null | undefined>;

const rawModules = import.meta.glob("../locales/*.json", {
  eager: true,
  import: "default",
}) as Record<string, LocaleBundle>;

const LOCALE_MAP = new Map<string, LocaleBundle>();
const REGISTERED_LOCALES: LocaleMeta[] = [];

for (const [filePath, bundle] of Object.entries(rawModules)) {
  if (!bundle || typeof bundle !== "object") continue;
  const fileCode = filePath.split("/").pop()?.replace(/\.json$/i, "") || "";
  const rawMeta = bundle._meta;
  const code = (rawMeta?.code || fileCode).trim();
  if (!code) continue;

  const normalizedMeta: LocaleMeta = {
    code,
    name: rawMeta?.name || code,
    nativeName: rawMeta?.nativeName || rawMeta?.name || code,
    bcp47: rawMeta?.bcp47 || code,
    order: typeof rawMeta?.order === "number" ? rawMeta.order : 100,
    matchPrefixes: Array.isArray(rawMeta?.matchPrefixes)
      ? rawMeta.matchPrefixes.map((p) => p.toLowerCase())
      : [code.toLowerCase(), code.split("-")[0].toLowerCase()],
  };

  LOCALE_MAP.set(code, { ...bundle, _meta: normalizedMeta });
  REGISTERED_LOCALES.push(normalizedMeta);
}

REGISTERED_LOCALES.sort((a, b) => {
  const orderDiff = (a.order ?? 100) - (b.order ?? 100);
  if (orderDiff !== 0) return orderDiff;
  return a.code.localeCompare(b.code);
});

const FALLBACK_PRIMARY = LOCALE_MAP.has("en") ? "en" : REGISTERED_LOCALES[0]?.code ?? "zh-CN";
const FALLBACK_SECONDARY = LOCALE_MAP.has("zh-CN") ? "zh-CN" : FALLBACK_PRIMARY;

/** 返回编译期自动发现的全部已注册语言包元信息列表。 */
export function getAvailableLocales(): readonly LocaleMeta[] {
  return REGISTERED_LOCALES;
}

/** 检测当前系统语言并匹配已注册语言包，未命中时回退英文。 */
export function detectSystemLocale(): string {
  if (typeof navigator === "undefined") {
    return FALLBACK_PRIMARY;
  }

  const candidates =
    Array.isArray(navigator.languages) && navigator.languages.length > 0
      ? navigator.languages
      : [navigator.language || ""];

  for (const rawLang of candidates) {
    const normalized = rawLang.trim().toLowerCase().replace(/_/g, "-");
    if (!normalized) continue;

    for (const meta of REGISTERED_LOCALES) {
      if (meta.code.toLowerCase() === normalized || meta.bcp47.toLowerCase() === normalized) {
        return meta.code;
      }
    }

    const baseLang = normalized.split("-")[0];
    for (const meta of REGISTERED_LOCALES) {
      const prefixes = meta.matchPrefixes ?? [];
      if (prefixes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}-`) || baseLang === prefix)) {
        return meta.code;
      }
    }
  }

  return FALLBACK_PRIMARY;
}

/** 将设置项中的 language 值（`"system"` 或具体语言代码）解析为有效语言代码。 */
export function resolveLocaleCode(preference?: string | null): string {
  const trimmed = preference?.trim();
  if (!trimmed || trimmed === "system") {
    return detectSystemLocale();
  }
  if (LOCALE_MAP.has(trimmed)) {
    return trimmed;
  }
  const lower = trimmed.toLowerCase();
  for (const meta of REGISTERED_LOCALES) {
    if (meta.code.toLowerCase() === lower) {
      return meta.code;
    }
  }
  return detectSystemLocale();
}

export function getLocaleMeta(code: string): LocaleMeta | undefined {
  return LOCALE_MAP.get(code)?._meta;
}

export function getActiveLocaleCode(): string {
  return resolveLocaleCode(useSettingsStore.getState().language);
}

export function getActiveLocaleBcp47(): string {
  const code = getActiveLocaleCode();
  return LOCALE_MAP.get(code)?._meta.bcp47 || code;
}

function getNestedValue(obj: Record<string, unknown> | undefined, path: string): unknown {
  if (!obj) return undefined;
  const segments = path.split(".");
  let current: unknown = obj;
  for (const seg of segments) {
    if (!current || typeof current !== "object" || !(seg in current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[seg];
  }
  return current;
}

function resolvePluralToken(
  template: string,
  params: TranslationParams
): string {
  // 支持轻量 ICU 复数表达式：{var, plural, one {...} other {...}}，内层 `#` 替换为对应数值
  let result = "";
  let i = 0;
  while (i < template.length) {
    if (template[i] !== "{") {
      result += template[i++];
      continue;
    }
    const commaIdx = template.indexOf(",", i + 1);
    if (commaIdx === -1) {
      result += template.slice(i);
      break;
    }
    const header = template.slice(i + 1, commaIdx).trim();
    const rest = template.slice(commaIdx + 1);
    const pluralMatch = /^\s*plural\s*,/.exec(rest);
    if (!pluralMatch) {
      result += template[i++];
      continue;
    }

    let depth = 1;
    let cursor = commaIdx + 1 + pluralMatch[0].length;
    const bodyStart = cursor;
    while (cursor < template.length && depth > 0) {
      if (template[cursor] === "{") depth += 1;
      else if (template[cursor] === "}") depth -= 1;
      cursor += 1;
    }
    if (depth !== 0) {
      result += template.slice(i);
      break;
    }

    const body = template.slice(bodyStart, cursor - 1);
    const rawNum = Number(params[header] ?? 0);
    const numStr = String(params[header] ?? 0);

    const forms: Record<string, string> = {};
    let bIdx = 0;
    while (bIdx < body.length) {
      while (bIdx < body.length && /\s/.test(body[bIdx])) bIdx += 1;
      const keyStart = bIdx;
      while (bIdx < body.length && !/[\s{]/.test(body[bIdx])) bIdx += 1;
      const formKey = body.slice(keyStart, bIdx);
      while (bIdx < body.length && /\s/.test(body[bIdx])) bIdx += 1;
      if (!formKey || body[bIdx] !== "{") break;
      bIdx += 1;
      let fDepth = 1;
      const valStart = bIdx;
      while (bIdx < body.length && fDepth > 0) {
        if (body[bIdx] === "{") fDepth += 1;
        else if (body[bIdx] === "}") fDepth -= 1;
        bIdx += 1;
      }
      forms[formKey] = body.slice(valStart, bIdx - 1);
    }

    const exactKey = `=${rawNum}`;
    const chosen =
      forms[exactKey] ??
      (rawNum === 1 && forms.one !== undefined ? forms.one : forms.other ?? forms.one ?? "");
    result += chosen.replace(/#/g, numStr);
    i = cursor;
  }
  return result;
}

function interpolate(template: string, params?: TranslationParams): string {
  if (!params) return template;
  const pluralized = template.includes(", plural,")
    ? resolvePluralToken(template, params)
    : template;
  return pluralized.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key) => {
    const val = params[key];
    return val === undefined || val === null ? match : String(val);
  });
}

/** 按当前激活语言（或指定语言）查找并插值翻译词条，缺失时依次回退 en -> zh-CN -> key。 */
export function translate(
  key: TranslationKey | (string & {}),
  params?: TranslationParams,
  localeOverride?: string
): string {
  const targetCode = localeOverride ? resolveLocaleCode(localeOverride) : getActiveLocaleCode();
  const candidates = [targetCode, FALLBACK_PRIMARY, FALLBACK_SECONDARY];

  for (const code of candidates) {
    const bundle = LOCALE_MAP.get(code);
    const val = getNestedValue(bundle, key);
    if (typeof val === "string") {
      return interpolate(val, params);
    }
  }
  return key;
}

/** 读取指定语言的空闲诗意主题列表（缺失时回退 en -> zh-CN）。 */
export function getLocaleIdleThemes(localeCode?: string): IdlePoeticTheme[] {
  const code = localeCode ? resolveLocaleCode(localeCode) : getActiveLocaleCode();
  for (const candidate of [code, FALLBACK_PRIMARY, FALLBACK_SECONDARY]) {
    const list = LOCALE_MAP.get(candidate)?.poetry?.idleThemes;
    if (Array.isArray(list) && list.length > 0) {
      return list;
    }
  }
  return [];
}

/** 读取指定语言的空闲诗歌库（缺失时回退 en -> zh-CN）。 */
export function getLocalePoetryQuotes(localeCode?: string): PoetryQuote[] {
  const code = localeCode ? resolveLocaleCode(localeCode) : getActiveLocaleCode();
  for (const candidate of [code, FALLBACK_PRIMARY, FALLBACK_SECONDARY]) {
    const list = LOCALE_MAP.get(candidate)?.poetry?.quotes;
    if (Array.isArray(list) && list.length > 0) {
      return list;
    }
  }
  return [];
}

/** 构造推送给 Rust 后端的托盘菜单与原生文件弹窗本地化词表。 */
export function getBackendLocaleTexts(localeCode?: string): BackendLocaleTexts {
  const code = localeCode ? resolveLocaleCode(localeCode) : getActiveLocaleCode();
  const pick = (key: TranslationKey) => translate(key, undefined, code);
  return {
    localeCode: code,
    tray: {
      showLyric: pick("tray.showLyric"),
      hideLyric: pick("tray.hideLyric"),
      lockLyric: pick("tray.lockLyric"),
      unlockLyric: pick("tray.unlockLyric"),
      previous: pick("tray.previous"),
      playPause: pick("tray.playPause"),
      next: pick("tray.next"),
      exit: pick("tray.exit"),
    },
    dialog: {
      pickFolderTitle: pick("dialog.pickFolderTitle"),
      pickLyricTitle: pick("dialog.pickLyricTitle"),
      pickCoverTitle: pick("dialog.pickCoverTitle"),
      filterLyric: pick("dialog.filterLyric"),
      filterImage: pick("dialog.filterImage"),
      filterAll: pick("dialog.filterAll"),
    },
    media: {
      unknownTrack: pick("common.unknownTrack"),
      unknownArtist: pick("common.unknownArtist"),
      unknownAlbum: pick("common.unknownAlbum"),
    },
  };
}

/**
 * 解析后端返回的结构化错误/状态码：`i18n:<errorKey>` 或 `i18n:<errorKey>|<k=v>&<k2=v2>`。
 * 若非结构化错误码则原样返回或回退到指定默认词条。
 */
export function translateBackendMessage(
  raw: unknown,
  fallbackKey?: TranslationKey,
  localeOverride?: string
): string {
  const str = typeof raw === "string" ? raw : raw instanceof Error ? raw.message : "";
  if (!str) {
    return fallbackKey ? translate(fallbackKey, undefined, localeOverride) : "";
  }

  if (str.startsWith("i18n:")) {
    const body = str.slice(5);
    const sepIdx = body.indexOf("|");
    const errorKey = (sepIdx >= 0 ? body.slice(0, sepIdx) : body).trim();
    const params: TranslationParams = {};

    if (sepIdx >= 0) {
      const rawParams = body.slice(sepIdx + 1);
      for (const pair of rawParams.split("&")) {
        const eqIdx = pair.indexOf("=");
        if (eqIdx <= 0) continue;
        const k = pair.slice(0, eqIdx).trim();
        let v = pair.slice(eqIdx + 1);
        try {
          v = decodeURIComponent(v);
        } catch {
          // 保留原值
        }
        if (k === "action") {
          const actionKey = `settings.ui.hotkeys.${v}`;
          const translatedAction = translate(actionKey, undefined, localeOverride);
          params[k] = translatedAction !== actionKey ? translatedAction : v;
        } else {
          params[k] = v;
        }
      }
    }

    const fullKey = errorKey.includes(".") ? errorKey : `errors.${errorKey}`;
    const translated = translate(fullKey, params, localeOverride);
    if (translated !== fullKey) {
      return translated;
    }
  }

  return str;
}

const BUILTIN_TRACK_META_SENTINELS = {
  title: new Set(["未知歌曲", "Unknown Track", "未知", "Unknown"]),
  artist: new Set(["未知艺术家", "Unknown Artist", "未知", "Unknown"]),
  album: new Set(["未知专辑", "Unknown Album", "未知", "Unknown"]),
} as const;

/** 判断曲目元数据字段是否为空或属于内置缺省占位哨兵词。 */
export function isTrackMetaUnknownSentinel(
  value: string | null | undefined,
  field: "title" | "artist" | "album"
): boolean {
  const trimmed = (value ?? "").trim();
  return !trimmed || BUILTIN_TRACK_META_SENTINELS[field].has(trimmed);
}

/** 将音频标签缺失时后端写入数据库的内置占位符映射为当前语言文本。 */
export function localizeTrackMetaField(
  value: string | null | undefined,
  field: "title" | "artist" | "album",
  localeOverride?: string
): string {
  if (isTrackMetaUnknownSentinel(value, field)) {
    const key: TranslationKey =
      field === "title"
        ? "common.unknownTrack"
        : field === "artist"
        ? "common.unknownArtist"
        : "common.unknownAlbum";
    return translate(key, undefined, localeOverride);
  }
  return value ?? "";
}

export const BUILTIN_QUEUE_CONTEXT = {
  all: "__builtin:all",
  favorites: "__builtin:favorites",
  queue: "__builtin:queue",
  recent: "__builtin:recent",
  external: "__builtin:external",
  customPlaylist: "__builtin:customPlaylist",
} as const;

const QUEUE_CONTEXT_KEY_TO_I18N: Record<string, TranslationKey> = {
  [BUILTIN_QUEUE_CONTEXT.all]: "library.categories.all",
  [BUILTIN_QUEUE_CONTEXT.favorites]: "library.categories.favorites",
  [BUILTIN_QUEUE_CONTEXT.queue]: "library.categories.queue",
  [BUILTIN_QUEUE_CONTEXT.recent]: "library.categories.recent",
  [BUILTIN_QUEUE_CONTEXT.external]: "library.categories.externalOpen",
  [BUILTIN_QUEUE_CONTEXT.customPlaylist]: "library.categories.customPlaylist",
  "全部歌曲": "library.categories.all",
  "All Tracks": "library.categories.all",
  "我的收藏": "library.categories.favorites",
  "Favorites": "library.categories.favorites",
  "播放列表": "library.categories.queue",
  "Playback Queue": "library.categories.queue",
  "最近播放": "library.categories.recent",
  "Recently Played": "library.categories.recent",
  "外部打开": "library.categories.externalOpen",
  "External": "library.categories.externalOpen",
  "自建歌单": "library.categories.customPlaylist",
  "Playlist": "library.categories.customPlaylist",
};

const LEGACY_QUEUE_CONTEXT_TO_BUILTIN: Record<string, string> = {
  "全部歌曲": BUILTIN_QUEUE_CONTEXT.all,
  "All Tracks": BUILTIN_QUEUE_CONTEXT.all,
  "我的收藏": BUILTIN_QUEUE_CONTEXT.favorites,
  "Favorites": BUILTIN_QUEUE_CONTEXT.favorites,
  "播放列表": BUILTIN_QUEUE_CONTEXT.queue,
  "Playback Queue": BUILTIN_QUEUE_CONTEXT.queue,
  "最近播放": BUILTIN_QUEUE_CONTEXT.recent,
  "Recently Played": BUILTIN_QUEUE_CONTEXT.recent,
  "外部打开": BUILTIN_QUEUE_CONTEXT.external,
  "External": BUILTIN_QUEUE_CONTEXT.external,
  "自建歌单": BUILTIN_QUEUE_CONTEXT.customPlaylist,
  "Playlist": BUILTIN_QUEUE_CONTEXT.customPlaylist,
};

/** 将内置播放队列上下文（含历史已落盘的中英文字面量）归一化为与语言无关的语义键；自建歌单名保持原样。 */
export function normalizeQueueContextKey(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return BUILTIN_QUEUE_CONTEXT.all;
  return LEGACY_QUEUE_CONTEXT_TO_BUILTIN[trimmed] ?? trimmed;
}

/** 将持久化的队列上下文键或历史字面量渲染为当前界面语言文本。 */
export function localizeQueueContextName(
  raw: string | null | undefined,
  localeOverride?: string
): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return translate("library.categories.all", undefined, localeOverride);
  }
  const key = QUEUE_CONTEXT_KEY_TO_I18N[trimmed];
  return key ? translate(key, undefined, localeOverride) : trimmed;
}

/** 同步文档根节点 lang 属性。 */
export function applyDocumentLocale(localeCode: string): void {
  if (typeof document === "undefined") return;
  const bcp47 = getLocaleMeta(localeCode)?.bcp47 || localeCode;
  if (document.documentElement.lang !== bcp47) {
    document.documentElement.lang = bcp47;
  }
  if (document.documentElement.dataset.locale !== localeCode) {
    document.documentElement.dataset.locale = localeCode;
  }
}

let lastSyncedBackendLocale: string | null = null;

/** 推送当前语言对应的托盘与原生弹窗词条至 Rust 后端。 */
export function syncBackendLocaleTexts(localeCode: string, force = false): void {
  if (!force && lastSyncedBackendLocale === localeCode) return;
  lastSyncedBackendLocale = localeCode;
  invoke("sync_locale_texts", { texts: getBackendLocaleTexts(localeCode) }).catch(() => {
    // 非 Tauri 环境或初始化前静默忽略
  });
}

/** 订阅当前语言配置，自动更新 `document.documentElement.lang` 并返回翻译函数与语言元信息。 */
export function useTranslation() {
  const languageMode = useSettingsStore((s) => s.language);
  const locale = useMemo(() => resolveLocaleCode(languageMode), [languageMode]);

  useLayoutEffect(() => {
    applyDocumentLocale(locale);
  }, [locale]);

  const t = useCallback(
    (key: TranslationKey | (string & {}), params?: TranslationParams) =>
      translate(key, params, locale),
    [locale]
  );

  const formatBackendMessage = useCallback(
    (raw: unknown, fallbackKey?: TranslationKey) =>
      translateBackendMessage(raw, fallbackKey, locale),
    [locale]
  );

  return {
    t,
    locale,
    languageMode,
    locales: REGISTERED_LOCALES,
    formatBackendMessage,
  };
}

/** 仅供主窗口调用：在语言就绪与切换时自动向 Rust 后端同步托盘菜单和原生弹窗文案。 */
export function useSyncBackendLocale(): string {
  const languageMode = useSettingsStore((s) => s.language);
  const isHydrated = useSettingsStore((s) => s.isHydrated);
  const locale = useMemo(() => resolveLocaleCode(languageMode), [languageMode]);

  useLayoutEffect(() => {
    applyDocumentLocale(locale);
  }, [locale]);

  useEffect(() => {
    if (!isHydrated) return;
    syncBackendLocaleTexts(locale, false);
  }, [locale, isHydrated]);

  return locale;
}
