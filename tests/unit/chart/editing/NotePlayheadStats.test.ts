import { describe, it, expect } from 'vitest';
import { countNotesUpToPos, countChartNotes } from '@/src/chart/editing/NoteEditing';
import { ChartGeometry } from '@/src/chart/geometry/ChartGeometry';
import type { BpmTimelineEvent } from '@/src/chart/geometry/BpmTimeline';
import { formatTimePrecise, formatTimeWhole } from '@/src/chart/geometry/TimeFormat';
import type { ChartNote } from '@/src/chart/types';

/** 真实几何：时间原点 = 首条 BPM（与生产同一映射），pos = 秒 × virtualPxPerSecond（issue 269） */
const makeGeometry = (events: BpmTimelineEvent[]) =>
  new ChartGeometry(events, { seconds: 100 }, { w: 400, h: 600 });

/** 按几何的时间轴折算布局坐标——测试与被测函数共用同一映射，不另写数学 */
const countAtBeat = (
  geometry: ChartGeometry,
  notes: readonly ChartNote[],
  beat: number,
  beatDisplay = 4,
) => countNotesUpToPos(
  notes,
  geometry.timeline.positionOfBeat(beat),
  beatDisplay,
  (b) => geometry.timeline.positionOfBeat(b),
);

const countAtSeconds = (
  geometry: ChartGeometry,
  notes: readonly ChartNote[],
  seconds: number,
  beatDisplay = 4,
) => countNotesUpToPos(
  notes,
  seconds * geometry.virtualPxPerSecond,
  beatDisplay,
  (b) => geometry.timeline.positionOfBeat(b),
);

describe('countNotesUpToPos（判定线前音符数，issue 22 / 时间域 issue 269）', () => {
  const notes: ChartNote[] = [
    { type: 'BPM', beat: 0, bpm: 120 },          // 不计入
    { type: 'Single', beat: 1, lane: 0 },         // 已过（=1）
    { type: 'Single', beat: 2, lane: 1 },         // 已过（<2.5）
    { type: 'Single', beat: 3, lane: 2 },         // 未过（>2.5）
    { type: 'LDirectional', beat: 2.25, lane: 3, length: 2 }, // 已过
    { type: 'Slide', connections: [
        { beat: 1.5, lane: 0 },
        { beat: 2.5, lane: 1 },
    ] },                                         // 结点 1.5 / 2.5 均已过
    { type: 'System', beat: 9, data: {} },        // 不计入
  ];
  const g = makeGeometry([{ beat: 0, bpm: 120 }]);

  // issue 84：滑条/长条改**逐结点**计（与总数同口径），不再是"整条算 1"
  it('playhead beat 2.5 时返回 5（Single1/2 + LDir + Slide 两结点）', () => {
    expect(countAtBeat(g, notes, 2.5)).toBe(5);
  });

  it('playhead beat 0 时不计数（无 <=0 的可打击音符）', () => {
    expect(countAtBeat(g, notes, 0)).toBe(0);
  });

  it('playhead beat 覆盖全部时返回全部可打击音符数（Slide 计 2 结点）', () => {
    expect(countAtBeat(g, notes, 100)).toBe(6);
  });

  it('滑条按结点各自判过线（playhead 2.0 → 只过 1.5 那个结点）', () => {
    expect(countAtBeat(g, notes, 2.0)).toBe(3); // Single1/2 + Slide 首结点（LDir 2.25 未过）
  });

  it('空滑条（无结点）没有可击打结点 → 0（issue 84：不再保守计 1）', () => {
    const emptySlide: ChartNote = { type: 'Slide', connections: [] };
    expect(countAtBeat(g, [emptySlide], 0)).toBe(0);
  });
});

