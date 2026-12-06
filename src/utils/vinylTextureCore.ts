/**
 * 拟真黑胶唱机程序化物理渲染核心（兼容主线程 HTMLCanvasElement 与 Worker OffscreenCanvas）。
 *
 * 几何基准统一为 248×248 逻辑底座坐标系（圆心 124, 124）：
 * - 缎面瓷 / 曜石底座：G2 连续超椭圆 (n=5.4)，含 3D 倒角边缘、下沉凹槽与多尺度柔和阴影（3× 超采样，336×336 含阴影外扩）
 * - 黑胶盘体：210px 直径，4× 超采样 (840×840) 物理各向异性拉丝微沟槽、光滑死蜡环与曲目分隔带
 * - 轴承底座与旋压拉丝铝轴帽：圆心 (217.5, 30.5)，4× 超采样 (240×240) 径向各向异性拉丝金属
 * - 液态铬唱臂管、CNC 拉丝铝唱头与指托：4× 超采样 (992×992) + 双高度物理投影 (496×496)
 */

export type TurntableTheme = "light" | "dark";

export interface PlinthAsset {
  plinthUrl: string;
}

export interface BearingAssetPair {
  baseUrl: string;
  capUrl: string;
}

export interface TonearmAssetPair {
  metalUrl: string;
  shadowUrl: string;
  contactShadowUrl: string;
}

export type Canvas2DContextLike =
  | CanvasRenderingContext2D
  | OffscreenCanvasRenderingContext2D;

/** 底座逻辑含阴影外扩尺寸（248 + 52×2 = 352），3× 超采样 */
export const PLINTH_LOGICAL_SIZE = 352;
export const PLINTH_OVERSCAN = 52;
export const PLINTH_RENDER_SCALE = 3;
export const PLINTH_CANVAS_SIZE = PLINTH_LOGICAL_SIZE * PLINTH_RENDER_SCALE; // 1056

/** 黑胶主体 210px 逻辑直径，4× 超采样；动态微翘高光叠层 2× 超采样 */
export const VINYL_SURFACE_SIZE = 840;
export const VINYL_MICRO_SPIN_SIZE = 840;
export const VINYL_SHEEN_SIZE = 420;

/** 轴承组件 60px 逻辑画布（居中于 217.5, 30.5），4× 超采样 */
export const BEARING_LOGICAL_SIZE = 60;
export const BEARING_RENDER_SCALE = 4;
export const BEARING_CANVAS_SIZE = BEARING_LOGICAL_SIZE * BEARING_RENDER_SCALE; // 240

/** CNC 唱臂休止支架 36px 逻辑画布（居中于停靠位臂管中心 240.22, 148.30），4× 超采样 */
export const REST_LOGICAL_SIZE = 36;
export const REST_RENDER_SCALE = 4;
export const REST_CANVAS_SIZE = REST_LOGICAL_SIZE * REST_RENDER_SCALE; // 144

/** 唱臂组件 248px 逻辑坐标系，金属 4× / 阴影 2× */
export const TONEARM_METAL_SIZE = 248 * 4; // 992
export const TONEARM_SHADOW_SIZE = 248 * 2; // 496

/** 轴承轴心与休止支架几何基准常量（供组件与渲染核心共享，严格标定于 PARK = -19.1°） */
export const DECK_SIZE = 248;
export const BEARING_CENTER_X = 217.5;
export const BEARING_CENTER_Y = 30.5;
export const REST_CENTER_X = 240.22;
export const REST_CENTER_Y = 148.3;
/** 停靠位臂管在支架处的切向倾角（相对竖直向下 +Y 顺时针旋转角度，单位度） */
export const REST_TUBE_ANGLE_DEG = 19.9;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** 确定性各向同性高频哈希噪声，返回 [-1, 1] */
function hashNoise2D(ix: number, iy: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263);
  n = (n ^ (n >>> 13)) * 1274126177;
  n = n ^ (n >>> 16);
  return ((n >>> 0) / 2147483647.5) - 1.0;
}

/** 双线性平滑值噪声，返回 [-1, 1] */
function valueNoise2D(x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const n00 = hashNoise2D(ix, iy);
  const n10 = hashNoise2D(ix + 1, iy);
  const n01 = hashNoise2D(ix, iy + 1);
  const n11 = hashNoise2D(ix + 1, iy + 1);
  return mix(mix(n00, n10, ux), mix(n01, n11, ux), uy);
}

/**
 * 渲染 3× 超采样 (1008×1008) 物理 3D 底座：
 * G2 连续超椭圆轮廓 (n=5.4) + 3D 倒角圆润外唇 + 哑光陶瓷/曜石微颗粒肌理 + 雕塑感下沉凹槽 + 真实超椭圆柔光投影
 */
