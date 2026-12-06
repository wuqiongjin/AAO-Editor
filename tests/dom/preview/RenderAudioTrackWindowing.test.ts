// @vitest-environment jsdom
// 票 94：离线音轨的**窗口调度** —— `suspend(k·W)` 回调里只摆 `[k·W, (k+1)·W)` 的键音 / SE，
// 图里节点数被窗口压住（长谱不再 O(n²)），每挂起一次上报「已渲染秒 / 总秒」。
//
// 真实 `OfflineAudioContext` 的耗时单测摸不到（探针归票内 Playwright 复算），这里用假上下文钉住：
//   ① 每窗口只摆本窗口的事件、同一条事件不重复；时间轴是整轨绝对秒（不拼接 / 不重基）；
//   ② 进度单调递增、终值 = 总秒；
//   ③ 取消在窗口边界生效（不再调度、不再 resume）；
//   ④ `suspend()` 缺失时回落一次性调度（票 94 之前的现状）；
//   ⑤ 只有 BGM 这类没东西可窗口化的情况不付挂起开销。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scheduleKeyTone } from '@/src/audio/keySoundSamples';
import type { KeySoundEvent } from '@/src/audio/AudioTiming';
import {
  AUDIO_SCHEDULE_WINDOW_SECONDS,
  AUDIO_TRACK_CANCELLED,
  renderAudioTrack,
  type AudioTrackRequest,
} from '@/src/preview/video/encode/renderAudioTrack';

