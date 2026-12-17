// issue 09 S2 / ADR-0009 §3：曲线工具锁测——按下仲裁（画笔优先）、画笔采样（beat 单调硬约束）、
// 单击矩阵 curve 行（链式放置 / 草稿完整性 / 点段重应用 / 框选同源组合）。
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { repoRoot } from '@/tests/support/source';
import type { ChartNote, SlideNote, SelectionItem } from '@/src/chart/types';
import { ChartGeometry } from '@/src/chart/geometry/ChartGeometry';
import {
  resolvePressIntent, resolveReleaseIntent, penAppendSamples,
  penMaxBeatsForCanvasDy, resolvePenStroke, finalizePenStrokeCommit,
} from '@/src/chart/editing/CanvasGesture';

/** issue 112：松手落子 = 轨迹裁决 + 网格吸附（预览不走此路径） */
function commitPenStroke(
  start: { beat: number; lane: number },
  samples: { beat: number; lane: number }[],
  dir: 0 | 1 | -1,
  release: { beat: number; lane: number },
  beatDisplay: number,
) {
  const raw = resolvePenStroke(start, samples, dir, release);
  return raw ? finalizePenStrokeCommit(start, raw, beatDisplay) : null;
}
import { clickOps, boxSelectOps } from '@/src/chart/editing/ToolActionMatrix';
import {
  DEFAULT_CURVE_CONFIG, DEFAULT_LAST_TEMPLATE_ID, TEMPLATE_CATEGORY_FILTERS,
  curveBoxGhostNotes, curveChainClickOps, execCurveOps, normalizeCurveConfig, placeSpanWithCombination,
  resolveLastTemplateId, spanParamFromCurveConfig, type CurveConfig, type CurveDraft,
} from '@/src/chart/editing/CurveTool';
import { effectiveSpanParams, countVisibleNodes, regenerateSpan } from '@/src/chart/editing/SpanCurve';
import { shapeTemplateById } from '@/src/chart/editing/ShapeTemplates';
import { mirrorNote } from '@/src/chart/editing/NoteEditing';
import { mirrorLane } from '@/src/chart/editing/NoteEditing';
import { combineSelectionIntoSlide } from '@/src/chart/editing/SlideCombination';
import { projectedSlideSpans, regionIdentity } from '@/src/chart/editing/SlideSegments';

const CFG: CurveConfig = { family: 'quad', type: 'in', precision: 16 };

/** 单测几何：直接构造 SnapPos/命中，避免真实 geometry 依赖（矩阵是纯调度层） */
const bpmAt0 = { type: 'BPM' as const, beat: 0, bpm: 120 };
const input = (over: Partial<Parameters<typeof clickOps>[0]>) => clickOps({
  tool: 'curve', notes: [bpmAt0], hit: null, pos: null, slideBuffer: null,
  lastBpm: 120, clipboard: [], chartEndBeat: 16, beatDisplay: 4, selectedItems: [],
  curveDraft: null, curveConfig: CFG, ...over,
});

describe('issue 09 · 按下仲裁：曲线工具态 = 画笔优先（ADR-0008 §2 例外的手势侧）', () => {
  const bpm120 = [{ beat: 0, bpm: 120 }];
  const TEST_SURFACE = { w: 750, h: 900 };
  const geometry = new ChartGeometry(bpm120, { endBeat: 100 } , TEST_SURFACE);
  const viewport = { scrollX: 0, scrollY: 0, scale: 1 };
  const at = (lane: number, beat: number) =>
    geometry.virtualToCanvas(
      geometry.noteVirtualX(lane),
      geometry.noteVirtualY(beat, 0, viewport.scale, 4),
      viewport,
    );
  const base = { shiftKey: false, onMarker: false, viewport, chartEndBeat: 100 };

  it('无 Shift 按下 = 画笔起手（合法落点，音符上也可画）', () => {
    const p = at(3, 2);
    const intent = resolvePressIntent({ ...base, cx: p.x, cy: p.y, armedTool: 'curve', deps: { geometry, viewport, beatDisplay: 4, notes: [] }, selectedItems: [] });
    expect(intent.kind).toBe('pen');
  });

  it('无 Shift 但命中 ∈ 选区 → 不启画笔（留给单击整片组合）', () => {
    const notes: ChartNote[] = [
      { type: 'Single', beat: 2, lane: 3, subBeat: 0 },
      { type: 'Single', beat: 3, lane: 4, subBeat: 0 },
    ];
    const p = at(3, 2);
    const intent = resolvePressIntent({
      ...base, cx: p.x, cy: p.y, armedTool: 'curve',
      deps: { geometry, viewport, beatDisplay: 4, notes },
      selectedItems: [{ kind: 'note', noteIndex: 0 }, { kind: 'note', noteIndex: 1 }],
    });
    expect(intent.kind).toBe('marquee');
  });

  it('issue 254：Ctrl+左键整条选中（{kind:note}）后点端点 → 不启画笔', () => {
    const notes: ChartNote[] = [
      bpmAt0,
      { type: 'Slide', connections: [{ beat: 2, lane: 3 }, { beat: 6, lane: 5 }] },
    ];
    const p = at(3, 2);
    const intent = resolvePressIntent({
      ...base, cx: p.x, cy: p.y, armedTool: 'curve',
      deps: { geometry, viewport, beatDisplay: 4, notes },
      selectedItems: [{ kind: 'note', noteIndex: 1 }],
    });
    expect(intent.kind).toBe('marquee');
  });

  it('Shift 按下交还既有仲裁：音符上 = 拖拽（移动逃生口不受影响）', () => {
    const notes: ChartNote[] = [{ type: 'Single', beat: 2, lane: 3, subBeat: 0 }];
    const p = at(3, 2);
    const intent = resolvePressIntent({ ...base, cx: p.x, cy: p.y, shiftKey: true, armedTool: 'curve', deps: { geometry, viewport, beatDisplay: 4, notes }, selectedItems: [] });
    expect(intent.kind).toBe('drag');
  });

  it('Shift + 空白 = 框选（Shift+拖保留框选，ADR-0008 §2 例外）', () => {
    const p = at(3, 8); // 空白（无音符）
    const intent = resolvePressIntent({ ...base, cx: p.x, cy: p.y, shiftKey: true, armedTool: 'curve', deps: { geometry, viewport, beatDisplay: 4, notes: [] } });
    expect(intent.kind).toBe('marquee');
  });

  it('起点标记线上按下 = 框选（画笔不起）', () => {
    const p = at(3, 2);
    const intent = resolvePressIntent({ ...base, cx: p.x, cy: p.y, onMarker: true, armedTool: 'curve', deps: { geometry, viewport, beatDisplay: 4, notes: [] } });
    expect(intent.kind).toBe('marquee');
  });

  // issue 282：草稿态第二击不是起笔 —— 无 Shift、未点中选区/标记线时按 curveClick 处理
  it('有 curveDraft 时无 Shift 按下 ≠ pen（走 curveClick，带锁定落点）', () => {
    const p = at(3, 2);
    const intent = resolvePressIntent({
      ...base, cx: p.x, cy: p.y, armedTool: 'curve', hasCurveDraft: true,
      deps: { geometry, viewport, beatDisplay: 4, notes: [] }, selectedItems: [],
    });
    expect(intent.kind).toBe('curveClick');
    if (intent.kind === 'curveClick') {
      expect(intent.pos).toMatchObject({ lane: 3, beat: 2 });
    }
  });

  it('有 curveDraft 但落点非法（轨道外）→ curveClick 且锁定落点 null（交给单击路径清草稿）', () => {
    const { trackBgX } = geometry.trackGeometry(viewport.scale);
    const intent = resolvePressIntent({
      ...base, cx: trackBgX - 5, cy: 20, armedTool: 'curve', hasCurveDraft: true,
      deps: { geometry, viewport, beatDisplay: 4, notes: [] }, selectedItems: [],
    });
    expect(intent.kind).toBe('curveClick');
    if (intent.kind === 'curveClick') expect(intent.pos).toBeNull();
  });

  it('有 curveDraft 但 Shift 按下 → 交还既有仲裁（空白 = 框选，不起画笔）', () => {
    const p = at(3, 8);
    const intent = resolvePressIntent({
      ...base, cx: p.x, cy: p.y, shiftKey: true, armedTool: 'curve', hasCurveDraft: true,
      deps: { geometry, viewport, beatDisplay: 4, notes: [] }, selectedItems: [],
    });
    expect(intent.kind).toBe('marquee');
  });

  it('有 slideBuffer 而无 curveDraft → 仍为 pen（Q9 只判 curveDraft）', () => {
    const p = at(3, 2);
    const intent = resolvePressIntent({
      ...base, cx: p.x, cy: p.y, armedTool: 'curve', hasCurveDraft: false,
      deps: { geometry, viewport, beatDisplay: 4, notes: [] }, selectedItems: [],
    });
    expect(intent.kind).toBe('pen');
  });
});

describe('issue 09 · 画笔采样（beat 单调 = 数据模型硬约束；方向锁定）', () => {
  it('按步长追加：beat 恰落在 k·step 栅格，lane 线性插值（首采样锁定正向）', () => {
    const { samples: out, dir } = penAppendSamples({ beat: 1, lane: 0 }, { beat: 1.5, lane: 3 }, 0.25, 0);
    expect(out.map((p) => p.beat)).toEqual([1.25, 1.5]);
    expect(out[0]!.lane).toBeCloseTo(1.5, 12);
    expect(out[1]!.lane).toBeCloseTo(3, 12);
    expect(dir).toBe(1);
  });

  it('方向锁定后光标回退 → 不追加（中途回头不可表达，验收 #4）', () => {
    expect(penAppendSamples({ beat: 2, lane: 1 }, { beat: 1.5, lane: 5 }, 0.25, 1).samples).toEqual([]);
    expect(penAppendSamples({ beat: 2, lane: 1 }, { beat: 2, lane: 5 }, 0.25, 1).samples).toEqual([]);
  });

  it('倒向笔画（验收 #4）：首采样锁 -1，采样 beat 降序；未落首采样前不锁方向', () => {
    const { samples: out, dir } = penAppendSamples({ beat: 2, lane: 0 }, { beat: 1.5, lane: 3 }, 0.25, 0);
    expect(dir).toBe(-1);
    expect(out.map((p) => p.beat)).toEqual([1.75, 1.5]);
    expect(out[0]!.lane).toBeCloseTo(1.5, 12);
    // 已锁倒向后，向前移动不采样
    expect(penAppendSamples({ beat: 1.5, lane: 3 }, { beat: 2, lane: 1 }, 0.25, -1).samples).toEqual([]);
    // 尚未落采样（|delta| < step）→ 方向保持未定
    expect(penAppendSamples({ beat: 1, lane: 0 }, { beat: 1.1, lane: 2 }, 0.25, 0)).toEqual({ samples: [], dir: 0 });
    // 纯横向零拍差 → 方向同样保持未定（不得误锁正向 1）
    expect(penAppendSamples({ beat: 1, lane: 0 }, { beat: 1, lane: 2 }, 0.25, 0)).toEqual({ samples: [], dir: 0 });
  });

  it('lane 钳制 0..6（自由段小数但不越界）', () => {
    const { samples: out } = penAppendSamples({ beat: 0, lane: 5 }, { beat: 1, lane: 9 }, 0.5, 0);
    expect(out.every((p) => p.lane >= 0 && p.lane <= 6)).toBe(true);
    expect(out.at(-1)!.lane).toBe(6);
  });
});

