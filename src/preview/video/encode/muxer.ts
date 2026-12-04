// 编码 + 封装（chart-preview 07；ADR-0016 §5）：WebCodecs `VideoEncoder` / `AudioEncoder` →
// `webm-muxer` / `mp4-muxer` → 一段内存字节（落盘交给 03 建的 `saveBinaryAs`）。
//
// **票 96 起另有流式封装**：长谱成片 ~1 GB，`ArrayBufferTarget` 的 2× 扩容 + `fastStart:'in-memory'`
// 会在末段把整片压在渲染进程内存里（用户 10 分钟 1080p 真机白屏）。传 `streaming` 时改用
// `StreamTarget({ chunked: true })` 边产边把分片交给外部写盘队列；mp4 用
// `fastStart: { expectedVideoChunks, expectedAudioChunks }` 在文件头预留 `moov`（仍是标准非分片 MP4）。
// 不传 `streaming` 的老路径行为不变（单测 / 浏览器内存兜底）。
//
// **不自写 EBML / ISOBMFF**（06 §5.5）：`webm-muxer` 5.1.4 与 `mp4-muxer` 5.2.2 都是 0 依赖
// 单文件 ESM（65 KB / 69 KB，gzip 12 / 14 KB）。两个库**按容器动态 import**，一次导出只付一份。
//
// 体积记账（票面要求记在 Comments）：
//   - `webm-muxer` 5.1.4 —— ESM 64,944 B / gzip 11,825 B
//   - `mp4-muxer`  5.2.2 —— ESM 69,011 B / gzip 14,345 B
//   - 运行时实际只加载当选容器那一份（动态 import），不是两份都进主包。
//
// 编码不是瓶颈（06 §5.3：入队 0.6–1.2 ms/帧，瓶颈是快照与光栅）⇒ 别指望降码率提速。
//
// **背压是内存闸门**（2026-10-11 现场故障修正）：往编码器里塞的帧不是"入队即消化"——
// 在途帧数 × 一帧位图（720p ≈ 3 MB / 1080p ≈ 8 MB）就是这条链的常驻内存，所以
// 上限 `MAX_ENCODE_QUEUE` 是**硬性的**：满了要**等编码器吐帧**，不能只"等一拍"。
// 旧写法在 Firefox（libvpx 比出帧慢）上把 30s@720p 的队列堆到 1511 帧、进程 RSS 6.2 GB
// （页面白屏 + 导出失败）；Chromium 软编上同一份活峰值只有 9。
import {
  CONTAINER_SPECS,
  EXPORT_AUDIO_CHANNELS,
  EXPORT_AUDIO_SAMPLE_RATE,
  frameDurationUs,
  muxerAudioCodecFor,
  type ContainerSpec,
  type VideoContainer,
} from './exportSpec';
import { audioChunkFrames } from './renderAudioTrack';
import { yieldToMainThread } from '../../static/exportPanels';
import { logger } from '../../../diagnostics/logger';

/**
 * 在途帧上限（常驻）：**已交给编码器、还没吐出来**的帧最多这么多。
 *
 * 它就是**内存上限**（在途帧数 × 一帧位图：720p ≈ 3 MB / 1080p ≈ 8 MB），所以它是硬性闸门：
 * 满了要**等编码器吐帧**，不是"等一拍"。
 *
 * 旧写法（`encodeQueueSize > 8` 时 `await sleepTick()`）只**限速**不限量 —— 编码器比出帧慢时
 * 队列照样无界增长：实测 Firefox 导出 30s@720p 时 `encodeQueueSize` 冲到 **1511**、进程 RSS 6.2 GB
 * （页面白屏 + 导出失败），同一份活在 Chromium 上峰值只有 9。**等一拍 ≠ 等编码器。**
 */
const MAX_ENCODE_QUEUE = 32;

/**
 * 周期关键帧的间隔（秒，票 63）。`latencyMode:'quality'` 让编码器自己挑 GOP，静态场景实测
 * 300 帧 / 5s 只吐 1 个 key chunk ⇒ 拖进度条 / 剪辑刮擦 / 缩略图都要从第 0 帧解码。
 * 每 2s 强制一次（60fps = 120 帧）把最坏解码量从整片压到 2s；再密会让关键帧体积吃掉码率。
 * `createVideoSink` 是 MP4 / WebM 共用的 ⇒ 两个容器一起受益。
 */
const KEY_FRAME_INTERVAL_SECONDS = 2;

