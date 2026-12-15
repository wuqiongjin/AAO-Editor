# 103 · macOS 桌面版动态预览卡顿调查与治理

Type: bug
Status: claimed（2026-12-15 建票，进入阶段 1：GitHub Actions `macos-latest` 真实 Electron 诊断采集）
Blocked by: none
Related: [80](./80-动态预览清晰度与播放流畅度整改.md)、[88](./88-动态预览播放卡顿与掉帧收口.md)、[89](./89-合并后动态预览播放卡顿回退.md)

## 来源与症状

- **来源**：用户 2026-12-15 反馈，**macOS 桌面版（Electron）**下动态预览播放非常卡顿。
- **环境边界**：Windows 桌面版动态预览表现流畅、无卡顿；维护者本地无真实 macOS 机器，无法直接本机复现。
- **硬约束**：
  1. 先通过 **GitHub Actions `macos-latest`** 采集真实 macOS Electron 诊断数据并分析根因，再决定改法，不盲改；
  2. 后续修复必须确保**不影响既有功能，不劣化 Windows 表现**（以 Windows 本机同探针基线与现有单测/静态锁测为准）；
  3. GitHub Actions 产出的分析数据通过 Artifacts 上传下载，且设置自动清理周期（`retention-days`）。
- **测试谱面**：社区谱面 ID `150030`（*Retribution ~ Cycle of Redemption ~*，高频 SP 曲线滑条 + 多段 BPM，有一定持续压力）。

## 诊断方案（阶段 1：先拿证据，不动业务渲染）

1. **脚本**：新增 `scripts/diag-sim-electron-perf.mjs`（独立探针脚本，**不修改 `src/` 热路径**）：
   - 通过 Playwright `_electron.launch()` 启动构建产物 `dist/`（隔离临时 `userData`，不碰本机用户目录）；
   - 加载 `150030`（默认 `--post-id=150030` 实时拉取谱面 + **真实 MP3 音频 + 封面**；也支持 `--chart=<file>` / `--audio=<file>` 或 `--synthetic` 极端高压 SP 谱 + 44.1kHz 合成 WAV），自动分析谱面滑条连接密度与音符密度，选取代表性高密窗口并等待 BGM `decodeAudioData` 完成；
   - 通过 CDP（`Tracing.start` + `Emulation.setDeviceMetricsOverride`）与渲染进程无侵入包装，采集：
     - **系统、GPU 与音频状态**：`process.platform/arch`、Electron/Chrome 版本、WebGL2 可用性与 `UNMASKED_RENDERER_WEBGL`、是否触发 `simBandGpu` 静默回退 CPU、`gpu` 特性状态、`AudioContext` 时钟推进量（`audioClockDeltaSec`）与实际调度键音节点数（`audioNodesStarted`）；若无头 CI 宿主机无音频输出设备导致 `AudioContext` 停转，显式记账 `audioClockStalledOnHeadless` 并自动切无音频完成渲染采集；
     - **A/B 消融对照**（规避 CI 虚拟 GPU 绝对 FPS 失真，直接看各层占比与相对变化）：
       1. `baseline-dpr2`（`1440×900 @ DPR=2`，物理 `2880×1800` 级舞台，**带真实音频**，模拟 MacBook Retina 2× 完整负载）；
       2. `baseline-dpr1`（`1440×900 @ DPR=1`，对照 Retina 像素面积倍数影响）；
       3. `no-bands-dpr2`（跳过带体 WebGL2 跨上下文 `drawImage` / CPU 回退，隔离带体成本）；
       4. `cpu-bands-dpr2`（强制回退 CPU `drawSimBandRaster`，对比 GPU vs CPU 带体在 macOS 上的优劣）；
       5. `low-smooth-dpr2`（将 `imageSmoothingQuality='high'` 降为 `'low'`，隔离重采样滤波成本）；
       6. `no-audio-dpr2`（剥离音频切合成时钟，隔离 CoreAudio / `AudioEngine` / `getVisualSeconds` 成本）；
     - **逐帧与 CDP Trace 汇总**：rAF 帧间隔（avg / p50 / p95 / p99 / max / `>20ms` / `>33ms` / `>50ms` 占比）、`longtask`、主线程 `CanvasRenderingContext2D` / `WebGL2RenderingContext` API 耗时与调用计数拆解（尤其是 `drawImage(webglCanvas)` vs `drawImage(bitmap/img)` vs `putImageData`）、以及 CDP Trace 聚合热点（`DoEndRasterCHROMIUM::Flush`、`CommandBufferService`、`PutChanged`、`MemoryPressureListener`、`LocalFrameView::layout` 等），另附 gzip 原始 trace 与关键帧截图确认画面正常。
