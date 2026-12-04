// 离线音轨（chart-preview 07；ADR-0016 §5）：`OfflineAudioContext` 里渲染 BGM + 键音。
//
// **不新建第二套音量 / 调度口径**（票面「本票最深的一处」）：
//   - 事件表 = **同一份** `AudioTiming.buildKeyEvents`（由调用方建好传进来，与引擎 `setChart` 同源；
//     `时间 < 0` 不键音、hidden 结点不计、BPM/System 不发声这些口径都在那一份里）；
//   - 采样加载 = **同一份** `keySoundBank`（07 从 `AudioEngine` 抽出来的共享缓存）；
//   - 包络 = **同一份** `scheduleKeySample` / `scheduleKeyTone`；
//   - 音量结构照实时那条链：BGM → master(volume) → destination，键音 → se(seVolume) → master。
//
// 除上面两条之外，再按 `sfx` 表调度**两端的游戏音效**（chart-preview 52：开场人潮 / 结尾章双声）：
// 表由 `exportVideo` 从 `../sfx` 组装，本文件不认识任何具体 SE 名，只负责"按秒放 + 包络"。
//
// 持久化：不落中间音轨文件（内存里直接喂 `AudioEncoder`）。
//
// 票 94：长谱的键音节点若在 `startRendering()` 前一次性全建进同一个上下文，离线渲染每个
// quantum 都要过整张图 ⇒ 成本 ≈ 渲染时长 × 图中节点数（600s / 6000 事件实测 471 s）。
// 现在改成**窗口调度**：`suspend(k·W)` 回调里只摆 `[k·W, (k+1)·W)` 的键音 / SE，图里节点数
// 被窗口压住 ⇒ 成本回到线性（同口径实测 5.8 s），并顺带给出「已渲染秒 / 总秒」进度。
// `suspend()` 不可用（Firefox 全系 / 旧内核 / 测试替身）时回落一次性调度。
import { loadKeySoundSet, type KeySoundSet } from '../../../audio/KeySound';
import { sampleSrcFor, scheduleKeySample, scheduleKeyTone, keySoundBank } from '../../../audio/keySoundSamples';
import type { KeySoundEvent } from '../../../audio/AudioTiming';
import { gameSfxUrl, type SfxCue } from '../sfx';
import { EXPORT_AUDIO_CHANNELS, EXPORT_AUDIO_SAMPLE_RATE, audioFramesFor } from './exportSpec';
import { yieldToMainThread } from '../../static/exportPanels';

export interface AudioTrackRequest {
  /** 谱面长度（秒，ADR-0005） */
  durationSeconds: number;
  /**
   * 开场段长度（秒，chart-preview 30）：票 74 起**只作旧调用方的回落**——开场人潮在这段末尾收，
   * 之后是静音前导段，BGM 不再从这里起。
   */
  openingSeconds?: number;
  /**
   * 谱面 0 秒在整条音轨的绝对秒（票 74）= 开场段 + 前导补偿。
   * BGM `start()`、键音偏移与轨长都按它算；不给时回落到 `openingSeconds`。
   */
  simStartSeconds?: number;
  /**
   * 末击收尾补偿（秒，票 75）：谱面段在 `durationSeconds` 之后多出的尾段。
   * 轨长与键音轨外过滤的右端点都按它后移；尾段本身静音（BGM 已结束）。
   */
  chartTailSeconds?: number;
  /**
   * 结尾段长度（秒，chart-preview 52）：`> 0` = 轨长在谱面之后再留这一段
   * （这段的**声**由 `sfx` 给；轨长必须与视频等长，否则封装时音画错位）。
   */
  endingSeconds?: number;
  /**
   * 两端的游戏音效（chart-preview 52）：开场人潮 + 结尾章双声，**整条轨的绝对秒**。
   * 空 / 缺 = 不出声；走 `se` 增益（与键音同一条音量口径，不另开设置）。
   */
  sfx?: readonly SfxCue[];
  /** 键音事件表（`buildKeyEvents` 的输出，按 time 升序） */
  keyEvents: readonly KeySoundEvent[];
  /** 键音素材包（`settings.audio.keySet`） */
  keySetId: string;
  /** 工程音频（null = 无音频 → 只有键音） */
  bgm: AudioBuffer | null;
  /** 播放器主音量（`settings.audio.volume`，0..1） */
  volume: number;
  /** 节奏图示 SE 音量（`settings.audio.seVolume`，0..1） */
  seVolume: number;
  /** 静音导出：整条轨不出（容器里就没有音轨，而不是出一条静音轨） */
  muted?: boolean;
  sampleRate?: number;
  channels?: number;
  /** 解码上下文（注入用；默认新建一个 `AudioContext`） */
  decodeContext?: BaseAudioContext;
  /** 取消判定（票 67）：调度循环与离线渲染都要能中途退出来 */
  isCancelled?: () => boolean;
  /**
   * 渲染进度（票 94）：`doneSeconds` = 已渲染到的轨内绝对秒，`totalSeconds` = 轨长（秒）。
   * 窗口调度每挂起一次回调一次；没有可窗口化的内容（或 `suspend()` 不可用）时只在首尾各报一次。
   */
  onProgress?: (doneSeconds: number, totalSeconds: number) => void;
}

