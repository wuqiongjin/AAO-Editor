// 可搜索的单选浮层（bestdori-integration 70）：选项多到原生 `<select>` 撑不住时用它。
//
// 首例是官方选曲面板的乐队筛选：曲库实机 115 个乐队（含大量合作 / 角色名），原生下拉的
// 弹层不归 CSS 管——不可搜索、不可限高，触发框还会被最长选项撑到 368px。这里换成
// 「触发钮只写当前值 + 搜索框 + 定高滚动列表 + 行尾计数」。
//
// 交互与 `ScopePicker`（工程切换器）同一套语言：打开即聚焦搜索框、Esc 关、点面板外关、
// ↑↓ 移高亮、Enter 选中；定位也走同一个 `panelLayoutFor`。**没有直接复用 ScopePicker**：
// 那套的行是「当前项置顶 + 两行文本 + 锁」，承担的是"选作用域"；这里是纯单选 + 行尾计数，
// 行语义不同，硬套会把两边都拧弯。
import {
  useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Search } from 'lucide-react';
import { useDismissOnOutside } from './useDismissOnOutside';
import { PANEL_TARGET_W, panelLayoutFor } from './panelLayout';
import { usePanelFollow } from './usePanelFollow';
// 浮层复用菜单壳（`.pp-menu__panel.is-portaled`）。它目前定义在 ProjectsPage.css 里，
// 所以显式 import 进来——照 ScopePicker / ChartSwitcher 的做法，别指望宿主页一定先挂载。
import '../pages/projects/ProjectsPage.css';
import './ui.css';

/** 一项：`id` 是值（`''` 留给「全部」这类未选态，由调用方提供该行），`meta` 是行尾次要信息 */
export interface SearchPickerOption {
  id: string;
  label: string;
  /** 行尾次要信息（乐队筛选：曲目数）；不参与搜索匹配 */
  meta?: string;
}

export interface SearchPickerProps {
  /** 当前值；找不到对应项时触发钮退回列表首项（例如原选项已消失） */
  value: string;
  options: readonly SearchPickerOption[];
  onPick: (id: string) => void;
  /** 触发钮的无障碍名：**必须带上当前值**，否则读屏只知道"乐队"、不知道选了什么 */
  triggerLabel: string;
  /** 面板（listbox）的无障碍名 */
  panelLabel: string;
  /** 搜索框的 placeholder 与无障碍名（同一条文案，照选曲搜索框的口径） */
  searchPlaceholder: string;
  /** 搜索无命中的空态文案 */
  emptyText: string;
}

