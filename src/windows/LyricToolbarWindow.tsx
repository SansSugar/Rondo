import React, { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { useSettingsStore } from "../stores/useSettingsStore";
import { AppConfig } from "../types/settings";
import {
  DEFAULT_LYRIC_WINDOW_STATE,
  LyricPlaybackStatePayload,
  LyricWindowState,
} from "../types/lyric";
import { DEFAULT_AMBIENT_PALETTE } from "../utils/colorPaletteCore";
import { useResolvedTheme } from "../utils/theme";
import { useTranslation } from "../i18n";
import {
  buildToolbarIconBtnStyle,
  COLLAPSE_EASE,
  DARK_TOOLBAR_PALETTE,
  gpuTranslateTemplate,
  LIGHT_TOOLBAR_PALETTE,
  TOOLBAR_CAPSULE_VARIANTS,
  TOOLBAR_LENGTH_PX,
  TOOLBAR_THICKNESS_PX,
  ToolbarIconRole,
  ToolbarMotionSpec,
} from "./lyricToolbar/toolbarPalette";
import { TaskbarSnapPreview } from "./lyricToolbar/TaskbarSnapPreview";
import {
  CloseGlyph,
  FavoriteGlyph,
  LockGlyph,
  ModeSwitchGlyph,
  NextGlyph,
  PlayPauseGlyph,
  PrevGlyph,
} from "./lyricToolbar/ToolbarIcons";

/**
 * 独立歌词悬浮工具栏窗口 (`lyric-toolbar`)。
 * 悬停时显示 7 键对称环境微染石英釉面胶囊 (224×34px)，锁定态收拢为 34×34px 圆钮，拖拽磁吸时切换为任务栏槽位预览框。
 */
export const LyricToolbarWindow: React.FC = () => {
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
  const showToolbarRef = useRef<boolean>(false);
  const [isClosingLocally, setIsClosingLocally] = useState<boolean>(false);
  const [enterReady, setEnterReady] = useState<boolean>(false);
  const [hoveredBtn, setHoveredBtn] = useState<string | null>(null);
  const resolvedTheme = useResolvedTheme();
  const isDarkTheme = resolvedTheme === "dark";
  const { t } = useTranslation();

  // 仅监听低频跨窗口事件，不订阅 60fps 音频流
  useEffect(() => {
    let active = true;
    let unlistenWinState: (() => void) | undefined;
    let unlistenPlayback: (() => void) | undefined;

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
        lockPendingRef.current ? { ...event.payload, locked: prev.locked } : event.payload
      );
      applyBackendLyricState(event.payload);
    }).then((fn) => {
      if (active) unlistenWinState = fn;
      else fn();
    });

    listen<LyricPlaybackStatePayload>("lyric://playback-state", (event) => {
      if (!active || !event.payload) return;
      setIsPlaying(Boolean(event.payload.isPlaying));
      if (typeof event.payload.isFavorite === "boolean") setIsFavorite(event.payload.isFavorite);
      if (typeof event.payload.hasTrack === "boolean") setHasTrack(event.payload.hasTrack);
      if (event.payload.accentColor) setLightAccentColor(event.payload.accentColor);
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
      unlistenPlayback?.();
    };
  }, [applyBackendLyricState]);

  useEffect(() => {
    if (winState.effectiveVisible) {
      emit("lyric://request-playback-state").catch(() => {});
    }
  }, [winState.effectiveVisible]);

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
  const isFastExit =
    isClosingLocally ||
    winState.visibilityExiting ||
    winState.modeSwitching ||
    winState.isDragging ||
    winState.snapDocking ||
    !winState.effectiveVisible;
  showToolbarRef.current = showToolbar;

  useEffect(() => {
    if (!showToolbar) {
      setEnterReady(false);
      return;
    }
    let raf1 = 0;
    let raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        setEnterReady(true);
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [showToolbar]);

  useEffect(() => {
    if (!isClosingLocally) return;
    if (
      !winState.effectiveVisible ||
      (!closePendingRef.current && winState.visible && !winState.visibilityExiting)
    ) {
      setIsClosingLocally(false);
    }
  }, [isClosingLocally, winState.effectiveVisible, winState.visible, winState.visibilityExiting]);

  useEffect(() => {
    if (!showToolbar) setHoveredBtn(null);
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
  }, [
    isSnapPreviewMode,
    winState.taskbarEdge,
    winState.slotWidthLogical,
    winState.slotHeightLogical,
  ]);

  const toolbarSide =
    winState.toolbarSide ?? (winState.toolbarAbove !== false ? "top" : "bottom");
  const isVerticalToolbar = isTaskbar && (toolbarSide === "left" || toolbarSide === "right");

  const anchorOffsetX = toolbarSide === "right" ? -7 : toolbarSide === "left" ? 7 : 0;
  const anchorOffsetY = toolbarSide === "top" ? 7 : toolbarSide === "bottom" ? -7 : 0;
  const motionSpec: ToolbarMotionSpec = {
    fast: isFastExit,
    x: anchorOffsetX,
    y: anchorOffsetY,
  };

  const handlePrev = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!showToolbarRef.current) return;
    emit("player://control-action", "previous").catch(() => {});
  };

  const handleTogglePlay = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!showToolbarRef.current) return;
    setIsPlaying((prev) => !prev);
    emit("player://control-action", "toggle_play").catch(() => {});
  };

  const handleNext = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!showToolbarRef.current) return;
    emit("player://control-action", "next").catch(() => {});
  };

  const handleToggleMode = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!showToolbarRef.current) return;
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
    if (!showToolbarRef.current || !hasTrack) return;
    setIsFavorite((prev) => !prev);
    emit("player://control-action", "toggle_favorite").catch(() => {});
  };

  const handleToggleLock = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!showToolbarRef.current || lockPendingRef.current) return;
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
    if (!showToolbarRef.current || isClosingLocally) return;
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
  const palette = isDarkTheme ? DARK_TOOLBAR_PALETTE : LIGHT_TOOLBAR_PALETTE;
  const toolbarSurfaceStyle: React.CSSProperties = {
    background: palette.surfaceBackground,
    border: `1px solid ${palette.surfaceBorderColor}`,
    boxShadow: palette.surfaceInnerShadow,
    transition: "border-color 220ms ease, box-shadow 220ms ease",
  };
  const playWellStyle: React.CSSProperties = {
    backgroundColor: palette.playWellBg,
    boxShadow: palette.playWellShadow,
    transition: "background-color 220ms ease, box-shadow 220ms ease",
  };
  const playDiscHovered = hoveredBtn === "play";
  const playDiscStyle: React.CSSProperties = {
    color: playDiscHovered ? palette.iconPrimaryHover : palette.iconPrimary,
    background: playDiscHovered ? palette.playDiscHoverBg : palette.playDiscBg,
    border: playDiscHovered ? palette.playDiscHoverBorder : palette.playDiscBorder,
    boxShadow: playDiscHovered ? palette.playDiscHoverShadow : palette.playDiscShadow,
    transition:
      "border-color 180ms cubic-bezier(0.16, 1, 0.3, 1), box-shadow 180ms cubic-bezier(0.16, 1, 0.3, 1), color 150ms cubic-bezier(0.4, 0, 0.2, 1)",
  };
  const getIconBtnStyle = (id: string, role: ToolbarIconRole) =>
    buildToolbarIconBtnStyle(palette, hoveredBtn === id, role, isFavorite, isLocked);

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
      <AnimatePresence custom={motionSpec}>
        {isSnapPreviewMode ? (
          <TaskbarSnapPreview
            previewBoxSize={previewBoxSize}
            isSnapReady={isSnapReady}
            isLightTaskbar={winState.backdropTone === "light"}
            lightAccentColor={lightAccentColor}
            desktopLyricColor={desktopLyricColor}
            desktopLyricGlowRgb={desktopLyricGlowRgb}
          />
        ) : (
          showToolbar && (
            <motion.div
              key={`lyric-toolbar-capsule-${isVerticalToolbar ? "v" : "h"}`}
              custom={motionSpec}
              variants={TOOLBAR_CAPSULE_VARIANTS}
              initial="hidden"
              animate={enterReady ? "visible" : "hidden"}
              exit="exit"
              transformTemplate={gpuTranslateTemplate}
              style={{ willChange: "transform, opacity" }}
              className={`absolute inset-0 m-auto flex items-center justify-center pointer-events-none ${
                isVerticalToolbar ? "w-[34px] h-[224px]" : "w-[224px] h-[34px]"
              }`}
            >
              <motion.div
                key={isVerticalToolbar ? "shell-vertical" : "shell-horizontal"}
                initial={false}
                animate={
                  isVerticalToolbar
                    ? {
                        width: TOOLBAR_THICKNESS_PX,
                        height: isLocked ? TOOLBAR_THICKNESS_PX : TOOLBAR_LENGTH_PX,
                      }
                    : {
                        width: isLocked ? TOOLBAR_THICKNESS_PX : TOOLBAR_LENGTH_PX,
                        height: TOOLBAR_THICKNESS_PX,
                      }
                }
                transition={{ duration: 0.2, ease: COLLAPSE_EASE }}
                onPointerLeave={() => setHoveredBtn(null)}
                className={`relative rounded-full flex items-center justify-center ${
                  isVerticalToolbar ? "w-[34px]" : "h-[34px]"
                } ${isLocked ? "pointer-events-none" : "pointer-events-auto"}`}
                style={{
                  boxShadow: palette.outerShadow,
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
                        ? "w-[34px] h-[224px] py-[3px] flex-col"
                        : "w-[224px] h-[34px] px-[3px] flex-row"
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
                      className={`shrink-0 flex items-center justify-start ${
                        isVerticalToolbar ? "h-[95px] flex-col" : "w-[95px] flex-row"
                      } ${isLocked ? "pointer-events-none" : ""}`}
                      aria-hidden={isLocked}
                    >
                      <div
                        className={`shrink-0 rounded-full flex items-center justify-between ${
                          isVerticalToolbar
                            ? "w-[28px] h-[88px] py-[3px] flex-col"
                            : "w-[88px] h-[28px] px-[3px] flex-row"
                        }`}
                        style={playWellStyle}
                      >
                        <button
                          type="button"
                          tabIndex={isLocked ? -1 : 0}
                          onClick={handlePrev}
                          {...getBtnHoverProps("prev")}
                          aria-label={t("lyricToolbar.previous")}
                          className="w-[26px] h-[26px] rounded-full flex items-center justify-center quartz-hover-surface outline-none shrink-0 transition-transform duration-100 active:scale-[0.94]"
                          style={getIconBtnStyle("prev", "playbackSub")}
                        >
                          <PrevGlyph />
                        </button>

                        <button
                          type="button"
                          tabIndex={isLocked ? -1 : 0}
                          onClick={handleTogglePlay}
                          {...getBtnHoverProps("play")}
                          aria-label={isPlaying ? t("lyricToolbar.pause") : t("lyricToolbar.play")}
                          className="w-[24px] h-[24px] rounded-full flex items-center justify-center outline-none shrink-0 transition-transform duration-100 active:scale-[0.93]"
                          style={playDiscStyle}
                        >
                          <PlayPauseGlyph isPlaying={isPlaying} />
                        </button>

                        <button
                          type="button"
                          tabIndex={isLocked ? -1 : 0}
                          onClick={handleNext}
                          {...getBtnHoverProps("next")}
                          aria-label={t("lyricToolbar.next")}
                          className="w-[26px] h-[26px] rounded-full flex items-center justify-center quartz-hover-surface outline-none shrink-0 transition-transform duration-100 active:scale-[0.94]"
                          style={getIconBtnStyle("next", "playbackSub")}
                        >
                          <NextGlyph />
                        </button>
                      </div>
                    </motion.div>

                    <div className="w-[28px] h-[28px] shrink-0" aria-hidden="true" />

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
                      className={`shrink-0 flex items-center justify-end ${
                        isVerticalToolbar ? "h-[95px] flex-col" : "w-[95px] flex-row"
                      } ${isLocked ? "pointer-events-none" : ""}`}
                      aria-hidden={isLocked}
                    >
                      <div
                        className={`shrink-0 flex items-center justify-between ${
                          isVerticalToolbar
                            ? "w-[28px] h-[88px] flex-col"
                            : "w-[88px] h-[28px] flex-row"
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
                          className="w-[28px] h-[28px] rounded-full flex items-center justify-center quartz-hover-surface outline-none shrink-0 transition-transform duration-100 active:scale-[0.94] disabled:opacity-35"
                          style={getIconBtnStyle("mode", "normal")}
                        >
                          <ModeSwitchGlyph isTaskbar={isTaskbar} />
                        </button>

                        <button
                          type="button"
                          tabIndex={isLocked ? -1 : 0}
                          disabled={!hasTrack}
                          onClick={handleToggleFavorite}
                          {...getBtnHoverProps("favorite")}
                          aria-label={isFavorite ? t("lyricToolbar.unfavorite") : t("lyricToolbar.favorite")}
                          className="w-[28px] h-[28px] rounded-full flex items-center justify-center quartz-hover-surface outline-none shrink-0 transition-transform duration-100 active:scale-[0.94] disabled:opacity-35"
                          style={getIconBtnStyle("favorite", "favorite")}
                        >
                          <FavoriteGlyph isFavorite={isFavorite} />
                        </button>

                        <button
                          type="button"
                          tabIndex={isLocked ? -1 : 0}
                          onClick={handleClose}
                          {...getBtnHoverProps("close")}
                          aria-label={t("lyricToolbar.close")}
                          className="w-[28px] h-[28px] rounded-full flex items-center justify-center quartz-hover-surface outline-none shrink-0 transition-transform duration-100 active:scale-[0.94]"
                          style={getIconBtnStyle("close", "close")}
                        >
                          <CloseGlyph />
                        </button>
                      </div>
                    </motion.div>
                  </div>
                </div>
              </motion.div>

              <div className="absolute inset-0 m-auto w-[28px] h-[28px] z-20 pointer-events-auto flex items-center justify-center">
                <button
                  type="button"
                  onClick={handleToggleLock}
                  {...getBtnHoverProps("lock")}
                  data-testid="lyric-toolbar-lock-btn"
                  aria-label={isLocked ? t("lyricToolbar.unlock") : t("lyricToolbar.lock")}
                  className="relative w-[28px] h-[28px] rounded-full flex items-center justify-center quartz-hover-surface outline-none transition-transform duration-100 active:scale-[0.94]"
                  style={getIconBtnStyle("lock", "lock")}
                >
                  <LockGlyph isLocked={isLocked} />
                </button>
              </div>
            </motion.div>
          )
        )}
      </AnimatePresence>
    </div>
  );
};
