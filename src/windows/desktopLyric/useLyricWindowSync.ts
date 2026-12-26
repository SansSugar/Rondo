import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { usePlayerStore } from "../../stores/usePlayerStore";
import { realtimeBus } from "../../stores/realtimeBus";
import { useLibraryStore } from "../../stores/useLibraryStore";
import { useSettingsStore } from "../../stores/useSettingsStore";
import { AppConfig } from "../../types/settings";
import {
  DEFAULT_LYRIC_WINDOW_STATE,
  LyricPlaybackStatePayload,
  LyricWindowState,
} from "../../types/lyric";
import { DEFAULT_AMBIENT_PALETTE } from "../../utils/colorPaletteCore";
import { boostNativeFrameRate } from "../../utils/framePacer";
import {
  subscribeLyricModelRoles,
  subscribeVocalCurve,
} from "../../utils/lyricUtils";
import {
  clearLyricMeasureCache,
  LYRIC_SERIF_FONT_FAMILY,
  LyricMeasureOptions,
} from "../../utils/lyricWrap";
import { getStoredIdlePoeticTheme, IdlePoeticTheme } from "../../utils/poetryQuotes";
import {
  applyGpuDualLayerSweep,
  applySweepDom,
  buildDisplayKey,
  computeLineSweepProgress,
  computeRenderDisplay,
  ResolvedRenderDisplay,
} from "./lyricDisplayEngine";

export type { ResolvedRenderDisplay } from "./lyricDisplayEngine";

/**
 * 双栖歌词窗口同步与 60fps 遮罩直写 Hook：
 * - 统一消费主窗口广播的配色/空闲主题，零冗余 Worker 解码
 * - 通过 ResizeObserver 缓存舞台逻辑跨度，60fps 回调内零 DOM 布局读取
 * - 维护 [validFromMs, validUntilMs) 有效时间区间与 effectiveVisible 门控，单句内 0 次折行重算
 */
