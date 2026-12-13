# 304 · 粘贴越界与含 BPM 时间轴风险 Toast 提示

Type: grilling
Status: resolved（2026-12-13 已实现、双轴评审修复并锁测，待页面验收）
Blocked by: none
Related: [73](./73-粘贴越出谱面末端应拒绝整组.md) · [142](./142-末条BPM为负的处置.md) · [186](./186-片段粘贴与BPM模式.md) · [302](./302-片段含BPM粘贴幽灵预览滑条带体未按倒流区折返.md) · [ADR-0010](../../../docs/adr/0010-负数BPM与倒流区.md) · [ADR-0023](../../../docs/adr/0023-片段收藏的载荷与存储边界.md)

## 来源

2026-12-13 用户发起 `/grill-with-docs` 讨论：片段库粘贴含负 BPM 的片段时，在「无法粘贴」与「粘贴位置后面还存在音符，导致后续音符时间轴偏移、影响音符与音频节拍对齐」等场景下是否应增加 Toast 提示，并排查其余未考虑到的高风险场景。

## 症状 / 现状

1. **越界拒绝静默**：`ToolActionMatrix.ts`（`clickOps` paste 分支）与 `NoteReplacementRules.ts`（`pasteChartNotes`）在整组越出 `chartEndBeat`（`rejected: 'past-end'`）时只返回 `[clearSel]`，无任何 UI 反馈（[issue 73](./73-粘贴越出谱面末端应拒绝整组.md) 当时将气泡/状态栏反馈记为未做）；同时幽灵预览不做越界隐藏，导致“预览可见、点击无反应”。
2. **负 BPM 片段额外容易撞 `past-end`**：倒流区片段在作者轴（beat）上跨度可能很大，而 `pasteChartNotes` 按粘贴前目标谱面的 `chartEndBeat` 比较 `groupMaxBeat(pasted)`。
3. **含 BPM 粘贴改写时间轴无提醒**：在 `含 BPM` 模式下把带 BPM 变化的片段贴在既有音符之前，会改变后续音符在时间轴上的秒数（负 BPM 会倒扣秒数甚至折返），破坏与音频的节拍对齐，但当前没有任何引导提示可切换 `不含 BPM` 模式。
4. **负 BPM 粘贴的高风险边缘后果缺少即时反馈**：
   - 片段以负 BPM 结尾且后续无正 BPM 接住 → 谱面变成「末条 BPM 为负」（Bestdori OOM 崩溃；目前仅 `BpmTail.ts` + `render.ts` 染红线与数字）；
   - `startBpm < 0` 且成为或覆盖「首条 BPM（时间原点）」 → 导入/Apply 硬拒绝；
   - 负 BPM 倒扣时间过多，导致新粘贴音符或既有音符掉入 `t < 0`（首条 BPM 之前的击打物：画布不可见、不可选、不发声，仍计 combo）。

## 定案（用户 2026-12-13 拍板）

### 1. 无法粘贴（`rejected: 'past-end'`）

- **Q1 = A**：仅当 `pasteChartNotes` 返回 `rejected === 'past-end'` 时弹 `warn` Toast（5s），**片段粘贴与剪贴板粘贴共用**；鼠标点击与 `Ctrl+V`（`execPaste`）同口径。因点击轨道外、时间原点之前或 END 之外导致 `pos === null` 时幽灵已隐藏，维持静默。
- **Q2 = A**：维持现有 `groupMaxBeat(pasted, beatDisplay) <= chartEndBeat` 校验口径不变（不修订 ADR-0023 §2 落点规则），仅通过 Toast 向用户解释“超出当前谱面长度，可先延长谱面时长”。

### 2. 粘贴成功后的 4 类 BPM / 时间轴风险提示（Q3 = A2+B2, Q4 = 1/2/3, Q5 = A, Q6 = A, Q9 = A）

仅在**本次粘贴新引入或实际触发**该风险时提示（Q9 = A，避免旧谱原本已处于尾部负 BPM 等历史状态时每次无关粘贴都误报）：

