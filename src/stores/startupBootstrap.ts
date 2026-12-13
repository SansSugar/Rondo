import { invoke } from "@tauri-apps/api/core";
import type { PlayerSnapshot } from "../types/audio";
import type { LyricLine, Track } from "../types/library";
import type { LyricWindowState } from "../types/lyric";
import type { AppConfig, PlayMode } from "../types/settings";
import { usePlayerStore } from "./usePlayerStore";
import { useSettingsStore } from "./useSettingsStore";
import { useEqStore } from "./useEqStore";
import { useLibraryStore } from "./useLibraryStore";
import { setTrackMediaCache } from "./library/runtime";
import { setCachedTrackCover, toThumbCoverUrl } from "../utils/coverCache";
import {
  AmbientPalette,
  extractPaletteFromImage,
  getCachedPaletteSync,
} from "../utils/colorExtractor";
import { analyzeCoverCrop, getCachedCoverCrop } from "../utils/coverEdgeAnalyzer";
import { applyDocumentTheme, resolveThemeMode } from "../utils/theme";
import { warmupTurntableAssets } from "../utils/vinylTexture";
import {
  applyDocumentLocale,
  normalizeQueueContextKey,
  resolveLocaleCode,
} from "../i18n";

export interface StartupBootstrapPayload {
  config: AppConfig;
  snapshot: PlayerSnapshot;
  currentTrack: Track | null;
  coverUrl: string | null;
  lyrics: LyricLine[];
  waveform: number[] | null;
  launchTracks: Track[];
  lyricWindowState: LyricWindowState;
}

export interface PlaybackQueueIdsPayload {
  queueTrackIds: number[];
  unshuffledQueueTrackIds: number[];
}

// 波形 64 柱前端 LRU 缓存（容量 32 首），使冷启动首曲与近期切回曲目无需重复发 IPC 读取
const MAX_WAVEFORM_CACHE = 32;
const trackWaveformCache = new Map<number, number[]>();

export function normalizeWaveformPeaks(peaks: number[]): number[] {
  return peaks.map((v) => Math.min(Math.max(Number.isFinite(v) ? v : 0.35, 0.18), 1.0));
}

export function getCachedTrackWaveform(trackId: number): number[] | undefined {
  const hit = trackWaveformCache.get(trackId);
  if (!hit) return undefined;
  trackWaveformCache.delete(trackId);
  trackWaveformCache.set(trackId, hit);
  return hit;
}

export function setCachedTrackWaveform(trackId: number, peaks: number[]): void {
  if (!Array.isArray(peaks) || peaks.length === 0) return;
  const normalized = normalizeWaveformPeaks(peaks);
  if (trackWaveformCache.has(trackId)) {
    trackWaveformCache.delete(trackId);
  } else if (trackWaveformCache.size >= MAX_WAVEFORM_CACHE) {
    const oldest = trackWaveformCache.keys().next().value;
    if (oldest !== undefined) {
      trackWaveformCache.delete(oldest);
    }
  }
  trackWaveformCache.set(trackId, normalized);
}

// 持有首屏预解码 Image 实例直到下一次更新，防止未挂载前被 GC 清理已解码位图
const retainedPreloadImages: HTMLImageElement[] = [];

/** 并发预解码主舞台大封面（/stage）与拟真唱片机中心小封面（/thumb）。 */
export function preloadStageAndThumbCovers(stageCoverUrl: string | null): void {
  if (!stageCoverUrl || typeof Image === "undefined") return;
  const thumbUrl = toThumbCoverUrl(stageCoverUrl);
  const urls = thumbUrl && thumbUrl !== stageCoverUrl ? [stageCoverUrl, thumbUrl] : [stageCoverUrl];
  retainedPreloadImages.length = 0;

  for (const url of urls) {
    const img = new Image();
    img.decoding = "sync";
    img.src = url;
    if (typeof img.decode === "function") {
      void img.decode().catch(() => undefined);
    }
    retainedPreloadImages.push(img);
  }
}

/** 同步将调色板写入 documentElement CSS 变量，供首帧背景、控件岛与 Portal 零闪烁共享。 */
export function applyAmbientPaletteCssVars(palette: AmbientPalette, isDark: boolean): void {
  if (typeof document === "undefined") return;
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty("--ambient-hue", String(palette.primaryHue));
  rootStyle.setProperty("--ambient-sat", String(palette.saturationScale));
  rootStyle.setProperty("--ambient-accent", isDark ? palette.accentDarkColor : palette.accentColor);
  rootStyle.setProperty(
    "--ambient-accent-rgb",
    isDark ? palette.accentDarkRgb : palette.accentRgb
  );
  rootStyle.setProperty("--ambient-glow", isDark ? palette.accentDarkGlow : palette.accentGlow);
}

