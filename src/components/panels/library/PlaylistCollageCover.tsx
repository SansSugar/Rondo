import React, { useState, useEffect, useMemo, useRef } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Track } from "../../../types/library";
import {
  analyzeCoverCrop,
  CoverCropResult,
  getCachedCoverCrop,
} from "../../../utils/coverEdgeAnalyzer";
import {
  getCachedTrackCover,
  setCachedTrackCover,
  fetchAndCacheTrackCover,
  toThumbCoverUrl,
} from "../../../utils/coverCache";
import { useResolvedTheme } from "../../../utils/theme";
import {
  DEFAULT_COVER_CROP,
  keepGpuTransformTemplate,
  buildCoverImgTransform,
} from "./utils";

function resolveCachedTrackCover(
  trackId: number,
  currentTrackId?: number | null,
  currentCoverUrl?: string | null
): string | null | undefined {
  if (currentTrackId === trackId && currentCoverUrl) {
    const thumbUrl = toThumbCoverUrl(currentCoverUrl);
    setCachedTrackCover(trackId, thumbUrl);
    return thumbUrl;
  }
  return getCachedTrackCover(trackId);
}

const MAX_COLLAGE_PROBE_TRACKS = 24;

// 同步提取已缓存的歌单封面，并返回是否无需再走异步 IPC 扫描（最多探测前 24 首防止无封面大曲库风暴）
function getInitialPlaylistCovers(
  tracks: Track[],
  currentTrackId?: number | null,
  currentCoverUrl?: string | null
): { covers: string[]; crops: CoverCropResult[]; isComplete: boolean } {
  if (!tracks || tracks.length === 0) {
    return { covers: [], crops: [], isComplete: true };
  }

  const probeTracks = tracks.slice(0, MAX_COLLAGE_PROBE_TRACKS);
  const found: string[] = [];
  let hasUncachedTrack = false;

  for (const t of probeTracks) {
    if (found.length >= 4) break;
    const c = resolveCachedTrackCover(t.id, currentTrackId, currentCoverUrl);
    if (c === undefined) {
      hasUncachedTrack = true;
      continue;
    }
    if (c && !found.includes(c)) {
      found.push(c);
    }
  }

  const targets = found.length >= 4 ? found.slice(0, 4) : found.slice(0, 1);
  const crops = targets.map((c) => getCachedCoverCrop(c, 1.0) ?? DEFAULT_COVER_CROP);
  const allTargetCropsCached = targets.every((c) => getCachedCoverCrop(c, 1.0) !== null);
  const isComplete =
    allTargetCropsCached &&
    (found.length >= 4 || (!hasUncachedTrack && probeTracks.length > 0));

  return { covers: found, crops, isComplete };
}

const COVER_ENTER_DURATION_SEC = 0.22;
const COVER_ENTER_OPACITY_SEC = 0.14;
const COVER_EXIT_DURATION_SEC = 0.08;
const COVER_ENTER_OFFSET_Y = 10;
const COVER_EXIT_OFFSET_Y = -5;
const COVER_ENTER_EASE = [0.1, 0.9, 0.2, 1] as const;
const COVER_EXIT_EASE = [0.4, 0, 1, 1] as const;