| 优先级 | 场景 | 触发判据（`notes` vs `newNotes`） | 语气 / 时长 | 术语与核心信息 |
| --- | --- | --- | --- | --- |
| 1 | **首条 BPM 为负** | 本次实际写入了 BPM，且粘贴后 `indexOfFirstBpm(newNotes)` 的 `bpm < 0`（粘贴前并非负首条，或该首条属于 `written`） | `danger`（5s） | 首条 BPM（时间原点）为负，导出/导入将被拒绝 |
| 2 | **末条 BPM 为负** | 本次实际写入了 BPM，且粘贴后 `indexOfTrailingNegativeBpm(newNotes) >= 0`（粘贴前并非负末条，或该末条属于 `written`） | `danger`（5s） | 末条 BPM 为负，Bestdori 实机无法打开（可在后续补一条正 BPM） |
| 3 | **音符落入 `t < 0` 隐身区** | 本次新写入/改动的击打音符（`i ∈ written` 且非 BPM/System/Opaque）存在可见连接点/音符时间 `< -1e-6`，或粘贴前 `t >= -1e-6` 的原谱面音符在粘贴后变为 `t < -1e-6` | `warn`（5s） | 部分音符落入时间原点之前（`t < 0`），将不可见且不发声 |
| 4 | **后续音符时间轴偏移** | `含 BPM` 模式实际写入了 BPM，且在粘贴后仍**原引用保留**（未在本次覆盖/改写，即 `original.has(n)`）的 `beat > anchorBeat` 原谱面击打音符中，至少有一条（按 `trueBeat(..., beatDisplay)` 计）的秒数发生偏移（`\|t_after - t_before\| > 1e-6`） | `warn`（5s） | 已写入 BPM，后续音符时间轴位置已改变，可能影响节拍对齐；若只需音符可切为「不含 BPM」 |

### 3. 展示、频次与文档边界（Q6 = A, Q7, Q8, Q10 = A）

- **单条裁决（Q6 = A）**：沿用 `ToastHost` 单槽位机制，单次粘贴命中多项时按上表优先级只输出最高优先级 1 条。
- **连续粘贴（Q7）**：持工具态连续粘贴每次命中均正常刷新 Toast（重置计时、不跨次去重隐藏）。
- **只读与交互入口（Q7）**：鼠标点击粘贴与 `Ctrl+V`（`execPaste`）走同一 `clickOps` 通路；`readOnly` 谱面仍优先走 `onReadonlyReject`，不误弹粘贴提示。
- **术语与文档（Q8, Q10 = A）**：中文/英文 i18n 严格使用 `CONTEXT.md` 规范词 **`含 BPM`** / **`不含 BPM`**；本票不修改 `CONTEXT.md`、不新建 ADR，也不改动 `ADR-0023` 数据/落点规则。

## 实现落点（拟）

1. **纯逻辑分析与 `MatrixOp`**：
   - `src/chart/editing/ToolActionMatrix.ts`：
     - `MatrixOp` 新增纯数据指令 `{ t: 'toast'; key: PasteToastKey; tone: 'warn' | 'danger' }`（保持 `src/chart/editing/` 零 UI 依赖）。
     - `clickOps` 的 `paste` 分支在 `rejected === 'past-end'` 时追加 `past-end` toast op；粘贴成功时调用独立纯辅助函数（`src/chart/editing/PasteWarning.ts` 的 `resolvePasteWarning`）计算最高优先级告警并按需追加 toast op。
     - 坐标时间计算严格复用 `AudioTiming.ts` 的 `getBpmEvents` + `beatSecondsAt` 与 `ChartEndBounds.ts` 的 `trueBeat`、`visibleConnections`、`BpmPredecessor.ts` 的 `indexOfFirstBpm`、`BpmTail.ts` 的 `indexOfTrailingNegativeBpm`，禁止在编辑层另写第二套 BPM 累加或前驱/末条规则。
