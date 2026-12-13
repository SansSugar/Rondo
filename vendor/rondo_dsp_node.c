#include "rondo_audio_internal.h"

static const float g_rondo_eq_frequencies[RONDO_EQ_BAND_COUNT] = {
    31.25f, 62.5f, 125.0f, 250.0f, 500.0f, 1000.0f, 2000.0f, 4000.0f, 8000.0f, 16000.0f
};

/* 按 Audio EQ Cookbook 公式计算 Peaking EQ 双二阶滤波器系数 */
static void rondo_calculate_peaking_biquad(
    float f0,
    float fs,
    float gain_db,
    float Q,
    float* b0,
    float* b1,
    float* b2,
    float* a0,
    float* a1,
    float* a2
) {
    if (fs <= 0.0f) fs = 48000.0f;
    if (f0 >= fs * 0.49f) f0 = fs * 0.49f; /* 钳制至奈奎斯特频率以下，防止滤波器发散 */
    gain_db = rondo_sanitize_eq_gain_db(gain_db);
    double A = pow(10.0, (double)gain_db / 40.0);
    double w0 = 2.0 * M_PI * (double)f0 / (double)fs;
    double alpha = sin(w0) / (2.0 * (double)Q);
    double cos_w0 = cos(w0);

    *b0 = (float)(1.0 + alpha * A);
    *b1 = (float)(-2.0 * cos_w0);
    *b2 = (float)(1.0 - alpha * A);
    *a0 = (float)(1.0 + alpha / A);
    *a1 = (float)(-2.0 * cos_w0);
    *a2 = (float)(1.0 - alpha / A);
}

/* 仅在音频回调线程内消费脏掩码并原地更新 biquad 系数与稀疏激活掩码，避免跨线程滤波器系数撕裂 */
void rondo_apply_pending_eq_in_audio_thread(rondo_audio_engine_t* pEngine) {
    ma_uint32 mask = rondo_atomic_u32_exchange(&pEngine->eq_dirty_mask, 0);
    if (mask == 0) return;

    ma_bool32 enabled = rondo_atomic_b32_load(&pEngine->eq_enabled_atomic);
    ma_bool32 preamp_enabled = rondo_atomic_b32_load(&pEngine->eq_preamp_enabled_atomic);
    ma_uint32 new_active_mask = 0;
    float max_boost_db = 0.0f;

    for (ma_uint32 band_idx = 0; band_idx < RONDO_EQ_BAND_COUNT; ++band_idx) {
        float gain_db = enabled
            ? rondo_sanitize_eq_gain_db(rondo_atomic_f32_load(&pEngine->eq_target_gains_db[band_idx]))
            : 0.0f;
        if (gain_db > max_boost_db) {
            max_boost_db = gain_db;
        }

        ma_uint32 bit = (1u << band_idx);
        ma_bool32 is_active = (enabled && fabsf(gain_db) >= 1e-4f) ? MA_TRUE : MA_FALSE;
        if (is_active) {
            new_active_mask |= bit;
        }

        if ((mask & bit) == 0) continue;

        rondo_biquad_state_t* st = &pEngine->eq_biquads[band_idx];
        if (!is_active) {
            memset(st->s1, 0, sizeof(st->s1));
            memset(st->s2, 0, sizeof(st->s2));
        } else {
            /* 仅从直通切入激活时清零延迟状态防瞬态噪声；拖动已激活频段保持状态连续防咔哒声 */
            if ((pEngine->eq_active_mask & bit) == 0) {
                memset(st->s1, 0, sizeof(st->s1));
                memset(st->s2, 0, sizeof(st->s2));
            }
            float f0 = g_rondo_eq_frequencies[band_idx];
            float b0, b1, b2, a0, a1, a2;
            rondo_calculate_peaking_biquad(
                f0,
                (float)pEngine->sample_rate,
                gain_db,
                1.414f,
                &b0,
                &b1,
                &b2,
                &a0,
                &a1,
                &a2
            );
            float inv_a0 = 1.0f / a0;
            st->b0 = b0 * inv_a0;
            st->b1 = b1 * inv_a0;
            st->b2 = b2 * inv_a0;
            st->a1 = a1 * inv_a0;
            st->a2 = a2 * inv_a0;
        }
    }

    pEngine->eq_active_mask = new_active_mask;
    pEngine->eq_preamp_target_linear = (preamp_enabled && max_boost_db > 0.0f)
        ? (float)pow(10.0, -(double)max_boost_db / 20.0)
        : 1.0f;
}

