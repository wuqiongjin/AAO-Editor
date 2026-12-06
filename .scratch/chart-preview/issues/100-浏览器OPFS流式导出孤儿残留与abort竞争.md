# 100 · 浏览器 OPFS 流式导出：刷新残留孤儿文件与 `abort()` 锁竞争

Type: bug
Status: resolved 实现（2026-12-05；Chromium 实测后改为「下载只 revoke + 24 h 过期清扫」，abort 等在途，文案中性化）
Blocked by: none
Related: [96](./96-视频导出长谱末段内存溢出白屏.md)、[07](./07-视频导出.md)

## 来源与症状

2026-12-05 对[票 96](./96-视频导出长谱末段内存溢出白屏.md)实现（提交 `a374c39`）做代码评审发现，浏览器端 OPFS 写入器 `OpfsVideoFileWriter`（`src/preview/video/encode/videoFileWriter.ts`）在异常退出、取消清理与下载延迟回收上存在缺口，可能导致同源存储配额耗尽或取消后临时文件删不掉。

## 根因

1. **刷新 / 关标签页后无 OPFS 孤儿清理**：`openOpfsVideoFileWriter`（`videoFileWriter.ts:183-201`）在 OPFS `video-export/` 目录下创建 `export-<timestamp>-<rand>.tmp`。若用户在长谱导出途中（已写入数百 MB 到 1 GB）关闭或刷新页面，不会执行 `abort()`，且目前没有 `pagehide` 兜底，也没有在下次打开导出时清扫历史残留，反复几次就会耗尽同源 OPFS 配额（`QuotaExceededError`）。
2. **`OpfsVideoFileWriter.abort()` 未等待在途写入**：`videoFileWriter.ts:174-179` 的 `abort()` 直接调用 `stream.abort()` 和 `dir.removeEntry(this.name)`，未像主进程 `releaseVideoStream` 那样先等待串行写队列 `this.queue` 中的在途任务落完。若取消时恰有一片 4 MiB 的 `stream.write(...)` 正在执行，OPFS 文件仍被写入流锁定，`removeEntry` 可能抛 `NoModificationAllowedError`（被 `.catch` 吞掉），导致临时文件遗留在 OPFS。
3. **30 秒固定清理窗口与错误提示语境偏差**：
   - `OPFS_CLEANUP_DELAY_MS = 30_000`（`videoFileWriter.ts:19, 165-170`）在触发 `<a download>` 30 秒后统一 revoke blob URL 并删除 OPFS 临时文件；若用户开启「每次下载前询问保存位置」且选路耗时 > 30 秒，或写入慢速外部存储 > 30 秒，可能影响下载读取。
   - OPFS 写入抛 `QuotaExceededError` 会被 `VideoWriteError` 映射为 `failure: 'save'`，当前文案（`preview.video.export.failedSave`）提示「检查目标文件夹可写 / 另选位置重试」，在浏览器端没有目标文件夹概念，容易误导。

## 修法方向（待调查定案后实施）

1. 在 `WriteQueue` 增加中止等待能力（标记 stopped 跳过尚未发出的排片，并暴露 `settlePending()` 等完当前在途任务），`OpfsVideoFileWriter.abort()` 先等在途 `stream.write` 结束后再执行 `stream.abort()` 与 `dir.removeEntry()`。
2. 清理 OPFS 历史孤儿并兼顾多标签页安全（方案需经下方调查确认），同时挂 `pagehide` 做 best-effort 清理。
3. 评估更稳妥的下载后清理时机与浏览器端 `failure: 'save'` 提示文案兼容性。

## 待深入调查（不明确与潜在回退风险）

1. **多标签页同时导出时的 OPFS 误删风险（重要）**：
   - 同源下所有浏览器标签页共享同一个 OPFS `video-export/` 目录。如果仅靠单页内存里的「活跃文件名集合」去清扫目录里的其它 `.tmp`，**当用户在两个标签页同时导出时，后开的标签页会把前一个标签页正在写（或刚完成等待下载）的 `.tmp` 文件直接删掉**！
   - 需调研跨标签页判定方案：例如用 `navigator.locks.request('video-export:' + name, ...)` 在导出期间持有独占锁（标签页关闭/崩溃后浏览器自动释放锁），新开导出清扫目录时仅删除 `ifAvailable: true` 能拿到锁且超过宽限期的 `.tmp`；同时核对无 `navigator.locks` 环境（如部分 WebView / 老浏览器）与 Safari 下 OPFS 实际支持度。
2. **`OPFS_CLEANUP_DELAY_MS = 30_000` 在真实浏览器下载管线下的边界**：
   - 需实测 Chrome / Edge 在开启「每次下载前询问保存位置」或保存到慢速外置驱动器超过 30 秒时，`URL.createObjectURL(opfsFile)` + 30 秒后 `removeEntry()` 是否会导致下载截断或失败；
   - 顺带评估在支持 `window.showSaveFilePicker` 的桌面浏览器上是否值得优先直写用户选定文件（免去 OPFS 占用同源配额与 30 秒清理窗口，但需评估权限弹窗交互与兼容性）。
3. **浏览器配额失败的提示文案与静态锁对齐**：
   - 若将 OPFS 配额失败拆出独立文案或调整 `preview.video.export.failedSave` 措辞，需核对 `tests/static/VideoExportWiring.test.ts` 与相关 DOM 测试，避免打破既有文案与无术语约定。
