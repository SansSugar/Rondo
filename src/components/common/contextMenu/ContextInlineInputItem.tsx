import React, { useEffect, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";

export interface ContextInlineInputItemProps {
  placeholder: string;
  triggerLabel: string;
  triggerIcon?: React.ReactNode;
  onSubmit: (value: string) => Promise<void> | void;
  onClose: () => void;
  onEditingChange?: (editing: boolean) => void;
}

/**
 * 上下文菜单内联输入项（如「新建歌单并添加」）：支持中文输入法组合态保护与编辑态锁汇报。
 */
export const ContextInlineInputItem: React.FC<ContextInlineInputItemProps> = ({
  placeholder,
  triggerLabel,
  triggerIcon,
  onSubmit,
  onClose,
  onEditingChange,
}) => {
  const [isEditing, setIsEditing] = useState(false);
  const [val, setVal] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    onEditingChange?.(isEditing);
    return () => {
      if (isEditing) {
        onEditingChange?.(false);
      }
    };
  }, [isEditing, onEditingChange]);

  useEffect(() => {
    if (!isEditing) return;
    const rafId = requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(rafId);
  }, [isEditing]);

  const handleCommit = async () => {
    const trimmed = val.trim();
    if (!trimmed || isSubmitting) return;
    try {
      setIsSubmitting(true);
      await onSubmit(trimmed);
      onClose();
    } catch {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="relative w-full h-7">
      <AnimatePresence initial={false}>
        {!isEditing ? (
          <motion.button
            key="trigger"
            type="button"
            initial={{ opacity: 0, scale: 0.96 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.96 }}
            transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
            onClick={(e) => {
              e.stopPropagation();
              setIsEditing(true);
            }}
            className="group quartz-hover-surface quartz-hover-subtle absolute inset-0 w-full h-7 px-2 rounded-lg flex items-center justify-between text-left text-xs text-slate-700 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white transition-colors duration-150 focus:outline-none select-none transform-gpu"
          >
            <div className="relative z-10 flex items-center gap-2 min-w-0 flex-1">
              {triggerIcon && (
                <span className="shrink-0 w-4 h-4 flex items-center justify-center text-slate-500 dark:text-slate-400">
                  {triggerIcon}
                </span>
              )}
              <span className="truncate flex-1 font-medium">{triggerLabel}</span>
            </div>
          </motion.button>
        ) : (
          <motion.div
            key="input"
            initial={{ opacity: 0, scaleX: 0.88, scaleY: 0.92 }}
            animate={{ opacity: 1, scaleX: 1, scaleY: 1 }}
            exit={{ opacity: 0, scaleX: 0.88, scaleY: 0.92 }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            style={{ transformOrigin: "left center" }}
            onClick={(e) => e.stopPropagation()}
            className="absolute inset-0 flex items-center px-0.5 transform-gpu"
          >
            <input
              ref={inputRef}
              type="text"
              placeholder={placeholder}
              value={val}
              disabled={isSubmitting}
              onChange={(e) => setVal(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  if (e.nativeEvent.isComposing) return;
                  e.stopPropagation();
                  handleCommit();
                } else if (e.key === "Escape") {
                  if (e.nativeEvent.isComposing) return;
                  e.stopPropagation();
                  setIsEditing(false);
                }
              }}
              onBlur={() => {
                if (!val.trim() && !isSubmitting) {
                  setIsEditing(false);
                }
              }}
              style={{
                caretColor: "var(--ambient-accent, #D97706)",
              }}
              className="quartz-input w-full h-6 px-2 text-[11px] rounded-lg"
            />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
