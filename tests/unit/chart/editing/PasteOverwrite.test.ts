import { describe, it, expect } from 'vitest';
import { pasteChartNotes } from '@/src/chart/editing/NoteReplacementRules';
import type { ChartNote, SlideNote } from '@/src/chart/types';

// 粘贴 = 应用 ADR-0001 覆盖规则（修复直接 concat 导致同坐标重叠音符）
// issue 73：粘贴**整组**校验谱面末端 —— 越界即拒绝整组（想放下请先延长谱面长度）。
// 判据与放置/执行键同源（ChartEndBounds.isPastChartEnd / groupMaxBeat）。
describe('pasteChartNotes - 整组越出谱面末端应拒绝（issue 73）', () => {
  const bounds = { chartEndBeat: 10, beatDisplay: 4 };
  const twoKeys: ChartNote[] = [
    { type: 'Single', beat: 9, lane: 1, subBeat: 0 },
    { type: 'Single', beat: 10, lane: 1, subBeat: 0 }, // 组高 1 拍
  ];

  it('组尾恰好落在末端 → 正常粘贴', () => {
    const r = pasteChartNotes([], twoKeys, 9, 1, bounds);
    expect(r.rejected).toBeUndefined();
    expect(r.newNotes).toHaveLength(2);
  });

  it('锚点在界内但**组尾**越界 → rejected，且 newNotes 与原数组同引用（不写谱）', () => {
    const notes: ChartNote[] = [{ type: 'BPM', beat: 0, bpm: 120 }];
    const r = pasteChartNotes(notes, twoKeys, 9.5, 1, bounds); // 组尾 10.5 > 10
    expect(r.rejected).toBe('past-end');
    expect(r.newNotes).toBe(notes);
    expect(r.written).toEqual([]);
  });

  it('滑条组：任一结点越界即整组拒绝', () => {
    const slide: ChartNote[] = [{
      type: 'Slide',
      connections: [{ beat: 9, lane: 1, subBeat: 0 }, { beat: 11, lane: 1, subBeat: 0 }],
    } as ChartNote];
    expect(pasteChartNotes([], slide, 9, 1, bounds).rejected).toBe('past-end');
    expect(pasteChartNotes([], slide, 7, 1, bounds).rejected).toBeUndefined(); // 组尾 9 ≤ 10
  });

  it('不传 bounds = 不校验（纯逻辑单测兼容）', () => {
    expect(pasteChartNotes([], twoKeys, 100, 1).rejected).toBeUndefined();
  });
});

// issue 271：首尾悬空 hidden 不参与锚点 / 末端判据（显示投影口径），数据一字不删改
describe('pasteChartNotes - 首尾悬空 hidden 越界（issue 271）', () => {
  const bounds = { chartEndBeat: 10, beatDisplay: 4 };

  it('前挂越界 hidden：可见头端点精确落在锚点拍位（hidden 同步平移）', () => {
    const slide: ChartNote = {
      type: 'Slide',
      connections: [
        { beat: -2, lane: 5, hidden: true, subBeat: 0 },
        { beat: 1, lane: 5, subBeat: 0 },
        { beat: 3, lane: 3, subBeat: 0 },
      ],
    };
    const r = pasteChartNotes([], [slide], 4, 5, bounds);
    expect(r.rejected).toBeUndefined();
    const s = r.newNotes[0] as SlideNote;
    expect(s.connections.map(c => c.beat)).toEqual([1, 4, 6]);
    expect(s.connections[0]!.hidden).toBe(true);
  });

  it('尾挂越界 hidden：不因 hidden@100 误拒；可见尾端点越过末端仍整组拒绝', () => {
    const slide: ChartNote = {
      type: 'Slide',
      connections: [
        { beat: 1, lane: 5, subBeat: 0 },
        { beat: 3, lane: 3, subBeat: 0 },
        { beat: 100, lane: 5, hidden: true, subBeat: 0 },
      ],
    };
    const ok = pasteChartNotes([], [slide], 7, 5, bounds);
    expect(ok.rejected).toBeUndefined();
    expect((ok.newNotes[0] as SlideNote).connections.map(c => c.beat)).toEqual([7, 9, 106]);
    const bad = pasteChartNotes([], [slide], 10, 5, bounds); // 可见尾 3 → 12 > 10
    expect(bad.rejected).toBe('past-end');
  });
});

