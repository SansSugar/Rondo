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
  getCachedThemeDeckAssets,
  getCachedVinylMicroSpinUrl,
  getCachedVinylSheenUrl,
  getCachedVinylSurfaceUrl,
  loadThemeDeckAssets,
  loadVinylDiscAssets,
  preloadOtherThemeDeck,
  ThemeDeckAssets,
  TurntableTheme,
} from "../../utils/vinylTexture";
import {
  BEARING_CENTER_X,
  BEARING_CENTER_Y,
  BEARING_LOGICAL_SIZE,
  PLINTH_LOGICAL_SIZE,
  PLINTH_OVERSCAN,
  REST_CENTER_X,
  REST_CENTER_Y,
  REST_LOGICAL_SIZE,
} from "../../utils/vinylTextureCore";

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

// 唱臂循迹角度常量（248×248 底座坐标系，轴承圆心 217.5, 30.5，黑胶 210×210，停靠支架 240.22, 148.30）
const TONEARM_PARK_ANGLE = -19.1;
const TONEARM_START_ANGLE = -9.6;
const TONEARM_END_ANGLE = 9.6;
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
  const sheenRef = useRef<HTMLImageElement>(null);
  const angleRef = useRef<number>(0);
  const velocityRef = useRef<number>(0); // deg/s
  const lastTimeRef = useRef<number>(performance.now());
  const rafIdRef = useRef<number | null>(null);
  const wasSuspendedRef = useRef<boolean>(suspended);

  // 根据盘片实时转角同步更新旋转层与微翘蝴蝶高光轻摆，保持暂停定格与加减速物理一致
  const applyDiscOpticalPose = useCallback((angleDeg: number) => {
    if (discRef.current) {
      discRef.current.style.transform = `rotate(${angleDeg.toFixed(2)}deg) translateZ(0)`;
    }
    if (sheenRef.current) {
      const rad = (angleDeg * Math.PI) / 180;
      // 模拟黑胶微米级自然翘曲引发的高光轴周期轻摆（±4.4°）与呼吸起伏
      const wobbleDeg = Math.sin(rad) * 3.2 + Math.sin(rad * 2 + 0.85) * 1.2;
      const sheenOpacity =
        0.39 + 0.12 * Math.sin(rad + 0.5) + 0.055 * Math.cos(rad * 2 - 0.7);
      sheenRef.current.style.transform = `rotate(${wobbleDeg.toFixed(2)}deg) translateZ(0)`;
      sheenRef.current.style.opacity = sheenOpacity.toFixed(3);
    }
  }, []);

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
        applyDiscOpticalPose(angleRef.current);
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
  }, [isPlaying, suspended, applyDiscOpticalPose]);

  // 唱臂升降杆抬起状态（true 时放大投影与轻微上浮；静止停靠于支架时落稳为 false）
  const [isCueUp, setIsCueUp] = useState<boolean>(false);
  // 归位序列期间临时覆盖循迹角度
  const [overrideAngle, setOverrideAngle] = useState<number | null>(null);

  const prevTrackIdRef = useRef<string | number | null>(track?.id ?? null);
  const wasPlayingForCueRef = useRef<boolean>(isPlaying);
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

  // 切歌或单曲重播归位序列：抬臂直接一步到位至引入槽 (TONEARM_START_ANGLE) 后落针，不绕行停靠支架位
  const runCueToStartSequence = useCallback(
    async (isFirstSpin: boolean, withDiscSwap: boolean) => {
      cancelCueSequence();
      const seqId = cueSeqIdRef.current;

      if (withDiscSwap && !isFirstSpin) {
        setIsDiscSwapping(true);
      }
      setIsCueUp(true);
      setOverrideAngle(TONEARM_START_ANGLE);

      if (withDiscSwap && !isFirstSpin) {
        const swapDone = await awaitMotionBeat(0.16, seqId);
        if (!swapDone) return;
        setIsDiscSwapping(false);
        const cueDownReady = await awaitMotionBeat(0.16, seqId);
        if (!cueDownReady) return;
      } else {
        const cueDownReady = await awaitMotionBeat(0.3, seqId);
        if (!cueDownReady) return;
      }

      setOverrideAngle(null);
      setIsCueUp(false);
    },
    [awaitMotionBeat, cancelCueSequence]
  );

  useEffect(() => {
    const isTrackChanged = track?.id !== undefined && track?.id !== prevTrackIdRef.current;
    const isFirstSpin = prevTrackIdRef.current === null;
    const wasPlaying = wasPlayingForCueRef.current;
    prevTrackIdRef.current = track?.id ?? null;
    wasPlayingForCueRef.current = isPlaying;
    if (isTrackChanged) {
      prevPositionRef.current = 0;
    }

    if (!isPlaying) {
      cancelCueSequence();
      setIsDiscSwapping(false);
      setOverrideAngle(null);
      if (wasPlaying) {
        // 播放切暂停：抬臂摆回休止位，到位后稳稳落入 CNC 支架凹槽消除悬空感
        const seqId = cueSeqIdRef.current;
        setIsCueUp(true);
        void awaitMotionBeat(0.30, seqId).then((ok) => {
          if (ok) {
            setIsCueUp(false);
          }
        });
      } else {
        setIsCueUp(false);
      }
      return () => {
        cancelCueSequence();
      };
    }

    if (isTrackChanged) {
      // 切歌时将盘片角速度钳制在 14 deg/s 以下，模拟换盘制动
      velocityRef.current = Math.min(velocityRef.current, 14);
      void runCueToStartSequence(isFirstSpin, true);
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
  }, [track?.id, isPlaying, cancelCueSequence, awaitMotionBeat, runCueToStartSequence]);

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

  // 唱臂循迹角度几何标定（统一 248×248 坐标系，轴承圆心 217.5, 30.5，黑胶 210×210）：
  // 引入槽 -9.6° (rn ≈ 0.93 外槽) -> 引出槽 +9.6° (rn ≈ 0.51 内槽，且唱头稳居未收起封套右侧)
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
        void runCueToStartSequence(false, false);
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
  }, [armSpringAngle, runCueToStartSequence]);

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
  const [vinylSheenUrl, setVinylSheenUrl] = useState<string>(
    () => getCachedVinylSheenUrl() ?? ""
  );
  const [deckAssets, setDeckAssets] = useState<ThemeDeckAssets>(
    () =>
      getCachedThemeDeckAssets(themeMode) ?? {
        plinthUrl: "",
        bearingBaseUrl: "",
        bearingCapUrl: "",
        restUrl: "",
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
      setVinylSheenUrl(assets.sheenUrl);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (vinylSheenUrl) {
      applyDiscOpticalPose(angleRef.current);
    }
  }, [vinylSheenUrl, applyDiscOpticalPose]);

  useEffect(() => {
    let active = true;
    const cached = getCachedThemeDeckAssets(themeMode);
    if (cached) {
      setDeckAssets(cached);
      preloadOtherThemeDeck(themeMode);
      return;
    }

    // 未缓存主题在后台生成完成前保留旧贴图，避免切主题瞬间底座与唱臂闪空
    void loadThemeDeckAssets(themeMode).then((assets) => {
      if (!active) return;
      setDeckAssets(assets);
      preloadOtherThemeDeck(themeMode);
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
            {/* 3× 超采样物理 3D 超椭圆缎面瓷/曜石底座 + 下沉凹槽 + 真实多尺度柔光投影 */}
            <motion.div
              initial={false}
              transformTemplate={keepGpuTransform}
              animate={
                isFullVinylMode
                  ? { opacity: 1, scale: 1 }
                  : { opacity: 0, scale: 0.92 }
              }
              transition={{ type: "spring", stiffness: 320, damping: 28 }}
              style={{
                left: `-${PLINTH_OVERSCAN}px`,
                top: `-${PLINTH_OVERSCAN}px`,
                width: `${PLINTH_LOGICAL_SIZE}px`,
                height: `${PLINTH_LOGICAL_SIZE}px`,
                backfaceVisibility: "hidden",
              }}
              className="absolute z-0 pointer-events-none select-none"
            >
              {deckAssets.plinthUrl && (
                <img
                  src={deckAssets.plinthUrl}
                  alt=""
                  aria-hidden="true"
                  draggable={false}
                  className="w-full h-full pointer-events-none select-none"
                />
              )}
            </motion.div>

            {/* 210×210 物理级 4× 各向异性黑胶唱盘主体（移除外层 CSS rounded-full/纯色背景硬裁切，彻底消除 3D 变换下的锯齿毛刺） */}
            <div
              className="absolute z-10 w-[210px] h-[210px] flex items-center justify-center"
              style={{
                left: "19px",
                top: "19px",
              }}
            >
              {/* 仅封套半露态使用的内缩 2px 柔光底影，始终藏于 4× 抗锯齿黑胶外沿之内 */}
              <div
                className="absolute inset-[2px] rounded-full pointer-events-none transition-opacity duration-200"
                style={{
                  opacity: isFullVinylMode ? 0 : 1,
                  boxShadow:
                    "0 12px 28px -6px rgba(15, 23, 42, 0.32), 0 3px 8px rgba(0, 0, 0, 0.24)",
                }}
              />

              {/* 底层静止 4× 超采样物理 BRDF 黑胶表面（自带平滑亚像素透明外沿） */}
              {vinylSurfaceUrl && (
                <img
                  src={vinylSurfaceUrl}
                  alt=""
                  aria-hidden="true"
                  draggable={false}
                  className="absolute inset-0 w-full h-full pointer-events-none select-none"
                />
              )}

              {/* 旋转层：承载 4× 声纹光泽旋转微纹理、死蜡引出螺旋槽与 78px 无中轴遮挡纯净中心盘标 */}
              <div
                ref={discRef}
                className="relative w-full h-full flex items-center justify-center transform-gpu"
              >
                {vinylSpinUrl && (
                  <img
                    src={vinylSpinUrl}
                    alt=""
                    aria-hidden="true"
                    draggable={false}
                    className="absolute inset-0 w-full h-full pointer-events-none select-none"
                  />
                )}

                {/* 78px 中心盘标（与图标同比例，去除中心轴点以保持专辑封面完整美观） */}
                <div
                  className="relative w-[78px] h-[78px] rounded-full overflow-hidden flex items-center justify-center bg-[#0e1420] select-none"
                  style={{
                    boxShadow:
                      "0 0 0 1px rgba(0, 0, 0, 0.88), 0 0 0 2px rgba(255, 255, 255, 0.045)",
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
                              "radial-gradient(circle at 44% 40%, #eef5fc 0%, #dce9f6 64%, #c2d7ec 100%)",
                          }}
                        >
                          <svg
                            className="w-full h-full overflow-visible"
                            viewBox="0 0 84 84"
                          >
                            <defs>
                              <path
                                id="arcTopLabel"
                                d="M 11.5 42 A 30.5 30.5 0 0 1 72.5 42"
                                fill="none"
                              />
                              <path
                                id="arcBotLabel"
                                d="M 71.0 42 A 29.0 29.0 0 0 1 13.0 42"
                                fill="none"
                              />
                            </defs>

                            <circle
                              cx="42"
                              cy="42"
                              r="37.5"
                              fill="none"
                              stroke="#5c7ea3"
                              strokeWidth="0.7"
                              strokeOpacity="0.34"
                            />
                            <circle
                              cx="42"
                              cy="42"
                              r="19"
                              fill="rgba(255, 255, 255, 0.42)"
                              stroke="#5c7ea3"
                              strokeWidth="0.65"
                              strokeOpacity="0.28"
                            />
                            <path
                              d="M37.5 34.8 L49.5 42 L37.5 49.2 Z"
                              fill="#6d89aa"
                              stroke="#526f90"
                              strokeWidth="0.7"
                              strokeLinejoin="round"
                            />

                            {/* 使用单行字符串字面量，避免 JSX 换行空白导致 textPath 偏心 */}
                            <text
                              fontSize="5.0"
                              fontWeight="700"
                              fill="#2c4a6e"
                              letterSpacing="0.18em"
                              textAnchor="middle"
                            >
                              <textPath href="#arcTopLabel" startOffset="50%">
                                {"RONDO · MASTER"}
                              </textPath>
                            </text>
                            <text
                              fontSize="4.2"
                              fontWeight="600"
                              fill="#557599"
                              letterSpacing="0.13em"
                              textAnchor="middle"
                            >
                              <textPath href="#arcBotLabel" startOffset="50%">
                                {"HIGH FIDELITY · 33⅓ RPM"}
                              </textPath>
                            </text>
                          </svg>
                        </motion.div>
                      )
                    )}
                  </AnimatePresence>

                  {/* 纸标外沿极细压边阴影 */}
                  <div className="absolute inset-[1px] rounded-full pointer-events-none border border-black/15" />
                </div>
              </div>

              {/* 动态微翘蝴蝶高光呼吸层：中心镂空不遮挡盘标，随盘片转角物理轻摆 */}
              {vinylSheenUrl && (
                <img
                  ref={sheenRef}
                  src={vinylSheenUrl}
                  alt=""
                  aria-hidden="true"
                  draggable={false}
                  style={{
                    opacity: 0.49,
                    transform: "rotate(0.90deg) translateZ(0)",
                    willChange: "transform, opacity",
                    backfaceVisibility: "hidden",
                  }}
                  className="absolute inset-0 w-full h-full pointer-events-none select-none transform-gpu"
                />
              )}

              {/* 静止顶光微反光层与外缘压边高光（固定于碟面上方，不遮挡封面中心） */}
              <div
                className="absolute w-[78px] h-[78px] rounded-full pointer-events-none z-10"
                style={{
                  background:
                    "linear-gradient(135deg, rgba(255, 255, 255, 0.11) 0%, transparent 46%, rgba(0, 0, 0, 0.10) 100%)",
                  boxShadow:
                    "inset 0.65px 0.65px 0.8px rgba(255, 255, 255, 0.22), inset -0.65px -0.65px 1.1px rgba(0, 0, 0, 0.28), 0 0 0 0.5px rgba(255, 255, 255, 0.10)",
                }}
              />
            </div>

            {/* 统一 248×248 坐标系右上角 CNC 旋压铝轴承与液态铬唱臂总成（圆心 217.5, 30.5） */}
            <div className="absolute inset-0 z-20 pointer-events-none">
              {/* 底层 4× 超采样 CNC 阳极铝轴承法兰底座 */}
              {deckAssets.bearingBaseUrl && (
                <img
                  src={deckAssets.bearingBaseUrl}
                  alt=""
                  aria-hidden="true"
                  draggable={false}
                  style={{
                    left: `${BEARING_CENTER_X - BEARING_LOGICAL_SIZE / 2}px`,
                    top: `${BEARING_CENTER_Y - BEARING_LOGICAL_SIZE / 2}px`,
                    width: `${BEARING_LOGICAL_SIZE}px`,
                    height: `${BEARING_LOGICAL_SIZE}px`,
                  }}
                  className="absolute z-0 pointer-events-none select-none"
                />
              )}

              {/* 底层 4× 超采样 CNC 唱臂休止支架（严密对齐 PARK = -19.1° 停靠位臂管，消除暂停悬空感） */}
              {deckAssets.restUrl && (
                <img
                  src={deckAssets.restUrl}
                  alt=""
                  aria-hidden="true"
                  draggable={false}
                  style={{
                    left: `${REST_CENTER_X - REST_LOGICAL_SIZE / 2}px`,
                    top: `${REST_CENTER_Y - REST_LOGICAL_SIZE / 2}px`,
                    width: `${REST_LOGICAL_SIZE}px`,
                    height: `${REST_LOGICAL_SIZE}px`,
                  }}
                  className="absolute z-0 pointer-events-none select-none"
                />
              )}

              {/* 中层 4× 超采样液态铬唱臂与 CNC 拉丝铝唱头（以 217.5px, 30.5px 为轴心） */}
              <motion.div
                initial={false}
                transformTemplate={keepGpuTransform}
                style={{
                  transformOrigin: `${BEARING_CENTER_X}px ${BEARING_CENTER_Y}px`,
                  rotate: armSpringAngle,
                  backfaceVisibility: "hidden",
                }}
                animate={{
                  scale: isCueUp ? 1.018 : 1.0,
                }}
                transition={{ duration: 0.22, ease: "easeOut" }}
                className="absolute inset-0 z-10 w-full h-full"
              >
                {deckAssets.shadowUrl && (
                  <motion.img
                    src={deckAssets.shadowUrl}
                    alt=""
                    aria-hidden="true"
                    draggable={false}
                    initial={false}
                    animate={{
                      x: isCueUp ? 5.2 : isPlaying ? 2.6 : 2.3,
                      y: isCueUp ? 7.0 : isPlaying ? 3.4 : 2.9,
                      opacity: isCueUp ? 0.50 : 0.86,
                    }}
                    transition={{ duration: 0.22, ease: "easeOut" }}
                    className="absolute inset-0 w-full h-full pointer-events-none select-none transform-gpu"
                  />
                )}
                {deckAssets.contactShadowUrl && (
                  <motion.img
                    src={deckAssets.contactShadowUrl}
                    alt=""
                    aria-hidden="true"
                    draggable={false}
                    initial={false}
                    animate={{
                      x: isCueUp ? 2.4 : isPlaying ? 1.5 : 1.9,
                      y: isCueUp ? 3.2 : isPlaying ? 1.9 : 2.4,
                      opacity: isCueUp ? 0 : isPlaying ? 0.82 : 0.36,
                    }}
                    transition={{ duration: 0.22, ease: "easeOut" }}
                    className="absolute inset-0 w-full h-full pointer-events-none select-none transform-gpu"
                  />
                )}
                {deckAssets.metalUrl && (
                  <img
                    src={deckAssets.metalUrl}
                    alt=""
                    aria-hidden="true"
                    draggable={false}
                    className="absolute inset-0 w-full h-full pointer-events-none select-none"
                  />
                )}
              </motion.div>

              {/* 顶层 4× 超采样径向旋压拉丝铝轴帽（覆于臂管根部之上，形成真实机械层级） */}
              {deckAssets.bearingCapUrl && (
                <img
                  src={deckAssets.bearingCapUrl}
                  alt=""
                  aria-hidden="true"
                  draggable={false}
                  style={{
                    left: `${BEARING_CENTER_X - BEARING_LOGICAL_SIZE / 2}px`,
                    top: `${BEARING_CENTER_Y - BEARING_LOGICAL_SIZE / 2}px`,
                    width: `${BEARING_LOGICAL_SIZE}px`,
                    height: `${BEARING_LOGICAL_SIZE}px`,
                  }}
                  className="absolute z-20 pointer-events-none select-none"
                />
              )}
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
