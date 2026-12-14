import { useState, useEffect, useLayoutEffect, useRef, useCallback } from "react";
import { useMotionValue, animate } from "framer-motion";
import { PickerFilterType } from "./BatchAddFilterDrawer";
import {
  COLLECTION_EXIT_MS,
  COLLECTION_ENTER_SEC,
  COLLECTION_OPACITY_SEC,
  COLLECTION_ENTER_OFFSET_Y,
  COLLECTION_EXIT_EASE,
  COLLECTION_ENTER_EASE,
} from "./utils";

export type PendingSwapAction =
  | { type: "category"; target: string }
  | { type: "picker-open"; nextHasHeader: boolean }
  | { type: "picker-close" }
  | { type: "picker-filter"; target: PickerFilterType; nextHasHeader: boolean }
  | { type: "sort" }
  | { type: "queue-refresh" };

export interface UseCollectionSwapMotionParams {
  onCommitPendingSwap: (action: PendingSwapAction, prevExitHadTableHeader: boolean) => void;
  onCleanupFrozenState: () => void;
  onUnmountPending?: (pending: PendingSwapAction | null) => void;
}

/**
 * 列表/空态两段式清场与 Win11 刚体上浮入场通用 Framer Motion 原语：
 * 全程由 `animate(..., { onComplete })` 驱动退场闭环（零手写 setTimeout），
 * 并由单一 `onCommitPendingSwap` 分发全部挂起动作，避免退场窗口内跨动作打断导致状态撕裂。
 */
