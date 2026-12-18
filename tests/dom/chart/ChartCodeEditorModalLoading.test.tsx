// @vitest-environment jsdom
// issue 308 锁测：谱面代码弹窗打开与面包屑切换零闪烁、大谱面异步不露空态占位符、CM6 Layout/Passive setText 竞态不丢文本
import '@testing-library/jest-dom/vitest';
import { useLayoutEffect, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { ConfigProvider } from '@/src/app/providers/ConfigProvider';
import { PlaybackProvider } from '@/src/app/providers/PlaybackProvider';
import { UIProvider } from '@/src/app/providers/UIProvider';
import { EditingProvider } from '@/src/app/providers/EditingProvider';
import { useEditing } from '@/src/app/ProviderTree';
import { ChartCodeEditorProvider, useChartCodeEditor } from '@/src/chart/components/code-editor/ChartCodeEditorProvider';
import CodeMirrorBox, { type CodeMirrorBoxHandle } from '@/src/chart/components/code-editor/CodeMirrorBox';
import { renderWithProviders } from '@/tests/support/providers';
import { stubPageShellEnv } from '@/tests/support/domEnv';
import { seedZhSettings } from '@/tests/support/storage';
import type { ChartNote } from '@/src/chart/types';

stubPageShellEnv();

function setupModal(initialNotes: ChartNote[]) {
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
            <ChartCodeEditorProvider projectId="p-308">
              <Harness />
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

async function waitForEditorView(): Promise<EditorView> {
  await vi.waitFor(() => {
    const host = screen.getByTestId('chart-code-cm-host');
    const cmDom = host.querySelector('.cm-editor') as HTMLElement | null;
    expect(cmDom).not.toBeNull();
    expect(EditorView.findFromDOM(cmDom!)).not.toBeNull();
  });
  const host = screen.getByTestId('chart-code-cm-host');
  return EditorView.findFromDOM(host.querySelector('.cm-editor') as HTMLElement)!;
}

describe('issue 308 · CodeMirrorBox setText 与 EditorView 初始化竞态及弹窗闪烁', () => {
  beforeEach(() => {
    window.localStorage.clear();
    seedZhSettings();
    if (!Range.prototype.getClientRects) {
      Range.prototype.getClientRects = (() => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} })) as unknown as typeof Range.prototype.getClientRects;
    }
    if (!Range.prototype.getBoundingClientRect) {
      Range.prototype.getBoundingClientRect = (() => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => {} })) as unknown as typeof Range.prototype.getBoundingClientRect;
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('Layout 阶段（useImperativeHandle 已就绪但 useEffect 尚未建 EditorView）收到 setText 不丢文本且保留原子 placeholder', () => {
    const expectedText = '{\n    "beat": 1,\n    "lane": 2,\n    "type": "Single"\n}';
    let readBeforeEffect = '';
    const refHolder: { current: CodeMirrorBoxHandle | null } = { current: null };

    function RaceHarness() {
      const boxRef = useRef<CodeMirrorBoxHandle>(null);
      useLayoutEffect(() => {
        refHolder.current = boxRef.current;
        // 模拟 scheduleIdle 在 Layout 阶段与 Passive useEffect 之间写入文本
        boxRef.current?.setText(expectedText, { resetHistory: true });
        readBeforeEffect = boxRef.current?.getText() ?? '';
      }, []);

      return (
        <CodeMirrorBox
          ref={boxRef}
          initialText=""
          wordWrap
          lineNumbers={false}
          fontSize="md"
          placeholder="在此输入或粘贴谱面代码..."
          diagnostics={[]}
        />
      );
    }

    render(<RaceHarness />);

    expect(readBeforeEffect).toBe(expectedText);
    const host = screen.getByTestId('chart-code-cm-host');
    const view = EditorView.findFromDOM(host.querySelector('.cm-editor') as HTMLElement)!;
    expect(view.state.doc.toString()).toBe(expectedText);
    expect(refHolder.current?.getText()).toBe(expectedText);
  });

  it('Layout 阶段收到空文本 + 加载态 placeholder 时不被首次 mount 的 placeholder effect 覆盖', () => {
    function PlaceholderRaceHarness() {
      const boxRef = useRef<CodeMirrorBoxHandle>(null);
      useLayoutEffect(() => {
        boxRef.current?.setText('', { resetHistory: true, placeholder: '正在准备谱面代码...' });
      }, []);

      return (
        <CodeMirrorBox
          ref={boxRef}
          initialText=""
          wordWrap
          lineNumbers={false}
          fontSize="md"
          placeholder="在此输入或粘贴谱面代码..."
          diagnostics={[]}
        />
      );
    }

    render(<PlaceholderRaceHarness />);
    expect(screen.getByText('正在准备谱面代码...')).toBeInTheDocument();
    expect(screen.queryByText('在此输入或粘贴谱面代码...')).toBeNull();
  });

  it('轻量视图打开与面包屑切换同步直出不闪空态占位符；手动清空显示新占位符文案', async () => {
    const h = setupModal([
      { type: 'BPM', beat: 0, bpm: 160 },
      {
        type: 'Slide',
        connections: [
          { beat: 1, lane: 1 },
          { beat: 2, lane: 3 },
        ],
      },
    ]);

    act(() => {
      h.codeEditor.openNoteCode({ noteIndex: 1, connIndex: 0 });
    });

    const view = await waitForEditorView();
    // 打开即直出结点 JSON，不处于空态
    expect(view.state.doc.toString()).toContain('"beat": 1');
    expect(screen.getByRole('button', { name: '复制' })).toBeEnabled();
    expect(screen.queryByText('在此输入或粘贴谱面代码...')).toBeNull();
    expect(screen.queryByText('正在准备谱面代码...')).toBeNull();

    // 面包屑切「所属滑条」：同步一步替换，不闪空态也不进 generating
    fireEvent.click(screen.getByRole('button', { name: '所属滑条' }));
    expect(view.state.doc.toString()).toContain('"type": "Slide"');
    expect(screen.getByRole('button', { name: '复制' })).toBeEnabled();
    expect(screen.queryByText('在此输入或粘贴谱面代码...')).toBeNull();

    // 面包屑切「完整谱面代码」（小谱面）：同样同步一步替换
    fireEvent.click(screen.getByRole('button', { name: '完整谱面代码' }));
    expect(view.state.doc.toString()).toContain('"bpm":160');
    expect(screen.getByRole('button', { name: '复制' })).toBeEnabled();
    expect(screen.queryByText('在此输入或粘贴谱面代码...')).toBeNull();

    // 用户手动把编辑器清空时，展示新空态占位符文案
    act(() => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '' } });
    });
    expect(screen.getByText('在此输入或粘贴谱面代码...')).toBeInTheDocument();
  });

  it('大谱面从音符视图切完整谱面代码时走异步加载且原子切加载文案，绝不闪出空态占位符', async () => {
    const bigNotes: ChartNote[] = [
      { type: 'BPM', beat: 0, bpm: 160 },
      ...Array.from({ length: 340 }, (_, i): ChartNote => ({ type: 'Single', beat: i + 1, lane: i % 7 })),
    ];
    const h = setupModal(bigNotes);

    // 拦截 requestIdleCallback 以便观察切入异步加载的瞬间帧
    let queuedIdle: (() => void) | null = null;
    const origRic = (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback;
    const origCic = (globalThis as { cancelIdleCallback?: unknown }).cancelIdleCallback;
    (globalThis as { requestIdleCallback?: (cb: () => void) => number }).requestIdleCallback = (cb) => {
      queuedIdle = cb;
      return 1;
    };
    (globalThis as { cancelIdleCallback?: () => void }).cancelIdleCallback = () => {
      queuedIdle = null;
    };

    try {
      act(() => {
        h.codeEditor.openNoteCode({ noteIndex: 1 });
      });

      const view = await waitForEditorView();
      expect(view.state.doc.toString()).toContain('"beat": 1');
      expect(queuedIdle).toBeNull();

      // 切到完整谱面代码（大谱面 > 300 音符）→ 立即进入异步加载态，原子切换为「正在准备谱面代码...」
      fireEvent.click(screen.getByRole('button', { name: '完整谱面代码' }));
      expect(queuedIdle).not.toBeNull();
      expect(view.state.doc.toString()).toBe('');
      expect(screen.getByText('正在准备谱面代码...')).toBeInTheDocument();
      expect(screen.queryByText('在此输入或粘贴谱面代码...')).toBeNull();
      expect(screen.getByRole('button', { name: '复制' })).toBeDisabled();

      // 放行空闲回调 → 填充完整代码并恢复可操作态
      act(() => {
        queuedIdle?.();
      });
      await vi.waitFor(() => {
        expect(view.state.doc.toString()).toContain('"bpm":160');
        expect(screen.getByRole('button', { name: '复制' })).toBeEnabled();
      });
    } finally {
      (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback = origRic;
      (globalThis as { cancelIdleCallback?: unknown }).cancelIdleCallback = origCic;
    }
  });
});
