// ADR-0008 §2 统一交互语义矩阵 + §3 执行键语义 的逐行锁表（矩阵唯一事实源 = ToolActionMatrix.ts）。
// ⚠ 任何一行改动必须先修订 docs/adr/0008-工具交互机制.md，再同步本表（ADR-0008 §8 收口约定）。
import { describe, it, expect } from 'vitest';
import { DEFAULT_CURVE_CONFIG } from '@/src/chart/editing/CurveTool';
import type { ChartNote, SelectionItem, SlideNote } from '@/src/chart/types';
import {
  pointerClickSelection, clickOps, boxSelectOps, execSlideOps, execBpmOps, actionOnItemOps,
  actionOnTargetsOps, resolveActionTargets, execMirrorOps,
  execDeleteOps, execCopyOps, execCutOps,
  type ClickInput, type SnapPos, type SlidePoint, type MatrixTool,
} from '@/src/chart/editing/ToolActionMatrix';

const single = (beat: number, lane: number): ChartNote =>
  ({ type: 'Single', beat, lane, subBeat: 0 } as ChartNote);
const bpm = (beat: number, v: number): ChartNote => ({ type: 'BPM', beat, bpm: v } as ChartNote);
const slide = (...flat: number[]): ChartNote => {
  const connections = [];
  for (let i = 0; i < flat.length; i += 2) connections.push({ beat: flat[i], lane: flat[i + 1], subBeat: 0 });
  return { type: 'Slide', connections } as ChartNote;
};
const noteSel = (...idxs: number[]): SelectionItem[] => idxs.map(i => ({ kind: 'note' as const, noteIndex: i }));
const sp = (beat: number, lane: number): SnapPos => ({ beat, lane });
const pt = (beat: number, lane: number): SlidePoint => ({ beat, lane, subBeat: 0 });

/** §2 单击矩阵输入基底（各行只覆盖需要的字段） */
const input = (patch: Partial<ClickInput>): ClickInput => ({
  tool: 'single', notes: [], hit: null, pos: null,
  slideBuffer: null, lastBpm: 120, clipboard: [],
  // 默认"无末端限制"，需要校验末端的用例（issue 73）自行覆盖
  chartEndBeat: 1e9, beatDisplay: 4,
  // issue 88：默认空选区（命中在选区外 = 只作用被点那一个）；整片用例自行覆盖
  selectedItems: [],
  ...patch,
});

// ══════════════════ §2 指针行·单击（pointerClickSelection）══════════════════
describe('§2 指针行·单击', () => {
  it('音符 = 替换选区；空白 = 清空选区', () => {
    const cur = noteSel(0);
    expect(pointerClickSelection(cur, noteSel(1)[0], false, false)).toEqual(noteSel(1));
    expect(pointerClickSelection(cur, null, false, false)).toEqual([]);
  });
  it('Shift+音符 = 未选则加选、已选则去选', () => {
    expect(pointerClickSelection(noteSel(0), noteSel(1)[0], true, false)).toEqual(noteSel(0, 1));
    expect(pointerClickSelection(noteSel(0, 1), noteSel(1)[0], true, false)).toEqual(noteSel(0));
  });
  it('Shift+空白 = 不动选区（返回原数组）', () => {
    const cur = noteSel(0);
    expect(pointerClickSelection(cur, null, true, false)).toBe(cur);
  });
  it('Ctrl+音符 = 选中整条（目标升格为 {kind:\'note\'}）', () => {
    const node: SelectionItem = { kind: 'slideNode', noteIndex: 2, connIndex: 1 };
    expect(pointerClickSelection([], node, false, true)).toEqual(noteSel(2));
  });
  it('Ctrl+Shift 加选整条：清同条子部分后加入（ADR-0001 §6.1 互斥）', () => {
    const cur: SelectionItem[] = [{ kind: 'slideNode', noteIndex: 2, connIndex: 0 }, noteSel(0)[0]];
    const node: SelectionItem = { kind: 'slideNode', noteIndex: 2, connIndex: 1 };
    expect(pointerClickSelection(cur, node, true, true)).toEqual([noteSel(0)[0], noteSel(2)[0]]);
  });
  it('Ctrl+Shift 已选整条 → 去选', () => {
    const cur = noteSel(2);
    expect(pointerClickSelection(cur, cur[0], true, true)).toEqual([]);
  });
});

// ══════════════════ §2 单击矩阵·键型工具行 ══════════════════
describe('§2 键型工具单击（single/flick/skill/l/r）', () => {
  const notes: ChartNote[] = [single(1, 1), bpm(2, 120)];
  it('空白放置 = 追加（pos 合法即放置，不看 hit）+ 清选区（§2 原则 6）', () => {
    const ops = clickOps(input({ tool: 'single', notes, pos: sp(4, 3) }));
    expect(ops).toHaveLength(2);
    expect(ops[0].t).toBe('setNotes');
    expect((ops[0] as any).notes.length).toBe(3);
    expect(ops[1]).toEqual({ t: 'setSelection', items: [] });
  });
  it('音符上点击与空白点击同格（hit 列不参与键型行）', () => {
    const a = clickOps(input({ tool: 'flick', notes, pos: sp(4, 3), hit: noteSel(0)[0] }));
    const b = clickOps(input({ tool: 'flick', notes, pos: sp(4, 3), hit: null }));
    expect(a).toEqual(b);
  });
  it('非法位置（pos=null：轨道外/谱面末端外）→ 动作无事发生，但取消选中（§2 原则 6）', () => {
    expect(clickOps(input({ tool: 'single', notes, pos: null, hit: noteSel(0)[0] })))
      .toEqual([{ t: 'setSelection', items: [] }]);
  });
  it('替换规则内部处置（ADR-0001 表在 NoteReplacementRules 锁）：同位单键再放单键 → setNotes', () => {
    const ops = clickOps(input({ tool: 'single', notes, pos: sp(1, 1) }));
    expect(ops[0]?.t).toBe('setNotes');
  });
  // issue 63：下界由 `snapChartPos`（时间原点）裁决；矩阵只消费已判合法的 pos，
  // 不得自己再加 `beat >= 0` 假定 —— 负拍落点（≥ startBeat）照常放置。
  it('pos 为负拍（时间 ≥ 0）照常放置，矩阵不另做 beat ≥ 0 判定', () => {
    const ops = clickOps(input({ tool: 'single', notes, pos: sp(-2, 3) }));
    expect(ops[0]?.t).toBe('setNotes');
    expect((ops[0] as { notes: ChartNote[] }).notes.at(-1)).toMatchObject({ type: 'Single', beat: -2, lane: 3 });
  });
});

// ══════════════════ §2 单击矩阵·BPM 行（含 §5 放置语义）══════════════════
describe('§2 BPM 工具单击', () => {
  it('空白新放置 = 追加 lastBpm + 打开就地编辑（默认值沿用上次所设值）+ 清选区', () => {
    const ops = clickOps(input({ tool: 'bpm', pos: sp(4, 0), lastBpm: 150 }));
    expect(ops).toEqual([
      { t: 'setNotes', notes: [bpm(4, 150)] },
      { t: 'openBpmEditor', beat: 4, value: '150' },
      { t: 'setSelection', items: [] },
    ]);
  });
  it('同拍已有 BPM 且值不同 → 字面覆盖为 lastBpm 再开编辑（ADR-0008 §5 定案）', () => {
    const ops = clickOps(input({ tool: 'bpm', notes: [bpm(4, 120)], pos: sp(4, 0), lastBpm: 150 }));
    expect(ops).toEqual([
      { t: 'setNotes', notes: [bpm(4, 150)] },
      { t: 'openBpmEditor', beat: 4, value: '150' },
      { t: 'setSelection', items: [] },
    ]);
  });
  it('同拍值相同 → 不写 notes（免空快照），只开编辑（仍清选区）', () => {
    const ops = clickOps(input({ tool: 'bpm', notes: [bpm(4, 150)], pos: sp(4, 0), lastBpm: 150 }));
    expect(ops).toEqual([
      { t: 'openBpmEditor', beat: 4, value: '150' },
      { t: 'setSelection', items: [] },
    ]);
  });
  it('非法位置 → 动作无事发生，但取消选中（§2 原则 6）', () => {
    expect(clickOps(input({ tool: 'bpm', pos: null }))).toEqual([{ t: 'setSelection', items: [] }]);
  });

  // issue 143：lastBpm 是**数值**（可带小数），就地编辑框的初值不得被 `String()` 之外的东西改写
  it('issue 143：lastBpm = 128.5 → 落 128.5 且编辑框初值为 "128.5"（不截断）', () => {
    const ops = clickOps(input({ tool: 'bpm', pos: sp(4, 0), lastBpm: 128.5 }));
    expect(ops).toEqual([
      { t: 'setNotes', notes: [bpm(4, 128.5)] },
      { t: 'openBpmEditor', beat: 4, value: '128.5' },
      { t: 'setSelection', items: [] },
    ]);
  });

  // issue 56 Q14=A（issue 59 落地）：点击**已有** BPM 线 = 无效果；删除 / 音符代码 是两个例外
  it('点击已有 BPM 线 = 无效果（动作不生效，但按 §2 原则 6 清选区）', () => {
    const notes: ChartNote[] = [bpm(4, 120)];
    expect(clickOps(input({ tool: 'bpm', notes, hit: noteSel(0)[0], pos: sp(4, 0), lastBpm: 150 })))
      .toEqual([{ t: 'setSelection', items: [] }]);
  });
  it('删除工具单击已有 BPM 线 = 删除该线（issue 59 定案例外；issue 62：删最后一条 → 重置默认 BPM）', () => {
    const notes: ChartNote[] = [bpm(4, 120), single(1, 1)];
    expect(clickOps(input({ tool: 'delete', notes, hit: noteSel(0)[0], pos: sp(4, 0) })))
      .toEqual([
        { t: 'setNotes', notes: [bpm(0, 120), single(1, 1)] },
        { t: 'setSelection', items: [] },
      ]);
  });
  it('镜像工具单击已有 BPM 线 = 不生效（无效果 + 清选区）', () => {
    const notes: ChartNote[] = [bpm(4, 120)];
    expect(clickOps(input({ tool: 'mirror', notes, hit: noteSel(0)[0], pos: sp(4, 0) })))
      .toEqual([{ t: 'setSelection', items: [] }]);
  });
  it('issue 256：复制/剪切单击已有 BPM 线 = 镜像档（无效果 + 清选区，不写剪贴板）', () => {
    const notes: ChartNote[] = [bpm(4, 120)];
    for (const tool of ['copy', 'cut'] as const) {
      expect(clickOps(input({ tool, notes, hit: noteSel(0)[0], pos: sp(4, 0) })))
        .toEqual([{ t: 'setSelection', items: [] }]);
    }
  });
  it('键型工具单击已有 BPM 线 = 照常按栅格位放置（BPM 不拦放置）', () => {
    // BPM 线的可交互点在 lane 0，点线右段时命中仍是它、但栅格位在 lane 3 → 照常放置单键
    const notes: ChartNote[] = [bpm(4, 120)];
    const ops = clickOps(input({ tool: 'single', notes, hit: noteSel(0)[0], pos: sp(4, 3) }));
    expect(ops[0]?.t).toBe('setNotes');
    expect(ops[1]).toEqual({ t: 'setSelection', items: [] });
  });

  it('Slide / 粘贴两行同样不受 BPM 线影响（放置类工具一律放行）', () => {
    const notes: ChartNote[] = [bpm(4, 120)];
    const hit = noteSel(0)[0];
    // Slide：挂临时端点（放置类语义），不被 BPM 拦
    expect(clickOps(input({ tool: 'slide', notes, hit, pos: sp(4, 3) })))
      .toEqual([{ t: 'setSlideBuffer', point: pt(4, 3) }, { t: 'setSelection', items: [] }]);
    // 粘贴：按落点粘贴，不被 BPM 拦
    const clip = [single(0, 0)];
    const pasteOps = clickOps(input({ tool: 'paste', notes, hit, pos: sp(4, 3), clipboard: clip }));
    expect(pasteOps[0]?.t).toBe('setNotes');
  });
});

