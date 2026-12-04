// 票 96 · 主进程流式 `.part` 会话（Electron 桌面端的长视频落盘通道）。
//
// 为什么单开一条通道：1 GB 成片经一次 `preview:saveBinary` 的 Structured Clone 会在渲染进程与
// 主进程各再压一整块。2026-12-05 真机复盘后，临时文件从 %TEMP% 挪到**目标目录旁的 `.part`**：
// C 盘只剩 ~1.4 GB 时写不下 1 GB 成片（ENOSPC），同目录改名也省掉跨盘复制。这里锁：
//   ① open 先弹保存框（取消不建文件），write(position) 直接落 `.part`，commit 原子改名；
//   ② 文件名清洗仍走 saveDialog 的 promptSaveDialog（票 62 口径）；
//   ③ 取消 / abort / 渲染进程崩溃（destroyed）/ 刷新都删 `.part` —— 不在目标目录留孤儿；
//      票 99：会话在保存框弹出前就注册（框挂起期间崩溃 / 重载也能清），导航清理改 did-navigate；
//   ④ 取消不是错误（cancelled: true），会话结束后 abort 幂等；
//   ⑤ 票 99：app.quit() 不等异步清理，cleanupResidualVideoPartsSync 在 process 'exit' 同步兜底。
import { EventEmitter } from 'node:events';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupResidualVideoPartsSync, registerPreviewIpc } from '@/electron/assets/previewExport.cjs';
import { tmpDir } from '@/tests/support/fs';

type Handler = (event: unknown, payload?: unknown) => Promise<unknown>;

interface HarnessOptions {
  targetPath: string;
  cancelled?: boolean;
  onShow?: (options: { defaultPath?: string }) => void;
  /** 保存框挂起期间执行（模拟用户在模态框上停留时发生的崩溃 / 重载） */
  duringDialog?: () => void;
}

/** 注入假 dialog / BrowserWindow / t（module 自己只 require fs / crypto / atomicWrite） */
function harness(options: HarnessOptions) {
  const handlers = new Map<string, Handler>();
  const ipcMain = { handle: (channel: string, fn: Handler) => handlers.set(channel, fn) };
  const deps = {
    BrowserWindow: { fromWebContents: () => ({}) },
    dialog: {
      showSaveDialog: vi.fn(async (_win: unknown, dialogOptions: { defaultPath?: string }) => {
        options.onShow?.(dialogOptions);
        options.duringDialog?.();
        return {
          canceled: options.cancelled === true,
          filePath: options.targetPath,
        };
      }),
    },
    t: (key: string) => key,
  };
  registerPreviewIpc(ipcMain, deps);
  return {
    call: (channel: string, event: unknown, payload?: unknown) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`未注册 ${channel}`);
      return handler(event, payload);
    },
    dialog: deps.dialog,
  };
}

