import {
  Canvas2DContextLike,
  VINYL_MICRO_SPIN_SIZE,
  VINYL_SHEEN_SIZE,
  VINYL_SURFACE_SIZE,
  clamp,
  mix,
  smoothstep,
} from "./shared";

/** 精确对齐图标像素采样的冰川银蓝黑胶分段色阶（深曜黑 -> 丰润冷钢蓝 -> 冰川银蓝 -> 柔银亮峰） */
function sampleVinylColor(intensity: number): [number, number, number] {
  const t = clamp(intensity, 0, 1);
  if (t <= 0.14) {
    const k = t / 0.14;
    return [mix(9, 25, k), mix(10, 31, k), mix(12, 38, k)];
  }
  if (t <= 0.44) {
    const k = (t - 0.14) / 0.30;
    return [mix(25, 88, k), mix(31, 114, k), mix(38, 138, k)];
  }
  if (t <= 0.80) {
    const k = (t - 0.44) / 0.36;
    return [mix(88, 174, k), mix(114, 204, k), mix(138, 226, k)];
  }
  const k = (t - 0.80) / 0.20;
  return [mix(174, 212, k), mix(204, 234, k), mix(226, 249, k)];
}

// 5 道不等间距真实专辑曲目分隔带（静止表面与旋转微纹理共用，确保曲目黑带绝对锐利无污染）
const VINYL_TRACK_SEPARATORS: ReadonlyArray<{ rn: number; halfW: number; depth: number }> = [
  { rn: 0.556, halfW: 0.0038, depth: 0.88 },
  { rn: 0.632, halfW: 0.0038, depth: 0.86 },
  { rn: 0.728, halfW: 0.0056, depth: 0.54 },
  { rn: 0.818, halfW: 0.0040, depth: 0.86 },
  { rn: 0.896, halfW: 0.0042, depth: 0.84 },
];

/**
 * 构造 840px (4× 超采样) 半径向 0.25px 精度的 1D 沟槽轮廓与区域掩码查找表。
 * 严格对齐图标解剖结构：光滑漆黑死蜡环 + 清晰锁槽细线 + ~65 道丝滑锐利微沟槽 + 5 道锐利曲目黑带 + 光泽斜切外唇
 */
