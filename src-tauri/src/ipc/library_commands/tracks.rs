use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use tauri::{Emitter, State};

use crate::audio::{AudioEngine, ReplayGainInfo};
use crate::ipc::{AppAudioState, PlayerSnapshot};
use crate::library::cover_cache::{gc_orphan_cover_cache, resolve_cover_url, CoverSizeTier};
use crate::library::models::{MonitoredFolder, RecentTrack, Track};
use crate::library::scanner::scan_directory;
use crate::locale::format_i18n;

#[tauri::command]
pub async fn get_library_tracks(state: State<'_, AppAudioState>) -> Result<Vec<Track>, String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || db.get_all_tracks().map_err(|e| e.to_string()))
        .await
        .map_err(|e| format!("读取曲库列表任务调度失败: {e}"))?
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

#[tauri::command]
pub async fn toggle_track_favorite(
    track_id: i64,
    state: State<'_, AppAudioState>,
) -> Result<bool, String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.toggle_favorite(track_id).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("切换收藏任务调度失败: {e}"))?
}

#[tauri::command]
pub async fn batch_set_tracks_favorite(
    track_ids: Vec<i64>,
    is_favorite: bool,
    state: State<'_, AppAudioState>,
) -> Result<usize, String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.batch_set_favorites(&track_ids, is_favorite)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("批量收藏任务调度失败: {e}"))?
}

/// 解析曲目封面并生成内容寻址 `rondo-cover` 协议 URL；
/// 优先级：手动绑定封面 -> 音频内嵌封面 -> 非 CUE 同级同名封面文件。
#[tauri::command]
pub async fn extract_track_cover(
    track_id: i64,
    size: Option<String>,
    state: State<'_, AppAudioState>,
) -> Result<Option<String>, String> {
    let db = state.db.clone();
    let cache_dir = state.app_paths.covers_cache_dir();
    let tier = CoverSizeTier::from_opt_str(size.as_deref());
    tauri::async_runtime::spawn_blocking(move || {
        resolve_cover_url(&db, &cache_dir, track_id, tier)
    })
    .await
    .map_err(|e| format!("提取封面任务调度失败: {e}"))?
}

/// 将曲库曲目加载至音频引擎（配置 CUE 分轨边界并可选恢复断点位置与自动起播）；
/// `replay_gain` 须由调用方在获取 `engine.lock()` 前完成磁盘读取，避免持锁解析标签阻塞 60fps 推流线程。
pub fn load_library_track_into_engine(
    eng: &mut AudioEngine,
    track: &Track,
    replay_gain: Option<ReplayGainInfo>,
    initial_position_ms: Option<u32>,
    auto_play: bool,
) -> Result<PlayerSnapshot, String> {
    eng.load_file_with_replay_gain(&track.file_path, replay_gain)
        .map_err(|e| e.to_string())?;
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
/// 若在并发切歌期间被更新的请求序号超越，则返回 `Ok(None)` 并跳过引擎覆盖。
#[tauri::command]
pub async fn play_library_track(
    track_id: i64,
    request_seq: Option<u64>,
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
) -> Result<Option<PlayerSnapshot>, String> {
    let db = state.db.clone();
    let engine = state.engine.clone();
    let config_mgr = state.config_mgr.clone();
    let win_integration = state.win_integration.clone();
    let stream_mgr = state.stream_mgr.clone();
    let play_request_seq = state.play_request_seq.clone();

    let my_seq = match request_seq {
        Some(seq) if seq > 0 => {
            let prev = play_request_seq.fetch_max(seq, Ordering::AcqRel);
            if prev > seq {
                return Ok(None);
            }
            seq
        }
        _ => play_request_seq.fetch_add(1, Ordering::AcqRel).saturating_add(1),
    };

    tauri::async_runtime::spawn_blocking(move || {
        if play_request_seq.load(Ordering::Acquire) > my_seq {
            return Ok(None);
        }

        let track_opt = db.get_track_by_id(track_id).map_err(|e| e.to_string())?;
        let track = track_opt.ok_or_else(|| format_i18n("libraryTrackNotFound"))?;

        if play_request_seq.load(Ordering::Acquire) > my_seq {
            return Ok(None);
        }

        let replay_gain = crate::library::metadata::read_replay_gain_info(Path::new(&track.file_path));

        let snapshot = {
            let mut eng = engine.lock();
            if play_request_seq.load(Ordering::Acquire) > my_seq {
                return Ok(None);
            }
            load_library_track_into_engine(&mut eng, &track, replay_gain, None, true)?
        };
        stream_mgr.wake();

        if play_request_seq.load(Ordering::Acquire) > my_seq {
            return Ok(None);
        }

        config_mgr.update_fast(|cfg| {
            if cfg.playback.last_track_id != Some(track.id) {
                cfg.playback.last_track_id = Some(track.id);
                true
            } else {
                false
            }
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

        Ok(Some(snapshot))
    })
    .await
    .map_err(|e| format!("播放曲库曲目任务调度失败: {e}"))?
}

#[tauri::command]
pub async fn get_recent_tracks(
    limit: Option<usize>,
    state: State<'_, AppAudioState>,
) -> Result<Vec<RecentTrack>, String> {
    let db = state.db.clone();
    let max_items = limit.unwrap_or(200);
    tauri::async_runtime::spawn_blocking(move || {
        db.get_recent_tracks(max_items).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("读取最近播放任务调度失败: {e}"))?
}

#[tauri::command]
pub async fn remove_recent_tracks(
    track_ids: Vec<i64>,
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
) -> Result<usize, String> {
    let db = state.db.clone();
    let removed = tauri::async_runtime::spawn_blocking(move || {
        db.remove_recent_tracks(&track_ids)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("移除最近播放任务调度失败: {e}"))??;
    let _ = app.emit("library://recent-updated", 0i64);
    Ok(removed)
}

#[tauri::command]
pub async fn clear_recent_tracks(
    app: tauri::AppHandle,
    state: State<'_, AppAudioState>,
) -> Result<(), String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.clear_recent_tracks().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("清空最近播放任务调度失败: {e}"))??;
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

        {
            let mut eng = engine.lock();
            if !eng.gapless_enabled() {
                return Ok(false);
            }
            if eng.is_next_track_preloaded(track.id, &track.file_path, cue_bounds) {
                return Ok(true);
            }
        }

        let replay_gain =
            crate::library::metadata::read_replay_gain_info(Path::new(&track.file_path));

        let mut eng = engine.lock();
        eng.preload_next_track_with_replay_gain(
            track.id,
            &track.file_path,
            cue_bounds,
            replay_gain,
        )
        .map_err(|e| e.to_string())?;
        Ok(true)
    })
    .await
    .map_err(|e| format!("预加载下一曲任务调度失败: {e}"))?
}

#[tauri::command]
pub async fn get_monitored_folders(
    state: State<'_, AppAudioState>,
) -> Result<Vec<MonitoredFolder>, String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.get_monitored_folders().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("读取监控目录任务调度失败: {e}"))?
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
    let cache_dir = state.app_paths.covers_cache_dir();
    tauri::async_runtime::spawn_blocking(move || {
        let removed = db.clean_missing_tracks().map_err(|e| e.to_string())?;
        let _ = gc_orphan_cover_cache(&db, &cache_dir);
        Ok(removed)
    })
    .await
    .map_err(|e| format!("清理缺失曲目任务调度失败: {e}"))?
}

