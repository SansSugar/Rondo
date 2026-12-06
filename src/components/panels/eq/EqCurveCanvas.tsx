import React, { useRef, useEffect, useLayoutEffect, useState, useCallback } from "react";
import { realtimeBus } from "../../../stores/realtimeBus";
import { poolSpectrumRange, shapeOrderedSpectrum } from "../../../utils/spectrumShaping";
import { useResolvedTheme } from "../../../utils/theme";

const EQ_BAR_COUNT = 64;
const PADDING_LEFT = 82;
const PADDING_RIGHT = 42;
const PADDING_Y = 26;

// 缓存最近测量的容器逻辑尺寸，避免二次切入面板时首帧 Canvas 尺寸跳变
let cachedEqCanvasDims = { width: 718, height: 263 };

function parseRgbTuple(raw: string | undefined, fallback: [number, number, number]): [number, number, number] {
  if (!raw) return fallback;
  const parts = raw.split(",").map((s) => Number.parseFloat(s.trim()));
  if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
    return [parts[0], parts[1], parts[2]];
  }
  return fallback;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpRgb(
  from: [number, number, number],
  to: [number, number, number],
  t: number
): string {
  const r = Math.round(lerp(from[0], to[0], t));
  const g = Math.round(lerp(from[1], to[1], t));
  const b = Math.round(lerp(from[2], to[2], t));
  return `${r}, ${g}, ${b}`;
}

export interface EqCurveCanvasProps {
  bands: number[];
  enabled: boolean;
  suspended: boolean;
  hoveredBand: number | null;
  onHoveredBandChange: (bandIndex: number | null) => void;
  onBandChange: (bandIndex: number, gainDb: number) => void;
}

export const EQ_CANVAS_PADDING_LEFT = PADDING_LEFT;
export const EQ_CANVAS_PADDING_RIGHT = PADDING_RIGHT;

