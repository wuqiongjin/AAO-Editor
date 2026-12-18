# 305 · 粘贴 `past-end` 改按落子后秒域与区间峰值校验

Type: grilling
Status: resolved（2026-12-13 已实现、双轴代码审查修复并锁测，待页面验收）
Blocked by: none
Related: [73](./73-粘贴越出谱面末端应拒绝整组.md) · [186](./186-片段粘贴与BPM模式.md) · [271](./271-首尾悬空hidden越界导致滑条拖拽卡死与粘贴偏位.md) · [277](./277-拖拽音符归位幽灵残留与四向边界刚体贴边对齐.md) · [302](./302-片段含BPM粘贴幽灵预览滑条带体未按倒流区折返.md) · [304](./304-粘贴越界与含BPM时间轴风险Toast提示.md) · [ADR-0005](../../../docs/adr/0005-显式谱面长度与谱面工程持久化.md) · [ADR-0010](../../../docs/adr/0010-负数BPM与倒流区.md) · [ADR-0023](../../../docs/adr/0023-片段收藏的载荷与存储边界.md)

## 来源

2026-12-13 用户反馈（承接 [304](./304-粘贴越界与含BPM时间轴风险Toast提示.md) 之后发现的语义缺陷）：

> 粘贴带有负 BPM 的片段：因为倒流区在时间轴上会倒扣秒数，一个“先正后负再正”的片段可能总拍数很长，但实际持续秒数很短（甚至 ≤ 0 秒）。按目前规则（拿粘贴前的 `chartEndBeat` 比较 `groupMaxBeat`），这类片段贴在谱面中后段时会被判定为 `past-end` 拒绝，即便落子后所有音符的秒数都在谱面总时长内。

## 症状

1. **倒流片段在中后段被冤杀**：例如 30s、120 BPM 谱面（`chartEndBeat = 60`）在 `beat 50`（25s）处粘贴“先正后负再正”、净时长 ≤ 0s 且全部音符均在 `[0, 30s]` 内的片段，因平移后 `groupMaxBeat > 60` 被 `pasteChartNotes` 拒为 `past-end`。
2. **幽灵预览与落子校验撕裂**：`render.ts` 的 `renderToolPreview` 已通过 `previewGeometry` 按落子后时间线画出折返幽灵且完全落在 `END` 线之下，但点击或 `Ctrl+V` 却弹 `pastEnd` 拒绝。
3. **同根因的对称漏判/误判**：
   - 高 BPM 正片段（如 240 BPM、拍数多但秒数短）贴在谱尾附近同样被旧 `chartEndBeat` 误拒；
   - 低 BPM 正片段（如 60 BPM、拍数少但秒数长）贴在谱尾附近，`groupMaxBeat <= 旧 chartEndBeat` 会被放行，实际落子后秒数已冲出 `END` 线；
   - `ChartGeometry.isBeyondEnd(beat)` 在 `chartEndBeat >= startBeat` 时仍比 `beat > chartEndBeat`，对目标谱面已有的倒流折返峰值（拍数 ≤ `chartEndBeat` 但秒数 `> chartLengthSeconds`）会漏判；
   - `FinalVirtualCanvas.execPaste`（`Ctrl+V`）走 `canPlaceAtCursor(cursor, chartEndBeat)`，在末条负 BPM 谱面里因 `chartEndBeat` 倒退而提前静默拦截（[304](./304-粘贴越界与含BPM时间轴风险Toast提示.md) 自检 #2 记录过该历史不对称）。

## 根因

