use std::sync::Arc;

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};

/// 检测操作系统界面语言是否为中文，用于 WebView 启动前（或系统语言模式下）的后端兜底文案。
pub fn is_system_chinese() -> bool {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::Globalization::GetUserDefaultUILanguage;
        let lang_id = unsafe { GetUserDefaultUILanguage() };
        // Windows PRIMARYLANGID 位于低 10 位，LANG_CHINESE = 0x04
        (lang_id & 0x03FF) == 0x0004
    }
    #[cfg(not(target_os = "windows"))]
    {
        for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
            if let Ok(val) = std::env::var(key) {
                let lower = val.trim().to_ascii_lowercase();
                if !lower.is_empty() {
                    return lower.starts_with("zh");
                }
            }
        }
        false
    }
}

/// 根据持久化语言设置判定后端初始回退文案应使用中文还是英文。
pub fn resolve_initial_is_chinese(language_pref: &str) -> bool {
    let trimmed = language_pref.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("system") {
        is_system_chinese()
    } else {
        trimmed.to_ascii_lowercase().starts_with("zh")
    }
}

/// 构造无参结构化后端错误/状态码：`i18n:<key>`，交由前端统一查表翻译。
pub fn format_i18n(key: &str) -> String {
    format!("i18n:{key}")
}

/// 对结构化错误参数进行轻量 URL 编码，确保 `|`、`&`、`=` 与换行不破坏前端解析，同时保留非 ASCII Unicode 字符完整无损。
fn encode_param_value(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '%' | '&' | '=' | '|' | '#' | '?' | '\r' | '\n' => {
                out.push_str(&format!("%{:02X}", ch as u8));
            }
            _ => out.push(ch),
        }
    }
    out
}