2. **画布接入**：
   - `src/chart/components/canvas/FinalVirtualCanvas.tsx`：`applyOps` 消费 `op.t === 'toast'`（在非 `readOnly` 下调用 `showToast(t(op.key), op.tone)`）。
3. **国际化文案**：
   - `src/i18n/messages/zh-CN.json` 与 `src/i18n/messages/en.json`：对称新增 5 条 `pasteToast.*` 键（`pastEnd` / `firstBpmNegative` / `trailingBpmNegative` / `notesBeforeOrigin` / `timelineShifted`）。
   - 注意按钮文案对齐：`patternPaste.withoutBpm` 在中文为 `"不含 BPM"`、在英文为 `"No BPM"`（`en.json:1049`），`timelineShifted` 提示中的引导词须分别与之一致。

## 自检记录（2026-12-13）

### 1. 与既有设计 / 文档 / ADR 匹配度

- **ADR-0008（工具交互机制）**：保持粘贴失败（`past-end`）仍清选区（§2 原则 6）且粘贴态继续驻留；鼠标与 `Ctrl+V` 共用 `clickOps`，纯逻辑层零 UI 依赖。
- **ADR-0010（负数 BPM 与倒流区）& issue 142 / 62 / 63**：首条/末条 BPM 判据直接复用 `indexOfFirstBpm` 与 `indexOfTrailingNegativeBpm`；`t < 0` 判据对齐 `isBeforeOrigin`（时间 < 0 即判定线下方不可见、不键音、不进选区），继续坚持“不拦截负 BPM 编辑、只清晰暴露风险”。
- **ADR-0023（片段收藏）& issue 186**：不改片段载荷、不改 `effectiveBpmAt` 同速不写线、不缩放 BPM、不自动补恢复 BPM；文案对齐 `CONTEXT.md`「含 BPM / 不含 BPM」。
- **issue 73**：补齐原「未做：越界时的 UI 反馈（气泡/状态栏）」。

### 2. 潜在遗漏 / 边界核对

1. **既有断言与 `MatrixOp` 的兼容性（需同步更新的锁测）**：
   - `tests/unit/chart/editing/ToolActionMatrix.test.ts:262` 与 `tests/unit/chart/editing/PatternPaste.test.ts:140` 目前用 `.toEqual([{ t: 'setSelection', items: [] }])` 严格断言 `past-end` 返回值；新增 `{ t: 'toast', ... }` op 后这两条既有断言会直接报红，实现时需同步更新为包含 toast op（而正常未命中风险的既有粘贴用例不应触发任何 toast op，可保持原样）。
   - 正常粘贴测试中若构造了 `notes: [bpm(0, 120), single(4, 0)]` 且在前面插入异速片段，若测试用严格 `expect(ops).toEqual(...)` 也会包含 toast op——核查现有 `ToolActionMatrix.test.ts` 与 `PatternPaste.test.ts`，既有粘贴成功用例要么后面没有音符，要么 `notes` 无其它音符，需实现前再逐条复核。
2. **原谱面已带 `trailing negative BPM` 时 `Ctrl+V` vs 鼠标点击的 `past-end` 行为差异**：
   - 在已有末条负 BPM 的谱面中，`ChartGeometry.ts:142` 的 `chartEndBeat` 会跌至 `< startBeat`（甚至 `<= 0`）；此时鼠标点击走 `snapChartPos → geometry.isBeyondEnd` 可产生 `pos`，再进 `pasteChartNotes` 触发 `past-end` Toast；而 `FinalVirtualCanvas.tsx:1063` 的 `execPaste`（`Ctrl+V`）先走 `canPlaceAtCursor(cursor, chartEndBeat)`（内部调 `isPastChartEnd(cursor.beat, chartEndBeat)`，未走 `isBeyondEnd`），会在进 `clickOps` 前静默 return。属于既有 `canPlaceAtCursor` 与 `snapChartPos` 的历史不对称；本次不动 `canPlaceAtCursor`（避免改键型执行键口径），实现时须在文档/测试中明确这一前提（正常谱面下 `Ctrl+V` 光标在 `chartEndBeat` 内而组尾越界时仍会进入 `clickOps` 并弹 `past-end` Toast）。
