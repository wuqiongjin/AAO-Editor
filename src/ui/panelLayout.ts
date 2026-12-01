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
