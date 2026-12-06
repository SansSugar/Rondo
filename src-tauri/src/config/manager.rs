use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::Arc;
use std::time::Duration;
use parking_lot::Mutex;

use super::schema::{
    default_queue_context_name, AppConfig, PlaybackQueueFile, PlaybackSessionConfig,
    PlaybackSessionPatch,
};

static TMP_FILE_SEQ: AtomicU64 = AtomicU64::new(0);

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
/// 采用防抖异步落盘（常规 200ms / 进度心跳 1500ms）与临时文件 rename 原子写入。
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

    fn load_from_disk(path: &Path) -> AppConfig {
        match fs::read_to_string(path) {
            Ok(raw) => match serde_json::from_str::<AppConfig>(&raw) {
                Ok(mut cfg) => {
                    cfg.sanitize();
                    cfg
                }
                Err(err) => {
                    tracing::warn!("解析 {} 失败，回退默认配置: {err}", path.display());
                    AppConfig::default()
                }
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => AppConfig::default(),
            Err(err) => {
                tracing::warn!("读取 {} 失败，回退默认配置: {err}", path.display());
                AppConfig::default()
            }
        }
    }

    fn load_queue_from_disk(path: &Path) -> Option<PlaybackQueueFile> {
        match fs::read_to_string(path) {
            Ok(raw) => match serde_json::from_str::<PlaybackQueueFile>(&raw) {
                Ok(q) => Some(q),
                Err(err) => {
                    tracing::warn!("解析 {} 失败，忽略异常队列缓存: {err}", path.display());
                    None
                }
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(err) => {
                tracing::warn!("读取 {} 失败，忽略异常队列缓存: {err}", path.display());
                None
            }
        }
    }

    fn write_bytes_atomic(path: &Path, tmp_prefix: &str, bytes: &[u8]) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
        }
        let seq = TMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp_name = format!("{tmp_prefix}.{}.{}.tmp", std::process::id(), seq);
        let tmp_path = path.with_file_name(tmp_name);

        let write_res = (|| -> Result<(), String> {
            let mut file = fs::File::create(&tmp_path)
                .map_err(|e| format!("创建临时配置失败: {e}"))?;
            file.write_all(bytes)
                .map_err(|e| format!("写入临时配置失败: {e}"))?;
            file.sync_all()
                .map_err(|e| format!("刷新临时配置磁盘缓存失败: {e}"))?;
            drop(file);
            fs::rename(&tmp_path, path)
                .map_err(|e| format!("替换配置文件失败: {e}"))?;
            Ok(())
        })();

        if write_res.is_err() {
            let _ = fs::remove_file(&tmp_path);
        }
        write_res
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
    /// 若回调中写入了队列字段，会自动分流存储至独立队列状态并保持 `core` 轻量化。
    pub fn update<F: FnOnce(&mut AppConfig)>(&self, updater: F) -> AppConfig {
        let (next, any_changed) = {
            let mut guard = self.state.lock();
            let before = guard.core.clone();
            updater(&mut guard.core);

            let touched_queue = !guard.core.playback.queue_track_ids.is_empty()
                || !guard.core.playback.unshuffled_queue_track_ids.is_empty();
            let mut queue_changed = false;
            if touched_queue {
                let mut next_q = PlaybackQueueFile {
                    queue_track_ids: std::mem::take(&mut guard.core.playback.queue_track_ids),
                    unshuffled_queue_track_ids: std::mem::take(
                        &mut guard.core.playback.unshuffled_queue_track_ids,
                    ),
                };
                next_q.sanitize();
                if next_q != guard.queue {
                    guard.queue = next_q;
                    guard.queue_revision = guard.queue_revision.wrapping_add(1);
                    queue_changed = true;
                }
            }

            guard.core.sanitize();
            let cfg_changed = guard.core != before;
            if cfg_changed {
                guard.config_revision = guard.config_revision.wrapping_add(1);
            }
            (guard.core.clone(), cfg_changed || queue_changed)
        };
        if any_changed {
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

    /// 强制刷盘当前脏配置，最多等待写线程 500ms；写线程已退出时降级为当前线程同步写入。
    pub fn flush(&self) {
        let (ack_tx, ack_rx) = mpsc::channel();
        if self.tx.send(ConfigMsg::Flush(ack_tx)).is_ok() {
            let _ = ack_rx.recv_timeout(Duration::from_millis(500));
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

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::schema::DEFAULT_DOCK_BUTTON_ORDER;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_config_path(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        std::env::temp_dir()
            .join(format!("rondo_test_{name}_{nanos}"))
            .join("config.json")
    }

    #[test]
    fn test_legacy_volume_only_config_compat() {
        let path = temp_config_path("legacy_volume");
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(&path, r#"{"volume": 0.42}"#).unwrap();

        let mgr = ConfigManager::new(path.clone());
        let cfg = mgr.snapshot();
        assert!((cfg.volume - 0.42).abs() < 1e-6);
        assert!(!cfg.muted);
        assert_eq!(cfg.settings.audio_backend, "WASAPI_Shared");
        assert_eq!(cfg.settings.buffer_latency_ms, 50);
        assert_eq!(cfg.settings.theme_mode, "system");
        assert_eq!(cfg.eq.active_preset, "Flat");
        assert_eq!(cfg.playback.play_mode, "repeat-all");
        assert_eq!(cfg.dock_button_order.len(), DEFAULT_DOCK_BUTTON_ORDER.len());

        if let Some(parent) = path.parent() {
            let _ = fs::remove_dir_all(parent);
        }
    }

    #[test]
    fn test_config_save_flush_and_reload() {
        let path = temp_config_path("save_reload");
        {
            let mgr = ConfigManager::new(path.clone());
            assert!((mgr.volume() - 1.0).abs() < 1e-6);
            assert!(!mgr.is_muted());
            mgr.schedule_save_volume_state(0.35, true);
            mgr.flush();
        }

        let mgr2 = ConfigManager::new(path.clone());
        assert!((mgr2.volume() - 0.35).abs() < 1e-6);
        assert!(mgr2.is_muted());

        if let Some(parent) = path.parent() {
            let _ = fs::remove_dir_all(parent);
        }
    }

    #[test]
    fn test_config_full_save_flush_and_reload() {
        let path = temp_config_path("full_reload");
        {
            let mgr = ConfigManager::new(path.clone());
            mgr.update(|cfg| {
                cfg.volume = 0.68;
                cfg.settings.audio_backend = "DirectSound".to_string();
                cfg.settings.audio_device_id = Some("dsound:00112233445566778899aabbccddeeff".to_string());
                cfg.settings.buffer_latency_ms = 120;
                cfg.settings.taskbar_lyric_font_size = 17;
                cfg.settings.desktop_lyric_font_size = 24;
                cfg.settings.lyric_locked = true;
                cfg.eq.enabled = false;
                cfg.eq.replay_gain_enabled = true;
                cfg.eq.active_preset = "Custom".to_string();
                cfg.eq.bands[0] = 3.5;
                cfg.eq.custom_bands[0] = 3.5;
                cfg.playback.last_track_id = Some(42);
                cfg.playback.last_position_ms = 123456;
                cfg.playback.queue_track_ids = vec![41, 42, 43];
                cfg.playback.queue_context_name = "夜听歌单".to_string();
                cfg.playback.play_mode = "shuffle".to_string();
                cfg.dock_button_order = vec![
                    "settings".to_string(),
                    "playback".to_string(),
                    "mode".to_string(),
                    "favorite".to_string(),
                    "volume".to_string(),
                    "eq".to_string(),
                    "library".to_string(),
                    "desktop-lyric".to_string(),
                    "more".to_string(),
                ];
            });
            mgr.flush();
        }

        let mgr2 = ConfigManager::new(path.clone());
        let loaded = mgr2.snapshot();
        assert!((loaded.volume - 0.68).abs() < 1e-6);
        assert_eq!(loaded.settings.audio_backend, "DirectSound");
        assert_eq!(
            loaded.settings.audio_device_id.as_deref(),
            Some("dsound:00112233445566778899aabbccddeeff")
        );
        assert_eq!(loaded.settings.buffer_latency_ms, 120);
        assert_eq!(loaded.settings.taskbar_lyric_font_size, 17);
        assert_eq!(loaded.settings.desktop_lyric_font_size, 24);
        assert!(loaded.settings.lyric_locked);
        assert!(!loaded.eq.enabled);
        assert!(loaded.eq.replay_gain_enabled);
        assert_eq!(loaded.eq.active_preset, "Custom");
        assert!((loaded.eq.bands[0] - 3.5).abs() < 1e-6);
        assert!((loaded.eq.custom_bands[0] - 3.5).abs() < 1e-6);
        assert_eq!(loaded.playback.last_track_id, Some(42));
        assert_eq!(loaded.playback.last_position_ms, 123456);
        assert_eq!(loaded.playback.queue_track_ids, vec![41, 42, 43]);
        assert_eq!(loaded.playback.queue_context_name, "夜听歌单");
        assert_eq!(loaded.playback.play_mode, "shuffle");
        assert_eq!(loaded.dock_button_order[0], "settings");

        if let Some(parent) = path.parent() {
            let _ = fs::remove_dir_all(parent);
        }
    }

    #[test]
    fn test_concurrent_update_and_immediate_flush_preserves_latest() {
        let path = temp_config_path("concurrent_flush");
        let mgr = Arc::new(ConfigManager::new(path.clone()));

        let handles: Vec<_> = (0..8)
            .map(|worker| {
                let mgr_ref = mgr.clone();
                std::thread::spawn(move || {
                    for step in 1..=20 {
                        let vol = ((worker * 20 + step) as f32) / 160.0;
                        mgr_ref.schedule_save_volume(vol);
                        if step % 5 == 0 {
                            mgr_ref.flush();
                        }
                    }
                })
            })
            .collect();

        for h in handles {
            h.join().unwrap();
        }
        mgr.schedule_save_volume(0.77);
        mgr.flush();

        let mgr2 = ConfigManager::new(path.clone());
        assert!((mgr2.volume() - 0.77).abs() < 1e-6);

        if let Some(parent) = path.parent() {
            let _ = fs::remove_dir_all(parent);
        }
    }

    #[test]
    fn test_legacy_config_migrates_queue_to_separate_file() {
        let path = temp_config_path("migrate_queue");
        let dir = path.parent().unwrap().to_path_buf();
        fs::create_dir_all(&dir).unwrap();

        let legacy_json = serde_json::json!({
            "volume": 0.55,
            "playback": {
                "lastTrackId": 10,
                "lastPositionMs": 5000,
                "queueTrackIds": [10, 20, 0, -1, 30],
                "unshuffledQueueTrackIds": [30, 10, 20],
                "queueContextName": "测试列表",
                "playMode": "shuffle"
            }
        });
        fs::write(&path, serde_json::to_string_pretty(&legacy_json).unwrap()).unwrap();

        let mgr = ConfigManager::new(path.clone());
        let snap = mgr.snapshot();
        assert_eq!(snap.playback.queue_track_ids, vec![10, 20, 30]);
        assert_eq!(snap.playback.unshuffled_queue_track_ids, vec![30, 10, 20]);
        assert!(mgr.snapshot_core().playback.queue_track_ids.is_empty());

        mgr.flush();

        let queue_path = dir.join("playback_queue.json");
        assert!(queue_path.is_file());
        let slim_cfg: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(
            slim_cfg["playback"]["queueTrackIds"],
            serde_json::json!([])
        );
        assert_eq!(
            slim_cfg["playback"]["unshuffledQueueTrackIds"],
            serde_json::json!([])
        );

        let mgr_reloaded = ConfigManager::new(path.clone());
        let snap2 = mgr_reloaded.snapshot();
        assert_eq!(snap2.playback.queue_track_ids, vec![10, 20, 30]);
        assert_eq!(snap2.playback.unshuffled_queue_track_ids, vec![30, 10, 20]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_update_fast_skips_disk_when_unchanged_and_separates_queue_io() {
        let path = temp_config_path("fast_io_split");
        let dir = path.parent().unwrap().to_path_buf();
        let queue_path = dir.join("playback_queue.json");

        let mgr = ConfigManager::new(path.clone());
        let (session, broadcast) = mgr.update_playback_session(PlaybackSessionPatch {
            queue_track_ids: Some(vec![101, 102]),
            unshuffled_queue_track_ids: Some(vec![102, 101]),
            play_mode: Some("repeat-one".to_string()),
            ..Default::default()
        });
        assert_eq!(session.queue_track_ids, vec![101, 102]);
        assert!(broadcast.is_some());
        mgr.flush();
        assert!(path.is_file());
        assert!(queue_path.is_file());

        // 删除队列文件作为探针：若后续仅改音量/进度不触碰队列，playback_queue.json 不应被重写
        fs::remove_file(&queue_path).unwrap();

        mgr.update_fast(|_| false);
        mgr.flush();
        assert!(!queue_path.exists());

        mgr.update_fast_lazy(|cfg| {
            cfg.playback.last_track_id = Some(101);
            cfg.playback.last_position_ms = 42_000;
            true
        });
        mgr.schedule_save_volume(0.62);
        mgr.flush();
        assert!(!queue_path.exists());

        let reloaded = ConfigManager::new(path.clone()).snapshot();
        assert!((reloaded.volume - 0.62).abs() < 1e-6);
        assert_eq!(reloaded.playback.last_track_id, Some(101));
        assert_eq!(reloaded.playback.last_position_ms, 42_000);

        let _ = fs::remove_dir_all(&dir);
    }
}