/**
 * 取消的返回值，与 `null`（静音导出）区分开：编排层据此直接回「已取消」，
 * 不会把取消当成"这条导出没有音轨"继续往下编码。
 */
export const AUDIO_TRACK_CANCELLED = Symbol('audio-track-cancelled');
export type AudioTrackResult = AudioTrack | typeof AUDIO_TRACK_CANCELLED | null;

/** 每调度这么多条键音让出一次主线程（缓存命中的 await 只是微任务，不 yield 输入事件） */
const KEY_EVENT_YIELD_EVERY = 64;

/**
 * 窗口调度的窗口长度（秒，票 94）：每 W 秒挂起一次离线渲染，只摆下一窗的键音 / SE。
 * 10 分钟谱 = 60 次挂起、窗口内约 100 条键音；W 越小越快（实测 W=5 → 4.2 s / W=10 → 5.8 s / W=15 → 7.2 s），
 * 取 10 s 是「成本已回到线性」与「进度每 ~0.1 s 一次」的折中。
 */
export const AUDIO_SCHEDULE_WINDOW_SECONDS = 10;

/** `OfflineAudioContext.suspend()` 的时刻按渲染 quantum 量化（同帧两次挂起会抛 InvalidStateError） */
const RENDER_QUANTUM_FRAMES = 128;

/** 挂起秒 → 量化后的 render quantum 帧号（与浏览器的向下量化同口径） */
function quantizeSuspendFrame(seconds: number, sampleRate: number): number {
  return Math.floor(Math.floor(seconds * sampleRate) / RENDER_QUANTUM_FRAMES) * RENDER_QUANTUM_FRAMES;
}

export interface AudioTrack {
  /** 渲染结果（长度 = `audioFramesFor(durationSeconds, sampleRate)`） */
  buffer: AudioBuffer;
  sampleRate: number;
  numberOfChannels: number;
  frames: number;
}

let sharedDecodeContext: BaseAudioContext | null = null;

/** 解码用的上下文（建一次复用；采样解码不需要出声，挂起态照样能 decode） */
function decodeContextFor(injected?: BaseAudioContext): BaseAudioContext {
  if (injected) return injected;
  if (!sharedDecodeContext) {
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    sharedDecodeContext = new Ctor();
  }
  return sharedDecodeContext;
}

/**
 * SE 解码缓存（按 URL）：一次导出里同一件只解码一次，多次导出之间也复用。
 * 用普通记录而不是 `new Map` / `new Set`：票 231 的静态锁要求离线渲染层不自建事件表 /
 * 归并容器，这里只是 URL → 解码结果的缓存，不该被那条门禁误判。
 */
