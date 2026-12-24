import React, { useState, useEffect, useRef, useMemo } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Track, LyricLine } from "../../types/library";
import { PoetryQuote } from "../../utils/poetryQuotes";
import { realtimeBus } from "../../stores/realtimeBus";
import { useLibraryStore } from "../../stores/useLibraryStore";
import {
  findLyricIndexAt,
  isJapaneseText,
  resolveInterludeStateFromStructure,
  InterludeStateInfo,
  useLyricStructure,
} from "../../utils/lyricUtils";
import { InterludeCapsule } from "./InterludeCapsule";
import { useTranslation } from "../../i18n";
import { KaraokeFocusText } from "./lyrics/KaraokeFocusText";
import {
  EmptyLyricsStageView,
  IdlePoetryStageView,
  ScrubReticleOverlay,
} from "./lyrics/LyricsStageOverlays";
import { useLyricWheelScrub } from "./lyrics/useLyricWheelScrub";
import {
  BASE_STEP,
  NORMAL_OFFSETS,
  OPACITY_MAP,
  ROTATE_X_MAP,
  SCALE_MAP,
  SCRUB_OFFSETS,
  useLyricsStageLayout,
} from "./lyrics/lyricStageLayout";

export { BASE_STEP, SCALE_MAP, ROTATE_X_MAP, OPACITY_MAP };

export interface LyricsStageProps {
  currentTrack: Track | null;
  lyrics: LyricLine[];
  durationMs: number;
  isPlaying: boolean;
  suspended?: boolean;
  accentColor: string;
  isDark?: boolean;
  idlePoetry: PoetryQuote;
  onSeek: (timeMs: number) => void;
  onOpenSettingsLyrics?: () => void;
  isLyricsLoading?: boolean;
  currentLyricIndex?: number;
  positionMs?: number;
}

// 仅使用纯 GPU 合成属性（opacity + x + scale），避免 filter 创建离屏 Backdrop Root 截断 3D 透视与行内间奏毛玻璃
const lyricStageVariants = {
  initial: (dir: string) => ({
    opacity: 0,
    x: dir === "next" ? 22 : dir === "prev" ? -22 : 0,
    scale: 0.98,
  }),
  animate: {
    opacity: 1,
    x: 0,
    scale: 1,
    transition: { type: "spring" as const, stiffness: 380, damping: 32, mass: 0.75 },
  },
  exit: (dir: string) => ({
    opacity: 0,
    x: dir === "next" ? -22 : dir === "prev" ? 22 : 0,
    scale: 0.98,
    transition: { duration: 0.2, ease: "easeOut" as const },
  }),
};

const warpStageVariants = {
  initial: (dir: number) => ({
    opacity: 0,
    y: dir * 68,
  }),
  animate: {
    opacity: 1,
    y: 0,
    transition: { type: "spring" as const, stiffness: 360, damping: 36, mass: 0.8 },
  },
  exit: (dir: number) => ({
    opacity: 0,
    y: -dir * 54,
    transition: { duration: 0.16, ease: [0.22, 1, 0.36, 1] as const },
  }),
};

const EMPTY_INTERLUDE: InterludeStateInfo = {
  isInterlude: false,
  progress: 0,
  remainSec: 0,
  stage: 0,
  mode: "",
  placement: "",
  anchorLineIndex: -1,
};

