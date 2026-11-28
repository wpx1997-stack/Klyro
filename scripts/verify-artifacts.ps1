# 校验 Windows 分发产物，并生成 SHA256SUMS.txt。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts/verify-artifacts.ps1 `
#     -Version 1.0.0 -Directory release/1.0.0

param(
    [Parameter(Mandatory = $true)]
    [string]$Version,
    [string]$Directory = "release/1.0.0"
)

$ErrorActionPreference = "Stop"

$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
if ([System.IO.Path]::IsPathRooted($Directory)) {
    $dir = $Directory
} else {
    $dir = Join-Path $root $Directory
}

if (-not (Test-Path -Path $dir -PathType Container)) {
    throw "产物目录不存在：$dir"
}

$installers = @(Get-ChildItem -Path $dir -File -Filter "*-setup.exe" -ErrorAction SilentlyContinue)
$msiFiles = @(Get-ChildItem -Path $dir -File -Filter "*.msi" -ErrorAction SilentlyContinue)
$zips = @(Get-ChildItem -Path $dir -File -Filter "*.zip" -ErrorAction SilentlyContinue)

if ($installers.Count -eq 0) {
    throw "缺少 NSIS 安装包（*-setup.exe）：$dir"
}
if ($msiFiles.Count -eq 0) {
    throw "缺少 MSI 安装包（*.msi）：$dir"
}
if ($zips.Count -eq 0) {
    throw "缺少便携 zip（*.zip）：$dir"
}

$artifacts = @($installers + $msiFiles + $zips)
foreach ($file in $artifacts) {
    if ($file.Length -le 0) {
        throw "产物为空：$($file.Name)"
    }
    if (-not $file.Name.Contains($Version)) {
        throw "产物文件名不含版本号 ${Version}：$($file.Name)"
    }
}

# 便携 zip 必须包含主程序和说明文件。
Add-Type -AssemblyName System.IO.Compression.FileSystem
foreach ($zipFile in $zips) {
    $archive = [System.IO.Compression.ZipFile]::OpenRead($zipFile.FullName)
    try {
        $entries = @($archive.Entries | ForEach-Object { $_.FullName })
        if ($entries -notcontains "QuickShell.exe") {
            throw "$($zipFile.Name) 缺少 QuickShell.exe"
        }
        if ($entries -notcontains "便携版说明.txt") {
            throw "$($zipFile.Name) 缺少 便携版说明.txt"
        }
    } finally {
        $archive.Dispose()
    }
}

$lines = @()
foreach ($file in ($artifacts | Sort-Object Name)) {
    $hash = (Get-FileHash -Path $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    $lines += "{0}  {1}" -f $hash, $file.Name
}

$sumsPath = Join-Path $dir "SHA256SUMS.txt"
Set-Content -Path $sumsPath -Value $lines -Encoding ASCII

Write-Host "产物校验通过："
foreach ($file in ($artifacts | Sort-Object Name)) {
    Write-Host ("  {0}  ({1:N1} MB)" -f $file.Name, ($file.Length / 1MB))
}
Write-Host "SHA256 已写入 $sumsPath"
