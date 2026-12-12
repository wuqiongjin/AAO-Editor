import { describe, it, expect } from 'vitest';
import {
  MINIMAP_WIDTH,
  MINIMAP_BASE_PX_PER_SECOND,
  MINIMAP_SCALE_MIN,
  MINIMAP_SCALE_MAX,
  MINIMAP_SCALE_DEFAULT,
  minimapPxPerSecond,
  computeMinimapLayout,
  minimapClickToScrollY,
  minimapDragToScrollY,
  posToMinimapY,
  minimapYToPos,
  type MinimapLayoutInput,
} from '@/src/chart/minimap/minimapMapping';
import { ChartGeometry, BEAT_HEIGHT } from '@/src/chart/geometry/ChartGeometry';

const makeInput = (over: Partial<MinimapLayoutInput> = {}): MinimapLayoutInput => ({
  chartLengthSeconds: 150,
  virtualPxPerSecond: 2 * BEAT_HEIGHT, // 440
  effectiveScale: 1,
  minimapHeight: 800,
  pxPerSecond: MINIMAP_BASE_PX_PER_SECOND,
  scrollY: 150 * 2 * BEAT_HEIGHT, // 底部（时间原点 t=0）
  judgeLineOffsetPx: 0,
  ...over,
});

describe('minimapMapping · 基础比例与常量', () => {
  it('宽度固定 60px，比例范围 0.5..2，默认 1', () => {
    expect(MINIMAP_WIDTH).toBe(60);
    expect(MINIMAP_SCALE_MIN).toBe(0.5);
    expect(MINIMAP_SCALE_MAX).toBe(2);
    expect(MINIMAP_SCALE_DEFAULT).toBe(1);
    // 100% 默认下 2.5 分钟（150s）谱面约为 750–800px 屏高的 1.5–2 屏（1125–1600px）
    const h150 = 150 * minimapPxPerSecond(1);
    expect(h150).toBeGreaterThanOrEqual(1125);
    expect(h150).toBeLessThanOrEqual(1600);
  });

  it('minimapPxPerSecond 随倍率线性缩放并钳位到 [0.5, 2]', () => {
    expect(minimapPxPerSecond(1)).toBe(MINIMAP_BASE_PX_PER_SECOND);
    expect(minimapPxPerSecond(0.5)).toBeCloseTo(MINIMAP_BASE_PX_PER_SECOND * 0.5, 8);
    expect(minimapPxPerSecond(2)).toBeCloseTo(MINIMAP_BASE_PX_PER_SECOND * 2, 8);
    expect(minimapPxPerSecond(0.1)).toBeCloseTo(MINIMAP_BASE_PX_PER_SECOND * 0.5, 8);
    expect(minimapPxPerSecond(5)).toBeCloseTo(MINIMAP_BASE_PX_PER_SECOND * 2, 8);
    expect(minimapPxPerSecond(Number.NaN)).toBe(MINIMAP_BASE_PX_PER_SECOND);
  });
});

