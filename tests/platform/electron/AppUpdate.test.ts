import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAppUpdater, registerAppUpdateIpc, stripNotes } from '@/electron/update/appUpdate.cjs';
import { APP_VERSION } from '@/src/app/appVersion';
import { readSource, readSources, readStripped } from '@/tests/support/source';

const tempDirs: string[] = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aao-app-update-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function fakeIpcMain() {
  const handlers = new Map<string, () => unknown>();
  return {
    handlers,
    ipcMain: {
      handle: (channel: string, listener: () => unknown) => {
        handlers.set(channel, listener);
      },
    },
  };
}

function fakeAutoUpdater() {
  const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
  return {
    autoDownload: false,
    autoInstallOnAppQuit: true,
    allowPrerelease: true,
    checkCalls: 0,
    downloadCalls: 0,
    installCalls: 0,
    installerPath: null as string | null,
    feedCalls: [] as unknown[],
    on(ev: string, fn: (...args: unknown[]) => void) {
      (handlers[ev] ??= []).push(fn);
    },
    emit(ev: string, ...args: unknown[]) {
      (handlers[ev] ?? []).forEach((fn) => fn(...args));
    },
    setFeedURL(opts: unknown) {
      this.feedCalls.push(opts);
    },
    async checkForUpdates() {
      this.checkCalls += 1;
      this.emit('checking-for-update');
    },
    async downloadUpdate() {
      this.downloadCalls += 1;
      this.installerPath = 'AAO-Editor-Setup.exe';
    },
    quitAndInstall() {
      this.installCalls += 1;
    },
  };
}

function packagedUpdater(
  updater: ReturnType<typeof fakeAutoUpdater>,
  extras: Record<string, unknown> = {},
) {
  return createAppUpdater({
    isPackaged: () => true,
    getVersion: () => '0.1.0',
    platform: 'win32',
    autoUpdater: updater,
    send: () => {},
    getUpdateSource: () => 'github',
    setUpdateSource: () => {},
    ...extras,
  });
}

