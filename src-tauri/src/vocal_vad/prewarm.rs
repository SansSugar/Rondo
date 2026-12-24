use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use parking_lot::Mutex;
use tauri::Emitter;

use crate::config::ConfigManager;
use crate::library::db::LibraryDatabase;

use super::{analyze_track_vocal_curve_mode, VocalCurveDto, VOCAL_FRAME_MS};

/// 单轮队列慢速巡航最多预热的未缓存曲目数（滑动窗口随切歌自动前移，避免大曲库无休止占用）。
const MAX_PREWARM_TRACKS_PER_PASS: usize = 24;
/// 切歌后静默退让时间，避免与当前曲目解码、封面加载和首曲推理争抢 CPU。
const INITIAL_SETTLE_DELAY_MS: u64 = 3500;
/// 后台每算完一首新曲目后的冷却间隔，保持极低平均占空比（单核单线程 + 间隔休眠）。
const BETWEEN_TRACKS_COOLDOWN_MS: u64 = 3000;
/// 切歌取消检查步进，确保世代变更后 250ms 内立即让路退出。
const SLEEP_POLL_STEP_MS: u64 = 250;

/// 统一协调前台按需人声曲线推理与后台播放列表慢速巡航预热。
pub struct VocalCurveCoordinator {
    foreground_seq: AtomicU64,
    active_track_id: AtomicI64,
    prewarm_gen: AtomicU64,
    inflight: Arc<Mutex<HashSet<i64>>>,
}

impl Default for VocalCurveCoordinator {
    fn default() -> Self {
        Self::new()
    }
}

struct InflightGuard {
    set: Arc<Mutex<HashSet<i64>>>,
    tid: i64,
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        self.set.lock().remove(&self.tid);
    }
}

