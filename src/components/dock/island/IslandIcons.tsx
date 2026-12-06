import { motion } from "framer-motion";
import type { PlayMode } from "../../../stores/useLibraryStore";
import { DockItemId, MOTION_CONFIG } from "./constants";

export const renderSpeakerIcon = (mutedState: boolean, size: number) => {
  const sw = size <= 14 ? 1.95 : 1.8;
  return mutedState ? (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={sw}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
      <line x1="22" y1="9.5" x2="16" y2="15.5" />
      <line x1="16" y1="9.5" x2="22" y2="15.5" />
    </svg>
  ) : (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={sw}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {/* 原始路径 x 范围 [2, 21.5]，右移 0.25 使其在圆钮内水平居中 */}
      <g transform="translate(0.25, 0)">
        <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
        <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
        <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
      </g>
    </svg>
  );
};

export const renderDesktopLyricIcon = (active: boolean, withMotion = false) => {
  const svgProps = active
    ? {
        width: 16.5,
        height: 16.5,
        viewBox: "0 0 24 24",
        fill: "var(--ambient-accent, #0F172A)",
      }
    : {
        width: 16.5,
        height: 16.5,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.8,
        strokeLinecap: "round" as const,
        strokeLinejoin: "round" as const,
      };

  const content = active ? (
    <path d="M19.5 3h-15A2.5 2.5 0 0 0 2 5.5v15.2a.8.8 0 0 0 1.36.57L6.8 18h12.7A2.5 2.5 0 0 0 22 15.5v-10A2.5 2.5 0 0 0 19.5 3Zm-3 9.75h-9a.9.9 0 0 1 0-1.8h9a.9.9 0 0 1 0 1.8Zm2-3.75h-11a.9.9 0 0 1 0-1.8h11a.9.9 0 0 1 0 1.8Z" />
  ) : (
    <>
      <path d="M21 14a2 2 0 0 1-2 2H7.5L3.5 20V5.5a2 2 0 0 1 2-2H19a2 2 0 0 1 2 2Z" />
      <line x1="8" y1="8.5" x2="16.5" y2="8.5" strokeWidth="1.65" />
      <line x1="8" y1="12" x2="13.5" y2="12" strokeWidth="1.65" />
    </>
  );

  if (withMotion) {
    return (
      <motion.svg
        initial={false}
        animate={{ scale: active ? [0.82, 1.1, 1] : [1.06, 0.92, 1] }}
        transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
        className="transition-colors duration-150 ease-out"
        {...svgProps}
      >
        {content}
      </motion.svg>
    );
  }

  return <svg {...svgProps}>{content}</svg>;
};

export const renderModeIcon = (mode: PlayMode) => {
  switch (mode) {
    case "repeat-all":
      return (
        <svg
          width="16.5"
          height="16.5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="m17 2 4 4-4 4" />
          <path d="M3 11v-1a4 4 0 0 1 4-4h14" />
          <path d="m7 22-4-4 4-4" />
          <path d="M21 13v1a4 4 0 0 1-4 4H3" />
        </svg>
      );
    case "repeat-one":
      return (
        <svg
          width="16.5"
          height="16.5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="m17 2 4 4-4 4" />
          <path d="M3 11v-1a4 4 0 0 1 4-4h14" />
          <path d="m7 22-4-4 4-4" />
          <path d="M21 13v1a4 4 0 0 1-4 4H3" />
          <path d="M11 9.5h1.5v5" strokeWidth="2" />
        </svg>
      );
    case "shuffle":
      return (
        <svg
          width="16.5"
          height="16.5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="m18 2 4 4-4 4" />
          <path d="m18 14 4 4-4 4" />
          <path d="M2 18h1.973a4 4 0 0 0 3.3-1.7l5.454-8.6a4 4 0 0 1 3.3-1.7H22" />
          <path d="M2 6h1.972a4 4 0 0 1 3.6 2.2" />
          <path d="M22 18h-6.027a4 4 0 0 1-3.3-1.7l-1.346-2.1" />
        </svg>
      );
    case "sequential":
      return (
        <svg
          width="16.5"
          height="16.5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <line x1="3" y1="6" x2="16" y2="6" />
          <polyline points="13 3 16 6 13 9" />
          <line x1="3" y1="12" x2="19" y2="12" />
          <polyline points="16 9 19 12 16 15" />
          <line x1="3" y1="18" x2="14" y2="18" />
          <polyline points="11 15 14 18 11 21" />
        </svg>
      );
    case "single-stop":
      return (
        <svg
          width="16.5"
          height="16.5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <line x1="3" y1="12" x2="16" y2="12" />
          <polyline points="12 8 16 12 12 16" />
          <line x1="20" y1="7" x2="20" y2="17" strokeWidth="2.2" />
        </svg>
      );
  }
};

