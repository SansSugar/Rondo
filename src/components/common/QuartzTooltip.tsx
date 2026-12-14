import React, { useState, useRef, useEffect, useLayoutEffect, useCallback } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";

interface QuartzTooltipProps {
  content: React.ReactNode;
  children: React.ReactNode;
  placement?: "top" | "bottom" | "right";
  delayMs?: number;
  className?: string;
}

interface Coords {
  left: number;
  top: number;
  placement: "top" | "bottom" | "right";
}

const VIEWPORT_EDGE_PAD = 8;

/** 悬浮文字提示气泡，通过 Portal 挂载至 document.body 并支持顶部翻转与左右视口安全边距钳制。 */
export const QuartzTooltip: React.FC<QuartzTooltipProps> = ({
  content,
  children,
  placement = "top",
  delayMs = 160,
  className = "",
}) => {
  const [isVisible, setIsVisible] = useState(false);
  const [coords, setCoords] = useState<Coords | null>(null);
  const triggerRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);

  const computeCoords = useCallback(
    (tipWidth = 0): Coords | null => {
      if (!triggerRef.current) return null;
      const rect = triggerRef.current.getBoundingClientRect();
      const vw = window.innerWidth;

      if (placement === "right") {
        let left = Math.round(rect.right + 10);
        if (tipWidth > 0 && left + tipWidth > vw - VIEWPORT_EDGE_PAD) {
          left = Math.max(VIEWPORT_EDGE_PAD, vw - tipWidth - VIEWPORT_EDGE_PAD);
        }
        return {
          left,
          top: Math.round(rect.top + rect.height / 2),
          placement: "right",
        };
      }

      const prefersTop = placement === "top";
      let actualPlacement: "top" | "bottom" = prefersTop ? "top" : "bottom";
      let targetY = prefersTop ? rect.top - 6 : rect.bottom + 6;

      // 若上方可用空间不足 36px，自动翻转至下方，避免贴屏或超出视口
      if (prefersTop && rect.top < 36) {
        actualPlacement = "bottom";
        targetY = rect.bottom + 6;
      }

      const centerX = rect.left + rect.width / 2;
      let clampedCenterX = Math.round(centerX);
      if (tipWidth > 0) {
        const halfW = tipWidth / 2;
        const minCenter = VIEWPORT_EDGE_PAD + halfW;
        const maxCenter = Math.max(minCenter, vw - VIEWPORT_EDGE_PAD - halfW);
        clampedCenterX = Math.round(Math.max(minCenter, Math.min(maxCenter, centerX)));
      }

      return {
        left: clampedCenterX,
        top: Math.round(targetY),
        placement: actualPlacement,
      };
    },
    [placement]
  );

  // 提示挂载后按真实气泡宽度二次钳制左右边界，防止靠右缘徽章提示溢出主窗口
  useLayoutEffect(() => {
    if (!isVisible || !tipRef.current) return;
    const tipW = tipRef.current.offsetWidth;
    if (tipW <= 0) return;
    const next = computeCoords(tipW);
    if (!next) return;
    setCoords((prev) =>
      prev && prev.left === next.left && prev.top === next.top && prev.placement === next.placement
        ? prev
        : next
    );
  }, [isVisible, content, computeCoords]);

  const handleMouseEnter = () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      const next = computeCoords(0);
      if (next) {
        setCoords(next);
        setIsVisible(true);
      }
    }, delayMs);
  };

  const handleMouseLeave = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setIsVisible(false);
  };

  // 滚动或缩放时立即收起，防止锚点坐标失步
  useEffect(() => {
    const handleClose = () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      setIsVisible(false);
    };

    window.addEventListener("scroll", handleClose, { passive: true, capture: true });
    window.addEventListener("resize", handleClose);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      window.removeEventListener("scroll", handleClose, { capture: true });
      window.removeEventListener("resize", handleClose);
    };
  }, []);

  return (
    <>
      <div
        ref={triggerRef}
        className={`relative inline-flex items-center justify-center ${className}`}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onFocus={handleMouseEnter}
        onBlur={handleMouseLeave}
      >
        {children}
      </div>

      {typeof document !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {isVisible && coords && content && (
              <div
                style={{
                  position: "fixed",
                  left: coords.left,
                  top: coords.top,
                  transform:
                    coords.placement === "right"
                      ? "translate3d(0, -50%, 0)"
                      : coords.placement === "top"
                        ? "translate3d(-50%, -100%, 0)"
                        : "translate3d(-50%, 0, 0)",
                  zIndex: 99999,
                  pointerEvents: "none",
                }}
              >
                <motion.div
                  initial={
                    coords.placement === "right"
                      ? { opacity: 0, x: -4 }
                      : { opacity: 0, y: coords.placement === "top" ? 4 : -4 }
                  }
                  animate={{ opacity: 1, x: 0, y: 0 }}
                  exit={
                    coords.placement === "right"
                      ? { opacity: 0, x: -2 }
                      : { opacity: 0, y: coords.placement === "top" ? 2 : -2 }
                  }
                  transition={{ duration: 0.15, ease: [0.22, 1, 0.36, 1] }}
                >
                  <div
                    ref={tipRef}
                    className="quartz-popover-bubble quartz-tooltip-pill"
                    style={{
                      position: "relative",
                      left: "auto",
                      bottom: "auto",
                      transform: "none",
                      overflow: "hidden",
                    }}
                  >
                    {content}
                  </div>
                </motion.div>
              </div>
            )}
          </AnimatePresence>,
          document.body
        )}
    </>
  );
};
