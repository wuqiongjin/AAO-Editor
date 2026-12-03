# 284 · 曲线画笔 pending 静默采样误锁方向、跨工具草稿闪断与按住态悬停隔离

Type: bug
Status: resolved（2026-12-04 已实现 + 锁测 + 双轴 `/code-review` 收口）
Blocked by: none
Related: [ADR-0002 §4](../../../docs/adr/0002-快捷键系统与自定义配置.md) · [ADR-0008](../../../docs/adr/0008-工具交互机制.md) · [ADR-0009 §3](../../../docs/adr/0009-SP绿条与段曲线模型.md) · [278](./278-右键与拖拽手势下的幽灵抑制、框选高亮隔离及曲线草稿清理边界.md) · [280](./280-跨工具CtrlE与ShiftW草稿锚点及移动幽灵预览.md) · [282](./282-曲线工具画笔误触.md) · [283](./283-曲线工具悬停滑条段去幽灵改描边与SP幽灵带体半透明化.md)

## 来源

2026-12-03 对 issue 272–283 评审（报告见 `/tmp/review-issues-272-283.md`）检出：围绕 issue 282 v3（曲线画笔 `penPending` / `curveClickHeld`）与 issue 280 / 283 的联动存在 1 处 P0 缺陷、3 处 P1 缺陷与 1 处 P2 边界漏口。

## 症状与根因

### #1 [P0] `penPending` 静默采样提前锁死 `pen.dir`，起笔前 1–2px 反向微抖废掉整笔画笔
- **位置**：`src/chart/editing/GestureSession.ts:422-428, 790-791`；`src/chart/editing/CanvasGesture.ts:463-464`
- **症状**：在 `W`（曲线）态下使用 `1/64` 精度或缩小视图（1 个采样步 `< 1~2px`）时，按下后未满 200ms 期间手指若先朝反方向轻微抖动 1 步，再按住满 200ms 朝正确方向划出整条曲线，画布无预览、松手整笔被吞掉。
- **根因**：`GestureSession.move()` 在 `this.pen && !this.moved` 的 pending 分支每帧调用 `samplePen(input.x, input.y, false)`，直接将 `penAppendSamples` 返回的 `dir` 写回 `pen.dir`。一旦微抖落入 1 个反向采样点，`pen.dir` 即永久锁死在反方向，后续正常方向的所有采样均被 `CanvasGesture.ts:464` 丢弃。

### #2 [P1] `W` 态挂起跨工具 `slideBuffer` 后按在 `slideRegion` 上，`slideBuffer` live 预览闪断消失
- **位置**：`src/rendering/render.ts:1563, 1614-1630`；`src/chart/editing/GestureSession.ts:734-736`
- **症状**：`W` 态按 `Ctrl+E` 挂起 `slideBuffer`（issue 280），再左键按在既有 `slideRegion` 上（未起笔）时，原本可见的 `slideBuffer` 连接带预览瞬间消失，违背 issue 278 Q7「幽灵预览连续性原则」与 issue 282 v3 定案 5。
- **根因**：`render.ts:1563` 的 `penPending` 故意不排除 `hasSlideAnchor`；按在 `slideRegion` 上时 `GestureSession.ts:734` 将 `penPendingPos` 置为 `null`；`render.ts:1616` 执行 `else if (penPending) pos = rc.penPendingPos ?? null;` → `pos = null`，L1624 `if (!pos) return;` 直接短路，跳过 L1627 的 `renderSlideDraftPreview`。

### #3 [P1] `penPending` / `curveClickHeld` 按住漂移时 `hoverItem` 未锁定/隔离，误亮邻近段描边
- **位置**：`src/chart/components/canvas/FinalVirtualCanvas.tsx:430-442`；`src/rendering/render.ts:373-378, 559-561`
- **症状**：在既有滑条段 A 上按下进入 `penPending`（`penPendingPos = null`），200ms 内轻微拖擦到相邻滑条段 B 上时，画面熄灭 A 改亮 B 的浅黄 hover 描边，但松手按按下点实际修改的是 A（所见 ≠ 所得）。同理 `curveClickHeld` 按住移动经过其它音符时，无关音符会闪烁 hover 描边。
- **根因**：`FinalVirtualCanvas.tsx:432` 仅在 `selectionBox || dragging` 时短路 `hoverItem`，未处理 `penPending` / `curveClickHeld`；`render.ts` 也未锁定按下命中的 `slideRegion`。

### #4 [P1] `CurveTool.ts:625` 非空断言 `input.curveConfig!` 未判空，存在运行时崩溃隐患
- **位置**：`src/chart/editing/CurveTool.ts:625`
- **根因**：`curveToolClickOps` 签名允许 `curveConfig?: CurveConfig | null`，上方 L596/L605 均判空，唯独 L625 在 `draft !== null` 时直接传 `input.curveConfig!` 给 `curveChainClickOps` → 访问 `config.templateId` 抛出 TypeError。

