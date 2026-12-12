// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/react';
import { createRef } from 'react';
import ChartMinimap from '@/src/pages/workspace/ChartMinimap';
import { ChartGeometry } from '@/src/chart/geometry/ChartGeometry';
import { PlaybackScrollModel } from '@/src/playback/PlaybackScrollModel';
import type { ChartNote } from '@/src/chart/types';
import type { CanvasScrollListener, FinalVirtualCanvasHandle } from '@/src/chart/components/canvas/FinalVirtualCanvas';

afterEach(() => cleanup());

function setupMinimap(over: { isPlaying?: boolean; invertWheel?: boolean; scale?: number } = {}) {
  const bpm120 = [{ beat: 0, bpm: 120 }];
  const surface = { w: 1000, h: 800 };
  const geo = new ChartGeometry(bpm120, { seconds: 150 }, surface, 1, 60);
  const scale = over.scale ?? 1;
  const scrollModel = new PlaybackScrollModel(geo, scale);
  const notes: ChartNote[] = [
    { type: 'BPM', beat: 0, bpm: 120 },
    { type: 'Single', lane: 2, beat: 10, subBeat: 0 },
  ];

  const listeners = new Set<CanvasScrollListener>();
  let liveScrollY = geo.chartEndVirtualY;
  let liveScale = scale;
  const zoomByWheelDelta = vi.fn();

  const canvasRef = createRef<FinalVirtualCanvasHandle | null>();
  canvasRef.current = {
    setScrollY: vi.fn(),
    subscribeScroll: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getLiveScroll: () => ({ scrollY: liveScrollY, effectiveScale: liveScale }),
    zoomByWheelDelta,
  };

  const hostEl = document.createElement('div');
  Object.defineProperty(hostEl, 'scrollHeight', { value: 66800, configurable: true });
  Object.defineProperty(hostEl, 'clientHeight', { value: 800, configurable: true });
  hostEl.scrollTop = 66000;
  const scrollHostRef = createRef<HTMLDivElement | null>();
  scrollHostRef.current = hostEl;

  const utils = render(
    <ChartMinimap
      canvasRef={canvasRef}
      scrollHostRef={scrollHostRef}
      geometry={geo}
      scrollModel={scrollModel}
      surface={surface}
      notes={notes}
      selectedItems={[]}
      beatDisplay={4}
      minimapScale={1}
      imageQuality="standard"
      invertWheel={over.invertWheel ?? false}
      judgeLineOffsetPx={0}
      isPlaying={over.isPlaying ?? false}
    />,
  );

  const root = utils.getByTestId('chart-minimap');
  vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
    top: 0,
    left: 940,
    right: 1000,
    bottom: 800,
    width: 60,
    height: 800,
    x: 940,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect);

  const viewport = utils.getByTestId('chart-minimap-viewport');
  const emitScroll = (sy: number, es = liveScale) => {
    liveScrollY = sy;
    liveScale = es;
    for (const l of listeners) l(sy, es);
  };

  return { ...utils, root, viewport, hostEl, zoomByWheelDelta, emitScroll, geo, listeners };
}

describe('issue 299 · ChartMinimap DOM 交互与播放只读', () => {
  it('订阅画布 scrollY 实时更新视口框 transform；卸载后退订', () => {
    const { viewport, emitScroll, listeners, unmount } = setupMinimap();
    expect(listeners.size).toBe(1);
    emitScroll(0, 1);
    expect(viewport.style.transform).toContain('translate3d(0, 0px, 0)');
    emitScroll(33000, 1);
    expect(viewport.style.transform).not.toContain('translate3d(0, 0px, 0)');

    unmount();
    expect(listeners.size).toBe(0);
  });

  it('暂停态：点击框外仅执行 Q15 跳转（不起拖框），拖视口框内连续写宿主 scrollTop 并在外部松手清悬停态', () => {
    const { root, hostEl } = setupMinimap();
    const initialTop = hostEl.scrollTop;

    // 点击框外上方（y = 100）→ 立即写宿主 scrollTop 跳转到新位置，后续轻微移动鼠标不应拖偏落点
    fireEvent.mouseDown(root, { button: 0, clientY: 100 });
    expect(hostEl.scrollTop).toBeLessThan(initialTop);
    const afterClick = hostEl.scrollTop;
    fireEvent.mouseMove(window, { clientY: 105 });
    expect(hostEl.scrollTop).toBe(afterClick);
    fireEvent.mouseUp(window);

    // 在底部视口框内按下（初始 scrollY = chartEndVirtualY，视口框贴底 783..800）→ 起拖并连续写 scrollTop
    fireEvent.mouseDown(root, { button: 0, clientY: 792 });
    expect(root.dataset.dragging).toBe('true');
    fireEvent.mouseMove(window, { clientY: 400 });
    const afterDragUp = hostEl.scrollTop;
    fireEvent.mouseMove(window, { clientY: 600 });
    expect(hostEl.scrollTop).toBeGreaterThan(afterDragUp);

    // 在小地图外部松手 → 清除 dragging 与 hover 态，避免视口框高亮卡死
    fireEvent.mouseUp(window, { clientX: 500, clientY: 600 });
    expect(root.dataset.dragging).toBeUndefined();
    expect(root.dataset.hover).toBeUndefined();
  });

  it('暂停态：小地图右键阻止菜单且不触发跳转；Ctrl+滚轮调用画布缩放', () => {
    const { root, hostEl, zoomByWheelDelta } = setupMinimap();
    const initialTop = hostEl.scrollTop;

    const ctxEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    root.dispatchEvent(ctxEv);
    expect(ctxEv.defaultPrevented).toBe(true);

    fireEvent.mouseDown(root, { button: 2, clientY: 100 });
    expect(hostEl.scrollTop).toBe(initialTop);

    const ctrlWheel = new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true });
    root.dispatchEvent(ctrlWheel);
    expect(ctrlWheel.defaultPrevented).toBe(true);
    expect(zoomByWheelDelta).toHaveBeenCalledWith(-100);
  });

  it('播放态只读：点击 / 拖动 / 普通滚轮均不改宿主 scrollTop，普通滚轮被 preventDefault，Ctrl+滚轮照常缩放', () => {
    const { root, hostEl, zoomByWheelDelta } = setupMinimap({ isPlaying: true });
    const initialTop = hostEl.scrollTop;

    fireEvent.mouseDown(root, { button: 0, clientY: 100 });
    fireEvent.mouseMove(window, { clientY: 300 });
    fireEvent.mouseUp(window);
    expect(hostEl.scrollTop).toBe(initialTop);

    const normalWheel = new WheelEvent('wheel', { deltaY: 120, ctrlKey: false, bubbles: true, cancelable: true });
    root.dispatchEvent(normalWheel);
    expect(normalWheel.defaultPrevented).toBe(true);
    expect(hostEl.scrollTop).toBe(initialTop);

    const ctrlWheel = new WheelEvent('wheel', { deltaY: 100, ctrlKey: true, bubbles: true, cancelable: true });
    root.dispatchEvent(ctrlWheel);
    expect(ctrlWheel.defaultPrevented).toBe(true);
    expect(zoomByWheelDelta).toHaveBeenCalledWith(100);
  });
});
