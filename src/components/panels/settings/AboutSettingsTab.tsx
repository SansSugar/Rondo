import React, { useCallback, useEffect, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { AnimatePresence, motion } from "framer-motion";
import { UpdateCheckResult, UpdateDownloadProgress } from "../../../types/settings";
import { toast } from "../../../stores/useToastStore";
import { useTranslation } from "../../../i18n";

const GITHUB_REPO_URL = "https://github.com/SansSugar/Rondo";
const GITHUB_ISSUES_URL = "https://github.com/SansSugar/Rondo/issues";
const GITHUB_LICENSE_URL = "https://github.com/SansSugar/Rondo/blob/master/LICENSE";
const AUTHOR_ID = "SansSugar";

const THIRD_PARTY_ACKNOWLEDGMENTS = [
  { name: "miniaudio", license: "Unlicense / MIT-0", url: "https://github.com/mackron/miniaudio" },
  { name: "stb_vorbis", license: "Public Domain / MIT", url: "https://github.com/nothings/stb" },
  { name: "lofty", license: "MIT / Apache-2.0", url: "https://github.com/Serial-ATA/lofty-rs" },
  { name: "rusqlite & SQLite", license: "MIT / Public Domain", url: "https://github.com/rusqlite/rusqlite" },
  { name: "Tauri", license: "MIT / Apache-2.0", url: "https://github.com/tauri-apps/tauri" },
  { name: "React & Framer Motion", license: "MIT", url: "https://github.com/facebook/react" },
  { name: "Lucide Icons", license: "ISC", url: "https://github.com/lucide-icons/lucide" },
  { name: "Inter & Noto Serif SC", license: "OFL-1.1", url: "https://github.com/rsms/inter" },
] as const;

const DRAWER_TRANSITION = { duration: 0.22, ease: [0.22, 1, 0.36, 1] as const };

function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(0)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDateLabel(iso: string | null | undefined): string {
  if (!iso) return "";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  const y = parsed.getFullYear();
  const m = String(parsed.getMonth() + 1).padStart(2, "0");
  const d = String(parsed.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export const AboutSettingsTab: React.FC = () => {
  const [appVersion, setAppVersion] = useState<string>("3.0.0");
  const [discTurns, setDiscTurns] = useState(0);
  const { t, formatBackendMessage } = useTranslation();

  const [isCheckingUpdate, setIsCheckingUpdate] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);

  const [isInstalling, setIsInstalling] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState<UpdateDownloadProgress | null>(null);

  const [expandedSection, setExpandedSection] = useState<"license" | "acks" | null>(null);

  useEffect(() => {
    invoke<string>("get_app_version")
      .then((ver) => {
        if (ver) setAppVersion(ver);
      })
      .catch(() => {});
  }, []);

  const openExternal = useCallback(async (url: string) => {
    try {
      await invoke("open_external_url", { url });
    } catch (err) {
      toast.error(formatBackendMessage(err, "settings.about.toastOpenLinkFailed"));
    }
  }, [formatBackendMessage]);

  const handleCheckUpdates = useCallback(async () => {
    if (isCheckingUpdate || isInstalling) return;
    setIsCheckingUpdate(true);
    setUpdateError(null);
    try {
      const result = await invoke<UpdateCheckResult>("check_for_updates");
      setUpdateResult(result);
      if (result.current_version) {
        setAppVersion(result.current_version);
      }
      if (result.status === "latest") {
        toast.success(t("settings.about.upToDate", { version: result.current_version }));
      } else if (result.status === "update_available") {
        toast.info(t("settings.about.updateAvailable", { version: result.latest_version ?? "" }));
      }
    } catch (err) {
      const msg = formatBackendMessage(err, "settings.about.toastCheckFailed");
      setUpdateError(msg);
      toast.error(msg);
    } finally {
      setIsCheckingUpdate(false);
    }
  }, [isCheckingUpdate, isInstalling, t, formatBackendMessage]);

  const handleInstallUpdate = useCallback(async () => {
    if (!updateResult?.download_url || !updateResult.asset_name || isInstalling) return;
    setIsInstalling(true);
    setUpdateError(null);
    setDownloadProgress({
      stage: "downloading",
      downloaded_bytes: 0,
      total_bytes: updateResult.asset_size,
      percent: 0,
    });

    const channel = new Channel<UpdateDownloadProgress>();
    channel.onmessage = (progress) => {
      setDownloadProgress(progress);
    };

    try {
      await invoke("install_app_update", {
        downloadUrl: updateResult.download_url,
        assetName: updateResult.asset_name,
        expectedSize: updateResult.asset_size,
        expectedDigest: updateResult.asset_digest,
        onProgress: channel,
      });
    } catch (err) {
      const msg = formatBackendMessage(err, "settings.about.toastInstallFailed");
      setUpdateError(msg);
      setIsInstalling(false);
      setDownloadProgress(null);
      toast.error(msg);
    }
  }, [isInstalling, updateResult, formatBackendMessage]);

  const hasAvailableUpdate = updateResult?.status === "update_available";

  const progressStageText = (() => {
    if (!downloadProgress) return "";
    if (downloadProgress.stage === "verifying") return t("settings.about.progressVerifying");
    if (downloadProgress.stage === "installing") return t("settings.about.progressInstalling");
    const pct = downloadProgress.percent;
    const loaded = formatBytes(downloadProgress.downloaded_bytes);
    const total = formatBytes(downloadProgress.total_bytes);
    if (pct !== null && total) {
      return t("settings.about.progressDownloadingFull", { percent: pct, loaded, total });
    }
    if (loaded) {
      return t("settings.about.progressDownloadingPartial", { loaded });
    }
    return t("settings.about.progressConnecting");
  })();

  return (
    <div key="tab-about" className="flex flex-col gap-5 pb-4">
      {/* 品牌身份与版本检查卡片 */}
      <div className="quartz-card p-4 flex flex-col gap-3.5">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-3.5 min-w-0">
            <button
              type="button"
              onClick={() => setDiscTurns((c) => c + 1)}
              aria-label="Rondo"
              className="w-14 h-14 rounded-2xl bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] flex items-center justify-center shrink-0 shadow-[0_4px_14px_-4px_rgba(15,23,42,0.08)] dark:shadow-[0_6px_16px_-4px_rgba(0,0,0,0.45)] focus:outline-none"
            >
              <motion.img
                src="/rondo-icon.png"
                alt="Rondo"
                animate={{ rotate: discTurns * 360 }}
                transition={{ duration: 0.72, ease: [0.16, 1, 0.3, 1] }}
                className="w-10 h-10 object-contain transform-gpu select-none"
              />
            </button>

            <div className="flex flex-col min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[15px] font-bold text-[#0F172A] dark:text-[#F1F5F9] tracking-tight">
                  Rondo
                </span>
                <span className="quartz-badge px-2 py-0.5 text-[11px] font-semibold text-slate-700 dark:text-[#E2E8F0] tabular-nums">
                  v{appVersion}
                </span>
                <span
                  style={{ color: "var(--ambient-accent, #D97706)" }}
                  className="quartz-badge px-2 py-0.5 text-[10.5px] font-semibold tracking-tight"
                >
                  GPL-3.0
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-[#94A3B8] mt-1 truncate">
                {t("settings.about.tagline")}
              </p>
              <p className="text-[11px] text-slate-400 dark:text-[#64748B] mt-0.5">
                {t("settings.about.author", { author: AUTHOR_ID })}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleCheckUpdates}
            disabled={isCheckingUpdate || isInstalling}
            className={`group quartz-btn shrink-0 px-3.5 ${
              hasAvailableUpdate ? "quartz-btn-secondary" : "quartz-btn-primary"
            }`}
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.0"
              strokeLinecap="round"
              strokeLinejoin="round"
              style={isCheckingUpdate ? { color: "var(--ambient-accent, #D97706)" } : undefined}
              className={
                isCheckingUpdate
                  ? "animate-spin shrink-0"
                  : "text-slate-600 dark:text-[#CBD5E1] group-hover:text-[#0F172A] dark:group-hover:text-[#F8FAFC] shrink-0 transition-colors"
              }
            >
              <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
              <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
              <path d="M16 21h5v-5" />
            </svg>
            <span>{isCheckingUpdate ? t("settings.about.checkingUpdates") : t("settings.about.checkUpdates")}</span>
          </button>
        </div>

        {/* 检查更新状态反馈区域 */}
        <AnimatePresence initial={false}>
          {(updateResult || updateError) && (
            <motion.div
              key="update-status-area"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              transition={DRAWER_TRANSITION}
              className="overflow-hidden"
            >
              <div className="pt-1">
                {updateError ? (
                  <div className="quartz-well rounded-[10px] px-3.5 py-2.5 flex items-center justify-between gap-3">
                    <span className="text-[11.5px] text-red-600 dark:text-red-400">
                      {updateError}
                    </span>
                      <button
                      type="button"
                      onClick={() => openExternal(`${GITHUB_REPO_URL}/releases`)}
                      className="quartz-btn quartz-btn-sm quartz-btn-secondary shrink-0"
                    >
                      {t("settings.about.goReleases")}
                    </button>
                  </div>
                ) : updateResult?.status === "update_available" ? (
                  <div className="quartz-well rounded-[10px] p-3.5 flex flex-col gap-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex flex-col gap-0.5 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9] tabular-nums">
                            {t("settings.about.updateAvailable", { version: updateResult.latest_version ?? "" })}
                          </span>
                          {updateResult.asset_size ? (
                            <span className="quartz-badge px-1.5 py-0.5 text-[10.5px] font-medium text-slate-600 dark:text-[#CBD5E1] tabular-nums">
                              {formatBytes(updateResult.asset_size)}
                            </span>
                          ) : null}
                          {formatDateLabel(updateResult.published_at) && (
                            <span className="text-[11px] text-slate-400 dark:text-[#64748B] tabular-nums">
                              {formatDateLabel(updateResult.published_at)}
                            </span>
                          )}
                        </div>
                        {updateResult.release_name && (
                          <span className="text-[11px] text-slate-500 dark:text-[#94A3B8] truncate">
                            {updateResult.release_name}
                          </span>
                        )}
                      </div>

                      {updateResult.download_url ? (
                        <button
                          type="button"
                          onClick={handleInstallUpdate}
                          disabled={isInstalling}
                          className="quartz-btn quartz-btn-sm quartz-btn-primary shrink-0 px-3"
                        >
                          {isInstalling ? t("settings.about.updating") : t("settings.about.updateAndRestart")}
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() =>
                            openExternal(updateResult.release_url || `${GITHUB_REPO_URL}/releases`)
                          }
                          className="quartz-btn quartz-btn-sm quartz-btn-primary shrink-0 px-3"
                        >
                          {t("settings.about.goDownload")}
                        </button>
                      )}
                    </div>

                    {isInstalling && downloadProgress && (
                      <div className="flex flex-col gap-1.5">
                        <div className="h-1.5 w-full rounded-full bg-slate-900/[0.08] dark:bg-white/[0.10] overflow-hidden">
                          <div
                            style={{
                              width: `${downloadProgress.percent ?? 100}%`,
                              background: "var(--ambient-accent, #D97706)",
                            }}
                            className="h-full rounded-full transition-[width] duration-150 ease-out"
                          />
                        </div>
                        <span className="text-[11px] text-slate-500 dark:text-[#94A3B8] tabular-nums">
                          {progressStageText}
                        </span>
                      </div>
                    )}

                    {updateResult.release_notes?.trim() && (
                      <div className="pt-2 border-t border-slate-900/[0.07] dark:border-white/[0.08] max-h-28 overflow-y-auto custom-scrollbar pr-1">
                        <p className="text-[11.5px] leading-relaxed text-slate-600 dark:text-[#CBD5E1] whitespace-pre-wrap break-words">
                          {updateResult.release_notes.trim()}
                        </p>
                      </div>
                    )}
                  </div>
                ) : updateResult?.status === "repo_unavailable" ? (
                  <div className="quartz-well rounded-[10px] px-3.5 py-2.5 flex items-center justify-between gap-3">
                    <span className="text-[11.5px] text-slate-600 dark:text-[#94A3B8]">
                      {updateResult.message
                        ? formatBackendMessage(updateResult.message, "settings.about.repoUnavailableFallback")
                        : t("settings.about.repoUnavailableFallback")}
                    </span>
                    <button
                      type="button"
                      onClick={() => openExternal(`${GITHUB_REPO_URL}/releases`)}
                      className="quartz-btn quartz-btn-sm quartz-btn-secondary shrink-0"
                    >
                      {t("settings.about.openReleases")}
                    </button>
                  </div>
                ) : updateResult?.status === "latest" ? (
                  <div className="quartz-well rounded-[10px] px-3.5 py-2 flex items-center justify-between gap-3">
                    <span className="text-[11.5px] text-slate-600 dark:text-[#94A3B8] tabular-nums">
                      {t("settings.about.upToDate", { version: updateResult.current_version })}
                    </span>
                    <button
                      type="button"
                      onClick={() => openExternal(`${GITHUB_REPO_URL}/releases`)}
                      className="quartz-btn quartz-btn-sm quartz-btn-secondary shrink-0"
                    >
                      {t("settings.about.changelog")}
                    </button>
                  </div>
                ) : null}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* 开源与社区 */}
      <div className="flex flex-col gap-2">
        <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
          {t("settings.about.openSourceHeading")}
        </h4>

        <div className="quartz-card overflow-hidden divide-y divide-slate-900/[0.07] dark:divide-white/[0.08]">
          {/* GitHub 仓库 */}
          <button
            type="button"
            onClick={() => openExternal(GITHUB_REPO_URL)}
            className="quartz-hover-surface w-full px-4 py-3 flex items-center justify-between gap-3 text-left focus:outline-none"
          >
            <div className="relative z-10 flex items-center gap-3 min-w-0">
              <div className="w-7 h-7 rounded-lg bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] flex items-center justify-center shrink-0 text-slate-600 dark:text-[#CBD5E1]">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4" />
                  <path d="M9 18c-4.51 2-5-2-7-2" />
                </svg>
              </div>
              <div className="flex flex-col min-w-0">
                <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                  {t("settings.about.githubRepo")}
                </span>
                <span className="text-[11px] text-slate-500 dark:text-[#94A3B8] truncate">
                  github.com/SansSugar/Rondo
                </span>
              </div>
            </div>

            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.0"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="relative z-10 text-slate-400 dark:text-[#64748B] shrink-0"
            >
              <path d="M7 17L17 7" />
              <path d="M7 7h10v10" />
            </svg>
          </button>

          {/* 问题反馈 */}
          <button
            type="button"
            onClick={() => openExternal(GITHUB_ISSUES_URL)}
            className="quartz-hover-surface w-full px-4 py-3 flex items-center justify-between gap-3 text-left focus:outline-none"
          >
            <div className="relative z-10 flex items-center gap-3 min-w-0">
              <div className="w-7 h-7 rounded-lg bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] flex items-center justify-center shrink-0 text-slate-600 dark:text-[#CBD5E1]">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                </svg>
              </div>
              <div className="flex flex-col min-w-0">
                <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                  {t("settings.about.issuesFeedback")}
                </span>
                <span className="text-[11px] text-slate-500 dark:text-[#94A3B8] truncate">
                  github.com/SansSugar/Rondo/issues
                </span>
              </div>
            </div>

            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.0"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="relative z-10 text-slate-400 dark:text-[#64748B] shrink-0"
            >
              <path d="M7 17L17 7" />
              <path d="M7 7h10v10" />
            </svg>
          </button>

          {/* GPL-3.0 开源协议抽屉 */}
          <div>
            <button
              type="button"
              onClick={() => setExpandedSection((cur) => (cur === "license" ? null : "license"))}
              className="quartz-hover-surface w-full px-4 py-3 flex items-center justify-between gap-3 text-left focus:outline-none"
            >
              <div className="relative z-10 flex items-center gap-3 min-w-0">
                <div className="w-7 h-7 rounded-lg bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] flex items-center justify-center shrink-0 text-slate-600 dark:text-[#CBD5E1]">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                  </svg>
                </div>
                <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                  {t("settings.about.licenseTitle")}
                </span>
              </div>

              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.0"
                strokeLinecap="round"
                strokeLinejoin="round"
                className={`relative z-10 text-slate-400 dark:text-[#64748B] shrink-0 transition-transform duration-150 ${
                  expandedSection === "license" ? "rotate-180" : ""
                }`}
              >
                <polyline points="6 9 12 15 18 9" />
              </svg>
            </button>

            <AnimatePresence initial={false}>
              {expandedSection === "license" && (
                <motion.div
                  key="license-drawer"
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: "auto" }}
                  exit={{ opacity: 0, height: 0 }}
                  transition={DRAWER_TRANSITION}
                  className="overflow-hidden"
                >
                  <div className="px-3.5 pb-3.5 pt-1">
                    <div className="quartz-well rounded-[10px] p-3.5 flex flex-col gap-2.5">
                      <p className="text-[11.5px] leading-relaxed text-slate-600 dark:text-[#CBD5E1]">
                        {t("settings.about.licenseBodyPrefix")}
                        <span className="font-semibold text-[#0F172A] dark:text-[#F1F5F9]">GNU General Public License v3.0</span>
                        {t("settings.about.licenseBodySuffix")}
                      </p>
                      <div className="flex items-center justify-end">
                        <button
                          type="button"
                          onClick={() => openExternal(GITHUB_LICENSE_URL)}
                          className="quartz-btn quartz-btn-sm quartz-btn-secondary"
                        >
                          {t("settings.about.viewFullLicense")}
                        </button>
                      </div>
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {/* 第三方开源致谢抽屉 */}
          <div>
            <button
              type="button"
              onClick={() => setExpandedSection((cur) => (cur === "acks" ? null : "acks"))}
              className="quartz-hover-surface w-full px-4 py-3 flex items-center justify-between gap-3 text-left focus:outline-none"
            >
              <div className="relative z-10 flex items-center gap-3 min-w-0">
                <div className="w-7 h-7 rounded-lg bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] flex items-center justify-center shrink-0 text-slate-600 dark:text-[#CBD5E1]">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
                  </svg>
                </div>
                <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                  {t("settings.about.acknowledgments")}
                </span>
              </div>

              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.0"
                strokeLinecap="round"
                strokeLinejoin="round"
                className={`relative z-10 text-slate-400 dark:text-[#64748B] shrink-0 transition-transform duration-150 ${
                  expandedSection === "acks" ? "rotate-180" : ""
                }`}
              >
                <polyline points="6 9 12 15 18 9" />
              </svg>
            </button>

            <AnimatePresence initial={false}>
              {expandedSection === "acks" && (
                <motion.div
                  key="acks-drawer"
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: "auto" }}
                  exit={{ opacity: 0, height: 0 }}
                  transition={DRAWER_TRANSITION}
                  className="overflow-hidden"
                >
                  <div className="px-3.5 pb-3.5 pt-1">
                    <div className="quartz-well rounded-[10px] overflow-hidden divide-y divide-slate-900/[0.07] dark:divide-white/[0.08]">
                      {THIRD_PARTY_ACKNOWLEDGMENTS.map((item) => (
                        <div
                          key={item.name}
                          className="px-3.5 py-2 flex items-center justify-between gap-3 text-xs"
                        >
                          <span className="font-medium text-[#0F172A] dark:text-[#F1F5F9] truncate">
                            {item.name}
                          </span>
                          <span className="quartz-badge px-2 py-0.5 text-[10.5px] font-medium text-slate-600 dark:text-[#CBD5E1] shrink-0">
                            {item.license}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>
      </div>
    </div>
  );
};
