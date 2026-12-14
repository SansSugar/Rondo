import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, animate, motion, useMotionValue } from "framer-motion";
import { LyricLine, Track } from "../../../types/library";
import { analyzeLyricStructure, findLyricIndexAt } from "../../../utils/lyricUtils";

export function formatProgressTime(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
}

export interface ProgressPreviewBubbleProps {
  isExpanded: boolean;
  hoverRatio: number | null;
  durationMs: number;
  currentTrack: Track | null;
  currentLyrics: LyricLine[];
  grooveMetrics: { width: number; left: number; winWidth: number };
}

/**
 * 进度条上方时间戳 + 歌词预览胶囊：
 * - 仅在进度槽展开态下计算预览内容，避免未满 220ms 悬停意图前高频重渲染
 * - 使用 findLyricIndexAt 二分查找并借助 LyricStructure 过滤演职员表与纯音乐标记行
 * - 同构离屏测宽 + 窗口左右 12px 边缘钳位
 */
export const ProgressPreviewBubble: React.FC<ProgressPreviewBubbleProps> = ({
  isExpanded,
  hoverRatio,
  durationMs,
  currentTrack,
  currentLyrics,
  grooveMetrics,
}) => {
  const lyricStructure = useMemo(
    () => analyzeLyricStructure(currentLyrics, currentTrack, durationMs),
    [currentLyrics, currentTrack, durationMs]
  );

  const previewState = useMemo(() => {
    if (!isExpanded || hoverRatio === null || durationMs <= 0) return null;
    const previewMs = Math.round(hoverRatio * durationMs);

    let previewLyric: string | null = null;
    if (currentLyrics && currentLyrics.length > 0) {
      const rawIdx = findLyricIndexAt(currentLyrics, previewMs);
      if (rawIdx >= 0) {
        const role = lyricStructure.roles[rawIdx];
        const singingIdx =
          role === "singing" ? rawIdx : lyricStructure.prevSingingIdxByLine[rawIdx];
        if (singingIdx >= 0) {
          const text = currentLyrics[singingIdx].text.trim();
          previewLyric = text.length > 0 ? text : null;
        }
      }
    }

    return { previewMs, previewLyric };
  }, [isExpanded, hoverRatio, durationMs, currentLyrics, lyricStructure]);

  const measureRef = useRef<HTMLDivElement>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>(56);
  const bubbleWidthMv = useMotionValue<number>(56);
  const bubbleWidthCtrlRef = useRef<ReturnType<typeof animate> | null>(null);
  const prevBubbleVisibleRef = useRef<boolean>(false);

  const isBubbleVisible = isExpanded && previewState !== null;

  useLayoutEffect(() => {
    let targetW = measuredWidth;
    if (previewState && measureRef.current) {
      const w = measureRef.current.getBoundingClientRect().width;
      if (w > 0) {
        targetW = Math.min(280, Math.ceil(w) + 1);
        if (targetW !== measuredWidth) {
          setMeasuredWidth(targetW);
        }
      }
    }

    const wasVisible = prevBubbleVisibleRef.current;
    prevBubbleVisibleRef.current = isBubbleVisible;

    if (!isBubbleVisible || !wasVisible) {
      bubbleWidthCtrlRef.current?.stop();
      bubbleWidthCtrlRef.current = null;
      bubbleWidthMv.set(targetW);
      return;
    }

    if (Math.abs(bubbleWidthMv.get() - targetW) > 0.5) {
      bubbleWidthCtrlRef.current?.stop();
      bubbleWidthCtrlRef.current = animate(bubbleWidthMv, targetW, {
        duration: 0.18,
        ease: [0.19, 1, 0.22, 1],
      });
    }
  }, [
    isBubbleVisible,
    previewState?.previewMs,
    previewState?.previewLyric,
    measuredWidth,
    bubbleWidthMv,
  ]);

  useEffect(() => {
    return () => {
      bubbleWidthCtrlRef.current?.stop();
      bubbleWidthCtrlRef.current = null;
    };
  }, []);

  const gw = grooveMetrics.width > 0 ? grooveMetrics.width : 440;
  const r = hoverRatio ?? 0;
  const rawX = r * gw;
  const halfW = measuredWidth / 2;
  const grooveLeftInWindow = grooveMetrics.left;
  const cursorScreenX = grooveLeftInWindow + rawX;
  const winWidth = grooveMetrics.winWidth;
  const safeScreenX = Math.min(Math.max(cursorScreenX, halfW + 12), winWidth - halfW - 12);
  const clampedCenterX = safeScreenX - grooveLeftInWindow;

  return (
    <>
      {/* 隐藏测宽层：须与预览胶囊保持一致的 32px 高度、1px border、内边距与字号 */}
      <div
        ref={measureRef}
        aria-hidden="true"
        className="fixed pointer-events-none invisible flex items-center h-[32px] px-3 border border-transparent box-border text-[11px] tracking-[0.01em] whitespace-nowrap max-w-[280px]"
        style={{ left: -9999, top: -9999 }}
      >
        <span className="font-sans font-semibold tabular-nums shrink-0">
          {previewState ? formatProgressTime(previewState.previewMs) : "00:00"}
        </span>
        {previewState?.previewLyric && (
          <span className="font-medium ml-1.5 min-w-0 truncate">
            {previewState.previewLyric}
          </span>
        )}
      </div>

      <AnimatePresence>
        {isBubbleVisible && previewState && (
          <div
            style={{
              position: "absolute",
              left: `${clampedCenterX}px`,
              bottom: "calc(100% + 19px)",
              transform: "translateX(-50%)",
              zIndex: 80,
              pointerEvents: "none",
            }}
          >
            <motion.div
              initial={{ opacity: 0, y: 7, scale: 0.9 }}
              animate={{
                opacity: 1,
                y: 0,
                scale: 1,
              }}
              exit={{
                opacity: 0,
                y: 4,
                scale: 0.92,
                transition: { duration: 0.15, ease: [0.4, 0, 0.15, 1] },
              }}
              transition={{
                duration: 0.24,
                ease: [0.19, 1, 0.22, 1],
                opacity: { duration: 0.16, ease: "easeOut" },
              }}
              style={{
                position: "relative",
                left: "auto",
                bottom: "auto",
                transform: "none",
                width: bubbleWidthMv,
                pointerEvents: "none",
                background: "transparent",
                backdropFilter: "none",
                WebkitBackdropFilter: "none",
              }}
              className="quartz-popover-bubble isolate h-[32px] px-3 rounded-full text-[11px] tracking-[0.01em] flex items-center justify-center whitespace-nowrap overflow-hidden max-w-[280px]"
            >
              {/* 独立 z-0 毛玻璃背景层：与动态测宽及文案切换物理隔离，保持与底栏其它浮层一致的石英材质 */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 rounded-[inherit] z-0 overflow-hidden"
                style={{
                  background: "var(--quartz-popover-bg)",
                  backdropFilter: "blur(24px) saturate(180%)",
                  WebkitBackdropFilter: "blur(24px) saturate(180%)",
                  transform: "translateZ(0)",
                }}
              />
              <div className="relative z-10 flex items-center justify-center min-w-0 w-full">
                <span
                  style={{ color: "var(--ambient-accent, #D97706)" }}
                  className="font-sans font-semibold tabular-nums shrink-0"
                >
                  {formatProgressTime(previewState.previewMs)}
                </span>
                <AnimatePresence mode="wait" initial={false}>
                  {previewState.previewLyric && (
                    <motion.span
                      key={previewState.previewLyric}
                      initial={{ opacity: 0, y: 3 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -3 }}
                      transition={{ duration: 0.12 }}
                      className="text-[rgba(15,23,42,0.84)] dark:text-[rgba(241,245,249,0.90)] font-medium ml-1.5 min-w-0 truncate"
                    >
                      {previewState.previewLyric}
                    </motion.span>
                  )}
                </AnimatePresence>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </>
  );
};
