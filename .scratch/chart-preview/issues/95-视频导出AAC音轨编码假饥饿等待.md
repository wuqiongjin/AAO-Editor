# 95 · 视频导出：AAC 音轨编码假饥饿等待导致 `audioEncode` 耗时过长

Type: bug
Status: resolved 实现（2026-12-04：台账对账 + 分片让出已落地并锁测；待真机 AAC 复测）
Blocked by: none
Related: [33](./33-导出背压在慢编码器上失效.md)、[94](./94-视频导出合成声音阶段超线性耗时与进度.md)、[96](./96-视频导出长谱末段内存溢出白屏.md)、`docs/research/chart-preview-export-limits.md` §5.6 / §9

## 来源与症状

2026-12-04 用户在 Windows 客户端导出 10 分钟谱面时发现：票 94 阶段 1 将「正在合成声音…」压到 30 秒以内后，后面的「正在编码音轨…」（`audioEncode`）反而要跑 **1 分钟以上**（比合成声音还慢）。

## 根因

`muxer.ts` 的 `audioGate` 沿用了按「输入:输出 = 1:1」记账的 `audioInFlight`：

1. `addAudio` 按 `audioChunkFrames(48000) = 960` 采样（20 ms，Opus 帧长）切块喂给 `AudioEncoder`（`muxer.ts:444-467`），每次入队 `audioInFlight++`，每次 `output` 回调 `audioInFlight--`。
2. 在支持平台 AAC（`mp4a.40.2`，Windows Electron 实机默认选中）的机器上，**AAC 一帧是 1024 采样**：每 16 个 960 采样输入只换回 15 个 1024 采样输出，约 **6.25% 的输入变成永远不会按 1:1 归还的记账残渣**。
3. 残渣每攒满 `MAX_ENCODE_QUEUE = 32`（约每 10.2 s 音频触发一次），`audioGate.wait()`（`muxer.ts:92-101`）就会**硬等 `STARVE_MS = 1000 ms`（整整 1 秒）**，超时后 `recover()` 才读取 `audioEncoder.encodeQueueSize < 32` 并把 `audioInFlight` 清回 0。
4. 10 分钟（~617 s ≈ 30,850 块）音频共累积 ~1,928 次残渣 ÷ 32 ≈ **60 次假饥饿等待 × 1000 ms ≈ 纯睡 60 秒以上**，而实际 AAC 编码只需几秒。
5. 既有锁测 `MuxerBackpressure.test.ts` 第 6 条只喂了 200 块（仅撞 3 次上限 = 3 s < 10 s 超时门限），所以未暴露耗时退化。

## 修法

1. **音频通道对账不走 1 秒盲等（`muxer.ts`）**：
   - **保留视频通道原背压**：`videoGate` 仍按 `videoInFlight` 等 `output` 唤醒（1080p 单帧 `VideoFrame` ≈ 8 MB，且 `quality` 模式编码器内部可能有 lookahead 缓冲，不能因为 `encodeQueueSize < 32` 就无节制放行；`MuxerBackpressure.test.ts` 第 1–4 条也锁住这条）。
   - **音频通道在入队等待前 / `wait()` 内先核对 `audioEncoder.encodeQueueSize`**：当 `audioInFlight >= MAX_ENCODE_QUEUE` 时，若 `typeof audioEncoder.encodeQueueSize === 'number' && audioEncoder.encodeQueueSize < MAX_ENCODE_QUEUE`，说明编码器手上并没有压活，只是非 1:1 帧长导致计数漂移 ⇒ **立即将 `audioInFlight` 对账同步为 `encodeQueueSize` 并放行，不进 `STARVE_MS = 1000 ms` 定时器**；只有 `encodeQueueSize >= MAX_ENCODE_QUEUE`（编码器真的在背压）或读不到 `encodeQueueSize` 时才进入等待 + `STARVE_MS` + `flush()` 兜底。
   - **内存边界核对**：每块 `AudioData` 仅 960×2×4 = 7.68 KB，且 `audioEncoder.encode(audio)` 后立即 `audio.close()`（`muxer.ts:468`），`encodeQueueSize < 32` 对应在途缓冲 < 250 KB，不存在内存风险。
   - **不改 `audioChunkFrames` 为 1024**：保持 960（20 ms）与 `withValidDuration` 回退时长及既有测试口径一致；靠对账机制即可对 1024（AAC）、960（Opus）乃至任意帧长编码器通用免疫。
2. **防止去掉 1 秒睡眠后主线程连跑 3 万块卡住取消按钮**：
   - 目前 `addAudio` 循环里唯一让出点就是 `audioGate.wait()`；一旦不再每 10 秒睡 1 秒，30,850 次 `Float32Array` 分配 + `new AudioData` + `encode` 会连续同步执行 1–3 秒，导致 `audioEncode` 期间点取消或进度条重绘被卡住。
   - 在 `addAudio` 循环里按固定间隔（如每 `256` 或 `512` 块）调一次 `yieldToMainThread()`（复用 `../../static/exportPanels`，与 `frameDriver` / `renderAudioTrack` 同源），并保持每块开头查 `cancelledNow()`。