// ══════════════════ §2 单击矩阵·Slide 行（§4 两击直放）══════════════════
describe('§2 Slide 工具单击（两击直放）', () => {
  it('第一次合法点击 = 挂临时端点（subBeat 归 0）+ 清选区（原则 6 扩订）', () => {
    expect(clickOps(input({ tool: 'slide', pos: sp(2, 1) })))
      .toEqual([{ t: 'setSlideBuffer', point: pt(2, 1) }, { t: 'setSelection', items: [] }]);
  });
  it('第二次合法点击 = 成条（按拍排序）+ 清锚点 + 清选区（§2 原则 6）', () => {
    const ops = clickOps(input({ tool: 'slide', pos: sp(1, 1), slideBuffer: pt(3, 2) }));
    expect(ops).toEqual([
      { t: 'setNotes', notes: [slide(1, 1, 3, 2)] },
      { t: 'setSlideBuffer', point: null },
      { t: 'setSelection', items: [] },
    ]);
  });
  it('挂锚点 / 取消锚点（都不改谱面）→ 同样清选区（原则 6 扩订：不按"是否改谱面"做双轨判定）', () => {
    expect(clickOps(input({ tool: 'slide', pos: sp(2, 1) })))
      .toEqual([{ t: 'setSlideBuffer', point: pt(2, 1) }, { t: 'setSelection', items: [] }]);
    expect(clickOps(input({ tool: 'slide', pos: sp(3, 5), slideBuffer: pt(3, 2) })))
      .toEqual([{ t: 'setSlideBuffer', point: null }, { t: 'setSelection', items: [] }]);
  });
  it('第二次点击与锚点同拍同半拍 = 取消（bug 32 语义；只看拍位不看轨道）+ 清选区', () => {
    expect(clickOps(input({ tool: 'slide', pos: sp(3, 5), slideBuffer: pt(3, 2) })))
      .toEqual([{ t: 'setSlideBuffer', point: null }, { t: 'setSelection', items: [] }]);
  });
  it('ADR-0001 §2 禁止横向（仅两击直放）：同拍不同轨 = 不成条 + 清缓冲', () => {
    // 与上一测同一分支，两层语义共用：横向段在此被拦（框选组合路径可产出同拍横向段，不受此限）
    const ops = clickOps(input({ tool: 'slide', pos: sp(4, 6), slideBuffer: pt(4, 0) }));
    expect(ops.map(o => o.t)).toEqual(['setSlideBuffer', 'setSelection']);
    expect((ops[0] as any).point).toBeNull();
    expect((ops[0] as any).notes).toBeUndefined();
  });
  it('端点与既有滑条端点重合 → 走 ADR-0001 §3 合并', () => {
    const ops = clickOps(input({
      tool: 'slide', notes: [slide(1, 1, 2, 2)], pos: sp(3, 3), slideBuffer: pt(2, 2),
    }));
    expect(ops).toHaveLength(3);
    const merged = (ops[0] as any).notes.find(n => n.type === 'Slide') as SlideNote;
    expect(merged.connections.length).toBe(3);
    expect(ops[1]).toEqual({ t: 'setSlideBuffer', point: null });
    expect(ops[2]).toEqual({ t: 'setSelection', items: [] });
  });
  it('轨道外点击 = 取消锚点 + 清选区；无锚点时只清选区', () => {
    expect(clickOps(input({ tool: 'slide', pos: null, slideBuffer: pt(2, 1) })))
      .toEqual([{ t: 'setSlideBuffer', point: null }, { t: 'setSelection', items: [] }]);
    expect(clickOps(input({ tool: 'slide', pos: null, slideBuffer: null })))
      .toEqual([{ t: 'setSelection', items: [] }]);
  });
});

// ══════════════════ §2 单击矩阵·粘贴行（Ctrl+V 同语义）══════════════════
describe('§2 paste 工具单击', () => {
  const clipboard = [single(0, 0), single(0.5, 1)];
  it('位置化放置：setNotes + 选区 = 粘贴产物（音符/空白两列同格）', () => {
    const ops = clickOps(input({ tool: 'paste', notes: [bpm(0, 120)], pos: sp(4, 3), clipboard }));
    expect(ops).toHaveLength(2);
    const setN = ops.find(o => o.t === 'setNotes') as any;
    expect(setN.notes.length).toBe(3);
    expect(ops[1]).toEqual({
      t: 'setSelection',
      items: [{ kind: 'note', noteIndex: 1 }, { kind: 'note', noteIndex: 2 }],
    });
  });
  it('剪贴板空 / 轨道外 → 不粘贴，但取消选中（§2 原则 6）', () => {
    expect(clickOps(input({ tool: 'paste', pos: sp(4, 3), clipboard: [] })))
      .toEqual([{ t: 'setSelection', items: [] }]);
    expect(clickOps(input({ tool: 'paste', pos: null, clipboard })))
      .toEqual([{ t: 'setSelection', items: [] }]);
  });
  // issue 73：粘贴与放置/执行键同口径 —— 整组越出谱面末端 = 拒绝整组（想放下请先延长谱面长度）
  it('issue 73：整组越出谱面末端 → 拒绝整组（只清选区，不写谱面）', () => {
    const notes: ChartNote[] = [bpm(0, 120)];
    const group = [single(0, 0), single(1, 1)]; // 组高 1 拍
    const base = { tool: 'paste' as const, notes, clipboard: group, chartEndBeat: 10, beatDisplay: 4 };
    // ① 组尾恰好 = 末端 → 正常粘贴
    const ok = clickOps(input({ ...base, pos: sp(9, 1) }));
    expect(ok[0]?.t).toBe('setNotes');
    // ② 锚点在界内、组尾越界 → 拒绝（清选区 + 提示超出谱面长度）
    const bad = clickOps(input({ ...base, pos: sp(9.5, 1) })); // 组尾 10.5 > 10
    expect(bad).toEqual([
      { t: 'setSelection', items: [] },
      { t: 'toast', key: 'pasteToast.pastEnd', tone: 'warn' },
    ]);
  });

  it('issue 305：传入 chartLengthSeconds 时按落子后秒域校验 past-end', () => {
    const notes: ChartNote[] = [bpm(0, 120)];
    // 10s @ 120 BPM → 旧 chartEndBeat = 20；在 beat 16 (8s) 贴入总跨度 6 拍但净时长 0s 的先正后负再正组
    const folded = [single(0, 0), bpm(2, -120), bpm(5, 120), single(6, 1)];
    const ok = clickOps(input({
      tool: 'paste',
      notes,
      clipboard: folded,
      pos: sp(16, 1),
      chartEndBeat: 20,
      chartLengthSeconds: 10,
      beatDisplay: 4,
    }));
    expect(ok.some(o => o.t === 'setNotes')).toBe(true);

    // 同一位置若中间峰值冲出 10s（beat 16 + 5 拍@120 = 10.5s > 10s），尽管末尾折回 → 拒绝并弹 pastEnd
    const peakOverflow = [single(0, 0), bpm(5, -120), bpm(8, 120), single(9, 1)];
    const bad = clickOps(input({
      tool: 'paste',
      notes,
      clipboard: peakOverflow,
      pos: sp(16, 1),
      chartEndBeat: 20,
      chartLengthSeconds: 10,
      beatDisplay: 4,
    }));
    expect(bad).toEqual([
      { t: 'setSelection', items: [] },
      { t: 'toast', key: 'pasteToast.pastEnd', tone: 'warn' },
    ]);
  });
});

