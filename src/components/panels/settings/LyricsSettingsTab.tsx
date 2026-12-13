import React, { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AnimatePresence, motion } from "framer-motion";
import { DEFAULT_SETTINGS, useSettingsStore } from "../../../stores/useSettingsStore";
import { useLibraryStore } from "../../../stores/useLibraryStore";
import { toast } from "../../../stores/useToastStore";
import { useModalEntered } from "../UnifiedStageModal";
import { QuartzSlider } from "../../common/QuartzSlider";
import { QuartzSwitch } from "../../common/QuartzSwitch";
import {
  isTrackMetaUnknownSentinel,
  localizeTrackMetaField,
  useTranslation,
} from "../../../i18n";
import { WINUI_ENTRANCE_EASE } from "./types";

interface OnlineCandidate {
  id: number;
  title: string;
  artist: string;
  album: string;
  cover_url: string | null;
}

const OnlineCoverThumb: React.FC<{ url: string | null }> = ({ url }) => {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [url]);

  if (url && !failed) {
    return (
      <img
        src={url}
        alt="Cover"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className="w-10 h-10 rounded-lg object-cover flex-shrink-0 border border-slate-900/[0.09] dark:border-white/[0.10]"
      />
    );
  }

  return (
    <div className="w-10 h-10 rounded-lg bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] flex items-center justify-center text-slate-400 dark:text-[#64748B] flex-shrink-0">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M9 18V5l12-2v13" />
        <circle cx="6" cy="18" r="3" />
        <circle cx="18" cy="16" r="3" />
      </svg>
    </div>
  );
};

export interface LyricsSettingsTabProps {
  isOnlineSearchExpanded: boolean;
  onToggleOnlineSearch: () => void;
}