describe('ADR-0021 · 主进程应用更新', () => {
  it('stripNotes 去掉 HTML', () => {
    expect(stripNotes('<p>hello</p>')).toBe('hello');
    expect(stripNotes([{ note: '<b>a</b>' }, { note: 'b' }])).toBe('a\n\nb');
  });

  it('未打包：check 不调 updater', async () => {
    const updater = fakeAutoUpdater();
    const sent: unknown[] = [];
    const api = createAppUpdater({
      isPackaged: () => false,
      getVersion: () => '0.1.0',
      autoUpdater: updater,
      send: (_ch: string, payload: unknown) => sent.push(payload),
    });
    const snap = await api.check();
    expect(updater.checkCalls).toBe(0);
    expect(snap.packaged).toBe(false);
    expect(snap.status).toBe('idle');
  });

  it('已打包：check 后 downloaded → ready；install 调 quitAndInstall', async () => {
    const updater = fakeAutoUpdater();
    const api = packagedUpdater(updater);
    await api.check();
    expect(updater.checkCalls).toBe(1);
    updater.emit('update-available', { version: '0.2.0', releaseNotes: 'notes' });
    expect(api.getState().status).toBe('available');
    expect(updater.downloadCalls).toBe(0);
    await api.download();
    expect(updater.downloadCalls).toBe(1);
    expect(api.getState().status).toBe('ready');
    expect(api.getState().availableVersion).toBe('0.2.0');
    api.install();
    expect(updater.installCalls).toBe(1);
    expect(updater.autoDownload).toBe(false);
    expect(updater.autoInstallOnAppQuit).toBe(false);
    expect(updater.allowPrerelease).toBe(false);
  });

  it('IPC 接线与 GitHub 源、版本号锁在一起', () => {
    const { handlers, ipcMain } = fakeIpcMain();
    const updater = fakeAutoUpdater();
    const api = createAppUpdater({
      isPackaged: () => true,
      getVersion: () => '0.1.0',
      autoUpdater: updater,
      send: () => {},
    });
    registerAppUpdateIpc(ipcMain, api);
    expect(handlers.has('appUpdate:getState')).toBe(true);
    expect(handlers.has('appUpdate:check')).toBe(true);
    expect(handlers.has('appUpdate:install')).toBe(true);

    const mainSrc = readSources(['electron/main.cjs'], true);
    expect(mainSrc).toMatch(/registerAppUpdateIpc/);
    expect(mainSrc).toMatch(/electron-updater/);

    const preload = readStripped('electron/preload.js');
    expect(preload).toMatch(/appUpdate:/);
    expect(preload).toMatch(/appUpdate:event/);
    expect(preload).toMatch(/setUpdateSource/);
    expect(preload).toMatch(/appUpdate:download/);

    const pkg = JSON.parse(readSource('package.json')) as {
      version: string;
      dependencies: Record<string, string>;
      build: { publish: { owner: string; repo: string; provider: string }; files: string[] };
    };
    expect(pkg.version).toBe(APP_VERSION);
    expect(pkg.dependencies['electron-updater']).toBeTruthy();
    expect(pkg.build.publish).toEqual({
      provider: 'github',
      owner: 'wuqiongjin',
      repo: 'AAO-Editor',
    });
    expect(pkg.build.files.some((f) => f.includes('electron-updater'))).toBe(true);

    const renderer = readStripped('src/app/appUpdate.ts');
    expect(renderer).not.toMatch(/from ['"]electron-updater['"]/);
    expect(handlers.has('appUpdate:setUpdateSource')).toBe(true);
    expect(handlers.has('appUpdate:download')).toBe(true);
  });

  it('CNB 先读公开 Release 列表再 setFeedURL 到真实 tag；GitHub 走 generic 不打 api.github.com', async () => {
    const updater = fakeAutoUpdater();
    let source: 'github' | 'cnb' = 'cnb';
    const api = packagedUpdater(updater, {
      getUpdateSource: () => source,
      setUpdateSource: (next: 'github' | 'cnb') => {
        source = next;
      },
      fetchCnbReleases: async () => [
        {
          tag_name: 'v0.1.0',
          draft: false,
          prerelease: false,
          is_latest: false,
          published_at: '2026-10-22T02:02:16Z',
        },
      ],
    });
    await api.check();
    expect(updater.feedCalls[0]).toEqual({
      provider: 'generic',
      url: 'https://cnb.cool/AsterPicker/AAO-Editor/-/releases/download/v0.1.0',
    });
    updater.emit('update-not-available');
    const switched = api.setUpdateSource('github');
    expect(switched.updateSource).toBe('github');
    await api.check();
    expect(updater.feedCalls.at(-1)).toEqual({
      provider: 'generic',
      url: 'https://github.com/wuqiongjin/AAO-Editor/releases/latest/download',
    });
  });

  it('未打包不调 updater、不 setFeedURL', async () => {
    const updater = fakeAutoUpdater();
    const api = createAppUpdater({
      isPackaged: () => false,
      getVersion: () => '0.1.0',
      autoUpdater: updater,
      send: () => {},
      getUpdateSource: () => 'cnb',
      setUpdateSource: () => {},
    });
    await api.check();
    expect(updater.checkCalls).toBe(0);
    expect(updater.feedCalls).toEqual([]);
  });

  it('下载中改源被拒；ready 时可改源且仍能 install', async () => {
    const updater = fakeAutoUpdater();
    let stored: 'github' | 'cnb' = 'github';
    const api = packagedUpdater(updater, {
      getUpdateSource: () => stored,
      setUpdateSource: (next: 'github' | 'cnb') => {
        stored = next;
      },
    });
    await api.check();
    updater.emit('update-available', { version: '0.2.0' });
    expect(api.getState().status).toBe('available');
    let finishDownload: () => void = () => {};
    updater.downloadUpdate = async () => {
      updater.downloadCalls += 1;
      await new Promise<void>((resolve) => {
        finishDownload = resolve;
      });
      updater.installerPath = 'AAO-Editor-Setup.exe';
    };
    const downloading = api.download();
    expect(api.getState().status).toBe('downloading');
    const denied = api.setUpdateSource('cnb');
    expect(denied.ok).toBe(false);
    expect(stored).toBe('github');
    expect(denied.updateSource).toBe('github');
    updater.emit('update-downloaded', { version: '0.2.0' });
    finishDownload();
    await downloading;
    expect(api.getState().status).toBe('ready');
    const allowed = api.setUpdateSource('cnb');
    expect(allowed.ok).toBe(true);
    expect(stored).toBe('cnb');
    expect(api.getState().status).toBe('ready');
    api.install();
    expect(updater.installCalls).toBe(1);
  });

  it('失败后改源只记账、不立刻检查，清掉 error 以免再 toast', async () => {
    const updater = fakeAutoUpdater();
    let stored: 'github' | 'cnb' = 'github';
    const api = packagedUpdater(updater, {
      getUpdateSource: () => stored,
      setUpdateSource: (next: 'github' | 'cnb') => {
        stored = next;
      },
    });
    await api.check();
    updater.emit('error', new Error('net::ERR_FAILED'));
    expect(api.getState().status).toBe('error');
    const checks = updater.checkCalls;
    const switched = api.setUpdateSource('cnb');
    expect(switched.ok).toBe(true);
    expect(switched.updateSource).toBe('cnb');
    expect(switched.status).toBe('idle');
    expect(switched.errorMessage).toBeFalsy();
    expect(updater.checkCalls).toBe(checks);
  });

  it('下完后再检查：本地仍 ready，不退回 available', async () => {
    const updater = fakeAutoUpdater();
    const api = packagedUpdater(updater);
    await api.check();
    updater.emit('update-available', { version: '0.2.0' });
    await api.download();
    expect(api.getState().local).toBe('ready');
    expect(api.getState().readyVersion).toBe('0.2.0');
    await api.check();
    expect(api.getState().local).toBe('ready');
    updater.emit('update-available', { version: '0.2.0' });
    expect(api.getState().local).toBe('ready');
    expect(api.getState().remote).toBe('available');
    expect(api.getState().status).toBe('ready');
  });

  it('已下旧包、源上又有更新版：ready 仍是旧版，不把新版标成就绪', async () => {
    const updater = fakeAutoUpdater();
    const api = packagedUpdater(updater);
    await api.check();
    updater.emit('update-available', { version: '0.2.0' });
    await api.download();
    expect(api.getState().readyVersion).toBe('0.2.0');
    await api.check();
    updater.emit('update-available', { version: '0.3.0' });
    expect(api.getState().local).toBe('ready');
    expect(api.getState().readyVersion).toBe('0.2.0');
    expect(api.getState().availableVersion).toBe('0.3.0');
  });

  it('只检查到新版本：即使本机记过该版本也不算 ready', async () => {
    const updater = fakeAutoUpdater();
    const api = packagedUpdater(updater, { getReadyVersion: () => '0.2.0' });
    expect(api.getState().local).toBe('none');
    await api.check();
    updater.emit('update-available', { version: '0.2.0' });
    expect(api.getState().local).toBe('none');
    expect(api.getState().remote).toBe('available');
    expect(api.getState().status).toBe('available');
    expect(updater.downloadCalls).toBe(0);
  });

  it('记下的版本不比当前新：不当成可装', () => {
    const updater = fakeAutoUpdater();
    const api = packagedUpdater(updater, { getReadyVersion: () => '0.1.0' });
    expect(api.getState().local).toBe('none');
  });

  it('macOS（darwin）：不调 Squirrel downloadUpdate/quitAndInstall，改下 DMG 并校验 sha512 后 openPath+退出', async () => {
    const cacheDir = makeTempDir();
    const oldDmg = path.join(cacheDir, 'AAO-Editor-0.0.9-arm64.dmg');
    fs.writeFileSync(oldDmg, 'stale');
    const dmgBytes = Buffer.from('real-mac-dmg-payload');
    const sha512 = crypto.createHash('sha512').update(dmgBytes).digest('base64');

    const updater = fakeAutoUpdater();
    let persistedReady = '';
    const openPath = vi.fn(async () => '');
    const quitApp = vi.fn();

    const api = packagedUpdater(updater, {
      platform: 'darwin',
      isArm64: true,
      pendingUpdateDir: () => cacheDir,
      openPath,
      quitApp,
      openQuitDelayMs: 0,
      setReadyVersion: (v: string) => { persistedReady = v; },
      fetchImpl: async (url: string) => {
        expect(url).toBe('https://github.com/wuqiongjin/AAO-Editor/releases/latest/download/AAO-Editor-0.2.3-arm64.dmg');
        return new Response(dmgBytes, {
          status: 200,
          headers: { 'content-length': String(dmgBytes.length) },
        });
      },
    });

    expect(fs.existsSync(oldDmg)).toBe(false);
    expect(api.getState().installMode).toBe('dmg');

    await api.check();
    updater.emit('update-available', {
      version: '0.2.3',
      files: [
        { url: 'AAO-Editor-0.2.3.dmg', sha512: 'x64-sha', size: 123 },
        { url: 'AAO-Editor-0.2.3-arm64.dmg', sha512, size: dmgBytes.length },
      ],
    });
    await api.download();

    expect(updater.downloadCalls).toBe(0);
    expect(api.getState().local).toBe('ready');
    expect(api.getState().readyVersion).toBe('0.2.3');
    expect(persistedReady).toBe('0.2.3');
    const savedDmg = path.join(cacheDir, 'AAO-Editor-0.2.3-arm64.dmg');
    expect(fs.existsSync(savedDmg)).toBe(true);

    // 模拟重启恢复：只要缓存文件还在即恢复 ready；若文件被删则回退 none
    const restored = packagedUpdater(fakeAutoUpdater(), {
      platform: 'darwin',
      pendingUpdateDir: () => cacheDir,
      getReadyVersion: () => '0.2.3',
    });
    expect(restored.getState().local).toBe('ready');
    expect(restored.getState().readyVersion).toBe('0.2.3');

    await api.install();
    expect(updater.installCalls).toBe(0);
    expect(openPath).toHaveBeenCalledWith(savedDmg);
    expect(quitApp).toHaveBeenCalledTimes(1);

    fs.rmSync(savedDmg);
    let clearedReady = '0.2.3';
    const missingFile = packagedUpdater(fakeAutoUpdater(), {
      platform: 'darwin',
      pendingUpdateDir: () => cacheDir,
      getReadyVersion: () => '0.2.3',
      setReadyVersion: (v: string) => { clearedReady = v; },
    });
    expect(missingFile.getState().local).toBe('none');
    expect(clearedReady).toBe('');

    // 会话内已 ready 后若磁盘 DMG 被删，再点 install 应重置 ready 并报 openInstaller 错（不提重启）
    const openOnMissing = vi.fn(async () => '');
    const quitOnMissing = vi.fn();
    let clearedInSession = '0.2.3';
    const updaterForSession = fakeAutoUpdater();
    const sessionMissingApi = packagedUpdater(updaterForSession, {
      platform: 'darwin',
      isArm64: true,
      pendingUpdateDir: () => cacheDir,
      openPath: openOnMissing,
      quitApp: quitOnMissing,
      setReadyVersion: (v: string) => { clearedInSession = v; },
      fetchImpl: async () => new Response(dmgBytes, {
        status: 200,
        headers: { 'content-length': String(dmgBytes.length) },
      }),
    });
    await sessionMissingApi.check();
    updaterForSession.emit('update-available', {
      version: '0.2.3',
      files: [{ url: 'AAO-Editor-0.2.3-arm64.dmg', sha512, size: dmgBytes.length }],
    });
    await sessionMissingApi.download();
    fs.rmSync(savedDmg);
    await sessionMissingApi.install();
    expect(openOnMissing).not.toHaveBeenCalled();
    expect(quitOnMissing).not.toHaveBeenCalled();
    expect(sessionMissingApi.getState().local).toBe('none');
    expect(sessionMissingApi.getState().status).toBe('error');
    expect(sessionMissingApi.getState().errorMessage).toMatch(/Cannot open DMG installer/i);
    expect(clearedInSession).toBe('');
  });

  it('loopback smokeFeedUrl 允许覆盖 feed；非 loopback 地址被忽略', async () => {
    const updater1 = fakeAutoUpdater();
    const smokeApi = packagedUpdater(updater1, { smokeFeedUrl: 'http://127.0.0.1:45678' });
    await smokeApi.check();
    expect(updater1.feedCalls[0]).toEqual({ provider: 'generic', url: 'http://127.0.0.1:45678' });

    const updater2 = fakeAutoUpdater();
    const evilApi = packagedUpdater(updater2, { smokeFeedUrl: 'https://evil.example.com/feed' });
    await evilApi.check();
    expect(updater2.feedCalls[0]).toEqual({
      provider: 'generic',
      url: 'https://github.com/wuqiongjin/AAO-Editor/releases/latest/download',
    });
  });
});
