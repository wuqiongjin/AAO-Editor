/**
 * 应用更新（ADR-0021）：远端（有没有新发行）和本地包（能不能装）分开记。
 * 检查只改远端；下载成功才改本地；稍后不改任何轴。
 * 发版原址仍是 GitHub；运行时按本机 updateSource setFeedURL（两边都 generic）。
 * macOS（darwin）无商业签名，绕开 Squirrel.Mac，沿用 latest-mac.yml 下载 .dmg 并校验 sha512，
 * 安装时通过 shell.openPath 挂载后再退出当前进程。
 */

const { normalizeUpdateSource } = require('../storage/appState.cjs');
const {
    CNB_SLUG,
    cnbGenericFeedUrlForTag,
    cnbReleasesListUrl,
    pickLatestCnbReleaseTag,
} = require('./cnbFeed.cjs');
const {
    cleanupPendingUpdates,
    downloadMacDmgUpdate,
    findReadyDmg,
    isArm64Machine,
    openDmgAndQuit,
    resolveReadyDmgPath,
} = require('./macDmgUpdate.cjs');

const EVENT = 'appUpdate:event';
/** 运行时走 GitHub 的 generic 目录，避开 api.github.com（未认证 403 / 国内常失败）。打包 publish 仍是 github。 */
const GITHUB_GENERIC_FEED_URL = 'https://github.com/wuqiongjin/AAO-Editor/releases/latest/download';

function stripNotes(raw) {
    if (typeof raw === 'string') return raw.replace(/<[^>]+>/g, '').trim();
    if (Array.isArray(raw)) {
        return raw
            .map((item) => (item && typeof item.note === 'string' ? stripNotes(item.note) : ''))
            .filter(Boolean)
            .join('\n\n');
    }
    return '';
}

function compareVersions(a, b) {
    const parse = (v) => String(v || '').replace(/^v/i, '').split(/[.+-]/).map((p) => {
        const n = parseInt(p, 10);
        return Number.isFinite(n) ? n : 0;
    });
    const pa = parse(a);
    const pb = parse(b);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i += 1) {
        const da = pa[i] || 0;
        const db = pb[i] || 0;
        if (da > db) return 1;
        if (da < db) return -1;
    }
    return 0;
}

function deriveStatus(remote, local) {
    if (local === 'downloading') return 'downloading';
    if (remote === 'checking') return 'checking';
    if (remote === 'error') return 'error';
    if (local === 'ready') return 'ready';
    if (remote === 'available') return 'available';
    if (remote === 'current') return 'current';
    return 'idle';
}

function isLoopbackSmokeFeed(url) {
    return typeof url === 'string' && /^http:\/\/127\.0\.0\.1:\d+/.test(url);
}

