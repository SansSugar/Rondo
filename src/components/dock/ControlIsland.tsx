import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence, useMotionValue, usePresence, animate } from "framer-motion";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { usePlayerStore } from "../../stores/usePlayerStore";
import { realtimeBus } from "../../stores/realtimeBus";
import { useLibraryStore, getPlayModeLabel, PlayMode } from "../../stores/useLibraryStore";
import { useTranslation } from "../../i18n";
import { useSettingsStore } from "../../stores/useSettingsStore";
import { ProgressBar } from "./ProgressBar";
import { QuartzPod } from "./QuartzPod";
import { SubButtonTooltip } from "./SubButtonTooltip";
import { AnimatedRefreshText } from "./AnimatedTooltipText";
import { isWindowJustFocused } from "../../utils/windowFocusGrace";
import { measureQuartzTooltipWidth } from "../../utils/pillMeasure";
import { useResolvedTheme } from "../../utils/theme";
import {
  evalCubicBezier,
  MORPH_CURVES,
  SMALL_MENU_DEFAULT_WIDTH,
  SMALL_MENU_HEIGHT,
  TOOLTIP_HEIGHT,
} from "../../utils/morphMotion";

interface ControlIslandProps {
  onToggleLibrary?: () => void;
  onToggleEq?: () => void;
  onToggleSettings?: () => void;
  onAdjustLyricOffset?: (deltaMs: number) => void;
  activePanel?: "library" | "eq" | "settings" | null;
  isPanelExiting?: boolean;
  onRequestAction?: (
    action:
      | {
          type: "panel";
          panel: "library" | "eq" | "settings";
          openedFromTooltip?: boolean;
          openedFromPopover?: { id: "volume" | "more"; width: number; height: number; radius: number };
        }
      | { type: "popover"; popover: "volume" | "more" | "mode" },
    buttonRect?: DOMRect
  ) => boolean;
}

type DockItemId =
  | "playback"
  | "mode"
  | "favorite"
  | "volume"
  | "eq"
  | "library"
  | "desktop-lyric"
  | "more"
  | "settings";

const DEFAULT_ORDER: DockItemId[] = [
  "library",
  "desktop-lyric",
  "favorite",
  "mode",
  "playback",
  "volume",
  "eq",
  "more",
  "settings",
];

// 存在二级菜单/面板的控件栏按钮集合（底部显示悬停短条与激活生长长条）
const SUBMENU_DOCK_IDS = new Set<DockItemId>([
  "volume",
  "eq",
  "library",
  "more",
  "settings",
]);

const ITEM_WIDTH_PLAYBACK = 128;
const ITEM_WIDTH_SINGLE = 36;
const ITEM_GAP = 12;
const DOCK_PADDING_X = 14;
const DOCK_FULL_WIDTH = 540;

const MOTION_CONFIG = {
  singleSlotSize: 39,
  playbackSlotWidth: 131,
  playbackSlotHeight: 45,
  borderWidth: 1.5,
  borderOpacity: 0.46,
  dashPattern: "4 4",
  glassBlur: 8,
  glassSaturate: 140,
  dimGrayscale: 22,
  dimBlur: 0,
  dimDelayFactor: 24,
  dimDuration: 220,
  dimOpacity: 0.42,
  awakeDelayFactor: 28,
  awakeDuration: 260,
  exitScale: 1.28,
  exitDuration: 320,
  exitBlur: 1.5,
  exitEasing: [0.16, 1, 0.3, 1] as [number, number, number, number],
  inPlaceFlyDuration: 120,
  dragFlyDuration: 180,
} as const;

const getItemWidth = (id: DockItemId): number => {
  return id === "playback" ? ITEM_WIDTH_PLAYBACK : ITEM_WIDTH_SINGLE;
};

const computeSlotHoverOffset = (
  contentX: number,
  mouseY: number,
  itemCenter: number,
  targetWidth: number,
  isPlayback: boolean
) => {
  let waveLiftY = 0;
  let waveScale = 1;
  let magPullX = 0;
  let magPullY = 0;

  const dist = Math.abs(contentX - itemCenter);
  const WAVE_RADIUS = 76;
  if (dist < WAVE_RADIUS) {
    const cosVal = (1 + Math.cos((Math.PI * dist) / WAVE_RADIUS)) * 0.5;
    const wave = cosVal * cosVal;
    waveLiftY = -3.6 * wave;
    waveScale = isPlayback ? 1 + 0.045 * wave : 1 + 0.13 * wave;
  }

  const pullRadius = targetWidth * 0.65;
  if (dist < pullRadius) {
    const pullEnv = 1 - (dist / pullRadius) * (dist / pullRadius);
    const slotOffsetX = contentX - itemCenter;
    const slotOffsetY = mouseY - 21;
    magPullX = Math.max(-2.8, Math.min(2.8, slotOffsetX * 0.18 * pullEnv));
    magPullY = Math.max(-2.2, Math.min(2.2, slotOffsetY * 0.18 * pullEnv));
  }

  return {
    waveLiftY,
    waveScale,
    magPullX,
    magPullY,
    totalX: magPullX,
    totalY: waveLiftY + magPullY,
  };
};

