import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from "react";
import { motion, AnimatePresence, useMotionValue, animate } from "framer-motion";
import { invoke } from "@tauri-apps/api/core";
import { useLibraryStore } from "../../stores/useLibraryStore";
import { usePlayerStore } from "../../stores/usePlayerStore";
import { toast } from "../../stores/useToastStore";
import { Track, Playlist } from "../../types/library";
import {
  LibraryBaseOrder,
  LibraryViewSortState,
  LibraryVisualSortField,
  SortDirection,
} from "../../types/settings";
import { UnifiedStageModal, useModalEntered } from "./UnifiedStageModal";
import { LibraryHeaderControls } from "./LibraryHeaderControls";
import {
  getBaseOrderLabel,
  getViewSortState,
  isSortableCategory,
  matchesTrackSearch,
  sortTracksForView,
} from "../../utils/trackSort";
import {
  localizeTrackMetaField,
  translate,
  useTranslation,
} from "../../i18n";
import {
  analyzeCoverCrop,
  CoverCropResult,
  getCachedCoverCrop,
  getCoverCropTransform,
} from "../../utils/coverEdgeAnalyzer";
import {
  getCachedTrackCover,
  setCachedTrackCover,
  hasCachedTrackCover,
  fetchAndCacheTrackCover,
  toThumbCoverUrl,
} from "../../utils/coverCache";
import { useFixedRowVirtualizer } from "../../utils/useFixedRowVirtualizer";
import { QuartzContextMenu, ContextMenuItem } from "../common/QuartzContextMenu";
import { ScrollFadeText } from "../common/ScrollFadeText";
import { FeatheredSweepText } from "../common/FeatheredSweepText";
import { useResolvedTheme } from "../../utils/theme";
import {
  BatchAddCandidateRows,
  BatchAddFilterDrawer,
  PickerFilterType,
} from "./BatchAddTracksPopover";

// 仅在软件运行期内存保留关闭面板前的最后列表与侧边栏滚动位置；面板内切分类或软件彻底重启后重置回顶部
let sessionLastLibraryView: { key: string; scrollTop: number } | null = null;
let sessionLibrarySidebarScrollTop = 0;

interface LibraryPanelProps {
  isOpen?: boolean;
  headless?: boolean;
  onClose: (collapseTarget?: "dock" | "cover") => void;
  openedFromTooltip?: boolean;
  getCollapseTarget?: () => "dock" | "cover";
  shouldRestoreHoverOnDockExit?: () => boolean;
  onRestoreTooltipInstant?: (id: "eq" | "library" | "settings", text: string) => void;
}

// 返回分类在侧边栏中的垂直序数，用于计算切换位移方向
function getCategoryOrder(cat: string, playlists: Playlist[]): number {
  if (cat === "all") return 0;
  if (cat === "favorites") return 1;
  if (cat === "queue") return 2;
  if (cat === "recent") return 3;
  if (cat.startsWith("playlist-")) {
    const id = parseInt(cat.replace("playlist-", ""), 10);
    const idx = playlists.findIndex((p) => p.id === id);
    return 4 + (idx >= 0 ? idx : 0);
  }
  return 0;
}

// 全部歌曲、我的收藏、播放列表、最近播放与自建歌单共用顶部信息栏与集合视图，互切时保持外框锚点稳定并执行两段式错峰过渡
function isCollectionCategory(cat: string): boolean {
  return (
    cat === "all" ||
    cat === "favorites" ||
    cat === "queue" ||
    cat === "recent" ||
    cat.startsWith("playlist-")
  );
}

// 仿 Windows 11 设置切页动效参数：旧列表原地 80ms 加速淡出，新列表整块从下方 96px 处 280ms 刚体上浮到位
const COLLECTION_EXIT_MS = 80;
const COLLECTION_ENTER_SEC = 0.28;
const COLLECTION_OPACITY_SEC = 0.06;
const COLLECTION_ENTER_OFFSET_Y = 96;
const COLLECTION_EXIT_EASE = [0.4, 0, 1, 1] as const;
const COLLECTION_ENTER_EASE = [0.1, 0.9, 0.2, 1] as const;

interface CollectionHeaderMeta {
  headerKind: "all" | "favorites" | "queue" | "recent" | "playlist";
  headerViewId: string;
  headerCoverTracks: Track[];
  headerTitle: string;
  headerSubtitle: string;
  playlist: Playlist | null;
  hasActionTracks: boolean;
  hasVisibleRows: boolean;
}

function resolveCollectionHeaderMeta(
  category: string,
  allTracks: Track[],
  playlists: Playlist[],
  playbackQueue: Track[],
  recentTracks: Track[],
  playlistTracksMap: Record<number, Track[]>,
  searchQuery: string,
  locale?: string
): CollectionHeaderMeta | null {
  const q = searchQuery.trim().toLowerCase();
  const hasVisibleMatch = (list: Track[]) => {
    if (list.length === 0) return false;
    if (!q) return true;
    return list.some((t) => matchesTrackSearch(t, q));
  };

  if (category === "all") {
    const totalDuration = allTracks.reduce((acc, t) => acc + t.duration_ms, 0);
    return {
      headerKind: "all",
      headerViewId: "all",
      headerCoverTracks: allTracks,
      headerTitle: translate("library.categories.all", undefined, locale),
      headerSubtitle:
        allTracks.length > 0
          ? translate(
              "library.subtitleWithDuration",
              { count: allTracks.length, duration: formatTotalDuration(totalDuration, locale) },
              locale
            )
          : translate("library.subtitleTrackCount", { count: 0 }, locale),
      playlist: null,
      hasActionTracks: allTracks.length > 0,
      hasVisibleRows: hasVisibleMatch(allTracks),
    };
  }

  if (category === "favorites") {
    const favTracks = allTracks.filter((t) => t.is_favorite);
    const totalDuration = favTracks.reduce((acc, t) => acc + t.duration_ms, 0);
    return {
      headerKind: "favorites",
      headerViewId: "favorites",
      headerCoverTracks: favTracks,
      headerTitle: translate("library.categories.favorites", undefined, locale),
      headerSubtitle:
        favTracks.length > 0
          ? translate(
              "library.subtitleWithDuration",
              { count: favTracks.length, duration: formatTotalDuration(totalDuration, locale) },
              locale
            )
          : translate("library.subtitleTrackCount", { count: 0 }, locale),
      playlist: null,
      hasActionTracks: favTracks.length > 0,
      hasVisibleRows: hasVisibleMatch(favTracks),
    };
  }

  if (category === "queue") {
    const totalDuration = playbackQueue.reduce((acc, t) => acc + t.duration_ms, 0);
    return {
      headerKind: "queue",
      headerViewId: "queue",
      headerCoverTracks: playbackQueue,
      headerTitle: translate("library.categories.queue", undefined, locale),
      headerSubtitle:
        playbackQueue.length > 0
          ? translate(
              "library.subtitleWithDuration",
              { count: playbackQueue.length, duration: formatTotalDuration(totalDuration, locale) },
              locale
            )
          : translate("library.subtitleTrackCount", { count: 0 }, locale),
      playlist: null,
      hasActionTracks: playbackQueue.length > 0,
      hasVisibleRows: hasVisibleMatch(playbackQueue),
    };
  }

  if (category === "recent") {
    const totalDuration = recentTracks.reduce((acc, t) => acc + t.duration_ms, 0);
    return {
      headerKind: "recent",
      headerViewId: "recent",
      headerCoverTracks: recentTracks,
      headerTitle: translate("library.categories.recent", undefined, locale),
      headerSubtitle:
        recentTracks.length > 0
          ? translate(
              "library.subtitleWithDuration",
              { count: recentTracks.length, duration: formatTotalDuration(totalDuration, locale) },
              locale
            )
          : translate("library.subtitleTrackCount", { count: 0 }, locale),
      playlist: null,
      hasActionTracks: recentTracks.length > 0,
      hasVisibleRows: hasVisibleMatch(recentTracks),
    };
  }

  if (category.startsWith("playlist-")) {
    const plId = parseInt(category.replace("playlist-", ""), 10);
    const pl = playlists.find((p) => p.id === plId) || null;
    if (!pl) return null;
    const plTracks = pl.track_count === 0 ? EMPTY_TRACKS : playlistTracksMap[pl.id] ?? EMPTY_TRACKS;
    const totalDuration = plTracks.reduce((acc, t) => acc + t.duration_ms, 0);
    return {
      headerKind: "playlist",
      headerViewId: `playlist-${pl.id}`,
      headerCoverTracks: plTracks,
      headerTitle: pl.name,
      headerSubtitle:
        plTracks.length > 0
          ? translate(
              "library.subtitleWithDuration",
              { count: pl.track_count, duration: formatTotalDuration(totalDuration, locale) },
              locale
            )
          : translate("library.subtitleTrackCount", { count: pl.track_count }, locale),
      playlist: pl,
      hasActionTracks: plTracks.length > 0,
      hasVisibleRows: hasVisibleMatch(plTracks),
    };
  }

  return null;
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
}

function formatTotalDuration(ms: number, locale?: string): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return translate("library.durationHoursMinutes", { hours, minutes }, locale);
  }
  return translate("library.durationMinutesSeconds", { minutes, seconds }, locale);
}

const DEFAULT_COVER_CROP: CoverCropResult = {
  hasWhiteBorder: false,
  scale: 1.0,
  offsetXPercent: 0,
  offsetYPercent: 0,
};