/**
 * 等这么久**没有任何输出**就认定"它不会自己吐"，用 `flush()` 逼它吐（见 `createEncodeGate`）。
 *
 * 1 s 是"单帧编码慢于 1 秒"的分界：健康编码器 1080p 一帧也就几十毫秒量级，正常不会触发；
 * 真触发也只是多一次 flush（代价 = 那一段提前收 GOP），**换的是绝不死锁**。
 */
const STARVE_MS = 1000;

/**
 * `addAudio` 每喂这么多块让出一拍主线程（票 95）。
 *
 * 20 ms/块 ⇒ 每 5.12 s 音频让出一次；10 分钟音轨约 120 次。**不能改成"每块都让"**：
 * 块本身只有 960×2×4 ≈ 7.7 KB，让出太密（`setTimeout 0` 一拍的代价）反而拖慢编码。
 * 存在的理由：音频闸门不再每次假饥饿睡 1 s 后，这个循环里就没有别的让出点了，
 * 3 万块连续同步编会卡住取消按钮与进度重绘 1–3 s。
 */
const AUDIO_ENCODE_YIELD_EVERY = 256;

/**
 * 流式封装的分片大小（票 96）：4 MiB。
 *
 * `StreamTarget({ chunked: true })` 内部最多驻留 2 块（≤ 8 MiB）；每块交给外部写队列时
 * 渲染进程只多一份 4 MiB 的复制，1 GB 成片约 250 次写 —— 内存与 IPC 往返都均衡。
 */
const STREAM_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * 传给封装库的「预期 chunk 数」上界（票 96）。
 *
 * mp4-muxer 的 `fastStart` 对象模式按它预留 `moov` 空间；估小了 `finalize()` 里
 * `free(mdatPos - pos)` 会变负、破坏文件（见 `mp4-muxer.mjs` 的 `remainingBytes`）。
 * 留 10% + 64 的余量，只多占极少 `free` 填充。
 */
export function chunkBudget(expected: number): number {
  const n = Number.isFinite(expected) && expected > 0 ? expected : 0;
  // 用整数运算算 10%（`n * 1.1` 会引入浮点尾巴，如 100 → 110.00000000000001）
  return Math.ceil((n * 11) / 10) + 64;
}

/**
 * 一条编码通道的背压闸门（视频 / 音频各一条）。
 *
 * 常驻上限 = `MAX_ENCODE_QUEUE`（满了**等编码器吐**，不是"等一拍"）。
 * 等不到就 `flush()` —— **这就是"不死锁"的根据**：`flush()` 保证把已提交的都吐出来，
 * 所以"在途 ≥ 上限"这个状态一定能被打破。
 *
 * 反面教材（2026-10-11 用户现场）：早先的退让只是"把上限翻倍后重等"，一旦涨到封顶值，
 * `while (在途 >= 上限)` 就永远成立 ⇒ 导出**挂死在进度条最后**、取消也无效（取消只在出帧循环里查）。
 * 别再用"放宽上限"当兜底：放宽不产生输出，只有 flush 会。
 */
function createEncodeGate(
  inFlight: () => number,
  flush: () => Promise<void>,
  /**
   * 入队前的对账（票 95；只有音频通道传）。返回 `true` = 已把"在途"同步成编码器的
   * 真实队列深度（此时一定 < `MAX_ENCODE_QUEUE`）⇒ 调用方直接重查条件，**不进** `STARVE_MS`。
   *
   * 为什么需要它：`addAudio` 按 960 采样一块喂（20 ms，照 Opus 帧长），而 AAC 一帧是
   * **1024 采样** ⇒ 每 16 块输入只换回 15 个输出，约 6% 的输入永远不会按 1:1 归还计数。
   * 残渣攒满上限后旧逻辑硬睡 1 s 再 `flush()` 兜底：10 分钟音轨纯睡 60 次 ≈ 1 分钟
   * （2026-12-04 用户真机：`audioEncode` 反而比「合成声音」还慢）。
   *
   * 只有 `encodeQueueSize >= MAX_ENCODE_QUEUE`（编码器真的在背压）或读不到它
   * （非 `number`，如某些浏览器 / 测试替身）才返回 `false`，回落等待 + 超时 `flush()`。
   */
  reconcile?: () => boolean,
): {
  wait: () => Promise<void>;
  output: () => void;
  close: () => void;
} {
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const waiters: Array<(gotOutput: boolean) => void> = [];

  const release = (gotOutput: boolean): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const pending = waiters.splice(0);
    for (const resolve of pending) resolve(gotOutput);
  };

  return {
    async wait(): Promise<void> {
      while (!closed && inFlight() >= MAX_ENCODE_QUEUE) {
        // 先对账：编码器手上没压着活 ⇒ "在途"只是非 1:1 帧长留下的记账残渣，别为它白等
        if (reconcile?.()) continue;
        const gotOutput = await new Promise<boolean>((resolve) => {
          waiters.push(resolve);
          // 只有一个定时器：第一个等的人设上，吐帧 / 超时时清掉
          timer ??= setTimeout(() => release(false), STARVE_MS);
        });
        // 它不自己吐（起搏不够深 / 要攒一批才吐 / 只在 flush 时吐）⇒ 逼它吐，别死等
        if (!gotOutput && !closed) await flush();
      }
    },
    output(): void {
      release(true);
    },
    close(): void {
      closed = true;
      release(false);
    },
  };
}