export const LyricsStage: React.FC<LyricsStageProps> = ({
  currentTrack,
  lyrics,
  durationMs,
  isPlaying,
  suspended = false,
  accentColor,
  isDark = false,
  idlePoetry,
  onSeek,
  onOpenSettingsLyrics,
  isLyricsLoading: propLyricsLoading,
  currentLyricIndex: externalLyricIndex,
}) => {
  const storeLyricsLoading = useLibraryStore((s) => s.isLyricsLoading);
  const isLyricsLoading = propLyricsLoading ?? storeLyricsLoading;
  const switchDirection = useLibraryStore((s) => s.switchDirection);
  const { t, locale } = useTranslation();

  const lyricStructure = useLyricStructure(lyrics, currentTrack, durationMs);

  const [internalLyricIndex, setInternalLyricIndex] = useState<number>(() =>
    lyrics && lyrics.length > 0 ? findLyricIndexAt(lyrics, realtimeBus.positionMs) : -1
  );
  const lyricIndexRef = useRef<number>(internalLyricIndex);
  const lastTrackedPosRef = useRef<number>(-1);

  const [interludeState, setInterludeState] = useState<InterludeStateInfo>(() =>
    lyrics && lyrics.length > 0
      ? resolveInterludeStateFromStructure(lyricStructure, realtimeBus.positionMs)
      : EMPTY_INTERLUDE
  );
  const lastInterludeKeyRef = useRef<string>(
    interludeState.isInterlude
      ? `${interludeState.mode}-${interludeState.remainSec}-${interludeState.stage}-${interludeState.anchorLineIndex ?? -1}`
      : "none"
  );
  const hasCommittedFirstRenderRef = useRef<boolean>(false);
  useEffect(() => {
    hasCommittedFirstRenderRef.current = true;
  }, []);

  const activeLyricIndex = useMemo(() => {
    if (externalLyricIndex !== undefined) {
      return externalLyricIndex;
    }
    if (!lyrics || lyrics.length === 0) {
      return 0;
    }
    if (
      interludeState.isInterlude &&
      interludeState.anchorLineIndex !== undefined &&
      interludeState.anchorLineIndex >= 0
    ) {
      return interludeState.anchorLineIndex;
    }
    if (internalLyricIndex < 0) {
      return 0;
    }
    if (
      lyricStructure.firstSingingIdx >= 0 &&
      internalLyricIndex < lyricStructure.firstSingingIdx
    ) {
      return internalLyricIndex;
    }
    const role = lyricStructure.roles[internalLyricIndex];
    if (role === "empty" || role === "metadata") {
      const prev = lyricStructure.prevSingingIdxByLine[internalLyricIndex];
      return prev >= 0 ? prev : Math.max(0, lyricStructure.firstSingingIdx);
    }
    return internalLyricIndex;
  }, [externalLyricIndex, lyrics, interludeState, lyricStructure, internalLyricIndex]);

  const {
    isScrubbing,
    isScrubIndicatorActive,
    lockedIndex,
    viewCenterIndex,
    epochRef,
    jumpDirRef,
    stepDeltaRef,
    resolveSeekLockAtPosition,
    handlePointerEnter,
    handlePointerLeave,
    handleWheel,
    handleFocusLineSeek,
  } = useLyricWheelScrub({
    trackId: currentTrack?.id,
    lyrics,
    activeLyricIndex,
    onSeek,
  });

  const resolveSeekLockRef = useRef(resolveSeekLockAtPosition);
  resolveSeekLockRef.current = resolveSeekLockAtPosition;
  const suspendedRef = useRef<boolean>(suspended);
  suspendedRef.current = suspended;

  useEffect(() => {
    lastTrackedPosRef.current = -1;

    const syncAtPosition = (pos: number, force: boolean = false) => {
      if (!force && pos === lastTrackedPosRef.current) {
        return;
      }
      lastTrackedPosRef.current = pos;

      if (!lyrics || lyrics.length === 0) {
        if (lyricIndexRef.current !== -1) {
          lyricIndexRef.current = -1;
          setInternalLyricIndex(-1);
        }
        if (lastInterludeKeyRef.current !== "none") {
          lastInterludeKeyRef.current = "none";
          setInterludeState(EMPTY_INTERLUDE);
        }
        return;
      }

      resolveSeekLockRef.current(pos);

      const idx = findLyricIndexAt(lyrics, pos);
      if (idx !== lyricIndexRef.current) {
        lyricIndexRef.current = idx;
        setInternalLyricIndex(idx);
      }

      const nextInterlude = resolveInterludeStateFromStructure(lyricStructure, pos);

      if (nextInterlude.isInterlude) {
        const key = `${nextInterlude.mode}-${nextInterlude.remainSec}-${nextInterlude.stage}-${nextInterlude.anchorLineIndex ?? -1}`;
        if (key !== lastInterludeKeyRef.current) {
          lastInterludeKeyRef.current = key;
          setInterludeState(nextInterlude);
        }
      } else if (lastInterludeKeyRef.current !== "none") {
        lastInterludeKeyRef.current = "none";
        setInterludeState(nextInterlude);
      }
    };

    if (!suspended) {
      syncAtPosition(realtimeBus.positionMs, true);
    }

    const unsubscribe = realtimeBus.subscribe((state) => {
      if (suspendedRef.current) return;
      syncAtPosition(state.positionMs, false);
    });

    return unsubscribe;
  }, [lyrics, lyricStructure, suspended]);

  const stageContainerRef = useRef<HTMLDivElement>(null);
  const {
    getAuthoritativeWrap,
    centerLine,
    centerCapsuleWidth,
    centerCapsuleHeight,
    capsulePlacement,
    interludeCapsuleTargetY,
    computedTargetY,
  } = useLyricsStageLayout({
    stageContainerRef,
    lyrics,
    roles: lyricStructure.roles,
    viewCenterIndex,
    isScrubbing,
    isScrubIndicatorActive,
    interludeState,
  });

  const interludeDisplayLabel =
    interludeState.mode === "intro"
      ? t("lyrics.interludeIntro")
      : interludeState.mode === "outro"
      ? t("lyrics.interludeOutro")
      : t("lyrics.interludeGap");

  const renderInterludeCapsule = () => (
    <InterludeCapsule
      label={interludeDisplayLabel}
      progress={interludeState.progress}
      remainSec={interludeState.remainSec}
      isPlaying={isPlaying && !suspended}
      accentColor={accentColor}
      tone={isDark ? "dark" : "light"}
      className="z-20"
    />
  );

  const offsetsToRender = isScrubbing ? SCRUB_OFFSETS : NORMAL_OFFSETS;
  const capsuleEnterOffset = capsulePlacement === "below" ? -6 : 6;
  const capsuleExitOffset = capsulePlacement === "below" ? -4 : 4;
  const showCenterScrubReticle =
    isScrubIndicatorActive &&
    Boolean(centerLine) &&
    lyricStructure.roles[viewCenterIndex] !== "marker";

  return (
    <div
      style={{ perspective: 900 }}
      className="relative w-full h-full flex flex-col items-center justify-center select-none font-serif overflow-hidden cursor-default"
    >
      {/* 外层静态居中与内层 motion 隔离，防止居中 translateY 被 Framer Motion 覆写 */}
      <AnimatePresence>
        {!isScrubbing &&
          interludeState.isInterlude &&
          (capsulePlacement === "above" || capsulePlacement === "below") && (
            <div
              key={`interlude-wrap-${capsulePlacement}-${interludeState.mode}`}
              className="absolute top-1/2 left-0 right-0 -translate-y-1/2 flex justify-center pointer-events-none z-20"
            >
              <motion.div
                key={`interlude-capsule-${capsulePlacement}-${interludeState.mode}`}
                initial={{
                  opacity: 0,
                  y: interludeCapsuleTargetY + capsuleEnterOffset,
                  scale: 0.94,
                }}
                animate={{ opacity: 1, y: interludeCapsuleTargetY, scale: 1 }}
                exit={{
                  opacity: 0,
                  y: interludeCapsuleTargetY + capsuleExitOffset,
                  scale: 0.95,
                  transition: { duration: 0.22, ease: "easeOut" },
                }}
                transition={{ type: "spring", stiffness: 380, damping: 28 }}
                style={{ transform: "none" }}
              >
                {renderInterludeCapsule()}
              </motion.div>
            </div>
          )}
      </AnimatePresence>

      <div
        ref={stageContainerRef}
        onWheel={handleWheel}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        className="relative w-full max-w-[920px] h-[360px] md:h-[420px] flex items-center justify-center pointer-events-auto"
      >
        <ScrubReticleOverlay
          visible={showCenterScrubReticle && Boolean(centerLine)}
          timeMs={centerLine?.time_ms ?? 0}
          width={centerCapsuleWidth}
          height={centerCapsuleHeight}
          isDark={isDark}
          accentColor={accentColor}
        />

        <AnimatePresence mode="popLayout" custom={switchDirection} initial={false}>
          {!currentTrack ? (
            <IdlePoetryStageView
              key="stage-idle-poetry"
              idlePoetry={idlePoetry}
              switchDirection={switchDirection}
              variants={lyricStageVariants}
            />
          ) : lyrics.length === 0 ? (
            <EmptyLyricsStageView
              key={`no-lyrics-${currentTrack.id}`}
              currentTrack={currentTrack}
              locale={locale}
              isLyricsLoading={isLyricsLoading}
              noLyricsLabel={t("lyrics.noLyrics")}
              matchLyricsLabel={t("lyrics.goMatchLyrics")}
              onOpenSettingsLyrics={onOpenSettingsLyrics}
              switchDirection={switchDirection}
              variants={lyricStageVariants}
            />
          ) : (
            <motion.div
              key={`lyric-track-stage-${currentTrack.id}`}
              custom={switchDirection}
              variants={lyricStageVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              className="relative w-full h-full flex items-center justify-center pointer-events-none"
            >
              <AnimatePresence mode="popLayout" custom={jumpDirRef.current} initial={false}>
                <motion.div
                  key={`lyric-epoch-${epochRef.current}`}
                  custom={jumpDirRef.current}
                  variants={warpStageVariants}
                  initial="initial"
                  animate="animate"
                  exit="exit"
                  style={{ position: "absolute", width: "100%", height: "100%" }}
                  className="flex items-center justify-center pointer-events-none"
                >
                  {offsetsToRender.map((offset) => {
                    const targetIdx = viewCenterIndex + offset;
                    if (targetIdx < 0 || targetIdx >= lyrics.length) {
                      return null;
                    }

                    const line = lyrics[targetIdx];
                    const isFocus = offset === 0;
                    const isMarker = lyricStructure.roles[targetIdx] === "marker";
                    const isJa = isJapaneseText(line.text);

                    const nextLineTime =
                      targetIdx + 1 < lyrics.length
                        ? lyrics[targetIdx + 1].time_ms
                        : durationMs > 0
                        ? durationMs
                        : line.time_ms + 5000;

                    const targetY = computedTargetY[offset] ?? 0;
                    const targetScale = SCALE_MAP[Math.abs(offset)] || 1.0;
                    const targetRotateX =
                      offset > 0
                        ? ROTATE_X_MAP[offset] || 0
                        : -(ROTATE_X_MAP[Math.abs(offset)] || 0);
                    const targetOpacity = OPACITY_MAP[Math.abs(offset)] ?? 1.0;
                    const targetBlur = isScrubbing
                      ? 0
                      : Math.abs(offset) === 2
                      ? 0.6
                      : Math.abs(offset) === 3
                      ? 1.2
                      : Math.abs(offset) >= 4
                      ? 2.0
                      : 0;

                    const isSingleStepAdvance =
                      stepDeltaRef.current === 1 && !isScrubbing && lockedIndex === null;
                    const cascadeDelay = isSingleStepAdvance ? Math.max(0, (offset + 1) * 0.02) : 0;

                    const entryDelta = stepDeltaRef.current;
                    const initialY =
                      entryDelta !== 0 && Math.abs(entryDelta) <= 4
                        ? targetY + Math.sign(entryDelta) * 44
                        : targetY;

                    const initialFilter = isScrubbing ? "none" : "blur(2px)";
                    const animateFilter = targetBlur > 0 ? `blur(${targetBlur}px)` : "none";
                    const lineTransition = isScrubbing
                      ? {
                          type: "spring" as const,
                          stiffness: 520,
                          damping: 42,
                          mass: 0.6,
                          velocity: 0,
                          delay: 0,
                        }
                      : {
                          type: "spring" as const,
                          stiffness: 380,
                          damping: 36,
                          mass: 0.8,
                          velocity: 0,
                          delay: cascadeDelay,
                        };

                    return (
                      <div
                        key={`lyric-anchor-${targetIdx}`}
                        className="absolute top-1/2 left-0 right-0 -translate-y-1/2 flex items-center justify-center pointer-events-none w-full"
                      >
                        <motion.div
                          key={`lyric-line-${targetIdx}`}
                          initial={
                            !hasCommittedFirstRenderRef.current
                              ? false
                              : {
                                  y: initialY,
                                  scale: targetScale,
                                  rotateX: targetRotateX,
                                  opacity: 0,
                                  filter: initialFilter,
                                }
                          }
                          animate={{
                            y: targetY,
                            scale: targetScale,
                            rotateX: targetRotateX,
                            opacity: targetOpacity,
                            filter: animateFilter,
                            // 终态无模糊时强制剥离 Framer Motion 残留的 filter: blur(0px)，消除中心 3 行多余离屏 RenderSurface
                            transitionEnd: targetBlur === 0 ? { filter: "none" } : undefined,
                          }}
                          transition={lineTransition}
                          style={{ transformOrigin: "center center" }}
                          onClick={() => handleFocusLineSeek(line.time_ms, targetIdx, isFocus)}
                          className={`pointer-events-auto group flex flex-col items-center justify-center text-center py-1 px-6 w-full cursor-default ${
                            isFocus ? "z-10" : "z-0"
                          }`}
                        >
                          {isFocus &&
                          !isScrubbing &&
                          interludeState.isInterlude &&
                          interludeState.mode === "marker-line" ? (
                            renderInterludeCapsule()
                          ) : isMarker ? (
                            <span className="text-slate-400/60 dark:text-slate-500/70 tracking-[0.3em] font-sans text-xs select-none py-1">
                              · · ·
                            </span>
                          ) : (
                            (() => {
                              const lineWrapped = getAuthoritativeWrap(line.text, targetIdx);
                              const isThisLineWrapped = lineWrapped.lines.length > 1;
                              const shouldMountKaraoke = isFocus && !isScrubIndicatorActive;

                              return (
                                <div className="relative inline-flex flex-col items-center px-4 py-1.5 rounded-2xl group/lyric mx-auto w-fit">
                                  {shouldMountKaraoke ? (
                                    <KaraokeFocusText
                                      text={line.text}
                                      lines={lineWrapped.lines}
                                      lineTimeMs={line.time_ms}
                                      nextLineTimeMs={nextLineTime}
                                      vocalEndMs={lyricStructure.vocalEndMsByLine[targetIdx]}
                                      vocalCurve={lyricStructure.vocalCurve}
                                      accentColor={accentColor}
                                      isDark={isDark}
                                      isScrubbing={false}
                                      suspended={suspended}
                                      lang={isJa ? "ja" : undefined}
                                      className="relative z-10 text-xl md:text-[22px] font-bold text-[#0F172A] dark:text-slate-100"
                                    />
                                  ) : (
                                    <span
                                      lang={isJa ? "ja" : undefined}
                                      style={{
                                        wordBreak: "keep-all",
                                        overflowWrap: "break-word",
                                        ...(isJa ? { lineBreak: "strict" as const } : {}),
                                      }}
                                      className={`relative z-10 inline-block text-center transition-colors duration-150 leading-snug tracking-wide text-xl md:text-[22px] ${
                                        isFocus
                                          ? "font-bold text-[#0F172A] dark:text-slate-100"
                                          : Math.abs(offset) === 1
                                          ? "font-medium text-[#1E293B] dark:text-slate-200"
                                          : "font-normal text-slate-500 dark:text-slate-400"
                                      }`}
                                    >
                                      {isThisLineWrapped ? (
                                        <span className="flex flex-col items-center max-w-full">
                                          {lineWrapped.lines.map((subLine, idx) => (
                                            <span
                                              key={idx}
                                              className="block whitespace-nowrap max-w-full leading-snug"
                                            >
                                              {subLine}
                                            </span>
                                          ))}
                                        </span>
                                      ) : (
                                        <span className="block max-w-full text-center leading-snug break-words">
                                          {lineWrapped.lines[0]}
                                        </span>
                                      )}
                                    </span>
                                  )}

                                  {line.translation && (
                                    <span
                                      lang={isJapaneseText(line.translation) ? "ja" : undefined}
                                      style={{
                                        textWrap: "pretty" as const,
                                        wordBreak: "normal",
                                      }}
                                      className={`relative z-10 mt-1 font-sans text-xs tracking-wider break-words [overflow-wrap:break-word] transition-opacity duration-150 ${
                                        isFocus
                                          ? "text-slate-600 dark:text-slate-300 opacity-90"
                                          : "text-slate-400 dark:text-slate-500 opacity-70"
                                      }`}
                                    >
                                      {line.translation}
                                    </span>
                                  )}
                                </div>
                              );
                            })()
                          )}
                        </motion.div>
                      </div>
                    );
                  })}
                </motion.div>
              </AnimatePresence>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
};
