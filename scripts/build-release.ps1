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

    $TargetReleaseDir = Join-Path $SrcTauriDir 'target\release'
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

    # 打包便携版（压缩包内先套一层 Rondo/ 文件夹，再存放 Rondo.exe 与 .portable）
    $PortableZipName = "${ProductName}_${Version}_x64-portable.zip"
    $PortableZipPath = Join-Path $ReleaseDir $PortableZipName
    if (Test-Path -LiteralPath $PortableZipPath) {
        Remove-Item -LiteralPath $PortableZipPath -Force
    }

    $StagingDir = Join-Path $ReleaseDir "_staging_${ProductName}_${Version}_portable"
    if (Test-Path -LiteralPath $StagingDir) {
        Remove-Item -LiteralPath $StagingDir -Recurse -Force
    }
    $PortableFolder = Join-Path $StagingDir $ProductName
    New-Item -ItemType Directory -Path $PortableFolder -Force | Out-Null

    try {
        $PortableExe = Join-Path $PortableFolder "$ProductName.exe"
        $PortableMarker = Join-Path $PortableFolder '.portable'
        Copy-Item -LiteralPath $ExeSource -Destination $PortableExe -Force
        New-Item -ItemType File -Path $PortableMarker -Force | Out-Null

        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [System.IO.Compression.ZipFile]::CreateFromDirectory(
            $StagingDir,
            $PortableZipPath,
            [System.IO.Compression.CompressionLevel]::Optimal,
            $false
        )

        # 校验 zip 内结构必须为 Rondo/Rondo.exe 与 Rondo/.portable
        $zip = [System.IO.Compression.ZipFile]::OpenRead($PortableZipPath)
        try {
            $entryNames = $zip.Entries | ForEach-Object { $_.FullName.Replace('\', '/') }
            if (($entryNames -notcontains "$ProductName/$ProductName.exe") -or ($entryNames -notcontains "$ProductName/.portable")) {
                throw "便携版压缩包内部路径校验失败，实际条目: $($entryNames -join ', ')"
            }
        } finally {
            $zip.Dispose()
        }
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
