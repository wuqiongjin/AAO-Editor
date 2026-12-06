# 271 · 首尾悬空 `hidden` 越界导致整条滑条拖拽卡死与粘贴偏位

Type: bug
Status: resolved（2026-11-30 已实现并锁测；同日用户人工验收通过，票关闭）
Blocked by: none
Related: [ADR-0009 §2.2 / §5](../../../docs/adr/0009-SP绿条与段曲线模型.md) · [ADR-0014 §4](../../../docs/adr/0014-宽松谱面代码源数据与画布投影.md) · [ADR-0026 §3.2](../../../docs/adr/0026-上下翻转的时间反射语义.md) · [270](./270-镜像工具支持上下翻转（时间轴镜像）.md)

## 来源

2026-11-30 评审 [issue 270](./270-镜像工具支持上下翻转（时间轴镜像）.md)（上下翻转定案）时检出，经 grill Q5=B2 用户拍板拆为独立轻 `bug` 票：谱师常借首尾悬空 `hidden: true` 结点触发 `longNoteLine2` SP 无缝绿条材质传染（issue 157），编辑动作不得擅自裁剪该结点；但当首尾悬空 `hidden` 位于时间原点之前（`< 0`）或谱面末端（`END`）之外时（外部导入存量谱，或对尾挂 `hidden` 的滑条执行上下翻转后），现有整条拖拽与复制粘贴会出错。

## 症状

滑条在画布显示投影（`displayConnections`）下首尾 `hidden` 已被掐掉、可见段完全落在合法拍区间内，但：
1. **整条拖拽卡死**：`Ctrl + 左键` 选中整条滑条（`{kind: 'note'}`）后，无论横向拖动 1 轨还是纵向微调拍位，一律被判越界回弹、完全拖不动；
2. **复制粘贴偏位 / 误拒**：复制该滑条并在目标拍位粘贴时，可见头端点未对齐光标拍位（偏出悬空 `hidden` 的拍差），或因尾端悬空 `hidden` 超过 `chartEndBeat` 被整组拒粘。

## 复现谱面代码

### 1. 材质对照与翻转前形态（尾挂 `hidden` 触发 SP 无缝材质传染）

粘贴至工作台「谱面代码」应用：左右两条同为 `beat 1 → 3` 的斜滑条，右侧滑条借 `beat 6` 的尾挂 `hidden` 染上 `longNoteLine2` SP 材质（`3 ~ 6` 拍间不绘制带体）；按可见区间 `1 ~ 3`（中轴 `beat 2`）执行上下翻转后，`beat 6` 的 `hidden` 将反射至 `beat -2`，即得下方复现代码 2。

```json
[
  {"beat": 0, "type": "BPM", "bpm": 120},
  {"type": "Slide", "connections": [
    {"beat": 1, "lane": 1},
    {"beat": 3, "lane": 3}
  ]},
  {"type": "Slide", "connections": [
    {"beat": 1, "lane": 3},
    {"beat": 3, "lane": 5},
    {"beat": 6, "lane": 5, "hidden": true}
  ]}
]
```

### 2. 直接复现拖拽卡死与粘贴偏位（当前版本即可实测）

粘贴至工作台「谱面代码」应用：
- 画布正常渲染 `beat 1 → 3` 的斜滑条；
- 按住 `Ctrl + 左键` 点中整条滑条，尝试左/右拖 1 轨或上拖半拍 → **完全卡死回弹**；
- 按 `Ctrl+C`，移至 `beat 4` 按 `Ctrl+V` → **滑条未落在第 4 拍，而是飞到第 7 拍（偏出 3 拍）**。

```json
[
  {"beat": 0, "type": "BPM", "bpm": 120},
  {"type": "Slide", "connections": [
    {"beat": -2, "lane": 5, "hidden": true},
    {"beat": 1, "lane": 5},
    {"beat": 3, "lane": 3}
  ]}
]
```

## 根因

横向轨道包围盒（`NoteEditing.noteMinLane / noteMaxLane`、`NoteDragging.movedVisibleLanes`）早已排除 `hidden` 结点，但纵向拍位侧仍遍历原始 `n.connections` 全量结点：
- `src/chart/editing/NoteDragging.ts`（`planDragMove` 第 318–325 行）：`plan.kind === 'whole'` 时对首尾已被显示投影掐掉的悬空 `hidden` 同样执行 `inBeat` 校验，`beat: -2` 直接触发 `fail('out-of-bounds')`；
- `src/chart/editing/NoteEditing.ts`（`noteMinBeat` 第 186–189 行）与 `src/chart/editing/ChartEndBounds.ts`（`groupMaxBeat` 第 39–51 行）：用 `n.connections` 全量求最小/最大拍（未走 `displayConnections` 显示投影），把 `beat: -2` 当作粘贴起点锚定，或把尾端悬空越界 `hidden` 当作组末端拒粘。

