// useChartViewSession（架构深化评审候选 4）：谱面视口会话 —— 画布视口装配的单一所有者。
//
// 原 WorkspacePage L90-351 的五条手工接线里，属于「视口」的四条搬到这里：
//   1. 渲染面测量 —— useSurfaceSize + 消费方注入的实时门控（面板过渡 / 拖拽改宽）；
//   2. 几何生命周期 —— useChartSpace（issue 134：布局轴几何唯一一份，与画布 bind 同一引用）；
//   3. 滚动模型与它的 DOM 不变量 —— useScrollModel + `.virtual-content` 高度写入 / 首次置底（时间原点，issue 63）/
//      比例位回写 / 按秒重锚 / 滚动条回声识别（issue 75 / 98 / 134）；
//   4. 播放 RAF —— usePlaybackCoordinator（秒 → 画布 setScrollY + 滚动条 scrollTop 同源写入）。
//
// 不拥有（留消费方）：音频会话 / 音频桥 / 持久化 / 快捷键 / 只读闸门；播放头**秒数状态**仍归
// 消费方（工作台 = PlaybackContext）—— 会话经 onSecondsChange 上报，不造第二真相源。
//
// 依赖方向：playback → chart（布局 / 几何）与 playback 自身；**不 import pages / app、不读 Context**，
// 输入全部来自消费方。工作台页与将来的预览页（chart-preview 依赖规则：preview 不得 import pages/）
// consume 同一 interface —— 本票要消的就是「预览只能复制一份装配」的泄漏。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject, UIEvent } from 'react';
import type { ChartNote } from '../chart/types';
import type { ChartGeometry, SurfaceSize } from '../chart/geometry/ChartGeometry';
import { useChartSpace } from '../chart/geometry/ChartSpace';
import { useSurfaceSize } from '../chart/layout/useSurfaceSize';
import type { AudioEngine } from '../audio/AudioEngine';
import type { FinalVirtualCanvasHandle } from '../chart/components/canvas/FinalVirtualCanvas';
import { usePlaybackCoordinator, type UsePlaybackCoordinatorReturn } from './usePlaybackCoordinator';
import type { PlaybackScrollModel, ReAnchorTarget } from './PlaybackScrollModel';
import {
  isProgrammaticScrollEcho, registerScrollEcho, useScrollModel, type ProgrammaticScrollEcho,
} from './useScrollModel';

/** 票 301：叠加滚动条（macOS / Windows「自动隐藏滚动条」）量不到槽宽时的兜底宽度（px）。
 *  同时用于播放期右缘透明挡板宽度与「按下的是滚动条槽」命中判定，避免两处各写一个 14。 */
export const OVERLAY_SCROLLBAR_SLOT_WIDTH = 14;

export interface UseChartViewSessionOptions {
  /** 滚动宿主（画布区的 `overflow: auto` 容器）ref：`.virtual-content` 与 scrollTop 的落点 */
  containerRef: RefObject<HTMLDivElement | null>;
  /** 画布 imperative 句柄 ref（setScrollY / setPlaybackActive / getMarkerSeconds） */
  canvasRef: RefObject<FinalVirtualCanvasHandle | null>;
  /** 谱面音符（布局轴几何输入） */
  notes: ChartNote[];
  /** 谱面长度（秒；有音频 = 音频时长，无音频 = 显式字段） */
  chartDuration: number;
  /** 纵向比例（设置 display.verticalRatio） */
  verticalRatio: number;
  /** 用户缩放（UI） */
  scale: number;
  /** 音频引擎（播放 RAF 用；无音频 = null） */
  engine: AudioEngine | null;
  /** 渲染面测量实时门控（面板过渡 / 拖拽改宽期间逐帧提交，见 useSurfaceSize） */
  live?: () => boolean;
  /** 页面激活态（issue 169：切回工作台前台时同步尺寸） */
  active?: boolean;
  /** 播放头秒数写回（约 12.5Hz；工作台写 PlaybackContext） */
  onSecondsChange: (sec: number) => void;
  /** 播放状态写回 */
  onPlayingChange: (playing: boolean) => void;
  /** 谱面长度变更写回（无音频手动调长，经消费方写自己的真相源） */
  onChartDurationChange?: (sec: number) => void;
  judgeLineOffsetRatio?: number;
  /** 右侧预留宽度（CSS px，issue 299 工作台小地图；默认 0） */
  rightReservedWidth?: number;
}