1. `NoteReplacementRules.pasteChartNotes`（`src/chart/editing/NoteReplacementRules.ts:702-705`）拿**粘贴前**时间线派生的 `bounds.chartEndBeat` 去校验**写入 BPM 后**的新拍坐标，违反 [ADR-0005](../../../docs/adr/0005-显式谱面长度与谱面工程持久化.md)「谱面长度的第一性单位是秒（`chartLengthSeconds`），BPM 变化只伸缩拍映射而不改变总时长」公理。
2. 仅改为比较“粘贴后 `newChartEndBeat`”仍不成立：既无法拦住“中间冲过 `END` 线再负 BPM 折回”的峰值音符/滑条带体，也会在片段以负 BPM 收尾（`newChartEndBeat` 倒退）时误拒合法落子。
3. `ChartGeometry.isBeyondEnd`（`src/chart/geometry/ChartGeometry.ts:264-268`）与 `execPaste` 仍把拍数大小当成单调上界代理，未全部收敛到布局轴 / 秒域。

## 定案（用户 2026-12-13 `/grill-me` 四轮全量拍板）

### 1. 继续坚守 ADR-0005（Q10 = A）
- 维持 `END` 线（`chartLengthSeconds`）作为放置 / 粘贴 / 拖拽的上边界不变，不采用 Bestdori 式“超音频自动扩展”。（理由：工作台滚轴上限、`issue 79` 一屏留白、静态预览面板截断、仿真场播放停帧与 `combo` 统计、四向拖拽刚体贴边全部闭环在 `chartLengthSeconds` 上；外部超长谱面已有 ADR-0014 源数据保留与无音频导入自动延长兜底。）

### 2. 粘贴 `past-end` 第一性判据（Q1 = A, Q7 = A, Q8 = A）
基于**落子后新时间线**（以 `candidateNotes` 的 `getBpmEvents` 构造 `afterTimeline`）校验秒域上界 `limit = chartLengthSeconds + TIME_EPS`（`TIME_EPS = 1e-6` s），满足以下任一条件即整组拒绝（返回 `rejected: 'past-end'`，原 `notes` 引用不变、不压历史、不破坏 `pristine`、清选区并弹 `pasteToast.pastEnd`）：

1. **受检成员与滑条区间峰值口径（Q8 = A，成员裁剪同 `visibleConnections`）**：
   - `Single` / `LDirectional` / `RDirectional`：取 `trueBeat(note.beat, note.subBeat, bd)` 对应秒数；
   - `BPM` / `System` / 含有限 `beat` 的 `Opaque`：取 `note.beat` 对应秒数；
   - `Slide` / `Long`：取 `visibleConnections(note.connections)`（豁免首尾悬空 `hidden`，保留可见端点及其中间采样点；全 `hidden` 退化滑条回退全量 `connections`）的精确拍区间 `[minBeat, maxBeat]`，求 `timeline.positionRangeOfBeats(minBeat, maxBeat).max`（含跨段折返峰值，防止两点直滑条跨倒流峰导致连接带顶穿 `END` 线）。
2. **新写入载荷校验**：本次新写入或被覆盖改写的条目（`!original.has(n)`）中，任一条目在落子后时间线上的最大/峰值秒数 `> limit` → 拒绝。
3. **既有留存音符防推过 `END` 校验（Q7 = A，含存量越界防死锁）**：
   - 当本次粘贴实质改变了 BPM 时间线（`bpmTimelineChanged`）时，检查原谱面留存的既有条目（`original.has(n)`）：若落子后秒数 `sAfter > limit`，且粘贴前本来在界内（`sBefore <= limit`）或原本已在界外但被本次进一步推远（`sAfter > sBefore + TIME_EPS`）→ 拒绝；
   - 若原谱面本身已有 ADR-0014 存量越界音符，而本次未写 BPM 或未恶化其越界程度，**放行不死锁**。

