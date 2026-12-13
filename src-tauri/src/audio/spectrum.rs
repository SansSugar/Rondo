use std::f32::consts::PI;
use std::sync::Arc;
use realfft::{num_complex::Complex, RealFftPlanner, RealToComplex};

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
const SETTLED_THRESHOLD: f32 = 1e-4;

#[derive(Clone, Copy)]
enum BandMapping {
    AboveNyquist,
    Interpolate { lo: usize, hi: usize, frac: f32 },
    Range { start: usize, end: usize, inv_count: f32 },
}

#[derive(Clone, Copy)]
struct BandLutEntry {
    mapping: BandMapping,
    tilt_minus_min_db: f32,
}

/// 2048 点实时 FFT 频谱处理器，基于 SIMD 实数 FFT 与按采样率缓存的对数分桶查表。
pub struct SpectrumProcessor {
    hann_window: [f32; FFT_SIZE],
    smoothed_bands: [f32; SPECTRUM_BANDS],
    settled: bool,
    r2c: Arc<dyn RealToComplex<f32>>,
    fft_in: Vec<f32>,
    fft_out: Vec<Complex<f32>>,
    fft_scratch: Vec<Complex<f32>>,
    power_buf: [f32; FFT_SIZE / 2],
    cached_sample_rate: u32,
    band_lut: [BandLutEntry; SPECTRUM_BANDS],
}

impl Default for SpectrumProcessor {
    fn default() -> Self {
        Self::new()
    }
}

impl SpectrumProcessor {
    pub fn new() -> Self {
        let mut hann_window = [0.0f32; FFT_SIZE];
        for (i, slot) in hann_window.iter_mut().enumerate() {
            *slot = 0.5 * (1.0 - (2.0 * PI * i as f32 / (FFT_SIZE as f32 - 1.0)).cos());
        }

        let mut planner = RealFftPlanner::<f32>::new();
        let r2c = planner.plan_fft_forward(FFT_SIZE);
        let fft_in = r2c.make_input_vec();
        let fft_out = r2c.make_output_vec();
        let fft_scratch = r2c.make_scratch_vec();

        let mut proc = Self {
            hann_window,
            smoothed_bands: [0.0f32; SPECTRUM_BANDS],
            settled: true,
            r2c,
            fft_in,
            fft_out,
            fft_scratch,
            power_buf: [0.0f32; FFT_SIZE / 2],
            cached_sample_rate: 0,
            band_lut: [BandLutEntry {
                mapping: BandMapping::AboveNyquist,
                tilt_minus_min_db: 0.0,
            }; SPECTRUM_BANDS],
        };
        proc.ensure_band_lut(48000);
        proc
    }

    pub fn is_settled(&self) -> bool {
        self.settled
    }

    /// 立即清零频谱平滑状态（用于主窗口隐藏且暂停时清除残余能量）。
    pub fn reset(&mut self) {
        self.smoothed_bands.fill(0.0);
        self.settled = true;
    }

    /// 暂停或静音时的零 FFT 衰减路径；返回 `(bands, settled)`，`settled == true` 表示已完全归零静止。
    pub fn decay_only(&mut self) -> ([f32; SPECTRUM_BANDS], bool) {
        if self.settled {
            return (self.smoothed_bands, true);
        }
        let decay_mul = 1.0 - DECAY_ALPHA;
        let mut any_nonzero = false;
        for b in &mut self.smoothed_bands {
            let next = *b * decay_mul;
            if next < SETTLED_THRESHOLD {
                *b = 0.0;
            } else {
                *b = next;
                any_nonzero = true;
            }
        }
        self.settled = !any_nonzero;
        (self.smoothed_bands, self.settled)
    }

