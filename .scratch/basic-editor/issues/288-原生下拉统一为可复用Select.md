# 288 · 原生下拉统一为可复用 Select（A 方案：盒式触发 + 菜单浮层）

Type: feature
Status: resolved（2026-12-05 实现 + 锁测；全量 502 文件 / 6120 测全绿；Chromium 实测亮/暗、字号 150%、320px 面板右缘与播放期均通过；待用户人工验收视觉手感）
Blocked by: none
Related: [206](./206-显示面板切语言选项文案残留与选项窄收敛.md) · `src/ui/panelLayout.ts` · `src/ui/usePanelFollow.ts` · `src/ui/useDismissOnOutside.ts` · `src/settings/ShortcutConfig.ts`

## 来源

2026-12-05 用户要求盘点全局下拉列表，统一美化。用户判断"大部分还是原生 `<select>`，非常丑"，要求先调查、不写代码，并用原型对齐方向。

原型（丢弃件：`prototype-controls.html` + `src/app/prototype/`）给出 A/B/C/D 四套视觉语言，用户评估后**定案 A**（见 `## 定案` 与 `## Comments`）。

## 现状盘点（15 处原生 `<select>`）

| 文件 | 行 | 实例数 | 选项数 |
| --- | --- | --- | --- |
| `src/pages/settings/SettingsPage.tsx` | 554 / 574 | 2 | 2 / 3 |
| `src/pages/workspace/WorkspaceDisplayPanel.tsx` | 本地 `Select` 76（`<select>` 85）；使用于 234 / 267 / 275 / 322 | 4 | 2–4 |
| `src/pages/preview/PreviewDisplayPanel.tsx` | 本地 `Select` 176（`<select>` 185）；使用于 1043 / 1051 / 1103 / 1111 / 1229 | 5 | 2–6 |
| `src/pages/preview/VideoExportControl.tsx` | 本地 `Select` 61（`<select>` 71）；使用于 433 / 444 / 516 | 3 | 2–3 |
| `src/pages/projects/components/ProjectHub.tsx` | 310 | 1 | 4 |

- 三份本地 `Select` 实现一致（受控值 + `String()` 转换 + `aria-label`），是同一段代码的复制。
- 唯一的大列表（官方选曲的乐队筛选，115 项）已改用 `ui/SearchPicker`；剩下全是 **2–6 项的小列表**，不需要搜索。
- **12 / 15 处位于会自己"点外关"的浮动面板里**（`wdp__panel` 4、`pdp__panel` 5、`pvex__panel` 3）——这是本票最大的回退风险来源，见自检 P0-1。

## 症状与根因

- **弹层归 OS**：`<option>` 弹层不受 CSS 管——Windows 上是白底系统菜单、无主题 hover、不可限高、最长选项撑宽触发框、暗色主题下与 app 浮层不是一套色。
- **触发框四套尺寸**：`.select-control` 34px（`AppShell.css:2555`）/ 显示面板覆写 28px（`WorkspaceDisplayPanel.css:142`、`PreviewPage.css:431`）/ `.pb-sort select` 26px（`ProjectsPage.css:156`）/ `.dialog-field select` 32px（`ui.css:287`，当前已无消费方）。
- **字号声明失效**：`.app-shell select { font: inherit }`（`AppShell.css:35`，权重 0,1,1）压过 `.select-control` 的 `font-size`（0,1,0）→ 实测设置页两个 select 都是 **14px**，面板里设计值 11px 从未生效。同样机制也压 `.number-control`。
- **宽度随内容漂移**：同一面板内「界面语言」98px、「界面字体」143px；右缘虽对齐，但触发钮宽度不齐。
- **箭头是 OS 画的**，与全站 lucide `ChevronDown` 不是一套。
- **死样式**：`.dialog-field select`、`.skin-item select`（`AppShell.css:1546`）无消费方。

## 定案（用户 2026-12-05）

**A 方案：盒式触发 + 紧凑菜单浮层。** 触发钮保持"这是个可编辑值"的边界感；弹层走自家菜单壳，宽度贴合内容。

