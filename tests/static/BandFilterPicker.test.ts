// bestdori-integration 70：乐队筛选不再用原生 <select>，改为可搜索浮层。
//
// 锁三件"重构时会被悄悄改回去、但行为测试抓不住"的结构事实：
//   1. 选曲面板里不再有 <select>（原生弹层不可搜索 / 不可限高，115 项放进去就是本票的病因）；
//   2. 列表有高度上限且内部可滚（jsdom 没有真排版，溢出与否测不出来，只能锁 CSS 不变量）；
//   3. 触发钮宽度有上限（原生 select 被最长选项撑到 368px 的那条老路）。
import { describe, expect, it } from 'vitest';
import { cssRuleBodyExact, readStripped } from '@/tests/support/source';

const PANEL = 'src/pages/projects/components/OfficialSongPanel.tsx';
const PICKER = 'src/ui/SearchPicker.tsx';
const UI_CSS = 'src/ui/ui.css';
const PROJECTS_CSS = 'src/pages/projects/ProjectsPage.css';

describe('bestdori-integration 70 · 乐队筛选浮层', () => {
  it('选曲面板不再出现原生 <select>，乐队筛选走 SearchPicker', () => {
    const panel = readStripped(PANEL);
    expect(panel).not.toMatch(/<select\b/);
    expect(panel).toMatch(/<SearchPicker\b/);
  });

  it('浮层走 createPortal 挂到 body 上（弹窗壳的 stacking context / overflow 之外）', () => {
    const picker = readStripped(PICKER);
    expect(picker).toMatch(/createPortal\(/);
    expect(picker).toMatch(/,\s*document\.body,?\s*\)/);
  });

  it('列表定高 + 内部滚动；触发钮有 160px 上限并省略超长乐队名', () => {
    const css = readStripped(UI_CSS);
    const list = cssRuleBodyExact(css, '.search-picker__list');
    expect(list).toBeTruthy();
    expect(list).toMatch(/max-height:\s*264px/);
    expect(list).toMatch(/overflow-y:\s*auto/);

    const trigger = cssRuleBodyExact(css, '.search-picker__trigger');
    expect(trigger).toBeTruthy();
    expect(trigger).toMatch(/max-width:\s*160px/);

    const value = cssRuleBodyExact(css, '.search-picker__value');
    expect(value).toBeTruthy();
    expect(value).toMatch(/text-overflow:\s*ellipsis/);
  });

  it('原生 select 的样式规则随控件退役（不留死规则）', () => {
    const css = readStripped(PROJECTS_CSS);
    expect(css).not.toMatch(/\.off-filters select\b/);
    expect(css).not.toMatch(/\.off-filters label\b/);
    expect(css).toMatch(/\.off-filters__band\b/);
  });
});