// ══════════════════ §2 单击矩阵·动作工具行（T/Q，Model A）══════════════════
describe('§2 delete/mirror 单击', () => {
  const notes: ChartNote[] = [single(1, 1), single(2, 2)];
  const hit = noteSel(0)[0];
  it('delete：删除 + 清选区', () => {
    const ops = clickOps(input({ tool: 'delete', notes, hit }));
    expect(ops).toEqual([
      { t: 'setNotes', notes: [single(2, 2)] },
      { t: 'setSelection', items: [] },
    ]);
  });
  it('mirror：选中 + 立即执行（lane 镜像 6−lane）', () => {
    const ops = clickOps(input({ tool: 'mirror', notes, hit }));
    expect(ops[0]).toEqual({ t: 'setSelection', items: [hit] });
    expect((ops[1] as any).notes[0].lane).toBe(5);
  });
  it('issue 83：轨道内空白 / 轨道外（无命中）**一律清选区**（旧口径：只有落点非法才清）', () => {
    for (const tool of ['delete', 'mirror', 'copy', 'cut'] as const) {
      expect(clickOps(input({ tool, notes, hit: null, pos: sp(4, 3) })))
        .toEqual([{ t: 'setSelection', items: [] }]);
      expect(clickOps(input({ tool, notes, hit: null, pos: null })))
        .toEqual([{ t: 'setSelection', items: [] }]);
    }
  });
  it('执行只看命中不看位置（pos=null 也照常执行）', () => {
    expect(clickOps(input({ tool: 'delete', notes, hit, pos: null }))).not.toEqual([]);
  });
});

// ══════════════════ issue 88：命中 ∈ 选区 → 动作作用于整片选区 ══════════════════
// 用户 2026-09-11：框选一堆音符后切到其它工具（切工具本身不清选区，issue 83），
// 新工具点中**选区内**的音符时，动作应作用于**整片**；点**选区外**音符仍是"清旧选区 + 只作用被点那一个"。
// 这是 §2 原则 6「非指针态单击 = 清选区」的新例外：这一击被选区消费 → 不清（清不清由动作自身决定）。
describe('issue 88 命中 ∈ 选区 → 整片执行', () => {
  it('resolveActionTargets：命中 ∈ 选区取整片；否则只取命中；无命中取空', () => {
    expect(resolveActionTargets(noteSel(1)[0], noteSel(0, 1, 2))).toEqual(noteSel(0, 1, 2));
    expect(resolveActionTargets(noteSel(2)[0], noteSel(0, 1))).toEqual(noteSel(2));
    expect(resolveActionTargets(null, noteSel(0))).toEqual([]);
  });

  it('delete：命中 ∈ 选区 → 整片删除 + 清选区', () => {
    const notes: ChartNote[] = [single(1, 1), single(2, 2), single(3, 3)];
    expect(clickOps(input({ tool: 'delete', notes, hit: noteSel(0)[0], selectedItems: noteSel(0, 1) })))
      .toEqual([
        { t: 'setNotes', notes: [single(3, 3)] },
        { t: 'setSelection', items: [] },
      ]);
  });

  it('mirror：命中 ∈ 选区 → 整片镜像，选区 = 镜像产物', () => {
    const notes: ChartNote[] = [single(1, 1), single(2, 2)];
    const ops = clickOps(input({ tool: 'mirror', notes, hit: noteSel(0)[0], selectedItems: noteSel(0, 1) }));
    expect(ops[0]).toEqual({ t: 'setSelection', items: noteSel(0, 1) });
    expect((ops[1] as { notes: ChartNote[] }).notes.map(n => (n as { lane: number }).lane)).toEqual([5, 4]);
  });

  it('命中在选区外 → 维持 issue 83 现状（只作用被点那一个）', () => {
    const notes: ChartNote[] = [single(1, 1), single(2, 2), single(3, 3)];
    expect(clickOps(input({ tool: 'delete', notes, hit: noteSel(1)[0], selectedItems: noteSel(0) })))
      .toEqual([
        { t: 'setNotes', notes: [single(1, 1), single(3, 3)] },
        { t: 'setSelection', items: [] },
      ]);
  });

  it('issue 256：copy 命中 ∈ 选区 → 整片写入剪贴板并保留选区', () => {
    const notes: ChartNote[] = [single(1, 1), single(2, 2), single(3, 3)];
    const selected = noteSel(0, 1);
    expect(clickOps(input({ tool: 'copy', notes, hit: noteSel(0)[0], selectedItems: selected })))
      .toEqual([
        { t: 'setClipboard', notes: [single(1, 1), single(2, 2)] },
        { t: 'setSelection', items: selected },
      ]);
  });

  it('issue 256：copy 命中选区外 → 单件复制并设为选区', () => {
    const notes: ChartNote[] = [single(1, 1), single(2, 2), single(3, 3)];
    expect(clickOps(input({ tool: 'copy', notes, hit: noteSel(2)[0], selectedItems: noteSel(0, 1) })))
      .toEqual([
        { t: 'setClipboard', notes: [single(3, 3)] },
        { t: 'setSelection', items: noteSel(2) },
      ]);
  });

  it('issue 256：cut 命中 ∈ 选区 → 整片剪切并清选区', () => {
    const notes: ChartNote[] = [single(1, 1), single(2, 2), single(3, 3)];
    expect(clickOps(input({ tool: 'cut', notes, hit: noteSel(1)[0], selectedItems: noteSel(0, 1) })))
      .toEqual([
        { t: 'setNotes', notes: [single(3, 3)] },
        { t: 'setClipboard', notes: [single(1, 1), single(2, 2)] },
        { t: 'setSelection', items: [] },
      ]);
  });

  it('issue 256：cut 命中选区外 → 单件剪切并清选区', () => {
    const notes: ChartNote[] = [single(1, 1), single(2, 2), single(3, 3)];
    expect(clickOps(input({ tool: 'cut', notes, hit: noteSel(2)[0], selectedItems: noteSel(0) })))
      .toEqual([
        { t: 'setNotes', notes: [single(1, 1), single(2, 2)] },
        { t: 'setClipboard', notes: [single(3, 3)] },
        { t: 'setSelection', items: [] },
      ]);
  });

  it('右键删除（画布侧同源调用）：命中 ∈ 选区 → 整片删除', () => {
    const notes: ChartNote[] = [single(1, 1), single(2, 2), single(3, 3)];
    const hit: SelectionItem = { kind: 'note', noteIndex: 1 };
    expect(actionOnTargetsOps('delete', notes, resolveActionTargets(hit, noteSel(0, 1))))
      .toEqual([
        { t: 'setNotes', notes: [single(3, 3)] },
        { t: 'setSelection', items: [] },
      ]);
  });

  it('键型：命中 ∈ 选区 → 整片批量换型 + 选区 remap 保留（选区外不动）', () => {
    const notes: ChartNote[] = [single(1, 1), single(2, 2), single(3, 3)];
    const ops = clickOps(input({ tool: 'flick', notes, hit: noteSel(0)[0], selectedItems: noteSel(0, 2) }));
    expect(ops).toHaveLength(2);
    const out = (ops[0] as { notes: ChartNote[] }).notes;
    expect((out[0] as { flick?: boolean }).flick).toBe(true);
    expect((out[2] as { flick?: boolean }).flick).toBe(true);
    expect((out[1] as { flick?: boolean }).flick).toBeUndefined();
    expect(ops[1]).toEqual({ t: 'setSelection', items: noteSel(0, 2) });
  });

  it('键型：沿用 ADR-0001 替换规则里的**方向键延长规则**（同型 length+1，到 3 回 1）', () => {
    const dir = { type: 'LDirectional', beat: 1, lane: 1, subBeat: 0, length: 2 } as ChartNote;
    const ops = clickOps(input({ tool: 'ldirectional', notes: [dir], hit: noteSel(0)[0], selectedItems: noteSel(0) }));
    expect(((ops[0] as { notes: ChartNote[] }).notes[0] as { length: number }).length).toBe(3);

    const dir3 = { type: 'LDirectional', beat: 1, lane: 1, subBeat: 0, length: 3 } as ChartNote;
    const ops3 = clickOps(input({ tool: 'ldirectional', notes: [dir3], hit: noteSel(0)[0], selectedItems: noteSel(0) }));
    expect(((ops3[0] as { notes: ChartNote[] }).notes[0] as { length: number }).length).toBe(1);
  });

  it('键型：整片无落点可应用 → 无 op（不动谱面、也不清选区）', () => {
    const notes: ChartNote[] = [bpm(1, 120)];
    expect(clickOps(input({ tool: 'single', notes, hit: noteSel(0)[0], selectedItems: noteSel(0), pos: sp(1, 0) })))
      .toEqual([]);
  });

  it('slide：命中 ∈ 选区 + 来源 ≥2 → 整片组合 + 清选区 + 清临时锚点', () => {
    const notes: ChartNote[] = [single(1, 1), single(2, 2)];
    const ops = clickOps(input({ tool: 'slide', notes, hit: noteSel(0)[0], selectedItems: noteSel(0, 1) }));
    expect(ops[1]).toEqual({ t: 'setSelection', items: [] });
    expect(ops[2]).toEqual({ t: 'setSlideBuffer', point: null });
    const out = (ops[0] as { notes: ChartNote[] }).notes;
    expect(out[out.length - 1]!.type).toBe('Slide');
  });

  it('slide：来源 <2 → 不组合，回落两击直放（挂锚点）', () => {
    const notes: ChartNote[] = [single(1, 1)];
    expect(clickOps(input({ tool: 'slide', notes, hit: noteSel(0)[0], selectedItems: noteSel(0), pos: sp(1, 1) })))
      .toEqual([{ t: 'setSlideBuffer', point: pt(1, 1) }, { t: 'setSelection', items: [] }]);
  });

  it('slide：同拍横向段照常组合（不再被拦下）', () => {
    const notes: ChartNote[] = [single(1, 1), single(1, 5)]; // 同拍不同 lane = 横向段
    const viaClick = clickOps(input({
      tool: 'slide', notes, hit: noteSel(0)[0], selectedItems: noteSel(0, 1), pos: sp(1, 1),
    }));
    expect(viaClick).toHaveLength(3);
    expect((viaClick[0] as { notes: ChartNote[] }).notes.some(n => n.type === 'Slide')).toBe(true);
    expect(viaClick).toEqual(boxSelectOps('slide', notes, noteSel(0, 1)));
  });

  it('两个先后顺序恒等（用户 2026-09-11 口径）：先框选再单击选区内音符 ≡ 先切工具再框选', () => {
    const cases: Array<{ tool: MatrixTool; notes: ChartNote[] }> = [
      { tool: 'flick', notes: [single(1, 1), single(2, 2), single(3, 3)] },
      { tool: 'delete', notes: [single(1, 1), single(2, 2), single(3, 3)] },
      { tool: 'mirror', notes: [single(1, 1), single(2, 2), single(3, 3)] },
      { tool: 'slide', notes: [single(1, 1), single(1, 5)] }, // 含同拍横向：两序也必须一致
    ];
    for (const { tool, notes } of cases) {
      const sel = noteSel(0, 1);
      const viaClick = clickOps(input({ tool, notes, hit: noteSel(0)[0], selectedItems: sel, pos: sp(1, 1) }));
      expect(viaClick, `${tool}：单击路径必须与框选同源`).toEqual(boxSelectOps(tool, notes, sel));
      expect(viaClick.length, `${tool}：应真的产出 op`).toBeGreaterThan(0);
    }
  });

  it('curve：命中 ∈ 选区 → 与 Shift+框选同源（组合 + 刷当前缓动）', () => {
    const notes: ChartNote[] = [single(1, 1), single(2, 2)];
    const sel = noteSel(0, 1);
    const viaClick = clickOps(input({
      tool: 'curve', notes, hit: noteSel(0)[0], selectedItems: sel, pos: sp(1, 1),
      curveConfig: DEFAULT_CURVE_CONFIG,
    }));
    expect(viaClick).toEqual(boxSelectOps('curve', notes, sel, [], DEFAULT_CURVE_CONFIG, 4));
    expect(viaClick.some((o) => o.t === 'setNotes')).toBe(true);
    expect(viaClick.some((o) => o.t === 'setCurveBuffer')).toBe(false);
  });

  it('paste：命中 ∈ 选区也照旧作用于**位置**（不参与整片）', () => {
    const notes: ChartNote[] = [single(1, 1)];
    const ops = clickOps(input({
      tool: 'paste', notes, hit: noteSel(0)[0], selectedItems: noteSel(0),
      pos: sp(4, 3), clipboard: [single(0, 0)],
    }));
    expect((ops[0] as { notes: ChartNote[] }).notes).toHaveLength(2);
  });
});

