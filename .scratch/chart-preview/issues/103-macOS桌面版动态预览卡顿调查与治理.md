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

1. **脚本**：新增 `scripts/verify/diag-sim-electron-perf.mjs`（独立探针脚本，**不修改 `src/` 热路径**）：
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

- **2026-12-15**：建票（经用户确认卡顿反馈来自 macOS 桌面版 Electron，非 iOS）；落地 `scripts/verify/diag-sim-electron-perf.mjs`，并直接复用既有 `.github/workflows/build-artifacts.yml` 的 `build-macos` job 挂载诊断步骤（不新增 workflow、无需合入 `main` 即可按分支触发，Artifact `retention-days: 5`）。
- **2026-12-15 · Windows 本机探针基线自测（升级版：真实音频 + 极端高压合成谱）**（Intel UHD 770 · Electron 38.8.6 / Chrome 140 · ANGLE D3D11 · 2,576 可见音符 / 168 滑条 14,504 连接点，4s 爆发窗 297 命中 = 74.3 击/秒 + 1,668 滑条点，配 44.1kHz PCM WAV 5.5MB 真实 BGM，逻辑 `1440×900`）：
  - `baseline-dpr2`（物理 `2604×1464`，带真实 WAV 音频）：`60.0 fps`（`avg 16.67ms`、`p95 16.7ms`、`max 16.8ms`、`>20ms = 0`、`longTasks = 0`、`audioNodes = 195`、`audioDt = 4.08s`）；
  - `baseline-dpr1`（`1302×732`）/ `no-bands-dpr2` / `low-smooth-dpr2`：均稳定 `60.0 fps`（`max 16.8ms`）；
  - `cpu-bands-dpr2`（`2604×1464` 强制 CPU 光栅）：开始出现掉帧（`59.02 fps`、`max 33.4ms`、`>20ms = 4`、`>33ms = 2`），证明压力量级已能有效拉开 GPU 与 CPU 路径差距；
  - `no-audio-dpr2`（剥离 BGM 对照）：完整跑通并保留键音节点对照；
  - 静态锁测 `PreviewPerfInvariants.test.ts` + `ReleasePipeline.test.ts` 31/31 全绿；
- **2026-12-15 · GitHub Actions `macos-latest` 首轮实测结果**（Apple M2 Pro Virtual / 15GB RAM / macOS 26.7.3 / Electron 38.8.6 / Chrome 140，真实社区谱 `150030` + 真实 MP3 `4051 KB` + 真实封面 `631 KB`，采样窗 `1:43.0..1:53.0`〔4,509 滑条连接点 / 45 击〕）：
  - **关键架构差异坐实**：Windows Electron 38 走 `skiaBackendType: "GaneshGL"` + `ANGLE_D3D11`；而 macOS Electron 38 走 **`skiaBackendType: "GraphiteDawnMetal"`（`skia_graphite: enabled_on`）+ `ANGLE_METAL`**——2D 画布（Dawn Metal）与 WebGL2 带体（ANGLE Metal）处于两套独立 Metal 命令队列。
  - **排除的假设**：
    - H1 证伪：WebGL2 未失败也未静默回退 CPU（`putImageData = 0`，且强制 `cpu-bands-dpr2` 反而更差：`max 65.3ms`、`>20ms = 4`）；
    - JS 主线程无瓶颈：`FireAnimationFrame` 均值 `0.45ms`（p95 `1.25ms`），全部 6 组 `LongTask = 0`；
    - 音频本身未在 60Hz 下造成持续掉帧（`no-audio-dpr2` 与热身后 `baseline-dpr2` 接近）。
  - **坐实的两条 macOS 专属 GPU 病灶**：
    1. **ANGLE Metal ↔ Graphite Dawn Metal 跨上下文 `IOSurface` 同步阻塞（头号热点）**：热身后的 8s CDP Trace（485 帧）中，`IOSurfaceImageBacking::WaitForCommandsToBeScheduled::Dawn` 触发 **555 次**（>1 次/帧）、累计 **`253.9ms`**、单次峰值 **`12.06ms`**（`p95 = 1.62ms`），超过 `DoEndRasterCHROMIUM::Flush`（`205.77ms`，峰值 `1.32ms`）成为 `CrGpuMain` 第一大阻塞！且时间线紧咬在 `WebGL → DoEndRasterCHROMIUM::Flush → WaitForCommandsToBeScheduled::Dawn → Present`。A/B 铁证：`no-bands-dpr2`（仅跳过 WebGL2→2D 跨上下文 `drawImage`）直接达到 **`60.0 fps`、`max 19.9ms`、`>20ms = 0`、`>33ms = 0`**。
    2. **冷态 GPU 尖峰（`216.2ms`）**：`baseline-dpr2` 首轮出现 `max 216.2ms`（`>50ms = 2`，`LongTask = 0`，全在 GPU 进程），第二轮同参数即降至 `25.2ms`，表明 `GraphiteDawnMetal` + `ANGLE_METAL` 首次遇到该帧组合时存在延迟管线/着色器编译或跨队列等待。
  - **实测盲区（需与用户核对）**：CI 宿主机为 M2 Pro 虚拟化 60Hz + 15GB RAM，且 `1:43.0..1:53.0` 偏向纯 SP 滑条（仅 4.5 击/秒），稳态平均仍达 `58.32 fps`。经用户补充确认：用户装的是最新 `0.2.3`（含票 88/89）、Apple Silicon M 系列、无外接 4K 屏、体感为「一卡一卡的」，与本轮抓到的 `WaitForCommandsToBeScheduled::Dawn` 周期性跨队列阻塞 + `216.2ms` 冷管线尖峰高度吻合。
