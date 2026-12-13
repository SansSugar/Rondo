use std::path::{Path, PathBuf};
use serde::Serialize;
use tauri::{Emitter, Manager, State};

use crate::ipc::AppAudioState;
use crate::library::db::LibraryDatabase;
use crate::library::fs_utils::{
    atomic_copy_file, atomic_replace_file, normalize_compare_path, resolve_track_media_target_path,
};
use crate::library::models::Track;
use crate::locale::{format_i18n, LocaleTextsState};

use super::native_dialogs::run_file_open_dialog_on_sta_thread;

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

const SIBLING_MEDIA_EXTENSIONS: &[&str] = &["flac", "wav", "mp3", "ogg", "cue"];

fn is_generic_album_cover_stem(path: &Path) -> bool {
    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
        return false;
    };
    GENERIC_ALBUM_COVER_STEMS.contains(&stem.trim().to_ascii_lowercase().as_str())
}

/// 检查同目录下是否存在其他音频/CUE 文件与所选词封文件同名，避免原地重命名误“偷走”他曲或整轨专辑的词封。
fn is_stem_owned_by_sibling_media(selected_path: &Path, target_dir: &Path, track: &Track) -> bool {
    let Some(selected_stem) = selected_path
        .file_stem()
        .and_then(|s| s.to_str())
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
    else {
        return false;
    };

    let is_cue_track = track.cue_sheet_path.is_some() || track.cue_index.unwrap_or(0) > 0;
    let current_audio_cmp = normalize_compare_path(Path::new(&track.file_path));

    let Ok(entries) = std::fs::read_dir(target_dir) else {
        return false;
    };

    for entry in entries.filter_map(|e| e.ok()) {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let is_media_file = path
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|ext| {
                SIBLING_MEDIA_EXTENSIONS
                    .iter()
                    .any(|&allowed| ext.eq_ignore_ascii_case(allowed))
            });
        if !is_media_file {
            continue;
        }
        let Some(entry_stem) = path
            .file_stem()
            .and_then(|s| s.to_str())
            .map(|s| s.trim().to_lowercase())
        else {
            continue;
        };
        if entry_stem != selected_stem {
            continue;
        }
        // CUE 分轨命中同目录任意音频/CUE 同名文件（含整轨底包自身）均须复制保护；
        // 独立单曲则仅跳过自身音频，匹配同目录其他音频/CUE 时须复制保护。
        if is_cue_track || normalize_compare_path(&path) != current_audio_cmp {
            return true;
        }
    }

    false
}

fn overwrite_copy_file(src: &Path, dst: &Path) -> Result<(), String> {
    atomic_copy_file(src, dst).map_err(|e| format!("复制文件至曲库目录失败: {e}"))
}

fn overwrite_rename_file(src: &Path, dst: &Path) -> Result<(), String> {
    if !src.is_file() {
        return Err("待重命名的源文件不存在".to_string());
    }
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目标目录失败: {e}"))?;
    }
    if atomic_replace_file(src, dst).is_ok() {
        return Ok(());
    }

    // 跨卷移动回退：通过同目录临时文件原子复制替换后再清理源文件，失败绝不破坏已有目标
    atomic_copy_file(src, dst).map_err(|e| format!("覆盖目标文件失败: {e}"))?;
    let _ = std::fs::remove_file(src);
    Ok(())
}

