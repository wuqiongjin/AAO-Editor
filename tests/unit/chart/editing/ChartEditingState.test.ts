// 05 票 · 谱面代码保真的**语义**（不只是函数）：Apply 置位、改音符即作废、撤销跨过 Apply 不回退、
// 切工程从记录恢复。
//
// 这些语义活在编辑态（notes 历史栈 + 保真，**同一个 state 对象**）里，所以由纯模块单测钉死；
// 「EditingProvider 的改 notes 入口只经本模块」这条接线由 tests/static/ChartCodeFidelityWiring.test.ts 看守。
import { describe, it, expect } from 'vitest';
import {
  createChartEditingState, commitNotes, replaceTopNotes, undoNotes, redoNotes,
  applyChartCode, resetChartEditingState, type ChartEditingState,
} from '@/src/chart/editing/ChartEditingState';
import {
  EMPTY_CHART_CODE_FIDELITY, chartCodeProjectionText, convertChartCodeToNotes,
  convertNotesToChartCode, parseCodeText,
} from '@/src/chart/editing/ChartConverter';
import { createHistory, currentHistory, canRedo } from '@/src/chart/editing/History';
import { clickOps, boxSelectOps, execMirrorOps } from '@/src/chart/editing/ToolActionMatrix';
import type { ChartNote, SelectionItem } from '@/src/chart/types';

/** Apply 留下的源文本：带未知字段与原始排版（保真的意义就在这两样上） */
const SOURCE = '[\n  {"beat": 0, "type": "BPM", "bpm": 120, "unknown": "留着我"}\n]';
const BPM0: ChartNote[] = [{ beat: 0, type: 'BPM', bpm: 120 }];
const WITH_SINGLE: ChartNote[] = [...BPM0, { beat: 1, lane: 2, type: 'Single' }];

/** 已 Apply 的编辑态（画布仍是 BPM0，保真 = 源文本 + pristine） */
const appliedState = (): ChartEditingState => applyChartCode(createChartEditingState(BPM0), BPM0, SOURCE);

/** 画布快照 → 弹窗显示的那份代码 → 解析回音符（整份 Apply 的真实路径：顺序 = 代码顺序） */
const codeRoundTrip = (notes: ChartNote[]): ChartNote[] => {
  const parsed = parseCodeText(chartCodeProjectionText(notes));
  if (!parsed.ok) throw new Error(`投影文本应通过校验：${JSON.stringify(parsed.errors)}`);
  return convertChartCodeToNotes(parsed.code);
};

/** 插入顺序 ≠ beat 顺序的混合快照（含滑条；整份代码视图会把它按 beat 重排展示） */
const UNSORTED: ChartNote[] = [
  { beat: 4, lane: 1, type: 'Single' },
  { beat: 0, type: 'BPM', bpm: 120 },
  { beat: 1, lane: 2, type: 'Single' },
  { type: 'Slide', connections: [{ beat: 2, lane: 0 }, { beat: 2.5, lane: 1 }] },
];