describe('minimapMapping · 视口框高度与画布缩放/纵向比例的关系', () => {
  it('视口框高度 = 画布可见秒数 × 小地图每秒像素', () => {
    // virtualPxPerSecond = 440, effectiveScale = 1, minimapHeight = 880 → 可见 2 秒
    const pxPerSec = 10;
    const layout = computeMinimapLayout(makeInput({
      minimapHeight: 880,
      virtualPxPerSecond: 440,
      effectiveScale: 1,
      pxPerSecond: pxPerSec,
    }));
    expect(layout.visibleSeconds).toBeCloseTo(2, 8);
    expect(layout.rawViewportBoxHeight).toBeCloseTo(20, 8);
    expect(layout.viewportBoxHeight).toBeCloseTo(20, 8);
  });

  it('画布缩放加倍 → 视口框高度减半，谱面区内容高度不变', () => {
    const a = computeMinimapLayout(makeInput({ minimapHeight: 880, effectiveScale: 1, pxPerSecond: 10 }));
    const b = computeMinimapLayout(makeInput({ minimapHeight: 880, effectiveScale: 2, pxPerSecond: 10 }));
    expect(b.chartHeight).toBeCloseTo(a.chartHeight, 8);
    expect(b.rawViewportBoxHeight).toBeCloseTo(a.rawViewportBoxHeight / 2, 8);
  });

  it('纵向比例加倍 → 视口框高度减半，谱面区内容高度不变', () => {
    const a = computeMinimapLayout(makeInput({ minimapHeight: 880, virtualPxPerSecond: 440, pxPerSecond: 10 }));
    const b = computeMinimapLayout(makeInput({ minimapHeight: 880, virtualPxPerSecond: 880, pxPerSecond: 10 }));
    expect(b.chartHeight).toBeCloseTo(a.chartHeight, 8);
    expect(b.rawViewportBoxHeight).toBeCloseTo(a.rawViewportBoxHeight / 2, 8);
  });
});

describe('minimapMapping · Q13 内容超高按比例联动', () => {
  it('150s 谱面在 800px 高小地图中超高，两端与小地图上下沿严格对齐', () => {
    // chartHeight = 1500, rawBoxH = 20, contentHeight = 1520 > 800
    const base = makeInput({
      chartLengthSeconds: 150,
      minimapHeight: 800,
      virtualPxPerSecond: 400,
      effectiveScale: 1,
      pxPerSecond: 10,
    });
    // 顶部（scrollY = 0，END 在判定线）
    const atTop = computeMinimapLayout({ ...base, scrollY: 0 });
    expect(atTop.overflows).toBe(true);
    expect(atTop.scrollRatio).toBe(0);
    expect(atTop.minimapScroll).toBe(0);
    expect(atTop.contentOffsetY).toBe(0);
    expect(atTop.viewportBoxTop).toBeCloseTo(0, 8);

    // 底部（scrollY = chartEndVirtualY，t=0 在判定线）
    const atBottom = computeMinimapLayout({ ...base, scrollY: 150 * 400 });
    expect(atBottom.scrollRatio).toBe(1);
    expect(atBottom.minimapScroll).toBeCloseTo(atBottom.contentHeight - 800, 8);
    expect(atBottom.viewportBoxTop + atBottom.viewportBoxHeight).toBeCloseTo(800, 8);

    // 中点（scrollRatio = 0.5）
    const atMid = computeMinimapLayout({ ...base, scrollY: 75 * 400 });
    expect(atMid.scrollRatio).toBeCloseTo(0.5, 8);
    expect(atMid.minimapScroll).toBeCloseTo(0.5 * (atMid.contentHeight - 800), 8);
    expect(atMid.viewportBoxTop).toBeCloseTo(0.5 * (800 - atMid.viewportBoxHeight), 8);
  });

  it('视口框内的 pos 范围与画布当前可见 pos 范围精确一致（含判定线偏移）', () => {
    const input = makeInput({
      chartLengthSeconds: 150,
      minimapHeight: 800,
      virtualPxPerSecond: 400,
      effectiveScale: 1,
      pxPerSecond: 10,
      judgeLineOffsetPx: 100, // 0.25s 偏移
      scrollY: 50 * 400 + 100, // 对应判定线在 t = 100s
    });
    const layout = computeMinimapLayout(input);
    // 画布底边 pos = (100 - 0.25) * 400 = 39900; 画布顶边 pos = (100 + 1.75) * 400 = 40700
    const posAtBoxTop = minimapYToPos(layout.viewportBoxTop, layout, input.virtualPxPerSecond);
    const posAtBoxBottom = minimapYToPos(layout.viewportBoxTop + layout.viewportBoxHeight, layout, input.virtualPxPerSecond);
    expect(posAtBoxBottom).toBeCloseTo(99.75 * 400, 6);
    expect(posAtBoxTop).toBeCloseTo(101.75 * 400, 6);
  });
});

