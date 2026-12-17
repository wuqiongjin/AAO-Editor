// 最小化 CodeMirror 6 内核封装（issue 296 / 297）：
// 仅在 CodeMirrorBox 内引入 @codemirror/*（view/state/commands/search/language），
// 由 ChartCodeEditorModal 通过 React.lazy 动态 import() 懒加载（不打开弹窗则主工作台 0KB 成本）。
// 色值一律走 CSS token（不出现硬编码 hex/rgb/rgba）。
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  type PointerEvent as ReactPointerEvent,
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
  Decoration,
  type DecorationSet,
  EditorView,
  GutterMarker,
  ViewPlugin,
  type ViewUpdate,
  gutter,
  hoverTooltip,
  keymap,
  lineNumbers as cmLineNumbers,
  placeholder as cmPlaceholder,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import {
  SearchQuery,
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  openSearchPanel,
  replaceAll,
  replaceNext,
  search,
  searchKeymap,
  searchPanelOpen,
  setSearchQuery,
} from '@codemirror/search';
import { bracketMatching } from '@codemirror/language';
import type { Diagnostic, DiagnosticSeverity } from '../../diagnostics/types';
import type {
  CodeEditorFontSize,
  CodeEditorInlineDiagnostics,
} from '../../../settings/AppSettings';
import { t } from '../../../i18n';
import { normalizeChartCodeText } from '../../editing/ChartConverter';

const FONT_PRESETS: Record<CodeEditorFontSize, { fs: number; lh: number }> = {
  sm: { fs: 11, lh: 18 },
  md: { fs: 12, lh: 20 },
  lg: { fs: 14, lh: 23 },
};

const TAB_SPACES = '    ';
const MIN_VSCROLL_THUMB_PX = 24;
const MAX_MATCH_COUNT_SCAN = 1000;
const EXPAND_REPLACE_EVENT = 'cm-expand-replace';

function calcVScrollThumb(trackHeight: number, clientHeight: number, scrollHeight: number) {
  const maxScroll = Math.max(0, scrollHeight - clientHeight);
  if (trackHeight <= 0 || clientHeight <= 0 || maxScroll <= 1) {
    return { visible: false as const, thumbHeight: 0, maxThumbTop: 0, maxScroll: 0 };
  }
  const thumbHeight = Math.max(
    MIN_VSCROLL_THUMB_PX,
    Math.min(trackHeight, (clientHeight / scrollHeight) * trackHeight),
  );
  const maxThumbTop = Math.max(0, trackHeight - thumbHeight);
  return { visible: true as const, thumbHeight, maxThumbTop, maxScroll };
}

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

const diagnosticsListField = StateField.define<readonly Diagnostic[]>({
  create: () => [],
  update(value, tr) {
    for (const eff of tr.effects) {
      if (eff.is(setDiagnosticsEffect)) return eff.value;
    }
    return value;
  },
});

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

// ---- O(visibleRanges) 视口局部 JSON 词法着色（带缓冲复用，标点继承底色减半 DOM 节点，零 JSON.parse） ----
const syntaxKeyDec = Decoration.mark({ class: 'cm-syntax-key' });
const syntaxStringDec = Decoration.mark({ class: 'cm-syntax-string' });
const syntaxNumberDec = Decoration.mark({ class: 'cm-syntax-number' });
const syntaxBoolDec = Decoration.mark({ class: 'cm-syntax-bool' });

const MAX_FULL_LINE_HIGHLIGHT_CHARS = 1200;
const MAX_SYNTAX_WINDOW_CHARS = 8000;
const SYNTAX_OVERSCAN_PX = 240;
const MEGA_LINE_SNAP_LOOKBACK = 96;
const SCROLL_WINDOW_TRIGGER_PX = 120;
const HORIZ_WINDOW_TRIGGER_PX = 160;
const APPROX_MONO_CHAR_PX = 7.2;
const refreshSyntaxEffect = StateEffect.define<null>();
const JSON_NUMBER_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const JSON_BOOL_RE = /(?:true|false|null)(?![A-Za-z0-9_])/y;

function isJsonTokenBoundary(slice: string, index: number): boolean {
  const prev = index > 0 ? slice.charCodeAt(index - 1) : 32;
  return prev <= 32 || prev === 58 || prev === 44 || prev === 91 || prev === 123;
}

/** 从超长行切片起点向前微调最多 96 字符至 `{` 或 `,"` 边界，保证视口局部着色从完整 JSON 令牌起手 */
function snapJsonTokenStart(doc: EditorState['doc'], lineFrom: number, rawFrom: number): number {
  if (rawFrom <= lineFrom) return lineFrom;
  const probeStart = Math.max(lineFrom, rawFrom - MEGA_LINE_SNAP_LOOKBACK);
  const seg = doc.sliceString(probeStart, rawFrom);
  for (let i = seg.length - 1; i >= 0; i--) {
    const ch = seg.charCodeAt(i);
    if (ch === 123 /* { */ || ch === 91 /* [ */) return probeStart + i;
    if (ch === 44 /* , */ && i + 1 < seg.length) {
      const next = seg.charCodeAt(i + 1);
      if (next === 34 || next === 123 || next === 91 || (next >= 48 && next <= 57) || next === 45) {
        return probeStart + i + 1;
      }
    }
  }
  return rawFrom;
}

interface MeasuredSyntaxWindow {
  doc: EditorState['doc'];
  visFrom: number;
  visTo: number;
  scrollTop: number;
  scrollLeft: number;
  clientHeight: number;
  clientWidth: number;
  wrapping: boolean;
  /** 超长行（> MAX_FULL_LINE_HIGHLIGHT_CHARS）的精确屏幕切片区间，key = line.from */
  longLineSlices: Map<number, { from: number; to: number }>;
}

function measureWindowKeyChanged(
  prev: MeasuredSyntaxWindow | null,
  next: MeasuredSyntaxWindow,
): boolean {
  if (!prev || prev.doc !== next.doc) return true;
  if (prev.wrapping !== next.wrapping) return true;
  if (prev.visFrom !== next.visFrom || prev.visTo !== next.visTo) return true;
  if (prev.longLineSlices.size !== next.longLineSlices.size) return true;
  for (const [k, v] of next.longLineSlices) {
    const pv = prev.longLineSlices.get(k);
    if (!pv || pv.from !== v.from || pv.to !== v.to) return true;
  }
  return false;
}

const viewportJsonHighlightPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    cachedRanges: { from: number; to: number }[] = [];
    measuredWindow: MeasuredSyntaxWindow | null = null;
    pendingWindow: MeasuredSyntaxWindow | null = null;
    hasClippedWindow = false;
    lastWinTop = 0;
    lastWinLeft = 0;
    pendingMeasureRaf: number | null = null;
    measureDispatchRaf: number | null = null;
    destroyed = false;
    onScrollerScroll: () => void;
    scheduleMeasure: () => void;
    measureSpec: {
      key: unknown;
      read: (v: EditorView) => boolean;
      write: (changed: boolean, v: EditorView) => void;
    };
    view: EditorView;
    constructor(view: EditorView) {
      this.view = view;
      const measureKey = {};
      this.measureSpec = {
        key: measureKey,
        read: (v: EditorView) => {
          if (this.destroyed) return false;
          const doc = v.state.doc;
          const scroller = v.scrollDOM;
          const scrollerHeight = scroller.clientHeight;
          const scrollerWidth = scroller.clientWidth;
          if (scrollerHeight <= 0 || doc.length === 0) return false;
          const scrollerTop = scroller.scrollTop;
          const scrollerLeft = scroller.scrollLeft;
          const wrapping = v.lineWrapping;

          const topBlock = v.lineBlockAtHeight(Math.max(0, scrollerTop - SYNTAX_OVERSCAN_PX));
          const botBlock = v.lineBlockAtHeight(scrollerTop + scrollerHeight + SYNTAX_OVERSCAN_PX);
          const visFrom = topBlock.from;
          const visTo = botBlock.to;
          const longLineSlices = new Map<number, { from: number; to: number }>();

          const colStart = !wrapping
            ? Math.max(0, Math.floor(scrollerLeft / APPROX_MONO_CHAR_PX) - 32)
            : 0;
          const colSpan = !wrapping
            ? Math.max(240, Math.ceil(scrollerWidth / APPROX_MONO_CHAR_PX) + 96)
            : 0;

          let pos = visFrom;
          while (pos <= visTo && pos < doc.length) {
            const ln = doc.lineAt(pos);
            if (ln.length > MAX_FULL_LINE_HIGHLIGHT_CHARS) {
              if (!wrapping) {
                const hFrom = Math.min(ln.to, ln.from + colStart);
                const hTo = Math.min(ln.to, ln.from + colStart + colSpan);
                const snapped = snapJsonTokenStart(doc, ln.from, hFrom);
                if (hTo > snapped) {
                  longLineSlices.set(ln.from, { from: snapped, to: hTo });
                }
              } else {
                const block = v.lineBlockAt(ln.from);
                const blockH = Math.max(1, block.height);
                const fracStart = Math.max(0, Math.min(1, (scrollerTop - SYNTAX_OVERSCAN_PX - block.top) / blockH));
                const fracEnd = Math.max(fracStart, Math.min(1, (scrollerTop + scrollerHeight + SYNTAX_OVERSCAN_PX - block.top) / blockH));
                let winFrom = ln.from + Math.floor(fracStart * ln.length);
                let winTo = ln.from + Math.ceil(fracEnd * ln.length);
                if (winTo - winFrom > MAX_SYNTAX_WINDOW_CHARS) {
                  const mid = (winFrom + winTo) >> 1;
                  winFrom = mid - (MAX_SYNTAX_WINDOW_CHARS >> 1);
                  winTo = mid + (MAX_SYNTAX_WINDOW_CHARS >> 1);
                }
                winFrom = Math.max(ln.from, winFrom);
                winTo = Math.min(ln.to, Math.max(winFrom + 1, winTo));
                const snapped = snapJsonTokenStart(doc, ln.from, winFrom);
                const finalTo = Math.min(ln.to, Math.max(snapped + 1, winTo));
                longLineSlices.set(ln.from, { from: snapped, to: finalTo });
              }
            }
            pos = ln.to + 1;
          }

          const nextWin: MeasuredSyntaxWindow = {
            doc,
            visFrom,
            visTo,
            scrollTop: scrollerTop,
            scrollLeft: scrollerLeft,
            clientHeight: scrollerHeight,
            clientWidth: scrollerWidth,
            wrapping,
            longLineSlices,
          };
          const changed = measureWindowKeyChanged(this.measuredWindow, nextWin);
          this.pendingWindow = nextWin;
          return changed;
        },
        write: (changed: boolean, v: EditorView) => {
          if (!changed || this.destroyed || !this.pendingWindow) return;
          this.measuredWindow = this.pendingWindow;
          if (this.measureDispatchRaf === null) {
            this.measureDispatchRaf = requestAnimationFrame(() => {
              this.measureDispatchRaf = null;
              if (!this.destroyed) {
                v.dispatch({ effects: refreshSyntaxEffect.of(null) });
              }
            });
          }
        },
      };
      this.scheduleMeasure = () => {
        if (this.pendingMeasureRaf !== null || this.destroyed) return;
        this.pendingMeasureRaf = requestAnimationFrame(() => {
          this.pendingMeasureRaf = null;
          if (!this.destroyed) {
            this.view.requestMeasure(this.measureSpec);
          }
        });
      };
      this.onScrollerScroll = () => {
        if (!this.hasClippedWindow) return;
        const scroller = this.view.scrollDOM;
        const topDelta = Math.abs(scroller.scrollTop - this.lastWinTop);
        const leftDelta = Math.abs(scroller.scrollLeft - this.lastWinLeft);
        if (topDelta < SCROLL_WINDOW_TRIGGER_PX && leftDelta < HORIZ_WINDOW_TRIGGER_PX) return;
        this.scheduleMeasure();
      };
      this.view.scrollDOM.addEventListener('scroll', this.onScrollerScroll, { passive: true });
      this.decorations = this.tokenizeVisible(view);
      this.scheduleMeasure();
    }
    destroy() {
      this.destroyed = true;
      if (this.pendingMeasureRaf !== null) cancelAnimationFrame(this.pendingMeasureRaf);
      if (this.measureDispatchRaf !== null) cancelAnimationFrame(this.measureDispatchRaf);
      this.view.scrollDOM.removeEventListener('scroll', this.onScrollerScroll);
    }
    update(update: ViewUpdate) {
      const needRefresh = update.transactions.some((tr) =>
        tr.effects.some((ef) => ef.is(refreshSyntaxEffect)),
      );
      if (needRefresh) {
        this.cachedRanges = [];
        this.decorations = this.tokenizeVisible(update.view);
        return;
      }
      if (update.docChanged) {
        this.cachedRanges = [];
        this.measuredWindow = null;
        this.decorations = this.tokenizeVisible(update.view);
        this.scheduleMeasure();
        return;
      }
      if (update.viewportChanged || update.geometryChanged) {
        this.scheduleMeasure();
        const visible = update.view.visibleRanges;
        const covered =
          !this.hasClippedWindow &&
          visible.every((vr) =>
            this.cachedRanges.some((cr) => cr.from <= vr.from && vr.to <= cr.to),
          );
        if (!covered) {
          this.decorations = this.tokenizeVisible(update.view);
        }
      }
    }
    tokenizeVisible(view: EditorView): DecorationSet {
      const doc = view.state.doc;
      const builder = new RangeSetBuilder<Decoration>();
      const visible = view.visibleRanges;
      const mw = this.measuredWindow && this.measuredWindow.doc === doc ? this.measuredWindow : null;
      const visFromBound = mw ? mw.visFrom : 0;
      const visToBound = mw ? mw.visTo : doc.length;
      let clipped = Boolean(mw && (mw.visFrom > 0 || mw.visTo < doc.length || mw.longLineSlices.size > 0));

      const nextCached: { from: number; to: number }[] = [];
      let lastCovered = 0;
      let remainingBudget = mw ? MAX_SYNTAX_WINDOW_CHARS * 2 : MAX_SYNTAX_WINDOW_CHARS;

      for (const { from: rawVFrom, to: rawVTo } of visible) {
        if (remainingBudget <= 0) break;
        const vFrom = Math.max(rawVFrom, visFromBound);
        const vTo = Math.min(rawVTo, visToBound);
        if (vTo <= vFrom) continue;

        let pos = Math.max(lastCovered, vFrom);
        while (pos < vTo && remainingBudget > 0) {
          const ln = doc.lineAt(pos);
          let scanFrom: number;
          let scanTo: number;
          if (ln.length <= MAX_FULL_LINE_HIGHLIGHT_CHARS) {
            scanFrom = Math.max(lastCovered, ln.from);
            scanTo = ln.to;
          } else {
            const measuredSlice = mw?.longLineSlices.get(ln.from);
            if (measuredSlice) {
              scanFrom = Math.max(lastCovered, measuredSlice.from);
              scanTo = measuredSlice.to;
              clipped = true;
            } else {
              // 测量尚未落地的首帧兜底：不触碰布局读取，只着可见窗口头部安全切片
              const rawStart = Math.max(lastCovered, Math.max(ln.from, vFrom));
              scanFrom = Math.max(lastCovered, snapJsonTokenStart(doc, ln.from, rawStart));
              scanTo = Math.min(ln.to, vTo, scanFrom + Math.min(MAX_SYNTAX_WINDOW_CHARS, remainingBudget));
              clipped = true;
            }
          }
          pos = ln.to + 1;
          if (scanTo <= scanFrom) continue;
          if (scanTo - scanFrom > remainingBudget) {
            scanTo = scanFrom + remainingBudget;
          }
          remainingBudget -= scanTo - scanFrom;
          lastCovered = scanTo;
          nextCached.push({ from: scanFrom, to: scanTo });

          const lookaheadEnd = Math.min(doc.length, scanTo + 64);
          const slice = doc.sliceString(scanFrom, lookaheadEnd);
          const limit = scanTo - scanFrom;
          let i = 0;

          while (i < limit) {
            const ch = slice.charCodeAt(i);
            if (ch === 34 /* " */) {
              const start = i;
              i++;
              while (i < slice.length) {
                const c = slice.charCodeAt(i);
                if (c === 92 /* \ */) {
                  i += 2;
                  continue;
                }
                if (c === 34 /* " */) {
                  i++;
                  break;
                }
                if (c === 10 || c === 13) break;
                i++;
              }
              let j = i;
              while (j < slice.length) {
                const wc = slice.charCodeAt(j);
                if (wc === 32 || wc === 9 || wc === 10 || wc === 13) j++;
                else break;
              }
              const isKey = j < slice.length && slice.charCodeAt(j) === 58 /* : */;
              builder.add(
                scanFrom + start,
                scanFrom + Math.min(i, limit),
                isKey ? syntaxKeyDec : syntaxStringDec,
              );
              continue;
            }
            if (((ch >= 48 && ch <= 57) || ch === 45 /* - */) && isJsonTokenBoundary(slice, i)) {
              JSON_NUMBER_RE.lastIndex = i;
              const m = JSON_NUMBER_RE.exec(slice);
              if (m) {
                const end = Math.min(limit, i + m[0].length);
                builder.add(scanFrom + i, scanFrom + end, syntaxNumberDec);
                i += m[0].length;
                continue;
              }
            }
            if ((ch === 116 /* t */ || ch === 102 /* f */ || ch === 110 /* n */) && isJsonTokenBoundary(slice, i)) {
              JSON_BOOL_RE.lastIndex = i;
              const m = JSON_BOOL_RE.exec(slice);
              if (m) {
                const end = Math.min(limit, i + m[0].length);
                builder.add(scanFrom + i, scanFrom + end, syntaxBoolDec);
                i += m[0].length;
                continue;
              }
            }
            i++;
          }
        }
      }
      this.hasClippedWindow = clipped || doc.length > MAX_SYNTAX_WINDOW_CHARS;
      if (mw) {
        this.lastWinTop = mw.scrollTop;
        this.lastWinLeft = mw.scrollLeft;
      }
      this.cachedRanges = nextCached;
      return builder.finish();
    }
  },
  { decorations: (v) => v.decorations },
);