function buildRadialGrooveLut(radiusPx: number): {
  grooveLut: Float32Array;
  baseModLut: Float32Array;
  zoneMaskLut: Float32Array;
  specularGainLut: Float32Array;
} {
  const step = 0.25;
  const len = Math.ceil(radiusPx / step) + 8;
  const grooveLut = new Float32Array(len);
  const baseModLut = new Float32Array(len);
  const zoneMaskLut = new Float32Array(len);
  const specularGainLut = new Float32Array(len);

  const trackSeparators = VINYL_TRACK_SEPARATORS;

  // 4× 画布半径 420px 下音乐区跨度约 206px；周期 3.15px -> 约 65 道如丝细密又刀锋清晰的同心微沟槽
  const groovePeriodPx = 3.15;

  for (let i = 0; i < len; i++) {
    const r = i * step;
    const rn = r / radiusPx;

    let grooveVal = 0.5;
    let baseMod = 1.0;
    let zoneType = 1.0; // 0: 中心/死蜡, 1: 音乐微沟槽区, 2: 外引入唇过渡, 3: 倒角外缘
    let specGain = 1.0;

    if (rn < 0.368) {
      zoneType = 0.0;
      grooveVal = 0.0;
      baseMod = 0.0;
      specGain = 0.04;
    } else if (rn < 0.474) {
      // 光滑深黑死蜡区
      zoneType = 0.0;
      grooveVal = 0.5;

      // 主锁定槽锋利单道反光细环（对齐图标 rn=0.443）
      const lockDist = Math.abs(rn - 0.443);
      const lockRing = lockDist < 0.0029 ? Math.pow(1.0 - smoothstep(0, 0.0029, lockDist), 1.35) : 0;

      const innerDist = Math.abs(rn - 0.408);
      const innerRing = innerDist < 0.0024 ? (1.0 - smoothstep(0, 0.0024, innerDist)) * 0.22 : 0;

      const edgeStep = smoothstep(0.467, 0.474, rn);

      baseMod = 0.90 - edgeStep * 0.36;
      specGain = 0.11 + lockRing * 0.44 + innerRing * 0.16;
    } else if (rn < 0.960) {
      zoneType = 1.0;

      const macroEnv =
        0.5 +
        0.20 * Math.sin(r * 0.062 + 0.5) +
        0.14 * Math.sin(r * 0.145 + 1.8) +
        0.10 * Math.cos(r * 0.29 + 0.2);

      const phase = (r / groovePeriodPx) * Math.PI * 2 + 0.18 * Math.sin(r * 0.11);
      const s = Math.sin(phase);
      // 丝滑清晰的车削槽剖面：平润高光脊 + 利落细暗槽，既有极高微距锐度又不显得粗糙
      const ridge = 0.5 + 0.5 * Math.tanh(s * 1.2) / Math.tanh(1.2);
      const fineWall = 0.5 + 0.5 * Math.sin(phase * 2.0 + 0.6);
      const rawGroove = ridge * 0.88 + fineWall * 0.12;

      let sepFactor = 0.0;
      let sepEdgeGlint = 0.0;
      for (const sep of trackSeparators) {
        const d = Math.abs(rn - sep.rn);
        if (d < sep.halfW * 1.65) {
          const core = 1.0 - smoothstep(sep.halfW * 0.32, sep.halfW, d);
          const sVal = core * sep.depth;
          if (sVal > sepFactor) sepFactor = sVal;
          const edgeD = Math.abs(d - sep.halfW * 1.08);
          if (edgeD < 0.0020) {
            const g = (1.0 - smoothstep(0, 0.0020, edgeD)) * 0.11;
            if (g > sepEdgeGlint) sepEdgeGlint = g;
          }
        }
      }

      const innerFade = smoothstep(0.474, 0.480, rn);
      const outerFade = 1.0 - smoothstep(0.953, 0.960, rn);
      const edgeEnv = innerFade * outerFade;

      const amp = (0.78 + 0.22 * macroEnv) * (1.0 - sepFactor * 0.95) * edgeEnv;
      grooveVal = mix(0.22, rawGroove, amp);
      baseMod = (0.91 + 0.12 * macroEnv + sepEdgeGlint) * (1.0 - sepFactor * 0.72);
      specGain = 1.0 - sepFactor * 0.66;
    } else if (rn < 0.974) {
      // 光泽黑外引入区（平滑深黑 PVC 边距）
      zoneType = 2.0;
      const leadInRing = Math.abs(rn - 0.967) < 0.0020 ? 0.18 : 0;
      grooveVal = 0.35 + leadInRing;
      baseMod = 0.55;
      specGain = 0.22 + leadInRing * 0.55;
    } else {
      // 外缘斜切黑胶唇边（捕光细亮环 + 深沉外缘过渡）
      zoneType = 3.0;
      grooveVal = 0.6;
      baseMod = 1.0;
      specGain = 0.65;
    }

    grooveLut[i] = grooveVal;
    baseModLut[i] = baseMod;
    zoneMaskLut[i] = zoneType;
    specularGainLut[i] = specGain;
  }

  return { grooveLut, baseModLut, zoneMaskLut, specularGainLut };
}

