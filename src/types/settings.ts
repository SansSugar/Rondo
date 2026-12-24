import { EqPreset } from "./audio";

/** 后端 miniaudio 支持的 Windows 音频输出驱动类型。 */
export type AudioBackendType =
  | "WASAPI_Shared"
  | "WASAPI_Exclusive"
  | "DirectSound"
  | "WinMM";

/** 枚举到的音频输出设备信息。 */
export interface AudioOutputDevice {
  id: string;
  name: string;
  isDefault: boolean;
}

/** 底层音频输出实时运行状态。 */
export interface AudioOutputStatus {
  requestedBackend: AudioBackendType;
  effectiveBackend: AudioBackendType | "Null";
  bufferLatencyMs: number;
  actualBufferLatencyMs?: number;
  exclusiveFallback: boolean;
  requestedDeviceId: string | null;
  effectiveDeviceId: string | null;
  effectiveDeviceName: string;
  deviceFallback: boolean;
}

/** 窗口内快捷键绑定表，值为按键组合字符串（如 `"Ctrl + Right"`）。 */
export interface HotkeyConfig {
  playPause: string;
  previous: string;
  next: string;
  volumeUp: string;
  volumeDown: string;
  toggleMute: string;
  abRepeat: string;
}

/** Windows 系统原生全局热键绑定表（空字符串表示禁用该项）。 */
export interface GlobalHotkeyConfig {
  playPause: string;
  previous: string;
  next: string;
  volumeUp: string;
  volumeDown: string;
  toggleMute: string;
  abRepeat: string;
  toggleLyric: string;
}

/** 单项系统全局热键注册状态。 */
export interface GlobalHotkeyEntryStatus {
  action: keyof GlobalHotkeyConfig | string;
  combo: string;
  registered: boolean;
  conflict: boolean;
  error: string | null;
}

/** 录制阶段单次热键探测结果。 */
export interface GlobalHotkeyProbeResult {
  combo: string;
  available: boolean;
  conflict: boolean;
  reason: string | null;
}

export type ThemeMode = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export type LyricMode = "taskbar" | "desktop";

export type SpectrumMode = "pillars" | "ribbon";

export type PlayMode = "repeat-all" | "repeat-one" | "shuffle" | "sequential" | "single-stop";

/** 音乐库数据层基准排序方式（点击表头 # 切换）。 */
export type LibraryBaseOrder = "added" | "track_number";

/** 音乐库显示层表头可排序字段。 */
export type LibraryVisualSortField = "title" | "album" | "artist" | "duration";

export type SortDirection = "asc" | "desc";

export interface LibraryVisualSortRule {
  field: LibraryVisualSortField;
  direction: SortDirection;
}

export interface LibraryViewSortState {
  baseOrder: LibraryBaseOrder;
  visualSort: LibraryVisualSortRule | null;
}

export interface LibrarySortConfig {
  all: LibraryViewSortState;
  favorites: LibraryViewSortState;
  playlists: Record<string, LibraryViewSortState>;
}

/** 持久化的音频输出、界面视觉、双栖歌词与快捷键配置。 */
export interface SettingsConfig {
  audioBackend: AudioBackendType;
  /** 指定播放输出设备 ID（`null` 表示跟随系统默认设备） */
  audioDeviceId: string | null;
  /** 音频设备缓冲延迟（ms） */
  bufferLatencyMs: number;
  gaplessPlayback: boolean;
  /** 手动绑定歌词或封面时，自动复制到曲库目录并按歌曲名重命名后再绑定 */
  syncBoundMediaToLibrary: boolean;
  gaussianBokehBackground: boolean;
  themeMode: ThemeMode;
  /** 界面语言配置：`"system"` 表示跟随操作系统，或对应 `src/locales/*.json` 的语言代码 */
  language: string;
  /** 主舞台视觉频谱形态 */
  spectrumMode: SpectrumMode;
  /** 任务栏/桌面歌词窗口开关状态 */
  lyricWindowVisible: boolean;
  lyricPreferredMode: LyricMode;
  /** 任务栏歌词字号（px） */
  taskbarLyricFontSize: number;
  /** 桌面悬浮歌词字号（px） */
  desktopLyricFontSize: number;
  desktopLyricAlwaysOnTop: boolean;
  lyricLocked: boolean;
  lyricAutoHideOnFullscreen: boolean;
  hotkeys: HotkeyConfig;
  globalHotkeysEnabled: boolean;
  globalHotkeys: GlobalHotkeyConfig;
}

/** 持久化的 10 段均衡器与 ReplayGain 配置。 */
export interface EqConfig {
  enabled: boolean;
  preampEnabled: boolean;
  replayGainEnabled: boolean;
  activePreset: EqPreset | "Custom";
  bands: number[];
  customBands: number[];
}

/** 持久化的播放会话与队列状态。 */
export interface PlaybackSessionConfig {
  lastTrackId: number | null;
  queueTrackIds: number[];
  unshuffledQueueTrackIds?: number[];
  queueContextName: string;
  playMode: PlayMode;
}

/** 播放会话局部更新补丁。 */
export interface PlaybackSessionPatch {
  lastTrackId?: number;
  clearLastTrack?: boolean;
  queueTrackIds?: number[];
  unshuffledQueueTrackIds?: number[];
  queueContextName?: string;
  playMode?: PlayMode;
}

/** 对应 `./data/config.json` 的完整应用配置。 */
export interface AppConfig {
  volume: number;
  muted?: boolean;
  settings: SettingsConfig;
  eq: EqConfig;
  playback: PlaybackSessionConfig;
  librarySort?: LibrarySortConfig;
  dockButtonOrder: string[];
  desktopLyricPos?: [number, number] | null;
}

/** 单个音频/分轨格式的 HKCU 关联与默认应用状态。 */
export interface FormatAssociationItem {
  ext: string;
  registered: boolean;
  is_default: boolean;
}

/** 完整 Windows HKCU 文件关联状态快照。 */
export interface FileAssociationStatus {
  supported: boolean;
  has_any_registered: boolean;
  registered_exe_path: string | null;
  current_exe_path: string;
  path_mismatch: boolean;
  items: FormatAssociationItem[];
}

export type UpdateCheckStatus = "latest" | "update_available" | "repo_unavailable";

export interface UpdateCheckResult {
  current_version: string;
  status: UpdateCheckStatus;
  latest_version: string | null;
  release_name: string | null;
  release_notes: string | null;
  published_at: string | null;
  release_url: string | null;
  download_url: string | null;
  asset_name: string | null;
  asset_size: number | null;
  asset_digest: string | null;
  update_channel: "portable" | "installer";
  message: string | null;
}

export interface UpdateDownloadProgress {
  stage: "downloading" | "verifying" | "installing";
  downloaded_bytes: number;
  total_bytes: number | null;
  percent: number | null;
}
