param(
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$TauriConfPath = Join-Path $RepoRoot 'src-tauri\tauri.conf.json'
$TauriConf = Get-Content -Path $TauriConfPath -Raw -Encoding utf8 | ConvertFrom-Json

$ProductName = [string]$TauriConf.productName
$Version = [string]$TauriConf.version
$BinName = "$($ProductName.ToLowerInvariant()).exe"

Push-Location $RepoRoot
try {
    if (-not $SkipBuild) {
        Write-Host "开始构建 $ProductName v$Version (Release + NSIS 安装包)..." -ForegroundColor Cyan
        npm run tauri build
        if ($LASTEXITCODE -ne 0) {
            throw "tauri build 失败，退出码: $LASTEXITCODE"
        }
    }

    $TargetReleaseDir = Join-Path $RepoRoot 'src-tauri\target\release'
    $ExeSource = Join-Path $TargetReleaseDir $BinName
    if (-not (Test-Path -LiteralPath $ExeSource -PathType Leaf)) {
        $ExeSource = Join-Path $TargetReleaseDir "$ProductName.exe"
    }
    if (-not (Test-Path -LiteralPath $ExeSource -PathType Leaf)) {
        throw "未找到编译产物可执行文件: $ExeSource"
    }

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

    $PortableZipName = "${ProductName}_${Version}_x64-portable.zip"
    $PortableZipPath = Join-Path $ReleaseDir $PortableZipName
    if (Test-Path -LiteralPath $PortableZipPath) {
        Remove-Item -LiteralPath $PortableZipPath -Force
    }

    $StagingDir = Join-Path $ReleaseDir "_staging_${ProductName}_${Version}_portable"
    if (Test-Path -LiteralPath $StagingDir) {
        Remove-Item -LiteralPath $StagingDir -Recurse -Force
    }
    New-Item -ItemType Directory -Path $StagingDir -Force | Out-Null

    try {
        $PortableExe = Join-Path $StagingDir "$ProductName.exe"
        $PortableMarker = Join-Path $StagingDir '.portable'
        Copy-Item -LiteralPath $ExeSource -Destination $PortableExe -Force
        New-Item -ItemType File -Path $PortableMarker -Force | Out-Null
        Compress-Archive -LiteralPath @($PortableExe, $PortableMarker) -DestinationPath $PortableZipPath -CompressionLevel Optimal -Force
    } finally {
        if (Test-Path -LiteralPath $StagingDir) {
            Remove-Item -LiteralPath $StagingDir -Recurse -Force
        }
    }

    $SetupSizeMb = [math]::Round((Get-Item -LiteralPath $SetupDestPath).Length / 1MB, 2)
    $ZipSizeMb = [math]::Round((Get-Item -LiteralPath $PortableZipPath).Length / 1MB, 2)

    Write-Host ""
    Write-Host "双轨发布产物打包完成：" -ForegroundColor Green
    Write-Host "  [安装版] $SetupDestPath ($SetupSizeMb MB)"
    Write-Host "  [便携版] $PortableZipPath ($ZipSizeMb MB)"
} finally {
    Pop-Location
}
