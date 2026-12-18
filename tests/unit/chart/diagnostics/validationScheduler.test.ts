import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  createValidationScheduler,
  SHORT_VALIDATE_DEBOUNCE_MS,
  ERROR_HOLD_EXTRA_MS,
} from '@/src/chart/diagnostics/validationScheduler';

describe('issue 296 · 两段提交非对称静默防抖调度器', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('引入新 error：0ms 不同步跑；200ms 算一次且保持 pending 不亮红；800ms 提交且无二次计算', () => {
    const onPendingChange = vi.fn();
    const onCommit = vi.fn();
    const scheduler = createValidationScheduler<{ errorCount: number; tag: string }>({
      onPendingChange,
      onCommit,
    });

    const run = vi.fn(() => ({ errorCount: 1, tag: 'err-1' }));
    scheduler.schedule(run);

    // 同步阶段零计算，仅置 pending=true
    expect(run).not.toHaveBeenCalled();
    expect(onPendingChange).toHaveBeenLastCalledWith(true);
    expect(onCommit).not.toHaveBeenCalled();

    // 200ms 到点：只算一次，因 errorCount (1) >= prev (0)，暂不提交、仍 pending
    vi.advanceTimersByTime(SHORT_VALIDATE_DEBOUNCE_MS);
    expect(run).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
    expect(onPendingChange).toHaveBeenLastCalledWith(true);

    // 200ms + 599ms（合计 799ms）：尚未提交
    vi.advanceTimersByTime(ERROR_HOLD_EXTRA_MS - 1);
    expect(onCommit).not.toHaveBeenCalled();

    // 再过 1ms（合计 800ms）：提交已算好的结果，且零二次计算
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({ errorCount: 1, tag: 'err-1' });
    expect(onPendingChange).toHaveBeenLastCalledWith(false);
  });

  test('错误尚未修完但仍在输入（1 -> 1）：同样享 800ms 延迟，避免 200ms 停顿反复翻红', () => {
    const onPendingChange = vi.fn();
    const onCommit = vi.fn();
    const scheduler = createValidationScheduler<{ errorCount: number; tag: string }>({
      onPendingChange,
      onCommit,
      initialErrorCount: 1,
    });

    const runStillBad = vi.fn(() => ({ errorCount: 1, tag: 'still-bad' }));
    scheduler.schedule(runStillBad);

    vi.advanceTimersByTime(SHORT_VALIDATE_DEBOUNCE_MS);
    expect(runStillBad).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
    expect(onPendingChange).toHaveBeenLastCalledWith(true);

    vi.advanceTimersByTime(ERROR_HOLD_EXTRA_MS);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({ errorCount: 1, tag: 'still-bad' });
  });

  test('无新增 error（保持合法 / 仅 warning 变动 / 错误修复转绿）：200ms 即时提交正反馈', () => {
    const onPendingChange = vi.fn();
    const onCommit = vi.fn();
    const scheduler = createValidationScheduler<{ errorCount: number }>({
      onPendingChange,
      onCommit,
      initialErrorCount: 1,
    });

    const runFix = vi.fn(() => ({ errorCount: 0 }));
    scheduler.schedule(runFix);

    vi.advanceTimersByTime(SHORT_VALIDATE_DEBOUNCE_MS);
    expect(runFix).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({ errorCount: 0 });
    expect(onPendingChange).toHaveBeenLastCalledWith(false);
  });

  test('宽容期继续打字：取消前一次挂起的 commitTimer 且只算最后一次', () => {
    const onPendingChange = vi.fn();
    const onCommit = vi.fn();
    const scheduler = createValidationScheduler<{ errorCount: number; tag: string }>({
      onPendingChange,
      onCommit,
    });

    const runBad = vi.fn(() => ({ errorCount: 1, tag: 'half-typed' }));
    const runGood = vi.fn(() => ({ errorCount: 0, tag: 'finished' }));

    scheduler.schedule(runBad);
    vi.advanceTimersByTime(SHORT_VALIDATE_DEBOUNCE_MS);
    expect(runBad).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();

    // 在 550ms 宽容期内继续打字完成输入
    vi.advanceTimersByTime(300);
    scheduler.schedule(runGood);

    // 原 commitTimer 到达本该触发的时间点也不会吐出 half-typed
    vi.advanceTimersByTime(SHORT_VALIDATE_DEBOUNCE_MS - 1);
    expect(onCommit).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(runGood).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({ errorCount: 0, tag: 'finished' });
  });

  test('flushNow（「应用」按钮）：取消待跑/待提交定时器并立即同步结算', () => {
    const onPendingChange = vi.fn();
    const onCommit = vi.fn();
    const scheduler = createValidationScheduler<{ errorCount: number; tag: string }>({
      onPendingChange,
      onCommit,
    });

    const staleRun = vi.fn(() => ({ errorCount: 1, tag: 'stale' }));
    scheduler.schedule(staleRun);

    const immediate = vi.fn(() => ({ errorCount: 2, tag: 'flushed' }));
    const res = scheduler.flushNow(immediate);

    expect(res).toEqual({ errorCount: 2, tag: 'flushed' });
    expect(immediate).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({ errorCount: 2, tag: 'flushed' });
    expect(onPendingChange).toHaveBeenLastCalledWith(false);

    // 推进所有计时器，staleRun 永远不会再跑
    vi.advanceTimersByTime(2000);
    expect(staleRun).not.toHaveBeenCalled();
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  test('cancel：关闭/切视图/刷新时彻底撤掉定时器和 pending 态', () => {
    const onPendingChange = vi.fn();
    const onCommit = vi.fn();
    const scheduler = createValidationScheduler<{ errorCount: number }>({
      onPendingChange,
      onCommit,
    });

    const run = vi.fn(() => ({ errorCount: 1 }));
    scheduler.schedule(run);
    scheduler.cancel();

    expect(onPendingChange).toHaveBeenLastCalledWith(false);
    vi.advanceTimersByTime(2000);
    expect(run).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
  });
});
