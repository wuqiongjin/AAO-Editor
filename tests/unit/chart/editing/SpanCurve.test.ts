// issue 09 S2 / ADR-0009 §1-§2：段曲线生成器锁测（烘焙语义 / 护栏 / 重投影 / 导出剥离）。
import { describe, it, expect } from 'vitest';
import type { ConnectionNote, SlideNote, SpanEasingParam, SpanTemplateParam } from '@/src/chart/types';
import {
  applyParamToAllSpans, applyTemplateToSpan, bakeEasingPoints, bakeSpanPoints, bendSpan, buildChainedSlide, buildPenSlide, effectiveSpanParams, followSpanCurves,
  regenerateSpan, remapFreeSpanHidden, remapVisibleIndex, reprojectSpanParams, connTrueBeat, pinchWeight, sampleLaneProfile, smoothBendSpan,
  mirrorSpanParam, pruneSpanParam,
} from '@/src/chart/editing/SpanCurve';
import { convertNotesToChartCode, convertChartCodeToNotes, validateChartCode } from '@/src/chart/editing/ChartConverter';
import { effectiveSpanApplyMode, shapeTemplateById, templateSupportsFill } from '@/src/chart/editing/ShapeTemplates';
import { mirrorNote } from '@/src/chart/editing/NoteEditing';

const param = (over: Partial<SpanEasingParam> = {}): SpanEasingParam => ({
  kind: 'easing',
  family: over.family ?? 'quad',
  type: over.type ?? 'in',
  precision: over.precision ?? 16,
});

describe('issue 09 · bakeEasingPoints（Bestdori 生成语义）', () => {
  it('quad/in 1拍 0→4 lane：f=16，p=1..15，beat=起拍+p/16，lane=4(p/16)²，全 hidden', () => {
    const pts = bakeEasingPoints({ lane: 0 }, { lane: 4 }, 1, 2, param());
    expect(pts).toHaveLength(15);
    expect(pts.every((p) => p.hidden === true)).toBe(true);
    expect(pts[0]!.beat).toBeCloseTo(1 + 1 / 16, 12);
    expect(pts[0]!.lane).toBeCloseTo(4 * Math.pow(1 / 16, 2), 12);
    expect(pts[3]!.beat).toBeCloseTo(1.25, 12);
    expect(pts[3]!.lane).toBeCloseTo(4 * 0.25 * 0.25, 12); // p=4 → (4/16)²=1/16 → 0.25
    expect(pts[7]!.beat).toBeCloseTo(1.5, 12);
    expect(pts[7]!.lane).toBeCloseTo(1.0, 12);
    expect(pts[14]!.beat).toBeCloseTo(1 + 15 / 16, 12);
    // 单调递增（beat 与 lane）
    for (let i = 1; i < pts.length; i++) {
      expect(pts[i]!.beat).toBeGreaterThan(pts[i - 1]!.beat);
      expect(pts[i]!.lane).toBeGreaterThanOrEqual(pts[i - 1]!.lane);
    }
  });

  it('lane 钳制 0..6 且允许小数（elastic 过冲被夹在轨道内）', () => {
    const pts = bakeEasingPoints({ lane: 0 }, { lane: 1 }, 0, 4, param({ family: 'elastic', type: 'out', precision: 16 }));
    for (const p of pts) {
      expect(p.lane).toBeGreaterThanOrEqual(0);
      expect(p.lane).toBeLessThanOrEqual(6);
    }
    const pts2 = bakeEasingPoints({ lane: 0 }, { lane: 6.5 }, 0, 2, param({ family: 'back', type: 'out', precision: 16 }));
    expect(Math.max(...pts2.map((p) => p.lane))).toBeLessThanOrEqual(6);
  });

  it('拍差小于一步 → 零采样点（直线段退化）', () => {
    expect(bakeEasingPoints({ lane: 1 }, { lane: 2 }, 1, 1 + 1 / 64, param({ precision: 16 }))).toHaveLength(0);
  });

  it('connTrueBeat：beat 十进制 + subBeat/beatDisplay 细分（负 subBeat 归 0，beatDisplay<=0 兜底 1）', () => {
    expect(connTrueBeat({ beat: 1.25 }, 4)).toBe(1.25);
    expect(connTrueBeat({ beat: 1, subBeat: 2 }, 4)).toBe(1.5);
    expect(connTrueBeat({ beat: 1, subBeat: -2 }, 4)).toBe(1);
    expect(connTrueBeat({ beat: 1, subBeat: 2 }, 0)).toBe(3);
  });
});

describe('issue 09 · buildChainedSlide（链式草稿）', () => {
  it('两段各配参数：连接点 = 端点×3 + 各段烘焙点；spanParams 计数 = 可见结点数', () => {
    const slide = buildChainedSlide(
      [{ beat: 1, lane: 1 }, { beat: 2, lane: 2 }, { beat: 4, lane: 2 }],
      { 0: param(), 1: param({ family: 'cubic', type: 'out' }) },
      4,
    );
    expect(slide.connections[0]).toMatchObject({ beat: 1, lane: 1 });
    expect(slide.connections.filter((c) => !c.hidden).map((c) => c.beat)).toEqual([1, 2, 4]);
    // 第一段 16 点、第二段 48 点（2 拍 × 1/16 → f=32... 修正：diff=2, precision=16 → f=32，31 点）
    const seg1 = slide.connections.filter((c) => c.hidden && c.beat > 1 && c.beat < 2);
    const seg2 = slide.connections.filter((c) => c.hidden && c.beat > 2 && c.beat < 4);
    expect(seg1).toHaveLength(15);
    expect(seg2).toHaveLength(31);
    expect(slide.spanParams).toEqual({ visibleCount: 3, bySpan: { 0: param(), 1: param({ family: 'cubic', type: 'out' }) } });
  });

  it('产物过 validateChartCode（首尾非 hidden、beat/lane 有限且在界内）', () => {
    const slide = buildChainedSlide(
      [{ beat: 1, lane: 0 }, { beat: 3, lane: 6 }],
      { 0: param({ family: 'back', type: 'out' }) },
      4,
    );
    const chart = [{ type: 'BPM' as const, beat: 0, bpm: 120 }, slide];
    expect(validateChartCode(convertNotesToChartCode(chart)).valid).toBe(true);
  });
});

describe('issue 09 · 参数自失效护栏（ADR-0009 §1 一致性规则）', () => {
  it('可见结点数失配 → effectiveSpanParams 返回空（退化普通点集段）', () => {
    const slide = buildChainedSlide([{ beat: 1, lane: 1 }, { beat: 2, lane: 2 }], { 0: param() }, 4);
    expect(Object.keys(effectiveSpanParams(slide))).toEqual(['0']);
    // 模拟手工改动可见序列（删端点/拆条/组合/92 转 hidden……任何让可见计数变化的路径）
    const tampered: SlideNote = { ...slide, connections: slide.connections.slice(0, -1) };
    expect(effectiveSpanParams(tampered)).toEqual({});
    const hiddenized: SlideNote = {
      ...slide,
      connections: [{ ...slide.connections[0]!, hidden: true }, ...slide.connections.slice(1)],
    };
    expect(effectiveSpanParams(hiddenized)).toEqual({});
  });

  it('hidden 点增删不影响护栏（hidden 不是可见序列）', () => {
    const slide = buildChainedSlide([{ beat: 1, lane: 1 }, { beat: 2, lane: 2 }], { 0: param() }, 4);
    const noHidden: SlideNote = { ...slide, connections: slide.connections.filter((c) => !c.hidden) };
    expect(effectiveSpanParams(noHidden)).toEqual({ 0: param() });
  });
});

