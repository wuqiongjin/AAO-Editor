// 票 38 #2 上收的等级窗口纯函数；票 69 改为「单边可空」语义。
//
// v2 口径：每一边独立可空；只填最低 = ≥，只填最高 = ≤，两端 = 闭区间；
// NaN / ±Infinity 与 null / undefined 一样算「没填」；填反（min > max）自然成为空窗口。
import { describe, expect, it } from 'vitest';
import {
  formatLevelWindow, isLevelWindowActive, levelInWindow, normalizeLevelWindow,
} from '@/src/community/levelWindow';

describe('票 69 · normalizeLevelWindow（等级窗口归一化）', () => {
  it('两边都没填：窗口不生效', () => {
    expect(normalizeLevelWindow({})).toEqual({ lo: null, hi: null });
    expect(normalizeLevelWindow({ levelMin: undefined, levelMax: undefined })).toEqual({ lo: null, hi: null });
    expect(normalizeLevelWindow({ levelMin: null, levelMax: null })).toEqual({ lo: null, hi: null });
  });

  it('单边可空：只填一边时另一边保持 null（不再取同值）', () => {
    expect(normalizeLevelWindow({ levelMin: 28 })).toEqual({ lo: 28, hi: null });
    expect(normalizeLevelWindow({ levelMax: 30 })).toEqual({ lo: null, hi: 30 });
    expect(normalizeLevelWindow({ levelMin: null, levelMax: 30 })).toEqual({ lo: null, hi: 30 });
  });

  it('两端都填：原样保留（不再按 min/max 排序）', () => {
    expect(normalizeLevelWindow({ levelMin: 28, levelMax: 30 })).toEqual({ lo: 28, hi: 30 });
    expect(normalizeLevelWindow({ levelMin: 30, levelMax: 28 })).toEqual({ lo: 30, hi: 28 });
  });

  it('NaN / ±Infinity 与非有限值都算「没填」，不穿透成 NaN', () => {
    expect(normalizeLevelWindow({ levelMin: NaN, levelMax: NaN })).toEqual({ lo: null, hi: null });
    expect(normalizeLevelWindow({ levelMin: NaN, levelMax: 20 })).toEqual({ lo: null, hi: 20 });
    expect(normalizeLevelWindow({ levelMin: 20, levelMax: NaN })).toEqual({ lo: 20, hi: null });
    expect(normalizeLevelWindow({ levelMin: Infinity, levelMax: 20 })).toEqual({ lo: null, hi: 20 });
    expect(normalizeLevelWindow({ levelMin: -Infinity, levelMax: 20 })).toEqual({ lo: null, hi: 20 });
  });
});

describe('票 69 · levelInWindow / isLevelWindowActive', () => {
  it('两端不限 = 不筛', () => {
    const window = normalizeLevelWindow({});
    expect(isLevelWindowActive(window)).toBe(false);
    expect(levelInWindow(999, window)).toBe(true);
  });

  it('只最低 = ≥；只最高 = ≤；两端 = 闭区间', () => {
    const min = normalizeLevelWindow({ levelMin: 28 });
    expect(levelInWindow(27, min)).toBe(false);
    expect(levelInWindow(28, min)).toBe(true);
    expect(levelInWindow(35, min)).toBe(true);

    const max = normalizeLevelWindow({ levelMax: 30 });
    expect(levelInWindow(1, max)).toBe(true);
    expect(levelInWindow(30, max)).toBe(true);
    expect(levelInWindow(31, max)).toBe(false);

    const both = normalizeLevelWindow({ levelMin: 28, levelMax: 30 });
    expect([27, 28, 29, 30, 31].map((lv) => levelInWindow(lv, both))).toEqual([false, true, true, true, false]);
  });

  it('填反（lo > hi）= 空窗口：任何等级都不命中', () => {
    const reversed = normalizeLevelWindow({ levelMin: 30, levelMax: 28 });
    expect(isLevelWindowActive(reversed)).toBe(true);
    expect([0, 1, 28, 29, 30, 35, 999].some((lv) => levelInWindow(lv, reversed))).toBe(false);
  });
});

describe('票 69 · formatLevelWindow（摘要与结果同源）', () => {
  it('两端 / 单边分别写成 区间 / ≥ / ≤；两端不限不显示', () => {
    expect(formatLevelWindow(normalizeLevelWindow({}))).toBeNull();
    expect(formatLevelWindow(normalizeLevelWindow({ levelMin: 28, levelMax: 30 }))).toBe('Lv 28–30');
    expect(formatLevelWindow(normalizeLevelWindow({ levelMin: 28 }))).toBe('Lv ≥28');
    expect(formatLevelWindow(normalizeLevelWindow({ levelMax: 30 }))).toBe('Lv ≤30');
  });
});
