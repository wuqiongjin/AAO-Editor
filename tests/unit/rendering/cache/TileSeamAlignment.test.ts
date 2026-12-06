// issue 295：音符层瓦片接缝设备像素整数对齐 + 上下出血锁测
// 覆盖：相邻瓦片共享整数设备像素接缝（零间隙/零重叠）、稳态与 stale 缩放映射精确性、
// 极端缩小源矩形越界钳制、横向不取整、平移/旋转上下文兼容、自适应平滑门控与冷区裁剪对齐。
import { describe, it, expect } from 'vitest';
import { ChartGeometry } from '@/src/chart/geometry/ChartGeometry';
import {
  TILE_PX,
  TILE_BLEED_DEV_PX,
  clipTileDrawRectDev,
  createNoteLayerCache,
  getEffectiveDpr,
  tileBlitRect,
  type ClipTileDrawRectDevParams,
} from '@/src/rendering/pipeline/noteLayerCache';
import { bufferSizeFor } from '@/src/rendering/rasterScale';
import { buildActiveNoteIcons, normalizeNoteSkinSelection } from '@/src/rendering/skin/noteSkin';
import type { RenderCtx } from '@/src/rendering/types';
import type { ChartNote } from '@/src/chart/types';
import { makeNoopCtx, makeRecordingCtx } from '@/tests/support/canvas';

const BPM120 = [{ beat: 0, bpm: 120 }];
const SURFACE = { w: 900, h: 700 };
const REPRO_SLIDE_NOTES: ChartNote[] = [
  { type: 'BPM', beat: 0, bpm: 120 },
  {
    type: 'Slide',
    connections: [
      { beat: 1, lane: 2 },
      { beat: 2.5, lane: 3 },
    ],
  },
];

function makeRc(
  g: ChartGeometry,
  notes: ChartNote[],
  es: number,
  scrollY: number,
  dpr: number,
  extra: Partial<RenderCtx> = {},
): RenderCtx {
  return {
    geometry: g,
    viewport: { scrollX: 0, scrollY, scale: es, virtualWidth: 0, virtualHeight: 0 },
    surface: SURFACE,
    dpr,
    beatDisplay: 4,
    chartEndBeat: g.chartEndBeat,
    notes,
    selectedItems: [],
    selectionBox: null,
    slideBuffer: null,
    hoverPos: null,
    clipboard: [],
    markerSeconds: null,
    armedTool: null,
    spriteIcon: { render: () => undefined, renderDecorator: () => undefined } as unknown as RenderCtx['spriteIcon'],
    noteIcons: buildActiveNoteIcons(normalizeNoteSkinSelection(undefined)),
    playing: false,
    ...extra,
  };
}

function clipPair(
  base: Omit<ClipTileDrawRectDevParams, 'tileId'>,
  loId = 0,
) {
  return [
    clipTileDrawRectDev({ ...base, tileId: loId }),
    clipTileDrawRectDev({ ...base, tileId: loId + 1 }),
  ] as const;
}

