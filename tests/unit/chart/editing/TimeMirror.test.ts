import { describe, it, expect } from 'vitest';
import { timeMirrorGhostNotes, timeMirrorSelection, verticalMirrorTargets } from '@/src/chart/editing/TimeMirror';
import { boxSelectOps, clickOps, execMirrorVerticalOps } from '@/src/chart/editing/ToolActionMatrix';
import { noteEqual } from '@/src/chart/editing/NotesEqual';
import { EASING_FAMILIES, EASING_TYPES, easing, timeReverseEasingType } from '@/src/chart/editing/Easing';
import { bakeTemplateParam, timeReverseTemplateParam } from '@/src/chart/editing/ShapeTemplates';
import { trueBeat } from '@/src/chart/editing/ChartEndBounds';
import { displayConnections, slideUsesSpBand } from '@/src/chart/editing/SlideSegments';
import { bakeEasingPoints, reprojectSpanParams } from '@/src/chart/editing/SpanCurve';
import { readStripped } from '@/tests/support/source';
import type { ChartNote, SelectionItem, SlideNote, SpanTemplateParam } from '@/src/chart/types';

const BD = 4;
const whole = (noteIndex: number): SelectionItem => ({ kind: 'note', noteIndex });
const beforeZero = (beat: number) => beat < 0;

const beatsOf = (notes: ChartNote[], indices: number[]) =>
  indices.map((i) => {
    const n = notes[i]!;
    return n.type === 'Slide' || n.type === 'Long' ? n.connections.map((c) => c.beat) : (n as { beat: number }).beat;
  });

describe('issue 270 · 上下翻转（时间轴镜像）· 点音符', () => {
  it('拍域精确反射：0/4/8 → 8/4/0，lane 与所有标记保留', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 0 },
      { type: 'Single', beat: 4, lane: 3, flick: true, skill: true, charge: true },
      { type: 'Single', beat: 8, lane: 6 },
    ];
    const r = timeMirrorSelection(notes, [whole(0), whole(1), whole(2)], { beatDisplay: BD });
    expect(r.changed).toBe(true);
    expect(beatsOf(r.notes, [0, 1, 2])).toEqual([8, 4, 0]);
    expect(r.notes[1]).toMatchObject({ type: 'Single', lane: 3, flick: true, skill: true, charge: true });
    expect(r.notes[1]!.subBeat).toBeUndefined();
  });

  it('单颗点音符 = 静默空操作：保留原对象引用、changed=false、不发 setNotes', () => {
    const notes: ChartNote[] = [{ type: 'Single', beat: 3, lane: 2 }];
    const r = timeMirrorSelection(notes, [whole(0)], { beatDisplay: BD });
    expect(r.changed).toBe(false);
    expect(r.notes[0]).toBe(notes[0]);
    expect(r.actionable).toEqual([0]);
    const ops = execMirrorVerticalOps({ notes, selectedItems: [whole(0)], beatDisplay: BD });
    expect(ops).toEqual([{ t: 'setSelection', items: [whole(0)] }]);
  });

  it('subBeat 按 trueBeat 精确参与，结果写 decimal 并省略 subBeat', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 4, lane: 0, subBeat: 2 },
      { type: 'Single', beat: 8, lane: 0 },
    ];
    const r = timeMirrorSelection(notes, [whole(0), whole(1)], { beatDisplay: BD });
    // 真实拍 4.5 / 8，轴和 12.5
    expect((r.notes[0] as { beat: number; subBeat?: number }).beat).toBe(8);
    expect((r.notes[1] as { beat: number; subBeat?: number }).beat).toBe(4.5);
    expect(r.notes[0]!.subBeat).toBeUndefined();
    expect(r.notes[1]!.subBeat).toBeUndefined();
  });

  it('翻转后改 beatSnap 不移动：结果写 decimal、无 subBeat，任意细分下真实拍不变', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 4, lane: 0, subBeat: 2 },
      { type: 'Single', beat: 8, lane: 0 },
    ];
    const r = timeMirrorSelection(notes, [whole(0), whole(1)], { beatDisplay: BD });
    for (const ni of [0, 1]) {
      const n = r.notes[ni] as { beat: number; subBeat?: number };
      expect(n.subBeat).toBeUndefined();
      expect(trueBeat(n.beat, n.subBeat, 12)).toBe(n.beat);
      expect(trueBeat(n.beat, n.subBeat, 24)).toBe(n.beat);
    }
  });

  it('1/6、1/12 三连音网格拍位反射后保持同网格双精度值', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 0 },
      { type: 'Single', beat: 1, lane: 0 },
      { type: 'Single', beat: 1 / 6, lane: 0 },
      { type: 'Single', beat: 1 / 12, lane: 0 },
    ];
    const r = timeMirrorSelection(notes, [whole(0), whole(1), whole(2), whole(3)], { beatDisplay: 12 });
    expect((r.notes[2] as { beat: number }).beat).toBe(5 / 6);
    expect((r.notes[3] as { beat: number }).beat).toBe(11 / 12);
  });

  it('重建分母上限与 beatSnap 解耦：低吸附档下 1/96 网格反射仍精确归一', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 1 / 96, lane: 0 },
      { type: 'Single', beat: 1 / 3, lane: 0 },
    ];
    // 轴和 = 1/96 + 1/3；double 相减在 1/96 上留 ~2e-17 尾噪，须由有理重建（den 96 ≤ 192）消掉
    const r = timeMirrorSelection(notes, [whole(0), whole(1)], { beatDisplay: 4 });
    expect((r.notes[0] as { beat: number }).beat).toBe(1 / 3);
    expect((r.notes[1] as { beat: number }).beat).toBe(1 / 96);
  });

  it('三连音 1/3 拍位不被 toFixed(6) 截断，可与原双精度值精确接合', () => {
    const third = 1 / 3;
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 0 },
      { type: 'Single', beat: 8, lane: 0 },
      { type: 'Single', beat: third, lane: 0 },
    ];
    const r = timeMirrorSelection(notes, [whole(0), whole(1), whole(2)], { beatDisplay: BD });
    expect((r.notes[2] as { beat: number }).beat).toBe(8 - third);
    expect((r.notes[2] as { beat: number }).beat).not.toBe(7.666667);
  });

  it('有理重建：轴 1 反射 1/3 → 2/3 的网格双精度值（不是差 1 ulp 的 1-1/3）', () => {
    const third = 1 / 3;
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 0 },
      { type: 'Single', beat: 1, lane: 0 },
      { type: 'Single', beat: third, lane: 0 },
    ];
    const r = timeMirrorSelection(notes, [whole(0), whole(1), whole(2)], { beatDisplay: 3 });
    // 2/3 = 0.6666666666666666（同网格新放音符值）；1 - 1/3 = 0.6666666666666667
    expect((r.notes[2] as { beat: number }).beat).toBe(2 / 3);
    expect((r.notes[2] as { beat: number }).beat).not.toBe(1 - third);
  });
});

