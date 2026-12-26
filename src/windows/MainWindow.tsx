import React, { useEffect, useLayoutEffect, useState, useCallback, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { motion, AnimatePresence } from "framer-motion";
import { usePlayerStore } from "../stores/usePlayerStore";
import { realtimeBus } from "../stores/realtimeBus";
import { boostNativeFrameRate, subscribeStageFrame } from "../utils/framePacer";
import { useLibraryStore } from "../stores/useLibraryStore";
import { useSettingsStore } from "../stores/useSettingsStore";
import { toast } from "../stores/useToastStore";
import { ControlIsland } from "../components/dock/ControlIsland";
import { LibraryHeaderControls } from "../components/panels/LibraryHeaderControls";
import { UnifiedStageModal } from "../components/panels/UnifiedStageModal";
import { MORPH_CURVES } from "../utils/morphMotion";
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
} from "../utils/poetryQuotes";
import {
  localizeTrackMetaField,
  translateBackendMessage,
  useSyncBackendLocale,
  useTranslation,
} from "../i18n";
import {
  extractPaletteFromImage,
  getCachedPaletteSync,
  AmbientPalette,
  DEFAULT_AMBIENT_PALETTE,
} from "../utils/colorExtractor";
import { applyAmbientPaletteCssVars } from "../stores/startupBootstrap";
import { useResolvedTheme } from "../utils/theme";
import { MainTitleBar } from "./main/MainTitleBar";
import { useMainWindowLifecycle } from "./main/useMainWindowLifecycle";
import { IslandPanelId, useStagePanelCoordinator } from "./main/useStagePanelCoordinator";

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

const preloadAllStagePanels = () => {
  void preloadLibraryPanel();
  void preloadEqPanel();
  void preloadSettingsPanel();
};

