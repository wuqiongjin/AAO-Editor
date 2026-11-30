import { describe, it, expect } from 'vitest';
import { mirrorNotes, mirrorNote, shiftGroupToAnchor } from '@/src/chart/editing/NoteEditing';
import type { ChartNote } from '@/src/chart/types';

describe('noteEditing - mirror', () => {
  it('mirrors a Single note lane', () => {
    const n: ChartNote = { type: 'Single', beat: 1, lane: 0 };
    const m = mirrorNote(n);
    expect(m).toEqual({ type: 'Single', beat: 1, lane: 6 });
  });

  it('flips LDirectional to RDirectional and mirrors lane', () => {
    const n: ChartNote = { type: 'LDirectional', beat: 2, lane: 3, length: 2 };
    const m = mirrorNote(n) as any;
    expect(m.type).toBe('RDirectional');
    expect(m.lane).toBe(3);
    expect(m.length).toBe(2);
  });

  it('mirrors all slide connection lanes', () => {
    const n: ChartNote = {
      type: 'Slide',
      connections: [
        { beat: 1, lane: 0 },
        { beat: 2, lane: 6 }
      ]
    };
    const m = mirrorNote(n) as any;
    expect(m.connections.map((c: any) => c.lane)).toEqual([6, 0]);
  });

  it('leaves BPM notes untouched', () => {
    const n: ChartNote = { type: 'BPM', beat: 0, bpm: 120 };
    expect(mirrorNote(n)).toBe(n);
  });

  it('only mirrors selected indices', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 0, lane: 0 },
      { type: 'Single', beat: 1, lane: 1 }
    ];
    const out = mirrorNotes(notes, [0]) as any;
    expect(out[0].lane).toBe(6);
    expect(out[1].lane).toBe(1);
  });

  it('issue 225 · mirrorNote 对模板段翻转 mirrored 状态，对缓动段保持 easingType 不变', () => {
    const slideWithTpl: ChartNote = {
      type: 'Slide',
      connections: [{ beat: 1, lane: 2 }, { beat: 3, lane: 2 }],
      spanParams: {
        visibleCount: 2,
        bySpan: {
          0: { kind: 'template', templateId: 'arc', precision: 16 },
        },
      },
    };
    // 第一次镜像：mirrored -> true
    const m1 = mirrorNote(slideWithTpl) as any;
    expect(m1.spanParams.bySpan[0]).toEqual({
      kind: 'template', templateId: 'arc', precision: 16, mirrored: true,
    });
    // 第二次镜像：mirrored -> false（自反可逆）
    const m2 = mirrorNote(m1) as any;
    expect(m2.spanParams.bySpan[0]).toEqual({
      kind: 'template', templateId: 'arc', precision: 16, mirrored: false,
    });

    // 缓动段：水平镜像保持原 family/type/precision，不翻转 In/Out
    const slideWithEase: ChartNote = {
      type: 'Slide',
      connections: [{ beat: 0, lane: 1 }, { beat: 2, lane: 5 }],
      spanParams: {
        visibleCount: 2,
        bySpan: {
          0: { kind: 'easing', family: 'quad', type: 'in', precision: 16 },
        },
      },
    };
    const mEase = mirrorNote(slideWithEase) as any;
    expect(mEase.spanParams.bySpan[0]).toEqual({
      kind: 'easing', family: 'quad', type: 'in', precision: 16,
    });
  });
});

describe('noteEditing - paste to anchor', () => {
  it('keeps relative layout and anchors group top-left to target', () => {
    const clip: ChartNote[] = [
      { type: 'Single', beat: 2, lane: 1 },
      { type: 'Single', beat: 3, lane: 2 }
    ];
    // 组左上角 = (beat 2, lane 1)，粘贴锚点到 (10, 4)
    const out = shiftGroupToAnchor(clip, 10, 4);
    expect(out[0]).toEqual({ type: 'Single', beat: 10, lane: 4 });
    expect(out[1]).toEqual({ type: 'Single', beat: 11, lane: 5 });
  });

  it('shifts slide connections and clamps lanes into range', () => {
    const clip: ChartNote[] = [
      { type: 'Slide', connections: [{ beat: 1, lane: 6 }] }
    ];
    // 锚点 lane 0，deltaLane = 0 - 6 = -6，clamp 到 0
    const out = shiftGroupToAnchor(clip, 10, 0) as any;
    expect(out[0].connections[0]).toMatchObject({ beat: 10, lane: 0 });
  });

  it('returns empty for empty clipboard', () => {
    expect(shiftGroupToAnchor([], 0, 0)).toEqual([]);
  });
});

describe('noteEditing - paste preserves group width', () => {
  it('keeps the group width when anchor would overflow the track', () => {
    const clip: ChartNote[] = [
      { type: 'Single', beat: 1, lane: 0 },
      { type: 'Single', beat: 1, lane: 5 }
    ];
    // 组宽度 = lane 0..5（6 道）；锚点 lane 5 会把组右缘推到 10，超出轨道，整体左移以保持宽度
    const out = shiftGroupToAnchor(clip, 10, 5) as any;
    expect(out[0].lane).toBe(1);
    expect(out[1].lane).toBe(6);
  });

  it('anchors exactly to cursor lane when within bounds', () => {
    const clip: ChartNote[] = [
      { type: 'Single', beat: 1, lane: 1 },
      { type: 'Single', beat: 1, lane: 3 }
    ];
    const out = shiftGroupToAnchor(clip, 10, 4) as any;
    expect(out[0].lane).toBe(4);
    expect(out[1].lane).toBe(6);
  });
});