describe('issue 270 · 混合整片与滑条', () => {
  it('点音符 + 整条滑条共用真实拍 bbox；滑条整块反转且 lane 不变', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 5 },
      { type: 'Slide', connections: [{ beat: 2, lane: 1 }, { beat: 6, lane: 2 }] },
    ];
    const r = timeMirrorSelection(notes, [whole(0), whole(1)], { beatDisplay: BD });
    // 轴 0..6：sum 6
    expect((r.notes[0] as { beat: number }).beat).toBe(6);
    const slide = r.notes[1] as { connections: { beat: number; lane: number }[] };
    expect(slide.connections.map((c) => [c.beat, c.lane])).toEqual([[0, 2], [4, 1]]);
  });

  it('connections 反转、hidden 原样反射不裁剪；Long 无条件保持 Long', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 0 },
      {
        type: 'Long',
        connections: [
          { beat: 1, lane: 3, hidden: true, source: { mark: 1 } },
          { beat: 2, lane: 3, flick: true },
          { beat: 4, lane: 3 },
          { beat: 6, lane: 3, hidden: true, source: { mark: 2 } },
        ],
      },
    ];
    const r = timeMirrorSelection(notes, [whole(0), whole(1)], { beatDisplay: BD });
    const slide = r.notes[1] as { type: string; connections: any[] };
    expect(slide.type).toBe('Long');
    // 轴只按可见结点（2..4）与点音符（0）→ 0..4：hidden 1→3、6→-2，4 个结点全部保留
    expect(slide.connections).toHaveLength(4);
    expect(slide.connections.map((c) => c.beat)).toEqual([-2, 0, 2, 3]);
    expect(slide.connections[0]!.hidden).toBe(true);
    expect(slide.connections[0]!.source).toEqual({ mark: 2 });
    expect(slide.connections[3]!.hidden).toBe(true);
    expect(slide.connections[3]!.source).toEqual({ mark: 1 });
    expect(slide.connections[2]!.flick).toBe(true);
  });

  it('同拍 Δbeat=0 的 hidden 点对随数组反转改变绘制顺序', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 3 },
      {
        type: 'Slide',
        connections: [
          { beat: 0, lane: 3 },
          { beat: 2, lane: 3, hidden: true, source: { mark: 1 } },
          { beat: 2, lane: 3, hidden: true, source: { mark: 2 } },
          { beat: 4, lane: 3 },
        ],
      },
    ];
    const r = timeMirrorSelection(notes, [whole(0), whole(1)], { beatDisplay: BD });
    const conns = (r.notes[1] as { connections: any[] }).connections;
    expect(conns[1]!.source).toEqual({ mark: 2 });
    expect(conns[2]!.source).toEqual({ mark: 1 });
  });

  it('非单调导入点序：翻转后显示投影仍按 beat 排序，选区照常折叠', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 0 },
      { type: 'Slide', connections: [{ beat: 6, lane: 1 }, { beat: 2, lane: 2 }, { beat: 4, lane: 3 }] },
      { type: 'Single', beat: 8, lane: 0 },
    ];
    const r = timeMirrorSelection(notes, [whole(0), whole(1), whole(2)], { beatDisplay: BD });
    const flippedSlide = r.notes[1] as SlideNote;
    // 轴 0..8：原数组 [6,2,4] → 反转反射 [4,6,2]；显示投影必须升序且不新增折返
    expect(flippedSlide.connections.map((c) => c.beat)).toEqual([4, 6, 2]);
    expect(displayConnections(flippedSlide.connections).conns.map((c) => c.beat)).toEqual([2, 4, 6]);
    expect(r.selection).toEqual([whole(0), whole(1), whole(2)]);
  });

  it('自对称同轨直滑条（带 subBeat）无变化：保留原引用、不产生幽灵历史步', () => {
    const notes: ChartNote[] = [
      {
        type: 'Slide',
        connections: [
          { beat: 2, lane: 3, subBeat: 2 },
          { beat: 6, lane: 3 },
        ],
      },
    ];
    const r = timeMirrorSelection(notes, [whole(0)], { beatDisplay: BD });
    expect(r.changed).toBe(false);
    expect(r.notes[0]).toBe(notes[0]);
  });

  it('首尾悬空 hidden 触发的 slideUsesSpBand 材质传染翻转前后不变', () => {
    const spSlide: ChartNote = {
      type: 'Slide',
      connections: [
        { beat: 2, lane: 1, hidden: true },
        { beat: 3, lane: 1 },
        { beat: 5, lane: 2 },
        { beat: 6, lane: 2, hidden: true },
      ],
    };
    const notes: ChartNote[] = [{ type: 'Single', beat: 0, lane: 0 }, spSlide];
    const r = timeMirrorSelection(notes, [whole(0), whole(1)], { beatDisplay: BD });
    expect(slideUsesSpBand((r.notes[1] as { connections: any[] }).connections))
      .toBe(slideUsesSpBand((spSlide as { connections: any[] }).connections));
  });

  it('组内退化滑条可见拍恰好落在轴心 → 不暗改首尾悬空 hidden，保留原引用', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 0 },
      { type: 'Slide', connections: [{ beat: 2, lane: 1 }, { beat: 100, lane: 1, hidden: true }] },
      { type: 'Single', beat: 4, lane: 0 },
    ];
    // 轴 0..4：蓝键互相交换；滑条唯一可见结点 2 反射后仍是 2，hidden 100 → -96 不得暗改
    const r = timeMirrorSelection(notes, [whole(0), whole(1), whole(2)], { beatDisplay: BD });
    expect(r.changed).toBe(true);
    expect(r.changedIndices).toEqual([0, 2]);
    expect(r.notes[1]).toBe(notes[1]);
  });

  it('可见结点 0 的全隐藏退化滑条不参与；可见结点 1 单独选中为空操作', () => {
    const hiddenOnly: ChartNote = {
      type: 'Slide',
      connections: [{ beat: 8, lane: 1, hidden: true }, { beat: 12, lane: 1, hidden: true }],
    };
    const oneVisible: ChartNote = {
      type: 'Slide',
      connections: [{ beat: 4, lane: 1 }, { beat: 100, lane: 1, hidden: true }],
    };
    const notes = [hiddenOnly, oneVisible];
    const r0 = timeMirrorSelection(notes, [whole(0)], { beatDisplay: BD });
    expect(r0.changed).toBe(false);
    expect(r0.actionable).toEqual([]);
    const r1 = timeMirrorSelection(notes, [whole(1)], { beatDisplay: BD });
    expect(r1.changed).toBe(false);
    expect(r1.notes[1]).toBe(oneVisible);
  });
});

