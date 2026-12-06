# 266 · 方向键镜像后谱面代码与上传方向翻转及 `source` 受管字段泄漏

Type: bug
Status: resolved（2026-11-29 已实现并锁测，待页面验收）
Blocked by: none
Related: [153](./153-宽松谱面代码兼容与画布投影.md)、[156](./156-Apply闸门与Bestdori上传清洗定案.md)、[221](./221-对齐Bestdori谱面代码自定义属性保真与滑条首结点flick渲染忽略.md)、[ADR-0014](../../../docs/adr/0014-宽松谱面代码源数据与画布投影.md)

## 来源与症状

用户 2026-11-28 附诊断包反馈严重缺陷：
1. 用户基于导入谱面（`Chart[0]`，SPECIAL 31）在画布编辑加强版（`Chart[1]`，SPECIAL 33，`chartCodePristine: false`），期间对若干右方向键执行了水平镜像（6 处原位镜像 + 6 处镜像后复制/移动，共 12 处）。
2. 本地画布、静态预览、动态仿真场、视频导出与键音全部显示为正确的**左方向键**（`Chart[1].notes` 中 `LDirectional: 114`、`RDirectional: 110`）；但本地谱面代码弹窗及发布至社区后的谱面代码中，这 12 颗 `LDirectional` 全部被输出为 `"direction": "Right"`（`Left: 102`、`Right: 122`），导致上传社区后方向改变，部分靠右轨音符（如 `lane: 6, width: 2`）甚至向右越出轨道。
3. 排查附记：诊断包内 `chart/project.json` 存的是本地工程持久化结构 `StoredChartProject`（`charts[i].notes` 为内部 `ChartNote[]`，方向键 `type` 为 `LDirectional` / `RDirectional`），直接将其粘贴进只认 Bestdori 谱面代码的代码框会触发 `validateChartCode` 报未知 `type`，属层级格式差异而非额外数据损坏。

## 调查与根因

最小确定性复现：`[{"beat":0,"type":"BPM","bpm":120},{"beat":11,"lane":5,"type":"Directional","width":2,"direction":"Right"}]` → `convertChartCodeToNotes` → `mirrorNote` → `convertNotesToChartCode`，画布音符为 `type: "LDirectional", lane: 1`，序列化产物却为 `direction: "Right", lane: 1`。

三步因果链：
1. **解析阶段给所有标准 `Right` 挂了冗余 `source`**（`src/chart/editing/ChartConverter.ts` `convertChartCodeToNotes`）：为保留 ADR-0014 §3 的 `"Other"` 等非标准方向值，写了 `else if (!isLeft) directionalNote.source = asSource(raw)`，导致所有标准 `direction: "Right"`（即使无任何未知字段）解析为 `RDirectional` 时均挂上整份原始 `source: { ..., direction: "Right" }`。
2. **镜像阶段未清理 `source.direction`**（`src/chart/editing/NoteEditing.ts` `mirrorNote`）：`LDirectional ↔ RDirectional` 分支仅浅拷贝 `{ ...n, lane: mirrorLane(n.lane), type: ... }`，旧 `source.direction: "Right"` 原样残留在新 `LDirectional` 上，并随复制粘贴（`structuredClone`）继续扩散。
3. **序列化阶段无视 `note.type` 被 `source.direction` 反向覆盖**（`src/chart/editing/ChartConverter.ts` `convertNotesToChartCode`）：`if (note.source && typeof note.source.direction === 'string' && note.source.direction !== 'Left') mapped.direction = note.source.direction` 未限定 `note.type === "RDirectional"`。画布/预览/键音只读 `note.type`，而谱面代码弹窗、另存为与社区发布（`usePublishEntry` → `convertNotesToChartCode`）全走该序列化函数，形成脑裂。

**同源姊妹缺陷（`overlaySource` 可选受管布尔标记复活 & `NotesEqual` 旧受管字段误判）**：
- `sourceIfExtra` 将整份原始 JSON 对象（含 `flick: true` / `skill: true` / `hidden: true` / `charge: true` 及旧 `beat` / `lane` / `connections`）存入 `source`；而 `convertNotesToChartCode` 与 `NoteCodeOps.buildNoteCode`（滑条结点视图）仅在标记为真值时才往 `mapped` / `projection` 写键。`{ ...source, ...mapped }` 会导致画布上已被清除的可选标记（如 `NoteReplacementRules` 用单键覆盖滑条尾端点清掉 `flick`）从旧 `source` 中复活。
- 同一原因下，`NotesEqual.ts` 的 `sourceEqual`（issue 221）对 `source` 全键无差别深比较：当带自定义字段的音符经画布拖拽、方向键镜像或端点去标后，打开代码弹窗**一字不改直接点「应用」**，重建出的新 `source` 与旧 `source` 在已受管字段（如旧 `beat`/`lane`/`flick`/`direction`）上字面不同，会被 `pushHistoryIfChanged` 误判为有改动而压入空操作幽灵历史步（`Slide` 带顶层自定义字段时还会白白深比一遍旧 `source.connections`）。

