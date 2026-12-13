use std::fs::File;
use std::io::Write;
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use super::device::{backend_code_to_str, enumerate_playback_devices};
use super::dsp::AbRepeatState;
use super::engine::AudioEngine;
use super::ffi::*;
use super::waveform::extract_waveform_peaks;

fn write_test_wav(name: &str, duration_ms: u32) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let path = std::env::temp_dir().join(format!("rondo_test_{name}_{nanos}.wav"));
    let sample_rate: u32 = 48000;
    let channels: u16 = 2;
    let bits_per_sample: u16 = 16;
    let total_frames = (sample_rate as u64 * duration_ms as u64 / 1000) as u32;
    let data_bytes = total_frames * channels as u32 * (bits_per_sample as u32 / 8);
    let riff_size = 36 + data_bytes;

    let mut f = File::create(&path).expect("create temp wav");
    f.write_all(b"RIFF").unwrap();
    f.write_all(&riff_size.to_le_bytes()).unwrap();
    f.write_all(b"WAVE").unwrap();
    f.write_all(b"fmt ").unwrap();
    f.write_all(&16u32.to_le_bytes()).unwrap();
    f.write_all(&1u16.to_le_bytes()).unwrap(); // PCM
    f.write_all(&channels.to_le_bytes()).unwrap();
    f.write_all(&sample_rate.to_le_bytes()).unwrap();
    let byte_rate = sample_rate * channels as u32 * (bits_per_sample as u32 / 8);
    f.write_all(&byte_rate.to_le_bytes()).unwrap();
    let block_align = channels * (bits_per_sample / 8);
    f.write_all(&block_align.to_le_bytes()).unwrap();
    f.write_all(&bits_per_sample.to_le_bytes()).unwrap();
    f.write_all(b"data").unwrap();
    f.write_all(&data_bytes.to_le_bytes()).unwrap();
    let zeros = vec![0u8; data_bytes as usize];
    f.write_all(&zeros).unwrap();
    path
}

fn write_modulated_wav(name: &str, duration_ms: u32, amp_fn: impl Fn(f32) -> f32) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let path = std::env::temp_dir().join(format!("rondo_test_{name}_{nanos}.wav"));
    let sample_rate: u32 = 48000;
    let channels: u16 = 2;
    let bits_per_sample: u16 = 16;
    let total_frames = (sample_rate as u64 * duration_ms as u64 / 1000) as u32;
    let data_bytes = total_frames * channels as u32 * (bits_per_sample as u32 / 8);
    let riff_size = 36 + data_bytes;

    let mut f = File::create(&path).expect("create modulated wav");
    f.write_all(b"RIFF").unwrap();
    f.write_all(&riff_size.to_le_bytes()).unwrap();
    f.write_all(b"WAVE").unwrap();
    f.write_all(b"fmt ").unwrap();
    f.write_all(&16u32.to_le_bytes()).unwrap();
    f.write_all(&1u16.to_le_bytes()).unwrap();
    f.write_all(&channels.to_le_bytes()).unwrap();
    f.write_all(&sample_rate.to_le_bytes()).unwrap();
    let byte_rate = sample_rate * channels as u32 * (bits_per_sample as u32 / 8);
    f.write_all(&byte_rate.to_le_bytes()).unwrap();
    let block_align = channels * (bits_per_sample / 8);
    f.write_all(&block_align.to_le_bytes()).unwrap();
    f.write_all(&bits_per_sample.to_le_bytes()).unwrap();
    f.write_all(b"data").unwrap();
    f.write_all(&data_bytes.to_le_bytes()).unwrap();

    let mut pcm = Vec::with_capacity(data_bytes as usize);
    let denom = total_frames.max(1) as f32;
    for i in 0..total_frames {
        let t_norm = i as f32 / denom;
        let amp = amp_fn(t_norm).clamp(0.0, 1.0);
        let s = (2.0 * std::f32::consts::PI * 440.0 * i as f32 / sample_rate as f32).sin() * amp;
        let v = (s * 30000.0) as i16;
        let bytes = v.to_le_bytes();
        pcm.extend_from_slice(&bytes);
        pcm.extend_from_slice(&bytes);
    }
    f.write_all(&pcm).unwrap();
    path
}

