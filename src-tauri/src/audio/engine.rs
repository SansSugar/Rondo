use std::ffi::{CStr, CString};
use std::os::raw::c_char;
use std::path::Path;
use std::ptr;
use std::time::{Duration, Instant};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use super::dsp::{
    compute_replay_gain_linear, AbRepeatState, EqPreset, ReplayGainInfo, EQ_BAND_COUNT,
};
use super::ffi::*;
use super::spectrum::FFT_SIZE;

const DEVICE_STOPPED_GRACE_MS: u64 = 150;
const DEVICE_CALLBACK_STALL_MS: u64 = 2500;
const DEVICE_POLL_GAP_RESET_MS: u64 = 500;
const DEVICE_RECOVERY_COOLDOWN_MS: u64 = 1000;

#[derive(Error, Debug)]
pub enum AudioError {
    #[error("初始化音频引擎失败")]
    EngineInitFailed,
    #[error("无法加载音频文件: {0}")]
    LoadFileFailed(String),
    #[error("当前未加载任何音频")]
    NoAudioLoaded,
    #[error("音频操作失败，错误码: {0}")]
    OperationFailed(i32),
}

#[derive(Debug, Clone)]
pub struct PreloadedNextTrack {
    pub track_id: i64,
    pub file_path: String,
    /// `Some((start_ms, Some(end_ms)))` 表示普通 CUE 分轨；`Some((start_ms, None))` 表示 CUE 尾轨至文件尾。
    pub cue_bounds_ms: Option<(u64, Option<u64>)>,
    pub replay_gain: Option<ReplayGainInfo>,
}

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

