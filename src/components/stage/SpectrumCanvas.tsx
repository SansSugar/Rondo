import React, { useEffect, useRef, useState, useCallback } from "react";
import { usePlayerStore } from "../../stores/usePlayerStore";
import { poolSpectrumRange, shapeOrderedSpectrum } from "../../utils/spectrumShaping";

export type SpectrumMode = "pillars" | "ribbon";

interface WavePoint {
  x: number;
  y: number;
}

function traceBezierPoints(
  ctx: CanvasRenderingContext2D,
  points: WavePoint[],
  moveToFirst = true
): void {
  if (points.length === 0) return;
  if (moveToFirst) {
    ctx.moveTo(points[0].x, points[0].y);
  } else {
    ctx.lineTo(points[0].x, points[0].y);
  }
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const cpX = (prev.x + curr.x) / 2;
    ctx.bezierCurveTo(cpX, prev.y, cpX, curr.y, curr.x, curr.y);
  }
}

interface SpectrumCanvasProps {
  accentColor?: string;
  isPlaying?: boolean;
  suspended?: boolean;
  isDark?: boolean;
  className?: string;
}

/** 60fps 音频频谱画布，点击可在柱状 (pillars) 与丝带 (ribbon) 两种形态间切换。 */
export const SpectrumCanvas: React.FC<SpectrumCanvasProps> = ({
  accentColor = "hsl(38, 78%, 42%)",
  isPlaying: propIsPlaying,
  suspended = false,
  isDark = false,
  className = "",
}) => {
  const storeIsPlaying = usePlayerStore((s) => s.isPlaying);
  const isPlaying = propIsPlaying ?? storeIsPlaying;

  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const [mode, setMode] = useState<SpectrumMode>("pillars");

  const BAND_COUNT = 56;
  const HALF_BAND_COUNT = BAND_COUNT / 2;
  const smoothValsRef = useRef<Float32Array>(new Float32Array(BAND_COUNT));
  const peakValsRef = useRef<Float32Array>(new Float32Array(BAND_COUNT));
  const peakHoldTimersRef = useRef<Float32Array>(new Float32Array(BAND_COUNT));
  const peakSpeedsRef = useRef<Float32Array>(new Float32Array(BAND_COUNT));
  const halfRawRef = useRef<Float32Array>(new Float32Array(HALF_BAND_COUNT));
  const halfShapedRef = useRef<Float32Array>(new Float32Array(HALF_BAND_COUNT));

  // 通过 store 订阅写入 Ref，避免 60fps 频谱更新触发 React 重渲染
  const latestSpectrumRef = useRef<number[]>(usePlayerStore.getState().spectrum);
  const isPlayingRef = useRef<boolean>(isPlaying);
  isPlayingRef.current = isPlaying;
  const accentColorRef = useRef<string>(accentColor);
  accentColorRef.current = accentColor;
  const isDarkRef = useRef<boolean>(isDark);
  isDarkRef.current = isDark;

  useEffect(() => {
    const unsubscribe = usePlayerStore.subscribe((state) => {
      latestSpectrumRef.current = state.spectrum;
    });
    return unsubscribe;
  }, []);

  const lastTimeRef = useRef<number>(performance.now());
  const rafIdRef = useRef<number | null>(null);
  const modeMorphRef = useRef<number>(1);

  const cycleMode = useCallback(() => {
    modeMorphRef.current = 0.18;
    setMode((prev) => (prev === "pillars" ? "ribbon" : "pillars"));
  }, []);

  useEffect(() => {
    // 窗口最小化/隐藏时仅停止 rAF 循环并保留上一帧画布内容，避免恢复时瞬时黑屏
    if (suspended) return;

    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let dpr = window.devicePixelRatio || 1;

    const renderLoop = (now: number) => {
      const dt = Math.min((now - lastTimeRef.current) / 1000, 0.08);
      lastTimeRef.current = now;

      // 模式切换时的垂直振幅过渡包络
      modeMorphRef.current += (1 - modeMorphRef.current) * Math.min(1, dt * 18);
      const morph = modeMorphRef.current;

      const rect = canvas.getBoundingClientRect();
      const logicalWidth = rect.width > 0 ? rect.width : 296;
      const logicalHeight = rect.height > 0 ? rect.height : 54;

      if (
        canvas.width !== Math.round(logicalWidth * dpr) ||
        canvas.height !== Math.round(logicalHeight * dpr)
      ) {
        canvas.width = Math.round(logicalWidth * dpr);
        canvas.height = Math.round(logicalHeight * dpr);
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, logicalWidth, logicalHeight);

      const smoothVals = smoothValsRef.current;
      const peakVals = peakValsRef.current;
      const peakHoldTimers = peakHoldTimersRef.current;
      const peakSpeeds = peakSpeedsRef.current;

      const activeColor = accentColorRef.current;
      const darkNow = isDarkRef.current;
      const baseRgb = darkNow ? "226, 232, 240" : "30, 41, 59";
      const inkRgb = darkNow ? "241, 245, 249" : "15, 23, 42";
      const currentIsPlaying = isPlayingRef.current;
      const currentSpectrum = latestSpectrumRef.current;

      const rawCount = currentSpectrum.length;
      const halfRaw = halfRawRef.current;
      const halfShaped = halfShapedRef.current;
      const hasLiveBands = currentIsPlaying && rawCount > 0;
      if (hasLiveBands) {
        // 覆盖对数频谱前 88%（约 31Hz ~ 9.5kHz），在对称镜像前完成池化与对比度塑形
        poolSpectrumRange(
          currentSpectrum,
          Math.max(1, Math.floor(rawCount * 0.88)),
          HALF_BAND_COUNT,
          halfRaw
        );
        shapeOrderedSpectrum(halfRaw, halfShaped, HALF_BAND_COUNT);
      }

      const attackFactor = 1 - Math.exp(-55 * dt);
      const decayFactor = 1 - Math.exp(-22 * dt);

      for (let i = 0; i < BAND_COUNT; i++) {
        const distNorm = Math.abs(i - (BAND_COUNT - 1) / 2) / (BAND_COUNT / 2);
        const edgeTaper =
          distNorm <= 0.76
            ? 1
            : 0.34 + 0.66 * Math.pow(Math.cos(((distNorm - 0.76) / 0.24) * (Math.PI / 2)), 1.35);
        let target = 0;
        if (hasLiveBands) {
          const halfIdx = Math.min(
            HALF_BAND_COUNT - 1,
            Math.floor(Math.abs(i - (BAND_COUNT - 1) / 2))
          );
          target = halfShaped[halfIdx] * edgeTaper;
        } else {
          // 暂停态维持微弱中心弧形基线
          target = Math.max(0, 0.02 * (1 - distNorm * 0.7)) * edgeTaper;
        }

        const factor = target > smoothVals[i] ? attackFactor : decayFactor;
        smoothVals[i] += (target - smoothVals[i]) * factor;

        if (smoothVals[i] >= peakVals[i]) {
          peakVals[i] = smoothVals[i];
          peakHoldTimers[i] = 0.14; // 140ms 峰值悬停
          peakSpeeds[i] = 0;
        } else {
          if (peakHoldTimers[i] > 0) {
            peakHoldTimers[i] -= dt;
          } else {
            peakSpeeds[i] += 1.8 * dt; // 重力加速度 (1.8 / s^2)
            peakVals[i] = Math.max(
              smoothVals[i],
              peakVals[i] - peakSpeeds[i] * dt
            );
          }
        }
      }

      const centerY = logicalHeight / 2;
      let maskLeft = 0;
      let maskRight = logicalWidth;

      if (mode === "pillars") {
        const barWidth = 2.6;
        const barGap = 2.4;
        const totalBarWidth = BAND_COUNT * barWidth + (BAND_COUNT - 1) * barGap;
        const startX = Math.max(0, (logicalWidth - totalBarWidth) / 2);
        maskLeft = startX;
        maskRight = startX + totalBarWidth;

        for (let i = 0; i < BAND_COUNT; i++) {
          const val = Math.min(Math.max(smoothVals[i] * morph, 0), 1);
          const peakVal = Math.min(Math.max(peakVals[i] * morph, 0), 1);
          const x = startX + i * (barWidth + barGap);
          const distNorm = Math.abs(i - (BAND_COUNT - 1) / 2) / (BAND_COUNT / 2);
          const centerBlend = Math.max(0, Math.min(1, 1 - (distNorm - 0.22) / 0.50));
          const upBaseAlpha = darkNow
            ? 0.20 + 0.16 * centerBlend
            : 0.25 + 0.20 * centerBlend;
          const downBaseAlpha = darkNow
            ? 0.14 + 0.14 * centerBlend
            : 0.18 + 0.17 * centerBlend;

          const upH = Math.max(0.8, val * (centerY - 3.5));
          const upY = centerY - upH;
          const upGrad = ctx.createLinearGradient(x, upY, x, centerY);
          upGrad.addColorStop(0, activeColor);
          upGrad.addColorStop(1, `rgba(${baseRgb}, ${upBaseAlpha.toFixed(3)})`);
          ctx.fillStyle = upGrad;
          ctx.beginPath();
          ctx.roundRect(x, upY, barWidth, upH + 0.2, [1.3, 1.3, 0.2, 0.2]);
          ctx.fill();

          const downH = Math.max(0.8, val * (centerY - 4.5) * 0.84);
          const downGrad = ctx.createLinearGradient(x, centerY, x, centerY + downH);
          downGrad.addColorStop(0, `rgba(${baseRgb}, ${downBaseAlpha.toFixed(3)})`);
          downGrad.addColorStop(1, `rgba(${baseRgb}, ${darkNow ? 0.03 : 0.05})`);
          ctx.fillStyle = downGrad;
          ctx.beginPath();
          ctx.roundRect(x, centerY, barWidth, downH, [0.2, 0.2, 1.3, 1.3]);
          ctx.fill();

          const capAlpha = Math.min(1, Math.max(0, (peakVal - 0.04) / 0.10));
          if (capAlpha > 0.01) {
            const capGap = 2.0 * capAlpha;
            const capY = Math.max(2, centerY - peakVal * (centerY - 3.5) - capGap - 1.4 * capAlpha);
            ctx.save();
            ctx.globalAlpha = capAlpha;
            ctx.fillStyle = distNorm < 0.35 ? activeColor : `rgba(${inkRgb}, 0.75)`;
            ctx.beginPath();
            ctx.roundRect(x, capY, barWidth, 1.6, 0.8);
            ctx.fill();
            ctx.restore();
          }
        }
      } else if (mode === "ribbon") {
        const step = logicalWidth / (BAND_COUNT - 1);
        const maxUp = centerY - 2.5;
        const maxDown = maxUp * 0.74;

        ctx.beginPath();
        ctx.strokeStyle = `rgba(${inkRgb}, ${darkNow ? 0.14 : 0.10})`;
        ctx.lineWidth = 0.75;
        ctx.moveTo(0, centerY);
        ctx.lineTo(logicalWidth, centerY);
        ctx.stroke();

        const upperPoints: WavePoint[] = [];
        const lowerPoints: WavePoint[] = [];
        const subPoints: WavePoint[] = [];

        for (let i = 0; i < BAND_COUNT; i++) {
          const x = i * step;
          const val = Math.min(Math.max(smoothVals[i] * morph, 0), 1);
          const energyWeight = Math.min(1, val * 8);
          const phaseOffset =
            Math.sin((i / BAND_COUNT) * Math.PI * 3 + now * 0.003) * 0.12 * energyWeight;
          const subVal = Math.min(Math.max(val * 0.72 + phaseOffset, 0), 1);

          upperPoints.push({ x, y: centerY - val * maxUp });
          lowerPoints.push({ x, y: centerY + val * maxDown });
          subPoints.push({ x, y: centerY - subVal * (centerY - 3.5) });
        }

        // 上半部分丝带填充（中轴处收敛至 ~0.08 冷灰，避免与倒影形成明暗断层）
        ctx.beginPath();
        ctx.moveTo(0, centerY);
        traceBezierPoints(ctx, upperPoints, false);
        ctx.lineTo(logicalWidth, centerY);
        ctx.closePath();

        const upperGrad = ctx.createLinearGradient(0, centerY - maxUp, 0, centerY);
        upperGrad.addColorStop(0, activeColor);
        upperGrad.addColorStop(1, `rgba(${baseRgb}, ${darkNow ? 0.22 : 0.28})`);
        ctx.fillStyle = upperGrad;
        ctx.globalAlpha = 0.28;
        ctx.fill();
        ctx.globalAlpha = 1.0;

        // 下半部分倒影填充：匹配柱状图含间隙的等效密度（~0.14 起始）并在 75% 处提前消融，不加硬质外框描边
        ctx.beginPath();
        ctx.moveTo(0, centerY);
        traceBezierPoints(ctx, lowerPoints, false);
        ctx.lineTo(logicalWidth, centerY);
        ctx.closePath();

        const lowerSlateGrad = ctx.createLinearGradient(0, centerY, 0, centerY + maxDown);
        lowerSlateGrad.addColorStop(0, `rgba(${baseRgb}, ${darkNow ? 0.12 : 0.14})`);
        lowerSlateGrad.addColorStop(0.75, `rgba(${baseRgb}, 0.025)`);
        lowerSlateGrad.addColorStop(1, `rgba(${baseRgb}, 0)`);
        ctx.fillStyle = lowerSlateGrad;
        ctx.fill();

        const lowerTintGrad = ctx.createLinearGradient(0, centerY, 0, centerY + maxDown);
        lowerTintGrad.addColorStop(0, activeColor);
        lowerTintGrad.addColorStop(0.7, `rgba(${baseRgb}, 0)`);
        lowerTintGrad.addColorStop(1, `rgba(${baseRgb}, 0)`);
        ctx.fillStyle = lowerTintGrad;
        ctx.globalAlpha = 0.05;
        ctx.fill();
        ctx.globalAlpha = 1.0;

        // 主波曲线
        ctx.beginPath();
        traceBezierPoints(ctx, upperPoints);
        ctx.strokeStyle = activeColor;
        ctx.lineWidth = 1.4;
        ctx.stroke();

        // 副波层：按能量加权叠加相位偏移，避免静音时产生波纹
        ctx.beginPath();
        traceBezierPoints(ctx, subPoints);
        ctx.strokeStyle = `rgba(${inkRgb}, ${darkNow ? 0.30 : 0.28})`;
        ctx.lineWidth = 0.9;
        ctx.stroke();

      }

      // 柱状与丝带共用两端羽化遮罩，消除外侧边界处的生硬截断
      ctx.save();
      ctx.globalCompositeOperation = "destination-in";
      const edgeMask = ctx.createLinearGradient(maskLeft, 0, maskRight, 0);
      edgeMask.addColorStop(0, "rgba(0, 0, 0, 0)");
      edgeMask.addColorStop(0.04, "rgba(0, 0, 0, 0.14)");
      edgeMask.addColorStop(0.09, "rgba(0, 0, 0, 0.46)");
      edgeMask.addColorStop(0.14, "rgba(0, 0, 0, 0.80)");
      edgeMask.addColorStop(0.19, "rgba(0, 0, 0, 1)");
      edgeMask.addColorStop(0.81, "rgba(0, 0, 0, 1)");
      edgeMask.addColorStop(0.86, "rgba(0, 0, 0, 0.80)");
      edgeMask.addColorStop(0.91, "rgba(0, 0, 0, 0.46)");
      edgeMask.addColorStop(0.96, "rgba(0, 0, 0, 0.14)");
      edgeMask.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.fillStyle = edgeMask;
      ctx.fillRect(0, 0, logicalWidth, logicalHeight);
      ctx.restore();

      ctx.restore();
      rafIdRef.current = requestAnimationFrame(renderLoop);
    };

    lastTimeRef.current = performance.now();
    rafIdRef.current = requestAnimationFrame(renderLoop);

    return () => {
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
      }
    };
  }, [mode, suspended]);

  return (
    <div
      ref={containerRef}
      onClick={cycleMode}
      className={`relative w-full max-w-[296px] h-[54px] flex items-center justify-center cursor-default select-none group ${className}`}
    >
      <canvas ref={canvasRef} className="w-full h-full block" />
    </div>
  );
};
