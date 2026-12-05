---
name: klyro-release
description: 发布 Klyro 新版本，覆盖版本号统一、测试门禁、Windows 打包、合并 master、打 tag、推送 Gitee 与 GitHub、创建双端 Release 并上传安装包。当用户要求发版本、发布 release、推送新版本时使用。不要用于普通提交或仅推送代码。
---

# Klyro 发布流程

按顺序执行，每步失败即停止，不要跳步或回滚已推送的 tag。

## 先确认三件事

1. 版本号：新增功能升次版本（1.1.0 → 1.2.0），修复升补丁。
2. 分支与远端：默认合并 `master` 并推 `origin`（Gitee）和 `github`。
3. 是否构建安装包：默认构建 NSIS/MSI/便携 zip。

## 步骤

1. 统一版本号（`src-tauri/tauri.conf.json` 是事实源，五处必须一致）：
   `package.json`、`package-lock.json`（根两处）、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、根 `Cargo.lock` 的 `klyro` 包。
   然后运行 `node scripts/check-versions.mjs`。

2. 执行 `cargo fmt --all`。发布脚本会跑 `cargo fmt --check`，未格式化会中断。

3. 分开提交：
   - 功能提交，例如 `feat(monitor): ...`
   - 版本提交 `chore(release): bump version to X.Y.Z`

4. 合并并打标签（tag 必须指向发布提交）：
   ```
   git checkout master
   git merge --ff-only <feature-branch>
   git tag -a vX.Y.Z -m "Klyro X.Y.Z (Windows x64, unsigned)"
   ```

5. 运行发布脚本（工作区必须干净，分支必须是 `master`）：
   ```
   powershell -ExecutionPolicy Bypass -File scripts/publish-release.ps1
   ```
   跳过重复打包用 `-SkipPackage`；只构建不推送用 `-SkipPush`；只推送不建 Release 用 `-SkipRelease`。
   脚本会完成：版本校验 → 打包 → 产物校验 → tag 校验 → 推送双远端 → 创建/复用 Release → 上传缺失附件。

6. 验证并回报：GitHub 与 Gitee Release 链接、5 个附件、SHA256。

## 令牌

- Gitee：用户环境变量 `QS_GITEE_TOKEN`（API 只认私人令牌，git 密码无效）。
- GitHub：`QS_GH_TOKEN`，未设置时回退 `git credential fill`。
- 不要把令牌写进仓库、脚本或命令参数。

## 已踩过的坑

- PowerShell 5 读取 LF 且无 BOM 的脚本时，here-string 可能报缺少终止符；脚本保持 UTF-8 BOM + CRLF，或避免 here-string。
- Gitee 没有按 tag 查询 Release 的可靠接口，会返回 200 但无 `id`；必须列出 releases 按 `tag_name` 匹配。
- PS5 `Invoke-RestMethod` 上传二进制可能 TLS 断连；上传统一用 .NET `HttpClient`。
- 嵌套 PowerShell 进程里 `git credential fill` 可能取不到凭据；令牌优先从环境变量读取。
- `release/` 已被 git 忽略，产物不会进仓库；不要手动提交。

## 禁止

- 不 force push，不跳过测试门禁，不手改 `release/` 下的产物。
- tag 冲突或已指向其他提交时不要强推，先查清 HEAD 与 tag 的关系。
