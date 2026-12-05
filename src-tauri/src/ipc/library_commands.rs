use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use base64::prelude::*;
use serde::Serialize;
use tauri::{Emitter, Manager, State};

use crate::audio::AudioEngine;
use crate::ipc::commands::{AppAudioState, PlayerSnapshot};
use crate::library::cue::read_text_smart;
use crate::library::lyrics::{
    adjust_lrc_offset_on_disk, find_local_lrc_for_audio, parse_lrc, save_lrc_file, LyricLine,
};
use crate::library::metadata::{read_embedded_cover, read_embedded_lyrics};
use crate::library::models::{MonitoredFolder, Playlist, RecentTrack, Track};
use crate::library::online_match::{
    download_cover_to_file, fetch_online_lyrics, search_online_candidates, OnlineMatchCandidate,
};
use crate::library::playlist::{delete_m3u8_resolved, export_m3u8, rename_m3u8_resolved};
use crate::library::scanner::scan_directory;
use crate::locale::{format_i18n, LocaleTextsState};

static TEMP_FILE_SEQ: AtomicU64 = AtomicU64::new(1);

#[tauri::command]
pub fn get_library_tracks(state: State<'_, AppAudioState>) -> Result<Vec<Track>, String> {
    state.db.get_all_tracks().map_err(|e| e.to_string())
}

/// 校验目录有效性，注册监控目录并异步扫描入库，更新扫描时间戳，返回成功入库曲目数。
#[tauri::command]
pub async fn scan_library_folder(
    folder_path: String,
    state: State<'_, AppAudioState>,
) -> Result<usize, String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&folder_path);
        if !p.is_dir() {
            return Err(format_i18n("libraryInvalidDir"));
        }

        let folder_id = db
            .add_monitored_folder(&folder_path)
            .map_err(|e| format!("记录监控目录失败: {e}"))?;
        let count = scan_directory(p, &db);
        if let Err(e) = db.update_monitored_folder_scanned_at(folder_id) {
            tracing::warn!("更新监控目录扫描时间失败 (folder_id={}): {}", folder_id, e);
        }
        Ok(count)
    })
    .await
    .map_err(|e| format!("扫描目录任务调度失败: {e}"))?
}

/// 通过 Win32 原生 `IFileOpenDialog`（`FOS_PICKFOLDERS`）在独立 STA 线程呼出文件夹选择框。
#[tauri::command]
pub async fn pick_folder(
    app: tauri::AppHandle,
    locale_state: State<'_, LocaleTextsState>,
) -> Result<Option<String>, String> {
    let dialog_title = locale_state.snapshot().dialog.pick_folder_title;
    let owner_hwnd = app
        .get_webview_window("main")
        .and_then(|w| w.hwnd().ok())
        .map(|h| h.0 as isize);

    let selected = tauri::async_runtime::spawn_blocking(move || {
        run_file_open_dialog_on_sta_thread(
            owner_hwnd,
            dialog_title,
            None,
            Vec::new(),
            true,
        )
    })
    .await
    .map_err(|e| format!("文件夹选择任务异常: {e}"))??;

    Ok(selected.map(|p| p.to_string_lossy().to_string()))
}

