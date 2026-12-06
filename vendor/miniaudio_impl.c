#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <float.h>

#if defined(_MSC_VER)
#pragma warning(push, 0)
#endif
#define STB_VORBIS_HEADER_ONLY
#include "stb_vorbis.c"

#define MA_COINIT_VALUE 2 /* COINIT_APARTMENTTHREADED，兼容 Windows GUI 与 WebView2 */
/* 限制 WASAPI 事件等待超时，避免系统切换空间音效或音频服务重启时工作线程长时间阻塞 */
#define MA_WASAPI_WAIT_TIMEOUT_MILLISECONDS 1500
/* 缩短流式解码单页时长，避免 seek 后异步重载双页（默认 2×1000ms）造成额外静音等待 */
#define MA_RESOURCE_MANAGER_PAGE_SIZE_IN_MILLISECONDS 250
#define MINIAUDIO_IMPLEMENTATION
#include "miniaudio.h"

#undef STB_VORBIS_HEADER_ONLY
#include "stb_vorbis.c"
#if defined(_MSC_VER)
#pragma warning(pop)
#endif

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

#define RONDO_EQ_BAND_COUNT 10
#define RONDO_LIMITER_THRESHOLD 0.95f
#define RONDO_LIMITER_CEILING   0.99f
#define RONDO_PREAMP_SMOOTH_SEC 0.015f
#define RONDO_RING_BUFFER_SIZE 4096
#define RONDO_RING_BUFFER_MASK (RONDO_RING_BUFFER_SIZE - 1u)
#define RONDO_MAX_DSP_CHANNELS 8u
#define RONDO_DEVICE_ID_MAX_LEN 256
#define RONDO_DEVICE_NAME_MAX_LEN 256
#define RONDO_MAX_WAVEFORM_BLOCKS 675000 /* 12 小时块数封顶，防止畸形文件触发 OOM */

#define RONDO_BACKEND_AUTO             0
#define RONDO_BACKEND_WASAPI_SHARED    1
#define RONDO_BACKEND_WASAPI_EXCLUSIVE 2
#define RONDO_BACKEND_DSOUND           3
#define RONDO_BACKEND_WINMM            4
#define RONDO_BACKEND_NULL             5

#define RONDO_NEXT_EMPTY            0
#define RONDO_NEXT_READY            1
#define RONDO_NEXT_PROMOTING        2
#define RONDO_NEXT_PROMOTED_CLEANUP 3

#define RONDO_SOUND_ACCESS_IDLE          0
#define RONDO_SOUND_ACCESS_AUDIO_READING 1
#define RONDO_SOUND_ACCESS_CTRL_LOCKED   2

typedef struct {
    char id[RONDO_DEVICE_ID_MAX_LEN];
    char name[RONDO_DEVICE_NAME_MAX_LEN];
    ma_bool32 is_default;
} rondo_playback_device_info_t;

static const float g_rondo_eq_frequencies[RONDO_EQ_BAND_COUNT] = {
    31.25f, 62.5f, 125.0f, 250.0f, 500.0f, 1000.0f, 2000.0f, 4000.0f, 8000.0f, 16000.0f
};

/* 单写多读环形缓冲区，供 2048 点 FFT 实时读取 */
typedef struct {
    float buffer[RONDO_RING_BUFFER_SIZE];
    ma_atomic_uint32 write_idx;
} rondo_ring_buffer_t;

typedef struct {
    float b0, b1, b2, a1, a2;
    float s1[RONDO_MAX_DSP_CHANNELS];
    float s2[RONDO_MAX_DSP_CHANNELS];
} rondo_biquad_state_t;

struct rondo_audio_engine;

/* 融合 DSP 与频谱捕获节点：首字段必须为 ma_node_base，以兼容 miniaudio 节点指针强转 */
typedef struct {
    ma_node_base base;
    struct rondo_audio_engine* pEngine;
} rondo_dsp_node_t;

typedef enum {
    RONDO_DEVICE_HEALTH_UNINITIALIZED = 0,
    RONDO_DEVICE_HEALTH_RUNNING       = 1,
    RONDO_DEVICE_HEALTH_STOPPED       = 2,
    RONDO_DEVICE_HEALTH_TRANSITIONING = 3
} rondo_device_health_t;

typedef struct rondo_audio_engine {
    ma_log log;
    ma_bool32 log_initialized;
    ma_context context;
    ma_bool32 context_initialized;
    ma_device device;
    ma_bool32 device_initialized;
    ma_engine engine;
    ma_bool32 engine_initialized;
    ma_atomic_bool32 engine_ready;

    ma_uint32 requested_backend_type;
    ma_uint32 effective_backend_type;
    ma_uint32 buffer_latency_ms;
    ma_uint32 actual_buffer_latency_ms;
    ma_bool32 exclusive_fallback;
    char requested_device_id[RONDO_DEVICE_ID_MAX_LEN];
    char effective_device_id[RONDO_DEVICE_ID_MAX_LEN];
    char effective_device_name[RONDO_DEVICE_NAME_MAX_LEN];
    ma_bool32 device_fallback;

    ma_atomic_uint32 callback_heartbeat;
    ma_atomic_bool32 device_stop_notified;
    ma_atomic_bool32 suppress_stop_notification;

    /* 双槽位无缝切歌状态机与音频/控制栅栏 */
    ma_sound sounds[2];
    ma_atomic_bool32 sound_loaded[2];
    ma_atomic_uint32 sound_ctrl_state;
    ma_atomic_uint32 active_slot;
    ma_atomic_uint32 next_state;
    ma_atomic_bool32 gapless_enabled;
    ma_atomic_uint32 gapless_switch_seq;
    ma_uint32 last_polled_switch_seq;
    ma_atomic_uint64 active_end_frame;
    ma_atomic_uint64 next_end_frame;
    ma_atomic_uint64 slot_length_frames[2];
    ma_bool32 is_paused;

    rondo_biquad_state_t eq_biquads[RONDO_EQ_BAND_COUNT];
    ma_uint32 eq_active_mask;
    float eq_gains_db[RONDO_EQ_BAND_COUNT];
    ma_bool32 eq_enabled;
    ma_atomic_float eq_target_gains_db[RONDO_EQ_BAND_COUNT];
    ma_atomic_bool32 eq_enabled_atomic;
    ma_bool32 eq_preamp_enabled;
    ma_atomic_bool32 eq_preamp_enabled_atomic;
    ma_atomic_uint32 eq_dirty_mask;
    /* 仅由音频回调线程访问以避免跨线程竞争；预衰减用于抵消 EQ 正增益防止硬削波 */
    float eq_preamp_current_linear;
    float eq_preamp_target_linear;
    float eq_preamp_smooth_coeff;

    rondo_dsp_node_t dsp_node;
    ma_bool32 dsp_node_initialized;
    rondo_ring_buffer_t spectrum_ring;

    ma_bool32 ab_active;
    ma_atomic_bool32 ab_active_atomic;
    ma_atomic_uint64 ab_point_a_frame;
    ma_atomic_uint64 ab_point_b_frame;

    float slot_replay_gain_linear[2];
    float user_volume;

    ma_uint32 sample_rate;
    ma_uint32 channels;
} rondo_audio_engine_t;

static float rondo_sanitize_eq_gain_db(float gain_db) {
    if (!isfinite(gain_db)) return 0.0f;
    if (gain_db < -12.0f) return -12.0f;
    if (gain_db > 12.0f) return 12.0f;
    return gain_db;
}

static float rondo_sanitize_replay_gain_linear(float linear) {
    if (!isfinite(linear)) return 1.0f;
    if (linear < 0.0f) return 0.0f;
    if (linear > 4.0f) return 4.0f;
    return linear;
}

/* 保证正常电平零染色，同时防止多频段正增益叠加导致输出端硬削波（IEEE-754 下 NaN <= 0.95f 为 false，自动进入 NaN 拦截分支） */
static inline float rondo_soft_limit_fast(float x) {
    float ax = fabsf(x);
    if (ax <= RONDO_LIMITER_THRESHOLD) {
        return x;
    }
    if (!isfinite(x)) return 0.0f;
    const float knee = RONDO_LIMITER_CEILING - RONDO_LIMITER_THRESHOLD;
    float limited = RONDO_LIMITER_THRESHOLD + knee * tanhf((ax - RONDO_LIMITER_THRESHOLD) / knee);
    return (x < 0.0f) ? -limited : limited;
}

static ma_uint32 rondo_clamp_latency_ms(ma_uint32 latency_ms) {
    if (latency_ms == 0) return 50;
    if (latency_ms < 10) return 10;
    if (latency_ms > 500) return 500;
    return latency_ms;
}

/* 按总缓冲目标拆分周期数与单周期时长，避免 miniaudio 默认 3×period 将实际延迟放大为配置值的 3 倍 */
static void rondo_compute_device_periods(ma_uint32 total_latency_ms, ma_uint32* out_periods, ma_uint32* out_period_ms) {
    ma_uint32 total = rondo_clamp_latency_ms(total_latency_ms);
    /* <= 20ms 采用双缓冲以落入 WASAPI IAudioClient3 低延迟窗口，其余采用三缓冲兼顾防欠载 */
    ma_uint32 periods = (total <= 20) ? 2 : 3;
    ma_uint32 period_ms = (total + periods / 2) / periods;
    if (period_ms < 5) {
        period_ms = 5;
    }
    if (out_periods) *out_periods = periods;
    if (out_period_ms) *out_period_ms = period_ms;
}

static ma_bool32 rondo_audio_try_enter_sound_access(rondo_audio_engine_t* p) {
    return ma_atomic_uint32_compare_and_swap(
        &p->sound_ctrl_state,
        RONDO_SOUND_ACCESS_IDLE,
        RONDO_SOUND_ACCESS_AUDIO_READING
    ) == RONDO_SOUND_ACCESS_IDLE;
}

static void rondo_audio_leave_sound_access(rondo_audio_engine_t* p) {
    ma_atomic_uint32_set(&p->sound_ctrl_state, RONDO_SOUND_ACCESS_IDLE);
}

static ma_bool32 rondo_ctrl_acquire_sound_access(rondo_audio_engine_t* p) {
    for (ma_uint32 spin = 0; spin < 20000; ++spin) {
        if (ma_atomic_uint32_compare_and_swap(
                &p->sound_ctrl_state,
                RONDO_SOUND_ACCESS_IDLE,
                RONDO_SOUND_ACCESS_CTRL_LOCKED
            ) == RONDO_SOUND_ACCESS_IDLE) {
            return MA_TRUE;
        }
#if defined(MA_WIN32)
        Sleep(spin < 500 ? 0 : 1);
#endif
    }
    return MA_FALSE;
}

