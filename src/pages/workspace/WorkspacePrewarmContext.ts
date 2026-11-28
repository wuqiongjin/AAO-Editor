// 工作台后台预热门控（chart-projects 44 / issue 260 / issue 265）：
// - 阶段 A（WorkspacePrewarmContext）：控制 hidden DOM 挂载。冷启动停在非工作台页且未到空闲窗口时为 false；
//   单独挂载组件的单元测试默认读到 true，不依赖 WorkspacePage 包裹。
// - 阶段 B（WorkspacePaintPrewarmContext）：严格门控在工作台激活且准备完成（active && !preparing）后，
//   按帧错峰将保活浮层（含隐藏子页签）以极低不透明度（< 1/255）单帧上屏光栅化并立即恢复 hidden，
//   开播前消化掉首次 Paint → GPU Raster 尖峰，稳态保持 0 透明合成层。
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { scheduleIdle } from '../../chart/editing/IdleSchedule';

export const WorkspacePrewarmContext = createContext(true);
export const WorkspacePaintPrewarmContext = createContext(true);

export function useWorkspacePrewarmEnabled(): boolean {
  return useContext(WorkspacePrewarmContext);
}

export function useWorkspacePaintPrewarmEnabled(): boolean {
  return useContext(WorkspacePaintPrewarmContext);
}

/**
 * 工作台重型浮层/胶囊（issue 260 / 265）的双阶段挂载门控：
 * - 允许预热为 false（冷启动停在非工作台页）时不抢跑挂载；
 * - 工程页空闲窗口后在后台静默完成 hidden DOM 挂载（300ms 空闲回调）；
 * - 若用户直接快速切入工作台（paintPrewarmEnabled = true），准备就绪时立即补齐保活挂载而不再等 300ms；
 * - `enabledOverride = false` 时关闭预热（供共享组件在预览页保持纯按需挂载）。
 */
export function useWorkspacePrewarmMount(
  activeNow: boolean,
  enabledOverride?: boolean,
): {
  shouldMount: boolean;
  prewarmMounted: boolean;
} {
  const ctxPrewarmEnabled = useWorkspacePrewarmEnabled();
  const prewarmEnabled = enabledOverride ?? ctxPrewarmEnabled;
  const paintPrewarmEnabled = useWorkspacePaintPrewarmEnabled();
  const [prewarmMounted, setPrewarmMounted] = useState(false);

  useEffect(() => {
    if (activeNow && prewarmEnabled && !prewarmMounted) {
      setPrewarmMounted(true);
    }
  }, [activeNow, prewarmEnabled, prewarmMounted]);

  useEffect(() => {
    if (!prewarmEnabled || prewarmMounted) return;
    if (paintPrewarmEnabled) {
      setPrewarmMounted(true);
      return;
    }
    return scheduleIdle(() => setPrewarmMounted(true), 300);
  }, [prewarmEnabled, paintPrewarmEnabled, prewarmMounted]);

  return { shouldMount: activeNow || prewarmMounted, prewarmMounted };
}

interface PrewarmStep {
  styleHost: HTMLElement;
  targets: HTMLElement[];
  suppressSiblings?: HTMLElement[];
  fixedOverlay: boolean;
}

interface SavedHostStyle {
  opacity: string;
  pointerEvents: string;
  animation: string;
  transition: string;
  position: string;
  top: string;
  left: string;
  right: string;
  bottom: string;
  width: string;
  maxHeight: string;
  zIndex: string;
  margin: string;
  background: string;
  hadClass: boolean;
  prevAriaHidden: string | null;
  prevInert: boolean;
}

interface PrewarmCancelState {
  visible: boolean;
  bodyOpen: boolean;
  activeTab?: 'easing' | 'template';
}

export type PrewarmSkipInput = boolean | {
  visible: boolean;
  bodyOpen?: boolean;
  activeTab?: 'easing' | 'template';
};

function normalizeSkipInput(input: PrewarmSkipInput): PrewarmCancelState {
  if (typeof input === 'boolean') {
    return { visible: input, bodyOpen: input };
  }
  return {
    visible: input.visible,
    bodyOpen: input.bodyOpen ?? input.visible,
    activeTab: input.activeTab,
  };
}

