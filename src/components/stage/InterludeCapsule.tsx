import React, { useEffect, useRef } from "react";
import type { BackdropTone } from "../../utils/lyricUtils";
import { subscribeStageFrame } from "../../utils/framePacer";
import { useTranslation } from "../../i18n";

export interface InterludeCapsuleProps {
  label: string;
  progress: number;
  remainSec: number;
  isPlaying: boolean;
  accentColor: string;
  tone?: BackdropTone;
  compact?: boolean;
  vertical?: boolean;
  className?: string;
}

const DOT_THRESHOLDS = [0.25, 0.55, 0.85] as const;
const DOT_CYCLE_MS = 680;
const DOT_PHASE_DELAY_MS = 160;

/**
 * 歌词舞台间奏进度胶囊组件。
 * 将 backdrop-filter 背景层与前景动画分层隔离，且 3 枚呼吸圆点由 60Hz 同相位节拍器驱动纯 GPU transform，
 * 避免常驻 WAAPI 动画在高刷屏上以 160Hz 拖累全窗 Commit/DrawFrame。
 */
export const InterludeCapsule: React.FC<InterludeCapsuleProps> = ({
  label,
  progress,
  remainSec,
  isPlaying,
  accentColor,
  tone = "light",
  compact = false,
  vertical = false,
  className = "",
}) => {
  const { t } = useTranslation();
  const displayRemainSec = Math.max(1, remainSec).toString().padStart(2, "0");
  const isDark = tone === "dark";
  const hasCjkLabel = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(label);

  const dotRefs = useRef<Array<HTMLSpanElement | null>>([null, null, null]);
  const startTimeRef = useRef<number>(0);

  useEffect(() => {
    if (!isPlaying) {
      for (let i = 0; i < DOT_THRESHOLDS.length; i++) {
        const el = dotRefs.current[i];
        if (el) {
          el.style.transform = "translate3d(0px, 0px, 0px) scale(1)";
        }
      }
      return;
    }

    startTimeRef.current = performance.now();
    const unsub = subscribeStageFrame((now) => {
      const elapsed = now - startTimeRef.current;
      for (let i = 0; i < DOT_THRESHOLDS.length; i++) {
        const el = dotRefs.current[i];
        if (!el) continue;
        const shifted = elapsed - i * DOT_PHASE_DELAY_MS;
        // 0 -> 1 -> 0 平滑余弦波，与原 easeInOut 关键帧 [0, peak, 0] 等效
        const phase = shifted <= 0 ? 0 : ((shifted % DOT_CYCLE_MS) / DOT_CYCLE_MS) * Math.PI * 2;
        const wave = 0.5 - 0.5 * Math.cos(phase);
        const scale = 0.95 + 0.23 * wave;
        if (vertical) {
          const tx = (2.2 * wave).toFixed(2);
          el.style.transform = `translate3d(${tx}px, 0px, 0px) scale(${scale.toFixed(3)})`;
        } else {
          const ty = (-3.2 * wave).toFixed(2);
          el.style.transform = `translate3d(0px, ${ty}px, 0px) scale(${scale.toFixed(3)})`;
        }
      }
    });

    return unsub;
  }, [isPlaying, vertical]);

  const glassStyle: React.CSSProperties = isDark
    ? {
        transform: "translateZ(0)",
        background:
          "linear-gradient(135deg, rgba(24, 30, 44, 0.84) 0%, hsla(var(--ambient-hue, 38), calc(26% * var(--ambient-sat, 1)), 16%, 0.82) 100%)",
        backdropFilter: "blur(20px) saturate(180%)",
        WebkitBackdropFilter: "blur(20px) saturate(180%)",
        border: "1px solid rgba(255, 255, 255, 0.16)",
        boxShadow:
          "inset 0 1px 0.5px rgba(255, 255, 255, 0.14), inset 0 -1px 1px rgba(0, 0, 0, 0.28), 0 4px 12px -2px rgba(0, 0, 0, 0.36), 0 1px 3px -1px rgba(0, 0, 0, 0.22)",
      }
    : {
        transform: "translateZ(0)",
        background:
          "linear-gradient(135deg, rgba(255, 255, 255, 0.86) 0%, hsla(var(--ambient-hue, 38), calc(34% * var(--ambient-sat, 1)), 95%, 0.78) 100%)",
        backdropFilter: "blur(20px) saturate(180%)",
        WebkitBackdropFilter: "blur(20px) saturate(180%)",
        border: "1px solid rgba(255, 255, 255, 0.88)",
        boxShadow:
          "inset 0 1px 0.5px rgba(255, 255, 255, 0.95), inset 0 -1px 1px rgba(15, 23, 42, 0.03), 0 4px 12px -2px rgba(15, 23, 42, 0.08), 0 1px 3px -1px rgba(15, 23, 42, 0.04), 0 0 0 0.5px rgba(15, 23, 42, 0.07)",
      };

  const unlitColor = isDark ? "rgba(248, 250, 252, 0.28)" : "rgba(15, 23, 42, 0.20)";

  return (
    <div
      className={`relative pointer-events-none rounded-full flex items-center justify-center select-none ${
        vertical
          ? "flex-col w-[26px] py-2.5 gap-1.5"
          : compact
          ? "h-[24px] px-2.5 gap-1.5"
          : "h-[26px] px-3 gap-2"
      } ${className}`}
      aria-label={t("lyrics.interludeAria", {
        label: label || t("lyrics.interludeGap"),
        sec: displayRemainSec,
      })}
    >
      <div className="absolute inset-0 rounded-full z-0 pointer-events-none" style={glassStyle} />

      <span
        className={`relative z-10 font-sans font-medium whitespace-nowrap ${
          vertical ? "text-[10.5px] leading-none" : "text-[11px]"
        } ${isDark ? "text-slate-100" : "text-slate-700"}`}
        style={
          vertical
            ? {
                writingMode: "vertical-rl",
                textOrientation: hasCjkLabel ? "upright" : "mixed",
              }
            : undefined
        }
      >
        {label}
      </span>

      <div className={`relative z-10 flex items-center ${vertical ? "flex-col gap-1.5" : "gap-1.5"}`}>
        {DOT_THRESHOLDS.map((threshold, dotIdx) => {
          const isLit = progress >= threshold;
          const targetColor = isLit ? accentColor : unlitColor;

          return (
            <span
              key={dotIdx}
              ref={(el) => {
                dotRefs.current[dotIdx] = el;
              }}
              style={{
                backgroundColor: targetColor,
                transition: "background-color 250ms ease-out",
                willChange: "transform",
                transform: "translate3d(0px, 0px, 0px) scale(1)",
              }}
              className="w-1.5 h-1.5 rounded-full block transform-gpu"
            />
          );
        })}
      </div>

      <span
        className={`relative z-10 font-sans font-semibold tabular-nums text-center inline-block whitespace-nowrap ${
          vertical ? "text-[10px] leading-none" : "text-[10.5px] min-w-[22px]"
        } ${isDark ? "text-slate-300" : "text-slate-500"}`}
      >
        {displayRemainSec}s
      </span>
    </div>
  );
};
