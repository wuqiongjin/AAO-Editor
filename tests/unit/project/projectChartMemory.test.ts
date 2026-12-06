// chart-projects 46：每工程上次打开谱面的读写与容错。
// 口径：它是"这个工程上次看的是哪张"的提示 —— 任何读失败都必须静默回 null，让调用方回落首张。
import { describe, expect, it, vi } from 'vitest';
import {
  PROJECT_CHART_MEMORY_KEY,
  forgetRememberedChart,
  loadRememberedChartId,
  rememberChartId,
} from '@/src/project/projectChartMemory';
import type { PointerStorage } from '@/src/project/currentProjectPointer';

function memStorage(seed?: string): PointerStorage & { raw: () => string | null } {
  let data: string | null = seed ?? null;
  return {
    raw: () => data,
    getItem: (k) => (k === PROJECT_CHART_MEMORY_KEY ? data : null),
    setItem: (k, v) => { if (k === PROJECT_CHART_MEMORY_KEY) data = v; },
    removeItem: (k) => { if (k === PROJECT_CHART_MEMORY_KEY) data = null; },
  };
}

describe('chart-projects 46 · 每工程记住上次打开的谱面', () => {
  it('往返；每个工程各自一条，互不覆盖', () => {
    const st = memStorage();
    rememberChartId('pA', 'cEX', st);
    rememberChartId('pB', 'cHD', st);
    expect(loadRememberedChartId('pA', st)).toBe('cEX');
    expect(loadRememberedChartId('pB', st)).toBe('cHD');

    rememberChartId('pA', 'cSP', st);
    expect(loadRememberedChartId('pA', st)).toBe('cSP');
    expect(loadRememberedChartId('pB', st)).toBe('cHD'); // B 不被 A 覆盖
    expect(JSON.parse(st.raw()!)).toEqual({ pA: 'cSP', pB: 'cHD' });
  });

  it('无存储 / 无值 / 无该工程 → null', () => {
    expect(loadRememberedChartId('pA', null)).toBeNull();
    expect(loadRememberedChartId('pA', memStorage())).toBeNull();
    const st = memStorage();
    rememberChartId('pB', 'c1', st);
    expect(loadRememberedChartId('pA', st)).toBeNull();
  });

  it('坏 JSON / 非对象 / 数组 / 字段非字符串 / 空串 → 全静默回 null（不抛）', () => {
    expect(loadRememberedChartId('pA', memStorage('{oops'))).toBeNull();
    expect(loadRememberedChartId('pA', memStorage('null'))).toBeNull();
    expect(loadRememberedChartId('pA', memStorage('[]'))).toBeNull();
    expect(loadRememberedChartId('pA', memStorage('"pA"'))).toBeNull();
    expect(loadRememberedChartId('pA', memStorage('{}'))).toBeNull();
    expect(loadRememberedChartId('pA', memStorage(JSON.stringify({ pA: null })))).toBeNull();
    expect(loadRememberedChartId('pA', memStorage(JSON.stringify({ pA: 7 })))).toBeNull();
    expect(loadRememberedChartId('pA', memStorage(JSON.stringify({ pA: '' })))).toBeNull();
    expect(loadRememberedChartId('pA', memStorage(JSON.stringify({ '': 'c1' })))).toBeNull();
  });

  it('坏数据会被下一次写入覆盖掉（不把整张表拖死）', () => {
    const st = memStorage('{oops');
    rememberChartId('pA', 'c1', st);
    expect(JSON.parse(st.raw()!)).toEqual({ pA: 'c1' });
  });

  it('forget 只删该工程；删空后整个键移除', () => {
    const st = memStorage();
    rememberChartId('pA', 'c1', st);
    rememberChartId('pB', 'c2', st);

    forgetRememberedChart('pA', st);
    expect(loadRememberedChartId('pA', st)).toBeNull();
    expect(loadRememberedChartId('pB', st)).toBe('c2');

    forgetRememberedChart('pB', st);
    expect(st.raw()).toBeNull(); // 空表不留 "{}"
    expect(() => forgetRememberedChart('pGone', st)).not.toThrow();
  });

  it('同值写入不重复落盘（短路）', () => {
    const st = memStorage();
    rememberChartId('pA', 'c1', st);
    const setSpy = vi.spyOn(st, 'setItem');
    rememberChartId('pA', 'c1', st);
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('存储本身抛错时静默：读回 null、写 / 清不炸', () => {
    const broken: PointerStorage = {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('quota'); },
      removeItem: () => { throw new Error('denied'); },
    };
    expect(loadRememberedChartId('pA', broken)).toBeNull();
    expect(() => rememberChartId('pA', 'c1', broken)).not.toThrow();
    expect(() => forgetRememberedChart('pA', broken)).not.toThrow();
  });
});
