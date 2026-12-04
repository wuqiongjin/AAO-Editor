# 98 · 视频导出：WebM 流式有声导出仍将全片视频帧驻留 JS 堆

Type: bug
Status: resolved 实现（2026-12-05，方案 C；待真机 WebM / MP4 有声验收）
Blocked by: none
Related: [96](./96-视频导出长谱末段内存溢出白屏.md)、[07](./07-视频导出.md)、[94](./94-视频导出合成声音阶段超线性耗时与进度.md)、[95](./95-视频导出AAC音轨编码假饥饿等待.md)

## 来源与症状

2026-12-05 对[票 96](./96-视频导出长谱末段内存溢出白屏.md)实现（提交 `a374c39`）做代码评审发现：当导出走 **WebM + 有声**（无平台 AAC 编码器的环境如 Linux 自动回落 WebM，或用户手选 WebM 且开启声音）时，即使已切到 `StreamTarget`，长谱出帧阶段渲染进程内存仍会随视频编码输出持续涨到约 1 GB。

## 根因

1. `src/preview/video/encode/exportVideo.ts`（第 587–621 行）当前按顺序先跑完整个 `driveExportFrames`（所有视频帧，0–10 min），之后才调用 `sink.addAudio(track.buffer)`。
2. `node_modules/webm-muxer/build/webm-muxer.mjs`（第 701–705 行）在声明了音轨时，只有当 `videoChunk.timestamp <= _lastAudioTimestamp` 才会立即 `_writeBlock` 吐给 `StreamTarget` 并释放数据；否则全部推入内存队列 `_videoChunkQueue`。
3. 由于整个出帧阶段尚未喂任何音频块，`_lastAudioTimestamp === -1`，导致 10 分钟 1080p 的全部 VP9 视频帧在出帧期间全量驻留在 `_videoChunkQueue`（~1 GB）中，直到 `addAudio` 开始才边交错边落盘；同时 237 MB 的 `AudioBuffer` 也陪跑完整段视频出帧。

## 修法方向（待调查定案后实施）

备选思路需对比以下两路（具体取舍见下方「待深入调查」）：
- **方案 A（先 `addAudio` 后 `driveExportFrames`）**：存在 `track` 时先执行 `await sink.addAudio(track.buffer)` 并立即 `track = null`，再进入 `driveExportFrames`；10 分钟 Opus 编码块仅约数 MB，且 237 MB `AudioBuffer` 在出帧前即可释放。
- **方案 B（按视频帧时间戳交错送入音频块）**：在出帧循环里按当前帧进度分片送入对应时间段的音频，MP4 与 WebM 均实现真音画交错且零大队列驻留，但会与票 94 阶段 2 的独立 `audioEncode` 阶段定义冲突。

顺带复核 MP4 `expectedAudioChunks` 估算：当前按 `audioChunkFrames(sampleRate)`（960 采样 / 20 ms）估算并经 `chunkBudget` 放宽 10% + 64，对 1024 / 960 帧长安全，但需确认是否存在 10 ms（480 采样）音频编码器会导致 `mp4-muxer` 抛 `Cannot add more audio chunks than specified in 'fastStart'`。

## 待深入调查（不明确与潜在回退风险）

1. **阶段顺序变更与既有锁测 / 设计对齐（防回退）**：`tests/static/VideoExportWiring.test.ts`（第 704–715、816–822 行）硬锁了 `VideoExportPhase` 顺序、`audio` 早于 `frames`、以及票 97 `framesIdx < releaseIdx < encodeIdx`（要求 `customLiveBg` 快照在 `audioEncode` 前释放）。
   - 若选方案 A 把 `audioEncode` 挪到 `frames` 之前，需确认：① 这是内部阶段顺序调整还是需同步回填票 94 / 票 97 口径并更新对应 Wiring 锁；② `customLiveBg` 快照仅多活几秒的 `audioEncode` 阶段是否可接受；③ 用户在 `frames` 中途取消时多跑掉前几秒 `audioEncode` 的代价是否可接受。
   - 若选方案 B（合并或撤掉独立 `audioEncode` 阶段），会改变票 94 阶段 2 的用户可见进度语义，按 `issue-tracker.md` 应先转为 `grilling` 拍板后再实施。
   - **防回退底线**：无论选用哪路，既有 `MuxerBackpressure.test.ts`（第 1–8 条）、`MuxerAudioProgress.test.ts` 与 `VideoExportFlow.test.tsx` 的阶段文案/进度条行为不得回退；MP4 / 静音导出的流式峰值不得退化。
