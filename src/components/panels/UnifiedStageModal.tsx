import React, { useEffect, useRef, createContext, useContext } from "react";
import { motion, AnimatePresence, PresenceContext, usePresence } from "framer-motion";
import { isWindowJustFocused } from "../../utils/windowFocusGrace";
import { getPanelTooltipText } from "../../utils/pillMeasure";
import {
  ModalMorphEndpoint,
  notifyStageModalLayoutChange,
  resolvePanelSwitchDirection,
} from "./modal/modalGeometry";
import { useModalMorphAnimation } from "./modal/useModalMorphAnimation";
import { ModalHeader } from "./modal/ModalHeader";

export type { ModalMorphEndpoint };

const ModalEnteredContext = createContext<boolean>(false);

/**
 * 返回所属 UnifiedStageModal 是否已完成入场展开动画。
 * 子组件用于门控 `layoutId` 等 FLIP 投影动画，避免面板扩缩期间异步更新引发选中背景块错位掉落。
 */
export const useModalEntered = () => useContext(ModalEnteredContext);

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
  const targetFrameRef = useRef<HTMLDivElement>(null);
  const contentHostRef = useRef<HTMLDivElement>(null);

  const prevPanelIdRef = useRef<"eq" | "library" | "settings">(id);
  const switchDirRef = useRef<1 | -1>(1);
  if (prevPanelIdRef.current !== id) {
    switchDirRef.current = resolvePanelSwitchDirection(prevPanelIdRef.current, id);
    prevPanelIdRef.current = id;
  }
  const switchDir = switchDirRef.current;

  const {
    isEntered,
    xMv,
    yMv,
    widthMv,
    heightMv,
    radiusMv,
    shellScaleMv,
    transformOriginMv,
    shellOpacityMv,
    denseTintOpacityMv,
    tipTextOpacityMv,
    tipTextYMv,
    tipTextScaleMv,
    contentOpacityMv,
    contentScaleMv,
  } = useModalMorphAnimation({
    id,
    isPresent,
    safeToRemove,
    collapseTarget,
    openedFromTooltip,
    openedFromPopover,
    getCollapseTarget,
    getExitEndpoint,
    shouldRestoreHoverOnDockExit,
    onRestoreTooltipInstant,
    onHandoffToPopoverInstant,
    targetFrameRef,
    contentHostRef,
  });

  // 面板彻底卸载后通知 ToastContainer 立即重算并归位至主窗口顶栏下方
  useEffect(() => {
    return () => {
      notifyStageModalLayoutChange();
    };
  }, []);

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
          data-modal-entered={isEntered ? "true" : "false"}
          data-modal-exiting={isPresent ? "false" : "true"}
          data-modal-max-height={maxHeightPx}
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
              <ModalHeader
                id={id}
                title={title}
                subtitle={subtitle}
                icon={icon}
                headerRightExtra={headerRightExtra}
                switchDir={switchDir}
                onClose={() => onClose("dock")}
              />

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
                      <PresenceContext.Provider value={null}>{children}</PresenceContext.Provider>
                    </motion.div>
                  </AnimatePresence>
                </div>
              </ModalEnteredContext.Provider>
            </motion.div>
          </div>

          {/* 交接悬停文本层：置入形变外壳内居中，与 MeasuredTooltipBubble 逐字排版同构 */}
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
              {Array.from(getPanelTooltipText(id)).map((char, idx) => (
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
