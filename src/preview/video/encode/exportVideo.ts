// 视频导出的**编排**（chart-preview 07）：把 05 的出帧、离线音轨、编码封装与 03 的落盘串起来。
//
//   素材就绪 → 解算规格 → 探编码器（含兜底）→ 选保存位置（开流式会话）→ 渲染离线音轨
//   → 逐帧出帧 + 编码 → 封装 → 提交保存
//
// 页面只调这一个入口（`runVideoExport`）；进度 / 取消 / 失败态都从回调与返回值里出，
// 页面不做第二份编排（`tests/static/VideoExportWiring.test.ts` 锁"画面只经 drawSimFrameAt"）。
import type { AppSettings } from '../../../settings/AppSettings';
import { getBpmEvents, buildKeyEvents } from '../../../audio/AudioTiming';
import { buildActiveNoteIcons, normalizeNoteSkinSelection } from '../../../rendering/skin/noteSkin';
import CanvasSpriteIcon from '../../../ui/CanvasSpriteIcon';
import { prepareSimNoteSprites } from '../sim/prepareSimNoteSprites';
import { saveBinaryAs } from '../../static/saveBinary';
import { yieldToMainThread } from '../../static/exportPanels';
import {
  approachSeconds,
  buildSimChart,
  isAppBackgroundPack,
  loadSimAssets,
  loadSimBackgroundImage,
  normalizeSimAssetPackId,
  type SimFrameInput,
  type SimPlaybackAudio,
  type SimScene,
} from '../sim';
import {
  OPENING_SECONDS,
  openingItemOrder,
  type OpeningCredits,
  type OpeningFrameInput,
  type OpeningItemId,
} from '../opening';
import {
  ENDING_SECONDS,
  ENDING_STAGE_BG_PACK,
  EMPTY_ENDING_ASSETS,
  loadEndingAssets,
  type EndingContentInput,
  type EndingCounts,
  type EndingStamp,
} from '../ending';
import { loadCoverImage } from '../../static';
import { endingSfxCues, openingSfxCues, type SfxCue } from '../sfx';
import { driveExportFrames } from './frameDriver';
import {
  CONTAINER_SPECS,
  DEFAULT_AUDIO_TRACK,
  createVideoSink,
  probeContainer,
  type ContainerSupport,
  type VideoSink,
} from './muxer';
import {
  AUDIO_TRACK_CANCELLED,
  audioChunkFrames,
  decodeBgmBytes,
  raceCancellation,
  renderAudioTrack,
  type AudioTrack,
} from './renderAudioTrack';
import { VideoWriteError, openVideoFileWriter, type VideoFileWriter } from './videoFileWriter';
import { logger } from '../../../diagnostics/logger';
import {
  AAC_AUDIO_CODECS,
  DEFAULT_VIDEO_CONTAINER,
  EXPORT_FPS,
  buildExportTimeline,
  candidateOrder,
  endingTailSeconds,
  leadInSeconds,
  resolveExportGeometry,
  tierOf,
  videoExportBasename,
  type ExportTimeline,
  type VideoContainer,
  type VideoContainerChoice,
  type VideoTierId,
} from './exportSpec';

/**
 * 导出阶段（进度卡的文案按它分档）。
 *
 * `audio` = **渲染**离线音轨（`OfflineAudioContext`）；`audioEncode` = 把渲染好的音轨**编码**进容器。
 * 票 98 起 `audioEncode` 在 `frames` **之前**（编码块先暂存，出帧时与视频交错写入封装）；
 * 两段分开报才看得懂卡在哪（chart-preview 33 就是"音轨编码不上报进度"害得卡片停在
 * 最后一条 frames 进度上，看着像画面导出卡在 100%）。
 *
 * `saving`（票 94 阶段 2）= 文件字节已生成、正在提交保存：流式后端是把 `.part` 原子改名，
 * 内存兜底才叫系统保存框 / 写盘；它接在 `muxing` 之后，不改前五段的顺序
 * （`tests/static/VideoExportWiring.test.ts` 锁）。保存框本身已在开跑时弹过（票 96）。
 */
export type VideoExportPhase = 'assets' | 'audio' | 'audioEncode' | 'frames' | 'muxing' | 'saving';