describe('issue 295 · 瓦片接缝设备像素整数对齐与出血映射', () => {
  it('任意非整数 anchorY / DPR / 缩放下，相邻瓦片共享严格相等的整数设备像素接缝且无几何拉伸', () => {
    expect(TILE_BLEED_DEV_PX).toBeGreaterThanOrEqual(2);

    for (const dpr of [1, 1.25, 1.5, 1.75, 2, 3]) {
      const tileDpr = getEffectiveDpr(dpr);
      const { w: viewWDev, h: viewHDev } = bufferSizeFor(SURFACE, dpr);
      for (const es of [0.8, 1.0, 1.15, 1.5, 2.4, 3.0]) {
        const coreH = Math.round(TILE_PX * es * tileDpr);
        const bitmapW = Math.round(SURFACE.w * tileDpr);
        const bitmapH = coreH + 2 * TILE_BLEED_DEV_PX;

        for (const frac of [0.0, 0.214, 0.39, 0.5, 0.61, 0.786]) {
          const seamCss = (350 + frac) / dpr;
          const anchorY = seamCss + TILE_PX * es;

          const [c0, c1] = clipPair({
            es, refScale: es, anchorY,
            surfaceW: SURFACE.w, tileW: SURFACE.w,
            viewWDev, viewHDev, bitmapW, bitmapH,
            scaleX: dpr, scaleY: dpr, bleedDev: TILE_BLEED_DEV_PX,
          });

          expect(c0).not.toBeNull();
          expect(c1).not.toBeNull();

          expect(Number.isInteger(c0!.dy)).toBe(true);
          expect(Number.isInteger(c0!.dh)).toBe(true);
          expect(Number.isInteger(c1!.dy)).toBe(true);
          expect(Number.isInteger(c1!.dh)).toBe(true);
          expect(c0!.dy).toBe(c1!.dy + c1!.dh);

          expect(c0!.sy).toBeGreaterThanOrEqual(0);
          expect(c0!.sy + c0!.sh).toBeLessThanOrEqual(bitmapH);
          expect(c1!.sy).toBeGreaterThanOrEqual(0);
          expect(c1!.sy + c1!.sh).toBeLessThanOrEqual(bitmapH);

          const posInTile0 = 400;
          const expectedYDev = (anchorY - posInTile0 * es) * dpr;
          const srcYInTile0 = TILE_BLEED_DEV_PX + (TILE_PX - posInTile0) / TILE_PX * coreH;
          const actualYDev = c0!.dy + (srcYInTile0 - c0!.sy) / c0!.sh * c0!.dh;
          expect(Math.abs(actualYDev - expectedYDev)).toBeLessThan(1e-6);
        }
      }
    }
  });

  it('stale 缩放态（es ≠ refScale）下接缝仍严格对齐整数设备像素且出血区内映射误差 < 1e-6', () => {
    for (const [dpr, es, refScale] of [[1.25, 1.3, 1.0], [2.0, 2.0, 2.5]] as const) {
      const tileDpr = getEffectiveDpr(dpr);
      const { w: viewWDev, h: viewHDev } = bufferSizeFor(SURFACE, dpr);
      const coreH = Math.round(TILE_PX * refScale * tileDpr);
      const bitmapW = Math.round(SURFACE.w * tileDpr);
      const bitmapH = coreH + 2 * TILE_BLEED_DEV_PX;
      const seamCss = 350.39 / dpr;
      const anchorY = seamCss + TILE_PX * es;

      const [c0, c1] = clipPair({
        es, refScale, anchorY,
        surfaceW: SURFACE.w, tileW: SURFACE.w,
        viewWDev, viewHDev, bitmapW, bitmapH,
        scaleX: dpr, scaleY: dpr, bleedDev: TILE_BLEED_DEV_PX,
      });

      expect(c0).not.toBeNull();
      expect(c1).not.toBeNull();
      expect(c0!.dy).toBe(c1!.dy + c1!.dh);
      const posInTile0 = 400;
      const expectedYDev = (anchorY - posInTile0 * es) * dpr;
      const srcYInTile0 = TILE_BLEED_DEV_PX + (TILE_PX - posInTile0) / TILE_PX * coreH;
      const actualYDev = c0!.dy + (srcYInTile0 - c0!.sy) / c0!.sh * c0!.dh;
      expect(Math.abs(actualYDev - expectedYDev)).toBeLessThan(1e-6);
    }
  });

  it('极端缩小手势态（es ≪ refScale）下源矩形安全钳制在 [0, bitmapH]，不出现负坐标或越界', () => {
    const dpr = 1.25;
    const refScale = 3.0;
    const es = 0.5;
    const tileDpr = getEffectiveDpr(dpr);
    const { w: viewWDev, h: viewHDev } = bufferSizeFor(SURFACE, dpr);
    const coreH = Math.round(TILE_PX * refScale * tileDpr);
    const bitmapW = Math.round(SURFACE.w * tileDpr);
    const bitmapH = coreH + 2 * TILE_BLEED_DEV_PX;
    const seamCss = 350.49 / dpr;
    const anchorY = seamCss + TILE_PX * es;

    const [c0, c1] = clipPair({
      es, refScale, anchorY,
      surfaceW: SURFACE.w, tileW: SURFACE.w,
      viewWDev, viewHDev, bitmapW, bitmapH,
      scaleX: dpr, scaleY: dpr, bleedDev: TILE_BLEED_DEV_PX,
    });

    expect(c0).not.toBeNull();
    expect(c1).not.toBeNull();
    expect(c0!.dy).toBe(c1!.dy + c1!.dh);
    expect(c0!.sy).toBeGreaterThanOrEqual(0);
    expect(c0!.sy + c0!.sh).toBeLessThanOrEqual(bitmapH);
    expect(c1!.sy).toBeGreaterThanOrEqual(0);
    expect(c1!.sy + c1!.sh).toBeLessThanOrEqual(bitmapH);
  });

  it('横向窗口改宽时不强制取整 dx / dw，保持绕画布中心精确映射', () => {
    const dpr = 1.25;
    const es = 1.0;
    const oldW = 751;
    const newW = 760;
    const { w: viewWDev, h: viewHDev } = bufferSizeFor({ w: newW, h: SURFACE.h }, dpr);
    const coreH = Math.round(TILE_PX * es * dpr);
    const bitmapW = Math.round(oldW * dpr);
    const bitmapH = coreH + 2 * TILE_BLEED_DEV_PX;
    const anchorY = 600;
    const r = tileBlitRect(0, es, es, anchorY, newW, oldW);

    const clipped = clipTileDrawRectDev({
      tileId: 0, es, refScale: es, anchorY,
      surfaceW: newW, tileW: oldW,
      viewWDev, viewHDev, bitmapW, bitmapH,
      scaleX: dpr, scaleY: dpr, bleedDev: TILE_BLEED_DEV_PX,
    });

    expect(clipped).not.toBeNull();
    expect(clipped!.dx).toBeCloseTo(r.x * dpr, 6);
    expect(clipped!.dw).toBeCloseTo(r.w * dpr, 6);
  });

  it('端到端 cache.draw：复现滑条（beat 1 → 2.5）跨越 tile 0/1 时，两次 drawImage 在整数设备像素接缝严密相接', () => {
    const dpr = 1.25;
    const es = 3.0;
    const g = new ChartGeometry(BPM120, { seconds: 30 }, SURFACE);
    const seamCss = 350.39 / dpr;
    const anchorY = seamCss + TILE_PX * es;
    const scrollY = g.chartEndVirtualY - (anchorY - SURFACE.h) / es;

    const cache = createNoteLayerCache();
    cache.__setCanvasFactoryForTests(() => ({ width: 0, height: 0, getContext: () => makeNoopCtx() }));

    const drawArgs: number[][] = [];
    const { proxy: ctx } = makeRecordingCtx({
      drawImage: (...args: unknown[]) => {
        drawArgs.push(args.slice(1) as number[]);
      },
    });

    cache.draw(ctx, makeRc(g, REPRO_SLIDE_NOTES, es, scrollY, dpr));

    expect(drawArgs.length).toBe(2);
    const [t0, t1] = drawArgs;
    const dy0 = t0![5]!;
    const dy1 = t1![5]!;
    const dh1 = t1![7]!;
    expect(Number.isInteger(dy0)).toBe(true);
    expect(Number.isInteger(dy1)).toBe(true);
    expect(Number.isInteger(dh1)).toBe(true);
    expect(dy0).toBe(dy1 + dh1);
    expect(dy0).toBe(Math.round(350.39));
  });

  it('整数 DPR + 整数对齐时关闭平滑；非整数接缝偏移时开启平滑且同密度走 medium', () => {
    const g = new ChartGeometry(BPM120, { seconds: 30 }, SURFACE);
    const es = 1.0;
    const dpr = 1.0;

    for (const [frac, expectSmooth] of [[0, false], [0.39, true]] as const) {
      const cache = createNoteLayerCache();
      cache.__setCanvasFactoryForTests(() => ({ width: 0, height: 0, getContext: () => makeNoopCtx() }));
      const seamCss = 350 + frac;
      const anchorY = seamCss + TILE_PX * es;
      const scrollY = g.chartEndVirtualY - (anchorY - SURFACE.h) / es;

      const samples: { smooth: boolean; quality: ImageSmoothingQuality }[] = [];
      const { proxy: ctx } = makeRecordingCtx({
        drawImage: () => samples.push({ smooth: ctx.imageSmoothingEnabled, quality: ctx.imageSmoothingQuality }),
      });

      cache.draw(ctx, makeRc(g, REPRO_SLIDE_NOTES, es, scrollY, dpr));
      expect(samples.length).toBe(2);
      expect(samples.every((s) => s.smooth === expectSmooth)).toBe(true);
      if (expectSmooth) {
        expect(samples.every((s) => s.quality === 'medium')).toBe(true);
      }
    }
  });

  it('调用方带平移变换时计入 offsetX/offsetY（不二次取整）；遇旋转变换安全回退 CSS 空间并保留出血偏移', () => {
    const g = new ChartGeometry(BPM120, { seconds: 30 }, SURFACE);
    const es = 1.0;
    const dpr = 1.5;
    const seamCss = 350.2 / dpr;
    const anchorY = seamCss + TILE_PX * es;
    const scrollY = g.chartEndVirtualY - (anchorY - SURFACE.h) / es;

    // 1) 带非整数平移 (12.5, 10.4) 的轴对齐上下文
    const cacheTranslated = createNoteLayerCache();
    cacheTranslated.__setCanvasFactoryForTests(() => ({ width: 0, height: 0, getContext: () => makeNoopCtx() }));
    const translatedDraws: number[][] = [];
    const { proxy: ctxTranslated } = makeRecordingCtx({
      getTransform: () => ({ a: dpr, b: 0, c: 0, d: dpr, e: 12.5, f: 10.4 }),
      drawImage: (...args: unknown[]) => { translatedDraws.push(args.slice(1) as number[]); },
    });
    cacheTranslated.draw(ctxTranslated, makeRc(g, REPRO_SLIDE_NOTES, es, scrollY, dpr));
    expect(translatedDraws.length).toBe(2);
    expect(translatedDraws[0]![4]).toBeCloseTo(12.5, 6);
    expect(translatedDraws[0]![5]).toBe(Math.round(10.4 + seamCss * dpr));
    expect(translatedDraws[0]![5]).toBe(translatedDraws[1]![5]! + translatedDraws[1]![7]!);

    // 2) 带旋转/斜切的上下文 → 安全回退 CSS 坐标绘制，源 sy 仍跳过顶部 bleedDev
    const cacheRotated = createNoteLayerCache();
    cacheRotated.__setCanvasFactoryForTests(() => ({ width: 0, height: 0, getContext: () => makeNoopCtx() }));
    const rotatedDraws: number[][] = [];
    const { proxy: ctxRotated } = makeRecordingCtx({
      getTransform: () => ({ a: dpr, b: 0.2, c: -0.2, d: dpr, e: 0, f: 0 }),
      drawImage: (...args: unknown[]) => { rotatedDraws.push(args.slice(1) as number[]); },
    });
    cacheRotated.draw(ctxRotated, makeRc(g, REPRO_SLIDE_NOTES, es, scrollY, dpr));
    expect(rotatedDraws.length).toBe(2);
    // tile 0 顶边在视口内 → CSS 空间回退时 dy = seamCss（浮点），sy = TILE_BLEED_DEV_PX
    expect(rotatedDraws[0]![5]).toBeCloseTo(seamCss, 6);
    expect(rotatedDraws[0]![1]).toBeCloseTo(TILE_BLEED_DEV_PX, 6);
  });

  it('冷区兜底 deferredScrollTiles 的裁剪边界与相邻已缓存瓦片共享同一整数设备像素接缝', () => {
    const dpr = 1.25;
    const es = 1.0;
    const g = new ChartGeometry(BPM120, { seconds: 30 }, SURFACE);
    const cache = createNoteLayerCache({ onScrollTileReady: () => {} });
    cache.__setCanvasFactoryForTests(() => ({ width: 0, height: 0, getContext: () => makeNoopCtx() }));

    // 第一帧预热 tile 0，随后移除 tile 1 使其在滚入视口时进入冷区兜底
    const scrollBottom = g.chartEndVirtualY - 50 / es;
    cache.draw(makeNoopCtx(), makeRc(g, REPRO_SLIDE_NOTES, es, scrollBottom, dpr));
    const tileMap = cache.__getTilesForTests() as Map<number, unknown>;
    tileMap.delete(1);
    expect(tileMap.has(0)).toBe(true);
    expect(tileMap.has(1)).toBe(false);

    // 第二帧手动滚到 tile 0/1 接缝位于 350.39 设备像素处
    const seamCss = 350.39 / dpr;
    const anchorBoth = seamCss + TILE_PX * es;
    const scrollBoth = g.chartEndVirtualY - (anchorBoth - SURFACE.h) / es;

    const drawArgs: number[][] = [];
    const clipRects: number[][] = [];
    const { proxy: ctx } = makeRecordingCtx({
      drawImage: (...args: unknown[]) => { drawArgs.push(args.slice(1) as number[]); },
      rect: (...args: unknown[]) => { clipRects.push(args as number[]); },
    });

    cache.draw(ctx, makeRc(g, REPRO_SLIDE_NOTES, es, scrollBoth, dpr, { manualScroll: true, manualScrollMode: 'drag' }));

    expect(drawArgs.length).toBe(1);
    expect(clipRects.length).toBe(1);
    const tile0TopDev = drawArgs[0]![5]!;
    const clipTopDev = clipRects[0]![1]!;
    const clipHDev = clipRects[0]![3]!;
    expect(Number.isInteger(tile0TopDev)).toBe(true);
    expect(Number.isInteger(clipTopDev)).toBe(true);
    expect(Number.isInteger(clipHDev)).toBe(true);
    expect(clipTopDev + clipHDev).toBe(tile0TopDev);
  });
});