#[test]
fn test_device_stop_auto_recovery_and_playback_resume() {
    let wav_path = write_test_wav("recover", 3000);
    let path_str = wav_path.to_string_lossy().to_string();

    let mut eng = AudioEngine::new(0, None).expect("init audio engine");
    eng.set_volume(0.0);
    eng.load_file(&path_str).expect("load test wav");
    eng.play().expect("start playback");

    std::thread::sleep(Duration::from_millis(120));
    let pos_before = eng.position_ms();
    assert!(
        pos_before > 0,
        "expected playback position > 0 before device stop, got {pos_before}"
    );

    // 模拟空间音效切换导致的底层输出设备意外停止
    let stop_res = unsafe { rondo_audio_engine_stop_device(eng.raw) };
    assert_eq!(stop_res, MA_SUCCESS);

    let mut hb = 0u32;
    let health_stopped = unsafe { rondo_audio_engine_get_device_health(eng.raw, &mut hb) };
    assert_eq!(health_stopped, RONDO_DEVICE_HEALTH_STOPPED);

    // 首次轮询进入 150ms 宽限期，越过宽限期后应自动重建并恢复播放
    eng.poll_device_health();
    std::thread::sleep(Duration::from_millis(180));
    eng.poll_device_health();

    let health_after = unsafe { rondo_audio_engine_get_device_health(eng.raw, &mut hb) };
    assert_eq!(health_after, RONDO_DEVICE_HEALTH_RUNNING);
    assert!(eng.is_playing(), "sound should remain playing after recovery");

    let pos_paused_snapshot = eng.position_ms();
    std::thread::sleep(Duration::from_millis(120));
    let pos_after = eng.position_ms();
    assert!(
        pos_after > pos_paused_snapshot,
        "playback cursor should continue advancing after device recovery: {pos_paused_snapshot} -> {pos_after}"
    );

    drop(eng);
    let _ = std::fs::remove_file(wav_path);
}

#[test]
fn test_reconfigure_output_and_buffer_latency() {
    let wav_path = write_test_wav("reconfig", 3000);
    let path_str = wav_path.to_string_lossy().to_string();

    let mut eng = AudioEngine::new_with_config(RONDO_BACKEND_WASAPI_SHARED, 50, true, None)
        .expect("init audio engine");
    eng.set_volume(0.0);
    eng.set_eq_band(0, 4.5);
    eng.load_file(&path_str).expect("load test wav");
    eng.set_current_track_id(Some(77));
    eng.seek(900).expect("seek before reconfigure");
    eng.play().expect("start playback");
    std::thread::sleep(Duration::from_millis(80));

    let status = eng
        .reconfigure_output(RONDO_BACKEND_DSOUND, 90, None)
        .expect("reconfigure output to DirectSound 90ms");
    assert_eq!(status.buffer_latency_ms, 90);
    assert_eq!(eng.current_track_id(), Some(77));
    assert!(eng.is_playing());
    let pos = eng.position_ms();
    assert!(pos >= 850, "expected preserved cursor >= 850ms, got {pos}");

    drop(eng);
    let _ = std::fs::remove_file(wav_path);
}

