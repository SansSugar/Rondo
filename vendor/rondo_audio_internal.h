#ifndef RONDO_AUDIO_INTERNAL_H
#define RONDO_AUDIO_INTERNAL_H

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <float.h>

#ifndef MA_COINIT_VALUE
#define MA_COINIT_VALUE 2 /* COINIT_APARTMENTTHREADED，兼容 Windows GUI 与 WebView2 */
#endif
/* 限制 WASAPI 事件等待超时，避免系统切换空间音效或音频服务重启时工作线程长时间阻塞 */
#ifndef MA_WASAPI_WAIT_TIMEOUT_MILLISECONDS
#define MA_WASAPI_WAIT_TIMEOUT_MILLISECONDS 1500
#endif
/* 缩短流式解码单页时长，避免 seek 后异步重载双页（默认 2×1000ms）造成额外静音等待 */
#ifndef MA_RESOURCE_MANAGER_PAGE_SIZE_IN_MILLISECONDS
#define MA_RESOURCE_MANAGER_PAGE_SIZE_IN_MILLISECONDS 250
#endif

#if defined(_MSC_VER)
#pragma warning(push, 0)
#endif
#include "miniaudio.h"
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
    ma_atomic_bool32 active_reached_end;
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

    ma_atomic_float slot_replay_gain_linear[2];
    float user_volume;

    ma_uint32 sample_rate;
    ma_uint32 channels;
} rondo_audio_engine_t;

static inline float rondo_sanitize_eq_gain_db(float gain_db) {
    if (!isfinite(gain_db)) return 0.0f;
    if (gain_db < -12.0f) return -12.0f;
    if (gain_db > 12.0f) return 12.0f;
    return gain_db;
}

static inline float rondo_sanitize_replay_gain_linear(float linear) {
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

/* 供非 MINIAUDIO_IMPLEMENTATION 编译单元复用 miniaudio 内部原子与 COM 适配原语 */
ma_uint32 rondo_atomic_u32_load(ma_atomic_uint32* x);
void rondo_atomic_u32_store(ma_atomic_uint32* x, ma_uint32 value);
ma_uint32 rondo_atomic_u32_exchange(ma_atomic_uint32* x, ma_uint32 value);
ma_uint32 rondo_atomic_u32_fetch_or(ma_atomic_uint32* x, ma_uint32 value);
ma_bool32 rondo_atomic_b32_load(ma_atomic_bool32* x);
void rondo_atomic_b32_store(ma_atomic_bool32* x, ma_bool32 value);
float rondo_atomic_f32_load(ma_atomic_float* x);
void rondo_atomic_f32_store(ma_atomic_float* x, float value);
ma_bool32 rondo_co_init_context(ma_context* pCtx);
void rondo_co_uninit_context(ma_context* pCtx);

/* rondo_dsp_node.c 内部桥接接口 */
void rondo_apply_pending_eq_in_audio_thread(rondo_audio_engine_t* pEngine);
ma_node_vtable* rondo_get_dsp_node_vtable(void);

/* rondo_device_enum.c 内部桥接接口 */
void rondo_safe_copy_str(char* dst, size_t dst_cap, const char* src);
ma_backend rondo_backend_code_to_ma(ma_uint32 backend_type);
ma_bool32 rondo_is_dsound_null_guid(const ma_device_id* pId);
void rondo_encode_device_id(ma_backend backend, const ma_device_id* pId, char* out, size_t out_cap);
void rondo_copy_device_name_utf8(ma_backend backend, const char* raw_name, char* out, size_t out_cap);
ma_result rondo_sound_init_from_utf8_file(
    ma_engine* pEngine,
    const char* pFilePath,
    ma_uint32 flags,
    ma_sound_group* pGroup,
    ma_fence* pDoneFence,
    ma_sound* pSound
);
ma_result rondo_decoder_init_utf8_file(
    const char* pFilePath,
    const ma_decoder_config* pConfig,
    ma_decoder* pDecoder
);
ma_bool32 rondo_find_playback_device_in_context(
    ma_context* pCtx,
    const char* requested_id,
    ma_device_id* pOutId,
    char* out_id_str,
    size_t id_cap,
    char* out_name,
    size_t name_cap
);

#endif /* RONDO_AUDIO_INTERNAL_H */