const PANEL_META_MAP: Record<
  IslandPanelId,
  {
    titleKey: "panels.library" | "panels.eq" | "panels.settings";
    icon: React.ReactNode;
    renderHeaderRightExtra?: () => React.ReactNode;
  }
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
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const seek = usePlayerStore((s) => s.seek);
  const isWindowSuspended = usePlayerStore((s) => s.isWindowSuspended);

  const currentTrack = useLibraryStore((s) => s.currentTrack);
  const currentCoverUrl = useLibraryStore((s) => s.currentCoverUrl);
  const currentLyrics = useLibraryStore((s) => s.currentLyrics);
  const isLyricsLoading = useLibraryStore((s) => s.isLyricsLoading);
  const isCoverLoading = useLibraryStore((s) => s.isCoverLoading);
  const switchSeq = useLibraryStore((s) => s.switchSeq);
  const gaussianBokehBackground = useSettingsStore((s) => s.gaussianBokehBackground);

  const resolvedTheme = useResolvedTheme();
  const isDark = resolvedTheme === "dark";
  const { t, locale } = useTranslation();
  useSyncBackendLocale();

  const [isMaximized, setIsMaximized] = useState(false);
  const [idlePoetryIndex] = useState<number>(() => getRandomPoetryIndex());
  const [idleThemeIndex] = useState<number>(() => getRandomIdleThemeIndex());
  const idlePoetry = getPoetryQuoteAt(idlePoetryIndex, locale);
  const idleTheme = getIdlePoeticThemeAt(idleThemeIndex, locale);

  const [palette, setPalette] = useState<AmbientPalette>(
    () => getCachedPaletteSync(useLibraryStore.getState().currentCoverUrl) ?? DEFAULT_AMBIENT_PALETTE
  );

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

  useLayoutEffect(() => {
    applyAmbientPaletteCssVars(palette, isDark);
  }, [palette, isDark]);

  useMainWindowLifecycle({
    isPlaying,
    currentTrack,
    palette,
    idleThemeIndex,
    idleTheme,
    preloadPanels: preloadAllStagePanels,
  });

  const panel = useStagePanelCoordinator();
  const isStageSuspended = isWindowSuspended || panel.isPanelOccludingStage;

  // 自动切歌或大面板状态变更时直通显示器原生刷新率，保证封面、唱臂、舞台与面板过渡无跳帧
  const prevSwitchSeqRef = useRef<number>(switchSeq);
  useEffect(() => {
    if (switchSeq !== prevSwitchSeqRef.current) {
      prevSwitchSeqRef.current = switchSeq;
      boostNativeFrameRate(950);
    }
  }, [switchSeq]);

  const prevActivePanelRef = useRef(panel.activePanel);
  useEffect(() => {
    if (panel.activePanel !== prevActivePanelRef.current) {
      prevActivePanelRef.current = panel.activePanel;
      boostNativeFrameRate(950);
    }
  }, [panel.activePanel]);

  // 直接向 3 枚散景光斑叶子节点写入 GPU scale3d（0.02 节流 + 指数平滑），消除父容器 CSS 变量继承重算
  const blob1Ref = useRef<HTMLDivElement>(null);
  const blob2Ref = useRef<HTMLDivElement>(null);
  const blob3Ref = useRef<HTMLDivElement>(null);
  const smoothedBokehEnergyRef = useRef<number>(0);
  const lastWrittenBokehEnergyRef = useRef<number>(0);

  useEffect(() => {
    const applyBlobScales = (energy: number) => {
      const s1 = (1 + energy * 0.16).toFixed(4);
      const s2 = (1 + energy * 0.14).toFixed(4);
      const s3 = (1 + energy * 0.12).toFixed(4);
      if (blob1Ref.current) blob1Ref.current.style.transform = `scale3d(${s1}, ${s1}, 1)`;
      if (blob2Ref.current) blob2Ref.current.style.transform = `scale3d(${s2}, ${s2}, 1)`;
      if (blob3Ref.current) blob3Ref.current.style.transform = `scale3d(${s3}, ${s3}, 1)`;
    };

    if (!gaussianBokehBackground || panel.activePanel || isWindowSuspended) {
      if (lastWrittenBokehEnergyRef.current !== 0) {
        smoothedBokehEnergyRef.current = 0;
        lastWrittenBokehEnergyRef.current = 0;
        applyBlobScales(0);
      }
      return;
    }

    // 与主舞台 60Hz 同相位帧合批写入，避免后端推流异步错相触发额外 BeginMainFrame
    let unsubFrame: (() => void) | null = null;
    const stopFrame = () => {
      unsubFrame?.();
      unsubFrame = null;
    };

    const tickBokeh = () => {
      if (!blob1Ref.current && !blob2Ref.current && !blob3Ref.current) return;

      let rawEnergy = 0;
      if (realtimeBus.spectrumLength > 0 && realtimeBus.isPlaying) {
        const sampleCount = Math.min(20, realtimeBus.spectrumLength);
        let sum = 0;
        for (let i = 0; i < sampleCount; i++) {
          sum += realtimeBus.spectrum[i] || 0;
        }
        rawEnergy = Math.min(sum / sampleCount, 1);
      }

      const smoothed =
        rawEnergy === 0
          ? smoothedBokehEnergyRef.current * 0.72
          : smoothedBokehEnergyRef.current + (rawEnergy - smoothedBokehEnergyRef.current) * 0.28;
      smoothedBokehEnergyRef.current = smoothed < 0.005 ? 0 : smoothed;

      const nextVal = smoothedBokehEnergyRef.current;
      if (
        (nextVal === 0 && lastWrittenBokehEnergyRef.current !== 0) ||
        Math.abs(nextVal - lastWrittenBokehEnergyRef.current) >= 0.02
      ) {
        lastWrittenBokehEnergyRef.current = nextVal;
        applyBlobScales(nextVal);
      }

      if (!realtimeBus.isPlaying && nextVal === 0) {
        stopFrame();
      }
    };

    const ensureFrame = () => {
      if (!unsubFrame) {
        unsubFrame = subscribeStageFrame(tickBokeh);
      }
    };

    if (realtimeBus.isPlaying || lastWrittenBokehEnergyRef.current !== 0) {
      ensureFrame();
    }

    const unsubscribe = realtimeBus.subscribe((state) => {
      if (state.isPlaying || lastWrittenBokehEnergyRef.current !== 0) {
        ensureFrame();
      }
    });
    return () => {
      unsubscribe();
      stopFrame();
    };
  }, [gaussianBokehBackground, panel.activePanel, isWindowSuspended]);

  const handleAdjustLyricOffset = useCallback(
    async (deltaMs: number) => {
      if (!currentTrack) return;
      try {
        await invoke("adjust_track_lyric_offset", {
          trackId: currentTrack.id,
          deltaMs,
        });
      } catch (err) {
        console.warn("调整歌词写入错误:", err);
        toast.error(translateBackendMessage(err));
      }
    },
    [currentTrack]
  );

  const effectiveAccentColor = isDark ? palette.accentDarkColor : palette.accentColor;
  const effectiveAccentRgb = isDark ? palette.accentDarkRgb : palette.accentRgb;
  const effectiveAccentGlow = isDark ? palette.accentDarkGlow : palette.accentGlow;
  const effectiveBlob1 = isDark ? palette.darkBlob1Color : palette.blob1Color;
  const effectiveBlob2 = isDark ? palette.darkBlob2Color : palette.blob2Color;
  const effectiveBlob3 = isDark ? palette.darkBlob3Color : palette.blob3Color;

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
          key={`bokeh-pulse-${switchSeq}`}
          initial={false}
          animate={switchSeq > 0 ? { scale: [1, 1.05, 1] } : undefined}
          transition={{ duration: 0.9, ease: [0.25, 1, 0.5, 1] }}
          className="window-dynamic-bokeh-bg"
        >
          <div ref={blob1Ref} className="bokeh-light-blob-1" />
          <div ref={blob2Ref} className="bokeh-light-blob-2" />
          <div ref={blob3Ref} className="bokeh-light-blob-3" />
        </motion.div>
      )}

      <MainTitleBar isMaximized={isMaximized} onMaximizedChange={setIsMaximized} />

      <motion.main
        className="window-stage-row"
        initial={false}
        animate={
          panel.activePanel
            ? { scale: 0.93, y: -6, rotateX: 3.5, opacity: 0.18 }
            : { scale: 1, y: 0, rotateX: 0, opacity: 1 }
        }
        transition={
          panel.activePanel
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
            suspended={isStageSuspended}
            durationMs={currentTrack?.duration_ms ?? 0}
            accentColor={effectiveAccentColor}
            accentGlow={effectiveAccentGlow}
            isCoverLoading={isCoverLoading}
          />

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
                      ? currentTrack.cue_sheet_path
                        ? "CUE"
                        : currentTrack.format.toUpperCase()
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
              suspended={isStageSuspended}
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
              suspended={isStageSuspended}
              accentColor={effectiveAccentColor}
              isDark={isDark}
              idlePoetry={idlePoetry}
              onSeek={seek}
              onOpenSettingsLyrics={panel.handleOpenSettingsFromLyrics}
              isLyricsLoading={isLyricsLoading}
            />
          </ErrorBoundary>
        </div>
      </motion.main>

      <footer className="window-bottom-deck pointer-events-none">
        <ControlIsland
          activePanel={panel.activePanel}
          isPanelExiting={panel.isPanelExiting}
          onRequestAction={panel.handleRequestIslandAction}
          onToggleLibrary={() => panel.handleToggleDirectly("library")}
          onToggleEq={() => panel.handleToggleDirectly("eq")}
          onToggleSettings={() => panel.handleToggleDirectly("settings")}
          onAdjustLyricOffset={handleAdjustLyricOffset}
        />
      </footer>

      <AnimatePresence mode="wait" onExitComplete={panel.handlePanelExitComplete}>
        {panel.activePanel && (
          <UnifiedStageModal
            key="unified-stage-modal"
            id={panel.activePanel}
            title={t(PANEL_META_MAP[panel.activePanel].titleKey)}
            icon={PANEL_META_MAP[panel.activePanel].icon}
            headerRightExtra={PANEL_META_MAP[panel.activePanel].renderHeaderRightExtra?.()}
            onClose={panel.handleClosePanel}
            maxWidthClass="max-w-3xl"
            maxHeightPx={508}
            openedFromTooltip={panel.panelOpenedFromTooltip}
            openedFromPopover={panel.panelOpenedFromPopover}
            getExitEndpoint={panel.getPanelExitEndpoint}
            shouldRestoreHoverOnDockExit={panel.shouldRestoreHoverOnDockExit}
            onRestoreTooltipInstant={panel.handleRestoreTooltipInstant}
            onHandoffToPopoverInstant={panel.handleHandoffToPopoverInstant}
          >
            <React.Suspense fallback={null}>
              {panel.activePanel === "library" && (
                <LibraryPanel headless onClose={panel.handleClosePanel} />
              )}
              {panel.activePanel === "eq" && (
                <EqPanel headless suspended={isWindowSuspended} onClose={panel.handleClosePanel} />
              )}
              {panel.activePanel === "settings" && (
                <SettingsPanel
                  headless
                  launchIntent={panel.settingsLaunchIntent}
                  onClose={panel.handleClosePanel}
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