### 3. 下边界、幽灵预览、Toast 与入口统一（Q4 = A, Q5 = A, Q6 = A, Q9 = A）
- **下边界（Q4 = A）**：倒流区倒扣导致落入 `t < 0`（时间原点之前）仍维持 [304](./304-粘贴越界与含BPM时间轴风险Toast提示.md) 定案——放行并弹 `pasteToast.notesBeforeOrigin`（`warn`）。
- **幽灵预览（Q6 = A）**：保持 `past-end` 时幽灵仍照常画出（肉眼可辨哪段冲出 `END`），点击 / `Ctrl+V` 时拒绝并弹 Toast。
- **Toast 文案（Q9 = A）**：继续统一复用既有 `pasteToast.pastEnd`（`warn`），不新增拆分子文案。
- **`isBeyondEnd` 与 `Ctrl+V`（Q5 = A）**：
  - `ChartGeometry.isBeyondEnd(beat)` 统一为 `this.timeline.positionOfBeat(beat) > this.chartEndVirtualY + 1e-3`（单调谱面下与 `beat > chartEndBeat` 等价，消除既有倒流折返峰上的漏判）；
  - `FinalVirtualCanvas.execPaste`（`Ctrl+V`）改用 `geometry.isBeyondEnd(cursor.beat)`，与鼠标 `snapChartPos` 同口径。

## 实现落点（拟）

1. **`src/chart/geometry/ChartGeometry.ts`**：
   - 修改 `isBeyondEnd(beat)`（L264-268）统一走 `this.timeline.positionOfBeat(beat) > this.chartEndVirtualY + 1e-3`。
2. **纯逻辑粘贴末端校验（`src/chart/editing/PasteEndBounds.ts` 或并入 `PasteWarning.ts` / `NoteReplacementRules.ts`，保持依赖无环）**：
   - 注：因 `AudioTiming.ts`（L7）反向导入了 `ChartEndBounds.ts` 的 `trueBeat`，不可在 `ChartEndBounds.ts` 内直接导入 `AudioTiming.ts`（否则形成模块循环依赖）。将落子后秒域判据放在独立纯逻辑模块或与 `PasteWarning.ts` 同层共用 `bpmTimelineChanged` 即可保持严格单向 DAG；
   - 提供 `noteMaxSeconds(note, beatDisplay, timeline)` 与 `isPastePastEnd(notes, candidateNotes, written, chartLengthSeconds, beatDisplay)`：
     - 复用 `AudioTiming.getBpmEvents` + `BpmTimeline`（`perBeat = 60 / bpm`）及 `SlideSegments.visibleConnections` / `ChartEndBounds.trueBeat`；
     - 仅在 `bpmTimelineChanged` 为真时构造 `beforeTimeline` 并检查留存既有音符（`original.has(n)`）；未改 BPM 时只检新写入/改写成员，零多余扫描。
   - `ChartEndBounds.ts` 保留 `CHART_END_EPS` / `isPastChartEnd` / `groupMaxBeat` 供不传 `chartLengthSeconds` 的遗留纯拍域单测及非粘贴路径使用。
3. **`src/chart/editing/NoteReplacementRules.ts`**：
   - `pasteChartNotes` 的 `bounds` 扩展可选字段 `chartLengthSeconds?: number`：
     - 有 `chartLengthSeconds` 时：先在局部副本上完成平移与覆盖，得出候选 `newNotes` 与 `written`，再调用 `isPastePastEnd` 校验（越界时直接丢弃局部副本、返回 `{ newNotes: notes, newStartIndex: notes.length, written: [], rejected: 'past-end' }`）；
     - 仅传 `chartEndBeat` 未传 `chartLengthSeconds` 时：保留原有 `isPastChartEnd(groupMaxBeat(...), bounds.chartEndBeat)` 回退路径。
4. **`src/chart/editing/ToolActionMatrix.ts`**：
   - `ClickInput` 新增可选 `chartLengthSeconds?: number`；`clickOps` 的 `paste` 行透传至 `pasteChartNotes`。
5. **`src/chart/editing/GestureSession.ts` & `src/chart/components/canvas/FinalVirtualCanvas.tsx`**：
   - `GestureSession.commitClick` 仅在 `w.chartEndBeat === w.geometry.chartEndBeat` 时透传 `chartLengthSeconds: w.geometry.chartLengthSeconds`（沿用 `dragMoveBounds` 同款测试覆写兼容护栏）；
   - `FinalVirtualCanvas.execPaste` 改用 `if (!cursor || geometry.isBeyondEnd(cursor.beat)) return;` 替代 `canPlaceAtCursor(cursor, chartEndBeat)`，并在 `clickOps` 入参末尾补 `chartLengthSeconds: geometry.chartLengthSeconds`（不插入 `tool: 'paste'` 与 `clipboard, pastePattern` 之间，守住 `PatternPasteWiring.test.ts` 的 200 字符窗口）。
