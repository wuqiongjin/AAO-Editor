// @vitest-environment jsdom
// issue 296 锁测：谱面代码弹窗诊断系统、右上角状态药丸 / ⚙ 设置浮层、CM6 懒加载内核、Esc / 收起 / 非对称防抖 DOM 交互测试
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, within } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { ConfigProvider } from '@/src/app/providers/ConfigProvider';
import { PlaybackProvider } from '@/src/app/providers/PlaybackProvider';
import { UIProvider } from '@/src/app/providers/UIProvider';
import { EditingProvider } from '@/src/app/providers/EditingProvider';
import { useEditing } from '@/src/app/ProviderTree';
import { ChartCodeEditorProvider, useChartCodeEditor } from '@/src/chart/components/code-editor/ChartCodeEditorProvider';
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
              projectId="p-296"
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
  // 等待 scheduleIdle + CM6 挂载（useEffect）+ 首次 200ms 校验落地（generating === false 且非 pending）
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

function replaceEditorText(view: EditorView, nextText: string) {
  act(() => {
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: nextText },
    });
  });
}

describe('issue 296 · 谱面代码弹窗诊断 UI 与 CM6 交互', () => {
  beforeEach(() => {
    window.localStorage.clear();
    seedZhSettings();
    // jsdom 没有真实 scrollIntoView/getClientRects 布局，仅防报错
    if (!Range.prototype.getClientRects) {
      Range.prototype.getClientRects = (() => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} })) as unknown as typeof Range.prototype.getClientRects;
    }
    if (!Range.prototype.getBoundingClientRect) {
      Range.prototype.getBoundingClientRect = (() => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => {} })) as unknown as typeof Range.prototype.getBoundingClientRect;
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('无顶部红黄报错横幅、右上角展示 Bestdori v2 只读徽章与纯绿钩图标（无「无问题」文字）', async () => {
    const h = setupModal([
      { type: 'BPM', beat: 0, bpm: 160 },
      { type: 'Single', beat: 1, lane: 2 },
    ]);
    const { view } = await openModalAndWaitReady(h);

    expect(document.querySelector('.chart-code-modal__errors')).toBeNull();
    expect(document.querySelector('.chart-code-modal__warnings')).toBeNull();

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Bestdori v2')).toBeInTheDocument();
    expect(dialog.querySelector('svg.chart-code-modal__gear-svg > g.chart-code-modal__gear-rotor')).toBeInTheDocument();

    const pill = within(dialog).getByRole('button', { name: '校验通过（点击查看）' });
    expect(pill).toHaveClass('is-ok', 'is-icon-only');
    expect(pill.textContent?.trim()).toBe('');
    expect(screen.queryByText('无问题')).toBeNull();

    // 引入错误与警告，仍不产生顶部横幅（保留多选提示条不误删）
    act(() => {
      h.editing.setSelectedItems([{ kind: 'single', noteIndex: 0 }, { kind: 'single', noteIndex: 1 }]);
    });
    expect(screen.getByText(/已选 2 个音符/)).toBeInTheDocument();

    replaceEditorText(view, '[\n{"beat":0,"type":"BPM","bpm":0},\n{"beat":1,"lane":2.5,"type":"Single"}\n]');
    await vi.waitFor(() => {
      expect(screen.getByRole('button', { name: /1 处错误，1 处警告/ })).toBeInTheDocument();
    }, { timeout: 3000 });
    expect(document.querySelector('.chart-code-modal__errors')).toBeNull();
    expect(document.querySelector('.chart-code-modal__warnings')).toBeNull();
  });

  it('诊断浮层：筛选 Tab 不误关浮层、Beat 优先展示、>100 条折叠上限且药丸报真实总数、点击跳选并居中滚入', async () => {
    const h = setupModal([
      { type: 'BPM', beat: 0, bpm: 160 },
      { type: 'Single', beat: 1, lane: 2 },
    ]);
    const { view } = await openModalAndWaitReady(h);

    // 构造 105 条诊断（2 条 error + 103 条 warning）
    const lines = ['['];
    lines.push('{"beat":0,"type":"BPM","bpm":0},');
    lines.push('{"beat":1,"lane":3,"type":"Directional","direction":"Left","width":1.5},');
    for (let i = 0; i < 103; i++) {
      const comma = i === 102 ? '' : ',';
      lines.push(`{"beat":${i + 2},"lane":2.5,"type":"Single"}${comma}`);
    }
    lines.push(']');
    replaceEditorText(view, lines.join('\n'));

    const pill = await screen.findByRole('button', { name: /2 处错误，103 处警告/ }, { timeout: 3000 });
    expect(pill).toHaveTextContent('2');
    expect(pill).toHaveTextContent('103');

    // 点击药丸展开诊断浮层
    fireEvent.click(pill);
    const diagPopover = document.getElementById('chart-code-diag-popover')!;
    expect(diagPopover).toHaveClass('is-open');

    // 筛选选项卡（全部 105 / 错误 2 / 警告 103）
    const warnTab = within(diagPopover).getByRole('tab', { name: /警告/ });
    fireEvent.click(warnTab);
    expect(diagPopover).toHaveClass('is-open');
    expect(within(diagPopover).getAllByRole('button').filter((b) => b.classList.contains('chart-code-modal__diag-row'))).toHaveLength(100);
    expect(within(diagPopover).getByText('… 另有 3 处未列出')).toBeInTheDocument();

    const errTab = within(diagPopover).getByRole('tab', { name: /错误/ });
    fireEvent.click(errTab);
    expect(diagPopover).toHaveClass('is-open');
    const errRows = within(diagPopover).getAllByRole('button').filter((b) => b.classList.contains('chart-code-modal__diag-row'));
    expect(errRows).toHaveLength(2);
    // Beat 优先展示（无「音符 #N」）+ 行:列
    expect(errRows[1]!).toHaveTextContent('Beat 1');
    expect(errRows[1]!).toHaveTextContent('width');
    expect(errRows[1]!).toHaveTextContent('行 3:');

    // 点击第 2 条错误（width: 1.5）：CM6 精准选中该段且自动收起浮层
    fireEvent.click(errRows[1]!);
    expect(diagPopover).not.toHaveClass('is-open');
    const sel = view.state.selection.main;
    expect(view.state.doc.sliceString(sel.from, sel.to)).toBe('"width":1.5');
    expect(screen.getByTitle('当前光标位置')).toHaveTextContent(/行 3, 列 \d+/);
  });

  it('设置浮层与诊断浮层互斥，切换自动换行 / 行号（独立可同时开）/ 字号立即生效并持久化', async () => {
    const h = setupModal([
      { type: 'BPM', beat: 0, bpm: 160 },
      { type: 'Single', beat: 1, lane: 2.5 },
    ]);
    const { host, cmDom, view } = await openModalAndWaitReady(h);

    // 默认自动换行开、行号关；仅开自动换行时挂载 1:1 指针锁定代理滚动条
    expect(host).toHaveAttribute('data-word-wrap', 'true');
    expect(host.querySelector('.chart-code-modal__vscroll-track')).not.toBeNull();
    expect(cmDom.querySelector('.cm-lineWrapping')).not.toBeNull();
    expect(cmDom.querySelector('.cm-lineNumbers')).toBeNull();

    // 先打开诊断浮层，再点设置钮 → 诊断收起、设置展开（互斥）
    const pill = await screen.findByRole('button', { name: /1 处警告/ });
    fireEvent.click(pill);
    const diagPopover = document.getElementById('chart-code-diag-popover')!;
    const settingsPopover = document.getElementById('chart-code-settings-popover')!;
    expect(diagPopover).toHaveClass('is-open');

    fireEvent.click(screen.getByRole('button', { name: '编辑器设置' }));
    expect(diagPopover).not.toHaveClass('is-open');
    expect(settingsPopover).toHaveClass('is-open');

    // 打开显示行号（此时自动换行仍为开，两者同时生效且行号旁出现警告圆点）
    const lineNumSwitch = within(settingsPopover).getByRole('switch', { name: '显示行号' });
    fireEvent.click(lineNumSwitch);
    expect(lineNumSwitch).toHaveAttribute('aria-checked', 'true');
    expect(cmDom.querySelector('.cm-lineNumbers')).not.toBeNull();
    expect(cmDom.querySelector('.cm-lineWrapping')).not.toBeNull();
    expect(cmDom.querySelector('.cm-diag-dot--warning')).not.toBeNull();

    // 关闭自动换行，行号仍开，且卸载代理滚动条交还原生滚动条（避免双滚动条）
    const wrapSwitch = within(settingsPopover).getByRole('switch', { name: '自动换行' });
    fireEvent.click(wrapSwitch);
    expect(wrapSwitch).toHaveAttribute('aria-checked', 'false');
    expect(host).toHaveAttribute('data-word-wrap', 'false');
    expect(host.querySelector('.chart-code-modal__vscroll-track')).toBeNull();
    expect(cmDom.querySelector('.cm-lineWrapping')).toBeNull();
    expect(cmDom.querySelector('.cm-lineNumbers')).not.toBeNull();

    // 切换代码字号到大 (lg)
    fireEvent.click(within(settingsPopover).getByRole('radio', { name: '大' }));

    // 持久化进 localStorage settings.codeEditor
    const stored = JSON.parse(localStorage.getItem(SETTINGS_KEY)!) as {
      codeEditor: {
        wordWrap: boolean;
        lineNumbers: boolean;
        fontSize: string;
        syntaxHighlight: boolean;
        inlineDiagnostics: string;
      };
    };
    expect(stored.codeEditor).toEqual({
      wordWrap: false,
      lineNumbers: true,
      fontSize: 'lg',
      syntaxHighlight: true,
      inlineDiagnostics: 'markHover',
    });

    // 光标移动更新底栏实时行列
    act(() => {
      view.dispatch({ selection: { anchor: 5 } });
    });
    expect(screen.getByTitle('当前光标位置')).toHaveTextContent('行 2, 列 4');
  });

  it('Esc 在浮层展开时只关浮层不关弹窗，二次 Esc 才关弹窗；重置 / 刷新 / 换档自动收起浮层', async () => {
    const h = setupModal([
      { type: 'BPM', beat: 0, bpm: 160 },
      { type: 'Single', beat: 1, lane: 2 },
    ]);
    await openModalAndWaitReady(h, () => h.codeEditor.openNoteCode({ noteIndex: 1 }));

    fireEvent.click(screen.getByRole('button', { name: '编辑器设置' }));
    const settingsPopover = document.getElementById('chart-code-settings-popover')!;
    expect(settingsPopover).toHaveClass('is-open');

    // 第一次 Esc 只收起浮层，弹窗仍在
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(settingsPopover).not.toHaveClass('is-open');
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // 展开后点面包屑换档 → 自动收起浮层
    fireEvent.click(screen.getByRole('button', { name: '编辑器设置' }));
    expect(settingsPopover).toHaveClass('is-open');
    fireEvent.click(screen.getByRole('button', { name: '完整谱面代码' }));
    expect(settingsPopover).not.toHaveClass('is-open');

    // 等待换档填充完后展开浮层再点重置 / 从画布刷新 → 自动收起浮层
    await vi.waitFor(() => {
      expect(screen.getByRole('button', { name: '重置' })).toBeEnabled();
    });
    fireEvent.click(screen.getByRole('button', { name: '编辑器设置' }));
    expect(settingsPopover).toHaveClass('is-open');
    fireEvent.click(screen.getByRole('button', { name: '重置' }));
    expect(settingsPopover).not.toHaveClass('is-open');

    // 再次展开后按两次 Esc：第一次关浮层，第二次触发请求关闭弹窗
    fireEvent.click(screen.getByRole('button', { name: '编辑器设置' }));
    expect(settingsPopover).toHaveClass('is-open');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(settingsPopover).not.toHaveClass('is-open');
    // 现在 dirty（因为点过重置），第二次 Esc 弹确认关闭弹窗
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
  });

  it('非对称防抖时序锁：0ms 零 parse；引入 error 在 200ms 算一次但 800ms 才翻红、期间 Apply 不闪灰；点 Apply 立即结算', async () => {
    const h = setupModal([
      { type: 'BPM', beat: 0, bpm: 160 },
      { type: 'Single', beat: 1, lane: 2 },
    ]);
    const { view } = await openModalAndWaitReady(h);

    vi.useFakeTimers();
    const parseSpy = vi.spyOn(JSON, 'parse');
    parseSpy.mockClear();

    // 输入引入错误
    replaceEditorText(view, '[{"beat":0,"type":"BPM","bpm":0}]');
    // 同步阶段零 parse，立即切「校验中…」但应用按钮不闪灰
    expect(parseSpy).not.toHaveBeenCalled();
    expect(screen.getByText('校验中…')).toBeInTheDocument();
    const applyBtn = screen.getByRole('button', { name: '应用更改' });
    expect(applyBtn).toBeEnabled();

    // 200ms 到点：只 parse 一次，因为是新增 error，继续保持校验中且按钮不闪灰
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText('校验中…')).toBeInTheDocument();
    expect(applyBtn).toBeEnabled();

    // 再过 599ms（合计 799ms）：仍不翻红
    await act(async () => {
      await vi.advanceTimersByTimeAsync(599);
    });
    expect(screen.getByText('校验中…')).toBeInTheDocument();

    // 再过 1ms（合计 800ms）：翻红提交，且零二次 parse
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /1 处错误/ })).toHaveClass('is-error');
    expect(applyBtn).toBeDisabled();

    // 修复错误：200ms 内即时转绿正反馈
    parseSpy.mockClear();
    replaceEditorText(view, '[{"beat":0,"type":"BPM","bpm":160}]');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '校验通过（点击查看）' })).toHaveClass('is-ok');
    expect(applyBtn).toBeEnabled();

    // 引入错误并在防抖还没到点前直接点「应用」→ 立即同步结算拦截并展开诊断列表
    parseSpy.mockClear();
    replaceEditorText(view, '[{"beat":0,"type":"BPM","bpm":0}]');
    expect(parseSpy).not.toHaveBeenCalled();
    fireEvent.click(applyBtn);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(document.getElementById('chart-code-diag-popover')).toHaveClass('is-open');
    expect(screen.getByRole('button', { name: /1 处错误/ })).toHaveClass('is-error');
  });

  it('只读谱仍可查看诊断与跳选定位，无合法 beat 时优雅降级只显示类型/语法与行列号', async () => {
    const onReadonlyReject = vi.fn();
    const h = setupModal([
      { type: 'BPM', beat: 0, bpm: 160 },
      { type: 'Slide', connections: [{ beat: 4, lane: 1 }, { beat: 4.5, lane: -0.8, hidden: true }, { beat: 5, lane: 2 }] },
    ], { readOnly: true, onReadonlyReject });
    const { view } = await openModalAndWaitReady(h);

    const pill = await screen.findByRole('button', { name: /1 处警告/ });
    fireEvent.click(pill);
    const diagPopover = document.getElementById('chart-code-diag-popover')!;
    expect(diagPopover).toHaveClass('is-open');
    const warnRow = within(diagPopover).getAllByRole('button').find((b) => b.classList.contains('chart-code-modal__diag-row'))!;
    fireEvent.click(warnRow);
    expect(diagPopover).not.toHaveClass('is-open');
    expect(view.state.doc.sliceString(view.state.selection.main.from, view.state.selection.main.to)).toBe('"lane":-0.8');

    // 点应用仍受只读保护拦下
    fireEvent.click(screen.getByRole('button', { name: '应用更改' }));
    expect(onReadonlyReject).toHaveBeenCalledTimes(1);

    // 破坏 JSON 语法（无合法 beat）→ 降级只显示「JSON 语法」与行列号，不出现 Beat 或音符 #N
    replaceEditorText(view, '[\n{"beat":0,"type":"BPM"');
    await vi.waitFor(() => {
      expect(screen.getByRole('button', { name: /1 处错误/ })).toBeInTheDocument();
    }, { timeout: 3000 });
    fireEvent.click(screen.getByRole('button', { name: /1 处错误/ }));
    const errRow = within(diagPopover).getAllByRole('button').find((b) => b.classList.contains('chart-code-modal__diag-row'))!;
    expect(errRow).toHaveTextContent('JSON 语法');
    expect(errRow.textContent).not.toContain('Beat');
    expect(errRow.textContent).not.toMatch(/音符\s*#?\d/);
    expect(errRow).toHaveTextContent(/行 \d+:\d+/);
  });

  it('对象视图 lostBpm 拒绝时在诊断浮层显示真实错误；缺 BPM 补齐后刷新诊断行号不偏位', async () => {
    const h = setupModal([
      { type: 'BPM', beat: 0, bpm: 160 },
      { type: 'Single', beat: 1, lane: 2.5 },
    ]);
    // 1) 对象视图把唯一 BPM 改成 Single → 应用拒绝并在浮层显示 lostBpm 原因（不展示空态）
    const { view } = await openModalAndWaitReady(h, () => h.codeEditor.openNoteCode({ noteIndex: 0 }));
    replaceEditorText(view, '{"beat":0,"lane":2,"type":"Single"}');
    fireEvent.click(screen.getByRole('button', { name: '应用更改' }));
    const diagPopover = document.getElementById('chart-code-diag-popover')!;
    expect(diagPopover).toHaveClass('is-open');
    expect(within(diagPopover).getByText('改动会让谱面失去最后一条 BPM 音符')).toBeInTheDocument();
    expect(within(diagPopover).queryByText('校验通过，没有发现错误或警告')).toBeNull();

    // 2) 切回完整谱面代码，删掉 BPM 只留带警告的 Single → Apply 自动补 120@0 且诊断行号同步下移
    fireEvent.click(screen.getByRole('button', { name: '完整谱面代码' }));
    await vi.waitFor(() => {
      expect(screen.getByRole('button', { name: '重置' })).toBeEnabled();
    });
    replaceEditorText(view, '[\n{"beat":1,"lane":2.5,"type":"Single"}\n]');
    fireEvent.click(screen.getByRole('button', { name: '应用更改' }));
    await vi.waitFor(() => {
      expect(view.state.doc.toString()).toContain('"bpm":120');
    });
    fireEvent.click(screen.getByRole('button', { name: /1 处警告/ }));
    expect(within(diagPopover).getByText('行 3:11')).toBeInTheDocument();
  });
});
