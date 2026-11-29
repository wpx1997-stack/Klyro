# 生成 Klyro Windows 分发产物。
#
# 产物（release/<version>/）：
#   Klyro_<version>_x64-setup.exe   NSIS，当前用户安装，不触发 UAC
#   Klyro_<version>_x64_<lang>.msi  MSI，按机器安装，需要管理员
#   Klyro_<version>_portable_x64.zip 免安装 zip（仍依赖系统 WebView2）
#   SHA256SUMS.txt
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts/package-windows.ps1
#   powershell -ExecutionPolicy Bypass -File scripts/package-windows.ps1 -SkipGates
#
# -SkipGates 只跳过测试/检查，版本校验、构建和产物校验始终执行
# （构建过程本身仍会运行前端 tsc、样式检查与 vite build）。

param(
    [switch]$SkipGates,
    [string]$OutputDir = ""
)

$ErrorActionPreference = "Stop"

$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Push-Location $root
try {
    function Invoke-Step {
        param(
            [string]$Label,
            [scriptblock]$Action
        )
        Write-Host ""
        Write-Host "==> $Label" -ForegroundColor Cyan
        & $Action
        if ($LASTEXITCODE -ne 0) {
            throw "$Label 失败（exit $LASTEXITCODE）"
        }
    }

    $tauriConfig = Get-Content -Path "src-tauri/tauri.conf.json" -Raw | ConvertFrom-Json
    $version = $tauriConfig.version
    $product = $tauriConfig.productName
    if (-not $version) {
        throw "src-tauri/tauri.conf.json 缺少 version"
    }

    if (-not $OutputDir) {
        $OutputDir = "release/$version"
    }
    if ([System.IO.Path]::IsPathRooted($OutputDir)) {
        $outDir = $OutputDir
    } else {
        $outDir = Join-Path $root $OutputDir
    }

    Invoke-Step "校验版本一致性" { node scripts/check-versions.mjs }

    if (-not $SkipGates) {
        Invoke-Step "前端测试" { npm test }
        Invoke-Step "前端类型检查" { npx tsc --noEmit }
        Invoke-Step "样式约束检查" { npm run check:styles }
        Invoke-Step "Rust 格式检查" { cargo fmt --all -- --check }
        Invoke-Step "Rust clippy" { cargo clippy --workspace --all-targets -- -D warnings }
        Invoke-Step "Rust 测试" { cargo test --workspace }
    } else {
        Write-Host "已跳过测试门禁（-SkipGates）" -ForegroundColor Yellow
    }

    Invoke-Step "构建安装包（NSIS + MSI）" { npm run tauri build }

    New-Item -ItemType Directory -Force -Path $outDir | Out-Null
    # 清掉上一轮产物，避免历史版本混入校验和。
    Get-ChildItem -Path $outDir -File -ErrorAction SilentlyContinue |
        Where-Object {
            $_.Name -like "*-setup.exe" -or
            $_.Extension -in ".msi", ".zip" -or
            $_.Name -eq "SHA256SUMS.txt"
        } |
        Remove-Item -Force

    $bundleRoot = Join-Path $root "target/release/bundle"
    $nsisDir = Join-Path $bundleRoot "nsis"
    $msiDir = Join-Path $bundleRoot "msi"

    # only current-version x64 installers; bundle dirs may hold older builds
    $nsisFiles = @(Get-ChildItem -Path $nsisDir -File -Filter "*.exe" -ErrorAction SilentlyContinue | Where-Object { $_.Name.Contains($version) -and $_.Name.Contains("x64") -and $_.Name.StartsWith("${product}_") })
    if ($nsisFiles.Count -eq 0) {
        throw "未找到 NSIS 安装包：$nsisDir"
    }
    foreach ($file in $nsisFiles) {
        Copy-Item -Path $file.FullName -Destination (Join-Path $outDir $file.Name) -Force
    }

    $msiFiles = @(Get-ChildItem -Path $msiDir -File -Filter "*.msi" -ErrorAction SilentlyContinue | Where-Object { $_.Name.Contains($version) -and $_.Name.Contains("x64") -and $_.Name.StartsWith("${product}_") })
    if ($msiFiles.Count -eq 0) {
        throw "未找到 MSI 安装包：$msiDir"
    }
    foreach ($file in $msiFiles) {
        Copy-Item -Path $file.FullName -Destination (Join-Path $outDir $file.Name) -Force
    }

    $exe = Join-Path $root "target/release/klyro.exe"
    if (-not (Test-Path -Path $exe -PathType Leaf)) {
        throw "未找到主程序：$exe"
    }

    $readmePath = Join-Path $outDir "便携版说明.txt"
    $readmeLines = @(
        "Klyro $version 便携版",
        "==============================",
        "",
        "- 免安装：解压后直接运行 Klyro.exe。",
        "- 依赖系统 WebView2 运行时（Windows 10/11 通常已预装；缺失时请安装",
        "  Microsoft Edge WebView2 Runtime）。",
        "- 数据目录与安装版相同：%APPDATA%\com.klyro.desktop",
        "  （会话、分组、设置与应用日志都写在这里，不是无痕运行）。",
        "- 首次启动会从旧 QuickShell 数据目录迁移会话与 known_hosts；",
        "  已保存的密码不会迁移，需要重新输入。",
        "- 本版本不包含自动更新，升级时请替换整个文件夹。",
        "- 本版本未做代码签名，Windows SmartScreen 可能提示「未知发布者」；",
        "  请核对 SHA256SUMS.txt 后选择「仍要运行」。",
        "- 便携版不写注册表、不创建快捷方式；删除本文件夹即可卸载，",
        "  用户数据需自行删除上述数据目录。"
    )
    Set-Content -Path $readmePath -Value $readmeLines -Encoding UTF8

    $zipPath = Join-Path $outDir ("Klyro_" + $version + "_portable_x64.zip")
    $staging = Join-Path ([System.IO.Path]::GetTempPath()) ("klyro-portable-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $staging | Out-Null
    try {
        Copy-Item -Path $exe -Destination (Join-Path $staging "Klyro.exe")
        Copy-Item -Path $readmePath -Destination (Join-Path $staging "便携版说明.txt")
        Compress-Archive -Path (Join-Path $staging "*") -DestinationPath $zipPath -Force
    } finally {
        Remove-Item -Recurse -Force $staging -ErrorAction SilentlyContinue
    }

    & (Join-Path $PSScriptRoot "verify-artifacts.ps1") -Version $version -Directory $outDir

    Write-Host ""
    Write-Host "分发产物（$outDir）：" -ForegroundColor Green
    $artifacts = @(Get-ChildItem -Path $outDir -File | Where-Object { $_.Extension -in ".exe", ".msi", ".zip" } | Sort-Object Name)
    foreach ($file in $artifacts) {
        Write-Host ("  {0}  ({1:N1} MB)" -f $file.Name, ($file.Length / 1MB))
    }
    $total = ($artifacts | Measure-Object -Property Length -Sum).Sum
    Write-Host ("总大小：{0:N1} MB" -f ($total / 1MB))
} finally {
    Pop-Location
}
