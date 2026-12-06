import React, { useState } from "react";
import { motion, AnimatePresence, MotionValue, useMotionValue, useTransform } from "framer-motion";
import {
  LibraryBaseOrder,
  LibraryViewSortState,
  LibraryVisualSortField,
  SortDirection,
} from "../../../types/settings";
import { isSortableCategory } from "../../../utils/trackSort";
import { useTranslation } from "../../../i18n";
import { useResolvedTheme } from "../../../utils/theme";
import { BATCH_ADD_DRAWER_WIDTH } from "../BatchAddTracksPopover";

// 表头第一列 # ↔ 复选框四线同源 SVG 拓扑变形路径（20×20 坐标系，中心 (10,10)，外框 15×15px / rx=4.5px）
const HEADER_COL1_PATHS = {
  hash: {
    top: "M 5.8 8.25 C 6.4 8.25 6.8 8.25 7.4 8.25 L 12.6 8.25 C 13.2 8.25 13.6 8.25 14.2 8.25",
    bottom: "M 5.5 11.75 C 6.1 11.75 6.5 11.75 7.1 11.75 L 12.3 11.75 C 12.9 11.75 13.3 11.75 13.9 11.75",
    left: "M 8.75 5.5 L 7.75 14.5",
    right: "M 12.25 5.5 L 11.25 14.5",
  },
  checkbox: {
    top: "M 3 7 C 3 4.79 4.79 3 7 3 L 13 3 C 15.21 3 17 4.79 17 7",
    bottom: "M 3 13 C 3 15.21 4.79 17 7 17 L 13 17 C 15.21 17 17 15.21 17 13",
    left: "M 3 7 L 3 13",
    right: "M 17 7 L 17 13",
  },
} as const;

const MORPH_LINE_TRANSITION = {
  duration: 0.24,
  ease: [0.22, 1, 0.36, 1] as const,
};

const SORT_ARROW_SPRING = {
  type: "spring" as const,
  stiffness: 440,
  damping: 24,
  mass: 0.75,
};

const SORT_ARROW_AXIS_SPRING = {
  type: "spring" as const,
  stiffness: 460,
  damping: 30,
  mass: 0.65,
};

/**
 * 表头排序方向指示器：
 * 全状态统一采用同源竖轴 3 基元（↕ / ↑ / ↓）与主题动态色（--ambient-accent）：
 * - 未排序悬浮：上下双尖角同时展开（48% 动态主题色）提示可排序；
 * - 升序 / 降序 / 恢复默认：统一通过上、下尖角沿竖杆中轴收放与透明度切换完成过渡，文字与竖杆保持静止。
 */
const AnimatedSortArrow: React.FC<{
  direction: SortDirection | null;
  isHovered: boolean;
}> = ({ direction, isHovered }) => {
  const isVisible = direction !== null || isHovered;
  const showTop = direction === null || direction === "asc";
  const showBottom = direction === null || direction === "desc";
  const targetOpacity = direction !== null ? 1 : 0.48;

  return (
    <AnimatePresence initial={false}>
      {isVisible && (
        <motion.span
          key="sort-indicator"
          initial={{ opacity: 0, scale: 0.68 }}
          animate={{
            opacity: targetOpacity,
            scale: 1,
            transition: {
              opacity: { duration: 0.16, ease: [0.22, 1, 0.36, 1] },
              scale: SORT_ARROW_AXIS_SPRING,
            },
          }}
          exit={{
            opacity: 0,
            scale: 0.68,
            transition: { duration: 0.14, ease: [0.4, 0, 0.2, 1] },
          }}
          style={{ color: "var(--ambient-accent, #D97706)" }}
          className="relative inline-flex items-center justify-center w-3 h-3 shrink-0 transform-gpu pointer-events-none"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="overflow-visible"
          >
            {/* 居中定轴竖杆：三态共用，切换期间稳固锚定 */}
            <line x1="12" y1="5" x2="12" y2="19" />

            {/* 上尖角：降序时沿竖杆向中心收拢淡出，双向 / 升序时展开 */}
            <motion.g
              initial={false}
              animate={{
                opacity: showTop ? 1 : 0,
                y: showTop ? 0 : 3.5,
                scale: showTop ? 1 : 0.58,
              }}
              transition={{
                opacity: { duration: 0.14, ease: [0.22, 1, 0.36, 1] },
                y: SORT_ARROW_AXIS_SPRING,
                scale: SORT_ARROW_AXIS_SPRING,
              }}
              style={{ transformBox: "view-box", transformOrigin: "12px 7px" }}
            >
              <polyline points="7.5 9.5 12 5 16.5 9.5" />
            </motion.g>

            {/* 下尖角：升序时沿竖杆向中心收拢淡出，双向 / 降序时展开 */}
            <motion.g
              initial={false}
              animate={{
                opacity: showBottom ? 1 : 0,
                y: showBottom ? 0 : -3.5,
                scale: showBottom ? 1 : 0.58,
              }}
              transition={{
                opacity: { duration: 0.14, ease: [0.22, 1, 0.36, 1] },
                y: SORT_ARROW_AXIS_SPRING,
                scale: SORT_ARROW_AXIS_SPRING,
              }}
              style={{ transformBox: "view-box", transformOrigin: "12px 17px" }}
            >
              <polyline points="7.5 14.5 12 19 16.5 14.5" />
            </motion.g>
          </svg>
        </motion.span>
      )}
    </AnimatePresence>
  );
};