| 部位 | 规格 |
| --- | --- |
| 触发钮 | 高 32px（面板内允许 28px 紧凑档）、1px `--border`、`bg-inset`、圆角 6px、字号 12px、右端自绘 `ChevronDown`（打开旋转 180°）、聚焦 accent 描边 + `--focus-ring` |
| 浮层壳 | 复用 `.pp-menu__panel`：`bg-elevated` + `--border` + `--shadow-lg` + 圆角 10px + 内边距 4px；portal + `panelLayoutFor` 贴边定位 |
| 行 | 30px 高、12px 字、圆角 6px；hover / 键盘高亮 `bg-hover` |
| 选中 | `accent-text` + 600 字重 + 右侧对勾（不用圆点、不加整行重底） |
| 宽度 | 触发钮量出的**像素宽**作内联 `min-width` + `width: max-content` + `max-width: 260px`（原型 A 实测值）；**不设固定下限**，短选项就窄。注意 portal 是 `position: fixed`，写 `min-width: 100%` 会按视口解析成 100vw |
| 限高 | `max-height: 280px` 滚动，↑↓ 高亮跟随滚动 |
| 交互 | 点击开/关、点外关、Esc 关、↑↓ 移动、Enter 选中、打开时高亮落在当前值；焦点**始终留在触发钮**（见 P1-8） |

**被否掉的选项**（用户明确）：D 的浮层加宽到 220–320px → 文本不长、留白过多；选中用圆点 → 不如对勾清楚；B 的幽灵触发（去框）不作为取值控件基底。

## 自检：既有耦合与风险（2026-12-05）

按"会直接坏 / 会回退 / 只是口径"排序。前四条是**落地前必须先修的地基**，否则下拉在主要使用点上直接不可用。

### P0-1 · 宿主浮动面板会先自关，选项点不中

- `WorkspaceDisplayPanel.tsx:454`、`PreviewDisplayPanel.tsx:942` 都是 `useDismissOnOutside(open, close, [btnRef, panelRef])`；`VideoExportControl.tsx:345-355`、`StaticExportControl.tsx:100-112` 各自内联了一份 `mousedown` 版本。
- 选项浮层 portal 到 `body` → pointerdown 目标不在这些 ref 里 → **宿主面板先收起**（`wdp` 是 `hidden` 保活、其余卸载）：前者留下一个失去宿主的孤岛浮层，后者 click 落在已摘除节点。两种都等于"点选项没反应"。`VideoExportControl.tsx:341-344` 的注释记的正是同一类缺陷（"弹窗里点什么都是关窗、且那个控件根本没生效"）。
- 修法：`useDismissOnOutside` 增加"忽略 `[data-popover-layer]` 内节点"，`Select` 浮层挂该属性；两处内联实现收敛到同一钩子（或至少加同一判断）。
- 附带：`wdp` 收起只是加 `hidden`（组件仍挂载），触发钮还在 DOM 里 → 宿主收起时浮层也要一并收起/隐藏（`Select` 监听触发钮 `offsetParent === null`，或由宿主传入受控 open）。
- 锁测：在 `wdp` / `pdp` / `pvex` 里打开下拉并点选项 → 宿主面板仍在、值已写入。

### P0-2 · 触发钮聚焦时全局快捷键会误触发

- `isEditableTarget`（`src/settings/ShortcutConfig.ts:252`）只豁免 `INPUT / TEXTAREA / SELECT / contentEditable`。换成 `<button role="combobox">` 后，聚焦触发钮按 `f/g/a/s/d/w/c/v/t/q/k/b/r` 或空格，会切工具 / 播放（`useShortcutDispatch.ts:56`、`AppShell.tsx:83`）。
- 同时也是**用户最容易踩的路径**：点开下拉后按首字母想跳选项，结果切了工具。
- 修法：`isEditableTarget` 增加 `el.closest('[role="combobox"]')`（或给触发钮与浮层加 `data-shortcut-scope`）；同步 `ProjectHub.tsx:218`、`ProjectsPage.tsx:270` 两处方向键守卫，以及 `tests/static/ProjectsKeyboardGuard.test.ts` 的源码断言。
- 锁测：`isEditableTarget` 单测 + DOM（聚焦触发钮按 `f` 不切工具）。

### P0-3 · `Dialog` 的 Esc 会被触发钮永久挡住

