import React from "react";
import { motion } from "framer-motion";
import { COLLAPSE_EASE } from "./toolbarPalette";

export interface TaskbarSnapPreviewProps {
  previewBoxSize: { w: number; h: number };
  isSnapReady: boolean;
  isLightTaskbar: boolean;
  lightAccentColor: string;
  desktopLyricColor: string;
  desktopLyricGlowRgb: string;
}

/** 拖拽歌词窗口靠近任务栏时显示的磁吸槽位虚线与呼吸发光预览层。 */
export const TaskbarSnapPreview: React.FC<TaskbarSnapPreviewProps> = ({
  previewBoxSize,
  isSnapReady,
  isLightTaskbar,
  lightAccentColor,
  desktopLyricColor,
  desktopLyricGlowRgb,
}) => {
  const readyAccentColor = isLightTaskbar ? lightAccentColor : desktopLyricColor;
  const approachingStroke = isLightTaskbar
    ? "rgba(15, 23, 42, 0.42)"
    : "rgba(248, 250, 252, 0.50)";
  const approachingBg = isLightTaskbar
    ? "rgba(15, 23, 42, 0.05)"
    : "rgba(255, 255, 255, 0.06)";
  const readyBg = isLightTaskbar
    ? "rgba(255, 255, 255, 0.44)"
    : "rgba(15, 23, 42, 0.46)";
  const readyGlowShadow = isLightTaskbar
    ? "0 0 12px rgba(15, 23, 42, 0.14), inset 0 0 10px rgba(255, 255, 255, 0.60)"
    : `0 0 16px rgba(${desktopLyricGlowRgb}, 0.34), inset 0 0 12px rgba(${desktopLyricGlowRgb}, 0.14)`;

  const previewRadius = Math.max(
    6,
    Math.min(12, Math.floor(Math.min(previewBoxSize.w, previewBoxSize.h) / 3))
  );

  return (
    <motion.div
      key="lyric-taskbar-snap-preview"
      initial={{ opacity: 0, scale: 0.94 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{
        opacity: 0,
        scale: 0.96,
        transition: { duration: 0.12, ease: "easeOut" },
      }}
      transition={{ duration: 0.16, ease: COLLAPSE_EASE }}
      className="absolute inset-0 p-1 box-border pointer-events-none flex items-center justify-center"
    >
      <div className="relative w-full h-full flex items-center justify-center transform-gpu">
        <motion.div
          initial={false}
          animate={{ opacity: isSnapReady ? 0 : 1 }}
          transition={{ duration: 0.14, ease: "easeOut" }}
          className="absolute inset-0 pointer-events-none"
          style={{
            borderRadius: `${previewRadius}px`,
            background: approachingBg,
          }}
        >
          <svg
            className="dock-slot-svg"
            width={previewBoxSize.w}
            height={previewBoxSize.h}
            viewBox={`0 0 ${previewBoxSize.w} ${previewBoxSize.h}`}
          >
            <rect
              x={0.75}
              y={0.75}
              width={Math.max(2, previewBoxSize.w - 1.5)}
              height={Math.max(2, previewBoxSize.h - 1.5)}
              rx={Math.max(2, previewRadius - 1)}
              ry={Math.max(2, previewRadius - 1)}
              pathLength={120}
              fill="none"
              stroke={approachingStroke}
              strokeWidth={1.5}
              strokeDasharray="4 4"
              strokeLinecap="round"
              className="dock-slot-svg-stroke is-flowing"
            />
          </svg>
        </motion.div>

        <motion.div
          initial={false}
          animate={
            isSnapReady
              ? { opacity: [0.88, 1, 0.88], scale: 1 }
              : { opacity: 0, scale: 0.97 }
          }
          transition={
            isSnapReady
              ? {
                  opacity: { duration: 1.4, repeat: Infinity, ease: "easeInOut" },
                  scale: { type: "spring", stiffness: 420, damping: 28 },
                }
              : { duration: 0.12, ease: "easeOut" }
          }
          className="absolute inset-0 flex items-center justify-center pointer-events-none transform-gpu"
          style={{
            borderRadius: `${previewRadius}px`,
            background: readyBg,
            border: `1.5px solid ${readyAccentColor}`,
            boxShadow: readyGlowShadow,
          }}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke={readyAccentColor}
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M4 14h6v6" />
            <path d="M20 10h-6V4" />
            <path d="m14 10 6-6" />
            <path d="m10 14-6 6" />
          </svg>
        </motion.div>
      </div>
    </motion.div>
  );
};