## 兼容性与回归自检

- **与 `MuxerBackpressure.test.ts` 兼容**：
  - 第 5 条（`primeNeeded = Infinity`，只在 `flush()` 吐）：`FakeVideoEncoder.pending` 达到 32，故 `encodeQueueSize === 32 >= MAX_ENCODE_QUEUE` ⇒ 仍会阻塞并触发 `STARVE_MS` + `flush()`。
  - 第 6 条（`inputsPerOutput = 2, drainMode = 'when-ready'`）：`FakeVideoEncoder.pending` 恒为 0 或 1（`< 32`）⇒ 零次 `STARVE_MS` 睡眠、`flushCount === 0`，耗时从 ~3 s 降到毫秒级。
- **与 Opus / Firefox 兼容**：Opus 1:1 本就不漂移；若某些浏览器/测试替身未提供 `encodeQueueSize`（非 `number`），自动回落既有 `STARVE_MS` 路径。
- **与票 94 阶段 2 联动**：`addAudio` 加了分片让出后，票 94 阶段 2 在 `addAudio` 内加的百分比进度回调能在界面上真正及时重绘，不会被同步长循环憋到 100% 才闪现。

## 锁测

1. `tests/unit/preview/video/MuxerBackpressure.test.ts`：第 6 条（`inputsPerOutput = 2`、200 块）收紧耗时断言（如 `< 500 ms`，显著小于 `STARVE_MS = 1000 ms`），确保**零次假饥饿睡眠**且 `flushCount === 0`；第 1–5、7 条全部保持绿。
2. 新增用例：模拟 `audioEncode` 期间高块数（如 1000 块）+ 中途置位 `isCancelled`，验证分片让出后取消即时生效且不漏块。
3. 真机复算：Windows Electron 导出 10 分钟带音频 MP4（AAC），「正在编码音轨…」从 1 分钟+ 降至 **数秒级**。

## Comments

- 2026-12-04 开票：由用户 10 分钟谱面真机导出反馈定位（`audioEncode` 耗时 >1 min，反超窗口化后的 `audio` 阶段）。排在票 94 阶段 2+3 合并交付之后实施，实施前不改代码。
- 2026-12-04 实现（待真机复测）：
  - `muxer.ts`：`createEncodeGate` 增可选 `reconcile`。音频闸门在 `wait()` 的循环里**先对账**——`audioEncoder.encodeQueueSize` 是 `number` 且 `< MAX_ENCODE_QUEUE` 时，把 `audioInFlight` 同步为该真实队列深度并直接放行，**不进 `STARVE_MS = 1000 ms`**；只有 `>= MAX_ENCODE_QUEUE`（真背压）或读不到 `encodeQueueSize` 时才走原等待 + 超时 `flush()` 兜底。`recover()` 保留为兜底（`flush()` 仍是"不死锁"的根据）。视频闸门**不传** `reconcile`，保持原 `videoInFlight` 等 `output` 的 lookahead 保护。`audioChunkFrames` 仍为 960（20 ms），不改帧长。
  - `muxer.ts`：`addAudio` 每 `AUDIO_ENCODE_YIELD_EVERY = 256` 块 `await yieldToMainThread()`（复用 `../../static/exportPanels`，与 `frameDriver` / `renderAudioTrack` 同源）；每块开头仍查 `cancelledNow()`。去掉假饥饿睡眠后这是循环里唯一的让出点，10 分钟音轨约 120 次让出，取消按钮与 `audioEncode` 进度条不再被 3 万块同步长循环憋住。
  - 锁测：`MuxerBackpressure.test.ts` 第 6 条（`inputsPerOutput = 2`）耗时从 ~3 s 收紧为 **`< 500 ms`** 且 `flushCount === 0`（零次 `STARVE_MS` 睡眠）；新增第 8 条「1000 块 + 中途取消」——取消计时器挂在第一个让出点之前，**没有分片让出时 1000 块会在微任务里一口气跑完**（取消不生效）⇒ 该用例能抓住让出回归；并用块时间戳严格按 20 ms 连续断言"不漏块"。第 1–5、7 条保持绿（第 5 条 `primeNeeded = Infinity` 时 `encodeQueueSize = 32` ⇒ 仍阻塞 + `flush()` 兜底，语义未变）。
  - 门禁：`npx tsc -b` 通过；`MuxerBackpressure` / `MuxerAudioProgress` / `ChunkDuration` 共 18 条全绿（第 6 条由 ~3026 ms 降到毫秒级）；全量 `vitest run` **493 文件 / 6032 用例**中仅 `tests/perf/SimChartScale.test.ts` 一条**受全量并发负载影响的耗时阈值**失败（31 ms vs 20 ms），单独重跑 3 条全绿、与本票改动无关（未触碰 `buildSimChart`）。
- 待真机验收：Windows Electron 导出 10 分钟带音频 MP4（AAC），「正在编码音轨…」应从 1 分钟+ 降至数秒级；`audioEncode` 进度条持续前进、取消即时生效。
