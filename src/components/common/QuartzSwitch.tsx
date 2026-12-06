import React from "react";
import { motion } from "framer-motion";

/**
 * 拨杆开关组件。
 * 使用纯位移 `animate={{ x }}` 配合 `initial={false}` 而非 FLIP `layout`，避免父容器缩放期间圆点投影畸变。
 */
export const QuartzSwitch: React.FC<{
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  disabled?: boolean;
}> = ({ checked, onChange, label, disabled = false }) => {
  return (
    <label
      className={`inline-flex items-center gap-2.5 select-none ${
        disabled ? "opacity-50" : ""
      }`}
      onClick={(e) => {
        if (disabled) return;
        e.preventDefault();
        onChange(!checked);
      }}
    >
      <div
        style={checked ? { background: "var(--ambient-accent, #D97706)" } : undefined}
        className={`relative w-9 h-5 rounded-full transition-colors duration-200 ease-out flex items-center p-0.5 shadow-[inset_0_1px_1px_rgba(15,23,42,0.10)] border ${
          checked
            ? "border-transparent"
            : "bg-slate-900/[0.14] dark:bg-white/[0.14] hover:bg-slate-900/[0.20] dark:hover:bg-white/[0.22] border-slate-900/[0.10] dark:border-white/[0.12]"
        }`}
      >
        <motion.div
          initial={false}
          animate={{ x: checked ? 16 : 0 }}
          transition={{ type: "spring", stiffness: 500, damping: 32 }}
          className="w-4 h-4 rounded-full bg-white dark:bg-slate-100 shadow-[0_1px_2.5px_rgba(15,23,42,0.18)] pointer-events-none"
        />
      </div>
      {label && <span className="text-xs font-medium text-slate-700 dark:text-slate-200">{label}</span>}
    </label>
  );
};
