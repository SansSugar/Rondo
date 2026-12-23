import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { usePlayerStore } from "../../stores/usePlayerStore";
import { useLibraryStore } from "../../stores/useLibraryStore";
import { useSettingsStore } from "../../stores/useSettingsStore";
import { useEqStore } from "../../stores/useEqStore";
import { AppConfig } from "../../types/settings";
import { Track } from "../../types/library";
import { AmbientPalette } from "../../utils/colorExtractor";
import { warmupLyricMetadataModel } from "../../utils/lyricUtils";
import {
  getMainWindowBootstrapPromise,
  PlaybackQueueIdsPayload,
} from "../../stores/startupBootstrap";
import {
  IDLE_THEME_INDEX_STORAGE_KEY,
  IDLE_THEME_STORAGE_KEY,
  IdlePoeticTheme,
} from "../../utils/poetryQuotes";
import { BUILTIN_QUEUE_CONTEXT } from "../../i18n";
import {
  isEditableTarget,
  isHotkeyRecordingActive,
  matchesHotkeyCombo,
} from "../../utils/hotkeyUtils";

export interface UseMainWindowLifecycleOptions {
  isPlaying: boolean;
  currentTrack: Track | null;
  palette: AmbientPalette;
  idleThemeIndex: number;
  idleTheme: IdlePoeticTheme;
  preloadPanels: () => void;
}

/**
 * 主窗口生命周期协调 Hook：
 * - 冷启动原子水合与降级兜底、二级空闲水合、三大弹出面板空闲预热
 * - 窗口最小化/隐藏可见性监听
 * - 跨窗口歌词/工具栏主题与播放状态广播及拉取响应
 * - 窗口内快捷键、全局热键、外部音频启动与 SMTC 媒体按键监听
 */