#[test]
fn test_enumerate_playback_devices_and_device_reconfigure() {
    let devices = enumerate_playback_devices(RONDO_BACKEND_WASAPI_SHARED);
    let mut eng = AudioEngine::new_with_config(RONDO_BACKEND_WASAPI_SHARED, 50, true, None)
        .expect("init audio engine");

    if let Some(first) = devices.first() {
        let status = eng
            .reconfigure_output(RONDO_BACKEND_WASAPI_SHARED, 50, Some(&first.id))
            .expect("reconfigure output to enumerated device");
        assert!(!status.device_fallback);
        assert_eq!(status.effective_device_id.as_deref(), Some(first.id.as_str()));
        assert!(!status.effective_device_name.is_empty());
    }

    let reset_status = eng
        .reconfigure_output(RONDO_BACKEND_WASAPI_SHARED, 50, None)
        .expect("reconfigure output back to system default");
    assert!(reset_status.effective_device_id.is_none());
    assert!(!reset_status.device_fallback);

    // 指定不存在设备 ID 时应平滑回退至系统默认设备并标记 device_fallback
    let fallback_status = eng
        .reconfigure_output(
            RONDO_BACKEND_WASAPI_SHARED,
            50,
            Some("wasapi:nonexistent-device-id"),
        )
        .expect("fallback to default device when target missing");
    assert!(fallback_status.device_fallback);
    assert!(fallback_status.effective_device_id.is_none());
}

#[test]
fn test_gapless_preload_and_seamless_transition() {
    let wav1 = write_test_wav("gapless_a", 600);
    let wav2 = write_test_wav("gapless_b", 1200);
    let path1 = wav1.to_string_lossy().to_string();
    let path2 = wav2.to_string_lossy().to_string();

    let mut eng = AudioEngine::new_with_config(RONDO_BACKEND_AUTO, 20, true, None)
        .expect("init audio engine");
    eng.set_volume(0.0);
    eng.load_file(&path1).expect("load wav1");
    eng.set_current_track_id(Some(101));
    eng.seek(450).expect("seek near end of wav1");
    eng.preload_next_track(102, &path2, None).expect("preload wav2");
    eng.play().expect("play wav1");

    let mut switched_to = None;
    for _ in 0..120 {
        std::thread::sleep(Duration::from_millis(16));
        if let Some(new_id) = eng.poll_gapless_transition() {
            switched_to = Some(new_id);
            break;
        }
    }

    assert_eq!(switched_to, Some(102), "expected gapless transition to track 102");
    assert_eq!(eng.current_track_id(), Some(102));
    assert!(eng.is_playing(), "next track should already be playing after gapless switch");

    drop(eng);
    let _ = std::fs::remove_file(wav1);
    let _ = std::fs::remove_file(wav2);
}

#[test]
fn test_gapless_promotion_race_with_preload_preserves_promoted_track() {
    let wav1 = write_test_wav("gapless_race_a", 500);
    let wav2 = write_test_wav("gapless_race_b", 2000);
    let wav3 = write_test_wav("gapless_race_c", 2000);
    let path1 = wav1.to_string_lossy().to_string();
    let path2 = wav2.to_string_lossy().to_string();
    let path3 = wav3.to_string_lossy().to_string();

    let mut eng = AudioEngine::new_with_config(RONDO_BACKEND_AUTO, 20, true, None)
        .expect("init audio engine");
    eng.set_volume(0.0);
    eng.load_file(&path1).expect("load wav1");
    eng.set_current_track_id(Some(201));
    eng.seek(380).expect("seek near end of wav1");
    eng.preload_next_track(202, &path2, None).expect("preload wav2");
    eng.play().expect("play wav1");

    // 故意跳过 poll_gapless_transition，等待音频线程完成 201 -> 202 无缝晋升
    std::thread::sleep(Duration::from_millis(260));

    // 在推流线程消费通知前抢先预加载 203：应先将 202 晋升为当前曲目并保留待广播通知
    eng.preload_next_track(203, &path3, None).expect("preload wav3");
    assert_eq!(eng.current_track_id(), Some(202));
    assert_eq!(eng.current_file(), Some(path2.as_str()));
    assert_eq!(eng.poll_gapless_transition(), Some(202));
    assert_eq!(eng.poll_gapless_transition(), None);

    drop(eng);
    let _ = std::fs::remove_file(wav1);
    let _ = std::fs::remove_file(wav2);
    let _ = std::fs::remove_file(wav3);
}

