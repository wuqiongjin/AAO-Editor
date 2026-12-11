// 谱面域规则清单（issue 49）：平台「收什么、不收什么」的纯函数锁测。
//
// 清单判据写死在机制里：进一条规则要么有实测（真发帖撞到）、要么有在野证据
// （已发布社区谱里出现过该值）。本文件同时锁两件事：
//   ① width 规则本身——1/2/3 放行，域外点名（noteIndex + field + expected）；
//   ② **不误伤**——lane 越界（在野反例：已发布社区谱 143 张带 8791 个越界 lane）
//      与其余无证据候选（direction 变体、单结点 Slide）一律零警告。
import { describe, expect, test } from 'vitest';
import { checkChartDomainRules } from '@/src/chart/editing/ChartDomainRules';
import type { ChartCodeNote } from '@/src/chart/editing/ChartConverter';

const bpm0: ChartCodeNote = { beat: 0, type: 'BPM', bpm: 120 };

const directional = (width: unknown, overrides: Record<string, unknown> = {}): ChartCodeNote =>
    ({ beat: 4, lane: 2, type: 'Directional', direction: 'Left', width, ...overrides }) as ChartCodeNote;

describe('issue 49 · Directional width 规则', () => {
    test('width 1 / 2 / 3 放行（平台实测值域）', () => {
        for (const width of [1, 2, 3]) {
            expect(checkChartDomainRules([bpm0, directional(width)]), String(width)).toEqual([]);
        }
    });

    test('域外值逐条点名：noteIndex / field / expected 都在', () => {
        const issues = checkChartDomainRules([
            bpm0,
            directional(5),   // 用户实测被平台 POST_INVALID 的那个值
            directional(0),
            directional(4),   // 用户定案：4 也不行，不为 4 留口子
        ]);
        expect(issues.map((i) => i.noteIndex)).toEqual([1, 2, 3]);
        expect(issues.every((i) => i.field === 'width')).toBe(true);
        expect(typeof issues[0]!.reason).toBe('string');
    });

    test('谱面域文案不掺发布渠道的概念（验收定案 2026-10-24：编辑器不关心「平台」）', () => {
        const issues = checkChartDomainRules([directional(5)]);
        for (const issue of issues) {
            expect(issue.reason).not.toMatch(/平台|社区|发布/);
            // reason 已写明范围，不再挂「期望」段（重复）
            expect(issue.expected).toBeUndefined();
        }
    });

    test.each([-1, 2.5, '3', null, undefined])('width = %p 也算域外（值域是整数 1..3）', (width) => {
        const issues = checkChartDomainRules([directional(width)]);
        expect(issues).toHaveLength(1);
        expect(issues[0]).toMatchObject({ noteIndex: 0, field: 'width' });
    });

    test('只看顶层 Directional：Slide 结点没有 width 字段，不误报', () => {
        const slide: ChartCodeNote = {
            type: 'Slide',
            connections: [{ beat: 10, lane: 2, width: 9 }, { beat: 11, lane: 3 }],
        };
        expect(checkChartDomainRules([slide])).toEqual([]);
    });

    test('脏输入（null 项 / 非对象）不归这里管：零警告不抛异常', () => {
        const dirty = [null, 42, directional(5)] as unknown as ChartCodeNote[];
        expect(checkChartDomainRules(dirty).map((i) => i.noteIndex)).toEqual([2]);
        expect(checkChartDomainRules([])).toEqual([]);
    });
});