export function useLyricWindowSync(
  stageContainerRef: React.RefObject<HTMLDivElement | null>,
  locale: string
) {
  const durationMs = usePlayerStore((s) => s.durationMs);
  const initStream = usePlayerStore((s) => s.initStream);

  const currentTrack = useLibraryStore((s) => s.currentTrack);
  const currentLyrics = useLibraryStore((s) => s.currentLyrics);
  const syncFromSnapshot = useLibraryStore((s) => s.syncFromSnapshot);

  const taskbarLyricFontSize = useSettingsStore((s) => s.taskbarLyricFontSize);
  const desktopLyricFontSize = useSettingsStore((s) => s.desktopLyricFontSize);
  const applyBackendLyricState = useSettingsStore((s) => s.applyBackendLyricState);

  const [winState, setWinState] = useState<LyricWindowState>(DEFAULT_LYRIC_WINDOW_STATE);
  const [isWindowStateReady, setIsWindowStateReady] = useState<boolean>(false);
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
  const [desktopLyricColor, setDesktopLyricColor] = useState<string>(
    DEFAULT_AMBIENT_PALETTE.desktopLyricColor
  );
  const [desktopLyricGlowRgb, setDesktopLyricGlowRgb] = useState<string>(
    DEFAULT_AMBIENT_PALETTE.desktopLyricGlowRgb
  );

  // 通过 ResizeObserver 缓存容器尺寸，消除 60fps 回调内读取 clientWidth/clientHeight 诱发的强制重排
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const stageSizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });

  useLayoutEffect(() => {
    const el = stageContainerRef.current;
    if (!el) return;
    const syncSize = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (stageSizeRef.current.w !== w || stageSizeRef.current.h !== h) {
        stageSizeRef.current = { w, h };
        setStageSize({ w, h });
      }
    };
    syncSize();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(syncSize);
      observer.observe(el);
    }
    window.addEventListener("resize", syncSize);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", syncSize);
    };
  }, [stageContainerRef, isWindowStateReady]);

  const isTaskbar = winState.effectiveMode === "taskbar";
  const isVerticalTaskbar =
    isTaskbar && (winState.taskbarEdge === "left" || winState.taskbarEdge === "right");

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

  const desktopBoxWidth = (() => {
    const baseW =
      stageSize.w > 120
        ? stageSize.w
        : winState.slotWidthLogical || Math.round(760 * desktopDisplayScale);
    return Math.max(200, baseW - Math.round(56 * desktopDisplayScale));
  })();

  const taskbarTextBoxLength = (() => {
    if (isVerticalTaskbar) {
      const baseH =
        stageSize.h > 40 ? stageSize.h : winState.slotHeightLogical || winState.slotWidthLogical;
      return Math.max(80, baseH - 20);
    }
    const baseW = stageSize.w > 40 ? stageSize.w : winState.slotWidthLogical;
    return Math.max(80, baseW - 20);
  })();

  const taskbarTextBoxLengthRef = useRef<number>(taskbarTextBoxLength);
  taskbarTextBoxLengthRef.current = taskbarTextBoxLength;
  const desktopBoxWidthRef = useRef<number>(desktopBoxWidth);
  desktopBoxWidthRef.current = desktopBoxWidth;

  const [display, setDisplay] = useState<ResolvedRenderDisplay>(() =>
    computeRenderDisplay(
      currentLyrics,
      realtimeBus.positionMs,
      durationMs,
      isTaskbar,
      taskbarTextBoxLength,
      taskbarMeasureFont,
      currentTrack
    )
  );
  const [overflowPx, setOverflowPx] = useState<number>(0);
  const [fontVersion, setFontVersion] = useState(0);
  const [modelRolesVersion, setModelRolesVersion] = useState(0);

  useEffect(() => {
    const unsubMeta = subscribeLyricModelRoles(() => {
      setModelRolesVersion((v) => v + 1);
    });
    const unsubVocal = subscribeVocalCurve(() => {
      setModelRolesVersion((v) => v + 1);
    });
    return () => {
      unsubMeta();
      unsubVocal();
    };
  }, []);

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

  const highlightRefsMap = useRef<Map<string, HTMLSpanElement>>(new Map());
  const trackRefsMap = useRef<Map<string, HTMLSpanElement>>(new Map());
  const highlightRefCallbacks = useRef<Map<string, (el: HTMLSpanElement | null) => void>>(new Map());
  const trackRefCallbacks = useRef<Map<string, (el: HTMLSpanElement | null) => void>>(new Map());
  const overflowPxRef = useRef<number>(0);
  const primarySpanPxRef = useRef<number>(0);
  const syncDomAtCurrentStateRef = useRef<() => void>(() => {});
  // 同句内记录已渲染进度，避免后台人声曲线中途到达时桌面/任务栏歌词一帧瞬移
  const sweepSmoothRef = useRef<{
    segKey: string;
    hasMap: boolean;
    renderedProg: number;
    catchingUp: boolean;
    lastAt: number;
  }>({ segKey: "", hasMap: false, renderedProg: 0, catchingUp: false, lastAt: 0 });

  const trackId = currentTrack?.id ?? null;
  const isTranslationMode = display.base.secondaryIsTranslation;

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

    const nextEpoch = isSeamlessPromote || isSameLineUpdate ? prev.epoch : prev.epoch + 1;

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

  useEffect(() => {
    let unlistenWinState: (() => void) | undefined;
    let unlistenIdleTheme: (() => void) | undefined;
    let unlistenPlayback: (() => void) | undefined;
    let active = true;

    void initStream();
    void syncFromSnapshot({ skipCover: true });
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
        const hadToolbar = prev.hoverActive || now - lastToolbarActiveAtRef.current < 160;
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
      if (event.payload.desktopLyricColor) setDesktopLyricColor(event.payload.desktopLyricColor);
      if (event.payload.desktopLyricGlowRgb) {
        setDesktopLyricGlowRgb(event.payload.desktopLyricGlowRgb);
      }
      if (typeof event.payload.ambientHue === "number") setAmbientHue(event.payload.ambientHue);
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

  useEffect(() => {
    if (winState.effectiveVisible) {
      void syncFromSnapshot({ skipCover: true });
      emit("lyric://request-playback-state").catch(() => {});
    }
  }, [winState.effectiveVisible, syncFromSnapshot]);

  const displayKeyRef = useRef<string>(buildDisplayKey(display));
  const validRangeRef = useRef<{ from: number; until: number; dur: number }>({
    from: display.validFromMs,
    until: display.validUntilMs,
    dur: durationMs,
  });

  useLayoutEffect(() => {
    const dur = realtimeBus.durationMs || usePlayerStore.getState().durationMs;
    const next = computeRenderDisplay(
      currentLyrics,
      realtimeBus.positionMs,
      dur,
      isTaskbar,
      taskbarTextBoxLengthRef.current,
      taskbarMeasureFont,
      currentTrack
    );
    validRangeRef.current = { from: next.validFromMs, until: next.validUntilMs, dur };
    const nextKey = buildDisplayKey(next);
    if (nextKey !== displayKeyRef.current) {
      displayKeyRef.current = nextKey;
      latestRenderRef.current.display = next;
      setDisplay(next);
    }
  }, [
    currentLyrics,
    currentTrack,
    isTaskbar,
    isVerticalTaskbar,
    taskbarTextBoxLength,
    winState.effectiveVisible,
    effectiveTaskbarFontSize,
    fontVersion,
    modelRolesVersion,
    taskbarMeasureFont,
  ]);

  const resolveSmoothedSweepProg = (d: ResolvedRenderDisplay, posMs: number, now: number): number => {
    const targetProg = computeLineSweepProgress(d, posMs);
    const segKey = `${d.base.lineIndex}:${d.segmentIndex}:${d.primaryText}`;
    const hasMap = Boolean(d.sweepMap);
    const st = sweepSmoothRef.current;

    if (st.segKey !== segKey || !realtimeBus.isPlaying) {
      st.segKey = segKey;
      st.hasMap = hasMap;
      st.renderedProg = targetProg;
      st.catchingUp = false;
      st.lastAt = now;
      return targetProg;
    }

    // 同一句内从无 sweepMap 升级为有 sweepMap 且目标明显超前：启动平滑追赶
    if (!st.hasMap && hasMap && targetProg - st.renderedProg > 3) {
      st.catchingUp = true;
    }
    st.hasMap = hasMap;

    const dt = Math.max(16, Math.min(120, now - st.lastAt));
    st.lastAt = now;

    if (st.catchingUp) {
      if (targetProg <= st.renderedProg || targetProg - st.renderedProg <= 0.8) {
        st.renderedProg = targetProg;
        st.catchingUp = false;
      } else {
        const alpha = 1 - Math.exp(-dt / 75);
        st.renderedProg = Math.min(targetProg, st.renderedProg + (targetProg - st.renderedProg) * alpha);
      }
      return st.renderedProg;
    }

    st.renderedProg = targetProg;
    return targetProg;
  };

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
    const prog = resolveSmoothedSweepProg(d, posMs, performance.now());

    if (!trackEl) {
      applyGpuDualLayerSweep(highlightEl, prog, primarySpanPxRef.current, inVertical);
      if (overflowPxRef.current !== 0) {
        overflowPxRef.current = 0;
        setOverflowPx(0);
      }
      return;
    }

    const measuredSpan = inVertical ? trackEl.scrollHeight : trackEl.scrollWidth;
    primarySpanPxRef.current = measuredSpan;

    const over = inTaskbar
      ? Math.max(0, Math.ceil(measuredSpan - taskbarTextBoxLengthRef.current))
      : Math.max(0, Math.ceil(measuredSpan - desktopBoxWidthRef.current));

    if (over !== overflowPxRef.current) {
      overflowPxRef.current = over;
      setOverflowPx(over);
    }

    applySweepDom(highlightEl, trackEl, prog, over, inTaskbar, inVertical, measuredSpan);
  };

  // 60fps 进度订阅：隐藏保活期直接跳过；落在当前行/分段有效区间内时仅执行纯 GPU 滑窗位移
  useEffect(() => {
    const applySweepAt = (posMs: number, now: number) => {
      const {
        display: d,
        isTaskbar: inTaskbar,
        isVerticalTaskbar: inVertical,
        activePrimaryKey: keyNow,
      } = latestRenderRef.current;
      if (d.base.mode !== "line" || !keyNow) return;

      const prog = resolveSmoothedSweepProg(d, posMs, now);
      applySweepDom(
        highlightRefsMap.current.get(keyNow) ?? null,
        trackRefsMap.current.get(keyNow) ?? null,
        prog,
        overflowPxRef.current,
        inTaskbar,
        inVertical,
        primarySpanPxRef.current
      );
    };

    let lastTickPos = realtimeBus.positionMs;
    let lastTickDur = realtimeBus.durationMs || usePlayerStore.getState().durationMs;
    let lastSweepWriteAt = 0;
    const LYRIC_SWEEP_MIN_INTERVAL_MS = 32; // ~30Hz 遮罩推进，肉眼平滑且将透明副窗 Paint/Swap 减半

    if (latestWinStateRef.current.effectiveVisible) {
      const now = performance.now();
      applySweepAt(lastTickPos, now);
      lastSweepWriteAt = now;
    }

    const unsub = realtimeBus.subscribe((state) => {
      if (!latestWinStateRef.current.effectiveVisible) {
        return;
      }
      if (state.positionMs === lastTickPos && state.durationMs === lastTickDur && !sweepSmoothRef.current.catchingUp) {
        return;
      }
      lastTickPos = state.positionMs;
      lastTickDur = state.durationMs;

      const vr = validRangeRef.current;
      let rangeSwitched = false;
      if (
        state.durationMs !== vr.dur ||
        state.positionMs < vr.from ||
        state.positionMs >= vr.until
      ) {
        rangeSwitched = true;
        const next = computeRenderDisplay(
          currentLyrics,
          state.positionMs,
          state.durationMs,
          isTaskbar,
          taskbarTextBoxLengthRef.current,
          taskbarMeasureFont,
          currentTrack
        );
        validRangeRef.current = {
          from: next.validFromMs,
          until: next.validUntilMs,
          dur: state.durationMs,
        };
        const nextKey = buildDisplayKey(next);
        if (nextKey !== displayKeyRef.current) {
          displayKeyRef.current = nextKey;
          latestRenderRef.current.display = next;
          setDisplay(next);
        }
      }
      const now = performance.now();
      if (
        rangeSwitched ||
        sweepSmoothRef.current.catchingUp ||
        !state.isPlaying ||
        now - lastSweepWriteAt >= LYRIC_SWEEP_MIN_INTERVAL_MS
      ) {
        lastSweepWriteAt = now;
        applySweepAt(state.positionMs, now);
      }
    });

    return () => unsub();
  }, [currentLyrics, currentTrack, isTaskbar, taskbarMeasureFont]);

  useLayoutEffect(() => {
    if (winState.effectiveVisible) {
      boostNativeFrameRate(650);
    }
    syncDomAtCurrentStateRef.current();
  }, [
    display,
    activePrimaryKey,
    isTaskbar,
    isVerticalTaskbar,
    winState.effectiveVisible,
    desktopBoxWidth,
    taskbarTextBoxLength,
    effectiveTaskbarFontSize,
    effectiveDesktopFontSize,
    desktopDisplayScale,
    fontVersion,
  ]);

  return {
    winState,
    isWindowStateReady,
    exitWithToolbarDelay,
    currentTrack,
    idleTheme,
    ambientHue,
    ambientSat,
    desktopLyricColor,
    desktopLyricGlowRgb,
    isTaskbar,
    isVerticalTaskbar,
    desktopDisplayScale,
    effectiveDesktopFontSize,
    effectiveTaskbarFontSize,
    desktopBoxWidth,
    taskbarTextBoxLength,
    display,
    overflowPx,
    fontVersion,
    cascadeEpoch,
    activePrimaryKey,
    getHighlightRef,
    getTrackRef,
  };
}
