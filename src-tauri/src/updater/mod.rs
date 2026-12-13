mod helper_win;
mod security;
#[cfg(test)]
mod tests;

use std::fs::File;
use std::io::Write;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, State};

use crate::ipc::AppAudioState;
use crate::locale::{format_i18n, format_i18n_param};
use crate::persist_and_flush_on_exit;

pub use helper_win::cleanup_stale_update_dirs;
pub use security::GITHUB_REPO_URL;

use helper_win::create_isolated_update_dir;
#[cfg(target_os = "windows")]
use helper_win::spawn_windows_update_helper;
use security::{
    build_download_client, build_github_api_client, is_allowed_external_url, parse_expected_sha256,
    read_bounded_response_bytes, sanitize_asset_filename, validate_download_url,
    verify_downloaded_package, GITHUB_LATEST_RELEASE_API, MAX_RELEASE_JSON_BYTES,
    MAX_UPDATE_PACKAGE_BYTES,
};

#[derive(Clone, Debug, Serialize)]
pub struct UpdateCheckResult {
    pub current_version: String,
    /// "latest" | "update_available" | "repo_unavailable"
    pub status: String,
    pub latest_version: Option<String>,
    pub release_name: Option<String>,
    pub release_notes: Option<String>,
    pub published_at: Option<String>,
    pub release_url: Option<String>,
    pub download_url: Option<String>,
    pub asset_name: Option<String>,
    pub asset_size: Option<u64>,
    pub asset_digest: Option<String>,
    /// "portable" | "installer"
    pub update_channel: String,
    pub message: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct UpdateDownloadProgress {
    /// "downloading" | "verifying" | "installing"
    pub stage: String,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<u8>,
}

#[derive(Debug, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    name: Option<String>,
    body: Option<String>,
    published_at: Option<String>,
    html_url: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<GitHubAsset>,
}

#[derive(Debug, Deserialize)]
struct GitHubAsset {
    name: String,
    size: u64,
    browser_download_url: String,
    digest: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
struct ParsedVersion {
    major: u64,
    minor: u64,
    patch: u64,
    is_prerelease: bool,
}

fn parse_version(raw: &str) -> Option<ParsedVersion> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    if trimmed.is_empty() {
        return None;
    }
    let without_build = trimmed.split('+').next().unwrap_or(trimmed);
    let (core, is_prerelease) = match without_build.split_once('-') {
        Some((c, pre)) => (c, !pre.trim().is_empty()),
        None => (without_build, false),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some(ParsedVersion {
        major,
        minor,
        patch,
        is_prerelease,
    })
}

fn is_newer_version(latest: &str, current: &str) -> bool {
    let (Some(l), Some(c)) = (parse_version(latest), parse_version(current)) else {
        return false;
    };
    let l_tuple = (l.major, l.minor, l.patch);
    let c_tuple = (c.major, c.minor, c.patch);
    if l_tuple != c_tuple {
        return l_tuple > c_tuple;
    }
    !l.is_prerelease && c.is_prerelease
}

fn normalize_version_display(raw: &str) -> String {
    raw.trim().trim_start_matches(['v', 'V']).to_string()
}

fn select_release_asset(assets: &[GitHubAsset], _is_portable: bool) -> Option<&GitHubAsset> {
    let (primary_suffix, fallback_suffix) = ("_x64-setup.exe", "-setup.exe");
    assets
        .iter()
        .find(|a| a.name.to_ascii_lowercase().ends_with(primary_suffix))
        .or_else(|| {
            assets
                .iter()
                .find(|a| a.name.to_ascii_lowercase().ends_with(fallback_suffix))
        })
}

/// 返回当前应用版本号。
#[tauri::command]
pub fn get_app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

/// 在系统默认浏览器中安全打开受限的 GitHub 仓库相关页面。
#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url.trim())
        .map_err(|e| format_i18n_param("updaterInvalidUrl", "detail", &e.to_string()))?;
    if !is_allowed_external_url(&parsed) {
        return Err(format_i18n("updaterUntrustedUrl"));
    }

