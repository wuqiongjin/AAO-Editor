// 画布胶囊的高度上限（票 246 / 票 260）：胶囊浮在画布区里，**最高只能长到「画布区可视高 − 上下留白」**。
//
// 票 260：消除在 `useLayoutEffect` 中同步调用 `getBoundingClientRect` + `getComputedStyle` 后写回
// `--capsule-max-h` 触发的二次同步排版抖动。工作台页面已通过 `useSurfaceSize` 持有画布区可视高
// (`surface.h`)，优先经 `WorkspaceChartHeightContext` 直接派生高度上限；无上下文注入的独立挂载
// 场景再退回 `ResizeObserver` 异步回调的 `entry.contentRect.height` + 声明上缘偏移 `CAPSULE_TOP_GAP`。
import { createContext, useContext, useLayoutEffect, type RefObject } from 'react';

/** 胶囊上缘偏移默认值（与 CanvasCapsule.css `.ccap { top: 10px }` 对齐） */
export const CAPSULE_TOP_GAP = 10;

/** 胶囊与画布区下缘留的空隙 */
export const CAPSULE_BOTTOM_GAP = 10;

/** 再怎么挤也留一条可用高度：顶栏 30px + 至少一行配置，不至于只剩个标题条 */
export const CAPSULE_MIN_HEIGHT = 96;

/** 由工作台页面注入当前画布区可视高度（`surface?.h ?? null`），避免胶囊挂载当帧额外量盒模型 */
export const WorkspaceChartHeightContext = createContext<number | null>(null);

function applyMaxHeightVar(el: HTMLElement, hostHeight: number): void {
  const next = `${capsuleMaxHeight(hostHeight, CAPSULE_TOP_GAP)}px`;
  if (el.style.getPropertyValue('--capsule-max-h') !== next) {
    el.style.setProperty('--capsule-max-h', next);
  }
}

/** 画布区可视高 → 胶囊可用的最大高度（扣掉上缘偏移与下缘留白，且不低于最小可用高度） */
export function capsuleMaxHeight(hostHeight: number, topGap: number): number {
  // 量不到画布区（尚未挂载 / ResizeObserver 还没回调）时退到最小可用高，别把 NaN 写进 CSS
  if (!Number.isFinite(hostHeight) || hostHeight <= 0) return CAPSULE_MIN_HEIGHT;
  return Math.max(
    CAPSULE_MIN_HEIGHT,
    Math.round(hostHeight - Math.max(0, topGap) - CAPSULE_BOTTOM_GAP),
  );
}

/**
 * @param rootRef 胶囊根（`.ccap`）
 * @param visible 胶囊此刻是否在场（供无上下文兜底路径按需挂接 ResizeObserver）
 */
export function useCapsuleMaxHeight(
  rootRef: RefObject<HTMLDivElement | null>,
  visible: boolean,
): void {
  const knownHostHeight = useContext(WorkspaceChartHeightContext);

  // 已知容器高度路径：无依赖检查 O(1) 幂等写入，确保空闲预热首次挂出 DOM 节点当帧即具备高度上限
  useLayoutEffect(() => {
    if (knownHostHeight == null || !Number.isFinite(knownHostHeight) || knownHostHeight <= 0) return;
    const el = rootRef.current;
    if (el) applyMaxHeightVar(el, knownHostHeight);
  });

  // 独立测试/无上下文兜底路径：仅在节点挂接后经 ResizeObserver 异步回调测量
  useLayoutEffect(() => {
    if (knownHostHeight != null && Number.isFinite(knownHostHeight) && knownHostHeight > 0) return;
    const el = rootRef.current;
    if (!el || !visible) return;
    const host = el.parentElement;
    if (!host || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height;
      if (h && h > 0) applyMaxHeightVar(el, h);
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, [rootRef, visible, knownHostHeight]);
}
