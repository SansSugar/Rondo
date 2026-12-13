pub mod device;
pub mod dsp;
pub mod engine;
pub mod ffi;
pub mod spectrum;
pub mod waveform;

#[cfg(test)]
mod tests;

pub use device::{
    backend_code_to_str, backend_str_to_code, enumerate_playback_devices, AudioOutputDevice,
    AudioOutputStatus,
};
pub use dsp::{
    compute_replay_gain_linear, replay_gain_to_linear, AbRepeatState, EqPreset, ReplayGainInfo,
    EQ_BAND_COUNT, EQ_FREQUENCIES,
};
pub use engine::{AudioEngine, AudioError};
pub use spectrum::{SpectrumProcessor, FFT_SIZE, SPECTRUM_BANDS};
pub use waveform::extract_waveform_peaks;
