import { describe, expect, test } from 'vitest';
import {
    convertChartCodeToNotes,
    convertNotesToChartCode,
    validateChartCode,
    parseCodeText,
} from '@/src/chart/editing/ChartConverter';
import type { ChartNote, LongNote, SingleNote, SlideNote, SystemNote } from '@/src/chart/types';
import { countChartNotes, countNotesUpToPos, mirrorNote } from '@/src/chart/editing/NoteEditing';
import { buildKeyEvents, getBpmEvents } from '@/src/audio/AudioTiming';
import { chartCodeExportText } from '@/src/chart/editing/ChartConverter';
import { directionalLanes } from '@/src/chart/geometry/ChartGeometry';
import { buildNoteCode } from '@/src/chart/editing/NoteCodeOps';
import { applyPlacement } from '@/src/chart/editing/NoteReplacementRules';
import { sanitizeChartForBestdoriUpload } from '@/src/community/bestdori/sanitizeChart';

const bpm0 = { beat: 0, type: 'BPM', bpm: 120 };

describe('issue 153 · Apply 硬拒绝 vs 有限非法', () => {
    test('System + hidden 越界 lane + charge + Long 整份可应用', () => {
        const code = [
            bpm0,
            { beat: 1, type: 'System', data: 'bgm001.wav' },
            { type: 'Long', connections: [
                { beat: 2, lane: 3, charge: true },
                { beat: 4, lane: 3 },
            ] },
            { beat: 5, lane: 1, type: 'Single', charge: true },
            { type: 'Slide', connections: [
                { beat: 6, lane: 2 },
                { beat: 6.5, lane: -0.5, hidden: true },
                { beat: 7, lane: 6.5, hidden: true },
                { beat: 8, lane: 4 },
            ] },
        ];
        expect(validateChartCode(code as never).valid).toBe(true);
        const notes = convertChartCodeToNotes(code as never);
        const back = convertNotesToChartCode(notes);
        expect(back.find(n => n.type === 'System')).toEqual({ beat: 1, type: 'System', data: 'bgm001.wav' });
        expect(back.find(n => n.type === 'Long')).toMatchObject({ type: 'Long' });
        expect((back.find(n => n.type === 'Single') as { charge?: boolean }).charge).toBe(true);
        const slide = back.find(n => n.type === 'Slide') as { connections: { lane: number }[] };
        expect(slide.connections.map(c => c.lane)).toEqual([2, -0.5, 6.5, 4]);
    });

    test('未知 type / 无 type 整份硬拒（156 grill）', () => {
        const mystery = validateChartCode([bpm0, { beat: 3, type: 'Mystery', foo: 1 }] as never);
        expect(mystery.valid).toBe(false);
        expect(mystery.errors.some(e => e.noteIndex === 1 && e.field === 'type')).toBe(true);

        const noType = validateChartCode([bpm0, { beat: 1, lane: 0 }] as never);
        expect(noType.valid).toBe(false);
        expect(noType.errors.some(e => e.noteIndex === 1 && e.field === 'type')).toBe(true);
    });

    test('Single 缺 lane / Slide 缺 connections 仍硬拒绝', () => {
        expect(validateChartCode([bpm0, { beat: 1, type: 'Single' }] as never).valid).toBe(false);
        expect(validateChartCode([bpm0, { type: 'Slide' }] as never).valid).toBe(false);
        expect(validateChartCode([bpm0, { beat: 1, lane: 0, type: 'Single', connections: [] }] as never).valid).toBe(false);
    });

    test('有限越界 width / Other direction 放行；JSON 语法仍拒', () => {
        expect(validateChartCode([
            bpm0,
            { beat: 1, lane: 2, type: 'Directional', direction: 'Other', width: 7 },
        ] as never).valid).toBe(true);
        expect(parseCodeText('not-json').errors.length).toBeGreaterThan(0);
        expect(parseCodeText('[}').errors.length).toBeGreaterThan(0);
    });
});

