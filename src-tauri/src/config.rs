use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::Arc;
use std::time::Duration;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

pub const EQ_BAND_COUNT: usize = 10;

pub const DEFAULT_DOCK_BUTTON_ORDER: [&str; 9] = [
    "library",
    "desktop-lyric",
    "favorite",
    "mode",
    "playback",
    "volume",
    "eq",
    "more",
    "settings",
];

fn default_volume() -> f32 {
    1.0
}

fn default_audio_backend() -> String {
    "WASAPI_Shared".to_string()
}

fn default_buffer_latency_ms() -> u32 {
    50
}

fn default_true() -> bool {
    true
}

fn default_lyric_preferred_mode() -> String {
    "taskbar".to_string()
}

fn default_theme_mode() -> String {
    "system".to_string()
}

fn default_language() -> String {
    "system".to_string()
}

fn default_taskbar_lyric_font_size() -> u32 {
    18
}

fn default_desktop_lyric_font_size() -> u32 {
    28
}

fn default_hotkey_play_pause() -> String {
    "Space".to_string()
}

fn default_hotkey_previous() -> String {
    "Ctrl + S".to_string()
}

fn default_hotkey_next() -> String {
    "Ctrl + F".to_string()
}

fn default_hotkey_volume_up() -> String {
    "Ctrl + E".to_string()
}

fn default_hotkey_volume_down() -> String {
    "Ctrl + D".to_string()
}

fn default_hotkey_toggle_mute() -> String {
    "Ctrl + X".to_string()
}

fn default_hotkey_ab_repeat() -> String {
    "Ctrl + R".to_string()
}

fn default_global_hotkey_play_pause() -> String {
    "Ctrl + Alt + Space".to_string()
}

fn default_global_hotkey_previous() -> String {
    "Ctrl + Alt + S".to_string()
}

fn default_global_hotkey_next() -> String {
    "Ctrl + Alt + F".to_string()
}

fn default_global_hotkey_volume_up() -> String {
    "Ctrl + Alt + E".to_string()
}

fn default_global_hotkey_volume_down() -> String {
    "Ctrl + Alt + D".to_string()
}

fn default_global_hotkey_toggle_mute() -> String {
    "Ctrl + Alt + X".to_string()
}

fn default_global_hotkey_ab_repeat() -> String {
    "Ctrl + Alt + R".to_string()
}

fn default_global_hotkey_toggle_lyric() -> String {
    "Ctrl + Alt + C".to_string()
}

fn default_eq_active_preset() -> String {
    "Flat".to_string()
}

fn default_eq_bands() -> [f32; EQ_BAND_COUNT] {
    [0.0; EQ_BAND_COUNT]
}

fn default_queue_context_name() -> String {
    "全部歌曲".to_string()
}

fn default_play_mode() -> String {
    "repeat-all".to_string()
}

fn default_dock_button_order() -> Vec<String> {
    DEFAULT_DOCK_BUTTON_ORDER
        .iter()
        .map(|s| (*s).to_string())
        .collect()
}

/// 快捷键绑定表。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyConfig {
    #[serde(default = "default_hotkey_play_pause")]
    pub play_pause: String,
    #[serde(default = "default_hotkey_previous")]
    pub previous: String,
    #[serde(default = "default_hotkey_next")]
    pub next: String,
    #[serde(default = "default_hotkey_volume_up")]
    pub volume_up: String,
    #[serde(default = "default_hotkey_volume_down")]
    pub volume_down: String,
    #[serde(default = "default_hotkey_toggle_mute")]
    pub toggle_mute: String,
    #[serde(default = "default_hotkey_ab_repeat")]
    pub ab_repeat: String,
}

impl Default for HotkeyConfig {
    fn default() -> Self {
        Self {
            play_pause: default_hotkey_play_pause(),
            previous: default_hotkey_previous(),
            next: default_hotkey_next(),
            volume_up: default_hotkey_volume_up(),
            volume_down: default_hotkey_volume_down(),
            toggle_mute: default_hotkey_toggle_mute(),
            ab_repeat: default_hotkey_ab_repeat(),
        }
    }
}

impl HotkeyConfig {
    pub fn sanitize(&mut self) {
        if self.play_pause.trim().is_empty() {
            self.play_pause = default_hotkey_play_pause();
        }
        if self.previous.trim().is_empty() {
            self.previous = default_hotkey_previous();
        }
        if self.next.trim().is_empty() {
            self.next = default_hotkey_next();
        }
        if self.volume_up.trim().is_empty() {
            self.volume_up = default_hotkey_volume_up();
        }
        if self.volume_down.trim().is_empty() {
            self.volume_down = default_hotkey_volume_down();
        }
        if self.toggle_mute.trim().is_empty() {
            self.toggle_mute = default_hotkey_toggle_mute();
        }
        if self.ab_repeat.trim().is_empty() {
            self.ab_repeat = default_hotkey_ab_repeat();
        }
    }
}

/// Windows 系统原生全局热键绑定表（允许空字符串表示禁用该项）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalHotkeyConfig {
    #[serde(default = "default_global_hotkey_play_pause")]
    pub play_pause: String,
    #[serde(default = "default_global_hotkey_previous")]
    pub previous: String,
    #[serde(default = "default_global_hotkey_next")]
    pub next: String,
    #[serde(default = "default_global_hotkey_volume_up")]
    pub volume_up: String,
    #[serde(default = "default_global_hotkey_volume_down")]
    pub volume_down: String,
    #[serde(default = "default_global_hotkey_toggle_mute")]
    pub toggle_mute: String,
    #[serde(default = "default_global_hotkey_ab_repeat")]
    pub ab_repeat: String,
    #[serde(default = "default_global_hotkey_toggle_lyric")]
    pub toggle_lyric: String,
}

impl Default for GlobalHotkeyConfig {
    fn default() -> Self {
        Self {
            play_pause: default_global_hotkey_play_pause(),
            previous: default_global_hotkey_previous(),
            next: default_global_hotkey_next(),
            volume_up: default_global_hotkey_volume_up(),
            volume_down: default_global_hotkey_volume_down(),
            toggle_mute: default_global_hotkey_toggle_mute(),
            ab_repeat: default_global_hotkey_ab_repeat(),
            toggle_lyric: default_global_hotkey_toggle_lyric(),
        }
    }
}

