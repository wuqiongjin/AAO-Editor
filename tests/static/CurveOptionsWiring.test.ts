// 票 242 · 曲线选项胶囊「常驻展开」与缓动页「图形化选型」的结构锁。
//
// 为什么只能静态断言：jsdom 没有布局引擎，`grid-template-columns: repeat(5, 1fr)` 到底排成
// 5 列 × 2 行、面板会不会因此多出滚动条，都量不出来；「缓动页不再有原生下拉框」倒是源码事实。
// 交互行为（点外部不折叠、Esc 不拦截、分类与上次模板恢复）另有 DOM 锁
// （tests/dom/workspace/CurveOptionsCapsule.test.tsx）；5×2 的实际观感由页面验收把关。
import { describe, expect, it } from 'vitest';
import { cssRuleBodyExact, readStripped } from '@/tests/support/source';

const PANEL_CSS = 'src/pages/workspace/CurveConfigPanel.css';
const PANEL_TSX = 'src/pages/workspace/CurveConfigPanel.tsx';
const CAPSULE_TSX = 'src/pages/workspace/CurveOptionsCapsule.tsx';

function rule(css: string, selector: string): string {
  const body = cssRuleBodyExact(readStripped(css), selector);
  if (body == null) throw new Error(`${css} 里找不到 ${selector} 规则`);
  return body;
}

describe('basic-editor 242 · 缓动页图形化选型结构', () => {
  it('缓动族网格 5 列 × 2 行、自身不滚（两行铺满即免滚动条）', () => {
    const grid = rule(PANEL_CSS, '.ccp__easing-grid');
    expect(grid).toMatch(/grid-template-columns:\s*repeat\(5,\s*minmax\(0,\s*1fr\)\)/);
    expect(grid).not.toMatch(/overflow/);
    expect(grid).not.toMatch(/max-height/);
  });

  it('原生 <select> 与旧的单图预览框彻底退场', () => {
    const src = readStripped(PANEL_TSX);
    for (const gone of ['ccp__select', 'ccp__easing-box', 'ccp__easing-preview', 'ccp__easing-form']) {
      expect(src, `${gone} 不该还在面板里`).not.toContain(gone);
      expect(readStripped(PANEL_CSS), `${gone} 的样式该删`).not.toContain(gone);
    }
  });

  it('四个缓动型按钮用英文短名 + 完整双语 title（双语拆分走同一处）', () => {
    const src = readStripped(PANEL_TSX);
    expect(src).toMatch(/EASING_TYPES\.map/);
    expect(src).toMatch(/easingTypeShort/);
    expect(src).toMatch(/splitBilingualLabel/);
  });
});

describe('basic-editor 242 · 曲线胶囊常驻展开接线', () => {
  it('胶囊不再用临时弹层 Hook（点外部 / Esc 收起归片段粘贴胶囊）', () => {
    const src = readStripped(CAPSULE_TSX);
    expect(src).not.toContain('useCanvasCapsule');
  });

  it('展开态读写设置对象，不因切走工具被覆写', () => {
    const src = readStripped(CAPSULE_TSX);
    expect(src).toMatch(/settings\.layout\.curveCapsuleOpen/);
    expect(src).toMatch(/setCurveCapsuleOpen/);
  });

  it('分类筛选与上次模板 ID 读写 settings.curve（面板不再自持局部状态）', () => {
    const src = readStripped(PANEL_TSX);
    expect(src).toMatch(/config\.templateCategory/);
    // 「上次选用的模板」合法性与旧设置迁移收在 CurveTool 一处，面板只消费它
    expect(src).toMatch(/resolveLastTemplateId\(config\)/);
    expect(src).not.toMatch(/lastTemplateIdRef/);
    expect(src).not.toMatch(/useState<'all'/);
    // 选模板时同步记忆「上次选用的模板」
    expect(src).toMatch(/lastTemplateId:\s*tp\.id/);
  });
});

