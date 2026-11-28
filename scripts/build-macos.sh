#!/usr/bin/env bash
# QuickShell macOS 构建脚本。仅在 macOS 上运行；1.0.0 只构建 Apple Silicon。
#
# 未签名构建（默认）：
#   ./scripts/build-macos.sh
#
# 签名 + 公证（证书与 Apple ID 就绪后通过环境变量注入，切勿提交到仓库）：
#   export APPLE_CERTIFICATE=...            # .p12 的 base64
#   export APPLE_CERTIFICATE_PASSWORD=...
#   export APPLE_SIGNING_IDENTITY="Developer ID Application: ..."
#   export APPLE_ID=... APPLE_PASSWORD=... APPLE_TEAM_ID=...
#   ./scripts/build-macos.sh
#
# 产物：
#   target/aarch64-apple-darwin/release/bundle/macos/QuickShell.app
#   target/aarch64-apple-darwin/release/bundle/dmg/QuickShell_<version>.dmg
# 未签名产物首次打开需在“系统设置 → 隐私与安全性”中允许，或右键“打开”；
# 未实机验收前不得在文档中声明 macOS 已支持。
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "此脚本必须在 macOS 上运行" >&2
  exit 1
fi

node scripts/check-versions.mjs
npm ci
npm run tauri build -- --target aarch64-apple-darwin

echo "构建完成：target/aarch64-apple-darwin/release/bundle/"