vi.mock('@/src/audio/KeySound', () => ({
  loadKeySoundSet: vi.fn(async () => ({ samples: {} })),
}));
vi.mock('@/src/audio/keySoundSamples', () => ({
  sampleSrcFor: vi.fn(() => null),
  scheduleKeySample: vi.fn(),
  scheduleKeyTone: vi.fn(),
  keySoundBank: { load: vi.fn(async () => undefined) },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

interface SuspendCall {
  at: number;
  resolve: () => void;
}

/** `startRendering()` 被调用那一刻已调度了多少条键音（用来钉「先摆后渲染」的回落路径） */
let scheduledBeforeRender = 0;
let rendering = deferred<AudioBuffer>();
let contexts: FakeOfflineAudioContext[] = [];

class FakeOfflineAudioContext {
  readonly destination = {};
  readonly suspends: SuspendCall[] = [];
  /** 所有 `AudioBufferSourceNode.start(when)` 的绝对秒（BGM + SE） */
  readonly starts: number[] = [];
  resumeCalls = 0;

  constructor() {
    contexts.push(this);
  }

  createGain() {
    return {
      gain: {
        value: 0,
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
    };
  }

  createBufferSource() {
    return {
      buffer: null,
      connect: vi.fn(),
      start: (when: number) => { this.starts.push(when); },
    };
  }

  suspend(at: number): Promise<void> {
    return new Promise<void>((resolve) => { this.suspends.push({ at, resolve }); });
  }

  async resume(): Promise<void> {
    this.resumeCalls++;
  }

  startRendering = vi.fn(() => {
    scheduledBeforeRender = scheduledAt().length;
    return rendering.promise;
  });
}

/** 没有 `suspend()` 的上下文（Firefox 全系 / 旧内核 / 测试替身） */
class FallbackOfflineAudioContext {
  readonly destination = {};
  createGain() {
    return { gain: { value: 0 }, connect: vi.fn() };
  }
  createBufferSource() {
    return { buffer: null, connect: vi.fn(), start: vi.fn() };
  }
  startRendering = vi.fn(() => {
    scheduledBeforeRender = scheduledAt().length;
    return rendering.promise;
  });
}

beforeEach(() => {
  scheduledBeforeRender = 0;
  contexts = [];
  rendering = deferred<AudioBuffer>();
  vi.mocked(scheduleKeyTone).mockReset();
  vi.stubGlobal('OfflineAudioContext', FakeOfflineAudioContext);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const baseReq = (patch: Partial<AudioTrackRequest> = {}): AudioTrackRequest => ({
  durationSeconds: 30,
  keyEvents: [],
  keySetId: 'skin00',
  bgm: null,
  volume: 1,
  seVolume: 0.8,
  // 注入假解码上下文，免得去 new 一个 node / jsdom 里没有的 AudioContext
  decodeContext: {} as unknown as BaseAudioContext,
  ...patch,
});

const eventsAt = (times: number[]): KeySoundEvent[] =>
  times.map((time) => ({ time, kind: 'tap', tier: 1, gain: 1 }) as unknown as KeySoundEvent);

/** `scheduleKeyTone(ctx, dest, kind, sample, when, gainScale)` 的第 5 个参数 = 整轨绝对秒 */
const scheduledAt = (): number[] =>
  vi.mocked(scheduleKeyTone).mock.calls.map((c) => c[4] as number);

/** 起渲染，并等到假上下文建好、`startRendering()` 挂上（此时 suspend 已全部登记） */
async function startRender(req: AudioTrackRequest) {
  const promise = renderAudioTrack(req);
  await vi.waitFor(() => expect(contexts).toHaveLength(1));
  const ctx = contexts[0]!;
  await vi.waitFor(() => expect(ctx.startRendering).toHaveBeenCalled());
  return { promise, ctx };
}

/** 触发第 index 次挂起，并等它的回调摆完、`resume()` 落地 */
async function fireSuspend(ctx: FakeOfflineAudioContext, index: number): Promise<void> {
  ctx.suspends[index]!.resolve();
  await vi.waitFor(() => expect(ctx.resumeCalls).toBe(index + 1));
}

describe('票 94 · 窗口调度', () => {
  it('每窗口只摆本窗口事件、不重复；时间轴是整轨绝对秒（同一上下文）', async () => {
    const events = eventsAt([0, 5, 10, 15, 20, 25, 30]);
    const { promise, ctx } = await startRender(baseReq({ keyEvents: events }));

    // 第一窗 [0, 10) 在 startRendering 之前就摆好
    expect(scheduledAt()).toEqual([0, 5]);
    expect(ctx.suspends.map((s) => s.at)).toEqual([10, 20]);

    await fireSuspend(ctx, 0);
    expect(scheduledAt()).toEqual([0, 5, 10, 15]);

    await fireSuspend(ctx, 1);
    // 最后一窗开到轨尾 ⇒ 恰落在 total 上的末拍也发声
    expect(scheduledAt()).toEqual([0, 5, 10, 15, 20, 25, 30]);

    rendering.resolve({} as AudioBuffer);
    const track = await promise;
    expect(track).toMatchObject({ sampleRate: 48000, numberOfChannels: 2 });
    // 单上下文、不重基：跨窗的采样尾巴由同一个音频图自然延续
    expect(contexts).toHaveLength(1);
    expect(new Set(scheduledAt()).size).toBe(events.length);
  });

  it('进度单调递增、终值 = 总秒（每挂起一次报一次已渲染秒）', async () => {
    const progress: Array<[number, number]> = [];
    const { promise, ctx } = await startRender(baseReq({
      keyEvents: eventsAt([0, 30]),
      onProgress: (done, total) => { progress.push([done, total]); },
    }));

    expect(progress).toEqual([[0, 30]]);
    await fireSuspend(ctx, 0);
    await fireSuspend(ctx, 1);
    rendering.resolve({} as AudioBuffer);
    await promise;

    expect(progress.map(([done]) => done)).toEqual(
      [...progress.map(([done]) => done)].sort((a, b) => a - b),
    );
    expect(progress.map(([, total]) => total).every((total) => total === 30)).toBe(true);
    expect(progress.at(-1)).toEqual([30, 30]);
  });

  it('取消在窗口边界生效：不再调度后续窗口，也不再 resume', async () => {
    let cancelled = false;
    const { promise, ctx } = await startRender(baseReq({
      keyEvents: eventsAt([0, 5, 10, 15, 20, 25, 30]),
      isCancelled: () => cancelled,
    }));

    await fireSuspend(ctx, 0);
    expect(scheduledAt()).toEqual([0, 5, 10, 15]);

    cancelled = true;
    ctx.suspends[1]!.resolve(); // 第二个窗口边界：应停在挂起态
    const result = await promise;
    expect(result).toBe(AUDIO_TRACK_CANCELLED);
    expect(ctx.resumeCalls).toBe(1);
    expect(scheduledAt()).toEqual([0, 5, 10, 15]);
  });

  it('窗口回调里抛错：立刻失败，不把导出挂在挂起态', async () => {
    let scheduled = 0;
    vi.mocked(scheduleKeyTone).mockImplementation(() => {
      if (++scheduled === 3) throw new Error('boom'); // 第三声落在第二个窗口的回调里
    });
    const { promise, ctx } = await startRender(baseReq({ keyEvents: eventsAt([0, 5, 10]) }));

    ctx.suspends[0]!.resolve();
    await expect(promise).rejects.toThrow('boom');
    // 出错后不 resume：渲染停在这里，由上层按失败处理（票 53 口径）
    expect(ctx.resumeCalls).toBe(0);
  });

  it('suspend() 时刻量化到 render quantum（互不相同的帧边界）', async () => {
    const { promise, ctx } = await startRender(baseReq({
      sampleRate: 44100,
      keyEvents: eventsAt([0, 30]),
    }));

    const times = ctx.suspends.map((s) => s.at);
    expect(times).toHaveLength(2);
    for (const [i, at] of times.entries()) {
      expect(at).toBeLessThan((i + 1) * AUDIO_SCHEDULE_WINDOW_SECONDS);
      // 帧数必须是 128 的整数倍（浏览器按 render quantum 向下量化）
      expect(Math.round(at * 44100) % 128).toBe(0);
    }
    expect(new Set(times).size).toBe(times.length);

    await fireSuspend(ctx, 0);
    await fireSuspend(ctx, 1);
    rendering.resolve({} as AudioBuffer);
    await promise;
  });

  it('SE 也按窗口摆放：开场在第一窗、结尾按所在窗各摆一次', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })),
    );
    const { promise, ctx } = await startRender(baseReq({
      sfx: [
        { name: 'SE_TEST_OPEN', at: 0 },
        { name: 'SE_TEST_MID', at: 15 },
        { name: 'SE_TEST_END', at: 25 },
      ],
      decodeContext: {
        decodeAudioData: async () => ({ duration: 5 }) as AudioBuffer,
      } as unknown as BaseAudioContext,
    }));

    expect(ctx.starts).toEqual([0]);
    await fireSuspend(ctx, 0);
    expect(ctx.starts).toEqual([0, 15]);
    await fireSuspend(ctx, 1);
    expect(ctx.starts).toEqual([0, 15, 25]);

    rendering.resolve({} as AudioBuffer);
    await promise;
  });

  it('suspend() 缺失时回落一次性调度（先摆完再渲染，且不报阶段内进度）', async () => {
    vi.stubGlobal('OfflineAudioContext', FallbackOfflineAudioContext);
    const progress: Array<[number, number]> = [];
    const events = eventsAt([0, 5, 10, 15, 20, 25, 30]);
    rendering.resolve({} as AudioBuffer);
    const track = await renderAudioTrack(baseReq({
      keyEvents: events,
      onProgress: (done, total) => { progress.push([done, total]); },
    }));

    expect(track).toMatchObject({ sampleRate: 48000, numberOfChannels: 2 });
    // 渲染开始前已把所有事件摆进图里（票 94 之前的现状）
    expect(scheduledBeforeRender).toBe(events.length);
    // 回落路径没有可信的中间值 ⇒ 不画冻在 0% 的进度条（卡片保持旧静态文案）
    expect(progress).toEqual([]);
  });

  it('没有可窗口化的内容（只有 BGM）不付挂起开销，也不报阶段内进度', async () => {
    const progress: Array<[number, number]> = [];
    const { promise, ctx } = await startRender(baseReq({
      bgm: { duration: 30 } as unknown as AudioBuffer,
      onProgress: (done, total) => { progress.push([done, total]); },
    }));

    expect(ctx.suspends).toHaveLength(0);
    rendering.resolve({} as AudioBuffer);
    await promise;
    expect(progress).toEqual([]);
  });
});
