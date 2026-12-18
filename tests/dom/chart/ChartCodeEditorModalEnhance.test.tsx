// @vitest-environment jsdom
// issue 297 锁测：查找替换浮窗（含只读/999+ 限流/全替保持态）、三层 Esc 栈序、视口 JSON 着色、行内渐变波浪线与设置面板持久化
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, within } from '@testing-library/react';
import { EditorState } from '@codemirror/state';
import { SearchQuery } from '@codemirror/search';
import { EditorView } from '@codemirror/view';
import { ConfigProvider } from '@/src/app/providers/ConfigProvider';
import { PlaybackProvider } from '@/src/app/providers/PlaybackProvider';
import { UIProvider } from '@/src/app/providers/UIProvider';
import { EditingProvider } from '@/src/app/providers/EditingProvider';
import { useEditing } from '@/src/app/ProviderTree';
import { ChartCodeEditorProvider, useChartCodeEditor } from '@/src/chart/components/code-editor/ChartCodeEditorProvider';
import { clampSquiggleRange, countSearchMatches } from '@/src/chart/components/code-editor/CodeMirrorBox';
import type { Diagnostic } from '@/src/chart/diagnostics/types';
import ToastHost from '@/src/ui/Toast';
import { renderWithProviders } from '@/tests/support/providers';
import { stubPageShellEnv } from '@/tests/support/domEnv';
import { SETTINGS_KEY, seedZhSettings } from '@/tests/support/storage';
import type { ChartNote } from '@/src/chart/types';

stubPageShellEnv();

function setupModal(initialNotes: ChartNote[], modalProps: { readOnly?: boolean; onReadonlyReject?: () => void } = {}) {
  let editing!: ReturnType<typeof useEditing>;
  let codeEditor!: ReturnType<typeof useChartCodeEditor>;

  function Harness() {
    editing = useEditing();
    codeEditor = useChartCodeEditor();
    return null;
  }

  renderWithProviders(
    <ConfigProvider>
      <PlaybackProvider>
        <UIProvider>
          <EditingProvider>
            <ChartCodeEditorProvider
              projectId="p-297"
              readOnly={modalProps.readOnly}
              onReadonlyReject={modalProps.onReadonlyReject}
            >
              <Harness />
              <ToastHost />
            </ChartCodeEditorProvider>
          </EditingProvider>
        </UIProvider>
      </PlaybackProvider>
    </ConfigProvider>,
  );

  act(() => {
    editing.setNotes(initialNotes);
  });

  return {
    get editing() {
      return editing;
    },
    get codeEditor() {
      return codeEditor;
    },
  };
}

async function openModalAndWaitReady(
  harness: ReturnType<typeof setupModal>,
  openFn: () => void = () => harness.codeEditor.openChartCode(),
) {
  act(() => {
    openFn();
  });
  await vi.waitFor(() => {
    expect(screen.getByRole('button', { name: '复制' })).toBeEnabled();
    expect(screen.queryByText('校验中…')).toBeNull();
    const hostEl = screen.getByTestId('chart-code-cm-host');
    const editorEl = hostEl.querySelector('.cm-editor') as HTMLElement | null;
    expect(editorEl).not.toBeNull();
    expect(EditorView.findFromDOM(editorEl!)).not.toBeNull();
  });
  const host = screen.getByTestId('chart-code-cm-host');
  const cmDom = host.querySelector('.cm-editor') as HTMLElement;
  const view = EditorView.findFromDOM(cmDom)!;
  return { host, cmDom, view };
}

function makeDiag(overrides: Partial<Diagnostic> = {}): Diagnostic {
  return {
    id: 'd1',
    severity: 'warning',
    ruleId: 'test',
    message: '测试诊断',
    range: { start: 0, end: 10, line: 1, col: 1 },
    displayMeta: { beatLabel: '1', subject: '单键音符', field: 'lane' },
    ...overrides,
  };
}

