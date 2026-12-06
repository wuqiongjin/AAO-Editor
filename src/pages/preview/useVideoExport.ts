// 视频导出的页面侧状态机（chart-preview 07）：规格（分辨率 / 容器 / 音轨）+ 进度 + 取消 + 失败态。
//
// 域那一层（`preview.video.encode.exportVideo.runVideoExport`）只管"跑一次导出"；
// 这里是"这一屏怎么跟它打交道"：导出中按钮变文案、进度卡按帧数走、取消置一个标志位。
//
// **非模态**（票面：长谱导出不得阻塞页面交互）：没有 scrim，页面其余部分照样能点。
// 取消不是 AbortController —— 域那一层是逐帧循环，靠 `isCancelled` 轮询在帧边界上退出来。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppSettings } from '../../settings/AppSettings';
import { t, type MessageKey } from '../../i18n';
import { logger } from '../../diagnostics/logger';
import { trail } from '../../diagnostics/trail';
import {
  DEFAULT_VIDEO_CONTAINER,
  DEFAULT_VIDEO_TIER,
  probeVideoExportSupport,
  runVideoExport,
  snapshotLiveBg,
  waitForPaint,
  type EndingInput,
  type OpeningInput,
  type SimPlaybackAudio,
  type SimScene,
  type VideoContainerChoice,
  type VideoExportOutcome,
  type VideoExportProgress,
  type VideoExportRequest,
  type VideoExportSupport,
  type VideoTierId,
} from '../../preview';

/** 导出规格（"这一屏挑的那一档"，不落设置 —— 与倍速同性质，是当次的事） */
export interface VideoExportSpec {
  tier: VideoTierId;
  /** `'auto'` = 按本机编码能力挑最通用的一格；手选 mp4 / webm 则尊重选择 */
  container: VideoContainerChoice;
  /** true = 静音导出（不出音轨） */
  muted: boolean;
}

export interface VideoExportNotice {
  text: string;
  tone: 'danger' | 'warn';
}

export interface UseVideoExportArgs {
  scene: SimScene | null;
  audio: SimPlaybackAudio | null;
  durationSeconds: number;
  keySetId: string;
  seVolume: number;
  volume: number;
  noteSkin: AppSettings['visual']['noteSkin'];
  /**
   * 作用域工程的封面（票 84）：背景是「AAO 舞台」时它填进相框；`null` = 没有封面（相框留空）。
   * 与开场 / 结算各自的 `cover` 同源（都由页面按作用域工程给）。
   */
  cover?: Blob | null;
  /** 文件名基础名（不含扩展名） */
  suggestedBaseName: string;
  /**
   * 视频开场（chart-preview 30）：`null` = 关掉开场（第 0 帧仍是前导负秒、总长 = 前导 + 谱面时长（结尾段另加 7.5s））。
   * 由页面按 `settings.export.opening` 组装（难度色由页面传，preview 域不 import 工程域）。
   */
  opening?: OpeningInput | null;
  /**
   * 结尾画面（chart-preview 52）：`null` = 关掉（末击尾段播完切末帧、总长 = 开场 + 前导 + 谱面 + 尾段）。
   * 由页面按 `settings.export.ending` 组装（封面 / 判定计数都由页面给）。
   */
  ending?: EndingInput | null;
}

export interface VideoExportController {
  spec: VideoExportSpec;
  setSpec: (patch: Partial<VideoExportSpec>) => void;
  /** null = 空闲（不显示进度卡） */
  progress: VideoExportProgress | null;
  /** 结果文案（失败 / 编码器不可用 / 已取消）；null = 没有 */
  notice: VideoExportNotice | null;
  busy: boolean;
  /** 已点取消、域层还在收尾：进度卡据此立刻给反馈（票 67） */
  cancelling: boolean;
  /** 本机实际会用的编码组合（null = 还没探）；**按需**探，不在挂载时白跑一次 isConfigSupported */
  support: VideoExportSupport | null;
  probing: boolean;
  /** 探一次（面板打开时调）；与真正导出走同一个判定，说的是同一件事 */
  probe: () => void;
  /** 跑一次导出；返回域那一层的结论（页面据此给成功 toast） */
  start: () => Promise<VideoExportOutcome | undefined>;
  cancel: () => void;
  /** 清掉结果文案（改规格 / 再导一次时） */
  dismissNotice: () => void;
}

