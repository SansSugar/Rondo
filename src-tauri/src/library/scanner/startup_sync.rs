use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

use crate::library::db::LibraryDatabase;
use crate::library::fs_utils::{normalize_dir_prefix_key, normalize_path_key};
use crate::library::models::Track;

use super::{
    build_cue_sheet_tracks, build_single_tracks_parallel, is_supported_audio_ext_ignore_case,
    read_file_size_and_mtime,
};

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

/// 清理指定目录前缀集合下已缺失、被 CUE 取代的整轨以及因 CUE 编辑被移除的分轨记录。
pub(super) fn cleanup_stale_tracks_in_prefixes(
    db: &LibraryDatabase,
    existing_tracks: &[Track],
    folder_prefixes: &[String],
    visited_cue_keys: &HashSet<String>,
    discovered_audio_keys: &HashSet<String>,
    expected_cue_indices: &HashMap<String, HashSet<u32>>,
    cue_referenced_audio_keys: &HashSet<String>,
) -> usize {
    if folder_prefixes.is_empty() {
        return 0;
    }

    let mut removed_ids: Vec<i64> = Vec::new();
    for t in existing_tracks {
        let file_key = normalize_path_key(&t.file_path);
        let under_prefix = folder_prefixes.iter().any(|prefix| file_key.starts_with(prefix))
            || t.cue_sheet_path.as_deref().is_some_and(|cue| {
                let cue_key = normalize_path_key(cue);
                folder_prefixes.iter().any(|prefix| cue_key.starts_with(prefix))
            });
        if !under_prefix {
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

    if removed_ids.is_empty() {
        return 0;
    }
    match db.delete_tracks_by_ids(&removed_ids) {
        Ok(deleted) => deleted,
        Err(err) => {
            tracing::warn!("扫描清理失效曲目失败: {err}");
            0
        }
    }
}

fn cue_rows_match_disk_stat(
    rows: &[&Track],
    cue_size: u64,
    cue_mtime: u64,
    persisted_cue_stats: &HashMap<i64, (Option<u64>, Option<u64>)>,
) -> bool {
    if rows.is_empty() {
        return false;
    }
    rows.iter().all(|r| match persisted_cue_stats.get(&r.id) {
        Some(&(Some(saved_size), Some(saved_mtime))) => {
            saved_size == cue_size && saved_mtime == cue_mtime
        }
        // 旧库迁移过渡期尚未记录 cue_file_size/cue_mtime 时，严格要求 updated_at > cue_mtime 防止同秒修改漏检
        _ => r.updated_at > cue_mtime,
    })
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
    let persisted_cue_stats = db.get_all_cue_track_file_stats().unwrap_or_default();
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
    let mut cue_stats_map: HashMap<String, (u64, u64)> = HashMap::new();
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

            // 未变更的 CUE 专辑仅校验 .cue 的精确 (size, mtime) 与全部底包文件 stat 后直接短路，避免冷启动重开数百 MB 整轨文件
            let cue_stat = read_file_size_and_mtime(cue_path);
            if let Some(stat) = cue_stat {
                cue_stats_map.insert(cue_key.clone(), stat);
            }
            if let (Some((cue_size, cue_mtime)), Some(rows)) =
                (cue_stat, existing_cue_tracks.get(&cue_key))
            {
                if cue_rows_match_disk_stat(rows, cue_size, cue_mtime, &persisted_cue_stats) {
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

            let indices: HashSet<u32> = cue_tracks.iter().filter_map(|t| t.cue_index).collect();
            expected_cue_indices.insert(cue_key.clone(), indices);
            for audio_path in audio_paths {
                cue_referenced_audio_keys.insert(normalize_path_key(&audio_path.to_string_lossy()));
            }

            let is_unchanged = match (cue_stat, existing_cue_tracks.get(&cue_key)) {
                (Some((cue_size, cue_mtime)), Some(rows))
                    if rows.len() == cue_tracks.len()
                        && cue_rows_match_disk_stat(
                            rows,
                            cue_size,
                            cue_mtime,
                            &persisted_cue_stats,
                        ) =>
                {
                    cue_tracks.iter().all(|expected| {
                        let expected_key = normalize_path_key(&expected.file_path);
                        rows.iter().any(|r| {
                            r.cue_index == expected.cue_index
                                && normalize_path_key(&r.file_path) == expected_key
                                && r.file_size == expected.file_size
                                && r.mtime == expected.mtime
                                && r.cue_start_ms == expected.cue_start_ms
                                && r.cue_end_ms == expected.cue_end_ms
                                && r.title == expected.title
                        })
                    })
                }
                _ => false,
            };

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
        match db.upsert_tracks_batch_with_cue_stats(&pending_upsert_tracks, &cue_stats_map) {
            Ok(count) => summary.added_or_updated = count,
            Err(err) => tracing::warn!("启动扫描批量更新曲目失败: {err}"),
        }
    }

    let accessible_folder_prefixes: Vec<String> = accessible_folders
        .iter()
        .filter_map(|f| normalize_dir_prefix_key(&f.path))
        .collect();

    summary.removed = cleanup_stale_tracks_in_prefixes(
        db,
        &existing_tracks,
        &accessible_folder_prefixes,
        &visited_cue_keys,
        &discovered_audio_keys,
        &expected_cue_indices,
        &cue_referenced_audio_keys,
    );

    summary
}
