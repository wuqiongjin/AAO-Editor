// 浮层容器（票 288）：portal + 贴边对齐 + 纵向翻转 + 滚动关闭 + 点外关 + Esc + 焦点归还。
//
// 只负责"浮层挂在哪儿、怎么收"，内容与语义（listbox / menu / 日历…）由调用方给。视觉壳复用
// `.pp-menu__panel.is-portaled`（配色 / 圆角 / 阴影与站内菜单同一套）；面板宽度与限高由本组件内联，
// 因为下拉的宽度要跟着触发钮走，不能套 ScopePicker 那套 288 目标宽。
//
// 三条容易踩空的约束（票 288 自检）：
//   - 面板必须挂 `data-popover-layer`：宿主浮动面板自身的 `useDismissOnOutside` 会忽略它，
//     否则点选项先把宿主面板收掉，click 落在已摘除的节点上（"点选项没反应"）。
//   - `data-esc-layer` 只随面板存在：Dialog 的 Esc 看到它就让位，第一次 Esc 只关浮层。
//   - 滚动即收（与原生 select 同口径），但只认会带着触发钮一起动的滚动（浮层自己列表、票 300 的播放画布滚动都不算）。
import {
  useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { POPOVER_MAX_H, popoverLayoutFor, type PopoverLayout } from './panelLayout';
import { useDismissOnOutside } from './useDismissOnOutside';
import { usePanelFollow } from './usePanelFollow';
import './ui.css';

export interface PopoverProps {
  /** 定位锚：触发钮（量它的 rect 决定面板位置） */
  anchorRef: RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  /** 面板贴触发钮哪条边；默认右对齐（A 原型） */
  align?: 'left' | 'right';
  /** 面板内联 min-width（px）：下拉传触发钮量出的像素宽 */
  minWidth?: number;
  /** 高度上限（默认 280，实际还会按视口余量钳制） */
  maxHeight?: number;
  /** 面板附加类（`.ui-select__panel` 等） */
  className?: string;
  /** 面板 id（触发钮用 aria-controls 指它） */
  id?: string;
  role?: string;
  /** 面板的无障碍名 */
  ariaLabel?: string;
  children: ReactNode;
}

export default function Popover({
  anchorRef, open, onClose, align = 'right', minWidth, maxHeight = POPOVER_MAX_H,
  className, id, role, ariaLabel, children,
}: PopoverProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [geo, setGeo] = useState<PopoverLayout>({ top: 0, left: 0, maxHeight, placement: 'down' });
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  const measure = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const panel = panelRef.current;
    // 首帧面板还没挂上：先用触发钮宽当估宽（真实宽度在 layout effect 的第二次量测里补上）
    const panelWidth = panel?.offsetWidth || Math.max(rect.width, minWidth ?? 0);
    const panelHeight = panel?.offsetHeight ?? 0;
    const next = popoverLayoutFor(rect, align, panelWidth, panelHeight, maxHeight);
    setGeo((prev) => (
      prev.top === next.top
      && prev.left === next.left
      && prev.maxHeight === next.maxHeight
      && prev.placement === next.placement
        ? prev
        : next
    ));
  }, [anchorRef, align, maxHeight, minWidth]);

  // 打开前先量一次（触发钮 rect 已有），挂载后在 layout effect 里按面板真实尺寸再量一次：
  // 两次都在浏览器绘制前完成，不会出现"先落在旧处再跳一下"。
  useLayoutEffect(() => {
    if (!open) return;
    measure();
  }, [open, measure]);

  usePanelFollow(open, measure);

  /** 关闭时若焦点被浮层拿走了，还给触发钮（Select 不移动焦点，这里是通用兜底） */
  const requestClose = useCallback(() => {
    const panel = panelRef.current;
    const active = document.activeElement;
    if (panel && active instanceof HTMLElement && panel.contains(active)) {
      anchorRef.current?.focus();
    }
    closeRef.current();
  }, [anchorRef]);

  useDismissOnOutside(open, requestClose, [anchorRef, panelRef]);

  // Esc：window 捕获阶段接管。Dialog 的 Esc 监听也在 window 捕获阶段，但它先看到
  // 触发钮 / 面板上的 `data-esc-layer` 就 return —— 于是第一次 Esc 只关浮层。
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.repeat) return;
      e.preventDefault();
      e.stopPropagation();
      requestClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, requestClose]);

  // 宿主面板一滚就收（同原生 select）。面板自己的滚动不算——限高后列表要靠它滚。
  // 票 300：只认「会带着触发钮一起动」的滚动。播放 RAF 每帧写画布滚动条的 scrollTop 是无关滚动
  // （顶栏触发钮不动），若不排除，下拉展开后一帧就被收掉、选项点不中。
  useEffect(() => {
    if (!open) return;
    const onScroll = (e: Event) => {
      const target = e.target;
      if (panelRef.current && target instanceof Node && panelRef.current.contains(target)) return;
      const anchor = anchorRef.current;
      if (anchor && target instanceof Node && !target.contains(anchor)) return;
      requestClose();
    };
    document.addEventListener('scroll', onScroll, true);
    return () => document.removeEventListener('scroll', onScroll, true);
  }, [open, requestClose, anchorRef]);

  if (!open) return null;

  return createPortal(
    <div
      ref={panelRef}
      id={id}
      className={`pp-menu__panel is-portaled ui-popover${className ? ` ${className}` : ''}`}
      style={{
        top: geo.top,
        left: geo.left,
        maxHeight: geo.maxHeight,
        ...(minWidth != null ? { minWidth } : null),
      }}
      role={role}
      aria-label={ariaLabel}
      data-popover-layer=""
      data-esc-layer=""
    >
      {children}
    </div>,
    document.body,
  );
}
