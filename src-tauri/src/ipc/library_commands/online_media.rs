use std::path::{Path, PathBuf};
use tauri::State;

use crate::ipc::AppAudioState;
use crate::library::fs_utils::{resolve_track_media_target_path, write_bytes_atomic};
use crate::library::lyrics::{
    adjust_lrc_offset_on_disk, find_local_lrc_for_audio, merge_bilingual_lrc, parse_lrc,
    read_lrc_file_bounded, save_lrc_file, LyricLine,
};
use crate::library::metadata::read_embedded_lyrics;
use crate::library::models::Track;
use crate::library::online_match::{
    download_cover_bytes, fetch_online_lyrics, search_online_candidates, OnlineMatchCandidate,
};
use crate::locale::{format_i18n, format_i18n_param};

#[tauri::command]
pub async fn search_online_metadata(keyword: String) -> Result<Vec<OnlineMatchCandidate>, String> {
    search_online_candidates(&keyword).await
}

enum DiskBackup {
    NotExisted,
    OriginalBytes(Vec<u8>),
}

fn capture_disk_backup(path: &Path) -> DiskBackup {
    if path.exists() {
        match std::fs::read(path) {
            Ok(bytes) => DiskBackup::OriginalBytes(bytes),
            Err(_) => DiskBackup::NotExisted,
        }
    } else {
        DiskBackup::NotExisted
    }
}

fn restore_disk_backup(path: &Path, backup: DiskBackup) {
    match backup {
        DiskBackup::NotExisted => {
            let _ = std::fs::remove_file(path);
        }
        DiskBackup::OriginalBytes(bytes) => {
            let _ = write_bytes_atomic(path, "rollback", &bytes, true);
        }
    }
}

/// 解析曲目当前生效的本地 `.lrc` 路径：
/// 1. 优先手动绑定；
/// 2. 独立音频回退同级同名 `.lrc`；
/// 3. CUE 虚拟分轨严禁回退整轨同名 `.lrc`（防全专辑串词与误改整轨时间轴），仅检查分轨专属 `{idx:02} - {title}.lrc`。
fn resolve_effective_lrc_path(
    db: &crate::library::db::LibraryDatabase,
    track: &Track,
) -> Option<PathBuf> {
    if let Ok(Some((Some(bound_lyric), _))) = db.get_track_media_binding(track.id) {
        let p = PathBuf::from(bound_lyric);
        if p.is_file() {
            return Some(p);
        }
    }

    if track.cue_sheet_path.is_none() && track.cue_index.unwrap_or(0) == 0 {
        return find_local_lrc_for_audio(Path::new(&track.file_path));
    }

    if let Ok(cue_lrc) = resolve_track_media_target_path(track, "lrc") {
        if cue_lrc.is_file() {
            return Some(cue_lrc);
        }
    }
    None
}

/// 拉取在线歌词与译文，独立吸收 `[offset:]` 后写入对应 `.lrc` 文件（CUE 分轨独立命名防覆盖，空歌词拒写，DB 绑定失败回滚磁盘）并广播 `lyric://timing-adjusted` 事件。
#[tauri::command]
pub async fn fetch_and_apply_online_lyric(
    track_id: i64,
    online_song_id: i64,
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
) -> Result<Vec<LyricLine>, String> {
    let db = state.db.clone();
    let track = tauri::async_runtime::spawn_blocking(move || {
        db.get_track_by_id(track_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format_i18n("libraryTrackNotFound"))
    })
    .await
    .map_err(|e| format_i18n_param("libraryReadTrackFailed", "detail", &e.to_string()))??;

    let lyric_res = fetch_online_lyrics(online_song_id).await?;
    if lyric_res.lrc.trim().is_empty() {
        return Err(format_i18n("libraryNoValidLyric"));
    }

    let lrc_path = resolve_track_media_target_path(&track, "lrc")?;
    let full_content = merge_bilingual_lrc(&lyric_res.lrc, lyric_res.tlyric.as_deref());

    let db = state.db.clone();
    let lines = tauri::async_runtime::spawn_blocking(move || {
        let backup = capture_disk_backup(&lrc_path);
        save_lrc_file(&lrc_path, &full_content).map_err(|e| e.to_string())?;
        if let Err(err) = db.set_track_lyric_binding(track_id, &lrc_path.to_string_lossy()) {
            restore_disk_backup(&lrc_path, backup);
            return Err(format_i18n_param(
                "librarySaveLyricBindingFailed",
                "detail",
                &err.to_string(),
            ));
        }
        Ok::<Vec<LyricLine>, String>(parse_lrc(&full_content))
    })
    .await
    .map_err(|e| format_i18n_param("librarySaveLyricTaskFailed", "detail", &e.to_string()))??;

    let _ = tauri::Emitter::emit(&app, "lyric://timing-adjusted", track_id);
    Ok(lines)
}

