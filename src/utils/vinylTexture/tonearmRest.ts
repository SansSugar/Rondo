import {
  Canvas2DContextLike,
  REST_CANVAS_SIZE,
  REST_LOGICAL_SIZE,
  REST_RENDER_SCALE,
  REST_TUBE_ANGLE_DEG,
  TurntableTheme,
  clamp,
  hashNoise2D,
  mix,
  sdRoundedBox,
  smoothstep,
} from "./shared";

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
