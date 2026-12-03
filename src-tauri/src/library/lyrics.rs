use std::collections::BTreeMap;
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use serde::{Deserialize, Serialize};

use crate::library::cue::read_text_smart;
use crate::library::playlist::replace_file_safely;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LyricLine {
    pub time_ms: u32,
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

/// 解析 LRC 时间标签（支持 `[mm:ss.xx]`、`[mm:ss:xx]`、`[mm:ss.xxx]` 及尖括号 `<...>` 形式），返回毫秒数；格式非法或溢出返回 `None`。
pub fn parse_lrc_timestamp(tag: &str) -> Option<u32> {
    parse_lrc_timestamp_with_precision(tag).map(|(ms, _)| ms)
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

/// 解析 LRC 文本：先按原始时间戳聚合双语/多语行，再应用 `[offset:±ms]`（钳制至 `[0, u32::MAX]`），避免负偏移归零碰撞丢行或误合并。
pub fn parse_lrc(content: &str) -> Vec<LyricLine> {
    let mut offset_ms: i64 = 0;
    let mut grouped_by_raw_ts: BTreeMap<u32, Vec<String>> = BTreeMap::new();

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
            grouped_by_raw_ts.entry(ts).or_default().push(text.clone());
        }
    }

    let mut parsed_rows: Vec<(u32, u32, LyricLine)> = Vec::with_capacity(grouped_by_raw_ts.len());
    for (raw_ts, entries) in grouped_by_raw_ts {
        let mut non_empty: Vec<String> = Vec::new();
        for item in entries {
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

        parsed_rows.push((
            effective_ts,
            raw_ts,
            LyricLine {
                time_ms: effective_ts,
                text,
                translation,
            },
        ));
    }

    parsed_rows.sort_by_key(|(eff, raw, _)| (*eff, *raw));
    parsed_rows.into_iter().map(|(_, _, line)| line).collect()
}

/// 以 UTF-8 原子写回歌词文件（先写同目录临时文件再安全替换），必要时自动创建父目录。
pub fn save_lrc_file(path: &Path, content: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("lyric.lrc");
    let tmp_path = path.with_file_name(format!(".{file_name}.{nanos}.tmp"));

    {
        let mut file = File::create(&tmp_path)?;
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
    }

    if let Err(err) = replace_file_safely(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }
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

/// 原地无损微调磁盘 `.lrc` 文件内全部行首及逐字时间戳（保留 `[ti:]`/`[ar:]` 等元标签与毫秒精度），并吸收已有 `[offset:]` 标签。
pub fn adjust_lrc_offset_on_disk(lrc_path: &Path, delta_ms: i32) -> std::io::Result<()> {
    let bytes = std::fs::read(lrc_path)?;
    let content = read_text_smart(&bytes);
    let line_ending = if content.contains("\r\n") { "\r\n" } else { "\n" };

    let mut existing_offset_ms: i64 = 0;
    for line in content.lines() {
        if let Some(parsed_offset) = parse_offset_tag(line.trim()) {
            existing_offset_ms = parsed_offset;
        }
    }

    let total_delta_ms = existing_offset_ms.saturating_add(delta_ms as i64);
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

        // 极端负值 i32::MIN 不得导致算术溢出 panic
        adjust_lrc_offset_on_disk(&temp_file, i32::MIN).unwrap();
        let clamped = std::fs::read_to_string(&temp_file).unwrap();
        assert!(clamped.contains("[00:00.000]你<00:00.000>好(和声)"));

        let _ = std::fs::remove_file(&temp_file);
    }
}
