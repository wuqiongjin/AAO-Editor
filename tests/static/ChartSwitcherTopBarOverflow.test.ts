// issue 174：工作台顶栏长歌名不得盖住 BPM / 缩放。
// jsdom 没有 flex 真排版；几何靠 CSS 让宽（current 可缩 + 标题 ellipsis），真机验收。
import { describe, expect, it } from 'vitest';
import { readStripped } from '@/tests/support/source';

const CSS = 'src/pages/workspace/ChartSwitcher.css';
const TSX = 'src/pages/workspace/ChartSwitcher.tsx';

function block(src: string, selector: string): string {
  const start = src.indexOf(`${selector} {`);
  expect(start, `${CSS} 里应有 ${selector} 规则块`).toBeGreaterThanOrEqual(0);
  const open = src.indexOf('{', start);
  const close = src.indexOf('}', open);
  return src.slice(open + 1, close);
}

describe('issue 174 · 工作台顶栏切换器让宽', () => {
  it('当前谱面钮可缩、不拉满、标题走 ellipsis', () => {
    const css = readStripped(CSS);
    const current = block(css, '.chart-switcher__current');
    expect(current).not.toMatch(/flex-shrink:\s*0/);
    expect(current).toMatch(/min-width:\s*0/);
    expect(current).toMatch(/overflow:\s*hidden/);
    expect(current).not.toMatch(/flex-grow:\s*1/);
    expect(current).not.toMatch(/flex:\s*1\b/);

    const name = block(css, '.chart-switcher__current-name');
    expect(name).toMatch(/min-width:\s*0/);
    expect(name).toMatch(/overflow:\s*hidden/);
    expect(name).toMatch(/text-overflow:\s*ellipsis/);
  });

  it('ChartSwitcher 把谱面名包进 current-name，满名留给 title', () => {
    const tsx = readStripped(TSX);
    expect(tsx).toMatch(/className="chart-switcher__current-name"/);
    expect(tsx).toMatch(/title=\{currentTitle\}/);
    expect(tsx).toMatch(/chartSwitchLabel\(/);
    expect(tsx).not.toMatch(/pillLabel.*join/);
  });
});

describe('issue 175 · 顶栏只读态收成锁图标', () => {
  it('不再挂只读芯片或顶栏复制键；锁进当前谱面钮；菜单复制仍在', () => {
    const tsx = readStripped(TSX);
    const css = readStripped(CSS);
    expect(tsx).not.toMatch(/chart-switcher__readonly/);
    expect(tsx).not.toMatch(/copyToEdit/);
    expect(css).not.toMatch(/chart-switcher__readonly/);
    expect(tsx).toMatch(/className="chart-switcher__lock"/);
    expect(tsx).toMatch(/workspace\.switcher\.copyCurrent/);
    expect(css).toMatch(/\.chart-switcher__lock\s*\{/);
  });
});

describe('issue 176 · 当前谱面钮色块带等级、标题不再写 Easy', () => {
  it('色块走 diffPillLabel，标题后不再跟等级', () => {
    const tsx = readStripped(TSX);
    expect(tsx).toMatch(/diffPillLabel\(/);
    expect(tsx).not.toMatch(/pp-muted">\{cur\.level/);
    expect(tsx).not.toMatch(/DIFF_NAMES\[cur\.diff\]/);
  });
});

describe('issue 209 · 顶栏工程名与切换器自适应及下拉箭头动效', () => {
  it('工程名 crumb 具备响应式自适应天花板且包含专用 crumb-name 进行 ellipsis 截断', () => {
    const css = readStripped(CSS);
    const crumb = block(css, '.chart-switcher__crumb');
    expect(crumb).toMatch(/max-width:\s*min\(360px,\s*28vw\)/);
    expect(crumb).toMatch(/min-width:\s*0/);
    expect(crumb).toMatch(/flex-shrink:\s*1/);

    const crumbName = block(css, '.chart-switcher__crumb-name');
    expect(crumbName).toMatch(/min-width:\s*0/);
    expect(crumbName).toMatch(/overflow:\s*hidden/);
    expect(crumbName).toMatch(/text-overflow:\s*ellipsis/);
    expect(crumbName).toMatch(/white-space:\s*nowrap/);

    const current = block(css, '.chart-switcher__current');
    expect(current).toMatch(/max-width:\s*min\(440px,\s*34vw\)/);
  });

  it('ChartSwitcher 把工程名包进 crumb-name，且 title 携带工程满名与返回指引', () => {
    const tsx = readStripped(TSX);
    expect(tsx).toMatch(/className="chart-switcher__crumb-name"/);
    expect(tsx).toMatch(/title=\{crumbTitle\}/);
    expect(tsx).toMatch(/displayProjectName\(project\)[\s\S]*?workspace\.switcher\.crumbTitle/);
  });

  it('ChartSwitcher 下拉箭头具备旋转动效类名且符合全站动效规范', () => {
    const css = readStripped(CSS);
    const tsx = readStripped(TSX);

    expect(tsx).toMatch(/className=\{`chart-switcher__caret\$\{openMenu \? ' is-open' : ''\}`\}/);

    const caret = block(css, '.chart-switcher__caret');
    expect(caret).toMatch(/transition:\s*transform var\(--dur-fast\) var\(--ease\)/);

    const caretOpen = block(css, '.chart-switcher__caret.is-open');
    expect(caretOpen).toMatch(/transform:\s*rotate\(180deg\)/);

    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.chart-switcher__caret\s*\{[\s\S]*?transition:\s*none;/);
  });
});

describe('chart-projects 48 · 谱面切换器面板定高滚动', () => {
  // 面板是 `position: fixed` + 一次性算 top（ChartSwitcher.tsx:60），不判窗口底边。
  // jsdom 没有真排版，溢出与否测不出来；这里锁住「有上限且内部可滚」这条不变量。
  it('工作台切换器面板有高度上限并内部滚动', () => {
    const panel = block(readStripped(CSS), '.chart-switcher__panel');
    expect(panel).toMatch(/max-height:\s*min\(70vh,\s*520px\)/);
    expect(panel).toMatch(/overflow-y:\s*auto/);
  });

  it('预览页切换器面板同口径', () => {
    const panel = block(readStripped('src/pages/preview/PreviewPage.css'), '.preview-chart__panel');
    expect(panel).toMatch(/max-height:\s*min\(70vh,\s*520px\)/);
    expect(panel).toMatch(/overflow-y:\s*auto/);
  });
});
