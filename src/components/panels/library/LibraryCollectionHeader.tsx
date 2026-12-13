import React from "react";
import { motion, AnimatePresence } from "framer-motion";
import { toast } from "../../../stores/useToastStore";
import { Track } from "../../../types/library";
import { PlayMode } from "../../../types/settings";
import { BUILTIN_QUEUE_CONTEXT, useTranslation } from "../../../i18n";
import { ScrollFadeText } from "../../common/ScrollFadeText";
import { FeatheredSweepText } from "../../common/FeatheredSweepText";
import { PlaylistCollageCover } from "./PlaylistCollageCover";
import { CollectionHeaderMeta, HEADER_ICON_TRANSITION } from "./utils";

const HeaderTrashIcon: React.FC = () => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.0"
    strokeLinecap="round"
    strokeLinejoin="round"
    className="shrink-0"
  >
    <polyline points="3 6 5 6 21 6" />
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
  </svg>
);

export interface LibraryCollectionHeaderProps {
  headerViewMeta: CollectionHeaderMeta | null;
  visualHeaderMeta: CollectionHeaderMeta | null;
  activeCategory: string;
  visualCategory: string;
  tracks: Track[];
  favoriteTracks: Track[];
  playbackQueue: Track[];
  recentTracks: Track[];
  sortedSourceTracks: Track[];
  currentTrackId: number | null;
  currentCoverUrl: string | null;
  isBatchPickerOpen: boolean;
  isAddingFolder: boolean;
  onPlayTrack: (track: Track, contextTracks?: Track[], contextName?: string) => void;
  onPlayPlaylist: (playlistId: number, startIndex?: number, shuffle?: boolean) => void;
  onClearQueue: () => void;
  onSetPlayMode: (mode: PlayMode) => void;
  onClearRecentTracks: () => Promise<void>;
  onAddFolderToLibrary: () => Promise<void>;
  onOpenBatchPicker: () => void;
  onCloseBatchPicker: () => void;
}

