import React, { useLayoutEffect, useRef, useState, createContext, useContext } from "react";
import { motion, AnimatePresence, PresenceContext, useMotionValue, usePresence, animate } from "framer-motion";
import { isWindowJustFocused } from "../../utils/windowFocusGrace";
import { measureQuartzTooltipWidth, PANEL_TOOLTIP_TEXT_MAP } from "../../utils/pillMeasure";
import {
  computeOrganicRadius,
  evalCubicBezier,
  MORPH_CURVES,
  TOOLTIP_HEIGHT,
  TOOLTIP_RADIUS,
} from "../../utils/morphMotion";

const ModalEnteredContext = createContext<boolean>(false);

/**
 * 返回所属 UnifiedStageModal 是否已完成入场展开动画。
 * 子组件用于门控 `layoutId` 等 FLIP 投影动画，避免面板扩缩期间异步更新引发选中背景块错位掉落。
 */
export const useModalEntered = () => useContext(ModalEnteredContext);

export type ModalMorphEndpoint =
  | { type: "tooltip"; id: "eq" | "library" | "settings" }
  | { type: "popover"; id: "volume" | "more"; width: number; height: number; radius: number }
  | { type: "cover" };

export interface UnifiedStageModalProps {
  id: "eq" | "library" | "settings";
  title: string;
  subtitle?: React.ReactNode;
  icon: React.ReactNode;
  headerRightExtra?: React.ReactNode;
  onClose: (collapseTarget?: "dock" | "cover") => void;
  children: React.ReactNode;
  maxWidthClass?: string;
  maxHeightPx?: number;
  collapseTarget?: "dock" | "cover";
  /** 是否从对应按钮已显现的悬停文本胶囊直接扩展而来 */
  openedFromTooltip?: boolean;
  /** 若从底栏小型二级菜单（volume/more）气泡接力展开，传入其起始几何尺寸与圆角 */
  openedFromPopover?: { id: "volume" | "more"; width: number; height: number; radius: number } | null;
  /** 同步获取当前实际退场目标（避免双击切歌批处理导致旧 prop 冻结） */
  getCollapseTarget?: () => "dock" | "cover";
  /** 同步获取完整退场锚点（支持向小型二级菜单胶囊收缩交接） */
  getExitEndpoint?: () => ModalMorphEndpoint;
  /** 判定退场回按钮时是否允许恢复显示悬停胶囊（例如非面板切换时允许） */
  shouldRestoreHoverOnDockExit?: () => boolean;
  /** 面板收缩回悬停胶囊终态时同步交接提示文案，消除闪烁 */
  onRestoreTooltipInstant?: (id: "eq" | "library" | "settings", text: string) => void;
  /** 面板收缩至小型二级菜单胶囊尺寸完成时同步交接打开对应气泡 */
  onHandoffToPopoverInstant?: (id: "volume" | "more") => void;
}

/**
 * 拨杆开关组件。
 * 使用纯位移 `animate={{ x }}` 配合 `initial={false}` 而非 FLIP `layout`，避免父容器缩放期间圆点投影畸变。
 */
export const QuartzSwitch: React.FC<{
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  disabled?: boolean;
}> = ({ checked, onChange, label, disabled = false }) => {
  return (
    <label
      className={`inline-flex items-center gap-2.5 select-none ${
        disabled ? "opacity-50" : ""
      }`}
      onClick={(e) => {
        if (disabled) return;
        e.preventDefault();
        onChange(!checked);
      }}
    >
      <div
        style={checked ? { background: "var(--ambient-accent, #D97706)" } : undefined}
        className={`relative w-9 h-5 rounded-full transition-colors duration-200 ease-out flex items-center p-0.5 shadow-[inset_0_1px_1px_rgba(15,23,42,0.10)] border ${
          checked
            ? "border-transparent"
            : "bg-slate-900/[0.14] dark:bg-white/[0.14] hover:bg-slate-900/[0.20] dark:hover:bg-white/[0.22] border-slate-900/[0.10] dark:border-white/[0.12]"
        }`}
      >
        <motion.div
          initial={false}
          animate={{ x: checked ? 16 : 0 }}
          transition={{ type: "spring", stiffness: 500, damping: 32 }}
          className="w-4 h-4 rounded-full bg-white dark:bg-slate-100 shadow-[0_1px_2.5px_rgba(15,23,42,0.18)] pointer-events-none"
        />
      </div>
      {label && <span className="text-xs font-medium text-slate-700 dark:text-slate-200">{label}</span>}
    </label>
  );
};

