// 工程管理页（chart-projects 04 / ADR-0015 §2）：一层两个视图。
// 默认工程启动台；点封面进工程详情。保活挂载，用切页快捷键（默认 Alt+1）回来停在离开前那一层。
// 本文件只留：双视图调度 + state / handlers + 弹窗编排；两个视图与弹窗分别住在 components/。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAppNav } from '../../layouts/AppNav';
import { useConfig } from '../../app/ProviderTree';
import { useCommunitySessionStart } from './useCommunitySessionStart';
import { createCommunityTransport, hasCommunityNet } from '../../community/electronTransport';
import { useCurrentProject } from '../../app/providers/CurrentProjectProvider';
import { newChartId, newProjectId, type ChartDifficulty, type ChartProject, type ChartSummary, type ProjectSummary } from '../../project/ChartProject';
import { mutateProject } from '../../project/ChartProjectRecord';
import {
  addChartToProject, applyChartInfoPatch, createBlankProject, deleteChartFromProject, duplicateProject, updateProjectInfo,
} from '../../project/projectCatalog';
import { mostRecentlyOpenedId, sortProjects } from '../../project/projectSort';
import { forgetRememberedChart } from '../../project/projectChartMemory';
import { ChartInfoDialog } from '../../project/ui/ChartInfoDialog';
import { displayProjectName, untitledProjectLabel } from '../../project/ui/projectUi';
import { formatValidationError } from '../../chart/editing/ChartConverter';
import { t } from '../../i18n';
import { trail } from '../../diagnostics/trail';
import ConfirmDialog from '../../ui/ConfirmDialog';
import { showToast } from '../../ui/Toast';
import { deleteProjectNotice } from './projectFormat';
import { moveGridSelection } from './projectGridSelection';
import { EditInfoDialog, NewProjectDialog, type NewSource, type OfficialImportReply } from './components/ProjectDialogs';
import { PublishDialog } from './components/PublishDialog';
import { usePublishEntry } from './usePublishEntry';
import type { OfficialSongSelection } from './components/OfficialSongPanel';
import type { CommunityPostSelection } from './components/CommunityPostPanel';
import { createOfficialImportSource, officialApplyErrorText, officialErrorText } from './officialImport';
import { communityApplyErrorText, communityErrorText, createCommunityImportSource } from './communityImport';
import { importChart, isImportCancelled, type ImportResult, type ImportStage } from './chartImport';
import { ProjectStartView } from './components/ProjectHub';
import { NewProjectButton } from './components/NewProjectButton';
import { ProjectDetail } from './components/ProjectDetail';
import './ProjectsPage.css';