export const renderPrevGlyph = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
    <path d="M6 5.5a1 1 0 0 0-1 1v11a1 1 0 1 0 2 0v-11a1 1 0 0 0-1-1Zm13.4 1.1A1.1 1.1 0 0 0 17.8 6l-8.4 4.9a1.2 1.2 0 0 0 0 2.2l8.4 4.9a1.1 1.1 0 0 0 1.6-1V6.6Z" />
  </svg>
);

export const renderNextGlyph = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
    <path d="M18 5.5a1 1 0 0 1 1 1v11a1 1 0 1 1-2 0v-11a1 1 0 0 1 1-1ZM4.6 6.6A1.1 1.1 0 0 1 6.2 6l8.4 4.9a1.2 1.2 0 0 1 0 2.2L6.2 18a1.1 1.1 0 0 1-1.6-1V6.6Z" />
  </svg>
);

export const renderPlayPauseGlyph = (playing: boolean) =>
  playing ? (
    <svg width="15.5" height="15.5" viewBox="0 0 24 24" fill="currentColor">
      <rect x="6" y="4.5" width="4.2" height="15" rx="2" />
      <rect x="13.8" y="4.5" width="4.2" height="15" rx="2" />
    </svg>
  ) : (
    <svg width="15.5" height="15.5" viewBox="0 0 24 24" fill="currentColor" className="ml-0.5">
      <path d="M6.8 4.8a1.4 1.4 0 0 1 2.1-1.2l11.2 6.8a1.4 1.4 0 0 1 0 2.4L8.9 19.6a1.4 1.4 0 0 1-2.1-1.2V4.8Z" />
    </svg>
  );

export const renderEqIcon = () => (
  <svg width="16.5" height="16.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <line x1="5" y1="20" x2="5" y2="14.5" /><line x1="5" y1="9.5" x2="5" y2="4" />
    <circle cx="5" cy="12" r="2" />
    <line x1="12" y1="20" x2="12" y2="10.5" /><line x1="12" y1="5.5" x2="12" y2="4" />
    <circle cx="12" cy="8" r="2" />
    <line x1="19" y1="20" x2="19" y2="17.5" /><line x1="19" y1="12.5" x2="19" y2="4" />
    <circle cx="19" cy="15" r="2" />
  </svg>
);

export const renderLibraryIcon = () => (
  <svg width="16.5" height="16.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="9.5" />
    <circle cx="12" cy="12" r="2.6" />
    <path d="M12 6a6 6 0 0 1 6 6" />
  </svg>
);

export const renderMoreIcon = () => (
  <svg width="16.5" height="16.5" viewBox="0 0 24 24" fill="currentColor">
    <circle cx="5.5" cy="12" r="1.6" />
    <circle cx="12" cy="12" r="1.6" />
    <circle cx="18.5" cy="12" r="1.6" />
  </svg>
);

export const renderSettingsIcon = () => (
  <svg width="16.5" height="16.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
    <circle cx="12" cy="12" r="3" />
  </svg>
);