describe('issue 270 · actionable / excluded 与时间 < 0', () => {
  it('远处部分滑条不得拉偏中轴：蓝键单独参与 → 轴 = 自己 → 空操作', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 2 },
      { type: 'Slide', connections: [{ beat: 100, lane: 1 }, { beat: 104, lane: 2 }, { beat: 108, lane: 3 }] },
    ];
    const items: SelectionItem[] = [whole(0), { kind: 'slideNode', noteIndex: 1, connIndex: 0 }];
    const r = timeMirrorSelection(notes, items, { beatDisplay: BD, isBeforeOrigin: beforeZero });
    expect(r.actionable).toEqual([0]);
    expect(r.changed).toBe(false);
    expect(r.notes[0]).toBe(notes[0]);
    // 部分滑条子件保留选中态
    expect(r.selection).toContainEqual({ kind: 'slideNode', noteIndex: 1, connIndex: 0 });
  });

  it('框选只覆盖两可见端点（弧顶在框外）仍判 actionable 整条参与', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 0 },
      { type: 'Slide', connections: [{ beat: 2, lane: 0 }, { beat: 10, lane: 0 }] },
    ];
    const items: SelectionItem[] = [whole(0), { kind: 'slideNode', noteIndex: 1, connIndex: 0 }];
    const r = timeMirrorSelection(notes, items, { beatDisplay: BD });
    // 只选了端点 0 → 部分滑条，不参与
    expect(r.actionable).toEqual([0]);
    // 两端都被覆盖 → 整条参与
    const r2 = timeMirrorSelection(notes, [...items, { kind: 'slideNode', noteIndex: 1, connIndex: 1 }], { beatDisplay: BD });
    expect(r2.actionable).toEqual([0, 1]);
  });

  it('同整拍异 subBeat 的逆序可见结点仍按真实拍取极值', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 0 },
      { type: 'Slide', connections: [{ beat: 4, lane: 1, subBeat: 3 }, { beat: 4, lane: 2 }] },
    ];
    // 真实拍 4.75 / 4（数组序逆序），轴和 = 0 + 4.75
    const r = timeMirrorSelection(notes, [whole(0), whole(1)], { beatDisplay: BD });
    expect((r.notes[0] as { beat: number }).beat).toBe(4.75);
    const conns = (r.notes[1] as { connections: { beat: number }[] }).connections;
    expect(conns.map((c) => c.beat)).toEqual([0.75, 0]);
  });

  it('跨时间原点残缺滑条归 excluded：不拉偏轴、单独点击亦为空操作', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 0 },
      { type: 'Slide', connections: [{ beat: -4, lane: 1 }, { beat: 4, lane: 2 }] },
    ];
    const items: SelectionItem[] = [whole(0), whole(1)];
    const r = timeMirrorSelection(notes, items, { beatDisplay: BD, isBeforeOrigin: beforeZero });
    expect(r.actionable).toEqual([0]);
    expect(r.changed).toBe(false);
    const onlySlide = timeMirrorSelection(notes, [whole(1)], { beatDisplay: BD, isBeforeOrigin: beforeZero });
    expect(onlySlide.changed).toBe(false);
    expect(onlySlide.notes[1]).toBe(notes[1]);
  });

  it('反射落入深倒流负秒区 → 整次静默拒绝（不发 setNotes / 不折叠选区）', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 0 },
      { type: 'Single', beat: 4, lane: 0 },
      { type: 'Single', beat: 10, lane: 0 },
    ];
    // 模拟负 BPM 折返：beat 域内 (5, 6.5) 落在时间 < 0 的深倒流区（非单调，故存量和弦都不在区内）
    const r = timeMirrorSelection(notes, [whole(0), whole(1), whole(2)], {
      beatDisplay: BD,
      isBeforeOrigin: (beat) => beat > 5 && beat < 6.5,
    });
    expect(r.changed).toBe(false);
    expect(r.actionable).toEqual([]);
    expect(r.notes[0]).toBe(notes[0]);
  });

  it('首尾不可见 hidden 反射至 < 0 不触发拒绝', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 0 },
      {
        type: 'Slide',
        connections: [
          { beat: 2, lane: 1 },
          { beat: 100, lane: 1, hidden: true },
          { beat: 10, lane: 1 },
        ],
      },
    ];
    const r = timeMirrorSelection(notes, [whole(0), whole(1)], { beatDisplay: BD, isBeforeOrigin: beforeZero });
    expect(r.changed).toBe(true);
    const conns = (r.notes[1] as { connections: { beat: number; hidden?: boolean }[] }).connections;
    // 轴 0..10：hidden 100 → -90，不拦截
    expect(conns[1]!.beat).toBe(-90);
    expect(conns[1]!.hidden).toBe(true);
  });

  it('滑条可见结点反射落入深倒流区 → 整次拒绝（与点音符同口径）', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 0 },
      { type: 'Slide', connections: [{ beat: 4, lane: 1 }, { beat: 10, lane: 2 }] },
    ];
    const r = timeMirrorSelection(notes, [whole(0), whole(1)], {
      beatDisplay: BD,
      // 轴 0..10：可见结点 4 → 6，落在 (5, 6.5) 的负秒区
      isBeforeOrigin: (beat) => beat > 5 && beat < 6.5,
    });
    expect(r.changed).toBe(false);
    expect(r.actionable).toEqual([]);
    expect(r.notes[1]).toBe(notes[1]);
  });
});