function hydrateStoresFromBootstrap(data: StartupBootstrapPayload): void {
  const settingsStore = useSettingsStore.getState();
  settingsStore.hydrateFromAppConfig(data.config);
  const resolvedTheme = resolveThemeMode(useSettingsStore.getState().themeMode);
  applyDocumentTheme(resolvedTheme);
  warmupTurntableAssets(resolvedTheme);
  applyDocumentLocale(resolveLocaleCode(data.config.settings?.language));

  if (data.lyricWindowState) {
    settingsStore.applyBackendLyricState({
      visible: data.lyricWindowState.visible,
      preferredMode: data.lyricWindowState.preferredMode,
      locked: data.lyricWindowState.locked,
      autoHideFullscreen: data.lyricWindowState.autoHideFullscreen,
      alwaysOnTop: data.lyricWindowState.alwaysOnTop,
      taskbarAutoHide: data.lyricWindowState.taskbarAutoHide,
    });
  }

  useEqStore.getState().hydrateFromConfig(data.config.eq);
  useLibraryStore.getState().hydrateSortConfig(data.config.librarySort);

  const snap = data.snapshot;
  usePlayerStore.getState().syncPlayerState({
    isPlaying: snap.is_playing,
    positionMs: snap.position_ms,
    durationMs: snap.duration_ms,
    volume: snap.volume,
    isMuted: snap.is_muted,
    currentFile: snap.current_file,
    abState: snap.ab_state,
  });

  const restoredMode: PlayMode = data.config.playback?.playMode || "repeat-all";
  const restoredContext = normalizeQueueContextKey(data.config.playback?.queueContextName);
  const nextLyrics = Array.isArray(data.lyrics) ? data.lyrics : [];

  useLibraryStore.setState({
    playMode: restoredMode,
    queueContextName: restoredContext,
    currentTrack: data.currentTrack,
    currentCoverUrl: data.coverUrl,
    currentLyrics: nextLyrics,
    isLyricsLoading: false,
    isCoverLoading: false,
  });

  if (data.currentTrack) {
    setTrackMediaCache(data.currentTrack.id, {
      cover: data.coverUrl,
      lyrics: nextLyrics,
    });
    setCachedTrackCover(data.currentTrack.id, toThumbCoverUrl(data.coverUrl));
    if (Array.isArray(data.waveform) && data.waveform.length > 0) {
      setCachedTrackWaveform(data.currentTrack.id, data.waveform);
    }
  }

  if (data.coverUrl) {
    preloadStageAndThumbCovers(data.coverUrl);

    const cachedPalette = getCachedPaletteSync(data.coverUrl);
    if (cachedPalette) {
      applyAmbientPaletteCssVars(cachedPalette, resolvedTheme === "dark");
    } else {
      void extractPaletteFromImage(data.coverUrl);
    }

    if (getCachedCoverCrop(data.coverUrl, 1.02) === null) {
      void analyzeCoverCrop(data.coverUrl, 1.02, "high");
    }
  }
}

let bootstrapPromise: Promise<StartupBootstrapPayload | null> | null = null;
let completedBootstrap: StartupBootstrapPayload | null = null;

/**
 * 尽早在主窗口模块入口发起单次原子冷启动引导 IPC，并在回调到达瞬间同步水合全部首屏 Store。
 * 单例化保护确保 React.StrictMode 下不会重复消费 `launchTracks`。
 */
export function startMainWindowBootstrap(
  prelaunched?: Promise<StartupBootstrapPayload>
): Promise<StartupBootstrapPayload | null> {
  if (bootstrapPromise) {
    return bootstrapPromise;
  }

  const rawReq = prelaunched ?? invoke<StartupBootstrapPayload>("get_startup_bootstrap");
  bootstrapPromise = rawReq
    .then((payload) => {
      completedBootstrap = payload;
      hydrateStoresFromBootstrap(payload);
      return payload;
    })
    .catch((err) => {
      console.warn("冷启动首屏原子引导失败，将回退常规恢复流程:", err);
      return null;
    });

  return bootstrapPromise;
}

/**
 * 等待冷启动首屏引导就绪（带极短超时兜底，正常内存命中 <5ms，完全隐匿于 MainWindow chunk 加载期内）。
 */
export function waitMainWindowBootstrapReady(timeoutMs = 120): Promise<void> {
  const req = startMainWindowBootstrap();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(finish, timeoutMs);
    void req.finally(finish);
  });
}

export function getCompletedStartupBootstrap(): StartupBootstrapPayload | null {
  return completedBootstrap;
}

export function getMainWindowBootstrapPromise(): Promise<StartupBootstrapPayload | null> {
  return startMainWindowBootstrap();
}
