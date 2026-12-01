/**
 * 社区帖能力（票 09；issue 06 能力 6–7）：帖子列表 / 搜索 / 分页、帖子详情（谱面代码）、
 * 帖内（custom）音频与封面的下载。
 *
 * 口径与 `songs.ts`（官方曲那条路）一致，三条贯穿：
 *   - **只递 HTTP 事实**：收发全交给注入的 `CommunityTransport`；退避重试只给幂等读用。
 *   - **谱面代码取原文**：详情里的 `chart` 数组经 `toPostDetail` 序列化成 JSON 文本，
 *     交给 Apply 闸门（ADR-0014），这里不解析、不校验。
 *   - **二进制只回缓存路径**：音频 / 封面由主进程落进素材缓存（票 14），这里只拿 `{ path }`。
 *
 * API 事实（docs/research/bestdori-api.md §2，实测）：
 *   - `post/list` 是 POST，body 合法字段只有 search / categoryName / categoryId / order /
 *     limit / offset（+ username）；limit 10..50。
 *   - 响应 `count` 是过滤后的总数，可直接当翻页终点（§2.1）。
 *   - 详情匿名可读，谱面帖多出 `chart` 字段 = 完整谱面代码数组。
 *   - 平台**没有**服务端等级 / 难度过滤字段（§2.2）—— 筛选只能在客户端做，且只作用于已加载的条目
 *     （搜索是服务端的，两者叠加见文件末尾「客户端过滤」一段）。
 *
 * 列表的两层缓存：
 *   - **会话内**：按 `查询 + offset` 缓存每一页（翻回去 / 重开弹窗零网络）；**零命中的页不存** ——
 *     同一查询还可能由账号名探测给出结果，缓存空页会把那条旁路在 peek 处挡掉；
 *   - **跨会话**：只有第一页走主进程的 json 档（24h + 先回旧的 + 后台补一枪）；
 *     深页**不落盘** —— offset 会随新帖插入整体漂移，跨会话拼两个时刻的快照会把页码语义搞烂。
 *   - 用户主动刷新走 `force`：绕开会话缓存，并让网关重拉（`revalidate`）。
 */
import { trail } from '../../diagnostics/trail';
import { assetRawUrl, assetThumbUrl } from '../assetUrls';
import { dedupInflight, forwardAbortSignal } from '../inflight';
import { isLevelWindowActive, levelInWindow, normalizeLevelWindow } from '../levelWindow';
import { withRetry, type RetryNotice } from '../rateLimit';
import { abortedRequest, invalidResponse, isJsonFromCache, markJsonFromCache, type CommunityTransport, type StagedBinary } from '../transport';
import { communityAssetName } from './assetNames';
import {
  BESTDORI_BINARY_TIMEOUT_MS,
  BESTDORI_COVER_TIMEOUT_MS,
  BESTDORI_JSON_TIMEOUT_MS,
  BESTDORI_RETRY_POLICY,
  bestdoriHeaders,
  isPlatformFallbackPage,
  postDetailUrl,
  postListUrl,
} from './endpoints';
import { toPostDetail, toPostPage, type PostCandidate, type PostDetail } from './mapping';

/** 单页上限（实测 10..50，按 50 拉：上拉加载少打几次请求） */
export const POST_PAGE_LIMIT = 50;
const POST_PAGE_LIMIT_MIN = 10;

export interface PostPageQuery {
  /** 关键字（服务端 search 字段；空串 = 不限） */
  query: string;
  offset: number;
  limit?: number;
  /**
   * 只看这位谱师的作品（`post/list` 的 `username` 字段，服务端过滤）。
   * 票 10 能力 8 的「我自己的作品列表」就是它：`username` 取自会话里的账号（`account.username`）。
   */
  username?: string;
  onRetry?: (notice: RetryNotice) => void;
  /**
   * 用户主动刷新：绕开会话内缓存，并让主业面网关**重拉**（`revalidate`，不吃 24h 的旧副本）。
   * 刷新失败由调用方保留旧数据（不弹错）。
   */
  force?: boolean;
  /** 取消信号：立即中断网络等待与重试，不写入 pageCache（票 57） */
  signal?: AbortSignal;
  /**
   * 调用方预期内的平台业务码（只豁免错误日志，控制流不变，见 `CommunityRequest.silentPlatformCodes`）。
   * **只给账号名探测那一发用**：`username` 只认精确账号名，`roaring` 这类歌名同形的查询必然
   * `REQUEST_INVALID`，那是探测的预期分支，不该记 ERROR（票 65）。主搜索 / 发布回查不传。
   */
  silentPlatformCodes?: string[];
}

