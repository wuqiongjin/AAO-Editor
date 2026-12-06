import { describe, expect, it } from 'vitest';
import { readStripped } from '@/tests/support/source';

describe('issue 226 · WorkspacePage 开播前强刷在途未决同步（静态源码锁测）', () => {
  const editor = readStripped('src/pages/workspace/WorkspacePage.tsx');

  it('声明了 flushPendingKeysSync 回调以支持即时刷新', () => {
    expect(editor).toContain('flushPendingKeysSync');
  });

  it('handleTogglePlay 开播前必须执行 flushPendingKeysSync', () => {
    const idxToggle = editor.indexOf('const handleTogglePlay = useCallback');
    expect(idxToggle).toBeGreaterThan(0);
    const body = editor.slice(idxToggle, idxToggle + 300);
    expect(body).toMatch(/flushPendingKeysSync\(\);\s*togglePlay\(\);/);
  });

  it('jumpToMarker 开播前必须执行 flushPendingKeysSync', () => {
    const idxJump = editor.indexOf('const jumpToMarker = useCallback');
    expect(idxJump).toBeGreaterThan(0);
    const body = editor.slice(idxJump, idxJump + 300);
    expect(body).toMatch(/flushPendingKeysSync\(\);\s*sessionJumpToMarker\(\);/);
  });

  it('issue 259：无非零 subBeat 时仅改 beatDisplay 在进防抖/setChart 前提前 return', () => {
    const idxEffect = editor.indexOf('onlyBeatDisplayChanged');
    expect(idxEffect).toBeGreaterThan(0);
    const idxAssign = editor.indexOf('pendingChartParamsRef.current = { notes, beatDisplay };', idxEffect);
    expect(idxAssign).toBeGreaterThan(idxEffect);
    const guard = editor.slice(idxEffect, idxAssign);
    expect(guard).toContain('prev.beatDisplay !== beatDisplay');
    expect(guard).toContain('pendingChartParamsRef.current === null');
    expect(guard).toContain('!hasNonZeroSubBeat(notes)');
    expect(guard).toMatch(/\breturn\s*;/);
  });
});

describe('issue 259 · noteLayerCache 播放分支无裸 tiles.clear()（静态源码锁测）', () => {
  const cacheSrc = readStripped('src/rendering/pipeline/noteLayerCache.ts');

  it('全文件仅 reset、directNotes 直渲退化与 invalidateGeometryBasis（带直绘兜底）允许调用 tiles.clear()', () => {
    const clearMatches = [...cacheSrc.matchAll(/\btiles\.clear\(\)/g)];
    expect(clearMatches.length).toBe(3);

    const resetStart = cacheSrc.indexOf('function reset()');
    const resetEnd = cacheSrc.indexOf('function invalidateTilesForBeatRange');
    const geomStart = cacheSrc.indexOf('function invalidateGeometryBasis(');
    const geomEnd = cacheSrc.indexOf('function reconcileBasisAndNotes(');
    const directStart = cacheSrc.indexOf('if (rc.directNotes || es > MAX_CACHE_ES)');
    const directEnd = cacheSrc.indexOf('reconcileBasisAndNotes(rc, viewIds)');

    expect(resetStart).toBeGreaterThan(0);
    expect(geomStart).toBeGreaterThan(0);
    expect(directStart).toBeGreaterThan(0);

    for (const m of clearMatches) {
      const idx = m.index!;
      const inReset = idx > resetStart && idx < resetEnd;
      const inGeom = idx > geomStart && idx < geomEnd;
      const inDirect = idx > directStart && idx < directEnd;
      expect(inReset || inGeom || inDirect).toBe(true);
    }

    const geomInvBody = cacheSrc.slice(geomStart, geomEnd);
    expect(geomInvBody).toContain('rc.playing && hadBasis');
    expect(geomInvBody).toContain('deferredScrollTiles.add');
  });
});
