// 二进制另存（chart-preview 03；ADR-0016 §7）：Electron 走 `preview:saveBinary` 通道
// （preload 暴露 → main 弹系统保存对话框 + 写字节），浏览器降级 `Blob` + `<a download>`
// （照 `src/project/exportChartCode.ts` 先例）。本票建；07 的**内存兜底**与静态宽图走这里，
// 长视频另走 96 的流式临时文件 / OPFS 通道（`videoFileWriter.ts` 复用本文件的下载动作）。
//
// 桥的形状由 `src/app/electronBridge.ts` 唯一声明，取桥一律经 `getElectronAPI()`。
import { getElectronAPI, type PreviewSaveBridge } from '../../app/electronBridge';

export type { PreviewSaveBridge } from '../../app/electronBridge';

export interface SaveBinaryRequest {
  bytes: Uint8Array;
  /** 建议文件名（main 侧只取 basename） */
  suggestedName: string;
  /** MIME（`image/png` / `video/mp4`…）：浏览器 Blob 类型 + Electron 保存对话框的过滤器 */
  mime: string;
}

/** 有桥（Electron）就走桥，否则 null（浏览器降级下载） */
export function getPreviewSaveBridge(): PreviewSaveBridge | null {
  return getElectronAPI()?.preview ?? null;
}

/**
 * 触发浏览器下载（`<a download>`，不记目录、不问路径）。
 * `revokeAfterMs > 0` 时延迟 revoke：大文件（OPFS 背书的 `File`）下载可能还在读 blob URL。
 */
export function downloadBlob(filename: string, blob: Blob, revokeAfterMs = 0): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  if (revokeAfterMs > 0) setTimeout(() => URL.revokeObjectURL(url), revokeAfterMs);
  else URL.revokeObjectURL(url);
}

/** 浏览器降级：Blob + `<a download>` */
export function downloadBinary(filename: string, bytes: Uint8Array, mime: string): void {
  downloadBlob(filename, new Blob([bytes as unknown as BlobPart], { type: mime }));
}

export interface SaveBinaryOutcome {
  /** 用户在系统对话框里取消了（浏览器降级恒 false） */
  cancelled: boolean;
  via: 'bridge' | 'download';
}

/** 统一动作：有桥走桥，无桥走下载；取消对话框是正常返回值，不抛 */
export async function saveBinaryAs(req: SaveBinaryRequest): Promise<SaveBinaryOutcome> {
  const bridge = getPreviewSaveBridge();
  if (bridge) {
    const result = await bridge.saveBinary(req);
    return { cancelled: result?.cancelled === true, via: 'bridge' };
  }
  downloadBinary(req.suggestedName, req.bytes, req.mime);
  return { cancelled: false, via: 'download' };
}
