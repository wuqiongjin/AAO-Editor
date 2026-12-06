// 工作台谱面切换器（chart-projects 05 / ADR-0015）：面包屑下拉「工程名称 / 当前谱面 ▾」。
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Copy, Eye, FolderOpen, Lock, Music2, Pencil, Plus } from 'lucide-react';
import { useAppNav } from '../../layouts/AppNav';
import { useCurrentProject } from '../../app/providers/CurrentProjectProvider';
import {
  newChartId,
  summarizeProject,
  type ChartProject,
  type ChartSummary,
  type ProjectSummary,
} from '../../project/ChartProject';
import { mutateProject } from '../../project/ChartProjectRecord';
import {
  addChartToProject,
  chartEffectiveTitle,
  chartSwitchLabel,
  DIFF_COLORS,
  DIFF_NAMES,
  DIFF_SHORT,
  diffPillLabel,
  applyChartInfoPatch,
  duplicateChartInProject,
} from '../../project/projectCatalog';
import { isChartReadonly } from '../../project/chartReadonlyGate';
import { chartStatus, pickCurrentChart } from '../../project/workspaceProject';
import { formatValidationError, type ValidationError } from '../../chart/editing/ChartConverter';
import { useOncePrewarmLayout, useWorkspacePrewarmEnabled, useWorkspacePrewarmMount } from './WorkspacePrewarmContext';
import { statusLabel } from '../projects/projectFormat';
import { t } from '../../i18n';
import { showToast } from '../../ui/Toast';
import { useDismissOnOutside } from '../../ui/useDismissOnOutside';
import { ChartInfoDialog } from '../../project/ui/ChartInfoDialog';
import {
  ChartStatusIcon,
  displayProjectName,
  ProjectMenuItem,
  untitledProjectLabel,
} from '../../project/ui/projectUi';
// 菜单壳（票 288：已从 ProjectsPage.css 下沉到 ui.css）
import '../../ui/ui.css';
import './ChartSwitcher.css';

