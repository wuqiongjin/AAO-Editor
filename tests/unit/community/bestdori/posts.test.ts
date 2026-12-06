// bestdori-integration 09：社区帖能力（post/list · post/details · 帖内素材）。
//
// 锁测口径（票 09 + 2026-10-12 拍板）：
//   ① 内联 fixture：列表形状 → 中立「帖子候选」映射（llsif 帖与坏条目不产出）；
//   ② 会话内**页缓存**：同 query + offset 只发一次（含并发去重）；`force` 绕开（= 用户刷新）；
//   ③ `song.type` 两种分支各自产出正确的曲目来源（custom 按帖内 URL / bandori 记曲库 id）；
//   ④ 详情的 `chart` 数组 → 谱面代码原文（交给 Apply 闸门，这里不解析）；
//   ⑤ 帖内素材的 content-type 是 `application/octet-stream`（实测）—— 必须放行，只拦回退页。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '@/src/diagnostics/logger';
import { ElectronCommunityTransport, type CommunityNetBridge } from '@/src/community/electronTransport';
import {
  clearPostPageCache,
  commitPostPageCache,
  customAudioName,
  customAudioPreviewUrl,
  customCoverName,
  customCoverLocalUrl,
  customCoverThumbUrl,
  ensureCustomCoverCached,
  fetchCustomAudio,
  fetchCustomCover,
  fetchMyPostsPage,
  fetchPostDetail,
  fetchPostIdLookup,
  fetchPostPage,
  fetchPostSearchPage,
  filterPostCandidates,
  isAccountNameQuery,
  loadPostPageFromCache,
  mergeIdLookupHit,
  numericPostIdQuery,
  peekPostPage,
  postPageInflight,
} from '@/src/community/bestdori/posts';
import { postArtist, toPostCandidate, toPostPage, toPostDetail, type SongCandidate } from '@/src/community/bestdori/mapping';
import { CommunityError, isCommunityError, type CommunityRequest, type CommunityTransport, type StagedBinary } from '@/src/community/transport';
import { assetRawUrl, assetThumbUrl } from '@/src/community/assetUrls';
import { makeFakeCommunityTransport } from '@/tests/support/communityTransport';

const AUDIO_URL = 'https://bestdori.com/api/upload/file/d936a1';
const COVER_URL = 'https://bestdori.com/api/upload/file/247c2b';
const DETAIL_URL = 'https://bestdori.com/api/post/details?id=248468';
const LIST_URL = 'https://bestdori.com/api/post/list';

const STAGED_AUDIO: StagedBinary = { path: '/data/cache/community/aaa-audio', byteLength: 4_000_000, contentType: 'audio/mpeg' };
const STAGED_COVER: StagedBinary = { path: '/data/cache/community/bbb-cover', byteLength: 98_575, contentType: 'image/png' };
/** 站点对**自己的上传文件**回的泛型类型（2026-10-12 实测：封面 JPEG / 音频 mp3 都是这个头） */
const STAGED_OCTET: StagedBinary = { path: '/data/cache/community/ddd-octet', byteLength: 666_759, contentType: 'application/octet-stream' };
/** 平台对不存在的资源回 200 + SPA 回退页（约 14KB text/html） */
const FALLBACK: StagedBinary = { path: '/data/cache/community/ccc-fallback', byteLength: 14_084, contentType: 'text/html' };

afterEach(() => {
  clearPostPageCache();
  vi.restoreAllMocks();
});

/** 列表响应的实测形状（docs/research/bestdori-api.md §2），混入三类坏条目 */
const LIST_PAGE = {
  result: true,
  count: 47920,
  posts: [
    {
      id: 248468, categoryName: 'SELF_POST', categoryId: 'chart',
      title: 'All You Wanted (GBP Edit)',
      song: { type: 'custom', audio: AUDIO_URL, cover: COVER_URL },
      artists: 'Michelle Branch', diff: 3, level: 24,
      content: [{ data: 'Notes: 413', type: 'text' }],
      time: 1789214607000,
      author: { username: 'envy09', nickname: 'Envy', titles: null },
      likes: 1, liked: false, tags: [],
    },
    {
      id: 258646, title: '纯粹交互练习',
      song: { type: 'bandori', id: 534 },
      artists: 'kkr', diff: 3, level: 35, time: 1791643163000,
      author: { username: 'chunbaishanshuo', nickname: '白', titles: null },
      likes: 0, liked: false, tags: [],
    },
    // llsif 帖：素材域在网关白名单之外，2026-10-12 拍板不产出候选
    { id: 258700, title: 'LLSIF 谱', song: { type: 'llsif', id: 12 }, artists: '', diff: 2, level: 20, author: null },
    // custom 缺 audio：不产出
    { id: 258701, title: '缺音频', song: { type: 'custom' }, artists: '', diff: 1, level: 10, author: null },
    // diff 越界：不产出
    { id: 258702, title: '坏难度', song: { type: 'custom', audio: AUDIO_URL }, artists: '', diff: 9, level: 10, author: null },
  ],
};

/** 详情响应：`chart` 数组 = 完整谱面代码 */
const DETAIL = {
  result: true,
  post: {
    ...LIST_PAGE.posts[0],
    chart: [
      { type: 'BPM', bpm: 185, beat: 0 },
      { type: 'Single', lane: 5, beat: 10 },
    ],
  },
};

function customPost() {
  const candidate = toPostCandidate(LIST_PAGE.posts[0]);
  if (!candidate) throw new Error('fixture 有问题');
  return candidate;
}

