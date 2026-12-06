import React, { useCallback, useEffect, useRef, useState } from "react";
import { useIsPresent } from "framer-motion";
import { usePlayerStore } from "../../../stores/usePlayerStore";
import { useTranslation } from "../../../i18n";
import { SubButtonTooltip } from "../SubButtonTooltip";
import { renderSpeakerIcon } from "./IslandIcons";

export interface VolumePopoverContentProps {
  wheelHandlerRef: React.MutableRefObject<React.WheelEventHandler<HTMLDivElement> | null>;
}

export const VolumePopoverContent: React.FC<VolumePopoverContentProps> = ({
  wheelHandlerRef,
}) => {
  const volume = usePlayerStore((s) => s.volume);
  const isMuted = usePlayerStore((s) => s.isMuted);
  const setVolume = usePlayerStore((s) => s.setVolume);
  const toggleMute = usePlayerStore((s) => s.toggleMute);
  const { t } = useTranslation();
  const isPresent = useIsPresent();

  const volumeTrackRef = useRef<HTMLDivElement | null>(null);
  const volumeTrackHitRef = useRef<HTMLDivElement | null>(null);
  const isDraggingVolRef = useRef<boolean>(false);
  // 记录滚轮调音时的指针坐标：滚轮仅位移滑块而非主动悬停，需屏蔽同坐标合成 pointermove 以免误触发滑块高亮
  const wheelPointerPosRef = useRef<{ x: number; y: number } | null>(null);
  const [isVolTrackHovered, setIsVolTrackHovered] = useState(false);
  const [isVolThumbHovered, setIsVolThumbHovered] = useState(false);
  const [isVolDragging, setIsVolDragging] = useState(false);
  const muteBtnRef = useRef<HTMLButtonElement | null>(null);
  const muteHoverTimerRef = useRef<number | null>(null);
  const [isMuteBtnHovered, setIsMuteBtnHovered] = useState(false);

  const checkPointerInThumb = useCallback(
    (clientX: number, clientY: number, volOverride?: number) => {
      if (!volumeTrackRef.current) return false;
      const rect = volumeTrackRef.current.getBoundingClientRect();
      if (rect.width <= 0) return false;
      const volRatio = volOverride ?? usePlayerStore.getState().volume;
      const thumbCenterX = rect.left + rect.width * volRatio;
      const thumbCenterY = rect.top + rect.height * 0.5;
      return Math.hypot(clientX - thumbCenterX, clientY - thumbCenterY) <= 8.5;
    },
    []
  );

  const updateVolumeFromPointer = useCallback(
    (clientX: number) => {
      if (!volumeTrackRef.current) return;
      const rect = volumeTrackRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      setVolume(Math.round(ratio * 100) / 100);
    },
    [setVolume]
  );

  const handleToggleMute = (e: React.MouseEvent) => {
    e.stopPropagation();
    (e.currentTarget as HTMLElement)?.blur();
    void toggleMute();
  };

  const handleVolumePointerEnter = (e: React.PointerEvent) => {
    wheelPointerPosRef.current = null;
    setIsVolTrackHovered(true);
    if (!isDraggingVolRef.current) {
      setIsVolThumbHovered(checkPointerInThumb(e.clientX, e.clientY));
    }
  };

  const handleVolumePointerLeave = () => {
    wheelPointerPosRef.current = null;
    if (!isDraggingVolRef.current) {
      setIsVolTrackHovered(false);
      setIsVolThumbHovered(false);
    }
  };

  const handleVolumePointerDown = (e: React.PointerEvent) => {
    e.stopPropagation();
    wheelPointerPosRef.current = null;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    isDraggingVolRef.current = true;
    setIsVolDragging(true);
    setIsVolTrackHovered(true);
    updateVolumeFromPointer(e.clientX);
  };

  const handleVolumePointerMove = (e: React.PointerEvent) => {
    if (isDraggingVolRef.current) {
      updateVolumeFromPointer(e.clientX);
    } else {
      const wheelPos = wheelPointerPosRef.current;
      if (wheelPos && wheelPos.x === e.clientX && wheelPos.y === e.clientY) {
        return;
      }
      wheelPointerPosRef.current = null;
      setIsVolTrackHovered(true);
      setIsVolThumbHovered(checkPointerInThumb(e.clientX, e.clientY));
    }
  };

  const handleVolumePointerUp = (e: React.PointerEvent) => {
    if (isDraggingVolRef.current) {
      isDraggingVolRef.current = false;
      setIsVolDragging(false);
      try {
        (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
      } catch {}
      const hitRect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const insideHit =
        e.clientX >= hitRect.left &&
        e.clientX <= hitRect.right &&
        e.clientY >= hitRect.top &&
        e.clientY <= hitRect.bottom;
      setIsVolTrackHovered(insideHit);
      setIsVolThumbHovered(insideHit ? checkPointerInThumb(e.clientX, e.clientY) : false);
    }
  };

  const handleVolumeWheel = useCallback(
    (e: React.WheelEvent) => {
      e.stopPropagation();
      if (e.deltaY === 0) return;
      const direction = e.deltaY < 0 ? 1 : -1;
      const next = Math.max(0, Math.min(1, Math.round((volume + direction * 0.05) * 100) / 100));
      setVolume(next);
      // 滚轮只会导致滑块自身位移，不能把滑块“送进静止鼠标下”算作主动悬停；仅当滑块离开鼠标时取消已有悬停态
      wheelPointerPosRef.current = { x: e.clientX, y: e.clientY };
      if (!isDraggingVolRef.current && !checkPointerInThumb(e.clientX, e.clientY, next)) {
        setIsVolThumbHovered(false);
      }
    },
    [volume, setVolume, checkPointerInThumb]
  );

  wheelHandlerRef.current = handleVolumeWheel;

  useEffect(() => {
    if (!isPresent) {
      if (muteHoverTimerRef.current) {
        clearTimeout(muteHoverTimerRef.current);
        muteHoverTimerRef.current = null;
      }
      setIsMuteBtnHovered(false);
      wheelPointerPosRef.current = null;
      isDraggingVolRef.current = false;
      setIsVolDragging(false);
      setIsVolTrackHovered(false);
      setIsVolThumbHovered(false);
    }
  }, [isPresent]);

  useEffect(() => {
    return () => {
      if (muteHoverTimerRef.current) {
        clearTimeout(muteHoverTimerRef.current);
        muteHoverTimerRef.current = null;
      }
      if (wheelHandlerRef.current === handleVolumeWheel) {
        wheelHandlerRef.current = null;
      }
    };
  }, [handleVolumeWheel, wheelHandlerRef]);

  const handleMutePointerEnter = () => {
    if (muteHoverTimerRef.current) clearTimeout(muteHoverTimerRef.current);
    muteHoverTimerRef.current = window.setTimeout(() => {
      muteHoverTimerRef.current = null;
      setIsMuteBtnHovered(true);
    }, 80);
  };

  const handleMutePointerLeave = () => {
    if (muteHoverTimerRef.current) {
      clearTimeout(muteHoverTimerRef.current);
      muteHoverTimerRef.current = null;
    }
    setIsMuteBtnHovered(false);
  };

  const showMutedIcon = isMuted || volume === 0;
  const volumePercent = Math.round(volume * 100);
  const thumbState = isVolDragging
    ? "dragging"
    : isVolThumbHovered
      ? "thumb-hover"
      : isVolTrackHovered
        ? "track-hover"
        : "idle";

  return (
    <div className="relative px-[8px] gap-[3px] h-full flex items-center whitespace-nowrap text-[#0F172A] dark:text-slate-100 select-none">
      <SubButtonTooltip
        text={isMuteBtnHovered ? (showMutedIcon ? t("dock.unmute") : t("dock.mute")) : null}
        anchorEl={muteBtnRef.current}
        isSwitching={false}
      />
      <button
        ref={muteBtnRef}
        type="button"
        onPointerEnter={handleMutePointerEnter}
        onPointerLeave={handleMutePointerLeave}
        onClick={handleToggleMute}
        className="quartz-sub-btn relative"
        aria-label={isMuted ? t("dock.unmute") : t("dock.mute")}
      >
        <span className="relative z-10 flex items-center justify-center pointer-events-none transform-gpu">
          {renderSpeakerIcon(showMutedIcon, 14)}
        </span>
      </button>

      <div
        ref={volumeTrackHitRef}
        onPointerEnter={handleVolumePointerEnter}
        onPointerLeave={handleVolumePointerLeave}
        onPointerDown={handleVolumePointerDown}
        onPointerMove={handleVolumePointerMove}
        onPointerUp={handleVolumePointerUp}
        onPointerCancel={handleVolumePointerUp}
        className={`px-[7px] h-6 flex items-center relative select-none transition-opacity duration-150 ${
          isMuted ? "opacity-45" : "opacity-100"
        }`}
      >
        <div ref={volumeTrackRef} className="quartz-volume-track">
          <div
            className="quartz-volume-fill"
            style={{ width: `${volumePercent}%` }}
          />
          <div
            className="quartz-volume-thumb"
            data-state={thumbState}
            style={{ left: `${volumePercent}%` }}
          />
        </div>
      </div>

      <span
        className={`text-[10.5px] font-sans font-semibold text-slate-800 dark:text-slate-200 tabular-nums w-[28px] text-right select-none transition-opacity duration-150 ${
          isMuted ? "opacity-45" : "opacity-100"
        }`}
      >
        {volumePercent}%
      </span>
    </div>
  );
};
