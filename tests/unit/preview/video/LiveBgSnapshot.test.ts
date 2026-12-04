// 票 97：自定义表演背景的**导出侧快照**。
//
// 页面（`useLiveBg`）在失活 / 换图 / 换作用域时会 `ImageBitmap.close()`；导出是非模态长任务，
// 切页不会停它。所以点「开始导出」那一刻要把位图克隆成导出自有的一份，像素 1:1，
// 且本函数不得 close 源图（它的生命周期仍归页面）。
//
// jsdom / node 都没有真实 `ImageBitmap` 与 GPU 关闭语义 ⇒ 这里用记录型替身锁接线事实：
// 走哪条克隆路径、画布尺寸与 drawImage 目标矩形、clone 失败时的回落与 null。
// 真实位图「close 源图后仍可画」由 Electron 真机验收（见票 97 验收条目）。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { snapshotLiveBg } from '@/src/preview/video/encode/snapshotLiveBg';

interface DrawCall {
  src: CanvasImageSource;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
}

function fakeBitmap(width = 640, height = 360) {
  const close = vi.fn();
  return { width, height, close } as unknown as ImageBitmap & { close: ReturnType<typeof vi.fn> };
}

/** 记录型 OffscreenCanvas：构造尺寸 + drawImage 参数全记下来 */
function installOffscreen(options: { bitmap?: ImageBitmap; throwOnTransfer?: boolean } = {}) {
  const sizes: [number, number][] = [];
  const drawn: DrawCall[] = [];
  class FakeOffscreenCanvas {
    width: number;
    height: number;
    constructor(w: number, h: number) {
      this.width = w;
      this.height = h;
      sizes.push([w, h]);
    }
    getContext() {
      return {
        drawImage: (src: CanvasImageSource, dx: number, dy: number, dw: number, dh: number) => {
          drawn.push({ src, dx, dy, dw, dh });
        },
      };
    }
    transferToImageBitmap() {
      if (options.throwOnTransfer) throw new Error('detached');
      return options.bitmap ?? fakeBitmap();
    }
  }
  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
  return { sizes, drawn };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('97 · snapshotLiveBg', () => {
  it('离屏 1:1 复制：画布尺寸 = 源图天然尺寸，交出 transferToImageBitmap 的位图', async () => {
    const bitmap = fakeBitmap();
    const rec = installOffscreen({ bitmap });
    const src = { width: 640, height: 360 } as unknown as CanvasImageSource;
    await expect(snapshotLiveBg(src)).resolves.toBe(bitmap);
    expect(rec.sizes).toEqual([[640, 360]]);
    expect(rec.drawn).toEqual([{ src, dx: 0, dy: 0, dw: 640, dh: 360 }]);
  });

  it('HTMLImageElement 源用天然尺寸（naturalWidth），不拿布局尺寸', async () => {
    const bitmap = fakeBitmap();
    const rec = installOffscreen({ bitmap });
    const src = { naturalWidth: 320, naturalHeight: 180, width: 0, height: 0 } as unknown as CanvasImageSource;
    await expect(snapshotLiveBg(src)).resolves.toBe(bitmap);
    expect(rec.sizes).toEqual([[320, 180]]);
  });

  it('快照与源图独立：helper 不 close 源图，交出的也不是同一个对象', async () => {
    const bitmap = fakeBitmap(64, 32);
    installOffscreen({ bitmap });
    const close = vi.fn();
    const src = { width: 64, height: 32, close } as unknown as ImageBitmap;
    const out = await snapshotLiveBg(src);
    expect(out).toBe(bitmap);
    expect(out).not.toBe(src);
    // 源图生命周期仍归页面：快照本身不许把页面位图关掉
    expect(close).not.toHaveBeenCalled();
    // 页面失活关掉自己那份后，导出持有的快照仍是独立对象
    src.close();
    expect(out?.width).toBe(64);
    expect(out?.height).toBe(32);
  });

  it('没有 OffscreenCanvas ⇒ createImageBitmap 克隆（交出独立位图）', async () => {
    vi.stubGlobal('OffscreenCanvas', undefined);
    const clone = fakeBitmap(10, 20);
    const create = vi.fn(async () => clone);
    vi.stubGlobal('createImageBitmap', create);
    const src = { width: 10, height: 20 } as unknown as CanvasImageSource;
    await expect(snapshotLiveBg(src)).resolves.toBe(clone);
    expect(create).toHaveBeenCalledWith(src);
  });

  it('transferToImageBitmap 抛错 ⇒ 回落 createImageBitmap', async () => {
    installOffscreen({ throwOnTransfer: true });
    const clone = fakeBitmap();
    const create = vi.fn(async () => clone);
    vi.stubGlobal('createImageBitmap', create);
    const src = { width: 8, height: 8 } as unknown as CanvasImageSource;
    await expect(snapshotLiveBg(src)).resolves.toBe(clone);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('环境两路都不可用 ⇒ null（现状行为，不抛）', async () => {
    vi.stubGlobal('OffscreenCanvas', undefined);
    vi.stubGlobal('createImageBitmap', undefined);
    await expect(snapshotLiveBg({ width: 4, height: 4 } as unknown as CanvasImageSource)).resolves.toBeNull();
  });

  it('源为 null / 尺寸读不到 ⇒ 不走离屏（null 输入直接返回）', async () => {
    const rec = installOffscreen();
    await expect(snapshotLiveBg(null)).resolves.toBeNull();
    expect(rec.sizes).toEqual([]);
  });

  it('尺寸读不到的源不硬造画布（交给 createImageBitmap 兜底）', async () => {
    vi.stubGlobal('createImageBitmap', undefined);
    const rec = installOffscreen();
    await expect(snapshotLiveBg({ width: 0, height: 0 } as unknown as CanvasImageSource)).resolves.toBeNull();
    expect(rec.sizes).toEqual([]);
  });
});