describe('票 09 · 列表 → 中立帖子候选', () => {
  it('llsif 帖与坏条目不产出；字段按帖子事实映射', () => {
    const page = toPostPage(LIST_PAGE);
    expect(page).not.toBeNull();
    expect(page!.total).toBe(47920);
    // rawCount 是原始条数（5 条），posts 只剩 2 条 —— 翻页游标按 rawCount 走
    expect(page!.rawCount).toBe(5);
    expect(page!.posts.map((post) => post.postId)).toEqual([248468, 258646]);

    const [custom, bandori] = page!.posts;
    expect(custom).toMatchObject({
      title: 'All You Wanted (GBP Edit)',
      charter: 'Envy',
      artists: 'Michelle Branch',
      diff: 3,
      level: 24,
      time: 1789214607000,
      song: { kind: 'custom', audioUrl: AUDIO_URL, coverUrl: COVER_URL },
    });
    expect(bandori).toMatchObject({ charter: '白', diff: 3, level: 35, song: { kind: 'bandori', songId: 534 } });
  });

  it('result:false / posts 缺失 → null（能力层翻成 invalid-response）', () => {
    expect(toPostPage({ result: false, code: 'REQUEST_INVALID' })).toBeNull();
    expect(toPostPage({ result: true })).toBeNull();
  });

  it('谱师展示名：nickname 优先，缺 nickname 退 username', () => {
    expect(toPostCandidate({ id: 1, song: { type: 'custom', audio: 'x' }, diff: 0, author: { username: 'u', nickname: 'n' } })?.charter).toBe('n');
    expect(toPostCandidate({ id: 1, song: { type: 'custom', audio: 'x' }, diff: 0, author: { username: 'u' } })?.charter).toBe('u');
  });

  it('谱师账号名单独留着（票 59：`username` 过滤只认它，展示名拼不进去）', () => {
    const page = toPostPage(LIST_PAGE);
    expect(page!.posts[0].charterUsername).toBe('envy09');
    // 没有 author 的坏条目：空串 = 界面不提供「只看这位谱师」
    expect(toPostCandidate({ id: 2, song: { type: 'custom', audio: 'x' }, diff: 0 })?.charterUsername).toBe('');
  });

  it('postArtist：bandori 帖取曲库官方乐队名（与导入产物一致），候选未到 / custom 帖退自填', () => {
    const official: SongCandidate = {
      id: 534,
      bandId: 3,
      title: 'ぽっぴん’しゃっふる',
      artist: 'Hello, Happy World!',
      jacketImage: 'x',
      server: 'jp',
      difficulties: [],
      publishedAt: null,
    };
    const [custom, bandori] = toPostPage(LIST_PAGE)!.posts;
    // 自填是 `kkr` —— 直接上界面就会「列表写 kkr、建出来是 Hello, Happy World!」
    expect(bandori.artists).toBe('kkr');
    expect(postArtist(bandori, official)).toBe('Hello, Happy World!');
    // 曲库还没到 / 这首已下架：只能退自填（总比空着好）
    expect(postArtist(bandori, null)).toBe('kkr');
    // custom 帖没有官方来源，官方候选不该影响它
    expect(postArtist(custom, official)).toBe('Michelle Branch');
  });
});

describe('票 09 · fetchPostPage（POST body 与分页口径）', () => {
  it('body 只含平台接受的合法字段，limit 钳在 10..50', async () => {
    const transport = makeFakeCommunityTransport({ json: { [LIST_URL]: LIST_PAGE } });

    const page = await fetchPostPage(transport, { query: 'gyari', offset: 20, limit: 100 });

    expect(page.total).toBe(47920);
    expect(page.posts).toHaveLength(2);
    const req = transport.requests[0];
    expect(req.method).toBe('POST');
    expect(req.url).toBe(LIST_URL);
    expect(JSON.parse(req.body ?? '{}')).toEqual({
      search: 'gyari',
      categoryName: 'SELF_POST',
      categoryId: 'chart',
      order: 'TIME_DESC',
      limit: 50,
      offset: 20,
    });
    // 深页不进跨会话缓存（offset 会随新帖插入漂移）；只有第一页声明 cacheable
    expect(req.cacheable).toBeUndefined();
  });

  it('第一页声明 cacheable（读型 POST 才允许落盘缓存，票 09 修订 07/14 口径；票 29 freshFirst）', async () => {
    const transport = makeFakeCommunityTransport({ json: { [LIST_URL]: LIST_PAGE } });

    await fetchPostPage(transport, { query: '', offset: 0 });

    expect(transport.requests[0].cacheable).toBe(true);
    expect(transport.requests[0].freshFirst).toBe(true);
    expect(transport.requests[0].revalidate).toBeUndefined();
  });

  it('result:false 翻成 invalid-response（body 里的未知字段会被平台拒）', async () => {
    const transport = makeFakeCommunityTransport({ json: { [LIST_URL]: { result: false, code: 'REQUEST_INVALID' } } });
    await expect(fetchPostPage(transport, { query: '', offset: 0 })).rejects.toMatchObject({ kind: 'invalid-response' });
  });
});

