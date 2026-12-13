use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::library::db::LibraryDatabase;
use crate::library::fs_utils::read_file_bounded;
use crate::library::metadata::read_embedded_cover;

use super::{
    build_cover_protocol_url, compute_cover_hash, detect_cover_image_mime,
    ensure_cover_files_cached, find_cached_cover_file, insert_hot_cover_cache, is_valid_cover_hash,
    CoverSizeTier,
};

const SIDECAR_COVER_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "webp", "bmp"];
const MAX_LOCAL_COVER_FILE_BYTES: usize = 32 * 1024 * 1024;
const STALE_TMP_MAX_AGE: Duration = Duration::from_secs(3600);

fn read_file_size_and_mtime(path: &Path) -> Option<(u64, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let size = meta.len();
    let mtime = meta
        .modified()
        .unwrap_or(UNIX_EPOCH)
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    Some((size, mtime))
}

fn read_local_cover_bounded(path: &Path) -> Option<Vec<u8>> {
    match read_file_bounded(path, MAX_LOCAL_COVER_FILE_BYTES) {
        Ok(Some(bytes)) if !bytes.is_empty() => Some(bytes),
        Ok(None) => {
            tracing::warn!(
                "跳过体积超过 32 MiB 上限的本地封面文件: {}",
                path.display()
            );
            None
        }
        _ => None,
    }
}

fn parse_sidecar_sig(sig: &str, file_size: u64, mtime: u64) -> Option<(&str, u64, u64)> {
    let prefix = format!("sidecar|{file_size}|{mtime}|");
    let rest = sig.strip_prefix(&prefix)?;
    let mut parts = rest.rsplitn(3, '|');
    let s_mtime = parts.next()?.parse::<u64>().ok()?;
    let s_size = parts.next()?.parse::<u64>().ok()?;
    let sidecar_path = parts.next()?;
    if sidecar_path.is_empty() {
        return None;
    }
    Some((sidecar_path, s_size, s_mtime))
}

