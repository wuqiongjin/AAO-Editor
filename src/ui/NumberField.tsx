// 通用数字输入（票 69）：字符串草稿 + 失焦 / 回车提交，不再「每次按键 Number(...)」。
//
// 为什么需要它：受控 `number` 状态遇到空串时 `Number('') === 0`，删到一半就落 0 / 被钳到下限，
// 表现为「删不干净」。这里把草稿留在输入框里，删空只是空串；提交时才解析、钳制、回写。
//
// 契约（三处消费者共用，别各写一份）：
//   - 聚焦全选，直接覆写；
//   - 失焦 / 回车提交；Esc 回退到当前值（Esc 关弹窗的壳不受影响）；
//   - 外部值变化只在**非编辑态**同步，编辑期间不打断输入；
//   - 失焦时草稿为空 / 非法 → 回退到上次值，不写 0；
//   - 越界 → 钳到 min / max，并把钳后值显示出来；
//   - `readOnly` 只显示值，不进草稿。
import { useEffect, useRef, useState } from 'react';

export interface NumberFieldProps {
  value: number;
  onCommit: (value: number) => void;
  min?: number;
  max?: number;
  /** 步进（↑↓ 与原生步进按钮）；默认 1 */
  step?: number;
  readOnly?: boolean;
  className?: string;
  ariaLabel?: string;
}

export default function NumberField({
  value, onCommit, min, max, step = 1, readOnly = false,
  className, ariaLabel,
}: NumberFieldProps) {
  const [draft, setDraft] = useState(() => String(value));
  const editingRef = useRef(false);
  const cancelRef = useRef(false);
  // 同一次编辑里 Enter 已提交、随后 blur 又触发一次：用最后提交值挡掉重复回调
  const lastEmittedRef = useRef<number | null>(null);

  useEffect(() => {
    if (!editingRef.current) {
      setDraft(String(value));
      lastEmittedRef.current = null;
    }
  }, [value]);

  const commit = (raw: string) => {
    const parsed = Number.parseFloat(raw.trim());
    if (!Number.isFinite(parsed)) {
      setDraft(String(value));
      return;
    }
    let next = parsed;
    if (min != null) next = Math.max(min, next);
    if (max != null) next = Math.min(max, next);
    // 去掉浮点噪声（0.1 + 0.2 一类）；整数消费者由各自的 normalize 负责取整
    next = Math.round(next * 1e6) / 1e6;
    setDraft(String(next));
    if (next !== value && next !== lastEmittedRef.current) {
      lastEmittedRef.current = next;
      onCommit(next);
    }
  };

  return (
    <input
      className={className}
      type="number"
      inputMode="decimal"
      min={min}
      max={max}
      step={step}
      value={readOnly ? String(value) : draft}
      readOnly={readOnly}
      data-esc-layer=""
      aria-label={ariaLabel}
      onFocus={(e) => {
        if (readOnly) return;
        editingRef.current = true;
        e.currentTarget.select(); // 聚焦即全选：直接覆写，不用手动删
      }}
      onChange={(e) => {
        if (readOnly) return;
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
}
