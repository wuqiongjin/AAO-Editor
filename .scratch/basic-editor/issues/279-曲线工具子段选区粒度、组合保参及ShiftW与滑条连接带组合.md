# 279 · 曲线工具子段选区粒度、组合保参及 Shift+W 与滑条连接带组合

Type: grilling
Status: resolved / 2026-12-02 已实现并锁测，待用户人工验收
Blocked by: none
Related: [ADR-0001 §6](../../../docs/adr/0001-音符覆盖与滑条规则.md) · [ADR-0002 §4](../../../docs/adr/0002-快捷键系统与自定义配置.md) · [ADR-0008 §2/§3/§4](../../../docs/adr/0008-工具交互机制.md) · [ADR-0009 §3](../../../docs/adr/0009-SP绿条与段曲线模型.md) · [88](./88-单击选区内音符应作用于整片选区.md) · [254](./254-Ctrl左键整条选中后键型与曲线交互一致性.md) · [273](./273-左右翻转对大弧SP滑条与整条选区及空操作保真的边界缺陷.md) · [275](./275-曲线工具悬停与点击既有滑条段时的预览错位及草稿残留.md) · [276](./276-滑条段在其他可交互工具下的悬停描边与选区批量操作预览范围.md) · [278](./278-右键与拖拽手势下的幽灵抑制、框选高亮隔离及曲线草稿清理边界.md)

## 来源

2026-12-02 用户反馈：框选多段滑条的某个子段后切换/使用 `W`（曲线工具）应用，或在 `W` 状态下直接 `Shift+框选` 滑条子段，结果都会作用于**整条完整滑条**而非所选子段；同时委托对全编辑器其余工具的子部分选区行为做一次横向排查并决策定案。

---

## 症状与根因

1. **`W`（曲线）批量路径丢弃子部分粒度**：
   - 无论走「`R` 框选/点选子段 → 切 `W` 点击选区（`curveToolClickOps`）」、「`W` 下 `Shift+框选`（`boxSelectOps('curve')`）」，还是「`Shift+W`（`execCurveOps`）」，最终都汇入 `CurveTool.curveBoxOps`（幽灵预览同源走 `curveBoxGhostNotes`）。
   - `curveBoxOps`（`src/chart/editing/CurveTool.ts` 第 390–401 行）未区分 `SelectionItem.kind`（`note` / `slideRegion` / `slideNode`）与 `connIndex`：只要 `items` 里出现指向某滑条的任意条目（哪怕只有 1 个 `slideRegion` 或 1 个 `slideNode`），就直接把整条滑条加入 `targets` 并调用 `applyParamToAllSpans`，覆写整条滑条的所有逻辑段。
   - **同工具内部割裂**：在 `W` 态直接单击未选中的单个 `slideRegion` 走 `regenerateSpan`（只改那一段）；但一旦该段先进入选区再点它，或用 `Shift+框选` 框住同一段，就变成整条全洗。
2. **大弧 `hidden` 采样点出框导致 `computeItemsInBox` 不产出 `slideRegion`**：
   - `hitTest.ts` 的 `computeItemsInBox`（第 333–345 行）判定 `slideRegion` 入框时要求段内**全部点（含中间 `hidden`）**落在选框内；大弧/波浪曲率鼓出选框外时，即使两端可见结点都已被框成 `slideNode`，选区里也不会有 `slideRegion`。
3. **触发组合时未保护未选中既有段**：
   - `SlideCombination.combineSelectionIntoSlide`（第 144 行）新建的组合滑条不携带 `spanParams`，且 `curveBoxOps` 随后对组合产物无差别调用 `applyParamToAllSpans`，将未被框选、也未被新音符切开的既有段配方（及原有直线/自由段形态）全部洗掉。
4. **`Shift+W`（`execCurveOps`）选区门槛与框选不一致**：
   - `execCurveOps`（`CurveTool.ts` 第 511 行）硬写 `selectedItems.length >= 2`：框选 1 段会产生 `2 slideNode + 1 slideRegion`（3 条目）从而生效；但在 `R` 中单击选 1 个 `slideRegion` 或 `Ctrl+左键` 选 1 整条滑条（`length === 1`）时，若鼠标不在目标上，按 `Shift+W` 会无视选区并在空白处挂起点，与 `Ctrl+E`（`selectedItems.length > 0`）口径割裂。
