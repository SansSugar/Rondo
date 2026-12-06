import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { usePlayerStore } from "../stores/usePlayerStore";
import { realtimeBus } from "../stores/realtimeBus";
import { useLibraryStore } from "../stores/useLibraryStore";
import { useSettingsStore } from "../stores/useSettingsStore";
import { AppConfig } from "../types/settings";
import {
  DEFAULT_LYRIC_WINDOW_STATE,
  LyricPlaybackStatePayload,
  LyricWindowState,
} from "../types/lyric";
import {
  DEFAULT_AMBIENT_PALETTE,
  extractPaletteFromImage,
} from "../utils/colorExtractor";
import {
  ActiveLyricDisplay,
  applyFeatheredMaskProgress,
  isJapaneseText,
  resolveActiveLyricDisplay,
  resolveTaskbarLyricSegment,
} from "../utils/lyricUtils";
import {
  clearLyricMeasureCache,
  LYRIC_SERIF_FONT_FAMILY,
  LyricMeasureOptions,
  measureLyricTextWidth,
} from "../utils/lyricWrap";
import { getStoredIdlePoeticTheme, IdlePoeticTheme } from "../utils/poetryQuotes";
import { localizeTrackMetaField, useTranslation } from "../i18n";
import { LyricLine } from "../types/library";

interface ResolvedRenderDisplay {
  base: ActiveLyricDisplay;
  segmentIndex: 0 | 1;
  primaryText: string;
  startMs: number;
  endMs: number;
}

const LYRIC_SPRING = {
  type: "spring" as const,
  stiffness: 360,
  damping: 32,
  mass: 0.8,
};

const MICRO_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];

// 桌面模式使用多层紧贴暗影替代 text-stroke，避免衬线体细笔画被描边遮挡
const DESKTOP_OPTICAL_SHADOW =
  "0 0 2px rgba(15, 23, 42, 0.92), 0 1px 2.5px rgba(15, 23, 42, 0.86), 0 2px 10px rgba(15, 23, 42, 0.45)";
const DESKTOP_SUB_OPTICAL_SHADOW =
  "0 0 2px rgba(15, 23, 42, 0.88), 0 1px 2px rgba(15, 23, 42, 0.80), 0 2px 8px rgba(15, 23, 42, 0.36)";
// 任务栏浅色底使用亮边底影，深色底使用暗影，保证不同任务栏背景下的可读性
const TASKBAR_LIGHT_TEXT_SHADOW = "0 1px 1.5px rgba(255, 255, 255, 0.45)";
const TASKBAR_DARK_OPTICAL_SHADOW =
  "0 0 1.5px rgba(15, 23, 42, 0.90), 0 1px 2px rgba(15, 23, 42, 0.80), 0 1.5px 5px rgba(15, 23, 42, 0.30)";

function computeLineSweepProgress(d: ResolvedRenderDisplay, posMs: number): number {
  if (d.base.isCompletedHold) return 100;
  return Math.max(
    0,
    Math.min(100, ((posMs - d.startMs) / Math.max(150, d.endMs - d.startMs)) * 100)
  );
}

function applySweepDom(
  highlightEl: HTMLSpanElement | null,
  trackEl: HTMLSpanElement | null,
  prog: number,
  overflowPx: number,
  inTaskbar: boolean,
  inVertical: boolean
) {
  applyFeatheredMaskProgress(highlightEl, prog, inVertical);
  if (!trackEl) return;

  if (overflowPx > 2) {
    const startHold = inTaskbar ? 18 : 15;
    const spanPct = inTaskbar ? 64 : 70;
    const ratio = Math.max(0, Math.min(1, (prog - startHold) / spanPct));
    const shift = (overflowPx * ratio).toFixed(1);
    trackEl.style.transform =
      inTaskbar && inVertical
        ? `translate3d(0, -${shift}px, 0)`
        : `translate3d(-${shift}px, 0, 0)`;
  } else if (trackEl.style.transform) {
    trackEl.style.transform = "";
  }
}

function computeRenderDisplay(
  lyrics: LyricLine[],
  posMs: number,
  durationMs: number,
  isTaskbarMode: boolean,
  maxTextWidth: number,
  fontOpt: string | LyricMeasureOptions
): ResolvedRenderDisplay {
  const base = resolveActiveLyricDisplay(lyrics, posMs, durationMs);
  if (base.mode !== "line" || !base.currentLine) {
    return {
      base,
      segmentIndex: 0,
      primaryText: base.currentLine?.text?.trim() ?? "",
      startMs: base.startMs,
      endMs: base.endMs,
    };
  }

  const fullText = base.currentLine.text.trim();
  if (!isTaskbarMode) {
    return {
      base,
      segmentIndex: 0,
      primaryText: fullText,
      startMs: base.startMs,
      endMs: base.endMs,
    };
  }

  // 任务栏模式按宽度拆分超长行，并按音节时长权重分段接力显示
  const effectivePos = base.isCompletedHold ? base.endMs : posMs;
  const seg = resolveTaskbarLyricSegment(
    fullText,
    base.startMs,
    base.endMs,
    effectivePos,
    maxTextWidth,
    fontOpt
  );
  return {
    base,
    segmentIndex: seg.segmentIndex,
    primaryText: seg.text,
    startMs: seg.startMs,
    endMs: seg.endMs,
  };
}

function buildDisplayKey(d: ResolvedRenderDisplay): string {
  const b = d.base;
  const lineKey = b.currentLine ? `${b.currentLine.time_ms}:${b.currentLine.text}` : "";
  return `${b.mode}|${b.lineIndex}|${lineKey}|${d.segmentIndex}|${d.primaryText}|${b.secondaryText ?? ""}|${b.secondaryIsTranslation ? 1 : 0}|${b.nextLineIndex}|${d.startMs}|${d.endMs}|${b.isCompletedHold ? 1 : 0}`;
}

interface DualLayerKaraokeLineProps {
  text: string;
  fontSize: number;
  fontWeight?: number;
  baseColor: string;
  baseShadow: string;
  highlightColor: string;
  highlightShadow?: string;
  vertical?: boolean;
  isJa?: boolean;
  isPrimary: boolean;
  maxBoxWidth: number;
  overflowPx: number;
  secondaryFadeOverflow?: boolean;
  fadePx?: number;
  highlightRef?: (el: HTMLSpanElement | null) => void;
  trackRef?: (el: HTMLSpanElement | null) => void;
}