interface QueuedPrewarmStep {
  run: () => (keepState?: PrewarmCancelState | null) => void;
  cancelled: boolean;
  restore: ((keepState?: PrewarmCancelState | null) => void) | null;
}

const PREWARM_OPACITY = '0.002'; // < 1/255: 8-bit 帧缓冲零可见像素变化，同时强制 Blink Paint + CrGpuMain 光栅

const prewarmQueue: QueuedPrewarmStep[] = [];
let prewarmRafId = 0;
let activePrewarmTask: QueuedPrewarmStep | null = null;

function flushPrewarmQueue(): void {
  prewarmRafId = 0;
  if (activePrewarmTask) {
    activePrewarmTask.restore?.(null);
    activePrewarmTask.restore = null;
    activePrewarmTask = null;
  }
  while (prewarmQueue.length > 0) {
    const next = prewarmQueue.shift()!;
    if (next.cancelled) continue;
    activePrewarmTask = next;
    next.restore = next.run();
    prewarmRafId = requestAnimationFrame(flushPrewarmQueue);
    return;
  }
}

function enqueuePrewarmSteps(
  steps: PrewarmStep[],
  root: HTMLElement,
  onDone: () => void,
): (keepState?: PrewarmCancelState | null) => void {
  if (steps.length === 0) {
    onDone();
    return () => {};
  }
  const tasks: QueuedPrewarmStep[] = steps.map((step, idx) => ({
    cancelled: false,
    restore: null,
    run: () => {
      const restore = activatePrewarmStep(step, root);
      return (keepState: PrewarmCancelState | null = null) => {
        restore(keepState);
        if (!keepState && idx === steps.length - 1) {
          onDone();
        }
      };
    },
  }));
  prewarmQueue.push(...tasks);
  if (prewarmRafId === 0) {
    prewarmRafId = requestAnimationFrame(flushPrewarmQueue);
  }
  return (keepState: PrewarmCancelState | null = null) => {
    for (const task of tasks) {
      task.cancelled = true;
      if (activePrewarmTask === task) {
        task.restore?.(keepState);
        task.restore = null;
        activePrewarmTask = null;
      }
    }
  };
}

function shouldStayHiddenOnCancel(
  el: HTMLElement,
  root: HTMLElement,
  keepState: PrewarmCancelState | null,
): boolean {
  if (!keepState) return true;
  if (el === root) return !keepState.visible;
  if (el.classList.contains('coc__body') || el.classList.contains('ppp__body')) {
    return !keepState.bodyOpen;
  }
  if (keepState.activeTab === 'easing' && el.classList.contains('ccp__easing')) return false;
  if (keepState.activeTab === 'template' && el.classList.contains('ccp__template')) return false;
  return el.parentElement === null ? false : el !== root && !el.contains(root);
}

