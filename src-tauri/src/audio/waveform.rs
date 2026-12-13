use std::ffi::CString;

use super::engine::AudioError;
use super::ffi::{rondo_extract_waveform_peaks, MA_SUCCESS};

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
