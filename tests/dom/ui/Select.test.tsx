// @vitest-environment jsdom
// 票 288：可复用下拉（ui/Select）的组件契约。
//
// 原生 select 的测试手法（toHaveValue / 常驻 option / fireEvent.change）在这里全部失效：
// 值在触发钮文本上，选项只在打开时 portal 到 body 的 listbox 里，焦点始终留在触发钮。
//
// 定位与真实宽度 jsdom 量不出来（没有布局引擎），这里只锁：
//   打开 / 选中回调（字符串与数字）/ 点外关 / Esc / 方向键与 Home、End / 禁用 / 未知值回落 /
//   maxRows 限高 / 滚动关闭 / Tab 不陷进浮层 / Dialog 两级 Esc / 点选项不把宿主面板收掉。
import '@testing-library/jest-dom/vitest';
import { describe, expect, it, vi } from 'vitest';
import { useRef, useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import Select from '@/src/ui/Select';
import Dialog from '@/src/ui/Dialog';
import { useDismissOnOutside } from '@/src/ui/useDismissOnOutside';
import { isEditableTarget } from '@/src/settings/ShortcutConfig';

const STRING_OPTIONS = [
  { value: 'auto', label: '自动（推荐）' },
  { value: 'mp4', label: 'MP4' },
  { value: 'webm', label: 'WebM' },
] as const;

const trigger = () => screen.getByRole('combobox', { name: '文件格式' });
const listbox = () => screen.getByRole('listbox', { name: '文件格式' });

function renderSelect(overrides: Partial<Parameters<typeof Select<string>>[0]> = {}) {
  const onChange = vi.fn();
  const utils = render(
    <Select
      label="文件格式"
      value="auto"
      options={STRING_OPTIONS}
      onChange={onChange}
      {...overrides}
    />,
  );
  return { onChange, ...utils };
}

describe('票 288 · 自绘下拉', () => {
  describe('触发钮', () => {
    it('是 combobox：aria-haspopup / aria-expanded / aria-controls 齐全，值写在文本上', () => {
      renderSelect();
      const btn = trigger();
      expect(btn).toHaveAttribute('aria-haspopup', 'listbox');
      expect(btn).toHaveAttribute('aria-expanded', 'false');
      expect(btn).toHaveTextContent('自动（推荐）');
      expect(btn).not.toHaveAttribute('aria-activedescendant');

      fireEvent.click(btn);
      expect(btn).toHaveAttribute('aria-expanded', 'true');
      expect(btn).toHaveAttribute('aria-controls', listbox().id);
    });

    it('宽度探针：渲染全部选项文案（含禁用项）、对读屏隐藏，触发钮只显示当前值', () => {
      const { container } = renderSelect({
        options: [
          { value: 'a', label: '短' },
          { value: 'b', label: '很长很长的一个选项' },
          { value: 'c', label: '禁用项', disabled: true },
        ],
        value: 'a',
      });
      const sizer = container.querySelector('.ui-select__sizer');
      expect(sizer).toHaveAttribute('aria-hidden', 'true');
      expect([...(sizer?.querySelectorAll('.ui-select__sizer-label') ?? [])].map((n) => n.textContent))
        .toEqual(['短', '很长很长的一个选项', '禁用项']);
      // 探针只贡献宽度，不能把文案漏进触发钮的读屏名 / 文本
      expect(trigger()).toHaveTextContent(/^短$/);
    });

    it('未知值的回落显示：显示原始值，不空白', () => {
      renderSelect({ value: 'gone' });
      expect(trigger()).toHaveTextContent('gone');
      fireEvent.click(trigger());
      // 打开时高亮落在第一个可用项（没有"当前值"可落）
      expect(trigger()).toHaveAttribute('aria-activedescendant', expect.stringContaining('-opt-0'));
    });

    it('禁用项跳过、不能选中', () => {
      const { onChange } = renderSelect({
        options: [
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B', disabled: true },
          { value: 'c', label: 'C' },
        ],
        value: 'a',
      });
      fireEvent.click(trigger());
      expect(trigger()).toHaveAttribute('aria-activedescendant', expect.stringContaining('-opt-0'));
      // ↓ 跳过禁用项 B，落在 C
      fireEvent.keyDown(trigger(), { key: 'ArrowDown' });
      expect(trigger()).toHaveAttribute('aria-activedescendant', expect.stringContaining('-opt-2'));
      fireEvent.keyDown(trigger(), { key: 'Enter' });
      expect(onChange).toHaveBeenCalledWith('c');
    });

    it('整控件禁用：点不开、选项也不出现', () => {
      renderSelect({ disabled: true });
      expect(trigger()).toBeDisabled();
      fireEvent.click(trigger());
      expect(screen.queryByRole('listbox')).toBeNull();
    });
  });

  describe('选中与关闭', () => {
    it('点选项：回调原始字符串值并收起，焦点回到触发钮', () => {
      const { onChange } = renderSelect();
      fireEvent.click(trigger());
      fireEvent.click(within(listbox()).getByRole('option', { name: 'WebM' }));

      expect(onChange).toHaveBeenCalledWith('webm');
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(trigger()).toHaveFocus();
    });

    it('数字值保持数字类型（时间精度 / 节拍线那类）', () => {
      const onChange = vi.fn();
      render(
        <Select<number>
          label="时间标记"
          value={5}
          options={[{ value: 5, label: '5 秒' }, { value: 10, label: '10 秒' }]}
          onChange={onChange}
        />,
      );
      fireEvent.click(screen.getByRole('combobox', { name: '时间标记' }));
      fireEvent.click(screen.getByRole('option', { name: '10 秒' }));
      expect(onChange).toHaveBeenCalledWith(10);
    });

    it('点外面关；Esc 只关浮层、焦点不离开触发钮', () => {
      renderSelect();
      fireEvent.click(trigger());
      fireEvent.pointerDown(document.body);
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(trigger()).toHaveFocus();

      fireEvent.click(trigger());
      fireEvent.keyDown(trigger(), { key: 'Escape' });
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(trigger()).toHaveFocus();
    });

    it('宿主面板滚动 → 收起；浮层自己列表滚动 → 不收', () => {
      renderSelect();
      fireEvent.click(trigger());
      fireEvent.scroll(listbox());
      expect(screen.getByRole('listbox')).toBeInTheDocument();

      fireEvent.scroll(document.body);
      expect(screen.queryByRole('listbox')).toBeNull();
    });

    it('无关容器的滚动不收（票 300：播放 RAF 写的是触发钮的兄弟容器）', () => {
      renderSelect();
      fireEvent.click(trigger());
      const unrelatedHost = document.createElement('div');
      document.body.appendChild(unrelatedHost);
      fireEvent.scroll(unrelatedHost);
      expect(screen.getByRole('listbox')).toBeInTheDocument();
      unrelatedHost.remove();
    });
  });

  describe('键盘', () => {
    it('关闭态 ↓ 打开并高亮当前值（不直接改值）', () => {
      const { onChange } = renderSelect();
      fireEvent.keyDown(trigger(), { key: 'ArrowDown' });
      expect(listbox()).toBeInTheDocument();
      expect(trigger()).toHaveAttribute('aria-activedescendant', expect.stringContaining('-opt-0'));
      expect(onChange).not.toHaveBeenCalled();
    });

    it('↑↓ 移动、Enter 选中', () => {
      const { onChange } = renderSelect();
      fireEvent.click(trigger());
      fireEvent.keyDown(trigger(), { key: 'ArrowDown' });
      expect(trigger()).toHaveAttribute('aria-activedescendant', expect.stringContaining('-opt-1'));
      fireEvent.keyDown(trigger(), { key: 'Enter' });
      expect(onChange).toHaveBeenCalledWith('mp4');
      expect(screen.queryByRole('listbox')).toBeNull();
    });

    it('Home / End 跳首尾', () => {
      renderSelect();
      fireEvent.click(trigger());
      fireEvent.keyDown(trigger(), { key: 'End' });
      expect(trigger()).toHaveAttribute('aria-activedescendant', expect.stringContaining('-opt-2'));
      fireEvent.keyDown(trigger(), { key: 'Home' });
      expect(trigger()).toHaveAttribute('aria-activedescendant', expect.stringContaining('-opt-0'));
    });

    it('Tab 收起浮层，焦点留在触发钮（不进入 portal）', () => {
      renderSelect();
      trigger().focus();
      fireEvent.click(trigger());
      fireEvent.keyDown(trigger(), { key: 'Tab' });
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(trigger()).toHaveFocus();
    });

    it('聚焦触发钮时属于可编辑目标（应用级快捷键放行，票 288 P0-2）', () => {
      renderSelect();
      expect(isEditableTarget(trigger())).toBe(true);
    });
  });

  describe('限高', () => {
    it('maxRows 换算成面板内联 max-height（jsdom 无 scrollIntoView，按内联样式断言）', () => {
      renderSelect({ maxRows: 2 });
      fireEvent.click(trigger());
      expect(listbox()).toHaveStyle({ maxHeight: '68px' });
    });

    it('默认上限 280px', () => {
      renderSelect();
      fireEvent.click(trigger());
      expect(listbox()).toHaveStyle({ maxHeight: '280px' });
    });
  });

  describe('嵌套', () => {
    it('点选项时宿主面板的 useDismissOnOutside 不自关（P0-1）', () => {
      function Host() {
        const [open, setOpen] = useState(true);
        const ref = useRef<HTMLDivElement>(null);
        useDismissOnOutside(open, () => setOpen(false), [ref]);
        return (
          <div ref={ref}>
            {open ? (
              <Select label="文件格式" value="auto" options={STRING_OPTIONS} onChange={() => {}} />
            ) : (
              <span>宿主已关</span>
            )}
          </div>
        );
      }
      render(<Host />);
      fireEvent.click(trigger());
      const option = within(listbox()).getByRole('option', { name: 'MP4' });
      // 真实事件序：pointerdown 先到（宿主钩子是捕获阶段），click 才选中
      fireEvent.pointerDown(option);
      fireEvent.click(option);
      expect(screen.queryByText('宿主已关')).toBeNull();
      expect(trigger()).toBeInTheDocument();
    });

    it('放在 Dialog 里：第一次 Esc 只关浮层，第二次才关弹窗（P0-3）', () => {
      function Harness() {
        const [open, setOpen] = useState(true);
        if (!open) return <span>弹窗已关</span>;
        return (
          <Dialog
            title="测试弹窗"
            onClose={() => setOpen(false)}
            footer={<button type="button">好</button>}
          >
            <Select label="文件格式" value="auto" options={STRING_OPTIONS} onChange={() => {}} />
          </Dialog>
        );
      }
      render(<Harness />);
      fireEvent.click(trigger());

      fireEvent.keyDown(trigger(), { key: 'Escape' });
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(screen.getByRole('dialog', { name: '测试弹窗' })).toBeInTheDocument();

      fireEvent.keyDown(trigger(), { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.getByText('弹窗已关')).toBeInTheDocument();
    });

    it('触发钮被摘出布局（宿主 hidden 保活）时浮层一起收，不留孤儿（P0-1 附带）', async () => {
      renderSelect();
      fireEvent.click(trigger());
      expect(listbox()).toBeInTheDocument();
      // jsdom 不排版 ⇒ getClientRects() 恒为空，等价于"触发钮已经被祖先 display:none 摘掉"。
      // 真实浏览器里点浮层滚动条也会失焦，但那时触发钮仍有盒子，不会被这条兜底关掉。
      fireEvent.focusOut(trigger());
      await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    });
  });
});
