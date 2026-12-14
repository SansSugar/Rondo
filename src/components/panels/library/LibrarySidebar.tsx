import React, { useState, useEffect, useLayoutEffect, useRef, useCallback } from "react";
import { motion, AnimatePresence, useMotionValue, animate } from "framer-motion";
import { Playlist } from "../../../types/library";
import { useModalEntered } from "../UnifiedStageModal";
import { useTranslation } from "../../../i18n";
import { ScrollFadeText } from "../../common/ScrollFadeText";

// 仅在软件运行期内存保留关闭面板前的侧边栏滚动位置；彻底重启后重置回顶部
let sessionLibrarySidebarScrollTop = 0;

export interface LibrarySidebarProps {
  totalTrackCount: number;
  favoriteCount: number;
  queueCount: number;
  recentCount: number;
  playlists: Playlist[];
  activeCategory: string;
  setActiveCategory: (cat: string) => void;
  onCreatePlaylist: (name: string) => Promise<void>;
  onContextMenuPlaylist: (e: React.MouseEvent, pl: Playlist) => void;
  onContextMenuQueue: (e: React.MouseEvent) => void;
  onContextMenuRecent: (e: React.MouseEvent) => void;
  contextMenuTargetKey: string | null;
  editingPlaylistId: number | null;
  editingPlaylistName: string;
  setEditingPlaylistName: (v: string) => void;
  onSaveRename: () => void;
  onCancelRename: () => void;
}

