use std::ffi::{CStr, CString};
use std::os::raw::c_char;
use std::ptr;
use std::time::{Duration, Instant};
use serde::{Deserialize, Serialize};

use super::dsp::{AbRepeatState, ReplayGainInfo, EQ_BAND_COUNT};
use super::engine::{AudioEngine, AudioError, PreloadedNextTrack};
use super::ffi::*;

const DEVICE_STOPPED_GRACE_MS: u64 = 150;
const DEVICE_CALLBACK_STALL_MS: u64 = 2500;
const DEVICE_POLL_GAP_RESET_MS: u64 = 500;
const DEVICE_RECOVERY_COOLDOWN_MS: u64 = 1000;

/// 枚举到的音频输出设备信息。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AudioOutputDevice {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

/// 底层音频输出实时运行状态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioOutputStatus {
    pub requested_backend: String,
    pub effective_backend: String,
    pub buffer_latency_ms: u32,
    pub actual_buffer_latency_ms: u32,
    pub exclusive_fallback: bool,
    pub requested_device_id: Option<String>,
    pub effective_device_id: Option<String>,
    pub effective_device_name: String,
    pub device_fallback: bool,
}

pub(super) fn normalize_device_id(device_id: Option<&str>) -> Option<String> {
    device_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn backend_family(backend_code: u32) -> &'static str {
    match backend_code {
        RONDO_BACKEND_DSOUND => "dsound",
        RONDO_BACKEND_WINMM => "winmm",
        _ => "wasapi",
    }
}

fn device_id_prefix(id: &str) -> &str {
    id.split(':').next().unwrap_or("")
}

fn c_buf_to_string(buf: &[c_char]) -> String {
    let bytes: Vec<u8> = buf
        .iter()
        .take_while(|&&c| c != 0)
        .map(|&c| c as u8)
        .collect();
    String::from_utf8_lossy(&bytes).into_owned()
}

fn c_ptr_to_string(ptr: *const c_char) -> String {
    if ptr.is_null() {
        return String::new();
    }
    unsafe { CStr::from_ptr(ptr) }
        .to_string_lossy()
        .into_owned()
}

/// 在独立工作线程中枚举指定驱动后端下的可用播放输出设备，隔离 Windows STA COM 环境。
pub fn enumerate_playback_devices(backend_type: u32) -> Vec<AudioOutputDevice> {
    std::thread::spawn(move || {
        let mut raw_list = vec![
            RondoPlaybackDeviceInfo {
                id: [0; 256],
                name: [0; 256],
                is_default: 0,
            };
            64
        ];
        let mut count: u32 = 0;
        let res = unsafe {
            rondo_enumerate_playback_devices(
                backend_type,
                raw_list.as_mut_ptr(),
                raw_list.len() as u32,
                &mut count,
            )
        };
        if res != MA_SUCCESS || count == 0 {
            return Vec::new();
        }
        let valid_count = (count as usize).min(raw_list.len());
        raw_list[..valid_count]
            .iter()
            .filter_map(|item| {
                let id = c_buf_to_string(&item.id);
                let name = c_buf_to_string(&item.name);
                if id.is_empty() || name.is_empty() {
                    None
                } else {
                    Some(AudioOutputDevice {
                        id,
                        name,
                        is_default: item.is_default != 0,
                    })
                }
            })
            .collect()
    })
    .join()
    .unwrap_or_default()
}

pub fn backend_str_to_code(backend: &str) -> u32 {
    match backend {
        "WASAPI_Shared" => RONDO_BACKEND_WASAPI_SHARED,
        "WASAPI_Exclusive" => RONDO_BACKEND_WASAPI_EXCLUSIVE,
        "DirectSound" => RONDO_BACKEND_DSOUND,
        "WinMM" => RONDO_BACKEND_WINMM,
        _ => RONDO_BACKEND_WASAPI_SHARED,
    }
}