// issue 269：读数改**时间域**后，倒流区里必须按时间轴统计，不能按「最大 beat 解」的拍阈值。
// 复现谱照 ADR-0010 附录 B 变体：`120@0 → -240@5 → 120@6.5`，t(5)=2.5s、t(6.5)=2.125s，
// 折返带 t ∈ [2.125, 2.5]。A=4.5（L1，t=2.25）、B=6.25（L2，t=2.1875）、C=7（L3，t=2.375）。
describe('issue 269 · 倒流区读数按时间轴，不按最大 beat 解', () => {
  const g = makeGeometry([
    { beat: 0, bpm: 120 },
    { beat: 5, bpm: -240 },
    { beat: 6.5, bpm: 120 },
  ]);
  const notes: ChartNote[] = [
    { type: 'Single', beat: 4.5, lane: 0 },  // t = 2.25
    { type: 'Single', beat: 6.25, lane: 1 }, // t = 2.1875
    { type: 'Single', beat: 7, lane: 2 },    // t = 2.375
  ];
  const countAt = (seconds: number) => countAtSeconds(g, notes, seconds);

  it('进折返带不跳变：t=2.100 / 2.125 时时间轴上还没音符经过', () => {
    expect(countAt(2.1)).toBe(0);
    expect(countAt(2.125)).toBe(0); // 拍域旧口径在此处已提前计入 A、B（=2）
  });

  it('每个结点经过时 +1（时间序，不是拍序）', () => {
    expect(countAt(2.1875)).toBe(1); // B
    expect(countAt(2.25)).toBe(2);   // A
    expect(countAt(2.375)).toBe(3);  // C
  });

  it('整段折返播放期间读数随时间单调不减（不再冻结 / 回退）', () => {
    const times = [2.0, 2.1, 2.125, 2.15, 2.1875, 2.2, 2.25, 2.3, 2.375, 2.5];
    let prev = -1;
    for (const t of times) {
      const n = countAt(t);
      expect(n).toBeGreaterThanOrEqual(prev);
      prev = n;
    }
    expect(prev).toBe(3);
  });
});

// issue 269：subBeat 必须折成精确拍再折时间，不能按整数拍提前计入（与渲染 / 键音 / 仿真场同口径）。
describe('issue 269 · subBeat 结点按精确时间判过线', () => {
  const g = makeGeometry([{ beat: 0, bpm: 120 }]);
  const notes: ChartNote[] = [
    { type: 'Single', beat: 4, subBeat: 2, lane: 0 }, // beatDisplay=4 → 精确拍 4.5，t = 2.25
    { type: 'Slide', connections: [
      { beat: 4, lane: 0 },
      { beat: 6, subBeat: 2, lane: 1 },               // 精确拍 6.5，t = 3.25
    ] },
  ];

  it('单键 beat 4 + subBeat 2/4：4.0 / 4.49 未过，4.5 才计入', () => {
    expect(countAtBeat(g, notes, 4, 4)).toBe(1);    // 只计滑条首结点
    expect(countAtBeat(g, notes, 4.49, 4)).toBe(1);
    expect(countAtBeat(g, notes, 4.5, 4)).toBe(2);
  });

  it('滑条末结点同样按精确拍：6.4 未过、6.5 才计入', () => {
    expect(countAtBeat(g, notes, 6.4, 4)).toBe(2);
    expect(countAtBeat(g, notes, 6.5, 4)).toBe(3);
  });
});