#[tauri::command]
pub fn toggle_track_favorite(track_id: i64, state: State<'_, AppAudioState>) -> Result<bool, String> {
    state.db.toggle_favorite(track_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn batch_set_tracks_favorite(
    track_ids: Vec<i64>,
    is_favorite: bool,
    state: State<'_, AppAudioState>,
) -> Result<usize, String> {
    state
        .db
        .batch_set_favorites(&track_ids, is_favorite)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_library_playlists(state: State<'_, AppAudioState>) -> Result<Vec<Playlist>, String> {
    state.db.get_playlists().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_library_playlist(name: String, state: State<'_, AppAudioState>) -> Result<i64, String> {
    state.db.create_playlist(&name, None).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_playlist_tracks(
    playlist_id: i64,
    state: State<'_, AppAudioState>,
) -> Result<Vec<Track>, String> {
    state.db.get_playlist_tracks(playlist_id).map_err(|e| e.to_string())
}

/// 删除歌单记录，并联动删除当前模式 `playlists/` 目录下对应的 `.m3u8` 文件。
#[tauri::command]
pub async fn delete_library_playlist(
    playlist_id: i64,
    state: State<'_, AppAudioState>,
) -> Result<(), String> {
    let db = state.db.clone();
    let out_dir = state.app_paths.playlists_dir();
    tauri::async_runtime::spawn_blocking(move || {
        let (name, path) = db.delete_playlist(playlist_id).map_err(|e| e.to_string())?;
        if let Err(e) = delete_m3u8_resolved(path.as_deref(), &name, &out_dir) {
            tracing::warn!("删除歌单关联 .m3u8 失败 (playlist_id={}): {}", playlist_id, e);
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("删除歌单任务调度失败: {e}"))?
}

/// 重命名歌单记录，并联动重命名当前模式 `playlists/` 目录下对应的 `.m3u8` 文件与路径记录。
#[tauri::command]
pub async fn rename_library_playlist(
    playlist_id: i64,
    new_name: String,
    state: State<'_, AppAudioState>,
) -> Result<(), String> {
    let db = state.db.clone();
    let out_dir = state.app_paths.playlists_dir();
    tauri::async_runtime::spawn_blocking(move || {
        let pls = db.get_playlists().map_err(|e| e.to_string())?;
        let old_pl = pls
            .into_iter()
            .find(|p| p.id == playlist_id)
            .ok_or_else(|| format_i18n("libraryPlaylistNotFound"))?;

        db.rename_playlist(playlist_id, &new_name)
            .map_err(|e| e.to_string())?;
        match rename_m3u8_resolved(old_pl.path.as_deref(), &old_pl.name, &new_name, &out_dir) {
            Ok(Some(new_path)) => {
                let new_path_str = new_path.to_string_lossy().to_string();
                if let Err(e) = db.update_playlist_path(playlist_id, Some(&new_path_str)) {
                    tracing::warn!(
                        "更新歌单路径失败 (playlist_id={}, path={}): {}",
                        playlist_id,
                        new_path_str,
                        e
                    );
                }
            }
            Ok(None) => {}
            Err(e) => {
                tracing::warn!("重命名歌单关联 .m3u8 失败 (playlist_id={}): {}", playlist_id, e);
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("重命名歌单任务调度失败: {e}"))?
}

#[tauri::command]
pub fn add_track_to_playlist(
    playlist_id: i64,
    track_id: i64,
    state: State<'_, AppAudioState>,
) -> Result<(), String> {
    state
        .db
        .add_track_to_playlist(playlist_id, track_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn add_tracks_to_playlist(
    playlist_id: i64,
    track_ids: Vec<i64>,
    state: State<'_, AppAudioState>,
) -> Result<usize, String> {
    state
        .db
        .add_tracks_to_playlist(playlist_id, &track_ids)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn remove_track_from_playlist(
    playlist_id: i64,
    track_id: i64,
    state: State<'_, AppAudioState>,
) -> Result<(), String> {
    state
        .db
        .remove_track_from_playlist(playlist_id, track_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn remove_tracks_from_playlist(
    playlist_id: i64,
    track_ids: Vec<i64>,
    state: State<'_, AppAudioState>,
) -> Result<usize, String> {
    state
        .db
        .remove_tracks_from_playlist(playlist_id, &track_ids)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn clear_playlist_tracks(
    playlist_id: i64,
    state: State<'_, AppAudioState>,
) -> Result<(), String> {
    state
        .db
        .clear_playlist_tracks(playlist_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn reorder_playlist_tracks(
    playlist_id: i64,
    track_ids: Vec<i64>,
    state: State<'_, AppAudioState>,
) -> Result<(), String> {
    state
        .db
        .reorder_playlist_tracks(playlist_id, &track_ids)
        .map_err(|e| e.to_string())
}

/// 将指定歌单导出至当前模式 `playlists/<name>.m3u8` 并持久化关联路径，返回导出文件路径。
#[tauri::command]
pub async fn export_playlist_to_m3u8(
    playlist_id: i64,
    state: State<'_, AppAudioState>,
) -> Result<String, String> {
    let db = state.db.clone();
    let out_dir = state.app_paths.playlists_dir();
    tauri::async_runtime::spawn_blocking(move || {
        let pls = db.get_playlists().map_err(|e| e.to_string())?;
        let pl = pls
            .into_iter()
            .find(|p| p.id == playlist_id)
            .ok_or_else(|| format_i18n("libraryPlaylistNotFound"))?;

        let pl_tracks = db.get_playlist_tracks(playlist_id).map_err(|e| e.to_string())?;
        let path = export_m3u8(&pl.name, &pl_tracks, &out_dir).map_err(|e| e.to_string())?;
        let path_str = path.to_string_lossy().to_string();
        db.update_playlist_path(playlist_id, Some(&path_str))
            .map_err(|e| format!("更新歌单导出路径失败: {e}"))?;
        Ok(path_str)
    })
    .await
    .map_err(|e| format!("导出歌单任务调度失败: {e}"))?
}

/// 在 Windows 资源管理器中定位并选中指定曲库文件（通过 `SHOpenFolderAndSelectItems` 原生 API，兼容空格与逗号）。
#[tauri::command]
pub async fn reveal_track_in_explorer(
    file_path: String,
    state: State<'_, AppAudioState>,
) -> Result<(), String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let in_library = db
            .has_track_path(&file_path)
            .map_err(|e| format!("校验曲库路径失败: {e}"))?;
        if !in_library {
            return Err(format_i18n("libraryRevealNotInLibrary"));
        }

        let clean_path = normalize_win_path_str(&file_path);
        if !Path::new(&clean_path).exists() {
            return Err(format_i18n("libraryFileMissing"));
        }

        reveal_file_in_explorer_on_sta_thread(clean_path)
    })
    .await
    .map_err(|e| format!("定位文件任务调度失败: {e}"))?
}

/// 提取曲目封面并编码为 `data:<mime>;base64,...` Data URI；
/// 优先级：手动绑定封面 -> 音频内嵌封面 -> 同级同名封面文件。
#[tauri::command]
pub async fn extract_track_cover(
    track_id: i64,
    state: State<'_, AppAudioState>,
) -> Result<Option<String>, String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let track_opt = db.get_track_by_id(track_id).map_err(|e| e.to_string())?;
        let track = match track_opt {
            Some(t) => t,
            None => return Ok(None),
        };

        if let Ok(Some((_, Some(bound_cover)))) = db.get_track_media_binding(track_id) {
            let bound_path = Path::new(&bound_cover);
            if bound_path.is_file() {
                if let Ok(bytes) = std::fs::read(bound_path) {
                    if !bytes.is_empty() {
                        let mime = detect_image_mime(&bytes, bound_path);
                        let b64 = BASE64_STANDARD.encode(&bytes);
                        return Ok(Some(format!("data:{};base64,{}", mime, b64)));
                    }
                }
            }
        }

        let audio_path = Path::new(&track.file_path);
        if let Some(cover) = read_embedded_cover(audio_path) {
            let b64 = BASE64_STANDARD.encode(&cover.data);
            let uri = format!("data:{};base64,{}", cover.mime_type, b64);
            return Ok(Some(uri));
        }

        if track.cue_sheet_path.is_none() {
            for ext in ["jpg", "jpeg", "png", "webp", "bmp"] {
                let sidecar = audio_path.with_extension(ext);
                if sidecar.is_file() {
                    if let Ok(bytes) = std::fs::read(&sidecar) {
                        if !bytes.is_empty() {
                            let mime = detect_image_mime(&bytes, &sidecar);
                            let b64 = BASE64_STANDARD.encode(&bytes);
                            return Ok(Some(format!("data:{};base64,{}", mime, b64)));
                        }
                    }
                }
            }
        }

        Ok(None)
    })
    .await
    .map_err(|e| format!("提取封面任务调度失败: {e}"))?
}

/// 将曲库曲目加载至音频引擎（配置 CUE 分轨边界并可选恢复断点位置与自动起播）。
pub fn load_library_track_into_engine(
    eng: &mut AudioEngine,
    track: &Track,
    initial_position_ms: Option<u32>,
    auto_play: bool,
) -> Result<PlayerSnapshot, String> {
    eng.load_file(&track.file_path).map_err(|e| e.to_string())?;
    eng.set_current_track_id(Some(track.id));

    if let (Some(start_ms), Some(end_ms)) = (track.cue_start_ms, track.cue_end_ms) {
        eng.set_cue_bounds(Some((start_ms as u64, Some(end_ms as u64))));
        let _ = eng.seek(0);
    } else if let Some(start_ms) = track.cue_start_ms {
        eng.set_cue_bounds(Some((start_ms as u64, None)));
        let _ = eng.seek(0);
    } else {
        eng.set_cue_bounds(None);
    }

    if let Some(pos_ms) = initial_position_ms {
        if pos_ms > 0 {
            let dur = eng.duration_ms();
            if dur > 1500 && pos_ms < dur.saturating_sub(1000) {
                let _ = eng.seek(pos_ms);
            }
        }
    }

    if auto_play {
        eng.play().map_err(|e| e.to_string())?;
    }

    Ok(PlayerSnapshot {
        is_playing: auto_play,
        position_ms: eng.position_ms(),
        duration_ms: eng.duration_ms(),
        volume: eng.volume(),
        is_muted: eng.is_muted(),
        current_file: Some(track.file_path.clone()),
        ab_state: eng.ab_repeat_state(),
        track_id: Some(track.id),
    })
}

/// 加载并播放曲库曲目（CUE 分轨自动配置起止边界并定位），成功后更新会话断点并广播 `player://track-changed` 事件。
#[tauri::command]
pub async fn play_library_track(
    track_id: i64,
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
) -> Result<PlayerSnapshot, String> {
    let db = state.db.clone();
    let engine = state.engine.clone();
    let config_mgr = state.config_mgr.clone();
    let win_integration = state.win_integration.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let track_opt = db.get_track_by_id(track_id).map_err(|e| e.to_string())?;
        let track = track_opt.ok_or_else(|| format_i18n("libraryTrackNotFound"))?;

        let snapshot = {
            let mut eng = engine.lock();
            load_library_track_into_engine(&mut eng, &track, None, true)?
        };

        config_mgr.update(|cfg| {
            cfg.playback.last_track_id = Some(track.id);
            cfg.playback.last_position_ms = 0;
        });

        let custom_cover = db
            .get_track_media_binding(track.id)
            .ok()
            .flatten()
            .and_then(|(_, c)| c)
            .map(PathBuf::from);

        win_integration.on_track_changed(
            &track,
            snapshot.position_ms,
            snapshot.duration_ms,
            true,
            custom_cover,
        );

        let _ = app.emit("player://track-changed", &track);

        Ok(snapshot)
    })
    .await
    .map_err(|e| format!("播放曲库曲目任务调度失败: {e}"))?
}

#[tauri::command]
pub fn get_recent_tracks(
    limit: Option<usize>,
    state: State<'_, AppAudioState>,
) -> Result<Vec<RecentTrack>, String> {
    state
        .db
        .get_recent_tracks(limit.unwrap_or(200))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn remove_recent_tracks(
    track_ids: Vec<i64>,
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
) -> Result<usize, String> {
    let removed = state
        .db
        .remove_recent_tracks(&track_ids)
        .map_err(|e| e.to_string())?;
    let _ = app.emit("library://recent-updated", 0i64);
    Ok(removed)
}

#[tauri::command]
pub fn clear_recent_tracks(
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
) -> Result<(), String> {
    state.db.clear_recent_tracks().map_err(|e| e.to_string())?;
    let _ = app.emit("library://recent-updated", 0i64);
    Ok(())
}

/// 预加载下一曲至 C 层备用槽位，供尾帧无缝衔接；传入 `None` 或关闭无缝切换时自动清空备用槽位。
#[tauri::command]
pub async fn preload_next_library_track(
    track_id: Option<i64>,
    state: State<'_, AppAudioState>,
) -> Result<bool, String> {
    let db = state.db.clone();
    let engine = state.engine.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let Some(tid) = track_id else {
            let mut eng = engine.lock();
            eng.clear_preloaded_next();
            return Ok(false);
        };

        {
            let eng = engine.lock();
            if !eng.gapless_enabled() {
                return Ok(false);
            }
        }

        let Some(track) = db.get_track_by_id(tid).map_err(|e| e.to_string())? else {
            let mut eng = engine.lock();
            eng.clear_preloaded_next();
            return Ok(false);
        };

        if !Path::new(&track.file_path).is_file() {
            let mut eng = engine.lock();
            eng.clear_preloaded_next();
            return Ok(false);
        }

        let cue_bounds = match (track.cue_start_ms, track.cue_end_ms) {
            (Some(s), Some(e)) => Some((s as u64, Some(e as u64))),
            (Some(s), None) => Some((s as u64, None)),
            _ => None,
        };

        let mut eng = engine.lock();
        eng.preload_next_track(track.id, &track.file_path, cue_bounds)
            .map_err(|e| e.to_string())?;
        Ok(true)
    })
    .await
    .map_err(|e| format!("预加载下一曲任务调度失败: {e}"))?
}

#[tauri::command]
pub fn get_monitored_folders(state: State<'_, AppAudioState>) -> Result<Vec<MonitoredFolder>, String> {
    state.db.get_monitored_folders().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn remove_monitored_folder(
    id: i64,
    state: State<'_, AppAudioState>,
) -> Result<(), String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || db.remove_monitored_folder(id).map_err(|e| e.to_string()))
        .await
        .map_err(|e| format!("移除监控目录任务调度失败: {e}"))?
}

#[tauri::command]
pub async fn clean_missing_tracks(state: State<'_, AppAudioState>) -> Result<usize, String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || db.clean_missing_tracks().map_err(|e| e.to_string()))
        .await
        .map_err(|e| format!("清理缺失曲目任务调度失败: {e}"))?
}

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

        if let Some(lrc_path) = resolve_effective_lrc_path(&db, &track) {
            if let Ok(bytes) = std::fs::read(&lrc_path) {
                let content = read_text_smart(&bytes);
                return Ok(parse_lrc(&content));
            }
        }

        if track.cue_sheet_path.is_none() && track.cue_index.unwrap_or(0) == 0 {
            if let Some(embedded) = read_embedded_lyrics(Path::new(&track.file_path)) {
                let parsed = parse_lrc(&embedded);
                if !parsed.is_empty() {
                    return Ok(parsed);
                }
            }
        }

        Ok(Vec::new())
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

/// 获取曲目 64 段归一化波形包络：优先读取 SQLite 缓存，未命中时在阻塞线程池离线抽样解码并回写缓存。
#[tauri::command]
pub async fn get_track_waveform(
    track_id: i64,
    state: State<'_, AppAudioState>,
) -> Result<Vec<f32>, String> {
    if let Ok(Some(cached)) = state.db.get_track_waveform(track_id) {
        return Ok(cached);
    }

    let track_opt = state.db.get_track_by_id(track_id).map_err(|e| e.to_string())?;
    let track = track_opt.ok_or_else(|| format_i18n("libraryTrackNotFound"))?;

    let file_path = track.file_path.clone();
    let start_ms = track.cue_start_ms.unwrap_or(0);
    let end_ms = track.cue_end_ms.unwrap_or(0);

    let peaks = tauri::async_runtime::spawn_blocking(move || {
        crate::audio::extract_waveform_peaks(&file_path, start_ms, end_ms, 64)
    })
    .await
    .map_err(|e| format!("波形提取任务调度失败: {e}"))?
    .map_err(|e| e.to_string())?;

    if let Err(e) = state.db.save_track_waveform(track_id, &peaks) {
        tracing::warn!("缓存曲目 {} 波形包络失败: {}", track_id, e);
    }

    Ok(peaks)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BindMediaKind {
    Lyric,
    Cover,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BindMediaResult {
    pub bound_path: String,
    pub synced_to_library: bool,
    pub action: String,
}

const GENERIC_ALBUM_COVER_STEMS: &[&str] = &[
    "cover",
    "folder",
    "front",
    "album",
    "albumart",
    "artwork",
    "back",
    "disc",
    "cd",
];

fn detect_image_mime(bytes: &[u8], path: &Path) -> &'static str {
    if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        return "image/png";
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return "image/jpeg";
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "image/webp";
    }
    if bytes.starts_with(b"BM") {
        return "image/bmp";
    }
    if bytes.starts_with(b"GIF8") {
        return "image/gif";
    }
    match path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        Some("gif") => "image/gif",
        _ => "image/jpeg",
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

fn sanitize_filename_stem(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            _ => c,
        })
        .collect();
    cleaned.trim_matches('.').trim().to_string()
}

fn normalize_win_path_str(raw: &str) -> String {
    let replaced = raw.replace('/', "\\");
    if let Some(stripped) = replaced.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{stripped}")
    } else if let Some(stripped) = replaced.strip_prefix(r"\\?\") {
        stripped.to_string()
    } else {
        replaced
    }
}

fn normalize_compare_path(path: &Path) -> String {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let s = resolved.to_string_lossy();
    let trimmed = s
        .strip_prefix(r"\\?\")
        .unwrap_or(&s)
        .replace('\\', "/");
    trimmed.to_ascii_lowercase()
}

fn is_generic_album_cover_stem(path: &Path) -> bool {
    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
        return false;
    };
    GENERIC_ALBUM_COVER_STEMS.contains(&stem.trim().to_ascii_lowercase().as_str())
}

fn overwrite_copy_file(src: &Path, dst: &Path) -> Result<(), String> {
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目标目录失败: {e}"))?;
    }
    std::fs::copy(src, dst).map_err(|e| format!("复制文件至曲库目录失败: {e}"))?;
    Ok(())
}

fn overwrite_rename_file(src: &Path, dst: &Path) -> Result<(), String> {
    if !src.is_file() {
        return Err("待重命名的源文件不存在".to_string());
    }
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目标目录失败: {e}"))?;
    }
    if std::fs::rename(src, dst).is_ok() {
        return Ok(());
    }

    // 跨卷移动回退：先复制到目标同目录临时文件，再原子替换，失败绝不破坏已有目标
    let seq = TEMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(
        ".rondo_tmp_{}_{}_{}",
        std::process::id(),
        seq,
        dst.file_name().and_then(|n| n.to_str()).unwrap_or("file")
    );
    let tmp_path = dst.with_file_name(tmp_name);
    if let Err(e) = std::fs::copy(src, &tmp_path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("复制临时文件失败: {e}"));
    }
    if let Err(e) = std::fs::rename(&tmp_path, dst) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("覆盖目标文件失败: {e}"));
    }
    let _ = std::fs::remove_file(src);
    Ok(())
}

/// 根据同步开关及文件所在位置，执行词封文件的归档（复制或原地重命名）并返回最终绑定的路径。
pub fn resolve_and_sync_bound_file(
    selected_path: &Path,
    track: &Track,
    kind: BindMediaKind,
    sync_enabled: bool,
) -> Result<BindMediaResult, String> {
    if !selected_path.is_file() {
        return Err("选中的文件不存在或无法访问".to_string());
    }

    if !sync_enabled {
        return Ok(BindMediaResult {
            bound_path: selected_path.to_string_lossy().to_string(),
            synced_to_library: false,
            action: "direct".to_string(),
        });
    }

    let audio_path = Path::new(&track.file_path);
    let Some(target_dir) = audio_path.parent() else {
        return Ok(BindMediaResult {
            bound_path: selected_path.to_string_lossy().to_string(),
            synced_to_library: false,
            action: "direct".to_string(),
        });
    };

    let audio_stem = audio_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("track");

    let target_stem = if track.cue_sheet_path.is_some() || track.cue_index.unwrap_or(0) > 0 {
        let cleaned = sanitize_filename_stem(&track.title);
        if cleaned.is_empty() {
            audio_stem.to_string()
        } else {
            cleaned
        }
    } else {
        audio_stem.to_string()
    };

    let target_ext = match kind {
        BindMediaKind::Lyric => "lrc".to_string(),
        BindMediaKind::Cover => selected_path
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "jpg".to_string()),
    };

    let target_path = target_dir.join(format!("{target_stem}.{target_ext}"));
    if normalize_compare_path(selected_path) == normalize_compare_path(&target_path) {
        return Ok(BindMediaResult {
            bound_path: target_path.to_string_lossy().to_string(),
            synced_to_library: false,
            action: "matched".to_string(),
        });
    }

    let in_same_dir = selected_path
        .parent()
        .map(|d| normalize_compare_path(d) == normalize_compare_path(target_dir))
        .unwrap_or(false);

    if in_same_dir {
        if kind == BindMediaKind::Cover && is_generic_album_cover_stem(selected_path) {
            overwrite_copy_file(selected_path, &target_path)?;
            return Ok(BindMediaResult {
                bound_path: target_path.to_string_lossy().to_string(),
                synced_to_library: true,
                action: "copied".to_string(),
            });
        }

        overwrite_rename_file(selected_path, &target_path)?;
        return Ok(BindMediaResult {
            bound_path: target_path.to_string_lossy().to_string(),
            synced_to_library: true,
            action: "renamed".to_string(),
        });
    }

    overwrite_copy_file(selected_path, &target_path)?;
    Ok(BindMediaResult {
        bound_path: target_path.to_string_lossy().to_string(),
        synced_to_library: true,
        action: "copied".to_string(),
    })
}

