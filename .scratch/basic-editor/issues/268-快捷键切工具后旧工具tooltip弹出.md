# 268 · 快捷键切工具后旧工具 tooltip 在原点击位置弹出

Type: bug
Status: resolved（2026-11-29 二轮回归后修复并锁测，待页面验收）
Blocked by: none

## 来源与症状
用户 2026-11-29 二轮反馈：① 点工具后用快捷键切到其它工具，旧工具仍留有焦点状态框（虽已无 tooltip）；② 再切到别的窗口然后切回来，之前鼠标点选的工具会自动弹出 tooltip。

## 根因（Playwright 实测）
- 切到曲线后旧「技能」按钮仍是 `activeElement`，`:focus-visible=true`、`outline=solid/2px`（只隐藏了 tooltip，没有移走焦点）；窗口失焦/回焦在用户环境里会向仍聚焦的旧按钮再派发 `focus`，而当前实现把 `focus` 当作失效解除条件，于是 suppression 被清、tooltip 回弹。实测 `blur()` 后 Tab 仍从「技能」走到「左滑」，顺序不回退。

## 兼容性边界（不得回退）
- ADR-0008 §2 原则 3 三出口、§7 Esc 五档链、`useCanvasCapsule` 的 Esc 回焦胶囊、ADR-0023 片段粘贴态均不变；不改 `armedTool` / 选区 / 键位 / schema。ADR-0002 §5 的 hover 提示与首次键盘聚焦提示保留；切走工具后旧按钮不再自动恢复提示，只接受新的 `pointerenter` 或点击。

## 本轮实现口径（待验收）
`armedTool` 变化时：给切走前按钮记失效标记、清除切入按钮的失效标记；若旧按钮正是 `activeElement`，对它 `blur()`（焦点环消失，Tab 起点实测保持）。解除条件去掉 `focus`，只留 `pointerenter` / 点击已失效的旧按钮（点击当前高亮工具退出仍按切走标记失效）；CSS 压制仍用 `:where()` 让特异性真正高于 hover / focus-visible，焦点环规则本身不动。**不**全局 blur、**不**迁焦画布、**不**动 Esc 链、**不**加 `is-active` 门控。

## 锁测
- DOM（`tests/dom/workspace/WorkspaceToolRail.test.tsx`）：先 `focus()` A 再外部切换，断言 A 带失效标记且不再是 `activeElement`；`pointerenter` / 再点击才解除；快捷键切回该工具时也清除；`aria-pressed` / `armedTool` 不变。
- 人工页面验收：切工具后旧 tooltip 立即消失、旧按钮无焦点环；切窗回来不回弹、重新悬停恢复；Tab 下一站仍是下一工具；快捷键切回后压制清除、悬停恢复提示。调试期用过的一次性 Playwright 探针未入库。
- 静态（`tests/static/ToolRailTooltipFocus.test.ts`）：保持压制选择器特异性、`hover` / `:focus-visible` / outline 仍在、不加 `is-active` 门控、不全局隐藏；jsdom 不计算伪类与层叠、也不模拟窗口切换，这部分由人工页面验收兜底。

## Comments
- **2026-11-29 二轮回归收口**：`5ea1bc4b` 已让 tooltip 在切工具时消失，但旧按钮仍聚焦（`outline=solid/2px`）且 `onFocus` 解除会被窗口回焦触发导致回弹。本轮改为条件 `blur()` 旧按钮并移除 `focus` 解除。`tsc -b` / eslint 干净，DOM + 静态 11/11，全量 vitest 5638 用例全过；Playwright 实测按 `w` 后 `activeElement=BODY`、旧按钮 `outline=none/3px`、tip `opacity=0`，切窗回来仍 `0`，重新悬停恢复 `1`，Tab 从「滑键」仍到「技能」，快捷键切回后压制清除且悬停恢复提示，禁用粘贴 tooltip 不变；语义已回写 ADR-0002 头部修订与 §5。
