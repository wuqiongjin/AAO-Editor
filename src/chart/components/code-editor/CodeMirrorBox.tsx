// 最小化 CodeMirror 6 内核封装（issue 296）：
// 仅引入 @codemirror/view / @codemirror/state / @codemirror/commands 三个核心包，
// 由 ChartCodeEditorModal 通过 React.lazy 动态 import() 懒加载（不打开弹窗则主工作台 0KB 成本）。
// 色值一律走 CSS token（不出现硬编码 hex/rgb/rgba）。
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
} from 'react';
import {
  Compartment,
  EditorSelection,
  EditorState,
  RangeSet,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
} from '@codemirror/state';
import {
  EditorView,
  GutterMarker,
  gutter,
  keymap,
  lineNumbers as cmLineNumbers,
  placeholder as cmPlaceholder,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import type { Diagnostic, DiagnosticSeverity } from '../../diagnostics/types';
import type { CodeEditorFontSize } from '../../../settings/AppSettings';
import { normalizeChartCodeText } from '../../editing/ChartConverter';

const FONT_PRESETS: Record<CodeEditorFontSize, { fs: number; lh: number }> = {
  sm: { fs: 11, lh: 18 },
  md: { fs: 12, lh: 20 },
  lg: { fs: 14, lh: 23 },
};

const TAB_SPACES = '    ';

class DiagDotMarker extends GutterMarker {
  readonly severity: DiagnosticSeverity;
  constructor(severity: DiagnosticSeverity) {
    super();
    this.severity = severity;
  }
  override eq(other: DiagDotMarker): boolean {
    return this.severity === other.severity;
  }
  override toDOM(): HTMLElement {
    const dot = document.createElement('span');
    dot.className = `cm-diag-dot cm-diag-dot--${this.severity}`;
    dot.setAttribute('aria-hidden', 'true');
    return dot;
  }
}

const errorDot = new DiagDotMarker('error');
const warningDot = new DiagDotMarker('warning');

const setDiagnosticsEffect = StateEffect.define<readonly Diagnostic[]>();

const diagMarkersField = StateField.define<RangeSet<GutterMarker>>({
  create() {
    return RangeSet.empty;
  },
  update(markers, tr) {
    let next = tr.docChanged ? markers.map(tr.changes) : markers;
    for (const eff of tr.effects) {
      if (eff.is(setDiagnosticsEffect)) {
        const list = eff.value;
        if (list.length === 0) return RangeSet.empty;
        const lineSev = new Map<number, DiagnosticSeverity>();
        const doc = tr.state.doc;
        for (const d of list) {
          const ln = Math.max(1, Math.min(doc.lines, d.range.line));
          if (lineSev.get(ln) !== 'error') {
            lineSev.set(ln, d.severity);
          }
        }
        const sortedLines = [...lineSev.keys()].sort((a, b) => a - b);
        const builder = new RangeSetBuilder<GutterMarker>();
        for (const ln of sortedLines) {
          const lineInfo = doc.line(ln);
          const sev = lineSev.get(ln)!;
          builder.add(lineInfo.from, lineInfo.from, sev === 'error' ? errorDot : warningDot);
        }
        next = builder.finish();
      }
    }
    return next;
  },
});

const diagGutterExtension: Extension = [
  diagMarkersField,
  gutter({
    class: 'cm-diag-gutter',
    markers: (view) => view.state.field(diagMarkersField),
  }),
];

function fontThemeExtension(size: CodeEditorFontSize): Extension {
  const preset = FONT_PRESETS[size];
  return EditorView.theme({
    '&': {
      fontSize: `${preset.fs}px`,
      height: '100%',
    },
    '.cm-scroller': {
      lineHeight: `${preset.lh}px`,
    },
    '.cm-diag-dot': {
      marginTop: `${Math.max(2, Math.floor((preset.lh - 6) / 2))}px`,
    },
  });
}

function buildLineNumberExtension(enabled: boolean): Extension {
  return enabled ? [diagGutterExtension, cmLineNumbers()] : diagMarkersField;
}

export interface CodeMirrorBoxHandle {
  getText(): string;
  setText(text: string, options?: { resetHistory?: boolean }): void;
  selectAndReveal(start: number, end: number): void;
  focus(): void;
}

export interface CodeMirrorBoxProps {
  initialText: string;
  readOnly?: boolean;
  wordWrap: boolean;
  lineNumbers: boolean;
  fontSize: CodeEditorFontSize;
  placeholder?: string;
  diagnostics: readonly Diagnostic[];
  normalizeOnPaste?: boolean;
  onChange?: (text: string) => void;
  onCursorChange?: (line: number, col: number) => void;
}

const CodeMirrorBox = forwardRef<CodeMirrorBoxHandle, CodeMirrorBoxProps>(function CodeMirrorBox(
  {
    initialText,
    readOnly = false,
    wordWrap,
    lineNumbers,
    fontSize,
    placeholder = '',
    diagnostics,
    normalizeOnPaste = false,
    onChange,
    onCursorChange,
  },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);

  const compartmentsRef = useRef<{
    wrap: Compartment;
    gutter: Compartment;
    font: Compartment;
    readOnly: Compartment;
    placeholder: Compartment;
    history: Compartment;
  } | null>(null);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onCursorChangeRef = useRef(onCursorChange);
  onCursorChangeRef.current = onCursorChange;
  const normalizeOnPasteRef = useRef(normalizeOnPaste);
  normalizeOnPasteRef.current = normalizeOnPaste;
  const suppressChangeRef = useRef(false);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const wrap = new Compartment();
    const gutterComp = new Compartment();
    const font = new Compartment();
    const readOnlyComp = new Compartment();
    const placeholderComp = new Compartment();
    const historyComp = new Compartment();
    compartmentsRef.current = {
      wrap,
      gutter: gutterComp,
      font,
      readOnly: readOnlyComp,
      placeholder: placeholderComp,
      history: historyComp,
    };

    const insertTab4Spaces = (view: EditorView): boolean => {
      const tr = view.state.replaceSelection(TAB_SPACES);
      view.dispatch(tr);
      return true;
    };

    const state = EditorState.create({
      doc: initialText,
      extensions: [
        EditorState.tabSize.of(4),
        historyComp.of(history()),
        keymap.of([
          { key: 'Tab', run: insertTab4Spaces },
          ...historyKeymap,
          ...defaultKeymap,
        ]),
        wrap.of(wordWrap ? EditorView.lineWrapping : []),
        gutterComp.of(buildLineNumberExtension(lineNumbers)),
        font.of(fontThemeExtension(fontSize)),
        readOnlyComp.of([
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
        ]),
        placeholderComp.of(placeholder ? cmPlaceholder(placeholder) : []),
        EditorView.domEventHandlers({
          paste(event, view) {
            if (!normalizeOnPasteRef.current) return false;
            const clip = event.clipboardData?.getData('text/plain');
            if (!clip) return false;
            const normalized = normalizeChartCodeText(clip);
            if (normalized === clip) return false;
            event.preventDefault();
            view.dispatch(view.state.replaceSelection(normalized));
            return true;
          },
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !suppressChangeRef.current) {
            onChangeRef.current?.(update.state.doc.toString());
          }
          if (update.selectionSet || update.docChanged) {
            const head = update.state.selection.main.head;
            const lineInfo = update.state.doc.lineAt(head);
            onCursorChangeRef.current?.(lineInfo.number, head - lineInfo.from + 1);
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    // 初始通知一次光标位置
    const head = view.state.selection.main.head;
    const lineInfo = view.state.doc.lineAt(head);
    onCursorChangeRef.current?.(lineInfo.number, head - lineInfo.from + 1);

    return () => {
      view.destroy();
      viewRef.current = null;
      compartmentsRef.current = null;
    };
    // 仅挂载一次；后续配置与文本均走 Compartment / imperative 句柄更新
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    const comp = compartmentsRef.current;
    if (!view || !comp) return;
    view.dispatch({
      effects: comp.wrap.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    });
  }, [wordWrap]);

  useEffect(() => {
    const view = viewRef.current;
    const comp = compartmentsRef.current;
    if (!view || !comp) return;
    view.dispatch({
      effects: [
        comp.gutter.reconfigure(buildLineNumberExtension(lineNumbers)),
        setDiagnosticsEffect.of(diagnostics),
      ],
    });
  }, [lineNumbers, diagnostics]);

  useEffect(() => {
    const view = viewRef.current;
    const comp = compartmentsRef.current;
    if (!view || !comp) return;
    view.dispatch({
      effects: comp.font.reconfigure(fontThemeExtension(fontSize)),
    });
  }, [fontSize]);

  useEffect(() => {
    const view = viewRef.current;
    const comp = compartmentsRef.current;
    if (!view || !comp) return;
    view.dispatch({
      effects: comp.readOnly.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    });
  }, [readOnly]);

  useEffect(() => {
    const view = viewRef.current;
    const comp = compartmentsRef.current;
    if (!view || !comp) return;
    view.dispatch({
      effects: comp.placeholder.reconfigure(placeholder ? cmPlaceholder(placeholder) : []),
    });
  }, [placeholder]);

  useImperativeHandle(ref, () => ({
    getText() {
      return viewRef.current ? viewRef.current.state.doc.toString() : initialText;
    },
    setText(text: string, options?: { resetHistory?: boolean }) {
      const view = viewRef.current;
      const comp = compartmentsRef.current;
      if (!view || !comp) return;
      const current = view.state.doc.toString();
      suppressChangeRef.current = true;
      try {
        const needsTextChange = current !== text;
        if (needsTextChange || options?.resetHistory) {
          view.dispatch({
            changes: needsTextChange ? { from: 0, to: view.state.doc.length, insert: text } : undefined,
            effects: options?.resetHistory ? comp.history.reconfigure([]) : undefined,
          });
        }
        if (options?.resetHistory) {
          view.dispatch({
            effects: comp.history.reconfigure(history()),
          });
        }
      } finally {
        suppressChangeRef.current = false;
      }
    },
    selectAndReveal(start: number, end: number) {
      const view = viewRef.current;
      if (!view) return;
      const len = view.state.doc.length;
      const anchor = Math.max(0, Math.min(start, len));
      const head = Math.max(anchor, Math.min(end, len));
      view.dispatch({
        selection: { anchor, head },
        effects: EditorView.scrollIntoView(EditorSelection.range(anchor, head), { y: 'center' }),
      });
      view.focus();
    },
    focus() {
      viewRef.current?.focus();
    },
  }), [initialText]);

  return <div ref={hostRef} className="chart-code-modal__cm-host" data-testid="chart-code-cm-host" />;
});

export default CodeMirrorBox;
