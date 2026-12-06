# Bestdori 社区谱面：音频 / 封面是否必填、上传方式与外链要求（2026-11-30）

> 只记事实，不做产品决策。决策仍以 `docs/adr/` 为准。
>
> 一手来源：`https://bestdori.com/community/charts/new` 当前加载的 `CommunityChartsNew.b534f9a9.js` + `app.d390adb1.js`（bundle hash 与 [bestdori-chart-editor-io.md §2](./bestdori-chart-editor-io.md#2-bundle-钉-hash-2026-09-24) 相同）、站点 `POST /api/post/list` 现网抽样、带 `Origin: https://bestdori.com` 的 `curl -I` 实测。仓库内既有结论见 [bestdori-api.md §4/§9](./bestdori-api.md) 与 [bestdori-community-upload.md §3.2](./bestdori-community-upload.md#32-song-三种渠道)。

## 1. 结论速览

| 问题 | 结论 |
| --- | --- |
| 封面、音频必须上传到 Bestdori 吗？ | **不是必须上传到 Bestdori**。但选 `Custom` 时**两样都必须填**（手填外链也行）；选官方曲库曲目则两样都不用给。 |
| 站点提供哪些填法？ | ① 手填 URL（封面、音频各一个输入框）；② 站内上传器（可临时 / 正式两种）；③ 选 BanG Dream / LLSIF 官方曲，只传 `id`。 |
| 能否贴别的存储网站的 URL？ | **能**。前端不校验域名；后端至少没有按「直链格式 / 域名」拒收（现网有外站封面，也有 `youtu.be` 页面链接被发帖成功）。但官方明确要求**文件直链**，不是页面链接。 |
| 外链有什么要求？ | 直链媒体文件、匿名可读、不防盗链；**音频要允许 CORS** 才能在模拟器里用 WebAudio 精确播放，否则退到 HTML5 Audio（能播但精度差，页面有警告）。封面无明确 CORS 要求。 |
| 普通用户怎么把资源放外站？ | 匿名文件床 / 图床、GitHub 公共仓库 raw、对象存储开公共读 + CORS、自建静态托管。具体站点条款与 CORS 需自己验证。 |

## 2. 是否必须封面 / 音频

### 2.1 `Custom`：两者都要有值

`CommunityChartsNew.b534f9a9.js` 选歌弹窗（模块含 `optType: ["Custom","BanG Dream","Love Live! School Idol Festival"]`）：

- 确认按钮：`footData: !e.urlAudio || !e.urlCover`（与其他弹窗的 `footData:e.disableConfirm` / `footData:!e.heading` 同形，指向禁用态；`my-modal-simple` 组件本体未出现在已下载 bundle 中，故标为强推断而非直接证据）；
- `onConfirm`：`case 0: this.urlCover && this.urlAudio && (t = {type:"custom", cover:this.urlCover, audio:this.urlAudio})` —— 任一为空就不产出 song；
- `onPublish`：`if (!this.userChartSong) { this.errorChart = "SONG_INVALID" }` —— 没选到 song 直接拒发。

所以**自定义谱面必须有封面 URL 和音频 URL**，但这两个 URL 的来源不限（站内上传或外链均可）。

> **更正旧笔记**：`.scratch/bestdori-integration/issues/61-发布弹窗体验-封面描述生成与关联入口.md:33-36` 曾写「没封面导致平台 POST 失败目前没有文档证据，需要复现确认」。本次直接读现行 bundle，已由 `onConfirm` 的双值判断 + `onPublish` 的 `SONG_INVALID` 闸门证实平台前端强制两者必填（`footData` 为配套强推断），该条应从「无证据」改判为「已证实：Custom 缺 cover 或 audio 无法确认歌曲、不能发表」。注意这是 **Custom** 的限制；官方曲库曲目不需要封面 / 音频。

### 2.2 官方曲库：都不需要

`onConfirm` 的 `case 1` → `{type:"bandori", id}`，`case 2` → `{type:"llsif", id}`，没有 `cover` / `audio`。播放时素材由站点官方资源端点提供，见 [bestdori-api.md §6](./bestdori-api.md#6-资源-url-模式官方曲库素材)。

i18n 里 `types` 还残留 `osu`，但当前 `optType` 只有三项，`onConfirm` 也没有对应分支，实际不可选。

> 站内帮助文案原文（en）：`txtHelpType: "Recommend custom and uploading your own"`；简中：`"推荐选择自定义并上传"`。是**推荐**，不是强制走站内上传。

## 3. 站点提供的三种方式

### 3.1 手填直链（外链）

两个 `type:"text"` 输入框，分别绑定 `urlCover` / `urlAudio`，无格式校验。官方帮助原文：

| 字段 | 英文原文 | 简中原文 |
| --- | --- | --- |
| Cover URL | `Enter direct link to cover image file (.jpg/.png/etc)` / `Recommend uploading your own` | `输入歌曲封面文件的直链(.jpg/.png/等)` / `推荐上传自己的封面` |
| Audio URL | `Enter direct link to song audio file (.mp3/.wav/etc, not YouTube/SoundCloud/etc links)` / `Recommend uploading your own` | `输入歌曲音频文件的直链(.mp3/.wav/等, 不可用YouTube/SoundCloud等)` / `推荐上传自己的音频` |

### 3.2 站内上传器

模态框 `my-community-input-upload`：

- 封面上传按钮传 `accept:"image/*"`；音频上传按钮**没有** `accept` 属性（bundle 中 `attrs:{target:"chartAudio"}`），仅靠帮助文字建议 `.mp3/.wav`。注意 `accept` 只是文件选择器的提示，不是服务端的类型校验；
- 「临时」开关：
  - **否（正式上传）**：计算 SHA-1 → `POST /api/upload/prepare` → multipart `POST /api/upload` → 轮询 `GET /api/upload/status/{hash}` → 得到 `window.location.origin + "/api/upload/file/" + hash`。详见 [bestdori-api.md §4](./bestdori-api.md#4-文件上传发布谱面所需的音频--封面图)。
  - **是（临时文件）**：直接 `URL.createObjectURL(file)`，得到 `blob:` 本地 URL，可立即试听 / 预览但不上传。
- 发表前 `onPublish` 检测 `blob:`（`d126` 模块函数 `o(e)` 检查 `custom` song 的 `cover`/`audio`，`s()` 检查正文图片）；命中则报 `TEMPORARY_FILE`（简中「请上传临时文件」），不发 POST。临时文件必须先换成正式上传的 URL。
- 限制（以下均来自**上传模态框 i18n 文案**，服务端是否同样执行未在本轮实测；仓库旧笔记也只记「15MB 上限仅见前端文案」）：
  - `REQUEST_INVALID`: `"Unsupported, file must be less than 15 MB"` / `"不支持，文件必须小于15MB"`；
  - `LOGIN_REQUIRED`: `"Please login first"` / `"请先登录"`；
  - `BLOCKED`: `"Too many uploads, please try again later"`（阈值未测）；
  - 上传是**按文件**的，封面和音频各算一次；同一 SHA-1 已存在时 `ALREADY_UPLOADED` 可复用。
- 生成的文件 URL 实测：`https://bestdori.com/api/upload/file/<40位hex>`，`HTTP 200`、`content-type: application/octet-stream`、`cache-control: public, max-age=2592000, immutable`、**无** `access-control-allow-origin`（站内同源播放不受影响）。

### 3.3 官方曲库选曲

`type:"bandori"` / `type:"llsif"` + `id`，不上传文件、不填 URL。

## 4. 外链支持情况与要求

### 4.1 确实支持，且校验很松

- 前端只有 `this.urlCover && this.urlAudio` 的真值判断，没有 `http(s)://` 前缀、域名、扩展名校验。
- 现网 `POST /api/post/list`（`categoryName:"SELF_POST"`, `categoryId:"chart"`, `order:"TIME_DESC"`，2026-11-30 抽样约 500 篇）里确实存在外站资源：

| 帖 id | 字段 | URL | 说明 |
| --- | --- | --- | --- |
| 268906 | cover | `https://beeimg.us.ci/temp/cbfe6d6f049e8f7c841f54ad4a0896b5.jpg` | 外站图片直链 |
| 265371 | cover | `https://haneoka.org/api/v1/community/charts/.../media/2/cover` | 另一谱面社区的 API，`content-type: image/png`、`access-control-allow-origin: *` |
| 265424 / 263927 / 261439 | cover | `https://silentblue.remywiki.com/images/...png` | 外站百科图片直链 |
| 266785 | audio | `https://youtu.be/Mo4Q2R5GHgM?si=...` | 页面链接也被 POST 接受（与官方帮助文字相反），说明服务端至少没有强制按「直链格式」拒收；能否正常播放是另一回事 |

### 4.2 实际要求

1. **必须是文件直链，不是页面链接。** 官方帮助两条都写明了 `.jpg/.png`、`.mp3/.wav`，并明确排除 `YouTube/SoundCloud/etc links`。上一节的 youtu.be 是「能被发出来」的反例，不是「能正常播放」的证明。
2. **匿名可读、不防盗链。** 外链资源由访客浏览器直接拉取，不能要求登录、Cookie、Referer 白名单。抽样中 `silentblue.remywiki.com` 的封面带 `Origin` HEAD 请求返回 `403 text/html`，说明外站随时可能变卦；这类资源即使发帖成功也可能显示不出来。
3. **音频建议允许 CORS。** 模拟器的 `loadBgm` 用 `XMLHttpRequest` + `responseType:"arraybuffer"` 拉取音频再 `decodeAudioData`；失败则动态 import Howler 以 HTML5 Audio 回退。页面警告原文：`Failing to load audio using XHR (possibly due to CORS), fallback to using HTML5 audio instead which has worse timing precision.` / `Use an audio URL that allows CORS, or upload to Bestdori instead (recommended).`（简中：`使用XHR加载音频失败（可能由于CORS导致），倒退至计时精度较低的HTML5音频` / `请使用允许CORS的音频地址，或上传到Bestdori（推荐）`）。**不是发帖硬门槛**，但影响对谱精度。
4. **封面只需图片直链。** UI 没有针对封面的 CORS 提示；`<img>` 显示不要求 CORS。若外站开了防盗链仍会失败（见上一条）。
5. **HTTPS 优先。** 站点本身是 HTTPS，`http://` 外链在浏览器里可能被 mixed-content 策略拦掉。这属于通用浏览器行为，bundle 里没有对应的前端校验，故标为**推断**。
6. **文件大小。** 「<15MB」只约束站内上传器；外链只存字符串，站点不把文件拉进自己的存储（由 youtu.be 能被 POST 接受可推知至少没有严格的内容校验）。外链文件多大由托管方决定。
7. **不要贴 `blob:` / 本地路径。** 发表前 `TEMPORARY_FILE` 闸门会拦。

## 5. 普通用户把资源放到外站的方式

| 方式 | 得到的 URL | 证据 / 备注 |
| --- | --- | --- |
| **Bestdori 自带上传器** | `https://bestdori.com/api/upload/file/<hash>` | 最简单、站点推荐；需登录、单文件 <15MB；同源无 CORS 问题。 |
| **匿名文件床 / 图床** | 形如 `https://files.catbox.moe/<id>.<ext>` 的直链 | 第三方资料称 Catbox 单文件上限 200MB、无需注册、给直链，也常提 0x0.st、ImgBB、PostImages 等（**本次未核这些服务的官方页**）。**本次从本环境 `curl -I` 未取到这些站的响应头，不能确认其当前可用性与 CORS 头，需自行验证。** 现网 Bestdori 帖子里还观察到 `beeimg.us.ci`、`silentblue.remywiki.com`、`haneoka.org` 这类站点被当作封面托管。 |
| **GitHub 公共仓库 raw** | `https://raw.githubusercontent.com/<user>/<repo>/<branch>/<path>` | 实测对 `https://raw.githubusercontent.com/octocat/Hello-World/master/README` 带 `Origin` 请求返回 `access-control-allow-origin: *`、`content-type: text/plain`，是 CORS 友好的直链；需要注册账号、仓库公开，且要遵守 GitHub 文件大小 / 仓库大小限制与版权。 |
| **对象存储 / CDN**（S3、R2、OSS、COS 等） | 自定义域名或厂商域名的公开直链 | 自行开公共读 + CORS 规则（`Access-Control-Allow-Origin`），可控性最好；需要账号与配置。 |
| **自建静态托管**（个人服务器、Pages 类服务） | 自己的域名直链 | 自己控制 header 与存续期；注意带宽与可用性。 |

反面例子：YouTube / SoundCloud / Niconico 的**页面地址**不是文件直链，官方帮助明确说不可用；虽然站点不会因为字符串是 `youtu.be/...` 就拒发，但播放器拿不到音频字节。

版权提示：Bestdori 社区谱的音频 / 封面多为普通用户上传的第三方内容，托管到外站前需遵守该站条款与作品版权；本仓库既有口径见 [bestdori-api.md §7](./bestdori-api.md#7-速率与合规边界)。

### 5.1 本仓库自身的行为边界（不等于平台能力）

- **发布**：`src/community/bestdori/publish.ts:318-320,479-489` 当前只走 `uploadBinaryFile → uploadedFileUrl(hash)`，即**只把字节上传到 Bestdori**；`PostSongBody` 的 `audio` / `cover` 虽是 `string`，但值来自 Bestdori 上传的 URL，**没有「填外链」入口**。平台支持外链 ≠ 本产品支持外链。
- **本地预检**：同文件 `:130-133` 与 `.scratch/bestdori-integration/issues/61-发布弹窗体验-封面描述生成与关联入口.md:74`（票 61 Q1，2026-11-26）已把 Custom 的封面 + 音频都列为本地必填；这与本次平台侧实测一致。
- **导入侧相反**：`docs/adr/0020-官方谱面导入的素材失败降级矩阵与重试红线.md:13,40` 的主进程网关白名单只有 `bestdori.com`，`.scratch/bestdori-integration/issues/56-导入谱面音频或封面资源失效的处理.md:17,40` 记录非 `bestdori.com` 的 custom 帖外链会 `request-rejected` 并按「不支持自动下载的外链资源」降级；「放开任意 https 第三方外链」已被否。也就是说：**我们能发帖给 Bestdori，但不能代用户把外站资源抓回本地**。
- 本次调研时（新增本文档之前）全仓搜索 `imgur|catbox|0x0.st|图床|免费托管|free hosting|external hosting|第三方存储|外部图床` 为 0 匹配（现在只有本文档自己命中），没有 issue / ADR 推荐过具体第三方托管服务；§5 列举的渠道是本次对平台要求与通用托管形态的推导，不是既有产品决策。

## 6. 复核方法

```bash
# bundle（hash 变化时必须重做）
curl -sL 'https://bestdori.com/community/charts/new' | grep -oE '[A-Za-z0-9_-]+\.[a-f0-9]{8}\.js' | sort -u
curl -sL -o /tmp/CommunityChartsNew.b534f9a9.js 'https://bestdori.com/js/CommunityChartsNew.b534f9a9.js'
# 关键锚点（bundle 单行，用 grep -o 取上下文）：
#   footData:!e.urlAudio||!e.urlCover
#   onConfirm:function(e){var t;switch(this.type){case 0:this.urlCover&&this.urlAudio...
#   txtHelpCoverURL / txtHelpAudioURL / fallback.text / TEMPORARY_FILE
#   window.location.origin+"/api/upload/file/"+t.hash
```

关键模块 / 字符串锚点（均在 `CommunityChartsNew.b534f9a9.js`）：

- `2e7a`：选歌弹窗 i18n（`custom.fldCoverURL`、`txtHelpCoverURL`、`fldAudioURL`、`txtHelpAudioURL`、`optType`）；
- `9e3e`：模拟器 i18n（`fallback.header` / `fallback.text`）；
- `d126`：`s()` / `o(e)` 检测 `blob:` 临时文件；
- `a9fa`：发表页 i18n（`publish.publish.error.TEMPORARY_FILE` 等）；
- 上传模态框 i18n：`REQUEST_INVALID` 15MB、`LOGIN_REQUIRED`、`fldTemporary` / `txtHelpTemporary`；
- `onPublish`：`TITLE_INVALID` → `SONG_INVALID` → `ARTISTS_INVALID` → `POST_EMPTY` → `POST_INVALID` → `CHART_INVALID` → 登录跳转 → `TEMPORARY_FILE` 检测 → `POST /api/post`。

## 7. 仍未确认

- 服务端是否对外链做可达性 / MIME 检查（youtu.be 能发帖说明没有严格直链校验，但探测方式未知）；
- 各匿名文件床当前是否仍提供直链与 `Access-Control-Allow-Origin`（本次环境未取到响应头）；
- `TEMPORARY_FILE` 报错后，前端是否有一键把 blob 转正的入口（bundle 中只看到报错与再次上传路径）；
- 外链音频在手机浏览器 / 第三方播放器里的实际兼容情况。