// 歌单封面两段式切换层：配合 AnimatePresence mode="wait" 先 80ms 快速清场再上浮浮现，
// 避免新旧封面半透明叠合产生串色残影，并与列表/标题保持一致的 Win11 两段式节奏
const CoverSlideUpLayer: React.FC<{
  shouldAnimate: boolean;
  children: React.ReactNode;
}> = ({ shouldAnimate, children }) => {
  const [animateOnMount] = useState(() => shouldAnimate);

  return (
    <motion.div
      initial={
        animateOnMount
          ? { opacity: 0, y: COVER_ENTER_OFFSET_Y, scale: 0.96 }
          : false
      }
      animate={{
        opacity: 1,
        y: 0,
        scale: 1,
        transition: animateOnMount
          ? {
              y: {
                duration: COVER_ENTER_DURATION_SEC,
                ease: COVER_ENTER_EASE,
              },
              scale: {
                duration: COVER_ENTER_DURATION_SEC,
                ease: COVER_ENTER_EASE,
              },
              opacity: {
                duration: COVER_ENTER_OPACITY_SEC,
                ease: "easeOut",
              },
            }
          : { duration: 0 },
      }}
      exit={{
        opacity: 0,
        y: COVER_EXIT_OFFSET_Y,
        scale: 0.96,
        transition: {
          y: { duration: COVER_EXIT_DURATION_SEC, ease: COVER_EXIT_EASE },
          scale: { duration: COVER_EXIT_DURATION_SEC, ease: COVER_EXIT_EASE },
          opacity: { duration: COVER_EXIT_DURATION_SEC, ease: COVER_EXIT_EASE },
        },
      }}
      transformTemplate={keepGpuTransformTemplate}
      className="absolute inset-0 w-full h-full transform-gpu rounded-[inherit] overflow-hidden"
    >
      {children}
    </motion.div>
  );
};