- `Dialog.tsx:77` 只看 `e.target.closest('[data-esc-layer]')`，**不看是否展开**。`NumberField` 那种常挂是安全的（它自己吞 Esc 并 blur）；触发钮若常挂，弹窗里就再也关不掉。
- 修法：`data-esc-layer` **只在展开时**挂；Esc 由触发钮的 `onKeyDown` 处理并 `stopPropagation`（此时 Dialog 已让位）。
- 锁测：`Select` 放进 `Dialog`，第一次 Esc 只关浮层、第二次关弹窗。

### P0-4 · 滚动时浮层停在原地

- `usePanelFollow` 只监听 `resize`（`src/ui/usePanelFollow.ts:27`），不处理滚动；而 `wdp__panel` / `pdp__panel` 都是 `overflow-y: auto`（`WorkspaceDisplayPanel.css:52-60`、`PreviewPage.css:329-334`），设置页整页也滚。原生 select 一滚就收。
- 修法：展开时监听 `scroll`（capture），来自浮层自身的滚动忽略 → 关闭（首选，同原生）或重定位。

### P1-5 · 定位只有"左下"，没有翻转与对齐

- `panelLayoutFor` 返回的 `width` 是**固定目标宽 288 / 下限 160**（为 ScopePicker / SearchPicker 定的）。直接套到下拉上，面板就是 288 宽 —— 正是用户否掉的 D 形态。`Select` 只能用它的 `top/left`，宽度交给 CSS（`max-content` + `max-width: 260`），或给它加一个"已量宽度"入参。
- 同一函数只做 `align: left|right` 的水平夹取、且 `top` 固定 `rect.bottom + 4`：贴右缘的触发钮用 `left` 对齐会和右缘对不齐（A 原型是右对齐）；设置页滚到最后几行时面板会顶出视口底部。`ProjectBits.Menu` 的 `placement: up|down` 已有现成算法可参照。
- 修法：`Select` 暴露 `align`（默认 `right`）+ 纵向空间不足向上弹；`max-height` 按可用空间钳制（`min(280, 视口余量)`）。

### P1-6 · 浮层壳的 `min-width: 200` / `padding: 4` 会打架

- `ScopePicker.tsx:50-52` 已踩过：壳的 `min-width` 因注入顺序压过页面覆写，只能内联 `minWidth: 0`。`Select` 同样只能内联写像素 `minWidth`（触发钮宽）：既绕开壳的 200 下限，也绕开 `position: fixed` 下 `100%` = 100vw 的坑。
- 另：`WorkspaceDisplayPanel.css:3` 是 `@import '../projects/ProjectsPage.css'`，壳下沉要一并改；`PreviewDisplayPanel.tsx:50-51` 的 import 顺序是 `PreviewPanelAnchorWidth.test.ts` 的前提，见 P1-7。
- 另：`.settings-row .select-control`（`AppShell.css:2454`）与 `wdp` / `pdp` 的 28px 覆写（`WorkspaceDisplayPanel.css:142`、`PreviewPage.css:431`）都挂在旧类上；替换时不改这两处，行内 flex 口径与紧凑档会一起丢。

### P1-7 · 测试面比票里原先写的更宽

- 依赖 `getByRole('combobox')` / `toHaveValue` / `fireEvent.change` 的还有：
  - `tests/dom/pages/ProjectsPageSort.test.tsx:99-100`
  - `tests/dom/pages/ProjectHeroAnchor.test.tsx:111-112`
  - `tests/dom/preview/VideoExportFlow.test.tsx:277 / 423 / 437 / 462 / 471`
  - `tests/dom/workspace/WorkspaceDisplayPanel.test.tsx:158 / 170`
  - `tests/dom/preview/PreviewDisplayPanel.test.tsx:146-147 / 294`
- `tests/static/PreviewPanelAnchorWidth.test.ts` 把 `SHELL_CSS` 写死为 `src/pages/projects/ProjectsPage.css`（14-15 行），并锁 `.pp-menu__panel` 的 border / padding 与 import 先后（45、65、72-79 行）——**壳下沉会让它直接抛错**，必须随迁移一起改。
- `VideoExportFlow.test.tsx:462` 断言三个 combobox 的 `aria-label` 顺序，`Select` 的标签不能挪到外层。