/** 不可用时的原因（UI 文案按它分档，不静默失败） */
export type UnsupportedReason =
  /** 这台机器没有 WebCodecs（老浏览器 / 非安全上下文） */
  | 'missing'
  /** 视频 codec 全不支持 */
  | 'video'
  /** 音频 codec 全不支持 */
  | 'audio';

export interface ContainerSupport {
  container: VideoContainer;
  ok: boolean;
  videoCodec?: string;
  audioCodec?: string;
  reason?: UnsupportedReason;
}

export interface ProbeInput {
  width: number;
  height: number;
  fps: number;
  /**
   * 无音轨（静音导出）时传 null：不探音频编码器。
   * `codecs` = 只用这几个 codec 探（省略 = 用容器候选表全量）。
   * 探"这台机器能不能出真 mp4"时传 `AAC_AUDIO_CODECS`：AAC 不可用 ⇒ 本次判不支持，
   * 由编排层退到 webm，而不是产出 mp4 + Opus 那个兼容面更窄的混合体。
   */
  audio: { sampleRate: number; numberOfChannels: number; codecs?: readonly string[] } | null;
}

/** 按候选表试 `isConfigSupported`，第一个通过的当选（H.264 的偶数边长门槛在这一步才会暴露） */
export async function probeContainer(spec: ContainerSpec, input: ProbeInput): Promise<ContainerSupport> {
  if (typeof VideoEncoder === 'undefined' || typeof AudioEncoder === 'undefined') {
    return { container: spec.id, ok: false, reason: 'missing' };
  }
  let videoCodec: string | undefined;
  for (const codec of spec.videoCodecs) {
    const res = await VideoEncoder.isConfigSupported({
      codec,
      width: input.width,
      height: input.height,
      framerate: input.fps,
    });
    if (res.supported === true) {
      videoCodec = codec;
      break;
    }
  }
  if (!videoCodec) return { container: spec.id, ok: false, reason: 'video' };

  let audioCodec: string | undefined;
  if (input.audio) {
    for (const codec of input.audio.codecs ?? spec.audioCodecs) {
      const res = await AudioEncoder.isConfigSupported({
        codec,
        sampleRate: input.audio.sampleRate,
        numberOfChannels: input.audio.numberOfChannels,
      });
      if (res.supported === true) {
        audioCodec = codec;
        break;
      }
    }
    if (!audioCodec) return { container: spec.id, ok: false, reason: 'audio', videoCodec };
  }

  return { container: spec.id, ok: true, videoCodec, audioCodec };
}

export interface VideoSinkOptions {
  spec: ContainerSpec;
  /** `probeContainer` 选出来的视频 codec */
  videoCodec: string;
  /** null = 静音导出（容器里没有音轨） */
  audioCodec: string | null;
  width: number;
  height: number;
  fps: number;
  bitrate: number;
  audio: { sampleRate: number; numberOfChannels: number } | null;
  /**
   * 取消判定（chart-preview 33）：出帧循环里的取消只在帧边界查一次，而**等背压 / 切音轨**
   * 这两处都可能停住 ⇒ 也要在这里查，否则取消钮形同虚设（用户现场："卡在 2100/2100，点取消没反应"）。
   */
  isCancelled?: () => boolean;
  /**
   * 流式封装（票 96）：给了它就不在内存里囤成片字节，改用 `StreamTarget` 边产边写。
   *
   * **必须给 `expectedVideoChunks`**（mp4 的对象模式 `fastStart` 要据此预留 `moov` 上界，
   * 内部会加安全余量）；不给 / 非法则保持原 `ArrayBufferTarget` + `fastStart: 'in-memory'`
   * —— 既有单测（`VideoKeyFrames` / `ChunkDuration`）与浏览器兜底都走这条。
   */
  streaming?: {
    /**
     * 分片就绪（`StreamTarget.onData`，同步回调；`position` 是文件内绝对偏移）。
     * `data` 是底层块缓冲的 **`subarray` 视图**（`byteOffset` 可能非 0）——
     * 消费侧必须按 `Uint8Array` 视图复制 / 读取，**严禁直接读 `data.buffer`**。
     */
    onData: (data: Uint8Array, position: number) => void;
    /**
     * 等写队列排空（背压）：`addFrame` 每帧、`addAudio` 每 256 块、`finish()` 收尾各调一次。
     * 抛错 = 写盘失败（域层映成 `failure: 'save'`）。**流式必须给**：没有背压就会把分片
     * 无限堆在写队列里，正是票 96 要消掉的内存峰值。
     */
    drain: () => Promise<void>;
    /** 预期视频 chunk 数（= 总帧数；内部加安全余量） */
    expectedVideoChunks: number;
    /** 预期音频 chunk 数（无音轨可不传；内部加安全余量） */
    expectedAudioChunks?: number;
  };
}

