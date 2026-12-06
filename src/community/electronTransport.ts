/**
 * 走 IPC 的社区出口 —— 全仓**唯一**的 `CommunityTransport` 实现（票 07 锁测：出口唯一）。
 *
 * 它自己不发网络：只把载荷递给 `window.electronAPI.communityNet`（preload 白名单里那一条），
 * 由主进程网关（`electron/community/communityNet.cjs`）发出去，并把统一错误域翻回来。
 * 没有这条桥 = 静态演示版 / 浏览器 → `kind === 'none'`，请求抛 `unsupported-runtime`；
 * 能力层据此降级（ADR-0011 §1），不是白屏、也不是循环报错。
 */
import { logger } from '../diagnostics/logger';
import { getElectronAPI, type CommunityNetBridge } from '../app/electronBridge';
import {
  abortedRequest,
  CommunityError,
  communityErrorLogExtra,
  isCommunityError,
  markJsonFromCache,
  type CommunityRequest,
  type CommunityTransport,
  type CommunityWireResult,
  type StagedBinary,
} from './transport';

/**
 * 出口抛错时落盘。
 * - `unsupported-runtime` 是预期降级，不写 errors 日志。
 * - `req.silentPlatformCodes` 包含的平台业务码是调用方预期的分支（如内容寻址去重复用），不写 errors 日志（票 55）。
 * - `fromNegativeCache` = 网关坏图负缓存命中（票 66）：同一张坏图首次失败已记过，不重复记。
 */
function logCommunityError(error: unknown, req?: CommunityRequest): void {
  if (!isCommunityError(error)) return;
  if (error.kind === 'unsupported-runtime' || error.kind === 'aborted' || error.kind === 'cache-miss') return;
  if (error.fromNegativeCache) return;
  if (
    error.platformCode !== undefined &&
    req?.silentPlatformCodes?.includes(error.platformCode)
  ) {
    return;
  }
  logger.error('[community]', error.message, communityErrorLogExtra(error));
}

export type { CommunityNetBridge } from '../app/electronBridge';

/** 读桥；浏览器里（没有 window / 没有 electronAPI）返回 null */
export function getCommunityNetBridge(): CommunityNetBridge | null {
  return getElectronAPI()?.communityNet ?? null;
}

/**
 * 这台机器有没有社区平台出口 —— 静态演示版没有（ADR-0011 §1）。
 * 判定口径与全仓既有惯例一致：`window.electronAPI` 缺失即静态演示版（如 ChartProject.ts 的自动选后端）。
 * 官方 / 社区两支导入按它隐藏，留空白与本地导入两支（票 12）。
 */
export function hasCommunityNet(): boolean {
  return getCommunityNetBridge() !== null;
}

type CommunityWireOk = Extract<CommunityWireResult, { ok: true }>;

function mismatch(expected: string, actual: string): CommunityError {
  const error = new CommunityError(`主进程回的是 ${actual}，与请求的 ${expected} 不一致`, {
    kind: 'invalid-response',
    message: `响应形态不符：期望 ${expected}，实际 ${actual}`,
  });
  logCommunityError(error);
  return error;
}

export class ElectronCommunityTransport implements CommunityTransport {
  private readonly bridge: CommunityNetBridge | null;

  constructor(bridge: CommunityNetBridge | null = getCommunityNetBridge()) {
    this.bridge = bridge;
  }

  get kind(): 'ipc' | 'none' {
    return this.bridge ? 'ipc' : 'none';
  }

  async requestJson(req: CommunityRequest): Promise<unknown> {
    const result = await this.send({ ...req, responseType: 'json' });
    if (result.responseType !== 'json') throw mismatch('json', result.responseType);
    return result.fromCache ? markJsonFromCache(result.data) : result.data;
  }

  async requestText(req: CommunityRequest): Promise<string> {
    const result = await this.send({ ...req, responseType: 'text' });
    if (result.responseType !== 'text') throw mismatch('text', result.responseType);
    return result.text;
  }

  /** 二进制：主进程落素材缓存（<数据根>/cache/community/），这里只拿到路径与字节数（字节不过 IPC） */
  async requestBinary(req: CommunityRequest): Promise<StagedBinary> {
    const result = await this.send({ ...req, responseType: 'binary' });
    if (result.responseType !== 'binary') throw mismatch('binary', result.responseType);
    return { path: result.path, byteLength: result.byteLength, contentType: result.contentType };
  }

  private async send(req: CommunityRequest): Promise<CommunityWireOk> {
    if (!this.bridge) {
      throw new CommunityError('这台机器没有社区平台出口（静态演示版 / 浏览器）', {
        kind: 'unsupported-runtime',
        message: '社区平台只在桌面版提供',
      });
    }
    const { signal, ...wireBase } = req;
    if (signal?.aborted) {
      throw abortedRequest();
    }
    const requestId = signal
      ? (wireBase.requestId ?? `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
      : wireBase.requestId;
    const wireReq: CommunityRequest = requestId ? { ...wireBase, requestId } : wireBase;
    const onAbort = signal && requestId
      ? () => {
          void Promise.resolve(this.bridge?.cancel?.(requestId)).catch(() => undefined);
        }
      : undefined;
    if (signal && onAbort) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    let result: CommunityWireResult;
    try {
      result = await this.bridge.request(wireReq);
    } catch (error) {
      if (signal?.aborted) {
        throw abortedRequest();
      }
      // 桥本身挂了（通道没注册 / 主进程异常）：出口不可用，不让调用方看到裸异常
      throw new CommunityError(error instanceof Error ? error.message : String(error), {
        kind: 'unsupported-runtime',
        message: '社区网络通道不可用',
      });
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
    if (signal?.aborted) {
      throw abortedRequest();
    }
    if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean') {
      const error = new CommunityError('社区网络桥返回了无法识别的结果', {
        kind: 'invalid-response',
        message: '社区网络桥返回非法结果',
      });
      logCommunityError(error);
      throw error;
    }
    if (!result.ok) {
      const error = new CommunityError(result.error.message, result.error);
      logCommunityError(error, req);
      throw error;
    }
    return result;
  }
}

/** 默认出口：有桥走 IPC，没有就是 'none'（静态演示版）；能力层按 kind 决定降级文案 */
export function createCommunityTransport(
  bridge: CommunityNetBridge | null = getCommunityNetBridge(),
): CommunityTransport {
  return new ElectronCommunityTransport(bridge);
}
