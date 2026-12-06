import {
  BEARING_CANVAS_SIZE,
  BEARING_LOGICAL_SIZE,
  BEARING_RENDER_SCALE,
  Canvas2DContextLike,
  TurntableTheme,
  clamp,
  hashNoise2D,
  mix,
  smoothstep,
} from "./shared";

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