static void rondo_ctrl_release_sound_access(rondo_audio_engine_t* p) {
    ma_atomic_uint32_set(&p->sound_ctrl_state, RONDO_SOUND_ACCESS_IDLE);
}

/* 按 Audio EQ Cookbook 公式计算 Peaking EQ 双二阶滤波器系数 */
static void rondo_calculate_peaking_biquad(float f0, float fs, float gain_db, float Q, float* b0, float* b1, float* b2, float* a0, float* a1, float* a2) {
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
static void rondo_apply_pending_eq_in_audio_thread(rondo_audio_engine_t* pEngine) {
    ma_uint32 mask = ma_atomic_uint32_exchange(&pEngine->eq_dirty_mask, 0);
    if (mask == 0) return;

    ma_bool32 enabled = ma_atomic_bool32_get(&pEngine->eq_enabled_atomic);
    ma_bool32 preamp_enabled = ma_atomic_bool32_get(&pEngine->eq_preamp_enabled_atomic);
    ma_uint32 new_active_mask = 0;
    float max_boost_db = 0.0f;

    for (ma_uint32 band_idx = 0; band_idx < RONDO_EQ_BAND_COUNT; ++band_idx) {
        float gain_db = enabled
            ? rondo_sanitize_eq_gain_db(ma_atomic_float_get(&pEngine->eq_target_gains_db[band_idx]))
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
            rondo_calculate_peaking_biquad(f0, (float)pEngine->sample_rate, gain_db, 1.414f, &b0, &b1, &b2, &a0, &a1, &a2);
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

static void rondo_promote_next_slot_in_audio_thread(rondo_audio_engine_t* p, ma_uint32 cur_slot) {
    ma_uint32 expected = RONDO_NEXT_READY;
    if (!ma_atomic_uint32_compare_exchange(&p->next_state, &expected, RONDO_NEXT_PROMOTING)) {
        return;
    }

    ma_uint32 next_slot = 1u - cur_slot;
    ma_sound_stop(&p->sounds[cur_slot]);
    ma_sound_start(&p->sounds[next_slot]);
    ma_atomic_uint32_set(&p->active_slot, next_slot);
    ma_atomic_uint64_set(&p->active_end_frame, ma_atomic_uint64_get(&p->next_end_frame));
    ma_atomic_uint32_fetch_add(&p->gapless_switch_seq, 1);
    ma_atomic_uint32_set(&p->next_state, RONDO_NEXT_PROMOTED_CLEANUP);
}

static void rondo_audio_data_callback(ma_device* pDevice, void* pFramesOut, const void* pFramesIn, ma_uint32 frameCount) {
    (void)pFramesIn;
    rondo_audio_engine_t* p = (rondo_audio_engine_t*)pDevice->pUserData;
    if (!p) {
        memset(pFramesOut, 0, (size_t)frameCount * pDevice->playback.channels * sizeof(float));
        return;
    }

    ma_atomic_uint32_fetch_add(&p->callback_heartbeat, 1);

    if (!ma_atomic_bool32_get(&p->engine_ready)) {
        memset(pFramesOut, 0, (size_t)frameCount * pDevice->playback.channels * sizeof(float));
        return;
    }

    rondo_apply_pending_eq_in_audio_thread(p);

    if (!rondo_audio_try_enter_sound_access(p)) {
        ma_engine_read_pcm_frames(&p->engine, pFramesOut, frameCount, NULL);
        return;
    }

    ma_uint32 cur_slot = ma_atomic_uint32_get(&p->active_slot);
    ma_bool32 cur_loaded = (cur_slot < 2) && ma_atomic_bool32_get(&p->sound_loaded[cur_slot]);

    /* 区间循环：在音频线程按精确帧边界切分并触发 seekTarget 回跳 */
    if (ma_atomic_bool32_get(&p->ab_active_atomic) &&
        cur_loaded &&
        ma_sound_is_playing(&p->sounds[cur_slot])) {
        ma_uint64 a_frame = ma_atomic_uint64_get(&p->ab_point_a_frame);
        ma_uint64 b_frame = ma_atomic_uint64_get(&p->ab_point_b_frame);
        ma_uint64 cur_frame = 0;
        if (b_frame > a_frame &&
            ma_sound_get_cursor_in_pcm_frames(&p->sounds[cur_slot], &cur_frame) == MA_SUCCESS &&
            cur_frame + (ma_uint64)frameCount >= b_frame) {
            ma_uint32 remain = 0;
            if (cur_frame < b_frame) {
                ma_uint64 diff = b_frame - cur_frame;
                remain = (diff > (ma_uint64)frameCount) ? frameCount : (ma_uint32)diff;
            }
            if (remain > 0) {
                ma_engine_read_pcm_frames(&p->engine, pFramesOut, remain, NULL);
            }
            ma_sound_seek_to_pcm_frame(&p->sounds[cur_slot], a_frame);
            if (frameCount > remain) {
                float* pTail = ((float*)pFramesOut) + ((size_t)remain * p->channels);
                ma_engine_read_pcm_frames(&p->engine, pTail, frameCount - remain, NULL);
            }
            rondo_audio_leave_sound_access(p);
            return;
        }
    }

    /* 无缝切换主路径：按 CUE 终点或音频文件总长在精确帧边界晋升下一曲 */
    if (ma_atomic_bool32_get(&p->gapless_enabled) &&
        !ma_atomic_bool32_get(&p->ab_active_atomic) &&
        ma_atomic_uint32_get(&p->next_state) == RONDO_NEXT_READY &&
        cur_loaded &&
        ma_sound_is_playing(&p->sounds[cur_slot])) {
        ma_uint64 end_frame = ma_atomic_uint64_get(&p->active_end_frame);
        if (end_frame == 0) {
            end_frame = ma_atomic_uint64_get(&p->slot_length_frames[cur_slot]);
        }
        ma_uint64 cur_frame = 0;
        if (end_frame > 0 && ma_sound_get_cursor_in_pcm_frames(&p->sounds[cur_slot], &cur_frame) == MA_SUCCESS) {
            if (cur_frame + (ma_uint64)frameCount >= end_frame) {
                ma_uint32 remain = 0;
                if (end_frame > cur_frame) {
                    ma_uint64 diff = end_frame - cur_frame;
                    remain = (diff > (ma_uint64)frameCount) ? frameCount : (ma_uint32)diff;
                }
                if (remain > 0) {
                    ma_engine_read_pcm_frames(&p->engine, pFramesOut, remain, NULL);
                }
                rondo_promote_next_slot_in_audio_thread(p, cur_slot);
                if (frameCount > remain) {
                    float* pTail = ((float*)pFramesOut) + ((size_t)remain * p->channels);
                    ma_engine_read_pcm_frames(&p->engine, pTail, frameCount - remain, NULL);
                }
                rondo_audio_leave_sound_access(p);
                return;
            }
        }
    }

    ma_bool32 check_vbr_eof = (
        ma_atomic_bool32_get(&p->gapless_enabled) &&
        !ma_atomic_bool32_get(&p->ab_active_atomic) &&
        ma_atomic_uint32_get(&p->next_state) == RONDO_NEXT_READY &&
        cur_loaded &&
        ma_sound_is_playing(&p->sounds[cur_slot])
    );
    ma_uint64 cur_before = 0;
    if (check_vbr_eof) {
        if (ma_sound_get_cursor_in_pcm_frames(&p->sounds[cur_slot], &cur_before) != MA_SUCCESS) {
            check_vbr_eof = MA_FALSE;
        }
    }

    ma_engine_read_pcm_frames(&p->engine, pFramesOut, frameCount, NULL);

    /* 兜底处理：兼容部分 VBR 编码提前触发 EOF 而未触及 length_frames 的场景，并补齐当帧余量 */
    if (check_vbr_eof && ma_sound_at_end(&p->sounds[cur_slot])) {
        ma_uint64 cur_after = cur_before;
        ma_sound_get_cursor_in_pcm_frames(&p->sounds[cur_slot], &cur_after);
        ma_uint32 consumed = frameCount;
        if (cur_after >= cur_before && (cur_after - cur_before) < (ma_uint64)frameCount) {
            consumed = (ma_uint32)(cur_after - cur_before);
        }
        rondo_promote_next_slot_in_audio_thread(p, cur_slot);
        if (consumed < frameCount) {
            float* pTail = ((float*)pFramesOut) + ((size_t)consumed * p->channels);
            ma_engine_read_pcm_frames(&p->engine, pTail, frameCount - consumed, NULL);
        }
    }

    rondo_audio_leave_sound_access(p);
}

static void rondo_device_notification_callback(const ma_device_notification* pNotification) {
    if (!pNotification || !pNotification->pDevice) return;
    rondo_audio_engine_t* p = (rondo_audio_engine_t*)pNotification->pDevice->pUserData;
    if (!p) return;

    if (pNotification->type == ma_device_notification_type_stopped) {
        if (!ma_atomic_bool32_get(&p->suppress_stop_notification)) {
            ma_atomic_bool32_set(&p->device_stop_notified, MA_TRUE);
        }
    } else if (pNotification->type == ma_device_notification_type_started) {
        ma_atomic_bool32_set(&p->device_stop_notified, MA_FALSE);
    }
}

static void rondo_safe_copy_str(char* dst, size_t dst_cap, const char* src) {
    if (!dst || dst_cap == 0) return;
    if (!src) {
        dst[0] = '\0';
        return;
    }
    snprintf(dst, dst_cap, "%s", src);
    dst[dst_cap - 1] = '\0';
}

static ma_backend rondo_backend_code_to_ma(ma_uint32 backend_type) {
    switch (backend_type) {
        case RONDO_BACKEND_WASAPI_EXCLUSIVE:
        case RONDO_BACKEND_WASAPI_SHARED:
            return ma_backend_wasapi;
        case RONDO_BACKEND_DSOUND:
            return ma_backend_dsound;
        case RONDO_BACKEND_WINMM:
            return ma_backend_winmm;
        case RONDO_BACKEND_NULL:
            return ma_backend_null;
        default:
            return ma_backend_wasapi;
    }
}

static ma_bool32 rondo_is_dsound_null_guid(const ma_device_id* pId) {
    if (!pId) return MA_TRUE;
    for (size_t i = 0; i < sizeof(pId->dsound); ++i) {
        if (pId->dsound[i] != 0) {
            return MA_FALSE;
        }
    }
    return MA_TRUE;
}

static void rondo_encode_device_id(ma_backend backend, const ma_device_id* pId, char* out, size_t out_cap) {
    if (!out || out_cap == 0) return;
    out[0] = '\0';
    if (!pId) return;

    if (backend == ma_backend_wasapi) {
#if defined(MA_WIN32)
        char utf8_buf[RONDO_DEVICE_ID_MAX_LEN] = {0};
        if (WideCharToMultiByte(CP_UTF8, 0, (const wchar_t*)pId->wasapi, -1, utf8_buf, (int)sizeof(utf8_buf), NULL, NULL) > 0) {
            snprintf(out, out_cap, "wasapi:%s", utf8_buf);
            out[out_cap - 1] = '\0';
        }
#endif
    } else if (backend == ma_backend_dsound) {
        static const char hex[] = "0123456789abcdef";
        char hex_buf[33];
        for (int i = 0; i < 16; ++i) {
            ma_uint8 b = pId->dsound[i];
            hex_buf[i * 2] = hex[(b >> 4) & 0x0F];
            hex_buf[i * 2 + 1] = hex[b & 0x0F];
        }
        hex_buf[32] = '\0';
        snprintf(out, out_cap, "dsound:%s", hex_buf);
        out[out_cap - 1] = '\0';
    } else if (backend == ma_backend_winmm) {
        snprintf(out, out_cap, "winmm:%u", (unsigned int)pId->winmm);
        out[out_cap - 1] = '\0';
    } else if (backend == ma_backend_null) {
        snprintf(out, out_cap, "null:%d", pId->nullbackend);
        out[out_cap - 1] = '\0';
    }
}

/* DirectSound 与 WinMM 的 A 版枚举接口返回系统 CP_ACP 编码，须转换为 UTF-8 供 Rust/UI 消费 */
static void rondo_copy_device_name_utf8(ma_backend backend, const char* raw_name, char* out, size_t out_cap) {
    if (!out || out_cap == 0) return;
    if (!raw_name || raw_name[0] == '\0') {
        out[0] = '\0';
        return;
    }

#if defined(MA_WIN32)
    if (backend == ma_backend_dsound || backend == ma_backend_winmm) {
        int wlen = MultiByteToWideChar(CP_ACP, 0, raw_name, -1, NULL, 0);
        if (wlen > 0 && wlen <= 512) {
            wchar_t wbuf[512];
            if (MultiByteToWideChar(CP_ACP, 0, raw_name, -1, wbuf, wlen) > 0) {
                if (WideCharToMultiByte(CP_UTF8, 0, wbuf, -1, out, (int)out_cap, NULL, NULL) > 0) {
                    out[out_cap - 1] = '\0';
                    return;
                }
            }
        }
    }
#else
    (void)backend;
#endif

    rondo_safe_copy_str(out, out_cap, raw_name);
}

/* Rust 侧传入 UTF-8 路径，而 miniaudio 窄字符接口在 Windows 下走 CreateFileA（CP_ACP），
 * 非 UTF-8 系统代码页（如中文 Win10 默认 GBK）会导致非 ASCII 路径乱码无法打开。 */
#if defined(MA_WIN32)
static wchar_t* rondo_utf8_to_wide_alloc(const char* utf8) {
    if (!utf8 || utf8[0] == '\0') return NULL;
    int wlen = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, -1, NULL, 0);
    if (wlen <= 0) return NULL;
    wchar_t* wbuf = (wchar_t*)malloc((size_t)wlen * sizeof(wchar_t));
    if (!wbuf) return NULL;
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, -1, wbuf, wlen) <= 0) {
        free(wbuf);
        return NULL;
    }
    return wbuf;
}
#endif