#[test]
fn test_mute_preserves_logical_volume_across_reinit() {
    let mut eng = AudioEngine::new_with_config(RONDO_BACKEND_WASAPI_SHARED, 50, true, None)
        .expect("init audio engine");
    eng.set_volume(0.42);
    assert!(!eng.is_muted());
    assert!((eng.volume() - 0.42).abs() < 1e-6);

    eng.set_muted(true);
    assert!(eng.is_muted());
    assert!((eng.volume() - 0.42).abs() < 1e-6);
    let effective_muted = unsafe { rondo_audio_engine_get_volume(eng.raw) };
    assert!((effective_muted - 0.0).abs() < 1e-6);

    // 重建输出设备后仍应保持静音且逻辑音量参数不变
    eng.reconfigure_output(RONDO_BACKEND_WASAPI_SHARED, 50, None)
        .expect("reconfigure output while muted");
    assert!(eng.is_muted());
    assert!((eng.volume() - 0.42).abs() < 1e-6);
    let effective_after_reinit = unsafe { rondo_audio_engine_get_volume(eng.raw) };
    assert!((effective_after_reinit - 0.0).abs() < 1e-6);

    eng.set_muted(false);
    assert!(!eng.is_muted());
    let effective_restored = unsafe { rondo_audio_engine_get_volume(eng.raw) };
    assert!((effective_restored - 0.42).abs() < 1e-6);
}

#[test]
fn test_cue_bounds_stop_ab_repeat_and_tail_track() {
    let wav_path = write_test_wav("cue_bounds", 3000);
    let path_str = wav_path.to_string_lossy().to_string();

    let mut eng = AudioEngine::new_with_config(RONDO_BACKEND_AUTO, 30, true, None)
        .expect("init audio engine");
    eng.set_volume(0.0);
    eng.load_file(&path_str).expect("load wav");

    // 非首轨分轨：[800ms, 1800ms)
    eng.set_cue_bounds(Some((800, Some(1800))));
    eng.seek(0).expect("seek cue start");
    assert_eq!(eng.duration_ms(), 1000);
    assert!(eng.position_ms() <= 50);

    eng.seek(350).expect("seek within cue");
    let pos_after_seek = eng.position_ms();
    assert!(
        (300..=400).contains(&pos_after_seek),
        "expected relative position ~350ms, got {pos_after_seek}"
    );

    // stop() 应回到分轨起点而非整张专辑 0ms
    eng.stop().expect("stop cue track");
    let raw_pos_after_stop = unsafe { rondo_audio_engine_get_position_ms(eng.raw) };
    assert!(
        (750..=850).contains(&raw_pos_after_stop),
        "expected raw cursor at cue start ~800ms, got {raw_pos_after_stop}"
    );
    assert_eq!(eng.position_ms(), 0);

    // 区间循环必须叠加 cue_start_ms
    eng.set_ab_repeat(AbRepeatState::ActiveLoop {
        point_a_ms: 200,
        point_b_ms: 600,
    });
    eng.play().expect("play cue ab loop");
    std::thread::sleep(Duration::from_millis(550));
    let raw_pos_during_ab = unsafe { rondo_audio_engine_get_position_ms(eng.raw) };
    assert!(
        (800..=1450).contains(&raw_pos_during_ab),
        "A-B loop should stay within [1000, 1400] absolute ms, got {raw_pos_during_ab}"
    );

    // 尾轨分轨（cue_end_ms = None）
    eng.set_ab_repeat(AbRepeatState::Idle);
    eng.set_cue_bounds(Some((1500, None)));
    eng.seek(200).expect("seek tail track");
    let tail_dur = eng.duration_ms();
    assert!(
        (1450..=1550).contains(&tail_dur),
        "expected tail cue duration ~1500ms, got {tail_dur}"
    );
    let tail_pos = eng.position_ms();
    assert!(
        (150..=260).contains(&tail_pos),
        "expected tail relative pos ~200ms, got {tail_pos}"
    );

    drop(eng);
    let _ = std::fs::remove_file(wav_path);
}