2. **MP4 音画布局兼容性（`audio-first` vs `video-first` vs 交错）**：当前 MP4 是「全视频在前、全音频在后」，方案 A 会变成「全音频在前、全视频在后」。虽然 `moov` `stco` 索引两段均合法，但两种非交错排布在主流播放器、剪辑软件及网页边下边播（progressive playback）时的 seek 与起播行为是否完全无回退，需实机验证。
3. **`AudioEncoder` 尾块滞留与 `flush()` 时机**：`muxer.ts` 的 `addAudio()` 结束时不调 `audioEncoder.flush()`（统一在 `finish()` flush）。若选方案 A，需核对最后 1–2 个未 flush 音频块滞留时 `_lastAudioTimestamp` 略早于片尾是否只卡住末尾数帧（可控），还是会因平台实现差异攒更多；以及若改为 `addAudio` 末尾 flush，是否影响编码质量或与 `MuxerBackpressure.test.ts`（第 5/6 条对 `flushCount` 的假设）冲突。
4. **10 ms 音频编码帧兼容性**：需确认目标运行环境（Electron 38 / Chrome / Edge / Firefox）下 Opus / AAC `AudioEncoder` 是否可能产出 < 960 采样的帧，评估 `expectedAudioChunks` 是否需要更宽松的策略或只影响流式 MP4。

## 风险门禁（功能回退 / 性能 / 非兼容，执行前必核）

- **[功能回退]**
  - 既有 `MuxerBackpressure.test.ts`（第 1–8 条，尤其第 5/6 条对 `flushCount` 与背压唤醒的断言）、`MuxerAudioProgress.test.ts`、`VideoExportFlow.test.tsx` 阶段文案/进度条不得回退；
  - 静音导出（`track === null`）与导出取消即时响应（`audioEncode` / `frames` 期间点取消）不得回退；
  - `tests/static/VideoExportWiring.test.ts` 中票 94 阶段顺序与票 97 `customLiveBg` 快照生命周期锁若需调整，必须同步评估语义影响；**若改用方案 B 取消独立 `audioEncode` 阶段，须按 `issue-tracker.md` 转为 `grilling` 拍板后实施**。
- **[性能]**
  - 核心目标：消除 WebM + 有声在出帧期 `_videoChunkQueue` ~1 GB 堆驻留，并让 237 MB `AudioBuffer` 不陪跑全片出帧；
  - 不得让已修复的 MP4 流式峰值内存、或 `addFrame` 主线程分片让出节奏/出帧吞吐出现退化；
  - 若评估方案 A，`frames` 中途取消时多跑掉的前几秒 `audioEncode` 耗时需可接受。
- **[非兼容]**
  - 核实 MP4 `audio-first` 与现行 `video-first`（及真交错）在主流播放器（VLC / 系统播放器 / Chrome / Safari / QuickTime）与剪辑软件中的起播、seek 与 progressive playback 兼容性；
  - 核实 Electron 38 与各浏览器平台编码器在 `addAudio` 末尾不 `flush()` 时是否存在尾块滞留差异，以及是否存在 `< 960` 采样（如 10 ms）音频帧导致 MP4 `expectedAudioChunks` 越界报错。

## 锁测

1. `tests/unit/preview/video/MuxerStreamBytes.test.ts`：新增「WebM + 音轨：先 `addAudio` 后 `addFrame`」用例，断言出帧阶段即持续触发 `StreamTarget.onData`（不再等到全部帧结束后才写出），且产出字节可正常解析、首尾块顺序与时间单调正确。
2. `tests/static/VideoExportWiring.test.ts`：锁住 `exportVideo.ts` 中 `addAudio` 释放 `track = null` 发生在 `driveExportFrames` 之前（或取消检查完整覆盖该路径）。

## Comments

