// BPM 数值配色唯一决定处（从 render.ts 拆出的共享叶子，issue 18）。
import { gridBpmNegativeColor, gridThemeBpmColor, type GridStylePreset } from './gridStyle';

/**
 * **末条 BPM 为负**的警示色（issue 142）：与倒流色（品红/紫，合法写法）区分开——
 * 这条 = 「导出后 Bestdori 打不开」，故取危险红（与 START 青 / END 橙 / 选中黄 / 倒流紫 都不同相）。
 */
export const BPM_TAIL_WARNING_COLOR = '#FF5A5A';

/**
 * BPM 数值配色 —— **唯一决定处**（issue 105 锁的"负值取色只有一个消费点"）：
 * 末条非法负 → 警示色；负值 → 该主题的倒流色；其余 → 主题主色。
 * 片段粘贴的幽灵数值也走这里：与实线数值同色，重叠时读起来才像"这个值会被替换成它"。
 */
export function bpmLabelColor(
  bpm: number,
  preset: GridStylePreset,
  warning = false,
): string {
  if (warning) return BPM_TAIL_WARNING_COLOR;
  return bpm < 0 ? gridBpmNegativeColor(preset) : gridThemeBpmColor(preset);
}