fn normalize_device_id(device_id: Option<&str>) -> Option<String> {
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

/// miniaudio 音频引擎的安全封装，持有底层 C 句柄并维护 CUE 分轨边界、双槽位无缝衔接、区间循环状态与设备断流自愈看门狗。
pub struct AudioEngine {
    raw: *mut RondoAudioEngine,
    requested_backend: u32,
    requested_device_id: Option<String>,
    buffer_latency_ms: u32,
    gapless_enabled: bool,
    eq_enabled: bool,
    eq_preamp_enabled: bool,
    eq_gains_db: [f32; EQ_BAND_COUNT],
    replay_gain_enabled: bool,
    current_replay_gain: Option<ReplayGainInfo>,
    volume: f32,
    muted: bool,
    current_ab_state: AbRepeatState,
    current_file: Option<String>,
    cue_bounds_ms: Option<(u64, Option<u64>)>,
    current_track_id: Option<i64>,
    play_session_id: u64,
    preloaded_next: Option<PreloadedNextTrack>,
    last_heartbeat: u32,
    last_heartbeat_advance_at: Instant,
    last_poll_at: Instant,
    stopped_since: Option<Instant>,
    last_recovery_attempt_at: Option<Instant>,
}

// SAFETY: 底层 C 引擎句柄仅在外部 Mutex 串行化保护下访问，不跨线程并发共享。
unsafe impl Send for AudioEngine {}

impl AudioEngine {
    pub fn new(backend_type: u32, device_id: Option<&str>) -> Result<Self, AudioError> {
        Self::new_with_config(backend_type, 50, true, device_id)
    }

    pub fn new_with_config(
        backend_type: u32,
        buffer_latency_ms: u32,
        gapless_enabled: bool,
        device_id: Option<&str>,
    ) -> Result<Self, AudioError> {
        let clamped_latency = buffer_latency_ms.clamp(10, 500);
        let normalized_dev_id = normalize_device_id(device_id);
        let dev_c_str = normalized_dev_id
            .as_deref()
            .and_then(|s| CString::new(s).ok());
        let dev_ptr = dev_c_str.as_ref().map_or(ptr::null(), |c| c.as_ptr());

        let raw = unsafe {
            rondo_audio_engine_create_ex(
                backend_type,
                clamped_latency,
                if gapless_enabled { 1 } else { 0 },
                dev_ptr,
            )
        };
        if raw.is_null() {
            return Err(AudioError::EngineInitFailed);
        }

        let mut initial_hb = 0u32;
        unsafe {
            rondo_audio_engine_get_device_health(raw, &mut initial_hb);
        }
        let now = Instant::now();

        Ok(Self {
            raw,
            requested_backend: backend_type,
            requested_device_id: normalized_dev_id,
            buffer_latency_ms: clamped_latency,
            gapless_enabled,
            eq_enabled: true,
            eq_preamp_enabled: false,
            eq_gains_db: [0.0; EQ_BAND_COUNT],
            replay_gain_enabled: false,
            current_replay_gain: None,
            volume: 1.0,
            muted: false,
            current_ab_state: AbRepeatState::Idle,
            current_file: None,
            cue_bounds_ms: None,
            current_track_id: None,
            play_session_id: 0,
            preloaded_next: None,
            last_heartbeat: initial_hb,
            last_heartbeat_advance_at: now,
            last_poll_at: now,
            stopped_since: None,
            last_recovery_attempt_at: None,
        })
    }

    fn effective_replay_gain_linear(&self, info: Option<ReplayGainInfo>) -> f32 {
        if self.replay_gain_enabled {
            compute_replay_gain_linear(info)
        } else {
            1.0
        }
    }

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

    pub fn gapless_enabled(&self) -> bool {
        self.gapless_enabled
    }

    pub fn set_gapless_enabled(&mut self, enabled: bool) {
        self.gapless_enabled = enabled;
        if !self.raw.is_null() {
            unsafe { rondo_audio_engine_set_gapless_enabled(self.raw, if enabled { 1 } else { 0 }) };
        }
        if !enabled {
            self.preloaded_next = None;
        }
    }

    /// 预加载下一曲至 C 层备用槽位，供尾帧无缝衔接；相同曲目与分轨区间已就绪时幂等跳过。
    pub fn preload_next_track(
        &mut self,
        track_id: i64,
        file_path: &str,
        cue_bounds_ms: Option<(u64, Option<u64>)>,
    ) -> Result<(), AudioError> {
        if self.raw.is_null() {
            return Err(AudioError::EngineInitFailed);
        }
        if !self.gapless_enabled {
            return Ok(());
        }
        if let Some(ref existing) = self.preloaded_next {
            if existing.track_id == track_id
                && existing.file_path == file_path
                && existing.cue_bounds_ms == cue_bounds_ms
            {
                return Ok(());
            }
        }

        let c_path = CString::new(file_path)
            .map_err(|_| AudioError::LoadFileFailed(file_path.to_string()))?;
        let (start_ms, end_ms) = match cue_bounds_ms {
            Some((s, Some(e))) => (s as u32, e as u32),
            Some((s, None)) => (s as u32, 0),
            None => (0, 0),
        };
        let replay_gain = crate::library::metadata::read_replay_gain_info(Path::new(file_path));
        let rg_linear = self.effective_replay_gain_linear(replay_gain);

        let res = unsafe {
            rondo_audio_engine_preload_next(
                self.raw,
                c_path.as_ptr(),
                start_ms,
                end_ms,
                rg_linear,
            )
        };
        if res != MA_SUCCESS {
            self.preloaded_next = None;
            return Err(AudioError::LoadFileFailed(format!("{file_path} (码: {res})")));
        }

        self.preloaded_next = Some(PreloadedNextTrack {
            track_id,
            file_path: file_path.to_string(),
            cue_bounds_ms,
            replay_gain,
        });
        Ok(())
    }

    pub fn clear_preloaded_next(&mut self) {
        self.preloaded_next = None;
        if !self.raw.is_null() {
            unsafe { rondo_audio_engine_clear_next(self.raw) };
        }
    }

    /// 轮询 C 层双槽位无缝切换事件；若自上次轮询以来发生过无缝晋升则同步更新当前曲目镜像并返回新 `track_id`。
    pub fn poll_gapless_transition(&mut self) -> Option<i64> {
        if self.raw.is_null() {
            return None;
        }
        let switched = unsafe { rondo_audio_engine_poll_gapless_transition(self.raw) };
        if switched == 0 {
            return None;
        }
        if let Some(next) = self.preloaded_next.take() {
            self.current_track_id = Some(next.track_id);
            self.play_session_id = self.play_session_id.wrapping_add(1);
            self.current_file = Some(next.file_path);
            self.cue_bounds_ms = next.cue_bounds_ms;
            self.current_replay_gain = next.replay_gain;
            self.current_ab_state = AbRepeatState::Idle;
            unsafe { rondo_audio_engine_set_ab_repeat(self.raw, 0, 0, 0) };
            return Some(next.track_id);
        }
        None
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

        if !self.raw.is_null()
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
        let was_playing = self.is_playing();
        let saved_pos_ms = self.position_ms();
        let saved_volume = self.volume;
        let saved_file = self.current_file.clone();
        let saved_cue = self.cue_bounds_ms;
        let saved_track_id = self.current_track_id;
        let saved_session_id = self.play_session_id;
        let saved_ab = self.current_ab_state;
        let saved_next = self.preloaded_next.clone();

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
                self.restore_state_after_reinit(
                    saved_volume,
                    saved_file.as_deref(),
                    saved_track_id,
                    saved_cue,
                    saved_pos_ms,
                    saved_ab,
                    was_playing,
                    saved_next.as_ref(),
                );
                self.play_session_id = saved_session_id;
            }
            return Err(AudioError::EngineInitFailed);
        }

        self.raw = new_raw_addr as *mut RondoAudioEngine;
        self.requested_backend = backend_type;
        self.requested_device_id = resolved_device_id;
        self.buffer_latency_ms = clamped_latency;
        self.restore_state_after_reinit(
            saved_volume,
            saved_file.as_deref(),
            saved_track_id,
            saved_cue,
            saved_pos_ms,
            saved_ab,
            was_playing,
            saved_next.as_ref(),
        );
        self.play_session_id = saved_session_id;

        let mut hb = 0u32;
        unsafe { rondo_audio_engine_get_device_health(self.raw, &mut hb) };
        let now = Instant::now();
        self.last_heartbeat = hb;
        self.last_heartbeat_advance_at = now;
        self.last_poll_at = now;
        self.stopped_since = None;

        Ok(self.output_status())
    }

    #[allow(clippy::too_many_arguments)]
    fn restore_state_after_reinit(
        &mut self,
        volume: f32,
        saved_file: Option<&str>,
        saved_track_id: Option<i64>,
        saved_cue: Option<(u64, Option<u64>)>,
        saved_pos_ms: u32,
        saved_ab: AbRepeatState,
        was_playing: bool,
        saved_next: Option<&PreloadedNextTrack>,
    ) {
        self.set_volume(volume);
        self.set_eq_enabled(self.eq_enabled);
        self.set_eq_preamp_enabled(self.eq_preamp_enabled);
        for i in 0..EQ_BAND_COUNT {
            self.set_eq_band(i, self.eq_gains_db[i]);
        }
        self.set_replay_gain_enabled(self.replay_gain_enabled);
        self.set_gapless_enabled(self.gapless_enabled);

        if let Some(path) = saved_file {
            if self.load_file(path).is_ok() {
                self.set_current_track_id(saved_track_id);
                self.set_cue_bounds(saved_cue);
                let _ = self.seek(saved_pos_ms);
                self.set_ab_repeat(saved_ab);
                if was_playing {
                    let _ = self.play();
                }
            }
        }
        if let Some(next) = saved_next {
            self.preloaded_next = None;
            let _ = self.preload_next_track(next.track_id, &next.file_path, next.cue_bounds_ms);
        }
    }

    fn recover_device_now(&mut self, reason: &str) -> bool {
        let now = Instant::now();
        self.last_recovery_attempt_at = Some(now);
        tracing::warn!("{reason}，正在重建音频输出设备...");
        if self.raw.is_null() {
            let saved_file = self.current_file.clone();
            let saved_next = self.preloaded_next.clone();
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
            let saved_session_id = self.play_session_id;
            self.restore_state_after_reinit(
                self.volume,
                saved_file.as_deref(),
                self.current_track_id,
                self.cue_bounds_ms,
                0,
                self.current_ab_state,
                false,
                saved_next.as_ref(),
            );
            self.play_session_id = saved_session_id;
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

    fn ensure_device_ready(&mut self) {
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

    /// 加载音频文件并重置 CUE 分轨边界、预加载槽位与区间循环状态；加载完成后处于暂停态，需调用 `play` 启动。
    pub fn load_file(&mut self, path: &str) -> Result<(), AudioError> {
        if self.raw.is_null() {
            return Err(AudioError::EngineInitFailed);
        }
        let c_path = CString::new(path).map_err(|_| AudioError::LoadFileFailed(path.to_string()))?;
        let res = unsafe { rondo_audio_engine_load_file(self.raw, c_path.as_ptr()) };
        if res != MA_SUCCESS {
            return Err(AudioError::LoadFileFailed(format!("{path} (码: {res})")));
        }

        let rg = crate::library::metadata::read_replay_gain_info(Path::new(path));
        self.current_replay_gain = rg;
        let rg_linear = self.effective_replay_gain_linear(rg);
        unsafe { rondo_audio_engine_set_slot_replay_gain_linear(self.raw, 0, rg_linear) };

        self.current_file = Some(path.to_string());
        self.play_session_id = self.play_session_id.wrapping_add(1);
        self.cue_bounds_ms = None;
        self.preloaded_next = None;
        self.set_ab_repeat(AbRepeatState::Idle);

        Ok(())
    }

    pub fn set_cue_bounds(&mut self, bounds: Option<(u64, Option<u64>)>) {
        self.cue_bounds_ms = bounds;
        let end_ms = bounds.and_then(|(_s, e)| e).unwrap_or(0) as u32;
        if !self.raw.is_null() {
            unsafe { rondo_audio_engine_set_active_end_ms(self.raw, end_ms) };
        }
    }

    pub fn cue_bounds(&self) -> Option<(u64, Option<u64>)> {
        self.cue_bounds_ms
    }

    pub fn set_current_track_id(&mut self, track_id: Option<i64>) {
        self.current_track_id = track_id;
    }

    pub fn current_track_id(&self) -> Option<i64> {
        self.current_track_id
    }

    pub fn play_session_id(&self) -> u64 {
        self.play_session_id
    }

    pub fn play(&mut self) -> Result<(), AudioError> {
        self.ensure_device_ready();
        if self.raw.is_null() {
            return Err(AudioError::EngineInitFailed);
        }
        let res = unsafe { rondo_audio_engine_play(self.raw) };
        if res != MA_SUCCESS {
            return Err(AudioError::OperationFailed(res));
        }
        Ok(())
    }

    pub fn pause(&mut self) -> Result<(), AudioError> {
        if self.raw.is_null() {
            return Err(AudioError::NoAudioLoaded);
        }
        let res = unsafe { rondo_audio_engine_pause(self.raw) };
        if res != MA_SUCCESS {
            return Err(AudioError::OperationFailed(res));
        }
        Ok(())
    }

    pub fn stop(&mut self) -> Result<(), AudioError> {
        if self.raw.is_null() {
            return Err(AudioError::NoAudioLoaded);
        }
        if self.cue_bounds_ms.is_some() {
            self.pause()?;
            self.seek(0)?;
            return Ok(());
        }
        let res = unsafe { rondo_audio_engine_stop(self.raw) };
        if res != MA_SUCCESS {
            return Err(AudioError::OperationFailed(res));
        }
        Ok(())
    }

    /// 定位播放进度（单位：毫秒）。设置 CUE 边界时按分轨起点相对偏移并钳制至终点。
    pub fn seek(&mut self, position_ms: u32) -> Result<(), AudioError> {
        if self.raw.is_null() {
            return Err(AudioError::NoAudioLoaded);
        }
        let actual_pos = match self.cue_bounds_ms {
            Some((start_ms, Some(end_ms))) => {
                start_ms.saturating_add(position_ms as u64).min(end_ms) as u32
            }
            Some((start_ms, None)) => start_ms.saturating_add(position_ms as u64) as u32,
            None => position_ms,
        };
        let res = unsafe { rondo_audio_engine_seek(self.raw, actual_pos) };
        if res != MA_SUCCESS {
            return Err(AudioError::OperationFailed(res));
        }
        Ok(())
    }

    /// 返回当前播放位置（单位：毫秒）。设置 CUE 边界时返回相对分轨起点的位置。
    pub fn position_ms(&self) -> u32 {
        if self.raw.is_null() {
            return 0;
        }
        let raw_pos = unsafe { rondo_audio_engine_get_position_ms(self.raw) } as u64;
        match self.cue_bounds_ms {
            Some((start_ms, Some(end_ms))) => {
                raw_pos.saturating_sub(start_ms).min(end_ms.saturating_sub(start_ms)) as u32
            }
            Some((start_ms, None)) => raw_pos.saturating_sub(start_ms) as u32,
            None => raw_pos as u32,
        }
    }

    /// 返回当前音频总时长（单位：毫秒）；设置 CUE 边界时返回分轨区间时长。
    pub fn duration_ms(&self) -> u32 {
        if self.raw.is_null() {
            return 0;
        }
        match self.cue_bounds_ms {
            Some((start_ms, Some(end_ms))) => end_ms.saturating_sub(start_ms) as u32,
            Some((start_ms, None)) => {
                let raw_dur = unsafe { rondo_audio_engine_get_duration_ms(self.raw) } as u64;
                raw_dur.saturating_sub(start_ms) as u32
            }
            None => unsafe { rondo_audio_engine_get_duration_ms(self.raw) },
        }
    }

    pub fn is_playing(&self) -> bool {
        if self.raw.is_null() {
            return false;
        }
        unsafe { rondo_audio_engine_is_playing(self.raw) != 0 }
    }

    /// 判断当前曲目是否播放结束；若已预加载无缝下一曲，保留由音频线程执行双槽位晋升。
    pub fn is_track_ended(&mut self) -> bool {
        if self.raw.is_null() {
            return false;
        }
        if let Some((_start_ms, Some(end_ms))) = self.cue_bounds_ms {
            if self.gapless_enabled
                && self.preloaded_next.is_some()
                && !self.current_ab_state.is_active()
            {
                return false;
            }
            let raw_pos = unsafe { rondo_audio_engine_get_position_ms(self.raw) } as u64;
            if raw_pos >= end_ms {
                let _ = self.pause();
                return true;
            }
            false
        } else {
            if unsafe { rondo_audio_engine_is_at_end(self.raw) != 0 } {
                return true;
            }
            if self.gapless_enabled
                && self.preloaded_next.is_some()
                && !self.current_ab_state.is_active()
            {
                return false;
            }
            let dur = self.duration_ms();
            dur > 0 && self.position_ms() >= dur
        }
    }

    fn apply_effective_volume(&self) {
        if self.raw.is_null() {
            return;
        }
        let effective = if self.muted { 0.0 } else { self.volume };
        unsafe { rondo_audio_engine_set_volume(self.raw, effective) }
    }

    pub fn set_volume(&mut self, volume: f32) {
        let clamped = if volume.is_finite() {
            volume.clamp(0.0, 1.0)
        } else {
            1.0
        };
        self.volume = clamped;
        self.apply_effective_volume();
    }

    pub fn set_muted(&mut self, muted: bool) {
        self.muted = muted;
        self.apply_effective_volume();
    }

    pub fn volume(&self) -> f32 {
        self.volume
    }

    pub fn is_muted(&self) -> bool {
        self.muted
    }

    pub fn set_replay_gain_enabled(&mut self, enabled: bool) {
        self.replay_gain_enabled = enabled;
        if self.raw.is_null() {
            return;
        }
        let active_linear = self.effective_replay_gain_linear(self.current_replay_gain);
        unsafe { rondo_audio_engine_set_slot_replay_gain_linear(self.raw, 0, active_linear) };
        if let Some(ref next) = self.preloaded_next {
            let next_linear = self.effective_replay_gain_linear(next.replay_gain);
            unsafe { rondo_audio_engine_set_slot_replay_gain_linear(self.raw, 1, next_linear) };
        }
    }

    pub fn set_eq_band(&mut self, band_idx: usize, gain_db: f32) {
        if band_idx < EQ_BAND_COUNT && gain_db.is_finite() {
            let clamped = gain_db.clamp(-12.0, 12.0);
            self.eq_gains_db[band_idx] = clamped;
            if !self.raw.is_null() {
                unsafe { rondo_audio_engine_set_eq_band(self.raw, band_idx as u32, clamped) }
            }
        }
    }

    pub fn set_eq_preset(&mut self, preset: EqPreset) {
        let gains = preset.gains_db();
        for (i, &g) in gains.iter().enumerate() {
            self.set_eq_band(i, g);
        }
    }

    pub fn set_eq_enabled(&mut self, enabled: bool) {
        self.eq_enabled = enabled;
        if !self.raw.is_null() {
            unsafe { rondo_audio_engine_set_eq_enabled(self.raw, if enabled { 1 } else { 0 }) }
        }
    }

    pub fn set_eq_preamp_enabled(&mut self, enabled: bool) {
        self.eq_preamp_enabled = enabled;
        if !self.raw.is_null() {
            unsafe {
                rondo_audio_engine_set_eq_preamp_enabled(self.raw, if enabled { 1 } else { 0 })
            }
        }
    }

    pub fn set_ab_repeat(&mut self, state: AbRepeatState) {
        self.current_ab_state = state;
        if self.raw.is_null() {
            return;
        }
        match state {
            AbRepeatState::Idle | AbRepeatState::MarkedA { .. } => {
                unsafe { rondo_audio_engine_set_ab_repeat(self.raw, 0, 0, 0) }
            }
            AbRepeatState::ActiveLoop {
                point_a_ms,
                point_b_ms,
            } => {
                let (abs_a, abs_b) = match self.cue_bounds_ms {
                    Some((start_ms, Some(end_ms))) => {
                        let a = start_ms.saturating_add(point_a_ms as u64).min(end_ms);
                        let b = start_ms.saturating_add(point_b_ms as u64).min(end_ms);
                        (a as u32, b as u32)
                    }
                    Some((start_ms, None)) => {
                        let a = start_ms.saturating_add(point_a_ms as u64);
                        let b = start_ms.saturating_add(point_b_ms as u64);
                        (a as u32, b as u32)
                    }
                    None => (point_a_ms, point_b_ms),
                };
                if abs_b > abs_a {
                    unsafe { rondo_audio_engine_set_ab_repeat(self.raw, 1, abs_a, abs_b) }
                } else {
                    unsafe { rondo_audio_engine_set_ab_repeat(self.raw, 0, 0, 0) }
                }
            }
        }
    }

    pub fn ab_repeat_state(&self) -> AbRepeatState {
        self.current_ab_state
    }

    pub fn sample_rate(&self) -> u32 {
        if self.raw.is_null() {
            return 48000;
        }
        unsafe { rondo_audio_engine_get_sample_rate(self.raw) }
    }

    pub fn get_fft_samples(&self) -> [f32; FFT_SIZE] {
        let mut samples = [0.0f32; FFT_SIZE];
        if !self.raw.is_null() {
            unsafe { rondo_audio_engine_get_fft_samples(self.raw, samples.as_mut_ptr(), FFT_SIZE as u32) }
        }
        samples
    }

    pub fn current_file(&self) -> Option<&str> {
        self.current_file.as_deref()
    }
}

impl Drop for AudioEngine {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe { rondo_audio_engine_destroy(self.raw) };
            self.raw = ptr::null_mut();
        }
    }
}