describe('pasteChartNotes - 落子后秒域与区间峰值校验（issue 305）', () => {
  const single = (beat: number, lane: number): ChartNote => ({ type: 'Single', beat, lane, subBeat: 0 });
  const bpm = (beat: number, value: number): ChartNote => ({ type: 'BPM', beat, bpm: value });

  it('先正后负再正的倒流片段：拍数超粘贴前 chartEndBeat 但落子后全在总时长内 → 放行', () => {
    // 30s @ 120 BPM → 旧 chartEndBeat = 60；在 beat 50 (25s) 贴入总跨度 12 拍但净时长 0s 的倒流片段
    const notes: ChartNote[] = [bpm(0, 120)];
    const payload: ChartNote[] = [
      single(0, 1),
      bpm(4, -120),
      single(6, 2),
      bpm(10, 120),
      single(12, 3), // 平移后 beat 62 > 60，但 t(54)=27s, t(60)=24s, t(62)=25s <= 30s
    ];
    const r = pasteChartNotes(notes, payload, 50, 1, {
      chartEndBeat: 60,
      beatDisplay: 4,
      chartLengthSeconds: 30,
    });
    expect(r.rejected).toBeUndefined();
    expect(r.written.length).toBeGreaterThan(0);
  });

  it('中间折返峰值或两点直滑条跨段带体峰值冲出总时长（即使首尾结点与新 chartEndBeat 都在界内）→ 拒绝', () => {
    const notes: ChartNote[] = [bpm(0, 120)];
    // 在 beat 58 (29s) 贴入：+4 拍@120 到 beat 62 (31s > 30s)，再 -6 拍@-120 回 beat 68 (28s)，再 +2 拍@120 到 beat 70 (29s)
    // 两点直滑条 [0, 12] 首尾都在 29s，且新 chartEndBeat = 72 >= 70，但中间 beat 62 带体峰值 31s > 30s
    const payload: ChartNote[] = [
      {
        type: 'Slide',
        connections: [
          { beat: 0, lane: 1, subBeat: 0 },
          { beat: 12, lane: 3, subBeat: 0 },
        ],
      },
      bpm(4, -120),
      bpm(10, 120),
    ];
    const r = pasteChartNotes(notes, payload, 58, 1, {
      chartEndBeat: 60,
      beatDisplay: 4,
      chartLengthSeconds: 30,
    });
    expect(r.rejected).toBe('past-end');
    expect(r.newNotes).toBe(notes);
    expect(r.written).toEqual([]);
  });

  it('高 BPM 变快片段（拍数超旧 chartEndBeat 但秒数界内）放行；低 BPM 变慢片段（拍数未超但秒数超界）拒绝', () => {
    const notes: ChartNote[] = [bpm(0, 120)];
    // ① 240 BPM 占 6 拍 = 1.5s，贴在 beat 56 (28s) → 29.5s <= 30s（尽管 beat 62 > 60）
    const fastOk = pasteChartNotes(notes, [bpm(0, 240), single(0, 1), single(6, 2)], 56, 1, {
      chartEndBeat: 60,
      beatDisplay: 4,
      chartLengthSeconds: 30,
    });
    expect(fastOk.rejected).toBeUndefined();

    // ② 60 BPM 占 3 拍 = 3s，贴在 beat 56 (28s) → 31s > 30s（尽管 beat 59 <= 60）
    const slowBad = pasteChartNotes(notes, [bpm(0, 60), single(0, 1), single(3, 2)], 56, 1, {
      chartEndBeat: 60,
      beatDisplay: 4,
      chartLengthSeconds: 30,
    });
    expect(slowBad.rejected).toBe('past-end');
  });

  it('末条负 BPM 片段自身全部音符在总时长内 → 放行（不因 newChartEndBeat 倒退误拒）', () => {
    const notes: ChartNote[] = [bpm(0, 120)];
    // beat 58(29s) 写入 -120，成员延到 beat 62(27s <= 30s)，不仅超过旧 chartEndBeat(60) 且落子后末段斜率为负
    const payload: ChartNote[] = [bpm(0, -120), single(0, 1), single(4, 2)];
    const r = pasteChartNotes(notes, payload, 58, 1, {
      chartEndBeat: 60,
      beatDisplay: 4,
      chartLengthSeconds: 30,
    });
    expect(r.rejected).toBeUndefined();
  });

  it('既有音符被新 BPM 推过 END 线 → 拒绝；存量已越界音符在未恶化/不改 BPM 粘贴时放行', () => {
    // ① 既有音符在 beat 58 (29s <= 30s)，前面贴入 60 BPM 且未恢复 → 推过 30s → 拒绝
    const notesWithTail: ChartNote[] = [bpm(0, 120), single(58, 4)];
    const pushBad = pasteChartNotes(notesWithTail, [bpm(0, 60), single(0, 1)], 10, 1, {
      chartEndBeat: 60,
      beatDisplay: 4,
      chartLengthSeconds: 30,
    });
    expect(pushBad.rejected).toBe('past-end');

    // ② 存量已越界（beat 64 = 32s > 30s）：不含 BPM 粘贴 → 放行；加速缩小越界 → 放行；进一步推远 → 拒绝
    const preOverflow: ChartNote[] = [bpm(0, 120), single(64, 4)];
    const plainOk = pasteChartNotes(preOverflow, [single(0, 1)], 10, 1, {
      chartEndBeat: 60,
      beatDisplay: 4,
      chartLengthSeconds: 30,
    });
    expect(plainOk.rejected).toBeUndefined();

    const pullInOk = pasteChartNotes(preOverflow, [bpm(0, 240), single(0, 1)], 10, 1, {
      chartEndBeat: 60,
      beatDisplay: 4,
      chartLengthSeconds: 30,
    });
    expect(pullInOk.rejected).toBeUndefined();

    const worsenBad = pasteChartNotes(preOverflow, [bpm(0, 60), single(0, 1)], 10, 1, {
      chartEndBeat: 60,
      beatDisplay: 4,
      chartLengthSeconds: 30,
    });
    expect(worsenBad.rejected).toBe('past-end');
  });
});

