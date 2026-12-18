# 298 · TooltipLayer 点击漏出原生提示与回焦误弹

Type: bug
Status: resolved（2026-12-12 已实现并锁测；待真实浏览器/Electron 人工验收）
Blocked by: none
Related: [291](./291-原生title提示统一为自绘气泡.md)

## 来源

2026-12-12 票 [291](./291-原生title提示统一为自绘气泡.md) 验收与使用期间发现的两项 `src/ui/TooltipLayer.tsx` 遗留缺陷（其中 #1 原暂记于 291 末尾 Comments，因 291 已归档为 `resolved`，按记账约定合并新开本批次票集中跟踪与闭环）。

---

### #1 · 左键点击带 `title` 元素后，指针留在元素上弹出原生 title 灰框

**症状**：左键点击带 `title` 的元素后，若鼠标指针停留在原元素上不移开，会弹出 OS 原生灰色 `title` 框，而不是自绘气泡（实测于谱面代码弹窗右上角 `Bestdori v2` 徽标；未点击直接悬停时正常）。

**根因**：`TooltipLayer.tsx` 中 `onPointerDown` 直接调用 `close()` → `restoreTitle()`，将先前摘除的 `title` 写回 DOM；因指针未离开元素，浏览器不会再派发 `pointerover`，摘除状态不会重建，悬停超时后原生灰框接管。

**影响面**：所有带 `title` 的元素；不可聚焦的 `span`（如 `Bestdori v2` 徽标、光标行列读数）最明显；`data-tooltip="off"` 的 `HelpHint` / `ProjectDialogs`「?」按钮点击后同样会恢复原生 `title`，与自有气泡叠加。同根因路径还包括 Esc / 滚动 / resize / 悬停中被键盘聚焦（`promoteToFocus`）。

**修法（本轮实现口径）**：把「收起气泡」与「恢复原生 `title`」拆开——指针仍在活动触发元素内部时（内部 `pointerdown` 或 `Escape`）仅调用 `hideBubble()`（`clearTimer() + showTip(null)`），保留 `active / mode / stripped / MutationObserver`；真正 `pointerout` 离开或卸载时才写回 `title`。（`scroll` / `resize` 仍走 `close()`，避免元素移出光标下方未触发 `pointerout` 时 `title` 长期滞留摘除态。）

**锁测**：
- `tests/dom/ui/TooltipLayer.test.tsx`：新增「左键点击触发元素内部只收气泡不还 title，离开后恢复；点别处立刻恢复」，并更新 `Esc` 用例校验 `Esc` 后保持摘除、离开才写回。
- 替代验证（jsdom 无法模拟浏览器 ~1s 原生 `title` 灰框延迟）：人工在谱面代码弹窗点击右上角 `Bestdori v2` 徽标或 `HelpHint`「?」后保持鼠标静止 ≥1.5s，确认不冒出 OS 原生灰框；移出再移入仍正常弹出自绘气泡。

**Status**: resolved

---

### #2 · 关闭弹窗 / 选框归还焦点时误弹触发钮 Tooltip

**症状**：点击顶栏 `{}` 图标打开谱面代码编辑器弹窗（`ChartCodeEditorModal`），再点击弹窗内「关闭」或右上角 `×` 按钮关闭后，鼠标指针明明还在原关闭位置，顶栏 `{}` 图标却立刻弹出「打开完整谱面代码（始终展示整份谱面，与选区无关）」的 tooltip。

**根因**：
1. `TooltipLayer.tsx` 的 `onFocusIn` 仅依赖 `if (pointerDown) return;` 过滤鼠标点击带来的聚焦，而 `onPointerUp` 在 `pointerup` 时即把 `pointerDown` 置为 `false`。
2. `Dialog.tsx` 在挂载/渲染期记录 `openerRef.current = document.activeElement`（打开时点中的 `{}` 按钮），并在卸载清理 `useEffect` 中调用 `openerRef.current?.focus?.()` 归还焦点。
3. 关闭按钮通过 `onClick` 触发关闭；浏览器事件顺序为 `pointerdown` → `pointerup` → `click`。`click` 卸载 `Dialog` 并调用 `.focus()` 时 `pointerDown` 已为 `false`，`TooltipLayer.onFocusIn` 误将其当作键盘聚焦，以 0ms 延迟直接弹出 tooltip。