#[test]
fn test_cue_frame_accurate_stop_and_tail_replay_stays_in_bounds() {
    let wav_path = write_test_wav("cue_stop_replay", 2000);
    let path_str = wav_path.to_string_lossy().to_string();

    let mut eng = AudioEngine::new_with_config(RONDO_BACKEND_AUTO, 20, false, None)
        .expect("init audio engine");
    eng.set_volume(0.0);
    eng.load_file(&path_str).expect("load wav");

    // 1. 非无缝模式中段分轨 [400ms, 650ms)：音频线程须精确截止于 650ms，不越界泄露后续分轨
    eng.set_cue_bounds(Some((400, Some(650))));
    eng.seek(150).expect("seek near cue end");
    eng.play().expect("play mid cue");
    std::thread::sleep(Duration::from_millis(260));

    assert!(eng.is_track_ended(), "mid CUE track should stop at exact end_frame");
    assert!(!eng.is_playing(), "audio thread should have stopped playback at end_frame");
    let raw_pos = unsafe { rondo_audio_engine_get_position_ms(eng.raw) };
    assert!(
        raw_pos <= 680,
        "cursor should not bleed past CUE end_ms=650, got {raw_pos}"
    );

    // 2. CUE 尾轨 [1500ms, EOF) 播毕后再调用 play() 应回到 1500ms 分轨起点，不得跳回整轨 0ms
    eng.set_cue_bounds(Some((1500, None)));
    eng.seek(420).expect("seek near tail EOF");
    eng.play().expect("play tail cue");
    std::thread::sleep(Duration::from_millis(240));
    assert!(eng.is_track_ended(), "tail CUE track should reach physical EOF");

    eng.play().expect("replay tail cue from its start");
    std::thread::sleep(Duration::from_millis(40));
    let replayed_raw = unsafe { rondo_audio_engine_get_position_ms(eng.raw) };
    assert!(
        replayed_raw >= 1480,
        "replaying tail CUE track must rewind to cue_start_ms=1500 instead of 0, got {replayed_raw}"
    );

    drop(eng);
    let _ = std::fs::remove_file(wav_path);
}

#[test]
fn test_eq_nan_sanitization_and_backend_null_mapping() {
    assert_eq!(backend_code_to_str(RONDO_BACKEND_NULL), "Null");

    let mut eng = AudioEngine::new_with_config(RONDO_BACKEND_AUTO, 50, true, None)
        .expect("init audio engine");
    eng.set_eq_band(0, 3.5);
    eng.set_eq_band(0, f32::NAN);
    eng.set_eq_band(0, f32::INFINITY);
    assert!((eng.eq_gains_db[0] - 3.5).abs() < 1e-6);

    eng.set_eq_band(1, 30.0);
    assert!((eng.eq_gains_db[1] - 12.0).abs() < 1e-6);

    // 触发设备回退后再次提交同一配置不应被去重短路，应重新执行并保持 device_fallback 状态
    let first_fb = eng
        .reconfigure_output(RONDO_BACKEND_WASAPI_SHARED, 50, Some("wasapi:missing-id"))
        .expect("fallback on missing device");
    assert!(first_fb.device_fallback);
    let second_fb = eng
        .reconfigure_output(RONDO_BACKEND_WASAPI_SHARED, 50, Some("wasapi:missing-id"))
        .expect("retry after fallback should still run");
    assert!(second_fb.device_fallback);
}