/** 10 段均衡器交互式频响曲线画布：帧率无关弹簧阻尼曲线、控制点柔光交互与实时背景频谱。 */
export const EqCurveCanvas: React.FC<EqCurveCanvasProps> = ({
  bands,
  enabled,
  suspended,
  hoveredBand,
  onHoveredBandChange,
  onBandChange,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [canvasDimensions, setCanvasDimensions] = useState(cachedEqCanvasDims);
  const [isDragging, setIsDragging] = useState(false);

  const isDark = useResolvedTheme() === "dark";
  const isDarkRef = useRef(isDark);
  isDarkRef.current = isDark;

  const bandsRef = useRef(bands);
  const enabledRef = useRef(enabled);
  const hoveredBandRef = useRef(hoveredBand);
  const isDraggingRef = useRef(isDragging);
  const dragBandRef = useRef<number | null>(null);
  const dragStartYRef = useRef<number>(0);
  const dragMovedRef = useRef<boolean>(false);

  enabledRef.current = enabled;
  hoveredBandRef.current = hoveredBand;
  isDraggingRef.current = isDragging;

  // 弹簧与微交互动画状态（全量驻留 ref，避免状态变更触发 rAF 循环重建）
  const currentBandsRef = useRef<number[]>(bands.map(() => 0));
  const bandVelocitiesRef = useRef<number[]>(bands.map(() => 0));
  const bandDelaysRef = useRef<number[]>(bands.map((_, idx) => idx * 0.012));
  const hoverProgressRef = useRef<number[]>(bands.map(() => 0));
  const dragProgressRef = useRef<number[]>(bands.map(() => 0));
  const pulseProgressRef = useRef<number[]>(bands.map(() => 0));
  const labelSideRef = useRef<number[]>(bands.map((g) => (g >= -0.05 ? -1 : 1)));
  const enabledProgressRef = useRef<number>(enabled ? 1 : 0);

  const displayBarsRef = useRef<Float32Array>(new Float32Array(EQ_BAR_COUNT));
  const rawSpectrumBufRef = useRef<Float32Array>(new Float32Array(EQ_BAR_COUNT));
  const shapedSpectrumBufRef = useRef<Float32Array>(new Float32Array(EQ_BAR_COUNT));
  const lastFrameTimeRef = useRef<number>(performance.now());

  // 区分多段切换（预设/重置，施加波浪错峰）与单段调节（零延迟即时弹性响应）
  useEffect(() => {
    const prev = bandsRef.current;
    let changedCount = 0;
    for (let i = 0; i < bands.length; i++) {
      if (Math.abs(bands[i] - (prev[i] ?? 0)) > 0.01) {
        changedCount++;
      }
    }
    bandsRef.current = bands;

    if (changedCount >= 2) {
      let waveIdx = 0;
      for (let i = 0; i < bands.length; i++) {
        if (Math.abs(bands[i] - currentBandsRef.current[i]) > 0.01) {
          bandDelaysRef.current[i] = waveIdx * 0.014;
          waveIdx++;
        } else {
          bandDelaysRef.current[i] = 0;
        }
      }
    } else if (changedCount === 1) {
      for (let i = 0; i < bands.length; i++) {
        bandDelaysRef.current[i] = 0;
      }
    }
  }, [bands]);

  // 绘制前通过 clientWidth/clientHeight 测量未受 transform 影响的布局尺寸，避免首帧尺寸跳变
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const applyDims = (rawW: number, rawH: number) => {
      const nextW = Math.floor(rawW);
      const nextH = Math.floor(rawH);
      if (nextW > 0 && nextH > 0) {
        cachedEqCanvasDims = { width: nextW, height: nextH };
        setCanvasDimensions((prev) =>
          prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }
        );
      }
    };

    applyDims(container.clientWidth, container.clientHeight);

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        applyDims(width, height);
      }
    });

    ro.observe(container);
    return () => ro.disconnect();
  }, []);

  const getGeometry = useCallback(() => {
    const width = canvasDimensions.width;
    const height = canvasDimensions.height;
    const usableWidth = Math.max(1, width - PADDING_LEFT - PADDING_RIGHT);
    const usableHeight = Math.max(1, height - PADDING_Y * 2);
    const centerY = height / 2;
    return { width, height, usableWidth, usableHeight, centerY };
  }, [canvasDimensions]);

  const getX = useCallback(
    (index: number, count: number) => {
      const { usableWidth } = getGeometry();
      return PADDING_LEFT + (index / Math.max(1, count - 1)) * usableWidth;
    },
    [getGeometry]
  );

  const getY = useCallback(
    (db: number) => {
      const { centerY, usableHeight } = getGeometry();
      const halfHeight = usableHeight / 2;
      const clamped = Math.max(-12, Math.min(12, db));
      return centerY - (clamped / 12) * halfHeight;
    },
    [getGeometry]
  );

  const getDbFromY = useCallback(
    (y: number) => {
      const { centerY, usableHeight } = getGeometry();
      const halfHeight = usableHeight / 2;
      const ratio = (centerY - y) / halfHeight;
      return Math.max(-12, Math.min(12, ratio * 12));
    },
    [getGeometry]
  );

  useEffect(() => {
    if (suspended) return;

    let animId: number;
    lastFrameTimeRef.current = performance.now();

    const renderLoop = (now: number) => {
      const dt = Math.min(Math.max((now - lastFrameTimeRef.current) / 1000, 0.001), 0.05);
      lastFrameTimeRef.current = now;

      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const dpr = window.devicePixelRatio || 1;
      const { width, height, usableWidth, centerY } = getGeometry();

      if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
        canvas.width = width * dpr;
        canvas.height = height * dpr;
      }

      const targetBands = bandsRef.current;
      const bandCount = targetBands.length;
      const current = currentBandsRef.current;
      const velocities = bandVelocitiesRef.current;
      const delays = bandDelaysRef.current;
      const hoverProgress = hoverProgressRef.current;
      const dragProgress = dragProgressRef.current;
      const pulseProgress = pulseProgressRef.current;
      const labelSides = labelSideRef.current;
      const activeDragBand = isDraggingRef.current ? dragBandRef.current : null;
      const activeHoverBand = hoveredBandRef.current;

      // 半隐式欧拉固定子步积分：在 60Hz~240Hz 显示器上保持一致的琴弦阻尼物理质感
      const subSteps = Math.max(1, Math.ceil(dt / (1 / 120)));
      const stepDt = dt / subSteps;
      const stiffness = 230;
      const damping = 21.5;

      for (let i = 0; i < bandCount; i++) {
        if (activeDragBand === i && dragMovedRef.current) {
          current[i] = targetBands[i];
          velocities[i] = 0;
          delays[i] = 0;
        } else if (delays[i] > 0) {
          delays[i] = Math.max(0, delays[i] - dt);
        } else {
          const target = targetBands[i];
          let pos = current[i];
          let vel = velocities[i];
          for (let s = 0; s < subSteps; s++) {
            const force = (target - pos) * stiffness - vel * damping;
            vel += force * stepDt;
            pos += vel * stepDt;
          }
          if (Math.abs(target - pos) < 0.004 && Math.abs(vel) < 0.02) {
            pos = target;
            vel = 0;
          }
          current[i] = Math.max(-12.6, Math.min(12.6, pos));
          velocities[i] = vel;
        }

        // 控制点 Hover / Drag / Pulse 帧率无关指数插值
        const hoverTarget = activeHoverBand === i || activeDragBand === i ? 1 : 0;
        const hoverRate = hoverTarget > hoverProgress[i] ? 24 : 16;
        hoverProgress[i] += (hoverTarget - hoverProgress[i]) * (1 - Math.exp(-hoverRate * dt));
        if (Math.abs(hoverTarget - hoverProgress[i]) < 0.003) hoverProgress[i] = hoverTarget;

        const dragTarget = activeDragBand === i ? 1 : 0;
        const dragRate = dragTarget > dragProgress[i] ? 28 : 18;
        dragProgress[i] += (dragTarget - dragProgress[i]) * (1 - Math.exp(-dragRate * dt));
        if (Math.abs(dragTarget - dragProgress[i]) < 0.003) dragProgress[i] = dragTarget;

        if (pulseProgress[i] > 0) {
          pulseProgress[i] = Math.max(0, pulseProgress[i] - dt * 2.6);
        }
      }

      const enabledTarget = enabledRef.current ? 1 : 0;
      enabledProgressRef.current +=
        (enabledTarget - enabledProgressRef.current) * (1 - Math.exp(-14 * dt));
      if (Math.abs(enabledTarget - enabledProgressRef.current) < 0.003) {
        enabledProgressRef.current = enabledTarget;
      }
      const enabledMix = enabledProgressRef.current;

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      const dark = isDarkRef.current;
      const rootEl = document.getElementById("main-window-root");
      const accentTuple = parseRgbTuple(
        rootEl?.style.getPropertyValue("--ambient-accent-rgb")?.trim(),
        dark ? [245, 158, 11] : [162, 99, 7]
      );
      const disabledTuple: [number, number, number] = dark ? [148, 163, 184] : [100, 116, 139];
      const activeRgb = lerpRgb(disabledTuple, accentTuple, enabledMix);

      // 分贝基准刻度与横向虚线网格
      const dbSteps = [12, 6, 0, -6, -12];
      ctx.font = '600 9px "Inter Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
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
        ctx.moveTo(PADDING_LEFT - 4, y);
        ctx.lineTo(PADDING_LEFT, y);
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
        ctx.moveTo(PADDING_LEFT, y);
        ctx.lineTo(width - PADDING_RIGHT, y);
        ctx.stroke();

        // 等宽字体配合前导空格固定字符宽度，使正负与单位数分贝刻度右对齐
        ctx.font = '500 10.5px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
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
      const liveSpectrum = realtimeBus.spectrum;
      const liveSpectrumLen = realtimeBus.spectrumLength;
      const displayBars = displayBarsRef.current;
      const rawBuf = rawSpectrumBufRef.current;
      const shapedBuf = shapedSpectrumBufRef.current;
      const attackFactor = 1 - Math.exp(-50 * dt);
      const decayFactor = 1 - Math.exp(-20 * dt);
      const hasSpectrum = liveSpectrumLen > 0;
      if (hasSpectrum) {
        poolSpectrumRange(liveSpectrum, liveSpectrumLen, EQ_BAR_COUNT, rawBuf);
        shapeOrderedSpectrum(rawBuf, shapedBuf, EQ_BAR_COUNT);
      }
      let hasVisibleBar = false;

      for (let i = 0; i < EQ_BAR_COUNT; i++) {
        const target = hasSpectrum ? shapedBuf[i] : 0;
        const factor = target > displayBars[i] ? attackFactor : decayFactor;
        displayBars[i] += (target - displayBars[i]) * factor;
        if (displayBars[i] > 0.005) {
          hasVisibleBar = true;
        }
      }

      if (hasVisibleBar) {
        const specGrad = ctx.createLinearGradient(0, PADDING_Y, 0, height);
        const topAlpha = lerp(dark ? 0.16 : 0.18, dark ? 0.34 : 0.30, enabledMix);
        const bottomAlpha = lerp(0.03, 0.04, enabledMix);
        specGrad.addColorStop(0, `rgba(${activeRgb}, ${topAlpha.toFixed(3)})`);
        specGrad.addColorStop(1, `rgba(${activeRgb}, ${bottomAlpha.toFixed(3)})`);
        ctx.fillStyle = specGrad;

        const step = usableWidth / (EQ_BAR_COUNT - 1);
        const barW = Math.max(2, step * 0.56);
        const maxBarH = Math.max(1, height - PADDING_Y * 0.9);
        const bottomY = height;

        ctx.beginPath();
        for (let i = 0; i < EQ_BAR_COUNT; i++) {
          const val = displayBars[i];
          if (val <= 0.005) continue;
          const barH = Math.max(2, val * maxBarH);
          const barCenterX = PADDING_LEFT + (i / (EQ_BAR_COUNT - 1)) * usableWidth;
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
      const points: { x: number; y: number }[] = current.map((gain, i) => ({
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
        ctx.moveTo(p.x, PADDING_Y);
        ctx.lineTo(p.x, height - PADDING_Y);
        ctx.stroke();
      }

      // Catmull-Rom 转三次贝塞尔插值绘制包络区域与主曲线
      if (points.length >= 2) {
        // 基于当前插值后的曲线判断是否需要绘制包络，确保切回原声时包络随曲线柔和收拢消失
        const maxVisualGain = current.reduce((acc, g) => Math.max(acc, Math.abs(g)), 0);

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

          const envGrad = ctx.createLinearGradient(0, PADDING_Y, 0, height - PADDING_Y);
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

        // 运动中跟随平滑数值，归位后精准锁定目标增益值，避免文字与圆点脱节跳变
        const targetGain = targetBands[i];
        const displayGain =
          Math.abs(current[i] - targetGain) < 0.04 ? targetGain : current[i];
        const isNonZero = Math.abs(displayGain) >= 0.05;

        // 方向翻转与悬浮推开距离解耦：推开距离直接同频复用 hProg/dProg，避免二次滞后形成两段位移
        const targetSide =
          p.y < PADDING_Y + 24
            ? 1
            : p.y > height - PADDING_Y - 24
              ? -1
              : displayGain >= -0.05
                ? -1
                : 1;
        labelSides[i] += (targetSide - labelSides[i]) * (1 - Math.exp(-16 * dt));
        if (Math.abs(targetSide - labelSides[i]) < 0.004) labelSides[i] = targetSide;

        const labelDist = 13.5 + 5.5 * hProg + 1.5 * dProg;
        const textY = p.y + labelSides[i] * labelDist;
        const labelScale = 1 + 0.08 * hProg + 0.03 * dProg;

        const text = isNonZero
          ? `${displayGain > 0 ? "+" : ""}${displayGain.toFixed(1)}`
          : "0.0";

        const idleNeutral: [number, number, number] = isNonZero
          ? dark
            ? [203, 213, 225]
            : [51, 65, 85]
          : [148, 163, 184];
        const labelBaseTuple: [number, number, number] = isNonZero
          ? [
              Math.round(lerp(idleNeutral[0], accentTuple[0], enabledMix)),
              Math.round(lerp(idleNeutral[1], accentTuple[1], enabledMix)),
              Math.round(lerp(idleNeutral[2], accentTuple[2], enabledMix)),
            ]
          : idleNeutral;
        const focusTuple: [number, number, number] = enabledMix > 0.5
          ? accentTuple
          : dark
            ? [241, 245, 249]
            : [15, 23, 42];
        const finalLabelRgb = lerpRgb(labelBaseTuple, focusTuple, focus);
        const baseAlpha = isNonZero ? 0.92 : dark ? 0.65 : 0.85;
        const finalLabelAlpha = lerp(baseAlpha, 1, focus);

        // 固定字号/字重配合仿射缩放，避免 Windows DirectWrite 字号 hinting 与字重切换导致的阶梯跳格
        ctx.save();
        ctx.translate(p.x, textY);
        ctx.scale(labelScale, labelScale);
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.font = '600 10.5px "Inter Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.fillStyle = `rgba(${finalLabelRgb}, ${finalLabelAlpha.toFixed(3)})`;
        ctx.fillText(text, 0, 0);
        ctx.restore();
      }

      ctx.restore();
      animId = requestAnimationFrame(renderLoop);
    };

    animId = requestAnimationFrame(renderLoop);
    return () => cancelAnimationFrame(animId);
  }, [suspended, getGeometry, getX, getY]);

  const findNearestBand = useCallback(
    (x: number, y: number, maxRadius: number): number => {
      const current = currentBandsRef.current;
      const count = bandsRef.current.length;
      let nearestIdx = -1;
      let minDist = maxRadius;
      for (let i = 0; i < count; i++) {
        const px = getX(i, count);
        const py = getY(current[i] ?? bandsRef.current[i]);
        const dist = Math.hypot(x - px, y - py);
        if (dist < minDist) {
          minDist = dist;
          nearestIdx = i;
        }
      }
      return nearestIdx;
    },
    [getX, getY]
  );

  // 使用 Pointer Capture 锁定拖拽指针；按下时先保持原位（防点击/双击误偏），产生拖动位移后再即时跟手
  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    const nearestIdx = findNearestBand(x, y, 28);
    if (nearestIdx !== -1) {
      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      } catch {}
      setIsDragging(true);
      dragBandRef.current = nearestIdx;
      dragStartYRef.current = y;
      dragMovedRef.current = false;
      onHoveredBandChange(nearestIdx);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    if (isDraggingRef.current && dragBandRef.current !== null) {
      if (!dragMovedRef.current && Math.abs(y - dragStartYRef.current) < 2) {
        return;
      }
      dragMovedRef.current = true;
      const bandIdx = dragBandRef.current;
      const newDb = getDbFromY(y);
      const roundedDb = Math.round(newDb * 10) / 10;
      currentBandsRef.current[bandIdx] = roundedDb;
      bandVelocitiesRef.current[bandIdx] = 0;
      onBandChange(bandIdx, roundedDb);
      return;
    }

    const nearestIdx = findNearestBand(x, y, 22);
    const nextHover = nearestIdx !== -1 ? nearestIdx : null;
    if (nextHover !== hoveredBandRef.current) {
      onHoveredBandChange(nextHover);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (isDraggingRef.current && dragBandRef.current !== null && dragMovedRef.current) {
      const idx = dragBandRef.current;
      currentBandsRef.current[idx] = bandsRef.current[idx];
      bandVelocitiesRef.current[idx] = 0;
    }
    setIsDragging(false);
    dragBandRef.current = null;
    dragMovedRef.current = false;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {}
  };

  const handlePointerLeave = () => {
    if (!isDraggingRef.current && hoveredBandRef.current !== null) {
      onHoveredBandChange(null);
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const nearestIdx = findNearestBand(e.clientX - rect.left, e.clientY - rect.top, 24);
    if (nearestIdx !== -1) {
      bandDelaysRef.current[nearestIdx] = 0;
      pulseProgressRef.current[nearestIdx] = 1;
      onBandChange(nearestIdx, 0);
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const nearestIdx = findNearestBand(e.clientX - rect.left, e.clientY - rect.top, 24);
    if (nearestIdx !== -1 && e.deltaY !== 0) {
      const step = e.deltaY < 0 ? 0.5 : -0.5;
      const nextDb = Math.max(
        -12,
        Math.min(12, Math.round((bandsRef.current[nearestIdx] + step) * 10) / 10)
      );
      bandDelaysRef.current[nearestIdx] = 0;
      onBandChange(nearestIdx, nextDb);
    }
  };

  const cursorClass = isDragging
    ? "cursor-grabbing"
    : hoveredBand !== null
      ? "cursor-grab"
      : "cursor-default";

  return (
    <div
      ref={containerRef}
      className="relative w-full flex-1 min-h-[180px] quartz-card overflow-hidden"
    >
      <canvas
        ref={canvasRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={handlePointerLeave}
        onDoubleClick={handleDoubleClick}
        onWheel={handleWheel}
        className={`w-full h-full block touch-none ${cursorClass}`}
      />
    </div>
  );
};
