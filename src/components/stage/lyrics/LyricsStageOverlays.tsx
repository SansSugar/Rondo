import React from "react";
import { AnimatePresence, motion, Variants } from "framer-motion";
import { Track } from "../../../types/library";
import { PoetryQuote } from "../../../utils/poetryQuotes";
import { localizeTrackMetaField } from "../../../i18n";

function formatSeekTime(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
}

export interface ScrubReticleOverlayProps {
  visible: boolean;
  timeMs: number;
  width: number;
  height: number;
  isDark: boolean;
  accentColor: string;
}

/** 固定在歌词舞台中央的寻轨毛玻璃准星：z-0 独立模糊背景层 + 高不透明实底时间徽章（消除双层嵌套 backdrop-filter）。 */
export const ScrubReticleOverlay: React.FC<ScrubReticleOverlayProps> = ({
  visible,
  timeMs,
  width,
  height,
  isDark,
  accentColor,
}) => (
  <AnimatePresence>
    {visible && (
      <div className="absolute top-1/2 left-0 right-0 -translate-y-1/2 flex items-center justify-center pointer-events-none z-0">
        <motion.div
          key="stage-scrub-reticle"
          initial={{ opacity: 0, scale: 0.95 }}
          animate={{ opacity: 1, scale: 1, width, height }}
          exit={{
            opacity: 0,
            scale: 0.97,
            transition: { duration: 0.16, ease: [0.22, 1, 0.36, 1] },
          }}
          transition={{ type: "spring", stiffness: 460, damping: 34, mass: 0.7 }}
          className="relative rounded-2xl flex items-center justify-center isolate"
        >
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 rounded-[inherit] z-0"
            style={{
              background: isDark
                ? "linear-gradient(135deg, rgba(24, 31, 48, 0.62) 0%, color-mix(in srgb, var(--ambient-glow, rgba(99, 102, 241, 0.24)) 22%, rgba(15, 23, 42, 0.50)) 100%)"
                : "linear-gradient(135deg, rgba(255, 255, 255, 0.55) 0%, color-mix(in srgb, var(--ambient-glow, rgba(99, 102, 241, 0.2)) 20%, rgba(255, 255, 255, 0.45)) 100%)",
              backdropFilter: "blur(12px) saturate(160%)",
              WebkitBackdropFilter: "blur(12px) saturate(160%)",
              border: isDark
                ? "1px solid color-mix(in srgb, var(--ambient-accent, #6366f1) 20%, rgba(255, 255, 255, 0.14))"
                : "1px solid color-mix(in srgb, var(--ambient-accent, #6366f1) 12%, rgba(255, 255, 255, 0.65))",
              boxShadow: isDark
                ? "inset 0 1px 0.5px rgba(255, 255, 255, 0.12), 0 4px 14px -2px rgba(0, 0, 0, 0.40)"
                : "inset 0 1px 0.5px rgba(255, 255, 255, 0.8), 0 3px 12px -2px color-mix(in srgb, var(--ambient-accent, rgba(15, 23, 42, 0.08)) 10%, transparent)",
              transform: "translateZ(0)",
            }}
          />
          <div className="absolute bottom-full mb-1.5 left-1/2 -translate-x-1/2 flex items-center justify-center pointer-events-none whitespace-nowrap z-10">
            <div
              className="w-10 sm:w-16 h-[1px]"
              style={{
                background:
                  "linear-gradient(90deg, transparent 0%, color-mix(in srgb, var(--ambient-accent, #6366f1) 22%, transparent) 100%)",
              }}
            />
            <div
              style={{
                background: isDark
                  ? "linear-gradient(135deg, rgb(22, 29, 45) 0%, hsl(var(--ambient-hue, 38), calc(26% * var(--ambient-sat, 1)), 16%) 100%)"
                  : "linear-gradient(135deg, #ffffff 0%, hsl(var(--ambient-hue, 38), calc(34% * var(--ambient-sat, 1)), 95%) 100%)",
                border: isDark
                  ? "1px solid rgba(255, 255, 255, 0.16)"
                  : "1px solid rgba(255, 255, 255, 0.92)",
                boxShadow: isDark
                  ? "inset 0 1px 0.5px rgba(255, 255, 255, 0.14), inset 0 -1px 1px rgba(0, 0, 0, 0.28), 0 4px 12px -2px rgba(0, 0, 0, 0.42)"
                  : "inset 0 1px 0.5px rgba(255, 255, 255, 0.95), inset 0 -1px 1px rgba(15, 23, 42, 0.03), 0 3px 10px -2px rgba(15, 23, 42, 0.08), 0 0 0 0.5px rgba(15, 23, 42, 0.06)",
              }}
              className="h-[22px] px-2.5 mx-1 rounded-full flex items-center justify-center select-none"
            >
              <span
                className="font-sans font-semibold text-[10.5px] tabular-nums tracking-wider leading-none"
                style={{ color: accentColor }}
              >
                {formatSeekTime(timeMs)}
              </span>
            </div>
            <div
              className="w-10 sm:w-16 h-[1px]"
              style={{
                background:
                  "linear-gradient(90deg, color-mix(in srgb, var(--ambient-accent, #6366f1) 22%, transparent) 0%, transparent 100%)",
              }}
            />
          </div>
        </motion.div>
      </div>
    )}
  </AnimatePresence>
);

