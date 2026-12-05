// 票 288：自绘下拉（ui/Select）的测试操作。
//
// 原生 select 的 `fireEvent.change` / `toHaveValue` / 常驻 `<option>` 全部失效：
// 值在触发钮的文本上，选项只在打开时 portal 到 body 的 listbox 里。
import { fireEvent, screen, within } from '@testing-library/react';

/** 打开下拉，返回 listbox（portal 到 body，不在宿主面板的 DOM 子树里） */
export function openSelect(trigger: HTMLElement): HTMLElement {
  fireEvent.click(trigger);
  return screen.getByRole('listbox');
}

/** 打开下拉并点选一项（按可访问名 / 文案） */
export function pickOption(trigger: HTMLElement, option: string | RegExp): void {
  const listbox = openSelect(trigger);
  fireEvent.click(within(listbox).getByRole('option', { name: option }));
}

/** 打开 → 读全部选项文案 → 收起（不选中任何项） */
export function optionLabels(trigger: HTMLElement): string[] {
  const listbox = openSelect(trigger);
  const labels = within(listbox).getAllByRole('option').map((option) => option.textContent ?? '');
  fireEvent.click(trigger);
  return labels;
}