static void rondo_dsp_node_process(
    ma_node* pNode,
    const float** ppFramesIn,
    ma_uint32* pFrameCountIn,
    float** ppFramesOut,
    ma_uint32* pFrameCountOut
) {
    rondo_dsp_node_t* pDsp = (rondo_dsp_node_t*)pNode;
    ma_uint32 frames = *pFrameCountIn;
    if (!pDsp || !pDsp->pEngine || !ppFramesIn || !ppFramesIn[0] || !ppFramesOut || !ppFramesOut[0] || frames == 0) {
        *pFrameCountOut = frames;
        return;
    }

    rondo_audio_engine_t* p = pDsp->pEngine;
    const float* pIn = ppFramesIn[0];
    float* pOut = ppFramesOut[0];
    const ma_uint32 channels = p->channels;
    if (channels == 0) {
        *pFrameCountOut = frames;
        return;
    }

    const ma_uint32 active_mask = p->eq_active_mask;
    float cur = p->eq_preamp_current_linear;
    const float target = p->eq_preamp_target_linear;
    const float coeff = p->eq_preamp_smooth_coeff;

    /* 当上游 ReplayGain 正增益 > 1.0 时统一走软限幅，避免 Flat EQ 与微调 EQ 之间削波行为跳变 */
    ma_uint32 cur_slot = rondo_atomic_u32_load(&p->active_slot);
    float active_rg = (cur_slot < 2) ? rondo_atomic_f32_load(&p->slot_replay_gain_linear[cur_slot]) : 1.0f;
    ma_bool32 need_soft_limit = (active_rg > 1.0f) ? MA_TRUE : MA_FALSE;

    ma_uint32 w = rondo_atomic_u32_load(&p->spectrum_ring.write_idx);
    float* ring = p->spectrum_ring.buffer;

    /* 极速透明直通路径：立体声 + 无激活 EQ + 预衰减稳态 1.0 + 无正 ReplayGain 放大（保留有限数兜底防 NaN 污染 FFT） */
    if (channels == 2 && active_mask == 0 && cur == 1.0f && target == 1.0f && !need_soft_limit) {
        for (ma_uint32 i = 0; i < frames; ++i) {
            float l = pIn[i * 2];
            float r = pIn[i * 2 + 1];
            if (!isfinite(l)) l = 0.0f;
            if (!isfinite(r)) r = 0.0f;
            pOut[i * 2] = l;
            pOut[i * 2 + 1] = r;
            ring[w & RONDO_RING_BUFFER_MASK] = (l + r) * 0.5f;
            w++;
        }
        rondo_atomic_u32_store(&p->spectrum_ring.write_idx, w);
        *pFrameCountOut = frames;
        return;
    }

    if (channels == 2) {
        if (active_mask != 0) {
            /* 按频段外循环使滤波器系数与 s1/s2 延迟状态全程驻留寄存器 */
            ma_bool32 first_band = MA_TRUE;
            for (ma_uint32 b = 0; b < RONDO_EQ_BAND_COUNT; ++b) {
                if ((active_mask & (1u << b)) == 0) continue;
                rondo_biquad_state_t* st = &p->eq_biquads[b];
                const float* src = first_band ? pIn : pOut;
                first_band = MA_FALSE;

                const float b0 = st->b0;
                const float b1 = st->b1;
                const float b2 = st->b2;
                const float a1 = st->a1;
                const float a2 = st->a2;
                float s1L = st->s1[0];
                float s2L = st->s2[0];
                float s1R = st->s1[1];
                float s2R = st->s2[1];

                for (ma_uint32 i = 0; i < frames; ++i) {
                    float xL = src[i * 2];
                    float yL = b0 * xL + s1L;
                    s1L = b1 * xL - a1 * yL + s2L;
                    s2L = b2 * xL - a2 * yL;
                    pOut[i * 2] = yL;

                    float xR = src[i * 2 + 1];
                    float yR = b0 * xR + s1R;
                    s1R = b1 * xR - a1 * yR + s2R;
                    s2R = b2 * xR - a2 * yR;
                    pOut[i * 2 + 1] = yR;
                }

                /* 块尾清除次正规浮点数，避免长时间静音后触发 CPU 降频 */
                st->s1[0] = (fabsf(s1L) < 1e-20f) ? 0.0f : s1L;
                st->s2[0] = (fabsf(s2L) < 1e-20f) ? 0.0f : s2L;
                st->s1[1] = (fabsf(s1R) < 1e-20f) ? 0.0f : s1R;
                st->s2[1] = (fabsf(s2R) < 1e-20f) ? 0.0f : s2R;
            }
        }

        const float* src = (active_mask != 0) ? pOut : pIn;
        if (cur == 1.0f && target == 1.0f) {
            for (ma_uint32 i = 0; i < frames; ++i) {
                float l = rondo_soft_limit_fast(src[i * 2]);
                float r = rondo_soft_limit_fast(src[i * 2 + 1]);
                pOut[i * 2] = l;
                pOut[i * 2 + 1] = r;
                ring[w & RONDO_RING_BUFFER_MASK] = (l + r) * 0.5f;
                w++;
            }
        } else {
            for (ma_uint32 i = 0; i < frames; ++i) {
                if (cur != target) {
                    cur += (target - cur) * coeff;
                    if (fabsf(target - cur) < 1e-6f) {
                        cur = target;
                    }
                }
                float l = rondo_soft_limit_fast(src[i * 2] * cur);
                float r = rondo_soft_limit_fast(src[i * 2 + 1] * cur);
                pOut[i * 2] = l;
                pOut[i * 2 + 1] = r;
                ring[w & RONDO_RING_BUFFER_MASK] = (l + r) * 0.5f;
                w++;
            }
            p->eq_preamp_current_linear = cur;
        }
        rondo_atomic_u32_store(&p->spectrum_ring.write_idx, w);
        *pFrameCountOut = frames;
        return;
    }

    /* 非立体声兜底路径（单声道或多声道，最高支持 RONDO_MAX_DSP_CHANNELS 声道 EQ） */
    ma_uint32 dsp_ch = (channels > RONDO_MAX_DSP_CHANNELS) ? RONDO_MAX_DSP_CHANNELS : channels;
    if (active_mask != 0) {
        ma_bool32 first_band = MA_TRUE;
        for (ma_uint32 b = 0; b < RONDO_EQ_BAND_COUNT; ++b) {
            if ((active_mask & (1u << b)) == 0) continue;
            rondo_biquad_state_t* st = &p->eq_biquads[b];
            const float* src = first_band ? pIn : pOut;
            for (ma_uint32 i = 0; i < frames; ++i) {
                ma_uint32 base = i * channels;
                for (ma_uint32 c = 0; c < dsp_ch; ++c) {
                    float x = src[base + c];
                    float y = st->b0 * x + st->s1[c];
                    st->s1[c] = st->b1 * x - st->a1 * y + st->s2[c];
                    st->s2[c] = st->b2 * x - st->a2 * y;
                    pOut[base + c] = y;
                }
                if (first_band) {
                    for (ma_uint32 c = dsp_ch; c < channels; ++c) {
                        pOut[base + c] = src[base + c];
                    }
                }
            }
            first_band = MA_FALSE;
            for (ma_uint32 c = 0; c < dsp_ch; ++c) {
                if (fabsf(st->s1[c]) < 1e-20f) st->s1[c] = 0.0f;
                if (fabsf(st->s2[c]) < 1e-20f) st->s2[c] = 0.0f;
            }
        }
    }

    const float* src = (active_mask != 0) ? pOut : pIn;
    if (active_mask == 0 && cur == 1.0f && target == 1.0f && !need_soft_limit) {
        for (ma_uint32 i = 0; i < frames; ++i) {
            ma_uint32 base = i * channels;
            for (ma_uint32 c = 0; c < channels; ++c) {
                float s = src[base + c];
                pOut[base + c] = isfinite(s) ? s : 0.0f;
            }
            ring[w & RONDO_RING_BUFFER_MASK] = pOut[base];
            w++;
        }
    } else {
        for (ma_uint32 i = 0; i < frames; ++i) {
            if (cur != target) {
                cur += (target - cur) * coeff;
                if (fabsf(target - cur) < 1e-6f) {
                    cur = target;
                }
            }
            ma_uint32 base = i * channels;
            for (ma_uint32 c = 0; c < channels; ++c) {
                pOut[base + c] = rondo_soft_limit_fast(src[base + c] * cur);
            }
            ring[w & RONDO_RING_BUFFER_MASK] = pOut[base];
            w++;
        }
        p->eq_preamp_current_linear = cur;
    }
    rondo_atomic_u32_store(&p->spectrum_ring.write_idx, w);
    *pFrameCountOut = frames;
}