// ══════════════════ issue 254：Ctrl+左键整条选中后再点端点 = 框选整条后再点端点 ══════════════════
// 229 只补了拖动；单击路径的 issue 88 仍用 sameSelectionItem，{kind:'note'} 盖不住 slideNode。
const boxWholeSlide = (noteIndex: number, visibleNodes: number): SelectionItem[] => [
  ...Array.from({ length: visibleNodes }, (_, i): SelectionItem => (
    { kind: 'slideNode', noteIndex, connIndex: i }
  )),
  ...Array.from({ length: Math.max(0, visibleNodes - 1) }, (_, i): SelectionItem => (
    { kind: 'slideRegion', noteIndex, connIndex: i }
  )),
];

describe('issue 254 Ctrl+左键整条选中后再点端点 → 整片执行', () => {
  const notes: ChartNote[] = [slide(2, 1, 4, 4)];
  const hitStart: SelectionItem = { kind: 'slideNode', noteIndex: 0, connIndex: 0 };
  const hitEnd: SelectionItem = { kind: 'slideNode', noteIndex: 0, connIndex: 1 };
  const boxSel = boxWholeSlide(0, 2);
  const ctrlSel = noteSel(0);
  const posStart = sp(2, 1);

  it.each(['skill', 'flick', 'delete', 'cut'] as MatrixTool[])(
    '%s：框选整条后再点端点 ≡ Ctrl+左键后再点同一端点',
    (tool) => {
      const viaBox = clickOps(input({ tool, notes, hit: hitStart, selectedItems: boxSel, pos: posStart }));
      const viaCtrl = clickOps(input({ tool, notes, hit: hitStart, selectedItems: ctrlSel, pos: posStart }));
      expect(viaCtrl, `${tool}：Ctrl+左键路径必须与框选同源`).toEqual(viaBox);
      expect(viaCtrl.length, `${tool}：应真的产出 op`).toBeGreaterThan(0);
    },
  );

  it.each(['mirror', 'copy'] as MatrixTool[])(
    '%s：产物与框选同源，但 {kind:note} 选区身份保留不展开（issue 273）',
    (tool) => {
      const viaBox = clickOps(input({ tool, notes, hit: hitStart, selectedItems: boxSel, pos: posStart }));
      const viaCtrl = clickOps(input({ tool, notes, hit: hitStart, selectedItems: ctrlSel, pos: posStart }));
      // 除 setSelection 外的产物（setNotes / setClipboard）必须逐字段同源
      expect(viaCtrl.filter(o => o.t !== 'setSelection'))
        .toEqual(viaBox.filter(o => o.t !== 'setSelection'));
      expect(viaCtrl.find(o => o.t === 'setSelection')).toEqual({ t: 'setSelection', items: ctrlSel });
      expect(viaCtrl.length, `${tool}：应真的产出 op`).toBeGreaterThan(0);
    },
  );

  it('skill：两端点都改 skill（修前只改被点的那一端；只补 membership 不展开则空操作）', () => {
    const ops = clickOps(input({ tool: 'skill', notes, hit: hitStart, selectedItems: ctrlSel, pos: posStart }));
    const out = (ops[0] as { notes: ChartNote[] }).notes[0] as SlideNote;
    expect(out.connections[0]?.skill).toBe(true);
    expect(out.connections[1]?.skill).toBe(true);
  });

  it('flick：点起点仍只给尾端点加 flick（头端点不携带 flick）', () => {
    const ops = clickOps(input({ tool: 'flick', notes, hit: hitStart, selectedItems: ctrlSel, pos: posStart }));
    const out = (ops[0] as { notes: ChartNote[] }).notes[0] as SlideNote;
    expect(out.connections[0]?.flick).toBeUndefined();
    expect(out.connections[1]?.flick).toBe(true);
  });

  it('delete：整条滑条消失（修前只拆掉被点的那一端）', () => {
    const ops = clickOps(input({ tool: 'delete', notes, hit: hitEnd, selectedItems: ctrlSel, pos: sp(4, 4) }));
    expect((ops[0] as { notes: ChartNote[] }).notes).toEqual([]);
    expect(ops[1]).toEqual({ t: 'setSelection', items: [] });
  });

  it('mirror：两端 lane 都翻（1→5、4→2）', () => {
    const ops = clickOps(input({ tool: 'mirror', notes, hit: hitStart, selectedItems: ctrlSel, pos: posStart }));
    const out = (ops[1] as { notes: ChartNote[] }).notes[0] as SlideNote;
    expect(out.connections.map(c => c.lane)).toEqual([5, 2]);
  });

  it('curve：刷整条每一段，与框选后再点端点同源', () => {
    const viaBox = clickOps(input({
      tool: 'curve', notes, hit: hitStart, selectedItems: boxSel, pos: posStart,
      curveConfig: DEFAULT_CURVE_CONFIG,
    }));
    const viaCtrl = clickOps(input({
      tool: 'curve', notes, hit: hitStart, selectedItems: ctrlSel, pos: posStart,
      curveConfig: DEFAULT_CURVE_CONFIG,
    }));
    expect(viaCtrl).toEqual(viaBox);
    expect(viaCtrl.some(o => o.t === 'setNotes')).toBe(true);
  });

  it('右键点删：命中被 {kind:note} 覆盖 → 整条删除', () => {
    expect(actionOnTargetsOps('delete', notes, resolveActionTargets(hitStart, ctrlSel)))
      .toEqual([
        { t: 'setNotes', notes: [] },
        { t: 'setSelection', items: [] },
      ]);
  });

  it('守卫：未整条选中、只选该端点 → 仍只改那一端', () => {
    const onlyStart: SelectionItem[] = [hitStart];
    const ops = clickOps(input({ tool: 'skill', notes, hit: hitStart, selectedItems: onlyStart, pos: posStart }));
    const out = (ops[0] as { notes: ChartNote[] }).notes[0] as SlideNote;
    expect(out.connections[0]?.skill).toBe(true);
    expect(out.connections[1]?.skill).toBeUndefined();
  });

  it('守卫：单键 {kind:note} 不被整条规则误伤（点自己仍换型）', () => {
    const singles: ChartNote[] = [single(1, 1), single(2, 2)];
    const ops = clickOps(input({
      tool: 'flick', notes: singles, hit: noteSel(0)[0], selectedItems: noteSel(0), pos: sp(1, 1),
    }));
    expect((ops[0] as { notes: ChartNote[] }).notes[0]).toMatchObject({ type: 'Single', flick: true });
    expect((ops[0] as { notes: ChartNote[] }).notes[1]).toEqual(singles[1]);
  });

  it('curve：点段与点端点一样刷整条（Ctrl+左键 ≡ 框选）', () => {
    const hitRegion: SelectionItem = { kind: 'slideRegion', noteIndex: 0, connIndex: 0 };
    const viaBox = clickOps(input({
      tool: 'curve', notes, hit: hitRegion, selectedItems: boxSel, pos: posStart,
      curveConfig: DEFAULT_CURVE_CONFIG,
    }));
    const viaCtrl = clickOps(input({
      tool: 'curve', notes, hit: hitRegion, selectedItems: ctrlSel, pos: posStart,
      curveConfig: DEFAULT_CURVE_CONFIG,
    }));
    expect(viaCtrl).toEqual(viaBox);
    expect(viaCtrl.some(o => o.t === 'setNotes')).toBe(true);
  });

  it('mirror：含 hidden 的段经逻辑段一起翻（可见 1→5、4→2；hidden 0→6）', () => {
    const curved: ChartNote[] = [{
      type: 'Slide',
      connections: [
        { beat: 2, lane: 1 },
        { beat: 3, lane: 0, hidden: true },
        { beat: 4, lane: 4 },
      ],
    }];
    const boxSelHidden: SelectionItem[] = [
      { kind: 'slideNode', noteIndex: 0, connIndex: 0 },
      { kind: 'slideNode', noteIndex: 0, connIndex: 2 },
      { kind: 'slideRegion', noteIndex: 0, connIndex: 0 },
    ];
    const hit: SelectionItem = { kind: 'slideNode', noteIndex: 0, connIndex: 0 };
    const viaBox = clickOps(input({ tool: 'mirror', notes: curved, hit, selectedItems: boxSelHidden, pos: posStart }));
    const viaCtrl = clickOps(input({ tool: 'mirror', notes: curved, hit, selectedItems: noteSel(0), pos: posStart }));
    // issue 273：{kind:'note'} 整条选区不展开（保留选区身份），但翻转产物与框选整条同源
    expect(viaCtrl.filter(o => o.t !== 'setSelection'))
      .toEqual(viaBox.filter(o => o.t !== 'setSelection'));
    expect(viaCtrl.find(o => o.t === 'setSelection')).toEqual({ t: 'setSelection', items: noteSel(0) });
    const out = (viaCtrl[1] as { notes: ChartNote[] }).notes[0] as SlideNote;
    expect(out.connections.map(c => c.lane)).toEqual([5, 6, 2]);
  });
});

