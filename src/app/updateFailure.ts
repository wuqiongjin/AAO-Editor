export type UpdateFailureKind =
  | 'network'
  | 'checksum'
  | 'missingPackage'
  | 'signature'
  | 'disk'
  | 'permission'
  | 'openInstaller'
  | 'install';

/** 网络 / HTTP 才提示换下载源；其余失败只说原因（ADR-0021 §2）。 */
export function classifyUpdateFailure(message: string | undefined): UpdateFailureKind {
  const m = String(message ?? '').toLowerCase();
  // 先判缺包与签名：MacUpdater 缺 zip 时会把含 `"sha512"` 键名的 files JSON 拼进报错，不能按裸 sha512 误判成校验失败。
  if (/zip file not provided|err_updater_zip_file_not_found|err_updater_no_files_provided|no files provided/.test(m)) {
    return 'missingPackage';
  }
  if (/code signature|not (?:been )?signed|did not pass validation|err_updater_invalid_signature|could not get code signature/.test(m)) {
    return 'signature';
  }
  if (/checksum|err_checksum_mismatch|err_updater_no_checksum/.test(m)) return 'checksum';
  if (/enospc|no space|disk full|edquot/.test(m)) return 'disk';
  if (/eacces|eperm|erofs|permission denied|access is denied/.test(m)) return 'permission';
  if (/cannot open dmg installer|openpath unavailable/.test(m)) return 'openInstaller';
  if (/filepath|can't quit and install|quitandinstall|please check update first|no such file|enoent/.test(m)) {
    return 'install';
  }
  return 'network';
}
