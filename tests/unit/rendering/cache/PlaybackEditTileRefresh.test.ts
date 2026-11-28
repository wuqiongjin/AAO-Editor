// issue 146：播放中编辑谱面不应让画面出现「整屏音符没有像素」的帧。
//
// 背景（票内手揆）：播放帧的瓦片 miss 故意不同步光栅（`e289e8e` defer play-time raster，
// 保 101/139/140 的播放帧预算），miss 的瓦片由 setTimeout 队列逐块补；
// 而单个音符变更的失效范围（含 `(VIEWPORT_PADDING + 48)/es` 余量，默认缩放下 ≈ ±248 pos px）
// 往往盖住**全部可见内容瓦片** → 旧实现里那些帧整屏音符都画不出来。
// 定案：失效改为「打脏 + 保留旧位图」，本帧 blit 上一版过渡，队列重建完自然换下。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ChartGeometry } from '@/src/chart/geometry/ChartGeometry';
import { hasNonZeroSubBeat } from '@/src/chart/editing/ChartEndBounds';
import { createNoteLayerCache, tileIntersectsViewport, type NoteLayerBasisKey, type NoteLayerCache } from '@/src/rendering/pipeline/noteLayerCache';
import { rasterBandRuns, type BandRaster, type BandRasterInput } from '@/src/rendering/slideBandGeometry';
import type { RenderCtx } from '@/src/rendering/types';
import type { ChartNote } from '@/src/chart/types';
import { makeNoopCtx } from '@/tests/support/canvas';
import { buildActiveNoteIcons, normalizeNoteSkinSelection } from '@/src/rendering/skin/noteSkin';

const SURFACE = { w: 750, h: 900 };
const BEAT_DISPLAY = 4;
const ES = 1;
const CTX = makeNoopCtx();

/** 200 个单键 + 首拍 BPM：足够让 diff 既不打到 DIFF_FULL_LIMIT、又能铺满可见瓦片 */
function makeNotes(): ChartNote[] {
  const out: ChartNote[] = [{ beat: 0, type: 'BPM', bpm: 120 }];
  for (let i = 1; i <= 200; i++) out.push({ type: 'Single', lane: i % 7, beat: i, subBeat: 0 });
  return out;
}

/** 结构共享地换掉一个音符（模拟放置 / 覆盖） */
function replaceNote(notes: ChartNote[], at: number): ChartNote[] {
  const next = [...notes];
  next[at] = { ...(notes[at] as ChartNote) } as ChartNote;
  return next;
}

/** 整份换引用（模拟 undo / redo 或整体替换：`diffNotes` 会判 full） */
function replaceAllNotes(notes: ChartNote[]): ChartNote[] {
  return notes.map((n) => ({ ...n }) as ChartNote);
}

function geometry(): ChartGeometry {
  return new ChartGeometry([{ beat: 0, bpm: 120 }], { endBeat: 240 }, SURFACE);
}

/** 视口中部（beat 100 附近）对应的 scrollY */
function centerScrollY(g: ChartGeometry): number {
  return g.beatToVirtualY(100, ES) - SURFACE.h / (2 * ES);
}

function makeRc(g: ChartGeometry, notes: ChartNote[], scrollY: number, playing: boolean): RenderCtx {
  return {
    geometry: g,
    viewport: { scrollX: 0, scrollY, scale: ES, virtualWidth: 0, virtualHeight: 0 },
    surface: SURFACE,
    dpr: 1,
    beatDisplay: BEAT_DISPLAY,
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
    playing,
  };
}

/** 可见区间内第一块被打脏的瓦片（失效区域有可能不包含最边上那块） */
function firstDirtyTileId(cache: NoteLayerCache): number {
  const { lo, hi } = cache.__getLastNoteLayerStats();
  const map = cache.__getTilesForTests();
  for (let id = lo; id <= hi; id++) if (map.get(id)?.dirty) return id;
  throw new Error(`可见区间 [${lo}, ${hi}] 内没有打脏的瓦片`);
}

/** 热身到播放稳态，返回稳态那一帧的瓦片账 */
function warmToSteady(cache: NoteLayerCache, g: ChartGeometry, notes: ChartNote[], y0: number) {
  cache.draw(CTX, makeRc(g, notes, y0, false));
  cache.__flushPlayingTileQueueForTests();
  for (let i = 1; i <= 3; i++) cache.draw(CTX, makeRc(g, notes, y0 + i, true));
  cache.__flushPlayingTileQueueForTests();
  return cache.__getLastNoteLayerStats();
}

