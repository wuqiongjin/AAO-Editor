// 谱面代码弹窗的响应性接线（issue 102）。
// 组件没有 DOM 测试基建（tests/README.md「环境」），这三件事又恰恰是**接线事实**
// ——「在哪里做」比「做出什么值」更值得锁，故走静态源码断言。
import { describe, it, expect } from 'vitest';
import { readSource, stripComments } from '@/tests/support/source';

const REL = 'src/chart/components/code-editor/ChartCodeEditorModal.tsx';
const src = readSource(REL);
const code = stripComments(src);

describe('谱面代码弹窗 · 打开两段式（不得同步跑全量序列化）', () => {
  it('不再在挂载 / 换档的同步路径上直接序列化 + stringify', () => {
    // 修复前：`resetDraft(currentViewText())` 就写在 target 的 effect 里，
    // 意味着 O(n) 遍历 + beat 排序 + JSON.stringify 全在弹窗首帧之前跑完。
    expect(code).not.toMatch(/resetDraft\(\s*currentViewText\(\)\s*\)/);
  });

  it('文本填充走空闲调度 + startTransition（先出空壳，再填空）', () => {
    // 空闲调度从 IdleSchedule 模块取（真单测覆盖），组件只负责把任务排进去
    expect(code).toMatch(/import\s*\{\s*scheduleIdle\s*\}\s*from\s*'\.\.\/\.\.\/editing\/IdleSchedule'/);
    expect(code).toMatch(/idleCancelRef\.current\s*=\s*scheduleIdle\(/);
    expect(code).toMatch(/startTransition\(\(\)\s*=>\s*\{\s*\n\s*resetDraft\(/);
    // 空壳状态真正被用在三处：占位符 / 只读 / 禁用应用（readOnly 同步尊重只读谱锁）
    expect(code).toMatch(/setGenerating\(true\)/);
    expect(code).toMatch(/readOnly=\{generating \|\| Boolean\(readOnly\)\}/);
    expect(code).toMatch(/placeholder=\{generating \? t\('chartCode\.generating'\)/);
    expect(code).toMatch(/disabled=\{!report\.ok \|\| generating\}/);
    // 挂了取消：target 变化 / 卸载时不留下"回头覆盖新视图"的任务
    expect(code).toMatch(/idleCancelRef\.current\?\.\(\)/);
    // 265：播放态下通过 requestAnimationFrame 错开开窗首帧与大文本填充
    expect(code).toMatch(/isPlayingRef\.current[\s\S]*requestAnimationFrame\(/);
  });

  it('完整视图显示走投影文本入口（每条音符一行 = 排版成本的主导项；弹窗不再自己拼序列化）', () => {
    // 4 空格缩进下 5000 音符 = 49,507 行；每条一行 = 5,003 行（首次布局 289ms → 30ms）
    expect(code).toMatch(/chartCodeProjectionText\(/);
    // 05 收口：序列化只有 ChartConverter 这一个口，弹窗里不再有第二份组合
    expect(code).not.toMatch(/convertNotesToChartCode\(/);
    expect(code).not.toMatch(/chartCodeToCompactJSON\(/);
    // 弹窗内不许再出现缩进序列化（另存为也已统一成这份紧凑文本，issue 102 覆盖 issue 118 口径）
    expect(code).not.toMatch(/null,\s*4/);
  });

  it('CodeMirror 6 内核按需懒加载不进主工作台首屏，且编辑器走非受控引用（每敲一字不重渲染整窗）', () => {
    expect(code).toMatch(/lazy\(\(\)\s*=>\s*import\('\.\/CodeMirrorBox'\)\)/);
    expect(code).not.toMatch(/from\s+['"]@codemirror\//);
    expect(code).toMatch(/draftTextRef\.current/);
    expect(code).toMatch(/editorRef\.current\.setText\(/);
  });
});

describe('谱面代码弹窗 · 输入校验走非对称防抖（打字停手后）', () => {
  it('handleCodeChange 不再同步调用 runDiagnostics / diagnoseChartCodeText', () => {
    const from = code.indexOf('const handleCodeChange');
    const to = code.indexOf('const handleCursorChange');
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    const handler = code.slice(from, to);
    expect(handler).not.toMatch(/\n\s*(runDiagnostics|diagnoseChartCodeText)\(/);
    expect(handler).toMatch(/scheduler\.schedule\(\(\)\s*=>\s*runDiagnostics\(/);
  });

  it('防抖窗口用一个具名常量表达（200ms 短防抖基线）', () => {
    expect(code).toMatch(/VALIDATE_DEBOUNCE_MS\s*=\s*SHORT_VALIDATE_DEBOUNCE_MS/);
  });

  it('「应用」即时结算：取消定时器并同步 flushNow', () => {
    const from = code.indexOf('const handleApply');
    const to = code.indexOf('const handleReset');
    expect(to).toBeGreaterThan(from);
    const apply = code.slice(from, to);
    expect(apply).toMatch(/scheduler\.flushNow\(\(\)\s*=>\s*runDiagnostics\(currentText\)\)/);
  });
});

describe('谱面代码弹窗 · 滚动条唯一性与自然断行护栏（issue 296）', () => {
  const modalCss = stripComments(readSource('src/chart/components/code-editor/ChartCodeEditorModal.css'));

  it('自动换行态彻底隐藏原生滚动条（同时写 scrollbar-width: none 与 scrollbar-color: auto 防 Chromium 121+ 双滚动条）', () => {
    const wrapRule = modalCss.match(/\.chart-code-modal__cm-host\[data-word-wrap="true"\]\s+\.cm-scroller\s*\{([^}]*)\}/);
    expect(wrapRule).not.toBeNull();
    expect(wrapRule![1]).toMatch(/scrollbar-width:\s*none/);
    expect(wrapRule![1]).toMatch(/scrollbar-color:\s*auto/);
    expect(modalCss).toMatch(/\.chart-code-modal__cm-host\[data-word-wrap="true"\]\s+\.cm-scroller::-webkit-scrollbar\s*\{[^}]*display:\s*none/);
  });

  it('不对 .cm-lineWrapping 强加 word-break: break-all，保持自然词/标点断点换行', () => {
    expect(modalCss).not.toMatch(/word-break:\s*break-all/);
  });

  it('切换自动换行时携带 scrollSnapshot 锚定当前阅读行，防止关换行时弹回顶部；保持只读 Tab/Paste 守卫与按需引用', () => {
    const cmBox = stripComments(readSource('src/chart/components/code-editor/CodeMirrorBox.tsx'));
    expect(cmBox).toMatch(/view\.scrollSnapshot\(\)/);
    expect(cmBox).toMatch(/comp\.wrap\.reconfigure\([\s\S]*snapshot/);
    expect(cmBox).not.toMatch(/@codemirror\/lang-json/);
    expect(cmBox).toMatch(/if \(view\.state\.readOnly\) return false/);
  });
});

describe('谱面代码弹窗 · 语法着色基础色（issue 297 全灰回退）', () => {
  const modalCss = stripComments(readSource('src/chart/components/code-editor/ChartCodeEditorModal.css'));
  const cmBox = stripComments(readSource('src/chart/components/code-editor/CodeMirrorBox.tsx'));

  it('不给 .cm-line 统一设置 color：窗口未覆盖时必须保持 var(--text)，不得整屏回退成标点冷灰', () => {
    // 修复前：`[data-syntax-highlight="true"] .cm-line { color: var(--syntax-punct); }`
    // 一旦可视窗口未覆盖（首帧 / 大文档滚动），所有未着色正文都会被压成冷灰。
    expect(modalCss).not.toMatch(/\.cm-line\s*\{[^}]*\bcolor\s*:/);
    expect(modalCss).not.toMatch(/--syntax-punct/);
  });

  it('key/string/number/bool 四类令牌样式仍在，标点不再产出独立 span（走正文色）', () => {
    for (const cls of ['key', 'string', 'number', 'bool']) {
      expect(modalCss).toMatch(new RegExp(`\\.cm-syntax-${cls}\\s*\\{`));
    }
    expect(modalCss).not.toMatch(/\.cm-syntax-punct\s*\{/);
    expect(cmBox).not.toMatch(/cm-syntax-punct/);
  });
});