describe('issue 106 · 画笔禁止回头（回头不追加 / 回头不改变产出 / 跨层不补点）', () => {
  it('落子终点取「松手吸附拍位」与「最远采样点」中更靠前者 —— 回头不缩短产出', () => {
    const samples = [{ beat: 2.5, lane: 0.2 }, { beat: 3, lane: 0.4 }];
    // 画到 3 拍后手回退到 2.6 拍再松手 → 终点仍是 3（产出不受回头影响）
    expect(resolvePenStroke({ beat: 2, lane: 0 }, samples, 1, { beat: 2.6, lane: 0.9 }))
      .toEqual({
        from: { beat: 2, lane: 0 },
        to: { beat: 3, lane: 0.4 },
        middles: [{ beat: 2.5, lane: 0.2 }],
      });
    // 未回头：松手吸附拍位即终点（放置栅格口径不变）
    expect(resolvePenStroke({ beat: 2, lane: 0 }, samples, 1, { beat: 3.5, lane: 1 })!.to)
      .toEqual({ beat: 3.5, lane: 1 });
  });

  it('上→下 松手越过起点：不再落出非单调点序（旧 fwd 分支漏洞）', () => {
    // 从 5 拍向下画到 3 拍（采样降序），手越过起点回到 6 拍后松手
    const s = resolvePenStroke({ beat: 5, lane: 0 },
      [{ beat: 4.5, lane: 0.3 }, { beat: 3, lane: 0.6 }], -1, { beat: 6, lane: 2 });
    expect(s).not.toBeNull();
    expect(s!.from).toEqual({ beat: 3, lane: 0.6 });   // 低拍端
    expect(s!.to).toEqual({ beat: 5, lane: 0 });       // 高拍端 = 起点
    expect(s!.middles.map((p) => p.beat)).toEqual([4.5]); // 越过起点的松手点不参与
    // 产出 beat 恒单调（升序）
    expect(s!.middles.every((p) => p.beat > s!.from.beat && p.beat < s!.to.beat)).toBe(true);
  });

  it('下→上 松手落在起点之下：按最远点落子（旧实现整笔作废）', () => {
    const s = resolvePenStroke({ beat: 2, lane: 0 },
      [{ beat: 2.5, lane: 0.3 }, { beat: 3, lane: 0.6 }], 1, { beat: 1.5, lane: 2 });
    expect(s).toEqual({
      from: { beat: 2, lane: 0 },
      to: { beat: 3, lane: 0.6 },
      middles: [{ beat: 2.5, lane: 0.3 }],
    });
  });

  it('倒画端点互换、中间采样统一升序；同拍（无净位移）→ 不落子', () => {
    expect(resolvePenStroke({ beat: 5, lane: 0 },
      [{ beat: 4.5, lane: 0.3 }, { beat: 4, lane: 0.6 }], -1, { beat: 4.2, lane: 1 }))
      .toEqual({
        from: { beat: 4, lane: 0.6 },
        to: { beat: 5, lane: 0 },
        middles: [{ beat: 4.5, lane: 0.3 }],
      });
    expect(resolvePenStroke({ beat: 2, lane: 0 }, [], 0, { beat: 2, lane: 3 })).toBeNull();
    // 纯函数：不改入参
    const samples = [{ beat: 2.5, lane: 0.2 }, { beat: 3, lane: 0.4 }];
    resolvePenStroke({ beat: 2, lane: 0 }, samples, 1, { beat: 3.5, lane: 1 });
    expect(samples).toEqual([{ beat: 2.5, lane: 0.2 }, { beat: 3, lane: 0.4 }]);
  });

  it('跨层跳变步：|Δbeat| 超出「本帧 Δy 上限」→ 只接当前光标、不插值补点', () => {
    // 常规帧：Δy 与 Δbeat 自洽（1 拍 ≈ 220px）→ 照常按拍栅格插值
    expect(penAppendSamples({ beat: 3.49, lane: 0 }, { beat: 4.5, lane: 0 }, 0.5, 1, 1.2)
      .samples.map((p) => p.beat)).toEqual([3.99, 4.49]);
    // 跨层帧：拍号跳 3 拍而 Δy 上限只有 0.5 拍 → 只接当前光标（不补 48 个手没画过的点）
    expect(penAppendSamples({ beat: 3.49, lane: 2 }, { beat: 6.5, lane: 2 }, 0.0625, 1, 0.5))
      .toEqual({ samples: [{ beat: 6.5, lane: 2 }], dir: 1 });
  });

  it('跨层判据（penMaxBeatsForCanvasDy）：折返带边界跳号被识别，正常移动不误判', () => {
    // ADR-0010 附录 B 最小复现：120 → -120（beat 5）→ 120（beat 6.5）
    const geometry = new ChartGeometry(
      [{ beat: 0, bpm: 120 }, { beat: 5, bpm: -120 }, { beat: 6.5, bpm: 120 }], { endBeat: 16 } , { w: 750, h: 900 });
    const deps = { geometry, viewport: { scrollX: 0, scrollY: 0, scale: 1 } };
    // 跨层：两端几乎同一个 y（Δy = 2px）却跳了 3 拍 → 上限远小于 3
    expect(penMaxBeatsForCanvasDy(deps, 6.5, 2)).toBeLessThan(0.1);
    // 正常：1 拍 ≈ 220 画布 px → 同样 y 位移的上限必须容得下 1 拍（不误判成跨层）
    expect(penMaxBeatsForCanvasDy(deps, 3.5, 220)).toBeGreaterThan(1);
  });
});

describe('issue 112 · 松手落子方案 B（预览仍走 resolvePenStroke，不经网格量化）', () => {
  it('半格门槛 / 保底吸附 / beatDisplay 联动 / 终点整轨', () => {
    const start = { beat: 2, lane: 0 };
    // 预览：未过半格仍有轨迹（不落子规则不作用于预览）
    expect(resolvePenStroke(start, [], 1, { beat: 2.1, lane: 0 })).not.toBeNull();
    // 松手：位移 0.1 拍 < 半格 0.125 → 取消
    expect(commitPenStroke(start, [], 1, { beat: 2.1, lane: 0 }, 4)).toBeNull();
    const s = commitPenStroke(start, [], 1, { beat: 2.15, lane: 2.7 }, 4);
    expect(s).not.toBeNull();
    expect(s!.to.beat).toBe(2.25);
    expect(s!.to.beat).toBe(start.beat + 0.25);
    expect(s!.to.lane).toBe(3);
    for (const bd of [1, 2, 4, 8, 16] as const) {
      const half = 0.5 / bd;
      const step = 1 / bd;
      expect(commitPenStroke({ beat: 1, lane: 0 }, [], 1, { beat: 1 + half - 0.02, lane: 0 }, bd)).toBeNull();
      const ok = commitPenStroke({ beat: 1, lane: 0 }, [], 1, { beat: 1 + half + 0.02, lane: 0 }, bd);
      expect(ok!.to.beat).toBeCloseTo(1 + step, 12);
    }
    expect(commitPenStroke({ beat: 1, lane: 0 }, [], 1, { beat: 1.6, lane: 0 }, 1)!.to.beat).toBe(2);
  });
});

describe('issue 09 · 松手结算：画笔优先级', () => {
  it('移动过阈值 + 画笔 = commitPen（未被框选/abort 吞掉）', () => {
    const intent = resolveReleaseIntent({
      e: { button: 0 }, start: { x: 0, y: 0, vx: 0, vy: 0 }, moved: true,
      drag: null, box: null, pen: true,
    });
    expect(intent).toBe('commitPen');
  });
  it('未过阈值 + 画笔 = click（回落锚点放置语义）', () => {
    const intent = resolveReleaseIntent({
      e: { button: 0 }, start: { x: 0, y: 0, vx: 0, vy: 0 }, moved: false,
      drag: null, box: null, pen: true,
    });
    expect(intent).toBe('click');
  });
});

