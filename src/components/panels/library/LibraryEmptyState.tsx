import React from "react";
import { useTranslation } from "../../../i18n";
import { NormalEmptyKind } from "./utils";

export const LibraryEmptyState: React.FC<{
  kind: NormalEmptyKind | null;
  searchQuery: string;
}> = ({ kind, searchQuery }) => {
  const { t } = useTranslation();

  if (kind === "loading") {
    return (
      <div className="flex items-center justify-center text-xs text-slate-500 dark:text-[#94A3B8]">
        {t("library.empty.loading")}
      </div>
    );
  }

  if (kind === "zero") {
    return (
      <div className="flex flex-col items-center justify-center text-xs text-slate-500 dark:text-[#94A3B8] gap-3 p-6 text-center -translate-y-4">
        <div className="quartz-empty-icon">
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M9 18V5l12-2v13" />
            <circle cx="6" cy="18" r="3" />
            <circle cx="18" cy="16" r="3" />
          </svg>
        </div>
        <div className="flex flex-col items-center gap-1">
          <p className="font-semibold text-slate-700 dark:text-[#E2E8F0] text-sm">
            {t("library.empty.noTracks")}
          </p>
          <p className="text-[11px] text-slate-400 dark:text-[#94A3B8] max-w-md leading-relaxed">
            {t("library.empty.noTracksHint")}
          </p>
        </div>
      </div>
    );
  }

  if (kind === "no-search") {
    return (
      <div className="flex flex-col items-center justify-center text-xs text-slate-400 dark:text-[#94A3B8] gap-2.5 p-6 text-center -translate-y-4">
        <div className="quartz-empty-icon">
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
        </div>
        <span>{t("library.empty.noSearchMatch", { query: searchQuery })}</span>
      </div>
    );
  }

  if (kind === "favorites-empty") {
    return (
      <div className="flex flex-col items-center justify-center text-xs text-slate-500 dark:text-[#94A3B8] gap-3 p-6 text-center -translate-y-4">
        <div className="quartz-empty-icon">
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
          </svg>
        </div>
        <div className="flex flex-col items-center gap-1">
          <p className="font-semibold text-slate-700 dark:text-[#E2E8F0] text-sm">
            {t("library.empty.noFavorites")}
          </p>
          <p className="text-[11px] text-slate-400 dark:text-[#94A3B8] max-w-md leading-relaxed">
            {t("library.empty.noFavoritesHint")}
          </p>
        </div>
      </div>
    );
  }

  if (kind === "queue-empty") {
    return (
      <div className="flex flex-col items-center justify-center text-xs text-slate-500 dark:text-[#94A3B8] gap-3 p-6 text-center -translate-y-4">
        <div className="quartz-empty-icon">
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M21 15V6" />
            <path d="M18.5 18a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z" />
            <path d="M12 12H3" />
            <path d="M16 6H3" />
            <path d="M12 18H3" />
          </svg>
        </div>
        <div className="flex flex-col items-center gap-1">
          <p className="font-semibold text-slate-700 dark:text-[#E2E8F0] text-sm">
            {t("library.empty.emptyQueue")}
          </p>
          <p className="text-[11px] text-slate-400 dark:text-[#94A3B8] max-w-md leading-relaxed">
            {t("library.empty.emptyQueueHint")}
          </p>
        </div>
      </div>
    );
  }

  if (kind === "recent-empty") {
    return (
      <div className="flex flex-col items-center justify-center text-xs text-slate-500 dark:text-[#94A3B8] gap-3 p-6 text-center -translate-y-4">
        <div className="quartz-empty-icon">
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <circle cx="12" cy="12" r="9" />
            <polyline points="12 7 12 12 15.5 14" />
          </svg>
        </div>
        <div className="flex flex-col items-center gap-1">
          <p className="font-semibold text-slate-700 dark:text-[#E2E8F0] text-sm">
            {t("library.empty.noRecent")}
          </p>
          <p className="text-[11px] text-slate-400 dark:text-[#94A3B8] max-w-md leading-relaxed">
            {t("library.empty.noRecentHint")}
          </p>
        </div>
      </div>
    );
  }

  if (kind === "playlist-empty") {
    return (
      <div className="flex flex-col items-center justify-center text-xs text-slate-500 dark:text-[#94A3B8] gap-3 p-6 text-center -translate-y-4">
        <div className="quartz-empty-icon">
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <line x1="8" y1="6" x2="21" y2="6" />
            <line x1="8" y1="12" x2="21" y2="12" />
            <line x1="8" y1="18" x2="21" y2="18" />
            <line x1="3" y1="6" x2="3.01" y2="6" />
            <line x1="3" y1="12" x2="3.01" y2="12" />
            <line x1="3" y1="18" x2="3.01" y2="18" />
          </svg>
        </div>
        <div className="flex flex-col items-center gap-1">
          <p className="font-semibold text-slate-700 dark:text-[#E2E8F0] text-sm">
            {t("library.empty.emptyPlaylist")}
          </p>
          <p className="text-[11px] text-slate-400 dark:text-[#94A3B8] max-w-md leading-relaxed">
            {t("library.empty.emptyPlaylistHint")}
          </p>
        </div>
      </div>
    );
  }

  return null;
};