describe('pasteChartNotes - 空位粘贴', () => {
  it('空位粘贴单键：新增且无重叠', () => {
    const clipboard: ChartNote[] = [{ type: 'Single', beat: 5, lane: 1, subBeat: 0 }];
    const r = pasteChartNotes([], clipboard, 5, 1);
    expect(r.newNotes).toEqual([{ type: 'Single', beat: 5, lane: 1, subBeat: 0 }]);
  });

  it('空位粘贴方向键：保留 length（>1）', () => {
    const clipboard: ChartNote[] = [{ type: 'LDirectional', beat: 5, lane: 1, subBeat: 0, length: 2 }];
    const r = pasteChartNotes([], clipboard, 5, 1);
    expect(r.newNotes).toEqual([{ type: 'LDirectional', beat: 5, lane: 1, subBeat: 0, length: 2 }]);
  });

  it('空位粘贴滑键/技能键：保留标记', () => {
    const clipboard: ChartNote[] = [
      { type: 'Single', beat: 5, lane: 1, subBeat: 0, flick: true },
      { type: 'Single', beat: 6, lane: 1, subBeat: 0, skill: true }
    ];
    const r = pasteChartNotes([], clipboard, 5, 1);
    expect(r.newNotes).toHaveLength(2);
    expect(r.newNotes[0]).toMatchObject({ beat: 5, flick: true });
    expect(r.newNotes[1]).toMatchObject({ beat: 6, skill: true });
  });
});

