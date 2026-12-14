import React from "react";
import { motion } from "framer-motion";
import { COLLAPSE_EASE } from "./toolbarPalette";

export const PrevGlyph: React.FC = () => (
  <svg className="relative z-10 pointer-events-none" width="13.5" height="13.5" viewBox="0 0 24 24" fill="currentColor">
    <path d="M6 5.5a1 1 0 0 0-1 1v11a1 1 0 1 0 2 0v-11a1 1 0 0 0-1-1Zm13.4 1.1A1.1 1.1 0 0 0 17.8 6l-8.4 4.9a1.2 1.2 0 0 0 0 2.2l8.4 4.9a1.1 1.1 0 0 0 1.6-1V6.6Z" />
  </svg>
);

export const PlayPauseGlyph: React.FC<{ isPlaying: boolean }> = ({ isPlaying }) =>
  isPlaying ? (
    <svg className="relative z-10 pointer-events-none" width="12.5" height="12.5" viewBox="0 0 24 24" fill="currentColor">
      <rect x="6" y="4.5" width="4.2" height="15" rx="2" />
      <rect x="13.8" y="4.5" width="4.2" height="15" rx="2" />
    </svg>
  ) : (
    <svg className="relative z-10 pointer-events-none translate-x-[0.5px]" width="12.5" height="12.5" viewBox="0 0 24 24" fill="currentColor">
      <path d="M6.8 4.8a1.4 1.4 0 0 1 2.1-1.2l11.2 6.8a1.4 1.4 0 0 1 0 2.4L8.9 19.6a1.4 1.4 0 0 1-2.1-1.2V4.8Z" />
    </svg>
  );

export const NextGlyph: React.FC = () => (
  <svg className="relative z-10 pointer-events-none" width="13.5" height="13.5" viewBox="0 0 24 24" fill="currentColor">
    <path d="M18 5.5a1 1 0 0 1 1 1v11a1 1 0 1 1-2 0v-11a1 1 0 0 1 1-1ZM4.6 6.6A1.1 1.1 0 0 1 6.2 6l8.4 4.9a1.2 1.2 0 0 1 0 2.2L6.2 18a1.1 1.1 0 0 1-1.6-1V6.6Z" />
  </svg>
);

export const ModeSwitchGlyph: React.FC<{ isTaskbar: boolean }> = ({ isTaskbar }) =>
  isTaskbar ? (
    <svg className="relative z-10 pointer-events-none" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="4" y="4" width="16" height="12" rx="2" />
      <path d="M8 20h8" />
      <path d="M12 10l3-3m0 0h-2.5m2.5 0v2.5" />
    </svg>
  ) : (
    <svg className="relative z-10 pointer-events-none" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 15h18" />
      <path d="M9 17.5h6" />
    </svg>
  );

export const FavoriteGlyph: React.FC<{ isFavorite: boolean }> = ({ isFavorite }) => (
  <svg className="relative z-10 pointer-events-none" width="14" height="14" viewBox="0 0 24 24" fill={isFavorite ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
  </svg>
);

export const CloseGlyph: React.FC = () => (
  <svg className="relative z-10 pointer-events-none" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </svg>
);

export const LockGlyph: React.FC<{ isLocked: boolean }> = ({ isLocked }) => (
  <svg className="relative z-10 pointer-events-none" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <rect x="5" y="11" width="14" height="10" rx="2" />
    <motion.path
      d="M8 11V7a4 4 0 0 1 8 0v4"
      initial={false}
      animate={{ pathLength: isLocked ? 0.76 : 1 }}
      transition={{ duration: 0.18, ease: COLLAPSE_EASE }}
    />
  </svg>
);
