import { Track } from "../types/library";
import {
  LibraryBaseOrder,
  LibrarySortConfig,
  LibraryViewSortState,
  LibraryVisualSortField,
  LibraryVisualSortRule,
} from "../types/settings";

import { getActiveLocaleBcp47, translate } from "../i18n";

const collatorCache = new Map<string, Intl.Collator>();

function getLocaleCollator(): Intl.Collator {
  const bcp47 = getActiveLocaleBcp47();
  let cached = collatorCache.get(bcp47);
  if (!cached) {
    cached = new Intl.Collator(bcp47, {
      numeric: true,
      sensitivity: "base",
    });
    collatorCache.set(bcp47, cached);
  }
  return cached;
}

export const DEFAULT_VIEW_SORT_STATE: LibraryViewSortState = {
  baseOrder: "added",
  visualSort: null,
};

export const DEFAULT_LIBRARY_SORT_CONFIG: LibrarySortConfig = {
  all: { baseOrder: "added", visualSort: null },
  favorites: { baseOrder: "added", visualSort: null },
  playlists: {},
};

export function getBaseOrderLabel(order: LibraryBaseOrder, localeOverride?: string): string {
  return translate(
    order === "track_number" ? "library.baseOrder.track_number" : "library.baseOrder.added",
    undefined,
    localeOverride
  );
}

const VALID_VISUAL_FIELDS = new Set<LibraryVisualSortField>([
  "title",
  "album",
  "artist",
  "duration",
]);

/** 判断指定侧边栏视图是否允许表头排序（播放列表与最近播放禁用排序）。 */
export function isSortableCategory(category: string): boolean {
  return (
    category === "all" ||
    category === "favorites" ||
    category.startsWith("playlist-")
  );
}

/** 清洗单视图双层排序状态，兼容旧版 config.json 残余字段。 */
export function sanitizeViewSortState(raw: unknown): LibraryViewSortState {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_VIEW_SORT_STATE };
  }
  const obj = raw as Record<string, unknown>;
  const baseOrder: LibraryBaseOrder =
    obj.baseOrder === "track_number" ? "track_number" : "added";

  let visualSort: LibraryVisualSortRule | null = null;
  if (obj.visualSort && typeof obj.visualSort === "object") {
    const vs = obj.visualSort as Record<string, unknown>;
    if (
      typeof vs.field === "string" &&
      VALID_VISUAL_FIELDS.has(vs.field as LibraryVisualSortField)
    ) {
      visualSort = {
        field: vs.field as LibraryVisualSortField,
        direction: vs.direction === "desc" ? "desc" : "asc",
      };
    }
  }

  return { baseOrder, visualSort };
}

/** 读取指定视图的持久化双层排序状态；不支持排序的视图返回 null。 */
export function getViewSortState(
  config: LibrarySortConfig,
  category: string
): LibraryViewSortState | null {
  if (!isSortableCategory(category)) {
    return null;
  }
  if (category === "all") {
    return config.all ?? DEFAULT_VIEW_SORT_STATE;
  }
  if (category === "favorites") {
    return config.favorites ?? DEFAULT_VIEW_SORT_STATE;
  }
  const plKey = category.replace("playlist-", "");
  return config.playlists[plKey] ?? DEFAULT_VIEW_SORT_STATE;
}

function compareNullableTrackNumberAsc(a: Track, b: Track): number {
  const aHas = typeof a.track_number === "number" && a.track_number > 0;
  const bHas = typeof b.track_number === "number" && b.track_number > 0;
  if (!aHas && !bHas) return 0;
  if (!aHas) return 1;
  if (!bHas) return -1;
  return (a.track_number as number) - (b.track_number as number);
}

function compareStableTail(a: Track, b: Track): number {
  const titleCmp = getLocaleCollator().compare(a.title, b.title);
  if (titleCmp !== 0) return titleCmp;
  return a.id - b.id;
}

