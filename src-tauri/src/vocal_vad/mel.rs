use std::f32::consts::PI;
use std::sync::Arc;
use realfft::{num_complex::Complex, RealFftPlanner, RealToComplex};

pub const SR: usize = 16_000;
pub const N_FFT: usize = 1024;
pub const N_FREQS: usize = N_FFT / 2 + 1;
pub const HOP: usize = 640; // 40ms @ 16kHz
pub const N_MELS: usize = 40;
pub const FEAT_DIM: usize = N_MELS * 2;
pub const F_MIN: f32 = 60.0;
pub const F_MAX: f32 = 7600.0;
pub const DB_MID_OFFSET: f32 = 50.0;
pub const DB_MID_SCALE: f32 = 25.0;
pub const MS_DIFF_SCALE: f32 = 20.0;
pub const FEAT_CLIP: f32 = 2.5;

#[inline]
fn hz_to_mel(hz: f32) -> f32 {
    2595.0 * (1.0 + hz / 700.0).log10()
}

#[inline]
fn mel_to_hz(mel: f32) -> f32 {
    700.0 * (10.0f32.powf(mel / 2595.0) - 1.0)
}

#[inline]
fn reflect_index(mut idx: isize, len: usize) -> usize {
    if len <= 1 {
        return 0;
    }
    let max_idx = (len - 1) as isize;
    while idx < 0 || idx > max_idx {
        if idx < 0 {
            idx = -idx;
        } else {
            idx = 2 * max_idx - idx;
        }
    }
    idx as usize
}

/// 稀疏三角梅尔滤波器单行，跳过全零频点加速矩阵乘。
struct MelBand {
    start_bin: usize,
    weights: Vec<f32>,
}

/// 16 kHz 立体声 Mid/Side 40-bin Log-Mel 提取器（与 Python 训练端 `torch.stft(..., center=True)` 1:1 对齐）。
pub struct MelExtractor {
    window: [f32; N_FFT],
    inv_win_norm: f32,
    bands: Vec<MelBand>,
    r2c: Arc<dyn RealToComplex<f32>>,
    fft_in: Vec<f32>,
    fft_out: Vec<Complex<f32>>,
    fft_scratch: Vec<Complex<f32>>,
    pow_mid: [f32; N_FREQS],
    pow_side: [f32; N_FREQS],
}

impl Default for MelExtractor {
    fn default() -> Self {
        Self::new()
    }
}

impl MelExtractor {
    pub fn new() -> Self {
        let mut window = [0.0f32; N_FFT];
        let mut win_norm = 0.0f32;
        for (i, slot) in window.iter_mut().enumerate() {
            let w = 0.5 * (1.0 - (2.0 * PI * i as f32 / N_FFT as f32).cos());
            *slot = w;
            win_norm += w * w;
        }
        let inv_win_norm = 1.0 / win_norm.max(1e-6);

        let nyquist = SR as f32 / 2.0;
        let mel_min = hz_to_mel(F_MIN);
        let mel_max = hz_to_mel(F_MAX);
        let mut hz_points = Vec::with_capacity(N_MELS + 2);
        for i in 0..(N_MELS + 2) {
            let m = mel_min + (mel_max - mel_min) * (i as f32 / (N_MELS + 1) as f32);
            hz_points.push(mel_to_hz(m));
        }

        let mut bands = Vec::with_capacity(N_MELS);
        for m in 0..N_MELS {
            let left = hz_points[m];
            let center = hz_points[m + 1];
            let right = hz_points[m + 2];
            let up_den = (center - left).max(1e-6);
            let down_den = (right - center).max(1e-6);

            let mut start_bin = N_FREQS;
            let mut end_bin = 0usize;
            let mut full = [0.0f32; N_FREQS];
            for (k, slot) in full.iter_mut().enumerate() {
                let freq = nyquist * (k as f32 / (N_FREQS - 1) as f32);
                let up = (freq - left) / up_den;
                let down = (right - freq) / down_den;
                let w = up.min(down).max(0.0);
                if w > 0.0 {
                    *slot = w;
                    if k < start_bin {
                        start_bin = k;
                    }
                    end_bin = k + 1;
                }
            }
            if start_bin < end_bin {
                bands.push(MelBand {
                    start_bin,
                    weights: full[start_bin..end_bin].to_vec(),
                });
            } else {
                bands.push(MelBand {
                    start_bin: 0,
                    weights: Vec::new(),
                });
            }
        }

        let mut planner = RealFftPlanner::<f32>::new();
        let r2c = planner.plan_fft_forward(N_FFT);
        let fft_in = r2c.make_input_vec();
        let fft_out = r2c.make_output_vec();
        let fft_scratch = r2c.make_scratch_vec();

        Self {
            window,
            inv_win_norm,
            bands,
            r2c,
            fft_in,
            fft_out,
            fft_scratch,
            pow_mid: [0.0f32; N_FREQS],
            pow_side: [0.0f32; N_FREQS],
        }
    }

