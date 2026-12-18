#!/usr/bin/env bash
# macOS 动态预览性能冒烟测试包装脚本（chart-preview 103）：
#   1. 采集宿主机软硬件信息（host-info.txt）；
#   2. 运行 scripts/verify/diag-sim-electron-perf.mjs 采集 Electron 动态预览性能与 CDP Trace；
#   3. 将摘要表写入 GITHUB_STEP_SUMMARY（即使探针失败也尽量输出已生成的报告，再按探针原退出码退出）。
set -euo pipefail

OUT_DIR="${AAO_SIM_PERF_OUT:-${RUNNER_TEMP:-/tmp}/aao-macos-sim-perf}"
mkdir -p "$OUT_DIR"

{
  echo "=== uname ==="
  uname -a || true
  echo "=== sw_vers ==="
  sw_vers 2>/dev/null || true
  echo "=== cpu ==="
  sysctl -n machdep.cpu.brand_string 2>/dev/null || true
  sysctl -n hw.ncpu hw.memsize 2>/dev/null || true
  echo "=== displays ==="
  system_profiler SPDisplaysDataType 2>/dev/null || true
  echo "=== audio ==="
  system_profiler SPAudioDataType 2>/dev/null || true
} > "${OUT_DIR}/host-info.txt"

set +e
node scripts/verify/diag-sim-electron-perf.mjs \
  --post-id=150030 \
  --duration=10 \
  --viewport=1440x900 \
  --with-trace \
  --save-raw-trace \
  --out="$OUT_DIR"
DIAG_RC=$?
set -e

node scripts/ci/macos-preview-perf-summary.mjs "$OUT_DIR" || true

exit "$DIAG_RC"