/// 离线抽样提取音频文件 `[start_ms, end_ms]` 区间的归一化波形包络（值域 `[0.0, 1.0]`，`end_ms <= start_ms` 时解码至文件尾，`num_bins == 0` 返回空数组）。
pub fn extract_waveform_peaks(
    file_path: &str,
    start_ms: u32,
    end_ms: u32,
    num_bins: usize,
) -> Result<Vec<f32>, AudioError> {
    if num_bins == 0 {
        return Ok(Vec::new());
    }
    let c_path =
        CString::new(file_path).map_err(|_| AudioError::LoadFileFailed(file_path.to_string()))?;
    let mut bins = vec![0.0f32; num_bins];
    let res = unsafe {
        rondo_extract_waveform_peaks(
            c_path.as_ptr(),
            start_ms,
            end_ms,
            num_bins as u32,
            bins.as_mut_ptr(),
        )
    };
    if res != MA_SUCCESS {
        return Err(AudioError::OperationFailed(res));
    }
    Ok(bins)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::io::Write;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn write_test_wav(name: &str, duration_ms: u32) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("rondo_test_{name}_{nanos}.wav"));
        let sample_rate: u32 = 48000;
        let channels: u16 = 2;
        let bits_per_sample: u16 = 16;
        let total_frames = (sample_rate as u64 * duration_ms as u64 / 1000) as u32;
        let data_bytes = total_frames * channels as u32 * (bits_per_sample as u32 / 8);
        let riff_size = 36 + data_bytes;

        let mut f = File::create(&path).expect("create temp wav");
        f.write_all(b"RIFF").unwrap();
        f.write_all(&riff_size.to_le_bytes()).unwrap();
        f.write_all(b"WAVE").unwrap();
        f.write_all(b"fmt ").unwrap();
        f.write_all(&16u32.to_le_bytes()).unwrap();
        f.write_all(&1u16.to_le_bytes()).unwrap(); // PCM
        f.write_all(&channels.to_le_bytes()).unwrap();
        f.write_all(&sample_rate.to_le_bytes()).unwrap();
        let byte_rate = sample_rate * channels as u32 * (bits_per_sample as u32 / 8);
        f.write_all(&byte_rate.to_le_bytes()).unwrap();
        let block_align = channels * (bits_per_sample / 8);
        f.write_all(&block_align.to_le_bytes()).unwrap();
        f.write_all(&bits_per_sample.to_le_bytes()).unwrap();
        f.write_all(b"data").unwrap();
        f.write_all(&data_bytes.to_le_bytes()).unwrap();
        let zeros = vec![0u8; data_bytes as usize];
        f.write_all(&zeros).unwrap();
        path
    }

    #[test]
    fn test_device_stop_auto_recovery_and_playback_resume() {
        let wav_path = write_test_wav("recover", 3000);
        let path_str = wav_path.to_string_lossy().to_string();

        let mut eng = AudioEngine::new(0, None).expect("init audio engine");
        eng.set_volume(0.0);
        eng.load_file(&path_str).expect("load test wav");
        eng.play().expect("start playback");

        std::thread::sleep(Duration::from_millis(120));
        let pos_before = eng.position_ms();
        assert!(pos_before > 0, "expected playback position > 0 before device stop, got {pos_before}");

        // 模拟空间音效切换导致的底层输出设备意外停止
        let stop_res = unsafe { rondo_audio_engine_stop_device(eng.raw) };
        assert_eq!(stop_res, MA_SUCCESS);

        let mut hb = 0u32;
        let health_stopped = unsafe { rondo_audio_engine_get_device_health(eng.raw, &mut hb) };
        assert_eq!(health_stopped, RONDO_DEVICE_HEALTH_STOPPED);

        // 首次轮询进入 150ms 宽限期，越过宽限期后应自动重建并恢复播放
        eng.poll_device_health();
        std::thread::sleep(Duration::from_millis(180));
        eng.poll_device_health();

        let health_after = unsafe { rondo_audio_engine_get_device_health(eng.raw, &mut hb) };
        assert_eq!(health_after, RONDO_DEVICE_HEALTH_RUNNING);
        assert!(eng.is_playing(), "sound should remain playing after recovery");

        let pos_paused_snapshot = eng.position_ms();
        std::thread::sleep(Duration::from_millis(120));
        let pos_after = eng.position_ms();
        assert!(
            pos_after > pos_paused_snapshot,
            "playback cursor should continue advancing after device recovery: {pos_paused_snapshot} -> {pos_after}"
        );

        drop(eng);
        let _ = std::fs::remove_file(wav_path);
    }

    #[test]
    fn test_reconfigure_output_and_buffer_latency() {
        let wav_path = write_test_wav("reconfig", 3000);
        let path_str = wav_path.to_string_lossy().to_string();

        let mut eng = AudioEngine::new_with_config(RONDO_BACKEND_WASAPI_SHARED, 50, true, None)
            .expect("init audio engine");
        eng.set_volume(0.0);
        eng.set_eq_band(0, 4.5);
        eng.load_file(&path_str).expect("load test wav");
        eng.set_current_track_id(Some(77));
        eng.seek(900).expect("seek before reconfigure");
        eng.play().expect("start playback");
        std::thread::sleep(Duration::from_millis(80));

        let status = eng
            .reconfigure_output(RONDO_BACKEND_DSOUND, 90, None)
            .expect("reconfigure output to DirectSound 90ms");
        assert_eq!(status.buffer_latency_ms, 90);
        assert_eq!(eng.current_track_id(), Some(77));
        assert!(eng.is_playing());
        let pos = eng.position_ms();
        assert!(pos >= 850, "expected preserved cursor >= 850ms, got {pos}");

        drop(eng);
        let _ = std::fs::remove_file(wav_path);
    }

    #[test]
    fn test_enumerate_playback_devices_and_device_reconfigure() {
        let devices = enumerate_playback_devices(RONDO_BACKEND_WASAPI_SHARED);
        let mut eng = AudioEngine::new_with_config(RONDO_BACKEND_WASAPI_SHARED, 50, true, None)
            .expect("init audio engine");

        if let Some(first) = devices.first() {
            let status = eng
                .reconfigure_output(RONDO_BACKEND_WASAPI_SHARED, 50, Some(&first.id))
                .expect("reconfigure output to enumerated device");
            assert!(!status.device_fallback);
            assert_eq!(status.effective_device_id.as_deref(), Some(first.id.as_str()));
            assert!(!status.effective_device_name.is_empty());
        }

        let reset_status = eng
            .reconfigure_output(RONDO_BACKEND_WASAPI_SHARED, 50, None)
            .expect("reconfigure output back to system default");
        assert!(reset_status.effective_device_id.is_none());
        assert!(!reset_status.device_fallback);

        // 指定不存在设备 ID 时应平滑回退至系统默认设备并标记 device_fallback
        let fallback_status = eng
            .reconfigure_output(
                RONDO_BACKEND_WASAPI_SHARED,
                50,
                Some("wasapi:nonexistent-device-id"),
            )
            .expect("fallback to default device when target missing");
        assert!(fallback_status.device_fallback);
        assert!(fallback_status.effective_device_id.is_none());
    }

    #[test]
    fn test_gapless_preload_and_seamless_transition() {
        let wav1 = write_test_wav("gapless_a", 600);
        let wav2 = write_test_wav("gapless_b", 1200);
        let path1 = wav1.to_string_lossy().to_string();
        let path2 = wav2.to_string_lossy().to_string();

        let mut eng = AudioEngine::new_with_config(RONDO_BACKEND_AUTO, 20, true, None)
            .expect("init audio engine");
        eng.set_volume(0.0);
        eng.load_file(&path1).expect("load wav1");
        eng.set_current_track_id(Some(101));
        eng.seek(450).expect("seek near end of wav1");
        eng.preload_next_track(102, &path2, None).expect("preload wav2");
        eng.play().expect("play wav1");

        let mut switched_to = None;
        for _ in 0..120 {
            std::thread::sleep(Duration::from_millis(16));
            if let Some(new_id) = eng.poll_gapless_transition() {
                switched_to = Some(new_id);
                break;
            }
        }

        assert_eq!(switched_to, Some(102), "expected gapless transition to track 102");
        assert_eq!(eng.current_track_id(), Some(102));
        assert!(eng.is_playing(), "next track should already be playing after gapless switch");

        drop(eng);
        let _ = std::fs::remove_file(wav1);
        let _ = std::fs::remove_file(wav2);
    }

    #[test]
    fn test_mute_preserves_logical_volume_across_reinit() {
        let mut eng = AudioEngine::new_with_config(RONDO_BACKEND_WASAPI_SHARED, 50, true, None)
            .expect("init audio engine");
        eng.set_volume(0.42);
        assert!(!eng.is_muted());
        assert!((eng.volume() - 0.42).abs() < 1e-6);

        eng.set_muted(true);
        assert!(eng.is_muted());
        assert!((eng.volume() - 0.42).abs() < 1e-6);
        let effective_muted = unsafe { rondo_audio_engine_get_volume(eng.raw) };
        assert!((effective_muted - 0.0).abs() < 1e-6);

        // 重建输出设备后仍应保持静音且逻辑音量参数不变
        eng.reconfigure_output(RONDO_BACKEND_WASAPI_SHARED, 50, None)
            .expect("reconfigure output while muted");
        assert!(eng.is_muted());
        assert!((eng.volume() - 0.42).abs() < 1e-6);
        let effective_after_reinit = unsafe { rondo_audio_engine_get_volume(eng.raw) };
        assert!((effective_after_reinit - 0.0).abs() < 1e-6);

        eng.set_muted(false);
        assert!(!eng.is_muted());
        let effective_restored = unsafe { rondo_audio_engine_get_volume(eng.raw) };
        assert!((effective_restored - 0.42).abs() < 1e-6);
    }

    #[test]
    fn test_cue_bounds_stop_ab_repeat_and_tail_track() {
        let wav_path = write_test_wav("cue_bounds", 3000);
        let path_str = wav_path.to_string_lossy().to_string();

        let mut eng = AudioEngine::new_with_config(RONDO_BACKEND_AUTO, 30, true, None)
            .expect("init audio engine");
        eng.set_volume(0.0);
        eng.load_file(&path_str).expect("load wav");

        // 非首轨分轨：[800ms, 1800ms)
        eng.set_cue_bounds(Some((800, Some(1800))));
        eng.seek(0).expect("seek cue start");
        assert_eq!(eng.duration_ms(), 1000);
        assert!(eng.position_ms() <= 50);

        eng.seek(350).expect("seek within cue");
        let pos_after_seek = eng.position_ms();
        assert!(
            (300..=400).contains(&pos_after_seek),
            "expected relative position ~350ms, got {pos_after_seek}"
        );

        // stop() 应回到分轨起点而非整张专辑 0ms
        eng.stop().expect("stop cue track");
        let raw_pos_after_stop = unsafe { rondo_audio_engine_get_position_ms(eng.raw) };
        assert!(
            (750..=850).contains(&raw_pos_after_stop),
            "expected raw cursor at cue start ~800ms, got {raw_pos_after_stop}"
        );
        assert_eq!(eng.position_ms(), 0);

        // A-B 循环必须叠加 cue_start_ms
        eng.set_ab_repeat(AbRepeatState::ActiveLoop {
            point_a_ms: 200,
            point_b_ms: 600,
        });
        eng.play().expect("play cue ab loop");
        std::thread::sleep(Duration::from_millis(550));
        let raw_pos_during_ab = unsafe { rondo_audio_engine_get_position_ms(eng.raw) };
        assert!(
            (800..=1450).contains(&raw_pos_during_ab),
            "A-B loop should stay within [1000, 1400] absolute ms, got {raw_pos_during_ab}"
        );

        // 尾轨分轨（cue_end_ms = None）
        eng.set_ab_repeat(AbRepeatState::Idle);
        eng.set_cue_bounds(Some((1500, None)));
        eng.seek(200).expect("seek tail track");
        let tail_dur = eng.duration_ms();
        assert!(
            (1450..=1550).contains(&tail_dur),
            "expected tail cue duration ~1500ms, got {tail_dur}"
        );
        let tail_pos = eng.position_ms();
        assert!(
            (150..=260).contains(&tail_pos),
            "expected tail relative pos ~200ms, got {tail_pos}"
        );

        drop(eng);
        let _ = std::fs::remove_file(wav_path);
    }

    #[test]
    fn test_eq_nan_sanitization_and_backend_null_mapping() {
        assert_eq!(backend_code_to_str(RONDO_BACKEND_NULL), "Null");

        let mut eng = AudioEngine::new_with_config(RONDO_BACKEND_AUTO, 50, true, None)
            .expect("init audio engine");
        eng.set_eq_band(0, 3.5);
        eng.set_eq_band(0, f32::NAN);
        eng.set_eq_band(0, f32::INFINITY);
        assert!((eng.eq_gains_db[0] - 3.5).abs() < 1e-6);

        eng.set_eq_band(1, 30.0);
        assert!((eng.eq_gains_db[1] - 12.0).abs() < 1e-6);

        // 触发设备回退后再次提交同一配置不应被去重短路，应重新执行并保持 device_fallback 状态
        let first_fb = eng
            .reconfigure_output(RONDO_BACKEND_WASAPI_SHARED, 50, Some("wasapi:missing-id"))
            .expect("fallback on missing device");
        assert!(first_fb.device_fallback);
        let second_fb = eng
            .reconfigure_output(RONDO_BACKEND_WASAPI_SHARED, 50, Some("wasapi:missing-id"))
            .expect("retry after fallback should still run");
        assert!(second_fb.device_fallback);
    }

    fn write_modulated_wav(name: &str, duration_ms: u32, amp_fn: impl Fn(f32) -> f32) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("rondo_test_{name}_{nanos}.wav"));
        let sample_rate: u32 = 48000;
        let channels: u16 = 2;
        let bits_per_sample: u16 = 16;
        let total_frames = (sample_rate as u64 * duration_ms as u64 / 1000) as u32;
        let data_bytes = total_frames * channels as u32 * (bits_per_sample as u32 / 8);
        let riff_size = 36 + data_bytes;

        let mut f = File::create(&path).expect("create modulated wav");
        f.write_all(b"RIFF").unwrap();
        f.write_all(&riff_size.to_le_bytes()).unwrap();
        f.write_all(b"WAVE").unwrap();
        f.write_all(b"fmt ").unwrap();
        f.write_all(&16u32.to_le_bytes()).unwrap();
        f.write_all(&1u16.to_le_bytes()).unwrap();
        f.write_all(&channels.to_le_bytes()).unwrap();
        f.write_all(&sample_rate.to_le_bytes()).unwrap();
        let byte_rate = sample_rate * channels as u32 * (bits_per_sample as u32 / 8);
        f.write_all(&byte_rate.to_le_bytes()).unwrap();
        let block_align = channels * (bits_per_sample / 8);
        f.write_all(&block_align.to_le_bytes()).unwrap();
        f.write_all(&bits_per_sample.to_le_bytes()).unwrap();
        f.write_all(b"data").unwrap();
        f.write_all(&data_bytes.to_le_bytes()).unwrap();

        let mut pcm = Vec::with_capacity(data_bytes as usize);
        let denom = total_frames.max(1) as f32;
        for i in 0..total_frames {
            let t_norm = i as f32 / denom;
            let amp = amp_fn(t_norm).clamp(0.0, 1.0);
            let s = (2.0 * std::f32::consts::PI * 440.0 * i as f32 / sample_rate as f32).sin() * amp;
            let v = (s * 30000.0) as i16;
            let bytes = v.to_le_bytes();
            pcm.extend_from_slice(&bytes);
            pcm.extend_from_slice(&bytes);
        }
        f.write_all(&pcm).unwrap();
        path
    }

    #[test]
    fn test_fused_dsp_eq_toggle_and_active_bands() {
        let wav_path = write_modulated_wav("fused_dsp", 1500, |_| 0.8);
        let path_str = wav_path.to_string_lossy().to_string();

        let mut eng = AudioEngine::new_with_config(RONDO_BACKEND_AUTO, 30, true, None)
            .expect("init audio engine");
        eng.set_volume(0.0);
        eng.load_file(&path_str).expect("load test wav");
        eng.play().expect("play test wav");

        // 1. Flat 直通路径运行正常
        std::thread::sleep(Duration::from_millis(60));
        let pos1 = eng.position_ms();
        assert!(pos1 > 0);

        // 2. 开启多频段正/负增益（含 +12dB 触发自动预衰减与软限幅）
        eng.set_eq_enabled(true);
        eng.set_eq_band(0, 12.0);
        eng.set_eq_band(5, -6.0);
        eng.set_eq_band(9, 10.0);
        std::thread::sleep(Duration::from_millis(80));
        let pos2 = eng.position_ms();
        assert!(pos2 > pos1, "cursor should advance with active EQ bands: {pos1} -> {pos2}");

        // 3. 实时关闭 EQ 切回直通，再重开并验证 FFT 环形缓冲无 NaN
        eng.set_eq_enabled(false);
        std::thread::sleep(Duration::from_millis(60));
        eng.set_eq_enabled(true);
        std::thread::sleep(Duration::from_millis(60));
        let pos3 = eng.position_ms();
        assert!(pos3 > pos2, "cursor should advance after toggling EQ: {pos2} -> {pos3}");

        let samples = eng.get_fft_samples();
        assert!(
            samples.iter().all(|s| s.is_finite() && s.abs() <= 1.0),
            "DSP output samples must remain finite and soft-limited"
        );

        drop(eng);
        let _ = std::fs::remove_file(wav_path);
    }

    #[test]
    fn test_extract_waveform_peaks_sparse_and_fallback() {
        // 10s 渐强音频：前 5s 较弱、后 5s 较强，命中稀疏跳跃采样路径
        let long_wav = write_modulated_wav("wf_long", 10_000, |t| if t < 0.5 { 0.15 } else { 0.9 });
        let long_str = long_wav.to_string_lossy().to_string();
        let peaks_long = extract_waveform_peaks(&long_str, 0, 0, 64).expect("extract long waveform");
        assert_eq!(peaks_long.len(), 64);
        assert!(peaks_long.iter().all(|v| v.is_finite() && (0.0..=1.0).contains(v)));
        let first_half_avg: f32 = peaks_long[..24].iter().sum::<f32>() / 24.0;
        let second_half_avg: f32 = peaks_long[40..].iter().sum::<f32>() / 24.0;
        assert!(
            second_half_avg > first_half_avg * 2.0,
            "sparse sampling should preserve envelope contrast: {first_half_avg} vs {second_half_avg}"
        );

        // CUE 区间切片提取
        let peaks_cue = extract_waveform_peaks(&long_str, 2000, 6000, 64).expect("extract cue slice");
        assert_eq!(peaks_cue.len(), 64);
        assert!(peaks_cue.iter().all(|v| v.is_finite() && (0.0..=1.0).contains(v)));

        // 0.2s 短音频：触发自适应块长线性扫描回退路径
        let short_wav = write_modulated_wav("wf_short", 200, |_| 0.7);
        let short_str = short_wav.to_string_lossy().to_string();
        let peaks_short = extract_waveform_peaks(&short_str, 0, 0, 64).expect("extract short waveform");
        assert_eq!(peaks_short.len(), 64);
        assert!(peaks_short.iter().all(|v| v.is_finite() && (0.0..=1.0).contains(v)));

        // 纯静音音频：验证统一降级填充 0.25
        let silent_wav = write_test_wav("wf_silent", 1000);
        let silent_str = silent_wav.to_string_lossy().to_string();
        let peaks_silent = extract_waveform_peaks(&silent_str, 0, 0, 64).expect("extract silent waveform");
        assert_eq!(peaks_silent.len(), 64);
        assert!(peaks_silent.iter().all(|&v| (v - 0.25).abs() < 1e-6));

        let _ = std::fs::remove_file(long_wav);
        let _ = std::fs::remove_file(short_wav);
        let _ = std::fs::remove_file(silent_wav);
    }
}