pub fn backend_code_to_str(code: u32) -> &'static str {
    match code {
        RONDO_BACKEND_WASAPI_EXCLUSIVE => "WASAPI_Exclusive",
        RONDO_BACKEND_DSOUND => "DirectSound",
        RONDO_BACKEND_WINMM => "WinMM",
        RONDO_BACKEND_NULL => "Null",
        _ => "WASAPI_Shared",
    }
}

struct ReinitSnapshot {
    volume: f32,
    file: Option<String>,
    track_id: Option<i64>,
    cue: Option<(u64, Option<u64>)>,
    replay_gain: Option<ReplayGainInfo>,
    pos_ms: u32,
    ab: AbRepeatState,
    was_playing: bool,
    next: Option<PreloadedNextTrack>,
    session_id: u64,
    pending_gapless: Option<i64>,
}

impl AudioEngine {
    pub fn output_status(&self) -> AudioOutputStatus {
        if self.raw.is_null() {
            return AudioOutputStatus {
                requested_backend: backend_code_to_str(self.requested_backend).to_string(),
                effective_backend: "Null".to_string(),
                buffer_latency_ms: self.buffer_latency_ms,
                actual_buffer_latency_ms: self.buffer_latency_ms,
                exclusive_fallback: false,
                requested_device_id: self.requested_device_id.clone(),
                effective_device_id: None,
                effective_device_name: String::new(),
                device_fallback: false,
            };
        }
        let effective_code = unsafe { rondo_audio_engine_get_effective_backend(self.raw) };
        let exclusive_fallback = unsafe { rondo_audio_engine_did_exclusive_fallback(self.raw) != 0 };
        let latency = unsafe { rondo_audio_engine_get_buffer_latency_ms(self.raw) };
        let actual_latency = unsafe { rondo_audio_engine_get_actual_buffer_latency_ms(self.raw) };
        let effective_dev_raw =
            c_ptr_to_string(unsafe { rondo_audio_engine_get_effective_device_id(self.raw) });
        let effective_dev_id = normalize_device_id(Some(effective_dev_raw.as_str()));
        let effective_dev_name =
            c_ptr_to_string(unsafe { rondo_audio_engine_get_effective_device_name(self.raw) });
        let device_fallback = unsafe { rondo_audio_engine_did_device_fallback(self.raw) != 0 };

        AudioOutputStatus {
            requested_backend: backend_code_to_str(self.requested_backend).to_string(),
            effective_backend: backend_code_to_str(effective_code).to_string(),
            buffer_latency_ms: latency,
            actual_buffer_latency_ms: actual_latency,
            exclusive_fallback,
            requested_device_id: self.requested_device_id.clone(),
            effective_device_id: effective_dev_id,
            effective_device_name: effective_dev_name,
            device_fallback,
        }
    }

    fn spawn_create_engine(
        backend_type: u32,
        buffer_latency_ms: u32,
        gapless_enabled: bool,
        device_id: Option<String>,
    ) -> usize {
        let gapless_flag = if gapless_enabled { 1u32 } else { 0u32 };
        std::thread::spawn(move || {
            let dev_c_str = device_id.as_deref().and_then(|s| CString::new(s).ok());
            let dev_ptr = dev_c_str.as_ref().map_or(ptr::null(), |c| c.as_ptr());
            unsafe {
                rondo_audio_engine_create_ex(backend_type, buffer_latency_ms, gapless_flag, dev_ptr)
                    as usize
            }
        })
        .join()
        .unwrap_or(0)
    }

    /// 运行时热切换音频后端、输出设备与缓冲延迟，完整保留播放态、游标、EQ、音量、区间循环与预加载槽位。
    pub fn reconfigure_output(
        &mut self,
        backend_type: u32,
        buffer_latency_ms: u32,
        device_id: Option<&str>,
    ) -> Result<AudioOutputStatus, AudioError> {
        self.reconfigure_output_inner(backend_type, buffer_latency_ms, device_id, false)
    }