3. **带 `subBeat` 的音符判定**：
   - 计算 `beat > anchorBeat` 与 `t(beat)` 时必须使用 `trueBeat(beat, subBeat, beatDisplay)`（`ChartEndBounds.ts`），不能只看整数 `note.beat`——否则 `{ beat: anchorBeat, subBeat: 2 }`（实际比落点晚半拍）会被漏判。
4. **滑条（`Slide` / `Long`）判定粒度**：
   - 判断 `t < 0` 时与 `groupMaxBeat` / `renderNoteGhost`（issue 271 / 302）同口径，取 `visibleConnections`（全 `hidden` 退化滑条回退 `connections`），避免被不可见尾随 `hidden` 点误触发。
   - 判断 `beat > anchorBeat` 时间轴偏移时，只要滑条任一连接点（建议用 `visibleConnections`，全 `hidden` 回退 `connections`）满足 `trueBeat > anchorBeat + 1e-9` 且 `|Δt| > 1e-6` 即触发。
5. **浮点数容差与“零差值 BPM”**：
   - 时间比较统一用 `1e-6` 秒容差，避免 `t = 0` 边界（如恰好落在时间原点上）因浮点误差误报 `t < 0` 或 `|Δt| > 0`。
   - 若写入的 BPM 事件与原图已有同位置同数值一致、或 `startBpm === targetEffectiveBpm` 未写入任何 BPM，不得触发任何告警。
6. **`readOnly` 兜底**：
   - `FinalVirtualCanvas.tsx` `applyOps` 处理 `op.t === 'toast'` 时必须检查 `if (readOnly) return;`（虽然抽屉只读时卡片已禁用，但剪切板粘贴工具态若切换为只读仍可能触发 `clickOps`），防止只读谱弹 `past-end` 覆盖 `onReadonlyReject`。
7. **静态接线锁 `PatternPasteWiring.test.ts`**：
   - `PatternPasteWiring.test.ts:19,24` 对 `FinalVirtualCanvas.tsx` 的 `session.bindWorld({ ... clipboard, pastePattern`（240 字符窗）和 `tool: 'paste' ... clipboard, pastePattern`（200 字符窗）有正则字符数预算；改 `applyOps` 不影响这两处调用点，切勿破坏这两个传参邻域。

### 3. 性能评估

- **触发时机**：仅在用户**执行一次粘贴**（鼠标松手提交或 `Ctrl+V`）时运行一次，**绝不**进入 `render()`、`hover` 或 `pastePayloadAt` 幽灵预览热路径。
- **快路径剪枝**：
  - `rejected === 'past-end'`：O(1) 直接返回 `past-end` toast op，不构建任何时间线。
  - 普通剪贴板粘贴 / `不含 BPM` 模式粘贴：未写入任何 BPM 事件时，跳过 `beatSecondsAt(getBpmEvents(notes))` 与后续音符全表扫描；仅当原谱面本身包含负 BPM（即存在 `bpm < 0` 的 BPM 事件）时才需检查本次 `written` 音符是否落入 `t < 0`（O(`written.length` × `log BPM`)）。
  - `含 BPM` 写入 BPM 时：通过 `beatSecondsAt(getBpmEvents(...))` 在单次粘贴内最多各自构建 1 次 `BpmTimeline`（禁止在循环内调用 `beatToSeconds`），随后单趟扫描并在命中最高优先级或 `|Δt| > 1e-6` 后尽早短路；5,000 音符量级耗时 < 1ms。

### 4. 兼容性评估