// 票 10 · 能力 8 的「我自己的作品列表」：同一条 post/list，靠服务端的 username 过滤。
describe('票 10 · 我自己的作品列表（post/list 带 username）', () => {
  it('body 带上 username；搜索词为空、翻页与其他口径不变', async () => {
    const transport = makeFakeCommunityTransport({ json: { [LIST_URL]: LIST_PAGE } });

    const page = await fetchMyPostsPage(transport, 'envy09', { offset: 0 });

    expect(page.posts).toHaveLength(2);
    const req = transport.requests[0];
    expect(req.method).toBe('POST');
    expect(JSON.parse(req.body ?? '{}')).toEqual({
      search: '',
      categoryName: 'SELF_POST',
      categoryId: 'chart',
      order: 'TIME_DESC',
      limit: 50,
      offset: 0,
      username: 'envy09',
    });
    // 首页那一档跨会话缓存照旧（与公开列表同一条路径）
    expect(req.cacheable).toBe(true);
    expect(req.freshFirst).toBe(true);
  });

  it('username 进缓存键：不同谱师各算一页，不会被上一份串味', async () => {
    const transport = makeFakeCommunityTransport({ json: { [LIST_URL]: LIST_PAGE } });

    await fetchMyPostsPage(transport, 'envy09', { offset: 0 });
    await fetchMyPostsPage(transport, 'someone-else', { offset: 0 });
    await fetchMyPostsPage(transport, '  envy09  ', { offset: 0 });

    expect(transport.requests).toHaveLength(2);
    expect(transport.requests.map((req) => JSON.parse(req.body ?? '{}').username)).toEqual(['envy09', 'someone-else']);
  });

  it('空 username = 不限（与既往请求体逐字相同，不塞一个空字段给平台）', async () => {
    const transport = makeFakeCommunityTransport({ json: { [LIST_URL]: LIST_PAGE } });

    await fetchPostPage(transport, { query: '', offset: 0, username: '   ' });

    expect(JSON.parse(transport.requests[0].body ?? '{}')).not.toHaveProperty('username');
  });
});

// 票 32 · 用户口径：输入纯数字时「并发两路」，id 匹配的那条优先展示、两路都展示。
describe('票 32 · 纯数字查询的 id 直查（search + post/details）', () => {
  it('numericPostIdQuery：纯数字才算（前后的空格无所谓），0 / 非数字 / 超安全整数都不是', () => {
    expect(numericPostIdQuery('248468')).toBe(248468);
    expect(numericPostIdQuery(' 248468 ')).toBe(248468);
    expect(numericPostIdQuery('248468a')).toBeNull();
    expect(numericPostIdQuery('')).toBeNull();
    expect(numericPostIdQuery('0')).toBeNull();
    expect(numericPostIdQuery('99999999999999999999')).toBeNull();
  });

  it('两路并发：直查命中置顶，与服务端结果按 postId 去重（两路都发过请求）', async () => {
    const transport = makeFakeCommunityTransport({ json: { [LIST_URL]: LIST_PAGE, [DETAIL_URL]: DETAIL } });

    const page = await fetchPostSearchPage(transport, { query: '248468', offset: 0 });

    // 直查那条在服务端结果里也有 → 只留置顶那一条，其余照旧
    expect(page.posts.map((post) => post.postId)).toEqual([248468, 258646]);
    expect(transport.requests.map((req) => req.url)).toEqual([DETAIL_URL, LIST_URL]);
    expect(transport.requests.find((req) => req.url === DETAIL_URL)?.method).toBe('GET');
    // total / rawCount 仍取搜索那一路：直查命中不在服务端序列里，翻页游标不该被它带偏
    expect(page.total).toBe(47920);
    expect(page.rawCount).toBe(5);
  });

  it('直查命中不在搜索结果里时也照常置顶（一条都不少）', async () => {
    const other = { ...DETAIL, post: { ...DETAIL.post, id: 111111 } };
    const transport = makeFakeCommunityTransport({
      json: { [LIST_URL]: LIST_PAGE, 'https://bestdori.com/api/post/details?id=111111': other },
    });

    const page = await fetchPostSearchPage(transport, { query: '111111', offset: 0 });

    expect(page.posts.map((post) => post.postId)).toEqual([111111, 248468, 258646]);
  });

  it('直查不存在 / 形态不对 → 静默忽略，只留搜索结果（不报错）', async () => {
    const transport = makeFakeCommunityTransport({
      json: { [LIST_URL]: LIST_PAGE, [DETAIL_URL]: { result: false, code: 'POST_NOT_EXIST' } },
    });

    const page = await fetchPostSearchPage(transport, { query: '248468', offset: 0 });

    expect(page.posts.map((post) => post.postId)).toEqual([248468, 258646]);
  });

  it('非数字查询不打直查（服务端 search + 账号探测两路，都不碰 post/details）', async () => {
    const transport = makeFakeCommunityTransport({ json: { [LIST_URL]: LIST_PAGE } });

    await fetchPostSearchPage(transport, { query: 'gyari', offset: 0 });

    // 票 59 起首页多并发一路 `username=<query>`（同一个端点，靠请求体区分）
    expect(transport.requests.map((req) => req.url)).toEqual([LIST_URL, LIST_URL]);
    expect(transport.requests.map((req) => JSON.parse(req.body ?? '{}').username ?? null)).toEqual([null, 'gyari']);
  });

  it('fetchPostIdLookup：非数字查询零请求直接回 null', async () => {
    const transport = makeFakeCommunityTransport({ json: {} });

    await expect(fetchPostIdLookup(transport, 'gyari')).resolves.toBeNull();
    expect(transport.requests).toHaveLength(0);
  });

  it('直查命中进会话缓存：同一数字再搜零请求、深页不多打直查、清缓存后重问', async () => {
    const transport = makeFakeCommunityTransport({ json: { [LIST_URL]: LIST_PAGE, [DETAIL_URL]: DETAIL } });
    await fetchPostSearchPage(transport, { query: '248468', offset: 0 });
    expect(transport.requests.filter((req) => req.url === DETAIL_URL)).toHaveLength(1);

    // 首页第二次：页缓存 + id 缓存都命中 → 一条请求都不发
    transport.requests.length = 0;
    await fetchPostSearchPage(transport, { query: '248468', offset: 0 });
    expect(transport.requests).toHaveLength(0);

    // 深页（上拉加载）只走服务端那一页：直查只挂在首页那个入口上（冷缓存下也不打）
    clearPostPageCache();
    transport.requests.length = 0;
    await fetchPostSearchPage(transport, { query: '248468', offset: 50 });
    expect(transport.requests.map((req) => req.url)).toEqual([LIST_URL]);

    // 用户刷新：清掉缓存后重问一次（首页那个入口重走两路）
    transport.requests.length = 0;
    clearPostPageCache();
    await fetchPostSearchPage(transport, { query: '248468', offset: 0 });
    expect(transport.requests.filter((req) => req.url === DETAIL_URL)).toHaveLength(1);
  });

  it('mergeIdLookupHit：没有命中就直接把这一页还回去（同一个对象，不白拷）', () => {
    const page = { total: 1, rawCount: 1, posts: [] };
    expect(mergeIdLookupHit(null, page)).toBe(page);
  });
});

