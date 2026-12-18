// usePlaybackCoordinator（候选 2 / 架构深化评审候选 2 / ADR-0004 §1/§2/§3/§4）：
// 播放会话流 = RAF 滚动跟随 + togglePlay/seek/jumpToMarker + 与 PlaybackScrollModel 协作。
// 拆出 Editor.tsx 内 ~100 行的播放编排代码。
//
// 行为保持：
//   - togglePlay：若已播则 stop；否则从 0 seek 后 engine.play() + 启动 RAF
//   - RAF 循环：每帧 engine.getSeconds() → 画布 setScrollY + 滚动条 scrollTop（按 PlaybackScrollModel 互映）
//   - seek：clamp 到 [0, duration]、engine.seek + setCurrentSeconds + 画布跟随
//   - jumpToMarker：起点存**秒**（issue 152），直接 seek + 启动播放，不再做拍→秒换算
//   - isPlaying 时完全锁定滚动条（onScroll 已在 Editor 侧判 isPlayingRef）
//   - 卸载自动 stopPlayback（防止挂载在其他页时仍在跑 RAF）
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AudioEngine } from '../audio/AudioEngine';
import type { PlaybackScrollModel } from './PlaybackScrollModel';
import { clampChartDuration } from '../audio/chartDuration';
import type { FinalVirtualCanvasHandle } from '../chart/components/canvas/FinalVirtualCanvas';
import { RefreshRateEstimator } from '../rendering';

/** 播放 HUD（时间码 / 进度条 / 画布叠加）写入 React 的周期。约 12.5Hz，票面 10–15Hz。 */
export const PLAYBACK_HUD_PERIOD_MS = 80;

/** 播放态 DOM 滚动条 scrollTop 同步周期（ms，issue 213）：约 30fps，削减高刷下 75% 的 DOM 重排与合成器颠簸 */
export const DOM_SCROLL_SYNC_PERIOD_MS = 33;

export interface UsePlaybackCoordinatorOptions {
  /** 引擎单例（Editor 持有） */
  engine: AudioEngine | null;
  /** 滚动模型（候选 1 拆出的 PlaybackScrollModel 单例） */
  scrollModel: PlaybackScrollModel | null;
  /** 滚动条容器 ref（chartAreaRef） */
  scrollContainerRef: React.RefObject<HTMLElement | null>;
  /** 画布 imperative ref（virtualCanvasRef） */
  canvasRef: React.RefObject<FinalVirtualCanvasHandle | null>;
  /** 当前谱面时长（秒） */
  ctxDuration: number;
  /** 改谱面时长（无音频；走 AudioSession，PlaybackContext 由桥同步） */
  setChartDuration: (sec: number) => void;
  /** 当前播放头秒数（写回 PlaybackContext） */
  setCurrentSeconds: (sec: number) => void;
  /** 播放状态（写回 PlaybackContext） */
  setIsPlaying: (v: boolean) => void;
  /** 登记暂停或定位的 scrollTop 回声。 */
  onProgrammaticScroll?: (top: number) => void;
  /** 会话已知滚动范围（virtualHeight - surface.h）：避免播放 rAF 开头读 scrollHeight/clientHeight 引发强制回流 */
  knownMaxScrollRef?: React.RefObject<number | null>;
  /** 票 301：会话共享的播放态 ref（start/stop 同步写，供 onScrollbarScroll 等热路径零延迟早退） */
  isPlayingRef?: React.MutableRefObject<boolean>;
  /** 票 301：会话共享的最近同步 DOM scrollTop ref（虚拟高度原子落地时同步刷新，避免 RAF 读陈旧缓存） */
  lastSyncedScrollTopRef?: React.MutableRefObject<number>;
}

export interface UsePlaybackCoordinatorReturn {
  isPlaying: boolean;
  togglePlay: () => void;
  seek: (sec: number) => void;
  /** 标记 PlayBar 进度条持续拖拽中：seek 期间走冷区轻量预览，避免主线程同步光栅阻塞。 */
  setScrubbing: (scrubbing: boolean) => void;
  jumpToMarker: () => void;
  /** 编辑时长（无音频时手动调整，issue 22 §4 / ADR-0005 §4） */
  changeDuration: (sec: number) => void;
  /** 手动停止（页面失活时） */
  stopPlayback: () => void;
}

