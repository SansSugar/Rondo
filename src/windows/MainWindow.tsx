import React, { useEffect, useLayoutEffect, useState, useCallback, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { motion, AnimatePresence } from "framer-motion";
import { usePlayerStore } from "../stores/usePlayerStore";
import { realtimeBus } from "../stores/realtimeBus";
import { useLibraryStore } from "../stores/useLibraryStore";
import { useSettingsStore } from "../stores/useSettingsStore";
import { useEqStore } from "../stores/useEqStore";
import { AppConfig } from "../types/settings";
import { Track } from "../types/library";
import { ControlIsland } from "../components/dock/ControlIsland";
import { LibraryHeaderControls } from "../components/panels/LibraryHeaderControls";

const preloadLibraryPanel = () => import("../components/panels/LibraryPanel");
const preloadEqPanel = () => import("../components/panels/EqPanel");
const preloadSettingsPanel = () => import("../components/panels/SettingsPanel");

const LibraryPanel = React.lazy(() =>
  preloadLibraryPanel().then((m) => ({ default: m.LibraryPanel }))
);
const EqPanel = React.lazy(() =>
  preloadEqPanel().then((m) => ({ default: m.EqPanel }))
);
const SettingsPanel = React.lazy(() =>
  preloadSettingsPanel().then((m) => ({ default: m.SettingsPanel }))
);
import { UnifiedStageModal, ModalMorphEndpoint } from "../components/panels/UnifiedStageModal";
import {
  MORPH_CURVES,
  SMALL_MENU_DEFAULT_WIDTH,
  SMALL_MENU_HEIGHT,
  SMALL_MENU_RADIUS,
} from "../utils/morphMotion";
import { TurntableDeck } from "../components/stage/TurntableDeck";
import { SpectrumCanvas } from "../components/stage/SpectrumCanvas";
import { LyricsStage } from "../components/stage/LyricsStage";
import { ErrorBoundary } from "../components/common/ErrorBoundary";
import { ToastContainer } from "../components/common/ToastContainer";
import { ScrollFadeText } from "../components/common/ScrollFadeText";
import {
  getIdlePoeticThemeAt,
  getPoetryQuoteAt,
  getRandomIdleThemeIndex,
  getRandomPoetryIndex,
  IDLE_THEME_INDEX_STORAGE_KEY,
  IDLE_THEME_STORAGE_KEY,
} from "../utils/poetryQuotes";
import {
  BUILTIN_QUEUE_CONTEXT,
  localizeTrackMetaField,
  useSyncBackendLocale,
  useTranslation,
} from "../i18n";
import {
  extractPaletteFromImage,
  getCachedPaletteSync,
  AmbientPalette,
  DEFAULT_AMBIENT_PALETTE,
} from "../utils/colorExtractor";
import {
  applyAmbientPaletteCssVars,
  getMainWindowBootstrapPromise,
  PlaybackQueueIdsPayload,
} from "../stores/startupBootstrap";
import { useResolvedTheme } from "../utils/theme";
import {
  isEditableTarget,
  isHotkeyRecordingActive,
  matchesHotkeyCombo,
} from "../utils/hotkeyUtils";


type IslandPanelId = "library" | "eq" | "settings";

type IslandPopoverOrigin = {
  id: "volume" | "more";
  width: number;
  height: number;
  radius: number;
};

type IslandAction =
  | {
      type: "panel";
      panel: IslandPanelId;
      openedFromTooltip?: boolean;
      openedFromPopover?: IslandPopoverOrigin;
    }
  | { type: "popover"; popover: "volume" | "more" | "mode" };

const PANEL_META_MAP: Record<
  IslandPanelId,
  { titleKey: "panels.library" | "panels.eq" | "panels.settings"; icon: React.ReactNode; renderHeaderRightExtra?: () => React.ReactNode }
> = {
  library: {
    titleKey: "panels.library",
    icon: (
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="9.5" />
        <circle cx="12" cy="12" r="2.6" />
        <path d="M12 6a6 6 0 0 1 6 6" />
      </svg>
    ),
    renderHeaderRightExtra: () => <LibraryHeaderControls />,
  },
  eq: {
    titleKey: "panels.eq",
    icon: (
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
        <line x1="5" y1="20" x2="5" y2="14.5" /><line x1="5" y1="9.5" x2="5" y2="4" />
        <circle cx="5" cy="12" r="2" />
        <line x1="12" y1="20" x2="12" y2="10.5" /><line x1="12" y1="5.5" x2="12" y2="4" />
        <circle cx="12" cy="8" r="2" />
        <line x1="19" y1="20" x2="19" y2="17.5" /><line x1="19" y1="12.5" x2="19" y2="4" />
        <circle cx="19" cy="15" r="2" />
      </svg>
    ),
  },
  settings: {
    titleKey: "panels.settings",
    icon: (
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
        <circle cx="12" cy="12" r="3" />
      </svg>
    ),
  },
};

/** 应用主窗口：承载黑胶唱机舞台、滚动歌词、底部控制岛与中央模态面板。 */
export const MainWindow: React.FC = () => {
  // 仅订阅低频状态，避免 60fps 进度/频谱触发主窗口重渲染
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const seek = usePlayerStore((s) => s.seek);
  const initStream = usePlayerStore((s) => s.initStream);
  const isWindowSuspended = usePlayerStore((s) => s.isWindowSuspended);
  const setWindowSuspended = usePlayerStore((s) => s.setWindowSuspended);

  const currentTrack = useLibraryStore((s) => s.currentTrack);
  const currentCoverUrl = useLibraryStore((s) => s.currentCoverUrl);
  const currentLyrics = useLibraryStore((s) => s.currentLyrics);
  const isLyricsLoading = useLibraryStore((s) => s.isLyricsLoading);
  const isCoverLoading = useLibraryStore((s) => s.isCoverLoading);
  const switchSeq = useLibraryStore((s) => s.switchSeq);
  const fetchTracks = useLibraryStore((s) => s.fetchTracks);
  const fetchPlaylists = useLibraryStore((s) => s.fetchPlaylists);
  const restoreSession = useLibraryStore((s) => s.restoreSession);
  const gaussianBokehBackground = useSettingsStore((s) => s.gaussianBokehBackground);
  const resolvedTheme = useResolvedTheme();
  const isDark = resolvedTheme === "dark";
  const { t, locale } = useTranslation();
  useSyncBackendLocale();

  const [activePanel, setActivePanel] = useState<IslandPanelId | null>(null);
  const [settingsLaunchIntent, setSettingsLaunchIntent] = useState<{
    tab: "lyrics";
    expandOnlineSearch: boolean;
    seq: number;
  } | null>(null);
  const settingsIntentSeqRef = useRef(0);
  const [panelOpenedFromTooltip, setPanelOpenedFromTooltip] = useState(false);
  const [panelOpenedFromPopover, setPanelOpenedFromPopover] = useState<IslandPopoverOrigin | null>(null);
  const [isPanelExiting, setIsPanelExiting] = useState(false);
  const pendingActionRef = useRef<IslandAction | null>(null);
  const closingPanelRef = useRef<IslandPanelId | null>(null);
  const closingExitEndpointRef = useRef<ModalMorphEndpoint | null>(null);
  const interruptedFromPopoverRef = useRef<IslandPopoverOrigin | null>(null);

  const [idlePoetryIndex] = useState<number>(() => getRandomPoetryIndex());
  const [idleThemeIndex] = useState<number>(() => getRandomIdleThemeIndex());
  const idlePoetry = getPoetryQuoteAt(idlePoetryIndex, locale);
  const idleTheme = getIdlePoeticThemeAt(idleThemeIndex, locale);

  const [palette, setPalette] = useState<AmbientPalette>(
    () => getCachedPaletteSync(useLibraryStore.getState().currentCoverUrl) ?? DEFAULT_AMBIENT_PALETTE
  );

  const playbackStateSnapshotRef = useRef({
    isPlaying,
    isFavorite: Boolean(currentTrack?.is_favorite),
    hasTrack: Boolean(currentTrack),
    accentColor: palette.accentColor,
    accentDarkColor: palette.accentDarkColor,
    desktopLyricColor: palette.desktopLyricColor,
    desktopLyricGlowRgb: palette.desktopLyricGlowRgb,
    ambientHue: palette.primaryHue,
    saturationScale: palette.saturationScale,
  });
  playbackStateSnapshotRef.current = {
    isPlaying,
    isFavorite: Boolean(currentTrack?.is_favorite),
    hasTrack: Boolean(currentTrack),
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

  const isFavoriteTrack = Boolean(currentTrack?.is_favorite);
  const hasCurrentTrack = Boolean(currentTrack);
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

  useEffect(() => {
    const syncHit = getCachedPaletteSync(currentCoverUrl);
    if (syncHit) {
      setPalette((prev) => (prev === syncHit ? prev : syncHit));
      return;
    }

    let isCancelled = false;
    extractPaletteFromImage(currentCoverUrl).then((res) => {
      if (!isCancelled) {
        setPalette(res);
      }
    });
    return () => {
      isCancelled = true;
    };
  }, [currentCoverUrl]);

  const effectiveAccentColor = isDark ? palette.accentDarkColor : palette.accentColor;
  const effectiveAccentRgb = isDark ? palette.accentDarkRgb : palette.accentRgb;
  const effectiveAccentGlow = isDark ? palette.accentDarkGlow : palette.accentGlow;
  const effectiveBlob1 = isDark ? palette.darkBlob1Color : palette.blob1Color;
  const effectiveBlob2 = isDark ? palette.darkBlob2Color : palette.blob2Color;
  const effectiveBlob3 = isDark ? palette.darkBlob3Color : palette.blob3Color;

  // 同步主题色 CSS 变量至 documentElement，供挂载在 document.body 的 Portal 首帧零闪烁继承
  useLayoutEffect(() => {
    applyAmbientPaletteCssVars(palette, isDark);
  }, [palette, isDark]);

  // 60fps 低频能量仅直写至背景与舞台节点，避免触发根节点与二级面板样式重算
  const bokehRef = useRef<HTMLDivElement>(null);
  const stageRowRef = useRef<HTMLElement>(null);
  const lastEnergyStrRef = useRef<string>("0.000");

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

  useEffect(() => {
    const unsubscribe = realtimeBus.subscribe((state) => {
      // 二级面板打开或窗口最小化/托盘隐藏时暂停写入，减少主舞台离屏重绘开销
      if (activePanel || isWindowSuspended) return;

      const spectrum = state.spectrum;
      const specLen = state.spectrumLength;
      const playing = state.isPlaying;
      let energy = 0;
      if (specLen > 0 && playing) {
        const sampleCount = Math.min(20, specLen);
        let sum = 0;
        for (let i = 0; i < sampleCount; i++) {
          sum += spectrum[i] || 0;
        }
        energy = Math.min(sum / sampleCount, 1);
      }
      const energyStr = energy.toFixed(3);
      if (energyStr === lastEnergyStrRef.current) return;
      lastEnergyStrRef.current = energyStr;

      if (bokehRef.current) {
        bokehRef.current.style.setProperty("--bass-energy", energyStr);
      }
      if (stageRowRef.current) {
        stageRowRef.current.style.setProperty("--bass-energy", energyStr);
      }
    });
    return unsubscribe;
  }, [activePanel, isWindowSuspended]);

  const handleClosePanel = useCallback(
    (collapseTarget: "dock" | "cover" = "dock") => {
      if (activePanel) {
        setSettingsLaunchIntent(null);
        closingExitEndpointRef.current =
          collapseTarget === "cover"
            ? { type: "cover" }
            : { type: "tooltip", id: activePanel };
        closingPanelRef.current = activePanel;
        setIsPanelExiting(true);
        setActivePanel(null);
      }
    },
    [activePanel]
  );

  const shouldRestoreHoverOnDockExit = useCallback(() => {
    return pendingActionRef.current === null;
  }, []);

  const getPanelExitEndpoint = useCallback((): ModalMorphEndpoint => {
    if (closingExitEndpointRef.current) {
      return closingExitEndpointRef.current;
    }
    return { type: "tooltip", id: closingPanelRef.current ?? "library" };
  }, []);

  const handleRestoreTooltipInstant = useCallback(
    (id: "eq" | "library" | "settings", text: string) => {
      window.dispatchEvent(
        new CustomEvent("dock:restore-tooltip-instant", {
          detail: { id, text },
        })
      );
    },
    []
  );

  const handleHandoffToPopoverInstant = useCallback((id: "volume" | "more") => {
    const pending = pendingActionRef.current;
    if (pending && pending.type === "panel") {
      interruptedFromPopoverRef.current = {
        id,
        width: SMALL_MENU_DEFAULT_WIDTH[id],
        height: SMALL_MENU_HEIGHT,
        radius: SMALL_MENU_RADIUS,
      };
      return;
    }
    window.dispatchEvent(
      new CustomEvent("dock:handoff-open-popover", {
        detail: { popover: id },
      })
    );
  }, []);

  const handlePanelExitComplete = useCallback(() => {
    if (closingPanelRef.current) {
      closingPanelRef.current = null;
    }
    closingExitEndpointRef.current = null;
    setIsPanelExiting(false);

    const next = pendingActionRef.current;
    const interruptedPop = interruptedFromPopoverRef.current;
    interruptedFromPopoverRef.current = null;
    if (next) {
      pendingActionRef.current = null;
      if (next.type === "panel") {
        const nextPopover = interruptedPop ?? next.openedFromPopover ?? null;
        setPanelOpenedFromPopover(nextPopover);
        setPanelOpenedFromTooltip(nextPopover ? false : Boolean(next.openedFromTooltip));
        setActivePanel(next.panel);
      } else if (next.type === "popover") {
        window.dispatchEvent(
          new CustomEvent("dock:open-popover", {
            detail: { popover: next.popover },
          })
        );
      }
      return;
    }

    window.dispatchEvent(new CustomEvent("dock:panel-exit-complete"));
  }, []);

  const handleRequestIslandAction = useCallback(
    (action: IslandAction): boolean => {
      // 播放模式切换作为轻量即时操作，不打断或关闭任何已打开的大型二级面板
      if (action.type === "popover" && action.popover === "mode") {
        return false;
      }

      if (!activePanel && !closingPanelRef.current) {
        if (action.type === "panel") {
          closingExitEndpointRef.current = null;
          const nextPopover = action.openedFromPopover ?? null;
          setPanelOpenedFromPopover(nextPopover);
          setPanelOpenedFromTooltip(nextPopover ? false : Boolean(action.openedFromTooltip));
          setActivePanel(action.panel);
          return true;
        }
        return false;
      }

      if (activePanel) {
        if (action.type === "panel") {
          if (action.panel === activePanel) {
            if (activePanel === "settings") {
              setSettingsLaunchIntent(null);
            }
            closingExitEndpointRef.current = { type: "tooltip", id: activePanel };
            closingPanelRef.current = activePanel;
            pendingActionRef.current = null;
            setIsPanelExiting(true);
            setActivePanel(null);
            return true;
          }

          // 大面板互切时不经由 null，保持外壳常驻并仅切换内部内容
          if (activePanel === "settings" && action.panel !== "settings") {
            setSettingsLaunchIntent(null);
          }
          closingExitEndpointRef.current = null;
          pendingActionRef.current = null;
          setPanelOpenedFromPopover(null);
          setPanelOpenedFromTooltip(false);
          setActivePanel(action.panel);
          return true;
        }

        if (action.popover === "volume" || action.popover === "more") {
          // 大面板收缩至对应二级弹出菜单位置并直接交接
          if (activePanel === "settings") {
            setSettingsLaunchIntent(null);
          }
          closingExitEndpointRef.current = {
            type: "popover",
            id: action.popover,
            width: SMALL_MENU_DEFAULT_WIDTH[action.popover],
            height: SMALL_MENU_HEIGHT,
            radius: SMALL_MENU_RADIUS,
          };
          closingPanelRef.current = activePanel;
          pendingActionRef.current = null;
          setIsPanelExiting(true);
          setActivePanel(null);
          return true;
        }

        if (activePanel === "settings") {
          setSettingsLaunchIntent(null);
        }
        closingExitEndpointRef.current = { type: "tooltip", id: activePanel };
        closingPanelRef.current = activePanel;
        pendingActionRef.current = action;
        setIsPanelExiting(true);
        setActivePanel(null);
        return true;
      }

      pendingActionRef.current = action;
      return true;
    },
    [activePanel]
  );

  const handleToggleDirectly = useCallback(
    (panel: "library" | "eq" | "settings") => {
      if (panel !== "settings") {
        setSettingsLaunchIntent(null);
      }
      handleRequestIslandAction({ type: "panel", panel });
    },
    [handleRequestIslandAction]
  );

  const handleOpenSettingsFromLyrics = useCallback(() => {
    settingsIntentSeqRef.current += 1;
    setSettingsLaunchIntent({
      tab: "lyrics",
      expandOnlineSearch: true,
      seq: settingsIntentSeqRef.current,
    });
    handleRequestIslandAction({ type: "panel", panel: "settings" });
  }, [handleRequestIslandAction]);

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
        // 首屏核心数据已由原子引导完成水合，立即接入 60fps 实时通道并后台异步补全曲库与播放队列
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
          // 若异步拉取曲库期间已发生用户主动切歌或外部文件抢占，则跳过旧会话覆盖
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

        if (active) {
          scheduleSecondaryHydration();
        }
        return;
      }

      // 降级兜底路径（仅在原子冷启动引导失败时启用）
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

      if (active) {
        scheduleSecondaryHydration();
      }
    };

    void bootstrap();
    return () => {
      active = false;
      if (deferredTimer !== null) {
        window.clearTimeout(deferredTimer);
      }
      if (deferredIdleId !== null && typeof w.cancelIdleCallback === "function") {
        w.cancelIdleCallback(deferredIdleId);
      }
    };
  }, [initStream, fetchTracks, fetchPlaylists, restoreSession]);

  // 首帧渲染后空闲预热三大弹出面板 chunk，兼顾冷启动速度与首次点开即开
  useEffect(() => {
    let idleId: number | null = null;
    let fallbackTimer: number | null = null;
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };

    const startTimer = window.setTimeout(() => {
      const warm = () => {
        void preloadLibraryPanel();
        void preloadEqPanel();
        void preloadSettingsPanel();
      };
      if (typeof w.requestIdleCallback === "function") {
        idleId = w.requestIdleCallback(warm, { timeout: 1500 });
      } else {
        fallbackTimer = window.setTimeout(warm, 60);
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
  }, []);

  // 窗口内快捷键分发器 + Windows 全局热键后台事件监听
  useEffect(() => {
    const adjustVolumeBy = (delta: number) => {
      const curVol = usePlayerStore.getState().volume;
      const nextVol = Math.max(0, Math.min(1, Number((curVol + delta).toFixed(2))));
      usePlayerStore.getState().setVolume(nextVol);
    };

    const handleWindowKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || isHotkeyRecordingActive() || isEditableTarget(e.target)) {
        return;
      }

      const { hotkeys } = useSettingsStore.getState();
      if (matchesHotkeyCombo(e, hotkeys.playPause)) {
        e.preventDefault();
        if (!e.repeat) usePlayerStore.getState().togglePlay();
      } else if (matchesHotkeyCombo(e, hotkeys.previous)) {
        e.preventDefault();
        if (!e.repeat) useLibraryStore.getState().playPreviousTrack();
      } else if (matchesHotkeyCombo(e, hotkeys.next)) {
        e.preventDefault();
        if (!e.repeat) useLibraryStore.getState().playNextTrack(false);
      } else if (matchesHotkeyCombo(e, hotkeys.volumeUp)) {
        e.preventDefault();
        adjustVolumeBy(0.05);
      } else if (matchesHotkeyCombo(e, hotkeys.volumeDown)) {
        e.preventDefault();
        adjustVolumeBy(-0.05);
      } else if (matchesHotkeyCombo(e, hotkeys.toggleMute)) {
        e.preventDefault();
        if (!e.repeat) usePlayerStore.getState().toggleMute();
      } else if (matchesHotkeyCombo(e, hotkeys.abRepeat)) {
        e.preventDefault();
        if (!e.repeat) usePlayerStore.getState().cycleAbRepeat();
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
      if (action === "playPause") {
        usePlayerStore.getState().togglePlay();
      } else if (action === "previous") {
        useLibraryStore.getState().playPreviousTrack();
      } else if (action === "next") {
        useLibraryStore.getState().playNextTrack(false);
      } else if (action === "volumeUp") {
        adjustVolumeBy(0.05);
      } else if (action === "volumeDown") {
        adjustVolumeBy(-0.05);
      } else if (action === "toggleMute") {
        usePlayerStore.getState().toggleMute();
      } else if (action === "abRepeat") {
        usePlayerStore.getState().cycleAbRepeat();
      } else if (action === "toggleLyric") {
        invoke("toggle_lyric_window").catch(() => {});
      }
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
        if (!player.isPlaying) {
          player.togglePlay();
        }
      } else if (action === "pause") {
        if (player.isPlaying) {
          player.togglePlay();
        }
      } else if (action === "stop") {
        player.stop();
      } else if (action === "next") {
        useLibraryStore.getState().playNextTrack(false);
      } else if (action === "previous") {
        useLibraryStore.getState().playPreviousTrack();
      }
    }).then((fn) => {
      if (active) unlistenSmtcAction = fn;
      else fn();
    });

    listen<number>("player://smtc-seek", (event) => {
      if (!active || typeof event.payload !== "number") return;
      usePlayerStore.getState().seek(event.payload);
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

  const handleAdjustLyricOffset = async (deltaMs: number) => {
    if (currentTrack) {
      try {
        await invoke("adjust_track_lyric_offset", {
          trackId: currentTrack.id,
          deltaMs,
        });
      } catch (err) {
        console.warn("调整歌词写入错误:", err);
      }
    }
  };

  const [isMaximized, setIsMaximized] = useState(false);

  useEffect(() => {
    let active = true;
    let resizeTimer: number | null = null;
    let unlistenResize: (() => void) | undefined;
    let usingDomResize = false;

    const checkMaximized = async () => {
      try {
        const win = WebviewWindow.getCurrent();
        const max = await win.isMaximized();
        if (active) {
          setIsMaximized(max);
        }
      } catch {
        // 忽略窗口状态查询异常
      }
    };

    const scheduleCheck = () => {
      if (resizeTimer !== null) {
        window.clearTimeout(resizeTimer);
      }
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        void checkMaximized();
      }, 100);
    };

    void checkMaximized();

    try {
      WebviewWindow.getCurrent()
        .onResized(() => {
          scheduleCheck();
        })
        .then((fn) => {
          if (active) {
            unlistenResize = fn;
          } else {
            fn();
          }
        })
        .catch(() => {
          if (active && !usingDomResize) {
            usingDomResize = true;
            window.addEventListener("resize", scheduleCheck);
          }
        });
    } catch {
      usingDomResize = true;
      window.addEventListener("resize", scheduleCheck);
    }

    return () => {
      active = false;
      if (resizeTimer !== null) {
        window.clearTimeout(resizeTimer);
      }
      unlistenResize?.();
      if (usingDomResize) {
        window.removeEventListener("resize", scheduleCheck);
      }
    };
  }, []);

  const handleMinimize = () => invoke("app_minimize");
  const handleToggleMaximize = async () => {
    await invoke("app_toggle_maximize");
    try {
      const max = await WebviewWindow.getCurrent().isMaximized();
      setIsMaximized(max);
    } catch {
      // 忽略窗口状态查询异常
    }
  };
  const handleClose = () => invoke("app_close");

  const handleHeaderMouseDown = (e: React.MouseEvent) => {
    if (e.button === 0 && !(e.target as HTMLElement).closest("button")) {
      invoke("app_start_dragging");
    }
  };

  return (
    <div
      id="main-window-root"
      data-window-suspended={isWindowSuspended ? "true" : undefined}
      style={
        {
          "--ambient-hue": palette.primaryHue,
          "--ambient-sat": palette.saturationScale,
          "--ambient-accent": effectiveAccentColor,
          "--ambient-accent-rgb": effectiveAccentRgb,
          "--ambient-glow": effectiveAccentGlow,
          "--ambient-blob1": effectiveBlob1,
          "--ambient-blob2": effectiveBlob2,
          "--ambient-blob3": effectiveBlob3,
        } as React.CSSProperties
      }
      className={`relative w-screen h-screen flex flex-col bg-[#F5F6F8] dark:bg-[#0D1117] text-[#0F172A] dark:text-slate-100 select-none overflow-hidden font-sans ${
        isMaximized
          ? "rounded-none border-none shadow-none"
          : "rounded-[12px] border-[1.5px] border-slate-900/[0.18] dark:border-white/[0.14] shadow-[inset_0_1px_0_rgba(255,255,255,0.85),inset_0_-1px_0_rgba(0,0,0,0.04)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.10),inset_0_-1px_0_rgba(0,0,0,0.45)]"
      }`}
    >
      {gaussianBokehBackground && (
        <motion.div
          ref={bokehRef}
          key={`bokeh-pulse-${switchSeq}`}
          initial={false}
          animate={switchSeq > 0 ? { scale: [1, 1.05, 1] } : undefined}
          transition={{ duration: 0.9, ease: [0.25, 1, 0.5, 1] }}
          className="window-dynamic-bokeh-bg"
        >
          <div className="bokeh-light-blob-1" />
          <div className="bokeh-light-blob-2" />
          <div className="bokeh-light-blob-3" />
        </motion.div>
      )}

      <header
        onMouseDown={handleHeaderMouseDown}
        className="relative z-30 h-9 px-4 flex items-center justify-between cursor-default"
      >
        <div className="flex items-center gap-2 pointer-events-none">
          <img
            src="/rondo-icon.png"
            alt=""
            draggable={false}
            className="w-4 h-4 rounded-[4px] object-contain select-none"
          />
          <span className="text-xs font-semibold tracking-[0.04em] text-slate-700 dark:text-slate-300">
            Rondo
          </span>
        </div>

        {/* 窗口控制按钮：使用纯 CSS 过渡，避免 JS 动画引发渲染竞态闪烁 */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleMinimize}
            aria-label={t("window.minimize")}
            className="w-7 h-[26px] rounded-lg flex items-center justify-center text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-900/[0.06] dark:hover:bg-white/[0.08] active:scale-[0.93] transition-colors duration-100 ease-out select-none outline-none"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="pointer-events-none">
              <path d="M5 12h14" />
            </svg>
          </button>
          <button
            type="button"
            onClick={handleToggleMaximize}
            aria-label={isMaximized ? t("window.restore") : t("window.maximize")}
            className="w-7 h-[26px] rounded-lg flex items-center justify-center text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-900/[0.06] dark:hover:bg-white/[0.08] active:scale-[0.93] transition-colors duration-100 ease-out select-none outline-none"
          >
            {isMaximized ? (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="pointer-events-none">
                <rect width="11" height="11" x="4" y="9" rx="2" />
                <path d="M9 4h9a2 2 0 0 1 2 2v9" />
              </svg>
            ) : (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="pointer-events-none">
                <rect width="16" height="16" x="4" y="4" rx="2" />
              </svg>
            )}
          </button>
          <button
            type="button"
            onClick={handleClose}
            aria-label={t("window.closeToTray")}
            className="w-7 h-[26px] rounded-lg flex items-center justify-center text-slate-500 dark:text-slate-400 hover:text-white hover:bg-[#EF4444] active:scale-[0.93] transition-colors duration-100 ease-out select-none outline-none"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="pointer-events-none">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
      </header>

      {/* 二级面板开启时仅做缩放与透明度退让，背景模糊由面板自身 backdrop-blur 承担 */}
      <motion.main
        ref={stageRowRef}
        className="window-stage-row"
        initial={false}
        animate={
          activePanel
            ? { scale: 0.93, y: -6, rotateX: 3.5, opacity: 0.18 }
            : { scale: 1, y: 0, rotateX: 0, opacity: 1 }
        }
        transition={
          activePanel
            ? {
                duration: MORPH_CURVES.modalOpenDuration,
                ease: [...MORPH_CURVES.modalOpenPosX],
              }
            : {
                duration: MORPH_CURVES.modalCloseDuration,
                ease: [...MORPH_CURVES.modalCloseSize],
              }
        }
      >
        <div className="stage-cover-deck">
          <TurntableDeck
            track={currentTrack}
            coverUrl={currentCoverUrl}
            isPlaying={isPlaying}
            suspended={isWindowSuspended}
            durationMs={currentTrack?.duration_ms ?? 0}
            accentColor={effectiveAccentColor}
            accentGlow={effectiveAccentGlow}
            isCoverLoading={isCoverLoading}
          />

          {/* 锁定 84px 固定高度，防止曲目切换或空载态导致布局跳动 */}
          <div className="stage-track-info h-[84px] min-h-[84px] max-h-[84px] flex flex-col items-center justify-start overflow-hidden">
            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                key={currentTrack ? `track-info-${currentTrack.id}` : `idle-${idleTheme.title}`}
                initial={{ opacity: 0, y: 6 }}
                animate={{
                  opacity: 1,
                  y: 0,
                  transition: { duration: 0.14, ease: "easeOut" },
                }}
                exit={{
                  opacity: 0,
                  y: -6,
                  transition: { duration: 0.1, ease: "easeIn" },
                }}
                className="flex flex-col items-center text-center w-full"
              >
                <div className="stage-track-title-row h-[26px] flex items-center justify-center">
                  <ScrollFadeText
                    text={
                      currentTrack
                        ? localizeTrackMetaField(currentTrack.title, "title", locale)
                        : idleTheme.title
                    }
                    className="stage-track-title"
                    maskWidth={24}
                  >
                    {currentTrack
                      ? localizeTrackMetaField(currentTrack.title, "title", locale)
                      : idleTheme.title}
                  </ScrollFadeText>
                </div>

                <div className="h-[22px] mt-[3px] flex items-center justify-center max-w-full">
                  {currentTrack ? (
                    <ScrollFadeText
                      text={`${localizeTrackMetaField(currentTrack.artist, "artist", locale)} · ${localizeTrackMetaField(currentTrack.album, "album", locale)}`}
                      className="stage-track-artist"
                      maskWidth={20}
                    >
                      {`${localizeTrackMetaField(currentTrack.artist, "artist", locale)} · ${localizeTrackMetaField(currentTrack.album, "album", locale)}`}
                    </ScrollFadeText>
                  ) : (
                    <span className="text-[12.5px] font-serif italic text-slate-500/80 dark:text-slate-400/85 tracking-wide select-none truncate max-w-full">
                      {idleTheme.subtitle}
                    </span>
                  )}
                </div>

                <div className="h-[25px] mt-2 flex items-center justify-center">
                  <span className="stage-track-hi-res-pill">
                    {currentTrack
                      ? (currentTrack.cue_sheet_path ? "CUE" : currentTrack.format.toUpperCase())
                      : idleTheme.badge}
                  </span>
                </div>
              </motion.div>
            </AnimatePresence>
          </div>

          <div className="mt-2 w-full flex items-center justify-center">
            <SpectrumCanvas
              accentColor={effectiveAccentColor}
              isPlaying={isPlaying}
              suspended={isWindowSuspended}
              isDark={isDark}
            />
          </div>
        </div>

        <div className="stage-lyrics-column">
          <ErrorBoundary title={t("lyrics.stageErrorTitle")}>
            <LyricsStage
              currentTrack={currentTrack}
              lyrics={currentLyrics}
              durationMs={currentTrack?.duration_ms ?? 0}
              isPlaying={isPlaying}
              suspended={isWindowSuspended}
              accentColor={effectiveAccentColor}
              isDark={isDark}
              idlePoetry={idlePoetry}
              onSeek={seek}
              onOpenSettingsLyrics={handleOpenSettingsFromLyrics}
              isLyricsLoading={isLyricsLoading}
            />
          </ErrorBoundary>
        </div>
      </motion.main>

      <footer className="window-bottom-deck pointer-events-none">
        <ControlIsland
          activePanel={activePanel}
          isPanelExiting={isPanelExiting}
          onRequestAction={handleRequestIslandAction}
          onToggleLibrary={() => handleToggleDirectly("library")}
          onToggleEq={() => handleToggleDirectly("eq")}
          onToggleSettings={() => handleToggleDirectly("settings")}
          onAdjustLyricOffset={handleAdjustLyricOffset}
        />
      </footer>

      {/* 单实例常驻外壳：固定 key 使大面板互切时不卸载外壳 */}
      <AnimatePresence mode="wait" onExitComplete={handlePanelExitComplete}>
        {activePanel && (
          <UnifiedStageModal
            key="unified-stage-modal"
            id={activePanel}
            title={t(PANEL_META_MAP[activePanel].titleKey)}
            icon={PANEL_META_MAP[activePanel].icon}
            headerRightExtra={PANEL_META_MAP[activePanel].renderHeaderRightExtra?.()}
            onClose={handleClosePanel}
            maxWidthClass="max-w-3xl"
            maxHeightPx={508}
            openedFromTooltip={panelOpenedFromTooltip}
            openedFromPopover={panelOpenedFromPopover}
            getExitEndpoint={getPanelExitEndpoint}
            shouldRestoreHoverOnDockExit={shouldRestoreHoverOnDockExit}
            onRestoreTooltipInstant={handleRestoreTooltipInstant}
            onHandoffToPopoverInstant={handleHandoffToPopoverInstant}
          >
            <React.Suspense fallback={null}>
              {activePanel === "library" && (
                <LibraryPanel headless onClose={handleClosePanel} />
              )}
              {activePanel === "eq" && (
                <EqPanel headless suspended={isWindowSuspended} onClose={handleClosePanel} />
              )}
              {activePanel === "settings" && (
                <SettingsPanel
                  headless
                  launchIntent={settingsLaunchIntent}
                  onClose={handleClosePanel}
                />
              )}
            </React.Suspense>
          </UnifiedStageModal>
        )}
      </AnimatePresence>

      <ToastContainer />
    </div>
  );
};
