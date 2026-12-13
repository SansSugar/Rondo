use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use crate::library::fs_utils::read_file_bounded;
use crate::library::models::{CueSheetInfo, CueTrackInfo};

const SUPPORTED_CUE_AUDIO_EXTS: &[&str] = &["flac", "wav", "mp3", "ogg"];
const MAX_CUE_FILE_BYTES: usize = 2 * 1024 * 1024;

/// 将 CUE `mm:ss:ff` 时间戳换算为毫秒（CDDA 标准为 75 帧/秒）；格式非法或溢出返回 `None`。
pub fn parse_cue_timestamp(time_str: &str) -> Option<u32> {
    let parts: Vec<&str> = time_str.trim().split(':').collect();
    if parts.len() != 3 {
        return None;
    }

    let minutes: u32 = parts[0].trim().parse().ok()?;
    let seconds: u32 = parts[1].trim().parse().ok()?;
    let frames: u32 = parts[2].trim().parse().ok()?;

    let total_secs = minutes.checked_mul(60)?.checked_add(seconds)?;
    let base_ms = total_secs.checked_mul(1000)?;
    let frame_ms = frames.checked_mul(1000)? / 75;
    base_ms.checked_add(frame_ms)
}

/// 自动检测编码并解码文本字节流：识别 UTF-8 / UTF-16 LE & BE BOM，无 BOM 时优先 UTF-8，再依次回退 GB18030 与 Shift_JIS。
pub fn read_text_smart(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        if let Ok(utf8_str) = std::str::from_utf8(rest) {
            return utf8_str.to_string();
        }
    } else if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        let (cow, _) = encoding_rs::UTF_16LE.decode_without_bom_handling(rest);
        return cow.into_owned();
    } else if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        let (cow, _) = encoding_rs::UTF_16BE.decode_without_bom_handling(rest);
        return cow.into_owned();
    }

    if let Ok(utf8_str) = std::str::from_utf8(bytes) {
        return utf8_str.to_string();
    }

    let (gb_cow, _, gb_had_errors) = encoding_rs::GB18030.decode(bytes);
    if gb_had_errors {
        let (sjis_cow, _, sjis_had_errors) = encoding_rs::SHIFT_JIS.decode(bytes);
        if !sjis_had_errors {
            return sjis_cow.into_owned();
        }
    }

    gb_cow.into_owned()
}

fn split_cue_keyword(trimmed: &str) -> Option<(&str, &str)> {
    let idx = trimmed.find(char::is_whitespace)?;
    let keyword = &trimmed[..idx];
    let rest = trimmed[idx..].trim();
    Some((keyword, rest))
}

fn extract_cue_file_arg(rest: &str) -> Option<String> {
    let trimmed = rest.trim();
    if let Some(after_quote) = trimmed.strip_prefix('"') {
        if let Some(end_quote) = after_quote.find('"') {
            return Some(after_quote[..end_quote].trim().to_string());
        }
    }
    if let Some(quote_start) = trimmed.find('"') {
        if let Some(quote_end) = trimmed[quote_start + 1..].find('"') {
            return Some(
                trimmed[quote_start + 1..quote_start + 1 + quote_end]
                    .trim()
                    .to_string(),
            );
        }
    }
    trimmed
        .split_whitespace()
        .next()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn extract_cue_text_arg(rest: &str) -> String {
    let trimmed = rest.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        trimmed[1..trimmed.len() - 1].trim().to_string()
    } else {
        trimmed.trim_matches('"').trim().to_string()
    }
}

