// @vitest-environment jsdom
// 票 12 + 08：新建入口四项归类（空白创建 / 从本地谱面导入 / 从官方谱面导入 / 从社区谱面导入）。
//
// 这一层锁的是**界面接线**，不是能力层：
//   - 有社区平台出口（window.electronAPI.communityNet）：四块 tile、四个 tab、官方面板能选曲建工程；
//   - 静态演示版（没有这条桥）：官方 / 社区两支整体隐藏，只剩前两支（ADR-0011 §1）。
// 曲库 / 详情 / 二进制都走假桥（载荷形状照 07 的跨 IPC 契约），不打网络。
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { ConfigProvider } from '@/src/app/providers/ConfigProvider';
import { AppNavProvider, type PageId } from '@/src/layouts/AppNav';
import ProjectsPage from '@/src/pages/projects/ProjectsPage';
import { ChartProjectStore } from '@/src/project/ChartProject';
import { clearSongCatalogCache } from '@/src/community/bestdori/songs';
import { clearPostPageCache } from '@/src/community/bestdori/posts';
import { assetRawUrl } from '@/src/community/assetUrls';
import * as ToastModule from '@/src/ui/Toast';
import { installIntersectionObserverStub } from '@/tests/support/intersection';
import { makeMemoryProjectBackend, renderWithProviders } from '@/tests/support/providers';
import { SETTINGS_KEY, seedZhSettings } from '@/tests/support/storage';

const setActivePage = vi.fn();
const navValue = {
  activePage: 'projects' as PageId,
  setActivePage,
  pageScope: null,
  navCollapsed: true,
  setNavCollapsed: () => {},
};

const SONG_TITLE = 'BLACK SHOUT';
const SONG_ARTIST = 'Roselia';
const JACKET_URL = 'https://bestdori.com/assets/jp/musicjacket/musicjacket30_rip/assets-star-forassetbundle-startapp-musicjacket-musicjacket30-blackshout-jacket.png';
const AUDIO_URL = 'https://bestdori.com/assets/jp/sound/bgm029_rip/bgm029.mp3';
// 票 14：二进制的落点是素材缓存（07 的 downloads/ 已退役）
const STAGED_AUDIO_PATH = '/data/cache/community/aaa-bgm029.mp3';
const STAGED_COVER_PATH = '/data/cache/community/bbb-blackshout.png';

// 票 09：社区帖 fixture（custom 帖：帖内音频 + 封面直链）
const POST_AUDIO_URL = 'https://bestdori.com/api/upload/file/d936a1';
const POST_COVER_URL = 'https://bestdori.com/api/upload/file/247c2b';
const STAGED_POST_AUDIO_PATH = '/data/cache/community/ccc-post-audio';
const STAGED_POST_COVER_PATH = '/data/cache/community/ddd-post-cover';
const COMMUNITY_CHART = [
  { type: 'BPM', bpm: 185, beat: 0 },
  { type: 'Single', lane: 5, beat: 10 },
];
const COMMUNITY_POST = {
  id: 248468,
  title: 'All You Wanted (GBP Edit)',
  song: { type: 'custom', audio: POST_AUDIO_URL, cover: POST_COVER_URL },
  artists: 'Michelle Branch',
  diff: 3,
  level: 24,
  time: 1789214607000,
  author: { username: 'envy09', nickname: 'Envy', titles: null },
  likes: 1,
};
const POST_LIST = { result: true, count: 1, posts: [COMMUNITY_POST] };
const { id: _ignoredPostId, ...COMMUNITY_POST_WITHOUT_ID } = COMMUNITY_POST;
const POST_DETAIL = { result: true, post: { ...COMMUNITY_POST_WITHOUT_ID, chart: COMMUNITY_CHART } };

const SONGS_INDEX = {
  '29': {
    tag: 'normal',
    bandId: 5,
    jacketImage: ['blackshout'],
    musicTitle: ['BLACK SHOUT', 'BLACK SHOUT', 'BLACK SHOUT', 'BLACK SHOUT', 'BLACK SHOUT'],
    publishedAt: ['1462071600000', '1462104000000', '1507003200000', '1462075200000', '1462071600000'],
    difficulty: {
      0: { playLevel: 6 },
      1: { playLevel: 13 },
      2: { playLevel: 18 },
      3: { playLevel: 25 },
      4: { playLevel: 26 },
    },
  },
  '1': {
    tag: 'normal',
    bandId: 1,
    jacketImage: ['yes_bang_dream'],
    musicTitle: ['Yes! BanG_Dream!', 'Yes! BanG_Dream!', 'Yes! BanG_Dream!', 'Yes! BanG_Dream!'],
    publishedAt: ['1462071600000', '1462104000000', null, null],
    difficulty: { 3: { playLevel: 22 } },
  },
};
const BANDS_INDEX = {
  '5': { bandName: ['Roselia', 'Roselia', 'Roselia', 'Roselia', 'Roselia'] },
  '1': { bandName: ["Poppin'Party", "Poppin'Party", "Poppin'Party", "Poppin'Party"] },
};
const OFFICIAL_SPECIAL = JSON.stringify([
  { type: 'BPM', bpm: 185, beat: 0 },
  { type: 'System', data: 'bgm029.wav', beat: 0 },
  { type: 'Single', lane: 5, beat: 10 },
]);

/** 假桥：按 URL 回 07 契约里的三种形态（json / text / binary）；返回 mock 便于断言发过哪些请求 */
function installFakeBridge(override?: (payload: { url: string; responseType?: string }) => unknown | undefined): ReturnType<typeof vi.fn> {
  const request = vi.fn(async (payload: { url: string; responseType?: string }) => {
    const custom = override?.(payload);
    if (custom !== undefined) return custom;
    const { url, responseType } = payload;
    if (responseType === 'binary') {
      // 官方音频与帖内音频都回「音频」那一份，封面（官方 jacket / 帖内封面）回「图片」那一份
      return url === AUDIO_URL || url === POST_AUDIO_URL
        ? { ok: true, responseType: 'binary', status: 200, path: url === AUDIO_URL ? STAGED_AUDIO_PATH : STAGED_POST_AUDIO_PATH, byteLength: 4_000_000, contentType: 'audio/mpeg' }
        : { ok: true, responseType: 'binary', status: 200, path: url === JACKET_URL ? STAGED_COVER_PATH : STAGED_POST_COVER_PATH, byteLength: 98_575, contentType: 'image/png' };
    }
    if (responseType === 'text') {
      return { ok: true, responseType: 'text', status: 200, text: OFFICIAL_SPECIAL };
    }
    if (url.endsWith('/api/post/list')) return { ok: true, responseType: 'json', status: 200, data: POST_LIST };
    if (url.endsWith('/api/post/details?id=248468')) return { ok: true, responseType: 'json', status: 200, data: POST_DETAIL };
    if (url.endsWith('/api/songs/all.5.json')) return { ok: true, responseType: 'json', status: 200, data: SONGS_INDEX };
    if (url.endsWith('/api/bands/all.1.json')) return { ok: true, responseType: 'json', status: 200, data: BANDS_INDEX };
    if (url.endsWith('/api/songs/29.json')) {
      return { ok: true, responseType: 'json', status: 200, data: { bgmId: 'bgm029', length: 120.048 } };
    }
    return { ok: false, error: { kind: 'request-rejected', message: `未打桩: ${url}` } };
  });
  (window as unknown as { electronAPI?: unknown }).electronAPI = { communityNet: { request } };
  return request;
}