describe('issue 153 · 往返保真', () => {
    test('未知键 foo 与 charge 经 notes 再导出仍在', () => {
        const code = [
            bpm0,
            { beat: 1, lane: 0, type: 'Single', charge: true, foo: 'bar' },
        ];
        const notes = convertChartCodeToNotes(code as never);
        expect((notes[1] as SingleNote).charge).toBe(true);
        expect(convertNotesToChartCode(notes)[1]).toMatchObject({
            type: 'Single', charge: true, foo: 'bar',
        });
    });

    test('Slide connection 上的自定义键与跨类型键经 notes 再导出仍在（issue 221）', () => {
        const code = [
            bpm0,
            {
                type: 'Slide',
                connections: [
                    { beat: 1, lane: 2, flick: true, customProp: 'hello', width: 2 },
                    { beat: 2, lane: 3 },
                ],
            },
        ];
        const notes = convertChartCodeToNotes(code as never);
        const back = convertNotesToChartCode(notes);
        const slide = back[1] as any;
        expect(slide.connections[0]).toMatchObject({
            beat: 1, lane: 2, flick: true, customProp: 'hello', width: 2,
        });
        expect(slide.connections[0].type).toBeUndefined();
    });

    test('direction Other 导出仍是 Other', () => {
        const code = [
            bpm0,
            { beat: 1, lane: 2, type: 'Directional', direction: 'Other', width: 2 },
        ];
        const notes = convertChartCodeToNotes(code as never);
        expect(notes[1]?.type).toBe('RDirectional');
        expect(convertNotesToChartCode(notes)[1]).toMatchObject({
            type: 'Directional', direction: 'Other', width: 2,
        });
    });

    test('内部 Long 导出仍写 Long，不改成 Slide', () => {
        const notes: ChartNote[] = [
            { beat: 0, type: 'BPM', bpm: 120 },
            { type: 'Long', connections: [{ beat: 1, lane: 2 }, { beat: 3, lane: 2 }] } as LongNote,
        ];
        expect(convertNotesToChartCode(notes).some(n => n.type === 'Long')).toBe(true);
        expect(convertNotesToChartCode(notes).some(n => n.type === 'Slide')).toBe(false);
    });

    test('System 进源数据', () => {
        const notes = convertChartCodeToNotes([
            bpm0,
            { beat: 8, type: 'System', data: 'cmd_fever_start.wav' },
        ] as never);
        expect(notes.some(n => n.type === 'System')).toBe(true);
        expect((notes.find(n => n.type === 'System') as SystemNote).data).toBe('cmd_fever_start.wav');
    });
});

describe('issue 153 · combo / 键音 / 导出原文', () => {
    test('beat<0 计入总数与开播过线，不发键音', () => {
        const notes: ChartNote[] = [
            { type: 'BPM', beat: 0, bpm: 120 },
            { type: 'Single', beat: -1, lane: 2 },
            { type: 'Single', beat: 1, lane: 2 },
        ];
        expect(countChartNotes(notes)).toBe(2);
        // issue 269：时间域计数（120bpm 线性映射 pos = 拍 × 0.5s × 100px/s）；t=0 时 beat−1 已过线
        expect(countNotesUpToPos(notes, 0, 4, (beat) => beat * 50)).toBe(1);
        const ev = buildKeyEvents(notes, 4, getBpmEvents(notes));
        expect(ev.every(e => e.time >= 0)).toBe(true);
        expect(ev).toHaveLength(1);
    });

    test('width>3 键音档为 3', () => {
        const notes: ChartNote[] = [
            { type: 'BPM', beat: 0, bpm: 120 },
            { type: 'RDirectional', beat: 1, lane: 1, length: 7 },
        ];
        const ev = buildKeyEvents(notes, 4, getBpmEvents(notes));
        expect(ev[0]?.tier).toBe(3);
    });

    test('另存为在 pristine 时用已应用原文', () => {
        const notes: ChartNote[] = [{ type: 'BPM', beat: 0, bpm: 120 }];
        const raw = '[\n  {"beat":0,"type":"BPM","bpm":120}\n]';
        expect(chartCodeExportText(notes, { text: raw, pristine: true })).toBe(raw);
        expect(chartCodeExportText(notes)).toBe('[\n{"beat":0,"type":"BPM","bpm":120}\n]');
    });

    test('direction 宽度 4.25 投影 5 个本体轨', () => {
        expect(directionalLanes(1, 'RDirectional', 4.25)).toHaveLength(5);
        expect(directionalLanes(3, 'LDirectional', 0.25)).toEqual([3]);
        expect(directionalLanes(3, 'RDirectional', 0)).toEqual([]);
    });
});