6. **文档同步**：
   - `docs/adr/0023-片段收藏的载荷与存储边界.md` §2 补充「越过谱面末端」以落子后秒域（含区间峰值与既有音符防推越）为准；
   - `docs/adr/0010-负数BPM与倒流区.md` 与 `issues/304` 补注由本票修订 `304` Q2 口径。

## 自检记录（2026-12-13 · 立票自检，尚未改代码）

### 1. 与既有设计 / 文档 / ADR 匹配度
- **ADR-0005（显式谱面长度）**：`END` 线与 `chartLengthSeconds` 第一性不变；把粘贴校验从拍域代理回归到秒域，修正“改写 BPM 时拿旧 `chartEndBeat` 卡新拍坐标”的根本矛盾。
- **ADR-0010（负数 BPM 与倒流区）& ADR-0023（片段收藏）**：仍不拦截倒流、不自动补“恢复 BPM”、允许末条负 BPM 落子并继续走 [142](./142-末条BPM为负的处置.md) / [304](./304-粘贴越界与含BPM时间轴风险Toast提示.md) 警示通道；`含 BPM` 幽灵预览（`previewGeometry`）与落子判定彻底对齐，消除“预览在界内、点击报越界”。
- **issue 271（首尾悬空 `hidden` 豁免）**：`noteMaxSeconds` 与 `groupMaxBeat` / `NoteDragging` 统一复用 `visibleConnections`，首尾悬空 `hidden` 继续豁免而不导致整组误拒。
- **issue 304（Toast 提示）**：修订其 Q2“维持 `groupMaxBeat <= chartEndBeat` 不变”，保留 Q1（`pastEnd` warn Toast）与 Q3～Q10 全套时间轴风险提示；并顺带闭环其自检 #2 遗留的 `execPaste` vs 鼠标点击不对称。

### 2. 边界与遗漏核查（已发现并封堵的潜在问题）
1. **空谱（无任何 BPM 事件）引入首个 BPM 时时间原点漂移**：
   - 核查 `AudioTiming.getBpmEvents`（L18-30）：无 BPM 时兜底 `[{ beat: 0, bpm: DEFAULT_BPM }]`；一旦粘贴写入首条 BPM（比如在 `beat 8` 写 `180`），`getBpmEvents(candidateNotes)` 返回 `[{ beat: 8, bpm: 180 }]`，时间原点从 `beat 0` 迁至 `beat 8`（`t(8) = 0s`），与随后 `ChartSpace` 重建几何完全一致。
   - 若空谱原本已有无 BPM 音符在 `beat 50`（兜底 `25s`），写入 `8:30` 会将其推过 `30s` 并被正确拒绝；若原有 `beat 100`（`50s > 30s` 存量越界），写入 `8:180` 使其缩回 `30.67s < 50s`，经 `sAfter > sBefore` 守卫正确放行不死锁。
2. **`GestureSession` 单测仅覆写 `w.chartEndBeat` 而不重建 `w.geometry` 的测试假象**：
   - `tests/unit/chart/editing/GestureSession.test.ts` 中测试夹具会传 `chartEndBeat` override 而不替换 `w.geometry`（与 `GestureSession.ts:333` `dragMoveBounds` 曾遇到的问题同源）。
   - 对策：`commitClick` 仅在 `w.chartEndBeat === w.geometry.chartEndBeat` 时透传 `chartLengthSeconds`，一旦单测单独覆写 `w.chartEndBeat` 则回退走 `chartEndBeat` 口径，保证不误伤既有夹具。