/** 一页帖子候选；`total` 是平台侧过滤后的总数（翻页终点判断用它），`rawCount` 是本页原始条数（offset 游标，含被丢弃的条目） */
export interface PostPage {
  total: number;
  rawCount: number;
  posts: PostCandidate[];
}

/** 会话内页缓存（key = 查询 + offset）；同一页的并发只发一次，失败不缓存 */
const pageCache = new Map<string, PostPage>();
const pageInflight = new Map<string, { promise: Promise<PostPage>; abort: () => void }>();

/** 缓存键：查询词 + 谱师（空 = 不限）+ offset —— 三者任一不同就是另一页，不许互相串味 */
function pageKey(query: string, offset: number, username: string): string {
  return `${username}\u0000${query}\u0000${offset}`;
}

/**
 * 会话内 **id 直查缓存**（key = 查询词，票 32 定案）：命中过的那条留着，
 * 翻页 / 重开弹窗 / 改完筛选再搜同一个数字都不再打 `post/details`。
 * 只缓存**命中**：不存在 / 网络失败不落进来（下一次照样能问到）。
 */
const idLookupCache = new Map<string, PostCandidate>();
const idLookupInflight = new Map<string, { promise: Promise<PostCandidate | null>; abort: () => void }>();

/** 测试与「刷新」用：清掉会话内页缓存（含 id 直查缓存） */
export function clearPostPageCache(): void {
  pageCache.clear();
  pageInflight.clear();
  idLookupCache.clear();
  idLookupInflight.clear();
}

export function peekPostPage(query: string, offset: number, username = ''): PostPage | null {
  return pageCache.get(pageKey(query.trim(), Math.max(0, Math.trunc(offset)), username.trim())) ?? null;
}

export function postPageInflight(query: string, offset: number, username = ''): Promise<PostPage> | null {
  return pageInflight.get(pageKey(query.trim(), Math.max(0, Math.trunc(offset)), username.trim()))?.promise ?? null;
}

function postListRequestBody(query: string, offset: number, limit: number, username: string): string {
  const pageLimit = Math.min(POST_PAGE_LIMIT, Math.max(POST_PAGE_LIMIT_MIN, limit));
  return JSON.stringify({
    search: query,
    categoryName: 'SELF_POST',
    categoryId: 'chart',
    order: 'TIME_DESC',
    limit: pageLimit,
    offset,
    username: username === '' ? undefined : username,
  });
}

/**
 * 空页能不能进会话缓存？只有「与谱师无关」的查询才值得存（票 59）：纯浏览、非账号名形态的关键字、
 * 纯数字（id 直查不中）—— 重搜时省一趟网络。两类不能存：
 *   - 账号名形态的关键字：同一趟还会并发账号名探测；
 *   - 带 `username` 的请求：它就是探测本身（或筛选视图）。
 * 空页一存，下一次同一查询会在 peek 处短路，探测永远没机会再跑
 * （清掉谱师芯片后再搜同一账号名，直接回「没有匹配的帖子」）。
 */
function canCachePage(page: PostPage, query: string, username: string): boolean {
  if (page.posts.length > 0) return true;
  return !(username !== '' || isAccountNameQuery(query));
}

/** 将一页社区帖子写入会话内存缓存（票 57：取消拉取回落缓存后，同会话重开直接命中） */
export function commitPostPageCache(
  { query, offset, username }: Pick<PostPageQuery, 'query' | 'offset' | 'username'>,
  page: PostPage,
): PostPage {
  const at = Math.max(0, Math.trunc(offset));
  const who = (username ?? '').trim();
  const key = pageKey(query.trim(), at, who);
  const marked = markJsonFromCache(page);
  if (canCachePage(page, query.trim(), who)) pageCache.set(key, marked);
  return marked;
}

/**
 * 仅从主进程本地磁盘缓存读取社区列表第 0 页（票 57）：
 * offset > 0 的深页不落盘，直接回 null。
 */
