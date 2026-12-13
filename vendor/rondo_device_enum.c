#include "rondo_audio_internal.h"

#if defined(MA_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#endif

void rondo_safe_copy_str(char* dst, size_t dst_cap, const char* src) {
    if (!dst || dst_cap == 0) return;
    if (!src) {
        dst[0] = '\0';
        return;
    }
    snprintf(dst, dst_cap, "%s", src);
    dst[dst_cap - 1] = '\0';
}

ma_backend rondo_backend_code_to_ma(ma_uint32 backend_type) {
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

ma_bool32 rondo_is_dsound_null_guid(const ma_device_id* pId) {
    if (!pId) return MA_TRUE;
    for (size_t i = 0; i < sizeof(pId->dsound); ++i) {
        if (pId->dsound[i] != 0) {
            return MA_FALSE;
        }
    }
    return MA_TRUE;
}

void rondo_encode_device_id(ma_backend backend, const ma_device_id* pId, char* out, size_t out_cap) {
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
void rondo_copy_device_name_utf8(ma_backend backend, const char* raw_name, char* out, size_t out_cap) {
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

ma_result rondo_sound_init_from_utf8_file(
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

ma_result rondo_decoder_init_utf8_file(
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

ma_bool32 rondo_find_playback_device_in_context(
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

    ma_bool32 co_ok = rondo_co_init_context(pCtx);
    ma_result res = ma_context_get_devices(pCtx, &pPlaybackInfos, &playbackCount, NULL, NULL);
    if (co_ok) {
        rondo_co_uninit_context(pCtx);
    }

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

#ifdef __cplusplus
extern "C" {
#endif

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
    ma_bool32 co_ok = rondo_co_init_context(pCtx);
    res = ma_context_get_devices(pCtx, &pPlaybackInfos, &playbackCount, NULL, NULL);
    if (co_ok) {
        rondo_co_uninit_context(pCtx);
    }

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

#ifdef __cplusplus
}
#endif
