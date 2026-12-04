// 94 · 阶段 2：音轨**编码**的进度回调（`sink.addAudio`）。
//
// 锁三件事（票面「锁测」第 6 条）：
//   ① 单调递增、终值 = 总采样（卡片停在 100% 之前必须真的到 100%）；
//   ② 约 1% 回调一次（不是每块都报 —— 10 分钟音轨 3 万块，回调次数不能跟着块数走）；
//   ③ 块边界不重复计数（同一采样数不报第二次）。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONTAINER_SPECS } from '@/src/preview/video/encode/exportSpec';

// 封装库在真导出里是动态 import；换成不校验 chunk 的假货，本用例只盯进度回调。
vi.mock('webm-muxer', () => ({
  ArrayBufferTarget: class {
    buffer = new ArrayBuffer(8);
  },
  Muxer: class {
    addVideoChunk(): void {}
    addAudioChunk(): void {}
    finalize(): void {}
  },
}));

/** 立即吐输出的假编码器（背压另有 MuxerBackpressure 锁；这里只要它别把闸门堵住） */
class InstantEncoder {
  static submitted = 0;
  private readonly output: (chunk: unknown, meta?: unknown) => void;
  private readonly onError: (e: Error) => void;

  constructor(init: { output: (c: unknown, m?: unknown) => void; error: (e: Error) => void }) {
    this.output = init.output;
    this.onError = init.error;
  }

  static isConfigSupported(): Promise<{ supported: boolean }> {
    return Promise.resolve({ supported: true });
  }

  get encodeQueueSize(): number {
    return 0;
  }

  configure(): void {}

  encode(): void {
    InstantEncoder.submitted++;
    try {
      this.output({ byteLength: 1 }, undefined);
    } catch (e) {
      this.onError(e instanceof Error ? e : new Error(String(e)));
    }
  }

  flush(): Promise<void> {
    return Promise.resolve();
  }

  close(): void {}
}

class FakeAudioData {
  close(): void {}
}

const fakeAudioBuffer = (samples: number) => ({
  sampleRate: 48_000,
  numberOfChannels: 2,
  length: samples,
  getChannelData: () => new Float32Array(samples),
}) as unknown as AudioBuffer;

const createSink = async (audioCodec: string | null = 'opus') => {
  (globalThis as Record<string, unknown>).VideoEncoder = InstantEncoder;
  (globalThis as Record<string, unknown>).AudioEncoder = InstantEncoder;
  (globalThis as Record<string, unknown>).AudioData = FakeAudioData;
  const { createVideoSink } = await import('@/src/preview/video/encode/muxer');
  return createVideoSink({
    spec: CONTAINER_SPECS.webm,
    videoCodec: 'vp09.00.10.08',
    audioCodec,
    width: 1280,
    height: 720,
    fps: 60,
    bitrate: 6_000_000,
    audio: audioCodec ? { sampleRate: 48_000, numberOfChannels: 2 } : null,
  });
};

afterEach(() => {
  InstantEncoder.submitted = 0;
  delete (globalThis as Record<string, unknown>).VideoEncoder;
  delete (globalThis as Record<string, unknown>).AudioEncoder;
  delete (globalThis as Record<string, unknown>).AudioData;
});

describe('94 · sink.addAudio 进度（已编码采样 / 总采样）', () => {
  it('单调递增、无重复值、终值 = 总采样；约 1% 一次（不跟块数膨胀）', async () => {
    const sink = await createSink();
    // 10 分钟 48 kHz 的缩影：300 块 × 960 采样
    const total = 960 * 300;
    const calls: Array<[number, number]> = [];
    await sink.addAudio(fakeAudioBuffer(total), (done, all) => { calls.push([done, all]); });

    expect(calls.length).toBeGreaterThan(50);
    expect(calls.length).toBeLessThanOrEqual(101);
    for (const [, all] of calls) expect(all).toBe(total);
    for (let i = 1; i < calls.length; i++) {
      expect(calls[i]![0]).toBeGreaterThan(calls[i - 1]![0]); // 不重复计数、不回退
    }
    expect(calls[calls.length - 1]![0]).toBe(total); // 终值必须到 100%

    // 每两次上报之间至少跨过 ~1% 的采样（不是每块都报）
    const step = Math.ceil(total / 100);
    for (let i = 1; i < calls.length; i++) {
      expect(calls[i]![0] - calls[i - 1]![0]).toBeGreaterThanOrEqual(step);
    }
    sink.abort();
  });

  it('不足一块的音轨也报终值（不被"每约 1%"吞掉）', async () => {
    const sink = await createSink();
    const calls: Array<[number, number]> = [];
    await sink.addAudio(fakeAudioBuffer(480), (done, all) => { calls.push([done, all]); });
    expect(calls).toEqual([[480, 480]]);
    sink.abort();
  });

  it('静音导出（没有音频编码器）不回调', async () => {
    const sink = await createSink(null);
    const calls: Array<[number, number]> = [];
    await sink.addAudio(fakeAudioBuffer(960 * 10), (done, all) => { calls.push([done, all]); });
    expect(calls).toEqual([]);
    sink.abort();
  });
});
