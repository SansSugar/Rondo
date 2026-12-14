import React, { useRef } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { isJapaneseText } from "../utils/lyricUtils";
import { LYRIC_SERIF_FONT_FAMILY, measureLyricTextWidth } from "../utils/lyricWrap";
import { localizeTrackMetaField, useTranslation } from "../i18n";
import {
  DESKTOP_OPTICAL_SHADOW,
  DESKTOP_SUB_OPTICAL_SHADOW,
  DualLayerKaraokeLine,
  LYRIC_SPRING,
  MICRO_EASE,
} from "./desktopLyric/DualLayerKaraokeLine";
import { useLyricWindowSync } from "./desktopLyric/useLyricWindowSync";
import { useLyricDragGesture } from "./desktopLyric/useLyricDragGesture";

/**
 * 桌面/任务栏双栖歌词窗口 (`desktop-lyric`)。
 * 组合窗口同步/时间区间门控 60fps 遮罩 Hook、双栖拖拽手势 Hook 与双层卡拉 OK 行组件。
 */
export const DesktopLyricWindow: React.FC = () => {
  const { locale } = useTranslation();
  const stageContainerRef = useRef<HTMLDivElement | null>(null);

  const {
    winState,
    isWindowStateReady,
    exitWithToolbarDelay,
    currentTrack,
    idleTheme,
    ambientHue,
    ambientSat,
    desktopLyricColor,
    desktopLyricGlowRgb,
    isTaskbar,
    isVerticalTaskbar,
    desktopDisplayScale,
    effectiveDesktopFontSize,
    effectiveTaskbarFontSize,
    desktopBoxWidth,
    taskbarTextBoxLength,
    display,
    overflowPx,
    fontVersion,
    cascadeEpoch,
    activePrimaryKey,
    getHighlightRef,
    getTrackRef,
  } = useLyricWindowSync(stageContainerRef, locale);

  const currentText = display.primaryText;
  const isJaPrimary = isJapaneseText(currentText);
  const secondaryText = display.base.secondaryText?.trim() ?? "";
  const isJaSecondary = isJapaneseText(secondaryText);
  const isTranslationMode = display.base.secondaryIsTranslation;
  const trackId = currentTrack?.id ?? null;

  const fallbackIdleLabel = currentTrack
    ? `${localizeTrackMetaField(currentTrack.title, "title", locale)}${
        currentTrack.artist
          ? ` - ${localizeTrackMetaField(currentTrack.artist, "artist", locale)}`
          : ""
      }`
    : idleTheme.title;
  const fallbackIdleSub = currentTrack ? "" : idleTheme.subtitle;

  const {
    dragFrameReady,
    dragBoxWidth,
    dragBoxHeight,
    handleStagePointerDown,
    handleStagePointerMove,
    handleStagePointerUp,
    handleStagePointerCancel,
  } = useLyricDragGesture({
    winState,
    isTaskbar,
    displayMode: display.base.mode,
    currentText,
    secondaryText,
    fallbackIdleLabel,
    fallbackIdleSub,
    effectiveDesktopFontSize,
    desktopDisplayScale,
    fontVersion,
  });

  if (!isWindowStateReady) {
    return <div className="w-screen h-screen bg-transparent pointer-events-none" />;
  }

  const highlightTextColor = desktopLyricColor;
  const baseTextColor = "rgba(226, 233, 243, 0.94)";
  const baseTextShadow = DESKTOP_OPTICAL_SHADOW;
  const highlightTextShadow = `0 0 10px rgba(${desktopLyricGlowRgb}, 0.16)`;
  const secondaryTextColor = "rgba(232, 238, 246, 0.92)";
  const mutedEmptyColor = "rgba(234, 240, 248, 0.92)";

  const isSnapReady = winState.isDragging && winState.dragSnapStage === "ready";
  const showDragBox = !isTaskbar && !winState.locked && winState.isDragging && dragFrameReady;
  const desktopSecondaryFontSize = Math.max(12, Math.round(effectiveDesktopFontSize * 0.68));
  const isSecondaryOverflow =
    !isTaskbar &&
    Boolean(secondaryText) &&
    measureLyricTextWidth(secondaryText, {
      fontFamily: LYRIC_SERIF_FONT_FAMILY,
      fontSize: desktopSecondaryFontSize,
      fontWeight: "600",
      letterSpacingEm: 0.025,
    }) > desktopBoxWidth;
  const secondaryFadeMask =
    "linear-gradient(90deg, transparent 0%, #000 16px, #000 calc(100% - 16px), transparent 100%)";
  const desktopHasSecondary = Boolean(secondaryText);
  const cascadePrimaryY = desktopHasSecondary
    ? -Math.round(effectiveDesktopFontSize * 0.54 + 4 * desktopDisplayScale)
    : 0;
  const cascadeSecondaryY = Math.round(
    effectiveDesktopFontSize * 0.68 + 4 * desktopDisplayScale
  );

  const edgeOffset =
    winState.taskbarEdge === "top"
      ? { x: 0, y: -12 }
      : winState.taskbarEdge === "left"
      ? { x: -12, y: 0 }
      : winState.taskbarEdge === "right"
      ? { x: 12, y: 0 }
      : { x: 0, y: 12 };

  const cascadeStageItems =
    display.base.mode === "line" && !isTranslationMode
      ? [
          {
            kind: "line" as const,
            key: `desk-cascade-${cascadeEpoch}-${display.base.lineIndex}`,
            text: currentText,
            isJa: isJaPrimary,
            isPrimary: true,
            targetY: cascadePrimaryY,
            isBilingualPrimary: false,
          },
          ...(secondaryText && display.base.nextLineIndex >= 0
            ? [
                {
                  kind: "line" as const,
                  key: `desk-cascade-${cascadeEpoch}-${display.base.nextLineIndex}`,
                  text: secondaryText,
                  isJa: isJaSecondary,
                  isPrimary: false,
                  targetY: cascadeSecondaryY,
                  isBilingualPrimary: false,
                },
              ]
            : []),
        ]
      : display.base.mode === "line"
      ? [
          {
            kind: "line" as const,
            key: `desk-cascade-${cascadeEpoch}-${display.base.lineIndex}`,
            text: currentText,
            isJa: isJaPrimary,
            isPrimary: true,
            targetY: cascadePrimaryY,
            isBilingualPrimary: true,
          },
          ...(secondaryText
            ? [
                {
                  kind: "trans" as const,
                  key: `desk-trans-${trackId ?? "idle"}-${display.base.lineIndex}`,
                  text: secondaryText,
                  isJa: isJaSecondary,
                  targetY: cascadeSecondaryY,
                },
              ]
            : []),
        ]
      : [];

  return (
    <div
      className="w-screen h-screen overflow-hidden bg-transparent select-none flex flex-col justify-center"
      style={
        {
          "--ambient-hue": String(ambientHue),
          "--ambient-sat": String(ambientSat),
          "--lyric-glow-rgb": desktopLyricGlowRgb,
        } as React.CSSProperties
      }
    >
      <div
        ref={stageContainerRef}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerCancel}
        className={`w-full h-full relative flex flex-col items-center justify-center ${
          winState.locked ? "pointer-events-none" : "pointer-events-auto"
        }`}
      >
        {/* 桌面未锁定时铺设 0.004 Alpha 命中层，防止透明区域点击穿透到底层窗口 */}
        {!isTaskbar &&
          !winState.locked &&
          winState.effectiveVisible &&
          !winState.visibilityExiting && (
            <div
              aria-hidden="true"
              className="absolute inset-0 flex items-center justify-center pointer-events-none z-0"
            >
              <div
                className="pointer-events-auto rounded-2xl"
                style={{
                  width: `${Math.max(216, dragBoxWidth)}px`,
                  height: `${dragBoxHeight}px`,
                  backgroundColor: "rgba(0, 0, 0, 0.004)",
                }}
              />
            </div>
          )}

        <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-0">
          <AnimatePresence>
            {showDragBox && (
              <motion.div
                key="desktop-drag-compact-frame"
                initial={{ opacity: 0, scale: 0.94 }}
                animate={{
                  opacity:
                    winState.snapDocking || winState.modeSwitching || winState.visibilityExiting
                      ? 0
                      : 1,
                  scale: winState.snapDocking ? 0.78 : isSnapReady ? 0.9 : 1,
                  width: dragBoxWidth,
                }}
                exit={{
                  opacity: 0,
                  scale: 0.95,
                  transition: { duration: 0.14, ease: "easeOut" },
                }}
                transition={{
                  opacity: { duration: 0.14, ease: "easeOut" },
                  scale: { type: "spring", stiffness: 420, damping: 28 },
                  width: { type: "spring", stiffness: 380, damping: 32 },
                }}
                className="relative rounded-2xl pointer-events-none overflow-hidden transform-gpu"
                style={{
                  height: `${dragBoxHeight}px`,
                  background: isSnapReady ? "rgba(15, 23, 42, 0.34)" : "rgba(15, 23, 42, 0.24)",
                  border: isSnapReady
                    ? `1px solid rgba(${desktopLyricGlowRgb}, 0.58)`
                    : "1px solid rgba(255, 255, 255, 0.24)",
                  boxShadow: isSnapReady
                    ? `0 0 22px -2px rgba(${desktopLyricGlowRgb}, 0.30), 0 8px 24px -6px rgba(15, 23, 42, 0.28)`
                    : "0 8px 24px -6px rgba(15, 23, 42, 0.20)",
                }}
              >
                {isSnapReady && (
                  <div
                    className="absolute pointer-events-none"
                    style={
                      winState.taskbarEdge === "top"
                        ? {
                            top: 0,
                            left: "12%",
                            right: "12%",
                            height: "2.5px",
                            background: `linear-gradient(90deg, transparent, rgba(${desktopLyricGlowRgb}, 0.95), transparent)`,
                          }
                        : winState.taskbarEdge === "left"
                        ? {
                            left: 0,
                            top: "12%",
                            bottom: "12%",
                            width: "2.5px",
                            background: `linear-gradient(180deg, transparent, rgba(${desktopLyricGlowRgb}, 0.95), transparent)`,
                          }
                        : winState.taskbarEdge === "right"
                        ? {
                            right: 0,
                            top: "12%",
                            bottom: "12%",
                            width: "2.5px",
                            background: `linear-gradient(180deg, transparent, rgba(${desktopLyricGlowRgb}, 0.95), transparent)`,
                          }
                        : {
                            bottom: 0,
                            left: "12%",
                            right: "12%",
                            height: "2.5px",
                            background: `linear-gradient(90deg, transparent, rgba(${desktopLyricGlowRgb}, 0.95), transparent)`,
                          }
                    }
                  />
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        <AnimatePresence mode="wait">
          {winState.effectiveVisible ? (
            isTaskbar ? (
              <motion.div
                key="lyric-stage-taskbar"
                initial={{ opacity: 0, x: edgeOffset.x, y: edgeOffset.y, scale: 0.92 }}
                animate={
                  winState.visibilityExiting
                    ? { opacity: 0, x: edgeOffset.x, y: edgeOffset.y, scale: 0.92 }
                    : winState.slotTransitioning || winState.modeSwitching
                    ? {
                        opacity: 0,
                        x: -edgeOffset.x * 0.6,
                        y: -edgeOffset.y * 0.6,
                        scale: 0.9,
                      }
                    : { opacity: 1, x: 0, y: 0, scale: 1 }
                }
                exit={{ opacity: 0, transition: { duration: 0.01 } }}
                transition={
                  winState.visibilityExiting
                    ? { duration: 0.14, delay: exitWithToolbarDelay, ease: MICRO_EASE }
                    : winState.slotTransitioning || winState.modeSwitching
                    ? { duration: 0.13, ease: MICRO_EASE }
                    : { type: "spring", stiffness: 420, damping: 30, mass: 0.75 }
                }
                className={`relative z-10 w-full h-full flex items-center justify-center overflow-hidden transform-gpu ${
                  isVerticalTaskbar ? "flex-col py-2.5 px-1" : "px-2.5"
                }`}
              >
                <div className="relative w-full h-full">
                  <AnimatePresence initial={false}>
                    {display.base.mode === "line" ? (
                      <motion.div
                        key={activePrimaryKey}
                        initial={{
                          opacity: 0,
                          x: isVerticalTaskbar ? 12 : 0,
                          y: isVerticalTaskbar ? 0 : 12,
                          scale: 0.95,
                        }}
                        animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
                        exit={{
                          opacity: 0,
                          x: isVerticalTaskbar ? -12 : 0,
                          y: isVerticalTaskbar ? 0 : -12,
                          scale: 0.95,
                          transition: { duration: 0.2, ease: MICRO_EASE },
                        }}
                        transition={LYRIC_SPRING}
                        className="absolute inset-0 flex items-center justify-center pointer-events-none"
                      >
                        <DualLayerKaraokeLine
                          text={currentText}
                          fontSize={effectiveTaskbarFontSize}
                          fontWeight={700}
                          baseColor={baseTextColor}
                          baseShadow={baseTextShadow}
                          highlightColor={highlightTextColor}
                          highlightShadow={highlightTextShadow}
                          vertical={isVerticalTaskbar}
                          isJa={isJaPrimary}
                          isPrimary={true}
                          maxBoxWidth={taskbarTextBoxLength}
                          overflowPx={overflowPx}
                          fadePx={12}
                          highlightRef={getHighlightRef(activePrimaryKey)}
                          trackRef={getTrackRef(activePrimaryKey)}
                        />
                      </motion.div>
                    ) : (
                      <motion.div
                        key={`tb-idle-${currentTrack?.id ?? "idle"}-${fallbackIdleLabel}`}
                        initial={{
                          opacity: 0,
                          x: isVerticalTaskbar ? 12 : 0,
                          y: isVerticalTaskbar ? 0 : 12,
                          scale: 0.95,
                        }}
                        animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
                        exit={{
                          opacity: 0,
                          x: isVerticalTaskbar ? -12 : 0,
                          y: isVerticalTaskbar ? 0 : -12,
                          scale: 0.95,
                          transition: { duration: 0.2, ease: MICRO_EASE },
                        }}
                        transition={LYRIC_SPRING}
                        className="absolute inset-0 flex items-center justify-center max-w-full max-h-full pointer-events-none"
                      >
                        <span
                          className={`font-serif font-semibold tracking-wide whitespace-nowrap leading-tight truncate ${
                            isVerticalTaskbar ? "max-h-full" : "max-w-full"
                          }`}
                          style={{
                            fontSize: `${Math.max(12, effectiveTaskbarFontSize - 1)}px`,
                            color: mutedEmptyColor,
                            textShadow: baseTextShadow,
                            ...(isVerticalTaskbar
                              ? {
                                  writingMode: "vertical-rl",
                                  textOrientation: "mixed",
                                }
                              : {}),
                          }}
                        >
                          {fallbackIdleLabel}
                        </span>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </motion.div>
            ) : (
              <motion.div
                key="lyric-stage-desktop"
                initial={{ opacity: 0, y: 16, scale: 0.88 }}
                animate={
                  winState.visibilityExiting
                    ? { opacity: 0, x: 0, y: 14, scale: 0.88 }
                    : winState.snapDocking || winState.modeSwitching
                    ? { opacity: 0, x: edgeOffset.x, y: edgeOffset.y, scale: 0.82 }
                    : isSnapReady
                    ? { opacity: 1, x: 0, y: 0, scale: 0.92 }
                    : { opacity: 1, x: 0, y: 0, scale: 1 }
                }
                exit={{ opacity: 0, transition: { duration: 0.01 } }}
                transition={
                  winState.visibilityExiting
                    ? { duration: 0.14, delay: exitWithToolbarDelay, ease: MICRO_EASE }
                    : winState.snapDocking || winState.modeSwitching
                    ? { duration: 0.14, ease: MICRO_EASE }
                    : { type: "spring", stiffness: 380, damping: 28, mass: 0.8 }
                }
                style={{
                  paddingLeft: `${Math.round(28 * desktopDisplayScale)}px`,
                  paddingRight: `${Math.round(28 * desktopDisplayScale)}px`,
                }}
                className="relative z-10 w-full h-full flex flex-col items-center justify-center transform-gpu"
              >
                <div className="relative w-full h-full">
                  <AnimatePresence initial={false}>
                    {display.base.mode === "line" ? (
                      <motion.div
                        key="desk-cascade-stage"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0, transition: { duration: 0.16, ease: "easeOut" } }}
                        transition={{ duration: 0.2, ease: MICRO_EASE }}
                        className="absolute inset-0 flex items-center justify-center pointer-events-none"
                      >
                        <AnimatePresence initial={false}>
                          {cascadeStageItems.map((item) => {
                            if (item.kind === "trans") {
                              return (
                                <motion.div
                                  key={item.key}
                                  initial={{ opacity: 0, y: item.targetY + 12, scale: 0.98 }}
                                  animate={{ opacity: 1, y: item.targetY, scale: 1 }}
                                  exit={{
                                    opacity: 0,
                                    y: item.targetY - 12,
                                    scale: 0.97,
                                    transition: { duration: 0.2, ease: MICRO_EASE },
                                  }}
                                  transition={LYRIC_SPRING}
                                  style={{ transformOrigin: "center center" }}
                                  className="absolute inset-x-0 flex justify-center pointer-events-none"
                                >
                                  <div
                                    className={`flex justify-center max-w-full ${
                                      isSecondaryOverflow
                                        ? "overflow-hidden py-1.5 -my-1.5"
                                        : "overflow-visible"
                                    }`}
                                    style={{
                                      maxWidth: `${desktopBoxWidth}px`,
                                      ...(isSecondaryOverflow
                                        ? {
                                            maskImage: secondaryFadeMask,
                                            WebkitMaskImage: secondaryFadeMask,
                                          }
                                        : {}),
                                    }}
                                  >
                                    <span
                                      lang={item.isJa ? "ja" : "zh-CN"}
                                      className="font-serif font-semibold tracking-wide whitespace-nowrap leading-tight"
                                      style={{
                                        fontSize: `${desktopSecondaryFontSize}px`,
                                        color: secondaryTextColor,
                                        textShadow: DESKTOP_SUB_OPTICAL_SHADOW,
                                      }}
                                    >
                                      {item.text}
                                    </span>
                                  </div>
                                </motion.div>
                              );
                            }

                            return (
                              <motion.div
                                key={item.key}
                                initial={
                                  item.isPrimary
                                    ? item.isBilingualPrimary
                                      ? { opacity: 0, y: item.targetY + 14, scale: 0.96 }
                                      : { opacity: 0, y: item.targetY + 18, scale: 0.92 }
                                    : { opacity: 0, y: item.targetY + 16, scale: 0.62 }
                                }
                                animate={{
                                  opacity: item.isPrimary ? 1 : 0.94,
                                  y: item.targetY,
                                  scale: item.isPrimary ? 1 : 0.68,
                                }}
                                exit={{
                                  opacity: 0,
                                  y: item.targetY - 20,
                                  scale: item.isPrimary ? 0.92 : 0.62,
                                  transition: { duration: 0.22, ease: MICRO_EASE },
                                }}
                                transition={LYRIC_SPRING}
                                style={{ transformOrigin: "center center" }}
                                className="absolute inset-x-0 flex justify-center pointer-events-none"
                              >
                                <DualLayerKaraokeLine
                                  text={item.text}
                                  fontSize={effectiveDesktopFontSize}
                                  fontWeight={item.isPrimary ? 700 : 600}
                                  baseColor={item.isPrimary ? baseTextColor : secondaryTextColor}
                                  baseShadow={
                                    item.isPrimary
                                      ? DESKTOP_OPTICAL_SHADOW
                                      : DESKTOP_SUB_OPTICAL_SHADOW
                                  }
                                  highlightColor={highlightTextColor}
                                  highlightShadow={highlightTextShadow}
                                  isJa={item.isJa}
                                  isPrimary={item.isPrimary}
                                  maxBoxWidth={desktopBoxWidth}
                                  overflowPx={item.isPrimary ? overflowPx : 0}
                                  secondaryFadeOverflow={!item.isPrimary && isSecondaryOverflow}
                                  fadePx={18}
                                  highlightRef={getHighlightRef(item.key)}
                                  trackRef={getTrackRef(item.key)}
                                />
                              </motion.div>
                            );
                          })}
                        </AnimatePresence>
                      </motion.div>
                    ) : (
                      <motion.div
                        key={`desk-idle-${currentTrack?.id ?? "idle"}-${fallbackIdleLabel}`}
                        initial={{ opacity: 0, y: 10, scale: 0.98 }}
                        animate={{ opacity: 1, y: 0, scale: 1 }}
                        exit={{
                          opacity: 0,
                          y: -10,
                          scale: 0.98,
                          transition: { duration: 0.2, ease: MICRO_EASE },
                        }}
                        transition={LYRIC_SPRING}
                        className="absolute inset-0 flex flex-col items-center justify-center gap-1 max-w-full pointer-events-none"
                      >
                        <span
                          className="font-serif font-semibold tracking-wide whitespace-nowrap leading-tight truncate max-w-full"
                          style={{
                            fontSize: `${Math.max(15, effectiveDesktopFontSize - 1)}px`,
                            color: mutedEmptyColor,
                            textShadow: DESKTOP_OPTICAL_SHADOW,
                          }}
                        >
                          {fallbackIdleLabel}
                        </span>
                        {fallbackIdleSub && (
                          <span
                            className="font-serif italic tracking-wide whitespace-nowrap leading-tight truncate max-w-full"
                            style={{
                              fontSize: `${Math.max(12, Math.round(effectiveDesktopFontSize * 0.62))}px`,
                              color: secondaryTextColor,
                              textShadow: DESKTOP_SUB_OPTICAL_SHADOW,
                            }}
                          >
                            {fallbackIdleSub}
                          </span>
                        )}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </motion.div>
            )
          ) : null}
        </AnimatePresence>
      </div>
    </div>
  );
};
