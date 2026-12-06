use std::path::Path;
use std::sync::atomic::Ordering;
use serde::Serialize;
use tauri::State;

use crate::config::AppConfig;
use crate::ipc::commands::{AppAudioState, PlayerSnapshot};
use crate::ipc::library_commands::load_lyrics_for_track;
use crate::ipc::taskbar_lyric::{LyricWindowManager, LyricWindowState};
use crate::library::cover_cache::{
    build_cover_protocol_url, prewarm_cover_hot_cache, resolve_cover_hash, CoverSizeTier,
};
use crate::library::db::LibraryDatabase;
use crate::library::lyrics::LyricLine;
use crate::library::models::Track;

/// 启动并行阶段预热的曲目首屏媒体（曲目元数据、封面协议 URL、解析后歌词与已缓存波形）。
#[derive(Clone, Debug)]
pub struct PrewarmedTrackMedia {
    pub track: Track,
    pub cover_url: Option<String>,
    pub lyrics: Vec<LyricLine>,
    pub waveform: Option<Vec<f32>>,
}

/// 主窗口冷启动单次原子引导包：一次性下发首屏渲染所需的全部状态，消除多轮串行 IPC 瀑布。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StartupBootstrap {
    pub config: AppConfig,
    pub snapshot: PlayerSnapshot,
    pub current_track: Option<Track>,
    pub cover_url: Option<String>,
    pub lyrics: Vec<LyricLine>,
    pub waveform: Option<Vec<f32>>,
    pub launch_tracks: Vec<Track>,
    pub lyric_window_state: LyricWindowState,
}

/// 独立播放队列 ID 快照，供首屏上屏后的后台异步队列恢复使用。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackQueueIds {
    pub queue_track_ids: Vec<i64>,
    pub unshuffled_queue_track_ids: Vec<i64>,
}

/// 在后台启动线程中预解析单曲封面（同时将大/小封面字节读入内存热缓存）、歌词与已缓存波形。
/// 波形仅查询 SQLite 缓存，未命中时不触发解码以免拖慢冷启动。
pub fn prewarm_track_media(
    db: &LibraryDatabase,
    cache_dir: &Path,
    track: Track,
) -> PrewarmedTrackMedia {
    let cover_url = match resolve_cover_hash(db, cache_dir, track.id, CoverSizeTier::Stage) {
        Ok(Some(hash)) => {
            prewarm_cover_hot_cache(cache_dir, &hash);
            Some(build_cover_protocol_url(&hash, CoverSizeTier::Stage))
        }
        _ => None,
    };
    let lyrics = load_lyrics_for_track(db, &track);
    let waveform = db.get_track_waveform(track.id).ok().flatten();

    PrewarmedTrackMedia {
        track,
        cover_url,
        lyrics,
        waveform,
    }
}

/// 主窗口冷启动首屏引导命令：优先零 IO 消费后端并行预热结果，并原子置位 `frontend_ready`。
#[tauri::command]
pub async fn get_startup_bootstrap(
    state: State<'_, AppAudioState>,
    lyric_mgr: State<'_, LyricWindowManager>,
) -> Result<StartupBootstrap, String> {
    state.frontend_ready.store(true, Ordering::Release);

    let config = state.config_mgr.snapshot_core();
    let launch_tracks = {
        let mut guard = state.pending_launch_tracks.lock();
        std::mem::take(&mut *guard)
    };
    let snapshot = {
        let eng = state.engine.lock();
        PlayerSnapshot {
            is_playing: eng.is_playing(),
            position_ms: eng.position_ms(),
            duration_ms: eng.duration_ms(),
            volume: eng.volume(),
            is_muted: eng.is_muted(),
            current_file: eng.current_file().map(|s| s.to_string()),
            ab_state: eng.ab_repeat_state(),
            track_id: eng.current_track_id(),
        }
    };
    let lyric_window_state = lyric_mgr.snapshot();

    let Some(active_track_id) = snapshot.track_id else {
        return Ok(StartupBootstrap {
            config,
            snapshot,
            current_track: None,
            cover_url: None,
            lyrics: Vec::new(),
            waveform: None,
            launch_tracks,
            lyric_window_state,
        });
    };

    // 若当前引擎曲目与启动并行预热曲目一致，直接零 IO 返回内存预热结果
    if let Some(prewarmed) = state.prewarmed_media.lock().take() {
        if prewarmed.track.id == active_track_id {
            return Ok(StartupBootstrap {
                config,
                snapshot,
                current_track: Some(prewarmed.track),
                cover_url: prewarmed.cover_url,
                lyrics: prewarmed.lyrics,
                waveform: prewarmed.waveform,
                launch_tracks,
                lyric_window_state,
            });
        }
    }

    // 若启动间隙收到外部实例转发导致曲目变化，或重载页面，按需补查单曲媒体
    let db = state.db.clone();
    let cache_dir = state.app_paths.covers_cache_dir();
    let resolved = tauri::async_runtime::spawn_blocking(move || {
        let track = db.get_track_by_id(active_track_id).ok().flatten()?;
        Some(prewarm_track_media(&db, &cache_dir, track))
    })
    .await
    .map_err(|e| format!("读取冷启动首屏媒体失败: {e}"))?;

    let (current_track, cover_url, lyrics, waveform) = match resolved {
        Some(media) => (Some(media.track), media.cover_url, media.lyrics, media.waveform),
        None => (None, None, Vec::new(), None),
    };

    Ok(StartupBootstrap {
        config,
        snapshot,
        current_track,
        cover_url,
        lyrics,
        waveform,
        launch_tracks,
        lyric_window_state,
    })
}

/// 单独读取持久化播放队列 ID 列表，供首屏渲染完成后在后台异步恢复队列。
#[tauri::command]
pub fn get_playback_queue_ids(state: State<'_, AppAudioState>) -> PlaybackQueueIds {
    let (queue_track_ids, unshuffled_queue_track_ids) = state.config_mgr.snapshot_playback_queue();
    PlaybackQueueIds {
        queue_track_ids,
        unshuffled_queue_track_ids,
    }
}
