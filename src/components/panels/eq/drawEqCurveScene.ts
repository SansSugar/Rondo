export const EQ_BAR_COUNT = 64;
export const EQ_CANVAS_PADDING_LEFT = 82;
export const EQ_CANVAS_PADDING_RIGHT = 42;
export const EQ_CANVAS_PADDING_Y = 26;

export type RgbTuple = [number, number, number];

export function parseRgbTuple(raw: string | undefined, fallback: RgbTuple): RgbTuple {
  if (!raw) return fallback;
  const parts = raw.split(",").map((s) => Number.parseFloat(s.trim()));
  if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
    return [parts[0], parts[1], parts[2]];
  }
  return fallback;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function lerpRgb(from: RgbTuple, to: RgbTuple, t: number): string {
  const r = Math.round(lerp(from[0], to[0], t));
  const g = Math.round(lerp(from[1], to[1], t));
  const b = Math.round(lerp(from[2], to[2], t));
  return `${r}, ${g}, ${b}`;
}

export interface DrawEqCurveSceneParams {
  ctx: CanvasRenderingContext2D;
  dpr: number;
  width: number;
  height: number;
  usableWidth: number;
  centerY: number;
  dark: boolean;
  accentTuple: RgbTuple;
  enabledMix: number;
  displayBars: Float32Array;
  hasVisibleBar: boolean;
  currentBands: number[];
  targetBands: number[];
  hoverProgress: number[];
  dragProgress: number[];
  pulseProgress: number[];
  labelSides: number[];
  getX: (index: number, count: number) => number;
  getY: (db: number) => number;
}

/**
 * 无状态 10 段均衡器频响画布绘制管线：
 * 依次绘制 dB 分贝基准网格、贴底背景频谱柱、频段竖向导轨、Catmull-Rom 包络/曲线与控制点数值标签。
 */
