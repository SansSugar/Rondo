import type { StateCreator } from "zustand";
import type { LyricLine, Playlist, RecentTrack, Track } from "../../types/library";
import type {
  LibraryBaseOrder,
  LibrarySortConfig,
  LibraryVisualSortField,
  PlaybackSessionConfig,
  PlayMode,
} from "../../types/settings";
import { translate } from "../../i18n";

export type { PlayMode };

export type SwitchDirection = "next" | "prev" | "direct";

export const PLAY_MODE_KEY_MAP: Record<PlayMode, string> = {
  "repeat-all": "playMode.repeatAll",
  "repeat-one": "playMode.repeatOne",
  "shuffle": "playMode.shuffle",
  "sequential": "playMode.sequential",
  "single-stop": "playMode.singleStop",
};

export function getPlayModeLabel(mode: PlayMode, localeOverride?: string): string {
  return translate(PLAY_MODE_KEY_MAP[mode], undefined, localeOverride);
}

export interface TracksSlice {
  tracks: Track[];
  recentTracks: RecentTrack[];
  activeCategory: "all" | "favorites" | "queue" | "recent" | string;
  searchQuery: string;
  librarySort: LibrarySortConfig;
  isLoading: boolean;

  fetchTracks: () => Promise<void>;
  fetchRecentTracks: () => Promise<void>;
  removeRecentTracks: (trackIds: number[]) => Promise<void>;
  clearRecentTracks: () => Promise<void>;
  scanFolder: (path: string) => Promise<number>;
  toggleFavorite: (trackId: number) => Promise<void>;
  batchSetFavorites: (trackIds: number[], isFavorite: boolean) => Promise<void>;
  /** 从持久化配置水合各视图排序规则 */
  hydrateSortConfig: (cfg?: Partial<LibrarySortConfig>) => void;
  /** 切换当前视图/歌单数据层 # 基准排序方式（添加时间 ↔ 音轨序号），返回切换后模式 */
  toggleBaseOrderForCategory: (category: string) => LibraryBaseOrder | null;
  /** 循环切换当前视图/歌单显示层表头排序：升序 → 降序 → 恢复默认 */
  cycleVisualSortForCategory: (category: string, field: LibraryVisualSortField) => void;
  setActiveCategory: (category: string) => void;
  setSearchQuery: (query: string) => void;
}

export interface PlaylistsSlice {
  playlists: Playlist[];
  playlistTracksMap: Record<number, Track[]>;
  currentPlaylistTracks: Track[];

  fetchPlaylists: () => Promise<void>;
  /** 拉取指定歌单曲目列表（按 playlistId 并发去重，内容未变时跳过 Store 更新） */
  fetchPlaylistTracks: (playlistId: number) => Promise<Track[]>;
  createPlaylist: (name: string) => Promise<number>;
  deletePlaylist: (playlistId: number) => Promise<void>;
  renamePlaylist: (playlistId: number, newName: string) => Promise<void>;
  addToPlaylist: (playlistId: number, trackId: number) => Promise<void>;
  addTracksToPlaylist: (playlistId: number, trackIds: number[]) => Promise<number>;
  removeFromPlaylist: (playlistId: number, trackId: number) => Promise<void>;
  removeTrackFromPlaylist: (playlistId: number, trackId: number) => Promise<void>;
  removeTracksFromPlaylist: (playlistId: number, trackIds: number[]) => Promise<void>;
  clearPlaylist: (playlistId: number) => Promise<void>;
  reorderPlaylistTracks: (playlistId: number, trackIds: number[]) => Promise<void>;
  playPlaylist: (playlistId: number, startIndex?: number, shuffle?: boolean) => Promise<void>;
}

export interface QueueSlice {
  playbackQueue: Track[];
  unshuffledQueue: Track[];
  queueContextName: string;
  playMode: PlayMode;

  /** 将指定曲目按序插队至当前播放曲目之后（去重并刷新无缝预加载） */
  insertNextInQueue: (tracks: Track[]) => { insertedCount: number; skippedCurrentOnly: boolean };
  /** 将指定曲目过滤去重后追加至播放列表末尾 */
  appendTracksToQueue: (tracks: Track[]) => { addedCount: number; skippedCount: number };
  /** 从播放列表移除指定曲目，返回实际移除数量 */
  removeTracksFromQueue: (trackIds: number[]) => number;
  /** 清空当前播放列表 */
  clearQueue: () => void;
  setPlayMode: (mode: PlayMode) => void;
  cyclePlayMode: () => PlayMode;
  /** 启动阶段从 `./data/config.json` 恢复播放模式、队列与上次曲目断点 */
  restoreSession: (
    playback: PlaybackSessionConfig,
    options?: { skipSnapshotSync?: boolean }
  ) => Promise<void>;
  /** 接管冷启动命令行传入并已起播的外部曲目队列，避免二次打断音频流 */
  adoptExternalLaunchTracks: (
    tracks: Track[],
    playMode?: PlayMode,
    options?: { skipSnapshotSync?: boolean }
  ) => Promise<void>;
  /** 计算并同步预加载下一曲至 C 层备用槽位，实现零间隙无缝切换 */
  syncPreloadNextTrack: () => Promise<void>;
}

export interface PlaybackSlice {
  currentTrack: Track | null;
  currentCoverUrl: string | null;
  currentLyrics: LyricLine[];
  isLyricsLoading: boolean;
  isCoverLoading: boolean;
  switchDirection: SwitchDirection;
  switchSeq: number;

  /** 切换并播放曲目：传入 newQueue 时覆写当前播放队列，否则仅切换曲目并保留原队列 */
  playTrack: (
    track: Track,
    newQueue?: Track[],
    contextName?: string,
    direction?: SwitchDirection,
    options?: { isAutoTrigger?: boolean }
  ) => Promise<void>;
  /** 按当前 playMode 切换下一曲；isAutoTrigger 为 true 时遵循 single-stop 与 repeat-one 策略 */
  playNextTrack: (isAutoTrigger?: boolean) => Promise<void>;
  playPreviousTrack: () => Promise<void>;
  fetchCover: (trackId: number) => Promise<string | null>;
  fetchLyrics: (trackId: number) => Promise<void>;
  /** 从后端快照恢复播放进度、当前曲目、封面与歌词（用于窗口冷启动或重载恢复） */
  syncFromSnapshot: (options?: { skipCover?: boolean }) => Promise<void>;
}

export type LibraryState = TracksSlice & PlaylistsSlice & QueueSlice & PlaybackSlice;

export type LibrarySliceCreator<T> = StateCreator<LibraryState, [], [], T>;