describe('issue 09 · 单击矩阵 curve 行（链式放置）', () => {
  it('第一击 = 挂草稿锚点（不落子）+ 清选区', () => {
    const ops = input({ pos: { beat: 1, lane: 2 } });
    expect(ops).toEqual([
      { t: 'setCurveBuffer', draft: { points: [{ beat: 1, lane: 2, subBeat: 0 }], params: {}, noteIndex: null } },
      { t: 'setSelection', items: [] },
    ]);
  });

  it('第二击 = 落子（烘焙 hidden 采样）+ **清空草稿**（验收补充：放置即收工，不残留续段态）', () => {
    const afterFirst = input({ pos: { beat: 1, lane: 2 } });
    const draft = (afterFirst[0] as Extract<typeof afterFirst[0], { t: 'setCurveBuffer' }>).draft!;
    const notes: ChartNote[] = [bpmAt0];
    const second = clickOps({
      tool: 'curve', notes, hit: null, pos: { beat: 3, lane: 4 },
      slideBuffer: null, lastBpm: 120, clipboard: [], chartEndBeat: 16, beatDisplay: 4,
      selectedItems: [], curveDraft: draft, curveConfig: CFG,
    });
    const setNotes = second.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] };
    expect(setNotes.notes).toHaveLength(2);
    const slide = setNotes.notes[1] as SlideNote;
    expect(countVisibleNodes(slide.connections)).toBe(2);
    expect(slide.connections.filter((c) => c.hidden)).toHaveLength(31); // 2 拍 × 1/16 → f=32 → 31 点
    expect(effectiveSpanParams(slide)[0]).toEqual({ kind: 'easing', ...CFG });
    // 落子后草稿清空：下一击永远是新锚点（可直接重叠放置，无需 Esc）
    const buf = second.find((o) => o.t === 'setCurveBuffer') as { t: 'setCurveBuffer'; draft: CurveDraft | null };
    expect(buf.draft).toBeNull();

    // 第三击 = 新锚点（不新增音符、不续段）
    const third = clickOps({
      tool: 'curve', notes: setNotes.notes, hit: null, pos: { beat: 5, lane: 0 },
      slideBuffer: null, lastBpm: 120, clipboard: [], chartEndBeat: 16, beatDisplay: 4,
      selectedItems: [], curveDraft: null, curveConfig: CFG,
    });
    expect(third).toEqual([
      { t: 'setCurveBuffer', draft: { points: [{ beat: 5, lane: 0, subBeat: 0 }], params: {}, noteIndex: null } },
      { t: 'setSelection', items: [] },
    ]);
  });

  it('倒放置（先点后拍再点前拍）= 排序后成条，缓动按排序正向烘焙（验收 #4）', () => {
    const afterFirst = input({ pos: { beat: 3, lane: 4 } }); // 先点后拍
    const draft = (afterFirst[0] as Extract<typeof afterFirst[0], { t: 'setCurveBuffer' }>).draft!;
    const second = input({ notes: [bpmAt0], pos: { beat: 1, lane: 2 }, curveDraft: draft }); // 再点前拍
    const setNotes = second.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] };
    const slide = setNotes.notes[1] as SlideNote;
    expect(slide.connections[0]!.beat).toBe(1);
    expect(slide.connections.at(-1)!.beat).toBe(3);
    expect(slide.connections.filter((c) => c.hidden)).toHaveLength(31);
  });

  it('非法落点点击 = 取消草稿 + 清选区（与滑条锚点取消同语义）', () => {
    const draft: CurveDraft = { points: [{ beat: 1, lane: 2, subBeat: 0 }], params: {}, noteIndex: null };
    const ops = input({ pos: null, curveDraft: draft });
    expect(ops).toEqual([{ t: 'setCurveBuffer', draft: null }, { t: 'setSelection', items: [] }]);
  });

  it('点中段（slideRegion）= 当前配置就地重应用（hidden 重烘焙 + 参数记录），单快照清选区', () => {
    const target: SlideNote = { type: 'Slide', connections: [{ beat: 1, lane: 0 }, { beat: 2, lane: 4 }] };
    const notes: ChartNote[] = [bpmAt0, target];
    const ops = input({
      notes, hit: { kind: 'slideRegion', noteIndex: 1, connIndex: 0 },
      pos: { beat: 9, lane: 0 },
    });
    expect(ops).toHaveLength(2);
    const setNotes = ops[0] as { t: 'setNotes'; notes: ChartNote[] };
    const edited = setNotes.notes[1] as SlideNote;
    expect(edited.connections.filter((c) => c.hidden)).toHaveLength(15);
    expect(effectiveSpanParams(edited)[0]).toEqual({ kind: 'easing', ...CFG });
    expect(ops[1]).toEqual({ t: 'setSelection', items: [] });
  });

  it('点中段走 regionIdentity：非单调导入谱仍按作者轴序数重应用（显示起点下标 ≠ 序数）', () => {
    const target: SlideNote = {
      type: 'Slide',
      connections: [{ beat: 3, lane: 6 }, { beat: 2, lane: 6 }, { beat: 3, lane: 4 }],
    };
    const hitIndex = projectedSlideSpans(target.connections).regions[0]!.connIndex;
    expect(hitIndex).toBe(1);
    expect(regionIdentity(target.connections, hitIndex)?.ordinal).toBe(1);
    const ops = input({
      notes: [bpmAt0, target],
      hit: { kind: 'slideRegion', noteIndex: 1, connIndex: hitIndex },
      pos: { beat: 9, lane: 0 },
    });
    const edited = (ops[0] as { t: 'setNotes'; notes: ChartNote[] }).notes[1] as SlideNote;
    expect(effectiveSpanParams(edited)[1]).toEqual({ kind: 'easing', ...CFG });
    expect(effectiveSpanParams(edited)[0]).toBeUndefined();
  });

  it('框选（Shift+拖）= 与滑条同源组合', () => {
    const notes: ChartNote[] = [
      bpmAt0,
      { type: 'Single', beat: 1, lane: 1, subBeat: 0 },
      { type: 'Single', beat: 2, lane: 2, subBeat: 0 },
    ];
    const ops = boxSelectOps('curve', notes, [{ kind: 'note', noteIndex: 1 }, { kind: 'note', noteIndex: 2 }]);
    const setNotes = ops.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] };
    // 与 combineSelectionIntoSlide 直接调用同源（§4 归一表/排序已另锁）
    const direct = combineSelectionIntoSlide(notes, [{ kind: 'note', noteIndex: 1 }, { kind: 'note', noteIndex: 2 }]);
    expect(setNotes.notes).toEqual(direct.newNotes);
  });
});

describe('issue 09 · curveChainClickOps 边界', () => {
  it('配置恒存在时草稿三击成两段；间隔拍差小于一步的段 = 直线（零 hidden）', () => {
    const notes: ChartNote[] = [bpmAt0];
    const d1: CurveDraft = { points: [{ beat: 1, lane: 0, subBeat: 0 }], params: {}, noteIndex: null };
    const ops = curveChainClickOps(notes, d1, { beat: 1 + 1 / 64, lane: 1, subBeat: 0 }, CFG, 4);
    const setNotes = ops.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] };
    const slide = setNotes.notes[1] as SlideNote;
    expect(slide.connections.filter((c) => c.hidden)).toHaveLength(0);
    expect(slide.connections).toHaveLength(2);
  });
});