/** 可排序表头列：整列触发悬浮提示双向箭头，无灰色悬浮背景框，点击时不缩放文字。 */
const SortableHeaderCell: React.FC<{
  field: LibraryVisualSortField;
  label: string;
  align: "left" | "center";
  className: string;
  direction: SortDirection | null;
  onSort: (field: LibraryVisualSortField) => void;
}> = React.memo(({ field, label, align, className, direction, onSort }) => {
  const { t } = useTranslation();
  const [isHovered, setIsHovered] = useState(false);
  const isSortedByThis = direction !== null;

  return (
    <button
      type="button"
      onClick={() => onSort(field)}
      onPointerEnter={() => setIsHovered(true)}
      onPointerLeave={() => setIsHovered(false)}
      aria-label={t("library.columns.sortBy", { label })}
      className={`${className} h-7 flex items-center gap-1 focus:outline-none hover:text-slate-800 dark:hover:text-[#F1F5F9] transition-colors duration-150 ${
        align === "center" ? "justify-center" : "justify-start"
      } ${isSortedByThis ? "text-slate-800 dark:text-[#F1F5F9]" : ""}`}
    >
      {align === "center" ? (
        <span className="relative inline-flex items-center">
          <span className="truncate">{label}</span>
          <span className="absolute left-full ml-1 top-1/2 -translate-y-1/2 flex items-center">
            <AnimatedSortArrow direction={direction} isHovered={isHovered} />
          </span>
        </span>
      ) : (
        <>
          <span className="truncate">{label}</span>
          <span className="flex items-center">
            <AnimatedSortArrow direction={direction} isHovered={isHovered} />
          </span>
        </>
      )}
    </button>
  );
});

/**
 * 表头第一列四线同源变形单元格：
 * 使用 4 条同源三次贝塞尔 SVG 路径绘制 `#` 号，切换至复选框模式时向外推开、扶正并卷曲闭合成 15×15px 圆角框；
 * 非复选框模式且当前视图支持排序时，点击 `#` 可在「按添加时间」与「按音轨序号」数据层基准排序间切换并触发 180° 弹簧旋转。
 */