**影响面**：
- **鼠标点击关闭/选择后必现**：
  - 全站所有由带 `title` 元素打开、且通过 `onClick` 按钮关闭/取消的 `<Dialog>` / `<ConfirmDialog>`（除顶栏 `{}` 外，还包括 `ChartCodeEditorModal` 右上角 `×` 在脏态点取消确认时、`ShortcutsPage` 的节拍吸附/快进退配置入口、`ProjectDetail` 的删除/编辑难度图标、`AudioPage` 的清空音频按钮、`PatternLibraryDrawer` 的保存/删除确认入口等）；
  - `MirrorOptionsCapsule`：胶囊带 `title`，点击面板中任意模式行后在 `onClick` 内执行 `dismiss(); pillRef.current?.focus();`，焦点切回胶囊必现误弹；
  - `Select` / `Popover`：焦点曾进入浮层内再经点击关闭并调用 `btnRef.current?.focus()` / `anchorRef.current?.focus()` 时同样触发。
- **键盘 `Esc` / `Enter` 关闭并回焦**：`<Dialog>`、`BeatSnapCapsule`、`WorkspaceDisplayPanel`、`PreviewDisplayPanel`、`PreviewChartSwitcher`、`useAnchoredMenu`（片段库菜单）、`useCanvasCapsule`（曲线胶囊 / 粘贴胶囊）、`ScopePicker`、`SearchPicker` 在键盘关闭归还焦点到带 `title` 触发钮时，同样会触发 `onFocusIn` 弹出 tooltip。

**修法（本轮实现口径）**：在 `TooltipLayer.tsx` 内按真实交互模态过滤 `onFocusIn`——追踪 `focusTipAllowed`（默认 `false`），仅当 `window` 捕获阶段收到合法焦点导航键（`Tab` / `F6` 及非可编辑控件内的方向键 / `Home` / `End` / `PageUp` / `PageDown`，且无 `Ctrl`/`Meta`/`Alt`）时置位并在下一次 `onFocusIn` 消费复位；`pointerdown`、非导航键（含 `Escape` / `Enter` / `Space`）、`window.blur` 均显式清零；不移除各弹窗/浮层的无障碍焦点归还。

**锁测**：
- `tests/dom/ui/TooltipLayer.test.tsx`：新增 `Dialog` 点击「关闭」归还焦点、`Escape` 关窗归还焦点、胶囊选项点击回焦、输入框内方向键后程序化回焦、无导航键初始聚焦 5 条回归断言，以及既有 `Tab` 导航聚焦与静态接线测试 `tests/static/TooltipLayerWiring.test.ts`。
- 替代验证（jsdom 无法覆盖真实浏览器跨窗体合成点击 / `:focus-visible` 时序）：人工验收清单——① 顶栏 `{}` 点开谱面代码弹窗后点击「关闭」/`×` 或按 `Esc`，确认 `{}` 不弹 tooltip；② `MirrorOptionsCapsule` 点击切换镜像模式不弹 tooltip；③ 随后按 `Tab` 移向邻近带 `title` 按钮，tooltip 正常弹出。

**Status**: resolved

---

## Comments

- **2026-12-12 实现与验证**：改动 `src/ui/TooltipLayer.tsx`（新增 `hideBubble`、`closeIfDetached`、`isFocusNavKey`、`window` 捕获阶段 `pointerdown`/`keydown` 与 `blur` 监听）与 `tests/dom/ui/TooltipLayer.test.tsx`（共 20 例）。`npx tsc -b`、改动文件 `eslint` 及全量 `npm test` 均通过。