/** 会话的对外面：视口四件 + 两个 DOM 直连 handler，播放面沿用协调器的（不逐字重抄一份）。 */
export interface ChartViewSession extends UsePlaybackCoordinatorReturn {
  /** 渲染面尺寸（null = ResizeObserver 尚未回调） */
  surface: SurfaceSize | null;
  /** 与画布 / 滚动模型同一份布局轴几何（issue 134） */
  geometry: ChartGeometry;
  /** 滚动模型单例：秒 ↔ scrollY ↔ 滚动条 的唯一数学 */
  scrollModel: PlaybackScrollModel;
  /** 虚拟内容高度（写 `.virtual-content`） */
  virtualHeight: number;
  /** 画布 onScrollChange 直连（虚拟高度 + 锚点观察） */
  onCanvasScrollChange: (scrollY: number, height: number) => void;
  /** 滚动宿主 onScroll 直连（回声识别 → 画布跟随 → seek） */
  onScrollbarScroll: (e: UIEvent<HTMLDivElement>) => void;
  /**
   * issue 166：「打开 / 恢复谱面 → 视口归零到时间原点（首条 BPM）」的显式落点。
   * 由消费方在工程恢复（切工程 / 切谱面 / 冷启动首次恢复）后调用。
   * 只置位 + 立即尝试一次，真正的权威写入在几何与虚拟高度落地后的 effect 里再来一遍
   * （调用方触发时新几何还没进 DOM，此刻单独写会写进旧几何 —— 原 bug 里 `seek(0)` 就是这么被重锚冲掉的）。
   */
  resetToStart: () => void;
}