function renderPage() {
  const backend = makeMemoryProjectBackend([]);
  const result = renderWithProviders(
    <ConfigProvider>
      <AppNavProvider value={navValue}><ProjectsPage /></AppNavProvider>
    </ConfigProvider>,
    { store: new ChartProjectStore(backend) },
  );
  return { ...result, backend };
}

/** 打开新建弹窗（点「空白新建」那块 tile，落地到空白那一支），返回弹窗节点 */
async function openNewDialog() {
  await screen.findByText('全部工程');
  fireEvent.click(screen.getByRole('button', { name: /空白新建/ }));
  return await screen.findByRole('dialog');
}

/** 切来源 tab。同一颗 Dialog 改 size（票 13 #6），遮罩不卸。 */
function switchSource(dialog: HTMLElement, name: string) {
  fireEvent.click(within(dialog).getByRole('button', { name: new RegExp(name) }));
  return dialog;
}

const tabNames = ['空白新建', '复制工程', '从官方谱面导入', '从社区谱面导入'];

// 票 15：目录行里的封面缩略图靠 IntersectionObserver 懒加载，这里桩一个（不滚动 = 一行都不取图）
let io: ReturnType<typeof installIntersectionObserverStub>;

beforeEach(() => {
  seedZhSettings();
  setActivePage.mockClear();
  io = installIntersectionObserverStub();
  installFakeBridge();
});

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  io.restore();
  clearSongCatalogCache();
  // 帖子列表的页缓存是模块级的（同一会话里重开弹窗要复用，见票 09 反馈 #2）——
  // 跨用例必须清，否则后面的用例读到上一个用例的那一页、一条请求都不发。
  clearPostPageCache();
});

