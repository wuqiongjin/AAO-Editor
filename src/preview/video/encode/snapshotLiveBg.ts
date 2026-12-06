// 票 97：导出启动时对「自定义表演背景」做一份**导出自有**的像素快照。
//
// 页面（`useLiveBg`）在失活 / 换图 / 换作用域时会把 `ImageBitmap.close()`；导出是非模态长任务，
// 切页不会停它——若直接沿用页面位图引用，下一帧 `drawImage` 就会抛 "The image source is detached"。
// 所以点击「开始导出」那一刻把位图克隆进导出域：像素 1:1、不缩放、不加滤镜，
// `cover` / `contain` 与背景亮度仍由 `drawSimBackground` 的原逻辑消费。
//
// 生命周期归调用方：本函数**不 close 源图**，快照由 `useVideoExport` / `runVideoExport` 在出帧结束时释放。
import { logger } from '../../../diagnostics/logger';

function canTransferOffscreenBitmap(): boolean {
  return typeof OffscreenCanvas !== 'undefined'
    && typeof OffscreenCanvas.prototype.transferToImageBitmap === 'function';
}

/** 源图的天然像素尺寸（`ImageBitmap` / canvas 用 width/height，`HTMLImageElement` 用 naturalWidth…）；读不到 → null */
function naturalSize(src: CanvasImageSource): { w: number; h: number } | null {
  const s = src as {
    naturalWidth?: number;
    naturalHeight?: number;
    videoWidth?: number;
    videoHeight?: number;
    displayWidth?: number;
    displayHeight?: number;
    width?: number;
    height?: number;
  };
  const w = s.naturalWidth || s.videoWidth || s.displayWidth || s.width || 0;
  const h = s.naturalHeight || s.videoHeight || s.displayHeight || s.height || 0;
  return w > 0 && h > 0 ? { w, h } : null;
}

/**
 * 复制一份导出专用的自定义表演背景位图。
 *
 * - 首选 `OffscreenCanvas` + `drawImage(源, 1:1)` + `transferToImageBitmap`（同步完成，不重新解码）；
 * - 不可用 / 失败则 `createImageBitmap(源)` 克隆；
 * - 两路都不行 → null（调用方沿用原 scene，即现状行为，不新增崩溃），并记一条 warn。
 *
 * 输入保持 `CanvasImageSource` 级别（签名不写死成「只认 ImageBitmap」）；票 44 的视频背景
 * **不走**这张静图快照 —— 那需要导出侧自持视频帧源（ADR-0018 §5）。
 */
export async function snapshotLiveBg(src: CanvasImageSource | null): Promise<ImageBitmap | null> {
  if (src == null) return null;
  let lastError: unknown;
  if (canTransferOffscreenBitmap()) {
    const size = naturalSize(src);
    if (size) {
      try {
        const canvas = new OffscreenCanvas(
          Math.max(1, Math.round(size.w)),
          Math.max(1, Math.round(size.h)),
        );
        const ctx = canvas.getContext('2d');
        if (ctx) {
          // 目标矩形 = 源图天然尺寸 ⇒ 逐像素 1:1，成片取景与页面看到的一致
          ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
          return canvas.transferToImageBitmap();
        }
      } catch (err) {
        lastError = err; // 离屏复制不可用（上下文 / 显存）⇒ 退到 createImageBitmap 克隆
      }
    }
  }
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(src);
    } catch (err) {
      lastError = err;
    }
  }
  logger.warn('[preview]', '自定义表演背景快照失败，导出沿用页面位图（票 97）', lastError);
  return null;
}