// issue 266：方向键镜像后 source.direction 反向覆盖 note.type，导致画布（LDirectional）
// 与谱面代码/社区上传（direction: "Right"）脑裂。解析、镜像、序列化三层各自收口。
describe('issue 266 · 方向键解析 / 镜像 / 序列化的 source 生命周期', () => {
    test('标准 Right 解析不挂冗余 source；镜像后导出 Left', () => {
        const code = [
            bpm0,
            { beat: 11, lane: 5, type: 'Directional', width: 2, direction: 'Right' },
        ];
        const notes = convertChartCodeToNotes(code as never);
        const dir = notes[1];
        expect(dir.type).toBe('RDirectional');
        expect((dir as { source?: unknown }).source).toBeUndefined();

        const mirrored = mirrorNote(dir);
        expect(mirrored.type).toBe('LDirectional');
        expect(convertNotesToChartCode([mirrored])[0]).toMatchObject({
            type: 'Directional', direction: 'Left', lane: 1, width: 2,
        });
    });

    test('带未知扩展字段的 Right / Left 镜像后方向正确翻转且未知字段仍在', () => {
        const code = [
            bpm0,
            { beat: 1, lane: 0, type: 'Directional', width: 2, direction: 'Right', custom: 'keepR' },
            { beat: 2, lane: 6, type: 'Directional', width: 1, direction: 'Left', custom: 'keepL' },
        ];
        const notes = convertChartCodeToNotes(code as never);
        const right = notes[1];
        const left = notes[2];

        const mirroredRight = convertNotesToChartCode([mirrorNote(right)])[0] as Record<string, unknown>;
        expect(mirroredRight).toMatchObject({ type: 'Directional', direction: 'Left', custom: 'keepR' });
        expect(mirroredRight.direction).toBe('Left');

        const mirroredLeft = convertNotesToChartCode([mirrorNote(left)])[0] as Record<string, unknown>;
        expect(mirroredLeft).toMatchObject({ type: 'Directional', direction: 'Right', custom: 'keepL' });
    });

    test('direction Other：未镜像（含平移 / 复制粘贴）仍是 Other；镜像一次 Left、二次标准 Right', () => {
        const code = [
            bpm0,
            { beat: 4, lane: 2, type: 'Directional', width: 2, direction: 'Other' },
        ];
        const notes = convertChartCodeToNotes(code as never);
        const other = notes[1];
        expect(other.type).toBe('RDirectional');

        // 平移 + 复制粘贴（结构化克隆，与剪贴板同口径）不改变方向语义
        const rdir = other as Extract<ChartNote, { type: 'RDirectional' }>;
        const shifted: ChartNote = { ...rdir, beat: rdir.beat + 4, lane: rdir.lane + 1 };
        const copied = structuredClone(shifted);
        expect(convertNotesToChartCode([shifted])[0]).toMatchObject({ direction: 'Other', lane: 3 });
        expect(convertNotesToChartCode([copied])[0]).toMatchObject({ direction: 'Other' });

        const once = mirrorNote(other);
        expect(once.type).toBe('LDirectional');
        expect((once as { source?: unknown }).source).toBeUndefined(); // 无未知扩展字段 → source 清除
        expect(convertNotesToChartCode([once])[0]).toMatchObject({ direction: 'Left' });

        const twice = mirrorNote(once);
        expect(twice.type).toBe('RDirectional');
        expect(convertNotesToChartCode([twice])[0]).toMatchObject({ direction: 'Right' });
    });

    test('Other + 未知字段：镜像全程保留未知字段，且不改写旧历史快照的 source', () => {
        const code = [
            bpm0,
            { beat: 1, lane: 3, type: 'Directional', direction: 'Other', width: 1, custom: 'x' },
        ];
        const notes = convertChartCodeToNotes(code as never);
        const other = notes[1];
        const snapshot = structuredClone(other);

        const once = mirrorNote(other);
        expect(other).toEqual(snapshot); // 历史快照未被就地改写
        expect(convertNotesToChartCode([once])[0]).toMatchObject({ direction: 'Left', custom: 'x' });

        const twice = mirrorNote(once);
        expect(convertNotesToChartCode([twice])[0]).toMatchObject({ direction: 'Right', custom: 'x' });
    });
});