export interface VideoSink {
  /**
   * 编码一帧（帧由 `frameDriver` 建好，调完即 `close()`）。
   * 票 98：视频 chunk 输出时先把时间戳不晚于它的待交错音频块写进封装，再写视频块。
   */
  addFrame(frame: VideoFrame): Promise<void>;
  /**
   * 编码整条音轨（切块喂 `AudioEncoder`）。
   * 票 98：编码结果先留在内部待交错队列，由 `addFrame` 按视频 chunk 时间戳逐步写入封装；
   * 调用方可以在这之后立刻释放 `AudioBuffer`（10 分钟轨 ~237 MB）。
   * `onProgress`（票 94 阶段 2）：每约 1% 报一次「已交给编码器的采样 / 总采样」，
   * 终值必到总采样（编码器最后一吐在 `finish()` 的 flush，属 `muxing` 段）；静音导出不回调。
   */
  addAudio(
    buffer: AudioBuffer,
    onProgress?: (doneSamples: number, totalSamples: number) => void,
  ): Promise<void>;
  /**
   * 收尾：先 flush 音频（吐完尾块），再 flush 视频（输出时逐步排空音频），
   * 最后排空剩余音频并 finalize 封装（票 98）。
   * 内存模式返回文件字节；流式模式返回空字节（成片已分片写出，体积由外部写入器报），
   * 且**返回前一定等写队列排空**（票 96：`saving` 阶段不得早于最后一片落盘）。
   */
  finish(): Promise<Uint8Array>;
  /** 中途放弃（取消 / 失败）：关掉编码器，不产出文件 */
  abort(): void;
}

/** 两个封装库形状一致（`Muxer` + `ArrayBufferTarget` / `StreamTarget`），按容器动态取 */
interface MuxerLike {
  addVideoChunk(chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata): void;
  addAudioChunk(chunk: EncodedAudioChunk, meta?: EncodedAudioChunkMetadata): void;
  finalize(): void;
}
interface MuxerModule {
  Muxer: new (options: Record<string, unknown>) => MuxerLike;
  ArrayBufferTarget: new () => { buffer: ArrayBuffer };
  StreamTarget: new (options: {
    onData: (data: Uint8Array, position: number) => void;
    chunked: boolean;
    chunkSize: number;
  }) => unknown;
}

/** 已编码、待与视频按时间戳交错写入封装库的音频块（票 98） */
interface PendingAudioChunk {
  chunk: EncodedAudioChunk;
  meta?: EncodedAudioChunkMetadata;
}

/**
 * 交给封装库之前把 `chunk.duration` 兜成合法值（票 64）。
 *
 * WebCodecs 的 `EncodedVideoChunk.duration` / `EncodedAudioChunk.duration` 是**可选**属性：
 * 输入帧不给 duration 时，Chromium 输出 0、Edge 输出 undefined / null。`mp4-muxer@5.2.2`
 * 的 `addVideoChunkRaw` / `addAudioChunkRaw` 断言「有限非负实数」，缺一个就整票失败；
 * 0 虽能过断言，写进 MP4 却是全帧零时长（票 63 的播放异常同源）⇒ 一并回退。
 *
 * 用 Proxy 覆盖这一次读取而不是重建 chunk：保留原对象身份（`instanceof EncodedVideoChunk`
 * 要过）、不碰 `copyTo` 的字节，也不要求环境里有 chunk 构造器。合法的 > 0 值原样返回。
 * WebM 不读 duration，包装无副作用。
 */