#[cfg(target_os = "windows")]
fn run_file_open_dialog_on_sta_thread(
    owner_hwnd: Option<isize>,
    title: String,
    initial_dir: Option<PathBuf>,
    filters: Vec<(String, String)>,
    pick_folder: bool,
) -> Result<Option<PathBuf>, String> {
    std::thread::Builder::new()
        .name("rondo-file-dialog-sta".to_string())
        .spawn(move || {
            use std::ffi::c_void;
            use windows::core::{HSTRING, PCWSTR};
            use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
            use windows::Win32::System::Com::{
                CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize,
                CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
            };
            use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
            use windows::Win32::UI::Shell::{
                FileOpenDialog, IFileOpenDialog, IShellItem, SHCreateItemFromParsingName,
                FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR, FOS_PATHMUSTEXIST,
                FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
            };

            struct ComStaGuard(bool);
            impl Drop for ComStaGuard {
                fn drop(&mut self) {
                    if self.0 {
                        unsafe {
                            CoUninitialize();
                        }
                    }
                }
            }

            unsafe {
                let init_hr =
                    CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
                if init_hr.is_err() {
                    return Err(format!("初始化文件对话框 STA COM 失败: {init_hr:?}"));
                }
                let _com_guard = ComStaGuard(true);

                let dialog: IFileOpenDialog =
                    CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)
                        .map_err(|e| format!("创建 Windows 选择器失败: {e}"))?;

                dialog
                    .SetTitle(&HSTRING::from(title.as_str()))
                    .map_err(|e| format!("设置选择器标题失败: {e}"))?;

                if let Ok(cur_opts) = dialog.GetOptions() {
                    let extra_opts = if pick_folder {
                        FOS_FORCEFILESYSTEM | FOS_PICKFOLDERS | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR
                    } else {
                        FOS_FORCEFILESYSTEM | FOS_FILEMUSTEXIST | FOS_NOCHANGEDIR
                    };
                    let _ = dialog.SetOptions(cur_opts | extra_opts);
                }

                if !pick_folder && !filters.is_empty() {
                    let wide_filters: Vec<(HSTRING, HSTRING)> = filters
                        .iter()
                        .map(|(name, spec)| (HSTRING::from(name.as_str()), HSTRING::from(spec.as_str())))
                        .collect();
                    let filter_specs: Vec<COMDLG_FILTERSPEC> = wide_filters
                        .iter()
                        .map(|(name, spec)| COMDLG_FILTERSPEC {
                            pszName: PCWSTR(name.as_ptr()),
                            pszSpec: PCWSTR(spec.as_ptr()),
                        })
                        .collect();
                    dialog
                        .SetFileTypes(&filter_specs)
                        .map_err(|e| format!("配置文件类型过滤失败: {e}"))?;
                    let _ = dialog.SetFileTypeIndex(1);
                }

                if let Some(dir) = initial_dir.as_deref() {
                    if dir.is_dir() {
                        let clean_dir = normalize_win_path_str(&dir.to_string_lossy());
                        if let Ok(folder_item) = SHCreateItemFromParsingName::<_, _, IShellItem>(
                            &HSTRING::from(clean_dir),
                            None,
                        ) {
                            let _ = dialog.SetFolder(&folder_item);
                        }
                    }
                }

                let hwnd = owner_hwnd
                    .map(|h| HWND(h as *mut c_void))
                    .unwrap_or_default();
                if let Err(err) = dialog.Show(hwnd) {
                    if err.code() == windows::core::HRESULT::from_win32(ERROR_CANCELLED.0) {
                        return Ok(None);
                    }
                    return Err(format!("打开选择器失败: {err}"));
                }

                let item = dialog
                    .GetResult()
                    .map_err(|e| format!("获取选中结果失败: {e}"))?;
                let pwstr = item
                    .GetDisplayName(SIGDN_FILESYSPATH)
                    .map_err(|e| format!("读取选中路径失败: {e}"))?;
                let selected = pwstr.to_string().unwrap_or_default();
                CoTaskMemFree(Some(pwstr.0 as *const c_void));

                if selected.trim().is_empty() {
                    Ok(None)
                } else {
                    Ok(Some(PathBuf::from(selected)))
                }
            }
        })
        .map_err(|e| format!("创建文件对话框 STA 线程失败: {e}"))?
        .join()
        .map_err(|_| "文件对话框 STA 线程异常中止".to_string())?
}

