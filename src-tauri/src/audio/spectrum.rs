use std::f32::consts::PI;

pub const FFT_SIZE: usize = 2048;
pub const SPECTRUM_BANDS: usize = 128;

const F_MIN: f32 = 31.25;
const F_MAX: f32 = 16000.0;
const NOISE_GATE_DBFS: f32 = -82.0;
const MIN_DISPLAY_DB: f32 = -62.0;
const MAX_DISPLAY_DB: f32 = -8.0;
const TILT_DB_PER_OCTAVE: f32 = 3.0;
const TILT_REF_HZ: f32 = 1000.0;
const TILT_MIN_DB: f32 = -9.0;
const TILT_MAX_DB: f32 = 10.5;
const ATTACK_ALPHA: f32 = 0.66;
const DECAY_ALPHA: f32 = 0.26;

/// 2048 点实时 FFT 频谱处理器，按 ISO 对数频率分桶并施加高频斜率补偿与涨快落慢平滑。
pub struct SpectrumProcessor {
    hann_window: [f32; FFT_SIZE],
    smoothed_bands: [f32; SPECTRUM_BANDS],
}

impl SpectrumProcessor {
    pub fn new() -> Self {
        let mut hann_window = [0.0f32; FFT_SIZE];
        for i in 0..FFT_SIZE {
            hann_window[i] = 0.5 * (1.0 - (2.0 * PI * i as f32 / (FFT_SIZE as f32 - 1.0)).cos());
        }

        Self {
            hann_window,
            smoothed_bands: [0.0f32; SPECTRUM_BANDS],
        }
    }

    /// 对 2048 点单声道 PCM 样本加汉宁窗执行 FFT，按实际采样率映射为 31.25Hz–16kHz 128 段对数频谱能量（值域 `[0.0, 1.0]`）。
    pub fn compute_spectrum(
        &mut self,
        samples: &[f32; FFT_SIZE],
        sample_rate: u32,
    ) -> [f32; SPECTRUM_BANDS] {
        let mut real = [0.0f32; FFT_SIZE];
        let mut imag = [0.0f32; FFT_SIZE];

        for i in 0..FFT_SIZE {
            real[i] = samples[i] * self.hann_window[i];
            imag[i] = 0.0;
        }

        radix2_fft(&mut real, &mut imag);

        let nyquist_len = FFT_SIZE / 2;
        let nyquist_idx = nyquist_len - 1;
        // 汉宁窗相干增益为 0.5，单边幅度乘子为 2/N，故 N*0.25 可将满幅正弦波归一化至 ~1.0 (0 dBFS)
        let norm_scale = 1.0 / (FFT_SIZE as f32 * 0.25);
        let mut magnitudes = [0.0f32; FFT_SIZE / 2];
        for i in 0..nyquist_len {
            magnitudes[i] = (real[i] * real[i] + imag[i] * imag[i]).sqrt() * norm_scale;
        }

        let fs = if sample_rate >= 8000 {
            sample_rate as f32
        } else {
            48000.0
        };
        let bin_hz = fs / FFT_SIZE as f32;
        let total_octaves = (F_MAX / F_MIN).log2();
        let step_oct = total_octaves / (SPECTRUM_BANDS - 1) as f32;

        let mut current_bands = [0.0f32; SPECTRUM_BANDS];
        for b in 0..SPECTRUM_BANDS {
            let f_center = F_MIN * 2.0f32.powf(b as f32 * step_oct);
            if f_center > fs * 0.495 {
                current_bands[b] = 0.0;
                continue;
            }
            let f_low = (f_center * 2.0f32.powf(-0.5 * step_oct)).max(bin_hz);
            let f_high = (f_center * 2.0f32.powf(0.5 * step_oct)).min(fs * 0.495);

            let bin_center = (f_center / bin_hz).clamp(1.0, nyquist_idx as f32);
            let bin_low = (f_low / bin_hz).clamp(1.0, nyquist_idx as f32);
            let bin_high = (f_high / bin_hz).clamp(bin_low, nyquist_idx as f32);

            let mag = if bin_high - bin_low < 1.0 {
                let lo = bin_center.floor() as usize;
                let hi = (lo + 1).min(nyquist_idx);
                let frac = bin_center - lo as f32;
                magnitudes[lo] * (1.0 - frac) + magnitudes[hi] * frac
            } else {
                let start_idx = bin_low.floor() as usize;
                let end_idx = (bin_high.ceil() as usize).min(nyquist_idx);
                let mut sum_sq = 0.0f32;
                let mut peak = 0.0f32;
                let count = (end_idx - start_idx + 1) as f32;
                for i in start_idx..=end_idx {
                    let m = magnitudes[i];
                    sum_sq += m * m;
                    if m > peak {
                        peak = m;
                    }
                }
                let rms = (sum_sq / count).sqrt();
                0.50 * rms + 0.50 * peak
            };

            let db = 20.0 * mag.max(1e-7).log10();
            if db <= NOISE_GATE_DBFS {
                current_bands[b] = 0.0;
            } else {
                let tilt_db = (TILT_DB_PER_OCTAVE * (f_center / TILT_REF_HZ).log2())
                    .clamp(TILT_MIN_DB, TILT_MAX_DB);
                current_bands[b] =
                    ((db + tilt_db - MIN_DISPLAY_DB) / (MAX_DISPLAY_DB - MIN_DISPLAY_DB)).clamp(0.0, 1.0);
            }
        }

        for b in 0..SPECTRUM_BANDS {
            let target = current_bands[b];
            if target > self.smoothed_bands[b] {
                self.smoothed_bands[b] =
                    self.smoothed_bands[b] * (1.0 - ATTACK_ALPHA) + target * ATTACK_ALPHA;
            } else {
                self.smoothed_bands[b] =
                    self.smoothed_bands[b] * (1.0 - DECAY_ALPHA) + target * DECAY_ALPHA;
            }
        }

        self.smoothed_bands
    }
}