/// 根据同步开关及文件归属关系，执行词封文件的归档（精细保护：命中通用封面名、同目录他曲同名或已被其他曲目绑定时安全复制，否则原地重命名）并返回最终绑定的路径。
pub fn resolve_and_sync_bound_file_with_db(
    selected_path: &Path,
    track: &Track,
    kind: BindMediaKind,
    sync_enabled: bool,
    db: Option<&LibraryDatabase>,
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

    let target_ext = match kind {
        BindMediaKind::Lyric => "lrc".to_string(),
        BindMediaKind::Cover => selected_path
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "jpg".to_string()),
    };

    let target_path = resolve_track_media_target_path(track, &target_ext)?;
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
        let is_generic_cover =
            kind == BindMediaKind::Cover && is_generic_album_cover_stem(selected_path);
        let owned_by_sibling = is_stem_owned_by_sibling_media(selected_path, target_dir, track);
        let bound_to_other = db
            .and_then(|d| {
                d.is_media_path_bound_to_other_track(
                    selected_path,
                    track.id,
                    kind == BindMediaKind::Lyric,
                )
                .ok()
            })
            .unwrap_or(false);

        if is_generic_cover || owned_by_sibling || bound_to_other {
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

/// 不带数据库上下文的便捷入口（供无 DB 场景或纯文件系统测试调用）。
pub fn resolve_and_sync_bound_file(
    selected_path: &Path,
    track: &Track,
    kind: BindMediaKind,
    sync_enabled: bool,
) -> Result<BindMediaResult, String> {
    resolve_and_sync_bound_file_with_db(selected_path, track, kind, sync_enabled, None)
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

    let sync_enabled = state
        .config_mgr
        .snapshot_core()
        .settings
        .sync_bound_media_to_library;
    let db = state.db.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let res = resolve_and_sync_bound_file_with_db(
            &selected_path,
            &track,
            BindMediaKind::Lyric,
            sync_enabled,
            Some(&db),
        )?;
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

    let sync_enabled = state
        .config_mgr
        .snapshot_core()
        .settings
        .sync_bound_media_to_library;
    let db = state.db.clone();
    let engine = state.engine.clone();
    let win_integration = state.win_integration.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let res = resolve_and_sync_bound_file_with_db(
            &selected_path,
            &track,
            BindMediaKind::Cover,
            sync_enabled,
            Some(&db),
        )?;
        db.set_track_cover_binding(track_id, &res.bound_path)
            .map_err(|e| e.to_string())?;
        let _ = db.delete_track_cover_cache(track_id);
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
        let res =
            resolve_and_sync_bound_file(&ext_lrc, &track, BindMediaKind::Lyric, false).unwrap();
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
        let res =
            resolve_and_sync_bound_file(&ext_lrc, &track, BindMediaKind::Lyric, true).unwrap();
        assert_eq!(res.action, "copied");
        assert!(res.synced_to_library);
        let target = lib_dir.join("song.lrc");
        assert_eq!(PathBuf::from(&res.bound_path), target);
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "[00:02.00]new");
        assert!(ext_lrc.exists());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_resolve_and_sync_same_dir_fine_grained_protection() {
        let root = make_temp_dir("same_dir_protect");
        let db = LibraryDatabase::new(":memory:").unwrap();

        let audio_a = root.join("01_SongA.flac");
        let audio_b = root.join("02_SongB.flac");
        std::fs::write(&audio_a, b"audio_a").unwrap();
        std::fs::write(&audio_b, b"audio_b").unwrap();

        let mut track_a = make_test_track(&audio_a);
        track_a.title = "SongA".to_string();
        let id_a = db.upsert_track(&track_a).unwrap();
        let mut track_b = make_test_track(&audio_b);
        track_b.title = "SongB".to_string();
        let id_b = db.upsert_track(&track_b).unwrap();
        let track_b = db.get_track_by_id(id_b).unwrap().unwrap();

        // 1. 同目录中归属 01_SongA 的词封，给 02_SongB 绑定时必须复制而非重命名偷走
        let song_a_lrc = root.join("01_SongA.lrc");
        std::fs::write(&song_a_lrc, b"[00:01.00]A").unwrap();
        let res_sibling = resolve_and_sync_bound_file_with_db(
            &song_a_lrc,
            &track_b,
            BindMediaKind::Lyric,
            true,
            Some(&db),
        )
        .unwrap();
        assert_eq!(res_sibling.action, "copied");
        assert!(song_a_lrc.exists());
        assert!(root.join("02_SongB.lrc").exists());

        // 2. 同目录中已被其他曲目手动绑定的孤立杂名文件，必须复制而非重命名
        let shared_lrc = root.join("shared_misc.lrc");
        std::fs::write(&shared_lrc, b"[00:02.00]shared").unwrap();
        db.set_track_lyric_binding(id_a, &shared_lrc.to_string_lossy())
            .unwrap();
        let res_bound = resolve_and_sync_bound_file_with_db(
            &shared_lrc,
            &track_b,
            BindMediaKind::Lyric,
            true,
            Some(&db),
        )
        .unwrap();
        assert_eq!(res_bound.action, "copied");
        assert!(shared_lrc.exists());

        // 3. 同目录内确无归属的孤立杂名文件 -> 原地重命名
        let orphan_lrc = root.join("wrong_orphan.lrc");
        std::fs::write(&orphan_lrc, b"[00:03.00]ok").unwrap();
        let res_orphan = resolve_and_sync_bound_file_with_db(
            &orphan_lrc,
            &track_b,
            BindMediaKind::Lyric,
            true,
            Some(&db),
        )
        .unwrap();
        assert_eq!(res_orphan.action, "renamed");
        assert!(!orphan_lrc.exists());
        assert!(root.join("02_SongB.lrc").exists());

        // 4. 常见专辑通用封面名 -> 复制保留原图
        let generic_cover = root.join("cover.png");
        std::fs::write(&generic_cover, b"pngdata").unwrap();
        let res_cover = resolve_and_sync_bound_file_with_db(
            &generic_cover,
            &track_b,
            BindMediaKind::Cover,
            true,
            Some(&db),
        )
        .unwrap();
        assert_eq!(res_cover.action, "copied");
        assert!(generic_cover.exists());
        assert_eq!(
            std::fs::read(root.join("02_SongB.png")).unwrap(),
            b"pngdata"
        );

        // 5. 同目录同名 -> 直接匹配不写盘
        let res_matched = resolve_and_sync_bound_file_with_db(
            &root.join("02_SongB.png"),
            &track_b,
            BindMediaKind::Cover,
            true,
            Some(&db),
        )
        .unwrap();
        assert_eq!(res_matched.action, "matched");
        assert!(!res_matched.synced_to_library);

        // 6. CUE 分轨归档统一带音轨序号前缀 {idx:02} - {title}.{ext}
        let mut cue_track = track_b.clone();
        cue_track.title = "Intro".to_string();
        cue_track.cue_sheet_path = Some(root.join("Album.cue").to_string_lossy().to_string());
        cue_track.cue_index = Some(2);
        let cue_ext_lrc = root.join("cue_src.lrc");
        std::fs::write(&cue_ext_lrc, b"[00:01.00]cue").unwrap();
        let res_cue = resolve_and_sync_bound_file_with_db(
            &cue_ext_lrc,
            &cue_track,
            BindMediaKind::Lyric,
            true,
            Some(&db),
        )
        .unwrap();
        assert_eq!(
            PathBuf::from(&res_cue.bound_path),
            root.join("02 - Intro.lrc")
        );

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
