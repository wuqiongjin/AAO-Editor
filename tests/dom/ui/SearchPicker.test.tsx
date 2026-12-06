// @vitest-environment jsdom
// bestdori-integration 70：可搜索单选浮层的契约。
//
// 只测组件自身的交互（打开 / 搜索 / 键盘 / 关闭 / 空态）与结构（portal、行尾计数）。
// 真实宽度、264px 列表上限与滚动条外观 jsdom 量不出来，由 `tests/static/BandFilterPicker.test.ts`
// 锁 CSS 不变量 + 实机截图验收。
import '@testing-library/jest-dom/vitest';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import SearchPicker, { type SearchPickerOption } from '@/src/ui/SearchPicker';

const OPTIONS: SearchPickerOption[] = [
  { id: '', label: '全部乐队', meta: '40 首' },
  { id: '5', label: 'Roselia', meta: '12 首' },
  { id: '1', label: "Poppin'Party", meta: '10 首' },
  { id: '1004', label: '彩×日菜×千圣×麻弥×友希那', meta: '3 首' },
];

function renderPicker(overrides: Partial<Parameters<typeof SearchPicker>[0]> = {}) {
  const onPick = vi.fn();
  const props = {
    value: '',
    options: OPTIONS,
    triggerLabel: '乐队：全部乐队',
    panelLabel: '乐队列表',
    searchPlaceholder: '搜索乐队…',
    emptyText: '没有匹配的乐队',
    ...overrides,
  };
  render(<SearchPicker {...props} onPick={onPick} />);
  return { onPick };
}

/** 触发钮的无障碍名带当前值，用前缀锁住而不是拼全文（值会变） */
const trigger = () => screen.getByRole('button', { name: /^乐队：/ });
const panel = () => screen.getByRole('listbox', { name: '乐队列表' });
const search = () => screen.getByLabelText('搜索乐队…');

function openPicker(overrides: Partial<Parameters<typeof SearchPicker>[0]> = {}) {
  const utils = renderPicker(overrides);
  fireEvent.click(trigger());
  return utils;
}