// 使用固定 pathLength 的 SVG 虚线绘制插槽轮廓，避免 CSS dashed 边框圆角接缝不均
export const renderDockSlotSvg = (
  isPlayback: boolean,
  isDark: boolean,
  isFlowing: boolean = true
) => {
  const bw = MOTION_CONFIG.borderWidth;
  const strokeColor = isDark
    ? `rgba(226, 232, 240, ${MOTION_CONFIG.borderOpacity})`
    : `rgba(15, 23, 42, ${MOTION_CONFIG.borderOpacity})`;
  const dash = MOTION_CONFIG.dashPattern || "4 4";

  if (!isPlayback) {
    const size = MOTION_CONFIG.singleSlotSize;
    const r = Math.max(1, (size - bw) / 2);
    return (
      <svg
        className={isFlowing ? "dock-slot-svg is-rotating" : "dock-slot-svg"}
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
      >
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          pathLength={120}
          fill="none"
          stroke={strokeColor}
          strokeWidth={bw}
          strokeDasharray={dash}
          strokeLinecap="round"
          className="dock-slot-svg-stroke"
        />
      </svg>
    );
  } else {
    const w = MOTION_CONFIG.playbackSlotWidth;
    const h = MOTION_CONFIG.playbackSlotHeight;
    const rx = Math.max(1, (h - bw) / 2);
    return (
      <svg
        className="dock-slot-svg"
        width={w}
        height={h}
        viewBox={`0 0 ${w} ${h}`}
      >
        <rect
          x={bw / 2}
          y={bw / 2}
          width={Math.max(1, w - bw)}
          height={Math.max(1, h - bw)}
          rx={rx}
          ry={rx}
          pathLength={120}
          fill="none"
          stroke={strokeColor}
          strokeWidth={bw}
          strokeDasharray={dash}
          strokeLinecap="round"
          className={isFlowing ? "dock-slot-svg-stroke is-flowing" : "dock-slot-svg-stroke"}
        />
      </svg>
    );
  }
};

export interface DockIconRenderState {
  isPlaying: boolean;
  playMode: PlayMode;
  isLiked: boolean;
  isMuted: boolean;
  volume: number;
  isDesktopLyricActive: boolean;
}

export const renderDockIconOnly = (id: DockItemId, state: DockIconRenderState) => {
  switch (id) {
    case "playback":
      return (
        <div className="quartz-playback-group pointer-events-none">
          <span className="quartz-icon-btn">{renderPrevGlyph()}</span>
          <span className="quartz-play-btn">{renderPlayPauseGlyph(state.isPlaying)}</span>
          <span className="quartz-icon-btn">{renderNextGlyph()}</span>
        </div>
      );
    case "mode":
      return <span className="quartz-icon-btn">{renderModeIcon(state.playMode)}</span>;
    case "favorite":
      return (
        <span className="quartz-icon-btn">
          <svg
            width="16.5"
            height="16.5"
            viewBox="0 0 24 24"
            fill={state.isLiked ? "#EF4444" : "none"}
            stroke={state.isLiked ? "#EF4444" : "currentColor"}
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
          </svg>
        </span>
      );
    case "volume":
      return (
        <span className="quartz-icon-btn">
          {renderSpeakerIcon(state.isMuted || state.volume === 0, 16.5)}
        </span>
      );
    case "eq":
      return <span className="quartz-icon-btn">{renderEqIcon()}</span>;
    case "library":
      return <span className="quartz-icon-btn">{renderLibraryIcon()}</span>;
    case "desktop-lyric":
      return (
        <span className="quartz-icon-btn">
          {renderDesktopLyricIcon(state.isDesktopLyricActive, false)}
        </span>
      );
    case "more":
      return <span className="quartz-icon-btn">{renderMoreIcon()}</span>;
    case "settings":
      return <span className="quartz-icon-btn">{renderSettingsIcon()}</span>;
  }
};