### P1-8 · 无障碍与交互口径要写死

- 焦点留在触发钮：行 `tabIndex={-1}` + `onMouseDown={e => e.preventDefault()}`；触发钮用 `aria-activedescendant` 指当前高亮，`aria-controls` 指浮层。**原型里把焦点丢进面板的写法不能照搬**。
- 键位口径：关闭态 ↑↓ 打开并高亮当前值；展开态 ↑↓ 移动、Home/End 跳首尾、Enter/Space 选中并 `preventDefault`（否则会再触发 button 原生 click 变成"选了又关/开了又选"）；Esc 只在展开时拦截并 `stopPropagation`，关闭态放给 Dialog。
- 原生 type-ahead（首字母跳转）会丢失——明示接受；关闭态 ↑↓ 改为"打开并高亮当前值"（原生会直接改值）。
- 补齐 `options[].disabled`、未知值的回落显示、长标签 `ellipsis + title`、整控件 `disabled`。

### P1-9 · 结构与语义

- `ProjectHub.tsx:308-315` 的排序下拉包在 `<label>` 里；`<button>` 不是 labelable，标签文字点了没反应。改成 `div` + `aria-labelledby`。
- 同一个 `Select` 要同时服务字符串与数字值（`TimePrecision` / `PinchMode` / 画质档），泛型与 `String()` 比较必须与三份旧实现一致，避免"选中了但值没写回"。

### P2-10 · 性能与层叠

- 播放中在画布上方开浮层，新增合成层可能复现 issue 87 / 260 那类卡顿（`useDismissOnOutside` 正是为去掉全屏 scrim 而生）。浮层不要 `backdrop-filter`，阴影用现成 token；加一条播放期 Playwright 冒烟。
- 每实例只在展开时挂监听，portal 开时建、关时拆，无全局常驻监听；15 处替换不构成可测渲染开销。
- 浮层入场动画要接 `prefers-reduced-motion`（`ui.css` 已有 dialog 的先例）；`--ui-type-scale` 拉到 150% 时 30px 行高 / 132–172px 触发宽度会变紧，验收要覆盖字号档。
- 无 schema / IPC / 存储变更，Electron 与 web 走同一 DOM。

### P2-11 · 流程

- 用户 2026-12-05 定：不新开 effort，本票归档进 `basic-editor`（288），并同步 `map.md` 决策索引；不再需要单独的 `map.md` / `spec.md`。
- ADR-0003（工作台 UI 与配置系统）未规定控件视觉，**无需改 ADR**；若日后要把控件语言抬成规范，再另立 ADR。
- 原型目录在 `src` 下，会进全仓静态扫描：已实测踩到 `ChartDurationWiring.test.ts` 把原型里的 `useState(30)` 认成谱面时长（已改 45）。落地前必须删；要保留就不要再写业务字面量。

## 实现落点

分三段落地，前一段不绿不进下一段：

1. **地基（不改视觉）**：`useDismissOnOutside` 的 `[data-popover-layer]` 忽略、`isEditableTarget` 的 combobox 豁免、两处内联 dismiss 收敛、`Dialog` Esc 条件化；`.pp-menu__panel` / `.pp-menu__item` 从 `ProjectsPage.css` 下沉到 `ui/`（改 `WorkspaceDisplayPanel.css:3` 的 `@import`，同步 `PreviewPanelAnchorWidth.test.ts`）。
2. **新建件**：`src/ui/Popover.tsx`（portal + 对齐/翻转 + 滚动关 + 点外关 + Esc + 焦点归还）＋ `src/ui/Select.tsx`（受控单选，A 规格；API 见 P1-8）。替换 15 处，删除三份本地 `Select`；`ProjectHub` 的 label 结构改 div。
3. **清理与收敛（可拆后续票）**：删 `.pb-sort select` / `.dialog-field select` / `.skin-item select` / `.select-control` 及面板覆写；`SearchPicker`、`ScopePicker`、`ChartSwitcher`、`PreviewChartSwitcher` 迁 `Popover`——这批各有既有测试与行语义，建议单开票，不进本票验收。

## 锁测