describe('minimapMapping · Q14 内容放得下时贴底、上方留空', () => {
  it('30s 短谱面在 800px 高小地图中贴底对齐，上方留空', () => {
    // chartHeight = 300, visibleSeconds = 2, rawBoxH = 20, contentHeight = 320 <= 800
    const base = makeInput({
      chartLengthSeconds: 30,
      minimapHeight: 800,
      virtualPxPerSecond: 400,
      effectiveScale: 1,
      pxPerSecond: 10,
    });
    const atBottom = computeMinimapLayout({ ...base, scrollY: 30 * 400 });
    expect(atBottom.overflows).toBe(false);
    expect(atBottom.minimapScroll).toBe(0);
    expect(atBottom.contentOffsetY).toBeCloseTo(800 - 320, 8); // 480px 留空
    // 起点 t=0 贴在小地图最底沿
    expect(posToMinimapY(0, atBottom, base.virtualPxPerSecond)).toBeCloseTo(800, 8);
    expect(atBottom.viewportBoxTop + atBottom.viewportBoxHeight).toBeCloseTo(800, 8);

    // 滚到顶部（END 在判定线）：视口框上沿贴内容顶部 contentOffsetY
    const atTop = computeMinimapLayout({ ...base, scrollY: 0 });
    expect(atTop.viewportBoxTop).toBeCloseTo(480, 8);
    expect(posToMinimapY(30 * 400, atTop, base.virtualPxPerSecond)).toBeCloseTo(480 + 20, 8);
  });
});

describe('minimapMapping · Q15 点击跳转与空白区钳位', () => {
  it('点击框外使点击处对齐到视口中间', () => {
    const input = makeInput({
      chartLengthSeconds: 150,
      minimapHeight: 800,
      virtualPxPerSecond: 400,
      effectiveScale: 1,
      pxPerSecond: 10,
      scrollY: 150 * 400, // 当前在底部
    });
    const layout = computeMinimapLayout(input);
    const clickY = 200;
    const clickedPos = minimapYToPos(clickY, layout, input.virtualPxPerSecond);
    const nextScrollY = minimapClickToScrollY(clickY, layout);
    const nextLayout = computeMinimapLayout({ ...input, scrollY: nextScrollY });
    const newCenterPos = minimapYToPos(
      nextLayout.viewportBoxTop + nextLayout.viewportBoxHeight / 2,
      nextLayout,
      input.virtualPxPerSecond,
    );
    expect(newCenterPos).toBeCloseTo(clickedPos, 5);
  });

  it('贴底时点击上方空白区钳位到谱面末端（minScrollY）', () => {
    const input = makeInput({
      chartLengthSeconds: 30,
      minimapHeight: 800,
      virtualPxPerSecond: 400,
      effectiveScale: 1,
      pxPerSecond: 10,
      scrollY: 30 * 400,
    });
    const layout = computeMinimapLayout(input);
    expect(layout.contentOffsetY).toBeGreaterThan(100);
    const target = minimapClickToScrollY(50, layout);
    expect(target).toBeCloseTo(layout.minScrollY, 8);
  });

  it('点击最底边钳位到时间原点（maxScrollY）', () => {
    const input = makeInput({
      chartLengthSeconds: 30,
      minimapHeight: 800,
      virtualPxPerSecond: 400,
      effectiveScale: 1,
      pxPerSecond: 10,
      scrollY: 0,
    });
    const layout = computeMinimapLayout(input);
    const target = minimapClickToScrollY(800, layout);
    expect(target).toBeCloseTo(layout.maxScrollY, 8);
  });
});

