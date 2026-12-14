import React, { useState, useEffect, useLayoutEffect, useCallback, useRef } from "react";
import { motion, AnimatePresence, useMotionValue, animate } from "framer-motion";
import { useToastStore, ToastType } from "../../stores/useToastStore";
import { STAGE_MODAL_LAYOUT_EVENT } from "../panels/modal/modalGeometry";
import { FeatheredSweepText } from "./FeatheredSweepText";

/**
 * 计算全局通知中心纵坐标：
 * - 面板已完成入场且未处于退场态时，精确对齐已挂载的顶栏中心；
 * - 面板处于展开途中时，直接采用静态终态公式一步到位，避免采样动画瞬态坐标导致通知掉底；
 * - 面板进入退场态或已卸载时，立即回落至主窗口标题栏下方（rootTop + 54）。
 */
function computeToastCenterY(): number {
  const rootEl = document.getElementById("main-window-root");
  const rootTop = rootEl ? rootEl.getBoundingClientRect().top : 0;

  const containerEl = document.querySelector<HTMLElement>('[data-modal-container="true"]');
  const modalEl = document.querySelector<HTMLElement>('[data-stage-modal="true"]');

  if (containerEl && modalEl && modalEl.getAttribute("data-modal-exiting") !== "true") {
    const isEntered = modalEl.getAttribute("data-modal-entered") === "true";
    if (isEntered) {
      const headerEl = modalEl.querySelector<HTMLElement>('[data-modal-header="true"]');
      if (headerEl) {
        const headerRect = headerEl.getBoundingClientRect();
        if (headerRect.height > 0) {
          return Math.round(headerRect.top + headerRect.height / 2);
        }
      }
    }

    const containerRect = containerEl.getBoundingClientRect();
    const maxModalHeight = Number(modalEl.getAttribute("data-modal-max-height")) || 508;
    const availableHeight = containerRect.height - 16 - 115;
    const modalHeight = Math.min(maxModalHeight, Math.max(0, availableHeight));
    const stableModalBottom = containerRect.bottom - 115;
    const stableModalTop = stableModalBottom - modalHeight;

    return Math.round(stableModalTop + 26);
  }

  return Math.round(rootTop + 54);
}

function clampToastWidth(measuredWidth: number): number {
  const maxAllowed = Math.max(160, window.innerWidth - 32);
  return Math.min(Math.ceil(measuredWidth), maxAllowed);
}

function renderToastIcon(type: ToastType): React.ReactNode {
  switch (type) {
    case "loading":
      return (
        <svg
          className="animate-spin text-amber-600 shrink-0"
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.3"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
          <path d="M3 3v5h5" />
          <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
          <path d="M16 21h5v-5" />
        </svg>
      );
    case "success":
      return (
        <svg
          className="text-emerald-600 shrink-0"
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="12" r="10" className="opacity-20 fill-emerald-500" />
          <polyline points="9 12 11 14 15 9" />
        </svg>
      );
    case "error":
      return (
        <svg
          className="text-rose-500 shrink-0"
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.3"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="8" x2="12" y2="12" />
          <line x1="12" y1="16" x2="12.01" y2="16" />
        </svg>
      );
    case "info":
    default:
      return (
        <span
          style={{
            background: "var(--ambient-accent, #D97706)",
            boxShadow: "0 0 6px var(--ambient-glow, rgba(217, 119, 6, 0.4))",
          }}
          className="w-1.5 h-1.5 rounded-full shrink-0"
        />
      );
  }
}