export function useCollectionSwapMotion({
  onCommitPendingSwap,
  onCleanupFrozenState,
  onUnmountPending,
}: UseCollectionSwapMotionParams) {
  const listBodyOpacityMv = useMotionValue(1);
  const listBodyYMv = useMotionValue(0);
  const tableHeaderOpacityMv = useMotionValue(1);

  const collectionPhaseRef = useRef<"idle" | "exiting" | "entering">("idle");
  const pendingSwapActionRef = useRef<PendingSwapAction | null>(null);
  const prevExitHadTableHeaderRef = useRef<boolean>(false);

  const exitTokenRef = useRef<number>(0);
  const collectionEnterTokenRef = useRef<number>(0);
  const handledEnterTokenRef = useRef<number>(0);
  const enterDelaySecRef = useRef<number>(0);
  const animateTableHeaderOnEnterRef = useRef<boolean>(false);
  const [collectionEnterSeq, setCollectionEnterSeq] = useState<number>(0);
  const collectionMotionCtrlsRef = useRef<Array<{ stop: () => void }>>([]);

  // 持有最新回调引用，确保 Framer Motion onComplete 始终访问最新业务闭包
  const commitRef = useRef(onCommitPendingSwap);
  commitRef.current = onCommitPendingSwap;
  const cleanupFrozenRef = useRef(onCleanupFrozenState);
  cleanupFrozenRef.current = onCleanupFrozenState;
  const unmountPendingRef = useRef(onUnmountPending);
  unmountPendingRef.current = onUnmountPending;

  const stopCollectionAnimations = useCallback(() => {
    exitTokenRef.current += 1;
    for (const ctrl of collectionMotionCtrlsRef.current) {
      ctrl.stop();
    }
    collectionMotionCtrlsRef.current = [];
  }, []);

  const resetCollectionMotionImmediate = useCallback(() => {
    stopCollectionAnimations();
    collectionPhaseRef.current = "idle";
    pendingSwapActionRef.current = null;
    animateTableHeaderOnEnterRef.current = false;
    enterDelaySecRef.current = 0;
    cleanupFrozenRef.current();
    listBodyOpacityMv.set(1);
    listBodyYMv.set(0);
    tableHeaderOpacityMv.set(1);
  }, [stopCollectionAnimations, listBodyOpacityMv, listBodyYMv, tableHeaderOpacityMv]);

  const recoverCollectionToRest = useCallback(
    (durationSec = 0.14) => {
      stopCollectionAnimations();
      collectionPhaseRef.current = "idle";
      pendingSwapActionRef.current = null;
      animateTableHeaderOnEnterRef.current = false;
      enterDelaySecRef.current = 0;
      cleanupFrozenRef.current();
      collectionMotionCtrlsRef.current = [
        animate(listBodyOpacityMv, 1, { duration: durationSec, ease: COLLECTION_ENTER_EASE }),
        animate(listBodyYMv, 0, { duration: durationSec, ease: COLLECTION_ENTER_EASE }),
        animate(tableHeaderOpacityMv, 1, { duration: durationSec, ease: COLLECTION_ENTER_EASE }),
      ];
    },
    [stopCollectionAnimations, listBodyOpacityMv, listBodyYMv, tableHeaderOpacityMv]
  );

  const scheduleEnterSweep = useCallback((animateHeader: boolean, delaySec = 0) => {
    animateTableHeaderOnEnterRef.current = animateHeader;
    enterDelaySecRef.current = delaySec;
    collectionPhaseRef.current = "entering";
    collectionEnterTokenRef.current += 1;
    setCollectionEnterSeq((s) => s + 1);
  }, []);

  /**
   * 退场途中改写挂起动作：不中断既有退场进度，仅同步表头显隐并刷新退场结束后将提交的目标动作。
   */
  const updatePendingExitAction = useCallback(
    (action: PendingSwapAction, prevHasHeader: boolean, nextHasHeader: boolean) => {
      pendingSwapActionRef.current = action;
      if (prevHasHeader && nextHasHeader) {
        tableHeaderOpacityMv.set(1);
      } else if (prevHasHeader && !nextHasHeader) {
        collectionMotionCtrlsRef.current.push(
          animate(tableHeaderOpacityMv, 0, { duration: 0.05, ease: COLLECTION_EXIT_EASE })
        );
      }
    },
    [tableHeaderOpacityMv]
  );

  /**
   * 启动统一退场淡出，并在 Framer Motion `onComplete` 帧原子提交最新 `pendingSwapAction`。
   */
  const beginExitAndCommit = useCallback(
    (
      action: PendingSwapAction,
      prevHasHeader: boolean,
      nextHasHeader: boolean,
      animateHeaderExit = true
    ) => {
      const wasEntering = collectionPhaseRef.current === "entering";
      stopCollectionAnimations();
      prevExitHadTableHeaderRef.current = prevHasHeader;

      const currentVis = Math.max(listBodyOpacityMv.get(), 0.25);
      const exitMs = wasEntering
        ? Math.max(30, Math.round(COLLECTION_EXIT_MS * Math.min(1, currentVis)))
        : COLLECTION_EXIT_MS;
      const exitSec = exitMs / 1000;

      collectionPhaseRef.current = "exiting";
      pendingSwapActionRef.current = action;
      const myExitToken = ++exitTokenRef.current;

      const ctrls: Array<{ stop: () => void }> = [
        animate(listBodyOpacityMv, 0, {
          duration: exitSec,
          ease: COLLECTION_EXIT_EASE,
          onComplete: () => {
            if (exitTokenRef.current !== myExitToken) return;
            const pending = pendingSwapActionRef.current;
            pendingSwapActionRef.current = null;
            if (!pending) {
              recoverCollectionToRest(0.12);
              return;
            }
            commitRef.current(pending, prevExitHadTableHeaderRef.current);
          },
        }),
      ];

      if (animateHeaderExit) {
        if (prevHasHeader && !nextHasHeader) {
          ctrls.push(
            animate(tableHeaderOpacityMv, 0, {
              duration: exitSec,
              ease: COLLECTION_EXIT_EASE,
            })
          );
        } else if (prevHasHeader && nextHasHeader) {
          tableHeaderOpacityMv.set(1);
        }
      }

      collectionMotionCtrlsRef.current = ctrls;
    },
    [stopCollectionAnimations, recoverCollectionToRest, listBodyOpacityMv, tableHeaderOpacityMv]
  );

  // 新列表提交后的首帧（绘制前）：复位至下方 96px 并启动 Win11 刚体上浮入场
  useLayoutEffect(() => {
    if (collectionEnterTokenRef.current === handledEnterTokenRef.current) {
      return;
    }
    handledEnterTokenRef.current = collectionEnterTokenRef.current;

    stopCollectionAnimations();

    const animateHeader = animateTableHeaderOnEnterRef.current;
    animateTableHeaderOnEnterRef.current = false;
    const enterDelay = enterDelaySecRef.current;
    enterDelaySecRef.current = 0;
    const enterToken = collectionEnterTokenRef.current;

    listBodyOpacityMv.set(0);
    listBodyYMv.set(COLLECTION_ENTER_OFFSET_Y);

    const ctrls: Array<{ stop: () => void }> = [
      animate(listBodyOpacityMv, 1, {
        duration: COLLECTION_OPACITY_SEC,
        delay: enterDelay,
        ease: "easeOut",
      }),
      animate(listBodyYMv, 0, {
        duration: COLLECTION_ENTER_SEC,
        delay: enterDelay,
        ease: COLLECTION_ENTER_EASE,
        onComplete: () => {
          if (
            collectionEnterTokenRef.current === enterToken &&
            collectionPhaseRef.current === "entering"
          ) {
            collectionPhaseRef.current = "idle";
          }
        },
      }),
    ];

    if (animateHeader) {
      tableHeaderOpacityMv.set(0);
      ctrls.push(
        animate(tableHeaderOpacityMv, 1, {
          duration: 0.12,
          delay: enterDelay,
          ease: "easeOut",
        })
      );
    } else {
      tableHeaderOpacityMv.set(1);
    }

    collectionMotionCtrlsRef.current = ctrls;
  }, [
    collectionEnterSeq,
    stopCollectionAnimations,
    listBodyOpacityMv,
    listBodyYMv,
    tableHeaderOpacityMv,
  ]);

  // 组件卸载时中止全部动画并交由上层刷盘挂起分类
  useEffect(() => {
    return () => {
      exitTokenRef.current += 1;
      for (const ctrl of collectionMotionCtrlsRef.current) {
        ctrl.stop();
      }
      collectionMotionCtrlsRef.current = [];
      const pending = pendingSwapActionRef.current;
      pendingSwapActionRef.current = null;
      unmountPendingRef.current?.(pending);
    };
  }, []);

  return {
    listBodyOpacityMv,
    listBodyYMv,
    tableHeaderOpacityMv,
    collectionPhaseRef,
    pendingSwapActionRef,
    prevExitHadTableHeaderRef,
    stopCollectionAnimations,
    resetCollectionMotionImmediate,
    recoverCollectionToRest,
    scheduleEnterSweep,
    updatePendingExitAction,
    beginExitAndCommit,
  };
}