describe('issue 09 · regenerateSpan（就地重应用/换缓动唯一写路径）', () => {
  it('直线段 [A,B] 重应用 → 烘焙 hidden；再次换缓动 → 替换不叠加', () => {
    const base: SlideNote = { type: 'Slide', connections: [{ beat: 1, lane: 0 }, { beat: 2, lane: 4 }] };
    const once = regenerateSpan(base, 0, param(), 4) as SlideNote;
    expect(once.connections.filter((c) => c.hidden)).toHaveLength(15);
    const twice = regenerateSpan(once, 0, param({ precision: 32 }), 4) as SlideNote;
    expect(twice.connections.filter((c) => c.hidden)).toHaveLength(31);
    expect(twice.spanParams?.bySpan[0]).toEqual(param({ precision: 32 }));
    expect(effectiveSpanParams(twice)[0]).toEqual(param({ precision: 32 }));
  });

  it('三可见结点：只动目标段，邻段 hidden 原样保留', () => {
    const slide = buildChainedSlide(
      [{ beat: 1, lane: 0 }, { beat: 2, lane: 2 }, { beat: 3, lane: 4 }],
      { 0: param(), 1: param({ family: 'sine', type: 'out' }) },
      4,
    );
    const seg1Before = slide.connections.filter((c) => c.hidden && c.beat > 2);
    const edited = regenerateSpan(slide, 0, param({ precision: 32 }), 4) as SlideNote;
    const seg1After = edited.connections.filter((c) => c.hidden && c.beat > 2);
    expect(seg1After).toEqual(seg1Before); // 第二段逐点不动
    expect(edited.connections.filter((c) => c.hidden && c.beat < 2)).toHaveLength(31);
  });

  it('非法段序数 → 原样返回', () => {
    const base: SlideNote = { type: 'Slide', connections: [{ beat: 1, lane: 0 }, { beat: 2, lane: 4 }] };
    expect(regenerateSpan(base, 5, param(), 4)).toBe(base);
  });
});

describe('issue 276 · applyParamToAllSpans（单趟重建，语义 = 逐段 regenerateSpan）', () => {
  it('多段同时应用：可见序列不变、每段记录参数、段内旧 hidden 替换、首尾段外 hidden 原样', () => {
    const leading: ConnectionNote = { beat: 0.5, lane: 0, hidden: true };
    const trailing: ConnectionNote = { beat: 3.5, lane: 6, hidden: true };
    const base: SlideNote = {
      type: 'Slide',
      connections: [
        leading,
        { beat: 1, lane: 0 },
        { beat: 1.5, lane: 2, hidden: true }, // 段内旧采样点 → 应被替换
        { beat: 2, lane: 4 },
        { beat: 2.5, lane: 5, hidden: true }, // 段内旧采样点 → 应被替换
        { beat: 3, lane: 6 },
        trailing,
      ],
    };
    const out = applyParamToAllSpans(base, param(), 4) as SlideNote;
    expect(out.connections[0]).toBe(leading); // 首部段外 hidden 原样引用
    expect(out.connections[out.connections.length - 1]).toBe(trailing); // 尾部同理
    const visible = (s: SlideNote) => s.connections.filter((c) => !c.hidden).map((c) => [c.beat, c.lane]);
    expect(visible(out)).toEqual(visible(base)); // 可见序列不变
    expect(out.connections.filter((c) => c.hidden)).toHaveLength(32); // 每段 15 + 段外 2（旧 hidden 不叠加）
    expect(effectiveSpanParams(out)[0]).toEqual(param());
    expect(effectiveSpanParams(out)[1]).toEqual(param());
    expect(out.spanParams?.visibleCount).toBe(3);
  });

  it('脏 spanParams（visibleCount 失配）→ 护栏口径：旧 bySpan 丢弃，只留本次逐段参数', () => {
    const base: SlideNote = {
      type: 'Slide',
      connections: [{ beat: 1, lane: 0 }, { beat: 2, lane: 2 }, { beat: 3, lane: 4 }],
      spanParams: { visibleCount: 99, bySpan: { 0: param({ family: 'sine' }), 5: param() } },
    };
    const out = applyParamToAllSpans(base, param(), 4) as SlideNote;
    expect(effectiveSpanParams(out)).toEqual({ 0: param(), 1: param() });
    expect(out.spanParams?.visibleCount).toBe(3);
  });

  it('退化滑条（可见 < 2）→ 原引用返回（不制造无变化快照）', () => {
    const base: SlideNote = {
      type: 'Slide',
      connections: [{ beat: 1, lane: 0 }, { beat: 2, lane: 2, hidden: true }],
    };
    expect(applyParamToAllSpans(base, param(), 4)).toBe(base);
  });

  it('与逐段 regenerateSpan 结果逐字一致（含已有部分段参数）', () => {
    const base = buildChainedSlide(
      [{ beat: 1, lane: 0 }, { beat: 2, lane: 2 }, { beat: 4, lane: 6 }],
      { 0: param({ family: 'sine', type: 'out' }) },
      4,
    );
    let loop: SlideNote = base;
    for (let i = 0; i < 2; i++) loop = regenerateSpan(loop, i, param({ precision: 8 }), 4) as SlideNote;
    expect(applyParamToAllSpans(base, param({ precision: 8 }), 4)).toEqual(loop);
  });
});

describe('issue 09 · reprojectSpanParams（端点拖动 = 重投影，参数保留）', () => {
  it('可见端点新位后：段内 hidden 按原参数重烘焙，参数不丢', () => {
    const slide = buildChainedSlide(
      [{ beat: 1, lane: 0 }, { beat: 2, lane: 2 }, { beat: 3, lane: 4 }],
      { 0: param(), 1: param() },
      4,
    );
    // 模拟拖拽已把中间可见结点移位（beat 2→2.5, lane 2→3）
    const moved: SlideNote = {
      ...slide,
      connections: slide.connections.map((c) => (!c.hidden && c.beat === 2 ? { ...c, beat: 2.5, lane: 3 } : c)),
    };
    const out = reprojectSpanParams(moved, 4) as SlideNote;
    expect(effectiveSpanParams(out)).toEqual({ 0: param(), 1: param() });
    // 第一段烘焙点整体落在 [1, 2.5]：quad/in、f=24，p=8 → beat 1.5、lane = 3·(8/24)² = 1/3
    const seg1Mid = out.connections.find((c) => c.hidden && Math.abs(c.beat - 1.5) < 1e-9)!;
    expect(seg1Mid.lane).toBeCloseTo(1 / 3, 6);
  });

  it('模板段端点拖拽重投影：保留 templateId 与 precision 并按新跨度重采样', () => {
    const tplParam: SpanParam = { kind: 'template', templateId: 's-curve', precision: 64 };
    const slide = buildChainedSlide(
      [{ beat: 1, lane: 0 }, { beat: 2, lane: 0 }],
      { 0: tplParam },
      4,
    );
    // 初始 1 拍 64 档保底 64 份细分 -> 63 个 hidden 点
    expect(slide.connections.filter((c) => c.hidden)).toHaveLength(63);

    // 拖动终点至 beat 3（跨度由 1 拍变更为 2 拍）
    const moved: SlideNote = {
      ...slide,
      connections: slide.connections.map((c) => (!c.hidden && c.beat === 2 ? { ...c, beat: 3 } : c)),
    };
    const out = reprojectSpanParams(moved, 4) as SlideNote;
    expect(effectiveSpanParams(out)[0]).toEqual(tplParam);
    // 2 拍 × 64 精度 = 128 份细分 -> 127 个 hidden 点
    expect(out.connections.filter((c) => c.hidden)).toHaveLength(127);
  });

  it('无参数的滑条 → 原样返回（自由段不动）', () => {
    const base: SlideNote = {
      type: 'Slide',
      connections: [{ beat: 1, lane: 0 }, { beat: 1.5, lane: 2, hidden: true }, { beat: 2, lane: 4 }],
    };
    expect(reprojectSpanParams(base, 4)).toBe(base);
  });

  it('模板段水平镜像后再拖动端点：保持镜像方向，不强制镜像回去（issue 225）', () => {
    // 初始 arc 模板（弧线向右拱起，lane 增加）
    const slide = buildChainedSlide(
      [{ beat: 1, lane: 1 }, { beat: 3, lane: 1 }],
      { 0: { kind: 'template', templateId: 'arc', precision: 16 } },
      4,
    );
    const midInitial = slide.connections.find((c) => c.hidden && Math.abs(c.beat - 2) < 1e-6)!;
    expect(midInitial.lane).toBeGreaterThan(1); // 向右拱起

    // 水平镜像：1 -> 5，弧线应该向左拱起（lane < 5）
    const mirrored = mirrorNote(slide) as SlideNote;
    const midMirrored = mirrored.connections.find((c) => c.hidden && Math.abs(c.beat - 2) < 1e-6)!;
    expect(midMirrored.lane).toBeLessThan(5);

    // 拖动终点至 beat 4（触发重投影）
    const moved: SlideNote = {
      ...mirrored,
      connections: mirrored.connections.map((c) => (!c.hidden && c.beat === 3 ? { ...c, beat: 4 } : c)),
    };
    const out = reprojectSpanParams(moved, 4) as SlideNote;
    // 重投影后，中间采样点依然必须向左拱起（lane < 5），不能反弹向右拱起
    const midReprojected = out.connections.find((c) => c.hidden && Math.abs(c.beat - 2.5) < 1e-6)!;
    expect(midReprojected.lane).toBeLessThan(5);
    expect(effectiveSpanParams(out)[0]).toEqual({
      kind: 'template',
      templateId: 'arc',
      precision: 16,
      mirrored: true,
    });
  });

  it('缓动段水平镜像后再拖动端点：保持原缓动原型重投影，不反弹（issue 225）', () => {
    const slide = buildChainedSlide(
      [{ beat: 1, lane: 0 }, { beat: 2, lane: 4 }],
      { 0: param({ family: 'quad', type: 'in' }) },
      4,
    );
    const mirrored = mirrorNote(slide) as SlideNote;
    expect(effectiveSpanParams(mirrored)[0]).toEqual(param({ family: 'quad', type: 'in' }));

    // 拖动终点至 beat 3
    const moved: SlideNote = {
      ...mirrored,
      connections: mirrored.connections.map((c) => (!c.hidden && c.beat === 2 ? { ...c, beat: 3 } : c)),
    };
    const out = reprojectSpanParams(moved, 4) as SlideNote;
    expect(effectiveSpanParams(out)[0]).toEqual(param({ family: 'quad', type: 'in' }));
    // 镜像后起点 lane=6，终点 lane=2。quad/in 从 6 下降到 2。
    // 中点 beat 2 (半程) 的 lane: 6 + (2 - 6)*(0.5)^2 = 6 - 4*0.25 = 5.0
    const mid = out.connections.find((c) => c.hidden && Math.abs(c.beat - 2) < 1e-6)!;
    expect(mid.lane).toBeCloseTo(5.0, 6);
  });
});