5. **`E`（滑条组合）漏掉单选 `slideRegion`**：
   - `SlideCombination.computeSlideCombine`（第 182 行）直接跳过 `slideRegion`。框选一段能连同 `slideNode` 触发「触碰即整条入链」，但指针态直接点选两条不同滑条的连接带（或连接带 + 单键）再按 `Ctrl+E` / `E` 点击却无反应。

---

## 跨工具横向排查结论（2026-12-02）

经逐工具核对代码与 ADR，其余工具当前口径如下，**本次均保持现状不动**：
- **`Q` 左右翻转（`HorizontalMirror`）**：已精确支持子部分粒度（含大弧两端点闭包），邻接未选中段因共享结点移动走 `followSpanCurves` 跟随重连，符合预期。
- **`K` 上下翻转（`TimeMirror` / ADR-0026）**：框选部分滑条归 `excluded`、点击滑条归属整条，属 beat 点序轴约束下的既有定案。
- **`C` / `X` / `Ctrl+Shift+D`（复制 / 剪切 / 片段收藏）**：已按覆盖结点切片，只复制/收藏所选子段，符合预期。
- **`T` / `Delete` / 右键删除（`removeSelection`）**：ADR-0001 §6.2（含 issue 80 / 92 / 196 A′ 规则）已定案，符合预期。
- **`F/G/A/S/D` 键型 / `B` 音符代码 / 拖拽捏形**：各按既有定案运行。

---

## 定案（用户 2026-12-02 确认）

结论同步写入 [ADR-0002 §4](../../../docs/adr/0002-快捷键系统与自定义配置.md)、[ADR-0008 §2/§3/§4](../../../docs/adr/0008-工具交互机制.md) 与 [ADR-0009 §3](../../../docs/adr/0009-SP绿条与段曲线模型.md)：

1. **`W`（曲线）按选区精确粒度应用**：
   - 不触发组合（`!comb.shouldCombine`）时，每条滑条按以下规则解析待应用逻辑段序数集合（`Set<number>`）：
     - `{ kind: 'note' }`（`Ctrl+左键` 整条）→ 该滑条**全部逻辑段**；
     - `{ kind: 'slideRegion', connIndex }` → 经 `regionIdentity` 对应到的**单个逻辑段**；
     - **大弧闭包**：同一滑条的某逻辑段 `sp` 的**两端可见结点**（`sp.start` 与 `sp.end`）均以 `slideNode` 出现在选区中时，即使选框未包住鼓出的 `hidden` 弧顶导致选区无 `slideRegion`，同样视为选中该逻辑段；
     - 仅含孤立 `slideNode`（未覆盖任何逻辑段两端、无 `slideRegion`、也未触发组合）→ 不构成段，**无事发生**（`[]`）。
   - 未选中的逻辑段（无论直线、自由段还是其他缓动/模板段）保持原 `connections` 与 `spanParams` 原样不变；`curveBoxGhostNotes` 与 `curveBoxOps` 完全同源，且以单趟扫描 `applyParamToSelectedSpans` 重建（禁止在循环内重复调用 `regenerateSpan`）。
2. **`W` 触发组合时的段保护（`1=1`）**：
   - 选区包含 `≥2` 个组合来源时，仍按 ADR-0008 §4「触碰即整条入链」先做滑条组合（含级联接合）；
   - 组合过程中通过**段端点签名**（`spanSig`）保留被消耗滑条中**未被内部插入节点打断**的既有段原参数（被打断的旧段因端点签名消失自然拆为新段）；
   - `curveBoxOps` / `curveBoxGhostNotes` 仅对 **新生成的段（签名不在任何被消耗滑条完整既有段中）+ 本次选区明确选中的既有段（含 `slideRegion`、两端 `slideNode` 闭包、`{kind:'note'}` 整条）** 应用当前曲线配置；其余未选中且未被破坏的既有段**保留原有形状点集与原 `spanParams`**。