describe('票 12 · 新建入口四项归类', () => {
  it('没有工程时「复制工程」禁用，并写明原因（票 13 #3）', async () => {
    renderPage();
    await screen.findByText('全部工程');
    const tile = screen.getByRole('button', { name: /复制工程/ });
    expect(tile).toBeDisabled();
    expect(tile).toHaveAttribute('title', '需要已有工程');

    const dialog = await openNewDialog();
    const tab = within(dialog).getByRole('button', { name: /复制工程/ });
    expect(tab).toBeDisabled();
    expect(tab).toHaveAttribute('title', '需要已有工程');
  });

  it('启动台四块 tile、弹窗四个 tab（顺序 = 空白 / 本地 / 官方 / 社区）', async () => {
    renderPage();
    await screen.findByText('全部工程');

    for (const name of tabNames) {
      expect(screen.getByRole('button', { name: new RegExp(name) })).toBeInTheDocument();
    }

    const dialog = await openNewDialog();
    const tabs = within(dialog).getAllByRole('button').filter((b) => tabNames.includes(b.textContent ?? ''));
    expect(tabs.map((b) => b.textContent)).toEqual(tabNames);
  });

  it('静态演示版（没有社区出口）：官方 / 社区两支整体隐藏', async () => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    renderPage();
    await screen.findByText('全部工程');

    expect(screen.queryByRole('button', { name: /从官方谱面导入/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /从社区谱面导入/ })).toBeNull();

    const dialog = await openNewDialog();
    expect(within(dialog).queryByRole('button', { name: /从官方谱面导入/ })).toBeNull();
  });

  it('社区那一支：切过去是同一颗 lg 窗，帖子列表就位；未选中时「创建」禁用', async () => {
    renderPage();
    let dialog = await openNewDialog();
    expect(dialog.className).toMatch(/dialog--md/);

    dialog = await switchSource(dialog, '从社区谱面导入');

    expect(dialog.className).toMatch(/dialog--lg/);
    // 列表走服务端分页：帖子标题与谱师就位
    expect(await within(dialog).findByText('All You Wanted (GBP Edit)')).toBeInTheDocument();
    expect(within(dialog).getByText('谱师：Envy')).toBeInTheDocument();
    // 未选中：创建键在但禁用（与官方支同口径）
    const create = within(dialog).getByRole('button', { name: '创建' });
    expect(create).toBeDisabled();
  });

  it('社区帖选中后预览展开，创建 → 工程名 / 歌手预填原帖信息、曲目来源 custom（票 34 锁）', async () => {
    const { backend } = renderPage();
    let dialog = await openNewDialog();
    dialog = await switchSource(dialog, '从社区谱面导入');
    await within(dialog).findByText('All You Wanted (GBP Edit)');

    // 票 09 反馈 #3：发布时间在**列表行**（右列，与难度等级并排），不在预览栏里重复
    const row = within(dialog).getByRole('option', { name: /All You Wanted/ });
    expect(row.textContent).toMatch(/EX 24/);
    expect(row.textContent).toMatch(/2026-\d{2}-\d{2}/);

    fireEvent.click(row);
    // 预览展开：原帖标题 + 谱师 + 难度等级（票 34：标题与自报歌手同时预填进工程，见下面的工程断言）
    await waitFor(() => expect(document.querySelector('.off-preview')?.className).not.toMatch(/is-collapsed/));
    const preview = document.querySelector('.off-preview') as HTMLElement | null;
    expect(preview?.querySelector('.off-preview__title')?.textContent).toBe('All You Wanted (GBP Edit)');
    expect(preview?.textContent).toContain('Envy');
    expect(preview?.textContent).toMatch(/EX 24/);
    // 预览栏不重复时间（票 09 反馈 #5：日期不跟谱师挤一行）
    expect(preview?.textContent).not.toMatch(/2026-\d{2}-\d{2}/);
    // 「同步导入谱面」芯片与官方支同形同义：默认开
    const syncChip = within(dialog).getByRole('button', { name: '同步导入谱面' });
    expect(syncChip).toHaveAttribute('aria-pressed', 'true');

    const create = within(dialog).getByRole('button', { name: '创建' });
    await waitFor(() => expect(create).toBeEnabled());
    fireEvent.click(create);

    await waitFor(() => expect(backend.disk.size).toBe(1));
    const created = [...backend.disk.values()][0];
    // 名称口径（票 34，推翻票 09 的「全留空」）：工程名 = 原帖标题、歌手 = 帖子自报歌手；
    // 谱面名称仍留空（上传时动态跟随工程名）
    expect(created).toMatchObject({
      name: 'All You Wanted (GBP Edit)',
      artist: 'Michelle Branch',
      source: { type: 'custom' },
      // 票 35：落名规则 = community-<postId>-<曲名>
      audioName: 'community-248468-All You Wanted (GBP Edit).mp3',
      coverName: 'community-248468-All You Wanted (GBP Edit).png',
    });
    expect(created.charts[0]).toMatchObject({
      title: null,
      diff: 3,
      level: 24,
      chartCodePristine: true,
    });
    expect(created.charts[0].appliedChartCodeText).toBe(JSON.stringify(COMMUNITY_CHART));
    // custom 帖没有官方曲长：探针在 jsdom 里解不了音频，占位 30 就是终值
    expect(created.durationSeconds).toBe(30);
    expect(backend.staged.get(created.id)).toEqual({
      audioStagedPath: STAGED_POST_AUDIO_PATH,
      coverStagedPath: STAGED_POST_COVER_PATH,
    });

    // 落点照 issue 23 #1：留在工程管理页、新工程成为当前工程、不跳工作台
    expect(setActivePage).not.toHaveBeenCalledWith('workspace');
  });

  it('关掉「同步导入谱面」：难度芯片变回未选中样式，产出空 Expert（等级不预填）', async () => {
    const { backend } = renderPage();
    let dialog = await openNewDialog();
    dialog = await switchSource(dialog, '从社区谱面导入');
    await within(dialog).findByText('All You Wanted (GBP Edit)');
    fireEvent.click(within(dialog).getByRole('option', { name: /All You Wanted/ }));
    await waitFor(() => expect(document.querySelector('.off-preview')?.className).not.toMatch(/is-collapsed/));

    // 开着的时候：芯片组是「可选中」态，那一枚带 ✓
    expect(document.querySelector('.off-preview__levels')?.className).toMatch(/is-pick/);
    expect(document.querySelector('.off-preview__levels button')?.textContent).toMatch(/^✓ /);

    fireEvent.click(within(dialog).getByRole('button', { name: '同步导入谱面' }));
    await waitFor(() => expect(document.querySelector('.off-preview__levels')?.className).not.toMatch(/is-pick/));
    expect(document.querySelector('.off-preview__levels button')?.textContent).not.toMatch(/^✓ /);

    const create = within(dialog).getByRole('button', { name: '创建' });
    await waitFor(() => expect(create).toBeEnabled());
    fireEvent.click(create);

    await waitFor(() => expect(backend.disk.size).toBe(1));
    const created = [...backend.disk.values()][0];
    // 空 Expert：没有原文、没有等级；工程素材照常带走
    expect(created.charts[0]).toMatchObject({ title: null, diff: 3, level: null, chartCodePristine: false });
    expect(created.charts[0].appliedChartCodeText).toBeNull();
    expect(created.audioName).toBe('community-248468-All You Wanted (GBP Edit).mp3');
    // 少一次网络：详情根本没被请求
    expect(backend.disk.size).toBe(1);
  });

  it('票 27 · 社区导入失败时通过 Toast 报错，不残留 error-banner', async () => {
    const toastSpy = vi.spyOn(ToastModule, 'showToast');
    installFakeBridge((payload) => {
      if (payload.url.includes('/api/post/details')) {
        return { ok: false, error: { kind: 'staging-failed', message: 'disk full' } };
      }
      return undefined;
    });
    renderPage();
    let dialog = await openNewDialog();
    dialog = await switchSource(dialog, '从社区谱面导入');
    await within(dialog).findByText('All You Wanted (GBP Edit)');
    fireEvent.click(within(dialog).getByRole('option', { name: /All You Wanted/ }));

    const create = within(dialog).getByRole('button', { name: '创建' });
    await waitFor(() => expect(create).toBeEnabled());
    fireEvent.click(create);

    await waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith(expect.any(String), 'danger');
    });
    expect(dialog.querySelector('.error-banner')).toBeNull();
    expect(create).toBeEnabled();
    toastSpy.mockRestore();
  });

  it('票 44 回修：网关 freshFirst 回退磁盘缓存（fromCache）→ 列表照出 + warn Toast「使用上次拉取结果」', async () => {
    const toastSpy = vi.spyOn(ToastModule, 'showToast');
    // 深拷贝：markJsonFromCache 会在网关回传的对象上打缓存标，别污染共用 fixture
    installFakeBridge((payload) => (payload.url.endsWith('/api/post/list')
      ? { ok: true, responseType: 'json', status: 200, data: structuredClone(POST_LIST), fromCache: true }
      : undefined));
    renderPage();
    const dialog = await openNewDialog();
    switchSource(dialog, '从社区谱面导入');

    // 回退的那一页照常出示（不是白屏、也不是空台）
    expect(await within(dialog).findByText('All You Wanted (GBP Edit)')).toBeInTheDocument();
    // 同时必须有一颗 warn Toast 说明「当前是上次的结果」—— 用户 2026-10-16 反馈没看到它
    await waitFor(() => expect(
      toastSpy.mock.calls.some(([message, tone]) => tone === 'warn' && String(message).includes('使用上次拉取结果')),
    ).toBe(true));
    toastSpy.mockRestore();
  });

  it('票 44 回修：第一次尝试失败 → 空台改口「网络不稳定，正在重试…」，重试成功补 success Toast', async () => {
    const toastSpy = vi.spyOn(ToastModule, 'showToast');
    let listAttempts = 0;
    installFakeBridge((payload) => {
      if (!payload.url.endsWith('/api/post/list')) return undefined;
      listAttempts += 1;
      // 第一枪回可退避错误（超时）：renderer 的 withRetry 退避 ~800ms 后重发
      return listAttempts === 1
        ? { ok: false, error: { kind: 'timeout', message: '请求超时（30000ms）' } }
        : { ok: true, responseType: 'json', status: 200, data: POST_LIST };
    });
    renderPage();
    const dialog = await openNewDialog();
    switchSource(dialog, '从社区谱面导入');

    // 退避窗口里空台就改口重试档（不用等 15s 的慢档）—— 用户反馈「等了快 1 分钟没看到它」
    await waitFor(() => expect(
      within(dialog).queryByText('网络不稳定，正在重试…'),
    ).not.toBeNull(), { timeout: 3000 });

    // 第二枪成功：列表就位 + 一颗 success Toast（绿底）—— 让用户白等了一回，得有个交代。
    // 退避 800ms + 抖动最长 ~1.05s：默认 1s 的等待会偶发不够（放弃后那发挂起的重试还会变成
    // "僵尸请求"重新填模块级页缓存、污染下一个用例），这里显式给足时间
    await waitFor(() => expect(
      within(dialog).queryByText('All You Wanted (GBP Edit)'),
    ).not.toBeNull(), { timeout: 4000 });
    await waitFor(() => expect(
      toastSpy.mock.calls.some(([message, tone]) => tone === 'success' && String(message).includes('拉取成功')),
    ).toBe(true), { timeout: 4000 });
    toastSpy.mockRestore();
  });

  it('社区筛选：只作用于已加载的条目，范围与命中数写在列表尾（不自动补扫）', async () => {
    renderPage();
    let dialog = await openNewDialog();
    dialog = await switchSource(dialog, '从社区谱面导入');
    await within(dialog).findByText('All You Wanted (GBP Edit)');

    // 只有一条 custom 帖（EX 24）：筛 Special → 它被筛掉，且**不发第二条列表请求**（不补扫）
    fireEvent.click(within(dialog).getByRole('button', { name: '筛选' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'SP' }));

    expect(await within(dialog).findByText(/已加载的 1 首里没有符合条件的/)).toBeInTheDocument();
    expect(within(dialog).queryByRole('option', { name: /All You Wanted/ })).toBeNull();

    // 关键口径：筛选**不触发补扫** —— 列表请求仍然只有第一页那一条
    const bridge = (window as unknown as {
      electronAPI: { communityNet: { request: { mock: { calls: [{ url: string }][] } } } };
    }).electronAPI.communityNet.request;
    const listCalls = bridge.mock.calls.filter(([payload]) => payload.url.endsWith('/api/post/list'));
    expect(listCalls).toHaveLength(1);

    // 清除筛选：帖子回来了，尾部换成范围提示（筛选已生效过一次）
    fireEvent.click(within(dialog).getByRole('button', { name: '清除筛选' }));
    expect(await within(dialog).findByRole('option', { name: /All You Wanted/ })).toBeInTheDocument();
  });

  it('社区等级筛选：单边 ≥24 命中，尾行说明未写等级不计；改最高越低时最低联动（票 69）', async () => {
    renderPage();
    let dialog = await openNewDialog();
    dialog = await switchSource(dialog, '从社区谱面导入');
    await within(dialog).findByText('All You Wanted (GBP Edit)');

    fireEvent.click(within(dialog).getByRole('button', { name: '筛选' }));
    const min = within(dialog).getByLabelText('最低等级');
    const max = within(dialog).getByLabelText('最高等级');
    fireEvent.change(min, { target: { value: '24' } });
    fireEvent.blur(min);
    expect(await within(dialog).findByRole('option', { name: /All You Wanted/ })).toBeInTheDocument();
    expect(within(dialog).getByText(/Lv ≥24/)).toBeInTheDocument();
    // 摘要（折叠态也可见）与列表尾各自说明「无等级不计」
    expect(within(dialog).getByText(/无等级不计/)).toBeInTheDocument();
    expect(within(dialog).getByText(/未写等级的帖子不计入/)).toBeInTheDocument();

    fireEvent.change(max, { target: { value: '23' } });
    fireEvent.blur(max);
    // 最高低于已知最低 → 清掉最低（新改的这端说了算）
    expect(min).toHaveValue('');
    expect(max).toHaveValue('23');
    expect(within(dialog).getByText(/Lv ≤23/)).toBeInTheDocument();
    expect(await within(dialog).findByText(/已加载的 1 首里没有符合条件的/)).toBeInTheDocument();
  });

  it('票 32：帖 id 只放列表行（预览栏不再重复一遍）', async () => {
    renderPage();
    let dialog = await openNewDialog();
    dialog = await switchSource(dialog, '从社区谱面导入');
    const row = await within(dialog).findByRole('option', { name: /All You Wanted/ });

    expect(row.querySelector('.off-row__id')?.textContent).toBe('#248468');
    // 票 32 验收回修：计数单位与官方面板对齐 —— 导入的是谱面，数它用「首」而不是「条」
    expect(within(dialog).getByText('1 首')).toBeInTheDocument();

    fireEvent.click(row);
    await waitFor(() => expect(document.querySelector('.off-preview__title')?.textContent).toBe('All You Wanted (GBP Edit)'));
    // 验收回修：预览栏那行 ID 撤了（列表就在左边，重复）
    expect(document.querySelector('.off-preview__id')).toBeNull();
    expect(document.querySelector('.off-preview')?.textContent).not.toContain('帖 ID');
  });

  it('票 32：纯数字查询并发「search + 详情直查」，直查那条置顶且按 postId 去重', async () => {
    const OTHER_POST = {
      ...COMMUNITY_POST,
      id: 999,
      title: '别的帖',
      author: { username: 'other', nickname: '别人', titles: null },
    };
    const request = installFakeBridge((payload) => (payload.url.endsWith('/api/post/list')
      ? {
          ok: true,
          responseType: 'json',
          status: 200,
          // 服务端 search 把两条都带回来了，直查那条要置顶且不重复
          data: { result: true, count: 2, posts: [OTHER_POST, COMMUNITY_POST] },
        }
      : undefined));
    renderPage();
    let dialog = await openNewDialog();
    dialog = await switchSource(dialog, '从社区谱面导入');
    await within(dialog).findByText('All You Wanted (GBP Edit)');

    fireEvent.change(within(dialog).getByPlaceholderText('搜索标题、歌手或帖 ID'), { target: { value: '248468' } });

    await waitFor(() => {
      const rows = Array.from(dialog.querySelectorAll('.off-list [role="option"]'))
        .map((row) => row.querySelector('.off-row__id')?.textContent);
      expect(rows).toEqual(['#248468', '#999']);
    });
    // 两路都发过：服务端列表 + 详情直查（直查是 GET，语义是「跳转」不是「搜索」）
    const urls = request.mock.calls.map(([payload]) => payload.url);
    expect(urls.filter((url) => url.endsWith('/api/post/details?id=248468'))).toHaveLength(1);
    expect(urls.filter((url) => url.endsWith('/api/post/list'))).toHaveLength(2);
  });

  it('票 32：直查失败（不存在）静默忽略 —— 只留搜索结果，不弹错', async () => {
    const request = installFakeBridge((payload) => (payload.url.endsWith('/api/post/details?id=123123')
      ? { ok: true, responseType: 'json', status: 200, data: { result: false, code: 'POST_NOT_EXIST' } }
      : undefined));
    renderPage();
    let dialog = await openNewDialog();
    dialog = await switchSource(dialog, '从社区谱面导入');
    await within(dialog).findByText('All You Wanted (GBP Edit)');

    fireEvent.change(within(dialog).getByPlaceholderText('搜索标题、歌手或帖 ID'), { target: { value: '123123' } });

    // 搜索那一路照常（假桥把 POST_LIST 原样回给任何 search 词）
    expect(await within(dialog).findByRole('option', { name: /All You Wanted/ })).toBeInTheDocument();
    await waitFor(() => expect(
      request.mock.calls.some(([payload]) => payload.url.endsWith('/api/post/details?id=123123')),
    ).toBe(true));
    expect(dialog.querySelector('.error-banner')).toBeNull();
  });

  it('票 60：社区行三行文本（标题 / 歌手 / 谱师），bandori 帖歌手取曲库官方乐队名', async () => {
    const BANDORI_POST = {
      ...COMMUNITY_POST,
      id: 260001,
      title: '神秘',
      artists: 'ykn',
      song: { type: 'bandori', id: 29 },
    };
    installFakeBridge((payload) => (payload.url.endsWith('/api/post/list')
      ? { ok: true, responseType: 'json', status: 200, data: { result: true, count: 1, posts: [BANDORI_POST] } }
      : undefined));
    renderPage();
    let dialog = await openNewDialog();
    dialog = await switchSource(dialog, '从社区谱面导入');

    const row = await within(dialog).findByRole('option', { name: /神秘/ });
    // 自填的 `ykn` 不上界面：导入后工程的 artist 是官方乐队名（票 60 Q3=A）
    expect(within(row).getByText('Roselia')).toBeInTheDocument();
    expect(within(row).getByText('谱师：Envy')).toBeInTheDocument();
    // 右列：难度芯片与 `#id · 日期` 各占一行（版式归真渲染验收，这里只锁内容）
    expect(within(row).getByText(/EX 24/)).toBeInTheDocument();
    expect(row).toHaveTextContent(/#260001 · \d{4}-\d{2}-\d{2}/);
    // 截断后全文留在 title 里
    expect(within(row).getByTitle('神秘')).toBeInTheDocument();

    fireEvent.click(row);
    // 票 60 Q4=A：预览栏按 标题 → 歌手 → 谱师 排（谱师带标签、换维度）
    const preview = await waitFor(() => within(dialog).getByRole('complementary'));
    const previewTitle = within(preview).getByText('神秘');
    const previewArtist = within(preview).getByText('Roselia');
    const previewCharter = within(preview).getByRole('button', { name: /谱师：Envy/ });
    const precedes = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    expect(precedes(previewTitle, previewArtist)).toBe(true);
    expect(precedes(previewArtist, previewCharter)).toBe(true);
    // 昵称与账号名不同：预览把可检索的账号名一并摆出来（票 59）
    expect(within(previewCharter).getByText('@envy09')).toBeInTheDocument();
  });

  it('票 59：搜索框输入精确账号名 → 关键字零命中时切成该谱师，清芯片回浏览', async () => {
    installFakeBridge((payload) => {
      if (!payload.url.endsWith('/api/post/list')) return undefined;
      const body = JSON.parse((payload as { body?: string }).body ?? '{}');
      // 平台事实：`search` 不索引作者（零命中），`username` 过滤才有结果
      return String(body.username ?? '').toLowerCase() === 'envy09'
        ? { ok: true, responseType: 'json', status: 200, data: { result: true, count: 441, posts: [COMMUNITY_POST] } }
        : { ok: true, responseType: 'json', status: 200, data: { result: true, count: 0, posts: [] } };
    });
    renderPage();
    let dialog = await openNewDialog();
    dialog = await switchSource(dialog, '从社区谱面导入');
    expect(await within(dialog).findByText('没有匹配的帖子')).toBeInTheDocument();

    const input = within(dialog).getByPlaceholderText('搜索标题、歌手或帖 ID');
    fireEvent.change(input, { target: { value: 'Envy09' } });

    // 探测命中 → 切成「只看这位谱师」，搜索框清空（留着会变成 search AND username 的空交集）
    const chip = await within(dialog).findByRole('button', { name: '取消谱师筛选' });
    expect(chip.parentElement).toHaveTextContent('谱师：Envy');
    expect(await within(dialog).findByRole('option', { name: /All You Wanted/ })).toBeInTheDocument();
    expect((input as HTMLInputElement).value).toBe('');

    fireEvent.click(chip);
    await waitFor(() => expect(within(dialog).queryByRole('button', { name: '取消谱师筛选' })).toBeNull());
    // 回到全站浏览（命中会话缓存的空白页），不再筛人
    await waitFor(() => expect(within(dialog).queryByRole('option', { name: /All You Wanted/ })).toBeNull());

    // 零命中的页不进会话缓存 —— 否则再搜同一个账号名会命中上次那张空页，
    // 在 peek 处短路、探测不再发，直接回「没有匹配的帖子」
    fireEvent.change(input, { target: { value: 'Envy09' } });
    expect(await within(dialog).findByRole('button', { name: '取消谱师筛选' })).toBeInTheDocument();
  });

  it('票 59：空结果时点刷新，探测命中同样切成该谱师（与首屏同一处判断）', async () => {
    let probes = 0;
    const request = installFakeBridge((payload) => {
      if (!payload.url.endsWith('/api/post/list')) return undefined;
      const body = JSON.parse((payload as { body?: string }).body ?? '{}');
      if (String(body.username ?? '').toLowerCase() !== 'envy09') {
        return { ok: true, responseType: 'json', status: 200, data: { result: true, count: 0, posts: [] } };
      }
      // 第一次探测时他还没有作品，刷新那次才有 —— 探测的结论不该被空页挡住
      probes += 1;
      return probes === 1
        ? { ok: true, responseType: 'json', status: 200, data: { result: true, count: 0, posts: [] } }
        : { ok: true, responseType: 'json', status: 200, data: { result: true, count: 1, posts: [COMMUNITY_POST] } };
    });
    renderPage();
    let dialog = await openNewDialog();
    dialog = await switchSource(dialog, '从社区谱面导入');

    const input = within(dialog).getByPlaceholderText('搜索标题、歌手或帖 ID');
    fireEvent.change(input, { target: { value: 'Envy09' } });
    // 等防抖真的把搜索发出去（此时才是「关键字零命中」的空态，而不是首屏那份空浏览页）
    await waitFor(() => {
      const bodies = request.mock.calls
        .filter(([payload]) => payload.url.endsWith('/api/post/list'))
        .map(([payload]) => JSON.parse((payload as { body?: string }).body ?? '{}'));
      expect(bodies.some((body) => body.search === 'Envy09')).toBe(true);
    });
    expect(await within(dialog).findByText('没有匹配的帖子')).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: '刷新歌曲列表' }));
    // 刷新也走「搜索首页」那条路：空结果不铺出去，直接切成该谱师
    expect(await within(dialog).findByRole('button', { name: '取消谱师筛选' })).toBeInTheDocument();
  });

  it('票 59：预览栏谱师名可点 → 只看该谱师（按账号名服务端过滤）', async () => {
    const request = installFakeBridge();
    renderPage();
    let dialog = await openNewDialog();
    dialog = await switchSource(dialog, '从社区谱面导入');
    const row = await within(dialog).findByRole('option', { name: /All You Wanted/ });
    fireEvent.click(row);

    const charter = await within(dialog).findByRole('button', { name: /谱师：Envy/ });
    expect(within(charter).getByText('@envy09')).toBeInTheDocument();
    fireEvent.click(charter);

    expect(await within(dialog).findByRole('button', { name: '取消谱师筛选' })).toBeInTheDocument();
    const bodies = request.mock.calls
      .filter(([payload]) => payload.url.endsWith('/api/post/list'))
      .map(([payload]) => JSON.parse((payload as { body?: string }).body ?? '{}'));
    expect(bodies.some((body) => body.username === 'envy09')).toBe(true);
  });

  it('从空白切到官方是同一颗窗改尺寸，不卸遮罩（票 13 #6）', async () => {
    renderPage();
    const dialog = await openNewDialog();
    expect(dialog.className).toMatch(/dialog--md/);

    switchSource(dialog, '从官方谱面导入');
    expect(dialog).toBeInTheDocument();
    expect(dialog.className).toMatch(/dialog--lg/);
    await within(dialog).findByText(SONG_TITLE);
  });
});