/// 构造单参结构化后端错误/状态码：`i18n:<key>|<param>=<encoded_val>`。
pub fn format_i18n_param(key: &str, param_name: &str, value: &str) -> String {
    format!("i18n:{key}|{param_name}={}", encode_param_value(value))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayLocaleTexts {
    pub show_lyric: String,
    pub hide_lyric: String,
    pub lock_lyric: String,
    pub unlock_lyric: String,
    pub previous: String,
    pub play_pause: String,
    pub next: String,
    pub exit: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DialogLocaleTexts {
    pub pick_folder_title: String,
    pub pick_lyric_title: String,
    pub pick_cover_title: String,
    pub filter_lyric: String,
    pub filter_image: String,
    pub filter_all: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaLocaleTexts {
    pub unknown_track: String,
    pub unknown_artist: String,
    pub unknown_album: String,
}

/// 由前端在启动与切换语言时同步给后端的系统托盘、原生对话框及媒体兜底文案集合。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendLocaleTexts {
    pub locale_code: String,
    pub tray: TrayLocaleTexts,
    pub dialog: DialogLocaleTexts,
    pub media: MediaLocaleTexts,
}

impl BackendLocaleTexts {
    pub fn zh_cn_default() -> Self {
        Self {
            locale_code: "zh-CN".to_string(),
            tray: TrayLocaleTexts {
                show_lyric: "开启悬浮歌词".to_string(),
                hide_lyric: "关闭悬浮歌词".to_string(),
                lock_lyric: "锁定悬浮歌词".to_string(),
                unlock_lyric: "解锁悬浮歌词".to_string(),
                previous: "上一首歌曲".to_string(),
                play_pause: "播放 / 暂停".to_string(),
                next: "下一首歌曲".to_string(),
                exit: "退出".to_string(),
            },
            dialog: DialogLocaleTexts {
                pick_folder_title: "选择本地歌曲文件夹".to_string(),
                pick_lyric_title: "选择歌词文件".to_string(),
                pick_cover_title: "选择封面图片".to_string(),
                filter_lyric: "歌词文件 (*.lrc;*.txt)".to_string(),
                filter_image: "图片文件 (*.jpg;*.jpeg;*.png;*.webp;*.bmp)".to_string(),
                filter_all: "所有文件 (*.*)".to_string(),
            },
            media: MediaLocaleTexts {
                unknown_track: "未知歌曲".to_string(),
                unknown_artist: "未知艺术家".to_string(),
                unknown_album: "未知专辑".to_string(),
            },
        }
    }

    pub fn en_default() -> Self {
        Self {
            locale_code: "en".to_string(),
            tray: TrayLocaleTexts {
                show_lyric: "Show Floating Lyrics".to_string(),
                hide_lyric: "Hide Floating Lyrics".to_string(),
                lock_lyric: "Lock Floating Lyrics".to_string(),
                unlock_lyric: "Unlock Floating Lyrics".to_string(),
                previous: "Previous Track".to_string(),
                play_pause: "Play / Pause".to_string(),
                next: "Next Track".to_string(),
                exit: "Quit".to_string(),
            },
            dialog: DialogLocaleTexts {
                pick_folder_title: "Select Music Folder".to_string(),
                pick_lyric_title: "Select Lyrics File".to_string(),
                pick_cover_title: "Select Cover Image".to_string(),
                filter_lyric: "Lyrics Files (*.lrc;*.txt)".to_string(),
                filter_image: "Image Files (*.jpg;*.jpeg;*.png;*.webp;*.bmp)".to_string(),
                filter_all: "All Files (*.*)".to_string(),
            },
            media: MediaLocaleTexts {
                unknown_track: "Unknown Track".to_string(),
                unknown_artist: "Unknown Artist".to_string(),
                unknown_album: "Unknown Album".to_string(),
            },
        }
    }

    pub fn default_for_preference(language_pref: &str) -> Self {
        if resolve_initial_is_chinese(language_pref) {
            Self::zh_cn_default()
        } else {
            Self::en_default()
        }
    }
}

impl Default for BackendLocaleTexts {
    fn default() -> Self {
        Self::default_for_preference("system")
    }
}

#[derive(Clone)]
pub struct LocaleTextsState {
    inner: Arc<RwLock<BackendLocaleTexts>>,
}

impl LocaleTextsState {
    pub fn new(initial: BackendLocaleTexts) -> Self {
        Self {
            inner: Arc::new(RwLock::new(initial)),
        }
    }

    pub fn snapshot(&self) -> BackendLocaleTexts {
        self.inner.read().clone()
    }

    pub fn update(&self, next: BackendLocaleTexts) {
        *self.inner.write() = next;
    }

    pub fn is_chinese(&self) -> bool {
        self.inner
            .read()
            .locale_code
            .trim()
            .to_ascii_lowercase()
            .starts_with("zh")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_param_value_preserves_utf8_and_escapes_delimiters() {
        let raw = "由于目标计算机积极拒绝，无法连接 | a=1&b=2?c#d%50\r\n";
        let encoded = encode_param_value(raw);
        assert!(encoded.starts_with("由于目标计算机积极拒绝，无法连接 "));
        assert!(encoded.contains("%7C"));
        assert!(encoded.contains("%3D"));
        assert!(encoded.contains("%26"));
        assert!(encoded.contains("%3F"));
        assert!(encoded.contains("%23"));
        assert!(encoded.contains("%2550"));
        assert!(encoded.ends_with("%0D%0A"));
        assert!(!encoded.contains('|'));
        assert!(!encoded.contains('&'));
        assert!(!encoded.contains('='));
        assert!(!encoded.contains('\r'));
        assert!(!encoded.contains('\n'));
    }

    #[test]
    fn format_i18n_param_keeps_multibyte_chinese_intact() {
        let msg = format_i18n_param(
            "audioLoadFailed",
            "detail",
            "C:\\音乐\\测试曲目 (code -10)",
        );
        assert_eq!(
            msg,
            "i18n:audioLoadFailed|detail=C:\\音乐\\测试曲目 (code -10)"
        );
    }
}