describe('issue 09 · 导出剥离与导入自由段（ADR-0009 §1 与 Bestdori 的边界）', () => {
  it('convertNotesToChartCode 不写 spanParams（谱面代码/Bestdori 导出天然纯净）', () => {
    const slide = buildChainedSlide([{ beat: 1, lane: 1 }, { beat: 2, lane: 2 }], { 0: param() }, 4);
    const code = convertNotesToChartCode([slide]);
    expect(code[0]).not.toHaveProperty('spanParams');
    expect(JSON.stringify(code)).not.toContain('spanParams');
  });

  it('导入（含 hidden 的谱面代码）→ 无参数自由段，点集逐字保留（不做拟合）', () => {
    const code = [{
      type: 'Slide' as const,
      connections: [
        { beat: 8, lane: 0 },
        { beat: 8.0625, lane: 0.63, hidden: true },
        { beat: 8.5, lane: 2 },
      ],
    }];
    const notes = convertChartCodeToNotes(code);
    const slide = notes[0] as SlideNote;
    expect(slide.spanParams).toBeUndefined();
    expect(slide.connections[1]).toEqual({ beat: 8.0625, lane: 0.63, hidden: true, flick: undefined, skill: undefined });
  });

  it('buildPenSlide：起终点可见、途中全 hidden、无参数', () => {
    const pen = buildPenSlide({ beat: 1, lane: 1 }, [{ beat: 1.5, lane: 2.4 }, { beat: 2, lane: 1.2 }], { beat: 3, lane: 0 });
    expect(pen.connections[0]).toEqual({ beat: 1, lane: 1 });
    expect(pen.connections.at(-1)).toEqual({ beat: 3, lane: 0 });
    expect(pen.connections.filter((c) => c.hidden)).toHaveLength(2);
    expect(pen.spanParams).toBeUndefined();
    expect((pen.connections[1] as ConnectionNote).hidden).toBe(true);
  });
});

describe('issue 09 S3 · bendSpan（拉弓变形 / ADR-0009 §4）', () => {
  const slide = buildChainedSlide([{ beat: 1, lane: 2 }, { beat: 3, lane: 2 }], { 0: param({ family: 'sine', type: 'inOut' }) }, 4);

  it('两端锚定：端点 lane 不动；中点权重 1（全跟）、靠近端点少跟；beat 不动', () => {
    const bent = bendSpan(slide, 0, 2, 4) as SlideNote;
    expect(bent.connections[0]).toMatchObject({ lane: 2 });
    expect(bent.connections.at(-1)).toMatchObject({ lane: 2 });
    const mid = bent.connections.find((c) => c.hidden && Math.abs(c.beat - 2) < 1e-9)!;
    expect(mid.lane).toBeCloseTo(4, 9); // t=0.5 → w=1 → 2+2
    const near = bent.connections.find((c) => c.hidden && Math.abs(c.beat - 1.25) < 1e-9)!;
    // t=0.125 → 三角权重 w=0.25 → 2+0.5=2.5
    expect(near.lane).toBeCloseTo(2.5, 9);
    // beat 恒不变（拉弓只动 lane）
    expect(bent.connections.map((c) => c.beat)).toEqual(slide.connections.map((c) => c.beat));
  });

  it('一动就自由化：被拨段参数清除；其余段参数保留', () => {
    const two = buildChainedSlide(
      [{ beat: 1, lane: 0 }, { beat: 2, lane: 2 }, { beat: 3, lane: 4 }],
      { 0: param(), 1: param({ family: 'sine', type: 'out' }) },
      4,
    );
    // edge 16 = 第二段的第一条边（第一段 15 hidden → 段 0 覆盖 edge 0..15）
    const bent = bendSpan(two, 16, 1, 4) as SlideNote;
    expect(effectiveSpanParams(bent)[1]).toBeUndefined();
    expect(effectiveSpanParams(bent)[0]).toEqual(param());
    expect(bent.spanParams?.visibleCount).toBe(3);
  });

  it('拨普通段（无 hidden）= 自动补采样点转化（Q10=B），出生即 SP 段', () => {
    const plain: SlideNote = { type: 'Slide', connections: [{ beat: 1, lane: 0 }, { beat: 2, lane: 0 }] };
    const bent = bendSpan(plain, 0, 3, 4) as SlideNote;
    expect(bent.connections.filter((c) => c.hidden).length).toBeGreaterThanOrEqual(8);
    expect(bent.connections[0]).toMatchObject({ lane: 0 });
    expect(bent.connections.at(-1)).toMatchObject({ lane: 0 });
    const mid = bent.connections.find((c) => c.hidden && Math.abs(c.beat - 1.5) < 1e-9)!;
    expect(mid.lane).toBeCloseTo(3, 9);
    expect(bent.spanParams).toBeUndefined(); // 自由段
  });

  it('dLane=0 / 越界 edge → 原引用（无变化）', () => {
    expect(bendSpan(slide, 0, 0, 4)).toBe(slide);
    expect(bendSpan(slide, 32, 2, 4)).toBe(slide); // 2 拍 1/16 → 32 条 edge，32 越界
  });
});

