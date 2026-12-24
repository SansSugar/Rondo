import React, { useEffect, useRef, useCallback } from "react";
import { usePlayerStore } from "../../stores/usePlayerStore";
import { useSettingsStore } from "../../stores/useSettingsStore";
import { realtimeBus } from "../../stores/realtimeBus";
import { poolSpectrumRange, shapeOrderedSpectrum } from "../../utils/spectrumShaping";
import { subscribeStageFrame } from "../../utils/framePacer";
import type { SpectrumMode } from "../../types/settings";

export type { SpectrumMode };

const BAND_COUNT = 56;
const HALF_BAND_COUNT = BAND_COUNT / 2;
const BAR_ALPHA_BUCKETS = 6;
const CAP_ALPHA_BUCKETS = 4;

// 复用静态圆角数组与预计算几何查表，消除 60fps 循环内每帧堆分配与三角/幂运算
const UP_BAR_RADII = [1.3, 1.3, 0.2, 0.2];
const DOWN_BAR_RADII = [0.2, 0.2, 1.3, 1.3];
const DIST_NORMS = new Float32Array(BAND_COUNT);
const EDGE_TAPERS = new Float32Array(BAND_COUNT);
const HALF_INDICES = new Uint8Array(BAND_COUNT);
const BAR_ALPHA_BUCKET_INDICES = new Uint8Array(BAND_COUNT);
const BAR_BUCKET_ALPHAS = new Float32Array(BAR_ALPHA_BUCKETS);
const PAUSED_BASELINES = new Float32Array(BAND_COUNT);
const CAP_USE_ACCENT = new Uint8Array(BAND_COUNT);
const EDGE_FADE_ALPHAS = new Float32Array(BAND_COUNT);

function computeEdgeMaskAlpha(normPos: number): number {
  const edge = Math.min(normPos, 1 - normPos);
  if (edge >= 0.19) return 1;
  if (edge <= 0) return 0;
  // 与原 edgeMask 线性渐变色标（0 -> 0.04:0.14 -> 0.09:0.46 -> 0.14:0.80 -> 0.19:1）平滑一致
  const t = edge / 0.19;
  return t * t * (3 - 2 * t);
}

for (let b = 0; b < BAR_ALPHA_BUCKETS; b++) {
  BAR_BUCKET_ALPHAS[b] = (b + 1) / BAR_ALPHA_BUCKETS;
}

for (let i = 0; i < BAND_COUNT; i++) {
  const distNorm = Math.abs(i - (BAND_COUNT - 1) / 2) / (BAND_COUNT / 2);
  const edgeTaper =
    distNorm <= 0.76
      ? 1
      : 0.34 + 0.66 * Math.pow(Math.cos(((distNorm - 0.76) / 0.24) * (Math.PI / 2)), 1.35);
  const centerBlend = Math.max(0, Math.min(1, 1 - (distNorm - 0.22) / 0.50));
  const normPos = i / (BAND_COUNT - 1);
  const edgeFade = computeEdgeMaskAlpha(normPos);
  // 将水平淡出与中心权重合并为每柱静态透明系数，免去每帧整画布 destination-in 离屏混合
  const combinedAlpha = (0.58 + 0.42 * centerBlend) * edgeFade;

  DIST_NORMS[i] = distNorm;
  EDGE_TAPERS[i] = edgeTaper;
  EDGE_FADE_ALPHAS[i] = edgeFade;
  HALF_INDICES[i] = Math.min(
    HALF_BAND_COUNT - 1,
    Math.floor(Math.abs(i - (BAND_COUNT - 1) / 2))
  );
  BAR_ALPHA_BUCKET_INDICES[i] = Math.min(
    BAR_ALPHA_BUCKETS - 1,
    Math.max(0, Math.round(combinedAlpha * (BAR_ALPHA_BUCKETS - 1)))
  );
  PAUSED_BASELINES[i] = Math.max(0, 0.02 * (1 - distNorm * 0.7)) * edgeTaper;
  CAP_USE_ACCENT[i] = distNorm < 0.35 ? 1 : 0;
}

