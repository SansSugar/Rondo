use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::locale::format_i18n_param;

static UPDATE_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

/// 清理受控数据目录下残留的历史更新暂存目录与安装包。
pub fn cleanup_stale_update_dirs(updates_root: &Path) {
    let Ok(entries) = std::fs::read_dir(updates_root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            let _ = std::fs::remove_dir_all(&path);
        } else {
            let _ = std::fs::remove_file(&path);
        }
    }
    // 兼容清理旧版本遗留在 %TEMP%\rondo_update 的临时目录
    let legacy_temp = std::env::temp_dir().join("rondo_update");
    if legacy_temp.is_dir() {
        let _ = std::fs::remove_dir_all(&legacy_temp);
    }
}

/// 在受控应用数据目录下创建本次更新专属隔离目录，避免 `%TEMP%` 固定路径被替换。
pub(super) fn create_isolated_update_dir(updates_root: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(updates_root)
        .map_err(|e| format_i18n_param("updaterIoFailed", "detail", &e.to_string()))?;

    let pid = std::process::id();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let seq = UPDATE_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
    let session_dir = updates_root.join(format!("pkg_{pid}_{nanos:x}_{seq}"));
    std::fs::create_dir_all(&session_dir)
        .map_err(|e| format_i18n_param("updaterIoFailed", "detail", &e.to_string()))?;
    Ok(session_dir)
}

/// 生成纯 ASCII 的 PowerShell 接力脚本，避开 Windows PowerShell 5.1 读取无 BOM UTF-8 文本时的字符集歧义。
/// 监控安装程序退出码：若提权被用户取消或安装异常中止，自动重新拉起原程序，并在结束后回收安装包与临时目录。
#[cfg(target_os = "windows")]
pub(super) fn spawn_windows_update_helper(
    package_path: &Path,
    is_portable: bool,
    exe_dir: &Path,
    current_exe: &Path,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;

    let script_dir = package_path
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| format_i18n_param("updaterHelperFailed", "detail", "missing parent dir"))?;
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

$installExitCode = -1
try {
  if ($Mode -eq 'portable') {
    $cleanTargetDir = $TargetDir.TrimEnd('\')
    # NSIS requires /D= to be the final unquoted argument even when the path contains spaces
    $installer = Start-Process -FilePath $PackagePath -ArgumentList ("/P /UPDATE /PORTABLE /R /D=" + $cleanTargetDir) -PassThru -Wait
  } else {
    $installer = Start-Process -FilePath $PackagePath -ArgumentList '/P', '/UPDATE', '/R' -PassThru -Wait
  }
  if ($null -ne $installer) {
    $installExitCode = $installer.ExitCode
  }
} catch {
  $installExitCode = 1
}

if ($installExitCode -ne 0 -and -not [string]::IsNullOrWhiteSpace($ExePath) -and (Test-Path -LiteralPath $ExePath)) {
  try {
    Start-Process -FilePath $ExePath | Out-Null
  } catch {}
}

$sessionDir = Split-Path -Parent $PSCommandPath
Remove-Item -LiteralPath $PackagePath -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
if (-not [string]::IsNullOrWhiteSpace($sessionDir)) {
  Remove-Item -LiteralPath $sessionDir -Recurse -Force -ErrorAction SilentlyContinue
}
"#;

    std::fs::write(&script_path, script_body)
        .map_err(|e| format_i18n_param("updaterHelperFailed", "detail", &e.to_string()))?;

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
        .map_err(|e| format_i18n_param("updaterHelperFailed", "detail", &e.to_string()))?;

    Ok(())
}