/** 渲染 840×840 (4× 超采样) 物理 BRDF 各向异性黑胶表面纹理 */
export function renderVinylSurfaceToContext(ctx: Canvas2DContextLike): void {
  const size = VINYL_SURFACE_SIZE;
  const cx = size * 0.5;
  const cy = size * 0.5;
  const radius = size * 0.5;

  const imgData = ctx.createImageData(size, size);
  const data = imgData.data;

  const { grooveLut, baseModLut, zoneMaskLut, specularGainLut } =
    buildRadialGrooveLut(radius);

  // 对齐图标精确角度：左上 -135° / 右下 +45° 双对称冰银钢蓝蝴蝶光锥
  const axisTopLeft = (-135 * Math.PI) / 180;
  const axisBottomRight = (45 * Math.PI) / 180;
  const lightDirX = -Math.SQRT1_2;
  const lightDirY = -Math.SQRT1_2;

  for (let y = 0; y < size; y++) {
    const dy = y - cy;
    for (let x = 0; x < size; x++) {
      const dx = x - cx;
      const r = Math.hypot(dx, dy);
      const idx = (y * size + x) * 4;

      if (r > radius) {
        data[idx + 3] = 0;
        continue;
      }

      // 4× 画布 3.8px (≈0.95px 逻辑) 柔滑解析抗锯齿外沿，配合取消外层 CSS rounded-full 硬裁切彻底消除边缘毛刺
      const alphaEdge = r > radius - 3.8 ? smoothstep(radius, radius - 3.8, r) : 1.0;
      const rn = r / radius;

      const lutPos = r * 4.0;
      const lutIdx0 = Math.min(Math.floor(lutPos), grooveLut.length - 2);
      const frac = lutPos - lutIdx0;

      const grooveVal = mix(grooveLut[lutIdx0], grooveLut[lutIdx0 + 1], frac);
      const baseMod = mix(baseModLut[lutIdx0], baseModLut[lutIdx0 + 1], frac);
      const zoneType = zoneMaskLut[lutIdx0];
      const specGain = mix(specularGainLut[lutIdx0], specularGainLut[lutIdx0 + 1], frac);

      const theta = Math.atan2(dy, dx);
      let d1 = Math.abs(theta - axisTopLeft);
      if (d1 > Math.PI) d1 = Math.PI * 2 - d1;
      let d2 = Math.abs(theta - axisBottomRight);
      if (d2 > Math.PI) d2 = Math.PI * 2 - d2;

      const isTopLeftSide = d1 <= d2;
      const delta = isTopLeftSide ? d1 : d2;
      // 图标两侧光锥近乎等强（左上 1.00，右下 0.96）
      const sideWeight = isTopLeftSide ? 1.0 : 0.96;

      // 宽润丰盈的冰川银蓝蝴蝶光锥（匹配图标宽广丝滑的棚拍光带，中心不过曝成刺眼细白条）
      const broad = Math.exp(-Math.pow(delta / 0.485, 2.7));
      const core = Math.exp(-Math.pow(delta / 0.245, 2.2));
      const shoulder = Math.exp(-Math.pow(delta / 0.72, 2.2)) * 0.095;

      // 细微角度向柔光丝缕变化
      const angularShimmer =
        1.0 +
        0.020 * Math.sin(theta * 14.0 + 0.4) +
        0.012 * Math.cos(theta * 29.0 - 1.1);

      let intensity = 0;

      if (zoneType === 0.0 && rn < 0.368) {
        intensity = 0.01;
      } else {
        const radialEnv =
          0.93 +
          0.09 * Math.sin(clamp((rn - 0.45) / 0.52, 0, 1) * Math.PI) -
          smoothstep(0.93, 0.974, rn) * 0.11;

        const rawLight =
          (broad * 0.74 + core * 0.20 + shoulder) *
          sideWeight *
          radialEnv *
          specGain *
          angularShimmer;

        let discIntensity: number;
        if (zoneType === 1.0) {
          const grooveMod = (0.69 + 0.39 * grooveVal) * baseMod;
          const darkQuadrantGroove = (0.014 + 0.034 * grooveVal) * baseMod;
          discIntensity = rawLight * grooveMod + darkQuadrantGroove;
        } else {
          const deadWaxFloor = 0.016 * baseMod;
          discIntensity = rawLight * baseMod + deadWaxFloor;
        }

        // 外缘斜切唇边采用 smoothstep 平滑混合（杜绝 rn=0.974 处硬跳变）
        const bevelBlend = smoothstep(0.968, 0.978, rn);
        if (bevelBlend > 0.001) {
          const invR = r > 0.001 ? 1 / r : 0;
          const nx = dx * invR;
          const ny = dy * invR;
          const rimDot = nx * lightDirX + ny * lightDirY;
          const tBevel = clamp((rn - 0.972) / 0.028, 0, 1);
          const bevelArc = Math.sin(tBevel * Math.PI);
          const outerDarken = smoothstep(0.986, 1.0, rn);

          const catchlight =
            (Math.max(0, rimDot) * 0.32 + Math.max(0, -rimDot) * 0.10) * bevelArc;
          const anisoRim = (broad * 0.13 + core * 0.10) * sideWeight * bevelArc;
          const bevelIntensity = (0.03 + catchlight + anisoRim) * (1.0 - outerDarken * 0.80);
          intensity = mix(discIntensity, bevelIntensity, bevelBlend);
        } else {
          intensity = discIntensity;
        }
      }

      // 顶部与左侧极靠近凹槽壁缘处叠加一丝丝柔和下沉投影，让黑胶真正"嵌"进底座凹腔
      if (rn > 0.945) {
        const invR = r > 0.001 ? 1 / r : 0;
        const wallShadowDir = clamp((dx * invR) * lightDirX + (dy * invR) * lightDirY, 0, 1);
        const rimOcc = smoothstep(0.945, 1.0, rn) * wallShadowDir * 0.32;
        intensity *= 1.0 - rimOcc;
      }

      const [rCol, gCol, bCol] = sampleVinylColor(intensity);
      data[idx] = Math.round(rCol);
      data[idx + 1] = Math.round(gCol);
      data[idx + 2] = Math.round(bCol);
      data[idx + 3] = Math.round(alphaEdge * 255);
    }
  }

  ctx.putImageData(imgData, 0, 0);
}

