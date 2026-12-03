use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use walkdir::WalkDir;

use crate::library::cue::parse_cue_file;
use crate::library::db::LibraryDatabase;
use crate::library::metadata::read_audio_metadata;
use crate::library::models::Track;

const SUPPORTED_AUDIO_EXTENSIONS: &[&str] = &["flac", "wav", "mp3", "ogg"];

fn is_supported_audio_ext(ext: &str) -> bool {
    SUPPORTED_AUDIO_EXTENSIONS.contains(&ext)
}

fn upsert_cue_sheet(cue_path: &Path, db: &LibraryDatabase) -> Option<(PathBuf, usize)> {
    let (sheet_info, audio_path) = parse_cue_file(cue_path)?;

    let file_size = std::fs::metadata(&audio_path).map(|m| m.len()).unwrap_or(0);
    let mtime = std::fs::metadata(&audio_path)
        .and_then(|m| m.modified())
        .unwrap_or(UNIX_EPOCH)
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();

    let meta_opt = read_audio_metadata(&audio_path);
    let format = audio_path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("FLAC")
        .to_uppercase();

    let parent_duration_ms = meta_opt.as_ref().map(|m| m.duration_ms).unwrap_or(0);
    let mut inserted = 0usize;

    for (idx, track_info) in sheet_info.tracks.into_iter().enumerate() {
        let track_num = (idx + 1) as u32;
        let start_ms = track_info.start_ms;
        let end_ms = track_info.end_ms.unwrap_or(parent_duration_ms);
        let duration_ms = end_ms.saturating_sub(start_ms);

        let track = Track {
            id: 0,
            file_path: audio_path.to_string_lossy().to_string(),
            title: track_info.title,
            artist: if !track_info.performer.is_empty() {
                track_info.performer
            } else {
                sheet_info.album_performer.clone()
            },
            album: sheet_info.album_title.clone(),
            genre: meta_opt.as_ref().and_then(|m| m.genre.clone()),
            year: meta_opt.as_ref().and_then(|m| m.year),
            track_number: Some(track_num),
            duration_ms,
            bitrate: meta_opt.as_ref().and_then(|m| m.bitrate),
            sample_rate: meta_opt.as_ref().and_then(|m| m.sample_rate),
            channels: meta_opt.as_ref().and_then(|m| m.channels),
            bit_depth: meta_opt.as_ref().and_then(|m| m.bit_depth),
            format: format.clone(),
            file_size,
            mtime,
            cue_sheet_path: Some(cue_path.to_string_lossy().to_string()),
            cue_index: Some(track_num),
            cue_start_ms: Some(start_ms),
            cue_end_ms: Some(end_ms),
            is_favorite: false,
            favorite_added_at: None,
            created_at: 0,
            updated_at: 0,
        };

        if db.upsert_track(&track).is_ok() {
            inserted += 1;
        }
    }

    Some((audio_path, inserted))
}

fn build_single_audio_track(audio_path: &Path) -> Option<Track> {
    let meta = read_audio_metadata(audio_path)?;
    let file_size = std::fs::metadata(audio_path).map(|m| m.len()).unwrap_or(0);
    let mtime = std::fs::metadata(audio_path)
        .and_then(|m| m.modified())
        .unwrap_or(UNIX_EPOCH)
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();

    let file_stem_name = audio_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("未知歌曲")
        .to_string();

    Some(Track {
        id: 0,
        file_path: audio_path.to_string_lossy().to_string(),
        title: meta.title.unwrap_or(file_stem_name),
        artist: meta.artist.unwrap_or_else(|| "未知艺术家".to_string()),
        album: meta.album.unwrap_or_else(|| "未知专辑".to_string()),
        genre: meta.genre,
        year: meta.year,
        track_number: meta.track_number,
        duration_ms: meta.duration_ms,
        bitrate: meta.bitrate,
        sample_rate: meta.sample_rate,
        channels: meta.channels,
        bit_depth: meta.bit_depth,
        format: meta.format,
        file_size,
        mtime,
        cue_sheet_path: None,
        cue_index: Some(0),
        cue_start_ms: None,
        cue_end_ms: None,
        is_favorite: false,
        favorite_added_at: None,
        created_at: 0,
        updated_at: 0,
    })
}

