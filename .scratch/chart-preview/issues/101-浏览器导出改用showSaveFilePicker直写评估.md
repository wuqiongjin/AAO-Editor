# 101 · 浏览器导出改用 `showSaveFilePicker` 直写评估

Type: grilling
Status: open
Blocked by: none
Related: [100](./100-浏览器OPFS流式导出孤儿残留与abort竞争.md)、[96](./96-视频导出长谱末段内存溢出白屏.md)、ADR-0016 §7

## 来源

2026-12-05 调查[票 100](./100-浏览器OPFS流式导出孤儿残留与abort竞争.md)时顺带评估：浏览器版目前是「编码 → 写 OPFS → `<a download>` → 延迟 revoke」。`<a download>` 没有下载完成信号，OPFS 源文件只能在下次导出时按 24 h 过期清扫；而 Chromium 桌面提供 `showSaveFilePicker()`，可以在导出开始时直接选目标文件并流式写入，完全绕开 OPFS 与下载时序。

## 候选方案

| 方案 | 做法 | 优点 | 代价 |
| --- | --- | --- | --- |
| A. 维持现状（票 100 后） | OPFS + 下载 + 24 h 清扫 | 全浏览器一致；改动最小 | 成片在 OPFS 暂存；Chromium 桌面仍多一次下载动作 |
| B. Chromium 直写 | 导出开始调 `showSaveFilePicker()`，拿 `FileSystemWritableFileStream` 直接流式写 | 无 OPFS 临时文件 / 无清理；与 Electron「先选保存位置」一致 | 仅 Chrome / Edge / Opera 桌面（+ Chrome Android 132+）；Firefox / Safari 无；需瞬时用户激活；浏览器 UX 从「结尾下载」变「开始前弹框」 |

## 待拍板

1. 浏览器版是否接受「开始导出前先弹系统保存框」（与 Electron 对齐）？
2. 若接受：只在支持 `showSaveFilePicker` 的浏览器启用、其余保留 OPFS 回退，是否可接受？
3. 调用点在编码器探测之后，瞬时激活可能过期 → 失败时静默回退 OPFS，是否可接受？

## 实现注意（若拍板 B）

- 必须保留 OPFS 分支，作为 Firefox / Safari / 激活过期 / 用户取消后的回退；
- 用户取消 picker = 取消导出，不建临时文件、不进编码；
- 需要更新 ADR-0016 §7 与 `VideoExportWiring` 静态锁；
- 真机验收覆盖 Chrome / Edge 桌面与 Firefox / Safari 回退。

## Comments

- 2026-12-05 初评：票 100 的清理修复已把「下载中删源文件」止血；直写是体验/架构改进，不是修 bug 的必要条件。用户当前选择「留作后续票」，本轮不做。