/// 下载在线封面并按真实图片魔数后缀原子落盘（下载失败绝不触碰原文件，仅 DB 绑定失败时回滚备份），返回最终保存路径。
#[tauri::command]
pub async fn fetch_and_apply_online_cover(
    track_id: i64,
    cover_url: String,
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
) -> Result<String, String> {
    let db = state.db.clone();
    let track = tauri::async_runtime::spawn_blocking(move || {
        db.get_track_by_id(track_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format_i18n("libraryTrackNotFound"))
    })
    .await
    .map_err(|e| format_i18n_param("libraryReadTrackFailed", "detail", &e.to_string()))??;

    // 先完成远程下载与图片魔数校验；下载失败时直接返回，不触碰磁盘也不误刷原封面 mtime
    let (cover_bytes, real_ext) = download_cover_bytes(&cover_url).await?;
    let cover_file = resolve_track_media_target_path(&track, real_ext)?;

    let db = state.db.clone();
    let engine = state.engine.clone();
    let win_integration = state.win_integration.clone();
    let track_for_win = track.clone();
    let cover_path_str = tauri::async_runtime::spawn_blocking(move || {
        let backup = capture_disk_backup(&cover_file);
        write_bytes_atomic(&cover_file, "online_cover", &cover_bytes, true)
            .map_err(|e| format_i18n_param("libraryWriteCoverFailed", "detail", &e.to_string()))?;

        let cover_path_str = cover_file.to_string_lossy().to_string();
        if let Err(err) = db.set_track_cover_binding(track_id, &cover_path_str) {
            restore_disk_backup(&cover_file, backup);
            return Err(format_i18n_param(
                "librarySaveCoverBindingFailed",
                "detail",
                &err.to_string(),
            ));
        }
        let _ = db.delete_track_cover_cache(track_id);
        if engine.lock().current_track_id() == Some(track_for_win.id) {
            win_integration.on_cover_updated(&track_for_win, Some(cover_file));
        }
        Ok(cover_path_str)
    })
    .await
    .map_err(|e| format_i18n_param("librarySaveCoverTaskFailed", "detail", &e.to_string()))??;

    let _ = tauri::Emitter::emit(&app, "library://cover-updated", track_id);
    Ok(cover_path_str)
}

/// 同步读取并解析单曲歌词（优先级：手动绑定 `.lrc` -> 非分轨同级同名 / CUE 分轨专属 `.lrc` -> 非分轨音频内嵌歌词）。
pub fn load_lyrics_for_track(
    db: &crate::library::db::LibraryDatabase,
    track: &Track,
) -> Vec<LyricLine> {
    if let Some(lrc_path) = resolve_effective_lrc_path(db, track) {
        if let Some(content) = read_lrc_file_bounded(&lrc_path) {
            return parse_lrc(&content);
        }
    }

    if track.cue_sheet_path.is_none() && track.cue_index.unwrap_or(0) == 0 {
        if let Some(embedded) = read_embedded_lyrics(Path::new(&track.file_path)) {
            let parsed = parse_lrc(&embedded);
            if !parsed.is_empty() {
                return parsed;
            }
        }
    }

    Vec::new()
}