impl GlobalHotkeyConfig {
    fn sanitize_entry(val: &mut String, fallback: fn() -> String) {
        let trimmed = val.trim();
        if trimmed.is_empty() {
            val.clear();
            return;
        }
        if crate::hotkey::parse_hotkey_combo(trimmed).is_ok() {
            *val = trimmed.to_string();
        } else {
            *val = fallback();
        }
    }

    pub fn sanitize(&mut self) {
        Self::sanitize_entry(&mut self.play_pause, default_global_hotkey_play_pause);
        Self::sanitize_entry(&mut self.previous, default_global_hotkey_previous);
        Self::sanitize_entry(&mut self.next, default_global_hotkey_next);
        Self::sanitize_entry(&mut self.volume_up, default_global_hotkey_volume_up);
        Self::sanitize_entry(&mut self.volume_down, default_global_hotkey_volume_down);
        Self::sanitize_entry(&mut self.toggle_mute, default_global_hotkey_toggle_mute);
        Self::sanitize_entry(&mut self.ab_repeat, default_global_hotkey_ab_repeat);
        Self::sanitize_entry(&mut self.toggle_lyric, default_global_hotkey_toggle_lyric);
    }
}

/// 音频输出、界面视觉、双栖歌词与快捷键配置。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsConfig {
    #[serde(default = "default_audio_backend")]
    pub audio_backend: String,
    #[serde(default)]
    pub audio_device_id: Option<String>,
    #[serde(default = "default_buffer_latency_ms")]
    pub buffer_latency_ms: u32,
    #[serde(default = "default_true")]
    pub gapless_playback: bool,
    #[serde(default = "default_true")]
    pub sync_bound_media_to_library: bool,
    #[serde(default = "default_true")]
    pub gaussian_bokeh_background: bool,
    #[serde(default = "default_theme_mode")]
    pub theme_mode: String,
    #[serde(default = "default_language")]
    pub language: String,
    #[serde(default = "default_lyric_preferred_mode")]
    pub lyric_preferred_mode: String,
    #[serde(default = "default_taskbar_lyric_font_size")]
    pub taskbar_lyric_font_size: u32,
    #[serde(default = "default_desktop_lyric_font_size")]
    pub desktop_lyric_font_size: u32,
    #[serde(default = "default_true")]
    pub desktop_lyric_always_on_top: bool,
    #[serde(default)]
    pub lyric_locked: bool,
    #[serde(default = "default_true")]
    pub lyric_auto_hide_on_fullscreen: bool,
    #[serde(default)]
    pub hotkeys: HotkeyConfig,
    #[serde(default = "default_true")]
    pub global_hotkeys_enabled: bool,
    #[serde(default)]
    pub global_hotkeys: GlobalHotkeyConfig,
}

impl Default for SettingsConfig {
    fn default() -> Self {
        Self {
            audio_backend: default_audio_backend(),
            audio_device_id: None,
            buffer_latency_ms: default_buffer_latency_ms(),
            gapless_playback: true,
            sync_bound_media_to_library: true,
            gaussian_bokeh_background: true,
            theme_mode: default_theme_mode(),
            language: default_language(),
            lyric_preferred_mode: default_lyric_preferred_mode(),
            taskbar_lyric_font_size: default_taskbar_lyric_font_size(),
            desktop_lyric_font_size: default_desktop_lyric_font_size(),
            desktop_lyric_always_on_top: true,
            lyric_locked: false,
            lyric_auto_hide_on_fullscreen: true,
            hotkeys: HotkeyConfig::default(),
            global_hotkeys_enabled: true,
            global_hotkeys: GlobalHotkeyConfig::default(),
        }
    }
}

impl SettingsConfig {
    pub fn sanitize(&mut self) {
        match self.audio_backend.as_str() {
            "WASAPI_Shared" | "WASAPI_Exclusive" | "DirectSound" | "WinMM" => {}
            _ => self.audio_backend = default_audio_backend(),
        }
        self.audio_device_id = self
            .audio_device_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        self.buffer_latency_ms = self.buffer_latency_ms.clamp(10, 500);
        match self.theme_mode.as_str() {
            "system" | "light" | "dark" => {}
            _ => self.theme_mode = default_theme_mode(),
        }
        let trimmed_lang = self.language.trim();
        let valid_lang = !trimmed_lang.is_empty()
            && trimmed_lang.len() <= 32
            && trimmed_lang
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
        if valid_lang {
            self.language = trimmed_lang.to_string();
        } else {
            self.language = default_language();
        }
        match self.lyric_preferred_mode.as_str() {
            "taskbar" | "desktop" => {}
            _ => self.lyric_preferred_mode = default_lyric_preferred_mode(),
        }
        self.taskbar_lyric_font_size = self.taskbar_lyric_font_size.clamp(14, 22);
        self.desktop_lyric_font_size = self.desktop_lyric_font_size.clamp(20, 36);
        self.hotkeys.sanitize();
        self.global_hotkeys.sanitize();
    }
}

/// 10 段均衡器与 ReplayGain 持久化配置。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EqConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub preamp_enabled: bool,
    #[serde(default)]
    pub replay_gain_enabled: bool,
    #[serde(default = "default_eq_active_preset")]
    pub active_preset: String,
    #[serde(default = "default_eq_bands")]
    pub bands: [f32; EQ_BAND_COUNT],
    #[serde(default = "default_eq_bands")]
    pub custom_bands: [f32; EQ_BAND_COUNT],
}

impl Default for EqConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            preamp_enabled: false,
            replay_gain_enabled: false,
            active_preset: default_eq_active_preset(),
            bands: default_eq_bands(),
            custom_bands: default_eq_bands(),
        }
    }
}

impl EqConfig {
    pub fn clamp_band(gain_db: f32) -> f32 {
        if gain_db.is_finite() {
            gain_db.clamp(-12.0, 12.0)
        } else {
            0.0
        }
    }

