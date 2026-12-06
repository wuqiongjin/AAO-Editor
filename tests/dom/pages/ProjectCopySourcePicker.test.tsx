// @vitest-environment jsdom
// chart-projects 票 47：复制工程选源。
//
// 锁的是「名字不是身份」：同名 / 未命名不能坍缩，靠歌手、谱面 chips、当前标签区分；
// 搜索、tile 默认当前工程、多谱面 +N 截断；开源工程消失时按最新列表投影，不拿旧 id 落盘。
// 票 49：再点已选行取消选中；计数只显示最终工程数（搜索中 = 命中数）。
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { ConfigProvider } from '@/src/app/providers/ConfigProvider';
import { AppNavProvider, type PageId } from '@/src/layouts/AppNav';
import ProjectsPage from '@/src/pages/projects/ProjectsPage';
import { NewProjectDialog } from '@/src/pages/projects/components/ProjectDialogs';
import { ChartProjectStore, type ChartDifficulty, type ChartProject, type ProjectChart } from '@/src/project/ChartProject';
import { CURRENT_PROJECT_POINTER_KEY } from '@/src/project/currentProjectPointer';
import { makeMemoryProjectBackend, renderWithProviders } from '@/tests/support/providers';
import { seedZhSettings } from '@/tests/support/storage';

const setActivePage = vi.fn();

const navValue = {
  activePage: 'projects' as PageId,
  setActivePage,
  pageScope: null,
  navCollapsed: true,
  setNavCollapsed: () => {},
};

const T0 = 1_700_000_000_000;

function makeChart(
  id: string,
  diff: ChartDifficulty,
  level: number | null,
  lastModified = T0,
): ProjectChart {
  return {
    id,
    notes: [{ beat: 0, type: 'BPM', bpm: 120 }],
    title: null, diff, level, completed: false, upload: null,
    lastModified, appliedChartCodeText: null, chartCodePristine: false,
  };
}

function makeProject(
  id: string,
  name: string | null,
  artist: string | null,
  charts: ProjectChart[],
  lastOpened = T0,
): ChartProject {
  return {
    id, name, artist, source: { type: 'custom' }, durationSeconds: 30,
    lastOpened, charts, audioName: null, coverName: null,
  };
}

const PROJECTS = [
  // 同名：只能靠歌手 / 等级分开
  makeProject('same-a', '春日影', 'MyGO!!!!!', [makeChart('same-a-1', 3, 26)]),
  makeProject('same-b', '春日影', 'Ave Mujica', [makeChart('same-b-1', 2, 18)]),
  // 未命名：两行同名也不能合并
  makeProject('untitled-a', null, null, [makeChart('untitled-a-1', 3, 3)]),
  makeProject('untitled-b', null, null, [makeChart('untitled-b-1', 0, 5)]),
  // 多谱面：chips 只画 4 个，余下 +N
  makeProject('many', '多谱面', 'Test', [
    makeChart('many-1', 3, 30), makeChart('many-2', 3, 29),
    makeChart('many-3', 2, 28), makeChart('many-4', 2, 27),
    makeChart('many-5', 1, 20), makeChart('many-6', 0, 10),
  ]),
];

function renderPage() {
  const backend = makeMemoryProjectBackend(PROJECTS);
  const result = renderWithProviders(
    <ConfigProvider>
      <AppNavProvider value={navValue}><ProjectsPage /></AppNavProvider>
    </ConfigProvider>,
    { store: new ChartProjectStore(backend) },
  );
  return { ...result, backend };
}

/** 从启动台的「复制工程」tile 进入（没有卡片上下文 → 走默认选中规则） */
async function openCopyTile(): Promise<HTMLElement> {
  await waitFor(() => expect(document.querySelector('.pb-card[data-project-id]')).not.toBeNull());
  fireEvent.click(screen.getByRole('button', { name: /复制工程/ }));
  return await screen.findByRole('dialog');
}

function row(dialog: HTMLElement, id: string): HTMLElement {
  const el = dialog.querySelector(`[data-project-id="${id}"]`);
  if (!el) throw new Error(`找不到选源行 ${id}`);
  return el as HTMLElement;
}

/** 弹窗里当前可见（搜索过滤后）的工程 id，顺序即渲染顺序 */
function visibleIds(dialog: HTMLElement): string[] {
  return [...dialog.querySelectorAll<HTMLElement>('[data-project-id]')]
    .map((el) => el.dataset.projectId ?? '');
}

beforeEach(() => {
  seedZhSettings();
  setActivePage.mockClear();
  localStorage.removeItem(CURRENT_PROJECT_POINTER_KEY);
});

afterEach(() => {
  localStorage.removeItem(CURRENT_PROJECT_POINTER_KEY);
});

