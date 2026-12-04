# 99 · Electron 流式导出：`.part` 会话退出竞态与导航兼容性缺口

Type: bug
Status: open
Blocked by: none
Related: [96](./96-视频导出长谱末段内存溢出白屏.md)、[62](./62-视频导出文件名带符号无法导出.md)

## 来源与症状

2026-12-05 对[票 96](./96-视频导出长谱末段内存溢出白屏.md)实现（提交 `a374c39`）做代码评审发现，Electron 主进程流式会话 `electron/assets/previewExport.cjs` 在生命周期清理与事件接口上存在三处漏洞，极端路径下仍可能在目标目录留下 `.part` 孤儿文件或在将来版本升级后误杀在途导出。

## 根因

1. **`did-start-navigation` 依赖已废弃的位置参数（兼容性隐患）**：`electron/assets/previewExport.cjs:75-78` 的 `onNavigate(event, url, isInPlace, isMainFrame)` 仅读第 3、4 个位置参数判断 `isInPlace === true || isMainFrame === false`。`node_modules/electron/electron.d.ts:16069-16089` 已将这些位置参数标为 `@deprecated`，现代载荷位于首参 `details.isSameDocument` 与 `details.isMainFrame`。一旦未来 Electron 移除废弃位置参数，`isInPlace` 为 `undefined`，非模态导出期间的 SPA 路由切换就会误删 `.part` 并中断导出。
2. **直接关窗 / 退出时异步删 `.part` 与 `app.quit()` 竞态**：`watchSender` 在 `destroyed` 时 `void discardVideoStream(session)` 异步等待 `session.chain` → `handle.close()` → `unlink`；但 `electron/window/lifecycle.cjs:9-13` 在 `window-all-closed` 时直接同步调用 `app.quit()`（macOS `Cmd+Q` 同理），主进程可能在异步 `unlink` 完成前退出，目标目录残余 `.part`。
3. **弹保存框期间销毁 / 重载的泄漏窗口**：`preview:openVideoStream`（`previewExport.cjs:119-142`）在 `await promptSaveDialog(...)` 与 `await fs.promises.open(...)` **之后**才挂 `watchSender`。若弹框或开文件期间渲染进程已销毁或重载，相关事件已触发完毕，新打开的 `FileHandle`（Windows 下锁定文件）与 `.part` 将无人监听。
4. **补充边界记录**：
   - 空间不足（`ENOSPC`）当前仅在写入达到剩余空间时才会触发（`open` 只建 0 字节 `.part`，开跑前只能立即拦截权限/只读/目录不存在）；
   - 目标路径贴近未开启 Win32 长路径的 `MAX_PATH`（260 字符）时，`${filePath}.part` 多出 5 个字符可能触发开文件失败；
   - 弹保存框等待用户操作期间，进度卡仍显示「正在准备素材…」。

## 修法方向（待调查定案后实施）

1. `onNavigate` 优先读取首参 `details`：`const sameDoc = event?.isSameDocument ?? isInPlace; const mainFrame = event?.isMainFrame ?? isMainFrame;`。
2. `preview:openVideoStream` 在弹框前就跟踪该 `sender` 的导航代次 / 销毁状态，在 `promptSaveDialog` 与 `fs.promises.open` 之后二次核验 `sender` 未销毁且未发生过主框架非同文档导航；若已失效，立刻关闭句柄并删 `.part`，不注册进 `videoStreams`。
3. 在应用退出链路补齐残余 `videoStreams` 清理兜底，同时对 mock `sender`（单测传入的 `{}` / `EventEmitter`）保持防御性兼容。

## 待深入调查（不明确与潜在回退风险）

1. **退出清理与 libuv 异步写入 / 更新重启的安全性（关键）**：
   - `discardVideoStream` 必须先 `await session.chain` 再 `handle.close()` 和 `unlink`；若在 `will-quit` / `before-quit` 直接做同步 `fs.closeSync(fd)`，当 libuv 线程池中恰好有在途 `handle.write(...)` 时关闭 fd 属于 Node.js 未定义行为（可能 `EBADF` 或串写）。
   - 若改用 `will-quit` `event.preventDefault()` 异步等待清理完再重调 `app.quit()`，需确认不会与 `electron-updater` 的 `quitAndInstall()`、macOS `Cmd+Q` 重复触发或系统关机挂起冲突。
