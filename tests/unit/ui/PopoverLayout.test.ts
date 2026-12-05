// @vitest-environment jsdom
// 票 288：下拉浮层几何（贴边对齐 + 纵向翻转 + 限高）。
// 真实渲染宽度由 Playwright 验收把关；这里锁算法本身（视口 / 锚点 / 面板尺寸都是注入值）。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { popoverLayoutFor, POPOVER_GAP, VIEWPORT_MARGIN } from '@/src/ui/panelLayout';

const VIEWPORT = { w: 1280, h: 768 };

function anchor(top: number, bottom: number, left = 400, right = 600) {
  return { top, bottom, left, right };
}

function useViewport(width = VIEWPORT.w, height = VIEWPORT.h) {
  vi.stubGlobal('innerWidth', width);
  vi.stubGlobal('innerHeight', height);
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width);
  vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(height);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('票 288 · popoverLayoutFor', () => {
  it('默认右对齐：面板右缘贴触发钮右缘', () => {
    useViewport();
    const layout = popoverLayoutFor(anchor(100, 132, 400, 600), 'right', 200, 120);
    expect(layout.placement).toBe('down');
    expect(layout.top).toBe(132 + POPOVER_GAP);
    expect(layout.left).toBe(600 - 200);
    expect(layout.maxHeight).toBe(280);
  });

  it('左对齐：面板左缘贴触发钮左缘', () => {
    useViewport();
    const layout = popoverLayoutFor(anchor(100, 132, 400, 600), 'left', 200, 120);
    expect(layout.left).toBe(400);
  });

  it('贴视口右缘：夹进留白内（不溢出）', () => {
    useViewport();
    const layout = popoverLayoutFor(anchor(100, 132, 1150, 1279), 'right', 200, 120);
    expect(layout.left).toBe(VIEWPORT.w - VIEWPORT_MARGIN - 200);
  });

  it('面板比视口还宽：宽度按视口收窄后再夹', () => {
    useViewport(320, 768);
    const layout = popoverLayoutFor(anchor(100, 132, 20, 300), 'right', 500, 120);
    expect(layout.left).toBe(VIEWPORT_MARGIN);
  });

  it('下方放不下面板实际高度、上方更宽裕 → 向上弹（底边贴触发钮上缘）', () => {
    useViewport();
    const layout = popoverLayoutFor(anchor(700, 730), 'right', 200, 200);
    expect(layout.placement).toBe('up');
    expect(layout.top).toBe(700 - POPOVER_GAP - 200);
    // 上方空间 688 > 上限 280
    expect(layout.maxHeight).toBe(280);
  });

  it('下方还有空间 → 不翻转，按余量限高', () => {
    useViewport();
    const layout = popoverLayoutFor(anchor(640, 670), 'right', 200, 60);
    expect(layout.placement).toBe('down');
    expect(layout.top).toBe(670 + POPOVER_GAP);
    expect(layout.maxHeight).toBe(VIEWPORT.h - VIEWPORT_MARGIN - (670 + POPOVER_GAP));
  });

  it('面板高度未知（首帧量不到）：先按下方放，高度交给第二次量测', () => {
    useViewport();
    const layout = popoverLayoutFor(anchor(100, 132), 'right', 0, 0);
    expect(layout.placement).toBe('down');
    expect(layout.top).toBe(132 + POPOVER_GAP);
  });
});
