// issue 294 · 曲线作用浮标（CurveApplySession）纯逻辑锁测：
// 覆盖能力判定、既有段变更探测、弯曲偏离判据、极值预计算、重算与同行轨外自适应定位。
import { describe, it, expect } from 'vitest';
import type { ChartNote, SlideNote } from '@/src/chart/types';
import {
  availableSpanApplyModes,
  computeSessionBounds,
  placeCurveApplyChip,
  recomputeSessionNotes,
  resolveCurveApplySessionFromOps,
  sessionGuidePaths,
  targetsHaveCurvedContour,
  type CurveApplyAnchor,
} from '@/src/chart/editing/CurveApplySession';
import { effectiveSpanParams, regenerateSpan } from '@/src/chart/editing/SpanCurve';
import {
  curveBoxOps,
  curveChainClickOps,
  curveToolClickOps,
  execCurveOps,
  type CurveConfig,
} from '@/src/chart/editing/CurveTool';
import {
  actionOnTargetsOps,
  clickOps,
  execCopyOps,
  execDeleteOps,
  execMirrorOps,
  execMirrorVerticalOps,
} from '@/src/chart/editing/ToolActionMatrix';

const BPM: ChartNote = { type: 'BPM', beat: 0, bpm: 120 };

const makeArcSlide = (fromBeat = 4, toBeat = 8, fromLane = 2, toLane = 2): SlideNote =>
  regenerateSpan(
    { type: 'Slide', connections: [{ beat: fromBeat, lane: fromLane }, { beat: toBeat, lane: toLane }] },
    0,
    { kind: 'template', templateId: 'arc', precision: 16 },
    4,
  ) as SlideNote;

const makeStraightSlide = (fromBeat = 4, toBeat = 8, fromLane = 1, toLane = 5): SlideNote => ({
  type: 'Slide',
  connections: [{ beat: fromBeat, lane: fromLane }, { beat: toBeat, lane: toLane }],
});

