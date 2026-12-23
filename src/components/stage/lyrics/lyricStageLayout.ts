import React, { useEffect, useMemo, useState } from "react";
import { LyricLine } from "../../../types/library";
import {
  clearLyricMeasureCache,
  LYRIC_SERIF_FONT_FAMILY,
  measureLyricTextWidth,
  WrappedLyricResult,
  wrapLyricText,
} from "../../../utils/lyricWrap";
import { InterludeStateInfo, LyricLineRole } from "../../../utils/lyricUtils";

// 第 5 级为快滚离场缓冲槽，防止边缘行尚未淡出就被直接卸载闪消
export const BASE_STEP = [58, 54, 46, 40, 34];
export const SCALE_MAP: Record<number, number> = {
  0: 1.04,
  1: 0.82,
  2: 0.7,
  3: 0.62,
  4: 0.55,
  5: 0.5,
};
export const ROTATE_X_MAP: Record<number, number> = {
  0: 0,
  1: -6,
  2: -6,
  3: -6,
  4: -5,
  5: -5,
};
export const OPACITY_MAP: Record<number, number> = {
  0: 1.0,
  1: 0.78,
  2: 0.45,
  3: 0.2,
  4: 0,
  5: 0,
};

export const NORMAL_OFFSETS = [-4, -3, -2, -1, 0, 1, 2, 3, 4];
export const SCRUB_OFFSETS = [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5];

const LYRIC_SANS_FONT_FAMILY =
  '"Inter Variable", -apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", Roboto, "Noto Sans SC", "Noto Sans JP", "PingFang SC", "Hiragino Sans", "Microsoft YaHei", sans-serif';

const EMPTY_WRAP: WrappedLyricResult = {
  lines: [""],
  isWrapped: false,
  ratio: 1,
  width1: 0,
  width2: 0,
  maxLineWidth: 0,
};

export interface UseLyricsStageLayoutOptions {
  stageContainerRef: React.RefObject<HTMLDivElement | null>;
  lyrics: LyricLine[];
  roles: LyricLineRole[];
  viewCenterIndex: number;
  isScrubbing: boolean;
  isScrubIndicatorActive: boolean;
  interludeState: InterludeStateInfo;
}

/**
 * 歌词舞台几何排版 Hook：
 * - 监听容器可用宽与 WebFont 加载事件，维护权威 22px 3 行折行缓存
 * - 使用全行最大实测宽 `maxLineWidth` 与精确译文像素测宽计算寻轨准星包围盒
 * - 计算 9/11 行多米诺纵坐标与间奏胶囊上下避让净距
 */
