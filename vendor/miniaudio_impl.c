#if defined(_MSC_VER)
#pragma warning(push, 0)
#endif
#define STB_VORBIS_HEADER_ONLY
#include "stb_vorbis.c"

#define MA_COINIT_VALUE 2 /* COINIT_APARTMENTTHREADED，兼容 Windows GUI 与 WebView2 */
#define MA_WASAPI_WAIT_TIMEOUT_MILLISECONDS 1500
#define MA_RESOURCE_MANAGER_PAGE_SIZE_IN_MILLISECONDS 250
#define MINIAUDIO_IMPLEMENTATION
#include "miniaudio.h"

#undef STB_VORBIS_HEADER_ONLY
#include "stb_vorbis.c"
#if defined(_MSC_VER)
#pragma warning(pop)
#endif

#include "rondo_audio_internal.h"

/* 供其他 C 编译单元安全复用 miniaudio 内部原子与 COM 适配原语 */
ma_uint32 rondo_atomic_u32_load(ma_atomic_uint32* x) {
    return ma_atomic_uint32_get(x);
}

void rondo_atomic_u32_store(ma_atomic_uint32* x, ma_uint32 value) {
    ma_atomic_uint32_set(x, value);
}

ma_uint32 rondo_atomic_u32_exchange(ma_atomic_uint32* x, ma_uint32 value) {
    return ma_atomic_uint32_exchange(x, value);
}

ma_uint32 rondo_atomic_u32_fetch_or(ma_atomic_uint32* x, ma_uint32 value) {
    return ma_atomic_uint32_fetch_or(x, value);
}

ma_bool32 rondo_atomic_b32_load(ma_atomic_bool32* x) {
    return ma_atomic_bool32_get(x);
}

void rondo_atomic_b32_store(ma_atomic_bool32* x, ma_bool32 value) {
    ma_atomic_bool32_set(x, value);
}

float rondo_atomic_f32_load(ma_atomic_float* x) {
    return ma_atomic_float_get(x);
}

void rondo_atomic_f32_store(ma_atomic_float* x, float value) {
    ma_atomic_float_set(x, value);
}

ma_bool32 rondo_co_init_context(ma_context* pCtx) {
#if defined(MA_WIN32) && !defined(MA_XBOX)
    if (!pCtx) return MA_FALSE;
    HRESULT co_hr = ma_CoInitializeEx(pCtx, NULL, MA_COINIT_VALUE);
    return (co_hr == S_OK || co_hr == S_FALSE) ? MA_TRUE : MA_FALSE;
#else
    (void)pCtx;
    return MA_FALSE;
#endif
}

