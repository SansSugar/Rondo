import React, { useEffect, useRef } from "react";
import { AnimatePresence, motion, MotionValue, useSpring } from "framer-motion";
import {
  ActivePopoverState,
  computeSlotHoverOffset,
  DockItemId,
  DockWaveState,
  getItemWidth,
  MOTION_CONFIG,
  RipplingSlotState,
  SUBMENU_DOCK_IDS,
} from "./constants";
import { renderDockSlotSvg } from "./IslandIcons";
import { MeasuredTooltipBubble } from "./IslandToastBubbles";

export type DockHoverCursor = { contentX: number; mouseY: number } | null;

const HOVER_SPRING_CONFIG = {
  stiffness: 380,
  damping: 26,
  restDelta: 0.0005,
  restSpeed: 0.005,
};

export interface DockSlotItemProps {
  itemId: DockItemId;
  itemCenter: number;
  isDark: boolean;
  draggingId: DockItemId | null;
  isFlying: boolean;
  landScale: number;
  slotMagnetOffset: { x: number; y: number };
  waveState: DockWaveState | null;
  hoverCursorMv: MotionValue<DockHoverCursor>;
  activePanel: "library" | "eq" | "settings" | null;
  activePopover: ActivePopoverState;
  hoverTooltip: { id: DockItemId; text: string; instant?: boolean } | null;
  hoveredDockId: DockItemId | null;
  ripplingSlot: RipplingSlotState | null;
  isRippleTriggered: boolean;
  onClearRipplingSlot: (seq: number) => void;
  onRegisterSlotRef: (id: DockItemId, el: HTMLDivElement | null) => void;
  onPointerEnter: (id: DockItemId) => void;
  onPointerLeave: (id: DockItemId) => void;
  buttonContent: React.ReactNode;
}