    fn reconfigure_output_inner(
        &mut self,
        backend_type: u32,
        buffer_latency_ms: u32,
        device_id: Option<&str>,
        force_rebuild: bool,
    ) -> Result<AudioOutputStatus, AudioError> {
        self.sync_pending_gapless_transition();

        let clamped_latency = buffer_latency_ms.clamp(10, 500);
        let mut resolved_device_id = normalize_device_id(device_id);

        // 跨后端家族切换时，按当前有效设备名称尝试映射至目标后端同名设备，未命中则回退系统默认
        if let Some(ref dev_id) = resolved_device_id {
            if device_id_prefix(dev_id) != backend_family(backend_type) {
                let current_name = self.output_status().effective_device_name;
                let target_devices = enumerate_playback_devices(backend_type);
                let matched = if !current_name.is_empty() {
                    target_devices.iter().find(|d| d.name == current_name).or_else(|| {
                        target_devices.iter().find(|d| {
                            d.name.starts_with(&current_name) || current_name.starts_with(&d.name)
                        })
                    })
                } else {
                    None
                };
                resolved_device_id = matched.map(|d| d.id.clone());
            }
        }

        if !force_rebuild
            && !self.raw.is_null()
            && self.requested_backend == backend_type
            && self.buffer_latency_ms == clamped_latency
            && self.requested_device_id == resolved_device_id
        {
            let cur_status = self.output_status();
            let req_name = backend_code_to_str(backend_type);
            let backend_matches = if backend_type == RONDO_BACKEND_AUTO {
                cur_status.effective_backend != "Null"
            } else {
                cur_status.effective_backend == req_name
            };
            if !cur_status.exclusive_fallback && !cur_status.device_fallback && backend_matches {
                return Ok(cur_status);
            }
        }

        let old_backend = self.requested_backend;
        let old_latency = self.buffer_latency_ms;
        let old_device_id = self.requested_device_id.clone();
        let snapshot = ReinitSnapshot {
            volume: self.volume,
            file: self.current_file.clone(),
            track_id: self.current_track_id,
            cue: self.cue_bounds_ms,
            replay_gain: self.current_replay_gain,
            pos_ms: if self.raw.is_null() {
                self.disconnected_pos_ms
            } else {
                self.position_ms()
            },
            ab: self.current_ab_state,
            was_playing: self.is_playing(),
            next: self.preloaded_next.clone(),
            session_id: self.play_session_id,
            pending_gapless: self.pending_gapless_notification,
        };

        // 切换至 WASAPI 独占等排他模式前须先销毁既有音频设备，避免自身句柄占用冲突
        if !self.raw.is_null() {
            unsafe { rondo_audio_engine_destroy(self.raw) };
            self.raw = ptr::null_mut();
        }

        let new_raw_addr = Self::spawn_create_engine(
            backend_type,
            clamped_latency,
            self.gapless_enabled,
            resolved_device_id.clone(),
        );

        if new_raw_addr == 0 {
            // 新配置失败时按原参数重建，若仍失败则降级 AUTO 兜底，防止 self.raw 悬空瘫痪
            let mut fallback_addr = Self::spawn_create_engine(
                old_backend,
                old_latency,
                self.gapless_enabled,
                old_device_id,
            );
            if fallback_addr == 0 {
                fallback_addr = Self::spawn_create_engine(
                    RONDO_BACKEND_AUTO,
                    old_latency,
                    self.gapless_enabled,
                    None,
                );
            }

            if fallback_addr != 0 {
                self.raw = fallback_addr as *mut RondoAudioEngine;
                self.disconnected_pos_ms = 0;
                self.restore_state_after_reinit(&snapshot);
            } else {
                self.disconnected_pos_ms = snapshot.pos_ms;
            }
            return Err(AudioError::EngineInitFailed);
        }

        self.raw = new_raw_addr as *mut RondoAudioEngine;
        self.requested_backend = backend_type;
        self.requested_device_id = resolved_device_id;
        self.buffer_latency_ms = clamped_latency;
        self.disconnected_pos_ms = 0;
        self.restore_state_after_reinit(&snapshot);

        let mut hb = 0u32;
        unsafe { rondo_audio_engine_get_device_health(self.raw, &mut hb) };
        let now = Instant::now();
        self.last_heartbeat = hb;
        self.last_heartbeat_advance_at = now;
        self.last_poll_at = now;
        self.stopped_since = None;

        Ok(self.output_status())
    }

