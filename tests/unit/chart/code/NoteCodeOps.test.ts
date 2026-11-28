// 对象视图（单音符 / 滑条结点）的初值投影与回写（issue 59 §4 / §5）逐条锁表。
import { describe, test, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { buildNoteCode, applyNoteCode, noteCodeTargetForHit, noteViewCodeToJSON, coerceNoteViewCode, validateNoteViewCodeText, buildBpmGroupCode, applyBpmGroupCode, bpmGroupCodeToJSON, bpmGroupSnapshotText, coerceBpmGroupCode, validateBpmGroupCodeText, type NoteCodeTarget, type BpmGroupTarget } from '@/src/chart/editing/NoteCodeOps';
import { convertNotesToChartCode, type ChartCodeNote } from '@/src/chart/editing/ChartConverter';
import { createChartEditingState, commitNotes } from '@/src/chart/editing/ChartEditingState';
import { currentHistory } from '@/src/chart/editing/History';
import type { ChartNote, SlideNote } from '@/src/chart/types';
import { repoRoot } from '@/tests/support/source';

// 注：谱面代码格式不携带 subBeat，故样例一律不带 subBeat（带的话往返本就会丢，见专项用例）
const bpm = (beat: number, v: number): ChartNote => ({ type: 'BPM', beat, bpm: v });
const single = (beat: number, lane: number, extra: { flick?: boolean; skill?: boolean } = {}): ChartNote =>
    ({ type: 'Single', beat, lane, ...extra });
const slide = (conns: { beat: number; lane: number; subBeat?: number; hidden?: boolean; flick?: boolean; skill?: boolean }[]): ChartNote =>
    ({ type: 'Slide', connections: conns.map(c => ({ ...c })) });

const notes: ChartNote[] = [bpm(0, 120), single(1, 2), slide([{ beat: 4, lane: 1 }, { beat: 5, lane: 3 }, { beat: 6, lane: 5 }])];
const whole = (noteIndex: number): NoteCodeTarget => ({ noteIndex });
const node = (noteIndex: number, connIndex: number): NoteCodeTarget => ({ noteIndex, connIndex });

// ══════════════════ §4 初值 ══════════════════
describe('§4 buildNoteCode 初值', () => {
    test('整条单键 = 权威格式（含 flick/skill）', () => {
        const ns: ChartNote[] = [single(2, 3, { flick: true, skill: true })];
        expect(buildNoteCode(ns, whole(0))).toEqual([{ beat: 2, lane: 3, type: 'Single', flick: true, skill: true }]);
    });

    test('整条 Slide/Long = 权威格式，不展开', () => {
        expect(buildNoteCode(notes, whole(2))).toEqual([{
            type: 'Slide',
            connections: [{ beat: 4, lane: 1 }, { beat: 5, lane: 3 }, { beat: 6, lane: 5 }],
        }]);
    });

    test('BPM 音符 = 其自身代码（BPM 也是谱面代码里的一条音符）', () => {
        expect(buildNoteCode(notes, whole(0))).toEqual([{ beat: 0, type: 'BPM', bpm: 120 }]);
    });

    test('滑条结点 = 独立形态投影，type 恒 Single，flick/skill/hidden 如实映射', () => {
        const ns: ChartNote[] = [slide([
            { beat: 1, lane: 0 },
            { beat: 2, lane: 3, hidden: true, skill: true },
            { beat: 3, lane: 6, flick: true },
        ])];
        expect(buildNoteCode(ns, node(0, 1))).toEqual([{ beat: 2, lane: 3, type: 'Single', hidden: true, skill: true }]);
        expect(buildNoteCode(ns, node(0, 2))).toEqual([{ beat: 3, lane: 6, type: 'Single', flick: true }]);
    });

    test('滑条结点携带 source 自定义属性或跨类型属性 → 初值投影包含这些属性（issue 221）', () => {
        const ns: ChartNote[] = [{
            type: 'Slide',
            connections: [
                { beat: 1, lane: 0, source: { beat: 1, lane: 0, customField: 'hello', width: 2 } },
                { beat: 2, lane: 3 },
            ],
        }];
        expect(buildNoteCode(ns, node(0, 0))).toEqual([
            { beat: 1, lane: 0, type: 'Single', customField: 'hello', width: 2 },
        ]);
    });

    test('目标不存在 / 非滑条给结点下标 → null；System 整条可投影', () => {
        expect(buildNoteCode(notes, whole(99))).toBeNull();
        expect(buildNoteCode(notes, node(99, 0))).toBeNull();
        expect(buildNoteCode(notes, node(1, 0))).toBeNull(); // 单键不是滑条
        expect(buildNoteCode(notes, node(2, 9))).toBeNull(); // 结点越界
        expect(buildNoteCode([{ type: 'System', beat: 0, data: 'x' }], whole(0)))
            .toEqual([{ beat: 0, type: 'System', data: 'x' }]);
    });
});

// ══════════════════ §5 回写·整条 ══════════════════
describe('§5 applyNoteCode 整条音符', () => {
    test('合法单键改动 → 只替换该 noteIndex，其余不动', () => {
        const r = applyNoteCode(notes, whole(1), [{ beat: 9, lane: 4, type: 'Single', flick: true }]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.notes).toHaveLength(3);
        expect(r.notes[0]).toBe(notes[0]);
        expect(r.notes[1]).toMatchObject({ type: 'Single', beat: 9, lane: 4, flick: true });
        expect(r.notes[2]).toBe(notes[2]);
    });

    test('整条 Slide 合法改写成 Single → 回写后为单键（§1.2 允许的合法编辑）', () => {
        const r = applyNoteCode(notes, whole(2), [{ beat: 4, lane: 1, type: 'Single' }]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.notes[2]).toMatchObject({ type: 'Single', beat: 4, lane: 1 });
    });

    test('0 条 / 多条 → 报错不回写', () => {
        expect(applyNoteCode(notes, whole(1), []).ok).toBe(false);
        const two = applyNoteCode(notes, whole(1), [{ beat: 1, lane: 1, type: 'Single' }, { beat: 2, lane: 2, type: 'Single' }]);
        expect(two.ok).toBe(false);
        if (!two.ok) expect(two.errors[0].noteIndex).toBe(-1);
    });

    test('Slide 只有 1 个结点 → 允许回写（issue 106：不拒、也不静默退化，画布按单键形态显示）', () => {
        const r = applyNoteCode(notes, whole(1), [{ type: 'Slide', connections: [{ beat: 1, lane: 1 }] }]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect((r.notes[1] as SlideNote).connections).toHaveLength(1);
    });

    test('把 beat 0 的 BPM 移到其它拍 → 允许（beat 0 不再特殊，谱面仍有 BPM）', () => {
        const r = applyNoteCode(notes, whole(0), [{ beat: 4, type: 'BPM', bpm: 150 }]);
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.notes[0]).toEqual({ type: 'BPM', beat: 4, bpm: 150 });
    });

    test('把 beat 0 的 BPM 改成单键、但还有其它 BPM → 允许', () => {
        const ns: ChartNote[] = [bpm(0, 120), bpm(8, 150), single(1, 2)];
        const r = applyNoteCode(ns, whole(0), [{ beat: 0, lane: 0, type: 'Single' }]);
        expect(r.ok).toBe(true);
    });

    test('把 beat 0 的 BPM 改成单键、且它是最后一条 BPM → 拒绝（lostBpm）', () => {
        const r = applyNoteCode(notes, whole(0), [{ beat: 0, lane: 0, type: 'Single' }]);
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.errors[0].reason).toContain('最后一条 BPM');
    });

    test('原本就没有第 0 拍 BPM 时，不做追究（不把既有脏数据当成新错误）', () => {
        const ns: ChartNote[] = [single(1, 1)];
        const r = applyNoteCode(ns, whole(0), [{ beat: 1, lane: 5, type: 'Single' }]);
        expect(r.ok).toBe(true);
    });

    // issue 62 Q2b：至少一条 BPM 是数据有效性 —— 对象视图也不能把最后一条 BPM 改没
    test('改动会让最后一条 BPM（非 beat 0）消失 → 报错不回写', () => {
        const ns: ChartNote[] = [bpm(20, 180), single(21, 1)];
        const r = applyNoteCode(ns, whole(0), [{ beat: 20, type: 'Single', lane: 1 }]);
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.errors[0].reason).toContain('最后一条 BPM');
    });

    // issue 103 / ADR-0010 结论 8：对象视图按**片段**校验（跳过整谱上下文规则），
    // 否则"把中途某条 BPM 改成负值"会被误判成末条负值，堵死"用代码创建倒流区"的路。
    test('把中途 BPM 改成负值 → 允许回写（片段口径）', () => {
        const ns: ChartNote[] = [bpm(0, 120), bpm(4, 120), bpm(8, 120)];
        const mid = applyNoteCode(ns, whole(1), [{ beat: 4, type: 'BPM', bpm: -225 }]);
        expect(mid.ok).toBe(true);
        if (mid.ok) expect(mid.notes[1]).toEqual({ type: 'BPM', beat: 4, bpm: -225 });
    });

    // issue 63 P3：对象视图**不拦**「整谱首条 BPM 为负」（负值数字换色即警示）；
    // 导入 / 完整代码编辑器 Apply / applyChartCodeText 才按整谱拒绝。
    test('把整谱首条 BPM 改成负值 → 允许回写（编辑面不拦，issue 63 P3）', () => {
        const ns: ChartNote[] = [bpm(0, 120), bpm(4, 120), bpm(8, 120)];
        const head = applyNoteCode(ns, whole(0), [{ beat: 0, type: 'BPM', bpm: -120 }]);
        expect(head.ok).toBe(true);
        if (head.ok) expect(head.notes[0]).toEqual({ type: 'BPM', beat: 0, bpm: -120 });
    });
});

