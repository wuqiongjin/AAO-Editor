// 票 96 · 流式封装的**真字节**：`StreamTarget` 产出的容器要能被当普通 MP4 读，
// 且随机位置回写（finalize 回跳文件头写 moov / 尾部 Cues）都落在正确偏移。
//
// 手法照 VideoKeyFrames：换掉 WebCodecs 的编码器 / chunk，**封装库用真的**。
// 写入端用「按 position 拼装」的假 writer（等价于流式落盘后端），最后像验第三方文件一样
// 读 `ftyp` / `moov` / `mdat` / `stss`。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVideoSink } from '@/src/preview/video/encode/muxer';
import { CONTAINER_SPECS, type VideoContainer } from '@/src/preview/video/encode/exportSpec';

class FakeEncodedVideoChunk {
  readonly type: 'key' | 'delta';
  readonly timestamp: number;
  readonly duration: number;
  readonly byteLength: number;

  constructor(init: { type: 'key' | 'delta'; timestamp: number; duration: number; byteLength?: number }) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.duration = init.duration;
    this.byteLength = init.byteLength ?? 1;
  }

  copyTo(dest: Uint8Array): void {
    dest.fill(0);
  }
}

class FakeVideoEncoder {
  static frameDurationUs = Math.round(1_000_000 / 60);
  /** 票 98 用例要用大于 StreamTarget 分片阈值的假视频块，才能看到出帧期 onData */
  static chunkBytes = 1;
  private readonly output: (chunk: unknown, meta?: unknown) => void;

  constructor(init: { output: (chunk: unknown, meta?: unknown) => void; error: (e: Error) => void }) {
    this.output = init.output;
  }

  static reset(): void {
    FakeVideoEncoder.frameDurationUs = Math.round(1_000_000 / 60);
    FakeVideoEncoder.chunkBytes = 1;
  }

  get encodeQueueSize(): number {
    return 0;
  }

  configure(): void {}
  encode(frame: VideoFrame, options?: { keyFrame?: boolean }): void {
    const keyFrame = options?.keyFrame === true;
    this.output(
      new FakeEncodedVideoChunk({
        type: keyFrame ? 'key' : 'delta',
        timestamp: frame.timestamp,
        duration: FakeVideoEncoder.frameDurationUs,
        byteLength: FakeVideoEncoder.chunkBytes,
      }),
      { decoderConfig: { codec: 'avc1.640033', description: new Uint8Array([1, 2, 3, 4]) } },
    );
  }
  flush(): Promise<void> {
    return Promise.resolve();
  }
  close(): void {}
}

/** 票 98：音频块也要过真 webm-muxer 的 `instanceof EncodedAudioChunk` 检查 */
class FakeEncodedAudioChunk {
  readonly type = 'key' as const;
  readonly timestamp: number;
  readonly duration = 20_000;
  readonly byteLength: number;

  constructor(init: { timestamp: number; byteLength?: number }) {
    this.timestamp = init.timestamp;
    this.byteLength = init.byteLength ?? 16;
  }

  copyTo(dest: Uint8Array): void {
    dest.fill(0x42);
  }
}

class FakeAudioEncoder {
  static chunkBytes = 16;
  /** 19 字节 OpusHead：mp4-muxer 的 `dOps` 要求 description ≥ 18 字节 */
  private static readonly opusHead = (() => {
    const head = new Uint8Array(19);
    head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64]); // "OpusHead"
    head[8] = 1; // version
    head[9] = 2; // channel count
    return head;
  })();

  private readonly output: (chunk: unknown, meta?: unknown) => void;
  private emitted = 0;

  constructor(init: { output: (chunk: unknown, meta?: unknown) => void; error: (e: Error) => void }) {
    this.output = init.output;
  }

  get encodeQueueSize(): number {
    return 0;
  }

  configure(): void {}
  encode(data: FakeAudioData): void {
    this.output(new FakeEncodedAudioChunk({
      timestamp: data.timestamp,
      byteLength: FakeAudioEncoder.chunkBytes,
    }), this.emitted++ === 0
      ? {
        decoderConfig: {
          codec: 'opus',
          sampleRate: 48_000,
          numberOfChannels: 2,
          description: FakeAudioEncoder.opusHead,
        },
      }
      : undefined);
  }

  flush(): Promise<void> {
    return Promise.resolve();
  }

  close(): void {}

  static reset(): void {
    FakeAudioEncoder.chunkBytes = 16;
  }
}

class FakeAudioData {
  readonly timestamp: number;

  constructor(init: { timestamp: number }) {
    this.timestamp = init.timestamp;
  }

  close(): void {}
}

/** 按 position 拼装的假流式写入端（等价于临时文件 / OPFS 的随机位置写） */
class PositionalSink {
  private buf = new Uint8Array(0);
  maxEnd = 0;
  writes: Array<{ position: number; byteLength: number; byteOffset: number }> = [];