## 定案（用户 2026-11-28）

1. **方向键解析、镜像与存量脏工程自愈**：
   - **解析**：标准 `"Left"` / `"Right"` 且无未知扩展字段时，`convertChartCodeToNotes` 不再挂冗余 `source`（仅存在未知字段，或 `direction` 既非 `"Left"` 也非 `"Right"` 如 `"Other"` 时保留 `source`）；
   - **镜像**：按 ADR-0014 §4「保留未被直接编辑的源字段」，镜像方向键属于直接编辑了方向——`mirrorNote` 剥离 `source.direction`（剥离后若无未知扩展字段则删掉整个 `source`；故 `"Other"` 镜像一次为 `"Left"`、再镜像回右为标准 `"Right"`，真正的未知扩展字段保留）；
   - **序列化兜底（存量自愈）**：`convertNotesToChartCode` 强制 `LDirectional` 恒序列化为 `"Left"`，仅当 `note.type === "RDirectional"` 时才允许回填非 `"Left"` 的字符串 `source.direction`，使已落盘的存量脏 `project.json`（内部 `notes` 仍为正确的 `LDirectional`）升级后自动自愈，无需手工迁移。
2. **一并收口 `overlaySource` 受管可选标记复活隐患**：
   - `ChartConverter` 的 `overlaySource` 及 `NoteCodeOps.buildNoteCode` 滑条结点视图合并 `source` 时，剔除当前类型已受管已知字段中未在 `mapped` / `projection` 出现的项（防止已清除的 `flick` / `skill` / `hidden` / `charge` 从 `source` 复活），未知字段与跨类型字段照常保留。
3. **诊断包谱面导出形态保持不变**：
   - 维持 `chart/project.json` 导出内部持久化结构不变（排查时放入 `<数据根>/projects/<id>/project.json` 即可原样载入，且保留内部状态最利于定位此类脑裂），不额外冗余导出谱面代码 JSON。

## 实现落点

1. `src/chart/editing/ChartConverter.ts`：
   - 导出各类型受管字段常量（`KNOWN_BPM` / `KNOWN_SINGLE` / `KNOWN_DIR` / `KNOWN_SLIDE` / `KNOWN_SYS` / `KNOWN_CONN`），单一真相源；
   - `overlaySource(source, mapped, known)`（新拷贝对象，不在位改写历史快照引用）：删除 `known` 中未出现在 `mapped` 的键后再合并 `{ ...out, ...mapped }`（保住原未知字段键序，且防止原型污染），并导出供 `NoteCodeOps` 复用；
   - 新增并导出 `stripDirectionalSourceDirection(source)`：剥除 `direction` 后经 `sourceIfExtra(rest, KNOWN_DIR)` 判定，无剩余未知字段时直接返回 `undefined`；
   - `convertChartCodeToNotes` 的 `Directional` 分支改为 `if (extra || (c.direction !== 'Left' && c.direction !== 'Right')) directionalNote.source = asSource(raw)`；
   - `convertNotesToChartCode` 的 `Directional` 分支增加 `note.type === 'RDirectional'` 前置条件。
2. `src/chart/editing/NoteEditing.ts`：`mirrorNote` 在 `LDirectional` / `RDirectional` 分支调用 `stripDirectionalSourceDirection(n.source)` 构造新对象更新或移除 `source`。
3. `src/chart/editing/NoteCodeOps.ts`：
   - `buildNoteCode` 滑条结点投影改用共享 `overlaySource(conn.source, projection, KNOWN_CONN)`；
   - `applyNoteCode` 内的 `KNOWN_NODE_PROJECTION` 改为基于 `KNOWN_CONN` 派生（`['type', ...KNOWN_CONN]`），消除手抄重复列表。
4. `src/chart/editing/NotesEqual.ts`（本轮实现口径，对齐 issue 221 历史去重语义）：
   - `sourceEqual` 支持按类型忽略已由外层显式比对的受管字段（各类型传对应 `KNOWN_*`；其中 `RDirectional` 额外提取非标准源方向 `direction !== 'Left' && direction !== 'Right'` 参与比对，`Opaque` 不忽略任何键），既 100% 保留 issue 221「仅改自定义属性或跨类型属性必压栈」，又消除拖拽/镜像/去标后在代码弹窗空点「应用」产生的幽灵历史步与存量冗余 `source` 误判。
5. `docs/adr/0014-宽松谱面代码源数据与画布投影.md`：在 §3/§4 与修订记录补记上述方向键镜像与受管可选标记合并规则。