export interface VideoExportProgress {
  phase: VideoExportPhase;
  /** 已出帧数（`phase === 'frames'` 时递增） */
  frame: number;
  /** 总帧数 */
  totalFrames: number;
  /**
   * 当前阶段自己的进度（票 94）：`phase === 'audio'` 时 = 已渲染秒 / 总秒；
   * `phase === 'audioEncode'` 时 = 已交给编码器的采样 / 总采样（按块累计，约 1% 一次）。
   * 与 `frame` / `totalFrames`（帧语义）分开，**不互相挪用**；没有阶段内进度的上报
   * （首条 audio、窗口化不可用的回落路径、其它阶段）不填。
   */
  done?: number;
  total?: number;
}

export interface VideoExportRequest {
  /** 谱面 + 作者设置（与实时回放同一份） */
  scene: SimScene;
  /** 作用域工程的音频（null = 无 BGM，只出键音） */
  audio: SimPlaybackAudio | null;
  /** 谱面长度（秒，ADR-0005 第一性） */
  durationSeconds: number;
  /**
   * 作用域工程的封面（chart-preview 84 · ADR-0018 §7）：背景是「AAO 舞台」那格时，
   * 它会填进图正中的相框。`null` = 工程没有封面 → 相框留空（不画占位块）。
   */
  cover?: Blob | null;
  keySetId: string;
  seVolume: number;
  volume: number;
  noteSkin: AppSettings['visual']['noteSkin'];
  tier: VideoTierId;
  /** 首选容器（`'auto'` = 按本机编码能力挑；手选则尊重选择） */
  container: VideoContainerChoice;
  /** 静音导出：不出音轨（不是出一条静音轨） */
  muted: boolean;
  /** 文件名基础名（不含扩展名；扩展名按当选容器补） */
  suggestedBaseName: string;
  /**
   * 视频开场（chart-preview 30）：`null` = 关掉开场（第 0 帧仍是前导负秒、总长 = 前导 + 谱面 + 末击尾段
   * （结尾段另加 7.5s））。非 null = 导出物最前面多一段 `OPENING_SECONDS`（6.75s）的纯前置开场；
   * 票 74 起开场之后还接一段前导补偿（lead-in，静音），谱面 0 秒与音轨起点都落在 `simStartSeconds`。
   */
  opening?: OpeningInput | null;
  /**
   * 结尾画面（chart-preview 52）：`null` = 关掉（末击尾段播完切末帧，总长 = 开场 + 前导 + 谱面 + 尾段）。
   * 非 null = 其后多一段 **7.5s**（章 3.0 → 黑幕转场 1.5 → 结算 3.0），音轨尾部是静音。
   */
  ending?: EndingInput | null;
  onProgress?: (progress: VideoExportProgress) => void;
  isCancelled?: () => boolean;
  /**
   * 自定义表演背景快照的释放回调（票 97）：页面在点击开始时把 `scene.customLiveBg` 克隆成
   * 导出自有的位图，并把释放交到这里；帧循环一结束（成功 / 取消）立即调用 ——
   * 别让快照陪跑 muxing / saving 的内存峰值段。票 98 起音轨编码在出帧之前，快照会多活
   * 这一段（快照 ≤16 MB，可接受）；编码期间取消时也会提前释放。页面 `start.finally` 另有幂等兜底。
   * 没有自定义背景 / 快照失败时缺省。
   */
  releaseLiveBg?: () => void;
}

/**
 * 结尾画面的**数据面**（照 `OpeningInput` 口径：页面组装、preview 域不 import 工程域）。
 * 封面仍是 `Blob` —— 一次性出帧没有"下一帧补上"的机会 ⇒ 由编排层解码好再画。
 */
