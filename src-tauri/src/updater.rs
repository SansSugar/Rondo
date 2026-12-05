use std::fs::File;
use std::io::{Read, Write};
use std::path::Path;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, State};

use crate::ipc::AppAudioState;
use crate::locale::{format_i18n, format_i18n_param};
use crate::persist_and_flush_on_exit;

pub const GITHUB_REPO_URL: &str = "https://github.com/SansSugar/Rondo";
const GITHUB_LATEST_RELEASE_API: &str = "https://api.github.com/repos/SansSugar/Rondo/releases/latest";
const MAX_UPDATE_PACKAGE_BYTES: u64 = 300 * 1024 * 1024;
const MAX_DOWNLOAD_REDIRECTS: usize = 6;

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
    // 同版本号时，正式版高于预发布版
    !l.is_prerelease && c.is_prerelease
}

fn normalize_version_display(raw: &str) -> String {
    raw.trim().trim_start_matches(['v', 'V']).to_string()
}

fn is_allowed_external_url(url: &reqwest::Url) -> bool {
    if !url.scheme().eq_ignore_ascii_case("https") {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    if !host.eq_ignore_ascii_case("github.com") {
        return false;
    }
    let path = url.path();
    path.eq_ignore_ascii_case("/SansSugar/Rondo")
        || path
            .to_ascii_lowercase()
            .starts_with("/sanssugar/rondo/")
}

fn is_allowed_download_host(host: &str) -> bool {
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    lower == "github.com"
        || lower == "objects.githubusercontent.com"
        || lower == "release-assets.githubusercontent.com"
        || lower == "github-releases.githubusercontent.com"
        || lower.ends_with(".githubusercontent.com")
}

fn validate_download_url(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|e| format!("下载地址格式无效: {e}"))?;
    if !url.scheme().eq_ignore_ascii_case("https") {
        return Err("更新包仅允许通过 HTTPS 下载".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("下载地址不允许携带凭据".to_string());
    }
    let host = url.host_str().unwrap_or("");
    if !is_allowed_download_host(host) {
        return Err(format!("更新包域名不在 GitHub 可信下载白名单内: {host}"));
    }
    Ok(url)
}

fn build_github_api_client(current_version: &str) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(format!("Rondo/{current_version}"))
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|e| format!("初始化网络客户端失败: {e}"))
}

fn build_download_client(current_version: &str) -> Result<reqwest::Client, String> {
    let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= MAX_DOWNLOAD_REDIRECTS {
            return attempt.error("更新包下载重定向次数过多");
        }
        if !attempt.url().scheme().eq_ignore_ascii_case("https") {
            return attempt.error("更新包下载不允许跳转至非 HTTPS 地址");
        }
        attempt.follow()
    });
    reqwest::Client::builder()
        .user_agent(format!("Rondo/{current_version}"))
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(300))
        .redirect(redirect_policy)
        .build()
        .map_err(|e| format!("初始化下载客户端失败: {e}"))
}

fn select_release_asset(assets: &[GitHubAsset], is_portable: bool) -> Option<&GitHubAsset> {
    let (primary_suffix, fallback_suffix) = if is_portable {
        ("_x64-portable.zip", "-portable.zip")
    } else {
        ("_x64-setup.exe", "-setup.exe")
    };
    assets
        .iter()
        .find(|a| a.name.to_ascii_lowercase().ends_with(primary_suffix))
        .or_else(|| {
            assets
                .iter()
                .find(|a| a.name.to_ascii_lowercase().ends_with(fallback_suffix))
        })
}

