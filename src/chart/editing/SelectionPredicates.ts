// 选区条目判定（issue 88 / 229 / 254；issue 273 起独立成中立模块，供矩阵 / 画布手势 / 水平镜像共用，
// 避免 `HorizontalMirror` 与 `ToolActionMatrix` 互相 import 形成环）。
import type { SelectionItem } from '../types';

/** 同一选择条目判定（同 kind/noteIndex/connIndex） */
export const sameSelectionItem = (a: SelectionItem, b: SelectionItem): boolean =>
  a.kind === b.kind && a.noteIndex === b.noteIndex &&
  (a.kind === 'note' ? true : a.connIndex === (b as Exclude<SelectionItem, { kind: 'note' }>).connIndex);

/**
 * issue 229 / 254：命中的滑条子件是否被选区里一条 `{kind:'note'}` 整条覆盖。
 * Ctrl+左键选整条滑条时选区是单条 `note`，光标命中却是 `slideNode`/`slideRegion`。
 */
export const hitCoveredByWholeNote = (
  hit: SelectionItem,
  selectedItems: readonly SelectionItem[],
): boolean =>
  hit.kind !== 'note' && selectedItems.some(
    it => it.kind === 'note' && it.noteIndex === hit.noteIndex,
  );

/** issue 88 / 254：命中 ∈ 选区，或命中子件被整条 `{kind:'note'}` 覆盖 */
export const selectionCoversHit = (
  hit: SelectionItem | null,
  selectedItems: readonly SelectionItem[],
): boolean => {
  if (!hit) return false;
  return selectedItems.some(it => sameSelectionItem(it, hit)) || hitCoveredByWholeNote(hit, selectedItems);
};
