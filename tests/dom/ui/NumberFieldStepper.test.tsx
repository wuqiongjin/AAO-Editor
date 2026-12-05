// @vitest-environment jsdom
// 票 289：NumberField 的两侧 −/+ 步进（方案 B）。
//
// 锁的是「共享数值语义不变、只换外观」：
//   - 仍是 `spinbutton`（读屏与既有测试依赖这个 role）；
//   - ± 走同一个提交路径（越界钳制、小数步长、浮点噪声收味）；
//   - readOnly / disabled 同步禁用两枚按钮；
//   - 指针按下先走一步，按住 400ms 后 60ms/次连加；松开 / 移出 / 取消即停；
//   - 键盘 Enter 仍提交，且指针点击不会与键盘 click 双触发。
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import NumberField, { type NumberFieldProps } from '@/src/ui/NumberField';
import { setActiveUiLanguage } from '@/src/i18n';

interface HarnessProps extends Partial<NumberFieldProps> {
  onCommit: (value: number) => void;
  initial?: number;
}

/** 受控宿主：让 ± 连点能拿到更新后的 value，而不是停在首次渲染的旧值。 */
function Harness({ onCommit, initial = 5, ...props }: HarnessProps) {
  const [value, setValue] = useState(initial);
  return (
    <NumberField
      value={value}
      onCommit={(next) => {
        onCommit(next);
        setValue(next);
      }}
      ariaLabel="数量"
      stepper
      {...props}
    />
  );
}

function setup({ onCommit = vi.fn(), ...rest }: Partial<HarnessProps> = {}) {
  render(<Harness onCommit={onCommit} {...rest} />);
  return {
    onCommit,
    input: screen.getByRole('spinbutton', { name: '数量' }) as HTMLInputElement,
    dec: screen.getByRole('button', { name: '数量：减少' }),
    inc: screen.getByRole('button', { name: '数量：增加' }),
  };
}

beforeEach(() => setActiveUiLanguage('zh-CN'));
afterEach(() => vi.useRealTimers());

describe('票 289 · NumberField 两侧步进', () => {
  it('保留 spinbutton 语义，两枚按钮带控件名参数', () => {
    const { input, dec, inc } = setup();
    expect(input).toHaveAttribute('type', 'number');
    expect(dec).toBeInTheDocument();
    expect(inc).toBeInTheDocument();
  });

  it('根节点承载调用方的布局类名，输入框固定用共享外观类', () => {
    const { input } = setup({ className: 'number-control' });
    expect(document.querySelector('.ui-stepper')).toHaveClass('number-control');
    expect(input).toHaveClass('ui-stepper__value');
    expect(input).not.toHaveClass('number-control');
  });

  it('± 以 step 提交，连点跟着更新后的值走', () => {
    const { onCommit, input, dec, inc } = setup();
    fireEvent.click(inc);
    expect(onCommit).toHaveBeenLastCalledWith(6);
    fireEvent.click(inc);
    expect(onCommit).toHaveBeenLastCalledWith(7);
    fireEvent.click(dec);
    expect(onCommit).toHaveBeenLastCalledWith(6);
    expect(input).toHaveValue(6);
  });

  it('越界钳到 min / max，并回显钳后值', () => {
    const { onCommit, input, inc } = setup({ initial: 9, min: 1, max: 10 });
    fireEvent.click(inc);
    expect(onCommit).toHaveBeenLastCalledWith(10);
    fireEvent.click(inc);
    expect(onCommit).toHaveBeenLastCalledWith(10); // 已在上界，不再越界
    expect(input).toHaveValue(10);
  });

  it('小数步长不攒浮点尾巴（0.1 + 0.1）', () => {
    const { onCommit, input, inc } = setup({ initial: 1, min: 0.1, max: 10, step: 0.1 });
    fireEvent.click(inc);
    fireEvent.click(inc);
    expect(onCommit).toHaveBeenLastCalledWith(1.2);
    expect(input).toHaveValue(1.2);
  });

  it('readOnly：输入只显示值，两枚按钮同步禁用', () => {
    const { onCommit, input, dec, inc } = setup({ readOnly: true });
    expect(input).toHaveAttribute('readonly');
    expect(dec).toBeDisabled();
    expect(inc).toBeDisabled();
    fireEvent.click(inc);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('disabled：输入与按钮一起禁用', () => {
    const { onCommit, input, dec, inc } = setup({ disabled: true });
    expect(input).toBeDisabled();
    expect(dec).toBeDisabled();
    expect(inc).toBeDisabled();
    fireEvent.click(inc);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('按住 400ms 后以 60ms/次连加；松开后单击不再补一步', () => {
    vi.useFakeTimers();
    const calls: number[] = [];
    const { inc } = setup({ initial: 5, onCommit: (v) => calls.push(v) });

    fireEvent.pointerDown(inc);
    expect(calls).toEqual([6]); // 按下先走一步

    act(() => { vi.advanceTimersByTime(399); });
    expect(calls).toEqual([6]);

    act(() => { vi.advanceTimersByTime(1); });
    act(() => { vi.advanceTimersByTime(60); });
    expect(calls).toEqual([6, 7]);

    act(() => { vi.advanceTimersByTime(120); });
    expect(calls).toEqual([6, 7, 8, 9]);

    fireEvent.pointerUp(inc);
    fireEvent.click(inc); // 浏览器在松开后补的 click 不许再加一步
    act(() => { vi.advanceTimersByTime(300); });
    expect(calls).toEqual([6, 7, 8, 9]);
  });

  it('长按中移出按钮即停（pointerleave / pointercancel）', () => {
    vi.useFakeTimers();
    const calls: number[] = [];
    const { inc } = setup({ initial: 5, onCommit: (v) => calls.push(v) });

    fireEvent.pointerDown(inc);
    act(() => { vi.advanceTimersByTime(400); });
    act(() => { vi.advanceTimersByTime(60); });
    expect(calls).toEqual([6, 7]);

    fireEvent.pointerLeave(inc);
    act(() => { vi.advanceTimersByTime(300); });
    expect(calls).toEqual([6, 7]);

    fireEvent.pointerDown(inc);
    act(() => { vi.advanceTimersByTime(400); });
    act(() => { vi.advanceTimersByTime(60); });
    expect(calls).toEqual([6, 7, 8, 9]);
    fireEvent.pointerCancel(inc);
    act(() => { vi.advanceTimersByTime(300); });
    expect(calls).toEqual([6, 7, 8, 9]);
  });

  it('键盘仍可用：Enter 提交草稿，指针点击不触发第二次步进', () => {
    const { onCommit, input, inc } = setup();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '8' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCommit).toHaveBeenLastCalledWith(8);

    fireEvent.pointerDown(inc);
    fireEvent.pointerUp(inc);
    fireEvent.click(inc);
    expect(onCommit).toHaveBeenLastCalledWith(9); // 只有按下那一步，click 被抑制
  });

  it('外部值变化在非编辑态同步到输入框和步进基准', () => {
    const { rerender } = render(
      <NumberField value={5} onCommit={() => {}} ariaLabel="数量" stepper />,
    );
    const input = () => screen.getByRole('spinbutton', { name: '数量' });
    expect(input()).toHaveValue(5);

    rerender(<NumberField value={12} onCommit={() => {}} ariaLabel="数量" stepper />);
    expect(input()).toHaveValue(12);
    fireEvent.click(screen.getByRole('button', { name: '数量：减少' }));
    expect(screen.getByRole('spinbutton', { name: '数量' })).toHaveValue(11);
  });
});
