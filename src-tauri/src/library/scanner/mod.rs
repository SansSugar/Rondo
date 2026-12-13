mod startup_sync;

#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::UNIX_EPOCH;
use walkdir::WalkDir;

use crate::library::cue::parse_cue_file_resolved;
use crate::library::db::LibraryDatabase;
use crate::library::fs_utils::{normalize_dir_prefix_key, normalize_path_key};
use crate::library::metadata::{read_audio_metadata, AudioMetadata};
use crate::library::models::Track;

pub use startup_sync::{sync_monitored_folders_on_startup, StartupScanSummary};

pub(super) const SUPPORTED_AUDIO_EXTENSIONS: &[&str] = &["flac", "wav", "mp3", "ogg"];

pub(super) fn is_supported_audio_ext_ignore_case(ext: &str) -> bool {
    SUPPORTED_AUDIO_EXTENSIONS
        .iter()
        .any(|&supported| ext.eq_ignore_ascii_case(supported))
}

pub(super) fn read_file_size_and_mtime(path: &Path) -> Option<(u64, u64)> {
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

struct CachedAudioFileMeta {
    file_size: u64,
    mtime: u64,
    meta: Option<AudioMetadata>,
    format: String,
}

pub(super) fn build_cue_sheet_tracks(cue_path: &Path) -> Option<(Vec<PathBuf>, Vec<Track>)> {
    let (sheet_info, resolved_tracks) = parse_cue_file_resolved(cue_path)?;
    let cue_sheet_str = cue_path.to_string_lossy().to_string();

    let mut file_meta_cache: HashMap<PathBuf, CachedAudioFileMeta> = HashMap::new();
    let mut used_indices_by_file: HashMap<String, HashSet<u32>> = HashMap::new();
    let mut referenced_paths: Vec<PathBuf> = Vec::new();
    let mut seen_ref_keys: HashSet<String> = HashSet::new();
    let mut tracks: Vec<Track> = Vec::with_capacity(resolved_tracks.len());

    for (track_info, audio_path) in resolved_tracks {
        let audio_key = normalize_path_key(&audio_path.to_string_lossy());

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

        let parent_duration_ms = cached.meta.as_ref().map(|m| m.duration_ms).unwrap_or(0);
        let start_ms = track_info.start_ms;
        let end_ms = if parent_duration_ms > 0 {
            if start_ms >= parent_duration_ms {
                tracing::warn!(
                    "忽略越界 CUE 分轨 ({}, track={}): start_ms={} >= parent_duration_ms={}",
                    cue_path.display(),
                    track_info.track_number,
                    start_ms,
                    parent_duration_ms
                );
                continue;
            }
            let clamped = track_info
                .end_ms
                .map(|e| e.min(parent_duration_ms))
                .or(Some(parent_duration_ms));
            if clamped.is_some_and(|e| e <= start_ms) {
                tracing::warn!(
                    "忽略起止倒置的无效 CUE 分轨 ({}, track={}): start_ms={}, end_ms={:?}",
                    cue_path.display(),
                    track_info.track_number,
                    start_ms,
                    clamped
                );
                continue;
            }
            clamped
        } else {
            track_info.end_ms
        };

        let duration_ms = end_ms
            .unwrap_or(parent_duration_ms)
            .saturating_sub(start_ms);

        if seen_ref_keys.insert(audio_key.clone()) {
            referenced_paths.push(audio_path.clone());
        }

        let used_indices = used_indices_by_file.entry(audio_key).or_default();
        let mut track_num = track_info.track_number.max(1);
        while !used_indices.insert(track_num) {
            track_num = track_num.saturating_add(1);
        }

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
    let mut cue_stats = HashMap::new();
    if let Some(stat) = read_file_size_and_mtime(cue_path) {
        cue_stats.insert(normalize_path_key(&cue_path.to_string_lossy()), stat);
    }
    let inserted = db
        .upsert_tracks_batch_with_cue_stats(&tracks, &cue_stats)
        .ok()?;
    Some((audio_paths, inserted))
}

pub(super) fn build_single_tracks_parallel(audio_paths: &[PathBuf]) -> Vec<Track> {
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

pub(super) fn build_single_audio_track(audio_path: &Path) -> Option<Track> {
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

/// 递归扫描指定目录（跟随符号链接），并发解析元数据并单事务批量入库，同时清理该目录下已缺失文件及已被有效 `.cue` 取代的整轨记录。
pub fn scan_directory(dir_path: &Path, db: &LibraryDatabase) -> usize {
    let mut cue_files: Vec<PathBuf> = Vec::new();
    let mut audio_files: Vec<PathBuf> = Vec::new();
    let mut discovered_audio_keys: HashSet<String> = HashSet::new();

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
                discovered_audio_keys.insert(normalize_path_key(&path.to_string_lossy()));
                audio_files.push(path.to_path_buf());
            }
        }
    }

    let existing_tracks = db.get_all_tracks().unwrap_or_default();
    let mut cue_referenced_audio_keys: HashSet<String> = HashSet::new();
    let mut expected_cue_indices: HashMap<String, HashSet<u32>> = HashMap::new();
    let mut visited_cue_keys: HashSet<String> = HashSet::new();
    let mut cue_stats_map: HashMap<String, (u64, u64)> = HashMap::new();
    let mut tracks_to_upsert: Vec<Track> = Vec::new();

    // 先处理有效 CUE 分轨并记录归一化底包音频键，避免大小写/斜杠差异导致整轨与分轨同时入库
    for cue_path in &cue_files {
        let cue_key = normalize_path_key(&cue_path.to_string_lossy());
        if !visited_cue_keys.insert(cue_key.clone()) {
            continue;
        }
        if let Some(stat) = read_file_size_and_mtime(cue_path) {
            cue_stats_map.insert(cue_key.clone(), stat);
        }
        if let Some((audio_paths, mut cue_tracks)) = build_cue_sheet_tracks(cue_path) {
            let indices: HashSet<u32> = cue_tracks.iter().filter_map(|t| t.cue_index).collect();
            expected_cue_indices.insert(cue_key, indices);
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

    let upserted = db
        .upsert_tracks_batch_with_cue_stats(&tracks_to_upsert, &cue_stats_map)
        .unwrap_or(0);

    // 复用与启动同步一致的目录清理规则：移除该目录下已删文件、被 CUE 取代的整轨与已裁剪分轨
    if let Some(dir_prefix) = normalize_dir_prefix_key(&dir_path.to_string_lossy()) {
        let _ = startup_sync::cleanup_stale_tracks_in_prefixes(
            db,
            &existing_tracks,
            &[dir_prefix],
            &visited_cue_keys,
            &discovered_audio_keys,
            &expected_cue_indices,
            &cue_referenced_audio_keys,
        );
    }

    upserted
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

        let dedup_key = normalize_path_key(&resolved.to_string_lossy());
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

        // 若该音频已被有效 CUE 分轨纳管，优先返回其 CUE 分轨组而非额外插入重复整轨
        if let Ok(cue_tracks) = db.get_cue_tracks_by_audio_path(&path_str) {
            if !cue_tracks.is_empty() {
                for t in cue_tracks {
                    if seen_ids.insert(t.id) {
                        result.push(t);
                    }
                }
                continue;
            }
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
