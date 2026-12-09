import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupPendingUpdates,
  dmgFileNameForVersion,
  downloadAndVerifyDmg,
  findReadyDmg,
  isArm64Machine,
  openDmgAndQuit,
  pickMacDmgFile,
  resolveFeedAssetUrl,
} from '@/electron/update/macDmgUpdate.cjs';

const tempDirs: string[] = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aao-mac-dmg-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('release-pipeline 20 · macOS DMG 更新模块', () => {
  it('pickMacDmgFile 从 files 数组按架构筛选 .dmg，忽略 .zip/.blockmap', () => {
    const files = [
      { url: 'AAO-Editor-0.2.3-mac.zip', sha512: 'zip1', size: 10 },
      { url: 'AAO-Editor-0.2.3-arm64-mac.zip', sha512: 'zip2', size: 10 },
      { url: 'AAO-Editor-0.2.3.dmg', sha512: 'dmg-x64', size: 100 },
      { url: 'AAO-Editor-0.2.3-arm64.dmg', sha512: 'dmg-arm64', size: 90 },
      { url: 'AAO-Editor-0.2.3-arm64.dmg.blockmap', sha512: 'bm', size: 5 },
    ];
    expect(pickMacDmgFile(files, { isArm64: true })?.url).toBe('AAO-Editor-0.2.3-arm64.dmg');
    expect(pickMacDmgFile(files, { isArm64: false })?.url).toBe('AAO-Editor-0.2.3.dmg');
    expect(pickMacDmgFile([{ url: 'AAO-Editor-0.2.3.zip', sha512: 'x' }], { isArm64: true })).toBeNull();
    // 只看文件名不看路径前缀：目录名含 arm64 的 x64 包不应误判成 arm64
    expect(pickMacDmgFile([
      { url: 'https://example.com/arm64-build/AAO-Editor-0.2.3.dmg', sha512: 'x64' },
    ], { isArm64: false })?.sha512).toBe('x64');
  });

  it('isArm64Machine 识别原生 arm64 与 Rosetta2 转译', () => {
    expect(isArm64Machine({ arch: 'arm64', platform: 'darwin' })).toBe(true);
    expect(isArm64Machine({
      arch: 'x64',
      platform: 'darwin',
      execFileSync: () => 'sysctl.proc_translated: 1\n',
    })).toBe(true);
    expect(isArm64Machine({
      arch: 'x64',
      platform: 'darwin',
      execFileSync: () => 'sysctl.proc_translated: 0\n',
    })).toBe(false);
    expect(isArm64Machine({
      arch: 'x64',
      platform: 'darwin',
      execFileSync: () => { throw new Error('no sysctl'); },
    })).toBe(false);
  });

  it('resolveFeedAssetUrl 兼容 GitHub 相对文件名与 CNB 完整 URL', () => {
    expect(
      resolveFeedAssetUrl('AAO-Editor-0.2.3-arm64.dmg', 'https://github.com/wuqiongjin/AAO-Editor/releases/latest/download'),
    ).toBe('https://github.com/wuqiongjin/AAO-Editor/releases/latest/download/AAO-Editor-0.2.3-arm64.dmg');
    expect(
      resolveFeedAssetUrl(
        'https://cnb.cool/AsterPicker/AAO-Editor/-/releases/download/v0.2.3/AAO-Editor-0.2.3-arm64.dmg',
        'https://cnb.cool/AsterPicker/AAO-Editor/-/releases/download/v0.2.3',
      ),
    ).toBe('https://cnb.cool/AsterPicker/AAO-Editor/-/releases/download/v0.2.3/AAO-Editor-0.2.3-arm64.dmg');
    expect(dmgFileNameForVersion('0.2.3', 'http://127.0.0.1:49241/AAO%20Editor-0.2.3-arm64.dmg')).toBe(
      'AAOEditor-0.2.3-arm64.dmg',
    );
  });

  it('downloadAndVerifyDmg 流式下载并按 Base64 sha512 校验落盘，命中缓存不重复请求', async () => {
    const dir = makeTempDir();
    const payload = Buffer.from('fake-dmg-binary-contents-12345');
    const sha512 = crypto.createHash('sha512').update(payload).digest('base64');
    const destPath = path.join(dir, 'AAO-Editor-0.2.4-arm64.dmg');
    const percents: number[] = [];
    let fetchCount = 0;

    const fetchImpl = async () => {
      fetchCount += 1;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(payload.subarray(0, 10));
          controller.enqueue(payload.subarray(10));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-length': String(payload.length) },
      });
    };

    await downloadAndVerifyDmg({
      url: 'https://example.com/AAO-Editor-0.2.4-arm64.dmg',
      expectedSha512: sha512,
      expectedSize: payload.length,
      destPath,
      fetchImpl,
      onProgress: (p) => percents.push(p.percent),
    });

    expect(fetchCount).toBe(1);
    expect(fs.existsSync(destPath)).toBe(true);
    expect(fs.existsSync(`${destPath}.part`)).toBe(false);
    expect(percents.at(-1)).toBe(100);

    // 同一包已有合法缓存时不再发网请求
    await downloadAndVerifyDmg({
      url: 'https://example.com/AAO-Editor-0.2.4-arm64.dmg',
      expectedSha512: sha512,
      expectedSize: payload.length,
      destPath,
      fetchImpl,
    });
    expect(fetchCount).toBe(1);
  });

  it('downloadAndVerifyDmg 校验失败时删除 .part 残留并抛出 checksum 错误', async () => {
    const dir = makeTempDir();
    const payload = Buffer.from('corrupted-dmg-bytes');
    const destPath = path.join(dir, 'AAO-Editor-0.2.4-arm64.dmg');

    await expect(
      downloadAndVerifyDmg({
        url: 'https://example.com/AAO-Editor-0.2.4-arm64.dmg',
        expectedSha512: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
        expectedSize: payload.length,
        destPath,
        fetchImpl: async () => new Response(payload, { status: 200 }),
      }),
    ).rejects.toThrow(/sha512 checksum mismatch/i);

    expect(fs.existsSync(destPath)).toBe(false);
    expect(fs.existsSync(`${destPath}.part`)).toBe(false);
  });

  it('cleanupPendingUpdates 清掉 .part 与过期版本，只保留当前可安装版', () => {
    const dir = makeTempDir();
    const oldDmg = path.join(dir, 'AAO-Editor-0.2.2-arm64.dmg');
    const keepDmg = path.join(dir, 'AAO-Editor-0.2.4-arm64.dmg');
    const tempPart = path.join(dir, 'AAO-Editor-0.2.4-arm64.dmg.part');
    fs.writeFileSync(oldDmg, 'old');
    fs.writeFileSync(keepDmg, 'new');
    fs.writeFileSync(tempPart, 'part');

    cleanupPendingUpdates(dir, '0.2.4');
    expect(fs.existsSync(oldDmg)).toBe(false);
    expect(fs.existsSync(tempPart)).toBe(false);
    expect(fs.existsSync(keepDmg)).toBe(true);
    expect(findReadyDmg(dir, '0.2.4')).toBe(keepDmg);

    cleanupPendingUpdates(dir, null);
    expect(fs.existsSync(keepDmg)).toBe(false);
    expect(findReadyDmg(dir, '0.2.4')).toBeNull();

    // 匹配版本号的 0 字节无效 .dmg 也应被清理
    const zeroDmg = path.join(dir, 'AAO-Editor-0.2.4-arm64.dmg');
    fs.writeFileSync(zeroDmg, '');
    cleanupPendingUpdates(dir, '0.2.4');
    expect(fs.existsSync(zeroDmg)).toBe(false);
  });

  it('openDmgAndQuit 先 openPath 再延迟退出；openPath 报错时不退出并抛错', async () => {
    vi.useFakeTimers();
    const dir = makeTempDir();
    const dmgPath = path.join(dir, 'AAO-Editor-0.2.4-arm64.dmg');
    fs.writeFileSync(dmgPath, 'dmg');

    const quit = vi.fn();
    const openPath = vi.fn(async () => '');
    const run = openDmgAndQuit({ dmgPath, openPath, quit, delayMs: 400 });
    await vi.advanceTimersByTimeAsync(400);
    await run;

    expect(openPath).toHaveBeenCalledWith(dmgPath);
    expect(quit).toHaveBeenCalledTimes(1);

    const failQuit = vi.fn();
    await expect(
      openDmgAndQuit({
        dmgPath,
        openPath: async () => 'Failed to mount disk image',
        quit: failQuit,
        delayMs: 400,
      }),
    ).rejects.toThrow(/Cannot open DMG installer/i);
    expect(failQuit).not.toHaveBeenCalled();

    vi.useRealTimers();
  });
});