export const LibrarySidebar: React.FC<LibrarySidebarProps> = React.memo(({
  totalTrackCount,
  favoriteCount,
  queueCount,
  recentCount,
  playlists,
  activeCategory,
  setActiveCategory,
  onCreatePlaylist,
  onContextMenuPlaylist,
  onContextMenuQueue,
  onContextMenuRecent,
  contextMenuTargetKey,
  editingPlaylistId,
  editingPlaylistName,
  setEditingPlaylistName,
  onSaveRename,
  onCancelRename,
}) => {
  const { t } = useTranslation();
  const isModalEntered = useModalEntered();
  const [isCreating, setIsCreating] = useState(false);
  const [createName, setCreateName] = useState("");
  const [isSubmittingCreate, setIsSubmittingCreate] = useState(false);
  const createInputRef = useRef<HTMLInputElement>(null);
  const renameSettledRef = useRef(false);

  const itemBtnRefs = useRef<Map<string, HTMLElement>>(new Map());
  const sidebarScrollRef = useRef<HTMLDivElement>(null);
  const hasMeasuredRef = useRef(false);
  const indicatorY = useMotionValue(0);
  const indicatorHeight = useMotionValue(34);
  const activeAnimRef = useRef<{ stop: () => void } | null>(null);
  const [indicatorVisible, setIndicatorVisible] = useState(false);

  useLayoutEffect(() => {
    const el = sidebarScrollRef.current;
    if (el && sessionLibrarySidebarScrollTop > 0) {
      el.scrollTop = sessionLibrarySidebarScrollTop;
    }
  }, []);

  const registerNavRef = useCallback(
    (key: string) => (node: HTMLElement | null) => {
      if (node) {
        itemBtnRefs.current.set(key, node);
      } else {
        itemBtnRefs.current.delete(key);
      }
    },
    []
  );

  useEffect(() => {
    renameSettledRef.current = false;
  }, [editingPlaylistId]);

  useLayoutEffect(() => {
    const el = itemBtnRefs.current.get(activeCategory);
    if (!el) {
      setIndicatorVisible(false);
      return;
    }
    const nextY = el.offsetTop;
    const nextH = el.offsetHeight;

    if (!hasMeasuredRef.current || !isModalEntered) {
      hasMeasuredRef.current = true;
      activeAnimRef.current?.stop();
      activeAnimRef.current = null;
      indicatorY.set(nextY);
      indicatorHeight.set(nextH);
      setIndicatorVisible(true);
      return;
    }

    indicatorHeight.set(nextH);
    setIndicatorVisible(true);
    // 切换目标时不提前 stop()，使连续打断时平滑继承当前速度
    activeAnimRef.current = animate(indicatorY, nextY, {
      type: "spring",
      stiffness: 520,
      damping: 36,
      mass: 0.7,
    });
  }, [activeCategory, playlists, editingPlaylistId, isModalEntered, indicatorY, indicatorHeight]);

  useEffect(() => {
    return () => {
      activeAnimRef.current?.stop();
      activeAnimRef.current = null;
    };
  }, []);

  const handleStartCreate = () => {
    setIsCreating(true);
    setCreateName("");
  };

  const handleCancelCreate = () => {
    setIsCreating(false);
    setCreateName("");
  };

  const handleCommitCreate = async () => {
    const trimmed = createName.trim();
    if (!trimmed || isSubmittingCreate) {
      handleCancelCreate();
      return;
    }
    try {
      setIsSubmittingCreate(true);
      await onCreatePlaylist(trimmed);
      handleCancelCreate();
    } catch {
      // 错误由上层捕获
    } finally {
      setIsSubmittingCreate(false);
    }
  };

  return (
    <div
      style={{ background: "var(--quartz-sidebar-bg)" }}
      className="w-48 border-r border-slate-900/[0.085] dark:border-white/[0.085] shadow-[inset_-1px_0_0_rgba(255,255,255,0.75)] dark:shadow-[inset_-1px_0_0_rgba(255,255,255,0.06)] flex flex-col pt-3 px-3.5 pb-3.5 shrink-0"
    >
      <div
        ref={sidebarScrollRef}
        onScroll={(e) => {
          sessionLibrarySidebarScrollTop = e.currentTarget.scrollTop;
        }}
        className="flex-1 overflow-y-auto custom-scrollbar pr-0.5"
      >
        <div className="relative flex flex-col gap-1">
          {/* 单常驻 GPU 激活底板：基于 offsetTop 纯位移驱动，高频连点时不触发节点重建与 FLIP 测量 */}
          <motion.div
            aria-hidden="true"
            style={{
              y: indicatorY,
              height: indicatorHeight,
              opacity: indicatorVisible ? 1 : 0,
            }}
            className="pointer-events-none absolute top-0 left-0 right-0 quartz-active-tile rounded-[10px] z-0 flex items-center transform-gpu will-change-transform"
          >
            <span
              style={{
                background: "var(--ambient-accent, #D97706)",
                boxShadow: "0 0 6px var(--ambient-glow, rgba(217, 119, 6, 0.4))",
              }}
              className="w-[3px] h-3.5 rounded-full ml-1.5"
            />
          </motion.div>

          <button
            ref={registerNavRef("all")}
            type="button"
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              setActiveCategory("all");
            }}
            onClick={(e) => {
              if (e.detail === 0) {
                setActiveCategory("all");
              }
            }}
            data-hover-disabled={activeCategory === "all" ? "true" : undefined}
            className={`quartz-hover-surface relative flex items-center justify-between w-full h-[34px] pl-3 pr-2.5 rounded-[10px] text-xs focus:outline-none focus-visible:outline-none ${
              activeCategory === "all"
                ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                : "text-[#475569] dark:text-[#94A3B8] font-medium hover:text-[#0F172A] dark:hover:text-[#F1F5F9]"
            }`}
          >
            <div className="relative z-10 flex items-center gap-2.5 min-w-0 flex-1 text-left">
              <span
                style={activeCategory === "all" ? { color: "var(--ambient-accent, #D97706)" } : undefined}
                className="shrink-0 flex items-center justify-center w-4 h-4 text-slate-500 dark:text-[#94A3B8]"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" />
                </svg>
              </span>
              <span className="truncate flex-1 min-w-0">{t("library.categories.all")}</span>
            </div>
            <span className="relative z-10 min-w-[20px] text-right font-sans font-medium tabular-nums text-xs text-[#64748B] dark:text-[#94A3B8] shrink-0 ml-2">
              {totalTrackCount}
            </span>
          </button>

          <button
            ref={registerNavRef("favorites")}
            type="button"
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              setActiveCategory("favorites");
            }}
            onClick={(e) => {
              if (e.detail === 0) {
                setActiveCategory("favorites");
              }
            }}
            data-hover-disabled={activeCategory === "favorites" ? "true" : undefined}
            className={`quartz-hover-surface relative flex items-center justify-between w-full h-[34px] pl-3 pr-2.5 rounded-[10px] text-xs focus:outline-none focus-visible:outline-none ${
              activeCategory === "favorites"
                ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                : "text-[#475569] dark:text-[#94A3B8] font-medium hover:text-[#0F172A] dark:hover:text-[#F1F5F9]"
            }`}
          >
            <div className="relative z-10 flex items-center gap-2.5 min-w-0 flex-1 text-left">
              <span
                style={activeCategory === "favorites" ? { color: "var(--ambient-accent, #D97706)" } : undefined}
                className="shrink-0 flex items-center justify-center w-4 h-4 text-slate-500 dark:text-[#94A3B8]"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
                </svg>
              </span>
              <span className="truncate flex-1 min-w-0">{t("library.categories.favorites")}</span>
            </div>
            <span className="relative z-10 min-w-[20px] text-right font-sans font-medium tabular-nums text-xs text-[#64748B] dark:text-[#94A3B8] shrink-0 ml-2">
              {favoriteCount}
            </span>
          </button>

          {/* 分隔线：在 Y = 88px 处与右侧头部底边水平对齐 */}
          <div className="px-1 my-0.5">
            <div className="quartz-divider" />
          </div>

          <button
            ref={registerNavRef("queue")}
            type="button"
            data-context-menu-target="true"
            data-context-active={contextMenuTargetKey === "queue" ? "true" : undefined}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              setActiveCategory("queue");
            }}
            onClick={(e) => {
              if (e.detail === 0) {
                setActiveCategory("queue");
              }
            }}
            onContextMenu={onContextMenuQueue}
            data-hover-disabled={activeCategory === "queue" ? "true" : undefined}
            className={`quartz-hover-surface relative flex items-center justify-between w-full h-[34px] pl-3 pr-2.5 rounded-[10px] text-xs focus:outline-none focus-visible:outline-none ${
              activeCategory === "queue"
                ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                : "text-[#475569] dark:text-[#94A3B8] font-medium hover:text-[#0F172A] dark:hover:text-[#F1F5F9]"
            }`}
          >
            <div className="relative z-10 flex items-center gap-2.5 min-w-0 flex-1 text-left">
              <span
                style={activeCategory === "queue" ? { color: "var(--ambient-accent, #D97706)" } : undefined}
                className="shrink-0 flex items-center justify-center w-4 h-4 text-slate-500 dark:text-[#94A3B8]"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15V6" />
                  <path d="M18.5 18a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z" />
                  <path d="M12 12H3" />
                  <path d="M16 6H3" />
                  <path d="M12 18H3" />
                </svg>
              </span>
              <span className="truncate flex-1 min-w-0">{t("library.categories.queue")}</span>
            </div>
            <span className="relative z-10 min-w-[20px] text-right font-sans font-medium tabular-nums text-xs text-[#64748B] dark:text-[#94A3B8] shrink-0 ml-2">
              {queueCount}
            </span>
          </button>

          <button
            ref={registerNavRef("recent")}
            type="button"
            data-context-menu-target="true"
            data-context-active={contextMenuTargetKey === "recent" ? "true" : undefined}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              setActiveCategory("recent");
            }}
            onClick={(e) => {
              if (e.detail === 0) {
                setActiveCategory("recent");
              }
            }}
            onContextMenu={onContextMenuRecent}
            data-hover-disabled={activeCategory === "recent" ? "true" : undefined}
            className={`quartz-hover-surface relative flex items-center justify-between w-full h-[34px] pl-3 pr-2.5 rounded-[10px] text-xs focus:outline-none focus-visible:outline-none ${
              activeCategory === "recent"
                ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                : "text-[#475569] dark:text-[#94A3B8] font-medium hover:text-[#0F172A] dark:hover:text-[#F1F5F9]"
            }`}
          >
            <div className="relative z-10 flex items-center gap-2.5 min-w-0 flex-1 text-left">
              <span
                style={activeCategory === "recent" ? { color: "var(--ambient-accent, #D97706)" } : undefined}
                className="shrink-0 flex items-center justify-center w-4 h-4 text-slate-500 dark:text-[#94A3B8]"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="9" />
                  <polyline points="12 7 12 12 15.5 14" />
                </svg>
              </span>
              <span className="truncate flex-1 min-w-0">{t("library.categories.recent")}</span>
            </div>
            <span className="relative z-10 min-w-[20px] text-right font-sans font-medium tabular-nums text-xs text-[#64748B] dark:text-[#94A3B8] shrink-0 ml-2">
              {recentCount}
            </span>
          </button>

          <div className="px-1 my-0.5">
            <div className="quartz-divider" />
          </div>

          <div className="relative w-full h-[34px] pl-3 pr-2.5 rounded-[10px] text-xs font-semibold select-none flex items-center justify-between">
            <div
              className={`flex items-center gap-2.5 truncate text-[#475569] dark:text-[#94A3B8] transition-opacity duration-150 ${
                isCreating ? "opacity-0 pointer-events-none" : "opacity-100"
              }`}
            >
              <span className="shrink-0 flex items-center justify-center w-4 h-4 text-slate-500 dark:text-[#94A3B8]">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
                </svg>
              </span>
              <span className="truncate">{t("library.categories.playlists")}</span>
            </div>

            <button
              type="button"
              onMouseDown={(e) => {
                // 阻止取消按钮先触发输入框 blur 再触发 click 导致闪跳
                if (isCreating) e.preventDefault();
              }}
              onClick={isCreating ? handleCancelCreate : handleStartCreate}
              aria-label={
                isCreating
                  ? t("library.actions.cancelNewPlaylist")
                  : t("library.actions.newPlaylist")
              }
              className="w-[22px] h-[22px] -mr-[5.5px] rounded-md quartz-hover-surface quartz-hover-subtle flex items-center justify-center text-slate-400 dark:text-[#64748B] hover:text-slate-700 dark:hover:text-[#F1F5F9] transition-colors focus:outline-none z-20 shrink-0"
            >
              <motion.svg
                animate={{ rotate: isCreating ? 45 : 0 }}
                transition={{ type: "spring", stiffness: 440, damping: 28 }}
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.0"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="relative z-10"
              >
                <line x1="12" y1="5" x2="12" y2="19" />
                <line x1="5" y1="12" x2="19" y2="12" />
              </motion.svg>
            </button>

            <AnimatePresence>
              {isCreating && (
                <motion.div
                  initial={{ opacity: 0, scaleX: 0.15 }}
                  animate={{ opacity: 1, scaleX: 1 }}
                  exit={{ opacity: 0, scaleX: 0.15 }}
                  transition={{ type: "spring", stiffness: 440, damping: 30, mass: 0.7 }}
                  style={{ transformOrigin: "calc(100% - 10px) 50%" }}
                  className="absolute inset-0 z-10 pl-3 pr-7 rounded-[10px] quartz-active-tile flex items-center"
                >
                  <span
                    style={{
                      background: "var(--ambient-accent, #D97706)",
                      boxShadow: "0 0 6px var(--ambient-glow, rgba(217, 119, 6, 0.4))",
                    }}
                    className="absolute left-1.5 top-1/2 -translate-y-1/2 w-[3px] h-3.5 rounded-full z-10 pointer-events-none"
                  />

                  <div className="flex items-center gap-2.5 flex-1 min-w-0 h-full">
                    <span
                      style={{ color: "var(--ambient-accent, #D97706)" }}
                      className="shrink-0 flex items-center justify-center w-4 h-4"
                    >
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
                      </svg>
                    </span>
                    <input
                      ref={createInputRef}
                      type="text"
                      autoFocus
                      placeholder={t("library.actions.playlistNamePlaceholder")}
                      value={createName}
                      disabled={isSubmittingCreate}
                      onChange={(e) => setCreateName(e.target.value)}
                      onBlur={() => {
                        if (!isSubmittingCreate && !createName.trim()) {
                          handleCancelCreate();
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          if (e.nativeEvent.isComposing) return;
                          e.preventDefault();
                          handleCommitCreate();
                        } else if (e.key === "Escape") {
                          if (e.nativeEvent.isComposing) return;
                          e.preventDefault();
                          handleCancelCreate();
                        }
                      }}
                      className="flex-1 min-w-0 bg-transparent text-xs text-slate-800 dark:text-[#F1F5F9] placeholder:text-slate-400 dark:placeholder:text-[#64748B] font-normal focus:outline-none p-0 m-0 border-0 h-full leading-normal"
                    />
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {playlists.map((pl) => {
            const catKey = `playlist-${pl.id}`;
            const isActive = activeCategory === catKey;
            const isEditing = editingPlaylistId === pl.id;

            if (isEditing) {
              return (
                <div
                  key={pl.id}
                  ref={registerNavRef(catKey)}
                  className="relative z-10 h-[34px] flex items-center"
                >
                  <input
                    type="text"
                    autoFocus
                    value={editingPlaylistName}
                    onChange={(e) => setEditingPlaylistName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        if (e.nativeEvent.isComposing) return;
                        e.preventDefault();
                        if (renameSettledRef.current) return;
                        renameSettledRef.current = true;
                        onSaveRename();
                      } else if (e.key === "Escape") {
                        if (e.nativeEvent.isComposing) return;
                        e.preventDefault();
                        renameSettledRef.current = true;
                        onCancelRename();
                      }
                    }}
                    onBlur={() => {
                      if (renameSettledRef.current) return;
                      renameSettledRef.current = true;
                      onSaveRename();
                    }}
                    className="quartz-input w-full h-[32px] text-xs px-2.5 rounded-[10px]"
                  />
                </div>
              );
            }

            return (
              <button
                key={pl.id}
                ref={registerNavRef(catKey)}
                type="button"
                data-context-menu-target="true"
                data-context-active={contextMenuTargetKey === `playlist-${pl.id}` ? "true" : undefined}
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  setActiveCategory(catKey);
                }}
                onClick={(e) => {
                  if (e.detail === 0) {
                    setActiveCategory(catKey);
                  }
                }}
                onContextMenu={(e) => onContextMenuPlaylist(e, pl)}
                data-hover-disabled={isActive ? "true" : undefined}
                className={`quartz-hover-surface relative flex items-center justify-between w-full h-[34px] pl-3 pr-2.5 rounded-[10px] text-xs focus:outline-none focus-visible:outline-none ${
                  isActive
                    ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                    : "text-[#475569] dark:text-[#94A3B8] font-medium hover:text-[#0F172A] dark:hover:text-[#F1F5F9]"
                }`}
              >
                <div className="relative z-10 flex items-center gap-2.5 min-w-0 flex-1 text-left">
                  <span
                    style={isActive ? { color: "var(--ambient-accent, #D97706)" } : undefined}
                    className="shrink-0 flex items-center justify-center w-4 h-4 text-slate-500 dark:text-[#94A3B8]"
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                      <line x1="8" y1="6" x2="21" y2="6" /><line x1="8" y1="12" x2="21" y2="12" /><line x1="8" y1="18" x2="21" y2="18" /><line x1="3" y1="6" x2="3.01" y2="6" /><line x1="3" y1="12" x2="3.01" y2="12" /><line x1="3" y1="18" x2="3.01" y2="18" />
                    </svg>
                  </span>
                  <ScrollFadeText
                    text={pl.name}
                    className="flex-1 min-w-0 text-left font-medium"
                    maskWidth={16}
                  >
                    {pl.name}
                  </ScrollFadeText>
                </div>
                <span className="relative z-10 min-w-[20px] text-right font-sans font-medium tabular-nums text-xs text-[#64748B] dark:text-[#94A3B8] shrink-0 ml-2">
                  {pl.track_count}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
});
