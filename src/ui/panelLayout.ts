// 浮层的贴边定位（ScopePicker / SearchPicker 共用）。
//
// 面板贴触发钮哪条边由 `align` 定（2026-10-05 用户定案——预览页工具栏左簇 → 左对齐，
// 音频页区块头右侧 → 右对齐）。**贴边一侧钉死不动**，另一侧放不下时收窄面板宽度
// （下限 `PANEL_FLOOR_W`）——v1「钳平」与 v2「翻转」都让位置背离触发钮，已被验收否掉。
//
// 抽成独立模块是为了让「可搜索单选浮层」（bestdori-integration 70）复用同一套几何，
// 而不是把这段算法复制第二份。

/** 面板目标宽度（CSS px）：空间够时用这个 */
export const PANEL_TARGET_W = 288;
/** 面板宽度下限：收窄也别比这更窄（再窄搜索框没法用） */
export const PANEL_FLOOR_W = 160;
/** 面板离视口边缘的留白 */
export const VIEWPORT_MARGIN = 8;

export interface PanelAnchorRect {
  left: number;
  right: number;
  bottom: number;
}

export interface PanelLayout {
  top: number;
  left: number;
  width: number;
}

export function panelLayoutFor(rect: PanelAnchorRect, align: 'left' | 'right'): PanelLayout {
  const top = rect.bottom + 4;
  if (align === 'right') {
    const right = Math.min(window.innerWidth - VIEWPORT_MARGIN, rect.right);
    const width = Math.min(PANEL_TARGET_W, Math.max(PANEL_FLOOR_W, right - VIEWPORT_MARGIN));
    return { top, left: Math.max(VIEWPORT_MARGIN, right - width), width };
  }
  const left = Math.max(VIEWPORT_MARGIN, rect.left);
  const width = Math.min(PANEL_TARGET_W, Math.max(PANEL_FLOOR_W, window.innerWidth - left - VIEWPORT_MARGIN));
  // 连下限都放不下时（触发钮贴视口右缘）才把面板往左推——牺牲左对齐换不溢出
  const finalLeft = left + width <= window.innerWidth - VIEWPORT_MARGIN
    ? left
    : window.innerWidth - VIEWPORT_MARGIN - width;
  return { top, left: finalLeft, width };
}

// ---------------------------------------------------------------------------
// 下拉浮层的几何（票 288）。与上面的 `panelLayoutFor` 分开：
//   - 上面的宽度是**目标宽 288 / 下限 160**（给可搜索列表定的），下拉要按内容宽 + 触发钮宽；
//   - 下拉要上下翻转与限高（设置页滚到底部 / 面板贴视口下缘时不能顶出窗口）。
// `panelWidth` / `panelHeight` 由调用方量出（首帧量不到面板时传 0，函数按可用空间估）。
// ---------------------------------------------------------------------------

/** 浮层与触发钮的间距 */
export const POPOVER_GAP = 4;
/** 下拉浮层高度上限 */
export const POPOVER_MAX_H = 280;

export interface PopoverAnchorRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface PopoverLayout {
  top: number;
  left: number;
  maxHeight: number;
  placement: 'down' | 'up';
}

/**
 * 贴边对齐 + 纵向翻转。
 *
 * 水平：`align='right'` 让面板右缘贴触发钮右缘（默认，A 原型），`left` 贴左缘；
 * 两侧都夹在视口留白内，宽度不够时由 CSS 的 `max-width` 收窄。
 * 纵向：下方放不下面板实际高度、且上方更宽裕时向上弹；`max-height` 按可用空间钳制。
 */
export function popoverLayoutFor(
  rect: PopoverAnchorRect,
  align: 'left' | 'right',
  panelWidth: number,
  panelHeight: number,
  maxHeight: number = POPOVER_MAX_H,
): PopoverLayout {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const margin = VIEWPORT_MARGIN;
  const width = Math.min(Math.max(0, panelWidth), Math.max(0, vw - margin * 2));
  const preferredLeft = align === 'right' ? rect.right - width : rect.left;
  const left = Math.max(margin, Math.min(preferredLeft, vw - margin - width));

  const below = vh - margin - (rect.bottom + POPOVER_GAP);
  const above = rect.top - POPOVER_GAP - margin;
  const placement: 'down' | 'up' = panelHeight > below && above > below ? 'up' : 'down';
  const space = Math.max(0, placement === 'down' ? below : above);
  const heightLimit = Math.max(0, Math.min(maxHeight, space));
  const actualHeight = Math.min(panelHeight || heightLimit, heightLimit);
  const top = placement === 'down'
    ? rect.bottom + POPOVER_GAP
    : Math.max(margin, rect.top - POPOVER_GAP - actualHeight);
  return { top, left, maxHeight: heightLimit, placement };
}
