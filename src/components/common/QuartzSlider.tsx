import React from "react";

/** 支持 Pointer Capture 连续拖拽的数值滑块组件。 */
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
  const trackRef = React.useRef<HTMLDivElement>(null);
  const isDraggingRef = React.useRef(false);

  const percentage = Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100));

  const updateFromPointer = React.useCallback(
    (clientX: number) => {
      if (!trackRef.current) return;
      const rect = trackRef.current.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const rawVal = min + ratio * (max - min);
      const steppedVal = Math.round(rawVal / step) * step;
      const clampedVal = Math.max(min, Math.min(max, steppedVal));
      onChange(clampedVal);
    },
    [min, max, step, onChange]
  );

  const handlePointerDown = (e: React.PointerEvent) => {
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    isDraggingRef.current = true;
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
      try {
        (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
      } catch {}
    }
  };

  return (
    <div className={`flex items-center ${showValue ? "gap-3" : ""} ${className}`}>
      <div
        ref={trackRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className="flex-1 h-5 flex items-center relative select-none"
      >
        <div className="w-full h-1.5 bg-slate-900/[0.08] dark:bg-white/[0.12] border border-slate-900/[0.11] dark:border-white/[0.10] shadow-[inset_0_1px_1.5px_rgba(15,23,42,0.05)] dark:shadow-[inset_0_1px_1.5px_rgba(0,0,0,0.35)] rounded-full relative overflow-visible">
          <div
            className="h-full rounded-full"
            style={{ width: `${percentage}%`, background: "var(--ambient-accent, #D97706)" }}
          />
          <div
            className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3.5 h-3.5 rounded-full bg-white dark:bg-[#161D2B] shadow-[0_1px_4px_rgba(15,23,42,0.25)] dark:shadow-[0_1px_4px_rgba(0,0,0,0.5)] pointer-events-none transition-transform active:scale-110"
            style={{ left: `${percentage}%`, border: "2.5px solid var(--ambient-accent, #D97706)" }}
          />
        </div>
      </div>
      {showValue && (
        <span className="text-xs font-sans font-semibold text-[#0F172A] dark:text-slate-100 tabular-nums min-w-[3rem] text-right select-none">
          {formatValue ? formatValue(value) : value}
          {unit && <span className="ml-[3px] text-[10px] text-slate-500 dark:text-slate-400 font-normal tabular-nums">{unit}</span>}
        </span>
      )}
    </div>
  );
};
