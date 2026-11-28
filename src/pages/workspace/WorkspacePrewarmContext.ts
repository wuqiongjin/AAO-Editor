// 工作台后台预热门控（chart-projects 44 / issue 260）：
// 冷启动停在非工作台页时为 false，阻止 ChartSwitcher 与重型工作台浮层在空闲窗口前抢先初始化；
// 单独挂载组件的单元测试默认读到 true，不依赖 WorkspacePage 包裹。
import { createContext, useContext, useEffect, useRef, useState, type RefObject } from 'react';
import { scheduleIdle } from '../../chart/editing/IdleSchedule';

export const WorkspacePrewarmContext = createContext(true);

export function useWorkspacePrewarmEnabled(): boolean {
  return useContext(WorkspacePrewarmContext);
}

/**
 * 工作台重型浮层/胶囊（issue 260）的空闲预热挂载门控：
 * - 允许预热为 false（冷启动停在非工作台页）时不抢跑挂载；
 * - 允许预热后在空闲窗口一次性挂载，或在用户主动激活（activeNow=true）时立即挂载；
 * - 挂载后由调用方通过原生 `hidden`（display: none）保活显隐，避免播放期首次点击从零构建 DOM。
 */
export function useWorkspacePrewarmMount(activeNow: boolean): {
  shouldMount: boolean;
  prewarmMounted: boolean;
} {
  const prewarmEnabled = useWorkspacePrewarmEnabled();
  const [prewarmMounted, setPrewarmMounted] = useState(false);

  useEffect(() => {
    if (activeNow && prewarmEnabled && !prewarmMounted) {
      setPrewarmMounted(true);
    }
  }, [activeNow, prewarmEnabled, prewarmMounted]);

  useEffect(() => {
    if (!prewarmEnabled || prewarmMounted) return;
    return scheduleIdle(() => setPrewarmMounted(true), 300);
  }, [prewarmEnabled, prewarmMounted]);

  return { shouldMount: activeNow || prewarmMounted, prewarmMounted };
}

function measureOffscreenUnhidden(
  host: HTMLElement,
  targets: HTMLElement[],
): void {
  const prevStyle = {
    position: host.style.position,
    left: host.style.left,
    top: host.style.top,
    visibility: host.style.visibility,
    pointerEvents: host.style.pointerEvents,
    animation: host.style.animation,
  };
  try {
    host.style.position = 'fixed';
    host.style.left = '-9999px';
    host.style.top = '0px';
    host.style.visibility = 'hidden';
    host.style.pointerEvents = 'none';
    host.style.animation = 'none';
    for (const el of targets) el.hidden = false;
    void host.offsetHeight;
  } finally {
    for (const el of targets) el.hidden = true;
    host.style.position = prevStyle.position;
    host.style.left = prevStyle.left;
    host.style.top = prevStyle.top;
    host.style.visibility = prevStyle.visibility;
    host.style.pointerEvents = prevStyle.pointerEvents;
    host.style.animation = prevStyle.animation;
  }
}

/**
 * 一次性离屏触发首次样式计算、排版与系统字体回退塑形（issue 260）：
 * - 当 `root` 自身处于 `hidden` 时，整棵节点临时移到视口外并 `visibility: hidden` 测量一次；
 * - 当 `root` 已可见、仅内部存在 `[hidden]` 子页签（如曲线面板切换前）时，仅离屏预热该 `[hidden]` 子页签；
 * 全程在同一同步 JS 周期恢复 `hidden`，不产生可见闪烁或多余合成层。
 */
export function prewarmHiddenLayout(root: HTMLElement): void {
  const hiddenDescendants = Array.from(root.querySelectorAll<HTMLElement>('[hidden]'));
  if (root.hidden) {
    measureOffscreenUnhidden(root, [root, ...hiddenDescendants]);
    return;
  }
  for (const child of hiddenDescendants) {
    // 若外层已含祖先被同时收集且父子嵌套，跳过已被外层处理的后代
    if (!child.hidden) continue;
    const nested = Array.from(child.querySelectorAll<HTMLElement>('[hidden]'));
    measureOffscreenUnhidden(child, [child, ...nested]);
  }
}

/** 在预热挂载完成且首次需要预热时，触发一次离屏排版/字体回退缓存（可附带前置回调如定位计算；ready=false 时等待内容就绪后再预热） */
export function useOncePrewarmLayout(
  prewarmMounted: boolean,
  targetRef: RefObject<HTMLElement | null>,
  skip: boolean,
  onBeforeWarm?: () => void,
  ready = true,
): void {
  const warmedRef = useRef(false);
  const beforeRef = useRef(onBeforeWarm);
  beforeRef.current = onBeforeWarm;

  useEffect(() => {
    if (!prewarmMounted || warmedRef.current) return;
    if (skip) {
      warmedRef.current = true;
      return;
    }
    if (!ready) return;
    const target = targetRef.current;
    if (!target) return;
    warmedRef.current = true;
    beforeRef.current?.();
    prewarmHiddenLayout(target);
  }, [prewarmMounted, skip, targetRef, ready]);
}
