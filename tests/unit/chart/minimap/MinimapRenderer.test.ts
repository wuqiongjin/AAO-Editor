import { describe, it, expect, vi } from 'vitest';
import { ChartGeometry } from '@/src/chart/geometry/ChartGeometry';
import type { ChartNote, SelectionItem } from '@/src/chart/types';
import { computeMinimapLayout, minimapPxPerSecond } from '@/src/chart/minimap/minimapMapping';
import {
  MINIMAP_CHUNK_HEIGHT,
  resolveMinimapDensity,
  createMinimapNoteChunkCache,
  drawMinimapSelection,
} from '@/src/chart/minimap/minimapRenderer';

function makeFakeCanvas() {
  const ops: string[] = [];
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    imageSmoothingEnabled: true,
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn((...args: number[]) => ops.push(`fillRect:${args.map((n) => Math.round(n)).join(',')}`)),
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
    ctx,
    getContext: () => ctx,
  };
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
    // 600s × 18px/s = 10800px（远超 1024px 单块上限，共 11 块）
    const geo = new ChartGeometry(bpm120, { seconds: 600 }, { w: 1000, h: 800 }, 1);
    const layout = computeMinimapLayout({
      chartLengthSeconds: 600,
      virtualPxPerSecond: geo.virtualPxPerSecond,
      effectiveScale: 1,
      minimapHeight: 800,
      pxPerSecond: minimapPxPerSecond(2), // 18 px/s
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