// 票 59 · 谱师检索：平台 `search` 只索引标题 + 歌手，谱师只有 `username`（精确账号名）这一条路
// （2026-11-26 实测：昵称 / 前缀 / 中文一律 REQUEST_INVALID）。所以探测只在「看起来像账号名」时发，
// 且只有关键字一路什么都没找到时才认它。
describe('票 59 · 账号名探测（搜索框里的谱师）', () => {
  /** 按 body 路由的假出口：`search` 与 `username` 打的是同一个 URL，只能看请求体分辨 */
  function bodyTransport(
    handler: (body: Record<string, unknown>) => unknown,
  ): CommunityTransport & { requests: CommunityRequest[] } {
    const requests: CommunityRequest[] = [];
    return {
      kind: 'ipc',
      requests,
      async requestJson(req: CommunityRequest) {
        requests.push(req);
        return handler(JSON.parse(req.body ?? '{}'));
      },
      async requestText(): Promise<string> {
        throw new Error('不该走文本请求');
      },
      async requestBinary(): Promise<StagedBinary> {
        throw new Error('不该走二进制请求');
      },
    };
  }

  it('isAccountNameQuery：只认「像账号名」的查询（可见 ASCII / 无空格 / 含字母 / 2–32）', () => {
    expect(isAccountNameQuery('Envy09')).toBe(true);
    expect(isAccountNameQuery(' envy_09 ')).toBe(true);
    expect(isAccountNameQuery('BLACK SHOUT')).toBe(false); // 空格 = 标题
    expect(isAccountNameQuery('白')).toBe(false); // 中文昵称：平台不认
    expect(isAccountNameQuery('248468')).toBe(false); // 纯数字 = 帖 id 直查那条路
    expect(isAccountNameQuery('a')).toBe(false);
    expect(isAccountNameQuery('')).toBe(false);
  });

  it('关键字零命中 + 账号名精确命中 → 回 authorHit（面板据此切成只看该谱师）', async () => {
    const transport = bodyTransport((body) => (String(body.username ?? '').toLowerCase() === 'envy09'
      ? { result: true, count: 441, posts: [LIST_PAGE.posts[0]] }
      : { result: true, count: 0, posts: [] }));

    const page = await fetchPostSearchPage(transport, { query: 'Envy09', offset: 0 });

    // 关键字那一路确实是空的；账号名那一路有 441 首，展示名取第一条帖的昵称
    expect(page.posts).toEqual([]);
    expect(page.authorHit).toMatchObject({ username: 'Envy09', name: 'Envy' });
    expect(transport.requests.map((req) => JSON.parse(req.body ?? '{}')))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ search: 'Envy09' }),
        expect.objectContaining({ username: 'Envy09' }),
      ]));
  });

  it('零命中的页不进会话缓存：否则同一查询再搜时，面板的 peek 会挡住账号名探测', async () => {
    const transport = bodyTransport((body) => (String(body.username ?? '').toLowerCase() === 'envy09'
      ? { result: true, count: 441, posts: [LIST_PAGE.posts[0]] }
      : { result: true, count: 0, posts: [] }));

    const page = await fetchPostSearchPage(transport, { query: 'Envy09', offset: 0 });
    expect(page.authorHit).toMatchObject({ username: 'Envy09' });
    // 关键字那一路是空页 → 不落缓存（面板在调用前会先 peek，命中空页就不会再走到探测）；
    // 账号名那一路有结果 → 照常落缓存，切换后的重载零请求
    expect(peekPostPage('Envy09', 0, '')).toBeNull();
    expect(peekPostPage('', 0, 'Envy09')).not.toBeNull();
  });

  it('空页闸只针对账号名形态：纯数字 / 浏览的空页照常进缓存（重搜不必再打一趟网络）', async () => {
    const transport = bodyTransport(() => ({ result: true, count: 0, posts: [] }));

    await fetchPostSearchPage(transport, { query: '999999999', offset: 0 });
    await fetchPostPage(transport, { query: '', offset: 0 });

    expect(peekPostPage('999999999', 0, '')).not.toBeNull();
    expect(peekPostPage('', 0, '')).not.toBeNull();
  });

  it('commitPostPageCache 守同一条闸：取消拉取回落的空页也挡不住账号名探测', () => {
    const empty = { total: 0, rawCount: 0, posts: [] };

    commitPostPageCache({ query: 'Envy09', offset: 0 }, empty);
    expect(peekPostPage('Envy09', 0, '')).toBeNull();

    // 探测自己那一发也是空页时同样不落缓存 —— 否则下次探测会命中这张空页、永远拿不到 authorHit
    commitPostPageCache({ query: '', offset: 0, username: 'Envy09' }, empty);
    expect(peekPostPage('', 0, 'Envy09')).toBeNull();

    commitPostPageCache({ query: '', offset: 0 }, empty);
    expect(peekPostPage('', 0, '')).not.toBeNull();
  });

  it('探测不透传刷新标记：`force` 只作用于关键字那一路', async () => {
    const transport = bodyTransport((body) => (body.username == null
      ? { result: true, count: 0, posts: [] }
      : { result: true, count: 1, posts: [LIST_PAGE.posts[0]] }));

    await fetchPostSearchPage(transport, { query: 'Envy09', offset: 0, force: true });

    const probe = transport.requests.find((req) => JSON.parse(req.body ?? '{}').username != null);
    expect(probe?.revalidate).not.toBe(true);
  });

  it('关键字有结果时丢弃账号探测（账号名撞歌名不能把搜索结果挤掉）', async () => {    const transport = bodyTransport(() => LIST_PAGE);

    const page = await fetchPostSearchPage(transport, { query: 'roki', offset: 0 });

    expect(page.authorHit).toBeUndefined();
    expect(page.posts.map((post) => post.postId)).toEqual([248468, 258646]);
  });

  it('账号不存在（REQUEST_INVALID）静默丢弃，不影响关键字结果', async () => {
    const transport = bodyTransport((body) => {
      if (body.username != null) {
        throw new CommunityError('账号不存在', {
          kind: 'invalid-response',
          message: 'REQUEST_INVALID',
          platformCode: 'REQUEST_INVALID',
        });
      }
      return { result: true, count: 0, posts: [] };
    });

    const page = await fetchPostSearchPage(transport, { query: 'Envy09', offset: 0 });

    expect(page.posts).toEqual([]);
    expect(page.authorHit).toBeUndefined();
    // 票 65：只有探测那一发声明「REQUEST_INVALID 是预期分支」；关键字那一路不带（同样的失败算真故障）
    const probe = transport.requests.find((req) => JSON.parse(req.body ?? '{}').username != null);
    const keyword = transport.requests.find((req) => JSON.parse(req.body ?? '{}').username == null);
    expect(probe?.silentPlatformCodes).toEqual(['REQUEST_INVALID']);
    expect(keyword?.silentPlatformCodes).toBeUndefined();
  });

  it('票 65 · 探测的 REQUEST_INVALID 不落 errors 日志；主搜索的同一失败照旧记 ERROR', async () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const bridge: CommunityNetBridge = {
      async request(payload) {
        const body = JSON.parse(payload.body ?? '{}') as { username?: string; search?: string };
        if (body.username != null || body.search === 'BLACK SHOUT') {
          return {
            ok: false,
            error: { kind: 'invalid-response', message: '账号不存在', platformCode: 'REQUEST_INVALID' },
          };
        }
        return { ok: true, responseType: 'json', status: 200, data: { result: true, count: 0, posts: [] } };
      },
    };
    const transport = new ElectronCommunityTransport(bridge);

    const page = await fetchPostSearchPage(transport, { query: 'roaring', offset: 0 });
    expect(page.posts).toEqual([]);
    expect(page.authorHit).toBeUndefined();
    expect(errorSpy).not.toHaveBeenCalled();

    // 主搜索（「BLACK SHOUT」不像账号名，不并发探测）同样的 REQUEST_INVALID → 出口照旧写 errors
    errorSpy.mockClear();
    await expect(fetchPostSearchPage(transport, { query: 'BLACK SHOUT', offset: 0 }))
      .rejects.toMatchObject({ kind: 'invalid-response', platformCode: 'REQUEST_INVALID' });
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('票 65 · 主搜索收到 REQUEST_INVALID 时不带 silentPlatformCodes（算真故障）', async () => {
    const transport = bodyTransport(() => {
      throw new CommunityError('平台不认这条查询', {
        kind: 'invalid-response',
        message: 'REQUEST_INVALID',
        platformCode: 'REQUEST_INVALID',
      });
    });

    // 「BLACK SHOUT」不像账号名，不并发探测 → 只有主搜索这一发
    await expect(fetchPostSearchPage(transport, { query: 'BLACK SHOUT', offset: 0 }))
      .rejects.toMatchObject({ kind: 'invalid-response', platformCode: 'REQUEST_INVALID' });
    expect(transport.requests).toHaveLength(1);
    expect(transport.requests[0].silentPlatformCodes).toBeUndefined();
  });

  it('带 username（谱师筛选）时不再探测、也不再按 id 直查', async () => {
    const transport = bodyTransport(() => LIST_PAGE);

    await fetchPostSearchPage(transport, { query: '248468', username: 'envy09', offset: 0 });

    expect(transport.requests).toHaveLength(1);
    expect(JSON.parse(transport.requests[0].body ?? '{}'))
      .toMatchObject({ search: '248468', username: 'envy09' });
  });
});

