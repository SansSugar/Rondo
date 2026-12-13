use std::ffi::CString;
use std::path::Path;
use std::ptr;
use std::time::Instant;
use thiserror::Error;

use crate::locale::{format_i18n, format_i18n_param};
use super::device::normalize_device_id;
use super::dsp::{
    compute_replay_gain_linear, AbRepeatState, EqPreset, ReplayGainInfo, EQ_BAND_COUNT,
};
use super::ffi::*;
use super::spectrum::FFT_SIZE;

#[derive(Error, Debug)]
pub enum AudioError {
    #[error("{}", format_i18n("audioInitFailed"))]
    EngineInitFailed,
    #[error("{}", format_i18n_param("audioLoadFailed", "detail", .0))]
    LoadFileFailed(String),
    #[error("{}", format_i18n("audioNotLoaded"))]
    NoAudioLoaded,
    #[error("{}", format_i18n_param("audioOpFailed", "detail", &.0.to_string()))]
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

#[inline]
fn saturating_u64_to_u32(ms: u64) -> u32 {
    ms.min(u32::MAX as u64) as u32
}

/// miniaudio 音频引擎的安全封装，持有底层 C 句柄并维护 CUE 分轨边界、双槽位无缝衔接、区间循环状态与设备断流自愈看门狗。
pub struct AudioEngine {
    pub(super) raw: *mut RondoAudioEngine,
    pub(super) requested_backend: u32,
    pub(super) requested_device_id: Option<String>,
    pub(super) buffer_latency_ms: u32,
    pub(super) gapless_enabled: bool,
    pub(super) eq_enabled: bool,
    pub(super) eq_preamp_enabled: bool,
    pub(super) eq_gains_db: [f32; EQ_BAND_COUNT],
    pub(super) replay_gain_enabled: bool,
    pub(super) current_replay_gain: Option<ReplayGainInfo>,
    pub(super) volume: f32,
    pub(super) muted: bool,
    pub(super) current_ab_state: AbRepeatState,
    pub(super) current_file: Option<String>,
    pub(super) cue_bounds_ms: Option<(u64, Option<u64>)>,
    pub(super) current_track_id: Option<i64>,
    pub(super) play_session_id: u64,
    pub(super) preloaded_next: Option<PreloadedNextTrack>,
    pub(super) pending_gapless_notification: Option<i64>,
    pub(super) disconnected_pos_ms: u32,
    pub(super) last_heartbeat: u32,
    pub(super) last_heartbeat_advance_at: Instant,
    pub(super) last_poll_at: Instant,
    pub(super) stopped_since: Option<Instant>,
    pub(super) last_recovery_attempt_at: Option<Instant>,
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
            eq_preamp_enabled: true,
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
            pending_gapless_notification: None,
            disconnected_pos_ms: 0,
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

    /// 同步 C 层已发生但尚未被推流线程消费的双槽位无缝晋升，防止并发预加载/控制命令覆盖正在播放的新曲上下文。
    pub fn sync_pending_gapless_transition(&mut self) {
        if self.raw.is_null() {
            return;
        }
        let switched = unsafe { rondo_audio_engine_poll_gapless_transition(self.raw) };
        if switched == 0 {
            return;
        }
        if let Some(next) = self.preloaded_next.take() {
            self.current_track_id = Some(next.track_id);
            self.play_session_id = self.play_session_id.wrapping_add(1);
            self.current_file = Some(next.file_path);
            self.cue_bounds_ms = next.cue_bounds_ms;
            self.current_replay_gain = next.replay_gain;
            self.current_ab_state = AbRepeatState::Idle;
            unsafe { rondo_audio_engine_set_ab_repeat(self.raw, 0, 0, 0) };
            self.pending_gapless_notification = Some(next.track_id);
        }
    }

    pub fn gapless_enabled(&self) -> bool {
        self.gapless_enabled
    }

    pub fn set_gapless_enabled(&mut self, enabled: bool) {
        self.sync_pending_gapless_transition();
        self.gapless_enabled = enabled;
        if !self.raw.is_null() {
            unsafe { rondo_audio_engine_set_gapless_enabled(self.raw, if enabled { 1 } else { 0 }) };
        }
        if !enabled {
            self.preloaded_next = None;
        }
    }

