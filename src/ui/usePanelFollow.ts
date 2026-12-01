// 浮层开着时跟随触发钮（ScopePicker / SearchPicker 共用）。
//
// 伸缩窗口会让触发钮随布局移动，不重新量的话面板停在旧位置、与触发钮脱节。
//
// 为什么要跨帧补测（2026-10-05 音频页验收，最大化窗口不跟随）：触发钮的位置不是 resize 事件
// 当帧就落定的——AppPageShell 的内容壳几何由 ResizeObserver 在布局后**异步**写 --aps-* 变量，
// window.resize 先于它派发。当帧量到的是旧几何；拖拽伸缩时 resize 连发、下一发就纠偏（慢一拍
// 肉眼无感），而最大化是**单发** resize，量旧了之后没人再量，面板就永久停在旧位（复现：
// 916→1900 一次性放大，面板停在旧坐标不动）。跨两帧补测覆盖 RO 落定（第一帧）与极端情况下的
// 再落定（第二帧）；调用方的等值守卫让补测不制造冗余重渲。
import { useEffect } from 'react';

export function usePanelFollow(open: boolean, measure: () => void): void {
  useEffect(() => {
    if (!open) return;
    let raf1 = 0;
    let raf2 = 0;
    const onResize = () => {
      measure();
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      raf1 = requestAnimationFrame(() => {
        measure();
        raf2 = requestAnimationFrame(measure);
      });
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [open, measure]);
}