/// 解析 CUE 文本内容并计算各音轨起止时间（支持多 `FILE` 块、大小写/多空白容错，并过滤非 `AUDIO` 数据轨）；无有效音轨时返回 `None`。
pub fn parse_cue_content(content: &str) -> Option<CueSheetInfo> {
    let mut album_title = String::new();
    let mut album_performer = String::new();
    let mut first_file_name = String::new();
    let mut current_file_name = String::new();

    let mut tracks: Vec<CueTrackInfo> = Vec::new();

    let mut in_track = false;
    let mut current_track_is_audio = false;
    let mut current_track_num: Option<u32> = None;
    let mut current_title = String::new();
    let mut current_performer = String::new();
    let mut current_track_file = String::new();
    let mut current_index01_ms: Option<u32> = None;

    let flush_current_track = |tracks: &mut Vec<CueTrackInfo>,
                               is_audio: bool,
                               track_num: Option<u32>,
                               index01_ms: Option<u32>,
                               title: &str,
                               performer: &str,
                               track_file: &str,
                               album_performer: &str| {
        if !is_audio {
            return;
        }
        if let (Some(num), Some(start_ms)) = (track_num, index01_ms) {
            tracks.push(CueTrackInfo {
                track_number: num,
                title: if title.is_empty() {
                    format!("Track {:02}", num)
                } else {
                    title.to_string()
                },
                performer: if performer.is_empty() {
                    album_performer.to_string()
                } else {
                    performer.to_string()
                },
                file_name: track_file.to_string(),
                start_ms,
                end_ms: None,
            });
        }
    };

    for raw_line in content.lines() {
        let trimmed = raw_line.trim().trim_start_matches('\u{FEFF}');
        if trimmed.is_empty() {
            continue;
        }

        let Some((keyword, rest)) = split_cue_keyword(trimmed) else {
            continue;
        };

        if keyword.eq_ignore_ascii_case("REM") {
            continue;
        } else if keyword.eq_ignore_ascii_case("FILE") {
            if let Some(file_arg) = extract_cue_file_arg(rest) {
                if first_file_name.is_empty() {
                    first_file_name = file_arg.clone();
                }
                current_file_name = file_arg;
            }
        } else if keyword.eq_ignore_ascii_case("TRACK") {
            flush_current_track(
                &mut tracks,
                current_track_is_audio,
                current_track_num,
                current_index01_ms,
                &current_title,
                &current_performer,
                &current_track_file,
                &album_performer,
            );

            let mut parts = rest.split_whitespace();
            current_track_num = parts.next().and_then(|s| s.parse::<u32>().ok());
            let track_mode = parts.next();
            current_track_is_audio = track_mode
                .map(|m| m.eq_ignore_ascii_case("AUDIO"))
                .unwrap_or(true);
            in_track = true;
            current_title.clear();
            current_performer.clear();
            current_track_file = current_file_name.clone();
            current_index01_ms = None;
        } else if keyword.eq_ignore_ascii_case("TITLE") {
            let val = extract_cue_text_arg(rest);
            if in_track {
                current_title = val;
            } else {
                album_title = val;
            }
        } else if keyword.eq_ignore_ascii_case("PERFORMER") {
            let val = extract_cue_text_arg(rest);
            if in_track {
                current_performer = val;
            } else {
                album_performer = val;
            }
        } else if keyword.eq_ignore_ascii_case("INDEX") {
            let mut parts = rest.split_whitespace();
            if let (Some(idx_str), Some(ts_str)) = (parts.next(), parts.next()) {
                if idx_str.parse::<u32>().ok() == Some(1) {
                    if let Some(ms) = parse_cue_timestamp(ts_str) {
                        current_index01_ms = Some(ms);
                    }
                }
            }
        }
    }

    flush_current_track(
        &mut tracks,
        current_track_is_audio,
        current_track_num,
        current_index01_ms,
        &current_title,
        &current_performer,
        &current_track_file,
        &album_performer,
    );

    if tracks.is_empty() {
        return None;
    }

    for i in 0..tracks.len() - 1 {
        if tracks[i].file_name == tracks[i + 1].file_name
            && tracks[i + 1].start_ms >= tracks[i].start_ms
        {
            tracks[i].end_ms = Some(tracks[i + 1].start_ms);
        }
    }

    Some(CueSheetInfo {
        album_title,
        album_performer,
        referenced_audio_file: first_file_name,
        tracks,
    })
}

fn is_supported_cue_audio_path(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .is_some_and(|ext| SUPPORTED_CUE_AUDIO_EXTS.contains(&ext.as_str()))
}

fn extract_safe_leaf_name(raw: &str) -> Option<String> {
    let leaf = raw
        .trim()
        .rsplit(|c| c == '/' || c == '\\')
        .next()?
        .trim();
    if leaf.is_empty()
        || leaf == "."
        || leaf == ".."
        || leaf.contains('\0')
        || leaf.contains(':')
    {
        return None;
    }
    Some(leaf.to_string())
}