2. **Workflow**：复用既有 `.github/workflows/build-artifacts.yml` 的 `build-macos` job（不新增 workflow 文件、无需先合入 `main`；推送诊断分支后直接在 Actions 选该分支 + `platform: macos` 手动触发），诊断产物 `aao-editor-macos-sim-perf` 设 `retention-days: 5` 自动清理；定位并修完后合入 `main` 前移除分支上的临时诊断步骤。
3. **验证顺序**：先在 Windows 本机跑通脚本并留存 Windows 基线，确认 0 异常后再推送到 GitHub Actions `macos-latest` 采集 macOS 数据。

## 待验证假设（待 macOS 数据裁决）

- **H1**：macOS Metal / ANGLE 环境下 `simBandGpu` 触发了 `failIfMajorPerformanceCaveat` 或上下文异常，静默回退到 CPU `drawSimBandRaster`（Retina 2× 下 `0.5×` 仍为全屏 1× 逐像素光栅 + `putImageData`）；
- **H2**：`simBandGpu` 走 WebGL2 成功，但 `premultipliedAlpha: false` 的 WebGL2 画布在 macOS Metal / Skia 跨上下文 `ctx.drawImage(webglCanvas)` 存在同步阻塞或回读（类似票 88 RC2 在 D3D11 上的现象）；
- **H3**：macOS Retina `DPR=2`（`2880×1800` ~ `3456×2234`）下物理像素面积达 Windows 1080p 的 `2.5–3.7×`，导致主画布填充 / Overdraw / 显存压力，或 `prepareSimRendering` 全屏预热 `2560` 上限漏盖 Retina 宽屏；
- **H4**：macOS 下 `CanvasRenderingContext2D` 绘制 `ImageBitmap` 图集 / `imageSmoothingQuality = 'high'` / 音频时钟存在非预期热点。

## 锁测与防回退边界

- **阶段 1（本轮）**：不改 `src/` 业务渲染代码；全量 `npm test` 与 `npx tsc -b` 保持全绿（含 `ReleasePipeline.test.ts` 与 `PreviewPerfInvariants.test.ts`）。
- **阶段 2（定位根因后补齐）**：针对实证根因补齐单元/静态锁测，并在 Windows 本机与 macOS CI 双端对照验证「macOS 明显改善、Windows 零回退」。

## Comments

- **2026-12-15**：建票（经用户确认卡顿反馈来自 macOS 桌面版 Electron，非 iOS）；落地 `scripts/diag-sim-electron-perf.mjs`，并直接复用既有 `.github/workflows/build-artifacts.yml` 的 `build-macos` job 挂载诊断步骤（不新增 workflow、无需合入 `main` 即可按分支触发，Artifact `retention-days: 5`）。
- **2026-12-15 · Windows 本机探针基线自测（升级版：真实音频 + 极端高压合成谱）**（Intel UHD 770 · Electron 38.8.6 / Chrome 140 · ANGLE D3D11 · 2,576 可见音符 / 168 滑条 14,504 连接点，4s 爆发窗 297 命中 = 74.3 击/秒 + 1,668 滑条点，配 44.1kHz PCM WAV 5.5MB 真实 BGM，逻辑 `1440×900`）：
  - `baseline-dpr2`（物理 `2604×1464`，带真实 WAV 音频）：`60.0 fps`（`avg 16.67ms`、`p95 16.7ms`、`max 16.8ms`、`>20ms = 0`、`longTasks = 0`、`audioNodes = 195`、`audioDt = 4.08s`）；
  - `baseline-dpr1`（`1302×732`）/ `no-bands-dpr2` / `low-smooth-dpr2`：均稳定 `60.0 fps`（`max 16.8ms`）；
  - `cpu-bands-dpr2`（`2604×1464` 强制 CPU 光栅）：开始出现掉帧（`59.02 fps`、`max 33.4ms`、`>20ms = 4`、`>33ms = 2`），证明压力量级已能有效拉开 GPU 与 CPU 路径差距；
  - `no-audio-dpr2`（剥离 BGM 对照）：完整跑通并保留键音节点对照；
  - 静态锁测 `PreviewPerfInvariants.test.ts` + `ReleasePipeline.test.ts` 31/31 全绿；
  - **下一步**：推送分支并在 GitHub Actions 手动运行 `macOS Dynamic Preview Perf Diagnostic`（默认 `post_id=150030`，自动拉取真实谱面 + 真实 MP3 音频 + 真实封面），下载 Artifact 回来分析 macOS 真实数据。
