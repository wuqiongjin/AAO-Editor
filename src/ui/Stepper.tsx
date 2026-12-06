// 票 289：数字输入的两侧 −/+ 步进外壳。
//
// 这里只管「两枚按钮 + 按压 / 长按时序」，不碰数值：值怎么解析、越界怎么钳、
// 什么时候提交，全交给调用方（NumberField 走自己的草稿 / 提交路径；BeatSnap 的
// 自定义细分仍是字符串草稿）。中间的输入由调用方作为 children 放进来。
//
// 时序（用户 2026-12-05 定案）：
//   - 指针按下先走一步；
//   - 按住 400ms 后以 60ms/次连加；
//   - pointerup / pointerleave / pointercancel 清定时器；
//   - 键盘 Enter / Space 产生的 click 只走一步，且不会和指针那一步双触发。
import { useEffect, useRef, type ReactNode } from 'react';
import { Minus, Plus } from 'lucide-react';

export interface StepperProps {
  /** 减少按钮的可访问名（带控件名，如「缓存上限：减少」） */
  decreaseLabel: string;
  /** 增加按钮的可访问名 */
  increaseLabel: string;
  /** 步进回调：dir = -1 减 / +1 增 */
  onStep: (dir: 1 | -1) => void;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}

const HOLD_DELAY_MS = 400;
const REPEAT_MS = 60;

export default function Stepper({
  decreaseLabel, increaseLabel, onStep, disabled = false, className, children,
}: StepperProps) {
  const holdDelayRef = useRef<number | null>(null);
  const repeatRef = useRef<number | null>(null);
  /** 指针按下后浏览器会在松开时补一次 click；用它挡掉，避免和按下那一步双触发 */
  const pointerClickRef = useRef(false);
  /** 长按期间父级可能重渲：定时器始终调用最新回调 */
  const onStepRef = useRef(onStep);
  useEffect(() => { onStepRef.current = onStep; }, [onStep]);

  const clearTimers = () => {
    if (holdDelayRef.current != null) {
      window.clearTimeout(holdDelayRef.current);
      holdDelayRef.current = null;
    }
    if (repeatRef.current != null) {
      window.clearInterval(repeatRef.current);
      repeatRef.current = null;
    }
  };

  useEffect(() => () => {
    if (holdDelayRef.current != null) window.clearTimeout(holdDelayRef.current);
    if (repeatRef.current != null) window.clearInterval(repeatRef.current);
  }, []);

  useEffect(() => {
    if (disabled) clearTimers();
  }, [disabled]);

  const beginHold = (dir: 1 | -1) => {
    if (disabled) return;
    pointerClickRef.current = true;
    clearTimers();
    onStep(dir);
    holdDelayRef.current = window.setTimeout(() => {
      repeatRef.current = window.setInterval(() => onStepRef.current(dir), REPEAT_MS);
    }, HOLD_DELAY_MS);
  };

  const handleClick = (dir: 1 | -1) => {
    // 指针交互的那一步已经在 pointerdown 走掉；click 只服务键盘
    if (pointerClickRef.current) {
      pointerClickRef.current = false;
      return;
    }
    if (disabled) return;
    onStep(dir);
  };

  const cancelPointer = () => {
    clearTimers();
    pointerClickRef.current = false;
  };

  const rootClass = [
    'ui-stepper',
    disabled ? 'is-disabled' : '',
    className ?? '',
  ].filter(Boolean).join(' ');

  /** 两枚按钮只差方向 / 图标 / 可访问名；时序处理完全共用（也保证两侧行为不会走偏） */
  const renderButton = (dir: 1 | -1, label: string, icon: ReactNode) => (
    <button
      type="button"
      className="ui-stepper__btn"
      aria-label={label}
      disabled={disabled}
      onPointerDown={() => beginHold(dir)}
      onPointerUp={clearTimers}
      onPointerLeave={cancelPointer}
      onPointerCancel={cancelPointer}
      onClick={() => handleClick(dir)}
    >
      {icon}
    </button>
  );

  return (
    <span className={rootClass}>
      {renderButton(-1, decreaseLabel, <Minus size={14} aria-hidden="true" />)}
      {children}
      {renderButton(1, increaseLabel, <Plus size={14} aria-hidden="true" />)}
    </span>
  );
}
