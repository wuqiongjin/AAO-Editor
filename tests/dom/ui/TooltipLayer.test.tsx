// @vitest-environment jsdom
// 票 291 锁测：原生 title 由 TooltipLayer 接管。
//
// 这条锁的是「行为契约」：title 仍是事实源（悬停时临时摘除、离开 / 关闭恢复），
// 300ms 延迟、焦点路径不摘 title、单枚、opt-out、关闭路径、子元素间移动不闪断。
// jsdom 没有布局引擎：位置断言一律 stub getBoundingClientRect，只校验内联 style 与方向类。
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import TooltipLayer from '@/src/ui/TooltipLayer';

const tooltip = () => screen.queryByRole('tooltip');

const showAfterDelay = () => {
  act(() => {
    vi.advanceTimersByTime(300);
  });
};

function renderHarness(children: React.ReactNode) {
  return render(
    <>
      {children}
      <TooltipLayer />
    </>,
  );
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('票 291 · 原生 title 接管', () => {
  it('悬停 300ms 后才出现；悬停期间 title 被摘除，离开恢复', () => {
    renderHarness(<button type="button" title="播放 / 暂停">play</button>);
    const btn = screen.getByRole('button');

    fireEvent.pointerOver(btn);
    expect(btn).not.toHaveAttribute('title');

    act(() => vi.advanceTimersByTime(299));
    expect(tooltip()).toBeNull();

    act(() => vi.advanceTimersByTime(1));
    expect(tooltip()).toHaveTextContent('播放 / 暂停');

    fireEvent.pointerOut(btn, { relatedTarget: document.body });
    expect(tooltip()).toBeNull();
    expect(btn).toHaveAttribute('title', '播放 / 暂停');
  });

  it('键盘焦点立即显示气泡，但不摘 title（读屏仍把它当可访问名）', () => {
    renderHarness(<button type="button" title="打开设置">settings</button>);
    const btn = screen.getByRole('button');

    fireEvent.focusIn(btn);
    expect(tooltip()).toHaveTextContent('打开设置');
    expect(btn).toHaveAttribute('title', '打开设置');

    fireEvent.focusOut(btn, { relatedTarget: document.body });
    expect(tooltip()).toBeNull();
    expect(btn).toHaveAttribute('title', '打开设置');
  });

  it('Esc 收起且不 preventDefault / 不拦事件（Dialog 该关照关）', () => {
    renderHarness(<button type="button" title="撤销">undo</button>);
    const btn = screen.getByRole('button');
    fireEvent.pointerOver(btn);
    showAfterDelay();
    expect(tooltip()).toBeInTheDocument();

    const onWindowKey = vi.fn();
    window.addEventListener('keydown', onWindowKey);
    const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      btn.dispatchEvent(ev);
    });
    window.removeEventListener('keydown', onWindowKey);

    expect(tooltip()).toBeNull();
    expect(ev.defaultPrevented).toBe(false);
    // Esc 从按钮冒泡到 window：本层没有 stopPropagation，弹窗自己的监听照常收到
    expect(onWindowKey).toHaveBeenCalledTimes(1);
    expect(btn).toHaveAttribute('title', '撤销');
  });

  it('滚动 / pointerdown / resize 都会收起', () => {
    renderHarness(<button type="button" title="提示">x</button>);
    const btn = screen.getByRole('button');

    fireEvent.pointerOver(btn);
    showAfterDelay();
    act(() => {
      document.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(tooltip()).toBeNull();

    fireEvent.pointerOver(btn);
    showAfterDelay();
    fireEvent.pointerDown(btn);
    expect(tooltip()).toBeNull();

    fireEvent.pointerOver(btn);
    showAfterDelay();
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(tooltip()).toBeNull();
  });

  it('同一时刻只保留一枚：换目标先收旧的并恢复它的 title', () => {
    renderHarness(
      <>
        <button type="button" title="第一个">a</button>
        <button type="button" title="第二个">b</button>
      </>,
    );
    const [first, second] = screen.getAllByRole('button');

    fireEvent.pointerOver(first);
    showAfterDelay();
    expect(tooltip()).toHaveTextContent('第一个');

    fireEvent.pointerOver(second);
    showAfterDelay();

    expect(screen.getAllByRole('tooltip')).toHaveLength(1);
    expect(tooltip()).toHaveTextContent('第二个');
    expect(first).toHaveAttribute('title', '第一个');
  });

  it('data-tooltip="off"：不弹自绘气泡，但仍摘除原生 title 并在离开恢复', () => {
    renderHarness(<button type="button" title="密码只发往站点" data-tooltip="off">?</button>);
    const btn = screen.getByRole('button');

    fireEvent.pointerOver(btn);
    // 关键：opt-out 只跳过自绘气泡，原生 title 必须摘掉，否则 OS 灰框照弹
    expect(btn).not.toHaveAttribute('title');
    showAfterDelay();

    expect(tooltip()).toBeNull();
    expect(btn).not.toHaveAttribute('title');

    fireEvent.pointerOut(btn, { relatedTarget: document.body });
    expect(btn).toHaveAttribute('title', '密码只发往站点');
  });

  it('data-tooltip="off"：悬停中被键盘聚焦时只还 title，不补自绘气泡', () => {
    renderHarness(<button type="button" title="密码只发往站点" data-tooltip="off">?</button>);
    const btn = screen.getByRole('button');

    fireEvent.pointerOver(btn);
    expect(btn).not.toHaveAttribute('title');

    fireEvent.focusIn(btn);
    expect(tooltip()).toBeNull();
    expect(btn).toHaveAttribute('title', '密码只发往站点');
  });

  it('在触发元素与子元素之间移动不闪断，真正离开才恢复', () => {
    renderHarness(
      <button type="button" title="撤销">
        <span data-testid="icon">icon</span>
      </button>,
    );
    const btn = screen.getByRole('button');
    const icon = screen.getByTestId('icon');

    fireEvent.pointerOver(icon);
    showAfterDelay();
    expect(tooltip()).toHaveTextContent('撤销');
    expect(btn).not.toHaveAttribute('title');

    // 从子元素移到按钮本身：仍在触发元素内部，气泡与摘除状态都保持
    fireEvent.pointerOut(icon, { relatedTarget: btn });
    fireEvent.pointerOver(btn);
    expect(tooltip()).toBeInTheDocument();
    expect(btn).not.toHaveAttribute('title');

    fireEvent.pointerOut(btn, { relatedTarget: document.body });
    expect(tooltip()).toBeNull();
    expect(btn).toHaveAttribute('title', '撤销');
  });

  it('悬停期间 React 写回 title：MutationObserver 再摘一次并更新气泡文字', async () => {
    renderHarness(<button type="button" title="BPM：120">bpm</button>);
    const btn = screen.getByRole('button');

    fireEvent.pointerOver(btn);
    showAfterDelay();
    expect(tooltip()).toHaveTextContent('BPM：120');

    act(() => {
      btn.setAttribute('title', 'BPM：132');
    });
    // MutationObserver 回调是微任务；在 act 里冲掉，再断言气泡文字已更新
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(tooltip()).toHaveTextContent('BPM：132');
    expect(btn).not.toHaveAttribute('title');

    fireEvent.pointerOut(btn, { relatedTarget: document.body });
    expect(btn).toHaveAttribute('title', 'BPM：132');
  });

  it('焦点态下 React 更新 title：气泡文字同步更新，且 title 始终不被摘', async () => {
    renderHarness(<button type="button" title="BPM：120">bpm</button>);
    const btn = screen.getByRole('button');

    fireEvent.focusIn(btn);
    expect(tooltip()).toHaveTextContent('BPM：120');

    act(() => {
      btn.setAttribute('title', 'BPM：132');
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(tooltip()).toHaveTextContent('BPM：132');
    expect(btn).toHaveAttribute('title', 'BPM：132');
  });

  it('卸载时恢复被摘除的 title，避免兜底提示丢失', () => {
    const { unmount } = renderHarness(<button type="button" title="重做">redo</button>);
    const btn = screen.getByRole('button');

    fireEvent.pointerOver(btn);
    expect(btn).not.toHaveAttribute('title');

    unmount();
    expect(btn).toHaveAttribute('title', '重做');
  });
});

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect;
}

function withViewport(width: number, height: number, run: () => void) {
  const prevW = window.innerWidth;
  const prevH = window.innerHeight;
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: height, configurable: true });
  try {
    run();
  } finally {
    Object.defineProperty(window, 'innerWidth', { value: prevW, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: prevH, configurable: true });
  }
}

