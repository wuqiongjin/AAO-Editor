// 票 69 · 数字输入不再「每次按键 Number(e.target.value)」。
//
// 空串在 JS 里是 0 而不是「没填」，于是删到一半就落 0 / 被钳到下限，表现为「删不干净」。
// 用户可编辑的数字输入一律用字符串草稿 + 提交时解析（共享 NumberField，或同契约的小件）；
// 等级筛选要表达「空 = 不限」，自带一份草稿（票 69 回修：不再是有界下拉）。
// `type="range"` 的滑块读的是连续量，不在本票范围；仓里既有的正确范式
// （PlaybackRate / CurveConfigPanel / SeekStepConfigModal / ChartInfoDialog / DifficultyLevelField）也不动。
import { describe, expect, it } from 'vitest';
import { readStripped } from '@/tests/support/source';

/** 本票迁移过 / 约束住的消费方：它们不许再自己渲染数字输入或手搓解析 */
const MIGRATED = [
  'src/pages/audio/AudioPage.tsx',
  'src/pages/settings/SettingsPage.tsx',
  'src/pages/projects/components/OfficialSongPanel.tsx',
  'src/pages/projects/components/CommunityPostPanel.tsx',
  'src/pages/projects/components/LevelRangeFilter.tsx',
];

describe('票 69 · 数字输入统一走草稿提交', () => {
  it.each(MIGRATED)('%s 不再自己渲染 type="number"', (file) => {
    expect(readStripped(file)).not.toMatch(/type="number"/);
  });

  it('音频时长与缓存策略两处改用共享 NumberField', () => {
    expect(readStripped('src/pages/audio/AudioPage.tsx')).toMatch(/<NumberField/);
    expect(readStripped('src/pages/settings/SettingsPage.tsx')).toMatch(/<NumberField/);
  });

  it('等级筛选是两枚紧凑输入：空 = 不限，且不封顶等级（实曲有 36+）', () => {
    const lv = readStripped('src/pages/projects/components/LevelRangeFilter.tsx');
    expect(lv).not.toMatch(/<select/);
    expect(lv).not.toMatch(/POST_LEVEL_MAX|POST_LEVEL_MIN/);
    expect(lv).toMatch(/inputMode="numeric"/);
    expect(lv).toMatch(/placeholder=\{t\('projects\.filterLevelAny'\)\}/);
  });
});