export function renderPlinthToContext(
  theme: TurntableTheme,
  ctx: Canvas2DContextLike
): void {
  const isDark = theme === "dark";
  const size = PLINTH_CANVAS_SIZE;
  const scale = PLINTH_RENDER_SCALE;
  const halfLogical = PLINTH_LOGICAL_SIZE * 0.5; // 168
  const halfPlinth = DECK_SIZE * 0.5; // 124
  const nExp = 5.4;

  const imgData = ctx.createImageData(size, size);
  const data = imgData.data;

  // 三点棚拍光方向（单位向量，z 指向屏幕外）
  const kLen = Math.hypot(-0.56, -0.60, 0.57);
  const lx = -0.56 / kLen;
  const ly = -0.60 / kLen;
  const lz = 0.57 / kLen;

  // 视角方向 (0, 0, 1)，Blinn-Phong 半程向量
  const hx = lx;
  const hy = ly;
  const hz = lz + 1.0;
  const hLen = Math.hypot(hx, hy, hz);
  const hvx = hx / hLen;
  const hvy = hy / hLen;
  const hvz = hz / hLen;

  // 辅助柔顶光与底部桌面反弹光
  const fLen = Math.hypot(-0.14, -0.18, 0.97);
  const fx = -0.14 / fLen;
  const fy = -0.18 / fLen;
  const fz = 0.97 / fLen;

  const bLen = Math.hypot(0.55, 0.62, -0.56);
  const bx = 0.55 / bLen;
  const by = 0.62 / bLen;
  const bz = -0.56 / bLen;

  /** 计算点 (qx, qy) 相对超椭圆边界的有符号欧氏近似距离（内部为负，外部为正）及外法向 */
  const evalSuperellipse = (qx: number, qy: number): [number, number, number] => {
    const ax = Math.abs(qx) / halfPlinth;
    const ay = Math.abs(qy) / halfPlinth;
    const u = Math.max(ax, 1e-6);
    const v = Math.max(ay, 1e-6);
    const un1 = Math.pow(u, nExp - 1);
    const vn1 = Math.pow(v, nExp - 1);
    const f = un1 * u + vn1 * v - 1.0;
    const gradMag = Math.hypot(un1, vn1);
    const dist = (f * halfPlinth) / (nExp * gradMag);
    const nx = ((qx >= 0 ? 1 : -1) * un1) / gradMag;
    const ny = ((qy >= 0 ? 1 : -1) * vn1) / gradMag;
    return [dist, nx, ny];
  };

  // 下沉凹槽半径参数（248px 逻辑坐标系；内腔 rCavity = 106.1 宽于 105.0 黑胶盘径，且全径向区间平滑 C1 过渡杜绝锯齿毛刺）
  const rWellOuter = 113.0;
  const rWellLipMid = 108.1;
  const rCavity = 106.1;

  for (let y = 0; y < size; y++) {
    const qy = (y + 0.5) / scale - halfLogical;
    for (let x = 0; x < size; x++) {
      const qx = (x + 0.5) / scale - halfLogical;
      const idx = (y * size + x) * 4;

      const [dOuter, enx, eny] = evalSuperellipse(qx, qy);

      // 外围阴影计算（严格归零于画布边界内侧，杜绝任何矩形裁切痕）
      let shadowAlpha = 0;
      let shadowR = isDark ? 0 : 20;
      let shadowG = isDark ? 2 : 22;
      let shadowB = isDark ? 6 : 26;

      if (dOuter > -1.0) {
        const edgeFade = smoothstep(
          halfLogical - 1.5,
          halfLogical - 22.0,
          Math.max(Math.abs(qx), Math.abs(qy))
        );

        if (edgeFade > 0.001) {
          // 1. 贴底紧致接触阴影 (Contact AO)
          const [dAO] = evalSuperellipse(qx - 0.7, qy - 1.5);
          const ao = dAO <= 0 ? 1.0 : Math.exp(-Math.pow(dAO / 2.6, 1.65));

          // 2. 近距方向投射阴影
          const [dMid] = evalSuperellipse(qx - 3.0, qy - 5.6);
          const mid = dMid <= 0 ? 1.0 : Math.exp(-Math.pow(dMid / 8.8, 1.8));

          // 3. 远距柔和漫射底影（紧凑收拢避免触边）
          const [dFar] = evalSuperellipse(qx - 5.5, qy - 10.5);
          const far = dFar <= 0 ? 1.0 : Math.exp(-Math.pow(dFar / 18.5, 1.95));

          // 左上受光面克制阴影浓度，右下自然承重落地
          const dirMask = clamp(0.54 + 0.46 * ((qx * 0.45 + qy * 0.89) / 140), 0.22, 1.0);

          if (isDark) {
            shadowAlpha =
              clamp(ao * 0.52 + mid * 0.36 + far * 0.22, 0, 0.88) * dirMask * edgeFade;
            shadowR = 0;
            shadowG = 2;
            shadowB = 6;
          } else {
            shadowAlpha =
              clamp(ao * 0.24 + mid * 0.14 + far * 0.075, 0, 0.45) * dirMask * edgeFade;
            shadowR = 24;
            shadowG = 27;
            shadowB = 32;
          }
        }
      }

      // 完全在底座外部：仅写入柔和超椭圆投影
      if (dOuter > 0.7) {
        if (shadowAlpha > 0.002) {
          data[idx] = shadowR;
          data[idx + 1] = shadowG;
          data[idx + 2] = shadowB;
          data[idx + 3] = Math.round(shadowAlpha * 255);
        }
        continue;
      }

      // 底座本体抗锯齿覆盖率
      const bodyCov = smoothstep(0.65, -0.45, dOuter);
      const dIn = Math.max(0, -dOuter);

      const r = Math.hypot(qx, qy);
      const invR = r > 1e-4 ? 1.0 / r : 0;
      const rx = qx * invR;
      const ry = qy * invR;

      // 沉静克制的哑光建筑陶瓷顶面（极平缓微弧，拒绝鼓泡塑料感）
      let nx = (qx / halfPlinth) * 0.022;
      let ny = (qy / halfPlinth) * 0.022;
      let nz = 1.0;

      // 细腻各向同性陶瓷/喷砂微颗粒肌理
      const grainFine = hashNoise2D(x, y);
      const grainMed = valueNoise2D(qx * 1.25, qy * 1.25);
      const grain = grainFine * 0.65 + grainMed * 0.35;

      let albedoR: number;
      let albedoG: number;
      let albedoB: number;
      let specStrength = isDark ? 0.09 : 0.065;
      let specPower = 22;
      let aoFactor = 1.0;
      let bounceStrength = isDark ? 0.10 : 0.26;

      if (isDark) {
        albedoR = 38;
        albedoG = 43;
        albedoB = 53;
      } else {
        // 对齐图标实测的温润中性哑光白瓷基色（左上 ~238 -> 右下 ~220）
        albedoR = 235;
        albedoG = 235;
        albedoB = 234;
      }

      // 1. 外边缘克制精雕 CNC 倒角（dIn ∈ [0, 3.8px]，平实雅致，无鼓包亮圈）
      const bevelW = 3.8;
      if (dIn < bevelW) {
        const t = dIn / bevelW; // 0 = 外边沿, 1 = 平顶面
        const slope = Math.pow(1.0 - t, 1.75) * 1.12;
        nx += enx * slope;
        ny += eny * slope;
        nz = Math.max(0.28, 1.0 - Math.pow(1.0 - t, 2.4) * 0.65);

        const rimBand = Math.exp(-Math.pow((t - 0.18) / 0.16, 2));
        specStrength += rimBand * (isDark ? 0.14 : 0.065);
        specPower = 24;

        const bottomRightFacing = clamp(enx * 0.52 + eny * 0.85, 0, 1);
        aoFactor *= 1.0 - bottomRightFacing * Math.pow(1.0 - t, 1.9) * (isDark ? 0.42 : 0.17);
      }

      // 2. 中央雕塑感下沉转盘凹槽（全程连续 smoothstep 无跳变，彻底消除内缘锯齿毛刺）
      let cavityBlend = 0.0;
      if (r < rWellOuter) {
        const facingAwayFromLight = clamp(rx * lx + ry * ly, -1, 1); // +1 左上背光, -1 右下迎光
        const shadowDip = clamp(facingAwayFromLight * 0.5 + 0.5, 0, 1);
        const litLip = clamp(-facingAwayFromLight, 0, 1);

        // 连续凹肩过渡：rWellOuter (113.0) -> rWellLipMid (108.1) -> rCavity (106.1)
        const tLip = clamp((r - rWellLipMid) / (rWellOuter - rWellLipMid), 0, 1);
        const lipEnter = 1.0 - smoothstep(rWellLipMid, rWellOuter, r);
        const wellSlope = Math.sin(Math.PI * Math.pow(1.0 - tLip, 0.85)) * 1.46 + lipEnter * 0.34;
        nx = mix(nx, -rx * wellSlope, smoothstep(rWellOuter, rWellOuter - 1.2, r));
        ny = mix(ny, -ry * wellSlope, smoothstep(rWellOuter, rWellOuter - 1.2, r));
        nz = Math.max(0.30, 1.0 - lipEnter * 0.54);

        aoFactor *= 1.0 - lipEnter * (0.04 + Math.pow(shadowDip, 1.15) * (isDark ? 0.56 : 0.46));
        specStrength += litLip * Math.sin(Math.PI * tLip) * (isDark ? 0.28 : 0.28);
        specPower = 18;

        if (!isDark && litLip > 0.05) {
          const crescent = litLip * Math.sin(Math.PI * Math.pow(tLip, 0.72));
          albedoR = mix(albedoR, 250, crescent * 0.55);
          albedoG = mix(albedoG, 250, crescent * 0.55);
          albedoB = mix(albedoB, 249, crescent * 0.55);
        }

        // 平滑过渡到下沉暗色内台阶（r ∈ [106.1, 108.6]，无任何 1px 硬跳变）
        const stepBlend = 1.0 - smoothstep(rCavity + 0.7, rWellLipMid + 0.5, r);
        if (stepBlend > 0.001) {
          const collarR = isDark ? 26 : 150;
          const collarG = isDark ? 31 : 151;
          const collarB = isDark ? 40 : 154;
          albedoR = mix(albedoR, collarR, stepBlend);
          albedoG = mix(albedoG, collarG, stepBlend);
          albedoB = mix(albedoB, collarB, stepBlend);
          aoFactor *= 1.0 - stepBlend * (0.14 + shadowDip * (isDark ? 0.26 : 0.24));
        }

        // 丝滑淡入深黑内腔（跨越 1.4px = 4.2 超采样像素，抗锯齿如丝顺滑）
        cavityBlend = 1.0 - smoothstep(rCavity - 0.55, rCavity + 0.95, r);
        bounceStrength *= 1.0 - lipEnter * 0.78;
      }

      let outR: number;
      let outG: number;
      let outB: number;

      // 深黑转盘内腔底色（始终可供 cavityBlend 连续混合，杜绝硬边）
      const innerGlow = smoothstep(rCavity - 3.5, rCavity + 0.2, r);
      const rimLit = clamp(-(rx * lx + ry * ly), 0, 1) * innerGlow;
      const cavBase = isDark ? 5 : 7;
      const cavR = cavBase + rimLit * (isDark ? 10 : 12);
      const cavG = cavBase + 1 + rimLit * (isDark ? 12 : 13);
      const cavB = cavBase + 2 + rimLit * (isDark ? 16 : 16);

      if (cavityBlend >= 0.999) {
        outR = cavR;
        outG = cavG;
        outB = cavB;
      } else {
        const nPerturb = (isDark ? 0.016 : 0.010) * (1.0 - cavityBlend);
        nx += grainFine * nPerturb;
        ny += hashNoise2D(x + 19, y - 37) * nPerturb;

        const nLen = Math.hypot(nx, ny, nz);
        nx /= nLen;
        ny /= nLen;
        nz /= nLen;

        const ndlKey = nx * lx + ny * ly + nz * lz;
        const wrapKey = clamp((ndlKey + 0.68) / 1.68, 0, 1);
        const ndlFill = Math.max(0, nx * fx + ny * fy + nz * fz);
        const ndlBounce = Math.max(0, nx * bx + ny * by + nz * bz);

        const macroGrad = clamp(1.0 - (qx * 0.46 + qy * 0.54) / 1050, 0.925, 1.045);

        let diffuse: number;
        if (isDark) {
          diffuse = (0.36 + 0.58 * wrapKey + 0.24 * ndlFill + bounceStrength * ndlBounce) * macroGrad;
        } else {
          diffuse = (0.52 + 0.36 * wrapKey + 0.16 * ndlFill + bounceStrength * ndlBounce) * macroGrad;
        }

        const ndh = Math.max(0, nx * hvx + ny * hvy + nz * hvz);
        const spec = Math.pow(ndh, specPower) * specStrength;
        const fresnel = Math.pow(1.0 - clamp(nz, 0, 1), 3.2) * (isDark ? 0.09 : 0.035);

        const grainAmp = (isDark ? 2.6 : 2.2) * (1.0 - cavityBlend);
        const gDelta = grain * grainAmp;

        const specAdd = (spec + fresnel) * (isDark ? 155 : 235);
        const surfR = clamp(albedoR * diffuse * aoFactor + specAdd + gDelta, 0, 255);
        const surfG = clamp(albedoG * diffuse * aoFactor + specAdd + gDelta, 0, 255);
        const surfB = clamp(albedoB * diffuse * aoFactor + specAdd * (isDark ? 1.12 : 1.0) + gDelta, 0, 255);

        outR = mix(surfR, cavR, cavityBlend);
        outG = mix(surfG, cavG, cavityBlend);
        outB = mix(surfB, cavB, cavityBlend);
      }

      // 将底座本体以 Porter-Duff source-over 精确合成于外围投影之上
      const finalA = bodyCov + shadowAlpha * (1.0 - bodyCov);
      if (finalA > 0.002) {
        const invA = 1.0 / finalA;
        data[idx] = Math.round((outR * bodyCov + shadowR * shadowAlpha * (1.0 - bodyCov)) * invA);
        data[idx + 1] = Math.round((outG * bodyCov + shadowG * shadowAlpha * (1.0 - bodyCov)) * invA);
        data[idx + 2] = Math.round((outB * bodyCov + shadowB * shadowAlpha * (1.0 - bodyCov)) * invA);
        data[idx + 3] = Math.round(clamp(finalA, 0, 1) * 255);
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);
}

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

/**
 * 渲染 4× 超采样 (224×224) 精密 CNC 轴承组件：
 * - ctxBase：底座沉孔黑缝 + 阳极铝倒角法兰环 + 底座方向柔光投影（位于唱臂管下方 z-0）
 * - ctxCap：独立悬浮旋压拉丝铝轴帽 + 3D 圆柱侧壁 + 紧致月牙投影 + 径向双蝶翼金属光泽（位于唱臂管上方 z-20）
 */
export function renderBearingAssetsToContexts(
  theme: TurntableTheme,
  ctxBase: Canvas2DContextLike | null,
  ctxCap: Canvas2DContextLike | null
): void {
  const isDark = theme === "dark";
  const size = BEARING_CANVAS_SIZE;
  const scale = BEARING_RENDER_SCALE;
  const half = BEARING_LOGICAL_SIZE * 0.5; // 30px

  const rOuter = 15.0; // 外径 30px（精准复刻 bearing.png 宽舒大气的阳极铝法兰比例）
  const rCap = 9.5; // 旋压铝帽外径 19px（与外法兰呈现优雅机械阶差）

  const lx = -Math.SQRT1_2;
  const ly = -Math.SQRT1_2;

  // 1. 下层 CNC 金属法兰底座
  if (ctxBase) {
    const imgData = ctxBase.createImageData(size, size);
    const data = imgData.data;

    for (let y = 0; y < size; y++) {
      const qy = (y + 0.5) / scale - half;
      for (let x = 0; x < size; x++) {
        const qx = (x + 0.5) / scale - half;
        const idx = (y * size + x) * 4;
        const r = Math.hypot(qx, qy);

        // 底座向右下角投射的柔和接地阴影（严格复刻 bearing.png）
        const sr = Math.hypot(qx - 1.7, qy - 2.4);
        const dropShadow =
          sr < rOuter + 6.5
            ? Math.exp(-Math.pow(Math.max(0, sr - (rOuter - 0.4)) / 2.9, 1.75)) *
              (isDark ? 0.64 : 0.28)
            : 0;
        const shR = isDark ? 0 : 28;
        const shG = isDark ? 2 : 31;
        const shB = isDark ? 6 : 36;

        if (r > rOuter + 0.6) {
          if (dropShadow > 0.002) {
            data[idx] = shR;
            data[idx + 1] = shG;
            data[idx + 2] = shB;
            data[idx + 3] = Math.round(dropShadow * 255);
          }
          continue;
        }

        const cov = smoothstep(rOuter + 0.42, rOuter - 0.22, r);
        const invR = r > 1e-4 ? 1.0 / r : 0;
        const rx = qx * invR;
        const ry = qy * invR;
        const dirLight = rx * lx + ry * ly;
        const theta = Math.atan2(qy, qx);

        // 外缘刀锋级超细机加工黑缝（0.6px 精致锐线，绝不粗笨）
        const seamMask = smoothstep(rOuter - 0.78, rOuter - 0.22, r);
        // 紧贴黑缝内侧的细腻亮倒角
        const innerRimGlint = Math.exp(-Math.pow((r - (rOuter - 1.05)) / 0.42, 2));

        let dAng1 = Math.abs(theta - (-130 * Math.PI) / 180);
        if (dAng1 > Math.PI) dAng1 = Math.PI * 2 - dAng1;
        let dAng2 = Math.abs(theta - (50 * Math.PI) / 180);
        if (dAng2 > Math.PI) dAng2 = Math.PI * 2 - dAng2;
        const aniso = Math.pow(Math.max(0, Math.cos(Math.min(dAng1, dAng2))), 2.4);

        const microBrush =
          0.5 * Math.sin(r * 16.0) + 0.5 * hashNoise2D(Math.round(theta * 42), Math.round(r * 2));

        let lum: number;
        if (isDark) {
          lum =
            60 +
            dirLight * 26 +
            aniso * 28 +
            innerRimGlint * (18 + Math.max(0, dirLight) * 34) +
            microBrush * 2.5;
          lum = mix(lum, 10 + Math.max(0, dirLight) * 8, seamMask * 0.90);
        } else {
          lum =
            194 +
            dirLight * 32 +
            aniso * 18 +
            innerRimGlint * (12 + Math.max(0, dirLight) * 26) +
            microBrush * 2.0;
          lum = mix(lum, 68 + Math.max(0, dirLight) * 26, seamMask * 0.90);
        }

        const innerWell = 1.0 - smoothstep(rCap - 1.0, rCap + 2.0, r);
        lum *= 1.0 - innerWell * (isDark ? 0.28 : 0.14);

        const outR = clamp(lum * (isDark ? 0.94 : 0.995), 0, 255);
        const outG = clamp(lum * (isDark ? 0.98 : 1.0), 0, 255);
        const outB = clamp(lum * (isDark ? 1.06 : 1.015), 0, 255);

        const finalA = cov + dropShadow * (1.0 - cov);
        if (finalA > 0.002) {
          const invA = 1.0 / finalA;
          data[idx] = Math.round((outR * cov + shR * dropShadow * (1.0 - cov)) * invA);
          data[idx + 1] = Math.round((outG * cov + shG * dropShadow * (1.0 - cov)) * invA);
          data[idx + 2] = Math.round((outB * cov + shB * dropShadow * (1.0 - cov)) * invA);
          data[idx + 3] = Math.round(clamp(finalA, 0, 1) * 255);
        }
      }
    }

    ctxBase.putImageData(imgData, 0, 0);
  }

  // 2. 上层 CNC 旋压拉丝铝圆帽（位于唱臂管之上）
  if (ctxCap) {
    const imgData = ctxCap.createImageData(size, size);
    const data = imgData.data;

    for (let y = 0; y < size; y++) {
      const qy = (y + 0.5) / scale - half;
      for (let x = 0; x < size; x++) {
        const qx = (x + 0.5) / scale - half;
        const idx = (y * size + x) * 4;
        const r = Math.hypot(qx, qy);

        // 旋压帽向右下投射在法兰环与臂管出口处的紧致立体月牙影
        const sr = Math.hypot(qx - 1.35, qy - 1.65);
        const capShadow =
          sr < rCap + 4.2
            ? Math.exp(-Math.pow(Math.max(0, sr - (rCap - 0.3)) / 1.55, 1.8)) *
              (isDark ? 0.78 : 0.52)
            : 0;
        const shR = isDark ? 0 : 18;
        const shG = isDark ? 2 : 20;
        const shB = isDark ? 6 : 24;

        if (r > rCap + 0.55) {
          if (capShadow > 0.002) {
            data[idx] = shR;
            data[idx + 1] = shG;
            data[idx + 2] = shB;
            data[idx + 3] = Math.round(capShadow * 255);
          }
          continue;
        }

        const cov = smoothstep(rCap + 0.4, rCap - 0.25, r);
        const invR = r > 1e-4 ? 1.0 / r : 0;
        const rx = qx * invR;
        const ry = qy * invR;
        const dirLight = rx * lx + ry * ly;
        const theta = Math.atan2(qy, qx);

        // 真实径向拉丝铝双蝶翼各向异性高光（精准复刻 bearing.png：-135° 与 +45° 银白光翼）
        let d1 = Math.abs(theta - (-135 * Math.PI) / 180);
        if (d1 > Math.PI) d1 = Math.PI * 2 - d1;
        let d2 = Math.abs(theta - (45 * Math.PI) / 180);
        if (d2 > Math.PI) d2 = Math.PI * 2 - d2;
        const delta = Math.min(d1, d2);

        // 平滑双叶光锥 + 锐利中心高光峰
        const lobeBroad = Math.pow(Math.max(0, Math.cos(delta)), 1.9);
        const lobeSharp = Math.pow(Math.max(0, Math.cos(delta)), 6.5);
        const bowtie = lobeBroad * 0.68 + lobeSharp * 0.32;

        // 沿角度方向的高频细密径向金属拉丝纹理（从圆心自然发散）
        const angBucket = theta * 72.0;
        const i0 = Math.floor(angBucket);
        const f = angBucket - i0;
        const streak = mix(hashNoise2D(i0, 17), hashNoise2D(i0 + 1, 17), f * f * (3 - 2 * f));
        const fineGrain = hashNoise2D(x, y) * 0.35;
        // 中心 1.2px 处自然收敛，消除任何锯齿噪点（无丑陋凸起螺钉点！）
        const centerSmooth = smoothstep(0.0, 1.6, r);
        const brushedMetal = (streak * 0.78 + fineGrain * 0.22) * centerSmooth;

        // 顶部钻石切边外倒角（r ∈ [rCap - 1.15, rCap]）
        const isWall = smoothstep(rCap - 1.15, rCap - 0.25, r);
        const topChamfer = Math.exp(-Math.pow((r - (rCap - 0.95)) / 0.36, 2));

        let lum: number;
        if (isDark) {
          lum = 44 + bowtie * 98 + dirLight * 16 + brushedMetal * 9.5;
          // 顶部左上钻石高光细边
          lum += topChamfer * (18 + Math.max(0, dirLight) * 62);
          // 圆柱垂直侧壁（左上受光、右下深暗）
          const wallLum = 42 + dirLight * 36;
          lum = mix(lum, wallLum, isWall * 0.85);
        } else {
          lum = 152 + bowtie * 88 + dirLight * 18 + brushedMetal * 8.5;
          // 中心极细柔和光学汇聚点（天然旋压铝顶点）
          const apexGlow = (1.0 - smoothstep(0.0, 1.25, r)) * 14;
          lum += apexGlow;
          // 左上锋利钻石倒角白亮边 + 右下暗切边
          lum += topChamfer * (12 + Math.max(0, dirLight) * 46 - Math.max(0, -dirLight) * 28);
          const wallLum = 150 + dirLight * 74;
          lum = mix(lum, wallLum, isWall * 0.88);
        }

        const outR = clamp(lum * (isDark ? 0.93 : 0.992), 0, 255);
        const outG = clamp(lum * (isDark ? 0.98 : 0.996), 0, 255);
        const outB = clamp(lum * (isDark ? 1.07 : 1.01), 0, 255);

        const finalA = cov + capShadow * (1.0 - cov);
        if (finalA > 0.002) {
          const invA = 1.0 / finalA;
          data[idx] = Math.round((outR * cov + shR * capShadow * (1.0 - cov)) * invA);
          data[idx + 1] = Math.round((outG * cov + shG * capShadow * (1.0 - cov)) * invA);
          data[idx + 2] = Math.round((outB * cov + shB * capShadow * (1.0 - cov)) * invA);
          data[idx + 3] = Math.round(clamp(finalA, 0, 1) * 255);
        }
      }
    }

    ctxCap.putImageData(imgData, 0, 0);
  }
}

/** 液态高反差抛光铬/不锈钢圆柱管沿横截面法向 u ∈ [-1, 1] 的棚拍环境反射查找 */
function sampleChromeTubeColor(u: number, isDark: boolean): [number, number, number] {
  const stops: Array<[number, [number, number, number]]> = isDark
    ? [
        [-1.0, [48, 54, 65]],
        [-0.70, [132, 142, 158]],
        [-0.36, [242, 247, 253]], // 炽亮棚拍主高光带
        [-0.02, [146, 156, 172]],
        [0.42, [28, 33, 42]], // 深邃环境暗反射核心（金属感灵魂）
        [0.78, [104, 114, 130]], // 右下反弹环境光
        [1.0, [36, 42, 52]],
      ]
    : [
        [-1.0, [74, 77, 83]],
        [-0.72, [186, 190, 196]],
        [-0.35, [255, 255, 255]], // 炽亮纯白液态铬主高光带
        [-0.02, [202, 206, 212]],
        [0.42, [54, 58, 64]], // 深石墨环境暗带（复刻 headshell.png 强烈金属质感）
        [0.78, [168, 172, 178]], // 右下棚拍柔反光
        [1.0, [68, 72, 78]],
      ];

  const t = clamp(u, -1, 1);
  for (let i = 0; i < stops.length - 1; i++) {
    const [u0, c0] = stops[i];
    const [u1, c1] = stops[i + 1];
    if (t <= u1) {
      const k = (t - u0) / (u1 - u0);
      // 平滑 Hermite 插值消除金属反射带折痕
      const ks = k * k * (3 - 2 * k);
      return [mix(c0[0], c1[0], ks), mix(c0[1], c1[1], ks), mix(c0[2], c1[2], ks)];
    }
  }
  return stops[stops.length - 1][1];
}

function drawRoundedRectPath(
  ctx: Canvas2DContextLike,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

/** 圆角矩形有符号距离函数（中心在 (cx, cy)，半宽高 hw, hh，圆角 r） */
function sdRoundedBox(
  px: number,
  py: number,
  cx: number,
  cy: number,
  hw: number,
  hh: number,
  r: number
): number {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/**
 * 渲染 4× 液态铬唱臂管 + 4× 像素级 CNC 拉丝铝唱头与扁平指托 + 2× 双高度物理阴影。
 * 几何标定于 248×248 坐标系（轴心 217.5, 30.5），停靠位严格对齐休止支架 (240.22, 148.30)。
 */
export function renderTonearmAssetsToContexts(
  theme: TurntableTheme,
  ctxM: Canvas2DContextLike | null,
  ctxS: Canvas2DContextLike | null,
  ctxC: Canvas2DContextLike | null
): void {
  const isDark = theme === "dark";

  const px = BEARING_CENTER_X;
  const py = BEARING_CENTER_Y;
  // 弯肘切点与停靠支架 (240.22, 148.30) 在 PARK = -19.1° 下严格联动标定，保证停靠位臂管与支架零偏移
  const ax = 207.35;
  const ay = 133.87;
  const len1 = Math.hypot(ax - px, ay - py);
  const u1x = (ax - px) / len1;
  const u1y = (ay - py) / len1;
  const n1x = u1y;
  const n1y = -u1x;

  const rArc = 26.0;
  const ox = ax - rArc * n1x;
  const oy = ay - rArc * n1y;
  const thetaA = Math.atan2(ay - oy, ax - ox);
  const thetaB = (39.0 * Math.PI) / 180;

  const bx = ox + rArc * Math.cos(thetaB);
  const by = oy + rArc * Math.sin(thetaB);
  const u2x = -Math.sin(thetaB);
  const u2y = Math.cos(thetaB);
  const n2x = u2y;
  const n2y = -u2x;

  // 唱头尾端中心 (hx, hy)，沿 u2 向前延伸 30.2px 精密修长 CNC 矩形棱柱唱头
  const len2 = 11.2;
  const hx = bx + len2 * u2x;
  const hy = by + len2 * u2y;

  const hsW = 9.6; // 宽度（与 headshell.png 精密吻合）
  const hsHalfW = hsW * 0.5;
  const hsLen = 30.2; // 修长精炼比例（约 1:3.15，还原 headshell.png 工业美学）
  const hsCornerR = 0.48;

  // 纤细扁平 CNC 铝指托（沿唱头右侧垂直伸出）
  const liftYCenter = 18.8;
  const liftHalfThick = 1.05; // 纤细利落的 2.1px 宽度
  const liftLen = 11.8;

  const cosB = Math.cos(thetaB);
  const sinB = Math.sin(thetaB);

  const scaleM = 4;
  const sizeM = TONEARM_METAL_SIZE;

  if (ctxM) {
    const imgData = ctxM.createImageData(sizeM, sizeM);
    const data = imgData.data;

    const rTube = 2.28;
    // 覆盖整条唱臂、唱头与指托的紧密包围盒
    const xStart = Math.max(0, Math.floor(160 * scaleM));
    const xEnd = Math.min(sizeM, Math.ceil(228 * scaleM));
    const yStart = Math.max(0, Math.floor(20 * scaleM));
    const yEnd = Math.min(sizeM, Math.ceil(202 * scaleM));

    // 将像素合并写入 data 的辅助函数（常规 Alpha Source-Over）
    const blendPixel = (idx: number, r: number, g: number, b: number, a: number) => {
      if (a <= 0.002) return;
      const dstA = data[idx + 3] / 255;
      const outA = a + dstA * (1 - a);
      if (outA <= 0.002) return;
      const inv = 1 / outA;
      data[idx] = Math.round((r * a + data[idx] * dstA * (1 - a)) * inv);
      data[idx + 1] = Math.round((g * a + data[idx + 1] * dstA * (1 - a)) * inv);
      data[idx + 2] = Math.round((b * a + data[idx + 2] * dstA * (1 - a)) * inv);
      data[idx + 3] = Math.round(clamp(outA, 0, 1) * 255);
    };

    for (let y = yStart; y < yEnd; y++) {
      const qy = (y + 0.5) / scaleM;
      for (let x = xStart; x < xEnd; x++) {
        const qx = (x + 0.5) / scaleM;
        const idx = (y * sizeM + x) * 4;

        // 1. 解析液态铬圆柱臂管
        let bestAbs = 1e9;
        let bestSigned = 0;
        let onElbow = 0;

        const t1 = (qx - px) * u1x + (qy - py) * u1y;
        if (t1 >= -1.0 && t1 <= len1 + 0.05) {
          const s1 = (qx - px) * n1x + (qy - py) * n1y;
          const dist = t1 < 0 ? Math.hypot(qx - px, qy - py) : Math.abs(s1);
          if (dist < bestAbs) {
            bestAbs = dist;
            bestSigned = s1;
          }
        }

        const ang = Math.atan2(qy - oy, qx - ox);
        if (ang >= thetaA - 0.03 && ang <= thetaB + 0.03) {
          const sArc = Math.hypot(qx - ox, qy - oy) - rArc;
          const absArc = Math.abs(sArc);
          if (absArc < bestAbs) {
            bestAbs = absArc;
            bestSigned = sArc;
            onElbow = Math.sin(clamp((ang - thetaA) / (thetaB - thetaA), 0, 1) * Math.PI);
          }
        }

        const t2 = (qx - bx) * u2x + (qy - by) * u2y;
        if (t2 >= -0.05 && t2 <= len2 + 2.5) {
          const s2 = (qx - bx) * n2x + (qy - by) * n2y;
          const abs2 = Math.abs(s2);
          if (abs2 < bestAbs) {
            bestAbs = abs2;
            bestSigned = s2;
          }
        }

        if (bestAbs <= rTube + 0.45) {
          const u = clamp(bestSigned / rTube, -1, 1);
          const alpha = smoothstep(rTube + 0.42, rTube - 0.16, bestAbs);
          let [rCol, gCol, bCol] = sampleChromeTubeColor(u, isDark);

          // 弯肘处轻柔补光（模拟曲线面迎向顶部棚拍灯的流动光泽）
          if (onElbow > 0.01) {
            const elbowBoost = onElbow * (isDark ? 14 : 10) * Math.max(0, 1.0 - Math.abs(u + 0.2));
            rCol = clamp(rCol + elbowBoost, 0, 255);
            gCol = clamp(gCol + elbowBoost, 0, 255);
            bCol = clamp(bCol + elbowBoost * 1.04, 0, 255);
          }

          // 臂管插进唱头尾部的细微机械连接暗颈
          if (t2 > len2 - 1.6 && t2 < len2 + 2.0) {
            const collarOcc = smoothstep(len2 - 1.6, len2 + 0.2, t2) * 0.42;
            rCol *= 1.0 - collarOcc;
            gCol *= 1.0 - collarOcc;
            bCol *= 1.0 - collarOcc;
          }

          blendPixel(idx, rCol, gCol, bCol, alpha);
        }

        // 2. 转换到唱头局部坐标系：lx 向右（垂直于唱头），ly 沿唱头向前
        const dxh = qx - hx;
        const dyh = qy - hy;
        const lxh = dxh * cosB + dyh * sinB;
        const lyh = -dxh * sinB + dyh * cosB;

        if (lxh > -8 && lxh < 20 && lyh > -4 && lyh < hsLen + 5) {
          // 2a. 扁平 CNC 机加工铝指托（3D 暗底壁 + 拉丝亮顶面）
          const liftCx = hsHalfW + liftLen * 0.5 - 0.6;
          const liftHw = liftLen * 0.5 + 0.6;
          // 指托 3D 右下厚壁（偏移 +0.65, +0.95）
          const dLiftSide = sdRoundedBox(
            lxh,
            lyh,
            liftCx + 0.45,
            liftYCenter + 0.95,
            liftHw,
            liftHalfThick,
            0.55
          );
          if (dLiftSide < 0.35) {
            const cov = smoothstep(0.32, -0.18, dLiftSide);
            const tAlong = clamp((lxh - hsHalfW) / liftLen, 0, 1);
            const wallLum = isDark ? mix(58, 36, tAlong) : mix(118, 86, tAlong);
            blendPixel(idx, wallLum * 0.97, wallLum * 0.99, wallLum * 1.03, cov);
          }

          // 指托顶面（亮白左上倒角 + 拉丝铝平面）
          const dLiftTop = sdRoundedBox(lxh, lyh, liftCx, liftYCenter, liftHw, liftHalfThick, 0.55);
          if (dLiftTop < 0.35) {
            const cov = smoothstep(0.32, -0.18, dLiftTop);
            const tAlong = clamp((lxh - hsHalfW) / liftLen, 0, 1);
            const tAcross = (lyh - (liftYCenter - liftHalfThick)) / (liftHalfThick * 2); // 0=上沿, 1=下沿
            const brush = hashNoise2D(Math.round(lxh * 2), Math.round(lyh * 16)) * 5.0;
            // 靠近唱头根部略有接触反射亮/暗
            const rootShade = 1.0 - (1.0 - smoothstep(0.0, 0.14, tAlong)) * 0.14;
            let lum: number;
            if (isDark) {
              lum = mix(178, 128, tAlong) * rootShade + (1.0 - tAcross) * 28 + brush;
            } else {
              lum = mix(236, 178, tAlong) * rootShade + (1.0 - tAcross) * 26 - tAcross * 18 + brush;
            }
            // 上沿锋利高光丝
            const topBevel = Math.exp(-Math.pow(tAcross / 0.22, 2));
            lum += topBevel * (isDark ? 36 : 26);
            blendPixel(
              idx,
              clamp(lum * (isDark ? 0.94 : 0.995), 0, 255),
              clamp(lum * (isDark ? 0.98 : 1.0), 0, 255),
              clamp(lum * (isDark ? 1.06 : 1.015), 0, 255),
              cov
            );
          }

          // 2b. 唱头 3D 挤压侧壁与底壁（偏移 +1.25px, +1.45px，赋予金属实体块体厚度）
          const hsCy = hsLen * 0.5;
          const hsHh = hsLen * 0.5;
          const dSide = sdRoundedBox(lxh, lyh, 1.15, hsCy + 1.35, hsHalfW, hsHh, hsCornerR);
          if (dSide < 0.35) {
            const cov = smoothstep(0.32, -0.18, dSide);
            const tY = clamp(lyh / hsLen, 0, 1);
            // 区分右侧壁（略亮）与前底壁（更深）
            const isFrontWall = lyh > hsLen - 0.5 && lxh < hsHalfW - 0.3;
            let lum: number;
            if (isDark) {
              lum = isFrontWall ? 22 : mix(60, 36, tY);
            } else {
              lum = isFrontWall ? 68 : mix(116, 78, tY);
            }
            // 侧壁边缘微暗收口
            const edgeDark = smoothstep(-0.6, 0.0, dSide) * 0.18;
            lum *= 1.0 - edgeDark;
            blendPixel(idx, lum * 0.96, lum * 0.99, lum * 1.04, cov);
          }

          // 2c. 唱头 CNC 拉丝铝顶面（复刻 headshell.png 雕塑级金属切面与纵向细拉丝！）
          const dTop = sdRoundedBox(lxh, lyh, 0.0, hsCy, hsHalfW, hsHh, hsCornerR);
          if (dTop < 0.35) {
            const cov = smoothstep(0.32, -0.18, dTop);
            const uX = clamp((lxh + hsHalfW) / hsW, 0, 1); // 0=左侧(受光), 1=右侧
            const uY = clamp(lyh / hsLen, 0, 1); // 0=后端, 1=前端

            // 沿唱头长度方向的细腻拉丝铝微纹
            const streakIdx = Math.floor((lxh + hsHalfW) * 14.0);
            const streakFrac = (lxh + hsHalfW) * 14.0 - streakIdx;
            const sNoise = mix(
              hashNoise2D(streakIdx, 41),
              hashNoise2D(streakIdx + 1, 41),
              streakFrac * streakFrac * (3 - 2 * streakFrac)
            );
            const microGrain = hashNoise2D(x, y) * 0.35;
            const brush = sNoise * 5.2 + microGrain * 2.5;

            // 柔和棚拍金属斜向明暗扫描（后左亮银 -> 中段缎面银 -> 前右冷银）
            let lum: number;
            if (isDark) {
              lum = 154 - uX * 42 - uY * 30 + Math.sin((uY * 1.15 - uX * 0.4) * Math.PI) * 14 + brush;
            } else {
              lum = 228 - uX * 26 - uY * 22 + Math.sin((uY * 1.15 - uX * 0.35) * Math.PI) * 10 + brush;
            }

            // 左边缘 & 后端边缘：锋利钻石切边纯白高光（headshell.png 立体感的决定性笔触！）
            const leftEdgeDist = lxh + hsHalfW;
            const rearEdgeDist = lyh;
            const rightEdgeDist = hsHalfW - lxh;
            const frontEdgeDist = hsLen - lyh;

            const leftHighlight = Math.exp(-Math.pow((leftEdgeDist - 0.36) / 0.28, 2));
            const rearHighlight = Math.exp(-Math.pow((rearEdgeDist - 0.36) / 0.28, 2));
            const rightBevelDark = Math.exp(-Math.pow((rightEdgeDist - 0.30) / 0.26, 2));
            const frontBevelDark = Math.exp(-Math.pow((frontEdgeDist - 0.30) / 0.26, 2));

            lum += (leftHighlight * 1.0 + rearHighlight * 0.78) * (isDark ? 72 : 52);
            lum -= (rightBevelDark * 0.85 + frontBevelDark * 1.0) * (isDark ? 38 : 42);

            // 最外 0.35px 细微金属收边轮廓，确保叠加在亮银蓝黑胶光锥上依然锋利清晰
            const perimeterRim = smoothstep(-0.45, -0.05, dTop);
            lum *= 1.0 - perimeterRim * (isDark ? 0.14 : 0.10);

            blendPixel(
              idx,
              clamp(lum * (isDark ? 0.94 : 0.992), 0, 255),
              clamp(lum * (isDark ? 0.98 : 0.997), 0, 255),
              clamp(lum * (isDark ? 1.06 : 1.012), 0, 255),
              cov
            );
          }
        }
      }
    }

    ctxM.putImageData(imgData, 0, 0);
  }

  // 3. 2× 悬空投射柔光阴影 + 紧贴接触阴影
  const scaleS = 2;

  if (ctxS) {
    ctxS.save();
    ctxS.scale(scaleS, scaleS);
    ctxS.filter = "blur(3.6px)";

    const shadowStroke = isDark ? "rgba(0, 0, 0, 0.68)" : "rgba(8, 12, 20, 0.42)";
    // 阴影从轴帽下缘 (t1 = 7.5px) 起笔，避免抬臂阴影偏移时从轴帽左上方渗出
    ctxS.beginPath();
    ctxS.moveTo(px + u1x * 7.5, py + u1y * 7.5);
    ctxS.lineTo(ax, ay);
    ctxS.arc(ox, oy, rArc, thetaA, thetaB, false);
    ctxS.lineTo(hx, hy);
    ctxS.strokeStyle = shadowStroke;
    ctxS.lineWidth = 4.6;
    ctxS.lineCap = "round";
    ctxS.lineJoin = "round";
    ctxS.stroke();

    ctxS.translate(hx, hy);
    ctxS.rotate(thetaB);
    ctxS.fillStyle = isDark ? "rgba(0, 0, 0, 0.72)" : "rgba(8, 12, 20, 0.46)";
    drawRoundedRectPath(ctxS, -hsHalfW, -0.5, hsW + 1.2, hsLen + 1.6, 1.0);
    ctxS.fill();

    // 指托投射阴影
    drawRoundedRectPath(
      ctxS,
      hsHalfW - 0.5,
      liftYCenter - liftHalfThick,
      liftLen + 0.8,
      liftHalfThick * 2 + 0.6,
      0.7
    );
    ctxS.fill();

    ctxS.restore();
  }

  if (ctxC) {
    ctxC.save();
    ctxC.scale(scaleS, scaleS);
    ctxC.filter = "blur(0.95px)";
    ctxC.translate(hx, hy);
    ctxC.rotate(thetaB);

    const contactColor = isDark ? "rgba(0, 0, 0, 0.90)" : "rgba(5, 9, 16, 0.84)";
    ctxC.fillStyle = contactColor;
    // 唱头本体紧贴沟槽的深暗锐利投影（复刻 headshell.png 唱头右下边缘贴地阴影）
    drawRoundedRectPath(ctxC, -hsHalfW + 0.5, 0.3, hsW + 0.9, hsLen + 0.9, 0.7);
    ctxC.fill();

    // 指托下方平行的锋利小投影
    ctxC.beginPath();
    drawRoundedRectPath(
      ctxC,
      hsHalfW,
      liftYCenter - liftHalfThick + 0.55,
      liftLen + 0.3,
      liftHalfThick * 2 + 0.1,
      0.5
    );
    ctxC.fill();

    ctxC.restore();
  }
}

/**
 * 渲染 4× 超采样 (144×144) 精密 CNC 唱臂休止支架：
 * 偏心圆柱阳极铝底座（稳坐右下平瓷区，避开转盘凹槽与外倒角）+ 弧面钛灰减震槽 + 双侧钻石切边拉丝铝托颊。
 * 几何严格对齐 PARK = -19.1° 停靠位臂管（中心 240.22, 148.30，切向角 +19.9°）。
 */
export function renderTonearmRestToContext(
  theme: TurntableTheme,
  ctx: Canvas2DContextLike
): void {
  const isDark = theme === "dark";
  const size = REST_CANVAS_SIZE;
  const scale = REST_RENDER_SCALE;
  const half = REST_LOGICAL_SIZE * 0.5; // 18px

  const imgData = ctx.createImageData(size, size);
  const data = imgData.data;

  const ang = (REST_TUBE_ANGLE_DEG * Math.PI) / 180;
  // 沿停靠位臂管切向（左下）与垂直向右外法向（右下）
  const tx = -Math.sin(ang);
  const ty = Math.cos(ang);
  const rxDir = Math.cos(ang);
  const ryDir = Math.sin(ang);

  // 柱座中心微偏外法向 +0.25px，在留出转盘凹槽呼吸间距的同时避免向右探入底座外倒角
  const postOffsetU = 0.25;
  const postWorldX = postOffsetU * rxDir;
  const postWorldY = postOffsetU * ryDir;
  const rPost = 3.85;

  const lx = -Math.SQRT1_2;
  const ly = -Math.SQRT1_2;

  // 双侧 CNC 托颊尺寸（中心槽宽 4.78px，严密承托直径 4.56px 的液态铬臂管，内侧精炼不压白唇）
  const cheekLeftU = -3.30;
  const cheekLeftHw = 0.88;
  const cheekLeftHl = 2.65;
  const cheekRightU = 3.38;
  const cheekRightHw = 0.96;
  const cheekRightHl = 2.80;

  const blendPixel = (idx: number, r: number, g: number, b: number, a: number) => {
    if (a <= 0.002) return;
    const dstA = data[idx + 3] / 255;
    const outA = a + dstA * (1 - a);
    if (outA <= 0.002) return;
    const inv = 1 / outA;
    data[idx] = Math.round((r * a + data[idx] * dstA * (1 - a)) * inv);
    data[idx + 1] = Math.round((g * a + data[idx + 1] * dstA * (1 - a)) * inv);
    data[idx + 2] = Math.round((b * a + data[idx + 2] * dstA * (1 - a)) * inv);
    data[idx + 3] = Math.round(clamp(outA, 0, 1) * 255);
  };

  for (let y = 0; y < size; y++) {
    const qy = (y + 0.5) / scale - half;
    for (let x = 0; x < size; x++) {
      const qx = (x + 0.5) / scale - half;
      const idx = (y * size + x) * 4;

      const u = qx * rxDir + qy * ryDir;
      const v = qx * tx + qy * ty;

      // 1. 柔和定向接地阴影（底座 + 双托颊整体向右下投影）
      const su = (qx - 1.25) * rxDir + (qy - 1.75) * ryDir;
      const sv = (qx - 1.25) * tx + (qy - 1.75) * ty;
      const dShadowPost = Math.hypot(qx - 1.25 - postWorldX, qy - 1.75 - postWorldY) - rPost;
      const dShadowBody = sdRoundedBox(su, sv, 0.05, 0, 4.55, 2.95, 1.15);
      const dShadow = Math.min(dShadowPost, dShadowBody);
      if (dShadow < 5.5) {
        const sAlpha =
          dShadow <= 0
            ? isDark ? 0.56 : 0.28
            : Math.exp(-Math.pow(dShadow / 2.2, 1.65)) * (isDark ? 0.56 : 0.28);
        if (sAlpha > 0.002) {
          blendPixel(idx, isDark ? 0 : 22, isDark ? 2 : 25, isDark ? 6 : 30, sAlpha);
        }
      }

      // 2. 圆形 CNC 阳极铝底柱座（与轴承外法兰同源工艺）
      const pdx = qx - postWorldX;
      const pdy = qy - postWorldY;
      const pr = Math.hypot(pdx, pdy);
      if (pr < rPost + 0.45) {
        const cov = smoothstep(rPost + 0.35, rPost - 0.2, pr);
        const invPr = pr > 1e-4 ? 1 / pr : 0;
        const dirL = (pdx * invPr) * lx + (pdy * invPr) * ly;
        const seam = smoothstep(rPost - 0.62, rPost - 0.16, pr);
        const rimGlint = Math.exp(-Math.pow((pr - (rPost - 0.85)) / 0.34, 2));
        let lum: number;
        if (isDark) {
          lum = 56 + dirL * 24 + rimGlint * (14 + Math.max(0, dirL) * 26);
          lum = mix(lum, 12 + Math.max(0, dirL) * 6, seam * 0.88);
        } else {
          lum = 190 + dirL * 30 + rimGlint * (10 + Math.max(0, dirL) * 22);
          lum = mix(lum, 76 + Math.max(0, dirL) * 24, seam * 0.85);
        }
        blendPixel(
          idx,
          clamp(lum * (isDark ? 0.94 : 0.995), 0, 255),
          clamp(lum * (isDark ? 0.98 : 1.0), 0, 255),
          clamp(lum * (isDark ? 1.06 : 1.015), 0, 255),
          cov
        );
      }

      // 3. 中央 U 型减震承托槽（弧面钛灰阳极金属/硅胶垫，优雅柔和绝不突兀发黑）
      const dChannel = sdRoundedBox(u, v, 0, 0, 3.2, 2.35, 0.75);
      if (dChannel < 0.35) {
        const cov = smoothstep(0.3, -0.18, dChannel);
        const uNorm = clamp(u / 2.5, -1, 1); // -1 左侧背光凹壁, +1 右侧迎光凹壁
        const concave = 1.0 - uNorm * uNorm;
        const microG = hashNoise2D(x, y) * 2.2;
        let lum: number;
        if (isDark) {
          lum = 22 + uNorm * 11 - concave * 8 + microG;
        } else {
          lum = 112 + uNorm * 24 - concave * 28 + microG;
        }
        // 上下槽口极细微亮倒角
        const capFade = smoothstep(1.8, 2.35, Math.abs(v));
        lum += capFade * (isDark ? 12 : 16);
        blendPixel(
          idx,
          clamp(lum * 0.96, 0, 255),
          clamp(lum * 0.99, 0, 255),
          clamp(lum * 1.04, 0, 255),
          cov
        );
      }

      // 4. 双侧 CNC 拉丝铝托颊（3D 暗侧壁 + 亮白钻石倒角顶面）
      const renderCheek = (cu: number, hw: number, hl: number, cornerR: number) => {
        // 3D 右下挤压侧壁
        const suWall = (qx - 0.5) * rxDir + (qy - 0.65) * ryDir;
        const svWall = (qx - 0.5) * tx + (qy - 0.65) * ty;
        const dWall = sdRoundedBox(suWall, svWall, cu, 0, hw, hl, cornerR);
        if (dWall < 0.3) {
          const cov = smoothstep(0.28, -0.16, dWall);
          const lum = isDark ? 34 : 106;
          blendPixel(idx, lum * 0.96, lum * 0.99, lum * 1.04, cov);
        }

        // 拉丝铝顶面
        const dTop = sdRoundedBox(u, v, cu, 0, hw, hl, cornerR);
        if (dTop < 0.3) {
          const cov = smoothstep(0.28, -0.16, dTop);
          const localU = clamp((u - (cu - hw)) / (hw * 2), 0, 1); // 0=左受光, 1=右
          const localV = clamp((v + hl) / (hl * 2), 0, 1); // 0=上受光, 1=下
          const brush = hashNoise2D(Math.round(u * 12), Math.round(v * 3)) * 3.5;

          let lum: number;
          if (isDark) {
            lum = 136 - localU * 44 - localV * 28 + brush;
          } else {
            lum = 232 - localU * 30 - localV * 24 + brush;
          }

          // 左上锋利钻石高光丝 + 右下立体收边
          const topLeftGlow =
            Math.exp(-Math.pow((localU - 0.16) / 0.16, 2)) * 0.75 +
            Math.exp(-Math.pow((localV - 0.12) / 0.14, 2)) * 0.55;
          lum += topLeftGlow * (isDark ? 48 : 34);
          lum -= smoothstep(-0.4, -0.05, dTop) * (isDark ? 18 : 20);

          blendPixel(
            idx,
            clamp(lum * (isDark ? 0.94 : 0.992), 0, 255),
            clamp(lum * (isDark ? 0.98 : 0.997), 0, 255),
            clamp(lum * (isDark ? 1.06 : 1.012), 0, 255),
            cov
          );
        }
      };

      renderCheek(cheekLeftU, cheekLeftHw, cheekLeftHl, 0.72);
      renderCheek(cheekRightU, cheekRightHw, cheekRightHl, 0.78);
    }
  }

  ctx.putImageData(imgData, 0, 0);
}