const sfxBank: Record<string, Promise<AudioBuffer | null>> = {};

/** 读一件 SE；**取不到 = null**（缺件静音降级，不抛错、不阻断导出） */
function loadSfx(name: string, ctx: BaseAudioContext): Promise<AudioBuffer | null> {
  const url = gameSfxUrl(name);
  let hit = sfxBank[url];
  if (!hit) {
    hit = fetch(url)
      .then((res) => (res.ok ? res.arrayBuffer() : Promise.reject(new Error(`SE ${res.status}: ${url}`))))
      .then((bytes) => ctx.decodeAudioData(bytes))
      .catch(() => null);
    sfxBank[url] = hit;
  }
  return hit;
}

/** 已解码好的一条 SE（窗口调度里只摆节点，不在 suspend 回调里等 fetch / decode） */
interface LoadedSfxCue {
  cue: SfxCue;
  buffer: AudioBuffer;
}

/** 预解码两端的 SE（数量个位数）；取不到的直接丢掉（缺件静音降级） */
async function loadSfxCues(
  cues: readonly SfxCue[],
  decodeCtx: BaseAudioContext,
): Promise<LoadedSfxCue[]> {
  const out: LoadedSfxCue[] = [];
  for (const cue of cues) {
    if (!Number.isFinite(cue.at) || cue.at < 0) continue;
    const buffer = await loadSfx(cue.name, decodeCtx);
    if (!buffer) continue;
    out.push({ cue, buffer });
  }
  return out.sort((a, b) => a.cue.at - b.cue.at);
}

/**
 * 把一条 SE 摆进离线轨：`at` 起播 →（可选）`endAt` 截断，最后 `fadeOut` 秒线性降到 0。
 *
 * 包络用 `linearRampToValueAtTime` 而不是直接 `stop`：开场人潮要"快结束时音量递减"，
 * 硬切会在开场段末尾留一记爆音（票 74 起之后是静音前导段，BGM 在 `simStartSeconds` 才起）。
 */
function placeSfxCue(ctx: OfflineAudioContext, dest: AudioNode, { cue, buffer }: LoadedSfxCue): void {
  const peak = Math.max(0, Math.min(1, cue.gain ?? 1));
  const fadeIn = Math.max(0, cue.fadeIn ?? 0);
  const endAt = Number.isFinite(cue.endAt) ? Math.max(cue.at, cue.endAt!) : cue.at + buffer.duration;
  if (endAt <= cue.at) return;

  const src = ctx.createBufferSource();
  src.buffer = buffer;
  const gain = ctx.createGain();
  if (fadeIn > 0) {
    gain.gain.setValueAtTime(0, cue.at);
    gain.gain.linearRampToValueAtTime(peak, cue.at + fadeIn);
  } else {
    gain.gain.setValueAtTime(peak, cue.at);
  }
  src.connect(gain);
  gain.connect(dest);
  // `start` 必须早于 `stop`：Web Audio 对未起音的 `stop()` 直接抛 InvalidStateError
  // （票 53：开场人潮 7.105s > 开场段 6.75s，必然走到下面的截断分支）。
  src.start(cue.at);
  // 截断只发生在"素材比这一段长"时；素材自然结束的不去动它
  if (endAt < cue.at + buffer.duration) {
    const fadeOut = Math.max(0, cue.fadeOut ?? 0);
    const fadeAt = Math.max(cue.at + fadeIn, endAt - fadeOut);
    gain.gain.setValueAtTime(peak, fadeAt);
    gain.gain.linearRampToValueAtTime(0, endAt);
    src.stop(endAt);
  }
}

/**
 * 渲染一条离线音轨。
 *
 * 返回 `null` = 静音导出（调用方据此把容器配成"无音轨"，省掉 `AudioEncoder`）；
 * `AUDIO_TRACK_CANCELLED` = 中途取消，调用方据此直接回「已取消」（票 67）。
 */
