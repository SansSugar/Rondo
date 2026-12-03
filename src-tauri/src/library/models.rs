use serde::{Deserialize, Serialize};

/// 曲库曲目模型，统一表示物理单曲与 CUE 分轨虚拟曲目（时长与偏移单位均为毫秒，时间戳为 Unix 秒）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Track {
    pub id: i64,
    pub file_path: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub genre: Option<String>,
    pub year: Option<u32>,
    pub track_number: Option<u32>,
    pub duration_ms: u32,
    pub bitrate: Option<u32>,
    pub sample_rate: Option<u32>,
    pub channels: Option<u8>,
    pub bit_depth: Option<u8>,
    pub format: String,
    pub file_size: u64,
    pub mtime: u64,
    /// CUE 分轨来源的 `.cue` 文件路径；物理单曲为 `None`。
    pub cue_sheet_path: Option<String>,
    /// CUE 分轨序号（从 1 开始）；物理单曲在数据库中归一化为 0。
    pub cue_index: Option<u32>,
    /// CUE 分轨起始偏移（毫秒）。
    pub cue_start_ms: Option<u32>,
    /// CUE 分轨结束偏移（毫秒），末轨取父音频总时长。
    pub cue_end_ms: Option<u32>,
    pub is_favorite: bool,
    #[serde(default)]
    pub favorite_added_at: Option<u64>,
    pub created_at: u64,
    pub updated_at: u64,
}

/// 最近播放曲目条目（平铺曲目元数据并附带播放次数与最近播放时间戳）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecentTrack {
    #[serde(flatten)]
    pub track: Track,
    pub play_count: u32,
    pub last_played_at: u64,
}

/// 歌单摘要信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Playlist {
    pub id: i64,
    pub name: String,
    pub path: Option<String>,
    pub track_count: u32,
    pub created_at: u64,
    pub updated_at: u64,
}

/// 监控的本地媒体目录。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MonitoredFolder {
    pub id: i64,
    pub path: String,
    pub is_monitored: bool,
    pub last_scanned_at: u64,
}

/// CUE 分轨解析结果中的单轨信息。
#[derive(Debug, Clone)]
pub struct CueTrackInfo {
    pub track_number: u32,
    pub title: String,
    pub performer: String,
    pub file_name: String,
    pub start_ms: u32,
    pub end_ms: Option<u32>,
}

/// CUE 文件解析结果。
#[derive(Debug, Clone)]
pub struct CueSheetInfo {
    pub album_title: String,
    pub album_performer: String,
    pub referenced_audio_file: String,
    pub tracks: Vec<CueTrackInfo>,
}
