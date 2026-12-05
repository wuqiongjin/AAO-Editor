// 长视频的**流式落盘**（票 96；ADR-0016 §7）：封装器边产边写，不在渲染进程里囤成片字节。
//
// 两种后端，按本机能力挑：
//   ① Electron：open 时先弹系统保存框，编码期间直接写目标目录旁的 `name.ext.part`；
//      commit 原子改名（renameOver），abort / 崩溃 / 刷新删 `.part`。静态宽图仍走 `preview:saveBinary`。
//   ② 浏览器：OPFS（`navigator.storage.getDirectory`）随机位置写入，完成后拿磁盘背书的
//      `File` 走 `<a download>`。下载期间删源文件会让 File / blob URL 直接失效，所以
//      只延迟 revoke blob URL；OPFS 临时文件留给下次导出打开时的过期清扫。
// 两者都不可用（非安全上下文 / 旧浏览器 / 单测）⇒ `unavailable`，调用方回落内存 `ArrayBufferTarget`。
//
// 消费口径（封装器的 `StreamTarget.onData` 是同步回调）：
//   - `write()` 同步排队、异步落盘；`drain()` 是背压闸门（帧边界 / 收尾等它）。
//   - `data` 是底层块缓冲的 `subarray` 视图（`byteOffset` 可能非 0）⇒ 一律 `data.slice()`
//     按视图复制；**严禁**直接读 `data.buffer`（会写进块缓冲的无关字节）。
import { getElectronAPI, type PreviewSaveBridge } from '../../../app/electronBridge';
import { logger } from '../../../diagnostics/logger';
import { downloadBlob } from '../../static/saveBinary';

/** `<a download>` 的 blob URL 延迟 revoke（下载可能还在读；实测只 revoke 不影响已触发的下载） */
const OPFS_URL_REVOKE_DELAY_MS = 30_000;

/** OPFS 导出临时文件的过期阈值：只有超过这个年龄的 `export-*.tmp` 才会被清扫 */
const OPFS_STALE_EXPORT_MS = 24 * 60 * 60 * 1000;

/** 只清扫本模块创建的导出临时文件，不碰浏览器的 `.crswap` 交换文件 */
const OPFS_EXPORT_FILE_PATTERN = /^export-\d+-[a-z0-9]*\.tmp$/;

/** 目录迭代（`values()`）浏览器已实现，但当前 TS 的 DOM lib 还没声明 */
type IterableDirectoryHandle = FileSystemDirectoryHandle & {
  values?: () => AsyncIterableIterator<FileSystemHandle>;
};

/** 写盘失败（ENOSPC / EACCES / 配额 …）：域层据此回 `failure: 'save'`，不笼统吞成 unknown */
export class VideoWriteError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'VideoWriteError';
    this.cause = cause;
  }
}

export interface VideoSaveRequest {
  suggestedName: string;
  mime: string;
}

export interface VideoSaveOutcome {
  /** 保留字段：桌面端取消发生在 open（保存框），这里恒 false；浏览器下载恒 false */
  cancelled: boolean;
  /** 落盘字节数（取消 = 0） */
  bytes: number;
}

/** 开流式后端的结果：拿到 writer / 用户在保存框取消 / 本环境不支持 */
export type VideoFileWriterOpen =
  | { status: 'writer'; writer: VideoFileWriter }
  | { status: 'cancelled' }
  | { status: 'unavailable' };

export interface VideoFileWriter {
  /**
   * 排一片数据（同步返回）。`position` 是文件内绝对偏移 —— 封装器 `finalize()` 会回写
   * 文件头（`position = 0`），所以不能用「顺序追加」实现。
   */
  write(data: Uint8Array, position: number): void;
  /** 等写队列排空；途中失败抛 {@link VideoWriteError} */
  drain(): Promise<void>;
  /** 全部写完并交给系统保存框 / 浏览器下载 */
  save(req: VideoSaveRequest): Promise<VideoSaveOutcome>;
  /** 放弃并清掉临时资源（幂等；成功后调用是 no-op） */
  abort(): Promise<void>;
}

/**
 * 串行写队列（两个后端共用）：`onData` 是同步回调，只能先进队再异步落盘；
 * 失败落成 `VideoWriteError`，后续写跳过，`drain()` 统一抛出。
 */
class WriteQueue {
  private tail: Promise<void> = Promise.resolve();
  private failure: VideoWriteError | null = null;
  /** 中止后不再发出新排片；已排队但未发出的任务在执行时跳过 */
  private stopped = false;

