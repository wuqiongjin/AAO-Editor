# 20-macOS应用内更新缺包误判与无签名原地更新

Type: grilling
Status: resolved
Blocked by: —

**来源**：用户 2026-12-09 实机反馈：macOS 端下载更新时弹出红色 toast「校验失败，安装包可能不完整。」。

## 症状

1. macOS 已安装版点击下载更新后，直接弹出「校验失败，安装包可能不完整。」，即使多次重试或切换下载源（GitHub / CNB）也完全一致。
2. 实查已发布的 `v0.2.3` Release 与 `latest-mac.yml`，macOS 产物只有 `.dmg`（x64 / arm64）与 `.dmg.blockmap`，无 `.zip`。

## 根因

1. **打包产物缺少 `.zip`**：`package.json` 的 `build.mac.target` 仅配置了 `dmg`。`electron-updater` 的 `MacUpdater`（`Squirrel.Mac`）要求 `latest-mac.yml` 中存在 `.zip` 档案，否则在下载前直接抛 `ZIP file not provided: [{"url":...,"info":{"url":"...dmg","sha512":...}}]`（`ERR_UPDATER_ZIP_FILE_NOT_FOUND`）。
2. **报错分类正则过宽误判**：`src/app/updateFailure.ts` 原先用裸 `sha512` 匹配校验错误，正好命中上述错误详情 JSON 中的 `"sha512"` 字段名，把缺包（及 `code signature` / `not been signed` 等签名错误）全部归为 `checksum`，误导成「安装包可能不完整」。
3. **无商业签名下 `Squirrel.Mac` 的结构性限制**：按 ADR-0022 §6 / 票 19，本项目不引入商业 Apple Developer ID 签名（`identity: "-"` 为每次构建不同的 ad-hoc 签名）。`Squirrel.Mac` 在替换前强制要求稳定的商业代码签名校验，即使在 `package.json` 补上 `.zip` 产物，`Squirrel.Mac` 在无商业签名下仍无法完成原地替换。

## 定案（用户 2026-12-09 确认 · 方案 B）

1. **检查沿用现有源与 `latest-mac.yml`**：macOS 继续由 `electron-updater` `checkForUpdates()` 读写 GitHub / CNB 的 `latest-mac.yml`，保留既有「发现新版本」弹窗与发行说明渲染。
2. **下载改为应用内自拉 `.dmg` + Base64 `sha512` 校验**：
   - 绕开 `MacUpdater.downloadUpdate()`（`Squirrel.Mac`），从 `update-available` 事件的 `info.files` 中按架构筛选 `.dmg`（**不读顶层 `path`**，不改 `package.json` 的 `artifactName`；arm64 / Rosetta 优先匹配含 `arm64` 的 `.dmg`，x64 排除 `arm64`；相对 URL 拼当前 feed URL，兼容 GitHub 相对文件名与 CNB 完整 URL）。
   - 下载到独立缓存目录 `userData/pending-update/` 的 `.part` 临时文件，按 Base64 `sha512`（`crypto.createHash('sha512').digest('base64')`）与预期字节数校验通过后再原子改名为 `.dmg`。每次启动清理 `version <= currentVersion` 或非当前 `readyVersion` 的旧残留。
3. **安装改为「打开安装包并退出」**：
   - 就绪弹窗与「设置 → 关于」提示明确引导「拖入 `Applications` 替换旧版（工程与设置会自动保留），完成后重新打开即可」。
   - 点击「打开安装包并退出」后先 `await shell.openPath(dmgPath)` 交接系统 `DiskImageMounter`（返回空串视为成功；失败则报错、不退出），延迟 400ms 再 `app.quit()`，避免旧进程占用导致 Finder 报「项目正在使用」。
4. **CI 冒烟与截图实测**：在 `build-artifacts.yml` 提供手动触发的 macOS 更新冒烟检查，用本地 HTTP feed 喂真实构建的 `.dmg` 跑完检查 → 下载校验 → `openPath` 挂载退出，并用 `screencapture` 上传截图 artifact 验收。

## 实现落点