### #5 [P2] `penPending` / `curveClickHeld` 按住期间视口滚动/缩放后，已作废单击的锁定幽灵未清理
- **位置**：`src/chart/editing/GestureSession.ts:582-589`
- **症状**：在 `penPending` 或 `curveClickHeld` 期间滚轮滚动/缩放，`viewportChangedDuringPress` 置 `true`（松手将作废本次单击），但 `penPendingPos` / `lockedCurvePos` 仍持续显示锁定幽灵，直至松手无事发生。

## 初步修法方向（执行前深入核对，非最终定案）

1. **#1**：pending 阶段不调用带方向锁的 `penAppendSamples`，改为轻量记录原始轨迹点（`rawTrail`，同时保留每步 `canvasDy` / 越界交点信息，避免重放时丢失倒流区跨层保护 `penMaxBeatsForCanvasDy` 与 `penExitCrossing`）；仅在真正起笔（`penCanStart` 为真）那一帧，以「按下点 → 起笔点」的净拍差确定方向并按 `rawTrail` 重放采样。
2. **#2**：`renderToolPreview` 中当 `hasSlideAnchor` 为真时，计算 `pos` 走 `freezeGestureCursor(livePos, frozenCursor, true)`，不被 `penPendingPos === null` 截断。
3. **#3**：`curveClickHeld` 与空白 `penPending` 期间屏蔽 live `hoverItem`；按在 `slideRegion` 上的 `penPending` 按下方「待调查/待确认点」定口径。
4. **#4**：`CurveTool.ts:625` 前增加 `if (!input.curveConfig) return [{ t: 'setCurveBuffer', draft: null }, clearSel];`。
5. **#5**：`GestureSession.onViewportChange` 在 `!this.moved` 时清理已作废单击的 `lockedCurvePos` / `penPendingPos`（或退出 `curveClickHeld`）。

## 待调查 / 待确认点（执行时再深入判断）

- **待确认 A（联动 #2）**：`W` 态挂起跨工具 `slideBuffer` 且左键按在**空白处**进入 `penPending` 时，`slideBuffer` live 预览应继续跟随 `livePos` 还是锁在 `penPendingPos`？（注：此时松手单击实际走 `W` 挂新 `curveDraft` 并清 `slideBuffer`，并非完成 `slideBuffer`。）
- **待确认 B（联动 #3）**：`W` 态直接按在既有 `slideRegion` A 上进入 `penPending` 后，若未起笔前鼠标移出 A 擦到 B，描边是「锁定在按下点 A 不漂移（直到起笔转 `penActive` 或松手）」，还是「离开 A 即灭、绝不亮 B」？前者更贴合「松手必改 A」的所见即所得，后者更贴合「光标已离开 A」直觉，需在实现时结合 `GestureSnapshot` 复杂度评估。
- **待调查 C（联动 #1）**：pending 期间发生视口缩放/滚动后再触发 200ms+8px 起笔时，`rawTrail` 应存画布坐标还是按当时视口已换算的 `PenPoint`（保留 issue 282 v3「按当时视口转 chart 坐标」的既有意图），需在写锁测前核实 `onViewportChange` 交互。

## 锁测（已落盘）

1. `tests/unit/chart/editing/GestureSession.test.ts`：
   - `1/64` 精度下 pending 期间反向微抖 2px（`< 200ms`）→ arm 后正向划出曲线 → 正常起笔并锁定正向、产出正向自由段（回归 #1）；
   - pending 先反向抖动再横向回正到起点 1 步以内起笔 → 清掉亚步长抖动、保持 `dir = 0` 不被旧抖动锁反（回归 #1 边界）；
   - 按在 `slideRegion` A 上进入 pending → 快照 `penPendingRegion` 锁定 A，`end`/`cancel`/`onToolChange`/起笔同步清空（回归 #3 B1）；
   - `penPending`（空白与 `slideRegion`）与 `curveClickHeld` 期间触发 `onViewportChange` → 解除按下点视觉锁定（`CLEARED_CURVE_HOLD`，恢复跟随实时光标不断流），同时仍作废单击、阻止框选且续拖仍可起笔（回归 #5 方案 A）。
2. `tests/unit/chart/editing/CurveTool.test.ts`：
   - `penAppendSamples` 零拍差且 `dir === 0` 时返回 `{ samples: [], dir: 0 }` 不误锁 `1`（回归 #1）；
   - `curveToolClickOps` 在 `curveDraft !== null` 且 `curveConfig: null` 时安全清草稿与选区、不抛异常（回归 #4）。
3. `tests/unit/rendering/render/GhostPreview.test.ts`：
   - `armedTool === 'curve'` + `slideBuffer !== null` + `penPending: true`（无论 `penPendingPos: null` 或非空）→ `renderSlideDraftPreview` 继续跟随实时光标不闪断（回归 #2 + A1）；
   - `W` 态触发画笔（`penActive === true`）拖动期间，`renderSlideBuffer` 暂隐 `Ctrl+E` 实心锚点，未成条取消归 `false` 后恢复（回归用户实测追加）。