export interface EndingInput {
  /** 中央章形态（AP / FC / 普通 Clear 无章） */
  stamp: EndingStamp;
  /**
   * **结尾音效开关**（票 93）：`false` = 该段只演画面，不播人声 + 伴奏两层；
   * 缺省 / 非 `false` 视为开（与设置归一化「缺字段回落开」同口径）。
   */
  sfx: boolean;
  title: string;
  /** 难度名（全大写英文，如 `EXPERT`） */
  difficultyName: string;
  /** 难度色（页面传 `DIFF_COLORS[diff]`） */
  difficultyColor: string;
  /** Lv 数字（null = 写 `–`） */
  level: number | null;
  cover: Blob | null;
  /** 无封面时占位块的色相（页面按工程 id 派生） */
  coverHue: number;
  /** 判定五档计数（Auto 永远全 PERFECT） */
  counts: EndingCounts;
  /** MAX COMBO（= 音符总数） */
  maxCombo: number;
  /** 归一最终分（票 73：0–1,000,000；AUTO 全 PERFECT = 满分） */
  score: number;
}

/**
 * 视频开场的**数据面**（照 `SheetHeaderInput` 口径：页面组装、preview 域不 import 工程域）。
 * 封面还是 `Blob`（一次性出帧没有"下一帧补上"的机会 ⇒ 由编排层解码好再画）。
 */
export interface OpeningInput {
  /** 谱面标题（未填回落工程名，由页面用 `chartEffectiveTitle` 算好） */
  title: string;
  /** 难度名（全大写英文，如 `EXPERT`） */
  difficultyName: string;
  /** 难度色（页面传 `DIFF_COLORS[diff]`） */
  difficultyColor: string;
  artist: string;
  cover: Blob | null;
  /** 无封面时占位块的色相（页面按工程 id 派生） */
  coverHue: number;
  /** `settings.export.opening.items`（全量写进来，域内按"开着的项"过滤） */
  items: Record<OpeningItemId, boolean>;
  /**
   * **入场人潮音效开关**（票 93）：`false` = 该段只演画面，不播人潮；
   * 缺省 / 非 `false` 视为开（与设置归一化「缺字段回落开」同口径）。
   */
  sfx: boolean;
  /** 可选的附加字段（作词/作曲/编曲/谱师） */
  credits?: OpeningCredits | null;
}

/**
 * 失败档：`'assets'` = 仿真场素材没就绪（用户有得照做）；`'save'` = 落盘 / 写盘失败（用户可换位置
 * / 查权限 / 查空间重试，票 62）；`'unknown'` = 其余（原始错误只进 console）。
 * 域层只回档位、不产出用户可见文字 —— 文案由 UI 走 i18n（域不引 i18n，也不漏中文进英文界面）。
 */
export type VideoExportFailure = 'assets' | 'save' | 'unknown';

export interface VideoExportOutcome {
  ok: boolean;
  /** 用户中途取消（不是失败） */
  cancelled: boolean;
  /** 编码器不可用（UI 给明确文案，不静默失败） */
  unsupported: boolean;
  /** 失败档（UI 据此给 i18n 文案） */
  failure?: VideoExportFailure;
  /** 落盘字节数（未落盘 = 0） */
  bytes: number;
  /** 最终当选的容器（失败时是探测过的最后一家） */
  container: VideoContainer | null;
  /** 实际当选的视频 / 音频 codec（UI 说清"落的是什么"，不是写死一句 AAC 不可用） */
  videoCodec?: string;
  audioCodec?: string | null;
  elapsedMs: number;
}

/** 探过若干组合之后的结论：当选的那一家（含实际 codec）+ 全不可用时的原因 */
interface ResolvedTarget {
  support: ContainerSupport;
  container: VideoContainer;
  /** 实际当选的音频 codec（null = 无音轨 / 没探） */
  audioCodec: string | null;
  reason?: ContainerSupport['reason'];
}

/**
 * 按 `candidateOrder` 逐个试：每格限不限定 AAC 由候选自己给。
 *
 * **为什么不"容器优先"**：mp4 + Opus 的兼容面比 webm 还窄（见 `exportSpec` 文件头），
 * 让它抢在 webm 前面就是拿一个更差的组合当兜底。
 */