describe('issue 09 S4 · 曲线工具 × 模板（templateId 优先）', () => {
  const TPL: CurveConfig = { family: 'sine', type: 'inOut', precision: 16, templateId: 's-curve' };
  const expectedLen = shapeTemplateById('s-curve')!.sample ? shapeTemplateById('s-curve')!.sample!(2).length : shapeTemplateById('s-curve')!.points.length;

  it('第二击落子 = 按模板点列烘焙，参数记 SpanTemplateParam（缓动字段被忽略）', () => {
    const afterFirst = input({ pos: { beat: 1, lane: 2 }, curveConfig: TPL });
    const draft = (afterFirst[0] as Extract<typeof afterFirst[0], { t: 'setCurveBuffer' }>).draft!;
    const ops = input({ notes: [bpmAt0], pos: { beat: 3, lane: 2 }, curveDraft: draft, curveConfig: TPL });
    const setNotes = ops.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] };
    const slide = setNotes.notes[1] as SlideNote;
    const hiddens = slide.connections.filter((c) => c.hidden);
    expect(hiddens.length).toBe(expectedLen);
    // S 形：off 过零两处（t=0.5 处 lane 回到弦上）；两端 off=0
    expect(effectiveSpanParams(slide)[0]).toEqual({ kind: 'template', templateId: 's-curve', precision: 16 });
  });

  it('点已有段 = 应用当前模板（与缓动同一条重应用路径）', () => {
    const target: SlideNote = { type: 'Slide', connections: [{ beat: 1, lane: 0 }, { beat: 3, lane: 0 }] };
    const ops = input({
      notes: [bpmAt0, target],
      hit: { kind: 'slideRegion', noteIndex: 1, connIndex: 0 },
      pos: { beat: 9, lane: 0 },
      curveConfig: TPL,
    });
    const setNotes = ops[0] as { t: 'setNotes'; notes: ChartNote[] };
    const edited = setNotes.notes[1] as SlideNote;
    expect(effectiveSpanParams(edited)[0]).toEqual({ kind: 'template', templateId: 's-curve', precision: 16 });
    expect(edited.connections.filter((c) => c.hidden).length).toBe(expectedLen);
  });

  it('issue 235 · CurveConfig 携带偏向/幅度/段密时完整写入 SpanTemplateParam 并烘焙', () => {
    const rich: CurveConfig = {
      family: 'sine',
      type: 'in',
      precision: 16,
      templateId: 'zigzag',
      templateMirrored: true,
      templateScale: 1.5,
      templateDensity: 2,
    };
    const afterFirst = input({ pos: { beat: 1, lane: 3 }, curveConfig: rich });
    const draft = (afterFirst[0] as Extract<typeof afterFirst[0], { t: 'setCurveBuffer' }>).draft!;
    const ops = input({ notes: [bpmAt0], pos: { beat: 3, lane: 3 }, curveDraft: draft, curveConfig: rich });
    const setNotes = ops.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] };
    const slide = setNotes.notes[1] as SlideNote;
    expect(effectiveSpanParams(slide)[0]).toEqual({
      kind: 'template',
      templateId: 'zigzag',
      precision: 16,
      mirrored: true,
      amplitudeScale: 1.5,
      densityScale: 2,
    });
    // zigzag default 0.45 * 2 lanes * 1.5 = 1.35 → [1.65, 4.35] around center lane 3
    const hiddens = slide.connections.filter((c) => c.hidden);
    expect(Math.max(...hiddens.map((c) => c.lane))).toBeCloseTo(4.35, 6);
    expect(Math.min(...hiddens.map((c) => c.lane))).toBeCloseTo(1.65, 6);
  });

  it('issue 240 · spanParamFromCurveConfig 按模板能力裁剪无效通用项并透传非默认 extra', () => {
    const baseCfg: CurveConfig = {
      family: 'sine',
      type: 'in',
      precision: 16,
      templateId: 'step',
      templateMirrored: true,
      templateScale: 1.5,
      templateDensity: 2,
      templateExtras: {
        step: { stepStyle: 'sharp' },
        pulse: { pulsePos: 0 },
      },
    };
    // step 不支持偏向与幅度：mirrored / amplitudeScale 不写入 SpanTemplateParam
    expect(spanParamFromCurveConfig(baseCfg)).toEqual({
      kind: 'template',
      templateId: 'step',
      precision: 16,
      densityScale: 2,
      extra: { stepStyle: 'sharp' },
    });

    // 切去 pulse：按模板 ID 独立读取 pulse 的 extra，且保留偏向与幅度
    expect(spanParamFromCurveConfig({ ...baseCfg, templateId: 'pulse' })).toEqual({
      kind: 'template',
      templateId: 'pulse',
      precision: 16,
      mirrored: true,
      amplitudeScale: 1.5,
      densityScale: 2,
      extra: { pulsePos: 0 },
    });

    // 专属参数为默认值时省略 extra
    expect(spanParamFromCurveConfig({
      ...baseCfg,
      templateId: 'pulse',
      templateExtras: { pulse: { pulsePos: 50 } },
    })).toEqual({
      kind: 'template',
      templateId: 'pulse',
      precision: 16,
      mirrored: true,
      amplitudeScale: 1.5,
      densityScale: 2,
    });
  });

  it('issue 244 · templateBaseline 越界钳进 ±200、按步长 5 吸附；缺省 0', () => {
    expect(DEFAULT_CURVE_CONFIG.templateBaseline).toBe(0);
    expect(normalizeCurveConfig({}).templateBaseline).toBe(0);
    expect(normalizeCurveConfig({ templateBaseline: 999 }).templateBaseline).toBe(200);
    expect(normalizeCurveConfig({ templateBaseline: -203 }).templateBaseline).toBe(-200);
    expect(normalizeCurveConfig({ templateBaseline: 37 }).templateBaseline).toBe(35);
    expect(normalizeCurveConfig({ templateBaseline: 38 }).templateBaseline).toBe(40);
    expect(normalizeCurveConfig({ templateBaseline: Number.NaN }).templateBaseline).toBe(0);
    expect(normalizeCurveConfig({ templateBaseline: '100' }).templateBaseline).toBe(0);
  });

  it('issue 242 · 模板分类白名单与上次模板解析：缺省/非法回落、旧设置按生效模板迁移', () => {
    expect(TEMPLATE_CATEGORY_FILTERS).toEqual(['all', 'smooth', 'rhythm', 'special']);
    expect(normalizeCurveConfig({ templateCategory: 'rhythm' }).templateCategory).toBe('rhythm');
    expect(normalizeCurveConfig({ templateCategory: 'all' }).templateCategory).toBe('all');
    expect(normalizeCurveConfig({ templateCategory: 'ghost' }).templateCategory).toBe('all');

    expect(resolveLastTemplateId({ lastTemplateId: 'gluten-comb' })).toBe('gluten-comb');
    // 242 之前只落 templateId：它同时就是「上次选用的」，不能丢回 S 形
    expect(resolveLastTemplateId({ templateId: 'arc' })).toBe('arc');
    expect(resolveLastTemplateId({ lastTemplateId: 'ghost', templateId: 'arc' })).toBe('arc');
    expect(resolveLastTemplateId({})).toBe(DEFAULT_LAST_TEMPLATE_ID);
    expect(normalizeCurveConfig({ templateId: 'wave' }).lastTemplateId).toBe('wave');
  });

  it('issue 244 · 切模板不归零：六款双侧摆动模板读到同一个单值', () => {
    for (const templateId of ['zigzag', 'damped', 'gluten-spindle', 'gluten-saw', 'chain-square', 'chain-alt']) {
      expect(spanParamFromCurveConfig({
        family: 'sine', type: 'in', precision: 16, templateId, templateBaseline: 100,
      }), templateId).toEqual({
        kind: 'template', templateId, precision: 16, extra: { baseline: 100 },
      });
    }
  });

  it('issue 244 · 默认 0 不写进 SpanParam；未声明基线的模板也不写', () => {
    expect(spanParamFromCurveConfig({
      family: 'sine', type: 'in', precision: 16, templateId: 'zigzag', templateBaseline: 0,
    })).toEqual({ kind: 'template', templateId: 'zigzag', precision: 16 });

    expect(spanParamFromCurveConfig({
      family: 'sine', type: 'in', precision: 16, templateId: 'pulse', templateBaseline: 100,
    })).toEqual({ kind: 'template', templateId: 'pulse', precision: 16 });
  });

  it('issue 244 · 旧记忆迁移：优先当前模板，其次按对象键序取第一个非零值，并从 extras 清除', () => {
    const current = normalizeCurveConfig({
      templateId: 'damped',
      templateExtras: {
        zigzag: { baseline: 50 },
        damped: { baseline: -100 },
        pulse: { pulsePos: 25 },
      },
    });
    expect(current.templateBaseline).toBe(-100);
    expect(current.templateExtras).toEqual({ pulse: { pulsePos: 25 } });

    // 当前模板没有基线记忆（尖刺不声明）→ 按键序取第一个非零值
    const byKeyOrder = normalizeCurveConfig({
      templateId: 'pulse',
      templateExtras: {
        'gluten-saw': { baseline: 35 },
        'chain-alt': { baseline: 100 },
        pulse: { pulsePos: 25 },
      },
    });
    expect(byKeyOrder.templateBaseline).toBe(35);
    expect(byKeyOrder.templateExtras).toEqual({ pulse: { pulsePos: 25 } });

    // 只剩基线记忆 → templateExtras 整体退场
    const onlyBaseline = normalizeCurveConfig({
      templateId: 'zigzag',
      templateExtras: { zigzag: { baseline: 60 } },
    });
    expect(onlyBaseline.templateBaseline).toBe(60);
    expect(onlyBaseline.templateExtras).toBeUndefined();

    // 新字段优先于旧记忆
    expect(normalizeCurveConfig({
      templateId: 'zigzag',
      templateBaseline: -50,
      templateExtras: { zigzag: { baseline: 100 } },
    })).toMatchObject({ templateBaseline: -50 });

    // 当前模板显式记 0 不阻断「按键序取第一个非零值」
    expect(normalizeCurveConfig({
      templateId: 'zigzag',
      templateExtras: { zigzag: { baseline: 0 }, 'chain-alt': { baseline: 100 } },
    })).toMatchObject({ templateBaseline: 100 });
  });

  it('issue 293 · templateEnvelope 跨模板共享、非法回落 flat、默认不写 SpanParam、剔除 extras 脏 envelope', () => {
    expect(DEFAULT_CURVE_CONFIG.templateEnvelope).toBe('flat');
    expect(normalizeCurveConfig({}).templateEnvelope).toBe('flat');
    for (const env of ['flat', 'fade-out', 'fade-in'] as const) {
      expect(normalizeCurveConfig({ templateEnvelope: env }).templateEnvelope).toBe(env);
    }
    expect(normalizeCurveConfig({ templateEnvelope: 'arch' }).templateEnvelope).toBe('flat');
    expect(normalizeCurveConfig({ templateEnvelope: 'exponential' }).templateEnvelope).toBe('flat');
    expect(normalizeCurveConfig({ templateEnvelope: 123 }).templateEnvelope).toBe('flat');

    // templateExtras 里的脏 envelope 键被剔除
    expect(normalizeCurveConfig({
      templateId: 'zigzag',
      templateExtras: { zigzag: { envelope: 'fade-out', waveShape: 'smooth' } },
    }).templateExtras).toEqual({ zigzag: { waveShape: 'smooth' } });

    // 默认 'flat' 不写入 SpanTemplateParam.extra
    expect(spanParamFromCurveConfig({
      family: 'sine', type: 'in', precision: 16, templateId: 'zigzag', templateEnvelope: 'flat',
    })).toEqual({ kind: 'template', templateId: 'zigzag', precision: 16 });

    // 非默认包络仅写入 5 款支持包络的模板；切模板仍保留配置值但对不支持模板不写入 extra
    for (const templateId of ['zigzag', 'gluten-saw', 'chain-square', 'chain-bead', 'chain-alt']) {
      expect(spanParamFromCurveConfig({
        family: 'sine', type: 'in', precision: 16, templateId, templateEnvelope: 'fade-out',
      }), templateId).toEqual({
        kind: 'template', templateId, precision: 16, extra: { envelope: 'fade-out' },
      });
    }
    for (const templateId of ['pulse', 'gluten-comb', 'damped', 'gluten-spindle', 'step', 'arc']) {
      expect(spanParamFromCurveConfig({
        family: 'sine', type: 'in', precision: 16, templateId, templateEnvelope: 'fade-out',
      }), templateId).toEqual({
        kind: 'template', templateId, precision: 16,
      });
    }
  });
});

describe('issue 09 三轮 · 画笔起手任意位置（重叠绘制起点）', () => {
  it('按在音符/段上（无 Shift）= 画笔起手（重叠绘制起点可重叠；单击语义归 click 路径）', () => {
    const bpm120 = [{ beat: 0, bpm: 120 }];
    const geometry = new ChartGeometry(bpm120, { endBeat: 100 } , { w: 750, h: 900 });
    const viewport = { scrollX: 0, scrollY: 0, scale: 1 };
    const notes: ChartNote[] = [{ type: 'Single', beat: 2, lane: 3, subBeat: 0 }];
    const p = geometry.virtualToCanvas(
      geometry.noteVirtualX(3),
      geometry.noteVirtualY(2, 0, viewport.scale, 4),
      viewport,
    );
    const intent = resolvePressIntent({
      cx: p.x, cy: p.y, armedTool: 'curve', shiftKey: false, onMarker: false,
      deps: { geometry, viewport, beatDisplay: 4, notes },
      selectedItems: [], chartEndBeat: 100,
    });
    expect(intent.kind).toBe('pen');
  });
});

describe('issue 09 三轮 · 两击组合对标普通滑条（端点相接自动合并）', () => {
  const CFG2: CurveConfig = { family: 'sine', type: 'out', precision: 16 };

  it('A→B 放置后，以 B 为锚点再放 B→C → 合并成一条 A→B→C（普通滑条同规则）', () => {
    // 第一条：A(beat1,lane2) → B(beat3,lane4)
    const first = input({ pos: { beat: 1, lane: 2 } });
    const draft = (first[0] as Extract<typeof first[0], { t: 'setCurveBuffer' }>).draft!;
    const placed = input({ notes: [bpmAt0], pos: { beat: 3, lane: 4 }, curveDraft: draft });
    const notesAfter1 = (placed.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] }).notes;
    expect(notesAfter1).toHaveLength(2); // BPM + A→B
    // 第二条：锚点 B(beat3,lane4) → C(beat5,lane0)（换一套缓动配置，验证两段参数各归各）
    const secondAnchor = input({ notes: notesAfter1, pos: { beat: 3, lane: 4 }, curveConfig: CFG2 });
    const draft2 = (secondAnchor[0] as Extract<typeof secondAnchor[0], { t: 'setCurveBuffer' }>).draft!;
    const second = input({ notes: notesAfter1, pos: { beat: 5, lane: 0 }, curveDraft: draft2, curveConfig: CFG2 });
    const notesAfter2 = (second.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] }).notes;
    // 仍是 2 个音符：BPM + 一条合并后的 A→B→C（不新增独立滑条）
    expect(notesAfter2).toHaveLength(2);
    const merged = notesAfter2[1] as SlideNote;
    const visible = merged.connections.filter((c) => !c.hidden);
    expect(visible.map((c) => [c.beat, c.lane])).toEqual([[1, 2], [3, 4], [5, 0]]);
    // 两段参数齐备：span0 = 第一条的配置、span1 = 第二条的配置
    expect(effectiveSpanParams(merged)[0]).toEqual({ kind: 'easing', ...CFG });
    expect(effectiveSpanParams(merged)[1]).toEqual({ kind: 'easing', ...CFG2 });
    // 两段都烘焙了 hidden 采样
    expect(merged.connections.filter((c) => c.hidden).length).toBeGreaterThan(0);
  });

  it('级联合并：A→B 与 C→D 同时存在，放 B→C → 一步合成 A→B→C→D', () => {
    const notes: ChartNote[] = [
      bpmAt0,
      { type: 'Slide', connections: [{ beat: 1, lane: 2, subBeat: 0 }, { beat: 2, lane: 4, subBeat: 0 }] },
      { type: 'Slide', connections: [{ beat: 3, lane: 1, subBeat: 0 }, { beat: 4, lane: 0, subBeat: 0 }] },
    ];
    const anchor = input({ notes, pos: { beat: 2, lane: 4 } });
    const draft = (anchor[0] as Extract<typeof anchor[0], { t: 'setCurveBuffer' }>).draft!;
    const ops = input({ notes, pos: { beat: 3, lane: 1 }, curveDraft: draft });
    const notesAfter = (ops.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] }).notes;
    const slides = notesAfter.filter((n) => n.type === 'Slide') as SlideNote[];
    expect(slides).toHaveLength(1);
    const visible = slides[0]!.connections.filter((c) => !c.hidden);
    expect(visible.map((c) => c.beat)).toEqual([1, 2, 3, 4]);
  });

  it('端点不相接 = 独立新滑条（重叠位置合法，普通滑条同口径）', () => {
    const existing: SlideNote = { type: 'Slide', connections: [{ beat: 1, lane: 2, subBeat: 0 }, { beat: 2, lane: 3, subBeat: 0 }] };
    const notes: ChartNote[] = [bpmAt0, existing];
    const anchor = input({ notes, pos: { beat: 4, lane: 0 } });
    const draft = (anchor[0] as Extract<typeof anchor[0], { t: 'setCurveBuffer' }>).draft!;
    const ops = input({ notes, pos: { beat: 5, lane: 1 }, curveDraft: draft });
    const notesAfter = (ops.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] }).notes;
    expect(notesAfter.filter((n) => n.type === 'Slide')).toHaveLength(2);
  });

  it('合并方向无关：先放后段 C→B（倒点排序），再以 B 为锚点接 A→B → 合并 A→B→C', () => {
    // 第一条：倒着放 C(3,lane1) → B(2,lane4)：排序成 B→C
    const first = input({ pos: { beat: 3, lane: 1 } });
    const draft = (first[0] as Extract<typeof first[0], { t: 'setCurveBuffer' }>).draft!;
    const placed = input({ notes: [bpmAt0], pos: { beat: 2, lane: 4 }, curveDraft: draft });
    const notesAfter1 = (placed.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] }).notes;
    // 第二条：A(1,lane2) → B(2,lane4)：链尾接既有滑条头
    const anchor = input({ notes: notesAfter1, pos: { beat: 1, lane: 2 } });
    const draft2 = (anchor[0] as Extract<typeof anchor[0], { t: 'setCurveBuffer' }>).draft!;
    const second = input({ notes: notesAfter1, pos: { beat: 2, lane: 4 }, curveDraft: draft2 });
    const notesAfter2 = (second.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] }).notes;
    const slides = notesAfter2.filter((n) => n.type === 'Slide') as SlideNote[];
    expect(slides).toHaveLength(1);
    const visible = slides[0]!.connections.filter((c) => !c.hidden);
    expect(visible.map((c) => c.beat)).toEqual([1, 2, 3]);
  });
});

