// issue 57 bug4：谱面快照语义相等 + 条件压栈——无变化的重复放置不再占用撤销栈。
// issue 221：对齐 source 自定义字段与 charge 属性保真，避免属性修改被历史去重吞掉。
import { describe, it, expect } from 'vitest';
import type { ChartNote } from '@/src/chart/types';
import { noteEqual, notesEqual, sourceEqual } from '@/src/chart/editing/NotesEqual';
import {
  createHistory, pushHistory, pushHistoryIfChanged, currentHistory, canRedo, undoHistory, redoHistory,
} from '@/src/chart/editing/History';
import { handleNoteReplacement } from '@/src/chart/editing/NoteReplacementRules';
import { buildNoteCode, applyNoteCode } from '@/src/chart/editing/NoteCodeOps';

const bpm0: ChartNote = { beat: 0, type: 'BPM', bpm: 120 };
const single = (beat: number, lane: number, extra: Partial<ChartNote> = {}): ChartNote =>
  ({ beat, lane, type: 'Single', ...extra } as ChartNote);

describe('sourceEqual（未知字段/自定义属性/跨类型字段）', () => {
  it('undefined 与空对象视为等价', () => {
    expect(sourceEqual(undefined, undefined)).toBe(true);
    expect(sourceEqual({}, undefined)).toBe(true);
    expect(sourceEqual(undefined, {})).toBe(true);
    expect(sourceEqual({}, {})).toBe(true);
  });

  it('相同键值与不同键序判定相等', () => {
    expect(sourceEqual({ a: 1, b: 'x' }, { b: 'x', a: 1 })).toBe(true);
    expect(sourceEqual({ a: [1, 2], b: { c: true } }, { a: [1, 2], b: { c: true } })).toBe(true);
  });

  it('字段增删改判定不等', () => {
    expect(sourceEqual({ a: 1 }, undefined)).toBe(false);
    expect(sourceEqual(undefined, { a: 1 })).toBe(false);
    expect(sourceEqual({ a: 1 }, { a: 2 })).toBe(false);
    expect(sourceEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
  });
});

describe('noteEqual（语义相等，键缺省 === 假值）', () => {
  it('subBeat 缺省 ≡ 0；键序不同也相等', () => {
    expect(noteEqual(single(4, 2), { type: 'Single', subBeat: 0, lane: 2, beat: 4 } as ChartNote)).toBe(true);
  });
  it('skill 缺省 ≡ false（重复放置 flick 判定为无变化）', () => {
    const a = single(4, 2, { flick: true }) as ChartNote;
    const b = { beat: 4, lane: 2, type: 'Single', flick: true, skill: false } as ChartNote;
    expect(noteEqual(a, b)).toBe(true);
  });
  it('标记/坐标/类型差异 → 不等', () => {
    expect(noteEqual(single(4, 2), single(4, 3))).toBe(false);
    expect(noteEqual(single(4, 2, { flick: true }), single(4, 2))).toBe(false);
    expect(noteEqual(single(4, 2, { skill: true }), single(4, 2, { flick: true }))).toBe(false);
    expect(noteEqual(single(4, 2), { beat: 4, lane: 2, type: 'LDirectional', length: 1 } as ChartNote)).toBe(false);
  });
  it('charge 属性差异 → 不等（issue 221）', () => {
    expect(noteEqual(single(4, 2), single(4, 2, { charge: true }))).toBe(false);
    expect(noteEqual(single(4, 2, { charge: true }), single(4, 2, { charge: false }))).toBe(false);
  });
  it('source 属性差异 → 不等（issue 221）', () => {
    const withCustom = single(4, 2, { source: { beat: 4, lane: 2, customAttr: 123 } });
    expect(noteEqual(single(4, 2), withCustom)).toBe(false);

    const withCrossType = single(4, 2, { source: { beat: 4, lane: 2, direction: 'Left', width: 2 } });
    expect(noteEqual(single(4, 2), withCrossType)).toBe(false);
    expect(noteEqual(withCustom, withCrossType)).toBe(false);

    const sameCrossType = single(4, 2, { source: { beat: 4, lane: 2, direction: 'Left', width: 2 } });
    expect(noteEqual(withCrossType, sameCrossType)).toBe(true);
  });
  it('方向键 length 差异 → 不等（length+1 是真实改动，不能被去重吞掉）', () => {
    expect(noteEqual(
      { beat: 4, lane: 2, type: 'LDirectional', length: 1 },
      { beat: 4, lane: 2, type: 'LDirectional', length: 2 },
    )).toBe(false);
  });
  it('滑条：结点顺序是连接语义，逐下标比较；Slide ≠ Long', () => {
    const c1 = { beat: 1, lane: 0 }, c2 = { beat: 2, lane: 3 };
    expect(noteEqual(
      { type: 'Slide', connections: [c1, c2] },
      { type: 'Slide', connections: [c1, c2] },
    )).toBe(true);
    expect(noteEqual(
      { type: 'Slide', connections: [c1, c2] },
      { type: 'Slide', connections: [c2, c1] },
    )).toBe(false);
    expect(noteEqual(
      { type: 'Slide', connections: [c1, c2] },
      { type: 'Long', connections: [c1, c2] },
    )).toBe(false);
    // 结点标记同口径：hidden 缺省 ≡ false
    expect(noteEqual(
      { type: 'Slide', connections: [{ ...c1, flick: true }, c2] },
      { type: 'Slide', connections: [{ ...c1, flick: true, hidden: false }, { ...c2, subBeat: 0 }] },
    )).toBe(true);
  });
  it('滑条结点 source / charge 差异 → 不等（issue 221）', () => {
    const c1 = { beat: 1, lane: 0 }, c2 = { beat: 2, lane: 3 };
    const withConnSource = {
      type: 'Slide' as const,
      connections: [{ ...c1, source: { beat: 1, lane: 0, custom: 'x' } }, c2],
    };
    expect(noteEqual({ type: 'Slide', connections: [c1, c2] }, withConnSource)).toBe(false);

    const withConnCharge = {
      type: 'Slide' as const,
      connections: [{ ...c1, charge: true }, c2],
    };
    expect(noteEqual({ type: 'Slide', connections: [c1, c2] }, withConnCharge)).toBe(false);
  });
  it('BPM/System 字段比较（含 source）', () => {
    expect(noteEqual(bpm0, { beat: 0, type: 'BPM', bpm: 120 })).toBe(true);
    expect(noteEqual(bpm0, { beat: 0, type: 'BPM', bpm: 180 })).toBe(false);
    expect(noteEqual(bpm0, { beat: 0, type: 'BPM', bpm: 120, source: { extra: 1 } })).toBe(false);
    expect(noteEqual(
      { beat: 0, type: 'System', data: 'a' },
      { beat: 0, type: 'System', data: 'a' },
    )).toBe(true);
    expect(noteEqual(
      { beat: 0, type: 'System', data: 'a' },
      { beat: 0, type: 'System', data: 'a', source: { extra: 1 } },
    )).toBe(false);
  });
});

describe('notesEqual + pushHistoryIfChanged（历史去重）', () => {
  it('引用相同数组恒等；长度不同不等', () => {
    const a = [bpm0, single(4, 2)];
    expect(notesEqual(a, a)).toBe(true);
    expect(notesEqual(a, [bpm0])).toBe(false);
  });

  it('与当前快照语义相等 → 不压栈且原样返回（不截断 redo 分支）', () => {
    let h = createHistory<ChartNote[]>([bpm0]);
    h = pushHistory(h, [bpm0, single(4, 2)]);
    const undone = undoHistory(h)!; // 回到 [bpm0]，redo 分支存在
    expect(canRedo(undone)).toBe(true);
    // 无操作：与当前快照（undo 后的 [bpm0]）内容一致但对象重建的新数组
    const noChange = currentHistory(undone).map(n => ({ ...n }));
    const after = pushHistoryIfChanged(undone, noChange, notesEqual);
    expect(after).toBe(undone); // 同一状态对象：栈与 index 均未动
    expect(canRedo(after)).toBe(true); // redo 分支保留
  });

  it('真实改动照常压栈', () => {
    let h = createHistory<ChartNote[]>([bpm0]);
    h = pushHistoryIfChanged(h, [bpm0, single(4, 2)], notesEqual);
    h = pushHistoryIfChanged(h, [bpm0, single(4, 2), single(8, 3)], notesEqual);
    expect(currentHistory(h)).toHaveLength(3);
  });

  it('仅修改自定义字段或跨类型属性（beat/lane 不变）→ 必须压栈，不能被历史去重吞掉（issue 221）', () => {
    let h = createHistory<ChartNote[]>([bpm0, single(4, 2)]);
    const withCustom = [bpm0, single(4, 2, { source: { beat: 4, lane: 2, customField: 'hello', width: 2 } })];
    h = pushHistoryIfChanged(h, withCustom, notesEqual);
    expect(h.stack).toHaveLength(2);
    expect(currentHistory(h)[1].source).toEqual({ beat: 4, lane: 2, customField: 'hello', width: 2 });
  });

  it('场景回归：同位置重复放置同一单键 → 一次 Ctrl+Z 即退掉该音符', () => {
    // 模拟放置链路：handleNoteReplacement（重复放置返回"内容相同的新数组"）→ pushHistoryIfChanged
    let h = createHistory<ChartNote[]>([bpm0]);
    let notes = currentHistory(h);
    for (let i = 0; i < 3; i++) {
      const r = handleNoteReplacement(notes, 4, 2, 0, 'single');
      expect(r.shouldReplace).toBe(true); // 规则本身仍走替换
      notes = r.newNotes;
      h = pushHistoryIfChanged(h, notes, notesEqual);
    }
    // 3 次点击只占 1 个历史位
    expect(h.stack).toHaveLength(2);
    // 撤销 1 次 → 该音符真正消失
    const undone = undoHistory(h)!;
    expect(currentHistory(undone)).toEqual([bpm0]);
  });

  it('issue 266：拖拽后的旧 source（含旧 beat/lane、已清除的 flick）经对象视图原样回写 → 相等、不压栈', () => {
    // 存量脏 source：拖拽前的 beat/lane 与已被清除的 flick 仍留在 source 里
    const dragged = single(9, 4, {
      source: { beat: 4, lane: 2, type: 'Single', flick: true, custom: 'x' },
    });
    const notes = [bpm0, dragged];
    const code = buildNoteCode(notes, { noteIndex: 1 })!;
    expect(code[0]).toMatchObject({ beat: 9, lane: 4, type: 'Single', custom: 'x' });
    expect((code[0] as { flick?: boolean }).flick).toBeUndefined();

    const applied = applyNoteCode(notes, { noteIndex: 1 }, code);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(noteEqual(dragged, applied.notes[1] as ChartNote)).toBe(true);

    const h = pushHistoryIfChanged(createHistory<ChartNote[]>(notes), applied.notes, notesEqual);
    expect(h.stack).toHaveLength(1); // 没有幽灵历史步
  });

  it('issue 266：滑条端点去标后的旧 source.flick 经结点视图原样回写 → 相等', () => {
    const conn = { beat: 2, lane: 2, source: { beat: 2, lane: 2, flick: true, custom: 'keep' } };
    const notes: ChartNote[] = [
      bpm0,
      { type: 'Slide', connections: [{ beat: 1, lane: 0 }, conn] },
    ];
    const code = buildNoteCode(notes, { noteIndex: 1, connIndex: 1 })!;
    expect((code[0] as { flick?: boolean }).flick).toBeUndefined();

    const applied = applyNoteCode(notes, { noteIndex: 1, connIndex: 1 }, code);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(noteEqual(notes[1], applied.notes[1])).toBe(true);
  });

  it('issue 266：镜像后的存量脏 source（旧 direction + 自定义字段）经整条对象视图回写 → 相等、不压栈', () => {
    // 旧版本镜像产物：LDirectional 的 source 仍留着原 RDirectional 的 direction
    const mirrored = {
      beat: 4, lane: 1, type: 'LDirectional', length: 2,
      source: { beat: 4, lane: 5, type: 'Directional', direction: 'Right', width: 2, custom: 'x' },
    } as ChartNote;
    const notes = [bpm0, mirrored];
    const code = buildNoteCode(notes, { noteIndex: 1 })!;
    expect(code[0]).toMatchObject({ type: 'Directional', direction: 'Left', custom: 'x' });

    const applied = applyNoteCode(notes, { noteIndex: 1 }, code);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(noteEqual(mirrored, applied.notes[1] as ChartNote)).toBe(true);

    const h = pushHistoryIfChanged(createHistory<ChartNote[]>(notes), applied.notes, notesEqual);
    expect(h.stack).toHaveLength(1);
  });

  it('issue 266：镜像后残留的旧 source.direction=Right 不再被当成改动', () => {
    const dirty = {
      beat: 2, lane: 3, type: 'LDirectional', length: 2,
      source: { direction: 'Right', custom: 'x' },
    } as ChartNote;
    const clean = {
      beat: 2, lane: 3, type: 'LDirectional', length: 2,
      source: { custom: 'x' },
    } as ChartNote;
    expect(noteEqual(dirty, clean)).toBe(true);
  });

  it('issue 266：净化的反向约束——Other→Right / 跨类型属性 / 自定义字段改动仍判定不等（221 零回退）', () => {
    const other = {
      beat: 2, lane: 3, type: 'RDirectional', length: 2,
      source: { direction: 'Other' },
    } as ChartNote;
    const right = { beat: 2, lane: 3, type: 'RDirectional', length: 2 } as ChartNote;
    expect(noteEqual(other, right)).toBe(false);

    const h = pushHistoryIfChanged(createHistory<ChartNote[]>([bpm0, other]), [bpm0, right], notesEqual);
    expect(h.stack).toHaveLength(2); // 真实改动正常压栈

    expect(noteEqual(
      single(4, 2, { source: { direction: 'Left', width: 2 } }),
      single(4, 2, { source: { direction: 'Left', width: 3 } }),
    )).toBe(false);

    expect(noteEqual(
      single(1, 1, { source: { custom: 'a' } }),
      single(1, 1, { source: { custom: 'b' } }),
    )).toBe(false);
  });

  it('超出 cap 后撤销/重做仍对齐，去重不被 cap 破坏', () => {
    const cap = 3;
    let h = createHistory<ChartNote[]>([bpm0]);
    h = pushHistoryIfChanged(h, [bpm0, single(1, 0)], notesEqual, cap);
    h = pushHistoryIfChanged(h, [bpm0, single(1, 0)], notesEqual, cap);
    h = pushHistoryIfChanged(h, [bpm0, single(2, 0)], notesEqual, cap);
    h = pushHistoryIfChanged(h, [bpm0, single(3, 0)], notesEqual, cap);
    expect(h.stack).toHaveLength(3);
    const u1 = undoHistory(h)!;
    const u2 = undoHistory(u1)!;
    expect(currentHistory(u1)).toEqual([bpm0, single(2, 0)]);
    expect(currentHistory(u2)).toEqual([bpm0, single(1, 0)]);
    expect(undoHistory(u2)).toBeNull();
    const r1 = redoHistory(u2)!;
    const r2 = redoHistory(r1)!;
    expect(currentHistory(r1)).toEqual([bpm0, single(2, 0)]);
    expect(currentHistory(r2)).toEqual([bpm0, single(3, 0)]);
    expect(canRedo(r2)).toBe(false);
  });
});
