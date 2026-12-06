// 锚定浮层的共用交互（issue 185 / 187）：⋯ 触发钮 + portal 菜单。
//
// 片段库现在有两个 ⋯（卡片动作 / 抽屉头整库动作）——定位、Esc 关闭、焦点回归
// 只留这一份，免得两处菜单的手感各自漂。
import { createContext, useCallback, useContext, useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { useDismissOnOutside } from '../../ui/useDismissOnOutside';

export interface AnchoredMenuHost {
  isOpen: () => boolean;
  subscribeClose: (cb: () => void) => () => void;
}

/**
 * 保活抽屉的显隐护栏（issue 261）：
 * 抽屉收起（hidden）时禁止新开菜单，并通知已展开的菜单同步收起，确保关闭态零 Portal / 零全局监听；
 * 仅在菜单真正展开时订阅，不触发未打开卡片的重渲染。
 */
export const AnchoredMenuHostContext = createContext<AnchoredMenuHost | null>(null);

export interface AnchoredMenu {
  open: boolean;
  /** 相对视口的 fixed 定位（由触发钮矩形算得；没打开时为 null） */
  pos: CSSProperties | null;
  triggerRef: RefObject<HTMLButtonElement | null>;
  /** 菜单面板（点外面关闭时不要把自己算进去） */
  panelRef: RefObject<HTMLDivElement | null>;
  /** 关闭并回焦到触发钮（Esc 用） */
  close: () => void;
  /** 关闭但不抢焦点（点外面 / 点菜单项用） */
  hide: () => void;
  /** 触发器点击：算位置后打开；再点一次关闭 */
  toggle: () => void;
}

export function useAnchoredMenu(): AnchoredMenu {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<CSSProperties | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const host = useContext(AnchoredMenuHostContext);

  const hide = useCallback(() => setOpen(false), []);
  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open || !host) return;
    return host.subscribeClose(hide);
  }, [open, host, hide]);

  // Esc 关闭：捕获阶段接，免得被画布那套全局快捷键先吃掉（同卡片菜单 / 弹窗壳口径）
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      close();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, close]);

  useDismissOnOutside(open, hide, [triggerRef, panelRef]);

  const toggle = useCallback(() => {
    if (open) {
      setOpen(false);
      return;
    }
    if (host && !host.isOpen()) return;
    const rect = triggerRef.current?.getBoundingClientRect();
    setPos({
      top: (rect?.bottom ?? 0) + 4,
      right: Math.max(8, window.innerWidth - (rect?.right ?? window.innerWidth)),
    });
    setOpen(true);
  }, [open, host]);

  return { open, pos, triggerRef, panelRef, close, hide, toggle };
}