    pub fn sanitize(&mut self) {
        if self.active_preset == "Acoustic" {
            self.active_preset = "Electronic".to_string();
        }
        match self.active_preset.as_str() {
            "Flat" | "Electronic" | "Pop" | "Rock" | "Classical" | "Vocal" | "DeepBass" | "Custom" => {}
            _ => self.active_preset = default_eq_active_preset(),
        }
        for b in &mut self.bands {
            *b = Self::clamp_band(*b);
        }
        for b in &mut self.custom_bands {
            *b = Self::clamp_band(*b);
        }
    }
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

/// 持久化应用配置（对应 `./data/config.json`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(default = "default_volume")]
    pub volume: f32,
    #[serde(default)]
    pub muted: bool,
    #[serde(default)]
    pub settings: SettingsConfig,
    #[serde(default)]
    pub eq: EqConfig,
    #[serde(default)]
    pub playback: PlaybackSessionConfig,
    #[serde(default)]
    pub library_sort: LibrarySortConfig,
    #[serde(default = "default_dock_button_order")]
    pub dock_button_order: Vec<String>,
    #[serde(default)]
    pub desktop_lyric_pos: Option<[i32; 2]>,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            volume: default_volume(),
            muted: false,
            settings: SettingsConfig::default(),
            eq: EqConfig::default(),
            playback: PlaybackSessionConfig::default(),
            library_sort: LibrarySortConfig::default(),
            dock_button_order: default_dock_button_order(),
            desktop_lyric_pos: None,
        }
    }
}

impl AppConfig {
    /// 将音量钳制到 `[0.0, 1.0]`，非有限值（NaN/Inf）回退为默认值 `1.0`。
    pub fn clamp_volume(volume: f32) -> f32 {
        if volume.is_finite() {
            volume.clamp(0.0, 1.0)
        } else {
            default_volume()
        }
    }

    pub fn is_valid_dock_button_order(order: &[String]) -> bool {
        if order.len() != DEFAULT_DOCK_BUTTON_ORDER.len() {
            return false;
        }
        DEFAULT_DOCK_BUTTON_ORDER
            .iter()
            .all(|required| order.iter().filter(|item| item.as_str() == *required).count() == 1)
    }

    pub fn sanitize(&mut self) {
        self.volume = Self::clamp_volume(self.volume);
        self.settings.sanitize();
        self.eq.sanitize();
        self.playback.sanitize();
        self.library_sort.sanitize();
        if !Self::is_valid_dock_button_order(&self.dock_button_order) {
            self.dock_button_order = default_dock_button_order();
        }
    }
}

static TMP_FILE_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlaybackQueueFile {
    #[serde(default)]
    queue_track_ids: Vec<i64>,
    #[serde(default)]
    unshuffled_queue_track_ids: Vec<i64>,
}

impl PlaybackQueueFile {
    fn sanitize(&mut self) {
        self.queue_track_ids.retain(|&id| id > 0);
        self.unshuffled_queue_track_ids.retain(|&id| id > 0);
    }

    fn is_empty(&self) -> bool {
        self.queue_track_ids.is_empty() && self.unshuffled_queue_track_ids.is_empty()
    }
}

struct ConfigState {
    core: AppConfig,
    queue: PlaybackQueueFile,
    config_revision: u64,
    queue_revision: u64,
}

enum ConfigMsg {
    MarkDirty,
    MarkDirtyLazy,
    Flush(mpsc::Sender<()>),
}

/// 便携化配置管理器（对应 `./data/config.json` 与独立的 `./data/playback_queue.json`），
/// 采用防抖异步落盘（常规 200ms / 进度心跳 1500ms）与临时文件 rename 原子写入。
pub struct ConfigManager {
    config_path: PathBuf,
    queue_path: PathBuf,
    state: Arc<Mutex<ConfigState>>,
    tx: Sender<ConfigMsg>,
}

impl ConfigManager {
    fn queue_path_for(config_path: &Path) -> PathBuf {
        config_path.with_file_name("playback_queue.json")
    }