  push(task: () => Promise<unknown>): void {
    if (this.stopped || this.failure) return;
    this.tail = this.tail.then(async () => {
      if (this.stopped || this.failure) return;
      try {
        await task();
      } catch (err) {
        this.failure = new VideoWriteError(err);
      }
    });
  }

  /** 停止接受新任务（在途任务仍会落完，供 abort 等待） */
  stop(): void {
    this.stopped = true;
  }

  /** 等当前在途任务 settle；失败已记在 `failure`，这里不抛 */
  async settlePending(): Promise<void> {
    await this.tail;
  }

  async drain(): Promise<void> {
    await this.tail;
    if (this.failure) throw this.failure;
  }
}

/** Electron 主进程临时文件会话（这条桥的四个方法在 preload 里是一起给的） */
type PreviewStreamBridge = Required<
  Pick<PreviewSaveBridge, 'openVideoStream' | 'writeVideoStream' | 'commitVideoStream' | 'abortVideoStream'>
>;

class BridgeVideoFileWriter implements VideoFileWriter {
  private readonly bridge: PreviewStreamBridge;
  private readonly sessionId: string;
  private readonly queue = new WriteQueue();
  /** 已提交 / 已放弃：防 commit 之后再发 abort */
  private done = false;

  constructor(bridge: PreviewStreamBridge, sessionId: string) {
    this.bridge = bridge;
    this.sessionId = sessionId;
  }

  write(data: Uint8Array, position: number): void {
    if (this.done) return;
    // 复制成独立视图再进 IPC 队列：`data` 背后的块缓冲会被封装器复用
    const bytes = data.slice();
    this.queue.push(() => this.bridge.writeVideoStream({ sessionId: this.sessionId, position, bytes }));
  }

  drain(): Promise<void> {
    return this.queue.drain();
  }

  async save(): Promise<VideoSaveOutcome> {
    await this.queue.drain();
    // commit 抛错时先不置 done：让域层的 abort() 还能把 .part 清掉
    const result = await this.bridge.commitVideoStream({ sessionId: this.sessionId });
    this.done = true;
    return { cancelled: result?.cancelled === true, bytes: result?.bytes ?? 0 };
  }

  async abort(): Promise<void> {
    if (this.done) return;
    this.done = true;
    await this.bridge.abortVideoStream(this.sessionId).catch(() => undefined);
  }
}

class OpfsVideoFileWriter implements VideoFileWriter {
  private readonly dir: FileSystemDirectoryHandle;
  private readonly fileHandle: FileSystemFileHandle;
  private readonly stream: FileSystemWritableFileStream;
  private readonly name: string;
  private readonly queue = new WriteQueue();
  private done = false;

  constructor(
    dir: FileSystemDirectoryHandle,
    fileHandle: FileSystemFileHandle,
    stream: FileSystemWritableFileStream,
    name: string,
  ) {
    this.dir = dir;
    this.fileHandle = fileHandle;
    this.stream = stream;
    this.name = name;
  }

  write(data: Uint8Array, position: number): void {
    if (this.done) return;
    const bytes = data.slice();
    this.queue.push(() => this.stream.write({ type: 'write', position, data: bytes }));
  }

  drain(): Promise<void> {
    return this.queue.drain();
  }

  async save(req: VideoSaveRequest): Promise<VideoSaveOutcome> {
    await this.queue.drain();
    await this.stream.close();
    const file = await this.fileHandle.getFile();
    // 只延迟 revoke blob URL（实测 revoke 不影响已触发的下载）。
    // 不能在这里定时删 OPFS 源文件：下载没读完 / 「另存为」还停在对话框时删除，
    // File 与 blob URL 会直接不可读，下载被取消。残留交给下次打开的过期清扫。
    downloadBlob(req.suggestedName, file, OPFS_URL_REVOKE_DELAY_MS);
    this.done = true;
    return { cancelled: false, bytes: file.size };
  }

  async abort(): Promise<void> {
    if (this.done) return;
    this.done = true;
    // 先停排片并等在途 `stream.write`：写入流还锁着文件时 removeEntry 可能失败
    this.queue.stop();
    await this.queue.settlePending();
    await this.stream.abort().catch(() => undefined);
    await this.dir.removeEntry(this.name).catch(() => undefined);
  }
}