/// 纯 Rust 标准 SHA-256 计算，用于校验 GitHub Release 提供的资产摘要。
fn sha256_file_hex(path: &Path) -> Result<String, String> {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];

    struct Sha256 {
        state: [u32; 8],
        buffer: [u8; 64],
        buf_len: usize,
        total_bits: u64,
    }

    impl Sha256 {
        fn new() -> Self {
            Self {
                state: [
                    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
                ],
                buffer: [0u8; 64],
                buf_len: 0,
                total_bits: 0,
            }
        }

        fn compress(&mut self, block: &[u8; 64]) {
            let mut w = [0u32; 64];
            for (i, chunk) in block.chunks_exact(4).enumerate() {
                w[i] = u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            }
            for i in 16..64 {
                let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
                let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
                w[i] = w[i - 16]
                    .wrapping_add(s0)
                    .wrapping_add(w[i - 7])
                    .wrapping_add(s1);
            }
            let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.state;
            for i in 0..64 {
                let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
                let ch = (e & f) ^ ((!e) & g);
                let temp1 = h
                    .wrapping_add(s1)
                    .wrapping_add(ch)
                    .wrapping_add(K[i])
                    .wrapping_add(w[i]);
                let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
                let maj = (a & b) ^ (a & c) ^ (b & c);
                let temp2 = s0.wrapping_add(maj);

                h = g;
                g = f;
                f = e;
                e = d.wrapping_add(temp1);
                d = c;
                c = b;
                b = a;
                a = temp1.wrapping_add(temp2);
            }
            self.state[0] = self.state[0].wrapping_add(a);
            self.state[1] = self.state[1].wrapping_add(b);
            self.state[2] = self.state[2].wrapping_add(c);
            self.state[3] = self.state[3].wrapping_add(d);
            self.state[4] = self.state[4].wrapping_add(e);
            self.state[5] = self.state[5].wrapping_add(f);
            self.state[6] = self.state[6].wrapping_add(g);
            self.state[7] = self.state[7].wrapping_add(h);
        }

        fn update(&mut self, data: &[u8]) {
            self.total_bits = self.total_bits.wrapping_add((data.len() as u64) * 8);
            let mut offset = 0;
            if self.buf_len > 0 {
                let take = (64 - self.buf_len).min(data.len());
                self.buffer[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
                self.buf_len += take;
                offset += take;
                if self.buf_len == 64 {
                    let block = self.buffer;
                    self.compress(&block);
                    self.buf_len = 0;
                }
            }
            while offset + 64 <= data.len() {
                let mut block = [0u8; 64];
                block.copy_from_slice(&data[offset..offset + 64]);
                self.compress(&block);
                offset += 64;
            }
            if offset < data.len() {
                let rem = data.len() - offset;
                self.buffer[..rem].copy_from_slice(&data[offset..]);
                self.buf_len = rem;
            }
        }

        fn finalize(mut self) -> [u8; 32] {
            let bit_len = self.total_bits;
            self.buffer[self.buf_len] = 0x80;
            self.buf_len += 1;
            if self.buf_len > 56 {
                for b in &mut self.buffer[self.buf_len..] {
                    *b = 0;
                }
                let block = self.buffer;
                self.compress(&block);
                self.buf_len = 0;
            }
            for b in &mut self.buffer[self.buf_len..56] {
                *b = 0;
            }
            self.buffer[56..64].copy_from_slice(&bit_len.to_be_bytes());
            let block = self.buffer;
            self.compress(&block);

            let mut out = [0u8; 32];
            for (i, word) in self.state.iter().enumerate() {
                out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
            }
            out
        }
    }

    let mut file = File::open(path).map_err(|e| format!("读取更新包进行校验失败: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("读取更新包失败: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

fn verify_downloaded_package(
    path: &Path,
    is_portable: bool,
    expected_size: Option<u64>,
    expected_digest: Option<&str>,
) -> Result<(), String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("无法读取已下载文件信息: {e}"))?;
    if meta.len() == 0 {
        return Err(format_i18n("updaterEmptyFile"));
    }
    if let Some(size) = expected_size {
        if size > 0 && meta.len() != size {
            return Err(format_i18n("updaterSizeMismatch"));
        }
    }

    let mut file = File::open(path).map_err(|e| format!("打开更新包失败: {e}"))?;
    let mut magic = [0u8; 4];
    file.read_exact(&mut magic)
        .map_err(|e| format!("读取更新包文件头失败: {e}"))?;
    if is_portable {
        if &magic != b"PK\x03\x04" {
            return Err(format_i18n("updaterInvalidZip"));
        }
    } else if &magic[..2] != b"MZ" {
        return Err(format_i18n("updaterInvalidExe"));
    }

    if let Some(raw_digest) = expected_digest {
        if let Some(expected_hex) = raw_digest.trim().strip_prefix("sha256:") {
            let expected_lower = expected_hex.trim().to_ascii_lowercase();
            if expected_lower.len() == 64 {
                let actual_hex = sha256_file_hex(path)?;
                if actual_hex != expected_lower {
                    return Err(format_i18n("updaterShaMismatch"));
                }
            }
        }
    }

    Ok(())
}

fn sanitize_asset_filename(name: &str, is_portable: bool) -> String {
    let cleaned: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        .collect();
    if cleaned.is_empty() {
        if is_portable {
            "Rondo-portable.zip".to_string()
        } else {
            "Rondo-setup.exe".to_string()
        }
    } else {
        cleaned
    }
}

/// 生成纯 ASCII 的 PowerShell 接力脚本，避开 Windows PowerShell 5.1 读取无 BOM UTF-8 文本时的字符集歧义。
#[cfg(target_os = "windows")]
fn spawn_windows_update_helper(
    package_path: &Path,
    is_portable: bool,
    exe_dir: &Path,
    current_exe: &Path,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;

    let script_dir = package_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(std::env::temp_dir);
    let script_path = script_dir.join("apply_update.ps1");

    let script_body = r#"param(
  [int]$OldPid,
  [string]$Mode,
  [string]$PackagePath,
  [string]$TargetDir,
  [string]$ExePath
)

$ErrorActionPreference = 'Stop'

try {
  $proc = Get-Process -Id $OldPid -ErrorAction SilentlyContinue
  if ($null -ne $proc) {
    $null = $proc.WaitForExit(20000)
  }
} catch {}
Start-Sleep -Milliseconds 350

if ($Mode -eq 'installer') {
  Start-Process -FilePath $PackagePath -ArgumentList '/P', '/UPDATE', '/R'
  exit 0
}

$extractDir = Join-Path (Split-Path -Parent $PackagePath) ('extract_' + [guid]::NewGuid().ToString('N'))
try {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($PackagePath, $extractDir)

  $exeName = Split-Path -Leaf $ExePath
  $srcRoot = $extractDir
  $nestedDir = Join-Path $extractDir 'Rondo'
  if (Test-Path -LiteralPath (Join-Path $nestedDir $exeName) -PathType Leaf) {
    $srcRoot = $nestedDir
  } elseif (-not (Test-Path -LiteralPath (Join-Path $srcRoot $exeName) -PathType Leaf)) {
    $foundExe = Get-ChildItem -Path $extractDir -Filter '*.exe' -Recurse -File | Select-Object -First 1
    if ($null -eq $foundExe) {
      throw 'No executable found inside portable update archive.'
    }
    $srcRoot = $foundExe.DirectoryName
  }

  Get-ChildItem -Path $srcRoot -Force | ForEach-Object {
    if ($_.Name -ieq 'data') { return }
    $dest = Join-Path $TargetDir $_.Name
    Copy-Item -LiteralPath $_.FullName -Destination $dest -Recurse -Force
  }

  if (Test-Path -LiteralPath $ExePath -PathType Leaf) {
    Start-Process -FilePath $ExePath -WorkingDirectory $TargetDir
  }
} finally {
  if (Test-Path -LiteralPath $extractDir) {
    Remove-Item -LiteralPath $extractDir -Recurse -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $PackagePath -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
}
"#;

    std::fs::write(&script_path, script_body)
        .map_err(|e| format!("写入更新接力脚本失败: {e}"))?;

    let mode = if is_portable { "portable" } else { "installer" };
    let pid_str = std::process::id().to_string();

    std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(&script_path)
        .args(["-OldPid", &pid_str, "-Mode", mode, "-PackagePath"])
        .arg(package_path)
        .args(["-TargetDir"])
        .arg(exe_dir)
        .args(["-ExePath"])
        .arg(current_exe)
        .creation_flags(0x08000000)
        .spawn()
        .map_err(|e| format!("启动更新接力进程失败: {e}"))?;

    Ok(())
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

    if status == reqwest::StatusCode::FORBIDDEN || status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(format_i18n("updaterRateLimited"));
    }

    if !status.is_success() {
        return Err(format_i18n_param(
            "updaterHttpError",
            "detail",
            &status.as_u16().to_string(),
        ));
    }

    let release = resp
        .json::<GitHubRelease>()
        .await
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
    let download_url = matched_asset
        .and_then(|a| validate_download_url(&a.browser_download_url).ok())
        .map(|u| u.to_string());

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
        asset_digest: matched_asset.and_then(|a| a.digest.clone()),
        update_channel,
        message: None,
    })
}