describe('issue 297 · 纯逻辑边界单元测试（计数限流与波浪区间钳制）', () => {
  it('countSearchMatches 在超过 1000 处匹配时立即熔断并标记 capped=true', () => {
    const doc = Array.from({ length: 1050 }, (_, i) => `{"beat":${i},"lane":1}`).join('\n');
    const state = EditorState.create({ doc });
    const q = new SearchQuery({ search: 'lane' });
    const res = countSearchMatches(state, q);
    expect(res.capped).toBe(true);
    expect(res.total).toBe(1000);
  });

  it('clampSquiggleRange 越界钳制与超长无字段整条诊断裁剪为前 40 字符', () => {
    const longDiag = makeDiag({
      range: { start: 5, end: 250, line: 1, col: 6 },
      displayMeta: { beatLabel: '1', subject: '滑条', field: null },
    });
    expect(clampSquiggleRange(longDiag, 300)).toEqual({ from: 5, to: 45 });

    const fieldDiag = makeDiag({
      range: { start: 10, end: 500, line: 1, col: 11 },
      displayMeta: { beatLabel: '1', subject: '滑条', field: 'connections' },
    });
    expect(clampSquiggleRange(fieldDiag, 200)).toEqual({ from: 10, to: 200 });
    expect(clampSquiggleRange(fieldDiag, 0)).toBeNull();
  });
});

