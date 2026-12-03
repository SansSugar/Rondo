/**
 * 程序化高分辨率拟真唱机表面资产生成器
 * 包含：3× 超采样各向异性黑胶表面、轻量旋转微纹理，以及 4× 解析圆柱唱臂贴图。
 * 全部按主题做模块级懒加载单例缓存，零逐帧 CPU 开销。
 */

export type TurntableTheme = "light" | "dark";

export interface TonearmAssetPair {
  metalUrl: string;
  shadowUrl: string;
  contactShadowUrl: string;
}

let cachedSurfaceDataUrl: string | null = null;
let cachedMicroSpinDataUrl: string | null = null;
const cachedTonearmAssets: Partial<Record<TurntableTheme, TonearmAssetPair>> = {};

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

/** 分段色彩映射：漆黑 -> 冷钢蓝 -> 冰银蓝 -> 柔银高光 */
function sampleVinylColor(intensity: number): [number, number, number] {
  const t = clamp(intensity, 0, 1);
  if (t <= 0.45) {
    const k = t / 0.45;
    return [
      mix(5, 74, k),
      mix(6, 104, k),
      mix(9, 138, k),
    ];
  }
  if (t <= 0.80) {
    const k = (t - 0.45) / 0.35;
    return [
      mix(74, 172, k),
      mix(104, 198, k),
      mix(138, 224, k),
    ];
  }
  const k = (t - 0.80) / 0.20;
  return [
    mix(172, 224, k),
    mix(198, 236, k),
    mix(224, 248, k),
  ];
}

/** 构造 624px 半径向 0.5px 精度的 1D 沟槽轮廓与区域掩码查找表 */
function buildRadialGrooveLut(radiusPx: number): {
  grooveLut: Float32Array;
  baseModLut: Float32Array;
  zoneMaskLut: Float32Array;
  specularGainLut: Float32Array;
} {
  // 步长 0.5px，长度足够覆盖角点及抗锯齿边界
  const len = Math.ceil(radiusPx * 2) + 8;
  const grooveLut = new Float32Array(len);
  const baseModLut = new Float32Array(len);
  const zoneMaskLut = new Float32Array(len);
  const specularGainLut = new Float32Array(len);

  const trackSeparators = [0.818, 0.682, 0.558];
  const sepHalfWidth = 0.0062;

  for (let i = 0; i < len; i++) {
    const r = i * 0.5;
    const rn = r / radiusPx;

    // 默认参数
    let grooveVal = 0.5;
    let baseMod = 1.0;
    let zoneType = 1.0; // 0: 中心/死蜡, 1: 沟槽区, 2: 外引入, 3: 倒角唇边
    let specGain = 1.0;

    if (rn < 0.365) {
      // 76px 中心盘标下方漆黑底
      zoneType = 0.0;
      grooveVal = 0.0;
      baseMod = 0.0;
      specGain = 0.08;
    } else if (rn < 0.452) {
      // 死蜡滑出区 (Dead Wax)：漆黑光面颈圈 + 极细滑出微线
      zoneType = 0.0;
      grooveVal = 0.48;
      // 0.415 处极微弱的滑出线
      const leadOutDist = Math.abs(rn - 0.415);
      const leadOutRing = leadOutDist < 0.003 ? 1 - smoothstep(0, 0.003, leadOutDist) : 0;
      // 靠内缘和沟槽边界略微过渡
      const outerEdge = smoothstep(0.440, 0.452, rn);
      baseMod = mix(0.88, 0.94, outerEdge) - leadOutRing * 0.14;
      specGain = 0.42 + leadOutRing * 0.12;
    } else if (rn < 0.942) {
      // 密排音频微沟槽区 (Lead-in 内侧至 Dead Wax 外侧)
      zoneType = 1.0;

      // 多频确定性包络：还原真实黑胶不同乐段声波疏密变化
      const macroEnv =
        0.5 +
        0.24 * Math.sin(r * 0.085) +
        0.16 * Math.sin(r * 0.21 + 1.3) +
        0.10 * Math.cos(r * 0.43 + 0.4);

      // 主高频细沟槽（在 624px 下周期约 3.1px，即 1× 约 1px 丝滑微纹）
      const phaseJitter = 0.35 * Math.sin(r * 0.17);
      const primaryWave = 0.5 + 0.5 * Math.sin((r / 3.05) * Math.PI * 2 + phaseJitter);
      // 轻微次级谐波增加槽壁锐度
      const fineRipple = 0.5 + 0.5 * Math.sin((r / 1.52) * Math.PI * 2 + 0.8);
      const rawGroove = primaryWave * 0.82 + fineRipple * 0.18;

      // 3 条音轨分隔带平滑压暗并抚平沟槽调制
      let sepFactor = 0.0;
      for (const sepRn of trackSeparators) {
        const d = Math.abs(rn - sepRn);
        if (d < sepHalfWidth) {
          const s = 1 - smoothstep(sepHalfWidth * 0.28, sepHalfWidth, d);
          if (s > sepFactor) sepFactor = s;
        }
      }

      // 沟槽区起止平缓过渡
      const innerFade = smoothstep(0.452, 0.464, rn);
      const outerFade = 1 - smoothstep(0.934, 0.942, rn);
      const edgeEnv = innerFade * outerFade;

      const amplitude = (0.65 + 0.35 * macroEnv) * (1 - sepFactor * 0.88) * edgeEnv;
      grooveVal = mix(0.32, rawGroove, amplitude);
      baseMod = (0.86 + 0.18 * macroEnv) * (1 - sepFactor * 0.42);
      specGain = 1.0 - sepFactor * 0.48;
    } else if (rn < 0.962) {
      // 外引入光滑区 (Lead-in)
      zoneType = 2.0;
      const grooveRidge = Math.abs(rn - 0.952) < 0.0022 ? 0.22 : 0;
      grooveVal = 0.5 + grooveRidge;
      baseMod = 0.92;
      specGain = 0.52 + grooveRidge * 0.6;
    } else {
      // 外沿倒角唇边 (rn ∈ [0.962, 1.0])
      zoneType = 3.0;
      grooveVal = 0.65;
      baseMod = 1.0;
      specGain = 0.72;
    }

    grooveLut[i] = grooveVal;
    baseModLut[i] = baseMod;
    zoneMaskLut[i] = zoneType;
    specularGainLut[i] = specGain;
  }

  return { grooveLut, baseModLut, zoneMaskLut, specularGainLut };
}