describe('issue 270 · 段参数时间反转', () => {
  it('静态：Easing.ts 已删除 flipEasingType，上下翻转使用 timeReverseEasingType', () => {
    const easingSrc = readStripped('src/chart/editing/Easing.ts');
    expect(easingSrc).not.toContain('flipEasingType');
    expect(easingSrc).toContain('export function timeReverseEasingType');
    expect(readStripped('src/chart/editing/TimeMirror.ts')).toContain('timeReverseEasingType');
  });

  it('缓动型 in↔out，inOut/outIn 自对称', () => {
    expect(timeReverseEasingType('in')).toBe('out');
    expect(timeReverseEasingType('out')).toBe('in');
    expect(timeReverseEasingType('inOut')).toBe('inOut');
    expect(timeReverseEasingType('outIn')).toBe('outIn');
  });

  it('10 族 × 4 型满足时间反转恒等 e_type(p) ≈ 1 - e_reverse(type)(1-p)', () => {
    const samples = [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1];
    for (const family of EASING_FAMILIES) {
      for (const type of EASING_TYPES) {
        const reverse = timeReverseEasingType(type);
        const f = easing(family, type);
        const g = easing(family, reverse);
        for (const p of samples) {
          expect(f(p), `${family}/${type}@${p}`).toBeCloseTo(1 - g(1 - p), 10);
        }
      }
    }
  });

  it('bySpan 键倒排 + 缓动型映射，visibleCount 不变', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 0 },
      {
        type: 'Slide',
        connections: [{ beat: 2, lane: 0 }, { beat: 4, lane: 1 }, { beat: 6, lane: 2 }],
        spanParams: {
          visibleCount: 3,
          bySpan: {
            0: { kind: 'easing', family: 'quad', type: 'in', precision: 16 },
            1: { kind: 'easing', family: 'cubic', type: 'outIn', precision: 8 },
          },
        },
      },
    ];
    const r = timeMirrorSelection(notes, [whole(0), whole(1)], { beatDisplay: BD });
    const slide = r.notes[1] as { spanParams: any };
    expect(slide.spanParams.visibleCount).toBe(3);
    expect(slide.spanParams.bySpan[0]).toMatchObject({ family: 'cubic', type: 'outIn', precision: 8 });
    expect(slide.spanParams.bySpan[1]).toMatchObject({ family: 'quad', type: 'out', precision: 16 });
  });

  it('整步跨度：反转参数重烘焙与翻转点集逐点一致；三连音非整步连翻两次零误差还原', () => {
    const param = { kind: 'easing' as const, family: 'quad' as const, type: 'in' as const, precision: 16 as const };
    const make = (endBeat: number): ChartNote[] => {
      const baked = bakeEasingPoints({ lane: 1 }, { lane: 5 }, 0, endBeat, param);
      return [
        { type: 'Single', beat: 0, lane: 0 },
        {
          type: 'Slide',
          connections: [{ beat: 0, lane: 1 }, ...baked, { beat: endBeat, lane: 5 }],
          spanParams: { visibleCount: 2, bySpan: { 0: { ...param } } },
        },
        { type: 'Single', beat: 8, lane: 0 },
      ];
    };

    const wholeNotes = make(4);
    const flipped = timeMirrorSelection(wholeNotes, [whole(0), whole(1), whole(2)], { beatDisplay: BD });
    const slide = flipped.notes[1] as SlideNote;
    const rebaked = reprojectSpanParams(slide, BD) as SlideNote;
    expect(rebaked.connections.length).toBe(slide.connections.length);
    rebaked.connections.forEach((c, i) => {
      const target = slide.connections[i]!;
      expect(c.beat).toBe(target.beat);
      expect(c.lane).toBeCloseTo(target.lane, 12);
      expect(!!c.hidden).toBe(!!target.hidden);
    });

    const third = make(1 / 3);
    const once = timeMirrorSelection(third, [whole(0), whole(1), whole(2)], { beatDisplay: BD });
    const twice = timeMirrorSelection(once.notes, [whole(0), whole(1), whole(2)], { beatDisplay: BD });
    expect(twice.notes).toHaveLength(3);
    expect(noteEqual(twice.notes[0]!, third[0]!)).toBe(true);
    expect(noteEqual(twice.notes[1]!, third[1]!)).toBe(true);
    expect(noteEqual(twice.notes[2]!, third[2]!)).toBe(true);
  });

  it('13 款可逆模板连翻两次还原参数（pulse 映射 pulsePos、hook 互换、分段奇偶翻 mirrored）', () => {
    const cases: SpanTemplateParam[] = [
      { kind: 'template', templateId: 'arc', precision: 16 },
      { kind: 'template', templateId: 'double-arc', precision: 16, amplitudeScale: 1.2 },
      { kind: 'template', templateId: 'chain-bead', precision: 16 },
      { kind: 'template', templateId: 'step', precision: 16, extra: { shape: 'sloped' } },
      { kind: 'template', templateId: 's-curve', precision: 16 },
      { kind: 'template', templateId: 'wave', precision: 16, mirrored: true },
      { kind: 'template', templateId: 'hook-head', precision: 16 },
      { kind: 'template', templateId: 'hook-tail', precision: 16 },
      { kind: 'template', templateId: 'pulse', precision: 16, extra: { pulsePos: 20 } },
      { kind: 'template', templateId: 'zigzag', precision: 16, densityScale: 1 },
      { kind: 'template', templateId: 'gluten-spindle', precision: 16, densityScale: 1 },
      { kind: 'template', templateId: 'chain-square', precision: 16, densityScale: 1 },
      { kind: 'template', templateId: 'chain-alt', precision: 16, densityScale: 1 },
    ];
    for (const param of cases) {
      const notes: ChartNote[] = [
        { type: 'Single', beat: 0, lane: 0 },
        {
          type: 'Slide',
          connections: [{ beat: 0, lane: 1 }, { beat: 4, lane: 5 }],
          spanParams: { visibleCount: 2, bySpan: { 0: param } },
        },
      ];
      const r1 = timeMirrorSelection(notes, [whole(0), whole(1)], { beatDisplay: BD });
      expect(r1.changed, param.templateId).toBe(true);
      const once = (r1.notes[1] as { spanParams?: { bySpan: Record<number, SpanTemplateParam> } }).spanParams;
      expect(once, param.templateId).toBeTruthy();

      const r2 = timeMirrorSelection(r1.notes, [whole(0), whole(1)], { beatDisplay: BD });
      const twice = (r2.notes[1] as { spanParams?: { bySpan: Record<number, SpanTemplateParam> } }).spanParams;
      expect({ ...twice?.bySpan[0] }, param.templateId).toEqual({ ...param });
    }
  });

  it('13 款模板几何逐点时间镜像（含 zigzag/spindle/chain 奇偶双向与 pulse 位置映射）', () => {
    const check = (param: SpanTemplateParam, span: number) => {
      const original = bakeTemplateParam({ lane: 1 }, { lane: 5 }, 0, span, param);
      const revParam = timeReverseTemplateParam(param, span);
      expect(revParam, `${param.templateId}@${span}`).not.toBeNull();
      const reversed = bakeTemplateParam({ lane: 5 }, { lane: 1 }, 0, span, revParam!);
      expect(reversed.length, `${param.templateId}@${span}`).toBe(original.length);
      const used = new Set<number>();
      for (const p of original) {
        const targetBeat = span - p.beat;
        let found = -1;
        for (let i = 0; i < reversed.length; i++) {
          if (used.has(i)) continue;
          const q = reversed[i]!;
          // lane 容差 1e-6：|sin(lobesπt)| 在节点附近的理论 0 实际是 1e-16 量级噪声，
          // pow(0.55) 会把它放大成 ~1e-9 的亚像素差（ADR-0026 §4 允许的采样相位微排）
          if (Math.abs(q.beat - targetBeat) < 1e-9 && Math.abs(q.lane - p.lane) < 1e-6) { found = i; break; }
        }
        expect(found, `${param.templateId}@${span} beat=${p.beat}`).toBeGreaterThanOrEqual(0);
        used.add(found);
      }
    };

    const symmetric: SpanTemplateParam[] = [
      { kind: 'template', templateId: 'arc', precision: 16 },
      { kind: 'template', templateId: 'double-arc', precision: 16, amplitudeScale: 1.2, mirrored: true },
      { kind: 'template', templateId: 'chain-bead', precision: 16 },
      { kind: 'template', templateId: 'step', precision: 16, extra: { shape: 'sloped' } },
      { kind: 'template', templateId: 'step', precision: 16, extra: { shape: 'sharp' } },
      { kind: 'template', templateId: 's-curve', precision: 16 },
      { kind: 'template', templateId: 'wave', precision: 16, mirrored: true },
      { kind: 'template', templateId: 'hook-head', precision: 16 },
      { kind: 'template', templateId: 'hook-tail', precision: 16 },
      { kind: 'template', templateId: 'pulse', precision: 16, extra: { pulsePos: 20 } },
      { kind: 'template', templateId: 'pulse', precision: 16, extra: { pulsePos: 80 } },
    ];
    for (const param of symmetric) check(param, 1);

    // 奇偶双向：zigzag teeth(5 奇 / 16 偶)、spindle steps(9 奇 / 16 偶)、
    // chain-square links(8 偶 / 9 奇)、chain-alt segs(8 偶 / 9 奇)
    check({ kind: 'template', templateId: 'zigzag', precision: 16 }, 5 / 16);
    check({ kind: 'template', templateId: 'zigzag', precision: 16 }, 1);
    check({ kind: 'template', templateId: 'gluten-spindle', precision: 16 }, 9 / 16);
    check({ kind: 'template', templateId: 'gluten-spindle', precision: 16 }, 1);
    check({ kind: 'template', templateId: 'chain-square', precision: 16 }, 1);
    check({ kind: 'template', templateId: 'chain-square', precision: 16 }, 9 / 8);
    check({ kind: 'template', templateId: 'chain-alt', precision: 16 }, 1);
    check({ kind: 'template', templateId: 'chain-alt', precision: 16 }, 9 / 8);

    // issue 293：渐弱 ↔ 渐强互换、拱形保持；zigzag 圆滑波形在任意周期数下恒翻 mirrored；pulse 保留 pulseWidth
    check({ kind: 'template', templateId: 'zigzag', precision: 16, extra: { envelope: 'fade-out', baseline: 100 } }, 1);
    check({ kind: 'template', templateId: 'zigzag', precision: 16, extra: { envelope: 'fade-in', waveShape: 'smooth' } }, 1);
    check({ kind: 'template', templateId: 'zigzag', precision: 16, extra: { envelope: 'arch', waveShape: 'smooth' } }, 3 / 4);
    check({ kind: 'template', templateId: 'pulse', precision: 16, extra: { pulsePos: 20, pulseWidth: 12, envelope: 'fade-out' } }, 1);
    check({ kind: 'template', templateId: 'chain-square', precision: 16, extra: { envelope: 'fade-out', baseline: -100 } }, 9 / 8);
    check({ kind: 'template', templateId: 'chain-bead', precision: 16, extra: { envelope: 'fade-in' } }, 1);
    check({ kind: 'template', templateId: 'chain-alt', precision: 16, extra: { envelope: 'fade-out' } }, 1);

    // 显式参数变换断言：渐弱 ↔ 渐强、圆滑 zigzag 连翻两次还原、pulse 保留 pulseWidth
    const revZigSmooth = timeReverseTemplateParam({
      kind: 'template', templateId: 'zigzag', extra: { waveShape: 'smooth', envelope: 'fade-out' },
    }, 1)!;
    expect(revZigSmooth.mirrored).toBe(true);
    expect(revZigSmooth.extra).toEqual({ waveShape: 'smooth', envelope: 'fade-in' });
    expect(timeReverseTemplateParam(revZigSmooth, 1)).toEqual({
      kind: 'template', templateId: 'zigzag', extra: { waveShape: 'smooth', envelope: 'fade-out' },
    });

    const revPulse = timeReverseTemplateParam({
      kind: 'template', templateId: 'pulse', extra: { pulsePos: 20, pulseWidth: 12, envelope: 'fade-in' },
    }, 1)!;
    expect(revPulse.extra).toEqual({ pulsePos: 80, pulseWidth: 12, envelope: 'fade-out' });
  });

  it('5 款非对称模板 + 未知 ID 退自由段（丢弃该段参数，点集仍反转）', () => {
    for (const templateId of ['heart', 'soft-elastic', 'damped', 'gluten-saw', 'gluten-comb', 'unknown-x']) {
      const notes: ChartNote[] = [
        { type: 'Single', beat: 0, lane: 0 },
        {
          type: 'Slide',
          connections: [{ beat: 0, lane: 1 }, { beat: 4, lane: 5 }],
          spanParams: { visibleCount: 2, bySpan: { 0: { kind: 'template', templateId, precision: 16 } } },
        },
      ];
      const r = timeMirrorSelection(notes, [whole(0), whole(1)], { beatDisplay: BD });
      expect((r.notes[1] as { spanParams?: unknown }).spanParams, templateId).toBeUndefined();
      expect((r.notes[1] as { connections: any[] }).connections.map((c) => c.lane)).toEqual([5, 1]);
    }
  });

  it('NotesEqual 对同点集、仅 spanParams 变化的滑条判为不等（防 pushHistoryIfChanged 吞翻转）', () => {
    const a: ChartNote = {
      type: 'Slide',
      connections: [{ beat: 0, lane: 1 }, { beat: 4, lane: 5 }],
      spanParams: { visibleCount: 2, bySpan: { 0: { kind: 'easing', family: 'quad', type: 'in', precision: 16 } } },
    };
    const b: ChartNote = {
      type: 'Slide',
      connections: [{ beat: 0, lane: 1 }, { beat: 4, lane: 5 }],
      spanParams: { visibleCount: 2, bySpan: { 0: { kind: 'easing', family: 'quad', type: 'out', precision: 16 } } },
    };
    expect(noteEqual(a, b)).toBe(false);
  });
});

