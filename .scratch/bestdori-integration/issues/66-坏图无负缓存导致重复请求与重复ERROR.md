# 66 · 坏图无负缓存：同一张坏封面被反复请求、反复记 ERROR

Type: bug
Status: open
Blocked by: —

## 来源

2026-11-28 诊断包分析（Q3）。errors 计数核实：11-26 **55 条**、11-27 **9 条**「图片响应不是合法图片」（HTTP 200 非图片字节）。

## 现状（两层要分开）

- 网关验真**正确**：`communityNet.cjs:729-733` 对 200 但解不出图回 `invalid-response`，且**不写素材缓存**（防坏图落盘）——不是缺陷；
- 缺陷是**失败没被记住**：`communityNet.cjs:641-645` 的负缓存只覆盖 `text/html` 回退页（`FALLBACK_FRESH_MS` = 1h）；坏图失败没有任何负缓存。
- 能力层只用 `dedupInflight` 做在飞去重（`songs.ts:372-379` / `posts.ts:554-564`），请求结束（含失败）即清坑；`invalid-response` 又不可重试（`transport.ts:54`）→ 列表重进、滚动再现、预览重开都会重拉同一张坏图、重复记 ERROR。

## 与票 64 的关系

不同 bug，只共享「平台偶发坏响应」这一外因：票 64 是 UI 状态钉死（缩略图永久消失），本票是日志噪音 + 无效重试（直链最终能显示图）。

## 设计对齐与回退风险（关键）

- 票 14 已有「回退页 1h 负缓存」的先例，坏图负缓存是同一机制的补档，不新立口径。
- **坏字节绝不能落盘**：票 56 / ADR-0020 要求「坏图不写素材缓存」；现有 `CommunityNetGateway.test.ts:1042` 就断言坏图后 `assetCache.lookup === null`。负缓存必须是**网关进程内存**里的短 TTL 表（URL → 过期时刻 + 错误形态），不能借 `assetCache.store` 落盘。
- **不能误伤导入**：`fetchOfficialCover` / `fetchCustomCover`（`officialImport.ts:60` / `communityImport.ts:103-106`）走同一个网关。用户主动导入时若命中负缓存，会直接拿「封面获取失败」降级（官方 → 无封面 Toast；社区 → 同），在平台已恢复的情况下仍拿不到封面。方案二选一，实现时定：
  - ① 负缓存只作用于**背景取图**（缩略图 / 面板 ensure），导入请求带显式 bypass 标记（如 `bypassNegativeCache: true`）；
  - ② TTL 取得足够短（如 5–10 分钟），接受导入在同窗口内拿不到封面。
- **只限 `mediaKind === 'image'`**：空音频也走 `invalid-response`（`communityNet.cjs:726-728`），若把音频纳入负缓存，会命中票 56「音频失败 → 无谱面时整笔阻断」的路径，属于真回退。
- 负缓存命中必须回**同一形态**的 `invalid-response`，调用方（导入 / 缩略图 / 面板）行为不变；`cacheOnly`（票 57）不读它。
- 首次失败仍由 `electronTransport` 记 1 条 ERROR（保留可诊断性），**只让后续命中不记**。
- 与票 64 独立：直链 `<img>` 走浏览器、不经过网关，本票只能消掉网关侧重复请求与 ERROR，不会减少浏览器对直链的重复取图。

## 修法（本轮实现口径，待验收）

网关二进制路径加**内存**坏图负缓存（TTL 待拍，建议 5–10 分钟）；命中不再打网络、不再新增 ERROR；按上节二选一处理导入 bypass。退一步的兜底方案：能力层记会话内失败表（不改网关）。

## 锁测

- `tests/platform/electron/CommunityNetGateway.test.ts`：同一 200 非图片字节 URL 连发两次 → 第二次未打网络、返回同样的 `invalid-response`、无新 ERROR；TTL 过期后重新打网络；`mediaKind=audio` 不进负缓存；`cacheOnly` 不读负缓存。现有 `:1042` 的 `assetCache.lookup === null` 保持通过（证明没落盘）。
- `tests/unit/community/bestdori/posts.test.ts`：坏图失败后重进列表不会无限重取（若采用能力层兜底方案，则锁会话内失败表）。
- 导入 bypass（若采用方案①）：`OfficialImport` / `CommunityImport` 用例里坏图后第二次导入仍会真发一次请求。
