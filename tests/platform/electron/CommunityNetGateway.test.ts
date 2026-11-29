// 票 07 + 14：主进程网关的行为 —— 主机白名单、单飞 + 最小间隔、单次超时、响应校验、
// 二进制落素材缓存、素材缓存命中（json / text / binary）、Cookie 附着。
// 全部走注入的假出口 / 假时钟 / 真临时目录，不碰网络。
import { existsSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAssetCache } from '@/electron/assets/assetCache.cjs';
import { createCookieJar } from '@/electron/community/communityCookies.cjs';
import {
  ALLOWED_HOSTS,
  ASSET_CONCURRENCY,
  ASSET_MIN_REQUEST_INTERVAL_MS,
  CACHE_FRESH_MS,
  FALLBACK_FRESH_MS,
  IMAGE_FAILURE_TTL_MS,
  MAX_UPLOAD_FILE_BYTES,
  MIN_REQUEST_INTERVAL_MS,
  createCommunityGateway,
} from '@/electron/community/communityNet.cjs';
import { tmpDir } from '@/tests/support/fs';

type FetchCall = { url: string; init: any };

/** 假出口：记录每次调用（url + init），按脚本回响应 */
function fakeFetch(handler: (call: FetchCall) => unknown) {
  const calls: FetchCall[] = [];
  const impl = async (url: string, init: any) => {
    calls.push({ url, init });
    return handler({ url, init });
  };
  return { impl, calls };
}

/** 假响应：只实现网关用到的那几个面（status / headers / text / arrayBuffer） */
function response(options: {
  status?: number;
  body?: unknown;
  raw?: string;
  bytes?: number[];
  contentType?: string;
  setCookie?: string[];
} = {}) {
  const body = options.body;
  return {
    status: options.status ?? 200,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? options.contentType ?? null : null,
      getSetCookie: () => options.setCookie ?? [],
    },
    text: async () => options.raw ?? JSON.stringify(body),
    arrayBuffer: async () => new Uint8Array(options.bytes ?? [1, 2, 3]).buffer,
  };
}

/** 假时钟：now 只在 sleep / 显式推进时前进 */
function fakeClock(start = 0) {
  let time = start;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => time,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      time += ms;
    },
    advance: (ms: number) => {
      time += ms;
    },
  };
}

/** 假定时器：只收集回调，由用例决定何时超时 */
function fakeTimers() {
  const scheduled: { fn: () => void; ms: number }[] = [];
  return {
    scheduled,
    timers: {
      setTimeout: (fn: () => void, ms: number) => {
        scheduled.push({ fn, ms });
        return scheduled.length;
      },
      clearTimeout: () => undefined,
    },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** 事件流水里有没有「两条同时在飞」：出现连续两个 start 就是重叠了 */
function hasOverlap(events: string[]): boolean {
  let inFlight = 0;
  for (const event of events) {
    if (event.startsWith('start:')) {
      inFlight += 1;
      if (inFlight > 1) return true;
    } else {
      inFlight -= 1;
    }
  }
  return false;
}

/** 网关 + 假出口；给了 dir 才带素材缓存（不带的用例只测网络语义） */
function gatewayWith(
  handler: (call: FetchCall) => unknown,
  extra: { dir?: string; cookieJar?: unknown } = {},
) {
  const fetch = fakeFetch(handler);
  const clock = fakeClock();
  const assetCache = extra.dir == null ? null : createAssetCache({ dir: extra.dir, now: clock.now });
  const gateway = createCommunityGateway({
    fetchImpl: fetch.impl,
    assetCache,
    cookieJar: extra.cookieJar,
    now: clock.now,
    sleep: clock.sleep,
  });
  return { gateway, fetch, clock, assetCache };
}

/** 临时素材缓存目录（跑完即删） */
async function withTmpCache<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = tmpDir('aao-gateway-cache-');
  try {
    return await run(dir);
  } finally {
    await new Promise((r) => setTimeout(r, 30));
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows 偶发文件锁延迟释放，忽略临时目录清理异常
    }
  }
}

const LIST_URL = 'https://bestdori.com/api/post/list';

describe('票 07 · 主机白名单（主进程兜底，不信 renderer）', () => {
  it('白名单只有这一个主机', () => {
    expect(ALLOWED_HOSTS).toEqual(['bestdori.com']);
  });

  it('越界主机 / 后缀伪装 / 非 https / 脏 url 一律在发请求之前拒掉', async () => {
    const { gateway, fetch } = gatewayWith(() => response({ body: { result: true } }));

    const bad = [
      'https://evil.com/api/post/list',
      'https://bestdori.com.evil.com/api/post/list',
      'http://bestdori.com/api/post/list',
      '不是地址',
      '',
    ];
    for (const url of bad) {
      const result = await gateway.request({ url });
      expect(result, url).toMatchObject({ ok: false, error: { kind: 'request-rejected' } });
    }
    expect(await gateway.request({})).toMatchObject({ ok: false, error: { kind: 'request-rejected' } });
    expect(fetch.calls).toHaveLength(0);
  });

  it('renderer 不得自带凭据头（cookie / host / content-length）', async () => {
    const { gateway, fetch } = gatewayWith(() => response({ body: { result: true } }));

    const result = await gateway.request({ url: LIST_URL, headers: { Cookie: 'token=stolen' } });
    expect(result).toMatchObject({ ok: false, error: { kind: 'request-rejected' } });
    expect(fetch.calls).toHaveLength(0);
  });

  it('方法与载荷也校验：PATCH / GET 带 body / 非字符串 body 都拒', async () => {
    const { gateway, fetch } = gatewayWith(() => response({ body: { result: true } }));
    expect(await gateway.request({ url: LIST_URL, method: 'PATCH' })).toMatchObject({
      ok: false,
      error: { kind: 'request-rejected' },
    });
    expect(await gateway.request({ url: LIST_URL, body: '{}' })).toMatchObject({
      ok: false,
      error: { kind: 'request-rejected' },
    });
    expect(await gateway.request({ url: LIST_URL, method: 'POST', body: { a: 1 } })).toMatchObject({
      ok: false,
      error: { kind: 'request-rejected' },
    });
    expect(fetch.calls).toHaveLength(0);
  });
});