describe('issue 108 · 捏形（位移场峰值 = 抓取点 / ADR-0009 §4）', () => {
  /** 段 1→2，15 个 hidden（1/16 栅格），全程 lane 2 */
  const span = (): SlideNote => {
    const conns: ConnectionNote[] = [{ beat: 1, lane: 2, subBeat: 0 }];
    for (let p = 1; p < 16; p++) conns.push({ beat: 1 + p / 16, lane: 2, subBeat: 0, hidden: true });
    conns.push({ beat: 2, lane: 2, subBeat: 0 });
    return { type: 'Slide', connections: conns } as SlideNote;
  };
  const laneAt = (s: SlideNote, beat: number) =>
    s.connections.find((c) => Math.abs(c.beat - beat) < 1e-9)!.lane;

  it('pinchWeight：grabT=0.5 与旧三角权重逐点相同（拉弓 = 抓中点的特例）', () => {
    for (const t of [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1]) {
      expect(pinchWeight(t, 0.5)).toBeCloseTo(1 - Math.abs(2 * t - 1), 12);
    }
  });

  it('pinchWeight：grabT=0.25 → 两端 0、峰值 1、左陡右缓', () => {
    expect(pinchWeight(0, 0.25)).toBeCloseTo(0, 12);
    expect(pinchWeight(1, 0.25)).toBeCloseTo(0, 12);
    expect(pinchWeight(0.25, 0.25)).toBeCloseTo(1, 12);
    expect(pinchWeight(0.125, 0.25)).toBeCloseTo(0.5, 12);        // 左：t/g
    expect(pinchWeight(0.625, 0.25)).toBeCloseTo(0.5, 12);        // 右：(1-t)/(1-g)
    // 左陡右缓：距抓取点同为 0.125 的两侧不对称（左 0.5 < 右 0.8333）
    expect(pinchWeight(0.375, 0.25)).toBeCloseTo(0.625 / 0.75, 12);
  });

  it('pinchWeight：grabT 落在 0/1 边界不产生 NaN / Infinity', () => {
    for (const g of [0, 1]) {
      for (const t of [0, 0.5, 1]) {
        expect(Number.isFinite(pinchWeight(t, g))).toBe(true);
      }
    }
  });

  it('抓中点 = 旧行为（不传 grabBeat 与传中点拍位结果一致）', () => {
    const a = bendSpan(span(), 0, 2, 4) as SlideNote;
    const b = bendSpan(span(), 0, 2, 4, 16, 1.5) as SlideNote;
    expect(b.connections.map((c) => c.lane)).toEqual(a.connections.map((c) => c.lane));
  });

  it('抓非中点：峰值落在抓取点（lane 增量 = dLane）、两端锚定、beat 不动', () => {
    const s = bendSpan(span(), 0, 2, 4, 16, 1.25) as SlideNote; // 最近采样点 beat 1.25 → t=0.25
    expect(laneAt(s, 1.25)).toBeCloseTo(4, 9);                  // w=1 → 2+2
    expect(laneAt(s, 1.5)).toBeCloseTo(2 + 2 * (0.5 / 0.75), 9);
    expect(s.connections[0]!.lane).toBe(2);                     // 端点锚定
    expect(s.connections.at(-1)!.lane).toBe(2);
    expect(s.connections.map((c) => c.beat)).toEqual(span().connections.map((c) => c.beat));
  });

  it('抓取点吸附到最近采样点（拍位距离，1/16 栅格内）', () => {
    const s = bendSpan(span(), 0, 2, 4, 16, 1.26) as SlideNote; // 最近 = 1.25
    expect(laneAt(s, 1.25)).toBeCloseTo(4, 9);
  });

  it('grabBeat 落在段外 → 钳到最近端点侧采样点，无 NaN', () => {
    const s = bendSpan(span(), 0, 2, 4, 16, 0.2) as SlideNote;
    expect(s.connections.every((c) => Number.isFinite(c.lane))).toBe(true);
    expect(s.connections[0]!.lane).toBe(2);
    expect(s.connections.at(-1)!.lane).toBe(2);
  });

  it('普通段（无 hidden）抓非中点：补 1/16 点后峰值仍在抓取点', () => {
    const plain = { type: 'Slide', connections: [{ beat: 1, lane: 0 }, { beat: 2, lane: 0 }] } as SlideNote;
    const s = bendSpan(plain, 0, 3, 4, 16, 1.25) as SlideNote;
    expect(laneAt(s, 1.25)).toBeCloseTo(3, 9);
    expect(laneAt(s, 1.5)).toBeCloseTo(3 * (0.5 / 0.75), 9);
    expect(s.connections[0]!.lane).toBe(0);
    expect(s.connections.at(-1)!.lane).toBe(0);
  });

  it('段极短（补不出采样点）→ 原引用：不制造"无变化的 undo 步"', () => {
    // 跨度 1/32 拍 × precision 16 → f = 1 → 补 0 个点
    const tiny = { type: 'Slide', connections: [{ beat: 1, lane: 0 }, { beat: 1 + 1 / 32, lane: 0 }] } as SlideNote;
    expect(bendSpan(tiny, 0, 2, 4)).toBe(tiny);
  });
});

describe('issue 09 S3 · remapFreeSpanHidden（自由段端点跟随重映射）', () => {
  it('hidden 点按旧端点投影 t 拉伸到新端点：弦上分量跟随 + 相对偏移保留', () => {
    // 旧段 [A(1,0) … B(2,4)]，中点 hidden 在 beat 1.5 / lane 3（弦上 2 + 偏移 1）
    const prev: ConnectionNote[] = [
      { beat: 1, lane: 0 }, { beat: 1.5, lane: 3, hidden: true }, { beat: 2, lane: 4 },
    ];
    // 新端点 [A(1,0) … B(3,0)]：t=0.5 → beat=2；新弦中点 lane 0 + 旧偏移 1 → lane 1
    const cur: ConnectionNote[] = [
      { beat: 1, lane: 0 }, { beat: 1.5, lane: 3, hidden: true }, { beat: 3, lane: 0 },
    ];
    const out = remapFreeSpanHidden(cur, prev, { start: 0, end: 2 }, 4);
    expect(out[1]).toMatchObject({ beat: 2, lane: 1 });
    // 可见端点不动
    expect(out[0]).toBe(cur[0]);
    expect(out[2]).toBe(cur[2]);
  });

  it('无 hidden 的段 → 原数组返回', () => {
    const cur: ConnectionNote[] = [{ beat: 1, lane: 0 }, { beat: 2, lane: 4 }];
    expect(remapFreeSpanHidden(cur, cur, { start: 0, end: 1 }, 4)).toBe(cur);
  });
});

describe('issue 09 S4 · 形状模板（ADR-0009 §2 三来源之三）', () => {
  it('bakeSpanPoints 派发：template 参数按库内点列生成 hidden 采样（beat 单调、lane = 弦 + off×2 轨）', () => {
    const tp = shapeTemplateById('arc')!;
    const pts = bakeSpanPoints({ lane: 0 }, { lane: 0 }, 1, 3, { kind: 'template', templateId: 'arc' });
    expect(pts.length).toBe(tp.sample ? tp.sample(2).length : tp.points.length);
    expect(pts.every((p) => p.hidden === true)).toBe(true);
    // 弧顶：t=0.5 → off=1 → lane = 0 + 0×0.5 + 1×2 = 2
    const mid = pts.find((p) => Math.abs(p.beat - 2) < 1e-9)!;
    expect(mid.lane).toBeCloseTo(2, 9);
    // beat 单调
    for (let i = 1; i < pts.length; i++) expect(pts[i]!.beat).toBeGreaterThan(pts[i - 1]!.beat);
    void tp;
  });

  it('模板段 regenerateSpan：换模板 = 替换采样点并记录新 id；未知模板 id 退化为直线（不抛错）', () => {
    const base: SlideNote = { type: 'Slide', connections: [{ beat: 1, lane: 0 }, { beat: 2, lane: 0 }] };
    const once = regenerateSpan(base, 0, { kind: 'template', templateId: 'wave' }, 4) as SlideNote;
    const expectedWaveHidden = shapeTemplateById('wave')!.sample ? shapeTemplateById('wave')!.sample!(1).length : shapeTemplateById('wave')!.points.length;
    expect(once.connections.filter((c) => c.hidden).length).toBe(expectedWaveHidden);
    expect(effectiveSpanParams(once)[0]).toEqual({ kind: 'template', templateId: 'wave' });
    const twice = regenerateSpan(once, 0, { kind: 'easing', family: 'quad', type: 'in', precision: 16 }, 4) as SlideNote;
    expect(twice.spanParams?.bySpan[0]).toEqual({ kind: 'easing', family: 'quad', type: 'in', precision: 16 });
    const bad = regenerateSpan(base, 0, { kind: 'template', templateId: 'ghost-template' }, 4) as SlideNote;
    expect(bad.connections.filter((c) => c.hidden)).toHaveLength(0);
  });

  it('模板参数同走 visibleCount 护栏（可见序列改动 → 参数消失、点集保留）', () => {
    const once = regenerateSpan(
      { type: 'Slide', connections: [{ beat: 1, lane: 0 }, { beat: 2, lane: 0 }] },
      0, { kind: 'template', templateId: 's-curve' }, 4,
    ) as SlideNote;
    expect(Object.keys(effectiveSpanParams(once))).toEqual(['0']);
    const tampered: SlideNote = { ...once, connections: once.connections.slice(0, -1) };
    expect(effectiveSpanParams(tampered)).toEqual({});
    expect(once.connections.filter((c) => c.hidden).length).toBeGreaterThan(0); // 点集是唯一真相
  });
});

