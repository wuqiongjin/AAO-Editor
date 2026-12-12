// @vitest-environment jsdom
// 票 291 锁测：原生 title 由 TooltipLayer 接管。
//
// 这条锁的是「行为契约」：title 仍是事实源（悬停时临时摘除、离开 / 关闭恢复），
// 300ms 延迟、焦点路径不摘 title、单枚、opt-out、关闭路径、子元素间移动不闪断。
// jsdom 没有布局引擎：位置断言一律 stub getBoundingClientRect，只校验内联 style 与方向类。
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import TooltipLayer from '@/src/ui/TooltipLayer';
import Dialog from '@/src/ui/Dialog';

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

function clickFocusable(el: HTMLElement) {
  fireEvent.pointerDown(el);
  act(() => {
    el.focus();
  });
  fireEvent.pointerUp(el);
  fireEvent.click(el);
}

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

    fireEvent.keyDown(document, { key: 'Tab' });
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
    // 票 298 #1：指针仍在元素上时不提前写回 title，防 1s 后冒出原生灰框；真正离开才恢复
    expect(btn).not.toHaveAttribute('title');

    fireEvent.pointerOut(btn, { relatedTarget: document.body });
    expect(btn).toHaveAttribute('title', '撤销');
  });

  it('票 298 #1：左键点击触发元素内部只收气泡不还 title，离开后恢复；点别处立刻恢复', () => {
    renderHarness(
      <>
        <span title="Bestdori v2">Bestdori v2</span>
        <button type="button">other</button>
      </>,
    );
    const badge = screen.getByText('Bestdori v2');
    const other = screen.getByRole('button', { name: 'other' });

    fireEvent.pointerOver(badge);
    showAfterDelay();
    expect(tooltip()).toHaveTextContent('Bestdori v2');
    expect(badge).not.toHaveAttribute('title');

    // 在元素内部按下左键：气泡收起，但指针未离开 → title 保持摘除（不漏 OS 灰框）
    fireEvent.pointerDown(badge);
    fireEvent.pointerUp(badge);
    fireEvent.click(badge);
    expect(tooltip()).toBeNull();
    expect(badge).not.toHaveAttribute('title');

    // 真正移出元素才写回 title
    fireEvent.pointerOut(badge, { relatedTarget: document.body });
    expect(badge).toHaveAttribute('title', 'Bestdori v2');

    // 若点在别处：直接收起并写回 title
    fireEvent.pointerOver(badge);
    showAfterDelay();
    fireEvent.pointerDown(other);
    expect(tooltip()).toBeNull();
    expect(badge).toHaveAttribute('title', 'Bestdori v2');
  });

  it('页面滚动 / pointerdown / resize 都会收起', () => {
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

  it('无关容器滚动不收起；触发元素的祖先容器滚动仍收起（票 300）', () => {
    renderHarness(
      <div data-testid="host">
        <button type="button" title="提示">x</button>
      </div>,
    );
    const btn = screen.getByRole('button');

    fireEvent.pointerOver(btn);
    showAfterDelay();
    const unrelatedHost = document.createElement('div');
    document.body.appendChild(unrelatedHost);
    act(() => { fireEvent.scroll(unrelatedHost); });
    expect(tooltip()).not.toBeNull();
    // 无关滚动只忽略关闭，title 仍保持摘除（否则会退回 OS 灰框，见票 298 #1）
    expect(btn).not.toHaveAttribute('title');
    unrelatedHost.remove();

    act(() => { fireEvent.scroll(screen.getByTestId('host')); });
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

    fireEvent.keyDown(document, { key: 'Tab' });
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

    fireEvent.keyDown(document, { key: 'Tab' });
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

  it('票 298 #2：点击关闭 Dialog 归还焦点给触发钮时不误弹 tooltip；之后 Tab 导航仍正常弹', () => {
    function DialogHost() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" title="打开完整谱面代码" onClick={() => setOpen(true)}>
            {'{}'}
          </button>
          <button type="button" title="片段库">lib</button>
          {open && (
            <Dialog
              title="谱面代码"
              onClose={() => setOpen(false)}
              footer={<button type="button" onClick={() => setOpen(false)}>关闭</button>}
            >
              <div>content</div>
            </Dialog>
          )}
        </>
      );
    }

    renderHarness(<DialogHost />);
    const opener = screen.getByRole('button', { name: '{}' });
    const lib = screen.getByRole('button', { name: 'lib' });

    // 鼠标点击打开弹窗（opener 成为 Dialog 的 openerRef）
    clickFocusable(opener);
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // 鼠标点击关闭按钮：pointerup 先把 pointerDown 复位，click 卸载 Dialog 并调 opener.focus()
    clickFocusable(screen.getByRole('button', { name: '关闭' }));

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(tooltip()).toBeNull();

    // Esc 关窗归还焦点同样不误弹
    clickFocusable(opener);
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(tooltip()).toBeNull();

    // 之后键盘 Tab 导航到邻近按钮，tooltip 正常弹出且不摘 title；
    // 且 Tab 权限在消费后不会滞留，后续无导航键的程序化 focus() 不会误弹
    fireEvent.keyDown(document, { key: 'Tab' });
    act(() => {
      lib.focus();
    });
    expect(tooltip()).toHaveTextContent('片段库');
    expect(lib).toHaveAttribute('title', '片段库');

    act(() => {
      opener.focus();
    });
    expect(tooltip()).toBeNull();
  });

  it('票 298 #2：胶囊/选框点击选项后程序化回焦触发钮不误弹 tooltip', () => {
    function CapsuleHost() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" title="镜像" onClick={() => setOpen(true)}>mirror</button>
          {open && (
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                screen.getByRole('button', { name: 'mirror' }).focus();
              }}
            >
              左右翻转
            </button>
          )}
        </>
      );
    }

    renderHarness(<CapsuleHost />);
    const pill = screen.getByRole('button', { name: 'mirror' });

    clickFocusable(pill);
    clickFocusable(screen.getByRole('button', { name: '左右翻转' }));

    expect(document.activeElement).toBe(pill);
    expect(tooltip()).toBeNull();
  });

  it('票 298 #2：输入框内按方向键移动光标后，程序化 focus() 触发钮不误弹 tooltip', () => {
    renderHarness(
      <>
        <input type="text" aria-label="editor" />
        <button type="button" title="打开设置">settings</button>
      </>,
    );
    const input = screen.getByRole('textbox', { name: 'editor' });
    const btn = screen.getByRole('button', { name: 'settings' });

    act(() => {
      input.focus();
    });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    act(() => {
      btn.focus();
    });
    expect(tooltip()).toBeNull();
  });

  it('票 298 #2：初始或无导航键的程序化 focus() 不误弹 tooltip', () => {
    renderHarness(<button type="button" title="打开设置">settings</button>);
    const btn = screen.getByRole('button');
    act(() => {
      btn.focus();
    });
    expect(tooltip()).toBeNull();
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