3. **`Shift+W`（`execCurveOps`）选区门槛一致化（`2=A`）**：
   - 门槛由 `selectedItems.length >= 2` 改为 **`selectedItems.length > 0`**（与 `Ctrl+E` / `execSlideOps` 同口径）；
   - `selectedItems.length > 0` 时优先走选区路径（`curveBoxOps`）：单选 1 个 `slideRegion` 或 `Ctrl+左键` 选 1 整条滑条均直接生效（`ops.length > 0 && curveDraft` 时照 issue 278 清 `curveDraft`）；若选区无可曲线作用对象（如仅 1 颗单键、仅 1 个孤立 `slideNode`）或配置已等价，静默返回 `[]`（**不回落**到光标处误挂锚点或重烘焙未选中段）；
   - 仅当 `selectedItems.length === 0` 时按光标分发（无草稿且悬停 `slideRegion` → 重应用该段，含 `cursor === null` 的轨外大弧；否则挂锚点 / 续段）。
4. **`E`（滑条组合）补齐 `slideRegion` 来源（`3`）**：
   - `SlideCombination.computeSlideCombine` 将 `it.kind === 'slideRegion'` 与 `it.kind === 'slideNode'` 同等视为「触碰宿主滑条」（`slideIdxs.add(it.noteIndex)`）；
   - 仅选单条滑条的 1 个或多个 `slideRegion` 时来源计数仍为 `1 < 2` 不组合；与其他音符/滑条同选时来源 `≥ 2` 正常触发组合（级联与 `K` 路归并口径不变）。
   - 同时由 `computeSlideCombine` 内部统一按 `spanSig` 回收未被打断既有段的 `spanParams`（`E` 与 `W` 共用一套，避免组合时误丢既有缓动/模板配方，同时满足 ADR-0009 §1「被修改/切开的新段参数清除」）。

---

## 待实现落点与锁测规划（本轮不写代码）

### 拟改代码落点（供后续实现票核销）
- `src/chart/editing/SpanCurve.ts`：新增单趟扫描函数 `applyParamToSelectedSpans(slide, ordinals, param, beatDisplay)`（`applyParamToAllSpans` 可退化为它的全序数薄包装或共用单趟核心，消除重复逻辑）。
- `src/chart/editing/SlideCombination.ts`：
  - `computeSlideCombine` 接入 `it.kind === 'slideRegion'` 触碰识别；
  - 新增可选 `beatDisplay` 参数（缺省按 `4` 或无缩放签名兼容旧签名 `combineSelectionIntoSlide(notes, items)`），通过段端点签名 `spanSig`（与 `CurveTool.placeSpanWithCombination` 同源，抽共用签名函数避免重复）回收未被打断段的原 `spanParams`，同时向内部调用返回 `intactSpanSigs`（或直接在 `CurveTool` 计算被消耗滑条的未选中签名）。
- `src/chart/editing/CurveTool.ts`：
  - 抽取辅助函数解析选区对每条滑条命中的逻辑段集合（统一处理 `{kind:'note'}`、`{kind:'slideRegion'}` 及两端 `slideNode` 大弧闭包）；
  - 改造 `curveBoxOps` 与 `curveBoxGhostNotes`：不触发组合时仅对选中段调用 `applyParamToSelectedSpans`；触发组合时保留未选中且未破坏的既有段（仅刷「新连段 + 选中既有段」）；
  - 改造 `execCurveOps`：将 `selectedItems.length >= 2` 改为 `selectedItems.length > 0`（有选区时走 `curveBoxOps` 并在 `ops.length > 0 && curveDraft` 清草稿，无作用即返回 `[]`；仅 `selectedItems.length === 0` 时回落光标语义）；
  - 检查 `curveToolClickOps`：确认 `hitInSelection` 且 `curveBoxOps` 返回 `[]` 时的回落边界（详见下方自检结论）。