export default memo(function ChartSwitcher() {
  const { setActivePage } = useAppNav();
  const {
    projectId, chartId, store, catalogEpoch, open, notifyCatalogChanged, flushPersist, waitForRestore,
  } = useCurrentProject();
  const restoreEnabled = useWorkspacePrewarmEnabled();
  const [project, setProject] = useState<ProjectSummary | null>(null);
  const [openMenu, setOpenMenu] = useState(false);
  const [chartInfo, setChartInfo] = useState<{ chart: ChartSummary | null } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const { shouldMount, prewarmMounted } = useWorkspacePrewarmMount(openMenu);

  const computePos = useCallback(() => {
    if (!btnRef.current) return;
    const r = btnRef.current.getBoundingClientRect();
    const next = { top: r.bottom + 4, left: r.left };
    setPos((prev) => (prev.top === next.top && prev.left === next.left ? prev : next));
  }, []);

  useOncePrewarmLayout(prewarmMounted, panelRef, openMenu, computePos, Boolean(project));

  useEffect(() => {
    setOpenMenu(false);
    setChartInfo(null);
  }, [projectId]);

  useEffect(() => {
    if (!projectId) {
      setProject(null);
      return;
    }
    if (!restoreEnabled) return;
    let cancelled = false;
    void store.getSummary(projectId).then((loaded) => {
      if (!cancelled && loaded) setProject(loaded);
    });
    return () => { cancelled = true; };
  }, [projectId, chartId, catalogEpoch, store, restoreEnabled]);

  // 整记录读-改-写走唯一写入口（次序：flush → get → fn → save → notify）；
  // setProject / open 是本组件自己的下一步。
  const mutate = useCallback(async (
    fn: (p: ChartProject) => ChartProject | null,
    thenChartId?: string,
  ): Promise<ChartProject | null> => {
    if (!projectId) return null;
    const result = await mutateProject(
      { store, flush: flushPersist, notify: notifyCatalogChanged },
      projectId,
      fn,
    );
    if (result.status !== 'saved') return null;
    setProject(summarizeProject(result.project));
    if (thenChartId) {
      await open(projectId, thenChartId);
      await waitForRestore(projectId, thenChartId);
    }
    return result.project;
  }, [projectId, flushPersist, store, notifyCatalogChanged, open, waitForRestore]);

  const selectChart = useCallback(async (id: string) => {
    if (!projectId || id === chartId) return;
    await flushPersist();
    await open(projectId, id);
    await waitForRestore(projectId, id);
  }, [projectId, chartId, flushPersist, open, waitForRestore]);

  const copyChart = useCallback(async () => {
    if (!project || !chartId) return;
    const copyId = newChartId();
    await mutate((p) => duplicateChartInProject(p, chartId, { chartId: copyId, now: Date.now() }, untitledProjectLabel()), copyId);
  }, [project, chartId, mutate]);

  const closeMenu = useCallback(() => setOpenMenu(false), []);
  useDismissOnOutside(openMenu, closeMenu, [btnRef, panelRef]);
  useEffect(() => {
    if (!openMenu) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      closeMenu();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [openMenu, closeMenu]);

  if (!project) return null;
  const cur = pickCurrentChart(project, chartId);
  const uploaded = chartStatus(cur) === 'uploaded';
  const readonly = isChartReadonly(cur);
  const switchLabel = chartSwitchLabel(project.name, cur, untitledProjectLabel());
  const pillLabel = diffPillLabel(cur.diff, cur.level);
  const currentTitle = readonly
    ? `${switchLabel} · ${t(cur.pendingPublish ? 'projects.publish.recovery.pending' : 'workspace.switcher.uploaded')}`
    : switchLabel;
  const crumbTitle = `${displayProjectName(project)} · ${t('workspace.switcher.crumbTitle')}`;

  const toggle = () => {
    if (!openMenu) computePos();
    setOpenMenu((v) => !v);
  };

  return (
    <div className="chart-switcher">
      <button
        type="button"
        className="chart-switcher__crumb"
        title={crumbTitle}
        onClick={() => setActivePage('projects')}
      >
        <span className="chart-switcher__crumb-name">{displayProjectName(project)}</span>
      </button>
      <span className="pp-muted">/</span>
      <button ref={btnRef} type="button" className="chart-switcher__current" title={currentTitle} aria-expanded={openMenu} aria-haspopup="listbox" onClick={toggle}>
        <span className="pp-pill__diff" style={{ background: DIFF_COLORS[cur.diff] }}>{pillLabel}</span>
        <span className="chart-switcher__current-name">{switchLabel}</span>
        {readonly && <Lock size={12} className="chart-switcher__lock" aria-hidden />}
        <ChevronDown size={14} className={`chart-switcher__caret${openMenu ? ' is-open' : ''}`} aria-hidden />
      </button>
      {shouldMount && createPortal(
        <div
          ref={panelRef}
          className="pp-menu__panel is-portaled chart-switcher__panel"
          style={{ top: pos.top, left: pos.left }}
          hidden={!openMenu}
        >
            <div className="chart-switcher__label">{t('workspace.switcher.listLabel', { count: project.charts.length })}</div>
            {project.charts.map((c) => (
              <button
                key={c.id}
                type="button"
                className={`chart-switcher__row${c.id === cur.id ? ' is-active' : ''}`}
                onClick={() => { void selectChart(c.id); setOpenMenu(false); }}
              >
                <span className="pp-pill__diff" style={{ background: DIFF_COLORS[c.diff] }}>{DIFF_SHORT[c.diff]}</span>
                <span className="chart-switcher__title">
                  {chartEffectiveTitle(project.name, c.title, untitledProjectLabel())}
                  <small className="pp-muted">
                    {t('workspace.switcher.rowMeta', {
                      diff: DIFF_NAMES[c.diff],
                      level: c.level ?? '–',
                      count: c.noteCount,
                    })}
                  </small>
                </span>
                <span className={`pp-badge pp-badge--${c.pendingPublish ? 'pending' : chartStatus(c)}`}>
                  <ChartStatusIcon chart={c} size={11} />{statusLabel(c)}
                </span>
              </button>
            ))}
            <div className="chart-switcher__sep" />
            <ProjectMenuItem icon={<Copy size={14} />} label={t('workspace.switcher.copyCurrent')} note={t('workspace.switcher.copyNote')} onClick={() => { void copyChart(); setOpenMenu(false); }} />
            <ProjectMenuItem
              icon={<Pencil size={14} />}
              label={t('workspace.switcher.editCurrent')}
              disabled={readonly}
              note={cur.pendingPublish ? t('projects.publish.recovery.pending') : uploaded ? t('projects.editChartDisabled') : undefined}
              onClick={() => { if (!readonly) { setChartInfo({ chart: cur }); setOpenMenu(false); } }}
            />
            <ProjectMenuItem icon={<Plus size={14} />} label={t('projects.addChart')} onClick={() => { setChartInfo({ chart: null }); setOpenMenu(false); }} />
            {/* 音频管理入口（票 15 定案 5）：不带作用域 = 去当前工程的音频页（与左栏「音频」同义），
                留在这里是因为"我要管这个工程的音频"这个念头发生在工作台里。 */}
            <ProjectMenuItem icon={<Music2 size={14} />} label={t('workspace.switcher.manageAudio')} onClick={() => { setOpenMenu(false); setActivePage('audio'); }} />
            {/* 预览入口（ADR-0016 §4 / chart-preview 02）：**带作用域**跳过去 —— 预览页作用到
                「这个工程 + 当前这张谱面」，当前工作台/当前工程都不被切走（票 22 定案 2）。 */}
            <ProjectMenuItem
              icon={<Eye size={14} />}
              label={t('workspace.switcher.preview')}
              onClick={() => {
                setOpenMenu(false);
                setActivePage('preview', { scope: { projectId: project.id, chartId: cur.id } });
              }}
            />
            <ProjectMenuItem icon={<FolderOpen size={14} />} label={t('workspace.switcher.back')} onClick={() => { setOpenMenu(false); setActivePage('projects'); }} />
          </div>,
        document.body,
      )}
      {chartInfo && (
        <ChartInfoDialog
          project={project}
          chart={chartInfo.chart}
          onClose={() => setChartInfo(null)}
          onAdd={(input) => {
            const id = newChartId();
            void (async () => {
              let applyErrors: ValidationError[] | null = null;
              const next = await mutate((p) => {
                const result = addChartToProject(p, input, { chartId: id, now: Date.now() });
                if (!result.ok) {
                  applyErrors = result.errors;
                  return null;
                }
                return result.project;
              }, id);
              if (applyErrors) {
                const err = applyErrors[0];
                showToast(t('projects.applyFail', { message: err ? formatValidationError(err) : 'invalid' }), 'danger');
                return;
              }
              if (next) setChartInfo(null);
            })();
          }}
          onUpdate={(patch) => {
            void mutate((p) => applyChartInfoPatch(p, chartInfo.chart!.id, patch, Date.now()));
            setChartInfo(null);
          }}
        />
      )}
    </div>
  );
});
