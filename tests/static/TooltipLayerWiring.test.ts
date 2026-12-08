// 票 291 接线锁：jsdom 能测行为，但「全仓只挂一次」「气泡不用 backdrop-filter」
// 「HelpHint 双弹 opt-out」属于装配 / 样式结构事实，用静态源码断言看守。
import { describe, expect, it } from 'vitest';
import { cssRuleBody, cssRuleBodyExact, readStripped } from '@/tests/support/source';

describe('票 291 · 原生 title 接管接线', () => {
  it('App.tsx 只在 Root 里挂一次 TooltipLayer（与 ThemeSync 同级）', () => {
    const src = readStripped('src/App.tsx');
    expect([...src.matchAll(/<TooltipLayer\b/g)]).toHaveLength(1);
    const root = src.slice(src.indexOf('function Root'));
    expect(root).toContain('<TooltipLayer');
    expect(root.indexOf('<ThemeSync')).toBeLessThan(root.indexOf('<TooltipLayer'));
    expect(root.indexOf('<TooltipLayer')).toBeLessThan(root.indexOf('<ToastHost'));
  });

  it('接管层监听四类委托事件，且延迟是 300ms', () => {
    const src = readStripped('src/ui/TooltipLayer.tsx');
    for (const event of ['pointerover', 'pointerout', 'focusin', 'focusout']) {
      expect(src).toContain(`addEventListener('${event}'`);
    }
    expect(src).toMatch(/SHOW_DELAY_MS\s*=\s*300/);
    expect(src).toContain("data-tooltip') === 'off'");
  });

  it('气泡用 fixed + portal 层 z-index，且不使用 backdrop-filter', () => {
    const css = readStripped('src/ui/ui.css');
    const portal = cssRuleBody(css, '.ui-tooltip-portal');
    expect(portal).toBeDefined();
    expect(portal).toMatch(/position:\s*fixed/);
    expect(portal).toMatch(/z-index:\s*var\(--z-popover\)/);
    expect(portal).not.toMatch(/backdrop-filter/);

    const tooltipRules = [...css.matchAll(/\.ui-tooltip[^{}]*\{[^}]*\}/g)];
    expect(tooltipRules.length).toBeGreaterThan(0);
    expect(tooltipRules.some((m) => m[0].includes('backdrop-filter'))).toBe(false);
  });

  it('HelpHint 触发钮带 data-tooltip="off"，气泡复用 .ui-tooltip', () => {
    const src = readStripped('src/ui/HelpHint.tsx');
    expect(src).toMatch(/data-tooltip="off"/);
    expect(src).toMatch(/dialog-field__popover[^`]*ui-tooltip/);
  });

  it('工程信息弹窗里手写的同类「?」钮也 opt-out 并复用 .ui-tooltip', () => {
    const src = readStripped('src/pages/projects/components/ProjectDialogs.tsx');
    expect(src).toMatch(/data-tooltip="off"/);
    expect(src).toMatch(/dialog-field__popover ui-tooltip/);
  });

  it('工具轨提示对齐公共 token（shadow-lg / 12px 字 / 1px 边框）', () => {
    const css = readStripped('src/pages/workspace/WorkspaceToolRail.css');
    const body = cssRuleBodyExact(css, '.wtr__tip');
    expect(body).toBeDefined();
    expect(body).toMatch(/box-shadow:\s*var\(--shadow-lg\)/);
    expect(body).toMatch(/font-size:\s*var\(--text-xs\)/);
    expect(body).toMatch(/border:\s*1px solid var\(--border\)/);
  });
});
