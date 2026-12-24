use std::collections::HashMap;
use serde::Deserialize;

#[derive(Deserialize)]
struct ModelArch {
    in_dim: usize,
    conv_ch: usize,
    gru_hidden: usize,
    gru_layers: usize,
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

/// 折叠 BatchNorm 后的纯 Rust `TinyVocalCRNN` 推理实例（零外部推理运行时依赖）。
pub struct VocalCrnnModel {
    in_dim: usize,
    conv_ch: usize,
    gru_hidden: usize,
    conv1_w: Vec<f32>, // [conv_ch, in_dim, 3]
    conv1_b: Vec<f32>,
    conv2_w: Vec<f32>, // [conv_ch, conv_ch, 3] stride=2
    conv2_b: Vec<f32>,
    dw3_w: Vec<f32>,   // [conv_ch, 1, 5] groups=conv_ch
    dw3_b: Vec<f32>,
    pw3_w: Vec<f32>,   // [conv_ch, conv_ch, 1]
    pw3_b: Vec<f32>,
    gru_layers: Vec<GruLayerWeights>,
    head_w: Vec<f32>,  // [2, gru_hidden * 2]
    head_b: Vec<f32>,  // [2]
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

/// 通道优先 `(in_ch, len)` 执行 1D 卷积，输出 `(out_ch, out_len)`，按需原地施加 SiLU。
fn conv1d_nct(
    input: &[f32],
    in_ch: usize,
    in_len: usize,
    weight: &[f32],
    bias: &[f32],
    out_ch: usize,
    kernel: usize,
    stride: usize,
    padding: usize,
    apply_silu: bool,
) -> (usize, Vec<f32>) {
    let out_len = (in_len + 2 * padding - kernel) / stride + 1;
    let mut out = vec![0.0f32; out_ch * out_len];

    for oc in 0..out_ch {
        let b = bias[oc];
        let w_oc_base = oc * in_ch * kernel;
        let out_row = &mut out[oc * out_len..(oc + 1) * out_len];
        for (ot, slot) in out_row.iter_mut().enumerate() {
            let mut acc = b;
            let in_origin = ot * stride;
            for ic in 0..in_ch {
                let x_row = &input[ic * in_len..(ic + 1) * in_len];
                let w_base = w_oc_base + ic * kernel;
                for k in 0..kernel {
                    let pos = in_origin + k;
                    if pos >= padding && pos - padding < in_len {
                        acc += weight[w_base + k] * x_row[pos - padding];
                    }
                }
            }
            *slot = if apply_silu { silu(acc) } else { acc };
        }
    }
    (out_len, out)
}

fn depthwise_conv1d_k5_p2(
    input: &[f32],
    ch: usize,
    len: usize,
    weight: &[f32],
    bias: &[f32],
) -> Vec<f32> {
    let mut out = vec![0.0f32; ch * len];
    for c in 0..ch {
        let b = bias[c];
        let w = &weight[c * 5..(c + 1) * 5];
        let x = &input[c * len..(c + 1) * len];
        let y = &mut out[c * len..(c + 1) * len];
        for t in 0..len {
            let mut acc = b;
            for k in 0..5 {
                let pos = t + k;
                if pos >= 2 && pos - 2 < len {
                    acc += w[k] * x[pos - 2];
                }
            }
            y[t] = acc;
        }
    }
    out
}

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
            conv_ch: meta.arch.conv_ch,
            gru_hidden: meta.arch.gru_hidden,
            conv1_w: take("conv1.weight")?,
            conv1_b: take("conv1.bias")?,
            conv2_w: take("conv2.weight")?,
            conv2_b: take("conv2.bias")?,
            dw3_w: take("dw3.weight")?,
            dw3_b: take("dw3.bias")?,
            pw3_w: take("pw3.weight")?,
            pw3_b: take("pw3.bias")?,
            gru_layers,
            head_w: take("head.weight")?,
            head_b: take("head.bias")?,
        })
    }

    /// 输入 `(num_frames, flattened [T * 80])`，输出每 80ms 帧的 `[logit_active, logit_ratio]`（长度 `out_frames * 2`）。
    pub fn forward_logits(&self, feat_t_by_c: &[f32], num_frames: usize) -> Vec<f32> {
        if num_frames == 0 {
            return Vec::new();
        }
        // 转置为通道优先 (in_dim, T)
        let mut x_nct = vec![0.0f32; self.in_dim * num_frames];
        for t in 0..num_frames {
            let src_base = t * self.in_dim;
            for c in 0..self.in_dim {
                x_nct[c * num_frames + t] = feat_t_by_c[src_base + c];
            }
        }

        let (l1, h1) = conv1d_nct(
            &x_nct,
            self.in_dim,
            num_frames,
            &self.conv1_w,
            &self.conv1_b,
            self.conv_ch,
            3,
            1,
            1,
            true,
        );
        let (l2, h2) = conv1d_nct(
            &h1,
            self.conv_ch,
            l1,
            &self.conv2_w,
            &self.conv2_b,
            self.conv_ch,
            3,
            2,
            1,
            true,
        );
        let h_dw = depthwise_conv1d_k5_p2(&h2, self.conv_ch, l2, &self.dw3_w, &self.dw3_b);
        let (seq_len, h3) = conv1d_nct(
            &h_dw,
            self.conv_ch,
            l2,
            &self.pw3_w,
            &self.pw3_b,
            self.conv_ch,
            1,
            1,
            0,
            true,
        );

        // 转回时间优先 (seq_len, conv_ch) 供 BiGRU 使用
        let mut gru_in = vec![0.0f32; seq_len * self.conv_ch];
        for t in 0..seq_len {
            let dst_base = t * self.conv_ch;
            for c in 0..self.conv_ch {
                gru_in[dst_base + c] = h3[c * seq_len + t];
            }
        }

        let mut cur_dim = self.conv_ch;
        let out_dim = self.gru_hidden * 2;
        for layer in &self.gru_layers {
            let mut next_buf = vec![0.0f32; seq_len * out_dim];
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
            cur_dim = out_dim;
        }

        let mut logits = vec![0.0f32; seq_len * 2];
        for t in 0..seq_len {
            let h_row = &gru_in[t * out_dim..(t + 1) * out_dim];
            for k in 0..2 {
                let w_row = &self.head_w[k * out_dim..(k + 1) * out_dim];
                let mut acc = self.head_b[k];
                for (&w, &hv) in w_row.iter().zip(h_row.iter()) {
                    acc += w * hv;
                }
                logits[t * 2 + k] = acc;
            }
        }
        logits
    }

    pub fn forward_active_probs(&self, feat_t_by_c: &[f32], num_frames: usize) -> Vec<f32> {
        let logits = self.forward_logits(feat_t_by_c, num_frames);
        let seq_len = logits.len() / 2;
        let mut probs = Vec::with_capacity(seq_len);
        for t in 0..seq_len {
            probs.push(sigmoid(logits[t * 2]));
        }
        probs
    }
}