describe('issue 09 S3 补 · 镜像 = 解析段缓动型翻转（ADR-0009 §4 真镜像）', () => {
  it('In↔Out / In-Out↔Out-In（族不变）；模板段与无参数段不动', () => {
    const notes: ChartNote[] = [{
      type: 'Slide',
      connections: [
        { beat: 1, lane: 0, subBeat: 0 },
        { beat: 2, lane: 6, subBeat: 0, hidden: true },
        { beat: 3, lane: 3, subBeat: 0 },
      ],
      spanParams: {
        visibleCount: 2,
        bySpan: {
          0: { kind: 'easing', family: 'quad', type: 'in', precision: 16 },
          1: { kind: 'easing', family: 'sine', type: 'outIn', precision: 32 },
        },
      },
    }];
    const out = mirrorNote(notes[0]!) as SlideNote;
    // 点集镜像
    expect(out.connections.every(c => c.lane === mirrorLane((notes[0] as SlideNote).connections.find(x => x.beat === c.beat)!.lane))).toBe(true);
    // 参数型翻转、族/精度不变
    expect(out.spanParams?.bySpan[0]).toEqual({ kind: 'easing', family: 'quad', type: 'in', precision: 16 });
    expect(out.spanParams?.bySpan[1]).toEqual({ kind: 'easing', family: 'sine', type: 'outIn', precision: 32 });
    // 模板段原样
    const withTpl: ChartNote[] = [{
      type: 'Slide',
      connections: [{ beat: 1, lane: 0, subBeat: 0 }, { beat: 2, lane: 6, subBeat: 0 }],
      spanParams: { visibleCount: 2, bySpan: { 0: { kind: 'template', templateId: 's-curve' } } },
    }];
    const out2 = mirrorNote(withTpl[0]!) as SlideNote;
    expect(out2.spanParams?.bySpan[0]).toEqual({ kind: 'template', templateId: 's-curve', mirrored: true });
  });
});

// ───────────────────────── issue 09 验收反馈轮（2026-09-13） ─────────────────────────

describe('issue 09 验收 #4 · 两击直放：倒放置排序 / 同位取消', () => {
  it('首段倒点（先点后拍再点前拍）= 排序后成条，缓动按排序正向烘焙（对标滑条两击）', () => {
    const anchor: CurveDraft = { points: [{ beat: 3, lane: 4, subBeat: 0 }], params: {}, noteIndex: null };
    const ops = curveChainClickOps([bpmAt0], anchor, { beat: 1, lane: 2, subBeat: 0 }, CFG, 4);
    const setNotes = ops.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] };
    const slide = setNotes.notes[1] as SlideNote;
    // connections 升序（排序生效），hidden 照常烘焙（2 拍 × 1/16 → 31 点）
    expect(slide.connections[0]!.beat).toBe(1);
    expect(slide.connections.at(-1)!.beat).toBe(3);
    expect(slide.connections.filter((c) => c.hidden)).toHaveLength(31);
    // 放置即收工：草稿清空（验收补充：不残留续段态）
    const buf = ops.find((o) => o.t === 'setCurveBuffer') as { t: 'setCurveBuffer'; draft: CurveDraft | null };
    expect(buf.draft).toBeNull();
  });

  it('与锚点同拍位（不看 lane）= 取消草稿（对标滑条两击同位取消）', () => {
    const anchor: CurveDraft = { points: [{ beat: 3, lane: 4, subBeat: 0 }], params: {}, noteIndex: null };
    const ops = curveChainClickOps([bpmAt0], anchor, { beat: 3, lane: 1, subBeat: 0 }, CFG, 4);
    expect(ops).toEqual([
      { t: 'setCurveBuffer', draft: null },
      { t: 'setSelection', items: [] },
    ]);
  });
});

describe('issue 09 验收 #7 · 曲线框选 = 组合 + 全部段应用（curveBoxOps）', () => {
  it('组合后对产物滑条每个逻辑段应用当前配置（多段全被覆盖）', () => {
    const notes: ChartNote[] = [
      bpmAt0,
      { type: 'Single', beat: 1, lane: 1, subBeat: 0 },
      { type: 'Single', beat: 2, lane: 2, subBeat: 0 },
      { type: 'Single', beat: 3, lane: 0, subBeat: 0 },
    ];
    const ops = boxSelectOps('curve', notes,
      [{ kind: 'note', noteIndex: 1 }, { kind: 'note', noteIndex: 2 }, { kind: 'note', noteIndex: 3 }],
      [], CFG, 4);
    const setNotes = ops.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] };
    const slide = setNotes.notes.find((n) => n.type === 'Slide') as SlideNote;
    expect(slide).toBeTruthy();
    // 组合出的 2 段全部拿到参数（3 可见结点 → 2 段）
    expect(Object.keys(effectiveSpanParams(slide)).sort()).toEqual(['0', '1']);
    expect(slide.connections.filter((c) => c.hidden).length).toBeGreaterThan(0);
    // 单快照 + 清选区
    expect(ops.some((o) => o.t === 'setSelection' && o.items.length === 0)).toBe(true);
  });

  it('无可组合（单条已有滑条被框）= 退化为纯批量应用（整条每段覆盖，含已有缓动段）', () => {
    const target: SlideNote = {
      type: 'Slide',
      connections: [
        { beat: 1, lane: 0 }, { beat: 2, lane: 3, hidden: true }, { beat: 3, lane: 0 },
      ],
      spanParams: { visibleCount: 2, bySpan: { 0: { kind: 'easing', family: 'sine', type: 'inOut', precision: 32 } } },
    };
    const notes: ChartNote[] = [bpmAt0, target];
    const ops = boxSelectOps('curve', notes,
      [{ kind: 'slideRegion', noteIndex: 1, connIndex: 0 }], [], CFG, 4);
    const setNotes = ops.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] };
    const edited = setNotes.notes[1] as SlideNote;
    expect(effectiveSpanParams(edited)[0]).toEqual({ kind: 'easing', ...CFG });
    expect(edited.connections.filter((c) => c.hidden)).toHaveLength(31); // 2 拍 × 1/16
  });

  it('框内既无可组合来源也无滑条 = 无事发生（空 op）', () => {
    const notes: ChartNote[] = [bpmAt0, { type: 'Single', beat: 1, lane: 1, subBeat: 0 }];
    expect(boxSelectOps('curve', notes, [{ kind: 'note', noteIndex: 1 }], [], CFG, 4)).toEqual([]);
  });
});

describe('issue 09 验收 #9 · 执行-曲线（execCurveOps，Shift+W）', () => {
  it('选区 ≥2 = 组合 + 全部段应用（与框选同源）', () => {
    const notes: ChartNote[] = [
      bpmAt0,
      { type: 'Single', beat: 1, lane: 1, subBeat: 0 },
      { type: 'Single', beat: 2, lane: 2, subBeat: 0 },
    ];
    const ops = execCurveOps({
      notes, selectedItems: [{ kind: 'note', noteIndex: 1 }, { kind: 'note', noteIndex: 2 }],
      cursor: { beat: 2, lane: 2 }, chartEndBeat: 16, beatDisplay: 4,
      lastBpm: 120, clipboard: [], curveDraft: null, curveConfig: CFG, hit: null,
    });
    const setNotes = ops.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] };
    const slide = setNotes.notes.find((n) => n.type === 'Slide') as SlideNote;
    expect(Object.keys(effectiveSpanParams(slide))).toEqual(['0']);
  });

  it('无选区 + 光标在空白 = 与单击同源（挂锚点/续段，共用 curveDraft）', () => {
    const ops = execCurveOps({
      notes: [bpmAt0], selectedItems: [], cursor: { beat: 2, lane: 3 }, chartEndBeat: 16, beatDisplay: 4,
      lastBpm: 120, clipboard: [], curveDraft: null, curveConfig: CFG, hit: null,
    });
    expect(ops).toEqual([
      { t: 'setCurveBuffer', draft: { points: [{ beat: 2, lane: 3, subBeat: 0 }], params: {}, noteIndex: null } },
      { t: 'setSelection', items: [] },
    ]);
  });

  it('无选区 + 光标悬停在段上 = 重应用当前配置（与点段单击同语义）', () => {
    const target: SlideNote = { type: 'Slide', connections: [{ beat: 1, lane: 0 }, { beat: 2, lane: 4 }] };
    const ops = execCurveOps({
      notes: [bpmAt0, target], selectedItems: [], cursor: { beat: 9, lane: 0 }, chartEndBeat: 16, beatDisplay: 4,
      lastBpm: 120, clipboard: [], curveDraft: null, curveConfig: CFG,
      hit: { kind: 'slideRegion', noteIndex: 1, connIndex: 0 },
    });
    const setNotes = ops.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] };
    const edited = setNotes.notes[1] as SlideNote;
    expect(effectiveSpanParams(edited)[0]).toEqual({ kind: 'easing', ...CFG });
  });

  it('光标不在画布（cursor=null）= 无事发生（§3 惯例，不清选区）', () => {
    expect(execCurveOps({
      notes: [bpmAt0], selectedItems: [], cursor: null, chartEndBeat: 16, beatDisplay: 4,
      lastBpm: 120, clipboard: [], curveDraft: null, curveConfig: CFG, hit: null,
    })).toEqual([]);
  });
});