// 歌单封面：>=4 张不同封面渲染 2x2 拼贴，1~3 张渲染首张有效封面，无封面渲染占位图标
export const PlaylistCollageCover: React.FC<{
  tracks: Track[];
  currentTrackId?: number | null;
  currentCoverUrl?: string | null;
}> = React.memo(({ tracks, currentTrackId, currentCoverUrl }) => {
  const tracksSignature = useMemo(() => {
    if (!tracks || tracks.length === 0) return "";
    return `${tracks.length}:${tracks.slice(0, 12).map((t) => t.id).join(",")}`;
  }, [tracks]);

  const initial = useMemo(
    () => getInitialPlaylistCovers(tracks, currentTrackId, currentCoverUrl),
    [tracks, tracksSignature, currentTrackId, currentCoverUrl]
  );

  // 将异步封面结果与 tracksSignature 绑定，防止慢请求覆盖新歌单或 render 期修改状态
  const [asyncResult, setAsyncResult] = useState<{
    signature: string;
    covers: string[];
    crops: CoverCropResult[];
  } | null>(null);

  const resolved =
    tracks.length === 0
      ? { covers: [] as string[], crops: [] as CoverCropResult[] }
      : asyncResult && asyncResult.signature === tracksSignature
      ? asyncResult
      : initial;

  const covers = resolved.covers;
  const crops = resolved.crops;

  useEffect(() => {
    if (!tracks || tracks.length === 0) {
      return;
    }

    if (initial.isComplete) {
      return;
    }

    let isMounted = true;
    const controller = new AbortController();
    const targetSignature = tracksSignature;

    const loadCovers = async () => {
      const probeTracks = tracks.slice(0, MAX_COLLAGE_PROBE_TRACKS);
      const found: string[] = [];
      for (const t of probeTracks) {
        if (!isMounted || found.length >= 4) break;
        let c = resolveCachedTrackCover(t.id, currentTrackId, currentCoverUrl);
        if (c === undefined) {
          c = await fetchAndCacheTrackCover(t.id);
        }
        if (c && !found.includes(c)) {
          found.push(c);
        }
      }

      if (!isMounted) return;

      if (found.length === 0) {
        setAsyncResult({ signature: targetSignature, covers: [], crops: [] });
        return;
      }

      // 并行解析所有目标封面的白边裁切参数后一次性写入状态，避免拼贴逐格跳变
      const targets = found.length >= 4 ? found.slice(0, 4) : found.slice(0, 1);
      const resolvedCrops = await Promise.all(
        targets.map((c) => {
          const cached = getCachedCoverCrop(c, 1.0);
          return cached !== null
            ? Promise.resolve(cached)
            : analyzeCoverCrop(c, 1.0, "normal", controller.signal);
        })
      );
      if (isMounted) {
        setAsyncResult({
          signature: targetSignature,
          covers: found,
          crops: resolvedCrops,
        });
      }
    };

    loadCovers();

    return () => {
      isMounted = false;
      controller.abort();
    };
  }, [tracks, tracksSignature, initial.isComplete, currentTrackId, currentCoverUrl]);

  // 封面身份键：所有空歌单复用固定 key 保持静止；有曲目时按实际封面组合生成唯一 key 驱动垂直景深上浮切换
  const coverIdentityKey =
    !tracks || tracks.length === 0
      ? "default-empty-cover"
      : covers.length >= 4
      ? `collage-${covers.slice(0, 4).join("|")}`
      : covers.length > 0
      ? `single-${covers[0]}`
      : `pending-cover-${tracks[0]?.id ?? "empty"}`;

  const prevCoverKeyRef = useRef<string>(coverIdentityKey);
  const animateCoverKeyRef = useRef<string | null>(null);
  if (prevCoverKeyRef.current !== coverIdentityKey) {
    animateCoverKeyRef.current = coverIdentityKey;
  }
  useEffect(() => {
    prevCoverKeyRef.current = coverIdentityKey;
  }, [coverIdentityKey]);
  const shouldAnimateCover = animateCoverKeyRef.current === coverIdentityKey;
  const isDark = useResolvedTheme() === "dark";

  return (
    <div className="w-16 h-16 rounded-[14px] shadow-[0_8px_18px_-4px_rgba(15,23,42,0.12)] dark:shadow-[0_8px_18px_-4px_rgba(0,0,0,0.45)] shrink-0 border border-slate-900/[0.11] dark:border-white/[0.12] relative overflow-hidden bg-slate-100 dark:bg-white/[0.06]">
      <AnimatePresence mode="wait" initial={false}>
        <CoverSlideUpLayer key={coverIdentityKey} shouldAnimate={shouldAnimateCover}>
          {covers.length >= 4 ? (
            <div className="w-full h-full grid grid-cols-2 grid-rows-2">
              {covers.slice(0, 4).map((c, i) => (
                <div key={i} className="w-full h-full overflow-hidden">
                  <img
                    src={c}
                    alt=""
                    className="w-full h-full object-cover"
                    style={{
                      transform: buildCoverImgTransform(crops[i]),
                      backfaceVisibility: "hidden",
                    }}
                  />
                </div>
              ))}
            </div>
          ) : covers.length > 0 ? (
            <div className="w-full h-full flex items-center justify-center overflow-hidden">
              <img
                src={covers[0]}
                alt=""
                className="w-full h-full object-cover"
                style={{
                  transform: buildCoverImgTransform(crops[0]),
                  backfaceVisibility: "hidden",
                }}
              />
            </div>
          ) : (
            <div className="w-full h-full bg-slate-100 dark:bg-white/[0.06]">
              <div
                style={{
                  background: isDark
                    ? "linear-gradient(135deg, hsla(var(--ambient-hue, 38), calc(35% * var(--ambient-sat, 1)), 22%, 0.90) 0%, hsla(var(--ambient-hue, 38), calc(45% * var(--ambient-sat, 1)), 15%, 0.85) 100%)"
                    : "linear-gradient(135deg, hsla(var(--ambient-hue, 38), calc(35% * var(--ambient-sat, 1)), 95%, 0.95) 0%, hsla(var(--ambient-hue, 38), calc(45% * var(--ambient-sat, 1)), 90%, 0.8) 100%)",
                }}
                className="w-full h-full flex items-center justify-center"
              >
                <div
                  style={{ color: "var(--ambient-accent, #D97706)" }}
                  className="flex items-center justify-center gap-[3.5px] opacity-75"
                >
                  <span
                    style={{ background: "currentColor" }}
                    className="w-[3px] h-3.5 rounded-full inline-block opacity-75"
                  />
                  <span
                    style={{ background: "currentColor" }}
                    className="w-[3px] h-6 rounded-full inline-block"
                  />
                  <span
                    style={{ background: "currentColor" }}
                    className="w-[3px] h-[18px] rounded-full inline-block opacity-90"
                  />
                  <span
                    style={{ background: "currentColor" }}
                    className="w-[3px] h-2.5 rounded-full inline-block opacity-60"
                  />
                </div>
              </div>
            </div>
          )}
        </CoverSlideUpLayer>
      </AnimatePresence>
    </div>
  );
});