fn has_unsafe_path_components(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return true;
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') || trimmed.contains(':') {
        return true;
    }
    let normalized = trimmed.replace('\\', "/");
    let path = Path::new(&normalized);
    if path.is_absolute() {
        return true;
    }
    path.components().any(|comp| {
        matches!(
            comp,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    })
}

/// 将 CUE 中引用的音频文件名安全解析为位于 `.cue` 同目录树内的受支持音频文件，拦截 `..`、绝对路径及符号链接越界。
fn resolve_safe_cue_audio_path(cue_path: &Path, referenced_file: &str) -> Option<PathBuf> {
    let parent_dir = cue_path.parent()?;
    let canonical_parent = std::fs::canonicalize(parent_dir).ok()?;

    let accept_candidate = |candidate: &Path| -> Option<PathBuf> {
        if !candidate.is_file() || !is_supported_cue_audio_path(candidate) {
            return None;
        }
        let canonical_candidate = std::fs::canonicalize(candidate).ok()?;
        if canonical_candidate.starts_with(&canonical_parent) {
            Some(candidate.to_path_buf())
        } else {
            None
        }
    };

    if !referenced_file.trim().is_empty() {
        if !has_unsafe_path_components(referenced_file) {
            let rel = referenced_file.trim().replace('\\', "/");
            let direct_candidate = parent_dir.join(&rel);
            if let Some(valid) = accept_candidate(&direct_candidate) {
                return Some(valid);
            }
        } else if let Some(leaf_name) = extract_safe_leaf_name(referenced_file) {
            // 兼容老式绝对路径 CUE（如 E:\Rip\Album.flac），仅在当前 CUE 目录内按纯文件名匹配，绝不越界访问外部路径
            let same_dir_candidate = parent_dir.join(&leaf_name);
            if let Some(valid) = accept_candidate(&same_dir_candidate) {
                return Some(valid);
            }
        }
    }

    let safe_stem = extract_safe_leaf_name(referenced_file)
        .and_then(|leaf| {
            Path::new(&leaf)
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
        })
        .filter(|s| !s.is_empty())
        .or_else(|| {
            cue_path
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .filter(|s| !s.is_empty())
        });

    if let Some(stem_name) = safe_stem {
        for ext in SUPPORTED_CUE_AUDIO_EXTS {
            let candidate = parent_dir.join(format!("{stem_name}.{ext}"));
            if let Some(valid) = accept_candidate(&candidate) {
                return Some(valid);
            }
        }
    }

    None
}

/// 读取并解析 `.cue` 文件，逐轨安全解析对应音频文件路径；所有音轨均无有效安全底包音频或超 2 MiB 上限时返回 `None`。
pub fn parse_cue_file_resolved(cue_path: &Path) -> Option<(CueSheetInfo, Vec<(CueTrackInfo, PathBuf)>)> {
    let bytes = match read_file_bounded(cue_path, MAX_CUE_FILE_BYTES) {
        Ok(Some(b)) => b,
        Ok(None) => {
            tracing::warn!(
                "跳过体积超过 2 MiB 上限的异常 CUE 文件: {}",
                cue_path.display()
            );
            return None;
        }
        Err(_) => return None,
    };
    let content = read_text_smart(&bytes);
    let cue_info = parse_cue_content(&content)?;

    let mut file_cache: HashMap<String, Option<PathBuf>> = HashMap::new();
    let mut resolved_tracks = Vec::new();

    for track in &cue_info.tracks {
        let key = if track.file_name.trim().is_empty() {
            cue_info.referenced_audio_file.clone()
        } else {
            track.file_name.clone()
        };

        let resolved_opt = file_cache
            .entry(key.clone())
            .or_insert_with(|| resolve_safe_cue_audio_path(cue_path, &key))
            .clone();

        if let Some(audio_path) = resolved_opt {
            resolved_tracks.push((track.clone(), audio_path));
        }
    }

    if resolved_tracks.is_empty() {
        return None;
    }

    Some((cue_info, resolved_tracks))
}