    fn restore_state_after_reinit(&mut self, snapshot: &ReinitSnapshot) {
        self.set_volume(snapshot.volume);
        self.set_eq_enabled(self.eq_enabled);
        self.set_eq_preamp_enabled(self.eq_preamp_enabled);
        for i in 0..EQ_BAND_COUNT {
            self.set_eq_band(i, self.eq_gains_db[i]);
        }
        self.set_replay_gain_enabled(self.replay_gain_enabled);
        self.set_gapless_enabled(self.gapless_enabled);

        if let Some(ref path) = snapshot.file {
            if self
                .load_file_with_replay_gain(path, snapshot.replay_gain)
                .is_ok()
            {
                self.set_current_track_id(snapshot.track_id);
                self.set_cue_bounds(snapshot.cue);
                let _ = self.seek(snapshot.pos_ms);
                self.set_ab_repeat(snapshot.ab);
                if snapshot.was_playing {
                    let _ = self.play();
                }
            }
        }
        if let Some(ref next) = snapshot.next {
            self.preloaded_next = None;
            let _ = self.preload_next_track_with_replay_gain(
                next.track_id,
                &next.file_path,
                next.cue_bounds_ms,
                next.replay_gain,
            );
        }
        self.play_session_id = snapshot.session_id;
        self.pending_gapless_notification = snapshot.pending_gapless;
    }

    pub(super) fn recover_device_now(&mut self, reason: &str) -> bool {
        let now = Instant::now();
        self.last_recovery_attempt_at = Some(now);
        tracing::warn!("{reason}，正在重建音频输出设备...");
        if self.raw.is_null() {
            let snapshot = ReinitSnapshot {
                volume: self.volume,
                file: self.current_file.clone(),
                track_id: self.current_track_id,
                cue: self.cue_bounds_ms,
                replay_gain: self.current_replay_gain,
                pos_ms: self.disconnected_pos_ms,
                ab: self.current_ab_state,
                was_playing: false,
                next: self.preloaded_next.clone(),
                session_id: self.play_session_id,
                pending_gapless: self.pending_gapless_notification,
            };
            let mut addr = Self::spawn_create_engine(
                self.requested_backend,
                self.buffer_latency_ms,
                self.gapless_enabled,
                self.requested_device_id.clone(),
            );
            if addr == 0 {
                addr = Self::spawn_create_engine(
                    RONDO_BACKEND_AUTO,
                    self.buffer_latency_ms,
                    self.gapless_enabled,
                    None,
                );
            }
            if addr == 0 {
                tracing::warn!("音频引擎重建失败（句柄仍为空）");
                return false;
            }
            self.raw = addr as *mut RondoAudioEngine;
            self.disconnected_pos_ms = 0;
            self.restore_state_after_reinit(&snapshot);
            let mut hb = 0u32;
            unsafe { rondo_audio_engine_get_device_health(self.raw, &mut hb) };
            self.last_heartbeat = hb;
            self.last_heartbeat_advance_at = Instant::now();
            self.stopped_since = None;
            tracing::info!("空句柄音频引擎重建成功");
            return true;
        }
        let res = unsafe { rondo_audio_engine_recover_device(self.raw) };
        if res == MA_SUCCESS {
            // WASAPI 独占热切换至不同原生采样率 DAC 时，重建整套 ma_engine 贴合新硬件采样率，避免双重重采样
            let effective_backend = unsafe { rondo_audio_engine_get_effective_backend(self.raw) };
            if effective_backend == RONDO_BACKEND_WASAPI_EXCLUSIVE {
                let hw_sr =
                    unsafe { rondo_audio_engine_get_device_internal_sample_rate(self.raw) };
                let eng_sr = self.sample_rate();
                if hw_sr > 0 && eng_sr > 0 && hw_sr != eng_sr {
                    tracing::info!(
                        "WASAPI 独占设备原生采样率变化 ({eng_sr}Hz -> {hw_sr}Hz)，重建音频引擎以保持直通"
                    );
                    let target_backend = self.requested_backend;
                    let target_latency = self.buffer_latency_ms;
                    let target_device_id = self.requested_device_id.clone();
                    if let Err(err) = self.reconfigure_output_inner(
                        target_backend,
                        target_latency,
                        target_device_id.as_deref(),
                        true,
                    ) {
                        tracing::warn!("WASAPI 独占采样率变化后重建引擎失败: {err}");
                        return false;
                    }
                    return true;
                }
            }

            let mut hb = 0u32;
            unsafe {
                rondo_audio_engine_get_device_health(self.raw, &mut hb);
            }
            self.last_heartbeat = hb;
            self.last_heartbeat_advance_at = Instant::now();
            self.stopped_since = None;
            tracing::info!("音频输出设备恢复成功");
            true
        } else {
            tracing::warn!("音频输出设备恢复失败，错误码: {res}");
            false
        }
    }