describe('noteEditing - 粘贴锚点（ADR-0008 §2.1 六轮）', () => {
  it('锚点 = 剪贴板组包围盒左上角（min beat × min lane）对齐光标，组形状纯平移保留', () => {
    const clip: ChartNote[] = [
      { type: 'Single', beat: 2, lane: 3 },
      { type: 'Single', beat: 3, lane: 5 },
    ];
    const out = shiftGroupToAnchor(clip, 10, 1) as any[];
    expect(out[0]).toMatchObject({ beat: 10, lane: 1 }); // 左上角精确落在光标
    expect(out[1]).toMatchObject({ beat: 11, lane: 3 }); // 相对位移不变
    // 没有任何音符落在光标的左侧/上方（内容自光标起向右下铺开）
    for (const n of out) {
      expect(n.lane).toBeGreaterThanOrEqual(1);
      expect(n.beat).toBeGreaterThanOrEqual(10);
    }
  });

  it('BPM / System 不参与锚点计算（无 lane，不污染组左上角）', () => {
    const clip: ChartNote[] = [
      { type: 'BPM', beat: 0, bpm: 120 },
      { type: 'Single', beat: 4, lane: 2 },
      { type: 'Single', beat: 5, lane: 4 },
    ];
    const out = shiftGroupToAnchor(clip, 8, 0) as any[];
    // 旧实现：minBeat 取 BPM 的 0 → 整组被推到 8 之后；新实现：minBeat = 4
    expect(out[1]).toMatchObject({ beat: 8, lane: 0 });
    expect(out[2]).toMatchObject({ beat: 9, lane: 2 });
    expect(out[0]).toMatchObject({ type: 'BPM', beat: 4 }); // BPM 只随 beat 位移平移
  });

  it('剪贴板只有 BPM/System 时回退到按 beat 锚定（不塌成 NaN）', () => {
    const clip: ChartNote[] = [{ type: 'BPM', beat: 2, bpm: 150 }];
    const out = shiftGroupToAnchor(clip, 7, 3) as any[];
    expect(out[0]).toMatchObject({ type: 'BPM', beat: 7, bpm: 150 });
  });

  it('滑条参与锚点：按结点 min beat / min lane 计', () => {
    const clip: ChartNote[] = [
      { type: 'Slide', connections: [{ beat: 3, lane: 4 }, { beat: 4, lane: 2 }] },
      { type: 'Single', beat: 3, lane: 6 },
    ];
    const out = shiftGroupToAnchor(clip, 9, 1) as any[];
    expect(out[0].connections[0]).toMatchObject({ beat: 9, lane: 3 });
    expect(out[1]).toMatchObject({ beat: 9, lane: 5 });
  });
});

describe('noteEditing - subBeat 单位（1/beatDisplay，评审修复）', () => {
  it('锚点按真实拍位：带 subBeat 的首结点不被低估（内容不溢出到光标下方）', () => {
    const clip: ChartNote[] = [
      { type: 'Single', beat: 2, lane: 0, subBeat: 1 }, // beatDisplay=4 → 真实 2.25
      { type: 'Single', beat: 3, lane: 0, subBeat: 0 },
    ];
    const out = shiftGroupToAnchor(clip, 10, 0, 4) as any[];
    // 旧实现：min 只取 beat=2 → 整组下移 8 拍，首结点真实落点 10.25（溢出到光标之后）
    expect(out[0].beat).toBeCloseTo(9.75, 6); // +subBeat 后真实落点恰为光标 10
    expect(out[1].beat).toBeCloseTo(10.75, 6);
  });

  it('不传 beatDisplay 时回退默认 4（调用方未透传不报错）', () => {
    const clip: ChartNote[] = [{ type: 'Single', beat: 2, lane: 0, subBeat: 2 }];
    const out = shiftGroupToAnchor(clip, 6, 0) as any[];
    expect(out[0].beat).toBeCloseTo(5.5, 6);
  });
});

// issue 271：锚点按显示投影（首尾悬空 hidden 被掐掉）算，而不是原始 connections 全量
describe('noteEditing - 首尾悬空 hidden 不参与粘贴锚点（issue 271）', () => {
  it('前挂越界 hidden：可见头端点精确对齐锚点拍位，hidden 同步平移', () => {
    const clip: ChartNote[] = [{
      type: 'Slide',
      connections: [
        { beat: -2, lane: 5, hidden: true },
        { beat: 1, lane: 5 },
        { beat: 3, lane: 3 },
      ],
    }];
    const out = shiftGroupToAnchor(clip, 4, 3, 4) as any[];
    expect(out[0].connections.map((c: { beat: number }) => c.beat)).toEqual([1, 4, 6]);
  });

  it('全 hidden 退化滑条：回退原 connections（不塌成 Infinity / NaN）', () => {
    const clip: ChartNote[] = [{
      type: 'Slide',
      connections: [
        { beat: -2, lane: 1, hidden: true },
        { beat: 2, lane: 3, hidden: true },
      ],
    }];
    const out = shiftGroupToAnchor(clip, 4, 1, 4) as any[];
    expect(out[0].connections.map((c: { beat: number }) => c.beat)).toEqual([4, 8]);
  });
});