- 2026-12-05 开票：由 `a374c39` 评审立项，本轮仅建票跟踪、暂不改代码。
- 2026-12-05 根因复核与定案（本轮仅调查，不改代码；方案 C 已由用户拍板）：
  - **真问题 1（高，必修）**：WebM + 有声出帧期 `_videoChunkQueue` 全量驻留。`exportVideo.ts` 先跑完 `driveExportFrames` 才 `addAudio`；`webm-muxer.mjs` 第 701–705 行仅在 `videoChunk.timestamp <= _lastAudioTimestamp` 时立即写出，而 `_lastAudioTimestamp` 初值 -1（第 634 行）。用真 `webm-muxer` + `StreamTarget` 探针复现：先喂 200×1MB 视频块，`onData` 0 次 / 0 字节；先喂音频再喂视频，视频阶段即持续写出（53 次 / ~200MB）。10 分钟 1080p @12Mbps ≈ 0.9–1.2GB。影响面：无 AAC 环境的 auto 回落 WebM、用户手选 WebM + 有声；MP4 无此全片队列（按 0.5s chunk 增量写 mdat）。
  - **真问题 2（中，随方案 C 一并修）**：237MB `AudioBuffer` 陪跑全片出帧（617s × 48kHz × 2ch × 4B）。与问题 1 叠加才是 ~1.2GB 峰值。
  - **非问题（不改）**：`expectedAudioChunks` 的 10ms 帧长风险不成立。未设置 `opus.frameDuration`，默认 20ms（960 采样）；项目实测 Opus 1s → 51 chunks；AAC 1024。现有 `ceil(frames/960)+1` + `chunkBudget`（10%+64）足够。
  - **尾块风险（方案 A 的坑）**：`addAudio` 不在末尾 flush，尾块在 `finish()` 才吐；WebM `_writeBlock` 对 `relativeTimestamp < 0` 是静默丢弃（第 1227–1229 行）。若只前移 `addAudio` 且尾块在视频 flush 后加入，最后几块音频可能被丢。方案 C 用「flush 音频 → flush 视频（逐步排空）→ 排空剩余音频 → finalize」规避。
  - **定案（用户 2026-12-05）**：采用方案 C——预编码音频 + 出帧时按时间戳交错送入封装；`audioEncode` 阶段前移到 `frames` 之前；MP4 保持真交错（不变 audio-first）；不选 A / A' / B。
  - **实施落点**：
    1. `exportVideo.ts`：`audioEncode` 段整体前移到 `driveExportFrames` 前；`addAudio` 后补取消检查（`releaseLiveBg` + `sink.abort()` + `discardWriter()`）；`releaseLiveBg` 仍在 frames 之后。
    2. `muxer.ts`：AudioEncoder output 先进 `pendingAudio`（头指针 + 按需压缩，峰值约 10–30MB）；视频 output 在 `addVideoChunk` 前按 `chunk.timestamp` 排空；`finish()` 顺序改为 flush 音频 → flush 视频 → 排空剩余音频 → finalize；`abort()` 清空。保留 `muxer.addAudioChunk(withValidDuration(...))` 形态以保住 `ChunkDuration` 静态锁。
    3. 文档/票：`docs-site/guide/features.md` 六段顺序改为 准备素材 → 合成声音 → 编码音轨 → 逐帧导出画面 → 生成视频文件 → 保存文件；票 94 / 97 追加 Comments 说明阶段顺序与快照生命周期变化。
  - **锁测计划**：更新 `VideoExportWiring`（`audioEncode` 前移、`track = null` 早于 `frames`、`addAudio` 后取消路径；票 97 顺序锁改为 `encode < frames < release`）；`MuxerStreamBytes` 新增 WebM + 音轨流式用例（出帧阶段持续 `onData`、字节可解析）；新增/并入交错锁测（假 muxer 记录 `addAudioChunk` / `addVideoChunk` 顺序）；既有 `MuxerBackpressure` / `MuxerAudioProgress` / `ChunkDuration` / `VideoKeyFrames` / `VideoExportFlow` 不得回退。
  - **验证计划**：`tsc -b` + 相关测试；WebM + 有声真机导出确认出帧期内存不再线性上涨、成片可播放/拖动；MP4 + 有声回归。
  - **本轮不改代码**，待后续实施。
- 2026-12-05 方案 C 实现（待真机验收）：
  - `muxer.ts`：`AudioEncoder.output` 不再直写封装，先进 `pendingAudio`（头指针 + 批量压缩）；视频 output 在 `addVideoChunk` 前按 `chunk.timestamp` 排空音频；`finish()` 改为 flush 音频 → flush 视频（逐步排空）→ 排空剩余音频 → finalize；`abort()` 清空待交错队列。保留 `muxer.addAudioChunk(withValidDuration(chunk, audioChunkUs), meta)` 形态，`ChunkDuration` 静态锁不动。
  - `exportVideo.ts`：`audioEncode` 段（上报 + `addAudio` + `track = null`）前移到 `driveExportFrames` 之前；编码完成后补取消判定（`releaseLiveBg` + `sink.abort()` + `discardWriter()`）；`releaseLiveBg` 正常路径仍在出帧结束后释放。
  - 锁测：新增 `tests/unit/preview/video/MuxerAudioInterleave.test.ts`（`addAudio` 只暂存、出帧时先音后视频、`finish` flush 顺序、双轨时间单调）；`MuxerStreamBytes.test.ts` 新增 `webm` / `mp4` 参数化用例（音频先编码但出帧期持续 `onData`，WebM 逐字节 / MP4 mdat 样本一致）；`VideoExportWiring.test.ts` 新增 98 的静态锁并把 97 顺序锁改为 `encode < frames < release`；`ChunkDuration` / `MuxerBackpressure` / `MuxerAudioProgress` / `MuxerStreamOptions` / `VideoKeyFrames` / `VideoExportFlow` 保持绿。
  - 文档：`docs-site/guide/features.md` 六段顺序改为 准备素材 → 合成声音 → 编码音轨 → 逐帧导出画面 → 生成视频文件 → 保存文件；票 94 / 97 已追加阶段顺序与快照生命周期说明。
  - 门禁：`npx tsc -b` 通过；全量 `vitest run` 499 文件 / 6089 用例，唯一失败为 `tests/perf/SimChartScale.test.ts` 的计时抖动（31 ms vs 20 ms 阈值），单独重跑 3/3 通过，其余 6088 条全绿。
  - 待真机验收：WebM + 有声 10 分钟 / 1080p 确认出帧期内存不再线性上涨、成片可播放 / 拖动；MP4 + 有声回归。