#[cfg(not(target_os = "windows"))]
fn run_file_open_dialog_on_sta_thread(
    _owner_hwnd: Option<isize>,
    _title: String,
    _initial_dir: Option<PathBuf>,
    _filters: Vec<(String, String)>,
    _pick_folder: bool,
) -> Result<Option<PathBuf>, String> {
    Ok(None)
}

#[cfg(target_os = "windows")]
fn reveal_file_in_explorer_on_sta_thread(clean_path: String) -> Result<(), String> {
    std::thread::Builder::new()
        .name("rondo-reveal-explorer-sta".to_string())
        .spawn(move || {
            use windows::core::HSTRING;
            use windows::Win32::System::Com::{
                CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
            };
            use windows::Win32::UI::Shell::{ILCreateFromPathW, ILFree, SHOpenFolderAndSelectItems};

            struct ComStaGuard;
            impl Drop for ComStaGuard {
                fn drop(&mut self) {
                    unsafe {
                        CoUninitialize();
                    }
                }
            }

            unsafe {
                let init_hr =
                    CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
                if init_hr.is_err() {
                    return Err(format!("初始化资源管理器 STA COM 失败: {init_hr:?}"));
                }
                let _com_guard = ComStaGuard;

                let wide = HSTRING::from(clean_path.as_str());
                let pidl = ILCreateFromPathW(&wide);
                if pidl.is_null() {
                    return Err("无法解析文件路径为 Shell PIDL".to_string());
                }

                let res = SHOpenFolderAndSelectItems(pidl, None, 0);
                ILFree(Some(pidl));
                res.map_err(|e| format!("无法在资源管理器中定位文件: {e}"))
            }
        })
        .map_err(|e| format!("创建资源管理器定位线程失败: {e}"))?
        .join()
        .map_err(|_| "资源管理器定位线程异常中止".to_string())?
}