export function withValidDuration<T extends EncodedVideoChunk | EncodedAudioChunk>(
  chunk: T,
  fallbackUs: number,
): T {
  const d = chunk.duration;
  if (typeof d === 'number' && Number.isFinite(d) && d > 0) return chunk;
  return new Proxy(chunk, {
    get(target, prop) {
      if (prop === 'duration') return fallbackUs;
      const value = Reflect.get(target, prop);
      // 原生 chunk 的方法要求 this 是真 chunk，不能让 Proxy 顶上去
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}


/**
 * 建一条编码 / 封装的槽。
 * 抛出即失败（编码器不可用应先走 `probeContainer`）；`abort()` 后不再产出文件。
 */
export async function createVideoSink(opts: VideoSinkOptions): Promise<VideoSink> {
  const mod = (await import(
    opts.spec.id === 'webm' ? 'webm-muxer' : 'mp4-muxer'
  )) as unknown as MuxerModule;
  const streaming = opts.streaming;
  // 票 96：流式模式必须给出合法上界 —— 估小 / 缺失会让 mp4 的 moov 预留不足
  // （`free(mdatPos - pos)` 变负破坏文件，或在第 N 个 chunk 处直接抛错），宁可开跑前就拒绝。
  if (streaming && !(Number.isFinite(streaming.expectedVideoChunks) && streaming.expectedVideoChunks > 0)) {
    throw new Error('流式封装需要合法的 expectedVideoChunks');
  }
  if (
    streaming
    && opts.audioCodec
    && opts.audio
    && !(Number.isFinite(streaming.expectedAudioChunks) && (streaming.expectedAudioChunks ?? 0) > 0)
  ) {
    throw new Error('流式封装带音轨时需要合法的 expectedAudioChunks');
  }
  const target = streaming
    ? new mod.StreamTarget({
      onData: streaming.onData,
      chunked: true,
      chunkSize: STREAM_CHUNK_BYTES,
    })
    : new mod.ArrayBufferTarget();
  const muxerOptions: Record<string, unknown> = {
    target,
    video: {
      codec: opts.spec.muxerCodec.video,
      width: opts.width,
      height: opts.height,
      frameRate: opts.fps,
    },
  };
  if (opts.audioCodec && opts.audio) {
    muxerOptions.audio = {
      // `mp4a.40.2` 之类是 WebCodecs 的说法，封装库要的是 `'aac' | 'opus'`
      codec: muxerAudioCodecFor(opts.spec, opts.audioCodec),
      numberOfChannels: opts.audio.numberOfChannels,
      sampleRate: opts.audio.sampleRate,
    };
  }
  // mp4 要显式的 fastStart；webm 没有这一项。
  // 'in-memory' = 元数据前置、内存里囤全片；对象模式 = 预留 moov、分片流式写出（票 96）
  if (opts.spec.id === 'mp4') {
    muxerOptions.fastStart = streaming
      ? {
        expectedVideoChunks: chunkBudget(streaming.expectedVideoChunks),
        ...(muxerOptions.audio
          ? { expectedAudioChunks: chunkBudget(streaming.expectedAudioChunks as number) }
          : {}),
      }
      : 'in-memory';
  }
  const muxer = new mod.Muxer(muxerOptions);

  /** 帧间隔（μs）：chunk.duration 缺省 / 非法时的回退值；音频按一块的采样数折算（票 64） */
  const frameUs = frameDurationUs(opts.fps);
  const audioChunkUs = opts.audio
    ? Math.max(1, Math.round((audioChunkFrames(opts.audio.sampleRate) * 1_000_000) / opts.audio.sampleRate))
    : frameUs;

  let closed = false;
  let failure: Error | null = null;

  /**
   * 在途帧数（已交给编码器、还没吐出来的）。**在途 = 内存**，所以它是硬性上限：
   * 见 `MAX_ENCODE_QUEUE` 的文件头 —— 旧实现靠"等一拍"限速，慢编码器上会涨到 GB 级。
   */
  let videoInFlight = 0;
  let audioInFlight = 0;
  /** 闸门在编码器建好之后装配（`fail` 早于它被引用，故用 `let`；实际调用都在构造之后） */
  let videoGate: ReturnType<typeof createEncodeGate> | null = null;
  let audioGate: ReturnType<typeof createEncodeGate> | null = null;
  const fail = (e: Error) => {
    if (failure === null) {
      // 原始错误在当刻就落日志：别只留到编排层兜底 catch 的那一行（票 64）
      logger.error('[preview]', '编码/封装失败', {
        container: opts.spec.id,
        videoCodec: opts.videoCodec,
        message: e.message,
        stack: e.stack,
      });
    }
    failure ??= e;
    // 出错也必须把等背压的放行，否则调用方永远挂在这里
    videoGate?.close();
    audioGate?.close();
  };

  /**
   * 已编码、待与视频交错写入封装库的音频块（票 98）。
   *
   * 不在 `AudioEncoder.output` 里直接 `muxer.addAudioChunk`：WebM 声明音轨后，
   * 只有 `videoChunk.timestamp <= _lastAudioTimestamp` 才立即写视频块，否则全量压进
   * `_videoChunkQueue`。音频若等出帧结束才喂，出帧期视频块会全部驻留 JS 堆
   * （10 分钟 1080p ≈ 1 GB）。这里先只编码暂存，视频 output 回调按 chunk 时间戳
   * 逐步排空 ⇒ 两个容器都是真音画交错，WebM 队列只剩编码器 lookahead 的量级。
   *
   * 暂存的是**编码后**的音频（10 分钟 Opus ≈ 10–30 MB），237 MB 的 `AudioBuffer`
   * 在 `addAudio` 返回后就能由调用方释放。
   */
  let pendingAudio: PendingAudioChunk[] = [];
  let pendingAudioHead = 0;

  /**
   * 排空待交错音频：给了 `timestampUs` 就只写时间戳不晚于它的块（视频 output 每块调一次），
   * 不给就全写完（`finish` 收尾）。
   */
  const drainAudio = (timestampUs?: number): void => {
    while (
      pendingAudioHead < pendingAudio.length
      && (timestampUs === undefined || pendingAudio[pendingAudioHead]!.chunk.timestamp <= timestampUs)
    ) {
      const { chunk, meta } = pendingAudio[pendingAudioHead++]!;
      muxer.addAudioChunk(withValidDuration(chunk, audioChunkUs), meta);
    }
    if (timestampUs === undefined) {
      pendingAudio = [];
      pendingAudioHead = 0;
      return;
    }
    // 头指针避免 `shift()` 的 O(n) 搬移；已写出的前缀攒够一批再统一释放
    if (pendingAudioHead >= 1024 && pendingAudioHead * 2 >= pendingAudio.length) {
      pendingAudio = pendingAudio.slice(pendingAudioHead);
      pendingAudioHead = 0;
    }
  };

  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => {
      // 夹在 0：对账后仍可能有多余的输出在路上，别让计数变成负数（那会短暂放大闸门）
      videoInFlight = Math.max(0, videoInFlight - 1);
      videoGate?.output();
      try {
        // 票 98：先写它时间戳之前的音频块，再写视频块 ⇒ 真交错，且 WebM 不会把视频块囤起来
        drainAudio(chunk.timestamp);
        muxer.addVideoChunk(withValidDuration(chunk, frameUs), meta);
      } catch (e) {
        fail(e instanceof Error ? e : new Error(String(e)));
      }
    },
    error: fail,
  });
  videoEncoder.configure({
    codec: opts.videoCodec,
    width: opts.width,
    height: opts.height,
    bitrate: opts.bitrate,
    framerate: opts.fps,
    // 离线导出不赶实时：'quality' 让编码器自己挑 B 帧结构
    latencyMode: 'quality',
  });

  const audioEncoder =
    opts.audioCodec && opts.audio
      ? new AudioEncoder({
        output: (chunk, meta) => {
          audioInFlight = Math.max(0, audioInFlight - 1);
          audioGate?.output();
          // 票 98：只暂存；真正写入由视频 output / finish 按时间戳驱动
          pendingAudio.push({ chunk, meta });
        },
        error: fail,
      })
      : null;
  if (audioEncoder && opts.audio) {
    audioEncoder.configure({
      codec: opts.audioCodec!,
      sampleRate: opts.audio.sampleRate,
      numberOfChannels: opts.audio.numberOfChannels,
    });
  }

  // 两个编码器都建好了 ⇒ 装配闸门（`recover()` 是"不死锁"的兜底）
  /**
   * 等不到输出时的兜底。两条路，先便宜的对账、再贵的逼吐：
   *
   * 1. **对账**（`encodeQueueSize` < 上限，或读不到就跳过）：编码器手上没压着活 ⇒
   *    "在途"只是我们**按输入:输出 1:1 记账**留下的残渣。音频编码器不是 1:1：AAC 一帧
   *    1024 采样、而 `addAudio` 按 960 采样一块喂，约 6% 的输入不会变成输出 ⇒ 计数只涨不还。
   *    真编码器自己是健康的，把账清回 0 即可（不打乱 GOP，也不多花时间）。
   * 2. **逼吐**（`flush()` + 清账）：编码器确实压着活却不吐（起搏不够深 / 要攒一批），
   *    `flush()` 的语义保证"已提交的都处理完" ⇒ 它手上的账清空，我们也必须清回 0。
   *
   * 用户现场（2026-10-11，chart-preview 33）：第 1 条缺失 ⇒ 残渣把闸门吊死在
   * 「2100 / 2100 帧」那一条上（每秒 flush 一次、永远等不满），而 cancel 是好的。
   */
  const recover = async (encoder: VideoEncoder | AudioEncoder, clear: () => void): Promise<void> => {
    const queued = (encoder as { encodeQueueSize?: number }).encodeQueueSize;
    if (typeof queued !== 'number' || queued < MAX_ENCODE_QUEUE) {
      clear();
      return;
    }
    try {
      await encoder.flush();
    } catch (e) {
      fail(e instanceof Error ? e : new Error(String(e)));
    }
    clear();
  };
  videoGate = createEncodeGate(() => videoInFlight, () =>
    recover(videoEncoder, () => {
      videoInFlight = 0;
    }),
  );
  audioGate = createEncodeGate(
    () => audioInFlight,
    () =>
      audioEncoder
        ? recover(audioEncoder, () => {
          audioInFlight = 0;
        })
        : Promise.resolve(),
    // 票 95：音频帧长由编码器定（AAC 1024 / Opus 960），我们按 960 一块喂 ⇒ 计数会漂。
    // 编码器手上没压活时把账对回真实队列；真压着活（或读不到队列深度）才走等待 + flush。
    () => {
      if (!audioEncoder) return false;
      const queued = (audioEncoder as { encodeQueueSize?: number }).encodeQueueSize;
      if (typeof queued !== 'number' || queued >= MAX_ENCODE_QUEUE) return false;
      audioInFlight = queued;
      return true;
    },
  );

  /** 已入队帧数：首帧 + 每 2s 强制关键帧，其余交给编码器自己挑 */
  let queuedFrames = 0;
  /**
   * 按**帧数**取模而不是按 `frame.timestamp`：导出本来就是固定帧率逐帧出帧
   * （`frameDriver` 的 `frameTimestampUs`），`queuedFrames` 已在数帧，少一处浮点/时间戳分歧。
   * 上游 `buildExportTimeline` 保证 fps 有限且 > 0。
   */
  const keyFrameIntervalFrames = Math.max(1, Math.round(opts.fps * KEY_FRAME_INTERVAL_SECONDS));
  /** 取消：等背压时也要查（否则导出挂在最后一帧、取消钮形同虚设） */
  const isCancelled = (): boolean => opts.isCancelled?.() === true;
  const cancelledNow = (): boolean => {
    if (!isCancelled()) return false;
    abort();
    return true;
  };

  function abort(): void {
    if (closed) return;
    closed = true;
    // 等背压的那一帧也要退出（否则取消后导出永不返回）
    videoGate?.close();
    audioGate?.close();
    // 票 98：待交错音频不再需要（取消 / 失败不产出半个文件），立刻释放
    pendingAudio = [];
    pendingAudioHead = 0;
    // 关了就不再产出：未 flush 的队列随编码器一起丢（取消不该写出半个文件）
    videoEncoder.close();
    audioEncoder?.close();
  }

  return {
    async addFrame(frame): Promise<void> {
      if (closed || failure) throw failure ?? new Error('导出已取消');
      if (cancelledNow()) throw new Error('导出已取消');
      // 背压：在途满就**等编码器吐帧**（不是等一拍）；上限即内存上限
      await videoGate.wait();
      if (cancelledNow()) throw new Error('导出已取消');
      if (closed || failure) throw failure ?? new Error('导出已取消');
      videoEncoder.encode(frame, { keyFrame: queuedFrames % keyFrameIntervalFrames === 0 });
      queuedFrames++;
      videoInFlight++;
      // 票 96：帧边界等流式写队列排空（封装分片在这之后才算真的离开渲染进程）。
      // 内存模式没有 streaming ⇒ 零开销。
      if (opts.streaming) await opts.streaming.drain();
    },
    async addAudio(buffer, onProgress): Promise<void> {
      if (!audioEncoder || closed || failure) return;
      const sampleRate = buffer.sampleRate;
      const channels = Math.max(1, buffer.numberOfChannels);
      const chunk = audioChunkFrames(sampleRate);
      const totalSamples = buffer.length;
      // 每约 1% 回调一次：块（20 ms）远小于它 ⇒ 按累计跨过阈值才报，
      // 回调次数 ≈ 100，不随音轨长度（块数）膨胀（票 94 阶段 2）。
      const reportEvery = Math.max(chunk, Math.ceil(totalSamples / 100));
      let reportedSamples = 0;
      /** 已入队块数：音频闸门不再每次假饥饿睡 1 s 后，这里是循环里唯一的让出节奏（票 95） */
      let blocks = 0;
      const planes: Float32Array[] = [];
      for (let c = 0; c < channels; c++) planes.push(buffer.getChannelData(c));
      for (let offset = 0; offset < buffer.length; offset += chunk) {
        if (closed || failure) return;
        if (cancelledNow()) return;
        // 同一套背压（块比帧小得多，但"等一拍"同样挡不住慢编码器）
        await audioGate.wait();
        if (cancelledNow()) return;
        if (closed || failure) return;
        const n = Math.min(chunk, buffer.length - offset);
        // 'f32-planar'：整块 = 各声道平面首尾相接（AudioData 的要求）
        const data = new Float32Array(n * channels);
        for (let c = 0; c < channels; c++) data.set(planes[c]!.subarray(offset, offset + n), c * n);
        const audio = new AudioData({
          format: 'f32-planar',
          sampleRate,
          numberOfFrames: n,
          numberOfChannels: channels,
          timestamp: Math.round((offset * 1_000_000) / sampleRate),
          data,
        });
        audioEncoder.encode(audio);
        audioInFlight++;
        audio.close();
        const doneSamples = offset + n;
        // 终值必报（末块可能没跨过 1% 的阈值）：卡片要能真的走到 100%
        if (onProgress && (doneSamples - reportedSamples >= reportEvery || doneSamples === totalSamples)) {
          reportedSamples = doneSamples;
          onProgress(doneSamples, totalSamples);
        }
        // 分片让出（票 95）：3 万块（10 分钟）连续同步编会卡住取消按钮与进度重绘。
        // 末块不让出（后面就是返回），让出间隔见 `AUDIO_ENCODE_YIELD_EVERY`。
        if (++blocks % AUDIO_ENCODE_YIELD_EVERY === 0) {
          // 票 96：保持让出节奏；票 98 起音频块只暂存（出帧时才写封装），队列通常为空，
          // 这里的 drain 是廉价兜底（也覆盖「先出帧后 addAudio」的旧顺序调用方）
          if (opts.streaming) await opts.streaming.drain();
          if (closed || failure) return;
          await yieldToMainThread();
        }
      }
    },
    async finish(): Promise<Uint8Array> {
      if (failure) throw failure;
      if (closed) throw new Error('导出已取消');
      // 票 98：先把音频编码器的尾块全部吐进待交错队列，再 flush 视频。
      // 视频 output 会按每个 chunk 的时间戳排空音频；最后再排空片尾剩余音频。
      // 顺序反过来（先 flush 视频、再拿到音频尾块）时，WebM 的 `_writeBlock` 对
      // `relativeTimestamp < 0` 是**静默丢弃**，片尾几块音频可能落在当前 cluster 之前被丢掉。
      if (audioEncoder) await audioEncoder.flush().catch(fail);
      if (failure) throw failure;
      await videoEncoder.flush().catch(fail);
      if (failure) throw failure;
      try {
        drainAudio();
      } catch (e) {
        fail(e instanceof Error ? e : new Error(String(e)));
      }
      if (failure) throw failure;
      muxer.finalize();
      abort();
      if (opts.streaming) {
        // 票 96：finalize() 会把尾部（webm 的 Cues / mp4 回跳到文件头的 moov）同步交给 onData，
        // 这里必须等它们真的落完才让调用方进 `saving`（系统保存框）。
        await opts.streaming.drain();
        return new Uint8Array(0);
      }
      return new Uint8Array((target as { buffer: ArrayBuffer }).buffer);
    },
    abort,
  };
}

/** 默认音频轨参数（Opus 48 kHz 立体声） */
export const DEFAULT_AUDIO_TRACK = {
  sampleRate: EXPORT_AUDIO_SAMPLE_RATE,
  numberOfChannels: EXPORT_AUDIO_CHANNELS,
} as const;

/** 容器规格表（编排层要按容器取 spec） */
export { CONTAINER_SPECS };
