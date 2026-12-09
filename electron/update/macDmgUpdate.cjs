/**
 * macOS 无商业签名 DMG 更新支持（ADR-0021 §2 / release-pipeline 20）：
 * 绕开 Squirrel.Mac 签名强校验，沿用 latest-mac.yml 的 files 列表下载对应架构 .dmg，
 * 校验 Base64 sha512 后落入独立缓存目录；安装时先 shell.openPath 挂载再退出当前进程，
 * 避免旧进程占用导致 Finder 拖入 Applications 时报「项目正在使用」。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');

const DEFAULT_OPEN_QUIT_DELAY_MS = 400;

function isArm64Machine(opts = {}) {
    const arch = opts.arch || process.arch;
    if (arch === 'arm64') return true;
    const platform = opts.platform || process.platform;
    if (platform !== 'darwin') return false;
    const execSync = opts.execFileSync || childProcess.execFileSync;
    try {
        const out = String(execSync('sysctl', ['sysctl.proc_translated'], { encoding: 'utf8' }));
        return out.includes('sysctl.proc_translated: 1');
    } catch {
        return false;
    }
}

function rawEntryUrl(entry) {
    if (!entry || typeof entry !== 'object') return '';
    if (typeof entry.url === 'string' && entry.url.trim()) return entry.url.trim();
    if (typeof entry.path === 'string' && entry.path.trim()) return entry.path.trim();
    return '';
}

function urlPathnameLower(raw) {
    try {
        return new URL(raw, 'https://placeholder.local/').pathname.toLowerCase();
    } catch {
        return raw.split(/[?#]/)[0].toLowerCase();
    }
}

function isArm64DmgName(raw) {
    return path.posix.basename(urlPathnameLower(raw)).includes('arm64');
}

function pickMacDmgFile(files, opts = {}) {
    if (!Array.isArray(files) || files.length === 0) return null;
    const dmgEntries = files.filter((entry) => urlPathnameLower(rawEntryUrl(entry)).endsWith('.dmg'));
    if (dmgEntries.length === 0) return null;
    const isArm64 = Boolean(opts.isArm64);
    if (isArm64) {
        return dmgEntries.find((entry) => isArm64DmgName(rawEntryUrl(entry))) || dmgEntries[0];
    }
    return dmgEntries.find((entry) => !isArm64DmgName(rawEntryUrl(entry))) || null;
}

function resolveFeedAssetUrl(rawUrl, feedBaseUrl) {
    const trimmed = String(rawUrl || '').trim();
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    const base = String(feedBaseUrl || '').replace(/\/+$/, '') + '/';
    return new URL(trimmed.replace(/^\/+/, ''), base).href;
}

function dmgFileNameForVersion(version, assetUrl) {
    const cleanVer = String(version || '').replace(/[^0-9A-Za-z._+-]/g, '');
    let base = '';
    try {
        const pathname = new URL(String(assetUrl || ''), 'https://placeholder.local/').pathname;
        base = decodeURIComponent(path.posix.basename(pathname));
    } catch {
        base = '';
    }
    const safeBase = base.replace(/[^0-9A-Za-z._-]/g, '');
    if (!safeBase || !safeBase.toLowerCase().endsWith('.dmg')) {
        return cleanVer ? `AAO-Editor-${cleanVer}.dmg` : 'AAO-Editor-update.dmg';
    }
    if (cleanVer && !dmgBelongsToVersion(safeBase, cleanVer)) {
        return `${cleanVer}-${safeBase}`;
    }
    return safeBase;
}

function dmgBelongsToVersion(fileName, version) {
    if (!version || !fileName.toLowerCase().endsWith('.dmg')) return false;
    const escaped = String(version).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[-_])${escaped}(?=[-.])`, 'i').test(fileName);
}

function findReadyDmg(cacheDir, version) {
    if (!cacheDir || !version || !fs.existsSync(cacheDir)) return null;
    let names;
    try {
        names = fs.readdirSync(cacheDir);
    } catch {
        return null;
    }
    for (const name of names) {
        if (!dmgBelongsToVersion(name, version)) continue;
        const fullPath = path.join(cacheDir, name);
        try {
            const st = fs.statSync(fullPath);
            if (st.isFile() && st.size > 0) return fullPath;
        } catch {
            /* ignore */
        }
    }
    return null;
}