// ══════════════════ issue 273：左右翻转边界（整条选区保真 / 单端 SP 跟随 / 空操作守卫）══════════════════
describe('issue 273 · 左右翻转边界', () => {
  const hitStart: SelectionItem = { kind: 'slideNode', noteIndex: 0, connIndex: 0 };

  it('{kind:note} 整条含首尾悬空 hidden：单击翻转全部连接点，选区保持 {kind:note}', () => {
    const hanging: ChartNote = {
      type: 'Slide',
      connections: [
        { beat: 0, lane: 2, subBeat: 0, hidden: true }, // 首部悬空 hidden（显示投影掐掉）
        { beat: 1, lane: 1, subBeat: 0 },
        { beat: 2, lane: 4, subBeat: 0 },
        { beat: 3, lane: 2, subBeat: 0, hidden: true }, // 尾部悬空 hidden
      ],
    } as ChartNote;
    const ops = clickOps(input({
      tool: 'mirror', notes: [hanging], hit: hitStart, selectedItems: noteSel(0), pos: sp(1, 1),
    }));
    expect(ops[0]).toEqual({ t: 'setSelection', items: noteSel(0) });
    const out = (ops[1] as { notes: ChartNote[] }).notes[0] as SlideNote;
    expect(out.connections.map(c => c.lane)).toEqual([4, 5, 2, 4]);
  });

  it('单端 SP 段翻转：单击 / 框选 / Ctrl+Q 三入口产物逐字段一致（含 hidden 重烘焙与选区重映射）', () => {
    const curved: ChartNote = {
      type: 'Slide',
      connections: [
        { beat: 1, lane: 1, subBeat: 0 },
        { beat: 1.25, lane: 1, subBeat: 0, hidden: true },
        { beat: 1.5, lane: 3, subBeat: 0, hidden: true },
        { beat: 1.75, lane: 5, subBeat: 0, hidden: true },
        { beat: 2, lane: 5, subBeat: 0 }, // B
        { beat: 3, lane: 2, subBeat: 0 }, // C
      ],
      spanParams: { visibleCount: 3, bySpan: { 0: { kind: 'template', templateId: 'step', precision: 16 } } },
    } as ChartNote;
    const sel: SelectionItem[] = [
      { kind: 'slideNode', noteIndex: 0, connIndex: 0 },
      { kind: 'slideNode', noteIndex: 0, connIndex: 5 },
    ];
    const viaClick = clickOps(input({ tool: 'mirror', notes: [curved], hit: hitStart, selectedItems: sel, pos: sp(1, 1) }));
    const viaBox = boxSelectOps('mirror', [curved], sel, [], null, 4);
    const viaCtrl = execMirrorOps({ notes: [curved], selectedItems: sel, beatDisplay: 4 });
    expect(viaClick).toEqual(viaBox);
    expect(viaCtrl).toEqual(viaBox);
    // A'=5 与 B=5 同轨 → 按 precision=16 保留 15 个同轨 hidden 点；C 旧下标 5 → 新下标 17
    expect((viaCtrl[0] as { items: SelectionItem[] }).items).toEqual([
      { kind: 'slideNode', noteIndex: 0, connIndex: 0 },
      { kind: 'slideNode', noteIndex: 0, connIndex: 17 },
    ]);
    const out = (viaCtrl[1] as { notes: ChartNote[] }).notes[0] as SlideNote;
    expect(out.connections).toHaveLength(18);
    expect(out.connections.slice(1, 16).every(c => c.hidden && c.lane === 5)).toBe(true);
    expect(out.connections[16]!.lane).toBe(5);
    expect(out.connections[17]!.lane).toBe(4);
  });

  it('第 3 轨空操作：单击 / 框选 / Ctrl+Q 均只回写选区，不产出 setNotes', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 1, lane: 3, subBeat: 0 } as ChartNote,
      {
        type: 'Slide',
        connections: [{ beat: 2, lane: 3, subBeat: 0 }, { beat: 3, lane: 3, subBeat: 0 }],
      } as ChartNote,
    ];
    const sel = noteSel(0, 1);
    const viaBox = boxSelectOps('mirror', notes, sel, [], null, 4);
    expect(viaBox).toEqual([{ t: 'setSelection', items: sel }]);
    expect(execMirrorOps({ notes, selectedItems: sel, beatDisplay: 4 }))
      .toEqual([{ t: 'setSelection', items: sel }]);
    expect(clickOps(input({ tool: 'mirror', notes, hit: sel[1]!, selectedItems: sel, pos: sp(2, 3) })))
      .toEqual([{ t: 'setSelection', items: sel }]);
  });
});

// ══════════════════ §2 单击矩阵·音符代码行（issue 59 §3/§4）══════════════════
describe('§2 音符代码工具单击（noteCode，issue 59）', () => {
  const notes: ChartNote[] = [bpm(0, 120), single(1, 1), slide(2, 1, 3, 2, 4, 3)];
  const clearSel = { t: 'setSelection', items: [] };
  it('点整条音符 = 打开该音符代码（target 只有 noteIndex）+ 清选区（issue 83）', () => {
    expect(clickOps(input({ tool: 'noteCode', notes, hit: noteSel(1)[0] })))
      .toEqual([{ t: 'openNoteCode', target: { noteIndex: 1 } }, clearSel]);
  });
  it('issue 93：点**多段滑条**的中间结点 = 结点视图 + **入段** span（前一可见结点 → 该结点）（面包屑多一档"子段代码"）+ 清选区', () => {
    const hit: SelectionItem = { kind: 'slideNode', noteIndex: 2, connIndex: 1 };
    expect(clickOps(input({ tool: 'noteCode', notes, hit })))
      .toEqual([{ t: 'openNoteCode', target: { noteIndex: 2, connIndex: 1, span: { start: 0, end: 1 } } }, clearSel]);
  });
  it('issue 93：点**多段滑条**的段 = 默认子段视图（target 带 span，无 connIndex）+ 清选区', () => {
    const hit: SelectionItem = { kind: 'slideRegion', noteIndex: 2, connIndex: 1 };
    expect(clickOps(input({ tool: 'noteCode', notes, hit })))
      .toEqual([{ t: 'openNoteCode', target: { noteIndex: 2, span: { start: 1, end: 2 } } }, clearSel]);
  });
  it('issue 93：点**单段滑条**的段/结点 → 维持旧口径（region 回退整条、结点走结点视图，不出现子段层）', () => {
    // 本文件 slide() 助手是 flat-pairs 版（表达不了 hidden），单段样例内联构造
    const twoSeg: ChartNote[] = [
      bpm(0, 120),
      { type: 'Slide', connections: [{ beat: 1, lane: 1, subBeat: 0 }, { beat: 2, lane: 2, subBeat: 0, hidden: true }, { beat: 3, lane: 3, subBeat: 0 }] }, // A—H—B 单段
      { type: 'Slide', connections: [{ beat: 4, lane: 1, subBeat: 0 }, { beat: 5, lane: 3, subBeat: 0 }] }, // A—B 单段
    ];
    expect(clickOps(input({ tool: 'noteCode', notes: twoSeg, hit: { kind: 'slideRegion', noteIndex: 1, connIndex: 0 } })))
      .toEqual([{ t: 'openNoteCode', target: { noteIndex: 1 } }, clearSel]);
    expect(clickOps(input({ tool: 'noteCode', notes: twoSeg, hit: { kind: 'slideRegion', noteIndex: 2, connIndex: 0 } })))
      .toEqual([{ t: 'openNoteCode', target: { noteIndex: 2 } }, clearSel]);
    expect(clickOps(input({ tool: 'noteCode', notes: twoSeg, hit: { kind: 'slideNode', noteIndex: 2, connIndex: 0 } })))
      .toEqual([{ t: 'openNoteCode', target: { noteIndex: 2, connIndex: 0 } }, clearSel]); // 端点 = 结点视图
  });
  it('点击已有 BPM 线 = 打开该 BPM 的代码（issue 59 定案例外）+ 清选区', () => {
    expect(clickOps(input({ tool: 'noteCode', notes, hit: noteSel(0)[0], pos: sp(0, 0) })))
      .toEqual([{ t: 'openNoteCode', target: { noteIndex: 0 } }, clearSel]);
  });
  it('issue 264：同位 BPM 带组成员 → 打开组视图 op；未带组字段仍走单条（旧调用方不回归）', () => {
    const groupNotes: ChartNote[] = [bpm(0, 120), bpm(3, -178), bpm(5, 178)];
    const hit = noteSel(1)[0];
    expect(clickOps(input({ tool: 'noteCode', notes: groupNotes, hit, pos: sp(0, 0), bpmGroupIndexes: [1, 2] })))
      .toEqual([{ t: 'openBpmGroupCode', memberIndexes: [1, 2] }, clearSel]);
    expect(clickOps(input({ tool: 'noteCode', notes: groupNotes, hit, pos: sp(0, 0) })))
      .toEqual([{ t: 'openNoteCode', target: { noteIndex: 1 } }, clearSel]);
  });
  it('issue 83：点空白 / 轨道外（无命中，含落点非法）→ 无效果但**清选区**', () => {
    // 旧行为（§2 原则 6 例外）：noteCode 点空白不清选区 → 上一个工具留下的选中态一直挂着
    expect(clickOps(input({ tool: 'noteCode', notes, hit: null, pos: sp(8, 3) }))).toEqual([clearSel]);
    expect(clickOps(input({ tool: 'noteCode', notes, hit: null, pos: null }))).toEqual([clearSel]);
  });
});

