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
    $ExpectedFilter = "${ProductName}_${Version}_*-setup.exe"
    $SetupSource = Get-ChildItem -Path $NsisDir -Filter $ExpectedFilter -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTimeUtc -Descending |
        Select-Object -First 1
    if ($null -eq $SetupSource) {
        throw "未在 $NsisDir 中找到匹配当前版本 v$Version 的安装包产物 ($ExpectedFilter)"
    }

    $ReleaseDir = Join-Path $RepoRoot 'release'
    New-Item -ItemType Directory -Path $ReleaseDir -Force | Out-Null

    $SetupDestName = "${ProductName}_${Version}_x64-setup.exe"
    $SetupDestPath = Join-Path $ReleaseDir $SetupDestName
    Copy-Item -LiteralPath $SetupSource.FullName -Destination $SetupDestPath -Force

    $SetupSizeMb = [math]::Round((Get-Item -LiteralPath $SetupDestPath).Length / 1MB, 2)
    $Sha256Lower = (Get-FileHash -LiteralPath $SetupDestPath -Algorithm SHA256).Hash.ToLowerInvariant()
    $Sha256Path = "$SetupDestPath.sha256"
    [System.IO.File]::WriteAllText(
        $Sha256Path,
        "$Sha256Lower  $SetupDestName`n",
        [System.Text.UTF8Encoding]::new($false)
    )

    Write-Host ""
    Write-Host "发布产物打包完成：" -ForegroundColor Green
    Write-Host "  [安装程序] $SetupDestPath ($SetupSizeMb MB)"
    Write-Host "  [SHA-256 ] sha256:$Sha256Lower"
    Write-Host "  [校验文件] $Sha256Path"
} finally {
    Pop-Location
}