4. **防回退底线**：
   - 引入 `navigator.locks`、`pagehide` 或评估 `showSaveFilePicker` 时，必须在无 OPFS / 隐私模式 / 无 `navigator.locks` / Safari / jsdom 测试环境下保持安全降级回落（不抛未捕获异常，仍可返回 `unavailable` 回落内存封装）；
   - 保持既有 `VideoFileWriter.test.ts` 全部用例（含非零 `byteOffset` 视图切片、老 preload 回落）与 `downloadBlob` 行为零回退。

## 风险门禁（功能回退 / 性能 / 非兼容，执行前必核）

- **[功能回退]**
  - 既有 `VideoFileWriter.test.ts` 全部用例（含非零 `byteOffset` 视图 `data.slice()`、老版 preload 回落、失败后跳过后续写）及 `downloadBlob` 行为零回退；
  - 多标签页同源并发导出时，清理历史 `.tmp` 绝不能误删另一标签页正在写入或等待下载的临时文件；
  - 浏览器开启「每次下载前询问保存位置」且选路 > 30 秒，或写入慢速外部驱动器 > 30 秒时，不得因提前 `removeEntry` / `revokeObjectURL` 导致下载损坏或截断。
- **[性能]**
  - 清扫历史 OPFS 残留须异步且仅针对过期/无锁条目，不得阻塞导出启动，也不得削弱 `WriteQueue` + `drain()` 的 4 MiB 背压门限（防止回退到内存囤积）。
- **[非兼容]**
  - 兼容无 OPFS / 非安全上下文 / 隐私模式 / 无 `navigator.locks` / Safari 主线程不支持 `createWritable()` / jsdom 等环境，保持静默降级返回 `unavailable` 回落内存封装，不抛未捕获异常；
  - 若评估 `showSaveFilePicker` 或拆分浏览器配额失败文案，需验证桌面浏览器授权弹窗交互差异及 `VideoExportWiring` 静态文案锁兼容性。

## 锁测

1. `tests/dom/preview/VideoFileWriter.test.ts`：
   - 新增「`stream.write` 挂起期间调用 `abort()`」用例，断言 `removeEntry` 必在在途 `stream.write` settle 与 `stream.abort()` 之后才被调用；
   - 新增「存在历史残留 `.tmp` 文件时调用 `openVideoFileWriter()`」用例，断言会清扫过期残留而不误删本次新建或仍在活跃的文件。

## Comments

- 2026-12-05 开票：由 `a374c39` 评审立项，本轮仅建票跟踪、暂不改代码。
- 2026-12-05 调查 + 实现（Playwright / Chromium 153 实测，非只读规范）：
  1. **① 的因果推断不成立**：`createWritable()` 期间数据在 `export-*.tmp.crswap`，真实 `.tmp` 一直是 0 B；刷新后 Chromium 自动清掉 `.crswap`，只剩 0 B `.tmp`。⇒ 导出途中刷新不会累积几百 MB～1 GB。全尺寸孤儿只来自「`close()` 提交后、30 s 定时器前关页」。清扫仍值得做，但理由改为回收这类完成后的残留。
  2. **② 在 Chromium 未复现**：16 MiB `write` 在途时立刻 `abort()` + `removeEntry` 5/5 成功（`stream.abort()` 自身会等在途写）。仍按票面补了 `WriteQueue.stop()` / `settlePending()`：abort 先停排片并等在途任务，跨浏览器不再赌实现。
  3. **③a 确认是真问题**：点击 `<a download>` 后 `removeEntry`，`File.slice()` / `getFile()` 立刻 `NotFoundError`、blob URL `fetch` 失败、Playwright 下载被取消；仅 `revokeObjectURL()` 不删文件时 64 MiB 下载完整完成。⇒ 删除源文件才会打断下载，30 s 固定延迟挡不住慢盘 / 长开的「另存为」对话框。
  4. **多标签页误删风险不需要 `navigator.locks`**：A 页开写入流时 B 页 `removeEntry` 抛 `NoModificationAllowedError`；再加 24 h 年龄阈值，活跃导出 / 刚完成的下载都不会被碰。
  实现：`save()` 只延迟 revoke（`OPFS_URL_REVOKE_DELAY_MS`），不再 `setTimeout(removeEntry)`；`openOpfsVideoFileWriter()` 成功后 fire-and-forget `sweepStaleOpfsExports()`，只删 `lastModified` 超过 `OPFS_STALE_EXPORT_MS`（24 h）的 `export-*.tmp`，不碰 `.crswap`；打开失败时清掉刚建的 0 B 文件（Safari < 26 没有 `createWritable`）；`failedSave` 文案改为中性共用。
  锁测：`VideoFileWriter.test.ts` 改「下载后只 revoke、不删源文件」，新增「abort 等在途写 + 跳过排队写」「24 h 清扫只删旧文件」「createWritable 失败清 0 B 文件」；`VideoExportWiring.test.ts` 的 OPFS 静态锁同步。`tsc -b`、eslint、相关 109 项测试全绿；全量 499 个测试文件仅 `RendererPerf` 的 60fps 预算断言失败（17.4 ms > 16 ms），该文件单独复跑 25 项全绿，属全量并行下的环境抖动，与本改动无关。
  未做：`showSaveFilePicker` 直写（Chromium 桌面另开 [101](./101-浏览器导出改用showSaveFilePicker直写评估.md)）；`pagehide` 清理（卸载时删文件同样会打断下载）。