/**
 * 生成 624×624（3× 超采样）静止物理 BRDF 各向异性黑胶表面纹理 PNG DataURL
 */
export function getVinylSurfaceDataUrl(): string {
  if (cachedSurfaceDataUrl) return cachedSurfaceDataUrl;

  const size = 624;
  const cx = size / 2;
  const cy = size / 2;
  const radius = size / 2;

  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";

  const imgData = ctx.createImageData(size, size);
  const data = imgData.data;

  const { grooveLut, baseModLut, zoneMaskLut, specularGainLut } =
    buildRadialGrooveLut(radius);

  // 高光双主轴角：左上 10:30 (-132°) 与右下 4:30 (+48°)
  const axisTopLeft = (-132 * Math.PI) / 180;
  const axisBottomRight = (48 * Math.PI) / 180;
  // 左上主光方向单位向量 (-0.7071, -0.7071) 用于外沿倒角受光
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

      // 亚像素抗锯齿外边界 (最后 1.6px 平滑透明过渡)
      const alphaEdge = r > radius - 1.6 ? smoothstep(radius, radius - 1.6, r) : 1;
      const rn = r / radius;

      // 查找径向物理参数（线性插值消除离散环阶）
      const lutPos = r * 2;
      const lutIdx0 = Math.min(Math.floor(lutPos), grooveLut.length - 2);
      const frac = lutPos - lutIdx0;

      const grooveVal = mix(grooveLut[lutIdx0], grooveLut[lutIdx0 + 1], frac);
      const baseMod = mix(baseModLut[lutIdx0], baseModLut[lutIdx0 + 1], frac);
      const zoneType = zoneMaskLut[lutIdx0];
      const specGain = mix(specularGainLut[lutIdx0], specularGainLut[lutIdx0 + 1], frac);

      // 计算角度与双高光轴夹角
      const theta = Math.atan2(dy, dx);
      let d1 = Math.abs(theta - axisTopLeft);
      if (d1 > Math.PI) d1 = Math.PI * 2 - d1;
      let d2 = Math.abs(theta - axisBottomRight);
      if (d2 > Math.PI) d2 = Math.PI * 2 - d2;

      const isTopLeftSide = d1 <= d2;
      const delta = isTopLeftSide ? d1 : d2;
      // 左上主光略强，右下对向反射微弱收敛但依然凌厉
      const sideWeight = isTopLeftSide ? 1.0 : 0.88;

      const cosDelta = Math.max(0, Math.cos(delta));
      // 宽域冷钢蓝天光瓣 + 锐利银白镜面核心瓣
      const broad = Math.pow(cosDelta, 4.2);
      const sharp = Math.pow(cosDelta, 18.0);
      // 微弱二次旁瓣增强弧面金属质感过渡
      const secondaryRibbon = Math.pow(Math.max(0, Math.cos((delta - 0.24) * 1.4)), 22.0) * 0.06;

      let intensity = 0;

      if (zoneType === 3.0) {
        // 外沿平滑倒角唇边：法线点积左上光 + 弓形曲率剖面
        const invR = r > 0.001 ? 1 / r : 0;
        const nx = dx * invR;
        const ny = dy * invR;
        const rimDot = nx * lightDirX + ny * lightDirY;
        const bevelProfile = Math.sin(clamp((rn - 0.962) / 0.038, 0, 1) * Math.PI);
        const outerDarken = smoothstep(0.992, 1.0, rn);

        // 左上倒角承接锐利银灰高光，右下极微弱背光收亮，暗象限沉入漆黑
        const rimHighlight = Math.max(0, rimDot) * 0.62 + Math.max(0, -rimDot) * 0.16;
        const anisoRim = (broad * 0.22 + sharp * 0.30) * sideWeight;
        intensity = (rimHighlight * bevelProfile + anisoRim * bevelProfile) * (1 - outerDarken * 0.72);
      } else if (zoneType === 0.0 && rn < 0.365) {
        // 盘标下方保持纯正深黑
        intensity = 0.02;
      } else {
        // 音频沟槽区 / 死蜡区 / 引入区
        const radialEnvelope = 0.88 + 0.14 * Math.sin(clamp((rn - 0.38) / 0.58, 0, 1) * Math.PI);
        const rawLight = (broad * 0.56 + sharp * 0.58 + secondaryRibbon) * sideWeight * radialEnvelope * specGain;

        // 沟槽亮暗调制：丝缎微槽承接冰银蓝高光而不生硬过白
        const grooveMod = zoneType === 1.0
          ? (0.62 + 0.44 * grooveVal) * baseMod
          : baseMod;

        // 极微弱底层暗面沟纹轮廓（即使在 1:30 / 7:30 暗象限也保留微弱层次而不发灰）
        const ambientGroove = zoneType === 1.0 ? grooveVal * 0.018 * baseMod : 0;
        intensity = rawLight * grooveMod + ambientGroove;
      }

      const [rCol, gCol, bCol] = sampleVinylColor(intensity);
      data[idx] = Math.round(rCol);
      data[idx + 1] = Math.round(gCol);
      data[idx + 2] = Math.round(bCol);
      data[idx + 3] = Math.round(alphaEdge * 255);
    }
  }

  ctx.putImageData(imgData, 0, 0);
  cachedSurfaceDataUrl = canvas.toDataURL("image/png");
  return cachedSurfaceDataUrl;
}