// 双层叠加歌词行：底层渲染基色与阴影，顶层通过 60fps mask-image 遮罩推进高亮色，避免阴影污染
const DualLayerKaraokeLine: React.FC<DualLayerKaraokeLineProps> = ({
  text,
  fontSize,
  fontWeight = 700,
  baseColor,
  baseShadow,
  highlightColor,
  highlightShadow = "none",
  vertical = false,
  isJa = false,
  isPrimary,
  maxBoxWidth,
  overflowPx,
  secondaryFadeOverflow = false,
  fadePx = 18,
  highlightRef,
  trackRef,
}) => {
  const hasScrollOverflow = isPrimary && overflowPx > 2;
  const shouldApplySecondaryFade = !isPrimary && secondaryFadeOverflow;
  const clipViewportWidth = isPrimary
    ? maxBoxWidth
    : Math.max(120, Math.floor(maxBoxWidth / 0.68));

  const sharedFontStyle: React.CSSProperties = {
    fontSize: `${fontSize}px`,
    fontWeight,
    transition: "color 300ms cubic-bezier(0.4, 0, 0.2, 1)",
    ...(vertical
      ? { writingMode: "vertical-rl" as const, textOrientation: "mixed" as const }
      : {}),
    ...(isJa ? { lineBreak: "strict" as const } : {}),
  };

  const activeFadePx = shouldApplySecondaryFade ? 24 : fadePx;
  const maskGradient = vertical
    ? `linear-gradient(180deg, transparent 0%, #000 ${activeFadePx}px, #000 calc(100% - ${activeFadePx}px), transparent 100%)`
    : `linear-gradient(90deg, transparent 0%, #000 ${activeFadePx}px, #000 calc(100% - ${activeFadePx}px), transparent 100%)`;
  const applyFadeMask = hasScrollOverflow || shouldApplySecondaryFade;

  return (
    <div
      className={`flex items-center ${
        applyFadeMask
          ? vertical
            ? "overflow-hidden px-2 -mx-2"
            : "overflow-hidden py-2 -my-2"
          : "overflow-visible"
      } ${vertical ? "flex-col h-full" : "flex-row"} ${
        hasScrollOverflow ? "justify-start" : "justify-center"
      }`}
      style={
        vertical
          ? {
              height: hasScrollOverflow ? `${clipViewportWidth}px` : undefined,
              maxHeight: `${clipViewportWidth}px`,
              ...(applyFadeMask
                ? { maskImage: maskGradient, WebkitMaskImage: maskGradient }
                : {}),
            }
          : {
              width: hasScrollOverflow ? `${clipViewportWidth}px` : undefined,
              maxWidth: `${clipViewportWidth}px`,
              ...(applyFadeMask
                ? { maskImage: maskGradient, WebkitMaskImage: maskGradient }
                : {}),
            }
      }
    >
      <span
        ref={trackRef}
        className="relative inline-block font-serif tracking-wide whitespace-nowrap leading-tight will-change-transform"
      >
        <span
          lang={isJa ? "ja" : "zh-CN"}
          className="block font-serif tracking-wide whitespace-nowrap leading-tight"
          style={{
            ...sharedFontStyle,
            color: baseColor,
            textShadow: baseShadow,
          }}
        >
          {text}
        </span>
        <span
          ref={highlightRef}
          aria-hidden="true"
          lang={isJa ? "ja" : "zh-CN"}
          className={`absolute inset-0 block font-serif tracking-wide whitespace-nowrap leading-tight pointer-events-none select-none ${
            isPrimary ? "" : "opacity-0"
          }`}
          style={{
            ...sharedFontStyle,
            color: highlightColor,
            textShadow: highlightShadow,
          }}
        >
          {text}
        </span>
      </span>
    </div>
  );
};

/**
 * 桌面/任务栏双栖歌词窗口 (`desktop-lyric`)。
 * 负责 60fps 进度直写、任务栏超长行分段接力及拖拽磁吸交互。
 */
