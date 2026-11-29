# 65 · 账号名探测的预期 REQUEST_INVALID 被记 ERROR

Type: bug
Status: open
Blocked by: —

## 来源

2026-11-28 诊断包分析（Q2）。票 59 定案「账号不存在 / 平台不认一律静默丢弃」——UI 静默了，**日志没静默**。

## 症状

`errors-20261126.log` 有 4 条 `REQUEST_INVALID`（14:54:33 / 14:54:40 / 15:01:32 / 15:27:25），都发生在浏览 / 搜索期间，被当成故障落盘。

## 根因

- `posts.ts:372-384` `probeAuthorAccount()` 吞错回 null，但它经 `fetchPostPage()`（`posts.ts:187-264`）发出的 `post/list` 未带 `silentPlatformCodes`；
- `electronTransport.ts:28-38` `logCommunityError()` 只跳过 `unsupported-runtime` / `aborted` / `cache-miss` 与 `req.silentPlatformCodes` 命中的业务码，其余一律 `logger.error()`；`silentPlatformCodes` 目前只有发布链路在用（`publish.ts:273,289`）。
- 任何「像账号名」的查询（`isAccountNameQuery`：可见 ASCII、无空格、含字母、2–32 字）都会并发这一枪，歌名如 `roaring` 也在其中 → 每次搜索白记一条 ERROR。

## 设计对齐

- 票 59 定案「探测失败静默」；票 55 的先例就是 `silentPlatformCodes`（只豁免错误日志、不改 UI 与控制流）。本票是同一机制的补漏，不新增概念。
- `silentPlatformCodes` 已在 `CommunityRequest`（`transport.ts:152`）且由 `send()` 原样带给 `logger`（`electronTransport.ts:146-149`），**不需要动 IPC / preload 白名单**（发布链路已在用）。
- `PostPageQuery` 加可选字段是纯增量，无持久化 / 无协议兼容问题。

## 修法（本轮实现口径，待验收）

`PostPageQuery` / `fetchPostPage` 增透传 `silentPlatformCodes`，**只给探测那一发**传 `['REQUEST_INVALID']`；主搜索与发布回查不传。

## 注意（别踩）

- **不要**把 `silentPlatformCodes` 放进 `pageKey` / `pageCache` / `pageInflight` 的 key：它不是数据维度，放进去会让同一页多存一份。副作用是「探测与真实 `username` 查询共用同一在飞 promise 时，是否记日志取决于谁先发起」——可接受，写注释即可。
- 只静默 `REQUEST_INVALID`。超时 / 离线 / 5xx 仍应记 ERROR（那是真故障）。
- 探测失败仍会写一条 `trail browse-end result:fail`（`fetchPostPage` 内记录）。本票只治 errors 日志噪音，不动 trail；若后续觉得 trail 也吵，另开票。

## 待复核

诊断包缺 `trail-20261126.jsonl`，旧结论「无对应 trail 失败记录」无法复核；按代码，探测失败会经 `fetchPostPage` 记 `browse-end result:fail`，所以那句证据描述很可能不成立（结论本身不受影响）。

## 锁测

`tests/unit/community/bestdori/posts.test.ts`：探测收到 `REQUEST_INVALID` 时 transport 请求带 `silentPlatformCodes`（假 transport 断言）；主搜索同样的失败不带该字段。若已有「REQUEST_INVALID 静默」用例，补一条「logger.error 未被调用」的断言（可用 `vi.mock` 日志模块或注入假 logger）。
