// 小地图（Minimap）坐标系与滚动联动映射（纯函数，node 环境可单测）。
//
// 术语与不变量（issue 299 / CONTEXT.md「谱面画布标线」）：
// - 固定宽度 60 CSS px（Q8）；与画布同向，时间原点在底、END 在上（Q3）。
// - 固定比例（每秒像素只由「小地图比例」设置决定，Q2/Q12）：
//   画布缩放 / 纵向比例 / 窗口高度只改变「视口框高度 = 画布可见秒数 × 小地图每秒像素」，
//   不改变谱面区内容高度（音符层位图因此无需因缩放/窗口高度重绘）。
// - 对应整段滚动内容（含末尾一屏余量 + 判定线偏移余量，Q9），与原生滚动条比例一致。
// - 内容超高时按画布滚动比例联动滚动（Q13）；放得下时贴底、上方留空（Q14）。
// - 点击框外使点击处对齐视口中间，越界（含贴底上方空白区）钳到合法范围（Q15）。

/** 小地图固定宽度（CSS px，Q8） */
export const MINIMAP_WIDTH = 60;

/**
 * 100% 基准小地图比例（CSS px / 秒）：2.5 分钟（150s）谱面 = 5400px（Q12）。
 * 2026-12-16 重定：由 18px/s 提至 36px/s，即调整前的 200% 现在显示为 100%。
 */
export const MINIMAP_BASE_PX_PER_SECOND = 36;

/** 小地图比例可调范围（倍率）：25%–200%（9–72px/s），线性滑条、5% 一档（Q12） */
export const MINIMAP_SCALE_MIN = 0.25;
export const MINIMAP_SCALE_MAX = 2;
export const MINIMAP_SCALE_DEFAULT = 1;

/** 视口框最小可抓取视觉高度（CSS px，仅在极端高缩放 + 低小地图比例下生效） */
export const MINIMAP_MIN_VIEWPORT_BOX_HEIGHT = 6;

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** 小地图比例（倍率）归一化：非法回落默认 1，越界钳入 [0.25, 2]。 */
export function normalizeMinimapScale(raw: unknown, fallback = MINIMAP_SCALE_DEFAULT): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return clamp(raw, MINIMAP_SCALE_MIN, MINIMAP_SCALE_MAX);
}

/** 小地图比例（倍率）→ 每秒 CSS 像素。 */
export function minimapPxPerSecond(minimapScale: number): number {
  return MINIMAP_BASE_PX_PER_SECOND * normalizeMinimapScale(minimapScale);
}

export interface MinimapLayoutInput {
  /** 谱面长度（秒，= chartEndVirtualY / virtualPxPerSecond） */
  chartLengthSeconds: number;
  /** 画布布局轴密度（虚拟 px / 秒，= geometry.virtualPxPerSecond） */
  virtualPxPerSecond: number;
  /** 画布当前生效缩放（= geometry.effectiveScale(scale)） */
  effectiveScale: number;
  /** 小地图可视高度（CSS px，与画布 surface.h 等高） */
  minimapHeight: number;
  /** 小地图每秒 CSS 像素（= minimapPxPerSecond(minimapScale)） */
  pxPerSecond: number;
  /** 当前画布虚拟 scrollY */
  scrollY: number;
  /** 判定线向上偏移（CSS px，默认 0） */
  judgeLineOffsetPx?: number;
}