// ══════════════════ §5 回写·结点 ══════════════════
describe('§5 applyNoteCode 滑条结点', () => {
    test('只接受 type:"Single"（Directional / Slide 一律报错不回写）', () => {
        const directional: ChartCodeNote = { beat: 5, lane: 3, type: 'Directional', direction: 'Left', width: 2 };
        const r = applyNoteCode(notes, node(2, 1), [directional]);
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.errors[0]).toMatchObject({ noteIndex: 2, connIndex: 1, field: 'type' });

        const asSlide = applyNoteCode(notes, node(2, 1), [{ type: 'Slide', connections: [{ beat: 1, lane: 1 }, { beat: 2, lane: 2 }] }]);
        expect(asSlide.ok).toBe(false);
    });

    test('写回 beat/lane/flick/skill/hidden；subBeat 代码侧无从表达 → 保留原值', () => {
        const ns: ChartNote[] = [slide([{ beat: 1, lane: 0 }, { beat: 2, lane: 3, subBeat: 0.5 }, { beat: 3, lane: 6 }])];
        const r = applyNoteCode(ns, node(0, 1), [{ beat: 7, lane: 2, type: 'Single', flick: true }]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const conns = (r.notes[0] as SlideNote).connections;
        expect(conns[1]).toMatchObject({ beat: 7, lane: 2, flick: true, subBeat: 0.5 });
        expect(conns[0]).toEqual(ns[0] && (ns[0] as SlideNote).connections[0]);
        expect(conns[2]).toEqual((ns[0] as SlideNote).connections[2]);
    });

    test('省略 flick/skill/hidden = 清除（不静默忽略）', () => {
        const ns: ChartNote[] = [slide([{ beat: 1, lane: 0 }, { beat: 2, lane: 3, hidden: true, skill: true }, { beat: 3, lane: 6 }])];
        const r = applyNoteCode(ns, node(0, 1), [{ beat: 2, lane: 3, type: 'Single' }]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const conn = (r.notes[0] as SlideNote).connections[1];
        expect(conn.hidden).toBeUndefined();
        expect(conn.skill).toBeUndefined();
    });

    test('有限越界 lane 可回写（ADR-0014）', () => {
        const r = applyNoteCode(notes, node(2, 1), [{ beat: 5, lane: 9, type: 'Single' }]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect((r.notes[2] as SlideNote).connections[1].lane).toBe(9);
    });

    test('首/尾结点写 hidden:true → 允许回写（issue 106：不再由代码视图拦，画布投影掐首尾 hidden）', () => {
        for (const ci of [0, 2]) {
            const r = applyNoteCode(notes, node(2, ci), [{ beat: 5, lane: 3, type: 'Single', hidden: true }]);
            expect(r.ok).toBe(true);
            if (!r.ok) continue;
            expect((r.notes[2] as SlideNote).connections[ci].hidden).toBe(true);
        }
    });

    test('中间结点写 hidden:true → 合法（hidden 正是中间结点的语义）', () => {
        const r = applyNoteCode(notes, node(2, 1), [{ beat: 5, lane: 3, type: 'Single', hidden: true }]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect((r.notes[2] as SlideNote).connections[1].hidden).toBe(true);
    });

    test('滑条结点回写自定义属性与跨类型属性 → 保留在 connection.source 且不污染 type（issue 221）', () => {
        const ns: ChartNote[] = [
            { beat: 0, type: 'BPM', bpm: 120 },
            {
                type: 'Slide',
                connections: [
                    { beat: 1, lane: 2 },
                    { beat: 2, lane: 3 },
                ],
            },
        ];
        const r = applyNoteCode(ns, node(1, 0), [
            { beat: 1, lane: 2, type: 'Single', customField: 123, direction: 'Left', width: 2 } as any,
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const conn = (r.notes[1] as SlideNote).connections[0];
        expect(conn.source).toEqual({
            beat: 1, lane: 2, customField: 123, direction: 'Left', width: 2,
        });
        // 导出检验：不能把 type:"Single" 写入 Slide 的 connection
        const back = convertNotesToChartCode(r.notes);
        const backSlide = back[1] as any;
        expect(backSlide.connections[0]).toEqual({
            beat: 1, lane: 2, customField: 123, direction: 'Left', width: 2,
        });
        expect(backSlide.connections[0].type).toBeUndefined();
    });

    test('滑条结点若删除了自定义属性 → 回写后 source 被清除（issue 221）', () => {
        const ns: ChartNote[] = [
            { beat: 0, type: 'BPM', bpm: 120 },
            {
                type: 'Slide',
                connections: [
                    { beat: 1, lane: 2, source: { beat: 1, lane: 2, customField: 123 } },
                    { beat: 2, lane: 3 },
                ],
            },
        ];
        // 仅保留标准 Single 字段
        const r = applyNoteCode(ns, node(1, 0), [{ beat: 1, lane: 2, type: 'Single' }]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const conn = (r.notes[1] as SlideNote).connections[0];
        expect(conn.source).toBeUndefined();
    });

    test('目标音符/结点不存在 → 报错不回写', () => {
        expect(applyNoteCode(notes, node(99, 0), [{ beat: 1, lane: 1, type: 'Single' }]).ok).toBe(false);
        expect(applyNoteCode(notes, node(2, 9), [{ beat: 1, lane: 1, type: 'Single' }]).ok).toBe(false);
        expect(applyNoteCode(notes, node(1, 0), [{ beat: 1, lane: 1, type: 'Single' }]).ok).toBe(false);
    });
});

// ══════════════════ 往返不变 ══════════════════
describe('对象视图往返', () => {
    test('初值原样回写 → 谱面不变（整条与结点两路）', () => {
        for (const target of [whole(1), whole(2), node(2, 0), node(2, 1)] as NoteCodeTarget[]) {
            const code = buildNoteCode(notes, target);
            expect(code).not.toBeNull();
            const r = applyNoteCode(notes, target, code as ChartCodeNote[]);
            expect(r.ok).toBe(true);
            if (!r.ok) continue;
            expect(r.notes).toEqual(notes);
        }
    });
});

// ══════════════════ issue 93 · 子段代码层 ══════════════════
// 段 = SlideSegments 逻辑段口径（跨 hidden）；段代码 = 该段材质化为**独立 Slide**（含段内 hidden，
// 与复制/剪贴板同口径）、绝对 beat；回写 = 段 connections 整体替换回宿主（用户 2026-09-12 拍板可编辑）。

const segTarget = (noteIndex: number, start: number, end: number): NoteCodeTarget =>
    ({ noteIndex, span: { start, end } });

describe('issue 93 · buildSegmentCode 子段初值', () => {
    // [A, H, B, C]：两段 = A→H→B（实下标 0..2）、B→C（2..3）
    const segNotes: ChartNote[] = [bpm(0, 120), slide([
        { beat: 4, lane: 1 },
        { beat: 5, lane: 3, hidden: true },
        { beat: 6, lane: 4 },
        { beat: 8, lane: 6, flick: true },
    ])];

    test('段1（A→B，跨 hidden）= 独立 Slide 代码：绝对 beat、hidden 如实保留', () => {
        expect(buildNoteCode(segNotes, segTarget(1, 0, 2))).toEqual([{
            type: 'Slide',
            connections: [
                { beat: 4, lane: 1 },
                { beat: 5, lane: 3, hidden: true },
                { beat: 6, lane: 4 },
            ],
        }]);
    });

    test('段2（B→C）= 两结点独立 Slide，flick 保留', () => {
        expect(buildNoteCode(segNotes, segTarget(1, 2, 3))).toEqual([{
            type: 'Slide',
            connections: [{ beat: 6, lane: 4 }, { beat: 8, lane: 6, flick: true }],
        }]);
    });

    test('span + connIndex 并存 = 结点入口的 trail 形态 → 仍走结点投影（默认结点视图）', () => {
        expect(buildNoteCode(segNotes, { noteIndex: 1, connIndex: 2, span: { start: 0, end: 2 } }))
            .toEqual([{ beat: 6, lane: 4, type: 'Single' }]);
    });

    test('段区间失效 / 不足 2 结点 / 非滑条 → null（弹窗据此自动关闭）', () => {
        expect(buildNoteCode(segNotes, segTarget(1, 2, 9))).toBeNull();
        expect(buildNoteCode(segNotes, segTarget(1, 0, 0))).toBeNull();
        expect(buildNoteCode(segNotes, segTarget(0, 0, 1))).toBeNull(); // BPM
    });
});

describe('issue 93 · applySegmentCode 子段回写（可编辑回写）', () => {
    const segNotes: ChartNote[] = [bpm(0, 120), slide([
        { beat: 4, lane: 1, subBeat: 1 },
        { beat: 5, lane: 3, subBeat: 0, hidden: true },
        { beat: 6, lane: 4, subBeat: 2 },
        { beat: 8, lane: 6, subBeat: 2 },
    ])];

    test('应用 = 段整体替换：段内结点改写、段外结点不动、subBeat 结点数一致时逐结点保留', () => {
        const code: ChartCodeNote[] = [{
            type: 'Slide',
            connections: [{ beat: 4, lane: 2 }, { beat: 5, lane: 5, hidden: true }, { beat: 7, lane: 4, flick: true }],
        }];
        const r = applyNoteCode(segNotes, segTarget(1, 0, 2), code);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const s = r.notes[1] as SlideNote;
        expect(s.connections.map(c => [c.beat, c.lane])).toEqual([[4, 2], [5, 5], [7, 4], [8, 6]]);
        expect(s.connections.map(c => c.hidden === true)).toEqual([false, true, false, false]);
        expect(s.connections.map(c => c.subBeat)).toEqual([1, 0, 2, 2]); // 段内逐结点保留，段外原样
    });

    test('段内加结点：替换后宿主滑条结点数增加，新增结点 subBeat 取缺省（按位置保留仅对齐原段）', () => {
        const code: ChartCodeNote[] = [{
            type: 'Slide',
            connections: [
                { beat: 4, lane: 1 }, { beat: 5, lane: 2 }, { beat: 6, lane: 4 }, { beat: 7, lane: 5 },
            ],
        }];
        const r = applyNoteCode(segNotes, segTarget(1, 0, 2), code);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const s = r.notes[1] as SlideNote;
        expect(s.connections.map(c => c.beat)).toEqual([4, 5, 6, 7, 8]);
        expect(s.connections.map(c => c.subBeat)).toEqual([1, 0, 2, undefined, 2]); // 前 3 位对齐原段，第 4 位新增
    });

    test('非法拒绝：条数不为 1 / 非滑条 / 目标段失效 → 整单拒绝不回写（隐藏端点与 1 结点不再拒）', () => {
        const seg = segTarget(1, 0, 2);
        expect(applyNoteCode(segNotes, seg, []).ok).toBe(false);
        expect(applyNoteCode(segNotes, seg, [{ beat: 1, lane: 1, type: 'Single' }]).ok).toBe(false);
        // issue 106：段首 / 尾 hidden 与"缩成 1 结点"都不再拒（可见结点不足交画布投影处置，数据原样）
        const badSeg: ChartCodeNote[] = [{
            type: 'Slide',
            connections: [{ beat: 4, lane: 1, hidden: true }, { beat: 6, lane: 4 }],
        }];
        expect(applyNoteCode(segNotes, seg, badSeg).ok).toBe(true);
        const shrink: ChartCodeNote[] = [{ type: 'Slide', connections: [{ beat: 4, lane: 1 }] }];
        expect(applyNoteCode(segNotes, seg, shrink).ok).toBe(true);
        // 目标段失效（越界）
        expect(applyNoteCode(segNotes, segTarget(1, 3, 9), segTargetCode()).ok).toBe(false);
        function segTargetCode(): ChartCodeNote[] { return [{ type: 'Slide', connections: [{ beat: 1, lane: 1 }, { beat: 2, lane: 2 }] }]; }
        
    });

    test('子段回写一动就自由化：回写的段从 spanParams.bySpan 中移除（issue 225 / Q4=A）', () => {
        const slideWithParams: SlideNote = {
            type: 'Slide',
            connections: [
                { beat: 0, lane: 1 },
                { beat: 1, lane: 2, hidden: true },
                { beat: 2, lane: 1 },
                { beat: 3, lane: 3, hidden: true },
                { beat: 4, lane: 5 },
            ],
            spanParams: {
                visibleCount: 3,
                bySpan: {
                    0: { kind: 'template', templateId: 'arc', precision: 16 },
                    1: { kind: 'easing', family: 'quad', type: 'in', precision: 16 },
                },
            },
        };
        const notes = [slideWithParams];
        const target: NoteCodeTarget = { noteIndex: 0, span: { start: 0, end: 2 } };
        const code: ChartCodeNote[] = [{
            type: 'Slide',
            connections: [
                { beat: 0, lane: 1 },
                { beat: 1, lane: 4, hidden: true },
                { beat: 2, lane: 1 },
            ],
        }];
        const r = applyNoteCode(notes, target, code);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const resSlide = r.notes[0] as SlideNote;
        expect(resSlide.spanParams?.bySpan[0]).toBeUndefined();
        expect(resSlide.spanParams?.bySpan[1]).toBeDefined();
    });

    test('子段回写若增删可见结点：整条拓扑重组，全部 spanParams 失效清空（issue 225 / ADR-0009 §1）', () => {
        const slideWithParams: SlideNote = {
            type: 'Slide',
            connections: [
                { beat: 0, lane: 1 },
                { beat: 2, lane: 1 },
                { beat: 4, lane: 5 },
            ],
            spanParams: {
                visibleCount: 3,
                bySpan: {
                    0: { kind: 'template', templateId: 'arc', precision: 16 },
                    1: { kind: 'easing', family: 'quad', type: 'in', precision: 16 },
                },
            },
        };
        const notes = [slideWithParams];
        const target: NoteCodeTarget = { noteIndex: 0, span: { start: 0, end: 1 } };
        // 在该段中间增加一个可见结点（lane 3, 非 hidden）
        const code: ChartCodeNote[] = [{
            type: 'Slide',
            connections: [
                { beat: 0, lane: 1 },
                { beat: 1, lane: 3 },
                { beat: 2, lane: 1 },
            ],
        }];
        const r = applyNoteCode(notes, target, code);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const resSlide = r.notes[0] as SlideNote;
        expect(resSlide.spanParams).toBeUndefined();
    });
});

describe('issue 93 · noteCodeTargetForHit 命中 → target 口径', () => {
    // [A, H, B, C] 多段 + [A, B] 单段 + [A, H, B] 单段
    const ns: ChartNote[] = [
        bpm(0, 120),
        slide([{ beat: 4, lane: 1 }, { beat: 5, lane: 3, hidden: true }, { beat: 6, lane: 4 }, { beat: 8, lane: 6 }]),
        slide([{ beat: 1, lane: 1 }, { beat: 2, lane: 2 }]),
        slide([{ beat: 1, lane: 1 }, { beat: 2, lane: 2, hidden: true }, { beat: 3, lane: 3 }]),
    ];

    test('多段滑条：region → 默认子段视图（span，无 connIndex）', () => {
        expect(noteCodeTargetForHit(ns, { kind: 'slideRegion', noteIndex: 1, connIndex: 0 }))
            .toEqual({ noteIndex: 1, span: { start: 0, end: 2 } });
        expect(noteCodeTargetForHit(ns, { kind: 'slideRegion', noteIndex: 1, connIndex: 2 }))
            .toEqual({ noteIndex: 1, span: { start: 2, end: 3 } });
    });

    test('多段滑条：可见中间结点 = 段边界 → 取**入段**（前一可见结点 → 该结点）', () => {
        expect(noteCodeTargetForHit(ns, { kind: 'slideNode', noteIndex: 1, connIndex: 2 }))
            .toEqual({ noteIndex: 1, connIndex: 2, span: { start: 0, end: 2 } });
    });

    test('单段滑条（A—B / A—H—B）：region 回退整条、结点走结点视图（无 span，隐藏子段层）', () => {
        expect(noteCodeTargetForHit(ns, { kind: 'slideRegion', noteIndex: 2, connIndex: 0 }))
            .toEqual({ noteIndex: 2 });
        expect(noteCodeTargetForHit(ns, { kind: 'slideRegion', noteIndex: 3, connIndex: 0 }))
            .toEqual({ noteIndex: 3 });
        expect(noteCodeTargetForHit(ns, { kind: 'slideNode', noteIndex: 2, connIndex: 0 }))
            .toEqual({ noteIndex: 2, connIndex: 0 });
    });

    test('端点结点（多段滑条，issue 93 二轮）= 结点视图 + 所属段 span：首端点挂第一段、末端点挂最后一段', () => {
        expect(noteCodeTargetForHit(ns, { kind: 'slideNode', noteIndex: 1, connIndex: 0 }))
            .toEqual({ noteIndex: 1, connIndex: 0, span: { start: 0, end: 2 } }); // 首端点 → 第一段 A→H→B
        expect(noteCodeTargetForHit(ns, { kind: 'slideNode', noteIndex: 1, connIndex: 3 }))
            .toEqual({ noteIndex: 1, connIndex: 3, span: { start: 2, end: 3 } }); // 末端点 → 最后一段 B→C
    });
});

describe('issue 93 · 弹窗结构断言（四档面包屑，防把子段层拆掉）', () => {
    const root = repoRoot;
    const modalSrc = readFileSync(join(root, 'src/chart/components/code-editor/ChartCodeEditorModal.tsx'), 'utf-8');

    test('面包屑含「子段代码」档，由 trail.span 决定显示；单段滑条不产生 span → 自然不出现', () => {
        expect(modalSrc).toContain('子段代码');
        expect(modalSrc).toContain('trailNote?.span !== undefined');
        expect(modalSrc).toContain('isSegmentView');
    });
});

describe('issue 95 · 面包屑结点档改名「音符代码」（方案甲按视图定名）', () => {
    const root = repoRoot;
    const modalSrc = readFileSync(join(root, 'src/chart/components/code-editor/ChartCodeEditorModal.tsx'), 'utf-8');

    test('「滑条结点代码」全面退场；四档口径 = 完整谱面代码 › 所属滑条 › 子段代码 › 音符代码', () => {
        expect(modalSrc).not.toContain('滑条结点代码');
        expect(modalSrc).toContain('完整谱面代码 › 所属滑条 › 子段代码 › 音符代码');
    });
});

// ══════════════════ issue 94 · 对象视图去除外层 [] ══════════════════
describe('issue 94 · noteViewCodeToJSON 展示序列化', () => {
    test('单条音符 = 裸对象 JSON（无外层 []，4 空格缩进）', () => {
        const text = noteViewCodeToJSON([{ beat: 8, lane: 1, type: 'Single' }]);
        expect(text.startsWith('{')).toBe(true);
        expect(text.endsWith('}')).toBe(true);
        expect(JSON.parse(text)).toEqual({ beat: 8, lane: 1, type: 'Single' });
    });

    test('Slide 段代码同样裸对象（段内 connections 数组保留，顶层不是数组）', () => {
        const seg: ChartCodeNote[] = [{ type: 'Slide', connections: [{ beat: 8, lane: 1 }, { beat: 12, lane: 3 }] }];
        const text = noteViewCodeToJSON(seg);
        expect(JSON.parse(text)).toEqual(seg[0]);
        expect(Array.isArray(JSON.parse(text))).toBe(false);
    });

    test('空数组兜底 → "null" 字符串（string 契约不破，下游 coerce 干净报错）', () => {
        const text = noteViewCodeToJSON([]);
        expect(typeof text).toBe('string');
        const r = coerceNoteViewCode(text);
        expect(r.ok).toBe(false);
    });
});

describe('issue 94 · coerceNoteViewCode 输入容错（裸对象 / 数组都收）', () => {
    test('裸对象 → 包成恰好 1 条', () => {
        const r = coerceNoteViewCode('{ "beat": 8, "lane": 1, "type": "Single" }');
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.code).toEqual([{ beat: 8, lane: 1, type: 'Single' }]);
    });

    test('单元素数组 → 原样通过（旧习惯不破）', () => {
        const r = coerceNoteViewCode('[{ "beat": 8, "lane": 1, "type": "Single" }]');
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.code).toEqual([{ beat: 8, lane: 1, type: 'Single' }]);
    });

    test('多元素数组 → 放行给校验/回写（条数不符由 applyNoteCode 报"恰好 1 条"）', () => {
        const r = coerceNoteViewCode('[{ "beat": 0, "type": "BPM", "bpm": 120 }, { "beat": 1, "lane": 1, "type": "Single" }]');
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.code).toHaveLength(2);
    });

    test('JSON 语法错误 → 不抛出，定位 noteIndex -1（弹窗当普通校验错误展示）', () => {
        const r = coerceNoteViewCode('{ "beat": 8, ');
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.errors[0]).toMatchObject({ noteIndex: -1 });
    });

    test('数字等既非数组也非对象的输入 → 干净报错不抛异常', () => {
        for (const text of ['42', 'null', '"x"']) {
            const r = coerceNoteViewCode(text);
            expect(r.ok).toBe(false);
            if (!r.ok) expect(r.errors[0].noteIndex).toBe(-1);
        }
    });
});

describe('issue 94 · validateNoteViewCodeText（容错后与完整视图同一套规则）', () => {
    test('合法裸对象 → 零错误', () => {
        expect(validateNoteViewCodeText('{ "beat": 8, "lane": 1, "type": "Single" }').errors).toEqual([]);
    });

    test('裸对象：有限越界 lane 放行；hidden 端点不拦', () => {
        expect(validateNoteViewCodeText('{ "beat": 8, "lane": 9, "type": "Single" }').errors).toEqual([]);
        expect(validateNoteViewCodeText('{ "beat": 8, "lane": 1, "type": "Slide", "connections": [{ "beat": 8, "lane": 1 }, { "beat": 9, "lane": 2, "hidden": true }] }').errors)
            .toEqual([]);
    });

    test('语法错误 → 1 条定位错误（不会"零错误"放行）', () => {
        const { errors } = validateNoteViewCodeText('{ "beat": 8, ');
        expect(errors).toHaveLength(1);
        expect(errors[0].noteIndex).toBe(-1);
    });

    test('issue 49：整条 Directional 的域外 width 只出警告（errors 零条，应用不被拒）', () => {
        const { errors, warnings } = validateNoteViewCodeText(
            '{ "beat": 8, "lane": 2, "type": "Directional", "direction": "Left", "width": 5 }',
        );
        expect(errors).toEqual([]);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatchObject({ noteIndex: 0, field: 'width' });
    });
});

describe('issue 94 · 弹窗接线断言（初值/校验/应用三处都走裸对象口径）', () => {
    const root = repoRoot;
    const modalSrc = readFileSync(join(root, 'src/chart/components/code-editor/ChartCodeEditorModal.tsx'), 'utf-8');

    test('对象视图初值与刷新走 noteViewCodeToJSON（完整视图仍 chartCodeToJSON）', () => {
        expect(modalSrc).toContain('noteViewCodeToJSON');
        expect(modalSrc).not.toContain('chartCodeToJSON(currentViewCode())');
    });

    test('校验与应用走 coerceNoteViewCode（裸对象可应用；完整视图回写用校验那一次的解析结果）', () => {
        expect(modalSrc).toContain('coerceNoteViewCode');
        expect(modalSrc).toContain('validateNoteViewCodeText');
        expect(modalSrc).toContain('applyNoteCode(notes, target, coerced.code)');
        expect(modalSrc).not.toContain('applyNoteCode(notes, target, parsedCode)');
        // 「同一份文本只解析一次」的接线事实由 tests/static/ChartCodeParseOnce.test.ts 统一锁，此处不重复
    });
});

describe('issue 221 · 对象视图回写自定义属性与跨类型属性（端到端经过 commitNotes）', () => {
    test('单音符回写自定义属性与跨类型字段 → 经过 commitNotes 成功压栈并在 buildNoteCode 读出', () => {
        const initialNotes: ChartNote[] = [bpm(0, 120), single(1, 2)];
        let state = createChartEditingState(initialNotes);

        const r = applyNoteCode(initialNotes, whole(1), [{
            beat: 1, lane: 2, type: 'Single',
            customAttr: 'test_val', direction: 'Left', width: 2,
        } as any]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;

        state = commitNotes(state, r.notes);
        const curr = currentHistory(state.history);
        expect(curr[1].source).toEqual({
            beat: 1, lane: 2, type: 'Single',
            customAttr: 'test_val', direction: 'Left', width: 2,
        });

        // 再次作为初值读出
        const back = buildNoteCode(curr, whole(1));
        expect(back).toEqual([{
            beat: 1, lane: 2, type: 'Single',
            customAttr: 'test_val', direction: 'Left', width: 2,
        }]);
    });

    test('滑条结点回写自定义属性与跨类型字段 → 经过 commitNotes 成功压栈并在 buildNoteCode 读出', () => {
        const initialNotes: ChartNote[] = [
            bpm(0, 120),
            slide([{ beat: 1, lane: 1 }, { beat: 2, lane: 2 }]),
        ];
        let state = createChartEditingState(initialNotes);

        const r = applyNoteCode(initialNotes, node(1, 0), [{
            beat: 1, lane: 1, type: 'Single',
            customAttr: 'node_val', direction: 'Right', width: 3,
        } as any]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;

        state = commitNotes(state, r.notes);
        const curr = currentHistory(state.history);
        const back = buildNoteCode(curr, node(1, 0));
        expect(back).toEqual([{
            beat: 1, lane: 1, type: 'Single',
            customAttr: 'node_val', direction: 'Right', width: 3,
        }]);
    });

    test('单音符回写时当 beat 相同保留原 subBeat', () => {
        const initialNotes: ChartNote[] = [bpm(0, 120), { type: 'Single', beat: 1, lane: 2, subBeat: 0.25 }];
        const r = applyNoteCode(initialNotes, whole(1), [{
            beat: 1, lane: 2, type: 'Single', customAttr: 123,
        } as any]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect((r.notes[1] as any).subBeat).toBe(0.25);
    });
});

// ══════════════════ issue 264 · 同位BPM组视图 ══════════════════
describe('issue 264 · 同位BPM组代码投影与回写', () => {
    const groupNotes: ChartNote[] = [
        bpm(0, 120),
        { ...bpm(3, -178), source: { custom: 'x' } } as ChartNote,
        bpm(5, 178),
        single(9, 1),
    ];
    const groupTarget: BpmGroupTarget = { memberIndexes: [1, 2] };

    test('投影 = 指定成员按数组序、紧凑 JSON，保留 source 自定义属性', () => {
        const code = buildBpmGroupCode(groupNotes, groupTarget);
        expect(code).toEqual([
            { custom: 'x', beat: 3, type: 'BPM', bpm: -178 },
            { beat: 5, type: 'BPM', bpm: 178 },
        ]);
        const text = bpmGroupCodeToJSON(code ?? []);
        expect(text.startsWith('[\n')).toBe(true);
        expect(text).not.toContain('    {');
        expect(JSON.parse(text)).toHaveLength(2);
    });

    test('成员下标越界 / 指向非 BPM → null', () => {
        expect(buildBpmGroupCode(groupNotes, { memberIndexes: [1, 99] })).toBeNull();
        expect(buildBpmGroupCode(groupNotes, { memberIndexes: [1, 3] })).toBeNull();
    });

    test('回写 = 原位替换成员、非成员不动；source 自定义属性保留', () => {
        const code: ChartCodeNote[] = [
            { beat: 3, type: 'BPM', bpm: 150, custom: 'x' },
            { beat: 5, type: 'BPM', bpm: 190 },
        ];
        const r = applyBpmGroupCode(groupNotes, groupTarget, code);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.notes[0]).toEqual(groupNotes[0]);
        expect(r.notes[3]).toEqual(groupNotes[3]);
        expect(r.notes[1]).toMatchObject({ type: 'BPM', beat: 3, bpm: 150, source: { custom: 'x' } });
        expect(r.notes[2]).toMatchObject({ type: 'BPM', beat: 5, bpm: 190 });
    });

    test('拒绝：条数不符 / 混入非 BPM / 非法 BPM（错误下标抬升为真实 noteIndex）', () => {
        const good: ChartCodeNote = { beat: 3, type: 'BPM', bpm: 150 };
        expect(applyBpmGroupCode(groupNotes, groupTarget, [good]).ok).toBe(false);
        expect(applyBpmGroupCode(groupNotes, groupTarget, [good, { beat: 5, lane: 1, type: 'Single' }]).ok).toBe(false);
        const bad = applyBpmGroupCode(groupNotes, groupTarget, [good, { beat: 5, type: 'BPM', bpm: 0 }]);
        expect(bad.ok).toBe(false);
        if (!bad.ok) expect(bad.errors[0].noteIndex).toBe(2);
    });

    test('过期指纹只随组成员变化，不随非成员变化', () => {
        const snap = bpmGroupSnapshotText(groupNotes, groupTarget);
        expect(snap).not.toBeNull();
        expect(bpmGroupSnapshotText(groupNotes.map((n, i) => i === 3 ? single(9, 2) : n), groupTarget)).toBe(snap);
        expect(bpmGroupSnapshotText(groupNotes.map((n, i) => i === 2 ? bpm(5, 190) : n), groupTarget)).not.toBe(snap);
    });

    test('容错：裸对象拒绝（组视图必须是数组）；合法数组片段零错误', () => {
        expect(coerceBpmGroupCode('{"beat":3,"type":"BPM","bpm":150}').ok).toBe(false);
        expect(validateBpmGroupCodeText('[{"beat":3,"type":"BPM","bpm":150}]').errors).toEqual([]);
    });

    test('实时校验也拦条数不符 / 混入非 BPM（不必等到点应用）', () => {
        expect(validateBpmGroupCodeText('[{"beat":3,"type":"BPM","bpm":150}]', 2).errors).toHaveLength(1);
        expect(validateBpmGroupCodeText('[{"beat":3,"lane":1,"type":"Single"}]', 1).errors).toHaveLength(1);
    });

    test('组投影严格按 memberIndexes 数组序，不随 beat 重排', () => {
        const notes = [
            { type: 'BPM', beat: 5, bpm: 100 },
            { type: 'BPM', beat: 3, bpm: 200 },
        ] as ChartNote[];
        const code = buildBpmGroupCode(notes, { memberIndexes: [0, 1] });
        expect(code?.map(c => c.beat)).toEqual([5, 3]);
        expect(code?.map(c => 'bpm' in c ? c.bpm : null)).toEqual([100, 200]);
    });

    test('重复 / 乱序 memberIndexes 直接拒绝（回写映射必须唯一且升序）', () => {
        const notes = [
            { type: 'BPM', beat: 0, bpm: 120 },
            { type: 'BPM', beat: 3, bpm: 150 },
        ] as ChartNote[];
        expect(buildBpmGroupCode(notes, { memberIndexes: [1, 1] })).toBeNull();
        expect(buildBpmGroupCode(notes, { memberIndexes: [1, 0] })).toBeNull();
        expect(applyBpmGroupCode(notes, { memberIndexes: [1, 1] }, [
            { beat: 0, type: 'BPM', bpm: 120 }, { beat: 3, type: 'BPM', bpm: 150 },
        ]).ok).toBe(false);
    });

    test('弹窗接线：组视图档、组序列化、成员指纹、成员选择器都在位', () => {
        const modalSrc = readFileSync(join(repoRoot, 'src/chart/components/code-editor/ChartCodeEditorModal.tsx'), 'utf-8');
        expect(modalSrc).toContain('isBpmGroupView');
        expect(modalSrc).toContain("target.kind === 'bpmGroup'");
        expect(modalSrc).toContain('bpmGroupCodeToJSON');
        expect(modalSrc).toContain('bpmGroupSnapshotText');
        expect(modalSrc).toContain('bpmGroupSnapshotText(notes, target) !== appliedGroupSnapshot');
        expect(modalSrc).toContain('!(trailGroup && !isBpmGroupView)');
        expect(modalSrc).not.toContain('chart-code-modal__member-select');
        expect(modalSrc).not.toContain('trailGroup && !isBpmGroupView && !isChartView');
        expect(modalSrc).toContain("t('chartCode.bpmGroup')");
    });
});