describe('issue 270 · 点击 / 框选 / Ctrl+K 选区折叠', () => {
  const slide: ChartNote = {
    type: 'Slide',
    connections: [
      { beat: 1, lane: 0, hidden: true },
      { beat: 2, lane: 1 },
      { beat: 4, lane: 2 },
      { beat: 6, lane: 3, hidden: true },
    ],
  };

  it('框选只覆盖部分可见结点 → 不参与、保留子件；全覆盖 → 折叠为整条', () => {
    const notes: ChartNote[] = [{ type: 'Single', beat: 0, lane: 0 }, slide];
    const partial: SelectionItem[] = [whole(0), { kind: 'slideNode', noteIndex: 1, connIndex: 1 }];
    const r = timeMirrorSelection(notes, partial, { beatDisplay: BD });
    expect(r.selection).toEqual(partial);
    const full: SelectionItem[] = [whole(0), { kind: 'slideNode', noteIndex: 1, connIndex: 1 }, { kind: 'slideNode', noteIndex: 1, connIndex: 2 }];
    const rf = timeMirrorSelection(notes, full, { beatDisplay: BD });
    expect(rf.selection).toEqual([whole(0), whole(1)]);
  });

  it('execMirrorVerticalOps（Ctrl+K）把完整覆盖的滑条折叠为 {kind:note} 并产出 setNotes', () => {
    const notes: ChartNote[] = [{ type: 'Single', beat: 0, lane: 0 }, slide];
    const items: SelectionItem[] = [whole(0), { kind: 'slideNode', noteIndex: 1, connIndex: 1 }, { kind: 'slideNode', noteIndex: 1, connIndex: 2 }];
    const ops = execMirrorVerticalOps({ notes, selectedItems: items, beatDisplay: BD });
    expect(ops[0]).toEqual({ t: 'setSelection', items: [whole(0), whole(1)] });
    expect(ops.filter((o) => o.t === 'setNotes')).toHaveLength(1); // 一次有效翻转 = 一步撤销
  });

  it('上下镜像态点击半选滑条的未高亮端 → 按整条归属命中，连同蓝键整片翻转', () => {
    const notes: ChartNote[] = [{ type: 'Single', beat: 0, lane: 0 }, slide];
    const selected: SelectionItem[] = [whole(0), { kind: 'slideNode', noteIndex: 1, connIndex: 1 }];
    const hit: SelectionItem = { kind: 'slideNode', noteIndex: 1, connIndex: 2 };
    const targets = verticalMirrorTargets(notes, hit, selected);
    expect(targets).toEqual([whole(0), whole(1)]);

    const ops = clickOps({
      tool: 'mirror', notes, hit, pos: { beat: 0, lane: 0 }, slideBuffer: null, lastBpm: null,
      clipboard: [], pastePattern: null, chartEndBeat: 999, beatDisplay: BD, selectedItems: selected,
      mirror: { mode: 'vertical', isBeforeOrigin: beforeZero },
    });
    expect(ops[0]).toEqual({ t: 'setSelection', items: [whole(0), whole(1)] });
    expect(ops.some((o) => o.t === 'setNotes')).toBe(true);
  });

  it('上下镜像态点击选区外滑条 → 清旧选区、整条参与；单颗点音符只回写选区', () => {
    const notes: ChartNote[] = [{ type: 'Single', beat: 0, lane: 0 }, slide];
    const ops = clickOps({
      tool: 'mirror', notes, hit: { kind: 'slideRegion', noteIndex: 1, connIndex: 0 },
      pos: { beat: 0, lane: 0 }, slideBuffer: null, lastBpm: null,
      clipboard: [], pastePattern: null, chartEndBeat: 999, beatDisplay: BD, selectedItems: [whole(0)],
      mirror: { mode: 'vertical', isBeforeOrigin: beforeZero },
    });
    expect(ops[0]).toEqual({ t: 'setSelection', items: [whole(1)] });
    expect(ops.some((o) => o.t === 'setNotes')).toBe(true);

    const single: ChartNote[] = [{ type: 'Single', beat: 3, lane: 2 }];
    const noop = clickOps({
      tool: 'mirror', notes: single, hit: whole(0),
      pos: { beat: 3, lane: 2 }, slideBuffer: null, lastBpm: null,
      clipboard: [], pastePattern: null, chartEndBeat: 999, beatDisplay: BD, selectedItems: [],
      mirror: { mode: 'vertical', isBeforeOrigin: beforeZero },
    });
    expect(noop).toEqual([{ t: 'setSelection', items: [whole(0)] }]);
  });

  it('框选矩阵：上下模式空操作不发 setNotes；horizontal 分支语义不变', () => {
    const notes: ChartNote[] = [{ type: 'Single', beat: 3, lane: 2 }];
    const vertical = boxSelectOps('mirror', notes, [whole(0)], [], null, BD, { mode: 'vertical' });
    expect(vertical).toEqual([{ t: 'setSelection', items: [whole(0)] }]);
    const horizontal = boxSelectOps('mirror', notes, [whole(0)], [], null, BD, { mode: 'horizontal' });
    expect(horizontal.some((o) => o.t === 'setNotes')).toBe(true);
  });
});

