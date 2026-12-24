use std::os::raw::{c_char, c_float, c_uint};

/// 对应 C 侧 `rondo_audio_engine_t` 的不透明句柄，仅可通过 FFI 指针操作。
#[repr(C)]
pub struct RondoAudioEngine {
    _private: [u8; 0],
}

pub type MaResult = i32;
pub const MA_SUCCESS: MaResult = 0;

/// 对应 C 侧 `rondo_playback_device_info_t`，用于枚举底层播放输出设备。
#[repr(C)]
#[derive(Clone, Copy)]
pub struct RondoPlaybackDeviceInfo {
    pub id: [c_char; 256],
    pub name: [c_char; 256],
    pub is_default: u32,
}

pub const RONDO_DEVICE_HEALTH_UNINITIALIZED: u32 = 0;
pub const RONDO_DEVICE_HEALTH_RUNNING: u32 = 1;
pub const RONDO_DEVICE_HEALTH_STOPPED: u32 = 2;
pub const RONDO_DEVICE_HEALTH_TRANSITIONING: u32 = 3;

pub const RONDO_BACKEND_AUTO: u32 = 0;
pub const RONDO_BACKEND_WASAPI_SHARED: u32 = 1;
pub const RONDO_BACKEND_WASAPI_EXCLUSIVE: u32 = 2;
pub const RONDO_BACKEND_DSOUND: u32 = 3;
pub const RONDO_BACKEND_WINMM: u32 = 4;
pub const RONDO_BACKEND_NULL: u32 = 5;

extern "C" {
    pub fn rondo_audio_engine_create(backend_type: c_uint, device_id: *const c_char) -> *mut RondoAudioEngine;
    pub fn rondo_audio_engine_create_ex(
        backend_type: c_uint,
        buffer_latency_ms: c_uint,
        gapless_enabled: u32,
        device_id: *const c_char,
    ) -> *mut RondoAudioEngine;
    pub fn rondo_audio_engine_destroy(engine: *mut RondoAudioEngine);
    pub fn rondo_audio_engine_get_effective_backend(engine: *mut RondoAudioEngine) -> c_uint;
    pub fn rondo_audio_engine_did_exclusive_fallback(engine: *mut RondoAudioEngine) -> u32;
    pub fn rondo_audio_engine_get_buffer_latency_ms(engine: *mut RondoAudioEngine) -> c_uint;
    pub fn rondo_audio_engine_get_actual_buffer_latency_ms(engine: *mut RondoAudioEngine) -> c_uint;
    pub fn rondo_audio_engine_get_effective_device_id(engine: *mut RondoAudioEngine) -> *const c_char;
    pub fn rondo_audio_engine_get_effective_device_name(engine: *mut RondoAudioEngine) -> *const c_char;
    pub fn rondo_audio_engine_did_device_fallback(engine: *mut RondoAudioEngine) -> u32;
    pub fn rondo_enumerate_playback_devices(
        backend_type: c_uint,
        out_devices: *mut RondoPlaybackDeviceInfo,
        max_devices: c_uint,
        out_count: *mut c_uint,
    ) -> MaResult;
    pub fn rondo_audio_engine_set_gapless_enabled(engine: *mut RondoAudioEngine, enabled: u32);
    pub fn rondo_audio_engine_set_active_end_ms(engine: *mut RondoAudioEngine, end_ms: c_uint);
    pub fn rondo_audio_engine_get_device_health(engine: *mut RondoAudioEngine, out_heartbeat: *mut c_uint) -> c_uint;
    pub fn rondo_audio_engine_recover_device(engine: *mut RondoAudioEngine) -> MaResult;
    pub fn rondo_audio_engine_stop_device(engine: *mut RondoAudioEngine) -> MaResult;
    pub fn rondo_audio_engine_load_file(engine: *mut RondoAudioEngine, file_path: *const c_char) -> MaResult;
    pub fn rondo_audio_engine_preload_next(
        engine: *mut RondoAudioEngine,
        file_path: *const c_char,
        start_ms: c_uint,
        end_ms: c_uint,
        replay_gain_linear: c_float,
    ) -> MaResult;
    pub fn rondo_audio_engine_clear_next(engine: *mut RondoAudioEngine);
    pub fn rondo_audio_engine_poll_gapless_transition(engine: *mut RondoAudioEngine) -> c_uint;
    pub fn rondo_audio_engine_play(engine: *mut RondoAudioEngine) -> MaResult;
    pub fn rondo_audio_engine_pause(engine: *mut RondoAudioEngine) -> MaResult;
    pub fn rondo_audio_engine_stop(engine: *mut RondoAudioEngine) -> MaResult;
    pub fn rondo_audio_engine_seek(engine: *mut RondoAudioEngine, position_ms: c_uint) -> MaResult;
    pub fn rondo_audio_engine_get_position_ms(engine: *mut RondoAudioEngine) -> c_uint;
    pub fn rondo_audio_engine_get_duration_ms(engine: *mut RondoAudioEngine) -> c_uint;
    pub fn rondo_audio_engine_is_playing(engine: *mut RondoAudioEngine) -> u32;
    pub fn rondo_audio_engine_is_at_end(engine: *mut RondoAudioEngine) -> u32;
    pub fn rondo_audio_engine_set_volume(engine: *mut RondoAudioEngine, volume: c_float);
    pub fn rondo_audio_engine_get_volume(engine: *mut RondoAudioEngine) -> c_float;
    pub fn rondo_audio_engine_set_slot_replay_gain_linear(
        engine: *mut RondoAudioEngine,
        for_next: u32,
        linear: c_float,
    );
    pub fn rondo_audio_engine_set_eq_band(engine: *mut RondoAudioEngine, band_idx: c_uint, gain_db: c_float);
    pub fn rondo_audio_engine_set_eq_enabled(engine: *mut RondoAudioEngine, enabled: u32);
    pub fn rondo_audio_engine_set_eq_preamp_enabled(engine: *mut RondoAudioEngine, enabled: u32);
    pub fn rondo_audio_engine_set_ab_repeat(engine: *mut RondoAudioEngine, active: u32, a_ms: c_uint, b_ms: c_uint);
    pub fn rondo_audio_engine_get_sample_rate(engine: *mut RondoAudioEngine) -> c_uint;
    pub fn rondo_audio_engine_get_device_internal_sample_rate(engine: *mut RondoAudioEngine) -> c_uint;
    pub fn rondo_audio_engine_get_fft_samples(engine: *mut RondoAudioEngine, out_samples: *mut c_float, count: c_uint);
    pub fn rondo_extract_waveform_peaks(
        file_path: *const c_char,
        start_ms: c_uint,
        end_ms: c_uint,
        num_bins: c_uint,
        out_bins: *mut c_float,
    ) -> MaResult;
    pub fn rondo_decode_stereo_16k(
        file_path: *const c_char,
        start_ms: c_uint,
        end_ms: c_uint,
        out_interleaved: *mut *mut c_float,
        out_frames: *mut u64,
    ) -> MaResult;
    pub fn rondo_free_pcm_buffer(ptr: *mut c_float);
}
