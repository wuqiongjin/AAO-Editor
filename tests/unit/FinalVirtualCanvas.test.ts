// issue 212 锁测：FinalVirtualCanvas 盒模型与清晰度直通保护
// 确保 <canvas> 不再因 border 挤压产生 0.998x 双线性模糊，且 backing store 与 CSS 盒比例严格等于 dpr。
import { describe, it, expect } from 'vitest';
import { readSource, stripComments } from '@/tests/support/source';
import { bufferSizeFor } from '@/src/rendering/rasterScale';
import { shouldRenderCanvasOnLayoutChange, type LayoutRenderSnapshot } from '@/src/chart/components/canvas/layoutRenderGuard';

const canvasSrc = stripComments(readSource('src/chart/components/canvas/FinalVirtualCanvas.tsx'));

describe('issue 212 · FinalVirtualCanvas 几何盒模型与像素对齐', () => {
  it('<canvas> 样式移除 border 改用 outline，防止 border-box 挤压内容盒', () => {
    // 提取 <canvas> 的 style 对象内容
    const canvasMatch = canvasSrc.match(/<canvas[\s\S]*?style=\{\{([\s\S]*?)\}\}/);
    expect(canvasMatch, 'FinalVirtualCanvas 必须包含 <canvas style={{...}}>').toBeTruthy();
    const styleBlock = canvasMatch![1];

    // 1. 不得在 canvas 上声明 border（会导致内容盒比 surf 小 2px）
    expect(styleBlock).not.toMatch(/border\s*:\s*['"][^'"]*['"]/);

    // 2. 必须声明 outline: '1px solid #333'（不占盒模型空间且保留视觉边界）
    expect(styleBlock).toMatch(/outline\s*:\s*['"]1px solid #333['"]/);

    // 3. width 与 height 必须严格绑定 surf.w 与 surf.h
    expect(styleBlock).toMatch(/width\s*:\s*surf\.w/);
    expect(styleBlock).toMatch(/height\s*:\s*surf\.h/);
  });

  it('backing store 物理像素与 CSS 显示空间尺寸比严格等于 dpr（各 DPI 缩放下无小数重采样）', () => {
    const testSurfaces = [
      { w: 750, h: 900 },
      { w: 1200, h: 800 },
      { w: 1550, h: 906 },
    ];
    // 测试各常见平台 DPI 缩放：100%, 125%, 150%, 175%, 200%
    const dprs = [1.0, 1.25, 1.5, 1.75, 2.0];

    for (const surf of testSurfaces) {
      for (const dpr of dprs) {
        const { w: bw, h: bh } = bufferSizeFor(surf, dpr);
        // backing store 分辨率 / CSS 尺寸 必须严格等于 dpr（整数舍入误差严格在 0.5px 以内）
        expect(Math.abs(bw - surf.w * dpr)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(bh - surf.h * dpr)).toBeLessThanOrEqual(0.5);

        // 对照组：如果是旧实现的 (surf.w - 2)，比例必然产生显著的 2px 挤压非整数偏差
        const oldEffectiveScaleW = bw / (surf.w - 2);
        expect(Math.abs(oldEffectiveScaleW - dpr)).toBeGreaterThan(0.001);
      }
    }
  });
});

describe('issue 286 #4 · shouldRenderCanvasOnLayoutChange 曲线配置变更守卫', () => {
  const baseDeps = [1, 'stable'];
  const baseFlags = {
    hoverActive: false,
    selectionBoxActive: false,
    penActive: false,
    slideBufferActive: false,
    curveDraftActive: false,
    hasSelection: false,
  };
  const makeSnap = (
    overrides: Partial<LayoutRenderSnapshot> & { flags?: Partial<LayoutRenderSnapshot['flags']> } = {},
  ): LayoutRenderSnapshot => ({
    visualDeps: baseDeps,
    armedTool: 'curve',
    curveConfig: { family: 'sine', type: 'in', precision: 16 },
    ...overrides,
    flags: { ...baseFlags, ...overrides.flags },
  });

  it('仅 curveConfig 变化且 curve 态下 hoverActive && hasSelection 时返回 true', () => {
    const ref: { current: LayoutRenderSnapshot | null } = { current: null };
    expect(shouldRenderCanvasOnLayoutChange(ref, makeSnap({ flags: { hoverActive: true, hasSelection: true } }))).toBe(true);
    expect(shouldRenderCanvasOnLayoutChange(ref, makeSnap({
      curveConfig: { family: 'quad', type: 'out', precision: 16 },
      flags: { hoverActive: true, hasSelection: true },
    }))).toBe(true);
  });

  it('仅 curveConfig 变化且 curve 态下 selectionBoxActive 时返回 true', () => {
    const ref: { current: LayoutRenderSnapshot | null } = { current: null };
    expect(shouldRenderCanvasOnLayoutChange(ref, makeSnap({ flags: { selectionBoxActive: true } }))).toBe(true);
    expect(shouldRenderCanvasOnLayoutChange(ref, makeSnap({
      curveConfig: { family: 'cubic', type: 'inOut', precision: 16 },
      flags: { selectionBoxActive: true },
    }))).toBe(true);
  });

  it('非 curve 态或无选区悬停/框选/草稿/画笔时仅 curveConfig 变化仍跳过重绘（返回 false）', () => {
    const ref: { current: LayoutRenderSnapshot | null } = { current: null };
    expect(shouldRenderCanvasOnLayoutChange(ref, makeSnap({ flags: { hoverActive: true, hasSelection: false } }))).toBe(true);
    expect(shouldRenderCanvasOnLayoutChange(ref, makeSnap({
      curveConfig: { family: 'quad', type: 'in', precision: 16 },
      flags: { hoverActive: true, hasSelection: false },
    }))).toBe(false);

    expect(shouldRenderCanvasOnLayoutChange(ref, makeSnap({
      armedTool: 'single',
      curveConfig: { family: 'quad', type: 'in', precision: 16 },
      flags: { hoverActive: true, hasSelection: true },
    }))).toBe(true); // toolChanged + hasInteractivePreview
    expect(shouldRenderCanvasOnLayoutChange(ref, makeSnap({
      armedTool: 'single',
      curveConfig: { family: 'sine', type: 'out', precision: 16 },
      flags: { hoverActive: true, hasSelection: true },
    }))).toBe(false);
  });
});
