// 98：WebM 在声明音轨后，只有 `videoChunk.timestamp <= _lastAudioTimestamp` 才立即写视频块，
// 否则全量压进 `_videoChunkQueue`。旧接线先跑完出帧、最后才 `addAudio` ⇒ 出帧期视频块全驻留
// JS 堆（10 分钟 1080p ≈ 1 GB）。
//
// 修法（方案 C）：`addAudio` 只编码并暂存音频块；视频 output 回调在 `addVideoChunk` 之前
// 按视频 chunk 时间戳排空音频 ⇒ 两个容器都是真交错，WebM 内部队列只剩编码器 lookahead。
//
// 手法：假编码器 + 记录调用顺序的假封装器，只盯 `VideoSink` 这个公共接口的时序。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONTAINER_SPECS } from '@/src/preview/video/encode/exportSpec';

const spy = vi.hoisted(() => ({
  calls: [] as Array<{ kind: 'audio' | 'video'; timestamp: number }>,
  flushes: [] as Array<'audio' | 'video'>,
}));

vi.mock('webm-muxer', () => ({
  ArrayBufferTarget: class {
    buffer = new ArrayBuffer(8);
  },
  Muxer: class {
    addVideoChunk(chunk: { timestamp: number }): void {
      spy.calls.push({ kind: 'video', timestamp: chunk.timestamp });
    }

    addAudioChunk(chunk: { timestamp: number }): void {
      spy.calls.push({ kind: 'audio', timestamp: chunk.timestamp });
    }

    finalize(): void {}
  },
}));

class FakeEncodedVideoChunk {
  readonly type: 'key' | 'delta';
  readonly timestamp: number;
  readonly duration: number;
  readonly byteLength = 1;

  constructor(init: { type: 'key' | 'delta'; timestamp: number; duration: number }) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.duration = init.duration;
  }

  copyTo(dest: Uint8Array): void {
    dest.fill(0);
  }
}

class FakeEncodedAudioChunk {
  readonly type = 'key' as const;
  readonly timestamp: number;
  readonly duration = 20_000;
  readonly byteLength = 1;

  constructor(timestamp: number) {
    this.timestamp = timestamp;
  }

  copyTo(dest: Uint8Array): void {
    dest.fill(0);
  }
}

class FakeVideoEncoder {
  private readonly output: (chunk: unknown, meta?: unknown) => void;

  constructor(init: { output: (chunk: unknown, meta?: unknown) => void; error: (e: Error) => void }) {
    this.output = init.output;
  }

  get encodeQueueSize(): number {
    return 0;
  }

  configure(): void {}
  encode(frame: VideoFrame): void {
    this.output(new FakeEncodedVideoChunk({
      type: 'key',
      timestamp: frame.timestamp,
      duration: 16_667,
    }));
  }

  flush(): Promise<void> {
    spy.flushes.push('video');
    return Promise.resolve();
  }

  close(): void {}
}

class FakeAudioEncoder {
  private readonly output: (chunk: unknown, meta?: unknown) => void;

  constructor(init: { output: (chunk: unknown, meta?: unknown) => void; error: (e: Error) => void }) {
    this.output = init.output;
  }

  get encodeQueueSize(): number {
    return 0;
  }

  configure(): void {}
  encode(data: { timestamp: number }): void {
    this.output(new FakeEncodedAudioChunk(data.timestamp));
  }

  flush(): Promise<void> {
    spy.flushes.push('audio');
    return Promise.resolve();
  }

  close(): void {}
}

class FakeAudioData {
  readonly timestamp: number;

  constructor(init: { timestamp: number }) {
    this.timestamp = init.timestamp;
  }

  close(): void {}
}

const fakeAudioBuffer = (chunks: number): AudioBuffer => {
  const chunk = 960;
  const length = chunk * chunks;
  return {
    sampleRate: 48_000,
    numberOfChannels: 2,
    length,
    getChannelData: () => new Float32Array(length),
  } as unknown as AudioBuffer;
};

const sinkOptions = {
  spec: CONTAINER_SPECS.webm,
  videoCodec: 'vp09.00.10.08',
  audioCodec: 'opus',
  width: 1280,
  height: 720,
  fps: 60,
  bitrate: 6_000_000,
  audio: { sampleRate: 48_000, numberOfChannels: 2 },
};

beforeEach(() => {
  spy.calls.length = 0;
  spy.flushes.length = 0;
  vi.stubGlobal('VideoEncoder', FakeVideoEncoder);
  vi.stubGlobal('EncodedVideoChunk', FakeEncodedVideoChunk);
  vi.stubGlobal('AudioEncoder', FakeAudioEncoder);
  vi.stubGlobal('EncodedAudioChunk', FakeEncodedAudioChunk);
  vi.stubGlobal('AudioData', FakeAudioData);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('98 · 音轨先编码、出帧时与视频交错送入封装', () => {
  it('addAudio 只暂存；出帧时按视频时间戳先音后视频；finish 先 flush 音频再 flush 视频', async () => {
    const { createVideoSink } = await import('@/src/preview/video/encode/muxer');
    const sink = await createVideoSink(sinkOptions);

    // 10 块 = 200 ms 音频；此时一块都不该进封装器
    await sink.addAudio(fakeAudioBuffer(10));
    expect(spy.calls).toEqual([]);

    await sink.addFrame({ timestamp: 0 } as VideoFrame);
    expect(spy.calls).toEqual([
      { kind: 'audio', timestamp: 0 },
      { kind: 'video', timestamp: 0 },
    ]);

    // 16.666 ms 还没到下一块音频（20 ms）⇒ 只写视频
    await sink.addFrame({ timestamp: 16_666 } as VideoFrame);
    expect(spy.calls.slice(2)).toEqual([{ kind: 'video', timestamp: 16_666 }]);

    await sink.finish();

    // 音频尾块必须先于视频 flush 准备好，再由视频 output 逐步排空；最后排空剩余音频
    expect(spy.flushes).toEqual(['audio', 'video']);
    const audioTimestamps = spy.calls
      .filter((call) => call.kind === 'audio')
      .map((call) => call.timestamp);
    expect(audioTimestamps).toEqual(Array.from({ length: 10 }, (_, i) => i * 20_000));
    expect(spy.calls[spy.calls.length - 1]).toEqual({ kind: 'audio', timestamp: 180_000 });

    // 每条轨道的写入时间都必须单调（票 98 锁测：首尾块顺序与时间单调正确）
    for (const kind of ['audio', 'video'] as const) {
      const timestamps = spy.calls.filter((call) => call.kind === kind).map((call) => call.timestamp);
      expect(timestamps.length).toBeGreaterThan(0);
      expect(timestamps.every((t, i) => i === 0 || timestamps[i - 1]! <= t)).toBe(true);
    }
  });
});