describe('countChartNotes（音符总数，issue 36 口径 + issue 84 修订）', () => {
  const slide = (...conns: { beat: number; lane: number; hidden?: boolean }[]): ChartNote =>
    ({ type: 'Slide', connections: conns });

  it('BPM / System 不计入（它们不是音符）', () => {
    const notes: ChartNote[] = [
      { type: 'BPM', beat: 0, bpm: 120 },
      { type: 'Single', beat: 1, lane: 0 },
      { type: 'Single', beat: 2, lane: 1 },
      { type: 'Single', beat: 3, lane: 2 },
    ];
    expect(countChartNotes(notes)).toBe(3); // 修复前 4
  });

  it('只有 BPM/System → 0', () => {
    const notes = [
      { type: 'BPM', beat: 0, bpm: 120 },
      { type: 'BPM', beat: 32, bpm: 180 },
      { type: 'System', beat: 9, data: {} },
    ] as unknown as ChartNote[];
    expect(countChartNotes(notes)).toBe(0);
  });

  it('Slide 按**非 hidden 结点数**计：A→B = 2 / A→B→C = 3 / A→H→C = 2', () => {
    expect(countChartNotes([slide({ beat: 1, lane: 0 }, { beat: 2, lane: 1 })])).toBe(2);
    expect(countChartNotes([slide({ beat: 1, lane: 0 }, { beat: 2, lane: 1 }, { beat: 3, lane: 2 })])).toBe(3);
    expect(countChartNotes([slide(
      { beat: 1, lane: 0 },
      { beat: 2, lane: 1, hidden: true },
      { beat: 3, lane: 2 },
    )])).toBe(2);
  });

  it('混排：BPM + Slide(3 结点含 1 hidden) + 2 单键 + 方向键 = 6', () => {
    const notes = [
      { type: 'BPM', beat: 0, bpm: 120 },
      slide({ beat: 1, lane: 0 }, { beat: 2, lane: 1, hidden: true }, { beat: 3, lane: 2 }, { beat: 4, lane: 3 }),
      { type: 'Single', beat: 5, lane: 4 },
      { type: 'Single', beat: 6, lane: 5 },
      { type: 'LDirectional', beat: 7, lane: 0, length: 2 },
    ] as unknown as ChartNote[];
    // BPM 0 + Slide 3（4 结点 - 1 hidden）+ 单键 2 + 方向键 1
    expect(countChartNotes(notes)).toBe(6);
  });

  it('总数与"全部过线"的已过数同口径（两处计数一致）', () => {
    const notes = [
      { type: 'BPM', beat: 0, bpm: 120 },
      slide({ beat: 1, lane: 0 }, { beat: 2, lane: 1, hidden: true }, { beat: 3, lane: 2 }),
      { type: 'Single', beat: 4, lane: 3 },
    ] as unknown as ChartNote[];
    const g = makeGeometry([{ beat: 0, bpm: 120 }]);
    expect(countAtBeat(g, notes, 1000)).toBe(countChartNotes(notes));
  });
});

describe('formatTimePrecise（0.1s 时间码，issue 22）', () => {
  it('mm:ss.s 格式，0.1 精度', () => {
    expect(formatTimePrecise(0)).toBe('00:00.0');
    expect(formatTimePrecise(83.4)).toBe('01:23.4');
    expect(formatTimePrecise(59.96)).toBe('00:59.9');
  });

  it('负值钳制到 0', () => {
    expect(formatTimePrecise(-3)).toBe('00:00.0');
  });
});

describe('formatTimeWhole（整秒）', () => {
  it('mm:ss', () => {
    expect(formatTimeWhole(83.9)).toBe('01:23');
    expect(formatTimeWhole(30)).toBe('00:30');
  });
});

// issue 63 P1：首条 BPM 之前（时间 < 0）的击打物**计入**音符数与 combo ——
// Sonolus 演示模式开局 combo 就已包含它们；只有画布渲染 / 键音 / 选区排除。
// issue 269：读数改时间域后，t = 0 自然包含它们（时间 < 0 ≤ 判定线时刻）。
describe('issue 63 · 首条 BPM 之前的击打物仍计入音符数与 combo', () => {
  const notes = [
    { type: 'BPM', beat: -4, bpm: 120 },
    { type: 'Single', beat: -2, lane: 0 },  // 时间 1s（负拍但可见）
    { type: 'Single', beat: -5, lane: 1 },  // 时间 −0.5s（首条之前）
    { type: 'Single', beat: 0, lane: 2 },   // 时间 2s
  ] as unknown as ChartNote[];
  const g = makeGeometry([{ beat: -4, bpm: 120 }]);

  it('countChartNotes 不因时间 < 0 扣掉', () => {
    expect(countChartNotes(notes)).toBe(3);
  });

  it('countNotesUpToPos 在 t = 0 时包含它之前的所有击打物', () => {
    // 时间原点 = 首条 BPM（beat -4）：t=0 时只有 −5 那条已过线
    expect(countAtSeconds(g, notes, 0)).toBe(1);
    expect(countAtSeconds(g, notes, 1)).toBe(2);
    expect(countAtSeconds(g, notes, 100)).toBe(countChartNotes(notes));
  });
});
