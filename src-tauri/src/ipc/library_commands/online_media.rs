use std::path::{Path, PathBuf};
use tauri::State;

use crate::ipc::commands::AppAudioState;
use crate::library::cue::read_text_smart;
use crate::library::lyrics::{
    adjust_lrc_offset_on_disk, find_local_lrc_for_audio, parse_lrc, save_lrc_file, LyricLine,
};
use crate::library::metadata::read_embedded_lyrics;
use crate::library::models::Track;
use crate::library::online_match::{
    download_cover_to_file, fetch_online_lyrics, search_online_candidates, OnlineMatchCandidate,
};
use crate::locale::format_i18n;

use super::media_binding::sanitize_filename_stem;

#[tauri::command]
pub async fn search_online_metadata(keyword: String) -> Result<Vec<OnlineMatchCandidate>, String> {
    search_online_candidates(&keyword).await
}

fn resolve_online_media_target_path(track: &Track, ext: &str) -> Result<PathBuf, String> {
    let audio_path = Path::new(&track.file_path);
    if track.cue_sheet_path.is_some() || track.cue_index.unwrap_or(0) > 0 {
        let parent = audio_path
            .parent()
            .ok_or_else(|| "无法定位曲目所在目录".to_string())?;
        let idx = track.cue_index.or(track.track_number).unwrap_or(1);
        let cleaned = sanitize_filename_stem(&track.title);
        let file_name = if cleaned.is_empty() {
            let audio_stem = audio_path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("track");
            format!("{audio_stem}_track_{idx:02}.{ext}")
        } else {
            format!("{idx:02} - {cleaned}.{ext}")
        };
        Ok(parent.join(file_name))
    } else {
        Ok(audio_path.with_extension(ext))
    }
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
            let _ = std::fs::write(path, bytes);
        }
    }
}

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
    find_local_lrc_for_audio(Path::new(&track.file_path))
}

/// 拉取在线歌词与译文，写入对应 `.lrc` 文件（CUE 分轨独立命名防覆盖，空歌词拒写，DB 绑定失败回滚磁盘）并广播 `lyric://timing-adjusted` 事件。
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
    .map_err(|e| format!("读取曲目信息失败: {e}"))??;

    let lyric_res = fetch_online_lyrics(online_song_id).await?;
    if lyric_res.lrc.trim().is_empty() {
        return Err(format_i18n("libraryNoValidLyric"));
    }

    let lrc_path = resolve_online_media_target_path(&track, "lrc")?;
    let full_content = if let Some(trans) = lyric_res.tlyric {
        format!("{}\n{}", lyric_res.lrc, trans)
    } else {
        lyric_res.lrc
    };

    let db = state.db.clone();
    let lines = tauri::async_runtime::spawn_blocking(move || {
        let backup = capture_disk_backup(&lrc_path);
        save_lrc_file(&lrc_path, &full_content).map_err(|e| e.to_string())?;
        if let Err(err) = db.set_track_lyric_binding(track_id, &lrc_path.to_string_lossy()) {
            restore_disk_backup(&lrc_path, backup);
            return Err(format!("写入歌词绑定记录失败: {err}"));
        }
        Ok::<Vec<LyricLine>, String>(parse_lrc(&full_content))
    })
    .await
    .map_err(|e| format!("保存歌词任务调度失败: {e}"))??;

    let _ = tauri::Emitter::emit(&app, "lyric://timing-adjusted", track_id);
    Ok(lines)
}

/// 下载在线封面并保存为本地 `.jpg` 文件（CUE 分轨独立命名防覆盖，DB 绑定失败回滚磁盘），返回保存路径。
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
    .map_err(|e| format!("读取曲目信息失败: {e}"))??;

    let cover_file = resolve_online_media_target_path(&track, "jpg")?;
    let cover_file_for_backup = cover_file.clone();
    let backup = tauri::async_runtime::spawn_blocking(move || capture_disk_backup(&cover_file_for_backup))
        .await
        .map_err(|e| format!("准备封面备份失败: {e}"))?;

    if let Err(err) = download_cover_to_file(&cover_url, &cover_file).await {
        let cover_file_rollback = cover_file.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            restore_disk_backup(&cover_file_rollback, backup);
        })
        .await;
        return Err(err);
    }

    let db = state.db.clone();
    let engine = state.engine.clone();
    let win_integration = state.win_integration.clone();
    let cover_file_for_db = cover_file.clone();
    let track_for_win = track.clone();
    let cover_path_str = tauri::async_runtime::spawn_blocking(move || {
        let cover_path_str = cover_file_for_db.to_string_lossy().to_string();
        if let Err(err) = db.set_track_cover_binding(track_id, &cover_path_str) {
            restore_disk_backup(&cover_file_for_db, backup);
            return Err(format!("写入封面绑定记录失败: {err}"));
        }
        let _ = db.delete_track_cover_cache(track_id);
        if engine.lock().current_track_id() == Some(track_for_win.id) {
            win_integration.on_cover_updated(&track_for_win, Some(cover_file_for_db));
        }
        Ok(cover_path_str)
    })
    .await
    .map_err(|e| format!("保存封面任务调度失败: {e}"))??;

    let _ = tauri::Emitter::emit(&app, "library://cover-updated", track_id);
    Ok(cover_path_str)
}

/// 同步读取并解析单曲歌词（优先级：手动绑定 `.lrc` -> 同级同名 `.lrc` -> 非分轨音频内嵌歌词）。
pub fn load_lyrics_for_track(
    db: &crate::library::db::LibraryDatabase,
    track: &Track,
) -> Vec<LyricLine> {
    if let Some(lrc_path) = resolve_effective_lrc_path(db, track) {
        if let Ok(bytes) = std::fs::read(&lrc_path) {
            let content = read_text_smart(&bytes);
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

/// 读取曲目歌词（优先级：手动绑定 `.lrc` -> 同级同名 `.lrc` -> 非分轨音频内嵌歌词）；未找到时返回空列表。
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
    .map_err(|e| format!("读取歌词任务调度失败: {e}"))?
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
    .map_err(|e| format!("调整歌词时序任务调度失败: {e}"))?
}