void rondo_co_uninit_context(ma_context* pCtx) {
#if defined(MA_WIN32) && !defined(MA_XBOX)
    if (pCtx) {
        ma_CoUninitialize(pCtx);
    }
#else
    (void)pCtx;
#endif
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

static void rondo_promote_next_slot_in_audio_thread(rondo_audio_engine_t* p, ma_uint32 cur_slot) {
    ma_uint32 expected = RONDO_NEXT_READY;
    if (!ma_atomic_uint32_compare_exchange(&p->next_state, &expected, RONDO_NEXT_PROMOTING)) {
        return;
    }

    ma_uint32 next_slot = 1u - cur_slot;
    ma_sound_stop(&p->sounds[cur_slot]);
    ma_sound_start(&p->sounds[next_slot]);
    ma_atomic_bool32_set(&p->active_reached_end, MA_FALSE);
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
    ma_bool32 ab_active = ma_atomic_bool32_get(&p->ab_active_atomic);
    ma_bool32 cur_playing = cur_loaded && ma_sound_is_playing(&p->sounds[cur_slot]);

    /* 区间循环：在音频线程按精确帧边界切分并触发 seekTarget 回跳 */
    if (ab_active && cur_playing) {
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

    ma_bool32 gapless_ready = (
        ma_atomic_bool32_get(&p->gapless_enabled) &&
        !ab_active &&
        ma_atomic_uint32_get(&p->next_state) == RONDO_NEXT_READY
    );

    /* 无缝切换主路径：按 CUE 终点或音频文件总长在精确帧边界晋升下一曲 */
    if (gapless_ready && cur_playing) {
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

    /* 非无缝晋升态下的 CUE 分轨精确帧截止：防止越界泄露下一轨开头 */
    if (!gapless_ready && !ab_active && cur_playing) {
        ma_uint64 end_frame = ma_atomic_uint64_get(&p->active_end_frame);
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
                ma_sound_stop(&p->sounds[cur_slot]);
                ma_atomic_bool32_set(&p->active_reached_end, MA_TRUE);
                if (frameCount > remain) {
                    float* pTail = ((float*)pFramesOut) + ((size_t)remain * p->channels);
                    memset(pTail, 0, (size_t)(frameCount - remain) * p->channels * sizeof(float));
                }
                rondo_audio_leave_sound_access(p);
                return;
            }
        }
    }

    ma_bool32 check_vbr_eof = (gapless_ready && cur_playing);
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

    ma_bool32 co_ok = rondo_co_init_context(&p->context);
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
    if (co_ok) {
        rondo_co_uninit_context(&p->context);
    }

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

    ma_bool32 co_ok = rondo_co_init_context(&p->context);
    ma_device_uninit(&p->device);
    if (co_ok) {
        rondo_co_uninit_context(&p->context);
    }

    /* 须在 ma_device_uninit 完全终止音频回调线程后再解绑 pDevice，避免并发访问 */
    if (p->engine_initialized) {
        p->engine.pDevice = NULL;
    }

    p->device_initialized = MA_FALSE;
    ma_atomic_bool32_set(&p->device_stop_notified, MA_FALSE);
    ma_atomic_bool32_set(&p->suppress_stop_notification, MA_FALSE);
}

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
    ma_atomic_bool32_set(&p->active_reached_end, MA_FALSE);
    ma_atomic_float_set(&p->slot_replay_gain_linear[0], 1.0f);
    ma_atomic_float_set(&p->slot_replay_gain_linear[1], 1.0f);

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
    p->eq_preamp_enabled = MA_TRUE;
    ma_atomic_bool32_set(&p->eq_preamp_enabled_atomic, MA_TRUE);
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
    dsp_cfg.vtable = rondo_get_dsp_node_vtable();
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

MA_API void rondo_audio_engine_set_gapless_enabled(rondo_audio_engine_t* p, ma_bool32 enabled) {
    if (!p) return;
    ma_atomic_bool32_set(&p->gapless_enabled, enabled ? MA_TRUE : MA_FALSE);
    if (!enabled) {
        rondo_audio_engine_clear_next(p);
    }
}

MA_API void rondo_audio_engine_set_active_end_ms(rondo_audio_engine_t* p, ma_uint32 end_ms) {
    if (!p) return;
    ma_atomic_bool32_set(&p->active_reached_end, MA_FALSE);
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
    ma_atomic_bool32_set(&p->active_reached_end, MA_FALSE);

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
    ma_atomic_float_set(&p->slot_replay_gain_linear[cur_slot], 1.0f);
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
    ma_atomic_float_set(&p->slot_replay_gain_linear[next_slot], clean_rg);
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

    for (ma_uint32 spin = 0; spin < 20000 && ma_atomic_uint32_get(&p->next_state) == RONDO_NEXT_PROMOTING; ++spin) {
#if defined(MA_WIN32)
        Sleep(spin < 200 ? 0 : 1);
#endif
    }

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
    ma_atomic_bool32_set(&p->active_reached_end, MA_FALSE);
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
    ma_atomic_bool32_set(&p->active_reached_end, MA_FALSE);
    p->is_paused = MA_TRUE;
    return MA_SUCCESS;
}

MA_API ma_result rondo_audio_engine_seek(rondo_audio_engine_t* p, ma_uint32 position_ms) {
    if (!p) return MA_INVALID_OPERATION;
    ma_uint32 cur_slot = ma_atomic_uint32_get(&p->active_slot);
    if (cur_slot >= 2 || !ma_atomic_bool32_get(&p->sound_loaded[cur_slot])) return MA_INVALID_OPERATION;
    ma_uint64 target_frame = (ma_uint64)position_ms * (ma_uint64)p->sample_rate / 1000ULL;
    ma_atomic_bool32_set(&p->active_reached_end, MA_FALSE);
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
    if (ma_atomic_bool32_get(&p->active_reached_end)) {
        return MA_TRUE;
    }
    return ma_sound_at_end(&p->sounds[cur_slot]);
}

MA_API void rondo_audio_engine_set_volume(rondo_audio_engine_t* p, float volume) {
    if (!p) return;
    if (!isfinite(volume)) volume = 1.0f;
    if (volume < 0.0f) volume = 0.0f;
    if (volume > 1.0f) volume = 1.0f;
    p->user_volume = volume;
    /* 用户音量作用于节点图 endpoint（dsp_node 之后），确保低音量播放时声谱正常显示 */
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
    ma_atomic_float_set(&p->slot_replay_gain_linear[target_slot], clean);
    if (ma_atomic_bool32_get(&p->sound_loaded[target_slot])) {
        ma_sound_set_volume(&p->sounds[target_slot], clean);
    }
    rondo_ctrl_release_sound_access(p);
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

MA_API ma_uint32 rondo_audio_engine_get_device_internal_sample_rate(rondo_audio_engine_t* p) {
    if (!p || !p->device_initialized) return 0u;
    if (p->device.playback.internalSampleRate > 0) {
        return p->device.playback.internalSampleRate;
    }
    return p->device.sampleRate;
}

#ifdef __cplusplus
}
#endif
