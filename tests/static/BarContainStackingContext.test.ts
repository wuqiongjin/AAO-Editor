// basic-editor 258：含 contain: layout / content 的栏位宿主层叠上下文静态锁。
//
// 为什么在 static/ 而非 dom/：jsdom 无真实 CSS 层叠排版引擎，无法验证 contain: layout
// 建起的隐式层叠上下文是否被相邻粘性画布 / 加载遮罩压住（Playwright 命中探针另在
// scripts/verify/smoke-workspace-playback.mjs 兜底）。这里锁住生产样式的层叠契约，防止回退。
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cssRuleBodyExact, readStripped, repoRoot, sourceFiles } from '@/tests/support/source';

interface CssRule {
  file: string;
  selector: string;
  body: string;
}

/** 提取 CSS 文件内所有叶子声明块（自动展开 @media 等嵌套块，忽略 @keyframes 帧） */
function extractLeafCssRules(rel: string): CssRule[] {
  const src = readStripped(rel);
  const rules: CssRule[] = [];
  let i = 0;

  const walk = (inKeyframes: boolean) => {
    while (i < src.length) {
      while (i < src.length && /\s/.test(src[i])) i++;
      if (i >= src.length) return;
      if (src[i] === '}') {
        i++;
        return;
      }
      const brace = src.indexOf('{', i);
      const endBrace = src.indexOf('}', i);
      if (brace === -1 || (endBrace !== -1 && endBrace < brace)) {
        i = endBrace === -1 ? src.length : endBrace + 1;
        return;
      }
      const header = src.slice(i, brace).trim();
      i = brace + 1;
      if (header.startsWith('@')) {
        const nextKeyframes = inKeyframes || /^@(?:-webkit-)?keyframes\b/i.test(header);
        walk(nextKeyframes);
      } else {
        let depth = 1;
        const bodyStart = i;
        while (i < src.length && depth > 0) {
          if (src[i] === '{') depth++;
          else if (src[i] === '}') depth--;
          i++;
        }
        if (!inKeyframes) {
          const body = src.slice(bodyStart, i - 1);
          for (const sel of header.split(',')) {
            const trimmed = sel.trim();
            if (trimmed) rules.push({ file: rel, selector: trimmed, body });
          }
        }
      }
    }
  };

  walk(false);
  return rules;
}

/** 从 tokens.css 提取全站 --z-* 层级常量，支持校验 var(--z-*) 引用 */
function readZIndexTokens(): Map<string, number> {
  const tokensCss = readStripped('src/app/styles/tokens.css');
  const map = new Map<string, number>();
  for (const m of tokensCss.matchAll(/(--z-[\w-]+)\s*:\s*(-?\d+)/g)) {
    map.set(m[1], Number(m[2]));
  }
  return map;
}