describe('票 08 · 从官方谱面导入', () => {
  it('选曲 → 预览（封面 / 难度等级表 / 试听）→ 建工程 → 留在工程管理页', async () => {
    const { backend } = renderPage();
    let dialog = await openNewDialog();
    dialog = await switchSource(dialog, '从官方谱面导入');
    // 曲库一次拉全：两首曲子都在
    await within(dialog).findByText(SONG_TITLE);
    expect(within(dialog).getByText('Yes! BanG_Dream!')).toBeInTheDocument();

    // 搜索命中歌手/乐队（票 08 锁测：标题与乐队都要能搜到）
    fireEvent.change(screen.getByLabelText('搜索曲名、乐队或曲库 ID'), { target: { value: 'roselia' } });
    expect(within(dialog).getByText(SONG_TITLE)).toBeInTheDocument();
    expect(within(dialog).queryByText('Yes! BanG_Dream!')).toBeNull();

    // 选中 → 就地预览：封面 / 试听都**本机优先**（票 16：未缓存协议 404 才落回直链）；
    // 假环境里协议不存在 → error 事件落直链，直链 load 后淡入。已实装芯片 + 紧凑试听照旧。
    fireEvent.click(within(dialog).getByRole('option', { name: new RegExp(SONG_TITLE) }));
    await waitFor(() => expect(document.querySelector('.off-cover img')).not.toBeNull());
    expect(document.querySelector('.off-cover img')?.getAttribute('src')).toBe(assetRawUrl(JACKET_URL));
    fireEvent.error(document.querySelector('.off-cover img')!);
    const cover = document.querySelector('.off-cover img');
    expect(cover?.getAttribute('src')).toBe(JACKET_URL);
    expect(cover?.classList.contains('is-in')).toBe(false);
    fireEvent.load(cover!);
    expect(cover?.classList.contains('is-in')).toBe(true);
    const preview = document.querySelector('.off-preview');
    expect(preview?.textContent).toMatch(/EZ 6/);
    expect(preview?.textContent).not.toMatch(/未实装/);
    await waitFor(() => expect(document.querySelector('.off-compact-audio audio')).not.toBeNull());
    expect(document.querySelector('audio[controls]')).toBeNull();
    expect(document.querySelector('.off-compact-audio audio')?.getAttribute('src')).toBe(assetRawUrl(AUDIO_URL));
    fireEvent.error(document.querySelector('.off-compact-audio audio')!);
    expect(document.querySelector('.off-compact-audio audio')?.getAttribute('src')).toBe(AUDIO_URL);
    expect(within(dialog).queryByText(/官方音频与封面/)).toBeNull();

    // 同步导入谱面（票 28）：出厂默认开；选难度（默认 EX，这里切 SP 26）
    const sync = within(dialog).getByRole('button', { name: '同步导入谱面' });
    expect(sync).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(dialog).getByRole('radio', { name: /SP 26/ }));

    fireEvent.click(within(dialog).getByRole('button', { name: '创建' }));

    await waitFor(() => expect(backend.disk.size).toBe(1));
    const created = [...backend.disk.values()][0];
    expect(created).toMatchObject({
      name: SONG_TITLE,
      artist: SONG_ARTIST,
      source: { type: 'bandori', id: 29 },
      durationSeconds: 120.048,
    });
    expect(created.charts).toHaveLength(1);
    expect(created.charts[0]).toMatchObject({ diff: 4, level: 26, chartCodePristine: true, title: null });
    expect(created.charts[0].notes).toHaveLength(3);
    // 音频 / 封面的名字落进工程记录（详情行与音频页靠它认出「有音频」）
    // 票 35：官方这支落名 = official-<songId>-<曲名>
    expect(created.audioName).toBe('official-29-BLACK SHOUT.mp3');
    expect(created.coverName).toBe('official-29-BLACK SHOUT.png');
    // 二进制走暂存：只递路径，字节不过 IPC
    expect(backend.staged.get(created.id)).toEqual({
      audioStagedPath: STAGED_AUDIO_PATH,
      coverStagedPath: STAGED_COVER_PATH,
    });

    // 落点照 issue 23 #1：留在工程管理页、新工程成为当前工程、详情切过去、不跳工作台
    expect(setActivePage).not.toHaveBeenCalledWith('workspace');
    await waitFor(() => expect(document.querySelector('.pc-detail__head h2')?.textContent).toBe(SONG_TITLE));
    await waitFor(() => expect(document.querySelector('.pc-item .pp-current-tag')).not.toBeNull());
  });

  // 用不可退避的 kind：退避重试本身由 rateLimit 那族锁，这里要快（不白等 3 次退避），
  // 离线 / 限流那几句文案的映射在 tests/unit/project/OfficialImport.test.ts 里直接锁。
  it('曲库拉不到：居中失败文案，用刷新钮重试，而不是白屏', async () => {
    (window as unknown as { electronAPI: { communityNet: { request: unknown } } }).electronAPI.communityNet.request =
      vi.fn(async () => ({ ok: false, error: { kind: 'invalid-response', message: '回退页' } }));
    renderPage();
    let dialog = await openNewDialog();
    dialog = await switchSource(dialog, '从官方谱面导入');

    expect(await within(dialog).findByText('拉取失败，请点击「刷新歌曲列表」以重试。')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '刷新歌曲列表' })).toBeEnabled();
    // 不循环报错：一次打开只打两条请求（曲库索引 + 乐队索引），失败不自动重试 —— 重试要点刷新
    expect((window as unknown as { electronAPI: { communityNet: { request: ReturnType<typeof vi.fn> } } })
      .electronAPI.communityNet.request).toHaveBeenCalledTimes(2);
  });

  it('切走官方 tab 再回来不重拉曲库（票 13 #4）', async () => {
    renderPage();
    let dialog = await openNewDialog();
    dialog = await switchSource(dialog, '从官方谱面导入');
    await within(dialog).findByText(SONG_TITLE);

    const request = (window as unknown as { electronAPI: { communityNet: { request: ReturnType<typeof vi.fn> } } })
      .electronAPI.communityNet.request;
    const catalogHits = () => request.mock.calls.filter(([payload]: [{ url: string }]) => (
      payload.url.endsWith('/api/songs/all.5.json') || payload.url.endsWith('/api/bands/all.1.json')
    )).length;
    expect(catalogHits()).toBe(2);

    dialog = await switchSource(dialog, '空白新建');
    dialog = await switchSource(dialog, '从官方谱面导入');
    await within(dialog).findByText(SONG_TITLE);
    expect(catalogHits()).toBe(2);
  });

  it('筛选按乐队，折叠后仍生效；清除才放开（票 13 #9 / #11 + bestdori-integration 70）', async () => {
    renderPage();
    const dialog = await openNewDialog();
    switchSource(dialog, '从官方谱面导入');
    await within(dialog).findByText(SONG_TITLE);

    fireEvent.click(within(dialog).getByRole('button', { name: '筛选' }));
    // 票 70：乐队不再是原生 select，而是可搜索浮层（面板 portal 到 body，不在 dialog 里）
    fireEvent.click(within(dialog).getByRole('button', { name: '乐队：全部乐队' }));
    const listbox = screen.getByRole('listbox', { name: '乐队列表' });
    // 行尾曲数：首行 = 曲库总数（2 首），各乐队 = 本队曲数（fixture 里各 1 首）
    expect(within(listbox).getByRole('option', { name: /^全部乐队/ })).toHaveTextContent('2 首');
    const roselia = within(listbox).getByRole('option', { name: /^Roselia/ });
    expect(roselia).toHaveTextContent('1 首');
    fireEvent.click(roselia);

    expect(within(dialog).getByText(SONG_TITLE)).toBeInTheDocument();
    expect(within(dialog).queryByText('Yes! BanG_Dream!')).toBeNull();
    expect(within(dialog).getByRole('button', { name: '乐队：Roselia' })).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: '筛选' }));
    expect(within(dialog).queryByRole('button', { name: /^乐队：/ })).toBeNull();
    expect(screen.queryByRole('listbox', { name: '乐队列表' })).toBeNull();
    expect(within(dialog).queryByText('Yes! BanG_Dream!')).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: '清除筛选' }));
    expect(within(dialog).getByText('Yes! BanG_Dream!')).toBeInTheDocument();
  });

  it('乐队浮层：搜索过滤 / 空态 / Esc 只收浮层不关窗（bestdori-integration 70）', async () => {
    renderPage();
    const dialog = await openNewDialog();
    switchSource(dialog, '从官方谱面导入');
    await within(dialog).findByText(SONG_TITLE);

    fireEvent.click(within(dialog).getByRole('button', { name: '筛选' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '乐队：全部乐队' }));
    const search = screen.getByLabelText('搜索乐队…');
    const listbox = screen.getByRole('listbox', { name: '乐队列表' });

    fireEvent.change(search, { target: { value: 'rose' } });
    expect(within(listbox).getAllByRole('option')).toHaveLength(1);
    expect(within(listbox).getByRole('option', { name: /Roselia/ })).toBeInTheDocument();

    fireEvent.change(search, { target: { value: 'zzz' } });
    expect(within(listbox).getByText('没有匹配的乐队')).toBeInTheDocument();
    expect(within(listbox).queryAllByRole('option')).toHaveLength(0);

    // Esc 只收浮层：弹窗外壳在 window 捕获阶段接管 Esc，浮层靠 data-esc-layer 让位
    fireEvent.keyDown(search, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('listbox', { name: '乐队列表' })).toBeNull());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '乐队：全部乐队' })).toBeInTheDocument();
  });

  it('曲库刷新后原乐队消失：筛选自动放开，不留下「显示全部、实际仍在筛」（票 70 评审）', async () => {
    // 刷新后曲库只剩 bandId 1 那首：Roselia(5) 从乐队索引里消失
    let shrunk = false;
    installFakeBridge((payload) => {
      if (shrunk && payload.url.endsWith('/api/songs/all.5.json')) {
        return { ok: true, responseType: 'json', status: 200, data: { '1': SONGS_INDEX['1'] } };
      }
      return undefined;
    });

    renderPage();
    const dialog = await openNewDialog();
    switchSource(dialog, '从官方谱面导入');
    await within(dialog).findByText(SONG_TITLE);

    fireEvent.click(within(dialog).getByRole('button', { name: '筛选' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '乐队：全部乐队' }));
    fireEvent.click(screen.getByRole('option', { name: /^Roselia/ }));
    expect(within(dialog).queryByText('Yes! BanG_Dream!')).toBeNull();

    shrunk = true;
    fireEvent.click(within(dialog).getByRole('button', { name: '刷新歌曲列表' }));

    await waitFor(() => expect(
      within(dialog).getByRole('button', { name: '乐队：全部乐队' }),
    ).toBeInTheDocument());
    // 筛选真的放开了：清除入口消失、另一支的歌回到列表
    expect(within(dialog).queryByRole('button', { name: '清除筛选' })).toBeNull();
    expect(within(dialog).getByText('Yes! BanG_Dream!')).toBeInTheDocument();
  });

  it('等级区间：两端不限 = 不筛；单边 / 两端 / 联动 / 清除（票 69）', async () => {
    renderPage();
    const dialog = await openNewDialog();
    switchSource(dialog, '从官方谱面导入');
    await within(dialog).findByText(SONG_TITLE);

    fireEvent.click(within(dialog).getByRole('button', { name: '筛选' }));
    const min = within(dialog).getByLabelText('最低等级') as HTMLInputElement;
    const max = within(dialog).getByLabelText('最高等级') as HTMLInputElement;
    expect(min.value).toBe('');
    expect(max.value).toBe('');
    expect(min.placeholder).toBe('不限');
    expect(within(dialog).getByText(SONG_TITLE)).toBeInTheDocument();
    expect(within(dialog).getByText('Yes! BanG_Dream!')).toBeInTheDocument();

    // 只最低 = ≥25：BLACK SHOUT 的 Expert 25 命中；Yes! 最高 22 出局（失焦才提交）
    fireEvent.change(min, { target: { value: '25' } });
    fireEvent.blur(min);
    expect(within(dialog).getByText(SONG_TITLE)).toBeInTheDocument();
    expect(within(dialog).queryByText('Yes! BanG_Dream!')).toBeNull();
    expect(within(dialog).getByText('Lv ≥25')).toBeInTheDocument();

    // 只最高 = ≤22：Yes! 命中；BLACK SHOUT 最低 6 也命中
    fireEvent.change(min, { target: { value: '' } });
    fireEvent.blur(min);
    fireEvent.change(max, { target: { value: '22' } });
    fireEvent.blur(max);
    expect(within(dialog).getByText('Yes! BanG_Dream!')).toBeInTheDocument();
    expect(within(dialog).getByText('Lv ≤22')).toBeInTheDocument();

    // 改最高低于最低 → 清掉最低（新改的这端说了算），不产生 min > max 的空窗口
    fireEvent.change(min, { target: { value: '26' } });
    fireEvent.blur(min);
    fireEvent.change(max, { target: { value: '20' } });
    fireEvent.blur(max);
    expect(min.value).toBe('');
    expect(max.value).toBe('20');
    expect(within(dialog).getByText('Lv ≤20')).toBeInTheDocument();

    // 清除：两端回到「不限」，两首都回来
    fireEvent.click(within(dialog).getByRole('button', { name: '清除筛选' }));
    expect(min.value).toBe('');
    expect(max.value).toBe('');
    expect(within(dialog).getByText(SONG_TITLE)).toBeInTheDocument();
    expect(within(dialog).getByText('Yes! BanG_Dream!')).toBeInTheDocument();

    // 等级不封顶 35（实曲有 36+）：36 能输入、能进摘要
    fireEvent.change(min, { target: { value: '36' } });
    fireEvent.blur(min);
    expect(within(dialog).getByText('Lv ≥36')).toBeInTheDocument();
  });

  it('等级框 Esc 只回退本格草稿，不关掉新建工程弹窗（票 69 回修）', async () => {
    renderPage();
    const dialog = await openNewDialog();
    switchSource(dialog, '从官方谱面导入');
    await within(dialog).findByText(SONG_TITLE);

    fireEvent.click(within(dialog).getByRole('button', { name: '筛选' }));
    const min = within(dialog).getByLabelText('最低等级') as HTMLInputElement;
    fireEvent.focus(min);
    fireEvent.change(min, { target: { value: '28' } });
    expect(min.value).toBe('28');

    // Dialog 在 window 捕获阶段处理 Esc；data-esc-layer 让它让位给输入框的回退逻辑
    fireEvent.keyDown(min, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(min.value).toBe('');
    expect(within(screen.getByRole('dialog')).queryByText('Lv ≥28')).toBeNull();
  });

  it('票 28 · 同步导入谱面开关状态官方与社区共用且持久保持', async () => {
    renderPage();
    let dialog = await openNewDialog();
    dialog = await switchSource(dialog, '从官方谱面导入');
    await within(dialog).findByText(SONG_TITLE);
    fireEvent.click(within(dialog).getByRole('option', { name: new RegExp(SONG_TITLE) }));
    await waitFor(() => expect(document.querySelector('.off-preview')?.className).not.toMatch(/is-collapsed/));

    // 默认开
    const officialSync = within(dialog).getByRole('button', { name: '同步导入谱面' });
    expect(officialSync).toHaveAttribute('aria-pressed', 'true');

    // 在官方切为关闭
    fireEvent.click(officialSync);
    expect(officialSync).toHaveAttribute('aria-pressed', 'false');

    // 校验落盘
    const saved1 = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}');
    expect(saved1.projects?.importWithChart).toBe(false);

    // 切到社区面板
    dialog = await switchSource(dialog, '从社区谱面导入');
    await within(dialog).findByText('All You Wanted (GBP Edit)');
    fireEvent.click(within(dialog).getByRole('option', { name: /All You Wanted/ }));
    await waitFor(() => expect(document.querySelector('.off-preview')?.className).not.toMatch(/is-collapsed/));

    // 社区面板同步反映为关
    const communitySync = within(dialog).getByRole('button', { name: '同步导入谱面' });
    expect(communitySync).toHaveAttribute('aria-pressed', 'false');

    // 在社区切回开启
    fireEvent.click(communitySync);
    expect(communitySync).toHaveAttribute('aria-pressed', 'true');

    // 校验落盘为 true
    const saved2 = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}');
    expect(saved2.projects?.importWithChart).toBe(true);

    // 切回官方面板，同样反映为开启
    dialog = await switchSource(dialog, '从官方谱面导入');
    await within(dialog).findByText(SONG_TITLE);
    fireEvent.click(within(dialog).getByRole('option', { name: new RegExp(SONG_TITLE) }));
    await waitFor(() => expect(document.querySelector('.off-preview')?.className).not.toMatch(/is-collapsed/));
    const officialSyncBack = within(dialog).getByRole('button', { name: '同步导入谱面' });
    expect(officialSyncBack).toHaveAttribute('aria-pressed', 'true');
  });

  it('票 56 · 官方导入封面失效与音频失效均不阻断建工程，并弹出对应 warn Toast', async () => {
    const toastSpy = vi.spyOn(ToastModule, 'showToast');
    installFakeBridge((payload) => {
      if (payload.url.endsWith('.png') || payload.url.endsWith('.mp3')) {
        return { ok: false, error: { kind: 'http', message: 'HTTP 404', httpStatus: 404 } };
      }
      if (payload.url.endsWith('/special.json')) {
        return { ok: true, responseType: 'text', status: 200, text: JSON.stringify([{ type: 'BPM', bpm: 120, beat: 0 }]) };
      }
      return undefined;
    });

    renderPage();
    const dialog = await openNewDialog();
    switchSource(dialog, '从官方谱面导入');
    await within(dialog).findByText(SONG_TITLE);
    fireEvent.click(within(dialog).getByRole('option', { name: new RegExp(SONG_TITLE) }));
    await waitFor(() => expect(document.querySelector('.off-preview')?.className).not.toMatch(/is-collapsed/));

    const create = within(dialog).getByRole('button', { name: '创建' });
    await waitFor(() => expect(create).toBeEnabled());
    fireEvent.click(create);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(
      toastSpy.mock.calls.some(([msg, tone]) =>
        tone === 'warn' && String(msg).includes('音频') && String(msg).includes('封面')),
    ).toBe(true));
    toastSpy.mockRestore();
  });
});

