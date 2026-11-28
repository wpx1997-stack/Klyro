# QuickShell 内存采集
#
# 在应用打开并稳定运行后执行：
#   powershell -ExecutionPolicy Bypass -File tools/perf/memory.ps1
# 指定进程名（默认 QuickShell）：
#   powershell -ExecutionPolicy Bypass -File tools/perf/memory.ps1 -ProcessName quickshell
#
# 输出主进程、WebView2 渲染/GPU 子进程及合计工作集（MB）；口径为工作集
# （WorkingSet64），不是私有字节。任务管理器「内存」列与此口径接近但不完全相同。

param([string]$ProcessName = "QuickShell")

$ErrorActionPreference = "Stop"
$toMb = { param($bytes) if ($null -eq $bytes) { 0 } else { [math]::Round($bytes / 1MB, 1) } }

$mainProcesses = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue)
if ($mainProcesses.Count -eq 0) {
    Write-Error "未找到进程 $ProcessName"
    exit 1
}

$webviewProcesses = @(
    Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like "*com.quickshell.desktop*EBWebView*" }
)

$mainWorkingSet = 0
foreach ($process in $mainProcesses) {
    $mainWorkingSet += $process.WorkingSet64
}

$webviewWorkingSet = 0
$webviewCount = 0
foreach ($process in $webviewProcesses) {
    $instance = Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue
    if ($null -ne $instance) {
        $webviewWorkingSet += $instance.WorkingSet64
        $webviewCount += 1
    }
}

[ordered]@{
    process = $ProcessName
    mainProcesses = $mainProcesses.Count
    mainProcessMb = & $toMb $mainWorkingSet
    webviewProcesses = $webviewCount
    webviewMb = & $toMb $webviewWorkingSet
    totalMb = & $toMb ($mainWorkingSet + $webviewWorkingSet)
    measuredAt = (Get-Date).ToString("o")
} | ConvertTo-Json
