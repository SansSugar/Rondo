use std::path::{Path, PathBuf};
use crate::library::models::{CueSheetInfo, CueTrackInfo};

/// 将 CUE `mm:ss:ff` 时间戳换算为毫秒（CDDA 标准为 75 帧/秒）；格式非法返回 `None`。
pub fn parse_cue_timestamp(time_str: &str) -> Option<u32> {
    let parts: Vec<&str> = time_str.trim().split(':').collect();
    if parts.len() != 3 {
        return None;
    }

    let minutes: u32 = parts[0].parse().ok()?;
    let seconds: u32 = parts[1].parse().ok()?;
    let frames: u32 = parts[2].parse().ok()?;

    let total_ms = (minutes * 60 + seconds) * 1000 + (frames * 1000) / 75;
    Some(total_ms)
}

/// 自动检测编码并解码文本字节流：跳过 UTF-8 BOM 后优先按 UTF-8 解析，失败则降级为 GB18030（兼容 GBK/GB2312）。
pub fn read_text_smart(bytes: &[u8]) -> String {
    let slice = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        &bytes[3..]
    } else {
        bytes
    };

    if let Ok(utf8_str) = std::str::from_utf8(slice) {
        return utf8_str.to_string();
    }

    let (cow, _, _) = encoding_rs::GB18030.decode(slice);
    cow.into_owned()
}

/// 解析 CUE 文本内容并计算各分轨起止时间（非末轨 `end_ms` 取下一轨 `start_ms`，末轨为 `None`）；无有效音轨时返回 `None`。
pub fn parse_cue_content(content: &str) -> Option<CueSheetInfo> {
    let mut album_title = String::new();
    let mut album_performer = String::new();
    let mut referenced_audio_file = String::new();

    let mut tracks: Vec<CueTrackInfo> = Vec::new();

    let mut current_track_num: Option<u32> = None;
    let mut current_title = String::new();
    let mut current_performer = String::new();
    let mut current_index01_ms: Option<u32> = None;

    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("REM ") {
            continue;
        }

        if let Some(rest) = trimmed.strip_prefix("FILE ") {
            if let Some(quote_start) = rest.find('"') {
                if let Some(quote_end) = rest[quote_start + 1..].find('"') {
                    referenced_audio_file = rest[quote_start + 1..quote_start + 1 + quote_end].to_string();
                }
            } else {
                let parts: Vec<&str> = rest.split_whitespace().collect();
                if let Some(first) = parts.first() {
                    referenced_audio_file = first.to_string();
                }
            }
        } else if let Some(rest) = trimmed.strip_prefix("TRACK ") {
            if let (Some(num), Some(start_ms)) = (current_track_num, current_index01_ms) {
                tracks.push(CueTrackInfo {
                    track_number: num,
                    title: if current_title.is_empty() {
                        format!("Track {:02}", num)
                    } else {
                        current_title.clone()
                    },
                    performer: if current_performer.is_empty() {
                        album_performer.clone()
                    } else {
                        current_performer.clone()
                    },
                    start_ms,
                    end_ms: None,
                });
            }

            let parts: Vec<&str> = rest.split_whitespace().collect();
            if let Some(first) = parts.first() {
                current_track_num = first.parse().ok();
            }
            current_title.clear();
            current_performer.clear();
            current_index01_ms = None;
        } else if let Some(rest) = trimmed.strip_prefix("TITLE ") {
            let val = rest.trim().trim_matches('"').to_string();
            if current_track_num.is_some() {
                current_title = val;
            } else {
                album_title = val;
            }
        } else if let Some(rest) = trimmed.strip_prefix("PERFORMER ") {
            let val = rest.trim().trim_matches('"').to_string();
            if current_track_num.is_some() {
                current_performer = val;
            } else {
                album_performer = val;
            }
        } else if let Some(rest) = trimmed.strip_prefix("INDEX 01 ") {
            if let Some(ms) = parse_cue_timestamp(rest) {
                current_index01_ms = Some(ms);
            }
        }
    }

    if let (Some(num), Some(start_ms)) = (current_track_num, current_index01_ms) {
        tracks.push(CueTrackInfo {
            track_number: num,
            title: if current_title.is_empty() {
                format!("Track {:02}", num)
            } else {
                current_title
            },
            performer: if current_performer.is_empty() {
                album_performer.clone()
            } else {
                current_performer
            },
            start_ms,
            end_ms: None,
        });
    }

    if tracks.is_empty() {
        return None;
    }

    for i in 0..tracks.len() - 1 {
        let next_start = tracks[i + 1].start_ms;
        tracks[i].end_ms = Some(next_start);
    }

    Some(CueSheetInfo {
        album_title,
        album_performer,
        referenced_audio_file,
        tracks,
    })
}

/// 读取并解析 `.cue` 文件，推导关联音频路径：原始引用不存在时按同主文件名遍历常见扩展名回退匹配，仍未命中则保留原始推导路径。
pub fn parse_cue_file(cue_path: &Path) -> Option<(CueSheetInfo, PathBuf)> {
    let bytes = std::fs::read(cue_path).ok()?;
    let content = read_text_smart(&bytes);
    let cue_info = parse_cue_content(&content)?;

    let parent_dir = cue_path.parent().unwrap_or_else(|| Path::new(""));
    let raw_audio_path = parent_dir.join(&cue_info.referenced_audio_file);

    if raw_audio_path.exists() {
        return Some((cue_info, raw_audio_path));
    }

    let stem = raw_audio_path.file_stem().or_else(|| cue_path.file_stem());
    if let Some(stem_name) = stem {
        for ext in &["flac", "wav", "mp3", "ogg", "ape"] {
            let candidate = parent_dir.join(format!("{}.{}", stem_name.to_string_lossy(), ext));
            if candidate.exists() {
                return Some((cue_info, candidate));
            }
        }
    }

    Some((cue_info, raw_audio_path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_cue_timestamp() {
        assert_eq!(parse_cue_timestamp("00:00:00"), Some(0));
        assert_eq!(parse_cue_timestamp("01:00:00"), Some(60_000));
        assert_eq!(parse_cue_timestamp("00:01:75"), Some(2_000));
    }

    #[test]
    fn test_parse_cue_content() {
        let cue = r#"
REM GENRE Pop
PERFORMER "周杰伦"
TITLE "叶惠美"
FILE "Jay.flac" WAVE
  TRACK 01 AUDIO
    TITLE "以父之名"
    INDEX 01 00:00:00
  TRACK 02 AUDIO
    TITLE "懦夫"
    INDEX 01 05:43:00
  TRACK 03 AUDIO
    TITLE "晴天"
    INDEX 01 09:21:00
"#;
        let sheet = parse_cue_content(cue).expect("解析应该成功");
        assert_eq!(sheet.album_title, "叶惠美");
        assert_eq!(sheet.album_performer, "周杰伦");
        assert_eq!(sheet.referenced_audio_file, "Jay.flac");
        assert_eq!(sheet.tracks.len(), 3);

        assert_eq!(sheet.tracks[0].title, "以父之名");
        assert_eq!(sheet.tracks[0].start_ms, 0);
        assert_eq!(sheet.tracks[0].end_ms, Some(343_000));

        assert_eq!(sheet.tracks[1].title, "懦夫");
        assert_eq!(sheet.tracks[1].start_ms, 343_000);
        assert_eq!(sheet.tracks[1].end_ms, Some(561_000));

        assert_eq!(sheet.tracks[2].title, "晴天");
        assert_eq!(sheet.tracks[2].start_ms, 561_000);
        assert_eq!(sheet.tracks[2].end_ms, None);
    }
}
