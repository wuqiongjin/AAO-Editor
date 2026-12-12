# 291 · 原生 title 提示统一为自绘气泡

Type: feature
Status: resolved（2026-12-07 实现 + 锁测；`npx tsc -b` 与全量 506 文件 / 6188 测全绿；待用户按票面清单人工验收视觉与播放期手感）
Blocked by: none
Related: [288](./288-原生下拉统一为可复用Select.md) · 原型 [prototype-native-controls.html](../../../prototype-native-controls.html) 第 05 节 · `src/ui/HelpHint.tsx` · `src/pages/workspace/WorkspaceToolRail.css`

## 来源

2026-12-05 全局原生控件盘点 + 原型评审。用户判定：**原生 `title` 提示值得整改**。全仓约 100 处 `title=` 直接挂在原生元素上（另有 `<Dialog title>` / `<AppPageShell.Header title>` 这类可见标题属性，不属本票）。

## 现状

- 提示由 OS 绘制：约 1 秒延迟、灰框、不跟随亮 / 暗主题、长文本不换行、触摸设备没有 hover。
- 已有两套自绘提示，视觉相近但各写一份：
  - `HelpHint`（`ui/HelpHint.tsx:177` 仍带 `title`）：点击展开，`bg-elevated` + border + shadow-lg + 12px + 尖角；
  - `WorkspaceToolRail`（`.wtr__tip`，`WorkspaceToolRail.css:86`）：CSS-only、250ms、贴右侧、可带 `kbd`、禁用态也能悬停。
- 原生 title 与它们并存 = 同类提示两套语言。

## 定案（用户 2026-12-05）

原生 `title` 统一改为自绘气泡。

## 实现口径（本轮建议，待验收）

**接管现有 `title`，不改 100 处源码**——把 `title` 继续当唯一事实源（可访问名、测试 `getByTitle`、JS 失效兜底都靠它），只在悬停时换成自绘气泡：

1. 新增 `ui/TooltipLayer`，在 `App.tsx` 的 `Root()` 里挂**一次**（与 `ThemeSync` 同级；不要塞进 `ProviderTree`，否则每个 DOM 测试都多一层监听）。
2. document 级 `pointerover` / `pointerout` / `focusin` / `focusout` 委托，命中 `closest('[title]')` 时读取文本；`pointerover` **先摘掉该节点的 `title`**（阻止 OS 灰框）再走 300ms 延迟，`pointerout` 用缓存文本恢复 `title`。移动进入子元素时用 `relatedTarget` 包含判断，避免误收 / 误恢复。
3. 焦点触发只显示气泡、**不摘 title**：保住读屏依赖 `title` 作为可访问名的按钮。
4. portal + `position: fixed`：默认上方居中，上方不足翻下；左右夹紧视口 8px；`max-width: 260px` 换行；`pointer-events: none`；`z-index: var(--z-popover)`；不改 `--z-*` scale。
5. 收起：离开 / 失焦 / Esc / 滚动 / `pointerdown` / resize；同一时刻仅一枚。Esc **不要 `stopPropagation`**，Dialog 该关仍关。
6. 视觉抽公共 `.ui-tooltip`（bg-elevated、1px border、shadow-lg、12px 字、8px 圆角、尖角）；`HelpHint` 与工具轨对齐同一组 token，但**位置逻辑各留各的**（点击展开 / 右侧贴边 + 快捷键）。
7. 排除：`HelpHint` 触发钮加 `data-tooltip="off"`（已有点击气泡，避免双弹）；工具轨是自绘提示，不加 title。
8. 禁用按钮的已知缺口：Chrome 下 disabled 控件可能不派发 pointer 事件；沿用工具轨「自己画 tip」的做法，本票不承诺 disabled 原生 title，验收时登记。

## 风险

- React 重渲染可能在悬停期间把 `title` 写回 → 对活动节点挂 `MutationObserver` 观察 `title`，写回即再次摘除并用新文本更新气泡（覆盖 BPM / 计数这类动态 title）。
- 摘除 title 只发生在指针悬停，焦点路径不摘；读屏不受影响。
- 播放画布上方多一层合成层：气泡不用 `backdrop-filter`，只做 opacity / translate，播放期人工冒烟一次。

## 锁测

- 新增 `tests/dom/ui/TooltipLayer.test.tsx`：300ms 延迟、悬停期间 title 被摘除 / 离开恢复、焦点显示但不摘 title、Esc / 滚动 / pointerdown 关闭、同时只一枚、`data-tooltip="off"` 跳过、子元素间移动不闪断。jsdom 无布局 → stub `getBoundingClientRect`，翻转 / 夹紧按内联 style 断言。
- 新增 `tests/static/TooltipLayerWiring.test.ts`：`App.tsx` 只挂一次；气泡 CSS 无 `backdrop-filter`；`HelpHint` 带 opt-out。
- 既有 `getByTitle` 用例**不迁移**（title 仍是源属性）：`AssetsPageNoteSkin` / `ChartDiffLevelInline` / `ProjectCreateCopyLanding` / `ProjectDeleteConfirm` / `ProjectPublishConfirm` / `PreviewDisplayPanel` / `PreviewVideoControls` / `PatternLibraryDrawer` 等；这是选「接管」而非「改 `data-tooltip`」的主要原因。
- 手工：亮 / 暗、150% 字号、屏幕四边贴边翻转、Dialog 内、播放中、`prefers-reduced-motion`。