describe('issue 203 · 圆滑捏形（贝塞尔鼓包 / 穿过光标 / ADR-0009 §4 2026-11-01 修订）', () => {
  const plain = (): SlideNote => ({ type: 'Slide', connections: [{ beat: 1, lane: 2 }, { beat: 2, lane: 2 }] });
  const laneAt = (s: SlideNote, beat: number) =>
    s.connections.find((c) => Math.abs(c.beat - beat) < 1e-9)!.lane;

  it('直线段抓中点上拉：曲线穿过光标（中点 lane = 光标 lane）、两端锚定、beat 落在 1/16 栅格', () => {
    const s = smoothBendSpan(plain(), 0, { pressBeat: 1.5, pressLane: 2, curBeat: 1.5, curLane: 4 }, 4) as SlideNote;
    expect(laneAt(s, 1.5)).toBeCloseTo(4, 6);
    expect(s.connections[0]!.lane).toBe(2);
    expect(s.connections.at(-1)!.lane).toBe(2);
    const hidden = s.connections.filter((c) => c.hidden);
    expect(hidden).toHaveLength(15);
    hidden.forEach((c, i) => expect(c.beat).toBeCloseTo(1 + (i + 1) / 16, 12));
    expect(s.spanParams).toBeUndefined();
  });

  /** 相邻拍步 lane 二阶差分的最大绝对值（尖角 = 大） */
  const maxSecondDiff = (s: SlideNote) => {
    const l = s.connections.map((c) => c.lane);
    let m = 0;
    for (let i = 1; i < l.length - 1; i++) m = Math.max(m, Math.abs(l[i + 1]! - 2 * l[i]! + l[i - 1]!));
    return m;
  };

  it('无尖角：同样把中点拉到 lane 4，峰值处二阶差分远小于三角捏形', () => {
    const smooth = smoothBendSpan(plain(), 0, { pressBeat: 1.5, pressLane: 2, curBeat: 1.5, curLane: 4 }, 4) as SlideNote;
    const tri = bendSpan(plain(), 0, 2, 4, 16, 1.5) as SlideNote;
    expect(laneAt(tri, 1.5)).toBeCloseTo(4, 9);
    expect(maxSecondDiff(smooth)).toBeLessThan(maxSecondDiff(tri) / 3);
  });

  it('峰值随光标拍走（不固定拖拽点）：按在中点、拖到 1.25 → 曲线穿过 (1.25, 4)，左侧高于右侧', () => {
    const s = smoothBendSpan(plain(), 0, { pressBeat: 1.5, pressLane: 2, curBeat: 1.25, curLane: 4 }, 4) as SlideNote;
    expect(laneAt(s, 1.25)).toBeCloseTo(4, 6);
    expect(laneAt(s, 1.25)).toBeGreaterThan(laneAt(s, 1.75));
  });

  it('光标沿原线移动 → 无变化（原引用）；按下点偏离线 0.3 不会起拖即跳', () => {
    const base = plain();
    expect(smoothBendSpan(base, 0, { pressBeat: 1.5, pressLane: 2, curBeat: 1.8, curLane: 2 }, 4)).toBe(base);
    expect(smoothBendSpan(base, 0, { pressBeat: 1.5, pressLane: 2.3, curBeat: 1.5, curLane: 2.3 }, 4)).toBe(base);
    const s = smoothBendSpan(base, 0, { pressBeat: 1.5, pressLane: 2.3, curBeat: 1.5, curLane: 4.3 }, 4) as SlideNote;
    expect(laneAt(s, 1.5)).toBeCloseTo(4, 6);
  });

  it('贴边等比缩小：拉过 lane 6 → 最高点恰为 6、无平台，形状与未触边时同比例', () => {
    const base: SlideNote = { type: 'Slide', connections: [{ beat: 1, lane: 5 }, { beat: 2, lane: 5 }] };
    const over = smoothBendSpan(base, 0, { pressBeat: 1.5, pressLane: 5, curBeat: 1.5, curLane: 9 }, 4) as SlideNote;
    const lanes = over.connections.map((c) => c.lane);
    expect(Math.max(...lanes)).toBeCloseTo(6, 9);
    expect(lanes.filter((l) => Math.abs(l - 6) < 1e-9)).toHaveLength(1);
    const under = smoothBendSpan(base, 0, { pressBeat: 1.5, pressLane: 5, curBeat: 1.5, curLane: 5.5 }, 4) as SlideNote;
    const ratio = (s: SlideNote) => (laneAt(s, 1.25) - 5) / (laneAt(s, 1.5) - 5);
    expect(ratio(over)).toBeCloseTo(ratio(under), 9);
  });

  it('光标拍越过段终点 → 钳到段内成贴端点的钩子：无 NaN、端点不动、靠终点侧鼓得更高', () => {
    const s = smoothBendSpan(plain(), 0, { pressBeat: 1.5, pressLane: 2, curBeat: 5, curLane: 3 }, 4) as SlideNote;
    expect(s.connections.every((c) => Number.isFinite(c.lane))).toBe(true);
    expect(s.connections[0]!.lane).toBe(2);
    expect(s.connections.at(-1)!.lane).toBe(2);
    expect(laneAt(s, 1 + 15 / 16)).toBeGreaterThan(laneAt(s, 1 + 1 / 16));
  });

  it('路径无关：同一快照 + 同一光标，结果恒定', () => {
    const cur = { pressBeat: 1.5, pressLane: 2, curBeat: 1.3, curLane: 3.7 };
    const a = smoothBendSpan(plain(), 0, cur, 4) as SlideNote;
    const b = smoothBendSpan(plain(), 0, cur, 4) as SlideNote;
    expect(b.connections).toEqual(a.connections);
  });

  it('自由段细节保留：锯齿形叠加鼓包后，每点位移同号且 beat 不变', () => {
    const conns: ConnectionNote[] = [{ beat: 1, lane: 2 }];
    for (let p = 1; p < 16; p++) conns.push({ beat: 1 + p / 16, lane: p % 2 ? 2.5 : 2, hidden: true });
    conns.push({ beat: 2, lane: 2 });
    const zig: SlideNote = { type: 'Slide', connections: conns };
    const s = smoothBendSpan(zig, 0, { pressBeat: 1.5, pressLane: 2, curBeat: 1.5, curLane: 3 }, 4) as SlideNote;
    const d = s.connections.map((c, i) => c.lane - conns[i]!.lane);
    expect(d.slice(1, -1).every((x) => x > 0)).toBe(true);
    expect(s.connections.map((c) => c.beat)).toEqual(conns.map((c) => c.beat));
  });

  it('一动就自由化：被捏段参数清除、其余段参数保留', () => {
    const two = buildChainedSlide(
      [{ beat: 1, lane: 0 }, { beat: 2, lane: 2 }, { beat: 3, lane: 4 }],
      { 0: param(), 1: param({ family: 'sine', type: 'out' }) },
      4,
    );
    const s = smoothBendSpan(two, 16, { pressBeat: 2.5, pressLane: 3, curBeat: 2.5, curLane: 5 }, 4) as SlideNote;
    expect(effectiveSpanParams(s)[1]).toBeUndefined();
    expect(effectiveSpanParams(s)[0]).toEqual(param());
  });

  it('三角捏形（Alt）接受小数 dLane（lane 连续，issue 203 Q7）', () => {
    const s = bendSpan(plain(), 0, 0.5, 4, 16, 1.5) as SlideNote;
    expect(laneAt(s, 1.5)).toBeCloseTo(2.5, 9);
  });

  it('直线段 + 鼓包与参考三次贝塞尔逐点一致（仿射等价性，ADR-0009 §4）', () => {
    // 直线段 1拍到3拍，初始 lane 1
    const base: SlideNote = { type: 'Slide', connections: [{ beat: 1, lane: 1 }, { beat: 3, lane: 1 }] };
    // 光标按在 2 拍，拖到 (1.8, 4.5)
    const cursor = { pressBeat: 2, pressLane: 1, curBeat: 1.8, curLane: 4.5 };
    const bent = smoothBendSpan(base, 0, cursor, 4) as SlideNote;

    const b0 = 1;
    const b1 = 3;
    const c = 1.8;
    const solveT = (beat: number): number => {
      let low = 0;
      let high = 1;
      for (let i = 0; i < 40; i++) {
        const mid = (low + high) / 2;
        const x = b0 * (1 - mid) ** 3 + 3 * c * mid * (1 - mid) + b1 * mid ** 3;
        if (x < beat) low = mid;
        else high = mid;
      }
      return (low + high) / 2;
    };
    const tc = solveT(c);
    const kc = 3 * tc * (1 - tc);
    const h = (cursor.curLane - 1) / kc;

    for (const conn of bent.connections) {
      const t = solveT(conn.beat);
      const expectedLane = 1 + h * (3 * t * (1 - t));
      expect(conn.lane).toBeCloseTo(expectedLane, 5);
    }
  });
});


