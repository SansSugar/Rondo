#include "rondo_audio_internal.h"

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

#ifdef __cplusplus
extern "C" {
#endif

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