describe('issue 266 · 存量脏工程序列化自愈', () => {
    const dirtyRight: ChartNote = {
        type: 'LDirectional', beat: 4, lane: 1, length: 2,
        source: { beat: 4, lane: 5, type: 'Directional', direction: 'Right', width: 2 },
    };
    const dirtyOther: ChartNote = {
        type: 'LDirectional', beat: 8, lane: 2, length: 1,
        source: { beat: 8, lane: 4, type: 'Directional', direction: 'Other', width: 1 },
    };

    test('LDirectional 残留 source.direction（Right / Other）→ 导出、对象视图与上传载荷恒为 Left', () => {
        for (const note of [dirtyRight, dirtyOther]) {
            const code = convertNotesToChartCode([note])[0] as Record<string, unknown>;
            expect(code).toMatchObject({ type: 'Directional', direction: 'Left' });

            const view = buildNoteCode([note], { noteIndex: 0 })?.[0] as Record<string, unknown> | undefined;
            expect(view).toMatchObject({ type: 'Directional', direction: 'Left' });

            const upload = sanitizeChartForBestdoriUpload(convertNotesToChartCode([note]))[0] as Record<string, unknown>;
            expect(upload).toMatchObject({ type: 'Directional', direction: 'Left' });
        }
    });

    test('RDirectional 的非标准源方向仍回填（存量 Other 不误伤）；源 Left 不覆盖内部 Right', () => {
        const note: ChartNote = {
            type: 'RDirectional', beat: 12, lane: 0, length: 2,
            source: { direction: 'Other' },
        };
        expect(convertNotesToChartCode([note])[0]).toMatchObject({ direction: 'Other' });

        const staleLeft: ChartNote = {
            type: 'RDirectional', beat: 16, lane: 0, length: 1,
            source: { direction: 'Left' },
        };
        expect(convertNotesToChartCode([staleLeft])[0]).toMatchObject({ direction: 'Right' });
    });
});

describe('issue 266 · 受管可选布尔标记不复活', () => {
    test('滑条尾结点被 single / skill 覆盖清掉 flick 后，导出与结点视图都不再出现 flick，自定义字段保留', () => {
        for (const tool of ['single', 'skill'] as const) {
            const ns: ChartNote[] = [{
                type: 'Slide',
                connections: [
                    { beat: 1, lane: 0 },
                    { beat: 2, lane: 2, flick: true, source: { beat: 2, lane: 2, flick: true, custom: 'keep' } },
                ],
            }];
            const r = applyPlacement(ns, { beat: 2, lane: 2, subBeat: 0, tool });
            expect(r.shouldReplace).toBe(true);
            const conn = (r.newNotes[0] as SlideNote).connections[1];
            expect(conn.flick).toBeUndefined();

            // 谱面代码 / 社区发布共用的序列化出口
            const code = convertNotesToChartCode(r.newNotes)[0] as { connections: Record<string, unknown>[] };
            expect(code.connections[1]).toMatchObject({ beat: 2, lane: 2, custom: 'keep' });
            expect(code.connections[1].flick).toBeUndefined();

            // 滑条结点对象视图
            const view = buildNoteCode(r.newNotes, { noteIndex: 0, connIndex: 1 })?.[0] as Record<string, unknown>;
            expect(view).toMatchObject({ beat: 2, lane: 2, type: 'Single', custom: 'keep' });
            expect(view.flick).toBeUndefined();
        }
    });
});