#[cfg(not(target_os = "windows"))]
fn reveal_file_in_explorer_on_sta_thread(_clean_path: String) -> Result<(), String> {
    Ok(())
}

/// 弹出 Windows 原生现代文件选择器绑定歌词文件，并按配置决定是否同步归档至歌曲目录。
#[tauri::command]
pub async fn bind_track_lyric_dialog(
    track_id: i64,
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
    locale_state: State<'_, LocaleTextsState>,
) -> Result<Option<BindMediaResult>, String> {
    let db = state.db.clone();
    let track = tauri::async_runtime::spawn_blocking(move || {
        db.get_track_by_id(track_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format_i18n("libraryTrackNotFound"))
    })
    .await
    .map_err(|e| format!("读取曲目信息失败: {e}"))??;

    let dialog_texts = locale_state.snapshot().dialog;
    let initial_dir = Path::new(&track.file_path).parent().map(Path::to_path_buf);
    let owner_hwnd = app
        .get_webview_window("main")
        .and_then(|w| w.hwnd().ok())
        .map(|h| h.0 as isize);

    let selected = tauri::async_runtime::spawn_blocking(move || {
        run_file_open_dialog_on_sta_thread(
            owner_hwnd,
            dialog_texts.pick_lyric_title,
            initial_dir,
            vec![
                (dialog_texts.filter_lyric, "*.lrc;*.txt".to_string()),
                (dialog_texts.filter_all, "*.*".to_string()),
            ],
            false,
        )
    })
    .await
    .map_err(|e| format!("文件选择任务异常: {e}"))??;

    let Some(selected_path) = selected else {
        return Ok(None);
    };

    let sync_enabled = state.config_mgr.snapshot().settings.sync_bound_media_to_library;
    let db = state.db.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let res =
            resolve_and_sync_bound_file(&selected_path, &track, BindMediaKind::Lyric, sync_enabled)?;
        db.set_track_lyric_binding(track_id, &res.bound_path)
            .map_err(|e| e.to_string())?;
        Ok::<BindMediaResult, String>(res)
    })
    .await
    .map_err(|e| format!("绑定歌词任务调度失败: {e}"))??;

    let _ = app.emit("lyric://timing-adjusted", track_id);
    Ok(Some(res))
}