function buildSyntaxExtension(enabled: boolean): Extension {
  return enabled ? [viewportJsonHighlightPlugin, bracketMatching()] : [];
}

// ---- 行内波浪标注 + 悬停诊断浮窗（error 覆盖同区间 warning，整条超长错误钳制前 40 字） ----
interface SpanRange {
  from: number;
  to: number;
}

export function clampSquiggleRange(d: Diagnostic, docLen: number): SpanRange | null {
  if (docLen <= 0) return null;
  const from = Math.max(0, Math.min(d.range.start, docLen - 1));
  let to = Math.max(from + 1, Math.min(d.range.end, docLen));
  if (!d.displayMeta.field && to - from > 120) {
    to = Math.min(docLen, from + 40);
  }
  return { from, to };
}

function mergeSortedSpans(spans: SpanRange[]): SpanRange[] {
  if (spans.length <= 1) return spans;
  const sorted = [...spans].sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: SpanRange[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (cur.from <= last.to) {
      if (cur.to > last.to) last.to = cur.to;
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

function subtractSpans(warnSpans: SpanRange[], errSpans: SpanRange[]): SpanRange[] {
  if (errSpans.length === 0 || warnSpans.length === 0) return warnSpans;
  const out: SpanRange[] = [];
  for (const w of warnSpans) {
    let cursor = w.from;
    for (const e of errSpans) {
      if (e.to <= cursor) continue;
      if (e.from >= w.to) break;
      if (e.from > cursor) {
        out.push({ from: cursor, to: Math.min(e.from, w.to) });
      }
      cursor = Math.max(cursor, e.to);
      if (cursor >= w.to) break;
    }
    if (cursor < w.to) out.push({ from: cursor, to: w.to });
  }
  return out;
}

const errorSquiggleMark = Decoration.mark({ class: 'cm-diag-squiggle cm-diag-squiggle--error' });
const warningSquiggleMark = Decoration.mark({ class: 'cm-diag-squiggle cm-diag-squiggle--warning' });

const diagSquiggleField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decos, tr) {
    let next = tr.docChanged ? decos.map(tr.changes) : decos;
    for (const eff of tr.effects) {
      if (eff.is(setDiagnosticsEffect)) {
        const docLen = tr.state.doc.length;
        const errSpans: SpanRange[] = [];
        const warnSpans: SpanRange[] = [];
        for (const d of eff.value) {
          const r = clampSquiggleRange(d, docLen);
          if (!r) continue;
          if (d.severity === 'error') errSpans.push(r);
          else warnSpans.push(r);
        }
        const mergedErr = mergeSortedSpans(errSpans);
        const cleanWarn = subtractSpans(mergeSortedSpans(warnSpans), mergedErr);
        const ranges = [
          ...mergedErr.map((r) => errorSquiggleMark.range(r.from, r.to)),
          ...cleanWarn.map((r) => warningSquiggleMark.range(r.from, r.to)),
        ];
        next = Decoration.set(ranges, true);
      }
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const diagHoverExtension: Extension = hoverTooltip((view, pos) => {
  const diags = view.state.field(diagnosticsListField, false);
  if (!diags || diags.length === 0) return null;
  const docLen = view.state.doc.length;
  const hits = diags.filter((d) => {
    const r = clampSquiggleRange(d, docLen);
    return r && pos >= r.from && pos <= r.to;
  });
  if (hits.length === 0) return null;
  const firstRange = clampSquiggleRange(hits[0]!, docLen)!;
  return {
    pos: firstRange.from,
    end: firstRange.to,
    above: true,
    create() {
      const dom = document.createElement('div');
      dom.className = 'cm-hover-tip';
      for (const h of hits.slice(0, 3)) {
        const row = document.createElement('div');
        row.className = 'cm-hover-tip__row';
        const dot = document.createElement('span');
        dot.className = `cm-hover-tip__dot cm-hover-tip__dot--${h.severity}`;
        const body = document.createElement('div');
        const msg = document.createElement('div');
        msg.className = 'cm-hover-tip__msg';
        msg.textContent = h.message;
        body.appendChild(msg);
        if (h.displayMeta.beatLabel || h.displayMeta.subject || h.displayMeta.field) {
          const meta = document.createElement('div');
          meta.className = 'cm-hover-tip__meta';
          meta.textContent = [
            h.displayMeta.beatLabel ? t('validate.formatBeat', { beat: h.displayMeta.beatLabel }) : null,
            h.displayMeta.subject,
            h.displayMeta.field,
          ]
            .filter(Boolean)
            .join(' · ');
          body.appendChild(meta);
        }
        row.appendChild(dot);
        row.appendChild(body);
        dom.appendChild(row);
      }
      return { dom };
    },
  };
}, { hoverTime: 250 });

function buildInlineDiagExtension(mode: CodeEditorInlineDiagnostics): Extension {
  if (mode === 'off') return [];
  if (mode === 'mark') return [diagSquiggleField];
  return [diagSquiggleField, diagHoverExtension];
}

// ---- VSCode 式顶右悬浮折叠查找替换面板（含 1000 上限计数 + 只读锁） ----
export function countSearchMatches(
  state: EditorState,
  query: SearchQuery,
): { active: number; total: number; capped: boolean } {
  if (!query.valid || !query.search) return { active: 0, total: 0, capped: false };
  const sel = state.selection.main;
  let total = 0;
  let active = 0;
  const cursor = query.getCursor(state.doc);
  let step = cursor.next();
  while (!step.done) {
    total++;
    if (total > MAX_MATCH_COUNT_SCAN) {
      return { active, total: MAX_MATCH_COUNT_SCAN, capped: true };
    }
    const { from, to } = step.value;
    if (active === 0 && from === sel.from && to === sel.to) {
      active = total;
    }
    step = cursor.next();
  }
  return { active, total, capped: false };
}

function createSearchPanel(
  view: EditorView,
  isReadOnly: boolean,
  onOpenChange: (open: boolean) => void,
) {
  const dom = document.createElement('div');
  dom.className = 'cm-search-panel';
  dom.setAttribute('data-esc-layer', '');

  let replaceExpanded = false;
  const initialQuery = getSearchQuery(view.state);

  const findRow = document.createElement('div');
  findRow.className = 'cm-search-panel__row';

  let foldBtn: HTMLButtonElement | null = null;
  if (!isReadOnly) {
    foldBtn = document.createElement('button');
    foldBtn.type = 'button';
    foldBtn.className = 'cm-search-panel__fold-btn';
    foldBtn.title = t('chartCode.searchToggleReplaceTitle');
    foldBtn.setAttribute('aria-label', t('chartCode.searchToggleReplaceAria'));
    foldBtn.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';
    findRow.appendChild(foldBtn);
  }

  const findWrap = document.createElement('div');
  findWrap.className = 'cm-search-panel__input-wrap';
  const findInput = document.createElement('input');
  findInput.type = 'text';
  findInput.className = 'cm-search-panel__input';
  findInput.placeholder = t('chartCode.searchPlaceholder');
  findInput.value = initialQuery.search;
  findInput.setAttribute('main-field', 'true');
  findInput.setAttribute('aria-label', t('chartCode.searchAria'));

  const countEl = document.createElement('span');
  countEl.className = 'cm-search-panel__count';
  findWrap.appendChild(findInput);
  findWrap.appendChild(countEl);
  findRow.appendChild(findWrap);

  const caseBtn = document.createElement('button');
  caseBtn.type = 'button';
  caseBtn.className = `cm-search-panel__toggle${initialQuery.caseSensitive ? ' is-on' : ''}`;
  caseBtn.textContent = 'Aa';
  caseBtn.title = t('chartCode.searchCaseSensitive');
  caseBtn.setAttribute('aria-label', t('chartCode.searchCaseSensitive'));
  caseBtn.setAttribute('aria-pressed', String(initialQuery.caseSensitive));
  findRow.appendChild(caseBtn);

  const regexpBtn = document.createElement('button');
  regexpBtn.type = 'button';
  regexpBtn.className = `cm-search-panel__toggle${initialQuery.regexp ? ' is-on' : ''}`;
  regexpBtn.textContent = '.*';
  regexpBtn.title = t('chartCode.searchRegexp');
  regexpBtn.setAttribute('aria-label', t('chartCode.searchRegexp'));
  regexpBtn.setAttribute('aria-pressed', String(initialQuery.regexp));
  findRow.appendChild(regexpBtn);

  const prevBtn = document.createElement('button');
  prevBtn.type = 'button';
  prevBtn.className = 'cm-search-panel__icon-btn';
  prevBtn.title = t('chartCode.searchPrevTitle');
  prevBtn.setAttribute('aria-label', t('chartCode.searchPrevAria'));
  prevBtn.innerHTML =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg>';
  findRow.appendChild(prevBtn);

  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'cm-search-panel__icon-btn';
  nextBtn.title = t('chartCode.searchNextTitle');
  nextBtn.setAttribute('aria-label', t('chartCode.searchNextAria'));
  nextBtn.innerHTML =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
  findRow.appendChild(nextBtn);

  if (isReadOnly) {
    const roTag = document.createElement('span');
    roTag.className = 'cm-search-panel__readonly-tag';
    roTag.textContent = t('chartCode.searchReadOnlyBadge');
    findRow.appendChild(roTag);
  }

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'cm-search-panel__icon-btn';
  closeBtn.title = t('chartCode.searchCloseTitle');
  closeBtn.setAttribute('aria-label', t('chartCode.searchCloseAria'));
  closeBtn.innerHTML =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
  findRow.appendChild(closeBtn);

  dom.appendChild(findRow);

  const replaceRow = document.createElement('div');
  replaceRow.className = 'cm-search-panel__row';
  const indent = document.createElement('span');
  indent.className = 'cm-search-panel__fold-spacer';
  replaceRow.appendChild(indent);

  const replaceWrap = document.createElement('div');
  replaceWrap.className = 'cm-search-panel__input-wrap';
  const replaceInput = document.createElement('input');
  replaceInput.type = 'text';
  replaceInput.className = 'cm-search-panel__input';
  replaceInput.placeholder = t('chartCode.replacePlaceholder');
  replaceInput.value = initialQuery.replace;
  replaceInput.setAttribute('aria-label', t('chartCode.replaceAria'));
  replaceWrap.appendChild(replaceInput);
  replaceRow.appendChild(replaceWrap);

  const repOneBtn = document.createElement('button');
  repOneBtn.type = 'button';
  repOneBtn.className = 'cm-search-panel__action-btn';
  repOneBtn.textContent = t('chartCode.replaceOne');
  replaceRow.appendChild(repOneBtn);

  const repAllBtn = document.createElement('button');
  repAllBtn.type = 'button';
  repAllBtn.className = 'cm-search-panel__action-btn';
  repAllBtn.textContent = t('chartCode.replaceAll');
  repAllBtn.title = t('chartCode.replaceAllTitle');
  replaceRow.appendChild(repAllBtn);

  if (!isReadOnly) {
    dom.appendChild(replaceRow);
  }

  const syncReplaceVisibility = () => {
    const show = !isReadOnly && replaceExpanded;
    replaceRow.style.display = show ? 'flex' : 'none';
    if (foldBtn) {
      foldBtn.setAttribute('aria-expanded', String(show));
    }
  };
  syncReplaceVisibility();

  const onExpandReplace = () => {
    if (isReadOnly) return;
    replaceExpanded = true;
    syncReplaceVisibility();
    replaceInput.focus();
  };
  view.dom.addEventListener(EXPAND_REPLACE_EVENT, onExpandReplace);

  let caseSensitive = initialQuery.caseSensitive;
  let regexp = initialQuery.regexp;

  const commitQuery = () => {
    const q = new SearchQuery({
      search: findInput.value,
      replace: replaceInput.value,
      caseSensitive,
      regexp,
    });
    const cur = getSearchQuery(view.state);
    if (!q.eq(cur)) {
      view.dispatch({ effects: setSearchQuery.of(q) });
    }
  };

  const setSearchButtonsDisabled = (disabled: boolean) => {
    prevBtn.disabled = disabled;
    nextBtn.disabled = disabled;
    repOneBtn.disabled = disabled;
    repAllBtn.disabled = disabled;
  };

  let cachedDoc: EditorState['doc'] | null = null;
  let cachedQuery: SearchQuery | null = null;
  let cachedMatches: { from: number; to: number }[] = [];
  let cachedCapped = false;

  const findActiveIndex = (from: number, to: number): number => {
    let lo = 0;
    let hi = cachedMatches.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const m = cachedMatches[mid]!;
      if (m.from === from && m.to === to) return mid + 1;
      if (m.from < from || (m.from === from && m.to < to)) lo = mid + 1;
      else hi = mid - 1;
    }
    return 0;
  };

  const refreshCount = (state: EditorState) => {
    const q = getSearchQuery(state);
    if (!q.search || !q.valid) {
      cachedDoc = state.doc;
      cachedQuery = q;
      cachedMatches = [];
      cachedCapped = false;
      countEl.textContent = q.search && !q.valid ? '0/0' : '';
      countEl.classList.toggle('is-empty', Boolean(q.search && !q.valid));
      setSearchButtonsDisabled(true);
      return;
    }
    if (cachedDoc !== state.doc || !cachedQuery || !q.eq(cachedQuery)) {
      cachedDoc = state.doc;
      cachedQuery = q;
      cachedMatches = [];
      cachedCapped = false;
      const cursor = q.getCursor(state.doc);
      let step = cursor.next();
      while (!step.done) {
        if (cachedMatches.length >= MAX_MATCH_COUNT_SCAN) {
          cachedCapped = true;
          break;
        }
        cachedMatches.push({ from: step.value.from, to: step.value.to });
        step = cursor.next();
      }
    }
    const total = cachedMatches.length;
    if (total === 0) {
      countEl.textContent = '0/0';
      countEl.classList.add('is-empty');
      setSearchButtonsDisabled(true);
    } else {
      const sel = state.selection.main;
      const active = findActiveIndex(sel.from, sel.to);
      const totalStr = cachedCapped ? '999+' : String(total);
      countEl.textContent = active > 0 ? `${active}/${totalStr}` : totalStr;
      countEl.classList.remove('is-empty');
      setSearchButtonsDisabled(false);
    }
  };

  findInput.addEventListener('input', commitQuery);
  replaceInput.addEventListener('input', commitQuery);
  findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey) findPrevious(view);
      else findNext(view);
    }
  });
  replaceInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!isReadOnly) replaceNext(view);
    }
  });
  caseBtn.addEventListener('click', () => {
    caseSensitive = !caseSensitive;
    caseBtn.classList.toggle('is-on', caseSensitive);
    caseBtn.setAttribute('aria-pressed', String(caseSensitive));
    commitQuery();
  });
  regexpBtn.addEventListener('click', () => {
    regexp = !regexp;
    regexpBtn.classList.toggle('is-on', regexp);
    regexpBtn.setAttribute('aria-pressed', String(regexp));
    commitQuery();
  });
  foldBtn?.addEventListener('click', () => {
    replaceExpanded = !replaceExpanded;
    syncReplaceVisibility();
    if (replaceExpanded) replaceInput.focus();
  });
  prevBtn.addEventListener('click', () => findPrevious(view));
  nextBtn.addEventListener('click', () => findNext(view));
  repOneBtn.addEventListener('click', () => {
    if (!isReadOnly) replaceNext(view);
  });
  repAllBtn.addEventListener('click', () => {
    if (!isReadOnly) replaceAll(view);
  });
  closeBtn.addEventListener('click', () => {
    closeSearchPanel(view);
    view.focus();
  });

  dom.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.repeat) {
      e.preventDefault();
      e.stopPropagation();
      closeSearchPanel(view);
      view.focus();
    }
  });

  refreshCount(view.state);

  return {
    dom,
    top: true,
    mount() {
      onOpenChange(true);
      findInput.select();
    },
    update(update: {
      state: EditorState;
      docChanged: boolean;
      selectionSet: boolean;
      transactions: readonly { effects: readonly StateEffect<unknown>[] }[];
    }) {
      const q = getSearchQuery(update.state);
      if (q.search !== findInput.value && document.activeElement !== findInput) {
        findInput.value = q.search;
      }
      if (q.replace !== replaceInput.value && document.activeElement !== replaceInput) {
        replaceInput.value = q.replace;
      }
      const queryChanged = update.transactions.some((tr) =>
        tr.effects.some((ef) => ef.is(setSearchQuery)),
      );
      if (queryChanged || update.docChanged || update.selectionSet) {
        refreshCount(update.state);
      }
    },
    destroy() {
      view.dom.removeEventListener(EXPAND_REPLACE_EVENT, onExpandReplace);
      onOpenChange(false);
    },
  };
}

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
  setText(text: string, options?: { resetHistory?: boolean; placeholder?: string }): void;
  selectAndReveal(start: number, end: number): void;
  openSearch(options?: { replace?: boolean }): void;
  closeSearchIfOpen(): boolean;
  focus(): void;
}