describe('issue 225 · mirrorSpanParam & pruneSpanParam 工具函数', () => {
  it('mirrorSpanParam：模板段翻转 mirrored，缓动段保持原样', () => {
    expect(mirrorSpanParam({ kind: 'template', templateId: 'arc', precision: 16 })).toEqual({
      kind: 'template', templateId: 'arc', precision: 16, mirrored: true,
    });
    expect(mirrorSpanParam({ kind: 'template', templateId: 'arc', precision: 16, mirrored: true })).toEqual({
      kind: 'template', templateId: 'arc', precision: 16, mirrored: false,
    });
    expect(mirrorSpanParam({
      kind: 'template',
      templateId: 'zigzag',
      mirrored: true,
      amplitudeScale: 1.5,
      densityScale: 2,
    })).toEqual({
      kind: 'template',
      templateId: 'zigzag',
      mirrored: false,
      amplitudeScale: 1.5,
      densityScale: 2,
    });
    expect(mirrorSpanParam(param({ family: 'quad', type: 'in' }))).toEqual(
      param({ family: 'quad', type: 'in' })
    );
  });

  it('issue 235 · reprojectSpanParams 拖端点时完整保留 amplitudeScale 与 densityScale', () => {
    const tplParam: SpanParam = {
      kind: 'template',
      templateId: 'zigzag',
      mirrored: true,
      amplitudeScale: 1.5,
      densityScale: 2,
    };
    const slide = buildChainedSlide(
      [{ beat: 1, lane: 3 }, { beat: 2, lane: 3 }],
      { 0: tplParam },
      4,
    );
    const moved: SlideNote = {
      ...slide,
      connections: slide.connections.map((c) => (!c.hidden && c.beat === 2 ? { ...c, beat: 3 } : c)),
    };
    const out = reprojectSpanParams(moved, 4) as SlideNote;
    expect(effectiveSpanParams(out)[0]).toEqual(tplParam);
    expect(out.connections.filter((c) => c.hidden).length).toBeGreaterThan(
      slide.connections.filter((c) => c.hidden).length,
    );
  });

  it('issue 240 · endpoint-interp（step）镜像不写入 mirrored 且重投影不折回；pulse 保留 extra 镜像', () => {
    // step 不翻转 mirrored
    expect(mirrorSpanParam({
      kind: 'template', templateId: 'step', densityScale: 1, extra: { stepStyle: 'sharp' },
    })).toEqual({
      kind: 'template', templateId: 'step', densityScale: 1, extra: { stepStyle: 'sharp' },
    });

    // pulse 翻转 mirrored 同时保留 extra
    expect(mirrorSpanParam({
      kind: 'template', templateId: 'pulse', extra: { pulsePos: 0 },
    })).toEqual({
      kind: 'template', templateId: 'pulse', mirrored: true, extra: { pulsePos: 0 },
    });

    // step 1→5 水平镜像为 5→1 后拖动终点重投影，依然单调从 5 递减到 1
    const slide = buildChainedSlide(
      [{ beat: 1, lane: 1 }, { beat: 3, lane: 5 }],
      { 0: { kind: 'template', templateId: 'step', densityScale: 1 } },
      4,
    );
    const mirrored = mirrorNote(slide) as SlideNote;
    expect(effectiveSpanParams(mirrored)[0]).toEqual({ kind: 'template', templateId: 'step', densityScale: 1 });
    const moved: SlideNote = {
      ...mirrored,
      connections: mirrored.connections.map((c) => (!c.hidden && c.beat === 3 ? { ...c, beat: 4 } : c)),
    };
    const out = reprojectSpanParams(moved, 4) as SlideNote;
    const hiddens = out.connections.filter((c) => c.hidden);
    expect(hiddens.length).toBeGreaterThan(0);
    expect(hiddens[0]!.lane).toBeCloseTo(5, 6);
    expect(hiddens.at(-1)!.lane).toBeCloseTo(1, 6);
    for (let i = 1; i < hiddens.length; i++) {
      expect(hiddens[i]!.lane).toBeLessThanOrEqual(hiddens[i - 1]!.lane + 1e-12);
    }

    // 历史旧工程 pulse（无 extra）重投影自动回落默认 pulsePos=50 且不抛错
    const legacyPulse = buildChainedSlide(
      [{ beat: 1, lane: 3 }, { beat: 2, lane: 3 }],
      { 0: { kind: 'template', templateId: 'pulse', densityScale: 1 } },
      4,
    );
    const movedPulse: SlideNote = {
      ...legacyPulse,
      connections: legacyPulse.connections.map((c) => (!c.hidden && c.beat === 2 ? { ...c, beat: 3 } : c)),
    };
    const outPulse = reprojectSpanParams(movedPulse, 4) as SlideNote;
    expect(effectiveSpanParams(outPulse)[0]).toEqual({ kind: 'template', templateId: 'pulse', densityScale: 1 });
    expect(outPulse.connections.filter((c) => c.hidden).length).toBeGreaterThan(
      legacyPulse.connections.filter((c) => c.hidden).length,
    );
  });

  it('issue 243 · H 镜像取反 baseline 且与结点真镜像逐点吻合；旧谱无 extra 不抛错', () => {
    const param = {
      kind: 'template' as const,
      templateId: 'zigzag',
      extra: { baseline: 100 },
    };
    expect(mirrorSpanParam(param)).toEqual({
      kind: 'template',
      templateId: 'zigzag',
      mirrored: true,
      extra: { baseline: -100 },
    });
    expect(mirrorSpanParam({ kind: 'template', templateId: 'zigzag' })).toEqual({
      kind: 'template', templateId: 'zigzag', mirrored: true,
    });

    const slide = buildChainedSlide(
      [{ beat: 1, lane: 2 }, { beat: 2, lane: 4 }],
      { 0: param },
      4,
    );
    const mirrored = mirrorNote(slide) as SlideNote;
    expect(effectiveSpanParams(mirrored)[0]).toEqual({
      kind: 'template', templateId: 'zigzag', mirrored: true, extra: { baseline: -100 },
    });
    const origHidden = slide.connections.filter((c) => c.hidden);
    const mirHidden = mirrored.connections.filter((c) => c.hidden);
    expect(mirHidden).toHaveLength(origHidden.length);
    origHidden.forEach((p, i) => {
      expect(mirHidden[i]!.lane).toBeCloseTo(6 - p.lane, 6);
      expect(mirHidden[i]!.beat).toBeCloseTo(p.beat, 6);
    });

    const legacy = buildChainedSlide(
      [{ beat: 1, lane: 3 }, { beat: 2, lane: 3 }],
      { 0: { kind: 'template', templateId: 'damped', densityScale: 1 } },
      4,
    );
    const moved: SlideNote = {
      ...legacy,
      connections: legacy.connections.map((c) => (!c.hidden && c.beat === 2 ? { ...c, beat: 3 } : c)),
    };
    const out = reprojectSpanParams(moved, 4) as SlideNote;
    expect(effectiveSpanParams(out)[0]).toEqual({ kind: 'template', templateId: 'damped', densityScale: 1 });
    expect(out.connections.filter((c) => c.hidden).length).toBeGreaterThan(0);
  });

  it('issue 293 · H 镜像保持 envelope / waveShape / pulseWidth 不变且几何真镜像', () => {
    const cases: SpanTemplateParam[] = [
      { kind: 'template', templateId: 'zigzag', extra: { baseline: 100, envelope: 'fade-out', waveShape: 'smooth' } },
      { kind: 'template', templateId: 'pulse', extra: { pulsePos: 25, pulseWidth: 12 } },
      { kind: 'template', templateId: 'chain-square', extra: { baseline: -100, envelope: 'fade-in' } },
    ];
    for (const param of cases) {
      const mirroredParam = mirrorSpanParam(param) as SpanTemplateParam;
      expect(mirroredParam.mirrored).toBe(true);
      expect(mirroredParam.extra?.envelope).toBe(param.extra?.envelope);
      expect(mirroredParam.extra?.waveShape).toBe(param.extra?.waveShape);
      expect(mirroredParam.extra?.pulseWidth).toBe(param.extra?.pulseWidth);
      if (param.extra?.baseline !== undefined) {
        expect(mirroredParam.extra?.baseline).toBe(-(param.extra.baseline as number));
      }

      const slide = buildChainedSlide([{ beat: 1, lane: 2 }, { beat: 3, lane: 4 }], { 0: param }, 4);
      const mirrored = mirrorNote(slide) as SlideNote;
      const origHidden = slide.connections.filter((c) => c.hidden);
      const mirHidden = mirrored.connections.filter((c) => c.hidden);
      expect(mirHidden).toHaveLength(origHidden.length);
      origHidden.forEach((p, i) => {
        expect(mirHidden[i]!.lane).toBeCloseTo(6 - p.lane, 6);
        expect(mirHidden[i]!.beat).toBeCloseTo(p.beat, 6);
      });
    }
  });

  it('pruneSpanParam：安全删除指定段参数，维持 visibleCount', () => {
    const s: SlideNote = {
      type: 'Slide',
      connections: [{ beat: 0, lane: 0 }, { beat: 1, lane: 1 }, { beat: 2, lane: 2 }],
      spanParams: {
        visibleCount: 3,
        bySpan: { 0: param(), 1: param() },
      },
    };
    const pruned = pruneSpanParam(s, 0);
    expect(pruned).toEqual({
      visibleCount: 3,
      bySpan: { 1: param() },
    });
    expect(pruneSpanParam(s, 1)?.bySpan[0]).toBeDefined();
    // 删完全部段 -> undefined
    const sSingle: SlideNote = {
      type: 'Slide',
      connections: [{ beat: 0, lane: 0 }, { beat: 1, lane: 1 }],
      spanParams: {
        visibleCount: 2,
        bySpan: { 0: param() },
      },
    };
    expect(pruneSpanParam(sSingle, 0)).toBeUndefined();
  });

  it('issue 285 #1：remapVisibleIndex 前段删去 hidden 后不短路错指后续可见结点', () => {
    const origConns: ConnectionNote[] = [
      { beat: 1, lane: 1 },
      { beat: 1.5, lane: 3, hidden: true },
      { beat: 2, lane: 5 }, // B（ci=2，可见序数 1）
      { beat: 3, lane: 2 }, // C（ci=3，可见序数 2）
    ];
    const newConns: ConnectionNote[] = [
      { beat: 1, lane: 5 },
      { beat: 2, lane: 5 }, // B（新 ci=1）
      { beat: 3, lane: 2 }, // C（新 ci=2，恰好占住原 ci=2）
    ];
    expect(remapVisibleIndex(newConns, origConns, 2)).toBe(1);
    expect(remapVisibleIndex(origConns, origConns, 2)).toBe(2);
  });

  it('issue 285 #2：followSpanCurves 仅重烘焙单端移动段，未动段与两端同动段原样保真', () => {
    const untouchedHidden: ConnectionNote = { beat: 1.5, lane: -1.5, hidden: true };
    const orig: SlideNote = {
      type: 'Slide',
      connections: [
        { beat: 1, lane: 0 },
        untouchedHidden,
        { beat: 2, lane: 0 },
        { beat: 2.5, lane: 2, hidden: true },
        { beat: 3, lane: 4 },
      ],
      spanParams: {
        visibleCount: 3,
        bySpan: {
          0: { kind: 'template', templateId: 'arc', precision: 16, mirrored: true },
          1: param(),
        },
      },
    };
    const nextConns = orig.connections.map((c, idx) => (idx === 4 ? { ...c, beat: 4 } : { ...c }));
    const out = followSpanCurves(orig, nextConns, new Set([4]), { beatDisplay: 4 });
    expect(out.connections[1]).toBe(nextConns[1]); // 未动段 hidden 原对象引用搬运，未被重烘焙 clamp
    expect(out.connections.filter((c) => c.hidden && c.beat > 2).length).toBe(31); // 段 1 按新跨度重烘焙（2 拍 × 1/16 → 31 点）
    expect(out.spanParams?.bySpan[0]).toEqual(orig.spanParams!.bySpan[0]);
  });
});