export interface MinimapLayout {
  /** 小地图可视高度（CSS px） */
  minimapHeight: number;
  /** 小地图每秒 CSS 像素 */
  pxPerSecond: number;
  /** 谱面长度（秒） */
  chartLengthSeconds: number;
  /** 画布一屏可见秒数 */
  visibleSeconds: number;
  /** 谱面内容区高度（CSS px，= chartLengthSeconds × pxPerSecond；音符层位图高即此值） */
  chartHeight: number;
  /** 末尾一屏余量高度（CSS px，位于 END 线上方） */
  marginTop: number;
  /** 时间原点下方余量（CSS px，判定线偏移 > 0 时非零） */
  marginBottom: number;
  /** 整段滚动内容在小地图上的总高（CSS px，= chartHeight + rawViewportBoxHeight） */
  contentHeight: number;
  /** 是否超高（true = Q13 联动滚动；false = Q14 贴底留空） */
  overflows: boolean;
  /** 画布滚动比例（0 = 顶部 END 在判定线；1 = 底部时间原点在判定线） */
  scrollRatio: number;
  /** 小地图自身向下滚动偏移（CSS px；不超高时恒为 0） */
  minimapScroll: number;
  /**
   * 内容顶部（contentY = 0）在小地图视口坐标中的 Y：
   * - 超高时 = -minimapScroll（≤ 0）
   * - 放得下时 = minimapHeight - contentHeight（≥ 0，上方留空）
   */
  contentOffsetY: number;
  /** 谱面区顶部（END 线，t = chartLengthSeconds）在小地图视口坐标中的 Y */
  chartTopY: number;
  /** 理论视口框高度（CSS px，= visibleSeconds × pxPerSecond） */
  rawViewportBoxHeight: number;
  /** 实际绘制/交互视口框高度（CSS px，钳入 [minBoxH, minimapHeight]） */
  viewportBoxHeight: number;
  /** 视口框上沿在小地图视口坐标中的 Y */
  viewportBoxTop: number;
  /** 画布可滚 scrollY 上下界（与 PlaybackScrollModel 同口径） */
  minScrollY: number;
  maxScrollY: number;
}

export function computeMinimapLayout(input: MinimapLayoutInput): MinimapLayout {
  const chartLengthSeconds = Math.max(0, Number.isFinite(input.chartLengthSeconds) ? input.chartLengthSeconds : 0);
  const virtualPxPerSecond = input.virtualPxPerSecond > 0 && Number.isFinite(input.virtualPxPerSecond) ? input.virtualPxPerSecond : 1;
  const effectiveScale = input.effectiveScale > 0 && Number.isFinite(input.effectiveScale) ? input.effectiveScale : 1;
  const minimapHeight = Math.max(0, Number.isFinite(input.minimapHeight) ? input.minimapHeight : 0);
  const pxPerSecond = input.pxPerSecond > 0 && Number.isFinite(input.pxPerSecond) ? input.pxPerSecond : MINIMAP_BASE_PX_PER_SECOND;
  const judgeLineOffsetPx = Math.max(0, Number.isFinite(input.judgeLineOffsetPx ?? 0) ? (input.judgeLineOffsetPx ?? 0) : 0);

  const canvasPxPerSecond = virtualPxPerSecond * effectiveScale;
  const visibleSeconds = minimapHeight / canvasPxPerSecond;
  const offsetSeconds = judgeLineOffsetPx / canvasPxPerSecond;

  const offsetVirtualY = judgeLineOffsetPx / effectiveScale;
  const chartEndVirtualY = chartLengthSeconds * virtualPxPerSecond;
  const minScrollY = offsetVirtualY;
  const maxScrollY = chartEndVirtualY + offsetVirtualY;
  const scrollRatio = chartEndVirtualY > 0
    ? clamp((input.scrollY - minScrollY) / chartEndVirtualY, 0, 1)
    : 1;

  const chartHeight = chartLengthSeconds * pxPerSecond;
  const rawViewportBoxHeight = visibleSeconds * pxPerSecond;
  const marginBottom = offsetSeconds * pxPerSecond;
  const marginTop = rawViewportBoxHeight - marginBottom;
  const contentHeight = chartHeight + rawViewportBoxHeight;

  const minBoxH = Math.min(minimapHeight, MINIMAP_MIN_VIEWPORT_BOX_HEIGHT);
  const viewportBoxHeight = minimapHeight > 0
    ? clamp(rawViewportBoxHeight, minBoxH, minimapHeight)
    : 0;

  const overflows = contentHeight > minimapHeight + 1e-6;
  const minimapScroll = overflows ? scrollRatio * (contentHeight - minimapHeight) : 0;
  const contentOffsetY = overflows ? (minimapScroll === 0 ? 0 : -minimapScroll) : (minimapHeight - contentHeight);
  const chartTopY = contentOffsetY + marginTop;

  const rawBoxTop = contentOffsetY + scrollRatio * chartHeight;
  let viewportBoxTop: number;
  if (Math.abs(viewportBoxHeight - rawViewportBoxHeight) < 1e-9) {
    viewportBoxTop = rawBoxTop;
  } else {
    const rawCenter = rawBoxTop + rawViewportBoxHeight / 2;
    const minTop = overflows ? 0 : contentOffsetY;
    const maxTop = Math.max(minTop, minimapHeight - viewportBoxHeight);
    viewportBoxTop = clamp(rawCenter - viewportBoxHeight / 2, minTop, maxTop);
  }

  return {
    minimapHeight,
    pxPerSecond,
    chartLengthSeconds,
    visibleSeconds,
    chartHeight,
    marginTop,
    marginBottom,
    contentHeight,
    overflows,
    scrollRatio,
    minimapScroll,
    contentOffsetY,
    chartTopY,
    rawViewportBoxHeight,
    viewportBoxHeight,
    viewportBoxTop,
    minScrollY,
    maxScrollY,
  };
}