const TrackCoverThumb: React.FC<{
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
    analyzeCoverCrop(effectiveCover, 1.0, "normal").then((res) => {
      if (isMounted) {
        setCropResult(res);
      }
    });
    return () => {
      isMounted = false;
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

// 同步提取已缓存的歌单封面，并返回是否无需再走异步 IPC 扫描
function getInitialPlaylistCovers(
  tracks: Track[],
  currentTrackId?: number | null,
  currentCoverUrl?: string | null
): { covers: string[]; crops: CoverCropResult[]; isComplete: boolean } {
  if (!tracks || tracks.length === 0) {
    return { covers: [], crops: [], isComplete: true };
  }

  const found: string[] = [];
  let hasUncachedTrack = false;

  for (const t of tracks) {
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
  // 仅当已凑满 4 张不同封面，或已检查完歌单所有曲目且无未缓存项，且目标裁切参数全部命中时，才跳过异步扫描
  const isComplete =
    allTargetCropsCached &&
    (found.length >= 4 || (!hasUncachedTrack && (found.length >= 1 || tracks.length > 0)));

  return { covers: found, crops, isComplete };
}

const COVER_ENTER_DELAY_SEC = 0.06;
const COVER_ENTER_DURATION_SEC = 0.28;
const COVER_ENTER_OPACITY_SEC = 0.11;
const COVER_EXIT_DURATION_SEC = 0.24;
const COVER_ENTER_OFFSET_Y = 28;
const COVER_EXIT_OFFSET_Y = -8;
const COVER_EASE = [0.1, 0.9, 0.2, 1] as const;

// 歌单封面垂直景深上浮切换层：与 Win11 列表同源的 [0.1, 0.9, 0.2, 1] 曲线与自下而上动势；
// 旧封面在底层轻退微缩托底至新封面完全盖严，全程纯 GPU transform + opacity，零灰底闪烁与遮罩重绘
const CoverSlideUpLayer: React.FC<{
  shouldAnimate: boolean;
  children: React.ReactNode;
}> = ({ shouldAnimate, children }) => {
  const [animateOnMount] = useState(() => shouldAnimate);

  return (
    <motion.div
      initial={
        animateOnMount
          ? { opacity: 0, y: COVER_ENTER_OFFSET_Y, scale: 0.94, zIndex: 10 }
          : false
      }
      animate={{
        opacity: 1,
        y: 0,
        scale: 1,
        zIndex: 10,
        transition: animateOnMount
          ? {
              y: {
                delay: COVER_ENTER_DELAY_SEC,
                duration: COVER_ENTER_DURATION_SEC,
                ease: COVER_EASE,
              },
              scale: {
                delay: COVER_ENTER_DELAY_SEC,
                duration: COVER_ENTER_DURATION_SEC,
                ease: COVER_EASE,
              },
              opacity: {
                delay: COVER_ENTER_DELAY_SEC,
                duration: COVER_ENTER_OPACITY_SEC,
                ease: "easeOut",
              },
            }
          : { duration: 0 },
      }}
      exit={{
        opacity: 0,
        y: COVER_EXIT_OFFSET_Y,
        scale: 0.93,
        zIndex: 0,
        transition: {
          y: { duration: COVER_EXIT_DURATION_SEC, ease: COVER_EASE },
          scale: { duration: COVER_EXIT_DURATION_SEC, ease: COVER_EASE },
          opacity: { duration: COVER_EXIT_DURATION_SEC, ease: [0.4, 0, 1, 1] },
        },
      }}
      transformTemplate={keepGpuTransformTemplate}
      className="absolute inset-0 w-full h-full transform-gpu rounded-[inherit] overflow-hidden"
    >
      {children}
    </motion.div>
  );
};

// 表头第一列 # ↔ 复选框四线同源 SVG 拓扑变形路径（20×20 坐标系，中心 (10,10)，外框 15×15px / rx=4.5px）
const HEADER_COL1_PATHS = {
  hash: {
    top: "M 5.8 8.25 C 6.4 8.25 6.8 8.25 7.4 8.25 L 12.6 8.25 C 13.2 8.25 13.6 8.25 14.2 8.25",
    bottom: "M 5.5 11.75 C 6.1 11.75 6.5 11.75 7.1 11.75 L 12.3 11.75 C 12.9 11.75 13.3 11.75 13.9 11.75",
    left: "M 8.75 5.5 L 7.75 14.5",
    right: "M 12.25 5.5 L 11.25 14.5",
  },
  checkbox: {
    top: "M 3 7 C 3 4.79 4.79 3 7 3 L 13 3 C 15.21 3 17 4.79 17 7",
    bottom: "M 3 13 C 3 15.21 4.79 17 7 17 L 13 17 C 15.21 17 17 15.21 17 13",
    left: "M 3 7 L 3 13",
    right: "M 17 7 L 17 13",
  },
} as const;

const MORPH_LINE_TRANSITION = {
  duration: 0.24,
  ease: [0.22, 1, 0.36, 1] as const,
};

const SORT_ARROW_SPRING = {
  type: "spring" as const,
  stiffness: 440,
  damping: 24,
  mass: 0.75,
};

const SORT_ARROW_AXIS_SPRING = {
  type: "spring" as const,
  stiffness: 460,
  damping: 30,
  mass: 0.65,
};

/**
 * 表头排序方向指示器：
 * 全状态统一采用同源竖轴 3 基元（↕ / ↑ / ↓）与主题动态色（--ambient-accent）：
 * - 未排序悬浮：上下双尖角同时展开（48% 动态主题色）提示可排序；
 * - 升序 / 降序 / 恢复默认：统一通过上、下尖角沿竖杆中轴收放与透明度切换完成过渡，文字与竖杆保持静止。
 */
const AnimatedSortArrow: React.FC<{
  direction: SortDirection | null;
  isHovered: boolean;
}> = ({ direction, isHovered }) => {
  const isVisible = direction !== null || isHovered;
  const showTop = direction === null || direction === "asc";
  const showBottom = direction === null || direction === "desc";
  const targetOpacity = direction !== null ? 1 : 0.48;

  return (
    <AnimatePresence initial={false}>
      {isVisible && (
        <motion.span
          key="sort-indicator"
          initial={{ opacity: 0, scale: 0.68 }}
          animate={{
            opacity: targetOpacity,
            scale: 1,
            transition: {
              opacity: { duration: 0.16, ease: [0.22, 1, 0.36, 1] },
              scale: SORT_ARROW_AXIS_SPRING,
            },
          }}
          exit={{
            opacity: 0,
            scale: 0.68,
            transition: { duration: 0.14, ease: [0.4, 0, 0.2, 1] },
          }}
          style={{ color: "var(--ambient-accent, #D97706)" }}
          className="relative inline-flex items-center justify-center w-3 h-3 shrink-0 transform-gpu pointer-events-none"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="overflow-visible"
          >
            {/* 居中定轴竖杆：三态共用，切换期间稳固锚定 */}
            <line x1="12" y1="5" x2="12" y2="19" />

            {/* 上尖角：降序时沿竖杆向中心收拢淡出，双向 / 升序时展开 */}
            <motion.g
              initial={false}
              animate={{
                opacity: showTop ? 1 : 0,
                y: showTop ? 0 : 3.5,
                scale: showTop ? 1 : 0.58,
              }}
              transition={{
                opacity: { duration: 0.14, ease: [0.22, 1, 0.36, 1] },
                y: SORT_ARROW_AXIS_SPRING,
                scale: SORT_ARROW_AXIS_SPRING,
              }}
              style={{ transformBox: "view-box", transformOrigin: "12px 7px" }}
            >
              <polyline points="7.5 9.5 12 5 16.5 9.5" />
            </motion.g>

            {/* 下尖角：升序时沿竖杆向中心收拢淡出，双向 / 降序时展开 */}
            <motion.g
              initial={false}
              animate={{
                opacity: showBottom ? 1 : 0,
                y: showBottom ? 0 : -3.5,
                scale: showBottom ? 1 : 0.58,
              }}
              transition={{
                opacity: { duration: 0.14, ease: [0.22, 1, 0.36, 1] },
                y: SORT_ARROW_AXIS_SPRING,
                scale: SORT_ARROW_AXIS_SPRING,
              }}
              style={{ transformBox: "view-box", transformOrigin: "12px 17px" }}
            >
              <polyline points="7.5 14.5 12 19 16.5 14.5" />
            </motion.g>
          </svg>
        </motion.span>
      )}
    </AnimatePresence>
  );
};

/** 可排序表头列：整列触发悬浮提示双向箭头，无灰色悬浮背景框，点击时不缩放文字。 */
const SortableHeaderCell: React.FC<{
  field: LibraryVisualSortField;
  label: string;
  align: "left" | "center";
  className: string;
  direction: SortDirection | null;
  onSort: (field: LibraryVisualSortField) => void;
}> = React.memo(({ field, label, align, className, direction, onSort }) => {
  const { t } = useTranslation();
  const [isHovered, setIsHovered] = useState(false);
  const isSortedByThis = direction !== null;

  return (
    <button
      type="button"
      onClick={() => onSort(field)}
      onPointerEnter={() => setIsHovered(true)}
      onPointerLeave={() => setIsHovered(false)}
      aria-label={t("library.columns.sortBy", { label })}
      className={`${className} h-7 flex items-center gap-1 focus:outline-none hover:text-slate-800 dark:hover:text-[#F1F5F9] transition-colors duration-150 ${
        align === "center" ? "justify-center" : "justify-start"
      } ${isSortedByThis ? "text-slate-800 dark:text-[#F1F5F9]" : ""}`}
    >
      {align === "center" ? (
        <span className="relative inline-flex items-center">
          <span className="truncate">{label}</span>
          <span className="absolute left-full ml-1 top-1/2 -translate-y-1/2 flex items-center">
            <AnimatedSortArrow direction={direction} isHovered={isHovered} />
          </span>
        </span>
      ) : (
        <>
          <span className="truncate">{label}</span>
          <span className="flex items-center">
            <AnimatedSortArrow direction={direction} isHovered={isHovered} />
          </span>
        </>
      )}
    </button>
  );
});

/**
 * 表头第一列四线同源变形单元格：
 * 使用 4 条同源三次贝塞尔 SVG 路径绘制 `#` 号，切换至复选框模式时向外推开、扶正并卷曲闭合成 15×15px 圆角框；
 * 非复选框模式且当前视图支持排序时，点击 `#` 可在「按添加时间」与「按音轨序号」数据层基准排序间切换并触发 180° 弹簧旋转。
 */
const HeaderCol1MorphCell: React.FC<{
  isCheckboxActive: boolean;
  isChecked: boolean;
  isIndeterminate?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  onClick?: () => void;
  isSortable?: boolean;
  baseOrder?: LibraryBaseOrder;
  isVisualSortActive?: boolean;
  onToggleBaseOrder?: () => void;
}> = React.memo(({
  isCheckboxActive,
  isChecked,
  isIndeterminate = false,
  disabled = false,
  ariaLabel,
  onClick,
  isSortable = false,
  baseOrder = "added",
  isVisualSortActive = false,
  onToggleBaseOrder,
}) => {
  const { t } = useTranslation();
  const [isHovered, setIsHovered] = useState(false);
  const isDark = useResolvedTheme() === "dark";
  const isFilled = isCheckboxActive && (isChecked || isIndeterminate);
  const canToggleBase = !isCheckboxActive && isSortable && Boolean(onToggleBaseOrder);
  const isTrackNumberBaseline =
    !isCheckboxActive && isSortable && !isVisualSortActive && baseOrder === "track_number";
  const targetShapes = isCheckboxActive ? HEADER_COL1_PATHS.checkbox : HEADER_COL1_PATHS.hash;
  const strokeColor = isCheckboxActive
    ? isHovered && !disabled
      ? "#94A3B8"
      : isDark
        ? "rgba(255, 255, 255, 0.28)"
        : "#CBD5E1"
    : isTrackNumberBaseline
    ? "var(--ambient-accent, #D97706)"
    : canToggleBase && isHovered
    ? isDark
      ? "#F1F5F9"
      : "#0F172A"
    : isDark
      ? "#94A3B8"
      : "#64748B";

  return (
    <motion.button
      type="button"
      tabIndex={isCheckboxActive || canToggleBase ? 0 : -1}
      disabled={isCheckboxActive ? disabled : false}
      onClick={isCheckboxActive ? onClick : canToggleBase ? onToggleBaseOrder : undefined}
      onPointerEnter={() => setIsHovered(true)}
      onPointerLeave={() => setIsHovered(false)}
      whileTap={canToggleBase || (isCheckboxActive && !disabled) ? { scale: 0.84 } : undefined}
      transition={{ duration: 0.12, ease: "easeOut" }}
      aria-label={
        isCheckboxActive
          ? ariaLabel || t("library.columns.selectAll")
          : canToggleBase
          ? t("library.columns.toggleBaseOrder")
          : t("library.columns.index")
      }
      className={`relative w-6 h-6 rounded-[7px] flex items-center justify-center focus:outline-none transform-gpu ${
        isCheckboxActive
          ? "disabled:opacity-40 cursor-pointer"
          : canToggleBase
          ? "quartz-hover-surface quartz-hover-subtle cursor-pointer"
          : "pointer-events-none"
      }`}
    >
      {/* 未选中白瓷内凹底板：随四条框线围合同步显现（无自身 border，避免与 SVG 四线边框双重叠加） */}
      <motion.div
        aria-hidden="true"
        initial={false}
        animate={{
          opacity: isCheckboxActive && !isFilled ? 1 : 0,
          scale: isCheckboxActive ? 1 : 0.78,
        }}
        transition={{ duration: 0.16, delay: isCheckboxActive ? 0.04 : 0, ease: [0.22, 1, 0.36, 1] }}
        className="relative z-10 w-[15px] h-[15px] rounded-[4.5px] bg-white dark:bg-white/[0.08] shadow-[inset_0_1px_1.5px_rgba(15,23,42,0.05),0_1px_0.5px_rgba(255,255,255,0.9)] dark:shadow-[inset_0_1px_1.5px_rgba(0,0,0,0.3)] pointer-events-none transform-gpu"
      />

      {/* 四根同源 SVG 线条：# ↔ 15×15px 圆角复选框外框；切换基准排序时执行 180° 弹簧旋钮反馈 */}
      <motion.div
        aria-hidden="true"
        initial={false}
        animate={{
          rotate: !isCheckboxActive && baseOrder === "track_number" ? 180 : 0,
        }}
        transition={SORT_ARROW_SPRING}
        className="absolute inset-0 z-10 m-auto w-5 h-5 flex items-center justify-center pointer-events-none transform-gpu"
      >
        <svg
          width="20"
          height="20"
          viewBox="0 0 20 20"
          fill="none"
          style={{ color: strokeColor }}
          className="overflow-visible transition-colors duration-150"
        >
          <motion.path
            initial={false}
            animate={{
              d: targetShapes.top,
              strokeWidth: isCheckboxActive ? 1.05 : 1.45,
              opacity: isFilled ? 0 : 1,
            }}
            transition={MORPH_LINE_TRANSITION}
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <motion.path
            initial={false}
            animate={{
              d: targetShapes.bottom,
              strokeWidth: isCheckboxActive ? 1.05 : 1.45,
              opacity: isFilled ? 0 : 1,
            }}
            transition={MORPH_LINE_TRANSITION}
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <motion.path
            initial={false}
            animate={{
              d: targetShapes.left,
              strokeWidth: isCheckboxActive ? 1.05 : 1.45,
              opacity: isFilled ? 0 : 1,
            }}
            transition={MORPH_LINE_TRANSITION}
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <motion.path
            initial={false}
            animate={{
              d: targetShapes.right,
              strokeWidth: isCheckboxActive ? 1.05 : 1.45,
              opacity: isFilled ? 0 : 1,
            }}
            transition={MORPH_LINE_TRANSITION}
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </motion.div>

      {/* 勾选 / 半选实心强调态覆盖层（与列表行复选框保持 100% 一致的环境强调色材质） */}
      <motion.div
        aria-hidden="true"
        initial={false}
        animate={{
          opacity: isFilled ? 1 : 0,
          scale: isFilled ? 1 : 0.85,
        }}
        transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
        style={{
          backgroundColor: "var(--ambient-accent, #0F172A)",
          borderColor: "var(--ambient-accent, #0F172A)",
          boxShadow:
            "0 1px 2.5px var(--ambient-glow, rgba(15, 23, 42, 0.15)), inset 0 1px 0.5px rgba(255, 255, 255, 0.35)",
        }}
        className="absolute inset-0 z-10 m-auto w-[15px] h-[15px] rounded-[4.5px] border flex items-center justify-center text-white pointer-events-none transform-gpu"
      >
        {isChecked ? (
          <svg
            width="9.5"
            height="9.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="3.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <polyline points="20 6 9 17 4 12" />
          </svg>
        ) : isIndeterminate ? (
          <svg
            width="9.5"
            height="9.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="3.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
        ) : null}
      </motion.div>
    </motion.button>
  );
});

// 全宽空状态层退场变体（通过 AnimatePresence custom 实时接收是否因集合内瞬切而退场）
const emptyOverlayExitVariants = {
  exit: ({ instant }: { instant: boolean }) =>
    instant
      ? {
          opacity: 0,
          pointerEvents: "none" as const,
          transition: { duration: 0 },
        }
      : {
          opacity: 0,
          pointerEvents: "none" as const,
          transition: { duration: 0.08, ease: "easeOut" as const },
        },
};

const HeaderTrashIcon: React.FC = () => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.0"
    strokeLinecap="round"
    strokeLinejoin="round"
    className="shrink-0"
  >
    <polyline points="3 6 5 6 21 6" />
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
  </svg>
);

const HEADER_ICON_TRANSITION = {
  enter: { duration: 0.16, ease: [0.22, 1, 0.36, 1] as const },
  exit: { duration: 0.085, ease: [0.4, 0, 1, 1] as const },
};

const keepGpuTransformTemplate = (_: unknown, generated: string) =>
  generated && generated !== "none" ? `${generated} translateZ(0)` : "translateZ(0)";

function buildCoverImgTransform(crop?: CoverCropResult): string {
  const cropTransform = crop ? getCoverCropTransform(crop) : undefined;
  return cropTransform ? `${cropTransform} translateZ(0)` : "translateZ(0)";
}

// 歌单封面：>=4 张不同封面渲染 2x2 拼贴，1~3 张渲染首张有效封面，无封面渲染占位图标
const PlaylistCollageCover: React.FC<{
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
    const targetSignature = tracksSignature;

    const loadCovers = async () => {
      const found: string[] = [];
      for (const t of tracks) {
        if (found.length >= 4) break;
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
          return cached !== null ? Promise.resolve(cached) : analyzeCoverCrop(c, 1.0, "normal");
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
      <AnimatePresence initial={false}>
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
                <div className="flex items-center justify-center gap-[3.5px] text-amber-700/65 dark:text-amber-400/75">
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

const EMPTY_TRACKS: Track[] = [];

const LibrarySidebar: React.FC<{
  totalTrackCount: number;
  favoriteCount: number;
  queueCount: number;
  recentCount: number;
  playlists: Playlist[];
  activeCategory: string;
  setActiveCategory: (cat: string) => void;
  onCreatePlaylist: (name: string) => Promise<void>;
  onContextMenuPlaylist: (e: React.MouseEvent, pl: Playlist) => void;
  onContextMenuQueue: (e: React.MouseEvent) => void;
  onContextMenuRecent: (e: React.MouseEvent) => void;
  contextMenuTargetKey: string | null;
  editingPlaylistId: number | null;
  editingPlaylistName: string;
  setEditingPlaylistName: (v: string) => void;
  onSaveRename: () => void;
  onCancelRename: () => void;
}> = React.memo(({
  totalTrackCount,
  favoriteCount,
  queueCount,
  recentCount,
  playlists,
  activeCategory,
  setActiveCategory,
  onCreatePlaylist,
  onContextMenuPlaylist,
  onContextMenuQueue,
  onContextMenuRecent,
  contextMenuTargetKey,
  editingPlaylistId,
  editingPlaylistName,
  setEditingPlaylistName,
  onSaveRename,
  onCancelRename,
}) => {
  const { t } = useTranslation();
  const isModalEntered = useModalEntered();
  const [isCreating, setIsCreating] = useState(false);
  const [createName, setCreateName] = useState("");
  const [isSubmittingCreate, setIsSubmittingCreate] = useState(false);
  const createInputRef = useRef<HTMLInputElement>(null);

  const itemBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const sidebarScrollRef = useRef<HTMLDivElement>(null);
  const hasMeasuredRef = useRef(false);
  const indicatorY = useMotionValue(0);
  const indicatorHeight = useMotionValue(34);
  const activeAnimRef = useRef<{ stop: () => void } | null>(null);
  const [indicatorVisible, setIndicatorVisible] = useState(false);

  useLayoutEffect(() => {
    const el = sidebarScrollRef.current;
    if (el && sessionLibrarySidebarScrollTop > 0) {
      el.scrollTop = sessionLibrarySidebarScrollTop;
    }
  }, []);

  const registerNavRef = useCallback(
    (key: string) => (node: HTMLButtonElement | null) => {
      if (node) {
        itemBtnRefs.current.set(key, node);
      } else {
        itemBtnRefs.current.delete(key);
      }
    },
    []
  );

  useLayoutEffect(() => {
    const el = itemBtnRefs.current.get(activeCategory);
    if (!el) {
      setIndicatorVisible(false);
      return;
    }
    const nextY = el.offsetTop;
    const nextH = el.offsetHeight;

    if (!hasMeasuredRef.current || !isModalEntered) {
      hasMeasuredRef.current = true;
      activeAnimRef.current?.stop();
      activeAnimRef.current = null;
      indicatorY.set(nextY);
      indicatorHeight.set(nextH);
      setIndicatorVisible(true);
      return;
    }

    indicatorHeight.set(nextH);
    setIndicatorVisible(true);
    // 切换目标时不提前 stop()，使连续打断时平滑继承当前速度
    activeAnimRef.current = animate(indicatorY, nextY, {
      type: "spring",
      stiffness: 520,
      damping: 36,
      mass: 0.7,
    });
  }, [activeCategory, playlists, editingPlaylistId, isModalEntered, indicatorY, indicatorHeight]);

  useEffect(() => {
    return () => {
      activeAnimRef.current?.stop();
      activeAnimRef.current = null;
    };
  }, []);

  const handleStartCreate = () => {
    setIsCreating(true);
    setCreateName("");
  };

  const handleCancelCreate = () => {
    setIsCreating(false);
    setCreateName("");
  };

  const handleCommitCreate = async () => {
    const trimmed = createName.trim();
    if (!trimmed || isSubmittingCreate) {
      handleCancelCreate();
      return;
    }
    try {
      setIsSubmittingCreate(true);
      await onCreatePlaylist(trimmed);
      handleCancelCreate();
    } catch {
      // 错误由上层捕获
    } finally {
      setIsSubmittingCreate(false);
    }
  };

  return (
    <div
      style={{ background: "var(--quartz-sidebar-bg)" }}
      className="w-48 border-r border-slate-900/[0.085] dark:border-white/[0.085] shadow-[inset_-1px_0_0_rgba(255,255,255,0.75)] dark:shadow-[inset_-1px_0_0_rgba(255,255,255,0.06)] flex flex-col pt-3 px-3.5 pb-3.5 shrink-0"
    >
      <div
        ref={sidebarScrollRef}
        onScroll={(e) => {
          sessionLibrarySidebarScrollTop = e.currentTarget.scrollTop;
        }}
        className="flex-1 overflow-y-auto custom-scrollbar pr-0.5"
      >
        <div className="relative flex flex-col gap-1">
          {/* 单常驻 GPU 激活底板：基于 offsetTop 纯位移驱动，高频连点时不触发节点重建与 FLIP 测量 */}
          <motion.div
            aria-hidden="true"
            style={{
              y: indicatorY,
              height: indicatorHeight,
              opacity: indicatorVisible ? 1 : 0,
            }}
            className="pointer-events-none absolute top-0 left-0 right-0 quartz-active-tile rounded-[10px] z-0 flex items-center transform-gpu will-change-transform"
          >
            <span
              style={{
                background: "var(--ambient-accent, #D97706)",
                boxShadow: "0 0 6px var(--ambient-glow, rgba(217, 119, 6, 0.4))",
              }}
              className="w-[3px] h-3.5 rounded-full ml-1.5"
            />
          </motion.div>

          <button
            ref={registerNavRef("all")}
            type="button"
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              setActiveCategory("all");
            }}
            onClick={(e) => {
              if (e.detail === 0) {
                setActiveCategory("all");
              }
            }}
            data-hover-disabled={activeCategory === "all" ? "true" : undefined}
            className={`quartz-hover-surface relative flex items-center justify-between w-full h-[34px] pl-3 pr-2.5 rounded-[10px] text-xs focus:outline-none focus-visible:outline-none ${
              activeCategory === "all"
                ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                : "text-[#475569] dark:text-[#94A3B8] font-medium hover:text-[#0F172A] dark:hover:text-[#F1F5F9]"
            }`}
          >
            <div className="relative z-10 flex items-center gap-2.5 min-w-0 flex-1 text-left">
              <span
                style={activeCategory === "all" ? { color: "var(--ambient-accent, #D97706)" } : undefined}
                className="shrink-0 flex items-center justify-center w-4 h-4 text-slate-500 dark:text-[#94A3B8]"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" />
                </svg>
              </span>
              <span className="truncate flex-1 min-w-0">{t("library.categories.all")}</span>
            </div>
            <span className="relative z-10 min-w-[20px] text-right font-sans font-medium tabular-nums text-xs text-[#64748B] dark:text-[#94A3B8] shrink-0 ml-2">
              {totalTrackCount}
            </span>
          </button>

          <button
            ref={registerNavRef("favorites")}
            type="button"
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              setActiveCategory("favorites");
            }}
            onClick={(e) => {
              if (e.detail === 0) {
                setActiveCategory("favorites");
              }
            }}
            data-hover-disabled={activeCategory === "favorites" ? "true" : undefined}
            className={`quartz-hover-surface relative flex items-center justify-between w-full h-[34px] pl-3 pr-2.5 rounded-[10px] text-xs focus:outline-none focus-visible:outline-none ${
              activeCategory === "favorites"
                ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                : "text-[#475569] dark:text-[#94A3B8] font-medium hover:text-[#0F172A] dark:hover:text-[#F1F5F9]"
            }`}
          >
            <div className="relative z-10 flex items-center gap-2.5 min-w-0 flex-1 text-left">
              <span
                style={activeCategory === "favorites" ? { color: "var(--ambient-accent, #D97706)" } : undefined}
                className="shrink-0 flex items-center justify-center w-4 h-4 text-slate-500 dark:text-[#94A3B8]"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
                </svg>
              </span>
              <span className="truncate flex-1 min-w-0">{t("library.categories.favorites")}</span>
            </div>
            <span className="relative z-10 min-w-[20px] text-right font-sans font-medium tabular-nums text-xs text-[#64748B] dark:text-[#94A3B8] shrink-0 ml-2">
              {favoriteCount}
            </span>
          </button>

          {/* 分隔线：在 Y = 88px 处与右侧头部底边水平对齐 */}
          <div className="px-1 my-0.5">
            <div className="quartz-divider" />
          </div>

          <button
            ref={registerNavRef("queue")}
            type="button"
            data-context-menu-target="true"
            data-context-active={contextMenuTargetKey === "queue" ? "true" : undefined}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              setActiveCategory("queue");
            }}
            onClick={(e) => {
              if (e.detail === 0) {
                setActiveCategory("queue");
              }
            }}
            onContextMenu={onContextMenuQueue}
            data-hover-disabled={activeCategory === "queue" ? "true" : undefined}
            className={`quartz-hover-surface relative flex items-center justify-between w-full h-[34px] pl-3 pr-2.5 rounded-[10px] text-xs focus:outline-none focus-visible:outline-none ${
              activeCategory === "queue"
                ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                : "text-[#475569] dark:text-[#94A3B8] font-medium hover:text-[#0F172A] dark:hover:text-[#F1F5F9]"
            }`}
          >
            <div className="relative z-10 flex items-center gap-2.5 min-w-0 flex-1 text-left">
              <span
                style={activeCategory === "queue" ? { color: "var(--ambient-accent, #D97706)" } : undefined}
                className="shrink-0 flex items-center justify-center w-4 h-4 text-slate-500 dark:text-[#94A3B8]"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15V6" />
                  <path d="M18.5 18a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z" />
                  <path d="M12 12H3" />
                  <path d="M16 6H3" />
                  <path d="M12 18H3" />
                </svg>
              </span>
              <span className="truncate flex-1 min-w-0">{t("library.categories.queue")}</span>
            </div>
            <span className="relative z-10 min-w-[20px] text-right font-sans font-medium tabular-nums text-xs text-[#64748B] dark:text-[#94A3B8] shrink-0 ml-2">
              {queueCount}
            </span>
          </button>

          <button
            ref={registerNavRef("recent")}
            type="button"
            data-context-menu-target="true"
            data-context-active={contextMenuTargetKey === "recent" ? "true" : undefined}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              setActiveCategory("recent");
            }}
            onClick={(e) => {
              if (e.detail === 0) {
                setActiveCategory("recent");
              }
            }}
            onContextMenu={onContextMenuRecent}
            data-hover-disabled={activeCategory === "recent" ? "true" : undefined}
            className={`quartz-hover-surface relative flex items-center justify-between w-full h-[34px] pl-3 pr-2.5 rounded-[10px] text-xs focus:outline-none focus-visible:outline-none ${
              activeCategory === "recent"
                ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                : "text-[#475569] dark:text-[#94A3B8] font-medium hover:text-[#0F172A] dark:hover:text-[#F1F5F9]"
            }`}
          >
            <div className="relative z-10 flex items-center gap-2.5 min-w-0 flex-1 text-left">
              <span
                style={activeCategory === "recent" ? { color: "var(--ambient-accent, #D97706)" } : undefined}
                className="shrink-0 flex items-center justify-center w-4 h-4 text-slate-500 dark:text-[#94A3B8]"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="9" />
                  <polyline points="12 7 12 12 15.5 14" />
                </svg>
              </span>
              <span className="truncate flex-1 min-w-0">{t("library.categories.recent")}</span>
            </div>
            <span className="relative z-10 min-w-[20px] text-right font-sans font-medium tabular-nums text-xs text-[#64748B] dark:text-[#94A3B8] shrink-0 ml-2">
              {recentCount}
            </span>
          </button>

          <div className="px-1 my-0.5">
            <div className="quartz-divider" />
          </div>

          <div className="relative w-full h-[34px] pl-3 pr-2.5 rounded-[10px] text-xs font-semibold select-none flex items-center justify-between">
            <div
              className={`flex items-center gap-2.5 truncate text-[#475569] dark:text-[#94A3B8] transition-opacity duration-150 ${
                isCreating ? "opacity-0 pointer-events-none" : "opacity-100"
              }`}
            >
              <span className="shrink-0 flex items-center justify-center w-4 h-4 text-slate-500 dark:text-[#94A3B8]">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
                </svg>
              </span>
              <span className="truncate">{t("library.categories.playlists")}</span>
            </div>

            <button
              type="button"
              onClick={isCreating ? handleCancelCreate : handleStartCreate}
              aria-label={
                isCreating
                  ? t("library.actions.cancelNewPlaylist")
                  : t("library.actions.newPlaylist")
              }
              className="w-[22px] h-[22px] -mr-[5.5px] rounded-md quartz-hover-surface quartz-hover-subtle flex items-center justify-center text-slate-400 dark:text-[#64748B] hover:text-slate-700 dark:hover:text-[#F1F5F9] transition-colors focus:outline-none z-20 shrink-0"
            >
              <motion.svg
                animate={{ rotate: isCreating ? 45 : 0 }}
                transition={{ type: "spring", stiffness: 440, damping: 28 }}
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.0"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="relative z-10"
              >
                <line x1="12" y1="5" x2="12" y2="19" />
                <line x1="5" y1="12" x2="19" y2="12" />
              </motion.svg>
            </button>

            <AnimatePresence>
              {isCreating && (
                <motion.div
                  initial={{ opacity: 0, scaleX: 0.15 }}
                  animate={{ opacity: 1, scaleX: 1 }}
                  exit={{ opacity: 0, scaleX: 0.15 }}
                  transition={{ type: "spring", stiffness: 440, damping: 30, mass: 0.7 }}
                  style={{ transformOrigin: "calc(100% - 10px) 50%" }}
                  className="absolute inset-0 z-10 pl-3 pr-7 rounded-[10px] quartz-active-tile flex items-center"
                >
                  <span
                    style={{
                      background: "var(--ambient-accent, #D97706)",
                      boxShadow: "0 0 6px var(--ambient-glow, rgba(217, 119, 6, 0.4))",
                    }}
                    className="absolute left-1.5 top-1/2 -translate-y-1/2 w-[3px] h-3.5 rounded-full z-10 pointer-events-none"
                  />

                  <div className="flex items-center gap-2.5 flex-1 min-w-0 h-full">
                    <span
                      style={{ color: "var(--ambient-accent, #D97706)" }}
                      className="shrink-0 flex items-center justify-center w-4 h-4"
                    >
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
                      </svg>
                    </span>
                    <input
                      ref={createInputRef}
                      type="text"
                      autoFocus
                      placeholder={t("library.actions.playlistNamePlaceholder")}
                      value={createName}
                      disabled={isSubmittingCreate}
                      onChange={(e) => setCreateName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          if (e.nativeEvent.isComposing) return;
                          e.preventDefault();
                          handleCommitCreate();
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          handleCancelCreate();
                        }
                      }}
                      className="flex-1 min-w-0 bg-transparent text-xs text-slate-800 dark:text-[#F1F5F9] placeholder:text-slate-400 dark:placeholder:text-[#64748B] font-normal focus:outline-none p-0 m-0 border-0 h-full leading-normal"
                    />
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {playlists.map((pl) => {
            const catKey = `playlist-${pl.id}`;
            const isActive = activeCategory === catKey;
            const isEditing = editingPlaylistId === pl.id;

            if (isEditing) {
              return (
                <div key={pl.id} className="py-0.5">
                  <input
                    type="text"
                    autoFocus
                    value={editingPlaylistName}
                    onChange={(e) => setEditingPlaylistName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        if (e.nativeEvent.isComposing) return;
                        onSaveRename();
                      } else if (e.key === "Escape") {
                        onCancelRename();
                      }
                    }}
                    onBlur={onSaveRename}
                    className="quartz-input w-full h-[32px] text-xs px-2.5 rounded-[10px]"
                  />
                </div>
              );
            }

            return (
              <button
                key={pl.id}
                ref={registerNavRef(catKey)}
                type="button"
                data-context-menu-target="true"
                data-context-active={contextMenuTargetKey === `playlist-${pl.id}` ? "true" : undefined}
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  setActiveCategory(catKey);
                }}
                onClick={(e) => {
                  if (e.detail === 0) {
                    setActiveCategory(catKey);
                  }
                }}
                onContextMenu={(e) => onContextMenuPlaylist(e, pl)}
                data-hover-disabled={isActive ? "true" : undefined}
                className={`quartz-hover-surface relative flex items-center justify-between w-full h-[34px] pl-3 pr-2.5 rounded-[10px] text-xs focus:outline-none focus-visible:outline-none ${
                  isActive
                    ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                    : "text-[#475569] dark:text-[#94A3B8] font-medium hover:text-[#0F172A] dark:hover:text-[#F1F5F9]"
                }`}
              >
                <div className="relative z-10 flex items-center gap-2.5 min-w-0 flex-1 text-left">
                  <span
                    style={isActive ? { color: "var(--ambient-accent, #D97706)" } : undefined}
                    className="shrink-0 flex items-center justify-center w-4 h-4 text-slate-500 dark:text-[#94A3B8]"
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                      <line x1="8" y1="6" x2="21" y2="6" /><line x1="8" y1="12" x2="21" y2="12" /><line x1="8" y1="18" x2="21" y2="18" /><line x1="3" y1="6" x2="3.01" y2="6" /><line x1="3" y1="12" x2="3.01" y2="12" /><line x1="3" y1="18" x2="3.01" y2="18" />
                    </svg>
                  </span>
                  <ScrollFadeText
                    text={pl.name}
                    className="flex-1 min-w-0 text-left font-medium"
                    maskWidth={16}
                  >
                    {pl.name}
                  </ScrollFadeText>
                </div>
                <span className="relative z-10 min-w-[20px] text-right font-sans font-medium tabular-nums text-xs text-[#64748B] dark:text-[#94A3B8] shrink-0 ml-2">
                  {pl.track_count}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
});