    fn ensure_band_lut(&mut self, sample_rate: u32) {
        let fs_u32 = if sample_rate >= 8000 { sample_rate } else { 48000 };
        if self.cached_sample_rate == fs_u32 {
            return;
        }
        self.cached_sample_rate = fs_u32;

        let fs = fs_u32 as f32;
        let bin_hz = fs / FFT_SIZE as f32;
        let nyquist_idx = FFT_SIZE / 2 - 1;
        let total_octaves = (F_MAX / F_MIN).log2();
        let step_oct = total_octaves / (SPECTRUM_BANDS - 1) as f32;
        let half_step_down = 2.0f32.powf(-0.5 * step_oct);
        let half_step_up = 2.0f32.powf(0.5 * step_oct);

        for b in 0..SPECTRUM_BANDS {
            let f_center = F_MIN * 2.0f32.powf(b as f32 * step_oct);
            if f_center > fs * 0.495 {
                self.band_lut[b] = BandLutEntry {
                    mapping: BandMapping::AboveNyquist,
                    tilt_minus_min_db: 0.0,
                };
                continue;
            }
            let f_low = (f_center * half_step_down).max(bin_hz);
            let f_high = (f_center * half_step_up).min(fs * 0.495);

            let bin_center = (f_center / bin_hz).clamp(1.0, nyquist_idx as f32);
            let bin_low = (f_low / bin_hz).clamp(1.0, nyquist_idx as f32);
            let bin_high = (f_high / bin_hz).clamp(bin_low, nyquist_idx as f32);

            let mapping = if bin_high - bin_low < 1.0 {
                let lo = bin_center.floor() as usize;
                let hi = (lo + 1).min(nyquist_idx);
                BandMapping::Interpolate {
                    lo,
                    hi,
                    frac: bin_center - lo as f32,
                }
            } else {
                let start = bin_low.floor() as usize;
                let end = (bin_high.ceil() as usize).min(nyquist_idx);
                BandMapping::Range {
                    start,
                    end,
                    inv_count: 1.0 / (end - start + 1) as f32,
                }
            };

            let tilt_db = (TILT_DB_PER_OCTAVE * (f_center / TILT_REF_HZ).log2())
                .clamp(TILT_MIN_DB, TILT_MAX_DB);
            self.band_lut[b] = BandLutEntry {
                mapping,
                tilt_minus_min_db: tilt_db - MIN_DISPLAY_DB,
            };
        }
    }

