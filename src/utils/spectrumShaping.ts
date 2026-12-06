/**
 * 频谱视觉塑形参数：在保留弱频段（冷门高频/低能量区）可见度的前提下，
 * 通过柔和扩张曲线与局部邻域均值锐化拉开峰谷层次，避免全频段呈现齐平墙体。
 */
const CONTRAST_GAMMA = 1.38;
const LOCAL_CONTRAST_GAIN = 0.45;
const LOCAL_FLOOR_RATIO = 0.40;

// 复用 60fps rAF 暂存缓冲，避免每帧重复分配 TypedArray
let curvedScratch = new Float32Array(128);

/**
 * 对按频率顺序排列的归一化频谱数组（`[0, 1]`）执行视觉对比度塑形，写入 `out`。
 * 须在对称镜像或空间映射前调用，以免跨对称轴引入边界伪影。
 */
export function shapeOrderedSpectrum(
  orderedRaw: Float32Array,
  out: Float32Array,
  count: number
): void {
  if (count <= 0) return;

  if (curvedScratch.length < count) {
    curvedScratch = new Float32Array(count);
  }

  for (let i = 0; i < count; i++) {
    const clamped = Math.min(1, Math.max(0, orderedRaw[i]));
    curvedScratch[i] = Math.pow(clamped, CONTRAST_GAMMA);
  }

  // 窗口半径约占总频段的 12%，用于在密集频段中拉出波峰与波谷层次
  const radius = Math.max(3, Math.round(count * 0.12));

  for (let i = 0; i < count; i++) {
    const start = Math.max(0, i - radius);
    const end = Math.min(count - 1, i + radius);
    let sum = 0;
    for (let j = start; j <= end; j++) {
      sum += curvedScratch[j];
    }
    const localMean = sum / (end - start + 1);
    const base = curvedScratch[i];
    const sharpened = base + LOCAL_CONTRAST_GAIN * (base - localMean);
    // 为相邻强峰旁的弱频段保留底线比例，防止冷门频段被邻域高能压灭
    out[i] = Math.min(1, Math.max(base * LOCAL_FLOOR_RATIO, sharpened));
  }
}

/**
 * 将后端 128 段频谱按区间池化采样到指定数量的目标频段（`0.65 * mean + 0.35 * max`），
 * 避免跳点采样丢失中间窄带能量，同时抑制纯峰值毛刺。
 */
export function poolSpectrumRange(
  rawSpectrum: ArrayLike<number>,
  maxRawCount: number,
  targetCount: number,
  out: Float32Array
): void {
  const available = Math.min(rawSpectrum.length, maxRawCount);
  if (available <= 0 || targetCount <= 0) {
    for (let i = 0; i < targetCount; i++) out[i] = 0;
    return;
  }

  for (let i = 0; i < targetCount; i++) {
    const startFloat = (i / targetCount) * available;
    const endFloat = ((i + 1) / targetCount) * available;
    const startIdx = Math.min(available - 1, Math.floor(startFloat));
    const endIdx = Math.min(available - 1, Math.max(startIdx, Math.ceil(endFloat) - 1));

    let sum = 0;
    let peak = 0;
    const span = endIdx - startIdx + 1;
    for (let j = startIdx; j <= endIdx; j++) {
      const v = rawSpectrum[j] || 0;
      sum += v;
      if (v > peak) peak = v;
    }
    const mean = sum / span;
    out[i] = 0.65 * mean + 0.35 * peak;
  }
}