export const LibraryCollectionHeader: React.FC<LibraryCollectionHeaderProps> = ({
  headerViewMeta,
  visualHeaderMeta,
  activeCategory,
  visualCategory,
  tracks,
  favoriteTracks,
  playbackQueue,
  recentTracks,
  sortedSourceTracks,
  currentTrackId,
  currentCoverUrl,
  isBatchPickerOpen,
  isAddingFolder,
  onPlayTrack,
  onPlayPlaylist,
  onClearQueue,
  onSetPlayMode,
  onClearRecentTracks,
  onAddFolderToLibrary,
  onOpenBatchPicker,
  onCloseBatchPicker,
}) => {
  const { t } = useTranslation();

  return (
    <AnimatePresence initial={false}>
      {headerViewMeta && (() => {
        const actionMeta = visualHeaderMeta ?? headerViewMeta;
        const kind = actionMeta.headerKind;
        const actionPlaylist = actionMeta.playlist;
        const isRecededByPicker =
          (kind === "queue" || kind === "playlist" || kind === "favorites") &&
          isBatchPickerOpen;
        const hasTracks = actionMeta.hasActionTracks;
        const slot2Role = kind === "queue" ? "clear-queue" : "shuffle";
        const slot2Label =
          slot2Role === "clear-queue"
            ? t("library.actions.clearQueue")
            : t("library.actions.shuffle");
        const slot3Role =
          kind === "recent"
            ? "clear-recent"
            : kind === "all"
            ? "add-folder"
            : "add-tracks";
        const slot3Label =
          slot3Role === "clear-recent"
            ? t("library.actions.clearRecent")
            : slot3Role === "add-folder"
            ? t("library.actions.addFolder")
            : isBatchPickerOpen
            ? t("library.actions.cancelAdd")
            : t("library.actions.addTracks");
        const slot3Disabled =
          slot3Role === "clear-recent"
            ? recentTracks.length === 0
            : slot3Role === "add-folder"
            ? isAddingFolder
            : false;

        return (
          <motion.div
            key="playlist-header-shell"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 88, opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ type: "spring", stiffness: 420, damping: 34, mass: 0.7 }}
            className="overflow-hidden border-b border-slate-900/[0.085] dark:border-white/[0.085] shrink-0 bg-white/40 dark:bg-[#111827]/45"
          >
            <div className="h-[88px] px-4 flex items-center justify-between">
              {/* 歌单重命名仅通过侧边栏右键菜单触发，此处标题不绑定双击编辑 */}
              <div className="min-w-0 flex-1 pr-4 overflow-hidden relative h-16 flex items-center">
                <div className="flex items-center gap-3.5 min-w-0 w-full">
                  <PlaylistCollageCover
                    tracks={actionMeta.headerCoverTracks}
                    currentTrackId={currentTrackId}
                    currentCoverUrl={currentCoverUrl}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="h-[24px] flex items-center min-w-0">
                      <h2 className="w-full min-w-0 font-bold text-slate-800 dark:text-[#F1F5F9] text-lg select-none cursor-default m-0 p-0 leading-tight flex items-center">
                        <FeatheredSweepText
                          text={actionMeta.headerTitle}
                          sweepKey={actionMeta.headerViewId}
                          exitDuration={0.08}
                          enterDuration={0.17}
                          featherPx={22}
                          constrainMaxWidth
                          className="leading-tight"
                        >
                          <ScrollFadeText
                            key={actionMeta.headerViewId}
                            text={actionMeta.headerTitle}
                            className="max-w-full font-bold text-slate-800 dark:text-[#F1F5F9] text-lg"
                            maskWidth={18}
                          >
                            {actionMeta.headerTitle}
                          </ScrollFadeText>
                        </FeatheredSweepText>
                      </h2>
                    </div>

                    <div className="h-[18px] mt-0.5 flex items-center">
                      <p className="text-xs text-slate-400 dark:text-[#94A3B8] font-sans tabular-nums select-none whitespace-nowrap">
                        <FeatheredSweepText
                          text={actionMeta.headerSubtitle}
                          exitDuration={0.08}
                          enterDuration={0.17}
                          featherPx={18}
                          className="leading-normal"
                        />
                      </p>
                    </div>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={!hasTracks}
                  onClick={() => {
                    if (kind === "queue") {
                      if (playbackQueue.length > 0) {
                        onPlayTrack(playbackQueue[0]);
                      }
                    } else if (kind === "all") {
                      const targetTracks =
                        activeCategory === visualCategory ? sortedSourceTracks : tracks;
                      if (targetTracks.length > 0) {
                        onPlayTrack(targetTracks[0], targetTracks, BUILTIN_QUEUE_CONTEXT.all);
                      }
                    } else if (kind === "favorites") {
                      const targetTracks =
                        activeCategory === visualCategory ? sortedSourceTracks : favoriteTracks;
                      if (targetTracks.length > 0) {
                        onPlayTrack(targetTracks[0], targetTracks, BUILTIN_QUEUE_CONTEXT.favorites);
                      }
                    } else if (kind === "recent") {
                      const targetTracks =
                        activeCategory === visualCategory ? sortedSourceTracks : recentTracks;
                      if (targetTracks.length > 0) {
                        onPlayTrack(targetTracks[0], targetTracks, BUILTIN_QUEUE_CONTEXT.recent);
                      }
                    } else if (actionPlaylist) {
                      onPlayPlaylist(actionPlaylist.id, 0, false);
                    }
                  }}
                  className={`quartz-btn px-3.5 whitespace-nowrap ${
                    isRecededByPicker ? "quartz-btn-receded" : "quartz-btn-primary"
                  }`}
                >
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="currentColor"
                    stroke="none"
                    className={`shrink-0 transition-colors ${
                      !hasTracks
                        ? "text-slate-400/85 dark:text-white/30"
                        : isRecededByPicker
                        ? "text-slate-400 dark:text-[#64748B]"
                        : "text-slate-800 dark:text-[#F1F5F9]"
                    }`}
                  >
                    <polygon points="5 3 19 12 5 21 5 3" />
                  </svg>
                  <span>{t("library.actions.playAll")}</span>
                </button>

                <button
                  type="button"
                  disabled={!hasTracks}
                  onClick={() => {
                    if (kind === "queue") {
                      onClearQueue();
                      toast.info(t("library.toast.queueCleared"));
                    } else if (kind === "all" || kind === "favorites" || kind === "recent") {
                      const fallbackTracks =
                        kind === "all"
                          ? tracks
                          : kind === "favorites"
                          ? favoriteTracks
                          : recentTracks;
                      const targetTracks =
                        activeCategory === visualCategory ? sortedSourceTracks : fallbackTracks;
                      if (targetTracks.length === 0) return;
                      const randIdx =
                        targetTracks.length > 1
                          ? Math.floor(Math.random() * targetTracks.length)
                          : 0;
                      const ctxName =
                        kind === "all"
                          ? BUILTIN_QUEUE_CONTEXT.all
                          : kind === "favorites"
                          ? BUILTIN_QUEUE_CONTEXT.favorites
                          : BUILTIN_QUEUE_CONTEXT.recent;
                      onSetPlayMode("shuffle");
                      onPlayTrack(targetTracks[randIdx], targetTracks, ctxName);
                    } else if (actionPlaylist) {
                      onPlayPlaylist(actionPlaylist.id, 0, true);
                    }
                  }}
                  className={`group quartz-btn min-w-[94px] px-3 whitespace-nowrap ${
                    isRecededByPicker
                      ? "quartz-btn-receded"
                      : slot2Role === "clear-queue"
                      ? "quartz-btn-danger-subtle"
                      : "quartz-btn-secondary"
                  }`}
                >
                  <span className="relative w-[13px] h-[13px] shrink-0 flex items-center justify-center">
                    <AnimatePresence mode="wait" initial={false}>
                      <motion.span
                        key={slot2Role}
                        initial={{ opacity: 0, scale: 0.65, rotate: -14 }}
                        animate={{
                          opacity: 1,
                          scale: 1,
                          rotate: 0,
                          transition: HEADER_ICON_TRANSITION.enter,
                        }}
                        exit={{
                          opacity: 0,
                          scale: 0.65,
                          rotate: 14,
                          transition: HEADER_ICON_TRANSITION.exit,
                        }}
                        className="absolute inset-0 inline-flex items-center justify-center transform-gpu"
                      >
                        {slot2Role === "clear-queue" ? (
                          <HeaderTrashIcon />
                        ) : (
                          <svg
                            width="13"
                            height="13"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.0"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className={`shrink-0 transition-colors ${
                              !hasTracks
                                ? "text-slate-400/85 dark:text-white/30"
                                : isRecededByPicker
                                ? "text-slate-400 dark:text-[#64748B]"
                                : "text-slate-500 dark:text-[#94A3B8] group-hover:text-slate-800 dark:group-hover:text-[#F1F5F9]"
                            }`}
                          >
                            <polyline points="16 3 21 3 21 8" />
                            <line x1="4" y1="20" x2="21" y2="3" />
                            <polyline points="21 16 21 21 16 21" />
                            <line x1="15" y1="15" x2="21" y2="21" />
                            <line x1="4" y1="4" x2="9" y2="9" />
                          </svg>
                        )}
                      </motion.span>
                    </AnimatePresence>
                  </span>
                  <span className="relative h-4 inline-flex items-center justify-center">
                    <FeatheredSweepText
                      text={slot2Label}
                      align="center"
                      exitDuration={0.08}
                      enterDuration={0.17}
                      featherPx={20}
                      className="leading-none"
                    />
                  </span>
                </button>

                <button
                  type="button"
                  disabled={slot3Disabled}
                  onClick={async () => {
                    if (slot3Role === "clear-recent") {
                      try {
                        await onClearRecentTracks();
                        toast.info(t("library.toast.recentCleared"));
                      } catch {
                        toast.error(t("library.toast.clearFailed"));
                      }
                    } else if (slot3Role === "add-folder") {
                      await onAddFolderToLibrary();
                    } else if (!isBatchPickerOpen) {
                      onOpenBatchPicker();
                    } else {
                      onCloseBatchPicker();
                    }
                  }}
                  className={`group quartz-btn min-w-[94px] px-3 whitespace-nowrap ${
                    slot3Role === "clear-recent"
                      ? "quartz-btn-danger-subtle"
                      : "quartz-btn-secondary"
                  }`}
                >
                  <span className="relative w-[13px] h-[13px] shrink-0 flex items-center justify-center">
                    <AnimatePresence mode="wait" initial={false}>
                      <motion.span
                        key={slot3Role}
                        initial={{ opacity: 0, scale: 0.65, rotate: -14 }}
                        animate={{
                          opacity: 1,
                          scale: 1,
                          rotate: 0,
                          transition: HEADER_ICON_TRANSITION.enter,
                        }}
                        exit={{
                          opacity: 0,
                          scale: 0.65,
                          rotate: 14,
                          transition: HEADER_ICON_TRANSITION.exit,
                        }}
                        className="absolute inset-0 inline-flex items-center justify-center transform-gpu"
                      >
                        {slot3Role === "clear-recent" ? (
                          <HeaderTrashIcon />
                        ) : slot3Role === "add-folder" ? (
                          <svg
                            width="13"
                            height="13"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.0"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className="shrink-0 text-slate-500 dark:text-[#94A3B8] group-hover:text-slate-800 dark:group-hover:text-[#F1F5F9] transition-colors"
                          >
                            <path d="M12 10v6" />
                            <path d="M9 13h6" />
                            <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                          </svg>
                        ) : (
                          <motion.svg
                            animate={{ rotate: isBatchPickerOpen ? 45 : 0 }}
                            transition={{ type: "spring", stiffness: 440, damping: 28 }}
                            width="13"
                            height="13"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.0"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className="shrink-0 text-slate-500 dark:text-[#94A3B8] group-hover:text-slate-800 dark:group-hover:text-[#F1F5F9] transition-colors transform-gpu"
                          >
                            <line x1="12" y1="5" x2="12" y2="19" />
                            <line x1="5" y1="12" x2="19" y2="12" />
                          </motion.svg>
                        )}
                      </motion.span>
                    </AnimatePresence>
                  </span>
                  <span className="relative h-4 inline-grid place-items-center">
                    <span className="col-start-1 row-start-1 inline-flex items-center justify-center">
                      <FeatheredSweepText
                        text={slot3Label}
                        align="center"
                        exitDuration={0.08}
                        enterDuration={0.17}
                        featherPx={20}
                        className="leading-none"
                      />
                    </span>
                    {slot3Role === "add-tracks" && (
                      <>
                        <span
                          aria-hidden="true"
                          className="col-start-1 row-start-1 invisible select-none pointer-events-none whitespace-nowrap leading-none"
                        >
                          {t("library.actions.addTracks")}
                        </span>
                        <span
                          aria-hidden="true"
                          className="col-start-1 row-start-1 invisible select-none pointer-events-none whitespace-nowrap leading-none"
                        >
                          {t("library.actions.cancelAdd")}
                        </span>
                      </>
                    )}
                  </span>
                </button>
              </div>
            </div>
          </motion.div>
        );
      })()}
    </AnimatePresence>
  );
};