const dirs: string[] = [];
function makeTemp(): string {
  const dir = tmpDir('aao-vstream-');
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 开始导出时的保存框握手：确认落点 → sessionId；取消 → { cancelled: true } */
const open = async (h: ReturnType<typeof harness>, sender: unknown = {}): Promise<string> => {
  const result = (await h.call('preview:openVideoStream', { sender }, {
    suggestedName: '曲/名-EZ.mp4',
    mime: 'video/mp4',
  })) as { sessionId?: string; cancelled?: boolean };
  expect(result.sessionId).toBeTruthy();
  return result.sessionId!;
};

const write = (h: ReturnType<typeof harness>, sessionId: string, position: number, bytes: number[]) =>
  h.call('preview:writeVideoStream', { sender: {} }, { sessionId, position, bytes: new Uint8Array(bytes) });

const partFiles = (dir: string): string[] => readdirSync(dir).filter((name) => name.endsWith('.part'));

describe('96 · .part 会话：open 弹框 + 乱序写 + commit 改名', () => {
  it('open 先弹保存框（文件名清洗）；乱序写按绝对偏移落 .part；commit 原子改名并回真实字节数', async () => {
    const dir = makeTemp();
    const out = join(dir, 'out.mp4');
    const shown: Array<string | undefined> = [];
    const h = harness({ targetPath: out, onShow: (o) => shown.push(o.defaultPath) });

    const sessionId = await open(h);
    expect(shown).toEqual(['曲_名-EZ.mp4']); // 票 62 的清洗口径
    expect(partFiles(dir)).toEqual(['out.mp4.part']); // 编码期间只写 .part，不碰正式文件

    await write(h, sessionId, 4, [1, 2, 3]);
    await write(h, sessionId, 0, [7, 8]);
    expect(Array.from(readFileSync(`${out}.part`))).toEqual([7, 8, 0, 0, 1, 2, 3]);

    const result = await h.call('preview:commitVideoStream', { sender: {} }, { sessionId });
    expect(result).toEqual({ cancelled: false, bytes: 7 });
    expect(Array.from(readFileSync(out))).toEqual([7, 8, 0, 0, 1, 2, 3]);
    expect(readdirSync(dir)).toEqual(['out.mp4']); // .part 已改名，不残留
    // 保存框只在 open 弹一次；commit 不再打扰
    expect(h.dialog.showSaveDialog).toHaveBeenCalledTimes(1);
    await expect(h.call('preview:abortVideoStream', { sender: {} }, sessionId)).resolves.toEqual({ ok: true });
  });

  it('保存框里取消 → 还没开始编码就 cancelled: true，不建任何文件', async () => {
    const dir = makeTemp();
    const h = harness({ targetPath: join(dir, 'out.mp4'), cancelled: true });
    await expect(h.call('preview:openVideoStream', { sender: {} }, {
      suggestedName: 'a.mp4',
      mime: 'video/mp4',
    })).resolves.toEqual({ cancelled: true });
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('96 · 异常清理', () => {
  it('abort：删 .part、关会话；重复 abort 幂等、旧 sessionId 再写会抛错', async () => {
    const dir = makeTemp();
    const h = harness({ targetPath: join(dir, 'out.mp4') });
    const sessionId = await open(h);
    await write(h, sessionId, 0, [1]);

    await expect(h.call('preview:abortVideoStream', { sender: {} }, sessionId)).resolves.toEqual({ ok: true });
    expect(readdirSync(dir)).toEqual([]);
    await expect(h.call('preview:abortVideoStream', { sender: {} }, sessionId)).resolves.toEqual({ ok: true });
    await expect(write(h, sessionId, 0, [2])).rejects.toThrow(/会话不存在/);
  });

  it('渲染进程崩溃 / 关窗（destroyed）→ 自动清 .part，不在目标目录留孤儿', async () => {
    const dir = makeTemp();
    const h = harness({ targetPath: join(dir, 'out.mp4') });
    const sender = new EventEmitter();
    const sessionId = await open(h, sender);
    await write(h, sessionId, 0, new Array(4096).fill(1));
    expect(partFiles(dir)).toHaveLength(1);

    sender.emit('destroyed');
    // 清理是异步的（等写队列 → 关句柄 → unlink）
    await vi.waitFor(() => expect(readdirSync(dir)).toEqual([]));
    await expect(write(h, sessionId, 0, [1])).rejects.toThrow(/会话不存在/);
  });

  it('页面刷新（主框架 did-navigate）也清；SPA in-page 跳转不误杀', async () => {
    const dir = makeTemp();
    const h = harness({ targetPath: join(dir, 'out.mp4') });
    const sender = new EventEmitter();
    const sessionId = await open(h, sender);
    await write(h, sessionId, 0, [1, 2, 3]);

    // SPA 路由跳转只发 did-navigate-in-page（不提交新文档）：会话还活着
    sender.emit('did-navigate-in-page', {}, 'http://x/#/chart', false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(partFiles(dir)).toHaveLength(1);

    // 刷新 / 主框架离开：did-navigate 在提交后触发，旧 JS 上下文不会再 commit
    sender.emit('did-navigate', {}, 'http://x/');
    await vi.waitFor(() => expect(readdirSync(dir)).toEqual([]));
  });

  it('保存框等待期间销毁 / 崩溃 / 重载 → cancelled: true，不留 .part', async () => {
    for (const eventName of ['destroyed', 'render-process-gone', 'did-navigate']) {
      const dir = makeTemp();
      const sender = new EventEmitter();
      const h = harness({
        targetPath: join(dir, 'out.mp4'),
        duringDialog: () => sender.emit(eventName),
      });
      await expect(h.call('preview:openVideoStream', { sender }, {
        suggestedName: 'a.mp4',
        mime: 'video/mp4',
      })).resolves.toEqual({ cancelled: true });
      expect(readdirSync(dir)).toEqual([]);
    }
  });

  it('退出兜底：cleanupResidualVideoPartsSync 同步删 .part，旧 sessionId 立即失效', async () => {
    const dir = makeTemp();
    const hA = harness({ targetPath: join(dir, 'a.mp4') });
    const hB = harness({ targetPath: join(dir, 'b.mp4') });
    const idA = await open(hA);
    const idB = await open(hB);
    await write(hA, idA, 0, [1, 2]);
    await write(hB, idB, 0, [3, 4]);
    expect(partFiles(dir).sort()).toEqual(['a.mp4.part', 'b.mp4.part']);

    // app.quit() 不等异步清理链路，进程退出前靠这个同步钩子收尾
    cleanupResidualVideoPartsSync();
    expect(partFiles(dir)).toEqual([]);
    await expect(write(hA, idA, 0, [5])).rejects.toThrow(/会话不存在/);
    await expect(write(hB, idB, 0, [6])).rejects.toThrow(/会话不存在/);
  });

  it('写入中途报错（ENOSPC）→ 渲染侧 abort 收尾仍会关句柄并删 .part', async () => {
    const dir = makeTemp();
    const probePath = join(dir, 'probe');
    const probe = await openFile(probePath, 'w+');
    const proto = Object.getPrototypeOf(probe) as { write: (...args: unknown[]) => Promise<unknown> };
    await probe.close();
    const writeSpy = vi.spyOn(proto, 'write').mockRejectedValueOnce(
      Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }),
    );
    try {
      const h = harness({ targetPath: join(dir, 'out.mp4') });
      const sessionId = await open(h);
      await expect(write(h, sessionId, 0, [1, 2, 3])).rejects.toThrow(/ENOSPC/);
      expect(partFiles(dir)).toHaveLength(1); // 会话还在，等渲染侧 abort
      await h.call('preview:abortVideoStream', { sender: {} }, sessionId);
      expect(readdirSync(dir).filter((name) => name.endsWith('.part'))).toEqual([]);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('目标目录不可写（open .part 失败）→ 直接抛错（渲染侧映成 failure: save）', async () => {
    const dir = join(makeTemp(), 'missing');
    const h = harness({ targetPath: join(dir, 'out.mp4') });
    await expect(h.call('preview:openVideoStream', { sender: {} }, {
      suggestedName: 'a.mp4',
      mime: 'video/mp4',
    })).rejects.toThrow();
  });

  it('非法载荷 / 未知会话 → 抛错（渲染侧映成 failure: save，不静默）', async () => {
    const dir = makeTemp();
    const h = harness({ targetPath: join(dir, 'out.mp4') });
    const sessionId = await open(h);
    await expect(h.call('preview:writeVideoStream', { sender: {} }, {
      sessionId,
      position: 0,
      bytes: [1, 2, 3],
    })).rejects.toThrow(/Uint8Array/);
    await expect(h.call('preview:writeVideoStream', { sender: {} }, {
      sessionId,
      position: -1,
      bytes: new Uint8Array([1]),
    })).rejects.toThrow(/position/);
    await expect(h.call('preview:writeVideoStream', { sender: {} }, {
      sessionId: 'missing',
      position: 0,
      bytes: new Uint8Array([1]),
    })).rejects.toThrow(/会话不存在/);
    await h.call('preview:abortVideoStream', { sender: {} }, sessionId);
  });
});
