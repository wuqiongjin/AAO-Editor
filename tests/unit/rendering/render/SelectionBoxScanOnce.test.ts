// issue 18：框选渲染热路径收敛锁测。
// renderChart 在 selectionBox 非空的帧里只算一次 computeItemsInBox，描边层与工具预览层
// （mirror / slide / curve）复用同一份帧级结果；直接调用子入口未预置时仍按需自算兜底。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChartGeometry } from '@/src/chart/geometry/ChartGeometry';
import { makeCoords } from '@/src/rendering/coords';
import { createRenderTarget, type RenderTarget } from '@/src/rendering/RenderTarget';
import { renderChart } from '@/src/rendering/render';
import { renderToolPreview } from '@/src/rendering/toolPreview';
import { collectSelectionOutlines } from '@/src/rendering/selectionOverlay';
import { buildActiveNoteIcons, normalizeNoteSkinSelection } from '@/src/rendering/skin/noteSkin';
import type { FrameView, RenderCtx } from '@/src/rendering/types';
import type { ChartNote } from '@/src/chart/types';
import { makeCanvasStub, makeNoopCtx } from '@/tests/support/canvas';

const spies = vi.hoisted(() => ({ computeItemsInBox: vi.fn() }));

vi.mock('@/src/rendering/hitTest/hitTest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/src/rendering/hitTest/hitTest')>();
  spies.computeItemsInBox.mockImplementation((...args: Parameters<typeof actual.computeItemsInBox>) =>
    actual.computeItemsInBox(...args));
  return { ...actual, computeItemsInBox: spies.computeItemsInBox };
});

const bpm120 = [{ beat: 0, bpm: 120 }];
const SURFACE = { w: 750, h: 900 };
const BEAT_DISPLAY = 4;
const ICONS = buildActiveNoteIcons(normalizeNoteSkinSelection(undefined));

const single = (beat: number, lane = 3): ChartNote => ({ type: 'Single', lane, beat, subBeat: 0 } as ChartNote);

function makeFrameTarget(ctx: CanvasRenderingContext2D): RenderTarget {
  const target = createRenderTarget({
    canvas: { width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement,
    surface: SURFACE,
    dpr: 1,
  });
  target.noteLayer.__setCanvasFactoryForTests(() => makeCanvasStub({ drawImage: 0, spriteRenders: 0 }));
  target.staticLayer.__setCanvasFactoryForTests(() => makeCanvasStub({ drawImage: 0, spriteRenders: 0 }));
  return target;
}

function makeScene(tool: string) {
  const notes = [single(10, 2), single(10, 4), single(11, 3)];
  const geometry = new ChartGeometry(bpm120, { endBeat: 100 }, SURFACE);
  const viewport = { scrollX: 0, scrollY: 0, scale: 1, virtualWidth: 0, virtualHeight: 0 };
  const c = makeCoords(geometry, viewport, BEAT_DISPLAY, notes);
  const p1 = c.virtualToCanvas(c.getNoteVirtualX(2), c.getNoteVirtualY(10));
  const p2 = c.virtualToCanvas(c.getNoteVirtualX(4), c.getNoteVirtualY(11));
  const selectionBox = {
    x1: Math.min(p1.x, p2.x) - 120,
    y1: Math.min(p1.y, p2.y) - 80,
    x2: Math.max(p1.x, p2.x) + 120,
    y2: Math.max(p1.y, p2.y) + 80,
  };
  const view: FrameView = {
    geometry,
    viewport,
    beatDisplay: BEAT_DISPLAY,
    chartEndBeat: 100,
    notes,
    selectedItems: [],
    selectionBox,
    slideBuffer: null,
    hoverPos: null,
    hoverItem: null,
    clipboard: [],
    markerSeconds: null,
    armedTool: tool,
    rightButtonHeld: false,
    dragging: false,
    spriteIcon: { render: () => undefined, renderDecorator: () => undefined } as unknown as RenderCtx['spriteIcon'],
    noteIcons: ICONS,
  };
  return { view, c, rc: { ...view, surface: SURFACE, dpr: 1 } as unknown as RenderCtx };
}

describe('issue 18 · 框选条目同帧只扫描一次', () => {
  beforeEach(() => {
    spies.computeItemsInBox.mockClear();
  });

  it.each(['mirror', 'slide', 'curve'])('renderChart 框选期 armedTool=%s 每帧 computeItemsInBox 只调用 1 次', (tool) => {
    const ctx = makeNoopCtx();
    const target = makeFrameTarget(ctx);
    const { view } = makeScene(tool);
    renderChart(target, view);
    expect(spies.computeItemsInBox).toHaveBeenCalledTimes(1);
  });

  it('连续多帧只切换光标/视图引用：每帧各算 1 次，不跨帧复用陈旧框', () => {
    const ctx = makeNoopCtx();
    const target = makeFrameTarget(ctx);
    const { view } = makeScene('mirror');
    renderChart(target, { ...view });
    renderChart(target, { ...view });
    renderChart(target, { ...view });
    expect(spies.computeItemsInBox).toHaveBeenCalledTimes(3);
  });

  it('直接调用 renderToolPreview（未预置）按需自算兜底：每次 1 次', () => {
    const { c, rc } = makeScene('mirror');
    const ctx = makeNoopCtx();
    renderToolPreview(ctx, c, rc);
    expect(spies.computeItemsInBox).toHaveBeenCalledTimes(1);
  });

  it('直接调用 collectSelectionOutlines（未预置）按需自算兜底：每次 1 次', () => {
    const { c, rc } = makeScene('single');
    const visible = rc.notes.map((note, index) => ({ note, index }));
    collectSelectionOutlines(c, rc, visible);
    expect(spies.computeItemsInBox).toHaveBeenCalledTimes(1);
  });

  it('直接调用 noteLayer.draw（未预置）按需自算兜底：1 次', () => {
    const ctx = makeNoopCtx();
    const target = makeFrameTarget(ctx);
    const { rc } = makeScene('single');
    target.noteLayer.draw(ctx, { ...rc, directNotes: true });
    expect(spies.computeItemsInBox).toHaveBeenCalledTimes(1);
  });

  it('非 renderChart 路径同 rc 重复调用复用按需回写的缓存；selectionBox 变化则重算', () => {
    const { c, rc } = makeScene('mirror');
    const visible = rc.notes.map((note, index) => ({ note, index }));
    collectSelectionOutlines(c, rc, visible);
    renderToolPreview(makeNoopCtx(), c, rc);
    expect(spies.computeItemsInBox).toHaveBeenCalledTimes(1);
    rc.selectionBox = { ...rc.selectionBox! };
    collectSelectionOutlines(c, rc, visible);
    expect(spies.computeItemsInBox).toHaveBeenCalledTimes(2);
  });
});