2. **`did-start-navigation` 在拦截取消场景的误杀风险**：
   - 需要实测 Electron 38：当页面存在 `beforeunload` 且用户在刷新/关窗确认框点「取消离开」时，或外链/下载被 `will-navigate` 拦截时，`did-start-navigation` 是否仍然会触发？若会触发，仅凭 `did-start-navigation` 会误删正常继续导出中的 `.part`（可能需改用 `did-commit-navigation` 或结合 `did-finish-load` 判断，待实测）。
3. **弹框期间「同页刷新」无法靠 `isDestroyed()` 识别**：
   - 若用户在系统保存框弹出期间通过 DevTools / HMR 触发整页刷新，`webContents` 复用同一实例，`sender.isDestroyed()` 仍为 `false`，但旧渲染上下文的导出已经作废。因此不能只查 `isDestroyed()`，必须在 `promptSaveDialog` 前就记录/监听主框架导航事件。
4. **前置可用空间检查的可行性与副作用（低优先）**：
   - 票 96 记录曾假设「空间不足在开跑前归 `failure: save`」，当前 `open` 建 0 字节 `.part` 只能提前拦截权限/只读；若考虑用 `fs.promises.statfs` 预估空间，需权衡预估成片体积不准（码率波动/VBR）导致误报拒绝导出的风险，以及网络映射盘不支持 `statfs` 的兼容性问题。
5. **防回退底线**：
   - 新增 `sender` 销毁检查、导航跟踪与退出清理时，必须对无窗口 / mock `sender`（`PreviewVideoStream.test.ts` 传入 `{}` 或 `EventEmitter`）保持防御性兼容，不因缺少 Electron 原生方法而抛错；
   - 保持 `PreviewVideoStream.test.ts`、`SaveDialogFileName.test.ts` 与静态宽图 `preview:saveBinary` 零回退。

## 风险门禁（功能回退 / 性能 / 非兼容，执行前必核）

- **[功能回退]**
  - 无窗口 / mock `sender`（`PreviewVideoStream.test.ts` 传入 `{}` 或 `EventEmitter`）必须保持防御性兼容，不因缺少原生属性/方法抛错；
  - 静态宽图 `preview:saveBinary`、`SaveDialogFileName.test.ts` 文件名清洗口径、以及非模态导出期间用户做 SPA 路由切页不得被误判成刷新而删 `.part`；
  - 页面存在 `beforeunload` 且用户取消离开、或拦截外链时，不得误杀在途导出；
  - 退出清理不得吞掉或阻塞 `appUpdate` 的 `quitAndInstall()` 重启安装。
- **[性能]**
  - 退出兜底（如 `will-quit` 等待残余 `session.chain`）只应等待当前至多 1 片 4 MiB 在途写盘，不能无限期挂起应用退出或系统关机；
  - 若做前置空间检查，不得引入明显阻塞 UI 的同步磁盘遍历/探测。
- **[非兼容]**
  - `did-start-navigation` 同时兼容 `details` 对象（`isSameDocument` / `isMainFrame`）与旧位置参数，防未来 Electron 大版本升级静默失效；
  - 严禁在异步 `handle.write` 仍于 libuv 线程池执行时对同一 fd 调 `fs.closeSync`（Node.js 未定义行为）；
  - 留意 Win32 `MAX_PATH`（260 字符）下 `${filePath}.part` 多 5 字符的路径超限，以及网络映射盘 / 跨平台文件系统上 `statfs`（若采用）与 `renameOver` 的差异。

## 锁测

1. `tests/platform/electron/PreviewVideoStream.test.ts`：
   - 新增用 Electron 现代对象形参 `details = { isSameDocument, isMainFrame }` 触发 `did-start-navigation` 的用例，锁住 `isSameDocument: true` 不误杀、`false` 且 `isMainFrame: true` 正确清理；
   - 新增「`showSaveDialog` 等待期间 `sender.isDestroyed()` 变为 `true`」用例，断言不返回活跃会话且目标目录不留 `.part`；
   - 新增主进程退出清理函数（`cleanupAllVideoStreams`）单测，断言在未触发 `destroyed` 时也能把活跃会话全部关句柄并删掉 `.part`。

## Comments

- 2026-12-05 开票：由 `a374c39` 评审立项，本轮仅建票跟踪、暂不改代码。
