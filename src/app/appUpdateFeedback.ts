import { t } from '../i18n';
import { showToast } from '../ui/Toast';
import { classifyUpdateFailure, type UpdateFailureKind } from './updateFailure';
import type { AppUpdateState, UpdateSource } from './appUpdate';

export function otherUpdateSourceName(source: UpdateSource | undefined): string {
  return source === 'cnb' ? t('update.source.github') : t('update.source.cnb');
}

export function installUpdateActionLabel(state: Pick<AppUpdateState, 'installMode'>): string {
  return t(state.installMode === 'dmg' ? 'update.openInstallerAndQuit' : 'update.restart');
}

const STATIC_ERROR_KEYS = {
  checksum: 'update.status.error.checksum',
  missingPackage: 'update.status.error.missingPackage',
  signature: 'update.status.error.signature',
  disk: 'update.status.error.disk',
  permission: 'update.status.error.permission',
  openInstaller: 'update.status.error.openInstaller',
  install: 'update.status.error.install',
} as const satisfies Record<Exclude<UpdateFailureKind, 'network'>, string>;

export function updateErrorToastMessage(state: AppUpdateState): string {
  const kind = classifyUpdateFailure(state.errorMessage);
  if (kind === 'network') {
    return t('update.status.error.network', { other: otherUpdateSourceName(state.updateSource) });
  }
  return t(STATIC_ERROR_KEYS[kind]);
}

export function toastAppUpdateResult(state: AppUpdateState, opts?: { silent?: boolean }): void {
  if (state.remote === 'error' || state.status === 'error') {
    showToast(updateErrorToastMessage(state), 'danger');
    return;
  }
  if (!opts?.silent && (state.remote === 'current' || state.status === 'current')) {
    showToast(t('update.status.current'), 'success');
  }
}
