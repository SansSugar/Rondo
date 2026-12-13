use tauri::State;

use crate::ipc::AppAudioState;
use crate::library::models::{Playlist, Track};
use crate::library::playlist::{delete_m3u8_resolved, export_m3u8, rename_m3u8_resolved};
use crate::locale::format_i18n;

#[tauri::command]
pub async fn get_library_playlists(state: State<'_, AppAudioState>) -> Result<Vec<Playlist>, String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || db.get_playlists().map_err(|e| e.to_string()))
        .await
        .map_err(|e| format!("读取歌单列表任务调度失败: {e}"))?
}

#[tauri::command]
pub async fn create_library_playlist(
    name: String,
    state: State<'_, AppAudioState>,
) -> Result<i64, String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.create_playlist(&name, None).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("创建歌单任务调度失败: {e}"))?
}

#[tauri::command]
pub async fn get_playlist_tracks(
    playlist_id: i64,
    state: State<'_, AppAudioState>,
) -> Result<Vec<Track>, String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.get_playlist_tracks(playlist_id)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("读取歌单曲目任务调度失败: {e}"))?
}

/// 删除歌单记录，并联动删除当前模式 `playlists/` 目录下对应的 `.m3u8` 文件与该歌单的排序记忆项。
#[tauri::command]
pub async fn delete_library_playlist(
    playlist_id: i64,
    state: State<'_, AppAudioState>,
) -> Result<(), String> {
    let db = state.db.clone();
    let config_mgr = state.config_mgr.clone();
    let out_dir = state.app_paths.playlists_dir();
    tauri::async_runtime::spawn_blocking(move || {
        let (name, path) = db.delete_playlist(playlist_id).map_err(|e| e.to_string())?;
        if let Err(e) = delete_m3u8_resolved(path.as_deref(), &name, &out_dir) {
            tracing::warn!("删除歌单关联 .m3u8 失败 (playlist_id={}): {}", playlist_id, e);
        }
        let sort_key = playlist_id.to_string();
        config_mgr.update_fast(|cfg| cfg.library_sort.playlists.remove(&sort_key).is_some());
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
pub async fn add_track_to_playlist(
    playlist_id: i64,
    track_id: i64,
    state: State<'_, AppAudioState>,
) -> Result<(), String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.add_track_to_playlist(playlist_id, track_id)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("加入歌单任务调度失败: {e}"))?
}

#[tauri::command]
pub async fn add_tracks_to_playlist(
    playlist_id: i64,
    track_ids: Vec<i64>,
    state: State<'_, AppAudioState>,
) -> Result<usize, String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.add_tracks_to_playlist(playlist_id, &track_ids)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("批量加入歌单任务调度失败: {e}"))?
}

#[tauri::command]
pub async fn remove_track_from_playlist(
    playlist_id: i64,
    track_id: i64,
    state: State<'_, AppAudioState>,
) -> Result<(), String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.remove_track_from_playlist(playlist_id, track_id)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("移出歌单任务调度失败: {e}"))?
}

#[tauri::command]
pub async fn remove_tracks_from_playlist(
    playlist_id: i64,
    track_ids: Vec<i64>,
    state: State<'_, AppAudioState>,
) -> Result<usize, String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.remove_tracks_from_playlist(playlist_id, &track_ids)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("批量移出歌单任务调度失败: {e}"))?
}

#[tauri::command]
pub async fn clear_playlist_tracks(
    playlist_id: i64,
    state: State<'_, AppAudioState>,
) -> Result<(), String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.clear_playlist_tracks(playlist_id)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("清空歌单任务调度失败: {e}"))?
}

#[tauri::command]
pub async fn reorder_playlist_tracks(
    playlist_id: i64,
    track_ids: Vec<i64>,
    state: State<'_, AppAudioState>,
) -> Result<(), String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.reorder_playlist_tracks(playlist_id, &track_ids)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("歌单排序任务调度失败: {e}"))?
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
