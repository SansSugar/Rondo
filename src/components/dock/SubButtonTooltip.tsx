import React, { useLayoutEffect, useEffect, useMemo, useRef } from "react";
import { motion, AnimatePresence, useMotionValue, animate } from "framer-motion";
import { AnimatedRefreshText } from "./AnimatedTooltipText";

interface SubButtonTooltipProps {
  text: string | null;
  anchorEl: HTMLElement | null;
  /** 仅在相邻子按钮间连续切换时传入 true，使宽度与水平坐标执行平滑滑移。 */
  isSwitching: boolean;
}

/**
 * 二级胶囊（音量调节 / 更多功能）共用的 26px 上方悬浮小气泡。
 * 通过同构隐藏节点测宽与 MotionValue 单源驱动位置与宽度，避免布局重排。
 */
export const SubButtonTooltip: React.FC<SubButtonTooltipProps> = ({
  text,
  anchorEl,
  isSwitching,
}) => {
  const measureRef = useRef<HTMLDivElement>(null);
  const widthMv = useMotionValue<number | string>("auto");
  const leftMv = useMotionValue<number | string>("50%");
  const widthCtrlRef = useRef<ReturnType<typeof animate> | null>(null);
  const leftCtrlRef = useRef<ReturnType<typeof animate> | null>(null);
  const wasVisibleRef = useRef(false);

  const chars = useMemo(() => (text ? Array.from(text) : []), [text]);

  useLayoutEffect(() => {
    if (!text || !anchorEl) {
      wasVisibleRef.current = false;
      return;
    }

    const animateWidth = wasVisibleRef.current || isSwitching;
    const animateLeft = wasVisibleRef.current && isSwitching;

    if (measureRef.current) {
      const w = measureRef.current.getBoundingClientRect().width;
      if (w > 0) {
        // 向上取偶，避免外层 translateX(-50%) 落到 0.5px 造成文本亚像素抖动
        const targetW = Math.ceil(w / 2) * 2;
        widthCtrlRef.current?.stop();
        if (!animateWidth) {
          widthMv.set(targetW);
        } else {
          widthCtrlRef.current = animate(widthMv, targetW, {
            duration: 0.24,
            ease: [0.16, 1, 0.3, 1],
          });
        }
      }
    }

    const targetLeft = Math.round(anchorEl.offsetLeft + anchorEl.offsetWidth / 2);
    leftCtrlRef.current?.stop();
    if (!animateLeft) {
      leftMv.set(targetLeft);
    } else {
      leftCtrlRef.current = animate(leftMv, targetLeft, {
        duration: 0.24,
        ease: [0.16, 1, 0.3, 1],
      });
    }

    wasVisibleRef.current = true;
  }, [text, anchorEl, isSwitching, widthMv, leftMv]);

  useEffect(() => {
    return () => {
      widthCtrlRef.current?.stop();
      leftCtrlRef.current?.stop();
    };
  }, []);

  return (
    <>
      <div
        ref={measureRef}
        aria-hidden="true"
        className="pointer-events-none invisible fixed whitespace-nowrap h-[26px] px-2 border border-transparent box-border inline-flex items-center justify-center text-[10.5px] font-medium tracking-[0.01em]"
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

      <AnimatePresence>
        {text && anchorEl && (
          <motion.div
            style={{
              position: "absolute",
              left: leftMv,
              bottom: "calc(100% + 6px)",
              zIndex: 110,
              pointerEvents: "none",
            }}
          >
            <div style={{ transform: "translateX(-50%)" }}>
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
                    width: widthMv,
                  }}
                  className="quartz-popover-bubble quartz-sub-tooltip-pill"
                >
                  <AnimatedRefreshText text={text} />
                </motion.div>
              </motion.div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
};