describe('chart-projects 票 47 · 复制选源', () => {
  it('同名工程靠歌手与谱面 chips 区分，选中互斥', async () => {
    renderPage();
    const dialog = await openCopyTile();

    const a = row(dialog, 'same-a');
    const b = row(dialog, 'same-b');
    expect(a.textContent).toContain('MyGO!!!!!');
    expect(a.textContent).toContain('26');
    expect(b.textContent).toContain('Ave Mujica');
    expect(b.textContent).toContain('18');
    expect(a.textContent).not.toBe(b.textContent);

    fireEvent.click(b);
    expect(b).toHaveAttribute('aria-pressed', 'true');
    expect(a).toHaveAttribute('aria-pressed', 'false');
  });

  it('未命名工程不坍缩：两行同名、各自独立可选', async () => {
    renderPage();
    const dialog = await openCopyTile();

    const rows = within(dialog).getAllByRole('button', { name: /未命名工程/ });
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.getAttribute('data-project-id'))).size).toBe(2);
  });

  it('搜索按工程名 / 歌手过滤；无结果给空态，清除后恢复全量', async () => {
    renderPage();
    const dialog = await openCopyTile();
    const search = within(dialog).getByRole('textbox', { name: '搜索工程名或歌手' });

    expect(within(dialog).getByText('5 个')).toBeInTheDocument();

    fireEvent.change(search, { target: { value: 'Ave' } });
    expect(visibleIds(dialog)).toEqual(['same-b']);
    expect(within(dialog).getByText('1 个')).toBeInTheDocument();

    fireEvent.change(search, { target: { value: '春日影' } });
    expect(visibleIds(dialog)).toEqual(['same-a', 'same-b']);
    expect(within(dialog).getByText('2 个')).toBeInTheDocument();

    fireEvent.change(search, { target: { value: 'zzz' } });
    expect(visibleIds(dialog)).toEqual([]);
    expect(within(dialog).getByText('0 个')).toBeInTheDocument();
    expect(within(dialog).getByText('没有匹配的工程')).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: '清除搜索' }));
    expect(visibleIds(dialog)).toHaveLength(PROJECTS.length);
    expect(within(dialog).getByText('5 个')).toBeInTheDocument();
  });

  it('再点已选行取消选中：主按钮禁用、底栏回「先选一个工程」，再点恢复', async () => {
    renderPage();
    const dialog = await openCopyTile();
    const confirm = within(dialog).getByRole('button', { name: '复制', exact: true });
    const a = row(dialog, 'same-a');

    fireEvent.click(a);
    expect(a).toHaveAttribute('aria-pressed', 'true');
    expect(confirm).toBeEnabled();

    fireEvent.click(a);
    expect(a).toHaveAttribute('aria-pressed', 'false');
    expect(confirm).toBeDisabled();
    expect(within(dialog).getByText('先选一个工程')).toBeInTheDocument();

    fireEvent.click(a);
    expect(a).toHaveAttribute('aria-pressed', 'true');
    expect(confirm).toBeEnabled();
  });

  it('tile 入口默认选当前工程（并标出「当前」）', async () => {
    localStorage.setItem(CURRENT_PROJECT_POINTER_KEY, JSON.stringify({ projectId: 'same-b', chartId: 'same-b-1' }));
    renderPage();
    const dialog = await openCopyTile();

    const current = row(dialog, 'same-b');
    expect(current).toHaveAttribute('aria-pressed', 'true');
    expect(row(dialog, 'same-a')).toHaveAttribute('aria-pressed', 'false');
    expect(within(current).getByText('当前')).toBeInTheDocument();
  });

  it('多谱面：chips 最多 4 个，余下 +N 且 title 列全；每枚 chip 的 title 带难度与状态', async () => {
    renderPage();
    const dialog = await openCopyTile();
    const many = row(dialog, 'many');

    const chips = many.querySelectorAll('.pcp-chip:not(.pcp-chip--more)');
    expect(chips).toHaveLength(4);
    expect(chips[0]?.getAttribute('title')).toBe('Expert 30 · 未完成');
    const more = many.querySelector('.pcp-chip--more');
    expect(more?.textContent).toBe('+2');
    expect(more?.getAttribute('title')).toContain('Easy 10');
  });

  it('源工程在弹窗开着时消失：按最新列表投影成未选，主按钮禁用（不拿旧 id 落盘）', () => {
    const ok = async () => ({ ok: true as const });
    const view = (projects: ChartProject[]) => (
      <NewProjectDialog
        initialSource="copy"
        initialCopyFrom="same-a"
        projects={projects}
        onClose={() => {}}
        onCreate={() => {}}
        onCopy={async () => {}}
        onImportOfficial={ok}
        onImportCommunity={ok}
      />
    );
    const { rerender } = renderWithProviders(view(PROJECTS));
    const confirm = screen.getByRole('button', { name: '复制', exact: true });
    expect(confirm).toBeEnabled();
    expect(screen.getByText('将复制「春日影」')).toBeInTheDocument();

    rerender(view(PROJECTS.filter((p) => p.id !== 'same-a')));
    expect(confirm).toBeDisabled();
    expect(screen.getByText('先选一个工程')).toBeInTheDocument();
    expect(screen.queryByText('将复制「春日影」')).toBeNull();
  });
});