export default function ProjectsPage({ active = true }: { active?: boolean }) {
  const { activePage, setActivePage } = useAppNav();
  const { settings, setProjectSort, setProjectListWidth } = useConfig();
  const {
    projectId, store, catalogEpoch, open, reset, notifyCatalogChanged, flushPersist, waitForRestore,
  } = useCurrentProject();
  // 启动台排序（issue 19 #4）：跨会话沿用，改一次写回设置对象
  const sortKey = settings.projects.sort;
  // `null` = 目录还没读回来（issue 29）：与"一个工程都没有"（`[]`）是两件事，
  // 混用同一个值会让首帧把"未就绪"渲染成 0 工程空态，列表到达后再闪一下换掉。
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [newSource, setNewSource] = useState<NewSource | null>(null);
  const [editing, setEditing] = useState<ProjectSummary | null>(null);
  const [chartForm, setChartForm] = useState<{ project: ProjectSummary; chart: ChartSummary | null } | null>(null);
  // 删除要等用户点头（弹窗是异步的）：待确认的目标先存下，确认键按了才动手
  const [askDelete, setAskDelete] = useState<ProjectSummary | null>(null);
  const [askDeleteChart, setAskDeleteChart] = useState<{ project: ProjectSummary; chart: ChartSummary } | null>(null);
  // 视图切换方向（issue 19 #1）：进详情从右滑入、回主页从左滑入；详情内换工程不重放动画（见视图包裹层 key）
  const [navDir, setNavDir] = useState<'forward' | 'back'>('forward');
  // 社区平台出口（票 07）：静态演示版没有 → 官方 / 社区两支入口整体隐藏（ADR-0011 §1 / 票 12）
  const communityTransport = useMemo(() => createCommunityTransport(), []); // 导入序列在 chartImport；源工厂只闭包 transport
  const officialImportSource = useMemo(() => createOfficialImportSource(communityTransport), [communityTransport]);
  const communityImportSource = useMemo(() => createCommunityImportSource(communityTransport), [communityTransport]);
  const importSources = hasCommunityNet();

  // 社区会话的启动校验（票 10）：有出口才还原加密会话并查一次 me（细节见 hook）
  useCommunitySessionStart(importSources);

  const goDetail = useCallback((id: string) => {
    setNavDir('forward');
    setDetailId(id);
  }, []);

  const goHome = useCallback(() => {
    setNavDir('back');
    setDetailId(null);
  }, []);

  const activeRef = useRef(active);
  activeRef.current = active;
  const enteringWorkspaceRef = useRef(false);

  const reload = useCallback(async () => {
    // 落盘原序入库；展示序在下面按当前排序设置算（issue 19 #4）
    const listed = await store.list();
    setProjects(listed);
    setDetailId((id) => (id && !listed.some((p) => p.id === id) ? mostRecentlyOpenedId(listed) : id));
  }, [store]);

  useEffect(() => {
    if (!activeRef.current || enteringWorkspaceRef.current) { enteringWorkspaceRef.current = false; return; }
    void reload();
  }, [reload, catalogEpoch]);

  // 每次被激活（保活页从隐藏变可见，issue 38）时先 flush 再重读一次。列表的数据源是**工程记录**，
  // 而记录被工作台以 800ms 防抖落盘——防抖那笔落地时**不通知目录**，切页也不 flush：只靠
  // catalogEpoch 的话，从工作台回来看到的还是"上次进来那一刻"的快照（正好晚一次导航）。
  // 唯一会把工作台编辑刷进本页的 notifyCatalogChanged 发生在**点进工作台那一刻**（setCurrent），
  // 对"这次编辑"鞭长莫及。激活是"用户真的在看它了"的时刻，与 usePreviewScope / useAudioScope
  // 同一个范式（预览页 2026-10-05 验收踩过同一坑：重置谱面后切预览仍见旧音符）。
  // hub 卡片与详情谱面行的音符数同出一个 `projects` state，一处修两边好。
  // 先 flush 再 reload 的次序是这条修法的命门（静态锁 tests/static/ProjectsActiveReload.test.ts）：
  // 不 flush 就读，读到的是防抖窗口前的旧记录。
  const wasActiveRef = useRef(active);
  useEffect(() => {
    if (!(active && !wasActiveRef.current)) {
      wasActiveRef.current = active;
      return;
    }
    wasActiveRef.current = true;
    enteringWorkspaceRef.current = false;
    void (async () => {
      await flushPersist();
      await reload();
    })();
  }, [active, flushPersist, reload]);

  // 整记录读-改-写走唯一写入口（次序：flush → get → fn → save → notify）；
  // reload 是本页自己的下一步，不属记录模块。
  const mutate = useCallback(async (id: string, fn: (p: ChartProject) => ChartProject | null) => {
    const result = await mutateProject(
      { store, flush: flushPersist, notify: notifyCatalogChanged },
      id,
      fn,
    );
    if (result.status === 'saved') await reload();
  }, [flushPersist, store, notifyCatalogChanged, reload]);

  // 「改写当前工程」与「进入工作台」是两件事（ADR-0015 §3 补充 / issue 23 #1）：
  // 前者是状态、后者是跳页。拆开是因为创建 / 复制工程都要改当前工程，却都不该把人
  // 推进工作台（空白新建的谱面连歌曲、难度、封面都没填）。
  // 静态断言（tests/static/WorkspaceEntrySingle.test.ts）：`setActivePage('workspace')`
  // 全仓只允许出现在 enterWorkspace 一处 —— 别再把它和 setCurrent 绑回一起。
  const setCurrent = useCallback(async (id: string, chartId?: string) => {
    await flushPersist();
    await open(id, chartId, { notifyCatalog: true });
  }, [flushPersist, open]);

  const enterWorkspace = useCallback(async (id: string, chartId?: string) => {
    const switchingProject = id !== projectId;
    enteringWorkspaceRef.current = true;
    try {
      await setCurrent(id, chartId);
      if (!switchingProject) await waitForRestore(id, chartId);
      setActivePage('workspace');
    } catch (err) {
      enteringWorkspaceRef.current = false;
      if (activeRef.current) void reload();
      throw err;
    }
  }, [projectId, setCurrent, waitForRestore, setActivePage, reload]);

  // 删除工程本体：确认那一步在弹窗里，走到这里就是真的删
  const deleteProject = useCallback(async (p: ProjectSummary) => {
    await flushPersist();
    if ((await store.get(p.id))?.charts.some((chart) => chart.pendingPublish)) {
      showToast(t('projects.publish.recovery.pending'), 'warn');
      return;
    }
    const wasCurrent = projectId === p.id;
    await store.delete(p.id);
    forgetRememberedChart(p.id);
    if (wasCurrent) reset();
    notifyCatalogChanged();
    await reload();
  }, [flushPersist, projectId, store, reset, notifyCatalogChanged, reload]);

  const deleteChart = useCallback(async (project: ProjectSummary, chart: ChartSummary) => {
    await mutate(project.id, (p) => {
      const result = deleteChartFromProject(p, chart.id);
      if (!result.ok) {
        showToast(t(result.reason === 'pending' ? 'projects.publish.recovery.pending' : 'projects.deleteLastChart'), 'warn');
        return null;
      }
      return result.project;
    });
  }, [mutate]);

  // 创建 / 复制工程的统一落点（issue 23 #1/#3）：留在工程详情页、把新工程设为当前工程、
  // 视图切到它，都不跳工作台。视图切换直接改 detailId 而不走 goDetail —— goDetail 会置
  // navDir='forward' 播一次滑入，而"详情内换工程"本就不该重放动画（票 19 #1 的锁测）。
  const goDetailKeepAnimation = useCallback((id: string) => { setDetailId(id); }, []);
  const createBlank = useCallback(async (input: { name: string; artist: string; diff: ChartDifficulty }) => {
    await flushPersist();
    const now = Date.now();
    const project = createBlankProject({
      id: newProjectId(),
      chartId: newChartId(),
      now,
      name: input.name,
      artist: input.artist,
      diff: input.diff,
    });
    await store.save(project);
    trail.record({ module: 'project', action: 'save', result: 'ok', meta: { projectId: project.id } }); notifyCatalogChanged();
    setNewSource(null);
    goDetailKeepAnimation(project.id);
    await setCurrent(project.id, project.charts[0].id);
  }, [flushPersist, store, notifyCatalogChanged, goDetailKeepAnimation, setCurrent]);

  const copyProject = useCallback(async (fromId: string) => {
    await flushPersist();
    const src = await store.get(fromId);
    if (!src) return;
    const now = Date.now();
    // 副本编号要看全部现有工程名（issue 19 #6）：以存储为准，避免弹窗开着时列表已经变了
    const taken = (await store.list()).map((p) => displayProjectName(p));
    const copy = duplicateProject(src, {
      id: newProjectId(),
      chartIds: src.charts.map(() => newChartId()),
      now,
    }, untitledProjectLabel(), taken);
    await store.save(copy, src.liveBgName?.trim() ? { liveBgCopyFrom: src.id } : undefined);
    trail.record({ module: 'project', action: 'save', result: 'ok', meta: { projectId: copy.id } }); notifyCatalogChanged();
    setNewSource(null);
    goDetailKeepAnimation(copy.id);
    // 与创建同口径：切视图 + 改当前工程都做，但不跳工作台。
    // reload() 只为让左栏出现副本 —— 少了它副本会静默出现在下次刷新后。
    await reload();
    await setCurrent(copy.id, copy.charts[0]?.id);
  }, [flushPersist, store, notifyCatalogChanged, goDetailKeepAnimation, reload, setCurrent]);

  const finishImportedProject = useCallback(async (projectId: string, chartId: string): Promise<void> => {
    setNewSource(null);
    goDetailKeepAnimation(projectId);
    await reload();
    await setCurrent(projectId, chartId);
  }, [goDetailKeepAnimation, reload, setCurrent]);

  // 「从官方谱面导入」（票 08 + 14）：留在工程管理页、新工程成为当前工程、不跳工作台。
  const importOfficial = useCallback(async (
    selection: OfficialSongSelection,
    onStage: (stage: ImportStage) => void,
    signal?: AbortSignal,
  ): Promise<OfficialImportReply> => {
    await flushPersist();
    let result: ImportResult;
    try {
      result = await importChart(
        officialImportSource,
        { store, notifyCatalogChanged, onStage, signal },
        { song: selection.song, detail: selection.detail, withChart: selection.withChart, diff: selection.diff },
      );
    } catch (error) {
      if (isImportCancelled(error)) return { ok: false, message: '', cancelled: true };
      return { ok: false, message: officialErrorText(error) };
    }
    if (!result.ok) {
      if (result.reason === 'cancelled') return { ok: false, message: '', cancelled: true };
      return { ok: false, message: result.reason === 'apply' ? officialApplyErrorText(result.errors) : officialErrorText(result.error) };
    }
    const warnings: string[] = [];
    if (result.chartDegraded) warnings.push(t('projects.official.warn.chartFallback'));
    if (result.audioDegraded) warnings.push(t('projects.official.warn.audioFallback'));
    if (result.coverStatus === 'missing') warnings.push(t('projects.official.warn.coverMissing'));
    else if (result.coverStatus === 'failed') warnings.push(t('projects.official.warn.coverFailed'));
    await finishImportedProject(result.project.id, result.chartId);
    if (warnings.length > 0) showToast(warnings.join('\n'), 'warn');
    return { ok: true, warnings };
  }, [flushPersist, store, officialImportSource, notifyCatalogChanged, finishImportedProject]);

  // 「从社区谱面导入」（票 09）：落盘 → 切到新工程详情（落点与官方同口径）。
  const importCommunity = useCallback(async (
    selection: CommunityPostSelection,
    onStage: (stage: ImportStage) => void,
    signal?: AbortSignal,
  ): Promise<OfficialImportReply> => {
    await flushPersist();
    let result: ImportResult;
    try {
      result = await importChart(
        communityImportSource,
        { store, notifyCatalogChanged, onStage, signal },
        { post: selection.post, song: selection.song, detail: selection.detail, withChart: selection.withChart },
      );
    } catch (error) {
      if (isImportCancelled(error)) return { ok: false, message: '', cancelled: true };
      return { ok: false, message: communityErrorText(error) };
    }
    if (!result.ok) {
      if (result.reason === 'cancelled') return { ok: false, message: '', cancelled: true };
      return { ok: false, message: result.reason === 'apply' ? communityApplyErrorText(result.errors) : communityErrorText(result.error) };
    }
    const warnings: string[] = [];
    if (result.audioDegraded) warnings.push(t('projects.community.warn.audioFallback'));
    if (result.coverStatus === 'missing') warnings.push(t('projects.community.warn.coverMissing'));
    else if (result.coverStatus === 'failed') warnings.push(t('projects.community.warn.coverFailed'));
    await finishImportedProject(result.project.id, result.chartId);
    if (warnings.length > 0) showToast(warnings.join('\n'), 'warn');
    return { ok: true, warnings };
  }, [flushPersist, store, communityImportSource, notifyCatalogChanged, finishImportedProject]);

  // 发布（票 11/42）：入口状态与编排在 usePublishEntry（页面 500 行纪律），这里只挂 hook
  const publish = usePublishEntry({
    store, transport: communityTransport, flush: flushPersist, notify: notifyCatalogChanged, reload,
  });

  // 展示序 = 用户选的排序；hero 锚 = 排序头活派生（issue 40 定案 A：时间键取该键的头、
  // 其余键回落最近打开），手动浏览焦点在排序切换 / 打开工程时让位（见 ProjectStartView）
  const list = useMemo(() => sortProjects(projects ?? [], sortKey, untitledProjectLabel()), [projects, sortKey]);
  // 目录就绪 = list() 至少回来过一次（issue 29）：未就绪时不显示空态、也不显示 0 计数
  const catalogReady = projects !== null;

  // 详情页左栏 ↑↓ 翻看（issue 23 #4，2026-09-28 修订）。口径：
  //   - **只翻看**（只切 `detailId`），**永不碰当前工程** —— "把 ↑↓ 接到当前工程上"
  //     是「当前工程怎么切换」的交互模型问题，归票 24，不在这里顺手加。
  //   - Enter / 双击仍 = 进工作台（enterWorkspace），与 hub 一致。
  //   - 导航顺序必须用**展示序 `list`**（sortProjects 排过的），不是 store 原始序 `projects`：
  //     左栏渲染的是 `list`，用 `projects` 去找相邻项会算错邻居 —— 表现为"切到一个工程后
  //     就没法继续移动/来回横跳"（2026-09-28 用户报「↑↓ 行为非常诡异」的根因）。
  //   - `wrap: true` 首尾循环（用户 2026-09-28 拍板）：走到底再按同方向绕回另一端。
  //   - 只响应 ↑↓；←→ 在单列列表里无意义，直接忽略（不吞键）。
  //   - 守卫照抄 hub 那份（仅 activePage=projects / 弹窗或菜单开着不响应 / 输入框放行）。
  //   - 本 effect 只在详情视图挂载（detailId 非空才渲染这条分支），与 hub 那份天然互斥。
  //   - 必须声明在 `list` 之后（依赖它；提到前面会 TDZ 报错）。
  useEffect(() => {
    if (activePage !== 'projects' || !detailId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const key = e.key;
      if (key !== 'ArrowUp' && key !== 'ArrowDown') return;
      if (list.length === 0) return;
      if (document.querySelector('.dialog__scrim, .is-portaled')) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      const next = moveGridSelection(list, detailId, key, 1, { wrap: true });
      if (!next || next === detailId) return;
      e.preventDefault();
      setDetailId(next);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activePage, detailId, list]);
  // issue 09：有工程（哪怕全已完成）横幅常显；issue 14：横幅内容由 ProjectStartView 的
  // selectedId 驱动（默认选中 = 最近打开，Q11），resume 兜底不再参与。

  const dialogs = (
    <>
      {newSource && (
        <NewProjectDialog
          initialSource={newSource}
          projects={list}
          onClose={() => setNewSource(null)}
          onCreate={(input) => void createBlank(input)}
          onCopy={(id) => void copyProject(id)}
          onImportOfficial={importOfficial}
          onImportCommunity={importCommunity}
          transport={communityTransport}
          importSources={importSources}
        />
      )}
      {editing && (
        <EditInfoDialog
          project={editing}
          onClose={() => setEditing(null)}
          onSave={(patch) => {
            void mutate(editing.id, (p) => updateProjectInfo(p, patch));
            setEditing(null);
          }}
          onOpenAudio={() => {
            setActivePage('audio', { scope: { projectId: editing.id } });
            setEditing(null);
          }}
        />
      )}
      {askDelete && (
        <ConfirmDialog
          title={t('projects.confirmDeleteTitle', { name: displayProjectName(askDelete) })}
          message={deleteProjectNotice(askDelete)}
          confirmLabel={t('ui.delete')}
          onConfirm={() => {
            const target = askDelete;
            setAskDelete(null);
            void deleteProject(target);
          }}
          onCancel={() => setAskDelete(null)}
        />
      )}
      {askDeleteChart && (
        <ConfirmDialog
          title={t('projects.deleteChartConfirm')}
          message={t('projects.deleteChartNotice')}
          confirmLabel={t('ui.delete')}
          onConfirm={() => {
            const { project, chart } = askDeleteChart;
            setAskDeleteChart(null);
            void deleteChart(project, chart);
          }}
          onCancel={() => setAskDeleteChart(null)}
        />
      )}
      {chartForm && (
        <ChartInfoDialog
          project={chartForm.project}
          chart={chartForm.chart}
          onClose={() => setChartForm(null)}
          onAdd={(input) => {
            void (async () => {
              const result = await mutateProject(
                { store, flush: flushPersist, notify: notifyCatalogChanged },
                chartForm.project.id,
                (loaded) => {
                  const applied = addChartToProject(loaded, input, { chartId: newChartId(), now: Date.now() });
                  if (!applied.ok) {
                    const err = applied.errors[0];
                    showToast(t('projects.applyFail', { message: err ? formatValidationError(err) : 'invalid' }), 'danger');
                    return null;
                  }
                  return applied.project;
                },
              );
              if (result.status === 'saved') {
                setChartForm(null);
                await reload();
              }
            })();
          }}
          onUpdate={(patch) => {
            void mutate(chartForm.project.id, (p) => applyChartInfoPatch(p, chartForm.chart!.id, patch, Date.now()));
            setChartForm(null);
          }}
        />
      )}
      {/* 发布弹窗（票 11/42）：就地编辑与页面跳转由 publish 收敛 */}
      {publish.target && (
        <PublishDialog
          key={`${publish.target.project.id}:${publish.target.chart.id}`}
          {...publish.target}
          onClose={publish.close}
          onPublish={publish.run} onEdit={publish.runEdit}
          onRecover={publish.recover} recovery={publish.recovery}
          onUpdateProject={publish.updateProject}
          onOpenAudio={() => setActivePage('audio', { scope: { projectId: publish.target!.project.id } })}
        />
      )}
    </>
  );

  const newButton = <NewProjectButton onNew={setNewSource} canCopy={list.length > 0} importSources={importSources} />;
  const handleCopyProject = useCallback((id: string) => { void copyProject(id); }, [copyProject]);

  const hub = (
    <ProjectStartView
      list={list}
      ready={catalogReady}
      currentId={projectId}
      sort={sortKey}
      onSort={setProjectSort}
      onDetail={goDetail}
      onOpen={enterWorkspace}
      onNew={setNewSource}
      onEdit={setEditing}
      onCopy={handleCopyProject}
      onDelete={setAskDelete}
      importSources={importSources}
    />
  );

  const sel = detailId ? list.find((p) => p.id === detailId) ?? list[0] : undefined;
  if (sel) {
    return (
      <div className="pm-root">
        <div key="detail" className={`pm-view pm-view--${navDir}`}>
          <ProjectDetail
            list={list}
            sel={sel}
            currentId={projectId}
            listWidth={settings.layout.projectList.width}
            onListWidthChange={setProjectListWidth}
            newButton={newButton}
            sort={sortKey}
            onHome={goHome}
            onSelect={goDetail}
            onOpen={enterWorkspace}
            onEdit={setEditing}
            onDelete={setAskDelete}
            onChartForm={setChartForm}
            onDeleteChart={setAskDeleteChart}
            onOpenAudio={() => setActivePage('audio', { scope: { projectId: sel.id } })}
            onPreviewChart={(chartId) => setActivePage('preview', { scope: { projectId: sel.id, chartId } })}
            onPublishChart={(chart) => publish.open(sel, chart)}
            mutate={mutate}
          />
        </div>
        {dialogs}
      </div>
    );
  }

  return (
    <div className="pm-root">
      <div key="hub" className={`pm-view pm-view--${navDir}`}>
        {hub}
      </div>
      {dialogs}
    </div>
  );
}