export interface CodeMirrorBoxProps {
  initialText: string;
  readOnly?: boolean;
  wordWrap: boolean;
  lineNumbers: boolean;
  fontSize: CodeEditorFontSize;
  syntaxHighlight?: boolean;
  inlineDiagnostics?: CodeEditorInlineDiagnostics;
  placeholder?: string;
  diagnostics: readonly Diagnostic[];
  normalizeOnPaste?: boolean;
  onChange?: (text: string) => void;
  onCursorChange?: (line: number, col: number) => void;
  onSearchOpenChange?: (open: boolean) => void;
}

const CodeMirrorBox = forwardRef<CodeMirrorBoxHandle, CodeMirrorBoxProps>(function CodeMirrorBox(
  {
    initialText,
    readOnly = false,
    wordWrap,
    lineNumbers,
    fontSize,
    syntaxHighlight = true,
    inlineDiagnostics = 'markHover',
    placeholder = '',
    diagnostics,
    normalizeOnPaste = false,
    onChange,
    onCursorChange,
    onSearchOpenChange,
  },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const vTrackRef = useRef<HTMLDivElement>(null);
  const vThumbRef = useRef<HTMLDivElement>(null);
  const scrollDragRef = useRef<{
    active: boolean;
    offsetY: number;
    frac: number;
    pointerId: number;
    trackTop: number;
    maxThumbTop: number;
    thumbHeight: number;
    scrollRaf: number | null;
    settleRaf: number | null;
  }>({
    active: false,
    offsetY: 0,
    frac: 0,
    pointerId: -1,
    trackTop: 0,
    maxThumbTop: 0,
    thumbHeight: 0,
    scrollRaf: null,
    settleRaf: null,
  });
  const syncScrollThumbRef = useRef<() => void>(() => {});

  const compartmentsRef = useRef<{
    wrap: Compartment;
    gutter: Compartment;
    font: Compartment;
    readOnly: Compartment;
    placeholder: Compartment;
    history: Compartment;
    syntax: Compartment;
    inlineDiag: Compartment;
    search: Compartment;
  } | null>(null);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onCursorChangeRef = useRef(onCursorChange);
  onCursorChangeRef.current = onCursorChange;
  const onSearchOpenChangeRef = useRef(onSearchOpenChange);
  onSearchOpenChangeRef.current = onSearchOpenChange;
  const normalizeOnPasteRef = useRef(normalizeOnPaste);
  normalizeOnPasteRef.current = normalizeOnPaste;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const diagnosticsRef = useRef(diagnostics);
  diagnosticsRef.current = diagnostics;
  const wordWrapRef = useRef(wordWrap);
  wordWrapRef.current = wordWrap;
  const appliedWordWrapRef = useRef(wordWrap);
  const appliedReadOnlyRef = useRef(readOnly);
  const appliedPlaceholderRef = useRef(placeholder);
  const suppressChangeRef = useRef(false);
  // issue 308：防止 Layout(useImperativeHandle) 与 Passive(useEffect 建 EditorView) 之间收到 setText 被静默丢弃
  const pendingTextRef = useRef<{ text: string; placeholder?: string } | null>(null);

  const createSearchExtRef = useRef((ro: boolean): Extension =>
    search({
      top: true,
      createPanel: (v) =>
        createSearchPanel(v, ro, (open) => {
          onSearchOpenChangeRef.current?.(open);
        }),
    }),
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const wrap = new Compartment();
    const gutterComp = new Compartment();
    const font = new Compartment();
    const readOnlyComp = new Compartment();
    const placeholderComp = new Compartment();
    const historyComp = new Compartment();
    const syntaxComp = new Compartment();
    const inlineDiagComp = new Compartment();
    const searchComp = new Compartment();
    compartmentsRef.current = {
      wrap,
      gutter: gutterComp,
      font,
      readOnly: readOnlyComp,
      placeholder: placeholderComp,
      history: historyComp,
      syntax: syntaxComp,
      inlineDiag: inlineDiagComp,
      search: searchComp,
    };

    const insertTab4Spaces = (view: EditorView): boolean => {
      if (view.state.readOnly) return false;
      const tr = view.state.replaceSelection(TAB_SPACES);
      view.dispatch(tr);
      return true;
    };

    const openReplaceCommand = (view: EditorView): boolean => {
      if (readOnlyRef.current) return false;
      openSearchPanel(view);
      view.dom.dispatchEvent(new CustomEvent(EXPAND_REPLACE_EVENT));
      return true;
    };

    const pending = pendingTextRef.current;
    pendingTextRef.current = null;
    const seedText = pending ? pending.text : initialText;
    const seedPlaceholder = pending?.placeholder !== undefined ? pending.placeholder : placeholder;

    const state = EditorState.create({
      doc: seedText,
      extensions: [
        EditorState.tabSize.of(4),
        diagnosticsListField,
        historyComp.of(history()),
        EditorView.contentAttributes.of({ tabindex: '0' }),
        keymap.of([
          { key: 'Mod-h', run: openReplaceCommand },
          { key: 'Tab', run: insertTab4Spaces },
          ...searchKeymap,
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
        placeholderComp.of(seedPlaceholder ? cmPlaceholder(seedPlaceholder) : []),
        syntaxComp.of(buildSyntaxExtension(syntaxHighlight)),
        inlineDiagComp.of(buildInlineDiagExtension(inlineDiagnostics)),
        searchComp.of(createSearchExtRef.current(readOnly)),
        EditorView.domEventHandlers({
          paste(event, view) {
            if (view.state.readOnly || !normalizeOnPasteRef.current) return false;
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
          if (update.docChanged || update.geometryChanged || update.heightChanged) {
            syncScrollThumbRef.current();
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    const scroller = view.scrollDOM;
    const dragState = scrollDragRef.current;
    let scrollSyncRaf: number | null = null;

    const applyScrollThumb = () => {
      if (!wordWrapRef.current) return;
      const track = vTrackRef.current;
      const thumb = vThumbRef.current;
      if (!track || !thumb) return;
      const m = calcVScrollThumb(track.clientHeight, scroller.clientHeight, scroller.scrollHeight);
      if (!m.visible) {
        track.dataset.visible = 'false';
        return;
      }
      track.dataset.visible = 'true';
      if (Math.abs(dragState.thumbHeight - m.thumbHeight) > 0.5) {
        dragState.thumbHeight = m.thumbHeight;
        thumb.style.height = `${m.thumbHeight}px`;
      }
      dragState.maxThumbTop = m.maxThumbTop;
      const frac = dragState.active
        ? dragState.frac
        : Math.max(0, Math.min(1, scroller.scrollTop / m.maxScroll));
      const thumbTop = frac * m.maxThumbTop;
      thumb.style.transform = `translate3d(0, ${thumbTop}px, 0)`;

      // 拖拽途中不反抢 CM6 scrollAnchor 的居中微调，仅在拖到底部 100% 时确保精准触底
      if (dragState.active && dragState.frac >= 0.999 && Math.abs(m.maxScroll - scroller.scrollTop) > 1) {
        scroller.scrollTop = m.maxScroll;
      }
    };

    syncScrollThumbRef.current = () => {
      if (scrollSyncRaf !== null) return;
      scrollSyncRaf = requestAnimationFrame(() => {
        scrollSyncRaf = null;
        applyScrollThumb();
      });
    };

    const onNativeScroll = () => {
      if (dragState.active) {
        syncScrollThumbRef.current();
        return;
      }
      applyScrollThumb();
    };
    scroller.addEventListener('scroll', onNativeScroll, { passive: true });

    const resizeObs = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => { syncScrollThumbRef.current(); })
      : null;
    resizeObs?.observe(scroller);
    resizeObs?.observe(view.contentDOM);
    applyScrollThumb();

    // 初始通知一次光标位置
    const head = view.state.selection.main.head;
    const lineInfo = view.state.doc.lineAt(head);
    onCursorChangeRef.current?.(lineInfo.number, head - lineInfo.from + 1);

    return () => {
      if (scrollSyncRaf !== null) cancelAnimationFrame(scrollSyncRaf);
      if (dragState.scrollRaf !== null) cancelAnimationFrame(dragState.scrollRaf);
      if (dragState.settleRaf !== null) cancelAnimationFrame(dragState.settleRaf);
      scroller.removeEventListener('scroll', onNativeScroll);
      resizeObs?.disconnect();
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
    if (appliedWordWrapRef.current === wordWrap) return;
    appliedWordWrapRef.current = wordWrap;
    if (!wordWrap) {
      const drag = scrollDragRef.current;
      drag.active = false;
      drag.pointerId = -1;
      if (drag.scrollRaf !== null) {
        cancelAnimationFrame(drag.scrollRaf);
        drag.scrollRaf = null;
      }
      if (drag.settleRaf !== null) {
        cancelAnimationFrame(drag.settleRaf);
        drag.settleRaf = null;
      }
    }
    // 先采集视口顶部锚点快照（绝对 scrollTop 目标），避免自动换行关闭导致文档变矮时
    // CM6 默认相对差值补偿与浏览器 scrollTop 截断叠加而弹回顶部
    const snapshot = view.scrollSnapshot();
    view.dispatch({
      effects: [
        comp.wrap.reconfigure(wordWrap ? EditorView.lineWrapping : []),
        snapshot,
      ],
    });
    if (wordWrap) {
      syncScrollThumbRef.current();
    }
  }, [wordWrap]);

  useEffect(() => {
    const view = viewRef.current;
    const comp = compartmentsRef.current;
    if (!view || !comp) return;
    view.dispatch({
      effects: [
        comp.gutter.reconfigure(buildLineNumberExtension(lineNumbers)),
        setDiagnosticsEffect.of(diagnosticsRef.current),
      ],
    });
  }, [lineNumbers]);

  useEffect(() => {
    const view = viewRef.current;
    const comp = compartmentsRef.current;
    if (!view || !comp) return;
    view.dispatch({
      effects: [
        comp.inlineDiag.reconfigure(buildInlineDiagExtension(inlineDiagnostics)),
        setDiagnosticsEffect.of(diagnosticsRef.current),
      ],
    });
  }, [inlineDiagnostics]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: setDiagnosticsEffect.of(diagnostics),
    });
  }, [diagnostics]);

  useEffect(() => {
    const view = viewRef.current;
    const comp = compartmentsRef.current;
    if (!view || !comp) return;
    view.dispatch({
      effects: comp.syntax.reconfigure(buildSyntaxExtension(syntaxHighlight)),
    });
  }, [syntaxHighlight]);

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
    if (appliedReadOnlyRef.current === readOnly) return;
    appliedReadOnlyRef.current = readOnly;
    const wasSearchOpen = searchPanelOpen(view.state);
    view.dispatch({
      effects: [
        comp.readOnly.reconfigure([
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
        ]),
        comp.search.reconfigure(createSearchExtRef.current(readOnly)),
      ],
    });
    if (wasSearchOpen) {
      closeSearchPanel(view);
      openSearchPanel(view);
    }
  }, [readOnly]);

  useEffect(() => {
    const view = viewRef.current;
    const comp = compartmentsRef.current;
    if (!view || !comp) return;
    if (appliedPlaceholderRef.current === placeholder) return;
    appliedPlaceholderRef.current = placeholder;
    view.dispatch({
      effects: comp.placeholder.reconfigure(placeholder ? cmPlaceholder(placeholder) : []),
    });
  }, [placeholder]);

  useImperativeHandle(ref, () => ({
    getText() {
      if (viewRef.current) return viewRef.current.state.doc.toString();
      return pendingTextRef.current ? pendingTextRef.current.text : initialText;
    },
    setText(text: string, options?: { resetHistory?: boolean; placeholder?: string }) {
      const view = viewRef.current;
      const comp = compartmentsRef.current;
      if (!view || !comp) {
        pendingTextRef.current = {
          text,
          placeholder: options?.placeholder !== undefined ? options.placeholder : pendingTextRef.current?.placeholder,
        };
        return;
      }
      pendingTextRef.current = null;
      const current = view.state.doc.toString();
      suppressChangeRef.current = true;
      try {
        const needsTextChange = current !== text;
        const effects: StateEffect<unknown>[] = [];
        if (options?.resetHistory) {
          effects.push(comp.history.reconfigure([]));
        }
        if (options?.placeholder !== undefined) {
          effects.push(comp.placeholder.reconfigure(options.placeholder ? cmPlaceholder(options.placeholder) : []));
        }
        if (needsTextChange || effects.length > 0) {
          view.dispatch({
            changes: needsTextChange ? { from: 0, to: view.state.doc.length, insert: text } : undefined,
            effects: effects.length > 0 ? effects : undefined,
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
    openSearch(options?: { replace?: boolean }) {
      const view = viewRef.current;
      if (!view) return;
      openSearchPanel(view);
      if (options?.replace && !readOnlyRef.current) {
        view.dom.dispatchEvent(new CustomEvent(EXPAND_REPLACE_EVENT));
      }
    },
    closeSearchIfOpen() {
      const view = viewRef.current;
      if (!view || !searchPanelOpen(view.state)) return false;
      closeSearchPanel(view);
      return true;
    },
    focus() {
      viewRef.current?.focus();
    },
  }), [initialText]);

  const flushDragScroll = () => {
    const view = viewRef.current;
    const track = vTrackRef.current;
    const thumb = vThumbRef.current;
    if (!view || !track || !thumb) return;
    const scroller = view.scrollDOM;
    const trackRect = track.getBoundingClientRect();
    const m = calcVScrollThumb(trackRect.height, scroller.clientHeight, scroller.scrollHeight);
    if (!m.visible) return;

    const drag = scrollDragRef.current;
    drag.trackTop = trackRect.top;
    drag.maxThumbTop = m.maxThumbTop;
    if (Math.abs(drag.thumbHeight - m.thumbHeight) > 0.5) {
      drag.thumbHeight = m.thumbHeight;
      thumb.style.height = `${m.thumbHeight}px`;
    }
    scroller.scrollTop = drag.frac >= 0.999 ? m.maxScroll : drag.frac * m.maxScroll;
  };

  const applyThumbPointer = (clientY: number, immediateScroll = false) => {
    const thumb = vThumbRef.current;
    if (!thumb) return;
    const drag = scrollDragRef.current;
    const clampedTop = Math.max(0, Math.min(drag.maxThumbTop, clientY - drag.trackTop - drag.offsetY));
    const frac = drag.maxThumbTop > 0 ? clampedTop / drag.maxThumbTop : 0;

    drag.frac = frac;
    thumb.style.transform = `translate3d(0, ${clampedTop}px, 0)`;

    if (immediateScroll) {
      if (drag.scrollRaf !== null) {
        cancelAnimationFrame(drag.scrollRaf);
        drag.scrollRaf = null;
      }
      flushDragScroll();
      return;
    }

    if (drag.scrollRaf === null) {
      drag.scrollRaf = requestAnimationFrame(() => {
        drag.scrollRaf = null;
        if (scrollDragRef.current.active) {
          flushDragScroll();
        }
      });
    }
  };

  const handleTrackPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const view = viewRef.current;
    const track = vTrackRef.current;
    const thumb = vThumbRef.current;
    if (!view || !track || !thumb) return;
    event.preventDefault();

    const scroller = view.scrollDOM;
    const trackRect = track.getBoundingClientRect();
    const thumbRect = thumb.getBoundingClientRect();
    const m = calcVScrollThumb(trackRect.height, scroller.clientHeight, scroller.scrollHeight);
    if (!m.visible) return;

    const hitThumb = event.target === thumb
      || (event.clientY >= thumbRect.top && event.clientY <= thumbRect.bottom);
    const offsetY = hitThumb
      ? event.clientY - thumbRect.top
      : m.thumbHeight / 2;

    const drag = scrollDragRef.current;
    drag.active = true;
    drag.offsetY = offsetY;
    drag.pointerId = event.pointerId;
    drag.trackTop = trackRect.top;
    drag.maxThumbTop = m.maxThumbTop;
    if (Math.abs(drag.thumbHeight - m.thumbHeight) > 0.5) {
      drag.thumbHeight = m.thumbHeight;
      thumb.style.height = `${m.thumbHeight}px`;
    }
    track.classList.add('is-dragging');
    track.setPointerCapture?.(event.pointerId);
    applyThumbPointer(event.clientY, true);
  };

  const handleTrackPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = scrollDragRef.current;
    if (!drag.active || drag.pointerId !== event.pointerId) return;
    applyThumbPointer(event.clientY);
  };

  const finishTrackDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = scrollDragRef.current;
    if (!drag.active || drag.pointerId !== event.pointerId) return;
    drag.active = false;
    drag.pointerId = -1;
    if (drag.scrollRaf !== null) {
      cancelAnimationFrame(drag.scrollRaf);
      drag.scrollRaf = null;
      flushDragScroll();
    }
    const track = vTrackRef.current;
    track?.classList.remove('is-dragging');
    if (track?.hasPointerCapture?.(event.pointerId)) {
      track.releasePointerCapture(event.pointerId);
    }
    // 松手后补一帧终态对齐（如拖到底部或折叠换行测完后的最终比例）
    if (drag.settleRaf !== null) cancelAnimationFrame(drag.settleRaf);
    const settledFrac = drag.frac;
    drag.settleRaf = requestAnimationFrame(() => {
      drag.settleRaf = null;
      const view = viewRef.current;
      if (!view) return;
      const scroller = view.scrollDOM;
      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      if (settledFrac >= 0.999) {
        scroller.scrollTop = maxScroll;
      }
      syncScrollThumbRef.current();
    });
  };

  return (
    <div
      ref={hostRef}
      className="chart-code-modal__cm-host"
      data-testid="chart-code-cm-host"
      data-word-wrap={wordWrap ? 'true' : 'false'}
      data-syntax-highlight={syntaxHighlight ? 'true' : 'false'}
    >
      {wordWrap && (
        <div
          ref={vTrackRef}
          className="chart-code-modal__vscroll-track"
          data-visible="false"
          aria-hidden="true"
          onPointerDown={handleTrackPointerDown}
          onPointerMove={handleTrackPointerMove}
          onPointerUp={finishTrackDrag}
          onPointerCancel={finishTrackDrag}
        >
          <div ref={vThumbRef} className="chart-code-modal__vscroll-thumb" />
        </div>
      )}
    </div>
  );
});

export default CodeMirrorBox;