/**
 * 生成 312×312 轻量透明旋转微纹理 PNG DataURL
 * 仅含极低对比度非对称弧段（覆盖沟槽区 rn ∈ [0.46, 0.94]），使碟片旋转可见而不破坏静止高光
 */
export function getVinylMicroSpinDataUrl(): string {
  if (cachedMicroSpinDataUrl) return cachedMicroSpinDataUrl;

  const size = 312;
  const cx = size / 2;
  const cy = size / 2;
  const radius = size / 2;

  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";

  const arcs: Array<{ rNorm: number; start: number; span: number; alpha: number; width: number }> = [
    { rNorm: 0.89, start: 0.2, span: 1.15, alpha: 0.045, width: 1.2 },
    { rNorm: 0.77, start: 2.35, span: 0.95, alpha: 0.04, width: 1.0 },
    { rNorm: 0.73, start: 4.1, span: 1.35, alpha: 0.035, width: 1.4 },
    { rNorm: 0.62, start: 0.9, span: 1.05, alpha: 0.045, width: 1.1 },
    { rNorm: 0.51, start: 3.4, span: 0.85, alpha: 0.038, width: 1.0 },
    { rNorm: 0.84, start: 5.1, span: 0.75, alpha: 0.032, width: 0.9 },
  ];

  ctx.lineCap = "round";
  for (const arc of arcs) {
    const r = radius * arc.rNorm;
    const grad = ctx.createRadialGradient(cx, cy, r - 2, cx, cy, r + 2);
    grad.addColorStop(0, "rgba(255, 255, 255, 0)");
    grad.addColorStop(0.5, `rgba(220, 235, 252, ${arc.alpha})`);
    grad.addColorStop(1, "rgba(255, 255, 255, 0)");

    ctx.beginPath();
    ctx.arc(cx, cy, r, arc.start, arc.start + arc.span);
    ctx.strokeStyle = grad;
    ctx.lineWidth = arc.width;
    ctx.stroke();
  }

  cachedMicroSpinDataUrl = canvas.toDataURL("image/png");
  return cachedMicroSpinDataUrl;
}

