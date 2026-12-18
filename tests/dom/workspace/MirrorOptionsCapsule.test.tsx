// @vitest-environment jsdom
// issue 270 锁测：镜像模式胶囊（ADR-0026 §5.1）
// - 只在镜像持工具态出现；收起态显示当前模式；展开两行可切模式（写入 settings，不执行）
// - 展开态 Esc 只收胶囊并回焦入口；外层工作台 Esc 链（以 defaultPrevented 判据模拟）不得触发
import '@testing-library/jest-dom/vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ConfigProvider, useConfig } from '@/src/app/providers/ConfigProvider';
import { UIProvider, useUI } from '@/src/app/providers/UIProvider';
import MirrorOptionsCapsule from '@/src/pages/workspace/MirrorOptionsCapsule';
import { seedZhSettings } from '@/tests/support/storage';

function ArmMirror() {
  const { setArmedTool } = useUI();
  return (
    <>
      <button type="button" onClick={() => setArmedTool('mirror')}>arm-mirror</button>
      <button type="button" onClick={() => setArmedTool('single')}>arm-single</button>
    </>
  );
}

function ModeProbe() {
  const { settings } = useConfig();
  return <output data-testid="mode">{settings.mirrorMode}</output>;
}

function setup() {
  seedZhSettings();
  const view = render(
    <ConfigProvider>
      <UIProvider>
        <ArmMirror />
        <ModeProbe />
        <MirrorOptionsCapsule />
      </UIProvider>
    </ConfigProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'arm-mirror' }));
  return view;
}

beforeEach(() => {
  window.localStorage.clear();
});

describe('issue 270 · 镜像模式胶囊', () => {
  it('镜像持工具态才出现；展开两行，选择上下翻转只写模式、收起并回焦', () => {
    setup();
    const pill = screen.getByRole('button', { name: /镜像/ });
    expect(pill).toHaveTextContent('左右翻转');
    expect(pill).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(pill);
    expect(pill).toHaveAttribute('aria-expanded', 'true');
    const vertical = screen.getByRole('button', { name: /上下翻转/ });
    expect(vertical).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(vertical);
    expect(screen.getByTestId('mode')).toHaveTextContent('vertical');
    expect(pill).toHaveAttribute('aria-expanded', 'false');
    expect(pill).toHaveTextContent('上下翻转');
    expect(pill).toHaveFocus();
  });

  it('展开态 Esc 只收胶囊并回焦入口，外层 Esc 链不触发', () => {
    const { container } = setup();
    const pill = screen.getByRole('button', { name: /镜像/ });
    fireEvent.click(pill);
    const body = container.querySelector('#mirror-capsule-body') as HTMLElement;
    expect(body.hidden).toBe(false);

    // 模拟工作台冒泡监听：只在事件未被 preventDefault 时走 Esc 链
    const outerEsc = vi.fn();
    const onOuterKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      outerEsc();
    };
    window.addEventListener('keydown', onOuterKeyDown);
    fireEvent.keyDown(window, { key: 'Escape' });
    window.removeEventListener('keydown', onOuterKeyDown);

    expect(body.hidden).toBe(true);
    expect(pill).toHaveFocus();
    expect(outerEsc).not.toHaveBeenCalled();

    // 收起态再按 Esc：胶囊不再拦截，照旧走画布五档链
    window.addEventListener('keydown', onOuterKeyDown);
    fireEvent.keyDown(window, { key: 'Escape' });
    window.removeEventListener('keydown', onOuterKeyDown);
    expect(outerEsc).toHaveBeenCalledTimes(1);
  });

  it('issue 303：播放态切入镜像胶囊锁存 data-no-enter-anim，暂停时不撤销；非播放态切入不锁存', () => {
    try {
      seedZhSettings();
      const { container } = render(
        <ConfigProvider>
          <UIProvider>
            <ArmMirror />
            <MirrorOptionsCapsule />
          </UIProvider>
        </ConfigProvider>,
      );
      const root = container.querySelector('.ccap.mirror-cap') as HTMLElement;

      document.documentElement.dataset.wsPlaying = 'true';
      fireEvent.click(screen.getByRole('button', { name: 'arm-mirror' }));
      expect(root).toHaveAttribute('data-no-enter-anim', 'true');

      delete document.documentElement.dataset.wsPlaying;
      expect(root).toHaveAttribute('data-no-enter-anim', 'true');

      fireEvent.click(screen.getByRole('button', { name: 'arm-single' }));
      expect(root).not.toHaveAttribute('data-no-enter-anim');
      fireEvent.click(screen.getByRole('button', { name: 'arm-mirror' }));
      expect(root).not.toHaveAttribute('data-no-enter-anim');
    } finally {
      delete document.documentElement.dataset.wsPlaying;
    }
  });
});
