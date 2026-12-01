/**
 * 官方曲库能力（票 08；issue 06 能力 1–5）：曲库索引 / 歌曲详情 / 官方谱面代码 / 官方音频 / 官方封面。
 *
 * 三条贯穿本文件的口径：
 *   - **只递 HTTP 事实**：收发全交给注入的 `CommunityTransport`（唯一实现是走 IPC 的那条，
 *     静态演示版 / 浏览器是 `kind: 'none'`）。退避重试只给这些**幂等读**用（rateLimit 的分工）。
 *   - **谱面代码取原文**：`requestText` 拿回原始 JSON 文本交给 Apply 闸门（`parseCodeText` 是全仓
 *     唯一的 JSON.parse 点，ADR-0014 的保真也靠原文：pristine 时导出直接发原文）。
 *   - **二进制只回缓存路径**：音频 / 封面由主进程落到 `<数据根>/cache/community/`（票 14 的素材缓存），
 *     这里只拿 `{ path }`（票 07 定案：字节不过 IPC）。平台对不存在的资源回 **200 + SPA 回退页**，
 *     落地前必须认出来。
 */
import { getActiveUiLanguage, type UiLanguage } from '../../i18n';
import { trail } from '../../diagnostics/trail';
import { assetRawUrl, assetThumbUrl } from '../assetUrls';
import { dedupInflight, forwardAbortSignal } from '../inflight';
import { isLevelWindowActive, levelInWindow, normalizeLevelWindow } from '../levelWindow';
import { withRetry, type RetryNotice } from '../rateLimit';
import { abortedRequest, invalidResponse, isJsonFromCache, markJsonFromCache, type CommunityTransport, type StagedBinary } from '../transport';
import { officialAssetName } from './assetNames';
import {
  BESTDORI_BINARY_TIMEOUT_MS,
  BESTDORI_COVER_TIMEOUT_MS,
  BESTDORI_JSON_TIMEOUT_MS,
  BESTDORI_RETRY_POLICY,
  bandsIndexUrl,
  bestdoriHeaders,
  isPlatformFallbackPage,
  officialAudioUrl,
  officialChartUrl,
  officialJacketUrl,
  songDetailUrl,
  songsIndexUrl,
  type OfficialDifficulty,
} from './endpoints';
import {
  toSongCandidates,
  toSongDetail,
  type OfficialSongDetail,
  type SongCandidate,
} from './mapping';

async function fetchJson(
  transport: CommunityTransport,
  url: string,
  onRetry?: (notice: RetryNotice) => void,
  revalidate = false,
  freshFirst = false,
  signal?: AbortSignal,
): Promise<unknown> {
  return withRetry(
    () => transport.requestJson({
      url,
      method: 'GET',
      headers: bestdoriHeaders(),
      timeoutMs: BESTDORI_JSON_TIMEOUT_MS,
      // 用户主动刷新（票 09 的刷新钮，官方 / 社区共用）：跳过网关的 24h 副本，真打一发
      ...(revalidate ? { revalidate: true } : {}),
      // 启动后首次访问穿透请求最新，失败自动回退磁盘缓存（票 29）
      ...(freshFirst ? { freshFirst: true } : {}),
      ...(signal ? { signal } : {}),
    }),
    { policy: BESTDORI_RETRY_POLICY, onRetry, signal },
  );
}

type CatalogCache = { language: UiLanguage; songs: SongCandidate[] };
let catalogCache: CatalogCache | null = null;
let catalogInflight: { language: UiLanguage; promise: Promise<SongCandidate[]>; abort: () => void } | null = null;

/** 测试与语言切换：清掉进程内曲库缓存（票 13 #4） */
export function clearSongCatalogCache(): void {
  catalogCache = null;
  catalogInflight = null;
}

/** 将候选曲库写入会话内存缓存（票 57：取消拉取回落缓存后，同会话再次打开面板可秒出） */
export function commitSongCatalogCache(
  songs: SongCandidate[],
  language: UiLanguage = getActiveUiLanguage(),
): SongCandidate[] {
  const marked = markJsonFromCache(songs);
  catalogCache = { language, songs: marked };
  return marked;
}

/**
 * 仅从主进程本地磁盘缓存读取曲库索引（票 57）：
 * **必须同时存在** songs/all.5.json 与 bands/all.1.json 才视作完整缓存，缺任一份回 null。
 */