/// 下载指定版本更新包、校验完整性并拉起外部更新接力进程后安全退出当前实例。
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
    let current_version = app.package_info().version.to_string();
    let is_portable = state.app_paths.is_portable;
    let exe_dir = state.app_paths.exe_dir.clone();
    let current_exe = std::env::current_exe()
        .map_err(|e| format!("无法获取当前程序路径: {e}"))?;

    let update_dir = std::env::temp_dir().join("rondo_update");
    std::fs::create_dir_all(&update_dir)
        .map_err(|e| format!("无法创建临时更新目录: {e}"))?;

    let safe_name = sanitize_asset_filename(&asset_name, is_portable);
    let final_path = update_dir.join(&safe_name);
    let part_path = update_dir.join(format!("{safe_name}.part"));
    let _ = std::fs::remove_file(&part_path);

    let client = build_download_client(&current_version)?;
    let mut resp = client
        .get(validated_url)
        .send()
        .await
        .map_err(|e| format_i18n_param("updaterDownloadFailed", "detail", &e.to_string()))?;

    if !resp.status().is_success() {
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
            return Err(format_i18n("updaterSizeLimit"));
        }
    }

    let mut file = File::create(&part_path)
        .map_err(|e| format!("创建临时更新文件失败: {e}"))?;
    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now() - Duration::from_millis(200);
    let _ = on_progress.send(UpdateDownloadProgress {
        stage: "downloading".to_string(),
        downloaded_bytes: 0,
        total_bytes,
        percent: Some(0),
    });

    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("接收更新数据流中断: {e}"))?
    {
        downloaded += chunk.len() as u64;
        if downloaded > MAX_UPDATE_PACKAGE_BYTES {
            drop(file);
            let _ = std::fs::remove_file(&part_path);
            return Err(format_i18n("updaterSizeLimit"));
        }
        file.write_all(&chunk)
            .map_err(|e| format!("写入更新包失败: {e}"))?;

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

    file.flush().map_err(|e| format!("刷新更新文件缓存失败: {e}"))?;
    drop(file);

    let _ = on_progress.send(UpdateDownloadProgress {
        stage: "verifying".to_string(),
        downloaded_bytes: downloaded,
        total_bytes: Some(downloaded),
        percent: Some(100),
    });

    if let Err(err) = verify_downloaded_package(
        &part_path,
        is_portable,
        expected_size,
        expected_digest.as_deref(),
    ) {
        let _ = std::fs::remove_file(&part_path);
        return Err(err);
    }

    if final_path.exists() {
        let _ = std::fs::remove_file(&final_path);
    }
    std::fs::rename(&part_path, &final_path)
        .map_err(|e| format!("准备更新包文件失败: {e}"))?;

    let _ = on_progress.send(UpdateDownloadProgress {
        stage: "installing".to_string(),
        downloaded_bytes: downloaded,
        total_bytes: Some(downloaded),
        percent: Some(100),
    });

    #[cfg(target_os = "windows")]
    {
        spawn_windows_update_helper(&final_path, is_portable, &exe_dir, &current_exe)?;
        // 先清理音频流、保存状态并释放单实例互斥锁，再退出让接力脚本覆盖/升级
        persist_and_flush_on_exit(&app);
        app.exit(0);
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        Err(format_i18n("updaterUnsupportedOs"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_version_comparison() {
        assert!(is_newer_version("v3.0.1", "3.0.0"));
        assert!(is_newer_version("3.1.0", "3.0.9"));
        assert!(is_newer_version("4.0.0", "3.9.9"));
        assert!(is_newer_version("3.0.0", "3.0.0-rc.1"));
        assert!(!is_newer_version("3.0.0", "3.0.0"));
        assert!(!is_newer_version("v2.9.9", "3.0.0"));
        assert!(!is_newer_version("3.0.0-beta.1", "3.0.0"));
    }

    #[test]
    fn test_url_allowlists() {
        let ok_repo = reqwest::Url::parse("https://github.com/SansSugar/Rondo").unwrap();
        let ok_issues = reqwest::Url::parse("https://github.com/SansSugar/Rondo/issues").unwrap();
        let bad_other = reqwest::Url::parse("https://github.com/someone/else").unwrap();
        let bad_scheme = reqwest::Url::parse("http://github.com/SansSugar/Rondo").unwrap();
        assert!(is_allowed_external_url(&ok_repo));
        assert!(is_allowed_external_url(&ok_issues));
        assert!(!is_allowed_external_url(&bad_other));
        assert!(!is_allowed_external_url(&bad_scheme));

        assert!(validate_download_url(
            "https://github.com/SansSugar/Rondo/releases/download/v3.1.0/Rondo_3.1.0_x64-setup.exe"
        )
        .is_ok());
        assert!(validate_download_url(
            "https://objects.githubusercontent.com/github-production-release-asset/foo"
        )
        .is_ok());
        assert!(validate_download_url("https://evil.example.com/Rondo.exe").is_err());
    }

    #[test]
    fn test_select_release_asset_by_mode() {
        let assets = vec![
            GitHubAsset {
                name: "Rondo_3.1.0_x64-setup.exe".to_string(),
                size: 100,
                browser_download_url: "https://github.com/SansSugar/Rondo/releases/download/v3.1.0/Rondo_3.1.0_x64-setup.exe".to_string(),
                digest: None,
            },
            GitHubAsset {
                name: "Rondo_3.1.0_x64-portable.zip".to_string(),
                size: 80,
                browser_download_url: "https://github.com/SansSugar/Rondo/releases/download/v3.1.0/Rondo_3.1.0_x64-portable.zip".to_string(),
                digest: None,
            },
        ];
        assert_eq!(
            select_release_asset(&assets, false).map(|a| a.name.as_str()),
            Some("Rondo_3.1.0_x64-setup.exe")
        );
        assert_eq!(
            select_release_asset(&assets, true).map(|a| a.name.as_str()),
            Some("Rondo_3.1.0_x64-portable.zip")
        );
    }

    #[test]
    fn test_sha256_file_hex() {
        let dir = std::env::temp_dir();
        let path = dir.join(format!("rondo_sha256_test_{}.bin", std::process::id()));
        std::fs::write(&path, b"abc").unwrap();
        let hex = sha256_file_hex(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(
            hex,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
