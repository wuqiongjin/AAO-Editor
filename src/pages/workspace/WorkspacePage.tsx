import React, { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { Lock, Copy, X, LoaderCircle } from 'lucide-react';
import WorkspaceTopBar from './WorkspaceTopBar';
import WorkspaceToolRail from './WorkspaceToolRail';
import PatternLibraryDrawer from './PatternLibraryDrawer';
import CurveOptionsCapsule from './CurveOptionsCapsule';
import PatternPastePill from './PatternPastePill';
import MirrorOptionsCapsule from './MirrorOptionsCapsule';
import CurveApplyChip from './CurveApplyChip';
import ChartMinimap from './ChartMinimap';
import { MINIMAP_WIDTH } from '../../chart/minimap/minimapMapping';
import './WorkspacePage.css';
import { ChartCodeEditorProvider, useChartCodeEditor } from '../../chart/components/code-editor/ChartCodeEditorProvider';
import FinalVirtualCanvas, { type FinalVirtualCanvasHandle } from '../../chart/components/canvas/FinalVirtualCanvas';
import { formatKey, type FunctionId } from '../../settings/ShortcutConfig';
import WorkspacePlayBar from './WorkspacePlayBar';
import PlaybackRate from '../../playback/PlaybackRate';
import { getPlaybackRate, usePlaybackRate } from '../../playback/playbackRateState';
import {
  PLAYBACK_SHORTCUT_IDS,
  SEEK_SHORTCUT_IDS,
  stepAudioVolume,
  stepPlaybackRatePreset,
  stepSeekSeconds,
} from '../../playback/playbackShortcuts';
import PlaybackMarkerButton from '../../playback/PlaybackMarkerButton';
import { useEditing, useUI, useConfig, usePlaybackState, useAudioSession, useCurrentProject } from '../../app/ProviderTree';
import { useAudioBridge } from '../../audio/useAudioBridge';
import { useChartViewSession, OVERLAY_SCROLLBAR_SLOT_WIDTH } from '../../playback/useChartViewSession';
import { useChartProjectPersistence } from '../../project/useChartProjectPersistence';
import { useShortcutDispatch } from '../../settings/useShortcutDispatch';
import { resolveEscapeTarget } from '../../chart/editing/CanvasGesture';
import { hasNonZeroSubBeat } from '../../chart/editing/ChartEndBounds';
import { stepBeatSnap, cycleBeatSnap } from '../../chart/editing/BeatSnap';
import { isChartReadonly, isChartEditFunction } from '../../project/chartReadonlyGate';
import { isProjectAudioLocked } from '../../project/workspaceProject';
import { duplicateChartInProject } from '../../project/projectCatalog';
import { mutateProject } from '../../project/ChartProjectRecord';
import { newChartId, type ChartProject } from '../../project/ChartProject';
import { untitledProjectLabel } from '../../project/ui/projectUi';
import { useAppNav } from '../../layouts/AppNav';
import type { ProjectAudioDeps } from '../../audio/projectAudio';
import AudioAnomalyBanner from './AudioAnomalyBanner';
import { useAudioAnomaly } from './useAudioAnomaly';
import { usePatternLibrary } from '../../patterns/usePatternLibrary';
import { useSaveSelectionPattern } from './useSaveSelectionPattern';
import { t } from '../../i18n';
import { CrashBoundaryHost } from '../../diagnostics/CrashBoundary';
import { WorkspacePaintPrewarmContext, WorkspacePrewarmContext, useOncePrewarmLayout } from './WorkspacePrewarmContext';
import { WorkspaceChartHeightContext } from './useCapsuleMaxHeight';
import Dialog from '../../ui/Dialog';
import ActionBtn from '../../ui/ActionBtn';

const NOOP = () => {};
const preventShieldPointer = (e: React.SyntheticEvent) => { e.preventDefault(); };

/** 工作台激活就绪态下预热一次通用弹窗壳（Dialog）样式与 GPU 光栅缓存，完成后立即卸载 */
function WorkspaceDialogPrewarm({ active }: { active: boolean }) {
  const { target } = useChartCodeEditor();
  const [warmed, setWarmed] = useState(false);
  const scrimRef = useRef<HTMLDivElement>(null);
  const ready = active && !warmed && target === null;
  const onDone = useCallback(() => setWarmed(true), []);
  useOncePrewarmLayout(ready, scrimRef, false, undefined, ready, onDone);
  if (!ready) return null;
  return (
    <Dialog
      size="lg"
      hidden
      scrimRef={scrimRef}
      onClose={NOOP}
      title={t('chartCode.full')}
      footer={<ActionBtn onClick={NOOP}>{t('chartCode.close')}</ActionBtn>}
    >
      <div className="chart-code-modal__editor" />
    </Dialog>
  );
}

interface EditorProps {
  /** issue 28 页面壳表面契约（Q16）：false 时暂停播放并抑制全局输入 */
  active?: boolean;
}

/**
 * 片段库抽屉开合后的守卫时长（ms）：开合瞬间画布列宽跳变，期间渲染面测量进入实时模式（逐帧提交），
 * 免得合并器节流窗口里画布缓冲被 CSS 拉伸、轨道"瞬间偏宽再回弹"。见 SurfaceSizeMerger.live。
 */
const DRAWER_TOGGLE_GUARD_MS = 320;

/**
 * Editor（架构深化评审候选 2 收口 + 候选 4 收口 + ADR-0003 §7）：只保留【布局 + 分发】职责。
 * 谱面视口装配（渲染面 / 几何 / 滚动重锚 / 播放 RAF）收进 useChartViewSession（候选 4）：
 *   - 谱面视口会话 → useChartViewSession
 *   - 音频桥接     → useAudioBridge
 *   - 持久化       → useChartProjectPersistence
 *   - 快捷键       → useShortcutDispatch
 * 外壳件（票 183）：WorkspaceToolRail / WorkspaceTopBar / PatternLibraryDrawer 各自直读 hooks。
 * 子组件按域直读 hooks；此处只剩：消费四域、串联视口会话与聚焦 hook、布局 JSX。
 */
const Editor: React.FC<EditorProps> = ({ active = true }) => {
  // 四域消费（子组件已按域直读，此处仅取 Editor 串联所需）
  const editing = useEditing();
  const ui = useUI();
  const config = useConfig();
  // issue 232：消费 usePlaybackState()，不消费 80ms 高频更新的 currentSeconds，避免播放期整页重渲染
  const playback = usePlaybackState();

  // issue 73：paste 已从本处移除 —— 粘贴的唯一入口是画布（工具单击 / execPaste），
  // 避免再有一条绕过矩阵、没有末端校验的粘贴通路。
  const { notes, selectedItems, setSelectedItems, clipboard, undo, redo, resetNotes, chartCodeFidelity } = editing;
  const { armedTool, setArmedTool, scale, beatDisplay, setBeatDisplay } = ui;
  const { settings, setPatternDrawer, setAudioVolume, setMirrorMode } = config;
  const drawerOpen = settings.layout.patternDrawer.open;
  const shortcutConfig = settings.shortcuts;
  const {
    setIsPlaying, setCanPlay,
    setCurrentSeconds,
    duration: ctxDuration, setDuration: setCtxDuration,
    // 播放条（issue 22 / issue 232）props 化的数据入口：isPlaying / canPlay 由页面从 PlaybackContext
    // 取出后显式传入（组件不再直读 context）；主音量（票 60）改从 settings 直读，不进本 Context
    isPlaying: ctxIsPlaying,
    canPlay,
    markerSeconds,
    setMarker,
  } = playback;

  // 谱面画布容器 + 画布句柄 ref（候选 4：会话的 DOM 锚点，页面只负责挂到 JSX / 传进会话）
  const chartAreaRef = useRef<HTMLDivElement>(null);
  const virtualCanvasRef = useRef<FinalVirtualCanvasHandle>(null);

  // 渲染面测量实时门控（候选 2 语义原样保留，由会话经 live 注入 useSurfaceSize）：
  // 开合片段库抽屉或拖宽抽屉期间，令测量逐帧提交，使画布缓冲始终贴合容器实时宽度——
  // 否则合并器节流窗口里缓冲被 CSS 拉伸，轨道出现"瞬间偏宽再回弹"。窗口 resize 不触发此门控，保留原节流。
  // 抽屉宽度只注入**用户值**：视口夹取交给 CSS 的 `max-width: 32vw`（issue 87 口径，瞬时生效）。
  const drawerResizingRef = useRef(false);
  const onDrawerResizingChange = useCallback((resizing: boolean) => { drawerResizingRef.current = resizing; }, []);
  const drawerAnimUntilRef = useRef(0);
  const prevDrawerOpenRef = useRef(drawerOpen);
  if (prevDrawerOpenRef.current !== drawerOpen) {
    prevDrawerOpenRef.current = drawerOpen;
    drawerAnimUntilRef.current = performance.now() + DRAWER_TOGGLE_GUARD_MS;
  }
  const surfaceLive = useCallback(
    () => drawerResizingRef.current || performance.now() < drawerAnimUntilRef.current,
    [],
  );

  // === 音频会话深模块（架构深化评审候选 3 收口） ===
  // session 是单一接缝：拥有 engine + 音频文件 + 时长 + keySet + seVolume + persist 钩子。
  // useAudioSession() 返回 [snapshot, session]，snapshot 驱动响应式，session 调方法。
  const [audioSnap, audioSession] = useAudioSession();
  // 引擎：session 单例，跨页面保活期间不重建
  const engine = audioSession.getEngine();

  // 倍速（chart-preview 58）：值是 `src/playback` 的共享内存单点，两处播放条都读它；
  // 工作台这一侧把它转发到自己的引擎（AudioSession → AudioEngine）—— 即便值是从预览侧改的，
  // 这个订阅同样会把它同步过来。不另起时钟、不另算秒，倍速只经引擎一处缩放。
  const [rate, setRate] = usePlaybackRate();
  useEffect(() => {
    audioSession.setPlaybackRate(rate);
  }, [rate, audioSession]);

  // === 谱面视口会话（架构深化评审候选 4 收口） ===
  // 渲染面 / 几何 / 滚动重锚 / 播放 RAF 收进 src/playback/useChartViewSession.ts —— 工作台与
  // 将来的预览页 consume 同一 interface。播放头秒数与播放状态仍写回 PlaybackContext（唯一真相源），
  // 会话不持第二份（见会话头注）。
  const judgeLineOffsetRatio = settings.display.judgeLineOffsetRatio ?? 0;
  const minimapEnabled = settings.display.minimap !== false;
  const setSessionChartDuration = useCallback((sec: number) => audioSession.setChartDuration(sec), [audioSession]);
  const viewSession = useChartViewSession({
    containerRef: chartAreaRef,
    canvasRef: virtualCanvasRef,
    notes,
    chartDuration: ctxDuration,
    verticalRatio: settings.display.verticalRatio,
    scale,
    engine,
    live: surfaceLive,
    active,
    onSecondsChange: setCurrentSeconds,
    onPlayingChange: setIsPlaying,
    onChartDurationChange: setSessionChartDuration,
    judgeLineOffsetRatio,
    rightReservedWidth: minimapEnabled ? MINIMAP_WIDTH : 0,
  });
  const { surface, geometry, virtualHeight, isPlaying, togglePlay, seek, setScrubbing, jumpToMarker: sessionJumpToMarker, stopPlayback, resetToStart } = viewSession;

  // 票 301：仅在开播或渲染面尺寸变化时一次性读取原生滚动条槽宽，播放帧零布局读取；
  // 经典滚动条精确贴合其宽度（0px 压画布/小地图），叠加滚动条兜底 14px。
  const scrollbarShieldRef = useRef<HTMLDivElement>(null);
  const [scrollbarShieldWidth, setScrollbarShieldWidth] = useState(0);
  useLayoutEffect(() => {
    if (!isPlaying) return;
    const el = chartAreaRef.current;
    if (!el) return;
    const sw = Math.max(0, el.offsetWidth - el.clientWidth);
    setScrollbarShieldWidth(sw > 0 ? sw : OVERLAY_SCROLLBAR_SLOT_WIDTH);
  }, [isPlaying, surface]);
  useEffect(() => {
    if (!isPlaying) return;
    const shield = scrollbarShieldRef.current;
    if (!shield) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.ctrlKey) {
        virtualCanvasRef.current?.zoomByWheelDelta?.(e.deltaY);
      }
    };
    shield.addEventListener('wheel', onWheel, { passive: false });
    return () => shield.removeEventListener('wheel', onWheel);
  }, [isPlaying]);

  // === 会话流 3：音频桥接（订阅 session 变化，副作用单向写回 PlaybackContext） ===
  // 单一稳定回调：避免 useAudioBridge 内部 useEffect 因新引用反复触发
  const syncChartDuration = useCallback((sec: number) => setCtxDuration(sec), [setCtxDuration]);
  const syncCanPlay = useCallback((v: boolean) => setCanPlay(v), [setCanPlay]);
  const syncIsPlaying = useCallback((v: boolean) => setIsPlaying(v), [setIsPlaying]);
  // Editor 自身不直接消费 audioBridge 桥的回调（音频页已直接调 session）；
  // 此处只为了让桥内部 3 个 effect（chartDuration / canPlay / isPlaying 同步）挂载。
  useAudioBridge({
    session: audioSession,
    onChartDurationChange: syncChartDuration,
    onCanPlayChange: syncCanPlay,
    onIsPlayingChange: syncIsPlaying,
  });
  // 关键：把音频元数据稳定暴露给持久化层（替换旧的 audioMetaRef ref 环）
  // 引用稳定：audioName/audioLoadGeneration 和 audioBlob 在 importAudio/clearAudio 时一起变（含同名替换），session 是单例
  const audioForPersist = useMemo(
    () => ({ audioName: audioSnap.audioName, audioBlob: audioSession.getAudioBlob() }),
    [audioSnap.audioName, audioSnap.audioLoadGeneration, audioSession],
  );

  const {
    projectId,
    chartId,
    store,
    catalogEpoch,
    catalogSettled,
    registerPersistFlush,
    registerRestoreWaiter,
    registerRestoreWakeup,
    open,
    notifyCatalogChanged,
    notifyProjectEdited,
    flushPersist,
  } = useCurrentProject();
  const { activePage, setActivePage } = useAppNav();

  // 冷启动后台工作台延迟预热（chart-projects 44 Q1=A）：
  // 挂载时 active===true 零延迟立即恢复；active===false（冷启动停在工程启动台）时，
  // 仅在停留在工程启动台且用户停止滚动/交互后的短暂空闲窗口再预热上次工程与 BGM（票 89：切进预览等其他页期间不得在后台抢跑唤醒）；
  // 若在此前主动切进工作台（active→true）或触发 waitForRestore（点卡片播放/进入工作台），立刻取消延迟开始恢复。
  const [prewarmReady, setPrewarmReady] = useState(() => active);
  const restoreEnabled = prewarmReady || active;
  useEffect(() => {
    if (active && !prewarmReady) setPrewarmReady(true);
  }, [active, prewarmReady]);
  useEffect(() => {
    registerRestoreWakeup(() => setPrewarmReady(true));
    return () => registerRestoreWakeup(null);
  }, [registerRestoreWakeup]);
  useEffect(() => {
    if (restoreEnabled || !catalogSettled || !projectId || activePage !== 'projects') return;
    let cancelled = false;
    let timer: number | null = null;
    let idleId: number | null = null;
    const cancelScheduled = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (idleId !== null && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId);
        idleId = null;
      }
    };
    const trigger = () => {
      if (!cancelled) setPrewarmReady(true);
    };
    const schedule = () => {
      cancelScheduled();
      timer = window.setTimeout(() => {
        timer = null;
        if (cancelled) return;
        if (typeof window.requestIdleCallback === 'function') {
          idleId = window.requestIdleCallback(() => {
            idleId = null;
            trigger();
          }, { timeout: 600 });
        } else {
          trigger();
        }
      }, 1200);
    };
    const onActivity = () => schedule();
    schedule();
    window.addEventListener('scroll', onActivity, { passive: true, capture: true });
    window.addEventListener('wheel', onActivity, { passive: true });
    window.addEventListener('pointerdown', onActivity, { passive: true });
    window.addEventListener('keydown', onActivity, { passive: true });
    return () => {
      cancelled = true;
      cancelScheduled();
      window.removeEventListener('scroll', onActivity, { capture: true });
      window.removeEventListener('wheel', onActivity);
      window.removeEventListener('pointerdown', onActivity);
      window.removeEventListener('keydown', onActivity);
    };
  }, [restoreEnabled, catalogSettled, projectId, activePage]);

  // === 33 票：音频资源异常的检测与对齐（工作台 hydrate 路径） ===
  // 丢失（半态）在恢复时判；替换等解码落地（audioLoadGeneration +1）后判。写路径收口
  // projectAudio 接缝（realignProjectAudio / clearProjectAudio force），与音频页同口径。
  const audioAnomalyDeps = useMemo<ProjectAudioDeps>(() => ({
    store,
    currentProjectId: projectId,
    flushPersist,
    notifyCatalogChanged,
  }), [store, projectId, flushPersist, notifyCatalogChanged]);
  const audioAnomaly = useAudioAnomaly({
    projectId,
    deps: audioAnomalyDeps,
    audioDuration: audioSnap.audioDuration,
    audioLoadGeneration: audioSnap.audioLoadGeneration,
    goToAudioPage: useCallback(() => {
      // 重新导入 = 带作用域跳音频页（票 22 既有机制）：不切当前工程，直接去管它的音频
      if (projectId != null) setActivePage('audio', { scope: { projectId } });
    }, [projectId, setActivePage]),
  });

  // === 片段库（issue 185）===
  // 库状态活在页面而不是抽屉里：抽屉可以没开，快捷键照样要能收藏（且不能各持一份整库）。
  const patternLibrary = usePatternLibrary();
  const { canSave: canSaveSelection, save: saveSelection } = useSaveSelectionPattern(patternLibrary);
  // issue 188：抽屉是 memo 组件，回调身份保持稳定，避免播放期 80ms 时间码连带整块重渲
  const handleSaveSelection = useCallback(() => { void saveSelection(); }, [saveSelection]);
  // issue 207：退出粘贴态回调保持稳定，避免播放期 80ms 时间码连带整块重渲（破坏 drawer memo 隔离）
  const uiRef = useRef(ui);
  uiRef.current = ui;
  const handleExitPaste = useCallback(() => {
    if (uiRef.current.patternPaste) uiRef.current.setArmedTool(null);
  }, []);

  const [isReadOnly, setIsReadOnly] = useState(false);
  const [isPublishPending, setIsPublishPending] = useState(false);
  const [showReadonlyToast, setShowReadonlyToast] = useState(false);
  const readonlyTimerRef = useRef<number | null>(null);

  const triggerReadonlyPrompt = useCallback(() => {
    setShowReadonlyToast(true);
    if (readonlyTimerRef.current) window.clearTimeout(readonlyTimerRef.current);
    readonlyTimerRef.current = window.setTimeout(() => setShowReadonlyToast(false), 6000);
  }, []);

  const handleCopyCurrentChart = useCallback(async () => {
    if (!projectId || !chartId || !store) return;
    const copyId = newChartId();
    // 整记录读-改-写走唯一写入口。这条路径今天不 flush 在飞编辑（已上传谱面只读、本来就没有在飞编辑），
    // 本票只换入口，不改它的 flush 口径。
    const result = await mutateProject(
      { store, notify: notifyCatalogChanged },
      projectId,
      (project) => duplicateChartInProject(project, chartId, { chartId: copyId, now: Date.now() }, untitledProjectLabel()),
    );
    if (result.status !== 'saved') return;
    setShowReadonlyToast(false);
    await open(projectId, copyId);
  }, [projectId, chartId, store, notifyCatalogChanged, open]);

  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;
  useEffect(() => {
    editing.setReadonlyGate?.({
      isReadOnly: () => isReadOnlyRef.current,
      onReject: triggerReadonlyPrompt,
    });
    return () => editing.setReadonlyGate?.(null);
  }, [editing, triggerReadonlyPrompt]);

  const clearMarkerState = useCallback(() => {
    setMarker(null);
    virtualCanvasRef.current?.clearMarker?.();
  }, [setMarker]);

  // 当前工程恢复（ADR-0015 §3）：切工程时整份编辑态换成新工程，剪贴板由 resetNotes 保留。
  const handleProjectRestore = useCallback(async (
    project: ChartProject,
    chart: import('../../project/ChartProject').ProjectChart,
    opts: { restoreAudio: boolean },
  ) => {
    const readonly = isChartReadonly(chart);
    setIsReadOnly(readonly);
    setIsPublishPending(Boolean(chart.pendingPublish));
    const audioLocked = isProjectAudioLocked(project);
    resetNotes(chart.notes, {
      // 记录的两个扁平字段 → 编辑态的保真字段（映射在边界做，记录形状不变）
      text: chart.appliedChartCodeText ?? null,
      pristine: chart.chartCodePristine === true,
    });
    if (project.durationSeconds > 0) {
      audioSession.setChartDuration(project.durationSeconds);
      setCtxDuration(project.durationSeconds);
    }
    // 无论是切工程还是切谱面，播放进度必须归零、停止播放并清除临时回跳标记
    seek(0);
    // issue 166：视口也要显式归零到时间原点（首条 BPM，issue 63；ADR-0005 §7）。`seek(0)` 只按**旧几何**写了一帧，
    // 随后到达的新几何会走「按秒重锚」（语义 = 保留当前秒）把视图留在非开头位置；
    // `resetToStart` 在几何/高度落地后再落一次权威值（冷启动首次恢复就是这条路径）。
    resetToStart();
    clearMarkerState();
    if (!opts.restoreAudio) {
      audioSession.setAudioLocked(audioLocked);
      return;
    }
    const audioReady = audioSession.hydrateFromProject({
      audioName: project.audioName,
      audioBlob: project.audioBlob,
      durationSeconds: project.durationSeconds,
      audioLocked,
    });
    audioSession.setAudioLocked(audioLocked);
    // 33 票：音频资源异常检测落在 hydrate 路径——丢失（半态）这里就判；
    // 替换等解码落地（会话时长落到音频实际值）后由 useAudioAnomaly 的 effect 判。
    audioAnomaly.noteRestoredProject(project, opts);
    await audioReady;
  }, [resetNotes, setCtxDuration, audioSession, seek, resetToStart, clearMarkerState, audioAnomaly]);

  // 记录侧音频变更（票 15 定案 8 的不变量）：音频页按作用域直接写了当前工程记录的音频，
  // 而这条路上没有新谱面——所以只把音频重新对齐，不走 handleProjectRestore（它会 resetNotes，
  // 换个音频不该顺手清掉撤销历史）。hydrateFromProject 在无音频时会清空引擎，
  // 「无音频工程 → 引擎必清空」这半条也在里面。
  const handleRecordAudioChanged = useCallback((
    project: import('../../project/ChartProject').ChartProject,
  ) => {
    seek(0);
    resetToStart(); // issue 166：同上，音频换掉后时长会变，视口同样归零到时间原点（首条 BPM）
    clearMarkerState();
    if (project.durationSeconds > 0) setCtxDuration(project.durationSeconds);
    audioSession.hydrateFromProject({
      audioName: project.audioName,
      audioBlob: project.audioBlob,
      durationSeconds: project.durationSeconds,
      audioLocked: isProjectAudioLocked(project),
    });
    // 33 票：这条路径不是 restore，检测入口得自己调用一次——否则替换信号拿的是换音频之前
    // 那份记录的时长（音频页换完音频就误报「与工程记录不一致」，清除音频则旧横幅赖着不走）。
    audioAnomaly.noteRecordAudioChanged(project);
  }, [audioSession, audioAnomaly, seek, resetToStart, clearMarkerState, setCtxDuration]);

  // === 会话流 6：持久化（当前工程恢复 + 防抖 800ms 落盘） ===
  // 收口点：不再有 audioMetaRef / persistRef ref 环——audioForPersist 是稳定对象，
  // 持久化 hook 的 saveNow 直接注入到 session.setPersistNow。
  const persistence = useChartProjectPersistence({
    projectId: restoreEnabled ? projectId : null,
    chartId: restoreEnabled ? chartId : null,
    deferred: !restoreEnabled && projectId != null,
    catalogEpoch,
    store,
    notes,
    durationSeconds: ctxDuration,
    audioName: audioForPersist.audioName,
    audioBlob: audioForPersist.audioBlob,
    chartCodeFidelity,
    onRestore: handleProjectRestore,
    onRecordAudioChanged: handleRecordAudioChanged,
    registerRestoreWaiter,
    onProjectEdited: notifyProjectEdited,
  });
  // issue 238：只在首次恢复 / 换工程时等待真实准备完成；切页保活和同工程切谱不重新等待。
  // 导航等待器有超时兜底，不能用它判断音频是否已就绪；此处逐帧观察恢复结算，不设固定延时。
  const [preparation, setPreparation] = useState({ projectId, ready: false });
  if (preparation.projectId !== projectId) {
    setPreparation({ projectId, ready: false });
  }
  const preparing = !restoreEnabled || preparation.projectId !== projectId || !preparation.ready;
  useEffect(() => {
    if (!restoreEnabled) return;
    let frame = 0;
    const check = () => {
      if (persistence.isSettled && !audioSession.isLoading) {
        setPreparation(current => current.projectId === projectId ? { projectId, ready: true } : current);
      } else {
        frame = requestAnimationFrame(check);
      }
    };
    check();
    return () => cancelAnimationFrame(frame);
  }, [restoreEnabled, audioSession, persistence, projectId]);

  const persistNow = useCallback(() => persistence.saveNow(), [persistence]);
  useEffect(() => {
    audioSession.setPersistNow(persistNow);
  }, [audioSession, persistNow]);
  // persist flush 的注册必须**挂载一次、句柄稳定**（issue 38 复验的注册侧契约）。
  // persistNow 每次渲染都是新闭包（persistence 对象每渲染新建）：按 [persistNow] 依赖注册
  // 会让本 effect 在每次重渲染时先 cleanup（registerPersistFlush(null)）再 setup，而 React
  // 一个 commit 内先跑完整个 cleanup 阶段再跑 setup 阶段，setup 又按树序——工程页在树序里
  // 排在工作台**之前**，于是"回工程页"那一提交里，工程页激活 effect 的 flushPersist() 打到
  // 的是刚被 cleanup 清空的注册柄，在飞防抖笔落不了盘（预览/音频页没踩到，只因它们树序排在
  // 工作台之后、setup 时注册已恢复）。用 ref 包一层最新句柄、依赖只剩稳定的
  // registerPersistFlush：churn 与竞态一并消除（与 registerRestoreWaiter 的稳定注册同范式）。
  const persistNowRef = useRef(persistNow);
  persistNowRef.current = persistNow;
  useEffect(() => {
    registerPersistFlush(() => persistNowRef.current());
    return () => registerPersistFlush(null);
  }, [registerPersistFlush]);

  // 谱面/BPM 变化时同步按键音事件（issue 36：编辑中防抖 300ms；播放中改谱即时；
  // issue 226：开播时若有在途未决同步必须立即 flush，彻底杜绝携陈旧谱面提前调度 2 秒）。
  // issue 101：平时开播依然 0 开销（无在途同步时不重复跑全谱构建）。
  const keysPlayingRef = useRef(isPlaying);
  keysPlayingRef.current = isPlaying;
  const pendingKeysTimerRef = useRef<number | null>(null);
  const pendingChartParamsRef = useRef<{ notes: typeof notes; beatDisplay: number } | null>(null);
  const lastChartSyncInputsRef = useRef<{ notes: typeof notes; beatDisplay: number; engine: typeof engine } | null>(null);
  const flushPendingKeysSync = useCallback(() => {
    if (pendingKeysTimerRef.current !== null) {
      window.clearTimeout(pendingKeysTimerRef.current);
      pendingKeysTimerRef.current = null;
    }
    if (pendingChartParamsRef.current && engine) {
      engine.setChart(pendingChartParamsRef.current.notes, pendingChartParamsRef.current.beatDisplay);
      pendingChartParamsRef.current = null;
    }
  }, [engine]);
  useEffect(() => {
    const prev = lastChartSyncInputsRef.current;
    const onlyBeatDisplayChanged = prev !== null && prev.notes === notes && prev.engine === engine && prev.beatDisplay !== beatDisplay;
    lastChartSyncInputsRef.current = { notes, beatDisplay, engine };
    // issue 259：无非零 subBeat 时切节拍吸附不改变任何键音时间（CONTEXT.md「改档不重排已有音符」），
    // 跳过全谱键音重建；仅在无在途未决同步时跳过，避免把 300ms 防抖期内的改谱同步吞掉。
    if (onlyBeatDisplayChanged && pendingChartParamsRef.current === null && !hasNonZeroSubBeat(notes)) {
      return;
    }
    pendingChartParamsRef.current = { notes, beatDisplay };
    const delay = keysPlayingRef.current ? 0 : 300;
    const t = window.setTimeout(flushPendingKeysSync, delay);
    pendingKeysTimerRef.current = t;
    return () => { window.clearTimeout(t); pendingKeysTimerRef.current = null; };
  }, [notes, beatDisplay, engine]);

  // 画布 onScrollChange / `.virtual-content` 高度写入 / 首次置底 / 比例位回写 / 按秒重锚 /
  // 滚动条回声识别 —— 全部收进谱面视口会话（候选 4，src/playback/useChartViewSession.ts）；
  // 页面只把会话的 onCanvasScrollChange / onScrollbarScroll / virtualHeight 接进下方 JSX。

  // 播放条主音量（票 60 统一）：读写 settings.audio.volume（A，存盘、跨重启记住），
  // 三处播放条同一份值；引擎仍只经 session 即时转发。撤掉了 PlaybackContext 那份独立 0.8。
  const handleVolumeChange = useCallback((v: number) => {
    setAudioVolume(v);
    audioSession.setVolume(v);
  }, [setAudioVolume, audioSession]);
  // issue 230：快捷键读「此刻」的主音量，不把 runFunction 挂到每次改值的重渲染上
  const volumeRef = useRef(settings.audio.volume);
  volumeRef.current = settings.audio.volume;

  // 页面壳表面契约（issue 28 Q16）：工作台失活时自动暂停
  useEffect(() => {
    if (!active) stopPlayback();
  }, [active, stopPlayback]);

  // issue 265：工作台播放态下通过根属性关闭压在画布上的胶囊/弹层/弹窗入场渐变动画
  useEffect(() => {
    const root = document.documentElement;
    if (active && isPlaying) {
      root.dataset.wsPlaying = 'true';
      return () => { delete root.dataset.wsPlaying; };
    }
    delete root.dataset.wsPlaying;
    return undefined;
  }, [active, isPlaying]);

  // 在当前光标位置立即粘贴（ADR-0002 §2.1）。
  // 键型执行键（Ctrl+F/G/A/S/D）改走画布 ref 的 execPlace：与单击放置共用 clickOps，
  // 从而自动获得 §2 原则 6（清选区）与 snapPos 的 chartEndBeat 越末端判定
  //（原先走 Editor.place 绕过矩阵，既不清选区、也能在谱面末端外放置）。
  // 候选 3（issue 70）：锚点向画布**现问**，不再缓存 —— 谱面光标（beat/lane）是 px 的派生值，
  // 此前它被算好后存进 UIProvider.mousePosition，滚动/缩放后鼠标不动就拿不到新值
  // （粘贴与执行键落到旧的拍，用户已复现）。同上走 ref 也顺带解决了 useCallback 身份抖动。
  const pasteAtCursor = useCallback(() => {
    if (isReadOnly) {
      triggerReadonlyPrompt();
      return;
    }
    // issue 73：改走画布 execPaste —— 与粘贴工具单击共用 clickOps，自动获得
    // "整组越出谱面末端 = 拒绝"的判定（原先的 paste() 绕过矩阵，没有末端校验）
    virtualCanvasRef.current?.execPaste?.();
  }, [isReadOnly, triggerReadonlyPrompt]);

  const handleTogglePlay = useCallback(() => {
    if (!persistence.isSettled) return;
    flushPendingKeysSync();
    togglePlay();
  }, [persistence, flushPendingKeysSync, togglePlay]);

  const jumpToMarker = useCallback(() => {
    flushPendingKeysSync();
    sessionJumpToMarker();
  }, [flushPendingKeysSync, sessionJumpToMarker]);

  // 具体功能分发（ADR-0002 + ADR-0008 §3）：切换功能 = 持工具态；执行功能 = 光标处瞬时执行（不占工具态）。
  // BPM/Slide 执行键按 §3 修订语义经画布 ref 执行（就地编辑 / slideBuffer 双入口共用）。
  const runFunction = useCallback((fn: FunctionId) => {
    if (isReadOnly && isChartEditFunction(fn)) {
      triggerReadonlyPrompt();
      return;
    }
    switch (fn) {
      case 'switchSingle': setArmedTool('single'); break;
      case 'execSingle': virtualCanvasRef.current?.execPlace?.('single'); break;
      case 'switchFlick': setArmedTool('flick'); break;
      case 'execFlick': virtualCanvasRef.current?.execPlace?.('flick'); break;
      case 'switchSkill': setArmedTool('skill'); break;
      case 'execSkill': virtualCanvasRef.current?.execPlace?.('skill'); break;
      case 'switchLDirectional': setArmedTool('ldirectional'); break;
      case 'execLDirectional': virtualCanvasRef.current?.execPlace?.('ldirectional'); break;
      case 'switchRDirectional': setArmedTool('rdirectional'); break;
      case 'execRDirectional': virtualCanvasRef.current?.execPlace?.('rdirectional'); break;
      case 'switchBpm': setArmedTool('bpm'); break;
      case 'execBpm': virtualCanvasRef.current?.execBpm?.(); break;
      case 'switchSlide': setArmedTool('slide'); break;
      case 'execSlide': virtualCanvasRef.current?.execSlide?.(); break;
      // issue 09 验收反馈 #9（Shift+W / issue 279）：执行键按选区优先——有选区 = 按选区精确粒度应用
      // （≥2 来源先组合）；无选区按光标分发：段=重应用当前配置 / 空白=挂锚点/续段（与曲线工具单击共用草稿）
      case 'switchCurve': setArmedTool('curve'); break;
      case 'execCurve': virtualCanvasRef.current?.execCurve?.(); break;
      case 'switchMouse': setArmedTool(null); break;
      // issue 185：收藏选区为片段。**故意不进 `CHART_EDIT_FUNCTIONS`** —— 它读的是选区、
      // 不写谱面，只读（已上传）谱面也允许；上面的闸门判断因此不会拦它。
      case 'execSavePattern': void saveSelection(); break;
      case 'switchCopy': setArmedTool('copy'); break;
      // issue 281：动作族执行键统一经画布句柄 —— 有选区作用于选区，无选区回落光标悬停对象。
      // `execCopy` 故意不进 `CHART_EDIT_FUNCTIONS`（复制是读操作，只读谱面也允许）。
      case 'execCopy': virtualCanvasRef.current?.execCopy?.(); break;
      // §2.1（六轮）：空剪贴板 → 粘贴态是纯空转（无预览、单击无事发生），
      // 与工具栏按钮同步：不进态。键鼠一致（避免"界面无、键盘有"的错位）。
      case 'switchPaste': if (clipboard.length > 0) setArmedTool('paste'); break;
      case 'execPaste': pasteAtCursor(); break;
      case 'switchCut': setArmedTool('cut'); break;
      case 'execCut': virtualCanvasRef.current?.execCut?.(); break;
      case 'switchDelete': setArmedTool('delete'); break;
      case 'execDelete': virtualCanvasRef.current?.execDelete?.(); break;
      // issue 270 / ADR-0026：Q = 左右翻转模式 + 进/驻留镜像持态；K = 上下翻转模式 + 进/驻留态；
      // Ctrl+Q / Ctrl+K = 只执行、不改模式与持工具态。
      case 'switchMirror': setMirrorMode('horizontal'); setArmedTool('mirror'); break;
      case 'execMirror': virtualCanvasRef.current?.execMirror?.(); break;
      case 'switchMirrorVertical': setMirrorMode('vertical'); setArmedTool('mirror'); break;
      case 'execMirrorVertical': virtualCanvasRef.current?.execMirrorVertical?.(); break;
      // issue 59 §2：B = 切「音符代码」工具态；Ctrl+B = 打开**光标处**音符的代码（不切工具）
      case 'switchNoteCode': setArmedTool('noteCode'); break;
      case 'execNoteCode': virtualCanvasRef.current?.execNoteCode?.(); break;
      case 'undo': undo(); break;
      case 'redo': redo(); break;
      case 'play': handleTogglePlay(); break;
      case 'jumpToMarker': jumpToMarker(); break;
      // ADR-0008 §7：从 Esc 摘除的独立功能（默认 Ctrl+Shift+B）；票 183 起只开合片段库抽屉
      //（工具轨固定不折叠，177 Q11）
      case 'toggleSidebar': setPatternDrawer({ open: !drawerOpen }); break;
      // issue 216：节拍吸附快捷键（增大细分 / 减小细分 / 常用档位循环）
      case 'beatSnapNext': setBeatDisplay(stepBeatSnap(beatDisplay, 1)); break;
      case 'beatSnapPrev': setBeatDisplay(stepBeatSnap(beatDisplay, -1)); break;
      case 'beatSnapCycle': setBeatDisplay(cycleBeatSnap(beatDisplay, settings.beatSnapCycleList)); break;
      // issue 239：设为 1/N（Bestdori 数字键，不是轮切）
      case 'beatSnapSet1': setBeatDisplay(1); break;
      case 'beatSnapSet2': setBeatDisplay(2); break;
      case 'beatSnapSet3': setBeatDisplay(3); break;
      case 'beatSnapSet4': setBeatDisplay(4); break;
      case 'beatSnapSet6': setBeatDisplay(6); break;
      case 'beatSnapSet8': setBeatDisplay(8); break;
      case 'beatSnapSet12': setBeatDisplay(12); break;
      case 'beatSnapSet16': setBeatDisplay(16); break;
      // issue 230：倍速按 7 档预设跳（封顶 2×）、音量每次 0.05；两者端点停住、按住不连发。
      // 倍速读共享内存单点的当前值（不把 rate 塞进回调依赖），音量走统一入口 handleVolumeChange。
      case 'rateDown': setRate(stepPlaybackRatePreset(getPlaybackRate(), -1)); break;
      case 'rateUp': setRate(stepPlaybackRatePreset(getPlaybackRate(), 1)); break;
      case 'volumeDown': handleVolumeChange(stepAudioVolume(volumeRef.current, -1)); break;
      case 'volumeUp': handleVolumeChange(stepAudioVolume(volumeRef.current, 1)); break;
      // issue 251：键盘 seek 只动播放时钟；读引擎当前秒，不订阅 80ms HUD。
      case 'seekBack':
        seek(stepSeekSeconds(engine.getSeconds(), -1, settings.seekStepBackSeconds, ctxDuration));
        break;
      case 'seekForward':
        seek(stepSeekSeconds(engine.getSeconds(), 1, settings.seekStepForwardSeconds, ctxDuration));
        break;
    }
  }, [isReadOnly, triggerReadonlyPrompt, setArmedTool, clipboard.length, pasteAtCursor, saveSelection, undo, redo, handleTogglePlay, jumpToMarker,
      setPatternDrawer, drawerOpen, setBeatDisplay, beatDisplay, settings.beatSnapCycleList, settings.seekStepBackSeconds, settings.seekStepForwardSeconds, setRate, handleVolumeChange, engine, seek, ctxDuration, setMirrorMode]);

  // === 会话流 7：键盘快捷键分发（issue 28 Q16 / ADR-0002） ===
  useShortcutDispatch({
    shortcutConfig,
    active: active && !preparing,
    runFunction,
    noRepeat: PLAYBACK_SHORTCUT_IDS,
    holdRepeat: SEEK_SHORTCUT_IDS,
    // Esc 五档链（ADR-0008 §7 / issue 135）：① 弹窗 capture 自消费；②–⑤ 由
    // resolveEscapeTarget 唯一裁决，此处只消费一档并执行。② 取消后保持工具态与选区。
    // 侧栏折叠已从此链摘除 → toggleSidebar（issue 59 §2：Ctrl+Shift+B；票 183 起开合片段库）。
    onEscape: useCallback(() => {
      const canvas = virtualCanvasRef.current;
      const flags = canvas?.getEscapeFlags?.() ?? {
        pen: false, drag: false, box: false, rightHeld: false, anchor: false,
      };
      const target = resolveEscapeTarget({
        ...flags,
        selection: selectedItems.length > 0,
        tool: armedTool !== null,
      });
      if (target === 'gesture') { canvas?.cancelActiveGesture?.(); return; }
      if (target === 'anchor') { canvas?.cancelPendingSlide?.(); return; }
      if (target === 'selection') {
        setSelectedItems([]);
        return;
      }
      if (target === 'tool') setArmedTool(null);
    }, [selectedItems, armedTool, setSelectedItems, setArmedTool]),
  });

  // Editor 不消费 dismissError（音频页已直接调 session）；chartEndKey 归谱面视口会话内部消费（候选 4）

  const paintPrewarmEnabled = active && !preparing;

  return (
    // issue 59 §2：弹窗打开态提到 Editor ——「谱面代码」按钮（顶栏）与「音符代码」工具（画布）
    // 共用同一个弹窗组件，故 target 必须挂在两者共同的祖先上。
    // issue 45：拆除 key={projectId} 破坏性整页重挂载，由 ChartCodeEditorProvider.projectId、
    // ChartSwitcher 与 FinalVirtualCanvas 各自随 projectId 显式重置瞬态状态，保留 Canvas 与缓存壳。
    <WorkspacePrewarmContext.Provider value={restoreEnabled}>
    <WorkspacePaintPrewarmContext.Provider value={paintPrewarmEnabled}>
    <ChartCodeEditorProvider projectId={projectId} readOnly={isReadOnly} onReadonlyReject={triggerReadonlyPrompt}>
    <WorkspaceDialogPrewarm active={paintPrewarmEnabled} />
    <div className="ws-loading-host" aria-busy={preparing}>
    <div className="ws-shell" inert={preparing || undefined} aria-hidden={preparing || undefined}>
      <WorkspaceToolRail />

      <div className="ws-canvas-col">
        <WorkspaceTopBar />

        {/* 33 票：音频资源异常横幅（丢失 / 被替换）——hydrate 路径检出，动作收口 projectAudio */}
        {audioAnomaly.anomaly && (
          <AudioAnomalyBanner
            anomaly={audioAnomaly.anomaly}
            busy={audioAnomaly.busy}
            onReimport={audioAnomaly.reimport}
            onClearRecord={() => void audioAnomaly.clearRecordAudio()}
            onRealign={() => void audioAnomaly.realign()}
            onDismiss={audioAnomaly.dismiss}
          />
        )}

        {/* 谱面画布滚动容器 + 票 301 播放期右侧滚动条兄弟挡板（data-playing 仅作只读标记，供诊断探针使用） */}
        <div className="ws-chart-stage">
          <div
            ref={chartAreaRef}
            className="ws-chart-area"
            data-playing={isPlaying ? 'true' : undefined}
            onScroll={viewSession.onScrollbarScroll}
          >
            <div className="virtual-content" style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              height: virtualHeight > 0 ? `${virtualHeight}px` : 'auto',
              pointerEvents: 'none'
            }} />

            <div className="ws-chart-sticky">
              <CrashBoundaryHost scope="canvas" pageId="workspace">
                <FinalVirtualCanvas
                  ref={virtualCanvasRef}
                  projectId={projectId}
                  scrollHostRef={chartAreaRef}
                  onScrollChange={viewSession.onCanvasScrollChange}
                  geometry={geometry}
                  surface={surface}
                  active={active && !preparing}
                  readOnly={isReadOnly}
                  onReadonlyReject={triggerReadonlyPrompt}
                  judgeLineOffsetY={surface && judgeLineOffsetRatio > 0 ? Math.round(judgeLineOffsetRatio * surface.h) : undefined}
                  rightHudInset={minimapEnabled ? MINIMAP_WIDTH : 0}
                />
              </CrashBoundaryHost>
              <WorkspaceChartHeightContext.Provider value={surface?.h ?? null}>
                <CurveOptionsCapsule />
                <PatternPastePill />
                <MirrorOptionsCapsule />
                <CurveApplyChip active={active} />
              </WorkspaceChartHeightContext.Provider>
              {minimapEnabled && surface && (
                <ChartMinimap
                  canvasRef={virtualCanvasRef}
                  scrollHostRef={chartAreaRef}
                  geometry={geometry}
                  scrollModel={viewSession.scrollModel}
                  surface={surface}
                  notes={notes}
                  selectedItems={selectedItems}
                  beatDisplay={beatDisplay}
                  minimapScale={settings.display.minimapScale}
                  imageQuality={settings.display.imageQuality}
                  invertWheel={settings.display.invertWheel}
                  judgeLineOffsetPx={judgeLineOffsetRatio > 0 ? Math.round(judgeLineOffsetRatio * surface.h) : 0}
                  isPlaying={isPlaying}
                />
              )}
            </div>
          </div>
          {isPlaying && (
            <div
              ref={scrollbarShieldRef}
              className="ws-scrollbar-shield"
              data-testid="ws-scrollbar-shield"
              aria-hidden="true"
              style={{ width: scrollbarShieldWidth > 0 ? `${scrollbarShieldWidth}px` : undefined }}
              onMouseDown={preventShieldPointer}
              onContextMenu={preventShieldPointer}
            />
          )}
        </div>
        <WorkspacePlayBar
          isPlaying={ctxIsPlaying}
          duration={ctxDuration}
          volume={settings.audio.volume}
          audioLocked={audioSnap.audioLocked}
          canEditTime
          seekNoCursor={!canPlay && ctxIsPlaying}
          shortcutKey={formatKey(shortcutConfig.play)}
          timePrecision={settings.display.timePrecision}
          rateSlot={<PlaybackRate value={rate} onChange={setRate} prewarm />}
          timeSlot={settings.playbar.markerButton && (
            <PlaybackMarkerButton
              seconds={markerSeconds}
              shortcut={shortcutConfig.jumpToMarker}
              timePrecision={settings.display.timePrecision}
              onJump={jumpToMarker}
            />
          )}
          onTogglePlay={handleTogglePlay}
          onVolumeChange={handleVolumeChange}
          onSeek={seek}
          onScrubChange={setScrubbing}
        />
      </div>

      <PatternLibraryDrawer
        open={restoreEnabled && drawerOpen}
        library={patternLibrary}
        canSaveSelection={canSaveSelection}
        readOnly={isReadOnly}
        onSaveSelection={handleSaveSelection}
        // 186 二轮：同一张卡再点 = 退出粘贴态（回指针）；高亮由 `activePatternId` 决定
        onPastePattern={ui.togglePatternPaste}
        onExitPaste={handleExitPaste}
        activePatternId={ui.patternPaste?.id ?? null}
        onResizingChange={onDrawerResizingChange}
      />
    </div>
    {preparing && (
      <div className="ws-preparing" role="status">
        <LoaderCircle className="ws-preparing__spinner" size={20} aria-hidden />
        <span>{t('workspace.preparing')}</span>
      </div>
    )}
    </div>
    {active && showReadonlyToast && createPortal(
      <div className="readonly-toast" role="alert">
        <Lock size={14} className="readonly-toast__icon" />
        <span className="readonly-toast__text">{t(isPublishPending ? 'workspace.pendingPublishReadonly' : 'workspace.readonlyPrompt')}</span>
        <button
          type="button"
          className="readonly-toast__copy-btn"
          onClick={() => void handleCopyCurrentChart()}
        >
          <Copy size={12} />
          {t('workspace.readonlyCopyBtn')}
        </button>
        <button
          type="button"
          className="readonly-toast__close-btn"
          onClick={() => setShowReadonlyToast(false)}
          aria-label={t('chartCode.close')}
        >
          <X size={14} />
        </button>
      </div>,
      document.body,
    )}
    </ChartCodeEditorProvider>
    </WorkspacePaintPrewarmContext.Provider>
    </WorkspacePrewarmContext.Provider>
  );
};

export default Editor;
