// 官方 / 社区两支导入的页面侧装配（票 08 / 09）：新建弹窗里的「导入」跑完之后的
// 落点（关弹窗 → 切到新工程详情 → 改当前工程）与错误 / 警告口径整块住在这里。
//
// 为什么是 hook 而不是页面里的一段：工程管理页主组件有 500 行拆解纪律
// （tests/static/ProjectDomainLayout）；与 usePublishEntry 同构，页面只留接线。
// 能力层在 officialImport / communityImport，本文件是「带状态的流程入口」。
import { useCallback, useMemo } from 'react';
import { createCommunityTransport, hasCommunityNet } from '../../community/electronTransport';
import type { ProjectMutationStore } from '../../project/ChartProjectRecord';
import { t } from '../../i18n';
import { showToast } from '../../ui/Toast';
import type { CommunityPostSelection } from './components/CommunityPostPanel';
import type { OfficialSongSelection } from './components/OfficialSongPanel';
import type { CommunityImportReply, OfficialImportReply } from './components/ProjectDialogs';
import { createOfficialImportSource, officialApplyErrorText, officialErrorText } from './officialImport';
import { communityApplyErrorText, communityErrorText, createCommunityImportSource } from './communityImport';
import { importChart, isImportCancelled, type ImportResult, type ImportStage } from './chartImport';

export interface ProjectImportsDeps {
  store: ProjectMutationStore;
  /** 落盘在飞编辑（导入前先 flush，与页面其余写路径同口径） */
  flush: () => Promise<void>;
  /** 落账成功后通知工程目录刷新 */
  notify: () => void;
  /** 重读工程列表（让左栏出现新工程） */
  reload: () => Promise<void>;
  /** 把新工程设为当前工程（不跳工作台） */
  setCurrent: (id: string, chartId?: string) => Promise<void>;
  /** 导入成功后的视图落点：关新建弹窗 + 切到新工程详情 */
  onImported: (projectId: string) => void;
}

export interface ProjectImportsEntry {
  /** 社区平台出口（发布弹窗与新建弹窗共用同一份） */
  transport: ReturnType<typeof createCommunityTransport>;
  /** 有没有社区平台出口：静态演示版没有 → 官方 / 社区两支入口整体隐藏 */
  importSources: boolean;
  importOfficial: (
    selection: OfficialSongSelection,
    onStage: (stage: ImportStage) => void,
    signal?: AbortSignal,
  ) => Promise<OfficialImportReply>;
  importCommunity: (
    selection: CommunityPostSelection,
    onStage: (stage: ImportStage) => void,
    signal?: AbortSignal,
  ) => Promise<CommunityImportReply>;
}

export function useProjectImports(deps: ProjectImportsDeps): ProjectImportsEntry {
  const { store, flush, notify, reload, setCurrent, onImported } = deps;
  const transport = useMemo(() => createCommunityTransport(), []); // 导入序列在 chartImport；源工厂只闭包 transport
  const officialImportSource = useMemo(() => createOfficialImportSource(transport), [transport]);
  const communityImportSource = useMemo(() => createCommunityImportSource(transport), [transport]);
  const importSources = hasCommunityNet();

  const finishImportedProject = useCallback(async (projectId: string, chartId: string): Promise<void> => {
    onImported(projectId);
    await reload();
    await setCurrent(projectId, chartId);
  }, [onImported, reload, setCurrent]);

  // 「从官方谱面导入」（票 08 + 14）：留在工程管理页、新工程成为当前工程、不跳工作台。
  const importOfficial = useCallback(async (
    selection: OfficialSongSelection,
    onStage: (stage: ImportStage) => void,
    signal?: AbortSignal,
  ): Promise<OfficialImportReply> => {
    await flush();
    let result: ImportResult;
    try {
      result = await importChart(
        officialImportSource,
        { store, notifyCatalogChanged: notify, onStage, signal },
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
  }, [flush, store, officialImportSource, notify, finishImportedProject]);

  // 「从社区谱面导入」（票 09）：落盘 → 切到新工程详情（落点与官方同口径）。
  const importCommunity = useCallback(async (
    selection: CommunityPostSelection,
    onStage: (stage: ImportStage) => void,
    signal?: AbortSignal,
  ): Promise<CommunityImportReply> => {
    await flush();
    let result: ImportResult;
    try {
      result = await importChart(
        communityImportSource,
        { store, notifyCatalogChanged: notify, onStage, signal },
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
  }, [flush, store, communityImportSource, notify, finishImportedProject]);

  return { transport, importSources, importOfficial, importCommunity };
}