function createAppUpdater(deps) {
    const { isPackaged, getVersion, autoUpdater, send } = deps;
    const platform = deps.platform || process.platform;
    const isMacDmgMode = platform === 'darwin';
    const readSource = deps.getUpdateSource || (() => 'github');
    const persistSource = deps.setUpdateSource || (() => {});
    const readReadyVersion = deps.getReadyVersion || (() => '');
    const persistReadyVersion = deps.setReadyVersion || (() => {});
    const getPendingUpdateDir = () => (typeof deps.pendingUpdateDir === 'function' ? deps.pendingUpdateDir() : deps.pendingUpdateDir || '');
    const fetchCnbReleases =
        deps.fetchCnbReleases ||
        (async () => {
            const url = cnbReleasesListUrl(CNB_SLUG);
            const res = await fetch(url, { headers: { Accept: 'application/json' } });
            if (!res.ok) {
                throw new Error(`HttpError: ${res.status} "method: GET url: ${url}"`);
            }
            return res.json();
        });

    let remote = 'idle';
    let local = 'none';
    let percent = 0;
    let availableVersion = '';
    let availableFiles = [];
    let readyVersion = '';
    let readyDmgPath = '';
    let activeFeedUrl = GITHUB_GENERIC_FEED_URL;
    let releaseNotes = '';
    let errorMessage = '';
    let checking = false;
    let cycle = 0;
    let localBeforeDownload = 'none';
    let readyVersionBeforeDownload = '';

    const storedReady = typeof readReadyVersion === 'function' ? String(readReadyVersion() || '') : '';
    const storedReadyIsNewer = Boolean(storedReady && compareVersions(storedReady, getVersion()) > 0);
    if (isMacDmgMode) {
        const cacheDir = getPendingUpdateDir();
        const keepVersion = storedReadyIsNewer ? storedReady : null;
        cleanupPendingUpdates(cacheDir, keepVersion);
        const existingDmg = keepVersion ? findReadyDmg(cacheDir, keepVersion) : null;
        if (existingDmg) {
            local = 'ready';
            readyVersion = keepVersion;
            readyDmgPath = existingDmg;
            percent = 100;
        } else if (storedReady) {
            persistReadyVersion('');
        }
    } else if (storedReadyIsNewer && Boolean(autoUpdater.installerPath)) {
        local = 'ready';
        readyVersion = storedReady;
        percent = 100;
    }

    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.allowPrerelease = false;

    function currentSource() {
        return normalizeUpdateSource(readSource());
    }

    async function applyFeed() {
        if (!isPackaged() || typeof autoUpdater.setFeedURL !== 'function') return;
        if (isLoopbackSmokeFeed(deps.smokeFeedUrl)) {
            activeFeedUrl = deps.smokeFeedUrl.replace(/\/+$/, '');
            autoUpdater.setFeedURL({ provider: 'generic', url: activeFeedUrl });
            return;
        }
        const source = currentSource();
        if (source === 'cnb') {
            const tag = pickLatestCnbReleaseTag(await fetchCnbReleases());
            if (!tag) {
                throw new Error('Cannot find channel "latest.yml" update info: CNB has no stable release');
            }
            activeFeedUrl = cnbGenericFeedUrlForTag(CNB_SLUG, tag);
            autoUpdater.setFeedURL({
                provider: 'generic',
                url: activeFeedUrl,
            });
            return;
        }
        activeFeedUrl = GITHUB_GENERIC_FEED_URL;
        autoUpdater.setFeedURL({
            provider: 'generic',
            url: GITHUB_GENERIC_FEED_URL,
        });
    }

    function snapshot() {
        return {
            packaged: isPackaged(),
            currentVersion: getVersion(),
            installMode: isMacDmgMode ? 'dmg' : 'native',
            remote,
            local,
            status: deriveStatus(remote, local),
            percent,
            availableVersion: availableVersion || undefined,
            readyVersion: readyVersion || undefined,
            releaseNotes: releaseNotes || undefined,
            errorMessage: errorMessage || undefined,
            updateSource: currentSource(),
            cycle,
        };
    }

    function emit() {
        send(EVENT, snapshot());
    }

    function rememberReady(version) {
        readyVersion = version || readyVersion;
        if (readyVersion && compareVersions(readyVersion, getVersion()) > 0) {
            local = 'ready';
            percent = 100;
            persistReadyVersion(readyVersion);
        }
    }

    autoUpdater.on('checking-for-update', () => {
        remote = 'checking';
        errorMessage = '';
        emit();
    });
    autoUpdater.on('update-available', (info) => {
        checking = false;
        remote = 'available';
        availableVersion = info && typeof info.version === 'string' ? info.version : '';
        availableFiles = info && Array.isArray(info.files) ? info.files : [];
        releaseNotes = stripNotes(info && info.releaseNotes);
        if (readyVersion && compareVersions(readyVersion, getVersion()) > 0) {
            local = 'ready';
            percent = 100;
        }
        emit();
    });
    autoUpdater.on('update-not-available', () => {
        checking = false;
        remote = 'current';
        percent = local === 'downloading' ? percent : local === 'ready' ? 100 : 0;
        availableVersion = '';
        availableFiles = [];
        releaseNotes = '';
        if (local !== 'downloading' && !(readyVersion && compareVersions(readyVersion, getVersion()) > 0)) {
            local = 'none';
            readyVersion = '';
            readyDmgPath = '';
        }
        emit();
    });
    autoUpdater.on('download-progress', (progress) => {
        local = 'downloading';
        const p = progress && typeof progress.percent === 'number' ? progress.percent : 0;
        percent = Math.max(0, Math.min(100, p));
        emit();
    });
    autoUpdater.on('update-downloaded', (info) => {
        checking = false;
        const version = info && typeof info.version === 'string' ? info.version : availableVersion;
        const notes = stripNotes(info && info.releaseNotes);
        if (notes) releaseNotes = notes;
        rememberReady(version);
        emit();
    });
    function restoreLocalAfterDownloadFailure() {
        if (localBeforeDownload === 'ready' && compareVersions(readyVersionBeforeDownload, getVersion()) > 0) {
            local = 'ready';
            readyVersion = readyVersionBeforeDownload;
            percent = 100;
        } else {
            local = 'none';
            percent = 0;
        }
    }

    autoUpdater.on('error', (err) => {
        checking = false;
        remote = 'error';
        errorMessage = err && err.message ? String(err.message) : 'update failed';
        if (local === 'downloading') {
            restoreLocalAfterDownloadFailure();
        }
        emit();
    });

    return {
        getState() {
            return snapshot();
        },
        async check() {
            if (!isPackaged()) {
                remote = 'idle';
                errorMessage = '';
                return snapshot();
            }
            if (checking || local === 'downloading') return snapshot();
            cycle += 1;
            checking = true;
            try {
                await applyFeed();
                await autoUpdater.checkForUpdates();
            } catch (err) {
                checking = false;
                if (remote !== 'error') {
                    remote = 'error';
                    errorMessage = err && err.message ? String(err.message) : 'update failed';
                    emit();
                }
            }
            return snapshot();
        },
        setUpdateSource(raw) {
            const next = normalizeUpdateSource(raw);
            if (local === 'downloading') {
                return { ...snapshot(), ok: false };
            }
            persistSource(next);
            if (remote === 'error') {
                remote = 'idle';
                errorMessage = '';
            }
            emit();
            return { ...snapshot(), ok: true };
        },
        async download() {
            if (!isPackaged() || local === 'downloading') return snapshot();
            if (!isMacDmgMode && typeof autoUpdater.downloadUpdate !== 'function') return snapshot();
            if (local === 'ready' && (!availableVersion || availableVersion === readyVersion)) {
                return snapshot();
            }
            if (remote !== 'available') return snapshot();
            localBeforeDownload = local;
            readyVersionBeforeDownload = readyVersion;
            checking = true;
            local = 'downloading';
            percent = 0;
            emit();
            try {
                if (isMacDmgMode) {
                    const useArm64 = typeof deps.isArm64 === 'boolean' ? deps.isArm64 : isArm64Machine({ platform });
                    const cacheDir = getPendingUpdateDir();
                    const destPath = await downloadMacDmgUpdate({
                        files: availableFiles,
                        version: availableVersion,
                        feedBaseUrl: activeFeedUrl,
                        cacheDir,
                        isArm64: useArm64,
                        fetchImpl: deps.fetchImpl,
                        onProgress: (p) => {
                            if (local !== 'downloading') return;
                            const nextPercent = p && typeof p.percent === 'number' ? p.percent : 0;
                            percent = Math.max(0, Math.min(100, nextPercent));
                            emit();
                        },
                    });
                    checking = false;
                    readyDmgPath = destPath;
                    rememberReady(availableVersion);
                    cleanupPendingUpdates(cacheDir, readyVersion);
                    emit();
                } else {
                    await autoUpdater.downloadUpdate();
                    if (local === 'downloading') {
                        rememberReady(availableVersion);
                        emit();
                    }
                }
            } catch (err) {
                checking = false;
                if (remote !== 'error') {
                    remote = 'error';
                    errorMessage = err && err.message ? String(err.message) : 'update failed';
                    restoreLocalAfterDownloadFailure();
                    emit();
                }
            }
            return snapshot();
        },
        async install() {
            if (!isPackaged() || local !== 'ready') return snapshot();
            try {
                if (isMacDmgMode) {
                    const cacheDir = getPendingUpdateDir();
                    const dmgPath = resolveReadyDmgPath(readyDmgPath, cacheDir, readyVersion);
                    if (!dmgPath) {
                        local = 'none';
                        readyVersion = '';
                        readyDmgPath = '';
                        percent = 0;
                        persistReadyVersion('');
                        throw new Error('Cannot open DMG installer: file missing');
                    }
                    await openDmgAndQuit({
                        dmgPath,
                        openPath: deps.openPath,
                        quit: deps.quitApp,
                        delayMs: deps.openQuitDelayMs,
                    });
                } else {
                    autoUpdater.quitAndInstall(false, true);
                }
            } catch (err) {
                checking = false;
                remote = 'error';
                errorMessage = err && err.message ? String(err.message) : 'update failed';
                emit();
            }
            return snapshot();
        },
    };
}

function registerAppUpdateIpc(ipcMain, updater) {
    ipcMain.handle('appUpdate:getState', () => updater.getState());
    ipcMain.handle('appUpdate:check', () => updater.check());
    ipcMain.handle('appUpdate:install', () => updater.install());
    ipcMain.handle('appUpdate:download', () => updater.download());
    ipcMain.handle('appUpdate:setUpdateSource', (_event, source) => updater.setUpdateSource(source));
}

module.exports = { EVENT, stripNotes, compareVersions, createAppUpdater, registerAppUpdateIpc };