function activatePrewarmStep(
  step: PrewarmStep,
  root: HTMLElement,
): (keepState?: PrewarmCancelState | null) => void {
  const { styleHost, targets, suppressSiblings = [], fixedOverlay } = step;
  const hiddenTargets = targets.filter((el) => el.hidden);
  const prevSiblingDisplays = suppressSiblings.map((el) => ({ el, display: el.style.display }));
  const prev: SavedHostStyle = {
    opacity: styleHost.style.opacity,
    pointerEvents: styleHost.style.pointerEvents,
    animation: styleHost.style.animation,
    transition: styleHost.style.transition,
    position: styleHost.style.position,
    top: styleHost.style.top,
    left: styleHost.style.left,
    right: styleHost.style.right,
    bottom: styleHost.style.bottom,
    width: styleHost.style.width,
    maxHeight: styleHost.style.maxHeight,
    zIndex: styleHost.style.zIndex,
    margin: styleHost.style.margin,
    background: styleHost.style.background,
    hadClass: styleHost.classList.contains('ws-prewarming'),
    prevAriaHidden: styleHost.getAttribute('aria-hidden'),
    prevInert: styleHost.inert,
  };

  if (!prev.hadClass) styleHost.classList.add('ws-prewarming');
  styleHost.setAttribute('aria-hidden', 'true');
  styleHost.inert = true;
  styleHost.style.opacity = PREWARM_OPACITY;
  styleHost.style.pointerEvents = 'none';
  styleHost.style.animation = 'none';
  styleHost.style.transition = 'none';

  if (fixedOverlay) {
    styleHost.style.position = 'fixed';
    styleHost.style.margin = '0';
    styleHost.style.zIndex = 'var(--z-overlay)';
    if (styleHost.classList.contains('pld')) {
      styleHost.style.top = '8px';
      styleHost.style.right = '8px';
      styleHost.style.bottom = '8px';
    } else {
      styleHost.style.top = '48px';
      styleHost.style.left = '20px';
      styleHost.style.width =
        styleHost.classList.contains('ccp__free-ctrl') || styleHost.classList.contains('ccp__pills')
          ? '270px'
          : '348px';
      styleHost.style.maxHeight = 'calc(100vh - 80px)';
      styleHost.style.background = 'var(--bg-elevated)';
    }
  } else if (styleHost.classList.contains('coc')) {
    styleHost.style.maxHeight = 'calc(100vh - 24px)';
  }

  for (const s of prevSiblingDisplays) {
    s.el.style.display = 'none';
  }
  for (const el of hiddenTargets) {
    el.hidden = false;
  }

  let restored = false;
  return (keepState: PrewarmCancelState | null = null) => {
    if (restored) return;
    restored = true;
    for (const el of hiddenTargets) {
      if (shouldStayHiddenOnCancel(el, root, keepState)) {
        el.hidden = true;
      }
    }
    for (const s of prevSiblingDisplays) {
      s.el.style.display = s.display;
    }
    if (!prev.hadClass) styleHost.classList.remove('ws-prewarming');
    if (prev.prevAriaHidden === null) styleHost.removeAttribute('aria-hidden');
    else styleHost.setAttribute('aria-hidden', prev.prevAriaHidden);
    styleHost.inert = prev.prevInert;
    styleHost.style.opacity = prev.opacity;
    styleHost.style.pointerEvents = prev.pointerEvents;
    styleHost.style.animation = prev.animation;
    styleHost.style.transition = prev.transition;
    styleHost.style.position = prev.position;
    styleHost.style.top = prev.top;
    styleHost.style.left = prev.left;
    styleHost.style.right = prev.right;
    styleHost.style.bottom = prev.bottom;
    styleHost.style.width = prev.width;
    styleHost.style.maxHeight = prev.maxHeight;
    styleHost.style.zIndex = prev.zIndex;
    styleHost.style.margin = prev.margin;
    styleHost.style.background = prev.background;
  };
}

function topLevelHiddenDescendants(root: HTMLElement): HTMLElement[] {
  const all = Array.from(root.querySelectorAll<HTMLElement>('[hidden]'));
  return all.filter((el) => {
    let parent = el.parentElement;
    while (parent && parent !== root) {
      if (parent.hasAttribute('hidden')) return false;
      parent = parent.parentElement;
    }
    return true;
  });
}

function pushCapsuleTabSteps(
  steps: PrewarmStep[],
  styleHost: HTMLElement,
  baseTargets: HTMLElement[],
  easingTab: HTMLElement,
  templateTab: HTMLElement,
  hiddenRows: HTMLElement[],
  fixedOverlay: boolean,
): void {
  const templateActive = !templateTab.hidden;
  if (templateActive) {
    steps.push({
      styleHost,
      targets: [...baseTargets, templateTab, ...hiddenRows],
      fixedOverlay,
    });
    steps.push({
      styleHost,
      targets: [...baseTargets, easingTab],
      suppressSiblings: [templateTab],
      fixedOverlay,
    });
  } else {
    steps.push({
      styleHost,
      targets: [...baseTargets, easingTab],
      fixedOverlay,
    });
    steps.push({
      styleHost,
      targets: [...baseTargets, templateTab, ...hiddenRows],
      suppressSiblings: [easingTab],
      fixedOverlay,
    });
  }
}