  write = (data: Uint8Array, position: number): void => {
    this.writes.push({ position, byteLength: data.byteLength, byteOffset: data.byteOffset });
    const end = position + data.byteLength;
    if (end > this.buf.length) {
      const next = new Uint8Array(Math.max(end, this.buf.length * 2, 1024));
      next.set(this.buf);
      this.buf = next;
    }
    this.buf.set(data, position);
    this.maxEnd = Math.max(this.maxEnd, end);
  };

  bytes(): Uint8Array {
    return this.buf.subarray(0, this.maxEnd);
  }
}

const sinkOptions = (container: VideoContainer, fps: number, extra: Record<string, unknown> = {}) => ({
  spec: CONTAINER_SPECS[container],
  videoCodec: container === 'mp4' ? 'avc1.640033' : 'vp09.00.10.08',
  audioCodec: null,
  width: 1280,
  height: 720,
  fps,
  bitrate: 6_000_000,
  audio: null,
  ...extra,
});

function frames(count: number, fps: number): VideoFrame[] {
  return Array.from({ length: count }, (_, i) => ({
    timestamp: Math.round((i * 1_000_000) / fps),
  }) as unknown as VideoFrame);
}

/** 内存模式：`finish()` 直接回容器字节 */
async function exportInMemory(container: VideoContainer, count: number, fps: number): Promise<Uint8Array> {
  FakeVideoEncoder.frameDurationUs = Math.round(1_000_000 / fps);
  const sink = await createVideoSink(sinkOptions(container, fps));
  for (const frame of frames(count, fps)) await sink.addFrame(frame);
  return sink.finish();
}

/** 流式模式：字节落在 PositionalSink 里，`finish()` 只等落盘 */
async function exportStreamed(
  container: VideoContainer,
  count: number,
  fps: number,
): Promise<{ bytes: Uint8Array; sinkBytes: Uint8Array; sink: PositionalSink }> {
  FakeVideoEncoder.frameDurationUs = Math.round(1_000_000 / fps);
  const target = new PositionalSink();
  const sink = await createVideoSink(
    sinkOptions(container, fps, {
      streaming: {
        onData: target.write,
        drain: async () => undefined,
        expectedVideoChunks: count,
      },
    }),
  );
  for (const frame of frames(count, fps)) await sink.addFrame(frame);
  const sinkBytes = await sink.finish();
  return { bytes: target.bytes(), sinkBytes, sink: target };
}

function ascii(bytes: Uint8Array, from: number, length = 4): string {
  return String.fromCharCode(...bytes.subarray(from, from + length));
}

/** 头四个字节之后就是 box type */
function boxIndex(bytes: Uint8Array, type: string): number {
  for (let i = 4; i + 4 <= bytes.length; i++) {
    if (ascii(bytes, i) === type) return i - 4;
  }
  return -1;
}

/** 读 `stss`：box type 之后是 version+flags(4) + entry_count(4) + N 个 1-indexed 样本号 */
function syncSamples(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i + 12 <= bytes.length; i++) {
    if (ascii(bytes, i) !== 'stss') continue;
    const count = view.getUint32(i + 8, false);
    return Array.from({ length: count }, (_, k) => view.getUint32(i + 12 + k * 4, false));
  }
  return [];
}

/** 取 MP4 顶层 mdat 的 payload（跳过 moov 预留 padding 的差异，只比样本数据） */
const mdatPayload = (bytes: Uint8Array): Uint8Array => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  while (offset + 8 <= bytes.byteLength) {
    const size = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    if (size < 8) break;
    if (type === 'mdat') return bytes.subarray(offset + 8, offset + size);
    offset += size;
  }
  throw new Error('mdat not found');
};

const audioBufferOf = (chunks: number): AudioBuffer => {
  const chunk = 960;
  const length = chunk * chunks;
  return {
    sampleRate: 48_000,
    numberOfChannels: 2,
    length,
    getChannelData: () => new Float32Array(length),
  } as unknown as AudioBuffer;
};

beforeEach(() => {
  vi.stubGlobal('VideoEncoder', FakeVideoEncoder);
  vi.stubGlobal('EncodedVideoChunk', FakeEncodedVideoChunk);
  vi.stubGlobal('AudioEncoder', FakeAudioEncoder);
  vi.stubGlobal('EncodedAudioChunk', FakeEncodedAudioChunk);
  vi.stubGlobal('AudioData', FakeAudioData);
});

afterEach(() => {
  FakeVideoEncoder.reset();
  FakeAudioEncoder.reset();
  vi.unstubAllGlobals();
});