export function drawEqCurveScene({
  ctx,
  dpr,
  width,
  height,
  usableWidth,
  centerY,
  dark,
  accentTuple,
  enabledMix,
  displayBars,
  hasVisibleBar,
  currentBands,
  targetBands,
  hoverProgress,
  dragProgress,
  pulseProgress,
  labelSides,
  getX,
  getY,
}: DrawEqCurveSceneParams): void {
  const bandCount = targetBands.length;
  const disabledTuple: RgbTuple = dark ? [148, 163, 184] : [100, 116, 139];
  const activeRgb = lerpRgb(disabledTuple, accentTuple, enabledMix);

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);

  // 分贝基准刻度与横向虚线网格
  const dbSteps = [12, 6, 0, -6, -12];
  ctx.font =
    '600 9px "Inter Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  ctx.fillStyle = dark ? "rgba(148, 163, 184, 0.72)" : "rgba(148, 163, 184, 0.9)";
  ctx.textAlign = "right";
  ctx.textBaseline = "bottom";
  ctx.fillText("dB", 54, getY(12) - 8);

  for (const step of dbSteps) {
    const y = getY(step);

    ctx.beginPath();
    ctx.strokeStyle =
      step === 0
        ? dark
          ? "rgba(148, 163, 184, 0.65)"
          : "rgba(100, 116, 139, 0.75)"
        : dark
          ? "rgba(148, 163, 184, 0.32)"
          : "rgba(148, 163, 184, 0.5)";
    ctx.lineWidth = step === 0 ? 1.25 : 1;
    ctx.setLineDash([]);
    ctx.moveTo(EQ_CANVAS_PADDING_LEFT - 4, y);
    ctx.lineTo(EQ_CANVAS_PADDING_LEFT, y);
    ctx.stroke();

    ctx.beginPath();
    if (step === 0) {
      ctx.strokeStyle = dark ? "rgba(148, 163, 184, 0.50)" : "rgba(100, 116, 139, 0.65)";
      ctx.lineWidth = 1.25;
      ctx.setLineDash([]);
    } else {
      ctx.strokeStyle = dark ? "rgba(148, 163, 184, 0.22)" : "rgba(148, 163, 184, 0.35)";
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
    }
    ctx.moveTo(EQ_CANVAS_PADDING_LEFT, y);
    ctx.lineTo(width - EQ_CANVAS_PADDING_RIGHT, y);
    ctx.stroke();

    // 等宽字体配合前导空格固定字符宽度，使正负与单位数分贝刻度右对齐
    ctx.font =
      '500 10.5px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
    ctx.fillStyle = dark ? "rgba(148, 163, 184, 0.80)" : "rgba(100, 116, 139, 0.85)";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";

    let labelText: string;
    if (step > 0) {
      labelText = step < 10 ? ` +${step}` : `+${step}`;
    } else if (step === 0) {
      labelText = `  0`;
    } else {
      labelText = step > -10 ? ` -${Math.abs(step)}` : `-${Math.abs(step)}`;
    }
    ctx.fillText(labelText, 54, y);
  }
  ctx.setLineDash([]);

  // 实时频谱背景柱（贴齐卡片底部边框，消除与增益 dB 轴的语义混淆）
  if (hasVisibleBar) {
    const specGrad = ctx.createLinearGradient(0, EQ_CANVAS_PADDING_Y, 0, height);
    const topAlpha = lerp(dark ? 0.16 : 0.18, dark ? 0.34 : 0.30, enabledMix);
    const bottomAlpha = lerp(0.03, 0.04, enabledMix);
    specGrad.addColorStop(0, `rgba(${activeRgb}, ${topAlpha.toFixed(3)})`);
    specGrad.addColorStop(1, `rgba(${activeRgb}, ${bottomAlpha.toFixed(3)})`);
    ctx.fillStyle = specGrad;

    const step = usableWidth / (EQ_BAR_COUNT - 1);
    const barW = Math.max(2, step * 0.56);
    const maxBarH = Math.max(1, height - EQ_CANVAS_PADDING_Y * 0.9);
    const bottomY = height;

    ctx.beginPath();
    for (let i = 0; i < EQ_BAR_COUNT; i++) {
      const val = displayBars[i];
      if (val <= 0.005) continue;
      const barH = Math.max(2, val * maxBarH);
      const barCenterX = EQ_CANVAS_PADDING_LEFT + (i / (EQ_BAR_COUNT - 1)) * usableWidth;
      const barX = barCenterX - barW / 2;
      const barY = bottomY - barH;
      if (typeof ctx.roundRect === "function") {
        ctx.roundRect(barX, barY, barW, barH, [2, 2, 0, 0]);
      } else {
        ctx.rect(barX, barY, barW, barH);
      }
    }
    ctx.fill();
  }

  // 计算 10 段频响坐标
  const points: { x: number; y: number }[] = currentBands.map((gain, i) => ({
    x: getX(i, bandCount),
    y: getY(gain),
  }));

  // 频段竖向导轨线（绘制在曲线下方，悬浮/拖拽时柔和提亮）
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const focus = Math.max(hoverProgress[i], dragProgress[i]);
    ctx.beginPath();
    const railRgb = lerpRgb(
      [148, 163, 184],
      enabledMix > 0.5 ? accentTuple : [148, 163, 184],
      focus * 0.55
    );
    const railAlpha = lerp(dark ? 0.22 : 0.35, dark ? 0.52 : 0.58, focus);
    ctx.strokeStyle = `rgba(${railRgb}, ${railAlpha.toFixed(3)})`;
    ctx.lineWidth = lerp(1, 1.4, focus);
    ctx.moveTo(p.x, EQ_CANVAS_PADDING_Y);
    ctx.lineTo(p.x, height - EQ_CANVAS_PADDING_Y);
    ctx.stroke();
  }

  // Catmull-Rom 转三次贝塞尔插值绘制包络区域与主曲线
  if (points.length >= 2) {
    const maxVisualGain = currentBands.reduce((acc, g) => Math.max(acc, Math.abs(g)), 0);

    if (maxVisualGain > 0.02) {
      const envVisibility = Math.min(1, maxVisualGain / 0.35);
      ctx.beginPath();
      ctx.moveTo(points[0].x, centerY);
      ctx.lineTo(points[0].x, points[0].y);

      for (let i = 0; i < points.length - 1; i++) {
        const p0 = points[Math.max(0, i - 1)];
        const p1 = points[i];
        const p2 = points[i + 1];
        const p3 = points[Math.min(points.length - 1, i + 2)];

        const cp1x = p1.x + (p2.x - p0.x) / 6;
        const cp1y = p1.y + (p2.y - p0.y) / 6;
        const cp2x = p2.x - (p3.x - p1.x) / 6;
        const cp2y = p2.y - (p3.y - p1.y) / 6;

        ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, p2.x, p2.y);
      }

      ctx.lineTo(points[points.length - 1].x, centerY);
      ctx.closePath();

      const envGrad = ctx.createLinearGradient(0, EQ_CANVAS_PADDING_Y, 0, height - EQ_CANVAS_PADDING_Y);
      const edgeAlpha = lerp(dark ? 0.14 : 0.12, 0.20, enabledMix) * envVisibility;
      const midAlpha = lerp(0.03, 0.04, enabledMix) * envVisibility;
      envGrad.addColorStop(0, `rgba(${activeRgb}, ${edgeAlpha.toFixed(3)})`);
      envGrad.addColorStop(0.5, `rgba(${activeRgb}, ${midAlpha.toFixed(3)})`);
      envGrad.addColorStop(1, `rgba(${activeRgb}, ${edgeAlpha.toFixed(3)})`);
      ctx.fillStyle = envGrad;
      ctx.fill();
    }

    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);

    for (let i = 0; i < points.length - 1; i++) {
      const p0 = points[Math.max(0, i - 1)];
      const p1 = points[i];
      const p2 = points[i + 1];
      const p3 = points[Math.min(points.length - 1, i + 2)];

      const cp1x = p1.x + (p2.x - p0.x) / 6;
      const cp1y = p1.y + (p2.y - p0.y) / 6;
      const cp2x = p2.x - (p3.x - p1.x) / 6;
      const cp2y = p2.y - (p3.y - p1.y) / 6;

      ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, p2.x, p2.y);
    }

    ctx.lineWidth = 2.4;
    const curveAlpha = lerp(dark ? 0.45 : 0.50, 0.95, enabledMix);
    ctx.strokeStyle = `rgba(${activeRgb}, ${curveAlpha.toFixed(3)})`;
    ctx.stroke();
  }

  // 绘制控制点（同心涟漪 + 柔光外环 + 主体圆环 + 平滑数值标签）
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const hProg = hoverProgress[i];
    const dProg = dragProgress[i];
    const focus = Math.max(hProg, dProg);
    const pulse = pulseProgress[i];

    if (pulse > 0.01) {
      const t = 1 - pulse;
      const eased = 1 - Math.pow(1 - t, 3);
      const rippleR = lerp(5.5, 19, eased);
      const rippleAlpha = pulse * 0.38;
      ctx.beginPath();
      ctx.arc(p.x, p.y, rippleR, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(${activeRgb}, ${rippleAlpha.toFixed(3)})`;
      ctx.lineWidth = lerp(2.0, 0.8, eased);
      ctx.stroke();
    }

    if (focus > 0.01) {
      const haloR = lerp(4.8, 10.2, hProg) + 2.0 * dProg;
      const haloAlpha = (0.14 * hProg + 0.08 * dProg) * (dark ? 1.25 : 1);
      ctx.beginPath();
      ctx.arc(p.x, p.y, haloR, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(${activeRgb}, ${haloAlpha.toFixed(3)})`;
      ctx.fill();
    }

    const radius = 4.5 + 1.45 * hProg + 0.65 * dProg;
    const strokeW = 2.2 + 0.55 * hProg + 0.35 * dProg;

    ctx.beginPath();
    ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
    ctx.fillStyle = dark ? "#161E2E" : "#FFFFFF";
    ctx.fill();
    ctx.lineWidth = strokeW;
    ctx.strokeStyle = `rgba(${activeRgb}, 1)`;
    ctx.stroke();

    const targetGain = targetBands[i];
    const displayGain = Math.abs(currentBands[i] - targetGain) < 0.04 ? targetGain : currentBands[i];
    const isNonZero = Math.abs(displayGain) >= 0.05;

    const labelDist = 13.5 + 5.5 * hProg + 1.5 * dProg;
    const textY = p.y + labelSides[i] * labelDist;
    const labelScale = 1 + 0.08 * hProg + 0.03 * dProg;

    const text = isNonZero ? `${displayGain > 0 ? "+" : ""}${displayGain.toFixed(1)}` : "0.0";

    const idleNeutral: RgbTuple = isNonZero
      ? dark
        ? [203, 213, 225]
        : [51, 65, 85]
      : [148, 163, 184];
    const labelBaseTuple: RgbTuple = isNonZero
      ? [
          Math.round(lerp(idleNeutral[0], accentTuple[0], enabledMix)),
          Math.round(lerp(idleNeutral[1], accentTuple[1], enabledMix)),
          Math.round(lerp(idleNeutral[2], accentTuple[2], enabledMix)),
        ]
      : idleNeutral;
    const focusTuple: RgbTuple =
      enabledMix > 0.5 ? accentTuple : dark ? [241, 245, 249] : [15, 23, 42];
    const finalLabelRgb = lerpRgb(labelBaseTuple, focusTuple, focus);
    const baseAlpha = isNonZero ? 0.92 : dark ? 0.65 : 0.85;
    const finalLabelAlpha = lerp(baseAlpha, 1, focus);

    // 固定字号/字重配合仿射缩放，避免 Windows DirectWrite 字号 hinting 与字重切换导致的阶梯跳格
    ctx.save();
    ctx.translate(p.x, textY);
    ctx.scale(labelScale, labelScale);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font =
      '600 10.5px "Inter Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = `rgba(${finalLabelRgb}, ${finalLabelAlpha.toFixed(3)})`;
    ctx.fillText(text, 0, 0);
    ctx.restore();
  }

  ctx.restore();
}
