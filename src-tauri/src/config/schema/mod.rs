mod playback_and_sort;

use serde::{Deserialize, Serialize};

pub(crate) use playback_and_sort::{default_queue_context_name, PlaybackQueueFile};
pub use playback_and_sort::{
    LibrarySortConfig, LibraryViewSortState, LibraryVisualSortRule, PlaybackSessionConfig,
    PlaybackSessionPatch,
};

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

fn default_spectrum_mode() -> String {
    "pillars".to_string()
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

pub(crate) fn default_dock_button_order() -> Vec<String> {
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
    #[serde(default = "default_spectrum_mode")]
    pub spectrum_mode: String,
    #[serde(default)]
    pub lyric_window_visible: bool,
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
            spectrum_mode: default_spectrum_mode(),
            lyric_window_visible: false,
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
        match self.spectrum_mode.as_str() {
            "pillars" | "ribbon" => {}
            _ => self.spectrum_mode = default_spectrum_mode(),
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
    #[serde(default = "default_true")]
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
            preamp_enabled: true,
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
