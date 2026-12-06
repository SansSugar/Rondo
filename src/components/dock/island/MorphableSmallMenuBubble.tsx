import React, { useLayoutEffect, useRef } from "react";
import { AnimatePresence, animate, motion, useMotionValue, usePresence } from "framer-motion";
import { measureQuartzTooltipWidth } from "../../../utils/pillMeasure";
import {
  evalCubicBezier,
  MORPH_CURVES,
  SMALL_MENU_DEFAULT_WIDTH,
  SMALL_MENU_HEIGHT,
  TOOLTIP_HEIGHT,
} from "../../../utils/morphMotion";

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
export const MorphableSmallMenuBubble: React.FC<{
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
        bottom: "calc(100% + 45px)",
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
