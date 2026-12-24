use std::collections::HashMap;
use serde::Deserialize;

#[derive(Deserialize)]
struct ModelArch {
    in_dim: usize,
    #[serde(default = "default_n_mels")]
    n_mels: usize,
    c2d_1: usize,
    c2d_2: usize,
    conv_ch: usize,
    gru_hidden: usize,
    gru_layers: usize,
    #[serde(default = "default_dw3_dilation")]
    dw3_dilation: usize,
    #[serde(default = "default_out_dim")]
    out_dim: usize,
}

fn default_n_mels() -> usize {
    40
}

fn default_dw3_dilation() -> usize {
    2
}

fn default_out_dim() -> usize {
    3
}

#[derive(Deserialize)]
struct TensorMeta {
    name: String,
    dtype: String,
    offset: usize,
    length: usize,
    scale: f32,
}

#[derive(Deserialize)]
struct ModelPackageMeta {
    arch: ModelArch,
    tensors: Vec<TensorMeta>,
}

struct GruLayerWeights {
    w_ih_fwd: Vec<f32>,
    w_hh_fwd: Vec<f32>,
    b_ih_fwd: Vec<f32>,
    b_hh_fwd: Vec<f32>,
    w_ih_rev: Vec<f32>,
    w_hh_rev: Vec<f32>,
    b_ih_rev: Vec<f32>,
    b_hh_rev: Vec<f32>,
}

/// 折叠 BatchNorm 后的纯 Rust `TinyVocalCRNN v3` 推理实例（40ms 帧率、3 层 2D 频-时卷积前端、3 输出头，零外部依赖）。
pub struct VocalCrnnModel {
    in_dim: usize,
    n_mels: usize,
    c2d_1: usize,
    c2d_2: usize,
    conv_ch: usize,
    gru_hidden: usize,
    dw3_dilation: usize,
    out_dim: usize,
    conv2d_1_w: Vec<f32>, // [c2d_1, 2, 3, 3]
    conv2d_1_b: Vec<f32>,
    conv2d_2_w: Vec<f32>, // [c2d_2, c2d_1, 3, 3]
    conv2d_2_b: Vec<f32>,
    conv2d_3_w: Vec<f32>, // [c2d_2, c2d_2, 3, 3]
    conv2d_3_b: Vec<f32>,
    proj_w: Vec<f32>,     // [conv_ch, c2d_2 * freq_after, 1]
    proj_b: Vec<f32>,
    dw3_w: Vec<f32>,      // [conv_ch, 1, 5] groups=conv_ch
    dw3_b: Vec<f32>,
    pw3_w: Vec<f32>,      // [conv_ch, conv_ch, 1]
    pw3_b: Vec<f32>,
    gru_layers: Vec<GruLayerWeights>,
    head_w: Vec<f32>,     // [out_dim, gru_hidden * 2]
    head_b: Vec<f32>,     // [out_dim]
}

#[inline]
fn sigmoid(x: f32) -> f32 {
    if x >= 0.0 {
        1.0 / (1.0 + (-x).exp())
    } else {
        let e = x.exp();
        e / (1.0 + e)
    }
}

#[inline]
fn silu(x: f32) -> f32 {
    x * sigmoid(x)
}