function stubBubbleRect(width: number, height: number) {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.classList.contains('ui-tooltip-portal')) return makeRect(0, 0, width, height);
    return makeRect(0, 0, 0, 0);
  });
}

describe('票 291 · 气泡定位（jsdom 无布局，stub getBoundingClientRect）', () => {
  it('上方空间不足时翻到下方，右侧夹紧视口且尖角对齐触发中心', () => {
    withViewport(1280, 720, () => {
      renderHarness(<button type="button" title="靠右提示">x</button>);
      const btn = screen.getByRole('button');
      // 先挂按钮自己的 rect，再挂原型上的气泡 rect —— 反过来会被同一个 spy 覆盖掉
      vi.spyOn(btn, 'getBoundingClientRect').mockReturnValue(makeRect(1220, 20, 16, 16));
      stubBubbleRect(200, 40);

      fireEvent.pointerOver(btn);
      showAfterDelay();
      const tip = screen.getByRole('tooltip');

      expect(tip).toHaveClass('is-below');
      // centerX = 1228；left = 1228 - 100 = 1128 → 夹到 1280 - 200 - 8 = 1072
      expect(tip.style.left).toBe('1072px');
      expect(tip.style.top).toBe('44px');
      expect(tip.style.getPropertyValue('--ui-tooltip-arrow-left')).toBe('151px');
    });
  });

  it('左侧贴边夹紧，上方放得下就保持向上', () => {
    withViewport(1280, 720, () => {
      renderHarness(<button type="button" title="靠左提示">x</button>);
      const btn = screen.getByRole('button');
      vi.spyOn(btn, 'getBoundingClientRect').mockReturnValue(makeRect(0, 300, 16, 16));
      stubBubbleRect(200, 40);

      fireEvent.pointerOver(btn);
      showAfterDelay();
      const tip = screen.getByRole('tooltip');

      expect(tip).not.toHaveClass('is-below');
      expect(tip.style.left).toBe('8px');
      expect(tip.style.top).toBe('252px');
      expect(tip.style.getPropertyValue('--ui-tooltip-arrow-left')).toBe('12px');
    });
  });

  it('气泡最多 260px 宽（长文本换行，不撑破屏幕）', () => {
    renderHarness(<button type="button" title="长提示">x</button>);
    const btn = screen.getByRole('button');

    fireEvent.pointerOver(btn);
    showAfterDelay();

    expect(screen.getByRole('tooltip').style.maxWidth).toBe('260px');
  });

  it('窄视口下宽度上限跟着收，仍保留两侧 8px 夹紧', () => {
    withViewport(200, 400, () => {
      renderHarness(<button type="button" title="窄屏提示">x</button>);
      const btn = screen.getByRole('button');

      fireEvent.pointerOver(btn);
      showAfterDelay();

      expect(screen.getByRole('tooltip').style.maxWidth).toBe('184px');
    });
  });
});
