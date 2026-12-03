use std::fs::File;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use crate::library::models::Track;

const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

fn fnv1a_hash_32(input: &str) -> u32 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in input.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    (hash ^ (hash >> 32)) as u32
}

fn is_windows_reserved_stem(stem: &str) -> bool {
    let upper = stem.trim().to_ascii_uppercase();
    WINDOWS_RESERVED_NAMES.contains(&upper.as_str())
}

/// 生成确定性且无碰撞的 `.m3u8` 文件名：纯安全字符直用原名，含非法字符或保留名时附加原始名称哈希后缀。
pub fn playlist_m3u8_filename(name: &str) -> String {
    let is_clean_and_safe = !name.is_empty()
        && name == name.trim()
        && !name.ends_with('.')
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || c == '_' || c == '-')
        && !is_windows_reserved_stem(name);

    if is_clean_and_safe {
        return format!("{name}.m3u8");
    }

    let mut sanitized: String = name
        .trim()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    while sanitized.ends_with('.') {
        sanitized.pop();
    }

    let hash = fnv1a_hash_32(name);
    if sanitized.is_empty() {
        format!("playlist_{hash:08x}.m3u8")
    } else {
        format!("{sanitized}_{hash:08x}.m3u8")
    }
}

fn sanitize_m3u8_line_text(raw: &str) -> String {
    raw.replace(['\r', '\n'], " ")
}

/// 安全替换文件（Windows 下目标已存在时通过临时备份两步原子切换并支持失败回滚）。
pub(crate) fn replace_file_safely(src: &Path, dst: &Path) -> std::io::Result<()> {
    if let (Ok(canon_src), Ok(canon_dst)) = (std::fs::canonicalize(src), std::fs::canonicalize(dst)) {
        if canon_src == canon_dst {
            return Ok(());
        }
    }

    if !dst.exists() {
        return std::fs::rename(src, dst);
    }

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let dst_name = dst
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("target");
    let backup_path = dst.with_file_name(format!(".{dst_name}.{nanos}.bak"));

    std::fs::rename(dst, &backup_path)?;
    match std::fs::rename(src, dst) {
        Ok(()) => {
            let _ = std::fs::remove_file(&backup_path);
            Ok(())
        }
        Err(rename_err) => {
            let _ = std::fs::rename(&backup_path, dst);
            Err(rename_err)
        }
    }
}