describe('bestdori-integration 70 · 可搜索单选浮层', () => {
  describe('打开 / 关闭', () => {
    it('打开后面板 portal 到 body（不在组件原位），且焦点落在搜索框', () => {
      const { container } = render(<SearchPicker
        value=""
        options={OPTIONS}
        onPick={vi.fn()}
        triggerLabel="乐队：全部乐队"
        panelLabel="乐队列表"
        searchPlaceholder="搜索乐队…"
        emptyText="没有匹配的乐队"
      />);
      fireEvent.click(trigger());
      expect(container).not.toContainElement(panel());
      expect(panel()).toBeInTheDocument();
      expect(search()).toHaveFocus();
    });

    it('再次点触发钮收起，面板从 DOM 里消失', () => {
      renderPicker();
      fireEvent.click(trigger());
      fireEvent.click(trigger());
      expect(screen.queryByRole('listbox')).toBeNull();
    });

    it('Esc 关面板并把焦点还给触发钮', () => {
      renderPicker();
      fireEvent.click(trigger());
      fireEvent.keyDown(search(), { key: 'Escape' });
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(trigger()).toHaveFocus();
    });

    it('点面板外关闭', () => {
      renderPicker();
      fireEvent.click(trigger());
      fireEvent.pointerDown(document.body);
      expect(screen.queryByRole('listbox')).toBeNull();
    });

    it('重新打开时清空上一次的搜索词', () => {
      renderPicker();
      fireEvent.click(trigger());
      fireEvent.change(search(), { target: { value: 'rose' } });
      fireEvent.keyDown(search(), { key: 'Escape' });
      fireEvent.click(trigger());
      expect(search()).toHaveValue('');
      expect(screen.getAllByRole('option')).toHaveLength(OPTIONS.length);
    });

    it('Tab 不把焦点带出浮层（回到搜索框，不逃出宿主弹窗）', () => {
      renderPicker();
      fireEvent.click(trigger());
      const input = search();
      // fireEvent 返回是否为"未被 preventDefault"的派发结果
      expect(fireEvent.keyDown(input, { key: 'Tab' })).toBe(false);
      expect(input).toHaveFocus();
      expect(screen.getByRole('listbox', { name: '乐队列表' })).toBeInTheDocument();
    });
  });

  describe('定位', () => {
    it('面板开着时伸缩窗口：重新量触发钮，面板跟随（与 ScopePicker 同口径）', () => {
      renderPicker();
      const rect = { left: 120, bottom: 30 };
      vi.spyOn(trigger(), 'getBoundingClientRect').mockImplementation(() => ({
        left: rect.left,
        right: rect.left + 80,
        top: rect.bottom - 28,
        bottom: rect.bottom,
        width: 80,
        height: 28,
        x: rect.left,
        y: rect.bottom - 28,
        toJSON: () => ({}),
      }) as DOMRect);
      fireEvent.click(trigger());
      const panel = screen.getByRole('listbox', { name: '乐队列表' });
      expect(panel.style.left).toBe('120px');
      expect(panel.style.top).toBe('34px');

      rect.left = 400;
      rect.bottom = 50;
      fireEvent(window, new Event('resize'));

      expect(panel.style.left).toBe('400px');
      expect(panel.style.top).toBe('54px');
    });
  });

  describe('列表', () => {
    it('行尾带 meta（曲目数），行序 = 调用方给的序', () => {
      openPicker();
      const rows = screen.getAllByRole('option');
      expect(rows.map((r) => r.textContent)).toEqual([
        '全部乐队40 首',
        'Roselia12 首',
        "Poppin'Party10 首",
        '彩×日菜×千圣×麻弥×友希那3 首',
      ]);
    });

    it('当前值带 aria-selected，其余不带', () => {
      openPicker({ value: '1' });
      const rows = screen.getAllByRole('option');
      expect(rows[2]).toHaveAttribute('aria-selected', 'true');
      expect(rows[0]).toHaveAttribute('aria-selected', 'false');
    });

    it('搜索按显示名过滤，大小写不敏感', () => {
      openPicker();
      fireEvent.change(search(), { target: { value: 'ROSE' } });
      const rows = screen.getAllByRole('option');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toHaveTextContent('Roselia');
    });

    it('没有命中时给空态文案，不留一片空面板', () => {
      openPicker();
      fireEvent.change(search(), { target: { value: 'zzz' } });
      expect(screen.queryAllByRole('option')).toHaveLength(0);
      expect(panel()).toHaveTextContent('没有匹配的乐队');
    });
  });

  describe('选择', () => {
    it('点一行 → onPick(id) 并关面板，焦点回触发钮', () => {
      const { onPick } = openPicker();
      fireEvent.click(screen.getByRole('option', { name: /Roselia/ }));
      expect(onPick).toHaveBeenCalledWith('5');
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(trigger()).toHaveFocus();
    });

    it('键盘 ↑↓ 移高亮、Enter 选中（打开时高亮停在当前值上）', () => {
      const { onPick } = openPicker({ value: '1' });
      const input = search();
      // 当前值 Poppin'Party 高亮
      expect(screen.getByRole('option', { name: /Poppin'Party/ })).toHaveClass('is-active');
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(screen.getByRole('option', { name: /彩×日菜/ })).toHaveClass('is-active');
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(screen.getByRole('option', { name: /Roselia/ })).toHaveClass('is-active');
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onPick).toHaveBeenCalledWith('5');
      expect(screen.queryByRole('listbox')).toBeNull();
    });

    it('高亮不越过列表两端', () => {
      openPicker();
      const input = search();
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(screen.getByRole('option', { name: /全部乐队/ })).toHaveClass('is-active');
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(screen.getByRole('option', { name: /彩×日菜/ })).toHaveClass('is-active');
    });

    it('搜索后 Enter 选的是第一条命中，不是原列表里的位置', () => {
      const { onPick } = openPicker();
      fireEvent.change(search(), { target: { value: 'party' } });
      fireEvent.keyDown(search(), { key: 'Enter' });
      expect(onPick).toHaveBeenCalledWith('1');
    });
  });
});