/** 圆柱金属管体沿横截面法向 u ∈ [-1, 1] 的连续色阶查找（对齐参考网页版修长铝金属色阶） */
function sampleTubeMetalColor(u: number, isDark: boolean): [number, number, number] {
  const stops: Array<[number, [number, number, number]]> = isDark
    ? [
        [-1.0, [92, 100, 114]],
        [-0.56, [224, 232, 242]],
        [-0.10, [132, 142, 158]],
        [0.48, [40, 46, 56]],
        [0.84, [84, 93, 108]],
        [1.0, [48, 54, 65]],
      ]
    : [
        [-1.0, [158, 162, 168]],
        [-0.56, [250, 251, 252]],
        [-0.10, [210, 213, 218]],
        [0.48, [100, 104, 110]],
        [0.84, [152, 156, 162]],
        [1.0, [90, 93, 99]],
      ];

  const t = clamp(u, -1, 1);
  for (let i = 0; i < stops.length - 1; i++) {
    const [u0, c0] = stops[i];
    const [u1, c1] = stops[i + 1];
    if (t <= u1) {
      const k = (t - u0) / (u1 - u0);
      return [
        mix(c0[0], c1[0], k),
        mix(c0[1], c1[1], k),
        mix(c0[2], c1[2], k),
      ];
    }
  }
  return stops[stops.length - 1][1];
}

/** 绘制圆角矩形 2D 路径辅助函数 */
function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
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

/**
 * 生成 4× 超采样 (992×992) 解析圆柱法线唱臂金属贴图与 2× (496×496) 柔化投影贴图。
 * 转轴圆心精确锁定 (213, 35)，采用修长 4.1px 视觉管径与精密领块唱头壳。
 */