/** 布局坐标 pos（时间原点 = 0，END = chartEndVirtualY）→ 谱面位图本地 Y（0 = END，chartHeight = 时间原点）。 */
export function posToChartBitmapY(
  pos: number,
  chartLengthSeconds: number,
  virtualPxPerSecond: number,
  pxPerSecond: number,
): number {
  const seconds = virtualPxPerSecond > 0 ? pos / virtualPxPerSecond : 0;
  return (chartLengthSeconds - seconds) * pxPerSecond;
}

/** 布局坐标 pos → 小地图视口坐标 Y（0 = 顶，minimapHeight = 底）。 */
export function posToMinimapY(
  pos: number,
  layout: MinimapLayout,
  virtualPxPerSecond: number,
): number {
  return layout.chartTopY + posToChartBitmapY(pos, layout.chartLengthSeconds, virtualPxPerSecond, layout.pxPerSecond);
}

/** 小地图视口坐标 Y → 布局坐标 pos（posToMinimapY 互逆）。 */
export function minimapYToPos(
  minimapY: number,
  layout: MinimapLayout,
  virtualPxPerSecond: number,
): number {
  const seconds = layout.chartLengthSeconds - (minimapY - layout.chartTopY) / layout.pxPerSecond;
  return seconds * virtualPxPerSecond;
}

/**
 * Q15：点击小地图框外任意位置 y → 目标画布 scrollY（点击处对齐视口中间，越界钳到合法范围）。
 * 贴底时点击上方空白区 → clickContentY < 0 → 钳到 minScrollY（谱面末端）。
 */
export function minimapClickToScrollY(
  clickY: number,
  layout: MinimapLayout,
): number {
  const span = layout.maxScrollY - layout.minScrollY;
  if (!(layout.chartHeight > 0) || !(span > 0)) return layout.maxScrollY;
  const clickContentY = clickY - layout.contentOffsetY;
  const targetBoxContentTop = clickContentY - layout.rawViewportBoxHeight / 2;
  const targetRatio = clamp(targetBoxContentTop / layout.chartHeight, 0, 1);
  return layout.minScrollY + targetRatio * span;
}

/**
 * Q13/Q14：拖动视口框（当前指针 y + 按下时相对视口框上沿的偏移 grabOffsetY）→ 目标画布 scrollY。
 * 为 viewportBoxTop(scrollRatio) 的精确逆映射，拖框期间光标与视口框零漂移。
 */
export function minimapDragToScrollY(
  mouseY: number,
  grabOffsetY: number,
  layout: MinimapLayout,
): number {
  const span = layout.maxScrollY - layout.minScrollY;
  if (!(span > 0)) return layout.maxScrollY;
  const desiredBoxTop = mouseY - grabOffsetY;
  const minTop = layout.overflows ? 0 : layout.contentOffsetY;
  const travel = layout.minimapHeight - minTop - layout.viewportBoxHeight;
  let targetRatio: number;
  if (travel > 1e-6) {
    targetRatio = clamp((desiredBoxTop - minTop) / travel, 0, 1);
  } else {
    targetRatio = layout.minimapHeight > 0 ? clamp(mouseY / layout.minimapHeight, 0, 1) : 1;
  }
  return layout.minScrollY + targetRatio * span;
}
