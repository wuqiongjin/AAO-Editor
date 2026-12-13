// issue 186 锁测：片段粘贴（ADR-0023 §2）。
// 口径：片段只**构造载荷**，落点语义（锚点 / lane 夹取 / 越末端整组拒绝 / 同拍原位替换）
// 全走既有 `pasteChartNotes` —— 故本文件一半在锁"带不带 BPM"，一半在锁"与剪贴板粘贴同输入同输出"。
import { describe, expect, it } from 'vitest';
import { clickOps, type ClickInput } from '@/src/chart/editing/ToolActionMatrix';
import type { Pattern } from '@/src/patterns/types';
import type { ChartNote } from '@/src/chart/types';

const single = (beat: number, lane: number): ChartNote => ({ type: 'Single', beat, lane });
const bpm = (beat: number, value: number): ChartNote => ({ type: 'BPM', beat, bpm: value });

/** 片段夹具：两个音符占 beat 2–3（源谱面的绝对拍，`startBpm` 语境相对它自己的起点） */
const makePattern = (overrides: Partial<Pattern> = {}): Pattern => ({
  id: 'p1',
  name: '片段 1',
  createdAt: 1,
  notes: [single(2, 3), single(3, 4)],
  bpmContext: { startBpm: 120, events: [] },
  ...overrides,
});

const input = (patch: Partial<ClickInput>): ClickInput => ({
  tool: 'paste', notes: [], hit: null, pos: null,
  slideBuffer: null, lastBpm: 120, clipboard: [],
  chartEndBeat: 1e9, beatDisplay: 4,
  selectedItems: [],
  ...patch,
});

/** 一次片段粘贴 → 写进谱面的音符数组（断言用；无 setNotes = 什么都没写） */
const pastedNotes = (ops: ReturnType<typeof clickOps>): ChartNote[] | null => {
  const op = ops.find(o => o.t === 'setNotes');
  return op ? op.notes : null;
};
const bpmLines = (notes: ChartNote[] | null) => (notes ?? []).filter(n => n.type === 'BPM');
const notesOnly = (notes: ChartNote[] | null) => (notes ?? []).filter(n => n.type !== 'BPM');