export function useMainWindowLifecycle({
  isPlaying,
  currentTrack,
  palette,
  idleThemeIndex,
  idleTheme,
  preloadPanels,
}: UseMainWindowLifecycleOptions) {
  const initStream = usePlayerStore((s) => s.initStream);
  const setWindowSuspended = usePlayerStore((s) => s.setWindowSuspended);
  const fetchTracks = useLibraryStore((s) => s.fetchTracks);
  const fetchPlaylists = useLibraryStore((s) => s.fetchPlaylists);
  const restoreSession = useLibraryStore((s) => s.restoreSession);

  const isFavoriteTrack = Boolean(currentTrack?.is_favorite);
  const hasCurrentTrack = Boolean(currentTrack);

  const playbackStateSnapshotRef = useRef({
    isPlaying,
    isFavorite: isFavoriteTrack,
    hasTrack: hasCurrentTrack,
    accentColor: palette.accentColor,
    accentDarkColor: palette.accentDarkColor,
    desktopLyricColor: palette.desktopLyricColor,
    desktopLyricGlowRgb: palette.desktopLyricGlowRgb,
    ambientHue: palette.primaryHue,
    saturationScale: palette.saturationScale,
  });
  playbackStateSnapshotRef.current = {
    isPlaying,
    isFavorite: isFavoriteTrack,
    hasTrack: hasCurrentTrack,
    accentColor: palette.accentColor,
    accentDarkColor: palette.accentDarkColor,
    desktopLyricColor: palette.desktopLyricColor,
    desktopLyricGlowRgb: palette.desktopLyricGlowRgb,
    ambientHue: palette.primaryHue,
    saturationScale: palette.saturationScale,
  };

  // 响应歌词与工具栏窗口的初始状态拉取请求
  useEffect(() => {
    try {
      localStorage.setItem(IDLE_THEME_INDEX_STORAGE_KEY, String(idleThemeIndex));
      localStorage.setItem(IDLE_THEME_STORAGE_KEY, JSON.stringify(idleTheme));
    } catch {
      // 忽略本地存储写入异常
    }
    emit("lyric://idle-theme", idleTheme).catch(() => {});

    let active = true;
    let unlistenIdleReq: (() => void) | undefined;
    let unlistenPlayReq: (() => void) | undefined;

    listen("lyric://request-idle-theme", () => {
      emit("lyric://idle-theme", idleTheme).catch(() => {});
    }).then((fn) => {
      if (active) unlistenIdleReq = fn;
      else fn();
    });

    listen("lyric://request-playback-state", () => {
      emit("lyric://playback-state", playbackStateSnapshotRef.current).catch(() => {});
    }).then((fn) => {
      if (active) unlistenPlayReq = fn;
      else fn();
    });

    return () => {
      active = false;
      unlistenIdleReq?.();
      unlistenPlayReq?.();
    };
  }, [idleThemeIndex, idleTheme]);

  // 广播播放态、收藏态与封面环境配色至歌词和工具栏窗口
  useEffect(() => {
    emit("lyric://playback-state", {
      isPlaying,
      isFavorite: isFavoriteTrack,
      hasTrack: hasCurrentTrack,
      accentColor: palette.accentColor,
      accentDarkColor: palette.accentDarkColor,
      desktopLyricColor: palette.desktopLyricColor,
      desktopLyricGlowRgb: palette.desktopLyricGlowRgb,
      ambientHue: palette.primaryHue,
      saturationScale: palette.saturationScale,
    }).catch(() => {});
  }, [
    isPlaying,
    isFavoriteTrack,
    hasCurrentTrack,
    palette.accentColor,
    palette.accentDarkColor,
    palette.desktopLyricColor,
    palette.desktopLyricGlowRgb,
    palette.primaryHue,
    palette.saturationScale,
  ]);

  // 窗口可见性与最小化休眠监听
  useEffect(() => {
    let active = true;
    let unlistenVis: (() => void) | undefined;

    listen<boolean>("window://visibility-active", (event) => {
      if (active) {
        setWindowSuspended(!event.payload);
      }
    }).then((fn) => {
      if (active) unlistenVis = fn;
      else fn();
    });

    const handleVisibilityChange = () => {
      setWindowSuspended(document.hidden);
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      active = false;
      unlistenVis?.();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [setWindowSuspended]);

  // 冷启动原子水合与后台二次水合
  useEffect(() => {
    let active = true;
    let deferredTimer: number | null = null;
    let deferredIdleId: number | null = null;
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };

    const scheduleSecondaryHydration = () => {
      const runSecondary = () => {
        if (!active) return;
        warmupLyricMetadataModel();
        void fetchPlaylists();
        void useLibraryStore.getState().fetchRecentTracks();
        void useSettingsStore.getState().refreshGlobalHotkeyStatus();
      };
      deferredTimer = window.setTimeout(() => {
        deferredTimer = null;
        if (!active) return;
        if (typeof w.requestIdleCallback === "function") {
          deferredIdleId = w.requestIdleCallback(runSecondary, { timeout: 600 });
        } else {
          runSecondary();
        }
      }, 180);
    };

    const bootstrap = async () => {
      const boot = await getMainWindowBootstrapPromise();
      if (!active) return;

      if (boot) {
        void initStream({ skipInitialSnapshot: true });

        const bootSwitchSeq = useLibraryStore.getState().switchSeq;
        const tracksPromise = fetchTracks();
        if (boot.launchTracks.length > 0) {
          await useLibraryStore
            .getState()
            .adoptExternalLaunchTracks(boot.launchTracks, boot.config.playback.playMode, {
              skipSnapshotSync: true,
            });
          await tracksPromise;
        } else {
          const queueIdsPromise = invoke<PlaybackQueueIdsPayload>("get_playback_queue_ids").catch(
            () => ({ queueTrackIds: [], unshuffledQueueTrackIds: [] })
          );
          const [queueIds] = await Promise.all([queueIdsPromise, tracksPromise]);
          if (!active) return;
          const libNow = useLibraryStore.getState();
          if (libNow.switchSeq === bootSwitchSeq && libNow.playbackQueue.length === 0) {
            await restoreSession(
              {
                ...boot.config.playback,
                queueTrackIds: queueIds.queueTrackIds,
                unshuffledQueueTrackIds: queueIds.unshuffledQueueTrackIds,
              },
              { skipSnapshotSync: true }
            );
          }
        }

        if (active) scheduleSecondaryHydration();
        return;
      }

      void initStream();

      const appConfigPromise = invoke<AppConfig>("get_app_config")
        .then((cfg) => {
          if (active && cfg) {
            useSettingsStore.getState().hydrateFromAppConfig(cfg);
            useEqStore.getState().hydrateFromConfig(cfg.eq);
            useLibraryStore.getState().hydrateSortConfig(cfg.librarySort);
          }
          return cfg;
        })
        .catch((err) => {
          console.warn("加载持久化配置失败:", err);
          return null as AppConfig | null;
        });

      const launchTracksPromise = invoke<Track[]>("take_pending_launch_tracks").catch(
        () => [] as Track[]
      );
      const tracksPromise = fetchTracks();

      const bootSwitchSeqFallback = useLibraryStore.getState().switchSeq;
      const [appConfig, launchTracks] = await Promise.all([
        appConfigPromise,
        launchTracksPromise,
        tracksPromise,
      ]);
      if (!active) return;

      if (launchTracks.length > 0) {
        await useLibraryStore
          .getState()
          .adoptExternalLaunchTracks(launchTracks, appConfig?.playback.playMode);
      } else if (appConfig) {
        const libNow = useLibraryStore.getState();
        if (libNow.switchSeq === bootSwitchSeqFallback && libNow.playbackQueue.length === 0) {
          await restoreSession(appConfig.playback);
        }
      }

      if (active) scheduleSecondaryHydration();
    };

    void bootstrap();
    return () => {
      active = false;
      if (deferredTimer !== null) window.clearTimeout(deferredTimer);
      if (deferredIdleId !== null && typeof w.cancelIdleCallback === "function") {
        w.cancelIdleCallback(deferredIdleId);
      }
    };
  }, [initStream, fetchTracks, fetchPlaylists, restoreSession]);

  // 首帧渲染后空闲预热三大弹出面板 chunk
  useEffect(() => {
    let idleId: number | null = null;
    let fallbackTimer: number | null = null;
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };

    const startTimer = window.setTimeout(() => {
      if (typeof w.requestIdleCallback === "function") {
        idleId = w.requestIdleCallback(preloadPanels, { timeout: 1500 });
      } else {
        fallbackTimer = window.setTimeout(preloadPanels, 60);
      }
    }, 800);

    return () => {
      window.clearTimeout(startTimer);
      if (idleId !== null && typeof w.cancelIdleCallback === "function") {
        w.cancelIdleCallback(idleId);
      }
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer);
      }
    };
  }, [preloadPanels]);

  // 窗口内快捷键分发器 + Windows 全局热键 / 外部音频 / SMTC 事件监听
  useEffect(() => {
    const adjustVolumeBy = (delta: number) => {
      const curVol = usePlayerStore.getState().volume;
      const nextVol = Math.max(0, Math.min(1, Number((curVol + delta).toFixed(2))));
      void usePlayerStore.getState().setVolume(nextVol);
    };

    const handleWindowKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || isHotkeyRecordingActive() || isEditableTarget(e.target)) {
        return;
      }

      const { hotkeys } = useSettingsStore.getState();
      if (matchesHotkeyCombo(e, hotkeys.playPause)) {
        e.preventDefault();
        if (!e.repeat) void usePlayerStore.getState().togglePlay();
      } else if (matchesHotkeyCombo(e, hotkeys.previous)) {
        e.preventDefault();
        if (!e.repeat) void useLibraryStore.getState().playPreviousTrack();
      } else if (matchesHotkeyCombo(e, hotkeys.next)) {
        e.preventDefault();
        if (!e.repeat) void useLibraryStore.getState().playNextTrack(false);
      } else if (matchesHotkeyCombo(e, hotkeys.volumeUp)) {
        e.preventDefault();
        adjustVolumeBy(0.05);
      } else if (matchesHotkeyCombo(e, hotkeys.volumeDown)) {
        e.preventDefault();
        adjustVolumeBy(-0.05);
      } else if (matchesHotkeyCombo(e, hotkeys.toggleMute)) {
        e.preventDefault();
        if (!e.repeat) void usePlayerStore.getState().toggleMute();
      } else if (matchesHotkeyCombo(e, hotkeys.abRepeat)) {
        e.preventDefault();
        if (!e.repeat) void usePlayerStore.getState().cycleAbRepeat();
      }
    };

    window.addEventListener("keydown", handleWindowKeyDown);

    let active = true;
    let unlistenGlobalHotkey: (() => void) | undefined;
    let unlistenExternalTracks: (() => void) | undefined;
    let unlistenSmtcAction: (() => void) | undefined;
    let unlistenSmtcSeek: (() => void) | undefined;

    listen<string>("player://hotkey-action", (event) => {
      if (!active) return;
      const action = event.payload;
      if (action === "playPause") void usePlayerStore.getState().togglePlay();
      else if (action === "previous") void useLibraryStore.getState().playPreviousTrack();
      else if (action === "next") void useLibraryStore.getState().playNextTrack(false);
      else if (action === "volumeUp") adjustVolumeBy(0.05);
      else if (action === "volumeDown") adjustVolumeBy(-0.05);
      else if (action === "toggleMute") void usePlayerStore.getState().toggleMute();
      else if (action === "abRepeat") void usePlayerStore.getState().cycleAbRepeat();
      else if (action === "toggleLyric") invoke("toggle_lyric_window").catch(() => {});
    }).then((fn) => {
      if (active) unlistenGlobalHotkey = fn;
      else fn();
    });

    listen<Track[]>("player://open-external-tracks", async (event) => {
      if (!active) return;
      const incoming = event.payload;
      if (!Array.isArray(incoming) || incoming.length === 0) return;
      await useLibraryStore.getState().fetchTracks();
      if (!active) return;
      const lib = useLibraryStore.getState();
      if (incoming.length > 1) {
        await lib.playTrack(incoming[0], incoming, BUILTIN_QUEUE_CONTEXT.external, "direct");
      } else if (lib.playbackQueue.length > 0) {
        lib.insertNextInQueue(incoming);
        await lib.playTrack(incoming[0], undefined, undefined, "direct");
      } else {
        await lib.playTrack(incoming[0], incoming, BUILTIN_QUEUE_CONTEXT.external, "direct");
      }
    }).then((fn) => {
      if (active) unlistenExternalTracks = fn;
      else fn();
    });

    listen<string>("player://smtc-action", (event) => {
      if (!active) return;
      const action = event.payload;
      const player = usePlayerStore.getState();
      if (action === "play") {
        if (!player.isPlaying) void player.togglePlay();
      } else if (action === "pause") {
        if (player.isPlaying) void player.togglePlay();
      } else if (action === "stop") {
        void player.stop();
      } else if (action === "next") {
        void useLibraryStore.getState().playNextTrack(false);
      } else if (action === "previous") {
        void useLibraryStore.getState().playPreviousTrack();
      }
    }).then((fn) => {
      if (active) unlistenSmtcAction = fn;
      else fn();
    });

    listen<number>("player://smtc-seek", (event) => {
      if (!active || typeof event.payload !== "number") return;
      void usePlayerStore.getState().seek(event.payload);
    }).then((fn) => {
      if (active) unlistenSmtcSeek = fn;
      else fn();
    });

    return () => {
      active = false;
      window.removeEventListener("keydown", handleWindowKeyDown);
      unlistenGlobalHotkey?.();
      unlistenExternalTracks?.();
      unlistenSmtcAction?.();
      unlistenSmtcSeek?.();
    };
  }, []);
}