/**
 * 渲染 840×840 (4× 超采样) 干净物理旋转微纹理层：
 * - 音乐区各曲目带独立的声纹密度光泽起伏（暗部丝绸微调制 + 沟槽脊冷银微亮，严禁划痕/微尘脏感）
 * - 错落羽化的微距沟槽反光弧丝（在暗部象限与封套半露态下提供清晰的顺时针旋转锚点）
 * - 死蜡区偏心阿基米德引出螺旋槽与极克制的母盘微刻弧标
 */
export function renderVinylMicroSpinToContext(ctx: Canvas2DContextLike): void {
  const size = VINYL_MICRO_SPIN_SIZE;
  const cx = size * 0.5;
  const cy = size * 0.5;
  const radius = size * 0.5;

  const imgData = ctx.createImageData(size, size);
  const data = imgData.data;

  // 6 段曲目带边界（与 VINYL_TRACK_SEPARATORS 严格对齐）及各自独立的低频声纹谐波相位，避免对齐成生硬放射状条纹
  const bandBounds = [0.476, 0.556, 0.632, 0.728, 0.818, 0.896, 0.956];
  const bandPhases: ReadonlyArray<{
    p1: number;
    p2: number;
    p3: number;
    rFreq: number;
    rPhase: number;
    strength: number;
  }> = [
    { p1: 0.65, p2: 2.10, p3: 4.35, rFreq: 26.0, rPhase: 0.4, strength: 0.92 },
    { p1: 2.45, p2: 0.55, p3: 1.90, rFreq: 32.0, rPhase: 1.7, strength: 1.00 },
    { p1: 4.15, p2: 3.40, p3: 0.85, rFreq: 28.0, rPhase: 2.9, strength: 1.04 },
    { p1: 1.50, p2: 5.05, p3: 3.20, rFreq: 34.0, rPhase: 0.9, strength: 1.02 },
    { p1: 5.20, p2: 1.75, p3: 5.10, rFreq: 30.0, rPhase: 2.2, strength: 0.98 },
    { p1: 3.10, p2: 4.45, p3: 2.55, rFreq: 25.0, rPhase: 1.3, strength: 0.90 },
  ];

  // 错落分布于各曲目带的精致微距沟槽高光弧丝（覆盖 2~3 道沟槽并首尾羽化，保证 210px 逻辑尺寸下清晰且无硬断点）
  const microArcs: ReadonlyArray<{
    rn: number;
    halfW: number;
    center: number;
    halfSpan: number;
    alpha: number;
  }> = [
    { rn: 0.930, halfW: 0.0072, center: 0.55, halfSpan: 0.56, alpha: 0.235 },
    { rn: 0.912, halfW: 0.0062, center: 3.85, halfSpan: 0.48, alpha: 0.205 },
    { rn: 0.862, halfW: 0.0078, center: 2.25, halfSpan: 0.62, alpha: 0.250 },
    { rn: 0.840, halfW: 0.0065, center: 5.30, halfSpan: 0.50, alpha: 0.215 },
    { rn: 0.778, halfW: 0.0084, center: 4.35, halfSpan: 0.66, alpha: 0.265 },
    { rn: 0.752, halfW: 0.0064, center: 1.15, halfSpan: 0.48, alpha: 0.220 },
    { rn: 0.684, halfW: 0.0074, center: 0.05, halfSpan: 0.58, alpha: 0.245 },
    { rn: 0.658, halfW: 0.0062, center: 3.15, halfSpan: 0.52, alpha: 0.210 },
    { rn: 0.594, halfW: 0.0072, center: 1.85, halfSpan: 0.54, alpha: 0.230 },
    { rn: 0.518, halfW: 0.0070, center: 4.95, halfSpan: 0.56, alpha: 0.225 },
  ];

  // 1D 径向沟槽脊掩码与曲目分隔带静音掩码预计算（0.25px 步进，与主盘面严格同周期）
  const step = 0.25;
  const lutLen = Math.ceil(radius / step) + 8;
  const grooveRidgeLut = new Float32Array(lutLen);
  const sepClearLut = new Float32Array(lutLen);
  const groovePeriodPx = 3.15;

  for (let i = 0; i < lutLen; i++) {
    const r = i * step;
    const rn = r / radius;
    const phase = (r / groovePeriodPx) * Math.PI * 2 + 0.18 * Math.sin(r * 0.11);
    const s = Math.sin(phase);
    grooveRidgeLut[i] = 0.5 + (0.5 * Math.tanh(s * 1.2)) / Math.tanh(1.2);

    let sepMask = 1.0;
    for (const sep of VINYL_TRACK_SEPARATORS) {
      const d = Math.abs(rn - sep.rn);
      if (d < sep.halfW * 2.1) {
        sepMask *= smoothstep(sep.halfW * 0.85, sep.halfW * 2.1, d);
      }
    }
    sepClearLut[i] = sepMask;
  }

  // 死蜡区阿基米德引出螺旋槽参数：从音乐区内沿 (0.468) 优雅旋入锁定区 (0.412)，跨越 1.25 圈
  const spiralStartAngle = 0.45;
  const spiralTotalSpan = Math.PI * 2.5;
  const spiralRStart = 0.468;
  const spiralREnd = 0.412;

  for (let y = 0; y < size; y++) {
    const dy = y - cy;
    for (let x = 0; x < size; x++) {
      const dx = x - cx;
      const r = Math.hypot(dx, dy);
      const rn = r / radius;

      if (rn < 0.376 || rn > 0.960) continue;

      let theta = Math.atan2(dy, dx); // [-PI, PI]
      if (theta < 0) theta += Math.PI * 2; // [0, 2PI)

      const idx = (y * size + x) * 4;

      // 1. 死蜡区（0.376 <= rn < 0.474）：偏心引出螺旋槽 + 极淡母盘微刻弧标
      if (rn < 0.474) {
        let glint = 0.0;

        // 阿基米德引出螺旋（符合顺时针旋转黑胶的真实物理手性：沿盘面逆时针方向向内收束，转动时视觉自然旋入）
        let relBase = spiralStartAngle - theta;
        if (relBase < 0) relBase += Math.PI * 2;
        for (let turn = 0; turn < 2; turn++) {
          const u = relBase + turn * Math.PI * 2;
          if (u >= 0 && u <= spiralTotalSpan) {
            const t = u / spiralTotalSpan;
            const rSpiral = mix(spiralRStart, spiralREnd, t);
            const dist = Math.abs(rn - rSpiral);
            if (dist < 0.0070) {
              const profile = Math.exp(-Math.pow(dist / 0.0028, 2));
              const endFade = smoothstep(0.0, 0.07, t) * (1.0 - smoothstep(0.89, 1.0, t));
              // 沿螺旋线略有明暗自然呼吸，像真实微细刻槽反光
              const angleMod = 0.78 + 0.22 * Math.sin(u * 1.4 + 0.7);
              const val = profile * endFade * angleMod * 0.36;
              if (val > glint) glint = val;
            }
          }
        }

        // 克制的死蜡母盘压印微刻弧丝（位于 rn ≈ 0.394，主副两段遥相呼应，强化中心视觉区转动节奏）
        const dEtchR = Math.abs(rn - 0.394);
        if (dEtchR < 0.0060) {
          const rProfile = Math.exp(-Math.pow(dEtchR / 0.0025, 2));

          let dEtchA = theta - 3.65;
          if (dEtchA > Math.PI) dEtchA -= Math.PI * 2;
          if (dEtchA < -Math.PI) dEtchA += Math.PI * 2;
          if (Math.abs(dEtchA) < 0.26) {
            const envA = 1.0 - smoothstep(0.15, 0.26, Math.abs(dEtchA));
            const strokes =
              0.5 +
              0.5 * Math.sin(dEtchA * 62.0) * Math.cos(dEtchA * 27.0 + 0.6);
            const strokeSharp = smoothstep(0.38, 0.84, strokes);
            glint = Math.max(glint, envA * strokeSharp * rProfile * 0.30);
          }

          let dEtchB = theta - 0.72;
          if (dEtchB > Math.PI) dEtchB -= Math.PI * 2;
          if (dEtchB < -Math.PI) dEtchB += Math.PI * 2;
          if (Math.abs(dEtchB) < 0.14) {
            const envB = 1.0 - smoothstep(0.08, 0.14, Math.abs(dEtchB));
            const strokesB =
              0.5 +
              0.5 * Math.sin(dEtchB * 58.0 + 1.1) * Math.cos(dEtchB * 25.0);
            const strokeSharpB = smoothstep(0.40, 0.84, strokesB);
            glint = Math.max(glint, envB * strokeSharpB * rProfile * 0.22);
          }
        }

        if (glint > 0.003) {
          data[idx] = 200;
          data[idx + 1] = 226;
          data[idx + 2] = 249;
          data[idx + 3] = Math.round(clamp(glint, 0, 1) * 255);
        }
        continue;
      }

      // 2. 音乐沟槽区（0.474 <= rn <= 0.960）
      const lutPos = r * 4.0;
      const lutIdx = Math.min(Math.floor(lutPos), lutLen - 2);
      const frac = lutPos - lutIdx;
      const ridge = mix(grooveRidgeLut[lutIdx], grooveRidgeLut[lutIdx + 1], frac);
      const sepClear = mix(sepClearLut[lutIdx], sepClearLut[lutIdx + 1], frac);
      const zoneEdge =
        smoothstep(0.474, 0.484, rn) * (1.0 - smoothstep(0.948, 0.958, rn));
      const validMask = sepClear * zoneEdge;

      if (validMask < 0.005) continue;

      // 定位当前曲目带，计算丝滑的声纹密度明暗起伏（正值偏亮、负值偏暗）
      let bandIdx = 0;
      for (let b = 0; b < 6; b++) {
        if (rn >= bandBounds[b] && rn < bandBounds[b + 1]) {
          bandIdx = b;
          break;
        }
      }
      const bp = bandPhases[bandIdx];
      const radialDrift = Math.sin(rn * bp.rFreq + bp.rPhase) * 0.55;
      const wave =
        0.52 * Math.sin(theta + bp.p1 + radialDrift) +
        0.34 * Math.sin(theta * 2.0 + bp.p2 - radialDrift * 0.7) +
        0.22 * Math.sin(theta * 3.0 + bp.p3 + radialDrift * 0.45);
      // 归一化至约 [-1, 1] 后做轻微非线性拉宽，让丝绸明暗带更舒展
      const mod = clamp(wave * bp.strength, -1, 1);

      // 计算微距高光弧丝叠加
      let arcBoost = 0.0;
      for (const arc of microArcs) {
        const dr = Math.abs(rn - arc.rn);
        if (dr >= arc.halfW * 2.2) continue;
        let da = Math.abs(theta - arc.center);
        if (da > Math.PI) da = Math.PI * 2 - da;
        if (da >= arc.halfSpan) continue;
        const rEnv = Math.exp(-Math.pow(dr / arc.halfW, 2));
        const aEnv = Math.pow(Math.cos((da / arc.halfSpan) * (Math.PI * 0.5)), 1.75);
        const val = rEnv * aEnv * arc.alpha;
        if (val > arcBoost) arcBoost = val;
      }

      // 将声纹暗部调制（压暗高亮冰银光带）与亮部微光（在暗部与沟槽脊显影）合成为单层预乘混合
      let brightA = arcBoost * (0.56 + 0.44 * ridge) * validMask;
      let darkA = 0.0;

      if (mod > 0.05) {
        const k = smoothstep(0.05, 0.78, mod);
        brightA += k * (0.072 + 0.088 * ridge) * validMask;
      } else if (mod < -0.04) {
        const k = smoothstep(0.04, 0.78, -mod);
        // 压暗波纹在经过底层亮银蝴蝶高光区时产生清晰丝滑的动态光泽流动，而在纯黑暗区几乎隐形
        darkA = k * (0.22 + 0.12 * (1.0 - ridge)) * validMask;
      }

      // 优先以能量更强的一侧输出（弧丝高亮可自然穿透弱暗区）
      if (brightA >= darkA) {
        const a = clamp(brightA - darkA * 0.25, 0, 0.42);
        if (a > 0.003) {
          data[idx] = 204;
          data[idx + 1] = 230;
          data[idx + 2] = 252;
          data[idx + 3] = Math.round(a * 255);
        }
      } else {
        const a = clamp(darkA - brightA * 0.35, 0, 0.36);
        if (a > 0.003) {
          data[idx] = 4;
          data[idx + 1] = 6;
          data[idx + 2] = 10;
          data[idx + 3] = Math.round(a * 255);
        }
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);
}

/**
 * 渲染 420×420 (2× 超采样) 物理微翘蝴蝶高光呼吸叠层：
 * 严格限定于音乐沟槽环带内侧（绝不触碰外唇阴影与中心盘标），
 * 运行时随黑胶实时转角做极克制的正弦轻摆与亮度呼吸，模拟 180g 黑胶微米级翘曲对棚拍顶光的动态反射。
 */
export function renderVinylSheenToContext(ctx: Canvas2DContextLike): void {
  const size = VINYL_SHEEN_SIZE;
  const cx = size * 0.5;
  const cy = size * 0.5;
  const radius = size * 0.5;

  const imgData = ctx.createImageData(size, size);
  const data = imgData.data;

  const axisTopLeft = (-135 * Math.PI) / 180;
  const axisBottomRight = (45 * Math.PI) / 180;

  for (let y = 0; y < size; y++) {
    const dy = y - cy;
    for (let x = 0; x < size; x++) {
      const dx = x - cx;
      const r = Math.hypot(dx, dy);
      const rn = r / radius;

      if (rn < 0.455 || rn > 0.962) continue;

      const theta = Math.atan2(dy, dx);
      let d1 = Math.abs(theta - axisTopLeft);
      if (d1 > Math.PI) d1 = Math.PI * 2 - d1;
      let d2 = Math.abs(theta - axisBottomRight);
      if (d2 > Math.PI) d2 = Math.PI * 2 - d2;

      const isTopLeft = d1 <= d2;
      const delta = isTopLeft ? d1 : d2;
      const sideWeight = isTopLeft ? 1.0 : 0.92;

      // 中心柔光脊 + 微偏角柔光肩，摆动时高光边缘流转感更清晰且保持柔滑不过曝
      const coreBeam = Math.exp(-Math.pow(delta / 0.22, 2.3));
      const rimBeam = Math.exp(-Math.pow((delta - 0.21) / 0.115, 2.0)) * 0.38;
      const radialEnv =
        smoothstep(0.455, 0.515, rn) *
        (1.0 - smoothstep(0.915, 0.962, rn)) *
        (0.86 + 0.14 * Math.sin(clamp((rn - 0.48) / 0.47, 0, 1) * Math.PI));

      const alpha = (coreBeam * 0.44 + rimBeam * 0.26) * sideWeight * radialEnv;
      if (alpha > 0.003) {
        const idx = (y * size + x) * 4;
        data[idx] = 210;
        data[idx + 1] = 235;
        data[idx + 2] = 253;
        data[idx + 3] = Math.round(clamp(alpha, 0, 0.54) * 255);
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);
}
