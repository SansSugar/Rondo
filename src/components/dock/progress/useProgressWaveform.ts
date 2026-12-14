import React, { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  getCachedTrackWaveform,
  normalizeWaveformPeaks,
  setCachedTrackWaveform,
} from "../../../stores/startupBootstrap";

const BAR_PERCENTAGES = Array.from({ length: 64 }, (_, idx) => (idx / 63) * 100);
const WAVEFORM_COLOR_ACCENT = "var(--ambient-accent, #D97706)";
const WAVEFORM_COLOR_UPCOMING =
  "color-mix(in srgb, var(--ambient-accent, #D97706) 45%, transparent)";
const WAVEFORM_COLOR_PREVIEW_LIGHT = "rgba(15, 23, 42, 0.42)";
const WAVEFORM_COLOR_PREVIEW_DARK = "rgba(255, 255, 255, 0.44)";
export const WAVEFORM_COLOR_UNPLAYED_LIGHT = "rgba(15, 23, 42, 0.14)";
export const WAVEFORM_COLOR_UNPLAYED_DARK = "rgba(255, 255, 255, 0.16)";

export interface UseProgressWaveformOptions {
  trackId: number | undefined;
  barRefs: React.MutableRefObject<Array<HTMLSpanElement | null>>;
  isExpandedRef: React.MutableRefObject<boolean>;
  hoverRatioRef: React.MutableRefObject<number | null>;
  isDarkRef: React.MutableRefObject<boolean>;
  aPercentRef: React.MutableRefObject<number | null>;
  bPercentRef: React.MutableRefObject<number | null>;
}

/** 64 柱音频波形包络拉取（优先命中冷启动与 LRU 缓存）及 4 态增量色码直写 Hook。 */
export function useProgressWaveform({
  trackId,
  barRefs,
  isExpandedRef,
  hoverRatioRef,
  isDarkRef,
  aPercentRef,
  bPercentRef,
}: UseProgressWaveformOptions) {
  const barColorCodesRef = useRef<Uint8Array>(new Uint8Array(64).fill(255));
  const [waveformHeights, setWaveformHeights] = useState<number[]>(() => {
    const cached = trackId ? getCachedTrackWaveform(trackId) : undefined;
    return cached ?? Array(64).fill(0.42);
  });

  useEffect(() => {
    if (!trackId) {
      setWaveformHeights(Array(64).fill(0.42));
      return;
    }

    const cached = getCachedTrackWaveform(trackId);
    if (cached) {
      setWaveformHeights((prev) => (prev === cached ? prev : cached));
      return;
    }

    let cancelled = false;
    setWaveformHeights(Array(64).fill(0.42));

    invoke<number[]>("get_track_waveform", { trackId })
      .then((peaks) => {
        if (cancelled || !Array.isArray(peaks) || peaks.length === 0) return;
        const normalized = normalizeWaveformPeaks(peaks);
        setCachedTrackWaveform(trackId, normalized);
        setWaveformHeights(normalized);
      })
      .catch((err) => {
        if (!cancelled) {
          console.warn("获取曲目真实波形包络失败，回退占位波形:", err);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [trackId]);

  const syncWaveformColors = useCallback(
    (ratio: number, force = false) => {
      if (!isExpandedRef.current) return;
      const progressPercent = ratio * 100;
      const hoverPct = hoverRatioRef.current !== null ? hoverRatioRef.current * 100 : null;
      const aPct = aPercentRef.current;
      const bPct = bPercentRef.current;
      const isAbActive = aPct !== null;
      const darkNow = isDarkRef.current;
      const codes = barColorCodesRef.current;

      const unplayedColor = darkNow ? WAVEFORM_COLOR_UNPLAYED_DARK : WAVEFORM_COLOR_UNPLAYED_LIGHT;
      const previewColor = darkNow ? WAVEFORM_COLOR_PREVIEW_DARK : WAVEFORM_COLOR_PREVIEW_LIGHT;

      for (let idx = 0; idx < 64; idx++) {
        const barPercent = BAR_PERCENTAGES[idx];
        const isPlayed = barPercent <= progressPercent;
        const isUpcomingEdge = !isPlayed && barPercent - progressPercent <= 3.5;
        const isHoverPreview =
          hoverPct !== null && barPercent > progressPercent && barPercent <= hoverPct;
        const isInsideAb =
          aPct !== null &&
          (bPct !== null
            ? barPercent >= Math.min(aPct, bPct) && barPercent <= Math.max(aPct, bPct)
            : barPercent >= Math.min(aPct, progressPercent) &&
              barPercent <= Math.max(aPct, progressPercent));

        let code = 0;
        let color = unplayedColor;
        if (isInsideAb || (!isAbActive && isPlayed)) {
          code = 3;
          color = WAVEFORM_COLOR_ACCENT;
        } else if (!isAbActive && isUpcomingEdge) {
          code = 2;
          color = WAVEFORM_COLOR_UPCOMING;
        } else if (isHoverPreview) {
          code = 1;
          color = previewColor;
        }

        if (force || codes[idx] !== code) {
          codes[idx] = code;
          const el = barRefs.current[idx];
          if (el) el.style.backgroundColor = color;
        }
      }
    },
    [barRefs, isExpandedRef, hoverRatioRef, isDarkRef, aPercentRef, bPercentRef]
  );

  return { waveformHeights, syncWaveformColors };
}
