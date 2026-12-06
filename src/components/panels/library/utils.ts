import { Track, Playlist } from "../../../types/library";
import { LibrarySortConfig } from "../../../types/settings";
import {
  getViewSortState,
  matchesTrackSearch,
  sortTracksForView,
} from "../../../utils/trackSort";
import { translate } from "../../../i18n";
import { CoverCropResult, getCoverCropTransform } from "../../../utils/coverEdgeAnalyzer";

export const EMPTY_TRACKS: Track[] = [];

// 仿 Windows 11 设置切页动效参数：旧列表原地 80ms 加速淡出，新列表整块从下方 96px 处 280ms 刚体上浮到位
export const COLLECTION_EXIT_MS = 80;
export const COLLECTION_ENTER_SEC = 0.28;
export const COLLECTION_OPACITY_SEC = 0.06;
export const COLLECTION_ENTER_OFFSET_Y = 96;
export const COLLECTION_EXIT_EASE = [0.4, 0, 1, 1] as const;
export const COLLECTION_ENTER_EASE = [0.1, 0.9, 0.2, 1] as const;

export const HEADER_ICON_TRANSITION = {
  enter: { duration: 0.16, ease: [0.22, 1, 0.36, 1] as const },
  exit: { duration: 0.085, ease: [0.4, 0, 1, 1] as const },
};

// 全宽空状态层退场变体（通过 AnimatePresence custom 实时接收是否因集合内瞬切而退场）
export const emptyOverlayExitVariants = {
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

export const DEFAULT_COVER_CROP: CoverCropResult = {
  hasWhiteBorder: false,
  scale: 1.0,
  offsetXPercent: 0,
  offsetYPercent: 0,
};

export interface CollectionHeaderMeta {
  headerKind: "all" | "favorites" | "queue" | "recent" | "playlist";
  headerViewId: string;
  headerCoverTracks: Track[];
  headerTitle: string;
  headerSubtitle: string;
  playlist: Playlist | null;
  hasActionTracks: boolean;
  hasVisibleRows: boolean;
}

export type NormalEmptyKind =
  | "loading"
  | "zero"
  | "no-search"
  | "favorites-empty"
  | "queue-empty"
  | "recent-empty"
  | "playlist-empty";

// 返回分类在侧边栏中的垂直序数，用于计算切换位移方向
export function getCategoryOrder(cat: string, playlists: Playlist[]): number {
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
export function isCollectionCategory(cat: string): boolean {
  return (
    cat === "all" ||
    cat === "favorites" ||
    cat === "queue" ||
    cat === "recent" ||
    cat.startsWith("playlist-")
  );
}

export function resolveCollectionHeaderMeta(
  category: string,
  allTracks: Track[],
  playlists: Playlist[],
  playbackQueue: Track[],
  recentTracks: Track[],
  playlistTracksMap: Record<number, Track[]>,
  searchQuery: string,
  locale?: string,
  librarySort?: LibrarySortConfig
): CollectionHeaderMeta | null {
  const q = searchQuery.trim().toLowerCase();
  const hasVisibleMatch = (list: Track[]) => {
    if (list.length === 0) return false;
    if (!q) return true;
    return list.some((t) => matchesTrackSearch(t, q));
  };
  const orderCoverTracks = (list: Track[], cat: string): Track[] => {
    if (!librarySort || list.length <= 1) return list;
    const baseOrder = getViewSortState(librarySort, cat)?.baseOrder ?? "added";
    return sortTracksForView(list, { baseOrder, visualSort: null }, cat);
  };

  if (category === "all") {
    const totalDuration = allTracks.reduce((acc, t) => acc + t.duration_ms, 0);
    return {
      headerKind: "all",
      headerViewId: "all",
      headerCoverTracks: orderCoverTracks(allTracks, "all"),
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
      headerCoverTracks: orderCoverTracks(favTracks, "favorites"),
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
      headerCoverTracks: orderCoverTracks(plTracks, category),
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

export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
}

export function formatTotalDuration(ms: number, locale?: string): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return translate("library.durationHoursMinutes", { hours, minutes }, locale);
  }
  return translate("library.durationMinutesSeconds", { minutes, seconds }, locale);
}

export const keepGpuTransformTemplate = (_: unknown, generated: string) =>
  generated && generated !== "none" ? `${generated} translateZ(0)` : "translateZ(0)";

export function buildCoverImgTransform(crop?: CoverCropResult): string {
  const cropTransform = crop ? getCoverCropTransform(crop) : undefined;
  return cropTransform ? `${cropTransform} translateZ(0)` : "translateZ(0)";
}