describe('issue 296 · lane 实测规则（非 hidden 整数 + 全音符 [-0.5, 6.5] 闭区间）', () => {
    test('合法整型 lane (0..6) 与 hidden 小数 lane ∈ [-0.5, 6.5] 全部放行（794 张语料 0 误伤）', () => {
        const issues = checkChartDomainRules([
            bpm0,
            { beat: 1, lane: 0, type: 'Single' },
            { beat: 2, lane: 6, type: 'Single' },
            directional(2, { lane: 3 }),
            // 结点对象视图中隐藏结点以顶层 { type: 'Single', hidden: true } 形态投影
            { beat: 2.5, lane: 2.5, type: 'Single', hidden: true },
            { beat: 2.75, lane: -0.5, type: 'Single', hidden: true },
            { beat: 3, lane: 6.5, type: 'Single', hidden: true },
            {
                type: 'Slide',
                connections: [
                    { beat: 4, lane: 1 },
                    { beat: 4.5, lane: -0.5, hidden: true },
                    { beat: 5, lane: 3.25, hidden: true },
                    { beat: 5.5, lane: 6.5, hidden: true },
                    { beat: 6, lane: 2 },
                ],
            },
        ]);
        expect(issues).toEqual([]);
    });

    test('非 hidden 音符/结点的小数 lane → 点名到 noteIndex / connIndex / field / beat', () => {
        const issues = checkChartDomainRules([
            bpm0,
            { beat: 1, lane: 2.5, type: 'Single' },
            directional(2, { beat: 2, lane: 3.5 }),
            {
                type: 'Slide',
                connections: [
                    { beat: 4, lane: 1 },
                    { beat: 4.5, lane: 2.25 },
                    { beat: 5, lane: 3 },
                ],
            },
            {
                type: 'Long',
                connections: [
                    { beat: 6, lane: 1.5 },
                    { beat: 7, lane: 4 },
                ],
            },
        ]);
        expect(issues).toHaveLength(4);
        expect(issues[0]).toMatchObject({ noteIndex: 1, field: 'lane', beat: 1 });
        expect(issues[1]).toMatchObject({ noteIndex: 2, field: 'lane', beat: 2 });
        expect(issues[2]).toMatchObject({ noteIndex: 3, connIndex: 1, field: 'lane', beat: 4.5 });
        expect(issues[3]).toMatchObject({ noteIndex: 4, connIndex: 0, field: 'lane', beat: 6 });
    });

    test('任何音符/结点（含 hidden）lane < -0.5 或 > 6.5 → 严格不等式边界拦下，-0.5 与 6.5 本身放行', () => {
        const boundaryOk = checkChartDomainRules([
            { beat: 1, lane: -0.5, type: 'Single', hidden: true },
            { beat: 2, lane: 6.5, type: 'Single', hidden: true },
            // 非 hidden 的 -0.5 / 6.5 只触发小数规则，不触发越界 [-0.5, 6.5] 规则
        ]);
        expect(boundaryOk).toEqual([]);

        const outOfBounds = checkChartDomainRules([
            { beat: 1, lane: -0.51, type: 'Single', hidden: true },
            { beat: 2, lane: 6.51, type: 'Single', hidden: true },
            { beat: 3, lane: -1, type: 'Single' },
            directional(2, { beat: 4, lane: 7 }),
            {
                type: 'Slide',
                connections: [
                    { beat: 5, lane: 1 },
                    { beat: 5.5, lane: -0.6, hidden: true },
                    { beat: 6, lane: 6.6, hidden: true },
                    { beat: 7, lane: 2 },
                ],
            },
        ]);
        expect(outOfBounds.map((i) => ({ noteIndex: i.noteIndex, connIndex: i.connIndex, field: i.field, beat: i.beat }))).toEqual([
            { noteIndex: 0, connIndex: undefined, field: 'lane', beat: 1 },
            { noteIndex: 1, connIndex: undefined, field: 'lane', beat: 2 },
            { noteIndex: 2, connIndex: undefined, field: 'lane', beat: 3 },
            { noteIndex: 3, connIndex: undefined, field: 'lane', beat: 4 },
            { noteIndex: 4, connIndex: 1, field: 'lane', beat: 5.5 },
            { noteIndex: 4, connIndex: 2, field: 'lane', beat: 6 },
        ]);
    });

    test('其余候选零证据零警告：direction 变体、单结点/非单调/首尾 hidden Slide、BPM / System / charge', () => {
        const issues = checkChartDomainRules([
            bpm0,
            { beat: 0, type: 'System', data: 'bgm001.wav', lane: 99 } as unknown as ChartCodeNote,
            directional(2, { direction: 'Other' }),
            { type: 'Slide', connections: [{ beat: 10, lane: 2, hidden: true }, { beat: 9, lane: 3, hidden: true }] },
            { type: 'Slide', connections: [{ beat: 12, lane: 2 }] },
            { beat: 1, type: 'BPM', bpm: 9999 },
            { beat: 2, lane: 2, type: 'Single', charge: true },
        ]);
        expect(issues).toEqual([]);
    });
});