function collectPrewarmSteps(root: HTMLElement): PrewarmStep[] {
  const easingTab = root.querySelector<HTMLElement>('.ccp__easing');
  const templateTab = root.querySelector<HTMLElement>('.ccp__template');
  if (easingTab && templateTab) {
    const cocBody = root.classList.contains('coc')
      ? root.querySelector<HTMLElement>('.coc__body')
      : root.classList.contains('coc__body')
        ? root
        : null;
    const hiddenRows = Array.from(templateTab.querySelectorAll<HTMLElement>('.ccp__free-ctrl[hidden], .ccp__pills[hidden]'));
    const steps: PrewarmStep[] = [];

    if (root.hidden) {
      pushCapsuleTabSteps(steps, root, [root, ...(cocBody ? [cocBody] : [])], easingTab, templateTab, hiddenRows, false);
      return steps;
    }

    if (cocBody?.hidden) {
      pushCapsuleTabSteps(steps, cocBody, [cocBody], easingTab, templateTab, hiddenRows, true);
      return steps;
    }

    if (easingTab.hidden) {
      steps.push({ styleHost: easingTab, targets: [easingTab], fixedOverlay: true });
    }
    if (templateTab.hidden) {
      steps.push({ styleHost: templateTab, targets: [templateTab, ...hiddenRows], fixedOverlay: true });
    } else if (hiddenRows.length > 0) {
      for (const row of hiddenRows) {
        steps.push({ styleHost: row, targets: [row], fixedOverlay: true });
      }
    }
    return steps;
  }

  if (root.hidden) {
    const hiddenDescendants = Array.from(root.querySelectorAll<HTMLElement>('[hidden]'));
    return [{
      styleHost: root,
      targets: [root, ...hiddenDescendants],
      fixedOverlay: root.classList.contains('pld'),
    }];
  }

  const children = topLevelHiddenDescendants(root);
  return children.map((child) => ({
    styleHost: child,
    targets: [child, ...Array.from(child.querySelectorAll<HTMLElement>('[hidden]'))],
    fixedOverlay: true,
  }));
}

/**
 * 工作台激活就绪态分帧 Paint + GPU 光栅预热（issue 265）：
 * - 严格门控在 `paintPrewarmEnabled`（`active && !preparing`）后才入队；
 * - 若用户提前点击打开且无内部隐藏子页签，跳过预热且不叠加点击当帧二次排版；
 *   若内部尚有 `[hidden]` 子页签（如曲线胶囊未展开或未切到的页签），仅将隐藏子页签留待后续帧补齐；
 * - 用户在预热帧期间点击展开时，由 `useLayoutEffect` 立即清掉预热低不透明度并按组件真实状态保持/恢复可见性。
 */
export function useOncePrewarmLayout(
  prewarmMounted: boolean,
  targetRef: RefObject<HTMLElement | null>,
  skip: PrewarmSkipInput,
  onBeforeWarm?: () => void,
  ready = true,
  onComplete?: () => void,
): void {
  const paintPrewarmEnabled = useWorkspacePaintPrewarmEnabled();
  const warmedRef = useRef(false);
  const beforeRef = useRef(onBeforeWarm);
  beforeRef.current = onBeforeWarm;
  const completeRef = useRef(onComplete);
  completeRef.current = onComplete;
  const cancelRef = useRef<((keepState?: PrewarmCancelState | null) => void) | null>(null);
  const state = normalizeSkipInput(skip);
  const stateRef = useRef(state);
  stateRef.current = state;

  // 点击打开当帧：若恰好处于该节点的 1 帧低透明度预热中，paint 前立即恢复不透明并按真实状态收敛 hidden
  useLayoutEffect(() => {
    if ((state.visible || state.bodyOpen) && cancelRef.current) {
      cancelRef.current(stateRef.current);
      cancelRef.current = null;
    }
  }, [state.visible, state.bodyOpen, state.activeTab]);

  useEffect(() => {
    if (!prewarmMounted || !paintPrewarmEnabled || !ready || warmedRef.current) return;
    const target = targetRef.current;
    if (!target) return;

    if (stateRef.current.visible && topLevelHiddenDescendants(target).length === 0) {
      warmedRef.current = true;
      completeRef.current?.();
      return;
    }

    if (!stateRef.current.visible) {
      beforeRef.current?.();
    }
    const steps = collectPrewarmSteps(target);
    if (steps.length === 0) {
      warmedRef.current = true;
      completeRef.current?.();
      return;
    }

    const cancel = enqueuePrewarmSteps(steps, target, () => {
      warmedRef.current = true;
      cancelRef.current = null;
      completeRef.current?.();
    });
    cancelRef.current = cancel;

    return () => {
      cancel(null);
      if (cancelRef.current === cancel) {
        cancelRef.current = null;
      }
    };
  }, [prewarmMounted, paintPrewarmEnabled, state.visible, state.bodyOpen, state.activeTab, targetRef, ready]);
}
