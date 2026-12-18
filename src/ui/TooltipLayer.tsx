// 票 291：接管全仓约 100 处原生 `title` 提示，悬停 / 键盘聚焦时换成自绘气泡。
//
// **title 仍是唯一事实源**：可访问名、测试 `getByTitle`、JS 失效兜底都靠它。本层只在
// 指针悬停时临时摘掉 title（阻止 OS 灰框），离开 / 关闭时按缓存文本写回；焦点路径
// **不摘 title**——读屏仍把它当可访问名。
//
// 委托口径：document 级 `pointerover` / `pointerout` / `focusin` / `focusout`，命中
// `closest('[title]')` 才算；`data-tooltip="off"` 的元素跳过（HelpHint 自己弹点击气泡）。
// 指针在触发元素与子元素之间移动时用 relatedTarget / contains 判断，避免误收、误恢复。
//
// 只有一个活动提示：换目标先收旧的。动态 title（BPM / 计数）在悬停期间被 React 写回时，
// MutationObserver 会再摘一次并同步气泡文字，不会漏出 OS 灰框。
//
// 定位：portal + fixed；默认上方居中，上方不足翻下；左右夹紧视口 8px、最多 260px 宽换行；
// 不用 backdrop-filter，避免播放画布上方多一层合成开销。
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import './ui.css';

const SHOW_DELAY_MS = 300;
const TOOLTIP_GAP = 8;
const VIEWPORT_MARGIN = 8;
const ARROW_HALF = 5;
const MAX_WIDTH = 260;

// 票 298 #2：仅真实键盘焦点导航（Tab / 方向键等）才触发聚焦气泡；
// 鼠标点击链路、Esc/Enter 关窗后的程序化回焦、以及初始聚焦均不误弹。
const FOCUS_NAV_KEYS = new Set([
  'Tab',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'F6',
]);
const CARET_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'NumLock', 'ScrollLock']);

const isEditableTarget = (target: EventTarget | null): boolean =>
  target instanceof Element
  && (target.matches('input, textarea, select') || target.closest('[contenteditable="true"], [contenteditable=""]') !== null);

const isFocusNavKey = (e: KeyboardEvent): boolean => {
  if (e.ctrlKey || e.metaKey || e.altKey || !FOCUS_NAV_KEYS.has(e.key)) return false;
  if (CARET_KEYS.has(e.key) && isEditableTarget(e.target)) return false;
  return true;
};

interface RectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

interface TooltipLayout {
  placement: 'up' | 'down';
  left: number;
  top: number;
  arrowLeft: number;
}

interface ActiveTip {
  trigger: HTMLElement;
  text: string;
}

/** 视口内的气泡坐标与尖角偏移；上方放不下就翻到下方，两侧夹紧 8px。 */
function computeTooltipLayout(
  trigger: RectLike,
  bubble: { width: number; height: number },
  viewportW: number,
  viewportH: number,
): TooltipLayout {
  const aboveTop = trigger.top - TOOLTIP_GAP - bubble.height;
  const belowTop = trigger.bottom + TOOLTIP_GAP;
  const fitsAbove = aboveTop >= VIEWPORT_MARGIN;
  const fitsBelow = belowTop + bubble.height <= viewportH - VIEWPORT_MARGIN;
  const placement: 'up' | 'down' = fitsAbove || !fitsBelow ? 'up' : 'down';

  const rawTop = placement === 'up' ? aboveTop : belowTop;
  const maxTop = Math.max(VIEWPORT_MARGIN, viewportH - bubble.height - VIEWPORT_MARGIN);
  const top = Math.min(Math.max(VIEWPORT_MARGIN, rawTop), maxTop);

  const centerX = trigger.left + trigger.width / 2;
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewportW - bubble.width - VIEWPORT_MARGIN);
  const left = Math.min(Math.max(VIEWPORT_MARGIN, centerX - bubble.width / 2), maxLeft);
  const arrowLeft = Math.min(Math.max(12, centerX - left - ARROW_HALF), Math.max(12, bubble.width - 22));

  return { placement, left, top, arrowLeft };
}