export const IdlePoetryStageView: React.FC<{
  idlePoetry: PoetryQuote;
  switchDirection: string;
  variants: Variants;
}> = ({ idlePoetry, switchDirection, variants }) => (
  <motion.div
    key="stage-idle-poetry"
    custom={switchDirection}
    variants={variants}
    initial="initial"
    animate="animate"
    exit="exit"
    className="relative w-full h-full flex flex-col items-center justify-center text-center select-none font-serif px-8 pointer-events-none"
  >
    <div className="flex flex-col items-center justify-center max-w-lg space-y-4">
      <span className="text-xl md:text-2xl font-serif text-slate-800 dark:text-[#F1F5F9] tracking-wide leading-relaxed">
        {idlePoetry.focusLine}
      </span>
      {idlePoetry.focusTrans && (
        <span className="text-sm font-sans text-slate-400 dark:text-[#94A3B8] tracking-wider">
          {idlePoetry.focusTrans}
        </span>
      )}
      <div className="pt-2 flex items-center gap-2 text-xs font-sans text-slate-400 dark:text-[#94A3B8] italic">
        <span>——</span>
        <span>{idlePoetry.author}</span>
      </div>
    </div>
  </motion.div>
);

export const EmptyLyricsStageView: React.FC<{
  currentTrack: Track;
  locale: string;
  isLyricsLoading: boolean;
  noLyricsLabel: string;
  matchLyricsLabel: string;
  onOpenSettingsLyrics?: () => void;
  switchDirection: string;
  variants: Variants;
}> = ({
  currentTrack,
  locale,
  isLyricsLoading,
  noLyricsLabel,
  matchLyricsLabel,
  onOpenSettingsLyrics,
  switchDirection,
  variants,
}) => (
  <motion.div
    key={`no-lyrics-${currentTrack.id}`}
    custom={switchDirection}
    variants={variants}
    initial="initial"
    animate="animate"
    exit="exit"
    className="relative w-full h-full flex flex-col items-center justify-center text-center select-none font-sans px-8 pointer-events-auto"
  >
    <div className="flex flex-col items-center max-w-md">
      <p className="text-2xl font-serif font-bold text-slate-800 dark:text-[#F1F5F9] tracking-wide mb-2">
        {localizeTrackMetaField(currentTrack.title, "title", locale)}
      </p>
      <p className="text-sm text-slate-500 dark:text-[#94A3B8] font-sans mb-6">
        {localizeTrackMetaField(currentTrack.artist, "artist", locale)} ·{" "}
        {localizeTrackMetaField(currentTrack.album, "album", locale)}
      </p>
      {!isLyricsLoading && (
        <div className="p-4 rounded-2xl bg-white/70 dark:bg-[#131926]/75 border border-white/60 dark:border-white/[0.10] shadow-sm dark:shadow-[0_4px_16px_rgba(0,0,0,0.3)] flex flex-col items-center gap-3">
          <span className="text-xs text-slate-400 dark:text-[#94A3B8]">{noLyricsLabel}</span>
          {onOpenSettingsLyrics && (
            <button
              type="button"
              onClick={onOpenSettingsLyrics}
              className="quartz-btn-secondary quartz-btn-capsule px-4 py-1.5 text-xs"
            >
              {matchLyricsLabel}
            </button>
          )}
        </div>
      )}
    </div>
  </motion.div>
);
