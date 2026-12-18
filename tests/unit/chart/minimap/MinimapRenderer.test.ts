import { describe, it, expect, vi } from 'vitest';
import { ChartGeometry } from '@/src/chart/geometry/ChartGeometry';
import type { ChartNote, SelectionItem } from '@/src/chart/types';
import { computeMinimapLayout, minimapPxPerSecond, MINIMAP_WIDTH } from '@/src/chart/minimap/minimapMapping';
import {
  MINIMAP_CHUNK_HEIGHT,
  MINIMAP_COLORS,
  resolveMinimapDensity,
  createMinimapNoteChunkCache,
  directionalArrowPolygon,
  drawMinimapSelection,
} from '@/src/chart/minimap/minimapRenderer';

function makeFakeCanvas() {
  const ops: string[] = [];
  const fills: { x: number; y: number; w: number; h: number; fill: string }[] = [];
  let currentFill = '';
  const ctx = {
    get fillStyle(): string {
      return currentFill;
    },
    set fillStyle(value: string) {
      currentFill = value;
    },
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    imageSmoothingEnabled: true,
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn((...args: number[]) => {
      ops.push(`fillRect:${args.map((n) => Math.round(n)).join(',')}`);
      fills.push({ x: args[0]!, y: args[1]!, w: args[2]!, h: args[3]!, fill: currentFill });
    }),
    beginPath: vi.fn(() => ops.push('beginPath')),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(() => ops.push('fill')),
    stroke: vi.fn(() => ops.push('stroke')),
    save: vi.fn(),
    restore: vi.fn(),
    drawImage: vi.fn(() => ops.push('drawImage')),
  } as unknown as CanvasRenderingContext2D;
  return {
    width: 0,
    height: 0,
    ops,
    fills,
    ctx,
    getContext: () => ctx,
  };
}

/** 30s / 36px·s⁻¹ 谱面的默认布局（新用例共用） */
function makeLayout(geo: ChartGeometry, minimapHeight = 800) {
  return computeMinimapLayout({
    chartLengthSeconds: geo.chartLengthSeconds,
    virtualPxPerSecond: geo.virtualPxPerSecond,
    effectiveScale: 1,
    minimapHeight,
    pxPerSecond: minimapPxPerSecond(1),
    scrollY: geo.chartEndVirtualY,
  });
}

/** 把谱面合成一遍，返回所有音符分块（含 fills / ops 记录） */
function blitToChunks(notes: ChartNote[], geo: ChartGeometry) {
  const chunks: ReturnType<typeof makeFakeCanvas>[] = [];
  const cache = createMinimapNoteChunkCache(() => {
    const c = makeFakeCanvas();
    chunks.push(c);
    return c as unknown as HTMLCanvasElement;
  });
  const display = makeFakeCanvas();
  cache.blitVisible(display.ctx, {
    geometry: geo,
    notes,
    beatDisplay: 4,
    layout: makeLayout(geo),
    density: 1,
  });
  return chunks;
}

describe('minimapRenderer · ADR-0017 整数倍密度', () => {
  it('返回 dpr × imageQualitySupersample（位图:物理 = 整数）', () => {
    expect(resolveMinimapDensity('smooth', 1.25)).toBeCloseTo(1.25, 8);
    expect(resolveMinimapDensity('standard', 1.25)).toBeCloseTo(1.25, 8);
    expect(resolveMinimapDensity('hd', 1.25)).toBeCloseTo(2.5, 8);
    expect(resolveMinimapDensity('hd', 2)).toBe(4);
    expect(resolveMinimapDensity('standard', 2)).toBe(2);
  });
});

