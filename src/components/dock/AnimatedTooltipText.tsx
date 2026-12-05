import React from "react";
import { motion, AnimatePresence } from "framer-motion";

interface AnimatedRefreshTextProps {
  text: string;
  className?: string;
  align?: "center" | "left";
}

/**
 * 提示文本逐字纵向推拉刷新组件。
 * 使用 `overflow-y: clip` 仅裁切垂直溢出，避免文本长度变化时退场字符被水平截断；
 * 仅采用 2D 位移（12ms/字交错）以规避 3D 合成层降级闪烁。
 */
export const AnimatedRefreshText: React.FC<AnimatedRefreshTextProps> = ({
  text,
  className = "",
  align = "center",
}) => {
  const chars = Array.from(text);
  const alignClass =
    align === "left"
      ? "justify-start left-0"
      : "justify-center left-1/2 -translate-x-1/2";

  return (
    <span
      style={{ overflowY: "clip", overflowX: "visible" }}
      className={`relative inline-flex items-center shrink-0 h-[16px] leading-[16px] ${
        align === "left" ? "justify-start" : "justify-center"
      } ${className}`}
    >
      {/* 不可见逐字占位，与动画层及离屏测宽保持同构的 inline-block 排版 */}
      <span
        aria-hidden="true"
        className="invisible inline-flex items-center whitespace-nowrap pointer-events-none select-none"
      >
        {chars.map((char, idx) => (
          <span key={idx} className="inline-block">
            {char === " " ? "\u00A0" : char}
          </span>
        ))}
      </span>

      <AnimatePresence initial={false}>
        <motion.span
          key={text}
          initial="initial"
          animate="animate"
          exit="exit"
          className={`absolute top-0 bottom-0 inline-flex items-center whitespace-nowrap ${alignClass}`}
        >
          {chars.map((char, idx) => (
            <motion.span
              key={`${idx}-${char}`}
              style={{ willChange: "transform, opacity" }}
              transformTemplate={({ y }) => `translateY(${y ?? "0%"})`}
              variants={{
                initial: { y: "105%", opacity: 0.15 },
                animate: {
                  y: "0%",
                  opacity: 1,
                  transition: {
                    duration: 0.22,
                    delay: 0.03 + idx * 0.012,
                    ease: [0.16, 1, 0.3, 1],
                  },
                },
                exit: {
                  y: "-105%",
                  opacity: 0.15,
                  transition: {
                    duration: 0.16,
                    delay: idx * 0.01,
                    ease: [0.4, 0, 0.2, 1],
                  },
                },
              }}
              className="inline-block"
            >
              {char === " " ? "\u00A0" : char}
            </motion.span>
          ))}
        </motion.span>
      </AnimatePresence>
    </span>
  );
};
