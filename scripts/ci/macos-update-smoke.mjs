#!/usr/bin/env node
// macOS 无商业签名 DMG 更新冒烟（release-pipeline 20）：
//   1. 起本地 127.0.0.1 HTTP feed（latest-mac.yml 标 99.0.0 + 刚构建的真实 .dmg）；
//   2. 启动已打包的 AAO Editor.app（--remote-debugging-port + 独立 --user-data-dir）；
//   3. 经 Playwright CDP 驱动 UI：发现新版本 → 下载（校验 Base64 sha512、无 quarantine）→ 点「打开安装包并退出」；
//   4. 等应用进程退出后校验 hdiutil info 已挂载该 DMG，并用 screencapture 截取桌面 DMG 窗口供 Artifact 查看。
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { chromium } from 'playwright';

const ROOT = process.cwd();
const RELEASE_DIR = path.join(ROOT, 'release');
const SHOT_DIR = process.env.AAO_SMOKE_SHOT_DIR || path.join(os.tmpdir(), 'aao-macos-update-smoke-shots');
const CDP_PORT = Number(process.env.AAO_SMOKE_CDP_PORT || 19222);

function fail(msg) {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}

function findBuiltAppAndDmg() {
  if (!fs.existsSync(RELEASE_DIR)) fail(`找不到 release 目录：${RELEASE_DIR}`);
  const files = fs.readdirSync(RELEASE_DIR);
  const dmgName =
    files.find((f) => f.endsWith('-arm64.dmg')) ||
    files.find((f) => f.endsWith('.dmg'));
  if (!dmgName) fail(`release/ 下没有 .dmg 文件：${files.join(', ')}`);

  const appCandidates = [
    path.join(RELEASE_DIR, 'mac-arm64', 'AAO Editor.app', 'Contents', 'MacOS', 'AAO Editor'),
    path.join(RELEASE_DIR, 'mac', 'AAO Editor.app', 'Contents', 'MacOS', 'AAO Editor'),
  ];
  const appBin = appCandidates.find((p) => fs.existsSync(p));
  if (!appBin) fail(`找不到已打包 AAO Editor 二进制：${appCandidates.join(' | ')}`);
  return { dmgPath: path.join(RELEASE_DIR, dmgName), dmgName, appBin };
}

function sha512Base64(filePath) {
  return crypto.createHash('sha512').update(fs.readFileSync(filePath)).digest('base64');
}

function takeDesktopShot(name) {
  const out = path.join(SHOT_DIR, name);
  try {
    execFileSync('screencapture', ['-x', out]);
    console.log(`==> screenshot saved: ${out}`);
  } catch (err) {
    console.warn(`screencapture failed (${name}): ${err.message}`);
  }
}

function detachSmokeDmg(dmgName) {
  try {
    const info = execFileSync('hdiutil', ['info', '-plist'], { encoding: 'utf8' });
    if (!info.includes(dmgName) && !info.includes('AAO Editor')) return;
    const raw = execFileSync('hdiutil', ['info'], { encoding: 'utf8' });
    const lines = raw.split('\n');
    let lastImagePath = '';
    for (const line of lines) {
      if (line.startsWith('image-path')) {
        lastImagePath = line;
      } else if (line.startsWith('/dev/disk') && lastImagePath.includes(dmgName)) {
        const dev = line.split(/\s+/)[0];
        if (dev) {
          console.log(`==> detaching ${dev}`);
          execFileSync('hdiutil', ['detach', dev, '-force']);
        }
      }
    }
  } catch (err) {
    console.warn(`hdiutil cleanup warning: ${err.message}`);
  }
}

async function waitForCdp(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`CDP port ${port} did not open within ${timeoutMs}ms`);
}

async function waitForExit(pid, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 250));
    } catch {
      return true;
    }
  }
  return false;
}

