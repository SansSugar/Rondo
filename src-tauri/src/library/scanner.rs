use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::UNIX_EPOCH;
use walkdir::WalkDir;

use crate::library::cue::parse_cue_file_resolved;
use crate::library::db::LibraryDatabase;
use crate::library::metadata::{read_audio_metadata, AudioMetadata};
use crate::library::models::Track;

const SUPPORTED_AUDIO_EXTENSIONS: &[&str] = &["flac", "wav", "mp3", "ogg"];

fn is_supported_audio_ext_ignore_case(ext: &str) -> bool {
    SUPPORTED_AUDIO_EXTENSIONS
        .iter()
        .any(|&supported| ext.eq_ignore_ascii_case(supported))
}

struct CachedAudioFileMeta {
    file_size: u64,
    mtime: u64,
    meta: Option<AudioMetadata>,
    format: String,
}

fn build_cue_sheet_tracks(cue_path: &Path) -> Option<(Vec<PathBuf>, Vec<Track>)> {
    let (sheet_info, resolved_tracks) = parse_cue_file_resolved(cue_path)?;
    let cue_sheet_str = cue_path.to_string_lossy().to_string();

    let mut file_meta_cache: HashMap<PathBuf, CachedAudioFileMeta> = HashMap::new();
    let mut used_indices_by_file: HashMap<String, HashSet<u32>> = HashMap::new();
    let mut referenced_paths: Vec<PathBuf> = Vec::new();
    let mut seen_ref_keys: HashSet<String> = HashSet::new();
    let mut tracks: Vec<Track> = Vec::with_capacity(resolved_tracks.len());

    for (track_info, audio_path) in resolved_tracks {
        let audio_key = normalize_path_key(&audio_path.to_string_lossy());
        if seen_ref_keys.insert(audio_key.clone()) {
            referenced_paths.push(audio_path.clone());
        }

        let cached = file_meta_cache.entry(audio_path.clone()).or_insert_with(|| {
            let (file_size, mtime) = read_file_size_and_mtime(&audio_path).unwrap_or((0, 0));
            let meta = read_audio_metadata(&audio_path);
            let format = audio_path
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("FLAC")
                .to_uppercase();
            CachedAudioFileMeta {
                file_size,
                mtime,
                meta,
                format,
            }
        });

        let used_indices = used_indices_by_file.entry(audio_key).or_default();
        let mut track_num = track_info.track_number.max(1);
        while !used_indices.insert(track_num) {
            track_num = track_num.saturating_add(1);
        }

        let parent_duration_ms = cached.meta.as_ref().map(|m| m.duration_ms).unwrap_or(0);
        let start_ms = track_info.start_ms;
        let end_ms = track_info
            .end_ms
            .or_else(|| (parent_duration_ms > 0).then_some(parent_duration_ms));
        let duration_ms = end_ms
            .unwrap_or(parent_duration_ms)
            .saturating_sub(start_ms);

        tracks.push(Track {
            id: 0,
            file_path: audio_path.to_string_lossy().to_string(),
            title: track_info.title,
            artist: if !track_info.performer.is_empty() {
                track_info.performer
            } else {
                sheet_info.album_performer.clone()
            },
            album: sheet_info.album_title.clone(),
            genre: cached.meta.as_ref().and_then(|m| m.genre.clone()),
            year: cached.meta.as_ref().and_then(|m| m.year),
            track_number: Some(track_num),
            duration_ms,
            bitrate: cached.meta.as_ref().and_then(|m| m.bitrate),
            sample_rate: cached.meta.as_ref().and_then(|m| m.sample_rate),
            channels: cached.meta.as_ref().and_then(|m| m.channels),
            bit_depth: cached.meta.as_ref().and_then(|m| m.bit_depth),
            format: cached.format.clone(),
            file_size: cached.file_size,
            mtime: cached.mtime,
            cue_sheet_path: Some(cue_sheet_str.clone()),
            cue_index: Some(track_num),
            cue_start_ms: Some(start_ms),
            cue_end_ms: end_ms,
            is_favorite: false,
            favorite_added_at: None,
            created_at: 0,
            updated_at: 0,
        });
    }

    if tracks.is_empty() {
        return None;
    }

    Some((referenced_paths, tracks))
}

fn upsert_cue_sheet(cue_path: &Path, db: &LibraryDatabase) -> Option<(Vec<PathBuf>, usize)> {
    let (audio_paths, tracks) = build_cue_sheet_tracks(cue_path)?;
    let inserted = db.upsert_tracks_batch(&tracks).ok()?;
    Some((audio_paths, inserted))
}

