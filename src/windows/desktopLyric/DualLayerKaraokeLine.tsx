import React from "react";

export const LYRIC_SPRING = {
  type: "spring" as const,
  stiffness: 360,
  damping: 32,
  mass: 0.8,
};

export const MICRO_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];

// 桌面与任务栏统一使用多层紧贴暗影替代 text-stroke，保留衬线细笔画的同时在浅白与复杂背景上稳固边缘
export const DESKTOP_OPTICAL_SHADOW =
  "0 0 1.5px rgba(15, 23, 42, 0.96), 0 0 3px rgba(15, 23, 42, 0.86), 0 1px 3px rgba(15, 23, 42, 0.88), 0 2px 10px rgba(15, 23, 42, 0.48)";
export const DESKTOP_SUB_OPTICAL_SHADOW =
  "0 0 1.8px rgba(15, 23, 42, 0.96), 0 0 3.5px rgba(15, 23, 42, 0.86), 0 1px 3px rgba(15, 23, 42, 0.86), 0 2px 9px rgba(15, 23, 42, 0.44)";

export interface DualLayerKaraokeLineProps {
  text: string;
  fontSize: number;
  fontWeight?: number;
  baseColor: string;
  baseShadow: string;
  highlightColor: string;
  highlightShadow?: string;
  vertical?: boolean;
  isJa?: boolean;
  isPrimary: boolean;
  maxBoxWidth: number;
  overflowPx: number;
  secondaryFadeOverflow?: boolean;
  fadePx?: number;
  highlightRef?: (el: HTMLSpanElement | null) => void;
  trackRef?: (el: HTMLSpanElement | null) => void;
}

/** 双层叠加歌词行：底层渲染基色与阴影，顶层通过 60fps mask-image 遮罩推进高亮色，避免阴影污染。 */
export const DualLayerKaraokeLine: React.FC<DualLayerKaraokeLineProps> = ({
  text,
  fontSize,
  fontWeight = 700,
  baseColor,
  baseShadow,
  highlightColor,
  highlightShadow = "none",
  vertical = false,
  isJa = false,
  isPrimary,
  maxBoxWidth,
  overflowPx,
  secondaryFadeOverflow = false,
  fadePx = 18,
  highlightRef,
  trackRef,
}) => {
  const hasScrollOverflow = isPrimary && overflowPx > 2;
  const shouldApplySecondaryFade = !isPrimary && secondaryFadeOverflow;
  const clipViewportWidth = isPrimary
    ? maxBoxWidth
    : Math.max(120, Math.floor(maxBoxWidth / 0.68));

  const sharedFontStyle: React.CSSProperties = {
    fontSize: `${fontSize}px`,
    fontWeight,
    transition: "color 300ms cubic-bezier(0.4, 0, 0.2, 1)",
    ...(vertical
      ? { writingMode: "vertical-rl" as const, textOrientation: "mixed" as const }
      : {}),
    ...(isJa ? { lineBreak: "strict" as const } : {}),
  };

  const activeFadePx = shouldApplySecondaryFade ? 24 : fadePx;
  const maskGradient = vertical
    ? `linear-gradient(180deg, transparent 0%, #000 ${activeFadePx}px, #000 calc(100% - ${activeFadePx}px), transparent 100%)`
    : `linear-gradient(90deg, transparent 0%, #000 ${activeFadePx}px, #000 calc(100% - ${activeFadePx}px), transparent 100%)`;
  const applyFadeMask = hasScrollOverflow || shouldApplySecondaryFade;

  return (
    <div
      className={`flex items-center ${
        applyFadeMask
          ? vertical
            ? "overflow-hidden px-2 -mx-2"
            : "overflow-hidden py-2 -my-2"
          : "overflow-visible"
      } ${vertical ? "flex-col h-full" : "flex-row"} ${
        hasScrollOverflow ? "justify-start" : "justify-center"
      }`}
      style={
        vertical
          ? {
              height: hasScrollOverflow ? `${clipViewportWidth}px` : undefined,
              maxHeight: `${clipViewportWidth}px`,
              ...(applyFadeMask
                ? { maskImage: maskGradient, WebkitMaskImage: maskGradient }
                : {}),
            }
          : {
              width: hasScrollOverflow ? `${clipViewportWidth}px` : undefined,
              maxWidth: `${clipViewportWidth}px`,
              ...(applyFadeMask
                ? { maskImage: maskGradient, WebkitMaskImage: maskGradient }
                : {}),
            }
      }
    >
      <span
        ref={trackRef}
        className="relative inline-block font-serif tracking-wide whitespace-nowrap leading-tight will-change-transform"
      >
        <span
          lang={isJa ? "ja" : "zh-CN"}
          className="block font-serif tracking-wide whitespace-nowrap leading-tight"
          style={{
            ...sharedFontStyle,
            color: baseColor,
            textShadow: baseShadow,
          }}
        >
          {text}
        </span>
        <span
          ref={highlightRef}
          aria-hidden="true"
          lang={isJa ? "ja" : "zh-CN"}
          className={`absolute inset-0 block font-serif tracking-wide whitespace-nowrap leading-tight pointer-events-none select-none ${
            isPrimary ? "" : "opacity-0"
          }`}
          style={{
            ...sharedFontStyle,
            color: highlightColor,
            textShadow: highlightShadow,
          }}
        >
          {text}
        </span>
      </span>
    </div>
  );
};