const HeaderCol1MorphCell: React.FC<{
  isCheckboxActive: boolean;
  isChecked: boolean;
  isIndeterminate?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  onClick?: () => void;
  isSortable?: boolean;
  baseOrder?: LibraryBaseOrder;
  isVisualSortActive?: boolean;
  onToggleBaseOrder?: () => void;
}> = React.memo(({
  isCheckboxActive,
  isChecked,
  isIndeterminate = false,
  disabled = false,
  ariaLabel,
  onClick,
  isSortable = false,
  baseOrder = "added",
  isVisualSortActive = false,
  onToggleBaseOrder,
}) => {
  const { t } = useTranslation();
  const [isHovered, setIsHovered] = useState(false);
  const isDark = useResolvedTheme() === "dark";
  const isFilled = isCheckboxActive && (isChecked || isIndeterminate);
  const canToggleBase = !isCheckboxActive && isSortable && Boolean(onToggleBaseOrder);
  const isTrackNumberBaseline =
    !isCheckboxActive && isSortable && !isVisualSortActive && baseOrder === "track_number";
  const targetShapes = isCheckboxActive ? HEADER_COL1_PATHS.checkbox : HEADER_COL1_PATHS.hash;
  const strokeColor = isCheckboxActive
    ? isHovered && !disabled
      ? "#94A3B8"
      : isDark
        ? "rgba(255, 255, 255, 0.28)"
        : "#CBD5E1"
    : isTrackNumberBaseline
    ? "var(--ambient-accent, #D97706)"
    : canToggleBase && isHovered
    ? isDark
      ? "#F1F5F9"
      : "#0F172A"
    : isDark
      ? "#94A3B8"
      : "#64748B";

  return (
    <motion.button
      type="button"
      tabIndex={isCheckboxActive || canToggleBase ? 0 : -1}
      disabled={isCheckboxActive ? disabled : false}
      onClick={isCheckboxActive ? onClick : canToggleBase ? onToggleBaseOrder : undefined}
      onPointerEnter={() => setIsHovered(true)}
      onPointerLeave={() => setIsHovered(false)}
      whileTap={canToggleBase || (isCheckboxActive && !disabled) ? { scale: 0.84 } : undefined}
      transition={{ duration: 0.12, ease: "easeOut" }}
      aria-label={
        isCheckboxActive
          ? ariaLabel || t("library.columns.selectAll")
          : canToggleBase
          ? t("library.columns.toggleBaseOrder")
          : t("library.columns.index")
      }
      className={`relative w-6 h-6 rounded-[7px] flex items-center justify-center focus:outline-none transform-gpu ${
        isCheckboxActive
          ? "disabled:opacity-40 cursor-pointer"
          : canToggleBase
          ? "quartz-hover-surface quartz-hover-subtle cursor-pointer"
          : "pointer-events-none"
      }`}
    >
      {/* 未选中白瓷内凹底板：随四条框线围合同步显现（无自身 border，避免与 SVG 四线边框双重叠加） */}
      <motion.div
        aria-hidden="true"
        initial={false}
        animate={{
          opacity: isCheckboxActive && !isFilled ? 1 : 0,
          scale: isCheckboxActive ? 1 : 0.78,
        }}
        transition={{ duration: 0.16, delay: isCheckboxActive ? 0.04 : 0, ease: [0.22, 1, 0.36, 1] }}
        className="relative z-10 w-[15px] h-[15px] rounded-[4.5px] bg-white dark:bg-white/[0.08] shadow-[inset_0_1px_1.5px_rgba(15,23,42,0.05),0_1px_0.5px_rgba(255,255,255,0.9)] dark:shadow-[inset_0_1px_1.5px_rgba(0,0,0,0.3)] pointer-events-none transform-gpu"
      />

      {/* 四根同源 SVG 线条：# ↔ 15×15px 圆角复选框外框；切换基准排序时执行 180° 弹簧旋钮反馈 */}
      <motion.div
        aria-hidden="true"
        initial={false}
        animate={{
          rotate: !isCheckboxActive && baseOrder === "track_number" ? 180 : 0,
        }}
        transition={SORT_ARROW_SPRING}
        className="absolute inset-0 z-10 m-auto w-5 h-5 flex items-center justify-center pointer-events-none transform-gpu"
      >
        <svg
          width="20"
          height="20"
          viewBox="0 0 20 20"
          fill="none"
          style={{ color: strokeColor }}
          className="overflow-visible transition-colors duration-150"
        >
          <motion.path
            initial={false}
            animate={{
              d: targetShapes.top,
              strokeWidth: isCheckboxActive ? 1.05 : 1.45,
              opacity: isFilled ? 0 : 1,
            }}
            transition={MORPH_LINE_TRANSITION}
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <motion.path
            initial={false}
            animate={{
              d: targetShapes.bottom,
              strokeWidth: isCheckboxActive ? 1.05 : 1.45,
              opacity: isFilled ? 0 : 1,
            }}
            transition={MORPH_LINE_TRANSITION}
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <motion.path
            initial={false}
            animate={{
              d: targetShapes.left,
              strokeWidth: isCheckboxActive ? 1.05 : 1.45,
              opacity: isFilled ? 0 : 1,
            }}
            transition={MORPH_LINE_TRANSITION}
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <motion.path
            initial={false}
            animate={{
              d: targetShapes.right,
              strokeWidth: isCheckboxActive ? 1.05 : 1.45,
              opacity: isFilled ? 0 : 1,
            }}
            transition={MORPH_LINE_TRANSITION}
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </motion.div>

      {/* 勾选 / 半选实心强调态覆盖层（与列表行复选框保持 100% 一致的环境强调色材质） */}
      <motion.div
        aria-hidden="true"
        initial={false}
        animate={{
          opacity: isFilled ? 1 : 0,
          scale: isFilled ? 1 : 0.85,
        }}
        transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
        style={{
          backgroundColor: "var(--ambient-accent, #0F172A)",
          borderColor: "var(--ambient-accent, #0F172A)",
          boxShadow:
            "0 1px 2.5px var(--ambient-glow, rgba(15, 23, 42, 0.15)), inset 0 1px 0.5px rgba(255, 255, 255, 0.35)",
        }}
        className="absolute inset-0 z-10 m-auto w-[15px] h-[15px] rounded-[4.5px] border flex items-center justify-center text-white pointer-events-none transform-gpu"
      >
        {isChecked ? (
          <svg
            width="9.5"
            height="9.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="3.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <polyline points="20 6 9 17 4 12" />
          </svg>
        ) : isIndeterminate ? (
          <svg
            width="9.5"
            height="9.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="3.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
        ) : null}
      </motion.div>
    </motion.button>
  );
});

