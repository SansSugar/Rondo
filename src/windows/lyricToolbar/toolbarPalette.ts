import React from "react";

export const COLLAPSE_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];
const ENTER_EASE: [number, number, number, number] = [0.16, 1, 0.3, 1];
const EXIT_EASE: [number, number, number, number] = [0.32, 0, 0.45, 1];
const FAST_EXIT_EASE: [number, number, number, number] = [0.4, 0, 1, 1];

export const TOOLBAR_LENGTH_PX = 224;
export const TOOLBAR_THICKNESS_PX = 34;

export interface ToolbarMotionSpec {
  fast: boolean;
  x: number;
  y: number;
}

export const TOOLBAR_CAPSULE_VARIANTS = {
  hidden: ({ x, y }: ToolbarMotionSpec) => ({
    opacity: 0,
    x,
    y,
    scale: 0.94,
  }),
  visible: {
    opacity: 1,
    x: 0,
    y: 0,
    scale: 1,
    transition: {
      opacity: { duration: 0.22, ease: ENTER_EASE },
      x: { duration: 0.22, ease: ENTER_EASE },
      y: { duration: 0.22, ease: ENTER_EASE },
      scale: { duration: 0.22, ease: ENTER_EASE },
    },
  },
  exit: ({ fast, x, y }: ToolbarMotionSpec) => {
    const duration = fast ? 0.095 : 0.18;
    const ease = fast ? FAST_EXIT_EASE : EXIT_EASE;
    return {
      opacity: 0,
      x,
      y,
      scale: 0.95,
      transition: {
        opacity: { duration, ease },
        x: { duration, ease },
        y: { duration, ease },
        scale: { duration, ease },
      },
    };
  },
};

export interface QuartzToolbarPalette {
  surfaceBackground: string;
  surfaceBorderColor: string;
  surfaceInnerShadow: string;
  outerShadow: string;
  playWellBg: string;
  playWellShadow: string;
  playDiscBg: string;
  playDiscHoverBg: string;
  playDiscBorder: string;
  playDiscHoverBorder: string;
  playDiscShadow: string;
  playDiscHoverShadow: string;
  hoverBg: string;
  dangerHoverBg: string;
  iconPrimary: string;
  iconPrimaryHover: string;
  iconPlaybackSub: string;
  iconNormal: string;
  iconHover: string;
  iconMuted: string;
  iconDangerHover: string;
  iconFavorite: string;
}

// 复刻主界面控制岛的石英釉面材质（高不透明度防透明独立窗透出桌面脏底）
export const LIGHT_TOOLBAR_PALETTE: QuartzToolbarPalette = {
  surfaceBackground:
    "linear-gradient(155deg, rgba(255, 255, 255, 0.98) 0%, hsla(var(--ambient-hue, 38), calc(38% * var(--ambient-sat, 1)), 96.5%, 0.96) 52%, rgba(255, 255, 255, 0.97) 100%)",
  surfaceBorderColor: "rgba(255, 255, 255, 0.92)",
  surfaceInnerShadow:
    "inset 0 1.25px 0.5px rgba(255, 255, 255, 0.98), inset 0 -1.5px 2px hsla(var(--ambient-hue, 38), calc(42% * var(--ambient-sat, 1)), 76%, 0.14)",
  outerShadow:
    "0 3px 8px -2px rgba(15, 23, 42, 0.15), 0 1.5px 3.5px -0.5px rgba(15, 23, 42, 0.08), 0 0 8px -1px hsla(var(--ambient-hue, 38), calc(46% * var(--ambient-sat, 1)), 60%, 0.12), 0 0 0 0.5px rgba(15, 23, 42, 0.11)",
  playWellBg: "rgba(15, 23, 42, 0.046)",
  playWellShadow:
    "inset 0 1.5px 3px rgba(15, 23, 42, 0.08), inset 0 0 0 0.5px rgba(15, 23, 42, 0.065), 0 1px 0 rgba(255, 255, 255, 0.90)",
  playDiscBg: "linear-gradient(155deg, #FFFFFF 0%, #F4F6FA 100%)",
  playDiscHoverBg: "linear-gradient(155deg, #FFFFFF 0%, #F8FAFC 100%)",
  playDiscBorder: "0.5px solid rgba(15, 23, 42, 0.09)",
  playDiscHoverBorder: "0.5px solid rgba(15, 23, 42, 0.13)",
  playDiscShadow:
    "0 2.5px 7px -1.5px rgba(15, 23, 42, 0.13), 0 1px 2.5px -0.5px rgba(15, 23, 42, 0.08), inset 0 1px 0.5px #FFFFFF, inset 0 -1px 1.5px rgba(15, 23, 42, 0.04)",
  playDiscHoverShadow:
    "0 3.5px 9px -1.5px rgba(15, 23, 42, 0.17), 0 1.5px 3.5px -0.5px rgba(15, 23, 42, 0.10), inset 0 1px 0.5px #FFFFFF, inset 0 -1px 1.5px rgba(15, 23, 42, 0.05)",
  hoverBg: "rgba(15, 23, 42, 0.06)",
  dangerHoverBg: "rgba(220, 38, 38, 0.08)",
  iconPrimary: "#0F172A",
  iconPrimaryHover: "#000000",
  iconPlaybackSub: "#1E293B",
  iconNormal: "#475569",
  iconHover: "#0F172A",
  iconMuted: "#64748B",
  iconDangerHover: "#DC2626",
  iconFavorite: "#EF4444",
};

