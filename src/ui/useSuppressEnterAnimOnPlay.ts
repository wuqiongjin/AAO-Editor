import { useLayoutEffect, useRef, type RefObject } from 'react';

/**
 * 播放态上屏时禁用入场动画（issue 265 / 303）：
 * 仅在元素由隐藏或未挂载转为可见、且此时工作台处于播放态（`data-ws-playing="true"`）时，
 * 于 paint 前同步锁存 `data-no-enter-anim="true"`；隐藏或关闭时再清理。
 * 播放切回暂停时不撤销已显示元素上的锁存，避免 CSS `animation` 从 `none`
 * 恢复为关键帧名而重放一次入场动画导致闪烁。
 */
export function useSuppressEnterAnimOnPlay(
  ref: RefObject<HTMLElement | null>,
  visible: boolean,
): void {
  const targetRef = useRef(ref);
  targetRef.current = ref;

  useLayoutEffect(() => {
    const el = targetRef.current.current;
    if (!el) return;
    if (!visible) {
      delete el.dataset.noEnterAnim;
      return;
    }
    if (document.documentElement.dataset.wsPlaying === 'true') {
      el.dataset.noEnterAnim = 'true';
    } else {
      delete el.dataset.noEnterAnim;
    }
  }, [visible]);
}