describe('issue 186 · 带 BPM 的写入判定', () => {
  const target = [bpm(0, 120)];

  it('startBpm 与目标落点生效 BPM 相同 → 不写线（同速粘贴不长出多余横线）', () => {
    const ops = clickOps(input({
      notes: target, pos: { beat: 8, lane: 3 },
      pastePattern: { pattern: makePattern(), withBpm: true },
    }));
    expect(bpmLines(pastedNotes(ops))).toHaveLength(1); // 只剩目标自己的 beat 0
    expect(pastedNotes(ops)).toEqual([bpm(0, 120), single(8, 3), single(9, 4)]);
  });

  it('startBpm 不同 → 在落点写一条（数值绝对值，不按目标速度缩放）', () => {
    const ops = clickOps(input({
      notes: target, pos: { beat: 8, lane: 3 },
      pastePattern: { pattern: makePattern({ bpmContext: { startBpm: 200, events: [] } }), withBpm: true },
    }));
    expect(bpmLines(pastedNotes(ops))).toEqual([bpm(0, 120), bpm(8, 200)]);
  });

  it('负 startBpm 也照原值写（倒流区片段不拦、不换算）', () => {
    const ops = clickOps(input({
      notes: target, pos: { beat: 8, lane: 3 },
      pastePattern: { pattern: makePattern({ bpmContext: { startBpm: -120, events: [] } }), withBpm: true },
    }));
    expect(bpmLines(pastedNotes(ops))).toContainEqual(bpm(8, -120));
  });

  it('events 按同一 deltaBeat 平移写入（起点相同则不重复写 startBpm）', () => {
    const pattern = makePattern({
      bpmContext: { startBpm: 120, events: [{ deltaBeat: 1, bpm: 180 }, { deltaBeat: 2, bpm: 120 }] },
    });
    const ops = clickOps(input({ notes: target, pos: { beat: 8, lane: 3 }, pastePattern: { pattern, withBpm: true } }));
    expect(bpmLines(pastedNotes(ops))).toEqual([bpm(0, 120), bpm(9, 180), bpm(10, 120)]);
    // 音符与 BPM 共用同一次平移：组内相对位置不变
    expect(notesOnly(pastedNotes(ops))).toEqual([single(8, 3), single(9, 4)]);
  });

  it('同拍已有 BPM → 原位替换该条（不新增）', () => {
    const ops = clickOps(input({
      notes: [bpm(0, 120), bpm(9, 100)], pos: { beat: 8, lane: 3 },
      pastePattern: { pattern: makePattern({ bpmContext: { startBpm: 120, events: [{ deltaBeat: 1, bpm: 180 }] } }), withBpm: true },
    }));
    const lines = bpmLines(pastedNotes(ops));
    expect(lines).toHaveLength(2);
    expect(lines).toContainEqual(bpm(9, 180));
    expect(lines).not.toContainEqual(bpm(9, 100));
  });

  it('不补"恢复 BPM"：片段尾部没有恢复线，粘贴后也不会长出（ADR-0023 §2）', () => {
    const ops = clickOps(input({
      notes: [bpm(0, 120)], pos: { beat: 8, lane: 3 },
      pastePattern: { pattern: makePattern({ bpmContext: { startBpm: -120, events: [{ deltaBeat: 1, bpm: -60 }] } }), withBpm: true },
    }));
    expect(bpmLines(pastedNotes(ops))).toEqual([bpm(0, 120), bpm(8, -120), bpm(9, -60)]);
  });

  it('落点在首条 BPM 之前：目标生效值按首条 BPM 比（不同则写线）', () => {
    const notes = [bpm(20, 180)];
    const ops = clickOps(input({ notes, pos: { beat: 4, lane: 3 }, pastePattern: { pattern: makePattern(), withBpm: true } }));
    // 载荷追加在末尾，数组序不保证按 beat —— 只锁两条线都在且值正确
    const lines = bpmLines(pastedNotes(ops));
    expect(lines).toHaveLength(2);
    expect(lines).toContainEqual(bpm(4, 120));
    expect(lines).toContainEqual(bpm(20, 180));
  });

  it('落点在首条 BPM 之前且同速：仍不写线', () => {
    const notes = [bpm(20, 180)];
    const ops = clickOps(input({
      notes, pos: { beat: 4, lane: 3 },
      pastePattern: { pattern: makePattern({ bpmContext: { startBpm: 180, events: [] } }), withBpm: true },
    }));
    expect(bpmLines(pastedNotes(ops))).toEqual([bpm(20, 180)]);
  });
});

describe('issue 186 · 不含 BPM', () => {
  it('一条 BPM 都不写（哪怕 startBpm 不同、跨度内有事件）', () => {
    const pattern = makePattern({ bpmContext: { startBpm: 200, events: [{ deltaBeat: 1, bpm: -120 }] } });
    const ops = clickOps(input({
      notes: [bpm(0, 120)], pos: { beat: 8, lane: 3 },
      pastePattern: { pattern, withBpm: false },
    }));
    expect(bpmLines(pastedNotes(ops))).toEqual([bpm(0, 120)]);
    expect(notesOnly(pastedNotes(ops))).toEqual([single(8, 3), single(9, 4)]);
  });
});