1. **新增 `tests/dom/ui/Select.test.tsx`**：打开/选中回调（字符串与数字值各一）、点外关、Esc 关且焦点未离开触发钮、↑↓ Enter、Home/End、禁用态与禁用项、`maxRows` 限高（jsdom 无 `scrollIntoView`，按 `aria-activedescendant` 断言）、未知值回落。
2. **嵌套/焦点专项**：
   - 在 `WorkspaceDisplayPanel` / `PreviewDisplayPanel` / `VideoExportControl` 内打开并点选项 → 宿主不自关、值写入（P0-1）。
   - `Select` 置于 `Dialog` 内：Esc 分两级（P0-3）；Tab 不进入浮层（焦点留触发钮）。
   - 聚焦触发钮按 `f` / 空格 → 不触发工具/播放（P0-2）。
   - 滚动宿主面板 → 浮层关闭（P0-4）。
3. **改造既有 DOM 测试**（原生 select 的 `toHaveValue` / 常驻 `option` / `fireEvent.change` 全部失效）：`WorkspaceDisplayPanel`、`PreviewDisplayPanel`、`ProjectsPageSort`、`ProjectHeroAnchor`、`VideoExportFlow`（含 462 行的顺序断言）。
   另补：`SettingsPage` 的界面语言 / 界面字体两处目前**没有任何 DOM 覆盖**，在 `SettingsPageFlatSidebar.test.tsx` 里加"点开浮层选值 → 写回 settings"的用例。
4. **静态锁测**：新增 `tests/static/NoNativeSelect.test.ts`（`src/**/*.tsx` 不得出现 `<select`）。同步删除 6 处局部禁止（`BandFilterPicker` / `CurveOptionsWiring` / `EditInfoDialogNoRawInput` / `NewProjectSourceCopy` / `NumberInputDraft` / `PreviewBinarySaveWiring`）与 `VideoExportWiring.test.ts:333` 的 `.select-control` 断言（改为断言 `ui/Select`）；更新 `PreviewPanelAnchorWidth.test.ts` 的壳路径与前提；更新 `ProjectsKeyboardGuard.test.ts` 的放行口径。
5. **Playwright / 人工验收**：亮色 + 暗色各打开一次；界面字号 150% 下开一次（不挤、不裁）；确认浮层面色与 `.pp-menu__panel` 一致、hover 可辨、超长选项（「极精确（0.001 秒）」）不被裁、320px 侧栏面板内贴右缘不溢出；设置页滚到底部时浮层向上弹；键盘全流程（Tab → Enter → ↑↓ → Enter → Esc）；播放中打开下拉无额外卡顿（P2-10）。

## 不在本票范围（待另开票）

同轮调查发现的其他原生件，方向未定，不混进本票：

- `input[type=range]` **11 处**：全站只有 `accent-color`，无 track / thumb 定制（`AssetsPage:368`、`AudioPage:447`、`PreviewDisplayPanel:277/346`、`PreviewStaticToolbar:48`、`SettingsPage:97`、`CurveConfigPanel:124`、`WorkspaceDisplayPanel:112`、`PlayBar:277`、`CompactAudio:135/155`）。
- 数字输入：`NumberField`（`.number-control` 显示原生步进器）与 `PlaybackRate` / 预览音符速度（隐藏步进器）口径分裂；设置弹窗里的裸 `input[type=number]` 又是一套。
- 单选 `radio` 3 处（`PatternImportDialog.tsx:108`）只用 `accent-color`。
- 复选框 1 处（`CrashBoundary.tsx:101` 崩溃页）。
- 原生 `title` tooltip **161 处**：OS 灰框、不可主题化，与 `HelpHint` 自绘气泡并存两套语言。

## Comments

