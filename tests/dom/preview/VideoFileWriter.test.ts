// @vitest-environment jsdom
// 票 96 · 渲染侧流式写入器：Electron `.part` 桥 / OPFS / 无能力回落。
//
// 这里的红线（票面 §3）：`StreamTarget.onData` 给的 `data` 是块缓冲的 `subarray` 视图
// （`byteOffset` 可能非 0）—— 写入器必须按视图复制，严禁直接读 `data.buffer`，
// 否则会把块缓冲里隔壁的字节也写进成片。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VideoWriteError, openVideoFileWriter } from '@/src/preview/video/encode/videoFileWriter';

/** 开始导出时的文件名 / mime（桌面端用来弹保存框，浏览器用来命名下载） */
const start = { suggestedName: '回放.mp4', mime: 'video/mp4' };

function installPreview(preview: Record<string, unknown>): void {
  (window as unknown as { electronAPI?: unknown }).electronAPI = { preview };
}

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  Object.defineProperty(navigator, 'storage', { configurable: true, value: undefined });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('96 · Electron .part 桥', () => {
  it('open 带着文件名 / mime 弹保存框；按绝对位置串行写、按视图复制（非零 byteOffset 不夹带隔壁字节）；commit 回字节数', async () => {
    const writes: Array<{ sessionId: string; position: number; bytes: number[] }> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const openVideoStream = vi.fn(async () => ({ sessionId: 's-1' }));
    const writeVideoStream = vi.fn(async (payload: { sessionId: string; position: number; bytes: Uint8Array }) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      writes.push({ sessionId: payload.sessionId, position: payload.position, bytes: Array.from(payload.bytes) });
      await new Promise((resolve) => setTimeout(resolve, 0));
      inFlight--;
      return { bytes: payload.bytes.byteLength };
    });
    const commitVideoStream = vi.fn(async () => ({ cancelled: false, bytes: 7 }));
    const abortVideoStream = vi.fn(async () => ({ ok: true }));
    installPreview({ saveBinary: vi.fn(), openVideoStream, writeVideoStream, commitVideoStream, abortVideoStream });

    const opened = await openVideoFileWriter(start);
    expect(opened.status).toBe('writer');
    expect(openVideoStream).toHaveBeenCalledWith(start); // 保存框在开跑前，而不是导出末段
    const writer = opened.status === 'writer' ? opened.writer : null;
    expect(writer).not.toBeNull();

    const backing = new Uint8Array([9, 9, 1, 2, 3, 9]);
    writer!.write(backing.subarray(2, 5), 4); // 只该写出 [1,2,3]
    writer!.write(new Uint8Array([7, 8]), 0);
    await writer!.drain();

    expect(writes).toEqual([
      { sessionId: 's-1', position: 4, bytes: [1, 2, 3] },
      { sessionId: 's-1', position: 0, bytes: [7, 8] },
    ]);
    expect(maxInFlight).toBe(1); // 写队列串行（在途 IPC 永不超过 1）

    await expect(writer!.save(start)).resolves.toEqual({ cancelled: false, bytes: 7 });
    // commit 只带会话 id（保存框已经开跑前弹过）
    expect(commitVideoStream).toHaveBeenCalledWith({ sessionId: 's-1' });

    await writer!.abort();
    expect(abortVideoStream).not.toHaveBeenCalled(); // 已提交，abort 是 no-op
  });

  it('保存框取消 → status: cancelled，不建会话、不进编码', async () => {
    const openVideoStream = vi.fn(async () => ({ cancelled: true as const }));
    installPreview({
      saveBinary: vi.fn(),
      openVideoStream,
      writeVideoStream: vi.fn(),
      commitVideoStream: vi.fn(),
      abortVideoStream: vi.fn(),
    });
    await expect(openVideoFileWriter(start)).resolves.toEqual({ status: 'cancelled' });
  });

  it('写盘失败 → drain 抛 VideoWriteError（域层据此回 failure: save），abort 仍清 .part', async () => {
    const writeVideoStream = vi.fn(async () => {
      throw new Error('ENOSPC: no space left on device');
    });
    const abortVideoStream = vi.fn(async () => ({ ok: true }));
    installPreview({
      saveBinary: vi.fn(),
      openVideoStream: vi.fn(async () => ({ sessionId: 's-2' })),
      writeVideoStream,
      commitVideoStream: vi.fn(),
      abortVideoStream,
    });

    const opened = await openVideoFileWriter(start);
    const writer = opened.status === 'writer' ? opened.writer : null;
    writer!.write(new Uint8Array([1]), 0);
    await expect(writer!.drain()).rejects.toBeInstanceOf(VideoWriteError);

    // 失败后不再继续发写
    const sent = writeVideoStream.mock.calls.length;
    writer!.write(new Uint8Array([2]), 1);
    await expect(writer!.drain()).rejects.toBeInstanceOf(VideoWriteError);
    expect(writeVideoStream.mock.calls.length).toBe(sent);

    await writer!.abort();
    await writer!.abort(); // 幂等
    expect(abortVideoStream).toHaveBeenCalledTimes(1);
    expect(abortVideoStream).toHaveBeenCalledWith('s-2');
  });

  it('commit 抛错时 abort 仍能清掉 .part（不把 done 置死）', async () => {
    const abortVideoStream = vi.fn(async () => ({ ok: true }));
    installPreview({
      saveBinary: vi.fn(),
      openVideoStream: vi.fn(async () => ({ sessionId: 's-3' })),
      writeVideoStream: vi.fn(async () => ({})),
      commitVideoStream: vi.fn(async () => {
        throw new Error('EACCES');
      }),
      abortVideoStream,
    });

    const opened = await openVideoFileWriter(start);
    const writer = opened.status === 'writer' ? opened.writer : null;
    await expect(writer!.save(start)).rejects.toThrow('EACCES');
    await writer!.abort();
    expect(abortVideoStream).toHaveBeenCalledWith('s-3');
  });

  it('目标目录打不开（EACCES / ENOSPC）→ VideoWriteError（落盘档，不悄悄换内存）', async () => {
    installPreview({
      saveBinary: vi.fn(),
      openVideoStream: vi.fn(async () => {
        throw new Error('EACCES: permission denied');
      }),
      writeVideoStream: vi.fn(),
      commitVideoStream: vi.fn(),
      abortVideoStream: vi.fn(),
    });
    await expect(openVideoFileWriter(start)).rejects.toBeInstanceOf(VideoWriteError);
  });
});