describe('05 · 保真 = 编辑态的一个字段（与 notes 同一次写）', () => {
  it('新谱面：无源文本、pristine 为假', () => {
    expect(createChartEditingState(BPM0).fidelity).toEqual(EMPTY_CHART_CODE_FIDELITY);
  });

  it('Apply → 回写画布与置位**同一次转移**：pristine = true 且文本 = 源文本', () => {
    const state = applyChartCode(createChartEditingState(BPM0), WITH_SINGLE, SOURCE);
    expect(state.fidelity).toEqual({ text: SOURCE, pristine: true });
    expect(currentHistory(state.history)).toEqual(WITH_SINGLE);
  });

  it('改音符（画布编辑 / setNotes 同一条提交路径）→ pristine = false，源文本留着但不再作数', () => {
    const edited = commitNotes(appliedState(), WITH_SINGLE);
    expect(edited.fidelity).toEqual({ text: SOURCE, pristine: false });
    expect(currentHistory(edited.history)).toEqual(WITH_SINGLE);
  });

  it('撤销 / 重做 → pristine = false，且**不还原**旧值（撤销跨过 Apply 也不回退成 true）', () => {
    const edited = commitNotes(appliedState(), WITH_SINGLE);

    const undone = undoNotes(edited);
    expect(currentHistory(undone.history)).toEqual(BPM0);
    expect(undone.fidelity).toEqual({ text: SOURCE, pristine: false });
    // 再往后撤同样不还原（保真不进快照栈，没有"撤销回退到 pristine"这回事）
    expect(undoNotes(undone).fidelity.pristine).toBe(false);

    const redone = redoNotes(undone);
    expect(currentHistory(redone.history)).toEqual(WITH_SINGLE);
    expect(redone.fidelity.pristine).toBe(false);
  });

  it('没有可撤销 / 可重做的步也照样作废（照旧语义：作废是无条件的）', () => {
    expect(undoNotes(appliedState()).fidelity.pristine).toBe(false);
    expect(redoNotes(appliedState()).fidelity.pristine).toBe(false);
  });

  it('无操作编辑不占栈位（issue 57 bug4），但 pristine 照样作废', () => {
    const applied = appliedState();
    const noop = commitNotes(applied, BPM0);
    expect(noop.history).toBe(applied.history);
    expect(noop.fidelity).toEqual({ text: SOURCE, pristine: false });
  });

  it('状态无变化时原样返回（不给 React 制造空更新）', () => {
    const fresh = createChartEditingState(BPM0);
    expect(commitNotes(fresh, BPM0)).toBe(fresh);
    expect(undoNotes(fresh)).toBe(fresh);
    expect(redoNotes(fresh)).toBe(fresh);
  });

  it('replaceTopNotes（issue 294）：原子替换栈顶快照，栈深不变、同步作废 pristine，index=0 时退化压栈', () => {
    const alt: ChartNote[] = [...BPM0, { beat: 2, lane: 4, type: 'Single' }];
    const step1 = commitNotes(appliedState(), WITH_SINGLE);
    expect(step1.history.stack).toHaveLength(2);
    expect(step1.history.index).toBe(1);

    const replaced = replaceTopNotes(step1, alt);
    expect(replaced.history.stack).toHaveLength(2);
    expect(replaced.history.index).toBe(1);
    expect(currentHistory(replaced.history)).toEqual(alt);
    expect(replaced.fidelity.pristine).toBe(false);
    // 撤销一次直接回到 BPM0
    expect(currentHistory(undoNotes(replaced).history)).toEqual(BPM0);

    // index === 0 时安全退化为压栈，同时作废 pristine
    const fromRoot = replaceTopNotes(appliedState(), WITH_SINGLE);
    expect(fromRoot.history.stack).toHaveLength(2);
    expect(fromRoot.history.index).toBe(1);
    expect(fromRoot.fidelity.pristine).toBe(false);
  });

  it('切工程 / 切谱面 → 从记录恢复 (text, pristine)；记录没有保真即未保真', () => {
    const restored = resetChartEditingState(createHistory(WITH_SINGLE), { text: SOURCE, pristine: true });
    expect(restored.fidelity).toEqual({ text: SOURCE, pristine: true });
    expect(currentHistory(restored.history)).toEqual(WITH_SINGLE);

    // 新谱面 / 缺字段的旧记录：不会因为 undefined 被当成"保真"
    expect(resetChartEditingState(createHistory(BPM0)).fidelity).toEqual(EMPTY_CHART_CODE_FIDELITY);
    expect(resetChartEditingState(createHistory(BPM0), null).fidelity).toEqual(EMPTY_CHART_CODE_FIDELITY);
    expect(resetChartEditingState(createHistory(BPM0), { text: null, pristine: false }).fidelity.pristine).toBe(false);
  });
});

