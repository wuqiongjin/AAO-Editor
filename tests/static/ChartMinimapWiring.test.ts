// issue 299 · 谱面画布小地图静态源码锁测：
// 1. 小地图导航写 DOM scrollTop、不调 writeScrollTarget；
// 2. 视口框订阅画布 scrollY（subscribeScroll）而非监听 DOM scroll 事件；
// 3. ChartGeometry 右侧预留默认 0；
// 4. 小地图与画布共用 applyChartWheelScroll；
// 5. 小地图仅在工作台挂载（预览/导出不挂载）。
import { describe, it, expect } from 'vitest';
import { readStripped } from '@/tests/support/source';

const MINIMAP = 'src/pages/workspace/ChartMinimap.tsx';
const MINIMAP_CSS = 'src/pages/workspace/ChartMinimap.css';
const CANVAS = 'src/chart/components/canvas/FinalVirtualCanvas.tsx';
const WORKSPACE = 'src/pages/workspace/WorkspacePage.tsx';
const GEOMETRY = 'src/chart/geometry/ChartGeometry.ts';
const STATIC_PREVIEW = 'src/preview/static/StaticPreviewView.tsx';

describe('issue 299 · 小地图接线与边界静态断言', () => {
  const minimapSrc = readStripped(MINIMAP);
  const minimapCss = readStripped(MINIMAP_CSS);
  const canvasSrc = readStripped(CANVAS);
  const workspaceSrc = readStripped(WORKSPACE);
  const geoSrc = readStripped(GEOMETRY);
  const previewSrc = readStripped(STATIC_PREVIEW);

  it('小地图导航写宿主 DOM scrollTop，且绝不调用 writeScrollTarget', () => {
    expect(minimapSrc).toMatch(/host\.scrollTop\s*=\s*targetScrollTop/);
    expect(minimapSrc).not.toContain('writeScrollTarget');
  });

  it('小地图视口框订阅画布实时 scrollY（subscribeScroll），不监听 DOM scroll 事件', () => {
    expect(minimapSrc).toMatch(/subscribeScroll\s*\(/);
    expect(minimapSrc).not.toMatch(/addEventListener\s*\(\s*['"]scroll['"]/);
    expect(minimapSrc).not.toMatch(/\bonScroll\b/);
    // 不引入 React state 存播放期 scrollY / layout
    expect(minimapSrc).not.toMatch(/\buseState\b/);
  });

  it('小地图与画布共用 applyChartWheelScroll 与 zoomByWheelDelta', () => {
    expect(minimapSrc).toMatch(/applyChartWheelScroll\s*\(/);
    expect(canvasSrc).toMatch(/applyChartWheelScroll\s*\(/);
    expect(minimapSrc).toMatch(/zoomByWheelDelta\?\.\s*\(/);
  });

  it('ChartGeometry 右侧预留参数默认为 0，静态预览不传该参数', () => {
    expect(geoSrc).toMatch(/rightReservedWidth\s*=\s*0/);
    expect(previewSrc).not.toContain('ChartMinimap');
    expect(previewSrc).not.toContain('rightReservedWidth');
  });

  it('工作台按 display.minimap 条件挂载 ChartMinimap（关闭即卸载）且透传右侧预留与 HUD 避让', () => {
    expect(workspaceSrc).toMatch(/minimapEnabled\s*&&\s*surface\s*&&\s*\(\s*<ChartMinimap/);
    expect(workspaceSrc).toMatch(/rightReservedWidth:\s*minimapEnabled\s*\?\s*MINIMAP_WIDTH\s*:\s*0/);
    expect(workspaceSrc).toMatch(/rightHudInset=\{minimapEnabled\s*\?\s*MINIMAP_WIDTH\s*:\s*0\}/);
  });

  it('issue 306：小地图半透明底不加 backdrop-filter（守卫播放期合成性能），曲线浮标不扣除小地图宽', () => {
    expect(minimapCss).toMatch(/background:\s*color-mix\(/);
    expect(minimapCss).not.toMatch(/backdrop-filter/);
    expect(canvasSrc).toMatch(/rightSafeInset:\s*14\b/);
    expect(canvasSrc).not.toMatch(/rightSafeInset:\s*Math\.max\(\s*geometry\.rightReservedWidth/);
  });
});
