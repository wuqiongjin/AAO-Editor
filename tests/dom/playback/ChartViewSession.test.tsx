// @vitest-environment jsdom
// architecture-refactor/09（架构评审候选 4）· 谱面视口会话的**行为锁**。
//
// 票面把三条滚动 DOM 不变量搬进 useChartViewSession：虚拟高度落地（写 .virtual-content + 首次置底 +
// 标记已初始化）、按秒重锚（canvas.setScrollY + 滚动条比例位 + 回声登记）、程序化写入回声吞掉。
// 这些断言的"真相"在 DOM 协议与 effect 次序里，静态文本锁盯不住 —— 本文件用最小驾驭壳挂真 hook。
//
// jsdom 没有布局引擎（tests/README 口径）：滚动尺寸由本文件**显式注入**（scrollHeight / clientHeight /
// scrollTop 存取器），断言的是协议（写了什么值、有没有 seek），不是视觉效果。
import '@testing-library/jest-dom/vitest';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';
import { useRef } from 'react';
import type { AudioEngine } from '@/src/audio/AudioEngine';
import type { ChartNote } from '@/src/chart/types';
import type { FinalVirtualCanvasHandle } from '@/src/chart/components/canvas/FinalVirtualCanvas';
import { useChartViewSession, type ChartViewSession } from '@/src/playback/useChartViewSession';

// useSurfaceSize 会 new ResizeObserver（jsdom 没有）；本文件只关心滚动协议，观察者空实现即可
// （surface 保持 null → 几何走 PLACEHOLDER_SURFACE，与画布未回调时的产品口径一致）。
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverStub;

const NOTES: ChartNote[] = [{ type: 'BPM', beat: 0, bpm: 120 }];
const SCROLL_HEIGHT = 1000;
const CLIENT_HEIGHT = 100;
const MAX_SCROLL = SCROLL_HEIGHT - CLIENT_HEIGHT;

interface Box {
  session: ChartViewSession | null;
}

const NOOP = () => {};

function Harness(props: {
  box: Box;
  canvas: FinalVirtualCanvasHandle;
  chartDuration: number;
  engine?: AudioEngine | null;
  onSecondsChange: (sec: number) => void;
}) {
  const { box, canvas, chartDuration, engine = null, onSecondsChange } = props;
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<FinalVirtualCanvasHandle>(canvas);
  const session = useChartViewSession({
    containerRef,
    canvasRef,
    notes: NOTES,
    chartDuration,
    verticalRatio: 1,
    scale: 1,
    engine,
    onSecondsChange,
    onPlayingChange: NOOP,
  });
  box.session = session;
  // 与工作台页同款接线：滚动宿主的 onScroll 直连会话的 onScrollbarScroll
  return (
    <div ref={containerRef} style={{ overflow: 'auto' }} onScroll={session.onScrollbarScroll}>
      <div className="virtual-content" />
    </div>
  );
}

/** 把滚动宿主的布局尺寸与 scrollTop 换成本文件可控的存取器（jsdom 无布局）。 */
function mockLayout(host: HTMLDivElement) {
  let scrollTop = 0;
  Object.defineProperty(host, 'scrollHeight', { configurable: true, get: () => SCROLL_HEIGHT });
  Object.defineProperty(host, 'clientHeight', { configurable: true, get: () => CLIENT_HEIGHT });
  Object.defineProperty(host, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (v: number) => { scrollTop = v; },
  });
  return {
    readScrollTop: () => scrollTop,
    writeScrollTop: (v: number) => { scrollTop = v; },
  };
}

function mount(chartDuration = 30, engine: AudioEngine | null = null) {
  const box: Box = { session: null };
  const setScrollY = vi.fn();
  const canvas: FinalVirtualCanvasHandle = { setScrollY };
  const onSecondsChange = vi.fn();
  const renderHarness = (duration: number) => (
    <Harness box={box} canvas={canvas} chartDuration={duration} engine={engine} onSecondsChange={onSecondsChange} />
  );
  const view = render(renderHarness(chartDuration));
  const host = view.container.firstElementChild as HTMLDivElement;
  const layout = mockLayout(host);
  return { box, setScrollY, onSecondsChange, host, layout, rerender: (d: number) => view.rerender(renderHarness(d)) };
}

