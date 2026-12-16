// issue 18：工具预览优先级仲裁的纯函数锁表。
// 覆盖 pen / mirror / batch / curveRegionSuppress / positioned 全档位，以及
// lockedCurvePos / curveClickHeld / penPending / penPendingPos / freezeGestureCursor 分支
// 与 rightButtonHeld / dragging / 跨工具草稿的交叉组合 —— 保证重排后的渲染入口与旧实现逐档等价。
import { describe, it, expect } from 'vitest';
import { resolveToolPreviewPlan, type ToolPreviewPlan } from '@/src/rendering/toolPreview';
import { curveRegionHoverActive } from '@/src/rendering/selectionOverlay';
import type { RenderCtx } from '@/src/rendering/types';

const CFG = {} as NonNullable<RenderCtx['curveConfig']>;
const DRAFT = { points: [{ lane: 3, beat: 10 }] } as NonNullable<RenderCtx['curveDraft']>;
const SLIDE_BUF = { lane: 2, beat: 8, subBeat: 0 };

function planOf(over: Record<string, unknown> = {}): ToolPreviewPlan {
  const rc = {
    armedTool: 'single',
    rightButtonHeld: false,
    dragging: false,
    slideBuffer: null,
    curveDraft: null,
    curveConfig: null,
    lockedCurvePos: null,
    curveClickHeld: false,
    penPending: false,
    penPendingPos: null,
    penPendingRegion: null,
    penActive: false,
    frozenCursor: null,
    ...over,
  } as unknown as RenderCtx;
  return resolveToolPreviewPlan(rc);
}

/** 拆掉可回落候选档，取最终落点/动作档（若已到 positioned 直接返回） */
function positionedOf(plan: ToolPreviewPlan): Extract<ToolPreviewPlan, { kind: 'positioned' }> {
  let cur = plan;
  for (;;) {
    if (cur.kind === 'batch' || cur.kind === 'curveRegionSuppress') {
      cur = cur.fallback;
      continue;
    }
    if (cur.kind === 'positioned') return cur;
    throw new Error(`expected positioned, got ${cur.kind}`);
  }
}

describe('resolveToolPreviewPlan · 首档 pen', () => {
  it('画笔激活首档最高：即使同时按住右键/拖拽/挂起草稿也返回 pen', () => {
    const plan = planOf({
      armedTool: 'curve',
      penActive: true,
      rightButtonHeld: true,
      dragging: true,
      slideBuffer: SLIDE_BUF,
      curveDraft: DRAFT,
    });
    expect(plan).toEqual({ kind: 'pen' });
  });
});

describe('resolveToolPreviewPlan · mirror 档', () => {
  it('镜像工具无抑制、无锚点 → mirror', () => {
    expect(planOf({ armedTool: 'mirror' })).toEqual({ kind: 'mirror' });
  });

  it('rightButtonHeld / dragging 抑制 mirror，落入 positioned(none)', () => {
    for (const flag of [{ rightButtonHeld: true }, { dragging: true }]) {
      const plan = planOf({ armedTool: 'mirror', ...flag });
      expect(plan.kind).toBe('positioned');
      expect(plan.kind === 'positioned' && plan.action.kind).toBe('none');
    }
  });

  it('已有锚点时不走 mirror：slideBuffer → slideDraft，curveDraft → curveDraft', () => {
    const withSlide = planOf({ armedTool: 'mirror', slideBuffer: SLIDE_BUF });
    expect(withSlide).toMatchObject({ kind: 'positioned', action: { kind: 'slideDraft' } });
    const withDraft = planOf({ armedTool: 'mirror', curveDraft: DRAFT });
    expect(withDraft).toMatchObject({ kind: 'positioned', action: { kind: 'curveDraft', suppressed: false } });
  });
});

