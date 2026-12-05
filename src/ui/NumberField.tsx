// 通用数字输入（票 69）：字符串草稿 + 失焦 / 回车提交，不再「每次按键 Number(...)」。
//
// 为什么需要它：受控 `number` 状态遇到空串时 `Number('') === 0`，删到一半就落 0 / 被钳到下限，
// 表现为「删不干净」。这里把草稿留在输入框里，删空只是空串；提交时才解析、钳制、回写。
//
// 契约（所有消费者共用，别各写一份）：
//   - 聚焦全选，直接覆写；
//   - 失焦 / 回车提交；Esc 回退到当前值（Esc 关弹窗的壳不受影响）；
//   - 外部值变化只在**非编辑态**同步，编辑期间不打断输入；
//   - 失焦时草稿为空 / 非法 → 回退到上次值，不写 0；
//   - 越界 → 钳到 min / max，并把钳后值显示出来；
//   - `readOnly` 只显示值，不进草稿。
//
// 票 289：`stepper` 打开时在两侧渲染 −/+（共享 `ui/Stepper`），内部仍走上面这套草稿 / 提交，
// 不另写第二套数值解析；两枚按钮只是以 `value ± step` 喂进同一个提交路径。
import { useEffect, useRef, useState } from 'react';
import Stepper from './Stepper';
import { t } from '../i18n';

export interface NumberFieldProps {
  value: number;
  onCommit: (value: number) => void;
  min?: number;
  max?: number;
  /** 步进（↑↓ / 三件套按钮）；默认 1 */
  step?: number;
  readOnly?: boolean;
  disabled?: boolean;
  /** 渲染两侧 −/+（默认 false，保持既有纯输入框形态） */
  stepper?: boolean;
  /**
   * 组件根节点的类名：默认形态下根就是输入框；`stepper` 时根是 `.ui-stepper` 外壳
   * （宽度 / 行内占位这类布局覆写落在这一层）。
   */
  className?: string;
  ariaLabel?: string;
}

export default function NumberField({
  value, onCommit, min, max, step = 1, readOnly = false, disabled = false,
  stepper = false, className, ariaLabel,
}: NumberFieldProps) {
  const [draft, setDraft] = useState(() => String(value));
  const editingRef = useRef(false);
  const cancelRef = useRef(false);
  // 同一次编辑里 Enter 已提交、随后 blur 又触发一次：用最后提交值挡掉重复回调
  const lastEmittedRef = useRef<number | null>(null);
  // 连按 / 长按步进时父级可能还没重渲；以最后一次提交值作为下一跳的基准，不读旧 prop
  const stepValueRef = useRef(value);

  useEffect(() => {
    if (!editingRef.current) {
      setDraft(String(value));
      lastEmittedRef.current = null;
      stepValueRef.current = value;
    }
  }, [value]);

  /** 唯一的「钳制 + 收味 + 回写」出口：草稿提交与步进按钮都走这里 */
  const emit = (raw: number) => {
    let next = raw;
    if (min != null) next = Math.max(min, next);
    if (max != null) next = Math.min(max, next);
    // 去掉浮点噪声（0.1 + 0.2 一类）；整数消费者由各自的 normalize 负责取整
    next = Math.round(next * 1e6) / 1e6;
    setDraft(String(next));
    stepValueRef.current = next;
    if (next === value) {
      // 父级已经是这个值：不用回调，但基准要跟着走（否则反向一步会被 lastEmitted 卡住）
      lastEmittedRef.current = next;
      return;
    }
    if (next === lastEmittedRef.current) return;
    lastEmittedRef.current = next;
    onCommit(next);
  };

  const commit = (raw: string) => {
    const parsed = Number.parseFloat(raw.trim());
    if (!Number.isFinite(parsed)) {
      setDraft(String(value));
      return;
    }
    emit(parsed);
  };

  const stepBy = (dir: 1 | -1) => {
    emit(stepValueRef.current + dir * step);
  };

  const control = (
    <input
      className={stepper ? 'ui-stepper__value' : className}
      type="number"
      inputMode="decimal"
      min={min}
      max={max}
      step={step}
      value={readOnly ? String(value) : draft}
      readOnly={readOnly}
      disabled={disabled}
      data-esc-layer=""
      aria-label={ariaLabel}
      onFocus={(e) => {
        if (readOnly || disabled) return;
        editingRef.current = true;
        e.currentTarget.select(); // 聚焦即全选：直接覆写，不用手动删
      }}
      onChange={(e) => {
        if (readOnly || disabled) return;
        editingRef.current = true;
        setDraft(e.target.value); // 只改草稿；空串保持空，不落 0
      }}
      onBlur={() => {
        editingRef.current = false;
        if (cancelRef.current) {
          cancelRef.current = false;
          setDraft(String(value));
          return;
        }
        if (!readOnly) commit(draft);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit(draft); // 提交后失焦：同一次编辑只回调一次（lastEmitted 挡重复）
          e.currentTarget.blur();
        } else if (e.key === 'Escape') {
          // 只回退这一格：Dialog 在 window 捕获阶段接管 Esc，靠 input 上的 data-esc-layer 让它让位，
          // 否则这里（React 冒泡层）根本轮不到，Esc 会把整个弹窗关掉。
          e.preventDefault();
          e.stopPropagation();
          cancelRef.current = true;
          e.currentTarget.blur();
        }
      }}
    />
  );

  if (!stepper) return control;

  return (
    <Stepper
      className={className}
      disabled={readOnly || disabled}
      decreaseLabel={t('ui.stepper.decrease', { name: ariaLabel ?? '' })}
      increaseLabel={t('ui.stepper.increase', { name: ariaLabel ?? '' })}
      onStep={stepBy}
    >
      {control}
    </Stepper>
  );
}
