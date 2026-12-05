import React, { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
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
import { useResolvedTheme } from "../utils/theme";
import { useTranslation } from "../i18n";

const COLLAPSE_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];
const ENTER_EASE: [number, number, number, number] = [0.2, 0.9, 0.3, 1];
// 采用快起步缓出曲线配合短时长收拢，确保点击关闭时功能栏先于歌词迅速退场
const EXIT_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];

interface NeutralToolbarPalette {
  surfaceBg: string;
  borderColor: string;
  innerHighlight: string;
  outerShadow: string;
  playWellBg: string;
  playWellShadow: string;
  playDiscBg: string;
  playDiscHoverBg: string;
  playDiscShadow: string;
  playDiscHoverShadow: string;
  dividerColor: string;
  hoverBg: string;
  dangerHoverBg: string;
  iconPrimary: string;
  iconNormal: string;
  iconHover: string;
  iconMuted: string;
  iconDangerHover: string;
  iconFavorite: string;
}

// 纯中性白瓷 / 曜石深墨瓷视觉参数（对齐主界面控制岛材质，杜绝半透脏底与彩色滴胶感）
const LIGHT_TOOLBAR_PALETTE: NeutralToolbarPalette = {
  surfaceBg: "rgba(255, 255, 255, 0.985)",
  borderColor: "rgba(15, 23, 42, 0.09)",
  innerHighlight: "inset 0 1px 0 rgba(255, 255, 255, 1)",
  outerShadow:
    "0 2.5px 7px -1.5px rgba(15, 23, 42, 0.14), 0 1px 2.5px rgba(15, 23, 42, 0.06)",
  playWellBg: "rgba(15, 23, 42, 0.044)",
  playWellShadow: "inset 0 0.5px 1.5px rgba(15, 23, 42, 0.045)",
  playDiscBg: "#FFFFFF",
  playDiscHoverBg: "#FFFFFF",
  playDiscShadow:
    "0 1px 2.5px rgba(15, 23, 42, 0.11), 0 0 0 0.5px rgba(15, 23, 42, 0.06)",
  playDiscHoverShadow:
    "0 1.5px 4px rgba(15, 23, 42, 0.16), 0 0 0 0.5px rgba(15, 23, 42, 0.10)",
  dividerColor: "rgba(15, 23, 42, 0.09)",
  hoverBg: "rgba(15, 23, 42, 0.065)",
  dangerHoverBg: "rgba(220, 38, 38, 0.08)",
  iconPrimary: "#0F172A",
  iconNormal: "#334155",
  iconHover: "#0F172A",
  iconMuted: "#64748B",
  iconDangerHover: "#DC2626",
  iconFavorite: "#E11D48",
};

const DARK_TOOLBAR_PALETTE: NeutralToolbarPalette = {
  surfaceBg: "rgba(24, 30, 44, 0.96)",
  borderColor: "rgba(255, 255, 255, 0.11)",
  innerHighlight: "inset 0 1px 0 rgba(255, 255, 255, 0.10)",
  outerShadow:
    "0 3px 7px -1.5px rgba(0, 0, 0, 0.44), 0 1px 2.5px rgba(0, 0, 0, 0.26)",
  playWellBg: "rgba(255, 255, 255, 0.06)",
  playWellShadow: "inset 0 0.5px 1.5px rgba(0, 0, 0, 0.25)",
  playDiscBg: "rgba(255, 255, 255, 0.13)",
  playDiscHoverBg: "rgba(255, 255, 255, 0.19)",
  playDiscShadow:
    "0 1px 3px rgba(0, 0, 0, 0.32), inset 0 0.5px 0 rgba(255, 255, 255, 0.18)",
  playDiscHoverShadow:
    "0 1.5px 4px rgba(0, 0, 0, 0.40), inset 0 0.5px 0 rgba(255, 255, 255, 0.24)",
  dividerColor: "rgba(255, 255, 255, 0.10)",
  hoverBg: "rgba(255, 255, 255, 0.10)",
  dangerHoverBg: "rgba(239, 68, 68, 0.16)",
  iconPrimary: "#F8FAFC",
  iconNormal: "#CBD5E1",
  iconHover: "#F8FAFC",
  iconMuted: "#94A3B8",
  iconDangerHover: "#F87171",
  iconFavorite: "#FB7185",
};

