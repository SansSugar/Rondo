import React, { useRef, useEffect, useLayoutEffect, useState, useCallback } from "react";
import { motion } from "framer-motion";
import { useEqStore, EQ_FREQUENCIES_LABELS } from "../../stores/useEqStore";
import { realtimeBus } from "../../stores/realtimeBus";
import { EqPreset } from "../../types/audio";
import { UnifiedStageModal, useModalEntered } from "./UnifiedStageModal";
import { QuartzSwitch } from "../common/QuartzSwitch";
import { QuartzTooltip } from "../common/QuartzTooltip";
import { poolSpectrumRange, shapeOrderedSpectrum } from "../../utils/spectrumShaping";
import { useResolvedTheme } from "../../utils/theme";
import { useTranslation } from "../../i18n";

// 缓存最近测量的容器逻辑尺寸，避免二次切入面板时首帧 Canvas 尺寸跳变
let cachedEqCanvasDims = { width: 718, height: 263 };

interface EqPanelProps {
  isOpen?: boolean;
  headless?: boolean;
  suspended?: boolean;
  onClose: (collapseTarget?: "dock" | "cover") => void;
  openedFromTooltip?: boolean;
  shouldRestoreHoverOnDockExit?: () => boolean;
  onRestoreTooltipInstant?: (id: "eq" | "library" | "settings", text: string) => void;
}

const EQ_BAR_COUNT = 64;

const PRESET_LIST: Array<{ id: EqPreset | "Custom"; labelKey: string }> = [
  { id: "Flat", labelKey: "eq.presets.Flat" },
  { id: "Electronic", labelKey: "eq.presets.Electronic" },
  { id: "Pop", labelKey: "eq.presets.Pop" },
  { id: "Rock", labelKey: "eq.presets.Rock" },
  { id: "Classical", labelKey: "eq.presets.Classical" },
  { id: "Vocal", labelKey: "eq.presets.Vocal" },
  { id: "DeepBass", labelKey: "eq.presets.DeepBass" },
  { id: "Custom", labelKey: "eq.presets.Custom" },
];

