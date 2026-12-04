// 二进制另存（chart-preview 03）：静态宽图 PNG / WebP 与**短**视频的内存兜底复用这一条通道。
// 收 { bytes: Uint8Array, suggestedName, mime }；每次 dialog、不记路径。
// 弹框骨架与类型闸在 foundation/saveDialog.cjs，这里只做 mime → 过滤器 / 标题。
//
// 票 96：长谱视频不走整块 `preview:saveBinary`（1 GB 过 IPC 会再压两份 + 渲染进程白屏），
// 改走**流式会话**：open（先弹保存框）→ write(offset) 直接写目标目录旁的 `name.ext.part`
// → commit 原子改名 / abort 删 .part。2026-12-05 真机复盘后把临时文件从 %TEMP% 挪到目标
// 目录旁：C 盘只剩 ~1.4 GB 时装不下 1 GB 成片（ENOSPC），且同目录改名省掉跨盘复制。
// 静态宽图仍走原通道，零变化。
const fs = require('fs');
const crypto = require('crypto');
const { saveBinaryWithDialog, promptSaveDialog } = require('../foundation/saveDialog.cjs');
const { renameOver } = require('../foundation/atomicWrite.cjs');

/** mime → [对话框过滤器名, 扩展名]；生产者 = 宽图（03）与视频导出（07） */
function binaryFilter(mime) {
    if (mime === 'image/webp') return { label: 'WebP', ext: 'webp' };
    if (mime === 'video/mp4') return { label: 'MP4', ext: 'mp4' };
    if (mime === 'video/webm') return { label: 'WebM', ext: 'webm' };
    return { label: 'PNG', ext: 'png' };
}

/** mime → 对话框标题的 i18n key（宽图 = 谱面图，视频 = 回放视频） */
function binaryDialogTitleKey(mime) {
    return mime === 'video/mp4' || mime === 'video/webm' ? 'electron.exportVideo' : 'electron.exportSheet';
}

/** 流式会话表：sessionId → { id, handle, partPath, targetPath, maxEnd, chain, closed, detach } */
const videoStreams = new Map();

/**
 * 结束一条会话：等已排队的写落完 → 关句柄 → 摘监听。
 * 返回 close 的错误（有的话）——调用方决定是删 .part 还是改名。
 */
async function releaseVideoStream(session) {
    if (!session || session.closed) return null;
    session.closed = true;
    videoStreams.delete(session.id);
    if (typeof session.detach === 'function') session.detach();
    await session.chain.catch(() => undefined);
    let closeError = null;
    if (session.handle) {
        const handle = session.handle;
        session.handle = null;
        try {
            await handle.close();
        } catch (err) {
            closeError = err;
        }
    }
    return closeError;
}

/**
 * 丢弃一条会话：结束 + 删 `.part`。幂等（abort / 崩溃 / 写入失败收尾共用）。
 * 先等已排队的写落完再关句柄，避免关到一半的写把句柄用废。
 */
async function discardVideoStream(session) {
    if (!session) return;
    await releaseVideoStream(session);
    await fs.promises.unlink(session.partPath).catch(() => undefined);
}

/**
 * 渲染进程崩溃 / 刷新 / 关窗时清掉它的 `.part`（票 96 的硬要求：
 * 不得在目标目录留下上 GB 的孤儿文件）。
 * `destroyed` / `render-process-gone` 盖崩溃与关窗；刷新是同一 webContents 的
 * 主框架导航（`did-start-navigation`，排除 SPA 的 in-page 跳转），旧 JS 上下文同样不会再 commit。
 */
function watchSender(sender, session) {
    if (!sender || typeof sender.once !== 'function') return;
    const cleanup = () => {
        void discardVideoStream(session);
    };
    const onNavigate = (event, url, isInPlace, isMainFrame) => {
        if (isInPlace === true || isMainFrame === false) return;
        void discardVideoStream(session);
    };
    sender.once('destroyed', cleanup);
    sender.once('render-process-gone', cleanup);
    // 不能用 once：SPA 的 in-page 跳转也会发这条事件，被它消费掉就漏了真正的刷新
    sender.on('did-start-navigation', onNavigate);
    session.detach = () => {
        if (typeof sender.removeListener !== 'function') return;
        sender.removeListener('destroyed', cleanup);
        sender.removeListener('render-process-gone', cleanup);
        sender.removeListener('did-start-navigation', onNavigate);
    };
}

