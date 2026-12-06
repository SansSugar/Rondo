import React, { useState, useEffect, useRef, useCallback } from "react";
import { motion, AnimatePresence, useMotionValue, animate } from "framer-motion";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { usePlayerStore } from "../../stores/usePlayerStore";
import { realtimeBus } from "../../stores/realtimeBus";
import { useLibraryStore, getPlayModeLabel } from "../../stores/useLibraryStore";
import { useTranslation } from "../../i18n";
import { useSettingsStore } from "../../stores/useSettingsStore";
import { ProgressBar } from "./ProgressBar";
import { QuartzPod } from "./QuartzPod";
import { isWindowJustFocused } from "../../utils/windowFocusGrace";
import { useResolvedTheme } from "../../utils/theme";
import { SMALL_MENU_DEFAULT_WIDTH, SMALL_MENU_HEIGHT } from "../../utils/morphMotion";
import {
  ActivePopoverState,
  buildIslandBoxShadow,
  ControlIslandProps,
  DockItemId,
  MOTION_CONFIG,
} from "./island/constants";
import { MeasuredModeToastBubble } from "./island/IslandToastBubbles";
import { MorphableSmallMenuBubble } from "./island/MorphableSmallMenuBubble";
import { VolumePopoverContent } from "./island/VolumePopoverContent";
import { FloatingDragOverlay } from "./island/FloatingDragOverlay";
import { DockButtonUnit } from "./island/DockButtonUnit";
import { DockSlotItem } from "./island/DockSlotItem";
import { useDockDragReorder } from "./island/useDockDragReorder";

export type { ControlIslandProps } from "./island/constants";

/**
 * 底部主控制岛组件。
 * 集成进度条、可长按拖拽重排的功能键位、volume/more 共用形变气泡、模式提示与悬浮提示管理。
 * 若传入 `onRequestAction` 且返回 `true`，则由父级接管面板与气泡的串行协调开关。
 */