- **2026-12-05 调查与原型**：四套变体同一页切换（`?variant=A|D|B|C`）——A 盒式触发 + 紧凑浮层；D = A 触发 + B 浮层（推荐稿）；B 幽灵触发 + 宽浮层；C 小列表分段化。用户结论：**A 效果更好**；D 浮层过宽、文本不长导致大量空白，圆点不如图对勾。
- 实测数据（Chromium 1280px，设置页）：两个原生 select 均为 34px 高 / 计算字号 14px / `bg-inset`；工程排序 select 为 26px 高 / 12px 字 / 白底。三处高度不一致。
- **2026-12-05 归档**：按用户要求从临时 effort `ui-controls` 并入 `basic-editor`，编号 288（`ui-controls` 目录已删）。
- **2026-12-05 自检**：复核出 4 条 P0（宿主面板自关吞点击、全局快捷键误触发、Dialog Esc 死锁、滚动不跟随）与 7 条 P1/P2；已把票从"换组件"修正为"先修地基再换"。同时修正实例数 16→15、补全受影响的测试清单与壳下沉的静态锁依赖。票只做下拉，滑杆/数字/单选/tooltip 另开票；原型为丢弃件，正式落地前整目录删除。
- **2026-12-05 实现**：`ui/Popover` + `ui/Select` 落地，15 处替换完毕，三份本地 `Select` 与死样式删除；原型目录已删。`npx tsc -b` / `npm run build` 通过，全量 502 文件 / 6120 测全绿；`npm run test:types` 的失败仍是三处既有无关用例（SlideBandGeometry / NoteSkin / ShortcutIndexFilter）。
- **2026-12-05 浏览器实测**（Chromium）：亮/暗面、字号 150%（触发钮 132×32 / 行 30px / 18px 字不裁）、320px 面板在 1280 与 980 视口右缘均不溢出、设置页底部向上翻转、键盘 Esc→Enter→↓→Enter 写回、宿主 hidden 后无 portal 孤儿（补 `blur + getClientRects` 兜底）、播放中开浮层帧间隔仍 60fps 且无长任务。票面提到的「极精确（0.001 秒）」文案不在当前 i18n 中；现网最长选项（「Noto / 思源黑体」「0.001 秒」）实测不裁，超过 260 上限才走 ellipsis + title。
- **与票面的两处口径差异**：① Esc 由 `Popover` 的 window 捕获层统一接管（仍是「只在展开时拦截 + stopPropagation」，但不在触发钮 `onKeyDown` 里；该分支已删，避免不可达代码）；② `ProjectHub` 用 `div` + `Select` 的 `aria-label`（与 `aria-labelledby` 等价，读屏名仍是「排序」）。P2-10 的「播放期 Playwright 冒烟」以临时脚本执行（仓库无 e2e 目录，未新增常驻测试）。
- **2026-12-05 后续判断**（原型 `prototype-native-controls.html`）：用户判定滑杆 / 单选保持原生、不整改；数字输入选方案 B → [289](./289-原生数字输入统一为两侧步进.md)，复选框 → [290](./290-崩溃页原生复选框自绘.md)，原生 `title` → [291](./291-原生title提示统一为自绘气泡.md)。
- **2026-12-05 宽度口径修正**：用户实测发现触发钮全部顶到 `min-width: 132px`（「多彩」「高清」这类短值留白偏多），决定改回**按最宽选项自适应**（原生 select 的口径，换值时宽度不跳）。落点：`.ui-select` 从 `inline-flex` 改为 `inline-grid` + `grid-template-columns: minmax(0, 1fr)`，新增 `.ui-select__sizer`（全部选项文案各占一行、`height: 0` 裁掉、`aria-hidden`）与触发钮同格叠放，轨道宽 = 最宽选项 + 触发钮留白（1px 边框 ×2 + 左 10 + 右 9 + 间隙 8 + 箭头 13 = 42px）；`.ui-select` 保留 76px 下限 / 172px 上限（长选项仍 ellipsis + title），触发钮改 `width: 100%` + `box-sizing: border-box`。浮层 `min-width` 仍取触发钮实测宽、宽度仍 `max-content`，菜单不会被压窄。
- 实测（Chromium 1280，亮色）：设置页 86 / 121（改前 132 / 132，因两项最宽选项分别是 `English`、`Noto / 思源黑体`）；工作台显示面板 76 / 88 / 76 / 90，右缘仍对齐、无裁切；`--ui-type-scale: 150%` 下 78 / 111 / 78 / 114，行内不溢出。锁测：`tests/dom/ui/Select.test.tsx` 增「宽度探针渲染全部选项（含禁用项）+ 对读屏隐藏 + 触发钮只显示当前值」。