## 既有功能回归核查

1. **原文保真（ADR-0014 §5，`chartCodePristine: true`）**：未发生画布编辑时 `chartCodeExportText` 仍直接返回 `fidelity.text` 原文，原始排版与显式假值（如 `"flick": false`）零变化。
2. **跨类型字段与自定义扩展字段保真（issue 221 & ADR-0025 §7）**：`Single` 携带 `direction`/`width`、`ConnectionNote` 携带 `direction`/`width`、或任意音符携带未来扩展命名空间字段时，这些键均不在各自类型的 `KNOWN_*` 中，`overlaySource`、`mirrorNote` 与 `NotesEqual` 全程原样保留。
3. **撤销/重做与瓦片增量失效（`History` & `noteLayerCache.diffNotes`）**：`stripDirectionalSourceDirection` 与 `overlaySource` 均返回新对象，绝不在位变异历史栈旧快照中的 `source` 引用。
4. **片段收藏（ADR-0023，`capturePattern`）与社区发布回查（`publishRecovery.ts`）**：片段采集本就递归 `stripSourceDeep` 不受影响；新发布谱面在 `beforePost` 与 `digestLocalChart` 两端共用同一 `convertNotesToChartCode`，SHA-256 摘要一致。

## 锁测

1. `tests/unit/chart/code/ChartCodeSourceFidelity.test.ts` 新增 3 组红转绿单测：
   - **标准 `Right` 与带扩展字段/`Other` 的镜像往返**：断言标准 `Right` 解析后 `source === undefined`、镜像后导出 `"Left"`；带未知字段的 `Right` / `Left` 镜像后方向正确翻转且未知字段仍在；`direction: "Other"` 未镜像（含平移/复制粘贴）导出 `"Other"`、镜像一次导出 `"Left"`（无未知字段时 `source === undefined`）、二次镜像导出标准 `"Right"`（有未知字段时全程保留，且原历史快照对象未被就地改写）；
   - **存量脏工程自愈**：构造与用户诊断包同形的 `{ type: "LDirectional", lane: 1, length: 2, source: { ..., lane: 5, direction: "Right" } }`（及 `"Other"`），断言 `convertNotesToChartCode` 与 `buildNoteCode` 整条视图均输出 `direction: "Left"`（顺带经 `sanitizeChartForBestdoriUpload` 验证社区发布载荷一致）；
   - **受管可选布尔标记不复活**：构造带自定义字段且 `flick: true` 的滑条尾结点，经 `applyPlacement`（`single` / `skill`）清除 `flick` 后，断言 `convertNotesToChartCode` 与 `buildNoteCode` 结点视图均不再含 `flick` 且自定义字段保留。
2. `tests/unit/chart/editing/NotesEqual.test.ts` 新增单测：
   - 带自定义字段的音符在拖拽/镜像/端点去标后，经 `buildNoteCode` → `applyNoteCode` 原样回写再进 `pushHistoryIfChanged`，断言判定相等、**不产生幽灵历史步**；
   - `RDirectional` 的 `direction: "Other"` 改为 `"Right"`（或改自定义字段、`Single` 改跨类型 `direction`/`width`）时，断言 `noteEqual === false`、正常压栈（锁住 issue 221 零回退）。
3. **为何纯函数单测已覆盖完整链路**：缺陷与修复均收敛于 `ChartConverter` / `NoteEditing` / `NoteCodeOps` / `NotesEqual` 纯函数层；本地谱面代码弹窗（`chartCodeProjectionText`）、另存为（`chartCodeExportText`）、单音符代码视图（`buildNoteCode`）与社区发布（`usePublishEntry` → `convertNotesToChartCode`）均直接调用同一出口，无独立分支或异步/光栅状态。

## Comments

- 2026-11-29 实现完成：`ChartConverter` 导出 `KNOWN_*` 受管字段清单与 `overlaySource(source, mapped, known)` / `stripDirectionalSourceDirection`；解析不再给标准方向挂冗余 `source`，`LDirectional` 序列化恒 `"Left"`；`mirrorNote` 方向键分支剥离 `source.direction`（无未知字段则清 `source`）；`NoteCodeOps` 结点视图改走 `overlaySource`、`KNOWN_NODE_PROJECTION` 由 `KNOWN_CONN` 派生；`NotesEqual.sourceEqual` 按类型忽略外层已比对的受管键（`RDirectional` 保留非标准源方向参与比较）。ADR-0014 §3/§4 与修订记录已同步。
- 锁测：`ChartCodeSourceFidelity.test.ts` 新增 7 条、`NotesEqual.test.ts` 新增 5 条；`tests/unit/chart` / `community` / `patterns` / `project` 全绿。