fn radix2_fft(real: &mut [f32; FFT_SIZE], imag: &mut [f32; FFT_SIZE]) {
    // 码位倒序置换
    let mut j = 0;
    for i in 0..FFT_SIZE - 1 {
        if i < j {
            real.swap(i, j);
            imag.swap(i, j);
        }
        let mut k = FFT_SIZE / 2;
        while k <= j {
            j -= k;
            k /= 2;
        }
        j += k;
    }

    // 原位蝶形运算
    let mut len = 2;
    while len <= FFT_SIZE {
        let half_len = len / 2;
        let angle = -2.0 * PI / len as f32;
        let w_step_re = angle.cos();
        let w_step_im = angle.sin();

        let mut i = 0;
        while i < FFT_SIZE {
            let mut w_re = 1.0;
            let mut w_im = 0.0;

            for k in 0..half_len {
                let u_re = real[i + k];
                let u_im = imag[i + k];

                let v_re = real[i + k + half_len] * w_re - imag[i + k + half_len] * w_im;
                let v_im = real[i + k + half_len] * w_im + imag[i + k + half_len] * w_re;

                real[i + k] = u_re + v_re;
                imag[i + k] = u_im + v_im;
                real[i + k + half_len] = u_re - v_re;
                imag[i + k + half_len] = u_im - v_im;

                let next_w_re = w_re * w_step_re - w_im * w_step_im;
                let next_w_im = w_re * w_step_im + w_im * w_step_re;
                w_re = next_w_re;
                w_im = next_w_im;
            }
            i += len;
        }
        len *= 2;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_spectrum_processor() {
        let mut sp = SpectrumProcessor::new();
        let samples = [0.0f32; FFT_SIZE];
        let bands = sp.compute_spectrum(&samples, 48000);
        assert_eq!(bands.len(), SPECTRUM_BANDS);
        assert!(bands.iter().all(|&v| v == 0.0));
    }

    #[test]
    fn test_logarithmic_frequency_alignment_1khz_and_8khz() {
        let sample_rate = 48000u32;

        let mut sp_1k = SpectrumProcessor::new();
        let mut s_1k = [0.0f32; FFT_SIZE];
        for i in 0..FFT_SIZE {
            s_1k[i] = 0.5 * (2.0 * PI * 1000.0 * i as f32 / sample_rate as f32).sin();
        }
        let bands_1k = sp_1k.compute_spectrum(&s_1k, sample_rate);
        let peak_1k = bands_1k
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .unwrap()
            .0;
        // 1kHz 在 31.25Hz..16kHz (9 octaves) 第 5 个倍频程：round(5/9 * 127) = 71
        assert!((peak_1k as isize - 71).abs() <= 1, "peak_1k={peak_1k}");

        let mut sp_8k = SpectrumProcessor::new();
        let mut s_8k = [0.0f32; FFT_SIZE];
        for i in 0..FFT_SIZE {
            // 约 -24 dBFS 高频正弦波，验证对数映射与高频补偿可见性
            s_8k[i] = 0.063 * (2.0 * PI * 8000.0 * i as f32 / sample_rate as f32).sin();
        }
        let bands_8k = sp_8k.compute_spectrum(&s_8k, sample_rate);
        let (peak_8k, &val_8k) = bands_8k
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .unwrap();
        // 8kHz 在第 8 个倍频程：round(8/9 * 127) = 113
        assert!((peak_8k as isize - 113).abs() <= 1, "peak_8k={peak_8k}");
        assert!(val_8k > 0.4, "val_8k={val_8k}");
    }

    #[test]
    fn test_low_sample_rate_above_nyquist_is_zero() {
        let sample_rate = 16000u32;
        let mut sp = SpectrumProcessor::new();
        let mut samples = [0.0f32; FFT_SIZE];
        for i in 0..FFT_SIZE {
            // 7.5kHz 接近 16kHz 的奈奎斯特极限，应不导致 8kHz 以上频段被镜像拉高
            samples[i] = 0.5 * (2.0 * PI * 7500.0 * i as f32 / sample_rate as f32).sin();
        }
        let bands = sp.compute_spectrum(&samples, sample_rate);
        let total_octaves = (F_MAX / F_MIN).log2();
        let step_oct = total_octaves / (SPECTRUM_BANDS - 1) as f32;
        for b in 0..SPECTRUM_BANDS {
            let f_center = F_MIN * 2.0f32.powf(b as f32 * step_oct);
            if f_center > sample_rate as f32 * 0.495 {
                assert_eq!(bands[b], 0.0, "band {b} ({f_center}Hz) should be 0 above Nyquist");
            }
        }
    }
}
