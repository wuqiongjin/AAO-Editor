# 99 · Electron 流式导出：`.part` 会话退出竞态与导航兼容性缺口

Type: bug
Status: resolved（2026-12-05 实现落地，单测 + 静态锁测全绿；Windows 关窗 / macOS `Cmd+Q` 真机验收待用户）
Blocked by: none
Related: [96](./96-视频导出长谱末段内存溢出白屏.md)、[62](./62-视频导出文件名带符号无法导出.md)

## 来源与症状

2026-12-05 对[票 96](./96-视频导出长谱末段内存溢出白屏.md)实现（提交 `a374c39`）做代码评审发现，Electron 主进程流式会话 `electron/assets/previewExport.cjs` 在生命周期清理与事件接口上存在三处漏洞，极端路径下仍可能在目标目录留下 `.part` 孤儿文件或在将来版本升级后误杀在途导出。

## 核实结论（2026-12-05，源码核对 + Electron 38.8.6 本机探针）

| # | 票中原判断 | 核实结果 | 处置 |
| --- | --- | --- | --- |
| 1 | `did-start-navigation` 依赖已废弃位置参数 | **属实**：首参已是 `Event<WebContentsDidStartNavigationEventParams>`（含 `isSameDocument` / `isMainFrame`），位置参数全部标 `@deprecated`；38.8.6 仍同时传两套，故今天不会坏。**额外实测**：被 `will-navigate` 拦截的导航仍会发 `did-start-navigation`、不会发 `did-navigate`——即该事件语义是「开始尝试导航」，不是「旧渲染上下文已消失」。当前仓内无 `beforeunload` / `will-navigate` / `setWindowOpenHandler` 接线，所以误杀暂不可达，但属于真实隐患 | 改用 `did-navigate` |
| 2 | 直接关窗 / 退出时异步删 `.part` 与 `app.quit()` 竞态 | **真实且已复现**：关窗退出时 `webContents 'destroyed'` 同步触发，但 `discardVideoStream` 的 `await chain → handle.close() → unlink` 在进程退出前没跑完，目标目录残留 `.part`。三平台均可达：Windows / Linux 关闭最后一个窗口即 `app.quit()`；macOS 日常关窗不退出（清理能跑完），但 `Cmd+Q` / 菜单退出走同一 `app.quit()` 路径，按同一机制同样存在风险（macOS 未真机复现） | `process.on('exit')` 同步兜底 |
| 3 | 弹保存框期间销毁 / 重载的泄漏窗口 | **真实但低频**：`watchSender` 在 `await promptSaveDialog` 与 `await fs.promises.open` **之后**才挂，期间已发生的 `destroyed` / `render-process-gone` / 导航事件收不到；且 `isDestroyed()` 不覆盖渲染进程崩溃（WebContents 仍在）与同页重载（复用同一 WebContents） | 弹框前注册会话 |
| 4 | ENOSPC 当前只在写入时触发 | **不是缺陷**：`statfs` 无法准确预估 VBR 码率 + 音轨 + 封装开销，会误拒正常导出；网络映射盘兼容性差。当前「写入 ENOSPC → abort → 删 `.part` → `failure: save`」口径合理 | 不做 |
| 5 | `${filePath}.part` 贴近 `MAX_PATH` 的风险 | **理论成立、概率低**：本机实测 Windows 下 Node 可创建并写入 **475 字符**路径（libuv 自动加 `\\?\` 前缀），NTFS 本地盘基本不受 260 限制；剩余风险主要在**不支持长路径的网络盘 / 非 NTFS 文件系统**或第三方工具。真遇到再改同目录短随机名，但会改动 `.part` 命名契约与静态锁测 | 暂缓 |
| 6 | 弹框期间进度卡仍显示「正在准备素材…」 | **不是缺陷**：系统保存框是模态的，页面本就被阻塞，无法刷新进度 | 不改 |

补充核实：Electron 38.8.6 下 `app.quit()` **会触发 Node 的 `process 'exit'` 事件**；Windows 上 `fs.unlinkSync` 可在 libuv `FileHandle` 未关闭时成功删除文件（libuv 以 share-delete 打开），删除后继续异步写也不报错。因此退出兜底不需要 `will-quit preventDefault + await`。

## 定案（2026-12-05 用户对齐）

1. **退出兜底 = `process.on('exit')` 同步 unlink**（不做 `will-quit` 异步等待）：
   - 在 `main.cjs` 注册 `process.on('exit', cleanupResidualVideoPartsSync)`；
   - `cleanupResidualVideoPartsSync()` 对每个仍有 `partPath` 的会话做 `fs.unlinkSync`（失败吞掉），把会话标记 `closed` 并移出 `videoStreams` 与会话全集；
   - **不关闭 `FileHandle`**：退出时可能仍有在途 `handle.write`，关闭 fd 属于 Node.js 未定义行为；只 unlink，句柄交给进程退出时由 OS 回收；
   - 必须维护「会话全集」（创建时加入，commit 成功或 unlink 完成后移除）。原因：`releaseVideoStream` 在清理一开始就把会话从 `videoStreams` 删除，退出钩子只看这个 Map 会恰好漏掉正在异步清理的那条会话；
   - 覆盖范围：Windows / Linux 关窗退出、macOS `Cmd+Q`、`quitAndInstall()` 等走 `app.quit()` 的正常退出路径；**不覆盖**主进程崩溃、强杀、断电，以及 `app.exit()`（本机实测 Electron 38.8.6 下 `will-quit` / `quit` / `process 'exit'` 均不触发，属 Electron 硬退出；当前仓库无 `app.exit()` 调用）。
   - 选择理由：`will-quit` 异步方案需要 `preventDefault` + 等写队列 + 超时 + 再 `app.quit()`，还要处理 updater 重启、重复退出与系统关机，复杂度和挂起风险都更高；退出时导出本来就要放弃，「优雅关句柄」没有实际收益。
2. **导航清理触发器 = `did-navigate`**：
   - 仅主框架提交时清理，天然不含 SPA in-page 跳转，也不受「导航被拦截但未提交」影响；
   - 删除 `did-start-navigation` 的 `isInPlace` / `isMainFrame` 判断与废弃位置参数兼容逻辑；
   - 保留 `destroyed` / `render-process-gone` 两条清理。
3. **弹框前注册会话**：
   - `preview:openVideoStream` 先建会话、加入「会话全集」并挂 `watchSender`，再 `await promptSaveDialog`；此时**不放进 `videoStreams`**（渲染侧还没拿到 sessionId，不可能 write / commit / abort），`handle` / `partPath` 允许为空；
   - 弹框返回、`fs.promises.open` 完成且 `session.closed` 仍为 false 后，才 `videoStreams.set(id, session)` 并返回 `sessionId`；
   - 任一核验发现已失效（弹框期间崩溃 / 重载 / 关窗，或 open 期间销毁）则关句柄 + 删 `.part` + 返回 `{ cancelled: true }`，不放进 `videoStreams`；
   - `promptSaveDialog` 或 `fs.promises.open` 抛错时同样 discard 会话（摘监听、移出会话全集），不留悬空 watcher；
   - 弹框期间渲染崩溃由已挂的 `render-process-gone` 覆盖；同页重载由 `did-navigate` 覆盖。
4. **本轮不做**：`statfs` 前置空间检查、`MAX_PATH` 短临时名、`discard` 并发幂等加固（后者的最坏后果只是导出失败，不产生孤儿文件或数据损坏，先不动）。

## 实现落点

- `electron/assets/previewExport.cjs`：
  - 会话全集索引（创建 → commit 成功 / unlink 完成）；
  - `watchSender` 改 `did-navigate`；
  - `preview:openVideoStream` 改为「先建会话并挂 watcher，弹框 / open 成功后才进 `videoStreams`」，全程二次核验 `session.closed`；
  - 导出 `cleanupResidualVideoPartsSync()`。
- `electron/main.cjs`：注册 `process.on('exit', cleanupResidualVideoPartsSync)`。
- 测试：[PreviewVideoStream.test.ts](file:///d:/Company/WorkSpace/MocaCoffee/bangdream-editor/tests/platform/electron/PreviewVideoStream.test.ts)、[VideoExportWiring.test.ts](file:///d:/Company/WorkSpace/MocaCoffee/bangdream-editor/tests/static/VideoExportWiring.test.ts)。

## 风险门禁（功能回退 / 性能 / 非兼容，执行前必核）

- **[功能回退]**
  - 无窗口 / mock `sender`（单测传入 `{}` 或 `EventEmitter`）必须保持防御性兼容，不因缺少原生属性/方法抛错；
  - 静态宽图 `preview:saveBinary`、`SaveDialogFileName.test.ts` 文件名清洗口径零回退；
  - 非模态导出期间用户做 SPA 路由切页不得被误判成刷新而删 `.part`（`did-navigate` 不含 in-page）；
  - 页面存在 `beforeunload` 且用户取消离开、或外链被 `will-navigate` 拦截时，不得误杀在途导出（`did-navigate` 只在提交后触发）；
  - 退出清理不得阻塞或吞掉 `appUpdate` 的 `quitAndInstall()`：只用 `process 'exit'` 同步 unlink，不 `preventDefault`、不 await。
- **[性能]**
  - 退出兜底只做至多 1~2 次同步 `unlinkSync` 元数据操作，不等待在途写盘、不遍历目录；
  - 不做 `statfs` / 同步磁盘遍历。
- **[非兼容]**
  - 严禁在异步 `handle.write` 仍于 libuv 线程池执行时对同一 fd 调 `fs.closeSync`；退出钩子只 unlink；
  - 留意 Win32 `MAX_PATH`（260 字符）下 `${filePath}.part` 多 5 字符的路径超限（本轮暂缓，遇到再改短临时名）；
  - `renameOver` 与网络映射盘的差异不在本轮改动范围。

## 锁测

1. `tests/platform/electron/PreviewVideoStream.test.ts`：
   - 新增「主框架 `did-navigate` 清理、`did-navigate-in-page` 不误杀」用例（替换原 `did-start-navigation` 位置参数用例）；
   - 新增「`showSaveDialog` 等待期间 `sender` 触发 `destroyed` / `render-process-gone`」用例，断言返回 `{ cancelled: true }`（不返回 `sessionId`）、目标目录不留 `.part`；
   - 新增 `cleanupResidualVideoPartsSync` 用例：两条活跃会话（含 `.part`）调用后文件全删、旧 `sessionId` 写入抛「会话不存在」；
   - 既有 open / 乱序写 / commit / 取消 / abort / ENOSPC 用例零回退。
2. `tests/static/VideoExportWiring.test.ts`：
   - 静态断言 `sender.on('did-navigate', …)`，移除 `did-start-navigation` / `isInPlace === true` 断言；
   - 静态断言 `main.cjs` 注册了 `process.on('exit', cleanupResidualVideoPartsSync)`；
   - 继续锁 `.part` 命名与 `renameOver`，确认无 `copyFile`。
3. **单测覆盖不到的**：
   - 「`app.quit()` 时不等待异步清理」属于真实 Electron 进程退出时序，Vitest 单进程内无法可靠验证；用本机 Electron 38.8.6 探针复现（关窗后 `.part` 残留；加 `process 'exit'` 兜底后消失），并以静态接线断言 + 手工验收兜底；
   - 真机验收：Windows 导出中直接关窗、macOS 导出中 `Cmd+Q`，目标目录均不得残留 `.part`；正常导出 / 取消 / commit 行为不变。

## Comments

- 2026-12-05 开票：由 `a374c39` 评审立项，本轮仅建票跟踪、暂不改代码。
- 2026-12-05 调查与定案（未开工）：逐条核实后确认 #1/#2/#3 是真实缺口，#4/#5/#6 不修或暂缓。关键探针结论：① Electron 38.8.6 的 `did-start-navigation` 首参已是 `details` 对象，位置参数仍双传但已废弃；被 `will-navigate` 拦截时仍发 `did-start-navigation`、不发 `did-navigate`。② 关窗退出探针复现了 `.part` 残留：`destroyed` 同步触发，但异步 `close/unlink` 未在进程退出前完成；加 `process.on('exit')` + `unlinkSync` 后残留消失。③ Windows 上 `unlinkSync` 可在 `FileHandle` 未关闭时成功删除，删除后继续异步写不报错。④ `app.exit()` 实测不触发 `will-quit` / `quit` / `process 'exit'`，无法用 JS 兜底（当前仓内未使用）。⑤ Windows 下 Node 实测可创建 / 写入 475 字符路径，`MAX_PATH` 风险主要在网络盘或非 NTFS 文件系统。用户已选择 `did-navigate`；退出兜底与范围按推荐（只做 `process 'exit'` 同步 unlink，带「弹框前注册会话」，不做 `statfs` / `MAX_PATH` / `discard` 幂等加固）。**本轮只更新票，未改代码。**
- 2026-12-05 实施（resolved 实现，待真机验收）：按「定案」落地 —— `previewExport.cjs` 新增 `videoSessions` 会话全集（创建入册；commit 成功 / `discard` 的 unlink 完成 / 退出兜底出册），`watchSender` 导航清理改 `did-navigate` 并移除 `isInPlace` / `isMainFrame` 兼容逻辑，`preview:openVideoStream` 重排为「先建会话 + 挂 watcher → 弹保存框 → `fs.promises.open` → 二次核验 `session.closed` → 才进 `videoStreams`」，导出 `cleanupResidualVideoPartsSync()`（只 `unlinkSync`、不关在途句柄）；`main.cjs` 在 `registerPreviewIpc` 后注册 `process.on('exit', cleanupResidualVideoPartsSync)`。锁测：`PreviewVideoStream.test.ts` 替换导航用例为 `did-navigate` 清理 / `did-navigate-in-page` 不误杀，新增「保存框等待期间 `destroyed` / `render-process-gone` / `did-navigate` → `cancelled: true` 且目录为空」「两条活跃会话退出兜底全删、旧 sessionId 写入抛会话不存在」；`VideoExportWiring.test.ts` 静态锁 `did-navigate`、`process 'exit'` 接线与「先挂 watcher 再弹框」顺序（含 `toContain` 防 `indexOf(-1)` 假通过）。验证：两个测试文件 107 例全绿；全量 `vitest run` 499 文件 / 6091 例全绿；改动文件 eslint 通过；`tsc -p tsconfig.test.json` 仅有仓库既有报错，与本票无关。**真机验收待用户**：Windows 导出中直接关窗、macOS 导出中 `Cmd+Q`，目标目录不得残留 `.part`；正常导出 / 取消 / commit 行为不变。
