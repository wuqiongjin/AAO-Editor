// 二进制另存（chart-preview 03）：静态宽图 PNG / WebP 与**短**视频的内存兜底复用这一条通道。
// 收 { bytes: Uint8Array, suggestedName, mime }；每次 dialog、不记路径。
// 弹框骨架与类型闸在 foundation/saveDialog.cjs，这里只做 mime → 过滤器 / 标题。
//
// 票 96：长谱视频不走整块 `preview:saveBinary`（1 GB 过 IPC 会再压两份 + 渲染进程白屏），
// 改走**流式会话**：open（先弹保存框）→ write(offset) 直接写目标目录旁的 `name.ext.part`
// → commit 原子改名 / abort 删 .part。2026-12-05 真机复盘后把临时文件从 %TEMP% 挪到目标
// 目录旁：C 盘只剩 ~1.4 GB 时装不下 1 GB 成片（ENOSPC），且同目录改名省掉跨盘复制。
// 票 99：会话从创建起就进「会话全集」并挂 watcher（含弹保存框期间），导航清理改
// `did-navigate`（只在主框架提交后触发），`process 'exit'` 同步兜底删 `.part`。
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

/** 可写会话表：sessionId → { id, handle, partPath, targetPath, maxEnd, chain, closed, detach } */
const videoStreams = new Map();

/**
 * 会话全集：创建即入册，commit 成功或 `.part` 删完才出册。
 * 退出兜底只看 `videoStreams` 会漏掉「已从可写表摘除、异步清理还没跑完」的会话。
 */
const videoSessions = new Set();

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
    if (session.partPath) {
        await fs.promises.unlink(session.partPath).catch(() => undefined);
    }
    videoSessions.delete(session);
}

/**
 * 渲染进程崩溃 / 刷新 / 关窗时清掉它的 `.part`（票 96 的硬要求：
 * 不得在目标目录留下上 GB 的孤儿文件）。
 * `destroyed` / `render-process-gone` 盖崩溃与关窗；刷新 / 主框架离开是**提交后**的
 * `did-navigate`（SPA 的 in-page 跳转走另一条事件，被拦截的导航也不提交），旧 JS
 * 上下文同样不会再 commit。
 */
function watchSender(sender, session) {
    if (!sender || typeof sender.once !== 'function') return;
    const cleanup = () => {
        void discardVideoStream(session);
    };
    sender.once('destroyed', cleanup);
    sender.once('render-process-gone', cleanup);
    // 不能用 once：一个 webContents 可能多次导航，后续事件交给 closed 幂等挡掉
    sender.on('did-navigate', cleanup);
    session.detach = () => {
        if (typeof sender.removeListener !== 'function') return;
        sender.removeListener('destroyed', cleanup);
        sender.removeListener('render-process-gone', cleanup);
        sender.removeListener('did-navigate', cleanup);
    };
}

/**
 * 退出兜底（票 99）：`app.quit()` 不会等 `discardVideoStream` 的异步链跑完，
 * 在 `process 'exit'` 里同步删掉仍在册会话的 `.part`。
 * 只 unlink、不关句柄：退出时可能还有在途 `handle.write`，关 fd 属于未定义行为。
 * 覆盖走 `app.quit()` 的正常退出（Win/Linux 关窗、macOS Cmd+Q、quitAndInstall）；
 * 崩溃 / 强杀 / 断电 / `app.exit()` 不触发本钩子。
 */
function cleanupResidualVideoPartsSync() {
    for (const session of videoSessions) {
        session.closed = true;
        videoStreams.delete(session.id);
        if (!session.partPath) continue;
        try {
            fs.unlinkSync(session.partPath);
        } catch {
            // 已被异步清理删掉 / 目标盘失联：退出阶段不做补救
        }
    }
    videoSessions.clear();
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
        // 票 99：先建会话、挂 watcher，再弹保存框。保存框是模态的，期间渲染进程崩溃 /
        // 重载 / 关窗也必须能清掉会话；此刻还没有 `.part`，也没有 sessionId 交出去，
        // 所以只进会话全集、不进 videoStreams（渲染侧暂时不可能 write / commit / abort）。
        const id = crypto.randomUUID();
        const session = {
            id,
            handle: null,
            partPath: null,
            targetPath: null,
            maxEnd: 0,
            chain: Promise.resolve(),
            closed: false,
            detach: null,
        };
        videoSessions.add(session);
        watchSender(event && event.sender, session);

        // 票 62 口径：defaultPath 与落盘目标 basename 都清洗。
        // 取消 = 正常返回，不建任何文件、不进编码。
        let result;
        try {
            result = await promptSaveDialog(event, payload, {
                channel: 'preview:openVideoStream',
                titleKey: binaryDialogTitleKey(mime),
                fallbackName: `export.${ext}`,
                filters: [{ name: label, extensions: [ext] }],
            }, deps);
        } catch (err) {
            await discardVideoStream(session);
            throw err;
        }
        if (!result) {
            await discardVideoStream(session);
            return { cancelled: true };
        }
        if (session.closed) return { cancelled: true };
        // `.part` 与目标同目录：编码期间不占系统盘，commit 的 rename 也不跨盘
        const partPath = `${result.filePath}.part`;
        session.partPath = partPath;
        session.targetPath = result.filePath;
        let handle;
        try {
            handle = await fs.promises.open(partPath, 'w+');
        } catch (err) {
            await discardVideoStream(session);
            throw err;
        }
        session.handle = handle;
        if (session.closed) {
            // open 期间被崩溃 / 导航清理：刚拿到的句柄和文件都要收掉
            session.handle = null;
            await handle.close().catch(() => undefined);
            await fs.promises.unlink(partPath).catch(() => undefined);
            return { cancelled: true };
        }
        videoStreams.set(id, session);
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
            videoSessions.delete(session);
            throw closeError;
        }
        try {
            // .part 与目标同目录 ⇒ 同盘 rename；Windows 目标被占用时 renameOver 会短暂重试
            await renameOver(session.partPath, session.targetPath);
        } catch (err) {
            await fs.promises.unlink(session.partPath).catch(() => undefined);
            videoSessions.delete(session);
            throw err;
        }
        videoSessions.delete(session);
        return { cancelled: false, bytes };
    });

    ipcMain.handle('preview:abortVideoStream', async (event, sessionId) => {
        const session = videoStreams.get(sessionId);
        // 会话可能已被崩溃清理 / 重复 abort：幂等
        if (session) await discardVideoStream(session);
        return { ok: true };
    });
}

module.exports = { registerPreviewIpc, cleanupResidualVideoPartsSync };