    /// 对 2048 点单声道 PCM 样本加汉宁窗执行实数 FFT，按实际采样率映射为 31.25Hz–16kHz 128 段对数频谱能量（值域 `[0.0, 1.0]`）。
    pub fn compute_spectrum(
        &mut self,
        samples: &[f32; FFT_SIZE],
        sample_rate: u32,
    ) -> [f32; SPECTRUM_BANDS] {
        self.ensure_band_lut(sample_rate);

        for (dst, (&sample, &win)) in self
            .fft_in
            .iter_mut()
            .zip(samples.iter().zip(self.hann_window.iter()))
        {
            *dst = sample * win;
        }

        let _ = self.r2c.process_with_scratch(
            &mut self.fft_in,
            &mut self.fft_out,
            &mut self.fft_scratch,
        );

        let nyquist_len = FFT_SIZE / 2;
        // 汉宁窗相干增益为 0.5，单边幅度乘子为 2/N，故 N*0.25 可将满幅正弦波归一化至 ~1.0 (0 dBFS)
        let norm_scale = 1.0 / (FFT_SIZE as f32 * 0.25);
        let norm_scale_sq = norm_scale * norm_scale;
        for (dst, c) in self.power_buf.iter_mut().zip(self.fft_out.iter().take(nyquist_len)) {
            *dst = (c.re * c.re + c.im * c.im) * norm_scale_sq;
        }

        let inv_span = 1.0 / (MAX_DISPLAY_DB - MIN_DISPLAY_DB);
        let mut any_nonzero = false;

        for (entry, smoothed) in self.band_lut.iter().zip(self.smoothed_bands.iter_mut()) {
            let target = match entry.mapping {
                BandMapping::AboveNyquist => 0.0,
                BandMapping::Interpolate { lo, hi, frac } => {
                    let mag =
                        self.power_buf[lo].sqrt() * (1.0 - frac) + self.power_buf[hi].sqrt() * frac;
                    let db = 20.0 * mag.max(1e-7).log10();
                    if db <= NOISE_GATE_DBFS {
                        0.0
                    } else {
                        ((db + entry.tilt_minus_min_db) * inv_span).clamp(0.0, 1.0)
                    }
                }
                BandMapping::Range {
                    start,
                    end,
                    inv_count,
                } => {
                    let mut sum_sq = 0.0f32;
                    let mut peak_sq = 0.0f32;
                    for &p in &self.power_buf[start..=end] {
                        sum_sq += p;
                        if p > peak_sq {
                            peak_sq = p;
                        }
                    }
                    let mag = 0.50 * (sum_sq * inv_count).sqrt() + 0.50 * peak_sq.sqrt();
                    let db = 20.0 * mag.max(1e-7).log10();
                    if db <= NOISE_GATE_DBFS {
                        0.0
                    } else {
                        ((db + entry.tilt_minus_min_db) * inv_span).clamp(0.0, 1.0)
                    }
                }
            };

            let prev = *smoothed;
            let next = if target > prev {
                prev * (1.0 - ATTACK_ALPHA) + target * ATTACK_ALPHA
            } else {
                prev * (1.0 - DECAY_ALPHA) + target * DECAY_ALPHA
            };
            if next < SETTLED_THRESHOLD {
                *smoothed = 0.0;
            } else {
                *smoothed = next;
                any_nonzero = true;
            }
        }

        self.settled = !any_nonzero;
        self.smoothed_bands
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
        for (i, slot) in s_1k.iter_mut().enumerate() {
            *slot = 0.5 * (2.0 * PI * 1000.0 * i as f32 / sample_rate as f32).sin();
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
        for (i, slot) in s_8k.iter_mut().enumerate() {
            // 约 -24 dBFS 高频正弦波，验证对数映射与高频补偿可见性
            *slot = 0.063 * (2.0 * PI * 8000.0 * i as f32 / sample_rate as f32).sin();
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
        for (i, slot) in samples.iter_mut().enumerate() {
            // 7.5kHz 接近 16kHz 的奈奎斯特极限，应不导致 8kHz 以上频段被镜像拉高
            *slot = 0.5 * (2.0 * PI * 7500.0 * i as f32 / sample_rate as f32).sin();
        }
        let bands = sp.compute_spectrum(&samples, sample_rate);
        let total_octaves = (F_MAX / F_MIN).log2();
        let step_oct = total_octaves / (SPECTRUM_BANDS - 1) as f32;
        for (b, &band_val) in bands.iter().enumerate() {
            let f_center = F_MIN * 2.0f32.powf(b as f32 * step_oct);
            if f_center > sample_rate as f32 * 0.495 {
                assert_eq!(band_val, 0.0, "band {b} ({f_center}Hz) should be 0 above Nyquist");
            }
        }
    }

    #[test]
    fn test_decay_only_reaches_settled_zero() {
        let sample_rate = 48000u32;
        let mut sp = SpectrumProcessor::new();
        let mut samples = [0.0f32; FFT_SIZE];
        for (i, slot) in samples.iter_mut().enumerate() {
            *slot = 0.5 * (2.0 * PI * 1000.0 * i as f32 / sample_rate as f32).sin();
        }
        let initial = sp.compute_spectrum(&samples, sample_rate);
        assert!(!sp.is_settled());
        let mut prev_max = initial.iter().copied().fold(0.0f32, f32::max);
        assert!(prev_max > 0.3);

        let mut reached_settled = false;
        for _ in 0..64 {
            let (bands, settled) = sp.decay_only();
            let cur_max = bands.iter().copied().fold(0.0f32, f32::max);
            assert!(cur_max <= prev_max + 1e-6);
            prev_max = cur_max;
            if settled {
                assert!(bands.iter().all(|&v| v == 0.0));
                reached_settled = true;
                break;
            }
        }
        assert!(reached_settled, "decay_only should converge to settled zero within 64 frames");
    }

    #[test]
    fn test_dynamic_sample_rate_switch_rebuilds_lut() {
        let mut sp = SpectrumProcessor::new();

        let mut s_48k = [0.0f32; FFT_SIZE];
        for (i, slot) in s_48k.iter_mut().enumerate() {
            *slot = 0.5 * (2.0 * PI * 8000.0 * i as f32 / 48000.0).sin();
        }
        let bands_48k = sp.compute_spectrum(&s_48k, 48000);
        let peak_8k = bands_48k
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .unwrap()
            .0;
        assert!((peak_8k as isize - 113).abs() <= 1, "peak_8k={peak_8k}");

        // 同一实例切换至 16kHz 采样率，1kHz 峰值应重新对齐且 >7.92kHz 频段应归零
        sp.reset();
        let mut s_16k = [0.0f32; FFT_SIZE];
        for (i, slot) in s_16k.iter_mut().enumerate() {
            *slot = 0.5 * (2.0 * PI * 1000.0 * i as f32 / 16000.0).sin();
        }
        let bands_16k = sp.compute_spectrum(&s_16k, 16000);
        let peak_1k = bands_16k
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .unwrap()
            .0;
        assert!((peak_1k as isize - 71).abs() <= 1, "peak_1k={peak_1k}");

        let total_octaves = (F_MAX / F_MIN).log2();
        let step_oct = total_octaves / (SPECTRUM_BANDS - 1) as f32;
        for (b, &band_val) in bands_16k.iter().enumerate() {
            let f_center = F_MIN * 2.0f32.powf(b as f32 * step_oct);
            if f_center > 16000.0 * 0.495 {
                assert_eq!(band_val, 0.0, "band {b} ({f_center}Hz) should be 0 above 16kHz Nyquist");
            }
        }
    }
}