describe('issue 146 · 播放中编辑谱面不出现空白帧', () => {
  // 候选 3：缓存有主——每个用例一份实例（模块级单例已删除）
  let cache: NoteLayerCache;
  let bitmaps = 0;
  beforeEach(() => {
    cache = createNoteLayerCache();
    bitmaps = 0;
    cache.__setCanvasFactoryForTests(() => {
      bitmaps++;
      return { width: 0, height: 0, getContext: () => makeNoopCtx() };
    });
  });

  it('改一个音符：当帧仍 blit 全部可见瓦片，且播放期不通步光栅', () => {
    const notes = makeNotes();
    const g = geometry();
    const y0 = centerScrollY(g);
    const baseline = warmToSteady(cache, g, notes, y0);
    expect(baseline.blitted).toBeGreaterThan(0);

    cache.draw(CTX, makeRc(g, replaceNote(notes, 100), y0 + 4, true));
    const st = cache.__getLastNoteLayerStats();
    // 修复前：blitted 掉到 0 —— 整屏音符那一帧都没有像素。
    expect(st.blitted).toBe(baseline.blitted);
    expect(st.blitCssPx).toBe(baseline.blitCssPx);
    // 播放帧仍不付同步光栅成本（保 issue 101 / 139 / 140）。
    expect(st.rebuilt).toBe(0);
  });

  it('整份换引用（undo / redo 形态）：同样不留空白帧', () => {
    const notes = makeNotes();
    const g = geometry();
    const y0 = centerScrollY(g);
    const baseline = warmToSteady(cache, g, notes, y0);

    cache.draw(CTX, makeRc(g, replaceAllNotes(notes), y0 + 4, true));
    const st = cache.__getLastNoteLayerStats();
    expect(st.blitted).toBe(baseline.blitted);
    expect(st.rebuilt).toBe(0);
  });

  it('队列把打脏的瓦片换成新内容：对象换掉、dirty 清掉、随后不再重建', () => {
    const notes = makeNotes();
    const g = geometry();
    const y0 = centerScrollY(g);
    warmToSteady(cache, g, notes, y0);
    const edited = replaceNote(notes, 100);
    cache.draw(CTX, makeRc(g, edited, y0 + 4, true));

    const id = firstDirtyTileId(cache);
    const before = cache.__getTilesForTests().get(id);
    expect(before?.dirty).toBe(true);

    cache.__flushPlayingTileQueueForTests();
    const after = cache.__getTilesForTests().get(id);
    expect(after).not.toBe(before);
    expect(after?.dirty).toBeFalsy();

    // 之后连续播放帧 notes 引用不变 → 不再打脏、也不再建位图（与改前稳态同开销）
    const settled = bitmaps;
    for (let i = 5; i <= 9; i++) cache.draw(CTX, makeRc(g, edited, y0 + i, true));
    cache.__flushPlayingTileQueueForTests();
    expect(bitmaps).toBe(settled);
  });

  it('非播放期改音符：当帧同步重建（放置即看得见，旧行为不回退）', () => {
    const notes = makeNotes();
    const g = geometry();
    const y0 = centerScrollY(g);
    cache.draw(CTX, makeRc(g, notes, y0, false));
    cache.__flushPlayingTileQueueForTests();
    const baseline = cache.__getLastNoteLayerStats();

    cache.draw(CTX, makeRc(g, replaceNote(notes, 100), y0, false));
    const st = cache.__getLastNoteLayerStats();
    expect(st.rebuilt).toBeGreaterThan(0);
    expect(st.blitted).toBe(baseline.blitted);
  });

  it('播放中编辑后停止播放：打脏的瓦片被同步补上，旧内容不残留', () => {
    const notes = makeNotes();
    const g = geometry();
    const y0 = centerScrollY(g);
    warmToSteady(cache, g, notes, y0);
    const edited = replaceNote(notes, 100);
    cache.draw(CTX, makeRc(g, edited, y0 + 4, true));
    const id = firstDirtyTileId(cache);

    cache.draw(CTX, makeRc(g, edited, y0 + 4, false));
    expect(cache.__getTilesForTests().get(id)?.dirty).toBeFalsy();
    expect(cache.__getLastNoteLayerStats().rebuilt).toBeGreaterThan(0);
  });
});