/** 支持 Pointer Capture 连续拖拽的数值滑块组件。 */
export const QuartzSlider: React.FC<{
  min: number;
  max: number;
  step?: number;
  value: number;
  onChange: (value: number) => void;
  formatValue?: (val: number) => string;
  unit?: string;
  className?: string;
  showValue?: boolean;
}> = ({
  min,
  max,
  step = 1,
  value,
  onChange,
  formatValue,
  unit,
  className = "",
  showValue = true,
}) => {
  const trackRef = React.useRef<HTMLDivElement>(null);
  const isDraggingRef = React.useRef(false);

  const percentage = Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100));

  const updateFromPointer = React.useCallback(
    (clientX: number) => {
      if (!trackRef.current) return;
      const rect = trackRef.current.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const rawVal = min + ratio * (max - min);
      const steppedVal = Math.round(rawVal / step) * step;
      const clampedVal = Math.max(min, Math.min(max, steppedVal));
      onChange(clampedVal);
    },
    [min, max, step, onChange]
  );

  const handlePointerDown = (e: React.PointerEvent) => {
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    isDraggingRef.current = true;
    updateFromPointer(e.clientX);
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (isDraggingRef.current) {
      updateFromPointer(e.clientX);
    }
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    if (isDraggingRef.current) {
      isDraggingRef.current = false;
      try {
        (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
      } catch {}
    }
  };

  return (
    <div className={`flex items-center ${showValue ? "gap-3" : ""} ${className}`}>
      <div
        ref={trackRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className="flex-1 h-5 flex items-center relative select-none"
      >
        <div className="w-full h-1.5 bg-slate-900/[0.08] dark:bg-white/[0.12] border border-slate-900/[0.11] dark:border-white/[0.10] shadow-[inset_0_1px_1.5px_rgba(15,23,42,0.05)] dark:shadow-[inset_0_1px_1.5px_rgba(0,0,0,0.35)] rounded-full relative overflow-visible">
          <div
            className="h-full rounded-full"
            style={{ width: `${percentage}%`, background: "var(--ambient-accent, #D97706)" }}
          />
          <div
            className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3.5 h-3.5 rounded-full bg-white dark:bg-[#161D2B] shadow-[0_1px_4px_rgba(15,23,42,0.25)] dark:shadow-[0_1px_4px_rgba(0,0,0,0.5)] pointer-events-none transition-transform active:scale-110"
            style={{ left: `${percentage}%`, border: "2.5px solid var(--ambient-accent, #D97706)" }}
          />
        </div>
      </div>
      {showValue && (
        <span className="text-xs font-sans font-semibold text-[#0F172A] dark:text-slate-100 tabular-nums min-w-[3rem] text-right select-none">
          {formatValue ? formatValue(value) : value}
          {unit && <span className="ml-[3px] text-[10px] text-slate-500 dark:text-slate-400 font-normal tabular-nums">{unit}</span>}
        </span>
      )}
    </div>
  );
};

interface ModalMorphGeometry {
  tipWidth: number;
  tipHeight: number;
  tipRadius: number;
  targetWidth: number;
  targetHeight: number;
  deltaX: number;
  deltaY: number;
  /** 起点胶囊底边与终态面板底边的垂直偏差（用于全程底边单调锚定，防上移） */
  deltaBottomY: number;
}

// 计算面板相对锚点（底栏按钮悬停胶囊或小型二级菜单气泡）的展开/收缩起止几何与中心偏移
function computeModalMorphGeometry(
  anchorId: "eq" | "library" | "settings" | "volume" | "more",
  targetRect?: DOMRect | null,
  customPill?: { width: number; height: number; radius: number } | null
): ModalMorphGeometry {
  const tipWidth = customPill
    ? customPill.width
    : measureQuartzTooltipWidth(PANEL_TOOLTIP_TEXT_MAP[anchorId as "eq" | "library" | "settings"]);
  const tipHeight = customPill ? customPill.height : TOOLTIP_HEIGHT;
  const tipRadius = customPill ? customPill.radius : TOOLTIP_RADIUS;

  const fallbackW = Math.min(768, Math.max(320, window.innerWidth - 24));
  const fallbackH = Math.min(508, Math.max(240, window.innerHeight - 174));
  const rect = targetRect && targetRect.width > 0 && targetRect.height > 0
    ? targetRect
    : ({
        left: (window.innerWidth - fallbackW) / 2,
        top: window.innerHeight - 114 - fallbackH,
        width: fallbackW,
        height: fallbackH,
        bottom: window.innerHeight - 114,
      } as DOMRect);

  const targetWidth = Math.round(rect.width);
  const targetHeight = Math.round(rect.height);

  try {
    const slotEl =
      document.querySelector(`[data-dock-slot="${anchorId}"]`) ??
      document.querySelector(`[data-dock-id="${anchorId}"]`);

    if (slotEl) {
      const slotRect = slotEl.getBoundingClientRect();

      // 胶囊底边需与 ControlIsland 中 bottom: calc(100% + 44px) 对齐，并换算为两者的中心坐标差
      const anchorCenterX = slotRect.left + slotRect.width / 2;
      const anchorBottomY = slotRect.top - 44;
      const anchorCenterY = anchorBottomY - tipHeight / 2;

      const targetCenterX = rect.left + rect.width / 2;
      const targetCenterY = rect.top + rect.height / 2;
      const deltaY = Math.round((anchorCenterY - targetCenterY) * 100) / 100;
      const deltaBottomY = Math.round((deltaY + (tipHeight - targetHeight) * 0.5) * 100) / 100;

      return {
        tipWidth,
        tipHeight,
        tipRadius,
        targetWidth,
        targetHeight,
        deltaX: Math.round((anchorCenterX - targetCenterX) * 100) / 100,
        deltaY,
        deltaBottomY,
      };
    }
  } catch {
    // 降级保护
  }

  return {
    tipWidth,
    tipHeight,
    tipRadius,
    targetWidth,
    targetHeight,
    deltaX: 0,
    deltaY: 0,
    deltaBottomY: Math.round((tipHeight - targetHeight) * 0.5 * 100) / 100,
  };
}

function computeCoverCollapseDelta(targetRect?: DOMRect | null): { x: number; y: number } {
  try {
    const coverEl = document.querySelector(".album-frame-mount");
    if (coverEl && targetRect && targetRect.width > 0) {
      const coverRect = coverEl.getBoundingClientRect();
      const coverCenterX = coverRect.left + coverRect.width / 2;
      const coverCenterY = coverRect.top + coverRect.height / 2;
      const modalCenterX = targetRect.left + targetRect.width / 2;
      const modalCenterY = targetRect.top + targetRect.height / 2;
      return {
        x: Math.round((coverCenterX - modalCenterX) * 10) / 10,
        y: Math.round((coverCenterY - modalCenterY) * 10) / 10,
      };
    }
  } catch {
    // 降级保护
  }
  return { x: 0, y: 0 };
}

const modalHeaderIconVariants = {
  initial: (dir: 1 | -1) => ({
    x: -dir * 10,
    scale: 0.84,
    rotate: -dir * 14,
    opacity: 0,
  }),
  animate: {
    x: 0,
    scale: 1,
    rotate: 0,
    opacity: 1,
    transition: {
      delay: 0.04,
      duration: 0.18,
      ease: [0.22, 1, 0.36, 1] as const,
    },
  },
  exit: (dir: 1 | -1) => ({
    x: dir * 10,
    scale: 0.84,
    rotate: dir * 14,
    opacity: 0,
    transition: {
      duration: 0.08,
      ease: [0.4, 0, 1, 1] as const,
    },
  }),
};

const modalHeaderTitleVariants = {
  initial: (dir: 1 | -1) => ({
    x: -dir * 14,
    opacity: 0,
  }),
  animate: {
    x: 0,
    opacity: 1,
    transition: {
      delay: 0.04,
      duration: 0.18,
      ease: [0.22, 1, 0.36, 1] as const,
    },
  },
  exit: (dir: 1 | -1) => ({
    x: dir * 14,
    opacity: 0,
    transition: {
      duration: 0.08,
      ease: [0.4, 0, 1, 1] as const,
    },
  }),
};

const modalHeaderExtraVariants = {
  initial: (dir: 1 | -1) => ({
    x: -dir * 14,
    opacity: 0,
  }),
  animate: {
    x: 0,
    opacity: 1,
    transition: {
      delay: 0.04,
      duration: 0.18,
      ease: [0.22, 1, 0.36, 1] as const,
    },
  },
  exit: (dir: 1 | -1) => ({
    x: dir * 14,
    opacity: 0,
    transition: {
      duration: 0.08,
      ease: [0.4, 0, 1, 1] as const,
    },
  }),
};

const modalBodyVariants = {
  initial: (dir: 1 | -1) => ({
    x: -dir * 24,
    opacity: 0,
  }),
  animate: {
    x: 0,
    opacity: 1,
    transition: {
      x: { delay: 0.04, duration: 0.19, ease: [0.22, 1, 0.36, 1] as const },
      opacity: { delay: 0.04, duration: 0.15, ease: "easeOut" as const },
    },
  },
  exit: (dir: 1 | -1) => ({
    x: dir * 20,
    opacity: 0,
    pointerEvents: "none" as const,
    transition: {
      x: { duration: 0.085, ease: [0.4, 0, 1, 1] as const },
      opacity: { duration: 0.075, ease: [0.4, 0, 1, 1] as const },
    },
  }),
};

/**
 * 主舞台二级弹出面板外壳组件。
 * 以触发按钮的 27px 悬停胶囊或底栏气泡为基底固定底边展开；关闭时反向收缩回原锚点或向黑胶封面坍缩。
 * 内容层锁定终态像素宽高并由外框裁切，保证扩缩期间内部列表与 Canvas 不触发布局重排。
 */
export const UnifiedStageModal: React.FC<UnifiedStageModalProps> = ({
  id,
  title,
  subtitle,
  icon,
  headerRightExtra,
  onClose,
  children,
  maxWidthClass = "max-w-3xl",
  maxHeightPx = 508,
  collapseTarget = "dock",
  openedFromTooltip = false,
  openedFromPopover = null,
  getCollapseTarget,
  getExitEndpoint,
  shouldRestoreHoverOnDockExit,
  onRestoreTooltipInstant,
  onHandoffToPopoverInstant,
}) => {
  const [isPresent, safeToRemove] = usePresence();
  const [isEntered, setIsEntered] = useState(false);

  const isEnteredRef = useRef(false);
  const latestIdRef = useRef(id);
  latestIdRef.current = id;

  // 根据底栏按钮相对水平位置判定大型面板互切方向 (+1 向右切入，-1 向左切入)
  const prevPanelIdRef = useRef<"eq" | "library" | "settings">(id);
  const switchDirRef = useRef<1 | -1>(1);
  if (prevPanelIdRef.current !== id) {
    const prevId = prevPanelIdRef.current;
    prevPanelIdRef.current = id;
    try {
      const prevEl =
        document.querySelector(`[data-dock-slot="${prevId}"]`) ??
        document.querySelector(`[data-dock-id="${prevId}"]`);
      const nextEl =
        document.querySelector(`[data-dock-slot="${id}"]`) ??
        document.querySelector(`[data-dock-id="${id}"]`);
      if (prevEl && nextEl) {
        switchDirRef.current =
          nextEl.getBoundingClientRect().left >= prevEl.getBoundingClientRect().left ? 1 : -1;
      }
    } catch {
      switchDirRef.current = 1;
    }
  }
  const switchDir = switchDirRef.current;
  const openedFromPopoverRef = useRef(openedFromPopover);
  openedFromPopoverRef.current = openedFromPopover;
  const getCollapseTargetRef = useRef(getCollapseTarget);
  getCollapseTargetRef.current = getCollapseTarget;
  const getExitEndpointRef = useRef(getExitEndpoint);
  getExitEndpointRef.current = getExitEndpoint;
  const shouldRestoreHoverRef = useRef(shouldRestoreHoverOnDockExit);
  shouldRestoreHoverRef.current = shouldRestoreHoverOnDockExit;
  const onRestoreTooltipInstantRef = useRef(onRestoreTooltipInstant);
  onRestoreTooltipInstantRef.current = onRestoreTooltipInstant;
  const onHandoffToPopoverInstantRef = useRef(onHandoffToPopoverInstant);
  onHandoffToPopoverInstantRef.current = onHandoffToPopoverInstant;

  const targetFrameRef = useRef<HTMLDivElement>(null);
  const contentHostRef = useRef<HTMLDivElement>(null);
  const activeAnimsRef = useRef<Array<{ stop: () => void }>>([]);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);

  const progressMv = useMotionValue(0);
  const xMv = useMotionValue(0);
  const yMv = useMotionValue(0);
  const widthMv = useMotionValue(openedFromPopover ? openedFromPopover.width : 56);
  const heightMv = useMotionValue(openedFromPopover ? openedFromPopover.height : TOOLTIP_HEIGHT);
  const radiusMv = useMotionValue(openedFromPopover ? openedFromPopover.radius : TOOLTIP_RADIUS);
  const shellScaleMv = useMotionValue(1);
  const transformOriginMv = useMotionValue<string>("50% 50%");
  const shellOpacityMv = useMotionValue(openedFromTooltip || openedFromPopover ? 1 : 0);
  const denseTintOpacityMv = useMotionValue(0);
  const tipTextOpacityMv = useMotionValue(openedFromTooltip && !openedFromPopover ? 1 : 0);
  const tipTextYMv = useMotionValue(0);
  const tipTextScaleMv = useMotionValue(1);
  const contentOpacityMv = useMotionValue(0);
  const contentScaleMv = useMotionValue<number>(MORPH_CURVES.modalContentScaleStart);

  const stopActiveAnims = () => {
    for (const ctrl of activeAnimsRef.current) {
      ctrl.stop();
    }
    activeAnimsRef.current = [];
  };

  useLayoutEffect(() => {
    let cancelled = false;
    stopActiveAnims();
    resizeObserverRef.current?.disconnect();
    resizeObserverRef.current = null;

    const frameEl = targetFrameRef.current;
    const targetRect = frameEl?.getBoundingClientRect() ?? null;

    const applyLockedContentSize = (w: number, h: number) => {
      if (!contentHostRef.current) return;
      contentHostRef.current.style.width = `${w}px`;
      contentHostRef.current.style.height = `${h}px`;
    };

    if (isPresent) {
      const entryPopover = openedFromPopoverRef.current;
      const geom = entryPopover
        ? computeModalMorphGeometry(entryPopover.id, targetRect, entryPopover)
        : computeModalMorphGeometry(latestIdRef.current, targetRect);
      applyLockedContentSize(geom.targetWidth, geom.targetHeight);

      // 底边单调锚定：以底边基准线随尺寸曲线单调插值并反算中心 Y，消除展开前中段底边上移
      const syncOpenGeometry = (t: number) => {
        const pPosX = evalCubicBezier(MORPH_CURVES.modalOpenPosX, t);
        const pSize = evalCubicBezier(MORPH_CURVES.modalOpenSize, t);
        const w = Math.round((geom.tipWidth + (geom.targetWidth - geom.tipWidth) * pSize) * 100) / 100;
        const h = Math.round((geom.tipHeight + (geom.targetHeight - geom.tipHeight) * pSize) * 100) / 100;
        const bottomOffset = geom.deltaBottomY * (1 - pSize);
        xMv.set(geom.deltaX * (1 - pPosX));
        yMv.set(bottomOffset + (geom.targetHeight - h) * 0.5);
        widthMv.set(w);
        heightMv.set(h);
        radiusMv.set(computeOrganicRadius(geom.tipRadius, 24, pSize, w, h));
        denseTintOpacityMv.set(Math.min(1, pSize * 1.15));
        contentScaleMv.set(
          MORPH_CURVES.modalContentScaleStart + (1 - MORPH_CURVES.modalContentScaleStart) * pSize
        );
      };

      // 入场首帧同步对齐起始锚点几何，避免首帧闪烁
      progressMv.set(0);
      syncOpenGeometry(0);
      shellScaleMv.set(1);
      transformOriginMv.set("50% 50%");
      shellOpacityMv.set(entryPopover || openedFromTooltip ? 1 : 0);
      tipTextOpacityMv.set(!entryPopover && openedFromTooltip ? 1 : 0);
      tipTextYMv.set(0);
      tipTextScaleMv.set(1);
      contentOpacityMv.set(0);

      const unsubProgress = progressMv.on("change", syncOpenGeometry);

      const attachResizeSync = () => {
        if (cancelled || !targetFrameRef.current) return;
        resizeObserverRef.current?.disconnect();
        const ro = new ResizeObserver((entries) => {
          if (cancelled || !isEnteredRef.current) return;
          const entry = entries[0];
          if (!entry) return;
          const nextW = Math.round(entry.contentRect.width);
          const nextH = Math.round(entry.contentRect.height);
          if (nextW > 0 && nextH > 0) {
            widthMv.set(nextW);
            heightMv.set(nextH);
            applyLockedContentSize(nextW, nextH);
          }
        });
        ro.observe(targetFrameRef.current);
        resizeObserverRef.current = ro;
      };

      // 方案一（展开）：旧提示文字 0~65ms 快速溶解，65~110ms 纯玻璃膨胀间隙，110~275ms 面板内容浮现
      activeAnimsRef.current = [
        animate(progressMv, 1, {
          duration: MORPH_CURVES.modalOpenDuration,
          ease: "linear",
          onComplete: () => {
            if (cancelled) return;
            syncOpenGeometry(1);
            if (!isEnteredRef.current) {
              isEnteredRef.current = true;
              setIsEntered(true);
            }
            attachResizeSync();
          },
        }),
        animate(contentOpacityMv, 1, {
          delay: MORPH_CURVES.modalContentEnterDelay,
          duration: MORPH_CURVES.modalContentEnterDuration,
          ease: [0.22, 1, 0.36, 1],
        }),
      ];

      if (!entryPopover) {
        if (openedFromTooltip) {
          activeAnimsRef.current.push(
            animate(tipTextOpacityMv, 0, {
              duration: MORPH_CURVES.modalTipExitDuration,
              ease: [0.4, 0, 1, 1],
            }),
            animate(tipTextYMv, -3, {
              duration: MORPH_CURVES.modalTipExitDuration,
              ease: [0.4, 0, 1, 1],
            }),
            animate(tipTextScaleMv, 0.92, {
              duration: MORPH_CURVES.modalTipExitDuration,
              ease: [0.4, 0, 1, 1],
            })
          );
        } else {
          activeAnimsRef.current.push(
            animate(shellOpacityMv, 1, {
              duration: 0.075,
              ease: "easeOut",
            })
          );
        }
      }

      return () => {
        cancelled = true;
        unsubProgress();
        stopActiveAnims();
        resizeObserverRef.current?.disconnect();
        resizeObserverRef.current = null;
      };
    }

    // 退场阶段：锁定当前像素宽高后反向向中心聚拢并归位，支持展开中途打断平滑接续
    if (targetRect && targetRect.width > 0 && targetRect.height > 0) {
      const curW = Math.round(targetRect.width);
      const curH = Math.round(targetRect.height);
      applyLockedContentSize(curW, curH);
    }

    const fallbackCollapseTarget = getCollapseTargetRef.current
      ? getCollapseTargetRef.current()
      : collapseTarget;
    const exitEndpoint: ModalMorphEndpoint = getExitEndpointRef.current
      ? getExitEndpointRef.current()
      : fallbackCollapseTarget === "cover"
      ? { type: "cover" }
      : { type: "tooltip", id: latestIdRef.current };

    if (exitEndpoint.type === "cover") {
      transformOriginMv.set("50% 50%");
      tipTextOpacityMv.set(0);
      const coverDelta = computeCoverCollapseDelta(targetRect);
      const exitEase: [number, number, number, number] = [0.4, 0, 0.18, 1];

      activeAnimsRef.current = [
        animate(xMv, coverDelta.x, { duration: 0.24, ease: exitEase }),
        animate(yMv, coverDelta.y, { duration: 0.24, ease: exitEase }),
        animate(shellScaleMv, 0.12, { duration: 0.24, ease: exitEase }),
        animate(radiusMv, 999, { duration: 0.22, ease: [0.4, 0, 0.2, 1] }),
        animate(shellOpacityMv, 0, {
          delay: 0.14,
          duration: 0.1,
          ease: [0.32, 0, 0.67, 1],
          onComplete: () => {
            if (!cancelled) safeToRemove();
          },
        }),
      ];

      return () => {
        cancelled = true;
        stopActiveAnims();
      };
    }

    const startX = xMv.get();
    const startY = yMv.get();
    const startW = widthMv.get() > 0 ? widthMv.get() : Math.round(targetRect?.width ?? 768);
    const startH = heightMv.get() > 0 ? heightMv.get() : Math.round(targetRect?.height ?? 508);
    const startR = radiusMv.get() > 0 ? radiusMv.get() : 24;
    const startTint = denseTintOpacityMv.get();
    const startContentScale = contentScaleMv.get();

    // 退场回底栏方向时将缩放锚点切到底边中点，确保叠加 shellScaleMv 缩隐时下边框零垂直位移
    transformOriginMv.set("50% 100%");

    const makeCloseSync = (
      geom: ModalMorphGeometry,
      opts?: {
        targetWidth?: number;
        targetHeight?: number;
        targetRadius?: number;
        targetBottomOffset?: number;
        sizeCurve?: readonly [number, number, number, number];
        posXCurve?: readonly [number, number, number, number];
      }
    ) => {
      const startBottomOffset = startY + (startH - geom.targetHeight) * 0.5;
      const endW = opts?.targetWidth ?? geom.tipWidth;
      const endH = opts?.targetHeight ?? geom.tipHeight;
      const endR = opts?.targetRadius ?? geom.tipRadius;
      const targetBottomOffset = opts?.targetBottomOffset ?? geom.deltaBottomY;
      const sizeCurve = opts?.sizeCurve ?? MORPH_CURVES.modalCloseSize;
      const posXCurve = opts?.posXCurve ?? MORPH_CURVES.modalClosePosX;
      return (u: number) => {
        const uSize = evalCubicBezier(sizeCurve, u);
        const uPosX = evalCubicBezier(posXCurve, u);
        const w = Math.round((startW + (endW - startW) * uSize) * 100) / 100;
        const h = Math.round((startH + (endH - startH) * uSize) * 100) / 100;
        const bottomOffset = startBottomOffset + (targetBottomOffset - startBottomOffset) * uSize;
        xMv.set(startX + (geom.deltaX - startX) * uPosX);
        yMv.set(bottomOffset + (geom.targetHeight - h) * 0.5);
        widthMv.set(w);
        heightMv.set(h);
        radiusMv.set(computeOrganicRadius(endR, startR, 1 - uSize, w, h));
        denseTintOpacityMv.set(startTint * (1 - Math.min(1, uSize * 1.15)));
        contentScaleMv.set(
          startContentScale + (MORPH_CURVES.modalContentScaleStart - startContentScale) * uSize
        );
      };
    };

    const closeDur = MORPH_CURVES.modalCloseDuration;
    const contentExitDur = MORPH_CURVES.modalContentExitDuration;

    if (exitEndpoint.type === "popover") {
      const geom = computeModalMorphGeometry(exitEndpoint.id, targetRect, {
        width: exitEndpoint.width,
        height: exitEndpoint.height,
        radius: exitEndpoint.radius,
      });

      const syncExitGeometry = makeCloseSync(geom);
      progressMv.set(0);
      const unsubExitProgress = progressMv.on("change", syncExitGeometry);
      shellOpacityMv.set(1);
      tipTextOpacityMv.set(0);

      activeAnimsRef.current = [
        animate(contentOpacityMv, 0, {
          duration: contentExitDur,
          ease: [0.4, 0, 1, 1],
        }),
        animate(progressMv, 1, {
          duration: closeDur,
          ease: "linear",
          onComplete: () => {
            if (cancelled) return;
            syncExitGeometry(1);
            onHandoffToPopoverInstantRef.current?.(exitEndpoint.id);
            safeToRemove();
          },
        }),
      ];

      return () => {
        cancelled = true;
        unsubExitProgress();
        stopActiveAnims();
      };
    }

    // 悬停还原胶囊时执行 0~60ms 内容快消 + 60~160ms 容器收缩 + 160~240ms 胶囊文字落锁；直接关闭则锁定底边原位缩隐
    const exitAnchorId = exitEndpoint.id;
    const geom = computeModalMorphGeometry(exitAnchorId, targetRect);

    const allowRestore = shouldRestoreHoverRef.current ? shouldRestoreHoverRef.current() : true;
    const isHoveringSource = Boolean(document.querySelector(`[data-dock-slot="${exitAnchorId}"]:hover`));
    const willRestoreTooltip = allowRestore && isHoveringSource;

    const startBottomOffset = startY + (startH - geom.targetHeight) * 0.5;
    const dismissW = Math.max(20, Math.round(geom.tipWidth * 0.45));
    const dismissH = Math.max(14, Math.round(geom.tipHeight * 0.52));
    const dismissR = Math.round(dismissH * 0.5 * 100) / 100;
    const activeCloseDur = willRestoreTooltip ? closeDur : MORPH_CURVES.modalDismissDuration;

    const syncExitGeometry = willRestoreTooltip
      ? makeCloseSync(geom)
      : makeCloseSync(geom, {
          targetWidth: dismissW,
          targetHeight: dismissH,
          targetRadius: dismissR,
          targetBottomOffset: startBottomOffset,
          sizeCurve: MORPH_CURVES.modalDismissSize,
          posXCurve: MORPH_CURVES.modalDismissPosX,
        });
    progressMv.set(0);
    const unsubExitProgress = progressMv.on("change", syncExitGeometry);

    let finishedParts = 0;
    const handleExitPartDone = () => {
      if (cancelled) return;
      finishedParts += 1;
      if (finishedParts >= 2) {
        syncExitGeometry(1);
        if (willRestoreTooltip) {
          onRestoreTooltipInstantRef.current?.(exitAnchorId, PANEL_TOOLTIP_TEXT_MAP[exitAnchorId]);
        }
        safeToRemove();
      }
    };

    activeAnimsRef.current = [
      animate(contentOpacityMv, 0, {
        duration: contentExitDur,
        ease: [0.4, 0, 1, 1],
      }),
      animate(progressMv, 1, {
        duration: activeCloseDur,
        ease: "linear",
        onComplete: handleExitPartDone,
      }),
    ];

    if (willRestoreTooltip) {
      shellOpacityMv.set(1);
      tipTextOpacityMv.set(0);
      tipTextYMv.set(3);
      tipTextScaleMv.set(0.92);
      activeAnimsRef.current.push(
        animate(tipTextOpacityMv, 1, {
          delay: MORPH_CURVES.modalTipEnterDelay,
          duration: MORPH_CURVES.modalTipEnterDuration,
          ease: [0.33, 1, 0.68, 1],
          onComplete: handleExitPartDone,
        }),
        animate(tipTextYMv, 0, {
          delay: MORPH_CURVES.modalTipEnterDelay,
          duration: MORPH_CURVES.modalTipEnterDuration,
          ease: [0.33, 1, 0.68, 1],
        }),
        animate(tipTextScaleMv, 1, {
          delay: MORPH_CURVES.modalTipEnterDelay,
          duration: MORPH_CURVES.modalTipEnterDuration,
          ease: [0.33, 1, 0.68, 1],
        })
      );
    } else {
      tipTextOpacityMv.set(0);
      activeAnimsRef.current.push(
        animate(shellScaleMv, 0.78, {
          duration: activeCloseDur,
          ease: [...MORPH_CURVES.modalDismissSize],
        }),
        animate(shellOpacityMv, 0, {
          delay: 0.025,
          duration: activeCloseDur - 0.025,
          ease: [0.32, 0, 0.67, 1],
          onComplete: handleExitPartDone,
        })
      );
    }

    return () => {
      cancelled = true;
      unsubExitProgress();
      stopActiveAnims();
    };
  }, [isPresent]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div
      data-modal-container="true"
      className="absolute top-[44px] bottom-0 left-0 right-0 pb-[115px] z-20 flex flex-col items-center justify-end px-3 pt-4 select-none pointer-events-auto"
      onClick={() => {
        // 窗口刚从失焦唤醒时的伴生点击不触发遮罩关闭，保留当前已打开面板
        if (isWindowJustFocused()) {
          return;
        }
        onClose("dock");
      }}
    >
      {/* 静态终态尺寸参照框：居中对齐保证扩缩由几何中心向四周发散且子面板不重排 */}
      <div
        ref={targetFrameRef}
        style={{ maxHeight: `min(${maxHeightPx}px, 100%)` }}
        className={`relative w-full ${maxWidthClass} h-full flex items-center justify-center pointer-events-none`}
      >
        <motion.div
          onClick={(e) => e.stopPropagation()}
          style={{
            x: xMv,
            y: yMv,
            width: widthMv,
            height: heightMv,
            borderRadius: radiusMv,
            scale: shellScaleMv,
            opacity: shellOpacityMv,
            transformOrigin: transformOriginMv,
          }}
          data-stage-modal="true"
          className="border border-white/85 dark:border-white/[0.13] shadow-[0_0_0_1px_rgba(15,23,42,0.08),0_24px_60px_-12px_rgba(15,23,42,0.16),0_6px_20px_-4px_rgba(15,23,42,0.07),inset_0_1px_0.5px_rgba(255,255,255,0.92)] dark:shadow-[0_0_0_1px_rgba(255,255,255,0.06),0_24px_60px_-12px_rgba(0,0,0,0.65),0_6px_20px_-4px_rgba(0,0,0,0.38),inset_0_1px_0.5px_rgba(255,255,255,0.12)] overflow-hidden text-[#0F172A] dark:text-slate-100 relative isolate pointer-events-auto shrink-0"
        >
          {/* 独立 z-0 毛玻璃背景层：保持恒定模糊半径以规避逐帧重采样，通过叠加层透明度过渡底色浓度 */}
          <div
            className="absolute inset-0 rounded-[inherit] pointer-events-none z-0 backdrop-blur-[28px] backdrop-saturate-[180%]"
            style={{
              background: "var(--quartz-modal-glass-base)",
              transform: "translateZ(0)",
            }}
          >
            <motion.div
              className="absolute inset-0 rounded-[inherit]"
              style={{
                opacity: denseTintOpacityMv,
                background: "var(--quartz-modal-glass-dense)",
              }}
            />
          </div>

          {/* 固定尺寸面板内容层：置入独立 z-10 GPU 合成层并居中锚定，消除动画终帧层降级导致的文字像素跳变 */}
          <div
            ref={contentHostRef}
            style={{
              position: "absolute",
              top: "50%",
              left: "50%",
              transform: "translate3d(-50%, -50%, 0)",
              willChange: "transform",
            }}
            className="z-10 flex flex-col overflow-hidden"
          >
            <motion.div
              style={{
                opacity: contentOpacityMv,
                scale: contentScaleMv,
                transformOrigin: "50% 50%",
              }}
              className="flex-1 min-h-0 flex flex-col overflow-hidden"
            >
              <div
                data-modal-header="true"
                style={{ background: "var(--quartz-modal-header-bg)" }}
                className="h-[52px] px-6 border-b border-slate-900/[0.085] dark:border-white/[0.085] flex items-center justify-between shrink-0"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <div className="relative w-5 h-5 shrink-0">
                    <AnimatePresence initial={false} custom={switchDir}>
                      <motion.div
                        key={id}
                        custom={switchDir}
                        variants={modalHeaderIconVariants}
                        initial="initial"
                        animate="animate"
                        exit="exit"
                        className="absolute inset-0 flex items-center justify-center text-[#1E293B] dark:text-slate-200 transform-gpu"
                      >
                        {icon}
                      </motion.div>
                    </AnimatePresence>
                  </div>
                  <div className="relative h-[22px] min-w-[140px] flex items-center">
                    <AnimatePresence initial={false} custom={switchDir}>
                      <motion.span
                        key={id}
                        custom={switchDir}
                        variants={modalHeaderTitleVariants}
                        initial="initial"
                        animate="animate"
                        exit="exit"
                        className="absolute left-0 top-0 bottom-0 flex items-center text-[15px] font-semibold tracking-tight text-[#0F172A] dark:text-slate-100 whitespace-nowrap transform-gpu"
                      >
                        {title}
                      </motion.span>
                    </AnimatePresence>
                  </div>
                  {subtitle && <div className="shrink-0">{subtitle}</div>}
                </div>

                <div className="flex items-center gap-3 shrink-0">
                  <AnimatePresence initial={false} custom={switchDir}>
                    {headerRightExtra && (
                      <motion.div
                        key={id}
                        custom={switchDir}
                        variants={modalHeaderExtraVariants}
                        initial="initial"
                        animate="animate"
                        exit="exit"
                        className="flex items-center transform-gpu"
                      >
                        {headerRightExtra}
                      </motion.div>
                    )}
                  </AnimatePresence>
                  <motion.button
                    whileHover={{ rotate: 90 }}
                    whileTap={{ scale: 0.92 }}
                    onClick={() => onClose("dock")}
                    className="quartz-hover-surface quartz-hover-subtle w-7 h-7 rounded-full flex items-center justify-center text-slate-500 dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-white transition-colors"
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" strokeLinejoin="round" className="relative z-10">
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </motion.button>
                </div>
              </div>

              <ModalEnteredContext.Provider value={isEntered}>
                <div className="flex-1 min-h-0 flex flex-col overflow-hidden relative bg-white/45 dark:bg-[#0B101B]/45">
                  <AnimatePresence initial={false} custom={switchDir}>
                    <motion.div
                      key={id}
                      custom={switchDir}
                      variants={modalBodyVariants}
                      initial="initial"
                      animate="animate"
                      exit="exit"
                      style={{ transformOrigin: "50% 50%" }}
                      className="absolute inset-0 flex flex-col overflow-hidden transform-gpu"
                    >
                      {/* 隔离外层 AnimatePresence initial={false}，避免阻断子面板内部挂载动画 */}
                      <PresenceContext.Provider value={null}>
                        {children}
                      </PresenceContext.Provider>
                    </motion.div>
                  </AnimatePresence>
                </div>
              </ModalEnteredContext.Provider>
            </motion.div>
          </div>
          {/* 方案一交接悬停文本层：置入形变外壳内居中，采用错峰快消与晚现，与 MeasuredTooltipBubble 逐字排版同构 */}
          <motion.div
            aria-hidden="true"
            style={{ opacity: tipTextOpacityMv }}
            className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center whitespace-nowrap text-[11px] font-medium tracking-[0.01em] text-[rgba(15,23,42,0.84)] dark:text-[rgba(241,245,249,0.90)]"
          >
            <motion.span
              data-modal-tip-text="true"
              style={{ y: tipTextYMv, scale: tipTextScaleMv, transformOrigin: "50% 50%" }}
              className="inline-flex items-center h-[16px] leading-[16px]"
            >
              {Array.from(PANEL_TOOLTIP_TEXT_MAP[id]).map((char, idx) => (
                <span key={idx} className="inline-block">
                  {char === " " ? "\u00A0" : char}
                </span>
              ))}
            </motion.span>
          </motion.div>
        </motion.div>
      </div>
    </div>
  );
};