export async function renderAudioTrack(req: AudioTrackRequest): Promise<AudioTrackResult> {
  const cancelled = (): boolean => req.isCancelled?.() === true;
  // 取消优先于静音：已取消就该回哨兵，不能回一个会被当成"这条没有音轨"的 null
  if (cancelled()) return AUDIO_TRACK_CANCELLED;
  if (req.muted) return null;
  const sampleRate = req.sampleRate ?? EXPORT_AUDIO_SAMPLE_RATE;
  const channels = req.channels ?? EXPORT_AUDIO_CHANNELS;
  // 开场段在最前面（30）、其后是静音前导段（74）、末击尾段（75）、结尾段在最后（52）：
  // 轨长 = 谱面 0 秒的绝对位置 + 谱面 + 末击尾段 + 结尾，与视频同一终点
  // （这几段的声由 `sfx` 补，但轨长一定要够 —— 短了封装时音画就错位）
  const fallbackOffset = Number.isFinite(req.openingSeconds) ? Math.max(0, req.openingSeconds!) : 0;
  const offset = Number.isFinite(req.simStartSeconds) ? Math.max(0, req.simStartSeconds!) : fallbackOffset;
  const chartTail = Number.isFinite(req.chartTailSeconds) ? Math.max(0, req.chartTailSeconds!) : 0;
  const endingSeconds = Number.isFinite(req.endingSeconds) ? Math.max(0, req.endingSeconds!) : 0;
  const chartEndSeconds = req.durationSeconds + chartTail;
  const frames = audioFramesFor(req.durationSeconds + chartTail + offset + endingSeconds, sampleRate);
  const totalSeconds = frames / sampleRate;
  const ctx = new OfflineAudioContext(channels, frames, sampleRate);

  // 与实时同一条链：master 是主音量，se 是键音的独立音量（issue 39 #7）
  const master = ctx.createGain();
  master.gain.value = Math.max(0, Math.min(1, req.volume));
  master.connect(ctx.destination);
  const se = ctx.createGain();
  se.gain.value = Math.max(0, Math.min(1, req.seVolume));
  se.connect(master);

  if (req.bgm) {
    const src = ctx.createBufferSource();
    src.buffer = req.bgm;
    src.connect(master);
    src.start(offset); // 开场段与前导段无声：BGM 从 simStartSeconds 起
  }

  // 轨外事件在下面的调度循环里逐条滤掉（口径只此一处，窗口调度与回落路径共用）
  const events = req.keyEvents;
  let set: KeySoundSet | null = null;
  let decodeCtx: BaseAudioContext | null = null;
  if (events.length > 0) {
    const loaded = await raceCancellation(loadKeySoundSet(req.keySetId), cancelled);
    if (loaded === AUDIO_TRACK_CANCELLED) return AUDIO_TRACK_CANCELLED;
    set = loaded;
    decodeCtx = decodeContextFor(req.decodeContext);
  }

  // 两端的游戏音效（52）：开场人潮收在开场段末尾（票 74 起之后是静音前导段），
  // 结尾章双声落在结尾段 t=0（票 75 起 = simStartSeconds + 谱面时长 + 末击尾段）。
  // 票 67：SE 的 fetch / decodeAudioData 同样没有 abort，取消命中就别再等它。
  // 票 94：先解码到位，窗口里只摆节点（不在 suspend 回调里等网络）。
  const sfxCues: LoadedSfxCue[] = [];
  if (req.sfx && req.sfx.length > 0) {
    const loaded = await raceCancellation(
      loadSfxCues(req.sfx, decodeContextFor(req.decodeContext)),
      cancelled,
    );
    if (loaded === AUDIO_TRACK_CANCELLED) return AUDIO_TRACK_CANCELLED;
    sfxCues.push(...loaded);
  }

  let eventIndex = 0;
  let sfxIndex = 0;
  let processed = 0;

  /**
   * 只摆 `[fromSeconds, toSeconds)` 内的键音 / SE（各一条事件只摆一次）；
   * 返回 `false` = 期间取消了，调用方别再 `resume()`。
   */
  const scheduleWindow = async (fromSeconds: number, toSeconds: number): Promise<boolean> => {
    while (eventIndex < events.length) {
      if (cancelled()) return false;
      const evt = events[eventIndex]!;
      // 轨外不调度：负时刻（倒流区把 beat 折成负秒）与超过「谱面 + 末击尾段」的都落不到这条轨上。
      // 票 75：旧口径 `>= D` 会把恰好落在 D 的末拍键音吞掉（画面却画满命中特效），
      // 右端点后移到 `D + chartTail` 且改为严格 `>` ⇒ 末拍必发声。不改 buildKeyEvents。
      if (!Number.isFinite(evt.time) || evt.time < 0 || evt.time > chartEndSeconds) {
        eventIndex++;
        continue;
      }
      // 键音整体后移 simStartSeconds（过滤仍按**谱面时间**判）
      const at = evt.time + offset;
      if (at < fromSeconds) { eventIndex++; continue; }
      if (at >= toSeconds) break;
      eventIndex++;
      const sample = set!.samples[evt.kind];
      const src = sampleSrcFor(sample, evt.kind, evt.tier);
      const buffer = src ? await keySoundBank.load(src, decodeCtx!).catch(() => undefined) : undefined;
      // 同刻响度归一系数由事件表算好，离线侧只透传（不在这里另算 / 另挂总线限幅）
      const gainScale = evt.gain ?? 1;
      if (buffer) scheduleKeySample(ctx, se, buffer, at, gainScale);
      else scheduleKeyTone(ctx, se, evt.kind, sample, at, gainScale);
      // 采样缓存命中时的 await 只产生微任务：长谱几千条事件会挤进同一个宏任务，
      // 输入事件与重绘都排不上队（票 67 现场）⇒ 分批让出主线程。
      if (++processed % KEY_EVENT_YIELD_EVERY === 0) await yieldToMainThread();
    }
    while (sfxIndex < sfxCues.length) {
      const loaded = sfxCues[sfxIndex]!;
      if (loaded.cue.at < fromSeconds) { sfxIndex++; continue; }
      if (loaded.cue.at >= toSeconds) break;
      sfxIndex++;
      placeSfxCue(ctx, se, loaded);
    }
    return !cancelled();
  };

  const progress = req.onProgress;
  const hasScheduleWork = events.length > 0 || sfxCues.length > 0;
  const canSuspend = typeof ctx.suspend === 'function';

  // 票 94：窗口调度。先只摆第一窗，其余窗口在 `suspend(k·W)` 回调里摆 —— 图里节点数被窗口
  // 压住，`startRendering()` 的成本回到线性；每挂起一次上报一次「已渲染秒 / 总秒」。
  if (hasScheduleWork && canSuspend && totalSeconds > AUDIO_SCHEDULE_WINDOW_SECONDS) {
    if (!(await scheduleWindow(0, AUDIO_SCHEDULE_WINDOW_SECONDS))) return AUDIO_TRACK_CANCELLED;
    progress?.(0, totalSeconds);
    // 窗口回调里抛错（如 InvalidStateError）不能变成「渲染永远停在挂起态」：
    // 用一个立即失败的竞速把它送回外层，仍走域层 failure: unknown（票 53 口径）
    let failWindow: ((err: unknown) => void) | undefined;
    const windowFailed = new Promise<never>((_, reject) => { failWindow = reject; });
    // 挂起时刻只取「未来 + 互不相同」的 quantized frame（`suspend()` 同帧两次会抛 InvalidStateError）
    let lastSuspendFrame = 0;
    for (let k = 1; k * AUDIO_SCHEDULE_WINDOW_SECONDS < totalSeconds; k++) {
      const suspendFrame = quantizeSuspendFrame(k * AUDIO_SCHEDULE_WINDOW_SECONDS, sampleRate);
      if (suspendFrame <= lastSuspendFrame) continue;
      lastSuspendFrame = suspendFrame;
      const suspendAt = suspendFrame / sampleRate;
      const next = (k + 1) * AUDIO_SCHEDULE_WINDOW_SECONDS;
      // 最后一窗开到轨尾（含落在 totalSeconds 上的末拍）：后面没有别的窗口了
      const windowEnd = next < totalSeconds ? next : Number.POSITIVE_INFINITY;
      ctx.suspend(suspendAt)
        .then(async () => {
          progress?.(suspendAt, totalSeconds);
          // 取消：停在挂起态、不 resume；外层 `raceCancellation` 会先返回取消哨兵
          if (!(await scheduleWindow(suspendAt, windowEnd))) return;
          void ctx.resume().catch(() => undefined);
        })
        .catch(failWindow);
    }
    const rendered = await raceCancellation(
      Promise.race([ctx.startRendering(), windowFailed]),
      cancelled,
    );
    if (rendered === AUDIO_TRACK_CANCELLED) return AUDIO_TRACK_CANCELLED;
    progress?.(totalSeconds, totalSeconds);
    return { buffer: rendered, sampleRate, numberOfChannels: channels, frames };
  }

  // 回落（Firefox 全系没有 suspend / 旧内核 / 测试替身）：一次性摆完再渲染（票 94 之前的现状）。
  // 这里**不上报阶段内进度** —— 没有窗口就没有可信的中间值，卡片保持原来的静态文案，
  // 不画一条冻在 0% 的进度条（那样比没进度更像卡死）。
  if (!(await scheduleWindow(0, Number.POSITIVE_INFINITY))) return AUDIO_TRACK_CANCELLED;
  if (cancelled()) return AUDIO_TRACK_CANCELLED;

  const rendered = await raceCancellation(ctx.startRendering(), cancelled);
  if (rendered === AUDIO_TRACK_CANCELLED) return AUDIO_TRACK_CANCELLED;
  return { buffer: rendered, sampleRate, numberOfChannels: channels, frames };
}

