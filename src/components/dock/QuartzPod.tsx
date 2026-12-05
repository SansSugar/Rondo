import React, { useState, useRef, useEffect, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { usePlayerStore } from "../../stores/usePlayerStore";
import { useLibraryStore } from "../../stores/useLibraryStore";
import { toast } from "../../stores/useToastStore";
import { SubButtonTooltip } from "./SubButtonTooltip";
import { useTranslation } from "../../i18n";

interface QuartzPodProps {
  onAdjustLyricOffset?: (deltaMs: number) => void;
}

interface BindMediaResult {
  boundPath: string;
  syncedToLibrary: boolean;
  action: "direct" | "copied" | "renamed" | "matched";
}

type SubButtonId = "ab" | "bind-lyric" | "bind-cover" | "lyric-prev" | "lyric-next";
type AbVisualStage = "idle" | "marked-a" | "active";

const AbRepeatIcon: React.FC<{ stage: AbVisualStage }> = ({ stage }) => {
  const accent = "var(--ambient-accent, #D97706)";
  const isMarkedA = stage === "marked-a";
  const isActive = stage === "active";
  const pathTransitionStyle: React.CSSProperties = {
    transition: "stroke 260ms cubic-bezier(0.22, 1, 0.36, 1), stroke-opacity 260ms ease",
  };

  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="w-4 h-4"
    >
      <path
        d="M 5.5 4.5 H 3.5 V 19.5 H 5.5"
        stroke={isMarkedA || isActive ? accent : "currentColor"}
        strokeWidth={isMarkedA || isActive ? "2.2" : "1.9"}
        strokeOpacity={isMarkedA || isActive ? 1 : 0.88}
        style={pathTransitionStyle}
      />

      <path
        d="M 18.5 4.5 H 20.5 V 19.5 H 18.5"
        stroke={isActive ? accent : "currentColor"}
        strokeWidth={isActive ? "2.2" : "1.9"}
        strokeDasharray={isMarkedA ? "2.4 2.4" : undefined}
        strokeOpacity={isMarkedA ? 0.34 : isActive ? 1 : 0.88}
        style={pathTransitionStyle}
      />

      <path
        d="M 7.5 8.75 H 16.2"
        stroke={isMarkedA || isActive ? accent : "currentColor"}
        strokeWidth={isMarkedA || isActive ? "2.1" : "1.9"}
        strokeOpacity={isMarkedA || isActive ? 1 : 0.88}
        style={pathTransitionStyle}
      />
      <path
        d="M 13.7 6.25 L 16.5 8.75 L 13.7 11.25"
        stroke={isMarkedA || isActive ? accent : "currentColor"}
        strokeWidth={isMarkedA || isActive ? "2.1" : "1.9"}
        strokeOpacity={isMarkedA || isActive ? 1 : 0.88}
        style={pathTransitionStyle}
      />

      <path
        d="M 16.5 15.25 H 7.8"
        stroke={isActive ? accent : "currentColor"}
        strokeWidth={isActive ? "2.1" : "1.9"}
        strokeDasharray={isMarkedA ? "2.2 2.2" : undefined}
        strokeOpacity={isMarkedA ? 0.34 : isActive ? 1 : 0.88}
        style={pathTransitionStyle}
      />
      <path
        d="M 10.3 12.75 L 7.5 15.25 L 10.3 17.75"
        stroke={isActive ? accent : "currentColor"}
        strokeWidth={isActive ? "2.1" : "1.9"}
        strokeOpacity={isMarkedA ? 0.34 : isActive ? 1 : 0.88}
        style={pathTransitionStyle}
      />
    </svg>
  );
};

/**
 * 底栏“更多功能”弹出胶囊内容（A-B 区间循环、手动绑定歌词/封面与歌词时间偏移微调）。
 */
