// 票 246 · 胶囊高度上限的取值口径（纯函数，无需 DOM）。
//
// 上限 = 画布区可视高 − 上缘偏移 − 下缘留白，且不低于最小可用高（顶栏 + 一行配置）。
// 真实几何由 headless Edge 实测把关；这里锁的是「画布区越矮、上限越小，但永远留得下可用的面板」。
import { describe, expect, it } from 'vitest';
import {
  CAPSULE_BOTTOM_GAP,
  CAPSULE_MIN_HEIGHT,
  CAPSULE_TOP_GAP,
  capsuleMaxHeight,
} from '@/src/pages/workspace/useCapsuleMaxHeight';
import { buildEasingSvgPath, buildTemplateSvgPath } from '@/src/pages/workspace/curveSvg';
import { shapeTemplateById } from '@/src/chart/editing/ShapeTemplates';

describe('basic-editor 246 · capsuleMaxHeight', () => {
  it('默认上缘偏移常量为 10px（对齐 .ccap top: 10px）', () => {
    expect(CAPSULE_TOP_GAP).toBe(10);
  });
  it('扣掉上缘偏移与下缘留白（画布区多高，胶囊就最多到「高 − 20」）', () => {
    expect(capsuleMaxHeight(506, 10)).toBe(486);
    expect(capsuleMaxHeight(466, 10)).toBe(446);
    // 票里报障的那一档：可视 393 → 面板最多 373，落在画布区内
    expect(capsuleMaxHeight(393, 10)).toBe(373);
  });

  it('上缘偏移按实测值让位（胶囊换位置也就换上限），负数按 0 算', () => {
    expect(capsuleMaxHeight(400, 40)).toBe(400 - 40 - CAPSULE_BOTTOM_GAP);
    expect(capsuleMaxHeight(400, -5)).toBe(400 - CAPSULE_BOTTOM_GAP);
  });

  it('画布区再矮也留一条可用高度，不缩成零（否则面板连顶栏 + 一行都放不下）', () => {
    expect(capsuleMaxHeight(60, 10)).toBe(CAPSULE_MIN_HEIGHT);
    expect(capsuleMaxHeight(0, 10)).toBe(CAPSULE_MIN_HEIGHT);
  });

  it('量不到画布区（NaN）时退到最小可用高，而不是把 NaN 写进 CSS', () => {
    expect(capsuleMaxHeight(Number.NaN, 10)).toBe(CAPSULE_MIN_HEIGHT);
  });
});

describe('basic-editor 260 · curveSvg 几何路径缓存', () => {
  it('相同参数的缓动与模板路径命中同一缓存对象，不同参数产出不同几何', () => {
    const e1 = buildEasingSvgPath('sine', 'in', 44, 46);
    const e2 = buildEasingSvgPath('sine', 'in', 44, 46);
    const e3 = buildEasingSvgPath('sine', 'out', 44, 46);
    expect(e2).toBe(e1);
    expect(e3).not.toBe(e1);
    expect(e3.strokePath).not.toBe(e1.strokePath);

    const tp = shapeTemplateById('pulse')!;
    const t1 = buildTemplateSvgPath(tp, 46, 48, {
      mirrored: false,
      ampScale: 1,
      densityScale: 1,
      extra: { pulsePos: 50 },
    });
    const t2 = buildTemplateSvgPath(tp, 46, 48, {
      mirrored: false,
      ampScale: 1,
      densityScale: 1,
      extra: { pulsePos: 50 },
    });
    const t3 = buildTemplateSvgPath(tp, 46, 48, {
      mirrored: false,
      ampScale: 1,
      densityScale: 1,
      extra: { pulsePos: 0 },
    });
    expect(t2).toBe(t1);
    expect(t3).not.toBe(t1);
    expect(t3.strokePath).not.toBe(t1.strokePath);

    // issue 293：包络、刺宽、震动波形与梳齿织法均进缓存键并产出差异几何
    const tWidth = buildTemplateSvgPath(tp, 46, 48, {
      mirrored: false,
      ampScale: 1,
      densityScale: 1,
      extra: { pulseWidth: 12 },
    });
    const tEnv = buildTemplateSvgPath(tp, 46, 48, {
      mirrored: false,
      ampScale: 1,
      densityScale: 1,
      extra: { envelope: 'fade-out' },
    });
    expect(tWidth).not.toBe(t1);
    expect(tWidth.strokePath).not.toBe(t1.strokePath);
    expect(tEnv).not.toBe(t1);
    expect(tEnv.strokePath).not.toBe(t1.strokePath);

    const zigzag = shapeTemplateById('zigzag')!;
    const zSharp = buildTemplateSvgPath(zigzag, 46, 48);
    const zSmooth = buildTemplateSvgPath(zigzag, 46, 48, { extra: { waveShape: 'smooth' } });
    expect(zSmooth).not.toBe(zSharp);
    expect(zSmooth.strokePath).not.toBe(zSharp.strokePath);

    const comb = shapeTemplateById('gluten-comb')!;
    const cStag = buildTemplateSvgPath(comb, 46, 48);
    const cAligned = buildTemplateSvgPath(comb, 46, 48, { extra: { combStyle: 'aligned' } });
    expect(cAligned).not.toBe(cStag);
    expect(cAligned.strokePath).not.toBe(cStag.strokePath);
  });
});