export const ControlIsland: React.FC<ControlIslandProps> = ({
  onToggleLibrary,
  onToggleEq,
  onToggleSettings,
  onAdjustLyricOffset,
  activePanel = null,
  isPanelExiting = false,
  onRequestAction,
}) => {
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const volume = usePlayerStore((s) => s.volume);
  const isMuted = usePlayerStore((s) => s.isMuted);
  const togglePlay = usePlayerStore((s) => s.togglePlay);

  const currentTrack = useLibraryStore((s) => s.currentTrack);
  const toggleFavorite = useLibraryStore((s) => s.toggleFavorite);
  const playNextTrack = useLibraryStore((s) => s.playNextTrack);
  const playPreviousTrack = useLibraryStore((s) => s.playPreviousTrack);
  const playMode = useLibraryStore((s) => s.playMode);
  const cyclePlayMode = useLibraryStore((s) => s.cyclePlayMode);
  const resolvedTheme = useResolvedTheme();
  const isDark = resolvedTheme === "dark";
  const isDarkRef = useRef(isDark);
  isDarkRef.current = isDark;

  const lyricPreferredMode = useSettingsStore((s) => s.lyricPreferredMode);
  const taskbarAutoHide = useSettingsStore((s) => s.taskbarAutoHide);
  const isDesktopModeLyric = lyricPreferredMode === "desktop" || taskbarAutoHide;

  const { t, locale } = useTranslation();

  // 光标高光层通过直写 CSS 变量与 MotionValue 驱动，避免 pointermove 触发 React 重渲染
  const islandRef = useRef<HTMLDivElement | null>(null);
  const glareRef = useRef<HTMLDivElement | null>(null);
  const glareOpacity = useMotionValue(0);
  const containerRef = useRef<HTMLDivElement | null>(null);

  // 订阅频谱数据直接更新 DOM boxShadow，脱离 React 渲染周期（变化阈值 0.02 节流）
  useEffect(() => {
    let lastPulse = -1;
    const applyShadow = (pulse: number) => {
      if (!islandRef.current) return;
      islandRef.current.style.boxShadow = buildIslandBoxShadow(isDarkRef.current, pulse);
    };
    applyShadow(0);

    const unsubscribe = realtimeBus.subscribe((state) => {
      if (!islandRef.current) return;
      if (!state.isPlaying || state.spectrumLength === 0) {
        if (lastPulse !== 0) {
          lastPulse = 0;
          applyShadow(0);
        }
        return;
      }
      const count = Math.min(20, state.spectrumLength);
      let sum = 0;
      for (let i = 0; i < count; i++) sum += state.spectrum[i] || 0;
      const energy = Math.min(sum / count, 1);
      const pulse = energy * 0.28;
      if (Math.abs(pulse - lastPulse) > 0.02) {
        lastPulse = pulse;
        applyShadow(pulse);
      }
    });

    return () => unsubscribe();
  }, [isDark]);

  const [hoverMetrics, setHoverMetrics] = useState<{ contentX: number; mouseY: number } | null>(null);
  const [playShockwaveKey, setPlayShockwaveKey] = useState<number>(0);

  const handleIslandPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!islandRef.current || !glareRef.current) return;
    const rect = islandRef.current.getBoundingClientRect();
    glareRef.current.style.setProperty("--cursor-x", `${e.clientX - rect.left}px`);
    glareRef.current.style.setProperty("--cursor-y", `${e.clientY - rect.top}px`);
    if (glareOpacity.get() < 0.99) {
      animate(glareOpacity, 1, { duration: 0.25, ease: "easeOut" });
    }
  };

  const [activePopover, setActivePopover] = useState<ActivePopoverState>(null);
  const activePopoverRef = useRef<ActivePopoverState>(null);
  activePopoverRef.current = activePopover;
  const activePopoverIdRef = useRef<"volume" | "more" | "mode" | null>(null);
  activePopoverIdRef.current = activePopover?.id ?? null;

  const smallMenuSessionCounterRef = useRef<number>(0);
  const popoverExitModeRef = useRef<"normal" | "panel-handoff">("normal");
  const smallBubbleShellRef = useRef<HTMLDivElement | null>(null);
  const volumeWheelHandlerRef = useRef<React.WheelEventHandler<HTMLDivElement> | null>(null);

  const isVolumeOpen = activePopover?.id === "volume";
  const isPodOpen = activePopover?.id === "more";
  const isModePopoverOpen = activePopover?.id === "mode";

  const pendingPanelActionRef = useRef<{
    panel: "library" | "eq" | "settings";
    executor: () => void;
    dockId: DockItemId;
    openedFromTooltip?: boolean;
  } | null>(null);

  const hoveredDockIdRef = useRef<DockItemId | null>(null);
  const [hoveredDockId, setHoveredDockId] = useState<DockItemId | null>(null);
  const slotRefs = useRef<Partial<Record<DockItemId, HTMLDivElement | null>>>({});
  const modeSlotRef = useRef<HTMLDivElement | null>(null);
  const wasDraggingRef = useRef<boolean>(false);
  const isModeHoveredRef = useRef<boolean>(false);
  const isModeJustClickedRef = useRef<boolean>(false);
  const modeAutoHideCtrlRef = useRef<{ stop: () => void } | null>(null);

  const cancelModeAutoHide = useCallback(() => {
    if (modeAutoHideCtrlRef.current) {
      modeAutoHideCtrlRef.current.stop();
      modeAutoHideCtrlRef.current = null;
    }
  }, []);

  const [hoverTooltip, setHoverTooltip] = useState<{
    id: DockItemId;
    text: string;
    instant?: boolean;
  } | null>(null);
  const hoverTooltipRef = useRef<{
    id: DockItemId;
    text: string;
    instant?: boolean;
  } | null>(null);
  hoverTooltipRef.current = hoverTooltip;
  const activePanelRef = useRef(activePanel);
  activePanelRef.current = activePanel;
  const isPanelExitingRef = useRef(isPanelExiting);
  isPanelExitingRef.current = isPanelExiting;
  const isPointerDownOnDockRef = useRef<DockItemId | null>(null);
  const tooltipTimerRef = useRef<number | null>(null);

  const [isDesktopLyricActive, setIsDesktopLyricActive] = useState(false);
  const isLiked = currentTrack?.is_favorite ?? false;

  const handleIslandPointerLeave = () => {
    animate(glareOpacity, 0, { duration: 0.3, ease: "easeOut" });
    setHoverMetrics(null);
    setHoverTooltip(null);
    cancelModeAutoHide();
    hoveredDockIdRef.current = null;
    setHoveredDockId(null);
    isModeJustClickedRef.current = false;
    isModeHoveredRef.current = false;
    setActivePopover((prev) => (prev?.id === "mode" ? null : prev));
  };

  const handleContainerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    setHoverMetrics({
      contentX: e.clientX - rect.left,
      mouseY: e.clientY - rect.top,
    });
  };

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;

    invoke<{ visible: boolean }>("get_lyric_window_state")
      .then((state) => {
        if (active) setIsDesktopLyricActive(Boolean(state?.visible));
      })
      .catch(() => {});

    listen<{ visible: boolean }>("lyric://window-state", (event) => {
      if (active && event.payload) {
        setIsDesktopLyricActive(Boolean(event.payload.visible));
      }
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });

    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  // volume/more 互切时复用 sessionId，使 React 保留同一胶囊实例以触发平滑平移与宽度插值
  const openSmallMenu = useCallback(
    (
      id: "volume" | "more",
      opts: { openedFromTooltip: boolean; openedFromPanel?: boolean }
    ) => {
      cancelModeAutoHide();
      isModeJustClickedRef.current = false;
      isModeHoveredRef.current = false;
      pendingPanelActionRef.current = null;
      popoverExitModeRef.current = "normal";
      setHoverTooltip(null);

      const prev = activePopoverRef.current;
      const sessionId =
        prev && (prev.id === "volume" || prev.id === "more")
          ? prev.sessionId
          : ++smallMenuSessionCounterRef.current;

      const next: ActivePopoverState = {
        id,
        openedFromTooltip: opts.openedFromTooltip,
        openedFromPanel: opts.openedFromPanel,
        sessionId,
      };
      activePopoverRef.current = next;
      activePopoverIdRef.current = id;
      setActivePopover(next);
    },
    [cancelModeAutoHide]
  );

  const closeSmallMenu = useCallback(
    (expectedId?: "volume" | "more", exitMode: "normal" | "panel-handoff" = "normal") => {
      pendingPanelActionRef.current = null;
      const prev = activePopoverRef.current;
      if (!prev || (prev.id !== "volume" && prev.id !== "more")) return;
      if (expectedId && prev.id !== expectedId) return;
      popoverExitModeRef.current = exitMode;
      activePopoverRef.current = null;
      activePopoverIdRef.current = null;
      setActivePopover(null);
    },
    []
  );

  const openVolumePopover = useCallback(
    (openedFromPanel = false) => {
      const fromTooltip = !openedFromPanel && hoverTooltipRef.current?.id === "volume";
      openSmallMenu("volume", { openedFromTooltip: fromTooltip, openedFromPanel });
    },
    [openSmallMenu]
  );

  const closeVolumePopover = useCallback(() => {
    closeSmallMenu("volume", "normal");
  }, [closeSmallMenu]);

  const openPodPopover = useCallback(
    (openedFromPanel = false) => {
      const fromTooltip = !openedFromPanel && hoverTooltipRef.current?.id === "more";
      openSmallMenu("more", { openedFromTooltip: fromTooltip, openedFromPanel });
    },
    [openSmallMenu]
  );

  const closePodPopover = useCallback(() => {
    closeSmallMenu("more", "normal");
  }, [closeSmallMenu]);

  useEffect(() => {
    const handleGlobalPointerDown = (e: MouseEvent | PointerEvent) => {
      // 失焦后首次点击唤醒窗口时屏蔽外部点击关闭，避免误关气泡
      if (isWindowJustFocused()) {
        return;
      }

      const target = e.target as HTMLElement;

      // 点击带协调逻辑的功能键时交由 handleItemClick 处理切换，避免此处提前关闭打断交接
      if (
        target.closest(
          "[data-dock-id='eq'], [data-dock-id='library'], [data-dock-id='settings'], [data-dock-id='volume'], [data-dock-id='more'], [data-dock-id='mode']"
        )
      ) {
        return;
      }

      if (isVolumeOpen) {
        const isInsideVol =
          !!target.closest("[data-dock-id='volume']") ||
          !!target.closest("[data-dock-popover='volume']");
        if (!isInsideVol) {
          closeVolumePopover();
        }
      }

      if (isPodOpen) {
        const isInsidePod =
          !!target.closest("[data-dock-id='more']") ||
          !!target.closest("[data-dock-popover='more']") ||
          !!target.closest("[data-dock-progress='true']");
        if (!isInsidePod) {
          closePodPopover();
        }
      }

      if (isModePopoverOpen) {
        const isInsideMode =
          !!target.closest("[data-dock-id='mode']") ||
          !!target.closest("[data-dock-popover='mode']");
        if (!isInsideMode) {
          cancelModeAutoHide();
          isModeHoveredRef.current = false;
          isModeJustClickedRef.current = false;
          setActivePopover((prev) => (prev?.id === "mode" ? null : prev));
        }
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        pendingPanelActionRef.current = null;
        if (isVolumeOpen) closeVolumePopover();
        if (isPodOpen) closePodPopover();
        if (isModePopoverOpen) {
          cancelModeAutoHide();
          isModeHoveredRef.current = false;
          isModeJustClickedRef.current = false;
          setActivePopover((prev) => (prev?.id === "mode" ? null : prev));
        }
      }
    };

    window.addEventListener("pointerdown", handleGlobalPointerDown);
    window.addEventListener("keydown", handleKeyDown);
    const handleWindowBlur = () => {
      hoveredDockIdRef.current = null;
      setHoveredDockId(null);
    };
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("pointerdown", handleGlobalPointerDown);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [isVolumeOpen, isPodOpen, isModePopoverOpen, closeVolumePopover, closePodPopover, cancelModeAutoHide]);

  const getTooltipText = useCallback(
    (id: DockItemId): string | null => {
      if (id === "favorite") {
        return isLiked ? t("dock.removeFavorite") : t("dock.addFavorite");
      }
      if (id === "volume") return t("dock.volume");
      if (id === "eq") return t("dock.eq");
      if (id === "library") return t("dock.library");
      if (id === "desktop-lyric") {
        if (isDesktopModeLyric) {
          return isDesktopLyricActive ? t("dock.closeDesktopLyric") : t("dock.openDesktopLyric");
        }
        return isDesktopLyricActive ? t("dock.closeTaskbarLyric") : t("dock.openTaskbarLyric");
      }
      if (id === "more") return t("dock.more");
      if (id === "settings") return t("dock.settings");
      return null;
    },
    [isLiked, isDesktopLyricActive, isDesktopModeLyric, t]
  );

  const getTooltipTextRef = useRef(getTooltipText);
  getTooltipTextRef.current = getTooltipText;
  const playModeRef = useRef(playMode);
  playModeRef.current = playMode;

  const draggingIdLiveRef = useRef<DockItemId | null>(null);

  const scheduleRestoreHoverTip = useCallback((id: DockItemId, delayMs = 100) => {
    if (id === "playback") return;
    if (tooltipTimerRef.current) clearTimeout(tooltipTimerRef.current);
    tooltipTimerRef.current = window.setTimeout(() => {
      tooltipTimerRef.current = null;
      if (
        activePanelRef.current ||
        isPanelExitingRef.current ||
        activePopoverIdRef.current === "volume" ||
        activePopoverIdRef.current === "more" ||
        draggingIdLiveRef.current
      ) {
        return;
      }
      const slotEl = slotRefs.current[id];
      const stillHovered =
        hoveredDockIdRef.current === id || Boolean(slotEl?.matches(":hover"));
      if (!stillHovered) return;

      if (id === "mode") {
        isModeHoveredRef.current = true;
        setHoverTooltip(null);
        const mode = playModeRef.current;
        setActivePopover((prev) =>
          prev === null ? { id: "mode", text: getPlayModeLabel(mode, locale), mode } : prev
        );
        return;
      }

      const text = getTooltipTextRef.current(id);
      if (text) {
        setHoverTooltip({ id, text });
      }
    }, delayMs);
  }, [locale]);

  // 异步状态切换完成后直接以最终文案唤醒提示，跳过旧文案到新文案的二次过渡
  const restoreTooltipWithExplicitText = useCallback((id: DockItemId, text: string) => {
    if (id === "playback" || id === "mode") return;
    if (tooltipTimerRef.current) {
      clearTimeout(tooltipTimerRef.current);
      tooltipTimerRef.current = null;
    }
    if (
      activePanelRef.current ||
      isPanelExitingRef.current ||
      activePopoverIdRef.current === "volume" ||
      activePopoverIdRef.current === "more" ||
      draggingIdLiveRef.current ||
      hoverTooltipRef.current
    ) {
      return;
    }
    const slotEl = slotRefs.current[id];
    const stillHovered =
      hoveredDockIdRef.current === id || Boolean(slotEl?.matches(":hover"));
    if (!stillHovered) return;
    setHoverTooltip({ id, text });
  }, []);

  // 气泡或面板收缩结束时无入场过渡地直接恢复对应按钮提示
  const restoreTooltipInstant = useCallback(
    (id: DockItemId, text: string) => {
      if (tooltipTimerRef.current) {
        clearTimeout(tooltipTimerRef.current);
        tooltipTimerRef.current = null;
      }
      if (
        activePanelRef.current ||
        activePopoverIdRef.current !== null ||
        draggingIdLiveRef.current
      ) {
        return;
      }
      const slotEl = slotRefs.current[id];
      const stillHovered =
        hoveredDockIdRef.current === id || Boolean(slotEl?.matches(":hover"));
      if (!stillHovered) return;
      hoveredDockIdRef.current = id;
      setHoverTooltip({ id, text, instant: true });
    },
    []
  );

  // 监听 MainWindow 派发的大面板退场完成与提示交接事件
  useEffect(() => {
    const handleRestoreInstantEvent = (e: Event) => {
      const customEvt = e as CustomEvent<{ id: DockItemId; text: string }>;
      if (customEvt.detail?.id && customEvt.detail?.text) {
        if (tooltipTimerRef.current) {
          clearTimeout(tooltipTimerRef.current);
          tooltipTimerRef.current = null;
        }
        if (
          activePanelRef.current ||
          activePopoverIdRef.current !== null ||
          draggingIdLiveRef.current
        ) {
          return;
        }
        const { id, text } = customEvt.detail;
        const slotEl = slotRefs.current[id];
        if (hoveredDockIdRef.current === id || Boolean(slotEl?.matches(":hover"))) {
          hoveredDockIdRef.current = id;
          setHoverTooltip({ id, text, instant: true });
        }
      }
    };

    const handlePanelExitCompleteEvent = () => {
      if (
        activePanelRef.current ||
        activePopoverIdRef.current !== null ||
        draggingIdLiveRef.current ||
        hoverTooltipRef.current ||
        isPointerDownOnDockRef.current !== null
      ) {
        return;
      }
      const hoveredId = hoveredDockIdRef.current;
      if (hoveredId) {
        scheduleRestoreHoverTip(hoveredId, 40);
      }
    };

    window.addEventListener("dock:restore-tooltip-instant", handleRestoreInstantEvent);
    window.addEventListener("dock:panel-exit-complete", handlePanelExitCompleteEvent);
    return () => {
      window.removeEventListener("dock:restore-tooltip-instant", handleRestoreInstantEvent);
      window.removeEventListener("dock:panel-exit-complete", handlePanelExitCompleteEvent);
    };
  }, [scheduleRestoreHoverTip]);

  useEffect(() => {
    return () => {
      cancelModeAutoHide();
      if (tooltipTimerRef.current) clearTimeout(tooltipTimerRef.current);
    };
  }, [cancelModeAutoHide]);

  useEffect(() => {
    if (hoverTooltip) {
      const nextText = getTooltipText(hoverTooltip.id);
      if (nextText && nextText !== hoverTooltip.text) {
        setHoverTooltip({ id: hoverTooltip.id, text: nextText });
      }
    }
  }, [isLiked, isDesktopLyricActive, getTooltipText, hoverTooltip]);

  const handleButtonPointerEnter = useCallback(
    (id: DockItemId) => {
      // 始终记录当前悬停槽位，避免遮罩/气泡开启期间移入导致后续恢复提示时状态缺失
      hoveredDockIdRef.current = id;
      setHoveredDockId(id);
      isModeHoveredRef.current = id === "mode";

      // 面板开启/退场、小型气泡展开或拖拽进行中时禁止弹出提示
      if (
        activePanel ||
        isPanelExitingRef.current ||
        isVolumeOpen ||
        isPodOpen ||
        draggingIdLiveRef.current
      ) {
        return;
      }

      // 移入非 mode 按钮时立即清理残留的播放模式提示与自动隐藏计时
      if (id !== "mode") {
        isModeHoveredRef.current = false;
        isModeJustClickedRef.current = false;
        cancelModeAutoHide();
        setActivePopover((prev) => (prev?.id === "mode" ? null : prev));
      }

      // playback 播放组不显示悬浮提示
      if (id === "playback") {
        return;
      }

      // mode 按钮复用播放模式气泡作为悬停提示
      if (id === "mode") {
        setHoverTooltip(null);
        if (tooltipTimerRef.current) clearTimeout(tooltipTimerRef.current);
        tooltipTimerRef.current = window.setTimeout(() => {
          if (
            activePanelRef.current ||
            isPanelExitingRef.current ||
            activePopoverIdRef.current === "volume" ||
            activePopoverIdRef.current === "more" ||
            draggingIdLiveRef.current
          ) {
            return;
          }
          setActivePopover({
            id: "mode",
            text: getPlayModeLabel(playMode, locale),
            mode: playMode,
          });
        }, 80);
        return;
      }

      const text = getTooltipText(id);
      if (!text) return;

      if (tooltipTimerRef.current) clearTimeout(tooltipTimerRef.current);
      tooltipTimerRef.current = window.setTimeout(() => {
        if (
          activePanelRef.current ||
          isPanelExitingRef.current ||
          activePopoverIdRef.current === "volume" ||
          activePopoverIdRef.current === "more" ||
          draggingIdLiveRef.current
        ) {
          return;
        }
        setHoverTooltip({ id, text });
      }, 80);
    },
    [activePanel, isVolumeOpen, isPodOpen, getTooltipText, playMode, locale, cancelModeAutoHide]
  );

  const handleButtonPointerLeave = useCallback(
    (id: DockItemId) => {
      if (hoveredDockIdRef.current === id) {
        hoveredDockIdRef.current = null;
      }
      setHoveredDockId((prev) => (prev === id ? null : prev));
      if (tooltipTimerRef.current) {
        clearTimeout(tooltipTimerRef.current);
        tooltipTimerRef.current = null;
      }

      if (id === "mode") {
        isModeHoveredRef.current = false;
        isModeJustClickedRef.current = false;
        cancelModeAutoHide();
        // 离开 mode 按钮即刻收起模式气泡，避免与相邻按钮提示重叠
        setActivePopover((prev) => (prev?.id === "mode" ? null : prev));
        return;
      }

      setHoverTooltip((prev) => (prev?.id === id ? null : prev));
    },
    [cancelModeAutoHide]
  );

  const handleToggleDesktopLyric = async (): Promise<boolean | null> => {
    try {
      const next = await invoke<{ visible: boolean }>("toggle_lyric_window");
      const nextVisible = Boolean(next?.visible);
      setIsDesktopLyricActive(nextVisible);
      return nextVisible;
    } catch (err) {
      console.warn("切换任务栏/桌面歌词窗口失败:", err);
      return null;
    }
  };

  const handlePlayClick = () => {
    setPlayShockwaveKey((k) => k + 1);
    if (!currentTrack) {
      onToggleLibrary?.();
    } else {
      togglePlay();
    }
  };

  // 点击切换播放模式：大面板打开时仅静默切换模式不弹出提示胶囊；否则保持气泡挂载仅刷新图标与文本，900ms 后若已离焦则自动收起
  const handleModeClick = useCallback(() => {
    pendingPanelActionRef.current = null;
    popoverExitModeRef.current = "normal";
    setHoverTooltip(null);

    if (activePanelRef.current !== null) {
      cancelModeAutoHide();
      isModeJustClickedRef.current = false;
      if (activePopoverIdRef.current === "mode") {
        activePopoverRef.current = null;
        activePopoverIdRef.current = null;
      }
      setActivePopover((prev) => (prev?.id === "mode" ? null : prev));
      cyclePlayMode();
      return;
    }

    if (hoveredDockIdRef.current === "mode" || modeSlotRef.current?.matches(":hover")) {
      hoveredDockIdRef.current = "mode";
      isModeHoveredRef.current = true;
    }

    const nextMode = cyclePlayMode();
    const label = getPlayModeLabel(nextMode, locale);
    const nextPop: ActivePopoverState = { id: "mode", text: label, mode: nextMode };
    activePopoverRef.current = nextPop;
    activePopoverIdRef.current = "mode";
    setActivePopover(nextPop);

    isModeJustClickedRef.current = true;
    cancelModeAutoHide();
    modeAutoHideCtrlRef.current = animate(0, 1, {
      duration: 0.9,
      ease: "linear",
      onComplete: () => {
        isModeJustClickedRef.current = false;
        const stillHovered =
          !activePanelRef.current &&
          (isModeHoveredRef.current ||
            hoveredDockIdRef.current === "mode" ||
            Boolean(modeSlotRef.current?.matches(":hover")));
        if (!stillHovered) {
          setActivePopover((prev) => (prev?.id === "mode" ? null : prev));
        }
        modeAutoHideCtrlRef.current = null;
      },
    });
  }, [cyclePlayMode, locale, cancelModeAutoHide]);

  // 监听 MainWindow 派发的串行打开气泡事件与大面板交接事件
  useEffect(() => {
    const handleOpenPopover = (e: Event) => {
      const customEvt = e as CustomEvent<{ popover: "volume" | "more" | "mode" }>;
      const type = customEvt.detail?.popover;
      if (type === "volume") {
        openVolumePopover(false);
      } else if (type === "more") {
        openPodPopover(false);
      } else if (type === "mode") {
        handleModeClick();
      }
    };

    const handleHandoffOpenPopover = (e: Event) => {
      const customEvt = e as CustomEvent<{ popover: "volume" | "more" }>;
      const type = customEvt.detail?.popover;
      if (type === "volume") {
        openVolumePopover(true);
      } else if (type === "more") {
        openPodPopover(true);
      }
    };

    window.addEventListener("dock:open-popover", handleOpenPopover);
    window.addEventListener("dock:handoff-open-popover", handleHandoffOpenPopover);
    return () => {
      window.removeEventListener("dock:open-popover", handleOpenPopover);
      window.removeEventListener("dock:handoff-open-popover", handleHandoffOpenPopover);
    };
  }, [openVolumePopover, openPodPopover, handleModeClick]);

  // 优先交由父级 onRequestAction 串行协调；未拦截时执行默认动作
  const performAction = useCallback(
    (
      action:
        | {
            type: "panel";
            panel: "library" | "eq" | "settings";
            openedFromTooltip?: boolean;
            openedFromPopover?: { id: "volume" | "more"; width: number; height: number; radius: number };
          }
        | { type: "popover"; popover: "volume" | "more" | "mode" },
      defaultExecutor: () => void,
      dockId: DockItemId
    ) => {
      const btnEl = document.querySelector(`[data-dock-id="${dockId}"]`);
      const rect = btnEl?.getBoundingClientRect();
      if (onRequestAction && onRequestAction(action, rect)) {
        return;
      }
      defaultExecutor();
    },
    [onRequestAction]
  );

  const flushPendingPanelAction = useCallback(() => {
    const pending = pendingPanelActionRef.current;
    if (!pending) return;
    pendingPanelActionRef.current = null;
    performAction(
      {
        type: "panel",
        panel: pending.panel,
        openedFromTooltip: pending.openedFromTooltip,
      },
      pending.executor,
      pending.dockId
    );
  }, [performAction]);

  const handlePopoverExitComplete = useCallback(() => {
    popoverExitModeRef.current = "normal";
    if (pendingPanelActionRef.current) {
      flushPendingPanelAction();
      return;
    }
    if (
      !activePopoverIdRef.current &&
      !activePanelRef.current &&
      !isPanelExitingRef.current &&
      !draggingIdLiveRef.current &&
      !hoverTooltipRef.current &&
      isPointerDownOnDockRef.current === null
    ) {
      const hoveredId = hoveredDockIdRef.current;
      if (hoveredId) {
        scheduleRestoreHoverTip(hoveredId, 40);
      }
    }
  }, [flushPendingPanelAction, scheduleRestoreHoverTip]);

  const consumePanelHandoffExit = useCallback(() => {
    if (popoverExitModeRef.current === "panel-handoff") {
      popoverExitModeRef.current = "normal";
      return true;
    }
    return false;
  }, []);

  const shouldRestoreSmallPopoverTooltip = useCallback((exitingId: "volume" | "more") => {
    if (
      pendingPanelActionRef.current !== null ||
      activePopoverIdRef.current !== null ||
      activePanelRef.current !== null ||
      isPanelExitingRef.current ||
      draggingIdLiveRef.current !== null
    ) {
      return false;
    }
    const slotEl = slotRefs.current[exitingId];
    return hoveredDockIdRef.current === exitingId || Boolean(slotEl?.matches(":hover"));
  }, []);

  // volume/more 展开时点击大面板则直接传递胶囊几何信息零帧交接；mode 气泡则先关闭待退场完成后打开面板
  const requestPanelWithPopoverHandoff = (
    panel: "library" | "eq" | "settings",
    executor: () => void,
    dockId: DockItemId,
    openedFromTooltip: boolean
  ) => {
    setHoverTooltip(null);
    const currentPopId = activePopoverIdRef.current;
    if (currentPopId === "volume" || currentPopId === "more") {
      const rect = smallBubbleShellRef.current?.getBoundingClientRect();
      const measuredWidth =
        rect && rect.width > 0
          ? Math.round(rect.width * 100) / 100
          : SMALL_MENU_DEFAULT_WIDTH[currentPopId];
      const measuredHeight =
        rect && rect.height > 0
          ? Math.round(rect.height * 100) / 100
          : SMALL_MENU_HEIGHT;
      const handoffOrigin = {
        id: currentPopId,
        width: measuredWidth,
        height: measuredHeight,
        radius: Math.round(measuredHeight * 0.5 * 100) / 100,
      };
      closeSmallMenu(currentPopId, "panel-handoff");
      performAction(
        {
          type: "panel",
          panel,
          openedFromTooltip: false,
          openedFromPopover: handoffOrigin,
        },
        executor,
        dockId
      );
      return;
    }

    if (currentPopId !== null) {
      cancelModeAutoHide();
      isModeJustClickedRef.current = false;
      isModeHoveredRef.current = false;
      activePopoverRef.current = null;
      activePopoverIdRef.current = null;
      setActivePopover(null);
      if (currentPopId === "mode" && activePanelRef.current !== null) {
        performAction(
          { type: "panel", panel, openedFromTooltip: false },
          executor,
          dockId
        );
        return;
      }
      pendingPanelActionRef.current = { panel, executor, dockId, openedFromTooltip: false };
    } else {
      performAction(
        { type: "panel", panel, openedFromTooltip },
        executor,
        dockId
      );
    }
  };

  const handleItemClick = async (id: DockItemId) => {
    if (justFinishedDragRef.current) return;

    const hadTooltip = hoverTooltipRef.current?.id === id;

    switch (id) {
      case "playback":
        break;

      case "mode":
        pendingPanelActionRef.current = null;
        performAction(
          { type: "popover", popover: "mode" },
          () => handleModeClick(),
          "mode"
        );
        break;

      case "favorite": {
        hoveredDockIdRef.current = "favorite";
        let nextText = getTooltipTextRef.current("favorite") ?? t("dock.addFavorite");
        if (currentTrack) {
          await toggleFavorite(currentTrack.id);
          const latestTrack = useLibraryStore.getState().currentTrack;
          const latestLiked =
            latestTrack?.id === currentTrack.id
              ? Boolean(latestTrack.is_favorite)
              : isLiked;
          nextText = latestLiked ? t("dock.removeFavorite") : t("dock.addFavorite");
        }
        if (!hadTooltip) {
          restoreTooltipWithExplicitText("favorite", nextText);
        }
        break;
      }

      case "volume":
        pendingPanelActionRef.current = null;
        if (isVolumeOpen) {
          closeVolumePopover();
          return;
        }
        performAction(
          { type: "popover", popover: "volume" },
          () => openVolumePopover(),
          "volume"
        );
        break;

      case "more":
        pendingPanelActionRef.current = null;
        if (isPodOpen) {
          closePodPopover();
          return;
        }
        performAction(
          { type: "popover", popover: "more" },
          () => openPodPopover(),
          "more"
        );
        break;

      case "eq":
        requestPanelWithPopoverHandoff("eq", () => onToggleEq?.(), "eq", hadTooltip);
        break;

      case "library":
        requestPanelWithPopoverHandoff("library", () => onToggleLibrary?.(), "library", hadTooltip);
        break;

      case "desktop-lyric": {
        hoveredDockIdRef.current = "desktop-lyric";
        const nextVisible = await handleToggleDesktopLyric();
        const fallbackOpen = isDesktopModeLyric
          ? t("dock.openDesktopLyric")
          : t("dock.openTaskbarLyric");
        const nextText =
          nextVisible !== null
            ? isDesktopModeLyric
              ? nextVisible
                ? t("dock.closeDesktopLyric")
                : t("dock.openDesktopLyric")
              : nextVisible
              ? t("dock.closeTaskbarLyric")
              : t("dock.openTaskbarLyric")
            : getTooltipTextRef.current("desktop-lyric") ?? fallbackOpen;
        if (!hadTooltip) {
          restoreTooltipWithExplicitText("desktop-lyric", nextText);
        }
        break;
      }

      case "settings":
        requestPanelWithPopoverHandoff("settings", () => onToggleSettings?.(), "settings", hadTooltip);
        break;
    }
  };

  const {
    displayOrder,
    slotCenters,
    draggingId,
    floatingPos,
    flightTarget,
    isFlying,
    landScale,
    landingMode,
    isFocusDimmed,
    ripplingSlot,
    clearRipplingSlot,
    isRippleTriggered,
    slotMagnetOffset,
    activeFlyDurationMs,
    waveState,
    justFinishedDragRef,
    handlePointerDown,
    handleFlightUpdate,
    finalizeFlightLanding,
  } = useDockDragReorder({
    containerRef,
    onDockPointerDown: (id) => {
      isPointerDownOnDockRef.current = id;
      if ((id === "favorite" || id === "desktop-lyric") && !hoverTooltipRef.current && tooltipTimerRef.current) {
        clearTimeout(tooltipTimerRef.current);
        tooltipTimerRef.current = null;
      }
    },
    onDockPointerUp: () => {
      isPointerDownOnDockRef.current = null;
    },
    onDragStart: () => {
      pendingPanelActionRef.current = null;
      cancelModeAutoHide();
      isModeJustClickedRef.current = false;
      isModeHoveredRef.current = false;
      popoverExitModeRef.current = "normal";
      activePopoverRef.current = null;
      activePopoverIdRef.current = null;
      setActivePopover(null);
      setHoverTooltip(null);
    },
    onItemClick: (id) => {
      void handleItemClick(id);
    },
    onSetHoverMetrics: setHoverMetrics,
    onClearHoveredDock: () => {
      hoveredDockIdRef.current = null;
      setHoveredDockId(null);
    },
  });

  draggingIdLiveRef.current = draggingId;

  // 全局互斥规则：二级菜单/面板/拖拽开启时清除提示；拖拽结束若鼠标仍悬停则恢复提示
  useEffect(() => {
    const isOverlayActive = Boolean(
      activePanel || isPanelExiting || isVolumeOpen || isPodOpen || draggingId
    );
    if (draggingId) {
      wasDraggingRef.current = true;
    }
    if (isOverlayActive) {
      setHoverTooltip(null);
      if ((activePanel || draggingId) && !isModeJustClickedRef.current) {
        setActivePopover((prev) => (prev?.id === "mode" ? null : prev));
      }
      if (tooltipTimerRef.current) {
        clearTimeout(tooltipTimerRef.current);
        tooltipTimerRef.current = null;
      }
      return;
    }

    if (wasDraggingRef.current) {
      wasDraggingRef.current = false;
      if (isPointerDownOnDockRef.current !== null) {
        return;
      }
      const hoveredId = hoveredDockIdRef.current;
      if (hoveredId) {
        scheduleRestoreHoverTip(hoveredId, 110);
      }
    }
  }, [activePanel, isPanelExiting, isVolumeOpen, isPodOpen, draggingId, scheduleRestoreHoverTip]);

  const handleRegisterSlotRef = useCallback((id: DockItemId, el: HTMLDivElement | null) => {
    slotRefs.current[id] = el;
    if (id === "mode") {
      modeSlotRef.current = el;
    }
  }, []);

  const renderActivePopover = () => {
    if (!activePopover || draggingId) return null;
    const idx = displayOrder.indexOf(activePopover.id);
    if (idx === -1) return null;
    const slotEl = slotRefs.current[activePopover.id];
    const containerEl = containerRef.current;
    // 用 getBoundingClientRect 计算插槽相对容器的亚像素中心，避免 offsetLeft 取整偏差
    const centerX =
      slotEl && containerEl
        ? (() => {
            const sRect = slotEl.getBoundingClientRect();
            const cRect = containerEl.getBoundingClientRect();
            return sRect.left + sRect.width / 2 - cRect.left;
          })()
        : (slotCenters[idx] ?? 0);

    if (activePopover.id === "mode") {
      return (
        <div
          key="mode"
          data-dock-popover="mode"
          style={{
            position: "absolute",
            left: centerX,
            bottom: "calc(100% + 45px)",
            transform: "translateX(-50%)",
            zIndex: 70,
            pointerEvents: "none",
          }}
        >
          <MeasuredModeToastBubble
            mode={activePopover.mode}
            text={activePopover.text}
          />
        </div>
      );
    }

    return (
      <MorphableSmallMenuBubble
        key={`small-menu-${activePopover.sessionId}`}
        id={activePopover.id}
        tooltipText={activePopover.id === "volume" ? t("dock.volume") : t("dock.more")}
        openedFromTooltip={activePopover.openedFromTooltip}
        openedFromPanel={Boolean(activePopover.openedFromPanel)}
        targetCenterX={centerX}
        bubbleShellRef={smallBubbleShellRef}
        onWheel={
          activePopover.id === "volume"
            ? (e) => volumeWheelHandlerRef.current?.(e)
            : undefined
        }
        onPointerEnter={() => setHoverMetrics(null)}
        onPointerMove={(e) => {
          e.stopPropagation();
          setHoverMetrics(null);
        }}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        consumePanelHandoffExit={consumePanelHandoffExit}
        shouldRestoreTooltipOnExit={shouldRestoreSmallPopoverTooltip}
        onRestoreTooltipInstant={restoreTooltipInstant}
      >
        {activePopover.id === "volume" ? (
          <VolumePopoverContent wheelHandlerRef={volumeWheelHandlerRef} />
        ) : (
          <QuartzPod onAdjustLyricOffset={onAdjustLyricOffset} />
        )}
      </MorphableSmallMenuBubble>
    );
  };

  return (
    <div style={{ position: "relative", display: "flex", flexDirection: "column", alignItems: "center", pointerEvents: "auto" }}>
      <FloatingDragOverlay
        draggingId={draggingId}
        floatingPos={floatingPos}
        flightTarget={flightTarget}
        isFlying={isFlying}
        landingMode={landingMode}
        landScale={landScale}
        activeFlyDurationMs={activeFlyDurationMs}
        isDark={isDark}
        isPlaying={isPlaying}
        playMode={playMode}
        isLiked={isLiked}
        isMuted={isMuted}
        volume={volume}
        isDesktopLyricActive={isDesktopLyricActive}
        onFlightUpdate={handleFlightUpdate}
        onFlightComplete={finalizeFlightLanding}
      />

      <div>
        <div
          ref={islandRef}
          onPointerMove={handleIslandPointerMove}
          onPointerLeave={handleIslandPointerLeave}
          className={`daylight-quartz-island relative ${isFocusDimmed ? "is-focus-dimmed" : ""}`}
          style={{
            boxShadow: buildIslandBoxShadow(isDark, 0),
            "--dock-slot-single-size": `${MOTION_CONFIG.singleSlotSize}px`,
            "--dock-slot-playback-w": `${MOTION_CONFIG.playbackSlotWidth}px`,
            "--dock-slot-playback-h": `${MOTION_CONFIG.playbackSlotHeight}px`,
            "--dock-slot-border-width": `${MOTION_CONFIG.borderWidth}px`,
            "--dock-slot-border-opacity": MOTION_CONFIG.borderOpacity,
            "--dock-exit-scale": MOTION_CONFIG.exitScale,
            "--dock-exit-duration": `${MOTION_CONFIG.exitDuration}ms`,
            "--dock-exit-easing": `cubic-bezier(${MOTION_CONFIG.exitEasing.join(", ")})`,
          } as React.CSSProperties}
        >
          {/* 光标追踪高光层：CSS 变量直驱位置，不触发 React 重渲染 */}
          <motion.div
            ref={glareRef}
            className="pointer-events-none absolute inset-0 rounded-[26px] z-0 overflow-hidden"
            style={{
              opacity: glareOpacity,
              background:
                "radial-gradient(150px circle at var(--cursor-x, 270px) var(--cursor-y, 44px), var(--ambient-glow, rgba(217, 119, 6, 0.20)), transparent 100%)",
            }}
          />

          <div className="w-full px-0 pt-0 pb-0.5 relative z-40">
            <ProgressBar />
          </div>

          <div
            ref={containerRef}
            onPointerMove={handleContainerPointerMove}
            onPointerLeave={() => setHoverMetrics(null)}
            className={`relative ${
              activePopover || hoverTooltip ? "z-30" : "z-10"
            } w-full h-[42px] min-h-[42px] max-h-[42px] flex items-center justify-center gap-[12px]`}
          >
            {/* 控制岛独占激活气泡容器：取消 mode="wait" 阻塞，避免旧气泡退场期间阻断新菜单挂载 */}
            <AnimatePresence onExitComplete={handlePopoverExitComplete}>
              {renderActivePopover()}
            </AnimatePresence>

            {displayOrder.map((itemId, idx) => (
              <DockSlotItem
                key={itemId}
                itemId={itemId}
                itemCenter={slotCenters[idx] ?? 0}
                isDark={isDark}
                draggingId={draggingId}
                isFlying={isFlying}
                landScale={landScale}
                slotMagnetOffset={slotMagnetOffset}
                waveState={waveState}
                hoverMetrics={hoverMetrics}
                activePanel={activePanel}
                activePopover={activePopover}
                hoverTooltip={hoverTooltip}
                hoveredDockId={hoveredDockId}
                ripplingSlot={ripplingSlot}
                isRippleTriggered={isRippleTriggered}
                onClearRipplingSlot={clearRipplingSlot}
                onRegisterSlotRef={handleRegisterSlotRef}
                onPointerEnter={handleButtonPointerEnter}
                onPointerLeave={handleButtonPointerLeave}
                buttonContent={
                  <DockButtonUnit
                    id={itemId}
                    isDragSource={draggingId === itemId}
                    isPlaying={isPlaying}
                    playMode={playMode}
                    isLiked={isLiked}
                    isMuted={isMuted}
                    volume={volume}
                    isDesktopLyricActive={isDesktopLyricActive}
                    activePanel={activePanel}
                    isVolumeOpen={isVolumeOpen}
                    isPodOpen={isPodOpen}
                    playShockwaveKey={playShockwaveKey}
                    onClearPlayShockwave={() => setPlayShockwaveKey(0)}
                    onPointerDown={handlePointerDown}
                    onPrevClick={() => {
                      if (!justFinishedDragRef.current) {
                        playPreviousTrack();
                      }
                    }}
                    onPlayClick={() => {
                      if (!justFinishedDragRef.current) {
                        handlePlayClick();
                      }
                    }}
                    onNextClick={() => {
                      if (!justFinishedDragRef.current) {
                        playNextTrack();
                      }
                    }}
                  />
                }
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