describe('票 09 · 详情与谱面代码原文', () => {
  it('chart 数组 → JSON 文本（Apply 闸门的入口形态），帖子字段一并映射', async () => {
    const transport = makeFakeCommunityTransport({ json: { [DETAIL_URL]: DETAIL } });

    const detail = await fetchPostDetail(transport, 248468);

    expect(detail.post.postId).toBe(248468);
    expect(detail.chartCodeText).toBe(JSON.stringify(DETAIL.post.chart));
  });

  it('chart 缺失 / post 缺失 → invalid-response', async () => {
    const transport = makeFakeCommunityTransport({
      json: { [DETAIL_URL]: { result: true, post: { ...DETAIL.post, chart: undefined } } },
    });
    await expect(fetchPostDetail(transport, 248468)).rejects.toMatchObject({ kind: 'invalid-response' });
  });

  it('票 27 · 真实平台 payload（post 对象无 id 字段）能通过 fallbackId 正常解析', () => {
    const { id: _ignoredId, ...postWithoutId } = DETAIL.post;
    const raw = { result: true, post: postWithoutId };
    const parsed = toPostDetail(raw, 248468);
    expect(parsed).not.toBeNull();
    expect(parsed!.post.postId).toBe(248468);
    expect(parsed!.chartCodeText).toBe(JSON.stringify(DETAIL.post.chart));
  });

  it('票 27 · fetchPostDetail 能正确解析真实平台 payload（post 对象无 id 字段）', async () => {
    const { id: _ignoredId, ...postWithoutId } = DETAIL.post;
    const transport = makeFakeCommunityTransport({
      json: { [DETAIL_URL]: { result: true, post: postWithoutId } },
    });
    const detail = await fetchPostDetail(transport, 248468);
    expect(detail.post.postId).toBe(248468);
    expect(detail.chartCodeText).toBe(JSON.stringify(DETAIL.post.chart));
  });
});