impl VocalCurveCoordinator {
    pub fn new() -> Self {
        Self {
            foreground_seq: AtomicU64::new(0),
            active_track_id: AtomicI64::new(0),
            prewarm_gen: AtomicU64::new(0),
            inflight: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    /// 前台按需获取曲目 40ms 双通道人声曲线：优先读 SQLite 缓存，未命中时双核并行推理并广播就绪。
    /// 同一曲目的多窗口并发请求自动去重，不踩踏正在计算的任务；切至新曲目时淘汰旧请求。
    pub fn fetch_or_compute_foreground(
        &self,
        app: &tauri::AppHandle,
        db: &LibraryDatabase,
        track_id: i64,
        not_found_err: impl FnOnce() -> String,
    ) -> Result<Option<VocalCurveDto>, String> {
        if let Ok(Some((frame_ms, probs_u8, flux_u8))) = db.get_track_vocal_curve(track_id) {
            return Ok(Some(VocalCurveDto {
                track_id,
                frame_ms,
                probs_u8,
                flux_u8,
            }));
        }

        let my_seq = {
            let mut guard = self.inflight.lock();
            if !guard.insert(track_id) {
                return Ok(None);
            }
            let prev_track = self.active_track_id.swap(track_id, Ordering::AcqRel);
            if prev_track != track_id {
                self.foreground_seq.fetch_add(1, Ordering::AcqRel) + 1
            } else {
                self.foreground_seq.load(Ordering::Acquire)
            }
        };

        let _guard = InflightGuard {
            set: Arc::clone(&self.inflight),
            tid: track_id,
        };

        if self.foreground_seq.load(Ordering::Acquire) != my_seq {
            return Ok(None);
        }

        let track = db
            .get_track_by_id(track_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(not_found_err)?;
        let start_ms = track.cue_start_ms.unwrap_or(0);
        let end_ms = track.cue_end_ms.unwrap_or(0);

        if self.foreground_seq.load(Ordering::Acquire) != my_seq {
            return Ok(None);
        }

        // 前台当前曲目采用双核并行推理，优先追求最短冷启动响应时间
        let (probs_u8, flux_u8) =
            analyze_track_vocal_curve_mode(&track.file_path, start_ms, end_ms, true)?;

        if let Err(e) = db.save_track_vocal_curve(track_id, VOCAL_FRAME_MS, &probs_u8, &flux_u8) {
            tracing::warn!("缓存曲目 {} 人声曲线失败: {}", track_id, e);
        }

        let _ = app.emit("library://vocal-curve-ready", track_id);
        Ok(Some(VocalCurveDto {
            track_id,
            frame_ms: VOCAL_FRAME_MS,
            probs_u8,
            flux_u8,
        }))
    }

    /// 触发一轮播放列表后向慢速巡航预热：从当前播放位置往后按顺序（单核单线程 + 3 秒冷却间隔）
    /// 悄悄补全尚未缓存的曲目；全局始终最多 1 条后台巡航任务，切歌时旧任务立即自动退出。
    pub fn schedule_queue_prewarm(
        self: &Arc<Self>,
        app: tauri::AppHandle,
        db: Arc<LibraryDatabase>,
        config_mgr: Arc<ConfigManager>,
        anchor_track_id: i64,
        priority_next_id: Option<i64>,
    ) {
        let my_gen = self.prewarm_gen.fetch_add(1, Ordering::AcqRel) + 1;
        let coord = Arc::clone(self);

        tauri::async_runtime::spawn_blocking(move || {
            if !coord.sleep_interruptible(INITIAL_SETTLE_DELAY_MS, my_gen) {
                return;
            }

            let candidates =
                collect_lookahead_candidates(&config_mgr, anchor_track_id, priority_next_id);
            if candidates.is_empty() {
                return;
            }

            let mut computed_count = 0usize;
            for tid in candidates {
                if computed_count >= MAX_PREWARM_TRACKS_PER_PASS {
                    break;
                }
                if coord.prewarm_gen.load(Ordering::Acquire) != my_gen {
                    return;
                }

                // 若前台正在抢算当前曲目，主动退让等待其结束
                while !coord.inflight.lock().is_empty() {
                    if !coord.sleep_interruptible(SLEEP_POLL_STEP_MS, my_gen) {
                        return;
                    }
                }

                if matches!(db.get_track_vocal_curve(tid), Ok(Some(_))) {
                    continue;
                }

                let track = match db.get_track_by_id(tid) {
                    Ok(Some(t)) if Path::new(&t.file_path).is_file() => t,
                    _ => continue,
                };

                {
                    let mut guard = coord.inflight.lock();
                    if !guard.insert(tid) {
                        continue;
                    }
                }
                let guard = InflightGuard {
                    set: Arc::clone(&coord.inflight),
                    tid,
                };

                // 二次确认缓存与世代，避免刚加锁前已被前台算完或刚切歌
                if coord.prewarm_gen.load(Ordering::Acquire) != my_gen
                    || matches!(db.get_track_vocal_curve(tid), Ok(Some(_)))
                {
                    drop(guard);
                    continue;
                }

                let start_ms = track.cue_start_ms.unwrap_or(0);
                let end_ms = track.cue_end_ms.unwrap_or(0);

                // 后台巡航采用单核串行推理，几乎零系统存在感
                if let Ok((probs_u8, flux_u8)) =
                    analyze_track_vocal_curve_mode(&track.file_path, start_ms, end_ms, false)
                {
                    if db
                        .save_track_vocal_curve(tid, VOCAL_FRAME_MS, &probs_u8, &flux_u8)
                        .is_ok()
                    {
                        let _ = app.emit("library://vocal-curve-ready", tid);
                        computed_count += 1;
                    }
                }
                drop(guard);

                if !coord.sleep_interruptible(BETWEEN_TRACKS_COOLDOWN_MS, my_gen) {
                    return;
                }
            }
        });
    }

    fn sleep_interruptible(&self, total_ms: u64, expected_gen: u64) -> bool {
        let mut remaining = total_ms;
        while remaining > 0 {
            if self.prewarm_gen.load(Ordering::Acquire) != expected_gen {
                return false;
            }
            let step = remaining.min(SLEEP_POLL_STEP_MS);
            std::thread::sleep(Duration::from_millis(step));
            remaining = remaining.saturating_sub(step);
        }
        self.prewarm_gen.load(Ordering::Acquire) == expected_gen
    }
}

/// 从当前播放列表按「优先下一曲 -> 当前位往后 -> 队列头部回绕」构造去重候选序列。
fn collect_lookahead_candidates(
    config_mgr: &ConfigManager,
    anchor_track_id: i64,
    priority_next_id: Option<i64>,
) -> Vec<i64> {
    let (queue_ids, _) = config_mgr.snapshot_playback_queue();
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    seen.insert(anchor_track_id);

    if let Some(next_id) = priority_next_id {
        if next_id > 0 && seen.insert(next_id) {
            out.push(next_id);
        }
    }

    if !queue_ids.is_empty() {
        let start_pos = queue_ids
            .iter()
            .position(|&id| id == anchor_track_id)
            .map(|idx| idx + 1)
            .unwrap_or(0);

        for &id in queue_ids[start_pos..]
            .iter()
            .chain(queue_ids[..start_pos].iter())
        {
            if id > 0 && seen.insert(id) {
                out.push(id);
            }
        }
    }

    out
}