/// 递归扫描指定目录（跟随符号链接），优先解析 CUE 分轨并排除对应底包整轨，再录入其余独立音频，返回成功入库数量。
pub fn scan_directory(dir_path: &Path, db: &LibraryDatabase) -> usize {
    let mut cue_files: Vec<PathBuf> = Vec::new();
    let mut audio_files: Vec<PathBuf> = Vec::new();

    for entry in WalkDir::new(dir_path)
        .follow_links(true)
        .into_iter()
        .filter_map(|e| e.ok())
    {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }

        if let Some(ext_os) = path.extension() {
            let ext = ext_os.to_string_lossy().to_lowercase();
            if ext == "cue" {
                cue_files.push(path.to_path_buf());
            } else if is_supported_audio_ext(&ext) {
                audio_files.push(path.to_path_buf());
            }
        }
    }

    let mut scanned_count = 0;
    let mut cue_referenced_audio: HashSet<PathBuf> = HashSet::new();

    // 先处理 CUE 分轨并记录引用的底包音频，避免后续重复入库未分轨整轨
    for cue_path in &cue_files {
        if let Some((audio_path, count)) = upsert_cue_sheet(cue_path, db) {
            cue_referenced_audio.insert(audio_path);
            scanned_count += count;
        }
    }

    for audio_path in &audio_files {
        if cue_referenced_audio.contains(audio_path) {
            continue;
        }

        if let Some(track) = build_single_audio_track(audio_path) {
            if db.upsert_track(&track).is_ok() {
                scanned_count += 1;
            }
        }
    }

    scanned_count
}

/// 启动自动扫描汇总结果。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct StartupScanSummary {
    pub added_or_updated: usize,
    pub removed: usize,
}

impl StartupScanSummary {
    pub fn has_changes(&self) -> bool {
        self.added_or_updated > 0 || self.removed > 0
    }
}

fn normalize_path_key(path: &str) -> String {
    path.replace('\\', "/").to_lowercase()
}

fn is_path_under_folder(file_path: &str, folder_path: &Path) -> bool {
    let norm_file = normalize_path_key(file_path);
    let mut norm_folder = normalize_path_key(&folder_path.to_string_lossy());
    while norm_folder.ends_with('/') {
        norm_folder.pop();
    }
    if norm_folder.is_empty() {
        return false;
    }
    let prefix = format!("{norm_folder}/");
    norm_file.starts_with(&prefix)
}

fn read_file_size_and_mtime(path: &Path) -> Option<(u64, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    let size = meta.len();
    let mtime = meta
        .modified()
        .unwrap_or(UNIX_EPOCH)
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    Some((size, mtime))
}

