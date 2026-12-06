import React, { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { AnimatePresence, animate, motion, useMotionValue } from "framer-motion";
import type { PlayMode } from "../../../stores/useLibraryStore";
import { AnimatedRefreshText } from "../AnimatedTooltipText";
import { measureQuartzTooltipWidth } from "../../../utils/pillMeasure";
import { renderModeIcon } from "./IslandIcons";

// 文本悬浮提示气泡：通过离屏同构测宽与 MotionValue 驱动宽度过渡，避免容器重排
export const MeasuredTooltipBubble: React.FC<{ text: string; instant?: boolean }> = ({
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
        bottom: "calc(100% + 45px)",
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

export const MeasuredModeToastBubble: React.FC<{
  mode: PlayMode;
  text: string;
}> = ({ mode, text }) => {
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