/// 弹出 Windows 原生现代文件选择器绑定封面图片，并按配置决定是否同步归档至歌曲目录。
#[tauri::command]
pub async fn bind_track_cover_dialog(
    track_id: i64,
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
    locale_state: State<'_, LocaleTextsState>,
) -> Result<Option<BindMediaResult>, String> {
    let db = state.db.clone();
    let track = tauri::async_runtime::spawn_blocking(move || {
        db.get_track_by_id(track_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format_i18n("libraryTrackNotFound"))
    })
    .await
    .map_err(|e| format!("读取曲目信息失败: {e}"))??;

    let dialog_texts = locale_state.snapshot().dialog;
    let initial_dir = Path::new(&track.file_path).parent().map(Path::to_path_buf);
    let owner_hwnd = app
        .get_webview_window("main")
        .and_then(|w| w.hwnd().ok())
        .map(|h| h.0 as isize);

    let selected = tauri::async_runtime::spawn_blocking(move || {
        run_file_open_dialog_on_sta_thread(
            owner_hwnd,
            dialog_texts.pick_cover_title,
            initial_dir,
            vec![
                (
                    dialog_texts.filter_image,
                    "*.jpg;*.jpeg;*.png;*.webp;*.bmp".to_string(),
                ),
                (dialog_texts.filter_all, "*.*".to_string()),
            ],
            false,
        )
    })
    .await
    .map_err(|e| format!("文件选择任务异常: {e}"))??;

    let Some(selected_path) = selected else {
        return Ok(None);
    };

    let sync_enabled = state.config_mgr.snapshot().settings.sync_bound_media_to_library;
    let db = state.db.clone();
    let engine = state.engine.clone();
    let win_integration = state.win_integration.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let res =
            resolve_and_sync_bound_file(&selected_path, &track, BindMediaKind::Cover, sync_enabled)?;
        db.set_track_cover_binding(track_id, &res.bound_path)
            .map_err(|e| e.to_string())?;
        if engine.lock().current_track_id() == Some(track.id) {
            win_integration.on_cover_updated(&track, Some(PathBuf::from(&res.bound_path)));
        }
        Ok::<BindMediaResult, String>(res)
    })
    .await
    .map_err(|e| format!("绑定封面任务调度失败: {e}"))??;

    let _ = app.emit("library://cover-updated", track_id);
    Ok(Some(res))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("rondo_bind_test_{name}_{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_test_track(audio_path: &Path) -> Track {
        Track {
            id: 1,
            file_path: audio_path.to_string_lossy().to_string(),
            title: "青花瓷".to_string(),
            artist: "周杰伦".to_string(),
            album: "我很忙".to_string(),
            genre: None,
            year: Some(2007),
            track_number: Some(1),
            duration_ms: 230_000,
            bitrate: None,
            sample_rate: Some(44100),
            channels: Some(2),
            bit_depth: Some(16),
            format: "FLAC".to_string(),
            file_size: 1024,
            mtime: 100,
            cue_sheet_path: None,
            cue_index: Some(0),
            cue_start_ms: None,
            cue_end_ms: None,
            is_favorite: false,
            favorite_added_at: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn test_resolve_and_sync_disabled_keeps_original() {
        let root = make_temp_dir("disabled");
        let lib_dir = root.join("lib");
        let ext_dir = root.join("ext");
        std::fs::create_dir_all(&lib_dir).unwrap();
        std::fs::create_dir_all(&ext_dir).unwrap();

        let audio = lib_dir.join("song.flac");
        std::fs::write(&audio, b"audio").unwrap();
        let ext_lrc = ext_dir.join("other.lrc");
        std::fs::write(&ext_lrc, b"[00:01.00]hi").unwrap();

        let track = make_test_track(&audio);
        let res = resolve_and_sync_bound_file(&ext_lrc, &track, BindMediaKind::Lyric, false).unwrap();
        assert_eq!(res.action, "direct");
        assert!(!res.synced_to_library);
        assert_eq!(PathBuf::from(&res.bound_path), ext_lrc);
        assert!(!lib_dir.join("song.lrc").exists());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_resolve_and_sync_external_copies_and_renames_with_overwrite() {
        let root = make_temp_dir("external");
        let lib_dir = root.join("lib");
        let ext_dir = root.join("ext");
        std::fs::create_dir_all(&lib_dir).unwrap();
        std::fs::create_dir_all(&ext_dir).unwrap();

        let audio = lib_dir.join("song.flac");
        std::fs::write(&audio, b"audio").unwrap();
        std::fs::write(lib_dir.join("song.lrc"), b"old").unwrap();

        let ext_lrc = ext_dir.join("custom_name.txt");
        std::fs::write(&ext_lrc, b"[00:02.00]new").unwrap();

        let track = make_test_track(&audio);
        let res = resolve_and_sync_bound_file(&ext_lrc, &track, BindMediaKind::Lyric, true).unwrap();
        assert_eq!(res.action, "copied");
        assert!(res.synced_to_library);
        let target = lib_dir.join("song.lrc");
        assert_eq!(PathBuf::from(&res.bound_path), target);
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "[00:02.00]new");
        assert!(ext_lrc.exists());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_resolve_and_sync_same_dir_renames_unless_generic_album_cover() {
        let root = make_temp_dir("same_dir");
        let audio = root.join("song.flac");
        std::fs::write(&audio, b"audio").unwrap();
        let track = make_test_track(&audio);

        // 非通用名称同目录异名 -> 原地重命名
        let wrong_lrc = root.join("wrong.lrc");
        std::fs::write(&wrong_lrc, b"[00:03.00]ok").unwrap();
        let res_lrc =
            resolve_and_sync_bound_file(&wrong_lrc, &track, BindMediaKind::Lyric, true).unwrap();
        assert_eq!(res_lrc.action, "renamed");
        assert!(!wrong_lrc.exists());
        assert!(root.join("song.lrc").exists());

        // 常见专辑通用封面名 -> 复制保留原图
        let generic_cover = root.join("cover.png");
        std::fs::write(&generic_cover, b"pngdata").unwrap();
        let res_cover =
            resolve_and_sync_bound_file(&generic_cover, &track, BindMediaKind::Cover, true).unwrap();
        assert_eq!(res_cover.action, "copied");
        assert!(generic_cover.exists());
        assert_eq!(
            std::fs::read(root.join("song.png")).unwrap(),
            b"pngdata"
        );

        // 同目录同名 -> 直接匹配不写盘
        let res_matched = resolve_and_sync_bound_file(
            &root.join("song.png"),
            &track,
            BindMediaKind::Cover,
            true,
        )
        .unwrap();
        assert_eq!(res_matched.action, "matched");
        assert!(!res_matched.synced_to_library);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_overwrite_rename_file_replaces_existing_and_preserves_dst_on_missing_src() {
        let root = make_temp_dir("atomic_rename");
        let dst = root.join("target.lrc");
        let src = root.join("source.lrc");

        std::fs::write(&dst, b"existing_content").unwrap();
        let missing_src = root.join("missing.lrc");
        assert!(overwrite_rename_file(&missing_src, &dst).is_err());
        assert_eq!(std::fs::read(&dst).unwrap(), b"existing_content");

        std::fs::write(&src, b"new_content").unwrap();
        overwrite_rename_file(&src, &dst).unwrap();
        assert!(!src.exists());
        assert_eq!(std::fs::read(&dst).unwrap(), b"new_content");

        let _ = std::fs::remove_dir_all(&root);
    }
}