/// 读取曲目歌词（优先级：手动绑定 `.lrc` -> 非分轨同级同名 / CUE 分轨专属 `.lrc` -> 非分轨音频内嵌歌词）；未找到时返回空列表。
#[tauri::command]
pub async fn get_track_lyrics(
    track_id: i64,
    state: State<'_, AppAudioState>,
) -> Result<Vec<LyricLine>, String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let track_opt = db.get_track_by_id(track_id).map_err(|e| e.to_string())?;
        let track = match track_opt {
            Some(t) => t,
            None => return Ok(Vec::new()),
        };

        Ok(load_lyrics_for_track(&db, &track))
    })
    .await
    .map_err(|e| format_i18n_param("libraryLoadLyricsTaskFailed", "detail", &e.to_string()))?
}

/// 调整本地 `.lrc` 歌词时序（`delta_ms > 0` 延后，`< 0` 提前）并覆写原文件，成功后广播 `lyric://timing-adjusted` 事件。
#[tauri::command]
pub async fn adjust_track_lyric_offset(
    track_id: i64,
    delta_ms: i32,
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
) -> Result<(), String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let track_opt = db.get_track_by_id(track_id).map_err(|e| e.to_string())?;
        let track = track_opt.ok_or_else(|| format_i18n("libraryTrackNotFound"))?;

        if let Some(lrc_path) = resolve_effective_lrc_path(&db, &track) {
            adjust_lrc_offset_on_disk(&lrc_path, delta_ms).map_err(|e| e.to_string())?;
            let _ = tauri::Emitter::emit(&app, "lyric://timing-adjusted", track_id);
            return Ok(());
        }

        Err(format_i18n("libraryNoLocalLyricFile"))
    })
    .await
    .map_err(|e| format_i18n_param("libraryAdjustLyricTaskFailed", "detail", &e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::db::LibraryDatabase;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn test_cue_track_does_not_fallback_to_whole_disc_lrc() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("rondo_cue_lrc_iso_{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();

        let audio = dir.join("CDImage.flac");
        let cue = dir.join("CDImage.cue");
        let whole_lrc = dir.join("CDImage.lrc");
        std::fs::write(&audio, b"fake").unwrap();
        std::fs::write(&cue, b"cue").unwrap();
        std::fs::write(&whole_lrc, "[00:01.00]整轨误串词\n").unwrap();

        let db = LibraryDatabase::new(":memory:").unwrap();
        let cue_track = Track {
            id: 0,
            file_path: audio.to_string_lossy().to_string(),
            title: "分轨二".to_string(),
            artist: "歌手".to_string(),
            album: "专辑".to_string(),
            genre: None,
            year: None,
            track_number: Some(2),
            duration_ms: 180_000,
            bitrate: None,
            sample_rate: None,
            channels: None,
            bit_depth: None,
            format: "FLAC".to_string(),
            file_size: 4,
            mtime: 1,
            cue_sheet_path: Some(cue.to_string_lossy().to_string()),
            cue_index: Some(2),
            cue_start_ms: Some(10_000),
            cue_end_ms: Some(190_000),
            is_favorite: false,
            favorite_added_at: None,
            created_at: 0,
            updated_at: 0,
        };
        let tid = db.upsert_track(&cue_track).unwrap();
        let saved = db.get_track_by_id(tid).unwrap().unwrap();

        // 不应读取整轨 CDImage.lrc
        assert!(resolve_effective_lrc_path(&db, &saved).is_none());
        assert!(load_lyrics_for_track(&db, &saved).is_empty());

        // 存在分轨专属 02 - 分轨二.lrc 时可准确命中
        let track_lrc = dir.join("02 - 分轨二.lrc");
        std::fs::write(&track_lrc, "[00:02.00]分轨专属歌词\n").unwrap();
        assert_eq!(resolve_effective_lrc_path(&db, &saved), Some(track_lrc));
        let lines = load_lyrics_for_track(&db, &saved);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].text, "分轨专属歌词");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