async function resolveTarget(
  preferred: VideoContainerChoice,
  video: { width: number; height: number; fps: number },
  audio: { sampleRate: number; numberOfChannels: number } | null,
): Promise<ResolvedTarget> {
  let last: ContainerSupport | null = null;
  for (const cand of candidateOrder(preferred)) {
    const spec = CONTAINER_SPECS[cand.container];
    const support = await probeContainer(spec, {
      ...video,
      audio: audio ? { ...audio, codecs: cand.aacOnly ? AAC_AUDIO_CODECS : undefined } : null,
    });
    if (support.ok) {
      return { support, container: cand.container, audioCodec: support.audioCodec ?? null };
    }
    last = support;
  }
  return {
    support: last!,
    container: preferred === 'auto' ? 'mp4' : preferred,
    audioCodec: null,
    reason: last?.reason ?? 'video',
  };
}

/**
 * 本机到底会导出哪一种组合（UI 说清"实际会拿到什么"，别写死一句"AAC 不可用"）。
 *
 * 与真正导出时走**同一个** `resolveTarget`，所以面板里显示的就是待会儿会落盘的那一格。
 */
export interface VideoExportSupport {
  ok: boolean;
  /** 实际会用上的容器（null = 全都不可用） */
  container: VideoContainer | null;
  videoCodec?: string;
  audioCodec?: string | null;
  reason?: ContainerSupport['reason'];
}

export async function probeVideoExportSupport(opts: {
  tier: VideoTierId;
  muted: boolean;
  preferred?: VideoContainerChoice;
}): Promise<VideoExportSupport> {
  const geometry = resolveExportGeometry(tierOf(opts.tier));
  const resolved = await resolveTarget(
    opts.preferred ?? DEFAULT_VIDEO_CONTAINER,
    { width: geometry.width, height: geometry.height, fps: EXPORT_FPS },
    opts.muted ? null : DEFAULT_AUDIO_TRACK,
  );
  if (!resolved.support.ok) {
    return { ok: false, container: null, reason: resolved.reason };
  }
  return {
    ok: true,
    container: resolved.container,
    videoCodec: resolved.support.videoCodec,
    audioCodec: resolved.audioCodec,
  };
}

/**
 * 跑一次视频导出。**不抛**（失败与取消都从返回值出）—— 页面据此给 toast / 进度卡文案。
 */
