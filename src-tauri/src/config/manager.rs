use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Sender};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use parking_lot::Mutex;

use crate::library::fs_utils;

use super::schema::{
    default_queue_context_name, AppConfig, PlaybackQueueFile, PlaybackSessionConfig,
    PlaybackSessionPatch,
};

struct ConfigState {
    core: AppConfig,
    queue: PlaybackQueueFile,
    config_revision: u64,
    queue_revision: u64,
}

enum ConfigMsg {
    MarkDirty,
    MarkDirtyLazy,
    Flush(mpsc::Sender<()>),
}

/// 便携化配置管理器（对应 `./data/config.json` 与独立的 `./data/playback_queue.json`），
/// 采用防抖异步落盘（常规 200ms / 进度心跳 1500ms）与带重试的临时文件 rename 原子写入。
pub struct ConfigManager {
    config_path: PathBuf,
    queue_path: PathBuf,
    state: Arc<Mutex<ConfigState>>,
    tx: Sender<ConfigMsg>,
}

impl ConfigManager {
    fn queue_path_for(config_path: &Path) -> PathBuf {
        config_path.with_file_name("playback_queue.json")
    }

    /// 加载磁盘配置（自动从旧版 `config.json` 迁移大体积播放队列至 `playback_queue.json`）并启动后台防抖写盘线程。
    pub fn new(config_path: PathBuf) -> Self {
        let queue_path = Self::queue_path_for(&config_path);
        let mut core = Self::load_from_disk(&config_path);
        let mut legacy_queue = PlaybackQueueFile {
            queue_track_ids: std::mem::take(&mut core.playback.queue_track_ids),
            unshuffled_queue_track_ids: std::mem::take(&mut core.playback.unshuffled_queue_track_ids),
        };
        legacy_queue.sanitize();

        let (queue, migrated_from_legacy) = match Self::load_queue_from_disk(&queue_path) {
            Some(mut q) => {
                q.sanitize();
                (q, false)
            }
            None if !legacy_queue.is_empty() => (legacy_queue, true),
            None => (PlaybackQueueFile::default(), false),
        };

        let initial_rev = if migrated_from_legacy { 1 } else { 0 };
        let state = Arc::new(Mutex::new(ConfigState {
            core,
            queue,
            config_revision: initial_rev,
            queue_revision: initial_rev,
        }));
        let (tx, rx) = mpsc::channel::<ConfigMsg>();

        let path_for_thread = config_path.clone();
        let queue_path_for_thread = queue_path.clone();
        let state_for_thread = state.clone();

        std::thread::Builder::new()
            .name("rondo-config-writer".to_string())
            .spawn(move || {
                const MAX_AUTO_RETRIES: u32 = 5;
                const NORMAL_DEBOUNCE: Duration = Duration::from_millis(200);
                const LAZY_DEBOUNCE: Duration = Duration::from_millis(1500);
                let mut persisted_config_rev = 0u64;
                let mut persisted_queue_rev = 0u64;
                let mut consecutive_failures = 0u32;
                let mut pending_deadline: Option<std::time::Instant> = None;

                let persist_if_needed = |persisted_cfg: &mut u64,
                                         persisted_q: &mut u64,
                                         failures: &mut u32,
                                         is_flush: bool| {
                    let (pending_cfg, pending_q) = {
                        let guard = state_for_thread.lock();
                        let cfg_opt = if guard.config_revision != *persisted_cfg {
                            Some((guard.core.clone(), guard.config_revision))
                        } else {
                            None
                        };
                        let q_opt = if guard.queue_revision != *persisted_q {
                            Some((guard.queue.clone(), guard.queue_revision))
                        } else {
                            None
                        };
                        (cfg_opt, q_opt)
                    };

                    let mut any_err = false;
                    if let Some((snapshot, rev)) = pending_cfg {
                        match Self::write_to_disk(&path_for_thread, &snapshot) {
                            Ok(()) => {
                                *persisted_cfg = rev;
                            }
                            Err(err) => {
                                any_err = true;
                                if is_flush {
                                    tracing::warn!("退出刷盘 config.json 失败: {err}");
                                } else {
                                    tracing::warn!("防抖保存 config.json 失败: {err}");
                                }
                            }
                        }
                    }
                    if let Some((q_snapshot, q_rev)) = pending_q {
                        match Self::write_queue_to_disk(&queue_path_for_thread, &q_snapshot) {
                            Ok(()) => {
                                *persisted_q = q_rev;
                            }
                            Err(err) => {
                                any_err = true;
                                if is_flush {
                                    tracing::warn!("退出刷盘 playback_queue.json 失败: {err}");
                                } else {
                                    tracing::warn!("防抖保存 playback_queue.json 失败: {err}");
                                }
                            }
                        }
                    }

                    if any_err {
                        *failures = failures.saturating_add(1);
                    } else {
                        *failures = 0;
                    }
                };

                loop {
                    let has_unpersisted = {
                        let guard = state_for_thread.lock();
                        guard.config_revision != persisted_config_rev
                            || guard.queue_revision != persisted_queue_rev
                    };

                    let recv_res = if has_unpersisted && consecutive_failures == 0 {
                        let now = std::time::Instant::now();
                        let deadline = pending_deadline.get_or_insert_with(|| now + NORMAL_DEBOUNCE);
                        let wait = deadline.saturating_duration_since(now);
                        if wait.is_zero() {
                            Err(mpsc::RecvTimeoutError::Timeout)
                        } else {
                            rx.recv_timeout(wait)
                        }
                    } else if has_unpersisted && consecutive_failures < MAX_AUTO_RETRIES {
                        rx.recv_timeout(Duration::from_millis(1000))
                    } else {
                        pending_deadline = None;
                        rx.recv().map_err(|_| mpsc::RecvTimeoutError::Disconnected)
                    };

                    match recv_res {
                        Ok(ConfigMsg::MarkDirty) => {
                            consecutive_failures = 0;
                            let target = std::time::Instant::now() + NORMAL_DEBOUNCE;
                            pending_deadline = Some(match pending_deadline {
                                Some(existing) => existing.min(target),
                                None => target,
                            });
                        }
                        Ok(ConfigMsg::MarkDirtyLazy) => {
                            consecutive_failures = 0;
                            if pending_deadline.is_none() {
                                pending_deadline = Some(std::time::Instant::now() + LAZY_DEBOUNCE);
                            }
                        }
                        Ok(ConfigMsg::Flush(ack)) => {
                            pending_deadline = None;
                            persist_if_needed(
                                &mut persisted_config_rev,
                                &mut persisted_queue_rev,
                                &mut consecutive_failures,
                                true,
                            );
                            let _ = ack.send(());
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            pending_deadline = None;
                            persist_if_needed(
                                &mut persisted_config_rev,
                                &mut persisted_queue_rev,
                                &mut consecutive_failures,
                                false,
                            );
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => {
                            persist_if_needed(
                                &mut persisted_config_rev,
                                &mut persisted_queue_rev,
                                &mut consecutive_failures,
                                true,
                            );
                            break;
                        }
                    }
                }
            })
            .expect("failed to spawn config writer thread");

        if migrated_from_legacy {
            let _ = tx.send(ConfigMsg::MarkDirty);
        }

        Self {
            config_path,
            queue_path,
            state,
            tx,
        }
    }

    /// 配置文件解析或读取失败时，为现有损坏文件保留带时间戳的 `.bak.<ts>` 备份，避免后续自动写盘静默抹除用户原配置。
    fn backup_corrupted_file(path: &Path) {
        if !path.is_file() {
            return;
        }
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let file_name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("config.json");
        let backup_path = path.with_file_name(format!("{file_name}.bak.{ts}"));
        match fs::copy(path, &backup_path) {
            Ok(_) => {
                tracing::warn!(
                    "已将异常配置文件备份至 {}，防止默认配置回写覆盖现场",
                    backup_path.display()
                );
            }
            Err(err) => {
                tracing::warn!(
                    "备份异常配置文件 {} 失败: {err}",
                    path.display()
                );
            }
        }
    }

    fn read_to_string_with_retry(path: &Path) -> std::io::Result<String> {
        const BACKOFF_MS: [u64; 3] = [20, 50, 100];
        let mut attempt = 0usize;
        loop {
            match fs::read_to_string(path) {
                Ok(content) => return Ok(content),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Err(err),
                Err(_) if attempt < BACKOFF_MS.len() => {
                    std::thread::sleep(Duration::from_millis(BACKOFF_MS[attempt]));
                    attempt += 1;
                }
                Err(err) => return Err(err),
            }
        }
    }

    fn load_from_disk(path: &Path) -> AppConfig {
        match Self::read_to_string_with_retry(path) {
            Ok(raw) => match serde_json::from_str::<AppConfig>(&raw) {
                Ok(mut cfg) => {
                    cfg.sanitize();
                    cfg
                }
                Err(err) => {
                    tracing::warn!("解析 {} 失败，回退默认配置: {err}", path.display());
                    Self::backup_corrupted_file(path);
                    AppConfig::default()
                }
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => AppConfig::default(),
            Err(err) => {
                tracing::warn!("读取 {} 失败，回退默认配置: {err}", path.display());
                Self::backup_corrupted_file(path);
                AppConfig::default()
            }
        }
    }

    fn load_queue_from_disk(path: &Path) -> Option<PlaybackQueueFile> {
        match Self::read_to_string_with_retry(path) {
            Ok(raw) => match serde_json::from_str::<PlaybackQueueFile>(&raw) {
                Ok(q) => Some(q),
                Err(err) => {
                    tracing::warn!("解析 {} 失败，忽略异常队列缓存: {err}", path.display());
                    Self::backup_corrupted_file(path);
                    None
                }
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(err) => {
                tracing::warn!("读取 {} 失败，忽略异常队列缓存: {err}", path.display());
                Self::backup_corrupted_file(path);
                None
            }
        }
    }

    fn write_bytes_atomic(path: &Path, tmp_prefix: &str, bytes: &[u8]) -> Result<(), String> {
        fs_utils::write_bytes_atomic(path, tmp_prefix, bytes, true)
            .map_err(|e| format!("原子写入配置文件失败: {e}"))
    }

    fn write_to_disk(path: &Path, cfg: &AppConfig) -> Result<(), String> {
        let json = serde_json::to_string_pretty(cfg)
            .map_err(|e| format!("序列化配置失败: {e}"))?;
        Self::write_bytes_atomic(path, "config", json.as_bytes())
    }

    fn write_queue_to_disk(path: &Path, queue: &PlaybackQueueFile) -> Result<(), String> {
        let json = serde_json::to_vec(queue)
            .map_err(|e| format!("序列化播放队列失败: {e}"))?;
        Self::write_bytes_atomic(path, "playback_queue", &json)
    }

    /// 获取完整应用配置快照（含已拆分的播放队列，供前端启动全量加载）。
    pub fn snapshot(&self) -> AppConfig {
        let guard = self.state.lock();
        let mut out = guard.core.clone();
        out.playback.queue_track_ids = guard.queue.queue_track_ids.clone();
        out.playback.unshuffled_queue_track_ids = guard.queue.unshuffled_queue_track_ids.clone();
        out
    }

    /// 获取轻量级核心配置快照（不含万级队列数组）。
    pub fn snapshot_core(&self) -> AppConfig {
        self.state.lock().core.clone()
    }

    /// 仅获取持久化播放队列与原始队列 ID 列表，供冷启动后台异步恢复队列使用。
    pub fn snapshot_playback_queue(&self) -> (Vec<i64>, Vec<i64>) {
        let guard = self.state.lock();
        (
            guard.queue.queue_track_ids.clone(),
            guard.queue.unshuffled_queue_track_ids.clone(),
        )
    }

    /// 原子修改核心配置并执行校验钳制；仅当实际发生变化时递增修订号并投递防抖落盘信号。
    /// 播放队列读写已独立拆盘，请统一通过 `update_playback_session` / `snapshot_playback_queue` 操作。
    pub fn update<F: FnOnce(&mut AppConfig)>(&self, updater: F) -> AppConfig {
        let (next, cfg_changed) = {
            let mut guard = self.state.lock();
            let before = guard.core.clone();
            updater(&mut guard.core);

            // 保持核心配置轻量化，防止外部回调意外写入队列数组污染 config.json
            guard.core.playback.queue_track_ids.clear();
            guard.core.playback.unshuffled_queue_track_ids.clear();

            guard.core.sanitize();
            let changed = guard.core != before;
            if changed {
                guard.config_revision = guard.config_revision.wrapping_add(1);
            }
            (guard.core.clone(), changed)
        };
        if cfg_changed {
            let _ = self.tx.send(ConfigMsg::MarkDirty);
        }
        next
    }

    /// 轻量原地更新：由调用方明确返回是否发生变化，避免全量 clone 与全量 `sanitize()`。
    pub fn update_fast<F: FnOnce(&mut AppConfig) -> bool>(&self, updater: F) {
        let changed = {
            let mut guard = self.state.lock();
            let modified = updater(&mut guard.core);
            if modified {
                guard.config_revision = guard.config_revision.wrapping_add(1);
            }
            modified
        };
        if changed {
            let _ = self.tx.send(ConfigMsg::MarkDirty);
        }
    }

    /// 低频懒防抖原地更新（1500ms 防抖），专供播放进度心跳写盘使用。
    pub fn update_fast_lazy<F: FnOnce(&mut AppConfig) -> bool>(&self, updater: F) {
        let changed = {
            let mut guard = self.state.lock();
            let modified = updater(&mut guard.core);
            if modified {
                guard.config_revision = guard.config_revision.wrapping_add(1);
            }
            modified
        };
        if changed {
            let _ = self.tx.send(ConfigMsg::MarkDirtyLazy);
        }
    }

    /// 分层更新播放会话（队列变更写入独立 `playback_queue.json`，轻量字段写入 `config.json`）。
    /// 当 `play_mode` 发生变化时返回 `Some(core_snapshot)` 供跨窗口广播。
    pub fn update_playback_session(
        &self,
        patch: PlaybackSessionPatch,
    ) -> (PlaybackSessionConfig, Option<AppConfig>) {
        let (session, broadcast_core, any_dirty) = {
            let mut guard = self.state.lock();
            let mut cfg_dirty = false;
            let mut queue_dirty = false;
            let mut mode_changed = false;

            if patch.clear_last_track.unwrap_or(false) {
                if guard.core.playback.last_track_id.is_some()
                    || guard.core.playback.last_position_ms != 0
                {
                    guard.core.playback.last_track_id = None;
                    guard.core.playback.last_position_ms = 0;
                    cfg_dirty = true;
                }
            } else if let Some(tid) = patch.last_track_id {
                let next_tid = if tid > 0 { Some(tid) } else { None };
                if guard.core.playback.last_track_id != next_tid {
                    guard.core.playback.last_track_id = next_tid;
                    if next_tid.is_none() {
                        guard.core.playback.last_position_ms = 0;
                    }
                    cfg_dirty = true;
                }
            }

            if let Some(pos) = patch.last_position_ms {
                let next_pos = if guard.core.playback.last_track_id.is_some() {
                    pos
                } else {
                    0
                };
                if guard.core.playback.last_position_ms != next_pos {
                    guard.core.playback.last_position_ms = next_pos;
                    cfg_dirty = true;
                }
            }

            if let Some(ctx_name) = patch.queue_context_name {
                let next_ctx = if ctx_name.trim().is_empty() {
                    default_queue_context_name()
                } else {
                    ctx_name
                };
                if guard.core.playback.queue_context_name != next_ctx {
                    guard.core.playback.queue_context_name = next_ctx;
                    cfg_dirty = true;
                }
            }

            if let Some(mode) = patch.play_mode {
                let normalized = PlaybackSessionConfig::sanitize_play_mode(&mode);
                if guard.core.playback.play_mode != normalized {
                    guard.core.playback.play_mode = normalized;
                    cfg_dirty = true;
                    mode_changed = true;
                }
            }

            if let Some(mut ids) = patch.queue_track_ids {
                ids.retain(|&id| id > 0);
                if guard.queue.queue_track_ids != ids {
                    guard.queue.queue_track_ids = ids;
                    queue_dirty = true;
                }
            }
            if let Some(mut ids) = patch.unshuffled_queue_track_ids {
                ids.retain(|&id| id > 0);
                if guard.queue.unshuffled_queue_track_ids != ids {
                    guard.queue.unshuffled_queue_track_ids = ids;
                    queue_dirty = true;
                }
            }

            if cfg_dirty {
                guard.config_revision = guard.config_revision.wrapping_add(1);
            }
            if queue_dirty {
                guard.queue_revision = guard.queue_revision.wrapping_add(1);
            }

            let mut session = guard.core.playback.clone();
            session.queue_track_ids = guard.queue.queue_track_ids.clone();
            session.unshuffled_queue_track_ids = guard.queue.unshuffled_queue_track_ids.clone();
            let broadcast = if mode_changed {
                Some(guard.core.clone())
            } else {
                None
            };
            (session, broadcast, cfg_dirty || queue_dirty)
        };

        if any_dirty {
            let _ = self.tx.send(ConfigMsg::MarkDirty);
        }
        (session, broadcast_core)
    }

    pub fn volume(&self) -> f32 {
        self.state.lock().core.volume
    }

    pub fn is_muted(&self) -> bool {
        self.state.lock().core.muted
    }

    /// 更新内存音量并投递 200ms 防抖写盘请求；入参自动经 `clamp_volume` 钳制。
    pub fn schedule_save_volume(&self, volume: f32) {
        let clamped = AppConfig::clamp_volume(volume);
        self.update_fast(|cfg| {
            if cfg.volume.to_bits() != clamped.to_bits() {
                cfg.volume = clamped;
                true
            } else {
                false
            }
        });
    }

    /// 更新内存静音状态并投递 200ms 防抖写盘请求。
    pub fn schedule_save_muted(&self, muted: bool) {
        self.update_fast(|cfg| {
            if cfg.muted != muted {
                cfg.muted = muted;
                true
            } else {
                false
            }
        });
    }

    /// 原子更新内存音量与静音状态并投递 200ms 防抖写盘请求。
    pub fn schedule_save_volume_state(&self, volume: f32, muted: bool) {
        let clamped = AppConfig::clamp_volume(volume);
        self.update_fast(|cfg| {
            let mut changed = false;
            if cfg.volume.to_bits() != clamped.to_bits() {
                cfg.volume = clamped;
                changed = true;
            }
            if cfg.muted != muted {
                cfg.muted = muted;
                changed = true;
            }
            changed
        });
    }

    /// 强制刷盘当前脏配置，最多等待写线程 2500ms（适配 U 盘/慢盘 sync_all 与杀软锁重试）；写线程已退出时降级为当前线程同步写入。
    pub fn flush(&self) {
        let (ack_tx, ack_rx) = mpsc::channel();
        if self.tx.send(ConfigMsg::Flush(ack_tx)).is_ok() {
            if ack_rx.recv_timeout(Duration::from_millis(2500)).is_err() {
                tracing::warn!("退出等待配置刷盘超时 (2500ms)");
            }
        } else {
            let (core, queue) = {
                let guard = self.state.lock();
                (guard.core.clone(), guard.queue.clone())
            };
            let _ = Self::write_to_disk(&self.config_path, &core);
            let _ = Self::write_queue_to_disk(&self.queue_path, &queue);
        }
    }
}