// 文本悬浮提示气泡：通过离屏同构测宽与 MotionValue 驱动宽度过渡，避免容器重排
const MeasuredTooltipBubble: React.FC<{ text: string; instant?: boolean }> = ({
  text,
  instant = false,
}) => {
  const measureRef = useRef<HTMLDivElement>(null);
  const widthMv = useMotionValue<number>(measureQuartzTooltipWidth(text));
  const widthCtrlRef = useRef<ReturnType<typeof animate> | null>(null);
  const lastTextRef = useRef(text);
  const chars = useMemo(() => Array.from(text), [text]);

  useLayoutEffect(() => {
    if (!measureRef.current) return;
    const w = measureRef.current.getBoundingClientRect().width;
    if (w > 0) {
      const targetW = Math.ceil(w);
      if (lastTextRef.current === text) {
        widthMv.set(targetW);
      } else {
        lastTextRef.current = text;
        widthCtrlRef.current?.stop();
        widthCtrlRef.current = animate(widthMv, targetW, {
          duration: 0.24,
          ease: [0.16, 1, 0.3, 1],
        });
      }
    }
  }, [text, widthMv]);

  useEffect(() => {
    return () => {
      widthCtrlRef.current?.stop();
    };
  }, []);

  return (
    <div
      style={{
        position: "absolute",
        left: -120,
        right: -120,
        bottom: "calc(100% + 44px)",
        display: "flex",
        justifyContent: "center",
        zIndex: 70,
        pointerEvents: "none",
      }}
    >
      {/* 隐藏测宽层：与渲染层同构的逐字 inline-block 排版，消除测宽误差 */}
      <div
        ref={measureRef}
        aria-hidden="true"
        className="pointer-events-none invisible fixed whitespace-nowrap h-[27px] px-2.5 border border-transparent box-border inline-flex items-center justify-center text-[11px] font-medium tracking-[0.01em]"
        style={{ left: -9999, top: -9999 }}
      >
        <span className="inline-flex items-center">
          {chars.map((char, idx) => (
            <span key={idx} className="inline-block">
              {char === " " ? "\u00A0" : char}
            </span>
          ))}
        </span>
      </div>

      <motion.div
        initial={instant ? false : { opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        variants={{
          exit: (
            mode?: "panel-handoff" | "popover-handoff" | "panel" | "popover" | "normal"
          ) =>
            mode === "panel-handoff" || mode === "popover-handoff"
              ? { opacity: 0, transition: { duration: 0 } }
              : mode === "panel"
              ? { opacity: 0, transition: { duration: 0.06, ease: "easeOut" } }
              : mode === "popover"
              ? { opacity: 0, y: -3, scale: 0.94, transition: { duration: 0.12, ease: [0.4, 0, 1, 1] } }
              : { opacity: 0, y: 2, transition: { duration: 0.15, ease: [0.22, 1, 0.36, 1] } },
        }}
        exit="exit"
        transition={{ duration: 0.15, ease: [0.22, 1, 0.36, 1] }}
      >
        <motion.div
          style={{
            position: "relative",
            left: "auto",
            bottom: "auto",
            transform: "none",
            overflow: "hidden",
            width: widthMv,
          }}
          className="quartz-popover-bubble quartz-tooltip-pill"
        >
          <AnimatedRefreshText text={text} />
        </motion.div>
      </motion.div>
    </div>
  );
};

/** 胶囊宽高形变连续浮点插值：消除 2px/1px 阶梯量化引起的边框与内层图标跳动。 */
function interpolateSmallMenuSize(
  fromW: number,
  toW: number,
  fromH: number,
  toH: number,
  p: number
): { width: number; height: number } {
  const width = Math.round((fromW + (toW - fromW) * p) * 100) / 100;
  const height = Math.round((fromH + (toH - fromH) * p) * 100) / 100;
  return { width, height };
}

// volume / more 共用的小型二级菜单胶囊容器：
// - 初次开闭：由 progressMv (0 <-> 1) 同步插值宽高，避免超调
// - volume <-> more 互切：复用同一实例，在两按钮中心间横移并插值宽度，内容交叉切换
// - 与大型面板互切：支持从大面板直接接力显影，或向大面板零帧交接卸载
const MorphableSmallMenuBubble: React.FC<{
  id: "volume" | "more";
  tooltipText: string;
  openedFromTooltip: boolean;
  openedFromPanel?: boolean;
  targetCenterX: number;
  onWheel?: React.WheelEventHandler<HTMLDivElement>;
  onPointerEnter?: React.PointerEventHandler<HTMLDivElement>;
  onPointerMove?: React.PointerEventHandler<HTMLDivElement>;
  onPointerDown?: React.PointerEventHandler<HTMLDivElement>;
  onClick?: React.MouseEventHandler<HTMLDivElement>;
  consumePanelHandoffExit: () => boolean;
  shouldRestoreTooltipOnExit: (exitingId: "volume" | "more") => boolean;
  onRestoreTooltipInstant: (id: "volume" | "more", text: string) => void;
  bubbleShellRef?: React.MutableRefObject<HTMLDivElement | null>;
  children: React.ReactNode;
}> = ({
  id,
  tooltipText,
  openedFromTooltip,
  openedFromPanel = false,
  targetCenterX,
  onWheel,
  onPointerEnter,
  onPointerMove,
  onPointerDown,
  onClick,
  consumePanelHandoffExit,
  shouldRestoreTooltipOnExit,
  onRestoreTooltipInstant,
  bubbleShellRef,
  children,
}) => {
  const [isPresent, safeToRemove] = usePresence();

  const shellRef = useRef<HTMLDivElement | null>(null);
  const contentHostRefs = useRef<Record<"volume" | "more", HTMLDivElement | null>>({
    volume: null,
    more: null,
  });
  const activeAnimsRef = useRef<Array<{ stop: () => void }>>([]);
  const leftAnimRef = useRef<{ stop: () => void } | null>(null);
  const unsubProgressRef = useRef<(() => void) | null>(null);

  const prevIdRef = useRef<"volume" | "more">(id);
  const latestIdRef = useRef<"volume" | "more">(id);
  latestIdRef.current = id;
  const latestTooltipTextRef = useRef<string>(tooltipText);
  latestTooltipTextRef.current = tooltipText;
  const openedFromPanelRef = useRef<boolean>(openedFromPanel);
  openedFromPanelRef.current = openedFromPanel;
  const targetCenterXRef = useRef<number>(targetCenterX);
  targetCenterXRef.current = targetCenterX;

  const tipWidthRef = useRef<number>(measureQuartzTooltipWidth(tooltipText));
  const menuWidthRef = useRef<number>(SMALL_MENU_DEFAULT_WIDTH[id]);

  const leftMv = useMotionValue<number>(targetCenterX);
  const progressMv = useMotionValue(openedFromPanel ? 1 : 0);
  const widthMv = useMotionValue(
    openedFromPanel ? SMALL_MENU_DEFAULT_WIDTH[id] : tipWidthRef.current
  );
  const heightMv = useMotionValue(openedFromPanel ? SMALL_MENU_HEIGHT : TOOLTIP_HEIGHT);
  const shellOpacityMv = useMotionValue(openedFromTooltip || openedFromPanel ? 1 : 0);
  const shellScaleMv = useMotionValue(1);
  const tipTextOpacityMv = useMotionValue(openedFromTooltip && !openedFromPanel ? 1 : 0);
  const tipTextYMv = useMotionValue(0);
  const tipTextScaleMv = useMotionValue(1);
  const contentOpacityMv = useMotionValue(0);
  const contentYMv = useMotionValue(0);
  const contentScaleMv = useMotionValue<number>(
    openedFromPanel ? 1 : MORPH_CURVES.smallContentScaleStart
  );

  const stopActiveAnims = () => {
    for (const ctrl of activeAnimsRef.current) {
      ctrl.stop();
    }
    activeAnimsRef.current = [];
  };

  const measureCurrentMenuWidth = (menuId: "volume" | "more") => {
    const hostEl = contentHostRefs.current[menuId];
    if (hostEl) {
      // offsetWidth 不受外层 scale(0.92) 变换影响，避免互切测量偏小
      const rawW = Math.ceil(hostEl.offsetWidth);
      if (rawW > 0) {
        return rawW + 2;
      }
    }
    return SMALL_MENU_DEFAULT_WIDTH[menuId];
  };

  // 入场与退场生命周期：仅依赖 isPresent，避免 volume/more 互切时重置外壳动画
  useLayoutEffect(() => {
    let cancelled = false;
    stopActiveAnims();
    leftAnimRef.current?.stop();
    leftAnimRef.current = null;
    unsubProgressRef.current?.();
    unsubProgressRef.current = null;

    const currentId = latestIdRef.current;
    const currentTipText = latestTooltipTextRef.current;
    const tipW = measureQuartzTooltipWidth(currentTipText);
    tipWidthRef.current = tipW;
    const menuW = measureCurrentMenuWidth(currentId);
    menuWidthRef.current = menuW;

    if (isPresent) {
      prevIdRef.current = currentId;
      leftMv.set(targetCenterXRef.current);

      if (openedFromPanelRef.current) {
        // 由大面板收缩终点直接接力显影，跳过胶囊展开过渡
        if (shellRef.current) {
          shellRef.current.style.overflow = "visible";
        }
        progressMv.set(1);
        widthMv.set(menuW);
        heightMv.set(SMALL_MENU_HEIGHT);
        shellOpacityMv.set(1);
        shellScaleMv.set(1);
        tipTextOpacityMv.set(0);
        tipTextYMv.set(0);
        tipTextScaleMv.set(1);
        contentOpacityMv.set(0);
        contentYMv.set(2);
        contentScaleMv.set(MORPH_CURVES.smallContentScaleStart);

        activeAnimsRef.current = [
          animate(contentOpacityMv, 1, {
            duration: MORPH_CURVES.smallContentEnterDuration,
            ease: [0.22, 1, 0.36, 1],
          }),
          animate(contentYMv, 0, {
            duration: MORPH_CURVES.smallContentEnterDuration,
            ease: [0.22, 1, 0.36, 1],
          }),
          animate(contentScaleMv, 1, {
            duration: 0.15,
            ease: [0.22, 1, 0.36, 1],
          }),
        ];

        return () => {
          cancelled = true;
          stopActiveAnims();
          leftAnimRef.current?.stop();
          leftAnimRef.current = null;
        };
      }

      const syncOpenGeometry = (t: number) => {
        const p = evalCubicBezier(MORPH_CURVES.smallMenuOpen, t);
        const { width, height } = interpolateSmallMenuSize(
          tipW,
          menuW,
          TOOLTIP_HEIGHT,
          SMALL_MENU_HEIGHT,
          p
        );
        widthMv.set(width);
        heightMv.set(height);
        contentScaleMv.set(
          MORPH_CURVES.smallContentScaleStart + (1 - MORPH_CURVES.smallContentScaleStart) * p
        );
      };
      unsubProgressRef.current = progressMv.on("change", syncOpenGeometry);

      if (shellRef.current) {
        shellRef.current.style.overflow = "hidden";
      }
      progressMv.set(0);
      syncOpenGeometry(0);
      shellOpacityMv.set(openedFromTooltip ? 1 : 0);
      shellScaleMv.set(1);
      tipTextOpacityMv.set(openedFromTooltip ? 1 : 0);
      tipTextYMv.set(0);
      tipTextScaleMv.set(1);
      contentOpacityMv.set(0);
      contentYMv.set(2);

      // 方案一（展开）：旧文字 0~55ms 快速向上溶解，55~85ms 纯玻璃膨胀间隙，85~215ms 新控件浮现
      activeAnimsRef.current = [
        animate(progressMv, 1, {
          duration: MORPH_CURVES.smallMenuOpenDuration,
          ease: "linear",
          onComplete: () => {
            if (cancelled) return;
            syncOpenGeometry(1);
            if (shellRef.current) {
              shellRef.current.style.overflow = "visible";
            }
          },
        }),
        animate(contentOpacityMv, 1, {
          delay: MORPH_CURVES.smallContentEnterDelay,
          duration: MORPH_CURVES.smallContentEnterDuration,
          ease: [0.22, 1, 0.36, 1],
        }),
        animate(contentYMv, 0, {
          delay: MORPH_CURVES.smallContentEnterDelay,
          duration: MORPH_CURVES.smallContentEnterDuration,
          ease: [0.22, 1, 0.36, 1],
        }),
      ];

      if (openedFromTooltip) {
        activeAnimsRef.current.push(
          animate(tipTextOpacityMv, 0, {
            duration: MORPH_CURVES.smallTipExitDuration,
            ease: [0.4, 0, 1, 1],
          }),
          animate(tipTextYMv, -3, {
            duration: MORPH_CURVES.smallTipExitDuration,
            ease: [0.4, 0, 1, 1],
          }),
          animate(tipTextScaleMv, 0.92, {
            duration: MORPH_CURVES.smallTipExitDuration,
            ease: [0.4, 0, 1, 1],
          })
        );
      } else {
        activeAnimsRef.current.push(
          animate(shellOpacityMv, 1, {
            duration: 0.065,
            ease: "easeOut",
          })
        );
      }

      return () => {
        cancelled = true;
        unsubProgressRef.current?.();
        unsubProgressRef.current = null;
        stopActiveAnims();
        leftAnimRef.current?.stop();
        leftAnimRef.current = null;
      };
    }

    // 交接给大面板时先置透明并在下一帧卸载，避免与父级 AnimatePresence 提交阶段发生同步卸载冲突
    if (consumePanelHandoffExit()) {
      tipTextOpacityMv.set(0);
      contentOpacityMv.set(0);
      shellOpacityMv.set(0);
      const rafId = requestAnimationFrame(() => {
        if (!cancelled) {
          safeToRemove();
        }
      });
      return () => {
        cancelled = true;
        cancelAnimationFrame(rafId);
        stopActiveAnims();
      };
    }

    // 退场前切回 overflow: hidden，防止内容溢出收缩边界
    if (shellRef.current) {
      shellRef.current.style.overflow = "hidden";
    }

    const willRestoreTooltip = shouldRestoreTooltipOnExit(currentId);

    // 悬停还原胶囊时沿用 0~55ms 控件快消 + 55~130ms 容器落锁；直接关闭（点击空白处等）则全程均匀缩隐
    const startW = widthMv.get() > 0 ? widthMv.get() : menuW;
    const startH = heightMv.get() > 0 ? heightMv.get() : SMALL_MENU_HEIGHT;
    const startContentScale = contentScaleMv.get();
    progressMv.set(0);

    const endW = willRestoreTooltip
      ? tipW
      : Math.max(24, Math.min(startW, Math.round(tipW * 0.5)));
    const endH = willRestoreTooltip ? TOOLTIP_HEIGHT : 14;
    const closeCurve = willRestoreTooltip
      ? MORPH_CURVES.smallMenuClose
      : MORPH_CURVES.smallMenuDismiss;
    const smallCloseDur = willRestoreTooltip
      ? MORPH_CURVES.smallMenuCloseDuration
      : MORPH_CURVES.smallMenuDismissDuration;

    const syncExitGeometry = (u: number) => {
      const pClose = evalCubicBezier(closeCurve, u);
      const { width, height } = interpolateSmallMenuSize(
        startW,
        endW,
        startH,
        endH,
        pClose
      );
      widthMv.set(width);
      heightMv.set(height);
      contentScaleMv.set(
        startContentScale + (MORPH_CURVES.smallContentScaleStart - startContentScale) * pClose
      );
    };
    const unsubExit = progressMv.on("change", syncExitGeometry);

    let finishedParts = 0;
    const onExitPartDone = () => {
      if (cancelled) return;
      finishedParts += 1;
      if (finishedParts >= 2) {
        syncExitGeometry(1);
        if (willRestoreTooltip) {
          onRestoreTooltipInstant(currentId, currentTipText);
        }
        safeToRemove();
      }
    };

    if (willRestoreTooltip) {
      shellOpacityMv.set(1);
    }
    shellScaleMv.set(1);

    activeAnimsRef.current = [
      animate(contentOpacityMv, 0, {
        duration: MORPH_CURVES.smallContentExitDuration,
        ease: [0.4, 0, 1, 1],
      }),
      animate(progressMv, 1, {
        duration: smallCloseDur,
        ease: "linear",
        onComplete: onExitPartDone,
      }),
    ];

    if (willRestoreTooltip) {
      tipTextOpacityMv.set(0);
      tipTextYMv.set(3);
      tipTextScaleMv.set(0.92);
      activeAnimsRef.current.push(
        animate(tipTextOpacityMv, 1, {
          delay: MORPH_CURVES.smallTipEnterDelay,
          duration: MORPH_CURVES.smallTipEnterDuration,
          ease: [0.33, 1, 0.68, 1],
          onComplete: onExitPartDone,
        }),
        animate(tipTextYMv, 0, {
          delay: MORPH_CURVES.smallTipEnterDelay,
          duration: MORPH_CURVES.smallTipEnterDuration,
          ease: [0.33, 1, 0.68, 1],
        }),
        animate(tipTextScaleMv, 1, {
          delay: MORPH_CURVES.smallTipEnterDelay,
          duration: MORPH_CURVES.smallTipEnterDuration,
          ease: [0.33, 1, 0.68, 1],
        })
      );
    } else {
      tipTextOpacityMv.set(0);
      activeAnimsRef.current.push(
        animate(shellScaleMv, 0.75, {
          duration: smallCloseDur,
          ease: [...MORPH_CURVES.smallMenuDismiss],
        }),
        animate(shellOpacityMv, 0, {
          delay: 0.02,
          duration: smallCloseDur - 0.02,
          ease: [0.32, 0, 0.67, 1],
          onComplete: onExitPartDone,
        })
      );
    }

    return () => {
      cancelled = true;
      unsubExit();
      stopActiveAnims();
    };
  }, [isPresent]); // eslint-disable-line react-hooks/exhaustive-deps

  // 同胶囊内 volume <-> more 跨槽平移与宽度插值
  useLayoutEffect(() => {
    if (!isPresent) return;

    if (prevIdRef.current === id) {
      if (!leftAnimRef.current) {
        leftMv.set(targetCenterX);
      }
      return;
    }

    prevIdRef.current = id;
    let cancelled = false;

    unsubProgressRef.current?.();
    unsubProgressRef.current = null;
    stopActiveAnims();
    leftAnimRef.current?.stop();
    leftAnimRef.current = null;

    const targetMenuW = measureCurrentMenuWidth(id);
    menuWidthRef.current = targetMenuW;
    tipWidthRef.current = measureQuartzTooltipWidth(tooltipText);

    if (shellRef.current) {
      shellRef.current.style.overflow = "hidden";
    }
    progressMv.set(1);
    shellOpacityMv.set(1);
    shellScaleMv.set(1);
    tipTextOpacityMv.set(0);
    contentYMv.set(0);

    const nextAnims: Array<{ stop: () => void }> = [];
    if (contentOpacityMv.get() < 0.99) {
      nextAnims.push(
        animate(contentOpacityMv, 1, {
          duration: 0.1,
          ease: "easeOut",
        }),
        animate(contentScaleMv, 1, {
          duration: 0.15,
          ease: [0.22, 1, 0.36, 1],
        })
      );
    } else {
      contentOpacityMv.set(1);
      contentScaleMv.set(1);
    }

    const switchDur = MORPH_CURVES.smallMenuSwitchDuration;
    const slideCtrl = animate(leftMv, targetCenterX, {
      duration: switchDur,
      ease: [...MORPH_CURVES.smallMenuSwitch],
      onComplete: () => {
        if (leftAnimRef.current === slideCtrl) {
          leftAnimRef.current = null;
        }
      },
    });
    leftAnimRef.current = slideCtrl;

    const widthCtrl = animate(widthMv, targetMenuW, {
      duration: switchDur,
      ease: [...MORPH_CURVES.smallMenuSwitch],
      onComplete: () => {
        if (!cancelled && shellRef.current) {
          shellRef.current.style.overflow = "visible";
        }
      },
    });
    nextAnims.push(widthCtrl);
    if (Math.abs(heightMv.get() - SMALL_MENU_HEIGHT) > 0.2) {
      nextAnims.push(
        animate(heightMv, SMALL_MENU_HEIGHT, {
          duration: 0.15,
          ease: [...MORPH_CURVES.smallMenuSwitch],
        })
      );
    } else {
      heightMv.set(SMALL_MENU_HEIGHT);
    }
    activeAnimsRef.current = nextAnims;

    return () => {
      cancelled = true;
    };
  }, [id, targetCenterX, isPresent]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <motion.div
      data-dock-popover={id}
      style={{
        position: "absolute",
        left: leftMv,
        bottom: "calc(100% + 44px)",
        width: 0,
        display: "flex",
        justifyContent: "center",
        alignItems: "flex-end",
        zIndex: 70,
        pointerEvents: "auto",
      }}
      onPointerEnter={onPointerEnter}
      onPointerMove={onPointerMove}
      onPointerDown={onPointerDown}
      onClick={onClick}
    >
      <motion.div
        style={{
          scale: shellScaleMv,
          opacity: shellOpacityMv,
          transformOrigin: "50% 100%",
        }}
      >
        <motion.div
          ref={(el) => {
            shellRef.current = el;
            if (bubbleShellRef) {
              bubbleShellRef.current = el;
            }
          }}
          onWheel={onWheel}
          style={{
            position: "relative",
            left: "auto",
            bottom: "auto",
            transform: "none",
            width: widthMv,
            height: heightMv,
            overflow: "hidden",
            background: "transparent",
            backdropFilter: "none",
            WebkitBackdropFilter: "none",
          }}
          className="quartz-popover-bubble justify-center isolate"
        >
          {/* 独立 z-0 毛玻璃背景层：与交互内容物理隔离，避免外框缩放与 overflow 切换触发重采样抖动 */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 rounded-[inherit] z-0 overflow-hidden"
            style={{
              background: "var(--quartz-popover-bg)",
              backdropFilter: "blur(24px) saturate(180%)",
              WebkitBackdropFilter: "blur(24px) saturate(180%)",
              transform: "translateZ(0)",
            }}
          />

          {/* 展开/收起交接时复用的悬停文本层：与 MeasuredTooltipBubble 逐字排版同构 */}
          <motion.div
            aria-hidden="true"
            style={{ opacity: tipTextOpacityMv }}
            className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center whitespace-nowrap text-[11px] font-medium tracking-[0.01em] text-[rgba(15,23,42,0.84)] dark:text-[rgba(241,245,249,0.90)]"
          >
            <motion.span
              style={{ y: tipTextYMv, scale: tipTextScaleMv, transformOrigin: "50% 50%" }}
              className="inline-flex items-center h-[16px] leading-[16px]"
            >
              {Array.from(tooltipText).map((char, idx) => (
                <span key={idx} className="inline-block">
                  {char === " " ? "\u00A0" : char}
                </span>
              ))}
            </motion.span>
          </motion.div>

          {/* 静态居中锚点 + 独立缩放层：脱离 left:50% 百分比重算，消除变宽过程图标与分割线的亚像素抖动 */}
          <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
            <motion.div
              style={{
                opacity: contentOpacityMv,
                y: contentYMv,
                scale: contentScaleMv,
                transformOrigin: "50% 50%",
                willChange: "transform, opacity",
              }}
              className="relative w-0 h-[30px] flex items-center justify-center shrink-0"
            >
              <AnimatePresence initial={false}>
                <motion.div
                  key={id}
                  initial={{ opacity: 0, scale: 0.92 }}
                  animate={{
                    opacity: 1,
                    scale: 1,
                    transition: {
                      delay: 0.05,
                      duration: 0.16,
                      ease: [...MORPH_CURVES.smallMenuSwitch],
                    },
                  }}
                  exit={{
                    opacity: 0,
                    scale: 0.92,
                    pointerEvents: "none",
                    transition: {
                      duration: 0.06,
                      ease: [0.4, 0, 1, 1],
                    },
                  }}
                  style={{
                    position: "absolute",
                    width: "max-content",
                    height: 30,
                    transformOrigin: "50% 50%",
                    willChange: "transform, opacity",
                  }}
                  className="flex items-center justify-center pointer-events-auto"
                >
                  <div
                    ref={(el) => {
                      contentHostRefs.current[id] = el;
                    }}
                    className="h-[30px] flex items-center shrink-0"
                  >
                    {children}
                  </div>
                </motion.div>
              </AnimatePresence>
            </motion.div>
          </div>
        </motion.div>
      </motion.div>
    </motion.div>
  );
};

const MeasuredModeToastBubble: React.FC<{
  mode: PlayMode;
  text: string;
  renderModeIcon: (mode: PlayMode) => React.ReactNode;
}> = ({ mode, text, renderModeIcon }) => {
  const measureRef = useRef<HTMLDivElement>(null);
  const widthMv = useMotionValue<number | string>("auto");
  const hasMeasuredRef = useRef(false);
  const widthCtrlRef = useRef<ReturnType<typeof animate> | null>(null);
  const chars = useMemo(() => Array.from(text), [text]);

  useLayoutEffect(() => {
    if (!measureRef.current) return;
    const w = measureRef.current.getBoundingClientRect().width;
    if (w > 0) {
      const targetW = Math.ceil(w);
      if (!hasMeasuredRef.current) {
        hasMeasuredRef.current = true;
        widthMv.set(targetW);
      } else {
        widthCtrlRef.current?.stop();
        widthCtrlRef.current = animate(widthMv, targetW, {
          duration: 0.24,
          ease: [0.16, 1, 0.3, 1],
        });
      }
    }
  }, [mode, text, widthMv]);

  useEffect(() => {
    return () => {
      widthCtrlRef.current?.stop();
    };
  }, []);

  return (
    <>
      {/* 隐藏测宽层：包含与渲染层一致的 border、13px 图标占位与逐字排版，保证宽度精确对齐 */}
      <div
        ref={measureRef}
        aria-hidden="true"
        className="pointer-events-none invisible fixed whitespace-nowrap h-[28px] px-2.5 border border-transparent box-border inline-flex items-center justify-start gap-[5px] text-[11px] font-medium tracking-[0.01em]"
        style={{ left: -9999, top: -9999 }}
      >
        <span className="w-[13px] h-[13px] shrink-0" />
        <span className="inline-flex items-center shrink-0">
          {chars.map((char, idx) => (
            <span key={idx} className="inline-block">
              {char === " " ? "\u00A0" : char}
            </span>
          ))}
        </span>
      </div>

      <motion.div
        initial={{ opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: 2 }}
        transition={{ duration: 0.15, ease: [0.22, 1, 0.36, 1] }}
      >
        <motion.div
          style={{
            position: "relative",
            left: "auto",
            bottom: "auto",
            transform: "none",
            overflow: "hidden",
            justifyContent: "flex-start",
            width: widthMv,
          }}
          className="quartz-popover-bubble quartz-mode-pill"
        >
          <div className="relative w-[13px] h-[13px] shrink-0">
            <AnimatePresence initial={false}>
              <motion.span
                key={mode}
                initial={{ scale: 0.7, rotate: -45, opacity: 0 }}
                animate={{ scale: 1, rotate: 0, opacity: 1 }}
                exit={{ scale: 0.7, rotate: 45, opacity: 0 }}
                transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                className="absolute inset-0 flex items-center justify-center"
              >
                {renderModeIcon(mode)}
              </motion.span>
            </AnimatePresence>
          </div>

          {/* 左对齐展开文本，避免不同长度模式名切换时相对左侧图标产生水平漂移 */}
          <AnimatedRefreshText text={text} align="left" />
        </motion.div>
      </motion.div>
    </>
  );
};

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
  const setVolume = usePlayerStore((s) => s.setVolume);
  const toggleMute = usePlayerStore((s) => s.toggleMute);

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

  // 光标高光层通过直写 CSS 变量与 MotionValue 驱动，避免 pointermove 触发 React 重渲染
  const islandRef = useRef<HTMLDivElement | null>(null);
  const glareRef = useRef<HTMLDivElement | null>(null);
  const glareOpacity = useMotionValue(0);

  // 订阅频谱数据直接更新 DOM boxShadow，脱离 React 渲染周期（变化阈值 0.02 节流）
  useEffect(() => {
    let lastPulse = -1;
    const applyShadow = (pulse: number) => {
      if (!islandRef.current) return;
      const darkNow = isDarkRef.current;
      const shadowRgb = darkNow ? "0, 0, 0" : "15, 23, 42";
      const baseAlpha = darkNow ? 0.42 : 0.1;
      islandRef.current.style.boxShadow =
        pulse === 0
          ? `0 20px 48px -10px rgba(${shadowRgb}, ${baseAlpha}), 0 0 20px var(--ambient-glow, rgba(217, 119, 6, 0.08))`
          : `0 20px 48px -10px rgba(${shadowRgb}, ${baseAlpha + pulse * (darkNow ? 0.16 : 0.08)}), 0 0 ${20 * (1 + pulse)}px var(--ambient-glow, rgba(217, 119, 6, 0.08))`;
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

  // 底栏独占气泡状态（volume/more 复用 sessionId 维持单胶囊互切）
  type ActivePopoverState =
    | {
        id: "volume" | "more";
        openedFromTooltip: boolean;
        openedFromPanel?: boolean;
        sessionId: number;
      }
    | { id: "mode"; text: string; mode: PlayMode }
    | null;

  const [activePopover, setActivePopover] = useState<ActivePopoverState>(null);
  const activePopoverRef = useRef<ActivePopoverState>(null);
  activePopoverRef.current = activePopover;
  const activePopoverIdRef = useRef<"volume" | "more" | "mode" | null>(null);
  activePopoverIdRef.current = activePopover?.id ?? null;

  const smallMenuSessionCounterRef = useRef<number>(0);
  const popoverExitModeRef = useRef<"normal" | "panel-handoff">("normal");
  const smallBubbleShellRef = useRef<HTMLDivElement | null>(null);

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

  const volumeTrackRef = useRef<HTMLDivElement | null>(null);
  const volumeTrackHitRef = useRef<HTMLDivElement | null>(null);
  const isDraggingVolRef = useRef<boolean>(false);
  // 记录滚轮调音时的指针坐标：滚轮仅位移滑块而非主动悬停，需屏蔽同坐标合成 pointermove 以免误触发滑块高亮
  const wheelPointerPosRef = useRef<{ x: number; y: number } | null>(null);
  const [isVolTrackHovered, setIsVolTrackHovered] = useState(false);
  const [isVolThumbHovered, setIsVolThumbHovered] = useState(false);
  const [isVolDragging, setIsVolDragging] = useState(false);
  const muteBtnRef = useRef<HTMLButtonElement | null>(null);
  const muteHoverTimerRef = useRef<number | null>(null);
  const [isMuteBtnHovered, setIsMuteBtnHovered] = useState(false);

  const [isDesktopLyricActive, setIsDesktopLyricActive] = useState(false);

  const persistedDockOrder = useSettingsStore((s) => s.dockButtonOrder);
  const lyricPreferredMode = useSettingsStore((s) => s.lyricPreferredMode);
  const taskbarAutoHide = useSettingsStore((s) => s.taskbarAutoHide);
  const isDesktopModeLyric = lyricPreferredMode === "desktop" || taskbarAutoHide;

  const [order, setOrder] = useState<DockItemId[]>(() => {
    if (
      persistedDockOrder.length === DEFAULT_ORDER.length &&
      DEFAULT_ORDER.every((id) => persistedDockOrder.includes(id))
    ) {
      return persistedDockOrder as DockItemId[];
    }
    return DEFAULT_ORDER;
  });

  const [draggingId, setDraggingId] = useState<DockItemId | null>(null);
  const [targetIndex, setTargetIndex] = useState<number>(0);
  const [floatingPos, setFloatingPos] = useState<{ x: number; y: number } | null>(null);
  const [flightTarget, setFlightTarget] = useState<{ x: number; y: number } | null>(null);
  const [isOutOfBar, setIsOutOfBar] = useState(false);
  const [isFlying, setIsFlying] = useState(false);
  const [landScale, setLandScale] = useState<number>(1);
  const [landingMode, setLandingMode] = useState<"none" | "hover" | "clean">("none");
  const [isFocusDimmed, setIsFocusDimmed] = useState(false);
  const [ripplingSlot, setRipplingSlot] = useState<{
    id: DockItemId;
    isPlayback: boolean;
    offsetX: number;
    offsetY: number;
    seq: number;
  } | null>(null);
  const rippleSeqRef = useRef<number>(0);
  const [isRippleTriggered, setIsRippleTriggered] = useState(false);
  const pendingNewOrderRef = useRef<DockItemId[] | null>(null);

  // 虚线占位槽相对静态中心的偏移：拾起时承接悬停偏移，拖离 36px 内衰减归零，落地时对齐目标悬停偏移
  const [slotMagnetOffset, setSlotMagnetOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const slotMagnetOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const pickupOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const [activeFlyDurationMs, setActiveFlyDurationMs] = useState<number>(180);
  const activeFlyDurationRef = useRef<number>(180);
  const isInPlaceReleaseRef = useRef<boolean>(false);
  const hasTriggeredRippleRef = useRef<boolean>(false);
  const flyTargetRef = useRef<{ x: number; y: number } | null>(null);
  const flyTotalDistRef = useRef<number>(0);

  // 拖拽拾起/落地时驱动周边按钮级联退暗与恢复的波次状态
  const [waveState, setWaveState] = useState<{
    phase: "idle" | "dimming" | "awakening";
    originX: number;
    activeItemId?: DockItemId;
  } | null>(null);

  const waveCtrlRef = useRef<{ stop: () => void } | null>(null);
  const justFinishedCtrlRef = useRef<{ stop: () => void } | null>(null);
  const pressTimerRef = useRef<number | null>(null);
  const pointerStartPos = useRef<{ x: number; y: number } | null>(null);
  const grabOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const currentPointerPos = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const isDraggingActiveRef = useRef<boolean>(false);
  const justFinishedDragRef = useRef<boolean>(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isFlyingRef = useRef<boolean>(false);

  const orderRef = useRef<DockItemId[]>(order);
  const targetIndexRef = useRef<number>(0);
  const isOutOfBarRef = useRef<boolean>(false);
  const releaseOutsideRef = useRef<boolean>(false);
  const draggingIdRef = useRef<DockItemId | null>(null);

  const isLiked = currentTrack?.is_favorite ?? false;

  useEffect(() => {
    orderRef.current = order;
  }, [order]);

  useEffect(() => {
    if (isDraggingActiveRef.current || isFlyingRef.current) return;
    if (
      persistedDockOrder.length === DEFAULT_ORDER.length &&
      DEFAULT_ORDER.every((id) => persistedDockOrder.includes(id))
    ) {
      const next = persistedDockOrder as DockItemId[];
      const same = next.every((id, i) => orderRef.current[i] === id);
      if (!same) {
        orderRef.current = next;
        setOrder(next);
      }
    }
  }, [persistedDockOrder]);

  useEffect(() => {
    targetIndexRef.current = targetIndex;
  }, [targetIndex]);

  useEffect(() => {
    isOutOfBarRef.current = isOutOfBar;
  }, [isOutOfBar]);

  useEffect(() => {
    draggingIdRef.current = draggingId;
  }, [draggingId]);

  // 计算指定排序下各插槽中心 X 坐标（以内容区左缘为原点）
  const computeSlotCenters = (orderList: DockItemId[]): number[] => {
    let cur = 0;
    return orderList.map((id) => {
      const w = getItemWidth(id);
      const center = cur + w / 2;
      cur += w + ITEM_GAP;
      return center;
    });
  };

  const slotCenters = useMemo(() => computeSlotCenters(order), [order]);

  // 拖拽时的实时预览排序，驱动 Framer Motion layout 自动补位
  const displayOrder = useMemo(() => {
    if (!draggingId) return order;
    const origIdx = order.indexOf(draggingId);
    if (origIdx === -1 || origIdx === targetIndex) return order;
    const remaining = order.filter((id) => id !== draggingId);
    const safeIdx = Math.max(0, Math.min(targetIndex, remaining.length));
    const next = [...remaining];
    next.splice(safeIdx, 0, draggingId);
    return next;
  }, [order, draggingId, targetIndex]);

  // 使用固定 pathLength 的 SVG 虚线绘制插槽轮廓，避免 CSS dashed 边框圆角接缝不均
  const renderSlotSvg = (isPlayback: boolean, isFlowing: boolean = true) => {
    const bw = MOTION_CONFIG.borderWidth;
    const strokeColor = isDark
      ? `rgba(226, 232, 240, ${MOTION_CONFIG.borderOpacity})`
      : `rgba(15, 23, 42, ${MOTION_CONFIG.borderOpacity})`;
    const dash = MOTION_CONFIG.dashPattern || "4 4";

    if (!isPlayback) {
      const size = MOTION_CONFIG.singleSlotSize;
      const r = Math.max(1, (size - bw) / 2);
      return (
        <svg
          className="dock-slot-svg"
          width={size}
          height={size}
          viewBox={`0 0 ${size} ${size}`}
        >
          <circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            pathLength={120}
            fill="none"
            stroke={strokeColor}
            strokeWidth={bw}
            strokeDasharray={dash}
            strokeLinecap="round"
            className={isFlowing ? "dock-slot-svg-stroke is-flowing" : "dock-slot-svg-stroke"}
          />
        </svg>
      );
    } else {
      const w = MOTION_CONFIG.playbackSlotWidth;
      const h = MOTION_CONFIG.playbackSlotHeight;
      const rx = Math.max(1, (h - bw) / 2);
      return (
        <svg
          className="dock-slot-svg"
          width={w}
          height={h}
          viewBox={`0 0 ${w} ${h}`}
        >
          <rect
            x={bw / 2}
            y={bw / 2}
            width={Math.max(1, w - bw)}
            height={Math.max(1, h - bw)}
            rx={rx}
            ry={rx}
            pathLength={120}
            fill="none"
            stroke={strokeColor}
            strokeWidth={bw}
            strokeDasharray={dash}
            strokeLinecap="round"
            className={isFlowing ? "dock-slot-svg-stroke is-flowing" : "dock-slot-svg-stroke"}
          />
        </svg>
      );
    }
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

  const { t, locale } = useTranslation();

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
        draggingIdRef.current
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
  }, []);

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
      draggingIdRef.current ||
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
        draggingIdRef.current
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
          draggingIdRef.current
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
        draggingIdRef.current ||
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

  useEffect(() => {
    return () => {
      cancelModeAutoHide();
      if (waveCtrlRef.current) {
        waveCtrlRef.current.stop();
        waveCtrlRef.current = null;
      }
      if (justFinishedCtrlRef.current) {
        justFinishedCtrlRef.current.stop();
        justFinishedCtrlRef.current = null;
      }
      if (tooltipTimerRef.current) clearTimeout(tooltipTimerRef.current);
      if (pressTimerRef.current) clearTimeout(pressTimerRef.current);
      if (muteHoverTimerRef.current) clearTimeout(muteHoverTimerRef.current);
    };
  }, [cancelModeAutoHide]);

  useEffect(() => {
    if (!isVolumeOpen) {
      if (muteHoverTimerRef.current) {
        clearTimeout(muteHoverTimerRef.current);
        muteHoverTimerRef.current = null;
      }
      setIsMuteBtnHovered(false);
    }
  }, [isVolumeOpen]);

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
        draggingIdRef.current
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
            draggingIdRef.current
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
          draggingIdRef.current
        ) {
          return;
        }
        setHoverTooltip({ id, text });
      }, 80);
    },
    [activePanel, isVolumeOpen, isPodOpen, getTooltipText, playMode, cancelModeAutoHide]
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
  }, [cyclePlayMode, cancelModeAutoHide]);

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

  const handleToggleMute = (e: React.MouseEvent) => {
    e.stopPropagation();
    (e.currentTarget as HTMLElement)?.blur();
    void toggleMute();
  };

  const checkPointerInThumb = useCallback(
    (clientX: number, clientY: number, volOverride?: number) => {
      if (!volumeTrackRef.current) return false;
      const rect = volumeTrackRef.current.getBoundingClientRect();
      if (rect.width <= 0) return false;
      const volRatio = volOverride ?? usePlayerStore.getState().volume;
      const thumbCenterX = rect.left + rect.width * volRatio;
      const thumbCenterY = rect.top + rect.height * 0.5;
      return Math.hypot(clientX - thumbCenterX, clientY - thumbCenterY) <= 8.5;
    },
    []
  );

  const updateVolumeFromPointer = useCallback(
    (clientX: number) => {
      if (!volumeTrackRef.current) return;
      const rect = volumeTrackRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      setVolume(Math.round(ratio * 100) / 100);
    },
    [setVolume]
  );

  const handleVolumePointerEnter = (e: React.PointerEvent) => {
    wheelPointerPosRef.current = null;
    setIsVolTrackHovered(true);
    if (!isDraggingVolRef.current) {
      setIsVolThumbHovered(checkPointerInThumb(e.clientX, e.clientY));
    }
  };

  const handleVolumePointerLeave = () => {
    wheelPointerPosRef.current = null;
    if (!isDraggingVolRef.current) {
      setIsVolTrackHovered(false);
      setIsVolThumbHovered(false);
    }
  };

  const handleVolumePointerDown = (e: React.PointerEvent) => {
    e.stopPropagation();
    wheelPointerPosRef.current = null;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    isDraggingVolRef.current = true;
    setIsVolDragging(true);
    setIsVolTrackHovered(true);
    updateVolumeFromPointer(e.clientX);
  };

  const handleVolumePointerMove = (e: React.PointerEvent) => {
    if (isDraggingVolRef.current) {
      updateVolumeFromPointer(e.clientX);
    } else {
      const wheelPos = wheelPointerPosRef.current;
      if (wheelPos && wheelPos.x === e.clientX && wheelPos.y === e.clientY) {
        return;
      }
      wheelPointerPosRef.current = null;
      setIsVolTrackHovered(true);
      setIsVolThumbHovered(checkPointerInThumb(e.clientX, e.clientY));
    }
  };

  const handleVolumePointerUp = (e: React.PointerEvent) => {
    if (isDraggingVolRef.current) {
      isDraggingVolRef.current = false;
      setIsVolDragging(false);
      try {
        (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
      } catch {}
      const hitRect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const insideHit =
        e.clientX >= hitRect.left &&
        e.clientX <= hitRect.right &&
        e.clientY >= hitRect.top &&
        e.clientY <= hitRect.bottom;
      setIsVolTrackHovered(insideHit);
      setIsVolThumbHovered(insideHit ? checkPointerInThumb(e.clientX, e.clientY) : false);
    }
  };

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
      !draggingIdRef.current &&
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
      draggingIdRef.current !== null
    ) {
      return false;
    }
    const slotEl = slotRefs.current[exitingId];
    return hoveredDockIdRef.current === exitingId || Boolean(slotEl?.matches(":hover"));
  }, []);

  const handleVolumeWheel = useCallback(
    (e: React.WheelEvent) => {
      e.stopPropagation();
      if (e.deltaY === 0) return;
      const direction = e.deltaY < 0 ? 1 : -1;
      const next = Math.max(0, Math.min(1, Math.round((volume + direction * 0.05) * 100) / 100));
      setVolume(next);
      // 滚轮只会导致滑块自身位移，不能把滑块“送进静止鼠标下”算作主动悬停；仅当滑块离开鼠标时取消已有悬停态
      wheelPointerPosRef.current = { x: e.clientX, y: e.clientY };
      if (!isDraggingVolRef.current && !checkPointerInThumb(e.clientX, e.clientY, next)) {
        setIsVolThumbHovered(false);
      }
    },
    [volume, setVolume, checkPointerInThumb]
  );

  const renderSpeakerIcon = (mutedState: boolean, size: number) =>
    mutedState ? (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
        <path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z" />
      </svg>
    ) : (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor">
        {/* 原始路径 x 范围 [2, 21] 偏左 0.5 单位，右移 0.5 使其在圆钮内水平居中 */}
        <path
          transform="translate(0.5, 0)"
          d="M11 5L6 9H2v6h4l5 4V5zm4.5 7c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"
        />
      </svg>
    );

  useEffect(() => {
    if (!isVolumeOpen) {
      if (muteHoverTimerRef.current) {
        clearTimeout(muteHoverTimerRef.current);
        muteHoverTimerRef.current = null;
      }
      setIsMuteBtnHovered(false);
      wheelPointerPosRef.current = null;
      isDraggingVolRef.current = false;
      setIsVolDragging(false);
      setIsVolTrackHovered(false);
      setIsVolThumbHovered(false);
    }
  }, [isVolumeOpen]);

  useEffect(() => {
    return () => {
      if (muteHoverTimerRef.current) {
        clearTimeout(muteHoverTimerRef.current);
        muteHoverTimerRef.current = null;
      }
    };
  }, []);

  const handleMutePointerEnter = () => {
    if (muteHoverTimerRef.current) clearTimeout(muteHoverTimerRef.current);
    muteHoverTimerRef.current = window.setTimeout(() => {
      muteHoverTimerRef.current = null;
      setIsMuteBtnHovered(true);
    }, 80);
  };

  const handleMutePointerLeave = () => {
    if (muteHoverTimerRef.current) {
      clearTimeout(muteHoverTimerRef.current);
      muteHoverTimerRef.current = null;
    }
    setIsMuteBtnHovered(false);
  };

  const renderVolumeInner = () => {
    const showMutedIcon = isMuted || volume === 0;
    const volumePercent = Math.round(volume * 100);
    const thumbState = isVolDragging
      ? "dragging"
      : isVolThumbHovered
        ? "thumb-hover"
        : isVolTrackHovered
          ? "track-hover"
          : "idle";
    return (
      <div className="relative px-[8px] gap-[3px] h-full flex items-center whitespace-nowrap text-[#0F172A] dark:text-slate-100 select-none">
        <SubButtonTooltip
          text={isMuteBtnHovered ? (showMutedIcon ? t("dock.unmute") : t("dock.mute")) : null}
          anchorEl={muteBtnRef.current}
          isSwitching={false}
        />
        <button
          ref={muteBtnRef}
          type="button"
          onPointerEnter={handleMutePointerEnter}
          onPointerLeave={handleMutePointerLeave}
          onClick={handleToggleMute}
          className="quartz-sub-btn relative"
          aria-label={isMuted ? t("dock.unmute") : t("dock.mute")}
        >
          <span className="relative z-10 flex items-center justify-center pointer-events-none transform-gpu">
            {renderSpeakerIcon(showMutedIcon, 14)}
          </span>
        </button>

        <div
          ref={volumeTrackHitRef}
          onPointerEnter={handleVolumePointerEnter}
          onPointerLeave={handleVolumePointerLeave}
          onPointerDown={handleVolumePointerDown}
          onPointerMove={handleVolumePointerMove}
          onPointerUp={handleVolumePointerUp}
          onPointerCancel={handleVolumePointerUp}
          className={`px-[7px] h-6 flex items-center relative select-none transition-opacity duration-150 ${
            isMuted ? "opacity-45" : "opacity-100"
          }`}
        >
          <div ref={volumeTrackRef} className="quartz-volume-track">
            <div
              className="quartz-volume-fill"
              style={{ width: `${volumePercent}%` }}
            />
            <div
              className="quartz-volume-thumb"
              data-state={thumbState}
              style={{ left: `${volumePercent}%` }}
            />
          </div>
        </div>

        <span
          className={`text-[10.5px] font-sans font-semibold text-slate-800 dark:text-slate-200 tabular-nums w-[28px] text-right select-none transition-opacity duration-150 ${
            isMuted ? "opacity-45" : "opacity-100"
          }`}
        >
          {volumePercent}%
        </span>
      </div>
    );
  };

  const renderPodInner = () => <QuartzPod onAdjustLyricOffset={onAdjustLyricOffset} />;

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
            bottom: "calc(100% + 44px)",
            transform: "translateX(-50%)",
            zIndex: 70,
            pointerEvents: "none",
          }}
        >
          <MeasuredModeToastBubble
            mode={activePopover.mode}
            text={activePopover.text}
            renderModeIcon={renderModeIcon}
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
        onWheel={activePopover.id === "volume" ? handleVolumeWheel : undefined}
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
        {activePopover.id === "volume" ? renderVolumeInner() : renderPodInner()}
      </MorphableSmallMenuBubble>
    );
  };

  const renderSlotTooltip = (itemId: DockItemId) => {
    if (hoverTooltip?.id === itemId && !isVolumeOpen && !isPodOpen) {
      return (
        <MeasuredTooltipBubble
          key={`tooltip-${itemId}`}
          text={hoverTooltip.text}
          instant={Boolean(hoverTooltip.instant)}
        />
      );
    }
    return null;
  };

  // 拖拽归位尾部（剩余距离 <= 8%）或原地松手时触发落地波纹与邻座恢复波
  const triggerLandingWaveAndRipple = useCallback(() => {
    if (hasTriggeredRippleRef.current) return;
    hasTriggeredRippleRef.current = true;
    setIsRippleTriggered(true);

    const activeDragId = draggingIdRef.current;
    if (!activeDragId) return;

    // 触发落点双层扩散波纹，生命周期由外环 onAnimationComplete 清理
    const isPlayback = activeDragId === "playback";
    const currentOffset = slotMagnetOffsetRef.current;
    const nextSeq = rippleSeqRef.current + 1;
    rippleSeqRef.current = nextSeq;
    setRipplingSlot({
      id: activeDragId,
      isPlayback,
      offsetX: currentOffset.x,
      offsetY: currentOffset.y,
      seq: nextSeq,
    });

    // 以落点为起点向两侧扩散恢复周边按钮透明度与位移
    const currentList = pendingNewOrderRef.current || orderRef.current;
    const targetCenters = computeSlotCenters(currentList);
    const activeIdx = currentList.indexOf(activeDragId);
    const landingCenterLocal = activeIdx !== -1 ? targetCenters[activeIdx] : 0;

    setIsFocusDimmed(false);
    setWaveState({ phase: "awakening", originX: landingCenterLocal, activeItemId: activeDragId });
    if (waveCtrlRef.current) {
      waveCtrlRef.current.stop();
      waveCtrlRef.current = null;
    }
    waveCtrlRef.current = animate(0, 1, {
      duration: (MOTION_CONFIG.awakeDuration + 140) / 1000,
      ease: "linear",
      onComplete: () => {
        setWaveState(null);
        waveCtrlRef.current = null;
      },
    });
  }, []);

  // 归位飞行结束时提交新排序、销毁浮动层，并在 200ms 内抑制尾随 click 误触发
  const finalizeFlightLanding = useCallback((_options?: { skipSettleBounce?: boolean }) => {
    if (!isDraggingActiveRef.current && !isFlyingRef.current) return;

    // 兜底：若飞行 onUpdate 未触发落地波纹，在此补发
    if (!hasTriggeredRippleRef.current) {
      triggerLandingWaveAndRipple();
    }

    const nextOrder = pendingNewOrderRef.current;

    if (nextOrder) {
      setOrder(nextOrder);
      orderRef.current = nextOrder;
      pendingNewOrderRef.current = null;
      useSettingsStore.getState().setDockButtonOrder(nextOrder);
    }

    flyTargetRef.current = null;
    flyTotalDistRef.current = 0;
    isDraggingActiveRef.current = false;
    draggingIdRef.current = null;
    setDraggingId(null);
    setFloatingPos(null);
    setFlightTarget(null);
    setIsFlying(false);
    isFlyingRef.current = false;
    setIsRippleTriggered(false);
    setLandingMode("none");
    setSlotMagnetOffset({ x: 0, y: 0 });
    slotMagnetOffsetRef.current = { x: 0, y: 0 };
    pickupOffsetRef.current = { x: 0, y: 0 };
    if (releaseOutsideRef.current) {
      hoveredDockIdRef.current = null;
      setHoveredDockId(null);
    }

    justFinishedDragRef.current = true;
    if (justFinishedCtrlRef.current) {
      justFinishedCtrlRef.current.stop();
      justFinishedCtrlRef.current = null;
    }
    justFinishedCtrlRef.current = animate(0, 1, {
      duration: 0.2,
      ease: "linear",
      onComplete: () => {
        justFinishedDragRef.current = false;
        justFinishedCtrlRef.current = null;
      },
    });
  }, [triggerLandingWaveAndRipple]);

  const handlePointerDown = (id: DockItemId, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if (isFlyingRef.current) return;

    // 忽略弹窗气泡内部触发的指针按下，防止误启动按钮拖拽
    if ((e.target as HTMLElement).closest(".quartz-popover-bubble")) {
      return;
    }

    pointerStartPos.current = { x: e.clientX, y: e.clientY };
    currentPointerPos.current = { x: e.clientX, y: e.clientY };
    isDraggingActiveRef.current = false;
    isPointerDownOnDockRef.current = id;
    if ((id === "favorite" || id === "desktop-lyric") && !hoverTooltipRef.current && tooltipTimerRef.current) {
      clearTimeout(tooltipTimerRef.current);
      tooltipTimerRef.current = null;
    }

    // 记录按下点相对按钮中心的偏移，使拖拽拾起时浮动层不跳变
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    grabOffsetRef.current = {
      x: e.clientX - (rect.left + rect.width / 2),
      y: e.clientY - (rect.top + rect.height / 2),
    };

    if (pressTimerRef.current) {
      clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
    }

    // 长按 320ms 且移动未超过 6px 死区时进入拖拽排序态
    pressTimerRef.current = window.setTimeout(() => {
      isPointerDownOnDockRef.current = null;
      isDraggingActiveRef.current = true;
      draggingIdRef.current = id;
      setDraggingId(id);
      setIsRippleTriggered(false);
      hasTriggeredRippleRef.current = false;

      pendingPanelActionRef.current = null;
      cancelModeAutoHide();
      isModeJustClickedRef.current = false;
      isModeHoveredRef.current = false;
      popoverExitModeRef.current = "normal";
      activePopoverRef.current = null;
      activePopoverIdRef.current = null;
      setActivePopover(null);

      const currentIdx = orderRef.current.indexOf(id);
      const initialTargetIdx = currentIdx !== -1 ? currentIdx : 0;
      targetIndexRef.current = initialTargetIdx;
      setTargetIndex(initialTargetIdx);

      const originCenter =
        currentIdx !== -1 && slotCenters[currentIdx] !== undefined
          ? slotCenters[currentIdx]
          : 0;

      if (waveCtrlRef.current) {
        waveCtrlRef.current.stop();
        waveCtrlRef.current = null;
      }
      setWaveState({ phase: "dimming", originX: originCenter, activeItemId: id });
      setIsFocusDimmed(true);

      const ptr = currentPointerPos.current;

      // 浮动层初始位置承接当前悬停偏移后的实际渲染中心，避免拾起瞬间跳回静态槽位中心
      const initX = ptr.x - grabOffsetRef.current.x;
      const initY = ptr.y - grabOffsetRef.current.y;

      setFloatingPos({ x: initX, y: initY });
      isOutOfBarRef.current = false;
      setIsOutOfBar(false);

      if (containerRef.current) {
        const cRect = containerRef.current.getBoundingClientRect();
        const dockCenterX = (cRect.left + cRect.right) / 2;
        const contentLeft = dockCenterX - (DOCK_FULL_WIDTH / 2 - DOCK_PADDING_X);
        const slotScreenX = contentLeft + originCenter;
        const slotScreenY = (cRect.top + cRect.bottom) / 2;
        const pickupOffset = {
          x: initX - slotScreenX,
          y: initY - slotScreenY,
        };
        pickupOffsetRef.current = pickupOffset;
        slotMagnetOffsetRef.current = pickupOffset;
        setSlotMagnetOffset(pickupOffset);
      }
    }, 320);

    const handleWindowMove = (moveEvt: PointerEvent) => {
      if (isFlyingRef.current) return;

      currentPointerPos.current = { x: moveEvt.clientX, y: moveEvt.clientY };
      const dx = Math.abs(moveEvt.clientX - (pointerStartPos.current?.x ?? moveEvt.clientX));
      const dy = Math.abs(moveEvt.clientY - (pointerStartPos.current?.y ?? moveEvt.clientY));

      // 未满 320ms 前位移超过 6px 判定为非长按，取消拖拽计时
      if (!isDraggingActiveRef.current) {
        if (dx > 6 || dy > 6) {
          if (pressTimerRef.current) {
            clearTimeout(pressTimerRef.current);
            pressTimerRef.current = null;
          }
        }
        return;
      }

      const offset = grabOffsetRef.current;
      const curFloatingX = moveEvt.clientX - offset.x;
      const curFloatingY = moveEvt.clientY - offset.y;
      setFloatingPos({ x: curFloatingX, y: curFloatingY });

      if (!containerRef.current) return;
      const containerRect = containerRef.current.getBoundingClientRect();
      const dockCenterX = (containerRect.left + containerRect.right) / 2;
      const dockHalfWidth = DOCK_FULL_WIDTH / 2;
      const dockTop = containerRect.top;
      const dockBottom = containerRect.bottom;

      // 检测指针是否移出底栏外扩 16px 边界
      const isOutside =
        moveEvt.clientY < dockTop - 16 ||
        moveEvt.clientY > dockBottom + 16 ||
        moveEvt.clientX < dockCenterX - dockHalfWidth - 16 ||
        moveEvt.clientX > dockCenterX + dockHalfWidth + 16;

      const currentDragId = draggingIdRef.current;
      if (!currentDragId) return;

      if (isOutside) {
        if (!isOutOfBarRef.current) {
          isOutOfBarRef.current = true;
          setIsOutOfBar(true);
        }
        setSlotMagnetOffset({ x: 0, y: 0 });
        slotMagnetOffsetRef.current = { x: 0, y: 0 };
        return;
      }

      if (isOutOfBarRef.current) {
        isOutOfBarRef.current = false;
        setIsOutOfBar(false);
      }

      const contentLeft = dockCenterX - (DOCK_FULL_WIDTH / 2 - DOCK_PADDING_X);
      const draggedCenterX = moveEvt.clientX - offset.x - contentLeft;

      // 带 10px 磁滞死区的目标插槽匹配，防止在两槽中线附近频繁抖动换位
      const curTarget = targetIndexRef.current;
      let bestIdx = curTarget;
      let minDiscrepancy = Math.abs(draggedCenterX - slotCenters[curTarget]);

      for (let i = 0; i < slotCenters.length; i++) {
        if (i === curTarget) continue;
        const dist = Math.abs(draggedCenterX - slotCenters[i]);
        if (dist < minDiscrepancy - 10) {
          minDiscrepancy = dist;
          bestIdx = i;
        }
      }

      if (bestIdx !== curTarget) {
        targetIndexRef.current = bestIdx;
        setTargetIndex(bestIdx);
      }

      // 虚线占位槽在原槽拖离 36px 内按二次曲线衰减归零，跨槽后直接回正
      const origIdx = orderRef.current.indexOf(currentDragId);
      const totalMove = Math.hypot(dx, dy);

      if (bestIdx !== origIdx || totalMove >= 36) {
        setSlotMagnetOffset({ x: 0, y: 0 });
        slotMagnetOffsetRef.current = { x: 0, y: 0 };
      } else {
        const keep = 1 - (totalMove / 36) * (totalMove / 36);
        const nextOffset = {
          x: pickupOffsetRef.current.x * keep,
          y: pickupOffsetRef.current.y * keep,
        };
        setSlotMagnetOffset(nextOffset);
        slotMagnetOffsetRef.current = nextOffset;
      }
    };

    const handleWindowUp = () => {
      isPointerDownOnDockRef.current = null;
      if (pressTimerRef.current) {
        clearTimeout(pressTimerRef.current);
        pressTimerRef.current = null;
      }

      if (isDraggingActiveRef.current) {
        justFinishedDragRef.current = true;
        setTimeout(() => {
          justFinishedDragRef.current = false;
        }, 300);

        const activeDragId = draggingIdRef.current;
        const finalTargetIdx = targetIndexRef.current;
        const origIdx = activeDragId ? orderRef.current.indexOf(activeDragId) : -1;

        if (!activeDragId || origIdx === -1 || !containerRef.current) {
          setIsFocusDimmed(false);
          setWaveState(null);
          isDraggingActiveRef.current = false;
          draggingIdRef.current = null;
          setDraggingId(null);
          setFloatingPos(null);
          setFlightTarget(null);
          setIsOutOfBar(false);
          isOutOfBarRef.current = false;
          setSlotMagnetOffset({ x: 0, y: 0 });
          slotMagnetOffsetRef.current = { x: 0, y: 0 };
          pickupOffsetRef.current = { x: 0, y: 0 };
          return;
        }

        const startPos = pointerStartPos.current;
        const endPos = currentPointerPos.current;
        const moveDist = startPos
          ? Math.hypot(endPos.x - startPos.x, endPos.y - startPos.y)
          : 0;

        // 位移 < 6px 且仍在原槽视为原地松手，跳过飞行动画直接落地
        const isInPlaceRelease = moveDist < 6 && finalTargetIdx === origIdx;

        const containerRect = containerRef.current.getBoundingClientRect();
        const dockCenterX = (containerRect.left + containerRect.right) / 2;
        const dockHalfWidth = DOCK_FULL_WIDTH / 2;
        const dockTop = containerRect.top;
        const dockBottom = containerRect.bottom;
        const contentLeft = dockCenterX - (dockHalfWidth - DOCK_PADDING_X);
        const targetY = (dockTop + dockBottom) / 2;

        const releasePtr = currentPointerPos.current;
        const isReleaseOutside =
          isOutOfBarRef.current ||
          releasePtr.y < dockTop - 14 ||
          releasePtr.y > dockBottom + 14 ||
          releasePtr.x < dockCenterX - dockHalfWidth - 14 ||
          releasePtr.x > dockCenterX + dockHalfWidth + 14;

        releaseOutsideRef.current = isReleaseOutside;

        // 底栏内松手时立即按松手坐标恢复 hoverMetrics，使落地缩放与悬停态衔接
        if (!isReleaseOutside && containerRef.current) {
          setHoverMetrics({
            contentX: releasePtr.x - containerRect.left,
            mouseY: releasePtr.y - containerRect.top,
          });
        } else {
          setHoverMetrics(null);
        }

        let targetX: number;
        let nextOrder: DockItemId[] | null = null;

        if (finalTargetIdx !== origIdx) {
          const remaining = orderRef.current.filter((item) => item !== activeDragId);
          const safeIdx = Math.max(0, Math.min(finalTargetIdx, remaining.length));
          const newOrder = [...remaining];
          newOrder.splice(safeIdx, 0, activeDragId);
          nextOrder = newOrder;

          const newCenters = computeSlotCenters(newOrder);
          targetX = contentLeft + newCenters[safeIdx];
        } else {
          targetX = contentLeft + slotCenters[origIdx];
        }

        pendingNewOrderRef.current = nextOrder;

        setIsOutOfBar(false);
        isOutOfBarRef.current = false;
        targetIndexRef.current = nextOrder ? finalTargetIdx : origIdx;
        setTargetIndex(nextOrder ? finalTargetIdx : origIdx);
        setLandingMode(isReleaseOutside ? "clean" : "hover");

        if (isInPlaceRelease) {
          hasTriggeredRippleRef.current = false;
          slotMagnetOffsetRef.current = pickupOffsetRef.current;
          triggerLandingWaveAndRipple();
          finalizeFlightLanding({ skipSettleBounce: true });
        } else {
          let landOffset = { x: 0, y: 0 };
          let currentLandScale = 1;
          if (!isReleaseOutside) {
            const targetSlotLocalCenter = nextOrder
              ? computeSlotCenters(nextOrder)[finalTargetIdx] ?? 0
              : slotCenters[origIdx] ?? 0;
            const isPlayback = activeDragId === "playback";
            const targetWidth = getItemWidth(activeDragId);
            const hoverRes = computeSlotHoverOffset(
              releasePtr.x - containerRect.left,
              releasePtr.y - containerRect.top,
              targetSlotLocalCenter,
              targetWidth,
              isPlayback
            );
            landOffset = { x: hoverRes.totalX, y: hoverRes.totalY };
            currentLandScale = hoverRes.waveScale;
          }

          setLandScale(currentLandScale);
          slotMagnetOffsetRef.current = landOffset;
          setSlotMagnetOffset(landOffset);

          const flyDuration = MOTION_CONFIG.dragFlyDuration;
          setActiveFlyDurationMs(flyDuration);
          activeFlyDurationRef.current = flyDuration;
          isInPlaceReleaseRef.current = false;
          hasTriggeredRippleRef.current = false;

          const destX = targetX + landOffset.x;
          const destY = targetY + landOffset.y;
          flyTargetRef.current = { x: destX, y: destY };
          flyTotalDistRef.current = Math.hypot(
            destX - (releasePtr.x - grabOffsetRef.current.x),
            destY - (releasePtr.y - grabOffsetRef.current.y)
          );

          // 启动归位飞行：onUpdate 在剩余距离 <= 8% 时预触发落地波纹，onAnimationComplete 完成落地
          isFlyingRef.current = true;
          setIsFlying(true);
          setFlightTarget({ x: destX, y: destY });
        }
      } else {
        handleItemClick(id);
      }

      pointerStartPos.current = null;

      window.removeEventListener("pointermove", handleWindowMove);
      window.removeEventListener("pointerup", handleWindowUp);
      window.removeEventListener("pointercancel", handleWindowUp);
    };

    window.addEventListener("pointermove", handleWindowMove);
    window.addEventListener("pointerup", handleWindowUp);
    window.addEventListener("pointercancel", handleWindowUp);
  };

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

  const renderDesktopLyricIcon = (active: boolean, withMotion = false) => {
    const svgProps = active
      ? {
          width: 17,
          height: 17,
          viewBox: "0 0 24 24",
          fill: "var(--ambient-accent, #0F172A)",
        }
      : {
          width: 17,
          height: 17,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.9,
          strokeLinecap: "round" as const,
          strokeLinejoin: "round" as const,
        };

    const content = active ? (
      <path d="M20 2H4c-1.1 0-1.99.9-1.99 2L2 22l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-2 12H6v-2h12v2zm0-3H6V9h12v2zm0-3H6V6h12v2z" />
    ) : (
      <>
        <path d="M20 3H4a1.5 1.5 0 0 0-1.5 1.5v16.5L6.5 17.5H20a1.5 1.5 0 0 0 1.5-1.5V4.5A1.5 1.5 0 0 0 20 3Z" />
        <line x1="6.8" y1="7" x2="17.2" y2="7" strokeWidth="1.55" />
        <line x1="6.8" y1="10.25" x2="17.2" y2="10.25" strokeWidth="1.55" />
        <line x1="6.8" y1="13.5" x2="14.2" y2="13.5" strokeWidth="1.55" />
      </>
    );

    if (withMotion) {
      return (
        <motion.svg
          initial={false}
          animate={{ scale: active ? [0.82, 1.1, 1] : [1.06, 0.92, 1] }}
          transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
          className="transition-colors duration-150 ease-out"
          {...svgProps}
        >
          {content}
        </motion.svg>
      );
    }

    return <svg {...svgProps}>{content}</svg>;
  };

  const renderModeIcon = (mode: PlayMode) => {
    switch (mode) {
      case "repeat-all":
        return (
          <svg
            width="17"
            height="17"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m17 2 4 4-4 4" />
            <path d="M3 11v-1a4 4 0 0 1 4-4h14" />
            <path d="m7 22-4-4 4-4" />
            <path d="M21 13v1a4 4 0 0 1-4 4H3" />
          </svg>
        );
      case "repeat-one":
        return (
          <svg
            width="17"
            height="17"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m17 2 4 4-4 4" />
            <path d="M3 11v-1a4 4 0 0 1 4-4h14" />
            <path d="m7 22-4-4 4-4" />
            <path d="M21 13v1a4 4 0 0 1-4 4H3" />
            <path d="M11 9.5h1.5v5" strokeWidth="2.2" />
          </svg>
        );
      case "shuffle":
        return (
          <svg
            width="17"
            height="17"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m18 2 4 4-4 4" />
            <path d="m18 14 4 4-4 4" />
            <path d="M2 18h1.973a4 4 0 0 0 3.3-1.7l5.454-8.6a4 4 0 0 1 3.3-1.7H22" />
            <path d="M2 6h1.972a4 4 0 0 1 3.6 2.2" />
            <path d="M22 18h-6.027a4 4 0 0 1-3.3-1.7l-1.346-2.1" />
          </svg>
        );
      case "sequential":
        return (
          <svg
            width="17"
            height="17"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <line x1="3" y1="6" x2="16" y2="6" />
            <polyline points="13 3 16 6 13 9" />
            <line x1="3" y1="12" x2="19" y2="12" />
            <polyline points="16 9 19 12 16 15" />
            <line x1="3" y1="18" x2="14" y2="18" />
            <polyline points="11 15 14 18 11 21" />
          </svg>
        );
      case "single-stop":
        return (
          <svg
            width="17"
            height="17"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <line x1="3" y1="12" x2="16" y2="12" />
            <polyline points="12 8 16 12 12 16" />
            <line x1="20" y1="7" x2="20" y2="17" strokeWidth="2.6" />
          </svg>
        );
    }
  };

  const renderIconOnly = (id: DockItemId) => {
    switch (id) {
      case "playback":
        return (
          <div className="quartz-playback-group pointer-events-none">
            <span className="quartz-icon-btn">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor">
                <path d="M6 5a1 1 0 0 0-1 1v12a1 1 0 1 0 2 0V6a1 1 0 0 0-1-1Zm14.5 1.4A1 1 0 0 0 19 6L9.6 11.2a1 1 0 0 0 0 1.6L19 18a1 1 0 0 0 1.5-.9V6.4Z" />
              </svg>
            </span>
            <span className="quartz-play-btn">
              {isPlaying ? (
                <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M7 5a2 2 0 0 1 2 2v10a2 2 0 1 1-4 0V7a2 2 0 0 1 2-2Zm10 0a2 2 0 0 1 2 2v10a2 2 0 1 1-4 0V7a2 2 0 0 1 2-2Z" />
                </svg>
              ) : (
                <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" className="ml-0.5">
                  <polygon points="6,4 20,12 6,20" />
                </svg>
              )}
            </span>
            <span className="quartz-icon-btn">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor">
                <path d="M18 5a1 1 0 0 1 1 1v12a1 1 0 1 1-2 0V6a1 1 0 0 1 1-1ZM3.5 6.4A1 1 0 0 1 5 6l9.4 5.2a1 1 0 0 1 0 1.6L5 18a1 1 0 0 1-1.5-.9V6.4Z" />
              </svg>
            </span>
          </div>
        );
      case "mode":
        return <span className="quartz-icon-btn">{renderModeIcon(playMode)}</span>;
      case "favorite":
        return (
          <span className="quartz-icon-btn">
            <svg
              width="17"
              height="17"
              viewBox="0 0 24 24"
              fill={isLiked ? "#EF4444" : "none"}
              stroke={isLiked ? "#EF4444" : "currentColor"}
              strokeWidth="2"
            >
              <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" />
            </svg>
          </span>
        );
      case "volume":
        return (
          <span className="quartz-icon-btn">
            {renderSpeakerIcon(isMuted || volume === 0, 17)}
          </span>
        );
      case "eq":
        return (
          <span className="quartz-icon-btn">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="4" y1="21" x2="4" y2="14" /><line x1="4" y1="10" x2="4" y2="3" />
              <line x1="12" y1="21" x2="12" y2="12" /><line x1="12" y1="8" x2="12" y2="3" />
              <line x1="20" y1="21" x2="20" y2="16" /><line x1="20" y1="12" x2="20" y2="3" />
              <line x1="1" y1="14" x2="7" y2="14" /><line x1="9" y1="8" x2="15" y2="8" /><line x1="17" y1="16" x2="23" y2="16" />
            </svg>
          </span>
        );
      case "library":
        return (
          <span className="quartz-icon-btn">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="10" />
              <circle cx="12" cy="12" r="3" />
              <path d="M12 2a10 10 0 0 1 10 10" />
            </svg>
          </span>
        );
      case "desktop-lyric":
        return (
          <span className="quartz-icon-btn">
            {renderDesktopLyricIcon(isDesktopLyricActive, false)}
          </span>
        );
      case "more":
        return (
          <span className="quartz-icon-btn">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
              <circle cx="5" cy="12" r="2.2" /><circle cx="12" cy="12" r="2.2" /><circle cx="19" cy="12" r="2.2" />
            </svg>
          </span>
        );
      case "settings":
        return (
          <span className="quartz-icon-btn">
            <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor">
              <path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z" />
            </svg>
          </span>
        );
    }
  };

  const renderButtonOnly = (id: DockItemId, isDragSource: boolean = false) => {
    const dragSourceClass = isDragSource ? " is-drag-source" : "";
    switch (id) {
      case "playback":
        return (
          <div
            data-dock-id="playback"
            onPointerDown={(e) => handlePointerDown("playback", e)}
            className={`quartz-drag-unit${dragSourceClass}`}
          >
            <div className="quartz-playback-group relative">
              <motion.button
                whileTap={{ scale: 0.88 }}
                className="quartz-icon-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  (e.currentTarget as HTMLElement)?.blur();
                  if (justFinishedDragRef.current) return;
                  playPreviousTrack();
                }}
              >
                <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M6 5a1 1 0 0 0-1 1v12a1 1 0 1 0 2 0V6a1 1 0 0 0-1-1Zm14.5 1.4A1 1 0 0 0 19 6L9.6 11.2a1 1 0 0 0 0 1.6L19 18a1 1 0 0 0 1.5-.9V6.4Z" />
                </svg>
              </motion.button>

              <div className="relative flex items-center justify-center">
                {/* 点击波纹环：挂载时不播放，单次动画结束后清零 key */}
                <AnimatePresence initial={false}>
                  {playShockwaveKey > 0 && (
                    <motion.span
                      key={playShockwaveKey}
                      initial={{ scale: 0.6, opacity: 0.65 }}
                      animate={{ scale: 3.4, opacity: 0 }}
                      exit={{ opacity: 0 }}
                      transition={{ duration: 0.42, ease: "easeOut" }}
                      onAnimationComplete={() => setPlayShockwaveKey(0)}
                      className="pointer-events-none absolute w-9 h-9 rounded-full border-2 border-[var(--ambient-accent,#0F172A)] z-30"
                    />
                  )}
                </AnimatePresence>

                <motion.button
                  whileHover={{ scale: 1.05 }}
                  whileTap={{ scale: 0.92 }}
                  className="quartz-play-btn relative z-10"
                  onClick={(e) => {
                    e.stopPropagation();
                    (e.currentTarget as HTMLElement)?.blur();
                    if (justFinishedDragRef.current) return;
                    handlePlayClick();
                  }}
                >
                  <AnimatePresence mode="popLayout" initial={false}>
                    <motion.span
                      key={isPlaying ? "pause-icon" : "play-icon"}
                      initial={{ scale: 0.65, rotate: -25, opacity: 0 }}
                      animate={{ scale: 1, rotate: 0, opacity: 1 }}
                      exit={{ scale: 0.65, rotate: 25, opacity: 0 }}
                      transition={{ type: "spring", stiffness: 450, damping: 24 }}
                      className="flex items-center justify-center"
                    >
                      {isPlaying ? (
                        <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor">
                          <path d="M7 5a2 2 0 0 1 2 2v10a2 2 0 1 1-4 0V7a2 2 0 0 1 2-2Zm10 0a2 2 0 0 1 2 2v10a2 2 0 1 1-4 0V7a2 2 0 0 1 2-2Z" />
                        </svg>
                      ) : (
                        <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" className="ml-0.5">
                          <polygon points="6,4 20,12 6,20" />
                        </svg>
                      )}
                    </motion.span>
                  </AnimatePresence>
                </motion.button>
              </div>

              <motion.button
                whileTap={{ scale: 0.88 }}
                className="quartz-icon-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  (e.currentTarget as HTMLElement)?.blur();
                  if (justFinishedDragRef.current) return;
                  playNextTrack();
                }}
              >
                <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M18 5a1 1 0 0 1 1 1v12a1 1 0 1 1-2 0V6a1 1 0 0 1 1-1ZM3.5 6.4A1 1 0 0 1 5 6l9.4 5.2a1 1 0 0 1 0 1.6L5 18a1 1 0 0 1-1.5-.9V6.4Z" />
                </svg>
              </motion.button>
            </div>
          </div>
        );

      case "mode":
        return (
          <div
            data-dock-id="mode"
            onPointerDown={(e) => handlePointerDown("mode", e)}
            className={`quartz-drag-unit${dragSourceClass}`}
            style={{ position: "relative" }}
          >
            <motion.button
              whileTap={{ scale: 0.88 }}
              className="quartz-icon-btn"
            >
              <div className="relative w-[17px] h-[17px]">
                <AnimatePresence initial={false}>
                  <motion.span
                    key={playMode}
                    initial={{ scale: 0.7, rotate: -45, opacity: 0 }}
                    animate={{ scale: 1, rotate: 0, opacity: 1 }}
                    exit={{ scale: 0.7, rotate: 45, opacity: 0 }}
                    transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                    className="absolute inset-0 flex items-center justify-center"
                  >
                    {renderModeIcon(playMode)}
                  </motion.span>
                </AnimatePresence>
              </div>
            </motion.button>
          </div>
        );

      case "favorite":
        return (
          <div
            data-dock-id="favorite"
            onPointerDown={(e) => handlePointerDown("favorite", e)}
            className={`quartz-drag-unit${dragSourceClass}`}
            style={{ position: "relative" }}
          >
            <motion.button
              whileTap={{ scale: 0.85 }}
              className="quartz-icon-btn"
            >
              <motion.svg
                initial={false}
                animate={{ scale: isLiked ? [0.78, 1.12, 1] : [1.08, 0.9, 1] }}
                transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill={isLiked ? "#EF4444" : "none"}
                stroke={isLiked ? "#EF4444" : "currentColor"}
                strokeWidth="2"
                className="transition-colors duration-150 ease-out"
              >
                <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" />
              </motion.svg>
            </motion.button>
          </div>
        );

      case "volume":
        return (
          <div
            data-dock-id="volume"
            onPointerDown={(e) => handlePointerDown("volume", e)}
            className={`quartz-drag-unit ${isVolumeOpen ? "has-popover" : ""}${dragSourceClass}`}
            style={{ position: "relative" }}
          >
            <motion.button
              whileTap={{ scale: 0.88 }}
              className={`quartz-icon-btn ${isVolumeOpen ? "is-active" : ""}`}
            >
              {renderSpeakerIcon(isMuted || volume === 0, 17)}
            </motion.button>
          </div>
        );

      case "eq":
        return (
          <div
            data-dock-id="eq"
            onPointerDown={(e) => handlePointerDown("eq", e)}
            className={`quartz-drag-unit${dragSourceClass}`}
            style={{ position: "relative" }}
          >
            <motion.button
              whileTap={{ scale: 0.88 }}
              className={`quartz-icon-btn ${activePanel === "eq" ? "is-active" : ""}`}
            >
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="4" y1="21" x2="4" y2="14" /><line x1="4" y1="10" x2="4" y2="3" />
                <line x1="12" y1="21" x2="12" y2="12" /><line x1="12" y1="8" x2="12" y2="3" />
                <line x1="20" y1="21" x2="20" y2="16" /><line x1="20" y1="12" x2="20" y2="3" />
                <line x1="1" y1="14" x2="7" y2="14" /><line x1="9" y1="8" x2="15" y2="8" /><line x1="17" y1="16" x2="23" y2="16" />
              </svg>
            </motion.button>
          </div>
        );

      case "library":
        return (
          <div
            data-dock-id="library"
            onPointerDown={(e) => handlePointerDown("library", e)}
            className={`quartz-drag-unit${dragSourceClass}`}
            style={{ position: "relative" }}
          >
            <motion.button
              whileTap={{ scale: 0.88 }}
              className={`quartz-icon-btn ${activePanel === "library" ? "is-active" : ""}`}
            >
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <circle cx="12" cy="12" r="3" />
                <path d="M12 2a10 10 0 0 1 10 10" />
              </svg>
            </motion.button>
          </div>
        );

      case "desktop-lyric":
        return (
          <div
            data-dock-id="desktop-lyric"
            onPointerDown={(e) => handlePointerDown("desktop-lyric", e)}
            className={`quartz-drag-unit${dragSourceClass}`}
            style={{ position: "relative" }}
          >
            <motion.button
              whileTap={{ scale: 0.88 }}
              aria-pressed={isDesktopLyricActive}
              className="quartz-icon-btn"
            >
              {renderDesktopLyricIcon(isDesktopLyricActive, true)}
            </motion.button>
          </div>
        );

      case "more":
        return (
          <div
            data-dock-id="more"
            onPointerDown={(e) => handlePointerDown("more", e)}
            className={`quartz-drag-unit ${isPodOpen ? "has-popover" : ""}${dragSourceClass}`}
            style={{ position: "relative" }}
          >
            <motion.button
              whileTap={{ scale: 0.88 }}
              className={`quartz-icon-btn ${isPodOpen ? "is-active" : ""}`}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                <circle cx="5" cy="12" r="2.2" /><circle cx="12" cy="12" r="2.2" /><circle cx="19" cy="12" r="2.2" />
              </svg>
            </motion.button>
          </div>
        );

      case "settings":
        return (
          <div
            data-dock-id="settings"
            onPointerDown={(e) => handlePointerDown("settings", e)}
            className={`quartz-drag-unit${dragSourceClass}`}
            style={{ position: "relative" }}
          >
            <motion.button
              whileTap={{ scale: 0.88 }}
              className={`quartz-icon-btn ${activePanel === "settings" ? "is-active" : ""}`}
            >
              <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor">
                <path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z" />
              </svg>
            </motion.button>
          </div>
        );
    }
  };

  const isHoverLanding = isFlying && landingMode === "hover";
  const flySec = Math.max(0.09, activeFlyDurationMs / 1000);

  // 浮动层背景色与落地后静态按钮底色对齐：
  // 单键：拖拽 0.065 -> 落地 hover 0.06 / 离栏透明 0；三联播放组：拖拽 0.06 -> 落地统一回退至常态 0.03
  const glassBaseRgb = isDark ? "255, 255, 255" : "15, 23, 42";
  const dynamicGlassBg = isFlying
    ? draggingId === "playback"
      ? `rgba(${glassBaseRgb}, ${isDark ? 0.055 : 0.03})`
      : isHoverLanding
      ? `rgba(${glassBaseRgb}, ${isDark ? 0.09 : 0.06})`
      : `rgba(${glassBaseRgb}, 0)`
    : draggingId === "playback"
    ? `rgba(${glassBaseRgb}, ${isDark ? 0.09 : 0.06})`
    : `rgba(${glassBaseRgb}, ${isDark ? 0.10 : 0.065})`;

  const dynamicGlassShadow = isFlying
    ? "0 0 0 0 rgba(0, 0, 0, 0)"
    : isDark
    ? "0 6px 14px -2px rgba(0, 0, 0, 0.42)"
    : "0 4px 12px -2px rgba(15, 23, 42, 0.06)";

  // backdrop-filter 保持常量并置于独立 z-0 层，通过浮点 opacity 淡出避免逐帧模糊重采样
  const staticGlassBackdrop = `blur(${MOTION_CONFIG.glassBlur}px) saturate(${MOTION_CONFIG.glassSaturate}%)`;

  return (
    <div style={{ position: "relative", display: "flex", flexDirection: "column", alignItems: "center", pointerEvents: "auto" }}>
      {/* Portal 浮动拖拽层：脱离控制岛裁切并执行归位飞行 */}
      {draggingId && (floatingPos || flightTarget) && createPortal(
        <motion.div
          key="floating-drag-layer"
          className={`quartz-floating-drag-layer ${
            isFlying ? `is-flying is-landing-${landingMode}` : ""
          }`}
          style={{
            position: "fixed",
            transformOrigin: "center center",
            pointerEvents: "none",
            zIndex: 9999,
          }}
          initial={{ scale: 0.88, x: "-50%", y: "-50%" }}
          animate={
            isFlying && flightTarget
              ? {
                  left: flightTarget.x,
                  top: flightTarget.y,
                  x: "-50%",
                  y: "-50%",
                  scale: landScale,
                }
              : {
                  left: floatingPos?.x ?? 0,
                  top: floatingPos?.y ?? 0,
                  x: "-50%",
                  y: "-50%",
                  scale: 1.0,
                }
          }
          transition={
            isFlying
              ? {
                  duration: activeFlyDurationMs / 1000,
                  ease: [0.22, 1, 0.36, 1],
                }
              : {
                  left: { duration: 0 },
                  top: { duration: 0 },
                  scale: { type: "spring", stiffness: 440, damping: 28 },
                }
          }
          onUpdate={(latest) => {
            if (
              isFlyingRef.current &&
              !hasTriggeredRippleRef.current &&
              flyTargetRef.current &&
              typeof latest.left === "number" &&
              typeof latest.top === "number"
            ) {
              const rem = Math.hypot(
                flyTargetRef.current.x - latest.left,
                flyTargetRef.current.y - latest.top
              );
              if (
                flyTotalDistRef.current <= 6 ||
                rem <= Math.max(6, flyTotalDistRef.current * 0.08)
              ) {
                triggerLandingWaveAndRipple();
              }
            }
          }}
          onAnimationComplete={() => {
            if (isFlying) {
              finalizeFlightLanding();
            }
          }}
        >
          {draggingId === "playback" ? (
            <motion.div
              className="floating-glass-capsule"
              style={{
                position: "relative",
                backdropFilter: "none",
                WebkitBackdropFilter: "none",
              }}
              animate={{
                backgroundColor: dynamicGlassBg,
                boxShadow: dynamicGlassShadow,
              }}
              transition={{ duration: flySec, ease: [0.4, 0, 0.2, 1] }}
            >
              <motion.div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 rounded-full z-0"
                style={{
                  backdropFilter: staticGlassBackdrop,
                  WebkitBackdropFilter: staticGlassBackdrop,
                  transform: "translateZ(0)",
                }}
                initial={false}
                animate={{ opacity: isFlying ? 0 : 1 }}
                transition={{ duration: flySec, ease: [0.4, 0, 0.2, 1] }}
              />
              <span className="capsule-sub-btn relative z-10">
                <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M6 5a1 1 0 0 0-1 1v12a1 1 0 1 0 2 0V6a1 1 0 0 0-1-1Zm14.5 1.4A1 1 0 0 0 19 6L9.6 11.2a1 1 0 0 0 0 1.6L19 18a1 1 0 0 0 1.5-.9V6.4Z" />
                </svg>
              </span>
              <span className="capsule-play-btn relative z-10">
                {isPlaying ? (
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor">
                    <path d="M7 5a2 2 0 0 1 2 2v10a2 2 0 1 1-4 0V7a2 2 0 0 1 2-2Zm10 0a2 2 0 0 1 2 2v10a2 2 0 1 1-4 0V7a2 2 0 0 1 2-2Z" />
                  </svg>
                ) : (
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" className="ml-0.5">
                    <polygon points="6,4 20,12 6,20" />
                  </svg>
                )}
              </span>
              <span className="capsule-sub-btn relative z-10">
                <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M18 5a1 1 0 0 1 1 1v12a1 1 0 1 1-2 0V6a1 1 0 0 1 1-1ZM3.5 6.4A1 1 0 0 1 5 6l9.4 5.2a1 1 0 0 1 0 1.6L5 18a1 1 0 0 1-1.5-.9V6.4Z" />
                </svg>
              </span>
            </motion.div>
          ) : (
            <motion.div
              className="floating-glass-disc"
              style={{
                position: "relative",
                backdropFilter: "none",
                WebkitBackdropFilter: "none",
              }}
              animate={{
                backgroundColor: dynamicGlassBg,
                boxShadow: dynamicGlassShadow,
              }}
              transition={{ duration: flySec, ease: [0.4, 0, 0.2, 1] }}
            >
              <motion.div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 rounded-full z-0"
                style={{
                  backdropFilter: staticGlassBackdrop,
                  WebkitBackdropFilter: staticGlassBackdrop,
                  transform: "translateZ(0)",
                }}
                initial={false}
                animate={{ opacity: isFlying ? 0 : 1 }}
                transition={{ duration: flySec, ease: [0.4, 0, 0.2, 1] }}
              />
              <span className="relative z-10 flex items-center justify-center w-full h-full">
                {renderIconOnly(draggingId)}
              </span>
            </motion.div>
          )}
        </motion.div>,
        (typeof document !== "undefined" && (document.getElementById("main-window-root") || document.body)) as HTMLElement
      )}

      <div>
        <div
          ref={islandRef}
          onPointerMove={handleIslandPointerMove}
          onPointerLeave={handleIslandPointerLeave}
          className={`daylight-quartz-island relative ${isFocusDimmed ? "is-focus-dimmed" : ""}`}
          style={{
            boxShadow: isDark
              ? "0 20px 48px -10px rgba(0, 0, 0, 0.42), 0 0 20px var(--ambient-glow, rgba(217, 119, 6, 0.08))"
              : "0 20px 48px -10px rgba(15, 23, 42, 0.1), 0 0 20px var(--ambient-glow, rgba(217, 119, 6, 0.08))",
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
            className="pointer-events-none absolute inset-0 rounded-[24px] z-0 overflow-hidden"
            style={{
              opacity: glareOpacity,
              background:
                "radial-gradient(150px circle at var(--cursor-x, 270px) var(--cursor-y, 35px), var(--ambient-glow, rgba(217, 119, 6, 0.20)), transparent 100%)",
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

          {displayOrder.map((itemId, idx) => {
            const isDraggedItem = draggingId === itemId;
            const isPlayback = itemId === "playback";
            const targetWidth = getItemWidth(itemId);

            const itemCenter = slotCenters[idx] ?? 0;
            let waveOpacity = 1;
            let waveFilter = "none";
            let wavePhaseDurationSec = 0;
            let wavePushPx = 0;
            let waveDelaySec = 0;
            let waveEase: [number, number, number, number] = [0.2, 0.9, 0.3, 1];

            if (waveState && itemId !== draggingId && itemId !== waveState.activeItemId) {
              const signedDist = itemCenter - waveState.originX;
              const absDist = Math.abs(signedDist);
              if (waveState.phase === "dimming") {
                const delayMs = Math.min(100, Math.round((absDist / 100) * MOTION_CONFIG.dimDelayFactor));
                waveDelaySec = delayMs / 1000;
                wavePhaseDurationSec = MOTION_CONFIG.dimDuration / 1000;
                waveOpacity = MOTION_CONFIG.dimOpacity;
                waveFilter =
                  MOTION_CONFIG.dimBlur > 0
                    ? `grayscale(${MOTION_CONFIG.dimGrayscale}%) blur(${MOTION_CONFIG.dimBlur}px)`
                    : `grayscale(${MOTION_CONFIG.dimGrayscale}%)`;
                waveEase = [0.2, 0.9, 0.3, 1];
              } else if (waveState.phase === "awakening") {
                const delayMs = Math.min(120, Math.round((absDist / 100) * MOTION_CONFIG.awakeDelayFactor));
                waveDelaySec = delayMs / 1000;
                wavePhaseDurationSec = MOTION_CONFIG.awakeDuration / 1000;
                waveOpacity = 1;
                waveFilter = "grayscale(0%)";
                waveEase = [0.16, 1, 0.3, 1];
                // 落地恢复时按距落点距离施加衰减的水平微推位移（最大 ±3.2px）
                if (absDist > 2 && absDist < 420) {
                  const pushMagnitude = Math.max(0.8, 3.2 * (1 - absDist / 460));
                  wavePushPx = signedDist > 0 ? pushMagnitude : -pushMagnitude;
                }
              }
            }

            // 气泡或提示激活时提升当前插槽 z-index，避免浮层阴影被相邻插槽遮挡
            const isSlotElevated =
              (itemId === "volume" && isVolumeOpen) ||
              (itemId === "more" && isPodOpen) ||
              (itemId === "mode" && isModePopoverOpen) ||
              hoverTooltip?.id === itemId;

            const hasSubMenu = SUBMENU_DOCK_IDS.has(itemId);
            const isItemActive =
              activePanel === itemId ||
              (itemId === "volume" && isVolumeOpen) ||
              (itemId === "more" && isPodOpen);
            const isItemHovered = !draggingId && hoveredDockId === itemId;
            const showIndicator =
              !isDraggedItem && hasSubMenu && (isItemActive || isItemHovered);

            return (
              <motion.div
                ref={(el) => {
                  slotRefs.current[itemId] = el;
                  if (itemId === "mode") {
                    modeSlotRef.current = el;
                  }
                }}
                data-dock-slot={itemId}
                layout={Boolean(draggingId)}
                key={itemId}
                transition={{ type: "spring", damping: 28, stiffness: 350 }}
                onPointerEnter={() => handleButtonPointerEnter(itemId)}
                onPointerLeave={() => handleButtonPointerLeave(itemId)}
                style={{
                  position: "relative",
                  zIndex: isSlotElevated ? 60 : 1,
                  width: targetWidth,
                  height: 42,
                  minHeight: 42,
                  maxHeight: 42,
                  flexShrink: 0,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  boxSizing: "border-box",
                  overflow: "visible",
                }}
              >
                {/* 悬浮提示层：按打开目标（面板/气泡/普通）传递退场模式以匹配交接时序 */}
                <AnimatePresence
                  custom={
                    activePanel === itemId
                      ? "panel-handoff"
                      : activePanel
                      ? "panel"
                      : activePopover?.id === itemId &&
                        (itemId === "volume" || itemId === "more")
                      ? "popover-handoff"
                      : isVolumeOpen || isPodOpen
                      ? "popover"
                      : "normal"
                  }
                >
                  {!isDraggedItem && renderSlotTooltip(itemId)}
                </AnimatePresence>

                {/* 底部状态指示条（仅存在二级菜单的按钮）：悬停显示短条，激活后从中心向两侧生长，关闭则向中心收缩 */}
                <AnimatePresence initial={false}>
                  {showIndicator && (
                    <div
                      key={`active-indicator-anchor-${itemId}`}
                      className="absolute -bottom-[3px] left-1/2 -translate-x-1/2 pointer-events-none z-20 flex items-center justify-center"
                    >
                      <motion.div
                        initial={{ opacity: 0, width: 0 }}
                        animate={{
                          opacity: isItemActive ? 1 : 0.72,
                          width: isItemActive ? 16 : 6,
                        }}
                        exit={{
                          opacity: 0,
                          width: 0,
                          transition: { duration: 0.16, ease: [0.32, 0, 0.67, 0] },
                        }}
                        transition={{
                          width: {
                            type: "spring",
                            stiffness: 420,
                            damping: 30,
                            mass: 0.55,
                          },
                          opacity: { duration: 0.14, ease: "easeOut" },
                        }}
                        className="h-[3px] rounded-full"
                        style={{
                          background: "var(--ambient-accent, #0F172A)",
                          boxShadow: "0 0 8px var(--ambient-glow, rgba(217, 119, 6, 0.48))",
                        }}
                      />
                    </div>
                  )}
                </AnimatePresence>

                {/* 落地双层扩散波纹：由外环 440ms onAnimationComplete 清理状态 */}
                {ripplingSlot?.id === itemId && (
                  <div
                    className="pointer-events-none absolute inset-0 flex items-center justify-center"
                    style={{
                      zIndex: 0,
                      overflow: "visible",
                      transform: `translate3d(${ripplingSlot.offsetX}px, ${ripplingSlot.offsetY}px, 0)`,
                    }}
                  >
                    <motion.div
                      initial={{ scale: 0.96, opacity: 0.95, filter: "blur(0px)" }}
                      animate={{
                        scale: 1.38,
                        opacity: 0,
                        filter: "blur(1.5px)",
                      }}
                      transition={{
                        duration: 0.38,
                        ease: [0.16, 1, 0.3, 1],
                      }}
                      className={`dock-insertion-slot ${
                        ripplingSlot.isPlayback ? "is-playback" : "is-single"
                      }`}
                    >
                      {renderSlotSvg(ripplingSlot.isPlayback, false)}
                    </motion.div>

                    <motion.div
                      initial={{ scale: 0.92, opacity: 0.75, filter: "blur(0px)" }}
                      animate={{
                        scale: 1.62,
                        opacity: 0,
                        filter: "blur(3px)",
                      }}
                      transition={{
                        duration: 0.44,
                        delay: 0.025,
                        ease: [0.12, 0.92, 0.24, 1],
                      }}
                      onAnimationComplete={() => {
                        const completedSeq = ripplingSlot.seq;
                        setRipplingSlot((prev) => (prev?.seq === completedSeq ? null : prev));
                      }}
                      style={{
                        position: "absolute",
                        width: ripplingSlot.isPlayback ? 120 : 39,
                        height: ripplingSlot.isPlayback ? 40 : 39,
                        borderRadius: ripplingSlot.isPlayback ? 20 : 9999,
                        border: "1px solid rgba(59, 130, 246, 0.45)",
                        boxShadow:
                          "0 0 12px rgba(59, 130, 246, 0.28), inset 0 0 6px rgba(59, 130, 246, 0.18)",
                        pointerEvents: "none",
                      }}
                    />
                  </div>
                )}

                {isDraggedItem && (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      position: "absolute",
                      inset: 0,
                      zIndex: 1,
                      overflow: "visible",
                    }}
                    className="pointer-events-none"
                  >
                    {!isRippleTriggered && ripplingSlot?.id !== itemId && (
                      <motion.div
                        initial={{
                          opacity: 0,
                          scale: 0.84,
                          x: slotMagnetOffset.x,
                          y: slotMagnetOffset.y,
                        }}
                        animate={{
                          opacity: 1,
                          scale: 1,
                          x: slotMagnetOffset.x,
                          y: slotMagnetOffset.y,
                        }}
                        transition={{
                          type: "spring",
                          stiffness: 400,
                          damping: 25,
                        }}
                        style={{ willChange: "transform, opacity" }}
                        className={`dock-insertion-slot ${isPlayback ? "is-playback" : "is-single"} ${
                          isFlying ? "is-waiting" : ""
                        }`}
                      >
                        {renderSlotSvg(isPlayback, !isFlying)}
                      </motion.div>
                    )}
                  </div>
                )}

                {(() => {
                  const shouldApplyHover =
                    hoverMetrics && ((!draggingId && !isFlying) || isDraggedItem);
                  const hoverOffset = shouldApplyHover
                    ? computeSlotHoverOffset(
                        hoverMetrics.contentX,
                        hoverMetrics.mouseY,
                        itemCenter,
                        targetWidth,
                        isPlayback
                      )
                    : {
                        waveLiftY: 0,
                        waveScale: 1,
                        magPullX: 0,
                        magPullY: 0,
                        totalX: 0,
                        totalY: 0,
                      };
                  const { waveLiftY, waveScale, magPullX, magPullY } = hoverOffset;

                  const waveOpacityTarget = isDraggedItem ? 0 : waveOpacity;
                  const waveStyleTransition = {
                    duration: wavePhaseDurationSec,
                    delay: waveDelaySec,
                    ease: waveEase,
                  };

                  return (
                    <motion.div
                      initial={false}
                      animate={
                        isDraggedItem && isFlying
                          ? {
                              scale: landScale,
                              x: slotMagnetOffset.x,
                              y: slotMagnetOffset.y,
                              opacity: 0,
                              filter: "none",
                            }
                          : wavePushPx !== 0
                          ? {
                              x: [magPullX, magPullX + wavePushPx, magPullX],
                              scale: [waveScale, waveScale * 0.97, waveScale * 1.02, waveScale],
                              y: waveLiftY + magPullY,
                              opacity: waveOpacityTarget,
                              filter: waveFilter,
                            }
                          : {
                              scale: waveScale,
                              x: magPullX,
                              y: waveLiftY + magPullY,
                              opacity: waveOpacityTarget,
                              filter: waveFilter,
                            }
                      }
                      transition={
                        isDraggedItem && isFlying
                          ? { duration: 0 }
                          : wavePushPx !== 0
                          ? {
                              duration: (MOTION_CONFIG.awakeDuration || 260) / 1000,
                              delay: waveDelaySec,
                              ease: [0.16, 1, 0.3, 1],
                              opacity: isDraggedItem ? { duration: 0 } : waveStyleTransition,
                              filter: isDraggedItem ? { duration: 0 } : waveStyleTransition,
                            }
                          : {
                              type: "spring",
                              stiffness: 380,
                              damping: 26,
                              restDelta: 0.0005,
                              restSpeed: 0.005,
                              opacity: isDraggedItem ? { duration: 0 } : waveStyleTransition,
                              filter: isDraggedItem ? { duration: 0 } : waveStyleTransition,
                            }
                      }
                      style={{
                        position: "relative",
                        zIndex: isSlotElevated ? 60 : 1,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        width: "100%",
                        height: "100%",
                        willChange: "transform",
                        backfaceVisibility: "hidden",
                        pointerEvents: isDraggedItem ? "none" : "auto",
                      }}
                    >
                      {renderButtonOnly(itemId, isDraggedItem)}
                    </motion.div>
                  );
                })()}
              </motion.div>
            );
          })}
        </div>
      </div>
    </div>
  </div>
);
};