describe('minimapRenderer · 分块离屏音符缓存与失效边界', () => {
  const bpm120 = [{ beat: 0, bpm: 120 }];
  const notes: ChartNote[] = [
    { type: 'BPM', beat: 0, bpm: 120 },
    { type: 'Single', lane: 1, beat: 2, subBeat: 0 },
    { type: 'Single', lane: 3, beat: 4, subBeat: 0, flick: true },
    { type: 'Single', lane: 5, beat: 6, subBeat: 0, skill: true },
    { type: 'LDirectional', lane: 4, beat: 8, subBeat: 0, length: 2 },
    {
      type: 'Slide',
      connections: [
        { lane: 2, beat: 10, subBeat: 0 },
        { lane: 4, beat: 12, subBeat: 0, hidden: true },
        { lane: 3, beat: 14, subBeat: 0 },
      ],
    },
  ];

  it('画布缩放 / 纵向比例 / 窗口高度变化不重绘音符分块', () => {
    let createdCanvases = 0;
    const cache = createMinimapNoteChunkCache(() => {
      createdCanvases++;
      return makeFakeCanvas() as unknown as HTMLCanvasElement;
    });
    const displayCanvas = makeFakeCanvas();
    const pxPerSecond = minimapPxPerSecond(1);

    const g1 = new ChartGeometry(bpm120, { seconds: 150 }, { w: 1000, h: 800 }, 1);
    const l1 = computeMinimapLayout({
      chartLengthSeconds: g1.chartLengthSeconds,
      virtualPxPerSecond: g1.virtualPxPerSecond,
      effectiveScale: 1,
      minimapHeight: 800,
      pxPerSecond,
      scrollY: g1.chartEndVirtualY,
    });
    cache.blitVisible(displayCanvas.ctx, { geometry: g1, notes, beatDisplay: 4, layout: l1, density: 2 });
    const countAfterFirst = createdCanvases;
    expect(countAfterFirst).toBeGreaterThan(0);

    // 改变画布缩放（2x）、纵向比例（1.5x）、窗口高度（600）→ 不应重建音符分块
    const g2 = new ChartGeometry(bpm120, { seconds: 150 }, { w: 1000, h: 600 }, 1.5);
    const l2 = computeMinimapLayout({
      chartLengthSeconds: g2.chartLengthSeconds,
      virtualPxPerSecond: g2.virtualPxPerSecond,
      effectiveScale: 2,
      minimapHeight: 600,
      pxPerSecond,
      scrollY: g2.chartEndVirtualY,
    });
    cache.blitVisible(displayCanvas.ctx, { geometry: g2, notes, beatDisplay: 4, layout: l2, density: 2 });
    expect(createdCanvases).toBe(countAfterFirst);

    // 改变小地图比例 → 失效并重建
    const l3 = computeMinimapLayout({
      chartLengthSeconds: g2.chartLengthSeconds,
      virtualPxPerSecond: g2.virtualPxPerSecond,
      effectiveScale: 2,
      minimapHeight: 600,
      pxPerSecond: minimapPxPerSecond(2),
      scrollY: g2.chartEndVirtualY,
    });
    cache.blitVisible(displayCanvas.ctx, { geometry: g2, notes, beatDisplay: 4, layout: l3, density: 2 });
    expect(createdCanvases).toBeGreaterThan(countAfterFirst);
  });

  it('长谱面按 MINIMAP_CHUNK_HEIGHT 分块，仅光栅当前可见块', () => {
    const chunkSizes: { w: number; h: number }[] = [];
    const cache = createMinimapNoteChunkCache(() => {
      const c = makeFakeCanvas();
      chunkSizes.push(c);
      return c as unknown as HTMLCanvasElement;
    });
    const displayCanvas = makeFakeCanvas();
    // 600s × 72px/s = 43200px（远超 1024px 单块上限）
    const geo = new ChartGeometry(bpm120, { seconds: 600 }, { w: 1000, h: 800 }, 1);
    const layout = computeMinimapLayout({
      chartLengthSeconds: 600,
      virtualPxPerSecond: geo.virtualPxPerSecond,
      effectiveScale: 1,
      minimapHeight: 800,
      pxPerSecond: minimapPxPerSecond(2), // 72 px/s
      scrollY: geo.chartEndVirtualY,
    });
    cache.blitVisible(displayCanvas.ctx, { geometry: geo, notes, beatDisplay: 4, layout, density: 1 });
    // 800px 视口最多跨越 2 块 1024px 分块
    expect(chunkSizes.length).toBeLessThanOrEqual(2);
    for (const c of chunkSizes) {
      expect(c.height).toBeLessThanOrEqual(MINIMAP_CHUNK_HEIGHT);
    }
  });

  it('选区高亮独立绘制层不触发音符分块重绘，且只绘制选区条目', () => {
    let createdCanvases = 0;
    const cache = createMinimapNoteChunkCache(() => {
      createdCanvases++;
      return makeFakeCanvas() as unknown as HTMLCanvasElement;
    });
    const displayCanvas = makeFakeCanvas();
    const geo = new ChartGeometry(bpm120, { seconds: 30 }, { w: 1000, h: 800 }, 1);
    const layout = computeMinimapLayout({
      chartLengthSeconds: 30,
      virtualPxPerSecond: geo.virtualPxPerSecond,
      effectiveScale: 1,
      minimapHeight: 800,
      pxPerSecond: minimapPxPerSecond(1),
      scrollY: geo.chartEndVirtualY,
    });
    cache.blitVisible(displayCanvas.ctx, { geometry: geo, notes, beatDisplay: 4, layout, density: 1 });
    const countAfterNotes = createdCanvases;

    const selCanvas = makeFakeCanvas();
    const items: SelectionItem[] = [
      { kind: 'note', noteIndex: 1 },
      { kind: 'slideNode', noteIndex: 5, connIndex: 0 },
      { kind: 'slideRegion', noteIndex: 5, connIndex: 0 },
    ];
    drawMinimapSelection(selCanvas.ctx, { geometry: geo, notes, selectedItems: items, beatDisplay: 4, layout });
    expect(selCanvas.ops.length).toBeGreaterThan(0);

    // 再次合成音符层 → 零新建分块
    cache.blitVisible(displayCanvas.ctx, { geometry: geo, notes, beatDisplay: 4, layout, density: 1 });
    expect(createdCanvases).toBe(countAfterNotes);
  });

  it('倒流区滑条经 splitBandAtFolds 切分绘制，不抛错且产出多段填充', () => {
    const builtCanvases: ReturnType<typeof makeFakeCanvas>[] = [];
    const cache = createMinimapNoteChunkCache(() => {
      const c = makeFakeCanvas();
      builtCanvases.push(c);
      return c as unknown as HTMLCanvasElement;
    });
    const displayCanvas = makeFakeCanvas();
    const backflowBpm = [
      { beat: 0, bpm: 120 },
      { beat: 8, bpm: -120 },
      { beat: 12, bpm: 120 },
    ];
    const backflowNotes: ChartNote[] = [
      { type: 'BPM', beat: 0, bpm: 120 },
      { type: 'BPM', beat: 8, bpm: -120 },
      { type: 'BPM', beat: 12, bpm: 120 },
      {
        type: 'Slide',
        connections: [
          { lane: 1, beat: 2, subBeat: 0 },
          { lane: 3, beat: 8, subBeat: 0 },
          { lane: 5, beat: 12, subBeat: 0 },
          { lane: 2, beat: 16, subBeat: 0 },
        ],
      },
    ];
    const geo = new ChartGeometry(backflowBpm, { seconds: 20 }, { w: 1000, h: 800 }, 1);
    const layout = computeMinimapLayout({
      chartLengthSeconds: 20,
      virtualPxPerSecond: geo.virtualPxPerSecond,
      effectiveScale: 1,
      minimapHeight: 800,
      pxPerSecond: minimapPxPerSecond(1),
      scrollY: geo.chartEndVirtualY,
    });
    cache.blitVisible(displayCanvas.ctx, { geometry: geo, notes: backflowNotes, beatDisplay: 4, layout, density: 1 });
    expect(builtCanvases.length).toBe(1);
    const fillCount = builtCanvases[0]!.ops.filter((op) => op === 'fill').length;
    // 2→8 向上、8→12 向下折返、12→16 再向上 → 至少 3 个单调 run
    expect(fillCount).toBeGreaterThanOrEqual(3);
  });
});