- `src/chart/editing/ToolActionMatrix.ts` & `src/chart/components/canvas/FinalVirtualCanvas.tsx`：
  - `combineOps` / `boxSelectOps('slide')` / `execSlideOps` 透传 `beatDisplay` 给 `combineSelectionIntoSlide`（以精确对齐带 `subBeat` 滑条的端点签名）。

### 拟补锁测规划
1. `tests/unit/chart/editing/CurveTool.test.ts`：
   - 多段滑条仅框选/点选其中 1 段（`slideRegion` 及 `[slideNode(0), slideNode(1), slideRegion(0)]`）走 `boxSelectOps('curve')` / `curveToolClickOps` / `execCurveOps` → 仅目标段重烘焙并写入 `bySpan[0]`，未选中段（直线、自由段或其他缓动/模板段）连接点与参数原样保留；
   - 大弧 `hidden` 点鼓出选框外、选区仅含某段两端 `slideNode`（无 `slideRegion`）→ 大弧闭包正确应用该段、不波及其余段；
   - 仅选单个孤立 `slideNode`（不成段且来源=1）→ `boxSelectOps('curve')` 与 `execCurveOps` 均返回 `[]`（不修改整条、不挂锚点）；
   - `Shift+W`（`execCurveOps`）单选 `1` 个 `slideRegion` 或 `Ctrl+左键` 单选 `1` 条 `{kind:'note'}` 滑条（光标在空白处）→ 直接作用于选区（并在有 `curveDraft` 时清草稿）；单选 `1` 颗单键 → 返回 `[]` 不误挂锚点；
   - 组合 + 曲线（`1=1`）：单键 + 3 段 SP 滑条的局部子段同框 → 整条并入链，新连段 + 被选中子段刷当前配置，未选中且未被切开的既有段保留原形状与原 `spanParams`；单键插入既有 SP 段中间将其切开 → 两侧新段均重烘焙为当前配置；级联接合进来的未选中滑条保留原既有段。
2. `tests/unit/chart/editing/SlideCombination.test.ts` & `ToolActionMatrix.test.ts`：
   - 仅点选 `slideRegion` + 另 1 颗音符（或另一条滑条的 `slideRegion`）→ 触发滑条组合；仅选单条滑条的 `slideRegion` → 来源=1 返回 `shouldCombine: false`；
   - 组合含 `spanParams` 的既有滑条时，未被打断既有段保留原 `spanParams`，被打断段清除原参数。
3. `tests/unit/rendering/render/GhostPreview.test.ts`：
   - 悬停已选中的单段 `slideRegion` 或 `Shift+框选` 多段滑条子段 → 幽灵预览仅重烘焙选中段，未选中段不被错画成新曲线；组合幽灵同理保留未选中既有段形态；
   - 补测 `selectedItems` 仅含单颗孤立 `slideNode` 时，悬停与框选的幽灵回落符合预期。

---

## 自检结论（2026-12-02，文档与设计审查）

1. **文档一致性核对**：
   - [ADR-0008](../../../docs/adr/0008-工具交互机制.md)（修订记录、§2 单击/框选矩阵、§3 `Shift+W`、§4 滑条吸入）、[ADR-0009 §3](../../../docs/adr/0009-SP绿条与段曲线模型.md)、[ADR-0002 §4](../../../docs/adr/0002-快捷键系统与自定义配置.md)、[map.md](../map.md) 与本票已逐条对齐；`CONTEXT.md` 术语无新增或冲突；`docs-site/` 无涉及本次细则的冲突文案。