describe('issue 270 · 幽灵预览与执行同源', () => {
  it('单颗点音符 → 原地幽灵；< 0 拒绝 → 无幽灵；自对称滑条 → 无幽灵', () => {
    const point: ChartNote = { type: 'Single', beat: 3, lane: 2 };
    expect(timeMirrorGhostNotes([point], [whole(0)], { beatDisplay: BD })).toEqual([point]);
    expect(timeMirrorGhostNotes([point], [whole(0)], { beatDisplay: BD, isBeforeOrigin: () => true })).toEqual([]);

    const symmetric: ChartNote = {
      type: 'Slide',
      connections: [{ beat: 2, lane: 3, subBeat: 2 }, { beat: 6, lane: 3 }],
    };
    expect(timeMirrorGhostNotes([symmetric], [whole(0)], { beatDisplay: BD })).toEqual([]);
  });

  it('悬停选区外整条滑条 → 只给该条画整条反转幽灵（按自身 bbox）', () => {
    const slide: ChartNote = {
      type: 'Slide',
      connections: [{ beat: 1, lane: 1 }, { beat: 3, lane: 3 }, { beat: 6, lane: 5 }],
    };
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 0 },
      slide,
      { type: 'Single', beat: 8, lane: 0 },
    ];
    // 滑条不在选区：命中它 → 清旧选区只作用整条；轴 = 自身 1..6
    const targets = verticalMirrorTargets(notes, { kind: 'slideNode', noteIndex: 1, connIndex: 0 }, [whole(2)]);
    expect(targets).toEqual([whole(1)]);
    const ghosts = timeMirrorGhostNotes(notes, targets!, { beatDisplay: BD });
    const ghost = ghosts[0] as { connections: { beat: number; lane: number }[] };
    expect(ghost.connections.map((c) => c.beat)).toEqual([1, 4, 6]);
    expect(ghost.connections.map((c) => c.lane)).toEqual([5, 3, 1]);
  });

  it('三结点滑条点 A→B 段带 → 按整条命中，幽灵覆盖整条（不只 A→B 子件）', () => {
    const slide3: ChartNote = {
      type: 'Slide',
      connections: [{ beat: 2, lane: 1 }, { beat: 6, lane: 3 }, { beat: 10, lane: 5 }],
    };
    const notes: ChartNote[] = [{ type: 'Single', beat: 0, lane: 0 }, slide3];
    const selected: SelectionItem[] = [whole(0), { kind: 'slideRegion', noteIndex: 1, connIndex: 0 }];
    const targets = verticalMirrorTargets(
      notes, { kind: 'slideRegion', noteIndex: 1, connIndex: 0 }, selected,
    );
    expect(targets).toEqual([whole(0), whole(1)]);
    const ghosts = timeMirrorGhostNotes(notes, targets!, { beatDisplay: BD });
    const ghostSlide = ghosts.find((n) => n.type === 'Slide') as { connections: { beat: number }[] };
    // 轴 0..10：三个结点全部反射（2→8、6→4、10→0），幽灵不得只覆盖 A→B
    expect(ghostSlide.connections.map((c) => c.beat)).toEqual([0, 4, 8]);
  });

  it('混组预览 = 实际可动集合（部分滑条不参与），且与实际执行结果一致', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 0 },
      { type: 'Slide', connections: [{ beat: 100, lane: 1 }, { beat: 104, lane: 2 }] },
    ];
    const items: SelectionItem[] = [whole(0), { kind: 'slideNode', noteIndex: 1, connIndex: 0 }];
    // 只有蓝键 actionable → 轴为自己 → 原地幽灵
    expect(timeMirrorGhostNotes(notes, items, { beatDisplay: BD })).toEqual([notes[0]]);
    // 加一颗远处蓝键后轴被拉开 → 幽灵 = 实际反射结果
    const withFar: ChartNote[] = [...notes, { type: 'Single', beat: 8, lane: 0 }];
    const ghostItems: SelectionItem[] = [...items, whole(2)];
    const ghosts = timeMirrorGhostNotes(withFar, ghostItems, { beatDisplay: BD });
    expect(ghosts.map((n) => (n as { beat: number }).beat)).toEqual([8, 0]);
  });
});