/** 小地图车道宽（PAD_X = 4，7 车道） */
const MINIMAP_LANE_W = (MINIMAP_WIDTH - 8) / 7;
const minimapLaneLeft = (lane: number) => 4 + lane * MINIMAP_LANE_W;

describe('minimapRenderer · Q10′ 方向键平箭头', () => {
  it('L / R 镜像：尖端分别在最左 / 最右，纵向占位 = y ± DIRECTIONAL_H/2', () => {
    const y = 100;
    const l = directionalArrowPolygon(3, 'LDirectional', 1, y);
    const r = directionalArrowPolygon(3, 'RDirectional', 1, y);
    expect(l).toHaveLength(5);
    expect(r).toHaveLength(5);
    // 尖端是唯一的最左 / 最右点
    expect(l[0]![0]).toBeLessThan(Math.min(...l.slice(1).map((p) => p[0])));
    expect(r[0]![0]).toBeGreaterThan(Math.max(...r.slice(1).map((p) => p[0])));
    // 尖端在中线，上下沿 = y ± 1.6（DIRECTIONAL_H = 3.2）
    expect(l[0]![1]).toBe(y);
    expect(r[0]![1]).toBe(y);
    for (const p of [l[1]!, l[2]!]) expect(p[1]).toBeCloseTo(y - 1.6, 8);
    for (const p of [l[3]!, l[4]!]) expect(p[1]).toBeCloseTo(y + 1.6, 8);
  });

  it('长度 > 1 时按 directionalLanes 跨车道采用方案 A（细本体 + 加高三角头）且 L/R 镜像；length=0 返回空', () => {
    const y = 50;
    const l3 = directionalArrowPolygon(5, 'LDirectional', 3, y);
    const r3 = directionalArrowPolygon(1, 'RDirectional', 3, y);
    expect(l3).toHaveLength(7);
    expect(r3).toHaveLength(7);
    // lane 5 → 3：右缘 = lane5 右侧减 pad，尖端 = lane3 左侧加 pad 再外凸 0.9
    expect(l3[3]![0]).toBeCloseTo(minimapLaneLeft(5) + MINIMAP_LANE_W - 0.75, 8);
    expect(l3[0]![0]).toBeCloseTo(minimapLaneLeft(3) + 0.75 - 0.9, 8);
    // 细本体高 2.0（y ± 1.0），加高三角头高 5.2（y ± 2.6）
    expect(l3[1]![1]).toBeCloseTo(y - 2.6, 8);
    expect(l3[6]![1]).toBeCloseTo(y + 2.6, 8);
    expect(l3[3]![1]).toBeCloseTo(y - 1.0, 8);
    expect(l3[4]![1]).toBeCloseTo(y + 1.0, 8);
    // RDirectional 镜像：尖端在 lane3 右侧外凸 0.9，尾端在 lane1 左侧减 pad
    expect(r3[0]![0]).toBeCloseTo(minimapLaneLeft(3) + MINIMAP_LANE_W - 0.75 + 0.9, 8);
    expect(r3[3]![0]).toBeCloseTo(minimapLaneLeft(1) + 0.75, 8);
    expect(directionalArrowPolygon(3, 'LDirectional', 0, y)).toEqual([]);
  });

  it('渲染层确实走多边形路径（不再使用 fillRect）', () => {
    const notes: ChartNote[] = [
      { type: 'BPM', beat: 0, bpm: 120 },
      { type: 'LDirectional', lane: 3, beat: 2, subBeat: 0, length: 1 },
    ];
    const geo = new ChartGeometry([{ beat: 0, bpm: 120 }], { seconds: 20 }, { w: 1000, h: 800 }, 1);
    const ops = blitToChunks(notes, geo).flatMap((c) => c.ops);
    expect(ops.filter((op) => op === 'beginPath').length).toBeGreaterThan(0);
  });
});