describe('96 · 流式 MP4：标准非分片 + moov 前置（预留区 + free 填充）', () => {
  it('ftyp 起头、moov 在 mdat 之前、stss 与内存模式一致', async () => {
    const { bytes, sinkBytes } = await exportStreamed('mp4', 300, 60);
    expect(sinkBytes.byteLength).toBe(0); // 流式不把成片拼回内存

    expect(ascii(bytes, 4)).toBe('ftyp');
    const moov = boxIndex(bytes, 'moov');
    const mdat = boxIndex(bytes, 'mdat');
    expect(moov).toBeGreaterThan(0);
    expect(mdat).toBeGreaterThan(moov); // 播放器可以边下边放（fastStart 语义）
    expect(syncSamples(bytes)).toEqual([1, 121, 241]);
    // 预留区与 mdat 之间用 free 填充（说明走的是对象模式，不是 in-memory）
    const free = boxIndex(bytes, 'free');
    expect(free).toBeGreaterThan(moov);
    expect(free).toBeLessThan(mdat);
  });
});

describe('96 · 流式 WebM：随机位置回写后与内存模式逐字节一致', () => {
  it('同一批帧两种 target 产出完全相同（Cues / Duration 回填落在正确偏移）', async () => {
    const inMemory = await exportInMemory('webm', 45, 10);
    const { bytes } = await exportStreamed('webm', 45, 10);

    expect(bytes.byteLength).toBe(inMemory.byteLength);
    expect(Array.from(bytes)).toEqual(Array.from(inMemory));
  });
});

describe('96 · 流式写入端收到的都是「文件内绝对偏移」', () => {
  it('finalize 回写文件头时出现 position = 0 的写（不是顺序追加）', async () => {
    const { sink } = await exportStreamed('webm', 30, 10);
    expect(sink.writes.some((w) => w.position === 0)).toBe(true);
    // 全部写都落在文件范围内，且最终长度 = 最高 end
    for (const w of sink.writes) expect(w.position + w.byteLength).toBeLessThanOrEqual(sink.maxEnd);
  });
});

describe.each(['webm', 'mp4'] as const)('98 · %s + 音轨：出帧期就持续写出（不再把全片视频块囤到 addAudio）', (container) => {
  it('音频先编码只暂存；出帧阶段持续 onData；成片与内存模式样本数据一致', async () => {
    const fps = 10;
    const framesCount = 10;
    const audioChunks = 51; // 1 s / 20 ms + 1
    FakeVideoEncoder.frameDurationUs = Math.round(1_000_000 / fps);
    // MP4 的 StreamTargetWriter 最多攒 MAX_CHUNKS_AT_ONCE(2) 个 4 MiB chunk（外加 moov 预留的洞），
    // 5 帧 × 2 MiB 才足以在出帧期强制 flush；WebM 按 cluster 写，同样能写出去。
    FakeVideoEncoder.chunkBytes = 2 * 1024 * 1024;

    const target = new PositionalSink();
    const sink = await createVideoSink(
      sinkOptions(container, fps, {
        audioCodec: 'opus',
        audio: { sampleRate: 48_000, numberOfChannels: 2 },
        streaming: {
          onData: target.write,
          drain: async () => undefined,
          expectedVideoChunks: framesCount,
          expectedAudioChunks: audioChunks,
        },
      }),
    );

    await sink.addAudio(audioBufferOf(audioChunks));
    // 票 98 的核心：音频只进待交错队列，封装器还一字节没收到
    expect(target.writes.length).toBe(0);

    let writesDuringFrames = 0;
    for (const frame of frames(framesCount, fps)) {
      await sink.addFrame(frame);
      writesDuringFrames = Math.max(writesDuringFrames, target.writes.length);
    }
    expect(writesDuringFrames).toBeGreaterThan(0);

    await sink.finish();

    // 同一批 chunk、同一喂入顺序，内存模式的成片应与流式拼装结果逐字节一致
    const memorySink = await createVideoSink(
      sinkOptions(container, fps, {
        audioCodec: 'opus',
        audio: { sampleRate: 48_000, numberOfChannels: 2 },
      }),
    );
    await memorySink.addAudio(audioBufferOf(audioChunks));
    for (const frame of frames(framesCount, fps)) await memorySink.addFrame(frame);
    const inMemory = await memorySink.finish();
    const streamed = target.bytes();
    if (container === 'webm') {
      expect(streamed.byteLength).toBe(inMemory.byteLength);
      expect(Buffer.from(streamed).equals(Buffer.from(inMemory))).toBe(true);
    } else {
      // MP4 流式模式按 expected*Chunks 预留 moov（实际 moov 更小 ⇒ 头部会有 padding），
      // 不能逐字节比；但 mdat 里的样本数据与写入顺序必须完全一致。
      expect(streamed.byteLength).toBeGreaterThan(0);
      const streamedMdat = mdatPayload(streamed);
      const memoryMdat = mdatPayload(inMemory);
      // mp4-muxer 的流式 mdat 起始处会多一个 8 字节占位（64-bit size 预留），
      // 跳过它之后样本数据必须与内存模式完全一致。
      const prefix = streamedMdat.byteLength - memoryMdat.byteLength;
      expect(prefix).toBeGreaterThanOrEqual(0);
      expect(prefix).toBeLessThan(64 * 1024);
      expect(Buffer.from(streamedMdat.subarray(prefix)).equals(Buffer.from(memoryMdat))).toBe(true);
    }
  });
});