describe('issue 294 · CurveApplySession 纯逻辑', () => {
  it('availableSpanApplyModes：缓动/step 仅替换；arc 支持替换+沿线；纹理模板与 pulse 支持三态', () => {
    const base: CurveConfig = { family: 'sine', type: 'in', precision: 16 };
    expect(availableSpanApplyModes(base)).toEqual(['replace']);
    expect(availableSpanApplyModes({ ...base, templateId: 'step' })).toEqual(['replace']);
    expect(availableSpanApplyModes({ ...base, templateId: 'arc' })).toEqual(['replace', 'along']);
    expect(availableSpanApplyModes({ ...base, templateId: 'zigzag' })).toEqual(['replace', 'along', 'fill']);
    expect(availableSpanApplyModes({ ...base, templateId: 'pulse' })).toEqual(['replace', 'along', 'fill']);
    expect(availableSpanApplyModes({ ...base, templateId: 'gluten-saw' })).toEqual(['replace', 'along', 'fill']);
  });

  it('resolveCurveApplySessionFromOps：仅显式来自曲线既有段重烘焙才开启；非曲线编辑与非 setNotes 动作一律落定关闭', () => {
    const arc = makeArcSlide(4, 8, 1, 1);
    const notes: ChartNote[] = [BPM, arc];
    const zigzagCfg: CurveConfig = { family: 'sine', type: 'in', precision: 16, templateId: 'zigzag' };
    const regionHit = { kind: 'slideRegion' as const, noteIndex: 1, connIndex: 0 };

    // 1. 单击重烘焙既有弯曲段 → 开启浮标
    const clickRebake = curveToolClickOps(
      { notes, hit: regionHit, pos: null, selectedItems: [], beatDisplay: 4, curveConfig: zigzagCfg },
      { t: 'setSelection', items: [] },
    );
    const fromClick = resolveCurveApplySessionFromOps(clickRebake, notes, zigzagCfg, 4, 'curve');
    expect(fromClick).not.toBe('keep');
    expect(fromClick !== 'keep' && fromClick.session?.targets).toEqual([{ noteIndex: 1, ordinals: new Set([0]) }]);
    expect(fromClick !== 'keep' && fromClick.session?.armedTool).toBe('curve');

    // 2. 选区批量重烘焙（未触发跨音符组合）→ 开启浮标；触发组合 → 关闭（不弹）
    const boxRebake = curveBoxOps(notes, [{ kind: 'note', noteIndex: 1 }], zigzagCfg, 4);
    const fromBox = resolveCurveApplySessionFromOps(boxRebake, notes, zigzagCfg, 4, 'curve');
    expect(fromBox !== 'keep' && fromBox.session?.targets).toEqual([{ noteIndex: 1, ordinals: new Set([0]) }]);

    const notesWithExtra: ChartNote[] = [BPM, arc, { type: 'Single', beat: 10, lane: 3 }];
    const boxCombine = curveBoxOps(
      notesWithExtra,
      [{ kind: 'note', noteIndex: 1 }, { kind: 'note', noteIndex: 2 }],
      zigzagCfg,
      4,
    );
    expect(resolveCurveApplySessionFromOps(boxCombine, notesWithExtra, zigzagCfg, 4, 'curve')).toEqual({ session: null });

    // 3. 非 curve 持工具态（指针态 null）按 Shift+W 执行曲线 → 同样开启浮标并记录 armedTool = null
    const shiftW = execCurveOps({
      notes,
      selectedItems: [],
      cursor: null,
      chartEndBeat: 32,
      beatDisplay: 4,
      lastBpm: 120,
      clipboard: [],
      curveConfig: zigzagCfg,
      hit: regionHit,
    });
    const fromShiftW = resolveCurveApplySessionFromOps(shiftW, notes, zigzagCfg, 4, null);
    expect(fromShiftW !== 'keep' && fromShiftW.session?.armedTool).toBeNull();
    expect(fromShiftW !== 'keep' && fromShiftW.session?.targets).toEqual([{ noteIndex: 1, ordinals: new Set([0]) }]);

    // 4. Ctrl+Q 左右翻转弯曲滑条（即便处于 curve 持工具态）→ 不误开，返回关闭
    const mirrorH = execMirrorOps({ notes, selectedItems: [], beatDisplay: 4, hit: { kind: 'note', noteIndex: 1 } });
    expect(mirrorH.some((o) => o.t === 'setNotes')).toBe(true);
    expect(resolveCurveApplySessionFromOps(mirrorH, notes, zigzagCfg, 4, 'curve')).toEqual({ session: null });

    // 5. Ctrl+K 上下翻转弯曲滑条 → 返回关闭
    const mirrorV = execMirrorVerticalOps({ notes, selectedItems: [], beatDisplay: 4, hit: { kind: 'note', noteIndex: 1 } });
    expect(mirrorV.some((o) => o.t === 'setNotes')).toBe(true);
    expect(resolveCurveApplySessionFromOps(mirrorV, notes, zigzagCfg, 4, 'curve')).toEqual({ session: null });

    // 6. Ctrl+T 删弯曲段带（清 hidden 拉直）& 右键删段带 → 均返回关闭
    const delRegion = execDeleteOps({ notes, selectedItems: [], hit: regionHit });
    expect(delRegion.some((o) => o.t === 'setNotes')).toBe(true);
    expect(resolveCurveApplySessionFromOps(delRegion, notes, zigzagCfg, 4, 'curve')).toEqual({ session: null });
    const rightDelRegion = actionOnTargetsOps('delete', notes, [regionHit]);
    expect(resolveCurveApplySessionFromOps(rightDelRegion, notes, zigzagCfg, 4, 'curve')).toEqual({ session: null });

    // 7. 键型执行键把弯曲滑条尾端改为 flick → 返回关闭
    const flickEnd = clickOps({
      tool: 'flick',
      notes,
      hit: null,
      pos: { beat: 8, lane: 1 },
      slideBuffer: null,
      lastBpm: 120,
      clipboard: [],
      chartEndBeat: 32,
      beatDisplay: 4,
      selectedItems: [],
    });
    expect(flickEnd.some((o) => o.t === 'setNotes')).toBe(true);
    expect(resolveCurveApplySessionFromOps(flickEnd, notes, zigzagCfg, 4, 'curve')).toEqual({ session: null });

    // 8. 两击直放恰好覆盖既有弯曲段起终点 → 仍视为两击放置，不弹浮标
    const chainOver = curveChainClickOps(
      notes,
      { points: [{ beat: 4, lane: 1, subBeat: 0 }], params: {}, noteIndex: null },
      { beat: 8, lane: 1, subBeat: 0 },
      zigzagCfg,
      4,
    );
    expect(chainOver.some((o) => o.t === 'setNotes')).toBe(true);
    expect(resolveCurveApplySessionFromOps(chainOver, notes, zigzagCfg, 4, 'curve')).toEqual({ session: null });

    // 9. 非 setNotes 动作（Ctrl+C 复制 / Ctrl+B 音符代码 / 空白挂曲线锚点）→ 统一落定关闭
    const copyOp = execCopyOps({ notes, selectedItems: [], hit: { kind: 'note', noteIndex: 1 } });
    expect(resolveCurveApplySessionFromOps(copyOp, notes, zigzagCfg, 4, 'curve')).toEqual({ session: null });
    const noteCodeOp = clickOps({
      tool: 'noteCode',
      notes,
      hit: { kind: 'note', noteIndex: 1 },
      pos: null,
      slideBuffer: null,
      lastBpm: 120,
      clipboard: [],
      chartEndBeat: 32,
      beatDisplay: 4,
      selectedItems: [],
    });
    expect(resolveCurveApplySessionFromOps(noteCodeOp, notes, zigzagCfg, 4, 'curve')).toEqual({ session: null });
    const curveAnchorOp = curveToolClickOps(
      { notes, hit: null, pos: { beat: 12, lane: 3 }, selectedItems: [], beatDisplay: 4, curveConfig: zigzagCfg },
      { t: 'setSelection', items: [] },
    );
    expect(resolveCurveApplySessionFromOps(curveAnchorOp, notes, zigzagCfg, 4, 'curve')).toEqual({ session: null });

    // 10. 空 op（无事发生）→ keep（不打断现有浮标）
    expect(resolveCurveApplySessionFromOps([], notes, zigzagCfg, 4, 'curve')).toBe('keep');
  });

  it('targetsHaveCurvedContour：弯曲段返回 true，普通直线段与弦上直排 hidden 段返回 false', () => {
    const arc = makeArcSlide();
    const straight = makeStraightSlide();
    const linearHidden: SlideNote = {
      type: 'Slide',
      connections: [
        { beat: 4, lane: 1 },
        { beat: 6, lane: 3, hidden: true },
        { beat: 8, lane: 5 },
      ],
    };
    const t = [{ noteIndex: 1, ordinals: new Set([0]) }];
    expect(targetsHaveCurvedContour([BPM, arc], t, 4)).toBe(true);
    expect(targetsHaveCurvedContour([BPM, straight], t, 4)).toBe(false);
    expect(targetsHaveCurvedContour([BPM, linearHidden], t, 4)).toBe(false);
  });

  it('computeSessionBounds & recomputeSessionNotes & sessionGuidePaths', () => {
    const arc = makeArcSlide(4, 8, 2, 2);
    const targets = [{ noteIndex: 1, ordinals: new Set([0]) }];
    const bounds = computeSessionBounds([BPM, arc], targets, 4);
    expect(bounds).not.toBeNull();
    expect(bounds!.minBeat).toBe(4);
    expect(bounds!.maxBeat).toBe(8);
    expect(bounds!.spanCount).toBe(1);
    expect(bounds!.maxLane).toBeGreaterThan(2);

    const cfg: CurveConfig = { family: 'sine', type: 'in', precision: 16, templateId: 'pulse' };
    const filledNotes = recomputeSessionNotes([BPM, arc], targets, cfg, 'fill', 4);
    const filledSlide = filledNotes[1] as SlideNote;
    expect(effectiveSpanParams(filledSlide)[0]).toBeUndefined(); // 填充退自由段
    expect(filledSlide.connections.filter((c) => c.hidden).length).toBeGreaterThan(4);

    const guides = sessionGuidePaths([BPM, arc], targets, 4);
    expect(guides).toHaveLength(1);
    expect(guides[0]!.points.length).toBe(arc.connections.length);
  });

  it('placeCurveApplyChip：始终右侧落位；空间充裕落右轨外 + 虚引线；右侧受挤向内钳制不翻左；滚出视口返回 null；多段不画引线', () => {
    const baseAnchor: CurveApplyAnchor = {
      left: 300,
      right: 380,
      top: 120,
      bottom: 260,
      trackLeft: 260,
      trackRight: 420,
      canvasW: 900,
      canvasH: 600,
      spanCount: 1,
      rightSafeInset: 16,
    };

    // 充裕空间 → 落右轨外，带虚引线
    const right = placeCurveApplyChip(baseAnchor, 160, 28);
    expect(right).not.toBeNull();
    expect(right!.side).toBe('right');
    expect(right!.left).toBe(432); // trackRight(420) + 12
    expect(right!.leader).toEqual({ x1: 386, x2: 432, y: right!.top + 14 });

    // issue 307：右侧空间不足（canvasW 窄）→ 不再翻左，贴右安全边向内钳制；重叠目标段右缘时隐藏虚引线
    const clampedOverlap = placeCurveApplyChip({ ...baseAnchor, canvasW: 520 }, 160, 28);
    expect(clampedOverlap).not.toBeNull();
    expect(clampedOverlap!.side).toBe('right');
    expect(clampedOverlap!.left).toBe(336); // rightBound(520 - 16 - 8) - 160
    expect(clampedOverlap!.leader).toBeUndefined();

    // 右侧受挤向内钳制，但目标段偏左车道未贴近浮标 → 保留短虚引线
    const clampedWithLeader = placeCurveApplyChip(
      { ...baseAnchor, canvasW: 520, left: 270, right: 300 },
      160,
      28,
    );
    expect(clampedWithLeader).not.toBeNull();
    expect(clampedWithLeader!.side).toBe('right');
    expect(clampedWithLeader!.left).toBe(336);
    expect(clampedWithLeader!.leader).toEqual({ x1: 306, x2: 336, y: clampedWithLeader!.top + 14 });

    // 极窄画布（连浮标自身都放不下）→ 安全钳制到 EDGE_PAD，不出负坐标
    const ultraNarrow = placeCurveApplyChip({ ...baseAnchor, canvasW: 150 }, 160, 28);
    expect(ultraNarrow).not.toBeNull();
    expect(ultraNarrow!.side).toBe('right');
    expect(ultraNarrow!.left).toBe(8);
    expect(ultraNarrow!.leader).toBeUndefined();

    // 多段批量 → 不画引线
    const multi = placeCurveApplyChip({ ...baseAnchor, spanCount: 2 }, 160, 28);
    expect(multi).not.toBeNull();
    expect(multi!.leader).toBeUndefined();

    // 目标段完全滚出视口 → null
    expect(placeCurveApplyChip({ ...baseAnchor, top: -200, bottom: -10 }, 160, 28)).toBeNull();
    expect(placeCurveApplyChip({ ...baseAnchor, top: 610, bottom: 720 }, 160, 28)).toBeNull();

    // 贴近底部时（含窄窗向内钳制）均避让右下 HUD 安全区
    const nearBottom = placeCurveApplyChip({ ...baseAnchor, top: 550, bottom: 595 }, 160, 28);
    expect(nearBottom).not.toBeNull();
    expect(nearBottom!.top + 28).toBeLessThanOrEqual(600 - 38);

    const nearBottomNarrow = placeCurveApplyChip({ ...baseAnchor, canvasW: 520, top: 550, bottom: 595 }, 160, 28);
    expect(nearBottomNarrow).not.toBeNull();
    expect(nearBottomNarrow!.side).toBe('right');
    expect(nearBottomNarrow!.top + 28).toBeLessThanOrEqual(600 - 38);
  });
});
