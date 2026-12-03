import React, { useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";

interface QuartzTooltipProps {
  content: React.ReactNode;
  children: React.ReactNode;
  placement?: "top" | "bottom";
  delayMs?: number;
  className?: string;
}

interface Coords {
  left: number;
  top: number;
  placement: "top" | "bottom";
}

/** 悬浮文字提示气泡，通过 Portal 挂载至 document.body 并支持顶部空间不足时自动下翻。 */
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
  const timerRef = useRef<number | null>(null);

  const updatePosition = () => {
    if (!triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;

    const prefersTop = placement === "top";
    let actualPlacement: "top" | "bottom" = prefersTop ? "top" : "bottom";
    let targetY = prefersTop ? rect.top - 6 : rect.bottom + 6;

    // 若上方可用空间不足 36px，自动翻转至下方，避免贴屏或超出视口
    if (prefersTop && rect.top < 36) {
      actualPlacement = "bottom";
      targetY = rect.bottom + 6;
    }

    setCoords({
      left: Math.round(centerX),
      top: Math.round(targetY),
      placement: actualPlacement,
    });
  };

  const handleMouseEnter = () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      updatePosition();
      setIsVisible(true);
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
                  left: 0,
                  top: 0,
                  transform: `translate3d(${coords.left}px, ${coords.top}px, 0)`,
                  zIndex: 99999,
                  pointerEvents: "none",
                }}
              >
                <motion.div
                  initial={{
                    opacity: 0,
                    scale: 0.94,
                    x: "-50%",
                    y: coords.placement === "top" ? "-85%" : "15%",
                  }}
                  animate={{
                    opacity: 1,
                    scale: 1,
                    x: "-50%",
                    y: coords.placement === "top" ? "-100%" : "0%",
                  }}
                  exit={{
                    opacity: 0,
                    scale: 0.94,
                    x: "-50%",
                    y: coords.placement === "top" ? "-90%" : "10%",
                  }}
                  transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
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
                </motion.div>
              </div>
            )}
          </AnimatePresence>,
          document.body
        )}
    </>
  );
};