## 不在本票范围

- `HelpHint` 的点击交互、工具轨的快捷键 / 失效规则不改（分别由 issue 39 / 268 定案）。
- 触摸端长按提示：原生 title 本来就没有，本票不新增。
- 滑杆 / 单选 / 数字 / 复选另票；原型为丢弃件，289–291 验收后删除。

## Comments

- **2026-12-07 实现**：新增 `src/ui/TooltipLayer.tsx`，在 `App.tsx` 的 `Root()` 里与 `ThemeSync` 同级挂一次。document 级 `pointerover` / `pointerout` / `focusin` / `focusout` 委托：指针命中 `closest('[title]')` 后先摘 title、300ms 后 portal 气泡；离开 / 失焦 / Esc / 滚动 / pointerdown / resize 收起；量气泡后 fixed 定位（上方居中、不足翻下、左右 8px 夹紧、窄视口收 max-width）；`data-tooltip="off"` 跳过。焦点路径只显示气泡、不摘 title；鼠标点击引起的 focus 不弹。MutationObserver 覆盖指针态写回（再摘 + 更新文字）与焦点态文字更新；React 条件移除 title 时收起。
- **视觉**：`ui.css` 新增 `.ui-tooltip`（bg-elevated / 1px border / shadow-lg / 12px 字 / 8px 圆角 / 尖角）与 `.ui-tooltip-portal`（fixed + `--z-popover` + pointer-events none，无 backdrop-filter，`prefers-reduced-motion` 关动画）。`HelpHint` 气泡复用 `.ui-tooltip`，触发钮加 `data-tooltip="off"`；`WorkspaceToolRail` 的 `.wtr__tip` 对齐同一组 token（位置 / 快捷键仍自己管）。工程信息弹窗里手写的同类「?」钮（`ProjectDialogs.tsx`，与 HelpHint 同构）也一并 opt-out + 复用 `.ui-tooltip`，否则会与全局气泡双弹。
- **与票面口径的差异**：① `.wtr__tip` 文字色由 `--text` 改为 `--text-muted`、HelpHint padding 由 9/12 改为 7/10，属「对齐公共视觉」的直接结果；② 鼠标点击取焦不弹气泡（`pointerdown` 期间跳过 `focusin`），否则点一下按钮提示就常驻到失焦；③ 8px 圆角是原型定案值，现有 radius token 只有 6 / 10 / 14，已在 CSS 注释登记。
- **锁测**：`tests/dom/ui/TooltipLayer.test.tsx` 14 例（300ms、摘 / 恢复 title、焦点不摘、Esc 不 preventDefault 且冒泡到 window、滚动 / pointerdown / resize、单枚、opt-out、子元素间移动、指针 / 焦点两种 MutationObserver、卸载恢复、翻转 / 夹紧 / 窄视口 max-width）；`tests/static/TooltipLayerWiring.test.ts` 6 例（Root 单挂与顺序、四类委托 + 300ms、fixed / z-popover / 无 backdrop-filter、HelpHint 与 ProjectDialogs opt-out、工具轨 token）。既有 `getByTitle` 用例未迁移。
- **验证**：`npx tsc -b` 通过；全量 506 文件 / 6188 测全绿（`PreviewVideoStream.test.ts` 报 2 条 TS `FileHandle` GC 的既有 uncaught error，单跑该文件同样复现，与本次改动无关）；`npm run test:types` 仍只有三处既有无关失败（SlideBandGeometry / NoteSkin / ShortcutIndexFilter）。**未做浏览器人工验收**：亮 / 暗、150% 字号、四边翻转、Dialog 内、播放期、reduced-motion 仍待用户按票面清单验收。
- **2026-12-07 回修（用户实测）**：`data-tooltip="off"` 原实现把指针事件整只跳过，导致「?」悬停仍弹 OS 原生灰框。现改为**只跳过自绘气泡，`title` 仍先摘除、离开 / 失焦恢复**；opt-out 元素悬停中被键盘聚焦时只还 `title`、不补气泡。DOM 用例 14 → 15（新增「悬停中聚焦不补气泡」）。
- **2026-12-12 缺陷登记（已移入 [298](./298-TooltipLayer点击漏出原生提示与回焦误弹.md) #1 集中跟踪）**：左键点击带 `title` 的元素后，指针留在该元素上会弹原生 title 灰框，而不是自绘气泡（实测于谱面代码弹窗右上角「Bestdori v2」徽标；不点击时正常）。
  - 根因：`pointerdown` 先 `close()` → `restoreTitle()` 把 `title` 写回；指针未离开元素，浏览器不会再派发 `pointerover`，摘除状态不会重建，原生灰框接管。
  - 影响面：所有带 `title` 的元素；不可聚焦的 `span`（徽标、光标行列读数）最明显；`data-tooltip="off"` 的 `HelpHint` / `ProjectDialogs`「?」会在点击后恢复原生 title，与自有气泡叠加。同根因路径还有 Esc / 滚动 / resize / 悬停中被键盘聚焦（`promoteToFocus`）。
  - 修复方向（未实施）：把「收气泡」与「还 title」拆开——指针仍在活动触发元素内时只 `clearTimer() + showTip(null)`，保留 `active / mode / stripped / MutationObserver`；`pointerdown` 命中 active 内部只收气泡；真正 `pointerout` / 卸载才写回 `title`；补锁测（点击后 title 仍被摘除、离开恢复、别处点击正常 close）。