function cleanupPendingUpdates(cacheDir, keepVersion) {
    if (!cacheDir || !fs.existsSync(cacheDir)) return;
    let names;
    try {
        names = fs.readdirSync(cacheDir);
    } catch {
        return;
    }
    for (const name of names) {
        const fullPath = path.join(cacheDir, name);
        if (name.endsWith('.part')) {
            try { fs.unlinkSync(fullPath); } catch { /* ignore */ }
            continue;
        }
        if (name.toLowerCase().endsWith('.dmg')) {
            let validSize = false;
            try {
                const st = fs.statSync(fullPath);
                validSize = st.isFile() && st.size > 0;
            } catch {
                validSize = false;
            }
            if (!keepVersion || !dmgBelongsToVersion(name, keepVersion) || !validSize) {
                try { fs.unlinkSync(fullPath); } catch { /* ignore */ }
            }
        }
    }
}

function hashFileSha512Base64(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha512');
        const stream = fs.createReadStream(filePath);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('error', reject);
        stream.on('end', () => resolve(hash.digest('base64')));
    });
}

async function isFileValid(filePath, expectedSha512, expectedSize) {
    try {
        const st = await fs.promises.stat(filePath);
        if (!st.isFile() || st.size === 0) return false;
        if (typeof expectedSize === 'number' && expectedSize > 0 && st.size !== expectedSize) {
            return false;
        }
        const actualSha = await hashFileSha512Base64(filePath);
        return actualSha === expectedSha512;
    } catch {
        return false;
    }
}

async function writeResponseToPart(res, partPath, totalBytes, onProgress) {
    const hash = crypto.createHash('sha512');
    let downloaded = 0;
    const out = fs.createWriteStream(partPath);
    let streamError = null;
    const onStreamError = (err) => {
        if (!streamError) streamError = err;
    };
    out.on('error', onStreamError);

    const report = () => {
        if (typeof onProgress !== 'function') return;
        const percent = totalBytes > 0 ? Math.max(0, Math.min(100, (downloaded / totalBytes) * 100)) : 0;
        onProgress({ percent, transferred: downloaded, total: totalBytes });
    };
    const finishOut = () =>
        new Promise((resolve, reject) => {
            if (streamError) {
                reject(streamError);
                return;
            }
            out.once('error', reject);
            out.once('finish', () => {
                if (streamError) reject(streamError);
                else resolve();
            });
            out.end();
        });

    if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        try {
            while (true) {
                if (streamError) throw streamError;
                const { done, value } = await reader.read();
                if (done) break;
                const buf = Buffer.from(value);
                downloaded += buf.length;
                hash.update(buf);
                if (!out.write(buf)) {
                    await new Promise((resolve, reject) => {
                        const onDrain = () => {
                            out.off('error', onErr);
                            resolve();
                        };
                        const onErr = (err) => {
                            out.off('drain', onDrain);
                            reject(err);
                        };
                        out.once('drain', onDrain);
                        out.once('error', onErr);
                    });
                }
                report();
            }
        } catch (err) {
            out.destroy();
            throw streamError || err;
        }
    } else {
        const buf = Buffer.from(await res.arrayBuffer());
        if (streamError) {
            out.destroy();
            throw streamError;
        }
        downloaded += buf.length;
        hash.update(buf);
        out.write(buf);
        report();
    }
    await finishOut();
    return { downloaded, sha512: hash.digest('base64') };
}

