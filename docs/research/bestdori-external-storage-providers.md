# Bestdori 社区谱外部资源托管：平台 / 协议调研（2026-11-30）

> 只记事实与评估，不做产品决策。前置事实见 [bestdori-chart-asset-url-requirements.md](./bestdori-chart-asset-url-requirements.md)。
>
> 一手来源：Cloudflare R2 / Backblaze B2 / AWS S3 / GitHub 官方文档；本轮对 `raw.githubusercontent.com` 的 `curl -I` 实测；本仓 `src/` / `docs/adr/` / `tests/static/` 现状。

## 1. 结论速览

| 问题 | 结论 |
| --- | --- |
| 不自建存储、让用户自己管资源，能不能支持多家平台？ | **能**。最省事的是先做「用户自己传好、贴直链」的零集成基线。 |
| 多平台要按品牌一个个接吗？ | **不建议**。按**协议族**接：S3 兼容 API 一份适配覆盖绝大多数对象存储；WebDAV 一份覆盖多数自建 / 网盘；其余是各家自用 HTTP API，没有共通协议。 |
| 有共通协议吗？ | 有：① **S3 兼容 REST API**（事实上标准，AWS SigV4）；② **WebDAV**（RFC 4918）；③ **OAuth 2.0** 只是授权协议，不是存储协议，且网盘分享链常不是可热链直链；④ 匿名文件床是各家自定义 multipart 接口，无标准。 |
| 推荐顺序 | 任意直链粘贴（0 成本）→ S3 兼容适配器（一份覆盖多家）→ 视需求加 WebDAV。不建议接 OAuth 网盘或匿名文件床的上传 API。 |

## 2. 为什么先做「任意直链粘贴」

- Bestdori 的 `song.audio` / `song.cover` 只是字符串，前端只判非空，平台侧现网就有 `beeimg.us.ci`、`silentblue.remywiki.com`、`haneoka.org` 等外站封面。
- 「贴 URL」模式不需要新增凭据存储、不需要改主进程网关白名单、不需要改 ADR-0020，也不需要为每家平台写上传代码。
- 它覆盖所有托管方式：对象存储、GitHub raw、自建服务器、匿名文件床、用户自己的网站。
- 代价：产品不帮用户上传，也不做可靠性保证；用户必须自己理解「直链 / 匿名可读 / CORS / 链接寿命」。这与用户「自己管理资源」的前提一致。

## 3. 协议族与平台清单

| 协议族 | 覆盖平台 | 上传接口 | 最终 URL | CORS 可控性 | 凭据 | 适合度 |
| --- | --- | --- | --- | --- | --- | --- |
| **S3 兼容 API** | AWS S3、Cloudflare R2、Backblaze B2、MinIO；国内 OSS / COS 等也提供兼容端点（需自行核） | 标准 `PutObject` / multipart，AWS SigV4 | 公开桶的对象 URL 或自定义域名 | **可配置**，官方文档明确 | Access Key / Secret（用户自有） | **最推荐做适配器** |
| **WebDAV** | Nextcloud、ownCloud、坚果云、群晖、Alist、Seafile 等 | `PUT` 到 DAV 路径 | 需要另生成公开分享链接 | **默认不开**，多数要服务器侧配置 | 账号 + 应用密码 | 次要，先观察需求 |
| **HTTP 静态直链（无上传 API）** | GitHub `raw.githubusercontent.com`、自建静态站、任何已有公开文件 | 用户自行 `git push` / 上传 | `https://raw.githubusercontent.com/...` 等 | GitHub raw 实测 `Access-Control-Allow-Origin: *` | GitHub 账号 | 作为「粘贴 URL」的最佳示例 |
| **匿名文件床自定义 API** | Catbox / litterbox / 0x0.st / ImgBB / PostImages 等 | 各家自有 multipart 接口，字段和鉴权都不同 | 直链，但寿命 / 大小 / CORS 各家不同 | 多数未验证 / 不可控 | 通常无 | **不接适配器**，只接受粘贴 URL |
| **OAuth 网盘 API** | Google Drive、Dropbox、OneDrive、pCloud 等 | OAuth 2.0 授权后调各家 API | 分享链接常带确认页、token 或过期参数 | 通常不适合作为 Bestdori 音频直链 | OAuth token | **不建议** |

### 3.1 S3 兼容 API（最值得做的一份适配）

