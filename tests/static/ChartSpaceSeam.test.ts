// issue 134：布局轴几何只有一份生命周期。锁接线，不锁 ADR-0010 取解细则。
import { describe, it, expect } from 'vitest';
import { readStripped } from '@/tests/support/source';

const space = readStripped('src/chart/geometry/ChartSpace.ts');
const canvas = readStripped('src/chart/components/canvas/FinalVirtualCanvas.tsx');
const scroll = readStripped('src/playback/useScrollModel.ts');
const editor = readStripped('src/pages/workspace/WorkspacePage.tsx');
const geometrySrc = readStripped('src/chart/geometry/ChartGeometry.ts');
const noteEditingSrc = readStripped('src/chart/editing/NoteEditing.ts');
// architecture-refactor/09（候选 4）：useChartSpace 的装配搬进谱面视口会话，断言随宿主改锚；语义未动。
const viewSession = readStripped('src/playback/useChartViewSession.ts');

describe('一份 ChartGeometry 生命周期（issue 134）', () => {
  it('应用侧秒域几何只在 ChartSpace 构造', () => {
    expect(space).toMatch(/new ChartGeometry\s*\(/);
    expect(space).toMatch(/\{\s*seconds:/);
    expect(canvas).not.toMatch(/new ChartGeometry\s*\(/);
    expect(scroll).not.toMatch(/new ChartGeometry\s*\(/);
  });

  it('谱面视口会话组装 useChartSpace，scroll 与画布 bind 同一 geometry', () => {
    expect(viewSession).toMatch(/useChartSpace\s*\(/);
    expect(editor).toMatch(/<FinalVirtualCanvas[\s\S]*geometry=\{geometry\}/);
    expect(scroll).toMatch(/configure\s*\(\s*geometry/);
  });

  it('HUD 计数走时间域（播放秒 × 像素密度），不旁路 secondsToBeat / 最大 beat 解', () => {
    expect(canvas).toMatch(/countNotesUpToPos\s*\(/);
    expect(canvas).toMatch(/virtualPxPerSecond/);
    expect(canvas).not.toMatch(/countNotesUpToBeat\s*\(/);
    expect(canvas).not.toMatch(/beatOfSeconds\s*\(/);
    expect(canvas).not.toMatch(/secondsToBeat\s*\(/);
    // issue 269：拍 → pos 映射由调用方注入，计数函数内不得构造时间线（HUD 每 tick 调用）
    expect(noteEditingSrc).not.toMatch(/new BpmTimeline\s*\(/);
    expect(noteEditingSrc).not.toMatch(/getBpmEvents\s*\(/);
    // issue 179：判定线 BPM 读数收口到 ChartGeometry.bpmAtSeconds（同一最大 beat 解所在段）
    expect(canvas).toMatch(/geometry\.bpmAtSeconds\s*\(/);
    const bpmAt = geometrySrc.slice(geometrySrc.indexOf('bpmAtSeconds(seconds'));
    expect(bpmAt.slice(0, bpmAt.indexOf('}'))).toMatch(/segmentIndexOfSeconds\s*\(/);
    expect(editor).not.toMatch(/secondsSegmentIndex\s*\(/);
  });
});