describe('pasteChartNotes - 普通音符覆盖', () => {
  it('粘贴到既有单键：替换而非重叠', () => {
    const notes: ChartNote[] = [{ type: 'Single', beat: 5, lane: 1, subBeat: 0 }];
    const clipboard: ChartNote[] = [{ type: 'Single', beat: 5, lane: 1, subBeat: 0, flick: true }];
    const r = pasteChartNotes(notes, clipboard, 5, 1);
    expect(r.newNotes).toHaveLength(1);
    expect(r.newNotes[0]).toMatchObject({ type: 'Single', flick: true });
  });

  it('粘贴方向键到既有方向键：同类型 length+1', () => {
    const notes: ChartNote[] = [{ type: 'LDirectional', beat: 5, lane: 1, subBeat: 0, length: 1 }];
    const clipboard: ChartNote[] = [{ type: 'LDirectional', beat: 5, lane: 1, subBeat: 0, length: 1 }];
    const r = pasteChartNotes(notes, clipboard, 5, 1);
    expect(r.newNotes).toHaveLength(1);
    expect(r.newNotes[0]).toMatchObject({ type: 'LDirectional', length: 2 });
  });

  // issue 130：删掉「方向键 length>1 事后回填」那段后，粘贴到单键按 ADR §1.1 = 替换为 length=1
  // （此前那段回填顺带把这个落点也保成了 2，与 §1.1 不符，且无测试看守）
  it('粘贴 length=2 方向键到既有单键：按 ADR §1.1 替换为 length=1', () => {
    const notes: ChartNote[] = [{ type: 'Single', beat: 5, lane: 1, subBeat: 0 }];
    const clipboard: ChartNote[] = [{ type: 'LDirectional', beat: 5, lane: 1, subBeat: 0, length: 2 }];
    const r = pasteChartNotes(notes, clipboard, 5, 1);
    expect(r.newNotes).toHaveLength(1);
    expect(r.newNotes[0]).toMatchObject({ type: 'LDirectional', length: 1 });
  });
});

describe('pasteChartNotes - 滑条结点覆盖（ADR §1.2）', () => {
  const slide: ChartNote = {
    type: 'Slide',
    connections: [
      { beat: 1, lane: 0, subBeat: 0 },
      { beat: 2, lane: 0, subBeat: 0 },
      { beat: 3, lane: 0, subBeat: 0 }
    ]
  };

  it('粘贴单键到滑条中间结点：忽略，不产生重叠', () => {
    const clipboard: ChartNote[] = [{ type: 'Single', beat: 2, lane: 0, subBeat: 0 }];
    const r = pasteChartNotes([slide], clipboard, 2, 0);
    expect(r.newNotes).toHaveLength(1); // 滑条保持原样
  });

  it('粘贴滑键到滑条尾端：仅尾部结点加 flick', () => {
    const clipboard: ChartNote[] = [{ type: 'Single', beat: 3, lane: 0, subBeat: 0, flick: true }];
    const r = pasteChartNotes([slide], clipboard, 3, 0);
    const conns = (r.newNotes[0] as { type: 'Slide'; connections: Array<{ flick?: boolean }> }).connections;
    expect(conns[2].flick).toBe(true);
    expect(conns[0].flick).toBeUndefined();
  });

  it('粘贴方向键到滑条中间结点：拆条 + 独立方向键', () => {
    const clipboard: ChartNote[] = [{ type: 'LDirectional', beat: 2, lane: 0, subBeat: 0, length: 1 }];
    const r = pasteChartNotes([slide], clipboard, 2, 0);
    // 3 结点连接点：中间结点两侧各仅剩 1 结点 → 两侧结点退化为独立音符（ADR §1.2.1），无滑条剩余
    expect(r.newNotes.filter(n => n.type === 'LDirectional')).toHaveLength(1);
    expect(r.newNotes.filter(n => n.type === 'Single')).toHaveLength(2);
    expect(r.newNotes.filter(n => n.type === 'Slide')).toHaveLength(0);
  });

  it('粘贴方向键到 5 结点滑条中间：拆成两条滑条 + 独立方向键', () => {
    const longSlide: ChartNote = {
      type: 'Slide',
      connections: [
        { beat: 1, lane: 0, subBeat: 0 },
        { beat: 2, lane: 0, subBeat: 0 },
        { beat: 3, lane: 0, subBeat: 0 },
        { beat: 4, lane: 0, subBeat: 0 },
        { beat: 5, lane: 0, subBeat: 0 }
      ]
    };
    const clipboard: ChartNote[] = [{ type: 'LDirectional', beat: 3, lane: 0, subBeat: 0, length: 1 }];
    const r = pasteChartNotes([longSlide], clipboard, 3, 0);
    // 中间结点两侧各剩 2 结点 → 左右各成一条滑条（ADR §1.2.1），加上独立方向键
    expect(r.newNotes.filter(n => n.type === 'Slide')).toHaveLength(2);
    expect(r.newNotes.filter(n => n.type === 'LDirectional')).toHaveLength(1);
    expect(r.newNotes.filter(n => n.type === 'Single')).toHaveLength(0);
  });

  // issue 130：拖 / 粘贴两条路径合成一份 —— 拆条产物继承来源方向键的 length / flick / skill
  it('粘贴 length=3 方向键到滑条中间结点：拆条产物保留 length=3', () => {
    const longSlide: ChartNote = {
      type: 'Slide',
      connections: [
        { beat: 1, lane: 0, subBeat: 0 },
        { beat: 2, lane: 0, subBeat: 0 },
        { beat: 3, lane: 0, subBeat: 0 }
      ]
    };
    const clipboard: ChartNote[] = [{ type: 'LDirectional', beat: 2, lane: 0, subBeat: 0, length: 3 }];
    const r = pasteChartNotes([longSlide], clipboard, 2, 0);
    expect(r.newNotes.find(n => n.type === 'LDirectional')).toMatchObject({ beat: 2, lane: 0, length: 3 });
  });

  it('粘贴带 skill 的方向键到滑条中间结点：拆条产物保留 skill', () => {
    const clipboard: ChartNote[] = [
      { type: 'LDirectional', beat: 2, lane: 0, subBeat: 0, length: 2, skill: true }
    ];
    const r = pasteChartNotes([slide], clipboard, 2, 0);
    expect(r.newNotes.find(n => n.type === 'LDirectional')).toMatchObject({ length: 2, skill: true });
  });
});