// ══════════════════ §2 框选矩阵（boxSelectOps）══════════════════
describe('§2 框选矩阵', () => {
  it('键型行：框内逐个应用替换 + 原则4 选区保留（BPM 不参与不丢弃）', () => {
    const notes: ChartNote[] = [single(1, 1), single(2, 2), bpm(3, 120)];
    const ops = boxSelectOps('flick', notes, noteSel(0, 1, 2));
    expect(ops).toHaveLength(2);
    expect((ops[0] as any).notes.every((n: ChartNote, i: number) =>
      i === 2 ? n.type === 'BPM' : !!(n as any).flick)).toBe(true);
    expect(ops[1]).toEqual({ t: 'setSelection', items: noteSel(0, 1, 2) });
  });
  it('键型行：无可应用落点（框内全是 BPM）→ 无事发生', () => {
    expect(boxSelectOps('single', [bpm(1, 120)], noteSel(0))).toEqual([]);
  });
  it('issue 71：bpm 行 = 无效果（BPM 不进选区）；paste 行 = 无效果', () => {
    expect(boxSelectOps('bpm', [bpm(2, 120)], noteSel(0))).toEqual([]);
    expect(boxSelectOps('paste', [single(1, 1)], noteSel(0))).toEqual([]);
  });
  it('issue 71：delete 行例外 —— bpmInBox 里的 BPM 线被删（不进选区）；删最后一条 → 重置默认 BPM', () => {
    const notes: ChartNote[] = [single(1, 1), bpm(2, 120)];
    // 画布侧：items 只含音符（BPM 不在 computeItemsInBox 结果里），BPM 另由 computeBpmLinesInBox 给出
    const ops = boxSelectOps('delete', notes, noteSel(0), noteSel(1));
    expect(ops).toEqual([
      { t: 'setNotes', notes: [bpm(0, 120)] },
      { t: 'setSelection', items: [] },
    ]);
  });
  it('issue 71：delete 行只框住 BPM（items 为空）→ 仍删掉该 BPM 线；它是最后一条 → 重置默认 BPM', () => {
    const notes: ChartNote[] = [single(1, 1), bpm(2, 120)];
    const ops = boxSelectOps('delete', notes, [], noteSel(1));
    expect((ops[0] as any).notes).toEqual([bpm(0, 120), single(1, 1)]);
  });
  it('回归：delete 行不带 bpmInBox 时不碰 BPM（旧行为）', () => {
    const notes: ChartNote[] = [single(1, 1), bpm(2, 120)];
    const ops = boxSelectOps('delete', notes, noteSel(0));
    expect((ops[0] as any).notes).toEqual([bpm(2, 120)]);
  });
  it('noteCode 行 = 不可框选 → 无效果（issue 59 §3：画布侧根本不启动框选，此处兜底）', () => {
    expect(boxSelectOps('noteCode', [single(1, 1), bpm(2, 120)], noteSel(0, 1))).toEqual([]);
  });
  it('slide 行：框选组合成滑条（§4）+ 完成后清选区（一次性动作，§2 原则 4 例外）+ 清两击锚点', () => {
    const notes: ChartNote[] = [single(1, 1), single(2, 2), bpm(9, 120)];
    const ops = boxSelectOps('slide', notes, noteSel(0, 1));
    expect(ops).toHaveLength(3);
    const setN = ops[0] as any;
    expect(setN.notes[setN.notes.length - 1].type).toBe('Slide'); // 组合滑条在数组末尾
    expect(ops[1]).toEqual({ t: 'setSelection', items: [] });
    expect(ops[2]).toEqual({ t: 'setSlideBuffer', point: null });
  });
  it('slide 行：可吸入 <2 → 无事发生', () => {
    expect(boxSelectOps('slide', [single(1, 1), bpm(2, 120)], noteSel(0, 1))).toEqual([]);
  });
  it('slide 行（§4 修订·滑条吸入）：框选两个独立滑条（slideNode 条目）→ 串链 + 完成后清选区', () => {
    const notes: ChartNote[] = [slide(1, 1, 2, 2), slide(3, 3, 4, 4)];
    const items: SelectionItem[] = [0, 1, 2, 3].map(ci =>
      ({ kind: 'slideNode' as const, noteIndex: ci < 2 ? 0 : 1, connIndex: ci % 2 }));
    const ops = boxSelectOps('slide', notes, items);
    expect(ops).toHaveLength(3);
    const setN = ops[0] as any;
    const s = setN.notes[setN.notes.length - 1];
    expect(s.type).toBe('Slide');
    expect(s.connections.map((c: any) => [c.beat, c.lane])).toEqual([[1, 1], [2, 2], [3, 3], [4, 4]]);
    expect(ops[1]).toEqual({ t: 'setSelection', items: [] });
  });
  it('slide 行（§4 四轮修订·先接合后拆条）：两条滑条只框相邻端点 → 两条整链串成一条', () => {
    const notes: ChartNote[] = [slide(1, 1, 2, 2), slide(3, 3, 4, 4)];
    const items: SelectionItem[] = [
      { kind: 'slideNode', noteIndex: 0, connIndex: 1 },
      { kind: 'slideNode', noteIndex: 1, connIndex: 0 },
    ];
    const ops = boxSelectOps('slide', notes, items);
    expect(ops).toHaveLength(3);
    const chain = ((ops[0] as any).notes.at(-1)) as any;
    expect(chain.connections.map((c: any) => [c.beat, c.lane])).toEqual([[1, 1], [2, 2], [3, 3], [4, 4]]);
    expect((ops[0] as any).notes).toHaveLength(1); // 两条宿主都被接合消耗，无拆条残留
    expect(ops[1]).toEqual({ t: 'setSelection', items: [] });
  });
  it('slide 行（§4 修订）：单条滑条整框选中（来源=1）→ 无事发生', () => {
    const items: SelectionItem[] = [0, 1, 2].map(ci => ({ kind: 'slideNode' as const, noteIndex: 0, connIndex: ci }));
    expect(boxSelectOps('slide', [slide(1, 1, 2, 2, 3, 3)], items)).toEqual([]);
  });
  it('动作行空框 = 无效果不清选区（T/Q 两行）', () => {
    for (const tool of ['delete', 'mirror'] as const) {
      expect(boxSelectOps(tool, [single(1, 1)], [])).toEqual([]);
    }
  });
  it('issue 256：copy 行框选 = 写入剪贴板并保留框内选区（BPM 不入选）', () => {
    const notes: ChartNote[] = [single(1, 1), single(2, 2), bpm(9, 120)];
    const items = noteSel(0, 1);
    expect(boxSelectOps('copy', notes, items)).toEqual([
      { t: 'setClipboard', notes: [single(1, 1), single(2, 2)] },
      { t: 'setSelection', items },
    ]);
  });
  it('issue 256：cut 行框选 = 写入剪贴板、移除音符、清选区（BPM 留在谱面）', () => {
    const notes: ChartNote[] = [single(1, 1), single(2, 2), bpm(9, 120)];
    expect(boxSelectOps('cut', notes, noteSel(0, 1))).toEqual([
      { t: 'setNotes', notes: [bpm(9, 120)] },
      { t: 'setClipboard', notes: [single(1, 1), single(2, 2)] },
      { t: 'setSelection', items: [] },
    ]);
  });
  it('issue 256：copy/cut 空框 = 无效果（不清选区、不写剪贴板）', () => {
    for (const tool of ['copy', 'cut'] as const) {
      expect(boxSelectOps(tool, [single(1, 1)], [])).toEqual([]);
    }
  });
  it('delete 行：删框内 + 清选区', () => {
    const notes: ChartNote[] = [single(1, 1), single(2, 2)];
    const ops = boxSelectOps('delete', notes, noteSel(0));
    expect(ops).toEqual([
      { t: 'setNotes', notes: [single(2, 2)] },
      { t: 'setSelection', items: [] },
    ]);
  });
  it('mirror 行：松手立即执行（预览在渲染器，无需二次确认）', () => {
    const notes: ChartNote[] = [single(1, 1), single(2, 2)];
    const ops = boxSelectOps('mirror', notes, noteSel(0, 1));
    expect(ops[0]).toEqual({ t: 'setSelection', items: noteSel(0, 1) });
    expect((ops[1] as any).notes.map((n: any) => n.lane)).toEqual([5, 4]);
  });
});

