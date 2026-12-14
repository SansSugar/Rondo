import React from "react";
import { AnimatePresence, motion, MotionValue } from "framer-motion";
import { CoverCropResult } from "../../../utils/coverEdgeAnalyzer";
import { THEME_DECK_ASSETS, TurntableTheme, VINYL_DISC_ASSETS } from "../../../utils/vinylTexture";
import {
  BEARING_CENTER_X,
  BEARING_CENTER_Y,
  BEARING_LOGICAL_SIZE,
  PLINTH_LOGICAL_SIZE,
  PLINTH_OVERSCAN,
  REST_CENTER_X,
  REST_CENTER_Y,
  REST_LOGICAL_SIZE,
} from "../../../utils/vinylTexture/shared";
import { VinylLabelFallbackArt } from "./TurntableFallbackArt";

export interface VinylPlatterAssemblyProps {
  trackId: number | null;
  coverUrl: string | null;
  labelCoverUrl: string | null;
  isCoverLoading: boolean;
  isFullVinylMode: boolean;
  isDiscSwapping: boolean;
  isPlaying: boolean;
  isCueUp: boolean;
  themeMode: TurntableTheme;
  cropResult: CoverCropResult;
  discRef: React.RefObject<HTMLDivElement>;
  sheenRef: React.RefObject<HTMLImageElement>;
  armSpringAngle: MotionValue<number>;
  keepGpuTransform: (_: unknown, generated: string) => string;
}

/** 黑胶唱盘与唱臂刚性联体总成（248×248 坐标系）：超椭圆底座、4× 黑胶表面、旋转中心盘标与 CNC 液态铬唱臂。 */
export const VinylPlatterAssembly: React.FC<VinylPlatterAssemblyProps> = ({
  trackId,
  coverUrl,
  labelCoverUrl,
  isCoverLoading,
  isFullVinylMode,
  isDiscSwapping,
  isPlaying,
  isCueUp,
  themeMode,
  cropResult,
  discRef,
  sheenRef,
  armSpringAngle,
  keepGpuTransform,
}) => {
  const {
    surfaceUrl: vinylSurfaceUrl,
    microSpinUrl: vinylSpinUrl,
    sheenUrl: vinylSheenUrl,
  } = VINYL_DISC_ASSETS;
  const deckAssets = THEME_DECK_ASSETS[themeMode];

  return (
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
      style={{ willChange: "transform", backfaceVisibility: "hidden" }}
      className="absolute inset-0 w-full h-full flex items-center justify-center"
    >
      <div className="relative w-[248px] h-[248px] flex-shrink-0">
        <motion.div
          initial={false}
          transformTemplate={keepGpuTransform}
          animate={isFullVinylMode ? { opacity: 1, scale: 1 } : { opacity: 0, scale: 0.92 }}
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

        <div
          className="absolute z-10 w-[210px] h-[210px] flex items-center justify-center"
          style={{ left: "19px", top: "19px" }}
        >
          <div
            className="absolute inset-[2px] rounded-full pointer-events-none transition-opacity duration-200"
            style={{
              opacity: isFullVinylMode ? 0 : 1,
              boxShadow:
                "0 12px 28px -6px rgba(15, 23, 42, 0.32), 0 3px 8px rgba(0, 0, 0, 0.24)",
            }}
          />

          <img
            src={vinylSurfaceUrl}
            alt=""
            aria-hidden="true"
            draggable={false}
            className="absolute inset-0 w-full h-full pointer-events-none select-none"
          />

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
                    key={`${trackId ?? "idle"}-${coverUrl ? "label" : "empty"}`}
                    initial={{ opacity: 0, scale: 1.12 }}
                    animate={{ opacity: 1, scale: 1.0 }}
                    exit={{ opacity: 0, scale: 0.94 }}
                    transition={{ duration: 0.24, ease: "easeOut" }}
                    className="absolute inset-0 w-full h-full flex items-center justify-center overflow-hidden"
                  >
                    <motion.img
                      src={labelCoverUrl ?? coverUrl}
                      alt="Vinyl Label"
                      decoding="sync"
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
                  !isCoverLoading && <VinylLabelFallbackArt />
                )}
              </AnimatePresence>

              <div className="absolute inset-[1px] rounded-full pointer-events-none border border-black/15" />
            </div>
          </div>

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

        <div className="absolute inset-0 z-20 pointer-events-none">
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

          <motion.div
            initial={false}
            transformTemplate={keepGpuTransform}
            style={{
              transformOrigin: `${BEARING_CENTER_X}px ${BEARING_CENTER_Y}px`,
              rotate: armSpringAngle,
              backfaceVisibility: "hidden",
            }}
            animate={{ scale: isCueUp ? 1.018 : 1.0 }}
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
                  opacity: isCueUp ? 0.5 : 0.86,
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
  );
};
