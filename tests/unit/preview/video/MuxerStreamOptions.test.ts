// 票 96 · 流式封装的**选项接线**（mp4 的对象模式 `fastStart` + `StreamTarget`）。
//
// 长谱末段内存峰值的两个大头是 `fastStart:'in-memory'`（全片 chunk 囤在 JS 堆）与
// `ArrayBufferTarget` 的 2× 扩容 + slice 拷贝。这里锁住：给了 `streaming` 就**不碰**
// `ArrayBufferTarget`、不传 `'in-memory'`，且 `expectedVideoChunks` 带上安全余量
// （估小了 `finalize()` 的 `free(mdatPos - pos)` 会变负、破坏文件）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONTAINER_SPECS } from '@/src/preview/video/encode/exportSpec';

const spy = vi.hoisted(() => ({
  muxerOptions: [] as Record<string, unknown>[],
  streamOptions: [] as Record<string, unknown>[],
  arrayTargets: 0,
}));

vi.mock('mp4-muxer', () => ({
  ArrayBufferTarget: class {
    buffer = new ArrayBuffer(0);
    constructor() {
      spy.arrayTargets++;
    }
  },
  StreamTarget: class {
    constructor(options: Record<string, unknown>) {
      spy.streamOptions.push(options);
    }
  },
  Muxer: class {
    constructor(options: Record<string, unknown>) {
      spy.muxerOptions.push(options);
    }
    addVideoChunk(): void {}
    addAudioChunk(): void {}
    finalize(): void {}
  },
}));

/** 只够建 sink 的假编码器（本用例不发帧） */
class NoopEncoder {
  static isConfigSupported(): Promise<{ supported: boolean }> {
    return Promise.resolve({ supported: true });
  }

  get encodeQueueSize(): number {
    return 0;
  }

  configure(): void {}
  encode(): void {}
  flush(): Promise<void> {
    return Promise.resolve();
  }
  close(): void {}
}

const sinkOptions = (over: Record<string, unknown> = {}) => ({
  spec: CONTAINER_SPECS.mp4,
  videoCodec: 'avc1.640033',
  audioCodec: null,
  width: 1280,
  height: 720,
  fps: 60,
  bitrate: 6_000_000,
  audio: null,
  ...over,
});

const createSink = async (over: Record<string, unknown> = {}) => {
  const { createVideoSink } = await import('@/src/preview/video/encode/muxer');
  return createVideoSink(sinkOptions(over) as never);
};

beforeEach(() => {
  vi.stubGlobal('VideoEncoder', NoopEncoder);
  vi.stubGlobal('AudioEncoder', NoopEncoder);
  vi.stubGlobal('AudioData', class {});
});

afterEach(() => {
  spy.muxerOptions.length = 0;
  spy.streamOptions.length = 0;
  spy.arrayTargets = 0;
  vi.unstubAllGlobals();
});

describe('96 · muxer 流式封装：StreamTarget + fastStart 对象模式', () => {
  it('分片预算带安全余量（10% + 64）：只多占 free 填充，绝不溢出 moov 预留', async () => {
    const { chunkBudget } = await import('@/src/preview/video/encode/muxer');
    expect(chunkBudget(100)).toBe(174);
    expect(chunkBudget(50)).toBe(119);
    expect(chunkBudget(0)).toBe(64);
    expect(chunkBudget(Number.NaN)).toBe(64);
  });

  it('mp4 + 音轨：fastStart = 对象模式（视频 / 音频各带余量），不传 in-memory', async () => {
    const onData = vi.fn();
    const drain = vi.fn(async () => undefined);
    const sink = await createSink({
      audioCodec: 'mp4a.40.2',
      audio: { sampleRate: 48_000, numberOfChannels: 2 },
      streaming: { onData, drain, expectedVideoChunks: 100, expectedAudioChunks: 50 },
    });

    expect(spy.arrayTargets).toBe(0);
    expect(spy.streamOptions).toHaveLength(1);
    expect(spy.streamOptions[0]).toMatchObject({ chunked: true, onData });
    expect(typeof spy.streamOptions[0]!.chunkSize).toBe('number');

    expect(spy.muxerOptions[0]!.fastStart).toEqual({
      expectedVideoChunks: 174,
      expectedAudioChunks: 119,
    });
    expect(spy.muxerOptions[0]!.fastStart).not.toBe('in-memory');
    sink.abort();
  });

  it('静音导出只给 expectedVideoChunks（mp4-muxer 对无音轨不要求音频上界）', async () => {
    const sink = await createSink({
      streaming: { onData: vi.fn(), drain: async () => undefined, expectedVideoChunks: 10 },
    });
    expect(spy.muxerOptions[0]!.fastStart).toEqual({ expectedVideoChunks: 75 });
    sink.abort();
  });

  it('不传 streaming：保持既有内存路径（ArrayBufferTarget + in-memory），单测零破坏', async () => {
    const sink = await createSink();
    expect(spy.streamOptions).toHaveLength(0);
    expect(spy.arrayTargets).toBe(1);
    expect(spy.muxerOptions[0]!.fastStart).toBe('in-memory');
    sink.abort();
  });

  it('流式上界非法（缺失 / NaN / 0）直接拒绝：不让 moov 预留不足留到 finalize 才炸', async () => {
    const { createVideoSink } = await import('@/src/preview/video/encode/muxer');
    const drain = async () => undefined;
    await expect(createVideoSink(sinkOptions({
      streaming: { onData: vi.fn(), drain, expectedVideoChunks: 0 },
    }) as never)).rejects.toThrow(/expectedVideoChunks/);
    await expect(createVideoSink(sinkOptions({
      streaming: { onData: vi.fn(), drain, expectedVideoChunks: Number.NaN },
    }) as never)).rejects.toThrow(/expectedVideoChunks/);
    // 有音轨却没给音频上界：同样开跑前拒绝（否则第 65 个 chunk 才抛）
    await expect(createVideoSink(sinkOptions({
      audioCodec: 'mp4a.40.2',
      audio: { sampleRate: 48_000, numberOfChannels: 2 },
      streaming: { onData: vi.fn(), drain, expectedVideoChunks: 10 },
    }) as never)).rejects.toThrow(/expectedAudioChunks/);
  });

  it('流式模式 finish() 返回空字节，且进去之前先等 drain（saving 不得早于最后一片落盘）', async () => {
    let drains = 0;
    const sink = await createSink({
      streaming: {
        onData: vi.fn(),
        drain: async () => {
          drains++;
        },
        expectedVideoChunks: 1,
      },
    });
    await sink.addFrame({ timestamp: 0 } as VideoFrame);
    expect(drains).toBe(1); // 帧边界一次
    const bytes = await sink.finish();
    expect(bytes.byteLength).toBe(0); // 成片不在内存里拼回来
    expect(drains).toBe(2); // finish 收尾再一次
  });
});
