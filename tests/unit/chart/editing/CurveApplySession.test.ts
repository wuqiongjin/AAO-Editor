// issue 294 · 曲线作用浮标（CurveApplySession）纯逻辑锁测：
// 覆盖能力判定、既有段变更探测、弯曲偏离判据、极值预计算、重算与同行轨外自适应定位。
import { describe, it, expect } from 'vitest';
import type { ChartNote, SlideNote } from '@/src/chart/types';
import {
  availableSpanApplyModes,
  computeSessionBounds,
  detectCurveApply,
  placeCurveApplyChip,
  recomputeSessionNotes,
  sessionGuidePaths,
  targetsHaveCurvedContour,
  type CurveApplyAnchor,
} from '@/src/chart/editing/CurveApplySession';
import { effectiveSpanParams, regenerateSpan } from '@/src/chart/editing/SpanCurve';
import type { CurveConfig } from '@/src/chart/editing/CurveTool';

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

  it('detectCurveApply：仅既有滑条若干段重烘焙才命中；新增/删除/组合/无变化重复点击一律返回 null', () => {
    const arc = makeArcSlide();
    const replaced = regenerateSpan(arc, 0, { kind: 'template', templateId: 'zigzag', precision: 16 }, 4) as SlideNote;

    // 正常替换：命中 noteIndex 1, ordinal 0
    const hit = detectCurveApply([BPM, arc], [BPM, replaced]);
    expect(hit).toEqual([{ noteIndex: 1, ordinals: new Set([0]) }]);

    // 相同配置重复点击（noteEqual 无变更，issue 275）→ null
    expect(detectCurveApply([BPM, arc], [BPM, structuredClone(arc)])).toBeNull();

    // 空地两击新建 / 来源 ≥2 组合（长度变化）→ null
    expect(detectCurveApply([BPM], [BPM, arc])).toBeNull();
    expect(detectCurveApply([BPM, arc, { type: 'Single', beat: 10, lane: 3 }], [BPM, replaced])).toBeNull();

    // 改动普通单键 → null
    expect(detectCurveApply(
      [BPM, { type: 'Single', beat: 2, lane: 1 }],
      [BPM, { type: 'Single', beat: 2, lane: 2 }],
    )).toBeNull();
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

  it('placeCurveApplyChip：优先右轨外 + 虚引线；右侧空间不足翻左轨外；滚出视口返回 null；多段不画引线', () => {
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

    // 右侧空间不足（canvasW 窄）→ 自动翻转至左轨外并带左侧引线
    const left = placeCurveApplyChip({ ...baseAnchor, canvasW: 520 }, 160, 28);
    expect(left).not.toBeNull();
    expect(left!.side).toBe('left');
    expect(left!.left).toBe(88); // trackLeft(260) - 160 - 12
    expect(left!.leader).toEqual({ x1: 248, x2: 294, y: left!.top + 14 });

    // 多段批量 → 不画引线
    const multi = placeCurveApplyChip({ ...baseAnchor, spanCount: 2 }, 160, 28);
    expect(multi).not.toBeNull();
    expect(multi!.leader).toBeUndefined();

    // 目标段完全滚出视口 → null
    expect(placeCurveApplyChip({ ...baseAnchor, top: -200, bottom: -10 }, 160, 28)).toBeNull();
    expect(placeCurveApplyChip({ ...baseAnchor, top: 610, bottom: 720 }, 160, 28)).toBeNull();

    // 贴近底部时避让右下 HUD 安全区
    const nearBottom = placeCurveApplyChip({ ...baseAnchor, top: 550, bottom: 595 }, 160, 28);
    expect(nearBottom).not.toBeNull();
    expect(nearBottom!.top + 28).toBeLessThanOrEqual(600 - 38);
  });
});
