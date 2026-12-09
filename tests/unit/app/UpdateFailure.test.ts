import { describe, expect, it } from 'vitest';
import { classifyUpdateFailure } from '@/src/app/updateFailure';

describe('ADR-0021 · 更新失败分类', () => {
  it('网络 / HTTP 算 network', () => {
    expect(classifyUpdateFailure('net::ERR_CONNECTION_TIMED_OUT')).toBe('network');
    expect(classifyUpdateFailure('HttpError: 404 Not Found')).toBe('network');
    expect(classifyUpdateFailure('getaddrinfo ENOTFOUND github.com')).toBe('network');
    expect(classifyUpdateFailure('')).toBe('network');
  });

  it('校验、磁盘、权限不算 network', () => {
    expect(classifyUpdateFailure('sha512 checksum mismatch')).toBe('checksum');
    expect(classifyUpdateFailure('checksum mismatch: expected abc, got def')).toBe('checksum');
    expect(classifyUpdateFailure('ERR_CHECKSUM_MISMATCH')).toBe('checksum');
    expect(classifyUpdateFailure('blockmap checksum mismatch')).toBe('checksum');
    expect(classifyUpdateFailure('ENOSPC: no space left on device')).toBe('disk');
    expect(classifyUpdateFailure('EACCES: permission denied')).toBe('permission');
  });

  it('MacUpdater 缺 zip 包（含 sha512 元数据字段）判为 missingPackage，不误判 checksum', () => {
    expect(classifyUpdateFailure(
      'ZIP file not provided: [{"url":"https://example.com/AAO-Editor-0.2.3-arm64.dmg","info":{"url":"AAO-Editor-0.2.3-arm64.dmg","sha512":"abc==","size":118805805}}]',
    )).toBe('missingPackage');
    expect(classifyUpdateFailure('ERR_UPDATER_ZIP_FILE_NOT_FOUND')).toBe('missingPackage');
    expect(classifyUpdateFailure('No files provided')).toBe('missingPackage');
  });

  it('签名缺失或校验未通过判为 signature，不误判为安装包不完整', () => {
    expect(classifyUpdateFailure('Could not get code signature for running application')).toBe('signature');
    expect(classifyUpdateFailure('New version 0.2.3 is not signed by the application owner')).toBe('signature');
    expect(classifyUpdateFailure('Code signature at URL did not pass validation')).toBe('signature');
  });

  it('装不上或打不开安装包不算 network，不提示换源', () => {
    expect(classifyUpdateFailure("No update filepath provided, can't quit and install")).toBe('install');
    expect(classifyUpdateFailure('Please check update first')).toBe('install');
    expect(classifyUpdateFailure('Cannot open DMG installer: failed to mount')).toBe('openInstaller');
  });
});