describe('票 09 · 帖内素材（custom 分支）', () => {
  it('音频 → 素材缓存路径；SPA 回退页判成响应非法', async () => {
    const ok = makeFakeCommunityTransport({ binary: { [AUDIO_URL]: STAGED_AUDIO } });
    await expect(fetchCustomAudio(ok, customPost())).resolves.toBe(STAGED_AUDIO);

    const fallback = makeFakeCommunityTransport({ binary: { [AUDIO_URL]: FALLBACK } });
    const error = await fetchCustomAudio(fallback, customPost()).catch((e: unknown) => e);
    expect(isCommunityError(error)).toBe(true);
    expect((error as { kind: string }).kind).toBe('invalid-response');
  });

  it('封面：帖子没给 coverUrl → null 不打请求；回退页 → null（不挡主线）', async () => {
    const noCoverPost = toPostCandidate({ ...LIST_PAGE.posts[0], song: { type: 'custom', audio: AUDIO_URL } });
    const noCover = makeFakeCommunityTransport({ binary: {} });
    await expect(fetchCustomCover(noCover, noCoverPost!)).resolves.toBeNull();
    expect(noCover.requests).toHaveLength(0);

    const ok = makeFakeCommunityTransport({ binary: { [COVER_URL]: STAGED_COVER } });
    await expect(fetchCustomCover(ok, customPost())).resolves.toBe(STAGED_COVER);

    const fallback = makeFakeCommunityTransport({ binary: { [COVER_URL]: FALLBACK } });
    await expect(fetchCustomCover(fallback, customPost())).resolves.toBeNull();
  });

  it('票 35 · 名字与预览 URL：来源前缀 + 帖 id + 帖标题；本机寻址（aao-asset://）', () => {
    const post = customPost();
    expect(customAudioName(post)).toBe('community-248468-All You Wanted (GBP Edit).mp3');
    expect(customCoverName(post)).toBe('community-248468-All You Wanted (GBP Edit).png');
    expect(customAudioPreviewUrl(post)).toBe(AUDIO_URL);
    expect(customCoverThumbUrl(post)).toBe(assetThumbUrl(COVER_URL));
    expect(customCoverLocalUrl(post)).toBe(assetRawUrl(COVER_URL));
  });

  it('票 35 · 标题缺省退 community-<postId>（不留秃名）；标题里清洗后的字符不进名字', () => {
    const noTitle = toPostCandidate({ ...LIST_PAGE.posts[0], title: '  ' })!;
    expect(customAudioName(noTitle)).toBe('community-248468.mp3');
    expect(customCoverName(noTitle)).toBe('community-248468.png');
    // 帖标题整行都是非法字符（清洗后为空）同样退 id
    const allIllegal = toPostCandidate({ ...LIST_PAGE.posts[0], title: '///' })!;
    expect(customAudioName(allIllegal)).toBe('community-248468.mp3');
    // 非法字符换 `_` 不删除（「A/B」删掉斜杆会粘成「AB」）
    const slashed = toPostCandidate({ ...LIST_PAGE.posts[0], title: 'A/B:C*D?' })!;
    expect(customAudioName(slashed)).toBe('community-248468-A_B_C_D_.mp3');
  });

  it('ensureCustomCoverCached：只有「帖子没给封面」回 null；取图失败原样抛出（不冒充无封面）', async () => {
    // 没给封面 → null（缩略图这才该画音符图标），且不发请求
    const noCoverPost = toPostCandidate({ ...LIST_PAGE.posts[0], song: { type: 'custom', audio: AUDIO_URL } })!;
    const idle = makeFakeCommunityTransport({ binary: {} });
    await expect(ensureCustomCoverCached(idle, noCoverPost)).resolves.toBeNull();
    expect(idle.requests).toHaveLength(0);

    // 回退页（平台 200 非图片字节）→ 抛：缩略图保留 <img> 走直链，直链失败才落断图档（票 64）
    const fallback = makeFakeCommunityTransport({ binary: { [COVER_URL]: FALLBACK } });
    await expect(ensureCustomCoverCached(fallback, customPost())).rejects.toMatchObject({ kind: 'invalid-response' });

    // 请求被拒 / 网络失败同样抛，不落成「无封面」
    const rejected = makeFakeCommunityTransport({});
    rejected.requestBinary = async () => {
      throw new CommunityError('取图被拒', { kind: 'request-rejected', message: '取图被拒' });
    };
    await expect(ensureCustomCoverCached(rejected, customPost())).rejects.toMatchObject({ kind: 'request-rejected' });

    // 成功 → 回 staged（下一次挂载吃本机缩略图）
    const ok = makeFakeCommunityTransport({ binary: { [COVER_URL]: STAGED_COVER } });
    await expect(ensureCustomCoverCached(ok, customPost())).resolves.toBe(STAGED_COVER);
  });

  // 实测：站点对自己的上传文件一律回 application/octet-stream（封面是 JPEG、音频是 mp3）——
  // 按 image/* 拦会让封面永不进缓存（缩略图退成图标、导入误报「未提供封面」）。
  it('octet-stream 的封面 / 音频照样收（只拦回退页 text/html）', async () => {
    const transport = makeFakeCommunityTransport({
      binary: { [COVER_URL]: STAGED_OCTET, [AUDIO_URL]: STAGED_OCTET },
    });
    await expect(fetchCustomCover(transport, customPost())).resolves.toBe(STAGED_OCTET);
    await expect(fetchCustomAudio(transport, customPost())).resolves.toBe(STAGED_OCTET);
  });

  it('票 66 · 背景取图不带 bypass：坏图负缓存命中时不再重拉（导入才显式绕过）', async () => {
    let networkAttempts = 0;
    let failed = false;
    const transport = makeFakeCommunityTransport({});
    transport.requestBinary = async (req) => {
      // 模拟网关坏图负缓存（CommunityNetGateway.test.ts 锁）：背景请求命中后不再打网络
      if (failed && req.bypassNegativeCache !== true) {
        throw new CommunityError('图片响应不是合法图片', {
          kind: 'invalid-response',
          message: '图片响应不是合法图片',
          fromNegativeCache: true,
        });
      }
      networkAttempts += 1;
      failed = true;
      throw new CommunityError('图片响应不是合法图片', {
        kind: 'invalid-response',
        message: '图片响应不是合法图片',
      });
    };

    await expect(ensureCustomCoverCached(transport, customPost())).rejects.toMatchObject({ kind: 'invalid-response' });
    await expect(ensureCustomCoverCached(transport, customPost())).rejects.toMatchObject({ kind: 'invalid-response' });
    expect(networkAttempts).toBe(1);
  });
});

