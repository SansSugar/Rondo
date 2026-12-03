use std::fs::File;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use crate::library::models::Track;

/// 将曲目列表导出为 UTF-8 M3U8 文件（文件名非法字符替换为 `_`），返回生成的文件路径。
pub fn export_m3u8(name: &str, tracks: &[Track], output_dir: &Path) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(output_dir)?;
    let clean_name = name.replace(|c: char| !c.is_alphanumeric() && c != '_' && c != '-', "_");
    let file_path = output_dir.join(format!("{}.m3u8", clean_name));

    let mut file = File::create(&file_path)?;
    writeln!(file, "#EXTM3U")?;

    for track in tracks {
        let seconds = (track.duration_ms / 1000).max(1);
        let display_title = if !track.artist.is_empty() {
            format!("{} - {}", track.artist, track.title)
        } else {
            track.title.clone()
        };

        writeln!(file, "#EXTINF:{},{}", seconds, display_title)?;
        writeln!(file, "{}", track.file_path)?;
    }

    Ok(file_path)
}

/// 解析 M3U8/M3U 文件并忽略空行与 `#` 注释行，相对路径按歌单所在目录拼接为完整路径。
pub fn parse_m3u8(m3u8_path: &Path) -> std::io::Result<Vec<PathBuf>> {
    let file = File::open(m3u8_path)?;
    let reader = BufReader::new(file);
    let parent = m3u8_path.parent().unwrap_or_else(|| Path::new(""));

    let mut results = Vec::new();

    for line_res in reader.lines() {
        let line = line_res?;
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }

        let p = Path::new(trimmed);
        if p.is_absolute() {
            results.push(p.to_path_buf());
        } else {
            results.push(parent.join(p));
        }
    }

    Ok(results)
}

/// 删除对应名称的 M3U8 文件（文件名经与导出一致的字符清洗）；文件不存在时直接返回 `Ok(())`。
pub fn delete_m3u8(name: &str, output_dir: &Path) -> std::io::Result<()> {
    let clean_name = name.replace(|c: char| !c.is_alphanumeric() && c != '_' && c != '-', "_");
    let file_path = output_dir.join(format!("{}.m3u8", clean_name));
    if file_path.exists() {
        std::fs::remove_file(file_path)?;
    }
    Ok(())
}

/// 重命名对应名称的 M3U8 文件；源文件不存在时返回 `Ok(None)`。
pub fn rename_m3u8(old_name: &str, new_name: &str, output_dir: &Path) -> std::io::Result<Option<PathBuf>> {
    let old_clean = old_name.replace(|c: char| !c.is_alphanumeric() && c != '_' && c != '-', "_");
    let new_clean = new_name.replace(|c: char| !c.is_alphanumeric() && c != '_' && c != '-', "_");
    let old_path = output_dir.join(format!("{}.m3u8", old_clean));
    let new_path = output_dir.join(format!("{}.m3u8", new_clean));

    if old_path.exists() {
        std::fs::rename(&old_path, &new_path)?;
        Ok(Some(new_path))
    } else {
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_export_and_parse_m3u8() {
        let temp_dir = std::env::temp_dir().join("rondo_test_playlists");
        let track = Track {
            id: 1,
            file_path: "C:/test/song.flac".to_string(),
            title: "夜曲".to_string(),
            artist: "周杰伦".to_string(),
            album: "十一月的萧邦".to_string(),
            genre: None,
            year: Some(2005),
            track_number: Some(1),
            duration_ms: 226000,
            bitrate: None,
            sample_rate: None,
            channels: None,
            bit_depth: None,
            format: "FLAC".to_string(),
            file_size: 20000000,
            mtime: 0,
            cue_sheet_path: None,
            cue_index: None,
            cue_start_ms: None,
            cue_end_ms: None,
            is_favorite: false,
            favorite_added_at: None,
            created_at: 0,
            updated_at: 0,
        };

        let m3u8_file = export_m3u8("我的精选", &[track], &temp_dir).expect("应成功导出");
        assert!(m3u8_file.exists());

        let parsed = parse_m3u8(&m3u8_file).expect("应成功解析");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0], PathBuf::from("C:/test/song.flac"));

        let _ = std::fs::remove_dir_all(&temp_dir);
    }
}