export const DesktopLyricWindow: React.FC = () => {
  const durationMs = usePlayerStore((s) => s.durationMs);
  const initStream = usePlayerStore((s) => s.initStream);

  const currentTrack = useLibraryStore((s) => s.currentTrack);
  const currentLyrics = useLibraryStore((s) => s.currentLyrics);
  const currentCoverUrl = useLibraryStore((s) => s.currentCoverUrl);
  const syncFromSnapshot = useLibraryStore((s) => s.syncFromSnapshot);

  const taskbarLyricFontSize = useSettingsStore((s) => s.taskbarLyricFontSize);
  const desktopLyricFontSize = useSettingsStore((s) => s.desktopLyricFontSize);
  const applyBackendLyricState = useSettingsStore((s) => s.applyBackendLyricState);
  const { locale } = useTranslation();

  const [winState, setWinState] = useState<LyricWindowState>(DEFAULT_LYRIC_WINDOW_STATE);
  const [isWindowStateReady, setIsWindowStateReady] = useState<boolean>(false);
  // 伴随功能栏显示触发关闭时，歌词错峰 40ms 退场，避免实体功能栏视觉上慢于歌词
  const [exitWithToolbarDelay, setExitWithToolbarDelay] = useState<number>(0);
  const latestWinStateRef = useRef<LyricWindowState>(DEFAULT_LYRIC_WINDOW_STATE);
  const lastToolbarActiveAtRef = useRef<number>(0);
  const [idleTheme, setIdleTheme] = useState<IdlePoeticTheme>(() =>
    getStoredIdlePoeticTheme(locale)
  );
  useEffect(() => {
    setIdleTheme(getStoredIdlePoeticTheme(locale));
  }, [locale]);
  const [ambientHue, setAmbientHue] = useState<number>(DEFAULT_AMBIENT_PALETTE.primaryHue);
  const [ambientSat, setAmbientSat] = useState<number>(DEFAULT_AMBIENT_PALETTE.saturationScale);
  const [lightAccentColor, setLightAccentColor] = useState<string>(
    DEFAULT_AMBIENT_PALETTE.accentColor
  );
  const [desktopLyricColor, setDesktopLyricColor] = useState<string>(
    DEFAULT_AMBIENT_PALETTE.desktopLyricColor
  );
  const [desktopLyricGlowRgb, setDesktopLyricGlowRgb] = useState<string>(
    DEFAULT_AMBIENT_PALETTE.desktopLyricGlowRgb
  );

  const isTaskbar = winState.effectiveMode === "taskbar";
  const isVerticalTaskbar =
    isTaskbar && (winState.taskbarEdge === "left" || winState.taskbarEdge === "right");

  // 4K@150% (1440dp 短边 / 48dp 任务栏) 基准下的显示器分辨率与缩放自适应变换
  const desktopDisplayScale =
    typeof winState.desktopDisplayScale === "number" && winState.desktopDisplayScale > 0
      ? winState.desktopDisplayScale
      : typeof window !== "undefined" &&
        window.screen?.width > 0 &&
        window.screen?.height > 0
      ? Math.min(1.65, Math.max(0.68, Math.min(window.screen.width, window.screen.height) / 1440))
      : 1;
  const effectiveDesktopFontSize = Math.max(
    14,
    Math.round(desktopLyricFontSize * desktopDisplayScale)
  );

  const taskbarThicknessScale =
    winState.taskbarHeightLogical > 0
      ? Math.min(1.25, Math.max(0.72, winState.taskbarHeightLogical / 48))
      : 1;
  const scaledTaskbarFontSize = Math.max(
    12,
    Math.round(taskbarLyricFontSize * taskbarThicknessScale)
  );
  const effectiveTaskbarFontSize = isVerticalTaskbar
    ? Math.min(
        scaledTaskbarFontSize,
        Math.max(12, Math.floor((winState.slotWidthLogical || 48) - 12))
      )
    : scaledTaskbarFontSize;

  const taskbarMeasureFont = useMemo<LyricMeasureOptions>(
    () => ({
      fontFamily: LYRIC_SERIF_FONT_FAMILY,
      fontSize: effectiveTaskbarFontSize,
      fontWeight: "bold",
      letterSpacingEm: 0.025,
      scale: 1,
      maxLines: 2,
    }),
    [effectiveTaskbarFontSize]
  );

  const initialMaxTextSpan = Math.max(
    80,
    (isVerticalTaskbar ? winState.slotHeightLogical : winState.slotWidthLogical) - 20
  );

  const [display, setDisplay] = useState<ResolvedRenderDisplay>(() =>
    computeRenderDisplay(
      currentLyrics,
      realtimeBus.positionMs,
      durationMs,
      isTaskbar,
      initialMaxTextSpan,
      taskbarMeasureFont
    )
  );
  const [overflowPx, setOverflowPx] = useState<number>(0);
  const [fontVersion, setFontVersion] = useState(0);

  useEffect(() => {
    if (typeof document === "undefined" || !("fonts" in document)) return;
    let disposed = false;
    const handleFontsReady = () => {
      if (disposed) return;
      clearLyricMeasureCache();
      setFontVersion((v) => v + 1);
    };
    document.fonts.ready.then(handleFontsReady).catch(() => {});
    document.fonts.addEventListener("loadingdone", handleFontsReady);
    return () => {
      disposed = true;
      document.fonts.removeEventListener("loadingdone", handleFontsReady);
    };
  }, []);

  // 按 itemKey 隔离 DOM 引用，防止 AnimatePresence 退场旧句卸载时清空新句 ref
  const highlightRefsMap = useRef<Map<string, HTMLSpanElement>>(new Map());
  const trackRefsMap = useRef<Map<string, HTMLSpanElement>>(new Map());
  const highlightRefCallbacks = useRef<Map<string, (el: HTMLSpanElement | null) => void>>(
    new Map()
  );
  const trackRefCallbacks = useRef<Map<string, (el: HTMLSpanElement | null) => void>>(
    new Map()
  );
  const stageContainerRef = useRef<HTMLDivElement | null>(null);
  const overflowPxRef = useRef<number>(0);
  const syncDomAtCurrentStateRef = useRef<() => void>(() => {});

  const getHighlightRef = (key: string) => {
    let cb = highlightRefCallbacks.current.get(key);
    if (!cb) {
      cb = (el: HTMLSpanElement | null) => {
        if (el) {
          highlightRefsMap.current.set(key, el);
          if (key === latestRenderRef.current.activePrimaryKey) {
            syncDomAtCurrentStateRef.current();
          }
        } else {
          highlightRefsMap.current.delete(key);
          highlightRefCallbacks.current.delete(key);
        }
      };
      highlightRefCallbacks.current.set(key, cb);
    }
    return cb;
  };

  const getTrackRef = (key: string) => {
    let cb = trackRefCallbacks.current.get(key);
    if (!cb) {
      cb = (el: HTMLSpanElement | null) => {
        if (el) {
          trackRefsMap.current.set(key, el);
          if (key === latestRenderRef.current.activePrimaryKey) {
            syncDomAtCurrentStateRef.current();
          }
        } else {
          trackRefsMap.current.delete(key);
          trackRefCallbacks.current.delete(key);
        }
      };
      trackRefCallbacks.current.set(key, cb);
    }
    return cb;
  };

  const dragOriginRef = useRef<{
    active: boolean;
    pulledOut: boolean;
    startScreenX: number;
    startScreenY: number;
  }>({
    active: false,
    pulledOut: false,
    startScreenX: 0,
    startScreenY: 0,
  });
  const desktopDragStartRef = useRef<{ active: boolean; x: number; y: number }>({
    active: false,
    x: 0,
    y: 0,
  });
  const dragHoldTimerRef = useRef<number | null>(null);
  const [dragFrameReady, setDragFrameReady] = useState<boolean>(false);

  // 浅色任务栏反转使用深色基字与浅底强调色，深色任务栏与桌面使用亮色文字与暗影
  const isLightTaskbar = isTaskbar && winState.backdropTone === "light";
  const highlightTextColor = isLightTaskbar ? lightAccentColor : desktopLyricColor;
  const baseTextColor = isTaskbar
    ? isLightTaskbar
      ? "rgba(15, 23, 42, 0.46)"
      : "rgba(248, 250, 252, 0.72)"
    : "rgba(248, 250, 252, 0.62)";
  const baseTextShadow = isTaskbar
    ? isLightTaskbar
      ? TASKBAR_LIGHT_TEXT_SHADOW
      : TASKBAR_DARK_OPTICAL_SHADOW
    : DESKTOP_OPTICAL_SHADOW;
  const highlightTextShadow = isLightTaskbar
    ? TASKBAR_LIGHT_TEXT_SHADOW
    : `0 0 10px rgba(${desktopLyricGlowRgb}, 0.16)`;

  const secondaryTextColor = "rgba(248, 250, 252, 0.84)";
  const mutedEmptyColor = isTaskbar
    ? isLightTaskbar
      ? "rgba(15, 23, 42, 0.68)"
      : "rgba(248, 250, 252, 0.78)"
    : "rgba(248, 250, 252, 0.72)";

  const getDesktopBoxWidth = () => {
    const stageW = stageContainerRef.current?.clientWidth;
    const baseW =
      stageW && stageW > 120
        ? stageW
        : winState.slotWidthLogical || Math.round(760 * desktopDisplayScale);
    return Math.max(200, baseW - Math.round(56 * desktopDisplayScale));
  };

  const getTaskbarTextBoxLength = () => {
    if (isVerticalTaskbar) {
      const stageH = stageContainerRef.current?.clientHeight;
      const baseH =
        stageH && stageH > 40 ? stageH : winState.slotHeightLogical || winState.slotWidthLogical;
      return Math.max(80, baseH - 20);
    }
    const stageW = stageContainerRef.current?.clientWidth;
    const baseW = stageW && stageW > 40 ? stageW : winState.slotWidthLogical;
    return Math.max(80, baseW - 20);
  };

  const currentText = display.primaryText;
  const isJaPrimary = isJapaneseText(currentText);
  const secondaryText = display.base.secondaryText?.trim() ?? "";
  const isJaSecondary = isJapaneseText(secondaryText);
  const isTranslationMode = display.base.secondaryIsTranslation;

  const fallbackIdleLabel = currentTrack
    ? `${localizeTrackMetaField(currentTrack.title, "title", locale)}${
        currentTrack.artist
          ? ` - ${localizeTrackMetaField(currentTrack.artist, "artist", locale)}`
          : ""
      }`
    : idleTheme.title;
  const fallbackIdleSub = currentTrack ? "" : idleTheme.subtitle;

  // 追踪桌面无译文提档 epoch：仅当新主行匹配上一帧预告行时复用同一 epoch 以保持同 key 升格动画
  const trackId = currentTrack?.id ?? null;
  const cascadeTrackerRef = useRef<{
    sig: string;
    epoch: number;
    lineIndex: number;
    nextLineIndex: number;
    trackId: string | number | null;
    mode: string;
    hasTrans: boolean;
    isTaskbar: boolean;
  }>({
    sig: "",
    epoch: 0,
    lineIndex: -1,
    nextLineIndex: -1,
    trackId: null,
    mode: "empty",
    hasTrans: false,
    isTaskbar: false,
  });

  const currentSig = `${trackId ?? "idle"}|${display.base.mode}|${display.base.lineIndex}|${display.base.nextLineIndex}|${isTranslationMode ? 1 : 0}|${isTaskbar ? 1 : 0}`;
  if (currentSig !== cascadeTrackerRef.current.sig) {
    const prev = cascadeTrackerRef.current;
    const isSeamlessPromote =
      !isTaskbar &&
      display.base.mode === "line" &&
      !prev.isTaskbar &&
      prev.mode === "line" &&
      !prev.hasTrans &&
      !isTranslationMode &&
      prev.trackId === trackId &&
      display.base.lineIndex >= 0 &&
      display.base.lineIndex === prev.nextLineIndex;

    const isSameLineUpdate =
      !isTaskbar &&
      display.base.mode === prev.mode &&
      !prev.isTaskbar &&
      prev.hasTrans === isTranslationMode &&
      prev.trackId === trackId &&
      display.base.lineIndex === prev.lineIndex &&
      display.base.nextLineIndex === prev.nextLineIndex;

    const nextEpoch =
      isSeamlessPromote || isSameLineUpdate ? prev.epoch : prev.epoch + 1;

    cascadeTrackerRef.current = {
      sig: currentSig,
      epoch: nextEpoch,
      lineIndex: display.base.lineIndex,
      nextLineIndex: display.base.nextLineIndex,
      trackId,
      mode: display.base.mode,
      hasTrans: isTranslationMode,
      isTaskbar,
    };
  }
  const cascadeEpoch = cascadeTrackerRef.current.epoch;

  const activePrimaryKey =
    display.base.mode !== "line"
      ? ""
      : isTaskbar
      ? `tb-line-${trackId ?? "idle"}-${display.base.lineIndex}-${display.segmentIndex}`
      : `desk-cascade-${cascadeEpoch}-${display.base.lineIndex}`;

  const latestRenderRef = useRef({
    display,
    isTaskbar,
    isVerticalTaskbar,
    activePrimaryKey,
  });
  latestRenderRef.current = {
    display,
    isTaskbar,
    isVerticalTaskbar,
    activePrimaryKey,
  };

  useEffect(() => {
    let unlistenWinState: (() => void) | undefined;
    let unlistenIdleTheme: (() => void) | undefined;
    let unlistenPlayback: (() => void) | undefined;
    let active = true;

    initStream();
    syncFromSnapshot();
    emit("lyric://request-idle-theme").catch(() => {});
    emit("lyric://request-playback-state").catch(() => {});

    invoke<AppConfig>("get_app_config")
      .then((cfg) => {
        if (!active || !cfg) return;
        useSettingsStore.getState().hydrateFromAppConfig(cfg);
      })
      .catch(() => {});

    const syncIncomingWinState = (next: LyricWindowState) => {
      const prev = latestWinStateRef.current;
      const now = performance.now();
      if (next.hoverActive) {
        lastToolbarActiveAtRef.current = now;
      }
      if (next.visibilityExiting && !prev.visibilityExiting) {
        const hadToolbar =
          prev.hoverActive || now - lastToolbarActiveAtRef.current < 160;
        setExitWithToolbarDelay(hadToolbar ? 0.04 : 0);
      } else if (!next.visibilityExiting && prev.visibilityExiting) {
        setExitWithToolbarDelay(0);
      }
      latestWinStateRef.current = next;
      setWinState(next);
      setIsWindowStateReady(true);
      applyBackendLyricState(next);
    };

    invoke<LyricWindowState>("get_lyric_window_state")
      .then((initial) => {
        if (!active) return;
        syncIncomingWinState(initial);
      })
      .catch(() => {
        if (active) setIsWindowStateReady(true);
      });

    listen<LyricWindowState>("lyric://window-state", (event) => {
      if (!active || !event.payload) return;
      syncIncomingWinState(event.payload);
    }).then((fn) => {
      if (active) unlistenWinState = fn;
      else fn();
    });

    listen<IdlePoeticTheme>("lyric://idle-theme", (event) => {
      if (!active || !event.payload?.title) return;
      setIdleTheme(event.payload);
    }).then((fn) => {
      if (active) unlistenIdleTheme = fn;
      else fn();
    });

    listen<LyricPlaybackStatePayload>("lyric://playback-state", (event) => {
      if (!active || !event.payload) return;
      if (event.payload.accentColor) {
        setLightAccentColor(event.payload.accentColor);
      }
      if (event.payload.desktopLyricColor) {
        setDesktopLyricColor(event.payload.desktopLyricColor);
      }
      if (event.payload.desktopLyricGlowRgb) {
        setDesktopLyricGlowRgb(event.payload.desktopLyricGlowRgb);
      }
      if (typeof event.payload.ambientHue === "number") {
        setAmbientHue(event.payload.ambientHue);
      }
      if (typeof event.payload.saturationScale === "number") {
        setAmbientSat(event.payload.saturationScale);
      }
    }).then((fn) => {
      if (active) unlistenPlayback = fn;
      else fn();
    });

    return () => {
      active = false;
      unlistenWinState?.();
      unlistenIdleTheme?.();
      unlistenPlayback?.();
    };
  }, [initStream, syncFromSnapshot, applyBackendLyricState]);

  // 窗口重新可见时同步一次快照，避免隐藏期间漏掉曲目与歌词变化
  useEffect(() => {
    if (winState.effectiveVisible) {
      syncFromSnapshot();
    }
  }, [winState.effectiveVisible, syncFromSnapshot]);

  // 本地独立提取封面调色板，避免在主窗口事件到达前缺少配色
  useEffect(() => {
    let cancelled = false;
    extractPaletteFromImage(currentCoverUrl).then((palette) => {
      if (!cancelled) {
        setAmbientHue(palette.primaryHue);
        setAmbientSat(palette.saturationScale);
        setLightAccentColor(palette.accentColor);
        setDesktopLyricColor(palette.desktopLyricColor);
        setDesktopLyricGlowRgb(palette.desktopLyricGlowRgb);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [currentCoverUrl]);

  // 使用 useLayoutEffect 在布局阶段同步重算展示条目，避免模式或尺寸切换首帧错位
  const displayKeyRef = useRef<string>(buildDisplayKey(display));
  useLayoutEffect(() => {
    const dur = realtimeBus.durationMs || usePlayerStore.getState().durationMs;
    const next = computeRenderDisplay(
      currentLyrics,
      realtimeBus.positionMs,
      dur,
      isTaskbar,
      getTaskbarTextBoxLength(),
      taskbarMeasureFont
    );
    const nextKey = buildDisplayKey(next);
    if (nextKey !== displayKeyRef.current) {
      displayKeyRef.current = nextKey;
      setDisplay(next);
    }
  }, [
    currentLyrics,
    currentTrack,
    isTaskbar,
    isVerticalTaskbar,
    winState.slotWidthLogical,
    winState.slotHeightLogical,
    effectiveTaskbarFontSize,
    fontVersion,
  ]);

  // 同步主行遮罩进度、溢出宽度与平移量，供 useLayoutEffect 与 ref 异步挂载回调共用
  syncDomAtCurrentStateRef.current = () => {
    const {
      display: d,
      isTaskbar: inTaskbar,
      isVerticalTaskbar: inVertical,
      activePrimaryKey: keyNow,
    } = latestRenderRef.current;

    const trackEl = keyNow ? trackRefsMap.current.get(keyNow) ?? null : null;
    const highlightEl = keyNow ? highlightRefsMap.current.get(keyNow) ?? null : null;

    if (d.base.mode !== "line" || !keyNow) {
      if (overflowPxRef.current !== 0) {
        overflowPxRef.current = 0;
        setOverflowPx(0);
      }
      return;
    }

    const posMs = realtimeBus.positionMs;
    const prog = computeLineSweepProgress(d, posMs);

    if (!trackEl) {
      applyFeatheredMaskProgress(highlightEl, prog, inVertical);
      if (overflowPxRef.current !== 0) {
        overflowPxRef.current = 0;
        setOverflowPx(0);
      }
      return;
    }

    let over = 0;
    if (inTaskbar) {
      const textSpan = inVertical ? trackEl.scrollHeight : trackEl.scrollWidth;
      const boxSpan = getTaskbarTextBoxLength();
      over = Math.max(0, Math.ceil(textSpan - boxSpan));
    } else {
      const textSpan = trackEl.scrollWidth;
      const boxSpan = getDesktopBoxWidth();
      over = Math.max(0, Math.ceil(textSpan - boxSpan));
    }

    if (over !== overflowPxRef.current) {
      overflowPxRef.current = over;
      setOverflowPx(over);
    }

    applySweepDom(highlightEl, trackEl, prog, over, inTaskbar, inVertical);
  };

  // 60fps 进度订阅：直接操作遮罩与位移 DOM 样式，绕过 React 重渲染
  useEffect(() => {
    const applySweepAt = (posMs: number) => {
      const {
        display: d,
        isTaskbar: inTaskbar,
        isVerticalTaskbar: inVertical,
        activePrimaryKey: keyNow,
      } = latestRenderRef.current;
      if (d.base.mode !== "line" || !keyNow) return;

      const prog = computeLineSweepProgress(d, posMs);
      applySweepDom(
        highlightRefsMap.current.get(keyNow) ?? null,
        trackRefsMap.current.get(keyNow) ?? null,
        prog,
        overflowPxRef.current,
        inTaskbar,
        inVertical
      );
    };

    let lastTickPos = realtimeBus.positionMs;
    let lastTickDur = realtimeBus.durationMs || usePlayerStore.getState().durationMs;

    applySweepAt(lastTickPos);

    const unsub = realtimeBus.subscribe((state) => {
      if (state.positionMs === lastTickPos && state.durationMs === lastTickDur) {
        return;
      }
      lastTickPos = state.positionMs;
      lastTickDur = state.durationMs;

      const next = computeRenderDisplay(
        currentLyrics,
        state.positionMs,
        state.durationMs,
        isTaskbar,
        getTaskbarTextBoxLength(),
        taskbarMeasureFont
      );
      const nextKey = buildDisplayKey(next);
      if (nextKey !== displayKeyRef.current) {
        displayKeyRef.current = nextKey;
        setDisplay(next);
        latestRenderRef.current.display = next;
      }
      applySweepAt(state.positionMs);
    });

    return () => unsub();
  }, [
    currentLyrics,
    currentTrack,
    isTaskbar,
    isVerticalTaskbar,
    winState.slotWidthLogical,
    winState.slotHeightLogical,
    effectiveTaskbarFontSize,
    fontVersion,
  ]);

  useLayoutEffect(() => {
    syncDomAtCurrentStateRef.current();
  }, [
    display,
    activePrimaryKey,
    isTaskbar,
    isVerticalTaskbar,
    winState.effectiveVisible,
    winState.slotWidthLogical,
    winState.slotHeightLogical,
    effectiveTaskbarFontSize,
    effectiveDesktopFontSize,
    desktopDisplayScale,
    fontVersion,
  ]);

  const clearDragHoldTimer = () => {
    if (dragHoldTimerRef.current !== null) {
      window.clearTimeout(dragHoldTimerRef.current);
      dragHoldTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (!winState.isDragging) {
      clearDragHoldTimer();
      desktopDragStartRef.current.active = false;
      setDragFrameReady(false);
    } else if (!dragFrameReady && dragHoldTimerRef.current === null) {
      dragHoldTimerRef.current = window.setTimeout(() => {
        dragHoldTimerRef.current = null;
        setDragFrameReady(true);
      }, 100);
    }
    return () => clearDragHoldTimer();
  }, [winState.isDragging, dragFrameReady]);

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || winState.locked) return;
    if ((e.target as HTMLElement).closest("button")) return;

    if (!isTaskbar) {
      clearDragHoldTimer();
      desktopDragStartRef.current = { active: true, x: e.screenX, y: e.screenY };
      setDragFrameReady(false);
      dragHoldTimerRef.current = window.setTimeout(() => {
        dragHoldTimerRef.current = null;
        if (desktopDragStartRef.current.active) {
          setDragFrameReady(true);
        }
      }, 100);
      invoke("start_lyric_window_drag", {
        dragBoxWidth,
        dragBoxHeight,
      }).catch(() => {});
      return;
    }

    e.currentTarget.setPointerCapture(e.pointerId);
    dragOriginRef.current = {
      active: true,
      pulledOut: false,
      startScreenX: e.screenX,
      startScreenY: e.screenY,
    };
  };

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isTaskbar) {
      const ds = desktopDragStartRef.current;
      if (ds.active && !dragFrameReady && Math.hypot(e.screenX - ds.x, e.screenY - ds.y) >= 3) {
        clearDragHoldTimer();
        setDragFrameReady(true);
      }
      return;
    }
    const drag = dragOriginRef.current;
    if (!drag.active || drag.pulledOut || winState.locked) return;

    const dx = e.screenX - drag.startScreenX;
    const dy = e.screenY - drag.startScreenY;
    if (Math.hypot(dx, dy) > 36) {
      drag.pulledOut = true;
      drag.active = false;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // 忽略释放捕获异常
      }
      invoke("pull_out_to_desktop_lyric", {
        cursorScreenX: e.screenX,
        cursorScreenY: e.screenY,
      }).catch(() => {});
    }
  };

  const handleStagePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isTaskbar) {
      clearDragHoldTimer();
      desktopDragStartRef.current.active = false;
      setDragFrameReady(false);
      invoke("finish_lyric_window_drag", { fromCancel: false }).catch(() => {});
      return;
    }
    dragOriginRef.current.active = false;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // 忽略释放捕获异常
    }
  };

  const handleStagePointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isTaskbar) {
      // 失焦或窗口切换时 WebView2 可能误发 pointercancel；透传 fromCancel=true，由后端按物理左键状态兜底判定
      invoke("finish_lyric_window_drag", { fromCancel: true }).catch(() => {});
      return;
    }
    dragOriginRef.current.active = false;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // 忽略释放捕获异常
    }
  };

  const dragBoxWidth = useMemo(() => {
    if (isTaskbar) return 264;
    let primaryW = 0;
    let secondaryW = 0;
    if (display.base.mode === "line") {
      primaryW = measureLyricTextWidth(currentText, {
        fontFamily: LYRIC_SERIF_FONT_FAMILY,
        fontSize: effectiveDesktopFontSize,
        fontWeight: "bold",
        letterSpacingEm: 0.025,
      });
      if (secondaryText) {
        secondaryW = measureLyricTextWidth(secondaryText, {
          fontFamily: LYRIC_SERIF_FONT_FAMILY,
          fontSize: Math.max(12, Math.round(effectiveDesktopFontSize * 0.68)),
          fontWeight: "500",
          letterSpacingEm: 0.025,
        });
      }
    } else {
      primaryW = measureLyricTextWidth(fallbackIdleLabel, {
        fontFamily: LYRIC_SERIF_FONT_FAMILY,
        fontSize: Math.max(15, effectiveDesktopFontSize - 2),
        fontWeight: "600",
        letterSpacingEm: 0.025,
      });
      if (fallbackIdleSub) {
        secondaryW = measureLyricTextWidth(fallbackIdleSub, {
          fontFamily: LYRIC_SERIF_FONT_FAMILY,
          fontSize: Math.max(12, Math.round(effectiveDesktopFontSize * 0.62)),
          fontWeight: "500",
          letterSpacingEm: 0.025,
        });
      }
    }
    const maxContentW = Math.max(primaryW, secondaryW);
    return Math.min(
      Math.round(720 * desktopDisplayScale),
      Math.max(
        Math.round(240 * desktopDisplayScale),
        Math.ceil(maxContentW) + Math.round(64 * desktopDisplayScale)
      )
    );
  }, [
    isTaskbar,
    display.base.mode,
    currentText,
    secondaryText,
    fallbackIdleLabel,
    fallbackIdleSub,
    effectiveDesktopFontSize,
    desktopDisplayScale,
    fontVersion,
  ]);

  const dragBoxHeight = Math.min(
    Math.round(108 * desktopDisplayScale),
    Math.max(
      Math.round(66 * desktopDisplayScale),
      Math.round(effectiveDesktopFontSize * 2.25 + 24 * desktopDisplayScale)
    )
  );

  if (!isWindowStateReady) {
    return <div className="w-screen h-screen bg-transparent pointer-events-none" />;
  }

  const isSnapReady = winState.isDragging && winState.dragSnapStage === "ready";
  const showDragBox = !isTaskbar && !winState.locked && winState.isDragging && dragFrameReady;
  const desktopBoxWidth = getDesktopBoxWidth();
  const desktopSecondaryFontSize = Math.max(
    12,
    Math.round(effectiveDesktopFontSize * 0.68)
  );
  const isSecondaryOverflow =
    !isTaskbar &&
    Boolean(secondaryText) &&
    measureLyricTextWidth(secondaryText, {
      fontFamily: LYRIC_SERIF_FONT_FAMILY,
      fontSize: desktopSecondaryFontSize,
      fontWeight: "500",
      letterSpacingEm: 0.025,
    }) > desktopBoxWidth;
  const secondaryFadeMask =
    "linear-gradient(90deg, transparent 0%, #000 16px, #000 calc(100% - 16px), transparent 100%)";
  const desktopHasSecondary = Boolean(secondaryText);
  const cascadePrimaryY = desktopHasSecondary
    ? -Math.round(effectiveDesktopFontSize * 0.54 + 4 * desktopDisplayScale)
    : 0;
  const cascadeSecondaryY = Math.round(
    effectiveDesktopFontSize * 0.68 + 4 * desktopDisplayScale
  );

  const edgeOffset =
    winState.taskbarEdge === "top"
      ? { x: 0, y: -12 }
      : winState.taskbarEdge === "left"
      ? { x: -12, y: 0 }
      : winState.taskbarEdge === "right"
      ? { x: 12, y: 0 }
      : { x: 0, y: 12 };

  const cascadeStageItems =
    display.base.mode === "line" && !isTranslationMode
      ? [
          {
            kind: "line" as const,
            key: `desk-cascade-${cascadeEpoch}-${display.base.lineIndex}`,
            text: currentText,
            isJa: isJaPrimary,
            isPrimary: true,
            targetY: cascadePrimaryY,
            isBilingualPrimary: false,
          },
          ...(secondaryText && display.base.nextLineIndex >= 0
            ? [
                {
                  kind: "line" as const,
                  key: `desk-cascade-${cascadeEpoch}-${display.base.nextLineIndex}`,
                  text: secondaryText,
                  isJa: isJaSecondary,
                  isPrimary: false,
                  targetY: cascadeSecondaryY,
                  isBilingualPrimary: false,
                },
              ]
            : []),
        ]
      : display.base.mode === "line"
      ? [
          {
            kind: "line" as const,
            key: `desk-cascade-${cascadeEpoch}-${display.base.lineIndex}`,
            text: currentText,
            isJa: isJaPrimary,
            isPrimary: true,
            targetY: cascadePrimaryY,
            isBilingualPrimary: true,
          },
          ...(secondaryText
            ? [
                {
                  kind: "trans" as const,
                  key: `desk-trans-${trackId ?? "idle"}-${display.base.lineIndex}`,
                  text: secondaryText,
                  isJa: isJaSecondary,
                  targetY: cascadeSecondaryY,
                },
              ]
            : []),
        ]
      : [];

  return (
    <div
      className="w-screen h-screen overflow-hidden bg-transparent select-none flex flex-col justify-center"
      style={
        {
          "--ambient-hue": String(ambientHue),
          "--ambient-sat": String(ambientSat),
          "--lyric-glow-rgb": desktopLyricGlowRgb,
        } as React.CSSProperties
      }
    >
      <div
        ref={stageContainerRef}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerCancel}
        className={`w-full h-full relative flex flex-col items-center justify-center ${
          winState.locked
            ? "pointer-events-none"
            : "pointer-events-auto cursor-grab active:cursor-grabbing"
        }`}
      >
        {/* 桌面未锁定时铺设 0.004 Alpha 命中层，防止透明区域点击穿透到底层窗口 */}
        {!isTaskbar &&
          !winState.locked &&
          winState.effectiveVisible &&
          !winState.visibilityExiting && (
          <div
            aria-hidden="true"
            className="absolute inset-0 flex items-center justify-center pointer-events-none z-0"
          >
            <div
              className="pointer-events-auto rounded-2xl"
              style={{
                width: `${Math.max(216, dragBoxWidth)}px`,
                height: `${dragBoxHeight}px`,
                backgroundColor: "rgba(0, 0, 0, 0.004)",
              }}
            />
          </div>
        )}

        {/* 外层静态居中容器，避免居中 transform 被内层 Framer Motion 动画覆写 */}
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-0">
          <AnimatePresence>
            {showDragBox && (
              <motion.div
                key="desktop-drag-compact-frame"
                initial={{ opacity: 0, scale: 0.94 }}
                animate={{
                  opacity:
                    winState.snapDocking || winState.modeSwitching || winState.visibilityExiting
                      ? 0
                      : 1,
                  scale: winState.snapDocking ? 0.78 : isSnapReady ? 0.90 : 1,
                  width: dragBoxWidth,
                }}
                exit={{
                  opacity: 0,
                  scale: 0.95,
                  transition: { duration: 0.14, ease: "easeOut" },
                }}
                transition={{
                  opacity: { duration: 0.14, ease: "easeOut" },
                  scale: { type: "spring", stiffness: 420, damping: 28 },
                  width: { type: "spring", stiffness: 380, damping: 32 },
                }}
                className="relative rounded-2xl pointer-events-none overflow-hidden transform-gpu"
                style={{
                  height: `${dragBoxHeight}px`,
                  background: isSnapReady
                    ? "rgba(15, 23, 42, 0.34)"
                    : "rgba(15, 23, 42, 0.24)",
                  border: isSnapReady
                    ? `1px solid rgba(${desktopLyricGlowRgb}, 0.58)`
                    : "1px solid rgba(255, 255, 255, 0.24)",
                  boxShadow: isSnapReady
                    ? `0 0 22px -2px rgba(${desktopLyricGlowRgb}, 0.30), 0 8px 24px -6px rgba(15, 23, 42, 0.28)`
                    : "0 8px 24px -6px rgba(15, 23, 42, 0.20)",
                }}
              >
                {isSnapReady && (
                  <div
                    className="absolute pointer-events-none"
                    style={
                      winState.taskbarEdge === "top"
                        ? {
                            top: 0,
                            left: "12%",
                            right: "12%",
                            height: "2.5px",
                            background: `linear-gradient(90deg, transparent, rgba(${desktopLyricGlowRgb}, 0.95), transparent)`,
                          }
                        : winState.taskbarEdge === "left"
                        ? {
                            left: 0,
                            top: "12%",
                            bottom: "12%",
                            width: "2.5px",
                            background: `linear-gradient(180deg, transparent, rgba(${desktopLyricGlowRgb}, 0.95), transparent)`,
                          }
                        : winState.taskbarEdge === "right"
                        ? {
                            right: 0,
                            top: "12%",
                            bottom: "12%",
                            width: "2.5px",
                            background: `linear-gradient(180deg, transparent, rgba(${desktopLyricGlowRgb}, 0.95), transparent)`,
                          }
                        : {
                            bottom: 0,
                            left: "12%",
                            right: "12%",
                            height: "2.5px",
                            background: `linear-gradient(90deg, transparent, rgba(${desktopLyricGlowRgb}, 0.95), transparent)`,
                          }
                    }
                  />
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        <AnimatePresence mode="wait">
          {winState.effectiveVisible ? (
            isTaskbar ? (
              <motion.div
                key="lyric-stage-taskbar"
                initial={{
                  opacity: 0,
                  x: edgeOffset.x,
                  y: edgeOffset.y,
                  scale: 0.92,
                }}
                animate={
                  winState.visibilityExiting
                    ? {
                        opacity: 0,
                        x: edgeOffset.x,
                        y: edgeOffset.y,
                        scale: 0.92,
                      }
                    : winState.slotTransitioning || winState.modeSwitching
                    ? {
                        opacity: 0,
                        x: -edgeOffset.x * 0.6,
                        y: -edgeOffset.y * 0.6,
                        scale: 0.9,
                      }
                    : { opacity: 1, x: 0, y: 0, scale: 1 }
                }
                exit={{
                  opacity: 0,
                  transition: { duration: 0.01 },
                }}
                transition={
                  winState.visibilityExiting
                    ? { duration: 0.14, delay: exitWithToolbarDelay, ease: MICRO_EASE }
                    : winState.slotTransitioning || winState.modeSwitching
                    ? { duration: 0.13, ease: MICRO_EASE }
                    : { type: "spring", stiffness: 420, damping: 30, mass: 0.75 }
                }
                className={`relative z-10 w-full h-full flex items-center justify-center overflow-hidden transform-gpu ${
                  isVerticalTaskbar ? "flex-col py-2.5 px-1" : "px-2.5"
                }`}
              >
                <div className="relative w-full h-full">
                  <AnimatePresence initial={false}>
                    {display.base.mode === "line" ? (
                      <motion.div
                        key={activePrimaryKey}
                        initial={{
                          opacity: 0,
                          x: isVerticalTaskbar ? 12 : 0,
                          y: isVerticalTaskbar ? 0 : 12,
                          scale: 0.95,
                        }}
                        animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
                        exit={{
                          opacity: 0,
                          x: isVerticalTaskbar ? -12 : 0,
                          y: isVerticalTaskbar ? 0 : -12,
                          scale: 0.95,
                          transition: { duration: 0.2, ease: MICRO_EASE },
                        }}
                        transition={LYRIC_SPRING}
                        className="absolute inset-0 flex items-center justify-center pointer-events-none"
                      >
                        <DualLayerKaraokeLine
                          text={currentText}
                          fontSize={effectiveTaskbarFontSize}
                          fontWeight={700}
                          baseColor={baseTextColor}
                          baseShadow={baseTextShadow}
                          highlightColor={highlightTextColor}
                          highlightShadow={highlightTextShadow}
                          vertical={isVerticalTaskbar}
                          isJa={isJaPrimary}
                          isPrimary={true}
                          maxBoxWidth={getTaskbarTextBoxLength()}
                          overflowPx={overflowPx}
                          fadePx={12}
                          highlightRef={getHighlightRef(activePrimaryKey)}
                          trackRef={getTrackRef(activePrimaryKey)}
                        />
                      </motion.div>
                    ) : (
                      <motion.div
                        key={`tb-idle-${currentTrack?.id ?? "idle"}-${fallbackIdleLabel}`}
                        initial={{
                          opacity: 0,
                          x: isVerticalTaskbar ? 12 : 0,
                          y: isVerticalTaskbar ? 0 : 12,
                          scale: 0.95,
                        }}
                        animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
                        exit={{
                          opacity: 0,
                          x: isVerticalTaskbar ? -12 : 0,
                          y: isVerticalTaskbar ? 0 : -12,
                          scale: 0.95,
                          transition: { duration: 0.2, ease: MICRO_EASE },
                        }}
                        transition={LYRIC_SPRING}
                        className="absolute inset-0 flex items-center justify-center max-w-full max-h-full pointer-events-none"
                      >
                        <span
                          className={`font-serif font-semibold tracking-wide whitespace-nowrap leading-tight truncate ${
                            isVerticalTaskbar ? "max-h-full" : "max-w-full"
                          }`}
                          style={{
                            fontSize: `${Math.max(12, effectiveTaskbarFontSize - 1)}px`,
                            color: mutedEmptyColor,
                            textShadow: baseTextShadow,
                            ...(isVerticalTaskbar
                              ? {
                                  writingMode: "vertical-rl",
                                  textOrientation: "mixed",
                                }
                              : {}),
                          }}
                        >
                          {fallbackIdleLabel}
                        </span>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </motion.div>
            ) : (
              <motion.div
                key="lyric-stage-desktop"
                initial={{ opacity: 0, y: 16, scale: 0.88 }}
                animate={
                  winState.visibilityExiting
                    ? {
                        opacity: 0,
                        x: 0,
                        y: 14,
                        scale: 0.88,
                      }
                    : winState.snapDocking || winState.modeSwitching
                    ? {
                        opacity: 0,
                        x: edgeOffset.x,
                        y: edgeOffset.y,
                        scale: 0.82,
                      }
                    : isSnapReady
                    ? { opacity: 1, x: 0, y: 0, scale: 0.92 }
                    : { opacity: 1, x: 0, y: 0, scale: 1 }
                }
                exit={{
                  opacity: 0,
                  transition: { duration: 0.01 },
                }}
                transition={
                  winState.visibilityExiting
                    ? { duration: 0.14, delay: exitWithToolbarDelay, ease: MICRO_EASE }
                    : winState.snapDocking || winState.modeSwitching
                    ? { duration: 0.14, ease: MICRO_EASE }
                    : { type: "spring", stiffness: 380, damping: 28, mass: 0.8 }
                }
                style={{
                  paddingLeft: `${Math.round(28 * desktopDisplayScale)}px`,
                  paddingRight: `${Math.round(28 * desktopDisplayScale)}px`,
                }}
                className="relative z-10 w-full h-full flex flex-col items-center justify-center transform-gpu"
              >
                <div className="relative w-full h-full">
                  <AnimatePresence initial={false}>
                    {display.base.mode === "line" ? (
                      /* 主行与预告行共享同一 AnimatePresence，保证提档复用 key 时执行位移升格 */
                      <motion.div
                        key="desk-cascade-stage"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0, transition: { duration: 0.16, ease: "easeOut" } }}
                        transition={{ duration: 0.2, ease: MICRO_EASE }}
                        className="absolute inset-0 flex items-center justify-center pointer-events-none"
                      >
                        <AnimatePresence initial={false}>
                          {cascadeStageItems.map((item) => {
                            if (item.kind === "trans") {
                              return (
                                <motion.div
                                  key={item.key}
                                  initial={{ opacity: 0, y: item.targetY + 12, scale: 0.98 }}
                                  animate={{ opacity: 1, y: item.targetY, scale: 1 }}
                                  exit={{
                                    opacity: 0,
                                    y: item.targetY - 12,
                                    scale: 0.97,
                                    transition: { duration: 0.2, ease: MICRO_EASE },
                                  }}
                                  transition={LYRIC_SPRING}
                                  style={{ transformOrigin: "center center" }}
                                  className="absolute inset-x-0 flex justify-center pointer-events-none"
                                >
                                  <div
                                    className={`flex justify-center max-w-full ${
                                      isSecondaryOverflow
                                        ? "overflow-hidden py-1.5 -my-1.5"
                                        : "overflow-visible"
                                    }`}
                                    style={{
                                      maxWidth: `${desktopBoxWidth}px`,
                                      ...(isSecondaryOverflow
                                        ? {
                                            maskImage: secondaryFadeMask,
                                            WebkitMaskImage: secondaryFadeMask,
                                          }
                                        : {}),
                                    }}
                                  >
                                    <span
                                      lang={item.isJa ? "ja" : "zh-CN"}
                                      className="font-serif font-medium tracking-wide whitespace-nowrap leading-tight"
                                      style={{
                                        fontSize: `${desktopSecondaryFontSize}px`,
                                        color: secondaryTextColor,
                                        textShadow: DESKTOP_SUB_OPTICAL_SHADOW,
                                      }}
                                    >
                                      {item.text}
                                    </span>
                                  </div>
                                </motion.div>
                              );
                            }

                            return (
                              <motion.div
                                key={item.key}
                                initial={
                                  item.isPrimary
                                    ? item.isBilingualPrimary
                                      ? { opacity: 0, y: item.targetY + 14, scale: 0.96 }
                                      : { opacity: 0, y: item.targetY + 18, scale: 0.92 }
                                    : { opacity: 0, y: item.targetY + 16, scale: 0.62 }
                                }
                                animate={{
                                  opacity: item.isPrimary ? 1 : 0.84,
                                  y: item.targetY,
                                  scale: item.isPrimary ? 1 : 0.68,
                                }}
                                exit={{
                                  opacity: 0,
                                  y: item.targetY - 20,
                                  scale: item.isPrimary ? 0.92 : 0.62,
                                  transition: { duration: 0.22, ease: MICRO_EASE },
                                }}
                                transition={LYRIC_SPRING}
                                style={{ transformOrigin: "center center" }}
                                className="absolute inset-x-0 flex justify-center pointer-events-none"
                              >
                                <DualLayerKaraokeLine
                                  text={item.text}
                                  fontSize={effectiveDesktopFontSize}
                                  fontWeight={item.isPrimary ? 700 : 500}
                                  baseColor={item.isPrimary ? baseTextColor : secondaryTextColor}
                                  baseShadow={
                                    item.isPrimary
                                      ? DESKTOP_OPTICAL_SHADOW
                                      : DESKTOP_SUB_OPTICAL_SHADOW
                                  }
                                  highlightColor={highlightTextColor}
                                  highlightShadow={highlightTextShadow}
                                  isJa={item.isJa}
                                  isPrimary={item.isPrimary}
                                  maxBoxWidth={desktopBoxWidth}
                                  overflowPx={item.isPrimary ? overflowPx : 0}
                                  secondaryFadeOverflow={!item.isPrimary && isSecondaryOverflow}
                                  fadePx={18}
                                  highlightRef={getHighlightRef(item.key)}
                                  trackRef={getTrackRef(item.key)}
                                />
                              </motion.div>
                            );
                          })}
                        </AnimatePresence>
                      </motion.div>
                    ) : (
                      <motion.div
                        key={`desk-idle-${currentTrack?.id ?? "idle"}-${fallbackIdleLabel}`}
                        initial={{ opacity: 0, y: 10, scale: 0.98 }}
                        animate={{ opacity: 1, y: 0, scale: 1 }}
                        exit={{
                          opacity: 0,
                          y: -10,
                          scale: 0.98,
                          transition: { duration: 0.2, ease: MICRO_EASE },
                        }}
                        transition={LYRIC_SPRING}
                        className="absolute inset-0 flex flex-col items-center justify-center gap-1 max-w-full pointer-events-none"
                      >
                        <span
                          className="font-serif font-semibold tracking-wide whitespace-nowrap leading-tight truncate max-w-full"
                          style={{
                            fontSize: `${Math.max(15, effectiveDesktopFontSize - 1)}px`,
                            color: mutedEmptyColor,
                            textShadow: DESKTOP_OPTICAL_SHADOW,
                          }}
                        >
                          {fallbackIdleLabel}
                        </span>
                        {fallbackIdleSub && (
                          <span
                            className="font-serif italic tracking-wide whitespace-nowrap leading-tight truncate max-w-full"
                            style={{
                              fontSize: `${Math.max(12, Math.round(effectiveDesktopFontSize * 0.62))}px`,
                              color: secondaryTextColor,
                              textShadow: DESKTOP_SUB_OPTICAL_SHADOW,
                            }}
                          >
                            {fallbackIdleSub}
                          </span>
                        )}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </motion.div>
            )
          ) : null}
        </AnimatePresence>
      </div>
    </div>
  );
};