const RIBBON_EDGE_MASK_CSS =
  "linear-gradient(90deg, transparent 0%, rgba(0,0,0,0.14) 4%, rgba(0,0,0,0.46) 9%, rgba(0,0,0,0.80) 14%, #000 19%, #000 81%, rgba(0,0,0,0.80) 86%, rgba(0,0,0,0.46) 91%, rgba(0,0,0,0.14) 96%, transparent 100%)";

function traceBezierPoints(
  ctx: CanvasRenderingContext2D,
  xs: Float32Array,
  ys: Float32Array,
  count: number,
  moveToFirst = true
): void {
  if (count === 0) return;
  if (moveToFirst) {
    ctx.moveTo(xs[0], ys[0]);
  } else {
    ctx.lineTo(xs[0], ys[0]);
  }
  for (let i = 1; i < count; i++) {
    const prevX = xs[i - 1];
    const prevY = ys[i - 1];
    const currX = xs[i];
    const currY = ys[i];
    const cpX = (prevX + currX) / 2;
    ctx.bezierCurveTo(cpX, prevY, cpX, currY, currX, currY);
  }
}

interface SpectrumGradCache {
  key: string;
  capInkColor: string;
  pillarUpGrad: CanvasGradient | null;
  pillarDownGrad: CanvasGradient | null;
  upperGrad: CanvasGradient | null;
  lowerSlateGrad: CanvasGradient | null;
  lowerTintGrad: CanvasGradient | null;
  axisStrokeColor: string;
  subWaveStrokeColor: string;
}

function buildSpectrumGradCache(
  ctx: CanvasRenderingContext2D,
  key: string,
  accentColor: string,
  isDark: boolean,
  logicalHeight: number,
  mode: SpectrumMode
): SpectrumGradCache {
  const baseRgb = isDark ? "226, 232, 240" : "30, 41, 59";
  const inkRgb = isDark ? "241, 245, 249" : "15, 23, 42";
  const centerY = logicalHeight / 2;

  let pillarUpGrad: CanvasGradient | null = null;
  let pillarDownGrad: CanvasGradient | null = null;
  let upperGrad: CanvasGradient | null = null;
  let lowerSlateGrad: CanvasGradient | null = null;
  let lowerTintGrad: CanvasGradient | null = null;

  if (mode === "pillars") {
    const maxUpH = Math.max(0.8, centerY - 3.5);
    const maxDownH = Math.max(0.8, (centerY - 4.5) * 0.84);
    const upBottomAlpha = isDark ? 0.36 : 0.45;
    const downTopAlpha = isDark ? 0.28 : 0.35;
    const downEndAlpha = isDark ? 0.03 : 0.05;

    pillarUpGrad = ctx.createLinearGradient(0, centerY - maxUpH, 0, centerY);
    pillarUpGrad.addColorStop(0, accentColor);
    pillarUpGrad.addColorStop(0.42, accentColor);
    pillarUpGrad.addColorStop(1, `rgba(${baseRgb}, ${upBottomAlpha})`);

    pillarDownGrad = ctx.createLinearGradient(0, centerY, 0, centerY + maxDownH);
    pillarDownGrad.addColorStop(0, `rgba(${baseRgb}, ${downTopAlpha})`);
    pillarDownGrad.addColorStop(1, `rgba(${baseRgb}, ${downEndAlpha})`);
  } else {
    const maxUp = centerY - 2.5;
    const maxDown = maxUp * 0.74;

    upperGrad = ctx.createLinearGradient(0, centerY - maxUp, 0, centerY);
    upperGrad.addColorStop(0, accentColor);
    upperGrad.addColorStop(1, `rgba(${baseRgb}, ${isDark ? 0.22 : 0.28})`);

    lowerSlateGrad = ctx.createLinearGradient(0, centerY, 0, centerY + maxDown);
    lowerSlateGrad.addColorStop(0, `rgba(${baseRgb}, ${isDark ? 0.12 : 0.14})`);
    lowerSlateGrad.addColorStop(0.75, `rgba(${baseRgb}, 0.025)`);
    lowerSlateGrad.addColorStop(1, `rgba(${baseRgb}, 0)`);

    lowerTintGrad = ctx.createLinearGradient(0, centerY, 0, centerY + maxDown);
    lowerTintGrad.addColorStop(0, accentColor);
    lowerTintGrad.addColorStop(0.7, `rgba(${baseRgb}, 0)`);
    lowerTintGrad.addColorStop(1, `rgba(${baseRgb}, 0)`);
  }

  return {
    key,
    capInkColor: `rgba(${inkRgb}, 0.75)`,
    pillarUpGrad,
    pillarDownGrad,
    upperGrad,
    lowerSlateGrad,
    lowerTintGrad,
    axisStrokeColor: `rgba(${inkRgb}, ${isDark ? 0.14 : 0.10})`,
    subWaveStrokeColor: `rgba(${inkRgb}, ${isDark ? 0.30 : 0.28})`,
  };
}

