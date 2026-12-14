import { useCallback, useEffect, useRef, useState } from "react";
import { ModalMorphEndpoint } from "../../components/panels/UnifiedStageModal";
import {
  MORPH_CURVES,
  SMALL_MENU_DEFAULT_WIDTH,
  SMALL_MENU_HEIGHT,
  SMALL_MENU_RADIUS,
} from "../../utils/morphMotion";

export type IslandPanelId = "library" | "eq" | "settings";

export type IslandPopoverOrigin = {
  id: "volume" | "more";
  width: number;
  height: number;
  radius: number;
};

export type IslandAction =
  | {
      type: "panel";
      panel: IslandPanelId;
      openedFromTooltip?: boolean;
      openedFromPopover?: IslandPopoverOrigin;
    }
  | { type: "popover"; popover: "volume" | "more" | "mode" };

export interface SettingsLaunchIntent {
  tab: "lyrics";
  expandOnlineSearch: boolean;
  seq: number;
}

/**
 * 中央景深大面板与底栏气泡双向串行交接协调 Hook：
 * - 维护大面板进退场终点、跨面板常驻外壳切换及与 volume/more 气泡的零帧交接
 * - 大面板向某气泡坍缩中途若再次点击同一气泡，改为取消交接直接收起，避免二次重置入场动画
 * - 输出 isPanelOccludingStage：面板入场完成后置 true 休眠底层 60fps 舞台，关闭时瞬间恢复
 */
