// 可复用单选下拉（票 288）：A 方案 —— 盒式触发 + 紧凑菜单浮层。
//
// 替换全站原生 `<select>`（Windows 上 `<option>` 弹层是 OS 画的：白底、不可限高、
// 最长选项撑宽触发框、暗色主题对不上 app 浮层）。15 处都是 2–6 项的小列表，不需要搜索；
// 115 项的乐队筛选另有 `SearchPicker`，不在本组件的覆盖范围。
//
// 视觉（prototype A 定案）：触发钮 32px / `bg-inset` / 1px `--border` / 自绘 ChevronDown；
// 触发钮宽度按**最宽选项**自适应（76–172px，见下方 `.ui-select__sizer`）——换值时不变宽变窄；
// 面板复用 `.pp-menu__panel` 壳，宽度贴合内容（触发钮像素宽 + max-content + 260 上限），
// 行 30px，选中 = accent 文字 + 600 字重 + 右侧对勾。
//
// 交互口径（P1-8）：
//   - 焦点**始终留在触发钮**：行 `tabIndex={-1}` + mousedown preventDefault，用
//     `aria-activedescendant` 报当前高亮，读屏不丢位置。
//   - 关闭态 ↑↓ 打开并高亮当前值；展开态 ↑↓ 移动、Home/End 跳首尾、Enter/Space 选中
//     （必须 preventDefault，否则 button 的原生 click 会再来一次"选了又关"）。
//   - Esc 交给 Popover 的 window 捕获层：只在展开时拦截并 stopPropagation，关闭态放给宿主弹窗。
//   - 原生 type-ahead（首字母跳选项）不支持——小列表里方向键足够，明示接受。
import {
  useCallback, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { Check, ChevronDown } from 'lucide-react';
import Popover from './Popover';
import './ui.css';

export interface SelectOption<T extends string | number> {
  value: T;
  label: string;
  disabled?: boolean;
}

export interface SelectProps<T extends string | number> {
  /** 当前值；字符串与数字都行（比较走 `String()`，与原三份本地实现一致） */
  value: T;
  options: readonly SelectOption<T>[];
  onChange: (value: T) => void;
  /** 触发钮的无障碍名（读屏 + 测试都靠它定位；不要挪到外层标签上） */
  label: string;
  disabled?: boolean;
  /** 紧凑档：28px（工作台 / 预览页 / 视频导出浮层里的行高） */
  compact?: boolean;
  /** 面板最多露几行（不传 = 280px 上限；超出的滚） */
  maxRows?: number;
  /** 面板贴触发钮哪条边；默认右对齐 */
  align?: 'left' | 'right';
}

export default function Select<T extends string | number>({
  value, options, onChange, label, disabled = false, compact = false, maxRows, align = 'right',
}: SelectProps<T>) {
  const [open, setOpen] = useState(false);
  /** 键盘高亮落点（不是已选值；已选值看 `value`） */
  const [active, setActive] = useState(-1);
  /** 触发钮实测宽：面板的内联 min-width（首帧量不到就不写，交给 CSS 的 0 下限） */
  const [anchorWidth, setAnchorWidth] = useState<number | undefined>(undefined);
  const btnRef = useRef<HTMLButtonElement>(null);
  const baseId = useId();
  const listId = `${baseId}-list`;
  const optionId = (index: number) => `${baseId}-opt-${index}`;

  const valueKey = String(value);
  const currentIndex = options.findIndex((o) => String(o.value) === valueKey);
  const currentLabel = currentIndex >= 0 ? options[currentIndex]!.label : valueKey;

  const close = useCallback((focusTrigger = true) => {
    setOpen(false);
    if (focusTrigger) btnRef.current?.focus();
  }, []);

  /** 从 `from` 起沿 `step` 找第一个可用项；找不到返回 -1 */
  const findEnabled = (from: number, step: 1 | -1): number => {
    for (let i = from; i >= 0 && i < options.length; i += step) {
      if (!options[i]!.disabled) return i;
    }
    return -1;
  };

  const openWithCurrent = () => {
    const start = currentIndex >= 0 && !options[currentIndex]?.disabled
      ? currentIndex
      : findEnabled(0, 1);
    setActive(start);
    const width = btnRef.current?.offsetWidth;
    setAnchorWidth(width && width > 0 ? width : undefined);
    setOpen(true);
  };

  const commit = (index: number) => {
    const option = options[index];
    if (!option || option.disabled) return;
    onChange(option.value);
    close();
  };

  // Esc 不在这里处理：展开时 Popover 的 window 捕获层先吃掉它（只关浮层），
  // 关闭态照旧放给宿主 Dialog。
  // 宿主用 `hidden` 保活时（wdp），收起只会把祖先设成 display:none，浮层 portal 在 body
  // 上不会跟着消失。触发钮被摘出布局时浏览器会把焦点掉回 body ⇒ blur 之后检查一次
  // 「还在布局里吗」，不在就把浮层一起收掉（票 288 P0-1 附带项）。
  // 用 getClientRects 而不是 closest('[hidden]')：点浮层滚动条也会让触发钮失焦，
  // 那种情况触发钮仍有盒子，不能误关。
  const onTriggerBlur = () => {
    if (!open) return;
    window.setTimeout(() => {
      const btn = btnRef.current;
      if (btn && btn.getClientRects().length === 0) close(false);
    }, 0);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (!open) {
      // 关闭态 ↑↓ 打开并高亮当前值（原生会直接改值；本控件不做隐式修改）
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        openWithCurrent();
      }
      return;
    }
    switch (e.key) {
      case 'ArrowDown': {
        e.preventDefault();
        const next = findEnabled(Math.max(0, active) + 1, 1);
        if (next >= 0) setActive(next);
        break;
      }
      case 'ArrowUp': {
        e.preventDefault();
        const prev = findEnabled(active < 0 ? options.length - 1 : active - 1, -1);
        if (prev >= 0) setActive(prev);
        break;
      }
      case 'Home': {
        e.preventDefault();
        const first = findEnabled(0, 1);
        if (first >= 0) setActive(first);
        break;
      }
      case 'End': {
        e.preventDefault();
        const last = findEnabled(options.length - 1, -1);
        if (last >= 0) setActive(last);
        break;
      }
      case 'Enter':
      case ' ': {
        // 必须拦掉原生 click：否则同一个按键会既选中又切换一次开合
        e.preventDefault();
        commit(active);
        break;
      }
      case 'Tab':
        // 焦点不该陷进浮层：收起后让 Tab 照常移走（不 preventDefault）
        close(false);
        break;
      default:
        break;
    }
  };

  // ↑↓ 高亮跟随滚动（jsdom 没有 scrollIntoView，运行期判一下）
  useEffect(() => {
    if (!open || active < 0) return;
    document.getElementById(`${baseId}-opt-${active}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, active, baseId]);

  return (
    <span
      className={`ui-select${open ? ' is-open' : ''}${compact ? ' ui-select--compact' : ''}`}
    >
      {/* 宽度探针：所有选项文案各占一行、裁成 0 高，与触发钮叠在同一网格格子里，
          于是触发钮按"最宽选项"定宽（原生 select 的口径）——换值不会变宽变窄，
          小列表也不会像固定 132px 那样留一片空盒。 */}
      <span className="ui-select__sizer" aria-hidden="true">
        {options.map((option) => (
          <span key={String(option.value)} className="ui-select__sizer-label">{option.label}</span>
        ))}
      </span>

      <button
        ref={btnRef}
        type="button"
        role="combobox"
        className="ui-select__trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
        aria-label={label}
        title={currentLabel}
        disabled={disabled}
        // 只在展开时挂：关闭态 Esc 必须继续交给宿主 Dialog
        data-esc-layer={open ? '' : undefined}
        onClick={() => {
          if (open) close();
          else openWithCurrent();
        }}
        onBlur={onTriggerBlur}
        onKeyDown={onKeyDown}
      >
        <span className="ui-select__value">{currentLabel}</span>
        <ChevronDown size={13} className="ui-select__caret" aria-hidden />
      </button>

      <Popover
        anchorRef={btnRef}
        open={open}
        onClose={() => close()}
        align={align}
        minWidth={anchorWidth}
        maxHeight={maxRows != null ? maxRows * 30 + 8 : undefined}
        id={listId}
        role="listbox"
        ariaLabel={label}
        className="ui-select__panel"
      >
        {options.map((option, index) => {
          const selected = String(option.value) === valueKey;
          return (
            <button
              key={String(option.value)}
              id={optionId(index)}
              type="button"
              role="option"
              aria-selected={selected}
              disabled={option.disabled}
              tabIndex={-1}
              className={`ui-select__row${index === active ? ' is-active' : ''}${selected ? ' is-selected' : ''}`}
              // 焦点留在触发钮：点选项不该把焦点搬进 portal
              onMouseDown={(e) => e.preventDefault()}
              onMouseMove={() => {
                if (!option.disabled && index !== active) setActive(index);
              }}
              onClick={() => commit(index)}
            >
              <span className="ui-select__row-label" title={option.label}>{option.label}</span>
              {selected && <Check size={13} className="ui-select__check" aria-hidden />}
            </button>
          );
        })}
      </Popover>
    </span>
  );
}