2. **发现的潜在考虑不周与回退风险（实现前必须在设计上堵住）**：
   - **风险 A（`curveToolClickOps` 在“仅选了单个孤立 `slideNode`”或“选中 `slideRegion` 与当前配置等价”时点选区内部会退化为挂锚点）**：
     - 现状 `curveToolClickOps`（[CurveTool.ts L466-L494](../../../src/chart/editing/CurveTool.ts#L466-L494)）是：`if (hitInSelection) { if (ops.length > 0) return ops; } // 否则落下去挂锚点！`
     - 按本票改完后，若用户在 `R` 只选中了 1 个 `slideNode` 再切 `W` 点击该 `slideNode`，因 `curveBoxOps` 返回 `[]`，`curveToolClickOps` 会按现有 fallback 在该处挂起 `curveDraft` 首击锚点（同时清选区）。这与 `slide` 工具点选区但来源 `< 2` 回落两击首击是一致的（ADR-0008 §2 注释：“来源 <2 → 不组合、回落两击直放”），`GhostPreview.test.ts:449` 也锁定了“无实际变更 → 回落 `curveToolClickOps` 后续分支”。**注意**：实现时必须保持 `GhostPreview` 与 `curveToolClickOps` 这条回落完全对称（当 `selectedItems` 含 `slideRegion` 且配置等价时，`hit === slideRegion` 回落到单段等价重烘焙即只 `[clearSel]`；但若此时 `curveDraft` 非空，已有 `issue 275` 优先两击成条）。
   - **风险 B（`combineSelectionIntoSlide` 保参时的“同位置端点碰撞 / 跨度内插点 / `subBeat` 归一化”边界）**：
     - 已知 `SlideCombination.ts` 之前一直忽略 `spanParams`，`SlideCombination.test.ts:146` 的标题写着 `BPM/slideRegion 不参与不消耗`。把 `slideRegion` 纳入触碰来源后，该用例（同时含 `slideNode(1,0)` 与 `slideRegion(1,0)`）仍为 `shouldCombine: true` 且结果不变；但若既有任何其它测试依赖「选 `slideRegion` + 单键不触发组合」，实现前须复查并更新为新定案。
     - **同位多段或重合端点签名碰撞**：如果谱面通过代码导入存在两条端点 `(beat, lane)` 完全重合的滑条，一条选中、一条未选中，`spanSig` 仅靠端点 `(trueBeat, lane)` 会发生签名碰撞。规避方式：在组合构造阶段直接按**原对象下标 / 段序身份**标记“被选中/新生成的段”，而不只靠事后字符串签名反查——具体做法是先计算每个被消耗滑条的 `selectedOrdinals`，为每条滑条记录带 `sourceTag: { noteIndex, ordinal }` 或仅保留未选中既有段的 `(sig, param, intact)` 列表，在 `dedup` 与 `mergeChainWithSlides` 时若同一位置发生了其它节点的并入或跨越，确保只有真正原封不动整段搬运过来的块才保留 `intact` 标记。
     - **旧 `Long` 类型降级细节**：`SlideCombination.ts:254` 的 `mergeChainWithSlides` 存在 `const type: 'Slide' | 'Long' = 'Slide'`（并未按 ADR-0008 §4 把含 `Long` 的组合维持为 `Long`）。本票不扩大范围，但实现组合保参时注意不要进一步破坏已有 `Long` 行为（纯 `applyParamToSelectedSpans` 不组合时用 `{ ...slide }` 保留原 `type`）。
   - **风险 C（`Shift+W` 对 `selectedItems.length === 1` 的行为变化）**：
     - 旧行为：选了 1 颗 `Single` 音符时按 `Shift+W` 会忽略这 1 颗音符并在光标处挂锚点。
     - 新行为（`2=A`）：只要 `selectedItems.length > 0` 即先尝试选区，选了 1 颗 `Single` 音符时按 `Shift+W` **无事发生**（不再在光标处挂锚点），与 `Ctrl+E` 完全一致。需要确认单元测试中不存在“带着 1 颗选中单键按 `Shift+W` 期望挂锚点”的旧用例（已排查 `CurveTool.test.ts` 当前不存在此类用例）。
3. **性能评估**：
   - `curveBoxGhostNotes` 会在 `W` 态悬停选区或 `Shift+拖框` 的每一帧 `mousemove` 中运行。
   - **红线**：严禁在循环内对同一滑条多次调用 `regenerateSpan`（每次都会复制全条 `connections`，多段长条下会退化为 $O(S^2 \cdot P)$ 热路径分配）。必须实现单趟扫描的 `applyParamToSelectedSpans`，且 `curveBoxGhostNotes` 继续只遍历 `items` 涉及的滑条，绝不复制未受影响的全谱 `notes`。
   - **组合保参路径**：只在选区满足组合门槛（来源 `≥ 2`）时才扫描被消耗滑条的既有 `spanParams`，时间复杂度保持 $O(\text{被消耗滑条连接点数})$，对普通无选区/单段悬停零额外开销。
4. **兼容性评估**：
   - **零非兼容变更**：不改动 `ChartNote` / Bestdori 导出 JSON 结构、不改动 `AppSettings` / `settings.curve` 存储 schema、不改动 `SelectionItem` 与 `MatrixOp` 联合体类型、不改动快捷键绑定。
   - `combineSelectionIntoSlide` 若追加 `beatDisplay` 参数，须设为可选参数（如 `beatDisplay = 4` 或按 `(beat, subBeat)` 精确键兜底），保持既有双参调用点与旧单测 100% 向后兼容。

## Comments

- 2026-12-02 围绕用户反馈「框选滑条子段后用 `W` / 在 `W` 态框选子段均作用于整条滑条」完成全工具横向排查，并经多轮确认拍板 4 项定案（`1=1`、`2=A`、`3` 补齐 `E` 连接带组合且其余工具维持现状）。按用户要求本轮仅立票、更新 ADR / `map.md` 并完成自检，暂不修改业务与测试代码。
- 2026-12-02 实现完成（按定案逐条落地，未改 ADR 语义）：
  - `SpanCurve.ts`：新增 `spanSignature`（与 `connTrueBeat` 同口径）与单趟 `applyParamToSelectedSpans`；`applyParamToAllSpans` 退化为全序数薄包装，二者共用 `applyParamToSpans` 核心（未选中段原样搬运既有 hidden 与 `bySpan`）。
  - `SlideCombination.ts`：`computeSlideCombine` 将 `slideRegion` 与 `slideNode` 同等视为触碰来源；新增可选 `beatDisplay = 4`；`carryIntactSpanParams` 按段端点签名回收所有被消耗滑条（含级联接合）未被打断段的 `spanParams`；`SlideCombineResult` / ghost 增补 `consumed`。
  - `CurveTool.ts`：新增 `selectedSpanOrdinals`（整条 / `slideRegion` / 两端 `slideNode` 大弧闭包 / 孤立结点无事发生）、`selectedSpanSigs`、`consumedSpanSigs`；`curveBoxOps` 与 `curveBoxGhostNotes` 同源改造（不组合只刷选中段；组合只刷「新连段 + 明确选中既有段」）；`execCurveOps` 门槛改为 `selectedItems.length > 0`，选区无可作用对象时静默 `[]` 不回落光标。
  - `ToolActionMatrix.ts` / `FinalVirtualCanvas.tsx`：`combineOps` / `boxSelectOps('slide')` / `execSlideOps` 透传 `beatDisplay`（`ExecInput` 新增可选字段，旧调用兼容）。
  - 锁测：`CurveTool.test.ts`（子段三路径、大弧闭包、孤立结点、`Shift+W` 单选/单键、组合保参与切开、级联保参）、`SlideCombination.test.ts`（`slideRegion` 来源计数、签名回收）、`ToolActionMatrix.test.ts`（`slideRegion` 组合与 `Ctrl+E`）、`GhostPreview.test.ts`（幽灵精确粒度与组合保形）。
  - 验证：`npx tsc --noEmit` 通过；上述 4 个测试文件 272 条全绿；全量 `vitest run` 5927/5928（唯一失败为 `tests/perf/RendererPerf.test.ts` 缩放帧预算 19.1ms > 16ms，单跑该文件 25/25 通过，属并发负载抖动，与本次改动无关）。
  - 遗留（本票不扩大范围）：`mergeChainWithSlides` 仍固定输出 `type: 'Slide'`（未按 ADR-0008 §4 维持 `Long`），组合保参路径沿用该现状；被切开旧段的**形状点**仍留在产物连接序列中，仅清除其 `spanParams`（W 路径会随后按当前配置重烘焙新段）。