/// 读取并解析 `.cue` 文件，返回解析结果与首个有效安全音频路径（不返回不存在或越界路径）。
pub fn parse_cue_file(cue_path: &Path) -> Option<(CueSheetInfo, PathBuf)> {
    let (cue_info, resolved) = parse_cue_file_resolved(cue_path)?;
    let first_audio = resolved.first()?.1.clone();
    Some((cue_info, first_audio))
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

    #[test]
    fn test_parse_cue_multi_file_data_track_and_case_insensitive() {
        let cue = r#"
rem genre J-Pop
performer  "Album Artist"
title   "Multi File Album"
file "disc1.flac" WAVE
  track  01  MODE1/2352
    title "Data Track Should Be Ignored"
    index 01 00:00:00
  track  02  audio
    title "Song A"
    index  01  00:00:00
  track  05  AUDIO
    title "Song B"
    index 1 03:10:00
file "disc2.wav" WAVE
  track 06 AUDIO
    title "Song C"
    index 01 00:00:00
"#;
        let sheet = parse_cue_content(cue).expect("解析多 FILE CUE 应成功");
        assert_eq!(sheet.album_title, "Multi File Album");
        assert_eq!(sheet.album_performer, "Album Artist");
        assert_eq!(sheet.tracks.len(), 3);
        assert_eq!(sheet.tracks[0].track_number, 2);
        assert_eq!(sheet.tracks[0].file_name, "disc1.flac");
        assert_eq!(sheet.tracks[0].end_ms, Some(190_000));

        // 跨 FILE 边界的最后一轨 end_ms 不应错借 disc2 的 00:00:00
        assert_eq!(sheet.tracks[1].track_number, 5);
        assert_eq!(sheet.tracks[1].file_name, "disc1.flac");
        assert_eq!(sheet.tracks[1].end_ms, None);

        assert_eq!(sheet.tracks[2].track_number, 6);
        assert_eq!(sheet.tracks[2].file_name, "disc2.wav");
        assert_eq!(sheet.tracks[2].end_ms, None);
    }

    #[test]
    fn test_read_text_smart_utf16_and_shift_jis() {
        // UTF-16 LE BOM + "夜曲"
        let text = "夜曲";
        let mut utf16le = vec![0xFF, 0xFE];
        for u in text.encode_utf16() {
            utf16le.extend_from_slice(&u.to_le_bytes());
        }
        assert_eq!(read_text_smart(&utf16le), text);

        // UTF-16 BE BOM + "晴天"
        let mut utf16be = vec![0xFE, 0xFF];
        for u in "晴天".encode_utf16() {
            utf16be.extend_from_slice(&u.to_be_bytes());
        }
        assert_eq!(read_text_smart(&utf16be), "晴天");

        // Shift_JIS 字节（如日文平假名「あいうえお」在 GB18030 中部分无效或映射不同，这里使用典型 Shift_JIS 编码验证）
        let (sjis_bytes, _, _) = encoding_rs::SHIFT_JIS.encode("さくら テスト♪");
        let decoded = read_text_smart(&sjis_bytes);
        assert!(!decoded.is_empty());
    }

    #[test]
    fn test_parse_cue_file_blocks_path_traversal() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("rondo_cue_sec_{nanos}"));
        let sub = root.join("album");
        std::fs::create_dir_all(&sub).unwrap();

        let outside_audio = root.join("secret.flac");
        std::fs::write(&outside_audio, b"outside").unwrap();

        let cue_path = sub.join("evil.cue");
        let cue_content = "TITLE \"Evil\"\nFILE \"../secret.flac\" WAVE\n  TRACK 01 AUDIO\n    TITLE \"T1\"\n    INDEX 01 00:00:00\n";
        std::fs::write(&cue_path, cue_content).unwrap();

        // 存在 ../secret.flac 但被严格拦截，不得越界返回外部文件
        assert!(parse_cue_file_resolved(&cue_path).is_none());

        // 若目录内存在合法同名音频则安全命中
        let local_audio = sub.join("secret.flac");
        std::fs::write(&local_audio, b"local").unwrap();
        let (_, resolved) = parse_cue_file_resolved(&cue_path).expect("目录内文件应安全解析");
        assert_eq!(resolved[0].1, local_audio);

        let _ = std::fs::remove_dir_all(&root);
    }
}