async function main() {
  if (process.platform !== 'darwin') {
    fail('macos-update-smoke 只能在 macOS 上运行');
  }
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const { dmgPath, dmgName, appBin } = findBuiltAppAndDmg();
  const dmgSize = fs.statSync(dmgPath).size;
  const dmgSha = sha512Base64(dmgPath);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aao-update-smoke-ud-'));

  const yml = [
    'version: 99.0.0',
    'files:',
    `  - url: ${dmgName}`,
    `    sha512: ${dmgSha}`,
    `    size: ${dmgSize}`,
    `path: ${dmgName}`,
    `sha512: ${dmgSha}`,
    "releaseNotes: 'macOS DMG smoke test release'",
    "releaseDate: '2026-12-09T00:00:00.000Z'",
    '',
  ].join('\n');

  const server = http.createServer((req, res) => {
    const rawPath = (req.url || '/').split('?')[0];
    let reqPath = rawPath;
    try {
      reqPath = decodeURIComponent(rawPath);
    } catch {
      /* keep rawPath */
    }
    console.log(`[mock-feed] ${req.method} ${reqPath}`);
    if (reqPath === '/latest-mac.yml') {
      res.writeHead(200, { 'content-type': 'text/yaml; charset=utf-8', 'content-length': Buffer.byteLength(yml) });
      res.end(yml);
      return;
    }
    if (reqPath === `/${dmgName}`) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': dmgSize });
      fs.createReadStream(dmgPath).pipe(res);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const feedUrl = `http://127.0.0.1:${addr.port}`;
  console.log(`==> mock feed listening at ${feedUrl}, dmg=${dmgName} (${dmgSize} bytes)`);

  let child = null;
  let browser = null;
  try {
    const logPath = path.join(SHOT_DIR, 'app.log');
    const logFd = fs.openSync(logPath, 'w');
    child = spawn(appBin, [`--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${userDataDir}`], {
      env: { ...process.env, AAO_SMOKE_UPDATE_FEED: feedUrl },
      stdio: ['ignore', logFd, logFd],
    });
    console.log(`==> launched packaged app pid=${child.pid}`);

    await waitForCdp(CDP_PORT);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
    const context = browser.contexts()[0];
    const page = context.pages()[0] || await context.waitForEvent('page');
    await page.waitForLoadState('domcontentloaded');

    // 启动自动检查会弹出「发现新版本 / Update available」
    const offerHeading = page.getByRole('heading', { name: /发现新版本|Update available/i });
    await offerHeading.waitFor({ timeout: 20000 });
    await page.screenshot({ path: path.join(SHOT_DIR, '01-offer-dialog.png') });
    takeDesktopShot('01-offer-desktop.png');

    await page.getByRole('button', { name: /^(下载|Download)$/i }).click();

    // 等待下载并校验 sha512 完成，弹出「安装新版本 / Install update」
    const readyBtn = page.getByRole('button', { name: /打开安装包并退出|Open Installer & Quit/i });
    try {
      await readyBtn.waitFor({ timeout: 60000 });
    } catch (err) {
      await page.screenshot({ path: path.join(SHOT_DIR, '02-ready-timeout.png') }).catch(() => {});
      takeDesktopShot('02-ready-timeout-desktop.png');
      if (fs.existsSync(logPath)) {
        console.error('--- app.log ---\n' + fs.readFileSync(logPath, 'utf8'));
      }
      throw err;
    }
    await page.screenshot({ path: path.join(SHOT_DIR, '02-ready-dialog.png') });
    takeDesktopShot('02-ready-desktop.png');

    // 校验本地缓存文件存在且没有被贴上 com.apple.quarantine
    const pendingDir = path.join(userDataDir, 'pending-update');
    const downloadedFiles = fs.existsSync(pendingDir) ? fs.readdirSync(pendingDir) : [];
    const savedDmg = downloadedFiles.find((f) => f.endsWith('.dmg'));
    if (!savedDmg) fail(`pending-update 下找不到已下载的 .dmg：${downloadedFiles.join(', ')}`);
    const savedDmgPath = path.join(pendingDir, savedDmg);
    if (sha512Base64(savedDmgPath) !== dmgSha) fail('缓存 .dmg 的 sha512 与服务端不一致');
    try {
      const q = execFileSync('xattr', ['-p', 'com.apple.quarantine', savedDmgPath], { encoding: 'utf8' });
      fail(`应用内下载的 .dmg 意外带有 quarantine 属性：${q}`);
    } catch {
      console.log('==> verified downloaded .dmg has no com.apple.quarantine');
    }

    // 点「打开安装包并退出」，断开 CDP 让应用干净退出，再等 DMG 挂载并截屏
    await readyBtn.click();
    await browser.close().catch(() => {});
    browser = null;

    const exited = await waitForExit(child.pid, 15000);
    if (!exited) fail(`点打开安装包并退出后进程仍在运行 (pid=${child.pid})`);
    console.log('==> packaged app exited cleanly after opening DMG');

    await new Promise((r) => setTimeout(r, 4000));
    const hdiutilOut = execFileSync('hdiutil', ['info'], { encoding: 'utf8' });
    if (!hdiutilOut.includes(savedDmg)) {
      fail(`hdiutil info 中未见到已挂载的 ${savedDmg}:\n${hdiutilOut}`);
    }
    console.log(`==> verified ${savedDmg} is mounted in macOS`);
    takeDesktopShot('03-dmg-mounted-desktop.png');
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (child && child.pid) {
      try { process.kill(child.pid, 'SIGKILL'); } catch { /* already exited */ }
    }
    detachSmokeDmg(dmgName);
    server.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