export function useLyricsStageLayout({
  stageContainerRef,
  lyrics,
  roles,
  viewCenterIndex,
  isScrubbing,
  isScrubIndicatorActive,
  interludeState,
}: UseLyricsStageLayoutOptions) {
  const [availableWidth, setAvailableWidth] = useState<number>(() => {
    if (typeof window !== "undefined") {
      return Math.max(160, Math.floor(window.innerWidth - 608));
    }
    return 340;
  });

  useEffect(() => {
    const updateWidth = () => {
      const winSafe = Math.max(160, Math.floor(window.innerWidth - 608));
      const stageRect = stageContainerRef.current?.getBoundingClientRect();
      const stageSafe = stageRect ? Math.max(160, Math.floor(stageRect.width - 96)) : winSafe;
      const finalWidth = Math.min(winSafe, stageSafe);

      setAvailableWidth((prev) => (Math.abs(prev - finalWidth) >= 2 ? finalWidth : prev));
    };

    updateWidth();
    window.addEventListener("resize", updateWidth);

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && stageContainerRef.current) {
      observer = new ResizeObserver(updateWidth);
      observer.observe(stageContainerRef.current);
    }

    return () => {
      window.removeEventListener("resize", updateWidth);
      observer?.disconnect();
    };
  }, [stageContainerRef]);

  const [fontVersion, setFontVersion] = useState(0);

  useEffect(() => {
    if (typeof document === "undefined" || !("fonts" in document)) return;
    let disposed = false;
    const handleFontsReady = () => {
      if (disposed) return;
      clearLyricMeasureCache();
      setFontVersion((v) => v + 1);
    };
    document.fonts.ready.then(handleFontsReady).catch(() => {});
    document.fonts.addEventListener("loadingdone", handleFontsReady);
    return () => {
      disposed = true;
      document.fonts.removeEventListener("loadingdone", handleFontsReady);
    };
  }, []);

  // 按焦点行 22px (scale 1.04) 统一折行并缓存，避免行切换为焦点时因字号变化产生重排跳变
  const getAuthoritativeWrap = useMemo(() => {
    const cache = new Map<string, WrappedLyricResult>();
    return (text: string, lineIndex?: number): WrappedLyricResult => {
      const isMarker = lineIndex !== undefined && roles[lineIndex] === "marker";
      if (!text || isMarker) {
        return { lines: [text || ""], isWrapped: false, ratio: 1, width1: 0, width2: 0, maxLineWidth: 0 };
      }
      const cached = cache.get(text);
      if (cached) return cached;
      const res = wrapLyricText(text, availableWidth, {
        fontFamily: LYRIC_SERIF_FONT_FAMILY,
        fontSize: 22,
        fontWeight: "bold",
        letterSpacingEm: 0.025,
        scale: 1.04,
        maxLines: 3,
      });
      cache.set(text, res);
      return res;
    };
  }, [availableWidth, fontVersion, roles]);

  const centerLine = lyrics && lyrics[viewCenterIndex] ? lyrics[viewCenterIndex] : null;
  const centerWrapped = useMemo(
    () => (centerLine ? getAuthoritativeWrap(centerLine.text, viewCenterIndex) : EMPTY_WRAP),
    [centerLine, viewCenterIndex, getAuthoritativeWrap]
  );

  const centerLineCount = Math.max(1, centerWrapped.lines.length);
  const h0 = centerLineCount * 32 + (centerLine?.translation ? 22 : 0);

  // 结合全行最大实测宽（覆盖 3 行折行）与 12px tracking-wider 精确译文测量，消除准星留白与文字穿框
  const centerCapsuleWidth = useMemo(() => {
    const translation = centerLine?.translation?.trim() ?? "";
    const transMeasuredW = translation
      ? Math.min(
          availableWidth,
          measureLyricTextWidth(translation, {
            fontFamily: LYRIC_SANS_FONT_FAMILY,
            fontSize: 12,
            fontWeight: 400,
            letterSpacingEm: 0.05,
            scale: 1.04,
          })
        )
      : 0;
    const textMaxW = Math.max(centerWrapped.maxLineWidth || 0, transMeasuredW, 140);
    return Math.min(availableWidth + 44, Math.max(180, Math.ceil(textMaxW + 40)));
  }, [centerWrapped, centerLine?.translation, availableWidth, fontVersion]);
  const centerCapsuleHeight = Math.max(46, Math.round(h0 * 1.04 + 18));

  const prevLineObj = lyrics && viewCenterIndex > 0 ? lyrics[viewCenterIndex - 1] : null;
  const prevWrapped = useMemo(
    () => (prevLineObj ? getAuthoritativeWrap(prevLineObj.text, viewCenterIndex - 1) : EMPTY_WRAP),
    [prevLineObj, viewCenterIndex, getAuthoritativeWrap]
  );
  const prevLineCount = Math.max(1, prevWrapped.lines.length);
  const hPrevHalf = (prevLineCount * 26 + (prevLineObj?.translation ? 20 : 0)) / 2;

  const nextLineObj =
    lyrics && viewCenterIndex + 1 < lyrics.length ? lyrics[viewCenterIndex + 1] : null;
  const nextWrapped = useMemo(
    () => (nextLineObj ? getAuthoritativeWrap(nextLineObj.text, viewCenterIndex + 1) : EMPTY_WRAP),
    [nextLineObj, viewCenterIndex, getAuthoritativeWrap]
  );
  const nextLineCount = Math.max(1, nextWrapped.lines.length);
  const hNextHalf = (nextLineCount * 26 + (nextLineObj?.translation ? 20 : 0)) / 2;

  const capsulePlacement =
    interludeState.placement ||
    (interludeState.mode === "intro"
      ? "above"
      : interludeState.mode === "gap" || interludeState.mode === "outro"
      ? "below"
      : "in-place");

  const interludeCapsuleTargetY =
    capsulePlacement === "below" ? Math.round(h0 / 2 + 27) : Math.round(-h0 / 2 - 27);

  const targetYPrevInterlude = Math.round(interludeCapsuleTargetY - 27 - hPrevHalf);
  const targetYNextInterlude = Math.round(interludeCapsuleTargetY + 27 + hNextHalf);

  const maxOffset = isScrubbing ? 5 : 4;

  const computedTargetY = useMemo(() => {
    const yMap: Record<number, number> = { 0: 0 };
    if (!lyrics || lyrics.length === 0) return yMap;

    const getHalfExtra = (off: number) => {
      const idx = viewCenterIndex + off;
      if (idx < 0 || idx >= lyrics.length) return 0;
      const l = lyrics[idx];
      const wrap = getAuthoritativeWrap(l.text, idx);
      const extraLines = Math.max(0, wrap.lines.length - 1);
      const hasTrans = Boolean(l.translation);
      const scale = SCALE_MAP[Math.abs(off)] || 0.55;
      const extraH = extraLines * 30 + (hasTrans ? 20 : 0);
      return extraH * scale * 0.46;
    };

    for (let k = 1; k <= maxOffset; k++) {
      const baseGap = BASE_STEP[k - 1] ?? 34;
      yMap[k] = yMap[k - 1] + baseGap + getHalfExtra(k - 1) + getHalfExtra(k);
    }

    for (let k = -1; k >= -maxOffset; k--) {
      const baseGap = BASE_STEP[Math.abs(k) - 1] ?? 34;
      yMap[k] = yMap[k + 1] - baseGap - getHalfExtra(k + 1) - getHalfExtra(k);
    }

    if (isScrubIndicatorActive) {
      for (let k = -maxOffset; k <= -1; k++) {
        yMap[k] -= 14;
      }
      for (let k = 1; k <= maxOffset; k++) {
        yMap[k] += 10;
      }
    }

    if (!isScrubbing && interludeState.isInterlude) {
      if (capsulePlacement === "above") {
        const deltaUp = targetYPrevInterlude - yMap[-1];
        for (let k = -1; k >= -maxOffset; k--) {
          yMap[k] += deltaUp;
        }
      } else if (capsulePlacement === "below") {
        const deltaDown = targetYNextInterlude - yMap[1];
        for (let k = 1; k <= maxOffset; k++) {
          yMap[k] += deltaDown;
        }
      }
    }

    return yMap;
  }, [
    lyrics,
    viewCenterIndex,
    getAuthoritativeWrap,
    isScrubIndicatorActive,
    isScrubbing,
    interludeState.isInterlude,
    capsulePlacement,
    targetYPrevInterlude,
    targetYNextInterlude,
    maxOffset,
  ]);

  return {
    getAuthoritativeWrap,
    centerLine,
    centerCapsuleWidth,
    centerCapsuleHeight,
    capsulePlacement,
    interludeCapsuleTargetY,
    computedTargetY,
  };
}
