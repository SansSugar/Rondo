/** 媒体库曲目记录（对应 SQLite `tracks` 表及 `.cue` 虚拟分轨）。 */
export interface Track {
  id: number;
  file_path: string;
  title: string;
  artist: string;
  album: string;
  genre: string | null;
  year: number | null;
  track_number: number | null;
  /** 曲目时长（ms） */
  duration_ms: number;
  /** 比特率（kbps） */
  bitrate: number | null;
  /** 采样率（Hz） */
  sample_rate: number | null;
  channels: number | null;
  /** 采样位深（bit） */
  bit_depth: number | null;
  format: string;
  /** 文件大小（byte） */
  file_size: number;
  /** 文件最后修改时间（Unix 秒级时间戳） */
  mtime: number;
  cue_sheet_path: string | null;
  cue_index: number | null;
  /** `.cue` 分轨起始偏移（ms） */
  cue_start_ms: number | null;
  /** `.cue` 分轨结束偏移（ms） */
  cue_end_ms: number | null;
  is_favorite: boolean;
  /** 收藏添加时间（Unix 秒级时间戳） */
  favorite_added_at?: number | null;
  /** 记录创建时间（Unix 秒级时间戳） */
  created_at: number;
  /** 记录更新时间（Unix 秒级时间戳） */
  updated_at: number;
}

/** 最近播放曲目记录（扩展播放次数与最近播放时间戳）。 */
export interface RecentTrack extends Track {
  play_count: number;
  last_played_at: number;
}

/** 歌单摘要信息。 */
export interface Playlist {
  id: number;
  name: string;
  /** 关联的外部 `.m3u8` 文件路径，仅导入歌单非空 */
  path: string | null;
  track_count: number;
  /** 创建时间（Unix 秒级时间戳） */
  created_at: number;
  /** 更新时间（Unix 秒级时间戳） */
  updated_at: number;
}

/** 媒体库监听目录配置。 */
export interface MonitoredFolder {
  id: number;
  path: string;
  is_monitored: boolean;
  /** 最近扫描时间（Unix 秒级时间戳） */
  last_scanned_at: number;
}

/** 单行时间轴歌词条目。 */
export interface LyricLine {
  /** 触发时间戳（ms） */
  time_ms: number;
  /** 增强 LRC 句尾逐字时间戳（ms），用于提高间奏/尾奏起点精度 */
  end_time_ms?: number | null;
  text: string;
  translation?: string | null;
}