interface LibraryTrackRowProps {
  track: Track;
  index: number;
  topPx: number;
  isCurrent: boolean;
  isPlaying: boolean;
  currentCoverUrl: string | null;
  isContextActive: boolean;
  isBatchSelectMode: boolean;
  isBatchSelected: boolean;
  onRowClick: (e: React.MouseEvent, track: Track) => void;
  onRowDoubleClick: (track: Track) => void;
  onRowContextMenu: (e: React.MouseEvent, track: Track) => void;
  onSingleClickPlay: (e: React.MouseEvent, track: Track) => void;
  onToggleCurrentTrack: (e: React.MouseEvent) => void;
  onToggleFavorite: (trackId: number) => void;
}

const LibraryTrackRow: React.FC<LibraryTrackRowProps> = React.memo(({
  track,
  index,
  topPx,
  isCurrent,
  isPlaying,
  currentCoverUrl,
  isContextActive,
  isBatchSelectMode,
  isBatchSelected,
  onRowClick,
  onRowDoubleClick,
  onRowContextMenu,
  onSingleClickPlay,
  onToggleCurrentTrack,
  onToggleFavorite,
}) => {
  const { t, locale } = useTranslation();
  const isDark = useResolvedTheme() === "dark";
  const displayTitle = localizeTrackMetaField(track.title, "title", locale);
  const displayAlbum = localizeTrackMetaField(track.album, "album", locale);
  const displayArtist = localizeTrackMetaField(track.artist, "artist", locale);
  const rowStyle: React.CSSProperties = {
    position: "absolute",
    top: `${topPx}px`,
    left: 0,
    right: 0,
    contain: "layout style paint",
    ...(isBatchSelected
      ? { background: isDark ? "rgba(255, 255, 255, 0.06)" : "rgba(15, 23, 42, 0.045)" }
      : undefined),
  };

  return (
    <div
      role="row"
      data-context-menu-target="true"
      data-hover-disabled={isCurrent ? "true" : undefined}
      data-context-active={isContextActive ? "true" : undefined}
      style={rowStyle}
      onClick={(e) => onRowClick(e, track)}
      onDoubleClick={() => onRowDoubleClick(track)}
      onContextMenu={(e) => onRowContextMenu(e, track)}
      className={`group quartz-hover-surface grid grid-cols-[32px_40px_21fr_21fr_19fr_13fr_13fr_13fr] items-center h-11 px-1 rounded-[10px] text-xs select-none border border-transparent ${
        isCurrent ? "quartz-playing-row font-medium" : ""
      }`}
    >
      <div className="relative z-10 flex items-center justify-center px-1">
        {isBatchSelectMode ? (
          <div className="flex items-center justify-center w-6 h-5 mx-auto">
            <div className="flex items-center justify-center w-5 h-5 mx-auto">
              <div
                style={
                  isBatchSelected
                    ? {
                        backgroundColor: "var(--ambient-accent, #0F172A)",
                        borderColor: "var(--ambient-accent, #0F172A)",
                        boxShadow:
                          "0 1px 2.5px var(--ambient-glow, rgba(15, 23, 42, 0.15)), inset 0 1px 0.5px rgba(255, 255, 255, 0.35)",
                      }
                    : undefined
                }
                className={`w-[15px] h-[15px] rounded-[4.5px] flex items-center justify-center border transition-colors ${
                  isBatchSelected
                    ? "border-transparent text-white"
                    : "border-slate-300/95 dark:border-white/25 group-hover:border-slate-400 dark:group-hover:border-white/40 bg-white dark:bg-white/[0.08] shadow-[inset_0_1px_1.5px_rgba(15,23,42,0.05),0_1px_0.5px_rgba(255,255,255,0.9)] dark:shadow-[inset_0_1px_1.5px_rgba(0,0,0,0.3)]"
                }`}
              >
                {isBatchSelected && (
                  <svg
                    width="9.5"
                    height="9.5"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="3.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div
            className="track-left-icon-stage"
            data-current={isCurrent ? "true" : "false"}
            data-playing={isPlaying ? "true" : "false"}
          >
            {/* 1. 默认数字序号层 */}
            <span className="track-left-icon-layer is-index text-slate-400 dark:text-[#64748B] font-mono font-medium tabular-nums text-[11px]">
              {index + 1}
            </span>

            {/* 2. 当前曲目声波三竖线层（仅在播放中运行 GPU scaleY 关键帧） */}
            <div className="track-left-icon-layer is-eq" aria-hidden="true">
              <div className="flex items-end justify-center gap-[2px] h-3.5 w-3.5">
                <span className="track-eq-bar is-bar-1" />
                <span className="track-eq-bar is-bar-2" />
                <span className="track-eq-bar is-bar-3" />
              </div>
            </div>

            {/* 3. 悬浮/右键激活交互按钮：承载播放三角形与暂停双竖线错峰切换（与声波柱统一接入 --ambient-accent） */}
            <button
              type="button"
              onClick={isCurrent ? onToggleCurrentTrack : (e) => onSingleClickPlay(e, track)}
              aria-label={isCurrent && isPlaying ? t("library.actions.pause") : t("library.actions.play")}
              className="track-left-icon-btn"
            >
              <span className="track-left-icon-layer is-play">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" stroke="none">
                  <polygon points="6 4 20 12 6 20 6 4" />
                </svg>
              </span>
              <span className="track-left-icon-layer is-pause">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor">
                  <rect x="6" y="4" width="4" height="16" rx="1" />
                  <rect x="14" y="4" width="4" height="16" rx="1" />
                </svg>
              </span>
            </button>
          </div>
        )}
      </div>

      <div className="relative z-10 flex items-center justify-center px-1">
        <TrackCoverThumb
          trackId={track.id}
          isCurrent={isCurrent}
          currentCoverUrl={currentCoverUrl}
        />
      </div>

      <div className="relative z-10 px-3 flex items-center gap-1.5 min-w-0 overflow-hidden text-left">
        <ScrollFadeText
          text={displayTitle}
          className={`min-w-0 text-[13px] leading-tight flex-1 ${
            isCurrent || isContextActive
              ? "font-semibold text-slate-900 dark:text-[#F8FAFC]"
              : "font-medium text-slate-700 dark:text-[#CBD5E1] group-hover:text-slate-900 dark:group-hover:text-[#F8FAFC]"
          }`}
        >
          {displayTitle}
        </ScrollFadeText>
        {track.cue_sheet_path && (
          <span className="quartz-badge text-[8px] px-1 py-[1.5px] rounded-[4px] text-slate-600 dark:text-[#94A3B8] font-sans font-bold tracking-wider shrink-0 leading-none">
            CUE
          </span>
        )}
      </div>

      <div className="relative z-10 px-3 text-left min-w-0 overflow-hidden">
        <ScrollFadeText text={displayAlbum} className="text-slate-500 dark:text-[#94A3B8] text-xs w-full">
          {displayAlbum}
        </ScrollFadeText>
      </div>

      <div className="relative z-10 px-3 text-left min-w-0 overflow-hidden">
        <ScrollFadeText text={displayArtist} className="text-slate-600 dark:text-[#CBD5E1] text-xs w-full">
          {displayArtist}
        </ScrollFadeText>
      </div>

      <div
        className={`relative z-10 px-1 text-center font-sans font-medium tabular-nums text-[11px] whitespace-nowrap overflow-hidden ${
          isCurrent || isContextActive ? "text-slate-600 dark:text-[#CBD5E1]" : "text-slate-500 dark:text-[#94A3B8]"
        }`}
      >
        {formatDuration(track.duration_ms)}
      </div>

      <div className="relative z-10 px-1 flex items-center justify-center">
        <motion.button
          type="button"
          whileTap={{ scale: 0.8 }}
          onClick={(e) => {
            e.stopPropagation();
            onToggleFavorite(track.id);
          }}
          className={`w-6 h-6 rounded-full flex items-center justify-center transition-colors mx-auto ${
            track.is_favorite
              ? "text-[#EF4444]"
              : isContextActive
              ? "text-slate-500 dark:text-[#94A3B8]"
              : "text-slate-400/80 dark:text-[#64748B] hover:text-slate-600 dark:hover:text-[#CBD5E1]"
          }`}
        >
          <svg
            viewBox="0 0 24 24"
            fill={track.is_favorite ? "currentColor" : "none"}
            stroke="currentColor"
            strokeWidth="2"
            className="w-3.5 h-3.5"
          >
            <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" />
          </svg>
        </motion.button>
      </div>

      <div className="relative z-10 px-1 flex items-center justify-center">
        <span
          style={
            isCurrent
              ? {
                  background: isDark
                    ? "hsla(var(--ambient-hue, 38), calc(45% * var(--ambient-sat, 1)), 28%, 0.45)"
                    : "hsla(var(--ambient-hue, 38), calc(45% * var(--ambient-sat, 1)), 92%, 0.8)",
                  color: "var(--ambient-accent, #B45309)",
                }
              : isContextActive
              ? {
                  background: isDark ? "rgba(255, 255, 255, 0.10)" : "rgba(15, 23, 42, 0.08)",
                  color: isDark ? "#E2E8F0" : "#334155",
                }
              : {
                  background: isDark ? "rgba(255, 255, 255, 0.05)" : "rgba(15, 23, 42, 0.04)",
                  color: isDark ? "#94A3B8" : "#64748B",
                }
          }
          className="inline-flex items-center justify-center px-1.5 py-0.5 rounded-md border border-slate-900/[0.09] dark:border-white/[0.10] font-sans font-bold uppercase tracking-wider text-[9.5px] leading-none transition-colors"
        >
          {track.format}
        </span>
      </div>
    </div>
  );
});

/** 音乐库与歌单管理面板（含全部歌曲、收藏、自建歌单、批量挑选添加及批量多选操作）。 */
export const LibraryPanel: React.FC<LibraryPanelProps> = ({
  headless = false,
  onClose,
  openedFromTooltip,
  getCollapseTarget,
  shouldRestoreHoverOnDockExit,
  onRestoreTooltipInstant,
}) => {
  // 细粒度订阅 Store 字段，避免 currentLyrics / switchSeq 等无关更新引发整面板重渲染
  const tracks = useLibraryStore((s) => s.tracks);
  const recentTracks = useLibraryStore((s) => s.recentTracks);
  const playbackQueue = useLibraryStore((s) => s.playbackQueue);
  const playMode = useLibraryStore((s) => s.playMode);
  const playlists = useLibraryStore((s) => s.playlists);
  const playlistTracksMap = useLibraryStore((s) => s.playlistTracksMap);
  const activeCategory = useLibraryStore((s) => s.activeCategory);
  const searchQuery = useLibraryStore((s) => s.searchQuery);
  const librarySort = useLibraryStore((s) => s.librarySort);
  const isLoading = useLibraryStore((s) => s.isLoading);
  const currentTrack = useLibraryStore((s) => s.currentTrack);
  const currentCoverUrl = useLibraryStore((s) => s.currentCoverUrl);
  const fetchTracks = useLibraryStore((s) => s.fetchTracks);
  const fetchRecentTracks = useLibraryStore((s) => s.fetchRecentTracks);
  const removeRecentTracks = useLibraryStore((s) => s.removeRecentTracks);
  const clearRecentTracks = useLibraryStore((s) => s.clearRecentTracks);
  const fetchPlaylists = useLibraryStore((s) => s.fetchPlaylists);
  const fetchPlaylistTracks = useLibraryStore((s) => s.fetchPlaylistTracks);
  const toggleFavorite = useLibraryStore((s) => s.toggleFavorite);
  const batchSetFavorites = useLibraryStore((s) => s.batchSetFavorites);
  const scanFolder = useLibraryStore((s) => s.scanFolder);
  const createPlaylist = useLibraryStore((s) => s.createPlaylist);
  const deletePlaylist = useLibraryStore((s) => s.deletePlaylist);
  const renamePlaylist = useLibraryStore((s) => s.renamePlaylist);
  const addTracksToPlaylist = useLibraryStore((s) => s.addTracksToPlaylist);
  const removeTrackFromPlaylist = useLibraryStore((s) => s.removeTrackFromPlaylist);
  const removeTracksFromPlaylist = useLibraryStore((s) => s.removeTracksFromPlaylist);
  const clearPlaylist = useLibraryStore((s) => s.clearPlaylist);
  const playPlaylist = useLibraryStore((s) => s.playPlaylist);
  const playTrack = useLibraryStore((s) => s.playTrack);
  const insertNextInQueue = useLibraryStore((s) => s.insertNextInQueue);
  const appendTracksToQueue = useLibraryStore((s) => s.appendTracksToQueue);
  const removeTracksFromQueue = useLibraryStore((s) => s.removeTracksFromQueue);
  const clearQueue = useLibraryStore((s) => s.clearQueue);
  const setPlayMode = useLibraryStore((s) => s.setPlayMode);
  const toggleBaseOrderForCategory = useLibraryStore((s) => s.toggleBaseOrderForCategory);
  const cycleVisualSortForCategory = useLibraryStore((s) => s.cycleVisualSortForCategory);
  const setActiveCategory = useLibraryStore((s) => s.setActiveCategory);

  const { t, locale, formatBackendMessage } = useTranslation();
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const togglePlay = usePlayerStore((s) => s.togglePlay);
  const isDark = useResolvedTheme() === "dark";

  const favoriteTracks = useMemo(
    () => tracks.filter((t) => t.is_favorite),
    [tracks]
  );
  const favoriteCount = favoriteTracks.length;

  const [isAddingFolder, setIsAddingFolder] = useState(false);
  const handleAddFolderToLibrary = useCallback(async () => {
    if (isAddingFolder) return;
    try {
      setIsAddingFolder(true);
      const selected = await invoke<string | null>("pick_folder");
      if (selected) {
        const toastId = toast.loading(t("library.toast.scanningFolder"));
        try {
          const count = await scanFolder(selected);
          toast.update(toastId, t("library.toast.scannedTracks", { count }), "success");
        } catch {
          toast.update(toastId, t("library.toast.scanFailed"), "error");
        }
      }
    } catch {
      toast.error(t("library.toast.pickFolderFailed"));
    } finally {
      setIsAddingFolder(false);
    }
  }, [isAddingFolder, scanFolder, t]);

  const [editingPlaylistId, setEditingPlaylistId] = useState<number | null>(null);
  const [editingPlaylistName, setEditingPlaylistName] = useState("");

  const [isBatchPickerOpen, setIsBatchPickerOpen] = useState(false);
  const [renderedCandidateView, setRenderedCandidateView] = useState(false);
  const [pickerHasDrawer, setPickerHasDrawer] = useState(false);
  const [frozenPickerCandidates, setFrozenPickerCandidates] = useState<Track[] | null>(null);
  const [batchSelectedIds, setBatchSelectedIds] = useState<Set<number>>(new Set());
  const [pickerSearch, setPickerSearch] = useState("");
  const [pickerFilterType, setPickerFilterType] = useState<PickerFilterType>("all");
  const [visualPickerFilterType, setVisualPickerFilterType] = useState<PickerFilterType>("all");

  // 区分面板首次挂载与面板内局部状态切换：首次挂载由外层 UnifiedStageModal 统一驱动方向转场，内部禁止叠播位移/淡入动画
  const isMountedRef = useRef(false);
  useEffect(() => {
    isMountedRef.current = true;
  }, []);

  const [visualCategory, setVisualCategory] = useState<string>(activeCategory);
  const [transitionState, setTransitionState] = useState<{
    x: number;
    y: number;
    instant: boolean;
  }>({
    x: 0,
    y: 0,
    instant: false,
  });

  // 列表/空态两段式清场与 Win11 刚体上浮入场 MotionValue 控制器
  const listBodyOpacityMv = useMotionValue(1);
  const listBodyYMv = useMotionValue(0);
  const tableHeaderOpacityMv = useMotionValue(1);

  const [frozenSortState, setFrozenSortState] = useState<LibraryViewSortState | null>(null);
  const frozenSortStateRef = useRef<LibraryViewSortState | null>(null);
  frozenSortStateRef.current = frozenSortState;
  const [frozenQueueTracks, setFrozenQueueTracks] = useState<Track[] | null>(null);

  type PendingSwapAction =
    | { type: "category"; target: string }
    | { type: "picker-open" }
    | { type: "picker-close" }
    | { type: "picker-filter"; target: PickerFilterType }
    | { type: "sort" }
    | { type: "queue-refresh" };

  const collectionPhaseRef = useRef<"idle" | "exiting" | "entering">("idle");
  const pendingSwapActionRef = useRef<PendingSwapAction | null>(null);
  const expectedTimerCommitRef = useRef<string | null>(null);
  const collectionSwapTimerRef = useRef<number | null>(null);
  const collectionEnterTokenRef = useRef<number>(0);
  const handledEnterTokenRef = useRef<number>(0);
  const enterDelaySecRef = useRef<number>(0);
  const [collectionEnterSeq, setCollectionEnterSeq] = useState<number>(0);
  const animateTableHeaderOnEnterRef = useRef<boolean>(false);
  const prevExitHadTableHeaderRef = useRef<boolean>(false);
  const collectionMotionCtrlsRef = useRef<Array<{ stop: () => void }>>([]);

  const stopCollectionAnimations = useCallback(() => {
    for (const ctrl of collectionMotionCtrlsRef.current) {
      ctrl.stop();
    }
    collectionMotionCtrlsRef.current = [];
  }, []);

  const clearCollectionSwapTimer = useCallback(() => {
    if (collectionSwapTimerRef.current !== null) {
      window.clearTimeout(collectionSwapTimerRef.current);
      collectionSwapTimerRef.current = null;
    }
  }, []);

  const resetCollectionMotionImmediate = useCallback(() => {
    clearCollectionSwapTimer();
    stopCollectionAnimations();
    collectionPhaseRef.current = "idle";
    pendingSwapActionRef.current = null;
    animateTableHeaderOnEnterRef.current = false;
    enterDelaySecRef.current = 0;
    setFrozenSortState(null);
    setFrozenQueueTracks(null);
    setFrozenPickerCandidates(null);
    listBodyOpacityMv.set(1);
    listBodyYMv.set(0);
    tableHeaderOpacityMv.set(1);
  }, [
    clearCollectionSwapTimer,
    stopCollectionAnimations,
    listBodyOpacityMv,
    listBodyYMv,
    tableHeaderOpacityMv,
  ]);

  const recoverCollectionToRest = useCallback(
    (durationSec = 0.14) => {
      stopCollectionAnimations();
      collectionPhaseRef.current = "idle";
      pendingSwapActionRef.current = null;
      animateTableHeaderOnEnterRef.current = false;
      enterDelaySecRef.current = 0;
      setFrozenSortState(null);
      setFrozenQueueTracks(null);
      setFrozenPickerCandidates(null);
      collectionMotionCtrlsRef.current = [
        animate(listBodyOpacityMv, 1, { duration: durationSec, ease: COLLECTION_ENTER_EASE }),
        animate(listBodyYMv, 0, { duration: durationSec, ease: COLLECTION_ENTER_EASE }),
        animate(tableHeaderOpacityMv, 1, { duration: durationSec, ease: COLLECTION_ENTER_EASE }),
      ];
    },
    [
      stopCollectionAnimations,
      listBodyOpacityMv,
      listBodyYMv,
      tableHeaderOpacityMv,
    ]
  );

  // 同步外部触发的分类变更（如删除当前歌单自动回退至 "all"）
  useEffect(() => {
    if (expectedTimerCommitRef.current === activeCategory) {
      expectedTimerCommitRef.current = null;
      return;
    }
    resetCollectionMotionImmediate();
    setIsBatchPickerOpen(false);
    setRenderedCandidateView(false);
    setPickerHasDrawer(false);
    setBatchSelectedIds(new Set());
    setPickerSearch("");
    setPickerFilterType("all");
    setVisualPickerFilterType("all");
    setVisualCategory(activeCategory);
  }, [activeCategory, resetCollectionMotionImmediate]);

  // 组件卸载时清理计时器与动画，若尚有挂起目标分类则刷盘提交给 Store
  useEffect(() => {
    return () => {
      if (collectionSwapTimerRef.current !== null) {
        window.clearTimeout(collectionSwapTimerRef.current);
        collectionSwapTimerRef.current = null;
      }
      for (const ctrl of collectionMotionCtrlsRef.current) {
        ctrl.stop();
      }
      collectionMotionCtrlsRef.current = [];
      const pending = pendingSwapActionRef.current;
      pendingSwapActionRef.current = null;
      if (
        pending?.type === "category" &&
        pending.target !== useLibraryStore.getState().activeCategory
      ) {
        useLibraryStore.getState().setActiveCategory(pending.target);
      }
    };
  }, []);

  const doesCategoryHaveVisibleRows = useCallback(
    (cat: string) =>
      Boolean(
        resolveCollectionHeaderMeta(
          cat,
          tracks,
          playlists,
          playbackQueue,
          recentTracks,
          playlistTracksMap,
          searchQuery
        )?.hasVisibleRows
      ),
    [tracks, playlists, playbackQueue, recentTracks, playlistTracksMap, searchQuery]
  );

  const doesCategoryHaveVisibleRowsFresh = useCallback((cat: string) => {
    const latest = useLibraryStore.getState();
    return Boolean(
      resolveCollectionHeaderMeta(
        cat,
        latest.tracks,
        latest.playlists,
        latest.playbackQueue,
        latest.recentTracks,
        latest.playlistTracksMap,
        latest.searchQuery
      )?.hasVisibleRows
    );
  }, []);

  const scheduleEnterSweep = useCallback(
    (animateHeader: boolean, delaySec = 0) => {
      animateTableHeaderOnEnterRef.current = animateHeader;
      enterDelaySecRef.current = delaySec;
      collectionPhaseRef.current = "entering";
      collectionEnterTokenRef.current += 1;
      setCollectionEnterSeq((s) => s + 1);
    },
    []
  );

  const startCollectionTransition = useCallback(
    (nextCategory: string, immediateCommit = false) => {
      setFrozenSortState(null);
      setTransitionState({ x: 0, y: 0, instant: true });
      setVisualCategory(nextCategory);

      if (immediateCommit) {
        clearCollectionSwapTimer();
        stopCollectionAnimations();
        setFrozenQueueTracks(null);
        const prevHasHeader = doesCategoryHaveVisibleRows(activeCategory);
        const nextHasHeader = doesCategoryHaveVisibleRows(nextCategory);
        pendingSwapActionRef.current = null;
        expectedTimerCommitRef.current = nextCategory;
        scheduleEnterSweep(!prevHasHeader && nextHasHeader);
        setActiveCategory(nextCategory);
        return;
      }

      const prevHasHeader =
        collectionPhaseRef.current === "exiting"
          ? prevExitHadTableHeaderRef.current
          : doesCategoryHaveVisibleRows(activeCategory);
      const nextHasHeader = doesCategoryHaveVisibleRows(nextCategory);

      // 退场途中高频连点：只刷新挂起目标，不重置 80ms 倒计时
      if (collectionPhaseRef.current === "exiting") {
        if (nextCategory === activeCategory && pendingSwapActionRef.current?.type === "category") {
          clearCollectionSwapTimer();
          recoverCollectionToRest(0.14);
          return;
        }
        pendingSwapActionRef.current = { type: "category", target: nextCategory };
        if (prevHasHeader && nextHasHeader) {
          tableHeaderOpacityMv.set(1);
        } else if (prevHasHeader && !nextHasHeader) {
          collectionMotionCtrlsRef.current.push(
            animate(tableHeaderOpacityMv, 0, { duration: 0.05, ease: COLLECTION_EXIT_EASE })
          );
        }
        return;
      }

      // 空闲或进场被打断：先原地快退清场，再在 opacity=0 帧提交新分类
      stopCollectionAnimations();
      setFrozenQueueTracks(null);
      prevExitHadTableHeaderRef.current = prevHasHeader;
      const currentVis = Math.max(listBodyOpacityMv.get(), 0.25);
      const exitMs =
        collectionPhaseRef.current === "entering"
          ? Math.max(30, Math.round(COLLECTION_EXIT_MS * Math.min(1, currentVis)))
          : COLLECTION_EXIT_MS;
      const exitSec = exitMs / 1000;

      collectionPhaseRef.current = "exiting";
      pendingSwapActionRef.current = { type: "category", target: nextCategory };

      const ctrls: Array<{ stop: () => void }> = [
        animate(listBodyOpacityMv, 0, {
          duration: exitSec,
          ease: COLLECTION_EXIT_EASE,
        }),
      ];

      if (prevHasHeader && !nextHasHeader) {
        ctrls.push(
          animate(tableHeaderOpacityMv, 0, {
            duration: exitSec,
            ease: COLLECTION_EXIT_EASE,
          })
        );
      } else if (prevHasHeader && nextHasHeader) {
        tableHeaderOpacityMv.set(1);
      }
      collectionMotionCtrlsRef.current = ctrls;

      clearCollectionSwapTimer();
      collectionSwapTimerRef.current = window.setTimeout(() => {
        collectionSwapTimerRef.current = null;
        setFrozenQueueTracks(null);
        const pending = pendingSwapActionRef.current;
        pendingSwapActionRef.current = null;
        if (
          !pending ||
          pending.type !== "category" ||
          pending.target === useLibraryStore.getState().activeCategory
        ) {
          recoverCollectionToRest(0.12);
          return;
        }
        const targetHasHeader = doesCategoryHaveVisibleRows(pending.target);
        expectedTimerCommitRef.current = pending.target;
        scheduleEnterSweep(!prevExitHadTableHeaderRef.current && targetHasHeader);
        setActiveCategory(pending.target);
      }, exitMs);
    },
    [
      activeCategory,
      clearCollectionSwapTimer,
      stopCollectionAnimations,
      doesCategoryHaveVisibleRows,
      recoverCollectionToRest,
      scheduleEnterSweep,
      setActiveCategory,
      listBodyOpacityMv,
      tableHeaderOpacityMv,
    ]
  );

  // 集合切换、排序刷新或添加态列表提交后的首帧（绘制前）：复位至下方 96px 并启动 Win11 刚体上浮入场
  useLayoutEffect(() => {
    if (collectionEnterTokenRef.current === handledEnterTokenRef.current) {
      return;
    }
    handledEnterTokenRef.current = collectionEnterTokenRef.current;

    stopCollectionAnimations();

    const animateHeader = animateTableHeaderOnEnterRef.current;
    animateTableHeaderOnEnterRef.current = false;
    const enterDelay = enterDelaySecRef.current;
    enterDelaySecRef.current = 0;
    const enterToken = collectionEnterTokenRef.current;

    listBodyOpacityMv.set(0);
    listBodyYMv.set(COLLECTION_ENTER_OFFSET_Y);

    const ctrls: Array<{ stop: () => void }> = [
      animate(listBodyOpacityMv, 1, {
        duration: COLLECTION_OPACITY_SEC,
        delay: enterDelay,
        ease: "easeOut",
      }),
      animate(listBodyYMv, 0, {
        duration: COLLECTION_ENTER_SEC,
        delay: enterDelay,
        ease: COLLECTION_ENTER_EASE,
        onComplete: () => {
          if (collectionEnterTokenRef.current === enterToken && collectionPhaseRef.current === "entering") {
            collectionPhaseRef.current = "idle";
          }
        },
      }),
    ];

    if (animateHeader) {
      tableHeaderOpacityMv.set(0);
      ctrls.push(
        animate(tableHeaderOpacityMv, 1, {
          duration: 0.12,
          delay: enterDelay,
          ease: "easeOut",
        })
      );
    } else {
      tableHeaderOpacityMv.set(1);
    }

    collectionMotionCtrlsRef.current = ctrls;
  }, [
    collectionEnterSeq,
    stopCollectionAnimations,
    listBodyOpacityMv,
    listBodyYMv,
    tableHeaderOpacityMv,
  ]);

  const handleCreatePlaylistDirect = useCallback(async (name: string) => {
    try {
      const newId = await createPlaylist(name);
      toast.success(t("library.toast.playlistCreated", { name }));
      const nextCat = `playlist-${newId}`;
      if (isBatchPickerOpen || renderedCandidateView) {
        setIsBatchPickerOpen(false);
        setRenderedCandidateView(false);
        setPickerHasDrawer(false);
        setFrozenPickerCandidates(null);
        setBatchSelectedIds(new Set());
        setPickerSearch("");
        setPickerFilterType("all");
        setVisualPickerFilterType("all");
      }
      if (isCollectionCategory(activeCategory)) {
        startCollectionTransition(nextCat, isBatchPickerOpen || renderedCandidateView);
        return;
      }
      resetCollectionMotionImmediate();
      setTransitionState({ x: 0, y: 4, instant: false });
      expectedTimerCommitRef.current = nextCat;
      setVisualCategory(nextCat);
      setActiveCategory(nextCat);
    } catch {
      toast.error(t("library.toast.playlistCreateFailed"));
    }
  }, [
    activeCategory,
    createPlaylist,
    isBatchPickerOpen,
    renderedCandidateView,
    resetCollectionMotionImmediate,
    setActiveCategory,
    startCollectionTransition,
    t,
  ]);

  const commitCategorySwitch = useCallback(
    (nextCategory: string, immediateCollection = false) => {
      if (isCollectionCategory(activeCategory) && isCollectionCategory(nextCategory)) {
        startCollectionTransition(nextCategory, immediateCollection);
        return;
      }
      resetCollectionMotionImmediate();
      const prevOrder = getCategoryOrder(activeCategory, playlists);
      const nextOrder = getCategoryOrder(nextCategory, playlists);
      const dir: 1 | -1 = nextOrder >= prevOrder ? 1 : -1;
      setTransitionState({ x: 0, y: dir * 6, instant: false });
      expectedTimerCommitRef.current = nextCategory;
      setVisualCategory(nextCategory);
      setActiveCategory(nextCategory);
    },
    [
      activeCategory,
      playlists,
      resetCollectionMotionImmediate,
      setActiveCategory,
      startCollectionTransition,
    ]
  );

  const isFavoritesView = activeCategory === "favorites";
  const isQueueView = activeCategory === "queue";
  const isRecentView = activeCategory === "recent";
  const isCustomPlaylist = activeCategory.startsWith("playlist-");
  const currentPlaylistId = isCustomPlaylist
    ? parseInt(activeCategory.replace("playlist-", ""), 10)
    : null;
  const currentPlaylist = isCustomPlaylist
    ? playlists.find((p) => p.id === currentPlaylistId) || null
    : null;

  // 歌单曲目同步读取：不回退至上一歌单缓存，空歌单直接返回稳定常量 EMPTY_TRACKS
  const displayPlaylistTracks = useMemo(() => {
    if (!currentPlaylistId || currentPlaylist?.track_count === 0) return EMPTY_TRACKS;
    return playlistTracksMap[currentPlaylistId] ?? EMPTY_TRACKS;
  }, [currentPlaylistId, currentPlaylist?.track_count, playlistTracksMap]);

  const [contextMenuState, setContextMenuState] = useState<{
    open: boolean;
    menuKey: number;
    x: number;
    y: number;
    items: ContextMenuItem[];
  } | null>(null);
  const [contextMenuTrackId, setContextMenuTrackId] = useState<number | null>(null);
  const [contextMenuSidebarKey, setContextMenuSidebarKey] = useState<string | null>(null);
  const contextMenuSeqRef = useRef(0);
  // 点击外部关闭菜单后的短暂窗口内屏蔽浏览器合成的 dblclick：
  // 第 1 次左击已被遮罩消费用于关闭菜单，第 2 次左击仅作为单击播放，不能误触发双击关闭音乐库
  const suppressNextDblClickUntilRef = useRef<number>(0);

  const openContextMenu = useCallback(
    (
      x: number,
      y: number,
      items: ContextMenuItem[],
      target: { trackId?: number | null; sidebarKey?: string | null }
    ) => {
      contextMenuSeqRef.current += 1;
      suppressNextDblClickUntilRef.current = 0;
      setContextMenuTrackId(target.trackId ?? null);
      setContextMenuSidebarKey(target.sidebarKey ?? null);
      setContextMenuState({
        open: true,
        menuKey: contextMenuSeqRef.current,
        x,
        y,
        items,
      });
    },
    []
  );

  const handleDismissContextMenu = useCallback((reason?: "outside-pointer" | "other") => {
    if (reason === "outside-pointer") {
      suppressNextDblClickUntilRef.current = performance.now() + 650;
    }
    setContextMenuState((prev) => (prev ? { ...prev, open: false } : null));
  }, []);

  const handleReleaseContextHighlight = useCallback((releasedKey: number) => {
    if (contextMenuSeqRef.current !== releasedKey) return;
    setContextMenuTrackId(null);
    setContextMenuSidebarKey(null);
  }, []);

  const handleContextMenuExitComplete = useCallback((exitedKey: number) => {
    if (contextMenuSeqRef.current === exitedKey) {
      setContextMenuTrackId(null);
      setContextMenuSidebarKey(null);
    }
    setContextMenuState((prev) => {
      if (!prev || prev.open || prev.menuKey !== exitedKey) {
        return prev;
      }
      return null;
    });
  }, []);

  // 面板退场目标：常规关闭收缩至底栏按钮，双击切歌收缩至左侧封面画框
  const [collapseTarget, setCollapseTarget] = useState<"dock" | "cover">("dock");

  useEffect(() => {
    const state = useLibraryStore.getState();
    if (state.tracks.length === 0) {
      fetchTracks();
    }
    if (state.playlists.length === 0) {
      fetchPlaylists();
    }
    fetchRecentTracks();
  }, [fetchTracks, fetchPlaylists, fetchRecentTracks]);

  // 预热所有非空自建歌单的曲目缓存，确保跨歌单切换时首帧同步直出
  useEffect(() => {
    playlists.forEach((pl) => {
      if (pl.track_count > 0 && playlistTracksMap[pl.id] === undefined) {
        fetchPlaylistTracks(pl.id);
      }
    });
  }, [playlists, playlistTracksMap, fetchPlaylistTracks]);

  useEffect(() => {
    if (
      currentPlaylistId !== null &&
      !isNaN(currentPlaylistId) &&
      useLibraryStore.getState().playlistTracksMap[currentPlaylistId] === undefined
    ) {
      fetchPlaylistTracks(currentPlaylistId);
    }
  }, [currentPlaylistId, fetchPlaylistTracks]);

  const effectiveQueueTracks = frozenQueueTracks ?? playbackQueue;

  const sourceTracks = useMemo(() => {
    if (isQueueView) {
      return effectiveQueueTracks;
    }
    if (isRecentView) {
      return recentTracks;
    }
    if (isCustomPlaylist) {
      return displayPlaylistTracks;
    }
    if (isFavoritesView) {
      return favoriteTracks;
    }
    return tracks;
  }, [
    isQueueView,
    isRecentView,
    isCustomPlaylist,
    isFavoritesView,
    effectiveQueueTracks,
    recentTracks,
    displayPlaylistTracks,
    favoriteTracks,
    tracks,
  ]);

  const currentSortState = useMemo(
    () => getViewSortState(librarySort, activeCategory),
    [librarySort, activeCategory]
  );

  // 排序退场淡出的 80ms 内保持旧排序快照渲染，待淡出归零后再切至新排序上浮入场
  const effectiveSortState = frozenSortState ?? currentSortState;

  const sortedSourceTracks = useMemo(() => {
    if (!effectiveSortState) {
      return sourceTracks;
    }
    return sortTracksForView(sourceTracks, effectiveSortState, activeCategory);
  }, [sourceTracks, effectiveSortState, activeCategory, locale]);

  const filteredTracks = useMemo(() => {
    if (!searchQuery.trim()) {
      return sortedSourceTracks;
    }
    const q = searchQuery.toLowerCase();
    return sortedSourceTracks.filter((track) => matchesTrackSearch(track, q));
  }, [sortedSourceTracks, searchQuery]);

  const headerViewMeta = useMemo(
    () =>
      resolveCollectionHeaderMeta(
        activeCategory,
        tracks,
        playlists,
        playbackQueue,
        recentTracks,
        playlistTracksMap,
        searchQuery,
        locale
      ),
    [activeCategory, tracks, playlists, playbackQueue, recentTracks, playlistTracksMap, searchQuery, locale]
  );

  const visualHeaderMeta = useMemo(
    () =>
      visualCategory === activeCategory
        ? headerViewMeta
        : resolveCollectionHeaderMeta(
            visualCategory,
            tracks,
            playlists,
            playbackQueue,
            recentTracks,
            playlistTracksMap,
            searchQuery,
            locale
          ),
    [
      visualCategory,
      activeCategory,
      headerViewMeta,
      tracks,
      playlists,
      playbackQueue,
      recentTracks,
      playlistTracksMap,
      searchQuery,
      locale,
    ]
  );

  const existingTrackIds = useMemo(
    () =>
      isQueueView
        ? new Set(playbackQueue.map((t) => t.id))
        : isFavoritesView
        ? new Set(favoriteTracks.map((t) => t.id))
        : new Set(displayPlaylistTracks.map((t) => t.id)),
    [isQueueView, isFavoritesView, playbackQueue, favoriteTracks, displayPlaylistTracks]
  );

  const selectablePlaylists = useMemo(
    () =>
      isCustomPlaylist
        ? playlists.filter((p) => p.id !== currentPlaylistId)
        : playlists,
    [isCustomPlaylist, playlists, currentPlaylistId]
  );

  const unaddedTracks = useMemo(
    () => tracks.filter((track) => !existingTrackIds.has(track.id)),
    [tracks, existingTrackIds]
  );

  const unaddedFavorites = useMemo(
    () => unaddedTracks.filter((track) => track.is_favorite),
    [unaddedTracks]
  );

  const filteredCandidates = useMemo(() => {
    let baseList = unaddedTracks;
    if (pickerFilterType === "favorites") {
      baseList = unaddedFavorites;
    } else if (pickerFilterType.startsWith("playlist-")) {
      const plId = parseInt(pickerFilterType.replace("playlist-", ""), 10);
      const plTracks = playlistTracksMap[plId] || [];
      baseList = plTracks.filter((track) => !existingTrackIds.has(track.id));
    }

    if (!pickerSearch.trim()) return baseList;

    const q = pickerSearch.toLowerCase();
    return baseList.filter((track) => matchesTrackSearch(track, q));
  }, [
    pickerFilterType,
    unaddedTracks,
    unaddedFavorites,
    playlistTracksMap,
    existingTrackIds,
    pickerSearch,
  ]);

  const effectiveCandidates = frozenPickerCandidates ?? filteredCandidates;

  const handleToggleBatchSelect = (id: number) => {
    const next = new Set(batchSelectedIds);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    setBatchSelectedIds(next);
  };

  const isAllSelectableChecked =
    effectiveCandidates.length > 0 &&
    effectiveCandidates.every((t) => batchSelectedIds.has(t.id));

  const handleToggleSelectAll = () => {
    if (effectiveCandidates.length === 0) return;
    const next = new Set(batchSelectedIds);
    if (isAllSelectableChecked) {
      effectiveCandidates.forEach((t) => next.delete(t.id));
    } else {
      effectiveCandidates.forEach((t) => next.add(t.id));
    }
    setBatchSelectedIds(next);
  };

  const hasCandidatesForFilter = useCallback(
    (filter: PickerFilterType) => {
      let baseList = unaddedTracks;
      if (filter === "favorites") {
        baseList = unaddedFavorites;
      } else if (filter.startsWith("playlist-")) {
        const plId = parseInt(filter.replace("playlist-", ""), 10);
        const plTracks = playlistTracksMap[plId] || [];
        baseList = plTracks.filter((track) => !existingTrackIds.has(track.id));
      }
      if (!pickerSearch.trim()) return baseList.length > 0;
      const q = pickerSearch.toLowerCase();
      return baseList.some((t) => matchesTrackSearch(t, q));
    },
    [unaddedTracks, unaddedFavorites, playlistTracksMap, existingTrackIds, pickerSearch]
  );

  const startPickerBodyExitAndSwap = useCallback(
    (
      action:
        | { type: "picker-open" }
        | { type: "picker-close" }
        | { type: "picker-filter"; target: PickerFilterType },
      prevHasHeader: boolean,
      nextHasHeader: boolean
    ) => {
      stopCollectionAnimations();
      setFrozenSortState(null);
      prevExitHadTableHeaderRef.current = prevHasHeader;
      const currentVis = Math.max(listBodyOpacityMv.get(), 0.25);
      const exitMs =
        collectionPhaseRef.current === "entering"
          ? Math.max(30, Math.round(COLLECTION_EXIT_MS * Math.min(1, currentVis)))
          : COLLECTION_EXIT_MS;
      const exitSec = exitMs / 1000;

      collectionPhaseRef.current = "exiting";
      pendingSwapActionRef.current = action;

      const ctrls: Array<{ stop: () => void }> = [
        animate(listBodyOpacityMv, 0, {
          duration: exitSec,
          ease: COLLECTION_EXIT_EASE,
        }),
      ];
      if (prevHasHeader && !nextHasHeader) {
        ctrls.push(
          animate(tableHeaderOpacityMv, 0, {
            duration: exitSec,
            ease: COLLECTION_EXIT_EASE,
          })
        );
      } else if (prevHasHeader && nextHasHeader) {
        tableHeaderOpacityMv.set(1);
      }
      collectionMotionCtrlsRef.current = ctrls;

      clearCollectionSwapTimer();
      collectionSwapTimerRef.current = window.setTimeout(() => {
        collectionSwapTimerRef.current = null;
        setFrozenQueueTracks(null);
        const pending = pendingSwapActionRef.current;
        pendingSwapActionRef.current = null;
        if (
          !pending ||
          pending.type === "category" ||
          pending.type === "sort" ||
          pending.type === "queue-refresh"
        ) {
          recoverCollectionToRest(0.12);
          return;
        }
        if (pending.type === "picker-open") {
          setRenderedCandidateView(true);
          scheduleEnterSweep(!prevExitHadTableHeaderRef.current && nextHasHeader);
          return;
        }
        if (pending.type === "picker-close") {
          setRenderedCandidateView(false);
          setPickerHasDrawer(false);
          setFrozenPickerCandidates(null);
          setPickerFilterType("all");
          setVisualPickerFilterType("all");
          const targetHasHeader = doesCategoryHaveVisibleRowsFresh(
            useLibraryStore.getState().activeCategory
          );
          scheduleEnterSweep(!prevExitHadTableHeaderRef.current && targetHasHeader);
          return;
        }
        setPickerFilterType(pending.target);
        scheduleEnterSweep(!prevExitHadTableHeaderRef.current && nextHasHeader);
      }, exitMs);
    },
    [
      clearCollectionSwapTimer,
      stopCollectionAnimations,
      recoverCollectionToRest,
      scheduleEnterSweep,
      doesCategoryHaveVisibleRowsFresh,
      listBodyOpacityMv,
      tableHeaderOpacityMv,
    ]
  );

  const handleOpenBatchPicker = useCallback(() => {
    const hasAddable = unaddedTracks.length > 0;
    setPickerSearch("");
    setPickerFilterType("all");
    setVisualPickerFilterType("all");
    setBatchSelectedIds(new Set());
    setTransitionState({ x: 0, y: 0, instant: true });
    setFrozenPickerCandidates(null);
    setPickerHasDrawer(hasAddable);
    setIsBatchPickerOpen(true);

    if (
      collectionPhaseRef.current === "exiting" &&
      pendingSwapActionRef.current?.type === "picker-close"
    ) {
      clearCollectionSwapTimer();
      recoverCollectionToRest(0.14);
      return;
    }

    const prevHasHeader = doesCategoryHaveVisibleRowsFresh(activeCategory);
    startPickerBodyExitAndSwap({ type: "picker-open" }, prevHasHeader, hasAddable);
  }, [
    unaddedTracks.length,
    activeCategory,
    clearCollectionSwapTimer,
    recoverCollectionToRest,
    doesCategoryHaveVisibleRowsFresh,
    startPickerBodyExitAndSwap,
  ]);

  const closeBatchPicker = useCallback(() => {
    setTransitionState({ x: 0, y: 0, instant: true });
    setIsBatchPickerOpen(false);
    setBatchSelectedIds(new Set());
    setPickerSearch("");

    if (
      collectionPhaseRef.current === "exiting" &&
      pendingSwapActionRef.current?.type === "picker-open"
    ) {
      clearCollectionSwapTimer();
      setPickerHasDrawer(false);
      setFrozenPickerCandidates(null);
      setPickerFilterType("all");
      setVisualPickerFilterType("all");
      recoverCollectionToRest(0.14);
      return;
    }

    const prevHasHeader = effectiveCandidates.length > 0;
    const nextHasHeader = doesCategoryHaveVisibleRowsFresh(activeCategory);
    startPickerBodyExitAndSwap({ type: "picker-close" }, prevHasHeader, nextHasHeader);
  }, [
    effectiveCandidates.length,
    activeCategory,
    clearCollectionSwapTimer,
    recoverCollectionToRest,
    doesCategoryHaveVisibleRowsFresh,
    startPickerBodyExitAndSwap,
  ]);

  const handleSelectCategory = useCallback(
    (nextCategory: string) => {
      if (isBatchPickerOpen || renderedCandidateView) {
        if (nextCategory === visualCategory) {
          closeBatchPicker();
          return;
        }

        clearCollectionSwapTimer();
        stopCollectionAnimations();
        pendingSwapActionRef.current = null;
        setIsBatchPickerOpen(false);
        setRenderedCandidateView(false);
        setPickerHasDrawer(false);
        setFrozenPickerCandidates(null);
        setBatchSelectedIds(new Set());
        setPickerSearch("");
        setPickerFilterType("all");
        setVisualPickerFilterType("all");
        commitCategorySwitch(nextCategory, true);
        return;
      }

      if (nextCategory === visualCategory) return;
      commitCategorySwitch(nextCategory);
    },
    [
      isBatchPickerOpen,
      renderedCandidateView,
      visualCategory,
      clearCollectionSwapTimer,
      stopCollectionAnimations,
      closeBatchPicker,
      commitCategorySwitch,
    ]
  );

  const handleChangePickerFilter = useCallback(
    (nextFilter: PickerFilterType) => {
      if (nextFilter === visualPickerFilterType) return;
      setVisualPickerFilterType(nextFilter);
      setTransitionState({ x: 0, y: 0, instant: true });

      const prevHasHeader =
        collectionPhaseRef.current === "exiting"
          ? prevExitHadTableHeaderRef.current
          : effectiveCandidates.length > 0;
      const nextHasHeader = hasCandidatesForFilter(nextFilter);

      if (
        collectionPhaseRef.current === "exiting" &&
        pendingSwapActionRef.current?.type === "picker-filter"
      ) {
        if (nextFilter === pickerFilterType) {
          clearCollectionSwapTimer();
          recoverCollectionToRest(0.14);
          return;
        }
        pendingSwapActionRef.current = { type: "picker-filter", target: nextFilter };
        if (prevHasHeader && nextHasHeader) {
          tableHeaderOpacityMv.set(1);
        } else if (prevHasHeader && !nextHasHeader) {
          collectionMotionCtrlsRef.current.push(
            animate(tableHeaderOpacityMv, 0, { duration: 0.05, ease: COLLECTION_EXIT_EASE })
          );
        }
        return;
      }

      startPickerBodyExitAndSwap({ type: "picker-filter", target: nextFilter }, prevHasHeader, nextHasHeader);
    },
    [
      visualPickerFilterType,
      pickerFilterType,
      effectiveCandidates.length,
      hasCandidatesForFilter,
      clearCollectionSwapTimer,
      recoverCollectionToRest,
      startPickerBodyExitAndSwap,
      tableHeaderOpacityMv,
    ]
  );

  const handleConfirmBatchAdd = async () => {
    if (batchSelectedIds.size === 0) return;

    // 确认添加写入 Store 前先冻结当前候选列表，防止 80ms 淡出阶段列表跳变或闪出空提示
    setFrozenPickerCandidates(filteredCandidates);
    try {
      if (isQueueView) {
        const orderedSelected = filteredCandidates.filter((t) => batchSelectedIds.has(t.id));
        const extraSelected =
          orderedSelected.length < batchSelectedIds.size
            ? tracks.filter(
                (t) =>
                  batchSelectedIds.has(t.id) &&
                  !orderedSelected.some((o) => o.id === t.id)
              )
            : [];
        const finalTracks = [...orderedSelected, ...extraSelected];
        const { addedCount } = appendTracksToQueue(finalTracks);
        toast.success(t("library.toast.addedToQueueCount", { count: addedCount }));
        closeBatchPicker();
        return;
      }

      if (isFavoritesView) {
        const ids = Array.from(batchSelectedIds);
        await batchSetFavorites(ids, true);
        toast.success(t("library.toast.addedToFavoritesCount", { count: ids.length }));
        closeBatchPicker();
        return;
      }

      if (!currentPlaylist) {
        setFrozenPickerCandidates(null);
        return;
      }
      const ids = Array.from(batchSelectedIds);
      const count = await addTracksToPlaylist(currentPlaylist.id, ids);
      toast.success(t("library.toast.addedToPlaylistCount", { count, name: currentPlaylist.name }));
      closeBatchPicker();
    } catch {
      setFrozenPickerCandidates(null);
      toast.error(t("library.toast.addTracksFailed"));
    }
  };

  const [isBatchSelectMode, setIsBatchSelectMode] = useState(false);
  const [batchSelectedTrackIds, setBatchSelectedTrackIds] = useState<Set<number>>(new Set());
  const [lastSelectedTrackId, setLastSelectedTrackId] = useState<number | null>(null);

  const handleExitBatchMode = useCallback(() => {
    setIsBatchSelectMode(false);
    setBatchSelectedTrackIds(new Set());
    setLastSelectedTrackId(null);
  }, []);

  useEffect(() => {
    if (isBatchSelectMode) {
      handleExitBatchMode();
    }
  }, [activeCategory, isBatchPickerOpen, handleExitBatchMode]);

  const handleToggleTrackSelection = (trackId: number, shiftKey = false) => {
    const next = new Set(batchSelectedTrackIds);
    if (shiftKey && lastSelectedTrackId !== null) {
      const lastIndex = filteredTracks.findIndex((t) => t.id === lastSelectedTrackId);
      const currIndex = filteredTracks.findIndex((t) => t.id === trackId);
      if (lastIndex !== -1 && currIndex !== -1) {
        const start = Math.min(lastIndex, currIndex);
        const end = Math.max(lastIndex, currIndex);
        for (let i = start; i <= end; i++) {
          next.add(filteredTracks[i].id);
        }
      } else {
        if (next.has(trackId)) next.delete(trackId);
        else next.add(trackId);
      }
    } else {
      if (next.has(trackId)) {
        next.delete(trackId);
      } else {
        next.add(trackId);
      }
    }
    setBatchSelectedTrackIds(next);
    setLastSelectedTrackId(trackId);
    if (!isBatchSelectMode) {
      setIsBatchSelectMode(true);
    }
  };

  const isAllBatchChecked =
    filteredTracks.length > 0 &&
    filteredTracks.every((t) => batchSelectedTrackIds.has(t.id));
  const isBatchIndeterminate =
    batchSelectedTrackIds.size > 0 && !isAllBatchChecked;

  const handleToggleAllBatchTracks = () => {
    if (filteredTracks.length === 0) return;
    if (isAllBatchChecked) {
      setBatchSelectedTrackIds(new Set());
    } else {
      setBatchSelectedTrackIds(new Set(filteredTracks.map((t) => t.id)));
    }
    if (!isBatchSelectMode) {
      setIsBatchSelectMode(true);
    }
  };

  // 快捷键：Escape 退出批量选择或添加歌曲模式，非输入框聚焦时 Ctrl/Cmd+A 全选当前列表
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isBatchSelectMode) {
        e.stopPropagation();
        handleExitBatchMode();
      } else if (e.key === "Escape" && isBatchPickerOpen) {
        e.stopPropagation();
        closeBatchPicker();
      } else if (
        (e.ctrlKey || e.metaKey) &&
        (e.key === "a" || e.key === "A") &&
        !isBatchPickerOpen
      ) {
        const activeTag = (document.activeElement?.tagName || "").toLowerCase();
        if (activeTag === "input" || activeTag === "textarea") {
          return;
        }
        e.preventDefault();
        setIsBatchSelectMode(true);
        setBatchSelectedTrackIds(new Set(filteredTracks.map((t) => t.id)));
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isBatchSelectMode, isBatchPickerOpen, filteredTracks, handleExitBatchMode, closeBatchPicker]);

  const isShowingCandidateView = renderedCandidateView;

  const normalEmptyKind:
    | null
    | "loading"
    | "zero"
    | "no-search"
    | "favorites-empty"
    | "queue-empty"
    | "recent-empty"
    | "playlist-empty" =
    isLoading && tracks.length === 0 && !isQueueView && !isRecentView
      ? "loading"
      : activeCategory === "all" && tracks.length === 0
      ? "zero"
      : isQueueView && effectiveQueueTracks.length === 0
      ? "queue-empty"
      : isRecentView && recentTracks.length === 0
      ? "recent-empty"
      : filteredTracks.length === 0
      ? searchQuery.trim()
        ? "no-search"
        : activeCategory === "favorites"
        ? "favorites-empty"
        : isCustomPlaylist
        ? "playlist-empty"
        : null
      : null;

  const showFullEmptyOverlay = !isShowingCandidateView && normalEmptyKind !== null;

  // 播放列表、最近播放与空自建歌单复用同一空状态键，避免三者互切时重复播放空状态进退场动画
  const emptyOverlayKey =
    normalEmptyKind === "playlist-empty" ||
    normalEmptyKind === "queue-empty" ||
    normalEmptyKind === "recent-empty"
      ? "empty-collection"
      : normalEmptyKind === "favorites-empty"
      ? "empty-favorites"
      : normalEmptyKind === "zero"
      ? "empty-zero"
      : normalEmptyKind === "no-search"
      ? "empty-no-search"
      : normalEmptyKind === "loading"
      ? "empty-loading"
      : "empty-none";

  // 常驻共享表头仅在常规有歌列表或有可选歌曲的添加态挂载，避免列表转空时执行 height 收缩挤压
  const showDockedTableHeader = isShowingCandidateView
    ? effectiveCandidates.length > 0
    : normalEmptyKind === null && filteredTracks.length > 0;

  // 确保非切换态下表头始终保持可见，防止空歌单补歌后停留在透明态
  useLayoutEffect(() => {
    if (showDockedTableHeader && collectionPhaseRef.current === "idle") {
      tableHeaderOpacityMv.set(1);
    }
  }, [showDockedTableHeader, tableHeaderOpacityMv]);

  const bodyViewKey = isShowingCandidateView
    ? effectiveCandidates.length === 0 && !pickerSearch.trim()
      ? `picker-empty-${unaddedTracks.length === 0 ? "all-added" : "no-match"}`
      : `picker-${currentPlaylistId ?? "none"}-${pickerFilterType}-${
          effectiveCandidates.length === 0 ? "search-empty" : "list"
        }`
    : `normal-${activeCategory}-list`;

  const normalListScrollRef = useRef<HTMLDivElement>(null);

  const queueOrderSig = useMemo(
    () => playbackQueue.map((t) => t.id).join(","),
    [playbackQueue]
  );
  const prevPlayModeRef = useRef(playMode);
  const prevQueueOrderSigRef = useRef(queueOrderSig);
  const prevQueueTracksRef = useRef(playbackQueue);

  // 播放模式切换导致当前播放列表内容或顺序变化时，在播放列表视图内同步执行两段式刷新动画
  useLayoutEffect(() => {
    const prevMode = prevPlayModeRef.current;
    const prevSig = prevQueueOrderSigRef.current;
    const prevTracks = prevQueueTracksRef.current;
    prevPlayModeRef.current = playMode;
    prevQueueOrderSigRef.current = queueOrderSig;
    prevQueueTracksRef.current = playbackQueue;

    const modeChanged = prevMode !== playMode;
    const queueChanged = prevSig !== queueOrderSig;

    if (
      !modeChanged ||
      !queueChanged ||
      activeCategory !== "queue" ||
      isBatchPickerOpen ||
      isShowingCandidateView
    ) {
      return;
    }

    if (collectionPhaseRef.current === "exiting") {
      return;
    }

    const prevHasHeader = Boolean(
      resolveCollectionHeaderMeta(
        "queue",
        tracks,
        playlists,
        prevTracks,
        recentTracks,
        playlistTracksMap,
        searchQuery
      )?.hasVisibleRows
    );
    const nextHasHeader = Boolean(
      resolveCollectionHeaderMeta(
        "queue",
        tracks,
        playlists,
        playbackQueue,
        recentTracks,
        playlistTracksMap,
        searchQuery
      )?.hasVisibleRows
    );

    setTransitionState({ x: 0, y: 0, instant: true });
    setFrozenQueueTracks(prevTracks);
    stopCollectionAnimations();
    prevExitHadTableHeaderRef.current = prevHasHeader;

    const currentVis = Math.max(listBodyOpacityMv.get(), 0.25);
    const exitMs =
      collectionPhaseRef.current === "entering"
        ? Math.max(30, Math.round(COLLECTION_EXIT_MS * Math.min(1, currentVis)))
        : COLLECTION_EXIT_MS;
    const exitSec = exitMs / 1000;

    collectionPhaseRef.current = "exiting";
    pendingSwapActionRef.current = { type: "queue-refresh" };

    const ctrls: Array<{ stop: () => void }> = [
      animate(listBodyOpacityMv, 0, {
        duration: exitSec,
        ease: COLLECTION_EXIT_EASE,
      }),
    ];
    if (prevHasHeader && !nextHasHeader) {
      ctrls.push(
        animate(tableHeaderOpacityMv, 0, {
          duration: exitSec,
          ease: COLLECTION_EXIT_EASE,
        })
      );
    } else if (prevHasHeader && nextHasHeader) {
      tableHeaderOpacityMv.set(1);
    }
    collectionMotionCtrlsRef.current = ctrls;

    clearCollectionSwapTimer();
    collectionSwapTimerRef.current = window.setTimeout(() => {
      collectionSwapTimerRef.current = null;
      const pending = pendingSwapActionRef.current;
      pendingSwapActionRef.current = null;
      if (!pending || pending.type !== "queue-refresh") {
        setFrozenQueueTracks(null);
        recoverCollectionToRest(0.12);
        return;
      }
      sessionLastLibraryView = null;
      if (normalListScrollRef.current) {
        normalListScrollRef.current.scrollTop = 0;
      }
      setFrozenQueueTracks(null);
      const latest = useLibraryStore.getState();
      const targetHasHeader = Boolean(
        resolveCollectionHeaderMeta(
          "queue",
          latest.tracks,
          latest.playlists,
          latest.playbackQueue,
          latest.recentTracks,
          latest.playlistTracksMap,
          latest.searchQuery
        )?.hasVisibleRows
      );
      scheduleEnterSweep(!prevExitHadTableHeaderRef.current && targetHasHeader, 0);
    }, exitMs);
  }, [
    playMode,
    queueOrderSig,
    playbackQueue,
    activeCategory,
    isBatchPickerOpen,
    isShowingCandidateView,
    tracks,
    playlists,
    recentTracks,
    playlistTracksMap,
    searchQuery,
    stopCollectionAnimations,
    clearCollectionSwapTimer,
    recoverCollectionToRest,
    scheduleEnterSweep,
    listBodyOpacityMv,
    tableHeaderOpacityMv,
  ]);
  const prevScrollCategoryRef = useRef<string>(activeCategory);
  useLayoutEffect(() => {
    if (prevScrollCategoryRef.current !== activeCategory) {
      prevScrollCategoryRef.current = activeCategory;
      sessionLastLibraryView = null;
    }
  }, [activeCategory]);

  const resolveLibraryScrollTop = useCallback((viewKey?: string) => {
    if (!viewKey || !viewKey.startsWith("normal-")) return 0;
    return sessionLastLibraryView?.key === viewKey ? sessionLastLibraryView.scrollTop : 0;
  }, []);

  const {
    startIndex: virtualStartIndex,
    endIndex: virtualEndIndex,
    totalHeight: virtualTotalHeight,
  } = useFixedRowVirtualizer(
    !showFullEmptyOverlay && !isShowingCandidateView
      ? filteredTracks.length
      : 0,
    normalListScrollRef,
    {
      rowHeight: 44,
      gap: 4,
      overscan: 6,
      resetKey: bodyViewKey,
      getInitialScrollTop: resolveLibraryScrollTop,
    }
  );

  const handleSaveRename = async () => {
    if (editingPlaylistId === null) return;
    const trimmed = editingPlaylistName.trim();
    if (!trimmed) {
      setEditingPlaylistId(null);
      return;
    }
    try {
      await renamePlaylist(editingPlaylistId, trimmed);
      toast.success(t("library.toast.playlistRenamed"));
    } catch {
      toast.error(t("library.toast.playlistRenameFailed"));
    } finally {
      setEditingPlaylistId(null);
    }
  };

  const handleDeletePlaylist = async (pl: Playlist) => {
    try {
      await deletePlaylist(pl.id);
      toast.success(t("library.toast.playlistDeleted", { name: pl.name }));
    } catch {
      toast.error(t("library.toast.playlistDeleteFailed"));
    }
  };

  const handleExportPlaylist = async (pl: Playlist) => {
    try {
      const path = await invoke<string>("export_playlist_to_m3u8", { playlistId: pl.id });
      toast.success(t("library.toast.exportedM3u8", { path }));
    } catch (err) {
      toast.error(t("library.toast.exportFailed", { error: formatBackendMessage(err) }));
    }
  };

  const handleClearPlaylist = async (pl: Playlist) => {
    try {
      await clearPlaylist(pl.id);
      toast.info(t("library.toast.playlistCleared", { name: pl.name }));
    } catch {
      toast.error(t("library.toast.playlistClearFailed"));
    }
  };

  const handleContextMenuPlaylist = (e: React.MouseEvent, pl: Playlist) => {
    e.preventDefault();
    e.stopPropagation();

    const items: ContextMenuItem[] = [
      {
        type: "action",
        label: t("library.contextMenu.playAll"),
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <polygon points="5 3 19 12 5 21 5 3" />
          </svg>
        ),
        onClick: () => {
          playPlaylist(pl.id, 0, false);
        },
      },
      {
        type: "action",
        label: t("library.contextMenu.renamePlaylist"),
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
          </svg>
        ),
        onClick: () => {
          setEditingPlaylistId(pl.id);
          setEditingPlaylistName(pl.name);
        },
      },
      {
        type: "action",
        label: t("library.contextMenu.clearPlaylist"),
        danger: true,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="3 6 5 6 21 6" />
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
          </svg>
        ),
        onClick: () => handleClearPlaylist(pl),
      },
      {
        type: "action",
        label: t("library.contextMenu.exportM3u8"),
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
          </svg>
        ),
        onClick: () => handleExportPlaylist(pl),
      },
      { type: "separator" },
      {
        type: "action",
        label: t("library.contextMenu.deletePlaylist"),
        danger: true,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        ),
        onClick: () => handleDeletePlaylist(pl),
      },
    ];

    openContextMenu(e.clientX, e.clientY, items, { sidebarKey: `playlist-${pl.id}` });
  };

  const handleContextMenuQueue = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();

    const items: ContextMenuItem[] = [
      {
        type: "action",
        label: t("library.contextMenu.playAll"),
        disabled: playbackQueue.length === 0,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <polygon points="5 3 19 12 5 21 5 3" />
          </svg>
        ),
        onClick: () => {
          if (playbackQueue.length > 0) {
            playTrack(playbackQueue[0]);
          }
        },
      },
      { type: "separator" },
      {
        type: "action",
        label: t("library.contextMenu.clearQueue"),
        danger: true,
        disabled: playbackQueue.length === 0,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="3 6 5 6 21 6" />
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
          </svg>
        ),
        onClick: () => {
          clearQueue();
          toast.info(t("library.toast.queueCleared"));
        },
      },
    ];

    openContextMenu(e.clientX, e.clientY, items, { sidebarKey: "queue" });
  };

  const handleContextMenuRecent = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();

    const items: ContextMenuItem[] = [
      {
        type: "action",
        label: t("library.contextMenu.playAll"),
        disabled: recentTracks.length === 0,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <polygon points="5 3 19 12 5 21 5 3" />
          </svg>
        ),
        onClick: () => {
          if (recentTracks.length > 0) {
            playTrack(recentTracks[0], recentTracks, t("library.categories.recent"));
          }
        },
      },
      { type: "separator" },
      {
        type: "action",
        label: t("library.contextMenu.clearRecent"),
        danger: true,
        disabled: recentTracks.length === 0,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="3 6 5 6 21 6" />
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
          </svg>
        ),
        onClick: async () => {
          try {
            await clearRecentTracks();
            toast.info(t("library.toast.recentCleared"));
          } catch {
            toast.error(t("library.toast.clearFailed"));
          }
        },
      },
    ];

    openContextMenu(e.clientX, e.clientY, items, { sidebarKey: "recent" });
  };

  const handleContextMenuTrack = (e: React.MouseEvent, track: Track) => {
    e.preventDefault();
    e.stopPropagation();

    if (isBatchSelectMode) {
      let targetIds = Array.from(batchSelectedTrackIds);
      if (!batchSelectedTrackIds.has(track.id)) {
        targetIds = [...targetIds, track.id];
        setBatchSelectedTrackIds(new Set(targetIds));
        setLastSelectedTrackId(track.id);
      }
      const count = targetIds.length;

      const batchPlaylistSubItems: ContextMenuItem[] = playlists.map((pl) => ({
        type: "action",
        label: pl.name,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="8" y1="6" x2="21" y2="6" /><line x1="8" y1="12" x2="21" y2="12" /><line x1="8" y1="18" x2="21" y2="18" />
          </svg>
        ),
        onClick: async () => {
          try {
            await addTracksToPlaylist(pl.id, targetIds);
            toast.success(t("library.toast.addedToPlaylistCount", { count, name: pl.name }));
            handleExitBatchMode();
          } catch {
            toast.error(t("library.toast.addFailed"));
          }
        },
      }));

      batchPlaylistSubItems.push({ type: "separator" });
      batchPlaylistSubItems.push({
        type: "inline-input",
        triggerLabel: t("library.contextMenu.newPlaylistAndAdd"),
        triggerIcon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
        ),
        placeholder: t("library.contextMenu.newPlaylistPlaceholder"),
        onSubmit: async (newPlaylistName) => {
          try {
            const newId = await createPlaylist(newPlaylistName);
            await addTracksToPlaylist(newId, targetIds);
            toast.success(t("library.toast.createdAndAddedCount", { name: newPlaylistName, count }));
            handleExitBatchMode();
            handleSelectCategory(`playlist-${newId}`);
          } catch {
            toast.error(t("library.toast.playlistCreateFailed"));
          }
        },
      });

      const selectedObjs = filteredTracks.filter((t) => targetIds.includes(t.id));
      const allAreFav = selectedObjs.length > 0 && selectedObjs.every((t) => t.is_favorite);

      const items: ContextMenuItem[] = [
        {
          type: "action",
          label: t("library.contextMenu.playNow"),
          icon: (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <polygon points="5 3 19 12 5 21 5 3" />
            </svg>
          ),
          onClick: () => {
            if (selectedObjs.length > 0) {
              if (isQueueView) {
                playTrack(selectedObjs[0]);
              } else {
                playTrack(
                  selectedObjs[0],
                  selectedObjs,
                  isCustomPlaylist
                    ? currentPlaylist?.name
                    : isRecentView
                    ? t("library.categories.recent")
                    : activeCategory === "favorites"
                    ? t("library.categories.favorites")
                    : t("library.categories.batchQueue")
                );
              }
              onClose();
            }
          },
        },
        {
          type: "action",
          label:
            allAreFav || activeCategory === "favorites"
              ? t("library.contextMenu.unfavorite")
              : t("library.contextMenu.favorite"),
          icon: (
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill={allAreFav || activeCategory === "favorites" ? "#EF4444" : "none"}
              stroke={allAreFav || activeCategory === "favorites" ? "#EF4444" : "currentColor"}
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={allAreFav || activeCategory === "favorites" ? "text-[#EF4444]" : "text-slate-500 dark:text-[#94A3B8]"}
            >
              <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" />
            </svg>
          ),
          onClick: async () => {
            const nextFav = activeCategory === "favorites" ? false : !allAreFav;
            try {
              await batchSetFavorites(targetIds, nextFav);
              toast.success(
                nextFav
                  ? t("library.toast.favoritedCount", { count })
                  : t("library.toast.unfavoritedCount", { count })
              );
            } catch {
              toast.error(t("library.toast.favoriteUpdateFailed"));
            }
          },
        },
        {
          type: "submenu",
          label: t("library.contextMenu.addToPlaylist"),
          icon: (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          ),
          children: batchPlaylistSubItems,
        },
      ];

      if (isCustomPlaylist && currentPlaylistId !== null) {
        items.push({
          type: "action",
          label: t("library.contextMenu.removeFromPlaylist"),
          danger: true,
          icon: (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          ),
          onClick: async () => {
            try {
              await removeTracksFromPlaylist(currentPlaylistId, targetIds);
              toast.info(t("library.toast.removedFromPlaylistCount", { count }));
              handleExitBatchMode();
            } catch {
              toast.error(t("library.toast.removeFailed"));
            }
          },
        });
      }

      items.push({ type: "separator" });
      items.push({
        type: "action",
        label: t("library.contextMenu.playNext"),
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" strokeLinejoin="round">
            <polygon points="5 4 15 12 5 20 5 4" />
            <line x1="19" y1="5" x2="19" y2="19" />
          </svg>
        ),
        onClick: () => {
          const res = insertNextInQueue(selectedObjs);
          if (res.skippedCurrentOnly) {
            toast.info(t("library.toast.alreadyPlayingSelected"));
          } else if (res.insertedCount > 0) {
            toast.success(t("library.toast.playNextCount", { count: res.insertedCount }));
          }
          handleExitBatchMode();
        },
      });
      if (isQueueView) {
        items.push({
          type: "action",
          label: t("library.contextMenu.removeFromQueue"),
          danger: true,
          icon: (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          ),
          onClick: () => {
            const removed = removeTracksFromQueue(targetIds);
            toast.info(t("library.toast.removedFromQueueCount", { count: removed }));
            handleExitBatchMode();
          },
        });
      } else {
        items.push({
          type: "action",
          label: t("library.contextMenu.addToQueue"),
          icon: (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15V6" />
              <path d="M18.5 18a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z" />
              <path d="M12 12H3" />
              <path d="M16 6H3" />
              <path d="M12 18H3" />
            </svg>
          ),
          onClick: () => {
            const res = appendTracksToQueue(selectedObjs);
            if (res.addedCount > 0) {
              toast.success(t("library.toast.addedToQueueCount", { count: res.addedCount }));
            } else {
              toast.info(t("library.toast.allInQueue"));
            }
            handleExitBatchMode();
          },
        });
      }

      if (isRecentView) {
        items.push({
          type: "action",
          label: t("library.contextMenu.removeFromRecent"),
          danger: true,
          icon: (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          ),
          onClick: async () => {
            try {
              await removeRecentTracks(targetIds);
              toast.info(t("library.toast.removedRecentCount", { count }));
              handleExitBatchMode();
            } catch {
              toast.error(t("library.toast.removeFailed"));
            }
          },
        });
      }

      items.push({ type: "separator" });
      items.push({
        type: "action",
        label: t("library.contextMenu.exitBatchMode"),
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        ),
        onClick: handleExitBatchMode,
      });

      openContextMenu(e.clientX, e.clientY, items, { trackId: track.id });
      return;
    }

    const localizedTrackTitle = localizeTrackMetaField(track.title, "title", locale);

    const playlistSubItems: ContextMenuItem[] = playlists.map((pl) => ({
      type: "action",
      label: pl.name,
      icon: (
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <line x1="8" y1="6" x2="21" y2="6" /><line x1="8" y1="12" x2="21" y2="12" /><line x1="8" y1="18" x2="21" y2="18" />
        </svg>
      ),
      onClick: async () => {
        try {
          await addTracksToPlaylist(pl.id, [track.id]);
          toast.success(t("library.toast.addedToPlaylist", { name: pl.name }));
        } catch {
          toast.error(t("library.toast.addFailed"));
        }
      },
    }));

    playlistSubItems.push({ type: "separator" });
    playlistSubItems.push({
      type: "inline-input",
      triggerLabel: t("library.contextMenu.newPlaylistAndAdd"),
      triggerIcon: (
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <line x1="12" y1="5" x2="12" y2="19" />
          <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
      ),
      placeholder: t("library.contextMenu.newPlaylistPlaceholder"),
      onSubmit: async (newPlaylistName) => {
        try {
          const newId = await createPlaylist(newPlaylistName);
          await addTracksToPlaylist(newId, [track.id]);
          toast.success(t("library.toast.createdAndAdded", { name: newPlaylistName }));
          handleSelectCategory(`playlist-${newId}`);
        } catch {
          toast.error(t("library.toast.playlistCreateFailed"));
        }
      },
    });

    const isThisTrackPlaying = currentTrack?.id === track.id && isPlaying;
    const activeContextName = isCustomPlaylist
      ? currentPlaylist?.name
      : isRecentView
      ? t("library.categories.recent")
      : activeCategory === "favorites"
      ? t("library.categories.favorites")
      : t("library.categories.all");

    const items: ContextMenuItem[] = [
      {
        type: "action",
        label: isThisTrackPlaying ? t("library.contextMenu.pause") : t("library.contextMenu.playNow"),
        icon: isThisTrackPlaying ? (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="6" y="4" width="4" height="16" rx="1" />
            <rect x="14" y="4" width="4" height="16" rx="1" />
          </svg>
        ) : (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <polygon points="5 3 19 12 5 21 5 3" />
          </svg>
        ),
        onClick: () => {
          if (currentTrack?.id === track.id) {
            togglePlay();
          } else if (isQueueView) {
            playTrack(track);
          } else {
            playTrack(track, sortedSourceTracks, activeContextName);
          }
        },
      },
      {
        type: "action",
        label: track.is_favorite ? t("library.contextMenu.unfavorite") : t("library.contextMenu.favorite"),
        icon: (
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill={track.is_favorite ? "#EF4444" : "none"}
            stroke={track.is_favorite ? "#EF4444" : "currentColor"}
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={track.is_favorite ? "text-[#EF4444]" : "text-slate-500 dark:text-[#94A3B8]"}
          >
            <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" />
          </svg>
        ),
        onClick: () => toggleFavorite(track.id),
      },
      {
        type: "submenu",
        label: t("library.contextMenu.addToPlaylist"),
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
        ),
        children: playlistSubItems,
      },
    ];

    if (isCustomPlaylist && currentPlaylistId !== null) {
      items.push({
        type: "action",
        label: t("library.contextMenu.removeFromPlaylist"),
        danger: true,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        ),
        onClick: async () => {
          try {
            await removeTrackFromPlaylist(currentPlaylistId, track.id);
            toast.info(t("library.toast.removedFromPlaylist"));
          } catch {
            toast.error(t("library.toast.removeFailed"));
          }
        },
      });
    }

    items.push({ type: "separator" });
    items.push({
      type: "action",
      label: t("library.contextMenu.playNext"),
      icon: (
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" strokeLinejoin="round">
          <polygon points="5 4 15 12 5 20 5 4" />
          <line x1="19" y1="5" x2="19" y2="19" />
        </svg>
      ),
      onClick: () => {
        const res = insertNextInQueue([track]);
        if (res.skippedCurrentOnly) {
          toast.info(t("library.toast.alreadyPlayingTrack"));
        } else {
          toast.success(t("library.toast.playNextTrack", { title: localizedTrackTitle }));
        }
      },
    });
    if (isQueueView) {
      items.push({
        type: "action",
        label: t("library.contextMenu.removeFromQueue"),
        danger: true,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        ),
        onClick: () => {
          removeTracksFromQueue([track.id]);
          toast.info(t("library.toast.removedFromQueueTrack", { title: localizedTrackTitle }));
        },
      });
    } else {
      items.push({
        type: "action",
        label: t("library.contextMenu.addToQueue"),
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15V6" />
            <path d="M18.5 18a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z" />
            <path d="M12 12H3" />
            <path d="M16 6H3" />
            <path d="M12 18H3" />
          </svg>
        ),
        onClick: () => {
          const res = appendTracksToQueue([track]);
          if (res.addedCount > 0) {
            toast.success(t("library.toast.addedToQueueTrack", { title: localizedTrackTitle }));
          } else {
            toast.info(t("library.toast.alreadyInQueue"));
          }
        },
      });
    }

    items.push({ type: "separator" });
    items.push({
      type: "action",
      label: t("library.contextMenu.batchMode"),
      icon: (
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="9 11 12 14 22 4" />
          <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
        </svg>
      ),
      onClick: () => {
        setIsBatchSelectMode(true);
        setBatchSelectedTrackIds(new Set([track.id]));
        setLastSelectedTrackId(track.id);
      },
    });
    if (isRecentView) {
      items.push({
        type: "action",
        label: t("library.contextMenu.removeFromRecent"),
        danger: true,
        icon: (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        ),
        onClick: async () => {
          try {
            await removeRecentTracks([track.id]);
            toast.info(t("library.toast.removedRecent"));
          } catch {
            toast.error(t("library.toast.removeFailed"));
          }
        },
      });
    }
    items.push({
      type: "action",
      label: t("library.contextMenu.revealInExplorer"),
      icon: (
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
        </svg>
      ),
      onClick: () => {
        invoke("reveal_track_in_explorer", { filePath: track.file_path }).catch((err) => {
          toast.error(t("library.toast.openExplorerFailed", { error: formatBackendMessage(err) }));
        });
      },
    });

    openContextMenu(e.clientX, e.clientY, items, { trackId: track.id });
  };

  const playFromCurrentView = useCallback(
    (track: Track) => {
      if (isQueueView) {
        playTrack(track);
        return;
      }
      const ctxName = isCustomPlaylist
        ? currentPlaylist?.name || t("library.categories.customPlaylist")
        : isRecentView
        ? t("library.categories.recent")
        : activeCategory === "favorites"
        ? t("library.categories.favorites")
        : t("library.categories.all");
      playTrack(track, sortedSourceTracks, ctxName);
    },
    [
      isQueueView,
      isCustomPlaylist,
      isRecentView,
      activeCategory,
      currentPlaylist?.name,
      sortedSourceTracks,
      playTrack,
      t,
    ]
  );

  const handleDoubleClickTrack = useCallback(
    (track: Track) => {
      setCollapseTarget("cover");
      playFromCurrentView(track);
      onClose("cover");
    },
    [playFromCurrentView, onClose]
  );

  const handleSingleClickPlay = useCallback(
    (e: React.MouseEvent, track: Track) => {
      e.stopPropagation();
      if (currentTrack?.id === track.id) {
        togglePlay();
        return;
      }
      playFromCurrentView(track);
    },
    [currentTrack?.id, togglePlay, playFromCurrentView]
  );

  const rowActionsRef = useRef({
    onRowClick: (_e: React.MouseEvent, _track: Track) => {},
    onRowDoubleClick: (_track: Track) => {},
    onRowContextMenu: (_e: React.MouseEvent, _track: Track) => {},
    onToggleCurrentTrack: (_e: React.MouseEvent) => {},
    onSingleClickPlay: (_e: React.MouseEvent, _track: Track) => {},
  });
  rowActionsRef.current = {
    onRowClick: (e: React.MouseEvent, track: Track) => {
      if (isBatchSelectMode) {
        handleToggleTrackSelection(track.id, e.shiftKey);
      } else if (e.ctrlKey || e.metaKey) {
        handleToggleTrackSelection(track.id, false);
      } else {
        // 单击切歌/启停保持音乐库开启，便于连续试听
        if (currentTrack?.id === track.id) {
          togglePlay();
          return;
        }
        playFromCurrentView(track);
      }
    },
    onRowDoubleClick: (track: Track) => {
      if (performance.now() <= suppressNextDblClickUntilRef.current) {
        suppressNextDblClickUntilRef.current = 0;
        return;
      }
      if (!isBatchSelectMode) {
        if (currentTrack?.id === track.id) {
          togglePlay();
          setCollapseTarget("cover");
          onClose("cover");
        } else {
          handleDoubleClickTrack(track);
        }
      }
    },
    onRowContextMenu: (e: React.MouseEvent, track: Track) => {
      handleContextMenuTrack(e, track);
    },
    onToggleCurrentTrack: (e: React.MouseEvent) => {
      e.stopPropagation();
      togglePlay();
    },
    onSingleClickPlay: (e: React.MouseEvent, track: Track) => {
      handleSingleClickPlay(e, track);
    },
  };

  const handleRowClick = useCallback((e: React.MouseEvent, track: Track) => {
    rowActionsRef.current.onRowClick(e, track);
  }, []);

  const handleRowDoubleClick = useCallback((track: Track) => {
    rowActionsRef.current.onRowDoubleClick(track);
  }, []);

  const handleRowContextMenu = useCallback((e: React.MouseEvent, track: Track) => {
    rowActionsRef.current.onRowContextMenu(e, track);
  }, []);

  const handleToggleCurrentTrack = useCallback((e: React.MouseEvent) => {
    rowActionsRef.current.onToggleCurrentTrack(e);
  }, []);

  const handleSingleClickPlayMemo = useCallback((e: React.MouseEvent, track: Track) => {
    rowActionsRef.current.onSingleClickPlay(e, track);
  }, []);

  const renderCandidateCoverThumb = useCallback(
    (id: number) => (
      <TrackCoverThumb
        trackId={id}
        isCurrent={id === currentTrack?.id}
        currentCoverUrl={currentCoverUrl}
      />
    ),
    [currentTrack?.id, currentCoverUrl]
  );

  // 点击表头列排序或 # 基准排序时复用 Win11 切页动效：冻结旧序原地 80ms 淡出 → 归零切新序 280ms 上浮
  const runSortTransition = useCallback(
    (applySort: () => void) => {
      if (isShowingCandidateView || filteredTracks.length <= 1) {
        applySort();
        return;
      }

      // 若正在执行分类或批量添加退场，不打断其倒计时，直接提交排序状态
      if (
        collectionPhaseRef.current === "exiting" &&
        pendingSwapActionRef.current?.type !== "sort"
      ) {
        applySort();
        return;
      }

      // 同一次排序退场途中连点：保持冻结旧序与既有 80ms 计时，即时刷新表头箭头与目标排序
      if (
        collectionPhaseRef.current === "exiting" &&
        pendingSwapActionRef.current?.type === "sort"
      ) {
        applySort();
        return;
      }

      const snapshot = frozenSortStateRef.current ?? currentSortState;
      setFrozenSortState(snapshot);
      applySort();

      stopCollectionAnimations();
      const currentVis = Math.max(listBodyOpacityMv.get(), 0.25);
      const exitMs =
        collectionPhaseRef.current === "entering"
          ? Math.max(30, Math.round(COLLECTION_EXIT_MS * Math.min(1, currentVis)))
          : COLLECTION_EXIT_MS;
      const exitSec = exitMs / 1000;

      collectionPhaseRef.current = "exiting";
      pendingSwapActionRef.current = { type: "sort" };

      collectionMotionCtrlsRef.current = [
        animate(listBodyOpacityMv, 0, {
          duration: exitSec,
          ease: COLLECTION_EXIT_EASE,
        }),
      ];

      clearCollectionSwapTimer();
      collectionSwapTimerRef.current = window.setTimeout(() => {
        collectionSwapTimerRef.current = null;
        setFrozenQueueTracks(null);
        const pending = pendingSwapActionRef.current;
        pendingSwapActionRef.current = null;
        if (!pending || pending.type !== "sort") {
          setFrozenSortState(null);
          recoverCollectionToRest(0.12);
          return;
        }
        sessionLastLibraryView = null;
        if (normalListScrollRef.current) {
          normalListScrollRef.current.scrollTop = 0;
        }
        setFrozenSortState(null);
        scheduleEnterSweep(false, 0);
      }, exitMs);
    },
    [
      isShowingCandidateView,
      filteredTracks.length,
      currentSortState,
      stopCollectionAnimations,
      clearCollectionSwapTimer,
      recoverCollectionToRest,
      scheduleEnterSweep,
      listBodyOpacityMv,
    ]
  );

  const handleVisualSort = useCallback(
    (field: LibraryVisualSortField) => {
      runSortTransition(() => {
        cycleVisualSortForCategory(activeCategory, field);
      });
    },
    [runSortTransition, cycleVisualSortForCategory, activeCategory]
  );

  // 共享表头：供常规列表常驻锚定，及空歌单候选态一体化入场复用
  const renderQuartzTableHeader = (candidateMode: boolean) => {
    const isCheckboxActive = candidateMode || isBatchSelectMode;
    const canClickSort = !candidateMode && isSortableCategory(activeCategory);
    const activeVisualSort = canClickSort ? currentSortState?.visualSort ?? null : null;

    const handleToggleBaseOrder = () => {
      if (!canClickSort) return;
      runSortTransition(() => {
        const nextOrder = toggleBaseOrderForCategory(activeCategory);
        if (nextOrder) {
          toast.info(
            t("library.toast.defaultSortChanged", {
              order: getBaseOrderLabel(nextOrder, locale),
            })
          );
        }
      });
    };

    const renderHeaderCol = (
      field: LibraryVisualSortField,
      label: string,
      align: "left" | "center",
      className: string
    ) => {
      if (!canClickSort) {
        return <div className={className}>{label}</div>;
      }
      const arrowDirection = activeVisualSort?.field === field ? activeVisualSort.direction : null;

      return (
        <SortableHeaderCell
          field={field}
          label={label}
          align={align}
          className={className}
          direction={arrowDirection}
          onSort={handleVisualSort}
        />
      );
    };

    return (
      <div
        style={{ scrollbarGutter: "stable" }}
        className="px-3 pt-1.5 h-[42px] shrink-0 overflow-y-auto overflow-x-hidden select-none z-20 custom-scrollbar"
      >
        <div
          style={{
            background: isDark
              ? "hsla(var(--ambient-hue, 38), calc(14% * var(--ambient-sat, 1)), 14%, 0.94)"
              : "hsla(var(--ambient-hue, 38), calc(12% * var(--ambient-sat, 1)), 97.5%, 0.96)",
          }}
          className={`grid items-center h-9 px-1 text-[11px] text-[#64748B] dark:text-[#94A3B8] font-semibold uppercase tracking-wider border border-slate-900/[0.07] dark:border-white/[0.08] shadow-[inset_0_1px_0_rgba(255,255,255,0.95),0_1px_2px_rgba(15,23,42,0.015)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.05),0_1px_2px_rgba(0,0,0,0.3)] rounded-[10px] w-full transition-[grid-template-columns] duration-150 ${
            candidateMode
              ? "grid-cols-[32px_40px_28fr_28fr_26fr_18fr]"
              : "grid-cols-[32px_40px_21fr_21fr_19fr_13fr_13fr_13fr]"
          }`}
        >
          <div className="w-[32px] px-1 flex items-center justify-center">
            <HeaderCol1MorphCell
              isCheckboxActive={isCheckboxActive}
              isChecked={candidateMode ? isAllSelectableChecked : isAllBatchChecked}
              isIndeterminate={!candidateMode && isBatchIndeterminate}
              disabled={candidateMode ? effectiveCandidates.length === 0 : filteredTracks.length === 0}
              ariaLabel={
                candidateMode
                  ? isAllSelectableChecked
                    ? t("library.columns.deselectAll")
                    : t("library.columns.selectAllCandidates")
                  : isAllBatchChecked
                  ? t("library.columns.deselectAll")
                  : t("library.columns.selectAllVisible")
              }
              onClick={candidateMode ? handleToggleSelectAll : handleToggleAllBatchTracks}
              isSortable={canClickSort}
              baseOrder={currentSortState?.baseOrder ?? "added"}
              isVisualSortActive={Boolean(activeVisualSort)}
              onToggleBaseOrder={handleToggleBaseOrder}
            />
          </div>

          <div className="w-[40px] px-1" />

          {renderHeaderCol("title", t("library.columns.title"), "left", "px-3 text-left truncate min-w-0")}

          {renderHeaderCol("album", t("library.columns.album"), "left", "px-3 text-left truncate min-w-0")}

          {renderHeaderCol("artist", t("library.columns.artist"), "left", "px-3 text-left truncate min-w-0")}

          {renderHeaderCol("duration", t("library.columns.duration"), "center", "px-1 text-center whitespace-nowrap overflow-hidden min-w-0")}

          <div
            className={`text-center whitespace-nowrap overflow-hidden min-w-0 px-1 ${
              candidateMode ? "hidden" : ""
            }`}
          >
            {t("library.columns.favorite")}
          </div>

          <div
            className={`text-center whitespace-nowrap overflow-hidden min-w-0 px-1 ${
              candidateMode ? "hidden" : ""
            }`}
          >
            {t("library.columns.format")}
          </div>
        </div>
      </div>
    );
  };

  const renderFullEmptyContent = () => {
    if (normalEmptyKind === "loading") {
      return (
        <div className="flex items-center justify-center text-xs text-slate-500 dark:text-[#94A3B8]">
          {t("library.empty.loading")}
        </div>
      );
    }

    if (normalEmptyKind === "zero") {
      return (
        <div className="flex flex-col items-center justify-center text-xs text-slate-500 dark:text-[#94A3B8] gap-3 p-6 text-center -translate-y-4">
          <div className="quartz-empty-icon">
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M9 18V5l12-2v13" />
              <circle cx="6" cy="18" r="3" />
              <circle cx="18" cy="16" r="3" />
            </svg>
          </div>
          <div className="flex flex-col items-center gap-1">
            <p className="font-semibold text-slate-700 dark:text-[#E2E8F0] text-sm">
              {t("library.empty.noTracks")}
            </p>
            <p className="text-[11px] text-slate-400 dark:text-[#94A3B8] max-w-md leading-relaxed">
              {t("library.empty.noTracksHint")}
            </p>
          </div>
        </div>
      );
    }

    if (normalEmptyKind === "no-search") {
      return (
        <div className="flex flex-col items-center justify-center text-xs text-slate-400 dark:text-[#94A3B8] gap-2.5 p-6 text-center -translate-y-4">
          <div className="quartz-empty-icon">
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="11" cy="11" r="8" />
              <line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
          </div>
          <span>{t("library.empty.noSearchMatch", { query: searchQuery })}</span>
        </div>
      );
    }

    if (normalEmptyKind === "favorites-empty") {
      return (
        <div className="flex flex-col items-center justify-center text-xs text-slate-500 dark:text-[#94A3B8] gap-3 p-6 text-center -translate-y-4">
          <div className="quartz-empty-icon">
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
            </svg>
          </div>
          <div className="flex flex-col items-center gap-1">
            <p className="font-semibold text-slate-700 dark:text-[#E2E8F0] text-sm">
              {t("library.empty.noFavorites")}
            </p>
            <p className="text-[11px] text-slate-400 dark:text-[#94A3B8] max-w-md leading-relaxed">
              {t("library.empty.noFavoritesHint")}
            </p>
          </div>
        </div>
      );
    }

    if (normalEmptyKind === "queue-empty") {
      return (
        <div className="flex flex-col items-center justify-center text-xs text-slate-500 dark:text-[#94A3B8] gap-3 p-6 text-center -translate-y-4">
          <div className="quartz-empty-icon">
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M21 15V6" />
              <path d="M18.5 18a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z" />
              <path d="M12 12H3" />
              <path d="M16 6H3" />
              <path d="M12 18H3" />
            </svg>
          </div>
          <div className="flex flex-col items-center gap-1">
            <p className="font-semibold text-slate-700 dark:text-[#E2E8F0] text-sm">
              {t("library.empty.emptyQueue")}
            </p>
            <p className="text-[11px] text-slate-400 dark:text-[#94A3B8] max-w-md leading-relaxed">
              {t("library.empty.emptyQueueHint")}
            </p>
          </div>
        </div>
      );
    }

    if (normalEmptyKind === "recent-empty") {
      return (
        <div className="flex flex-col items-center justify-center text-xs text-slate-500 dark:text-[#94A3B8] gap-3 p-6 text-center -translate-y-4">
          <div className="quartz-empty-icon">
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="9" />
              <polyline points="12 7 12 12 15.5 14" />
            </svg>
          </div>
          <div className="flex flex-col items-center gap-1">
            <p className="font-semibold text-slate-700 dark:text-[#E2E8F0] text-sm">
              {t("library.empty.noRecent")}
            </p>
            <p className="text-[11px] text-slate-400 dark:text-[#94A3B8] max-w-md leading-relaxed">
              {t("library.empty.noRecentHint")}
            </p>
          </div>
        </div>
      );
    }

    if (normalEmptyKind === "playlist-empty") {
      return (
        <div className="flex flex-col items-center justify-center text-xs text-slate-500 dark:text-[#94A3B8] gap-3 p-6 text-center -translate-y-4">
          <div className="quartz-empty-icon">
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <line x1="8" y1="6" x2="21" y2="6" />
              <line x1="8" y1="12" x2="21" y2="12" />
              <line x1="8" y1="18" x2="21" y2="18" />
              <line x1="3" y1="6" x2="3.01" y2="6" />
              <line x1="3" y1="12" x2="3.01" y2="12" />
              <line x1="3" y1="18" x2="3.01" y2="18" />
            </svg>
          </div>
          <div className="flex flex-col items-center gap-1">
            <p className="font-semibold text-slate-700 dark:text-[#E2E8F0] text-sm">
              {t("library.empty.emptyPlaylist")}
            </p>
            <p className="text-[11px] text-slate-400 dark:text-[#94A3B8] max-w-md leading-relaxed">
              {t("library.empty.emptyPlaylistHint")}
            </p>
          </div>
        </div>
      );
    }

    return null;
  };

  const handleCancelRename = useCallback(() => {
    setEditingPlaylistId(null);
  }, []);

  const panelBody = (
        <div className="flex-1 min-h-0 flex overflow-hidden relative">
          {/* 绑定 visualCategory 使侧栏激活滑块与点击同步响应，不等待列表切页完成 */}
          <LibrarySidebar
            totalTrackCount={tracks.length}
            favoriteCount={favoriteCount}
            queueCount={playbackQueue.length}
            recentCount={recentTracks.length}
            playlists={playlists}
            activeCategory={visualCategory}
            setActiveCategory={handleSelectCategory}
            onCreatePlaylist={handleCreatePlaylistDirect}
            onContextMenuPlaylist={handleContextMenuPlaylist}
            onContextMenuQueue={handleContextMenuQueue}
            onContextMenuRecent={handleContextMenuRecent}
            contextMenuTargetKey={contextMenuSidebarKey}
            editingPlaylistId={editingPlaylistId}
            editingPlaylistName={editingPlaylistName}
            setEditingPlaylistName={setEditingPlaylistName}
            onSaveRename={handleSaveRename}
            onCancelRename={handleCancelRename}
          />

          <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-white/55 dark:bg-[#0D1320]/55 relative">
            <AnimatePresence initial={false}>
              {headerViewMeta && (() => {
                const actionMeta = visualHeaderMeta ?? headerViewMeta;
                const kind = actionMeta.headerKind;
                const actionPlaylist = actionMeta.playlist;
                const isRecededByPicker =
                  (kind === "queue" || kind === "playlist" || kind === "favorites") &&
                  isBatchPickerOpen;
                const hasTracks = actionMeta.hasActionTracks;
                const slot2Role = kind === "queue" ? "clear-queue" : "shuffle";
                const slot2Label =
                  slot2Role === "clear-queue"
                    ? t("library.actions.clearQueue")
                    : t("library.actions.shuffle");
                const slot3Role =
                  kind === "recent"
                    ? "clear-recent"
                    : kind === "all"
                    ? "add-folder"
                    : "add-tracks";
                const slot3Label =
                  slot3Role === "clear-recent"
                    ? t("library.actions.clearRecent")
                    : slot3Role === "add-folder"
                    ? t("library.actions.addFolder")
                    : isBatchPickerOpen
                    ? t("library.actions.cancelAdd")
                    : t("library.actions.addTracks");
                const slot3Disabled =
                  slot3Role === "clear-recent"
                    ? recentTracks.length === 0
                    : slot3Role === "add-folder"
                    ? isAddingFolder
                    : false;

                return (
                <motion.div
                  key="playlist-header-shell"
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 88, opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{ type: "spring", stiffness: 420, damping: 34, mass: 0.7 }}
                  className="overflow-hidden border-b border-slate-900/[0.085] dark:border-white/[0.085] shrink-0 bg-white/40 dark:bg-[#111827]/45"
                >
                  <div className="h-[88px] px-4 flex items-center justify-between">
                    {/* 歌单重命名仅通过侧边栏右键菜单触发，此处标题不绑定双击编辑 */}
                    <div className="min-w-0 flex-1 pr-4 overflow-hidden relative h-16 flex items-center">
                      <div className="flex items-center gap-3.5 min-w-0 w-full">
                        <PlaylistCollageCover
                          tracks={actionMeta.headerCoverTracks}
                          currentTrackId={currentTrack?.id ?? null}
                          currentCoverUrl={currentCoverUrl}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="h-[24px] flex items-center min-w-0">
                            <h2 className="w-full min-w-0 font-bold text-slate-800 dark:text-[#F1F5F9] text-lg select-none cursor-default m-0 p-0 leading-tight flex items-center">
                              <FeatheredSweepText
                                text={actionMeta.headerTitle}
                                sweepKey={actionMeta.headerViewId}
                                exitDuration={0.08}
                                enterDuration={0.17}
                                featherPx={22}
                                constrainMaxWidth
                                className="leading-tight"
                              >
                                <ScrollFadeText
                                  key={actionMeta.headerViewId}
                                  text={actionMeta.headerTitle}
                                  className="max-w-full font-bold text-slate-800 dark:text-[#F1F5F9] text-lg"
                                  maskWidth={18}
                                >
                                  {actionMeta.headerTitle}
                                </ScrollFadeText>
                              </FeatheredSweepText>
                            </h2>
                          </div>

                          <div className="h-[18px] mt-0.5 flex items-center">
                            <p className="text-xs text-slate-400 dark:text-[#94A3B8] font-sans tabular-nums select-none whitespace-nowrap">
                              <FeatheredSweepText
                                text={actionMeta.headerSubtitle}
                                exitDuration={0.08}
                                enterDuration={0.17}
                                featherPx={18}
                                className="leading-normal"
                              />
                            </p>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={!hasTracks}
                            onClick={() => {
                              if (kind === "queue") {
                                if (playbackQueue.length > 0) {
                                  playTrack(playbackQueue[0]);
                                }
                              } else if (kind === "all") {
                                const targetTracks =
                                  activeCategory === visualCategory ? sortedSourceTracks : tracks;
                                if (targetTracks.length > 0) {
                                  playTrack(targetTracks[0], targetTracks, t("library.categories.all"));
                                }
                              } else if (kind === "favorites") {
                                const targetTracks =
                                  activeCategory === visualCategory ? sortedSourceTracks : favoriteTracks;
                                if (targetTracks.length > 0) {
                                  playTrack(targetTracks[0], targetTracks, t("library.categories.favorites"));
                                }
                              } else if (kind === "recent") {
                                const targetTracks =
                                  activeCategory === visualCategory ? sortedSourceTracks : recentTracks;
                                if (targetTracks.length > 0) {
                                  playTrack(targetTracks[0], targetTracks, t("library.categories.recent"));
                                }
                              } else if (actionPlaylist) {
                                playPlaylist(actionPlaylist.id, 0, false);
                              }
                            }}
                            className={`quartz-btn px-3.5 whitespace-nowrap ${
                              isRecededByPicker ? "quartz-btn-receded" : "quartz-btn-primary"
                            }`}
                          >
                            <svg
                              width="12"
                              height="12"
                              viewBox="0 0 24 24"
                              fill="currentColor"
                              stroke="none"
                              className={`shrink-0 transition-colors ${
                                !hasTracks
                                  ? "text-slate-400/85 dark:text-white/30"
                                  : isRecededByPicker
                                  ? "text-slate-400 dark:text-[#64748B]"
                                  : "text-slate-800 dark:text-[#F1F5F9]"
                              }`}
                            >
                              <polygon points="5 3 19 12 5 21 5 3" />
                            </svg>
                            <span>{t("library.actions.playAll")}</span>
                          </button>

                          <button
                            type="button"
                            disabled={!hasTracks}
                            onClick={() => {
                              if (kind === "queue") {
                                clearQueue();
                                toast.info(t("library.toast.queueCleared"));
                              } else if (kind === "all" || kind === "favorites" || kind === "recent") {
                                const fallbackTracks =
                                  kind === "all"
                                    ? tracks
                                    : kind === "favorites"
                                    ? favoriteTracks
                                    : recentTracks;
                                const targetTracks =
                                  activeCategory === visualCategory ? sortedSourceTracks : fallbackTracks;
                                if (targetTracks.length === 0) return;
                                const randIdx =
                                  targetTracks.length > 1
                                    ? Math.floor(Math.random() * targetTracks.length)
                                    : 0;
                                const ctxName =
                                  kind === "all"
                                    ? t("library.categories.all")
                                    : kind === "favorites"
                                    ? t("library.categories.favorites")
                                    : t("library.categories.recent");
                                setPlayMode("shuffle");
                                playTrack(targetTracks[randIdx], targetTracks, ctxName);
                              } else if (actionPlaylist) {
                                playPlaylist(actionPlaylist.id, 0, true);
                              }
                            }}
                            className={`group quartz-btn min-w-[94px] px-3 whitespace-nowrap ${
                              isRecededByPicker
                                ? "quartz-btn-receded"
                                : slot2Role === "clear-queue"
                                ? "quartz-btn-danger-subtle"
                                : "quartz-btn-secondary"
                            }`}
                          >
                            <span className="relative w-[13px] h-[13px] shrink-0 flex items-center justify-center">
                              <AnimatePresence mode="wait" initial={false}>
                                <motion.span
                                  key={slot2Role}
                                  initial={{ opacity: 0, scale: 0.65, rotate: -14 }}
                                  animate={{
                                    opacity: 1,
                                    scale: 1,
                                    rotate: 0,
                                    transition: HEADER_ICON_TRANSITION.enter,
                                  }}
                                  exit={{
                                    opacity: 0,
                                    scale: 0.65,
                                    rotate: 14,
                                    transition: HEADER_ICON_TRANSITION.exit,
                                  }}
                                  className="absolute inset-0 inline-flex items-center justify-center transform-gpu"
                                >
                                  {slot2Role === "clear-queue" ? (
                                    <HeaderTrashIcon />
                                  ) : (
                                    <svg
                                      width="13"
                                      height="13"
                                      viewBox="0 0 24 24"
                                      fill="none"
                                      stroke="currentColor"
                                      strokeWidth="2.0"
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      className={`shrink-0 transition-colors ${
                                        !hasTracks
                                          ? "text-slate-400/85 dark:text-white/30"
                                          : isRecededByPicker
                                          ? "text-slate-400 dark:text-[#64748B]"
                                          : "text-slate-500 dark:text-[#94A3B8] group-hover:text-slate-800 dark:group-hover:text-[#F1F5F9]"
                                      }`}
                                    >
                                      <polyline points="16 3 21 3 21 8" />
                                      <line x1="4" y1="20" x2="21" y2="3" />
                                      <polyline points="21 16 21 21 16 21" />
                                      <line x1="15" y1="15" x2="21" y2="21" />
                                      <line x1="4" y1="4" x2="9" y2="9" />
                                    </svg>
                                  )}
                                </motion.span>
                              </AnimatePresence>
                            </span>
                            <span className="relative h-4 inline-flex items-center justify-center">
                              <FeatheredSweepText
                                text={slot2Label}
                                align="center"
                                exitDuration={0.08}
                                enterDuration={0.17}
                                featherPx={20}
                                className="leading-none"
                              />
                            </span>
                          </button>

                          <button
                            type="button"
                            disabled={slot3Disabled}
                            onClick={async () => {
                              if (slot3Role === "clear-recent") {
                                try {
                                  await clearRecentTracks();
                                  toast.info(t("library.toast.recentCleared"));
                                } catch {
                                  toast.error(t("library.toast.clearFailed"));
                                }
                              } else if (slot3Role === "add-folder") {
                                await handleAddFolderToLibrary();
                              } else if (!isBatchPickerOpen) {
                                handleOpenBatchPicker();
                              } else {
                                closeBatchPicker();
                              }
                            }}
                            className={`group quartz-btn min-w-[94px] px-3 whitespace-nowrap ${
                              slot3Role === "clear-recent"
                                ? "quartz-btn-danger-subtle"
                                : "quartz-btn-secondary"
                            }`}
                          >
                            <span className="relative w-[13px] h-[13px] shrink-0 flex items-center justify-center">
                              <AnimatePresence mode="wait" initial={false}>
                                <motion.span
                                  key={slot3Role}
                                  initial={{ opacity: 0, scale: 0.65, rotate: -14 }}
                                  animate={{
                                    opacity: 1,
                                    scale: 1,
                                    rotate: 0,
                                    transition: HEADER_ICON_TRANSITION.enter,
                                  }}
                                  exit={{
                                    opacity: 0,
                                    scale: 0.65,
                                    rotate: 14,
                                    transition: HEADER_ICON_TRANSITION.exit,
                                  }}
                                  className="absolute inset-0 inline-flex items-center justify-center transform-gpu"
                                >
                                  {slot3Role === "clear-recent" ? (
                                    <HeaderTrashIcon />
                                  ) : slot3Role === "add-folder" ? (
                                    <svg
                                      width="13"
                                      height="13"
                                      viewBox="0 0 24 24"
                                      fill="none"
                                      stroke="currentColor"
                                      strokeWidth="2.0"
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      className="shrink-0 text-slate-500 dark:text-[#94A3B8] group-hover:text-slate-800 dark:group-hover:text-[#F1F5F9] transition-colors"
                                    >
                                      <path d="M12 10v6" />
                                      <path d="M9 13h6" />
                                      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                                    </svg>
                                  ) : (
                                    <motion.svg
                                      animate={{ rotate: isBatchPickerOpen ? 45 : 0 }}
                                      transition={{ type: "spring", stiffness: 440, damping: 28 }}
                                      width="13"
                                      height="13"
                                      viewBox="0 0 24 24"
                                      fill="none"
                                      stroke="currentColor"
                                      strokeWidth="2.0"
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      className="shrink-0 text-slate-500 dark:text-[#94A3B8] group-hover:text-slate-800 dark:group-hover:text-[#F1F5F9] transition-colors transform-gpu"
                                    >
                                      <line x1="12" y1="5" x2="12" y2="19" />
                                      <line x1="5" y1="12" x2="19" y2="12" />
                                    </motion.svg>
                                  )}
                                </motion.span>
                              </AnimatePresence>
                            </span>
                            <span className="relative h-4 inline-grid place-items-center">
                              <span className="col-start-1 row-start-1 inline-flex items-center justify-center">
                                <FeatheredSweepText
                                  text={slot3Label}
                                  align="center"
                                  exitDuration={0.08}
                                  enterDuration={0.17}
                                  featherPx={20}
                                  className="leading-none"
                                />
                              </span>
                              {slot3Role === "add-tracks" && (
                                <>
                                  <span
                                    aria-hidden="true"
                                    className="col-start-1 row-start-1 invisible select-none pointer-events-none whitespace-nowrap leading-none"
                                  >
                                    {t("library.actions.addTracks")}
                                  </span>
                                  <span
                                    aria-hidden="true"
                                    className="col-start-1 row-start-1 invisible select-none pointer-events-none whitespace-nowrap leading-none"
                                  >
                                    {t("library.actions.cancelAdd")}
                                  </span>
                                </>
                              )}
                            </span>
                          </button>
                    </div>
                  </div>
                </motion.div>
                );
              })()}
            </AnimatePresence>

            <div data-library-split-pane="true" className="flex-1 min-h-0 flex flex-row overflow-hidden relative bg-white dark:bg-[#0E1422]">
              {/* 全宽独立空状态层：绝对定位覆盖 split-pane，避免受表头高度与右侧抽屉伸缩挤压 */}
              <AnimatePresence
                initial={false}
                custom={{ instant: transitionState.instant }}
              >
                {showFullEmptyOverlay && (
                  <motion.div
                    key={emptyOverlayKey}
                    custom={{ instant: transitionState.instant }}
                    variants={emptyOverlayExitVariants}
                    initial={
                      !isMountedRef.current || transitionState.instant
                        ? false
                        : { opacity: 0, y: transitionState.y }
                    }
                    animate={{
                      opacity: 1,
                      x: 0,
                      y: 0,
                      transition: {
                        duration: transitionState.instant ? 0 : 0.16,
                        ease: [0.22, 1, 0.36, 1],
                      },
                    }}
                    exit="exit"
                    className="absolute inset-0 z-10 flex items-center justify-center transform-gpu"
                  >
                    <motion.div
                      style={
                        isCollectionCategory(activeCategory)
                          ? { opacity: listBodyOpacityMv, y: listBodyYMv }
                          : undefined
                      }
                      className="w-full h-full flex items-center justify-center transform-gpu"
                    >
                      <div className="inline-flex items-center justify-center max-w-full">
                        {renderFullEmptyContent()}
                      </div>
                    </motion.div>
                  </motion.div>
                )}
              </AnimatePresence>

              <div data-library-left-pane="true" className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden bg-white dark:bg-[#0E1422] relative">
                {!showFullEmptyOverlay && (
                  <>
                    {showDockedTableHeader && (
                      <motion.div
                        style={{ opacity: tableHeaderOpacityMv }}
                        className="relative shrink-0 z-20 overflow-hidden transform-gpu"
                      >
                        {renderQuartzTableHeader(isShowingCandidateView)}
                      </motion.div>
                    )}

                    <motion.div
                      style={{ opacity: listBodyOpacityMv, y: listBodyYMv }}
                      className="flex-1 min-h-0 flex flex-col overflow-hidden transform-gpu"
                    >
                      <div
                        ref={normalListScrollRef}
                        onScroll={(e) => {
                          if (
                            !isShowingCandidateView &&
                            !showFullEmptyOverlay &&
                            filteredTracks.length > 0 &&
                            collectionPhaseRef.current !== "exiting" &&
                            bodyViewKey.startsWith("normal-")
                          ) {
                            sessionLastLibraryView = {
                              key: bodyViewKey,
                              scrollTop: e.currentTarget.scrollTop,
                            };
                          }
                        }}
                        style={
                          isShowingCandidateView && effectiveCandidates.length === 0
                            ? undefined
                            : { scrollbarGutter: "stable" }
                        }
                        className={`flex-1 min-h-0 overflow-y-auto overflow-x-hidden flex flex-col custom-scrollbar relative ${
                          isShowingCandidateView && effectiveCandidates.length === 0
                            ? "px-3 py-0"
                            : "px-3 pb-1.5 pt-1"
                        }`}
                      >
                        <motion.div
                          key={bodyViewKey}
                          initial={
                            !isMountedRef.current ||
                            transitionState.instant ||
                            (transitionState.x === 0 && transitionState.y === 0)
                              ? false
                              : {
                                  opacity: 0,
                                  x: transitionState.x,
                                  y: transitionState.y,
                                }
                          }
                          animate={{
                            opacity: 1,
                            x: 0,
                            y: 0,
                          }}
                          transition={
                            transitionState.instant
                              ? { duration: 0 }
                              : {
                                  duration: 0.15,
                                  ease: [0.22, 1, 0.36, 1],
                                }
                          }
                          className="w-full flex-1 flex flex-col transform-gpu"
                        >
                        {isShowingCandidateView ? (
                          <div className="flex-1 flex flex-col">
                            <BatchAddCandidateRows
                              filteredCandidates={effectiveCandidates}
                              unaddedTracksCount={unaddedTracks.length}
                              isLibraryEmpty={tracks.length === 0}
                              selectedIds={batchSelectedIds}
                              onToggleSelect={handleToggleBatchSelect}
                              renderCoverThumb={renderCandidateCoverThumb}
                              scrollContainerRef={normalListScrollRef}
                              resetKey={bodyViewKey}
                              emptyTargetLabel={
                                isQueueView
                                  ? t("library.categories.queue")
                                  : isFavoritesView
                                  ? t("library.categories.favorites")
                                  : t("library.categories.thisPlaylist")
                              }
                            />
                          </div>
                        ) : (
                          <div
                            style={{ height: `${virtualTotalHeight}px` }}
                            className="relative w-full text-xs text-left select-none"
                          >
                            {filteredTracks.slice(virtualStartIndex, virtualEndIndex).map((track, offset) => {
                              const idx = virtualStartIndex + offset;
                              const isCurrent = currentTrack?.id === track.id;
                              const isContextActive = contextMenuTrackId === track.id;
                              const isBatchSelected = isBatchSelectMode && batchSelectedTrackIds.has(track.id);

                              return (
                                <LibraryTrackRow
                                  key={`${activeCategory}-${track.id}`}
                                  track={track}
                                  index={idx}
                                  topPx={idx * 48}
                                  isCurrent={isCurrent}
                                  isPlaying={isCurrent && isPlaying}
                                  currentCoverUrl={isCurrent ? currentCoverUrl : null}
                                  isContextActive={isContextActive}
                                  isBatchSelectMode={isBatchSelectMode}
                                  isBatchSelected={isBatchSelected}
                                  onRowClick={handleRowClick}
                                  onRowDoubleClick={handleRowDoubleClick}
                                  onRowContextMenu={handleRowContextMenu}
                                  onSingleClickPlay={handleSingleClickPlayMemo}
                                  onToggleCurrentTrack={handleToggleCurrentTrack}
                                  onToggleFavorite={toggleFavorite}
                                />
                              );
                            })}
                          </div>
                        )}
                        </motion.div>
                      </div>
                    </motion.div>
                  </>
                )}
              </div>

              <AnimatePresence initial={false}>
                {isShowingCandidateView &&
                  pickerHasDrawer &&
                  (Boolean(currentPlaylist) || isQueueView || isFavoritesView) && (
                  <BatchAddFilterDrawer
                    key="batch-add-filter-drawer"
                    selectablePlaylists={selectablePlaylists}
                    playlistTracksMap={playlistTracksMap}
                    fetchPlaylistTracks={fetchPlaylistTracks}
                    unaddedTracksCount={unaddedTracks.length}
                    unaddedFavoritesCount={unaddedFavorites.length}
                    hideFavoritesFilter={isFavoritesView}
                    search={pickerSearch}
                    onSearchChange={setPickerSearch}
                    filterType={visualPickerFilterType}
                    onFilterTypeChange={handleChangePickerFilter}
                    selectedCount={batchSelectedIds.size}
                    onConfirmAdd={handleConfirmBatchAdd}
                    onClose={closeBatchPicker}
                    enterDelay={0}
                    enterDuration={COLLECTION_ENTER_SEC}
                    exitDuration={COLLECTION_ENTER_SEC}
                  />
                )}
              </AnimatePresence>
            </div>
          </div>
        </div>
  );

  return (
    <>
      {headless ? (
        panelBody
      ) : (
        <UnifiedStageModal
          id="library"
          title={t("library.title")}
          icon={
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="9.5" />
              <circle cx="12" cy="12" r="2.6" />
              <path d="M12 6a6 6 0 0 1 6 6" />
            </svg>
          }
          headerRightExtra={<LibraryHeaderControls />}
          onClose={onClose}
          maxWidthClass="max-w-3xl"
          maxHeightPx={508}
          collapseTarget={collapseTarget}
          openedFromTooltip={openedFromTooltip}
          getCollapseTarget={getCollapseTarget}
          shouldRestoreHoverOnDockExit={shouldRestoreHoverOnDockExit}
          onRestoreTooltipInstant={onRestoreTooltipInstant}
        >
          {panelBody}
        </UnifiedStageModal>
      )}

      {contextMenuState && (
        <QuartzContextMenu
          open={contextMenuState.open}
          menuKey={contextMenuState.menuKey}
          x={contextMenuState.x}
          y={contextMenuState.y}
          items={contextMenuState.items}
          onDismiss={handleDismissContextMenu}
          onReleaseHighlight={handleReleaseContextHighlight}
          onExitComplete={handleContextMenuExitComplete}
        />
      )}
    </>
  );
};