describe('resolveToolPreviewPlan · batch 档与回落链', () => {
  it('slide / curve 无抑制时先走 batch，fallback 指向后续档位', () => {
    const slide = planOf({ armedTool: 'slide' });
    expect(slide.kind).toBe('batch');
    if (slide.kind !== 'batch') return;
    expect(slide.fallback).toMatchObject({ kind: 'positioned', action: { kind: 'endpoint' } });

    const curve = planOf({ armedTool: 'curve' });
    expect(curve.kind).toBe('batch');
    if (curve.kind !== 'batch') return;
    expect(curve.fallback).toMatchObject({ kind: 'positioned', action: { kind: 'endpoint' } });
  });

  it('curve + curveConfig 的 batch.fallback 先挂 curveRegionSuppress，再回落 positioned', () => {
    const plan = planOf({ armedTool: 'curve', curveConfig: CFG });
    expect(plan.kind).toBe('batch');
    if (plan.kind !== 'batch') return;
    expect(plan.fallback.kind).toBe('curveRegionSuppress');
    if (plan.fallback.kind !== 'curveRegionSuppress') return;
    expect(plan.fallback.fallback).toMatchObject({ kind: 'positioned', action: { kind: 'endpoint' } });
  });

  it('slide + curveConfig 不挂 curveRegionSuppress（该档仅 curve 工具）', () => {
    const plan = planOf({ armedTool: 'slide', curveConfig: CFG });
    expect(plan.kind).toBe('batch');
    if (plan.kind !== 'batch') return;
    expect(plan.fallback.kind).toBe('positioned');
  });

  it('rightButtonHeld / dragging 抑制 batch 与 curveRegionSuppress，动作退为 none', () => {
    for (const flag of [{ rightButtonHeld: true }, { dragging: true }]) {
      const slide = planOf({ armedTool: 'slide', ...flag });
      expect(slide.kind).toBe('positioned');
      expect(slide.kind === 'positioned' && slide.action.kind).toBe('none');

      const curve = planOf({ armedTool: 'curve', curveConfig: CFG, ...flag });
      expect(curve.kind).toBe('positioned');
      expect(curve.kind === 'positioned' && curve.action.kind).toBe('none');
    }
  });

  it('batch × hasOppositeToolDraft：slide + curveDraft 让位曲线草稿；curve + slideBuffer 让位滑条草稿', () => {
    const a = planOf({ armedTool: 'slide', curveDraft: DRAFT });
    expect(a.kind).toBe('positioned');
    expect(a).toMatchObject({
      action: { kind: 'curveDraft', suppressed: false },
      pos: { kind: 'freeze', anchored: true },
    });

    const b = planOf({ armedTool: 'curve', slideBuffer: SLIDE_BUF, curveConfig: CFG });
    expect(b.kind).toBe('positioned');
    expect(b).toMatchObject({ action: { kind: 'slideDraft' }, pos: { kind: 'freeze', anchored: true } });
  });

  it('batch × hoverPreviewHeld：第二击按住 / 画笔 pending 时跳过 batch', () => {
    const held = planOf({ armedTool: 'curve', curveDraft: DRAFT, curveClickHeld: true });
    expect(held.kind).toBe('positioned');
    expect(held).toMatchObject({ action: { kind: 'curveDraft', suppressed: true } });

    const pending = planOf({
      armedTool: 'curve',
      curveConfig: CFG,
      penPending: true,
      penPendingPos: { lane: 1, preciseBeat: 2 },
    });
    expect(pending.kind).toBe('positioned');
    expect(pending).toMatchObject({
      pos: { kind: 'pending', pos: { lane: 1, preciseBeat: 2 } },
      action: { kind: 'endpoint' },
    });
  });
});

describe('curveRegionHoverActive · curveRegionSuppress 判据边界', () => {
  const active = (over: Record<string, unknown>) => curveRegionHoverActive({
    armedTool: 'curve',
    penActive: false,
    slideBuffer: null,
    curveDraft: null,
    curveConfig: CFG,
    penPending: false,
    penPendingPos: null,
    penPendingRegion: null,
    ...over,
  } as unknown as RenderCtx);

  it('curve 无锚点无 pending → 悬停段抑制档成立', () => {
    expect(active({})).toBe(true);
  });

  it('画笔激活 / 已挂滑条锚点 / 已有曲线草稿 → 退出', () => {
    expect(active({ penActive: true })).toBe(false);
    expect(active({ slideBuffer: SLIDE_BUF })).toBe(false);
    expect(active({ curveDraft: DRAFT })).toBe(false);
  });

  it('penPending：锁定到具体落点或空白按下时退出；按在段上（有 region 无 pos）保持', () => {
    expect(active({ penPending: true, penPendingPos: { lane: 1, preciseBeat: 2 } })).toBe(false);
    expect(active({ penPending: true, penPendingRegion: null })).toBe(false);
    const region = { kind: 'slideRegion', noteIndex: 0, connIndex: 0 };
    expect(active({ penPending: true, penPendingRegion: region })).toBe(true);
  });
});