/** 成功 toast 的文案：把**实际落盘的格式**说出来（MP4 / WebM 就够；codec 名是内部实现，用户看不懂） */
export function exportDoneText(outcome: VideoExportOutcome): string {
  return outcome.container
    ? t('preview.video.export.doneWith', { container: t(`preview.video.export.format.${outcome.container}`) })
    : t('preview.video.export.done');
}

/**
 * 导出结果的文案映射：失败与不可用**必须说出口**，不静默。
 *
 * 文案全走 i18n（域层只回失败档）：原始错误不拼进界面 —— 它已在域层 `logger.error`，
 * 拼上去只会把英文界面漏成中文、把普通用户看不懂的技术话漏进来。
 */
export function noticeFor(outcome: VideoExportOutcome): VideoExportNotice | null {
  if (!outcome.ok) {
    if (outcome.unsupported) return { text: t('preview.video.export.unsupported'), tone: 'danger' };
    const failedKey: MessageKey =
      outcome.failure === 'assets'
        ? 'preview.video.export.failedAssets'
        : outcome.failure === 'save'
          ? 'preview.video.export.failedSave'
          : 'preview.video.export.failed';
    return { text: t(failedKey), tone: 'danger' };
  }
  if (outcome.cancelled) return { text: t('preview.video.export.cancelled'), tone: 'warn' };
  return null;
}