// ══════════════════ §3 执行键（Ctrl+E / Ctrl+`）══════════════════
describe('§3 execSlideOps（Ctrl+E）', () => {
  const twoKeys: ChartNote[] = [single(1, 1), single(2, 2)];
  it('有选区 → 组合档：≥2 可吸入即组合，光标/锚点一概不看', () => {
    const ops = execSlideOps({
      notes: twoKeys, selectedItems: noteSel(0, 1),
      cursor: null, slideBuffer: null, lastBpm: 120, chartEndBeat: 16,
    });
    expect(ops).toHaveLength(3);
    expect(ops[0].t).toBe('setNotes');
    expect((ops[0] as any).notes).toEqual([slide(1, 1, 2, 2)]); // 两键被吸入，谱面只剩结果滑条
    expect(ops[1]).toEqual({ t: 'setSelection', items: [] });    // 组合一次性 → 清选区
    expect(ops[2]).toEqual({ t: 'setSlideBuffer', point: null });
  });
  it('有选区但可吸入 <2 → 无事发生，且不落两击档（定案：无 fall-through）', () => {
    const ops = execSlideOps({
      notes: [bpm(1, 120)], selectedItems: noteSel(0),
      cursor: sp(2, 2), slideBuffer: null, lastBpm: 120, chartEndBeat: 16,
    });
    expect(ops).toEqual([]);
  });
  it('无选区 → 两击档：与 Slide 工具共用同一 slideBuffer（首次挂点/二次成条/同位取消）', () => {
    const base = { notes: [] as ChartNote[], selectedItems: [], lastBpm: 120, chartEndBeat: 16 };
    expect(execSlideOps({ ...base, cursor: sp(2, 1), slideBuffer: null }))
      .toEqual([{ t: 'setSlideBuffer', point: pt(2, 1) }, { t: 'setSelection', items: [] }]);
    expect(execSlideOps({ ...base, cursor: sp(1, 1), slideBuffer: pt(3, 2) }))
      .toEqual([
        { t: 'setNotes', notes: [slide(1, 1, 3, 2)] },
        { t: 'setSlideBuffer', point: null },
        { t: 'setSelection', items: [] }, // 成条 → 清选区（原则 6）
      ]);
    expect(execSlideOps({ ...base, cursor: sp(3, 2), slideBuffer: pt(3, 2) }))
      .toEqual([{ t: 'setSlideBuffer', point: null }, { t: 'setSelection', items: [] }]);
  });
  it('光标不在画布 / 越过谱面末端 → 无事发生', () => {
    const base = { notes: [] as ChartNote[], selectedItems: [], slideBuffer: null, lastBpm: 120, chartEndBeat: 16 };
    expect(execSlideOps({ ...base, cursor: null })).toEqual([]);
    expect(execSlideOps({ ...base, cursor: sp(20, 1) })).toEqual([]);
  });
  it('与 curveDraft 互斥：已有 curveDraft 时挂起 slideBuffer 一并清除 curveDraft', () => {
    const draft = { points: [pt(4, 1)], params: {}, noteIndex: null };
    expect(execSlideOps({
      notes: [], selectedItems: [], cursor: sp(2, 1),
      slideBuffer: null, curveDraft: draft, lastBpm: 120, chartEndBeat: 16,
    })).toEqual([
      { t: 'setSlideBuffer', point: pt(2, 1) },
      { t: 'setSelection', items: [] },
      { t: 'setCurveBuffer', draft: null },
    ]);
    expect(clickOps(input({ tool: 'slide', pos: sp(2, 1), curveDraft: draft }))).toEqual([
      { t: 'setSlideBuffer', point: pt(2, 1) },
      { t: 'setSelection', items: [] },
      { t: 'setCurveBuffer', draft: null },
    ]);
  });
});

// ══════════════════ issue 279：slideRegion 触碰来源 / Ctrl+E 组合保参 ══════════════════
describe('issue 279 · slideRegion 作为组合来源（E / Ctrl+E / 框选）', () => {
  const region = (noteIndex: number, connIndex: number): SelectionItem =>
    ({ kind: 'slideRegion', noteIndex, connIndex });

  it('boxSelectOps slide 行：slideRegion + 单键 → 组合成条', () => {
    const notes: ChartNote[] = [slide(1, 1, 2, 2), single(3, 3)];
    const ops = boxSelectOps('slide', notes, [region(0, 0), { kind: 'note', noteIndex: 1 }]);
    expect(ops[0].t).toBe('setNotes');
    const made = (ops[0] as { notes: ChartNote[] }).notes.at(-1) as SlideNote;
    expect(made.connections.map(c => [c.beat, c.lane])).toEqual([[1, 1], [2, 2], [3, 3]]);
  });

  it('execSlideOps：仅选单条滑条的 slideRegion → 来源=1，无事发生（不落两击档）', () => {
    const notes: ChartNote[] = [slide(1, 1, 2, 2)];
    expect(execSlideOps({
      notes, selectedItems: [region(0, 0)],
      cursor: sp(5, 5), slideBuffer: null, lastBpm: 120, chartEndBeat: 16,
    })).toEqual([]);
  });

  it('execSlideOps：slideRegion + 单键 → 组合', () => {
    const notes: ChartNote[] = [slide(1, 1, 2, 2), single(3, 3)];
    const ops = execSlideOps({
      notes, selectedItems: [region(0, 0), { kind: 'note', noteIndex: 1 }],
      cursor: null, slideBuffer: null, lastBpm: 120, chartEndBeat: 16,
    });
    expect(ops[0].t).toBe('setNotes');
    expect(ops[1]).toEqual({ t: 'setSelection', items: [] });
  });

  it('clickOps slide 行：命中选区内 → 与框选同源组合（slideRegion 是触碰来源）', () => {
    const notes: ChartNote[] = [slide(1, 1, 2, 2), single(3, 3)];
    const ops = clickOps(input({
      tool: 'slide', notes, hit: region(0, 0), pos: sp(1, 1),
      selectedItems: [region(0, 0), { kind: 'note', noteIndex: 1 }],
    }));
    expect(ops[0].t).toBe('setNotes');
  });
});

describe('§3 execBpmOps（Ctrl+`）', () => {
  it('光标处放置（同拍覆盖）→ 就地编辑 + 清选区，与 BPM 工具单击同函数（§3 / 原则 6）', () => {
    const ops = execBpmOps({
      notes: [bpm(2, 100)], selectedItems: [], cursor: sp(2, 1),
      slideBuffer: null, lastBpm: 150, chartEndBeat: 16,
    });
    expect(ops).toEqual([
      { t: 'setNotes', notes: [bpm(2, 150)] },
      { t: 'openBpmEditor', beat: 2, value: '150' },
      { t: 'setSelection', items: [] },
    ]);
  });
  it('光标不在画布 / 越过末端 → 无事发生', () => {
    const base = { notes: [], selectedItems: [], slideBuffer: null, lastBpm: 120, chartEndBeat: 16 } as const;
    expect(execBpmOps({ ...base, cursor: null })).toEqual([]);
    expect(execBpmOps({ ...base, cursor: sp(17, 0) })).toEqual([]);
  });
});

// issue 70：右键删除此前绕过矩阵直连 deleteSelection（两条实现）。
// 现在两条通路共用 actionOnItemOps —— 本组把它钉成"等价"契约。
describe('actionOnItemOps（删除工具点音符 ≡ 右键删除，issue 70）', () => {
  const notes: ChartNote[] = [single(1, 2), bpm(4, 150), single(5, 3)];
  const hit: SelectionItem = { kind: 'note', noteIndex: 0 };

  it('删除单个条目：改谱面 + 清空选区（原下标 splice 后已错位）', () => {
    expect(actionOnItemOps('delete', notes, hit)).toEqual([
      { t: 'setNotes', notes: [bpm(4, 150), single(5, 3)] },
      { t: 'setSelection', items: [] },
    ]);
  });

  it('删除 BPM 线同样生效（56 定的三条通路之一）；删最后一条 → 重置默认 BPM（issue 62）', () => {
    const r = actionOnItemOps('delete', notes, { kind: 'note', noteIndex: 1 });
    expect(r[0]).toMatchObject({ t: 'setNotes' });
    expect((r[0] as { notes: ChartNote[] }).notes.map(n => n.type)).toEqual(['BPM', 'Single', 'Single']);
  });

  it('镜像单个条目：先建选区再改谱面（与 delete 的次序不同，不可互换）', () => {
    expect(actionOnItemOps('mirror', notes, hit)).toEqual([
      { t: 'setSelection', items: [hit] },
      { t: 'setNotes', notes: [{ type: 'Single', beat: 1, lane: 4, subBeat: 0 }, bpm(4, 150), single(5, 3)] },
    ]);
  });
});

