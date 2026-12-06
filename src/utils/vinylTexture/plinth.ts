import {
  Canvas2DContextLike,
  DECK_SIZE,
  PLINTH_CANVAS_SIZE,
  PLINTH_LOGICAL_SIZE,
  PLINTH_RENDER_SCALE,
  TurntableTheme,
  clamp,
  hashNoise2D,
  mix,
  smoothstep,
  valueNoise2D,
} from "./shared";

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
