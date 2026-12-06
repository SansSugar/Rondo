use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use serde::Serialize;
use tauri::{Emitter, Manager, State};

use crate::ipc::commands::AppAudioState;
use crate::library::models::Track;
use crate::locale::{format_i18n, LocaleTextsState};

use super::native_dialogs::run_file_open_dialog_on_sta_thread;

static TEMP_FILE_SEQ: AtomicU64 = AtomicU64::new(1);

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

pub(super) fn sanitize_filename_stem(raw: &str) -> String {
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

    let sync_enabled = state
        .config_mgr
        .snapshot_core()
        .settings
        .sync_bound_media_to_library;
    let db = state.db.clone();
    let engine = state.engine.clone();
    let win_integration = state.win_integration.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let res =
            resolve_and_sync_bound_file(&selected_path, &track, BindMediaKind::Cover, sync_enabled)?;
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