    pub fn is_next_track_preloaded(
        &mut self,
        track_id: i64,
        file_path: &str,
        cue_bounds_ms: Option<(u64, Option<u64>)>,
    ) -> bool {
        self.sync_pending_gapless_transition();
        self.preloaded_next.as_ref().is_some_and(|existing| {
            existing.track_id == track_id
                && existing.file_path == file_path
                && existing.cue_bounds_ms == cue_bounds_ms
        })
    }

    /// 预加载下一曲至 C 层备用槽位，使用调用方在锁外预读的 ReplayGain 信息避免阻塞 60fps 推流线程。
    pub fn preload_next_track_with_replay_gain(
        &mut self,
        track_id: i64,
        file_path: &str,
        cue_bounds_ms: Option<(u64, Option<u64>)>,
        replay_gain: Option<ReplayGainInfo>,
    ) -> Result<(), AudioError> {
        self.sync_pending_gapless_transition();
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
            Some((s, Some(e))) => (saturating_u64_to_u32(s), saturating_u64_to_u32(e)),
            Some((s, None)) => (saturating_u64_to_u32(s), 0),
            None => (0, 0),
        };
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
            return Err(AudioError::LoadFileFailed(format!("{file_path} (code {res})")));
        }

        self.preloaded_next = Some(PreloadedNextTrack {
            track_id,
            file_path: file_path.to_string(),
            cue_bounds_ms,
            replay_gain,
        });
        Ok(())
    }

    /// 预加载下一曲至 C 层备用槽位，供尾帧无缝衔接；相同曲目与分轨区间已就绪时幂等跳过。
    pub fn preload_next_track(
        &mut self,
        track_id: i64,
        file_path: &str,
        cue_bounds_ms: Option<(u64, Option<u64>)>,
    ) -> Result<(), AudioError> {
        let replay_gain = crate::library::metadata::read_replay_gain_info(Path::new(file_path));
        self.preload_next_track_with_replay_gain(track_id, file_path, cue_bounds_ms, replay_gain)
    }

    pub fn clear_preloaded_next(&mut self) {
        self.sync_pending_gapless_transition();
        self.preloaded_next = None;
        if !self.raw.is_null() {
            unsafe { rondo_audio_engine_clear_next(self.raw) };
        }
    }

    /// 轮询 C 层双槽位无缝切换事件；若自上次轮询以来发生过无缝晋升则同步更新当前曲目镜像并返回新 `track_id`。
    pub fn poll_gapless_transition(&mut self) -> Option<i64> {
        self.sync_pending_gapless_transition();
        self.pending_gapless_notification.take()
    }

    /// 加载音频文件（使用锁外预读的 ReplayGain 标签）并重置 CUE 分轨边界、预加载槽位与区间循环状态。
    pub fn load_file_with_replay_gain(
        &mut self,
        path: &str,
        replay_gain: Option<ReplayGainInfo>,
    ) -> Result<(), AudioError> {
        if self.raw.is_null() {
            return Err(AudioError::EngineInitFailed);
        }
        let c_path = CString::new(path).map_err(|_| AudioError::LoadFileFailed(path.to_string()))?;
        let res = unsafe { rondo_audio_engine_load_file(self.raw, c_path.as_ptr()) };
        if res != MA_SUCCESS {
            return Err(AudioError::LoadFileFailed(format!("{path} (code {res})")));
        }

        self.current_replay_gain = replay_gain;
        let rg_linear = self.effective_replay_gain_linear(replay_gain);
        unsafe { rondo_audio_engine_set_slot_replay_gain_linear(self.raw, 0, rg_linear) };

        self.current_file = Some(path.to_string());
        self.play_session_id = self.play_session_id.wrapping_add(1);
        self.cue_bounds_ms = None;
        self.preloaded_next = None;
        self.pending_gapless_notification = None;
        self.disconnected_pos_ms = 0;
        self.set_ab_repeat(AbRepeatState::Idle);

        Ok(())
    }

    /// 加载音频文件并重置 CUE 分轨边界、预加载槽位与区间循环状态；加载完成后处于暂停态，需调用 `play` 启动。
    pub fn load_file(&mut self, path: &str) -> Result<(), AudioError> {
        let rg = crate::library::metadata::read_replay_gain_info(Path::new(path));
        self.load_file_with_replay_gain(path, rg)
    }

    pub fn set_cue_bounds(&mut self, bounds: Option<(u64, Option<u64>)>) {
        self.cue_bounds_ms = bounds;
        let end_ms = saturating_u64_to_u32(bounds.and_then(|(_s, e)| e).unwrap_or(0));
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
        self.sync_pending_gapless_transition();
        self.ensure_device_ready();
        if self.raw.is_null() {
            return Err(AudioError::EngineInitFailed);
        }

        // 若已抵达曲目或 CUE 分轨终点（含尾轨播毕触发 ma_sound atEnd），须先归位至当前分轨起点，
        // 避免 miniaudio 在 ma_sound_start 内自动回退到整张专辑物理帧 0。
        let at_end = unsafe { rondo_audio_engine_is_at_end(self.raw) != 0 };
        let need_rewind = if at_end {
            true
        } else if let Some((start_ms, end_opt)) = self.cue_bounds_ms {
            let raw_pos = unsafe { rondo_audio_engine_get_position_ms(self.raw) } as u64;
            raw_pos.saturating_add(2) < start_ms || end_opt.is_some_and(|end_ms| raw_pos >= end_ms)
        } else {
            false
        };
        if need_rewind {
            let _ = self.seek(0);
        }

        let res = unsafe { rondo_audio_engine_play(self.raw) };
        if res != MA_SUCCESS {
            return Err(AudioError::OperationFailed(res));
        }
        Ok(())
    }

    pub fn pause(&mut self) -> Result<(), AudioError> {
        self.sync_pending_gapless_transition();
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
        self.sync_pending_gapless_transition();
        self.disconnected_pos_ms = 0;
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
        self.sync_pending_gapless_transition();
        if self.raw.is_null() {
            return Err(AudioError::NoAudioLoaded);
        }
        let actual_pos = match self.cue_bounds_ms {
            Some((start_ms, Some(end_ms))) => {
                saturating_u64_to_u32(start_ms.saturating_add(position_ms as u64).min(end_ms))
            }
            Some((start_ms, None)) => {
                saturating_u64_to_u32(start_ms.saturating_add(position_ms as u64))
            }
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
            return self.disconnected_pos_ms;
        }
        let raw_pos = unsafe { rondo_audio_engine_get_position_ms(self.raw) } as u64;
        match self.cue_bounds_ms {
            Some((start_ms, Some(end_ms))) => {
                saturating_u64_to_u32(raw_pos.saturating_sub(start_ms).min(end_ms.saturating_sub(start_ms)))
            }
            Some((start_ms, None)) => saturating_u64_to_u32(raw_pos.saturating_sub(start_ms)),
            None => saturating_u64_to_u32(raw_pos),
        }
    }

    /// 返回当前音频总时长（单位：毫秒）；设置 CUE 边界时返回分轨区间时长。
    pub fn duration_ms(&self) -> u32 {
        if self.raw.is_null() {
            return 0;
        }
        match self.cue_bounds_ms {
            Some((start_ms, Some(end_ms))) => saturating_u64_to_u32(end_ms.saturating_sub(start_ms)),
            Some((start_ms, None)) => {
                let raw_dur = unsafe { rondo_audio_engine_get_duration_ms(self.raw) } as u64;
                saturating_u64_to_u32(raw_dur.saturating_sub(start_ms))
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
        self.sync_pending_gapless_transition();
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
            if unsafe { rondo_audio_engine_is_at_end(self.raw) != 0 } {
                return true;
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
        self.sync_pending_gapless_transition();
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
        self.sync_pending_gapless_transition();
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
                        (saturating_u64_to_u32(a), saturating_u64_to_u32(b))
                    }
                    Some((start_ms, None)) => {
                        let a = start_ms.saturating_add(point_a_ms as u64);
                        let b = start_ms.saturating_add(point_b_ms as u64);
                        (saturating_u64_to_u32(a), saturating_u64_to_u32(b))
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
            unsafe {
                rondo_audio_engine_get_fft_samples(self.raw, samples.as_mut_ptr(), FFT_SIZE as u32)
            }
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