static ma_result rondo_sound_init_from_utf8_file(
    ma_engine* pEngine,
    const char* pFilePath,
    ma_uint32 flags,
    ma_sound_group* pGroup,
    ma_fence* pDoneFence,
    ma_sound* pSound
) {
#if defined(MA_WIN32)
    wchar_t* wpath = rondo_utf8_to_wide_alloc(pFilePath);
    if (!wpath) return MA_INVALID_ARGS;
    ma_result res = ma_sound_init_from_file_w(pEngine, wpath, flags, pGroup, pDoneFence, pSound);
    free(wpath);
    return res;
#else
    return ma_sound_init_from_file(pEngine, pFilePath, flags, pGroup, pDoneFence, pSound);
#endif
}

static ma_result rondo_decoder_init_utf8_file(
    const char* pFilePath,
    const ma_decoder_config* pConfig,
    ma_decoder* pDecoder
) {
#if defined(MA_WIN32)
    wchar_t* wpath = rondo_utf8_to_wide_alloc(pFilePath);
    if (!wpath) return MA_INVALID_ARGS;
    ma_result res = ma_decoder_init_file_w(wpath, pConfig, pDecoder);
    free(wpath);
    return res;
#else
    return ma_decoder_init_file(pFilePath, pConfig, pDecoder);
#endif
}

static ma_bool32 rondo_find_playback_device_in_context(
    ma_context* pCtx,
    const char* requested_id,
    ma_device_id* pOutId,
    char* out_id_str,
    size_t id_cap,
    char* out_name,
    size_t name_cap
) {
    if (out_id_str && id_cap > 0) out_id_str[0] = '\0';
    if (out_name && name_cap > 0) out_name[0] = '\0';
    if (!pCtx) return MA_FALSE;

    ma_device_info* pPlaybackInfos = NULL;
    ma_uint32 playbackCount = 0;

#if defined(MA_WIN32) && !defined(MA_XBOX)
    HRESULT co_hr = ma_CoInitializeEx(pCtx, NULL, MA_COINIT_VALUE);
#endif
    ma_result res = ma_context_get_devices(pCtx, &pPlaybackInfos, &playbackCount, NULL, NULL);
#if defined(MA_WIN32) && !defined(MA_XBOX)
    if (co_hr == S_OK || co_hr == S_FALSE) {
        ma_CoUninitialize(pCtx);
    }
#endif

    if (res != MA_SUCCESS || !pPlaybackInfos || playbackCount == 0) {
        return MA_FALSE;
    }

    ma_bool32 has_request = (requested_id != NULL && requested_id[0] != '\0');
    ma_backend backend = pCtx->backend;
    char fallback_default_name[RONDO_DEVICE_NAME_MAX_LEN] = {0};

    for (ma_uint32 i = 0; i < playbackCount; ++i) {
        ma_bool32 is_dsound_null = (backend == ma_backend_dsound && rondo_is_dsound_null_guid(&pPlaybackInfos[i].id));
        if (has_request) {
            if (is_dsound_null) continue;
            char id_buf[RONDO_DEVICE_ID_MAX_LEN];
            rondo_encode_device_id(backend, &pPlaybackInfos[i].id, id_buf, sizeof(id_buf));
            if (id_buf[0] != '\0' && strcmp(id_buf, requested_id) == 0) {
                if (pOutId) {
                    *pOutId = pPlaybackInfos[i].id;
                }
                if (out_id_str && id_cap > 0) {
                    rondo_safe_copy_str(out_id_str, id_cap, id_buf);
                }
                if (out_name && name_cap > 0) {
                    rondo_copy_device_name_utf8(backend, pPlaybackInfos[i].name, out_name, name_cap);
                }
                return MA_TRUE;
            }
        } else if (pPlaybackInfos[i].isDefault) {
            if (!is_dsound_null) {
                if (out_name && name_cap > 0) {
                    rondo_copy_device_name_utf8(backend, pPlaybackInfos[i].name, out_name, name_cap);
                }
                return MA_FALSE;
            } else if (fallback_default_name[0] == '\0') {
                rondo_copy_device_name_utf8(backend, pPlaybackInfos[i].name, fallback_default_name, sizeof(fallback_default_name));
            }
        }
    }

    if (!has_request && out_name && name_cap > 0 && fallback_default_name[0] != '\0') {
        rondo_safe_copy_str(out_name, name_cap, fallback_default_name);
    }
    return MA_FALSE;
}

static ma_result rondo_init_device(rondo_audio_engine_t* p, ma_share_mode share_mode) {
    if (!p || !p->context_initialized) return MA_INVALID_ARGS;
    if (p->device_initialized) return MA_SUCCESS;

    p->effective_device_id[0] = '\0';
    p->effective_device_name[0] = '\0';

    ma_device_id matched_id;
    memset(&matched_id, 0, sizeof(matched_id));
    char matched_id_str[RONDO_DEVICE_ID_MAX_LEN] = {0};
    char matched_name[RONDO_DEVICE_NAME_MAX_LEN] = {0};
    ma_bool32 use_specific = MA_FALSE;

    if (p->requested_device_id[0] != '\0') {
        use_specific = rondo_find_playback_device_in_context(
            &p->context,
            p->requested_device_id,
            &matched_id,
            matched_id_str,
            sizeof(matched_id_str),
            matched_name,
            sizeof(matched_name)
        );
        if (!use_specific) {
            p->device_fallback = MA_TRUE;
            rondo_find_playback_device_in_context(
                &p->context,
                NULL,
                NULL,
                NULL,
                0,
                matched_name,
                sizeof(matched_name)
            );
        }
    } else {
        rondo_find_playback_device_in_context(
            &p->context,
            NULL,
            NULL,
            NULL,
            0,
            matched_name,
            sizeof(matched_name)
        );
    }

    ma_device_config dev_cfg = ma_device_config_init(ma_device_type_playback);
    dev_cfg.playback.pDeviceID = use_specific ? &matched_id : NULL;
    dev_cfg.playback.format = ma_format_f32;
    dev_cfg.playback.channels = 2;
    dev_cfg.playback.shareMode = share_mode;
    /* 首次初始化传 0 跟随硬件原生采样率（WASAPI 独占避免强重采样）；设备恢复时锁定既有引擎采样率 */
    dev_cfg.sampleRate = (p->sample_rate > 0) ? p->sample_rate : 0;
    ma_uint32 target_periods = 3;
    ma_uint32 target_period_ms = 17;
    rondo_compute_device_periods(p->buffer_latency_ms, &target_periods, &target_period_ms);
    dev_cfg.periods = target_periods;
    dev_cfg.periodSizeInMilliseconds = target_period_ms;
    dev_cfg.dataCallback = rondo_audio_data_callback;
    dev_cfg.pUserData = p;
    dev_cfg.notificationCallback = rondo_device_notification_callback;
    dev_cfg.noPreSilencedOutputBuffer = MA_TRUE;

    ma_atomic_bool32_set(&p->device_stop_notified, MA_FALSE);
    ma_atomic_bool32_set(&p->suppress_stop_notification, MA_FALSE);

#if defined(MA_WIN32) && !defined(MA_XBOX)
    ma_context* pCtx = &p->context;
    HRESULT co_hr = ma_CoInitializeEx(pCtx, NULL, MA_COINIT_VALUE);
#endif
    ma_result res = ma_device_init(&p->context, &dev_cfg, &p->device);

    /* 仅非独占模式在此回退默认设备，确保 WASAPI 独占受限时优先保留同一目标设备回退共享模式 */
    if (res != MA_SUCCESS && use_specific && share_mode != ma_share_mode_exclusive) {
        p->device_fallback = MA_TRUE;
        use_specific = MA_FALSE;
        matched_id_str[0] = '\0';
        matched_name[0] = '\0';
        rondo_find_playback_device_in_context(
            &p->context,
            NULL,
            NULL,
            NULL,
            0,
            matched_name,
            sizeof(matched_name)
        );
        dev_cfg.playback.pDeviceID = NULL;
        res = ma_device_init(&p->context, &dev_cfg, &p->device);
    }
#if defined(MA_WIN32) && !defined(MA_XBOX)
    if (co_hr == S_OK || co_hr == S_FALSE) {
        ma_CoUninitialize(pCtx);
    }
#endif

    if (res == MA_SUCCESS) {
        p->device_initialized = MA_TRUE;
        if (p->device.sampleRate > 0 && p->device.playback.internalPeriodSizeInFrames > 0) {
            ma_uint32 actual_periods = (p->device.playback.internalPeriods > 0)
                ? p->device.playback.internalPeriods
                : 1;
            ma_uint64 total_frames = (ma_uint64)p->device.playback.internalPeriodSizeInFrames * (ma_uint64)actual_periods;
            ma_uint64 ms = (total_frames * 1000ULL +
                            (ma_uint64)(p->device.sampleRate / 2)) /
                           (ma_uint64)p->device.sampleRate;
            p->actual_buffer_latency_ms = (ms > 0) ? (ma_uint32)ms : 1;
        } else {
            p->actual_buffer_latency_ms = p->buffer_latency_ms;
        }
        if (use_specific) {
            rondo_safe_copy_str(p->effective_device_id, sizeof(p->effective_device_id), matched_id_str);
        }
        if (matched_name[0] != '\0') {
            rondo_safe_copy_str(p->effective_device_name, sizeof(p->effective_device_name), matched_name);
        } else if (p->device.playback.name[0] != '\0') {
            rondo_copy_device_name_utf8(
                p->context.backend,
                p->device.playback.name,
                p->effective_device_name,
                sizeof(p->effective_device_name)
            );
        }
    }
    return res;
}