describe('resolveToolPreviewPlan · 落点来源', () => {
  it('curveDraft + lockedCurvePos → locked，第二击按住命中锁定点时 curveDraft 不抑制', () => {
    const locked = { lane: 4, preciseBeat: 12.5 };
    const plan = planOf({ armedTool: 'curve', curveDraft: DRAFT, lockedCurvePos: locked, curveClickHeld: true });
    expect(plan).toMatchObject({
      kind: 'positioned',
      pos: { kind: 'locked', pos: locked },
      action: { kind: 'curveDraft', suppressed: false },
    });
  });

  it('无 curve 锚点时忽略 lockedCurvePos，落点回到 freeze', () => {
    const plan = planOf({ armedTool: 'single', lockedCurvePos: { lane: 4, preciseBeat: 12.5 } });
    expect(plan).toMatchObject({
      pos: { kind: 'freeze', anchored: false, frozenCursor: null },
      action: { kind: 'place', tool: 'single' },
    });
  });

  it('curveClickHeld 且无锁定点 → freeze(anchored) + curveDraft 抑制', () => {
    const plan = planOf({ armedTool: 'curve', curveDraft: DRAFT, curveClickHeld: true, lockedCurvePos: null });
    expect(plan).toMatchObject({
      pos: { kind: 'freeze', anchored: true },
      action: { kind: 'curveDraft', suppressed: true },
    });
  });

  it('penPending：无 slideBuffer 走 pending 落点；有 slideBuffer 跨工具草稿走 freeze(anchored)', () => {
    const pendingPos = { lane: 2, preciseBeat: 6 };
    const pending = planOf({
      armedTool: 'curve', penPending: true, penPendingPos: pendingPos, curveConfig: CFG,
    });
    expect(pending).toMatchObject({
      pos: { kind: 'pending', pos: pendingPos },
      action: { kind: 'endpoint' },
    });

    const withSlide = planOf({
      armedTool: 'curve', penPending: true, penPendingPos: pendingPos, slideBuffer: SLIDE_BUF,
    });
    expect(withSlide).toMatchObject({
      pos: { kind: 'freeze', anchored: true },
      action: { kind: 'slideDraft' },
    });
  });

  it('penPendingPos 为空时 pending 锁点仍是 null（由执行入口直接不画）', () => {
    const plan = planOf({ armedTool: 'curve', penPending: true, penPendingPos: null });
    expect(plan).toMatchObject({
      pos: { kind: 'pending', pos: null },
      action: { kind: 'endpoint' },
    });
  });

  it('freeze 分支原样透传 frozenCursor（供 freezeGestureCursor 越界冻结）', () => {
    const frozen = { lane: 5, preciseBeat: 3 };
    const plan = planOf({ armedTool: 'flick', frozenCursor: frozen });
    expect(plan).toMatchObject({
      pos: { kind: 'freeze', anchored: false, frozenCursor: frozen },
      action: { kind: 'place', tool: 'flick' },
    });
  });
});

describe('resolveToolPreviewPlan · 动作档位', () => {
  it('放置工具五选一走 place', () => {
    for (const tool of ['single', 'flick', 'skill', 'ldirectional', 'rdirectional']) {
      expect(positionedOf(planOf({ armedTool: tool })).action).toEqual({ kind: 'place', tool });
    }
  });

  it('slide / curve 无锚点无 batch 条件时走 endpoint', () => {
    expect(positionedOf(planOf({ armedTool: 'slide' })).action).toEqual({ kind: 'endpoint' });
    expect(positionedOf(planOf({ armedTool: 'curve' })).action).toEqual({ kind: 'endpoint' });
  });

  it('paste 走 paste；delete / mouse / null 走 none', () => {
    expect(positionedOf(planOf({ armedTool: 'paste' })).action).toEqual({ kind: 'paste' });
    for (const tool of ['delete', 'mouse', null]) {
      expect(positionedOf(planOf({ armedTool: tool })).action).toEqual({ kind: 'none' });
    }
  });

  it('rightButtonHeld / dragging 抑制放置、端点、粘贴，但不隐藏锚点 live 预览', () => {
    for (const flag of [{ rightButtonHeld: true }, { dragging: true }]) {
      expect(positionedOf(planOf({ armedTool: 'single', ...flag })).action).toEqual({ kind: 'none' });
      expect(positionedOf(planOf({ armedTool: 'paste', ...flag })).action).toEqual({ kind: 'none' });
      expect(positionedOf(planOf({ armedTool: 'slide', ...flag })).action).toEqual({ kind: 'none' });
      expect(positionedOf(planOf({ armedTool: 'single', slideBuffer: SLIDE_BUF, ...flag })).action)
        .toMatchObject({ kind: 'slideDraft' });
      expect(positionedOf(planOf({ armedTool: 'single', curveDraft: DRAFT, ...flag })).action)
        .toMatchObject({ kind: 'curveDraft', suppressed: false });
    }
  });

  it('armedTool 为非 slide/curve 时不会误入 batch；curveConfig 不影响其他工具的放置预览', () => {
    const plan = planOf({ armedTool: 'single', curveConfig: CFG });
    expect(plan.kind).toBe('positioned');
    expect(plan).toMatchObject({ action: { kind: 'place', tool: 'single' } });
  });

  it('空 curveDraft.points 不算锚点；已有 palette/tool 仍走原档', () => {
    const plan = planOf({ armedTool: 'single', curveDraft: { points: [] } });
    expect(plan).toMatchObject({
      pos: { kind: 'freeze', anchored: false },
      action: { kind: 'place', tool: 'single' },
    });
  });
});