export async function loadPostPageFromCache(
  transport: CommunityTransport,
  { query, offset, limit = POST_PAGE_LIMIT, username }: Pick<PostPageQuery, 'query' | 'offset' | 'limit' | 'username'>,
  options: { rememberInSession?: boolean } = {},
): Promise<PostPage | null> {
  const at = Math.max(0, Math.trunc(offset));
  if (at !== 0) return null;
  const who = (username ?? '').trim();
  const body = postListRequestBody(query, at, limit, who);
  try {
    const raw = await transport.requestJson({
      url: postListUrl(),
      method: 'POST',
      headers: { ...bestdoriHeaders(), 'content-type': 'application/json' },
      body,
      timeoutMs: BESTDORI_JSON_TIMEOUT_MS,
      cacheable: true,
      cacheOnly: true,
    });
    const page = toPostPage(raw);
    if (!page) return null;
    return options.rememberInSession === false
      ? markJsonFromCache(page)
      : commitPostPageCache({ query, offset: at, username: who }, page);
  } catch {
    return null;
  }
}

export function clearPostIdLookupCache(): void {
  idLookupCache.clear();
  idLookupInflight.clear();
}

/** POST post/list 单页原语（列表 / 搜索 / 分页都走它）：会话内缓存 + inflight 去重 */
export async function fetchPostPage(
  transport: CommunityTransport,
  { query, offset, limit = POST_PAGE_LIMIT, username, onRetry, force = false, signal, silentPlatformCodes }: PostPageQuery,
): Promise<PostPage> {
  if (signal?.aborted) throw abortedRequest();
  const at = Math.max(0, Math.trunc(offset));
  const who = (username ?? '').trim();
  // 缓存键**不含** silentPlatformCodes（票 65）：它不是数据维度，放进去会让同一页多存一份。
  // 副作用：探测与真实 `username` 查询共用同一在飞 promise 时，是否记日志取决于谁先发起 —— 可接受。
  const key = pageKey(query.trim(), at, who);
  if (!force) {
    const cached = pageCache.get(key);
    if (cached) return cached;
  }
  // 票 44：同一 key 还在飞（含首拉时点刷新）并进这一趟，不另排一队。
  const inflight = pageInflight.get(key);
  if (inflight) {
    return forwardAbortSignal(inflight.promise, inflight.abort, signal);
  }

  const controller = new AbortController();
  let promise: Promise<PostPage>;
  const clearInflight = () => {
    if (pageInflight.get(key)?.promise === promise) pageInflight.delete(key);
  };
  const abort = () => {
    clearInflight();
    controller.abort();
  };
  const onOuterAbort = () => abort();
  signal?.addEventListener('abort', onOuterAbort, { once: true });

  const body = postListRequestBody(query, at, limit, who);
  const started = Date.now();
  trail.record({ module: 'community', action: 'browse-start' });
  promise = withRetry(
    () => transport.requestJson({
      url: postListUrl(),
      method: 'POST',
      headers: { ...bestdoriHeaders(), 'content-type': 'application/json' },
      body,
      timeoutMs: BESTDORI_JSON_TIMEOUT_MS,
      // 列表是**读型 POST**：第一页显式允许跨会话缓存（07/14 的口径是「POST 默认不缓存」，
      // 发帖 / 登录这类写请求不传这个标记，照旧直连）。
      // 票 29：第一页启动后首次拉取使用 freshFirst 穿透请求最新，网络失败自动回退磁盘缓存。
      // **深页不落盘**：offset 随新帖插入整体漂移，跨会话拼两个时刻的快照会把页码语义搞烂。
      ...(at === 0 ? { cacheable: true, freshFirst: true } : {}),
      ...(force ? { revalidate: true } : {}),
      ...(silentPlatformCodes ? { silentPlatformCodes } : {}),
      signal: controller.signal,
    }),
    { policy: BESTDORI_RETRY_POLICY, onRetry, signal: controller.signal },
  ).then((raw) => {
    if (controller.signal.aborted) throw abortedRequest();
    const page = toPostPage(raw);
    if (!page) throw invalidResponse('帖子列表不是预期形态');
    const stored = isJsonFromCache(raw) ? markJsonFromCache(page) : page;
    if (canCachePage(page, query, who)) pageCache.set(key, stored);
    trail.record({
      module: 'community',
      action: 'browse-end',
      result: 'ok',
      durationMs: Date.now() - started,
    });
    return stored;
  }, (err: unknown) => {
    trail.record({
      module: 'community',
      action: 'browse-end',
      result: 'fail',
      durationMs: Date.now() - started,
    });
    throw err;
  }).finally(() => {
    signal?.removeEventListener('abort', onOuterAbort);
    clearInflight();
  });

  pageInflight.set(key, { promise, abort });
  return promise;
}

