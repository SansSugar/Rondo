import React, { useState, useRef, useEffect, useCallback } from "react";
import { motion, useMotionValue, animate } from "framer-motion";

export interface ScrollFadeTextProps {
  children?: React.ReactNode;
  /** 优先用于宽度测量及原生 title 兜底的纯文本 */
  text?: string;
  className?: string;
  style?: React.CSSProperties;
  /** 悬停意图确认延迟（ms），默认 350 */
  hoverIntentDelay?: number;
  /** 水平匀速平移速度（px/s），默认 34 */
  scrollSpeed?: number;
  /** 到达最右端后的驻留时长（ms），默认 900 */
  endHoldDuration?: number;
  /** 复位至起点后的驻留时长（ms），默认 600 */
  resetHoldDuration?: number;
  /** 边缘渐隐遮罩宽度（px），默认 20 */
  maskWidth?: number;
  /** 原生 title 提示，未传时默认回退至 text 或纯文本 children */
  title?: string;
}

type ScrollPhase = "idle" | "starting" | "scrolling" | "holding-end" | "resetting";

/** 单行溢出文本水平循环滚动组件，在悬停停留后触发匀速平移并在边缘叠加渐隐遮罩。 */
export const ScrollFadeText: React.FC<ScrollFadeTextProps> = ({
  children,
  text,
  className = "",
  style,
  hoverIntentDelay = 350,
  scrollSpeed = 34,
  endHoldDuration = 900,
  resetHoldDuration = 600,
  maskWidth = 20,
  title,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLSpanElement | null>(null);

  const [isOverflowing, setIsOverflowing] = useState(false);
  const [scrollPhase, setScrollPhase] = useState<ScrollPhase>("idle");

  const scrollPhaseRef = useRef<ScrollPhase>("idle");
  const isHoveredRef = useRef(false);
  const hoverTimerRef = useRef<number | null>(null);
  const overflowDistRef = useRef<number>(0);
  const seqTokenRef = useRef<number>(0);
  const activeCtrlRef = useRef<{ stop: () => void } | null>(null);
  const x = useMotionValue(0);

  const updateScrollPhase = useCallback((phase: ScrollPhase) => {
    scrollPhaseRef.current = phase;
    setScrollPhase(phase);
  }, []);

  const stopMotionSequence = useCallback((resetPosition: boolean) => {
    seqTokenRef.current += 1;
    if (activeCtrlRef.current) {
      activeCtrlRef.current.stop();
      activeCtrlRef.current = null;
    }
    if (resetPosition) {
      animate(x, 0, { duration: 0.2, ease: "easeOut" });
    }
  }, [x]);

  const resolvedText =
    text ??
    (typeof children === "string"
      ? children
      : typeof children === "number"
      ? String(children)
      : undefined);

  // 状态未变更时跳过 setState，避免列表切换引发批量重渲染
  const measureOverflow = useCallback(() => {
    const container = containerRef.current;
    const content = contentRef.current;
    if (!container || !content) return;

    const scrollW = content.scrollWidth;
    const clientW = container.clientWidth;
    const diff = scrollW - clientW;

    if (diff > 1) {
      overflowDistRef.current = diff;
      setIsOverflowing((prev) => (prev ? prev : true));
    } else {
      overflowDistRef.current = 0;
      setIsOverflowing((prev) => (prev ? false : prev));
      if (scrollPhaseRef.current !== "idle") {
        stopMotionSequence(false);
        x.set(0);
        updateScrollPhase("idle");
      }
    }
  }, [stopMotionSequence, updateScrollPhase, x]);

  // 通过 ResizeObserver 在布局后回调，避免挂载帧触发同步强制重排
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(() => {
        measureOverflow();
      });
      observer.observe(container);
      return () => {
        observer.disconnect();
      };
    }

    const rafId = window.requestAnimationFrame(measureOverflow);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [measureOverflow, children, text]);

  const clearAllTimers = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    stopMotionSequence(false);
  }, [stopMotionSequence]);

  const awaitBeat = useCallback((durationSec: number, token: number): Promise<boolean> => {
    return new Promise((resolve) => {
      if (seqTokenRef.current !== token) {
        resolve(false);
        return;
      }
      if (durationSec <= 0) {
        resolve(true);
        return;
      }
      const ctrl = animate(0, 1, {
        duration: durationSec,
        ease: "linear",
        onComplete: () => resolve(seqTokenRef.current === token),
        onStop: () => resolve(false),
      });
      activeCtrlRef.current = ctrl;
    });
  }, []);

  const awaitMotionX = useCallback(
    (
      targetX: number,
      durationSec: number,
      ease: "linear" | [number, number, number, number],
      token: number
    ): Promise<boolean> => {
      return new Promise((resolve) => {
        if (seqTokenRef.current !== token) {
          resolve(false);
          return;
        }
        const ctrl = animate(x, targetX, {
          duration: durationSec,
          ease,
          onComplete: () => resolve(seqTokenRef.current === token),
          onStop: () => resolve(false),
        });
        activeCtrlRef.current = ctrl;
      });
    },
    [x]
  );

  // 使用 Framer Motion 动画序列驱动周期，确保取消时可确定性中止
  const runLoopSequence = useCallback(async () => {
    if (!isHoveredRef.current) return;
    const token = ++seqTokenRef.current;

    while (isHoveredRef.current && seqTokenRef.current === token) {
      updateScrollPhase("starting");
      if (!(await awaitBeat(0.3, token))) return;
      if (!isHoveredRef.current || seqTokenRef.current !== token) {
        updateScrollPhase("idle");
        return;
      }

      updateScrollPhase("scrolling");
      const dist = overflowDistRef.current;
      const durationSec = Math.max(0.4, dist / scrollSpeed);
      if (!(await awaitMotionX(-dist, durationSec, "linear", token))) return;

      updateScrollPhase("holding-end");
      if (!(await awaitBeat(endHoldDuration / 1000, token))) return;

      updateScrollPhase("resetting");
      if (!(await awaitMotionX(0, 0.28, [0.22, 1, 0.36, 1], token))) return;
      if (!(await awaitBeat(resetHoldDuration / 1000, token))) return;
    }

    if (seqTokenRef.current === token) {
      updateScrollPhase("idle");
    }
  }, [
    awaitBeat,
    awaitMotionX,
    scrollSpeed,
    endHoldDuration,
    resetHoldDuration,
    updateScrollPhase,
  ]);

  const handlePointerEnter = () => {
    if (!isOverflowing) return;
    isHoveredRef.current = true;

    // 滚动或回正进行中不重复定时，当前周期归零后若仍悬停会自动续播
    if (scrollPhaseRef.current !== "idle") {
      return;
    }

    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
    }

    hoverTimerRef.current = window.setTimeout(() => {
      if (isHoveredRef.current && scrollPhaseRef.current === "idle") {
        void runLoopSequence();
      }
    }, hoverIntentDelay);
  };

  const handlePointerLeave = () => {
    isHoveredRef.current = false;

    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }

    // 仅在尚未发生实际位移的准备期立即取消；已开始滚动后放行至本轮自然归零停止
    if (scrollPhaseRef.current === "idle" || scrollPhaseRef.current === "starting") {
      stopMotionSequence(true);
      updateScrollPhase("idle");
    }
  };

  useEffect(() => {
    return () => {
      clearAllTimers();
    };
  }, [clearAllTimers]);

  const getMaskStyle = (): React.CSSProperties => {
    if (!isOverflowing) return {};

    const mw = `${maskWidth}px`;

    if (scrollPhase === "idle" || scrollPhase === "starting" || scrollPhase === "resetting") {
      return {
        maskImage: `linear-gradient(to right, black calc(100% - ${mw}), transparent 100%)`,
        WebkitMaskImage: `linear-gradient(to right, black calc(100% - ${mw}), transparent 100%)`,
      };
    }

    if (scrollPhase === "scrolling") {
      return {
        maskImage: `linear-gradient(to right, transparent, black ${mw}, black calc(100% - ${mw}), transparent 100%)`,
        WebkitMaskImage: `linear-gradient(to right, transparent, black ${mw}, black calc(100% - ${mw}), transparent 100%)`,
      };
    }

    // 末尾驻留时右侧取消渐隐，确保尾部文字完整可读
    if (scrollPhase === "holding-end") {
      return {
        maskImage: `linear-gradient(to right, transparent, black ${mw}, black 100%)`,
        WebkitMaskImage: `linear-gradient(to right, transparent, black ${mw}, black 100%)`,
      };
    }

    return {};
  };

  return (
    <div
      ref={containerRef}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      title={title ?? resolvedText}
      className={`overflow-hidden select-none ${className}`}
      style={{
        position: "relative",
        whiteSpace: "nowrap",
        cursor: "inherit", // 保持宿主光标形态，不覆写为手型或文本光标
        ...getMaskStyle(),
        ...style,
      }}
    >
      <motion.span
        ref={contentRef}
        className="inline-block transform-gpu"
        style={{
          x,
          whiteSpace: "nowrap",
          cursor: "inherit",
        }}
      >
        {children ?? text}
      </motion.span>
    </div>
  );
};