/// 软件启动时扫描全部已启用监控目录的增删改变动（跳过未挂载/不可访问目录，仅针对文件大小或修改时间变化的文件重建标签）。
pub fn sync_monitored_folders_on_startup(db: &LibraryDatabase) -> StartupScanSummary {
    let folders = match db.get_monitored_folders() {
        Ok(list) => list,
        Err(err) => {
            tracing::warn!("启动读取监控目录失败: {err}");
            return StartupScanSummary::default();
        }
    };

    let accessible_folders: Vec<_> = folders
        .into_iter()
        .filter(|f| f.is_monitored && Path::new(&f.path).is_dir())
        .collect();

    if accessible_folders.is_empty() {
        return StartupScanSummary::default();
    }

    let existing_tracks = db.get_all_tracks().unwrap_or_default();
    let mut existing_standalone: HashMap<String, (u64, u64)> = HashMap::new();
    let mut existing_cue_tracks: HashMap<String, Vec<&Track>> = HashMap::new();

    for t in &existing_tracks {
        if let Some(ref cue_path) = t.cue_sheet_path {
            existing_cue_tracks
                .entry(normalize_path_key(cue_path))
                .or_default()
                .push(t);
        } else if t.cue_index.unwrap_or(0) == 0 {
            existing_standalone.insert(normalize_path_key(&t.file_path), (t.file_size, t.mtime));
        }
    }

    let mut summary = StartupScanSummary::default();
    let mut cue_referenced_audio: HashSet<PathBuf> = HashSet::new();
    let mut cue_referenced_audio_keys: HashSet<String> = HashSet::new();
    let mut expected_cue_max_index: HashMap<String, u32> = HashMap::new();
    let mut visited_cue_keys: HashSet<String> = HashSet::new();
    let mut visited_audio_keys: HashSet<String> = HashSet::new();

    for folder in &accessible_folders {
        let folder_path = Path::new(&folder.path);
        let mut cue_files: Vec<PathBuf> = Vec::new();
        let mut audio_files: Vec<PathBuf> = Vec::new();

        for entry in WalkDir::new(folder_path)
            .follow_links(true)
            .into_iter()
            .filter_map(|e| e.ok())
        {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            if let Some(ext_os) = path.extension() {
                let ext = ext_os.to_string_lossy().to_lowercase();
                if ext == "cue" {
                    cue_files.push(path.to_path_buf());
                } else if is_supported_audio_ext(&ext) {
                    audio_files.push(path.to_path_buf());
                }
            }
        }

        for cue_path in &cue_files {
            let cue_key = normalize_path_key(&cue_path.to_string_lossy());
            if !visited_cue_keys.insert(cue_key.clone()) {
                continue;
            }

            let Some((sheet_info, audio_path)) = parse_cue_file(cue_path) else {
                continue;
            };
            if !audio_path.is_file() || sheet_info.tracks.is_empty() {
                continue;
            }

            let audio_key = normalize_path_key(&audio_path.to_string_lossy());
            let track_len = sheet_info.tracks.len() as u32;
            expected_cue_max_index.insert(cue_key.clone(), track_len);
            cue_referenced_audio.insert(audio_path.clone());
            cue_referenced_audio_keys.insert(audio_key.clone());

            let cue_mtime = read_file_size_and_mtime(cue_path).map(|(_, m)| m).unwrap_or(0);
            let (audio_size, audio_mtime) =
                read_file_size_and_mtime(&audio_path).unwrap_or((0, 0));

            let is_unchanged = existing_cue_tracks
                .get(&cue_key)
                .map(|rows| {
                    rows.len() == sheet_info.tracks.len()
                        && rows.iter().all(|r| {
                            normalize_path_key(&r.file_path) == audio_key
                                && r.file_size == audio_size
                                && r.mtime == audio_mtime
                                && r.updated_at >= cue_mtime
                        })
                })
                .unwrap_or(false);

            if !is_unchanged {
                if let Some((_, count)) = upsert_cue_sheet(cue_path, db) {
                    summary.added_or_updated += count;
                }
            }
        }

        for audio_path in &audio_files {
            if cue_referenced_audio.contains(audio_path) {
                continue;
            }
            let audio_key = normalize_path_key(&audio_path.to_string_lossy());
            if !visited_audio_keys.insert(audio_key.clone()) {
                continue;
            }

            if let Some((file_size, mtime)) = read_file_size_and_mtime(audio_path) {
                if let Some(&(prev_size, prev_mtime)) = existing_standalone.get(&audio_key) {
                    if prev_size == file_size && prev_mtime == mtime {
                        continue;
                    }
                }
            }

            if let Some(track) = build_single_audio_track(audio_path) {
                if db.upsert_track(&track).is_ok() {
                    summary.added_or_updated += 1;
                }
            }
        }

        let _ = db.update_monitored_folder_scanned_at(folder.id);
    }

    // 清理隶属当前可访问监控目录、但磁盘文件已移除或被新 CUE 分轨替代的旧曲目记录
    let mut removed_ids: Vec<i64> = Vec::new();
    for t in &existing_tracks {
        let under_accessible = accessible_folders
            .iter()
            .any(|f| is_path_under_folder(&t.file_path, Path::new(&f.path)));
        if !under_accessible {
            continue;
        }

        if let Some(ref cue_path) = t.cue_sheet_path {
            let cue_key = normalize_path_key(cue_path);
            let missing_file =
                !Path::new(cue_path).is_file() || !Path::new(&t.file_path).is_file();
            let trimmed_by_cue = expected_cue_max_index
                .get(&cue_key)
                .map(|&max_idx| t.cue_index.unwrap_or(0) > max_idx)
                .unwrap_or(false);
            if missing_file || trimmed_by_cue {
                removed_ids.push(t.id);
            }
        } else {
            let audio_key = normalize_path_key(&t.file_path);
            let missing_file = !Path::new(&t.file_path).is_file();
            let superseded_by_cue =
                t.cue_index.unwrap_or(0) == 0 && cue_referenced_audio_keys.contains(&audio_key);
            if missing_file || superseded_by_cue {
                removed_ids.push(t.id);
            }
        }
    }

    if !removed_ids.is_empty() {
        match db.delete_tracks_by_ids(&removed_ids) {
            Ok(deleted) => summary.removed = deleted,
            Err(err) => tracing::warn!("启动扫描清理失效曲目失败: {err}"),
        }
    }

    summary
}

