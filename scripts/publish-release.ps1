# 可重复执行的 Klyro 发布流程。
#
# 前置：版本号已在 package.json、package-lock.json、src-tauri/tauri.conf.json、
#       src-tauri/Cargo.toml、Cargo.lock 中统一，且当前分支工作区干净。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts/publish-release.ps1
#   powershell -ExecutionPolicy Bypass -File scripts/publish-release.ps1 -SkipPackage
#
# 令牌：
#   GitHub 优先读用户环境变量 QS_GH_TOKEN，否则回退到 git credential。
#   Gitee 优先读 QS_GITEE_TOKEN（API 只接受个人访问令牌，git 密码不可用）。

param(
    [string]$ExpectedVersion = "",
    [switch]$SkipPackage,
    [switch]$SkipPush,
    [switch]$SkipRelease,
    [string]$Branch = "master"
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $root

function Step([string]$label) {
    Write-Host ""
    Write-Host "==> $label" -ForegroundColor Cyan
}

function Get-GitCredential([string]$hostName) {
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = "git"
        $psi.Arguments = "credential fill"
        $psi.RedirectStandardInput = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $proc = [System.Diagnostics.Process]::Start($psi)
        $proc.StandardInput.Write("protocol=https`r`nhost=$hostName`r`n`r`n")
        $proc.StandardInput.Close()
        $text = $proc.StandardOutput.ReadToEnd()
        $proc.WaitForExit()
        $lines = $text -split "`r?`n"
        $pass = ($lines | Where-Object { $_ -like "password=*" }) -replace "^password=", ""
        return ($pass | Select-Object -First 1)
    } catch {
        return $null
    }
}

function Get-Token([string]$envName, [string]$hostName) {
    $token = [Environment]::GetEnvironmentVariable($envName)
    if (-not $token) { $token = [Environment]::GetEnvironmentVariable($envName, "User") }
    if (-not $token) { $token = Get-GitCredential $hostName }
    return $token
}

function Get-ReleaseNotes([string]$version, [string]$tag) {
    $previous = git describe --tags --abbrev=0 "$tag^" 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $previous) {
        $commits = git log --pretty=format:"- %s" -20
    } else {
        $commits = git log --pretty=format:"- %s" "$previous..HEAD"
    }
    if (-not $commits) { $commits = "- 版本 $version" }
    $lines = @(
        "## 变更",
        "",
        ($commits -join "`n"),
        "",
        "## 安装",
        "",
        "Windows x64，未签名；首次运行可能出现 SmartScreen 提示。附件含安装包、MSI、便携 zip 与 SHA256 校验文件。"
    )
    return ($lines -join "`n")
}

function Publish-GitHub([string]$version, [string]$tag, [string[]]$assetPaths, [string]$notes) {
    $repo = "wpx1997-stack/Klyro"
    $token = Get-Token "QS_GH_TOKEN" "github.com"
    if (-not $token) { throw "缺少 GitHub 令牌，请设置用户环境变量 QS_GH_TOKEN" }
    $headers = @{
        Authorization = "token $token"
        "User-Agent" = "Klyro-Release"
        Accept = "application/vnd.github+json"
    }
    $release = $null
    try {
        $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/tags/$tag" -Headers $headers
    } catch {
        $payload = @{
            tag_name = $tag
            name = "Klyro $version"
            body = $notes
            draft = $false
            prerelease = $false
        } | ConvertTo-Json -Depth 4
        $release = Invoke-RestMethod -Method Post -Uri "https://api.github.com/repos/$repo/releases" -Headers $headers -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($payload))
        Write-Output "GITHUB_RELEASE_CREATED $($release.id)"
    }

    $existing = @{}
    foreach ($item in $release.assets) { $existing[$item.name] = $true }

    Add-Type -AssemblyName System.Net.Http
    $client = New-Object System.Net.Http.HttpClient
    $client.Timeout = [TimeSpan]::FromMinutes(10)
    $client.DefaultRequestHeaders.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue("token", $token)
    $client.DefaultRequestHeaders.UserAgent.ParseAdd("Klyro-Release")
    $client.DefaultRequestHeaders.Accept.ParseAdd("application/vnd.github+json")
    foreach ($path in $assetPaths) {
        $full = (Resolve-Path $path).Path
        $name = [IO.Path]::GetFileName($full)
        if ($existing.ContainsKey($name)) {
            Write-Output "GITHUB_SKIP $name"
            continue
        }
        $bytes = [IO.File]::ReadAllBytes($full)
        $content = New-Object System.Net.Http.ByteArrayContent(, $bytes)
        $content.Headers.ContentType = [System.Net.Http.Headers.MediaTypeHeaderValue]::Parse("application/octet-stream")
        $upload = "https://uploads.github.com/repos/$repo/releases/$($release.id)/assets?name=$([uri]::EscapeDataString($name))"
        $response = $client.PostAsync($upload, $content).Result
        $status = [int]$response.StatusCode
        if ($status -lt 200 -or $status -ge 300) { throw "GitHub 上传失败 $name ($status)" }
        Write-Output "GITHUB_UPLOADED $name"
    }
    Write-Output "GITHUB_RELEASE_URL $($release.html_url)"
}