    fn try_recover_device_with_cooldown(&mut self, now: Instant, reason: &str) {
        let in_cooldown = self
            .last_recovery_attempt_at
            .map(|t| now.duration_since(t) < Duration::from_millis(DEVICE_RECOVERY_COOLDOWN_MS))
            .unwrap_or(false);
        if !in_cooldown {
            self.recover_device_now(reason);
        }
    }

    /// 轮询底层音频输出设备状态与回调心跳；当空间音效切换或热插拔导致流中断时自动重建设备。
    pub fn poll_device_health(&mut self) {
        let now = Instant::now();
        if self.raw.is_null() {
            self.try_recover_device_with_cooldown(now, "音频引擎句柄为空");
            self.last_poll_at = now;
            return;
        }
        let mut hb = 0u32;
        let health = unsafe { rondo_audio_engine_get_device_health(self.raw, &mut hb) };

        match health {
            RONDO_DEVICE_HEALTH_RUNNING => {
                self.stopped_since = None;
                if hb != self.last_heartbeat {
                    self.last_heartbeat = hb;
                    self.last_heartbeat_advance_at = now;
                } else if now.duration_since(self.last_poll_at)
                    > Duration::from_millis(DEVICE_POLL_GAP_RESET_MS)
                {
                    // 刚从系统休眠或轮询暂停恢复，重置卡死窗口避免误判
                    self.last_heartbeat_advance_at = now;
                } else if now.duration_since(self.last_heartbeat_advance_at)
                    >= Duration::from_millis(DEVICE_CALLBACK_STALL_MS)
                {
                    self.try_recover_device_with_cooldown(now, "音频设备回调心跳超时");
                }
            }
            RONDO_DEVICE_HEALTH_STOPPED => {
                let since = *self.stopped_since.get_or_insert(now);
                // 预留宽限窗口，避免与 WASAPI 原生默认设备自动重路由并发冲突
                if now.duration_since(since) >= Duration::from_millis(DEVICE_STOPPED_GRACE_MS) {
                    self.try_recover_device_with_cooldown(now, "音频输出设备意外停止");
                }
            }
            RONDO_DEVICE_HEALTH_UNINITIALIZED => {
                self.try_recover_device_with_cooldown(now, "音频输出设备未就绪");
            }
            _ => {}
        }

        self.last_poll_at = now;
    }

    pub(super) fn ensure_device_ready(&mut self) {
        if self.raw.is_null() {
            self.recover_device_now("播放前检测到音频引擎句柄为空");
            return;
        }
        let mut hb = 0u32;
        let health = unsafe { rondo_audio_engine_get_device_health(self.raw, &mut hb) };
        if health == RONDO_DEVICE_HEALTH_STOPPED || health == RONDO_DEVICE_HEALTH_UNINITIALIZED {
            self.recover_device_now("播放前检测到音频输出设备已停止");
        }
    }
}