fn build_single_tracks_parallel(audio_paths: &[PathBuf]) -> Vec<Track> {
    if audio_paths.is_empty() {
        return Vec::new();
    }
    if audio_paths.len() <= 8 {
        return audio_paths
            .iter()
            .filter_map(|p| build_single_audio_track(p))
            .collect();
    }

    let worker_count = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(2)
        .clamp(2, 12)
        .min(audio_paths.len());
    let next_idx = AtomicUsize::new(0);
    let batch_size = if audio_paths.len() >= 64 { 16 } else { 4 };

    std::thread::scope(|scope| {
        let handles: Vec<_> = (0..worker_count)
            .map(|_| {
                scope.spawn(|| {
                    let mut local = Vec::new();
                    loop {
                        let start = next_idx.fetch_add(batch_size, Ordering::Relaxed);
                        if start >= audio_paths.len() {
                            break;
                        }
                        let end = (start + batch_size).min(audio_paths.len());
                        for p in &audio_paths[start..end] {
                            if let Some(track) = build_single_audio_track(p) {
                                local.push(track);
                            }
                        }
                    }
                    local
                })
            })
            .collect();

        let mut out = Vec::with_capacity(audio_paths.len());
        for handle in handles {
            if let Ok(mut part) = handle.join() {
                out.append(&mut part);
            }
        }
        out
    })
}

