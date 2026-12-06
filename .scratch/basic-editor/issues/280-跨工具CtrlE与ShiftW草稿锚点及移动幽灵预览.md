# 280 · 非滑条/非曲线工具态下 Ctrl+E / Shift+W 草稿锚点与移动幽灵预览

Type: grilling
Status: resolved（2026-12-02 已实现并锁测，待用户人工验收）
Blocked by: none
Related: [ADR-0002 §4](../../../docs/adr/0002-快捷键系统与自定义配置.md) · [ADR-0008 §3/§4](../../../docs/adr/0008-工具交互机制.md) · [65](./65-Slide临时锚点与幽灵hover.md) · [276](./276-滑条段在其他可交互工具下的悬停描边与选区批量操作预览范围.md) · [278](./278-右键与拖拽手势下的幽灵抑制、框选高亮隔离及曲线草稿清理边界.md)

## 来源

2026-12-02 用户反馈：在非 `slide` 工具态按 1 次 `Ctrl+E` 放置首击草稿点后，移动光标没有幽灵预览，与正常 `E` 状态下点击后的幽灵预览表现不一致（`Shift+W` 同样如此），并通过 `/grill-me` 对齐关联边角口径。

---

## 症状与根因

1. **`Ctrl+E`（`slideBuffer`）在非 `slide` 工具态下无移动幽灵**：
   - `execSlideOps`（`ToolActionMatrix.ts`）与 `renderSlideBuffer`（`render.ts`）均不限定 `armedTool`，故首击能正常挂点并画实心锚点；
   - 但 `renderToolPreview`（`render.ts`）的 `anchored` 越界冻结判据与滑条 live 预览分支硬编码了 `rc.armedTool === 'slide'`，且其他持有预览的工具分支（`mirror` / `single` 等键型 / `curve` / `paste`）会提前 `return`，导致光标移动无连接带与终点幽灵。
2. **`Shift+W`（`curveDraft`）在非 `curve` 工具态下完全不可见，且缺独立锚点绘制**：
   - 渲染层仅有 `renderSlideBuffer`，缺少对应的 `renderCurveBuffer`；`curveDraft` 锚点仅在 `renderToolPreview` 满足 `rc.armedTool === 'curve'` 且异拍时由 `renderSlideGhost` 一并画出。
   - 非 `curve` 态按 1 次 `Shift+W` 后既无首击锚点、也无移动预览；即使在 `W` 态内，光标停在同拍或无 `pos` 时锚点也不可见。
3. **跨工具并存与布局重绘守卫**：
   - 非工具态连续按 `Ctrl+E` 与 `Shift+W` 可同时挂起两份草稿；
   - `FinalVirtualCanvas.tsx` 的 `needsCurvePaint` 只在 `next.armedTool === 'curve'` 时因 `curveConfig` 变化重绘。

---

## 定案（用户 2026-12-02 `/grill-me` 确认）

1. **Q1（`curveDraft` 首击锚点）**：新增不透明实心锚点绘制 `renderCurveBuffer`，与 `renderSlideBuffer` 同口径，不受 `armedTool`、光标同拍或 `hoverPos === null` 限制。
2. **Q2（跨工具草稿幽灵优先级 = A）**：任意工具态下只要存在 `slideBuffer` 或 `curveDraft`（非画笔进行中），光标 live 预览（含越界冻结 `frozenCursor`）优先显示挂起草稿的连线 + 终点，压住当前持有工具的悬停幽灵；同工具态内悬停选区时的批量预览仍保持 issue 276 `Q4=1` 优先。
3. **Q3（`slideBuffer` 与 `curveDraft` 互斥 = A）**：挂起新草稿时清除对方，画布至多保留一个待连接草稿。
4. **Q4（切工具清理边界）**：维持既有 `useEffect([armedTool])` 行为——切离对应工具即清（如 `single → mouse` 清掉 `Ctrl+E` 草稿），从指针/其他态切入对应工具（如 `mouse → E`）则保留。

---

## 实现落点

- `src/rendering/render.ts` & `src/rendering/index.ts`：
  - 抽取 `renderAnchorSprite`，导出 `renderCurveBuffer` 并在 `renderChart` 中于 `renderSlideBuffer` 后调用；
  - `renderToolPreview` 解除 `anchored` 与草稿 live 预览的 `armedTool` 门控（注意使用 `rc.slideBuffer != null` 兼容测试中省略该字段的 `undefined`），跨工具挂起草稿时压住 `mirror` / 放置 / 粘贴 / 对侧段悬停与对侧选区批量预览。
- `src/chart/editing/ToolActionMatrix.ts`、`src/chart/editing/CurveTool.ts`、`src/chart/components/canvas/FinalVirtualCanvas.tsx`：
  - `clickOps('slide')` / `execSlideOps` 与 `curveToolClickOps` / `execCurveOps` 各自在写入非空锚点时清除对方草稿，并在 `applyOps` 中兜底同步互斥；
  - `execCurveOps` 透传 `input.slideBuffer`、`execSlide` 透传 `curveDraft`；放宽 `needsCurvePaint` 对 `flags.curveDraftActive` 的工具限制。
- `docs/adr/0002-快捷键系统与自定义配置.md`、`docs/adr/0008-工具交互机制.md`：补记跨工具草稿预览、实心锚点与互斥规则。

---

## 锁测

- `tests/unit/rendering/render/GhostPreview.test.ts`：
  - `renderCurveBuffer` 在 `mouse` / `single` / `curve` 且 `hover: null` 时均实心绘制锚点；
  - 非 `slide` 工具态（`mouse` / `single` / `paste` / `mirror` / `curve`）挂起 `slideBuffer` 与非 `curve` 工具态（`mouse` / `single` / `paste` / `mirror` / `slide`）挂起 `curveDraft` 时，移动光标及越界 `frozenCursor` 均正确绘制草稿 live 预览并压住原工具幽灵。
- `tests/unit/chart/editing/ToolActionMatrix.test.ts` & `tests/unit/chart/editing/CurveTool.test.ts`：
  - `execSlideOps` / `clickOps('slide')` 与 `execCurveOps` / `clickOps('curve')` 在挂起新草稿时清除对方草稿的互斥锁测。

---

## Comments

- **2026-12-02**：初次全量 `npm test` 检出 `PatternPasteGhost.test.ts` 因未传 `slideBuffer`（`undefined`）被 `!== null` 误判为已挂锚点；已修正为 `!= null`。最终验证：`npx tsc -b` 0 错误，`npm test` 491 文件 / 5904 用例全绿。
- **2026-12-02（`/code-review` 评审收口）**：
  - 修复 Spec 评审发现：`GestureSession.commitPen` 补齐清除跨工具残留的 `slideBuffer`（并补 `GestureSession.test.ts` 锁测）；
  - 修复 Standards 评审建议：抽 `ToolActionMatrix.slideAnchorOps` 消除重复、将 `crossToolDraft` 改名为 `hasOppositeToolDraft`、ADR-0002 / ADR-0008 补标 `issue 280`；
  - 已知接受边界：`W`（曲线）态按 `Ctrl+E` 挂起 `slideBuffer` 后悬停 `slideRegion`，按 Q2=A 口径幽灵显示 `slideBuffer` 连线预览，此时左键点击或 `Shift+W` 仍执行 `W` 自身的段重烘焙（与持 `single` 态按 `Ctrl+E` 时左键仍放单键同构）。
