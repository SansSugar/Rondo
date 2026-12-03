pub mod dsp;
pub mod engine;
pub mod ffi;
pub mod spectrum;

pub use dsp::{
    compute_replay_gain_linear, replay_gain_to_linear, AbRepeatState, EqPreset, ReplayGainInfo,
    EQ_BAND_COUNT, EQ_FREQUENCIES,
};
pub use engine::{
    backend_code_to_str, backend_str_to_code, enumerate_playback_devices, extract_waveform_peaks,
    AudioEngine, AudioError, AudioOutputDevice, AudioOutputStatus,
};
pub use spectrum::{SpectrumProcessor, FFT_SIZE, SPECTRUM_BANDS};