const toCssLength = (value: string | number | undefined): string => {
  if (value === undefined || value === null) return "0px";
  return typeof value === "number" ? `${value}px` : value;
};

// 强制动画全周期输出 translate3d，防止终态退化为 transform: none 引起合成层降级与亚像素跳动
const gpuTranslateTemplate = ({
  x,
  y,
  scale,
}: {
  x?: string | number;
  y?: string | number;
  scale?: string | number;
}) => {
  const translate = `translate3d(${toCssLength(x)}, ${toCssLength(y)}, 0)`;
  return scale !== undefined && scale !== 1 ? `${translate} scale(${scale})` : translate;
};

/**
 * 独立歌词悬浮工具栏窗口 (`lyric-toolbar`)。
 * 悬停时显示 7 键对称纯中性石英胶囊 (200×30px)，锁定态收拢为 30×30px 圆钮，拖拽磁吸时切换为任务栏槽位预览框。
 */
export const LyricToolbarWindow: React.FC = () => {
  const currentCoverUrl = useLibraryStore((s) => s.currentCoverUrl);
  const syncFromSnapshot = useLibraryStore((s) => s.syncFromSnapshot);
  const applyBackendLyricState = useSettingsStore((s) => s.applyBackendLyricState);

  const [winState, setWinState] = useState<LyricWindowState>(DEFAULT_LYRIC_WINDOW_STATE);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [isFavorite, setIsFavorite] = useState<boolean>(false);
  const [hasTrack, setHasTrack] = useState<boolean>(false);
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
  const [previewBoxSize, setPreviewBoxSize] = useState<{ w: number; h: number }>(() => ({
    w:
      typeof window !== "undefined" && window.innerWidth > 32
        ? Math.round(window.innerWidth - 8)
        : 256,
    h:
      typeof window !== "undefined" && window.innerHeight > 24
        ? Math.round(window.innerHeight - 8)
        : 40,
  }));
  const lockPendingRef = useRef<boolean>(false);
  const closePendingRef = useRef<boolean>(false);
  const [isClosingLocally, setIsClosingLocally] = useState<boolean>(false);
  const [hoveredBtn, setHoveredBtn] = useState<string | null>(null);
  const resolvedTheme = useResolvedTheme();
  const isDarkTheme = resolvedTheme === "dark";
  const { t } = useTranslation();

  // 仅监听低频跨窗口事件，不订阅 60fps 音频流
  useEffect(() => {
    let active = true;
    let unlistenWinState: (() => void) | undefined;
    let unlistenPlayback: (() => void) | undefined;

    syncFromSnapshot();

    invoke<AppConfig>("get_app_config")
      .then((cfg) => {
        if (!active || !cfg) return;
        useSettingsStore.getState().hydrateFromAppConfig(cfg);
      })
      .catch(() => {});

    invoke<LyricWindowState>("get_lyric_window_state")
      .then((initial) => {
        if (!active) return;
        setWinState(initial);
        applyBackendLyricState(initial);
      })
      .catch(() => {});

    emit("lyric://request-playback-state").catch(() => {});

    listen<LyricWindowState>("lyric://window-state", (event) => {
      if (!active || !event.payload) return;
      setWinState((prev) =>
        lockPendingRef.current
          ? { ...event.payload, locked: prev.locked }
          : event.payload
      );
      applyBackendLyricState(event.payload);
    }).then((fn) => {
      if (active) unlistenWinState = fn;
      else fn();
    });

    listen<LyricPlaybackStatePayload>("lyric://playback-state", (event) => {
      if (!active || !event.payload) return;
      setIsPlaying(Boolean(event.payload.isPlaying));
      if (typeof event.payload.isFavorite === "boolean") {
        setIsFavorite(event.payload.isFavorite);
      }
      if (typeof event.payload.hasTrack === "boolean") {
        setHasTrack(event.payload.hasTrack);
      }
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
      unlistenPlayback?.();
    };
  }, [syncFromSnapshot, applyBackendLyricState]);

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

  const isTaskbar = winState.effectiveMode === "taskbar";
  const isLocked = winState.locked;
  const isSnapPreviewMode =
    winState.effectiveVisible &&
    ((winState.isDragging && winState.dragSnapStage !== "none") || winState.snapDocking);
  const showToolbar =
    winState.effectiveVisible &&
    winState.hoverActive &&
    !isClosingLocally &&
    !winState.isDragging &&
    !winState.snapDocking &&
    !winState.modeSwitching &&
    !winState.visibilityExiting;

  useEffect(() => {
    if (!isClosingLocally) return;
    if (
      !winState.effectiveVisible ||
      (!closePendingRef.current && winState.visible && !winState.visibilityExiting)
    ) {
      setIsClosingLocally(false);
    }
  }, [isClosingLocally, winState.effectiveVisible, winState.visible, winState.visibilityExiting]);

  // 窗口隐藏、切模式或指针离场时重置悬停态，避免 WebView2 SW_HIDE 再次显示后残留 :hover
  useEffect(() => {
    if (!showToolbar) {
      setHoveredBtn(null);
    }
  }, [showToolbar, winState.effectiveMode, winState.taskbarEdge]);

  useEffect(() => {
    if (isLocked && hoveredBtn && hoveredBtn !== "lock") {
      setHoveredBtn(null);
    }
  }, [isLocked, hoveredBtn]);

  useEffect(() => {
    const clearHover = () => setHoveredBtn(null);
    window.addEventListener("blur", clearHover);
    document.addEventListener("mouseleave", clearHover);
    return () => {
      window.removeEventListener("blur", clearHover);
      document.removeEventListener("mouseleave", clearHover);
    };
  }, []);

  const getBtnHoverProps = (id: string) => ({
    onPointerMove: () => {
      if (hoveredBtn !== id) setHoveredBtn(id);
    },
    onPointerLeave: () => {
      if (hoveredBtn === id) setHoveredBtn(null);
    },
    "data-hover-disabled": hoveredBtn !== id ? ("true" as const) : undefined,
  });

  useEffect(() => {
    if (!isSnapPreviewMode) return;
    const measure = () => {
      const w =
        window.innerWidth > 32
          ? Math.round(window.innerWidth - 8)
          : Math.max(24, Math.round((winState.slotWidthLogical || 264) - 8));
      const h =
        window.innerHeight > 24
          ? Math.round(window.innerHeight - 8)
          : Math.max(24, Math.round((winState.slotHeightLogical || 48) - 8));
      setPreviewBoxSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    window.addEventListener("resize", measure);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && document.documentElement) {
      observer = new ResizeObserver(measure);
      observer.observe(document.documentElement);
    }
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [isSnapPreviewMode, winState.taskbarEdge, winState.slotWidthLogical, winState.slotHeightLogical]);
  const toolbarSide =
    winState.toolbarSide ?? (winState.toolbarAbove !== false ? "top" : "bottom");
  const isVerticalToolbar =
    isTaskbar && (toolbarSide === "left" || toolbarSide === "right");

  const anchorOffsetX =
    toolbarSide === "right" ? -5 : toolbarSide === "left" ? 5 : 0;
  const anchorOffsetY =
    toolbarSide === "top" ? 5 : toolbarSide === "bottom" ? -5 : 0;

  const handlePrev = (e: React.MouseEvent) => {
    e.stopPropagation();
    emit("player://control-action", "previous").catch(() => {});
  };

  const handleTogglePlay = (e: React.MouseEvent) => {
    e.stopPropagation();
    setIsPlaying((prev) => !prev);
    emit("player://control-action", "toggle_play").catch(() => {});
  };

  const handleNext = (e: React.MouseEvent) => {
    e.stopPropagation();
    emit("player://control-action", "next").catch(() => {});
  };

  const handleToggleMode = (e: React.MouseEvent) => {
    e.stopPropagation();
    setHoveredBtn(null);
    const targetMode = isTaskbar ? "desktop" : "taskbar";
    invoke<LyricWindowState>("set_lyric_window_mode", { mode: targetMode })
      .then((next) => {
        setWinState(next);
        applyBackendLyricState(next);
      })
      .catch(() => {});
  };

  const handleToggleFavorite = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!hasTrack) return;
    setIsFavorite((prev) => !prev);
    emit("player://control-action", "toggle_favorite").catch(() => {});
  };

  const handleToggleLock = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (lockPendingRef.current) return;
    const targetLocked = !winState.locked;
    lockPendingRef.current = true;

    useSettingsStore.setState({ lyricLocked: targetLocked });
    setWinState((prev) => ({
      ...prev,
      locked: targetLocked,
      hoverActive: prev.effectiveVisible ? true : prev.hoverActive,
    }));

    try {
      const next = await invoke<LyricWindowState>("set_lyric_window_locked", {
        locked: targetLocked,
      });
      setWinState(next);
      applyBackendLyricState(next);
    } catch {
      // 由后端周期事件或下次查询兜底纠偏
    } finally {
      lockPendingRef.current = false;
    }
  };

  const handleClose = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isClosingLocally) return;
    setHoveredBtn(null);
    setIsClosingLocally(true);
    closePendingRef.current = true;
    invoke("set_lyric_window_visible", { visible: false })
      .catch(() => {
        setIsClosingLocally(false);
      })
      .finally(() => {
        closePendingRef.current = false;
      });
  };

  const isSnapReady =
    (winState.isDragging && winState.dragSnapStage === "ready") || winState.snapDocking;
  const isLightTaskbar = winState.backdropTone === "light";
  const readyAccentColor = isLightTaskbar ? lightAccentColor : desktopLyricColor;
  const approachingStroke = isLightTaskbar
    ? "rgba(15, 23, 42, 0.42)"
    : "rgba(248, 250, 252, 0.50)";
  const approachingBg = isLightTaskbar
    ? "rgba(15, 23, 42, 0.05)"
    : "rgba(255, 255, 255, 0.06)";
  const readyBg = isLightTaskbar
    ? "rgba(255, 255, 255, 0.44)"
    : "rgba(15, 23, 42, 0.46)";
  const readyGlowShadow = isLightTaskbar
    ? "0 0 12px rgba(15, 23, 42, 0.14), inset 0 0 10px rgba(255, 255, 255, 0.60)"
    : `0 0 16px rgba(${desktopLyricGlowRgb}, 0.34), inset 0 0 12px rgba(${desktopLyricGlowRgb}, 0.14)`;

  const previewRadius = Math.max(
    6,
    Math.min(12, Math.floor(Math.min(previewBoxSize.w, previewBoxSize.h) / 3))
  );

  const palette = isDarkTheme ? DARK_TOOLBAR_PALETTE : LIGHT_TOOLBAR_PALETTE;
  const toolbarOuterShadow = palette.outerShadow;
  const toolbarSurfaceStyle: React.CSSProperties = {
    backgroundColor: palette.surfaceBg,
    border: `1px solid ${palette.borderColor}`,
    boxShadow: palette.innerHighlight,
    transition: "background-color 220ms ease, border-color 220ms ease, box-shadow 220ms ease",
  };
  const playWellStyle: React.CSSProperties = {
    backgroundColor: palette.playWellBg,
    boxShadow: palette.playWellShadow,
    transition: "background-color 220ms ease, box-shadow 220ms ease",
  };
  const playDiscHovered = hoveredBtn === "play";
  const playDiscStyle: React.CSSProperties = {
    color: palette.iconPrimary,
    backgroundColor: playDiscHovered ? palette.playDiscHoverBg : palette.playDiscBg,
    boxShadow: playDiscHovered ? palette.playDiscHoverShadow : palette.playDiscShadow,
    transition: "background-color 150ms ease, box-shadow 150ms ease, color 150ms ease",
  };
  const dividerColor = palette.dividerColor;
  const getIconBtnStyle = (
    id: string,
    role: "normal" | "lock" | "close" | "favorite"
  ): React.CSSProperties => {
    const isBtnHover = hoveredBtn === id;
    let color: string;
    let hoverSurfaceBg = palette.hoverBg;
    if (role === "favorite" && isFavorite) {
      color = palette.iconFavorite;
    } else if (role === "close") {
      color = isBtnHover ? palette.iconDangerHover : palette.iconMuted;
      hoverSurfaceBg = palette.dangerHoverBg;
    } else if (role === "lock") {
      color = isLocked || isBtnHover ? palette.iconPrimary : palette.iconNormal;
    } else {
      color = isBtnHover ? palette.iconHover : palette.iconNormal;
    }
    return {
      color,
      transition: "color 150ms ease",
      "--hover-surface-bg": hoverSurfaceBg,
    } as React.CSSProperties;
  };

  return (
    <div
      className="relative w-screen h-screen overflow-hidden bg-transparent select-none flex items-center justify-center pointer-events-none"
      style={
        {
          "--ambient-hue": String(ambientHue),
          "--ambient-sat": String(ambientSat),
        } as React.CSSProperties
      }
    >
      <AnimatePresence>
        {isSnapPreviewMode ? (
          <motion.div
            key="lyric-taskbar-snap-preview"
            initial={{ opacity: 0, scale: 0.94 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{
              opacity: 0,
              scale: 0.96,
              transition: { duration: 0.12, ease: "easeOut" },
            }}
            transition={{ duration: 0.16, ease: COLLAPSE_EASE }}
            className="absolute inset-0 p-1 box-border pointer-events-none flex items-center justify-center"
          >
            <div className="relative w-full h-full flex items-center justify-center transform-gpu">
              <motion.div
                initial={false}
                animate={{ opacity: isSnapReady ? 0 : 1 }}
                transition={{ duration: 0.14, ease: "easeOut" }}
                className="absolute inset-0 pointer-events-none"
                style={{
                  borderRadius: `${previewRadius}px`,
                  background: approachingBg,
                }}
              >
                <svg
                  className="dock-slot-svg"
                  width={previewBoxSize.w}
                  height={previewBoxSize.h}
                  viewBox={`0 0 ${previewBoxSize.w} ${previewBoxSize.h}`}
                >
                  <rect
                    x={0.75}
                    y={0.75}
                    width={Math.max(2, previewBoxSize.w - 1.5)}
                    height={Math.max(2, previewBoxSize.h - 1.5)}
                    rx={Math.max(2, previewRadius - 1)}
                    ry={Math.max(2, previewRadius - 1)}
                    pathLength={120}
                    fill="none"
                    stroke={approachingStroke}
                    strokeWidth={1.5}
                    strokeDasharray="4 4"
                    strokeLinecap="round"
                    className="dock-slot-svg-stroke is-flowing"
                  />
                </svg>
              </motion.div>

              <motion.div
                initial={false}
                animate={
                  isSnapReady
                    ? { opacity: [0.88, 1, 0.88], scale: 1 }
                    : { opacity: 0, scale: 0.97 }
                }
                transition={
                  isSnapReady
                    ? {
                        opacity: { duration: 1.4, repeat: Infinity, ease: "easeInOut" },
                        scale: { type: "spring", stiffness: 420, damping: 28 },
                      }
                    : { duration: 0.12, ease: "easeOut" }
                }
                className="absolute inset-0 flex items-center justify-center pointer-events-none transform-gpu"
                style={{
                  borderRadius: `${previewRadius}px`,
                  background: readyBg,
                  border: `1.5px solid ${readyAccentColor}`,
                  boxShadow: readyGlowShadow,
                }}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke={readyAccentColor}
                  strokeWidth="2.1"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M4 14h6v6" />
                  <path d="M20 10h-6V4" />
                  <path d="m14 10 6-6" />
                  <path d="m10 14-6 6" />
                </svg>
              </motion.div>
            </div>
          </motion.div>
        ) : (
          showToolbar && (
            <motion.div
              key={`lyric-toolbar-capsule-${isVerticalToolbar ? "v" : "h"}`}
              initial={{ opacity: 0, x: anchorOffsetX, y: anchorOffsetY, scale: 0.97 }}
              animate={{
                opacity: 1,
                x: 0,
                y: 0,
                scale: 1,
                transition: {
                  opacity: { duration: 0.18, ease: ENTER_EASE },
                  x: { duration: 0.18, ease: ENTER_EASE },
                  y: { duration: 0.18, ease: ENTER_EASE },
                  scale: { duration: 0.18, ease: ENTER_EASE },
                },
              }}
              exit={{
                opacity: 0,
                x: anchorOffsetX,
                y: anchorOffsetY,
                scale: 0.96,
                transition: {
                  opacity: { duration: 0.085, ease: EXIT_EASE },
                  x: { duration: 0.085, ease: EXIT_EASE },
                  y: { duration: 0.085, ease: EXIT_EASE },
                  scale: { duration: 0.085, ease: EXIT_EASE },
                },
              }}
              transformTemplate={gpuTranslateTemplate}
              style={{ willChange: "transform, opacity" }}
              className={`absolute flex items-center justify-center pointer-events-none ${
                isVerticalToolbar
                  ? `inset-y-0 my-auto w-[30px] h-[200px] ${
                      toolbarSide === "right" ? "left-[7px]" : "right-[7px]"
                    }`
                  : "inset-0 m-auto w-[200px] h-[30px]"
              }`}
            >
              {/* 外阴影与内部裁切层分离，避免锁定收拢时 overflow-hidden 截断外阴影 */}
              <motion.div
                key={isVerticalToolbar ? "shell-vertical" : "shell-horizontal"}
                initial={false}
                animate={
                  isVerticalToolbar
                    ? { width: 30, height: isLocked ? 30 : 200 }
                    : { width: isLocked ? 30 : 200, height: 30 }
                }
                transition={{ duration: 0.2, ease: COLLAPSE_EASE }}
                onPointerLeave={() => setHoveredBtn(null)}
                className={`relative rounded-full flex items-center justify-center ${
                  isVerticalToolbar ? "w-[30px]" : "h-[30px]"
                } ${isLocked ? "pointer-events-none" : "pointer-events-auto"}`}
                style={{
                  boxShadow: toolbarOuterShadow,
                  transition: "box-shadow 220ms ease",
                }}
              >
                <div
                  aria-hidden="true"
                  className="absolute inset-0 z-0 rounded-full pointer-events-none"
                  style={toolbarSurfaceStyle}
                />

                <div className="relative z-10 w-full h-full rounded-full overflow-hidden flex items-center justify-center">
                  <div
                    className={`shrink-0 flex items-center justify-between ${
                      isVerticalToolbar
                        ? "w-[30px] h-[200px] py-[4px] flex-col"
                        : "w-[200px] h-[30px] px-[4px] flex-row"
                    }`}
                  >
                    <motion.div
                      initial={false}
                      animate={
                        isVerticalToolbar
                          ? { opacity: isLocked ? 0 : 1, x: 0, y: isLocked ? 10 : 0 }
                          : { opacity: isLocked ? 0 : 1, x: isLocked ? 10 : 0, y: 0 }
                      }
                      transition={{
                        opacity: { duration: isLocked ? 0.11 : 0.16, ease: "easeOut" },
                        x: { duration: 0.2, ease: COLLAPSE_EASE },
                        y: { duration: 0.2, ease: COLLAPSE_EASE },
                      }}
                      transformTemplate={gpuTranslateTemplate}
                      className={`shrink-0 flex items-center justify-end ${
                        isVerticalToolbar ? "h-[84px] flex-col" : "w-[84px] flex-row"
                      } ${isLocked ? "pointer-events-none" : ""}`}
                      aria-hidden={isLocked}
                    >
                      {/* 播放三键微凹槽 + 中心白瓷圆盘，呼应主界面底栏主次层次 */}
                      <div
                        className={`shrink-0 rounded-full flex items-center justify-between ${
                          isVerticalToolbar
                            ? "w-[24px] h-[74px] py-[2px] flex-col"
                            : "w-[74px] h-[24px] px-[2px] flex-row"
                        }`}
                        style={playWellStyle}
                      >
                        <button
                          type="button"
                          tabIndex={isLocked ? -1 : 0}
                          onClick={handlePrev}
                          {...getBtnHoverProps("prev")}
                          aria-label={t("lyricToolbar.previous")}
                          className="w-[22px] h-[22px] rounded-full flex items-center justify-center quartz-hover-surface outline-none shrink-0 transition-transform duration-100 active:scale-[0.94]"
                          style={getIconBtnStyle("prev", "normal")}
                        >
                          <svg
                            className="relative z-10 pointer-events-none"
                            width="12"
                            height="12"
                            viewBox="0 0 24 24"
                            fill="currentColor"
                          >
                            <path d="M6 6h2v12H6zm3.5 6 8.5 6V6z" />
                          </svg>
                        </button>

                        <button
                          type="button"
                          tabIndex={isLocked ? -1 : 0}
                          onClick={handleTogglePlay}
                          {...getBtnHoverProps("play")}
                          aria-label={isPlaying ? t("lyricToolbar.pause") : t("lyricToolbar.play")}
                          className="w-[22px] h-[22px] rounded-full flex items-center justify-center outline-none shrink-0 transition-transform duration-100 active:scale-[0.93]"
                          style={playDiscStyle}
                        >
                          {isPlaying ? (
                            <svg
                              className="relative z-10 pointer-events-none"
                              width="12"
                              height="12"
                              viewBox="0 0 24 24"
                              fill="currentColor"
                            >
                              <rect x="6.5" y="5.5" width="3.8" height="13" rx="1.2" />
                              <rect x="13.7" y="5.5" width="3.8" height="13" rx="1.2" />
                            </svg>
                          ) : (
                            <svg
                              className="relative z-10 pointer-events-none translate-x-[0.5px]"
                              width="12"
                              height="12"
                              viewBox="0 0 24 24"
                              fill="currentColor"
                            >
                              <path d="M8 5.5v13l10.5-6.5z" />
                            </svg>
                          )}
                        </button>

                        <button
                          type="button"
                          tabIndex={isLocked ? -1 : 0}
                          onClick={handleNext}
                          {...getBtnHoverProps("next")}
                          aria-label={t("lyricToolbar.next")}
                          className="w-[22px] h-[22px] rounded-full flex items-center justify-center quartz-hover-surface outline-none shrink-0 transition-transform duration-100 active:scale-[0.94]"
                          style={getIconBtnStyle("next", "normal")}
                        >
                          <svg
                            className="relative z-10 pointer-events-none"
                            width="12"
                            height="12"
                            viewBox="0 0 24 24"
                            fill="currentColor"
                          >
                            <path d="M16 6h2v12h-2zm-1.5 6L6 6v12z" />
                          </svg>
                        </button>
                      </div>

                      <div
                        className={`shrink-0 ${
                          isVerticalToolbar
                            ? "w-[12px] h-px mt-[5px] mb-[4px]"
                            : "w-px h-[12px] ml-[5px] mr-[4px]"
                        }`}
                        style={{ backgroundColor: dividerColor }}
                      />
                    </motion.div>

                    {/* 中心占位槽：为顶层静止锁定按钮预留空间 */}
                    <div className="w-[24px] h-[24px] shrink-0" aria-hidden="true" />

                    <motion.div
                      initial={false}
                      animate={
                        isVerticalToolbar
                          ? { opacity: isLocked ? 0 : 1, x: 0, y: isLocked ? -10 : 0 }
                          : { opacity: isLocked ? 0 : 1, x: isLocked ? -10 : 0, y: 0 }
                      }
                      transition={{
                        opacity: { duration: isLocked ? 0.11 : 0.16, ease: "easeOut" },
                        x: { duration: 0.2, ease: COLLAPSE_EASE },
                        y: { duration: 0.2, ease: COLLAPSE_EASE },
                      }}
                      transformTemplate={gpuTranslateTemplate}
                      className={`shrink-0 flex items-center justify-start ${
                        isVerticalToolbar ? "h-[84px] flex-col" : "w-[84px] flex-row"
                      } ${isLocked ? "pointer-events-none" : ""}`}
                      aria-hidden={isLocked}
                    >
                      <div
                        className={`shrink-0 ${
                          isVerticalToolbar
                            ? "w-[12px] h-px mt-[4px] mb-[5px]"
                            : "w-px h-[12px] ml-[4px] mr-[5px]"
                        }`}
                        style={{ backgroundColor: dividerColor }}
                      />

                      <div
                        className={`shrink-0 flex items-center justify-between ${
                          isVerticalToolbar
                            ? "w-[24px] h-[74px] py-[1px] flex-col"
                            : "w-[74px] h-[24px] px-[1px] flex-row"
                        }`}
                      >
                        <button
                          type="button"
                          tabIndex={isLocked ? -1 : 0}
                          disabled={winState.taskbarAutoHide}
                          onClick={handleToggleMode}
                          {...getBtnHoverProps("mode")}
                          aria-label={
                            winState.taskbarAutoHide
                              ? t("lyricToolbar.taskbarAutoHideForced")
                              : isTaskbar
                              ? t("lyricToolbar.switchToDesktop")
                              : t("lyricToolbar.switchToTaskbar")
                          }
                          className="w-[24px] h-[24px] rounded-full flex items-center justify-center quartz-hover-surface outline-none shrink-0 transition-transform duration-100 active:scale-[0.94] disabled:opacity-35"
                          style={getIconBtnStyle("mode", "normal")}
                        >
                          {isTaskbar ? (
                            <svg
                              className="relative z-10 pointer-events-none"
                              width="13"
                              height="13"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.9"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <rect x="4" y="4" width="16" height="12" rx="2" />
                              <path d="M8 20h8" />
                              <path d="M12 10l3-3m0 0h-2.5m2.5 0v2.5" />
                            </svg>
                          ) : (
                            <svg
                              className="relative z-10 pointer-events-none"
                              width="13"
                              height="13"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.9"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <rect x="3" y="4" width="18" height="16" rx="2" />
                              <path d="M3 15h18" />
                              <path d="M9 17.5h6" />
                            </svg>
                          )}
                        </button>

                        <button
                          type="button"
                          tabIndex={isLocked ? -1 : 0}
                          disabled={!hasTrack}
                          onClick={handleToggleFavorite}
                          {...getBtnHoverProps("favorite")}
                          aria-label={isFavorite ? t("lyricToolbar.unfavorite") : t("lyricToolbar.favorite")}
                          className="w-[24px] h-[24px] rounded-full flex items-center justify-center quartz-hover-surface outline-none shrink-0 transition-transform duration-100 active:scale-[0.94] disabled:opacity-35"
                          style={getIconBtnStyle("favorite", "favorite")}
                        >
                          <svg
                            className="relative z-10 pointer-events-none"
                            width="13"
                            height="13"
                            viewBox="0 0 24 24"
                            fill={isFavorite ? "currentColor" : "none"}
                            stroke="currentColor"
                            strokeWidth="1.9"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
                          </svg>
                        </button>

                        <button
                          type="button"
                          tabIndex={isLocked ? -1 : 0}
                          onClick={handleClose}
                          {...getBtnHoverProps("close")}
                          aria-label={t("lyricToolbar.close")}
                          className="w-[24px] h-[24px] rounded-full flex items-center justify-center quartz-hover-surface outline-none shrink-0 transition-transform duration-100 active:scale-[0.94]"
                          style={getIconBtnStyle("close", "close")}
                        >
                          <svg
                            className="relative z-10 pointer-events-none"
                            width="13"
                            height="13"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.95"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M18 6 6 18" />
                            <path d="m6 6 12 12" />
                          </svg>
                        </button>
                      </div>
                    </motion.div>
                  </div>
                </div>
              </motion.div>

              {/* 独立中心锚点：与外框宽度动画解耦，用整像素 inset-0 m-auto 居中避免 -50% 亚像素漂移 */}
              <div className="absolute inset-0 m-auto w-[24px] h-[24px] z-20 pointer-events-auto flex items-center justify-center">
                <button
                  type="button"
                  onClick={handleToggleLock}
                  {...getBtnHoverProps("lock")}
                  data-testid="lyric-toolbar-lock-btn"
                  aria-label={isLocked ? t("lyricToolbar.unlock") : t("lyricToolbar.lock")}
                  className="relative w-[24px] h-[24px] rounded-full flex items-center justify-center quartz-hover-surface outline-none transition-transform duration-100 active:scale-[0.94]"
                  style={getIconBtnStyle("lock", "lock")}
                >
                  <svg
                    className="relative z-10 pointer-events-none"
                    width="13"
                    height="13"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <rect x="5" y="11" width="14" height="10" rx="2" />
                    <motion.path
                      d="M8 11V7a4 4 0 0 1 8 0v4"
                      initial={false}
                      animate={{ pathLength: isLocked ? 0.76 : 1 }}
                      transition={{ duration: 0.18, ease: COLLAPSE_EASE }}
                    />
                  </svg>
                </button>
              </div>
            </motion.div>
          )
        )}
      </AnimatePresence>
    </div>
  );
};
