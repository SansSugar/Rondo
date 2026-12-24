mod crnn;
mod mel;
pub mod prewarm;

#[cfg(test)]
mod tests;

pub use prewarm::VocalCurveCoordinator;

use std::ffi::CString;
use std::sync::OnceLock;
use serde::{Deserialize, Serialize};

use crate::audio::ffi::{rondo_decode_stereo_16k, rondo_free_pcm_buffer, MA_SUCCESS};
use crnn::VocalCrnnModel;
use mel::MelExtractor;

pub const VOCAL_FRAME_MS: u32 = 40;

const VAD_LIGHT_JSON: &[u8] = include_bytes!("../../assets/vocal-model/vad_light.json");
const VAD_LIGHT_BIN: &[u8] = include_bytes!("../../assets/vocal-model/vad_light.bin");
const VAD_MID_JSON: &[u8] = include_bytes!("../../assets/vocal-model/vad_mid.json");
const VAD_MID_BIN: &[u8] = include_bytes!("../../assets/vocal-model/vad_mid.bin");

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct VocalCurveDto {
    pub track_id: i64,
    pub frame_ms: u32,
    pub probs_u8: Vec<u8>,
    pub flux_u8: Vec<u8>,
}

/// 静态嵌入的 40ms 2D-CRNN 双模型集成引擎（`0.4 * vad_light + 0.6 * vad_mid`，总计 266 KB INT8）。
pub struct VocalVadEngine {
    light: VocalCrnnModel,
    mid: VocalCrnnModel,
}

impl VocalVadEngine {
    pub fn load_embedded() -> Result<Self, String> {
        let light = VocalCrnnModel::from_bytes(VAD_LIGHT_JSON, VAD_LIGHT_BIN)?;
        let mid = VocalCrnnModel::from_bytes(VAD_MID_JSON, VAD_MID_BIN)?;
        Ok(Self { light, mid })
    }

    /// 执行 `vad_light` 与 `vad_mid` 双模推理，输出 40ms `(probs_u8, flux_u8)` 曲线。
    /// `parallel = true` 用于前台当前曲目双核加速，`parallel = false` 用于后台慢速巡航低占空比单核执行。
    pub fn predict_interleaved_16k_mode(
        &self,
        interleaved: &[f32],
        parallel: bool,
    ) -> (Vec<u8>, Vec<u8>) {
        let mut extractor = MelExtractor::new();
        let (num_frames, feat) = extractor.extract_interleaved(interleaved);
        if num_frames == 0 {
            return (Vec::new(), Vec::new());
        }

        let ((p_l, f_l), (p_m, f_m)) = if parallel {
            std::thread::scope(|s| {
                let h_light = s.spawn(|| self.light.forward_active_and_flux(&feat, num_frames));
                let mid_res = self.mid.forward_active_and_flux(&feat, num_frames);
                let light_res = h_light
                    .join()
                    .unwrap_or_else(|_| self.light.forward_active_and_flux(&feat, num_frames));
                (light_res, mid_res)
            })
        } else {
            (
                self.light.forward_active_and_flux(&feat, num_frames),
                self.mid.forward_active_and_flux(&feat, num_frames),
            )
        };

        let len = p_l.len().min(p_m.len()).min(f_l.len()).min(f_m.len());
        let mut probs_out = Vec::with_capacity(len);
        let mut flux_out = Vec::with_capacity(len);
        for i in 0..len {
            let p = (0.4 * p_l[i] + 0.6 * p_m[i]).clamp(0.0, 1.0);
            let f = (0.4 * f_l[i] + 0.6 * f_m[i]).clamp(0.0, 1.0);
            probs_out.push((p * 255.0).round() as u8);
            flux_out.push((f * 255.0).round() as u8);
        }
        (probs_out, flux_out)
    }

    pub fn predict_interleaved_16k(&self, interleaved: &[f32]) -> (Vec<u8>, Vec<u8>) {
        self.predict_interleaved_16k_mode(interleaved, true)
    }
}

pub fn global_vad_engine() -> Result<&'static VocalVadEngine, String> {
    static ENGINE: OnceLock<Result<VocalVadEngine, String>> = OnceLock::new();
    match ENGINE.get_or_init(VocalVadEngine::load_embedded) {
        Ok(e) => Ok(e),
        Err(msg) => Err(msg.clone()),
    }
}

struct OwnedCBuffer {
    ptr: *mut f32,
    len: usize,
}

impl OwnedCBuffer {
    fn as_slice(&self) -> &[f32] {
        if self.ptr.is_null() || self.len == 0 {
            &[]
        } else {
            unsafe { std::slice::from_raw_parts(self.ptr, self.len) }
        }
    }
}

impl Drop for OwnedCBuffer {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe { rondo_free_pcm_buffer(self.ptr) };
            self.ptr = std::ptr::null_mut();
        }
    }
}

/// 离线连续解码音频文件 `[start_ms, end_ms]` 并返回每 40ms 一帧量化至 `[0, 255]` 的 `(probs_u8, flux_u8)` 双通道曲线。
pub fn analyze_track_vocal_curve_mode(
    file_path: &str,
    start_ms: u32,
    end_ms: u32,
    parallel: bool,
) -> Result<(Vec<u8>, Vec<u8>), String> {
    let c_path = CString::new(file_path).map_err(|_| "音频路径包含非法空字符".to_string())?;
    let mut ptr: *mut f32 = std::ptr::null_mut();
    let mut frames: u64 = 0;

    let res = unsafe {
        rondo_decode_stereo_16k(c_path.as_ptr(), start_ms, end_ms, &mut ptr, &mut frames)
    };
    if res != MA_SUCCESS || ptr.is_null() || frames == 0 {
        if !ptr.is_null() {
            unsafe { rondo_free_pcm_buffer(ptr) };
        }
        return Err(format!("人声分析解码失败 (code={res})"));
    }

    let pcm = OwnedCBuffer {
        ptr,
        len: (frames as usize).saturating_mul(2),
    };
    let engine = global_vad_engine()?;
    Ok(engine.predict_interleaved_16k_mode(pcm.as_slice(), parallel))
}

pub fn analyze_track_vocal_curve(
    file_path: &str,
    start_ms: u32,
    end_ms: u32,
) -> Result<(Vec<u8>, Vec<u8>), String> {
    analyze_track_vocal_curve_mode(file_path, start_ms, end_ms, true)
}