    #[cfg(target_os = "windows")]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows::core::{w, PCWSTR};
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let wide_url: Vec<u16> = OsStr::new(parsed.as_str())
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let ret = unsafe {
            ShellExecuteW(
                HWND::default(),
                w!("open"),
                PCWSTR(wide_url.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        if (ret.0 as isize) <= 32 {
            return Err(format_i18n("updaterOpenBrowserFailed"));
        }
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        Err(format_i18n("updaterOpenLinkUnsupported"))
    }
}

/// 查询 GitHub Releases 最新版本并与当前运行版本对比。
#[tauri::command]
pub async fn check_for_updates(
    app: AppHandle,
    state: State<'_, AppAudioState>,
) -> Result<UpdateCheckResult, String> {
    let current_version = app.package_info().version.to_string();
    let is_portable = state.app_paths.is_portable;
    let update_channel = if is_portable {
        "portable".to_string()
    } else {
        "installer".to_string()
    };

    let client = build_github_api_client(&current_version)?;
    let resp = client
        .get(GITHUB_LATEST_RELEASE_API)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                format_i18n("updaterTimeout")
            } else {
                format_i18n_param("updaterConnectFailed", "detail", &e.to_string())
            }
        })?;

    let status = resp.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        return Ok(UpdateCheckResult {
            current_version,
            status: "repo_unavailable".to_string(),
            latest_version: None,
            release_name: None,
            release_notes: None,
            published_at: None,
            release_url: Some(format!("{GITHUB_REPO_URL}/releases")),
            download_url: None,
            asset_name: None,
            asset_size: None,
            asset_digest: None,
            update_channel,
            message: Some(format_i18n("updaterRepoUnavailable")),
        });
    }

    if status == reqwest::StatusCode::FORBIDDEN || status == reqwest::StatusCode::TOO_MANY_REQUESTS
    {
        return Err(format_i18n("updaterRateLimited"));
    }

    if !status.is_success() {
        return Err(format_i18n_param(
            "updaterHttpError",
            "detail",
            &status.as_u16().to_string(),
        ));
    }

    let raw_bytes = read_bounded_response_bytes(resp, MAX_RELEASE_JSON_BYTES).await?;
    let release: GitHubRelease = serde_json::from_slice(&raw_bytes)
        .map_err(|e| format_i18n_param("updaterParseFailed", "detail", &e.to_string()))?;

    if release.draft || release.prerelease {
        return Ok(UpdateCheckResult {
            current_version,
            status: "latest".to_string(),
            latest_version: None,
            release_name: None,
            release_notes: None,
            published_at: None,
            release_url: Some(format!("{GITHUB_REPO_URL}/releases")),
            download_url: None,
            asset_name: None,
            asset_size: None,
            asset_digest: None,
            update_channel,
            message: None,
        });
    }

    let latest_version = normalize_version_display(&release.tag_name);
    if !is_newer_version(&latest_version, &current_version) {
        return Ok(UpdateCheckResult {
            current_version,
            status: "latest".to_string(),
            latest_version: Some(latest_version),
            release_name: release.name,
            release_notes: release.body,
            published_at: release.published_at,
            release_url: Some(release.html_url),
            download_url: None,
            asset_name: None,
            asset_size: None,
            asset_digest: None,
            update_channel,
            message: None,
        });
    }

    let matched_asset = select_release_asset(&release.assets, is_portable);
    // 只有同时满足可信下载白名单与合法 SHA-256 摘要的资产才允许应用内一键安装，否则回退手动前往 Release 页面下载
    let verified_asset = matched_asset.and_then(|a| {
        let valid_url = validate_download_url(&a.browser_download_url).ok()?;
        let normalized_hex = parse_expected_sha256(a.digest.as_deref()).ok()?;
        Some((valid_url.to_string(), format!("sha256:{normalized_hex}")))
    });
    let (download_url, asset_digest) = match verified_asset {
        Some((u, d)) => (Some(u), Some(d)),
        None => (None, None),
    };

    Ok(UpdateCheckResult {
        current_version,
        status: "update_available".to_string(),
        latest_version: Some(latest_version),
        release_name: release.name,
        release_notes: release.body,
        published_at: release.published_at,
        release_url: Some(release.html_url),
        download_url,
        asset_name: matched_asset.map(|a| a.name.clone()),
        asset_size: matched_asset.map(|a| a.size),
        asset_digest,
        update_channel,
        message: None,
    })
}