static void rondo_uninit_device(rondo_audio_engine_t* p) {
    if (!p || !p->device_initialized) return;

    ma_atomic_bool32_set(&p->suppress_stop_notification, MA_TRUE);
    if (p->engine_initialized) {
        p->engine.pDevice = NULL;
    }

#if defined(MA_WIN32) && !defined(MA_XBOX)
    ma_context* pCtx = &p->context;
    HRESULT co_hr = ma_CoInitializeEx(pCtx, NULL, MA_COINIT_VALUE);
#endif
    ma_device_uninit(&p->device);
#if defined(MA_WIN32) && !defined(MA_XBOX)
    if (co_hr == S_OK || co_hr == S_FALSE) {
        ma_CoUninitialize(pCtx);
    }
#endif

    p->device_initialized = MA_FALSE;
    ma_atomic_bool32_set(&p->device_stop_notified, MA_FALSE);
    ma_atomic_bool32_set(&p->suppress_stop_notification, MA_FALSE);
}

static void rondo_dsp_node_process(ma_node* pNode, const float** ppFramesIn, ma_uint32* pFrameCountIn, float** ppFramesOut, ma_uint32* pFrameCountOut) {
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

    ma_uint32 w = ma_atomic_uint32_get(&p->spectrum_ring.write_idx);
    float* ring = p->spectrum_ring.buffer;

    /* 极速透明直通路径：立体声 + 无激活 EQ 频段 + 预衰减稳态在 1.0（零染色透传原始采样） */
    if (channels == 2 && active_mask == 0 && cur == 1.0f && target == 1.0f) {
        for (ma_uint32 i = 0; i < frames; ++i) {
            float l = pIn[i * 2];
            float r = pIn[i * 2 + 1];
            pOut[i * 2] = l;
            pOut[i * 2 + 1] = r;
            ring[w & RONDO_RING_BUFFER_MASK] = (l + r) * 0.5f;
            w++;
        }
        ma_atomic_uint32_set(&p->spectrum_ring.write_idx, w);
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
        ma_atomic_uint32_set(&p->spectrum_ring.write_idx, w);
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
    if (active_mask == 0 && cur == 1.0f && target == 1.0f) {
        for (ma_uint32 i = 0; i < frames; ++i) {
            ma_uint32 base = i * channels;
            for (ma_uint32 c = 0; c < channels; ++c) {
                pOut[base + c] = src[base + c];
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
    ma_atomic_uint32_set(&p->spectrum_ring.write_idx, w);
    *pFrameCountOut = frames;
}

static ma_node_vtable g_rondo_dsp_node_vtable = {
    rondo_dsp_node_process,
    NULL,
    1, /* 输入总线数 */
    1, /* 输出总线数 */
    0
};

static ma_bool32 rondo_try_init_backend(rondo_audio_engine_t* p, ma_backend backend, ma_share_mode share_mode, ma_context_config* pCtxCfg) {
    if (ma_context_init(&backend, 1, pCtxCfg, &p->context) != MA_SUCCESS) {
        return MA_FALSE;
    }
    p->context_initialized = MA_TRUE;
    if (rondo_init_device(p, share_mode) == MA_SUCCESS) {
        return MA_TRUE;
    }
    ma_context_uninit(&p->context);
    p->context_initialized = MA_FALSE;
    return MA_FALSE;
}

#ifdef __cplusplus
extern "C" {
#endif

MA_API void rondo_audio_engine_destroy(rondo_audio_engine_t* p);

/* 取消或等待清理已预加载的备用槽位（仅在外部 Mutex 串行保护下调用）。 */
MA_API void rondo_audio_engine_clear_next(rondo_audio_engine_t* p) {
    if (!p) return;

    ma_uint32 st = ma_atomic_uint32_get(&p->next_state);
    if (st == RONDO_NEXT_READY) {
        ma_uint32 expected = RONDO_NEXT_READY;
        if (ma_atomic_uint32_compare_exchange(&p->next_state, &expected, RONDO_NEXT_EMPTY)) {
            ma_uint32 standby = 0;
            ma_bool32 was_loaded = MA_FALSE;
            if (rondo_ctrl_acquire_sound_access(p)) {
                ma_uint32 cur = ma_atomic_uint32_get(&p->active_slot);
                standby = 1u - (cur < 2 ? cur : 0);
                was_loaded = ma_atomic_bool32_get(&p->sound_loaded[standby]);
                ma_atomic_bool32_set(&p->sound_loaded[standby], MA_FALSE);
                rondo_ctrl_release_sound_access(p);
            }
            if (was_loaded) {
                ma_sound_uninit(&p->sounds[standby]);
            }
            ma_atomic_uint64_set(&p->slot_length_frames[standby], 0);
            ma_atomic_uint64_set(&p->next_end_frame, 0);
            return;
        }
    }

    /* 若音频线程恰好进入 PROMOTING，有界等待其过渡至 PROMOTED_CLEANUP */
    for (ma_uint32 spin = 0; spin < 20000 && ma_atomic_uint32_get(&p->next_state) == RONDO_NEXT_PROMOTING; ++spin) {
#if defined(MA_WIN32)
        Sleep(spin < 200 ? 0 : 1);
#endif
    }

    if (ma_atomic_uint32_get(&p->next_state) == RONDO_NEXT_PROMOTED_CLEANUP) {
        ma_uint32 old_slot = 0;
        ma_bool32 was_loaded = MA_FALSE;
        if (rondo_ctrl_acquire_sound_access(p)) {
            ma_uint32 cur = ma_atomic_uint32_get(&p->active_slot);
            old_slot = 1u - (cur < 2 ? cur : 0);
            was_loaded = ma_atomic_bool32_get(&p->sound_loaded[old_slot]);
            ma_atomic_bool32_set(&p->sound_loaded[old_slot], MA_FALSE);
            rondo_ctrl_release_sound_access(p);
        }
        if (was_loaded) {
            ma_sound_uninit(&p->sounds[old_slot]);
        }
        ma_atomic_uint64_set(&p->slot_length_frames[old_slot], 0);
        ma_atomic_uint32_set(&p->next_state, RONDO_NEXT_EMPTY);
    }

    ma_atomic_uint64_set(&p->next_end_frame, 0);
}

/* 创建音频引擎实例（支持指定驱动、WASAPI 独占回退共享、自定义缓冲毫秒与 Gapless 开关）。
 * backend_type: 0=Auto, 1=WASAPI_Shared, 2=WASAPI_Exclusive, 3=DirectSound, 4=WinMM。 */
MA_API rondo_audio_engine_t* rondo_audio_engine_create_ex(
    ma_uint32 backend_type,
    ma_uint32 buffer_latency_ms,
    ma_bool32 gapless_enabled,
    const char* pDeviceID
) {
    rondo_audio_engine_t* p = (rondo_audio_engine_t*)calloc(1, sizeof(rondo_audio_engine_t));
    if (!p) return NULL;

    p->requested_backend_type = backend_type;
    p->buffer_latency_ms = rondo_clamp_latency_ms(buffer_latency_ms);
    p->actual_buffer_latency_ms = p->buffer_latency_ms;
    if (pDeviceID && pDeviceID[0] != '\0') {
        rondo_safe_copy_str(p->requested_device_id, sizeof(p->requested_device_id), pDeviceID);
    }
    ma_atomic_bool32_set(&p->gapless_enabled, gapless_enabled ? MA_TRUE : MA_FALSE);
    ma_atomic_uint32_set(&p->active_slot, 0);
    ma_atomic_uint32_set(&p->next_state, RONDO_NEXT_EMPTY);
    ma_atomic_uint32_set(&p->sound_ctrl_state, RONDO_SOUND_ACCESS_IDLE);
    p->slot_replay_gain_linear[0] = 1.0f;
    p->slot_replay_gain_linear[1] = 1.0f;

    if (ma_log_init(NULL, &p->log) == MA_SUCCESS) {
        p->log_initialized = MA_TRUE;
    }

    ma_context_config ctx_cfg = ma_context_config_init();
    ctx_cfg.pLog = p->log_initialized ? &p->log : NULL;

    if (backend_type == RONDO_BACKEND_WASAPI_EXCLUSIVE) {
        if (rondo_try_init_backend(p, ma_backend_wasapi, ma_share_mode_exclusive, &ctx_cfg)) {
            p->effective_backend_type = RONDO_BACKEND_WASAPI_EXCLUSIVE;
        } else {
            p->exclusive_fallback = MA_TRUE;
            if (rondo_try_init_backend(p, ma_backend_wasapi, ma_share_mode_shared, &ctx_cfg)) {
                p->effective_backend_type = RONDO_BACKEND_WASAPI_SHARED;
            }
        }
    } else if (backend_type == RONDO_BACKEND_WASAPI_SHARED) {
        if (rondo_try_init_backend(p, ma_backend_wasapi, ma_share_mode_shared, &ctx_cfg)) {
            p->effective_backend_type = RONDO_BACKEND_WASAPI_SHARED;
        }
    } else if (backend_type == RONDO_BACKEND_DSOUND) {
        if (rondo_try_init_backend(p, ma_backend_dsound, ma_share_mode_shared, &ctx_cfg)) {
            p->effective_backend_type = RONDO_BACKEND_DSOUND;
        }
    } else if (backend_type == RONDO_BACKEND_WINMM) {
        if (rondo_try_init_backend(p, ma_backend_winmm, ma_share_mode_shared, &ctx_cfg)) {
            p->effective_backend_type = RONDO_BACKEND_WINMM;
        }
    }

    /* 自动模式或指定后端失败时的标准回退链 */
    if (!p->device_initialized) {
        const ma_backend fallback_backends[4] = {
            ma_backend_wasapi,
            ma_backend_dsound,
            ma_backend_winmm,
            ma_backend_null
        };
        const ma_uint32 fallback_codes[4] = {
            RONDO_BACKEND_WASAPI_SHARED,
            RONDO_BACKEND_DSOUND,
            RONDO_BACKEND_WINMM,
            RONDO_BACKEND_NULL
        };
        for (int i = 0; i < 4; ++i) {
            if (rondo_try_init_backend(p, fallback_backends[i], ma_share_mode_shared, &ctx_cfg)) {
                p->effective_backend_type = fallback_codes[i];
                break;
            }
        }
    }

    if (!p->device_initialized) {
        if (p->log_initialized) ma_log_uninit(&p->log);
        free(p);
        return NULL;
    }

    ma_engine_config cfg = ma_engine_config_init();
    cfg.pContext = &p->context;
    cfg.pDevice = &p->device;
    cfg.pLog = p->log_initialized ? &p->log : NULL;
    cfg.channels = p->device.playback.channels ? p->device.playback.channels : 2;
    cfg.sampleRate = p->device.sampleRate ? p->device.sampleRate : 48000;
    cfg.noAutoStart = MA_TRUE;

    ma_result res = ma_engine_init(&cfg, &p->engine);
    if (res != MA_SUCCESS) {
        rondo_uninit_device(p);
        if (p->context_initialized) ma_context_uninit(&p->context);
        if (p->log_initialized) ma_log_uninit(&p->log);
        free(p);
        return NULL;
    }
    p->engine_initialized = MA_TRUE;

    p->sample_rate = ma_engine_get_sample_rate(&p->engine);
    p->channels = ma_engine_get_channels(&p->engine);
    p->user_volume = 1.0f;
    p->eq_enabled = MA_TRUE;
    ma_atomic_bool32_set(&p->eq_enabled_atomic, MA_TRUE);
    p->eq_preamp_enabled = MA_FALSE;
    ma_atomic_bool32_set(&p->eq_preamp_enabled_atomic, MA_FALSE);
    ma_atomic_uint32_set(&p->eq_dirty_mask, 0);
    p->eq_preamp_current_linear = 1.0f;
    p->eq_preamp_target_linear = 1.0f;
    p->eq_preamp_smooth_coeff = (p->sample_rate > 0)
        ? (1.0f - expf(-1.0f / (RONDO_PREAMP_SMOOTH_SEC * (float)p->sample_rate)))
        : 0.0014f;
    ma_engine_set_volume(&p->engine, p->user_volume);

    /* 节点图拓扑：sounds[0/1] (ReplayGain) -> dsp_node (稀疏 EQ + 预衰减 + 软限幅 + 频谱采样) -> endpoint (user_volume) */
    ma_node_graph* pGraph = ma_engine_get_node_graph(&p->engine);
    ma_node* pEndpoint = (ma_node*)ma_engine_get_endpoint(&p->engine);

    ma_uint32 channels = p->channels;
    ma_node_config dsp_cfg = ma_node_config_init();
    dsp_cfg.vtable = &g_rondo_dsp_node_vtable;
    dsp_cfg.pInputChannels = &channels;
    dsp_cfg.pOutputChannels = &channels;
    if (ma_node_init(pGraph, &dsp_cfg, NULL, &p->dsp_node.base) != MA_SUCCESS) {
        rondo_audio_engine_destroy(p);
        return NULL;
    }
    p->dsp_node_initialized = MA_TRUE;
    p->dsp_node.pEngine = p;

    if (ma_node_attach_output_bus(&p->dsp_node, 0, pEndpoint, 0) != MA_SUCCESS) {
        rondo_audio_engine_destroy(p);
        return NULL;
    }

    ma_atomic_bool32_set(&p->engine_ready, MA_TRUE);
    if (ma_device_start(&p->device) != MA_SUCCESS) {
        rondo_audio_engine_destroy(p);
        return NULL;
    }

    return p;
}

MA_API rondo_audio_engine_t* rondo_audio_engine_create(ma_uint32 backend_type, const char* pDeviceID) {
    return rondo_audio_engine_create_ex(backend_type, 50, MA_TRUE, pDeviceID);
}

MA_API void rondo_audio_engine_destroy(rondo_audio_engine_t* p) {
    if (!p) return;
    ma_atomic_bool32_set(&p->engine_ready, MA_FALSE);
    rondo_uninit_device(p);
    for (int i = 0; i < 2; ++i) {
        if (ma_atomic_bool32_get(&p->sound_loaded[i])) {
            ma_sound_uninit(&p->sounds[i]);
            ma_atomic_bool32_set(&p->sound_loaded[i], MA_FALSE);
        }
    }
    if (p->dsp_node_initialized) {
        ma_node_uninit(&p->dsp_node.base, NULL);
        p->dsp_node_initialized = MA_FALSE;
    }
    if (p->engine_initialized) {
        ma_engine_uninit(&p->engine);
        p->engine_initialized = MA_FALSE;
    }
    if (p->context_initialized) {
        ma_context_uninit(&p->context);
        p->context_initialized = MA_FALSE;
    }
    if (p->log_initialized) {
        ma_log_uninit(&p->log);
        p->log_initialized = MA_FALSE;
    }
    free(p);
}

MA_API ma_uint32 rondo_audio_engine_get_effective_backend(rondo_audio_engine_t* p) {
    if (!p) return RONDO_BACKEND_AUTO;
    return p->effective_backend_type;
}

MA_API ma_bool32 rondo_audio_engine_did_exclusive_fallback(rondo_audio_engine_t* p) {
    if (!p) return MA_FALSE;
    return p->exclusive_fallback;
}

MA_API ma_uint32 rondo_audio_engine_get_buffer_latency_ms(rondo_audio_engine_t* p) {
    if (!p) return 50;
    return p->buffer_latency_ms;
}

MA_API ma_uint32 rondo_audio_engine_get_actual_buffer_latency_ms(rondo_audio_engine_t* p) {
    if (!p) return 50;
    return p->actual_buffer_latency_ms ? p->actual_buffer_latency_ms : p->buffer_latency_ms;
}

MA_API const char* rondo_audio_engine_get_effective_device_id(rondo_audio_engine_t* p) {
    if (!p) return "";
    return p->effective_device_id;
}

MA_API const char* rondo_audio_engine_get_effective_device_name(rondo_audio_engine_t* p) {
    if (!p) return "";
    return p->effective_device_name;
}

MA_API ma_bool32 rondo_audio_engine_did_device_fallback(rondo_audio_engine_t* p) {
    if (!p) return MA_FALSE;
    return p->device_fallback;
}

MA_API ma_result rondo_enumerate_playback_devices(
    ma_uint32 backend_type,
    rondo_playback_device_info_t* out_devices,
    ma_uint32 max_devices,
    ma_uint32* out_count
) {
    if (out_count) *out_count = 0;
    if (!out_devices || max_devices == 0) return MA_INVALID_ARGS;

    ma_backend backend = rondo_backend_code_to_ma(backend_type);
    ma_context ctx;
    memset(&ctx, 0, sizeof(ctx));
    ma_context_config ctx_cfg = ma_context_config_init();

    ma_result res = ma_context_init(&backend, 1, &ctx_cfg, &ctx);
    if (res != MA_SUCCESS) {
        return res;
    }

    ma_device_info* pPlaybackInfos = NULL;
    ma_uint32 playbackCount = 0;
    ma_context* pCtx = &ctx;
#if defined(MA_WIN32) && !defined(MA_XBOX)
    HRESULT co_hr = ma_CoInitializeEx(pCtx, NULL, MA_COINIT_VALUE);
#endif
    res = ma_context_get_devices(pCtx, &pPlaybackInfos, &playbackCount, NULL, NULL);
#if defined(MA_WIN32) && !defined(MA_XBOX)
    if (co_hr == S_OK || co_hr == S_FALSE) {
        ma_CoUninitialize(pCtx);
    }
#endif
    if (res == MA_SUCCESS && pPlaybackInfos) {
        ma_uint32 written = 0;
        for (ma_uint32 i = 0; i < playbackCount && written < max_devices; ++i) {
            if (backend == ma_backend_dsound && rondo_is_dsound_null_guid(&pPlaybackInfos[i].id)) {
                continue;
            }
            char id_buf[RONDO_DEVICE_ID_MAX_LEN];
            rondo_encode_device_id(backend, &pPlaybackInfos[i].id, id_buf, sizeof(id_buf));
            if (id_buf[0] == '\0') {
                continue;
            }
            rondo_safe_copy_str(out_devices[written].id, sizeof(out_devices[written].id), id_buf);
            rondo_copy_device_name_utf8(
                backend,
                pPlaybackInfos[i].name,
                out_devices[written].name,
                sizeof(out_devices[written].name)
            );
            out_devices[written].is_default = pPlaybackInfos[i].isDefault ? MA_TRUE : MA_FALSE;
            written++;
        }
        if (out_count) *out_count = written;
    }

    ma_context_uninit(pCtx);
    return res;
}

MA_API void rondo_audio_engine_set_gapless_enabled(rondo_audio_engine_t* p, ma_bool32 enabled) {
    if (!p) return;
    ma_atomic_bool32_set(&p->gapless_enabled, enabled ? MA_TRUE : MA_FALSE);
    if (!enabled) {
        rondo_audio_engine_clear_next(p);
    }
}

MA_API void rondo_audio_engine_set_active_end_ms(rondo_audio_engine_t* p, ma_uint32 end_ms) {
    if (!p) return;
    if (end_ms == 0 || p->sample_rate == 0) {
        ma_atomic_uint64_set(&p->active_end_frame, 0);
    } else {
        ma_uint64 end_frame = (ma_uint64)end_ms * (ma_uint64)p->sample_rate / 1000ULL;
        ma_atomic_uint64_set(&p->active_end_frame, end_frame);
    }
}

/* 查询底层输出设备健康状态与回调心跳计数。
 * 返回值：0=未初始化, 1=运行中, 2=已停止/异常中断, 3=正在启动或停止过渡中。 */
MA_API ma_uint32 rondo_audio_engine_get_device_health(rondo_audio_engine_t* p, ma_uint32* out_heartbeat) {
    if (!p) {
        if (out_heartbeat) *out_heartbeat = 0;
        return RONDO_DEVICE_HEALTH_UNINITIALIZED;
    }
    if (out_heartbeat) {
        *out_heartbeat = ma_atomic_uint32_get(&p->callback_heartbeat);
    }
    if (!p->device_initialized) {
        return RONDO_DEVICE_HEALTH_UNINITIALIZED;
    }
    ma_device_state st = ma_device_get_state(&p->device);
    if (st == ma_device_state_uninitialized) {
        return RONDO_DEVICE_HEALTH_UNINITIALIZED;
    }
    if (st == ma_device_state_starting || st == ma_device_state_stopping) {
        return RONDO_DEVICE_HEALTH_TRANSITIONING;
    }
    if (st == ma_device_state_stopped || ma_atomic_bool32_get(&p->device_stop_notified)) {
        return RONDO_DEVICE_HEALTH_STOPPED;
    }
    return RONDO_DEVICE_HEALTH_RUNNING;
}

/* 重建并重启底层音频输出设备，同时保留节点图、EQ、音量与当前曲目解码游标。 */
MA_API ma_result rondo_audio_engine_recover_device(rondo_audio_engine_t* p) {
    if (!p || !p->context_initialized) return MA_INVALID_ARGS;

    rondo_uninit_device(p);

    ma_share_mode share_mode = (p->effective_backend_type == RONDO_BACKEND_WASAPI_EXCLUSIVE)
        ? ma_share_mode_exclusive
        : ma_share_mode_shared;
    ma_result res = rondo_init_device(p, share_mode);
    if (res != MA_SUCCESS && share_mode == ma_share_mode_exclusive) {
        p->exclusive_fallback = MA_TRUE;
        p->effective_backend_type = RONDO_BACKEND_WASAPI_SHARED;
        res = rondo_init_device(p, ma_share_mode_shared);
    }
    if (res != MA_SUCCESS) {
        return res;
    }

    p->engine.pDevice = &p->device;
    res = ma_device_start(&p->device);
    if (res != MA_SUCCESS) {
        rondo_uninit_device(p);
        return res;
    }

    return MA_SUCCESS;
}

/* 仅用于测试或诊断：显式停止底层音频输出设备以模拟系统音频流中断。 */
MA_API ma_result rondo_audio_engine_stop_device(rondo_audio_engine_t* p) {
    if (!p || !p->device_initialized) return MA_INVALID_OPERATION;
    return ma_device_stop(&p->device);
}

MA_API ma_result rondo_audio_engine_load_file(rondo_audio_engine_t* p, const char* pFilePath) {
    if (!p || !pFilePath) return MA_INVALID_ARGS;

    rondo_audio_engine_clear_next(p);
    p->last_polled_switch_seq = ma_atomic_uint32_get(&p->gapless_switch_seq);
    ma_atomic_uint64_set(&p->active_end_frame, 0);

    ma_uint32 cur_slot = 0;
    ma_bool32 was_loaded = MA_FALSE;
    if (rondo_ctrl_acquire_sound_access(p)) {
        cur_slot = ma_atomic_uint32_get(&p->active_slot);
        if (cur_slot >= 2) cur_slot = 0;
        was_loaded = ma_atomic_bool32_get(&p->sound_loaded[cur_slot]);
        ma_atomic_bool32_set(&p->sound_loaded[cur_slot], MA_FALSE);
        rondo_ctrl_release_sound_access(p);
    } else {
        return MA_BUSY;
    }

    if (was_loaded) {
        ma_sound_stop(&p->sounds[cur_slot]);
        ma_sound_uninit(&p->sounds[cur_slot]);
    }
    ma_atomic_uint64_set(&p->slot_length_frames[cur_slot], 0);

    ma_result res = rondo_sound_init_from_utf8_file(&p->engine, pFilePath, MA_SOUND_FLAG_STREAM, NULL, NULL, &p->sounds[cur_slot]);
    if (res != MA_SUCCESS) {
        return res;
    }

    res = ma_node_attach_output_bus(&p->sounds[cur_slot], 0, &p->dsp_node, 0);
    if (res != MA_SUCCESS) {
        ma_sound_uninit(&p->sounds[cur_slot]);
        return res;
    }

    ma_uint64 total_frames = 0;
    if (ma_sound_get_length_in_pcm_frames(&p->sounds[cur_slot], &total_frames) != MA_SUCCESS) {
        total_frames = 0;
    }

    /* 仅在音源侧应用当前槽位 ReplayGain，用户音量由 endpoint 在 dsp_node 之后施加 */
    p->slot_replay_gain_linear[cur_slot] = 1.0f;
    ma_sound_set_volume(&p->sounds[cur_slot], 1.0f);

    if (rondo_ctrl_acquire_sound_access(p)) {
        ma_atomic_uint64_set(&p->slot_length_frames[cur_slot], total_frames);
        ma_atomic_bool32_set(&p->sound_loaded[cur_slot], MA_TRUE);
        p->is_paused = MA_TRUE;
        rondo_ctrl_release_sound_access(p);
    } else {
        ma_sound_uninit(&p->sounds[cur_slot]);
        return MA_BUSY;
    }

    return MA_SUCCESS;
}

/* 预加载下一曲至备用槽位并置为 RONDO_NEXT_READY，供音频回调在尾帧无缝晋升切换。 */
MA_API ma_result rondo_audio_engine_preload_next(
    rondo_audio_engine_t* p,
    const char* pFilePath,
    ma_uint32 start_ms,
    ma_uint32 end_ms,
    float replay_gain_linear
) {
    if (!p || !pFilePath) return MA_INVALID_ARGS;
    if (!ma_atomic_bool32_get(&p->gapless_enabled)) {
        return MA_INVALID_OPERATION;
    }

    rondo_audio_engine_clear_next(p);

    ma_uint32 next_slot = 1;
    ma_bool32 was_loaded = MA_FALSE;
    if (rondo_ctrl_acquire_sound_access(p)) {
        ma_uint32 cur_slot = ma_atomic_uint32_get(&p->active_slot);
        if (cur_slot >= 2) cur_slot = 0;
        next_slot = 1u - cur_slot;
        was_loaded = ma_atomic_bool32_get(&p->sound_loaded[next_slot]);
        ma_atomic_bool32_set(&p->sound_loaded[next_slot], MA_FALSE);
        rondo_ctrl_release_sound_access(p);
    } else {
        return MA_BUSY;
    }

    if (was_loaded) {
        ma_sound_uninit(&p->sounds[next_slot]);
    }
    ma_atomic_uint64_set(&p->slot_length_frames[next_slot], 0);

    ma_result res = rondo_sound_init_from_utf8_file(&p->engine, pFilePath, MA_SOUND_FLAG_STREAM, NULL, NULL, &p->sounds[next_slot]);
    if (res != MA_SUCCESS) {
        return res;
    }

    res = ma_node_attach_output_bus(&p->sounds[next_slot], 0, &p->dsp_node, 0);
    if (res != MA_SUCCESS) {
        ma_sound_uninit(&p->sounds[next_slot]);
        return res;
    }

    ma_uint64 next_total_frames = 0;
    if (ma_sound_get_length_in_pcm_frames(&p->sounds[next_slot], &next_total_frames) != MA_SUCCESS) {
        next_total_frames = 0;
    }

    float clean_rg = rondo_sanitize_replay_gain_linear(replay_gain_linear);
    p->slot_replay_gain_linear[next_slot] = clean_rg;
    ma_sound_set_volume(&p->sounds[next_slot], clean_rg);

    if (start_ms > 0) {
        ma_uint64 start_frame = (ma_uint64)start_ms * (ma_uint64)p->sample_rate / 1000ULL;
        res = ma_sound_seek_to_pcm_frame(&p->sounds[next_slot], start_frame);
        if (res != MA_SUCCESS) {
            ma_sound_uninit(&p->sounds[next_slot]);
            return res;
        }
    }

    ma_uint64 next_end = (end_ms > 0 && p->sample_rate > 0)
        ? ((ma_uint64)end_ms * (ma_uint64)p->sample_rate / 1000ULL)
        : 0ULL;

    if (rondo_ctrl_acquire_sound_access(p)) {
        ma_atomic_uint64_set(&p->slot_length_frames[next_slot], next_total_frames);
        ma_atomic_bool32_set(&p->sound_loaded[next_slot], MA_TRUE);
        ma_atomic_uint64_set(&p->next_end_frame, next_end);
        ma_atomic_uint32_set(&p->next_state, RONDO_NEXT_READY);
        rondo_ctrl_release_sound_access(p);
    } else {
        ma_sound_uninit(&p->sounds[next_slot]);
        return MA_BUSY;
    }

    return MA_SUCCESS;
}

/* 轮询并清理已完成的无缝切歌旧槽位；若自上次轮询以来发生过无缝晋升则返回 1，否则返回 0。 */
MA_API ma_uint32 rondo_audio_engine_poll_gapless_transition(rondo_audio_engine_t* p) {
    if (!p) return 0;

    if (ma_atomic_uint32_get(&p->next_state) == RONDO_NEXT_PROMOTED_CLEANUP) {
        ma_uint32 old_slot = 0;
        ma_bool32 was_loaded = MA_FALSE;
        if (rondo_ctrl_acquire_sound_access(p)) {
            ma_uint32 cur_slot = ma_atomic_uint32_get(&p->active_slot);
            old_slot = 1u - (cur_slot < 2 ? cur_slot : 0);
            was_loaded = ma_atomic_bool32_get(&p->sound_loaded[old_slot]);
            ma_atomic_bool32_set(&p->sound_loaded[old_slot], MA_FALSE);
            rondo_ctrl_release_sound_access(p);
        }
        if (was_loaded) {
            ma_sound_uninit(&p->sounds[old_slot]);
        }
        ma_atomic_uint64_set(&p->slot_length_frames[old_slot], 0);
        ma_atomic_uint32_set(&p->next_state, RONDO_NEXT_EMPTY);
    }

    ma_uint32 seq = ma_atomic_uint32_get(&p->gapless_switch_seq);
    if (seq != p->last_polled_switch_seq) {
        p->last_polled_switch_seq = seq;
        return 1;
    }
    return 0;
}

MA_API ma_result rondo_audio_engine_play(rondo_audio_engine_t* p) {
    if (!p) return MA_INVALID_OPERATION;
    ma_uint32 cur_slot = ma_atomic_uint32_get(&p->active_slot);
    if (cur_slot >= 2 || !ma_atomic_bool32_get(&p->sound_loaded[cur_slot])) return MA_INVALID_OPERATION;
    if (!ma_sound_is_playing(&p->sounds[cur_slot])) {
        ma_sound_set_fade_in_milliseconds(&p->sounds[cur_slot], 0.0f, 1.0f, 8);
    }
    ma_result res = ma_sound_start(&p->sounds[cur_slot]);
    if (res == MA_SUCCESS) {
        p->is_paused = MA_FALSE;
    }
    return res;
}

MA_API ma_result rondo_audio_engine_pause(rondo_audio_engine_t* p) {
    if (!p) return MA_INVALID_OPERATION;
    ma_uint32 cur_slot = ma_atomic_uint32_get(&p->active_slot);
    if (cur_slot >= 2 || !ma_atomic_bool32_get(&p->sound_loaded[cur_slot])) return MA_INVALID_OPERATION;
    ma_result res = ma_sound_stop(&p->sounds[cur_slot]);
    if (res == MA_SUCCESS) {
        p->is_paused = MA_TRUE;
    }
    return res;
}

MA_API ma_result rondo_audio_engine_stop(rondo_audio_engine_t* p) {
    if (!p) return MA_INVALID_OPERATION;
    ma_uint32 cur_slot = ma_atomic_uint32_get(&p->active_slot);
    if (cur_slot >= 2 || !ma_atomic_bool32_get(&p->sound_loaded[cur_slot])) return MA_INVALID_OPERATION;
    ma_sound_stop(&p->sounds[cur_slot]);
    ma_sound_seek_to_pcm_frame(&p->sounds[cur_slot], 0);
    p->is_paused = MA_TRUE;
    return MA_SUCCESS;
}

MA_API ma_result rondo_audio_engine_seek(rondo_audio_engine_t* p, ma_uint32 position_ms) {
    if (!p) return MA_INVALID_OPERATION;
    ma_uint32 cur_slot = ma_atomic_uint32_get(&p->active_slot);
    if (cur_slot >= 2 || !ma_atomic_bool32_get(&p->sound_loaded[cur_slot])) return MA_INVALID_OPERATION;
    ma_uint64 target_frame = (ma_uint64)position_ms * (ma_uint64)p->sample_rate / 1000ULL;
    if (ma_sound_is_playing(&p->sounds[cur_slot])) {
        ma_sound_set_fade_in_milliseconds(&p->sounds[cur_slot], 0.0f, 1.0f, 8);
    }
    return ma_sound_seek_to_pcm_frame(&p->sounds[cur_slot], target_frame);
}

MA_API ma_uint32 rondo_audio_engine_get_position_ms(rondo_audio_engine_t* p) {
    if (!p || p->sample_rate == 0) return 0;
    ma_uint32 cur_slot = ma_atomic_uint32_get(&p->active_slot);
    if (cur_slot >= 2 || !ma_atomic_bool32_get(&p->sound_loaded[cur_slot])) return 0;
    ma_uint64 current_frame = 0;
    if (ma_sound_get_cursor_in_pcm_frames(&p->sounds[cur_slot], &current_frame) != MA_SUCCESS) {
        return 0;
    }
    return (ma_uint32)(current_frame * 1000ULL / p->sample_rate);
}

MA_API ma_uint32 rondo_audio_engine_get_duration_ms(rondo_audio_engine_t* p) {
    if (!p || p->sample_rate == 0) return 0;
    ma_uint32 cur_slot = ma_atomic_uint32_get(&p->active_slot);
    if (cur_slot >= 2 || !ma_atomic_bool32_get(&p->sound_loaded[cur_slot])) return 0;
    ma_uint64 length_frames = ma_atomic_uint64_get(&p->slot_length_frames[cur_slot]);
    if (length_frames == 0) {
        if (ma_sound_get_length_in_pcm_frames(&p->sounds[cur_slot], &length_frames) != MA_SUCCESS || length_frames == 0) {
            return 0;
        }
        ma_atomic_uint64_set(&p->slot_length_frames[cur_slot], length_frames);
    }
    return (ma_uint32)(length_frames * 1000ULL / p->sample_rate);
}

MA_API ma_bool32 rondo_audio_engine_is_playing(rondo_audio_engine_t* p) {
    if (!p) return MA_FALSE;
    ma_uint32 cur_slot = ma_atomic_uint32_get(&p->active_slot);
    if (cur_slot >= 2 || !ma_atomic_bool32_get(&p->sound_loaded[cur_slot])) return MA_FALSE;
    return ma_sound_is_playing(&p->sounds[cur_slot]);
}

MA_API ma_bool32 rondo_audio_engine_is_at_end(rondo_audio_engine_t* p) {
    if (!p) return MA_FALSE;
    ma_uint32 cur_slot = ma_atomic_uint32_get(&p->active_slot);
    if (cur_slot >= 2 || !ma_atomic_bool32_get(&p->sound_loaded[cur_slot])) return MA_FALSE;
    if (ma_atomic_bool32_get(&p->gapless_enabled) &&
        !ma_atomic_bool32_get(&p->ab_active_atomic) &&
        ma_atomic_uint32_get(&p->next_state) != RONDO_NEXT_EMPTY) {
        return MA_FALSE;
    }
    return ma_sound_at_end(&p->sounds[cur_slot]);
}

MA_API void rondo_audio_engine_set_volume(rondo_audio_engine_t* p, float volume) {
    if (!p) return;
    if (!isfinite(volume)) volume = 1.0f;
    if (volume < 0.0f) volume = 0.0f;
    if (volume > 1.0f) volume = 1.0f;
    p->user_volume = volume;
    /* 用户音量作用于节点图 endpoint（tap_node 之后），确保低音量播放时声谱正常显示 */
    ma_engine_set_volume(&p->engine, p->user_volume);
}

MA_API float rondo_audio_engine_get_volume(rondo_audio_engine_t* p) {
    if (!p) return 1.0f;
    return p->user_volume;
}

/* 独立设置活动槽位或预加载槽位的 ReplayGain 线性倍率，避免切歌/预加载互相覆写。 */
MA_API void rondo_audio_engine_set_slot_replay_gain_linear(rondo_audio_engine_t* p, ma_bool32 for_next, float linear) {
    if (!p) return;
    float clean = rondo_sanitize_replay_gain_linear(linear);
    if (!rondo_ctrl_acquire_sound_access(p)) return;
    ma_uint32 cur_slot = ma_atomic_uint32_get(&p->active_slot);
    if (cur_slot >= 2) cur_slot = 0;
    ma_uint32 target_slot = for_next ? (1u - cur_slot) : cur_slot;
    p->slot_replay_gain_linear[target_slot] = clean;
    if (ma_atomic_bool32_get(&p->sound_loaded[target_slot])) {
        ma_sound_set_volume(&p->sounds[target_slot], clean);
    }
    rondo_ctrl_release_sound_access(p);
}

MA_API void rondo_audio_engine_set_eq_band(rondo_audio_engine_t* p, ma_uint32 band_idx, float gain_db) {
    if (!p || band_idx >= RONDO_EQ_BAND_COUNT) return;
    float clean = rondo_sanitize_eq_gain_db(gain_db);
    p->eq_gains_db[band_idx] = clean;
    ma_atomic_float_set(&p->eq_target_gains_db[band_idx], clean);
    ma_atomic_uint32_fetch_or(&p->eq_dirty_mask, (1u << band_idx));
}

MA_API void rondo_audio_engine_set_eq_enabled(rondo_audio_engine_t* p, ma_bool32 enabled) {
    if (!p) return;
    ma_bool32 norm = enabled ? MA_TRUE : MA_FALSE;
    p->eq_enabled = norm;
    ma_atomic_bool32_set(&p->eq_enabled_atomic, norm);
    ma_atomic_uint32_fetch_or(&p->eq_dirty_mask, (1u << RONDO_EQ_BAND_COUNT) - 1u);
}

MA_API void rondo_audio_engine_set_eq_preamp_enabled(rondo_audio_engine_t* p, ma_bool32 enabled) {
    if (!p) return;
    ma_bool32 norm = enabled ? MA_TRUE : MA_FALSE;
    p->eq_preamp_enabled = norm;
    ma_atomic_bool32_set(&p->eq_preamp_enabled_atomic, norm);
    /* 使用第 RONDO_EQ_BAND_COUNT 位仅触发预衰减重算，避免重置 biquad 滤波器状态 */
    ma_atomic_uint32_fetch_or(&p->eq_dirty_mask, (1u << RONDO_EQ_BAND_COUNT));
}

MA_API void rondo_audio_engine_set_ab_repeat(rondo_audio_engine_t* p, ma_bool32 active, ma_uint32 a_ms, ma_uint32 b_ms) {
    if (!p) return;
    ma_uint64 a_frame = (ma_uint64)a_ms * (ma_uint64)p->sample_rate / 1000ULL;
    ma_uint64 b_frame = (ma_uint64)b_ms * (ma_uint64)p->sample_rate / 1000ULL;
    ma_bool32 effective = (active && b_frame > a_frame) ? MA_TRUE : MA_FALSE;
    p->ab_active = effective;
    ma_atomic_uint64_set(&p->ab_point_a_frame, a_frame);
    ma_atomic_uint64_set(&p->ab_point_b_frame, b_frame);
    ma_atomic_bool32_set(&p->ab_active_atomic, effective);
}

MA_API ma_uint32 rondo_audio_engine_get_sample_rate(rondo_audio_engine_t* p) {
    if (!p || p->sample_rate == 0) return 48000u;
    return p->sample_rate;
}

/* 从环形缓冲区复制最近 count 个单声道采样点至 pOut（原子快照读取，count 最大不超过 RONDO_RING_BUFFER_SIZE） */
MA_API void rondo_audio_engine_get_fft_samples(rondo_audio_engine_t* p, float* pOut, ma_uint32 count) {
    if (!p || !pOut || count == 0) return;
    ma_uint32 n = count > RONDO_RING_BUFFER_SIZE ? RONDO_RING_BUFFER_SIZE : count;
    ma_uint32 w = ma_atomic_uint32_get(&p->spectrum_ring.write_idx);
    for (ma_uint32 i = 0; i < n; ++i) {
        ma_uint32 read_idx = (w - n + i) & RONDO_RING_BUFFER_MASK;
        pOut[i] = p->spectrum_ring.buffer[read_idx];
    }
    for (ma_uint32 i = n; i < count; ++i) {
        pOut[i] = 0.0f;
    }
}

static void rondo_normalize_waveform_bins(float* out_bins, ma_uint32 num_bins, float max_val) {
    if (max_val > 1e-6f) {
        for (ma_uint32 i = 0; i < num_bins; ++i) {
            float norm = out_bins[i] / max_val;
            if (norm < 0.0f) norm = 0.0f;
            if (norm > 1.0f) norm = 1.0f;
            out_bins[i] = powf(norm, 0.75f);
        }
    } else {
        for (ma_uint32 i = 0; i < num_bins; ++i) {
            out_bins[i] = 0.25f;
        }
    }
}

/* 离线以原生采样率单声道解码音频文件 [start_ms, end_ms] 区间，提取 num_bins 段归一化波形包络至 out_bins（值域 [0.0, 1.0]）。
 * 长音频采用每段 3 窗 × 512 帧单调前向 Seek 稀疏采样；不支持精确长度/Seek 或短音频自动回退自适应块长线性扫描。 */
MA_API ma_result rondo_extract_waveform_peaks(
    const char* pFilePath,
    ma_uint32 start_ms,
    ma_uint32 end_ms,
    ma_uint32 num_bins,
    float* out_bins
) {
    if (!pFilePath || num_bins == 0 || !out_bins) return MA_INVALID_ARGS;

    /* sampleRate = 0 保持解码器原生采样率，避免触发 96k/48k -> 8k 高开销重采样 */
    ma_decoder_config cfg = ma_decoder_config_init(ma_format_f32, 1, 0);
    ma_decoder decoder;
    ma_result res = rondo_decoder_init_utf8_file(pFilePath, &cfg, &decoder);
    if (res != MA_SUCCESS) {
        return res;
    }

    ma_uint32 native_sr = 0;
    if (ma_decoder_get_data_format(&decoder, NULL, NULL, &native_sr, NULL, 0) != MA_SUCCESS || native_sr == 0) {
        native_sr = 48000;
    }

    ma_uint64 total_frames = 0;
    if (ma_decoder_get_length_in_pcm_frames(&decoder, &total_frames) != MA_SUCCESS) {
        total_frames = 0;
    }

    ma_uint64 range_start = (start_ms > 0)
        ? ((ma_uint64)start_ms * (ma_uint64)native_sr / 1000ULL)
        : 0ULL;
    ma_uint64 range_end = 0ULL;
    if (end_ms > start_ms) {
        range_end = (ma_uint64)end_ms * (ma_uint64)native_sr / 1000ULL;
        if (total_frames > 0 && range_end > total_frames) {
            range_end = total_frames;
        }
    } else {
        range_end = total_frames;
    }

    /* 长音频快路径：稀疏跳跃采样（每段 3 窗 × 512 帧，严格单调前向 Seek） */
    if (range_end > range_start && (range_end - range_start) >= (ma_uint64)num_bins * 4096ULL) {
        const ma_uint64 span = range_end - range_start;
        const ma_uint32 win_count = 3;
        const ma_uint64 win_frames = 512;
        float win_buf[512];
        ma_bool32 fast_ok = MA_TRUE;
        float max_val = 0.0f;

        for (ma_uint32 i = 0; i < num_bins; ++i) {
            ma_uint64 bin_start = range_start + (ma_uint64)((double)i * (double)span / (double)num_bins);
            ma_uint64 bin_end = range_start + (ma_uint64)((double)(i + 1) * (double)span / (double)num_bins);
            if (bin_end > range_end) bin_end = range_end;
            ma_uint64 bin_len = (bin_end > bin_start) ? (bin_end - bin_start) : 1ULL;

            double rms_sum = 0.0;
            float peak = 0.0f;
            ma_uint32 valid_wins = 0;

            for (ma_uint32 w = 0; w < win_count; ++w) {
                ma_uint64 pos = bin_start + (bin_len * (ma_uint64)(2u * w + 1u)) / (ma_uint64)(2u * win_count);
                if (bin_len > win_frames) {
                    ma_uint64 max_pos = bin_end - win_frames;
                    if (pos > max_pos) pos = max_pos;
                }
                ma_uint64 to_read = (pos < bin_end) ? (bin_end - pos) : 0ULL;
                if (to_read > win_frames) to_read = win_frames;
                if (to_read == 0) continue;

                if (ma_decoder_seek_to_pcm_frame(&decoder, pos) != MA_SUCCESS) {
                    if (i == 0 && w == 0) {
                        fast_ok = MA_FALSE;
                        break;
                    }
                    continue;
                }

                ma_uint64 frames_read = 0;
                ma_decoder_read_pcm_frames(&decoder, win_buf, to_read, &frames_read);
                if (frames_read == 0) {
                    if (i == 0 && w == 0) {
                        fast_ok = MA_FALSE;
                        break;
                    }
                    continue;
                }

                double sum_sq = 0.0;
                for (ma_uint64 k = 0; k < frames_read; ++k) {
                    double s = (double)win_buf[k];
                    sum_sq += s * s;
                }
                float rms = (float)sqrt(sum_sq / (double)frames_read);
                rms_sum += (double)rms;
                if (rms > peak) peak = rms;
                valid_wins++;
            }

            if (!fast_ok) {
                break;
            }

            if (valid_wins > 0) {
                float avg = (float)(rms_sum / (double)valid_wins);
                float blended = avg * 0.7f + peak * 0.3f;
                out_bins[i] = blended;
                if (blended > max_val) max_val = blended;
            } else {
                out_bins[i] = 0.0f;
            }
        }

        if (fast_ok) {
            ma_decoder_uninit(&decoder);
            rondo_normalize_waveform_bins(out_bins, num_bins, max_val);
            return MA_SUCCESS;
        }
    }

    /* 兜底线性扫描路径（短音频、总帧数未知的 OGG 流或 Seek 失败） */
    if (range_start > 0) {
        if (ma_decoder_seek_to_pcm_frame(&decoder, range_start) != MA_SUCCESS) {
            ma_decoder_uninit(&decoder);
            for (ma_uint32 i = 0; i < num_bins; ++i) {
                out_bins[i] = 0.35f;
            }
            return MA_SUCCESS;
        }
    }

    ma_bool32 has_end = (end_ms > start_ms);
    ma_uint64 max_frames = has_end
        ? ((ma_uint64)(end_ms - start_ms) * (ma_uint64)native_sr / 1000ULL)
        : 0ULL;

    size_t capacity = 4096;
    size_t block_count = 0;
    float* blocks = (float*)malloc(capacity * sizeof(float));
    if (!blocks) {
        ma_decoder_uninit(&decoder);
        return MA_OUT_OF_MEMORY;
    }

    ma_uint64 block_frames = (ma_uint64)(native_sr / 16u);
    if (block_frames < 512ULL) block_frames = 512ULL;
    if (block_frames > 4096ULL) block_frames = 4096ULL;

    float chunk[4096];
    ma_uint64 total_read = 0;

    for (;;) {
        if (block_count >= RONDO_MAX_WAVEFORM_BLOCKS) {
            break;
        }
        ma_uint64 to_read = block_frames;
        if (has_end) {
            if (total_read >= max_frames) break;
            if (max_frames - total_read < to_read) {
                to_read = max_frames - total_read;
            }
        }

        ma_uint64 frames_read = 0;
        ma_result read_res = ma_decoder_read_pcm_frames(&decoder, chunk, to_read, &frames_read);
        if (frames_read == 0) break;

        double sum_sq = 0.0;
        for (ma_uint64 i = 0; i < frames_read; ++i) {
            double s = (double)chunk[i];
            sum_sq += s * s;
        }
        float rms = (float)sqrt(sum_sq / (double)frames_read);

        if (block_count >= capacity) {
            if (capacity > (SIZE_MAX / 2 / sizeof(float))) {
                break;
            }
            size_t new_cap = capacity * 2;
            if (new_cap > RONDO_MAX_WAVEFORM_BLOCKS) {
                new_cap = RONDO_MAX_WAVEFORM_BLOCKS;
            }
            if (new_cap <= capacity) {
                break;
            }
            float* new_blocks = (float*)realloc(blocks, new_cap * sizeof(float));
            if (!new_blocks) {
                free(blocks);
                ma_decoder_uninit(&decoder);
                return MA_OUT_OF_MEMORY;
            }
            blocks = new_blocks;
            capacity = new_cap;
        }
        blocks[block_count++] = rms;
        total_read += frames_read;

        if (read_res != MA_SUCCESS) break;
    }

    ma_decoder_uninit(&decoder);

    if (block_count == 0) {
        free(blocks);
        for (ma_uint32 i = 0; i < num_bins; ++i) {
            out_bins[i] = 0.35f;
        }
        return MA_SUCCESS;
    }

    float max_val = 0.0f;
    for (ma_uint32 i = 0; i < num_bins; ++i) {
        size_t s_idx = (size_t)((double)i * (double)block_count / (double)num_bins);
        size_t e_idx = (size_t)((double)(i + 1) * (double)block_count / (double)num_bins);
        if (s_idx >= block_count) s_idx = block_count - 1;
        if (e_idx <= s_idx) e_idx = s_idx + 1;
        if (e_idx > block_count) e_idx = block_count;

        double sum = 0.0;
        float peak = 0.0f;
        for (size_t j = s_idx; j < e_idx; ++j) {
            float v = blocks[j];
            sum += (double)v;
            if (v > peak) peak = v;
        }
        float avg = (float)(sum / (double)(e_idx - s_idx));
        float blended = avg * 0.7f + peak * 0.3f;
        out_bins[i] = blended;
        if (blended > max_val) max_val = blended;
    }

    free(blocks);
    rondo_normalize_waveform_bins(out_bins, num_bins, max_val);

    return MA_SUCCESS;
}

#ifdef __cplusplus
}
#endif
