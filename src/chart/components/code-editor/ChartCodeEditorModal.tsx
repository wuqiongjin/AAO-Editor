// 谱面代码弹窗（深模块，ADR-0003 §9 谱面代码为未来 AI 通道）：
// 封装「代码编辑内核 / 单向同步 / 可插拔诊断 / 应用」为一整体，对外只读 hooks 直读领域状态。
// issue 37：由「常驻内嵌面板」改为「按需弹窗」——
//   * 单向同步：打开时「画布→代码」同步一次；应用时「代码→画布」；不随画布编辑实时同步。
//   * 打开才懒加载渲染 CodeMirror 6（不打开弹窗则主工作台 0KB 包体与 0ms 启动成本）。
//   * 关闭即丢弃草稿：再次打开从画布全新同步，无残留状态泄漏。
// issue 59 §2–§6：同一个弹窗组件承载多种视图——
//   * 完整谱面代码视图（target.kind === 'chart'，永远不看选区）
//   * 对象视图（target.kind === 'note'：整条音符 / 滑条结点，§4 三种初值）
//   * issue 94：对象视图展示 = 裸 JSON 对象（无外层 `[]`）；输入容错裸对象/数组
//   * issue 264：同位BPM视图（target.kind === 'bpmGroup'）
//   四档面包屑：完整谱面代码 › 所属滑条 › 子段代码 › 音符代码。
// issue 102：打开、以及在代码框里输入，都不再同步跑全量重活（两段式空闲填充 / 非受控编辑器）。
// issue 296：接入通用诊断引擎（Bestdori v2 规则集）+ 右上角状态药丸 / ⚙ 设置浮层 + 两段提交非对称静默防抖。
import {
    Fragment,
    Suspense,
    forwardRef,
    lazy,
    useCallback,
    useEffect,
    useImperativeHandle,
    useMemo,
    useRef,
    useState,
    startTransition,
    type ReactElement,
} from "react";
import {
    AlertTriangle,
    Check,
    ChevronDown,
    ChevronUp,
    Copy,
    Download,
    RefreshCw,
    RotateCcw,
    X,
    XCircle,
} from "lucide-react";
import {
    chartCodeProjectionText,
    convertChartCodeToNotes,
    defaultChartCode,
    ensureChartCodeBpm,
    type ChartCodeNote,
    type ValidationError,
} from '../../editing/ChartConverter';
import {
    buildNoteCode,
    applyNoteCode,
    noteViewCodeToJSON,
    buildBpmGroupCode,
    applyBpmGroupCode,
    bpmGroupCodeToJSON,
    bpmGroupSnapshotText,
} from '../../editing/NoteCodeOps';
import {
    diagnoseChartCodeText,
    materializeValidationErrors,
    DEFAULT_DIAGNOSTIC_RULE_SET_ID,
    getDiagnosticRuleSet,
} from '../../diagnostics/engine';
import {
    createValidationScheduler,
    SHORT_VALIDATE_DEBOUNCE_MS,
} from '../../diagnostics/validationScheduler';
import type { Diagnostic, DiagnosticContext, DiagnosticReport } from '../../diagnostics/types';
import { useEditing, usePlaybackState, useUI, useAudioSession, useConfig } from '../../../app/ProviderTree';
import { t, tPlural } from '../../../i18n';
import { maxNoteEndSeconds, getBpmEvents } from '../../../audio/AudioTiming';
import { scheduleIdle } from '../../editing/IdleSchedule';
import ActionBtn from '../../../ui/ActionBtn';
import ConfirmDialog from '../../../ui/ConfirmDialog';
import Dialog from '../../../ui/Dialog';
import SegmentedControl from '../../../ui/SegmentedControl';
import { showToast } from '../../../ui/Toast';
import { useDismissOnOutside } from '../../../ui/useDismissOnOutside';
import { useChartCodeEditor, type CodeEditorTarget } from './ChartCodeEditorProvider';
import { exportChartCodeSaveAs } from '../../../project/exportChartCode';
import type {
    CodeEditorFontSize,
    CodeEditorInlineDiagnostics,
} from '../../../settings/AppSettings';
import type { ChartNote } from '../../types';
import type { CodeMirrorBoxHandle } from './CodeMirrorBox';
import './ChartCodeEditorModal.css';

const LazyCodeMirrorBox = lazy(() => import('./CodeMirrorBox'));

/** 诊断浮层首屏渲染上限（避免超脏大谱把浮层列表撑死，药丸仍报真实总数） */
const MAX_VISIBLE_DIAGNOSTICS = 100;
/** 防抖短窗口基线常量（200ms 修复即时转绿 + 600ms 错误延期 = 800ms 报错延迟） */
const VALIDATE_DEBOUNCE_MS = SHORT_VALIDATE_DEBOUNCE_MS;
/** 空闲调度兜底：requestIdleCallback 若长期没空档，最多等这么久也一定要填充文本 */
const IDLE_TIMEOUT_MS = 300;
/** issue 308：轻量视图同步直出上限（按结点数算，挡住数千结点超级 SP 滑条 4 空格缩进展开卡顿） */
const LIGHTWEIGHT_OBJECT_NODE_LIMIT = 100;
/** issue 308：完整谱面视图同步直出上限（按音符/滑条结点总预算早停，守住 102/265 大谱面异步加载） */
const LIGHTWEIGHT_CHART_NODE_LIMIT = 300;

/**
 * 判定当前视图是否足够轻量、可同步直出（零闪烁）；
 * 完整视图在播放态一律走异步错峰（265 护栏），大谱面及超长单条滑条走空闲填充（102/297 护栏）。
 */
export function isLightweightCodeTarget(
    notes: readonly ChartNote[],
    viewTarget: CodeEditorTarget,
    isPlaying = false,
): boolean {
    if (viewTarget.kind === 'note') {
        if (viewTarget.connIndex !== undefined) return true;
        if (viewTarget.span !== undefined) {
            return viewTarget.span.end - viewTarget.span.start + 1 <= LIGHTWEIGHT_OBJECT_NODE_LIMIT;
        }
        const note = notes[viewTarget.noteIndex];
        if (!note) return false;
        return note.type === 'Slide' ? note.connections.length <= LIGHTWEIGHT_OBJECT_NODE_LIMIT : true;
    }
    if (viewTarget.kind === 'bpmGroup') {
        return viewTarget.memberIndexes.length <= LIGHTWEIGHT_OBJECT_NODE_LIMIT;
    }
    if (isPlaying) return false;
    let budget = 0;
    for (let i = 0; i < notes.length; i++) {
        const n = notes[i]!;
        budget += n.type === 'Slide' ? n.connections.length : 1;
        if (budget > LIGHTWEIGHT_CHART_NODE_LIMIT) return false;
    }
    return true;
}

interface CodeViewDraft {
    text: string;
    notesCount: number;
    groupSnapshot: string | null;
}