    /// 输入 16 kHz 双声道交错 PCM `[L0, R0, L1, R1, ...]`，返回 `(num_frames, flattened [T * 80])`。
    pub fn extract_interleaved(&mut self, interleaved: &[f32]) -> (usize, Vec<f32>) {
        let num_samples = interleaved.len() / 2;
        if num_samples == 0 {
            return (0, Vec::new());
        }

        let pad = (N_FFT / 2) as isize;
        let num_frames = num_samples / HOP + 1;
        let mut out = vec![0.0f32; num_frames * FEAT_DIM];

        for t in 0..num_frames {
            let center_start = (t * HOP) as isize - pad;

            // Mid 通道 FFT
            for (n, dst) in self.fft_in.iter_mut().enumerate() {
                let s_idx = reflect_index(center_start + n as isize, num_samples);
                let l = interleaved[s_idx * 2];
                let r = interleaved[s_idx * 2 + 1];
                *dst = 0.5 * (l + r) * self.window[n];
            }
            let _ = self.r2c.process_with_scratch(
                &mut self.fft_in,
                &mut self.fft_out,
                &mut self.fft_scratch,
            );
            for (dst, c) in self.pow_mid.iter_mut().zip(self.fft_out.iter()) {
                *dst = (c.re * c.re + c.im * c.im) * self.inv_win_norm;
            }

            // Side 通道 FFT
            for (n, dst) in self.fft_in.iter_mut().enumerate() {
                let s_idx = reflect_index(center_start + n as isize, num_samples);
                let l = interleaved[s_idx * 2];
                let r = interleaved[s_idx * 2 + 1];
                *dst = 0.5 * (l - r) * self.window[n];
            }
            let _ = self.r2c.process_with_scratch(
                &mut self.fft_in,
                &mut self.fft_out,
                &mut self.fft_scratch,
            );
            for (dst, c) in self.pow_side.iter_mut().zip(self.fft_out.iter()) {
                *dst = (c.re * c.re + c.im * c.im) * self.inv_win_norm;
            }

            let row_base = t * FEAT_DIM;
            for (m, band) in self.bands.iter().enumerate() {
                let mut e_mid = 0.0f32;
                let mut e_side = 0.0f32;
                for (j, &w) in band.weights.iter().enumerate() {
                    let bin = band.start_bin + j;
                    e_mid += w * self.pow_mid[bin];
                    e_side += w * self.pow_side[bin];
                }
                let db_mid = 10.0 * e_mid.max(1e-10).log10();
                let db_side = 10.0 * e_side.max(1e-10).log10();
                out[row_base + m] = ((db_mid + DB_MID_OFFSET) / DB_MID_SCALE).clamp(-FEAT_CLIP, FEAT_CLIP);
                out[row_base + N_MELS + m] = ((db_mid - db_side) / MS_DIFF_SCALE).clamp(-FEAT_CLIP, FEAT_CLIP);
            }
        }

        (num_frames, out)
    }
}
