// 曲线作用浮标（Curve apply chip，issue 294）的轻量外部 store：
// 独立于 UIContext / EditingContext，避免画布滚动更新锚点坐标时引起整个工作台重渲染；
// 位于 src/chart/editing/（不反向依赖 src/pages/），供画布、浮标与曲线面板共同消费。
import { useSyncExternalStore } from 'react';
import type { CurveApplyAnchor, CurveApplySession } from './CurveApplySession';

let session: CurveApplySession | null = null;
let anchor: CurveApplyAnchor | null = null;

const sessionListeners = new Set<() => void>();
const anchorListeners = new Set<() => void>();

function emitSession() {
  for (const fn of sessionListeners) fn();
}

function emitAnchor() {
  for (const fn of anchorListeners) fn();
}

function subscribeSession(fn: () => void) {
  sessionListeners.add(fn);
  return () => { sessionListeners.delete(fn); };
}

function subscribeAnchor(fn: () => void) {
  anchorListeners.add(fn);
  return () => { anchorListeners.delete(fn); };
}

export function getCurveApplySession(): CurveApplySession | null {
  return session;
}

export function setCurveApplySession(next: CurveApplySession | null) {
  if (next === session) return;
  session = next;
  if (!next && anchor !== null) {
    anchor = null;
    emitAnchor();
  }
  emitSession();
}

export function useCurveApplySession(): CurveApplySession | null {
  return useSyncExternalStore(subscribeSession, getCurveApplySession, getCurveApplySession);
}

const getFillActive = () => session?.mode === 'fill';

/** 曲线面板专用：仅当作用浮标处于 `fill` 时返回 true，用于轻度置灰幅度与包络行 */
export function useIsCurveApplyFillActive(): boolean {
  return useSyncExternalStore(subscribeSession, getFillActive, getFillActive);
}

export function getCurveApplyAnchor(): CurveApplyAnchor | null {
  return anchor;
}

export function setCurveApplyAnchor(next: CurveApplyAnchor | null) {
  if (next === anchor) return;
  if (next && anchor) {
    if (
      Math.abs(next.left - anchor.left) < 0.5
      && Math.abs(next.right - anchor.right) < 0.5
      && Math.abs(next.top - anchor.top) < 0.5
      && Math.abs(next.bottom - anchor.bottom) < 0.5
      && Math.abs(next.trackLeft - anchor.trackLeft) < 0.5
      && Math.abs(next.trackRight - anchor.trackRight) < 0.5
      && Math.abs(next.canvasW - anchor.canvasW) < 0.5
      && Math.abs(next.canvasH - anchor.canvasH) < 0.5
      && Math.abs(next.rightSafeInset - anchor.rightSafeInset) < 0.5
      && next.spanCount === anchor.spanCount
    ) {
      return;
    }
  }
  anchor = next;
  emitAnchor();
}

export function useCurveApplyAnchor(): CurveApplyAnchor | null {
  return useSyncExternalStore(subscribeAnchor, getCurveApplyAnchor, getCurveApplyAnchor);
}
