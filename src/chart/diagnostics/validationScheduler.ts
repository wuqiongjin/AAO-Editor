/**
 * 两段提交非对称静默防抖调度器（issue 296 §4）：
 * - 输入变更零同步 parse，仅 O(1) 排入 200ms 短防抖；
 * - 200ms 到点执行一次计算：
 *   - 合法 / 错误修复转绿 / 错误数下降 / 仅 warning 变动 → 立即提交 UI（200ms 即时正反馈）；
 *   - 仍有 error（新引入 error 或错误数未减，仍在输入修正期间）→ 暂不翻红（保持温和 pending 态），
 *     把已算好的结果挂 +600ms（合计 800ms）延迟提交；期间继续打字则直接撤掉，零二次计算；
 * - 点击「应用」时 `flushNow` 取消待跑/待提交定时器并同步结算。
 */
import type { TaskTimers } from '../editing/DebouncedTask';

export const SHORT_VALIDATE_DEBOUNCE_MS = 200;
export const ERROR_HOLD_EXTRA_MS = 600;

const defaultTimers: TaskTimers = {
  set: (task, delayMs) => setTimeout(task, delayMs),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface ValidationSchedulerOptions<T extends { errorCount: number }> {
  onPendingChange: (pending: boolean) => void;
  onCommit: (result: T) => void;
  initialErrorCount?: number;
  timers?: TaskTimers;
  shortDelayMs?: number;
  holdExtraMs?: number;
}

export interface ValidationScheduler<T extends { errorCount: number }> {
  schedule(run: () => T): void;
  flushNow(run: () => T): T;
  resetBaseline(errorCount?: number): void;
  cancel(): void;
}

export function createValidationScheduler<T extends { errorCount: number }>({
  onPendingChange,
  onCommit,
  initialErrorCount = 0,
  timers = defaultTimers,
  shortDelayMs = SHORT_VALIDATE_DEBOUNCE_MS,
  holdExtraMs = ERROR_HOLD_EXTRA_MS,
}: ValidationSchedulerOptions<T>): ValidationScheduler<T> {
  let shortHandle: unknown = null;
  let commitHandle: unknown = null;
  let lastCommittedErrors = initialErrorCount;
  let isPending = false;

  const clearTimers = () => {
    if (shortHandle !== null) {
      timers.clear(shortHandle);
      shortHandle = null;
    }
    if (commitHandle !== null) {
      timers.clear(commitHandle);
      commitHandle = null;
    }
  };

  const setPending = (next: boolean) => {
    if (isPending !== next) {
      isPending = next;
      onPendingChange(next);
    }
  };

  const commitResult = (result: T) => {
    lastCommittedErrors = result.errorCount;
    setPending(false);
    onCommit(result);
  };

  return {
    schedule(run) {
      clearTimers();
      setPending(true);
      shortHandle = timers.set(() => {
        shortHandle = null;
        const result = run();
        if (result.errorCount > 0 && result.errorCount >= lastCommittedErrors) {
          commitHandle = timers.set(() => {
            commitHandle = null;
            commitResult(result);
          }, holdExtraMs);
          return;
        }
        commitResult(result);
      }, shortDelayMs);
    },

    flushNow(run) {
      clearTimers();
      const result = run();
      commitResult(result);
      return result;
    },

    resetBaseline(errorCount = 0) {
      lastCommittedErrors = errorCount;
    },

    cancel() {
      clearTimers();
      setPending(false);
    },
  };
}
