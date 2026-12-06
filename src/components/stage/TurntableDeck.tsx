import React, { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { motion, AnimatePresence, useMotionValue, useSpring, useMotionTemplate, animate } from "framer-motion";
import { Track } from "../../types/library";
import { realtimeBus } from "../../stores/realtimeBus";
import { useLibraryStore } from "../../stores/useLibraryStore";
import { toThumbCoverUrl } from "../../utils/coverCache";
import {
  analyzeCoverCrop,
  CoverCropResult,
  getCachedCoverCrop,
} from "../../utils/coverEdgeAnalyzer";
import {
  getCachedTonearmAssets,
  getCachedVinylMicroSpinUrl,
  getCachedVinylSurfaceUrl,
  loadTonearmAssets,
  loadVinylDiscAssets,
  preloadOtherTonearmTheme,
  TonearmAssetPair,
  TurntableTheme,
} from "../../utils/vinylTexture";

export interface TurntableDeckProps {
  track: Track | null;
  coverUrl: string | null;
  isPlaying: boolean;
  suspended?: boolean;
  positionMs?: number;
  durationMs: number;
  /** 0~1 范围的低频能量；未传时自动读取 CSS 变量 --bass-energy */
  bassEnergy?: number;
  accentColor: string;
  accentGlow: string;
  isCoverLoading?: boolean;
}

// 唱臂循迹角度常量（248×248 底座坐标系，轴承圆心 213, 35）
const TONEARM_PARK_ANGLE = -17.5;
const TONEARM_START_ANGLE = -7.2;
const TONEARM_END_ANGLE = 14.5;
const TONEARM_SWEEP_SPAN = TONEARM_END_ANGLE - TONEARM_START_ANGLE;

// 仅 next/prev 切歌启用位移过渡，direct 切换保持原位淡入；纯合成属性避免低端核显模糊重绘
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

  // false: 封套半露黑胶形态；true: 居中裸盘形态
  const [isFullVinylMode, setIsFullVinylMode] = useState<boolean>(false);

  // 切歌换盘瞬态标记：黑胶短暂缩入封套后再弹出
  const [isDiscSwapping, setIsDiscSwapping] = useState<boolean>(false);

  const cardRef = useRef<HTMLDivElement>(null);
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

  // 保持组件始终处于 GPU 合成层（避免静止回零后退化为 transform: none 导致悬停瞬间子像素层重排抖动）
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

    const nx = (e.clientX - rect.left) / rect.width - 0.5; // [-0.5, 0.5]
    const ny = (e.clientY - rect.top) / rect.height - 0.5; // [-0.5, 0.5]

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
  // 盘标直接复用后端 256×256 缩略图协议，消除主线程重复解码与 PNG 重编码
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

    // 复用全局封面白边分析缓存（默认缩放 1.02），未命中时高优先级入队分析
    const cached = getCachedCoverCrop(coverUrl, 1.02);
    if (cached) {
      setCropResult(cached);
    } else {
      analyzeCoverCrop(coverUrl, 1.02, "high")
        .then((res) => {
          if (isMounted) {
            setCropResult(res);
          }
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

  const discRef = useRef<HTMLDivElement>(null);
  const angleRef = useRef<number>(0);
  const velocityRef = useRef<number>(0); // deg/s
  const lastTimeRef = useRef<number>(performance.now());
  const rafIdRef = useRef<number | null>(null);
  const wasSuspendedRef = useRef<boolean>(suspended);

  useEffect(() => {
    if (suspended) {
      wasSuspendedRef.current = true;
      if (!isPlaying) {
        velocityRef.current = 0;
      }
      return;
    }

    if (wasSuspendedRef.current) {
      wasSuspendedRef.current = false;
      if (isPlaying) {
        velocityRef.current = Math.max(velocityRef.current, 48);
      }
    }

    if (!isPlaying && velocityRef.current === 0) {
      return;
    }

    const loop = (now: number) => {
      const dt = Math.min((now - lastTimeRef.current) / 1000, 0.1);
      lastTimeRef.current = now;

      if (isPlaying) {
        velocityRef.current += (48 - velocityRef.current) * Math.min(dt * 3.5, 1);
      } else {
        velocityRef.current *= Math.pow(0.94, dt * 60);
        if (Math.abs(velocityRef.current) < 0.05) {
          velocityRef.current = 0;
        }
      }

      if (velocityRef.current > 0.001) {
        angleRef.current = (angleRef.current + velocityRef.current * dt) % 360;
        if (discRef.current) {
          discRef.current.style.transform = `rotate(${angleRef.current.toFixed(2)}deg)`;
        }
      }

      if (!isPlaying && velocityRef.current === 0) {
        rafIdRef.current = null;
        return;
      }

      rafIdRef.current = requestAnimationFrame(loop);
    };

    lastTimeRef.current = performance.now();
    rafIdRef.current = requestAnimationFrame(loop);

    return () => {
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [isPlaying, suspended]);

  // 唱臂升降杆抬起状态（true 时放大投影与轻微上浮）
  const [isCueUp, setIsCueUp] = useState<boolean>(!isPlaying);
  // 归位序列期间临时覆盖循迹角度
  const [overrideAngle, setOverrideAngle] = useState<number | null>(null);

  const prevTrackIdRef = useRef<string | number | null>(track?.id ?? null);
  const prevPositionRef = useRef<number>(0);
  const cueSeqIdRef = useRef<number>(0);
  const activeCueControlsRef = useRef<Array<{ stop: () => void }>>([]);

  const cancelCueSequence = useCallback(() => {
    cueSeqIdRef.current += 1;
    for (const ctrl of activeCueControlsRef.current) {
      ctrl.stop();
    }
    activeCueControlsRef.current = [];
  }, []);

  // 使用 Framer Motion 帧调度替代 setTimeout，确保切歌连点/单曲循环/组件卸载时确定性中止
  const awaitMotionBeat = useCallback((durationSec: number, seqId: number): Promise<boolean> => {
    return new Promise((resolve) => {
      if (cueSeqIdRef.current !== seqId) {
        resolve(false);
        return;
      }
      const ctrl = animate(0, 1, {
        duration: durationSec,
        ease: "linear",
        onComplete: () => resolve(cueSeqIdRef.current === seqId),
        onStop: () => resolve(false),
      });
      activeCueControlsRef.current.push(ctrl);
    });
  }, []);

  // 执行单曲归位/换盘三段式机械序列 (抬臂 TONEARM_PARK_ANGLE -> 引入槽 TONEARM_START_ANGLE -> 落针循迹)
  const runAutoReturnSequence = useCallback(
    async (isFirstSpin: boolean, withDiscSwap: boolean) => {
      cancelCueSequence();
      const seqId = cueSeqIdRef.current;

      if (withDiscSwap && !isFirstSpin) {
        setIsDiscSwapping(true);
      }
      setIsCueUp(true);
      setOverrideAngle(TONEARM_PARK_ANGLE);

      if (withDiscSwap && !isFirstSpin) {
        const swapDone = await awaitMotionBeat(0.16, seqId);
        if (!swapDone) return;
        setIsDiscSwapping(false);
        const leadInReady = await awaitMotionBeat(0.1, seqId);
        if (!leadInReady) return;
      } else {
        const leadInReady = await awaitMotionBeat(isFirstSpin ? 0.14 : 0.26, seqId);
        if (!leadInReady) return;
      }

      setOverrideAngle(TONEARM_START_ANGLE);

      const cueDownReady = await awaitMotionBeat(isFirstSpin ? 0.22 : 0.24, seqId);
      if (!cueDownReady) return;

      setOverrideAngle(null);
      setIsCueUp(false);
    },
    [awaitMotionBeat, cancelCueSequence]
  );

  useEffect(() => {
    const isTrackChanged = track?.id !== undefined && track?.id !== prevTrackIdRef.current;
    const isFirstSpin = prevTrackIdRef.current === null;
    prevTrackIdRef.current = track?.id ?? null;

    if (!isPlaying) {
      cancelCueSequence();
      setIsDiscSwapping(false);
      setOverrideAngle(null);
      setIsCueUp(true);
      return;
    }

    if (isTrackChanged) {
      // 切歌时将盘片角速度钳制在 14 deg/s 以下，模拟换盘制动
      velocityRef.current = Math.min(velocityRef.current, 14);
      void runAutoReturnSequence(isFirstSpin, true);
    } else {
      // 同曲恢复播放：先抬臂 320ms 再落针
      cancelCueSequence();
      const seqId = cueSeqIdRef.current;
      setOverrideAngle(null);
      setIsCueUp(true);
      void awaitMotionBeat(0.32, seqId).then((ok) => {
        if (ok) {
          setIsCueUp(false);
        }
      });
    }

    return () => {
      cancelCueSequence();
    };
  }, [track?.id, isPlaying, cancelCueSequence, awaitMotionBeat, runAutoReturnSequence]);

  const initialRatio = (() => {
    const dur = durationMs > 0 ? durationMs : (track?.duration_ms ?? 0);
    const pos = positionMs ?? realtimeBus.positionMs;
    return dur > 0 ? Math.min(Math.max(pos / dur, 0), 1) : 0;
  })();
  const lastRatioRef = useRef<number>(initialRatio);
  const overrideAngleRef = useRef<number | null>(overrideAngle);
  overrideAngleRef.current = overrideAngle;
  const isPlayingRef = useRef<boolean>(isPlaying);
  isPlayingRef.current = isPlaying;
  const suspendedRef = useRef<boolean>(suspended);
  suspendedRef.current = suspended;
  const durationMsRef = useRef<number>(durationMs);
  durationMsRef.current = durationMs;
  const trackDurationRef = useRef<number>(track?.duration_ms ?? 0);
  trackDurationRef.current = track?.duration_ms ?? 0;

  // 唱臂循迹角度几何标定（统一 248×248 坐标系，轴承圆心 213, 35，黑胶 196×196）：
  // 引入槽 -7.2° (r ≈ 92.4px 盘径，rn ≈ 0.943) -> 引出槽 +14.5° (r ≈ 46.1px 盘径，唱头左缘稳居未收起封套右侧)
  const initialArmAngle =
    overrideAngle !== null
      ? overrideAngle
      : !isPlaying
      ? TONEARM_PARK_ANGLE
      : TONEARM_START_ANGLE + initialRatio * TONEARM_SWEEP_SPAN;

  const armSpringAngle = useSpring(initialArmAngle, { stiffness: 120, damping: 20 });
  const prevSuspendedForArmRef = useRef<boolean>(suspended);

  useEffect(() => {
    const unsubscribe = realtimeBus.subscribe((state) => {
      const dur = durationMsRef.current > 0 ? durationMsRef.current : trackDurationRef.current;
      if (dur <= 0) return;
      const currentR = Math.min(Math.max(state.positionMs / dur, 0), 1);

      // 检测单曲循环从末尾 (>90%) 跳回开头 (<10%)，复用受控归位序列
      if (prevPositionRef.current > dur * 0.9 && state.positionMs < dur * 0.1 && state.isPlaying) {
        void runAutoReturnSequence(false, false);
      }
      prevPositionRef.current = state.positionMs;

      // 直驱 MotionValue 弹簧目标角，播放期间零 React 组件重渲染
      if (Math.abs(currentR - lastRatioRef.current) >= 0.001) {
        lastRatioRef.current = currentR;
        if (!suspendedRef.current && overrideAngleRef.current === null && isPlayingRef.current) {
          armSpringAngle.set(TONEARM_START_ANGLE + currentR * TONEARM_SWEEP_SPAN);
        }
      }
    });
    return unsubscribe;
  }, [armSpringAngle, runAutoReturnSequence]);

  useEffect(() => {
    const justRestored = prevSuspendedForArmRef.current && !suspended;
    prevSuspendedForArmRef.current = suspended;

    const dur = durationMs > 0 ? durationMs : (track?.duration_ms ?? 0);
    const pos = realtimeBus.positionMs;
    const freshRatio = dur > 0 ? Math.min(Math.max(pos / dur, 0), 1) : lastRatioRef.current;
    lastRatioRef.current = freshRatio;

    const target =
      overrideAngle !== null
        ? overrideAngle
        : !isPlaying
        ? TONEARM_PARK_ANGLE
        : TONEARM_START_ANGLE + freshRatio * TONEARM_SWEEP_SPAN;

    if (justRestored) {
      armSpringAngle.jump(target);
      return;
    }

    armSpringAngle.set(target);
  }, [armSpringAngle, suspended, durationMs, track?.duration_ms, overrideAngle, isPlaying]);

  // 监听根节点明暗主题变化，驱动 4× 金属唱臂贴图同步切换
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

  const [vinylSurfaceUrl, setVinylSurfaceUrl] = useState<string>(
    () => getCachedVinylSurfaceUrl() ?? ""
  );
  const [vinylSpinUrl, setVinylSpinUrl] = useState<string>(
    () => getCachedVinylMicroSpinUrl() ?? ""
  );
  const [tonearmAssets, setTonearmAssets] = useState<TonearmAssetPair>(
    () =>
      getCachedTonearmAssets(themeMode) ?? {
        metalUrl: "",
        shadowUrl: "",
        contactShadowUrl: "",
      }
  );

  useEffect(() => {
    let active = true;
    void loadVinylDiscAssets().then((assets) => {
      if (!active) return;
      setVinylSurfaceUrl(assets.surfaceUrl);
      setVinylSpinUrl(assets.microSpinUrl);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const cached = getCachedTonearmAssets(themeMode);
    if (cached) {
      setTonearmAssets(cached);
      preloadOtherTonearmTheme(themeMode);
      return;
    }

    // 未缓存主题在后台生成完成前保留旧贴图，避免切主题瞬间唱臂闪空
    void loadTonearmAssets(themeMode).then((assets) => {
      if (!active) return;
      setTonearmAssets(assets);
      preloadOtherTonearmTheme(themeMode);
    });

    return () => {
      active = false;
    };
  }, [themeMode]);

  // 优先通过 CSS 变量 --bass-energy 驱动阴影缩放，避免 60fps 触发 React 重渲染
  const dynamicGlow = useMemo(() => {
    if (bassEnergy !== undefined) {
      const pulseFactor = 1 + Math.min(Math.max(bassEnergy, 0), 1) * 0.14;
      return `0 ${16 * pulseFactor}px ${42 * pulseFactor}px ${accentGlow}`;
    }
    return `0 calc(16px * (1 + var(--bass-energy, 0) * 0.14)) calc(42px * (1 + var(--bass-energy, 0) * 0.14)) ${accentGlow}`;
  }, [bassEnergy, accentGlow]);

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
        {/* 黑胶唱盘与唱臂刚性联体组：统一 248×248 坐标系，消除封套切换期间的相对漂移 */}
        <motion.div
          initial={false}
          transformTemplate={keepGpuTransform}
          transition={{ type: "spring", stiffness: 340, damping: 26 }}
          animate={
            isFullVinylMode
              ? { x: 0, y: -4, scale: isDiscSwapping ? 0.96 : 1.0, zIndex: 20 }
              : isDiscSwapping
              ? { x: 26, y: 0, scale: 0.92, zIndex: 10 }
              : { x: 48, y: 0, scale: 0.98, zIndex: 10 }
          }
          style={{
            willChange: "transform",
            backfaceVisibility: "hidden",
          }}
          className="absolute inset-0 w-full h-full flex items-center justify-center"
        >
          <div className="relative w-[248px] h-[248px] flex-shrink-0">
            {/* 独立分层空气感外投影（含左上轻柔反光包边与通透冷灰阴影） */}
            <motion.div
              initial={false}
              transformTemplate={keepGpuTransform}
              animate={
                isFullVinylMode
                  ? { opacity: 1, scale: 1 }
                  : { opacity: 0, scale: 0.92 }
              }
              transition={{ type: "spring", stiffness: 320, damping: 28 }}
              style={{ backfaceVisibility: "hidden" }}
              className="absolute inset-0 z-0 rounded-[58px] rondo-plinth-shadow pointer-events-none"
            />

            {/* 三层定向光感缎面瓷底座 + 微颗粒肌理 + 双层精加工转盘凹槽 */}
            <motion.div
              initial={false}
              transformTemplate={keepGpuTransform}
              animate={
                isFullVinylMode
                  ? { opacity: 1, scale: 1 }
                  : { opacity: 0, scale: 0.92 }
              }
              transition={{ type: "spring", stiffness: 320, damping: 28 }}
              style={{ backfaceVisibility: "hidden" }}
              className="absolute inset-0 z-0 rounded-[58px] rondo-turntable-plinth flex items-center justify-center pointer-events-none"
            >
              <div className="w-[208px] h-[208px] rounded-full rondo-platter-well flex items-center justify-center">
                <div className="w-full h-full rounded-full rondo-platter-cavity" />
              </div>
            </motion.div>

            {/* 196×196 物理级各向异性黑胶唱盘主体（嵌于 200×200 深黑内腔，留出 2px 物理空气缝隙） */}
            <div
              className="absolute z-10 w-[196px] h-[196px] rounded-full flex items-center justify-center bg-[#09090b]"
              style={{
                left: "26px",
                top: "26px",
                boxShadow:
                  "0 1.5px 5px rgba(0, 0, 0, 0.82), inset 0 0 0 0.75px rgba(255, 255, 255, 0.07)",
              }}
            >
              {/* 底层静止 3× 超采样物理 BRDF 黑胶表面 */}
              {vinylSurfaceUrl && (
                <img
                  src={vinylSurfaceUrl}
                  alt=""
                  aria-hidden="true"
                  draggable={false}
                  className="absolute inset-0 w-full h-full rounded-full pointer-events-none select-none"
                />
              )}

              {/* 旋转层：仅承载轻量旋转微纹理与 72px 中心盘标 */}
              <div
                ref={discRef}
                className="relative w-full h-full rounded-full flex items-center justify-center overflow-hidden transform-gpu"
              >
                {vinylSpinUrl && (
                  <img
                    src={vinylSpinUrl}
                    alt=""
                    aria-hidden="true"
                    draggable={false}
                    className="absolute inset-0 w-full h-full rounded-full pointer-events-none select-none opacity-80"
                  />
                )}

                {/* 72px 中心盘标（死蜡颈圈、压边暗槽与纸标微压痕） */}
                <div
                  className="relative w-[72px] h-[72px] rounded-full overflow-hidden flex items-center justify-center bg-[#0f172a] select-none"
                  style={{
                    boxShadow:
                      "0 0 0 1.5px rgba(0, 0, 0, 0.85), 0 0 0 2.5px rgba(255, 255, 255, 0.06)",
                  }}
                >
                  <AnimatePresence initial={false}>
                    {coverUrl ? (
                      <motion.div
                        key={`${track?.id ?? "idle"}-${coverUrl ? "label" : "empty"}`}
                        initial={{ opacity: 0, scale: 1.12 }}
                        animate={{ opacity: 1, scale: 1.0 }}
                        exit={{ opacity: 0, scale: 0.94 }}
                        transition={{ duration: 0.24, ease: "easeOut" }}
                        className="absolute inset-0 w-full h-full flex items-center justify-center overflow-hidden"
                      >
                        <motion.img
                          src={labelCoverUrl ?? coverUrl}
                          alt="Vinyl Label"
                          draggable={false}
                          initial={false}
                          animate={{
                            x: `${cropResult.offsetXPercent}%`,
                            y: `${cropResult.offsetYPercent}%`,
                            scale: cropResult.scale,
                          }}
                          transition={{ duration: 0.35, ease: "easeOut" }}
                          className="w-full h-full object-cover select-none pointer-events-none transform-gpu"
                          style={{
                            backfaceVisibility: "hidden",
                            WebkitBackfaceVisibility: "hidden",
                            imageRendering: "auto",
                          }}
                        />
                      </motion.div>
                    ) : (
                      !isCoverLoading && (
                        <motion.div
                          key="no-cover-master"
                          initial={{ opacity: 0 }}
                          animate={{ opacity: 1 }}
                          exit={{ opacity: 0 }}
                          transition={{ duration: 0.22 }}
                          className="absolute inset-0 w-full h-full select-none"
                          style={{
                            background:
                              "radial-gradient(circle at 46% 42%, #f8fbff 0%, #e7eff8 68%, #cfe0f2 100%)",
                          }}
                        >
                          <svg
                            className="w-full h-full overflow-visible"
                            viewBox="0 0 84 84"
                          >
                            <defs>
                              {/* 上半圆弧 R=30.5 */}
                              <path
                                id="arcTopLabel"
                                d="M 11.5 42 A 30.5 30.5 0 0 1 72.5 42"
                                fill="none"
                              />
                              {/* 下半圆弧 R=29.0（内缩补偿字形基线） */}
                              <path
                                id="arcBotLabel"
                                d="M 71.0 42 A 29.0 29.0 0 0 1 13.0 42"
                                fill="none"
                              />
                            </defs>

                            <circle
                              cx="42"
                              cy="42"
                              r="37"
                              fill="none"
                              stroke="#476b94"
                              strokeWidth="0.65"
                              strokeOpacity="0.35"
                            />
                            <circle
                              cx="42"
                              cy="42"
                              r="18"
                              fill="none"
                              stroke="#1e3a5f"
                              strokeWidth="0.75"
                              strokeDasharray="2, 2"
                              strokeOpacity="0.32"
                            />
                            <circle
                              cx="42"
                              cy="42"
                              r="9.5"
                              fill="none"
                              stroke="#476b94"
                              strokeWidth="0.6"
                              strokeOpacity="0.45"
                            />

                            {/* 使用单行字符串字面量，避免 JSX 换行空白导致 textPath 偏心 */}
                            <text
                              fontSize="5.2"
                              fontWeight="700"
                              fill="#1e3a5f"
                              letterSpacing="0.18em"
                              textAnchor="middle"
                            >
                              <textPath href="#arcTopLabel" startOffset="50%">
                                {"RONDO · MASTER"}
                              </textPath>
                            </text>
                            <text
                              fontSize="4.3"
                              fontWeight="600"
                              fill="#476b94"
                              letterSpacing="0.13em"
                              textAnchor="middle"
                            >
                              <textPath href="#arcBotLabel" startOffset="50%">
                                {"HIGH FIDELITY · 33⅓ RPM"}
                              </textPath>
                            </text>

                            <polygon
                              points="15.5,42 17,40.8 18.5,42 17,43.2"
                              fill="#3b6ea5"
                            />
                            <polygon
                              points="68.5,42 67,40.8 65.5,42 67,43.2"
                              fill="#3b6ea5"
                            />
                          </svg>
                        </motion.div>
                      )
                    )}
                  </AnimatePresence>

                  {/* 纸标压边与内压痕微环 */}
                  <div className="absolute inset-[1.5px] rounded-full pointer-events-none border border-black/20" />
                  <div className="absolute inset-[18px] rounded-full pointer-events-none border border-black/[0.08]" />
                </div>
              </div>

              {/* 静止顶光微反光层与印刷纸标压边高光（固定于碟面上方，有效切开深色封面边界） */}
              <div
                className="absolute w-[72px] h-[72px] rounded-full pointer-events-none z-10"
                style={{
                  background:
                    "linear-gradient(135deg, rgba(255, 255, 255, 0.16) 0%, transparent 48%, rgba(0, 0, 0, 0.16) 100%)",
                  boxShadow:
                    "inset 0.75px 0.75px 0.75px rgba(255, 255, 255, 0.26), inset -0.75px -0.75px 1.25px rgba(0, 0, 0, 0.34), 0 0 0 0.6px rgba(255, 255, 255, 0.15)",
                }}
              />

              {/* 6px 克制精细拉丝钢中轴 (Spindle) */}
              <div className="absolute w-[6px] h-[6px] rounded-full pointer-events-none z-20 rondo-spindle" />
            </div>

            {/* 统一 248×248 坐标系右上角零侵入精巧 CNC 唱臂总成（圆心精确锁定 213, 35） */}
            <div className="absolute inset-0 z-20 pointer-events-none">
              {/* 底层精巧多层 CNC 轴承座（26 / 23.5 / 21.5px，居中于 213, 35） */}
              <div
                style={{ left: "200px", top: "22px" }}
                className="absolute z-0 w-[26px] h-[26px] rounded-full rondo-bearing-socket flex items-center justify-center"
              >
                <div className="w-[23.5px] h-[23.5px] rounded-full rondo-bearing-dark-ring flex items-center justify-center">
                  <div className="w-[21.5px] h-[21.5px] rounded-full rondo-tonearm-bearing" />
                </div>
              </div>

              {/* 唱臂休止支架（锁定于 -17.5° 停靠位臂管 t=88 处，与唱臂总成同层常驻显示） */}
              <div
                style={{
                  left: "234.9px",
                  top: "120.2px",
                  transform: "translate(-50%, -50%)",
                }}
                className="absolute z-0 w-[12px] h-[12px] flex items-center justify-center pointer-events-none"
              >
                <div className="w-[9.5px] h-[9.5px] rounded-full rondo-rest-socket flex items-center justify-center">
                  <div className="w-[7px] h-[7px] rounded-full rondo-rest-post" />
                </div>
                <div
                  style={{ transform: "rotate(-14.4deg)" }}
                  className="absolute w-[10px] h-[5.2px] rounded-[1.8px] rondo-rest-cradle flex items-stretch justify-between overflow-hidden"
                >
                  <div className="w-[2.8px] h-full rondo-rest-jaw" />
                  <div className="w-[4.4px] h-full rondo-rest-groove" />
                  <div className="w-[2.8px] h-full rondo-rest-jaw" />
                </div>
              </div>

              {/* 中层 4× 超采样修长解析圆柱唱臂（以 213px, 35px 为轴心） */}
              <motion.div
                initial={false}
                transformTemplate={keepGpuTransform}
                style={{
                  transformOrigin: "213px 35px",
                  rotate: armSpringAngle,
                  backfaceVisibility: "hidden",
                }}
                animate={{
                  scale: isCueUp ? 1.02 : 1.0,
                }}
                transition={{ duration: 0.22, ease: "easeOut" }}
                className="absolute inset-0 z-10 w-full h-full"
              >
                {tonearmAssets.shadowUrl && (
                  <motion.img
                    src={tonearmAssets.shadowUrl}
                    alt=""
                    aria-hidden="true"
                    draggable={false}
                    initial={false}
                    animate={{
                      x: isCueUp ? 6.5 : 3.5,
                      y: isCueUp ? 9 : 5.0,
                      opacity: isCueUp ? 0.52 : 0.85,
                    }}
                    transition={{ duration: 0.22, ease: "easeOut" }}
                    className="absolute inset-0 w-full h-full pointer-events-none select-none transform-gpu"
                  />
                )}
                {tonearmAssets.contactShadowUrl && (
                  <motion.img
                    src={tonearmAssets.contactShadowUrl}
                    alt=""
                    aria-hidden="true"
                    draggable={false}
                    initial={false}
                    animate={{
                      x: 0.8,
                      y: 1.2,
                      opacity: isCueUp ? 0 : 0.76,
                    }}
                    transition={{ duration: 0.22, ease: "easeOut" }}
                    className="absolute inset-0 w-full h-full pointer-events-none select-none transform-gpu"
                  />
                )}
                {tonearmAssets.metalUrl && (
                  <img
                    src={tonearmAssets.metalUrl}
                    alt=""
                    aria-hidden="true"
                    draggable={false}
                    className="absolute inset-0 w-full h-full pointer-events-none select-none"
                  />
                )}
              </motion.div>

              {/* 顶层完整 CNC 同心车削拉丝铝轴帽（18px，精确居中于 213, 35，中心配 3.2px 金属轴销） */}
              <div
                style={{ left: "204px", top: "26px" }}
                className="absolute z-20 w-[18px] h-[18px] rounded-full rondo-tonearm-cap flex items-center justify-center"
              >
                <div className="w-[3.2px] h-[3.2px] rounded-full rondo-bearing-pin flex items-center justify-center">
                  <div className="w-[1.2px] h-[1.2px] rounded-full bg-[#eaedf2] dark:bg-white/75 -translate-x-[0.3px] -translate-y-[0.3px]" />
                </div>
              </div>
            </div>
          </div>
        </motion.div>

        {/* 画廊封套常驻外层容器（initial={false}），防止切歌时触发整体闪缩 */}
        <motion.div
          initial={false}
          transition={{ type: "spring", stiffness: 320, damping: 28 }}
          animate={
            isFullVinylMode
              ? { x: -115, scale: 0.82, opacity: 0, pointerEvents: "none" }
              : { x: -38, scale: 1.0, opacity: 1, pointerEvents: "auto" }
          }
          style={{
            boxShadow: dynamicGlow,
          }}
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
                className="absolute inset-0 w-full h-full object-cover"
                draggable={false}
              />
            ) : (
              !isCoverLoading && (
                <motion.div
                  key="no-jacket-master"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.22 }}
                  className="absolute inset-0 w-full h-full flex flex-col items-center justify-center select-none bg-[#f6f8fc] dark:bg-[#141a24] border border-[#1e3a5f]/15 dark:border-sky-200/15"
                >
                  <div className="absolute inset-[9px] rounded-[14px] border border-[#1e3a5f]/20 dark:border-sky-200/15 pointer-events-none" />
                  <div className="absolute inset-[12px] rounded-[12px] border border-[#1e3a5f]/10 dark:border-sky-200/10 pointer-events-none" />

                  <div className="absolute top-[18px] text-[7px] font-bold tracking-[0.22em] text-[#3b6ea5] dark:text-sky-300/80 uppercase">
                    Master Recording Series
                  </div>

                  <div className="flex flex-col items-center justify-center mt-[-4px]">
                    <div className="w-14 h-14 flex items-center justify-center relative mb-2">
                      <svg width="52" height="52" viewBox="0 0 52 52" fill="none">
                        <circle
                          cx="26"
                          cy="26"
                          r="22.5"
                          stroke="#3b6ea5"
                          strokeWidth="0.75"
                          strokeOpacity="0.28"
                          strokeDasharray="3, 2"
                        />
                        <circle
                          cx="26"
                          cy="26"
                          r="19.5"
                          stroke="#1e3a5f"
                          strokeWidth="0.6"
                          strokeOpacity="0.32"
                        />
                        <circle
                          cx="26"
                          cy="26"
                          r="14"
                          fill="rgba(59, 110, 165, 0.08)"
                          stroke="#3b6ea5"
                          strokeWidth="0.9"
                          strokeOpacity="0.45"
                        />
                        <circle
                          cx="26"
                          cy="26"
                          r="8.5"
                          fill="rgba(219, 234, 254, 0.55)"
                          stroke="#3b6ea5"
                          strokeWidth="0.8"
                          strokeOpacity="0.55"
                        />
                        <path
                          d="M23.8 22.3 L30.2 26 L23.8 29.7 Z"
                          fill="#3b6ea5"
                          stroke="#1e3a5f"
                          strokeWidth="0.6"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </div>

                    <div
                      style={{ fontFamily: "serif, 'Times New Roman'" }}
                      className="text-[16px] font-bold text-[#0f172a] dark:text-slate-100 tracking-[0.06em]"
                    >
                      Rondo
                    </div>
                    <div className="text-[7px] font-semibold text-[#476b94] dark:text-slate-400 tracking-[0.16em] mt-0.5">
                      HIGH FIDELITY SOUND LABORATORY
                    </div>
                  </div>

                  <div className="absolute bottom-[18px] w-[176px] flex flex-col items-center">
                    <div className="w-full h-[0.5px] bg-[#1e3a5f]/20 dark:bg-sky-200/15 mb-1.5" />
                    <div className="flex justify-between w-full text-[6.5px] font-semibold text-[#64748b] dark:text-slate-400 tracking-[0.08em]">
                      <span>EST. 2026</span>
                      <span>33⅓ RPM · STEREO</span>
                      <span>SIDE A</span>
                    </div>
                  </div>
                </motion.div>
              )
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