export interface LibraryTableHeaderProps {
  candidateMode: boolean;
  drawerWidthMv?: MotionValue<number>;
  activeCategory: string;
  isBatchSelectMode: boolean;
  currentSortState: LibraryViewSortState | null;
  isAllSelectableChecked: boolean;
  isAllBatchChecked: boolean;
  isBatchIndeterminate: boolean;
  candidatesCount: number;
  filteredTracksCount: number;
  onToggleSelectAll: () => void;
  onToggleAllBatchTracks: () => void;
  onVisualSort: (field: LibraryVisualSortField) => void;
  onToggleBaseOrder: () => void;
}

// 共享表头：供常规列表常驻锚定，及空歌单候选态一体化入场复用
export const LibraryTableHeader: React.FC<LibraryTableHeaderProps> = ({
  candidateMode,
  drawerWidthMv,
  activeCategory,
  isBatchSelectMode,
  currentSortState,
  isAllSelectableChecked,
  isAllBatchChecked,
  isBatchIndeterminate,
  candidatesCount,
  filteredTracksCount,
  onToggleSelectAll,
  onToggleAllBatchTracks,
  onVisualSort,
  onToggleBaseOrder,
}) => {
  const { t } = useTranslation();
  const isDark = useResolvedTheme() === "dark";
  const isCheckboxActive = candidateMode || isBatchSelectMode;
  const canClickSort = !candidateMode && isSortableCategory(activeCategory);
  const activeVisualSort = canClickSort ? currentSortState?.visualSort ?? null : null;

  const fallbackDrawerWidthMv = useMotionValue(candidateMode ? BATCH_ADD_DRAWER_WIDTH : 0);
  const activeDrawerWidthMv = drawerWidthMv ?? fallbackDrawerWidthMv;

  // 始终保持 8 列轨道并与右侧抽屉宽度同一时钟插值，避免 8↔6 列离散跳变在动画首帧引发反向位移
  const parseDrawerWidth = (width: number | string) =>
    typeof width === "number" ? width : parseFloat(String(width)) || 0;

  const gridTemplateColumns = useTransform(activeDrawerWidthMv, (width) => {
    const p = Math.min(1, Math.max(0, parseDrawerWidth(width) / BATCH_ADD_DRAWER_WIDTH));
    if (p <= 0) {
      return "32px 40px 21fr 21fr 19fr 13fr 13fr 13fr";
    }
    if (p >= 1) {
      return "32px 40px 28fr 28fr 26fr 18fr 0fr 0fr";
    }
    const titleFr = (21 + 7 * p).toFixed(3);
    const albumFr = (21 + 7 * p).toFixed(3);
    const artistFr = (19 + 7 * p).toFixed(3);
    const durationFr = (13 + 5 * p).toFixed(3);
    const extraFr = (13 * (1 - p)).toFixed(3);
    return `32px 40px ${titleFr}fr ${albumFr}fr ${artistFr}fr ${durationFr}fr ${extraFr}fr ${extraFr}fr`;
  });

  // 后两列在轨道被压窄裁切文字前完成淡出，展开时待空间打开后再淡入
  const extraColOpacity = useTransform(activeDrawerWidthMv, (width) => {
    const w = parseDrawerWidth(width);
    return Math.min(1, Math.max(0, 1 - w / 72));
  });

  const renderHeaderCol = (
    field: LibraryVisualSortField,
    label: string,
    align: "left" | "center",
    className: string
  ) => {
    if (!canClickSort) {
      return (
        <div
          className={`${className} h-7 flex items-center ${
            align === "center" ? "justify-center" : "justify-start"
          }`}
        >
          <span className="truncate">{label}</span>
        </div>
      );
    }
    const arrowDirection = activeVisualSort?.field === field ? activeVisualSort.direction : null;

    return (
      <SortableHeaderCell
        field={field}
        label={label}
        align={align}
        className={className}
        direction={arrowDirection}
        onSort={onVisualSort}
      />
    );
  };

  return (
    <div
      style={{ scrollbarGutter: "stable" }}
      className="px-3 pt-1.5 h-[42px] shrink-0 overflow-y-auto overflow-x-hidden select-none z-20 custom-scrollbar"
    >
      <motion.div
        style={{
          background: isDark
            ? "hsla(var(--ambient-hue, 38), calc(14% * var(--ambient-sat, 1)), 14%, 0.94)"
            : "hsla(var(--ambient-hue, 38), calc(12% * var(--ambient-sat, 1)), 97.5%, 0.96)",
          gridTemplateColumns,
        }}
        className="grid items-center h-9 px-1 text-[11px] text-[#64748B] dark:text-[#94A3B8] font-semibold uppercase tracking-wider border border-slate-900/[0.07] dark:border-white/[0.08] shadow-[inset_0_1px_0_rgba(255,255,255,0.95),0_1px_2px_rgba(15,23,42,0.015)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.05),0_1px_2px_rgba(0,0,0,0.3)] rounded-[10px] w-full"
      >
        <div className="w-[32px] px-1 flex items-center justify-center">
          <HeaderCol1MorphCell
            isCheckboxActive={isCheckboxActive}
            isChecked={candidateMode ? isAllSelectableChecked : isAllBatchChecked}
            isIndeterminate={!candidateMode && isBatchIndeterminate}
            disabled={candidateMode ? candidatesCount === 0 : filteredTracksCount === 0}
            ariaLabel={
              candidateMode
                ? isAllSelectableChecked
                  ? t("library.columns.deselectAll")
                  : t("library.columns.selectAllCandidates")
                : isAllBatchChecked
                ? t("library.columns.deselectAll")
                : t("library.columns.selectAllVisible")
            }
            onClick={candidateMode ? onToggleSelectAll : onToggleAllBatchTracks}
            isSortable={canClickSort}
            baseOrder={currentSortState?.baseOrder ?? "added"}
            isVisualSortActive={Boolean(activeVisualSort)}
            onToggleBaseOrder={onToggleBaseOrder}
          />
        </div>

        <div className="w-[40px] px-1" />

        {renderHeaderCol("title", t("library.columns.title"), "left", "px-3 text-left truncate min-w-0")}

        {renderHeaderCol("album", t("library.columns.album"), "left", "px-3 text-left truncate min-w-0")}

        {renderHeaderCol("artist", t("library.columns.artist"), "left", "px-3 text-left truncate min-w-0")}

        {renderHeaderCol("duration", t("library.columns.duration"), "center", "px-1 text-center whitespace-nowrap overflow-hidden min-w-0")}

        <motion.div
          aria-hidden={candidateMode}
          style={{ opacity: extraColOpacity }}
          className="text-center whitespace-nowrap overflow-hidden min-w-0"
        >
          <span className="px-1">{t("library.columns.favorite")}</span>
        </motion.div>

        <motion.div
          aria-hidden={candidateMode}
          style={{ opacity: extraColOpacity }}
          className="text-center whitespace-nowrap overflow-hidden min-w-0"
        >
          <span className="px-1">{t("library.columns.format")}</span>
        </motion.div>
      </motion.div>
    </div>
  );
};