export function getTonearmAssets(theme: TurntableTheme): TonearmAssetPair {
  const existing = cachedTonearmAssets[theme];
  if (existing) return existing;

  const isDark = theme === "dark";

  // 1× 解析几何定义（转轴 213, 35 -> 直线1 -> G1 圆弧 -> 颈段 -> 唱头接口）
  const px = 213;
  const py = 35;
  const ax = 205;
  const ay = 138;
  const len1 = Math.hypot(ax - px, ay - py);
  const u1x = (ax - px) / len1;
  const u1y = (ay - py) / len1;
  const n1x = u1y;
  const n1y = -u1x;

  const rArc = 28.0;
  const ox = ax - rArc * n1x;
  const oy = ay - rArc * n1y;
  const thetaA = Math.atan2(ay - oy, ax - ox);
  const thetaB = (43.0 * Math.PI) / 180;

  const bx = ox + rArc * Math.cos(thetaB);
  const by = oy + rArc * Math.sin(thetaB);
  const u2x = -Math.sin(thetaB);
  const u2y = Math.cos(thetaB);
  const n2x = u2y;
  const n2y = -u2x;

  const len2 = 22.0;
  const hx = bx + len2 * u2x;
  const hy = by + len2 * u2y;

  // --- 1. 生成 4× (992×992) 金属主体贴图 ---
  const scaleM = 4;
  const sizeM = 248 * scaleM; // 992
  const canvasM = document.createElement("canvas");
  canvasM.width = sizeM;
  canvasM.height = sizeM;
  const ctxM = canvasM.getContext("2d");

  let metalUrl = "";
  if (ctxM) {
    const imgData = ctxM.createImageData(sizeM, sizeM);
    const data = imgData.data;

    const rTube = 2.05;
    const xStart = Math.max(0, Math.floor(168 * scaleM));
    const xEnd = Math.min(sizeM, Math.ceil(222 * scaleM));
    const yStart = Math.max(0, Math.floor(27 * scaleM));
    const yEnd = Math.min(sizeM, Math.ceil(186 * scaleM));

    for (let y = yStart; y < yEnd; y++) {
      const qy = (y + 0.5) / scaleM;
      for (let x = xStart; x < xEnd; x++) {
        const qx = (x + 0.5) / scaleM;

        let bestAbs = 1e9;
        let bestSigned = 0;

        // 候选段 1：P -> A
        const t1 = (qx - px) * u1x + (qy - py) * u1y;
        if (t1 >= -1.5 && t1 <= len1 + 0.05) {
          const s1 = (qx - px) * n1x + (qy - py) * n1y;
          const dist = t1 < 0 ? Math.hypot(qx - px, qy - py) : Math.abs(s1);
          if (dist < bestAbs) {
            bestAbs = dist;
            bestSigned = s1;
          }
        }

        // 候选段 2：G1 圆弧 A -> B
        const ang = Math.atan2(qy - oy, qx - ox);
        if (ang >= thetaA - 0.02 && ang <= thetaB + 0.02) {
          const sArc = Math.hypot(qx - ox, qy - oy) - rArc;
          const absArc = Math.abs(sArc);
          if (absArc < bestAbs) {
            bestAbs = absArc;
            bestSigned = sArc;
          }
        }

        // 候选段 3：颈段 B -> H (略延伸 1.5px 进入领块与唱头壳)
        const t2 = (qx - bx) * u2x + (qy - by) * u2y;
        if (t2 >= -0.05 && t2 <= len2 + 1.5) {
          const s2 = (qx - bx) * n2x + (qy - by) * n2y;
          const abs2 = Math.abs(s2);
          if (abs2 < bestAbs) {
            bestAbs = abs2;
            bestSigned = s2;
          }
        }

        if (bestAbs <= rTube + 0.55) {
          const u = clamp(bestSigned / rTube, -1, 1);
          const alpha = smoothstep(rTube + 0.55, rTube - 0.15, bestAbs);
          const [rCol, gCol, bCol] = sampleTubeMetalColor(u, isDark);
          const idx = (y * sizeM + x) * 4;
          data[idx] = Math.round(rCol);
          data[idx + 1] = Math.round(gCol);
          data[idx + 2] = Math.round(bCol);
          data[idx + 3] = Math.round(alpha * 255);
        }
      }
    }

    ctxM.putImageData(imgData, 0, 0);

    // 4× 矢量抗锯齿绘制精密接驳领块、3D 切面铝唱头壳与金属挑针手柄
    ctxM.save();
    ctxM.scale(scaleM, scaleM);
    ctxM.translate(hx, hy);
    ctxM.rotate(thetaB);

    // 臂管与唱头接口小领块
    drawRoundedRectPath(ctxM, -2.5, -2.6, 5.0, 2.0, 0.55);
    ctxM.fillStyle = isDark ? "#4a5362" : "#b4b8bf";
    ctxM.fill();

    // 右侧与底侧 3D 倒角厚壁阴影面
    const sideGrad = ctxM.createLinearGradient(0, 0, 8, 15);
    if (isDark) {
      sideGrad.addColorStop(0, "#3a4250");
      sideGrad.addColorStop(1, "#1e232c");
    } else {
      sideGrad.addColorStop(0, "#9c9fa6");
      sideGrad.addColorStop(1, "#6b6f76");
    }
    ctxM.beginPath();
    ctxM.moveTo(4.0, -0.4);
    ctxM.lineTo(5.6, 1.0);
    ctxM.lineTo(5.6, 15.0);
    ctxM.quadraticCurveTo(5.6, 15.8, 4.8, 15.8);
    ctxM.lineTo(-3.0, 15.8);
    ctxM.lineTo(-4.4, 14.3);
    ctxM.lineTo(4.0, 14.3);
    ctxM.closePath();
    ctxM.fillStyle = sideGrad;
    ctxM.fill();

    // 顶面拉丝实心铝块
    const topGrad = ctxM.createLinearGradient(-4.6, -1.5, 4.4, 14.2);
    if (isDark) {
      topGrad.addColorStop(0, "#a8b2c4");
      topGrad.addColorStop(0.45, "#747f92");
      topGrad.addColorStop(1, "#444c5b");
    } else {
      topGrad.addColorStop(0, "#f4f5f8");
      topGrad.addColorStop(0.45, "#dcdee3");
      topGrad.addColorStop(1, "#b7bbc2");
    }
    drawRoundedRectPath(ctxM, -4.6, -1.5, 9.0, 15.6, 1.05);
    ctxM.fillStyle = topGrad;
    ctxM.fill();

    // 左上与顶边锐利高光棱线
    ctxM.beginPath();
    ctxM.moveTo(-3.85, 13.0);
    ctxM.lineTo(-3.85, -0.75);
    ctxM.lineTo(3.6, -0.75);
    ctxM.strokeStyle = isDark ? "rgba(241,245,249,0.48)" : "rgba(255,255,255,0.88)";
    ctxM.lineWidth = 0.68;
    ctxM.lineCap = "round";
    ctxM.lineJoin = "round";
    ctxM.stroke();

    // 右下侧双层金属挑针手柄 (Finger Lift)
    ctxM.lineCap = "round";
    ctxM.beginPath();
    ctxM.moveTo(4.5, 11.4);
    ctxM.lineTo(11.8, 14.2);
    ctxM.strokeStyle = isDark ? "#232833" : "#74787f";
    ctxM.lineWidth = 1.9;
    ctxM.stroke();

    ctxM.beginPath();
    ctxM.moveTo(4.5, 10.95);
    ctxM.lineTo(11.8, 13.75);
    ctxM.strokeStyle = isDark ? "#a2adbd" : "#e2e5ea";
    ctxM.lineWidth = 1.25;
    ctxM.stroke();

    ctxM.restore();
    metalUrl = canvasM.toDataURL("image/png");
  }

  // --- 2. 生成 2× (496×496) 柔化投射阴影贴图 ---
  const scaleS = 2;
  const sizeS = 248 * scaleS; // 496
  const canvasS = document.createElement("canvas");
  canvasS.width = sizeS;
  canvasS.height = sizeS;
  const ctxS = canvasS.getContext("2d");

  let shadowUrl = "";
  if (ctxS) {
    ctxS.save();
    ctxS.scale(scaleS, scaleS);
    ctxS.filter = "blur(4.5px)";

    const shadowStroke = isDark ? "rgba(0, 0, 0, 0.56)" : "rgba(12, 16, 24, 0.34)";
    ctxS.beginPath();
    ctxS.moveTo(px, py);
    ctxS.lineTo(ax, ay);
    ctxS.arc(ox, oy, rArc, thetaA, thetaB, false);
    ctxS.lineTo(hx, hy);
    ctxS.strokeStyle = shadowStroke;
    ctxS.lineWidth = 4.3;
    ctxS.lineCap = "round";
    ctxS.lineJoin = "round";
    ctxS.stroke();

    ctxS.translate(hx, hy);
    ctxS.rotate(thetaB);
    ctxS.fillStyle = isDark ? "rgba(0, 0, 0, 0.60)" : "rgba(12, 16, 24, 0.38)";
    drawRoundedRectPath(ctxS, -4.6, -1.5, 10.2, 17.0, 1.2);
    ctxS.fill();

    ctxS.beginPath();
    ctxS.moveTo(4.5, 11.2);
    ctxS.lineTo(11.8, 14.0);
    ctxS.strokeStyle = shadowStroke;
    ctxS.lineWidth = 1.9;
    ctxS.lineCap = "round";
    ctxS.stroke();

    ctxS.restore();
    shadowUrl = canvasS.toDataURL("image/png");
  }

  // --- 3. 生成 2× (496×496) 唱头落针近距接触阴影贴图 (Contact Shadow) ---
  const canvasC = document.createElement("canvas");
  canvasC.width = sizeS;
  canvasC.height = sizeS;
  const ctxC = canvasC.getContext("2d");

  let contactShadowUrl = "";
  if (ctxC) {
    ctxC.save();
    ctxC.scale(scaleS, scaleS);
    ctxC.filter = "blur(1.4px)";
    ctxC.translate(hx, hy);
    ctxC.rotate(thetaB);

    const contactColor = isDark ? "rgba(0, 0, 0, 0.85)" : "rgba(6, 10, 18, 0.72)";
    ctxC.fillStyle = contactColor;
    drawRoundedRectPath(ctxC, -4.3, -0.5, 9.2, 15.2, 1.0);
    ctxC.fill();

    // 唱针压槽点微小接触晕
    ctxC.beginPath();
    ctxC.arc(0, 11.2, 1.6, 0, Math.PI * 2);
    ctxC.fill();

    ctxC.restore();
    contactShadowUrl = canvasC.toDataURL("image/png");
  }

  const pair = { metalUrl, shadowUrl, contactShadowUrl };
  cachedTonearmAssets[theme] = pair;
  return pair;
}
