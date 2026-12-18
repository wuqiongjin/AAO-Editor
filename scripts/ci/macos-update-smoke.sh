#!/usr/bin/env bash
# macOS 无商业签名 DMG 更新冒烟包装脚本（调用 macos-update-smoke.mjs）
set -euo pipefail
node scripts/ci/macos-update-smoke.mjs
