import { useLayoutEffect, useRef, useState, RefObject } from "react";
import { useMotionValue, animate } from "framer-motion";
import { getPanelTooltipText } from "../../../utils/pillMeasure";
import {
  computeOrganicRadius,
  evalCubicBezier,
  MORPH_CURVES,
  TOOLTIP_HEIGHT,
  TOOLTIP_RADIUS,
} from "../../../utils/morphMotion";
import {
  ModalMorphEndpoint,
  ModalMorphGeometry,
  computeCoverCollapseDelta,
  computeModalMorphGeometry,
  notifyStageModalLayoutChange,
} from "./modalGeometry";

export interface UseModalMorphAnimationParams {
  id: "eq" | "library" | "settings";
  isPresent: boolean;
  safeToRemove: (() => void) | null | undefined;
  collapseTarget: "dock" | "cover";
  openedFromTooltip: boolean;
  openedFromPopover: { id: "volume" | "more"; width: number; height: number; radius: number } | null;
  getCollapseTarget?: () => "dock" | "cover";
  getExitEndpoint?: () => ModalMorphEndpoint;
  shouldRestoreHoverOnDockExit?: () => boolean;
  onRestoreTooltipInstant?: (id: "eq" | "library" | "settings", text: string) => void;
  onHandoffToPopoverInstant?: (id: "volume" | "more") => void;
  targetFrameRef: RefObject<HTMLDivElement>;
  contentHostRef: RefObject<HTMLDivElement>;
}

/**
 * 主舞台二级弹出面板形变动力学 Hook：
 * 管理展开、底边单调锚定、悬停胶囊还原、气泡双向接力与黑胶封面坍缩的全周期 MotionValue。
 */
