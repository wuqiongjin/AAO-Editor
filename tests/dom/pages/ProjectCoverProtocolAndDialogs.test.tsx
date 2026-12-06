// @vitest-environment jsdom
// chart-projects 44：Electron 封面协议 URL、EditInfoDialog 预览、onError 降级、PublishDialog 按需 store.get。
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import ToastHost, { dismissToast } from '@/src/ui/Toast';
import { Cover } from '@/src/pages/projects/components/ProjectBits';
import { EditInfoDialog } from '@/src/pages/projects/components/ProjectDialogs';
import { usePublishEntry } from '@/src/pages/projects/usePublishEntry';
import type { ChartProject, ProjectSummary } from '@/src/project/ChartProject';
import { seedZhSettings } from '@/tests/support/storage';

const AT = 1_700_000_000_000;

function makeSummary(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id: 'pProto1',
    name: 'Test Song',
    artist: 'Band',
    source: { type: 'custom' },
    durationSeconds: 100,
    lastOpened: AT,
    audioName: 'a.mp3',
    coverName: 'c.png',
    audioPresent: true,
    coverPresent: true,
    coverVersion: '1234-5678',
    charts: [
      {
        id: 'c1',
        title: null,
        diff: 3,
        level: 27,
        completed: false,
        upload: null,
        lastModified: AT,
        noteCount: 2,
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  seedZhSettings();
  (window as unknown as { electronAPI?: unknown }).electronAPI = {
    projectStore: {},
  };
});

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  vi.restoreAllMocks();
});

describe('chart-projects 44 · Electron 封面协议与弹窗不回退', () => {
  it('Electron 摘要无 coverBlob 时 Cover 使用 aao-asset://project-cover/，onError 回退渐变', () => {
    const summary = makeSummary();
    const { container } = render(<Cover project={summary} size={172} fluid />);
    const img = container.querySelector('img.pp-cover__img') as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img).toHaveAttribute('src', 'aao-asset://project-cover/?id=pProto1&v=1234-5678');
    expect(img).toHaveAttribute('loading', 'lazy');
    expect(img).toHaveAttribute('decoding', 'async');

    fireEvent.error(img);
    expect(container.querySelector('img')).toBeNull();
    const coverBox = container.querySelector('.pp-cover') as HTMLElement;
    expect(coverBox.style.backgroundImage).toContain('linear-gradient');
    expect(coverBox.textContent).toBe('T');
  });

  it('EditInfoDialog 消费 ProjectSummary 仍能通过协议 URL 预览既有封面', () => {
    const summary = makeSummary();
    render(
      <EditInfoDialog
        project={summary}
        onClose={() => {}}
        onSave={() => {}}
      />,
    );
    const thumb = document.querySelector('img.cover-card__img') as HTMLImageElement | null;
    expect(thumb).not.toBeNull();
    expect(thumb).toHaveAttribute('src', 'aao-asset://project-cover/?id=pProto1&v=1234-5678');
    expect(screen.getByRole('button', { name: '更换' })).toBeInTheDocument();
  });

  it('usePublishEntry.open 接收 ProjectSummary 时按需 store.get 拿完整 notes 与 coverBlob', async () => {
    const coverBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' });
    const fullProject: ChartProject = {
      id: 'pProto1',
      name: 'Test Song',
      artist: 'Band',
      source: { type: 'custom' },
      durationSeconds: 100,
      lastOpened: AT,
      audioName: 'a.mp3',
      coverName: 'c.png',
      coverBlob,
      charts: [
        {
          id: 'c1',
          title: null,
          diff: 3,
          level: 27,
          completed: false,
          upload: null,
          lastModified: AT,
          appliedChartCodeText: null,
          chartCodePristine: false,
          notes: [
            { beat: 0, type: 'BPM', bpm: 120 },
            { beat: 2, type: 'Single', lane: 3 },
          ],
        },
      ],
    };
    const get = vi.fn(async () => fullProject);
    const { result } = renderHook(() => usePublishEntry({
      store: { get, save: async () => {} },
      flush: async () => {},
      notify: () => {},
      reload: async () => {},
    }));

    const summary = makeSummary();
    act(() => {
      result.current.open(summary, summary.charts[0]);
    });

    await waitFor(() => expect(result.current.target).not.toBeNull());
    expect(get).toHaveBeenCalledWith('pProto1');
    expect(result.current.target!.project.coverBlob).toBe(coverBlob);
    expect(result.current.target!.chartCode).toEqual([
      { type: 'BPM', beat: 0, bpm: 120 },
      { type: 'Single', beat: 2, lane: 3 },
    ]);
  });
});

