use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use serde::{Deserialize, Serialize};

use crate::library::cue::read_text_smart;
use crate::library::fs_utils::{read_file_bounded, write_bytes_atomic};

const MAX_LRC_FILE_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LyricLine {
    pub time_ms: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_time_ms: Option<u32>,
    pub text: String,
    pub translation: Option<String>,
}

fn parse_lrc_timestamp_with_precision(tag: &str) -> Option<(u32, usize)> {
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
    let (millis, frac_digits): (u32, usize) = if parts.len() == 3 {
        let ms_part = parts[2];
        if ms_part.len() >= 3 {
            (ms_part[..3].parse::<u32>().ok()?, 3)
        } else if ms_part.len() == 2 {
            (ms_part.parse::<u32>().ok()?.checked_mul(10)?, 2)
        } else {
            (ms_part.parse::<u32>().ok()?.checked_mul(100)?, 2)
        }
    } else {
        (0, 2)
    };

    let total_secs = minutes.checked_mul(60)?.checked_add(seconds)?;
    let total_ms = total_secs.checked_mul(1000)?.checked_add(millis)?;
    Some((total_ms, frac_digits))
}

pub fn parse_lrc_timestamp(tag: &str) -> Option<u32> {
    parse_lrc_timestamp_with_precision(tag).map(|(ms, _)| ms)
}

// LRC offset 协议约定正值延后、负值提前，解析时需保留符号以便后续统一平移时间轴
fn parse_offset_tag(trimmed: &str) -> Option<i64> {
    let lower = trimmed.to_ascii_lowercase();
    let start = lower.find("[offset:")?;
    let rest = &trimmed[start + 8..];
    let end = rest.find(']')?;
    let val_str = rest[..end].trim();
    val_str.parse::<i64>().ok()
}

// 遇正文即停，防止误吞增强 LRC 行内逐字标签导致拆分成重复行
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