export const LyricsSettingsTab: React.FC<LyricsSettingsTabProps> = ({
  isOnlineSearchExpanded,
  onToggleOnlineSearch,
}) => {
  const {
    lyricPreferredMode,
    taskbarAutoHide,
    taskbarLyricFontSize,
    desktopLyricFontSize,
    desktopLyricAlwaysOnTop,
    lyricLocked,
    lyricAutoHideOnFullscreen,
    setLyricPreferredMode,
    setTaskbarLyricFontSize,
    setDesktopLyricFontSize,
    setDesktopLyricAlwaysOnTop,
    setLyricLocked,
    setLyricAutoHideOnFullscreen,
  } = useSettingsStore();

  const currentTrack = useLibraryStore((s) => s.currentTrack);
  const isModalEntered = useModalEntered();
  const { t, locale, formatBackendMessage } = useTranslation();

  const buildTrackSearchKeyword = (track: { title?: string | null; artist?: string | null } | null) => {
    if (!track) return "";
    const parts: string[] = [];
    if (!isTrackMetaUnknownSentinel(track.title, "title")) {
      parts.push(track.title!.trim());
    }
    if (!isTrackMetaUnknownSentinel(track.artist, "artist")) {
      parts.push(track.artist!.trim());
    }
    return parts.join(" ").trim();
  };

  const [searchKw, setSearchKw] = useState(() => buildTrackSearchKeyword(currentTrack));
  const [isSearching, setIsSearching] = useState(false);
  const [candidates, setCandidates] = useState<OnlineCandidate[]>([]);

  useEffect(() => {
    if (currentTrack) {
      setSearchKw(buildTrackSearchKeyword(currentTrack));
    }
  }, [currentTrack]);

  const doSearchOnline = async (kw: string) => {
    if (!kw.trim()) return;
    setIsSearching(true);
    try {
      const res = await invoke<OnlineCandidate[]>("search_online_metadata", { keyword: kw.trim() });
      setCandidates(res);
      if (res.length === 0) {
        toast.info(t("settings.lyrics.toastNoMatch"));
      }
    } catch (err) {
      toast.error(formatBackendMessage(err, "settings.lyrics.toastSearchFailed"));
    } finally {
      setIsSearching(false);
    }
  };

  const handleSearchOnline = async (e: React.FormEvent) => {
    e.preventDefault();
    await doSearchOnline(searchKw);
  };

  const handleApplyLyric = async (candidateId: number) => {
    if (!currentTrack) {
      toast.info(t("settings.lyrics.toastNoCurrentTrack"));
      return;
    }
    const toastId = toast.loading(t("settings.lyrics.toastDownloadingLyric"));
    try {
      await invoke("fetch_and_apply_online_lyric", {
        trackId: currentTrack.id,
        onlineSongId: candidateId,
      });
      toast.update(toastId, t("settings.lyrics.toastLyricApplied"), "success");
    } catch (err) {
      toast.update(
        toastId,
        formatBackendMessage(err, "settings.lyrics.toastLyricApplyFailed"),
        "error"
      );
    }
  };

  const handleApplyCover = async (coverUrl: string | null) => {
    if (!coverUrl) return;
    if (!currentTrack) {
      toast.info(t("settings.lyrics.toastNoCurrentTrack"));
      return;
    }
    const toastId = toast.loading(t("settings.lyrics.toastDownloadingCover"));
    try {
      await invoke("fetch_and_apply_online_cover", {
        trackId: currentTrack.id,
        coverUrl,
      });
      toast.update(toastId, t("settings.lyrics.toastCoverApplied"), "success");
    } catch (err) {
      toast.update(
        toastId,
        formatBackendMessage(err, "settings.lyrics.toastCoverApplyFailed"),
        "error"
      );
    }
  };

  return (
    <div key="tab-lyrics" className="flex flex-col gap-5 pb-4">
      <div className="quartz-card overflow-hidden">
        <button
          type="button"
          onClick={onToggleOnlineSearch}
          className="quartz-hover-surface w-full px-3.5 py-3 flex items-center justify-between gap-4 text-left focus:outline-none"
        >
          <div className="relative z-10 flex items-center gap-3 min-w-0">
            <div className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] text-slate-500 dark:text-[#94A3B8]">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="11" cy="11" r="8" />
                <line x1="21" y1="21" x2="16.65" y2="16.65" />
              </svg>
            </div>
            <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9] leading-snug truncate">
              {t("settings.lyrics.onlineSearchTitle")}
            </span>
          </div>

          <div className="relative z-10 flex items-center shrink-0">
            <motion.svg
              animate={{ rotate: isOnlineSearchExpanded ? 180 : 0 }}
              transition={{ duration: 0.26, ease: WINUI_ENTRANCE_EASE }}
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.0"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="text-slate-400 dark:text-[#94A3B8] shrink-0 transform-gpu"
            >
              <polyline points="6 9 12 15 18 9" />
            </motion.svg>
          </div>
        </button>

          <AnimatePresence initial={false}>
            {isOnlineSearchExpanded && (
              <motion.div
                key="online-search-collapsible"
                initial={{ height: 0 }}
                animate={{
                  height: "auto",
                  transition: {
                    height: { duration: 0.28, ease: WINUI_ENTRANCE_EASE },
                  },
                }}
                exit={{
                  height: 0,
                  transition: {
                    height: { duration: 0.24, ease: WINUI_ENTRANCE_EASE },
                  },
                }}
                className="overflow-hidden"
              >
                <div className="h-px bg-slate-900/[0.07] dark:bg-white/[0.08]" />
                <div className="p-3.5 flex flex-col gap-3">
                  <form onSubmit={handleSearchOnline} className="flex gap-2">
                    <div className="relative flex-1 flex items-center">
                      <svg
                        width="13"
                        height="13"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.0"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="text-slate-400 dark:text-[#64748B] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                      >
                        <circle cx="11" cy="11" r="8" />
                        <line x1="21" y1="21" x2="16.65" y2="16.65" />
                      </svg>
                      <input
                        type="text"
                        placeholder={t("settings.lyrics.searchPlaceholder")}
                        value={searchKw}
                        onChange={(e) => setSearchKw(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && e.nativeEvent.isComposing) {
                            e.preventDefault();
                          }
                        }}
                        className="quartz-input w-full h-8 text-xs pl-8 pr-7 rounded-[10px]"
                      />
                      {searchKw && (
                        <button
                          type="button"
                          onClick={() => setSearchKw("")}
                          className="quartz-hover-surface quartz-hover-subtle absolute right-2 top-1/2 -translate-y-1/2 w-4 h-4 rounded-full flex items-center justify-center text-slate-400 dark:text-[#64748B] hover:text-slate-700 dark:hover:text-[#F1F5F9] transition-colors"
                          title={t("common.clearSearch")}
                        >
                          <svg
                            width="10"
                            height="10"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className="relative z-10"
                          >
                            <line x1="18" y1="6" x2="6" y2="18" />
                            <line x1="6" y1="6" x2="18" y2="18" />
                          </svg>
                        </button>
                      )}
                    </div>
                    <button
                      type="submit"
                      disabled={isSearching}
                      className="quartz-btn quartz-btn-primary px-3.5 shrink-0 whitespace-nowrap"
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" strokeLinejoin="round" className="text-slate-700 dark:text-[#F8FAFC] shrink-0">
                        <circle cx="11" cy="11" r="8" />
                        <line x1="21" y1="21" x2="16.65" y2="16.65" />
                      </svg>
                      <span>
                        {isSearching
                          ? t("settings.lyrics.searchingBtn")
                          : t("settings.lyrics.searchBtn")}
                      </span>
                    </button>
                  </form>

                  {candidates.length === 0 ? (
                    <div
                      key="online-search-empty"
                      className="quartz-well rounded-[14px] py-7 px-4 flex flex-col items-center justify-center text-center gap-3"
                    >
                      <div className="quartz-empty-icon">
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                          <rect x="3" y="3" width="18" height="18" rx="4" />
                          <circle cx="8.5" cy="8.5" r="2.5" />
                          <line x1="14" y1="7.5" x2="17.5" y2="7.5" />
                          <line x1="14" y1="10.5" x2="16.5" y2="10.5" />
                          <line x1="6.5" y1="15" x2="17.5" y2="15" />
                          <line x1="6.5" y1="18" x2="13.5" y2="18" />
                        </svg>
                      </div>
                      <p className="text-[11px] text-slate-500 dark:text-[#94A3B8] max-w-md leading-relaxed">
                        {t("settings.lyrics.emptySearchHint")}
                      </p>
                      {currentTrack && (
                        <button
                          type="button"
                          onClick={() => {
                            const kw = buildTrackSearchKeyword(currentTrack);
                            setSearchKw(kw);
                            doSearchOnline(kw);
                          }}
                          className="group quartz-btn quartz-btn-secondary px-3.5 mt-1 max-w-full"
                        >
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" strokeLinejoin="round" className="text-slate-500 dark:text-[#94A3B8] group-hover:text-slate-800 dark:group-hover:text-[#F1F5F9] shrink-0 transition-colors">
                            <path d="M9 18V5l12-2v13" />
                            <circle cx="6" cy="18" r="3" />
                            <circle cx="18" cy="16" r="3" />
                          </svg>
                          <span className="text-[11px] text-slate-400 dark:text-[#94A3B8] font-normal shrink-0">
                            {t("settings.lyrics.searchCurrentTrack")}
                          </span>
                          <span className="font-semibold text-[#0F172A] dark:text-[#F1F5F9] truncate max-w-[200px]">
                            {localizeTrackMetaField(currentTrack.title, "title", locale)}
                          </span>
                        </button>
                      )}
                    </div>
                  ) : (
                    <div
                      key="online-search-results"
                      className="quartz-well rounded-[14px] overflow-hidden divide-y divide-slate-900/[0.07] dark:divide-white/[0.08] max-h-64 overflow-y-auto custom-scrollbar"
                    >
                      {candidates.map((c) => (
                        <div
                          key={c.id}
                          className="quartz-hover-surface p-2.5 flex items-center justify-between gap-3 text-xs"
                        >
                          <div className="relative z-10 flex items-center gap-3 min-w-0">
                            <OnlineCoverThumb url={c.cover_url} />
                            <div className="flex flex-col min-w-0">
                              <span className="font-medium text-slate-800 dark:text-[#F1F5F9] truncate">
                                {localizeTrackMetaField(c.title, "title", locale)}
                              </span>
                              <span className="text-[11px] text-slate-500 dark:text-[#94A3B8] truncate">
                                {localizeTrackMetaField(c.artist, "artist", locale)} ·{" "}
                                {localizeTrackMetaField(c.album, "album", locale)}
                              </span>
                            </div>
                          </div>

                          <div className="relative z-10 flex items-center gap-2 flex-shrink-0">
                            <button
                              type="button"
                              onClick={() => handleApplyLyric(c.id)}
                              className="group quartz-btn quartz-btn-sm quartz-btn-secondary whitespace-nowrap"
                            >
                              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" className="text-slate-400 dark:text-[#94A3B8] group-hover:text-slate-700 dark:group-hover:text-[#F1F5F9] shrink-0 transition-colors">
                                <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
                                <polyline points="14 2 14 8 20 8" />
                                <line x1="16" y1="13" x2="8" y2="13" />
                                <line x1="16" y1="17" x2="8" y2="17" />
                              </svg>
                              <span>{t("settings.lyrics.applyLyric")}</span>
                            </button>
                            {c.cover_url && (
                              <button
                                type="button"
                                onClick={() => handleApplyCover(c.cover_url)}
                                className="group quartz-btn quartz-btn-sm quartz-btn-secondary whitespace-nowrap"
                              >
                                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" className="text-slate-400 dark:text-[#94A3B8] group-hover:text-slate-700 dark:group-hover:text-[#F1F5F9] shrink-0 transition-colors">
                                  <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
                                  <circle cx="9" cy="9" r="2" />
                                  <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
                                </svg>
                                <span>{t("settings.lyrics.applyCover")}</span>
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
      </div>

      <div className="flex flex-col gap-2">
        <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
          {t("settings.lyrics.floatingHeading")}
        </h4>

        <div className="quartz-card overflow-hidden divide-y divide-slate-900/[0.07] dark:divide-white/[0.08]">
          <div className="p-3.5 flex items-center justify-between gap-4">
            <div className="min-w-0">
              <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                {t("settings.lyrics.preferredModeTitle")}
              </span>
              <p className="text-[11px] text-slate-500 dark:text-[#94A3B8] mt-0.5">
                {taskbarAutoHide
                  ? t("settings.lyrics.preferredModeAutoHide")
                  : t("settings.lyrics.preferredModeDesc")}
              </p>
            </div>
            <div className="quartz-segmented-track inline-flex items-center p-0.5 rounded-[10px] shrink-0">
              <button
                type="button"
                disabled={taskbarAutoHide}
                onClick={() => setLyricPreferredMode("taskbar")}
                className={`relative px-2.5 h-[24px] rounded-lg text-[11px] flex items-center justify-center transition-colors select-none whitespace-nowrap ${
                  taskbarAutoHide
                    ? "text-slate-400 dark:text-[#64748B] opacity-60 cursor-default"
                    : lyricPreferredMode === "taskbar"
                    ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                    : "text-slate-600 dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F1F5F9] font-medium"
                }`}
              >
                {!taskbarAutoHide && lyricPreferredMode === "taskbar" && (
                  <motion.div
                    layoutId={isModalEntered ? "activeLyricModeTab" : undefined}
                    initial={false}
                    className="absolute inset-0 quartz-active-tile rounded-lg z-0"
                    transition={{ type: "spring", stiffness: 460, damping: 32, mass: 0.8 }}
                  />
                )}
                <span className="relative z-10">{t("settings.lyrics.modeTaskbar")}</span>
              </button>
              <button
                type="button"
                onClick={() => setLyricPreferredMode("desktop")}
                className={`relative px-2.5 h-[24px] rounded-lg text-[11px] flex items-center justify-center transition-colors select-none whitespace-nowrap ${
                  taskbarAutoHide || lyricPreferredMode === "desktop"
                    ? "text-[#0F172A] dark:text-[#F1F5F9] font-semibold"
                    : "text-slate-600 dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F1F5F9] font-medium"
                }`}
              >
                {(taskbarAutoHide || lyricPreferredMode === "desktop") && (
                  <motion.div
                    layoutId={isModalEntered ? "activeLyricModeTab" : undefined}
                    initial={false}
                    className="absolute inset-0 quartz-active-tile rounded-lg z-0"
                    transition={{ type: "spring", stiffness: 460, damping: 32, mass: 0.8 }}
                  />
                )}
                <span className="relative z-10">{t("settings.lyrics.modeDesktop")}</span>
              </button>
            </div>
          </div>

          <div className="p-3.5 flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9] truncate">
                  {t("settings.lyrics.taskbarFontSize")}
                </span>
                <span className="quartz-badge px-2 py-0.5 text-[11px] font-sans font-semibold text-slate-700 dark:text-[#E2E8F0] shrink-0">
                  {taskbarLyricFontSize} px
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setTaskbarLyricFontSize(DEFAULT_SETTINGS.taskbarLyricFontSize);
                  toast.success(t("settings.lyrics.toastTaskbarFontReset"));
                }}
                className="group quartz-btn quartz-btn-sm quartz-btn-secondary shrink-0 whitespace-nowrap"
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.1"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="text-slate-400 dark:text-[#94A3B8] group-hover:text-slate-700 dark:group-hover:text-[#F1F5F9] shrink-0 transition-colors"
                >
                  <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                  <path d="M3 3v5h5" />
                </svg>
                <span>{t("common.resetDefault")}</span>
              </button>
            </div>

            <div className="w-full">
              <QuartzSlider
                min={14}
                max={22}
                step={1}
                value={taskbarLyricFontSize}
                onChange={setTaskbarLyricFontSize}
                showValue={false}
              />
            </div>
          </div>

          <div className="p-3.5 flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9] truncate">
                  {t("settings.lyrics.desktopFontSize")}
                </span>
                <span className="quartz-badge px-2 py-0.5 text-[11px] font-sans font-semibold text-slate-700 dark:text-[#E2E8F0] shrink-0">
                  {desktopLyricFontSize} px
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setDesktopLyricFontSize(DEFAULT_SETTINGS.desktopLyricFontSize);
                  toast.success(t("settings.lyrics.toastDesktopFontReset"));
                }}
                className="group quartz-btn quartz-btn-sm quartz-btn-secondary shrink-0 whitespace-nowrap"
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.1"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="text-slate-400 dark:text-[#94A3B8] group-hover:text-slate-700 dark:group-hover:text-[#F1F5F9] shrink-0 transition-colors"
                >
                  <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                  <path d="M3 3v5h5" />
                </svg>
                <span>{t("common.resetDefault")}</span>
              </button>
            </div>

            <div className="w-full">
              <QuartzSlider
                min={20}
                max={36}
                step={1}
                value={desktopLyricFontSize}
                onChange={setDesktopLyricFontSize}
                showValue={false}
              />
            </div>
          </div>

          <div className="p-3.5 flex items-center justify-between gap-4">
            <div className="min-w-0">
              <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                {t("settings.lyrics.lockTitle")}
              </span>
              <p className="text-[11px] text-slate-500 dark:text-[#94A3B8] mt-0.5">
                {t("settings.lyrics.lockDesc")}
              </p>
            </div>
            <div className="shrink-0">
              <QuartzSwitch checked={lyricLocked} onChange={setLyricLocked} />
            </div>
          </div>

          <div className="p-3.5 flex items-center justify-between gap-4">
            <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9] min-w-0">
              {t("settings.lyrics.autoHideFullscreen")}
            </span>
            <div className="shrink-0">
              <QuartzSwitch
                checked={lyricAutoHideOnFullscreen}
                onChange={setLyricAutoHideOnFullscreen}
              />
            </div>
          </div>

          <div className="p-3.5 flex items-center justify-between gap-4">
            <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9] min-w-0">
              {t("settings.lyrics.alwaysOnTop")}
            </span>
            <div className="shrink-0">
              <QuartzSwitch
                checked={desktopLyricAlwaysOnTop}
                onChange={setDesktopLyricAlwaysOnTop}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
