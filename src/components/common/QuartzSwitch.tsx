import React from "react";
import { motion } from "framer-motion";

/**
 * 拨杆开关组件。
 * 使用原生 button[role="switch"] 保障 Tab / Space / Enter 键盘可访问性，
 * 并以纯位移 `animate={{ x }}` 配合 `initial={false}` 避免父容器缩放期间圆点投影畸变。
 */
export const QuartzSwitch: React.FC<{
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  disabled?: boolean;
}> = ({ checked, onChange, label, disabled = false }) => {
  return (
    <div
      className={`inline-flex items-center gap-2.5 select-none ${
        disabled ? "opacity-50" : ""
      }`}
    >
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        data-hover-disabled={checked || disabled ? "true" : undefined}
        onClick={() => {
          if (!disabled) {
            onChange(!checked);
          }
        }}
        style={checked ? { background: "var(--ambient-accent, #D97706)" } : undefined}
        className={`quartz-hover-surface relative w-9 h-5 rounded-full flex items-center p-0.5 shadow-[inset_0_1px_1px_rgba(15,23,42,0.10)] border outline-none focus-visible:ring-2 focus-visible:ring-slate-900/25 dark:focus-visible:ring-white/30 disabled:pointer-events-none ${
          checked
            ? "border-transparent"
            : "bg-slate-900/[0.14] dark:bg-white/[0.14] border-slate-900/[0.10] dark:border-white/[0.12]"
        }`}
      >
        <motion.div
          initial={false}
          animate={{ x: checked ? 16 : 0 }}
          transition={{ type: "spring", stiffness: 500, damping: 32 }}
          className="relative z-10 w-4 h-4 rounded-full bg-white dark:bg-slate-100 shadow-[0_1px_2.5px_rgba(15,23,42,0.18)] pointer-events-none transform-gpu"
        />
      </button>
      {label && (
        <span
          onClick={() => {
            if (!disabled) onChange(!checked);
          }}
          className="text-xs font-medium text-slate-700 dark:text-slate-200"
        >
          {label}
        </span>
      )}
    </div>
  );
};