describe('issue 186 · 落点规则全部沿用既有粘贴', () => {
  it('越谱面末端仍整组拒绝（只清选区，不写谱面）', () => {
    const ops = clickOps(input({
      notes: [bpm(0, 120)], pos: { beat: 9, lane: 3 }, chartEndBeat: 10,
      pastePattern: { pattern: makePattern(), withBpm: true },
    }));
    // 组高 1 拍：落点 9 → 组尾 10 恰好不越界
    expect(pastedNotes(ops)).not.toBeNull();

    const rejected = clickOps(input({
      notes: [bpm(0, 120)], pos: { beat: 9.5, lane: 3 }, chartEndBeat: 10,
      pastePattern: { pattern: makePattern(), withBpm: true },
    }));
    expect(rejected).toEqual([
      { t: 'setSelection', items: [] },
      { t: 'toast', key: 'pasteToast.pastEnd', tone: 'warn' },
    ]);
  });

  it('lane 仍只夹取（组超出右缘 → 整体左移，不塌缩）', () => {
    const pattern = makePattern({ notes: [single(2, 5), single(3, 6)] });
    const ops = clickOps(input({ notes: [bpm(0, 120)], pos: { beat: 8, lane: 4 }, pastePattern: { pattern, withBpm: true } }));
    expect(notesOnly(pastedNotes(ops)).map(n => (n as { lane: number }).lane)).toEqual([4, 5]);
  });

  it('锚点结果与剪贴板粘贴同输入同输出（含带 BPM 的载荷：多出来的只有 BPM 线）', () => {
    // 用会真的写线的语境（异值 + 事件），否则这条断言退化成"两边都没写"
    const pattern = makePattern({
      bpmContext: { startBpm: 200, events: [{ deltaBeat: 1, bpm: -120 }] },
    });
    const base = { notes: [bpm(0, 120)], pos: { beat: 8, lane: 3 }, beatDisplay: 4 } as const;
    const viaClipboard = clickOps(input({ ...base, clipboard: pattern.notes }));

    // ① 不含 BPM：逐字相同
    const plain = clickOps(input({ ...base, pastePattern: { pattern, withBpm: false } }));
    expect(pastedNotes(plain)).toEqual(pastedNotes(viaClipboard));

    // ② 带 BPM：音符落点一字不差，BPM 只是额外写进来的线
    const withBpm = clickOps(input({ ...base, pastePattern: { pattern, withBpm: true } }));
    expect(notesOnly(pastedNotes(withBpm))).toEqual(notesOnly(pastedNotes(viaClipboard)));
  });

  it('选区只收音符：片段带进来的 BPM 不进选区（issue 71）', () => {
    const pattern = makePattern({ bpmContext: { startBpm: 200, events: [{ deltaBeat: 1, bpm: 180 }] } });
    const ops = clickOps(input({ notes: [bpm(0, 120)], pos: { beat: 8, lane: 3 }, pastePattern: { pattern, withBpm: true } }));
    const notes = pastedNotes(ops)!;
    const items = ops.find(o => o.t === 'setSelection') as { items: { noteIndex: number }[] };
    expect(items.items).toEqual([
      { kind: 'note', noteIndex: notes.findIndex(n => n.type === 'Single' && n.beat === 8) },
      { kind: 'note', noteIndex: notes.findIndex(n => n.type === 'Single' && n.beat === 9) },
    ]);
  });

  it('空片段 / 落点非法 → 只清选区', () => {
    expect(clickOps(input({
      notes: [bpm(0, 120)], pos: { beat: 8, lane: 3 },
      pastePattern: { pattern: makePattern({ notes: [] }), withBpm: true },
    }))).toEqual([{ t: 'setSelection', items: [] }]);
    expect(clickOps(input({
      notes: [bpm(0, 120)], pos: null,
      pastePattern: { pattern: makePattern(), withBpm: true },
    }))).toEqual([{ t: 'setSelection', items: [] }]);
  });
});


describe('issue 224 · 片段库粘贴重叠音符保真', () => {
  it('片段库自身含重叠音符粘贴到空白处：两者均保留', () => {
    const pattern = makePattern({
      notes: [
        single(2, 3),
        { type: 'Single', beat: 2, lane: 3, flick: true },
      ],
    });
    const ops = clickOps(input({
      notes: [bpm(0, 120)],
      pos: { beat: 8, lane: 3 },
      pastePattern: { pattern, withBpm: false },
    }));
    const result = notesOnly(pastedNotes(ops));
    expect(result).toHaveLength(2);
    expect(result.some(n => (n as any).flick === true)).toBe(true);
    expect(result.some(n => !(n as any).flick)).toBe(true);
  });
});

