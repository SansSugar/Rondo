import React, { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useSettingsStore } from "../../../stores/useSettingsStore";
import { useLibraryStore } from "../../../stores/useLibraryStore";
import { toast } from "../../../stores/useToastStore";
import { MonitoredFolder } from "../../../types/library";
import { FileAssociationStatus } from "../../../types/settings";
import { QuartzSwitch } from "../../common/QuartzSwitch";
import { useTranslation } from "../../../i18n";

const ALL_ASSOC_EXTENSIONS = ["flac", "wav", "mp3", "ogg", "cue"] as const;

// 模块级运行期快照缓存：首次进入设置页后复用，避免切回本页时出现异步高度跳变
let cachedMonitoredFolders: MonitoredFolder[] = [];
let cachedFileAssocStatus: FileAssociationStatus | null = null;

function normalizePathSlashesLower(raw: string): string {
  return raw.replace(/\\/g, "/").toLowerCase();
}

function normalizeFolderPrefix(raw: string): string {
  const unified = normalizePathSlashesLower(raw).replace(/\/+$/, "");
  return unified ? `${unified}/` : "";
}

export const LibrarySettingsTab: React.FC = () => {
  const syncBoundMediaToLibrary = useSettingsStore((s) => s.syncBoundMediaToLibrary);
  const setSyncBoundMediaToLibrary = useSettingsStore((s) => s.setSyncBoundMediaToLibrary);
  const tracks = useLibraryStore((s) => s.tracks);
  const scanFolder = useLibraryStore((s) => s.scanFolder);
  const { t, formatBackendMessage } = useTranslation();

  const [folders, setFolders] = useState<MonitoredFolder[]>(cachedMonitoredFolders);
  const [rescanningFolder, setRescanningFolder] = useState<string | null>(null);
  const [removingFolderId, setRemovingFolderId] = useState<number | null>(null);
  const [isCleaning, setIsCleaning] = useState(false);
  const [fileAssocStatus, setFileAssocStatus] = useState<FileAssociationStatus | null>(
    cachedFileAssocStatus
  );
  const [isSettingDefaultApp, setIsSettingDefaultApp] = useState(false);

  const fetchFolders = useCallback(async () => {
    try {
      const list = await invoke<MonitoredFolder[]>("get_monitored_folders");
      cachedMonitoredFolders = list;
      setFolders(list);
    } catch (err) {
      console.error("获取歌曲目录失败:", err);
    }
  }, []);

  const fetchFileAssocStatus = useCallback(async () => {
    try {
      const status = await invoke<FileAssociationStatus>("get_file_association_status");
      cachedFileAssocStatus = status;
      setFileAssocStatus(status);
    } catch (err) {
      console.error("获取文件关联状态失败:", err);
    }
  }, []);

  useEffect(() => {
    fetchFolders();
    fetchFileAssocStatus();
    window.addEventListener("focus", fetchFileAssocStatus);
    return () => {
      window.removeEventListener("focus", fetchFileAssocStatus);
    };
  }, [fetchFolders, fetchFileAssocStatus]);

  const isAllFormatsDefault = Boolean(
    fileAssocStatus?.items.length && fileAssocStatus.items.every((item) => item.is_default)
  );

  const handleSetDefaultApp = async () => {
    if (isSettingDefaultApp) return;
    setIsSettingDefaultApp(true);
    try {
      const next = await invoke<FileAssociationStatus>("apply_file_associations", {
        extensions: [...ALL_ASSOC_EXTENSIONS],
      });
      cachedFileAssocStatus = next;
      setFileAssocStatus(next);
      await invoke("open_windows_default_apps");
    } catch (err) {
      toast.error(formatBackendMessage(err, "settings.library.toastOpenDefaultFailed"));
    } finally {
      setIsSettingDefaultApp(false);
    }
  };

  const folderTrackCountMap = useMemo(() => {
    const map = new Map<number, number>();
    if (folders.length === 0) return map;
    const normalizedPaths = tracks.map((tr) => normalizePathSlashesLower(tr.file_path));
    for (const f of folders) {
      const prefix = normalizeFolderPrefix(f.path);
      if (!prefix) {
        map.set(f.id, 0);
        continue;
      }
      let count = 0;
      for (let i = 0; i < normalizedPaths.length; i++) {
        if (normalizedPaths[i].startsWith(prefix)) count += 1;
      }
      map.set(f.id, count);
    }
    return map;
  }, [folders, tracks]);

  const handleRescanFolder = async (folderPath: string) => {
    const toastId = toast.loading(t("settings.library.toastRefreshing"));
    try {
      setRescanningFolder(folderPath);
      const count = await scanFolder(folderPath);
      await fetchFolders();
      await useLibraryStore.getState().fetchTracks();
      toast.update(toastId, t("settings.library.toastRefreshed", { count }), "success");
    } catch {
      toast.update(toastId, t("settings.library.toastRefreshFailed"), "error");
    } finally {
      setRescanningFolder(null);
    }
  };

  // 后端会级联删除该目录下全部曲目索引，移除后需同步刷新曲库状态
  const handleRemoveFolder = async (id: number) => {
    if (removingFolderId !== null) return;
    setRemovingFolderId(id);
    try {
      await invoke("remove_monitored_folder", { id });
      await fetchFolders();
      await useLibraryStore.getState().fetchTracks();
      toast.success(t("settings.library.toastRemovedFolder"));
    } catch (err) {
      console.error("移除目录失败:", err);
      toast.error(t("settings.library.toastRemoveFailed"));
    } finally {
      setRemovingFolderId(null);
    }
  };

  const handleCleanInvalid = async () => {
    if (isCleaning) return;
    setIsCleaning(true);
    const toastId = toast.loading(t("settings.library.toastCleaning"));
    try {
      const count = await invoke<number>("clean_missing_tracks");
      await useLibraryStore.getState().fetchTracks();
      toast.update(toastId, t("settings.library.toastCleaned", { count }), "success");
    } catch (err) {
      console.error(err);
      toast.update(toastId, t("settings.library.toastCleanFailed"), "error");
    } finally {
      setIsCleaning(false);
    }
  };

  return (
    <div className="flex flex-col gap-5 pb-4">
      <div className="flex flex-col gap-2">
        <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9] min-w-0 truncate">
          {t("settings.library.foldersHeading")}
        </h4>

        <div className="quartz-card overflow-hidden divide-y divide-slate-900/[0.07] dark:divide-white/[0.08]">
          {folders.length === 0 ? (
            <div className="py-8 px-4 flex flex-col items-center justify-center text-center gap-2.5">
              <div className="quartz-empty-icon">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                </svg>
              </div>
              <div className="flex flex-col items-center gap-0.5">
                <span className="text-xs font-semibold text-slate-700 dark:text-[#E2E8F0]">
                  {t("settings.library.emptyFolders")}
                </span>
                <span className="text-[11px] text-slate-400 dark:text-[#64748B]">
                  {t("settings.library.emptyFoldersHint")}
                </span>
              </div>
            </div>
          ) : (
            folders.map((f) => {
              const folderTrackCount = folderTrackCountMap.get(f.id) ?? 0;

              const isCurrentRescanning = rescanningFolder === f.path;
              const isCurrentRemoving = removingFolderId === f.id;
              const isFolderBusy = isCurrentRescanning || isCurrentRemoving || removingFolderId !== null;

              return (
                <div
                  key={f.id}
                  className="quartz-hover-surface px-3.5 py-2.5 flex items-center justify-between text-xs gap-2"
                >
                  <div className="relative z-10 flex items-center gap-3 min-w-0 pr-2">
                    <div className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] text-slate-500 dark:text-[#94A3B8]">
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                      </svg>
                    </div>
                    <div className="flex flex-col min-w-0">
                      <span className="truncate text-[#0F172A] dark:text-[#F1F5F9] font-medium leading-snug">
                        {f.path}
                      </span>
                      <span className="text-[10.5px] text-slate-500 dark:text-[#94A3B8] font-sans tabular-nums mt-0.5 leading-tight">
                        {t("settings.library.folderTrackCount", { count: folderTrackCount })}
                      </span>
                    </div>
                  </div>

                  <div className="relative z-10 flex items-center gap-2 shrink-0 min-w-[133px] justify-end">
                    <button
                      type="button"
                      onClick={() => handleRescanFolder(f.path)}
                      disabled={isFolderBusy}
                      className="group quartz-btn quartz-btn-sm quartz-btn-secondary min-w-[62px] px-2.5 whitespace-nowrap"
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
                        style={isCurrentRescanning ? { color: "var(--ambient-accent, #D97706)" } : undefined}
                        className={
                          isCurrentRescanning
                            ? "animate-spin shrink-0"
                            : "text-slate-400 dark:text-[#94A3B8] group-hover:text-slate-700 dark:group-hover:text-[#F1F5F9] transition-colors shrink-0"
                        }
                      >
                        <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                        <path d="M3 3v5h5" />
                        <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                        <path d="M16 21h5v-5" />
                      </svg>
                      <span>{t("settings.library.refresh")}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRemoveFolder(f.id)}
                      disabled={isFolderBusy}
                      className="group quartz-btn quartz-btn-sm quartz-btn-danger-subtle min-w-[62px] px-2.5 whitespace-nowrap"
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" className="text-slate-400 dark:text-[#94A3B8] group-hover:text-red-600 dark:group-hover:text-red-400 transition-colors shrink-0">
                        <path d="M3 6h18" />
                        <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
                        <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
                      </svg>
                      <span>{t("settings.library.remove")}</span>
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
          {t("settings.library.mediaSyncHeading")}
        </h4>
        <div className="quartz-card p-3.5 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] text-slate-500 dark:text-[#94A3B8]">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                <polyline points="14 2 14 8 20 8" />
                <path d="M12 18v-6" />
                <path d="m9 15 3-3 3 3" />
              </svg>
            </div>
            <div className="flex flex-col min-w-0">
              <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9] leading-snug">
                {t("settings.library.autoArchive")}
              </span>
              <p className="text-[11px] text-slate-500 dark:text-[#94A3B8] mt-0.5 leading-tight">
                {t("settings.library.autoArchiveDesc")}
              </p>
            </div>
          </div>
          <div className="shrink-0">
            <QuartzSwitch
              checked={syncBoundMediaToLibrary}
              onChange={setSyncBoundMediaToLibrary}
            />
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
          {t("settings.library.maintenanceHeading")}
        </h4>
        <div className="quartz-card p-3.5 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0 pr-2">
            <div className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] text-slate-500 dark:text-[#94A3B8]">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
                <path d="M14 2v4a2 2 0 0 0 2 2h4" />
                <path d="m14.5 12.5-5 5" />
                <path d="m9.5 12.5 5 5" />
              </svg>
            </div>
            <div className="flex flex-col min-w-0">
              <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9] leading-snug">
                {t("settings.library.cleanMissingTitle")}
              </span>
              <p className="text-[11px] text-slate-500 dark:text-[#94A3B8] mt-0.5 leading-tight">
                {t("settings.library.cleanMissingDesc")}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleCleanInvalid}
            disabled={isCleaning}
            className="group quartz-btn quartz-btn-secondary min-w-[133px] max-w-[196px] px-3.5 shrink-0"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" strokeLinejoin="round" className="text-slate-500 dark:text-[#94A3B8] group-hover:text-slate-800 dark:group-hover:text-[#F1F5F9] shrink-0 transition-colors">
              <path d="M3 6h18" />
              <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
              <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
              <line x1="10" y1="11" x2="10" y2="17" />
              <line x1="14" y1="11" x2="14" y2="17" />
            </svg>
            <span className="truncate">{t("settings.library.cleanMissingBtn")}</span>
          </button>
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <h4 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
          {t("settings.library.fileAssocHeading")}
        </h4>

        <div className="quartz-card p-3.5 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 bg-slate-900/[0.035] dark:bg-white/[0.06] border border-slate-900/[0.09] dark:border-white/[0.10] text-slate-500 dark:text-[#94A3B8]">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
              </svg>
            </div>
            <div className="flex flex-col min-w-0">
              <span className="text-xs font-semibold text-[#0F172A] dark:text-[#F1F5F9] leading-snug">
                {t("settings.library.fileAssocTitle")}
              </span>
              <p className="text-[11px] text-slate-500 dark:text-[#94A3B8] mt-0.5 leading-tight">
                {isAllFormatsDefault
                  ? t("settings.library.fileAssocAllDefault")
                  : t("settings.library.fileAssocHint")}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleSetDefaultApp}
            disabled={isSettingDefaultApp || (fileAssocStatus !== null && !fileAssocStatus.supported)}
            className="group quartz-btn quartz-btn-secondary min-w-[133px] max-w-[196px] px-3.5 shrink-0"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" strokeLinejoin="round" className="text-slate-500 dark:text-[#94A3B8] group-hover:text-slate-800 dark:group-hover:text-[#F1F5F9] shrink-0 transition-colors">
              <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
              <polyline points="15 3 21 3 21 9" />
              <line x1="10" y1="14" x2="21" y2="3" />
            </svg>
            <span className="truncate">
              {isSettingDefaultApp
                ? t("settings.library.openingDefault")
                : t("settings.library.setDefaultBtn")}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};
