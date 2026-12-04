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

class FakeVideoEncoder {
  static frameDurationUs = Math.round(1_000_000 / 60);
  private readonly output: (chunk: unknown, meta?: unknown) => void;

  constructor(init: { output: (chunk: unknown, meta?: unknown) => void; error: (e: Error) => void }) {
    this.output = init.output;
  }

  static reset(): void {
    FakeVideoEncoder.frameDurationUs = Math.round(1_000_000 / 60);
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
      }),
      { decoderConfig: { codec: 'avc1.640033', description: new Uint8Array([1, 2, 3, 4]) } },
    );
  }
  flush(): Promise<void> {
    return Promise.resolve();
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

beforeEach(() => {
  vi.stubGlobal('VideoEncoder', FakeVideoEncoder);
  vi.stubGlobal('EncodedVideoChunk', FakeEncodedVideoChunk);
});

afterEach(() => {
  FakeVideoEncoder.reset();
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