describe('issue 275 · 点/悬停既有滑条段（草稿优先、无变化不发 setNotes、轨外段执行键）', () => {
  const target: SlideNote = { type: 'Slide', connections: [{ beat: 1, lane: 0 }, { beat: 2, lane: 4 }] };
  const regionHit = { kind: 'slideRegion' as const, noteIndex: 1, connIndex: 0 };

  it('已挂首击锚点时第二击落在既有滑条段上 = 两击成条并清草稿，不改写下方既有段', () => {
    const draft: CurveDraft = { points: [{ beat: 4, lane: 2, subBeat: 0 }], params: {}, noteIndex: null };
    const ops = input({
      notes: [bpmAt0, target], hit: regionHit, pos: { beat: 6, lane: 5 }, curveDraft: draft,
    });
    const setNotes = ops.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] };
    const slides = setNotes.notes.filter((n) => n.type === 'Slide') as SlideNote[];
    expect(slides).toHaveLength(2);
    // 下方的既有滑条原样保留（没有被按当前配置重烘焙）
    expect(slides[0]).toEqual(target);
    // 第二击 = 草稿锚点 → 光标落点成条，参数 = 当前配置
    const made = slides[1]!;
    expect(made.connections[0]).toMatchObject({ beat: 4, lane: 2 });
    expect(made.connections.at(-1)).toMatchObject({ beat: 6, lane: 5 });
    expect(effectiveSpanParams(made)[0]).toEqual({ kind: 'easing', ...CFG });
    expect(ops).toContainEqual({ t: 'setCurveBuffer', draft: null });
  });

  it('无草稿锚点时对已具相同参数的段重复点击 = 只清选区、不发 setNotes（保 pristine）', () => {
    const seeded = regenerateSpan(target, 0, spanParamFromCurveConfig(CFG), 4);
    const ops = input({
      notes: [bpmAt0, seeded], hit: regionHit, pos: { beat: 9, lane: 0 }, curveDraft: null,
    });
    expect(ops).toEqual([{ t: 'setSelection', items: [] }]);
  });

  it('Shift+W 在轨外大弧段上（cursor=null）但命中合法 slideRegion = 照常重应用', () => {
    const ops = execCurveOps({
      notes: [bpmAt0, target], selectedItems: [], cursor: null, slideBuffer: null,
      chartEndBeat: 16, beatDisplay: 4,
      lastBpm: 120, clipboard: [], curveDraft: null, curveConfig: CFG, hit: regionHit,
    });
    const setNotes = ops.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] };
    const edited = setNotes.notes[1] as SlideNote;
    expect(effectiveSpanParams(edited)[0]).toEqual({ kind: 'easing', ...CFG });
  });
});

describe('issue 276 · 选区批量档的草稿清理与组合后下标（自检 3）', () => {
  it('命中选区内走批量档时清掉挂起的曲线草稿（不留悬空锚点）', () => {
    const notes: ChartNote[] = [
      bpmAt0,
      { type: 'Single', beat: 1, lane: 1, subBeat: 0 },
      { type: 'Single', beat: 2, lane: 2, subBeat: 0 },
    ];
    const draft: CurveDraft = { points: [{ beat: 5, lane: 3, subBeat: 0 }], params: {}, noteIndex: null };
    const ops = input({
      notes, hit: { kind: 'note', noteIndex: 1 }, pos: { beat: 1, lane: 1 }, curveDraft: draft,
      selectedItems: [{ kind: 'note', noteIndex: 1 }, { kind: 'note', noteIndex: 2 }],
    });
    expect(ops.some((o) => o.t === 'setNotes')).toBe(true);
    expect(ops).toContainEqual({ t: 'setCurveBuffer', draft: null });
  });

  it('无草稿时批量档不额外发 setCurveBuffer（不制造空 op）', () => {
    const notes: ChartNote[] = [
      bpmAt0,
      { type: 'Single', beat: 1, lane: 1, subBeat: 0 },
      { type: 'Single', beat: 2, lane: 2, subBeat: 0 },
    ];
    const ops = input({
      notes, hit: { kind: 'note', noteIndex: 1 }, pos: { beat: 1, lane: 1 }, curveDraft: null,
      selectedItems: [{ kind: 'note', noteIndex: 1 }, { kind: 'note', noteIndex: 2 }],
    });
    expect(ops.some((o) => o.t === 'setNotes')).toBe(true);
    expect(ops.some((o) => o.t === 'setCurveBuffer')).toBe(false);
  });

  it('issue 279：slideRegion 也是触碰来源——与另一来源同选时整条入链（不再"存活"成第二条）', () => {
    const filler = (beat: number): ChartNote => ({ type: 'Single', beat, lane: 1, subBeat: 0 });
    const touched: SlideNote = {
      type: 'Slide',
      connections: [{ beat: 20, lane: 0, subBeat: 0 }, { beat: 24, lane: 4, subBeat: 0 }],
    };
    const notes: ChartNote[] = [
      bpmAt0, filler(2), filler(3), filler(4), filler(5), // 0..4（不被选）
      { type: 'Single', beat: 10, lane: 2, subBeat: 0 },  // 5：可组合来源
      { type: 'Single', beat: 11, lane: 3, subBeat: 0 },  // 6：可组合来源
      filler(12), filler(13),                             // 7 / 8
      touched,                                            // 9：slideRegion 入选 = 触碰来源
    ];
    const items: SelectionItem[] = [
      { kind: 'note', noteIndex: 5 }, { kind: 'note', noteIndex: 6 },
      { kind: 'slideRegion', noteIndex: 9, connIndex: 0 },
    ];
    const ops = boxSelectOps('curve', notes, items, [], CFG, 4);
    const setNotes = ops.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] };
    const slides = setNotes.notes.filter((n) => n.type === 'Slide') as SlideNote[];
    expect(slides).toHaveLength(1); // 来源全部入链，无"未被消耗的既有滑条"
    const combined = slides[0]!;
    expect(combined.connections.filter((c) => !c.hidden).map((c) => [c.beat, c.lane]))
      .toEqual([[10, 2], [11, 3], [20, 0], [24, 4]]);
    // 新连段 + 本次明确选中的既有段（20→24）都刷当前配置
    expect(Object.keys(effectiveSpanParams(combined)).sort()).toEqual(['0', '1', '2']);
  });
});

// issue 278：Shift+W（execCurveOps）选区 ≥2 批量生效时对齐 Ctrl+E / curveToolClickOps 清草稿；
// 无实际变更则保留草稿，用户可继续连点。
describe('issue 278 · execCurveOps 批量档的曲线草稿清理', () => {
  const draft = (): CurveDraft => ({ points: [{ beat: 5, lane: 3, subBeat: 0 }], params: {}, noteIndex: null });

  it('选区 ≥2 且实际产生变更（ops 非空）→ 追加 setCurveBuffer: null', () => {
    const notes: ChartNote[] = [
      bpmAt0,
      { type: 'Single', beat: 1, lane: 1, subBeat: 0 },
      { type: 'Single', beat: 2, lane: 2, subBeat: 0 },
    ];
    const ops = execCurveOps({
      notes, selectedItems: [{ kind: 'note', noteIndex: 1 }, { kind: 'note', noteIndex: 2 }],
      cursor: { beat: 2, lane: 2 }, slideBuffer: null, chartEndBeat: 16, beatDisplay: 4,
      lastBpm: 120, clipboard: [], curveDraft: draft(), curveConfig: CFG, hit: null,
    });
    expect(ops.some((o) => o.t === 'setNotes')).toBe(true);
    expect(ops).toContainEqual({ t: 'setCurveBuffer', draft: null });
  });

  it('选区 ≥2 但无实际变更（ops 为空）→ 保留草稿，不制造清理 op', () => {
    const base: SlideNote = {
      type: 'Slide',
      connections: [{ beat: 20, lane: 0, subBeat: 0 }, { beat: 24, lane: 6, subBeat: 0 }],
    };
    const seeded = regenerateSpan(base, 0, spanParamFromCurveConfig(CFG), 4) as SlideNote;
    const ops = execCurveOps({
      notes: [bpmAt0, seeded],
      selectedItems: [
        { kind: 'slideRegion', noteIndex: 1, connIndex: 0 },
        { kind: 'slideNode', noteIndex: 1, connIndex: 0 },
      ],
      cursor: null, slideBuffer: null, chartEndBeat: 16, beatDisplay: 4,
      lastBpm: 120, clipboard: [], curveDraft: draft(), curveConfig: CFG, hit: null,
    });
    expect(ops).toEqual([]);
  });

  it('与 slideBuffer 互斥：已有 slideBuffer 时挂起 curveDraft 一并清除 slideBuffer', () => {
    const buf = { beat: 4, lane: 1, subBeat: 0 };
    expect(execCurveOps({
      notes: [bpmAt0], selectedItems: [], cursor: { beat: 2, lane: 3 }, chartEndBeat: 16, beatDisplay: 4,
      slideBuffer: buf, lastBpm: 120, clipboard: [], curveDraft: null, curveConfig: CFG, hit: null,
    })).toEqual([
      { t: 'setCurveBuffer', draft: { points: [{ beat: 2, lane: 3, subBeat: 0 }], params: {}, noteIndex: null } },
      { t: 'setSelection', items: [] },
      { t: 'setSlideBuffer', point: null },
    ]);
    expect(input({ notes: [bpmAt0], pos: { beat: 2, lane: 3 }, slideBuffer: buf })).toEqual([
      { t: 'setCurveBuffer', draft: { points: [{ beat: 2, lane: 3, subBeat: 0 }], params: {}, noteIndex: null } },
      { t: 'setSelection', items: [] },
      { t: 'setSlideBuffer', point: null },
    ]);
  });

  it('curveToolClickOps：已挂草稿但 curveConfig 为 null → 安全清草稿与选区且不抛异常（issue 284 #4）', () => {
    const ops = clickOps({
      tool: 'curve',
      notes: [bpmAt0],
      hit: null,
      pos: { beat: 4, lane: 2 },
      slideBuffer: null,
      lastBpm: 120,
      clipboard: [],
      chartEndBeat: 16,
      beatDisplay: 4,
      selectedItems: [{ kind: 'note', noteIndex: 0 }],
      curveDraft: { points: [{ beat: 2, lane: 1, subBeat: 0 }], params: {}, noteIndex: null },
      curveConfig: null,
    });
    expect(ops).toEqual([{ t: 'setCurveBuffer', draft: null }, { t: 'setSelection', items: [] }]);
  });
});