export const DARK_TOOLBAR_PALETTE: QuartzToolbarPalette = {
  surfaceBackground:
    "linear-gradient(155deg, rgba(26, 34, 52, 0.96) 0%, hsla(var(--ambient-hue, 38), calc(28% * var(--ambient-sat, 1)), 14.5%, 0.96) 55%, rgba(17, 23, 38, 0.97) 100%)",
  surfaceBorderColor: "rgba(255, 255, 255, 0.14)",
  surfaceInnerShadow:
    "inset 0 1px 0.5px rgba(255, 255, 255, 0.20), inset 0 -1px 2px hsla(var(--ambient-hue, 38), calc(44% * var(--ambient-sat, 1)), 58%, 0.15)",
  outerShadow:
    "0 3.5px 9px -2px rgba(0, 0, 0, 0.52), 0 1.5px 4px -0.5px rgba(0, 0, 0, 0.34), 0 0 8px -1px hsla(var(--ambient-hue, 38), calc(46% * var(--ambient-sat, 1)), 54%, 0.14), 0 0 0 0.5px rgba(0, 0, 0, 0.45)",
  playWellBg: "rgba(0, 0, 0, 0.28)",
  playWellShadow:
    "inset 0 1.5px 3px rgba(0, 0, 0, 0.44), inset 0 0 0 0.5px rgba(255, 255, 255, 0.06), 0 1px 0 rgba(255, 255, 255, 0.09)",
  playDiscBg: "linear-gradient(150deg, #2B364D 0%, #1D2638 100%)",
  playDiscHoverBg: "linear-gradient(150deg, #323F59 0%, #222C41 100%)",
  playDiscBorder: "0.5px solid rgba(255, 255, 255, 0.18)",
  playDiscHoverBorder: "0.5px solid rgba(255, 255, 255, 0.24)",
  playDiscShadow:
    "0 3px 8px -1.5px rgba(0, 0, 0, 0.48), 0 1px 3px rgba(0, 0, 0, 0.30), inset 0 1px 0.5px rgba(255, 255, 255, 0.22), inset 0 -1px 1.5px rgba(0, 0, 0, 0.28)",
  playDiscHoverShadow:
    "0 4px 10px -1.5px rgba(0, 0, 0, 0.56), inset 0 1px 0.5px rgba(255, 255, 255, 0.28), inset 0 -1px 1.5px rgba(0, 0, 0, 0.30)",
  hoverBg: "rgba(255, 255, 255, 0.09)",
  dangerHoverBg: "rgba(239, 68, 68, 0.16)",
  iconPrimary: "#F8FAFC",
  iconPrimaryHover: "#FFFFFF",
  iconPlaybackSub: "#E2E8F0",
  iconNormal: "#94A3B8",
  iconHover: "#F8FAFC",
  iconMuted: "#94A3B8",
  iconDangerHover: "#F87171",
  iconFavorite: "#EF4444",
};

const toCssLength = (value: string | number | undefined): string => {
  if (value === undefined || value === null) return "0px";
  return typeof value === "number" ? `${value}px` : value;
};

/** 强制动画全周期输出 translate3d，防止终态退化为 transform: none 引起合成层降级与亚像素跳动。 */
export const gpuTranslateTemplate = ({
  x,
  y,
  scale,
}: {
  x?: string | number;
  y?: string | number;
  scale?: string | number;
}) => {
  const translate = `translate3d(${toCssLength(x)}, ${toCssLength(y)}, 0)`;
  return scale !== undefined && scale !== 1 ? `${translate} scale(${scale})` : translate;
};

export type ToolbarIconRole = "playbackSub" | "normal" | "lock" | "close" | "favorite";

export function buildToolbarIconBtnStyle(
  palette: QuartzToolbarPalette,
  isBtnHover: boolean,
  role: ToolbarIconRole,
  isFavorite: boolean,
  isLocked: boolean
): React.CSSProperties {
  let color: string;
  let hoverSurfaceBg = palette.hoverBg;
  if (role === "favorite" && isFavorite) {
    color = palette.iconFavorite;
  } else if (role === "close") {
    color = isBtnHover ? palette.iconDangerHover : palette.iconMuted;
    hoverSurfaceBg = palette.dangerHoverBg;
  } else if (role === "lock") {
    color = isLocked || isBtnHover ? palette.iconPrimary : palette.iconNormal;
  } else if (role === "playbackSub") {
    color = isBtnHover ? palette.iconHover : palette.iconPlaybackSub;
  } else {
    color = isBtnHover ? palette.iconHover : palette.iconNormal;
  }
  return {
    color,
    transition: "color 150ms cubic-bezier(0.4, 0, 0.2, 1)",
    "--hover-surface-bg": hoverSurfaceBg,
  } as React.CSSProperties;
}
