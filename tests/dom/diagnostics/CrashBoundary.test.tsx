// @vitest-environment jsdom
// 票 03：渲染错误被 boundary 接住 → i18n 错误态；重试重挂子树；原始错误不进界面。
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createLogger } from '@/src/diagnostics/logger';
import { CrashBoundary } from '@/src/diagnostics/CrashBoundary';
import { setActiveUiLanguage, t } from '@/src/i18n';

const AT = new Date('2026-10-19T09:00:00.000Z');
const SECRET = 'secret-stack-token-xyz';

function silentLogger(writes: unknown[]) {
  return createLogger({
    now: () => AT,
    write: (payload) => writes.push(payload),
    console: { error() {}, warn() {}, info() {} },
  });
}

function Boom({ fail }: { fail: boolean }) {
  if (fail) throw new Error(SECRET);
  return <div>alive</div>;
}

function Host({
  log,
  scope = 'page',
  onExport,
}: {
  log: ReturnType<typeof createLogger>;
  scope?: 'app' | 'page' | 'canvas';
  onExport?: (includeChart: boolean) => void;
}) {
  const [fail, setFail] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setFail(false)}>heal</button>
      <CrashBoundary scope={scope} logger={log} onExportDiagnostics={onExport}>
        <Boom fail={fail} />
      </CrashBoundary>
    </>
  );
}

describe('票 03 · CrashBoundary', () => {
  beforeEach(() => {
    setActiveUiLanguage('zh-CN');
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('接住子树渲染错误：显示 i18n 错误态，不展示原始错误串', () => {
    const writes: unknown[] = [];
    render(
      <CrashBoundary scope="page" logger={silentLogger(writes)}>
        <Boom fail />
      </CrashBoundary>,
    );

    expect(screen.getByText(t('crash.page.title'))).toBeInTheDocument();
    expect(screen.getByText(t('crash.page.body'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: t('crash.retry') })).toBeInTheDocument();
    expect(screen.queryByText(SECRET)).not.toBeInTheDocument();
    expect(screen.queryByText('alive')).not.toBeInTheDocument();
    expect(writes.some((row) => (row as { module: string }).module === '[crash:page]')).toBe(true);
  });

  it('app / canvas 的文案与日志模块各不相同', () => {
    const writes: unknown[] = [];
    const log = silentLogger(writes);
    const { unmount } = render(
      <CrashBoundary scope="app" logger={log}>
        <Boom fail />
      </CrashBoundary>,
    );
    expect(screen.getByText(t('crash.app.title'))).toBeInTheDocument();
    expect(writes.some((row) => (row as { module: string }).module === '[crash:app]')).toBe(true);
    unmount();

    render(
      <CrashBoundary scope="canvas" logger={log}>
        <Boom fail />
      </CrashBoundary>,
    );
    expect(screen.getByText(t('crash.canvas.title'))).toBeInTheDocument();
    expect(writes.some((row) => (row as { module: string }).module === '[crash:canvas]')).toBe(true);
  });

  it('点重试后重置并重挂子树', () => {
    const writes: unknown[] = [];
    render(<Host log={silentLogger(writes)} />);
    expect(screen.getByText(t('crash.page.title'))).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'heal' }));
    fireEvent.click(screen.getByRole('button', { name: t('crash.retry') }));

    expect(screen.getByText('alive')).toBeInTheDocument();
    expect(screen.queryByText(t('crash.page.title'))).not.toBeInTheDocument();
  });

  it('canvas 点重试后重置并重挂子树', () => {
    render(<Host log={silentLogger([])} scope="canvas" />);
    expect(screen.getByText(t('crash.canvas.title'))).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'heal' }));
    fireEvent.click(screen.getByRole('button', { name: t('crash.retry') }));

    expect(screen.getByText('alive')).toBeInTheDocument();
    expect(screen.queryByText(t('crash.canvas.title'))).not.toBeInTheDocument();
  });

  it('票 290 · 自绘勾选框：原生 input 仍可聚焦、可访问名不变，自绘层只是视觉替身', () => {
    const exported: boolean[] = [];
    render(
      <CrashBoundary
        scope="app"
        logger={silentLogger([])}
        onExportDiagnostics={(includeChart) => {
          exported.push(includeChart);
        }}
      >
        <Boom fail />
      </CrashBoundary>,
    );

    const box = screen.getByRole('checkbox', { name: t('settings.diagnostics.includeChart') }) as HTMLInputElement;
    // 语义与焦点链都还在原生 input 上：只隐藏「画」的那一层，不换掉控件本身
    expect(box).toHaveAttribute('type', 'checkbox');
    expect(box).toHaveClass('crash-fallback__native');
    expect(box).not.toBeDisabled();
    box.focus();
    expect(box).toHaveFocus();

    // 自绘方块是纯装饰，读屏不重复报一次；它和原生 input 是相邻兄弟（`:checked + span` 的选择器契约）
    const check = box.nextElementSibling as HTMLElement | null;
    expect(check).not.toBeNull();
    expect(check).toHaveClass('crash-fallback__check');
    expect(check).toHaveAttribute('aria-hidden', 'true');

    // jsdom 不实现 Space 的默认激活（keydown/keyup 不会自己 toggle，也没有 user-event 可用），
    // 这里锁住「Space 不被拦截、焦点不掉」，随后用浏览器 Space 激活真正派发的那次 click 收尾。
    // 真实 Space 切换与亮暗 / 焦点环 / 整行点击走手工验收（票 290 锁测）。
    fireEvent.keyDown(box, { key: ' ' });
    fireEvent.keyUp(box, { key: ' ' });
    expect(box).toHaveFocus();
    fireEvent.click(box);
    expect(box).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: t('settings.diagnostics.export') }));
    expect(exported).toEqual([true]);
  });

  it('导出诊断包把勾选状态交给注入的导出函数', async () => {
    const exported: boolean[] = [];
    render(
      <CrashBoundary
        scope="app"
        logger={silentLogger([])}
        onExportDiagnostics={(includeChart) => {
          exported.push(includeChart);
        }}
      >
        <Boom fail />
      </CrashBoundary>,
    );

    const exportBtn = () => screen.getByRole('button', { name: t('settings.diagnostics.export') });
    fireEvent.click(exportBtn());
    expect(exported).toEqual([false]);
    await waitFor(() => expect(exportBtn()).not.toBeDisabled());

    fireEvent.click(screen.getByRole('checkbox', { name: t('settings.diagnostics.includeChart') }));
    fireEvent.click(exportBtn());
    expect(exported).toEqual([false, true]);
  });
});