export function useStagePanelCoordinator() {
  const [activePanel, setActivePanel] = useState<IslandPanelId | null>(null);
  const [settingsLaunchIntent, setSettingsLaunchIntent] = useState<SettingsLaunchIntent | null>(null);
  const settingsIntentSeqRef = useRef(0);
  const [panelOpenedFromTooltip, setPanelOpenedFromTooltip] = useState(false);
  const [panelOpenedFromPopover, setPanelOpenedFromPopover] =
    useState<IslandPopoverOrigin | null>(null);
  const [isPanelExiting, setIsPanelExiting] = useState(false);
  const [isPanelOccludingStage, setIsPanelOccludingStage] = useState(false);

  const pendingActionRef = useRef<IslandAction | null>(null);
  const closingPanelRef = useRef<IslandPanelId | null>(null);
  const closingExitEndpointRef = useRef<ModalMorphEndpoint | null>(null);
  const interruptedFromPopoverRef = useRef<IslandPopoverOrigin | null>(null);
  const cancelledPopoverHandoffRef = useRef<"volume" | "more" | null>(null);

  // 面板入场过渡完成后进入舞台休眠，消除 508px 毛玻璃下方 60fps 重采样；面板关闭瞬间立即解除休眠
  useEffect(() => {
    if (!activePanel) {
      setIsPanelOccludingStage(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setIsPanelOccludingStage(true);
    }, Math.round(MORPH_CURVES.modalOpenDuration * 1000));
    return () => {
      window.clearTimeout(timer);
    };
  }, [activePanel]);

  const handleClosePanel = useCallback(
    (collapseTarget: "dock" | "cover" = "dock") => {
      if (activePanel) {
        setSettingsLaunchIntent(null);
        closingExitEndpointRef.current =
          collapseTarget === "cover"
            ? { type: "cover" }
            : { type: "tooltip", id: activePanel };
        closingPanelRef.current = activePanel;
        cancelledPopoverHandoffRef.current = null;
        setIsPanelExiting(true);
        setActivePanel(null);
      }
    },
    [activePanel]
  );

  const shouldRestoreHoverOnDockExit = useCallback(() => {
    return pendingActionRef.current === null;
  }, []);

  const getPanelExitEndpoint = useCallback((): ModalMorphEndpoint => {
    if (closingExitEndpointRef.current) {
      return closingExitEndpointRef.current;
    }
    return { type: "tooltip", id: closingPanelRef.current ?? "library" };
  }, []);

  const handleRestoreTooltipInstant = useCallback(
    (id: "eq" | "library" | "settings", text: string) => {
      window.dispatchEvent(
        new CustomEvent("dock:restore-tooltip-instant", {
          detail: { id, text },
        })
      );
    },
    []
  );

  const handleHandoffToPopoverInstant = useCallback((id: "volume" | "more") => {
    // 若坍缩中途用户再次点击同一气泡取消交接，则跳过气泡打开直接收起
    if (cancelledPopoverHandoffRef.current === id) {
      cancelledPopoverHandoffRef.current = null;
      return;
    }
    const pending = pendingActionRef.current;
    if (pending && pending.type === "panel") {
      interruptedFromPopoverRef.current = {
        id,
        width: SMALL_MENU_DEFAULT_WIDTH[id],
        height: SMALL_MENU_HEIGHT,
        radius: SMALL_MENU_RADIUS,
      };
      return;
    }
    window.dispatchEvent(
      new CustomEvent("dock:handoff-open-popover", {
        detail: { popover: id },
      })
    );
  }, []);

  const handlePanelExitComplete = useCallback(() => {
    closingPanelRef.current = null;
    closingExitEndpointRef.current = null;
    cancelledPopoverHandoffRef.current = null;
    setIsPanelExiting(false);

    const next = pendingActionRef.current;
    const interruptedPop = interruptedFromPopoverRef.current;
    interruptedFromPopoverRef.current = null;
    if (next) {
      pendingActionRef.current = null;
      if (next.type === "panel") {
        const nextPopover = interruptedPop ?? next.openedFromPopover ?? null;
        setPanelOpenedFromPopover(nextPopover);
        setPanelOpenedFromTooltip(nextPopover ? false : Boolean(next.openedFromTooltip));
        setActivePanel(next.panel);
      } else if (next.type === "popover") {
        window.dispatchEvent(
          new CustomEvent("dock:open-popover", {
            detail: { popover: next.popover },
          })
        );
      }
      return;
    }

    window.dispatchEvent(new CustomEvent("dock:panel-exit-complete"));
  }, []);

  const handleRequestIslandAction = useCallback(
    (action: IslandAction): boolean => {
      if (action.type === "popover" && action.popover === "mode") {
        return false;
      }

      if (!activePanel && !closingPanelRef.current) {
        if (action.type === "panel") {
          closingExitEndpointRef.current = null;
          cancelledPopoverHandoffRef.current = null;
          const nextPopover = action.openedFromPopover ?? null;
          setPanelOpenedFromPopover(nextPopover);
          setPanelOpenedFromTooltip(nextPopover ? false : Boolean(action.openedFromTooltip));
          setActivePanel(action.panel);
          return true;
        }
        return false;
      }

      if (activePanel) {
        if (action.type === "panel") {
          if (action.panel === activePanel) {
            if (activePanel === "settings") setSettingsLaunchIntent(null);
            closingExitEndpointRef.current = { type: "tooltip", id: activePanel };
            closingPanelRef.current = activePanel;
            pendingActionRef.current = null;
            cancelledPopoverHandoffRef.current = null;
            setIsPanelExiting(true);
            setActivePanel(null);
            return true;
          }

          if (activePanel === "settings" && action.panel !== "settings") {
            setSettingsLaunchIntent(null);
          }
          closingExitEndpointRef.current = null;
          pendingActionRef.current = null;
          cancelledPopoverHandoffRef.current = null;
          setPanelOpenedFromPopover(null);
          setPanelOpenedFromTooltip(false);
          setActivePanel(action.panel);
          return true;
        }

        if (action.popover === "volume" || action.popover === "more") {
          if (activePanel === "settings") setSettingsLaunchIntent(null);
          closingExitEndpointRef.current = {
            type: "popover",
            id: action.popover,
            width: SMALL_MENU_DEFAULT_WIDTH[action.popover],
            height: SMALL_MENU_HEIGHT,
            radius: SMALL_MENU_RADIUS,
          };
          closingPanelRef.current = activePanel;
          pendingActionRef.current = null;
          cancelledPopoverHandoffRef.current = null;
          setIsPanelExiting(true);
          setActivePanel(null);
          return true;
        }

        if (activePanel === "settings") setSettingsLaunchIntent(null);
        closingExitEndpointRef.current = { type: "tooltip", id: activePanel };
        closingPanelRef.current = activePanel;
        pendingActionRef.current = action;
        setIsPanelExiting(true);
        setActivePanel(null);
        return true;
      }

      // 大面板正在向某二级气泡坍缩交接期间，用户再次点击同一气泡则取消交接直接收起
      if (
        action.type === "popover" &&
        (action.popover === "volume" || action.popover === "more") &&
        closingExitEndpointRef.current?.type === "popover" &&
        closingExitEndpointRef.current.id === action.popover
      ) {
        cancelledPopoverHandoffRef.current = action.popover;
        closingExitEndpointRef.current = {
          type: "tooltip",
          id: closingPanelRef.current ?? "library",
        };
        pendingActionRef.current = null;
        return true;
      }

      cancelledPopoverHandoffRef.current = null;
      pendingActionRef.current = action;
      return true;
    },
    [activePanel]
  );

  const handleToggleDirectly = useCallback(
    (panel: IslandPanelId) => {
      if (panel !== "settings") {
        setSettingsLaunchIntent(null);
      }
      handleRequestIslandAction({ type: "panel", panel });
    },
    [handleRequestIslandAction]
  );

  const handleOpenSettingsFromLyrics = useCallback(() => {
    settingsIntentSeqRef.current += 1;
    setSettingsLaunchIntent({
      tab: "lyrics",
      expandOnlineSearch: true,
      seq: settingsIntentSeqRef.current,
    });
    handleRequestIslandAction({ type: "panel", panel: "settings" });
  }, [handleRequestIslandAction]);

  return {
    activePanel,
    settingsLaunchIntent,
    panelOpenedFromTooltip,
    panelOpenedFromPopover,
    isPanelExiting,
    isPanelOccludingStage,
    handleClosePanel,
    shouldRestoreHoverOnDockExit,
    getPanelExitEndpoint,
    handleRestoreTooltipInstant,
    handleHandoffToPopoverInstant,
    handlePanelExitComplete,
    handleRequestIslandAction,
    handleToggleDirectly,
    handleOpenSettingsFromLyrics,
  };
}