- `electron/update/macDmgUpdate.cjs`：macOS DMG 架构匹配（`pickMacDmgFile` / `isArm64Machine`）、feed URL 拼装、流式下载写入 `.part` + Base64 `sha512` 与 size 校验、启动缓存清理（含 0 字节无效 DMG）及 `openDmgAndQuit`。
- `electron/update/appUpdate.cjs`、`electron/main.cjs`：`darwin` 平台接管 `download()` 与 `install()`，持久化/恢复 `readyVersion` 并校验磁盘缓存存在性，暴露 `installMode: 'dmg'` 与仅限 `127.0.0.1` 的 `AAO_SMOKE_UPDATE_FEED`。
- `src/app/updateFailure.ts`、`src/app/appUpdateFeedback.ts`、`src/app/appUpdate.ts`、`src/app/AppUpdateHost.tsx`、`src/pages/settings/SettingsPage.tsx`、`src/i18n/messages/{zh-CN,en}.json`：修复错误分类误判（`missingPackage` / `signature` / `openInstaller`）与 macOS 就绪提示「打开安装包并退出」。
- `scripts/ci/macos-update-smoke.{mjs,sh}`、`.github/workflows/build-artifacts.yml`：补齐 macOS 更新冒烟与 `screencapture` 截图 artifact 上传。

## 锁测

1. `tests/unit/app/UpdateFailure.test.ts`：覆盖 `ZIP file not provided`（带 `"sha512"` JSON 元数据）→ `missingPackage`、签名错误 → `signature`、无法打开安装包 → `openInstaller`、真实 `checksum mismatch` → `checksum`。
2. `tests/platform/electron/MacDmgUpdate.test.ts`：覆盖 `pickMacDmgFile`（arm64 / Rosetta / x64）、`resolveFeedAssetUrl`（GitHub / CNB）、`downloadAndVerifyDmg`（进度、Base64 sha512 校验、校验失败删 `.part`）、`cleanupPendingUpdates`、`openDmgAndQuit`（成功先 openPath 再延迟退出；openPath 返回错误时不退出）。
3. `tests/platform/electron/AppUpdate.test.ts`：覆盖 `platform: 'darwin'` 下 `check → download → ready（持久化恢复 / 磁盘缺包失效）→ install` 全链及 `installMode: 'dmg'`。
4. `tests/dom/pages/SettingsPageAbout.test.tsx`：覆盖 `installMode: 'dmg'` 就绪弹窗（「安装新版本」/「打开安装包并退出」/ 拖入 Applications 说明）与关于页对应按钮及缺包/未签名/打开失败 toast。
5. 真机 / CI 冒烟（单测覆盖不到）：`scripts/ci/macos-update-smoke.sh` 在 `macos-latest` 对真实打包 `AAO Editor.app` 跑本地 feed 下载校验 + `shell.openPath` 挂载 DMG + `screencapture` 截图。

## Comments

### 2026-12-09 立案与首轮修复
- 确认 `v0.2.3` 实机报错「校验失败，安装包可能不完整」直接源于 `build.mac.target` 缺 `zip` + `updateFailure.ts` 裸匹配 `sha512`。
- 完成报错分类拆分与单测/DOM 测试补齐。

### 2026-12-09 定案方案 B，准备实现
- 用户确认采用方案 B（应用内按 `latest-mac.yml` 下载 `.dmg` + Base64 `sha512` 校验 + `shell.openPath` 打开后退出引导拖入 `Applications` 覆盖），同步修订 ADR-0021 并按 `/implement` 落地与追加 macOS CI 截图冒烟。

### 2026-12-10 GitHub Actions macOS 实机冒烟通过，收口验收
- 修正 mock feed 含空格文件名（`AAO Editor-0.2.3-arm64.dmg`）未 `decodeURIComponent` 的问题后，GitHub Actions `macos-latest` 真机冒烟完整跑通：检查 `latest-mac.yml` → 弹出新版弹窗 → 下载校验 118,795,261 字节 `.dmg`（确认无 `com.apple.quarantine`）→ 点击「Open Installer & Quit」后旧进程干净退出、`hdiutil info` 确认 DMG 已挂载且 Finder 窗口弹出。
- 截图（`01-offer-dialog.png` / `02-ready-dialog.png` / `03-dmg-mounted-desktop.png`）经用户复核确认合理，`build-artifacts.yml` 的 `update_smoke` 默认值按用户要求调为 `false`，本票收口 `resolved`。

## Answer

macOS 保持复用 `latest-mac.yml` 检查更新（GitHub / CNB 双源），绕开要求商业签名的 `Squirrel.Mac`，改为在应用内按架构下载 `.dmg` 到 `userData/pending-update/` 并校验 Base64 `sha512`（启动清理过期/0 字节残留），就绪后通过「打开安装包并退出」（`shell.openPath` 挂载后延迟 400ms 退出）引导用户拖入 `Applications` 覆盖；同时拆出 `missingPackage` / `signature` / `openInstaller` 错误分类消除「校验失败，安装包可能不完整」误报。已通过单测、DOM 锁测与 GitHub Actions `macos-latest` 打包真机截图验收。