/** 构造当前视图的代码文本与过期检测基线；对象/组目标已失效时返回 null */
function buildCodeViewDraft(snapshot: ChartNote[], viewTarget: CodeEditorTarget): CodeViewDraft | null {
    if (viewTarget.kind === 'chart') {
        return { text: chartCodeProjectionText(snapshot), notesCount: snapshot.length, groupSnapshot: null };
    }
    if (viewTarget.kind === 'bpmGroup') {
        const groupCode = buildBpmGroupCode(snapshot, viewTarget);
        if (groupCode === null) return null;
        return {
            text: bpmGroupCodeToJSON(groupCode),
            notesCount: snapshot.length,
            groupSnapshot: bpmGroupSnapshotText(snapshot, viewTarget),
        };
    }
    const noteCode = buildNoteCode(snapshot, viewTarget);
    if (noteCode === null) return null;
    return { text: noteViewCodeToJSON(noteCode), notesCount: snapshot.length, groupSnapshot: null };
}

type PopoverKind = null | 'diagnostics' | 'settings';
type DiagnosticFilter = 'all' | 'error' | 'warning';

interface Props {
    /** 当前视图目标（由 provider 持有，面包屑导航会换 target） */
    target: CodeEditorTarget;
    readOnly?: boolean;
    onReadonlyReject?: () => void;
}

const EMPTY_REPORT = (ruleSetId: string, ruleSetLabel: string): DiagnosticReport => ({
    ruleSetId,
    ruleSetLabel,
    ok: true,
    parsedCode: null,
    diagnostics: [],
    errorCount: 0,
    warningCount: 0,
});

interface CursorPosReadoutHandle {
    setPos(line: number, col: number): void;
}

/** 光标行列叶子组件：独立持有 state，防止每次移动光标/搜索跳转整棵弹窗重渲染 */
const CursorPosReadout = forwardRef<CursorPosReadoutHandle>(function CursorPosReadout(_, ref) {
    const [pos, setPos] = useState({ line: 1, col: 1 });
    useImperativeHandle(ref, () => ({
        setPos(line: number, col: number) {
            setPos((prev) => (prev.line === line && prev.col === col ? prev : { line, col }));
        },
    }), []);
    return (
        <span
            className="chart-code-modal__cursor"
            title={t('chartCode.cursorPosTitle')}
        >
            {t('chartCode.cursorPos', pos)}
        </span>
    );
});

