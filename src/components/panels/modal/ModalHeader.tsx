import React from "react";
import { motion, AnimatePresence } from "framer-motion";

const modalHeaderIconVariants = {
  initial: (dir: 1 | -1) => ({
    x: -dir * 10,
    scale: 0.84,
    rotate: -dir * 14,
    opacity: 0,
  }),
  animate: {
    x: 0,
    scale: 1,
    rotate: 0,
    opacity: 1,
    transition: {
      delay: 0.04,
      duration: 0.18,
      ease: [0.22, 1, 0.36, 1] as const,
    },
  },
  exit: (dir: 1 | -1) => ({
    x: dir * 10,
    scale: 0.84,
    rotate: dir * 14,
    opacity: 0,
    transition: {
      duration: 0.08,
      ease: [0.4, 0, 1, 1] as const,
    },
  }),
};

const modalHeaderSlideVariants = {
  initial: (dir: 1 | -1) => ({
    x: -dir * 14,
    opacity: 0,
  }),
  animate: {
    x: 0,
    opacity: 1,
    transition: {
      delay: 0.04,
      duration: 0.18,
      ease: [0.22, 1, 0.36, 1] as const,
    },
  },
  exit: (dir: 1 | -1) => ({
    x: dir * 14,
    opacity: 0,
    transition: {
      duration: 0.08,
      ease: [0.4, 0, 1, 1] as const,
    },
  }),
};

export interface ModalHeaderProps {
  id: "eq" | "library" | "settings";
  title: string;
  subtitle?: React.ReactNode;
  icon: React.ReactNode;
  headerRightExtra?: React.ReactNode;
  switchDir: 1 | -1;
  onClose: () => void;
}

/**
 * 主舞台二级面板方向感知顶栏：图标、标题与右侧扩展控件随面板切换方向做错峰横向滑换。
 */
export const ModalHeader: React.FC<ModalHeaderProps> = ({
  id,
  title,
  subtitle,
  icon,
  headerRightExtra,
  switchDir,
  onClose,
}) => {
  return (
    <div
      data-modal-header="true"
      style={{ background: "var(--quartz-modal-header-bg)" }}
      className="h-[52px] px-6 border-b border-slate-900/[0.085] dark:border-white/[0.085] flex items-center justify-between shrink-0"
    >
      <div className="flex items-center gap-2 min-w-0">
        <div className="relative w-5 h-5 shrink-0">
          <AnimatePresence initial={false} custom={switchDir}>
            <motion.div
              key={id}
              custom={switchDir}
              variants={modalHeaderIconVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              className="absolute inset-0 flex items-center justify-center text-[#1E293B] dark:text-slate-200 transform-gpu"
            >
              {icon}
            </motion.div>
          </AnimatePresence>
        </div>
        <div className="relative h-[22px] min-w-[140px] flex items-center">
          <AnimatePresence initial={false} custom={switchDir}>
            <motion.span
              key={id}
              custom={switchDir}
              variants={modalHeaderSlideVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              className="absolute left-0 top-0 bottom-0 flex items-center text-[15px] font-semibold tracking-tight text-[#0F172A] dark:text-slate-100 whitespace-nowrap transform-gpu"
            >
              {title}
            </motion.span>
          </AnimatePresence>
        </div>
        {subtitle && <div className="shrink-0">{subtitle}</div>}
      </div>

      <div className="flex items-center gap-3 shrink-0">
        <AnimatePresence initial={false} custom={switchDir}>
          {headerRightExtra && (
            <motion.div
              key={id}
              custom={switchDir}
              variants={modalHeaderSlideVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              className="flex items-center transform-gpu"
            >
              {headerRightExtra}
            </motion.div>
          )}
        </AnimatePresence>
        <motion.button
          type="button"
          whileHover={{ rotate: 90 }}
          whileTap={{ scale: 0.92 }}
          onClick={onClose}
          className="quartz-hover-surface quartz-hover-subtle w-7 h-7 rounded-full flex items-center justify-center text-slate-500 dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-white transition-colors"
        >
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.0"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="relative z-10"
          >
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </motion.button>
      </div>
    </div>
  );
};
