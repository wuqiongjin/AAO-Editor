// issue 308 单测：轻量视图同步直出 vs 超长滑条/大谱面/播放态异步分流
import { describe, expect, it } from 'vitest';
import { isLightweightCodeTarget } from '@/src/chart/components/code-editor/ChartCodeEditorModal';
import type { ChartNote } from '@/src/chart/types';

describe('issue 308 · isLightweightCodeTarget 规模与播放态分流', () => {
  it('轻量对象视图与小谱面同步直出；超长滑条、大谱面及播放态完整视图走异步', () => {
    const shortSlide: ChartNote = {
      type: 'Slide',
      connections: [
        { beat: 1, lane: 1 },
        { beat: 2, lane: 2 },
        { beat: 3, lane: 3 },
      ],
    };
    const hugeSlide: ChartNote = {
      type: 'Slide',
      connections: Array.from({ length: 150 }, (_, i) => ({ beat: i * 0.25, lane: i % 7 })),
    };
    const smallChart: ChartNote[] = [
      { type: 'BPM', beat: 0, bpm: 160 },
      shortSlide,
      { type: 'Single', beat: 4, lane: 2 },
    ];
    const largeChart: ChartNote[] = [
      { type: 'BPM', beat: 0, bpm: 160 },
      ...Array.from({ length: 320 }, (_, i): ChartNote => ({ type: 'Single', beat: i + 1, lane: i % 7 })),
    ];
    const fewNotesWithHugeSlides: ChartNote[] = [
      { type: 'BPM', beat: 0, bpm: 160 },
      hugeSlide,
      hugeSlide,
      hugeSlide,
    ];

    // 结点视图恒轻量
    expect(isLightweightCodeTarget(fewNotesWithHugeSlides, { kind: 'note', noteIndex: 1, connIndex: 0 }, true)).toBe(true);
    // 短滑条整条 & 短子段轻量
    expect(isLightweightCodeTarget(smallChart, { kind: 'note', noteIndex: 1 })).toBe(true);
    expect(isLightweightCodeTarget(smallChart, { kind: 'note', noteIndex: 1, span: { start: 0, end: 2 } })).toBe(true);
    // 超长滑条整条 & 超长子段走异步
    expect(isLightweightCodeTarget(fewNotesWithHugeSlides, { kind: 'note', noteIndex: 1 })).toBe(false);
    expect(isLightweightCodeTarget(fewNotesWithHugeSlides, { kind: 'note', noteIndex: 1, span: { start: 0, end: 120 } })).toBe(false);
    // 小谱面暂停态直出，播放态走异步（265 护栏）
    expect(isLightweightCodeTarget(smallChart, { kind: 'chart' }, false)).toBe(true);
    expect(isLightweightCodeTarget(smallChart, { kind: 'chart' }, true)).toBe(false);
    // 大谱面与少量音符但超长滑条总节点超预算走异步（102/297 护栏）
    expect(isLightweightCodeTarget(largeChart, { kind: 'chart' }, false)).toBe(false);
    expect(isLightweightCodeTarget(fewNotesWithHugeSlides, { kind: 'chart' }, false)).toBe(false);
  });
});