describe('pasteChartNotes - 粘贴滑条本身', () => {
  it('滑条连接点覆盖普通音符：清理重叠后独立加入（不组合）', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 2, lane: 0, subBeat: 0 },
      { type: 'Slide', connections: [{ beat: 10, lane: 3, subBeat: 0 }, { beat: 11, lane: 3, subBeat: 0 }] }
    ];
    const clipboard: ChartNote[] = [{
      type: 'Slide',
      connections: [
        { beat: 2, lane: 0, subBeat: 0 },
        { beat: 3, lane: 0, subBeat: 0 }
      ]
    }];
    const r = pasteChartNotes(notes, clipboard, 2, 0);
    // 原重叠单键被清理，粘贴滑条独立加入，不与既有滑条组合
    expect(r.newNotes.filter(n => n.type === 'Single')).toHaveLength(0);
    expect(r.newNotes.filter(n => n.type === 'Slide')).toHaveLength(2);
  });
});

describe('pasteChartNotes - written（本次实际写入下标，2026-09-08 评审修复）', () => {
  it('有重叠时下标不连续 → written 为实际写入项（不能假设 newStartIndex+i）', () => {
    const notes: ChartNote[] = [{ type: 'Single', beat: 5, lane: 1, subBeat: 0 }];
    const clipboard: ChartNote[] = [
      { type: 'Single', beat: 5, lane: 1, subBeat: 0, flick: true }, // 与既有同位 → 就地替换，不 push
      { type: 'Single', beat: 6, lane: 1, subBeat: 0 },               // 空位 → push
    ];
    const r = pasteChartNotes(notes, clipboard, 5, 1);
    expect(r.newNotes).toHaveLength(2);
    // 旧实现：newStartIndex=1 → 只选中下标 1，漏掉被替换的下标 0
    expect(r.written).toEqual([0, 1]);
    expect((r.newNotes[0] as any).flick).toBe(true);
  });

  it('拆条产物也算写入（可能比剪贴板更多）', () => {
    const notes: ChartNote[] = [{
      type: 'Slide',
      connections: [{ beat: 1, lane: 0, subBeat: 0 }, { beat: 2, lane: 0, subBeat: 0 }, { beat: 3, lane: 0, subBeat: 0 }],
    }];
    const clipboard: ChartNote[] = [{ type: 'LDirectional', beat: 2, lane: 0, subBeat: 0, length: 1 }];
    const r = pasteChartNotes(notes, clipboard, 2, 0);
    // 中间结点被拆：两侧退化单键 + 独立方向键 = 3 个写入项（旧实现只选中 newStartIndex+0 = 1 个）
    expect(r.written).toEqual([0, 1, 2]);
    expect(r.newNotes.filter(n => n.type === 'Single')).toHaveLength(2);
    expect(r.newNotes.filter(n => n.type === 'LDirectional')).toHaveLength(1);
  });
});