describe('issue 294 · 既有段三态（替换 / 沿线 / 填充）', () => {
  const tpl = (over: Partial<SpanTemplateParam> = {}): SpanTemplateParam => ({
    kind: 'template', templateId: 'gluten-saw', precision: 16, ...over,
  });
  const tplOf = (id: string, extra?: Record<string, number | string>): SpanTemplateParam => ({
    kind: 'template', templateId: id, precision: 16, ...(extra ? { extra } : {}),
  });
  /** 段内既有 hidden（不含两端可见结点） */
  const middleOf = (slide: SlideNote, from: number, to: number): ConnectionNote[] =>
    slide.connections.filter((c) => c.hidden && c.beat > from && c.beat < to);

  it('effectiveSpanApplyMode：缓动页 / 端点插值 / 不支持填充 → 降级替换（pulse 纳入填充）', () => {
    const saw = shapeTemplateById('gluten-saw')!;
    const zigzag = shapeTemplateById('zigzag')!;
    const pulse = shapeTemplateById('pulse')!;
    const step = shapeTemplateById('step')!;
    expect(templateSupportsFill(saw)).toBe(true);
    expect(templateSupportsFill(pulse)).toBe(true);
    expect(templateSupportsFill(shapeTemplateById('s-curve')!)).toBe(false);
    expect(effectiveSpanApplyMode(saw, 'along')).toBe('along');
    expect(effectiveSpanApplyMode(zigzag, 'fill')).toBe('fill');
    expect(effectiveSpanApplyMode(pulse, 'fill')).toBe('fill');
    expect(effectiveSpanApplyMode(shapeTemplateById('s-curve'), 'fill')).toBe('replace');
    expect(effectiveSpanApplyMode(step, 'along')).toBe('replace');
    expect(effectiveSpanApplyMode(undefined, 'fill')).toBe('replace');
    expect(effectiveSpanApplyMode(zigzag, 'replace')).toBe('replace');
  });

  it('pulse（尖刺）单侧填充：沿大弧外轮廓 1:1 贴合且清参退自由段', () => {
    const baseArc = regenerateSpan(
      { type: 'Slide', connections: [{ beat: 1, lane: 2 }, { beat: 3, lane: 2 }] } as SlideNote,
      0, tplOf('arc'), 4,
    ) as SlideNote;
    const filled = applyTemplateToSpan(baseArc, 0, tplOf('pulse'), 'fill', 4) as SlideNote;
    expect(effectiveSpanParams(filled)[0]).toBeUndefined();
    const lanes = middleOf(filled, 1, 3).map((c) => c.lane);
    expect(lanes.length).toBeGreaterThan(4);
    expect(Math.max(...lanes)).toBeGreaterThan(3.5);
    expect(Math.min(...lanes)).toBeGreaterThanOrEqual(2 - 1e-6);
  });

  it('sampleLaneProfile：单调双指针按 beat 线性插值，同拍点取数组序最后', () => {
    const from = { beat: 1, lane: 0 };
    const to = { beat: 3, lane: 4 };
    const middle: ConnectionNote[] = [
      { beat: 1.5, lane: 1 },
      { beat: 2, lane: 2 },
      { beat: 2, lane: 2.4 },
      { beat: 2.5, lane: 3 },
    ];
    expect(sampleLaneProfile(from, middle, to, [0, 0.25, 0.5, 0.75, 1], 4)).toEqual([0, 1, 2.4, 3, 4]);
    // 旧点 beat 非单调（导入脏数据）→ 稳定排序后仍按 beat 正确采样
    const dirty: ConnectionNote[] = [{ beat: 2.5, lane: 3 }, { beat: 1.5, lane: 1 }];
    expect(sampleLaneProfile(from, dirty, to, [0.25, 0.75], 4)).toEqual([1, 3]);
  });

  it('沿线：以原轨迹为中心线叠加模板偏移，等宽且中轴保形，总点数受模板预算约束', () => {
    // 原段 = s-curve（幅度 0.5 → 中轴 3 + sin(2πt)），面筋·斜纹沿中线 ±2×0.75 = ±1.5
    const base = buildChainedSlide(
      [{ beat: 1, lane: 3 }, { beat: 3, lane: 3 }],
      { 0: { kind: 'template', templateId: 's-curve', precision: 16, amplitudeScale: 0.5 } },
      4,
    ) as SlideNote;
    const out = applyTemplateToSpan(base, 0, tpl(), 'along', 4) as SlideNote;
    expect(out.spanParams).toBeUndefined(); // 唯一段清参 → 自由段
    const hidden = middleOf(out, 1, 3);
    expect(hidden.length).toBeLessThanOrEqual(256);
    let pairs = 0;
    for (let i = 0; i + 1 < hidden.length; i++) {
      const a = hidden[i]!;
      const b = hidden[i + 1]!;
      if (Math.abs(a.beat - b.beat) > 1e-9) continue; // 面筋·斜纹每肋同拍 ±0.75 一对
      const t = (a.beat - 1) / 2;
      expect(Math.abs(a.lane - b.lane)).toBeCloseTo(3, 9); // 宽度恒定 = 2 × AMP × 0.75
      expect((a.lane + b.lane) / 2).toBeCloseTo(3 + Math.sin(2 * Math.PI * t), 9); // 中轴贴合原曲线
      pairs++;
    }
    expect(pairs).toBe(15);
  });

  it('沿线：对缓动既有段同样保中轴，产物退化为自由段', () => {
    const base = buildChainedSlide(
      [{ beat: 1, lane: 2 }, { beat: 3, lane: 4 }],
      { 0: param({ family: 'quad', type: 'in', precision: 16 }) },
      4,
    ) as SlideNote;
    const out = applyTemplateToSpan(base, 0, tpl(), 'along', 4) as SlideNote;
    expect(out.spanParams).toBeUndefined();
    const hidden = middleOf(out, 1, 3);
    expect(hidden.length).toBeLessThanOrEqual(256);
    let pairs = 0;
    for (let i = 0; i + 1 < hidden.length; i++) {
      const a = hidden[i]!;
      const b = hidden[i + 1]!;
      if (Math.abs(a.beat - b.beat) > 1e-9) continue;
      const t = (a.beat - 1) / 2;
      expect((a.lane + b.lane) / 2).toBeCloseTo(2 + 2 * t * t, 9); // quad/in 原轨迹
      pairs++;
    }
    expect(pairs).toBe(15);
  });

  it('沿线：仅目标段清参，同条未动段几何与参数原样保留', () => {
    const base = buildChainedSlide(
      [{ beat: 1, lane: 2 }, { beat: 3, lane: 2 }, { beat: 5, lane: 4 }],
      {
        0: { kind: 'template', templateId: 'arc', precision: 16 },
        1: { kind: 'template', templateId: 's-curve', precision: 16 },
      },
      4,
    ) as SlideNote;
    const untouched = middleOf(base, 3, 5);
    const out = applyTemplateToSpan(base, 0, tpl(), 'along', 4) as SlideNote;
    expect(out.spanParams?.bySpan[0]).toBeUndefined();
    expect(out.spanParams?.bySpan[1]).toEqual({ kind: 'template', templateId: 's-curve', precision: 16 });
    expect(middleOf(out, 3, 5)).toEqual(untouched);
    expect(middleOf(out, 1, 3).length).toBeLessThanOrEqual(256);
  });

  it('填充（单侧）：从弦到原曲线 1:1 填满，波峰贴中原曲线，产物退自由段', () => {
    const base = buildChainedSlide(
      [{ beat: 1, lane: 3 }, { beat: 3, lane: 3 }],
      { 0: { kind: 'template', templateId: 'arc', precision: 16 } },
      4,
    ) as SlideNote;
    const out = applyTemplateToSpan(base, 0, tplOf('chain-bead'), 'fill', 4) as SlideNote;
    expect(out.spanParams).toBeUndefined();
    const hidden = middleOf(out, 1, 3);
    expect(hidden.length).toBeLessThanOrEqual(256);
    for (const p of hidden) {
      const t = (p.beat - 1) / 2;
      const origLane = 3 + 2 * Math.sin(Math.PI * t);
      expect(p.lane).toBeGreaterThanOrEqual(3 - 1e-9);
      expect(p.lane).toBeLessThanOrEqual(origLane + 1e-9);
    }
    // 锁链·竹节第 1 个波峰 t = 1/16 必被采到 → u=1，恰好贴回原曲线
    const peak = hidden.find((p) => Math.abs(p.beat - 1.125) < 1e-9);
    expect(peak).toBeDefined();
    expect(peak!.lane).toBeCloseTo(3 + 2 * Math.sin(Math.PI / 16), 9);
  });

  it('填充：显式忽略全局幅度与包络', () => {
    const base = buildChainedSlide(
      [{ beat: 1, lane: 3 }, { beat: 3, lane: 3 }],
      { 0: { kind: 'template', templateId: 'arc', precision: 16 } },
      4,
    ) as SlideNote;
    const big = applyTemplateToSpan(base, 0, {
      kind: 'template', templateId: 'chain-bead', precision: 16, amplitudeScale: 2, extra: { envelope: 'fade-out' },
    }, 'fill', 4) as SlideNote;
    const small = applyTemplateToSpan(base, 0, {
      kind: 'template', templateId: 'chain-bead', precision: 16, amplitudeScale: 0.5, extra: { envelope: 'flat' },
    }, 'fill', 4) as SlideNote;
    expect(small.connections).toHaveLength(big.connections.length);
    small.connections.forEach((c, i) => {
      const other = big.connections[i]!;
      expect(c.beat).toBeCloseTo(other.beat, 12);
      expect(c.lane).toBeCloseTo(other.lane, 6); // 波节处含 1e-9 级采样噪声，容差内逐点一致
    });
  });

  it('填充（双侧）：baseline 0 绕弦对称 ±|E|，±100 单侧 1:1 贴合', () => {
    const base = buildChainedSlide(
      [{ beat: 1, lane: 3 }, { beat: 3, lane: 3 }],
      { 0: { kind: 'template', templateId: 'arc', precision: 16 } },
      4,
    ) as SlideNote;
    const lanesAt = (baseline: number): number[] => {
      const out = applyTemplateToSpan(base, 0, tplOf('zigzag', { baseline }), 'fill', 4) as SlideNote;
      return middleOf(out, 1, 3).map((c) => c.lane);
    };
    const centered = lanesAt(0);
    const right = lanesAt(100);
    const left = lanesAt(-100);
    expect(centered).toHaveLength(31);
    expect(right).toHaveLength(31);
    expect(left).toHaveLength(31);
    expect(centered.some((lane) => lane > 3 + 1e-9)).toBe(true);
    expect(centered.some((lane) => lane < 3 - 1e-9)).toBe(true);
    for (let i = 0; i < centered.length; i++) {
      const t = (i + 1) / 32;
      const dev = 2 * Math.sin(Math.PI * t);
      const sign = (i + 1) % 2 === 1 ? 1 : -1;
      expect(centered[i]!).toBeCloseTo(3 + dev * sign, 9);
      expect(right[i]!).toBeCloseTo(3 + dev, 9);
      expect(left[i]!).toBeCloseTo(3 - dev, 9);
    }
  });

  it('沿线：自由段（无参数）以直弦为中心线等宽叠加，产物仍为自由段', () => {
    const free: SlideNote = { type: 'Slide', connections: [{ beat: 1, lane: 2 }, { beat: 3, lane: 4 }] };
    const out = applyTemplateToSpan(free, 0, tpl(), 'along', 4) as SlideNote;
    expect(out.spanParams).toBeUndefined();
    expect(out.connections[0]).toEqual(free.connections[0]);
    expect(out.connections[out.connections.length - 1]).toEqual(free.connections[1]);
    const hidden = middleOf(out, 1, 3);
    expect(hidden.length).toBeLessThanOrEqual(256);
    let pairs = 0;
    for (let i = 0; i + 1 < hidden.length; i++) {
      const a = hidden[i]!;
      const b = hidden[i + 1]!;
      if (Math.abs(a.beat - b.beat) > 1e-9) continue;
      const t = (a.beat - 1) / 2;
      expect(Math.abs(a.lane - b.lane)).toBeCloseTo(3, 9);
      expect((a.lane + b.lane) / 2).toBeCloseTo(2 + 2 * t, 9);
      pairs++;
    }
    expect(pairs).toBe(15);
  });

  it('填充（双侧）：原轨迹落到弦下方时仍绕弦对称 ±|E|', () => {
    const base = buildChainedSlide(
      [{ beat: 1, lane: 3 }, { beat: 3, lane: 3 }],
      { 0: { kind: 'template', templateId: 's-curve', precision: 16, amplitudeScale: 0.5 } },
      4,
    ) as SlideNote;
    const out = applyTemplateToSpan(base, 0, tplOf('zigzag', { baseline: 0 }), 'fill', 4) as SlideNote;
    const hidden = middleOf(out, 1, 3);
    expect(hidden).toHaveLength(31);
    hidden.forEach((p, i) => {
      const t = (i + 1) / 32;
      const dev = Math.sin(2 * Math.PI * t); // s-curve 幅度 0.5 → 相对弦 ±1，后半球落到弦下方
      expect(Math.abs(p.lane - 3)).toBeCloseTo(Math.abs(dev), 9);
    });
    expect(hidden.some((p) => p.lane > 3 + 1e-9)).toBe(true);
    expect(hidden.some((p) => p.lane < 3 - 1e-9)).toBe(true);
  });

  it('填充：原段完全贴弦 → 无事发生（返回原引用），替换仍写入段参数', () => {
    const line: SlideNote = { type: 'Slide', connections: [{ beat: 1, lane: 2 }, { beat: 3, lane: 2 }] };
    expect(applyTemplateToSpan(line, 0, tplOf('zigzag'), 'fill', 4)).toBe(line);
    const replaced = applyTemplateToSpan(line, 0, tplOf('zigzag'), 'replace', 4) as SlideNote;
    expect(effectiveSpanParams(replaced)[0]).toEqual(tplOf('zigzag'));
    expect(replaced.connections.filter((c) => c.hidden).length).toBeGreaterThan(0);
  });
});
