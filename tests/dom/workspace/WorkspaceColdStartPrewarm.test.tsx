// @vitest-environment jsdom
// chart-projects 44 定案 Q1=A：冷启动停在非工作台页时工作台延迟到目录就绪且无近期滚动/交互后再预热；
// 提前主动切入工作台或点进入工作台立刻取消延迟开始恢复；预热前调用 flushPersist 不把空状态写回覆盖磁盘。
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import WorkspacePage from '@/src/pages/workspace/WorkspacePage';
import PlaybackRate from '@/src/playback/PlaybackRate';
import { ConfigProvider } from '@/src/app/providers/ConfigProvider';
import { UIProvider } from '@/src/app/providers/UIProvider';
import { EditingProvider, useEditing } from '@/src/app/providers/EditingProvider';
import { PlaybackProvider } from '@/src/app/providers/PlaybackProvider';
import { useCurrentProject } from '@/src/app/providers/CurrentProjectProvider';
import { AppNavProvider } from '@/src/layouts/AppNav';
import { AudioSession } from '@/src/audio/AudioSession';
import type { AudioEngine } from '@/src/audio/AudioEngine';
import { ChartProjectStore, type ChartProject } from '@/src/project/ChartProject';
import { FakeAudioEngine, makeMemoryProjectBackend, renderWithProviders } from '@/tests/support/providers';
import { stubPageShellEnv } from '@/tests/support/domEnv';
import { seedZhSettings } from '@/tests/support/storage';

stubPageShellEnv();

const AT = 1_700_000_000_000;

function makeProject(id = 'p1'): ChartProject {
  return {
    id,
    name: 'Cold Start Song',
    artist: 'Band',
    source: { type: 'custom' },
    durationSeconds: 90,
    lastOpened: AT,
    audioName: 'bgm.mp3',
    audioBlob: new Blob([new Uint8Array([1, 2, 3])]),
    coverName: null,
    charts: [
      {
        id: 'c1',
        notes: [
          { beat: 0, type: 'BPM', bpm: 120 },
          { beat: 1, type: 'Single', lane: 2 },
        ],
        title: null,
        diff: 3,
        level: 26,
        completed: false,
        upload: null,
        lastModified: AT,
        appliedChartCodeText: null,
        chartCodePristine: false,
      },
    ],
  };
}

function setup(deferList = false) {
  class WorkspaceEngine extends FakeAudioEngine {
    setPlaybackRate(rate: number) { void rate; }
  }
  const engine = new WorkspaceEngine();
  const loadSpy = vi.spyOn(engine, 'load').mockImplementation(async () => {
    engine.duration = 90;
  });
  const session = new AudioSession({
    keySetId: 'skin00',
    seVolume: 1,
    engineFactory: () => engine as unknown as AudioEngine,
  });
  const backend = makeMemoryProjectBackend([makeProject()], { deferList });
  const store = new ChartProjectStore(backend);
  const getSpy = vi.spyOn(store, 'get');
  const getSummarySpy = vi.spyOn(store, 'getSummary');
  const saveSpy = vi.spyOn(store, 'save');

  let controls!: ReturnType<typeof useCurrentProject>;
  let editingControls!: ReturnType<typeof useEditing>;
  function Probe() {
    controls = useCurrentProject();
    editingControls = useEditing();
    return null;
  }

  const ui = (active: boolean, activePage: 'projects' | 'workspace' | 'preview' = active ? 'workspace' : 'projects') => (
    <ConfigProvider><PlaybackProvider><UIProvider><EditingProvider>
      <AppNavProvider value={{
        activePage,
        setActivePage: vi.fn(),
        pageScope: null,
        navCollapsed: true,
        setNavCollapsed: vi.fn(),
      }}>
        <Probe />
        <WorkspacePage active={active} />
      </AppNavProvider>
    </EditingProvider></UIProvider></PlaybackProvider></ConfigProvider>
  );

  const view = renderWithProviders(ui(false), { store, session });
  return {
    ...view,
    ui,
    backend,
    store,
    loadSpy,
    getSpy,
    getSummarySpy,
    saveSpy,
    getControls: () => controls,
    getEditing: () => editingControls,
  };
}