3. **退化滑条与非法/边界值防护**：
   - `connections` 为空或 `visibleConnections` 退化为空数组时，`noteMaxSeconds` 直接返回 `-Infinity`，不向 `BpmTimeline.positionRangeOfBeats` 传入 `Infinity`。
   - `Opaque` 音符可能无 `beat` 字段（ADR-0014），读取前检查 `Number.isFinite((note as { beat?: number }).beat)`。
4. **`renderGrid` 的邻近一致性（非阻塞观察）**：
   - `src/rendering/render.ts:244-257`（`renderGrid`）目前也写有 `rc.chartEndBeat >= geom.startBeat ? isPastChartEnd(...) : geom.isBeyondEnd(...)`，且 `visibleBeatRanges`（L180）用 `Math.min(chartEndBeat, r.end)`。该处仅影响极端“已有末条负 BPM 或已有冲破 `END` 折返峰”谱面的网格线裁剪，与粘贴正确性无关；为避免过度设计与扩散改动面，本票不改 `visibleBeatRanges`（按需仅在核对时确认是否顺手统一 `renderGrid` 判据）。
5. **非零 `subBeat` 与 `beatDisplay` 一致性**：
   - 必须保证 `noteMaxSeconds` 与 `shiftGroupToAnchor` / `buildPatternPastePayload` 使用同一份 `beatDisplay` 和 `trueBeat`，并避免在只读测试/纯单测中额外硬编码 `beatDisplay = 4`。
6. **模块依赖无环检查**：
   - `AudioTiming.ts:7` 与 `ChartGeometry.ts:8` 均导入 `ChartEndBounds.ts` 的 `trueBeat`，故不能让 `ChartEndBounds.ts` 反向导入 `AudioTiming.ts`；将秒域末端校验放在独立同层模块（或由 `NoteReplacementRules.ts` / `PasteWarning.ts` 同层承接）即可保持零循环依赖。

### 3. 防回退与测试兼容核查
- **`tests/static/PlacementSeam.test.ts`**：要求 `pasteChartNotes` 函数体内调用 `applyPlacement`（不新增 probe 调用），本方案仅将边界检查移至局部数组构造之后、不触及 `applyPlacement` 接缝，完全兼容。
- **`tests/static/PatternPasteWiring.test.ts`**：
  - L19 要求 `FinalVirtualCanvas.tsx` 的 `session.bindWorld({ ... clipboard, pastePattern` 在 240 字符窗内：`GestureSession` 直接从 `w.geometry` 读取 `chartLengthSeconds`，无需改动 `bindWorld`；
  - L24 要求 `tool: 'paste' ... clipboard, pastePattern` 在 200 字符窗内：`execPaste` 将 `chartLengthSeconds` 加在 `clipboard, pastePattern` 之后，窗口不受影响。
- **既有纯拍域单测（`tests/unit/chart/editing/PasteOverwrite.test.ts` 等）**：调用 `pasteChartNotes(..., { chartEndBeat: 10, beatDisplay: 4 })` 时未传 `chartLengthSeconds`，走向后兼容回退路径，既有断言零破坏。
- **`ChartGeometry.isBeyondEnd` 容差评估**：维持现有 `1e-3` 虚拟 px（`verticalRatio = 1` 时约 `2.27e-6` 秒）；`1/192` 拍最密网格即便在 300 BPM 下也有 `0.00104s`（约 `0.46` 虚拟 px ≫ `1e-3`），而 `chartEndBeat` 反查回代误差仅 `~1e-12`，既有测试无 `1e-6` 拍微差断言冲突。

### 4. 性能评估（不引入过度优化）
- **零热路径开销**：`isPastePastEnd` 仅在一次用户粘贴提交（鼠标点击 / `Ctrl+V`）时运行一次，绝不进 `render()`、`mousemove` 或 `pastePayloadAt` 幽灵热路径。
- **不写 BPM 快路径**：剪贴板 / `不含 BPM` / 同速不写线时，`bpmTimelineChanged` 为 `false`，仅构建 1 次 `afterTimeline` 并只遍历 `written` 下标（O(`written.length` × `log BPM`)），跳过既有音符全表扫描；仅当 `含 BPM` 实质改变 BPM 序列时才单趟扫描既有音符（5,000 音符量级 < 1ms）。
- **无冗余构造**：直接与 `PasteWarning.ts` 共用 `bpmTimelineChanged`，不引入跨调用缓存或复杂状态机。