export default function ChartCodeEditorModal({ target, readOnly, onReadonlyReject }: Props) {
    const { notes, handleNotesChange, selectedItems, chartCodeFidelity, applyChartCodeToCanvas } = useEditing();
    const { canPlay, isPlaying } = usePlaybackState();
    const isPlayingRef = useRef(isPlaying);
    isPlayingRef.current = isPlaying;
    // issue 145 #2：谱面时长的单一真相源是 AudioSession，播放条的 duration 只是它的同步下游。
    const [audioSnap, session] = useAudioSession();
    const { beatDisplay } = useUI();
    const { settings, setCodeEditor } = useConfig();
    const codeEditorSettings = settings.codeEditor;
    // issue 69：面包屑改用 trail（记住的深层）+ navigate（只切视图、不动 trail）
    const { trail, navigate, close } = useChartCodeEditor();

    const defaultRuleSet = useMemo(() => getDiagnosticRuleSet(DEFAULT_DIAGNOSTIC_RULE_SET_ID), []);
    const [report, setReport] = useState<DiagnosticReport>(() => EMPTY_REPORT(defaultRuleSet.id, defaultRuleSet.label));
    const [isPendingValidation, setIsPendingValidation] = useState(false);

    // issue 308：轻量视图首次挂载同步直出（零闪烁），大谱面 / 播放期完整视图走空壳 + 异步填充
    const initialSyncDraft = useMemo(() => {
        if (!isLightweightCodeTarget(notes, target, isPlaying)) return null;
        return buildCodeViewDraft(notes, target);
        // 仅在首次挂载时计算一次；后续 target 切换由 useEffect([target]) 接管
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    const skipInitialRegenerateRef = useRef(initialSyncDraft !== null);

    // dirty 基准：打开时（或应用后）同步的最新代码串；草稿文本保存在 ref 中避免每敲一个字重渲染整棵弹窗
    const draftTextRef = useRef(initialSyncDraft?.text ?? "");
    const [editorSeedKey, setEditorSeedKey] = useState(0);
    const [lastAppliedCode, setLastAppliedCode] = useState(initialSyncDraft?.text ?? "");
    const [isDirty, setIsDirty] = useState(false);
    // 打开/应用时的画布音符数，用于 dirty + canvas 变动的过期检测（单向同步下画布可能已变）
    const [appliedNotesCount, setAppliedNotesCount] = useState(initialSyncDraft?.notesCount ?? notes.length);
    // issue 264：组视图回写条数不变，单靠 notes.length 检不出外部改动 → 用组成员代码指纹判过期
    const [appliedGroupSnapshot, setAppliedGroupSnapshot] = useState<string | null>(initialSyncDraft?.groupSnapshot ?? null);
    // issue 102：文本尚未填充的空壳期（序列化 + stringify 还没跑完）。
    const [generating, setGenerating] = useState(initialSyncDraft === null);
    const generatingRef = useRef(generating);
    generatingRef.current = generating;

    const [openPopover, setOpenPopover] = useState<PopoverKind>(null);
    const openPopoverRef = useRef<PopoverKind>(openPopover);
    openPopoverRef.current = openPopover;
    const [activeFilter, setActiveFilter] = useState<DiagnosticFilter>('all');
    const [activeDiagId, setActiveDiagId] = useState<string | null>(null);
    const cursorReadoutRef = useRef<CursorPosReadoutHandle>(null);

    // 两处确认改成「先问后做」：弹窗等用户点键，待办先存在这里，确认了才往下走
    const [askClose, setAskClose] = useState(false);
    const [askOverwrite, setAskOverwrite] = useState<{ delta: number; apply: () => void } | null>(null);

    const readOnlyRef = useRef(Boolean(readOnly));
    readOnlyRef.current = Boolean(readOnly);
    const askCloseRef = useRef(askClose);
    askCloseRef.current = askClose;
    const askOverwriteRef = useRef(askOverwrite);
    askOverwriteRef.current = askOverwrite;

    const editorRef = useRef<CodeMirrorBoxHandle>(null);
    const statusPillBtnRef = useRef<HTMLButtonElement>(null);
    const settingsBtnRef = useRef<HTMLButtonElement>(null);
    const diagPopoverRef = useRef<HTMLDivElement>(null);
    const settingsPopoverRef = useRef<HTMLDivElement>(null);
    const lastAppliedRef = useRef(lastAppliedCode);
    lastAppliedRef.current = lastAppliedCode;

    const idleCancelRef = useRef<(() => void) | null>(null);
    const rafCancelRef = useRef<number | null>(null);
    const openValidateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    // issue 102：target effect 的依赖只有 target（notes 变化不重同步），留一份最新引用给空闲回调。
    const notesRef = useRef(notes);
    notesRef.current = notes;

    const isChartView = target.kind === 'chart';
    // issue 264：同位BPM 视图 = 多条同 y 的 BPM 代码，组视图即终点
    const isBpmGroupView = target.kind === 'bpmGroup';
    // §4：结点视图 = 滑条某个 connection 的独立形态投影
    const isNodeView = target.kind === 'note' && target.connIndex !== undefined;
    // issue 93：子段视图 = span 且**无** connIndex（span + connIndex 并存是结点入口的 trail 形态，显示结点视图）
    const isSegmentView = target.kind === 'note' && target.span !== undefined && target.connIndex === undefined;

    const diagnosticCtx = useMemo<DiagnosticContext>(() => {
        if (target.kind === 'chart') return { scope: 'chart' };
        if (target.kind === 'bpmGroup') return { scope: 'bpmGroup', memberIndexes: target.memberIndexes };
        return {
            scope: 'note',
            noteIndex: target.noteIndex,
            connIndex: target.connIndex,
            span: target.span,
        };
    }, [target]);
    const diagnosticCtxRef = useRef(diagnosticCtx);
    diagnosticCtxRef.current = diagnosticCtx;

    // 校验调度器（两段提交非对称静默防抖：200ms 算一次；仍有 error 持 +600ms 合计 800ms 后提交；修复转绿 200ms 立即提交；Apply 立即结算）
    const scheduler = useMemo(() => createValidationScheduler<DiagnosticReport>({
        onPendingChange: setIsPendingValidation,
        onCommit: (nextReport) => {
            setReport(nextReport);
        },
    }), []);

    // 过期：有未应用草稿，且画布自上次同步后已变化（应用时需覆盖确认）
    const isStale = !generating && isDirty && (isBpmGroupView
        ? bpmGroupSnapshotText(notes, target) !== appliedGroupSnapshot
        : notes.length !== appliedNotesCount);

    const runDiagnostics = useCallback((codeText: string): DiagnosticReport => {
        return diagnoseChartCodeText(codeText, diagnosticCtxRef.current, DEFAULT_DIAGNOSTIC_RULE_SET_ID);
    }, []);

    const clearOpenValidateTimer = useCallback(() => {
        if (openValidateTimerRef.current !== null) {
            clearTimeout(openValidateTimerRef.current);
            openValidateTimerRef.current = null;
        }
    }, []);

    /** 统一重置编辑器文本与诊断/历史状态（打开 / 刷新 / 重置 / 应用失败共用） */
    const resetEditorBuffer = useCallback((jsonString: string) => {
        draftTextRef.current = jsonString;
        setActiveDiagId(null);
        setReport(EMPTY_REPORT(defaultRuleSet.id, defaultRuleSet.label));
        scheduler.resetBaseline(0);
        if (editorRef.current) {
            editorRef.current.setText(jsonString, { resetHistory: true });
        } else {
            // CodeMirrorBox 懒加载尚未完成时更新 seed key，确保挂上时拿到最新 initialText
            setEditorSeedKey((k) => k + 1);
        }
    }, [defaultRuleSet.id, defaultRuleSet.label, scheduler]);

    /**
     * 重置草稿（打开 / 换档 / 刷新 / 应用失败后都走同一落点）。
     */
    const resetDraft = useCallback((jsonString: string, snapshotCount: number, groupSnapshot: string | null = null) => {
        lastAppliedRef.current = jsonString;
        setLastAppliedCode(jsonString);
        setAppliedNotesCount(snapshotCount);
        setAppliedGroupSnapshot(groupSnapshot);
        setIsDirty(false);
        resetEditorBuffer(jsonString);
    }, [resetEditorBuffer]);

    const scheduleOpenValidation = (text: string) => {
        // 打开/换档后异步跑一轮校验（不置 "校验中…" 微态、不挡首帧）
        clearOpenValidateTimer();
        openValidateTimerRef.current = setTimeout(() => {
            openValidateTimerRef.current = null;
            scheduler.flushNow(() => runDiagnostics(text));
        }, VALIDATE_DEBOUNCE_MS);
    };

    const resolveDraftOrEmpty = (snapshot: ChartNote[]): CodeViewDraft =>
        buildCodeViewDraft(snapshot, target) ?? {
            text: target.kind === 'bpmGroup' ? bpmGroupCodeToJSON([]) : noteViewCodeToJSON([]),
            notesCount: snapshot.length,
            groupSnapshot: isBpmGroupView ? bpmGroupSnapshotText(snapshot, target) : null,
        };

    const scheduleDraftFill = () => {
        idleCancelRef.current = scheduleIdle(() => {
            const draft = resolveDraftOrEmpty(notesRef.current);
            startTransition(() => {
                resetDraft(draft.text, draft.notesCount, draft.groupSnapshot);
                setGenerating(false);
            });
            scheduleOpenValidation(draft.text);
        }, IDLE_TIMEOUT_MS);
    };

    const regenerateDraft = () => {
        idleCancelRef.current?.();
        clearOpenValidateTimer();
        if (rafCancelRef.current !== null) {
            cancelAnimationFrame(rafCancelRef.current);
            rafCancelRef.current = null;
        }
        scheduler.cancel();
        setOpenPopover(null);
        const snapshot = notesRef.current;
        if (isLightweightCodeTarget(snapshot, target, isPlayingRef.current)) {
            const draft = resolveDraftOrEmpty(snapshot);
            resetDraft(draft.text, draft.notesCount, draft.groupSnapshot);
            setGenerating(false);
            scheduleOpenValidation(draft.text);
            return;
        }
        setGenerating(true);
        draftTextRef.current = "";
        setIsDirty(false);
        setReport(EMPTY_REPORT(defaultRuleSet.id, defaultRuleSet.label));
        editorRef.current?.setText("", { resetHistory: true, placeholder: t('chartCode.generating') });
        if (isPlayingRef.current) {
            rafCancelRef.current = requestAnimationFrame(() => {
                rafCancelRef.current = null;
                scheduleDraftFill();
            });
            return;
        }
        scheduleDraftFill();
    };

    // 打开 / 面包屑换档时重建草稿（单向「画布→代码」）。只依赖 target。
    useEffect(() => {
        if (target.kind === 'note' && buildNoteCode(notes, target) === null) { close(); return; }
        if (target.kind === 'bpmGroup' && buildBpmGroupCode(notes, target) === null) { close(); return; }
        if (skipInitialRegenerateRef.current) {
            skipInitialRegenerateRef.current = false;
            scheduleOpenValidation(draftTextRef.current);
        } else {
            regenerateDraft();
        }
        return () => {
            if (rafCancelRef.current !== null) {
                cancelAnimationFrame(rafCancelRef.current);
                rafCancelRef.current = null;
            }
            idleCancelRef.current?.();
            idleCancelRef.current = null;
            clearOpenValidateTimer();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [target]);

    // 卸载时收掉待跑/待提交校验定时器
    useEffect(() => () => {
        clearOpenValidateTimer();
        scheduler.cancel();
    }, [clearOpenValidateTimer, scheduler]);

    // 点外部自动收起浮层（复用公共 useDismissOnOutside）
    useDismissOnOutside(
        openPopover !== null,
        () => setOpenPopover(null),
        [diagPopoverRef, settingsPopoverRef, statusPillBtnRef, settingsBtnRef],
    );

    // 弹窗全局捕获 Ctrl+F / Ctrl+H（含只读谱下抢在浏览器原生查找前拦截唤出内置查找框）
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (askCloseRef.current || askOverwriteRef.current) return;
            if ((event.ctrlKey || event.metaKey) && !event.altKey) {
                const lower = event.key.toLowerCase();
                if (lower === 'f') {
                    event.preventDefault();
                    event.stopPropagation();
                    setOpenPopover(null);
                    editorRef.current?.openSearch();
                    return;
                }
                if (lower === 'h') {
                    event.preventDefault();
                    event.stopPropagation();
                    setOpenPopover(null);
                    editorRef.current?.openSearch({
                        replace: !readOnlyRef.current && !generatingRef.current,
                    });
                }
            }
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, []);

    // 浮层展开时，Esc 优先只收起浮层不关主弹窗（即使焦点不在浮层内）
    useEffect(() => {
        if (openPopover === null) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || event.repeat) return;
            event.preventDefault();
            event.stopPropagation();
            setOpenPopover(null);
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [openPopover]);

    const getDefaultBPMCode = () => chartCodeProjectionText(convertChartCodeToNotes(defaultChartCode()));

    const requestClose = () => {
        if (askClose || askOverwrite) return;
        if (!generating && isDirty) {
            setAskClose(true);
            return;
        }
        close();
    };

    const handleDialogEscOrScrim = () => {
        if (openPopoverRef.current !== null) {
            setOpenPopover(null);
            return;
        }
        if (editorRef.current?.closeSearchIfOpen()) {
            editorRef.current.focus();
            return;
        }
        requestClose();
    };

    // 编辑变更回调（绝不同步 parse）：只同步 ref + dirty 标记 + 排入非对称防抖
    const handleCodeChange = useCallback((newCode: string) => {
        clearOpenValidateTimer();
        draftTextRef.current = newCode;
        const dirtyNow = !generatingRef.current && newCode !== lastAppliedRef.current;
        setIsDirty((prev) => (prev === dirtyNow ? prev : dirtyNow));
        scheduler.schedule(() => runDiagnostics(draftTextRef.current));
    }, [clearOpenValidateTimer, runDiagnostics, scheduler]);

    const handleCursorChange = useCallback((line: number, col: number) => {
        cursorReadoutRef.current?.setPos(line, col);
    }, []);

    // 对象视图回写被拒（如删光最后一条 BPM）：把错误物化进诊断浮层并弹 toast
    const rejectNoteApply = (errors: ValidationError[], sourceText: string) => {
        const nextReport = materializeValidationErrors(sourceText, errors, diagnosticCtxRef.current, report.ruleSetId);
        scheduler.resetBaseline(nextReport.errorCount);
        setReport(nextReport);
        showToast(tPlural('chartCode.alertErrors', errors.length), 'danger');
        setOpenPopover('diagnostics');
    };

    /** 应用失败的统一出口：回滚文本 + 清掉错误列表 */
    const failApply = (error: unknown) => {
        showToast(t('chartCode.applyFail', { message: (error as Error).message }), 'danger');
        resetDraft(lastAppliedCode, appliedNotesCount, appliedGroupSnapshot);
    };

    const commitApply = (parsedCode: ChartCodeNote[], text: string, refreshDiagnostics = false) => {
        try {
            const newNotes = convertChartCodeToNotes(parsedCode);
            // 回写画布与置保真一次完成
            applyChartCodeToCanvas(newNotes, text);
            // ADR-0005 §4.5：无音频导入谱面代码时，若代码比当前谱面长度更长，自动延长谱面长度到代码最后音符结束时间
            if (!canPlay) {
                const endSeconds = maxNoteEndSeconds(newNotes, beatDisplay, getBpmEvents(newNotes));
                if (endSeconds > audioSnap.chartDuration) {
                    session.setChartDuration(endSeconds);
                }
            }
            draftTextRef.current = text;
            lastAppliedRef.current = text;
            setLastAppliedCode(text);
            setAppliedNotesCount(newNotes.length);
            setIsDirty(false);
            editorRef.current?.setText(text, { resetHistory: true });
            if (refreshDiagnostics) {
                scheduler.flushNow(() => runDiagnostics(text));
            }
            showToast(t('chartCode.applyOk'), 'success');
        } catch (error) {
            failApply(error);
        }
    };

    // issue 264：组视图回写走对象视图同款 handleNotesChange
    const commitBpmGroupApply = (newNotes: ChartNote[], text: string) => {
        handleNotesChange(newNotes);
        draftTextRef.current = text;
        lastAppliedRef.current = text;
        setLastAppliedCode(text);
        setAppliedGroupSnapshot(target.kind === 'bpmGroup' ? bpmGroupSnapshotText(newNotes, target) : null);
        setIsDirty(false);
        showToast(t('chartCode.applyOk'), 'success');
        close();
    };

    // 应用谱面代码：立即取消防抖并同步结算一次校验，直接复用 parsedCode（零二次 parse）
    const handleApply = () => {
        if (readOnly) {
            onReadonlyReject?.();
            return;
        }
        clearOpenValidateTimer();
        const currentText = editorRef.current?.getText() ?? draftTextRef.current;
        draftTextRef.current = currentText;
        const settled = scheduler.flushNow(() => runDiagnostics(currentText));

        if (!settled.ok || settled.errorCount > 0) {
            showToast(tPlural('chartCode.alertErrorsApply', settled.errorCount), 'danger');
            setOpenPopover('diagnostics');
            return;
        }

        const parsedCode = settled.parsedCode ?? [];
        try {
            // issue 264：同位BPM 视图 —— 恰好 N 条原位替换，其余音符不动
            if (target.kind === 'bpmGroup') {
                const r = applyBpmGroupCode(notes, target, parsedCode);
                if (!r.ok) { rejectNoteApply(r.errors, currentText); return; }
                if (isStale) {
                    setAskOverwrite({ delta: 1, apply: () => commitBpmGroupApply(r.notes, currentText) });
                    return;
                }
                commitBpmGroupApply(r.notes, currentText);
                return;
            }
            // 对象视图（§5）：复用已解析的 parsedCode，不再二次 JSON.parse
            if (target.kind === 'note') {
                const r = applyNoteCode(notes, target, parsedCode);
                if (!r.ok) { rejectNoteApply(r.errors, currentText); return; }
                handleNotesChange(r.notes);
                showToast(t('chartCode.applyOk'), 'success'); // issue 227：与完整视图 commitApply 同款成功反馈
                close();
                return;
            }

            // issue 62：至少一条 BPM，一条 BPM 都没有时强制补默认 120@0
            const ensured = ensureChartCodeBpm(parsedCode);
            const appliedText = ensured.injected
                ? chartCodeProjectionText(convertChartCodeToNotes(ensured.code))
                : currentText;
            if (isStale) {
                setAskOverwrite({
                    delta: Math.abs(notes.length - appliedNotesCount),
                    apply: () => commitApply(ensured.code, appliedText, ensured.injected),
                });
                return;
            }
            commitApply(ensured.code, appliedText, ensured.injected);
        } catch (error) {
            failApply(error);
        }
    };

    // 重置为默认BPM状态（仅完整代码视图，只读谱拦截）
    const handleReset = () => {
        if (readOnly) {
            onReadonlyReject?.();
            return;
        }
        const defaultCode = getDefaultBPMCode();
        clearOpenValidateTimer();
        scheduler.cancel();
        setOpenPopover(null);
        setIsDirty(!generating && defaultCode !== lastAppliedCode);
        resetEditorBuffer(defaultCode);
    };

    // 用画布刷新代码
    const handleRefreshFromCanvas = () => {
        clearOpenValidateTimer();
        scheduler.cancel();
        setOpenPopover(null);
        regenerateDraft();
    };

    // 复制到剪贴板
    const handleCopy = async () => {
        try {
            const text = editorRef.current?.getText() ?? draftTextRef.current;
            await navigator.clipboard.writeText(text);
            showToast(t('chartCode.copyOk'), 'success');
        } catch (error) {
            showToast(t('chartCode.copyFail', { message: (error as Error).message }), 'danger');
        }
    };

    // 另存为：走保真判定入口
    const handleSaveAs = async () => {
        try {
            await exportChartCodeSaveAs(
                notes,
                isChartView ? undefined : target,
                chartCodeFidelity,
            );
        } catch (error) {
            showToast(t('chartCode.exportFail', { message: (error as Error).message }), 'danger');
        }
    };

    const togglePopover = useCallback((kind: Exclude<PopoverKind, null>) => {
        setOpenPopover((prev) => {
            const next = prev === kind ? null : kind;
            if (next !== null) {
                editorRef.current?.closeSearchIfOpen();
            }
            return next;
        });
    }, []);

    const handleSearchOpenChange = useCallback((open: boolean) => {
        if (open) {
            setOpenPopover(null);
        }
    }, []);

    const jumpToDiagnostic = (diag: Diagnostic) => {
        setActiveDiagId(diag.id);
        editorRef.current?.selectAndReveal(diag.range.start, diag.range.end);
        setOpenPopover(null);
    };

    const effectiveFilter: DiagnosticFilter =
        (activeFilter === 'error' && report.errorCount === 0) ||
        (activeFilter === 'warning' && report.warningCount === 0)
            ? 'all'
            : activeFilter;

    const filteredDiagnostics = useMemo(() => {
        if (effectiveFilter === 'all') return report.diagnostics;
        return report.diagnostics.filter((d) => d.severity === effectiveFilter);
    }, [effectiveFilter, report.diagnostics]);

    const visibleDiagnostics = filteredDiagnostics.slice(0, MAX_VISIBLE_DIAGNOSTICS);
    const overflowCount = Math.max(0, filteredDiagnostics.length - MAX_VISIBLE_DIAGNOSTICS);

    const hasErrors = !generating && report.errorCount > 0;
    const hasWarnings = !generating && report.warningCount > 0;
    const hasBoth = hasErrors && hasWarnings;

    const statusPillClass = (() => {
        if (generating) return 'chart-code-modal__status-pill is-icon-only is-ok';
        if (isPendingValidation) return 'chart-code-modal__status-pill is-typing';
        if (hasErrors) return 'chart-code-modal__status-pill is-error';
        if (hasWarnings) return 'chart-code-modal__status-pill is-warn';
        return 'chart-code-modal__status-pill is-icon-only is-ok';
    })();

    const statusPillTitle = (() => {
        if (generating) return t('chartCode.statusOkTooltip');
        if (isPendingValidation) return t('chartCode.statusTypingTooltip');
        if (hasBoth) {
            return t('chartCode.statusBothTooltip', {
                errors: report.errorCount,
                warnings: report.warningCount,
            });
        }
        if (hasErrors) return t('chartCode.statusErrTooltip', { count: report.errorCount });
        if (hasWarnings) return t('chartCode.statusWarnTooltip', { count: report.warningCount });
        return t('chartCode.statusOkTooltip');
    })();

    // issue 69：第 2 档文案；issue 264：同位BPM；issue 93/95：四档面包屑 完整谱面代码 › 所属滑条 › 子段代码 › 音符代码
    const trailNote = trail && 'noteIndex' in trail ? trail : null;
    const trailGroup = trail && 'memberIndexes' in trail ? trail : null;
    const crumb2Label = trailGroup ? t('chartCode.bpmGroup')
        : trailNote?.connIndex !== undefined || trailNote?.span !== undefined ? t('chartCode.slideParent') : t('chartCode.note');
    const showSelectionHint = isChartView && selectedItems.length >= 2;

    const navigateAndResetPopover = (nextTarget: CodeEditorTarget) => {
        setOpenPopover(null);
        navigate(nextTarget);
    };

    const dialogHead = (
        <div className="chart-code-modal__crumbs">
            <div className="chart-code-modal__crumb-trail">
                {/* 第 1 档：完整谱面代码 */}
                {isChartView ? (
                    <span className="chart-code-modal__crumb-current" aria-current="page">{t('chartCode.full')}</span>
                ) : (
                    <button
                        type="button"
                        className="chart-code-modal__crumb-btn"
                        onClick={() => navigateAndResetPopover({ kind: 'chart' })}
                        title={t('chartCode.full')}
                    >
                        {t('chartCode.full')}
                    </button>
                )}
                {/* 第 2 档 */}
                {trail && (
                    <>
                        <span className="chart-code-modal__crumb-sep">›</span>
                        {!isChartView && !isNodeView && !isSegmentView && !(trailGroup && !isBpmGroupView) ? (
                            <span className="chart-code-modal__crumb-current" aria-current="page">{crumb2Label}</span>
                        ) : (
                            <button
                                type="button"
                                className="chart-code-modal__crumb-btn"
                                onClick={() => {
                                    if (trailGroup) navigateAndResetPopover({ kind: 'bpmGroup', memberIndexes: trailGroup.memberIndexes });
                                    else if (trailNote) navigateAndResetPopover({ kind: 'note', noteIndex: trailNote.noteIndex });
                                }}
                                title={crumb2Label}
                            >
                                {crumb2Label}
                            </button>
                        )}
                    </>
                )}
                {/* 第 3 档（issue 93）：子段代码 */}
                {trailNote?.span !== undefined && (
                    <>
                        <span className="chart-code-modal__crumb-sep">›</span>
                        {isSegmentView ? (
                            <span className="chart-code-modal__crumb-current" aria-current="page">{t('chartCode.segment')}</span>
                        ) : (
                            <button
                                type="button"
                                className="chart-code-modal__crumb-btn"
                                onClick={() => navigateAndResetPopover({ kind: 'note', noteIndex: trailNote.noteIndex, span: trailNote.span })}
                                title={t('chartCode.segment')}
                            >
                                {t('chartCode.segment')}
                            </button>
                        )}
                    </>
                )}
                {/* 第 4 档（issue 95）：音符代码 */}
                {trailNote?.connIndex !== undefined && (
                    <>
                        <span className="chart-code-modal__crumb-sep">›</span>
                        {isNodeView ? (
                            <span className="chart-code-modal__crumb-current" aria-current="page">{t('chartCode.note')}</span>
                        ) : (
                            <button
                                type="button"
                                className="chart-code-modal__crumb-btn"
                                onClick={() => navigateAndResetPopover({ kind: 'note', noteIndex: trailNote.noteIndex, connIndex: trailNote.connIndex })}
                                title={t('chartCode.note')}
                            >
                                {t('chartCode.note')}
                            </button>
                        )}
                    </>
                )}
            </div>

            {/* 右上角控件组：[Bestdori v2] · [状态药丸] · [⚙ 设置] · [✕ 关闭] */}
            <div className="chart-code-modal__head-actions">
                <span
                    className="chart-code-modal__rule-badge"
                    title={t('chartCode.ruleSetTitle', { label: report.ruleSetLabel })}
                >
                    {report.ruleSetLabel}
                </span>

                <button
                    ref={statusPillBtnRef}
                    type="button"
                    className={statusPillClass}
                    aria-haspopup="dialog"
                    aria-expanded={openPopover === 'diagnostics'}
                    aria-controls="chart-code-diag-popover"
                    aria-label={statusPillTitle}
                    title={statusPillTitle}
                    onClick={() => togglePopover('diagnostics')}
                >
                    {!generating && isPendingValidation ? (
                        <>
                            <span className="chart-code-modal__typing-dot" aria-hidden="true">●</span>
                            <span>{t('chartCode.statusTyping')}</span>
                        </>
                    ) : hasBoth ? (
                        <>
                            <span className="chart-code-modal__pill-metric chart-code-modal__pill-metric--err">
                                <XCircle size={13} aria-hidden="true" />
                                <span>{report.errorCount}</span>
                            </span>
                            <span className="chart-code-modal__pill-divider" aria-hidden="true" />
                            <span className="chart-code-modal__pill-metric chart-code-modal__pill-metric--warn">
                                <AlertTriangle size={13} aria-hidden="true" />
                                <span>{report.warningCount}</span>
                            </span>
                            <span className="chart-code-modal__pill-chevron" aria-hidden="true">
                                <ChevronDown size={12} />
                            </span>
                        </>
                    ) : hasErrors ? (
                        <>
                            <span className="chart-code-modal__pill-metric">
                                <XCircle size={13} aria-hidden="true" />
                                <span>{report.errorCount}</span>
                            </span>
                            <span className="chart-code-modal__pill-chevron" aria-hidden="true">
                                <ChevronDown size={12} />
                            </span>
                        </>
                    ) : hasWarnings ? (
                        <>
                            <span className="chart-code-modal__pill-metric">
                                <AlertTriangle size={13} aria-hidden="true" />
                                <span>{report.warningCount}</span>
                            </span>
                            <span className="chart-code-modal__pill-chevron" aria-hidden="true">
                                <ChevronDown size={12} />
                            </span>
                        </>
                    ) : (
                        <Check size={14} strokeWidth={2.4} aria-hidden="true" />
                    )}
                </button>

                <button
                    ref={settingsBtnRef}
                    type="button"
                    className="chart-code-modal__icon-btn"
                    aria-haspopup="dialog"
                    aria-expanded={openPopover === 'settings'}
                    aria-controls="chart-code-settings-popover"
                    aria-label={t('chartCode.settings')}
                    title={t('chartCode.settings')}
                    onClick={() => togglePopover('settings')}
                >
                    <svg
                        className="chart-code-modal__gear-svg"
                        width="16"
                        height="16"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.9"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                    >
                        <g className="chart-code-modal__gear-rotor">
                            <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
                            <circle cx="12" cy="12" r="3" />
                        </g>
                    </svg>
                </button>

                <button
                    type="button"
                    className="chart-code-modal__icon-btn"
                    onClick={requestClose}
                    title={t('chartCode.close')}
                    aria-label={t('chartCode.close')}
                >
                    <X size={16} aria-hidden="true" />
                </button>
            </div>
        </div>
    );

    const fontSizeOptions: ReadonlyArray<{ value: CodeEditorFontSize; label: string }> = [
        { value: 'sm', label: t('chartCode.fontSizeSm') },
        { value: 'md', label: t('chartCode.fontSizeMd') },
        { value: 'lg', label: t('chartCode.fontSizeLg') },
    ];
    const inlineDiagOptions: ReadonlyArray<{ value: CodeEditorInlineDiagnostics; label: string }> = [
        { value: 'off', label: t('chartCode.inlineDiagOff') },
        { value: 'mark', label: t('chartCode.inlineDiagMark') },
        { value: 'markHover', label: t('chartCode.inlineDiagMarkHover') },
    ];

    return (
        <>
            <Dialog
                size="lg"
                head={dialogHead}
                onClose={handleDialogEscOrScrim}
                footerAlign="start"
                footer={(
                    <>
                        {/* 空壳期不可应用；已提交错误存在时禁用应用（防抖持有期保持可用态不闪烁） */}
                        <ActionBtn onClick={handleApply} disabled={!report.ok || generating} variant="primary">
                            {t('chartCode.apply')}
                        </ActionBtn>
                        <ActionBtn onClick={handleRefreshFromCanvas}>
                            <RefreshCw size={16} />{t('chartCode.refresh')}
                        </ActionBtn>
                        {isChartView && (
                            <ActionBtn onClick={handleReset} disabled={generating || Boolean(readOnly)}>
                                <RotateCcw size={16} />{t('chartCode.reset')}
                            </ActionBtn>
                        )}
                        <ActionBtn onClick={handleCopy} disabled={generating}>
                            <Copy size={16} />{t('chartCode.copy')}
                        </ActionBtn>
                        <ActionBtn onClick={handleSaveAs}>
                            <Download size={16} />{t('chartCode.saveAs')}
                        </ActionBtn>
                        {isDirty && <span className="chart-code-modal__dirty">{t('chartCode.dirty')}</span>}
                        <span className="dialog__spacer" />
                        <CursorPosReadout ref={cursorReadoutRef} />
                        <ActionBtn onClick={requestClose}>{t('chartCode.close')}</ActionBtn>
                    </>
                )}
            >
                {/* 多选提示行（§2）：非阻断，仅说明本视图展示的是完整谱面 */}
                {showSelectionHint && (
                    <div className="chart-code-modal__banner chart-code-modal__banner--accent">
                        {t('chartCode.selectionHint', { count: selectedItems.length })}
                    </div>
                )}

                {/* 过期提示：草稿未应用 + 画布已变动 */}
                {isStale && (
                    <div className="chart-code-modal__banner chart-code-modal__banner--warn">
                        <span>{t('chartCode.stale', { count: isBpmGroupView ? 1 : Math.abs(notes.length - appliedNotesCount) })}</span>
                        <ActionBtn onClick={handleRefreshFromCanvas}><RefreshCw size={14} />{t('chartCode.refreshCanvas')}</ActionBtn>
                    </div>
                )}

                <div className="chart-code-modal__stage">
                    <div className="chart-code-modal__editor-shell">
                        <Suspense
                            fallback={(
                                <div className="chart-code-modal__cm-loading">
                                    {t('chartCode.generating')}
                                </div>
                            )}
                        >
                            <LazyCodeMirrorBox
                                key={editorSeedKey}
                                ref={editorRef}
                                initialText={draftTextRef.current}
                                readOnly={generating || Boolean(readOnly)}
                                wordWrap={codeEditorSettings.wordWrap}
                                lineNumbers={codeEditorSettings.lineNumbers}
                                fontSize={codeEditorSettings.fontSize}
                                syntaxHighlight={codeEditorSettings.syntaxHighlight}
                                inlineDiagnostics={codeEditorSettings.inlineDiagnostics}
                                placeholder={generating ? t('chartCode.generating') : t('chartCode.placeholder')}
                                diagnostics={generating ? [] : report.diagnostics}
                                normalizeOnPaste={isChartView}
                                onChange={handleCodeChange}
                                onCursorChange={handleCursorChange}
                                onSearchOpenChange={handleSearchOpenChange}
                            />
                        </Suspense>
                    </div>

                    {/* 诊断列表浮层 */}
                    <div
                        ref={diagPopoverRef}
                        id="chart-code-diag-popover"
                        role="dialog"
                        aria-label={t('chartCode.diagPanelLabel')}
                        aria-hidden={openPopover !== 'diagnostics'}
                        data-esc-layer={openPopover === 'diagnostics' ? '' : undefined}
                        className={`chart-code-modal__popover chart-code-modal__diag-popover${openPopover === 'diagnostics' ? ' is-open' : ''}`}
                    >
                        <div className="chart-code-modal__popover-head">
                            {hasBoth ? (
                                <div
                                    className="chart-code-modal__filter-tabs"
                                    role="tablist"
                                    aria-label={t('chartCode.diagFilterLabel')}
                                >
                                    <button
                                        type="button"
                                        role="tab"
                                        aria-selected={effectiveFilter === 'all'}
                                        className={`chart-code-modal__filter-tab${effectiveFilter === 'all' ? ' is-selected' : ''}`}
                                        onClick={(e) => { e.stopPropagation(); setActiveFilter('all'); }}
                                    >
                                        {t('chartCode.diagFilterAll')} <span>{report.diagnostics.length}</span>
                                    </button>
                                    <button
                                        type="button"
                                        role="tab"
                                        aria-selected={effectiveFilter === 'error'}
                                        className={`chart-code-modal__filter-tab${effectiveFilter === 'error' ? ' is-selected' : ''}`}
                                        onClick={(e) => { e.stopPropagation(); setActiveFilter('error'); }}
                                    >
                                        {t('chartCode.diagFilterError')} <span>{report.errorCount}</span>
                                    </button>
                                    <button
                                        type="button"
                                        role="tab"
                                        aria-selected={effectiveFilter === 'warning'}
                                        className={`chart-code-modal__filter-tab${effectiveFilter === 'warning' ? ' is-selected' : ''}`}
                                        onClick={(e) => { e.stopPropagation(); setActiveFilter('warning'); }}
                                    >
                                        {t('chartCode.diagFilterWarning')} <span>{report.warningCount}</span>
                                    </button>
                                </div>
                            ) : (
                                <span
                                    className={`chart-code-modal__summary-chip ${
                                        hasErrors
                                            ? 'chart-code-modal__summary-chip--err'
                                            : hasWarnings
                                                ? 'chart-code-modal__summary-chip--warn'
                                                : 'chart-code-modal__summary-chip--ok'
                                    }`}
                                >
                                    {hasErrors ? (
                                        <>
                                            <XCircle size={13} aria-hidden="true" />
                                            <span>{t('chartCode.diagSummaryErrors', { count: report.errorCount })}</span>
                                        </>
                                    ) : hasWarnings ? (
                                        <>
                                            <AlertTriangle size={13} aria-hidden="true" />
                                            <span>{t('chartCode.diagSummaryWarnings', { count: report.warningCount })}</span>
                                        </>
                                    ) : (
                                        <>
                                            <Check size={13} aria-hidden="true" />
                                            <span>{t('chartCode.diagSummaryOk')}</span>
                                        </>
                                    )}
                                </span>
                            )}
                            <button
                                type="button"
                                className="chart-code-modal__icon-btn chart-code-modal__icon-btn--sm"
                                title={t('chartCode.collapse')}
                                aria-label={t('chartCode.collapseAria')}
                                onClick={(e) => { e.stopPropagation(); setOpenPopover(null); }}
                            >
                                <ChevronUp size={15} aria-hidden="true" />
                            </button>
                        </div>

                        <div className="chart-code-modal__diag-list">
                            {openPopover !== 'diagnostics' ? null : visibleDiagnostics.length === 0 ? (
                                <div className="chart-code-modal__diag-empty">
                                    <span className="chart-code-modal__diag-empty-icon">
                                        <Check size={15} aria-hidden="true" />
                                    </span>
                                    <span>{t('chartCode.diagEmpty')}</span>
                                </div>
                            ) : (
                                <>
                                    {visibleDiagnostics.map((d) => {
                                        const isErr = d.severity === 'error';
                                        const metaParts: { key: string; node: ReactElement }[] = [];
                                        if (d.displayMeta.beatLabel !== null) {
                                            metaParts.push({
                                                key: 'beat',
                                                node: (
                                                    <span className="chart-code-modal__beat-chip">
                                                        {t('validate.formatBeat', { beat: d.displayMeta.beatLabel })}
                                                    </span>
                                                ),
                                            });
                                        }
                                        if (d.displayMeta.subject) {
                                            metaParts.push({ key: 'subj', node: <span>{d.displayMeta.subject}</span> });
                                        }
                                        if (d.displayMeta.field) {
                                            metaParts.push({
                                                key: 'field',
                                                node: <span className="chart-code-modal__mono">{d.displayMeta.field}</span>,
                                            });
                                        }
                                        return (
                                            <button
                                                key={d.id}
                                                type="button"
                                                className={`chart-code-modal__diag-row${activeDiagId === d.id ? ' is-active' : ''}`}
                                                onClick={() => jumpToDiagnostic(d)}
                                            >
                                                <span className={`chart-code-modal__sev-badge chart-code-modal__sev-badge--${d.severity}`}>
                                                    {isErr ? <XCircle size={13} aria-hidden="true" /> : <AlertTriangle size={13} aria-hidden="true" />}
                                                </span>
                                                <div className="chart-code-modal__diag-body">
                                                    <div className="chart-code-modal__diag-msg">{d.message}</div>
                                                    <div className="chart-code-modal__diag-meta">
                                                        <div className="chart-code-modal__diag-tags">
                                                            {metaParts.map((part, idx) => (
                                                                <Fragment key={part.key}>
                                                                    {idx > 0 && <span className="chart-code-modal__diag-sep" aria-hidden="true">·</span>}
                                                                    {part.node}
                                                                </Fragment>
                                                            ))}
                                                        </div>
                                                        <span className="chart-code-modal__diag-loc">
                                                            {t('chartCode.diagLineCol', { line: d.range.line, col: d.range.col })}
                                                        </span>
                                                    </div>
                                                </div>
                                            </button>
                                        );
                                    })}
                                    {overflowCount > 0 && (
                                        <div className="chart-code-modal__diag-more">
                                            {t('chartCode.errorsMore', { count: overflowCount })}
                                        </div>
                                    )}
                                </>
                            )}
                        </div>
                    </div>

                    {/* 编辑器显示设置浮层 */}
                    <div
                        ref={settingsPopoverRef}
                        id="chart-code-settings-popover"
                        role="dialog"
                        aria-label={t('chartCode.settings')}
                        aria-hidden={openPopover !== 'settings'}
                        data-esc-layer={openPopover === 'settings' ? '' : undefined}
                        className={`chart-code-modal__popover chart-code-modal__settings-popover${openPopover === 'settings' ? ' is-open' : ''}`}
                    >
                        <div className="chart-code-modal__popover-head">
                            <span>{t('chartCode.settings')}</span>
                            <button
                                type="button"
                                className="chart-code-modal__icon-btn chart-code-modal__icon-btn--sm"
                                title={t('chartCode.collapse')}
                                aria-label={t('chartCode.collapseAria')}
                                onClick={(e) => { e.stopPropagation(); setOpenPopover(null); }}
                            >
                                <ChevronUp size={15} aria-hidden="true" />
                            </button>
                        </div>

                        <div className="chart-code-modal__settings-body">
                            <div className="chart-code-modal__setting-row">
                                <span className="chart-code-modal__setting-label">{t('chartCode.wordWrap')}</span>
                                <button
                                    type="button"
                                    role="switch"
                                    aria-checked={codeEditorSettings.wordWrap}
                                    aria-label={t('chartCode.wordWrap')}
                                    className={`switch${codeEditorSettings.wordWrap ? ' is-on' : ''}`}
                                    onClick={() => setCodeEditor({ wordWrap: !codeEditorSettings.wordWrap })}
                                >
                                    <span />
                                </button>
                            </div>

                            <div className="chart-code-modal__setting-row">
                                <span className="chart-code-modal__setting-label">{t('chartCode.lineNumbers')}</span>
                                <button
                                    type="button"
                                    role="switch"
                                    aria-checked={codeEditorSettings.lineNumbers}
                                    aria-label={t('chartCode.lineNumbers')}
                                    className={`switch${codeEditorSettings.lineNumbers ? ' is-on' : ''}`}
                                    onClick={() => setCodeEditor({ lineNumbers: !codeEditorSettings.lineNumbers })}
                                >
                                    <span />
                                </button>
                            </div>

                            <div className="chart-code-modal__setting-row chart-code-modal__setting-row--divided">
                                <span className="chart-code-modal__setting-label">{t('chartCode.fontSize')}</span>
                                {openPopover === 'settings' && (
                                    <SegmentedControl
                                        size="sm"
                                        label={t('chartCode.fontSize')}
                                        value={codeEditorSettings.fontSize}
                                        options={fontSizeOptions}
                                        onChange={(fontSize) => setCodeEditor({ fontSize })}
                                    />
                                )}
                            </div>

                            <div className="chart-code-modal__setting-row chart-code-modal__setting-row--divided">
                                <span className="chart-code-modal__setting-label">{t('chartCode.syntaxHighlight')}</span>
                                <button
                                    type="button"
                                    role="switch"
                                    aria-checked={codeEditorSettings.syntaxHighlight}
                                    aria-label={t('chartCode.syntaxHighlight')}
                                    className={`switch${codeEditorSettings.syntaxHighlight ? ' is-on' : ''}`}
                                    onClick={() => setCodeEditor({ syntaxHighlight: !codeEditorSettings.syntaxHighlight })}
                                >
                                    <span />
                                </button>
                            </div>

                            <div className="chart-code-modal__setting-row">
                                <span className="chart-code-modal__setting-label">{t('chartCode.inlineDiagnostics')}</span>
                                {openPopover === 'settings' && (
                                    <SegmentedControl
                                        size="sm"
                                        label={t('chartCode.inlineDiagnostics')}
                                        value={codeEditorSettings.inlineDiagnostics}
                                        options={inlineDiagOptions}
                                        onChange={(inlineDiagnostics) => setCodeEditor({ inlineDiagnostics })}
                                    />
                                )}
                            </div>
                        </div>
                    </div>
                </div>
            </Dialog>

            {/* 两处确认弹窗（丢弃草稿 / 覆盖应用） */}
            {askClose && (
                <ConfirmDialog
                    title={t('chartCode.confirmCloseTitle')}
                    message={t('chartCode.confirmClose')}
                    confirmLabel={t('ui.discard')}
                    onConfirm={() => { setAskClose(false); close(); }}
                    onCancel={() => setAskClose(false)}
                />
            )}
            {askOverwrite && (
                <ConfirmDialog
                    title={t('chartCode.confirmOverwriteTitle', { count: askOverwrite.delta })}
                    message={t('chartCode.confirmOverwrite')}
                    confirmLabel={t('ui.overwrite')}
                    onConfirm={() => {
                        const pending = askOverwrite;
                        setAskOverwrite(null);
                        pending.apply();
                    }}
                    onCancel={() => setAskOverwrite(null)}
                />
            )}
        </>
    );
}