describe('96 · 浏览器 OPFS', () => {
  function installOpfs(sweepEntries: unknown[] = []) {
    const streamWrites: Array<{ type: string; position: number; data: number[] }> = [];
    const file = new File([new Uint8Array([1, 2, 3, 4, 5])], 'staged.tmp');
    const stream = {
      write: vi.fn(async (chunk: { type: string; position: number; data: Uint8Array }) => {
        streamWrites.push({ type: chunk.type, position: chunk.position, data: Array.from(chunk.data) });
      }),
      close: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
    };
    const fileHandle = {
      getFile: vi.fn(async () => file),
      createWritable: vi.fn(async () => stream),
    };
    let createdName: string | null = null;
    // 目录枚举若与新建竞争，这条模拟「刚建的文件也在目录里」；清扫必须因年龄跳过它
    const newFileEntry = {
      kind: 'file' as const,
      name: '',
      getFile: vi.fn(async () => ({ name: createdName ?? '', size: 0, lastModified: Date.now() })),
    };
    const dir = {
      // 用泛型声明参数，让 mock.calls[0][0] 保持 string 类型
      getFileHandle: vi.fn<(name: string, options?: { create?: boolean }) => Promise<typeof fileHandle>>(
        async (name) => {
          createdName = name;
          return fileHandle;
        },
      ),
      removeEntry: vi.fn<(name: string) => Promise<void>>(async () => undefined),
      // 打开时的后台过期清扫走这里；默认空目录
      values: async function* () {
        for (const entry of sweepEntries) yield entry;
        if (createdName) {
          newFileEntry.name = createdName;
          yield newFileEntry;
        }
      },
    };
    const root = { getDirectoryHandle: vi.fn(async () => dir) };
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { getDirectory: vi.fn(async () => root) },
    });
    return { streamWrites, file, stream, fileHandle, dir, root, newFileEntry };
  }

  function stubDownload() {
    const createObjectURL = vi.fn(() => 'blob:video');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL });
    const clicked: Array<{ download: string; href: string }> = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ download: this.download, href: this.href });
    });
    return { createObjectURL, revokeObjectURL, clicked };
  }

  it('随机位置写进 OPFS，下载后只延迟 revoke；源文件不在下载后定时删', async () => {
    vi.useFakeTimers();
    const { streamWrites, file, dir, root } = installOpfs();
    const { createObjectURL, revokeObjectURL, clicked } = stubDownload();

    const opened = await openVideoFileWriter({ suggestedName: '回放.webm', mime: 'video/webm' });
    expect(opened.status).toBe('writer');
    const writer = opened.status === 'writer' ? opened.writer : null;
    expect(root.getDirectoryHandle).toHaveBeenCalledWith('video-export', { create: true });

    const backing = new Uint8Array([9, 1, 2, 3, 9]);
    writer!.write(backing.subarray(1, 4), 2);
    await writer!.drain();
    expect(streamWrites).toEqual([{ type: 'write', position: 2, data: [1, 2, 3] }]);

    await expect(writer!.save({ suggestedName: '回放.webm', mime: 'video/webm' }))
      .resolves.toEqual({ cancelled: false, bytes: file.size });
    expect(createObjectURL).toHaveBeenCalledWith(file);
    expect(clicked).toEqual([{ download: '回放.webm', href: 'blob:video' }]);

    // 只延迟 revoke；源文件必须留着 —— 下载没读完时删会让 blob URL / File 直接失效
    expect(revokeObjectURL).not.toHaveBeenCalled();
    expect(dir.removeEntry).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:video');
    expect(dir.removeEntry).not.toHaveBeenCalled();
  });

  it('abort：关写入流 + 删 OPFS 临时文件', async () => {
    const { stream, dir } = installOpfs();
    const opened = await openVideoFileWriter(start);
    const writer = opened.status === 'writer' ? opened.writer : null;
    await writer!.abort();
    expect(stream.abort).toHaveBeenCalled();
    expect(dir.removeEntry).toHaveBeenCalledWith(expect.stringMatching(/^export-.*\.tmp$/));
  });

  it('abort 先等在途 stream.write settle，再 abort / removeEntry；未发出的排队写跳过', async () => {
    const { stream, dir } = installOpfs();
    let releaseWrite!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    stream.write.mockImplementation(async () => {
      markStarted();
      await gate;
    });

    const opened = await openVideoFileWriter(start);
    const writer = opened.status === 'writer' ? opened.writer : null;
    writer!.write(new Uint8Array([1, 2, 3]), 0);
    writer!.write(new Uint8Array([4, 5, 6]), 3); // 在排队，abort 后不该再发出
    await started;

    const aborting = writer!.abort();
    await Promise.resolve();
    // 在途写没落完之前不能 abort 流 / 删文件（否则会抢文件锁）
    expect(stream.abort).not.toHaveBeenCalled();
    expect(dir.removeEntry).not.toHaveBeenCalled();

    releaseWrite();
    await aborting;
    expect(stream.write).toHaveBeenCalledTimes(1);
    expect(stream.abort).toHaveBeenCalledTimes(1);
    expect(dir.removeEntry).toHaveBeenCalledWith(expect.stringMatching(/^export-.*\.tmp$/));
  });

  it('在途写失败时 abort 仍会关流 + 删文件（不被写错误中断）', async () => {
    const { stream, dir } = installOpfs();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    stream.write.mockImplementation(async () => {
      markStarted();
      throw new Error('disk I/O error');
    });

    const opened = await openVideoFileWriter(start);
    const writer = opened.status === 'writer' ? opened.writer : null;
    writer!.write(new Uint8Array([1]), 0);
    await started;

    await expect(writer!.abort()).resolves.toBeUndefined();
    expect(stream.abort).toHaveBeenCalledTimes(1);
    expect(dir.removeEntry).toHaveBeenCalledWith(expect.stringMatching(/^export-.*\.tmp$/));
  });

  it('打开时清扫超过 24h 的残留；不删本次新建、新鲜文件与 .crswap', async () => {
    const now = Date.now();
    const entry = (name: string, ageMs: number) => ({
      kind: 'file',
      name,
      getFile: async () => ({ name, size: 0, lastModified: now - ageMs }),
    });
    const { dir, newFileEntry } = installOpfs([
      entry('export-111-old.tmp', 25 * 60 * 60 * 1000),
      entry('export-222-fresh.tmp', 60 * 60 * 1000),
      entry('export-333-old.tmp.crswap', 25 * 60 * 60 * 1000),
    ]);

    const opened = await openVideoFileWriter(start);
    expect(opened.status).toBe('writer');
    // 本次新建条目排在清扫迭代的最后，等它被读到即代表整轮清扫跑完
    await vi.waitFor(() => expect(newFileEntry.getFile).toHaveBeenCalled());

    expect(dir.removeEntry).toHaveBeenCalledTimes(1);
    expect(dir.removeEntry).toHaveBeenCalledWith('export-111-old.tmp');
    expect(dir.removeEntry).not.toHaveBeenCalledWith('export-222-fresh.tmp');
    expect(dir.removeEntry).not.toHaveBeenCalledWith(newFileEntry.name);
  });

  it('清扫遇到活跃文件锁（NoModificationAllowedError）→ 跳过并继续清后面的过期文件', async () => {
    const old = (name: string) => ({
      kind: 'file',
      name,
      getFile: async () => ({ name, size: 0, lastModified: 0 }),
    });
    const { dir } = installOpfs([old('export-444-active.tmp'), old('export-555-stale.tmp')]);
    dir.removeEntry.mockImplementation(async (name: string) => {
      if (name === 'export-444-active.tmp') {
        throw new DOMException('The file is locked', 'NoModificationAllowedError');
      }
    });

    const opened = await openVideoFileWriter(start);
    expect(opened.status).toBe('writer');
    await vi.waitFor(() => expect(dir.removeEntry).toHaveBeenCalledTimes(2));
    expect(dir.removeEntry).toHaveBeenCalledWith('export-444-active.tmp');
    expect(dir.removeEntry).toHaveBeenCalledWith('export-555-stale.tmp');
  });

  it('目录不支持 values()（老浏览器 / 桩）→ 照常打开，不抛错', async () => {
    const { dir } = installOpfs();
    delete (dir as { values?: unknown }).values;
    const opened = await openVideoFileWriter(start);
    expect(opened.status).toBe('writer');
  });

  it('createWritable 不可用（Safari < 26 等）→ 回落内存并清掉刚建的 0 B 文件', async () => {
    const { fileHandle, dir } = installOpfs();
    fileHandle.createWritable.mockRejectedValueOnce(new TypeError('createWritable is not a function'));

    await expect(openVideoFileWriter(start)).resolves.toEqual({ status: 'unavailable' });
    expect(dir.removeEntry).toHaveBeenCalledWith(expect.stringMatching(/^export-.*\.tmp$/));
  });
});

describe('96 · 无流式能力', () => {
  it('既没有 Electron 桥也没有 OPFS → unavailable（调用方回落内存封装）', async () => {
    await expect(openVideoFileWriter(start)).resolves.toEqual({ status: 'unavailable' });
  });

  it('桥缺方法（老 preload）→ 视为没有，不抛错', async () => {
    installPreview({ saveBinary: vi.fn() });
    await expect(openVideoFileWriter(start)).resolves.toEqual({ status: 'unavailable' });
  });
});
