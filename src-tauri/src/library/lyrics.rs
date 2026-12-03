use std::collections::BTreeMap;
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use serde::{Deserialize, Serialize};

use crate::library::cue::read_text_smart;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LyricLine {
    pub time_ms: u32,
    pub text: String,
    pub translation: Option<String>,
}

/// 解析 LRC 时间标签（支持 `[mm:ss.xx]`、`[mm:ss:xx]`、`[mm:ss.xxx]` 及尖括号 `<...>` 形式），返回毫秒数；格式非法返回 `None`。
pub fn parse_lrc_timestamp(tag: &str) -> Option<u32> {
    let tag = tag
        .trim()
        .trim_matches(|c| c == '[' || c == ']' || c == '<' || c == '>');
    let parts: Vec<&str> = tag.split(|c| c == ':' || c == '.').collect();
    if parts.len() < 2 || parts.len() > 3 {
        return None;
    }
    if parts.iter().any(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit())) {
        return None;
    }

    let minutes: u32 = parts[0].parse().ok()?;
    let seconds: u32 = parts[1].parse().ok()?;
    let millis: u32 = if parts.len() == 3 {
        let ms_part = parts[2];
        if ms_part.len() == 2 {
            ms_part.parse::<u32>().ok()? * 10
        } else if ms_part.len() >= 3 {
            ms_part[..3].parse::<u32>().ok()?
        } else {
            ms_part.parse::<u32>().ok()? * 100
        }
    } else {
        0
    };

    Some((minutes * 60 + seconds) * 1000 + millis)
}

// LRC offset 标签约定：[offset:+ms] 延后，[offset:-ms] 提前
fn parse_offset_tag(trimmed: &str) -> Option<i64> {
    let lower = trimmed.to_ascii_lowercase();
    let start = lower.find("[offset:")?;
    let rest = &trimmed[start + 8..];
    let end = rest.find(']')?;
    let val_str = rest[..end].trim();
    val_str.parse::<i64>().ok()
}

// 仅提取行首连续时间标签，遇正文即停，避免吞掉增强 LRC 行内逐字标签
fn extract_leading_timestamps(trimmed: &str) -> (Vec<u32>, usize) {
    let mut time_tags = Vec::new();
    let bytes = trimmed.as_bytes();
    let mut i = 0;
    let mut text_start = 0;

    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < bytes.len() && bytes[i] == b'[' {
            if let Some(close_rel) = trimmed[i..].find(']') {
                let tag = &trimmed[i..i + close_rel + 1];
                if let Some(ts) = parse_lrc_timestamp(tag) {
                    time_tags.push(ts);
                    i += close_rel + 1;
                    text_start = i;
                    continue;
                }
            }
        }
        break;
    }

    (time_tags, text_start)
}

// 仅剥离匹配时间戳格式的增强 LRC 逐字标签，保留非时间戳括号正文
fn strip_inline_word_timestamps(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        let ch = bytes[i];
        if ch == b'<' || ch == b'[' {
            let close_ch = if ch == b'<' { '>' } else { ']' };
            if let Some(close_rel) = raw[i + 1..].find(close_ch) {
                let end_idx = i + 1 + close_rel + 1;
                let candidate = &raw[i..end_idx];
                if parse_lrc_timestamp(candidate).is_some() {
                    i = end_idx;
                    continue;
                }
            }
        }

        if let Some(c) = raw[i..].chars().next() {
            out.push(c);
            i += c.len_utf8();
        } else {
            break;
        }
    }

    out.trim().to_string()
}

/// 解析 LRC 文本并按生效时间戳升序合并（相同时间戳的第二条非空文本作为译文），自动应用 `[offset:±ms]`（下限钳制为 0）并剥离增强 LRC 逐字标签。
pub fn parse_lrc(content: &str) -> Vec<LyricLine> {
    let mut offset_ms: i64 = 0;
    let mut raw_entries: Vec<(u32, String)> = Vec::new();

    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        if let Some(parsed_offset) = parse_offset_tag(trimmed) {
            offset_ms = parsed_offset;
        }

        let (time_tags, text_start) = extract_leading_timestamps(trimmed);
        if time_tags.is_empty() {
            continue;
        }

        let text = strip_inline_word_timestamps(&trimmed[text_start..]);
        for ts in time_tags {
            raw_entries.push((ts, text.clone()));
        }
    }

    let mut map: BTreeMap<u32, (String, Option<String>)> = BTreeMap::new();
    for (raw_ts, text) in raw_entries {
        let effective_ts = (raw_ts as i64 + offset_ms).max(0) as u32;
        map.entry(effective_ts)
            .and_modify(|entry| {
                if entry.0.is_empty() {
                    entry.0 = text.clone();
                } else if entry.1.is_none() && !text.is_empty() {
                    entry.1 = Some(text.clone());
                }
            })
            .or_insert_with(|| (text, None));
    }

    map.into_iter()
        .map(|(time_ms, (text, translation))| LyricLine {
            time_ms,
            text,
            translation,
        })
        .collect()
}

/// 以 UTF-8 覆写保存歌词文件，必要时自动创建父目录。
pub fn save_lrc_file(path: &Path, content: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut file = File::create(path)?;
    file.write_all(content.as_bytes())?;
    Ok(())
}