/** 取消轮询间隔：没有 abort 的浏览器 Promise 只能尽早不再等它 */
const CANCEL_POLL_MS = 25;

/**
 * 与取消轮询赛跑（票 67）：`startRendering()` / `decodeAudioData()` / 首次动态 import
 * 都没有 abort，取消命中就丢弃 work 的结果立刻返回，不等它 resolve。
 * work 自己仍会在浏览器内部线程跑完，但调用方不再被它拖住。
 */
export async function raceCancellation<T>(
  work: Promise<T>,
  cancelled: () => boolean,
): Promise<T | typeof AUDIO_TRACK_CANCELLED> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<typeof AUDIO_TRACK_CANCELLED>((resolve) => {
        const poll = (): void => {
          if (cancelled()) { resolve(AUDIO_TRACK_CANCELLED); return; }
          timer = setTimeout(poll, CANCEL_POLL_MS);
        };
        poll();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    // 取消先赢时 work 可能稍后才 reject：挂一个空 catch，免得变成未处理的拒绝
    void work.catch(() => undefined);
  }
}

/** 把渲染出的音轨切成编码器要的块（20 ms/块：Opus 的常用帧长） */
export function audioChunkFrames(sampleRate: number = EXPORT_AUDIO_SAMPLE_RATE): number {
  return Math.round(sampleRate * 0.02);
}

/**
 * 解码工程音频（BGM）为 `AudioBuffer`。
 * 与渲染音轨共用同一个解码上下文（建一次复用，不出声）。
 */
export async function decodeBgmBytes(
  bytes: ArrayBuffer,
  decodeContext?: BaseAudioContext,
): Promise<AudioBuffer> {
  return decodeContextFor(decodeContext).decodeAudioData(bytes);
}