## 修法

保持 `connections` 数据与 `hidden` 结点一字不删改（随组平移时悬空 `hidden` 照常加同一个 `dBeat / dLane` 保相对位移，SP 材质传染不变），仅将纵向包围盒与越界判据对齐 `displayConnections` 显示投影（无可见结点的全隐藏退化滑条回退原 `connections` 防空数组 `-Infinity/Infinity`）：
1. `NoteDragging.planDragMove`：校验滑条连接点 `inBeat` 与累积 `markWindow` 时，仅对属于 `displayConnections(conns)` 投影保留区间内的结点判越界（首尾被掐掉的悬空 `hidden` 随 `whole` 平移但不阻断 `inBeat`）；
2. `NoteEditing.noteMinBeat` 与 `ChartEndBounds.groupMaxBeat`（含片段库依赖同源 `groupMinBeat`）：对 `Slide / Long` 优先取 `displayConnections(n.connections).conns`（非空时）计算最小/最大真实拍。

## 锁测

1. `tests/unit/chart/editing/NoteDragging.test.ts`：喂入上方复现代码 2（`hidden@-2, vis@1, vis@3`），`{kind: 'note'}` 整条横向拖 1 轨与上拖 `+0.5` 拍均 `ok: true`，位移后 `connections` 三点同步平移为 `hidden@-1.5, vis@1.5, vis@3.5`（`hidden` 未丢失、`slideUsesSpBand` 仍为 `true`）；可见端点自身拖入 `< 0` 或越过 `chartEndBeat` 时仍正常拦截回弹。
2. `tests/unit/chart/editing/NoteEditing.test.ts` & `NoteReplacementRules.test.ts`：复制复现代码 2 的滑条粘贴至 `anchorBeat = 4`，可见头端点精确落在 `beat 4`（`hidden` 同步平移至 `beat 1`）；尾挂越界 `hidden`（如 `vis@1, vis@3, hidden@100`）粘贴至 `chartEndBeat = 10` 内合法位置时不被误拒，可见尾端点越过 `chartEndBeat` 时仍整组拒绝。

## Comments

- 2026-11-30 实现落地：`SlideSegments` 新增 `visibleConnections`（显示投影非空 → 投影；全 hidden 退化滑条 → 回退原 `connections`，防空数组 `±Infinity`），`NoteEditing.noteMinBeat`（`groupMinBeat` 同源）与 `ChartEndBounds.groupMaxBeat` 改走它；`NoteDragging.planDragMove` 整条平移时按 `displayConnections(conns).src` 取保留下标集合，被掐掉的首尾悬空 `hidden` 只随组平移、不参与 `inBeat` 与 `markWindow`，`nodes` 路径行为不变。`connections` 数据与 `hidden` 结点一字未删改，`slideUsesSpBand` 不受影响。
- 2026-11-30 锁测：`NoteDragging.test.ts` 新增整条横拖 1 轨 / 上拖 0.5 拍 / 可见端点越界仍回弹三条；`NoteEditing.test.ts` 新增前挂越界 `hidden` 锚点与全 hidden 退化回退两条；粘贴用例落在 `PasteOverwrite.test.ts`（`pasteChartNotes` 的既有末端/锚点用例所在地，票面写的 `NoteReplacementRules.test.ts` 语义等价），覆盖 `anchorBeat=4 → [1,4,6]`、`hidden@100` 不误拒、可见尾 `12 > 10` 仍拒绝。`tsc -b` 0 error；全量 `vitest run` 5745 passed / 1 failed —— 唯一失败为与本票无关的 `SimChartScale` 计时护栏（并发全量下偶发超阈，单独重跑通过；`RendererPerf` 的 `planDragMove` 护栏本轮通过，改动前后单跑 0.94 / 1.06 ms 同量级）。
- 2026-11-30 双轴 code-review 收尾：抽 `visibleConnections` 消掉三处回退重复；补注释说明全 hidden 回退与「窗口不再是被掐 `hidden` 落点键的严格超集」（③ 仍遍历它们，窗口外坐标不命中占位表）；`NoteEditing ↔ SlideSegments` 循环依赖为既有环（`NoteEditing → SpanCurve → SlideSegments → NoteEditing`）新增一条同对边，模块无顶层跨环使用，运行期安全。ADR-0009 §2.2「`planDragMove` 按原数组序」仅指数据/输出序，本次只改纵向边界判据，未改序，未修订 ADR。
- 2026-11-30 用户人工验收通过（270 + 271 一起验收，未测出问题），票关闭。
