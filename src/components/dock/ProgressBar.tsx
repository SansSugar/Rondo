import React, { useEffect, useRef } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { usePlayerStore } from "../../stores/usePlayerStore";
import { useLibraryStore } from "../../stores/useLibraryStore";
import { useResolvedTheme } from "../../utils/theme";
import {
  formatProgressTime,
  ProgressPreviewBubble,
} from "./progress/ProgressPreviewBubble";
import {
  useProgressMotionAndWaveform,
  WAVEFORM_COLOR_UNPLAYED_DARK,
  WAVEFORM_COLOR_UNPLAYED_LIGHT,
} from "./progress/useProgressMotionAndWaveform";

/** 生成进度条指示针及区间循环锚点的同心白瓷外环与投影阴影，保证内芯与外环绝对同心。 */
function getProgressIndicatorShadow({
  isDark,
  isExpanded,
  isDragging = false,
  ringWidth,
  hasGlow = false,
}: {
  isDark: boolean;
  isExpanded: boolean;
  isDragging?: boolean;
  ringWidth: number;
  hasGlow?: boolean;
}): string {
  const outlineWidth = ringWidth + 0.75;
  const outlineColor = isDark ? "rgba(15, 23, 42, 0.32)" : "rgba(15, 23, 42, 0.13)";
  const dropShadow = isDark
    ? `0 1.5px 5px ${ringWidth}px rgba(0, 0, 0, 0.45)`
    : `0 1.5px 4px ${ringWidth}px rgba(15, 23, 42, 0.20)`;
  const glowShadow = hasGlow
    ? isExpanded
      ? `0 0 ${isDragging ? 13 : 10}px ${ringWidth}px var(--ambient-glow, rgba(217, 119, 6, ${isDark ? 0.55 : 0.45}))`
      : `0 0 7px ${ringWidth}px var(--ambient-glow, rgba(217, 119, 6, ${isDark ? 0.34 : 0.26}))`
    : `0 0 0px ${ringWidth}px transparent`;

  return [
    `0 0 0 ${ringWidth}px #FFFFFF`,
    `0 0 0 ${outlineWidth}px ${outlineColor}`,
    dropShadow,
    glowShadow,
  ].join(", ");
}

const GROOVE_EXPAND_TRANSITION = {
  duration: 0.24,
  ease: [0.19, 1, 0.22, 1] as const,
};
const GROOVE_COLLAPSE_TRANSITION = {
  duration: 0.19,
  ease: [0.4, 0, 0.15, 1] as const,
};

interface WaveformBarsProps {
  waveformHeights: number[];
  barRefs: React.MutableRefObject<Array<HTMLSpanElement | null>>;
  defaultColor: string;
}

const WaveformBars = React.memo<WaveformBarsProps>(({ waveformHeights, barRefs, defaultColor }) => (
  <>
    {waveformHeights.map((hRatio, idx) => (
      <span
        key={idx}
        ref={(el) => {
          barRefs.current[idx] = el;
        }}
        className="w-[2px] rounded-full transition-colors duration-300 ease-out"
        style={{
          height: `${Math.round(hRatio * 11)}px`,
          backgroundColor: defaultColor,
        }}
      />
    ))}
  </>
));

/**
 * 底部控制岛播放进度条组件。
 * 支持悬停展开 64 柱音频波形包络、歌词/时间戳预览浮标、区间循环高亮及 PointerCapture 拖拽寻道。
 */