/** 「我自己的作品列表」的入参：查询词恒为空（那是搜索框的事）、谱师由调用方给 */
export type MyPostsQuery = Partial<Omit<PostPageQuery, 'query' | 'username' | 'silentPlatformCodes'>>;

/**
 * 我自己的作品列表（票 10 能力 8）：同一份 `post/list`，只是带上 `username` 让**服务端**过滤。
 * 不套 `fetchPostSearchPage` 那条「纯数字并发 id 直查」的路径 —— 那是搜索框的语义（找帖），
 * 这里是「列出我的帖」，没有跳转的意思。
 */
export function fetchMyPostsPage(
  transport: CommunityTransport,
  username: string,
  options: MyPostsQuery = {},
): Promise<PostPage> {
  return fetchPostPage(transport, { ...options, offset: options.offset ?? 0, query: '', username });
}

/* ---------------- id 搜索（票 32 定案） ----------------
 * 用户 2026-10-13 口径：输入纯数字时**并发两路** —— ①服务端 `search=<数字>`（既有路径，
 * 平台上确实有把数字当关键词的帖）；②`GET /post/details?id=<数字>` 直查（一跳直达，但语义是「跳转」）。
 * 合并规则：直查命中置顶优先、两路按 postId 去重、直查失败（不存在 / 形态不对 / 网络）静默忽略，只留搜索结果。
 * ---------------------------------------------------- */