function parsePositionAndZ(
  body: string,
  zTokens: Map<string, number>,
): { positioned: boolean; zIndex: number | null } {
  const posMatch = body.match(/\bposition\s*:\s*([^;!]+)/i);
  const posVal = posMatch?.[1]?.trim().toLowerCase() ?? '';
  const positioned =
    posVal === 'relative' || posVal === 'absolute' || posVal === 'fixed' || posVal === 'sticky';

  let zIndex: number | null = null;
  const intMatch = body.match(/\bz-index\s*:\s*(-?\d+)/i);
  if (intMatch) {
    zIndex = Number(intMatch[1]);
  } else {
    const varMatch = body.match(/\bz-index\s*:\s*var\(\s*(--z-[\w-]+)/i);
    if (varMatch && zTokens.has(varMatch[1])) {
      zIndex = zTokens.get(varMatch[1])!;
    }
  }
  return { positioned, zIndex };
}

/** 判断同一目标宿主的全部匹配规则（允许 position 与 z-index 分写在不同规则块）是否构成高于 minZ 的层叠上下文 */
function hasValidStacking(
  matchingRules: CssRule[],
  minZ: number,
  zTokens: Map<string, number>,
): boolean {
  let hasPosition = false;
  let maxZ: number | null = null;
  for (const rule of matchingRules) {
    const parsed = parsePositionAndZ(rule.body, zTokens);
    if (parsed.positioned) hasPosition = true;
    if (parsed.zIndex !== null) {
      maxZ = maxZ === null ? parsed.zIndex : Math.max(maxZ, parsed.zIndex);
    }
  }
  return hasPosition && maxZ !== null && maxZ > minZ;
}

describe('basic-editor 258 · 含 contain 栏位宿主的层叠上下文静态锁', () => {
  const zTokens = readZIndexTokens();
  const wsCss = readStripped('src/pages/workspace/WorkspacePage.css');
  const playBarCss = readStripped('src/playback/PlayBar.css');

  it('工作台底栏 .ws-canvas-col > .play-bar--workspace 对齐顶栏，显式声明 position 与高于画布粘性层（1）的 z-index', () => {
    const topbarBody = cssRuleBodyExact(wsCss, '.ws-canvas-col > .ws-topbar') ?? '';
    const topbar = parsePositionAndZ(topbarBody, zTokens);
    expect(topbar.positioned).toBe(true);
    expect(topbar.zIndex).toBe(25);

    const playbarBody = cssRuleBodyExact(wsCss, '.ws-canvas-col > .play-bar--workspace') ?? '';
    const playbar = parsePositionAndZ(playbarBody, zTokens);
    expect(playbar.positioned, '.ws-canvas-col > .play-bar--workspace 必须显式声明非 static position').toBe(true);
    expect(playbar.zIndex, '.ws-canvas-col > .play-bar--workspace 的 z-index 必须高于画布粘性层（1）').toBeGreaterThan(1);
    expect(playbar.zIndex).toBeLessThan(zTokens.get('--z-overlay') ?? 100);
  });

  it('动态预览底栏 .play-bar--preview 显式声明 position 与高于 .pv-field__pending（z-index: 1）的层级', () => {
    const body = cssRuleBodyExact(playBarCss, '.play-bar--preview') ?? '';
    const stack = parsePositionAndZ(body, zTokens);
    expect(stack.positioned, '.play-bar--preview 必须显式声明非 static position').toBe(true);
    expect(stack.zIndex, '.play-bar--preview 的 z-index 必须高于加载遮罩（1）').toBeGreaterThan(1);
  });

  it('通用扫描：工作台/预览/回放栏位凡启用 contain: layout / content，承载弹层的宿主必须显式声明 position 与高于相邻层（>1）的 z-index', () => {
    const cssFiles = [
      ...sourceFiles(join(repoRoot, 'src/pages/workspace'), /\.css$/),
      ...sourceFiles(join(repoRoot, 'src/pages/preview'), /\.css$/),
      ...sourceFiles(join(repoRoot, 'src/playback'), /\.css$/),
    ];
    const allRules = cssFiles.flatMap(extractLeafCssRules);

    // 不承载外翻绝对定位弹层的内部原子节点或整页级根容器白名单
    const nonPopoverContainAllowlist = new Set([
      '.play-bar__time',
      '.play-bar__seek',
      '.play-bar__seek-track',
      '.preview-page',
      '.preview-stage:fullscreen',
    ]);

    const containRules = allRules.filter((r) =>
      /\bcontain\s*:[^;]*\b(?:layout|content|strict)\b/i.test(r.body),
    );
    expect(containRules.length).toBeGreaterThan(0);

    for (const rule of containRules) {
      if (nonPopoverContainAllowlist.has(rule.selector)) continue;

      if (rule.selector.startsWith('.') && !rule.selector.includes(' ')) {
        // 若基础类（如 .play-bar）存在修饰变体（如 .play-bar--workspace / .play-bar--preview），按变体类名逐个校验
        const escBase = rule.selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const variantRe = new RegExp(`(?:^|[\\s>])(${escBase}--[\\w-]+)$`);
        const variantClasses = new Set<string>();
        for (const r of allRules) {
          const m = r.selector.match(variantRe);
          if (m) variantClasses.add(m[1]);
        }
        if (variantClasses.size > 0) {
          for (const variantClass of variantClasses) {
            const matching = allRules.filter(
              (r) =>
                r.selector === variantClass ||
                r.selector.endsWith(`> ${variantClass}`) ||
                r.selector.endsWith(` ${variantClass}`),
            );
            expect(
              hasValidStacking(matching, 1, zTokens),
              `${variantClass} 继承了 ${rule.selector} 的 contain: layout/content，必须显式声明 position 与 z-index > 1`,
            ).toBe(true);
          }
          continue;
        }
      }

      const matching = allRules.filter(
        (r) =>
          r.selector === rule.selector ||
          r.selector.endsWith(`> ${rule.selector}`) ||
          r.selector.endsWith(` ${rule.selector}`),
      );
      expect(
        hasValidStacking(matching, 1, zTokens),
        `${rule.file} 中的 ${rule.selector} 声明了 contain: layout/content，必须显式声明 position 与 z-index > 1`,
      ).toBe(true);
    }
  });
});