describe('architecture-refactor 09 · 谱面视口会话（DOM 不变量行为锁）', () => {
  it('首次虚拟高度落地：写 .virtual-content 高度、置底（初始滚动 = beat0）', () => {
    const { box, host } = mount();

    act(() => { box.session!.onCanvasScrollChange(300, SCROLL_HEIGHT); });

    const content = host.querySelector('.virtual-content') as HTMLElement;
    expect(content.style.height).toBe(`${SCROLL_HEIGHT}px`);
    expect(host.scrollTop).toBe(MAX_SCROLL);
  });

  it('谱面末端变化：按锚点秒重锚（画布 setScrollY + 滚动条比例位 + 不跳尾）', () => {
    const { box, setScrollY, layout, rerender } = mount(30);
    act(() => { box.session!.onCanvasScrollChange(300, SCROLL_HEIGHT); });
    expect(setScrollY).not.toHaveBeenCalled(); // 首次落地只置底，不重锚

    const model = box.session!.scrollModel;
    const anchorSeconds = model.getAnchorSeconds();
    setScrollY.mockClear();

    // 时长 30 → 60：chartEndKey 变化 → 置位待重锚 → 会话按锚点秒消费
    act(() => { rerender(60); });

    const expectedScrollY = model.scrollYForSeconds(anchorSeconds);
    expect(expectedScrollY).toBeGreaterThan(0);
    expect(setScrollY).toHaveBeenCalledTimes(1);
    expect(setScrollY).toHaveBeenCalledWith(expectedScrollY);
    // 滚动条比例位与画布同源写入（issue 75 口径）
    expect(layout.readScrollTop()).toBeCloseTo(model.canvasScrollYToScrollTop(expectedScrollY, MAX_SCROLL), 6);
  });

  it('程序化写入的回声被吞掉（不反算 seek）；手滚照常让画布跟随并写回秒数', () => {
    const { box, setScrollY, onSecondsChange, host, layout, rerender } = mount(30);
    act(() => { box.session!.onCanvasScrollChange(300, SCROLL_HEIGHT); });

    // 重锚写回的比例位 = 刚登记的回声值
    act(() => { rerender(60); });
    const echoTop = layout.readScrollTop();
    expect(echoTop).toBeGreaterThan(0);
    onSecondsChange.mockClear();

    // ① 同一位置的 scroll 事件（浏览器取整回声）在 TTL 内 → 吞掉
    act(() => { fireEvent.scroll(host); });
    expect(onSecondsChange).not.toHaveBeenCalled();

    // ② 手滚到别处（超出 ±1px 容差）→ 反算画布 scrollY + 写回秒数
    setScrollY.mockClear();
    act(() => {
      layout.writeScrollTop(0);
      fireEvent.scroll(host);
    });
    expect(setScrollY).toHaveBeenCalledWith(0, 'scrollbar');
    expect(onSecondsChange).toHaveBeenCalledTimes(1);
  });

  it('Playbar 拖拽（setScrubbing）传递 playbar 标记且暂停态 seek 不重复调用 stopPlayback；程序化 seek 不带标记', () => {
    const engine = {
      isPlaying: false,
      seek: vi.fn(),
      pause: vi.fn(),
      getSeconds: vi.fn(() => 0),
    } as unknown as AudioEngine;
    const { box, setScrollY, onSecondsChange, host } = mount(30, engine);
    act(() => { box.session!.onCanvasScrollChange(300, SCROLL_HEIGHT); });
    setScrollY.mockClear();
    onSecondsChange.mockClear();

    // 1) Playbar 交互式拖拽：传递 'playbar'，且暂停态不重复触发 pause / 二次 setScrollY / 二次 onSecondsChange
    act(() => {
      box.session!.setScrubbing(true);
      box.session!.seek(12);
    });
    const expected12 = box.session!.scrollModel.scrollTargetForSeconds(12, MAX_SCROLL).scrollY;
    expect(setScrollY).toHaveBeenCalledTimes(1);
    expect(setScrollY).toHaveBeenCalledWith(expected12, 'playbar');
    expect(engine.pause).not.toHaveBeenCalled();
    expect(onSecondsChange).toHaveBeenCalledExactlyOnceWith(12);

    // seek 写入 scrollTop 登记的回声必须被吞掉，不触发 'scrollbar' 反算
    setScrollY.mockClear();
    onSecondsChange.mockClear();
    act(() => { fireEvent.scroll(host); });
    expect(setScrollY).not.toHaveBeenCalled();
    expect(onSecondsChange).not.toHaveBeenCalled();

    // 2) 结束拖拽后的程序化 seek：不带 'playbar' 标记
    act(() => {
      box.session!.setScrubbing(false);
      box.session!.seek(18);
    });
    const expected18 = box.session!.scrollModel.scrollTargetForSeconds(18, MAX_SCROLL).scrollY;
    expect(setScrollY).toHaveBeenCalledTimes(1);
    expect(setScrollY).toHaveBeenCalledWith(expected18);
  });

  it('issue 292 · 非 Ctrl 滚轮触发的 scroll 传 wheel；pointerdown 或 Ctrl+滚轮后传 scrollbar', () => {
    const { box, setScrollY, host, layout } = mount(30);
    act(() => { box.session!.onCanvasScrollChange(300, SCROLL_HEIGHT); });
    setScrollY.mockClear();

    // 1) 普通 wheel 后触发 scroll → 'wheel'
    act(() => {
      fireEvent.wheel(host, { deltaY: -120 });
      layout.writeScrollTop(120);
      fireEvent.scroll(host);
    });
    expect(setScrollY).toHaveBeenLastCalledWith(expect.any(Number), 'wheel');

    // 2) pointerdown 或 mousedown（Chromium 点击原生滚动条常只派发 mousedown）均清零滚轮窗口 → 立刻走 'scrollbar'
    setScrollY.mockClear();
    act(() => {
      fireEvent.pointerDown(host);
      layout.writeScrollTop(60);
      fireEvent.scroll(host);
    });
    expect(setScrollY).toHaveBeenLastCalledWith(expect.any(Number), 'scrollbar');

    setScrollY.mockClear();
    act(() => {
      fireEvent.wheel(host, { deltaY: -120 });
      fireEvent.mouseDown(host);
      layout.writeScrollTop(40);
      fireEvent.scroll(host);
    });
    expect(setScrollY).toHaveBeenLastCalledWith(expect.any(Number), 'scrollbar');

    // 3) Ctrl+wheel（缩放）不置位滚轮滚动标记 → 后续 scroll 走 'scrollbar'
    setScrollY.mockClear();
    act(() => {
      fireEvent.wheel(host, { deltaY: -120, ctrlKey: true });
      layout.writeScrollTop(20);
      fireEvent.scroll(host);
    });
    expect(setScrollY).toHaveBeenLastCalledWith(expect.any(Number), 'scrollbar');
  });

  it('issue 301 #2 · 播放中缩放改变 virtualHeight 时按播放时钟原子同步 scrollTop，绝不回跳到起播旧位置', async () => {
    let nowSec = 0;
    const engine = {
      isPlaying: false,
      play: vi.fn(async () => {
        engine.isPlaying = true;
      }),
      pause: vi.fn(() => {
        engine.isPlaying = false;
      }),
      seek: vi.fn((s: number) => { nowSec = s; }),
      tick: vi.fn(),
      getSeconds: vi.fn(() => nowSec),
    } as unknown as AudioEngine;

    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    try {
      const { box, host, layout } = mount(30, engine);
      const content = host.querySelector('.virtual-content') as HTMLElement;
      Object.defineProperty(host, 'scrollHeight', {
        configurable: true,
        get: () => parseFloat(content.style.height) || SCROLL_HEIGHT,
      });

      // 首次落地置底（t = 0s）
      const startScrollY = box.session!.scrollModel.maxCanvasScrollY();
      act(() => { box.session!.onCanvasScrollChange(startScrollY, 1000); });
      expect(layout.readScrollTop()).toBe(900);

      // 开始播放并推进到中段 t = 15s（恰好 50%）
      await act(async () => {
        box.session!.togglePlay();
        await Promise.resolve();
      });
      nowSec = 15;
      layout.writeScrollTop(450);

      // 模拟播放中缩放导致 virtualHeight 从 1000 变为 1600（即便上报了旧 startScrollY 也不得拽回底部）
      act(() => {
        box.session!.onCanvasScrollChange(startScrollY, 1600);
      });
      const newMaxScroll = 1600 - CLIENT_HEIGHT; // 1500
      const expectedMid = box.session!.scrollModel.scrollTargetForSeconds(15, newMaxScroll).scrollTop;
      expect(layout.readScrollTop()).toBeCloseTo(expectedMid, 4);
      expect(layout.readScrollTop()).toBeCloseTo(750, 4);
      expect(layout.readScrollTop()).not.toBeCloseTo(newMaxScroll, 1);

      act(() => { box.session!.stopPlayback(); });
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  it('issue 301 #1 · 播放中 onScrollbarScroll 零布局读取早退，且非 Ctrl 冒泡滚轮被拦截、Ctrl 滚轮放行', async () => {
    const engine = {
      isPlaying: false,
      play: vi.fn(async () => { engine.isPlaying = true; }),
      pause: vi.fn(() => { engine.isPlaying = false; }),
      seek: vi.fn(),
      tick: vi.fn(),
      getSeconds: vi.fn(() => 5),
    } as unknown as AudioEngine;

    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    try {
      const { box, setScrollY, onSecondsChange, host } = mount(30, engine);
      act(() => { box.session!.onCanvasScrollChange(300, SCROLL_HEIGHT); });
      await act(async () => {
        box.session!.togglePlay();
        await Promise.resolve();
      });

      const scrollHeightSpy = vi.fn(() => SCROLL_HEIGHT);
      const clientHeightSpy = vi.fn(() => CLIENT_HEIGHT);
      Object.defineProperty(host, 'scrollHeight', { configurable: true, get: scrollHeightSpy });
      Object.defineProperty(host, 'clientHeight', { configurable: true, get: clientHeightSpy });
      setScrollY.mockClear();
      onSecondsChange.mockClear();

      // 播放中收到 scroll 事件：直接早退，不读 scrollHeight / clientHeight，不触发 seek
      act(() => { fireEvent.scroll(host); });
      expect(scrollHeightSpy).not.toHaveBeenCalled();
      expect(clientHeightSpy).not.toHaveBeenCalled();
      expect(setScrollY).not.toHaveBeenCalled();
      expect(onSecondsChange).not.toHaveBeenCalled();

      // 播放中普通非 Ctrl 滚轮冒泡到滚动宿主 → 被 preventDefault 拦截
      const plainWheel = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true });
      host.dispatchEvent(plainWheel);
      expect(plainWheel.defaultPrevented).toBe(true);

      // 播放中 Ctrl+滚轮 → 放行供缩放处理，不被宿主吞掉
      const ctrlWheel = new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, bubbles: true, cancelable: true });
      host.dispatchEvent(ctrlWheel);
      expect(ctrlWheel.defaultPrevented).toBe(false);

      act(() => { box.session!.stopPlayback(); });
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  it('issue 301 S3 · 暂停态按住右侧滚动条槽不松手同时开播：临时折叠 .virtual-content 2 帧解除合成器捕获并在恢复后对齐播放位置', async () => {
    const engine = {
      isPlaying: false,
      play: vi.fn(async () => { engine.isPlaying = true; }),
      pause: vi.fn(() => { engine.isPlaying = false; }),
      seek: vi.fn(),
      tick: vi.fn(),
      getSeconds: vi.fn(() => 15),
    } as unknown as AudioEngine;

    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    try {
      const { box, host, layout } = mount(30, engine);
      const content = host.querySelector('.virtual-content') as HTMLElement;
      Object.defineProperty(host, 'clientWidth', { configurable: true, get: () => 500 });
      Object.defineProperty(host, 'offsetWidth', { configurable: true, get: () => 510 });
      vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({
        left: 0, top: 0, right: 510, bottom: 100, width: 510, height: 100, x: 0, y: 0, toJSON: () => {},
      });
      act(() => { box.session!.onCanvasScrollChange(300, SCROLL_HEIGHT); });

      // 1) 在右侧 10px 滚动条槽内按下（clientX = 505 >= 500）且不松手，立即开播
      act(() => {
        fireEvent.mouseDown(host, { clientX: 505, clientY: 50 });
      });
      rafQueue.length = 0;
      await act(async () => {
        box.session!.togglePlay();
        await Promise.resolve();
      });

      // 立即折叠 .virtual-content 并保留 scrollbar-gutter: stable
      expect(content.style.display).toBe('none');
      expect(host.style.scrollbarGutter).toBe('stable');

      // 2×rAF 后恢复 .virtual-content，并按当前播放秒（15s / 30s = 50%）同步 scrollTop
      act(() => {
        const pending1 = rafQueue.splice(0);
        pending1.forEach((cb) => cb(16));
      });
      expect(content.style.display).toBe('none');
      act(() => {
        const pending2 = rafQueue.splice(0);
        pending2.forEach((cb) => cb(32));
      });
      expect(content.style.display).toBe('');
      expect(host.style.scrollbarGutter).toBe('');
      expect(layout.readScrollTop()).toBeCloseTo(450, 4);

      act(() => { box.session!.stopPlayback(); });

      // 2) 非滚动条区域按下（画布内 clientX = 200 < 500）开播：不得折叠 .virtual-content
      act(() => {
        fireEvent.mouseDown(host, { clientX: 200, clientY: 50 });
      });
      await act(async () => {
        box.session!.togglePlay();
        await Promise.resolve();
      });
      expect(content.style.display).toBe('');
      act(() => { box.session!.stopPlayback(); });
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });
});