/// 将毫秒时间戳格式化为 `[mm:ss.xx]`（百分秒精度）。
pub fn format_lrc_timestamp(ms: u32) -> String {
    let total_sec = ms / 1000;
    let minutes = total_sec / 60;
    let seconds = total_sec % 60;
    let hundredths = (ms % 1000) / 10;
    format!("[{:02}:{:02}.{:02}]", minutes, seconds, hundredths)
}

/// 将磁盘 `.lrc` 文件的每行时间戳整体偏移 `delta_ms`（正值延后、负值提前，下限钳制为 0）并直接覆写原文件，原 `[offset:]` 标签将被吸收并移除。
pub fn adjust_lrc_offset_on_disk(lrc_path: &Path, delta_ms: i32) -> std::io::Result<()> {
    let bytes = std::fs::read(lrc_path)?;
    let content = read_text_smart(&bytes);
    let lyrics = parse_lrc(&content);

    let mut out_content = String::new();
    for line in lyrics {
        let new_time = if delta_ms >= 0 {
            line.time_ms.saturating_add(delta_ms as u32)
        } else {
            line.time_ms.saturating_sub((-delta_ms) as u32)
        };

        let tag = format_lrc_timestamp(new_time);
        out_content.push_str(&format!("{}{}\n", tag, line.text));
        if let Some(trans) = line.translation {
            out_content.push_str(&format!("{}{}\n", tag, trans));
        }
    }

    save_lrc_file(lrc_path, &out_content)?;
    Ok(())
}

/// 查找与音频文件同目录同主文件名的 `.lrc` 歌词文件。
pub fn find_local_lrc_for_audio(audio_path: &Path) -> Option<PathBuf> {
    let lrc_candidate = audio_path.with_extension("lrc");
    if lrc_candidate.exists() {
        return Some(lrc_candidate);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_lrc() {
        let lrc = r#"
[00:00.00]晴天
[00:14.20]故事的小黄花 从出生那年就飘着
[00:14.20]The story's little yellow flower has been floating since I was born
[00:28.50]童年的荡秋千 随记忆一直晃到现在
"#;
        let lines = parse_lrc(lrc);
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[1].time_ms, 14200);
        assert_eq!(lines[1].text, "故事的小黄花 从出生那年就飘着");
        assert_eq!(
            lines[1].translation,
            Some("The story's little yellow flower has been floating since I was born".to_string())
        );
    }

    #[test]
    fn test_adjust_lrc_offset() {
        let temp_file = std::env::temp_dir().join("test_offset.lrc");
        let raw = "[00:10.00]测试歌词\n";
        save_lrc_file(&temp_file, raw).unwrap();

        adjust_lrc_offset_on_disk(&temp_file, -500).unwrap();
        let bytes = std::fs::read(&temp_file).unwrap();
        let content = read_text_smart(&bytes);
        assert!(content.contains("[00:09.50]测试歌词"));

        let _ = std::fs::remove_file(&temp_file);
    }

    #[test]
    fn test_parse_lrc_offset_and_clamp() {
        let lrc = r#"
[offset:500]
[00:01.00]第一句
[00:10.00]第二句
"#;
        let lines = parse_lrc(lrc);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].time_ms, 1500);
        assert_eq!(lines[1].time_ms, 10500);

        let neg_lrc = r#"
[offset:-2000]
[00:01.00]第一句
[00:05.00]第二句
"#;
        let neg_lines = parse_lrc(neg_lrc);
        assert_eq!(neg_lines[0].time_ms, 0);
        assert_eq!(neg_lines[1].time_ms, 3000);
    }

    #[test]
    fn test_parse_enhanced_and_multi_timestamp_lrc() {
        let lrc = r#"
[00:12.34]今[00:12.50]天[00:12.80]天气好
[00:15.00]<00:15.10>Hello <00:15.60>world (feat. AI)
[00:20.00][01:20.00]副歌重复句
"#;
        let lines = parse_lrc(lrc);
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[0].time_ms, 12340);
        assert_eq!(lines[0].text, "今天天气好");
        assert_eq!(lines[1].time_ms, 15000);
        assert_eq!(lines[1].text, "Hello world (feat. AI)");
        assert_eq!(lines[2].time_ms, 20000);
        assert_eq!(lines[2].text, "副歌重复句");
        assert_eq!(lines[3].time_ms, 80000);
        assert_eq!(lines[3].text, "副歌重复句");
    }

    #[test]
    fn test_adjust_lrc_offset_preserves_existing_offset_tag() {
        let temp_file = std::env::temp_dir().join("test_existing_offset_tag.lrc");
        let raw = "[offset:1000]\n[00:10.00]测试歌词\n";
        save_lrc_file(&temp_file, raw).unwrap();

        adjust_lrc_offset_on_disk(&temp_file, -500).unwrap();
        let bytes = std::fs::read(&temp_file).unwrap();
        let content = read_text_smart(&bytes);
        assert!(content.contains("[00:10.50]测试歌词"));
        assert!(!content.contains("[offset:"));

        let _ = std::fs::remove_file(&temp_file);
    }
}