export default function SearchPicker({
  value, options, onPick, triggerLabel, panelLabel, searchPlaceholder, emptyText,
}: SearchPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  /** 键盘高亮落点（不是已选值；已选值看 `value`） */
  const [active, setActive] = useState(0);
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const baseId = useId();
  const listId = `${baseId}-list`;
  const optionId = (index: number) => `${baseId}-opt-${index}`;
  const [pos, setPos] = useState({ top: 0, left: 0, width: PANEL_TARGET_W });

  const currentLabel = (options.find((o) => o.id === value) ?? options[0])?.label ?? '';

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return options;
    return options.filter((o) => o.label.toLowerCase().includes(needle));
  }, [options, query]);

  // 过滤后行数变少时高亮不能越界（否则 Enter 会落到 undefined）
  const activeIndex = filtered.length === 0 ? -1 : Math.min(active, filtered.length - 1);

  const close = useCallback(() => setOpen(false), []);

  /** 量触发钮定面板位；打开前与开着时窗口伸缩都走它（与 ScopePicker 同一套几何） */
  const computePos = useCallback(() => {
    const btn = btnRef.current;
    if (!btn) return;
    const next = panelLayoutFor(btn.getBoundingClientRect(), 'left');
    // 等值守卫：补测路径会反复调用，几何没变时别平白制造一次重渲
    setPos((prev) =>
      prev.top === next.top && prev.left === next.left && prev.width === next.width ? prev : next,
    );
  }, []);

  /** 关面板并把焦点还给触发钮：键盘用户不该被丢回 body */
  const closeAndFocusTrigger = useCallback(() => {
    setOpen(false);
    btnRef.current?.focus();
  }, []);

  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    computePos();
    setQuery('');
    // 打开时高亮落在当前值上：一路回车不该把选择改掉
    setActive(Math.max(0, options.findIndex((o) => o.id === value)));
    setOpen(true);
  };

  // 打开即聚焦搜索框（显式 focus，不用挂载期隐式抢焦点）
  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
  }, [open]);

  // 开着时跟随触发钮（伸缩窗口 / 最大化）：细节见 `usePanelFollow` 的头注释
  usePanelFollow(open, computePos);

  // 键盘高亮跟随滚动。jsdom 没有 scrollIntoView，运行期判一下有没有这个方法
  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const row = listRef.current?.children[activeIndex] as HTMLElement | undefined;
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeIndex]);

  useDismissOnOutside(open, close, [btnRef, panelRef]);

  const onPanelKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      // 弹窗外壳同样在 window 捕获阶段接管 Esc；面板带 `data-esc-layer`，它会让位（见 Dialog）
      e.preventDefault();
      e.stopPropagation();
      closeAndFocusTrigger();
      return;
    }
    if (e.key === 'Tab') {
      // 浮层 portal 在 body 上，弹窗的 Tab 循环扫不到它；焦点留在浮层里（回搜索框），
      // 别把 aria-modal 的焦点带出宿主弹窗
      e.preventDefault();
      inputRef.current?.focus();
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (filtered.length === 0) return;
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive(Math.max(0, Math.min(filtered.length - 1, (activeIndex < 0 ? 0 : activeIndex) + step)));
      return;
    }
    if (e.key === 'Enter') {
      const hit = filtered[activeIndex];
      if (!hit) return;
      e.preventDefault();
      onPick(hit.id);
      closeAndFocusTrigger();
    }
  };

  const pick = (id: string) => {
    onPick(id);
    closeAndFocusTrigger();
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className="search-picker__trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={triggerLabel}
        title={currentLabel}
        onClick={toggle}
      >
        <span className="search-picker__value">{currentLabel}</span>
        <ChevronDown size={12} className={`search-picker__caret${open ? ' is-open' : ''}`} aria-hidden />
      </button>

      {open && createPortal(
        // portal 是硬要求：宿主弹窗 / 卡片的直系子元素可能带进场动画（常驻 stacking context）
        // 或 `overflow: clip`，浮层留在原地会被压在下面或裁掉。
        <div
          ref={panelRef}
          className="pp-menu__panel is-portaled search-picker__panel"
          style={{ top: pos.top, left: pos.left, width: pos.width, minWidth: 0, boxSizing: 'border-box' }}
          role="listbox"
          aria-label={panelLabel}
          data-esc-layer=""
          onKeyDown={onPanelKeyDown}
        >
          <div className="search-picker__search">
            <Search size={13} aria-hidden />
            <input
              ref={inputRef}
              type="text"
              className="search-picker__input"
              value={query}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              aria-controls={listId}
              aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(0);
              }}
            />
          </div>
          <div ref={listRef} id={listId} className="search-picker__list">
            {filtered.map((option, index) => (
              <button
                key={option.id}
                id={optionId(index)}
                type="button"
                role="option"
                aria-selected={option.id === value}
                className={`search-picker__row${index === activeIndex ? ' is-active' : ''}`}
                onMouseMove={() => setActive(index)}
                onClick={() => pick(option.id)}
              >
                <span className="search-picker__row-label">{option.label}</span>
                {option.meta != null && <small className="search-picker__row-meta">{option.meta}</small>}
              </button>
            ))}
            {filtered.length === 0 && <div className="search-picker__empty">{emptyText}</div>}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