export async function runVideoExport(req: VideoExportRequest): Promise<VideoExportOutcome> {
  const t0 = performance.now();
  const cancelled = (): boolean => req.isCancelled?.() === true;
  const done = (patch: Partial<VideoExportOutcome> & Pick<VideoExportOutcome, 'ok'>): VideoExportOutcome => ({
    cancelled: false,
    unsupported: false,
    bytes: 0,
    container: null,
    elapsedMs: performance.now() - t0,
    ...patch,
  });

  // ---------------- 素材（一次性出帧没有"下一帧补上"的机会，只能等齐） ----------------
  req.onProgress?.({ phase: 'assets', frame: 0, totalFrames: 0 });
  const noteIcons = buildActiveNoteIcons(normalizeNoteSkinSelection(req.noteSkin));
  // 相框封面（票 84）：出图只有一次机会 ⇒ 先解码到位再进素材；只对自带背景包解码（别的包用不上）
  const coverImage = !req.scene.customLiveBg
    && isAppBackgroundPack(normalizeSimAssetPackId('background', req.scene.bgPackId))
    ? await loadCoverImage(req.cover ?? null)
    : null;
  const [assets, endingAssets, endingStageBg] = await Promise.all([
    // 背景 / 轨道包（chart-preview 41）随 scene 进来 ⇒ 导出物与实时预览同一份素材（ADR-0018 §5）
    loadSimAssets({
      bandSrc: noteIcons.slideBand.src,
      bandSpSrc: noteIcons.slideBandSp.src,
      packs: { field: req.scene.fieldPackId, background: req.scene.bgPackId },
      cover: coverImage,
      customLiveBg: req.scene.customLiveBg ?? null,
      liveBgFit: req.scene.customLiveBg ? req.scene.liveBgFit : undefined,
    }),
    // 结尾段的游戏 UI 素材（票 52）：缺件是常态（素材不在安装包里），逐件兜底、从不抛错
    req.ending ? loadEndingAssets() : Promise.resolve(EMPTY_ENDING_ASSETS),
    // 结算舞台的固定背景（票 84 回修 · 定案 B）：固定官方默认包，不跟打歌的背景包；
    // 取不到 = null ⇒ 结算只剩深色底（不回落用户当前选的包，否则"固定"等于没定）。
    // 只取这一张图：不为了它把整棵场地素材树再解码一遍（场地图 / 带体 / 精灵 / HUD 全部重复）
    req.ending ? loadSimBackgroundImage(ENDING_STAGE_BG_PACK) : Promise.resolve(null),
    // 票 68：开播前预热独立音符切片与 mip，消除播放期首次创建尖峰
    prepareSimNoteSprites(noteIcons).catch(() => undefined),
  ]);
  if (assets.missing) {
    return done({ ok: false, failure: 'assets' });
  }
  if (cancelled()) return done({ ok: true, cancelled: true });

  // ---------------- 规格 ----------------
  const tier = tierOf(req.tier);
  // 开场段是**纯前置**（chart-preview 30）：不与前奏重叠。
  // 票 74：开场之后、谱面 0 秒之前另补一段前导（lead-in）——按 noteSpeed 的接近时长 T 取可见段、
  // 封顶 2s、按帧对齐；这一段画面按负秒取帧、音轨静音。T 与 `buildSimChart` 同源（approachSeconds）。
  // 票 75：谱面末尾按「末击 + 特效 / 判定字寿命」补 tail，让最后一击播完再切结算；可能为 0。
  // 结尾段（52）是**纯后置**：谱面 + 尾段之后再占 7.5s，音轨尾部留静音。
  const openingSeconds = req.opening ? OPENING_SECONDS : 0;
  const endingSeconds = req.ending ? ENDING_SECONDS : 0;
  const leadIn = leadInSeconds({ approachS: approachSeconds(req.scene.noteSpeed) }, EXPORT_FPS);
  // 票 75：tail 要读谱面派生表（元素 / 带体端点 / 双押线的绝对秒），派生提前到规格段。
  // 派生是同步长活 ⇒ 先让出一拍让进度卡画出来、让取消当帧生效（票 67 口径不回退）。
  await yieldToMainThread();
  if (cancelled()) return done({ ok: true, cancelled: true });
  const bpmEvents = getBpmEvents(req.scene.notes);
  const chart = buildSimChart(req.scene, noteIcons, bpmEvents);
  const chartTailSeconds = endingTailSeconds(chart, req.durationSeconds, EXPORT_FPS);
  // 票 90：simStart / endingAt / 总长只在 builder 加一次；帧循环与结尾 SE 读同一 endingAt
  const timeline: ExportTimeline = buildExportTimeline({
    openingSeconds,
    leadIn,
    chartDurationSeconds: req.durationSeconds,
    chartTailSeconds,
    endingSeconds,
  });
  const geometry = resolveExportGeometry(tier);
  const audioTrackParams = req.muted ? null : DEFAULT_AUDIO_TRACK;
  const target = await resolveTarget(
    req.container,
    { width: geometry.width, height: geometry.height, fps: timeline.fps },
    audioTrackParams,
  );
  if (!target.support.ok) {
    return done({ ok: false, unsupported: true, container: target.container });
  }
  if (cancelled()) return done({ ok: true, cancelled: true });

  // ---------------- 保存位置（票 96） ----------------
  // 先弹保存框、再干重活：长谱导出要跑几十秒到几分钟，不该等「合成声音」结束才问存哪里；
  // 在最开始取消也还没算过任何东西。桌面端 open 即弹框并在目标目录旁建 `.part`，编码期间往里写；
  // 拿不到流式后端（旧 preload / 非安全上下文 / 单测）则 writer 为 null，末尾仍走内存兜底。
  const spec = CONTAINER_SPECS[target.container];
  const suggestedName = videoExportBasename(req.suggestedBaseName, spec.extension);
  let writer: VideoFileWriter | null = null;
  try {
    const opened = await openVideoFileWriter({ suggestedName, mime: spec.mime });
    if (opened.status === 'cancelled') {
      return done({ ok: true, cancelled: true, container: target.container });
    }
    writer = opened.status === 'writer' ? opened.writer : null;
  } catch (err) {
    // 目标目录不可写 / 磁盘不足（EACCES / ENOSPC）= 落盘档，别悄悄换回内存（长谱就是那条白屏）
    logger.error('[preview]', '视频流式落盘不可用', err);
    return done({ ok: false, failure: 'save', container: target.container });
  }
  /** 放弃临时资源（幂等）：取消 / 失败都删 `.part`，别在目标目录留上 GB 孤儿文件 */
  const discardWriter = async (): Promise<void> => {
    try {
      await writer?.abort();
    } catch (err) {
      logger.error('[preview]', '清理视频 .part 失败', err);
    }
  };

  // ---------------- 离线音轨 ----------------
  req.onProgress?.({ phase: 'audio', frame: 0, totalFrames: timeline.frameCount });
  // 票 67：报完 audio 先让出一拍，键音事件表是同步活，点取消别等它排完才生效。
  // （谱面派生表已在规格段提前建好，为票 75 的 tail 提供末击绝对秒；那里同样让出一拍。）
  await yieldToMainThread();
  if (cancelled()) {
    await discardWriter();
    return done({ ok: true, cancelled: true });
  }
  // 票 69：BPM 事件只从谱面提取一次，画面派生与键音事件表共用
  const keyEvents = buildKeyEvents(req.scene.notes, req.scene.beatDisplay, bpmEvents);
  if (cancelled()) {
    await discardWriter();
    return done({ ok: true, cancelled: true });
  }
  let bgm: AudioBuffer | null = null;
  if (req.audio && !req.muted) {
    try {
      const bytes = await req.audio.blob.arrayBuffer();
      // 解码在浏览器内部线程，没有 abort：取消命中就别再等它（票 67 验收①带 BGM 中长谱）
      const decoded = await raceCancellation(decodeBgmBytes(bytes), cancelled);
      if (decoded === AUDIO_TRACK_CANCELLED) {
        await discardWriter();
        return done({ ok: true, cancelled: true });
      }
      bgm = decoded;
    } catch {
      // 解码失败 = 按无 BGM 导（键音还在），不整票失败（与实时回放"解码失败按无音频"同口径）
      bgm = null;
    }
  }
  // 两端的游戏音效（52）：开场人潮从整条轨的 0s 起、收在**开场段末尾**（票 74 起之后是静音前导），
  // 结尾章两层同起在**结尾段 t=0**（= `timeline.endingAt`，章入场那一拍）。
  // 票 93：每端另有 `sfx` 开关（缺省 / 非 false 视为开）—— 关掉只掐声音，画面段与时长都不动。
  const sfx: SfxCue[] = [
    ...(req.opening && req.opening.sfx !== false ? openingSfxCues(openingSeconds) : []),
    ...(req.ending && req.ending.sfx !== false ? endingSfxCues(timeline.endingAt, req.ending.stamp) : []),
  ];
  // 票 67：进音轨合成前先认一次取消，合成结果也按取消哨兵判定
  if (cancelled()) {
    await discardWriter();
    return done({ ok: true, cancelled: true });
  }
  // 音轨渲染也走域层的失败口径（票 53）：这里抛错不该越过 `runVideoExport` 冒到页面 hook，
  // 否则进度卡 / 提示只剩页面那条通用 catch，容器与取消态也一并丢掉。
  let track: AudioTrack | null;
  try {
    const rendered = await renderAudioTrack({
      durationSeconds: req.durationSeconds,
      openingSeconds,
      simStartSeconds: timeline.simStartSeconds,
      chartTailSeconds,
      endingSeconds,
      sfx,
      keyEvents,
      keySetId: req.keySetId,
      bgm,
      volume: req.volume,
      seVolume: req.seVolume,
      muted: req.muted,
      isCancelled: req.isCancelled,
      // 票 94：窗口化渲染的进度 = 已渲染秒 / 总秒；卡片在 audio 段按它画进度条
      onProgress: (doneSeconds, totalSeconds) => {
        req.onProgress?.({
          phase: 'audio',
          frame: 0,
          totalFrames: timeline.frameCount,
          done: doneSeconds,
          total: totalSeconds,
        });
      },
    });
    if (rendered === AUDIO_TRACK_CANCELLED || cancelled()) {
      await discardWriter();
      return done({ ok: true, cancelled: true });
    }
    track = rendered;
  } catch (err) {
    if (cancelled()) {
      await discardWriter();
      return done({ ok: true, cancelled: true });
    }
    logger.error('[preview]', '导出音轨失败', err);
    await discardWriter();
    return done({ ok: false, failure: 'unknown', container: target.container });
  }

  // ---------------- 编码 + 逐帧出帧 ----------------
  const hasAudio = track !== null;
  let sink: VideoSink;
  try {
    sink = await createVideoSink({
      spec,
      videoCodec: target.support.videoCodec!,
      audioCodec: hasAudio ? target.support.audioCodec ?? null : null,
      width: geometry.width,
      height: geometry.height,
      fps: timeline.fps,
      bitrate: tier.bitrate,
      audio: hasAudio && track ? { sampleRate: track.sampleRate, numberOfChannels: track.numberOfChannels } : null,
      // 取消要能穿透背压与切音轨（chart-preview 33：那两处都可能停住）
      isCancelled: req.isCancelled,
      streaming: writer
        ? {
          // onData 是同步回调：分片先排队，帧边界 / 收尾由 drain 等它真的写出（票 96）
          onData: (data, position) => writer.write(data, position),
          drain: () => writer.drain(),
          expectedVideoChunks: timeline.frameCount,
          // chunk 数上界 = 输入块数（AAC 1024 / Opus 960 采样一帧，输出不会多于按 960 切的输入块）
          expectedAudioChunks: track
            ? Math.ceil(track.frames / audioChunkFrames(track.sampleRate)) + 1
            : undefined,
        }
        : undefined,
    });
  } catch (err) {
    await discardWriter();
    logger.error('[preview]', '创建视频封装失败', err);
    return done({ ok: false, failure: 'unknown', container: target.container });
  }
  if (cancelled()) {
    sink.abort();
    await discardWriter();
    return done({ ok: true, cancelled: true, container: target.container });
  }

  try {
    const frame: Omit<SimFrameInput, 'metrics'> = {
      chart,
      scene: req.scene,
      assets,
      noteIcons,
      spriteIcon: new CanvasSpriteIcon(),
    };
    // 开场的封面解码：一次性出帧没有"下一帧补上"的机会 ⇒ 开画之前 await 到位（口径同静态头带）
    const opening: OpeningFrameInput | null = req.opening
      ? {
          title: req.opening.title,
          difficultyName: req.opening.difficultyName,
          difficultyColor: req.opening.difficultyColor,
          artist: req.opening.artist,
          cover: await loadCoverImage(req.opening.cover),
          coverHue: req.opening.coverHue,
          items: openingItemOrder(req.opening.items),
          credits: req.opening.credits,
        }
      : null;
    // 结尾段（52）：封面同样要在开画前解码到位（缺封面走占位）
    const ending: EndingContentInput | null = req.ending
      ? {
          stamp: req.ending.stamp,
          title: req.ending.title,
          difficultyName: req.ending.difficultyName,
          difficultyColor: req.ending.difficultyColor,
          level: req.ending.level,
          cover: await loadCoverImage(req.ending.cover),
          coverHue: req.ending.coverHue,
          // 结算舞台固定背景（票 84 回修 · 定案 B）：不跟打歌的背景包，也不放相框封面
          stageBackground: endingStageBg,
          counts: req.ending.counts,
          maxCombo: req.ending.maxCombo,
          score: req.ending.score,
          assets: endingAssets,
        }
      : null;
    // 音轨**编码**（票 98：移到出帧之前）。编码结果先留在 sink 的待交错队列里，
    // 出帧时由视频 output 按时间戳逐步写进封装；否则 WebM 会把出帧期的全片视频块
    // 压进 `_videoChunkQueue`（10 分钟 1080p ≈ 1 GB）。
    if (track) {
      // 先报阶段名，再按「已编码采样 / 总采样」走百分比（渲染在更早那一步）
      req.onProgress?.({ phase: 'audioEncode', frame: 0, totalFrames: timeline.frameCount });
      await sink.addAudio(track.buffer, (doneSamples, totalSamples) => {
        req.onProgress?.({
          phase: 'audioEncode',
          frame: 0,
          totalFrames: timeline.frameCount,
          done: doneSamples,
          total: totalSamples,
        });
      });
      // 票 96：10 分钟音轨 ≈ 237 MB（Float32 × 2ch）—— 编码完立刻松手，
      // 别让它陪跑出帧 / finish / 保存阶段的峰值段（改成 null 后只留 hasAudio 给结果用）
      track = null;
    }
    // 音轨编码期间也可能被取消（sink 内部查；回到这里补一次判定，快照 / .part 一并收掉）
    if (cancelled()) {
      req.releaseLiveBg?.();
      sink.abort();
      await discardWriter();
      return done({ ok: true, cancelled: true, container: target.container });
    }

    const driven = await driveExportFrames({
      frame,
      geometry,
      timeline,
      opening,
      openingSeconds,
      ending,
      isCancelled: req.isCancelled,
      onProgress: (p) => req.onProgress?.({ phase: 'frames', frame: p.frame, totalFrames: p.total }),
      onFrame: (vf) => sink.addFrame(vf),
    });
    // 票 97：出帧结束（成功 / 取消）就释放页面交来的自定义背景快照；
    // 票 98 起音轨编码在出帧之前，这里只需保证不把它带进 muxing / saving 的峰值段。
    req.releaseLiveBg?.();
    if (driven.cancelled) {
      sink.abort();
      await discardWriter();
      return done({ ok: true, cancelled: true, container: target.container });
    }
    // 封装前再补一次取消判定（sink 在等背压时点取消也会抛错，外层 catch 兜底）
    if (cancelled()) {
      sink.abort();
      await discardWriter();
      return done({ ok: true, cancelled: true, container: target.container });
    }

    req.onProgress?.({ phase: 'muxing', frame: timeline.frameCount, totalFrames: timeline.frameCount });
    const bytes = await sink.finish();
    // 落盘单独成段：文件名在统一入口已清洗（票 62），写盘失败自己一档，
    // 不再混进编码段的 unknown —— UI 据此给得出「换位置 / 查权限 / 查空间」的可照做文案。
    // 票 94 阶段 2：`muxing` 之后字节已就绪，系统写盘这段不再借用「正在生成视频文件…」。
    // 票 96（2026-12-05）：流式后端的保存框已在 open 时弹过，这里只剩把 `.part` 原子改名。
    req.onProgress?.({ phase: 'saving', frame: timeline.frameCount, totalFrames: timeline.frameCount });
    try {
      if (writer) {
        // 流式后端：commit = 关闭句柄 + renameOver(.part → 目标)，不再弹框
        const saved = await writer.save({ suggestedName, mime: spec.mime });
        return done({
          ok: true,
          cancelled: saved.cancelled,
          bytes: saved.cancelled ? 0 : saved.bytes,
          container: target.container,
          videoCodec: target.support.videoCodec,
          audioCodec: hasAudio ? target.audioCodec : null,
        });
      }
      const saved = await saveBinaryAs({ bytes, suggestedName, mime: spec.mime });
      // 系统保存对话框里取消 = 用户取消（不是失败）
      return done({
        ok: true,
        cancelled: saved.cancelled,
        bytes: saved.cancelled ? 0 : bytes.byteLength,
        container: target.container,
        videoCodec: target.support.videoCodec,
        audioCodec: hasAudio ? target.audioCodec : null,
      });
    } catch (err) {
      // finish() 已产出字节并收尾 sink（内部已 abort），这里不必再 abort
      logger.error('[preview]', '保存视频文件失败', err);
      await discardWriter();
      return done({ ok: false, failure: 'save', container: target.container });
    }
  } catch (err) {
    // 票 97：异常退出（含取消）也要把快照关掉；幂等回调，重复调用无害
    req.releaseLiveBg?.();
    sink.abort();
    await discardWriter();
    // 取消也会从这里出来（sink 在等背压时点取消 → 抛错），那是取消不是失败
    if (cancelled()) return done({ ok: true, cancelled: true, container: target.container });
    logger.error('[preview]', '导出视频失败', err);
    // 票 96：临时盘写失败（ENOSPC / EACCES / OPFS 配额）是**落盘**档，不笼统吞成 unknown
    if (err instanceof VideoWriteError) return done({ ok: false, failure: 'save', container: target.container });
    return done({ ok: false, failure: 'unknown', container: target.container });
  }
}