export function useModalMorphAnimation({
  id,
  isPresent,
  safeToRemove,
  collapseTarget,
  openedFromTooltip,
  openedFromPopover,
  getCollapseTarget,
  getExitEndpoint,
  shouldRestoreHoverOnDockExit,
  onRestoreTooltipInstant,
  onHandoffToPopoverInstant,
  targetFrameRef,
  contentHostRef,
}: UseModalMorphAnimationParams) {
  const [isEntered, setIsEntered] = useState(false);

  const isEnteredRef = useRef(false);
  const latestIdRef = useRef(id);
  latestIdRef.current = id;

  const openedFromPopoverRef = useRef(openedFromPopover);
  openedFromPopoverRef.current = openedFromPopover;
  const getCollapseTargetRef = useRef(getCollapseTarget);
  getCollapseTargetRef.current = getCollapseTarget;
  const getExitEndpointRef = useRef(getExitEndpoint);
  getExitEndpointRef.current = getExitEndpoint;
  const shouldRestoreHoverRef = useRef(shouldRestoreHoverOnDockExit);
  shouldRestoreHoverRef.current = shouldRestoreHoverOnDockExit;
  const onRestoreTooltipInstantRef = useRef(onRestoreTooltipInstant);
  onRestoreTooltipInstantRef.current = onRestoreTooltipInstant;
  const onHandoffToPopoverInstantRef = useRef(onHandoffToPopoverInstant);
  onHandoffToPopoverInstantRef.current = onHandoffToPopoverInstant;

  const activeAnimsRef = useRef<Array<{ stop: () => void }>>([]);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);

  const progressMv = useMotionValue(0);
  const xMv = useMotionValue(0);
  const yMv = useMotionValue(0);
  const widthMv = useMotionValue(openedFromPopover ? openedFromPopover.width : 56);
  const heightMv = useMotionValue(openedFromPopover ? openedFromPopover.height : TOOLTIP_HEIGHT);
  const radiusMv = useMotionValue(openedFromPopover ? openedFromPopover.radius : TOOLTIP_RADIUS);
  const shellScaleMv = useMotionValue(1);
  const transformOriginMv = useMotionValue<string>("50% 50%");
  const shellOpacityMv = useMotionValue(openedFromTooltip || openedFromPopover ? 1 : 0);
  const denseTintOpacityMv = useMotionValue(0);
  const tipTextOpacityMv = useMotionValue(openedFromTooltip && !openedFromPopover ? 1 : 0);
  const tipTextYMv = useMotionValue(0);
  const tipTextScaleMv = useMotionValue(1);
  const contentOpacityMv = useMotionValue(0);
  const contentScaleMv = useMotionValue<number>(MORPH_CURVES.modalContentScaleStart);

  const stopActiveAnims = () => {
    for (const ctrl of activeAnimsRef.current) {
      ctrl.stop();
    }
    activeAnimsRef.current = [];
  };

  useLayoutEffect(() => {
    let cancelled = false;
    stopActiveAnims();
    resizeObserverRef.current?.disconnect();
    resizeObserverRef.current = null;

    notifyStageModalLayoutChange();

    const frameEl = targetFrameRef.current;
    const targetRect = frameEl?.getBoundingClientRect() ?? null;

    const applyLockedContentSize = (w: number, h: number) => {
      if (!contentHostRef.current) return;
      contentHostRef.current.style.width = `${w}px`;
      contentHostRef.current.style.height = `${h}px`;
    };

    if (isPresent) {
      const entryPopover = openedFromPopoverRef.current;
      const geom = entryPopover
        ? computeModalMorphGeometry(entryPopover.id, targetRect, entryPopover)
        : computeModalMorphGeometry(latestIdRef.current, targetRect);
      applyLockedContentSize(geom.targetWidth, geom.targetHeight);

      // 底边单调锚定：以底边基准线随尺寸曲线单调插值并反算中心 Y，消除展开前中段底边上移
      const syncOpenGeometry = (t: number) => {
        const pPosX = evalCubicBezier(MORPH_CURVES.modalOpenPosX, t);
        const pSize = evalCubicBezier(MORPH_CURVES.modalOpenSize, t);
        const w = Math.round((geom.tipWidth + (geom.targetWidth - geom.tipWidth) * pSize) * 100) / 100;
        const h = Math.round((geom.tipHeight + (geom.targetHeight - geom.tipHeight) * pSize) * 100) / 100;
        const bottomOffset = geom.deltaBottomY * (1 - pSize);
        xMv.set(geom.deltaX * (1 - pPosX));
        yMv.set(bottomOffset + (geom.targetHeight - h) * 0.5);
        widthMv.set(w);
        heightMv.set(h);
        radiusMv.set(computeOrganicRadius(geom.tipRadius, 24, pSize, w, h));
        denseTintOpacityMv.set(Math.min(1, pSize * 1.15));
        contentScaleMv.set(
          MORPH_CURVES.modalContentScaleStart + (1 - MORPH_CURVES.modalContentScaleStart) * pSize
        );
      };

      progressMv.set(0);
      syncOpenGeometry(0);
      shellScaleMv.set(1);
      transformOriginMv.set("50% 50%");
      shellOpacityMv.set(entryPopover || openedFromTooltip ? 1 : 0);
      tipTextOpacityMv.set(!entryPopover && openedFromTooltip ? 1 : 0);
      tipTextYMv.set(0);
      tipTextScaleMv.set(1);
      contentOpacityMv.set(0);

      const unsubProgress = progressMv.on("change", syncOpenGeometry);

      const attachResizeSync = () => {
        if (cancelled || !targetFrameRef.current) return;
        resizeObserverRef.current?.disconnect();
        const ro = new ResizeObserver((entries) => {
          if (cancelled || !isEnteredRef.current) return;
          const entry = entries[0];
          if (!entry) return;
          const nextW = Math.round(entry.contentRect.width);
          const nextH = Math.round(entry.contentRect.height);
          if (nextW > 0 && nextH > 0) {
            widthMv.set(nextW);
            heightMv.set(nextH);
            applyLockedContentSize(nextW, nextH);
          }
        });
        ro.observe(targetFrameRef.current);
        resizeObserverRef.current = ro;
      };

      activeAnimsRef.current = [
        animate(progressMv, 1, {
          duration: MORPH_CURVES.modalOpenDuration,
          ease: "linear",
          onComplete: () => {
            if (cancelled) return;
            syncOpenGeometry(1);
            if (!isEnteredRef.current) {
              isEnteredRef.current = true;
              setIsEntered(true);
            }
            attachResizeSync();
            notifyStageModalLayoutChange();
          },
        }),
        animate(contentOpacityMv, 1, {
          delay: MORPH_CURVES.modalContentEnterDelay,
          duration: MORPH_CURVES.modalContentEnterDuration,
          ease: [0.22, 1, 0.36, 1],
        }),
      ];

      if (!entryPopover) {
        if (openedFromTooltip) {
          activeAnimsRef.current.push(
            animate(tipTextOpacityMv, 0, {
              duration: MORPH_CURVES.modalTipExitDuration,
              ease: [0.4, 0, 1, 1],
            }),
            animate(tipTextYMv, -3, {
              duration: MORPH_CURVES.modalTipExitDuration,
              ease: [0.4, 0, 1, 1],
            }),
            animate(tipTextScaleMv, 0.92, {
              duration: MORPH_CURVES.modalTipExitDuration,
              ease: [0.4, 0, 1, 1],
            })
          );
        } else {
          activeAnimsRef.current.push(
            animate(shellOpacityMv, 1, {
              duration: 0.075,
              ease: "easeOut",
            })
          );
        }
      }

      return () => {
        cancelled = true;
        unsubProgress();
        stopActiveAnims();
        resizeObserverRef.current?.disconnect();
        resizeObserverRef.current = null;
      };
    }

    // 退场阶段：锁定当前像素宽高后反向向中心聚拢并归位，支持展开中途打断平滑接续
    if (targetRect && targetRect.width > 0 && targetRect.height > 0) {
      applyLockedContentSize(Math.round(targetRect.width), Math.round(targetRect.height));
    }

    const fallbackCollapseTarget = getCollapseTargetRef.current
      ? getCollapseTargetRef.current()
      : collapseTarget;
    const exitEndpoint: ModalMorphEndpoint = getExitEndpointRef.current
      ? getExitEndpointRef.current()
      : fallbackCollapseTarget === "cover"
      ? { type: "cover" }
      : { type: "tooltip", id: latestIdRef.current };

    if (exitEndpoint.type === "cover") {
      transformOriginMv.set("50% 50%");
      tipTextOpacityMv.set(0);
      const coverDelta = computeCoverCollapseDelta(targetRect);
      const exitEase: [number, number, number, number] = [0.4, 0, 0.18, 1];

      activeAnimsRef.current = [
        animate(xMv, coverDelta.x, { duration: 0.24, ease: exitEase }),
        animate(yMv, coverDelta.y, { duration: 0.24, ease: exitEase }),
        animate(shellScaleMv, 0.12, { duration: 0.24, ease: exitEase }),
        animate(radiusMv, 999, { duration: 0.22, ease: [0.4, 0, 0.2, 1] }),
        animate(shellOpacityMv, 0, {
          delay: 0.14,
          duration: 0.1,
          ease: [0.32, 0, 0.67, 1],
          onComplete: () => {
            if (!cancelled) {
              safeToRemove?.();
              notifyStageModalLayoutChange();
            }
          },
        }),
      ];

      return () => {
        cancelled = true;
        stopActiveAnims();
      };
    }

    const startX = xMv.get();
    const startY = yMv.get();
    const startW = widthMv.get() > 0 ? widthMv.get() : Math.round(targetRect?.width ?? 768);
    const startH = heightMv.get() > 0 ? heightMv.get() : Math.round(targetRect?.height ?? 508);
    const startR = radiusMv.get() > 0 ? radiusMv.get() : 24;
    const startTint = denseTintOpacityMv.get();
    const startContentScale = contentScaleMv.get();

    // 退场回底栏方向时将缩放锚点切到底边中点，确保叠加 shellScaleMv 缩隐时下边框零垂直位移
    transformOriginMv.set("50% 100%");

    const makeCloseSync = (
      geom: ModalMorphGeometry,
      opts?: {
        targetWidth?: number;
        targetHeight?: number;
        targetRadius?: number;
        targetBottomOffset?: number;
        sizeCurve?: readonly [number, number, number, number];
        posXCurve?: readonly [number, number, number, number];
      }
    ) => {
      const startBottomOffset = startY + (startH - geom.targetHeight) * 0.5;
      const endW = opts?.targetWidth ?? geom.tipWidth;
      const endH = opts?.targetHeight ?? geom.tipHeight;
      const endR = opts?.targetRadius ?? geom.tipRadius;
      const targetBottomOffset = opts?.targetBottomOffset ?? geom.deltaBottomY;
      const sizeCurve = opts?.sizeCurve ?? MORPH_CURVES.modalCloseSize;
      const posXCurve = opts?.posXCurve ?? MORPH_CURVES.modalClosePosX;
      return (u: number) => {
        const uSize = evalCubicBezier(sizeCurve, u);
        const uPosX = evalCubicBezier(posXCurve, u);
        const w = Math.round((startW + (endW - startW) * uSize) * 100) / 100;
        const h = Math.round((startH + (endH - startH) * uSize) * 100) / 100;
        const bottomOffset = startBottomOffset + (targetBottomOffset - startBottomOffset) * uSize;
        xMv.set(startX + (geom.deltaX - startX) * uPosX);
        yMv.set(bottomOffset + (geom.targetHeight - h) * 0.5);
        widthMv.set(w);
        heightMv.set(h);
        radiusMv.set(computeOrganicRadius(endR, startR, 1 - uSize, w, h));
        denseTintOpacityMv.set(startTint * (1 - Math.min(1, uSize * 1.15)));
        contentScaleMv.set(
          startContentScale + (MORPH_CURVES.modalContentScaleStart - startContentScale) * uSize
        );
      };
    };

    const closeDur = MORPH_CURVES.modalCloseDuration;
    const contentExitDur = MORPH_CURVES.modalContentExitDuration;

    if (exitEndpoint.type === "popover") {
      const geom = computeModalMorphGeometry(exitEndpoint.id, targetRect, {
        width: exitEndpoint.width,
        height: exitEndpoint.height,
        radius: exitEndpoint.radius,
      });

      const syncExitGeometry = makeCloseSync(geom);
      progressMv.set(0);
      const unsubExitProgress = progressMv.on("change", syncExitGeometry);
      shellOpacityMv.set(1);
      tipTextOpacityMv.set(0);

      activeAnimsRef.current = [
        animate(contentOpacityMv, 0, {
          duration: contentExitDur,
          ease: [0.4, 0, 1, 1],
        }),
        animate(progressMv, 1, {
          duration: closeDur,
          ease: "linear",
          onComplete: () => {
            if (cancelled) return;
            syncExitGeometry(1);
            onHandoffToPopoverInstantRef.current?.(exitEndpoint.id);
            safeToRemove?.();
            notifyStageModalLayoutChange();
          },
        }),
      ];

      return () => {
        cancelled = true;
        unsubExitProgress();
        stopActiveAnims();
      };
    }

    const exitAnchorId = exitEndpoint.id;
    const geom = computeModalMorphGeometry(exitAnchorId, targetRect);

    const allowRestore = shouldRestoreHoverRef.current ? shouldRestoreHoverRef.current() : true;
    const isHoveringSource = Boolean(
      document.querySelector(`[data-dock-slot="${exitAnchorId}"]:hover`)
    );
    const willRestoreTooltip = allowRestore && isHoveringSource;

    const startBottomOffset = startY + (startH - geom.targetHeight) * 0.5;
    const dismissW = Math.max(20, Math.round(geom.tipWidth * 0.45));
    const dismissH = Math.max(14, Math.round(geom.tipHeight * 0.52));
    const dismissR = Math.round(dismissH * 0.5 * 100) / 100;
    const activeCloseDur = willRestoreTooltip ? closeDur : MORPH_CURVES.modalDismissDuration;

    const syncExitGeometry = willRestoreTooltip
      ? makeCloseSync(geom)
      : makeCloseSync(geom, {
          targetWidth: dismissW,
          targetHeight: dismissH,
          targetRadius: dismissR,
          targetBottomOffset: startBottomOffset,
          sizeCurve: MORPH_CURVES.modalDismissSize,
          posXCurve: MORPH_CURVES.modalDismissPosX,
        });
    progressMv.set(0);
    const unsubExitProgress = progressMv.on("change", syncExitGeometry);

    let finishedParts = 0;
    const handleExitPartDone = () => {
      if (cancelled) return;
      finishedParts += 1;
      if (finishedParts >= 2) {
        syncExitGeometry(1);
        if (willRestoreTooltip) {
          onRestoreTooltipInstantRef.current?.(exitAnchorId, getPanelTooltipText(exitAnchorId));
        }
        safeToRemove?.();
        notifyStageModalLayoutChange();
      }
    };

    activeAnimsRef.current = [
      animate(contentOpacityMv, 0, {
        duration: contentExitDur,
        ease: [0.4, 0, 1, 1],
      }),
      animate(progressMv, 1, {
        duration: activeCloseDur,
        ease: "linear",
        onComplete: handleExitPartDone,
      }),
    ];

    if (willRestoreTooltip) {
      shellOpacityMv.set(1);
      tipTextOpacityMv.set(0);
      tipTextYMv.set(3);
      tipTextScaleMv.set(0.92);
      activeAnimsRef.current.push(
        animate(tipTextOpacityMv, 1, {
          delay: MORPH_CURVES.modalTipEnterDelay,
          duration: MORPH_CURVES.modalTipEnterDuration,
          ease: [0.33, 1, 0.68, 1],
          onComplete: handleExitPartDone,
        }),
        animate(tipTextYMv, 0, {
          delay: MORPH_CURVES.modalTipEnterDelay,
          duration: MORPH_CURVES.modalTipEnterDuration,
          ease: [0.33, 1, 0.68, 1],
        }),
        animate(tipTextScaleMv, 1, {
          delay: MORPH_CURVES.modalTipEnterDelay,
          duration: MORPH_CURVES.modalTipEnterDuration,
          ease: [0.33, 1, 0.68, 1],
        })
      );
    } else {
      tipTextOpacityMv.set(0);
      activeAnimsRef.current.push(
        animate(shellScaleMv, 0.78, {
          duration: activeCloseDur,
          ease: [...MORPH_CURVES.modalDismissSize],
        }),
        animate(shellOpacityMv, 0, {
          delay: 0.025,
          duration: activeCloseDur - 0.025,
          ease: [0.32, 0, 0.67, 1],
          onComplete: handleExitPartDone,
        })
      );
    }

    return () => {
      cancelled = true;
      unsubExitProgress();
      stopActiveAnims();
    };
  }, [isPresent]); // eslint-disable-line react-hooks/exhaustive-deps

  return {
    isEntered,
    xMv,
    yMv,
    widthMv,
    heightMv,
    radiusMv,
    shellScaleMv,
    transformOriginMv,
    shellOpacityMv,
    denseTintOpacityMv,
    tipTextOpacityMv,
    tipTextYMv,
    tipTextScaleMv,
    contentOpacityMv,
    contentScaleMv,
  };
}