fn dequantize_tensor(blob: &[u8], meta: &TensorMeta) -> Result<Vec<f32>, String> {
    let end = meta
        .offset
        .checked_add(meta.length)
        .ok_or_else(|| format!("tensor {} offset overflow", meta.name))?;
    let slice = blob
        .get(meta.offset..end)
        .ok_or_else(|| format!("tensor {} out of bounds", meta.name))?;

    if meta.dtype == "f32" {
        if slice.len() % 4 != 0 {
            return Err(format!("tensor {} f32 length not aligned", meta.name));
        }
        let mut out = Vec::with_capacity(slice.len() / 4);
        for chunk in slice.chunks_exact(4) {
            out.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        Ok(out)
    } else if meta.dtype == "i8" {
        let scale = meta.scale;
        let mut out = Vec::with_capacity(slice.len());
        for &b in slice {
            out.push((b as i8) as f32 * scale);
        }
        Ok(out)
    } else {
        Err(format!("unsupported dtype {} for tensor {}", meta.dtype, meta.name))
    }
}

/// 2D 频-时卷积：`kernel=(3,3)`, `stride=(1,2)`, `padding=(1,1)`，输入布局 `(in_ch, t_len, f_in)`，输出 `(out_ch, t_len, f_out)` 并施加 SiLU。
#[allow(clippy::too_many_arguments)]
fn conv2d_k3_s12_p1_silu(
    input: &[f32],
    in_ch: usize,
    t_len: usize,
    f_in: usize,
    weight: &[f32],
    bias: &[f32],
    out_ch: usize,
) -> (usize, Vec<f32>) {
    let f_out = (f_in + 2 - 3) / 2 + 1;
    let in_plane = t_len * f_in;
    let out_plane = t_len * f_out;
    let mut out = vec![0.0f32; out_ch * out_plane];

    for oc in 0..out_ch {
        let b = bias[oc];
        let out_c = &mut out[oc * out_plane..(oc + 1) * out_plane];
        out_c.fill(b);

        for ic in 0..in_ch {
            let in_c = &input[ic * in_plane..(ic + 1) * in_plane];
            let w_base = (oc * in_ch + ic) * 9;
            let w = &weight[w_base..w_base + 9];

            for ot in 0..t_len {
                let dst_row = &mut out_c[ot * f_out..(ot + 1) * f_out];
                for kt in 0..3 {
                    let it_p = ot + kt;
                    if it_p == 0 || it_p > t_len {
                        continue;
                    }
                    let src_row = &in_c[(it_p - 1) * f_in..it_p * f_in];
                    let w0 = w[kt * 3];
                    let w1 = w[kt * 3 + 1];
                    let w2 = w[kt * 3 + 2];

                    // of = 0 处 kf = 0 越界，单独展开后中间段可免边界检查以利向量化
                    if f_out > 0 {
                        let mut acc = w1 * src_row[0];
                        if f_in > 1 {
                            acc += w2 * src_row[1];
                        }
                        dst_row[0] += acc;
                    }
                    for of in 1..f_out {
                        let f_center = of * 2;
                        let mut acc = w0 * src_row[f_center - 1] + w1 * src_row[f_center];
                        if f_center + 1 < f_in {
                            acc += w2 * src_row[f_center + 1];
                        }
                        dst_row[of] += acc;
                    }
                }
            }
        }

        for slot in out_c.iter_mut() {
            *slot = silu(*slot);
        }
    }

    (f_out, out)
}

/// 通道优先 `(in_ch, len)` 执行 `kernel = 1` 逐点卷积，输出 `(out_ch, len)` 并施加 SiLU。
fn conv1d_k1_silu(
    input: &[f32],
    in_ch: usize,
    len: usize,
    weight: &[f32],
    bias: &[f32],
    out_ch: usize,
) -> Vec<f32> {
    let mut out = vec![0.0f32; out_ch * len];
    for oc in 0..out_ch {
        let dst = &mut out[oc * len..(oc + 1) * len];
        dst.fill(bias[oc]);
        let w_row = &weight[oc * in_ch..(oc + 1) * in_ch];
        for ic in 0..in_ch {
            let w = w_row[ic];
            let src = &input[ic * len..(ic + 1) * len];
            for (d, &s) in dst.iter_mut().zip(src.iter()) {
                *d += w * s;
            }
        }
        for slot in dst.iter_mut() {
            *slot = silu(*slot);
        }
    }
    out
}

fn depthwise_conv1d_k5_dilated(
    input: &[f32],
    ch: usize,
    len: usize,
    weight: &[f32],
    bias: &[f32],
    dilation: usize,
) -> Vec<f32> {
    let pad = 2 * dilation;
    let mut out = vec![0.0f32; ch * len];
    for c in 0..ch {
        let b = bias[c];
        let w = &weight[c * 5..(c + 1) * 5];
        let x = &input[c * len..(c + 1) * len];
        let y = &mut out[c * len..(c + 1) * len];
        for t in 0..len {
            let mut acc = b;
            for k in 0..5 {
                let pos = t + k * dilation;
                if pos >= pad && pos - pad < len {
                    acc += w[k] * x[pos - pad];
                }
            }
            y[t] = acc;
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn run_gru_direction(
    input: &[f32], // [seq_len * in_dim]
    seq_len: usize,
    in_dim: usize,
    hidden: usize,
    w_ih: &[f32],
    w_hh: &[f32],
    b_ih: &[f32],
    b_hh: &[f32],
    reverse: bool,
    out: &mut [f32], // [seq_len * 2 * hidden]
    out_col_offset: usize,
) {
    let gate_dim = hidden * 3;
    let out_stride = hidden * 2;
    let mut h = vec![0.0f32; hidden];
    let mut h_next = vec![0.0f32; hidden];
    let mut x_gate = vec![0.0f32; gate_dim];
    let mut h_gate = vec![0.0f32; gate_dim];

    for step in 0..seq_len {
        let t = if reverse { seq_len - 1 - step } else { step };
        let x_slice = &input[t * in_dim..(t + 1) * in_dim];

        for g in 0..gate_dim {
            let w_row = &w_ih[g * in_dim..(g + 1) * in_dim];
            let mut sx = b_ih[g];
            for (&w, &x) in w_row.iter().zip(x_slice.iter()) {
                sx += w * x;
            }
            x_gate[g] = sx;

            let wh_row = &w_hh[g * hidden..(g + 1) * hidden];
            let mut sh = b_hh[g];
            for (&w, &hv) in wh_row.iter().zip(h.iter()) {
                sh += w * hv;
            }
            h_gate[g] = sh;
        }

        let o_base = t * out_stride + out_col_offset;
        for j in 0..hidden {
            let r = sigmoid(x_gate[j] + h_gate[j]);
            let z = sigmoid(x_gate[hidden + j] + h_gate[hidden + j]);
            let n = (x_gate[hidden * 2 + j] + r * h_gate[hidden * 2 + j]).tanh();
            let val = (1.0 - z) * n + z * h[j];
            h_next[j] = val;
            out[o_base + j] = val;
        }
        h.copy_from_slice(&h_next);
    }
}

impl VocalCrnnModel {
    pub fn from_bytes(meta_json: &[u8], bin_bytes: &[u8]) -> Result<Self, String> {
        let meta: ModelPackageMeta =
            serde_json::from_slice(meta_json).map_err(|e| format!("parse vocal model meta: {e}"))?;
        let mut map: HashMap<String, Vec<f32>> = HashMap::with_capacity(meta.tensors.len());
        for tm in &meta.tensors {
            map.insert(tm.name.clone(), dequantize_tensor(bin_bytes, tm)?);
        }
        let mut take = |name: &str| -> Result<Vec<f32>, String> {
            map.remove(name)
                .ok_or_else(|| format!("missing tensor in vocal model: {name}"))
        };

        let mut gru_layers = Vec::with_capacity(meta.arch.gru_layers);
        for l in 0..meta.arch.gru_layers {
            gru_layers.push(GruLayerWeights {
                w_ih_fwd: take(&format!("gru.weight_ih_l{l}"))?,
                w_hh_fwd: take(&format!("gru.weight_hh_l{l}"))?,
                b_ih_fwd: take(&format!("gru.bias_ih_l{l}"))?,
                b_hh_fwd: take(&format!("gru.bias_hh_l{l}"))?,
                w_ih_rev: take(&format!("gru.weight_ih_l{l}_reverse"))?,
                w_hh_rev: take(&format!("gru.weight_hh_l{l}_reverse"))?,
                b_ih_rev: take(&format!("gru.bias_ih_l{l}_reverse"))?,
                b_hh_rev: take(&format!("gru.bias_hh_l{l}_reverse"))?,
            });
        }

        Ok(Self {
            in_dim: meta.arch.in_dim,
            n_mels: meta.arch.n_mels.max(1),
            c2d_1: meta.arch.c2d_1,
            c2d_2: meta.arch.c2d_2,
            conv_ch: meta.arch.conv_ch,
            gru_hidden: meta.arch.gru_hidden,
            dw3_dilation: meta.arch.dw3_dilation.max(1),
            out_dim: meta.arch.out_dim.max(2),
            conv2d_1_w: take("conv2d_1.weight")?,
            conv2d_1_b: take("conv2d_1.bias")?,
            conv2d_2_w: take("conv2d_2.weight")?,
            conv2d_2_b: take("conv2d_2.bias")?,
            conv2d_3_w: take("conv2d_3.weight")?,
            conv2d_3_b: take("conv2d_3.bias")?,
            proj_w: take("proj.weight")?,
            proj_b: take("proj.bias")?,
            dw3_w: take("dw3.weight")?,
            dw3_b: take("dw3.bias")?,
            pw3_w: take("pw3.weight")?,
            pw3_b: take("pw3.bias")?,
            gru_layers,
            head_w: take("head.weight")?,
            head_b: take("head.bias")?,
        })
    }

    /// 输入 `(num_frames, flattened [T * 80])`，输出每 40ms 帧的 `out_dim` 维 logits（`[logit_active, logit_ratio, logit_flux]`）。
    pub fn forward_logits(&self, feat_t_by_c: &[f32], num_frames: usize) -> Vec<f32> {
        if num_frames == 0 {
            return Vec::new();
        }
        let f0 = self.n_mels;
        let plane = num_frames * f0;
        // 拆为 2 通道 2D 谱图 (2, T, n_mels)：ch0 = Mid Log-Mel, ch1 = M-S Diff
        let mut x2d = vec![0.0f32; 2 * plane];
        for t in 0..num_frames {
            let src = &feat_t_by_c[t * self.in_dim..(t + 1) * self.in_dim];
            x2d[t * f0..(t + 1) * f0].copy_from_slice(&src[..f0]);
            x2d[plane + t * f0..plane + (t + 1) * f0].copy_from_slice(&src[f0..f0 * 2]);
        }

        let (f1, h1) = conv2d_k3_s12_p1_silu(
            &x2d,
            2,
            num_frames,
            f0,
            &self.conv2d_1_w,
            &self.conv2d_1_b,
            self.c2d_1,
        );
        let (f2, h2) = conv2d_k3_s12_p1_silu(
            &h1,
            self.c2d_1,
            num_frames,
            f1,
            &self.conv2d_2_w,
            &self.conv2d_2_b,
            self.c2d_2,
        );
        let (f3, h3) = conv2d_k3_s12_p1_silu(
            &h2,
            self.c2d_2,
            num_frames,
            f2,
            &self.conv2d_3_w,
            &self.conv2d_3_b,
            self.c2d_2,
        );

        // 与 Python `h.permute(0, 1, 3, 2).view(B, C2 * f3, T)` 对齐：转为通道优先 (c2d_2 * f3, T)
        let flat_ch = self.c2d_2 * f3;
        let mut flat = vec![0.0f32; flat_ch * num_frames];
        for c in 0..self.c2d_2 {
            let c_in_base = c * num_frames * f3;
            for t in 0..num_frames {
                let t_in_base = c_in_base + t * f3;
                for f in 0..f3 {
                    let ch = c * f3 + f;
                    flat[ch * num_frames + t] = h3[t_in_base + f];
                }
            }
        }

        let h_proj = conv1d_k1_silu(
            &flat,
            flat_ch,
            num_frames,
            &self.proj_w,
            &self.proj_b,
            self.conv_ch,
        );
        let h_dw = depthwise_conv1d_k5_dilated(
            &h_proj,
            self.conv_ch,
            num_frames,
            &self.dw3_w,
            &self.dw3_b,
            self.dw3_dilation,
        );
        let h_pw = conv1d_k1_silu(
            &h_dw,
            self.conv_ch,
            num_frames,
            &self.pw3_w,
            &self.pw3_b,
            self.conv_ch,
        );

        // 转回时间优先 (T, conv_ch) 供 BiGRU 使用
        let seq_len = num_frames;
        let mut gru_in = vec![0.0f32; seq_len * self.conv_ch];
        for t in 0..seq_len {
            let dst_base = t * self.conv_ch;
            for c in 0..self.conv_ch {
                gru_in[dst_base + c] = h_pw[c * seq_len + t];
            }
        }

        let mut cur_dim = self.conv_ch;
        let gru_out_dim = self.gru_hidden * 2;
        for layer in &self.gru_layers {
            let mut next_buf = vec![0.0f32; seq_len * gru_out_dim];
            run_gru_direction(
                &gru_in,
                seq_len,
                cur_dim,
                self.gru_hidden,
                &layer.w_ih_fwd,
                &layer.w_hh_fwd,
                &layer.b_ih_fwd,
                &layer.b_hh_fwd,
                false,
                &mut next_buf,
                0,
            );
            run_gru_direction(
                &gru_in,
                seq_len,
                cur_dim,
                self.gru_hidden,
                &layer.w_ih_rev,
                &layer.w_hh_rev,
                &layer.b_ih_rev,
                &layer.b_hh_rev,
                true,
                &mut next_buf,
                self.gru_hidden,
            );
            gru_in = next_buf;
            cur_dim = gru_out_dim;
        }

        let od = self.out_dim;
        let mut logits = vec![0.0f32; seq_len * od];
        for t in 0..seq_len {
            let h_row = &gru_in[t * gru_out_dim..(t + 1) * gru_out_dim];
            for k in 0..od {
                let w_row = &self.head_w[k * gru_out_dim..(k + 1) * gru_out_dim];
                let mut acc = self.head_b[k];
                for (&w, &hv) in w_row.iter().zip(h_row.iter()) {
                    acc += w * hv;
                }
                logits[t * od + k] = acc;
            }
        }
        logits
    }

    /// 返回每 40ms 帧的 `(p_vocal, p_flux)`（范围 `[0.0, 1.0]`）。
    pub fn forward_active_and_flux(&self, feat_t_by_c: &[f32], num_frames: usize) -> (Vec<f32>, Vec<f32>) {
        let logits = self.forward_logits(feat_t_by_c, num_frames);
        let od = self.out_dim;
        let seq_len = logits.len() / od;
        let mut active = Vec::with_capacity(seq_len);
        let mut flux = Vec::with_capacity(seq_len);
        for t in 0..seq_len {
            active.push(sigmoid(logits[t * od]));
            flux.push(if od >= 3 { sigmoid(logits[t * od + 2]) } else { 0.0 });
        }
        (active, flux)
    }
}
