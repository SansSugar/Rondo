use serde::{Deserialize, Serialize};

use crate::config::GlobalHotkeyConfig;
use crate::locale::{format_i18n, format_i18n_param};

/// 单项系统全局热键注册状态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalHotkeyEntryStatus {
    pub action: String,
    pub combo: String,
    pub registered: bool,
    pub conflict: bool,
    pub error: Option<String>,
}

/// 录制阶段单次热键探测结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalHotkeyProbeResult {
    pub combo: String,
    pub available: bool,
    pub conflict: bool,
    pub reason: Option<String>,
}

pub(super) const MOD_ALT_BIT: u32 = 0x0001;
pub(super) const MOD_CTRL_BIT: u32 = 0x0002;
pub(super) const MOD_SHIFT_BIT: u32 = 0x0004;
pub(super) const MOD_NOREPEAT_BIT: u32 = 0x4000;

/// 当主键为非功能键/非媒体键时，强制要求至少包含 `Ctrl`、`Alt` 或 `Shift` 修饰键。
pub fn parse_hotkey_combo(combo: &str) -> Result<(u32, u32), String> {
    parse_hotkey_combo_with_repeat(combo, false)
}

/// 音量类动作需允许长按连续触发，因此按 `allow_repeat` 决定是否省略 `MOD_NOREPEAT`。
pub fn parse_hotkey_combo_with_repeat(
    combo: &str,
    allow_repeat: bool,
) -> Result<(u32, u32), String> {
    let trimmed = combo.trim();
    if trimmed.is_empty() {
        return Err(format_i18n("hotkeyEmpty"));
    }

    let mut mods: u32 = 0;
    let mut main_key: Option<&str> = None;

    for raw_part in trimmed.split('+') {
        let part = raw_part.trim();
        if part.is_empty() {
            return Err(format_i18n_param("hotkeyInvalidFormat", "detail", combo));
        }
        if part.eq_ignore_ascii_case("Ctrl") || part.eq_ignore_ascii_case("Control") {
            mods |= MOD_CTRL_BIT;
        } else if part.eq_ignore_ascii_case("Alt") {
            mods |= MOD_ALT_BIT;
        } else if part.eq_ignore_ascii_case("Shift") {
            mods |= MOD_SHIFT_BIT;
        } else if main_key.is_some() {
            return Err(format_i18n_param("hotkeyMultipleMain", "detail", combo));
        } else {
            main_key = Some(part);
        }
    }

    let key = main_key.ok_or_else(|| format_i18n_param("hotkeyMissingMain", "detail", combo))?;
    let (vk, allow_without_mod) = parse_main_key_vk(key)?;

    if mods == 0 && !allow_without_mod {
        return Err(format_i18n("hotkeyNeedModifier"));
    }

    let final_mods = if allow_repeat {
        mods
    } else {
        mods | MOD_NOREPEAT_BIT
    };
    Ok((final_mods, vk))
}

fn parse_main_key_vk(key: &str) -> Result<(u32, bool), String> {
    let upper = key.trim().to_ascii_uppercase();
    if upper.len() == 1 {
        let ch = upper.as_bytes()[0];
        if ch.is_ascii_uppercase() || ch.is_ascii_digit() {
            return Ok((ch as u32, false));
        }
    }

    if let Some(rest) = upper.strip_prefix('F') {
        if let Ok(num) = rest.parse::<u32>() {
            if (1..=12).contains(&num) {
                return Ok((0x70 + (num - 1), true));
            }
        }
    }

    match upper.as_str() {
        "SPACE" => Ok((0x20, false)),
        "LEFT" => Ok((0x25, false)),
        "UP" => Ok((0x26, false)),
        "RIGHT" => Ok((0x27, false)),
        "DOWN" => Ok((0x28, false)),
        "HOME" => Ok((0x24, false)),
        "END" => Ok((0x23, false)),
        "PAGEUP" => Ok((0x21, false)),
        "PAGEDOWN" => Ok((0x22, false)),
        "MEDIAPLAYPAUSE" => Ok((0xB3, true)),
        "MEDIANEXTTRACK" => Ok((0xB0, true)),
        "MEDIAPREVTRACK" => Ok((0xB1, true)),
        "MEDIASTOP" => Ok((0xB2, true)),
        _ => Err(format_i18n_param("hotkeyUnsupportedKey", "detail", key)),
    }
}

pub(super) fn build_action_entries(config: &GlobalHotkeyConfig) -> [(&'static str, i32, &str, bool); 8] {
    [
        ("playPause", 1, config.play_pause.as_str(), false),
        ("previous", 2, config.previous.as_str(), false),
        ("next", 3, config.next.as_str(), false),
        ("volumeUp", 4, config.volume_up.as_str(), true),
        ("volumeDown", 5, config.volume_down.as_str(), true),
        ("toggleMute", 6, config.toggle_mute.as_str(), false),
        ("abRepeat", 7, config.ab_repeat.as_str(), false),
        ("toggleLyric", 8, config.toggle_lyric.as_str(), false),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_hotkey_combo_valid() {
        assert_eq!(parse_hotkey_combo("Ctrl + Alt + Space"), Ok((0x4003, 0x20)));
        assert_eq!(parse_hotkey_combo("ctrl+alt+left"), Ok((0x4003, 0x25)));
        assert_eq!(parse_hotkey_combo("Shift + F9"), Ok((0x4004, 0x78)));
        assert_eq!(parse_hotkey_combo("F8"), Ok((0x4000, 0x77)));
        assert_eq!(parse_hotkey_combo("MediaPlayPause"), Ok((0x4000, 0xB3)));
        assert_eq!(parse_hotkey_combo("Ctrl + Shift + A"), Ok((0x4006, 0x41)));
        assert_eq!(
            parse_hotkey_combo_with_repeat("Ctrl + Alt + E", true),
            Ok((0x0003, 0x45))
        );
    }

    #[test]
    fn test_parse_hotkey_combo_rejects_unmodified_global_keys() {
        assert!(parse_hotkey_combo("Space").is_err());
        assert!(parse_hotkey_combo("Left").is_err());
        assert!(parse_hotkey_combo("A").is_err());
        assert!(parse_hotkey_combo("").is_err());
        assert!(parse_hotkey_combo("Ctrl +").is_err());
        assert!(parse_hotkey_combo("Ctrl + Alt").is_err());
        assert!(parse_hotkey_combo("Ctrl + UnknownKey").is_err());
    }
}