/// 从命令行参数中提取有效的受支持音频/CUE 文件路径（过滤命令行标志、无效路径，并结合 `cwd` 转绝对路径去重）。
pub fn extract_audio_paths_from_args(args: &[String], cwd: Option<&Path>) -> Vec<PathBuf> {
    let mut result = Vec::new();
    let mut seen = HashSet::new();

    for raw in args {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('-') {
            continue;
        }

        let candidate = Path::new(trimmed);
        let resolved = if candidate.is_relative() {
            match cwd {
                Some(base) => base.join(candidate),
                None => candidate.to_path_buf(),
            }
        } else {
            candidate.to_path_buf()
        };

        if !resolved.is_file() {
            continue;
        }

        let Some(ext) = resolved
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_lowercase())
        else {
            continue;
        };

        if ext != "cue" && !is_supported_audio_ext(&ext) {
            continue;
        }

        let dedup_key = resolved.to_string_lossy().to_lowercase();
        if seen.insert(dedup_key) {
            result.push(resolved);
        }
    }

    result
}

/// 按传入的外部音频/CUE 路径列表去重入库或复用现有曲库记录（保留既有 ID 与收藏状态），返回可播放 `Track` 列表。
pub fn import_audio_paths(paths: &[PathBuf], db: &LibraryDatabase) -> Vec<Track> {
    let mut result = Vec::new();
    let mut seen_ids = HashSet::new();

    for path in paths {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_lowercase())
            .unwrap_or_default();

        if ext == "cue" {
            if upsert_cue_sheet(path, db).is_some() {
                let cue_str = path.to_string_lossy();
                if let Ok(cue_tracks) = db.get_tracks_by_cue_sheet(&cue_str) {
                    for t in cue_tracks {
                        if seen_ids.insert(t.id) {
                            result.push(t);
                        }
                    }
                }
            }
            continue;
        }

        let path_str = path.to_string_lossy();
        if let Ok(Some(existing)) = db.get_track_by_file_path(&path_str) {
            if seen_ids.insert(existing.id) {
                result.push(existing);
            }
            continue;
        }

        if let Some(track) = build_single_audio_track(path) {
            if let Ok(row_id) = db.upsert_track(&track) {
                let fetched = db
                    .get_track_by_file_path(&path_str)
                    .ok()
                    .flatten()
                    .or_else(|| db.get_track_by_id(row_id).ok().flatten());
                if let Some(t) = fetched {
                    if seen_ids.insert(t.id) {
                        result.push(t);
                    }
                }
            }
        }
    }

    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::time::SystemTime;

    #[test]
    fn test_extract_audio_paths_from_args() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let tmp_dir = std::env::temp_dir().join(format!("rondo_scanner_args_{nanos}"));
        std::fs::create_dir_all(&tmp_dir).unwrap();

        let mp3_file = tmp_dir.join("song.mp3");
        let cue_file = tmp_dir.join("album.cue");
        let txt_file = tmp_dir.join("notes.txt");
        File::create(&mp3_file).unwrap();
        File::create(&cue_file).unwrap();
        File::create(&txt_file).unwrap();

        let args = vec![
            "--minimized".to_string(),
            "".to_string(),
            "song.mp3".to_string(),
            mp3_file.to_string_lossy().to_uppercase(),
            cue_file.to_string_lossy().to_string(),
            txt_file.to_string_lossy().to_string(),
            "missing.flac".to_string(),
        ];

        let extracted = extract_audio_paths_from_args(&args, Some(&tmp_dir));
        assert_eq!(extracted.len(), 2);
        assert_eq!(extracted[0], mp3_file);
        assert_eq!(extracted[1], cue_file);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    fn write_minimal_wav(path: &Path) {
        use std::io::Write;
        let sample_bytes = [0u8; 4];
        let mut wav = Vec::with_capacity(44 + sample_bytes.len());
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36u32 + sample_bytes.len() as u32).to_le_bytes());
        wav.extend_from_slice(b"WAVE");
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&44100u32.to_le_bytes());
        wav.extend_from_slice(&176400u32.to_le_bytes());
        wav.extend_from_slice(&4u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&(sample_bytes.len() as u32).to_le_bytes());
        wav.extend_from_slice(&sample_bytes);
        let mut f = File::create(path).unwrap();
        f.write_all(&wav).unwrap();
    }

    #[test]
    fn test_sync_monitored_folders_on_startup() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let tmp_dir = std::env::temp_dir().join(format!("rondo_startup_scan_{nanos}"));
        let music_dir = tmp_dir.join("music");
        let unmounted_dir = tmp_dir.join("unmounted");
        std::fs::create_dir_all(&music_dir).unwrap();

        let db = LibraryDatabase::new(tmp_dir.join("library.db")).unwrap();
        let wav_keep = music_dir.join("keep.wav");
        let wav_delete = music_dir.join("delete.wav");
        write_minimal_wav(&wav_keep);
        write_minimal_wav(&wav_delete);

        db.add_monitored_folder(&music_dir.to_string_lossy()).unwrap();
        db.add_monitored_folder(&unmounted_dir.to_string_lossy())
            .unwrap();
        assert_eq!(scan_directory(&music_dir, &db), 2);

        // 插入一条位于未挂载目录的历史曲目，验证目录不存在时不会被误删
        let mut unmounted_track = build_single_audio_track(&wav_keep).unwrap();
        unmounted_track.file_path = unmounted_dir.join("offline.wav").to_string_lossy().to_string();
        db.upsert_track(&unmounted_track).unwrap();

        // 模拟关闭期间：删除 delete.wav，新增 added.wav，保留 keep.wav
        std::fs::remove_file(&wav_delete).unwrap();
        let wav_add = music_dir.join("added.wav");
        write_minimal_wav(&wav_add);

        let summary = sync_monitored_folders_on_startup(&db);
        assert_eq!(summary.added_or_updated, 1);
        assert_eq!(summary.removed, 1);

        // 再次无变动扫描应全部跳过
        let second = sync_monitored_folders_on_startup(&db);
        assert_eq!(second, StartupScanSummary::default());

        let tracks = db.get_all_tracks().unwrap();
        let paths: HashSet<String> = tracks.into_iter().map(|t| t.file_path).collect();
        assert!(paths.contains(&wav_keep.to_string_lossy().to_string()));
        assert!(paths.contains(&wav_add.to_string_lossy().to_string()));
        assert!(paths.contains(&unmounted_track.file_path));
        assert!(!paths.contains(&wav_delete.to_string_lossy().to_string()));

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