export default function TooltipLayer() {
  const [tip, setTip] = useState<ActiveTip | null>(null);
  const [layout, setLayout] = useState<TooltipLayout | null>(null);
  const bubbleRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<ActiveTip | null>(null);

  const showTip = useCallback((next: ActiveTip | null) => {
    tipRef.current = next;
    setTip(next);
  }, []);

  useEffect(() => {
    let active: HTMLElement | null = null;
    let mode: 'pointer' | 'focus' | null = null;
    let cachedTitle = '';
    let stripped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let observer: MutationObserver | null = null;
    let pointerDown = false;
    let focusTipAllowed = false;
    let selfRemoval = false;
    // data-tooltip="off" 的触发元素：只摘原生 title 防 OS 灰框，不画自绘气泡（宿主另有提示）
    let silent = false;

    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const disconnectObserver = () => {
      observer?.disconnect();
      observer = null;
    };

    const restoreTitle = () => {
      // 节点已卸载时也照样写回：属性落在已脱离文档的元素上无害，
      // 而 Root 卸载 / 触发元素被替换的场景能保住兜底提示。
      if (stripped && active && !active.hasAttribute('title') && cachedTitle) {
        active.setAttribute('title', cachedTitle);
      }
      stripped = false;
    };

    const hideBubble = () => {
      clearTimer();
      showTip(null);
    };

    const close = () => {
      hideBubble();
      disconnectObserver();
      restoreTitle();
      active = null;
      mode = null;
      silent = false;
    };

    // 活动节点上的 title 变化：动态提示（BPM / 计数）被 React 写回时更新文字；
    // 指针模式再摘一次（阻止 OS 灰框），焦点模式不动 title（读屏仍需要它）。
    const watchTitle = (trigger: HTMLElement, stripOnWrite: boolean) => {
      disconnectObserver();
      if (typeof MutationObserver === 'undefined') return;
      observer = new MutationObserver(() => {
        const next = trigger.getAttribute('title');
        if (!next) {
          if (selfRemoval) {
            selfRemoval = false;
            return;
          }
          // React 条件移除了 title：没有可提示的文本，直接收掉（否则离开会把旧文本写回）
          stripped = false;
          cachedTitle = '';
          close();
          return;
        }
        cachedTitle = next;
        if (stripOnWrite) {
          stripped = true;
          selfRemoval = true;
          trigger.removeAttribute('title');
        }
        setTip((prev) => (prev && prev.trigger === trigger ? { trigger, text: next } : prev));
      });
      observer.observe(trigger, { attributes: true, attributeFilter: ['title'] });
    };

    // 悬停中被键盘聚焦：title 先还回去，气泡生命周期改由焦点接管。
    const promoteToFocus = (trigger: HTMLElement, text: string) => {
      disconnectObserver();
      restoreTitle();
      clearTimer();
      mode = 'focus';
      cachedTitle = text;
      showTip({ trigger, text });
      watchTitle(trigger, false);
    };

    const startPointer = (trigger: HTMLElement, isSilent: boolean) => {
      if (active) close();
      const text = (trigger.getAttribute('title') ?? '').trim();
      if (!text) return;

      active = trigger;
      mode = 'pointer';
      silent = isSilent;
      cachedTitle = text;
      stripped = true;
      // 先摘 title，OS 才不会在 300ms 后抢先弹出灰框 —— opt-out 元素同样要摘。
      trigger.removeAttribute('title');
      watchTitle(trigger, true);

      // opt-out：宿主已有自己的提示（HelpHint 的点击气泡），只压掉原生 title。
      if (isSilent) return;

      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        if (!trigger.isConnected) {
          close();
          return;
        }
        showTip({ trigger, text: cachedTitle });
      }, SHOW_DELAY_MS);
    };

    const closeIfDetached = () => {
      if (active && !active.isConnected) close();
    };

    const onPointerOver = (e: PointerEvent) => {
      closeIfDetached();
      const target = e.target;
      if (!(target instanceof Element)) return;
      // 已摘 title 的触发元素内部移动：closest 命中不到，靠 active 包含判断接住。
      if (active && active.contains(target)) return;
      const trigger = target.closest<HTMLElement>('[title]');
      if (!trigger) return;
      startPointer(trigger, trigger.getAttribute('data-tooltip') === 'off');
    };

    const onPointerOut = (e: PointerEvent) => {
      if (!active || mode !== 'pointer') return;
      const target = e.target;
      if (!(target instanceof Node) || !active.contains(target)) return;
      const related = e.relatedTarget;
      if (related instanceof Node && active.contains(related)) return;
      close();
    };

    // 只有键盘导航键带来的 focus 才弹气泡；鼠标点击与关窗/选框后的程序化回焦一律不弹。
    const onFocusIn = (e: FocusEvent) => {
      closeIfDetached();
      const target = e.target;
      if (!(target instanceof Element)) return;
      const trigger = target.closest<HTMLElement>('[title]');

      if (!trigger) {
        // 正被悬停的元素 title 已被摘掉：键盘聚焦到它时把 title 还回去，生命周期转交焦点。
        if (active && active.contains(target) && mode === 'pointer' && !pointerDown && focusTipAllowed) {
          focusTipAllowed = false;
          if (silent) {
            // opt-out 元素：聚焦时只还 title，不补自绘气泡
            close();
            return;
          }
          promoteToFocus(active, cachedTitle);
        }
        return;
      }

      if (trigger.getAttribute('data-tooltip') === 'off') return;
      const text = (trigger.getAttribute('title') ?? '').trim();
      if (!text) return;
      if (pointerDown || !focusTipAllowed) return;
      focusTipAllowed = false;

      if (active === trigger) {
        if (mode === 'pointer') promoteToFocus(trigger, cachedTitle);
        return;
      }

      if (active) close();
      active = trigger;
      mode = 'focus';
      cachedTitle = text;
      stripped = false;
      showTip({ trigger, text });
      watchTitle(trigger, false);
    };

    const onFocusOut = (e: FocusEvent) => {
      if (!active || mode !== 'focus') return;
      const target = e.target;
      if (!(target instanceof Node) || !active.contains(target)) return;
      const related = e.relatedTarget;
      if (related instanceof Node && active.contains(related)) return;
      close();
    };

    const onPointerDown = (e: PointerEvent) => {
      pointerDown = true;
      focusTipAllowed = false;
      if (!active) return;
      // 票 298 #1：指针仍在活动元素内部时只收气泡、不写回 title，防止未移出前冒出 OS 原生灰框
      if (mode === 'pointer' && e.target instanceof Node && active.contains(e.target)) {
        hideBubble();
        return;
      }
      close();
    };

    const onPointerUp = () => {
      pointerDown = false;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (!MODIFIER_KEYS.has(e.key)) {
        focusTipAllowed = isFocusNavKey(e);
      }
      // 只收气泡，不 stopPropagation / preventDefault：Esc 该关的 Dialog 照关。
      if (e.key === 'Escape' && active) {
        if (mode === 'pointer' && active.isConnected) hideBubble();
        else close();
      }
    };

    const onWindowBlur = () => {
      pointerDown = false;
      focusTipAllowed = false;
      if (active) close();
    };

    // 票 300：只收「会带着触发元素一起动」的滚动。播放 RAF 写画布滚动条属于无关滚动，
    // 若照收会让气泡在播放中一闪即收、title 被写回后退化成 OS 灰框。
    const onScroll = (e: Event) => {
      if (!active) return;
      const target = e.target;
      if (target instanceof Node && !target.contains(active)) return;
      close();
    };

    const onResize = () => {
      if (active) close();
    };

    document.addEventListener('pointerover', onPointerOver, true);
    document.addEventListener('pointerout', onPointerOut, true);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);
    // 票 298 #2：window 捕获阶段先于 Dialog / Popover 等关窗监听（它们会 stopPropagation），
    // 确保 Esc / Enter 关窗回焦前已同步记录非导航态。
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerUp, true);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);

    return () => {
      document.removeEventListener('pointerover', onPointerOver, true);
      document.removeEventListener('pointerout', onPointerOut, true);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('focusout', onFocusOut, true);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerUp, true);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      clearTimer();
      disconnectObserver();
      restoreTitle();
    };
  }, [showTip]);

  useLayoutEffect(() => {
    if (!tip) {
      setLayout(null);
      return;
    }
    const bubble = bubbleRef.current;
    if (!bubble) return;
    setLayout(computeTooltipLayout(
      tip.trigger.getBoundingClientRect(),
      bubble.getBoundingClientRect(),
      window.innerWidth,
      window.innerHeight,
    ));
  }, [tip]);

  if (!tip) return null;

  // 窄视口下 260px 会超出两侧 8px 夹紧线：宽度上限跟着视口收。
  const maxWidth = Math.min(MAX_WIDTH, Math.max(0, window.innerWidth - VIEWPORT_MARGIN * 2));

  // 首帧先藏在视口外测量尺寸，layout effect 在同一次绘制前放到真实位置，避免闪跳。
  const style: CSSProperties & Record<'--ui-tooltip-arrow-left', string> = layout
    ? {
        left: `${layout.left}px`,
        top: `${layout.top}px`,
        maxWidth: `${maxWidth}px`,
        '--ui-tooltip-arrow-left': `${layout.arrowLeft}px`,
      }
    : {
        left: '-9999px',
        top: '-9999px',
        maxWidth: `${maxWidth}px`,
        visibility: 'hidden',
        '--ui-tooltip-arrow-left': '50%',
      };

  return createPortal(
    <span
      ref={bubbleRef}
      role="tooltip"
      className={`ui-tooltip ui-tooltip-portal${layout?.placement === 'down' ? ' is-below' : ''}`}
      style={style}
    >
      {tip.text}
    </span>,
    document.body,
  );
}