// 票 67：封面与音频同闸（工程级 upload || pendingPublish），bandori 换 / 清 / 加封面须先确认转自定义。
// 查询以 role / text 为主；两处照本文件既有做法开例外——隐藏 file input 没有 role、
// 预览图断言 src（正是「预览换没换」这条行为本身）。
describe('票 67 · 编辑工程信息封面：工程级锁定与官方曲转自定义', () => {
  beforeEach(() => {
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:picked-cover' });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => {} });
    dismissToast();
  });
  afterEach(() => {
    act(() => dismissToast());
  });

  function bandoriSummary(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
    return makeSummary({
      source: { type: 'bandori', id: 413 },
      coverName: 'official-413-song.png',
      ...overrides,
    });
  }

  function coverFile(name = 'custom-cover.png'): File {
    return new File([new Uint8Array([1, 2, 3])], name, { type: 'image/png' });
  }

  function pickCover(file: File) {
    const input = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error('找不到原生 file input');
    fireEvent.change(input, { target: { files: [file] } });
  }

  const LOCK_TOAST = '工程内存在已上传或待确认的谱面，封面不可更换。';

  it('bandori 未锁 + 有封面：选图先确认；取消则来源与封面都不变', async () => {
    const onSave = vi.fn();
    render(<EditInfoDialog project={bandoriSummary()} onClose={() => {}} onSave={onSave} />);

    expect(screen.getByText('BanG Dream 官方曲 (#413)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: LOCK_TOAST })).toBeNull();
    pickCover(coverFile());
    const confirm = await screen.findByRole('alertdialog', { name: '转为自定义曲目？' });
    expect(confirm).toHaveTextContent('发帖不再关联官方曲目 #413');

    fireEvent.click(within(confirm).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByText('BanG Dream 官方曲 (#413)')).toBeInTheDocument();
    expect(document.querySelector('img.cover-card__img'))
      .toHaveAttribute('src', 'aao-asset://project-cover/?id=pProto1&v=1234-5678');

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    const patch = onSave.mock.calls[0][0];
    expect(patch.source).toEqual({ type: 'bandori', id: 413 });
    expect(patch.coverBlob).toBeUndefined();
    expect(patch.clearCover).toBe(false);
  });

  it('bandori 未锁 + 有封面：确认后胶囊变自定义、保存 patch 转 custom 并带新封面', async () => {
    const onSave = vi.fn();
    render(<EditInfoDialog project={bandoriSummary()} onClose={() => {}} onSave={onSave} />);
    const file = coverFile('new-cover.png');

    pickCover(file);
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '转为自定义' }));

    expect(screen.getByText('自定义曲目')).toBeInTheDocument();
    expect(document.querySelector('img.cover-card__img')).toHaveAttribute('src', 'blob:picked-cover');

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    const patch = onSave.mock.calls[0][0];
    expect(patch.source).toEqual({ type: 'custom' });
    expect(patch.coverBlob).toBe(file);
    expect(patch.coverName).toBe('new-cover.png');
  });

  it('bandori 未锁 + 无本地封面：保留「添加封面」，确认后同样转 custom', async () => {
    const onSave = vi.fn();
    render(
      <EditInfoDialog
        project={bandoriSummary({ coverName: null, coverPresent: false })}
        onClose={() => {}}
        onSave={onSave}
      />,
    );
    expect(screen.getByRole('button', { name: /添加封面/ })).toBeInTheDocument();

    pickCover(coverFile());
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '转为自定义' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    const patch = onSave.mock.calls[0][0];
    expect(patch.source).toEqual({ type: 'custom' });
    expect(patch.coverBlob).toBeInstanceOf(File);
  });

  it('bandori 未锁 + 有封面：清除走单独的转换确认，确认后 clearCover + custom', async () => {
    const onSave = vi.fn();
    render(<EditInfoDialog project={bandoriSummary()} onClose={() => {}} onSave={onSave} />);

    fireEvent.click(screen.getByRole('button', { name: '清除' }));
    const confirm = await screen.findByRole('alertdialog', { name: '转为自定义曲目？' });
    expect(confirm).toHaveTextContent('清除封面会把曲目来源转为自定义曲目');

    fireEvent.click(within(confirm).getByRole('button', { name: '转为自定义' }));
    expect(screen.queryByRole('img')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    const patch = onSave.mock.calls[0][0];
    expect(patch.clearCover).toBe(true);
    expect(patch.source).toEqual({ type: 'custom' });
  });

  it('转换确认开着时按 Esc：只关确认，编辑弹窗留着', async () => {
    render(<EditInfoDialog project={bandoriSummary()} onClose={() => {}} onSave={() => {}} />);
    pickCover(coverFile());
    await screen.findByRole('alertdialog');

    fireEvent.keyDown(window, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByRole('dialog', { name: '编辑工程信息' })).toBeInTheDocument();
  });

  it.each([
    ['已上传', { upload: { postId: 1, at: AT } }],
    ['待确认', { pendingPublish: true as const }],
  ])('bandori 已锁（%s）：无控件，点击封面弹 toast 说明，不提供转换', (_label, chartPatch) => {
    render(
      <>
        <EditInfoDialog
          project={bandoriSummary({ charts: [{ ...makeSummary().charts[0], ...chartPatch }] })}
          onClose={() => {}}
          onSave={() => {}}
        />
        <ToastHost />
      </>,
    );

    expect(screen.queryByRole('button', { name: '更换' })).toBeNull();
    expect(screen.queryByRole('button', { name: '清除' })).toBeNull();
    expect(screen.queryByRole('button', { name: /添加封面/ })).toBeNull();
    expect(screen.queryByText(LOCK_TOAST)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: LOCK_TOAST }));
    expect(screen.getByRole('alert')).toHaveTextContent(LOCK_TOAST);
  });

  it('custom 未锁：选图不弹确认（对照）', () => {
    const onSave = vi.fn();
    render(<EditInfoDialog project={makeSummary()} onClose={() => {}} onSave={onSave} />);
    const file = coverFile();

    pickCover(file);

    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.querySelector('img.cover-card__img')).toHaveAttribute('src', 'blob:picked-cover');

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    const patch = onSave.mock.calls[0][0];
    expect(patch.source).toEqual({ type: 'custom' });
    expect(patch.coverBlob).toBe(file);
  });

  it('custom 已锁：无控件，点击封面弹 toast 说明', () => {
    render(
      <>
        <EditInfoDialog
          project={makeSummary({ charts: [{ ...makeSummary().charts[0], upload: { postId: 1, at: AT } }] })}
          onClose={() => {}}
          onSave={() => {}}
        />
        <ToastHost />
      </>,
    );

    expect(screen.queryByRole('button', { name: '更换' })).toBeNull();
    expect(screen.queryByRole('button', { name: '清除' })).toBeNull();
    expect(screen.queryByText(LOCK_TOAST)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: LOCK_TOAST }));
    expect(screen.getByRole('alert')).toHaveTextContent(LOCK_TOAST);
  });

  it('只改名、不碰封面：patch 的 source 保持原值', () => {
    const onSave = vi.fn();
    render(<EditInfoDialog project={bandoriSummary()} onClose={() => {}} onSave={onSave} />);

    fireEvent.change(screen.getByDisplayValue('Test Song'), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    const patch = onSave.mock.calls[0][0];
    expect(patch.name).toBe('Renamed');
    expect(patch.source).toEqual({ type: 'bandori', id: 413 });
    expect(patch.coverBlob).toBeUndefined();
  });

  it('后台把 source 改成 custom 后：胶囊跟随、保存不回写旧值', () => {
    const onSave = vi.fn();
    const { rerender } = render(
      <EditInfoDialog project={bandoriSummary()} onClose={() => {}} onSave={onSave} />,
    );
    rerender(
      <EditInfoDialog project={bandoriSummary({ source: { type: 'custom' } })} onClose={() => {}} onSave={onSave} />,
    );

    expect(screen.getByText('自定义曲目')).toBeInTheDocument();
    pickCover(coverFile());
    expect(screen.queryByRole('alertdialog')).toBeNull(); // 已是 custom，不再要求转换

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(onSave.mock.calls[0][0].source).toEqual({ type: 'custom' });
  });
});