export async function loadSongCatalogFromCache(
  transport: CommunityTransport,
  language: UiLanguage = getActiveUiLanguage(),
  options: { rememberInSession?: boolean } = {},
): Promise<SongCandidate[] | null> {
  try {
    const reqInit = { method: 'GET' as const, headers: bestdoriHeaders(), timeoutMs: BESTDORI_JSON_TIMEOUT_MS, cacheOnly: true };
    const [index, bands] = await Promise.all([
      transport.requestJson({ ...reqInit, url: songsIndexUrl() }),
      transport.requestJson({ ...reqInit, url: bandsIndexUrl() }),
    ]);
    const songs = toSongCandidates(index, bands, language);
    return options.rememberInSession === false ? markJsonFromCache(songs) : commitSongCatalogCache(songs, language);
  } catch {
    return null;
  }
}

async function fetchStaged(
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

/**
 * 曲库**一次拉全**（822 首 / 约 400KB）+ 乐队索引，映射成中立曲目候选；
 * 搜索在本地做（见 `searchSongCandidates`），不再打网络。
 * 票 29：启动后首次访问使用 freshFirst 穿透请求最新，失败回退本地磁盘缓存；
 * 会话运行期间只要语言不切、不主动刷新，复用内存缓存 catalogCache。
 */
export function peekSongCatalog(language: UiLanguage = getActiveUiLanguage()): SongCandidate[] | null {
  return catalogCache?.language === language ? catalogCache.songs : null;
}

export function songCatalogInflight(language: UiLanguage = getActiveUiLanguage()): Promise<SongCandidate[]> | null {
  return catalogInflight?.language === language ? catalogInflight.promise : null;
}

export async function fetchSongCatalog(
  transport: CommunityTransport,
  language: UiLanguage = getActiveUiLanguage(),
  onRetry?: (notice: RetryNotice) => void,
  signal?: AbortSignal,
): Promise<SongCandidate[]> {
  if (signal?.aborted) throw abortedRequest();
  // 刷新还在飞时优先并进（即便上一份缓存还在）——关窗再开才能接到同一枪
  if (catalogInflight && catalogInflight.language === language) {
    const existing = catalogInflight;
    return forwardAbortSignal(existing.promise, existing.abort, signal);
  }
  if (catalogCache && catalogCache.language === language) return catalogCache.songs;

  const controller = new AbortController();
  let promise: Promise<SongCandidate[]>;
  const clearInflight = () => {
    if (catalogInflight?.promise === promise) catalogInflight = null;
  };
  const abort = () => {
    clearInflight();
    controller.abort();
  };
  const onOuterAbort = () => abort();
  signal?.addEventListener('abort', onOuterAbort, { once: true });

  const started = Date.now();
  trail.record({ module: 'community', action: 'browse-start' });
  promise = Promise.all([
    fetchJson(transport, songsIndexUrl(), onRetry, false, true, controller.signal),
    fetchJson(transport, bandsIndexUrl(), onRetry, false, true, controller.signal),
  ]).then(([index, bands]) => {
    if (controller.signal.aborted) throw abortedRequest();
    const songs = toSongCandidates(index, bands, language);
    const fromCache = isJsonFromCache(index) || isJsonFromCache(bands);
    catalogCache = { language, songs: fromCache ? markJsonFromCache(songs) : songs };
    trail.record({
      module: 'community',
      action: 'browse-end',
      result: 'ok',
      durationMs: Date.now() - started,
    });
    return catalogCache.songs;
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
  catalogInflight = { language, promise, abort };
  return promise;
}

/**
 * 用户主动刷新曲库（官方 / 社区共用一颗钮）：先丢**会话内**的模块缓存（它在一个会话里不过期，
 * 不清就永远看不见新数据），再带 `revalidate` 让网关跳过 24h 副本真打一发 —— 网关的 SWR
 * 只管「后台补枪」，新数据要等会话重开才可见，用户主动刷新不该等。失败由调用方保留旧列表。
 */
export function refreshSongCatalog(
  transport: CommunityTransport,
  language: UiLanguage = getActiveUiLanguage(),
  onRetry?: (notice: RetryNotice) => void,
): Promise<SongCandidate[]> {
  // 票 44：首拉还在飞时点刷新 = 并进同一趟，不另排一队把刷新钮空转。
  if (catalogInflight && catalogInflight.language === language) return catalogInflight.promise;
  // 成功前不清上一份会话缓存：失败 / 关窗再开仍能出示上一份列表
  const started = Date.now();
  trail.record({ module: 'community', action: 'browse-start' });
  const promise = Promise.all([
    fetchJson(transport, songsIndexUrl(), onRetry, true),
    fetchJson(transport, bandsIndexUrl(), onRetry, true),
  ]).then(([index, bands]) => {
    const songs = toSongCandidates(index, bands, language);
    catalogCache = { language, songs };
    trail.record({
      module: 'community',
      action: 'browse-end',
      result: 'ok',
      durationMs: Date.now() - started,
    });
    return songs;
  }, (err: unknown) => {
    trail.record({
      module: 'community',
      action: 'browse-end',
      result: 'fail',
      durationMs: Date.now() - started,
    });
    throw err;
  }).finally(() => {
    if (catalogInflight?.language === language) catalogInflight = null;
  });
  catalogInflight = { language, promise, abort: () => {} };
  return promise;
}

/** 单曲详情（选中某首歌时才拉）：导入要的 `bgmId` 与官方曲长 */
export async function fetchSongDetail(
  transport: CommunityTransport,
  songId: number,
): Promise<OfficialSongDetail> {
  const raw = await fetchJson(transport, songDetailUrl(songId));
  const detail = toSongDetail(raw);
  if (!detail) throw invalidResponse(`单曲详情不是预期形态（song ${songId}）`);
  return detail;
}

/**
 * 官方谱面代码的**原文**（数组 JSON）。不在这里解析：整段文本交给 Apply 闸门
 * （`AddChartInput.codeText` 那条路），解析 / 校验 / 转 notes / 保真标记都在那里一处做。
 */
export async function fetchOfficialChartText(
  transport: CommunityTransport,
  songId: number,
  diff: OfficialDifficulty,
): Promise<string> {
  return withRetry(
    () => transport.requestText({
      url: officialChartUrl(songId, diff),
      method: 'GET',
      headers: bestdoriHeaders(),
      timeoutMs: BESTDORI_JSON_TIMEOUT_MS,
    }),
    { policy: BESTDORI_RETRY_POLICY },
  );
}

/**
 * 落进缓存的字节对不对得上要的东西：
 * - 平台的 SPA 回退页（`text/html`）与别的类型 ⇒ 不是它；
 * - **拿不到 content-type 等于没信号，放行** —— 平台万一哪天不回这个头，拒绝它会让整条导入主线断掉，
 *   而回退页只要带了头就一定认得出来（实测 `text/html`）。
 */
function looksLikeMedia(contentType: string | null, media: 'audio' | 'image'): boolean {
  if (isPlatformFallbackPage(contentType)) return false;
  if (contentType == null) return true;
  if (media === 'image') return /^image\//i.test(contentType);
  return /^audio\//i.test(contentType) || /^application\/octet-stream/i.test(contentType);
}

/**
 * 官方音频 → 素材缓存（约 4MB 完整曲）。
 * 平台没有这首曲子的音频时回的是 SPA 回退页 —— 那是「截到一张网页」，不是音频，
 * 直接判成响应非法，别让 4MB 的坑位里躺着一张 HTML。
 */
export async function fetchOfficialAudio(
  transport: CommunityTransport,
  song: SongCandidate,
  detail: OfficialSongDetail,
): Promise<StagedBinary> {
  const staged = await fetchStaged(transport, officialAudioUrl(detail.bgmId, song.server), audioFileName(song), 'audio');
  if (!looksLikeMedia(staged.contentType, 'audio')) {
    throw invalidResponse(`官方音频取不到（拿到的不是音频）：song ${song.id} · ${staged.contentType ?? '无 content-type'}`);
  }
  return staged;
}

/**
 * 官方封面 → 素材缓存；平台没有这张图时回 **null**（= 这次导入不带封面）。
 * 不抛错：封面缺失不该挡住「工程 + 音频」这条主线（合作曲在非首发服就是这种情况）。
 * `options.timeoutMs` 只有「列表背景取图」那条路会改小（票 17），导入用默认的 120s。
 * `options.bypassNegativeCache` 只有**用户主动导入**会带（票 66）：背景取图命中的坏图负缓存不该挡住导入。
 */
export async function fetchOfficialCover(
  transport: CommunityTransport,
  song: SongCandidate,
  options: { timeoutMs?: number; bypassNegativeCache?: boolean } = {},
): Promise<StagedBinary | null> {
  if (song.jacketImage === '') return null;
  const staged = await fetchStaged(
    transport,
    jacketPreviewUrl(song),
    coverFileName(song),
    'image',
    options.timeoutMs ?? BESTDORI_BINARY_TIMEOUT_MS,
    options.bypassNegativeCache === true,
  );
  if (isPlatformFallbackPage(staged.contentType)) return null;
  if (!looksLikeMedia(staged.contentType, 'image')) {
    throw invalidResponse(`官方封面不是预期图片类型：song ${song.id} · ${staged.contentType}`);
  }
  return staged;
}

/** 音频落进工程后记的名字（也是缓存文件名建议）：`official-29-BLACK SHOUT.mp3`（票 35 统一规则） */
export function audioFileName(song: SongCandidate): string {
  return officialAssetName(song, 'mp3');
}

/** 封面落进工程后记的名字：`official-29-BLACK SHOUT.png`（票 35 统一规则，与音频同一把尺） */
export function coverFileName(song: SongCandidate): string {
  return officialAssetName(song, 'png');
}

/* ---------------- 就地预览用的直链（不走网关） ----------------
 * 媒体标签（`<img>` / `<audio>`）的按需预览**不属**「渲染进程直连社区平台」的禁区：
 * 研究文档 §0 实测媒体标签不受 CORS 限制，ADR-0011 §2 的限定条款与 §4 的「外链官方音频/封面」
 * 是这条口径的来源。取数（导入 / 拉索引）仍一律走主进程网关。
 * ------------------------------------------------------------ */

/** 封面预览的**直链**（预览区本机 404 时的落点；也是封面进缓存的寻址 upstream） */
export function jacketPreviewUrl(song: SongCandidate): string {
  return officialJacketUrl(song.id, song.jacketImage, song.server);
}

/**
 * 行内缩略图的本机 URL（票 15）：读的是素材缓存里那张 96×96（原图进缓存时顺手产出的，见
 * `electron/assets/assetThumbnails.cjs`）。**用之前得先把封面收进缓存**（`ensureOfficialCoverCached`），
 * 否则协议回 404、行内降级成图标。
 */
export function jacketThumbUrl(song: SongCandidate): string {
  return assetThumbUrl(jacketPreviewUrl(song));
}

/**
 * 预览区大图的本机 URL（票 16）：读缓存里那张原图（`aao-asset://raw/`，只认**已缓存**的）。
 * 已缓存 → 零网络秒出；未缓存 → 协议 404，预览区落回 `jacketPreviewUrl` 直链（体感同现状）。
 */
export function jacketLocalUrl(song: SongCandidate): string {
  return assetRawUrl(jacketPreviewUrl(song));
}

/** 同一首歌的「收封面进缓存」并发只发一次：行内缩略图在 StrictMode 下会跑两遍 effect */
const coverInflight = new Map<string, Promise<StagedBinary | null>>();

/**
 * 把封面收进素材缓存（票 15 行内缩略图 / 16 预览复用）：走网关的 cache-first —— 命中零网络，
 * 未命中下载 97KB 左右的整图并留在缓存里（原图给预览区大图，缩略图给列表）。
 * 平台没有这张图时回 null（合作曲在非首发服就是这种情况），不抛错。
 * 超时用封面那一档（30s，票 17）：这是**背景取图**，卡住的链路要尽快让出素材档的队位。
 */
export function ensureOfficialCoverCached(
  transport: CommunityTransport,
  song: SongCandidate,
): Promise<StagedBinary | null> {
  if (song.jacketImage === '') return Promise.resolve(null);
  return dedupInflight(coverInflight, jacketPreviewUrl(song), () =>
    fetchOfficialCover(transport, song, { timeoutMs: BESTDORI_COVER_TIMEOUT_MS }));
}

/** 试听直链（`<audio src>` 的降级落点；Chromium 会按 Range 边下边播，不必先导入） */
export function audioPreviewUrl(song: SongCandidate, detail: OfficialSongDetail): string {
  return officialAudioUrl(detail.bgmId, song.server);
}

/**
 * 试听的本机 URL（票 16）：音频进缓存的唯一路径是**导入**（预览不替用户下 4MB，Q2 定案只收封面），
 * 所以这条只对导入过的歌命中 —— 命中后拖进度条读本地（协议含 Range）；未命中 404，落回直链。
 */
export function audioLocalUrl(song: SongCandidate, detail: OfficialSongDetail): string {
  return assetRawUrl(audioPreviewUrl(song, detail));
}

/** 就地搜索：命中标题或歌手（大小写不敏感；空查询 = 全部） */
export function searchSongCandidates(
  candidates: readonly SongCandidate[],
  query: string,
): SongCandidate[] {
  return filterSongCandidates(candidates, { query });
}

/** 选曲台筛选（票 13 #9 / 票 69）：本地、与搜索叠加。等级为可空单边区间（见 levelWindow.ts）。 */
export interface SongCatalogFilter {
  query?: string;
  /** 按乐队身份；null / 省略 = 全部 */
  bandId?: number | null;
  /** 必须已实装该难度；省略 = 不限 */
  difficulty?: OfficialDifficulty | null;
  levelMin?: number | null;
  levelMax?: number | null;
}

/**
 * 纯数字查询串（trim 后全是数字）—— 票 33 的「按曲库 id 搜」开关。
 * 返回 null 表示这不是一次 id 查询（按曲名 / 乐队照常走）。
 */
function digitQuery(query: string): string | null {
  const trimmed = query.trim();
  return /^\d+$/.test(trimmed) ? trimmed : null;
}

export function filterSongCandidates(
  candidates: readonly SongCandidate[],
  filter: SongCatalogFilter,
): SongCandidate[] {
  const needle = (filter.query ?? '').trim().toLowerCase();
  const idNeedle = digitQuery(filter.query ?? '');
  const levelWindow = normalizeLevelWindow(filter);
  const needDiff = filter.difficulty ?? null;
  const bandId = filter.bandId ?? null;
  return candidates.filter((song) => {
    if (needle !== '') {
      const hitTitle = song.title.toLowerCase().includes(needle);
      const hitArtist = song.artist.toLowerCase().includes(needle);
      // 票 33：纯数字查询同时按曲库 id 匹配（曲库全量在内存，这一步零网络成本）
      const hitId = idNeedle != null && String(song.id).startsWith(idNeedle);
      if (!hitTitle && !hitArtist && !hitId) return false;
    }
    if (bandId != null && song.bandId !== bandId) return false;
    const pool = needDiff ? song.difficulties.filter((entry) => entry.diff === needDiff) : song.difficulties;
    if (needDiff && pool.length === 0) return false;
    if (isLevelWindowActive(levelWindow) && !pool.some((entry) => levelInWindow(entry.level, levelWindow))) return false;
    return true;
  });
}

/**
 * 票 33：纯数字查询下，曲库 id 命中的那几首**置顶**（精确命中的最前，其余前缀命中按 id 升序），
 * 其余保持传入顺序（= 当前排序）。非数字查询、或没有 id 命中时**顺序不动**。
 * 一律返回新数组、不动入参（与 sortSongCandidates 同约定：面板里这些都是 useMemo 的派生值）。
 * 为什么不在 filter 里做：过滤不该改顺序 —— 「哪些留下」与「怎么排」是两件事（票 31 的排序在中间那层）。
 */
export function promoteIdMatches<T extends SongCandidate>(songs: readonly T[], query: string): T[] {
  const needle = digitQuery(query);
  if (needle == null) return [...songs];
  const exact: T[] = [];
  const prefixed: T[] = [];
  const rest: T[] = [];
  for (const song of songs) {
    const id = String(song.id);
    if (id === needle) exact.push(song);
    else if (id.startsWith(needle)) prefixed.push(song);
    else rest.push(song);
  }
  if (exact.length === 0 && prefixed.length === 0) return [...songs];
  prefixed.sort((a, b) => a.id - b.id);
  return [...exact, ...prefixed, ...rest];
}

/* ---------------- 排序（票 31） ----------------
 * 与工程启动台（projectSort.ts）同一套写法：键白名单 + 比较器 + id 兜底。
 * 比启动台多一个轴：**方向可切**（验收回修：用户要升序 / 降序）。每个键有自己的「自然方向」——
 * 发布时间新在前（降序）、其余小→大 / A→Z（升序）；不传方向就按该键的自然方向排。
 * 默认 = 发布时间降序（最新在最上）—— 用户 2026-10-13 拍板。
 * -------------------------------------------------- */

export type SongSortKey = 'publishedAt' | 'id' | 'title' | 'artist';

export type SongSortDirection = 'asc' | 'desc';

export const SONG_SORT_KEYS: readonly SongSortKey[] = ['publishedAt', 'id', 'title', 'artist'];

/**
 * 各键的自然方向：切键时用（换到「曲名」就该是 A→Z，而不是沿用上一把键的降序）。
 * 面板点键 = 采用这里的值，之后再点升序 / 降序覆盖它。
 */
export const SONG_SORT_NATURAL_DIR: Record<SongSortKey, SongSortDirection> = {
  publishedAt: 'desc',
  id: 'asc',
  title: 'asc',
  artist: 'asc',
};

export const DEFAULT_SONG_SORT_KEY: SongSortKey = 'publishedAt';

export const DEFAULT_SONG_SORT_DIRECTION: SongSortDirection = SONG_SORT_NATURAL_DIR[DEFAULT_SONG_SORT_KEY];

/** 排序状态（键 + 方向）。两个轴一起存一起读 —— 落 settings 时也是一个整体（票 31 验收回修：要记住） */
export interface SongSort {
  key: SongSortKey;
  dir: SongSortDirection;
}

export const SONG_SORT_DEFAULT: SongSort = {
  key: DEFAULT_SONG_SORT_KEY,
  dir: DEFAULT_SONG_SORT_DIRECTION,
};

/**
 * 归一化一份排序状态（settings 是不可信输入：手改过的 localStorage / 旧版本写的值都可能不在白名单里）。
 * 两个轴各自白名单，任一处不认得就取该处的默认；整个值不是对象也一样。
 */
export function normalizeSongSort(raw: unknown, fallback: SongSort = SONG_SORT_DEFAULT): SongSort {
  if (raw == null || typeof raw !== 'object') return { ...fallback };
  const { key, dir } = raw as { key?: unknown; dir?: unknown };
  return {
    key: (SONG_SORT_KEYS as readonly unknown[]).includes(key) ? (key as SongSortKey) : fallback.key,
    dir: dir === 'asc' || dir === 'desc' ? dir : fallback.dir,
  };
}

/**
 * 排序（不改原数组）。`dir` 省略 = 该键的自然方向。
 * 并列时一律回退 id 升序 —— 保证任何输入下的顺序确定（含整批都是同一个发布时间的老曲）。
 * `publishedAt` 为 null（平台上一条发布记录都没有）的**哪个方向都垫底**：未知不该占首位。
 * 曲名 / 乐队名按显示名排（与工程启动台的名称排序同为 'zh-CN' 口径）。
 */
export function sortSongCandidates<T extends SongCandidate>(
  songs: readonly T[],
  key: SongSortKey,
  dir: SongSortDirection = SONG_SORT_NATURAL_DIR[key],
): T[] {
  const sign = dir === 'desc' ? -1 : 1;
  const tie = (a: T, b: T) => a.id - b.id;
  const out = [...songs];
  out.sort((a, b) => {
    switch (key) {
      case 'id':
        return (a.id - b.id) * sign || tie(a, b);
      case 'title':
        return a.title.localeCompare(b.title, 'zh-CN') * sign || tie(a, b);
      case 'artist':
        return a.artist.localeCompare(b.artist, 'zh-CN') * sign || tie(a, b);
      default: {
        if (a.publishedAt == null || b.publishedAt == null) {
          // 两个都是未知 → 回退 id；一有一无 → 未知的靠后（与方向无关）
          if (a.publishedAt == null && b.publishedAt == null) return tie(a, b);
          return a.publishedAt == null ? 1 : -1;
        }
        return (a.publishedAt - b.publishedAt) * sign || tie(a, b);
      }
    }
  });
  return out;
}

/** 筛选浮层里的乐队：按 bandId 去重，显示名取候选上已映射的 artist，`count` 是该乐队的曲数
 * （浮层行尾要显示；纯内存统计，不额外请求） */
export function catalogBandOptions(
  songs: readonly SongCandidate[],
): { id: number; name: string; count: number }[] {
  const seen = new Map<number, { name: string; count: number }>();
  for (const song of songs) {
    if (song.bandId == null) continue;
    const hit = seen.get(song.bandId);
    if (hit) {
      hit.count += 1;
    } else {
      seen.set(song.bandId, { name: song.artist, count: 1 });
    }
  }
  return [...seen.entries()]
    .map(([id, { name, count }]) => ({ id, name, count }))
    .sort((a, b) => a.name.localeCompare(b.name, 'en'));
}