// 平台的 `search` 是服务端搜索（实测同时匹配标题与歌手、典型结果很小），而筛选条件拼不进
// 服务端请求（§2.2）—— 所以「搜索 + 客户端筛选」在常见查询下是完整的。
describe('票 09 · 客户端筛选（只作用于已加载的条目）', () => {
  const posts = () => toPostPage(LIST_PAGE)!.posts;

  it('按难度过滤（0..4）', () => {
    expect(filterPostCandidates(posts(), { diff: 3 }).map((p) => p.postId)).toEqual([248468, 258646]);
    expect(filterPostCandidates(posts(), { diff: 1 })).toEqual([]);
  });

  it('按等级窗过滤；帖子没填等级时不命中（无从判断）', () => {
    expect(filterPostCandidates(posts(), { levelMin: 30, levelMax: 35 }).map((p) => p.postId)).toEqual([258646]);
    const noLevel = toPostCandidate({ id: 9, song: { type: 'custom', audio: 'x' }, diff: 3 });
    expect(filterPostCandidates([noLevel!], { levelMin: 1, levelMax: 35 })).toEqual([]);
  });

  it('单边窗口：只最低 = ≥；只最高 = ≤（票 69）', () => {
    expect(filterPostCandidates(posts(), { levelMin: 30 }).map((p) => p.postId)).toEqual([258646]);
    expect(filterPostCandidates(posts(), { levelMax: 29 }).map((p) => p.postId)).toEqual([248468]);
    expect(filterPostCandidates(posts(), { levelMin: 36 })).toEqual([]);
  });

  it('难度与等级叠加（AND）；窗口与选曲台同一契约', () => {
    expect(filterPostCandidates(posts(), { diff: 3, levelMin: 30, levelMax: 35 }).map((p) => p.postId)).toEqual([258646]);
    // 填反 = 空窗口（界面联动不会产生；纯函数不替用户排序）
    expect(filterPostCandidates(posts(), { diff: 3, levelMin: 35, levelMax: 30 })).toEqual([]);
  });

  it('未指定等级窗时保留所有帖子（包括未填等级与超出 35 级的魔王谱）', () => {
    const noLevel = toPostCandidate({ id: 9, song: { type: 'custom', audio: 'x' }, diff: 3 });
    const over35 = toPostCandidate({ id: 10, song: { type: 'custom', audio: 'x' }, diff: 3, level: 38 });
    expect(filterPostCandidates([noLevel!, over35!], {})).toEqual([noLevel!, over35!]);
    expect(filterPostCandidates([noLevel!, over35!], { diff: 3, levelMin: undefined, levelMax: undefined })).toEqual([noLevel!, over35!]);
  });
});

