import React, { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { motion, AnimatePresence, useMotionValue, useSpring, useMotionTemplate, animate } from "framer-motion";
import { Track } from "../../types/library";
import { useLibraryStore } from "../../stores/useLibraryStore";
import { toThumbCoverUrl } from "../../utils/coverCache";
import {
  analyzeCoverCrop,
  CoverCropResult,
  getCachedCoverCrop,
} from "../../utils/coverEdgeAnalyzer";
import { preloadOtherThemeDeck, TurntableTheme } from "../../utils/vinylTexture";
import { CoverJacketFallbackArt } from "./turntable/TurntableFallbackArt";
import { useTurntableKinematics } from "./turntable/useTurntableKinematics";
import { VinylPlatterAssembly } from "./turntable/VinylPlatterAssembly";

export interface TurntableDeckProps {
  track: Track | null;
  coverUrl: string | null;
  isPlaying: boolean;
  suspended?: boolean;
  positionMs?: number;
  durationMs: number;
  /** 0~1 范围的低频能量；未传时由组件叶子 DOM 自行订阅实时总线驱动 --bass-energy */
  bassEnergy?: number;
  accentColor: string;
  accentGlow: string;
  isCoverLoading?: boolean;
}

const coverSleeveVariants = {
  initial: (dir: string) => ({
    opacity: 0,
    scale: dir === "direct" ? 1.0 : 1.12,
    x: dir === "next" ? 8 : dir === "prev" ? -8 : 0,
  }),
  animate: {
    opacity: 1,
    scale: 1.0,
    x: 0,
    transition: { type: "spring" as const, stiffness: 360, damping: 30, mass: 0.8 },
  },
  exit: (dir: string) => ({
    opacity: 0,
    scale: dir === "direct" ? 1.0 : 1.06,
    x: dir === "next" ? -8 : dir === "prev" ? 8 : 0,
    transition: { duration: 0.24, ease: "easeOut" as const },
  }),
};

/** 黑胶唱机舞台组件，支持封套展开与居中裸盘双形态切换、角速度惯性旋转与唱臂循迹。 */
const TurntableDeckInner: React.FC<TurntableDeckProps> = ({
  track,
  coverUrl,
  isPlaying,
  suspended = false,
  positionMs,
  durationMs,
  bassEnergy,
  accentColor: _accentColor,
  accentGlow,
  isCoverLoading: propCoverLoading,
}) => {
  const storeCoverLoading = useLibraryStore((s) => s.isCoverLoading);
  const isCoverLoading = propCoverLoading ?? storeCoverLoading;
  const switchDirection = useLibraryStore((s) => s.switchDirection);
  const switchSeq = useLibraryStore((s) => s.switchSeq);

  const [isFullVinylMode, setIsFullVinylMode] = useState<boolean>(false);

  const cardRef = useRef<HTMLDivElement>(null);
  const sleeveGlowRef = useRef<HTMLDivElement>(null);
  const cardRectRef = useRef<DOMRect | null>(null);

  const springConfig = { stiffness: 260, damping: 22 };
  const rotateX = useSpring(0, springConfig);
  const rotateY = useSpring(0, springConfig);
  const glareX = useMotionValue(50);
  const glareY = useMotionValue(50);
  const glareOpacity = useMotionValue(0);
  const glareOpacityCtrlRef = useRef<ReturnType<typeof animate> | null>(null);
  const glareBackground = useMotionTemplate`radial-gradient(circle at ${glareX}% ${glareY}%, rgba(255,255,255,0.45) 0%, transparent 68%)`;

  useEffect(() => {
    const clearRect = () => {
      cardRectRef.current = null;
    };
    window.addEventListener("resize", clearRect);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && cardRef.current) {
      ro = new ResizeObserver(clearRect);
      ro.observe(cardRef.current);
    }
    return () => {
      window.removeEventListener("resize", clearRect);
      ro?.disconnect();
      glareOpacityCtrlRef.current?.stop();
    };
  }, []);

  const keepGpuTransform = useCallback(
    (_: unknown, generated: string) =>
      generated ? `${generated} translateZ(0)` : "translateZ(0)",
    []
  );

  const handlePointerEnter = useCallback(() => {
    if (cardRef.current) {
      cardRectRef.current = cardRef.current.getBoundingClientRect();
    }
  }, []);

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!cardRef.current) return;
    let rect = cardRectRef.current;
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      rect = cardRef.current.getBoundingClientRect();
      cardRectRef.current = rect;
    }
    if (rect.width <= 0 || rect.height <= 0) return;

    const nx = (e.clientX - rect.left) / rect.width - 0.5;
    const ny = (e.clientY - rect.top) / rect.height - 0.5;

    rotateX.set(-ny * 10);
    rotateY.set(nx * 10);

    if (!isFullVinylMode) {
      glareX.set(50 - nx * 50);
      glareY.set(50 - ny * 50);
      if (glareOpacity.get() < 0.38) {
        glareOpacityCtrlRef.current?.stop();
        glareOpacityCtrlRef.current = animate(glareOpacity, 0.38, {
          duration: 0.2,
          ease: "easeOut",
        });
      }
    }
  };

  const handlePointerLeave = () => {
    rotateX.set(0);
    rotateY.set(0);
    glareOpacityCtrlRef.current?.stop();
    glareOpacityCtrlRef.current = animate(glareOpacity, 0, {
      duration: 0.2,
      ease: "easeOut",
    });
  };

  const [cropResult, setCropResult] = useState<CoverCropResult>(
    () =>
      getCachedCoverCrop(coverUrl, 1.02) ?? {
        hasWhiteBorder: false,
        scale: 1.02,
        offsetXPercent: 0,
        offsetYPercent: 0,
      }
  );
  const labelCoverUrl = useMemo(() => toThumbCoverUrl(coverUrl), [coverUrl]);

  useEffect(() => {
    if (!coverUrl) {
      setCropResult({
        hasWhiteBorder: false,
        scale: 1.02,
        offsetXPercent: 0,
        offsetYPercent: 0,
      });
      return;
    }

    let isMounted = true;
    const cached = getCachedCoverCrop(coverUrl, 1.02);
    if (cached) {
      setCropResult((prev) =>
        prev.hasWhiteBorder === cached.hasWhiteBorder &&
        prev.scale === cached.scale &&
        prev.offsetXPercent === cached.offsetXPercent &&
        prev.offsetYPercent === cached.offsetYPercent
          ? prev
          : cached
      );
    } else {
      analyzeCoverCrop(coverUrl, 1.02, "high")
        .then((res) => {
          if (isMounted) setCropResult(res);
        })
        .catch((err) => {
          console.warn("Turntable edge analysis fallback:", err);
          if (isMounted) {
            setCropResult({
              hasWhiteBorder: false,
              scale: 1.02,
              offsetXPercent: 0,
              offsetYPercent: 0,
            });
          }
        });
    }

    return () => {
      isMounted = false;
    };
  }, [coverUrl]);

  const { discRef, sheenRef, isDiscSwapping, isCueUp, armSpringAngle } =
    useTurntableKinematics({
      trackId: track?.id ?? null,
      trackDurationMs: track?.duration_ms ?? 0,
      durationMs,
      positionMs,
      isPlaying,
      suspended,
      isFullVinylMode,
      bassEnergy,
      sleeveGlowRef,
    });

  const [themeMode, setThemeMode] = useState<TurntableTheme>(() => {
    if (typeof document === "undefined") return "light";
    return document.documentElement.dataset.theme === "dark" ||
      document.documentElement.classList.contains("dark")
      ? "dark"
      : "light";
  });

  useEffect(() => {
    const root = document.documentElement;
    const syncTheme = () => {
      const next: TurntableTheme =
        root.dataset.theme === "dark" || root.classList.contains("dark")
          ? "dark"
          : "light";
      setThemeMode((prev) => (prev === next ? prev : next));
    };
    const observer = new MutationObserver(syncTheme);
    observer.observe(root, {
      attributes: true,
      attributeFilter: ["data-theme", "class"],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    preloadOtherThemeDeck(themeMode);
  }, [themeMode]);

  const baseGlow = useMemo(() => `0 16px 42px ${accentGlow}`, [accentGlow]);
  const pulseGlow = useMemo(() => `0 20px 52px ${accentGlow}`, [accentGlow]);
  const explicitGlowOpacity =
    bassEnergy !== undefined ? Math.min(Math.max(bassEnergy, 0), 1) * 0.55 : 0;

  return (
    <div
      ref={cardRef}
      onPointerEnter={handlePointerEnter}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onClick={() => setIsFullVinylMode((prev) => !prev)}
      style={{ perspective: 1000 }}
      className="album-frame-mount relative w-[310px] h-[240px] flex items-center justify-center select-none cursor-default group"
    >
      <motion.div
        transformTemplate={keepGpuTransform}
        style={{
          rotateX,
          rotateY,
          willChange: "transform",
          backfaceVisibility: "hidden",
        }}
        className="relative w-full h-full flex items-center justify-center"
      >
        <VinylPlatterAssembly
          trackId={track?.id ?? null}
          coverUrl={coverUrl}
          labelCoverUrl={labelCoverUrl}
          isCoverLoading={isCoverLoading}
          isFullVinylMode={isFullVinylMode}
          isDiscSwapping={isDiscSwapping}
          isPlaying={isPlaying}
          isCueUp={isCueUp}
          themeMode={themeMode}
          cropResult={cropResult}
          discRef={discRef}
          sheenRef={sheenRef}
          armSpringAngle={armSpringAngle}
          keepGpuTransform={keepGpuTransform}
        />

        {/* 封面呼吸外发光独立叠层：静态预绘阴影 + 纯 GPU opacity 驱动，消除 533×533 封面层逐帧 Skia 阴影重光栅化 */}
        <motion.div
          initial={false}
          transition={{ type: "spring", stiffness: 320, damping: 28 }}
          animate={
            isFullVinylMode
              ? { x: -115, scale: 0.82, opacity: 0 }
              : { x: -38, scale: 1.0, opacity: 1 }
          }
          aria-hidden="true"
          className="pointer-events-none absolute z-[29] w-[224px] h-[224px] rounded-[22px]"
        >
          <div
            ref={sleeveGlowRef}
            className="w-full h-full rounded-[inherit]"
            style={{
              boxShadow: pulseGlow,
              opacity: explicitGlowOpacity,
              willChange: "opacity",
              transform: "translateZ(0)",
            }}
          />
        </motion.div>

        <motion.div
          initial={false}
          transition={{ type: "spring", stiffness: 320, damping: 28 }}
          animate={
            isFullVinylMode
              ? { x: -115, scale: 0.82, opacity: 0, pointerEvents: "none" }
              : { x: -38, scale: 1.0, opacity: 1, pointerEvents: "auto" }
          }
          style={{ boxShadow: baseGlow }}
          className="absolute z-30 w-[224px] h-[224px] rounded-[22px] overflow-hidden bg-slate-100 dark:bg-slate-900 border border-white/60 dark:border-white/[0.15]"
        >
          <AnimatePresence custom={switchDirection} initial={false}>
            {coverUrl ? (
              <motion.img
                key={`${track?.id ?? "idle"}-${coverUrl ? "img" : "empty"}`}
                custom={switchDirection}
                variants={coverSleeveVariants}
                initial="initial"
                animate="animate"
                exit="exit"
                src={coverUrl}
                alt={track?.title ?? "Album Cover"}
                decoding="sync"
                className="absolute inset-0 w-full h-full object-cover"
                draggable={false}
              />
            ) : (
              !isCoverLoading && <CoverJacketFallbackArt />
            )}
          </AnimatePresence>

          <motion.div
            key={`shimmer-${switchSeq}`}
            initial={{ x: "-120%", opacity: 0 }}
            animate={{ x: "140%", opacity: [0, 0.42, 0] }}
            transition={{ duration: 0.38, ease: "easeOut" }}
            className="absolute inset-0 pointer-events-none z-10"
            style={{
              background:
                "linear-gradient(115deg, transparent 20%, rgba(255,255,255,0.4) 50%, transparent 80%)",
            }}
          />

          <motion.div
            className="absolute inset-0 pointer-events-none"
            style={{
              opacity: glareOpacity,
              background: glareBackground,
            }}
          />

          <div className="absolute inset-0 rounded-[22px] border border-black/5 dark:border-white/10 pointer-events-none" />
          <div className="absolute inset-0 rounded-[22px] shadow-[inset_0_1px_1px_rgba(255,255,255,0.8)] dark:shadow-[inset_0_1px_1px_rgba(255,255,255,0.20)] pointer-events-none" />
        </motion.div>
      </motion.div>
    </div>
  );
};

export const TurntableDeck = React.memo(TurntableDeckInner);