describe('issue 304 · 粘贴 BPM 与时间轴风险 Toast 提示', () => {
  const toastOf = (ops: ReturnType<typeof clickOps>) => ops.find(o => o.t === 'toast');

  it('首条 BPM（时间原点）变负：空谱或贴在首条之前写入负 startBpm → firstBpmNegative (danger)', () => {
    const negPattern = makePattern({ bpmContext: { startBpm: -120, events: [] } });
    // ① 无 BPM 空谱写入负 startBpm（同时也是末条，按优先级只报首条）
    const emptyOps = clickOps(input({
      notes: [],
      pos: { beat: 4, lane: 2 },
      pastePattern: { pattern: negPattern, withBpm: true },
    }));
    expect(toastOf(emptyOps)).toEqual({
      t: 'toast', key: 'pasteToast.firstBpmNegative', tone: 'danger',
    });

    // ② 贴在首条正 BPM 之前，把时间原点压成负值
    const beforeFirstOps = clickOps(input({
      notes: [bpm(8, 120)],
      pos: { beat: 4, lane: 2 },
      pastePattern: { pattern: negPattern, withBpm: true },
    }));
    expect(toastOf(beforeFirstOps)).toEqual({
      t: 'toast', key: 'pasteToast.firstBpmNegative', tone: 'danger',
    });

    // ③ 旧谱首条原本已为负：在合法区间（t >= 0，如 beat 20）做不含 BPM 的无关粘贴，不重复报 firstBpmNegative
    const unrelatedOps = clickOps(input({
      notes: [bpm(0, -120), bpm(8, 120)],
      pos: { beat: 20, lane: 2 },
      pastePattern: { pattern: makePattern(), withBpm: false },
    }));
    expect(toastOf(unrelatedOps)).toBeUndefined();
  });

  it('末条 BPM 变负：粘贴后整谱以负 BPM 收尾 → trailingBpmNegative (danger)，已有负末条做无关粘贴不误报', () => {
    const negPattern = makePattern({ bpmContext: { startBpm: -120, events: [] } });
    // ① 原本末条正 BPM，粘贴后末条变负
    const ops = clickOps(input({
      notes: [bpm(0, 120)],
      pos: { beat: 8, lane: 2 },
      pastePattern: { pattern: negPattern, withBpm: true },
    }));
    expect(toastOf(ops)).toEqual({
      t: 'toast', key: 'pasteToast.trailingBpmNegative', tone: 'danger',
    });

    // ② 后方已有正 BPM 接住 → 不触发末条负 BPM
    const caughtOps = clickOps(input({
      notes: [bpm(0, 120), bpm(20, 120)],
      pos: { beat: 8, lane: 2 },
      pastePattern: { pattern: negPattern, withBpm: true },
    }));
    expect(toastOf(caughtOps)?.key).not.toBe('pasteToast.trailingBpmNegative');

    // ③ 原本已有末条负 BPM，做不含 BPM 的无关粘贴 → 不重复误报
    const unrelatedOps = clickOps(input({
      notes: [bpm(0, 120), bpm(10, -120)],
      pos: { beat: 4, lane: 2 },
      pastePattern: { pattern: makePattern(), withBpm: false },
    }));
    expect(toastOf(unrelatedOps)).toBeUndefined();

    // ④ 原本已有末条负 BPM，但本次在更后面新写了另一条负 BPM → 仍提示
    const newTailOps = clickOps(input({
      notes: [bpm(0, 120), bpm(10, -120)],
      pos: { beat: 12, lane: 2 },
      pastePattern: { pattern: makePattern({ bpmContext: { startBpm: -60, events: [] } }), withBpm: true },
    }));
    expect(toastOf(newTailOps)).toEqual({
      t: 'toast', key: 'pasteToast.trailingBpmNegative', tone: 'danger',
    });
  });

  it('部分音符落入时间原点之前（t < 0）→ notesBeforeOrigin (warn)，且末条负 BPM 优先级更高', () => {
    // ① 粘贴出去的尾部音符倒扣进 t < 0（后方有正 BPM 接住，避免命中末条负 BPM）
    const longNegPattern = makePattern({
      notes: [single(0, 1), single(4, 2)],
      bpmContext: { startBpm: -120, events: [] },
    });
    const pushedPastedOps = clickOps(input({
      notes: [bpm(0, 120), bpm(12, 120)],
      pos: { beat: 2, lane: 1 }, // t(2)=1s, t(6)=1 - 4*0.5 = -1s < 0
      pastePattern: { pattern: longNegPattern, withBpm: true },
    }));
    expect(toastOf(pushedPastedOps)).toEqual({
      t: 'toast', key: 'pasteToast.notesBeforeOrigin', tone: 'warn',
    });

    // ② 原谱面原本 t >= 0 的音符被本次粘贴倒扣进 t < 0
    const pushedExistingOps = clickOps(input({
      notes: [bpm(0, 120), single(8, 5), bpm(12, 120)],
      pos: { beat: 2, lane: 1 },
      pastePattern: {
        pattern: makePattern({ notes: [single(0, 1)], bpmContext: { startBpm: -60, events: [] } }),
        withBpm: true,
      },
    }));
    expect(toastOf(pushedExistingOps)).toEqual({
      t: 'toast', key: 'pasteToast.notesBeforeOrigin', tone: 'warn',
    });

    // ③ 滑条仅尾随不可见 hidden 结点落入 t < 0，可见结点均 t >= 0 → 不误报
    const hiddenTailSlide: ChartNote = {
      type: 'Slide',
      connections: [
        { beat: 0, lane: 1 },
        { beat: 2, lane: 2 },
        { beat: 6, lane: 3, hidden: true },
      ],
    };
    const hiddenOnlyOps = clickOps(input({
      notes: [bpm(0, 120), bpm(12, 120)],
      pos: { beat: 2, lane: 1 }, // beat 2 -> 1s, beat 4 -> 0s, hidden beat 8 -> -2s
      pastePattern: {
        pattern: makePattern({ notes: [hiddenTailSlide], bpmContext: { startBpm: -120, events: [] } }),
        withBpm: true,
      },
    }));
    expect(toastOf(hiddenOnlyOps)).toBeUndefined();

    // ④ 已有 t < 0 旧音符时在别处做不含 BPM 的无关粘贴 → 不误报
    const oldPreOriginOps = clickOps(input({
      notes: [bpm(0, 120), single(-2, 0)],
      pos: { beat: 4, lane: 2 },
      pastePattern: { pattern: makePattern(), withBpm: false },
    }));
    expect(toastOf(oldPreOriginOps)).toBeUndefined();

    // ⑤ 优先级：同时触发末条负 BPM 与落入 t < 0 → 仅报 trailingBpmNegative (danger)
    const priorityOps = clickOps(input({
      notes: [bpm(0, 120)],
      pos: { beat: 2, lane: 1 },
      pastePattern: { pattern: longNegPattern, withBpm: true },
    }));
    expect(toastOf(priorityOps)).toEqual({
      t: 'toast', key: 'pasteToast.trailingBpmNegative', tone: 'danger',
    });
  });

  it('后续音符时间轴偏移：含 BPM 改写后续保留音符（含 subBeat / 折返恢复）→ timelineShifted (warn)', () => {
    // ① 正 BPM 变速贴在既有音符前
    const speedUpPattern = makePattern({
      notes: [single(0, 1)],
      bpmContext: { startBpm: 180, events: [] },
    });
    const speedUpOps = clickOps(input({
      notes: [bpm(0, 120), single(16, 4)],
      pos: { beat: 4, lane: 1 },
      pastePattern: { pattern: speedUpPattern, withBpm: true },
    }));
    expect(toastOf(speedUpOps)).toEqual({
      t: 'toast', key: 'pasteToast.timelineShifted', tone: 'warn',
    });

    // ② 负 BPM 折返再恢复（120 -> -120 -> 120）：虽然后段恢复 120，但总时间被倒扣、后续音符前移
    const foldPattern = makePattern({
      notes: [single(0, 1), single(2, 2)],
      bpmContext: {
        startBpm: 120,
        events: [{ deltaBeat: 1, bpm: -120 }, { deltaBeat: 2, bpm: 120 }],
      },
    });
    const foldOps = clickOps(input({
      notes: [bpm(0, 120), single(16, 4)],
      pos: { beat: 4, lane: 1 },
      pastePattern: { pattern: foldPattern, withBpm: true },
    }));
    expect(toastOf(foldOps)).toEqual({
      t: 'toast', key: 'pasteToast.timelineShifted', tone: 'warn',
    });

    // ③ 带 subBeat 音符在落点同一整数拍之后（trueBeat = 4.5 > 4）
    const subBeatTarget: ChartNote[] = [
      bpm(0, 120),
      { type: 'Single', beat: 4, subBeat: 2, lane: 5 },
    ];
    const subBeatOps = clickOps(input({
      notes: subBeatTarget,
      pos: { beat: 4, lane: 1 },
      beatDisplay: 4,
      pastePattern: { pattern: speedUpPattern, withBpm: true },
    }));
    expect(toastOf(subBeatOps)).toEqual({
      t: 'toast', key: 'pasteToast.timelineShifted', tone: 'warn',
    });

    // ④ 负向护栏：不含 BPM / 同速不写线 / 仅在锚点或之前有音符 / 唯一后方音符被覆盖 / 只有 System → 不触发
    expect(toastOf(clickOps(input({
      notes: [bpm(0, 120), single(16, 4)],
      pos: { beat: 4, lane: 1 },
      pastePattern: { pattern: foldPattern, withBpm: false },
    })))).toBeUndefined();

    expect(toastOf(clickOps(input({
      notes: [bpm(0, 120), single(16, 4)],
      pos: { beat: 4, lane: 1 },
      pastePattern: { pattern: makePattern({ notes: [single(0, 1)] }), withBpm: true },
    })))).toBeUndefined();

    expect(toastOf(clickOps(input({
      notes: [bpm(0, 120), single(4, 5), { type: 'System', beat: 16, data: 'cmd_fever_start.wav' }],
      pos: { beat: 4, lane: 1 },
      pastePattern: { pattern: speedUpPattern, withBpm: true },
    })))).toBeUndefined();

    // 原后方单键被本次粘贴同位覆盖，无其他保留后方音符 → 不触发
    expect(toastOf(clickOps(input({
      notes: [bpm(0, 120), single(4, 1)],
      pos: { beat: 4, lane: 1 },
      pastePattern: { pattern: speedUpPattern, withBpm: true },
    })))).toBeUndefined();

    // ⑤ 优先级：同时导致既有音符落入 t < 0 与更后方音符偏移 → 只报 notesBeforeOrigin
    const bothOps = clickOps(input({
      notes: [bpm(0, 120), single(6, 4), bpm(8, 120), single(16, 5)],
      pos: { beat: 2, lane: 1 }, // t(2)=1s; 2:-120 => t(6)=-1s < 0; 8:120 => t(16)>0 但已偏移
      pastePattern: {
        pattern: makePattern({ notes: [single(0, 1)], bpmContext: { startBpm: -120, events: [] } }),
        withBpm: true,
      },
    }));
    expect(toastOf(bothOps)).toEqual({
      t: 'toast', key: 'pasteToast.notesBeforeOrigin', tone: 'warn',
    });
  });

  it('同拍同值 BPM 原位覆盖不误报负首条/负末条；SP 滑条仅内部 hidden 结点落入 t < 0 不误报', () => {
    // ① 已有末条负 BPM 且片段在同拍写出完全相同的负 BPM，时间轴零变化 → 不误报
    const sameTailPattern = makePattern({
      notes: [single(0, 1), single(4, 2)],
      bpmContext: { startBpm: 120, events: [{ deltaBeat: 4, bpm: -120 }] },
    });
    const sameTailOps = clickOps(input({
      notes: [bpm(0, 120), bpm(8, -120)],
      pos: { beat: 4, lane: 1 }, // deltaBeat=4 刚好落在 beat 8，以相同 -120 覆盖原 bpm(8, -120)
      pastePattern: { pattern: sameTailPattern, withBpm: true },
    }));
    expect(toastOf(sameTailOps)).toBeUndefined();

    // ② 已有负首条且片段同拍同值覆盖首条 → 不误报
    const sameFirstPattern = makePattern({
      notes: [single(0, 1)],
      bpmContext: { startBpm: -120, events: [] },
    });
    const sameFirstOps = clickOps(input({
      notes: [bpm(4, -120), bpm(8, 120)],
      pos: { beat: 4, lane: 1 },
      pastePattern: { pattern: sameFirstPattern, withBpm: true },
    }));
    expect(toastOf(sameFirstOps)).toBeUndefined();

    // ③ 滑条两个可见端点 t >= 0，仅中间过渡 hidden 采样点在倒流谷底掉到 t < 0 → 不误报 notesBeforeOrigin
    const dipSlide: ChartNote = {
      type: 'Slide',
      connections: [
        { beat: 0, lane: 1 },
        { beat: 3, lane: 2, hidden: true },
        { beat: 10, lane: 3 },
      ],
    };
    // beat 2(t=1s): -120 -> hidden beat 5(t=-0.5s < 0) -> beat 6(t=-1s): +120 -> beat 12(t=2s >= 0)
    const spDipPattern = makePattern({
      notes: [dipSlide],
      bpmContext: {
        startBpm: -120,
        events: [{ deltaBeat: 4, bpm: 120 }],
      },
    });
    const spDipOps = clickOps(input({
      notes: [bpm(0, 120), bpm(20, 120)],
      pos: { beat: 2, lane: 1 },
      pastePattern: { pattern: spDipPattern, withBpm: true },
    }));
    expect(toastOf(spDipOps)).toBeUndefined();
  });
});