/// 将曲目列表导出为 UTF-8 M3U8 文件（防文件名碰撞，并为 CUE 分轨写入 `#EXT-X-RONDO-CUE` 起止偏移元数据），返回生成的文件路径。
pub fn export_m3u8(name: &str, tracks: &[Track], output_dir: &Path) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(output_dir)?;
    let file_name = playlist_m3u8_filename(name);
    let file_path = output_dir.join(&file_name);

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_path = output_dir.join(format!(".{file_name}.{nanos}.tmp"));

    let write_res = (|| -> std::io::Result<()> {
        let mut file = File::create(&tmp_path)?;
        writeln!(file, "#EXTM3U")?;

        for track in tracks {
            let seconds = (track.duration_ms / 1000).max(1);
            let artist = sanitize_m3u8_line_text(&track.artist);
            let title = sanitize_m3u8_line_text(&track.title);
            let display_title = if !artist.is_empty() {
                format!("{artist} - {title}")
            } else {
                title
            };

            if track.cue_sheet_path.is_some() || track.cue_index.unwrap_or(0) > 0 {
                let cue_sheet = track
                    .cue_sheet_path
                    .as_deref()
                    .map(sanitize_m3u8_line_text)
                    .unwrap_or_default();
                let cue_idx = track
                    .cue_index
                    .map(|v| v.to_string())
                    .unwrap_or_default();
                let start_ms = track
                    .cue_start_ms
                    .map(|v| v.to_string())
                    .unwrap_or_default();
                let end_ms = track
                    .cue_end_ms
                    .map(|v| v.to_string())
                    .unwrap_or_default();
                writeln!(
                    file,
                    "#EXT-X-RONDO-CUE:sheet={cue_sheet}|index={cue_idx}|start={start_ms}|end={end_ms}"
                )?;
            }

            writeln!(file, "#EXTINF:{},{}", seconds, display_title)?;
            writeln!(file, "{}", sanitize_m3u8_line_text(&track.file_path))?;
        }

        file.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }

    if let Err(err) = replace_file_safely(&tmp_path, &file_path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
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

fn resolve_existing_playlist_path(
    stored_path: Option<&str>,
    name: &str,
    output_dir: &Path,
) -> PathBuf {
    if let Some(raw) = stored_path {
        let candidate = PathBuf::from(raw);
        if candidate.is_file() {
            if let (Ok(canon_dir), Ok(canon_cand)) = (
                std::fs::canonicalize(output_dir),
                std::fs::canonicalize(&candidate),
            ) {
                if canon_cand.starts_with(&canon_dir) {
                    return candidate;
                }
            }
        }
    }

    let safe_path = output_dir.join(playlist_m3u8_filename(name));
    if safe_path.is_file() {
        return safe_path;
    }

    // 兼容清理旧版本仅按 `_` 清洗导出的历史文件
    let legacy_clean = name.replace(|c: char| !c.is_alphanumeric() && c != '_' && c != '-', "_");
    let legacy_path = output_dir.join(format!("{legacy_clean}.m3u8"));
    if legacy_path.is_file() {
        return legacy_path;
    }

    safe_path
}

/// 删除歌单对应的 M3U8 文件（优先定位数据库记录路径并校验目录边界）；文件不存在时返回 `Ok(())`。
pub fn delete_m3u8_resolved(
    stored_path: Option<&str>,
    name: &str,
    output_dir: &Path,
) -> std::io::Result<()> {
    let target = resolve_existing_playlist_path(stored_path, name, output_dir);
    if target.is_file() {
        std::fs::remove_file(target)?;
    }
    Ok(())
}

/// 删除对应名称的 M3U8 文件；文件不存在时直接返回 `Ok(())`。
pub fn delete_m3u8(name: &str, output_dir: &Path) -> std::io::Result<()> {
    delete_m3u8_resolved(None, name, output_dir)
}

/// 重命名对应名称的 M3U8 文件（安全覆盖已有目标文件）；源文件不存在时返回 `Ok(None)`。
pub fn rename_m3u8_resolved(
    stored_path: Option<&str>,
    old_name: &str,
    new_name: &str,
    output_dir: &Path,
) -> std::io::Result<Option<PathBuf>> {
    let old_path = resolve_existing_playlist_path(stored_path, old_name, output_dir);
    let new_path = output_dir.join(playlist_m3u8_filename(new_name));

    if old_path.is_file() {
        replace_file_safely(&old_path, &new_path)?;
        Ok(Some(new_path))
    } else {
        Ok(None)
    }
}

/// 重命名对应名称的 M3U8 文件；源文件不存在时返回 `Ok(None)`。
pub fn rename_m3u8(old_name: &str, new_name: &str, output_dir: &Path) -> std::io::Result<Option<PathBuf>> {
    rename_m3u8_resolved(None, old_name, new_name, output_dir)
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

    #[test]
    fn test_playlist_filename_no_collision_and_safe_overwrite_rename() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let temp_dir = std::env::temp_dir().join(format!("rondo_pl_safe_{nanos}"));

        assert_ne!(
            playlist_m3u8_filename("My List"),
            playlist_m3u8_filename("My/List")
        );
        assert_ne!(playlist_m3u8_filename("CON"), "CON.m3u8");

        let cue_track = Track {
            id: 2,
            file_path: "C:/album/disc.flac".to_string(),
            title: "分轨一".to_string(),
            artist: "歌手".to_string(),
            album: "专辑".to_string(),
            genre: None,
            year: None,
            track_number: Some(1),
            duration_ms: 180_000,
            bitrate: None,
            sample_rate: None,
            channels: None,
            bit_depth: None,
            format: "FLAC".to_string(),
            file_size: 1000,
            mtime: 0,
            cue_sheet_path: Some("C:/album/disc.cue".to_string()),
            cue_index: Some(1),
            cue_start_ms: Some(0),
            cue_end_ms: Some(180_000),
            is_favorite: false,
            favorite_added_at: None,
            created_at: 0,
            updated_at: 0,
        };

        let p1 = export_m3u8("My List", &[cue_track.clone()], &temp_dir).unwrap();
        let p2 = export_m3u8("My/List", &[cue_track], &temp_dir).unwrap();
        assert_ne!(p1, p2);
        let content = std::fs::read_to_string(&p1).unwrap();
        assert!(content.contains("#EXT-X-RONDO-CUE:sheet=C:/album/disc.cue|index=1|start=0|end=180000"));

        // Windows 下重命名覆盖已存在目标不应报错
        let renamed = rename_m3u8("My List", "My/List", &temp_dir)
            .unwrap()
            .expect("应成功覆盖重命名");
        assert_eq!(renamed, p2);
        assert!(!p1.exists());
        assert!(p2.exists());

        let _ = std::fs::remove_dir_all(&temp_dir);
    }
}