// issue 267：整份代码视图按 beat 排序展示；一字不改点「应用」只是**跨 beat 顺序不同**，
// 不得重排画布数组 / 占撤销栈位 / 截断 redo。同 beat 顶层顺序与滑条 connections 走序仍是语义。
describe('issue 267 · 整份代码原样应用 = 仅跨 beat 顺序不同', () => {
  it('原样应用 → 不压历史、当前快照保持原数组引用', () => {
    const state = createChartEditingState(UNSORTED);
    const text = chartCodeProjectionText(UNSORTED);
    const applied = applyChartCode(state, codeRoundTrip(UNSORTED), text);

    expect(applied.history).toBe(state.history);
    expect(currentHistory(applied.history)).toBe(UNSORTED);
    expect(applied.fidelity).toEqual({ text, pristine: true });
  });

  it('跨 beat 重排 + 内容不变（手写乱序）→ 不压栈，保留旧顺序', () => {
    const state = createChartEditingState(UNSORTED);
    const applied = applyChartCode(state, [...UNSORTED].reverse(), 'x');

    expect(applied.history).toBe(state.history);
    expect(currentHistory(applied.history)).toBe(UNSORTED);
  });

  it('真实新增音符 → 正常压栈并采用代码顺序', () => {
    const state = createChartEditingState(UNSORTED);
    const next = codeRoundTrip([...UNSORTED, { beat: 3, lane: 5, type: 'Single' }]);
    const applied = applyChartCode(state, next, 'x');

    expect(applied.history).not.toBe(state.history);
    expect(currentHistory(applied.history)).toBe(next);
  });

  it('同 beat 两条不同 BPM 互换 → 判真实改动（同拍顺序决定生效值）', () => {
    const before: ChartNote[] = [
      { beat: 4, type: 'BPM', bpm: 120 },
      { beat: 4, type: 'BPM', bpm: 240 },
    ];
    const after: ChartNote[] = [
      { beat: 4, type: 'BPM', bpm: 240 },
      { beat: 4, type: 'BPM', bpm: 120 },
    ];
    const state = createChartEditingState(before);
    const applied = applyChartCode(state, after, 'x');

    expect(applied.history).not.toBe(state.history);
    expect(currentHistory(applied.history)).toBe(after);
  });

  it('滑条同拍结点顺序变化 → 判真实改动（connection 走序是作者点序）', () => {
    const before: ChartNote[] = [{
      type: 'Slide',
      connections: [{ beat: 1, lane: 1 }, { beat: 1, lane: 2 }, { beat: 2, lane: 3 }],
    }];
    const after: ChartNote[] = [{
      type: 'Slide',
      connections: [{ beat: 1, lane: 2 }, { beat: 1, lane: 1 }, { beat: 2, lane: 3 }],
    }];
    const state = createChartEditingState(before);
    const applied = applyChartCode(state, after, 'x');

    expect(applied.history).not.toBe(state.history);
    expect(currentHistory(applied.history)).toBe(after);
  });

  it('完全相同的重复音符 + 跨 beat 重排 → 判无变化', () => {
    const a: ChartNote = { beat: 1, lane: 2, type: 'Single' };
    const b: ChartNote = { beat: 2, lane: 2, type: 'Single' };
    const state = createChartEditingState([a, a, b, b]);
    const applied = applyChartCode(state, [b, a, b, a], 'x');

    expect(applied.history).toBe(state.history);
    expect(currentHistory(applied.history)).toEqual([a, a, b, b]);
  });

  it('先撤销再原样应用 → 不截断 redo 分支', () => {
    const undone = undoNotes(commitNotes(createChartEditingState(BPM0), WITH_SINGLE));
    expect(canRedo(undone.history)).toBe(true);

    const applied = applyChartCode(undone, codeRoundTrip(currentHistory(undone.history)), 'x');
    expect(applied.history).toBe(undone.history);
    expect(canRedo(applied.history)).toBe(true);
  });

  it('Opaque 的 source 带 connections → 排序键取首连接点（与代码视图同口径）', () => {
    const opaque: ChartNote = {
      type: 'Opaque', sourceType: 'X', beat: 10,
      source: { type: 'X', beat: 10, connections: [{ beat: 2, lane: 0 }] },
    };
    const single: ChartNote = { beat: 10, lane: 0, type: 'Single' };
    const state = createChartEditingState([single, opaque]); // 插入序与代码序（opaque 在前）相反
    // Opaque（未知 type）过不了整份代码校验，这里直接走序列化口径验证排序键
    const applied = applyChartCode(state, convertChartCodeToNotes(convertNotesToChartCode([single, opaque])), 'x');

    expect(applied.history).toBe(state.history);
  });
});

// issue 273：左右翻转的空操作（第 3 轨自对称）不得无条件提交 setNotes 作废 pristine。
// 动作层（矩阵 op）负责"无变化不发 setNotes"；这里按真实派发方式（只执行 op）钉死编辑态结果。
describe('issue 273 · 左右翻转空操作不作废谱面代码源保真', () => {
  const sel: SelectionItem[] = [
    { kind: 'note', noteIndex: 1 },
    { kind: 'note', noteIndex: 2 },
  ];
  it('lane = 3 单键 / 第 3 轨自对称直滑条：单击 / 框选 / Ctrl+Q 均不发 setNotes，pristine 保持 true', () => {
    const notes: ChartNote[] = [
      { beat: 0, type: 'BPM', bpm: 120 },
      { beat: 1, lane: 3, type: 'Single' },
      { type: 'Slide', connections: [{ beat: 2, lane: 3 }, { beat: 3, lane: 3 }] },
    ];
    const source = chartCodeProjectionText(notes);
    const opSets = [
      clickOps({
        tool: 'mirror', notes, hit: sel[0]!, selectedItems: sel, pos: { beat: 1, lane: 3 },
        slideBuffer: null, lastBpm: 120, clipboard: [], chartEndBeat: 1e9, beatDisplay: 4,
      }),
      boxSelectOps('mirror', notes, sel, [], null, 4),
      execMirrorOps({ notes, selectedItems: sel, beatDisplay: 4 }),
    ];
    for (const ops of opSets) {
      expect(ops.some(o => o.t === 'setNotes')).toBe(false);
      let state = applyChartCode(createChartEditingState(notes), notes, source);
      for (const op of ops) if (op.t === 'setNotes') state = commitNotes(state, op.notes);
      expect(state.fidelity).toEqual({ text: source, pristine: true });
    }
  });
});