export const QuartzPod: React.FC<QuartzPodProps> = ({
  onAdjustLyricOffset,
}) => {
  const abState = usePlayerStore((s) => s.abState);
  const cycleAbRepeat = usePlayerStore((s) => s.cycleAbRepeat);
  const currentTrack = useLibraryStore((s) => s.currentTrack);
  const hasTrack = Boolean(currentTrack);
  const { t } = useTranslation();

  const isMarkedA = typeof abState === "object" && abState !== null && "MarkedA" in abState;
  const isActiveLoop = typeof abState === "object" && abState !== null && "ActiveLoop" in abState;
  const abVisualStage: AbVisualStage = isActiveLoop
    ? "active"
    : isMarkedA
    ? "marked-a"
    : "idle";

  const [activeSubBtn, setActiveSubBtn] = useState<SubButtonId | null>(null);
  const activeSubBtnRef = useRef<SubButtonId | null>(null);
  activeSubBtnRef.current = activeSubBtn;
  const prevSubBtnRef = useRef<SubButtonId | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const leaveTimerRef = useRef<number | null>(null);
  const isBindingDialogOpenRef = useRef(false);
  const btnRefs = useRef<Record<SubButtonId, HTMLButtonElement | null>>({
    ab: null,
    "bind-lyric": null,
    "bind-cover": null,
    "lyric-prev": null,
    "lyric-next": null,
  });

  const clearHoverTimers = useCallback(() => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
  }, []);

  const getSubButtonText = useCallback(
    (btnId: SubButtonId): string => {
      switch (btnId) {
        case "ab":
          if (isActiveLoop) return t("dock.abClear");
          if (isMarkedA) return t("dock.abSetB");
          return t("dock.abSetA");
        case "bind-lyric":
          return t("dock.bindLyric");
        case "bind-cover":
          return t("dock.bindCover");
        case "lyric-prev":
          return t("dock.lyricEarlier");
        case "lyric-next":
          return t("dock.lyricLater");
      }
    },
    [isMarkedA, isActiveLoop, t]
  );

  const currentText = hasTrack && activeSubBtn ? getSubButtonText(activeSubBtn) : null;
  const isSwitching =
    prevSubBtnRef.current !== null && activeSubBtn !== null && prevSubBtnRef.current !== activeSubBtn;

  useEffect(() => {
    prevSubBtnRef.current = activeSubBtn;
  }, [activeSubBtn]);

  useEffect(() => {
    if (!hasTrack) {
      clearHoverTimers();
      setActiveSubBtn(null);
    }
  }, [hasTrack, clearHoverTimers]);

  const handlePointerEnter = (btnId: SubButtonId) => {
    if (!hasTrack) return;
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    // 提示气泡已显示时直接接力切换目标按钮，保持 activeSubBtn 连续非空以触发平滑滑移
    if (activeSubBtnRef.current !== null) {
      setActiveSubBtn(btnId);
      return;
    }
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      setActiveSubBtn(btnId);
    }, 80);
  };

  const handlePointerLeave = (btnId: SubButtonId) => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
    leaveTimerRef.current = window.setTimeout(() => {
      leaveTimerRef.current = null;
      setActiveSubBtn((prev) => (prev === btnId ? null : prev));
    }, 60);
  };

  const handlePodPointerLeave = () => {
    clearHoverTimers();
    setActiveSubBtn(null);
  };

  useEffect(() => {
    return () => {
      clearHoverTimers();
    };
  }, [clearHoverTimers]);

  const handleBindLyric = async (e: React.MouseEvent<HTMLButtonElement>) => {
    (e.currentTarget as HTMLElement)?.blur();
    if (!currentTrack || isBindingDialogOpenRef.current) return;
    isBindingDialogOpenRef.current = true;
    try {
      const res = await invoke<BindMediaResult | null>("bind_track_lyric_dialog", {
        trackId: currentTrack.id,
      });
      if (!res) return;
      const msg =
        res.action === "copied"
          ? t("dock.lyricBoundCopied")
          : res.action === "renamed"
          ? t("dock.lyricBoundRenamed")
          : t("dock.lyricBoundDirect");
      toast.success(msg);
    } catch (err) {
      console.error("绑定歌词失败:", err);
      toast.error(t("dock.lyricBindFailed"));
    } finally {
      isBindingDialogOpenRef.current = false;
    }
  };

  const handleBindCover = async (e: React.MouseEvent<HTMLButtonElement>) => {
    (e.currentTarget as HTMLElement)?.blur();
    if (!currentTrack || isBindingDialogOpenRef.current) return;
    isBindingDialogOpenRef.current = true;
    try {
      const res = await invoke<BindMediaResult | null>("bind_track_cover_dialog", {
        trackId: currentTrack.id,
      });
      if (!res) return;
      const msg =
        res.action === "copied"
          ? t("dock.coverBoundCopied")
          : res.action === "renamed"
          ? t("dock.coverBoundRenamed")
          : t("dock.coverBoundDirect");
      toast.success(msg);
    } catch (err) {
      console.error("绑定封面失败:", err);
      toast.error(t("dock.coverBindFailed"));
    } finally {
      isBindingDialogOpenRef.current = false;
    }
  };

  const btnDisabledClass = `quartz-sub-btn relative ${
    hasTrack ? "opacity-100" : "opacity-45"
  }`;

  const getSubBtnProps = (btnId: SubButtonId) => ({
    ref: (el: HTMLButtonElement | null) => {
      btnRefs.current[btnId] = el;
    },
    type: "button" as const,
    disabled: !hasTrack,
    "data-hover-disabled": !hasTrack ? ("true" as const) : undefined,
    onPointerEnter: () => handlePointerEnter(btnId),
    onPointerLeave: () => handlePointerLeave(btnId),
    className: btnDisabledClass,
  });

  return (
    <div
      className="quartz-pod-pill relative flex items-center h-full px-[5px] gap-[3px]"
      onPointerLeave={handlePodPointerLeave}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <SubButtonTooltip
        text={currentText}
        anchorEl={activeSubBtn ? btnRefs.current[activeSubBtn] : null}
        isSwitching={isSwitching}
      />

      <button
        {...getSubBtnProps("ab")}
        onClick={(e) => {
          (e.currentTarget as HTMLElement)?.blur();
          if (!hasTrack) return;
          cycleAbRepeat();
        }}
      >
        <span className="relative z-10 flex items-center justify-center pointer-events-none transform-gpu">
          <AbRepeatIcon stage={abVisualStage} />
        </span>
      </button>

      <div className="w-[1px] h-3 bg-slate-900/15 dark:bg-white/15 mx-0.5" />

      <button {...getSubBtnProps("bind-lyric")} onClick={handleBindLyric}>
        <span className="relative z-10 flex items-center justify-center pointer-events-none transform-gpu">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="w-[14px] h-[14px]"
          >
            <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
            <polyline points="14 2 14 8 20 8" />
            <line x1="16" y1="13" x2="8" y2="13" />
            <line x1="16" y1="17" x2="8" y2="17" />
          </svg>
        </span>
      </button>

      <button {...getSubBtnProps("bind-cover")} onClick={handleBindCover}>
        <span className="relative z-10 flex items-center justify-center pointer-events-none transform-gpu">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="w-[14px] h-[14px]"
          >
            <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
            <circle cx="9" cy="9" r="2" />
            <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
          </svg>
        </span>
      </button>

      <div className="w-[1px] h-3 bg-slate-900/15 dark:bg-white/15 mx-0.5" />

      <button
        {...getSubBtnProps("lyric-prev")}
        onClick={(e) => {
          (e.currentTarget as HTMLElement)?.blur();
          if (!hasTrack) return;
          onAdjustLyricOffset?.(-500);
        }}
      >
        <span className="relative z-10 flex items-center justify-center pointer-events-none transform-gpu">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="w-[14px] h-[14px]"
          >
            {/* 方向箭头向左做 1 单位视觉重心补偿，避免在圆钮中显偏右 */}
            <polygon points="10 19 1 12 10 5 10 19" />
            <polygon points="21 19 12 12 21 5 21 19" />
          </svg>
        </span>
      </button>

      <button
        {...getSubBtnProps("lyric-next")}
        onClick={(e) => {
          (e.currentTarget as HTMLElement)?.blur();
          if (!hasTrack) return;
          onAdjustLyricOffset?.(500);
        }}
      >
        <span className="relative z-10 flex items-center justify-center pointer-events-none transform-gpu">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="w-[14px] h-[14px]"
          >
            {/* 方向箭头向右做 1 单位视觉重心补偿，避免在圆钮中显偏左 */}
            <polygon points="14 19 23 12 14 5 14 19" />
            <polygon points="3 19 12 12 3 5 3 19" />
          </svg>
        </span>
      </button>
    </div>
  );
};