describe('issue 09 四轮 · 画笔落子自动组合（placeSpanWithCombination）', () => {
  it('A→B 存在，画笔从 B 画到 C（自由段无参数）→ 合并 A→B→C；既有段参数按签名保留，新段为自由段', () => {
    // 既有：A(1,2) → B(3,4)，缓动段
    const existing: SlideNote = {
      type: 'Slide',
      connections: [
        { beat: 1, lane: 2, subBeat: 0 },
        ...Array.from({ length: 5 }, (_, k) => ({ beat: 1.5 + k * 0.25, lane: 2 + (k + 1) * 0.4, hidden: true as const })),
        { beat: 3, lane: 4, subBeat: 0 },
      ],
      spanParams: { visibleCount: 2, bySpan: { 0: { kind: 'easing', ...CFG } } },
    };
    const notes: ChartNote[] = [bpmAt0, existing];
    // 画笔：B(3,4) → C(5,0)，途中 3 个采样（自由段，param=null）
    const hidden = [
      { beat: 3.5, lane: 3, hidden: true as const },
      { beat: 4, lane: 2, hidden: true as const },
      { beat: 4.5, lane: 1, hidden: true as const },
    ];
    const result = placeSpanWithCombination(notes, { beat: 3, lane: 4 }, { beat: 5, lane: 0 }, hidden, null);
    const slides = result.filter((n) => n.type === 'Slide') as SlideNote[];
    expect(slides).toHaveLength(1);
    const merged = slides[0]!;
    const visible = merged.connections.filter((c) => !c.hidden);
    expect(visible.map((c) => [c.beat, c.lane])).toEqual([[1, 2], [3, 4], [5, 0]]);
    // 既有段参数按签名保留；新段（B→C）无参数 = 自由段
    const params = effectiveSpanParams(merged);
    expect(params[0]).toEqual({ kind: 'easing', ...CFG });
    expect(params[1]).toBeUndefined();
    // 画笔采样点在位
    expect(merged.connections.filter((c) => c.hidden)).toHaveLength(3 + 5);
  });

  it('端点不相接 = 独立新画笔滑条', () => {
    const existing: SlideNote = { type: 'Slide', connections: [{ beat: 1, lane: 2, subBeat: 0 }, { beat: 2, lane: 3, subBeat: 0 }] };
    const result = placeSpanWithCombination(
      [bpmAt0, existing], { beat: 4, lane: 0 }, { beat: 5, lane: 1 },
      [{ beat: 4.5, lane: 0.5, hidden: true }], null,
    );
    expect(result.filter((n) => n.type === 'Slide')).toHaveLength(2);
  });
});

describe('issue 136 · 曲线放置接缝在 CurveTool，矩阵只调度', () => {
  it('矩阵不再 export 曲线放置实现；SpanCurve 仍拥有烘焙', () => {
    const matrix = readFileSync(join(repoRoot, 'src/chart/editing/ToolActionMatrix.ts'), 'utf-8');
    const curveTool = readFileSync(join(repoRoot, 'src/chart/editing/CurveTool.ts'), 'utf-8');
    const spanCurve = readFileSync(join(repoRoot, 'src/chart/editing/SpanCurve.ts'), 'utf-8');
    for (const name of [
      'placeSpanWithCombination',
      'curveChainClickOps',
      'curveBoxOps',
      'execCurveOps',
      'normalizeCurveConfig',
    ]) {
      expect(matrix, name).not.toMatch(new RegExp(`export function ${name}`));
      expect(curveTool, name).toMatch(new RegExp(`export function ${name}`));
    }
    expect(matrix).not.toMatch(/export const DEFAULT_CURVE_CONFIG/);
    expect(matrix).not.toMatch(/export const spanParamFromCurveConfig/);
    expect(curveTool).toMatch(/export const DEFAULT_CURVE_CONFIG/);
    expect(curveTool).toMatch(/export const spanParamFromCurveConfig/);
    expect(matrix).toMatch(/if \(tool === 'curve'\)/);
    expect(spanCurve).toMatch(/export function bakeSpanPoints/);
  });
});

// ───────────────────────── issue 279：曲线工具按选区精确粒度 ─────────────────────────

describe('issue 279 · 曲线子段粒度（slideRegion / 大弧闭包 / 孤立结点）', () => {
  const CFG279: CurveConfig = { family: 'quad', type: 'in', precision: 16 };
  const sineInOut = { kind: 'easing', family: 'sine', type: 'inOut', precision: 32 } as const;
  const quadOut = { kind: 'easing', family: 'quad', type: 'out', precision: 16 } as const;
  /** 3 可见结点 / 2 逻辑段：两段各带不同配方与既有 hidden 点 */
  const multi = (): SlideNote => ({
    type: 'Slide',
    connections: [
      { beat: 1, lane: 0 },
      { beat: 1.5, lane: 1, hidden: true },
      { beat: 2, lane: 2 },
      { beat: 2.5, lane: 4, hidden: true },
      { beat: 3, lane: 6 },
    ],
    spanParams: { visibleCount: 3, bySpan: { 0: sineInOut, 1: quadOut } },
  });
  /** 第二段（域内下标 2→4）的选区条目 */
  const seg1: SelectionItem = { kind: 'slideRegion', noteIndex: 1, connIndex: 2 };

  const editedFrom = (ops: ReturnType<typeof boxSelectOps>): SlideNote => {
    const setNotes = ops.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] };
    return setNotes.notes[1] as SlideNote;
  };

  const expectOnlySeg1 = (edited: SlideNote) => {
    // 未选中 span0：既有 hidden 与配方原样
    expect(effectiveSpanParams(edited)[0]).toEqual(sineInOut);
    expect(edited.connections[1]).toEqual({ beat: 1.5, lane: 1, hidden: true });
    // 选中 span1：换成当前配置（1 拍 × 1/16 → 15 个 hidden，原 (2.5,4) 被重烘焙替换）
    expect(effectiveSpanParams(edited)[1]).toEqual({ kind: 'easing', ...CFG279 });
    expect(edited.connections.filter((c) => c.hidden)).toHaveLength(1 + 15);
  };

  it('boxSelectOps：多段滑条只选 1 段 → 仅该段重烘焙，未选中段连接点与参数原样', () => {
    expectOnlySeg1(editedFrom(boxSelectOps('curve', [bpmAt0, multi()], [seg1], [], CFG279, 4)));
  });

  it('curveToolClickOps：点选区内已选段 → 与框选同源（只刷该段）', () => {
    const ops = clickOps({
      tool: 'curve', notes: [bpmAt0, multi()], hit: seg1, pos: { beat: 9, lane: 0 },
      slideBuffer: null, lastBpm: 120, clipboard: [], chartEndBeat: 16, beatDisplay: 4,
      selectedItems: [seg1], curveDraft: null, curveConfig: CFG279,
    });
    expectOnlySeg1(editedFrom(ops));
  });

  it('execCurveOps：单选 1 个 slideRegion 直接生效（门槛 = 有选区）', () => {
    const ops = execCurveOps({
      notes: [bpmAt0, multi()], selectedItems: [seg1], cursor: { beat: 9, lane: 0 },
      slideBuffer: null, chartEndBeat: 16, beatDisplay: 4,
      lastBpm: 120, clipboard: [], curveDraft: null, curveConfig: CFG279, hit: null,
    });
    expectOnlySeg1(editedFrom(ops));
  });

  it('大弧闭包：两端可见结点均入选（无 slideRegion）→ 仍只刷该逻辑段', () => {
    const arc: SlideNote = {
      type: 'Slide',
      connections: [
        { beat: 1, lane: 0 },
        { beat: 1.5, lane: 6, hidden: true }, // 弧顶鼓出选框外 → 选框里没有 slideRegion
        { beat: 2, lane: 0 },
        { beat: 3, lane: 2 },
      ],
      spanParams: { visibleCount: 3, bySpan: { 0: sineInOut } },
    };
    const items: SelectionItem[] = [
      { kind: 'slideNode', noteIndex: 1, connIndex: 0 },
      { kind: 'slideNode', noteIndex: 1, connIndex: 2 },
    ];
    const edited = editedFrom(boxSelectOps('curve', [bpmAt0, arc], items, [], CFG279, 4));
    expect(effectiveSpanParams(edited)[0]).toEqual({ kind: 'easing', ...CFG279 });
    // 第二段（2→3）完全未被波及：无参数、无 hidden
    expect(effectiveSpanParams(edited)[1]).toBeUndefined();
    expect(edited.connections.filter((c) => c.hidden)).toHaveLength(15);
    expect(edited.connections.at(-1)).toMatchObject({ beat: 3, lane: 2 });
  });

  it('仅孤立 slideNode（不覆盖任何段两端）→ 框选与 Shift+W 均无事发生，不误挂锚点', () => {
    const items: SelectionItem[] = [{ kind: 'slideNode', noteIndex: 1, connIndex: 2 }]; // 中间结点
    expect(boxSelectOps('curve', [bpmAt0, multi()], items, [], CFG279, 4)).toEqual([]);
    expect(execCurveOps({
      notes: [bpmAt0, multi()], selectedItems: items, cursor: { beat: 9, lane: 0 },
      slideBuffer: null, chartEndBeat: 16, beatDisplay: 4,
      lastBpm: 120, clipboard: [],
      curveDraft: { points: [{ beat: 5, lane: 3, subBeat: 0 }], params: {}, noteIndex: null },
      curveConfig: CFG279, hit: null,
    })).toEqual([]);
  });
});

