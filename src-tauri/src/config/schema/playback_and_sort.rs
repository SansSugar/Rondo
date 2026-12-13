use std::collections::BTreeMap;
use serde::{Deserialize, Serialize};

pub(crate) fn default_queue_context_name() -> String {
    "__builtin:all".to_string()
}

fn default_play_mode() -> String {
    "repeat-all".to_string()
}

/// 播放会话断点与队列状态持久化配置。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackSessionConfig {
    #[serde(default)]
    pub last_track_id: Option<i64>,
    #[serde(default)]
    pub last_position_ms: u32,
    #[serde(default)]
    pub queue_track_ids: Vec<i64>,
    #[serde(default)]
    pub unshuffled_queue_track_ids: Vec<i64>,
    #[serde(default = "default_queue_context_name")]
    pub queue_context_name: String,
    #[serde(default = "default_play_mode")]
    pub play_mode: String,
}

impl Default for PlaybackSessionConfig {
    fn default() -> Self {
        Self {
            last_track_id: None,
            last_position_ms: 0,
            queue_track_ids: Vec::new(),
            unshuffled_queue_track_ids: Vec::new(),
            queue_context_name: default_queue_context_name(),
            play_mode: default_play_mode(),
        }
    }
}

impl PlaybackSessionConfig {
    pub fn sanitize_play_mode(mode: &str) -> String {
        match mode {
            "repeat-all" | "repeat-one" | "shuffle" | "sequential" | "single-stop" => {
                mode.to_string()
            }
            _ => default_play_mode(),
        }
    }

    pub fn sanitize(&mut self) {
        if let Some(id) = self.last_track_id {
            if id <= 0 {
                self.last_track_id = None;
                self.last_position_ms = 0;
            }
        } else {
            self.last_position_ms = 0;
        }
        self.queue_track_ids.retain(|&id| id > 0);
        self.unshuffled_queue_track_ids.retain(|&id| id > 0);
        if self.queue_context_name.trim().is_empty() {
            self.queue_context_name = default_queue_context_name();
        }
        self.play_mode = Self::sanitize_play_mode(&self.play_mode);
    }
}

/// 播放会话局部更新补丁。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackSessionPatch {
    #[serde(default)]
    pub last_track_id: Option<i64>,
    #[serde(default)]
    pub clear_last_track: Option<bool>,
    #[serde(default)]
    pub last_position_ms: Option<u32>,
    #[serde(default)]
    pub queue_track_ids: Option<Vec<i64>>,
    #[serde(default)]
    pub unshuffled_queue_track_ids: Option<Vec<i64>>,
    #[serde(default)]
    pub queue_context_name: Option<String>,
    #[serde(default)]
    pub play_mode: Option<String>,
}

fn default_base_order() -> String {
    "added".to_string()
}

fn default_visual_sort_direction() -> String {
    "asc".to_string()
}

/// 音乐库显示层表头排序规则（仅影响前端展示与加入播放队列时的顺序，不修改底层数据）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryVisualSortRule {
    pub field: String,
    #[serde(default = "default_visual_sort_direction")]
    pub direction: String,
}

impl LibraryVisualSortRule {
    pub fn sanitize(&mut self) -> bool {
        let valid_field = matches!(
            self.field.as_str(),
            "title" | "album" | "artist" | "duration"
        );
        if !valid_field {
            return false;
        }
        match self.direction.as_str() {
            "asc" | "desc" => {}
            _ => self.direction = default_visual_sort_direction(),
        }
        true
    }
}

/// 音乐库单视图双层排序状态：数据层 `#` 基准序 (`added` / `track_number`) + 可选显示层表头排序。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryViewSortState {
    #[serde(default = "default_base_order")]
    pub base_order: String,
    #[serde(default)]
    pub visual_sort: Option<LibraryVisualSortRule>,
}

impl Default for LibraryViewSortState {
    fn default() -> Self {
        Self {
            base_order: default_base_order(),
            visual_sort: None,
        }
    }
}

impl LibraryViewSortState {
    pub fn sanitize(&mut self) {
        match self.base_order.as_str() {
            "added" | "track_number" => {}
            _ => self.base_order = default_base_order(),
        }
        if let Some(ref mut rule) = self.visual_sort {
            if !rule.sanitize() {
                self.visual_sort = None;
            }
        }
    }
}

/// 音乐库按视图/歌单独立记忆的双层排序配置（全部歌曲、我的收藏及每个自建歌单各自独立）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySortConfig {
    #[serde(default)]
    pub all: LibraryViewSortState,
    #[serde(default)]
    pub favorites: LibraryViewSortState,
    #[serde(default)]
    pub playlists: BTreeMap<String, LibraryViewSortState>,
}

impl LibrarySortConfig {
    pub fn sanitize(&mut self) {
        self.all.sanitize();
        self.favorites.sanitize();
        self.playlists
            .retain(|k, _| k.parse::<i64>().map(|id| id > 0).unwrap_or(false));
        for state in self.playlists.values_mut() {
            state.sanitize();
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlaybackQueueFile {
    #[serde(default)]
    pub(crate) queue_track_ids: Vec<i64>,
    #[serde(default)]
    pub(crate) unshuffled_queue_track_ids: Vec<i64>,
}

impl PlaybackQueueFile {
    pub(crate) fn sanitize(&mut self) {
        self.queue_track_ids.retain(|&id| id > 0);
        self.unshuffled_queue_track_ids.retain(|&id| id > 0);
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.queue_track_ids.is_empty() && self.unshuffled_queue_track_ids.is_empty()
    }
}
