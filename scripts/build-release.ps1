param(
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$SrcTauriDir = Join-Path $RepoRoot 'src-tauri'
$TauriConfPath = Join-Path $SrcTauriDir 'tauri.conf.json'
$TauriConf = Get-Content -Path $TauriConfPath -Raw -Encoding utf8 | ConvertFrom-Json

$ProductName = [string]$TauriConf.productName
$Version = [string]$TauriConf.version

Push-Location $RepoRoot
try {
    if (-not $SkipBuild) {
        Write-Host "开始构建 $ProductName v$Version (Release + NSIS 安装包)..." -ForegroundColor Cyan
        npm run tauri build
        if ($LASTEXITCODE -ne 0) {
            throw "tauri build 失败，退出码: $LASTEXITCODE"
        }
    }

    $TargetReleaseDir = Join-Path $SrcTauriDir 'target\release'
    $NsisDir = Join-Path $TargetReleaseDir 'bundle\nsis'
    $SetupSource = Get-ChildItem -Path $NsisDir -Filter '*-setup.exe' -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTimeUtc -Descending |
        Select-Object -First 1
    if ($null -eq $SetupSource) {
        throw "未在 $NsisDir 中找到 *-setup.exe 安装包产物"
    }

    $ReleaseDir = Join-Path $RepoRoot 'release'
    New-Item -ItemType Directory -Path $ReleaseDir -Force | Out-Null

    $SetupDestName = "${ProductName}_${Version}_x64-setup.exe"
    $SetupDestPath = Join-Path $ReleaseDir $SetupDestName
    Copy-Item -LiteralPath $SetupSource.FullName -Destination $SetupDestPath -Force

    $SetupSizeMb = [math]::Round((Get-Item -LiteralPath $SetupDestPath).Length / 1MB, 2)

    Write-Host ""
    Write-Host "发布产物打包完成：" -ForegroundColor Green
    Write-Host "  [安装程序] $SetupDestPath ($SetupSizeMb MB)"
} finally {
    Pop-Location
}
