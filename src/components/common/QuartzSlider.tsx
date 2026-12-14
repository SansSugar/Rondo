import React, { useState, useRef, useCallback } from "react";

function getStepDecimals(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 0;
  const text = step.toString();
  if (text.includes("e-")) {
    return parseInt(text.split("e-")[1] || "0", 10);
  }
  const dotIdx = text.indexOf(".");
  return dotIdx === -1 ? 0 : text.length - dotIdx - 1;
}

function snapSliderValue(raw: number, min: number, max: number, step: number): number {
  const safeStep = step > 0 ? step : 1;
  const stepped = min + Math.round((raw - min) / safeStep) * safeStep;
  const decimals = getStepDecimals(safeStep);
  const rounded = decimals > 0 ? Number(stepped.toFixed(decimals)) : Math.round(stepped);
  return Math.max(min, Math.min(max, rounded));
}

/** 支持 Pointer Capture 连续拖拽与键盘微调的石英数值滑块组件。 */
export const QuartzSlider: React.FC<{
  min: number;
  max: number;
  step?: number;
  value: number;
  onChange: (value: number) => void;
  formatValue?: (val: number) => string;
  unit?: string;
  className?: string;
  showValue?: boolean;
}> = ({
  min,
  max,
  step = 1,
  value,
  onChange,
  formatValue,
  unit,
  className = "",
  showValue = true,
}) => {
  const trackRef = useRef<HTMLDivElement>(null);
  const isDraggingRef = useRef(false);
  const [isDragging, setIsDragging] = useState(false);

  const span = max - min;
  const percentage = span > 0 ? Math.max(0, Math.min(100, ((value - min) / span) * 100)) : 0;

  const updateFromPointer = useCallback(
    (clientX: number) => {
      if (!trackRef.current || max <= min) return;
      const rect = trackRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const rawVal = min + ratio * (max - min);
      onChange(snapSliderValue(rawVal, min, max, step));
    },
    [min, max, step, onChange]
  );

  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || max <= min) return;
    e.stopPropagation();
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {}
    isDraggingRef.current = true;
    setIsDragging(true);
    updateFromPointer(e.clientX);
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (isDraggingRef.current) {
      updateFromPointer(e.clientX);
    }
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    if (isDraggingRef.current) {
      isDraggingRef.current = false;
      setIsDragging(false);
      try {
        (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
      } catch {}
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (max <= min) return;
    const safeStep = step > 0 ? step : 1;
    let next: number | null = null;
    if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      next = snapSliderValue(value - safeStep, min, max, safeStep);
    } else if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      next = snapSliderValue(value + safeStep, min, max, safeStep);
    } else if (e.key === "Home") {
      next = min;
    } else if (e.key === "End") {
      next = max;
    }
    if (next !== null) {
      e.preventDefault();
      if (next !== value) {
        onChange(next);
      }
    }
  };

  return (
    <div className={`flex items-center ${showValue ? "gap-3" : ""} ${className}`}>
      <div
        ref={trackRef}
        role="slider"
        tabIndex={0}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onKeyDown={handleKeyDown}
        className="flex-1 h-5 flex items-center relative select-none outline-none focus-visible:ring-2 focus-visible:ring-slate-900/20 dark:focus-visible:ring-white/25 rounded-full"
      >
        <div className="w-full h-1.5 bg-slate-900/[0.08] dark:bg-white/[0.12] border border-slate-900/[0.11] dark:border-white/[0.10] shadow-[inset_0_1px_1.5px_rgba(15,23,42,0.05)] dark:shadow-[inset_0_1px_1.5px_rgba(0,0,0,0.35)] rounded-full relative overflow-visible">
          <div
            className="h-full rounded-full"
            style={{ width: `${percentage}%`, background: "var(--ambient-accent, #D97706)" }}
          />
          <div
            className={`absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3.5 h-3.5 rounded-full bg-white dark:bg-[#161D2B] shadow-[0_1px_4px_rgba(15,23,42,0.25)] dark:shadow-[0_1px_4px_rgba(0,0,0,0.5)] pointer-events-none transition-transform duration-150 transform-gpu ${
              isDragging ? "scale-110" : "scale-100"
            }`}
            style={{ left: `${percentage}%`, border: "2.5px solid var(--ambient-accent, #D97706)" }}
          />
        </div>
      </div>
      {showValue && (
        <span className="text-xs font-sans font-semibold text-[#0F172A] dark:text-slate-100 tabular-nums min-w-[3rem] text-right select-none">
          {formatValue ? formatValue(value) : value}
          {unit && (
            <span className="ml-[3px] text-[10px] text-slate-500 dark:text-slate-400 font-normal tabular-nums">
              {unit}
            </span>
          )}
        </span>
      )}
    </div>
  );
};
