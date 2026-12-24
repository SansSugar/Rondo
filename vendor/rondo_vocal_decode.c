#include "rondo_audio_internal.h"

/* 单曲连续解码上限：20 分钟 @ 16kHz 立体声 f32（约 153 MB 峰值），防止畸形超长文件耗尽内存 */
#define RONDO_VOCAL_MAX_FRAMES (16000ULL * 1200ULL)
#define RONDO_VOCAL_SAMPLE_RATE 16000u

#ifdef __cplusplus
extern "C" {
#endif

/* 连续解码音频文件 [start_ms, end_ms] 区间为 16kHz 双声道交错 f32 PCM（end_ms <= start_ms 时解码至文件尾）。
 * 调用方使用完毕后必须通过 rondo_free_pcm_buffer 释放 *out_interleaved，避免跨 CRT 释放。 */
MA_API ma_result rondo_decode_stereo_16k(
    const char* pFilePath,
    ma_uint32 start_ms,
    ma_uint32 end_ms,
    float** out_interleaved,
    ma_uint64* out_frames
) {
    if (!pFilePath || !out_interleaved || !out_frames) return MA_INVALID_ARGS;
    *out_interleaved = NULL;
    *out_frames = 0;

    ma_decoder_config cfg = ma_decoder_config_init(ma_format_f32, 2, RONDO_VOCAL_SAMPLE_RATE);
    ma_decoder decoder;
    ma_result res = rondo_decoder_init_utf8_file(pFilePath, &cfg, &decoder);
    if (res != MA_SUCCESS) {
        return res;
    }

    if (start_ms > 0) {
        ma_uint64 seek_frame = (ma_uint64)start_ms * (ma_uint64)RONDO_VOCAL_SAMPLE_RATE / 1000ULL;
        if (ma_decoder_seek_to_pcm_frame(&decoder, seek_frame) != MA_SUCCESS) {
            ma_decoder_uninit(&decoder);
            return MA_ERROR;
        }
    }

    ma_bool32 has_end = (end_ms > start_ms);
    ma_uint64 max_frames = has_end
        ? ((ma_uint64)(end_ms - start_ms) * (ma_uint64)RONDO_VOCAL_SAMPLE_RATE / 1000ULL)
        : RONDO_VOCAL_MAX_FRAMES;
    if (max_frames > RONDO_VOCAL_MAX_FRAMES) {
        max_frames = RONDO_VOCAL_MAX_FRAMES;
    }

    size_t capacity = 16000u * 30u;
    if (has_end && max_frames > 0 && max_frames < (ma_uint64)capacity) {
        capacity = (size_t)max_frames;
    }
    if (capacity == 0) {
        capacity = 4096u;
    }

    float* buf = (float*)malloc(capacity * 2u * sizeof(float));
    if (!buf) {
        ma_decoder_uninit(&decoder);
        return MA_OUT_OF_MEMORY;
    }

    ma_uint64 total_frames = 0;
    const ma_uint64 chunk_cap = 4096ULL;

    for (;;) {
        if (total_frames >= max_frames) {
            break;
        }
        ma_uint64 to_read = chunk_cap;
        if (max_frames - total_frames < to_read) {
            to_read = max_frames - total_frames;
        }

        if (total_frames + to_read > (ma_uint64)capacity) {
            size_t new_cap = capacity * 2u;
            if (new_cap < (size_t)(total_frames + to_read)) {
                new_cap = (size_t)(total_frames + to_read);
            }
            if ((ma_uint64)new_cap > max_frames) {
                new_cap = (size_t)max_frames;
            }
            float* new_buf = (float*)realloc(buf, new_cap * 2u * sizeof(float));
            if (!new_buf) {
                free(buf);
                ma_decoder_uninit(&decoder);
                return MA_OUT_OF_MEMORY;
            }
            buf = new_buf;
            capacity = new_cap;
        }

        ma_uint64 frames_read = 0;
        ma_result read_res = ma_decoder_read_pcm_frames(
            &decoder,
            buf + (size_t)total_frames * 2u,
            to_read,
            &frames_read
        );
        total_frames += frames_read;

        if (frames_read == 0 || read_res != MA_SUCCESS) {
            break;
        }
    }

    ma_decoder_uninit(&decoder);

    if (total_frames == 0) {
        free(buf);
        return MA_AT_END;
    }

    *out_interleaved = buf;
    *out_frames = total_frames;
    return MA_SUCCESS;
}

MA_API void rondo_free_pcm_buffer(float* ptr) {
    if (ptr) {
        free(ptr);
    }
}

#ifdef __cplusplus
}
#endif