describe('票 09 · 会话内页缓存（重复打开 / 改筛选不再重拉）', () => {
  it('同 query + offset 第二次直接吃缓存，一条请求都不发', async () => {
    const transport = makeFakeCommunityTransport({ json: { [LIST_URL]: LIST_PAGE } });

    const first = await fetchPostPage(transport, { query: 'gyari', offset: 0 });
    const second = await fetchPostPage(transport, { query: 'gyari', offset: 0 });

    expect(second).toBe(first);
    expect(transport.requests).toHaveLength(1);
  });

  it('并发同一页只发一次（inflight 去重）', async () => {
    const transport = makeFakeCommunityTransport({ json: { [LIST_URL]: LIST_PAGE } });

    const [a, b] = await Promise.all([
      fetchPostPage(transport, { query: '', offset: 50 }),
      fetchPostPage(transport, { query: '', offset: 50 }),
    ]);

    expect(a).toBe(b);
    expect(transport.requests).toHaveLength(1);
  });

  it('不同 offset / 不同 query 各算一页', async () => {
    const transport = makeFakeCommunityTransport({ json: { [LIST_URL]: LIST_PAGE } });

    await fetchPostPage(transport, { query: '', offset: 0 });
    await fetchPostPage(transport, { query: '', offset: 50 });
    await fetchPostPage(transport, { query: 'roki', offset: 0 });

    expect(transport.requests).toHaveLength(3);
  });

  it('票 44：同一页还在飞时 force 刷新并进 inflight，不另发一枪', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const transport = makeFakeCommunityTransport({ json: { [LIST_URL]: LIST_PAGE } });
    const original = transport.requestJson.bind(transport);
    transport.requestJson = async (req) => {
      await gate;
      return original(req);
    };
    const first = fetchPostPage(transport, { query: '', offset: 0 });
    const second = fetchPostPage(transport, { query: '', offset: 0, force: true });
    release();
    await Promise.all([first, second]);
    expect(transport.requests).toHaveLength(1);
  });

  it('force = 用户刷新：绕开缓存重拉，并让网关也重拉（revalidate）', async () => {
    const transport = makeFakeCommunityTransport({ json: { [LIST_URL]: LIST_PAGE } });
    await fetchPostPage(transport, { query: '', offset: 0 });

    await fetchPostPage(transport, { query: '', offset: 0, force: true });

    expect(transport.requests).toHaveLength(2);
    expect(transport.requests[1].revalidate).toBe(true);
  });

  it('clearPostPageCache：清掉后下一发又打网络', async () => {
    const transport = makeFakeCommunityTransport({ json: { [LIST_URL]: LIST_PAGE } });
    await fetchPostPage(transport, { query: '', offset: 0 });

    clearPostPageCache();
    await fetchPostPage(transport, { query: '', offset: 0 });

    expect(transport.requests).toHaveLength(2);
  });

  it('失败不进缓存：下一次照常重试', async () => {
    const transport = makeFakeCommunityTransport({ json: {} });
    await expect(fetchPostPage(transport, { query: '', offset: 0 })).rejects.toThrow();
    await expect(fetchPostPage(transport, { query: '', offset: 0 })).rejects.toThrow();
    expect(transport.requests).toHaveLength(2);
  });

  it('票 57 · loadPostPageFromCache 仅读第 0 页 cacheOnly 缓存，commitPostPageCache 写入会话内存缓存', async () => {
    const transport = makeFakeCommunityTransport({ json: { [LIST_URL]: LIST_PAGE } });

    const page = await loadPostPageFromCache(transport, { query: '', offset: 0 }, { rememberInSession: false });
    expect(page?.posts).toHaveLength(2);
    expect(transport.requests[0].cacheOnly).toBe(true);
    expect(peekPostPage('', 0)).toBeNull();

    // offset > 0 直接回 null，不发请求
    await expect(loadPostPageFromCache(transport, { query: '', offset: 50 })).resolves.toBeNull();
    expect(transport.requests).toHaveLength(1);

    commitPostPageCache({ query: '', offset: 0 }, page!);
    expect(peekPostPage('', 0)?.posts).toHaveLength(2);
  });

  it('票 57 · fetchPostPage 支持 signal 取消：立即 reject aborted、清掉 inflight 且不写 pageCache', async () => {
    const controller = new AbortController();
    const transport = makeFakeCommunityTransport({ json: {} });
    transport.requestJson = (req) =>
      new Promise((_resolve, reject) => {
        req.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });

    const p = fetchPostPage(transport, { query: '', offset: 0, signal: controller.signal });
    expect(postPageInflight('', 0)).not.toBeNull();

    controller.abort();
    await expect(p).rejects.toMatchObject({ kind: 'aborted' });
    expect(postPageInflight('', 0)).toBeNull();
    expect(peekPostPage('', 0)).toBeNull();
  });

  it('票 56 · 帖子音频与封面携带 mediaKind，网关 invalid-response（非 HTML 坏图）直接抛出而不被吞成无图', async () => {
    const okTransport = makeFakeCommunityTransport({
      binary: { [COVER_URL]: STAGED_COVER, [AUDIO_URL]: STAGED_AUDIO },
    });
    await fetchCustomCover(okTransport, customPost());
    await fetchCustomAudio(okTransport, customPost());
    expect(okTransport.requests[0].mediaKind).toBe('image');
    expect(okTransport.requests[1].mediaKind).toBe('audio');

    const badImgTransport = makeFakeCommunityTransport({});
    badImgTransport.requestBinary = async () => {
      throw new (await import('@/src/community/transport')).CommunityError('坏图', {
        kind: 'invalid-response',
        message: '坏图',
      });
    };
    await expect(fetchCustomCover(badImgTransport, customPost())).rejects.toMatchObject({ kind: 'invalid-response' });

    const textCoverTransport = makeFakeCommunityTransport({
      binary: { [COVER_URL]: { path: '/tmp/c.txt', byteLength: 12, contentType: 'text/plain' } },
    });
    await expect(fetchCustomCover(textCoverTransport, customPost())).rejects.toMatchObject({ kind: 'invalid-response' });
  });

  it('票 57 · fetchPostSearchPage 将 signal 透传给并发的 fetchPostIdLookup / fetchPostDetail', async () => {
    const controller = new AbortController();
    const transport = makeFakeCommunityTransport({ json: {} });
    const seenSignals: (AbortSignal | undefined)[] = [];
    transport.requestJson = (req) => {
      seenSignals.push(req.signal);
      return new Promise((_resolve, reject) => {
        req.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    };

    const p = fetchPostSearchPage(transport, { query: '248468', offset: 0, signal: controller.signal });
    expect(seenSignals).toHaveLength(2);
    expect(seenSignals.every((s) => s !== undefined)).toBe(true);

    controller.abort();
    await expect(p).rejects.toMatchObject({ kind: 'aborted' });
    expect(seenSignals.every((s) => s?.aborted === true)).toBe(true);
  });
});