describe('issue 259 · 播放中切换节拍吸附与 basis 全字段不断像素过渡', () => {
  let cache: NoteLayerCache;
  let bitmaps = 0;

  beforeEach(() => {
    cache = createNoteLayerCache();
    bitmaps = 0;
    cache.__setCanvasFactoryForTests(() => {
      bitmaps++;
      return { width: 0, height: 0, getContext: () => makeNoopCtx() };
    });
  });

  it('常规谱面（subBeat 为 0/undefined）播放中切换 beatDisplay（4→6→16）：既有瓦片不被清空也不入队冗余重建', () => {
    const notes: ChartNote[] = [
      { beat: 0, type: 'BPM', bpm: 120 },
      ...Array.from({ length: 200 }, (_, i): ChartNote =>
        i % 2 === 0
          ? { type: 'Single', lane: i % 7, beat: i + 1, subBeat: 0 }
          : { type: 'Single', lane: i % 7, beat: i + 1 },
      ),
    ];
    const g = geometry();
    const y0 = centerScrollY(g);
    const baseline = warmToSteady(cache, g, notes, y0);
    expect(baseline.blitted).toBeGreaterThan(0);

    const tileIds = [...cache.__getTilesForTests().keys()];
    const prevTileRefs = new Map(tileIds.map(id => [id, cache.__getTilesForTests().get(id)]));
    const bitmapsBefore = bitmaps;

    for (const nextBd of [6, 16]) {
      cache.draw(CTX, { ...makeRc(g, notes, y0 + 4, true), beatDisplay: nextBd });
      const st = cache.__getLastNoteLayerStats();
      expect(st.blitted).toBe(baseline.blitted);
      expect(st.rebuilt).toBe(0);
      for (const id of tileIds) {
        expect(cache.__getTilesForTests().get(id)).toBe(prevTileRefs.get(id));
        expect(cache.__getTilesForTests().get(id)?.dirty).toBeFalsy();
      }
      cache.__flushPlayingTileQueueForTests();
      expect(bitmaps).toBe(bitmapsBefore);
    }
  });

  describe('参数化遍历 basis 全部字段：播放期永不出现零像素空白帧', () => {
    type BasisCaseSpec = {
      kind: 'visual' | 'geometry';
      mutate: (base: RenderCtx) => RenderCtx;
    };

    // 通过 Record<NoteLayerBasisKey, ...> 锁定全字段覆盖：未来在 GeometryBasis/VisualBasis
    // 新增字段若未在此处配置过渡验证，tsc 与单测将自动红灯。
    const BASIS_CASE_MAP = {
      beatDisplay: {
        kind: 'visual',
        mutate: base => ({ ...base, beatDisplay: 8 }),
      },
      dpr: {
        kind: 'visual',
        mutate: base => ({ ...base, dpr: 2 }),
      },
      skinVersion: {
        kind: 'visual',
        mutate: base => ({ ...base, skinVersion: (base.skinVersion ?? 0) + 1 }),
      },
      noteSize: {
        kind: 'visual',
        mutate: base => ({ ...base, display: { ...base.display, noteSize: 1.5 } }),
      },
      slideOpacity: {
        kind: 'visual',
        mutate: base => ({ ...base, display: { ...base.display, slideOpacity: 0.5 } }),
      },
      simultaneousClickLines: {
        kind: 'visual',
        mutate: base => ({ ...base, display: { ...base.display, simultaneousClickLines: true } }),
      },
      colorAssist: {
        kind: 'visual',
        mutate: base => ({ ...base, display: { ...base.display, colorAssist: true } }),
      },
      mirror: {
        kind: 'visual',
        mutate: base => ({ ...base, display: { ...base.display, mirror: true } }),
      },
      verticalRatio: {
        kind: 'geometry',
        mutate: base => {
          const g = new ChartGeometry([{ beat: 0, bpm: 120 }], { endBeat: 240 }, SURFACE, 1.5);
          return { ...base, geometry: g, viewport: { ...base.viewport, scrollY: centerScrollY(g) } };
        },
      },
      bpmEvents: {
        kind: 'geometry',
        mutate: base => {
          const g = new ChartGeometry([{ beat: 0, bpm: 180 }], { endBeat: 240 }, SURFACE);
          return { ...base, geometry: g, viewport: { ...base.viewport, scrollY: centerScrollY(g) } };
        },
      },
      chartEndVirtualY: {
        kind: 'geometry',
        mutate: base => {
          const g = new ChartGeometry([{ beat: 0, bpm: 120 }], { endBeat: 300 }, SURFACE);
          return { ...base, geometry: g, chartEndBeat: g.chartEndBeat, viewport: { ...base.viewport, scrollY: centerScrollY(g) } };
        },
      },
    } satisfies Record<NoteLayerBasisKey, BasisCaseSpec>;

    const BASIS_CASES = (Object.entries(BASIS_CASE_MAP) as [NoteLayerBasisKey, BasisCaseSpec][])
      .map(([name, spec]) => ({ name, ...spec }));

    let pendingResolve: ((result: (BandRaster | null)[]) => void) | null = null;
    let pendingInputs: readonly BandRasterInput[] = [];

    beforeEach(() => {
      vi.useFakeTimers();
      pendingResolve = null;
      pendingInputs = [];
      cache = createNoteLayerCache({
        rasterizeBands: jobs => {
          pendingInputs = jobs;
          return new Promise<(BandRaster | null)[]>(resolve => { pendingResolve = resolve; });
        },
      });
      cache.__setCanvasFactoryForTests(() => ({ width: 0, height: 0, getContext: () => makeNoopCtx() }));
    });

    afterEach(() => {
      cache.reset();
      vi.useRealTimers();
    });

    it.each(BASIS_CASES)('$name ($kind) 变更当帧与后台追赶帧不断像素，排空后切换为新参数精细瓦片', async ({ name, kind, mutate }) => {
      const notes: ChartNote[] = [
        { beat: 0, type: 'BPM', bpm: 120 },
        { type: 'Single', lane: 2, beat: 100, subBeat: name === 'beatDisplay' ? 1 : 0 },
        { type: 'Single', lane: 4, beat: 100, subBeat: 0 },
        { type: 'Slide', connections: [{ beat: 96, lane: 1 }, { beat: 100, lane: 3, hidden: true }, { beat: 104, lane: 5 }] },
      ];
      const g = geometry();
      const y0 = centerScrollY(g);
      let spriteRenderCalls = 0;
      const baseRc: RenderCtx = {
        ...makeRc(g, notes, y0, true),
        spriteIcon: {
          render: () => { spriteRenderCalls++; },
          renderDecorator: () => undefined,
        } as unknown as RenderCtx['spriteIcon'],
      };
      // 先在静止态预热并切入播放稳态
      cache.draw(CTX, { ...baseRc, playing: false });
      cache.__flushPlayingTileQueueForTests();
      cache.draw(CTX, baseRc);
      cache.__flushPlayingTileQueueForTests();
      const beforeTiles = new Map(cache.__getTilesForTests());
      expect(cache.__getLastNoteLayerStats().blitted).toBeGreaterThan(0);

      // 播放态修改该 basis 字段
      spriteRenderCalls = 0;
      const nextRc = mutate(baseRc);
      cache.draw(CTX, nextRc);
      const stChange = cache.__getLastNoteLayerStats();
      expect(stChange.rebuilt).toBe(0);

      const anchorY = (nextRc.geometry.chartEndVirtualY - nextRc.viewport.scrollY) * ES + SURFACE.h;
      const visibleIds: number[] = [];
      for (let id = stChange.lo; id <= stChange.hi; id++) {
        if (tileIntersectsViewport(id, ES, anchorY, SURFACE.h)) visibleIds.push(id);
      }
      expect(visibleIds.length).toBeGreaterThan(0);

      if (kind === 'visual') {
        expect(stChange.blitted).toBeGreaterThan(0);
        expect(visibleIds.some(id => cache.__getTilesForTests().get(id)?.dirty === true)).toBe(true);
      } else {
        // 几何空间变更：不贴错拍旧瓦片，走轻量直绘兜底
        expect(stChange.blitted).toBe(0);
        expect(stChange.deferred).toBeGreaterThan(0);
        expect(spriteRenderCalls).toBeGreaterThan(0);
      }

      // 推进定时器触发后台异步光栅第一段，再渲染一帧后台追赶帧：仍不得出现零像素空白帧
      vi.advanceTimersByTime(16);
      spriteRenderCalls = 0;
      cache.draw(CTX, {
        ...nextRc,
        viewport: { ...nextRc.viewport, scrollY: nextRc.viewport.scrollY + 2 },
      });
      const stCatchup = cache.__getLastNoteLayerStats();
      if (kind === 'visual') {
        expect(stCatchup.blitted).toBeGreaterThan(0);
      } else {
        expect(stCatchup.blitted > 0 || (stCatchup.deferred > 0 && spriteRenderCalls > 0)).toBe(true);
      }

      // 排空后台队列（含异步分片与剩余瓦片）
      if (pendingResolve) {
        pendingResolve(pendingInputs.map(rasterBandRuns));
        await vi.advanceTimersByTimeAsync(0);
      }
      cache.__flushPlayingTileQueueForTests();

      // 全部视口瓦片应已切换为新参数精细瓦片（不再 dirty，几何项已由正式瓦片接替）
      for (const id of visibleIds) {
        const afterTile = cache.__getTilesForTests().get(id);
        expect(afterTile).toBeDefined();
        expect(afterTile?.dirty).toBeFalsy();
        if (kind === 'visual') {
          expect(afterTile).not.toBe(beforeTiles.get(id));
        }
      }

      cache.draw(CTX, nextRc);
      const stSettled = cache.__getLastNoteLayerStats();
      expect(stSettled.blitted).toBeGreaterThan(0);
      expect(stSettled.deferred).toBe(0);
    });

    it('几何切换兜底期间叠加缩放手势或暂停：分别维持直绘兜底与同步恢复正式瓦片', () => {
      const notes = makeNotes();
      const g1 = geometry();
      const y1 = centerScrollY(g1);
      const baseRc = makeRc(g1, notes, y1, true);
      cache.draw(CTX, { ...baseRc, playing: false });
      cache.__flushPlayingTileQueueForTests();
      cache.draw(CTX, baseRc);

      const g2 = new ChartGeometry([{ beat: 0, bpm: 120 }], { endBeat: 240 }, SURFACE, 1.5);
      const nextRc = {
        ...baseRc,
        geometry: g2,
        viewport: { ...baseRc.viewport, scrollY: centerScrollY(g2) },
      };
      cache.draw(CTX, nextRc);
      expect(cache.__getLastNoteLayerStats().deferred).toBeGreaterThan(0);

      // 兜底尚未完成时发生播放期缩放手势：仍保持直绘兜底，不出现空白帧
      cache.draw(CTX, {
        ...nextRc,
        zoomGesture: true,
        viewport: { ...nextRc.viewport, scale: 1.25 },
      });
      const stZoom = cache.__getLastNoteLayerStats();
      expect(stZoom.blitted > 0 || stZoom.deferred > 0).toBe(true);

      // 兜底期间暂停：立即同步重建正式瓦片，退出直绘兜底
      cache.draw(CTX, { ...nextRc, playing: false });
      const stPaused = cache.__getLastNoteLayerStats();
      expect(stPaused.rebuilt).toBeGreaterThan(0);
      expect(stPaused.blitted).toBeGreaterThan(0);
      expect(stPaused.deferred).toBe(0);
    });
  });

  describe('hasNonZeroSubBeat · 常规谱面与含 subBeat 谱面判定', () => {
    it('subBeat 全为 0 或缺省（含 BPM/System/Opaque）返回 false', () => {
      expect(hasNonZeroSubBeat([
        { type: 'BPM', beat: 0, bpm: 120 },
        { type: 'System', beat: 0, data: 'bgm.mp3' },
        { type: 'Single', lane: 0, beat: 1 },
        { type: 'Single', lane: 1, beat: 2, subBeat: 0 },
        { type: 'LDirectional', lane: 3, beat: 3, length: 1, subBeat: 0 },
        { type: 'Slide', connections: [{ beat: 4, lane: 2 }, { beat: 5, lane: 3, subBeat: 0, hidden: true }] },
      ])).toBe(false);
    });

    it('单键、方向键或滑条（含隐藏结点）存在非零 subBeat 时返回 true', () => {
      expect(hasNonZeroSubBeat([{ type: 'Single', lane: 0, beat: 1, subBeat: 1 }])).toBe(true);
      expect(hasNonZeroSubBeat([{ type: 'RDirectional', lane: 2, beat: 1, length: 1, subBeat: 2 }])).toBe(true);
      expect(hasNonZeroSubBeat([
        { type: 'Slide', connections: [{ beat: 1, lane: 0, subBeat: 0 }, { beat: 2, lane: 1, subBeat: 1, hidden: true }] },
      ])).toBe(true);
    });
  });
});