/** 取一条活跃会话；不存在 / 已关 = 抛错（渲染侧据此走 failure: save） */
function requireStream(sessionId) {
    const session = videoStreams.get(sessionId);
    if (!session || session.closed) {
        throw new Error('preview 视频流式会话不存在或已关闭');
    }
    return session;
}

function registerPreviewIpc(ipcMain, deps) {
    ipcMain.handle('preview:saveBinary', (event, payload) => {
        const mime = payload && payload.mime;
        const { label, ext } = binaryFilter(mime);
        return saveBinaryWithDialog(event, payload, {
            channel: 'preview:saveBinary',
            titleKey: binaryDialogTitleKey(mime),
            fallbackName: `export.${ext}`,
            filters: [{ name: label, extensions: [ext] }],
        }, deps);
    });

    // ---------------- 票 96：目标目录旁的 .part 流式会话 ----------------

    ipcMain.handle('preview:openVideoStream', async (event, payload) => {
        const mime = payload && payload.mime;
        const { label, ext } = binaryFilter(mime);
        // 先弹保存框（票 62 口径：defaultPath 与落盘目标 basename 都清洗）。
        // 取消 = 正常返回，不建任何文件、不进编码。
        const result = await promptSaveDialog(event, payload, {
            channel: 'preview:openVideoStream',
            titleKey: binaryDialogTitleKey(mime),
            fallbackName: `export.${ext}`,
            filters: [{ name: label, extensions: [ext] }],
        }, deps);
        if (!result) return { cancelled: true };
        const id = crypto.randomUUID();
        // `.part` 与目标同目录：编码期间不占系统盘，commit 的 rename 也不跨盘
        const partPath = `${result.filePath}.part`;
        const handle = await fs.promises.open(partPath, 'w+');
        const session = {
            id,
            handle,
            partPath,
            targetPath: result.filePath,
            maxEnd: 0,
            chain: Promise.resolve(),
            closed: false,
            detach: null,
        };
        videoStreams.set(id, session);
        watchSender(event && event.sender, session);
        return { sessionId: id };
    });

    ipcMain.handle('preview:writeVideoStream', async (event, payload) => {
        const session = requireStream(payload && payload.sessionId);
        const bytes = payload.bytes;
        if (!(bytes instanceof Uint8Array)) {
            throw new Error('preview:writeVideoStream 需要 bytes: Uint8Array');
        }
        const position = payload.position;
        if (!Number.isInteger(position) || position < 0) {
            throw new Error('preview:writeVideoStream 需要非负整数 position');
        }
        // 视图零拷贝（结构化克隆给的是独立 ArrayBuffer，不与渲染侧共享）
        const chunk = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        // 同一会话的写串行落盘（position 随机，但并发写同一 FileHandle 没有意义）
        const run = session.chain.then(async () => {
            if (session.closed || !session.handle) {
                throw new Error('preview:writeVideoStream 会话已关闭');
            }
            await session.handle.write(chunk, 0, chunk.byteLength, position);
            session.maxEnd = Math.max(session.maxEnd, position + chunk.byteLength);
        });
        session.chain = run.catch(() => undefined);
        await run;
        return { bytes: chunk.byteLength };
    });

    ipcMain.handle('preview:commitVideoStream', async (event, payload) => {
        const session = requireStream(payload && payload.sessionId);
        const bytes = session.maxEnd;
        const closeError = await releaseVideoStream(session);
        if (closeError) {
            await fs.promises.unlink(session.partPath).catch(() => undefined);
            throw closeError;
        }
        try {
            // .part 与目标同目录 ⇒ 同盘 rename；Windows 目标被占用时 renameOver 会短暂重试
            await renameOver(session.partPath, session.targetPath);
        } catch (err) {
            await fs.promises.unlink(session.partPath).catch(() => undefined);
            throw err;
        }
        return { cancelled: false, bytes };
    });

    ipcMain.handle('preview:abortVideoStream', async (event, sessionId) => {
        const session = videoStreams.get(sessionId);
        // 会话可能已被崩溃清理 / 重复 abort：幂等
        if (session) await discardVideoStream(session);
        return { ok: true };
    });
}

module.exports = { registerPreviewIpc };