// ══════════════════ issue 281：Ctrl+K 无选区回落 hoverItem（整对象级）══════════════════
describe('issue 281 · execMirrorVerticalOps（Ctrl+K）无选区回落 hoverItem', () => {
  const slide3: ChartNote = {
    type: 'Slide',
    connections: [{ beat: 2, lane: 1, subBeat: 0 }, { beat: 4, lane: 3, subBeat: 0 }, { beat: 9, lane: 5, subBeat: 0 }],
  };

  it('无选区悬停滑条结点 / 段带：整条翻转且不产出 setSelection', () => {
    for (const hit of [
      { kind: 'slideNode', noteIndex: 0, connIndex: 0 } as SelectionItem,
      { kind: 'slideRegion', noteIndex: 0, connIndex: 1 } as SelectionItem,
    ]) {
      const ops = execMirrorVerticalOps({ notes: [slide3], selectedItems: [], beatDisplay: BD, hit });
      expect(ops).toHaveLength(1);
      expect(ops[0]!.t).toBe('setNotes');
      const out = (ops[0] as { notes: ChartNote[] }).notes[0] as SlideNote;
      // 轴 2..9：2→9、4→7、9→2；lane 随反转 [5, 3, 1]
      expect(out.connections.map((c) => c.beat)).toEqual([2, 7, 9]);
      expect(out.connections.map((c) => c.lane)).toEqual([5, 3, 1]);
    }
  });

  it('无选区悬停单颗点音符 / BPM / 空白：静默无事发生（不作废 pristine）', () => {
    const point: ChartNote = { type: 'Single', beat: 3, lane: 2 };
    expect(execMirrorVerticalOps({ notes: [point], selectedItems: [], beatDisplay: BD, hit: whole(0) }))
      .toEqual([]);
    expect(execMirrorVerticalOps({ notes: [{ type: 'BPM', beat: 0, bpm: 120 }, point], selectedItems: [], beatDisplay: BD, hit: whole(0) }))
      .toEqual([]);
    expect(execMirrorVerticalOps({ notes: [point], selectedItems: [], beatDisplay: BD, hit: null }))
      .toEqual([]);
  });

  it('无选区悬停且反射落入深倒流负秒区 → 整次拒绝（[]）', () => {
    const rejected: ChartNote = {
      type: 'Slide',
      connections: [{ beat: 2, lane: 1 }, { beat: 4, lane: 2 }, { beat: 10, lane: 3 }],
    };
    expect(execMirrorVerticalOps({
      notes: [rejected], selectedItems: [], beatDisplay: BD, hit: whole(0),
      // 轴 2..10：结点 4 反射到 8，落在 (7.5, 8.5) 的负秒区
      isBeforeOrigin: (beat) => beat > 7.5 && beat < 8.5,
    })).toEqual([]);
  });

  it('有选区：忽略 hit 优先翻选区（选区更新口径不变，完整覆盖滑条折叠为整条）', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 0 },
      { type: 'Slide', connections: [{ beat: 2, lane: 1 }, { beat: 6, lane: 2 }] },
    ];
    const sel: SelectionItem[] = [whole(0), whole(1)];
    const ops = execMirrorVerticalOps({ notes, selectedItems: sel, beatDisplay: BD, hit: null });
    expect(ops[0]).toEqual({ t: 'setSelection', items: sel });
    expect(ops.some((o) => o.t === 'setNotes')).toBe(true);
  });
});