describe('minimapMapping · 拖框联动换算', () => {
  it('超高时拖框：顶沿拖到 0 → minScrollY，底沿拖到 minimapHeight → maxScrollY，中间无漂移', () => {
    const input = makeInput({
      chartLengthSeconds: 150,
      minimapHeight: 800,
      virtualPxPerSecond: 400,
      effectiveScale: 1,
      pxPerSecond: 10,
      scrollY: 75 * 400,
    });
    const layout = computeMinimapLayout(input);
    const grabOffset = layout.viewportBoxHeight / 2;

    expect(minimapDragToScrollY(grabOffset, grabOffset, layout)).toBeCloseTo(layout.minScrollY, 8);
    expect(minimapDragToScrollY(800 - layout.viewportBoxHeight + grabOffset, grabOffset, layout)).toBeCloseTo(layout.maxScrollY, 8);

    // 拖到任意位置后重算 layout，视口框上沿精确落在 mouseY - grabOffset
    const targetMouseY = 260;
    const nextScrollY = minimapDragToScrollY(targetMouseY, grabOffset, layout);
    const nextLayout = computeMinimapLayout({ ...input, scrollY: nextScrollY });
    expect(nextLayout.viewportBoxTop).toBeCloseTo(targetMouseY - grabOffset, 6);
  });

  it('贴底时拖框：视口框与光标保持精确跟随且两端钳位', () => {
    const input = makeInput({
      chartLengthSeconds: 30,
      minimapHeight: 800,
      virtualPxPerSecond: 400,
      effectiveScale: 1,
      pxPerSecond: 10,
      scrollY: 15 * 400,
    });
    const layout = computeMinimapLayout(input);
    const grabOffset = 5;

    const targetMouseY = layout.contentOffsetY + 120 + grabOffset;
    const nextScrollY = minimapDragToScrollY(targetMouseY, grabOffset, layout);
    const nextLayout = computeMinimapLayout({ ...input, scrollY: nextScrollY });
    expect(nextLayout.viewportBoxTop).toBeCloseTo(layout.contentOffsetY + 120, 6);

    // 向上拖出内容顶 → 钳到 minScrollY
    expect(minimapDragToScrollY(0, grabOffset, layout)).toBeCloseTo(layout.minScrollY, 8);
  });
});

describe('minimapMapping · 倒流区按布局轴折返', () => {
  it('负 BPM 倒流区内 beat 增大但布局坐标回退，小地图 y 同步向下折返', () => {
    const geo = new ChartGeometry(
      [
        { beat: 0, bpm: 120 },
        { beat: 8, bpm: -120 },
        { beat: 12, bpm: 120 },
      ],
      { seconds: 20 },
      { w: 800, h: 800 },
    );
    const input = makeInput({
      chartLengthSeconds: geo.chartLengthSeconds,
      virtualPxPerSecond: geo.virtualPxPerSecond,
      effectiveScale: 1,
      minimapHeight: 800,
      pxPerSecond: 10,
      scrollY: geo.chartEndVirtualY,
    });
    const layout = computeMinimapLayout(input);

    const y0 = posToMinimapY(geo.timeline.positionOfBeat(0), layout, geo.virtualPxPerSecond);
    const y8 = posToMinimapY(geo.timeline.positionOfBeat(8), layout, geo.virtualPxPerSecond);
    const y10 = posToMinimapY(geo.timeline.positionOfBeat(10), layout, geo.virtualPxPerSecond);
    const y12 = posToMinimapY(geo.timeline.positionOfBeat(12), layout, geo.virtualPxPerSecond);

    // beat 0 → 8 正常向上（y 减小）
    expect(y8).toBeLessThan(y0);
    // beat 8 → 10 → 12 在倒流区内向下折返（y 增大），beat 12 回到 beat 4 的高度
    expect(y10).toBeGreaterThan(y8);
    expect(y12).toBeGreaterThan(y10);
    const y4 = posToMinimapY(geo.timeline.positionOfBeat(4), layout, geo.virtualPxPerSecond);
    expect(y12).toBeCloseTo(y4, 6);
  });
});
