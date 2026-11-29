# 分支与发版流程

1.0 进入维护期、2.0 并行开发时使用这套流程。产品说明见 [README](../README.md)，环境与构建见 [开发指南](DEVELOPMENT.md)。

## 分支模型

| 分支 | 角色 | 允许的提交 | 版本号 |
| --- | --- | --- | --- |
| `master` | 2.0 主线（默认分支） | 功能、重构、架构调整 | `2.x` |
| `release/1.0` | 1.0 维护线 | 只接受 `fix` / `docs` / `chore` | `1.0.x` |
| `feat/*`、`fix/*` | 临时分支，从对应基线切出 | 任意 | — |

不设 `develop` 分支：两条长期分支已经能隔离发布节奏，再加一层只会增加合并成本。

## 远端

| 远端 | 地址 | 角色 |
| --- | --- | --- |
| `origin` | `gitee.com/wangpengxiang/Klyro` | 主库，日常推送与 CI |
| `github` | `github.com/wpx1997-stack/Klyro` | 国际镜像，分支与标签保持一致 |

- 代码只有一个写入点：本地仓库。不要在 Gitee 或 GitHub 的网页端直接改文件、合并 PR，否则两个远端会分叉。
- 每次推送都补推镜像：长期分支与标签推两边，临时分支只推 Gitee。标签同步用 `git push github <branch> --follow-tags`。
- GitHub 首次推送用 HTTPS + PAT（Settings → Developer settings → Personal access tokens，`repo` 权限）；本机没有 SSH 密钥。
- GitHub 的默认分支与保护规则要与 Gitee 对齐。

## 日常开发（2.0）

```powershell
git switch master
git pull
git switch -c feat/agent-runner
# 开发、提交、推送
git push -u origin feat/agent-runner
```

功能分支合并回 `master`，通过 PR 或本地合并都行，合并前跑完整质量门禁（见 [开发指南](DEVELOPMENT.md#质量门禁)）。

## 1.0 缺陷修复

```powershell
git switch release/1.0
git pull
git switch -c fix/terminal-resize
# 修复、提交、推送
git push -u origin fix/terminal-resize
```

修复合并回 `release/1.0` 后，**不需要**再手工在 `master` 写一遍，按下面的“回传”处理。

## 回传：1.0 的修复要回到主线

```powershell
git switch master
git merge release/1.0
```

冲突处理规则：

- 三处版本号（`package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json`）与 `Cargo.lock` **保留 `master` 的 2.x 版本**。
- 合并后执行 `node scripts/check-versions.mjs`，必须输出 `versions ok`。
- 其他文件按语义合并，不要整段取一边。

## 版本号与标签

- 版本以 `src-tauri/tauri.conf.json` 为准，三处 manifest 必须一致；`Cargo.lock` 中 `klyro` 的版本同步更新。
- 标签统一 `v` 前缀：`v1.0.2`、`v2.0.0-alpha.1`、`v2.0.0`。
- 1.0.x 只递增补丁位；2.0 预发布用 `-alpha.N` / `-beta.N`。

## 发布 1.0.x

```powershell
git switch release/1.0
# 修改三处版本号与 Cargo.lock
node scripts/check-versions.mjs
powershell -ExecutionPolicy Bypass -File scripts/package-windows.ps1

git commit -am "chore(release): v1.0.2"
git tag v1.0.2
git push origin release/1.0 --follow-tags
git push github release/1.0 --follow-tags
```

然后在 Gitee Releases 用该标签发布，附件取自 `release/<version>/`：

- `Klyro_<version>_x64-setup.exe`
- `Klyro_<version>_x64_zh-CN.msi`、`Klyro_<version>_x64_en-US.msi`
- `Klyro_<version>_portable_x64.zip`
- `SHA256SUMS.txt`

发布说明写清楚修复项即可，不需要罗列重构细节。

## 发布 2.0

预发布阶段直接打标签，让 Agent 能力尽早可安装：

```powershell
git switch master
node scripts/check-versions.mjs
git tag v2.0.0-alpha.1
git push origin master --follow-tags
git push github master --follow-tags
```

`alpha` 可以只出便携包；进入 `beta` 后补齐 NSIS 与 MSI。正式版按 1.0.x 的完整产物发布。

## 开发期数据隔离

2.0 会改动 SQLite schema，而迁移是单向的。如果 2.0 开发构建与 1.0 共用 identifier `com.klyro.desktop`，在开发机跑一次就会升级 1.0 的库，回退后可能打不开。

因此 2.0 开发期统一用独立配置启动：

```powershell
npm run dev:2.0
```

该命令通过 `src-tauri/tauri.dev.conf.json` 覆盖 identifier 为 `com.klyro.desktop.dev`、产品名为 `Klyro Dev`，数据落在独立的 `%APPDATA%\com.klyro.desktop.dev`，与已安装的 1.0 互不影响。正式打包仍然使用 `tauri.conf.json`，发布前不要把这套覆盖带进产物。

注意：首次以 dev 身份启动时，迁移逻辑会把旧 QuickShell 目录的数据导入 dev 配置；这是预期行为，只是方便调试，不影响 1.0 的数据。

## CI

`.workflow/ci.yml` 在 `master` 与 `release/1.0` 的 push / PR 上跑前端门禁；Windows 打包为手动触发。新增长期分支时要同步更新该文件的 `branches` 列表。

## 建议的分支保护

- `master`、`release/1.0` 禁止直接强推。
- `release/1.0` 只允许 `fix` / `docs` / `chore` 类型的合并。
- 所有标签只打在长期分支上，不在临时分支打标签。
