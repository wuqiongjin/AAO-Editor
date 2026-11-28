import { describe, expect, it } from 'vitest';
import { resolveScrollbarGutter } from '@/src/app/styles/scrollbarGutter';

describe('app · 经典滚动条补偿宽度', () => {
  it('不支持 scrollbar-gutter 或量不到经典滚动条时补偿为 0', () => {
    expect(resolveScrollbarGutter(110, 100, false)).toBe(0);
    expect(resolveScrollbarGutter(100, 100, true)).toBe(0);
    expect(resolveScrollbarGutter(Number.NaN, 100, true)).toBe(0);
  });

  it('按实测宽度补偿，但不超过面板 padding 的 10px', () => {
    expect(resolveScrollbarGutter(108, 100, true)).toBe(8);
    expect(resolveScrollbarGutter(110, 100, true)).toBe(10);
    expect(resolveScrollbarGutter(115, 100, true)).toBe(10);
  });
});