static ma_node_vtable g_rondo_dsp_node_vtable = {
    rondo_dsp_node_process,
    NULL,
    1, /* 输入总线数 */
    1, /* 输出总线数 */
    0
};

ma_node_vtable* rondo_get_dsp_node_vtable(void) {
    return &g_rondo_dsp_node_vtable;
}

#ifdef __cplusplus
extern "C" {
#endif

MA_API void rondo_audio_engine_set_eq_band(rondo_audio_engine_t* p, ma_uint32 band_idx, float gain_db) {
    if (!p || band_idx >= RONDO_EQ_BAND_COUNT) return;
    float clean = rondo_sanitize_eq_gain_db(gain_db);
    p->eq_gains_db[band_idx] = clean;
    rondo_atomic_f32_store(&p->eq_target_gains_db[band_idx], clean);
    rondo_atomic_u32_fetch_or(&p->eq_dirty_mask, (1u << band_idx));
}

MA_API void rondo_audio_engine_set_eq_enabled(rondo_audio_engine_t* p, ma_bool32 enabled) {
    if (!p) return;
    ma_bool32 norm = enabled ? MA_TRUE : MA_FALSE;
    p->eq_enabled = norm;
    rondo_atomic_b32_store(&p->eq_enabled_atomic, norm);
    rondo_atomic_u32_fetch_or(&p->eq_dirty_mask, (1u << RONDO_EQ_BAND_COUNT) - 1u);
}

MA_API void rondo_audio_engine_set_eq_preamp_enabled(rondo_audio_engine_t* p, ma_bool32 enabled) {
    if (!p) return;
    ma_bool32 norm = enabled ? MA_TRUE : MA_FALSE;
    p->eq_preamp_enabled = norm;
    rondo_atomic_b32_store(&p->eq_preamp_enabled_atomic, norm);
    /* 使用第 RONDO_EQ_BAND_COUNT 位仅触发预衰减重算，避免重置 biquad 滤波器状态 */
    rondo_atomic_u32_fetch_or(&p->eq_dirty_mask, (1u << RONDO_EQ_BAND_COUNT));
}

/* 从环形缓冲区复制最近 count 个单声道采样点至 pOut（原子快照读取，count 最大不超过 RONDO_RING_BUFFER_SIZE） */
MA_API void rondo_audio_engine_get_fft_samples(rondo_audio_engine_t* p, float* pOut, ma_uint32 count) {
    if (!p || !pOut || count == 0) return;
    ma_uint32 n = count > RONDO_RING_BUFFER_SIZE ? RONDO_RING_BUFFER_SIZE : count;
    ma_uint32 w = rondo_atomic_u32_load(&p->spectrum_ring.write_idx);
    for (ma_uint32 i = 0; i < n; ++i) {
        ma_uint32 read_idx = (w - n + i) & RONDO_RING_BUFFER_MASK;
        pOut[i] = p->spectrum_ring.buffer[read_idx];
    }
    for (ma_uint32 i = n; i < count; ++i) {
        pOut[i] = 0.0f;
    }
}

#ifdef __cplusplus
}
#endif