export function usePlaybackCoordinator(opts: UsePlaybackCoordinatorOptions): UsePlaybackCoordinatorReturn {
  const {
    engine, scrollModel, scrollContainerRef, canvasRef,
    ctxDuration, setChartDuration, setCurrentSeconds, setIsPlaying, onProgrammaticScroll, knownMaxScrollRef,
    isPlayingRef: externalIsPlayingRef, lastSyncedScrollTopRef: externalLastSyncedScrollTopRef,
  } = opts;

  const [isPlaying, setIsPlayingState] = useState(false);
  const playbackRafRef = useRef<number | undefined>(undefined);
  const internalIsPlayingRef = useRef(false);
  const isPlayingRef = externalIsPlayingRef ?? internalIsPlayingRef;
  const scrubbingRef = useRef(false);
  const lastHudAtRef = useRef(0);
  const lastScrollSyncAtRef = useRef(0);
  const fallbackMaxScrollRef = useRef(0);
  const internalLastSyncedScrollTopRef = useRef(0);
  const lastSyncedScrollTopRef = externalLastSyncedScrollTopRef ?? internalLastSyncedScrollTopRef;
  // ctxDuration 走 ref：RAF 循环不依赖 React state 重新创建
  const durationRef = useRef(ctxDuration);
  durationRef.current = ctxDuration;

  const resolveMaxScroll = useCallback(
    (container: HTMLDivElement | null) =>
      knownMaxScrollRef?.current ?? (container ? container.scrollHeight - container.clientHeight : 0),
    [knownMaxScrollRef],
  );

  const stopPlayback = useCallback(() => {
    isPlayingRef.current = false;
    setIsPlayingState(false);
    scrollModel?.setPlaying(false);
    if (playbackRafRef.current !== undefined) {
      cancelAnimationFrame(playbackRafRef.current);
      playbackRafRef.current = undefined;
    }
    engine?.pause();
    if (engine) {
      const sec = Math.min(engine.getSeconds(), durationRef.current);
      setCurrentSeconds(sec);
      // issue 213 / 214: 停止播放时 DOM scrollTop 与画布 scrollY 立即 100% 同步吸附，杜绝位置残留与回弹（保持 issue 75 / 134 不变量）
      const container = scrollContainerRef.current as HTMLDivElement | null;
      const canvas = canvasRef.current;
      if (scrollModel) {
        const maxScroll = resolveMaxScroll(container);
        const { scrollY, scrollTop } = scrollModel.scrollTargetForSeconds(sec, maxScroll);
        canvas?.setScrollY(scrollY);
        if (container && (scrollTop === 0 || Math.abs(scrollTop - container.scrollTop) > 0.5)) {
          onProgrammaticScroll?.(scrollTop);
          lastSyncedScrollTopRef.current = scrollTop;
          container.scrollTop = scrollTop;
        }
      }
    }
    canvasRef.current?.setPlaybackActive?.(false);
    setIsPlaying(false);
  }, [engine, scrollModel, setIsPlaying, setCurrentSeconds, canvasRef, scrollContainerRef, onProgrammaticScroll, resolveMaxScroll]);

  const startPlaybackLoop = useCallback(() => {
    if (playbackRafRef.current !== undefined) cancelAnimationFrame(playbackRafRef.current);
    isPlayingRef.current = true;
    setIsPlayingState(true);
    scrollModel?.setPlaying(true);
    canvasRef.current?.setPlaybackActive?.(true);
    lastHudAtRef.current = 0;
    lastScrollSyncAtRef.current = 0;
    const initContainer = scrollContainerRef.current as HTMLDivElement | null;
    fallbackMaxScrollRef.current = initContainer ? initContainer.scrollHeight - initContainer.clientHeight : 0;
    lastSyncedScrollTopRef.current = initContainer ? initContainer.scrollTop : 0;
    const estimator = new RefreshRateEstimator((classified) => {
      canvasRef.current?.setFrameInterval?.(classified);
    });
    const loop = (timestamp: DOMHighResTimeStamp) => {
      if (!isPlayingRef.current) return;
      // issue 213：播放循环采样物理 rAF 回调时间戳，经滑动窗口中位数滤波识别 60Hz/120Hz/144Hz 并动态注入
      estimator.sample(timestamp);
      const e = engine;
      const canvas = canvasRef.current;
      const model = scrollModel;
      if (!e || !canvas || !model) return;
      const current = e.getSeconds();
      const now = performance.now();
      if (now - lastHudAtRef.current >= PLAYBACK_HUD_PERIOD_MS) {
        lastHudAtRef.current = now;
        setCurrentSeconds(current);
      }
      if (current >= durationRef.current) {
        stopPlayback();
        return;
      }
      const container = scrollContainerRef.current as HTMLDivElement | null;
      const maxScroll = knownMaxScrollRef?.current ?? fallbackMaxScrollRef.current;
      const { scrollY, scrollTop } = model.scrollTargetForSeconds(current, maxScroll);
      canvas.setScrollY(scrollY, 'playback');
      // issue 213 / 265：DOM scrollTop 降频至约 30fps (~33ms) 同步，并用 ref 比较避免每帧读 scrollTop 触发回流
      if (container && now - lastScrollSyncAtRef.current >= DOM_SCROLL_SYNC_PERIOD_MS && Math.abs(scrollTop - lastSyncedScrollTopRef.current) > 0.5) {
        lastScrollSyncAtRef.current = now;
        lastSyncedScrollTopRef.current = scrollTop;
        container.scrollTop = scrollTop;
      }
      e.tick();
      playbackRafRef.current = requestAnimationFrame(loop);
    };
    playbackRafRef.current = requestAnimationFrame(loop);
  }, [engine, scrollModel, canvasRef, scrollContainerRef, setCurrentSeconds, stopPlayback, knownMaxScrollRef]);

  /** 启动播放的唯一入口（issue 152：togglePlay 与 jumpToMarker 共用，不再各写一份 play().then）。 */
  const startPlayback = useCallback(() => {
    if (!engine || engine.isPlaying) return;
    void engine.play().then(() => {
      setIsPlaying(true);
      startPlaybackLoop();
    });
  }, [engine, startPlaybackLoop, setIsPlaying]);

  const togglePlay = useCallback(() => {
    if (!engine) return;
    if (engine.isPlaying) {
      stopPlayback();
      return;
    }
    if (engine.getSeconds() >= durationRef.current) {
      engine.seek(0);
    }
    startPlayback();
  }, [engine, startPlayback, stopPlayback]);

  const setScrubbing = useCallback((scrubbing: boolean) => {
    scrubbingRef.current = scrubbing;
  }, []);

  const seek = useCallback((sec: number) => {
    if (!engine) return;
    const clamped = Math.max(0, Math.min(sec, durationRef.current));
    engine.seek(clamped);
    setCurrentSeconds(clamped);
    const canvas = canvasRef.current;
    const model = scrollModel;
    const container = scrollContainerRef.current as HTMLDivElement | null;
    if (canvas && model) {
      // issue 75：滚动条 DOM scrollTop 必须与画布**同源**写入（与 RAF 循环同一口径）。
      // 此前 seek 只推画布，滚动条停在旧位置；切页回来第一次滚动就用陈旧 scrollTop
      // 反算 scrollY，把画布拉回旧播放位置。
      const maxScroll = resolveMaxScroll(container);
      const { scrollY, scrollTop } = model.scrollTargetForSeconds(clamped, maxScroll);
      if (scrubbingRef.current) canvas.setScrollY(scrollY, 'playbar');
      else canvas.setScrollY(scrollY);
      if (container && Math.abs(scrollTop - container.scrollTop) > 0.5) {
        onProgrammaticScroll?.(scrollTop);
        lastSyncedScrollTopRef.current = scrollTop;
        container.scrollTop = scrollTop;
      }
    }
    if (!engine.isPlaying && (isPlayingRef.current || playbackRafRef.current !== undefined)) {
      stopPlayback();
    }
  }, [engine, scrollModel, canvasRef, scrollContainerRef, setCurrentSeconds, stopPlayback, onProgrammaticScroll, resolveMaxScroll]);

  /**
   * 回跳播放起点（ADR-0004 §4 / issue 152）：起点是**秒**，直接交给 `seek` ——
   * 因此继承它的 duration 夹取与 issue 75 的「滚动条 scrollTop 与画布同源写入」，
   * 不再自己 seek + 另起一份播放启动（旧实现回跳后滚动条不跟画布）。
   */
  const jumpToMarker = useCallback(() => {
    const seconds = canvasRef.current?.getMarkerSeconds?.();
    if (seconds == null) return;
    seek(seconds);
    startPlayback();
  }, [canvasRef, seek, startPlayback]);

  const changeDuration = useCallback((sec: number) => {
    if (!(sec > 0)) return;
    const clamped = clampChartDuration(sec); // 默认 / 上下界 / 夹取的唯一口径（issue 28 P6 上限 30 分钟）
    setChartDuration(clamped);
    durationRef.current = clamped;
  }, [setChartDuration]);

  // 卸载自动停播放（防止页面失活但 hook 仍存活时 RAF 漏跑）
  useEffect(() => () => { stopPlayback(); }, [stopPlayback]);

  return {
    isPlaying,
    togglePlay,
    seek,
    setScrubbing,
    jumpToMarker,
    changeDuration,
    stopPlayback,
  };
}