export function useVideoExport(
  args: UseVideoExportArgs,
  run: (req: VideoExportRequest) => Promise<VideoExportOutcome> = runVideoExport,
): VideoExportController {
  const [spec, setSpecState] = useState<VideoExportSpec>({
    tier: DEFAULT_VIDEO_TIER,
    container: DEFAULT_VIDEO_CONTAINER,
    muted: false,
  });
  const [progress, setProgress] = useState<VideoExportProgress | null>(null);
  const [notice, setNotice] = useState<VideoExportNotice | null>(null);
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [support, setSupport] = useState<VideoExportSupport | null>(null);
  const [probing, setProbing] = useState(false);
  const cancelledRef = useRef(false);
  const noticeTimerRef = useRef<number | null>(null);

  const clearNoticeTimer = useCallback(() => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
  }, []);

  const updateNotice = useCallback((n: VideoExportNotice | null) => {
    clearNoticeTimer();
    setNotice(n);
    // 失败 / 不支持必须留到用户手动关闭或再导一次：长谱导出要几分钟，用户不会一直盯着
    // 右下角，5 秒自动消失等于没提示（2026-12-05 真机：临时盘满导致导出失败，提示早没了）。
    // 取消是用户主动动作，照旧自动收。
    if (n !== null && n.tone !== 'danger') {
      noticeTimerRef.current = window.setTimeout(() => {
        setNotice(null);
        noticeTimerRef.current = null;
      }, 5000);
    }
  }, [clearNoticeTimer]);

  useEffect(() => () => clearNoticeTimer(), [clearNoticeTimer]);

  /**
   * 探本机可用的编码组合。
   */
  const probe = useCallback(() => {
    setProbing(true);
    void probeVideoExportSupport({ tier: spec.tier, muted: spec.muted, preferred: spec.container })
      .then(setSupport)
      .catch(() => setSupport(null))
      .finally(() => setProbing(false));
  }, [spec.tier, spec.muted, spec.container]);

  const setSpec = useCallback((patch: Partial<VideoExportSpec>) => {
    setSpecState((prev) => ({ ...prev, ...patch }));
    updateNotice(null); // 改规格 = 上一次的失败文案不再适用
    setSupport(null); // 探测结论跟着规格走，改了就得重探（面板会再开一次）
  }, [updateNotice]);

  const dismissNotice = useCallback(() => updateNotice(null), [updateNotice]);

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    // 域层还在收尾（audio 段 / 背压），先把「已收到」画出来，别让点击像没点上
    setCancelling(true);
  }, []);

  const start = useCallback(async () => {
    if (busy || args.scene == null) return;
    cancelledRef.current = false;
    setCancelling(false);
    setBusy(true);
    updateNotice(null);
    setProgress({ phase: 'assets', frame: 0, totalFrames: 0 });
    // 探过的结论顺带作废：规格可能刚改过，重新导出的组合要重新问一遍浏览器
    setSupport(null);
    const started = Date.now();
    trail.record({ module: 'preview', action: 'export-start', meta: { container: spec.container } });
    let releaseLiveBg: (() => void) | undefined;
    try {
      // 票 97：点下「开始导出」这一刻就把自定义表演背景克隆成**导出自己的**位图 ——
      // 页面切走 / 换背景会 close 它自己那份，在途导出不能跟着失效。必须在 waitForPaint 之前完成，
      // 关死「让出首帧这一拍里页面先 close 位图」的竞态。
      const snapshot = await snapshotLiveBg(args.scene.customLiveBg ?? null);
      let snapshotReleased = false;
      const releaseSnapshot = snapshot
        ? () => {
            // 幂等：域层出帧结束会先释放一次，下面的 finally 兜底再调也只关一次
            if (snapshotReleased) return;
            snapshotReleased = true;
            snapshot.close();
          }
        : undefined;
      releaseLiveBg = releaseSnapshot;
      const exportScene = snapshot ? { ...args.scene, customLiveBg: snapshot } : args.scene;
      // 先让「导出中」这一帧真正画出来再开干（issue 16）：同一段微任务链里直接开干会把它压在首帧前
      await waitForPaint();
      const outcome = await run({
        scene: exportScene,
        audio: args.audio,
        durationSeconds: args.durationSeconds,
        cover: args.cover ?? null,
        keySetId: args.keySetId,
        seVolume: args.seVolume,
        volume: args.volume,
        noteSkin: args.noteSkin,
        tier: spec.tier,
        container: spec.container,
        muted: spec.muted,
        suggestedBaseName: args.suggestedBaseName,
        opening: args.opening ?? null,
        ending: args.ending ?? null,
        onProgress: setProgress,
        isCancelled: () => cancelledRef.current,
        releaseLiveBg: releaseSnapshot,
      });
      const result = !outcome.ok ? 'fail' : outcome.cancelled ? 'cancel' : 'ok';
      trail.record({
        module: 'preview',
        action: 'export-end',
        result,
        durationMs: Date.now() - started,
        meta: { container: outcome.container ?? spec.container },
      });
      updateNotice(noticeFor(outcome));
      return outcome;
    } catch (err) {
      trail.record({
        module: 'preview',
        action: 'export-end',
        result: 'fail',
        durationMs: Date.now() - started,
        meta: { container: spec.container },
      });
      logger.error('[preview]', '导出视频异常', err);
      updateNotice({ text: t('preview.video.export.failed'), tone: 'danger' });
      return undefined;
    } finally {
      // 兜底：域层在出帧结束已释放过一次；若它在更早的阶段退出（素材失败 / 不支持 / 取消），这里补关
      releaseLiveBg?.();
      setBusy(false);
      setCancelling(false);
      setProgress(null);
    }
  }, [args, busy, run, spec, updateNotice]);

  return {
    spec, setSpec, progress, notice, busy, cancelling,
    support, probing, probe, start, cancel, dismissNotice,
  };
}