- R2 官方文档确认提供 S3 API，端点 `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`，region 用 `auto`；`PutObject`、`CreateMultipartUpload`、`UploadPart`、`CompleteMultipartUpload`、`HeadObject` 等对象操作均已实现（[R2 S3 API compatibility](https://developers.cloudflare.com/r2/api/s3/api/)，Last updated Nov 10, 2026）。
- B2 官方文档确认提供 S3-Compatible API，可用既有 S3 工具 / SDK，支持预签名 URL；不支持 IAM Role，对象 ACL 有限（仅 bucket `private` / `public-read`）（[B2 S3-Compatible API](https://www.backblaze.com/docs/cloud-storage-s3-compatible-api)，Updated 10 Dec 2025）。
- 因此**一套基于 S3 语义的上传实现 + 用户填 endpoint / bucket / region / Access Key / Secret / 公开 URL 前缀**，就能覆盖多家；不需要为 R2、B2、MinIO 各写一份。
- 注意：这是「协议兼容」不是「配置相同」。用户仍需在各自控制台建公开桶、配 CORS、拿密钥。

### 3.2 WebDAV（一份适配覆盖自建）

- 典型端点：Nextcloud / ownCloud `https://<host>/remote.php/dav/files/<user>/`；坚果云、群晖、Alist、Seafile 等也提供 DAV 端点（第三方整理，未逐家核官方页）。
- 上传是标准 `PUT`；但**最终给 Bestdori 用的不能是 DAV 端点**，需要额外生成公开分享链接。
- Nextcloud 默认不启用 CORS（第三方资料），公开分享链接的响应头是否带 `Access-Control-Allow-Origin` 取决于服务端配置。所以它比 S3 多一道「用户自己配服务器」的门槛。
- 建议放在 S3 之后，按用户反馈决定。

### 3.3 GitHub raw（粘贴 URL 的首选示例）

- 本轮实测：`curl -I -H 'Origin: https://bestdori.com' https://raw.githubusercontent.com/octocat/Hello-World/master/README` → `HTTP/2 200`、`access-control-allow-origin: *`。
- GitHub 文档：仓库中单文件 **>100 MiB 会被阻止**，浏览器添加文件上限 25 MiB，仓库建议 ≤10 GB（[GitHub 大文件文档](https://docs.github.com/zh/enterprise-server%403.11/repositories/working-with-files/managing-large-files/about-large-files-on-github)、[仓库限制](https://docs.github.com/zh/github-ae@latest/repositories/creating-and-managing-repositories/repository-limits)）。对一首 3–8MB 的音频足够，但公开仓库是硬要求。
- 缺点：不是对象存储，没有灵活的文件生命周期 / 删除语义；私有仓库 raw 需要鉴权，Bestdori 访客拿不到。

### 3.4 匿名文件床（不值得做适配器）

- Catbox / litterbox / 0x0.st / ImgBB / PostImages 等常见卖点是免注册、给直链；第三方资料称 Catbox 单文件 200MB。
- 但上传接口各家自定义（字段名、鉴权、返回格式都不同），且本次环境未取到它们的响应头，CORS 与可用性未验证。
- 结论：**只接受用户粘贴的最终 URL**，不为其写上传适配。

### 3.5 OAuth 网盘（不建议）

- OAuth 2.0 是共通的**授权**协议，但没有共通的**文件直链**语义。
- Google Drive / Dropbox / OneDrive 的分享链接常带确认页、查询参数或短期 token，不满足 Bestdori「匿名直链 + 音频允许 CORS」的要求。
- 为本产品引入 OAuth 还会带来第三方 SDK、隐私政策、凭据边界问题（见 §5）。

## 4. CORS 配置基线（音频必须，封面建议）

Bestdori 模拟器用 `XMLHttpRequest` + `responseType:"arraybuffer"` 拉音频；失败会弹「请使用允许 CORS 的音频地址」并退到 HTML5 Audio。因此外链音频所在的服务必须返回：

- `Access-Control-Allow-Origin: https://bestdori.com`（或 `*`）；
- 方法至少 `GET`、`HEAD`；
- 若带自定义请求头才需要 `Access-Control-Allow-Headers`；我们的读取场景没有自定义头。

官方文档佐证：

- **公开 ≠ 可跨源读**：Cloudflare R2 文档明确写「public bucket 表示对象可被 Internet 读取，但浏览器跨源访问仍需 CORS policy」；无 `Origin` 头或不匹配时 R2 不返回 CORS 头；改完 CORS 后已缓存资源要 Cache Purge（[Configure CORS](https://developers.cloudflare.com/r2/buckets/cors/)，Last updated Sep 23, 2026）。
- R2 支持 `AllowedOrigins: *`、`https://example.com`、带一个 `*` 的 pattern；`AllowedMethods` 含 `GET`/`HEAD`/`PUT` 等。
- B2 支持 `https`、完整 origin、`*` 等写法；S3 兼容 operation 含 `GET`/`HEAD`/`PUT`/`DELETE`；私有桶下载不能在浏览器用 `Authorization` 头，要用 URL 参数里的受限 token（[CORS Rules](https://www.backblaze.com/docs/cloud-storage-cross-origin-resource-sharing-rules)，Updated 17 Jul 2025）。
- AWS S3：CORS 在 bucket 上配，不能直接绕过 ACL / IAM；预检按第一条匹配的 CORSRule 放行（[Using CORS](https://docs.aws.amazon.com/AmazonS3/latest/userguide/cors.html)）。

## 5. 本仓库落地约束（会挡路的地方）

1. **没有可复用的存储适配器**：全仓无 `StorageProvider` / `Uploader` / `ResourceSource` 接口。`CONTEXT.md:365` 的「资源源」与 `docs/adr/0025` 的 `manifest.json` 属于**另一个未建仓的 AAO Player**，不能当编辑器实现复用。
2. **发布链路只认本地文件**：`src/community/bestdori/publish.ts:55-71` 的 `PublishUploadFile` / `PublishSong` 是本地 `{path,fileName,size,hash}`；`:479-489` 对 custom 音频和封面一律走 `uploadBinaryFile`；`PostSongBody` 的 `audio`/`cover` 是字符串，但唯一来源是 `uploadedFileUrl(hash)`。
3. **网关白名单**：`electron/community/communityNet.cjs:36` = `['bestdori.com']`；`tests/static/CommunityDomainWhitelist.test.ts` 锁住 `src/` 里只有 `endpoints.ts` 能出现该域名、无裸 `fetch`/`XHR`、单一 transport 实现。走主进程网关 + 把新端点放进端点文件可以保持测试绿，但**ADR-0020 §4 明文否决「放开任意 https 第三方外链下载」**，按服务商加白名单也要先改 ADR。
4. **凭据边界**：`tests/static/CommunityCredentialBoundary.test.ts:3-15` 断言「凭据没有路走到任何持久化写入路径」；`src/community/sessionPersistence.ts` 的 `persist()` 刻意零入参。用户自有的 S3 Secret / WebDAV 密码要落本地（否则每次重输）就必须新增一类凭据模型，并同步改 ADR-0011 §3 与这条静态测试。
5. **导入不对称**：即使我们帮用户上传到外站，导入侧仍因白名单拒收外链（ADR-0020 §2 / issue 56），用户之后导入自己发的谱会拿不到音频 / 封面。是否一起放开要单独决策。
6. **版权**：issue 05 状态 open；ADR-0011 §4 写着「开放运营 / 变现前复审」。让用户自管资源不消除版权责任边界。

## 6. 推荐接入范围

- **Phase 0（推荐立刻做）**：发布弹窗增加「使用外链」高级选项，用户填 `audio` / `cover` 两个 URL；只做格式与风险提示（直链、匿名可读、HTTPS、CORS、发布后不可改 `song`），不做上传、不抓回本地。
- **Phase 1（需要 ADR 修订后）**：实现**一套 S3 兼容适配器**，用户提供 endpoint / bucket / region / 密钥 / 公开 URL 前缀 / CORS 规则；一份代码覆盖多家对象存储。密钥按新增凭据类别本地加密保存，并更新凭据边界测试。
- **Phase 2（按需求）**：WebDAV 适配器，重点解决「公开分享链接 + CORS」的引导。
- **不做**：自建存储、OAuth 网盘适配、匿名文件床上传适配、任意域名外链下载。

## 7. 未验证

- Catbox / 0x0.st / ImgBB 等匿名文件床当前是否给 `Access-Control-Allow-Origin`；
- 国内 OSS / COS 的 S3 兼容端点细节与 CORS 配置界面；
- Nextcloud 等 WebDAV 服务在公开分享链接上的 CORS 响应头；
- 用户自配桶的 CORS 规则是否真的能让 Bestdori 模拟器走 WebAudio（需端到端实测，不能只看配置）。