/**
 * 第一层（数据层基准排序）：按添加时间（最新在后）或音轨序号（升序且无音轨号置底）排列。
 */
export function sortTracksByBaseOrder<T extends Track>(
  tracks: T[],
  baseOrder: LibraryBaseOrder,
  category: string
): T[] {
  const copy = tracks.slice();
  if (copy.length <= 1) {
    return copy;
  }

  if (baseOrder === "added") {
    if (category.startsWith("playlist-")) {
      // 自建歌单默认保持后端 SQLite playlist_tracks.position ASC（即加入歌单顺序，最新在后）
      return copy;
    }
    if (category === "favorites") {
      copy.sort((a, b) => {
        const aTs = a.favorite_added_at ?? a.created_at;
        const bTs = b.favorite_added_at ?? b.created_at;
        if (aTs !== bTs) return aTs - bTs;
        return a.id - b.id;
      });
      return copy;
    }
    // 全部歌曲：按入库添加时间升序（最早在前、最新在后）
    copy.sort((a, b) => {
      if (a.created_at !== b.created_at) return a.created_at - b.created_at;
      return a.id - b.id;
    });
    return copy;
  }

  // track_number：有效正整数升序，缺失或 <= 0 统一置底；平局按专辑 -> 歌名 -> id 稳定排序
  const collator = getLocaleCollator();
  copy.sort((a, b) => {
    const trkCmp = compareNullableTrackNumberAsc(a, b);
    if (trkCmp !== 0) return trkCmp;
    const albumCmp = collator.compare(a.album, b.album);
    if (albumCmp !== 0) return albumCmp;
    return compareStableTail(a, b);
  });
  return copy;
}

/**
 * 第二层（显示层双层排序）：先按数据层基准序排列，再叠加可选表头列排序（不修改原数组）。
 */
export function sortTracksForView<T extends Track>(
  tracks: T[],
  sortState: LibraryViewSortState | null,
  category: string
): T[] {
  if (!sortState || tracks.length <= 1) {
    return tracks.slice();
  }

  const baseSorted = sortTracksByBaseOrder(tracks, sortState.baseOrder, category);
  const visual = sortState.visualSort;
  if (!visual) {
    return baseSorted;
  }

  const dirFactor = visual.direction === "desc" ? -1 : 1;
  const collator = getLocaleCollator();

  baseSorted.sort((a, b) => {
    switch (visual.field) {
      case "title": {
        const cmp = collator.compare(a.title, b.title) * dirFactor;
        if (cmp !== 0) return cmp;
        const artistCmp = collator.compare(a.artist, b.artist);
        if (artistCmp !== 0) return artistCmp;
        const albumCmp = collator.compare(a.album, b.album);
        if (albumCmp !== 0) return albumCmp;
        const trkCmp = compareNullableTrackNumberAsc(a, b);
        if (trkCmp !== 0) return trkCmp;
        return a.id - b.id;
      }

      case "album": {
        const albumCmp = collator.compare(a.album, b.album) * dirFactor;
        if (albumCmp !== 0) return albumCmp;
        const trkCmp = compareNullableTrackNumberAsc(a, b);
        if (trkCmp !== 0) return trkCmp;
        return compareStableTail(a, b);
      }

      case "artist": {
        const artistCmp = collator.compare(a.artist, b.artist) * dirFactor;
        if (artistCmp !== 0) return artistCmp;
        const albumCmp = collator.compare(a.album, b.album);
        if (albumCmp !== 0) return albumCmp;
        const trkCmp = compareNullableTrackNumberAsc(a, b);
        if (trkCmp !== 0) return trkCmp;
        return compareStableTail(a, b);
      }

      case "duration": {
        const durCmp = (a.duration_ms - b.duration_ms) * dirFactor;
        if (durCmp !== 0) return durCmp;
        return compareStableTail(a, b);
      }

      default:
        return 0;
    }
  });

  return baseSorted;
}