describe('pasteChartNotes · ADR-0014 粘贴合法化 lane', () => {
  it('键音符粘贴到越界目标时夹进 0..6', () => {
    const clipboard: ChartNote[] = [{ type: 'Single', beat: 1, lane: 0, subBeat: 0 }];
    const r = pasteChartNotes([], clipboard, 1, -2);
    expect((r.newNotes[0] as { lane: number }).lane).toBe(0);
  });

  it('滑条可见端点夹轨，hidden 保持相对越界', () => {
    const clipboard: ChartNote[] = [{
      type: 'Slide',
      connections: [
        { beat: 1, lane: 0, subBeat: 0 },
        { beat: 2, lane: -0.5, hidden: true, subBeat: 0 },
        { beat: 3, lane: 1, subBeat: 0 },
      ],
    }];
    const r = pasteChartNotes([], clipboard, 1, -1);
    const s = r.newNotes[0] as { connections: { lane: number }[] };
    expect(s.connections.map(c => c.lane)).toEqual([0, -0.5, 1]);
  });
});


describe('pasteChartNotes · issue 224 剪贴板自带重叠音符保真（防自消）', () => {
  it('剪贴板自带重叠单键 [A, B] 粘贴到空白处：两者均保留，不发生自相残杀', () => {
    const clipboard: ChartNote[] = [
      { type: 'Single', beat: 5, lane: 1, subBeat: 0 },
      { type: 'Single', beat: 5, lane: 1, subBeat: 0, flick: true },
    ];
    const r = pasteChartNotes([], clipboard, 5, 1);
    expect(r.newNotes).toHaveLength(2);
    expect(r.newNotes.some(n => (n as any).flick === true)).toBe(true);
    expect(r.newNotes.some(n => !(n as any).flick)).toBe(true);
  });

  it('剪贴板自带 [Single, Slide] 重叠粘贴到空白处：两者均保留，单键不被删除或忽略', () => {
    const clipboard: ChartNote[] = [
      { type: 'Single', beat: 1, lane: 1, subBeat: 0 },
      {
        type: 'Slide',
        connections: [
          { beat: 1, lane: 1, subBeat: 0 },
          { beat: 2, lane: 2, subBeat: 0 },
        ],
      } as ChartNote,
    ];
    const r = pasteChartNotes([], clipboard, 1, 1);
    expect(r.newNotes).toHaveLength(2);
    expect(r.newNotes.some(n => n.type === 'Single')).toBe(true);
    expect(r.newNotes.some(n => n.type === 'Slide')).toBe(true);
  });

  it('剪贴板自带 [Slide, Single] 重叠（反序）粘贴到空白处：两者均保留', () => {
    const clipboard: ChartNote[] = [
      {
        type: 'Slide',
        connections: [
          { beat: 1, lane: 1, subBeat: 0 },
          { beat: 2, lane: 2, subBeat: 0 },
        ],
      } as ChartNote,
      { type: 'Single', beat: 1, lane: 1, subBeat: 0 },
    ];
    const r = pasteChartNotes([], clipboard, 1, 1);
    expect(r.newNotes).toHaveLength(2);
    expect(r.newNotes.some(n => n.type === 'Single')).toBe(true);
    expect(r.newNotes.some(n => n.type === 'Slide')).toBe(true);
  });

  it('普通复制 1 个单键粘贴到已有单键：保持既有 ADR-0001 覆盖，不创造重叠', () => {
    const notes: ChartNote[] = [{ type: 'Single', beat: 5, lane: 1, subBeat: 0 }];
    const clipboard: ChartNote[] = [{ type: 'Single', beat: 5, lane: 1, subBeat: 0, flick: true }];
    const r = pasteChartNotes(notes, clipboard, 5, 1);
    expect(r.newNotes).toHaveLength(1);
    expect(r.newNotes[0]).toMatchObject({ type: 'Single', beat: 5, lane: 1, flick: true });
  });

  it('剪贴板自带重叠 [A, B] 粘贴到已有单键 X：X 被覆盖，且 A、B 两者均保留', () => {
    const notes: ChartNote[] = [{ type: 'Single', beat: 5, lane: 1, subBeat: 0, skill: true }];
    const clipboard: ChartNote[] = [
      { type: 'Single', beat: 5, lane: 1, subBeat: 0 },
      { type: 'Single', beat: 5, lane: 1, subBeat: 0, flick: true },
    ];
    const r = pasteChartNotes(notes, clipboard, 5, 1);
    expect(r.newNotes).toHaveLength(2);
    expect(r.newNotes.some(n => (n as any).skill)).toBe(false);
    expect(r.newNotes.some(n => !(n as any).flick)).toBe(true);
    expect(r.newNotes.some(n => (n as any).flick === true)).toBe(true);
  });

  it('剪贴板自带重叠 [A, B] 粘贴到既有多个重叠单键 [X1, X2] 处 → 完全清除 X1 和 X2，保留 A 和 B', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 5, lane: 1, subBeat: 0, skill: true },
      { type: 'LDirectional', beat: 5, lane: 1, subBeat: 0, length: 2 },
    ];
    const clipboard: ChartNote[] = [
      { type: 'Single', beat: 5, lane: 1, subBeat: 0 },
      { type: 'Single', beat: 5, lane: 1, subBeat: 0, flick: true },
    ];
    const r = pasteChartNotes(notes, clipboard, 5, 1);
    expect(r.newNotes).toHaveLength(2);
    expect(r.newNotes.some(n => (n as any).skill)).toBe(false);
    expect(r.newNotes.some(n => n.type === 'LDirectional')).toBe(false);
    expect(r.newNotes.some(n => (n as any).flick === true)).toBe(true);
  });

  it('场景 C（对齐 Bestdori）：剪贴板自带重叠 [Single, Flick] 粘贴到 2 结点滑条端点 → 拆条（另一端退化为单键，无滑条剩余，粘贴音符独立落子）', () => {
    const notes: ChartNote[] = [{
      type: 'Slide',
      connections: [
        { beat: 1, lane: 1, subBeat: 0 },
        { beat: 2, lane: 1, subBeat: 0 },
      ],
    } as ChartNote];
    const clipboard: ChartNote[] = [
      { type: 'Single', beat: 2, lane: 1, subBeat: 0 },
      { type: 'Single', beat: 2, lane: 1, subBeat: 0, flick: true },
    ];
    const r = pasteChartNotes(notes, clipboard, 2, 1);
    expect(r.newNotes.filter(n => n.type === 'Slide')).toHaveLength(0);
    expect(r.newNotes.filter(n => n.type === 'Single')).toHaveLength(3); // beat 1 一个退化单键，beat 2 两个粘贴单键
  });

  it('场景 C（对齐 Bestdori）：剪贴板自带重叠 [Single, Flick] 粘贴到 3 结点滑条中间结点 → 拆条（中间断开，两侧退化为单键）', () => {
    const notes: ChartNote[] = [{
      type: 'Slide',
      connections: [
        { beat: 1, lane: 1, subBeat: 0 },
        { beat: 2, lane: 1, subBeat: 0 },
        { beat: 3, lane: 1, subBeat: 0 },
      ],
    } as ChartNote];
    const clipboard: ChartNote[] = [
      { type: 'Single', beat: 2, lane: 1, subBeat: 0 },
      { type: 'Single', beat: 2, lane: 1, subBeat: 0, flick: true },
    ];
    const r = pasteChartNotes(notes, clipboard, 2, 1);
    expect(r.newNotes.filter(n => n.type === 'Slide')).toHaveLength(0);
    expect(r.newNotes.filter(n => n.type === 'Single')).toHaveLength(4); // beat 1 和 beat 3 退化单键，beat 2 两个粘贴单键
  });

  it('剪贴板单个单键 A 粘贴到已有多个重叠单键 [X1, X2] 处 → 彻底清除 X1 和 X2，仅保留 A', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 5, lane: 1, subBeat: 0, skill: true },
      { type: 'Single', beat: 5, lane: 1, subBeat: 0, flick: true },
    ];
    const clipboard: ChartNote[] = [
      { type: 'Single', beat: 5, lane: 1, subBeat: 0 },
    ];
    const r = pasteChartNotes(notes, clipboard, 5, 1);
    expect(r.newNotes).toHaveLength(1);
    expect(r.newNotes[0]).toMatchObject({ beat: 5, lane: 1 });
    expect((r.newNotes[0] as any).skill).toBeUndefined();
    expect((r.newNotes[0] as any).flick).toBeUndefined();
  });
});