export function useChartViewSession(opts: UseChartViewSessionOptions): ChartViewSession {
  const {
    containerRef, canvasRef, notes, chartDuration, verticalRatio, scale, engine,
    live, active, onSecondsChange, onPlayingChange, onChartDurationChange, judgeLineOffsetRatio,
    rightReservedWidth = 0,
  } = opts;

  // === 流 1：渲染面测量（候选 2 拆出，issue 36 / 38 不变量保留） ===
  // 实时门控由消费方注入（工作台：展开/收起侧栏的 200ms width 过渡或拖拽改宽面板期间，
  // 令测量逐帧提交，使画布缓冲始终贴合容器实时宽度 —— 否则合并器在过渡后半段冻结提交，
  // 缓冲被 CSS 拉伸，轨道出现"瞬间偏宽再回弹"；同一根因也影响拖拽）。
  const surface = useSurfaceSize(containerRef, { live, active });
  const judgeLineOffsetPx = judgeLineOffsetRatio && surface ? Math.round(judgeLineOffsetRatio * surface.h) : 0;

  // === 流 2：布局轴几何唯一生命周期（issue 134：画布 + 滚动模型 bind 同一引用） ===
  const { geometry, chartEndKey } = useChartSpace({
    notes, ctxDuration: chartDuration, surface, verticalRatio, rightReservedWidth,
  });

  // === 流 3：滚动模型（候选 1 拆出；候选 2 再做生命周期封装） ===
  const { scrollModel, consumePendingReAnchor } = useScrollModel({
    geometry, scale, chartEndKey, judgeLineOffsetPx,
  });

  const programmaticScrollTopRef = useRef<ProgrammaticScrollEcho | null>(null);
  const onProgrammaticScroll = useCallback((top: number) => {
    programmaticScrollTopRef.current = registerScrollEcho(top);
  }, []);

  const [virtualHeight, setVirtualHeight] = useState(0);
  const virtualHeightRef = useRef(0);
  virtualHeightRef.current = virtualHeight;
  const surfaceRef = useRef(surface);
  surfaceRef.current = surface;
  // 票 301：knownMaxScrollRef 仅在 .virtual-content 高度已提交到 DOM 的 useLayoutEffect 中刷新，
  // 杜绝 render 期或子画布上报期提前写入新值导致播放 RAF 拿新 maxScroll 去写旧 scrollHeight 的 DOM
  const knownMaxScrollRef = useRef<number | null>(null);
  const isPlayingRef = useRef(false);
  const lastSyncedScrollTopRef = useRef(0);

  // === 流 4：播放协调（RAF + togglePlay/seek/jumpToMarker） ===
  const playback = usePlaybackCoordinator({
    engine,
    scrollModel,
    scrollContainerRef: containerRef,
    canvasRef,
    ctxDuration: chartDuration,
    setChartDuration: (sec) => onChartDurationChange?.(sec),
    setCurrentSeconds: onSecondsChange,
    setIsPlaying: onPlayingChange,
    onProgrammaticScroll,
    knownMaxScrollRef,
    isPlayingRef,
    lastSyncedScrollTopRef,
  });

  // === DOM 不变量：virtualHeight 写入 / 首次置底 / 比例位回写 / 按秒重锚 / 滚动条回声 ===
  // 画布 onScrollChange：写虚拟高度 + 喂滚动模型做锚点观察（SKIP 保护由模型内处理）
  // lastCanvasScrollYRef：画布侧最新 scrollY，供 virtualHeight 落地后重写滚动条比例位（见下方 layout effect）
  const lastCanvasScrollYRef = useRef(0);
  // issue 166：「待归零到时间原点（首条 BPM）」标记（见 resetToStart）。
  const pendingResetToStartRef = useRef(false);

  const onCanvasScrollChange = useCallback((scrollY: number, height: number) => {
    lastCanvasScrollYRef.current = scrollY;
    setVirtualHeight(height);
    if (!isPlayingRef.current) {
      scrollModel.noteScrollObserved(scrollY);
    }
  }, [scrollModel]);

  /**
   * 程序化写「秒 → 画布 scrollY + 滚动条 scrollTop」的同源口径（issue 75 / issue 166 共用）：
   * 两条写入必须成对，只推画布 = 两个真相源分裂（下一个滚动事件会用陈旧的 scrollTop 反算）。
   */
  const writeScrollTarget = useCallback((target: ReAnchorTarget): boolean => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return false;
    canvas.setScrollY(target.scrollY);
    lastSyncedScrollTopRef.current = target.scrollTop;
    container.scrollTop = target.scrollTop;
    onProgrammaticScroll(target.scrollTop);
    return true;
  }, [canvasRef, containerRef, onProgrammaticScroll]);

  /**
   * issue 166：把视口**归零到时间原点**（首条 BPM；判定线落在谱面开头，ADR-0005 §7）。
   * 与「按秒重锚」相反：不保留当前秒，而是把锚点秒归 0 并丢弃待重锚，再按 issue 75 的同源口径
   * 写画布 scrollY + 滚动条 scrollTop，并登记回声（吞掉写入自身派发的 scroll 事件）。
   * @returns 是否真的落了（DOM 尚无滚动范围时返回 false，由调用方保持待归零标记）
   */
  const applyResetToStart = useCallback((): boolean => {
    const container = containerRef.current;
    if (!canvasRef.current || !container) return false;
    const maxScroll = container.scrollHeight - container.clientHeight;
    if (maxScroll <= 0) return false;
    scrollModel.resetAnchorToStart();
    const target = scrollModel.scrollTargetForSeconds(0, maxScroll);
    if (!writeScrollTarget(target)) return false;
    lastCanvasScrollYRef.current = target.scrollY; // 与画布同源，供后续比例位回写
    // 秒数仍归消费方（会话不持第二份），但这里与 `onScrollbarScroll` 同一条上报通道：
    // 归零后判定线处就是 0 秒，顺手把"陈旧 scroll 事件写歪的秒数"纠正回来。
    onSecondsChange(0);
    return true;
  }, [scrollModel, canvasRef, containerRef, onSecondsChange, writeScrollTarget]);

  const resetToStart = useCallback(() => {
    // 只置位：此刻（工程恢复回调里）新几何还没进渲染，立即写会写进**旧**几何
    // （原 bug 里 `seek(0)` 就是这么被随后的重锚冲掉的）。真正的写入见下方 effect。
    pendingResetToStartRef.current = true;
  }, []);

  // 设置虚拟内容高度 + 首次置底（初始滚动 = 时间原点/起点）
  // 票 301：改为 useLayoutEffect，使 `.virtual-content` 高度变更与 `scrollTop` 比例回写在同一次 paint 前原子完成，
  // 并同步刷新 knownMaxScrollRef；播放期以权威播放时钟 `engine.getSeconds()` 映射目标 scrollTop 并同步
  // lastSyncedScrollTopRef，消除缩放/纵向比例变化时滚回起播旧位与 RAF 往返拉扯的上下跳动。
  const initialScrollDone = useRef(false);
  useLayoutEffect(() => {
    const scrollContainer = containerRef.current;
    if (!scrollContainer || virtualHeight <= 0) return;
    const contentElement = scrollContainer.querySelector('.virtual-content') as HTMLElement;
    if (!contentElement) return;
    contentElement.style.height = `${virtualHeight}px`;
    const maxScroll = Math.max(0, scrollContainer.scrollHeight - scrollContainer.clientHeight);
    knownMaxScrollRef.current = surfaceRef.current
      ? Math.max(0, virtualHeight - surfaceRef.current.h)
      : (maxScroll > 0 ? maxScroll : null);
    if (!initialScrollDone.current) {
      scrollContainer.scrollTop = scrollContainer.scrollHeight - scrollContainer.clientHeight;
      initialScrollDone.current = true;
      scrollModel.markInitialized();
      lastSyncedScrollTopRef.current = scrollContainer.scrollTop;
      // issue 166 RC-2：置底写入**同样要登记回声**。此前只有比例回写分支登记，于是置底自己
      // 引发的 scroll 事件被当成手滚，用"旧几何下的底部"反算出一个非零秒（冷启动实测 1.498s，
      // 事件派发晚时可以反算出 90s），既写歪画布也写歪秒数、还把锚点从 0 推开。
      onProgrammaticScroll(scrollContainer.scrollTop);
    } else {
      // 缩放（Ctrl+滚轮/工具栏）/谱长/渲染面变化都会改变 scrollHeight：旧 scrollTop 与新滚动范围
      // 不再对应同一谱面位置——若越界，浏览器会钳制 scrollTop 并触发 scroll 事件，把画布 scrollY
      // 拉回端点（"起始线/首拍 BPM 线缩放漂移后回弹"的次生通路）。这里在高度落地后按画布 scrollY
      // 重写滚动条比例位（与播放 RAF 同款 0.5px 守卫）；滚动条来源的滚动不经过此分支（高度不变）。
      const targetScrollTop = isPlayingRef.current && engine
        ? scrollModel.scrollTargetForSeconds(engine.getSeconds(), maxScroll).scrollTop
        : scrollModel.canvasScrollYToScrollTop(lastCanvasScrollYRef.current, maxScroll);
      if (Math.abs(targetScrollTop - scrollContainer.scrollTop) > 0.5) {
        scrollContainer.scrollTop = targetScrollTop;
      }
      lastSyncedScrollTopRef.current = targetScrollTop;
      // 无论是否实际写入都登记期望值：浏览器可能把写入值取整存储，回声事件据此识别并吞掉
      onProgrammaticScroll(targetScrollTop);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [virtualHeight]);

  // surface.h 单独变化（极少数 virtualHeight 恰巧不变的情形）也保持 knownMaxScrollRef 同步
  useLayoutEffect(() => {
    const vh = virtualHeightRef.current;
    if (surface && vh > 0) {
      knownMaxScrollRef.current = Math.max(0, vh - surface.h);
    }
  }, [surface]);

  // issue 166：归零在**下一次提交**落地 —— 那时几何已是恢复后的新值（置位发生在恢复回调里，
  // 此刻写就会写进旧几何，这正是原 bug 里 `seek(0)` 被重锚冲掉的原因）。
  // **为什么不给依赖数组**：归零要抢在"恢复那一次提交"上落地，而它未必改变 `virtualHeight`
  // / `chartEndKey`（恢复的谱面与默认值相同时两个依赖都不动，effect 就不跑，标记会潜伏到
  // 后面某次无关的几何变化才发作 —— 那会把 issue 24「编辑中改谱长保留当前秒」打成归零）。
  // 无依赖 = 每次提交都检查一次，标记随即清除，语义是"恢复后的第一次提交"，不是"某类变化"。
  // 位置：置底 effect 之后、重锚 effect 之前 —— 归零清掉了待重锚，重锚那一次便自然 no-op。
  useEffect(() => {
    if (!pendingResetToStartRef.current) return;
    // 落地失败（DOM 还没有滚动范围）→ 保留标记，下一次提交再试；成功就立刻清掉，不潜伏。
    if (applyResetToStart()) pendingResetToStartRef.current = false;
  });

  // virtualHeight 就绪后消费待重锚项（候选 1 不变量：谱面末端变化后按秒重锚，判定线处秒数稳定）。
  // 依赖须含 chartEndKey：仅宽度类 surface 变化（不改 virtualHeight）也会置位待重锚，若只在
  // virtualHeight 变化时消费，标记会潜伏到下一次缩放才发作，把鼠标锚定的视图强拉回锚点秒
  //（宽度-only 变化时重锚为恒等操作，此处消费是无害 no-op）。
  useEffect(() => {
    const container = containerRef.current;
    if (!canvasRef.current || !container) return;
    const maxScroll = container.scrollHeight - container.clientHeight;
    const target = consumePendingReAnchor(maxScroll);
    if (!target) return;
    writeScrollTarget(target); // 与归零 / issue 75 同一条同源写入
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [virtualHeight, chartEndKey]);

  // issue 218：判定线向上偏移调节时，画面同步跟随移动（重锚消费）
  useEffect(() => {
    const container = containerRef.current;
    if (!canvasRef.current || !container) return;
    const maxScroll = container.scrollHeight - container.clientHeight;
    const target = consumePendingReAnchor(maxScroll);
    if (!target) return;
    writeScrollTarget(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [judgeLineOffsetPx]);

  // issue 292：区分普通滚轮滚动（'wheel'）与原生滚动条滑块/轨道拖动（'scrollbar'）。
  // 在滚动宿主捕获阶段记录非 Ctrl 的 wheel 时间戳，pointerdown / mousedown 时立即清零
  // （Chromium 点击原生滚动条常只派发 mousedown 而非 pointerdown），
  // 使后续 300ms 内的滚轮惯性/平滑滚帧走 'wheel'，拖动滑块 100% 走 'scrollbar'（保留 issue 249 停稳门控）。
  const WHEEL_SCROLL_WINDOW_MS = 300;
  const lastWheelAtRef = useRef(0);
  const scrollbarDraggingRef = useRef(false);
  // 票 301：滚动条槽几何只在渲染面变化时量一次；指针按下热路径（放音符/框选）只读 ref，零强制回流。
  const scrollbarSlotRef = useRef<{ right: number; width: number } | null>(null);
  useLayoutEffect(() => {
    if (!surface) return;
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    // 未完成布局（隐藏 / 测试环境 rect 全 0）不缓存，按下时再按需补量一次
    if (rect.right <= 0) return;
    scrollbarSlotRef.current = {
      right: rect.right,
      width: Math.max(0, el.offsetWidth - el.clientWidth),
    };
  }, [containerRef, surface]);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheelCapture = (ev: WheelEvent) => {
      if (!ev.ctrlKey) lastWheelAtRef.current = performance.now();
    };
    const onDownCapture = (ev: MouseEvent | PointerEvent) => {
      lastWheelAtRef.current = 0;
      let slot = scrollbarSlotRef.current;
      if (!slot) {
        const rect = el.getBoundingClientRect();
        if (rect.right <= 0) {
          scrollbarDraggingRef.current = false;
          return;
        }
        slot = scrollbarSlotRef.current = {
          right: rect.right,
          width: Math.max(0, el.offsetWidth - el.clientWidth),
        };
      }
      // 经典滚动条槽宽 > 0，命中右缘那一条；叠加滚动条量不到槽宽，按兜底宽度命中右缘。
      const slotWidth = slot.width > 0 ? slot.width : OVERLAY_SCROLLBAR_SLOT_WIDTH;
      scrollbarDraggingRef.current = ev.clientX >= slot.right - slotWidth;
    };
    const clearScrollbarDrag = () => {
      scrollbarDraggingRef.current = false;
    };
    el.addEventListener('wheel', onWheelCapture, { passive: true, capture: true });
    el.addEventListener('pointerdown', onDownCapture, { passive: true, capture: true });
    el.addEventListener('mousedown', onDownCapture, { passive: true, capture: true });
    window.addEventListener('pointerup', clearScrollbarDrag, { passive: true, capture: true });
    window.addEventListener('mouseup', clearScrollbarDrag, { passive: true, capture: true });
    // 票 301：拖滚动条时指针被系统取消（拖出窗口 / OS 手势）也要清掉按下态，避免下次开播误折叠一帧
    window.addEventListener('pointercancel', clearScrollbarDrag, { passive: true, capture: true });
    window.addEventListener('blur', clearScrollbarDrag);
    return () => {
      el.removeEventListener('wheel', onWheelCapture, { capture: true });
      el.removeEventListener('pointerdown', onDownCapture, { capture: true });
      el.removeEventListener('mousedown', onDownCapture, { capture: true });
      window.removeEventListener('pointerup', clearScrollbarDrag, { capture: true });
      window.removeEventListener('mouseup', clearScrollbarDrag, { capture: true });
      window.removeEventListener('pointercancel', clearScrollbarDrag, { capture: true });
      window.removeEventListener('blur', clearScrollbarDrag);
    };
  }, [containerRef]);

  // 票 301：播放期非 Ctrl 普通滚轮冒泡拦截（覆盖起点旗帜 / BPM 输入框等非 <canvas> 子元素）；
  // 只在播放期挂载，非播放态不引入额外非被动监听。已由胶囊（issue 246）preventDefault 的内部滚动不受影响。
  useEffect(() => {
    if (!playback.isPlaying) return;
    const el = containerRef.current;
    if (!el) return;
    const onWheelBubble = (ev: WheelEvent) => {
      if (!ev.ctrlKey && !ev.defaultPrevented) ev.preventDefault();
    };
    el.addEventListener('wheel', onWheelBubble, { passive: false });
    return () => el.removeEventListener('wheel', onWheelBubble);
  }, [playback.isPlaying, containerRef]);

  // 票 301（S3）：暂停态按住右侧原生滚动条不松手同时按空格开播时，Chromium 合成器滚动条控制器
  // 已建立指针捕获，单靠兄弟挡板无法打断本次已起手的拖动。临时折叠 `.virtual-content` 1 个合成提交
  // （2×rAF，配合 scrollbar-gutter: stable 保持 clientWidth 恒定零 ResizeObserver 触发）彻底销毁
  // 合成器捕获；恢复后立即按权威时钟同步 scrollTop，松手前继续拖动也不再闪烁与掉帧。
  useLayoutEffect(() => {
    if (!playback.isPlaying || !scrollbarDraggingRef.current) return;
    const el = containerRef.current;
    if (!el) return;
    const contentEl = el.querySelector('.virtual-content') as HTMLElement | null;
    if (!contentEl) return;

    scrollbarDraggingRef.current = false;
    const prevGutter = el.style.scrollbarGutter;
    const prevDisplay = contentEl.style.display;
    el.style.scrollbarGutter = 'stable';
    contentEl.style.display = 'none';

    let raf1 = 0;
    let raf2 = 0;
    let restored = false;
    const restore = () => {
      if (restored) return;
      restored = true;
      contentEl.style.display = prevDisplay;
      el.style.scrollbarGutter = prevGutter;
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      if (maxScroll > 0 && engine) {
        const targetTop = scrollModel.scrollTargetForSeconds(engine.getSeconds(), maxScroll).scrollTop;
        lastSyncedScrollTopRef.current = targetTop;
        el.scrollTop = targetTop;
        onProgrammaticScroll(targetTop);
      }
    };
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(restore);
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      restore();
    };
  }, [playback.isPlaying, containerRef, engine, scrollModel, onProgrammaticScroll]);

  // 滚动条 onScroll：唯一滚动来源；播放中首行即早退（零 DOM 布局读取，避免 30Hz 强制回流 + 双向反馈自锁，ADR-0004 §1 / 票 301）
  const onScrollbarScroll = (e: UIEvent<HTMLDivElement>) => {
    if (isPlayingRef.current || playback.isPlaying) return;
    const target = e.target as HTMLDivElement;
    const scrollTop = target.scrollTop;
    // issue 98：程序化 scrollTop 回声（±1px）在 TTL 内吞掉；过期后同一位置当手滚。
    if (isProgrammaticScrollEcho(scrollTop, programmaticScrollTopRef.current)) return;
    const maxScroll = target.scrollHeight - target.clientHeight;
    if (maxScroll <= 0 || !canvasRef.current) return;
    const canvasScrollY = scrollModel.scrollTopToCanvasScrollY(scrollTop, maxScroll);
    const isWheel = lastWheelAtRef.current > 0 && (performance.now() - lastWheelAtRef.current) <= WHEEL_SCROLL_WINDOW_MS;
    canvasRef.current.setScrollY(canvasScrollY, isWheel ? 'wheel' : 'scrollbar');
    const seconds = scrollModel.secondsForScrollY(canvasScrollY);
    scrollModel.noteScrollObserved(canvasScrollY);
    engine?.seek(seconds);
    onSecondsChange(seconds);
  };

  return {
    surface,
    geometry,
    scrollModel,
    virtualHeight,
    onCanvasScrollChange,
    onScrollbarScroll,
    resetToStart,
    ...playback,
  };
}
