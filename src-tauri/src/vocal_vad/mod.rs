mod crnn;
mod mel;

#[cfg(test)]
mod tests;

use std::ffi::CString;
use std::sync::OnceLock;
use serde::{Deserialize, Serialize};

use crate::audio::ffi::{rondo_decode_stereo_16k, rondo_free_pcm_buffer, MA_SUCCESS};
use crnn::VocalCrnnModel;
use mel::MelExtractor;

pub const VOCAL_FRAME_MS: u32 = 80;

const VAD_LIGHT_JSON: &[u8] = include_bytes!("../../assets/vocal-model/vad_light.json");
const VAD_LIGHT_BIN: &[u8] = include_bytes!("../../assets/vocal-model/vad_light.bin");
const VAD_MID_JSON: &[u8] = include_bytes!("../../assets/vocal-model/vad_mid.json");
const VAD_MID_BIN: &[u8] = include_bytes!("../../assets/vocal-model/vad_mid.bin");

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct VocalCurveDto {
    pub track_id: i64,
    pub frame_ms: u32,
    pub probs_u8: Vec<u8>,
}

/// 静态嵌入的双模型集成引擎（`0.4 * vad_light + 0.6 * vad_mid`，总计 287 KB INT8）。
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

    pub fn predict_interleaved_16k(&self, interleaved: &[f32]) -> Vec<u8> {
        let mut extractor = MelExtractor::new();
        let (num_frames, feat) = extractor.extract_interleaved(interleaved);
        if num_frames == 0 {
            return Vec::new();
        }
        let p_l = self.light.forward_active_probs(&feat, num_frames);
        let p_m = self.mid.forward_active_probs(&feat, num_frames);
        let len = p_l.len().min(p_m.len());
        let mut out = Vec::with_capacity(len);
        for i in 0..len {
            let p = (0.4 * p_l[i] + 0.6 * p_m[i]).clamp(0.0, 1.0);
            out.push((p * 255.0).round() as u8);
        }
        out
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

/// 离线连续解码音频文件 `[start_ms, end_ms]` 并返回每 80ms 一帧量化至 `[0, 255]` 的人声活跃概率曲线。
pub fn analyze_track_vocal_curve(
    file_path: &str,
    start_ms: u32,
    end_ms: u32,
) -> Result<Vec<u8>, String> {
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
    Ok(engine.predict_interleaved_16k(pcm.as_slice()))
}