const ProgressBarInner: React.FC = () => {
  const durationMs = usePlayerStore((s) => s.durationMs);
  const seek = usePlayerStore((s) => s.seek);
  const abState = usePlayerStore((s) => s.abState);
  const currentLyrics = useLibraryStore((s) => s.currentLyrics);
  const currentTrack = useLibraryStore((s) => s.currentTrack);
  const resolvedTheme = useResolvedTheme();
  const isDark = resolvedTheme === "dark";

  const grooveRef = useRef<HTMLDivElement>(null);
  const leftTimeRef = useRef<HTMLSpanElement>(null);
  const barRefs = useRef<Array<HTMLSpanElement | null>>([]);

  let aPercent: number | null = null;
  let bPercent: number | null = null;

  if (typeof abState === "object" && abState !== null && durationMs > 0) {
    if ("MarkedA" in abState) {
      aPercent = Math.max(0, Math.min(100, (abState.MarkedA.point_a_ms / durationMs) * 100));
    } else if ("ActiveLoop" in abState) {
      aPercent = Math.max(0, Math.min(100, (abState.ActiveLoop.point_a_ms / durationMs) * 100));
      bPercent = Math.max(0, Math.min(100, (abState.ActiveLoop.point_b_ms / durationMs) * 100));
    }
  }

  const abStage: "idle" | "marked-a" | "active" =
    aPercent === null ? "idle" : bPercent !== null ? "active" : "marked-a";
  const prevAbStageRef = useRef(abStage);
  const prevAbStage = prevAbStageRef.current;
  useEffect(() => {
    prevAbStageRef.current = abStage;
  }, [abStage]);

  const {
    grooveMetrics,
    isDragging,
    isExpanded,
    hoverRatio,
    activePositionMs,
    waveformHeights,
    abLeftPercent,
    abWidthPercent,
    playedBarTransform,
    glowTransform,
    thumbTransform,
    handlePointerEnter,
    handlePointerLeave,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
  } = useProgressMotionAndWaveform({
    grooveRef,
    leftTimeRef,
    barRefs,
    durationMs,
    trackId: currentTrack?.id,
    isDark,
    aPercent,
    bPercent,
    seek,
  });

  const defaultWaveformColor = isDark
    ? WAVEFORM_COLOR_UNPLAYED_DARK
    : WAVEFORM_COLOR_UNPLAYED_LIGHT;

  return (
    <div className="relative w-full flex items-center gap-[6px] select-none px-0">
      <span
        ref={leftTimeRef}
        className="text-[10.5px] font-sans font-medium tracking-[0.01em] tabular-nums text-slate-500/90 dark:text-slate-400/90 w-9 shrink-0 text-center"
      >
        {formatProgressTime(activePositionMs)}
      </span>

      <div
        ref={grooveRef}
        data-dock-progress="true"
        onPointerDown={handlePointerDown}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        className="relative flex-1 h-5 flex items-center touch-none"
      >
        <ProgressPreviewBubble
          isExpanded={isExpanded}
          hoverRatio={hoverRatio}
          durationMs={durationMs}
          currentTrack={currentTrack}
          currentLyrics={currentLyrics}
          grooveMetrics={grooveMetrics}
        />

        {/* 轨道高度、波形包络与指示针同频起止 */}
        <motion.div
          animate={{ height: isExpanded ? 14 : 3 }}
          transition={isExpanded ? GROOVE_EXPAND_TRANSITION : GROOVE_COLLAPSE_TRANSITION}
          className="relative w-full rounded-full overflow-hidden flex items-center justify-between"
          style={{
            background: isDark ? "rgba(255, 255, 255, 0.13)" : "rgba(15, 23, 42, 0.085)",
            boxShadow: isExpanded
              ? "none"
              : isDark
              ? "inset 0 0.75px 1.5px rgba(0, 0, 0, 0.40), 0 0.5px 0 rgba(255, 255, 255, 0.06)"
              : "inset 0 0.75px 1.5px rgba(15, 23, 42, 0.12), 0 0.5px 0 rgba(255, 255, 255, 0.84)",
          }}
        >
          <AnimatePresence initial={false}>
            {aPercent !== null && (
              <motion.div
                key="ab-groove-band"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
                className="absolute top-0 bottom-0 rounded-full z-0 pointer-events-none"
                style={{
                  left: abLeftPercent,
                  width: abWidthPercent,
                  backgroundColor:
                    "color-mix(in srgb, var(--ambient-accent, #D97706) 26%, transparent)",
                }}
              />
            )}
          </AnimatePresence>

          <motion.div
            initial={false}
            animate={{ opacity: isExpanded ? 0 : 1 }}
            transition={
              isExpanded
                ? { duration: 0.1, ease: [0.4, 0, 0.2, 1] }
                : { duration: 0.14, delay: 0.05, ease: [0.4, 0, 0.15, 1] }
            }
            className="absolute left-0 right-0 top-1/2 -translate-y-1/2 h-[3px] rounded-full overflow-hidden pointer-events-none"
          >
            <AnimatePresence initial={false}>
              {aPercent !== null && (
                <motion.div
                  key="ab-thin-range"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
                  className="absolute top-0 bottom-0 z-0 rounded-full pointer-events-none"
                  style={{
                    left: abLeftPercent,
                    width: abWidthPercent,
                    backgroundColor: "var(--ambient-accent, #D97706)",
                  }}
                />
              )}
            </AnimatePresence>
            <motion.div
              initial={false}
              animate={{ opacity: aPercent === null ? 1 : 0 }}
              transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
              className="absolute inset-0 z-10 pointer-events-none"
            >
              <motion.div
                className="absolute inset-0 rounded-full"
                style={{
                  background:
                    "linear-gradient(90deg, color-mix(in srgb, var(--ambient-accent, #D97706) 62%, transparent) 0%, var(--ambient-accent, #D97706) 86%, color-mix(in srgb, var(--ambient-accent, #D97706) 84%, #FFFFFF) 100%)",
                  transform: playedBarTransform,
                  willChange: "transform",
                  transition: "background 280ms cubic-bezier(0.22, 1, 0.36, 1)",
                }}
              />
              <motion.div
                className="absolute top-0 bottom-0 left-0 w-3.5 pointer-events-none"
                style={{
                  transform: glowTransform,
                  willChange: "transform",
                  background:
                    "linear-gradient(90deg, color-mix(in srgb, var(--ambient-accent, #D97706) 45%, transparent), transparent)",
                }}
              />
            </motion.div>
          </motion.div>

          <motion.div
            initial={false}
            animate={{
              opacity: isExpanded ? 1 : 0,
              scaleY: isExpanded ? 1 : 0.28,
            }}
            transition={
              isExpanded
                ? {
                    opacity: { duration: 0.16, ease: [0.19, 1, 0.22, 1] },
                    scaleY: GROOVE_EXPAND_TRANSITION,
                  }
                : {
                    opacity: { duration: 0.12, ease: [0.4, 0, 1, 1] },
                    scaleY: GROOVE_COLLAPSE_TRANSITION,
                  }
            }
            className="absolute inset-0 px-1 flex items-center justify-between pointer-events-none z-10 transform-gpu"
          >
            <WaveformBars
              waveformHeights={waveformHeights}
              barRefs={barRefs}
              defaultColor={defaultWaveformColor}
            />
          </motion.div>
        </motion.div>

        <motion.div
          className="pointer-events-none absolute left-0 z-20 flex items-center justify-center"
          style={{
            top: "50%",
            transform: thumbTransform,
            willChange: "transform",
          }}
        >
          <motion.span
            initial={false}
            animate={
              isExpanded
                ? { width: 2.5, height: 14, borderRadius: 999 }
                : { width: 2.5, height: 7.5, borderRadius: 999 }
            }
            transition={isExpanded ? GROOVE_EXPAND_TRANSITION : GROOVE_COLLAPSE_TRANSITION}
            style={{
              display: "block",
              backgroundColor: "var(--ambient-accent, #D97706)",
              boxShadow: getProgressIndicatorShadow({
                isDark,
                isExpanded,
                isDragging,
                ringWidth: 2,
                hasGlow: true,
              }),
              transition: isExpanded
                ? "background-color 280ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 240ms cubic-bezier(0.19, 1, 0.22, 1)"
                : "background-color 280ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 190ms cubic-bezier(0.4, 0, 0.15, 1)",
            }}
          />
        </motion.div>

        <AnimatePresence initial={false}>
          {[
            {
              id: "ab-point-a",
              percent: aPercent,
              skipEnterAnim: prevAbStage !== "idle",
            },
            {
              id: "ab-point-b",
              percent: bPercent,
              skipEnterAnim: prevAbStage === "marked-a",
            },
          ].map(
            (marker) =>
              marker.percent !== null && (
                <motion.div
                  key={marker.id}
                  initial={marker.skipEnterAnim ? false : "initial"}
                  animate="animate"
                  exit="exit"
                  variants={{
                    initial: { opacity: 0.7 },
                    animate: {
                      opacity: 1,
                      transition: { duration: 0.2, ease: [0.22, 1, 0.36, 1] },
                    },
                    exit: {
                      opacity: 0,
                      transition: { duration: 0.24, ease: [0.4, 0, 0.2, 1] },
                    },
                  }}
                  className="pointer-events-none absolute z-20 flex items-center justify-center"
                  style={{
                    left: `${marker.percent}%`,
                    top: "50%",
                    transform: "translate(-50%, -50%)",
                    transition: "left 240ms cubic-bezier(0.22, 1, 0.36, 1)",
                  }}
                >
                  <motion.span
                    variants={{
                      initial: { scale: 0.85 },
                      animate: {
                        scale: 1,
                        transition: { duration: 0.22, ease: [0.22, 1, 0.36, 1] },
                      },
                      exit: {
                        scale: 0.2,
                        transition: { duration: 0.24, ease: [0.4, 0, 0.2, 1] },
                      },
                    }}
                    className="block"
                  >
                    <motion.span
                      initial={false}
                      animate={
                        isExpanded
                          ? { width: 2, height: 12, borderRadius: 999 }
                          : { width: 2, height: 6.5, borderRadius: 999 }
                      }
                      transition={
                        isExpanded ? GROOVE_EXPAND_TRANSITION : GROOVE_COLLAPSE_TRANSITION
                      }
                      style={{
                        display: "block",
                        backgroundColor: "var(--ambient-accent, #D97706)",
                        boxShadow: getProgressIndicatorShadow({
                          isDark,
                          isExpanded,
                          ringWidth: 1.75,
                        }),
                        transition: isExpanded
                          ? "background-color 280ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 240ms cubic-bezier(0.19, 1, 0.22, 1)"
                          : "background-color 280ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 190ms cubic-bezier(0.4, 0, 0.15, 1)",
                      }}
                    />
                  </motion.span>
                </motion.div>
              )
          )}
        </AnimatePresence>
      </div>

      <span className="text-[10.5px] font-sans font-medium tracking-[0.01em] tabular-nums text-slate-500/90 dark:text-slate-400/90 w-9 shrink-0 text-center">
        {formatProgressTime(durationMs || 0)}
      </span>
    </div>
  );
};

export const ProgressBar = React.memo(ProgressBarInner);