function Publish-Gitee([string]$version, [string]$tag, [string[]]$assetPaths, [string]$notes) {
    $owner = "wangpengxiang"
    $repo = "Klyro"
    $token = Get-Token "QS_GITEE_TOKEN" "gitee.com"
    if (-not $token) { throw "缺少 Gitee 令牌，请设置用户环境变量 QS_GITEE_TOKEN" }

    $list = Invoke-RestMethod -Uri "https://gitee.com/api/v5/repos/$owner/$repo/releases?access_token=$token&page=1&per_page=50"
    $release = @($list) | Where-Object { $_.tag_name -eq $tag } | Select-Object -First 1
    if (-not $release) {
        $body = "access_token=$token" +
            "&tag_name=$tag" +
            "&name=" + [uri]::EscapeDataString("Klyro $version") +
            "&body=" + [uri]::EscapeDataString($notes) +
            "&target_commitish=$Branch" +
            "&prerelease=false"
        $release = Invoke-RestMethod -Method Post -Uri "https://gitee.com/api/v5/repos/$owner/$repo/releases" -ContentType "application/x-www-form-urlencoded; charset=utf-8" -Body $body
        Write-Output "GITEE_RELEASE_CREATED $($release.id)"
    }

    $existing = @{}
    foreach ($item in $release.assets) { $existing[$item.name] = $true }

    Add-Type -AssemblyName System.Net.Http
    $client = New-Object System.Net.Http.HttpClient
    $client.Timeout = [TimeSpan]::FromMinutes(10)
    foreach ($path in $assetPaths) {
        $full = (Resolve-Path $path).Path
        $name = [IO.Path]::GetFileName($full)
        if ($existing.ContainsKey($name)) {
            Write-Output "GITEE_SKIP $name"
            continue
        }
        $bytes = [IO.File]::ReadAllBytes($full)
        $multipart = New-Object System.Net.Http.MultipartFormDataContent
        $content = New-Object System.Net.Http.ByteArrayContent(, $bytes)
        $content.Headers.ContentType = [System.Net.Http.Headers.MediaTypeHeaderValue]::Parse("application/octet-stream")
        $multipart.Add($content, "file", $name)
        $url = "https://gitee.com/api/v5/repos/$owner/$repo/releases/$($release.id)/attach_files?access_token=$token"
        $response = $client.PostAsync($url, $multipart).Result
        $status = [int]$response.StatusCode
        if ($status -lt 200 -or $status -ge 300) { throw "Gitee 上传失败 $name ($status)" }
        Write-Output "GITEE_UPLOADED $name"
    }
    Write-Output "GITEE_RELEASE_URL https://gitee.com/$owner/$repo/releases/tag/$tag"
}

$config = Get-Content "src-tauri/tauri.conf.json" -Raw | ConvertFrom-Json
$version = $config.version
if (-not $version) { throw "src-tauri/tauri.conf.json 缺少 version" }
if ($ExpectedVersion -and $ExpectedVersion -ne $version) {
    throw "版本不一致：清单为 $version，期望 $ExpectedVersion"
}
$tag = "v$version"

Step "校验版本一致性"
node scripts/check-versions.mjs
if ($LASTEXITCODE -ne 0) { throw "版本校验失败" }

Step "校验分支与工作区"
$current = (git rev-parse --abbrev-ref HEAD).Trim()
if ($current -ne $Branch) { throw "当前分支为 $current，期望 $Branch；请先合并到 $Branch" }
$dirty = git status --porcelain --untracked-files=no
if ($dirty) { throw "存在未提交改动，请先提交：`n$dirty" }

$assets = @(
    "release\$version\Klyro_${version}_x64-setup.exe",
    "release\$version\Klyro_${version}_x64_zh-CN.msi",
    "release\$version\Klyro_${version}_x64_en-US.msi",
    "release\$version\Klyro_${version}_portable_x64.zip",
    "release\$version\SHA256SUMS.txt"
)

if (-not $SkipPackage) {
    Step "构建发布产物"
    & powershell -ExecutionPolicy Bypass -File "scripts/package-windows.ps1"
    if ($LASTEXITCODE -ne 0) { throw "打包失败" }
}

Step "校验产物"
foreach ($asset in $assets) {
    if (-not (Test-Path $asset)) { throw "缺少产物 $asset" }
}

Step "校验标签"
$existingTag = git rev-parse -q --verify "refs/tags/$tag" 2>$null
if ($LASTEXITCODE -eq 0 -and $existingTag) {
    $tagCommit = (git rev-list -n 1 $tag).Trim()
    $head = (git rev-parse HEAD).Trim()
    if ($tagCommit -ne $head) { throw "标签 $tag 指向 $tagCommit，HEAD 为 $head" }
    Write-Host "标签 $tag 已存在且指向 HEAD"
} else {
    git tag -a $tag -m "Klyro $version (Windows x64, unsigned)"
    if ($LASTEXITCODE -ne 0) { throw "创建标签失败" }
    Write-Host "已创建标签 $tag"
}

if (-not $SkipPush) {
    foreach ($remote in @("origin", "github")) {
        Step "推送到 $remote"
        git push $remote $Branch
        if ($LASTEXITCODE -ne 0) { throw "推送分支到 $remote 失败" }
        git push $remote $tag
        if ($LASTEXITCODE -ne 0) { throw "推送标签到 $remote 失败" }
    }
}

if (-not $SkipRelease) {
    $notes = Get-ReleaseNotes $version $tag
    $failures = @()
    Step "发布 GitHub Release"
    try {
        Publish-GitHub $version $tag $assets $notes
    } catch {
        $failures += "GitHub: $($_.Exception.Message)"
        Write-Warning $failures[-1]
    }
    Step "发布 Gitee Release"
    try {
        Publish-Gitee $version $tag $assets $notes
    } catch {
        $failures += "Gitee: $($_.Exception.Message)"
        Write-Warning $failures[-1]
    }
    if ($failures.Count -gt 0) { throw ($failures -join "；") }
}

Write-Host ""
Write-Host "发布完成：$tag" -ForegroundColor Green