fn build_single_audio_track(audio_path: &Path) -> Option<Track> {
    let meta = read_audio_metadata(audio_path)?;
    let (file_size, mtime) = read_file_size_and_mtime(audio_path).unwrap_or((0, 0));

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

/// 递归扫描指定目录（跟随符号链接），并发解析元数据并单事务批量入库，优先解析有效 CUE 分轨并过滤对应底包整轨。
pub fn scan_directory(dir_path: &Path, db: &LibraryDatabase) -> usize {
    let mut cue_files: Vec<PathBuf> = Vec::new();
    let mut audio_files: Vec<PathBuf> = Vec::new();

    for entry in WalkDir::new(dir_path)
        .follow_links(true)
        .into_iter()
        .filter_map(|e| e.ok())
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        if let Some(ext) = path.extension().and_then(|s| s.to_str()) {
            if ext.eq_ignore_ascii_case("cue") {
                cue_files.push(path.to_path_buf());
            } else if is_supported_audio_ext_ignore_case(ext) {
                audio_files.push(path.to_path_buf());
            }
        }
    }

    let mut cue_referenced_audio_keys: HashSet<String> = HashSet::new();
    let mut tracks_to_upsert: Vec<Track> = Vec::new();

    // 先处理有效 CUE 分轨并记录归一化底包音频键，避免大小写/斜杠差异导致整轨与分轨同时入库
    for cue_path in &cue_files {
        if let Some((audio_paths, mut cue_tracks)) = build_cue_sheet_tracks(cue_path) {
            for audio_path in audio_paths {
                cue_referenced_audio_keys.insert(normalize_path_key(&audio_path.to_string_lossy()));
            }
            tracks_to_upsert.append(&mut cue_tracks);
        }
    }

    let mut seen_audio_keys: HashSet<String> = HashSet::new();
    let standalone_paths: Vec<PathBuf> = audio_files
        .into_iter()
        .filter(|audio_path| {
            let key = normalize_path_key(&audio_path.to_string_lossy());
            !cue_referenced_audio_keys.contains(&key) && seen_audio_keys.insert(key)
        })
        .collect();

    let mut standalone_tracks = build_single_tracks_parallel(&standalone_paths);
    tracks_to_upsert.append(&mut standalone_tracks);

    db.upsert_tracks_batch(&tracks_to_upsert).unwrap_or(0)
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
    let trimmed = path.trim();
    let stripped = trimmed
        .strip_prefix(r"\\?\UNC\")
        .map(|s| format!(r"\\{s}"))
        .or_else(|| trimmed.strip_prefix(r"\\?\").map(|s| s.to_string()))
        .unwrap_or_else(|| trimmed.to_string());
    stripped.replace('\\', "/").to_lowercase()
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
    let mut cue_referenced_audio_keys: HashSet<String> = HashSet::new();
    let mut expected_cue_indices: HashMap<String, HashSet<u32>> = HashMap::new();
    let mut visited_cue_keys: HashSet<String> = HashSet::new();
    let mut visited_audio_keys: HashSet<String> = HashSet::new();
    let mut discovered_audio_keys: HashSet<String> = HashSet::new();
    let mut pending_upsert_tracks: Vec<Track> = Vec::new();
    let mut pending_audio_paths: Vec<PathBuf> = Vec::new();

    for folder in &accessible_folders {
        let folder_path = Path::new(&folder.path);
        let mut cue_files: Vec<PathBuf> = Vec::new();
        let mut audio_files: Vec<PathBuf> = Vec::new();

        for entry in WalkDir::new(folder_path)
            .follow_links(true)
            .into_iter()
            .filter_map(|e| e.ok())
        {
            if !entry.file_type().is_file() {
                continue;
            }
            let path = entry.path();
            if let Some(ext) = path.extension().and_then(|s| s.to_str()) {
                if ext.eq_ignore_ascii_case("cue") {
                    cue_files.push(path.to_path_buf());
                } else if is_supported_audio_ext_ignore_case(ext) {
                    discovered_audio_keys.insert(normalize_path_key(&path.to_string_lossy()));
                    audio_files.push(path.to_path_buf());
                }
            }
        }

        for cue_path in &cue_files {
            let cue_key = normalize_path_key(&cue_path.to_string_lossy());
            if !visited_cue_keys.insert(cue_key.clone()) {
                continue;
            }

            // 未变更的 CUE 专辑仅校验 .cue 与全部底包文件 stat 后直接短路，避免冷启动重开数百 MB 整轨文件
            let cue_stat = read_file_size_and_mtime(cue_path);
            if let (Some((_, cue_mtime)), Some(rows)) = (cue_stat, existing_cue_tracks.get(&cue_key))
            {
                if !rows.is_empty() && rows.iter().all(|r| r.updated_at >= cue_mtime) {
                    let mut audio_stat_cache: HashMap<String, Option<(u64, u64)>> = HashMap::new();
                    let all_audio_unchanged = rows.iter().all(|r| {
                        let audio_key = normalize_path_key(&r.file_path);
                        let disk_stat = *audio_stat_cache
                            .entry(audio_key)
                            .or_insert_with(|| read_file_size_and_mtime(Path::new(&r.file_path)));
                        disk_stat == Some((r.file_size, r.mtime))
                    });
                    if all_audio_unchanged {
                        let mut indices: HashSet<u32> = HashSet::with_capacity(rows.len());
                        for r in rows {
                            indices.insert(r.cue_index.unwrap_or(0));
                            cue_referenced_audio_keys.insert(normalize_path_key(&r.file_path));
                        }
                        expected_cue_indices.insert(cue_key.clone(), indices);
                        continue;
                    }
                }
            }

            let Some((audio_paths, mut cue_tracks)) = build_cue_sheet_tracks(cue_path) else {
                continue;
            };

            let indices: HashSet<u32> = cue_tracks
                .iter()
                .filter_map(|t| t.cue_index)
                .collect();
            expected_cue_indices.insert(cue_key.clone(), indices);
            for audio_path in audio_paths {
                cue_referenced_audio_keys.insert(normalize_path_key(&audio_path.to_string_lossy()));
            }

            let cue_mtime = cue_stat.map(|(_, m)| m).unwrap_or(0);
            let is_unchanged = existing_cue_tracks
                .get(&cue_key)
                .map(|rows| {
                    rows.len() == cue_tracks.len()
                        && cue_tracks.iter().all(|expected| {
                            let expected_key = normalize_path_key(&expected.file_path);
                            rows.iter().any(|r| {
                                r.cue_index == expected.cue_index
                                    && normalize_path_key(&r.file_path) == expected_key
                                    && r.file_size == expected.file_size
                                    && r.mtime == expected.mtime
                                    && r.updated_at >= cue_mtime
                            })
                        })
                })
                .unwrap_or(false);

            if !is_unchanged {
                pending_upsert_tracks.append(&mut cue_tracks);
            }
        }

        for audio_path in &audio_files {
            let audio_key = normalize_path_key(&audio_path.to_string_lossy());
            if cue_referenced_audio_keys.contains(&audio_key) {
                continue;
            }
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

            pending_audio_paths.push(audio_path.clone());
        }

        let _ = db.update_monitored_folder_scanned_at(folder.id);
    }

    // 过滤在跨目录扫描期间后续才被 CUE 引用的音频文件
    pending_audio_paths.retain(|audio_path| {
        let audio_key = normalize_path_key(&audio_path.to_string_lossy());
        !cue_referenced_audio_keys.contains(&audio_key)
    });
    let mut standalone_tracks = build_single_tracks_parallel(&pending_audio_paths);
    pending_upsert_tracks.append(&mut standalone_tracks);

    if !pending_upsert_tracks.is_empty() {
        match db.upsert_tracks_batch(&pending_upsert_tracks) {
            Ok(count) => summary.added_or_updated = count,
            Err(err) => tracing::warn!("启动扫描批量更新曲目失败: {err}"),
        }
    }

    let accessible_folder_prefixes: Vec<String> = accessible_folders
        .iter()
        .filter_map(|f| {
            let mut norm = normalize_path_key(&f.path);
            while norm.ends_with('/') {
                norm.pop();
            }
            if norm.is_empty() {
                None
            } else {
                Some(format!("{norm}/"))
            }
        })
        .collect();

    // 清理隶属当前可访问监控目录、但磁盘文件已移除或被新 CUE 分轨替代的旧曲目记录
    let mut removed_ids: Vec<i64> = Vec::new();
    for t in &existing_tracks {
        let file_key = normalize_path_key(&t.file_path);
        let under_accessible = accessible_folder_prefixes
            .iter()
            .any(|prefix| file_key.starts_with(prefix));
        if !under_accessible {
            continue;
        }

        if let Some(ref cue_path) = t.cue_sheet_path {
            let cue_key = normalize_path_key(cue_path);
            let cue_exists = visited_cue_keys.contains(&cue_key) || Path::new(cue_path).is_file();
            let audio_exists =
                discovered_audio_keys.contains(&file_key) || Path::new(&t.file_path).is_file();
            let missing_file = !cue_exists || !audio_exists;
            let trimmed_by_cue = expected_cue_indices
                .get(&cue_key)
                .is_some_and(|set| !set.contains(&t.cue_index.unwrap_or(0)));
            if missing_file || trimmed_by_cue {
                removed_ids.push(t.id);
            }
        } else {
            let audio_exists =
                discovered_audio_keys.contains(&file_key) || Path::new(&t.file_path).is_file();
            let missing_file = !audio_exists;
            let superseded_by_cue =
                t.cue_index.unwrap_or(0) == 0 && cue_referenced_audio_keys.contains(&file_key);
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

        if ext != "cue" && !is_supported_audio_ext_ignore_case(&ext) {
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

    #[test]
    fn test_scan_directory_ignores_orphan_cue_and_preserves_track_number() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let tmp_dir = std::env::temp_dir().join(format!("rondo_scan_cue_{nanos}"));
        std::fs::create_dir_all(&tmp_dir).unwrap();

        let db = LibraryDatabase::new(":memory:").unwrap();

        // 1. 孤立 CUE 不应入库
        std::fs::write(
            tmp_dir.join("orphan.cue"),
            "FILE \"missing.wav\" WAVE\n  TRACK 01 AUDIO\n    TITLE \"Ghost\"\n    INDEX 01 00:00:00\n",
        )
        .unwrap();

        // 2. 合法 CUE + 大小写不同引用，必须保留原轨号 3 与 5，且不能把底包整轨重复入库
        let wav_path = tmp_dir.join("Album.WAV");
        write_minimal_wav(&wav_path);
        std::fs::write(
            tmp_dir.join("Album.cue"),
            "TITLE \"Live\"\nPERFORMER \"Band\"\nFILE \"album.wav\" WAVE\n  TRACK 03 AUDIO\n    TITLE \"Track Three\"\n    INDEX 01 00:00:00\n  TRACK 05 AUDIO\n    TITLE \"Track Five\"\n    INDEX 01 00:01:00\n",
        )
        .unwrap();

        let count = scan_directory(&tmp_dir, &db);
        assert_eq!(count, 2);

        let all = db.get_all_tracks().unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].track_number, Some(3));
        assert_eq!(all[0].cue_index, Some(3));
        assert_eq!(all[1].track_number, Some(5));
        assert_eq!(all[1].cue_index, Some(5));

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_sync_monitored_folders_cue_shortcut_and_cleanup() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let tmp_dir = std::env::temp_dir().join(format!("rondo_cue_shortcut_{nanos}"));
        let music_dir = tmp_dir.join("album");
        std::fs::create_dir_all(&music_dir).unwrap();

        let db = LibraryDatabase::new(tmp_dir.join("library.db")).unwrap();
        db.add_monitored_folder(&music_dir.to_string_lossy()).unwrap();

        let wav_path = music_dir.join("Album.wav");
        let cue_path = music_dir.join("Album.cue");
        write_minimal_wav(&wav_path);
        std::fs::write(
            &cue_path,
            "TITLE \"Live\"\nPERFORMER \"Band\"\nFILE \"Album.wav\" WAVE\n  TRACK 01 AUDIO\n    TITLE \"One\"\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    TITLE \"Two\"\n    INDEX 01 00:01:00\n",
        )
        .unwrap();

        assert_eq!(scan_directory(&music_dir, &db), 2);

        // 二次无变动启动扫描应走 CUE 短路且不误删任何分轨
        let summary = sync_monitored_folders_on_startup(&db);
        assert_eq!(summary, StartupScanSummary::default());
        assert_eq!(db.get_all_tracks().unwrap().len(), 2);

        // 删除 .cue 后启动扫描应清理全部分轨并重扫底包整轨
        std::fs::remove_file(&cue_path).unwrap();
        let summary_after_del_cue = sync_monitored_folders_on_startup(&db);
        assert_eq!(summary_after_del_cue.removed, 2);
        assert_eq!(summary_after_del_cue.added_or_updated, 1);
        let remain = db.get_all_tracks().unwrap();
        assert_eq!(remain.len(), 1);
        assert!(remain[0].cue_sheet_path.is_none());

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