- **零破坏性变更**：不改 `Pattern` 存储 schema、不改 `AppSettings`、不改 `ChartNote` 结构、不改 IPC / 桥接、不改快捷键表、不改 `src/rendering/` 导入边界（`RenderingConvergence.test.ts` 保持全绿）。
- **多语言与多端一致**：Electron 桌面版与 Web 在线版共用 `ToastHost`、`ToolActionMatrix` 与 `src/i18n/messages/{zh-CN,en}.json`。

## 锁测（待实现时补齐）

- `tests/dom/chart/FinalVirtualCanvasPasteToast.test.tsx`（新增，2 例）：
  - 验证可编辑画布 `past-end` 触发 `showToast(t('pasteToast.pastEnd'), 'warn')`，`readOnly=true` 时抑制 `pastEnd` toast。
- `tests/static/PatternPasteWiring.test.ts`（扩展，+1 例）：
  - 锁住 `FinalVirtualCanvas.tsx` `applyOps` 消费 `toast` op 且受 `!readOnly` 门控。
- `tests/unit/chart/editing/ToolActionMatrix.test.ts`（改）：
  - 更新既有 `issue 73` `past-end` 用例断言为 `[clearSel, { t: 'toast', ... }]`。
- `tests/unit/chart/editing/PatternPaste.test.ts`（改 + 增，共 20 例）：
  - 更新既有 `past-end` 用例断言；
  - 新增 4 类 BPM/时间轴 Toast 用例（含 `subBeat > 0` 音符、负 BPM 折返再恢复、优先级裁决、同拍同值 BPM 覆盖不误报、SP 滑条仅内部 `hidden` 结点落入 `t < 0` 不误报）。
- 全量校验：`npx tsc -b`、`eslint`、全量 `vitest`（含 `i18n` 键对齐测试与 `RenderingConvergence` 静态锁）及浏览器手工验收。

## Comments

- 2026-12-13：完成 3 轮 `/grill-with-docs` 需求对齐（`Q1`～`Q10` 全部拍板），建票并完成既有文档/代码/测试自检；尚未修改源代码。
- 2026-12-13：按定案完成 TDD 实现与双轴代码审查（Standards + Spec），并根据审查结论收敛三处细节：
  1. `PasteToast.ts` 改为直接对比原/新 BPM 序列及首末 BPM `(beat, bpm)` 值，消除同拍同值 BPM 原位覆盖误报；
  2. `PasteToast.ts` 滑条仅检查非 `hidden` 可击打结点（对齐 `CONTEXT.md`「首条 BPM 之前的击打物」），不再因内部 `hidden` 曲线点落入 `t < 0` 误报，并移除重复的 `visibleConnections` 回退；
  3. `zh-CN.json` / `en.json` 中 `pasteToast.trailingBpmNegative` 去掉实现细节词 `"Bestdori"` 改写为实机/导出语境；`ToolActionMatrix.ts` 复用 `PasteToastNotice['tone']`；`FinalVirtualCanvas.tsx` 改用 `if (!readOnly)` 避免 `toast` 短路后续 op；补齐 `tests/dom/chart/FinalVirtualCanvasPasteToast.test.tsx` 运行时 `readOnly` 锁测；
  4. 用户复核后（2026-12-13）：将纯逻辑分析文件 `PasteToast.ts` 重命名为 `PasteWarning.ts`（`resolvePasteWarning`）避免与 `src/ui/Toast.tsx` 混淆；精简全部 5 条 `pasteToast.*` 文案，去掉括号补课与操作教程尾巴，只保留直接事实与后果。
  5. 2026-12-13 后续修订（[305](./305-粘贴past-end改按落子后秒域与区间峰值校验.md)）：上述 Q2「维持粘贴前 `groupMaxBeat <= chartEndBeat`」及自检 #2 记述的 `execPaste` 历史不对称已由 issue 305 修订替换（改按落子后秒域与区间峰值校验，并统一 `execPaste` 走 `geometry.isBeyondEnd`），Q1 / Q3～Q10 Toast 机制保持不变。
