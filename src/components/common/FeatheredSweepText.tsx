import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, animate, motion, useMotionValue, useTransform } from "framer-motion";

interface FeatheredSweepTextProps {
  text: string;
  children?: React.ReactNode;
  sweepKey?: string;
  className?: string;
  align?: "left" | "center";
  exitDuration?: number;
  enterDuration?: number;
  featherPx?: number;
  constrainMaxWidth?: boolean;
}

interface FeatheredSweepSpanProps {
  text: string;
  children?: React.ReactNode;
  shouldAnimate: boolean;
  className: string;
  exitDuration: number;
  enterDuration: number;
  featherPx: number;
  constrainMaxWidth: boolean;
}

// 遮罩首尾安全留白：防止双线性插值与 HiDPI 缩放下起止边缘透出或末字衰减
const MASK_EDGE_PAD_PX = 4;

// 常驻 GPU 合成层模板：消除淡出启动、扫入中途及终帧时的 CPU/GPU 层升降级与抗锯齿跳变
const keepGpuTransformTemplate = (_: unknown, generated: string) =>
  generated && generated !== "none" ? `${generated} translateZ(0)` : "translateZ(0)";

const FeatheredSweepSpan: React.FC<FeatheredSweepSpanProps> = ({
  text,
  children,
  shouldAnimate,
  className,
  exitDuration,
  enterDuration,
  featherPx,
  constrainMaxWidth,
}) => {
  // 在子组件挂载瞬间锁定是否播放扫入动效，避免父组件后续无关重渲染中断或重播动画
  const [animateOnMount] = useState(() => shouldAnimate);
  const sweepProgress = useMotionValue(animateOnMount ? 0 : 1);

  // 静态单次生成羽化渐变遮罩，动效期仅平移 mask-position，避免逐帧重建 linear-gradient 纹理引发 WebView2 闪烁
  const staticMaskStyle = useMemo(() => {
    if (!animateOnMount) return null;
    const halfFeather = (featherPx * 0.5).toFixed(2);
    const totalExtra = (featherPx + MASK_EDGE_PAD_PX * 2).toFixed(2);
    const gradient = `linear-gradient(to right, #000 0%, #000 calc(50% - ${halfFeather}px), transparent calc(50% + ${halfFeather}px), transparent 100%)`;
    const size = `calc(200% + ${totalExtra}px) 100%`;
    return {
      maskImage: gradient,
      WebkitMaskImage: gradient,
      maskSize: size,
      WebkitMaskSize: size,
      maskRepeat: "no-repeat" as const,
      WebkitMaskRepeat: "no-repeat" as const,
    };
  }, [animateOnMount, featherPx]);

  const maskPosition = useTransform(
    sweepProgress,
    (p) => `${((1 - p) * 100).toFixed(2)}% 0%`
  );

  // 使用 useLayoutEffect 在首帧绘制前同步启动，避免挂载首帧与动画启动之间产生 1 帧空拍
  useLayoutEffect(() => {
    if (!animateOnMount) {
      sweepProgress.set(1);
      return;
    }
    sweepProgress.set(0);
    const controls = animate(sweepProgress, 1, {
      duration: enterDuration,
      ease: [0.16, 1, 0.3, 1],
    });
    return () => {
      controls.stop();
    };
  }, [animateOnMount, enterDuration, sweepProgress]);

  return (
    <motion.span
      initial={false}
      animate={{ opacity: 1 }}
      exit={{
        opacity: 0,
        transition: {
          duration: exitDuration,
          ease: [0.4, 0, 1, 1],
        },
      }}
      transformTemplate={keepGpuTransformTemplate}
      style={
        staticMaskStyle
          ? {
              ...staticMaskStyle,
              maskPosition,
              WebkitMaskPosition: maskPosition,
            }
          : undefined
      }
      className={`transform-gpu ${
        constrainMaxWidth ? "inline-block max-w-full min-w-0 align-top" : "inline-block whitespace-nowrap"
      } ${className}`}
    >
      {children ?? text}
    </motion.span>
  );
};

/**
 * 羽化光幕文本刷新组件。
 * 文本变化时旧文案原地淡出防重叠，新文案通过柔边线性遮罩自左向右清晰显影；首次挂载不触发扫入动画。
 */
export const FeatheredSweepText: React.FC<FeatheredSweepTextProps> = ({
  text,
  children,
  sweepKey,
  className = "",
  align = "left",
  exitDuration = 0.085,
  enterDuration = 0.2,
  featherPx = 24,
  constrainMaxWidth = false,
}) => {
  const activeKey = sweepKey ?? text;
  const prevKeyRef = useRef<string>(activeKey);
  const animateTargetRef = useRef<string | null>(null);

  if (prevKeyRef.current !== activeKey) {
    animateTargetRef.current = activeKey;
  }

  useEffect(() => {
    prevKeyRef.current = activeKey;
  }, [activeKey]);

  const shouldAnimate = animateTargetRef.current === activeKey;

  return (
    <span
      className={`inline-flex items-center ${
        constrainMaxWidth ? "max-w-full min-w-0" : "whitespace-nowrap"
      } ${align === "center" ? "justify-center" : "justify-start"}`}
    >
      <AnimatePresence mode="wait" initial={false}>
        <FeatheredSweepSpan
          key={activeKey}
          text={text}
          shouldAnimate={shouldAnimate}
          className={className}
          exitDuration={exitDuration}
          enterDuration={enterDuration}
          featherPx={featherPx}
          constrainMaxWidth={constrainMaxWidth}
        >
          {children}
        </FeatheredSweepSpan>
      </AnimatePresence>
    </span>
  );
};