describe('issue 297 · 查找替换、只读保护、Esc 栈序、着色与波浪设置交互', () => {
  beforeEach(() => {
    window.localStorage.clear();
    seedZhSettings();
    if (!Range.prototype.getClientRects) {
      Range.prototype.getClientRects = (() => ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      })) as unknown as typeof Range.prototype.getClientRects;
    }
    if (!Range.prototype.getBoundingClientRect) {
      Range.prototype.getBoundingClientRect = (() => ({
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
        toJSON: () => {},
      })) as unknown as typeof Range.prototype.getBoundingClientRect;
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('Ctrl+F 弹出折叠查找栏；全部替换后替换框不折叠、文本不清空（即使触发诊断变动）', async () => {
    const h = setupModal([
      { type: 'BPM', beat: 0, bpm: 160 },
      { type: 'Single', beat: 1, lane: 2 },
      { type: 'Single', beat: 2, lane: 2 },
    ]);
    const { cmDom, view } = await openModalAndWaitReady(h);

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const panel = cmDom.querySelector('.cm-search-panel') as HTMLElement;
    expect(panel).not.toBeNull();

    // 默认折叠替换行
    const foldBtn = within(panel).getByRole('button', { name: '展开或收起替换' });
    expect(foldBtn).toHaveAttribute('aria-expanded', 'false');
    const findInput = within(panel).getByLabelText('查找文本') as HTMLInputElement;
    const replaceInput = within(panel).getByLabelText('替换为') as HTMLInputElement;

    // 输入匹配 "lane":2,"type"（替换成 "lane":2.5,"type" 后原串清零，避免子串前缀干扰）
    fireEvent.input(findInput, { target: { value: '"lane":2,"type"' } });
    await vi.waitFor(() => {
      expect(panel.querySelector('.cm-search-panel__count')).toHaveTextContent('2');
    });

    // 点折叠钮展开替换行，输入替换文本后点「全部」
    fireEvent.click(foldBtn);
    expect(foldBtn).toHaveAttribute('aria-expanded', 'true');
    fireEvent.input(replaceInput, { target: { value: '"lane":2.5,"type"' } });

    const allBtn = within(panel).getByRole('button', { name: '全部' });
    fireEvent.click(allBtn);

    expect(view.state.doc.toString()).toContain('"lane":2.5,"type"');
    // 等待诊断防抖落地后，面板与替换框仍保持展开且文本不被清空
    await vi.waitFor(() => {
      expect(screen.getByRole('button', { name: /2 处警告/ })).toBeInTheDocument();
    });
    expect(cmDom.querySelector('.cm-search-panel')).not.toBeNull();
    expect(foldBtn).toHaveAttribute('aria-expanded', 'true');
    expect(replaceInput.value).toBe('"lane":2.5,"type"');
    expect(panel.querySelector('.cm-search-panel__count')).toHaveTextContent('0/0');

    // 验证正则开关 (.*) 可正常开启并匹配
    const regexpBtn = within(panel).getByRole('button', { name: '正则表达式' });
    fireEvent.click(regexpBtn);
    expect(regexpBtn).toHaveAttribute('aria-pressed', 'true');
    fireEvent.input(findInput, { target: { value: '"lane":\\d+\\.\\d+' } });
    await vi.waitFor(() => {
      expect(panel.querySelector('.cm-search-panel__count')).toHaveTextContent('2');
    });
  });

  it('只读谱真锁定：Ctrl+F 正常查找但无替换能力，重置禁用且 Tab/Paste 不修改文本', async () => {
    const h = setupModal(
      [
        { type: 'BPM', beat: 0, bpm: 160 },
        { type: 'Single', beat: 1, lane: 3 },
      ],
      { readOnly: true },
    );
    const { cmDom, view } = await openModalAndWaitReady(h);

    expect(cmDom.querySelector('.cm-content')).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('button', { name: '重置' })).toBeDisabled();

    // Tab 与 Paste 不得在只读文本里修改内容
    const before = view.state.doc.toString();
    fireEvent.keyDown(cmDom.querySelector('.cm-content')!, { key: 'Tab' });
    fireEvent.paste(cmDom.querySelector('.cm-content')!, {
      clipboardData: { getData: () => '{"type":"Single","beat":9,"lane":1}' },
    });
    expect(view.state.doc.toString()).toBe(before);

    // 全局 Ctrl+H 在只读谱下只开查找框、不展示替换行
    fireEvent.keyDown(window, { key: 'h', ctrlKey: true });
    const panel = cmDom.querySelector('.cm-search-panel') as HTMLElement;
    expect(panel).not.toBeNull();
    expect(within(panel).getByText('只读')).toBeInTheDocument();
    expect(within(panel).queryByLabelText('替换为')).toBeNull();

    const findInput = within(panel).getByLabelText('查找文本') as HTMLInputElement;
    fireEvent.input(findInput, { target: { value: '160' } });
    fireEvent.keyDown(findInput, { key: 'Enter' });
    expect(panel.querySelector('.cm-search-panel__count')).toHaveTextContent('1/1');
  });

  it('三层 Esc 栈序与浮层/查找栏互斥：浮层 → 查找栏（含焦点在编辑器内）→ 主弹窗', async () => {
    const h = setupModal([
      { type: 'BPM', beat: 0, bpm: 160 },
      { type: 'Single', beat: 1, lane: 2 },
    ]);
    const { cmDom } = await openModalAndWaitReady(h);

    // 打开设置浮层后按 Ctrl+F：互斥收起设置并打开查找
    fireEvent.click(screen.getByRole('button', { name: '编辑器设置' }));
    const settingsPopover = document.getElementById('chart-code-settings-popover')!;
    expect(settingsPopover).toHaveClass('is-open');

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    expect(settingsPopover).not.toHaveClass('is-open');
    expect(cmDom.querySelector('.cm-search-panel')).not.toBeNull();

    // 焦点在 .cm-content 上时按 Esc：应先关闭查找栏，主弹窗仍保持打开
    const cmContent = cmDom.querySelector('.cm-content') as HTMLElement;
    cmContent.focus();
    fireEvent.keyDown(cmContent, { key: 'Escape', bubbles: true });
    expect(cmDom.querySelector('.cm-search-panel')).toBeNull();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // 焦点在查找输入框本身时按 Esc：同样先关查找栏不关主弹窗，且将焦点还回编辑区
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const searchPanel = cmDom.querySelector('.cm-search-panel') as HTMLElement;
    expect(searchPanel).not.toBeNull();
    const findInput = within(searchPanel).getByLabelText('查找文本') as HTMLInputElement;
    findInput.focus();
    fireEvent.keyDown(findInput, { key: 'Escape', bubbles: true });
    expect(cmDom.querySelector('.cm-search-panel')).toBeNull();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // 再次无浮层无查找按 Esc → 关闭主弹窗
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('视口 JSON 着色与代码区标错（关闭 / 仅标出 / 标出+浮窗）即时切换、持久化并跟随诊断更新', async () => {
    const h = setupModal([
      { type: 'BPM', beat: 0, bpm: 160 },
      { type: 'Single', beat: 1, lane: 2.5 },
    ]);
    const { host, cmDom, view } = await openModalAndWaitReady(h);

    // 等首轮开窗校验（200ms）及 CM6 诊断 effect 落地后再断言波浪线
    await vi.waitFor(() => {
      expect(screen.getByRole('button', { name: /1 处警告/ })).toBeInTheDocument();
      expect(cmDom.querySelector('.cm-diag-squiggle--warning')).not.toBeNull();
    }, { timeout: 3000 });

    // 默认开启着色与标错 → 标点继承底色不建 span，键/值令牌与警告波浪线正常存在
    expect(host).toHaveAttribute('data-syntax-highlight', 'true');
    expect(cmDom.querySelector('.cm-syntax-punct')).toBeNull();
    expect(cmDom.querySelector('.cm-syntax-key')).not.toBeNull();
    expect(cmDom.querySelector('.cm-syntax-number')).not.toBeNull();

    // 验证同区间 error 覆盖 warning 波浪线渲染
    act(() => {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: '[\n{"beat":0,"bpm":160,"type":"BPM"},\n{"beat":1,"lane":2,"direction":"Left","width":0,"type":"Directional"}\n]',
        },
      });
    });
    await vi.waitFor(() => {
      expect(screen.getByRole('button', { name: /1 处错误/ })).toBeInTheDocument();
      expect(cmDom.querySelector('.cm-diag-squiggle--error')).not.toBeNull();
    }, { timeout: 3000 });
    act(() => {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: '[\n{"beat":0,"bpm":160,"type":"BPM"},\n{"beat":1,"lane":2.5,"type":"Single"}\n]',
        },
      });
    });
    await vi.waitFor(() => {
      expect(screen.getByRole('button', { name: /1 处警告/ })).toBeInTheDocument();
      expect(cmDom.querySelector('.cm-diag-squiggle--warning')).not.toBeNull();
    }, { timeout: 3000 });

    // 展开设置面板（SegmentedControl 随展开按需挂载）
    fireEvent.click(screen.getByRole('button', { name: '编辑器设置' }));
    const settingsPopover = document.getElementById('chart-code-settings-popover')!;
    expect(within(settingsPopover).getByRole('radio', { name: '中' })).toBeInTheDocument();
    expect(within(settingsPopover).getByRole('radio', { name: '标出+浮窗' })).toHaveAttribute('aria-checked', 'true');

    // 关闭「代码着色」
    const syntaxSwitch = within(settingsPopover).getByRole('switch', { name: '代码着色' });
    fireEvent.click(syntaxSwitch);
    expect(syntaxSwitch).toHaveAttribute('aria-checked', 'false');
    expect(host).toHaveAttribute('data-syntax-highlight', 'false');
    expect(cmDom.querySelector('.cm-syntax-key')).toBeNull();

    // 切换「代码区标错」到「关闭」→ 波浪线消失，再切「仅标出」→ 恢复
    fireEvent.click(within(settingsPopover).getByRole('radio', { name: '关闭' }));
    expect(cmDom.querySelector('.cm-diag-squiggle--warning')).toBeNull();

    fireEvent.click(within(settingsPopover).getByRole('radio', { name: '仅标出' }));
    expect(cmDom.querySelector('.cm-diag-squiggle--warning')).not.toBeNull();

    const stored = JSON.parse(localStorage.getItem(SETTINGS_KEY)!) as {
      codeEditor: { syntaxHighlight: boolean; inlineDiagnostics: string };
    };
    expect(stored.codeEditor.syntaxHighlight).toBe(false);
    expect(stored.codeEditor.inlineDiagnostics).toBe('mark');

    // 修复文本内警告后波浪线消失
    act(() => {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: '[\n{"beat":0,"bpm":160,"type":"BPM"},\n{"beat":1,"lane":2,"type":"Single"}\n]',
        },
      });
    });
    await vi.waitFor(() => {
      expect(screen.getByRole('button', { name: '校验通过（点击查看）' })).toBeInTheDocument();
      expect(cmDom.querySelector('.cm-diag-squiggle--warning')).toBeNull();
    }, { timeout: 3000 });
  });

  it('单行超长滑条着色截断上限与 CursorPosReadout 独立更新不丢行列读数', async () => {
    const megaConns = Array.from({ length: 1200 }, (_, i) => ({
      beat: Number((1 + i * 0.125).toFixed(3)),
      lane: i % 7,
      ...(i > 0 && i < 1199 ? { hidden: true } : {}),
    }));
    const h = setupModal([
      { type: 'BPM', beat: 0, bpm: 160 },
      { type: 'Slide', connections: megaConns } as unknown as ChartNote,
    ]);
    const { cmDom, view } = await openModalAndWaitReady(h);

    // 即便单行超过 50,000 字符，语法高亮节点数量也必须受视口窗口上限约束（不得全行物化数千 <span>）
    const tokenCount = cmDom.querySelectorAll('.cm-syntax-key, .cm-syntax-string, .cm-syntax-number, .cm-syntax-bool').length;
    expect(tokenCount).toBeGreaterThan(20);
    expect(tokenCount).toBeLessThan(3500);

    // 移动光标仍正确刷新独立 CursorPosReadout 读数
    act(() => {
      view.dispatch({ selection: { anchor: 10 } });
    });
    expect(screen.getByTitle('当前光标位置')).toHaveTextContent(/行 2, 列 \d+/);
  });
});