#[test]
fn test_fused_dsp_eq_toggle_and_active_bands() {
    let wav_path = write_modulated_wav("fused_dsp", 1500, |_| 0.8);
    let path_str = wav_path.to_string_lossy().to_string();

    let mut eng = AudioEngine::new_with_config(RONDO_BACKEND_AUTO, 30, true, None)
        .expect("init audio engine");
    eng.set_volume(0.0);
    eng.load_file(&path_str).expect("load test wav");
    eng.play().expect("play test wav");

    // 1. Flat 直通路径运行正常
    std::thread::sleep(Duration::from_millis(60));
    let pos1 = eng.position_ms();
    assert!(pos1 > 0);

    // 2. 开启多频段正/负增益（含 +12dB 触发自动预衰减与软限幅）
    eng.set_eq_enabled(true);
    eng.set_eq_band(0, 12.0);
    eng.set_eq_band(5, -6.0);
    eng.set_eq_band(9, 10.0);
    std::thread::sleep(Duration::from_millis(80));
    let pos2 = eng.position_ms();
    assert!(
        pos2 > pos1,
        "cursor should advance with active EQ bands: {pos1} -> {pos2}"
    );

    // 3. 实时关闭 EQ 切回直通，再重开并验证 FFT 环形缓冲无 NaN
    eng.set_eq_enabled(false);
    std::thread::sleep(Duration::from_millis(60));
    eng.set_eq_enabled(true);
    std::thread::sleep(Duration::from_millis(60));
    let pos3 = eng.position_ms();
    assert!(
        pos3 > pos2,
        "cursor should advance after toggling EQ: {pos2} -> {pos3}"
    );

    let samples = eng.get_fft_samples();
    assert!(
        samples.iter().all(|s| s.is_finite() && s.abs() <= 1.0),
        "DSP output samples must remain finite and soft-limited"
    );

    drop(eng);
    let _ = std::fs::remove_file(wav_path);
}

#[test]
fn test_extract_waveform_peaks_sparse_and_fallback() {
    // 10s 渐强音频：前 5s 较弱、后 5s 较强，命中稀疏跳跃采样路径
    let long_wav = write_modulated_wav("wf_long", 10_000, |t| if t < 0.5 { 0.15 } else { 0.9 });
    let long_str = long_wav.to_string_lossy().to_string();
    let peaks_long = extract_waveform_peaks(&long_str, 0, 0, 64).expect("extract long waveform");
    assert_eq!(peaks_long.len(), 64);
    assert!(peaks_long.iter().all(|v| v.is_finite() && (0.0..=1.0).contains(v)));
    let first_half_avg: f32 = peaks_long[..24].iter().sum::<f32>() / 24.0;
    let second_half_avg: f32 = peaks_long[40..].iter().sum::<f32>() / 24.0;
    assert!(
        second_half_avg > first_half_avg * 2.0,
        "sparse sampling should preserve envelope contrast: {first_half_avg} vs {second_half_avg}"
    );

    // CUE 区间切片提取
    let peaks_cue = extract_waveform_peaks(&long_str, 2000, 6000, 64).expect("extract cue slice");
    assert_eq!(peaks_cue.len(), 64);
    assert!(peaks_cue.iter().all(|v| v.is_finite() && (0.0..=1.0).contains(v)));

    // 0.2s 短音频：触发自适应块长线性扫描回退路径
    let short_wav = write_modulated_wav("wf_short", 200, |_| 0.7);
    let short_str = short_wav.to_string_lossy().to_string();
    let peaks_short = extract_waveform_peaks(&short_str, 0, 0, 64).expect("extract short waveform");
    assert_eq!(peaks_short.len(), 64);
    assert!(peaks_short.iter().all(|v| v.is_finite() && (0.0..=1.0).contains(v)));

    // 纯静音音频：验证统一降级填充 0.25
    let silent_wav = write_test_wav("wf_silent", 1000);
    let silent_str = silent_wav.to_string_lossy().to_string();
    let peaks_silent =
        extract_waveform_peaks(&silent_str, 0, 0, 64).expect("extract silent waveform");
    assert_eq!(peaks_silent.len(), 64);
    assert!(peaks_silent.iter().all(|&v| (v - 0.25).abs() < 1e-6));

    let _ = std::fs::remove_file(long_wav);
    let _ = std::fs::remove_file(short_wav);
    let _ = std::fs::remove_file(silent_wav);
}
