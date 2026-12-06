import {
  BEARING_CENTER_X,
  BEARING_CENTER_Y,
  Canvas2DContextLike,
  TONEARM_METAL_SIZE,
  TurntableTheme,
  clamp,
  hashNoise2D,
  mix,
  sdRoundedBox,
  smoothstep,
} from "./shared";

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