describe('basic-editor 260 · 工作台播放期零冷挂 / 零同步回流 / 零无谓重绘架构锁', () => {
  it('useCapsuleMaxHeight 不再在 useLayoutEffect 同步交叉读写 getBoundingClientRect / getComputedStyle', () => {
    const hookSrc = readStripped('src/pages/workspace/useCapsuleMaxHeight.ts');
    expect(hookSrc).not.toContain('getBoundingClientRect');
    expect(hookSrc).not.toContain('getComputedStyle');
    expect(hookSrc).toContain('CAPSULE_TOP_GAP');

    // CAPSULE_TOP_GAP 与 CanvasCapsule.css 的 .ccap { top } 保持一致
    const ccapRule = cssRuleBodyExact(readStripped('src/pages/workspace/CanvasCapsule.css'), '.ccap');
    expect(ccapRule).toMatch(/top:\s*10px/);
  });

  it('MiniTemplateSvg / MiniEasingSvg 具备 memo 隔离，curveSvg 具备几何路径缓存', () => {
    const miniSrc = readStripped('src/pages/workspace/CurveMiniSvg.tsx');
    expect(miniSrc).toMatch(/memo\(/);
    expect(miniSrc).toMatch(/MiniTemplateSvg\s*=\s*memo/);
    expect(miniSrc).toMatch(/MiniEasingSvg\s*=\s*memo/);

    const svgSrc = readStripped('src/pages/workspace/curveSvg.ts');
    expect(svgSrc).toMatch(/new Map</);
  });

  it('显示设置浮层与曲线胶囊接入工作台预热与 hidden 保活，且不挂载 .wdp-scrim', () => {
    const wdpSrc = readStripped('src/pages/workspace/WorkspaceDisplayPanel.tsx');
    expect(wdpSrc).toMatch(/useWorkspacePrewarmMount/);
    expect(wdpSrc).toMatch(/hidden=\{!open\}/);
    expect(wdpSrc).not.toContain('wdp-scrim');

    const wdpCss = readStripped('src/pages/workspace/WorkspaceDisplayPanel.css');
    expect(wdpCss).toMatch(/\.wdp__panel\[hidden\]\s*\{[^}]*display:\s*none/);

    const cocSrc = readStripped(CAPSULE_TSX);
    expect(cocSrc).toMatch(/useWorkspacePrewarmMount/);
    expect(cocSrc).toMatch(/hidden=\{!visible\}/);

    const cocCss = readStripped('src/pages/workspace/CurveOptionsCapsule.css');
    expect(cocCss).toMatch(/\.coc\[hidden\]/);
    expect(cocCss).toMatch(/\.coc__body\[hidden\]/);

    const ccpCss = readStripped(PANEL_CSS);
    expect(ccpCss).toMatch(/\.ccp__template\[hidden\]/);
    expect(ccpCss).toMatch(/\.ccp__easing\[hidden\]/);
  });

  it('FinalVirtualCanvas 在工具或曲线配置切换且画布无视觉变化时不抢跑同步 renderCanvas()', () => {
    const canvasSrc = readStripped('src/chart/components/canvas/FinalVirtualCanvas.tsx');
    const layoutStart = canvasSrc.indexOf('useLayoutEffect(() => {');
    const layoutEnd = canvasSrc.indexOf('}, [renderCanvas, viewport.scale', layoutStart);
    expect(layoutStart).toBeGreaterThan(-1);
    expect(layoutEnd).toBeGreaterThan(layoutStart);
    const layoutBlock = canvasSrc.slice(layoutStart, layoutEnd);
    expect(layoutBlock).toContain('shouldRenderCanvasOnLayoutChange');
  });
});

describe('basic-editor 265 · 全工作台浮层双阶段预热、保活隐藏与播放态禁动画锁', () => {
  it('WorkspacePrewarmContext 区分 Stage A（挂载）与 Stage B（Paint+GPU 光栅）双门控，且使用极低不透明度单帧预热', () => {
    const prewarmSrc = readStripped('src/pages/workspace/WorkspacePrewarmContext.ts');
    expect(prewarmSrc).toContain('WorkspacePaintPrewarmContext');
    expect(prewarmSrc).toContain('PREWARM_OPACITY');
    expect(prewarmSrc).toContain('ws-prewarming');

    const pageSrc = readStripped('src/pages/workspace/WorkspacePage.tsx');
    expect(pageSrc).toContain('WorkspacePaintPrewarmContext.Provider');
    expect(pageSrc).toContain('active && !preparing');
    expect(pageSrc).toContain('WorkspaceDialogPrewarm');
  });

  it('PlaybackRate 仅在工作台侧开启预热（预览页不开启），并与 BeatSnapCapsule / PatternPastePill / ChartSwitcher 统一接入 hidden 保活', () => {
    const pageSrc = readStripped('src/pages/workspace/WorkspacePage.tsx');
    expect(pageSrc).toMatch(/<PlaybackRate[^>]*prewarm/);
    const previewStage = readStripped('src/pages/preview/PreviewVideoStage.tsx');
    expect(previewStage).not.toMatch(/<PlaybackRate[^>]*prewarm/);

    const rateSrc = readStripped('src/playback/PlaybackRate.tsx');
    expect(rateSrc).toContain('useWorkspacePrewarmMount');
    expect(rateSrc).toContain('hidden={!open}');
    expect(readStripped('src/playback/PlaybackRate.css')).toMatch(/\.pv-rate__panel\[hidden\]\s*\{[^}]*display:\s*none/);

    const beatSrc = readStripped('src/pages/workspace/BeatSnapCapsule.tsx');
    expect(beatSrc).toContain('useWorkspacePrewarmMount');
    expect(beatSrc).toContain('hidden={!open}');
    expect(readStripped('src/pages/workspace/BeatSnapCapsule.css')).toMatch(/\.bsc__pop\[hidden\]\s*\{[^}]*display:\s*none/);

    const pasteSrc = readStripped('src/pages/workspace/PatternPastePill.tsx');
    expect(pasteSrc).toContain('useWorkspacePrewarmMount');
    expect(pasteSrc).toContain('hidden={!visible}');

    const switcherSrc = readStripped('src/pages/workspace/ChartSwitcher.tsx');
    expect(switcherSrc).toContain('useWorkspacePrewarmMount');
    expect(switcherSrc).toContain('hidden={!openMenu}');
    expect(readStripped('src/pages/workspace/ChartSwitcher.css')).toMatch(/\.chart-switcher__panel\[hidden\]\s*\{[^}]*display:\s*none/);
  });

  it('CurveConfigPanel 档位与自由控件通过 hidden 共驻保活，且胶囊通过入口锁存关闭播放态入场动画（禁止播放态根选择器直接覆写导致暂停闪烁）', () => {
    const ccpSrc = readStripped(PANEL_TSX);
    expect(ccpSrc).toContain('hidden={!isFree}');
    expect(ccpSrc).toContain('hidden={isFree}');
    const ccpCss = readStripped(PANEL_CSS);
    expect(ccpCss).toMatch(/\.ccp__free-ctrl\[hidden\][\s\S]*display:\s*none/);

    const ccapCss = readStripped('src/pages/workspace/CanvasCapsule.css');
    expect(ccapCss).toMatch(/animation:\s*ccap-pop/);
    expect(ccapCss).toMatch(/\.ccap\[data-no-enter-anim="true"\]\s*\{[^}]*animation:\s*none/);
    expect(ccapCss).not.toMatch(/\[data-ws-playing="true"\]\s+\.ccap/);

    const bscCss = readStripped('src/pages/workspace/BeatSnapCapsule.css');
    expect(bscCss).toMatch(/animation:\s*bsc-pop/);
    expect(bscCss).toMatch(/\.bsc__pop\[data-no-enter-anim="true"\]\s*\{[^}]*animation:\s*none/);
    expect(bscCss).not.toMatch(/\[data-ws-playing="true"\]\s+\.bsc__pop/);

    expect(readStripped(CAPSULE_TSX)).toContain('useSuppressEnterAnimOnPlay');
    expect(readStripped('src/pages/workspace/MirrorOptionsCapsule.tsx')).toContain('useSuppressEnterAnimOnPlay');
    expect(readStripped('src/pages/workspace/PatternPastePill.tsx')).toContain('useSuppressEnterAnimOnPlay');
    expect(readStripped('src/pages/workspace/BeatSnapCapsule.tsx')).toContain('useSuppressEnterAnimOnPlay');
  });
});