describe('票 07 · 低速率（单飞 + 最小间隔）', () => {
  it('同一时刻只有一个请求在飞，且两次开始之间隔够最小间隔', async () => {
    const clock = fakeClock();
    const starts: number[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const gateway = createCommunityGateway({
      minIntervalMs: MIN_REQUEST_INTERVAL_MS,
      now: clock.now,
      sleep: clock.sleep,
      fetchImpl: async () => {
        starts.push(clock.now());
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        return response({ body: { result: true } });
      },
    });

    await Promise.all([
      gateway.request({ url: `${LIST_URL}?a` }),
      gateway.request({ url: `${LIST_URL}?b` }),
      gateway.request({ url: `${LIST_URL}?c` }),
    ]);

    expect(starts).toEqual([0, MIN_REQUEST_INTERVAL_MS, MIN_REQUEST_INTERVAL_MS * 2]);
    expect(maxInFlight).toBe(1);
    expect(clock.sleeps).toEqual([MIN_REQUEST_INTERVAL_MS, MIN_REQUEST_INTERVAL_MS]);
  });

  it('自报 UA 与 Accept：没带就补默认，带了就用调用方的', async () => {
    const { gateway, fetch } = gatewayWith(() => response({ body: { result: true } }));
    await gateway.request({ url: LIST_URL, method: 'POST', body: '{}' });
    expect(fetch.calls[0].init.headers['user-agent']).toContain('low-rate');
    expect(fetch.calls[0].init.headers.accept).toBe('application/json');

    await gateway.request({ url: LIST_URL, headers: { 'user-agent': 'my-agent/2.0', accept: '*/*' } });
    expect(fetch.calls[1].init.headers['user-agent']).toBe('my-agent/2.0');
    expect(fetch.calls[1].init.headers.accept).toBe('*/*');
  });
});

/** 票 11 · multipart 上传：字节不过 IPC 的正面 —— renderer 递路径，网关读文件拼体 */
describe('票 11 · multipart 上传（renderer 递路径，网关读文件拼体）', () => {
  /** 带 uploadRoots 的网关（工程目录；真实注入见 main.cjs） */
  function uploadGateway(handler: (call: FetchCall) => unknown, root: string) {
    const fetch = fakeFetch(handler);
    const gateway = createCommunityGateway({
      fetchImpl: fetch.impl,
      uploadRoots: () => [root],
      now: () => 0,
      sleep: async () => undefined,
    });
    return { gateway, fetch };
  }

  /** 从 multipart 体里把「文件段」抠出来（boundary 由网关算，按 content-type 拆） */
  function filePartOf(init: any): { disposition: string; contentType: string; bytes: Buffer } {
    const contentType = init.headers['content-type'] as string;
    const boundary = contentType.match(/boundary=(.+)$/)?.[1];
    expect(boundary, 'content-type 必须带 boundary').toBeTruthy();
    const body = Buffer.from(init.body);
    const head = `--${boundary}\r\n`;
    const start = body.indexOf(head);
    expect(start, '体里必须有分节').toBe(0);
    const metaEnd = body.indexOf('\r\n\r\n');
    const meta = body.subarray(start + head.length, metaEnd).toString('utf8');
    const bytesStart = metaEnd + 4;
    const bytesEnd = body.indexOf(`\r\n--${boundary}--\r\n`);
    expect(bytesEnd, '体尾必须收边界').toBeGreaterThan(bytesStart);
    const disposition = meta.split('\r\n').find((line) => line.startsWith('Content-Disposition')) ?? '';
    const type = meta.split('\r\n').find((line) => line.startsWith('Content-Type')) ?? '';
    return { disposition, contentType: type.replace('Content-Type: ', ''), bytes: body.subarray(bytesStart, bytesEnd) };
  }

  it('读文件拼 multipart：字段名 / 文件名 / content-type 都对，字节原样进体', async () => {
    const dir = tmpDir('aao-upload-');
    try {
      const file = join(dir, 'audio.bin');
      writeFileSync(file, 'RIFFfake-audio-bytes');
      const { gateway, fetch } = uploadGateway(() => response({ body: { hash: 'abc' } }), dir);

      const result = await gateway.request({
        url: 'https://bestdori.com/api/upload',
        method: 'POST',
        responseType: 'json',
        multipart: { field: 'file', filePath: file, fileName: 'official-413- excite.mp3' },
      });

      expect(result).toMatchObject({ ok: true, responseType: 'json', data: { hash: 'abc' } });
      expect(fetch.calls).toHaveLength(1);
      const part = filePartOf(fetch.calls[0].init);
      expect(part.disposition).toBe('Content-Disposition: form-data; name="file"; filename="official-413- excite.mp3"');
      // 文件名按扩展名猜类型；给了 contentType 就用调用方的
      expect(part.contentType).toBe('audio/mpeg');
      expect(part.bytes.toString('utf8')).toBe('RIFFfake-audio-bytes');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('许可目录之外 / 没注入 uploadRoots / 文件不存在：发起之前就拒，零 fetch', async () => {
    const dir = tmpDir('aao-upload-');
    const outside = tmpDir('aao-upload-out-');
    try {
      const inside = join(dir, 'cover.bin');
      writeFileSync(inside, 'png-bytes');
      const outsideFile = join(outside, 'cover.bin');
      writeFileSync(outsideFile, 'png-bytes');

      const { gateway, fetch } = uploadGateway(() => response({ body: {} }), dir);
      // 目录外
      expect(await gateway.request({
        url: 'https://bestdori.com/api/upload', method: 'POST',
        multipart: { field: 'file', filePath: outsideFile },
      })).toMatchObject({ ok: false, error: { kind: 'request-rejected' } });
      // 不存在
      expect(await gateway.request({
        url: 'https://bestdori.com/api/upload', method: 'POST',
        multipart: { field: 'file', filePath: join(dir, 'gone.bin') },
      })).toMatchObject({ ok: false, error: { kind: 'request-rejected' } });
      expect(fetch.calls).toHaveLength(0);

      // 一个 root 都不注入 = 一个都不许传
      const noRoots = createCommunityGateway({ fetchImpl: async () => response({ body: {} }), now: () => 0, sleep: async () => undefined });
      expect(await noRoots.request({
        url: 'https://bestdori.com/api/upload', method: 'POST',
        multipart: { field: 'file', filePath: inside },
      })).toMatchObject({ ok: false, error: { kind: 'request-rejected' } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('形状不合法一律拒：非 POST / 同带 JSON body / 自带 content-type / 脏字段名 / 超大文件', async () => {
    const dir = tmpDir('aao-upload-');
    try {
      const file = join(dir, 'audio.bin');
      writeFileSync(file, 'bytes');
      const { gateway, fetch } = uploadGateway(() => response({ body: {} }), dir);
      const url = 'https://bestdori.com/api/upload';

      expect(await gateway.request({ url, multipart: { field: 'file', filePath: file } }))
        .toMatchObject({ ok: false, error: { kind: 'request-rejected' } });
      expect(await gateway.request({ url, method: 'POST', body: '{}', multipart: { field: 'file', filePath: file } }))
        .toMatchObject({ ok: false, error: { kind: 'request-rejected' } });
      expect(await gateway.request({ url, method: 'POST', headers: { 'content-type': 'multipart/form-data' }, multipart: { field: 'file', filePath: file } }))
        .toMatchObject({ ok: false, error: { kind: 'request-rejected' } });
      expect(await gateway.request({ url, method: 'POST', multipart: { field: 'fi"le', filePath: file } }))
        .toMatchObject({ ok: false, error: { kind: 'request-rejected' } });
      // 超过防呆上限（稀疏文件：只长个头，不真写字节）
      truncateSync(file, MAX_UPLOAD_FILE_BYTES + 1);
      expect(await gateway.request({ url, method: 'POST', multipart: { field: 'file', filePath: file } }))
        .toMatchObject({ ok: false, error: { kind: 'request-rejected' } });
      expect(fetch.calls).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('文件名里的结构字符被剥（content-disposition 不许被注）', async () => {
    const dir = tmpDir('aao-upload-');
    try {
      const file = join(dir, 'audio.bin');
      writeFileSync(file, 'bytes');
      const { gateway, fetch } = uploadGateway(() => response({ body: { hash: 'x' } }), dir);

      await gateway.request({
        url: 'https://bestdori.com/api/upload', method: 'POST',
        multipart: { field: 'file', filePath: file, fileName: 'a"b;c\\d\r\ne.mp3' },
      });

      const part = filePartOf(fetch.calls[0].init);
      expect(part.disposition).toBe('Content-Disposition: form-data; name="file"; filename="a_b_c_d__e.mp3"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('票 17 · 队列分档：素材档放开并发，API 档不动，且互不阻塞', () => {
  /** 假出口：素材（/assets/）请求被闸门挂住由用例放行；API 请求立刻回 */
  function gatedFetch() {
    const gates: (() => void)[] = [];
    const starts: string[] = [];
    /** start / end 交织的事件流水：判「首尾相接」用，count 判不出来 */
    const events: string[] = [];
    let open = false;
    let inFlight = 0;
    let maxInFlight = 0;
    let stalled: (() => void) | null = null;

    const impl = async (url: string) => {
      starts.push(url);
      events.push(`start:${url}`);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (url.includes('stall')) {
        await new Promise<void>((resolve) => {
          stalled = resolve;
        });
      } else if (url.includes('/assets/')) {
        await new Promise<void>((resolve) => {
          if (open) resolve();
          else gates.push(resolve);
        });
      }
      inFlight -= 1;
      events.push(`end:${url}`);
      return url.includes('/assets/')
        ? response({ bytes: [1, 2], contentType: 'image/png' })
        : response({ body: { result: true } });
    };

    return {
      impl,
      starts,
      events,
      maxInFlight: () => maxInFlight,
      /** 开闸：挂住的与之后来的素材请求都直接放行 */
      openGate: () => {
        open = true;
        for (const resolve of gates.splice(0)) resolve();
      },
      releaseStall: () => stalled?.(),
    };
  }

  /** 网关 + 假出口 + 真临时缓存（素材档要落盘，没缓存会直接 staging-failed） */
  async function withGatedGateway<T>(run: (ctx: ReturnType<typeof gatedFetch> & { gateway: any }) => Promise<T>): Promise<T> {
    return withTmpCache(async (dir) => {
      const clock = fakeClock();
      const fetch = gatedFetch();
      const gateway = createCommunityGateway({
        fetchImpl: fetch.impl,
        assetCache: createAssetCache({ dir, now: clock.now }),
        now: clock.now,
        sleep: clock.sleep,
      });
      return run({ ...fetch, gateway });
    });
  }

  const assetUrl = (name: string) => `https://bestdori.com/assets/jp/musicjacket/${name}-jacket.png`;
  const asset = (name: string) => ({ url: assetUrl(name), responseType: 'binary' as const });

  it('素材档：最多 4 个同时在飞（原来串在 API 后面，只有 1 个）', async () => {
    await withGatedGateway(async (ctx) => {
      const pending = ['a', 'b', 'c', 'd', 'e'].map((name) => ctx.gateway.request(asset(name)));
      for (let i = 0; i < 30 && ctx.starts.length < 4; i += 1) await tick();

      // 4 条链各起一个；第 5 个排在链后面，要等它前面那个回来
      expect(ctx.starts).toHaveLength(4);
      expect(ctx.maxInFlight()).toBe(4);

      ctx.openGate();
      const results = await Promise.all(pending);
      expect(results.every((entry: any) => entry.ok)).toBe(true);
      expect(ctx.starts).toHaveLength(5);
    });
  });

  it('API 档仍是单飞（07 口径不动）', async () => {
    await withGatedGateway(async (ctx) => {
      const pending = [
        ctx.gateway.request({ url: `${LIST_URL}?a` }),
        ctx.gateway.request({ url: `${LIST_URL}?b` }),
      ];
      await Promise.all(pending);

      // 单飞 = 任何时刻只有一条在飞（事件流水里不出现连续两个 start）。
      //
      // 不写「推进 N 轮 tick 时只起了 1 条」，也不写「a 一定排在 b 前面」——
      // 两者都取决于真实磁盘 I/O：request() 进队列前要先 await readCache()（真 fs 读），
      // send() 收尾还要 await storeText()（真 fs 写），落地快慢与 a/b 谁先入队
      // 都随机器 / 磁盘 / 平台变。07 口径的不变量是「不重叠」，不是「起得慢」也不是「按序」。
      expect(hasOverlap(ctx.events)).toBe(false);
      expect(ctx.starts).toHaveLength(2);
      expect(ctx.maxInFlight()).toBe(1);
    });
  });

  it('一张素材卡住不阻塞 API：详情照样先回来（卡死隔离）', async () => {
    await withGatedGateway(async (ctx) => {
      const stalled = ctx.gateway.request(asset('stall'));
      for (let i = 0; i < 4; i += 1) await tick();

      const detail = ctx.gateway.request({ url: `${LIST_URL}?detail` });
      await expect(detail).resolves.toMatchObject({ ok: true, data: { result: true } });

      ctx.releaseStall();
      await expect(stalled).resolves.toMatchObject({ ok: true, responseType: 'binary', byteLength: 2 });
    });
  });

  it('档位是常数（改一处可调）', () => {
    expect(ASSET_CONCURRENCY).toBe(4);
    expect(ASSET_MIN_REQUEST_INTERVAL_MS).toBe(100);
    expect(MIN_REQUEST_INTERVAL_MS).toBe(400);
  });
});

describe('票 07 · 单次超时（重试归 renderer）', () => {
  it('到点即 abort，回 timeout 而不是挂死', async () => {
    const timers = fakeTimers();
    const gateway = createCommunityGateway({
      timers: timers.timers,
      fetchImpl: (_url: string, init: any) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });

    const pending = gateway.request({ url: LIST_URL, timeoutMs: 5000 });
    for (let i = 0; i < 5 && timers.scheduled.length === 0; i += 1) await tick();

    expect(timers.scheduled).toHaveLength(1);
    expect(timers.scheduled[0].ms).toBe(5000);
    timers.scheduled[0].fn();

    await expect(pending).resolves.toMatchObject({ ok: false, error: { kind: 'timeout' } });
  });

  it('连不上 = offline（DNS / 拒绝连接 / 系统离线都走这条）', async () => {
    const gateway = createCommunityGateway({
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      },
    });
    await expect(gateway.request({ url: LIST_URL })).resolves.toMatchObject({
      ok: false,
      error: { kind: 'offline' },
    });
  });
});

describe('票 07 · 响应校验', () => {
  it('2xx + JSON 就是成功', async () => {
    const { gateway } = gatewayWith(() => response({ body: { result: true, count: 3 } }));
    await expect(gateway.request({ url: LIST_URL })).resolves.toEqual({
      ok: true,
      responseType: 'json',
      status: 200,
      data: { result: true, count: 3 },
    });
  });

  it('429 / 5xx / 4xx / 未授权各自归位（429 与 5xx 会被 renderer 重试）', async () => {
    const cases: [{ status?: number; body?: unknown }, string][] = [
      [{ status: 429 }, 'rate-limited'],
      [{ status: 500 }, 'http'],
      [{ status: 404 }, 'http'],
      [{ status: 401 }, 'unauthorized'],
      [{ status: 403 }, 'unauthorized'],
    ];
    for (const [res, kind] of cases) {
      const { gateway } = gatewayWith(() => response(res));
      const result = await gateway.request({ url: LIST_URL });
      expect(result, `HTTP ${res.status}`).toMatchObject({ ok: false, error: { kind, httpStatus: res.status } });
    }
  });

  it('平台业务错误也是 200：按码翻成未授权 / 响应非法，并带上平台码', async () => {
    const cases: [{ result: boolean; code?: string }, string][] = [
      [{ result: false, code: 'LOGIN_REQUIRED' }, 'unauthorized'],
      [{ result: false, code: 'CREDENTIALS_INVALID' }, 'unauthorized'],
      [{ result: false, code: 'USER_INVALID' }, 'unauthorized'],
      [{ result: false, code: 'REQUEST_INVALID' }, 'invalid-response'],
      [{ result: false }, 'invalid-response'],
    ];
    for (const [body, kind] of cases) {
      const { gateway } = gatewayWith(() => response({ body }));
      const result = await gateway.request({ url: LIST_URL });
      expect(result, body.code ?? 'no-code').toMatchObject({
        ok: false,
        error: { kind, httpStatus: 200, platformCode: body.code ?? 'UNKNOWN' },
      });
    }
  });

  it('回退页 / 非 JSON 文本 = 响应非法（不是静默当空数据）', async () => {
    const { gateway } = gatewayWith(() => response({ raw: '<!doctype html><html></html>' }));
    await expect(gateway.request({ url: LIST_URL })).resolves.toMatchObject({
      ok: false,
      error: { kind: 'invalid-response' },
    });
  });

  it('text 形态按原样回文本（社区帖富文本之类的原始体）', async () => {
    const { gateway } = gatewayWith(() => response({ raw: 'hello' }));
    await expect(gateway.request({ url: LIST_URL, responseType: 'text' })).resolves.toEqual({
      ok: true,
      responseType: 'text',
      status: 200,
      text: 'hello',
    });
  });
});

describe('票 14 · 二进制落素材缓存（字节不过 IPC）', () => {
  it('写进缓存目录、回路径与元数据，不回字节', async () => {
    await withTmpCache(async (dir) => {
      const { gateway } = gatewayWith(
        () => response({ bytes: [1, 2, 3, 4], contentType: 'audio/mpeg' }),
        { dir },
      );
      const result = await gateway.request({
        url: 'https://bestdori.com/assets/jp/sound/bgm001_rip/bgm001.mp3',
        responseType: 'binary',
        suggestedName: '../../bgm001.mp3',
      });

      expect(result).toMatchObject({ ok: true, responseType: 'binary', byteLength: 4, contentType: 'audio/mpeg' });
      expect(relative(dir, result.path).startsWith('..')).toBe(false);
      expect(result.path).toContain('bgm001.mp3');
      expect(result.path).not.toContain('..');
      expect(readFileSync(result.path)).toEqual(Buffer.from([1, 2, 3, 4]));
      expect(Object.keys(result).sort()).toEqual(['byteLength', 'contentType', 'ok', 'path', 'responseType', 'status']);
    });
  });

  it('没给建议名也要落一个能认出来的名字', async () => {
    await withTmpCache(async (dir) => {
      const { gateway } = gatewayWith(() => response({ bytes: [9] }), { dir });
      const result = await gateway.request({ url: 'https://bestdori.com/api/upload/file/abc', responseType: 'binary' });
      expect(result.path).toContain('download');
      expect(existsSync(result.path)).toBe(true);
    });
  });

  it('缓存写不进去 = staging-failed（平台没问题，是本机的事）', async () => {
    const dir = tmpDir('aao-community-cache-blocked-');
    const blocker = join(dir, 'file-not-dir');
    writeFileSync(blocker, 'x');
    try {
      const { gateway } = gatewayWith(() => response({ bytes: [1] }), { dir: join(blocker, 'nested') });
      await expect(
        gateway.request({ url: 'https://bestdori.com/api/upload/file/abc', responseType: 'binary' }),
      ).resolves.toMatchObject({ ok: false, error: { kind: 'staging-failed' } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('没配缓存的网关：二进制直说不支持（不静默丢字节）', async () => {
    const { gateway } = gatewayWith(() => response({ bytes: [1] }));
    await expect(
      gateway.request({ url: 'https://bestdori.com/api/upload/file/abc', responseType: 'binary' }),
    ).resolves.toMatchObject({ ok: false, error: { kind: 'staging-failed' } });
  });
});

describe('票 14 · 素材缓存命中：GET 不碰网络', () => {
  const SONGS_URL = 'https://bestdori.com/api/songs/all.5.json';
  const AUDIO_URL = 'https://bestdori.com/assets/jp/sound/bgm029_rip/bgm029.mp3';
  const CHART_URL = 'https://bestdori.com/api/charts/29/expert.json';

  it('json：24h 内再来直接就回，一条请求都不发', async () => {
    await withTmpCache(async (dir) => {
      const { gateway, fetch } = gatewayWith(() => response({ body: { result: true, n: 1 } }), { dir });
      for (let i = 0; i < 3; i += 1) {
        await expect(gateway.request({ url: SONGS_URL })).resolves.toMatchObject({ ok: true, data: { n: 1 } });
      }
      expect(fetch.calls).toHaveLength(1);
    });
  });

  it('json：过期先回旧的，后台补一枪（补完就用新的）', async () => {
    await withTmpCache(async (dir) => {
      let version = 1;
      const { gateway, fetch, clock, assetCache } = gatewayWith(
        () => response({ body: { result: true, n: version } }),
        { dir },
      );

      await expect(gateway.request({ url: SONGS_URL })).resolves.toMatchObject({ data: { n: 1 } });
      const first = await assetCache!.lookup({ url: SONGS_URL, kind: 'json' });
      clock.advance(CACHE_FRESH_MS + 1);
      version = 2;

      // 先回旧的：列表不等人（票 14 定案）
      await expect(gateway.request({ url: SONGS_URL })).resolves.toMatchObject({ data: { n: 1 } });
      // 后台那一枪写进缓存才算数：直接盯条目（真 fs I/O，不靠猜 tick 数）
      await expect
        .poll(async () => (await assetCache!.lookup({ url: SONGS_URL, kind: 'json' }))?.cachedAt, { timeout: 3000 })
        .toBeGreaterThan(first!.cachedAt);

      await expect(gateway.request({ url: SONGS_URL })).resolves.toMatchObject({ data: { n: 2 } });
      expect(fetch.calls).toHaveLength(2);
    });
  });

  it('text：谱面原文按原样回缓存', async () => {
    await withTmpCache(async (dir) => {
      const { gateway, fetch } = gatewayWith(() => response({ raw: '[[{"type":"BPM"}]]' }), { dir });
      await expect(gateway.request({ url: CHART_URL, responseType: 'text' })).resolves.toMatchObject({ text: '[[{"type":"BPM"}]]' });
      await expect(gateway.request({ url: CHART_URL, responseType: 'text' })).resolves.toMatchObject({ text: '[[{"type":"BPM"}]]' });
      expect(fetch.calls).toHaveLength(1);
    });
  });

  it('binary：真素材长期复用（跨多天也不会「过期」重下）', async () => {
    await withTmpCache(async (dir) => {
      const { gateway, fetch, clock } = gatewayWith(
        () => response({ bytes: [1, 2], contentType: 'audio/mpeg' }),
        { dir },
      );
      await gateway.request({ url: AUDIO_URL, responseType: 'binary' });
      clock.advance(29 * 24 * 60 * 60 * 1000);
      await expect(gateway.request({ url: AUDIO_URL, responseType: 'binary' })).resolves.toMatchObject({ byteLength: 2 });
      expect(fetch.calls).toHaveLength(1);
    });
  });

  it('binary：回退页（text/html）只当 1 小时负缓存 —— 不把一张网页钉死 30 天', async () => {
    await withTmpCache(async (dir) => {
      const { gateway, fetch, clock } = gatewayWith(
        () => response({ bytes: [1], contentType: 'text/html' }),
        { dir },
      );
      await gateway.request({ url: AUDIO_URL, responseType: 'binary' });
      await gateway.request({ url: AUDIO_URL, responseType: 'binary' });
      expect(fetch.calls).toHaveLength(1);

      clock.advance(FALLBACK_FRESH_MS + 1);
      await gateway.request({ url: AUDIO_URL, responseType: 'binary' });
      expect(fetch.calls).toHaveLength(2);
    });
  });

  it('票 47 · GET /api/user/me 插到 API 档已排队的曲库前面（不抢正在飞的那一发）', async () => {
    const started: string[] = [];
    let releaseSongs!: () => void;
    const songsHold = new Promise<void>((resolve) => {
      releaseSongs = resolve;
    });
    const gateway = createCommunityGateway({
      minIntervalMs: 0,
      now: () => 0,
      sleep: async () => undefined,
      fetchImpl: async (url: string) => {
        const path = new URL(url).pathname;
        started.push(path);
        if (path.includes('/songs/')) await songsHold;
        return response({ body: { result: true } });
      },
    });

    const songs = gateway.request({ url: 'https://bestdori.com/api/songs/all.5.json' });
    await Promise.resolve();
    await Promise.resolve();
    const bands = gateway.request({ url: 'https://bestdori.com/api/bands/all.1.json' });
    const me = gateway.request({ url: 'https://bestdori.com/api/user/me' });
    releaseSongs();
    await Promise.all([songs, bands, me]);

    expect(started[0]).toBe('/api/songs/all.5.json');
    expect(started.slice(1)).toEqual(['/api/user/me', '/api/bands/all.1.json']);
  });

  it('票 40 · GET /api/user/me 不进 json 缓存（会话身份按 URL 缓存会串号）', async () => {
    await withTmpCache(async (dir) => {
      let n = 1;
      const { gateway, fetch } = gatewayWith(
        () => response({ body: { result: true, username: `u${n}`, n } }),
        { dir },
      );
      const me = 'https://bestdori.com/api/user/me';

      await expect(gateway.request({ url: me })).resolves.toMatchObject({ data: { n: 1 } });
      n = 2;
      await expect(gateway.request({ url: me })).resolves.toMatchObject({ data: { n: 2 } });
      expect(fetch.calls).toHaveLength(2);

      // 对照：普通 GET json 仍按 URL 缓存（曲库这类共享资源）
      await gateway.request({ url: SONGS_URL });
      await gateway.request({ url: SONGS_URL });
      expect(fetch.calls).toHaveLength(3);
    });
  });

  it('票 55 · GET /api/upload/status/{hash} 不进 json 缓存（状态轮询按 URL 缓存会导致后续重试死锁）', async () => {
    await withTmpCache(async (dir) => {
      let status = 'processing';
      const { gateway, fetch } = gatewayWith(
        () => response({ body: { result: true, status } }),
        { dir },
      );
      const statusUrl = 'https://bestdori.com/api/upload/status/0123456789abcdef0123456789abcdef01234567';

      await expect(gateway.request({ url: statusUrl })).resolves.toMatchObject({ data: { status: 'processing' } });
      status = 'available';
      await expect(gateway.request({ url: statusUrl })).resolves.toMatchObject({ data: { status: 'available' } });
      expect(fetch.calls).toHaveLength(2);
      expect(readdirSync(dir).filter((name) => name !== 'index.json')).toHaveLength(0);
    });
  });

  it('POST 默认不进缓存（发帖 / 登录都是写）', async () => {
    await withTmpCache(async (dir) => {
      const { gateway, fetch } = gatewayWith(() => response({ body: { result: true } }), { dir });
      await gateway.request({ url: LIST_URL, method: 'POST', body: '{}' });
      await gateway.request({ url: LIST_URL, method: 'POST', body: '{}' });
      expect(fetch.calls).toHaveLength(2);
    });
  });

  // 票 09 修订 07/14 的口径：**读型 POST** 显式声明 cacheable 才进 json 档（帖子列表），
  // 写请求不传该标记、照旧直连；缓存键带上 body（同 URL 不同查询体是两份数据）。
  it('声明 cacheable 的读型 POST：命中就不碰网络；body 不同 = 不同条目', async () => {
    await withTmpCache(async (dir) => {
      const { gateway, fetch } = gatewayWith(() => response({ body: { result: true, n: 1 } }), { dir });

      await gateway.request({ url: LIST_URL, method: 'POST', body: '{"offset":0}', cacheable: true });
      await expect(
        gateway.request({ url: LIST_URL, method: 'POST', body: '{"offset":0}', cacheable: true }),
      ).resolves.toMatchObject({ ok: true, data: { n: 1 } });
      expect(fetch.calls).toHaveLength(1);

      // 同 URL、不同 body：另算一条，照样打网络
      await gateway.request({ url: LIST_URL, method: 'POST', body: '{"offset":50}', cacheable: true });
      expect(fetch.calls).toHaveLength(2);
    });
  });

  it('revalidate = 主动刷新：跳过缓存读真打一发，并把新结果写回', async () => {
    await withTmpCache(async (dir) => {
      let version = 1;
      const { gateway, fetch } = gatewayWith(() => response({ body: { result: true, n: version } }), { dir });

      await expect(
        gateway.request({ url: LIST_URL, method: 'POST', body: '{"offset":0}', cacheable: true }),
      ).resolves.toMatchObject({ data: { n: 1 } });

      version = 2;
      await expect(
        gateway.request({ url: LIST_URL, method: 'POST', body: '{"offset":0}', cacheable: true, revalidate: true }),
      ).resolves.toMatchObject({ data: { n: 2 } });
      expect(fetch.calls).toHaveLength(2);

      // 刷新过之后，普通请求吃的是新副本
      await expect(
        gateway.request({ url: LIST_URL, method: 'POST', body: '{"offset":0}', cacheable: true }),
      ).resolves.toMatchObject({ data: { n: 2 } });
      expect(fetch.calls).toHaveLength(2);
    });
  });

  it('票 29 · freshFirst = 穿透请求最新：优先打网络，网络成功更新缓存并返回新数据', async () => {
    await withTmpCache(async (dir) => {
      let version = 1;
      const { gateway, fetch } = gatewayWith(() => response({ body: { result: true, n: version } }), { dir });

      // 存入初始缓存
      await gateway.request({ url: SONGS_URL });
      expect(fetch.calls).toHaveLength(1);

      // 普通请求在 24h 内直接吃缓存，不打网络
      await expect(gateway.request({ url: SONGS_URL })).resolves.toMatchObject({ data: { n: 1 } });
      expect(fetch.calls).toHaveLength(1);

      // 带 freshFirst：穿透未过期缓存打网络，拿到最新数据并写回缓存
      version = 2;
      await expect(gateway.request({ url: SONGS_URL, freshFirst: true })).resolves.toMatchObject({ data: { n: 2 } });
      expect(fetch.calls).toHaveLength(2);

      // 后续普通请求拿到的是更新后的缓存
      await expect(gateway.request({ url: SONGS_URL })).resolves.toMatchObject({ data: { n: 2 } });
      expect(fetch.calls).toHaveLength(2);
    });
  });

  it('票 29 · freshFirst = 离线降级容灾：网络失败自动回退本地既有磁盘缓存', async () => {
    await withTmpCache(async (dir) => {
      let failNetwork = false;
      const { gateway, fetch } = gatewayWith(() => {
        if (failNetwork) throw new Error('网络断开');
        return response({ body: { result: true, n: 1 } });
      }, { dir });

      // 首次成功落盘
      await gateway.request({ url: SONGS_URL });
      expect(fetch.calls).toHaveLength(1);

      // 网络断开，带 freshFirst 请求
      failNetwork = true;
      const result = await gateway.request({ url: SONGS_URL, freshFirst: true });
      expect(fetch.calls).toHaveLength(2);
      // 成功回退到磁盘缓存，不抛错、不白屏
      expect(result).toMatchObject({ ok: true, data: { n: 1 }, fromCache: true });
    });
  });

  it('票 29 · freshFirst = 无缓存时网络失败原样返回错误', async () => {
    await withTmpCache(async (dir) => {
      const { gateway, fetch } = gatewayWith(() => {
        throw new Error('网络断开');
      }, { dir });

      const result = await gateway.request({ url: SONGS_URL, freshFirst: true });
      expect(result).toMatchObject({ ok: false, error: { kind: 'offline' } });
      expect(fetch.calls).toHaveLength(1);
    });
  });

  it('缓存内容坏了（不是合法 JSON）：当未命中重拉，不把坏数据喂给界面', async () => {
    await withTmpCache(async (dir) => {
      const { gateway, fetch } = gatewayWith(() => response({ body: { result: true } }), { dir });
      await gateway.request({ url: SONGS_URL });
      const cached = readdirSync(dir).find((name) => name !== 'index.json')!;
      writeFileSync(join(dir, cached), '{ 坏了');

      await expect(gateway.request({ url: SONGS_URL })).resolves.toMatchObject({ ok: true, data: { result: true } });
      expect(fetch.calls).toHaveLength(2);
    });
  });

  it('缓存文件被删：当未命中重拉', async () => {
    await withTmpCache(async (dir) => {
      const { gateway, fetch } = gatewayWith(() => response({ body: { result: true } }), { dir });
      await gateway.request({ url: SONGS_URL });
      const cached = readdirSync(dir).find((name) => name !== 'index.json')!;
      rmSync(join(dir, cached), { force: true });

      await expect(gateway.request({ url: SONGS_URL })).resolves.toMatchObject({ ok: true, data: { result: true } });
      expect(fetch.calls).toHaveLength(2);
    });
  });
});

describe('票 07 · Cookie 由网关附着（renderer 递不了凭据）', () => {
  it('jar 里有会话 Cookie 时自动带上；响应的 Set-Cookie 收进 jar', async () => {
    const jar = createCookieJar({ now: () => 1000 });
    jar.capture('https://bestdori.com/api/user/login', ['token=abc; Path=/']);

    const { gateway, fetch } = gatewayWith(
      () => response({ body: { result: true }, setCookie: ['extra=1; Path=/'] }),
      { cookieJar: jar },
    );

    await gateway.request({ url: LIST_URL, method: 'POST', body: '{}' });
    expect(fetch.calls[0].init.headers.cookie).toBe('token=abc');

    await gateway.request({ url: `${LIST_URL}?next` });
    expect(fetch.calls[1].init.headers.cookie).toBe('token=abc; extra=1');
  });
});

describe('票 57 · 仅读缓存（cacheOnly）与请求取消（cancel）', () => {
  const SONGS_URL = 'https://bestdori.com/api/songs/all.5.json';
  it('cacheOnly 命中磁盘缓存直接返回（即使过期也不触发网络或后台补拉），未命中回 cache-miss', async () => {
    await withTmpCache(async (dir) => {
      let version = 1;
      const { gateway, fetch, clock } = gatewayWith(
        () => response({ body: { result: true, v: version } }),
        { dir },
      );

      await expect(gateway.request({ url: SONGS_URL, cacheOnly: true })).resolves.toMatchObject({
        ok: false,
        error: { kind: 'cache-miss' },
      });
      expect(fetch.calls).toHaveLength(0);

      await gateway.request({ url: SONGS_URL });
      version = 2;
      clock.advance(CACHE_FRESH_MS + 60_000);

      await expect(gateway.request({ url: SONGS_URL, cacheOnly: true })).resolves.toMatchObject({
        ok: true,
        responseType: 'json',
        data: { v: 1 },
        fromCache: true,
      });
      await tick();
      expect(fetch.calls).toHaveLength(1);
    });
  });

  it('cacheOnly 对读型 POST（带 body）也按 cacheKey 读取', async () => {
    await withTmpCache(async (dir) => {
      const { gateway, fetch } = gatewayWith(() => response({ body: { posts: [{ id: 9 }] } }), { dir });
      const body = JSON.stringify({ offset: 0 });

      await expect(
        gateway.request({ url: LIST_URL, method: 'POST', body, cacheable: true, cacheOnly: true }),
      ).resolves.toMatchObject({ ok: false, error: { kind: 'cache-miss' } });

      await gateway.request({ url: LIST_URL, method: 'POST', body, cacheable: true });
      await expect(
        gateway.request({ url: LIST_URL, method: 'POST', body, cacheable: true, cacheOnly: true }),
      ).resolves.toMatchObject({
        ok: true,
        data: { posts: [{ id: 9 }] },
        fromCache: true,
      });
      expect(fetch.calls).toHaveLength(1);
    });
  });

  it('cancel(requestId) 立即中断在途请求与排队请求，并返回 aborted', async () => {
    let sawSignalAborted = false;
    const fetch = fakeFetch(({ url, init }) => {
      if (url.includes('first')) {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            sawSignalAborted = true;
            reject(new Error('aborted'));
          });
        });
      }
      return response({ body: { ok: true } });
    });

    const gateway = createCommunityGateway({ fetchImpl: fetch.impl, minIntervalMs: 0 });
    const req1 = gateway.request({ url: `${SONGS_URL}?first`, requestId: 'req-1' });
    const req2 = gateway.request({ url: `${SONGS_URL}?second`, requestId: 'req-2' });

    for (let i = 0; i < 10 && fetch.calls.length < 1; i += 1) await tick();
    expect(fetch.calls).toHaveLength(1);

    gateway.cancel('req-2');
    gateway.cancel('req-1');

    await expect(req2).resolves.toMatchObject({ ok: false, error: { kind: 'aborted' } });
    await expect(req1).resolves.toMatchObject({ ok: false, error: { kind: 'aborted' } });
    expect(sawSignalAborted).toBe(true);
    expect(fetch.calls).toHaveLength(1);
  });
});

describe('票 56 · 下载媒体验真（坏图不落缓存、空音频拒收、坏缓存自愈清除）', () => {
  it('mediaKind=image 遇损坏非图片字节时拒绝写缓存并回 invalid-response；text/html 回退页仍按 1h 负缓存放行', async () => {
    await withTmpCache(async (dir) => {
      const clock = fakeClock();
      const assetCache = createAssetCache({ dir, now: clock.now });
      const badUrl = 'https://bestdori.com/api/upload/file/corrupt-img';
      const fallbackUrl = 'https://bestdori.com/assets/jp/musicjacket/missing.png';
      const fetch = fakeFetch(({ url }) => {
        if (url === badUrl) return response({ bytes: [1, 2, 3, 4], contentType: 'application/octet-stream' });
        return response({ bytes: [60, 104, 116, 109, 108, 62], contentType: 'text/html' });
      });
      const gateway = createCommunityGateway({
        fetchImpl: fetch.impl,
        assetCache,
        isValidImage: (bytes) => bytes[0] === 0x89 && bytes[1] === 0x50,
        now: clock.now,
        sleep: clock.sleep,
      });

      await expect(
        gateway.request({ url: badUrl, responseType: 'binary', mediaKind: 'image' }),
      ).resolves.toMatchObject({ ok: false, error: { kind: 'invalid-response' } });
      expect(await assetCache.lookup({ url: badUrl, kind: 'binary' })).toBeNull();

      await expect(
        gateway.request({ url: fallbackUrl, responseType: 'binary', mediaKind: 'image' }),
      ).resolves.toMatchObject({ ok: true, contentType: 'text/html' });
      expect(await assetCache.lookup({ url: fallbackUrl, kind: 'binary' })).not.toBeNull();
    });
  });

  it('缓存里已有坏图片时读取会自愈 drop 并重拉；mediaKind=audio 空字节直接拒收', async () => {
    await withTmpCache(async (dir) => {
      const clock = fakeClock();
      const assetCache = createAssetCache({ dir, now: clock.now });
      const coverUrl = 'https://bestdori.com/api/upload/file/img-heal';
      await assetCache.store({ url: coverUrl, kind: 'binary', bytes: Buffer.from([1, 2, 3]), contentType: 'image/png' });

      const emptyAudioUrl = 'https://bestdori.com/api/upload/file/empty-audio';
      const fetch = fakeFetch(({ url }) => {
        if (url === coverUrl) return response({ bytes: [0x89, 0x50, 0x4e, 0x47], contentType: 'image/png' });
        return response({ bytes: [], contentType: 'application/octet-stream' });
      });
      const gateway = createCommunityGateway({
        fetchImpl: fetch.impl,
        assetCache,
        isValidImage: (bytes) => bytes[0] === 0x89 && bytes[1] === 0x50,
        now: clock.now,
        sleep: clock.sleep,
      });

      const healed = await gateway.request({ url: coverUrl, responseType: 'binary', mediaKind: 'image' });
      expect(healed).toMatchObject({ ok: true, byteLength: 4 });
      expect(fetch.calls).toHaveLength(1);

      await expect(
        gateway.request({ url: emptyAudioUrl, responseType: 'binary', mediaKind: 'audio' }),
      ).resolves.toMatchObject({ ok: false, error: { kind: 'invalid-response' } });
      expect(await assetCache.lookup({ url: emptyAudioUrl, kind: 'binary' })).toBeNull();
    });
  });
});

describe('票 66 · 坏图负缓存（网关进程内存短 TTL，坏字节不落盘）', () => {
  const BAD_URL = 'https://bestdori.com/api/upload/file/bad-img-66';
  const IMAGE_REQUEST = { url: BAD_URL, responseType: 'binary' as const, mediaKind: 'image' as const };
  const isPng = (bytes: Uint8Array) => bytes[0] === 0x89 && bytes[1] === 0x50;

  it('同一坏图连发两次：第二次不打网络、回同样的 invalid-response（带负缓存标记），坏字节仍不落盘', async () => {
    await withTmpCache(async (dir) => {
      const clock = fakeClock();
      const assetCache = createAssetCache({ dir, now: clock.now });
      const fetch = fakeFetch(() => response({ bytes: [1, 2, 3, 4], contentType: 'application/octet-stream' }));
      const gateway = createCommunityGateway({
        fetchImpl: fetch.impl,
        assetCache,
        isValidImage: isPng,
        now: clock.now,
        sleep: clock.sleep,
      });

      const first = await gateway.request(IMAGE_REQUEST);
      expect(first).toMatchObject({
        ok: false,
        error: { kind: 'invalid-response', message: '图片响应不是合法图片' },
      });
      expect(first).not.toMatchObject({ error: { fromNegativeCache: true } });

      const second = await gateway.request(IMAGE_REQUEST);
      expect(second).toMatchObject({
        ok: false,
        error: {
          kind: 'invalid-response',
          message: '图片响应不是合法图片',
          fromNegativeCache: true,
        },
      });
      expect(fetch.calls).toHaveLength(1);
      // 坏字节绝不落盘（票 56 / ADR-0020）
      expect(await assetCache.lookup({ url: BAD_URL, kind: 'binary' })).toBeNull();
    });
  });

  it('TTL 过期后重新打网络（平台恢复时坏图能重新取到）', async () => {
    await withTmpCache(async (dir) => {
      const clock = fakeClock();
      const assetCache = createAssetCache({ dir, now: clock.now });
      const fetch = fakeFetch(() => response({ bytes: [1, 2, 3, 4], contentType: 'application/octet-stream' }));
      const gateway = createCommunityGateway({
        fetchImpl: fetch.impl,
        assetCache,
        isValidImage: isPng,
        now: clock.now,
        sleep: clock.sleep,
      });

      await gateway.request(IMAGE_REQUEST);
      await gateway.request(IMAGE_REQUEST);
      expect(fetch.calls).toHaveLength(1);

      clock.advance(IMAGE_FAILURE_TTL_MS + 1);
      const afterTtl = await gateway.request(IMAGE_REQUEST);
      expect(afterTtl).toMatchObject({ ok: false, error: { kind: 'invalid-response' } });
      expect('fromNegativeCache' in (afterTtl as { error: object }).error).toBe(false);
      expect(fetch.calls).toHaveLength(2);
    });
  });

  it('mediaKind=audio 不进负缓存（空音频每次都要真打，别盖住票 56 的阻断判定）', async () => {
    await withTmpCache(async (dir) => {
      const clock = fakeClock();
      const assetCache = createAssetCache({ dir, now: clock.now });
      const audioUrl = 'https://bestdori.com/api/upload/file/empty-audio-66';
      const fetch = fakeFetch(() => response({ bytes: [], contentType: 'application/octet-stream' }));
      const gateway = createCommunityGateway({
        fetchImpl: fetch.impl,
        assetCache,
        isValidImage: isPng,
        now: clock.now,
        sleep: clock.sleep,
      });
      const req = { url: audioUrl, responseType: 'binary' as const, mediaKind: 'audio' as const };

      await expect(gateway.request(req)).resolves.toMatchObject({
        ok: false,
        error: { kind: 'invalid-response', message: '音频响应为空' },
      });
      await expect(gateway.request(req)).resolves.toMatchObject({
        ok: false,
        error: { kind: 'invalid-response', message: '音频响应为空' },
      });
      expect(fetch.calls).toHaveLength(2);
    });
  });

  it('cacheOnly 不读负缓存（本地无缓存时仍回 cache-miss，不发网络）', async () => {
    await withTmpCache(async (dir) => {
      const clock = fakeClock();
      const assetCache = createAssetCache({ dir, now: clock.now });
      const fetch = fakeFetch(() => response({ bytes: [1, 2, 3, 4], contentType: 'application/octet-stream' }));
      const gateway = createCommunityGateway({
        fetchImpl: fetch.impl,
        assetCache,
        isValidImage: isPng,
        now: clock.now,
        sleep: clock.sleep,
      });

      await gateway.request(IMAGE_REQUEST);
      await expect(gateway.request({ ...IMAGE_REQUEST, cacheOnly: true })).resolves.toMatchObject({
        ok: false,
        error: { kind: 'cache-miss' },
      });
      expect(fetch.calls).toHaveLength(1);
    });
  });

  it('bypassNegativeCache（用户主动导入）绕过已知坏图：真打网络，成功后后续命中磁盘缓存', async () => {
    await withTmpCache(async (dir) => {
      const clock = fakeClock();
      const assetCache = createAssetCache({ dir, now: clock.now });
      let healthy = false;
      const fetch = fakeFetch(() => (healthy
        ? response({ bytes: [0x89, 0x50, 0x4e, 0x47], contentType: 'image/png' })
        : response({ bytes: [1, 2, 3, 4], contentType: 'application/octet-stream' })));
      const gateway = createCommunityGateway({
        fetchImpl: fetch.impl,
        assetCache,
        isValidImage: isPng,
        now: clock.now,
        sleep: clock.sleep,
      });

      await gateway.request(IMAGE_REQUEST);
      await gateway.request(IMAGE_REQUEST);
      expect(fetch.calls).toHaveLength(1);

      healthy = true;
      await expect(gateway.request({ ...IMAGE_REQUEST, bypassNegativeCache: true })).resolves.toMatchObject({
        ok: true,
        contentType: 'image/png',
      });
      expect(fetch.calls).toHaveLength(2);

      // 成功取到即清掉负缓存；再走背景取图命中磁盘缓存，不打网络
      await expect(gateway.request(IMAGE_REQUEST)).resolves.toMatchObject({ ok: true, contentType: 'image/png' });
      expect(fetch.calls).toHaveLength(2);
      expect(await assetCache.lookup({ url: BAD_URL, kind: 'binary' })).not.toBeNull();
    });
  });
});