beforeEach(() => {
  window.localStorage.clear();
  seedZhSettings();
  window.localStorage.setItem('aao.currentProject.v1', JSON.stringify({ projectId: 'p1', chartId: 'c1' }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('chart-projects 44 · 冷启动后台工作台延迟预热与竞态守卫', () => {
  it('停在工程页时零争抢：等目录就绪与无近期滚动后再预热；滚动期间继续让位', async () => {
    vi.useFakeTimers();
    const s = setup(true);

    // 目录未就绪：即便过了很久也不抢跑预热
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    expect(s.getSpy).not.toHaveBeenCalled();
    expect(s.getSummarySpy).not.toHaveBeenCalled();
    expect(s.loadSpy).not.toHaveBeenCalled();

    // 放行目录 list()
    await act(async () => {
      s.backend.releaseList();
      await Promise.resolve();
      await Promise.resolve();
    });

    // 800ms 时用户触发滚动 → 重置空闲计时，继续不抢跑
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    await act(async () => {
      window.dispatchEvent(new Event('scroll'));
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(s.getSpy).not.toHaveBeenCalled();
    expect(s.loadSpy).not.toHaveBeenCalled();

    // 空闲窗口满后静默预热恢复
    await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
    expect(s.getSpy).toHaveBeenCalledWith('p1');
    expect(s.getSummarySpy).toHaveBeenCalledWith('p1');
    expect(s.loadSpy).toHaveBeenCalledOnce();
  });

  it('预热前调用 flushPersist 安全短路：不把空笔记/无音频写回覆盖磁盘', async () => {
    const s = setup();
    await act(async () => {
      await s.getControls().flushPersist();
    });
    expect(s.saveSpy).not.toHaveBeenCalled();
    expect(s.backend.disk.get('p1')?.charts[0].notes).toHaveLength(2);
    expect(s.backend.disk.get('p1')?.audioName).toBe('bgm.mp3');
  });

  it('预热前主动切进工作台（active→true）立刻恢复，且先展示 ws-preparing 兜底', async () => {
    const s = setup(true);
    expect(s.getSpy).not.toHaveBeenCalled();

    s.rerender(s.ui(true));
    expect(screen.getByRole('status')).toHaveTextContent('正在准备谱面');

    await waitFor(() => expect(s.getSpy).toHaveBeenCalledWith('p1'));
    await waitFor(() => expect(s.loadSpy).toHaveBeenCalledOnce());
  });

  it('预热前触发 waitForRestore（点卡片播放进工作台）立刻取消延迟并结算', async () => {
    const s = setup();
    await act(async () => { await Promise.resolve(); });
    expect(s.getSpy).not.toHaveBeenCalled();

    const startedAt = Date.now();
    let pending!: Promise<void>;
    act(() => {
      pending = s.getControls().waitForRestore('p1', 'c1');
    });
    await act(async () => {
      await pending;
    });
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(s.getSpy).toHaveBeenCalledWith('p1');
    expect(s.loadSpy).toHaveBeenCalledOnce();
  });

  it('切到预览页（activePage="preview"）后停留也不触发冷启动后台预热，退回工程页后再按静默窗口恢复（ticket 89）', async () => {
    vi.useFakeTimers();
    const s = setup(true);

    await act(async () => {
      s.backend.releaseList();
      await Promise.resolve();
      await Promise.resolve();
    });

    // 在 2s 预热计时器落地前切到预览页（active=false, activePage='preview'）
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    s.rerender(s.ui(false, 'preview'));

    // 即使在预览页播放停留超过 10 秒，也绝不在后台挂载工作台 / 触发 load 与 setChart
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(s.getSpy).not.toHaveBeenCalled();
    expect(s.getSummarySpy).not.toHaveBeenCalled();
    expect(s.loadSpy).not.toHaveBeenCalled();

    // 退回工程页并保持静默后，预热正常接管
    s.rerender(s.ui(false, 'projects'));
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    expect(s.getSpy).toHaveBeenCalledWith('p1');
    expect(s.loadSpy).toHaveBeenCalledOnce();
  });

  it('issue 260 · 冷启动停在非工作台页时不提前挂载显示设置与曲线胶囊；空闲预热后再以 hidden 保活', async () => {
    vi.useFakeTimers();
    const s = setup(true);

    // 冷启动停在工程页且目录未就绪前，不抢跑挂载重型二级面板
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    expect(document.querySelector('.wdp__panel')).toBeNull();
    expect(document.querySelector('.coc')).toBeNull();

    // 放行目录并在工程页空闲窗口后，预热接管并以 hidden 保活（读屏不可见）
    await act(async () => {
      s.backend.releaseList();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });

    const displayPanel = document.querySelector('.wdp__panel') as HTMLElement | null;
    const curveCapsule = document.querySelector('.coc') as HTMLElement | null;
    const patternDrawer = document.querySelector('.pld') as HTMLElement | null;
    expect(displayPanel).not.toBeNull();
    expect(displayPanel).toHaveAttribute('hidden');
    expect(curveCapsule).not.toBeNull();
    expect(curveCapsule).toHaveAttribute('hidden');
    expect(patternDrawer).not.toBeNull();
    expect(patternDrawer).toHaveAttribute('hidden');
    expect(screen.queryByRole('dialog', { name: '画布显示设置' })).toBeNull();
    expect(screen.queryByRole('button', { name: '曲线配置' })).toBeNull();
    expect(screen.queryByRole('complementary', { name: '片段库' })).toBeNull();
  });

  it('issue 261 · 停在预览页时不提前挂载片段库抽屉；抽屉收起保活态下 Ctrl+Shift+D 收藏选区照常可用', async () => {
    const origIDB = (globalThis as { indexedDB?: unknown }).indexedDB;
    let storedDoc: unknown = undefined;
    (globalThis as { indexedDB: unknown }).indexedDB = {
      open: () => {
        const db = {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => {},
          transaction: () => {
            const tx: Record<string, unknown> = {
              oncomplete: null,
              onerror: null,
              objectStore: () => ({
                get: () => {
                  const req: Record<string, unknown> = { result: storedDoc, onsuccess: null, onerror: null };
                  queueMicrotask(() => (req.onsuccess as (() => void) | null)?.());
                  return req;
                },
                put: (val: unknown) => {
                  storedDoc = val;
                  queueMicrotask(() => (tx.oncomplete as (() => void) | null)?.());
                },
              }),
            };
            return tx;
          },
        };
        const req: Record<string, unknown> = { result: db, onupgradeneeded: null, onsuccess: null, onerror: null };
        queueMicrotask(() => (req.onsuccess as (() => void) | null)?.());
        return req;
      },
    };

    try {
      vi.useFakeTimers();
      const s = setup(true);

      await act(async () => {
        s.backend.releaseList();
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(800); });
      s.rerender(s.ui(false, 'preview'));

      // 停留在预览页期间不提前挂载片段库抽屉
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(document.querySelector('.pld')).toBeNull();

      // 切入工作台恢复后，抽屉默认收起并以 hidden 保活
      vi.useRealTimers();
      s.rerender(s.ui(true, 'workspace'));
      await waitFor(() => expect(s.loadSpy).toHaveBeenCalledOnce());
      await waitFor(() => expect(document.querySelector('.pld')).not.toBeNull());
      const prewarmed = document.querySelector('.pld') as HTMLElement;
      expect(prewarmed).toHaveAttribute('hidden');

      // 抽屉收起保活态下选中音符并按 Ctrl+Shift+D，收藏选区照常入库
      await waitFor(() => expect(s.getEditing().notes.length).toBeGreaterThanOrEqual(2));
      act(() => {
        s.getEditing().setSelectedItems([{ kind: 'note', noteIndex: 1 }]);
      });
      await act(async () => {
        fireEvent.keyDown(window, { key: 'd', ctrlKey: true, shiftKey: true });
        await Promise.resolve();
        await Promise.resolve();
      });

      // 展开抽屉复用同一节点并能看到刚收藏的片段
      fireEvent.click(screen.getByRole('button', { name: /片段库/ }));
      expect(document.querySelector('.pld')).toBe(prewarmed);
      expect(prewarmed).not.toHaveAttribute('hidden');
      await waitFor(() => expect(screen.getByText('片段 1')).toBeInTheDocument());
    } finally {
      (globalThis as { indexedDB?: unknown }).indexedDB = origIDB;
    }
  });

  it('issue 261 · 即便设置持久化 patternDrawer.open=true，冷启动停在工程页未恢复前也不提前挂载抽屉', async () => {
    vi.useFakeTimers();
    seedZhSettings({ layout: { patternDrawer: { open: true, width: 300 } } });
    const s = setup(true);

    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    expect(document.querySelector('.pld')).toBeNull();

    await act(async () => {
      s.backend.releaseList();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });

    const drawerEl = document.querySelector('.pld') as HTMLElement | null;
    expect(drawerEl).not.toBeNull();
    expect(drawerEl).not.toHaveAttribute('hidden');
  });

  it('issue 265 · 停在工程页即使触发 Stage A 也不空跑 Stage B 光栅预热；切入工作台就绪后才分帧预热并恢复 hidden', async () => {
    vi.useFakeTimers();
    const s = setup(true);

    // 停在工程页放行目录并渡过空闲窗口：Stage A 挂载 hidden DOM，但 Stage B 绝不抢跑（也不提前挂载 Dialog 预热壳）
    await act(async () => {
      s.backend.releaseList();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });

    const keepAliveSelectors = ['.wdp__panel', '.bsc__pop', '.pv-rate__panel', '.ppp', '.coc', '.pld', '.chart-switcher__panel'];
    for (const sel of keepAliveSelectors) {
      const el = document.querySelector(sel) as HTMLElement | null;
      expect(el, `${sel} 应在 Stage A 挂载`).not.toBeNull();
      expect(el, `${sel} 在 Stage B 门控前应始终保持 hidden`).toHaveAttribute('hidden');
    }
    expect(document.querySelector('.dialog__scrim')).toBeNull();

    // 切到预览页（active=false）渡过空闲窗口：同样不抢跑 Stage B 光栅预热与 Dialog 壳
    s.rerender(s.ui(false, 'preview'));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    for (const sel of keepAliveSelectors) {
      expect(document.querySelector(sel)).toHaveAttribute('hidden');
    }
    expect(document.querySelector('.dialog__scrim')).toBeNull();

    // 记录 Stage B 期间是否真的经历过 1 帧低透明度上屏预热并随后恢复 hidden
    const seenUnhiddenInStageB = new Set<string>();
    const observer = new MutationObserver((records) => {
      for (const rec of records) {
        if (rec.type === 'attributes' && rec.attributeName === 'hidden') {
          const target = rec.target as HTMLElement;
          if (!target.hidden) {
            for (const sel of keepAliveSelectors) {
              if (target.matches(sel)) seenUnhiddenInStageB.add(sel);
            }
          }
        }
      }
    });
    observer.observe(document.body, { attributes: true, attributeFilter: ['hidden'], subtree: true });

    // 切入工作台并等待准备完成（preparing=false）：Stage B 按帧错峰预热并最终全部恢复 hidden
    s.rerender(s.ui(true, 'workspace'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    observer.disconnect();

    expect(seenUnhiddenInStageB.size).toBeGreaterThanOrEqual(keepAliveSelectors.length - 1);
    for (const sel of keepAliveSelectors) {
      const el = document.querySelector(sel) as HTMLElement | null;
      expect(el, `${sel} 预热后应恢复 hidden`).toHaveAttribute('hidden');
    }
    // Dialog 壳预热完成后即刻卸载，不残留 .dialog__scrim
    expect(document.querySelector('.dialog__scrim')).toBeNull();

    // 收起保活态下对 queryByRole 不可见，且不拦截画布 Escape 链
    expect(screen.queryByRole('dialog', { name: '画布显示设置' })).toBeNull();
    expect(screen.queryByRole('dialog', { name: '节拍吸附' })).toBeNull();
    expect(screen.queryByRole('menu', { name: '倍速' })).toBeNull();
    expect(screen.queryByRole('button', { name: '曲线配置' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^片段粘贴：/ })).toBeNull();
    expect(screen.queryByRole('complementary', { name: '片段库' })).toBeNull();

    const seen: KeyboardEvent[] = [];
    const onKey = (e: KeyboardEvent) => seen.push(e);
    window.addEventListener('keydown', onKey);
    const notPrevented = fireEvent.keyDown(window, { key: 'Escape' });
    window.removeEventListener('keydown', onKey);
    expect(notPrevented).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.cancelBubble).toBe(false);
  });

  it('issue 265 · 共享 PlaybackRate 不传 prewarm（预览页侧）保持按需挂载，不提前渲染 .pv-rate__panel', async () => {
    vi.useFakeTimers();
    const { container } = renderWithProviders(<PlaybackRate value={1} onChange={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(container.querySelector('.pv-rate__panel')).toBeNull();
  });

  it('issue 265 · 预热帧中切入曲线工具（visible=true, open=false）立即清掉预热样式且不被下帧恢复为 hidden', async () => {
    vi.useFakeTimers();
    const s = setup(false);
    s.rerender(s.ui(true, 'workspace'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 推进前几帧直到 .coc 进入 ws-prewarming 单帧预热态
    for (let i = 0; i < 16; i += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(16); });
      if (document.querySelector('.coc.ws-prewarming')) break;
    }
    const cocDuringWarm = document.querySelector('.coc') as HTMLElement;
    expect(cocDuringWarm).not.toBeNull();
    expect(cocDuringWarm.classList.contains('ws-prewarming')).toBe(true);

    // 预热期间立即点击曲线工具：当帧清掉 ws-prewarming 并保持根可见、body 收起
    const curveBtn = document.querySelector('.wtr button[aria-label="曲线"]') as HTMLElement;
    expect(curveBtn).not.toBeNull();
    fireEvent.click(curveBtn);
    expect(cocDuringWarm.classList.contains('ws-prewarming')).toBe(false);
    expect(cocDuringWarm.style.opacity).toBe('');
    expect(cocDuringWarm).not.toHaveAttribute('hidden');
    expect(cocDuringWarm.querySelector('.coc__body')).toHaveAttribute('hidden');

    // 后续 rAF 排空：不得把已打开的 .coc 重新写回 hidden，同时其余隐藏子页签正常收尾
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(cocDuringWarm).not.toHaveAttribute('hidden');
    expect(cocDuringWarm.querySelector('.coc__body')).toHaveAttribute('hidden');
  });
});
