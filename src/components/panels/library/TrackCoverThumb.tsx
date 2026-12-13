import React, { useState, useEffect, useRef } from "react";
import {
  analyzeCoverCrop,
  CoverCropResult,
  getCachedCoverCrop,
  getCoverCropTransform,
} from "../../../utils/coverEdgeAnalyzer";
import {
  getCachedTrackCover,
  setCachedTrackCover,
  hasCachedTrackCover,
  fetchAndCacheTrackCover,
  toThumbCoverUrl,
} from "../../../utils/coverCache";
import { useResolvedTheme } from "../../../utils/theme";
import { DEFAULT_COVER_CROP } from "./utils";

export const TrackCoverThumb: React.FC<{
  trackId: number;
  isCurrent: boolean;
  currentCoverUrl: string | null;
}> = React.memo(({ trackId, isCurrent, currentCoverUrl }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [isNearViewport, setIsNearViewport] = useState<boolean>(
    () => isCurrent || hasCachedTrackCover(trackId)
  );
  const thumbCurrentCoverUrl = isCurrent ? toThumbCoverUrl(currentCoverUrl) : null;
  const [coverUrl, setCoverUrl] = useState<string | null>(() => {
    if (isCurrent && thumbCurrentCoverUrl) return thumbCurrentCoverUrl;
    return getCachedTrackCover(trackId) ?? null;
  });
  const effectiveCover = isCurrent && thumbCurrentCoverUrl ? thumbCurrentCoverUrl : coverUrl;
  const [cropResult, setCropResult] = useState<CoverCropResult>(() => {
    return getCachedCoverCrop(effectiveCover, 1.0) ?? DEFAULT_COVER_CROP;
  });

  useEffect(() => {
    if (isNearViewport) return;
    if (isCurrent || hasCachedTrackCover(trackId)) {
      setIsNearViewport(true);
      return;
    }
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setIsNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setIsNearViewport(true);
          observer.disconnect();
        }
      },
      { rootMargin: "240px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [isNearViewport, isCurrent, trackId]);

  useEffect(() => {
    if (isCurrent && thumbCurrentCoverUrl) {
      setCachedTrackCover(trackId, thumbCurrentCoverUrl);
      setCoverUrl(thumbCurrentCoverUrl);
      return;
    }

    const cachedCover = getCachedTrackCover(trackId);
    if (cachedCover !== undefined) {
      setCoverUrl(cachedCover);
      return;
    }

    if (!isNearViewport) return;

    let isMounted = true;
    fetchAndCacheTrackCover(trackId).then((uri) => {
      if (!isMounted) return;
      setCoverUrl(uri);
    });

    return () => {
      isMounted = false;
    };
  }, [trackId, isCurrent, thumbCurrentCoverUrl, isNearViewport]);

  useEffect(() => {
    if (!effectiveCover) {
      setCropResult(DEFAULT_COVER_CROP);
      return;
    }
    const cached = getCachedCoverCrop(effectiveCover, 1.0);
    if (cached !== null) {
      setCropResult(cached);
      return;
    }
    if (!isNearViewport) return;

    let isMounted = true;
    const controller = new AbortController();
    analyzeCoverCrop(effectiveCover, 1.0, "normal", controller.signal).then((res) => {
      if (isMounted) {
        setCropResult(res);
      }
    });
    return () => {
      isMounted = false;
      controller.abort();
    };
  }, [effectiveCover, isNearViewport]);

  const isDark = useResolvedTheme() === "dark";

  return (
    <div
      ref={containerRef}
      className="relative w-8 h-8 rounded-[7px] shrink-0 overflow-hidden shadow-sm bg-slate-100 dark:bg-white/[0.06] flex items-center justify-center"
    >
      {effectiveCover ? (
        <img
          src={effectiveCover}
          alt=""
          className="w-full h-full object-cover"
          style={{
            transform: getCoverCropTransform(cropResult),
          }}
        />
      ) : (
        <div
          style={{
            background: isDark
              ? "hsla(var(--ambient-hue, 38), calc(35% * var(--ambient-sat, 1)), 22%, 0.72)"
              : "hsla(var(--ambient-hue, 38), calc(35% * var(--ambient-sat, 1)), 92%, 0.85)",
          }}
          className="w-full h-full border border-slate-900/[0.06] dark:border-white/[0.10] flex items-center justify-center text-amber-700/60 dark:text-amber-400/75"
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="var(--ambient-accent, #D97706)"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M9 18V5l12-2v13" />
            <circle cx="6" cy="18" r="3" />
            <circle cx="18" cy="16" r="3" />
          </svg>
        </div>
      )}
    </div>
  );
});