async function downloadAndVerifyDmg(opts) {
    const { url, expectedSha512, expectedSize, destPath, onProgress } = opts;
    const fetchImpl = opts.fetchImpl || fetch;
    if (!expectedSha512 || typeof expectedSha512 !== 'string') {
        throw new Error("Update info doesn't contain sha512 checksum (ERR_UPDATER_NO_CHECKSUM)");
    }

    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
    if (await isFileValid(destPath, expectedSha512, expectedSize)) {
        if (typeof onProgress === 'function') {
            onProgress({ percent: 100, transferred: expectedSize || 0, total: expectedSize || 0 });
        }
        return destPath;
    }
    try { await fs.promises.unlink(destPath); } catch { /* ignore */ }

    const partPath = `${destPath}.part`;
    try { await fs.promises.unlink(partPath); } catch { /* ignore */ }

    const res = await fetchImpl(url);
    if (!res.ok) {
        throw new Error(`HttpError: ${res.status} "method: GET url: ${url}"`);
    }

    const headerLen = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : 0);
    const totalBytes = Number.isFinite(headerLen) && headerLen > 0
        ? headerLen
        : (typeof expectedSize === 'number' && expectedSize > 0 ? expectedSize : 0);

    try {
        const { downloaded, sha512 } = await writeResponseToPart(res, partPath, totalBytes, onProgress);
        if (typeof expectedSize === 'number' && expectedSize > 0 && downloaded !== expectedSize) {
            throw new Error(`Downloaded DMG size mismatch, checksum verification failed (expected ${expectedSize}, got ${downloaded})`);
        }
        if (sha512 !== expectedSha512) {
            throw new Error(`sha512 checksum mismatch, expected ${expectedSha512}, got ${sha512}`);
        }
        await fs.promises.rename(partPath, destPath);
        if (typeof onProgress === 'function') {
            onProgress({ percent: 100, transferred: downloaded, total: totalBytes || downloaded });
        }
        return destPath;
    } catch (err) {
        try { await fs.promises.unlink(partPath); } catch { /* ignore */ }
        throw err;
    }
}

async function openDmgAndQuit(opts) {
    const { dmgPath, openPath, quit, delayMs = DEFAULT_OPEN_QUIT_DELAY_MS } = opts;
    if (!dmgPath || !fs.existsSync(dmgPath)) {
        throw new Error('Cannot open DMG installer: file missing');
    }
    if (typeof openPath !== 'function') {
        throw new Error('Cannot open DMG installer: openPath unavailable');
    }
    const openErr = await openPath(dmgPath);
    if (openErr) {
        throw new Error(`Cannot open DMG installer: ${openErr}`);
    }
    if (typeof quit === 'function') {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        quit();
    }
}

async function downloadMacDmgUpdate(opts) {
    const {
        files,
        version,
        feedBaseUrl,
        cacheDir,
        isArm64,
        fetchImpl,
        onProgress,
    } = opts;
    const picked = pickMacDmgFile(files, { isArm64 });
    if (!picked) {
        throw new Error('No DMG file provided in update metadata (ERR_UPDATER_ZIP_FILE_NOT_FOUND)');
    }
    if (!cacheDir) {
        throw new Error('Pending update directory is not configured');
    }
    const assetUrl = resolveFeedAssetUrl(rawEntryUrl(picked), feedBaseUrl);
    const destPath = path.join(cacheDir, dmgFileNameForVersion(version, assetUrl));
    await downloadAndVerifyDmg({
        url: assetUrl,
        expectedSha512: picked.sha512,
        expectedSize: picked.size,
        destPath,
        fetchImpl,
        onProgress,
    });
    return destPath;
}

function resolveReadyDmgPath(readyDmgPath, cacheDir, version) {
    if (readyDmgPath) {
        try {
            const st = fs.statSync(readyDmgPath);
            if (st.isFile() && st.size > 0) return readyDmgPath;
        } catch {
            /* fallback to cacheDir scan */
        }
    }
    return findReadyDmg(cacheDir, version);
}

module.exports = {
    DEFAULT_OPEN_QUIT_DELAY_MS,
    isArm64Machine,
    pickMacDmgFile,
    resolveFeedAssetUrl,
    dmgFileNameForVersion,
    dmgBelongsToVersion,
    findReadyDmg,
    resolveReadyDmgPath,
    cleanupPendingUpdates,
    hashFileSha512Base64,
    downloadAndVerifyDmg,
    downloadMacDmgUpdate,
    openDmgAndQuit,
};