/** 全局顶部居中单胶囊通知容器，自动对齐当前模态面板顶栏或主窗口标题栏下方。 */
export const ToastContainer: React.FC = () => {
  const activeToast = useToastStore((s) => s.activeToast);
  const [centerY, setCenterY] = useState<number>(() => computeToastCenterY());
  const widthMv = useMotionValue<number | string>("auto");
  const pulseScaleMv = useMotionValue(1);
  const hasMeasuredRef = useRef(false);
  const widthCtrlRef = useRef<ReturnType<typeof animate> | null>(null);
  const pulseCtrlRef = useRef<ReturnType<typeof animate> | null>(null);
  const sizerRef = useRef<HTMLDivElement>(null);
  const rafRef = useRef<number | null>(null);

  const scheduleLayoutSync = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      const nextY = computeToastCenterY();
      setCenterY((prev) => (prev === nextY ? prev : nextY));
      if (sizerRef.current && hasMeasuredRef.current) {
        const rect = sizerRef.current.getBoundingClientRect();
        if (rect.width > 0) {
          widthMv.set(clampToastWidth(rect.width));
        }
      }
    });
  }, [widthMv]);

  useLayoutEffect(() => {
    if (!activeToast) return;
    const nextY = computeToastCenterY();
    setCenterY((prev) => (prev === nextY ? prev : nextY));
  }, [activeToast?.id, activeToast?.pulseSeq]); // eslint-disable-line react-hooks/exhaustive-deps

  // 仅在通知存活期间监听窗口 resize 与模态面板显隐布局事件，同步刷新纵坐标与宽度上限
  useEffect(() => {
    if (!activeToast) return;
    window.addEventListener("resize", scheduleLayoutSync);
    window.addEventListener(STAGE_MODAL_LAYOUT_EVENT, scheduleLayoutSync);
    return () => {
      window.removeEventListener("resize", scheduleLayoutSync);
      window.removeEventListener(STAGE_MODAL_LAYOUT_EVENT, scheduleLayoutSync);
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [activeToast !== null, scheduleLayoutSync]); // eslint-disable-line react-hooks/exhaustive-deps

  // 通过同构离屏标尺同步测量内容宽度并钳制在视口安全宽度内，驱动胶囊宽度平顺形变
  useLayoutEffect(() => {
    if (!activeToast) {
      hasMeasuredRef.current = false;
      widthCtrlRef.current?.stop();
      widthCtrlRef.current = null;
      widthMv.set("auto");
      return;
    }
    if (!sizerRef.current) {
      return;
    }
    const rect = sizerRef.current.getBoundingClientRect();
    const targetW = clampToastWidth(rect.width);
    if (targetW > 0) {
      if (!hasMeasuredRef.current) {
        hasMeasuredRef.current = true;
        widthMv.set(targetW);
      } else {
        widthCtrlRef.current?.stop();
        widthCtrlRef.current = animate(widthMv, targetW, {
          duration: 0.22,
          ease: [0.16, 1, 0.3, 1],
        });
      }
    }
  }, [activeToast?.type, activeToast?.message, activeToast?.repeatCount, widthMv]); // eslint-disable-line react-hooks/exhaustive-deps

  // 同文案重复合并触发时施加轻量原位缩放脉冲，避免重挂载内部子树
  useEffect(() => {
    if (!activeToast || activeToast.repeatCount <= 1) return;
    pulseCtrlRef.current?.stop();
    pulseCtrlRef.current = animate(pulseScaleMv, [1, 1.032, 1], {
      duration: 0.18,
      ease: [0.22, 1, 0.36, 1],
    });
  }, [activeToast?.pulseSeq, activeToast?.repeatCount, pulseScaleMv]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    return () => {
      widthCtrlRef.current?.stop();
      pulseCtrlRef.current?.stop();
    };
  }, []);

  return (
    <>
      {/* 离屏测宽标尺：盒模型与字号须与下方胶囊严格一致 */}
      {activeToast && (
        <div
          ref={sizerRef}
          aria-hidden="true"
          style={{
            position: "fixed",
            top: -9999,
            left: -9999,
            visibility: "hidden",
            pointerEvents: "none",
          }}
          className="inline-flex items-center gap-2.5 h-9 px-4 border border-transparent whitespace-nowrap"
        >
          <span className="w-[15px] h-[15px] shrink-0" />
          <span className="text-xs font-semibold tracking-wide whitespace-nowrap">
            {activeToast.message}
          </span>
          {activeToast.repeatCount > 1 && (
            <span className="inline-flex items-center justify-center h-[18px] px-1.5 rounded-full border border-transparent text-[10.5px] font-semibold tabular-nums shrink-0 leading-none">
              ×{activeToast.repeatCount}
            </span>
          )}
        </div>
      )}

      {/* 外层静态居中容器，避免 translate(-50%, -50%) 与内层 Framer Motion scale 冲突 */}
      <div
        aria-live="polite"
        style={{
          top: `${centerY}px`,
          transform: "translate(-50%, -50%)",
        }}
        className="fixed left-1/2 z-[9999] pointer-events-none select-none flex items-center justify-center transition-[top] duration-200 ease-out"
      >
        <AnimatePresence>
          {activeToast && (
            <motion.div
              key="single-live-toast-capsule"
              initial={{
                opacity: 0,
                scale: 0.9,
              }}
              animate={{
                opacity: 1,
                scale: 1,
              }}
              exit={{
                opacity: 0,
                scale: 0.88,
                transition: { duration: 0.14, ease: [0.4, 0, 1, 1] },
              }}
              transition={{
                opacity: { duration: 0.15, ease: "easeOut" },
                scale: { duration: 0.16, ease: [0.22, 1, 0.36, 1] },
              }}
              style={{
                width: widthMv,
                transformOrigin: "50% 50%",
              }}
              className="relative isolate pointer-events-auto h-9 rounded-full border border-white/[0.88] dark:border-white/[0.14] shadow-[0_10px_28px_-4px_rgba(15,23,42,0.12),0_2px_8px_-1px_rgba(15,23,42,0.05),0_0_0_0.5px_rgba(15,23,42,0.06),inset_0_1px_0.5px_rgba(255,255,255,0.92)] dark:shadow-[0_12px_32px_-4px_rgba(0,0,0,0.52),0_2px_8px_-1px_rgba(0,0,0,0.34),inset_0_1px_0.5px_rgba(255,255,255,0.12)] text-slate-800 dark:text-slate-100 select-none overflow-hidden cursor-default transform-gpu"
            >
              {/* 独立 z-0 毛玻璃背景层，与形变内容层物理隔离 */}
              <div
                aria-hidden="true"
                style={{
                  background: "var(--quartz-toast-bg)",
                  transform: "translateZ(0)",
                }}
                className="absolute inset-0 rounded-[inherit] pointer-events-none z-0 backdrop-blur-[24px] backdrop-saturate-[180%]"
              />

              <motion.div
                style={{ scale: pulseScaleMv }}
                className="relative z-10 w-full h-full px-4 flex items-center justify-start gap-2.5 whitespace-nowrap transform-gpu"
              >
                <div className="relative w-[15px] h-[15px] shrink-0 flex items-center justify-center">
                  <AnimatePresence initial={false}>
                    <motion.span
                      key={activeToast.type}
                      initial={{ opacity: 0, scale: 0.5 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: 0.5 }}
                      transition={{ duration: 0.15, ease: [0.22, 1, 0.36, 1] }}
                      className="absolute inset-0 inline-flex items-center justify-center transform-gpu"
                    >
                      {renderToastIcon(activeToast.type)}
                    </motion.span>
                  </AnimatePresence>
                </div>

                <div className="relative flex-1 min-w-0 h-[18px] leading-[18px] overflow-hidden flex items-center">
                  <FeatheredSweepText
                    text={activeToast.message}
                    align="left"
                    exitDuration={0.085}
                    enterDuration={0.21}
                    featherPx={26}
                    constrainMaxWidth
                    className="truncate text-xs font-semibold tracking-wide text-[#0F172A]/90 dark:text-slate-100/95"
                  />
                </div>

                <AnimatePresence initial={false}>
                  {activeToast.repeatCount > 1 && (
                    <motion.span
                      key="toast-repeat-badge"
                      initial={{ opacity: 0, scale: 0.8 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: 0.8 }}
                      transition={{ duration: 0.15, ease: [0.22, 1, 0.36, 1] }}
                      className="inline-flex items-center justify-center h-[18px] px-1.5 rounded-full bg-slate-900/[0.07] dark:bg-white/[0.10] border border-slate-900/[0.08] dark:border-white/[0.12] text-[10.5px] font-semibold tabular-nums text-slate-600 dark:text-slate-300 shrink-0 leading-none transform-gpu"
                    >
                      ×{activeToast.repeatCount}
                    </motion.span>
                  )}
                </AnimatePresence>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </>
  );
};