const DockSlotItemInner: React.FC<DockSlotItemProps> = ({
  itemId,
  itemCenter,
  isDark,
  draggingId,
  isFlying,
  landScale,
  slotMagnetOffset,
  waveState,
  hoverCursorMv,
  activePanel,
  activePopover,
  hoverTooltip,
  hoveredDockId,
  ripplingSlot,
  isRippleTriggered,
  onClearRipplingSlot,
  onRegisterSlotRef,
  onPointerEnter,
  onPointerLeave,
  buttonContent,
}) => {
  const isDraggedItem = draggingId === itemId;
  const isPlayback = itemId === "playback";
  const targetWidth = getItemWidth(itemId);

  const isVolumeOpen = activePopover?.id === "volume";
  const isPodOpen = activePopover?.id === "more";
  const isModePopoverOpen = activePopover?.id === "mode";

  // 订阅高频光标 MotionValue 直驱本槽位弹簧偏移与缩放，彻底消除滑过底栏时的 React 重渲染
  const hoverX = useSpring(0, HOVER_SPRING_CONFIG);
  const hoverY = useSpring(0, HOVER_SPRING_CONFIG);
  const hoverScale = useSpring(1, HOVER_SPRING_CONFIG);

  const hoverContextRef = useRef({
    itemCenter,
    targetWidth,
    isPlayback,
    draggingId,
    isFlying,
    isDraggedItem,
    landScale,
    slotMagnetOffset,
  });
  hoverContextRef.current = {
    itemCenter,
    targetWidth,
    isPlayback,
    draggingId,
    isFlying,
    isDraggedItem,
    landScale,
    slotMagnetOffset,
  };

  useEffect(() => {
    const syncHoverSprings = (cursor: DockHoverCursor) => {
      const ctx = hoverContextRef.current;
      if (ctx.isDraggedItem && ctx.isFlying) {
        hoverX.jump(ctx.slotMagnetOffset.x);
        hoverY.jump(ctx.slotMagnetOffset.y);
        hoverScale.jump(ctx.landScale);
        return;
      }
      const canApply = cursor && ((!ctx.draggingId && !ctx.isFlying) || ctx.isDraggedItem);
      if (!canApply) {
        hoverX.set(0);
        hoverY.set(0);
        hoverScale.set(1);
        return;
      }
      const res = computeSlotHoverOffset(
        cursor.contentX,
        cursor.mouseY,
        ctx.itemCenter,
        ctx.targetWidth,
        ctx.isPlayback
      );
      hoverX.set(res.magPullX);
      hoverY.set(res.waveLiftY + res.magPullY);
      hoverScale.set(res.waveScale);
    };

    syncHoverSprings(hoverCursorMv.get());
    return hoverCursorMv.on("change", syncHoverSprings);
  }, [
    hoverCursorMv,
    hoverX,
    hoverY,
    hoverScale,
    itemCenter,
    targetWidth,
    isPlayback,
    draggingId,
    isFlying,
    isDraggedItem,
    landScale,
    slotMagnetOffset,
  ]);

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
      if (absDist > 2 && absDist < 420) {
        const pushMagnitude = Math.max(0.8, 3.2 * (1 - absDist / 460));
        wavePushPx = signedDist > 0 ? pushMagnitude : -pushMagnitude;
      }
    }
  }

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
  const isSlotMotionActive = Boolean(draggingId || isFlying || hoveredDockId !== null);
  const showIndicator = !isDraggedItem && hasSubMenu && (isItemActive || isItemHovered);

  const waveOpacityTarget = isDraggedItem ? 0 : waveOpacity;
  const waveStyleTransition = {
    duration: wavePhaseDurationSec,
    delay: waveDelaySec,
    ease: waveEase,
  };

  return (
    <motion.div
      ref={(el) => onRegisterSlotRef(itemId, el)}
      data-dock-slot={itemId}
      layout={Boolean(draggingId)}
      transition={{ type: "spring", damping: 28, stiffness: 350 }}
      onPointerEnter={() => onPointerEnter(itemId)}
      onPointerLeave={() => onPointerLeave(itemId)}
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
        {!isDraggedItem && hoverTooltip?.id === itemId && !isVolumeOpen && !isPodOpen && (
          <MeasuredTooltipBubble
            key={`tooltip-${itemId}`}
            text={hoverTooltip.text}
            instant={Boolean(hoverTooltip.instant)}
          />
        )}
      </AnimatePresence>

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
            {renderDockSlotSvg(ripplingSlot.isPlayback, isDark, false)}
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
            onAnimationComplete={() => onClearRipplingSlot(ripplingSlot.seq)}
            style={{
              position: "absolute",
              width: ripplingSlot.isPlayback ? 120 : MOTION_CONFIG.singleSlotSize,
              height: ripplingSlot.isPlayback ? 40 : MOTION_CONFIG.singleSlotSize,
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
                opacity: { duration: 0.14, ease: "easeOut" },
                scale: { duration: 0.18, ease: [0.22, 1, 0.36, 1] },
                x: { type: "spring", stiffness: 420, damping: 34, restDelta: 0.1, restSpeed: 0.5 },
                y: { type: "spring", stiffness: 420, damping: 34, restDelta: 0.1, restSpeed: 0.5 },
              }}
              transformTemplate={(_, generated) =>
                generated ? `${generated} translateZ(0)` : "translateZ(0)"
              }
              style={{ willChange: "transform, opacity" }}
              className={`dock-insertion-slot ${isPlayback ? "is-playback" : "is-single"} ${
                isFlying ? "is-waiting" : ""
              }`}
            >
              {renderDockSlotSvg(isPlayback, isDark, !isFlying)}
            </motion.div>
          )}
        </div>
      )}

      {/* 外层承载高频悬停 MotionValue 弹簧（零重渲染），内层承载低频拖拽退暗/唤醒波次 */}
      <motion.div
        style={{
          position: "relative",
          zIndex: isSlotElevated ? 60 : 1,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          width: "100%",
          height: "100%",
          x: hoverX,
          y: hoverY,
          scale: hoverScale,
          willChange: isSlotMotionActive ? "transform" : "auto",
          backfaceVisibility: isSlotMotionActive ? "hidden" : "visible",
          pointerEvents: isDraggedItem ? "none" : "auto",
        }}
      >
        <motion.div
          initial={false}
          animate={
            isDraggedItem && isFlying
              ? {
                  x: 0,
                  scale: 1,
                  opacity: 0,
                  filter: "none",
                }
              : wavePushPx !== 0
              ? {
                  x: [0, wavePushPx, 0],
                  scale: [1, 0.97, 1.02, 1],
                  opacity: waveOpacityTarget,
                  filter: waveFilter,
                }
              : {
                  x: 0,
                  scale: 1,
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
                  duration: 0.18,
                  ease: [0.22, 1, 0.36, 1],
                  opacity: isDraggedItem ? { duration: 0 } : waveStyleTransition,
                  filter: isDraggedItem ? { duration: 0 } : waveStyleTransition,
                }
          }
          className="flex items-center justify-center w-full h-full"
        >
          {buttonContent}
        </motion.div>
      </motion.div>
    </motion.div>
  );
};

export const DockSlotItem = React.memo(DockSlotItemInner);
