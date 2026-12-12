/**
 * 画布滚轮纯函数（issue 248 缩小滚动加速；issue 255 Ctrl+滚轮缩放倍率）。
 * 滚动：视觉位移 ≈ DOM 像素 × 生效缩放，缩小时按 1/scale 补偿，上限 4 倍。
 * 缩放：Ctrl+滚轮每格 ×1.15，缩小取其倒数；工具栏 ± 仍是 ±0.1。
 */
export const MAX_WHEEL_SCROLL_BOOST = 4;

export function wheelScrollBoost(effectiveScale: number): number {
  if (!Number.isFinite(effectiveScale) || effectiveScale <= 0) return 1;
  return Math.min(MAX_WHEEL_SCROLL_BOOST, Math.max(1, 1 / effectiveScale));
}

/** 行/页模式的滚轮 delta 折算成像素；其余模式原样返回。 */
export function wheelDeltaPx(delta: number, deltaMode: number, viewportPx: number): number {
  if (!Number.isFinite(delta)) return 0;
  if (deltaMode === 1) return delta * 16;
  if (deltaMode === 2) return delta * Math.max(1, viewportPx);
  return delta;
}

/**
 * Ctrl+滚轮每格倍率（issue 255）。放大 1.15；缩小取其倒数，往返不漂。
 * 只作用于画布 Ctrl+滚轮，工具栏 ± 仍是 ±0.1。
 */
export const CTRL_WHEEL_ZOOM_IN = 1.15;
export const CTRL_WHEEL_ZOOM_OUT = 1 / CTRL_WHEEL_ZOOM_IN;

export function ctrlWheelZoomFactor(deltaY: number): number {
  return deltaY > 0 ? CTRL_WHEEL_ZOOM_OUT : CTRL_WHEEL_ZOOM_IN;
}

export interface ChartWheelScrollOptions {
  event: Pick<WheelEvent, 'deltaX' | 'deltaY' | 'deltaMode' | 'shiftKey' | 'preventDefault'>;
  host: Pick<HTMLElement, 'scrollTop' | 'clientHeight' | 'getBoundingClientRect'>;
  effectiveScale: number;
  invertWheel: boolean;
}

/**
 * 画布与小地图共用的非 Ctrl 滚轮滚动逻辑（issue 110 / 200 / 248 / 299）：
 * - 未缩小、未反转、非 Shift 时不拦原生滚动，避免改动默认手感；
 * - Shift+滚轮转回纵向（防止容器 overflowX:hidden 吞掉）；
 * - 缩小时按 1/scale 加速；invertWheel 只翻方向、不改倍率，且不劫持触控板横向手势。
 */
export function applyChartWheelScroll(opts: ChartWheelScrollOptions): boolean {
  const { event: e, host, effectiveScale, invertWheel: invert } = opts;
  const boost = wheelScrollBoost(effectiveScale);
  // 未缩小、未反转、非 Shift 时保持父容器原生滚动，避免改动默认手感
  if (!e.shiftKey && !invert && boost === 1) return false;
  const viewportPx = host.clientHeight || host.getBoundingClientRect().height || 1;

  if (e.shiftKey) {
    const raw = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    const rawDelta = Math.abs(wheelDeltaPx(raw, e.deltaMode, viewportPx));
    if (rawDelta === 0) return false;
    e.preventDefault();
    const delta = invert ? -rawDelta : rawDelta;
    host.scrollTop += delta * boost;
    return true;
  }

  const deltaY = wheelDeltaPx(e.deltaY, e.deltaMode, viewportPx);
  if (deltaY === 0) return false;
  e.preventDefault();
  host.scrollTop += (invert ? -deltaY : deltaY) * boost;
  return true;
}