// 剥离行内逐字标签时保留最大时间戳作为句尾锚点，供前端间奏/尾奏算法避免退化为纯字数盲估
fn strip_inline_word_timestamps(raw: &str) -> (String, Option<u32>) {
    let mut out = String::with_capacity(raw.len());
    let mut max_inline_ts: Option<u32> = None;
    let bytes = raw.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        let ch = bytes[i];
        if ch == b'<' || ch == b'[' {
            let close_ch = if ch == b'<' { '>' } else { ']' };
            if let Some(close_rel) = raw[i + 1..].find(close_ch) {
                let end_idx = i + 1 + close_rel + 1;
                let candidate = &raw[i..end_idx];
                if let Some(ts) = parse_lrc_timestamp(candidate) {
                    max_inline_ts = Some(max_inline_ts.map_or(ts, |prev| prev.max(ts)));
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

    (out.trim().to_string(), max_inline_ts)
}

// 先按原始时间戳聚合双语行再叠加 offset，避免负偏移归零后产生时间戳碰撞而误合并不同句
pub fn parse_lrc(content: &str) -> Vec<LyricLine> {
    let mut offset_ms: i64 = 0;
    let mut grouped_by_raw_ts: BTreeMap<u32, Vec<(String, Option<u32>)>> = BTreeMap::new();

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

        let (text, inline_end_ts) = strip_inline_word_timestamps(&trimmed[text_start..]);
        // 仅单行首时间戳场景才沿用行内逐字尾标，避免 `[t1][t2]` 复唱行把第一次出现的时间戳误套给第二次
        let scoped_inline_end = if time_tags.len() == 1 {
            inline_end_ts
        } else {
            None
        };
        for ts in time_tags {
            grouped_by_raw_ts
                .entry(ts)
                .or_default()
                .push((text.clone(), scoped_inline_end));
        }
    }

    let mut parsed_rows: Vec<(u32, u32, LyricLine)> = Vec::with_capacity(grouped_by_raw_ts.len());
    for (raw_ts, entries) in grouped_by_raw_ts {
        let mut non_empty: Vec<String> = Vec::new();
        let mut raw_end_ts: Option<u32> = None;
        for (item, maybe_end) in entries {
            if let Some(end_ts) = maybe_end {
                if end_ts > raw_ts {
                    raw_end_ts = Some(raw_end_ts.map_or(end_ts, |prev| prev.max(end_ts)));
                }
            }
            if !item.is_empty() && !non_empty.iter().any(|existing| existing == &item) {
                non_empty.push(item);
            }
        }

        let (text, translation) = if non_empty.is_empty() {
            (String::new(), None)
        } else {
            let main_text = non_empty.remove(0);
            let trans = if non_empty.is_empty() {
                None
            } else {
                Some(non_empty.join(" / "))
            };
            (main_text, trans)
        };

        let effective_ts = (raw_ts as i64)
            .saturating_add(offset_ms)
            .clamp(0, u32::MAX as i64) as u32;

        let effective_end_ts = raw_end_ts.and_then(|end_raw| {
            let shifted = (end_raw as i64)
                .saturating_add(offset_ms)
                .clamp(0, u32::MAX as i64) as u32;
            (shifted > effective_ts).then_some(shifted)
        });

        parsed_rows.push((
            effective_ts,
            raw_ts,
            LyricLine {
                time_ms: effective_ts,
                end_time_ms: effective_end_ts,
                text,
                translation,
            },
        ));
    }

    parsed_rows.sort_by_key(|(eff, raw, _)| (*eff, *raw));
    parsed_rows.into_iter().map(|(_, _, line)| line).collect()
}

// 采用同目录临时文件 + 带重试单步原子替换，防止写盘中断或文件锁竞争导致用户原歌词文件损坏
pub fn save_lrc_file(path: &Path, content: &str) -> std::io::Result<()> {
    let prefix = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("lyric.lrc");
    write_bytes_atomic(path, prefix, content.as_bytes(), true)
}

/// 带 2 MiB 体积上限安全读取本地 `.lrc` 歌词文本（自动识别编码），超限或读取失败时返回 `None`。
pub fn read_lrc_file_bounded(path: &Path) -> Option<String> {
    match read_file_bounded(path, MAX_LRC_FILE_BYTES) {
        Ok(Some(bytes)) => Some(read_text_smart(&bytes)),
        Ok(None) => {
            tracing::warn!(
                "跳过体积超过 2 MiB 上限的异常歌词文件: {}",
                path.display()
            );
            None
        }
        Err(_) => None,
    }
}

pub fn format_lrc_timestamp(ms: u32) -> String {
    let total_sec = ms / 1000;
    let minutes = total_sec / 60;
    let seconds = total_sec % 60;
    let hundredths = (ms % 1000) / 10;
    format!("[{:02}:{:02}.{:02}]", minutes, seconds, hundredths)
}

fn format_lrc_timestamp_with_precision(ms: u32, open: char, close: char, frac_digits: usize) -> String {
    let total_sec = ms / 1000;
    let minutes = total_sec / 60;
    let seconds = total_sec % 60;
    let rem_ms = ms % 1000;
    if frac_digits >= 3 {
        format!("{open}{minutes:02}:{seconds:02}.{rem_ms:03}{close}")
    } else {
        let hundredths = rem_ms / 10;
        format!("{open}{minutes:02}:{seconds:02}.{hundredths:02}{close}")
    }
}

fn strip_offset_tags_from_line(line: &str) -> (String, bool) {
    let mut out = String::with_capacity(line.len());
    let mut idx = 0usize;
    let mut removed_any = false;
    let lower = line.to_ascii_lowercase();

    while let Some(rel_pos) = lower[idx..].find("[offset:") {
        let abs_start = idx + rel_pos;
        out.push_str(&line[idx..abs_start]);
        if let Some(close_rel) = line[abs_start..].find(']') {
            idx = abs_start + close_rel + 1;
            removed_any = true;
        } else {
            out.push_str(&line[abs_start..]);
            idx = line.len();
            break;
        }
    }
    out.push_str(&line[idx..]);
    (out, removed_any)
}

fn shift_timestamps_in_line(line: &str, total_delta_ms: i64) -> String {
    let mut out = String::with_capacity(line.len());
    let mut i = 0usize;
    let bytes = line.as_bytes();

    while i < bytes.len() {
        let ch = bytes[i];
        if ch == b'[' || ch == b'<' {
            let open_ch = ch as char;
            let close_ch = if ch == b'<' { '>' } else { ']' };
            if let Some(close_rel) = line[i + 1..].find(close_ch) {
                let end_idx = i + 1 + close_rel + 1;
                let candidate = &line[i..end_idx];
                if let Some((ts_ms, frac_digits)) = parse_lrc_timestamp_with_precision(candidate) {
                    let shifted = (ts_ms as i64)
                        .saturating_add(total_delta_ms)
                        .clamp(0, u32::MAX as i64) as u32;
                    out.push_str(&format_lrc_timestamp_with_precision(
                        shifted,
                        open_ch,
                        close_ch,
                        frac_digits,
                    ));
                    i = end_idx;
                    continue;
                }
            }
        }

        if let Some(c) = line[i..].chars().next() {
            out.push(c);
            i += c.len_utf8();
        } else {
            break;
        }
    }

    out
}

/// 吸收单篇 LRC 文本内部的 `[offset:]` 标签并平移所有时间戳（同时剥离 `[offset:]` 标签）。
pub fn normalize_lrc_offsets(content: &str, extra_delta_ms: i64) -> String {
    let line_ending = if content.contains("\r\n") { "\r\n" } else { "\n" };

    let mut existing_offset_ms: i64 = 0;
    for line in content.lines() {
        if let Some(parsed_offset) = parse_offset_tag(line.trim()) {
            existing_offset_ms = parsed_offset;
        }
    }

    let total_delta_ms = existing_offset_ms.saturating_add(extra_delta_ms);
    let has_trailing_newline = content.ends_with('\n') || content.ends_with('\r');

    let mut output_lines: Vec<String> = Vec::new();
    for raw_line in content.lines() {
        let (without_offset, had_offset) = strip_offset_tags_from_line(raw_line);
        if had_offset && without_offset.trim().is_empty() {
            continue;
        }
        output_lines.push(shift_timestamps_in_line(&without_offset, total_delta_ms));
    }

    let mut out_content = output_lines.join(line_ending);
    if has_trailing_newline && !out_content.is_empty() {
        out_content.push_str(line_ending);
    }
    out_content
}

/// 合并主歌词与双语译文：在拼接前各自独立吸收自身的 `[offset:]` 标签，防止译文 `[offset:0]` 覆盖主歌词偏移导致双语错位。
pub fn merge_bilingual_lrc(primary_lrc: &str, translation_lrc: Option<&str>) -> String {
    let Some(trans) = translation_lrc.filter(|s| !s.trim().is_empty()) else {
        return primary_lrc.to_string();
    };
    let normalized_primary = normalize_lrc_offsets(primary_lrc, 0);
    let normalized_trans = normalize_lrc_offsets(trans, 0);
    format!(
        "{}\n{}",
        normalized_primary.trim_end_matches(['\r', '\n']),
        normalized_trans.trim_start_matches(['\r', '\n'])
    )
}

// 吸收并移除已有 [offset:] 标签，防止重复微调时外部播放器与本应用对偏移量产生双重叠加
pub fn adjust_lrc_offset_on_disk(lrc_path: &Path, delta_ms: i32) -> std::io::Result<()> {
    let Some(bytes) = read_file_bounded(lrc_path, MAX_LRC_FILE_BYTES)? else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "歌词文件体积超过 2 MiB 上限",
        ));
    };
    let content = read_text_smart(&bytes);
    let out_content = normalize_lrc_offsets(&content, delta_ms as i64);

    save_lrc_file(lrc_path, &out_content)?;
    Ok(())
}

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
    use std::time::{SystemTime, UNIX_EPOCH};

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
        assert_eq!(lines[1].end_time_ms, None);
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
        assert_eq!(lines[0].end_time_ms, Some(12800));
        assert_eq!(lines[0].text, "今天天气好");
        assert_eq!(lines[1].time_ms, 15000);
        assert_eq!(lines[1].end_time_ms, Some(15600));
        assert_eq!(lines[1].text, "Hello world (feat. AI)");
        assert_eq!(lines[2].time_ms, 20000);
        assert_eq!(lines[2].end_time_ms, None);
        assert_eq!(lines[2].text, "副歌重复句");
        assert_eq!(lines[3].time_ms, 80000);
        assert_eq!(lines[3].end_time_ms, None);
        assert_eq!(lines[3].text, "副歌重复句");
    }

    #[test]
    fn test_parse_enhanced_lrc_end_time_with_offset() {
        let lrc = r#"
[offset:400]
[00:10.00]<00:10.50>词<00:12.20>尾
"#;
        let lines = parse_lrc(lrc);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].time_ms, 10400);
        assert_eq!(lines[0].end_time_ms, Some(12600));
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

    #[test]
    fn test_parse_lrc_negative_offset_and_trilingual_preserve_lines() {
        let lrc = r#"
[offset:-5000]
[00:01.00]前奏第一句
[00:02.00]前奏第二句
[00:10.00]原文歌词
[00:10.00]English Lyric
[00:10.00]日本語訳
"#;
        let lines = parse_lrc(lrc);
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0].time_ms, 0);
        assert_eq!(lines[0].text, "前奏第一句");
        assert_eq!(lines[0].translation, None);
        assert_eq!(lines[1].time_ms, 0);
        assert_eq!(lines[1].text, "前奏第二句");
        assert_eq!(lines[1].translation, None);

        assert_eq!(lines[2].time_ms, 5000);
        assert_eq!(lines[2].text, "原文歌词");
        assert_eq!(
            lines[2].translation,
            Some("English Lyric / 日本語訳".to_string())
        );
    }

    #[test]
    fn test_adjust_lrc_offset_on_disk_lossless_and_min_i32() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let temp_file = std::env::temp_dir().join(format!("test_lossless_{nanos}.lrc"));
        let raw = "[ti:夜曲]\r\n[ar:周杰伦]\r\n[00:12.345]你<00:12.555>好(和声)\r\n";
        save_lrc_file(&temp_file, raw).unwrap();

        adjust_lrc_offset_on_disk(&temp_file, 250).unwrap();
        let updated = std::fs::read_to_string(&temp_file).unwrap();
        assert!(updated.contains("[ti:夜曲]"));
        assert!(updated.contains("[ar:周杰伦]"));
        assert!(updated.contains("[00:12.595]你<00:12.805>好(和声)"));

        // 避免极端负值触发有符号算术溢出 panic
        adjust_lrc_offset_on_disk(&temp_file, i32::MIN).unwrap();
        let clamped = std::fs::read_to_string(&temp_file).unwrap();
        assert!(clamped.contains("[00:00.000]你<00:00.000>好(和声)"));

        let _ = std::fs::remove_file(&temp_file);
    }

    #[test]
    fn test_merge_bilingual_lrc_preserves_independent_offsets() {
        let primary = "[offset:500]\n[00:10.00]Original Line\n";
        let trans = "[offset:0]\n[00:10.50]中文译文\n";
        let merged = merge_bilingual_lrc(primary, Some(trans));
        assert!(!merged.contains("[offset:"));
        let parsed = parse_lrc(&merged);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].time_ms, 10_500);
        assert_eq!(parsed[0].text, "Original Line");
        assert_eq!(parsed[0].translation.as_deref(), Some("中文译文"));
    }
}