describe('minimapRenderer · 滑条结点形状与标记规则', () => {
  const bpm120 = [{ beat: 0, bpm: 120 }];
  const endpointW = MINIMAP_LANE_W - 1.5;

  it('端点保持宽帽、中间结点缩小；中间 flick/skill 忽略，起始端点 flick 忽略，尾端点 flick 优先', () => {
    const notes: ChartNote[] = [
      { type: 'BPM', beat: 0, bpm: 120 },
      {
        type: 'Slide',
        connections: [
          { lane: 1, beat: 2, subBeat: 0, flick: true, skill: true }, // 起始端点：flick 忽略，skill 表现
          { lane: 3, beat: 4, subBeat: 0, flick: true, skill: true }, // 中间结点：全部忽略
          { lane: 5, beat: 6, subBeat: 0, flick: true, skill: true }, // 尾端点：flick 优先
        ],
      },
    ];
    const geo = new ChartGeometry(bpm120, { seconds: 20 }, { w: 1000, h: 800 }, 1);
    const nodes = blitToChunks(notes, geo)
      .flatMap((c) => c.fills)
      .filter((f) => f.h < 5 && f.w < 8);
    expect(nodes).toHaveLength(3);
    // 起始端点：宽帽 + skill（flick 被忽略）
    expect(nodes[0]!.w).toBeCloseTo(endpointW, 6);
    expect(nodes[0]!.fill).toBe(MINIMAP_COLORS.skill);
    // 中间结点：缩小为居中点，且不吃 flick/skill
    expect(nodes[1]!.w).toBeCloseTo(3, 6);
    expect(nodes[1]!.h).toBeCloseTo(2, 6);
    expect(nodes[1]!.fill).toBe(MINIMAP_COLORS.slideNode);
    // 尾端点：宽帽 + flick 优先于 skill
    expect(nodes[2]!.w).toBeCloseTo(endpointW, 6);
    expect(nodes[2]!.fill).toBe(MINIMAP_COLORS.flick);
  });

  it('只剩 1 个可见结点的退化滑条按端点款绘制', () => {
    const notes: ChartNote[] = [
      { type: 'BPM', beat: 0, bpm: 120 },
      { type: 'Slide', connections: [{ lane: 2, beat: 2, subBeat: 0 }] },
    ];
    const geo = new ChartGeometry(bpm120, { seconds: 20 }, { w: 1000, h: 800 }, 1);
    const nodes = blitToChunks(notes, geo)
      .flatMap((c) => c.fills)
      .filter((f) => f.h < 5 && f.w < 8);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]!.w).toBeCloseTo(endpointW, 6);
    expect(nodes[0]!.fill).toBe(MINIMAP_COLORS.slideNode);
  });

  it('单键 flick 画顶部尖角；普通单键不画', () => {
    const opsOf = (flick: boolean) => {
      const notes: ChartNote[] = [
        { type: 'BPM', beat: 0, bpm: 120 },
        { type: 'Single', lane: 2, beat: 2, subBeat: 0, flick },
      ];
      const geo = new ChartGeometry(bpm120, { seconds: 20 }, { w: 1000, h: 800 }, 1);
      return blitToChunks(notes, geo).flatMap((c) => c.ops);
    };
    expect(opsOf(false).filter((op) => op === 'beginPath')).toHaveLength(0);
    expect(opsOf(true).filter((op) => op === 'beginPath').length).toBeGreaterThan(0);
  });

  it('issue 306：主画布用 clearRect 透明清屏且分块不填不透明底色（保留车道底纹）', () => {
    const notes: ChartNote[] = [
      { type: 'BPM', beat: 0, bpm: 120 },
      { type: 'Single', lane: 2, beat: 2, subBeat: 0 },
    ];
    const geo = new ChartGeometry(bpm120, { seconds: 20 }, { w: 1000, h: 800 }, 1);
    const chunks: ReturnType<typeof makeFakeCanvas>[] = [];
    const cache = createMinimapNoteChunkCache(() => {
      const c = makeFakeCanvas();
      chunks.push(c);
      return c as unknown as HTMLCanvasElement;
    });
    const display = makeFakeCanvas();
    const layout = makeLayout(geo, 800);
    cache.blitVisible(display.ctx, {
      geometry: geo,
      notes,
      beatDisplay: 4,
      layout,
      density: 1,
    });

    expect(display.ctx.clearRect).toHaveBeenCalledWith(0, 0, MINIMAP_WIDTH, 800);
    expect(display.fills).toHaveLength(0);
    expect(chunks.length).toBeGreaterThan(0);
    const chunkFills = chunks.flatMap((c) => c.fills);
    expect(chunkFills.some((f) => f.w >= MINIMAP_WIDTH && f.h > 10)).toBe(false);
    expect(chunkFills.some((f) => f.fill === MINIMAP_COLORS.laneEven)).toBe(true);
    expect(chunkFills.some((f) => f.fill === MINIMAP_COLORS.laneOdd)).toBe(true);
  });
});