const EqPresetBar: React.FC<{
  activePreset: EqPreset | "Custom";
  setPreset: (preset: EqPreset | "Custom") => void;
}> = ({ activePreset, setPreset }) => {
  const isModalEntered = useModalEntered();
  const { t } = useTranslation();

  return (
    <div className="px-6 pt-3 pb-1 shrink-0 flex items-center">
      <div className="quartz-segmented-track inline-flex items-center p-1 rounded-full overflow-x-auto max-w-full">
        {PRESET_LIST.map((preset) => {
          const isActive = activePreset === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              onClick={() => setPreset(preset.id)}
              className="relative px-3.5 py-1.5 rounded-full text-xs transition-all duration-150 active:scale-[0.97] flex flex-col items-center justify-center focus:outline-none select-none shrink-0 whitespace-nowrap"
            >
              {isActive && (
                <motion.div
                  layoutId={isModalEntered ? "activeEqPresetPill" : undefined}
                  initial={false}
                  className="absolute inset-0 quartz-active-tile rounded-full z-0 flex flex-col items-center justify-end pb-[3px]"
                  transition={{ type: "spring", stiffness: 460, damping: 32, mass: 0.8 }}
                >
                  <div
                    style={{ background: "var(--ambient-accent, #D97706)" }}
                    className="w-3.5 h-[2px] rounded-full shadow-[0_1px_2px_rgba(0,0,0,0.12)]"
                  />
                </motion.div>
              )}
              <span
                className={`relative z-10 transition-colors duration-150 ${
                  isActive
                    ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                    : "text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F1F5F9] font-medium"
                }`}
              >
                {t(preset.labelKey)}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
};

/** 10 段均衡器与 ReplayGain 响度均衡配置面板。 */
export const EqPanel: React.FC<EqPanelProps> = ({
  headless = false,
  suspended = false,
  onClose,
  openedFromTooltip,
  shouldRestoreHoverOnDockExit,
  onRestoreTooltipInstant,
}) => {
  const {
    enabled,
    preampEnabled,
    replayGainEnabled,
    activePreset,
    bands,
    setBand,
    setPreset,
    toggleEnabled,
    togglePreamp,
    toggleReplayGain,
    resetToFlat,
  } = useEqStore();

  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [canvasDimensions, setCanvasDimensions] = useState(cachedEqCanvasDims);
  const isDark = useResolvedTheme() === "dark";
  const isDarkRef = useRef(isDark);
  isDarkRef.current = isDark;
  const { t } = useTranslation();

  const [hoveredBand, setHoveredBand] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const dragBandRef = useRef<number | null>(null);
  const lastDragYRef = useRef<number>(0);

  // 渲染插值状态：初始置为 0 dB，使频响曲线在面板切入时从基准轴过渡至目标预设
  const currentBandsRef = useRef<number[]>(bands.map(() => 0));
  const displayBarsRef = useRef<Float32Array>(new Float32Array(EQ_BAR_COUNT));
  const rawSpectrumBufRef = useRef<Float32Array>(new Float32Array(EQ_BAR_COUNT));
  const shapedSpectrumBufRef = useRef<Float32Array>(new Float32Array(EQ_BAR_COUNT));
  const lastFrameTimeRef = useRef<number>(performance.now());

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

  // 左侧预留 82px 净空（刻度文字右对齐在 x=54），防止最左侧频段节点数值与分贝刻度重叠
  const paddingLeft = 82;
  const paddingRight = 42;
  const paddingY = 26;

  const getGeometry = useCallback(() => {
    const width = canvasDimensions.width;
    const height = canvasDimensions.height;
    const usableWidth = Math.max(1, width - paddingLeft - paddingRight);
    const usableHeight = Math.max(1, height - paddingY * 2);
    const centerY = height / 2;
    return { width, height, usableWidth, usableHeight, centerY };
  }, [canvasDimensions]);

  const getX = useCallback(
    (index: number) => {
      const { usableWidth } = getGeometry();
      return paddingLeft + (index / (bands.length - 1)) * usableWidth;
    },
    [bands.length, getGeometry]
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
      const dt = Math.min(Math.max((now - lastFrameTimeRef.current) / 1000, 0.001), 0.08);
      lastFrameTimeRef.current = now;

      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const dpr = window.devicePixelRatio || 1;
      const { width, height, usableWidth } = getGeometry();

      if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
        canvas.width = width * dpr;
        canvas.height = height * dpr;
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      const current = currentBandsRef.current;
      for (let i = 0; i < bands.length; i++) {
        if (isDragging && dragBandRef.current === i) {
          current[i] = bands[i];
        } else {
          const diff = bands[i] - current[i];
          current[i] += diff * 0.25;
        }
      }

      const dbSteps = [12, 6, 0, -6, -12];
      const dark = isDarkRef.current;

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
        ctx.moveTo(paddingLeft - 4, y);
        ctx.lineTo(paddingLeft, y);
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
        ctx.moveTo(paddingLeft, y);
        ctx.lineTo(width - paddingRight, y);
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

      const rootEl = document.getElementById("main-window-root");
      const accentRgb =
        rootEl?.style.getPropertyValue("--ambient-accent-rgb")?.trim() ||
        (dark ? "245, 158, 11" : "162, 99, 7");

      // 在 rAF 中直接读取实时总线对数频谱，池化塑形为 64 柱并贴齐卡片底部边框（消除与增益 dB 轴的语义混淆）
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
        const specGrad = ctx.createLinearGradient(0, paddingY, 0, height);
        if (enabled) {
          specGrad.addColorStop(0, `rgba(${accentRgb}, ${dark ? 0.34 : 0.30})`);
          specGrad.addColorStop(1, `rgba(${accentRgb}, 0.04)`);
        } else {
          specGrad.addColorStop(0, dark ? "rgba(148, 163, 184, 0.16)" : "rgba(100, 116, 139, 0.18)");
          specGrad.addColorStop(1, dark ? "rgba(148, 163, 184, 0.03)" : "rgba(100, 116, 139, 0.03)");
        }
        ctx.fillStyle = specGrad;

        const step = usableWidth / (EQ_BAR_COUNT - 1);
        const barW = Math.max(2, step * 0.56);
        const maxBarH = Math.max(1, height - paddingY * 0.9);
        const bottomY = height;

        ctx.beginPath();
        for (let i = 0; i < EQ_BAR_COUNT; i++) {
          const val = displayBars[i];
          if (val <= 0.005) continue;
          const barH = Math.max(2, val * maxBarH);
          const barCenterX = paddingLeft + (i / (EQ_BAR_COUNT - 1)) * usableWidth;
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

      // 使用 Catmull-Rom 转三次贝塞尔插值绘制频响包络与主曲线
      const points: { x: number; y: number }[] = current.map((gain, i) => ({
        x: getX(i),
        y: getY(gain),
      }));

      if (points.length >= 2) {
        const { centerY } = getGeometry();

        // 仅在存在非 0 dB 增益时填充曲线与 0 dB 轴之间的包络区域
        const hasNonZeroGain = bands.some((g) => Math.abs(g) > 0.05);

        if (hasNonZeroGain) {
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

          const envGrad = ctx.createLinearGradient(0, paddingY, 0, height - paddingY);
          if (enabled) {
            envGrad.addColorStop(0, `rgba(${accentRgb}, 0.20)`);
            envGrad.addColorStop(0.5, `rgba(${accentRgb}, 0.04)`);
            envGrad.addColorStop(1, `rgba(${accentRgb}, 0.20)`);
          } else {
            envGrad.addColorStop(0, dark ? "rgba(148, 163, 184, 0.14)" : "rgba(100, 116, 139, 0.12)");
            envGrad.addColorStop(0.5, dark ? "rgba(148, 163, 184, 0.03)" : "rgba(100, 116, 139, 0.03)");
            envGrad.addColorStop(1, dark ? "rgba(148, 163, 184, 0.14)" : "rgba(100, 116, 139, 0.12)");
          }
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
        ctx.strokeStyle = enabled
          ? `rgba(${accentRgb}, 0.95)`
          : dark
            ? "rgba(148, 163, 184, 0.45)"
            : "rgba(100, 116, 139, 0.50)";
        ctx.stroke();
      }

      for (let i = 0; i < points.length; i++) {
        const p = points[i];
        const isHovered = hoveredBand === i;
        const isCurrentDragging = isDragging && dragBandRef.current === i;

        ctx.beginPath();
        ctx.strokeStyle = dark ? "rgba(148, 163, 184, 0.22)" : "rgba(148, 163, 184, 0.35)";
        ctx.lineWidth = 1;
        ctx.moveTo(p.x, paddingY);
        ctx.lineTo(p.x, height - paddingY);
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(p.x, p.y, isHovered || isCurrentDragging ? 6 : 4.5, 0, Math.PI * 2);
        ctx.fillStyle = dark ? "#161E2E" : "#FFFFFF";
        ctx.fill();
        ctx.lineWidth = isHovered || isCurrentDragging ? 2.8 : 2.2;
        ctx.strokeStyle = enabled ? `rgba(${accentRgb}, 1)` : dark ? "#94A3B8" : "#64748B";
        ctx.stroke();

        const gainVal = bands[i];
        const isNonZero = Math.abs(gainVal) >= 0.1;
        
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";

        if (isHovered || isCurrentDragging) {
          const text = `${gainVal > 0 ? "+" : ""}${gainVal.toFixed(1)}`;
          const textY = p.y < paddingY + 14 ? p.y + 16 : p.y - 14;
          ctx.font = '600 11px "Inter Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
          ctx.fillStyle = enabled ? `rgba(${accentRgb}, 1)` : dark ? "#F1F5F9" : "#0F172A";
          ctx.fillText(text, p.x, textY);
        } else {
          const text = isNonZero ? `${gainVal > 0 ? "+" : ""}${gainVal.toFixed(1)}` : "0.0";
          ctx.font = '500 10px "Inter Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
          ctx.fillStyle = isNonZero
            ? (enabled ? `rgba(${accentRgb}, 0.92)` : dark ? "#CBD5E1" : "#334155")
            : dark ? "rgba(148, 163, 184, 0.65)" : "rgba(148, 163, 184, 0.85)";
          const textY = gainVal >= 0 ? (p.y < paddingY + 14 ? p.y + 15 : p.y - 12) : p.y + 13;
          ctx.fillText(text, p.x, textY);
        }
      }

      ctx.restore();
      animId = requestAnimationFrame(renderLoop);
    };

    animId = requestAnimationFrame(renderLoop);
    return () => cancelAnimationFrame(animId);
  }, [bands, enabled, hoveredBand, isDragging, getGeometry, getX, getY, suspended]);

  const findNearestBand = useCallback(
    (x: number, y: number, maxRadius: number): number => {
      let nearestIdx = -1;
      let minDist = maxRadius;
      for (let i = 0; i < bands.length; i++) {
        const px = getX(i);
        const py = getY(currentBandsRef.current[i] ?? bands[i]);
        const dist = Math.hypot(x - px, y - py);
        if (dist < minDist) {
          minDist = dist;
          nearestIdx = i;
        }
      }
      return nearestIdx;
    },
    [bands, getX, getY]
  );

  // 使用 Pointer Capture 锁定拖拽指针，避免移出画布边界时丢帧或松手回跳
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
      lastDragYRef.current = y;
      const newDb = getDbFromY(y);
      const roundedDb = Math.round(newDb * 10) / 10;
      currentBandsRef.current[nearestIdx] = roundedDb;
      setBand(nearestIdx, roundedDb);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    if (isDragging && dragBandRef.current !== null) {
      lastDragYRef.current = y;
      const newDb = getDbFromY(y);
      const roundedDb = Math.round(newDb * 10) / 10;
      currentBandsRef.current[dragBandRef.current] = roundedDb;
      setBand(dragBandRef.current, roundedDb);
      return;
    }

    const nearestIdx = findNearestBand(x, y, 20);
    setHoveredBand(nearestIdx !== -1 ? nearestIdx : null);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (isDragging && dragBandRef.current !== null) {
      // 松手瞬间对齐渲染值与目标值，防止残留插值差引起回弹
      currentBandsRef.current[dragBandRef.current] = bands[dragBandRef.current];
    }
    setIsDragging(false);
    dragBandRef.current = null;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {}
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const nearestIdx = findNearestBand(e.clientX - rect.left, e.clientY - rect.top, 22);
    if (nearestIdx !== -1) {
      currentBandsRef.current[nearestIdx] = 0;
      setBand(nearestIdx, 0);
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const nearestIdx = findNearestBand(e.clientX - rect.left, e.clientY - rect.top, 24);
    if (nearestIdx !== -1 && e.deltaY !== 0) {
      const step = e.deltaY < 0 ? 0.5 : -0.5;
      const nextDb = Math.max(-12, Math.min(12, Math.round((bands[nearestIdx] + step) * 10) / 10));
      currentBandsRef.current[nearestIdx] = nextDb;
      setBand(nearestIdx, nextDb);
    }
  };

  const panelBody = (
    <>
      <EqPresetBar activePreset={activePreset} setPreset={setPreset} />

      <div className="flex-1 min-h-0 p-6 flex flex-col items-center justify-center">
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
            onDoubleClick={handleDoubleClick}
            onWheel={handleWheel}
            className="w-full h-full block touch-none"
          />
        </div>

        {/* 频段标签定位公式与 Canvas paddingLeft/paddingRight 保持同步 */}
        <div className="relative w-full h-5 mt-2.5 text-[10.5px] font-sans font-medium tabular-nums text-slate-500 dark:text-[#94A3B8] shrink-0">
          <div className="relative w-full h-full" style={{ marginLeft: 0, marginRight: 0 }}>
            {EQ_FREQUENCIES_LABELS.map((freq, idx) => (
              <span
                key={freq}
                style={{
                  left: `calc(${paddingLeft}px + (100% - ${paddingLeft + paddingRight}px) * ${idx / (EQ_FREQUENCIES_LABELS.length - 1)})`,
                }}
                className={`absolute top-0 -translate-x-1/2 whitespace-nowrap transition-colors ${
                  hoveredBand === idx ? "text-[#0F172A] dark:text-[#F1F5F9] font-bold" : ""
                }`}
              >
                {freq}
              </span>
            ))}
          </div>
        </div>
      </div>

      <div
        style={{ background: "var(--quartz-sidebar-bg)" }}
        className="h-[52px] py-2.5 px-6 border-t border-slate-900/[0.085] dark:border-white/[0.085] flex items-center justify-between shrink-0"
      >
        <div className="flex items-center gap-4 min-w-0">
          <QuartzSwitch
            checked={enabled}
            onChange={() => toggleEnabled()}
            label={t("eq.enable")}
          />

          <div className="w-[1px] h-4 bg-slate-900/[0.10] dark:bg-white/[0.12] shrink-0" />

          <QuartzSwitch
            checked={replayGainEnabled}
            onChange={() => toggleReplayGain()}
            label={t("eq.replayGain")}
          />

          <div className="w-[1px] h-4 bg-slate-900/[0.10] dark:bg-white/[0.12] shrink-0" />

          <QuartzTooltip content={t("eq.preampTooltip")} placement="right">
            <QuartzSwitch
              checked={preampEnabled}
              onChange={() => togglePreamp()}
              label={t("eq.preamp")}
            />
          </QuartzTooltip>
        </div>

        <button
          type="button"
          onClick={() => resetToFlat()}
          className="group quartz-btn quartz-btn-secondary px-3.5 shrink-0 whitespace-nowrap"
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.0"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="text-slate-500 dark:text-[#94A3B8] group-hover:text-slate-800 dark:group-hover:text-[#F1F5F9] transition-colors shrink-0"
          >
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
          </svg>
          <span>{t("eq.resetFlat")}</span>
        </button>
      </div>
    </>
  );

  if (headless) {
    return panelBody;
  }

  return (
    <UnifiedStageModal
      id="eq"
      title={t("eq.title")}
      icon={
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
          <line x1="5" y1="20" x2="5" y2="14.5" /><line x1="5" y1="9.5" x2="5" y2="4" />
          <circle cx="5" cy="12" r="2" />
          <line x1="12" y1="20" x2="12" y2="10.5" /><line x1="12" y1="5.5" x2="12" y2="4" />
          <circle cx="12" cy="8" r="2" />
          <line x1="19" y1="20" x2="19" y2="17.5" /><line x1="19" y1="12.5" x2="19" y2="4" />
          <circle cx="19" cy="15" r="2" />
        </svg>
      }
      onClose={onClose}
      maxWidthClass="max-w-3xl"
      maxHeightPx={508}
      openedFromTooltip={openedFromTooltip}
      shouldRestoreHoverOnDockExit={shouldRestoreHoverOnDockExit}
      onRestoreTooltipInstant={onRestoreTooltipInstant}
    >
      {panelBody}
    </UnifiedStageModal>
  );
};