/// 获取曲目 64 段归一化波形包络：优先读取 SQLite 缓存，未命中时在阻塞线程池离线抽样解码并回写缓存。
#[tauri::command]
pub async fn get_track_waveform(
    track_id: i64,
    state: State<'_, AppAudioState>,
) -> Result<Vec<f32>, String> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Ok(Some(cached)) = db.get_track_waveform(track_id) {
            return Ok(cached);
        }

        let track_opt = db.get_track_by_id(track_id).map_err(|e| e.to_string())?;
        let track = track_opt.ok_or_else(|| format_i18n("libraryTrackNotFound"))?;

        let file_path = track.file_path.clone();
        let start_ms = track.cue_start_ms.unwrap_or(0);
        let end_ms = track.cue_end_ms.unwrap_or(0);

        let peaks = crate::audio::extract_waveform_peaks(&file_path, start_ms, end_ms, 64)
            .map_err(|e| e.to_string())?;

        if let Err(e) = db.save_track_waveform(track_id, &peaks) {
            tracing::warn!("缓存曲目 {} 波形包络失败: {}", track_id, e);
        }

        Ok(peaks)
    })
    .await
    .map_err(|e| format!("波形提取任务调度失败: {e}"))?
}

/// 获取曲目 80ms 分辨率人声活跃概率曲线（`0..=255`）。
/// 优先读 SQLite 缓存；未命中时在后台低冲突串行解码并推理，快速切歌时自动跳过已被淘汰的旧请求。
#[tauri::command]
pub async fn get_track_vocal_curve(
    app: tauri::AppHandle,
    track_id: i64,
    state: State<'_, AppAudioState>,
) -> Result<Option<crate::vocal_vad::VocalCurveDto>, String> {
    use std::sync::atomic::Ordering;

    let db = state.db.clone();
    let seq_counter = state.vocal_curve_seq.clone();
    let my_seq = seq_counter.fetch_add(1, Ordering::Relaxed) + 1;

    tauri::async_runtime::spawn_blocking(move || {
        if let Ok(Some((frame_ms, probs_u8))) = db.get_track_vocal_curve(track_id) {
            return Ok(Some(crate::vocal_vad::VocalCurveDto {
                track_id,
                frame_ms,
                probs_u8,
            }));
        }

        // 若等待期间已切换至更新的曲目，直接放弃旧任务避免浪费 CPU
        if seq_counter.load(Ordering::Relaxed) != my_seq {
            return Ok(None);
        }

        let track_opt = db.get_track_by_id(track_id).map_err(|e| e.to_string())?;
        let track = track_opt.ok_or_else(|| format_i18n("libraryTrackNotFound"))?;
        let file_path = track.file_path.clone();
        let start_ms = track.cue_start_ms.unwrap_or(0);
        let end_ms = track.cue_end_ms.unwrap_or(0);

        if seq_counter.load(Ordering::Relaxed) != my_seq {
            return Ok(None);
        }

        let probs_u8 = crate::vocal_vad::analyze_track_vocal_curve(&file_path, start_ms, end_ms)?;
        let frame_ms = crate::vocal_vad::VOCAL_FRAME_MS;

        if let Err(e) = db.save_track_vocal_curve(track_id, frame_ms, &probs_u8) {
            tracing::warn!("缓存曲目 {} 人声曲线失败: {}", track_id, e);
        }

        let _ = app.emit("library://vocal-curve-ready", track_id);
        Ok(Some(crate::vocal_vad::VocalCurveDto {
            track_id,
            frame_ms,
            probs_u8,
        }))
    })
    .await
    .map_err(|e| format!("人声曲线分析任务调度失败: {e}"))?
}