/// 按“手动绑定 -> 音频内嵌 -> 非 CUE 同级同名”优先级解析曲目封面并生成内容寻址哈希。
pub fn resolve_cover_hash(
    db: &LibraryDatabase,
    cache_dir: &Path,
    track_id: i64,
    tier: CoverSizeTier,
) -> Result<Option<String>, String> {
    let track_opt = db.get_track_by_id(track_id).map_err(|e| e.to_string())?;
    let Some(track) = track_opt else {
        return Ok(None);
    };

    let cached_mapping = db.get_track_cover_cache(track_id).ok().flatten();

    if let Ok(Some((_, Some(bound_cover)))) = db.get_track_media_binding(track_id) {
        let bound_path = Path::new(&bound_cover);
        if let Some((b_size, b_mtime)) = read_file_size_and_mtime(bound_path) {
            let sig = format!("bound|{bound_cover}|{b_size}|{b_mtime}");
            if let Some((ref cached_sig, Some(ref cached_hash))) = cached_mapping {
                if cached_sig == &sig
                    && find_cached_cover_file(cache_dir, cached_hash, tier).is_some()
                {
                    return Ok(Some(cached_hash.clone()));
                }
            }

            if let Some(bytes) = read_local_cover_bounded(bound_path) {
                let hash = compute_cover_hash(&bytes);
                let mime = detect_cover_image_mime(&bytes, Some(bound_path));
                match ensure_cover_files_cached(cache_dir, &hash, &bytes, mime) {
                    Ok(()) => {
                        let _ = db.set_track_cover_cache(track_id, &sig, Some(&hash));
                        return Ok(Some(hash));
                    }
                    Err(err) => {
                        tracing::warn!("绑定封面解码缓存失败 ({}): {err}", bound_path.display());
                    }
                }
            }
        }
    }

    let audio_path = Path::new(&track.file_path);

    if let Some((ref cached_sig, ref cached_hash_opt)) = cached_mapping {
        let embedded_sig = format!("embedded|{}|{}", track.file_size, track.mtime);
        if cached_sig == &embedded_sig {
            if let Some(ref hash) = cached_hash_opt {
                if find_cached_cover_file(cache_dir, hash, tier).is_some() {
                    return Ok(Some(hash.clone()));
                }
            }
        } else if let Some((sidecar_path, s_size, s_mtime)) =
            parse_sidecar_sig(cached_sig, track.file_size, track.mtime)
        {
            if read_file_size_and_mtime(Path::new(sidecar_path)) == Some((s_size, s_mtime)) {
                if let Some(ref hash) = cached_hash_opt {
                    if find_cached_cover_file(cache_dir, hash, tier).is_some() {
                        return Ok(Some(hash.clone()));
                    }
                }
            }
        } else if cached_sig == &format!("none|{}|{}", track.file_size, track.mtime)
            && cached_hash_opt.is_none()
        {
            if track.cue_sheet_path.is_some() {
                return Ok(None);
            }
            let any_sidecar_exists = SIDECAR_COVER_EXTENSIONS
                .iter()
                .any(|ext| audio_path.with_extension(ext).is_file());
            if !any_sidecar_exists {
                return Ok(None);
            }
        }
    }

    if let Some(cover) = read_embedded_cover(audio_path) {
        if !cover.data.is_empty() && cover.data.len() <= MAX_LOCAL_COVER_FILE_BYTES {
            let hash = compute_cover_hash(&cover.data);
            match ensure_cover_files_cached(cache_dir, &hash, &cover.data, &cover.mime_type) {
                Ok(()) => {
                    let sig = format!("embedded|{}|{}", track.file_size, track.mtime);
                    let _ = db.set_track_cover_cache(track_id, &sig, Some(&hash));
                    return Ok(Some(hash));
                }
                Err(err) => {
                    tracing::warn!("内嵌封面解码缓存失败 ({}): {err}", audio_path.display());
                }
            }
        } else if cover.data.len() > MAX_LOCAL_COVER_FILE_BYTES {
            tracing::warn!(
                "跳过体积超过 32 MiB 上限的内嵌封面 ({}, {} bytes)",
                audio_path.display(),
                cover.data.len()
            );
        }
    }

    if track.cue_sheet_path.is_none() {
        for ext in SIDECAR_COVER_EXTENSIONS {
            let sidecar = audio_path.with_extension(ext);
            if let Some((s_size, s_mtime)) = read_file_size_and_mtime(&sidecar) {
                if let Some(bytes) = read_local_cover_bounded(&sidecar) {
                    let hash = compute_cover_hash(&bytes);
                    let mime = detect_cover_image_mime(&bytes, Some(&sidecar));
                    match ensure_cover_files_cached(cache_dir, &hash, &bytes, mime) {
                        Ok(()) => {
                            let sig = format!(
                                "sidecar|{}|{}|{}|{}|{}",
                                track.file_size,
                                track.mtime,
                                sidecar.to_string_lossy(),
                                s_size,
                                s_mtime
                            );
                            let _ = db.set_track_cover_cache(track_id, &sig, Some(&hash));
                            return Ok(Some(hash));
                        }
                        Err(err) => {
                            tracing::warn!(
                                "侧车封面解码缓存失败 ({}): {err}",
                                sidecar.display()
                            );
                        }
                    }
                }
            }
        }
    }

    let sig = format!("none|{}|{}", track.file_size, track.mtime);
    let _ = db.set_track_cover_cache(track_id, &sig, None);
    Ok(None)
}

/// 按“手动绑定 -> 音频内嵌 -> 非 CUE 同级同名”优先级解析曲目封面并生成内容寻址协议 URL。
pub fn resolve_cover_url(
    db: &LibraryDatabase,
    cache_dir: &Path,
    track_id: i64,
    tier: CoverSizeTier,
) -> Result<Option<String>, String> {
    Ok(resolve_cover_hash(db, cache_dir, track_id, tier)?
        .map(|hash| build_cover_protocol_url(&hash, tier)))
}