/** 纯数字查询 → 帖 id；不是纯数字 / 超出安全整数 / 0 都回 null（不是一次 id 查询） */
export function numericPostIdQuery(query: string): number | null {
  const trimmed = query.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const id = Number(trimmed);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * 看起来像站点**账号名**的查询（票 59）：可见 ASCII、无空格、含字母、2–32 字符。
 *
 * 为什么要这道闸：`username` 只认精确账号名（中文 / 带空格 / 前缀一律 `REQUEST_INVALID`，
 * 2026-11-26 实测），探测这些查询只会白打一发。纯数字也排除 —— 那是帖 id 直查的语义。
 */
export function isAccountNameQuery(query: string): boolean {
  const trimmed = query.trim();
  if (trimmed.length < 2 || trimmed.length > 32) return false;
  if (!/^[\x21-\x7e]+$/.test(trimmed)) return false;
  return /[A-Za-z]/.test(trimmed);
}

/**
 * 直查一条帖（票 32）：命中回候选，任何失败回 **null**（静默 —— 这条是「加分项」，
 * 它抖一下不该把搜索结果整屏打翻）。命中结果进会话内缓存（key = **trim 后**的查询词：面板传进来
 * 的查询词本来就是 trim 过的，这里再 trim 一次是为了别让「248468」和「 248468 」各占一份缓存）。
 */
export function fetchPostIdLookup(
  transport: CommunityTransport,
  query: string,
  signal?: AbortSignal,
): Promise<PostCandidate | null> {
  if (signal?.aborted) return Promise.resolve(null);
  const postId = numericPostIdQuery(query);
  if (postId == null) return Promise.resolve(null);
  const key = query.trim();
  const cached = idLookupCache.get(key);
  if (cached) return Promise.resolve(cached);
  const inflight = idLookupInflight.get(key);
  if (inflight) return forwardAbortSignal(inflight.promise, inflight.abort, signal);

  const controller = new AbortController();
  let promise: Promise<PostCandidate | null>;
  const clearInflight = () => {
    if (idLookupInflight.get(key)?.promise === promise) idLookupInflight.delete(key);
  };
  const abort = () => {
    clearInflight();
    controller.abort();
  };
  signal?.addEventListener('abort', abort, { once: true });

  promise = fetchPostDetail(transport, postId, controller.signal)
    .then((detail) => {
      idLookupCache.set(key, detail.post);
      return detail.post;
    })
    .catch(() => null)
    .finally(() => {
      signal?.removeEventListener('abort', abort);
      clearInflight();
    });
  idLookupInflight.set(key, { promise, abort });
  return promise;
}

/** 直查命中与搜索页合并：命中那条置顶、按 postId 去重（票 32 合并规则） */
export function mergeIdLookupHit(hit: PostCandidate | null, page: PostPage): PostPage {
  if (hit == null) return page;
  const merged = { ...page, posts: [hit, ...page.posts.filter((post) => post.postId !== hit.postId)] };
  return isJsonFromCache(page) ? markJsonFromCache(merged) : merged;
}

/**
 * 搜索首页的返回：多一个「查询精确命中账号名」的信号（票 59）。
 * 面板据此把列表切成「只看这位谱师」（`search=''` + `username=<账号名>`）。
 */
export interface PostSearchPage extends PostPage {
  authorHit?: { username: string; name: string };
}

/**
 * 账号名探测（票 59）：与关键字**并发**发出，账号不存在 / 平台不认（`REQUEST_INVALID`）
 * 一律回 null —— 这是加分项，抖一下不该把搜索结果整屏打翻。
 */
async function probeAuthorAccount(
  transport: CommunityTransport,
  query: string,
  signal?: AbortSignal,
): Promise<PostPage | null> {
  try {
    // 只带这几项：`onRetry` / `force` 属于关键字那一路 —— 透传下去，探测的网络抖动
    // 会点亮面板的「重试中」，而它的结果本来就会被丢掉。
    // `REQUEST_INVALID` = 账号不存在 / 平台不认，是探测的预期分支：只豁免错误日志（票 65）。
    return await fetchPostPage(transport, {
      query: '',
      offset: 0,
      username: query,
      signal,
      silentPlatformCodes: ['REQUEST_INVALID'],
    });
  } catch {
    return null;
  }
}

/**
 * 搜索用的一页（票 32 + 59）：首页并发三路 —— 服务端 `search` + id 直查（纯数字）+ 账号名探测。
 *
 * 合并规则：
 *   - id 直查命中置顶、按 postId 去重（票 32）；
 *   - **只有关键字一路什么都没找到、账号一路有结果**时才认账号（回 `authorHit`）——账号名撞上
 *     歌名 / 歌手（`roki`、`GUMI`）时不能把真正的搜索结果挤掉；反之关键字零命中时，
 *     账号过滤就是用户想要的那份列表（441 条也只走这一条路的翻页）。
 *   - 带 `username`（显式谱师筛选）时不发探测、也不发 id 直查：那是「在这个人的作品里找」，
 *     不是「跳转到某帖」。
 */
export async function fetchPostSearchPage(
  transport: CommunityTransport,
  opts: PostPageQuery,
): Promise<PostSearchPage> {
  const query = opts.query.trim();
  const filteredByAuthor = (opts.username ?? '').trim() !== '';
  const firstPage = opts.offset === 0;
  const bonus = firstPage && !filteredByAuthor;
  const [hit, page, author] = await Promise.all([
    bonus ? fetchPostIdLookup(transport, opts.query, opts.signal) : Promise.resolve(null),
    fetchPostPage(transport, opts),
    bonus && isAccountNameQuery(query) ? probeAuthorAccount(transport, query, opts.signal) : Promise.resolve(null),
  ]);
  const merged = mergeIdLookupHit(hit, page);
  if (author != null && author.posts.length > 0 && merged.posts.length === 0) {
    // 展示名取第一条帖的昵称（账号名可能是 `envy09` 这种不体面的登录名）
    return { ...merged, authorHit: { username: query, name: author.posts[0]?.charter || query } };
  }
  return merged;
}

/** 帖子详情：候选 + 谱面代码原文（选中导入时才拉） */
export async function fetchPostDetail(
  transport: CommunityTransport,
  postId: number,
  signal?: AbortSignal,
  fresh = false,
): Promise<PostDetail> {
  const raw = await withRetry(
    () => transport.requestJson({
      url: postDetailUrl(postId),
      method: 'GET',
      headers: bestdoriHeaders(),
      timeoutMs: BESTDORI_JSON_TIMEOUT_MS,
      ...(fresh ? { revalidate: true } : {}),
      ...(signal ? { signal } : {}),
    }),
    { policy: BESTDORI_RETRY_POLICY, signal },
  );
  const detail = toPostDetail(raw, postId);
  if (!detail) throw invalidResponse(`社区帖详情不是预期形态（post ${postId}）`);
  return detail;
}

/* ---------------- 帖内（custom）音频与封面 ---------------- */

/**
 * 落进缓存的字节对不对得上要的东西。
 *
 * **帖内素材的 content-type 是 `application/octet-stream`**（2026-10-12 实测：custom 封面 666KB JPEG、
 * 音频 3.97MB mp3，站点都给这个头）—— 所以「认不出来的类型」一律放行，交给主进程的解码器
 * （`nativeImage.createFromBuffer` 嗅探魔数）判；只有**明说了不是**（SPA 回退页 text/html）才拦。
 * 官方素材那条路（songs.ts）的判定更严，因为那边平台给的就是 `image/png`。
 */
function looksLikeMedia(contentType: string | null, media: 'audio' | 'image'): boolean {
  // 不存在的资源回 200 + SPA 回退页（官方素材那条路同口径）：截到网页不是素材
  if (isPlatformFallbackPage(contentType)) return false;
  // 拿不到 / 泛型二进制：没信号 ≠ 不是素材，放行让解码器判
  if (contentType == null) return true;
  if (/^application\/octet-stream/i.test(contentType)) return true;
  if (media === 'image') return /^image\//i.test(contentType);
  return /^audio\//i.test(contentType);
}

async function fetchCustomBinary(
  transport: CommunityTransport,
  url: string,
  suggestedName: string,
  mediaKind: 'audio' | 'image',
  timeoutMs: number = BESTDORI_BINARY_TIMEOUT_MS,
  bypassNegativeCache = false,
): Promise<StagedBinary> {
  return withRetry(
    () => transport.requestBinary({
      url,
      method: 'GET',
      headers: bestdoriHeaders('*/*'),
      timeoutMs,
      suggestedName,
      mediaKind,
      bypassNegativeCache,
    }),
    { policy: BESTDORI_RETRY_POLICY },
  );
}

/** 帖内音频 → 素材缓存（主线，取不到整笔失败） */
export async function fetchCustomAudio(transport: CommunityTransport, post: PostCandidate): Promise<StagedBinary> {
  if (post.song.kind !== 'custom') {
    throw invalidResponse(`帖子 ${post.postId} 不是 custom 曲目，没有帖内音频`);
  }
  const staged = await fetchCustomBinary(transport, post.song.audioUrl, customAudioName(post), 'audio');
  if (!looksLikeMedia(staged.contentType, 'audio')) {
    throw invalidResponse(`帖内素材取不到（拿到的不是音频）：${staged.contentType ?? '无 content-type'}`);
  }
  return staged;
}

/**
 * 帖内封面 → 素材缓存；帖子没给封面 / SPA 回退页回 **null**（= 未提供封面）。
 * 网关返回的 invalid-response（坏图）与网络/HTTP 错误原样抛出，交给导入层做 coverFailed 降级提示（票 56）。
 * `options.timeoutMs` 只有「列表背景取图」那条路会改小（票 17/64），导入走默认的 120s。
 * `options.bypassNegativeCache` 只有**用户主动导入**会带（票 66）：背景取图命中的坏图负缓存不该挡住导入。
 */
export async function fetchCustomCover(
  transport: CommunityTransport,
  post: PostCandidate,
  options: { timeoutMs?: number; bypassNegativeCache?: boolean } = {},
): Promise<StagedBinary | null> {
  if (post.song.kind !== 'custom' || post.song.coverUrl == null) return null;
  const staged = await fetchCustomBinary(
    transport,
    post.song.coverUrl,
    customCoverName(post),
    'image',
    options.timeoutMs ?? BESTDORI_BINARY_TIMEOUT_MS,
    options.bypassNegativeCache === true,
  );
  if (isPlatformFallbackPage(staged.contentType)) return null;
  if (!looksLikeMedia(staged.contentType, 'image')) {
    throw invalidResponse(`帖内封面不是预期图片类型：post ${post.postId} · ${staged.contentType}`);
  }
  return staged;
}

/** 音频落进工程后记的名字：`community-248468-All You Wanted (GBP Edit).mp3`（票 35 统一规则） */
export function customAudioName(post: PostCandidate): string {
  return communityAssetName(post, 'mp3');
}

/** 封面落进工程后记的名字：`community-248468-All You Wanted (GBP Edit).png`（票 35 统一规则） */
export function customCoverName(post: PostCandidate): string {
  return communityAssetName(post, 'png');
}

/* ---------------- 帖内封面的预览与缓存（行内缩略图 / 预览大图） ----------------
 * 与官方封面同一套口径（songs.ts）：显示走媒体标签直链（不是「渲染进程直连」禁区），
 * 本机预览读素材缓存（aao-asset://）；后台经网关收进缓存 —— 命中零网络，导入也零下载。
 * ---------------------------------------------------------------------- */

/** 行内缩略图的本机 URL（未缓存协议 404 → 行内降级成直链） */
export function customCoverThumbUrl(post: PostCandidate): string {
  return post.song.kind === 'custom' && post.song.coverUrl != null
    ? assetThumbUrl(post.song.coverUrl)
    : '';
}

/** 预览区大图的本机 URL（未缓存 404 → 落回直链） */
export function customCoverLocalUrl(post: PostCandidate): string {
  return post.song.kind === 'custom' && post.song.coverUrl != null
    ? assetRawUrl(post.song.coverUrl)
    : '';
}

/** 试听的**直链**（帖内音频；`<audio>` 边下边播） */
export function customAudioPreviewUrl(post: PostCandidate): string {
  return post.song.kind === 'custom' ? post.song.audioUrl : '';
}

/** 试听的本机 URL（导入过才有缓存；未命中 404 → 落回直链） */
export function customAudioLocalUrl(post: PostCandidate): string {
  const url = customAudioPreviewUrl(post);
  return url === '' ? '' : assetRawUrl(url);
}

/** 同一帖子的「收封面进缓存」并发只发一次（同 songs.ts 的 coverInflight 口径） */
const coverInflight = new Map<number, Promise<StagedBinary | null>>();

/**
 * 把帖内封面收进素材缓存（票 15/16 同款）：超时用封面那一档（30s，背景取图）。
 *
 * **只有「帖子确实没给封面」回 null**；取图失败（超时 / 限流 / 坏图 / 回退页）原样抛出 ——
 * 行内缩略图据此把失败留在 `<img>` 的本机 → 直链降级链上，而不是钉成「无封面」图标（票 64）。
 * `fetchCustomCover` 那条是导入主线（回退页按「未提供封面」降级，ADR-0020 §2 的矩阵不变）；
 * 这里只是**显示用的背景取图**：平台明明给了 URL 却取不到 = 失败，两档不能混。
 */
export function ensureCustomCoverCached(
  transport: CommunityTransport,
  post: PostCandidate,
): Promise<StagedBinary | null> {
  if (post.song.kind !== 'custom' || post.song.coverUrl == null) return Promise.resolve(null);
  return dedupInflight(coverInflight, post.postId, async () => {
    const staged = await fetchCustomCover(transport, post, { timeoutMs: BESTDORI_COVER_TIMEOUT_MS });
    // 上面已经拦掉「没给封面」，这里的 null 只剩「平台回了回退页」→ 对显示而言是失败
    if (staged == null) {
      throw invalidResponse(`帖内封面取不到（平台回了回退页）：post ${post.postId}`);
    }
    return staged;
  });
}

/* ---------------- 客户端过滤（§2.2：等级 / 难度没有服务端字段） ----------------
 * 为什么只能客户端筛、且**不做自动补扫**：
 *   - 筛选条件**拼不进服务端请求**（level / diff 一律 `REQUEST_INVALID`，§2.2 实测）；
 *   - 补扫按全库的命中率算太贵（Expert 33+ 命中 4% → 凑一屏 13 页 ≈ 34s），
 *     而平台的 `search` 是服务端的、典型结果很小（habit 4 / BLACK SHOUT 22 / roki 29 条），
 *     「搜索 + 筛选」在常见查询下本就完整 —— 所以范围交给界面明说，不替用户翻页。
 * ------------------------------------------------------------------------- */

/** 帖子列表的客户端筛选（与搜索叠加；只作用于**已加载**的帖子） */
export interface PostFilter {
  /** 必须是这个难度（0..4）；null / 省略 = 不限 */
  diff?: number | null;
  levelMin?: number | null;
  levelMax?: number | null;
}

export function filterPostCandidates(
  posts: readonly PostCandidate[],
  filter: PostFilter,
): PostCandidate[] {
  const levelWindow = normalizeLevelWindow(filter);
  const levelActive = isLevelWindowActive(levelWindow);
  const needDiff = filter.diff ?? null;
  return posts.filter((post) => {
    if (needDiff != null && post.diff !== needDiff) return false;
    // 帖子没填等级时：窗口筛选无从判断，按「不命中」处理（与官方曲库那张等级表的读法一致）
    if (levelActive && (post.level == null || !levelInWindow(post.level, levelWindow))) return false;
    return true;
  });
}