    /// 加载磁盘配置（自动从旧版 `config.json` 迁移大体积播放队列至 `playback_queue.json`）并启动后台防抖写盘线程。
    pub fn new(config_path: PathBuf) -> Self {
        let queue_path = Self::queue_path_for(&config_path);
        let mut core = Self::load_from_disk(&config_path);
        let mut legacy_queue = PlaybackQueueFile {
            queue_track_ids: std::mem::take(&mut core.playback.queue_track_ids),
            unshuffled_queue_track_ids: std::mem::take(&mut core.playback.unshuffled_queue_track_ids),
        };
        legacy_queue.sanitize();

        let (queue, migrated_from_legacy) = match Self::load_queue_from_disk(&queue_path) {
            Some(mut q) => {
                q.sanitize();
                (q, false)
            }
            None if !legacy_queue.is_empty() => (legacy_queue, true),
            None => (PlaybackQueueFile::default(), false),
        };

        let initial_rev = if migrated_from_legacy { 1 } else { 0 };
        let state = Arc::new(Mutex::new(ConfigState {
            core,
            queue,
            config_revision: initial_rev,
            queue_revision: initial_rev,
        }));
        let (tx, rx) = mpsc::channel::<ConfigMsg>();

        let path_for_thread = config_path.clone();
        let queue_path_for_thread = queue_path.clone();
        let state_for_thread = state.clone();

        std::thread::Builder::new()
            .name("rondo-config-writer".to_string())
            .spawn(move || {
                const MAX_AUTO_RETRIES: u32 = 5;
                const NORMAL_DEBOUNCE: Duration = Duration::from_millis(200);
                const LAZY_DEBOUNCE: Duration = Duration::from_millis(1500);
                let mut persisted_config_rev = 0u64;
                let mut persisted_queue_rev = 0u64;
                let mut consecutive_failures = 0u32;
                let mut pending_deadline: Option<std::time::Instant> = None;

                let persist_if_needed = |persisted_cfg: &mut u64,
                                         persisted_q: &mut u64,
                                         failures: &mut u32,
                                         is_flush: bool| {
                    let (pending_cfg, pending_q) = {
                        let guard = state_for_thread.lock();
                        let cfg_opt = if guard.config_revision != *persisted_cfg {
                            Some((guard.core.clone(), guard.config_revision))
                        } else {
                            None
                        };
                        let q_opt = if guard.queue_revision != *persisted_q {
                            Some((guard.queue.clone(), guard.queue_revision))
                        } else {
                            None
                        };
                        (cfg_opt, q_opt)
                    };

                    let mut any_err = false;
                    if let Some((snapshot, rev)) = pending_cfg {
                        match Self::write_to_disk(&path_for_thread, &snapshot) {
                            Ok(()) => {
                                *persisted_cfg = rev;
                            }
                            Err(err) => {
                                any_err = true;
                                if is_flush {
                                    tracing::warn!("退出刷盘 config.json 失败: {err}");
                                } else {
                                    tracing::warn!("防抖保存 config.json 失败: {err}");
                                }
                            }
                        }
                    }
                    if let Some((q_snapshot, q_rev)) = pending_q {
                        match Self::write_queue_to_disk(&queue_path_for_thread, &q_snapshot) {
                            Ok(()) => {
                                *persisted_q = q_rev;
                            }
                            Err(err) => {
                                any_err = true;
                                if is_flush {
                                    tracing::warn!("退出刷盘 playback_queue.json 失败: {err}");
                                } else {
                                    tracing::warn!("防抖保存 playback_queue.json 失败: {err}");
                                }
                            }
                        }
                    }

                    if any_err {
                        *failures = failures.saturating_add(1);
                    } else {
                        *failures = 0;
                    }
                };

                loop {
                    let has_unpersisted = {
                        let guard = state_for_thread.lock();
                        guard.config_revision != persisted_config_rev
                            || guard.queue_revision != persisted_queue_rev
                    };

                    let recv_res = if has_unpersisted && consecutive_failures == 0 {
                        let now = std::time::Instant::now();
                        let deadline = pending_deadline.get_or_insert_with(|| now + NORMAL_DEBOUNCE);
                        let wait = deadline.saturating_duration_since(now);
                        if wait.is_zero() {
                            Err(mpsc::RecvTimeoutError::Timeout)
                        } else {
                            rx.recv_timeout(wait)
                        }
                    } else if has_unpersisted && consecutive_failures < MAX_AUTO_RETRIES {
                        rx.recv_timeout(Duration::from_millis(1000))
                    } else {
                        pending_deadline = None;
                        rx.recv().map_err(|_| mpsc::RecvTimeoutError::Disconnected)
                    };

                    match recv_res {
                        Ok(ConfigMsg::MarkDirty) => {
                            consecutive_failures = 0;
                            let target = std::time::Instant::now() + NORMAL_DEBOUNCE;
                            pending_deadline = Some(match pending_deadline {
                                Some(existing) => existing.min(target),
                                None => target,
                            });
                        }
                        Ok(ConfigMsg::MarkDirtyLazy) => {
                            consecutive_failures = 0;
                            if pending_deadline.is_none() {
                                pending_deadline = Some(std::time::Instant::now() + LAZY_DEBOUNCE);
                            }
                        }
                        Ok(ConfigMsg::Flush(ack)) => {
                            pending_deadline = None;
                            persist_if_needed(
                                &mut persisted_config_rev,
                                &mut persisted_queue_rev,
                                &mut consecutive_failures,
                                true,
                            );
                            let _ = ack.send(());
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            pending_deadline = None;
                            persist_if_needed(
                                &mut persisted_config_rev,
                                &mut persisted_queue_rev,
                                &mut consecutive_failures,
                                false,
                            );
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => {
                            persist_if_needed(
                                &mut persisted_config_rev,
                                &mut persisted_queue_rev,
                                &mut consecutive_failures,
                                true,
                            );
                            break;
                        }
                    }
                }
            })
            .expect("failed to spawn config writer thread");

        if migrated_from_legacy {
            let _ = tx.send(ConfigMsg::MarkDirty);
        }

        Self {
            config_path,
            queue_path,
            state,
            tx,
        }
    }

    fn load_from_disk(path: &Path) -> AppConfig {
        match fs::read_to_string(path) {
            Ok(raw) => match serde_json::from_str::<AppConfig>(&raw) {
                Ok(mut cfg) => {
                    cfg.sanitize();
                    cfg
                }
                Err(err) => {
                    tracing::warn!("解析 {} 失败，回退默认配置: {err}", path.display());
                    AppConfig::default()
                }
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => AppConfig::default(),
            Err(err) => {
                tracing::warn!("读取 {} 失败，回退默认配置: {err}", path.display());
                AppConfig::default()
            }
        }
    }

    fn load_queue_from_disk(path: &Path) -> Option<PlaybackQueueFile> {
        match fs::read_to_string(path) {
            Ok(raw) => match serde_json::from_str::<PlaybackQueueFile>(&raw) {
                Ok(q) => Some(q),
                Err(err) => {
                    tracing::warn!("解析 {} 失败，忽略异常队列缓存: {err}", path.display());
                    None
                }
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(err) => {
                tracing::warn!("读取 {} 失败，忽略异常队列缓存: {err}", path.display());
                None
            }
        }
    }

    fn write_bytes_atomic(path: &Path, tmp_prefix: &str, bytes: &[u8]) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
        }
        let seq = TMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp_name = format!("{tmp_prefix}.{}.{}.tmp", std::process::id(), seq);
        let tmp_path = path.with_file_name(tmp_name);

        let write_res = (|| -> Result<(), String> {
            let mut file = fs::File::create(&tmp_path)
                .map_err(|e| format!("创建临时配置失败: {e}"))?;
            file.write_all(bytes)
                .map_err(|e| format!("写入临时配置失败: {e}"))?;
            file.sync_all()
                .map_err(|e| format!("刷新临时配置磁盘缓存失败: {e}"))?;
            drop(file);
            fs::rename(&tmp_path, path)
                .map_err(|e| format!("替换配置文件失败: {e}"))?;
            Ok(())
        })();

        if write_res.is_err() {
            let _ = fs::remove_file(&tmp_path);
        }
        write_res
    }

    fn write_to_disk(path: &Path, cfg: &AppConfig) -> Result<(), String> {
        let json = serde_json::to_string_pretty(cfg)
            .map_err(|e| format!("序列化配置失败: {e}"))?;
        Self::write_bytes_atomic(path, "config", json.as_bytes())
    }

    fn write_queue_to_disk(path: &Path, queue: &PlaybackQueueFile) -> Result<(), String> {
        let json = serde_json::to_vec(queue)
            .map_err(|e| format!("序列化播放队列失败: {e}"))?;
        Self::write_bytes_atomic(path, "playback_queue", &json)
    }

    /// 获取完整应用配置快照（含已拆分的播放队列，供前端启动全量加载）。
    pub fn snapshot(&self) -> AppConfig {
        let guard = self.state.lock();
        let mut out = guard.core.clone();
        out.playback.queue_track_ids = guard.queue.queue_track_ids.clone();
        out.playback.unshuffled_queue_track_ids = guard.queue.unshuffled_queue_track_ids.clone();
        out
    }

    /// 获取轻量级核心配置快照（不含万级队列数组）。
    pub fn snapshot_core(&self) -> AppConfig {
        self.state.lock().core.clone()
    }

    /// 原子修改核心配置并执行校验钳制；仅当实际发生变化时递增修订号并投递防抖落盘信号。
    /// 若回调中写入了队列字段，会自动分流存储至独立队列状态并保持 `core` 轻量化。
    pub fn update<F: FnOnce(&mut AppConfig)>(&self, updater: F) -> AppConfig {
        let (next, any_changed) = {
            let mut guard = self.state.lock();
            let before = guard.core.clone();
            updater(&mut guard.core);

            let touched_queue = !guard.core.playback.queue_track_ids.is_empty()
                || !guard.core.playback.unshuffled_queue_track_ids.is_empty();
            let mut queue_changed = false;
            if touched_queue {
                let mut next_q = PlaybackQueueFile {
                    queue_track_ids: std::mem::take(&mut guard.core.playback.queue_track_ids),
                    unshuffled_queue_track_ids: std::mem::take(
                        &mut guard.core.playback.unshuffled_queue_track_ids,
                    ),
                };
                next_q.sanitize();
                if next_q != guard.queue {
                    guard.queue = next_q;
                    guard.queue_revision = guard.queue_revision.wrapping_add(1);
                    queue_changed = true;
                }
            }

            guard.core.sanitize();
            let cfg_changed = guard.core != before;
            if cfg_changed {
                guard.config_revision = guard.config_revision.wrapping_add(1);
            }
            (guard.core.clone(), cfg_changed || queue_changed)
        };
        if any_changed {
            let _ = self.tx.send(ConfigMsg::MarkDirty);
        }
        next
    }

    /// 轻量原地更新：由调用方明确返回是否发生变化，避免全量 clone 与全量 `sanitize()`。
    pub fn update_fast<F: FnOnce(&mut AppConfig) -> bool>(&self, updater: F) {
        let changed = {
            let mut guard = self.state.lock();
            let modified = updater(&mut guard.core);
            if modified {
                guard.config_revision = guard.config_revision.wrapping_add(1);
            }
            modified
        };
        if changed {
            let _ = self.tx.send(ConfigMsg::MarkDirty);
        }
    }

    /// 低频懒防抖原地更新（1500ms 防抖），专供播放进度心跳写盘使用。
    pub fn update_fast_lazy<F: FnOnce(&mut AppConfig) -> bool>(&self, updater: F) {
        let changed = {
            let mut guard = self.state.lock();
            let modified = updater(&mut guard.core);
            if modified {
                guard.config_revision = guard.config_revision.wrapping_add(1);
            }
            modified
        };
        if changed {
            let _ = self.tx.send(ConfigMsg::MarkDirtyLazy);
        }
    }

    /// 分层更新播放会话（队列变更写入独立 `playback_queue.json`，轻量字段写入 `config.json`）。
    /// 当 `play_mode` 发生变化时返回 `Some(core_snapshot)` 供跨窗口广播。
    pub fn update_playback_session(
        &self,
        patch: PlaybackSessionPatch,
    ) -> (PlaybackSessionConfig, Option<AppConfig>) {
        let (session, broadcast_core, any_dirty) = {
            let mut guard = self.state.lock();
            let mut cfg_dirty = false;
            let mut queue_dirty = false;
            let mut mode_changed = false;

            if patch.clear_last_track.unwrap_or(false) {
                if guard.core.playback.last_track_id.is_some()
                    || guard.core.playback.last_position_ms != 0
                {
                    guard.core.playback.last_track_id = None;
                    guard.core.playback.last_position_ms = 0;
                    cfg_dirty = true;
                }
            } else if let Some(tid) = patch.last_track_id {
                let next_tid = if tid > 0 { Some(tid) } else { None };
                if guard.core.playback.last_track_id != next_tid {
                    guard.core.playback.last_track_id = next_tid;
                    if next_tid.is_none() {
                        guard.core.playback.last_position_ms = 0;
                    }
                    cfg_dirty = true;
                }
            }

            if let Some(pos) = patch.last_position_ms {
                let next_pos = if guard.core.playback.last_track_id.is_some() {
                    pos
                } else {
                    0
                };
                if guard.core.playback.last_position_ms != next_pos {
                    guard.core.playback.last_position_ms = next_pos;
                    cfg_dirty = true;
                }
            }

            if let Some(ctx_name) = patch.queue_context_name {
                let next_ctx = if ctx_name.trim().is_empty() {
                    default_queue_context_name()
                } else {
                    ctx_name
                };
                if guard.core.playback.queue_context_name != next_ctx {
                    guard.core.playback.queue_context_name = next_ctx;
                    cfg_dirty = true;
                }
            }

            if let Some(mode) = patch.play_mode {
                let normalized = PlaybackSessionConfig::sanitize_play_mode(&mode);
                if guard.core.playback.play_mode != normalized {
                    guard.core.playback.play_mode = normalized;
                    cfg_dirty = true;
                    mode_changed = true;
                }
            }

            if let Some(mut ids) = patch.queue_track_ids {
                ids.retain(|&id| id > 0);
                if guard.queue.queue_track_ids != ids {
                    guard.queue.queue_track_ids = ids;
                    queue_dirty = true;
                }
            }
            if let Some(mut ids) = patch.unshuffled_queue_track_ids {
                ids.retain(|&id| id > 0);
                if guard.queue.unshuffled_queue_track_ids != ids {
                    guard.queue.unshuffled_queue_track_ids = ids;
                    queue_dirty = true;
                }
            }

            if cfg_dirty {
                guard.config_revision = guard.config_revision.wrapping_add(1);
            }
            if queue_dirty {
                guard.queue_revision = guard.queue_revision.wrapping_add(1);
            }

            let mut session = guard.core.playback.clone();
            session.queue_track_ids = guard.queue.queue_track_ids.clone();
            session.unshuffled_queue_track_ids = guard.queue.unshuffled_queue_track_ids.clone();
            let broadcast = if mode_changed {
                Some(guard.core.clone())
            } else {
                None
            };
            (session, broadcast, cfg_dirty || queue_dirty)
        };

        if any_dirty {
            let _ = self.tx.send(ConfigMsg::MarkDirty);
        }
        (session, broadcast_core)
    }

    pub fn volume(&self) -> f32 {
        self.state.lock().core.volume
    }

    pub fn is_muted(&self) -> bool {
        self.state.lock().core.muted
    }

    /// 更新内存音量并投递 200ms 防抖写盘请求；入参自动经 `clamp_volume` 钳制。
    pub fn schedule_save_volume(&self, volume: f32) {
        let clamped = AppConfig::clamp_volume(volume);
        self.update_fast(|cfg| {
            if cfg.volume.to_bits() != clamped.to_bits() {
                cfg.volume = clamped;
                true
            } else {
                false
            }
        });
    }

    /// 更新内存静音状态并投递 200ms 防抖写盘请求。
    pub fn schedule_save_muted(&self, muted: bool) {
        self.update_fast(|cfg| {
            if cfg.muted != muted {
                cfg.muted = muted;
                true
            } else {
                false
            }
        });
    }

    /// 原子更新内存音量与静音状态并投递 200ms 防抖写盘请求。
    pub fn schedule_save_volume_state(&self, volume: f32, muted: bool) {
        let clamped = AppConfig::clamp_volume(volume);
        self.update_fast(|cfg| {
            let mut changed = false;
            if cfg.volume.to_bits() != clamped.to_bits() {
                cfg.volume = clamped;
                changed = true;
            }
            if cfg.muted != muted {
                cfg.muted = muted;
                changed = true;
            }
            changed
        });
    }

    /// 强制刷盘当前脏配置，最多等待写线程 500ms；写线程已退出时降级为当前线程同步写入。
    pub fn flush(&self) {
        let (ack_tx, ack_rx) = mpsc::channel();
        if self.tx.send(ConfigMsg::Flush(ack_tx)).is_ok() {
            let _ = ack_rx.recv_timeout(Duration::from_millis(500));
        } else {
            let (core, queue) = {
                let guard = self.state.lock();
                (guard.core.clone(), guard.queue.clone())
            };
            let _ = Self::write_to_disk(&self.config_path, &core);
            let _ = Self::write_queue_to_disk(&self.queue_path, &queue);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_config_path(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        std::env::temp_dir()
            .join(format!("rondo_test_{name}_{nanos}"))
            .join("config.json")
    }

    #[test]
    fn test_config_default_and_clamp() {
        assert_eq!(AppConfig::clamp_volume(1.5), 1.0);
        assert_eq!(AppConfig::clamp_volume(-0.2), 0.0);
        assert_eq!(AppConfig::clamp_volume(f32::NAN), 1.0);
        assert!((AppConfig::clamp_volume(0.42) - 0.42).abs() < 1e-6);
    }

    #[test]
    fn test_legacy_volume_only_config_compat() {
        let path = temp_config_path("legacy_volume");
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(&path, r#"{"volume": 0.42}"#).unwrap();

        let mgr = ConfigManager::new(path.clone());
        let cfg = mgr.snapshot();
        assert!((cfg.volume - 0.42).abs() < 1e-6);
        assert!(!cfg.muted);
        assert_eq!(cfg.settings.audio_backend, "WASAPI_Shared");
        assert_eq!(cfg.settings.buffer_latency_ms, 50);
        assert_eq!(cfg.settings.theme_mode, "system");
        assert_eq!(cfg.eq.active_preset, "Flat");
        assert_eq!(cfg.playback.play_mode, "repeat-all");
        assert_eq!(cfg.dock_button_order.len(), DEFAULT_DOCK_BUTTON_ORDER.len());

        if let Some(parent) = path.parent() {
            let _ = fs::remove_dir_all(parent);
        }
    }

    #[test]
    fn test_config_sanitize_invalid_values() {
        let mut cfg = AppConfig::default();
        cfg.volume = f32::INFINITY;
        cfg.settings.audio_backend = "InvalidDriver".to_string();
        cfg.settings.audio_device_id = Some("   ".to_string());
        cfg.settings.buffer_latency_ms = 9999;
        cfg.settings.theme_mode = "sepia".to_string();
        cfg.settings.lyric_preferred_mode = "unknown".to_string();
        cfg.settings.taskbar_lyric_font_size = 2;
        cfg.settings.desktop_lyric_font_size = 99;
        cfg.eq.active_preset = "UnknownPreset".to_string();
        cfg.eq.bands[0] = 30.0;
        cfg.eq.bands[1] = -25.0;
        cfg.eq.custom_bands[2] = f32::NAN;
        cfg.playback.play_mode = "broken-mode".to_string();
        cfg.dock_button_order = vec!["playback".to_string(), "playback".to_string()];
        cfg.settings.global_hotkeys.play_pause = "Space".to_string();
        cfg.settings.global_hotkeys.previous = "".to_string();

        cfg.sanitize();

        assert!((cfg.volume - 1.0).abs() < 1e-6);
        assert_eq!(cfg.settings.audio_backend, "WASAPI_Shared");
        assert_eq!(cfg.settings.audio_device_id, None);
        assert_eq!(cfg.settings.buffer_latency_ms, 500);
        assert_eq!(cfg.settings.theme_mode, "system");
        assert_eq!(cfg.settings.lyric_preferred_mode, "taskbar");
        assert_eq!(cfg.settings.taskbar_lyric_font_size, 14);
        assert_eq!(cfg.settings.desktop_lyric_font_size, 36);
        assert_eq!(cfg.eq.active_preset, "Flat");
        assert!((cfg.eq.bands[0] - 12.0).abs() < 1e-6);
        assert!((cfg.eq.bands[1] - (-12.0)).abs() < 1e-6);
        assert!((cfg.eq.custom_bands[2] - 0.0).abs() < 1e-6);
        assert_eq!(cfg.playback.play_mode, "repeat-all");
        assert_eq!(cfg.dock_button_order, default_dock_button_order());
        assert_eq!(cfg.settings.global_hotkeys.play_pause, "Ctrl + Alt + Space");
        assert_eq!(cfg.settings.global_hotkeys.previous, "");
        assert!(cfg.settings.global_hotkeys_enabled);
    }

    #[test]
    fn test_config_save_flush_and_reload() {
        let path = temp_config_path("save_reload");
        {
            let mgr = ConfigManager::new(path.clone());
            assert!((mgr.volume() - 1.0).abs() < 1e-6);
            assert!(!mgr.is_muted());
            mgr.schedule_save_volume_state(0.35, true);
            mgr.flush();
        }

        let mgr2 = ConfigManager::new(path.clone());
        assert!((mgr2.volume() - 0.35).abs() < 1e-6);
        assert!(mgr2.is_muted());

        if let Some(parent) = path.parent() {
            let _ = fs::remove_dir_all(parent);
        }
    }

    #[test]
    fn test_config_full_save_flush_and_reload() {
        let path = temp_config_path("full_reload");
        {
            let mgr = ConfigManager::new(path.clone());
            mgr.update(|cfg| {
                cfg.volume = 0.68;
                cfg.settings.audio_backend = "DirectSound".to_string();
                cfg.settings.audio_device_id = Some("dsound:00112233445566778899aabbccddeeff".to_string());
                cfg.settings.buffer_latency_ms = 120;
                cfg.settings.taskbar_lyric_font_size = 17;
                cfg.settings.desktop_lyric_font_size = 24;
                cfg.settings.lyric_locked = true;
                cfg.eq.enabled = false;
                cfg.eq.replay_gain_enabled = true;
                cfg.eq.active_preset = "Custom".to_string();
                cfg.eq.bands[0] = 3.5;
                cfg.eq.custom_bands[0] = 3.5;
                cfg.playback.last_track_id = Some(42);
                cfg.playback.last_position_ms = 123456;
                cfg.playback.queue_track_ids = vec![41, 42, 43];
                cfg.playback.queue_context_name = "夜听歌单".to_string();
                cfg.playback.play_mode = "shuffle".to_string();
                cfg.dock_button_order = vec![
                    "settings".to_string(),
                    "playback".to_string(),
                    "mode".to_string(),
                    "favorite".to_string(),
                    "volume".to_string(),
                    "eq".to_string(),
                    "library".to_string(),
                    "desktop-lyric".to_string(),
                    "more".to_string(),
                ];
            });
            mgr.flush();
        }

        let mgr2 = ConfigManager::new(path.clone());
        let loaded = mgr2.snapshot();
        assert!((loaded.volume - 0.68).abs() < 1e-6);
        assert_eq!(loaded.settings.audio_backend, "DirectSound");
        assert_eq!(
            loaded.settings.audio_device_id.as_deref(),
            Some("dsound:00112233445566778899aabbccddeeff")
        );
        assert_eq!(loaded.settings.buffer_latency_ms, 120);
        assert_eq!(loaded.settings.taskbar_lyric_font_size, 17);
        assert_eq!(loaded.settings.desktop_lyric_font_size, 24);
        assert!(loaded.settings.lyric_locked);
        assert!(!loaded.eq.enabled);
        assert!(loaded.eq.replay_gain_enabled);
        assert_eq!(loaded.eq.active_preset, "Custom");
        assert!((loaded.eq.bands[0] - 3.5).abs() < 1e-6);
        assert!((loaded.eq.custom_bands[0] - 3.5).abs() < 1e-6);
        assert_eq!(loaded.playback.last_track_id, Some(42));
        assert_eq!(loaded.playback.last_position_ms, 123456);
        assert_eq!(loaded.playback.queue_track_ids, vec![41, 42, 43]);
        assert_eq!(loaded.playback.queue_context_name, "夜听歌单");
        assert_eq!(loaded.playback.play_mode, "shuffle");
        assert_eq!(loaded.dock_button_order[0], "settings");

        if let Some(parent) = path.parent() {
            let _ = fs::remove_dir_all(parent);
        }
    }

    #[test]
    fn test_library_sort_config_sanitize() {
        let mut sort_cfg = LibrarySortConfig::default();
        sort_cfg.all.base_order = "invalid".to_string();
        sort_cfg.all.visual_sort = Some(LibraryVisualSortRule {
            field: "last_played".to_string(),
            direction: "desc".to_string(),
        });
        sort_cfg.favorites.base_order = "track_number".to_string();
        sort_cfg.favorites.visual_sort = Some(LibraryVisualSortRule {
            field: "title".to_string(),
            direction: "invalid".to_string(),
        });
        sort_cfg.playlists.insert(
            "12".to_string(),
            LibraryViewSortState {
                base_order: "track_number".to_string(),
                visual_sort: Some(LibraryVisualSortRule {
                    field: "duration".to_string(),
                    direction: "desc".to_string(),
                }),
            },
        );
        sort_cfg.playlists.insert(
            "bad-key".to_string(),
            LibraryViewSortState::default(),
        );
        sort_cfg.sanitize();

        assert_eq!(sort_cfg.all.base_order, "added");
        assert!(sort_cfg.all.visual_sort.is_none());
        assert_eq!(sort_cfg.favorites.base_order, "track_number");
        assert_eq!(
            sort_cfg.favorites.visual_sort.as_ref().unwrap().field,
            "title"
        );
        assert_eq!(
            sort_cfg.favorites.visual_sort.as_ref().unwrap().direction,
            "asc"
        );
        assert_eq!(sort_cfg.playlists.len(), 1);
        assert_eq!(sort_cfg.playlists["12"].base_order, "track_number");
        assert_eq!(
            sort_cfg.playlists["12"].visual_sort.as_ref().unwrap().field,
            "duration"
        );

        // 验证旧版 config.json 中的遗留字段可安全反序列化并回退默认值
        let legacy_json = r#"{
            "all": { "field": "title", "direction": "asc" },
            "favorites": { "field": "default", "direction": "asc" },
            "recent": { "field": "last_played", "direction": "desc" },
            "playlist": { "field": "default", "direction": "asc" }
        }"#;
        let mut parsed: LibrarySortConfig =
            serde_json::from_str(legacy_json).expect("应兼容旧版排序配置 JSON");
        parsed.sanitize();
        assert_eq!(parsed.all.base_order, "added");
        assert!(parsed.all.visual_sort.is_none());
        assert!(parsed.playlists.is_empty());
    }

    #[test]
    fn test_legacy_acoustic_eq_preset_migration() {
        let mut cfg = AppConfig::default();
        cfg.eq.active_preset = "Acoustic".to_string();
        cfg.sanitize();
        assert_eq!(cfg.eq.active_preset, "Electronic");
    }

    #[test]
    fn test_language_config_sanitization() {
        let mut cfg = AppConfig::default();
        assert_eq!(cfg.settings.language, "system");

        cfg.settings.language = " ja-JP ".to_string();
        cfg.sanitize();
        assert_eq!(cfg.settings.language, "ja-JP");

        cfg.settings.language = "invalid/path;drop".to_string();
        cfg.sanitize();
        assert_eq!(cfg.settings.language, "system");

        cfg.settings.language = "   ".to_string();
        cfg.sanitize();
        assert_eq!(cfg.settings.language, "system");
    }

    #[test]
    fn test_concurrent_update_and_immediate_flush_preserves_latest() {
        let path = temp_config_path("concurrent_flush");
        let mgr = Arc::new(ConfigManager::new(path.clone()));

        let handles: Vec<_> = (0..8)
            .map(|worker| {
                let mgr_ref = mgr.clone();
                std::thread::spawn(move || {
                    for step in 1..=20 {
                        let vol = ((worker * 20 + step) as f32) / 160.0;
                        mgr_ref.schedule_save_volume(vol);
                        if step % 5 == 0 {
                            mgr_ref.flush();
                        }
                    }
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }
        mgr.schedule_save_volume(0.77);
        mgr.flush();

        let mgr2 = ConfigManager::new(path.clone());
        assert!((mgr2.volume() - 0.77).abs() < 1e-6);

        if let Some(parent) = path.parent() {
            let _ = fs::remove_dir_all(parent);
        }
    }

    #[test]
    fn test_legacy_config_migrates_queue_to_separate_file() {
        let path = temp_config_path("migrate_queue");
        let dir = path.parent().unwrap().to_path_buf();
        fs::create_dir_all(&dir).unwrap();

        let legacy_json = serde_json::json!({
            "volume": 0.55,
            "playback": {
                "lastTrackId": 10,
                "lastPositionMs": 5000,
                "queueTrackIds": [10, 20, 0, -1, 30],
                "unshuffledQueueTrackIds": [30, 10, 20],
                "queueContextName": "测试列表",
                "playMode": "shuffle"
            }
        });
        fs::write(&path, serde_json::to_string_pretty(&legacy_json).unwrap()).unwrap();

        let mgr = ConfigManager::new(path.clone());
        let snap = mgr.snapshot();
        assert_eq!(snap.playback.queue_track_ids, vec![10, 20, 30]);
        assert_eq!(snap.playback.unshuffled_queue_track_ids, vec![30, 10, 20]);
        assert!(mgr.snapshot_core().playback.queue_track_ids.is_empty());

        mgr.flush();

        let queue_path = dir.join("playback_queue.json");
        assert!(queue_path.is_file());
        let slim_cfg: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(
            slim_cfg["playback"]["queueTrackIds"],
            serde_json::json!([])
        );
        assert_eq!(
            slim_cfg["playback"]["unshuffledQueueTrackIds"],
            serde_json::json!([])
        );

        let mgr_reloaded = ConfigManager::new(path.clone());
        let snap2 = mgr_reloaded.snapshot();
        assert_eq!(snap2.playback.queue_track_ids, vec![10, 20, 30]);
        assert_eq!(snap2.playback.unshuffled_queue_track_ids, vec![30, 10, 20]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_update_fast_skips_disk_when_unchanged_and_separates_queue_io() {
        let path = temp_config_path("fast_io_split");
        let dir = path.parent().unwrap().to_path_buf();
        let queue_path = dir.join("playback_queue.json");

        let mgr = ConfigManager::new(path.clone());
        let (session, broadcast) = mgr.update_playback_session(PlaybackSessionPatch {
            queue_track_ids: Some(vec![101, 102]),
            unshuffled_queue_track_ids: Some(vec![102, 101]),
            play_mode: Some("repeat-one".to_string()),
            ..Default::default()
        });
        assert_eq!(session.queue_track_ids, vec![101, 102]);
        assert!(broadcast.is_some());
        mgr.flush();
        assert!(path.is_file());
        assert!(queue_path.is_file());

        // 删除队列文件作为探针：若后续仅改音量/进度不触碰队列，playback_queue.json 不应被重写
        fs::remove_file(&queue_path).unwrap();

        mgr.update_fast(|_| false);
        mgr.flush();
        assert!(!queue_path.exists());

        mgr.update_fast_lazy(|cfg| {
            cfg.playback.last_track_id = Some(101);
            cfg.playback.last_position_ms = 42_000;
            true
        });
        mgr.schedule_save_volume(0.62);
        mgr.flush();
        assert!(!queue_path.exists());

        let reloaded = ConfigManager::new(path.clone()).snapshot();
        assert!((reloaded.volume - 0.62).abs() < 1e-6);
        assert_eq!(reloaded.playback.last_track_id, Some(101));
        assert_eq!(reloaded.playback.last_position_ms, 42_000);

        let _ = fs::remove_dir_all(&dir);
    }
}