/// 读取（或在缺失时按内容寻址缓存）曲目对应的 256×256 缩略图字节，供 SMTC 等轻量消费者直接复用。
pub fn load_thumb_cover_bytes_for_track(
    db: &LibraryDatabase,
    cache_dir: &Path,
    track_id: i64,
) -> Option<Vec<u8>> {
    let hash = resolve_cover_hash(db, cache_dir, track_id, CoverSizeTier::Thumb)
        .ok()
        .flatten()?;
    let (_, path) = find_cached_cover_file(cache_dir, &hash, CoverSizeTier::Thumb)?;
    let bytes = std::fs::read(path).ok()?;
    if bytes.is_empty() {
        None
    } else {
        Some(bytes)
    }
}

/// 供 `rondo-cover://` 自定义协议读取封面字节；若磁盘缓存被意外清除则按哈希反查曲库自愈重建。
pub fn load_cached_cover_response(
    cache_dir: &Path,
    db: Option<&LibraryDatabase>,
    hash: &str,
    tier: CoverSizeTier,
) -> Option<(&'static str, Vec<u8>)> {
    if !is_valid_cover_hash(hash) {
        return None;
    }

    if let Some((mime, path)) = find_cached_cover_file(cache_dir, hash, tier) {
        if let Ok(bytes) = std::fs::read(path) {
            if !bytes.is_empty() {
                insert_hot_cover_cache(hash, tier, mime, bytes.clone());
                return Some((mime, bytes));
            }
        }
    }

    let db = db?;
    let track_id = db.find_any_track_id_by_cover_hash(hash).ok().flatten()?;
    let _ = resolve_cover_url(db, cache_dir, track_id, tier).ok()?;

    let (mime, path) = find_cached_cover_file(cache_dir, hash, tier)?;
    let bytes = std::fs::read(path).ok()?;
    if bytes.is_empty() {
        return None;
    }
    insert_hot_cover_cache(hash, tier, mime, bytes.clone());
    Some((mime, bytes))
}

fn extract_cover_cache_hash(file_name: &str) -> Option<&str> {
    let stem = file_name.rsplit_once('.')?.0;
    let hash = stem
        .strip_suffix("_thumb")
        .or_else(|| stem.strip_suffix("_stage"))?;
    if is_valid_cover_hash(hash) {
        Some(hash)
    } else {
        None
    }
}

/// 回收封面缓存目录中已无曲目引用的孤儿缩略图文件，并顺带清理残留超过 1 小时的 `.tmp_*` 临时文件。
pub fn gc_orphan_cover_cache(db: &LibraryDatabase, cache_dir: &Path) -> usize {
    if !cache_dir.is_dir() {
        return 0;
    }
    let referenced = match db.get_all_referenced_cover_hashes() {
        Ok(set) => set,
        Err(err) => {
            tracing::warn!("查询有效封面哈希集合失败，跳过封面缓存 GC: {err}");
            return 0;
        }
    };

    let Ok(entries) = std::fs::read_dir(cache_dir) else {
        return 0;
    };

    let now = SystemTime::now();
    let mut removed = 0usize;

    for entry in entries.filter_map(|e| e.ok()) {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };

        if name.starts_with(".tmp_") {
            let is_stale = meta
                .modified()
                .ok()
                .and_then(|m| now.duration_since(m).ok())
                .is_some_and(|age| age >= STALE_TMP_MAX_AGE);
            if is_stale && std::fs::remove_file(&path).is_ok() {
                removed += 1;
            }
            continue;
        }

        if let Some(hash) = extract_cover_cache_hash(&name) {
            if !referenced.contains(hash) && std::fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        }
    }

    if removed > 0 {
        tracing::info!("封面磁盘缓存 GC 完成：回收 {} 个孤儿/过期文件", removed);
    }
    removed
}