interface SpectrumCanvasProps {
  accentColor?: string;
  isPlaying?: boolean;
  suspended?: boolean;
  isDark?: boolean;
  className?: string;
}

/** 60fps 音频频谱画布，点击可在柱状 (pillars) 与丝带 (ribbon) 两种形态间切换。 */
const SpectrumCanvasInner: React.FC<SpectrumCanvasProps> = ({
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

  const mode = useSettingsStore((s) => s.spectrumMode);
  const setSpectrumMode = useSettingsStore((s) => s.setSpectrumMode);

  const smoothValsRef = useRef<Float32Array>(new Float32Array(BAND_COUNT));
  const peakValsRef = useRef<Float32Array>(new Float32Array(BAND_COUNT));
  const peakHoldTimersRef = useRef<Float32Array>(new Float32Array(BAND_COUNT));
  const peakSpeedsRef = useRef<Float32Array>(new Float32Array(BAND_COUNT));
  const halfRawRef = useRef<Float32Array>(new Float32Array(HALF_BAND_COUNT));
  const halfShapedRef = useRef<Float32Array>(new Float32Array(HALF_BAND_COUNT));

  // 丝带模式复用坐标缓冲，避免 60fps 每帧新建 168 个点对象
  const ribbonXRef = useRef<Float32Array>(new Float32Array(BAND_COUNT));
  const ribbonUpperYRef = useRef<Float32Array>(new Float32Array(BAND_COUNT));
  const ribbonLowerYRef = useRef<Float32Array>(new Float32Array(BAND_COUNT));
  const ribbonSubYRef = useRef<Float32Array>(new Float32Array(BAND_COUNT));

  const metricsRef = useRef<{ width: number; height: number; dpr: number }>({
    width: 296,
    height: 54,
    dpr: typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
  });
  const gradCacheRef = useRef<SpectrumGradCache | null>(null);

  const isPlayingRef = useRef<boolean>(isPlaying);
  isPlayingRef.current = isPlaying;
  const accentColorRef = useRef<string>(accentColor);
  accentColorRef.current = accentColor;
  const isDarkRef = useRef<boolean>(isDark);
  isDarkRef.current = isDark;

  const lastTimeRef = useRef<number>(performance.now());
  const unsubFrameRef = useRef<(() => void) | null>(null);
  const modeMorphRef = useRef<number>(1);
  const ensureRunningRef = useRef<(() => void) | null>(null);

  const cycleMode = useCallback(() => {
    modeMorphRef.current = 0.18;
    const cur = useSettingsStore.getState().spectrumMode;
    setSpectrumMode(cur === "pillars" ? "ribbon" : "pillars");
  }, [setSpectrumMode]);

  useEffect(() => {
    // 窗口最小化/隐藏时仅停止 rAF 循环并保留上一帧画布内容，避免恢复时瞬时黑屏
    if (suspended) {
      ensureRunningRef.current = null;
      return;
    }

    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const syncCanvasMetrics = (wakeOnChange: boolean) => {
      const rect = canvas.getBoundingClientRect();
      const logicalWidth = rect.width > 0 ? rect.width : 296;
      const logicalHeight = rect.height > 0 ? rect.height : 54;
      const dpr = window.devicePixelRatio || 1;

      const prev = metricsRef.current;
      const changed =
        prev.width !== logicalWidth || prev.height !== logicalHeight || prev.dpr !== dpr;
      metricsRef.current = { width: logicalWidth, height: logicalHeight, dpr };

      const targetW = Math.round(logicalWidth * dpr);
      const targetH = Math.round(logicalHeight * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      if (changed && wakeOnChange) {
        ensureRunningRef.current?.();
      }
    };

    syncCanvasMetrics(false);

    const renderLoop = (now: number) => {
      const dt = Math.min((now - lastTimeRef.current) / 1000, 0.08);
      lastTimeRef.current = now;

      // 模式切换时的垂直振幅过渡包络
      modeMorphRef.current += (1 - modeMorphRef.current) * Math.min(1, dt * 18);
      let morph = modeMorphRef.current;

      const { width: logicalWidth, height: logicalHeight, dpr } = metricsRef.current;
      const activeColor = accentColorRef.current;
      const darkNow = isDarkRef.current;
      const cacheKey = `${activeColor}|${darkNow ? 1 : 0}|${logicalHeight}|${mode}`;
      if (!gradCacheRef.current || gradCacheRef.current.key !== cacheKey) {
        gradCacheRef.current = buildSpectrumGradCache(
          ctx,
          cacheKey,
          activeColor,
          darkNow,
          logicalHeight,
          mode
        );
      }
      const grads = gradCacheRef.current;

      const smoothVals = smoothValsRef.current;
      const peakVals = peakValsRef.current;
      const peakHoldTimers = peakHoldTimersRef.current;
      const peakSpeeds = peakSpeedsRef.current;

      const currentIsPlaying = isPlayingRef.current;
      const currentSpectrum = realtimeBus.spectrum;
      const rawCount = realtimeBus.spectrumLength;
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
      let maxDiff = 0;
      let maxPeakDiff = 0;

      for (let i = 0; i < BAND_COUNT; i++) {
        const target = hasLiveBands
          ? halfShaped[HALF_INDICES[i]] * EDGE_TAPERS[i]
          : PAUSED_BASELINES[i];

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

        const diff = Math.abs(smoothVals[i] - target);
        if (diff > maxDiff) maxDiff = diff;
        const peakDiff = peakVals[i] - smoothVals[i];
        if (peakDiff > maxPeakDiff) maxPeakDiff = peakDiff;
      }

      const shouldStop =
        !currentIsPlaying &&
        maxDiff < 1e-4 &&
        maxPeakDiff < 1e-4 &&
        Math.abs(1 - morph) < 1e-3;

      if (shouldStop) {
        modeMorphRef.current = 1;
        morph = 1;
        for (let i = 0; i < BAND_COUNT; i++) {
          smoothVals[i] = PAUSED_BASELINES[i];
          peakVals[i] = PAUSED_BASELINES[i];
          peakHoldTimers[i] = 0;
          peakSpeeds[i] = 0;
        }
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, logicalWidth, logicalHeight);

      const centerY = logicalHeight / 2;

      if (mode === "pillars") {
        const barWidth = 2.6;
        const barGap = 2.4;
        const barStep = barWidth + barGap;
        const totalBarWidth = BAND_COUNT * barWidth + (BAND_COUNT - 1) * barGap;
        const startX = Math.max(0, (logicalWidth - totalBarWidth) / 2);
        const maxUpH = Math.max(0.8, centerY - 3.5);
        const maxDownH = Math.max(0.8, (centerY - 4.5) * 0.84);

        // 按静态透明度分桶合批绘制上下频谱柱，将 112 次独立渐变 drawCall 压缩至 <= 12 次
        ctx.fillStyle = grads.pillarUpGrad!;
        for (let b = 0; b < BAR_ALPHA_BUCKETS; b++) {
          let hasPath = false;
          for (let i = 0; i < BAND_COUNT; i++) {
            if (BAR_ALPHA_BUCKET_INDICES[i] !== b) continue;
            const val = Math.min(Math.max(smoothVals[i] * morph, 0), 1);
            const upH = Math.max(0.8, val * maxUpH);
            if (!hasPath) {
              ctx.beginPath();
              hasPath = true;
            }
            ctx.roundRect(startX + i * barStep, centerY - upH, barWidth, upH + 0.2, UP_BAR_RADII);
          }
          if (hasPath) {
            ctx.globalAlpha = BAR_BUCKET_ALPHAS[b];
            ctx.fill();
          }
        }

        ctx.fillStyle = grads.pillarDownGrad!;
        for (let b = 0; b < BAR_ALPHA_BUCKETS; b++) {
          let hasPath = false;
          for (let i = 0; i < BAND_COUNT; i++) {
            if (BAR_ALPHA_BUCKET_INDICES[i] !== b) continue;
            const val = Math.min(Math.max(smoothVals[i] * morph, 0), 1);
            const downH = Math.max(0.8, val * maxDownH);
            if (!hasPath) {
              ctx.beginPath();
              hasPath = true;
            }
            ctx.roundRect(startX + i * barStep, centerY, barWidth, downH, DOWN_BAR_RADII);
          }
          if (hasPath) {
            ctx.globalAlpha = BAR_BUCKET_ALPHAS[b];
            ctx.fill();
          }
        }

        // 峰值帽按颜色（中心强调色/外围墨色）与 4 档透明度合批绘制，零 save/restore
        for (let colorKind = 0; colorKind < 2; colorKind++) {
          ctx.fillStyle = colorKind === 1 ? activeColor : grads.capInkColor;
          for (let cb = 0; cb < CAP_ALPHA_BUCKETS; cb++) {
            let hasPath = false;
            for (let i = 0; i < BAND_COUNT; i++) {
              if (CAP_USE_ACCENT[i] !== colorKind) continue;
              const peakVal = Math.min(Math.max(peakVals[i] * morph, 0), 1);
              const rawCapAlpha = Math.min(1, Math.max(0, (peakVal - 0.04) / 0.10));
              const capAlpha = rawCapAlpha * EDGE_FADE_ALPHAS[i];
              if (capAlpha <= 0.02) continue;
              const bucket = Math.min(
                CAP_ALPHA_BUCKETS - 1,
                Math.floor(capAlpha * CAP_ALPHA_BUCKETS)
              );
              if (bucket !== cb) continue;
              const capGap = 2.0 * rawCapAlpha;
              const capY = Math.max(2, centerY - peakVal * maxUpH - capGap - 1.4 * rawCapAlpha);
              if (!hasPath) {
                ctx.beginPath();
                hasPath = true;
              }
              ctx.roundRect(startX + i * barStep, capY, barWidth, 1.6, 0.8);
            }
            if (hasPath) {
              ctx.globalAlpha = (cb + 0.5) / CAP_ALPHA_BUCKETS;
              ctx.fill();
            }
          }
        }
        ctx.globalAlpha = 1;
      } else if (mode === "ribbon") {
        const step = logicalWidth / (BAND_COUNT - 1);
        const maxUp = centerY - 2.5;
        const maxDown = maxUp * 0.74;

        ctx.beginPath();
        ctx.strokeStyle = grads.axisStrokeColor;
        ctx.lineWidth = 0.75;
        ctx.moveTo(0, centerY);
        ctx.lineTo(logicalWidth, centerY);
        ctx.stroke();

        const xs = ribbonXRef.current;
        const upperYs = ribbonUpperYRef.current;
        const lowerYs = ribbonLowerYRef.current;
        const subYs = ribbonSubYRef.current;
        const timePhase = now * 0.003;
        const settleFrozen = !currentIsPlaying && maxDiff < 1e-4;

        for (let i = 0; i < BAND_COUNT; i++) {
          const x = i * step;
          const val = Math.min(Math.max(smoothVals[i] * morph, 0), 1);
          const energyWeight = Math.min(1, val * 8);
          const phaseOffset = settleFrozen
            ? 0
            : Math.sin((i / BAND_COUNT) * Math.PI * 3 + timePhase) * 0.12 * energyWeight;
          const subVal = Math.min(Math.max(val * 0.72 + phaseOffset, 0), 1);

          xs[i] = x;
          upperYs[i] = centerY - val * maxUp;
          lowerYs[i] = centerY + val * maxDown;
          subYs[i] = centerY - subVal * (centerY - 3.5);
        }

        // 上半部分丝带填充（中轴处收敛至 ~0.08 冷灰，避免与倒影形成明暗断层）
        ctx.beginPath();
        ctx.moveTo(0, centerY);
        traceBezierPoints(ctx, xs, upperYs, BAND_COUNT, false);
        ctx.lineTo(logicalWidth, centerY);
        ctx.closePath();

        ctx.fillStyle = grads.upperGrad!;
        ctx.globalAlpha = 0.28;
        ctx.fill();
        ctx.globalAlpha = 1.0;

        // 下半部分倒影填充：匹配柱状图含间隙的等效密度（~0.14 起始）并在 75% 处提前消融，不加硬质外框描边
        ctx.beginPath();
        ctx.moveTo(0, centerY);
        traceBezierPoints(ctx, xs, lowerYs, BAND_COUNT, false);
        ctx.lineTo(logicalWidth, centerY);
        ctx.closePath();

        ctx.fillStyle = grads.lowerSlateGrad!;
        ctx.fill();

        ctx.fillStyle = grads.lowerTintGrad!;
        ctx.globalAlpha = 0.05;
        ctx.fill();
        ctx.globalAlpha = 1.0;

        // 主波曲线
        ctx.beginPath();
        traceBezierPoints(ctx, xs, upperYs, BAND_COUNT, true);
        ctx.strokeStyle = activeColor;
        ctx.lineWidth = 1.4;
        ctx.stroke();

        // 副波层：按能量加权叠加相位偏移，避免静音时产生波纹
        ctx.beginPath();
        traceBezierPoints(ctx, xs, subYs, BAND_COUNT, true);
        ctx.strokeStyle = grads.subWaveStrokeColor;
        ctx.lineWidth = 0.9;
        ctx.stroke();
      }

      if (shouldStop) {
        unsubFrameRef.current?.();
        unsubFrameRef.current = null;
      }
    };

    const ensureRunning = () => {
      if (unsubFrameRef.current === null) {
        lastTimeRef.current = performance.now();
        unsubFrameRef.current = subscribeStageFrame(renderLoop);
      }
    };
    ensureRunningRef.current = ensureRunning;

    const handleResize = () => syncCanvasMetrics(true);
    window.addEventListener("resize", handleResize);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => syncCanvasMetrics(true));
      ro.observe(canvas);
    }

    const unsubscribe = realtimeBus.subscribe((state) => {
      if (state.isPlaying) {
        ensureRunning();
      }
    });

    ensureRunning();

    return () => {
      ensureRunningRef.current = null;
      unsubscribe();
      ro?.disconnect();
      window.removeEventListener("resize", handleResize);
      unsubFrameRef.current?.();
      unsubFrameRef.current = null;
    };
  }, [mode, suspended]);

  // 暂停静止时切主题、切换强调色或恢复播放，按需唤醒绘制并立即刷新静止帧
  useEffect(() => {
    if (!suspended) {
      ensureRunningRef.current?.();
    }
  }, [isPlaying, accentColor, isDark, mode, suspended]);

  return (
    <div
      ref={containerRef}
      onClick={cycleMode}
      style={
        mode === "ribbon"
          ? { maskImage: RIBBON_EDGE_MASK_CSS, WebkitMaskImage: RIBBON_EDGE_MASK_CSS }
          : undefined
      }
      className={`relative w-full max-w-[296px] h-[54px] flex items-center justify-center cursor-default select-none group ${className}`}
    >
      <canvas ref={canvasRef} className="w-full h-full block" />
    </div>
  );
};

export const SpectrumCanvas = React.memo(SpectrumCanvasInner);