describe('issue 305 · 片段粘贴带负 BPM 时的落子后秒域边界', () => {
  const toastOf = (ops: ReturnType<typeof clickOps>) => ops.find(o => o.t === 'toast');

  it('先正后负再正的倒流片段贴在中后段：拍数超旧 chartEndBeat 但全在总时长内 → 含 BPM 成功、不含 BPM 被拒', () => {
    // 10s @ 120 BPM → chartEndBeat = 20；片段跨度 8 拍，含 BPM 净耗时 = +2 - 4 + 1 = -1s
    const backflowPattern = makePattern({
      notes: [single(0, 1), single(4, 2), single(8, 3)],
      bpmContext: {
        startBpm: 120,
        events: [{ deltaBeat: 2, bpm: -120 }, { deltaBeat: 6, bpm: 120 }],
      },
    });
    // 贴在 beat 16 (8s)：含 BPM 后各拍时间 = 8s / 9s / 8s / 7s <= 10s → 成功
    const withBpmOps = clickOps(input({
      notes: [bpm(0, 120)],
      pos: { beat: 16, lane: 1 },
      chartEndBeat: 20,
      chartLengthSeconds: 10,
      pastePattern: { pattern: backflowPattern, withBpm: true },
    }));
    expect(pastedNotes(withBpmOps)).not.toBeNull();
    expect(toastOf(withBpmOps)).toBeUndefined();

    // 不含 BPM 时按 120 BPM 走满 8 拍 → beat 24 = 12s > 10s → 拒绝并弹 pastEnd
    const plainOps = clickOps(input({
      notes: [bpm(0, 120)],
      pos: { beat: 16, lane: 1 },
      chartEndBeat: 20,
      chartLengthSeconds: 10,
      pastePattern: { pattern: backflowPattern, withBpm: false },
    }));
    expect(pastedNotes(plainOps)).toBeNull();
    expect(toastOf(plainOps)).toEqual({ t: 'toast', key: 'pasteToast.pastEnd', tone: 'warn' });
  });

  it('末条负 BPM 片段贴在总时长内 → 放行并继续弹出 trailingBpmNegative；落入 t < 0 → 放行并弹 notesBeforeOrigin', () => {
    const negTail = makePattern({
      notes: [single(0, 1), single(4, 2)],
      bpmContext: { startBpm: -120, events: [] },
    });
    // beat 18 (9s) -> beat 22 (7s <= 10s)：放行 + trailingBpmNegative
    const tailOps = clickOps(input({
      notes: [bpm(0, 120)],
      pos: { beat: 18, lane: 1 },
      chartEndBeat: 20,
      chartLengthSeconds: 10,
      pastePattern: { pattern: negTail, withBpm: true },
    }));
    expect(pastedNotes(tailOps)).not.toBeNull();
    expect(toastOf(tailOps)).toEqual({ t: 'toast', key: 'pasteToast.trailingBpmNegative', tone: 'danger' });

    // beat 2 (1s) 写入 -120 延到 beat 6 (-1s < 0)：放行 + notesBeforeOrigin
    const originPattern = makePattern({
      notes: [single(0, 1), single(4, 2)],
      bpmContext: { startBpm: -120, events: [{ deltaBeat: 4, bpm: 120 }] },
    });
    const beforeOriginOps = clickOps(input({
      notes: [bpm(0, 120)],
      pos: { beat: 2, lane: 1 },
      chartEndBeat: 20,
      chartLengthSeconds: 10,
      pastePattern: { pattern: originPattern, withBpm: true },
    }));
    expect(pastedNotes(beforeOriginOps)).not.toBeNull();
    expect(toastOf(beforeOriginOps)).toEqual({ t: 'toast', key: 'pasteToast.notesBeforeOrigin', tone: 'warn' });
  });

  it('既有音符被新 BPM 推过 END 线 → 拒绝并弹 pastEnd', () => {
    const notes = [bpm(0, 120), single(18, 4)]; // single@18 = 9s <= 10s
    const slowPattern = makePattern({
      notes: [single(0, 1)],
      bpmContext: { startBpm: 60, events: [] }, // beat 4(2s) 改 60 BPM → single@18 = 2s + 14s = 16s > 10s
    });
    const ops = clickOps(input({
      notes,
      pos: { beat: 4, lane: 1 },
      chartEndBeat: 20,
      chartLengthSeconds: 10,
      pastePattern: { pattern: slowPattern, withBpm: true },
    }));
    expect(pastedNotes(ops)).toBeNull();
    expect(toastOf(ops)).toEqual({ t: 'toast', key: 'pasteToast.pastEnd', tone: 'warn' });
  });

  it('中间折返峰值或两点直滑条跨段带体峰值冲出总时长 → 拒绝并弹 pastEnd', () => {
    // beat 18 (9s): +2 拍@120 到 20 (10s) -> +2 拍@120 到 22 (11s > 10s) -> -6 拍@-120 到 28 (8s) -> +2 拍@120 到 30 (9s)
    const spanPeakSlide: ChartNote = {
      type: 'Slide',
      connections: [
        { beat: 0, lane: 1 },
        { beat: 12, lane: 3 },
      ],
    };
    const peakPattern = makePattern({
      notes: [spanPeakSlide],
      bpmContext: {
        startBpm: 120,
        events: [{ deltaBeat: 4, bpm: -120 }, { deltaBeat: 10, bpm: 120 }],
      },
    });
    const ops = clickOps(input({
      notes: [bpm(0, 120)],
      pos: { beat: 18, lane: 1 },
      chartEndBeat: 20,
      chartLengthSeconds: 10,
      pastePattern: { pattern: peakPattern, withBpm: true },
    }));
    expect(pastedNotes(ops)).toBeNull();
    expect(toastOf(ops)).toEqual({ t: 'toast', key: 'pasteToast.pastEnd', tone: 'warn' });
  });

  it('高 BPM 变快片段放行、低 BPM 变慢片段拒绝；存量越界在未恶化/不含 BPM 时放行不死锁', () => {
    // ① 240 BPM 占 6 拍 = 1.5s，贴在 beat 16 (8s) → 9.5s <= 10s（拍数 22 > 旧 chartEndBeat 20）→ 成功
    const fastPattern = makePattern({
      notes: [single(0, 1), single(6, 2)],
      bpmContext: { startBpm: 240, events: [] },
    });
    const fastOps = clickOps(input({
      notes: [bpm(0, 120)],
      pos: { beat: 16, lane: 1 },
      chartEndBeat: 20,
      chartLengthSeconds: 10,
      pastePattern: { pattern: fastPattern, withBpm: true },
    }));
    expect(pastedNotes(fastOps)).not.toBeNull();

    // ② 60 BPM 占 3 拍 = 3s，贴在 beat 16 (8s) → 11s > 10s（拍数 19 <= 旧 chartEndBeat 20）→ 拒绝
    const slowPattern = makePattern({
      notes: [single(0, 1), single(3, 2)],
      bpmContext: { startBpm: 60, events: [] },
    });
    const slowOps = clickOps(input({
      notes: [bpm(0, 120)],
      pos: { beat: 16, lane: 1 },
      chartEndBeat: 20,
      chartLengthSeconds: 10,
      pastePattern: { pattern: slowPattern, withBpm: true },
    }));
    expect(pastedNotes(slowOps)).toBeNull();
    expect(toastOf(slowOps)).toEqual({ t: 'toast', key: 'pasteToast.pastEnd', tone: 'warn' });

    // ③ 存量已越界（single@24 = 12s > 10s）：不含 BPM 或加速缩小越界 → 放行不死锁
    const preOverflow = [bpm(0, 120), single(24, 5)];
    const plainOk = clickOps(input({
      notes: preOverflow,
      pos: { beat: 4, lane: 1 },
      chartEndBeat: 20,
      chartLengthSeconds: 10,
      pastePattern: { pattern: slowPattern, withBpm: false },
    }));
    expect(pastedNotes(plainOk)).not.toBeNull();

    const pullInOk = clickOps(input({
      notes: preOverflow,
      pos: { beat: 4, lane: 1 },
      chartEndBeat: 20,
      chartLengthSeconds: 10,
      pastePattern: { pattern: makePattern({ notes: [single(0, 1)], bpmContext: { startBpm: 240, events: [] } }), withBpm: true },
    }));
    expect(pastedNotes(pullInOk)).not.toBeNull();
  });
});