- **2026-12-15 · 阶段 2 首轮治理落地（零伤 Windows）**：
  1. **`electron/main.cjs`**：仅在 `process.platform === 'darwin'` 下追加 `app.commandLine.appendSwitch('disable-features', 'SkiaGraphite')`，让 macOS 2D Canvas 从 `GraphiteDawnMetal` 回退至与 WebGL2 同源的 `Ganesh`（ANGLE Metal）后端，消除 Dawn↔ANGLE 跨队列 `IOSurface` 同步阻塞；`win32` 路径零改动。
  2. **`src/preview/video/sim/prepareSimRendering.ts`**：`fullscreenScoreWarmupWidth` 上限从 `2560` 提升至 `3840`（覆盖 MacBook Pro 14"/16" Retina 2× 全屏 `3024` / `3456px`），避免全屏下 `scoreFill` 放大采样漏预热。
  3. **锁测**：`tests/unit/preview/video/PrepareSimRendering.test.ts` 新增 Retina 2× 预热至 `3456` 且 5K 封顶 `3840` 用例；`tests/static/PreviewPerfInvariants.test.ts` 新增 `darwin` 隔离禁用 `SkiaGraphite` 且不污染 `win32` 静态守卫。
  4. **探针扩展**：`scripts/verify/diag-sim-electron-perf.mjs` 新增 `climax-dpr2`（`150030` 最高打击+滑条综合高潮窗）与 `retina-fs-dpr2`（`1728×1117 @ DPR=2`，模拟 MacBook Pro 16" 全屏分辨率），`build-artifacts.yml` 摘要同步打印 `skiaBackendType` 与 `WaitForCommandsToBeScheduled::Dawn` 前后对比。
  - **下一步**：推送到 GitHub 分支重跑 `Build Test Artifacts (macos)`，对照验证 `skiaBackendType`、`WaitForCommandsToBeScheduled::Dawn`、冷尖峰与高潮/全屏帧率；如若 `Ganesh` 仍有跨上下文等待，则推进备选路线 A1（实时舞台 3 层 DOM 硬件合成）。
- **2026-12-15 · GitHub Actions `macos-latest` 修复后复测（`GaneshGL` + `3840` Retina 预热）**：
  - **后端切换确认**：`skiaBackendType: "GaneshGL"`、`skia_graphite: "disabled_off"`、`displayType: "ANGLE_METAL"`；全量单测 **519 文件 / 6,362 用例全绿**。
  - **跨队列同步阻塞降幅超 90%**：`WaitForCommandsToBeScheduled::Dawn` 从 **555 次 / 253.9ms / max 12.06ms** 降至 **0 次 / 0ms**；剩余 `WaitForCommandsToBeScheduled::ANGLE` 仅 `22.13ms`、峰值 **`0.90ms`**（**-92.5%**）。
  - **帧率与冷尖峰前后对比**：
    - `baseline-dpr2`（`01:43.0→01:53.0`，`2608×1466`，首轮冷态）：`58.32 fps / max 216.2ms / >33ms=3 / >50ms=2` → **`60.01 fps / max 21.8ms / >33ms=0 / >50ms=0`**（冷尖峰 **-90%**）；
    - `retina-fs-dpr2`（`02:40.0→02:50.0` 高潮段〔163 击 + 1,926 滑条点 + 158 键音〕，`3256×1830` MacBook Pro 16" 全屏分辨率）：**`60.00 fps / avg 16.67ms / p95 17.7ms / max 22.6ms / >33ms=0`**；
    - `climax-dpr2`（`2608×1466` 高潮段）：`59.31 fps / p95 18.0ms / max 34.3ms / >33ms=4`（紧随其后的更大分辨率 `retina-fs-dpr2` 为 `>33ms=0`）；
    - `cpu-bands-dpr2`：`max 65.3ms / >33ms=1` → **`60.01 fps / max 21.7ms / >33ms=0`**；`low-smooth-dpr2`：`60.00 fps / max 19.4ms / >20ms=0`；
    - Trace 中 `DoEndRasterCHROMIUM` 1,078 次中 `p95 = 0.93ms`（`Flush` 峰值 `2.53ms`），仅 1 次孤立 VM 调度尖峰 `50.86ms`（未造成 `>33ms` 掉帧）。
  - **待真机验收**：可将本次 `Build Test Artifacts` 产出的 `aao-editor-macos`（`.dmg`）发给 M 系列 macOS 用户实测复验；确认 OK 后撤掉 `build-artifacts.yml` 分支临时诊断步骤再合入 `main`。