/// 下载指定版本更新包、强制 SHA-256 校验完整性并拉起外部更新接力进程后安全退出当前实例。
#[tauri::command]
pub async fn install_app_update(
    download_url: String,
    asset_name: String,
    expected_size: Option<u64>,
    expected_digest: Option<String>,
    on_progress: Channel<UpdateDownloadProgress>,
    app: AppHandle,
    state: State<'_, AppAudioState>,
) -> Result<(), String> {
    if cfg!(debug_assertions) {
        return Err(format_i18n("updaterDevUnsupported"));
    }

    let validated_url = validate_download_url(&download_url)?;
    // 下载前先校验摘要格式，缺失或非法摘要直接阻断（Fail-Closed）
    let _ = parse_expected_sha256(expected_digest.as_deref())?;

    let current_version = app.package_info().version.to_string();
    let is_portable = state.app_paths.is_portable;
    let exe_dir = state.app_paths.exe_dir.clone();
    let current_exe = std::env::current_exe()
        .map_err(|e| format_i18n_param("updaterIoFailed", "detail", &e.to_string()))?;

    let updates_root = state.app_paths.updates_dir();
    cleanup_stale_update_dirs(&updates_root);
    let update_dir = create_isolated_update_dir(&updates_root)?;

    let safe_name = sanitize_asset_filename(&asset_name);
    let final_path = update_dir.join(&safe_name);
    let part_path = update_dir.join(format!("{safe_name}.part"));

    let cleanup_on_err = || {
        let _ = std::fs::remove_dir_all(&update_dir);
    };

    let client = match build_download_client(&current_version) {
        Ok(c) => c,
        Err(err) => {
            cleanup_on_err();
            return Err(err);
        }
    };
    let mut resp = match client.get(validated_url).send().await {
        Ok(r) => r,
        Err(err) => {
            cleanup_on_err();
            return Err(format_i18n_param(
                "updaterDownloadFailed",
                "detail",
                &err.to_string(),
            ));
        }
    };

    if !resp.status().is_success() {
        cleanup_on_err();
        return Err(format_i18n_param(
            "updaterDownloadHttpError",
            "detail",
            &resp.status().as_u16().to_string(),
        ));
    }

    let total_bytes = resp
        .content_length()
        .or(expected_size)
        .filter(|&n| n > 0);
    if let Some(total) = total_bytes {
        if total > MAX_UPDATE_PACKAGE_BYTES {
            cleanup_on_err();
            return Err(format_i18n("updaterSizeLimit"));
        }
    }

    let mut file = match File::create(&part_path) {
        Ok(f) => f,
        Err(err) => {
            cleanup_on_err();
            return Err(format_i18n_param(
                "updaterIoFailed",
                "detail",
                &err.to_string(),
            ));
        }
    };
    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now() - Duration::from_millis(200);
    let _ = on_progress.send(UpdateDownloadProgress {
        stage: "downloading".to_string(),
        downloaded_bytes: 0,
        total_bytes,
        percent: Some(0),
    });

    loop {
        let chunk_opt = match resp.chunk().await {
            Ok(c) => c,
            Err(err) => {
                drop(file);
                cleanup_on_err();
                return Err(format_i18n_param(
                    "updaterDownloadFailed",
                    "detail",
                    &err.to_string(),
                ));
            }
        };
        let Some(chunk) = chunk_opt else {
            break;
        };
        downloaded += chunk.len() as u64;
        if downloaded > MAX_UPDATE_PACKAGE_BYTES {
            drop(file);
            cleanup_on_err();
            return Err(format_i18n("updaterSizeLimit"));
        }
        if let Err(err) = file.write_all(&chunk) {
            drop(file);
            cleanup_on_err();
            return Err(format_i18n_param(
                "updaterIoFailed",
                "detail",
                &err.to_string(),
            ));
        }

        if last_emit.elapsed() >= Duration::from_millis(80) {
            let percent = total_bytes
                .filter(|&t| t > 0)
                .map(|t| ((downloaded.saturating_mul(100) / t).min(100)) as u8);
            let _ = on_progress.send(UpdateDownloadProgress {
                stage: "downloading".to_string(),
                downloaded_bytes: downloaded,
                total_bytes,
                percent,
            });
            last_emit = Instant::now();
        }
    }

    if let Err(err) = file.flush() {
        drop(file);
        cleanup_on_err();
        return Err(format_i18n_param(
            "updaterIoFailed",
            "detail",
            &err.to_string(),
        ));
    }
    drop(file);

    let _ = on_progress.send(UpdateDownloadProgress {
        stage: "verifying".to_string(),
        downloaded_bytes: downloaded,
        total_bytes: Some(downloaded),
        percent: Some(100),
    });

    if let Err(err) =
        verify_downloaded_package(&part_path, expected_size, expected_digest.as_deref())
    {
        cleanup_on_err();
        return Err(err);
    }

    if let Err(err) = std::fs::rename(&part_path, &final_path) {
        cleanup_on_err();
        return Err(format_i18n_param(
            "updaterIoFailed",
            "detail",
            &err.to_string(),
        ));
    }

    let _ = on_progress.send(UpdateDownloadProgress {
        stage: "installing".to_string(),
        downloaded_bytes: downloaded,
        total_bytes: Some(downloaded),
        percent: Some(100),
    });

    #[cfg(target_os = "windows")]
    {
        if let Err(err) =
            spawn_windows_update_helper(&final_path, is_portable, &exe_dir, &current_exe)
        {
            cleanup_on_err();
            return Err(err);
        }
        persist_and_flush_on_exit(&app);
        app.exit(0);
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        cleanup_on_err();
        Err(format_i18n("updaterUnsupportedOs"))
    }
}