// ══════════════════ issue 281：动作族执行键无选区回落 hoverItem（ADR-0008 §3）══════════════════
describe('issue 281 · 动作族执行键（Ctrl+Q/K/T/C/X）无选区回落 hoverItem', () => {
  const node = (noteIndex: number, connIndex: number): SelectionItem =>
    ({ kind: 'slideNode', noteIndex, connIndex });
  const region = (noteIndex: number, connIndex: number): SelectionItem =>
    ({ kind: 'slideRegion', noteIndex, connIndex });

  describe('Ctrl+Q（execMirrorOps）', () => {
    it('无选区悬停单键：只发 setNotes，不产出 setSelection（选区保持为空）', () => {
      expect(execMirrorOps({ notes: [single(1, 2)], selectedItems: [], beatDisplay: 4, hit: noteSel(0)[0] }))
        .toEqual([{ t: 'setNotes', notes: [single(1, 4)] }]);
    });

    it('无选区悬停 slideNode：只翻该结点（局部粒度）', () => {
      const ops = execMirrorOps({
        notes: [slide(1, 1, 2, 2)], selectedItems: [], beatDisplay: 4, hit: node(0, 0),
      });
      expect(ops).toHaveLength(1);
      expect(ops[0]!.t).toBe('setNotes');
      expect(((ops[0] as { notes: ChartNote[] }).notes[0] as SlideNote).connections.map(c => c.lane))
        .toEqual([5, 2]);
    });

    it('无选区悬停 slideRegion：按逻辑段翻转（局部粒度）', () => {
      const ops = execMirrorOps({
        notes: [slide(1, 1, 2, 2, 3, 3)], selectedItems: [], beatDisplay: 4, hit: region(0, 1),
      });
      expect(((ops[0] as { notes: ChartNote[] }).notes[0] as SlideNote).connections.map(c => c.lane))
        .toEqual([1, 4, 3]);
    });

    it('无选区悬停第 3 轨自对称 / BPM / 空白：静默无事发生', () => {
      expect(execMirrorOps({ notes: [single(1, 3)], selectedItems: [], beatDisplay: 4, hit: noteSel(0)[0] }))
        .toEqual([]);
      expect(execMirrorOps({ notes: [bpm(0, 120)], selectedItems: [], beatDisplay: 4, hit: noteSel(0)[0] }))
        .toEqual([]);
      expect(execMirrorOps({ notes: [single(1, 3)], selectedItems: [], beatDisplay: 4, hit: null }))
        .toEqual([]);
    });

    it('有选区：忽略 hit 优先翻选区（选区更新口径不变）', () => {
      const notes = [single(1, 2), single(5, 4)];
      expect(execMirrorOps({ notes, selectedItems: noteSel(1), beatDisplay: 4, hit: noteSel(0)[0] }))
        .toEqual([
          { t: 'setSelection', items: noteSel(1) },
          { t: 'setNotes', notes: [single(1, 2), single(5, 2)] },
        ]);
    });
  });

  describe('Ctrl+T / Ctrl+C / Ctrl+X（execDeleteOps / execCopyOps / execCutOps）', () => {
    const notes: ChartNote[] = [single(1, 2), bpm(0, 120), single(4, 3), bpm(6, 150)];

    it('无选区复制单键：只写剪贴板，不产出 setSelection', () => {
      expect(execCopyOps({ notes, selectedItems: [], hit: noteSel(0)[0] }))
        .toEqual([{ t: 'setClipboard', notes: [single(1, 2)] }]);
    });

    it('无选区复制 slideNode：物质化为单颗音符（局部粒度）', () => {
      expect(execCopyOps({ notes: [slide(2, 3, 4, 5)], selectedItems: [], hit: node(0, 1) }))
        .toEqual([{ t: 'setClipboard', notes: [{ type: 'Single', beat: 4, lane: 5, subBeat: 0 }] }]);
    });

    it('无选区复制 slideRegion：按逻辑段写入剪贴板', () => {
      const ops = execCopyOps({ notes: [slide(2, 1, 4, 2, 6, 3)], selectedItems: [], hit: region(0, 0) });
      expect(ops).toHaveLength(1);
      expect(ops[0]!.t).toBe('setClipboard');
      const clip = (ops[0] as { notes: ChartNote[] }).notes;
      expect(clip).toHaveLength(1);
      expect((clip[0] as SlideNote).connections.map(c => c.lane)).toEqual([1, 2]);
    });

    it('无选区复制 / 剪切 BPM 线与空白：静默拦截（不写剪贴板、不移除）', () => {
      expect(execCopyOps({ notes, selectedItems: [], hit: noteSel(1)[0] })).toEqual([]);
      expect(execCutOps({ notes, selectedItems: [], hit: noteSel(1)[0] })).toEqual([]);
      expect(execCopyOps({ notes, selectedItems: [], hit: null })).toEqual([]);
      expect(execCutOps({ notes, selectedItems: [], hit: null })).toEqual([]);
    });

    it('无选区剪切单键：setNotes + setClipboard，不产出 setSelection', () => {
      expect(execCutOps({ notes, selectedItems: [], hit: noteSel(0)[0] })).toEqual([
        { t: 'setNotes', notes: [bpm(0, 120), single(4, 3), bpm(6, 150)] },
        { t: 'setClipboard', notes: [single(1, 2)] },
      ]);
    });

    it('无选区剪切 slideNode：端点退化为单键写回，剪贴板记该结点', () => {
      expect(execCutOps({ notes: [slide(2, 3, 4, 5)], selectedItems: [], hit: node(0, 1) })).toEqual([
        { t: 'setNotes', notes: [{ type: 'Single', beat: 2, lane: 3, subBeat: 0 }] },
        { t: 'setClipboard', notes: [{ type: 'Single', beat: 4, lane: 5, subBeat: 0 }] },
      ]);
    });

    it('无选区剪切 slideRegion：拆段写回，剪贴板记该逻辑段', () => {
      const ops = execCutOps({ notes: [slide(2, 1, 4, 2, 6, 3)], selectedItems: [], hit: region(0, 0) });
      expect(ops).toHaveLength(2);
      expect((ops[0] as { notes: ChartNote[] }).notes.map(n => n.type)).toEqual(['Single', 'Slide']);
      const clip = (ops[1] as { notes: ChartNote[] }).notes;
      expect((clip[0] as SlideNote).connections.map(c => c.lane)).toEqual([1, 2]);
    });

    it('无选区删除单键：只发 setNotes，不产出 setSelection', () => {
      expect(execDeleteOps({ notes, selectedItems: [], hit: noteSel(0)[0] }))
        .toEqual([{ t: 'setNotes', notes: [bpm(0, 120), single(4, 3), bpm(6, 150)] }]);
    });

    it('无选区删除 slideRegion：拆段写回（局部粒度）', () => {
      const ops = execDeleteOps({ notes: [slide(2, 1, 4, 2, 6, 3)], selectedItems: [], hit: region(0, 0) });
      expect(ops).toHaveLength(1);
      expect((ops[0] as { notes: ChartNote[] }).notes.map(n => n.type)).toEqual(['Single', 'Slide']);
    });

    it('无选区删除 slideNode：中间结点原位转 hidden（局部粒度）', () => {
      const ops = execDeleteOps({ notes: [slide(2, 1, 4, 2, 6, 3)], selectedItems: [], hit: node(0, 1) });
      expect(ops).toHaveLength(1);
      const out = (ops[0] as { notes: ChartNote[] }).notes[0] as SlideNote;
      expect(out.type).toBe('Slide');
      expect(out.connections.map(c => !!c.hidden)).toEqual([false, true, false]);
    });

    it('无选区删除 BPM 线放行（普通态 hoverItem 跳过 BPM；删除态 / 右键亮红才可达）', () => {
      expect(execDeleteOps({ notes, selectedItems: [], hit: noteSel(3)[0] }))
        .toEqual([{ t: 'setNotes', notes: [single(1, 2), bpm(0, 120), single(4, 3)] }]);
    });

    it('有选区：忽略 hit，按原选区口径执行（复制保留选区 / 删除剪切清空）', () => {
      const hit = noteSel(2)[0];
      expect(execCopyOps({ notes, selectedItems: noteSel(0), hit })).toEqual([
        { t: 'setClipboard', notes: [single(1, 2)] },
        { t: 'setSelection', items: noteSel(0) },
      ]);
      expect(execCutOps({ notes, selectedItems: noteSel(0), hit })).toEqual([
        { t: 'setNotes', notes: [bpm(0, 120), single(4, 3), bpm(6, 150)] },
        { t: 'setClipboard', notes: [single(1, 2)] },
        { t: 'setSelection', items: [] },
      ]);
      expect(execDeleteOps({ notes, selectedItems: noteSel(0), hit })).toEqual([
        { t: 'setNotes', notes: [bpm(0, 120), single(4, 3), bpm(6, 150)] },
        { t: 'setSelection', items: [] },
      ]);
    });

    it('issue 285 #4：resolveActionTargets 不展开整条滑条，全 hidden 退化滑条可被右键点删正常移除', () => {
      const hiddenSlide: ChartNote = {
        type: 'Slide',
        connections: [
          { beat: 1, lane: 1, hidden: true },
          { beat: 2, lane: 2, hidden: true },
        ],
      };
      const notesWithHidden = [hiddenSlide, single(4, 3)];
      const sel = noteSel(0, 1);
      const targets = resolveActionTargets(noteSel(1)[0], sel);
      expect(targets).toEqual(sel);
      expect(actionOnTargetsOps('delete', notesWithHidden, targets)).toEqual([
        { t: 'setNotes', notes: [] },
        { t: 'setSelection', items: [] },
      ]);
    });
  });
});