### 5. 兼容性评估
- **零持久化/协议破坏**：不改 `Pattern` schema、不改 `AppSettings`、不改 `ChartNote` 结构、不改存储与 IPC。
- **API 向后兼容**：`pasteChartNotes` 的 `bounds.chartLengthSeconds`、`ClickInput.chartLengthSeconds` 均为可选参数；`canPlaceAtCursor` 签名保持不变（`tests/unit/chart/editing/CanvasGesture.test.ts:840-845` 保留不动）。

## 锁测（实现时补齐）

1. **`tests/unit/chart/editing/PatternPaste.test.ts`**：
   - 「先正后负再正」净时长 `<= 0s` 片段贴在谱面中后段（`groupMaxBeat > 粘贴前 chartEndBeat`、全部音符/区间峰值 `<= chartLengthSeconds`）→ 成功粘贴；
   - 中间正 BPM 冲出 `chartLengthSeconds` 后负 BPM 折回（含仅有中间折点跨段冲出的两点直滑条）→ 整组拒绝 `past-end` + `pasteToast.pastEnd`；
   - 高 BPM 变快片段（总拍数超旧 `chartEndBeat` 但秒数界内）→ 成功；低 BPM 变慢片段（拍数未超旧 `chartEndBeat` 但秒数超界）→ 拒绝；
   - 末条负 BPM 片段（自身在 `[0, chartLengthSeconds]` 内）→ 成功并按既有规则触发 `trailingBpmNegative`；
   - 既有音符被新 BPM 推过 `END` 线 → 拒绝 `past-end`；存量已越界音符在未恶化/不改 BPM 粘贴时 → 放行不死锁；
   - 倒流区倒扣落入 `t < 0` → 仍放行并弹 `notesBeforeOrigin`。
2. **`tests/unit/chart/geometry/ChartGeometry.test.ts`**：
   - `chartEndBeat >= startBeat` 但存在折返峰值超过 `chartEndVirtualY` 时，`isBeyondEnd` 返回 `true`；末条负 BPM 下 `chartEndBeat < startBeat` 时继续正确按 `positionOfBeat` 判。
3. **`tests/unit/chart/editing/ToolActionMatrix.test.ts`**：
   - `ClickInput` 传入 `chartLengthSeconds` 时，`clickOps` paste 分支按落子后秒域拦截并产出 `pasteToast.pastEnd`。
4. **全量回归**：`npx tsc -b`、全量 `vitest`（含 `PlacementSeam.test.ts`、`PatternPasteWiring.test.ts`、`CanvasGesture.test.ts`、`ChartSpaceSeam.test.ts`）。

## Comments

- 2026-12-13：完成 4 轮 `/grill-me`（`Q1`～`Q10` 全部由用户拍板，含核查工作台/静态预览/仿真场对超 `END` 音符的实际处理与是否推翻 `ADR-0005` 的权衡），建立本票并完成全量自检；按用户要求暂不修改源代码与 ADR，待确认后开工。
- 2026-12-13：按定案完成 TDD 实现与双轴代码审查（Standards + Spec），并根据审查意见收口：
  1. `AudioTiming.ts` 导出 `secondsTimeline`，`PasteEndBounds.ts` 直接复用它并与 `PasteWarning.ts` 共用 `PASTE_END_TIME_EPS` 与 `bpmTimelineChanged`；`NoteReplacementRules.ts` 将已构造的 `original` 引用集传入 `isPastePastEnd` 消除重复建表；
  2. `PatternPaste.test.ts` 补齐折返带体峰值、高/低 BPM 变快变慢与存量越界防死锁共 6 类片段级锁测；
  3. 同步更新 `ADR-0010`、`ADR-0023 §2`、`304` 与 `map.md`。