/**
 * 清扫历史导出残留（票 100）：只删超过 {@link OPFS_STALE_EXPORT_MS} 的 `export-*.tmp`。
 * - fire-and-forget：不阻塞导出启动；
 * - 不碰 `.crswap`（浏览器自己的交换文件），也不删本次刚建的文件（`lastModified` 是现在）；
 * - 活跃写入的文件在 Chromium 会被锁住（`removeEntry` 抛 `NoModificationAllowedError`），
 *   年龄阈值再兜一层，多标签页并发导出不会误删。
 */
async function sweepStaleOpfsExports(dir: FileSystemDirectoryHandle): Promise<void> {
  const values = (dir as IterableDirectoryHandle).values;
  if (typeof values !== 'function') return;
  const cutoff = Date.now() - OPFS_STALE_EXPORT_MS;
  try {
    for await (const handle of values.call(dir)) {
      if (handle.kind !== 'file' || !OPFS_EXPORT_FILE_PATTERN.test(handle.name)) continue;
      try {
        const file = await (handle as FileSystemFileHandle).getFile();
        if (file.lastModified < cutoff) await dir.removeEntry(handle.name);
      } catch {
        // 正在写 / 刚被别的标签页删掉：跳过
      }
    }
  } catch (err) {
    // 迭代中途失败（权限 / 实现差异）：不阻塞本次导出，留一条可诊断日志
    logger.warn('[preview]', 'OPFS 历史导出残留清扫失败，跳过', err);
  }
}

/** OPFS 可用时开一个临时文件；不支持 / 打不开 → null（调用方回落内存） */
async function openOpfsVideoFileWriter(): Promise<VideoFileWriter | null> {
  if (typeof navigator === 'undefined' || typeof document === 'undefined') return null;
  const storage = navigator.storage as StorageManager & {
    getDirectory?: () => Promise<FileSystemDirectoryHandle>;
  };
  if (typeof storage?.getDirectory !== 'function') return null;
  let dir: FileSystemDirectoryHandle | null = null;
  let name: string | null = null;
  try {
    const root = await storage.getDirectory();
    dir = await root.getDirectoryHandle('video-export', { create: true });
    // 历史残留后台清扫：不 await，别让导出启动等目录枚举
    void sweepStaleOpfsExports(dir);
    name = `export-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`;
    const fileHandle = await dir.getFileHandle(name, { create: true });
    const stream = await fileHandle.createWritable();
    return new OpfsVideoFileWriter(dir, fileHandle, stream, name);
  } catch (err) {
    // 刚建的 0 B 文件（如 Safari < 26 没有 createWritable）别留成孤儿
    if (dir && name) await dir.removeEntry(name).catch(() => undefined);
    // 非安全上下文 / 配额 / 隐私模式：静默回落内存兜底（浏览器版仍可用，只是峰值高）
    logger.warn('[preview]', 'OPFS 流式写盘不可用，回落内存封装', err);
    return null;
  }
}

/**
 * 开一条流式落盘后端（票 96）。
 * - `writer`：桌面端 open 时已弹保存框并建好 `.part`；
 * - `cancelled`：用户在保存框里取消 —— 还没开始编码，直接按取消收场；
 * - `unavailable`：本环境没有流式能力 ⇒ 调用方保持 `ArrayBufferTarget` + `fastStart: 'in-memory'`。
 * 桌面端桥在却打不开 `.part`（目标目录不可写 / 磁盘不足）会抛 {@link VideoWriteError}：
 * 这是落盘档，不再悄悄换到 OPFS / 内存（长谱换内存就是票面那条白屏）。
 */
export async function openVideoFileWriter(
  req: VideoSaveRequest,
): Promise<VideoFileWriterOpen> {
  const preview = getElectronAPI()?.preview;
  if (
    preview?.openVideoStream
    && preview.writeVideoStream
    && preview.commitVideoStream
    && preview.abortVideoStream
  ) {
    try {
      const opened = await preview.openVideoStream(req);
      if ('cancelled' in opened) {
        return { status: 'cancelled' };
      }
      if (typeof opened.sessionId === 'string' && opened.sessionId) {
        return { status: 'writer', writer: new BridgeVideoFileWriter(preview as PreviewStreamBridge, opened.sessionId) };
      }
      throw new Error('preview:openVideoStream 没有返回 sessionId');
    } catch (err) {
      logger.error('[preview]', '视频流式落盘打开失败', err);
      throw new VideoWriteError(err);
    }
  }
  const opfs = await openOpfsVideoFileWriter();
  return opfs ? { status: 'writer', writer: opfs } : { status: 'unavailable' };
}
