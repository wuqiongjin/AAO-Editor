// issue 268：工具轨 tooltip 触发与工具切换失效规则的静态锁。
// jsdom 不计算 :focus-visible / :hover 与层叠，这里只锁生产 CSS 的结构契约；
// 真实模态切换与 Tab 顺序由人工页面验收兜底。
import { describe, expect, it } from 'vitest';
import { readStripped } from '@/tests/support/source';

const css = () => readStripped('src/pages/workspace/WorkspaceToolRail.css');

describe('issue 268 · 工具轨 tooltip 触发', () => {
  it('hover 与键盘 focus-visible 两条触发与焦点环仍在，且用 :where() 归零特异性', () => {
    const src = css();
    expect(src).toMatch(/:where\(\.wtr__btn:hover\) \.wtr__tip\s*,/);
    const focusRule = src.match(/:where\(\.wtr__btn:focus-visible\) \.wtr__tip\s*\{([^}]*)\}/);
    expect(focusRule?.[1]).toMatch(/opacity\s*:\s*1/);
    expect(src).toMatch(/\.wtr__btn:focus-visible\s*\{[^}]*outline\s*:\s*2px solid var\(--focus-ring\)/);
  });

  it('压制规则按 is-tip-suppressed 失效旧按钮，不全局隐藏、不加激活态门控', () => {
    const src = css();
    const suppression = src.match(/\.wtr__btn\.is-tip-suppressed \.wtr__tip\s*\{([^}]*)\}/);
    expect(suppression?.[1]).toMatch(/opacity\s*:\s*0/);
    expect(src).not.toMatch(/is-pointer-focused/);
    expect(src).not.toMatch(/\.wtr__btn\.is-active[^{}]*\.wtr__tip/);
    // 除基础隐藏规则 `.wtr__tip { opacity: 0 }` 外，任何带 opacity:0 的 tooltip 规则都必须带失效类
    const hiding = [...src.matchAll(/([^{}]+\.wtr__tip[^{}]*)\{([^}]*)\}/g)]
      .filter((m) => /(?:^|[^\d.])opacity\s*:\s*0(?![\d.])/.test(m[2]));
    expect(hiding.length).toBeGreaterThan(0);
    expect(hiding.every((m) => m[1].trim() === '.wtr__tip' || m[1].includes('.is-tip-suppressed'))).toBe(true);
  });
});