4. `tests/unit/rendering/render/SelectionVisual.test.ts`：
   - `penPending` 按在段 A 锁定 `penPendingRegion` 时，`hoverItem` 漂移到邻段 B / 单键 C 仍只亮 A；视口作废清 `penPendingRegion: null` 后灭；空白 `penPending` / `penActive` / `curveClickHeld` 均屏蔽 live `hover`（回归 #3 + B1 + #5）。
5. `tests/unit/rendering/cache/HighZoomPausedHover.test.ts`：
   - 瓦片模式下无选区且 `hoverItem = null` 时，`penPendingRegion` 锁定段仍触发 `renderSelectionOverlay` 描边（`/code-review` Spec 评审补齐）。

## Comments

- **2026-12-03（代码调研补充根因）**：
  - #1 另查出两处放大/同源点：① `pen.start.beat` 为 `snapChartPos` 量化拍位而 `samplePen` 取未量化 `rawBeat`，当落点偏网格线且 `precision = 64` 时哪怕纯横向微动 1px 也可能因量化差 `>= 1/64` 提前锁错方向；② `CanvasGesture.ts` `penAppendSamples` 在 `dir === 0 && |delta| <= 1e-9` 时错返回 `dir: 1`（已收口为返回 `dir: 0`）。
- **2026-12-03（用户拍板待确认 A / B 及 C 口径定案）**：
  - **待确认 A → A1**：`W` 态挂起 `Ctrl+E`（`slideBuffer`）后进入 `penPending`（无论按在段上还是空白处），`slideBuffer` live 预览统一继续跟随实时光标 `livePos`（与 `E` 态一致）。
  - **待确认 B → B1**：`W` 态按在既有 `slideRegion` A 上进入 `penPending` 时，浅黄描边锁定在 A 上不熄灭也不亮邻段 B/其它音符，直到起笔或松手（所见即所得）。
  - **待调查 C**：pending 阶段按**当时视口**将每次移动转成 `{ target: PenPoint, maxBeats }` 存入 `pendingTrail`；起笔帧净拍差 `>= stepBeat` 时定方向并回放，`< stepBeat` 时清空亚步长抖动保持 `dir = 0`。
- **2026-12-04（实现 + 双轴 `/code-review` 收口）**：
  - Spec 评审检出 `src/rendering/pipeline/noteLayerCache.ts:1161` 瓦片模式叠加层门控漏判 `penPendingRegion`，已补齐 `|| (rc.penPending && rc.penPendingRegion != null)` 与锁测；Standards 评审建议抽取 `GestureSession.ts` `CLEARED_CURVE_HOLD` 常量消除 6 处重复重置字段，已同步收敛。
  - 验证：`tsc -p tsconfig.app.json --noEmit` 0 错误；相关文件 ESLint 0 error（仅 `FinalVirtualCanvas.tsx` 存量 hook warning）；全量 `npm test` 490/491 文件（5990/5991 用例）通过，仅 `tests/perf/SimChartScale.test.ts` 在并发下触发 31ms vs 20ms 阈值，单独复跑 3/3 通过。
- **2026-12-04（用户手工验收反馈追加调整）**：
  - **#5 改为方案 A（防幽灵闪断回退）**：此前在 `onViewportChange` 仅清 `lockedCurvePos: null` 而保留 `curveClickHeld: true`，会导致滚轮缩放时 `curveDraft` 缓动连线预览突然消失、松手再闪回（违背 issue 278 连续性原则）。改为 `onViewportChange`（`!this.moved`）直接下发 `CLEARED_CURVE_HOLD` 解除按下点视觉锁定，使预览平滑跟随实时光标，同时保留内部 `this.curveClick` / `this.pen` 占位（仍按 issue 197 作废单击、不进入框选、续拖可起笔）。
  - **追加视觉收口（`W` 态 `Ctrl+E` + `penActive`）**：`renderSlideBuffer` 在 `rc.armedTool === 'curve' && rc.penActive` 时暂隐 `Ctrl+E` 实心锚点，避免画笔拖动中旁边残留孤立端点；若中途 `Esc` / 无效笔画取消未成条，`penActive` 归 `false` 后自然恢复。
  - 复验：`tsc -p tsconfig.app.json --noEmit` 0 错误；改动文件 ESLint 0 error（仅存量 hook warning）；定向 5 文件 282 测全绿；全量 `npm test` 489/491 文件（5990/5992 用例）通过，并发竞争导致的两条耗时敏感用例（`tests/perf/SimChartScale.test.ts`、`tests/dom/preview/VideoExportFlow.test.tsx`）单独复跑 44/44 全通过。
