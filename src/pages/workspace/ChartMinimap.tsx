// 工作台谱面画布小地图（issue 299）：
// - 独占 .ws-chart-area 内粘性层右侧最外 60px（不改画布测量宽度，开关不引起轨道位移/瓦片重建）。
// - 数据源：无 React 状态订阅画布实时 scrollY（含播放 RAF 每帧推进），不监听 DOM scroll 事件。
// - 导航写入：拖视口框 / 点击跳转直接写滚动宿主 DOM scrollTop，交由 onScrollbarScroll 接手
//   （自动继承 'scrollbar' 冷瓦片延迟光栅、engine.seek、播放中早退），绝不调用 writeScrollTarget。
// - 滚轮：非 Ctrl 复用画布共用 applyChartWheelScroll；Ctrl+滚轮交回画布 zoomByWheelDelta；
//   播放中非 Ctrl 滚轮 preventDefault 丢弃，Ctrl+滚轮照常缩放。
// - 渲染：分块离屏音符缓存 + 独立选区高亮层；编辑重绘 RAF 合帧，播放期只平移/合成可见块。
import { memo, useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import type { ChartGeometry, SurfaceSize } from '../../chart/geometry/ChartGeometry';
import type { ChartNote, SelectionItem } from '../../chart/types';
import type { PlaybackScrollModel } from '../../playback/PlaybackScrollModel';
import type { FinalVirtualCanvasHandle } from '../../chart/components/canvas/FinalVirtualCanvas';
import { applyChartWheelScroll } from '../../chart/components/canvas/wheelScroll';
import {
  MINIMAP_WIDTH,
  computeMinimapLayout,
  minimapClickToScrollY,
  minimapDragToScrollY,
  minimapPxPerSecond,
  type MinimapLayout,
} from '../../chart/minimap/minimapMapping';
import {
  createMinimapNoteChunkCache,
  drawMinimapSelection,
  resolveMinimapDensity,
  type MinimapNoteChunkCache,
} from '../../chart/minimap/minimapRenderer';
import type { AppSettings } from '../../settings/AppSettings';
import { t } from '../../i18n';
import './ChartMinimap.css';

export interface ChartMinimapProps {
  canvasRef: RefObject<FinalVirtualCanvasHandle | null>;
  scrollHostRef: RefObject<HTMLDivElement | null>;
  geometry: ChartGeometry;
  scrollModel: PlaybackScrollModel;
  surface: SurfaceSize;
  notes: ChartNote[];
  selectedItems: SelectionItem[];
  beatDisplay: number;
  minimapScale: number;
  imageQuality: AppSettings['display']['imageQuality'];
  invertWheel: boolean;
  judgeLineOffsetPx: number;
  isPlaying: boolean;
}

interface PaintSignature {
  chartTopY: number;
  minimapHeight: number;
  chartLengthSeconds: number;
  pxPerSecond: number;
  density: number;
  notes: readonly ChartNote[];
  selectedItems: readonly SelectionItem[];
  beatDisplay: number;
  bpmEvents: ChartGeometry['bpmEvents'];
}

function isInsideViewportBox(localY: number, layout: MinimapLayout): boolean {
  return localY >= layout.viewportBoxTop && localY <= layout.viewportBoxTop + layout.viewportBoxHeight;
}

const ChartMinimap = memo(function ChartMinimap(props: ChartMinimapProps) {
  const {
    canvasRef,
    scrollHostRef,
    geometry,
    surface,
    notes,
    selectedItems,
    beatDisplay,
    minimapScale,
    imageQuality,
    judgeLineOffsetPx,
    isPlaying,
  } = props;

  const rootRef = useRef<HTMLDivElement>(null);
  const canvasElRef = useRef<HTMLCanvasElement>(null);
  const viewportElRef = useRef<HTMLDivElement>(null);

  const pxPerSecond = minimapPxPerSecond(minimapScale);
  const latestRef = useRef({ ...props, pxPerSecond });
  latestRef.current = { ...props, pxPerSecond };

  const chunkCacheRef = useRef<MinimapNoteChunkCache | null>(null);
  if (!chunkCacheRef.current) {
    chunkCacheRef.current = createMinimapNoteChunkCache();
  }

  const liveScrollRef = useRef<{ scrollY: number; effectiveScale: number }>({
    scrollY: geometry.chartEndVirtualY,
    effectiveScale: 1,
  });
  const layoutRef = useRef<MinimapLayout | null>(null);
  const lastPaintSigRef = useRef<PaintSignature | null>(null);
  const paintRafRef = useRef<number | null>(null);
  const draggingRef = useRef(false);
  const cleanupDragRef = useRef<(() => void) | null>(null);

  const buildLayout = (scrollY: number, effectiveScale: number): MinimapLayout => {
    const cur = latestRef.current;
    return computeMinimapLayout({
      chartLengthSeconds: cur.geometry.chartLengthSeconds,
      virtualPxPerSecond: cur.geometry.virtualPxPerSecond,
      effectiveScale,
      minimapHeight: cur.surface.h,
      pxPerSecond: cur.pxPerSecond,
      scrollY,
      judgeLineOffsetPx: cur.judgeLineOffsetPx,
    });
  };

  const paintDisplay = (layout: MinimapLayout) => {
    const canvas = canvasElRef.current;
    const cache = chunkCacheRef.current;
    if (!canvas || !cache) return;
    const h = layout.minimapHeight;
    if (!(h > 0)) return;

    const cur = latestRef.current;
    const density = resolveMinimapDensity(cur.imageQuality);
    const prev = lastPaintSigRef.current;
    if (
      prev &&
      Math.abs(prev.chartTopY - layout.chartTopY) < 1e-4 &&
      prev.minimapHeight === h &&
      prev.chartLengthSeconds === layout.chartLengthSeconds &&
      prev.pxPerSecond === layout.pxPerSecond &&
      Math.abs(prev.density - density) < 1e-6 &&
      prev.notes === cur.notes &&
      prev.selectedItems === cur.selectedItems &&
      prev.beatDisplay === cur.beatDisplay &&
      prev.bpmEvents === cur.geometry.bpmEvents
    ) {
      return;
    }

    const bw = Math.max(1, Math.round(MINIMAP_WIDTH * density));
    const bh = Math.max(1, Math.round(h * density));
    if (canvas.width !== bw) canvas.width = bw;
    if (canvas.height !== bh) canvas.height = bh;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(bw / MINIMAP_WIDTH, 0, 0, bh / h, 0, 0);
    cache.blitVisible(ctx, {
      geometry: cur.geometry,
      notes: cur.notes,
      beatDisplay: cur.beatDisplay,
      layout,
      density,
    });
    drawMinimapSelection(ctx, {
      geometry: cur.geometry,
      notes: cur.notes,
      selectedItems: cur.selectedItems,
      beatDisplay: cur.beatDisplay,
      layout,
    });

    lastPaintSigRef.current = {
      chartTopY: layout.chartTopY,
      minimapHeight: h,
      chartLengthSeconds: layout.chartLengthSeconds,
      pxPerSecond: layout.pxPerSecond,
      density,
      notes: cur.notes,
      selectedItems: cur.selectedItems,
      beatDisplay: cur.beatDisplay,
      bpmEvents: cur.geometry.bpmEvents,
    };
  };

  const syncVisuals = (scrollY: number, effectiveScale: number, immediatePaint = true) => {
    liveScrollRef.current = { scrollY, effectiveScale };
    const layout = buildLayout(scrollY, effectiveScale);
    layoutRef.current = layout;

    const vpEl = viewportElRef.current;
    if (vpEl) {
      vpEl.style.transform = `translate3d(0, ${layout.viewportBoxTop}px, 0)`;
      vpEl.style.height = `${layout.viewportBoxHeight}px`;
    }

    if (immediatePaint) {
      paintDisplay(layout);
    }
  };

  const syncVisualsRef = useRef(syncVisuals);
  syncVisualsRef.current = syncVisuals;

  // 编辑 / 选区 / 配置变更按 RAF 合帧（每帧至多一次合成与分块光栅，避免拖拽编辑重绘风暴）
  const schedulePaint = useRef(() => {
    if (paintRafRef.current !== null) return;
    paintRafRef.current = requestAnimationFrame(() => {
      paintRafRef.current = null;
      const cur = canvasRef.current?.getLiveScroll?.() ?? liveScrollRef.current;
      syncVisualsRef.current(cur.scrollY, cur.effectiveScale, true);
    });
  });

  // 订阅画布实时 scrollY（播放期由画布 setScrollY / renderCanvas 同步驱动，不进 React state、不听 DOM scroll）
  useEffect(() => {
    const handle = canvasRef.current;
    if (!handle?.subscribeScroll) return undefined;
    const current = handle.getLiveScroll?.();
    if (current) {
      syncVisualsRef.current(current.scrollY, current.effectiveScale, true);
    }
    return handle.subscribeScroll((sy, es) => {
      syncVisualsRef.current(sy, es, true);
    });
  }, [canvasRef, surface]);

  // 音符 / 选区 / 几何 / 小地图比例 / 画质 / 高度变化：视口框即时更新，音符与选区合成 RAF 合帧
  useEffect(() => {
    const current = canvasRef.current?.getLiveScroll?.() ?? liveScrollRef.current;
    syncVisualsRef.current(current.scrollY, current.effectiveScale, false);
    schedulePaint.current();
  }, [canvasRef, geometry, surface.h, notes, selectedItems, beatDisplay, pxPerSecond, imageQuality, judgeLineOffsetPx]);

  // 监听 resize（覆盖跨屏切换 DPR 变化，遵守 ADR-0017）
  useEffect(() => {
    const onResize = () => schedulePaint.current();
    window.addEventListener('resize', onResize, { passive: true });
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 播放开始时中断可能残留的拖框并清除悬停态（Q6）
  useEffect(() => {
    if (isPlaying) {
      cleanupDragRef.current?.();
      const root = rootRef.current;
      if (root) {
        delete root.dataset.hover;
        delete root.dataset.dragging;
      }
    }
  }, [isPlaying]);

  // 卸载时清理 RAF、window 拖动监听与离屏分块缓冲（Q11）
  useEffect(() => () => {
    if (paintRafRef.current !== null) {
      cancelAnimationFrame(paintRafRef.current);
      paintRafRef.current = null;
    }
    cleanupDragRef.current?.();
    chunkCacheRef.current?.reset();
    lastPaintSigRef.current = null;
  }, []);

  // 写滚动宿主 DOM scrollTop，交由 onScrollbarScroll 接手（含延迟光栅与 engine.seek，不调 writeScrollTarget）
  const navigateToScrollY = (targetScrollY: number) => {
    const host = scrollHostRef.current;
    if (!host) return;
    const maxScroll = host.scrollHeight - host.clientHeight;
    if (maxScroll <= 0) return;
    const targetScrollTop = latestRef.current.scrollModel.canvasScrollYToScrollTop(targetScrollY, maxScroll);
    host.scrollTop = targetScrollTop;
  };

  // 原生 wheel 监听（passive: false）：
  // - Ctrl+滚轮 → 画布缩放（播放中同样可用，Q6 / Q16）
  // - 播放中非 Ctrl → preventDefault 吞掉，不让宿主原生滚动（Q6）
  // - 暂停中非 Ctrl → 复用画布共用 applyChartWheelScroll（Q5）
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return undefined;
    const onWheel = (e: WheelEvent) => {
      e.stopPropagation();
      if (e.ctrlKey) {
        e.preventDefault();
        canvasRef.current?.zoomByWheelDelta?.(e.deltaY);
        return;
      }
      if (latestRef.current.isPlaying) {
        e.preventDefault();
        return;
      }
      const host = scrollHostRef.current;
      if (!host) return;
      applyChartWheelScroll({
        event: e,
        host,
        effectiveScale: liveScrollRef.current.effectiveScale,
        invertWheel: latestRef.current.invertWheel,
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [canvasRef, scrollHostRef]);

  const updateHoverFromClientY = (clientY: number, buttons: number) => {
    const root = rootRef.current;
    if (!root) return;
    // 播放中或画布手势进行中（外部按下拖过小地图）不响应悬停反馈
    if (latestRef.current.isPlaying || (buttons !== 0 && !draggingRef.current)) {
      delete root.dataset.hover;
      return;
    }
    const layout = layoutRef.current;
    if (!layout) return;
    const rect = root.getBoundingClientRect();
    const localY = clientY - rect.top;
    root.dataset.hover = isInsideViewportBox(localY, layout) ? 'box' : 'track';
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    if (latestRef.current.isPlaying) return;
    const root = rootRef.current;
    const layout = layoutRef.current;
    if (!root || !layout) return;

    e.preventDefault();
    const rect = root.getBoundingClientRect();
    const localY = e.clientY - rect.top;

    if (!isInsideViewportBox(localY, layout)) {
      // Q5 / Q15：点击框外 = 跳转（点击处对齐视口中间，越界/空白区自动钳位），不起拖框
      navigateToScrollY(minimapClickToScrollY(localY, layout));
      return;
    }

    // Q5 / Q13：点击视口框内 = 拖动滚动
    const grabOffsetY = localY - layout.viewportBoxTop;
    draggingRef.current = true;
    root.dataset.dragging = 'true';
    root.dataset.hover = 'box';

    const onWindowMove = (ev: MouseEvent) => {
      if (latestRef.current.isPlaying) {
        stopDrag();
        return;
      }
      const curLayout = layoutRef.current ?? layout;
      const moveY = ev.clientY - rect.top;
      navigateToScrollY(minimapDragToScrollY(moveY, grabOffsetY, curLayout));
    };

    const stopDrag = (ev?: MouseEvent | FocusEvent) => {
      draggingRef.current = false;
      delete root.dataset.dragging;
      window.removeEventListener('mousemove', onWindowMove);
      window.removeEventListener('mouseup', stopDrag);
      window.removeEventListener('blur', stopDrag);
      cleanupDragRef.current = null;
      // Q17：在外部松手或窗口失焦时清掉悬停高亮；仍在小地图内则按松手位置刷新悬停态
      if (ev && 'clientX' in ev && !latestRef.current.isPlaying) {
        const r = root.getBoundingClientRect();
        const inside = ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
        if (inside) {
          updateHoverFromClientY(ev.clientY, 0);
        } else {
          delete root.dataset.hover;
        }
      } else {
        delete root.dataset.hover;
      }
    };

    cleanupDragRef.current?.();
    cleanupDragRef.current = () => stopDrag();
    window.addEventListener('mousemove', onWindowMove);
    window.addEventListener('mouseup', stopDrag);
    window.addEventListener('blur', stopDrag);
  };

  return (
    <div
      ref={rootRef}
      className="ws-minimap"
      data-testid="chart-minimap"
      data-playing={isPlaying ? 'true' : undefined}
      style={{ width: MINIMAP_WIDTH }}
      aria-label={t('settings.minimap')}
      onMouseDown={handleMouseDown}
      onMouseMove={(e) => {
        if (!draggingRef.current) updateHoverFromClientY(e.clientY, e.buttons);
      }}
      onMouseLeave={() => {
        if (!draggingRef.current && rootRef.current) {
          delete rootRef.current.dataset.hover;
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <canvas ref={canvasElRef} className="ws-minimap__canvas" aria-hidden="true" />
      <div
        ref={viewportElRef}
        className="ws-minimap__viewport"
        data-testid="chart-minimap-viewport"
        aria-hidden="true"
      />
    </div>
  );
});

export default ChartMinimap;
