use super::*;

#[test]
fn embedded_models_load_and_run_smoke() {
    let engine = global_vad_engine().expect("embedded vocal VAD v2 models should load cleanly");
    // 2 秒静音 @ 16kHz 立体声交错 -> 51 个 40ms 输出帧；中段静音的活跃概率与音节通量均应接近 0
    let silence = vec![0.0f32; 16_000 * 2 * 2];
    let (probs, flux) = engine.predict_interleaved_16k(&silence);
    assert_eq!(probs.len(), 51);
    assert_eq!(flux.len(), 51);
    let mid_max_p = probs[8..43].iter().copied().max().unwrap_or(255);
    let mid_max_f = flux[8..43].iter().copied().max().unwrap_or(255);
    assert!(mid_max_p <= 15, "mid silence prob should be near zero, got {mid_max_p}/255");
    assert!(mid_max_f <= 15, "mid silence flux should be near zero, got {mid_max_f}/255");
}

#[test]
fn crnn_matches_python_parity_fixture() {
    let base = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("assets/vocal-model");
    let feat_path = base.join("_test_parity_feat.f32");
    if !feat_path.exists() {
        return;
    }
    let read_f32 = |p: &std::path::Path| -> Vec<f32> {
        let bytes = std::fs::read(p).expect("read fixture");
        bytes
            .chunks_exact(4)
            .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect()
    };
    let feat = read_f32(&feat_path);
    let ref_light = read_f32(&base.join("_test_parity_light.f32"));
    let ref_mid = read_f32(&base.join("_test_parity_mid.f32"));
    let engine = global_vad_engine().expect("load embedded");

    let got_light = engine.light.forward_logits(&feat, 500);
    let got_mid = engine.mid.forward_logits(&feat, 500);
    assert_eq!(got_light.len(), ref_light.len());
    assert_eq!(got_mid.len(), ref_mid.len());

    let max_diff_l = got_light
        .iter()
        .zip(ref_light.iter())
        .map(|(a, b)| (a - b).abs())
        .fold(0.0f32, f32::max);
    let max_diff_m = got_mid
        .iter()
        .zip(ref_mid.iter())
        .map(|(a, b)| (a - b).abs())
        .fold(0.0f32, f32::max);
    println!("parity max_diff: light={max_diff_l:.2e}, mid={max_diff_m:.2e}");
    assert!(max_diff_l < 1e-4, "light parity diff too large: {max_diff_l}");
    assert!(max_diff_m < 1e-4, "mid parity diff too large: {max_diff_m}");
}

#[test]
fn mel_extractor_shape_and_bounds() {
    let mut ex = MelExtractor::new();
    let pcm = vec![0.1f32; 16_000 * 2]; // 1s stereo
    let (frames, feat) = ex.extract_interleaved(&pcm);
    assert_eq!(frames, 16_000 / mel::HOP + 1);
    assert_eq!(feat.len(), frames * mel::FEAT_DIM);
    assert!(feat.iter().all(|v| v.is_finite() && *v >= -2.5 && *v <= 2.5));
}