describe('issue 279 · Shift+W 选区门槛（>0）与不回落', () => {
  it('单选 1 颗单键 → []（不再无视选区在光标处挂锚点）', () => {
    const notes: ChartNote[] = [bpmAt0, { type: 'Single', beat: 1, lane: 1, subBeat: 0 }];
    expect(execCurveOps({
      notes, selectedItems: [{ kind: 'note', noteIndex: 1 }], cursor: { beat: 3, lane: 4 },
      slideBuffer: null, chartEndBeat: 16, beatDisplay: 4,
      lastBpm: 120, clipboard: [], curveDraft: null, curveConfig: CFG, hit: null,
    })).toEqual([]);
  });

  it('单选 1 整条滑条（Ctrl+左键）→ 全部逻辑段刷当前配置', () => {
    const target: SlideNote = {
      type: 'Slide',
      connections: [{ beat: 1, lane: 0 }, { beat: 2, lane: 2 }, { beat: 3, lane: 6 }],
    };
    const ops = execCurveOps({
      notes: [bpmAt0, target], selectedItems: [{ kind: 'note', noteIndex: 1 }],
      cursor: { beat: 9, lane: 0 }, slideBuffer: null, chartEndBeat: 16, beatDisplay: 4,
      lastBpm: 120, clipboard: [], curveDraft: null, curveConfig: CFG, hit: null,
    });
    const edited = (ops.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] }).notes[1] as SlideNote;
    expect(Object.keys(effectiveSpanParams(edited)).sort()).toEqual(['0', '1']);
  });

  it('单选 1 段实际生效且挂起草稿 → 追加 setCurveBuffer: null', () => {
    const target: SlideNote = { type: 'Slide', connections: [{ beat: 1, lane: 0 }, { beat: 2, lane: 4 }] };
    const draft: CurveDraft = { points: [{ beat: 5, lane: 3, subBeat: 0 }], params: {}, noteIndex: null };
    const ops = execCurveOps({
      notes: [bpmAt0, target],
      selectedItems: [{ kind: 'slideRegion', noteIndex: 1, connIndex: 0 }],
      cursor: { beat: 9, lane: 0 }, slideBuffer: null, chartEndBeat: 16, beatDisplay: 4,
      lastBpm: 120, clipboard: [], curveDraft: draft, curveConfig: CFG, hit: null,
    });
    expect(ops.some((o) => o.t === 'setNotes')).toBe(true);
    expect(ops).toContainEqual({ t: 'setCurveBuffer', draft: null });
  });
});

describe('issue 279 · 组合（1=1）保参：新连段 + 选中既有段刷配置，未选中既有段保形保参', () => {
  const CFG279: CurveConfig = { family: 'quad', type: 'in', precision: 16 };
  const p0 = { kind: 'easing', family: 'sine', type: 'inOut', precision: 32 } as const;
  const p1 = { kind: 'easing', family: 'quad', type: 'out', precision: 16 } as const;
  const p2 = { kind: 'easing', family: 'cubic', type: 'in', precision: 64 } as const;
  /** 3 段 SP 滑条 A(1,0)→B(2,0)→C(3,0)→D(4,0)，每段各带不同配方与既有 hidden */
  const spine = (): SlideNote => ({
    type: 'Slide',
    connections: [
      { beat: 1, lane: 0 },
      { beat: 1.5, lane: 1, hidden: true },
      { beat: 2, lane: 0 },
      { beat: 2.5, lane: 2, hidden: true },
      { beat: 3, lane: 0 },
      { beat: 3.5, lane: 3, hidden: true },
      { beat: 4, lane: 0 },
    ],
    spanParams: { visibleCount: 4, bySpan: { 0: p0, 1: p1, 2: p2 } },
  });

  const combinedSlide = (ops: ReturnType<typeof boxSelectOps>): SlideNote => {
    const setNotes = ops.find((o) => o.t === 'setNotes') as { t: 'setNotes'; notes: ChartNote[] };
    return setNotes.notes.find((n) => n.type === 'Slide') as SlideNote;
  };

  it('选中的既有段刷配置；未选中且未被切开的既有段保形保参；新连段刷配置', () => {
    const notes: ChartNote[] = [bpmAt0, spine(), { type: 'Single', beat: 5, lane: 0, subBeat: 0 }];
    const ops = boxSelectOps('curve', notes, [
      { kind: 'note', noteIndex: 2 },                  // 组合来源
      { kind: 'slideRegion', noteIndex: 1, connIndex: 0 }, // 明确选中 A→B
    ], [], CFG279, 4);
    const combined = combinedSlide(ops);
    const params = effectiveSpanParams(combined);
    expect(params[0]).toEqual({ kind: 'easing', ...CFG279 }); // 选中既有段 → 配置
    expect(params[1]).toEqual(p1);                            // 未选中 intact → 原配方
    expect(params[2]).toEqual(p2);
    expect(params[3]).toEqual({ kind: 'easing', ...CFG279 }); // 新连段 D→单键(5)
    // 保形：未选中段的既有 hidden 原位保留（链路重建会补 subBeat: 0）
    expect(combined.connections).toContainEqual({ beat: 2.5, lane: 2, subBeat: 0, hidden: true });
    expect(combined.connections).toContainEqual({ beat: 3.5, lane: 3, subBeat: 0, hidden: true });
    expect(combined.connections.filter((c) => !c.hidden).map((c) => c.beat)).toEqual([1, 2, 3, 4, 5]);
  });

  it('单键插入既有 SP 段中间切开 → 两侧新段均重烘焙为当前配置，原段配方随签名消失', () => {
    const notes: ChartNote[] = [bpmAt0, spine(), { type: 'Single', beat: 2.5, lane: 5, subBeat: 0 }];
    const ops = boxSelectOps('curve', notes, [
      { kind: 'note', noteIndex: 2 },
      { kind: 'slideRegion', noteIndex: 1, connIndex: 2 }, // 选中 B→C（随后被单键切开）
    ], [], CFG279, 4);
    const combined = combinedSlide(ops);
    const params = effectiveSpanParams(combined);
    // A→B 与 C→D 仍未选中且 intact → 原配方
    expect(params[0]).toEqual(p0);
    expect(params[3]).toEqual(p2);
    // B→单键、单键→C 均为新段 → 当前配置；B→C 的原配方不再存在
    expect(params[1]).toEqual({ kind: 'easing', ...CFG279 });
    expect(params[2]).toEqual({ kind: 'easing', ...CFG279 });
    expect(Object.values(params)).not.toContainEqual(p1);
    // 原段内的 hidden (2.5, lane 2) 已随切开消失
    expect(combined.connections.some((c) => c.beat === 2.5 && c.lane === 2 && c.hidden)).toBe(false);
  });

  it('级联接合进来的未选中滑条保留原既有段参数（不被当前配置全刷）', () => {
    const cascade: SlideNote = {
      type: 'Slide',
      connections: [
        { beat: 5, lane: 0 },
        { beat: 5.5, lane: 2, hidden: true },
        { beat: 6, lane: 0 },
      ],
      spanParams: { visibleCount: 2, bySpan: { 0: p1 } },
    };
    const notes: ChartNote[] = [bpmAt0, spine(), { type: 'Single', beat: 5, lane: 0, subBeat: 0 }, cascade];
    const ops = boxSelectOps('curve', notes, [
      { kind: 'note', noteIndex: 2 },
      { kind: 'slideRegion', noteIndex: 1, connIndex: 0 },
    ], [], CFG279, 4);
    const combined = combinedSlide(ops);
    const params = effectiveSpanParams(combined);
    expect(params[0]).toEqual({ kind: 'easing', ...CFG279 }); // 选中既有段
    expect(params[1]).toEqual(p1);                            // spine 未选中 intact
    expect(params[2]).toEqual(p2);
    expect(params[3]).toEqual({ kind: 'easing', ...CFG279 }); // 新连段 D→单键(5)
    expect(params[4]).toEqual(p1);                            // 级联滑条 (5)→(6) intact → 原配方
    expect(combined.connections.filter((c) => !c.hidden).map((c) => c.beat)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('issue 285 #4：curveToolClickOps 与 execCurveOps 对非单调 {kind:note} 滑条选区口径一致', () => {
    const nonMono: SlideNote = {
      type: 'Slide',
      connections: [
        { beat: 3, lane: 0 },
        { beat: 1, lane: 2 },
        { beat: 2, lane: 4 },
      ],
    };
    const notes: ChartNote[] = [bpmAt0, nonMono];
    const sel: SelectionItem[] = [{ kind: 'note', noteIndex: 1 }];
    const clickResult = clickOps({
      tool: 'curve', notes, hit: { kind: 'slideNode', noteIndex: 1, connIndex: 0 },
      pos: { beat: 3, lane: 0 }, slideBuffer: null, lastBpm: 120, clipboard: [],
      chartEndBeat: 16, beatDisplay: 4, selectedItems: sel, curveDraft: null, curveConfig: CFG279,
    });
    const execResult = execCurveOps({
      notes, selectedItems: sel, cursor: { beat: 3, lane: 0 },
      slideBuffer: null, chartEndBeat: 16, beatDisplay: 4,
      lastBpm: 120, clipboard: [], curveDraft: null, curveConfig: CFG279, hit: null,
    });
    expect(clickResult).toEqual(execResult);

    const hiddenSlide: SlideNote = {
      type: 'Slide',
      connections: [{ beat: 1, lane: 1, hidden: true }, { beat: 2, lane: 2, hidden: true }],
    };
    const notesDeg: ChartNote[] = [bpmAt0, hiddenSlide, { type: 'Single', beat: 3, lane: 3, subBeat: 0 }];
    const selDeg: SelectionItem[] = [{ kind: 'note', noteIndex: 1 }, { kind: 'note', noteIndex: 2 }];
    const clickDeg = clickOps({
      tool: 'curve', notes: notesDeg, hit: { kind: 'note', noteIndex: 2 },
      pos: { beat: 3, lane: 3 }, slideBuffer: null, lastBpm: 120, clipboard: [],
      chartEndBeat: 16, beatDisplay: 4, selectedItems: selDeg, curveDraft: null, curveConfig: CFG279,
    });
    const execDeg = execCurveOps({
      notes: notesDeg, selectedItems: selDeg, cursor: { beat: 3, lane: 3 },
      slideBuffer: null, chartEndBeat: 16, beatDisplay: 4,
      lastBpm: 120, clipboard: [], curveDraft: null, curveConfig: CFG279, hit: null,
    });
    expect(clickDeg).toEqual(execDeg);
    expect(clickDeg.some((o) => o.t === 'setNotes')).toBe(true);
  });

  it('issue 285 #6：重合端点滑条组合应用曲线时按源段身份定位，不因坐标签名碰撞误刷未选中同位段', () => {
    const coincident: SlideNote = {
      type: 'Slide',
      connections: [
        { beat: 1, lane: 1 },
        { beat: 1.5, lane: 2, hidden: true },
        { beat: 2, lane: 3 },
        { beat: 1, lane: 1 },
        { beat: 2, lane: 3 }, // span 2 与 span 0 端点坐标完全重合，但未选中且无参数
      ],
      spanParams: { visibleCount: 4, bySpan: { 0: p0 } },
    };
    const notes: ChartNote[] = [bpmAt0, coincident, { type: 'Single', beat: 4, lane: 4, subBeat: 0 }];
    const ops = boxSelectOps('curve', notes, [
      { kind: 'slideRegion', noteIndex: 1, connIndex: 0 }, // 只选中 span 0
      { kind: 'note', noteIndex: 2 },
    ], [], CFG279, 4);
    const combined = combinedSlide(ops);
    const params = effectiveSpanParams(combined);
    expect(params[0]).toEqual({ kind: 'easing', ...CFG279 }); // 选中段 0 刷当前配置
    expect(params[1]).toBeUndefined();                         // 未选中段 1 原样无参
    expect(params[2]).toBeUndefined();                         // 未选中同位段 2 保持原样无参，不被误刷
    expect(params[3]).toEqual({ kind: 'easing', ...CFG279 }); // 新连段 (2,3)→(4,4)
  });
});
