import { Fragment, memo, useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo, forwardRef, useImperativeHandle } from "react";
import type { BpmNote, ChartNote } from "../../types";
import CanvasSpriteIcon from '../../../ui/CanvasSpriteIcon';
import {
  clickOps, execSlideOps, execBpmOps, execMirrorVerticalOps, execMirrorOps,
  execDeleteOps, execCopyOps, execCutOps,
  type MatrixOp, type MatrixTool, type SlidePoint, type SnapPos,
} from '../../editing/ToolActionMatrix';
import { execCurveOps, type CurveDraft } from '../../editing/CurveTool';
import {
  GestureSession, type GestureOp, type GestureResult, type GestureSessionHost,
} from '../../editing/GestureSession';
import {
  LANES, LANE_WIDTH,
  TRACK_CHROME_TOTAL, type ChartGeometry, type SurfaceSize,
} from '../../geometry/ChartGeometry';
import { useEditing, useUI, usePlayback, usePlaybackState, useConfig } from '../../../app/ProviderTree';
import { useChartCodeEditor } from '../code-editor/ChartCodeEditorProvider';
import {
  createRenderTarget, resolveCanvasDpr, normalizeBackgroundOpacity, findItemAt, findBpmLineAt, resolveHoverItem, resolveBpmGroupHit,
  displayOptionsFromSettings, warmupBandStripStyles,
  RefreshRateEstimator, DEFAULT_FRAME_INTERVAL_MS,
  type FrameView, type RenderTarget, type ViewportState,
} from '../../../rendering';
import playbackMarkerSvgUrl from '../../../assets/playback-marker/flag.svg?url';
import { PLAYBACK_MARKER_LAYOUT, PLAYBACK_MARKER_CLIP_PATH } from '../../../rendering/playbackMarker';
import { buildActiveNoteIcons, normalizeNoteSkinSelection } from '../../../rendering/skin/noteSkin';
import { GUTTER_LABEL_FONT_PX, measureGutterLabelWidth, layoutBpmGutter, bpmCoincidentKey, bpmExpandedNumeralsOnCanvas, bpmInlineInputBox } from '../../../rendering/gutterLabels';
import { useBackgroundSkin } from '../../../rendering/skin/useBackgroundSkin';
import { countChartNotes, countNotesUpToPos } from '../../editing/NoteEditing';
import { buildPatternPastePayload } from '../../../patterns/paste';
import { parseBpmInput } from '../../editing/BpmInput';
import { t } from '../../../i18n';
import { showToast } from '../../../ui/Toast';
import {
  hitPlaybackMarkerAt, hitBpmGutterAt,
  isInsideSurface,
  canPlaceAtCursor, resolveExecNoteCodeHit,
} from '../../editing/CanvasGesture';
import { applyChartWheelScroll, ctrlWheelZoomFactor } from './wheelScroll';
import { shouldRenderCanvasOnLayoutChange, type LayoutRenderSnapshot } from './layoutRenderGuard';
// issue 294：曲线作用浮标（Curve apply chip）会话探测与 O(1) 极值锚点投影
import {
    availableSpanApplyModes, computeSessionBounds, detectCurveApply,
    sessionGuidePaths, targetsHaveCurvedContour,
} from '../../editing/CurveApplySession';
import {
    getCurveApplySession, setCurveApplyAnchor, setCurveApplySession, useCurveApplySession,
} from '../../editing/curveApplyStore';
import { makeCoords } from '../../../rendering/coords';
// 画布实时信息叠加（issue 22 / issue 179 / issue 188）：判定线处 BPM（左下）+ 已过 / 总数（右下）。
// 独立子组件消费 currentSeconds，使 80ms 时间码节流更新只重渲本轻量 HUD，不触发整张画布重渲染。
const CanvasPlayheadHud = memo(function CanvasPlayheadHud({
    geometry,
    notes,
    beatDisplay,
    rightInset = 0,
}: {
    geometry: ChartGeometry;
    notes: ChartNote[];
    beatDisplay: number;
    rightInset?: number;
}) {
    const { currentSeconds } = usePlayback();
    // issue 269：计数走**时间域**（播放秒 × 像素密度 = 布局坐标），不再经「秒 → 最大 beat 解」；
    // 倒流区里 beat → 时间非单调，按拍阈值会提前计入 / 经过不动。
    const passedNoteCount = useMemo(
        () => countNotesUpToPos(
            notes,
            currentSeconds * geometry.virtualPxPerSecond,
            beatDisplay,
            (beat) => geometry.timeline.positionOfBeat(beat),
        ),
        [notes, currentSeconds, geometry, beatDisplay],
    );
    const totalNoteCount = useMemo(() => countChartNotes(notes), [notes]);
    const playheadBpm = geometry.bpmAtSeconds(currentSeconds);
    return (
        <div data-testid="canvas-readout" style={{
            position: 'absolute', left: 0, right: rightInset, bottom: 8,
            display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between',
            pointerEvents: 'none', zIndex: 20, padding: '0 12px',
            fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums',
            fontSize: 'var(--text-sm)', color: 'rgba(230,236,239,0.75)',
            textShadow: '0 1px 2px rgba(0,0,0,0.8)',
        }}>
            <span title={`BPM: ${playheadBpm}`}>BPM {playheadBpm}</span>
            <span title={t('canvas.passedNotes')}>♪ {passedNoteCount} / {totalNoteCount}</span>
        </div>
    );
});

interface FinalVirtualCanvasProps {
  /** 当前工程 id（issue 45：拆除顶层 key remount 后用于显式清空工程级瞬态编辑态） */
  projectId?: string | null;
  /** issue 218 判定线向上偏移（CSS px） */
  judgeLineOffsetY?: number;
  // 仅留 onScrollChange（虚拟高度需经 Editor 同步给滚动条容器）；其余状态经 hooks 直读（ADR-0003 §7）
  onScrollChange?: (scrollY: number, virtualHeight: number) => void;
  /**
   * issue 110：**滚动宿主**（Editor 的 `overflow:auto` 容器）。Shift+滚轮被浏览器映射为横向滚动，
   * 而容器 `overflowX:hidden` 会把它吃掉 → 画布在这里把它转回纵向。画布自己滚不动（它不是滚动容器）。
   */
  scrollHostRef?: React.RefObject<HTMLDivElement | null>;
  /** issue 134：与 useScrollModel 同一份布局轴几何（Editor 经 useChartSpace 注入） */
  geometry: ChartGeometry;
  /**
   * 渲染面尺寸（CSS 像素，ADR-0006 §1）：由 Editor 经 ResizeObserver 提供；缓冲 = surface × dpr
   * issue 50（Q8 a / Q24 a）：null = RO 尚未回调（mount 后 0~16ms），
   * 组件不渲染（不画判定线、不响应指针——保护所有依赖 surface 的几何/绘制）
   */
  surface: SurfaceSize | null;
  /** 工作台激活态（issue 28 表面契约透传）：false→true（回到工作台）时强制补一帧——
   *  保活隐藏期间背景皮肤的换图/开关/透明度变化不经过任何画布交互路径（issue 29 用户反馈2），激活即重绘保证所见为最新 */
  active?: boolean;
  readOnly?: boolean;
  onReadonlyReject?: () => void;
  /** issue 299：右侧小地图开启时，右下角读数（♪ 已过/总数）向左避让的像素数 */
  rightHudInset?: number;
}

export type CanvasScrollListener = (scrollY: number, effectiveScale: number) => void;

/**
 * 画布 imperative 句柄（架构深化评审候选 1 收窄 + ADR-0008 §3 执行键入口）：
 * 只暴露 Editor 需要让画布【跟随/代执行】的动作与起点标记状态；
 * 秒↔scrollY↔滚动条 的数学全部收敛到 PlaybackScrollModel，不再经此 ref 协议跨组件调用。
 */
export type ScrollSource = 'scrollbar' | 'wheel' | 'playbar' | 'playback';

export interface FinalVirtualCanvasHandle {
  /** 应用目标 scrollY（画布跟随）：值由 PlaybackScrollModel 计算，画布内部钳制到可滚范围。 */
  setScrollY: (scrollY: number, source?: ScrollSource) => void;
  /** issue 299：无 React 状态订阅画布实时 scrollY（含播放 RAF 每帧推进），供小地图视口框与联动滚动使用。 */
  subscribeScroll?: (listener: CanvasScrollListener) => () => void;
  /** issue 299：读取画布当前实时 scrollY 与生效缩放（小地图挂载/同步初态用）。 */
  getLiveScroll?: () => { scrollY: number; effectiveScale: number };
  /** issue 299：Ctrl+滚轮缩放入口（小地图与画布同源，判定线锚定）。 */
  zoomByWheelDelta?: (deltaY: number) => void;
  /** issue 101：播放 RAF 启动/停止时同步打标，避免首帧仍走无预算的静止重建。 */
  setPlaybackActive?: (active: boolean) => void;
  /** issue 213：由外部 rAF 循环或测试注入当前屏幕帧间隔（ms），驱动瓦片调度器按 60Hz/120Hz/144Hz 自适应 */
  setFrameInterval?: (intervalMs: number) => void;
  /** 播放起点（ADR-0004 §4）：Editor 经此做回跳。**秒**（时间轴锚定，issue 152）。 */
  getMarkerSeconds?: () => number | null;
  /** 切谱面/重对齐音频时清空画布持有的标记点（issue 45） */
  clearMarker?: () => void;
  /** Esc 快照（issue 135）：手势四旗 + 锚点；选区 / 持工具态由 Editor 填进 resolveEscapeTarget。 */
  getEscapeFlags?: () => {
    pen: boolean;
    drag: boolean;
    box: boolean;
    rightHeld: boolean;
    anchor: boolean;
  };
  /** Esc 第②档执行器：有进行中手势则取消并返回 true（政策在 resolveEscapeTarget）。 */
  cancelActiveGesture?: () => boolean;
  /** Esc 第③档执行器：有待连接滑条锚点/曲线草稿则取消并返回 true。 */
  cancelPendingSlide?: () => boolean;
  /** Ctrl+`（§3）：光标处放置 BPM 线（默认值沿用上次的值）→ 打开 §5 就地编辑；光标不在画布 = 无事发生 */
  execBpm?: () => void;
  /** Ctrl+E（§3）：有选区 → §4 组合成滑条；无选区 → 光标处放临时端点（与鼠标两击共用 slideBuffer） */
  execSlide?: () => void;
  /** Shift+W（验收反馈 #9 / issue 279）：执行-曲线——有选区 = 按选区精确粒度应用（≥2 来源先组合）；
   *  无选区与曲线工具单击同源（hover 在段上=重应用当前配置 / 空白=挂锚点续段，共用 curveDraft） */
  execCurve?: () => void;
  /** issue 59 §2：Ctrl+B —— 打开**光标处**音符的代码（不切工具的快捷版）；光标不在音符上 = 无事发生 */
  execNoteCode?: () => void;
  /**
   * Ctrl+F/G/A/S/D（§3）：光标处放置该键型 —— **与单击放置共用 clickOps**，
   * 故 §2 原则 6（清选区）与 snapPos 的"越谱面末端 = 非法落点"判定自动一致
   *（原先走 Editor 的 place() 绕过矩阵：不清选区、且能在末端外放置）。
   */
  execPlace?: (tool: MatrixTool) => void;
  /** issue 73：Ctrl+V —— 光标处粘贴（与粘贴工具单击同源，含整组越末端的拒绝判定） */
  execPaste?: () => void;
  /** issue 270：Ctrl+K —— 上下翻转（有选区翻选区；无选区按 issue 281 回落光标悬停对象，整对象级） */
  execMirrorVertical?: () => void;
  /** issue 273 / issue 281：Ctrl+Q —— 左右翻转（有选区翻选区；无选区回落光标悬停对象，支持局部粒度） */
  execMirror?: () => void;
  /** issue 281：Ctrl+T —— 有选区删选区；无选区删光标悬停对象（BPM 仅删除态 / 右键亮红时可删） */
  execDelete?: () => void;
  /** issue 281：Ctrl+C —— 有选区复制选区；无选区复制光标悬停对象（只读谱面同样允许） */
  execCopy?: () => void;
  /** issue 281：Ctrl+X —— 有选区剪切选区；无选区剪切光标悬停对象 */
  execCut?: () => void;
}

// 视口缩放配置
const MAX_SCALE = 3.0;
const MIN_SCALE = 0.1;

// 拖拽判定阈值（ADR-0008 §2 原则 1）：按下移动 ≥4px = 拖拽；<4px 快速起按 = 单击
/** FinalVirtualCanvas（ADR-0003 候选 B 收口 + ADR-0008 交互重构）：
 * 渲染/命中/坐标全部收敛到 src/rendering 纯模块；批量编辑语义收敛到 src/chart/editing 纯模块
 * （NoteReplacementRules/SelectionEditing/SlideCombination/NoteDragging，均有行锁单测）。
 * 本组件只保留：挂载/canvas 生命周期/皮肤加载、按下-拖拽-抬起输入状态机、视图状态(viewport)、
 * BPM 就地编辑输入框（§5）、imperative 方法。
 *
 * 输入模型（§2）：mousedown 记录按下点（画布坐标 + 虚拟坐标双锚，bug 32）；
 * mousemove 位移 ≥4px 进入拖拽（指针态按下音符 = 移动幽灵，其余 = 框选）；
 * 全部点击/框选动作在 mouseup 分发——原 handleClick 删除，避免与全态框选双触发。
 */
/** 计算判定线向上偏移折算的虚拟 px */
const offsetVirtualY = (offsetPx: number | undefined, scale: number) =>
    (offsetPx != null && offsetPx > 0 && scale > 0 ? offsetPx / scale : 0);

const FinalVirtualCanvas = forwardRef<FinalVirtualCanvasHandle, FinalVirtualCanvasProps>(({
    projectId,
    judgeLineOffsetY,
    onScrollChange,
    scrollHostRef,
    geometry,
    surface,
    active,
    readOnly,
    onReadonlyReject,
    rightHudInset = 0,
}, ref) => {
    // issue 50（Q6 a 修正语义）：画布 == background（尺寸 = chartArea 实测 surf，CSS 不再写 100%），几何坐标系用 chartArea 真实尺寸。
    // 之前的 min 维度算法（canvasW=min(parentW, floor(parentH*5/6))）导致左右 letterbox——父级比画布宽时
    // 画布居中、左右留黑底，违反"画布与 background 贴合"原意。新语义：画布 DOM = 父级实测尺寸（CSS 用 surf 而非
    // 100%，见下方 canvas 样式注释；surf 即 chartArea 实测尺寸），绘制坐标系也 = 父级，
    // 轨道水平居中绘制在画布内，多余的水平空间由 canvas 绘制层 letterbox 成黑底（renderChart 内部 trackStartX
    // 居中算法已实现）。判定线 = 画布底 = chartArea 底——音符越过 chartArea 底即判（与 Q7 一致）。
    // 兜底：surface null 时用 200×240 占位（与 useScrollModel 内部 fallback 对齐）；
    // 实际渲染在 JSX return 前早 return null，不会真正画到这组值。
    // useMemo 包裹：避免每次 render 重建对象导致下游 useMemo/useEffect 依赖抖动
    const surf: SurfaceSize = useMemo(() => surface ?? { w: 200, h: 240 }, [surface]);
    // 状态经 hooks 直读（ADR-0003 §7）
    const {
        notes, selectedItems, setSelectedItems, clipboard, setClipboard,
        handleNotesChange,
    } = useEditing();
    // armedTool = 持工具态（ADR-0008 §1）：null = 指针底态；选区与工具解耦、常驻不清
    // issue 186：patternPaste = 片段粘贴态（点卡片进态）——粘贴的负载改取自该片段，剪贴板原样不动
    const { armedTool, beatDisplay, scale, setScale, curveConfig, patternPaste, patternPasteWithBpm } = useUI();
    const curveApplySession = useCurveApplySession();
    const pastePattern = useMemo(
        () => (armedTool === 'paste' && patternPaste ? { pattern: patternPaste, withBpm: patternPasteWithBpm } : null),
        [armedTool, patternPaste, patternPasteWithBpm],
    );
    // 幽灵预览的载荷按落点现算（渲染层只收这个回调，不认识片段域）
    const pastePayloadAt = useMemo(
        () => (pastePattern
            ? (anchorBeat: number) => buildPatternPastePayload(pastePattern, { anchorBeat, targetNotes: notes, beatDisplay })
            : null),
        [pastePattern, notes, beatDisplay],
    );
    const { setMarker: setMarkerContext, isPlaying } = usePlaybackState();
    const isPlayingRef = useRef(isPlaying);
    isPlayingRef.current = isPlaying;
    // issue 59 §2/§3：「音符代码」工具点击 → 打开该音符的代码弹窗（与「谱面代码」按钮共用同一弹窗）
    const { openNoteCode, openBpmGroupCode } = useChartCodeEditor();
    // issue 39 功能设置·画布显示：纵向比例进 geometry（重建），其余渲染参数经 RenderCtx 注入渲染器
    const { settings } = useConfig();
    const display = settings.display;
    // 画布显示参数（issue 39 / chart-preview 03）：映射的唯一实现在 rendering/displayOptions —— 预览面板叠同一层
    const displayOptions = useMemo(() => {
        const base = displayOptionsFromSettings(display);
        if (judgeLineOffsetY != null) {
            base.judgeLineOffsetY = judgeLineOffsetY;
        }
        return base;
    }, [display, judgeLineOffsetY]);
    // 音符皮肤（issue 29）：六条目选择 → 归一化（缺省/非法回退默认包）→ 图标集；引用稳定，仅选择变化时重建
    const noteSkin = useMemo(() => normalizeNoteSkinSelection(settings.visual?.noteSkin), [settings.visual?.noteSkin]);
    const noteIcons = useMemo(() => buildActiveNoteIcons(noteSkin), [noteSkin]);
    // 背景皮肤（issue 29 Q4 最小模型）：store 快照（IndexedDB 懒装载）× settings 开关位 → 渲染输入；
    // 开关/换图/透明度任一变化都会经此处注入，静态层据 revision+opacity 失效重建
    const bgSnapshot = useBackgroundSkin();
    const background = useMemo(() => {
      const bg = settings.visual?.backgroundSkin;
      if (!bg?.enabled || !bgSnapshot.image) return null;
      return {
        source: bgSnapshot.image.source as CanvasImageSource,
        width: bgSnapshot.image.width,
        height: bgSnapshot.image.height,
        revision: bgSnapshot.revision,
        opacity: normalizeBackgroundOpacity(bg.opacity),
        fit: bg.fit === 'contain' ? 'contain' as const : 'cover' as const,
        scope: bg.scope === 'fullCanvas' ? 'fullCanvas' as const : 'outsideTrack' as const,
      };
    }, [settings.visual?.backgroundSkin, bgSnapshot]);
    // 视口状态
    const [viewport, setViewport] = useState<ViewportState>({
        scrollX: 0,
        scrollY: 0,
        scale: scale,
        virtualWidth: LANES * LANE_WIDTH + TRACK_CHROME_TOTAL * 2,
        virtualHeight: 0, // 初始 0，由 chartEndVirtualY 驱动
    });

    // 候选 3-b：**原有一条 `useEffect([scale])` 已删除** —— 它把未钳制的 `ui.scale` 原样写进
    // viewport.scale，而下面那条 effect 紧接着用 effectiveScale 覆盖它，结果从没机会生效（死通道）。
    // 缩放双入口联动由下方 `[scale, geometry]` 的 effect 一处承担（工具栏 ±0.1 / 设置面板改值）。

    const [slideBuffer, setSlideBuffer] = useState<{ beat: number; lane: number; subBeat?: number } | null>(null);
    // 皮肤图片就绪信号：懒加载图片异步到达后 +1，触发一次重绘（否则连接带等未预热的素材会一直空白）
    const [skinVersion, setSkinVersion] = useState(0);
    // 缩放手势状态（issue 10）：手势期间离屏瓦片只按比例 blit；结束后 settle 触发一次高清重渲
    const [renderTick, setRenderTick] = useState(0);
    const zoomGestureUntilRef = useRef(0);
    const zoomSettleTimerRef = useRef<number | undefined>(undefined);
    const prevScalePropRef = useRef(scale);
    const lastScaleChangeAtRef = useRef(-Infinity);
    const armZoomGesture = useCallback((now: number = performance.now()) => {
        zoomGestureUntilRef.current = now + 240;
        if (zoomSettleTimerRef.current !== undefined) clearTimeout(zoomSettleTimerRef.current);
        zoomSettleTimerRef.current = window.setTimeout(() => setRenderTick(t => t + 1), 250);
    }, []);
    const playbackActiveRef = useRef(false);
    const scrollYRef = useRef(0);
    const scrollListenersRef = useRef<Set<CanvasScrollListener>>(new Set());
    const lastNotifiedScrollRef = useRef<{ scrollY: number; es: number } | null>(null);
    const notifyScrollListeners = useCallback((sy: number, es: number) => {
        const last = lastNotifiedScrollRef.current;
        if (last && Math.abs(last.scrollY - sy) < 1e-9 && Math.abs(last.es - es) < 1e-9) return;
        lastNotifiedScrollRef.current = { scrollY: sy, es };
        for (const listener of scrollListenersRef.current) {
            listener(sy, es);
        }
    }, []);
    const renderCanvasRef = useRef<() => void>(() => {});
    // 渲染目标（候选 3）：本画布的 surface / dpr / 两层离屏缓存的所有者；surface 或画质变化只 configure，不重建
    const targetRef = useRef<RenderTarget | null>(null);
    const manualScrollRef = useRef<'drag' | 'wheel' | null>(null);
    useEffect(() => () => { targetRef.current?.noteLayer.reset(); }, []);
    // issue 213：当前物理屏幕帧间隔（默认 16.67ms / 60Hz），由挂载期 rAF 探测与播放循环权威注入
    const frameIntervalRef = useRef<number>(DEFAULT_FRAME_INTERVAL_MS);

    // issue 213：挂载时通过 rAF 采样迅速确定屏幕物理刷新率档位（60Hz/90Hz/120Hz/144Hz/240Hz）
    useEffect(() => {
        let rafId: number | null = null;
        let samplesCount = 0;
        const estimator = new RefreshRateEstimator((classified) => {
            frameIntervalRef.current = classified;
            targetRef.current?.configure({ frameInterval: classified });
        });

        const measure = (time: number) => {
            estimator.sample(time);
            samplesCount++;
            if (samplesCount < 8) {
                rafId = requestAnimationFrame(measure);
            }
        };

        rafId = requestAnimationFrame(measure);
        return () => {
            if (rafId !== null) cancelAnimationFrame(rafId);
        };
    }, []);
    // ADR-0008 §5：BPM 就地编辑（无模态打断）。默认值 = 上一次放置所设的值（初始 120）
    const lastBpmRef = useRef(120);
    const [bpmEdit, setBpmEdit] = useState<{ beat: number; value: string } | null>(null);
    const [expandedBpmGroupKey, setExpandedBpmGroupKey] = useState<number | null>(null);
    // issue 09 S2（ADR-0009 §3）：曲线工具链式草稿（与 slideBuffer 同属组件侧 UI 态，不入历史）
    const [curveDraft, setCurveDraft] = useState<CurveDraft | null>(null);

    // 画布用到的全部皮肤图（issue 29：随当前音符皮肤选择动态解析），挂载/换肤即预加载，加载完触发重绘；
    // 单图失败不阻断（按缺图渲染，drawSingle 每帧重试加载），无论成败都 bump skinVersion 全量失效瓦片
    useEffect(() => {
        let cancelled = false;
        CanvasSpriteIcon.ensureImagesLoaded(noteIcons.preloadSrcs())
            .catch((e) => console.warn('[FinalVirtualCanvas] 音符皮肤图片预热失败（按缺图渲染）:', e))
            .then(() => {
                warmupBandStripStyles(noteIcons);
                if (!cancelled) setSkinVersion(v => v + 1);
            });
        return () => { cancelled = true; };
    }, [noteIcons]);

    const [hoverPos, setHoverPos] = useState<{ cx: number; cy: number } | null>(null);
    // Q5：最后一个合法**画布 px**；frozenCursor 用时按当前 viewport 现算（不再缓存 beat/lane）
    const lastLegalPxRef = useRef<{ x: number; y: number } | null>(null);
    // 播放起点（ADR-0004 §4 / issue 152）：不入谱面数据、随会话丢弃；它不是音符选区的一部分。
    // **时间轴锚定**：存秒不存拍——布局轴就是秒，存拍会在放置（y→拍 多值）与显示/回跳两端各绕一次 BPM。
    const [markerSeconds, setMarkerSeconds] = useState<number | null>(null);
    // hover 有两个来源：旗帜 DOM 本体 + 标记线附近的命中带（Q12：只认旗帜时几乎发现不了）。
    // 两者是**或**关系——否则鼠标在旗帜顶端（离横线 >10px）会被线的判定判成未悬停，来回抖。
    const [markerDomHovered, setMarkerDomHovered] = useState(false);
    const [markerLineHovered, setMarkerLineHovered] = useState(false);
    const markerHovered = markerDomHovered || markerLineHovered;
    const markerVisualRef = useRef<HTMLDivElement>(null);
    const markerHitRef = useRef<HTMLDivElement>(null);
    const markerAriaLabel = t('editor.markerDeleteAria');

    // 起点标记状态同步到 PlaybackContext，供右侧状态卡片和快捷键读取
    useEffect(() => {
        setMarkerContext(markerSeconds);
    }, [markerSeconds, setMarkerContext]);

    const canvasRef = useRef<HTMLCanvasElement>(null);
    const spriteIcon = useRef<CanvasSpriteIcon>(new CanvasSpriteIcon());
    const sessionHostRef = useRef<GestureSessionHost>({
        setCursor: (style: string) => { if (canvasRef.current) canvasRef.current.style.cursor = style; },
        attachWindow: () => { /* 由下方 attachWindowGesture 回填 */ },
        detachWindow: () => { /* 由下方 detachWindowGesture 回填 */ },
    });
    const sessionRef = useRef<GestureSession | null>(null);
    if (!sessionRef.current) sessionRef.current = new GestureSession(sessionHostRef.current);
    const session = sessionRef.current;
    const [gestureSnap, setGestureSnap] = useState(() => session.getSnapshot());
    useEffect(() => session.subscribe(setGestureSnap), [session]);

    // issue 134：geometry 由 Editor useChartSpace 注入（与 PlaybackScrollModel 同引用）
    const chartEndBeat = geometry.chartEndBeat;
    const chartEndVirtualY = geometry.chartEndVirtualY;
    if (!playbackActiveRef.current) scrollYRef.current = viewport.scrollY;
    const liveViewport = (): ViewportState => ({ ...viewport, scrollY: scrollYRef.current });

    /**
     * 命中测试依赖（几何 / 视口 / 谱面 / noteSize）。
     * 七处调用（hover、点选、工具点击、拖拽候选、右键删除、BPM 整线、Ctrl+B）必须**同口径**，
     * 否则 noteSize≠1 时命中盒与视觉不符 —— 收敛成一处，避免逐个手写时漂移。
     */
    const hitDeps = () => ({ geometry, viewport: liveViewport(), beatDisplay, notes, noteSize: display.noteSize });

    const isHoverSuppressed = (snap: {
        selectionBox: unknown;
        dragging: boolean;
        penPending: boolean;
        penActive: boolean;
        curveClickHeld: boolean;
    }) => Boolean(
        snap.selectionBox ||
        snap.dragging ||
        snap.penPending ||
        snap.penActive ||
        snap.curveClickHeld
    );

    // issue 56 c)：hover 命中项 —— 只在 hoverPos 变化时重算（findItemAt 不进每帧渲染路径，C6）。
    // noteSize 与点选/工具点击同口径，否则命中盒与视觉不符；hidden 结点由 findItemAt 侧跳过（A6）。
    const hoverItem = useMemo(() => {
        // issue 278 / 284 #3：框选 / 拖拽 / 曲线按住态无 live 单件 hover，避免按住微移时误亮其它音符/段。
        if (isHoverSuppressed({
            selectionBox: gestureSnap.selectionBox,
            dragging: gestureSnap.dragging,
            penPending: gestureSnap.penPending,
            penActive: gestureSnap.penActive,
            curveClickHeld: gestureSnap.curveClickHeld,
        })) return null;
        if (!hoverPos) return null;
        const deps = hitDeps();
        const hit = findItemAt(hoverPos.cx, hoverPos.cy, deps);
        if (hit) return hit;
        // issue 163 / 74：删除工具与右键按住需要 BPM 进 hover，描边才能画危险色。
        if (armedTool === 'delete' || gestureSnap.rightButtonHeld) {
            return findBpmLineAt(hoverPos.cx, hoverPos.cy, deps);
        }
        return null;
    }, [
        hoverPos, geometry, viewport, beatDisplay, notes, display.noteSize, armedTool,
        gestureSnap.rightButtonHeld, gestureSnap.selectionBox, gestureSnap.dragging,
        gestureSnap.penPending, gestureSnap.penActive, gestureSnap.curveClickHeld,
    ]);

    /**
     * issue 286 #3：基于当前实时视口（`liveViewport()`）现算悬停项。
     * 播放帧（A1 局部窗口）与所有执行键统一调用它，防止 `viewport` state 停在开播前导致悬停冻结或错打旧音符。
     */
    const resolveCurrentHoverItem = (
        vp: ViewportState = liveViewport(),
        snap = session.getSnapshot(),
    ) => resolveHoverItem({
        hoverPos,
        deps: { geometry, viewport: vp, beatDisplay, notes, noteSize: display.noteSize },
        armedTool,
        suppressed: isHoverSuppressed(snap),
        rightButtonHeld: snap.rightButtonHeld,
        useWindow: true,
    });

    // 坐标变换（薄封装，保持既有调用签名不变；内部均为 O(log BPM) 缓存查询）
    const getScaledVirtualBounds = (scale: number) => geometry.scaledVirtualBounds(scale);
    const beatToVirtualY = (beat: number) => geometry.beatToVirtualY(beat, viewport.scale);
    // 播放起点已改为时间轴锚定（issue 152）：放置走 `geometry.virtualYToSeconds` 直读布局轴，
    // 不再需要「y → 拍」的最大 beat 解取解，故此处不再派生 virtualYToBeat。
    const virtualToCanvas = (virtualX: number, virtualY: number) => geometry.virtualToCanvas(virtualX, virtualY, liveViewport());
    const canvasToVirtual = (canvasX: number, canvasY: number) => geometry.canvasToVirtual(canvasX, canvasY, liveViewport());
    const getLaneBeatFromCanvas = (cx: number, cy: number, allowOutsideLane = false) =>
        geometry.laneBeatFromCanvas(cx, cy, liveViewport(), beatDisplay, allowOutsideLane);

    /**
     * 候选 3（issue 70）：**谱面光标（beat/lane）是派生值，必须用时现算，不能缓存进 state。**
     * 旧实现在 handlePointerMove 里把 px 换算成 beat/lane 存进 `UIProvider.mousePosition`，
     * 而它是 `Ctrl+B/E/F..S` 执行键与 `Ctrl+V` 粘贴的落点；滚动/缩放改了 viewport 之后
     * 鼠标不动就不会重算 —— 同一个像素此刻已指向别的拍，执行键却仍按旧值落点（用户已复现）。
     * 与切片 4 的框选滚动漂移同族（都源于「把派生值缓存成 state」）。
     *
     * 真相源 = `hoverPos`（画布 px，原始输入，缓存无害）；此处即用即算，永远跟随当前 viewport。
     */
    const cursorChartPos = (): SnapPos | null => {
        if (!hoverPos) return null;
        const p = getLaneBeatFromCanvas(hoverPos.cx, hoverPos.cy);
        return p ? { beat: p.preciseBeat, lane: p.lane } : null;
    };

    // slideBuffer 归一化为矩阵输入（Canvas 态 subBeat 可选，矩阵 SlidePoint 必填）
    const bufferPoint: SlidePoint | null = slideBuffer
        ? { beat: slideBuffer.beat, lane: slideBuffer.lane, subBeat: slideBuffer.subBeat || 0 }
        : null;

    const applyOps = (ops: ReadonlyArray<MatrixOp | GestureOp>) => {
        for (const op of ops) {
            if (op.t === 'setNotes') {
                if (readOnly) {
                    onReadonlyReject?.();
                    return;
                }
                // issue 294：曲线工具仅重烘焙既有弯曲段 + 产生实际变更 + 当前模板至少支持一种叠加 → 弹出曲线作用浮标
                const targets = armedTool === 'curve' && curveConfig && availableSpanApplyModes(curveConfig).length >= 2
                    ? detectCurveApply(notes, op.notes)
                    : null;
                if (targets && curveConfig && targetsHaveCurvedContour(notes, targets, beatDisplay)) {
                    const bounds = computeSessionBounds(op.notes, targets, beatDisplay);
                    setCurveApplySession(bounds ? {
                        baseNotes: notes,
                        targets,
                        mode: 'replace',
                        engaged: false,
                        appliedNotes: op.notes,
                        config: curveConfig,
                        bounds,
                    } : null);
                } else {
                    setCurveApplySession(null);
                }
                handleNotesChange(op.notes);
            }
            else if (op.t === 'setSelection') setSelectedItems(op.items);
            else if (op.t === 'setClipboard') setClipboard(op.notes);
            else if (op.t === 'setSlideBuffer') {
                if (readOnly && op.point !== null) {
                    onReadonlyReject?.();
                    return;
                }
                setSlideBuffer(op.point);
                if (op.point !== null) setCurveDraft(null);
            }
            else if (op.t === 'setCurveBuffer') {
                if (readOnly && op.draft !== null) {
                    onReadonlyReject?.();
                    return;
                }
                setCurveDraft(op.draft);
                if (op.draft !== null) setSlideBuffer(null);
            }
            else if (op.t === 'openBpmEditor') {
                if (readOnly) {
                    onReadonlyReject?.();
                    return;
                }
                setBpmEdit({ beat: op.beat, value: op.value });
                const key = bpmCoincidentKey(beatToVirtualY(op.beat));
                const n = notes.filter((nt) => nt.type === 'BPM' && bpmCoincidentKey(beatToVirtualY(nt.beat)) === key).length;
                if (n >= 2) setExpandedBpmGroupKey(key);
            }
            else if (op.t === 'setBpmExpansion') setExpandedBpmGroupKey(op.key);
            else if (op.t === 'openNoteCode') openNoteCode(op.target);
            else if (op.t === 'openBpmGroupCode') openBpmGroupCode({ memberIndexes: op.memberIndexes });
            else if (op.t === 'closeBpmEditor') setBpmEdit(null);
            else if (op.t === 'toast') {
                if (!readOnly) showToast(t(op.key), op.tone);
            }
        }
    };

    const applyGesture = (r: GestureResult) => {
        if (r.ops.length > 0) applyOps(r.ops);
    };
    const hitBpmGutter = (cx: number, cy: number) => hitBpmGutterAt({
        deps: { geometry, viewport: liveViewport(), notes },
        labelScale: display.labelScale ?? 1,
        surfaceH: surf.h,
        measureWidth: (text, fontPx) =>
            measureGutterLabelWidth(text, fontPx, canvasRef.current?.getContext('2d') ?? null),
        expandedGroupKey: expandedBpmGroupKey,
    }, cx, cy);

    // 左沟槽命中播放起点标记线（ADR-0004 §4；与音符命中路径无关；与绘制同界）
    const hitPlaybackMarker = (cx: number, cy: number): boolean =>
        hitPlaybackMarkerAt({ geometry, viewport: liveViewport() }, markerSeconds, cx, cy);

    /**
     * §5：提交就地编辑（Enter / 失焦）。无效数值 = 取消编辑（保留放置时已应用的值）。
     * ADR-0010 结论 8（issue 143 扩订）：**接受负值与小数**——编辑器内可创建倒流区，
     * 且 Bestdori 的 bpm 本就是任意有限数（导入/导出两侧一直原样放行）。
     * `0` / `-0` / 非数字 / 非有限数一律视为无效、取消编辑（口径见 `parseBpmInput`）。
     */
    const commitBpmEdit = () => {
        if (!bpmEdit) return;
        if (readOnly) {
            setBpmEdit(null);
            onReadonlyReject?.();
            return;
        }
        const v = parseBpmInput(bpmEdit.value);
        const beat = bpmEdit.beat;
        setBpmEdit(null);
        if (v === null) return;
        const idx = notes.findIndex(n => n.type === 'BPM' && Math.abs(n.beat - beat) < 1e-9);
        if (idx < 0) return; // 标记已不在（undo 等）→ 放弃
        // issue 145 #1：负值不进「上次值」—— 沿用最近一次正值（初始 120）。
        // 否则下次点 BPM 工具默认就是负数，一次手抖即误造倒流区。
        // 与「这条 BPM 有没有被改动」无关：用户明确输入了 v，它就是新的「上次值」。
        if (v > 0) lastBpmRef.current = v;
        const cur = notes[idx] as BpmNote;
        if (cur.bpm !== v) {
            handleNotesChange(notes.map((n, i) => i === idx ? { ...cur, bpm: v } : n));
        }
    };

    // 就地编辑输入框挂载即聚焦全选（光标置于数字内，§5）
    // issue 253：必须 preventScroll——时间原点那一条的输入盒贴判定线，默认 focus 会滚动 .ws-chart-area，整谱跟着跳。
    const attachBpmInput = useCallback((el: HTMLInputElement | null) => {
        if (el) { el.focus({ preventScroll: true }); el.select(); }
    }, []);

    // issue 45：拆除顶层 key={projectId} 后，切工程时显式重置此前依赖卸载自动归零的瞬态编辑态
    useEffect(() => {
        setSlideBuffer(null);
        setCurveDraft(null);
        setBpmEdit(null);
        setExpandedBpmGroupKey(null);
        setMarkerSeconds(null);
        setMarkerDomHovered(false);
        setMarkerLineHovered(false);
        session.cancel();
        setCurveApplySession(null);
        lastBpmRef.current = 120;
    }, [projectId, session]);

    session.bindWorld({
        notes, selectedItems, armedTool, beatDisplay, chartEndBeat,
        geometry, viewport: liveViewport(), surface: surf, clipboard, pastePattern,
        slideBuffer: bufferPoint, curveDraft, curveConfig,
        lastBpm: lastBpmRef.current, noteSize: display.noteSize,
        hitPlaybackMarker, hitBpmGutter, expandedBpmGroupKey,
        pinchMode: display.pinchMode,
        stretchCurveOnNodeDrag: display.stretchCurveOnNodeDrag,
        mirrorMode: settings.mirrorMode ?? 'horizontal',
    });

    // ---------------- issue 63：手势期间的隐式指针捕获 ----------------
    const gestureHandlersRef = useRef<{
        move: (e: { clientX: number; clientY: number; altKey?: boolean }) => void;
        up: (e: { clientX: number; clientY: number; button?: number; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey?: boolean } | null) => void;
    }>({ move: () => { /* 首个手势开始前不会被调用 */ }, up: () => { } });
    const onWindowMove = useCallback((e: MouseEvent) => gestureHandlersRef.current.move(e), []);
    const onWindowUp = useCallback((e: MouseEvent) => gestureHandlersRef.current.up(e), []);
    const onWindowBlur = useCallback(() => gestureHandlersRef.current.up(null), []);

    // issue 203：拖拽期间 Alt 按下/松开吞掉默认行为（Windows 菜单栏焦点）并实时切换捏形形态
    const onWindowKeyDown = useCallback((e: KeyboardEvent) => {
        if (e.key === 'Alt' && session.isPinchDragging()) {
            e.preventDefault();
            applyGesture(session.onAltChange(true));
        }
    }, [session]);
    const onWindowKeyUp = useCallback((e: KeyboardEvent) => {
        if (e.key === 'Alt' && session.isPinchDragging()) {
            e.preventDefault();
            applyGesture(session.onAltChange(false));
        }
    }, [session]);

    const attachWindowGesture = useCallback(() => {
        window.addEventListener('mousemove', onWindowMove);
        window.addEventListener('mouseup', onWindowUp);
        window.addEventListener('blur', onWindowBlur);
        window.addEventListener('keydown', onWindowKeyDown);
        window.addEventListener('keyup', onWindowKeyUp);
    }, [onWindowMove, onWindowUp, onWindowBlur, onWindowKeyDown, onWindowKeyUp]);
    const detachWindowGesture = useCallback(() => {
        window.removeEventListener('mousemove', onWindowMove);
        window.removeEventListener('mouseup', onWindowUp);
        window.removeEventListener('blur', onWindowBlur);
        window.removeEventListener('keydown', onWindowKeyDown);
        window.removeEventListener('keyup', onWindowKeyUp);
    }, [onWindowMove, onWindowUp, onWindowBlur, onWindowKeyDown, onWindowKeyUp]);
    sessionHostRef.current.attachWindow = attachWindowGesture;
    sessionHostRef.current.detachWindow = detachWindowGesture;
    useEffect(() => detachWindowGesture, [detachWindowGesture]);
    useEffect(() => () => session.destroy(), [session]);

    // 框选/拖拽进行中滚动或缩放 → 内核按虚拟起点 + 最后输入 px 重算（issue 113 Q7 / bug 32 / issue 110）。
    // notes 等由每次渲染的 bindWorld 保持最新；本 effect 只在视口几何变化时转发。
    useEffect(() => {
        session.onViewportChange(liveViewport(), geometry, surf);
    }, [viewport, geometry, surf]);

    const syncHover = (mouseX: number, mouseY: number) => {
        const inside = isInsideSurface(surf, mouseX, mouseY);
        setHoverPos(inside ? { cx: mouseX, cy: mouseY } : null);
        if (inside) {
            const lp = getLaneBeatFromCanvas(mouseX, mouseY);
            if (lp) lastLegalPxRef.current = { x: mouseX, y: mouseY };
        }
    };

    const handleMouseDown = (e: React.MouseEvent) => {
        const pos = cssToCanvas(e);
        if (!pos) return;
        const v = canvasToVirtual(pos.x, pos.y);
        // issue 294：点画布任意处 = 上一步作用浮标落定（若这一击又改了既有弯曲段，applyOps 会开新会话）
        if (getCurveApplySession()) setCurveApplySession(null);
        applyGesture(session.begin({
            x: pos.x, y: pos.y, vx: v.x, vy: v.y,
            button: e.button, shiftKey: e.shiftKey,
            ctrlKey: e.ctrlKey, metaKey: e.metaKey,
        }));
    };

    const handlePointerMove = (e: { clientX: number; clientY: number; altKey?: boolean }) => {
        const canvasPos = cssToCanvas(e);
        if (!canvasPos) return;
        syncHover(canvasPos.x, canvasPos.y);
        // Q12：标记线附近的命中带也点亮 hover（与删除双击同一范围，所见即所点）
        setMarkerLineHovered(hitPlaybackMarker(canvasPos.x, canvasPos.y));
        applyGesture(session.move({ x: canvasPos.x, y: canvasPos.y, altKey: e.altKey }));
    };

    const handlePointerUp = (e: { clientX: number; clientY: number; button?: number; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey?: boolean } | null) => {
        if (!e) { applyGesture(session.end(null)); return; }
        const pos = cssToCanvas(e);
        applyGesture(session.end(pos ? {
            x: pos.x, y: pos.y, button: e.button,
            shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey,
            altKey: e.altKey,
        } : null));
    };

    gestureHandlersRef.current = { move: handlePointerMove, up: handlePointerUp };


    // 左沟槽双击设置/删除播放起点；BPM 数字位交给就地编辑。
    const handleDoubleClick = (e: React.MouseEvent) => {
        const pos = cssToCanvas(e);
        if (!pos) return;
        const { trackBgX } = geometry.trackGeometry(viewport.scale);
        if (pos.x >= trackBgX) return;
        if (hitBpmGutter(pos.x, pos.y) !== null) return;
        if (hitPlaybackMarker(pos.x, pos.y)) {
            setMarkerSeconds(null);
            setMarkerDomHovered(false);
            setMarkerLineHovered(false);
            return;
        }
        // 起点是时间轴锚定：y → 秒 是布局轴直读（倒流区里也恒单值），不再绕 beat 取解。
        const virtualY = scrollYRef.current + pos.y / viewport.scale;
        const seconds = geometry.virtualYToSeconds(virtualY, viewport.scale);
        // 只允许放在 [0, 谱面长度]（END 线）之内；越界=不放置，不静默夹取
        // （夹取会让用户以为标记落在了点击处）。
        if (!Number.isFinite(seconds) || seconds < 0 || seconds > geometry.chartLengthSeconds) return;
        setSelectedItems([]);
        setMarkerDomHovered(false);
        setMarkerLineHovered(false);
        setMarkerSeconds(seconds);
    };

    const handleContextMenu = (e: React.MouseEvent) => {
        e.preventDefault(); // 只屏蔽原生菜单；删除在 window mouseup → session.end
    };

    // ---------------------------
    // 渲染：薄层只组装 view 并交给 target 出帧（ADR-0003 候选 B + 候选 3）
    // ---------------------------
    const renderCanvas = useCallback(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const vp = liveViewport();
        const markerCanvasY = markerSeconds === null
            ? null
            : geometry.virtualToCanvas(0, geometry.secondsToVirtualY(markerSeconds, vp.scale), vp).y;
        if (markerVisualRef.current || markerHitRef.current) {
            const markerVisible = markerCanvasY !== null
                && markerCanvasY >= -24
                && markerCanvasY <= surf.h + 24;
            const markerDisplay = markerVisible ? 'block' : 'none';
            const markerTransform = markerCanvasY === null
                ? ''
                : `translateY(${markerCanvasY - PLAYBACK_MARKER_LAYOUT.poleBottom}px)`;
            // 尺寸与 clip-path 是常量，已在 JSX 里声明式写死；逐帧只改 display/transform
            for (const markerLayer of [markerVisualRef.current, markerHitRef.current]) {
                if (!markerLayer) continue;
                markerLayer.style.display = markerDisplay;
                markerLayer.style.transform = markerTransform;
            }
        }

        // 渲染目标（候选 3）：surface / dpr / 两层离屏缓存全归 target；
        // dpr 策略走渲染域唯一处 resolveCanvasDpr（issue 39 #6 / issue 40 的 1/2.5/3 原样保留）。
        // surface（容器尺寸）或画质变化只 configure，缓存续用/失效由各层既有 basis 决定。
        const dpr = resolveCanvasDpr(display.imageQuality);
        let target = targetRef.current;
        if (!target || target.canvas !== canvas) {
            target?.noteLayer.reset();
            target = createRenderTarget({
                canvas, surface: surf, dpr, frameInterval: frameIntervalRef.current,
                onScrollTileReady: () => renderCanvasRef.current(),
            });
            targetRef.current = target;
        } else {
            target.configure({ surface: surf, dpr, frameInterval: frameIntervalRef.current });
        }

        const playing = isPlayingRef.current || playbackActiveRef.current;
        const sessionSnap = session.getSnapshot();
        const frameHoverItem = playing ? resolveCurrentHoverItem(vp, sessionSnap) : hoverItem;
        const view: FrameView = {
            geometry,
            viewport: vp,
            beatDisplay,
            chartEndBeat,
            notes,
            selectedItems,
            selectionBox: sessionSnap.selectionBox,
            slideBuffer,
            hoverPos,
            frozenCursor: lastLegalPxRef.current
                ? (() => {
                    const p = lastLegalPxRef.current!;
                    const lp = geometry.laneBeatFromCanvas(p.x, p.y, vp, beatDisplay);
                    return lp ? { lane: lp.lane, preciseBeat: lp.preciseBeat } : null;
                })()
                : null,
            hoverItem: frameHoverItem,
            clipboard,
            // issue 186：片段粘贴态的幽灵载荷（含将写入的 BPM 线）按落点现算，见 pastePayloadAt
            pastePayloadAt,
            markerSeconds,
            markerHovered,
            armedTool,
            mirrorMode: settings.mirrorMode ?? 'horizontal',
            // issue 143 补修：就地编辑中的那条 BPM 不画沟槽数值（让位给下面的 HTML 输入框）
            bpmEditBeat: bpmEdit?.beat ?? null,
            expandedBpmGroupKey,
            rightButtonHeld: sessionSnap.rightButtonHeld,
            dragGhost: sessionSnap.dragGhost,
            dragging: sessionSnap.dragging,
            curveDraft, curveConfig, // issue 09 S2：曲线工具预览
            curveApplyGuidePaths: curveApplySession && curveApplySession.mode !== 'replace'
                ? sessionGuidePaths(curveApplySession.baseNotes, curveApplySession.targets, beatDisplay)
                : undefined,
            penPreview: sessionSnap.penPreview,
            penActive: sessionSnap.penActive,
            lockedCurvePos: sessionSnap.lockedCurvePos,
            curveClickHeld: sessionSnap.curveClickHeld,
            penPending: sessionSnap.penPending,
            penPendingPos: sessionSnap.penPendingPos,
            penPendingRegion: sessionSnap.penPendingRegion,
            spriteIcon: spriteIcon.current,
            noteIcons,
            zoomGesture: performance.now() < zoomGestureUntilRef.current, // 手势期间瓦片只 blit（issue 10）
            playing, // issue 101 / issue 232：播放滚动帧套瓦片重建预算（ref 覆盖 React 首帧竞态）
            manualScroll: manualScrollRef.current !== null,
            manualScrollMode: manualScrollRef.current ?? undefined,
            skinVersion,
            // issue 39：画布显示参数（节奏图示大小/长压线不透明度/同时点击线）
            // issue 51/53 第二轮：轨道颜色主题 + 线形分层开关 + 文字大小系数（进静态层渲染参数）
            // chart-preview 03：映射搬到 `rendering/displayOptions`（预览面板叠同一层，唯一一份映射）
            display: displayOptions,
            // 背景皮肤（issue 29 Q4）：进静态层绘制
            background,
        };
        manualScrollRef.current = null;
        target.renderFrame(view);
        notifyScrollListeners(vp.scrollY, vp.scale);

        // issue 294：曲线作用浮标 O(1) 极值投影（仅投影 2 个角点，自动兼容镜向显示与倒流区）
        if (curveApplySession) {
            const c = makeCoords(geometry, vp, beatDisplay, notes, displayOptions.mirror === true);
            const b = curveApplySession.bounds;
            const x1 = c.virtualToCanvas(c.getNoteVirtualX(b.minLane), 0).x;
            const x2 = c.virtualToCanvas(c.getNoteVirtualX(b.maxLane), 0).x;
            const y1 = c.virtualToCanvas(0, c.getNoteVirtualY(b.minBeat, 0)).y;
            const y2 = c.virtualToCanvas(0, c.getNoteVirtualY(b.maxBeat, 0)).y;
            const { trackStartX, totalTrackWidth } = geometry.trackGeometry(vp.scale);
            setCurveApplyAnchor({
                left: Math.min(x1, x2),
                right: Math.max(x1, x2),
                top: Math.min(y1, y2),
                bottom: Math.max(y1, y2),
                trackLeft: trackStartX,
                trackRight: trackStartX + totalTrackWidth,
                canvasW: surf.w,
                canvasH: surf.h,
                spanCount: b.spanCount,
                rightSafeInset: Math.max(geometry.rightReservedWidth, 14),
            });
        }
    }, [notes, selectedItems, viewport, gestureSnap, slideBuffer, beatDisplay, armedTool, hoverPos, hoverItem, clipboard, pastePayloadAt, markerSeconds, markerHovered, skinVersion, geometry, chartEndBeat, renderTick, displayOptions, display.imageQuality, noteIcons, background, curveDraft, curveConfig, curveApplySession, bpmEdit, expandedBpmGroupKey, settings.mirrorMode, notifyScrollListeners]);
    renderCanvasRef.current = renderCanvas;

    useEffect(() => {
        if (expandedBpmGroupKey === null) return;
        const fontPx = Math.round(GUTTER_LABEL_FONT_PX * (display.labelScale ?? 1));
        const member = notes.find((n) => n.type === 'BPM' && bpmCoincidentKey(beatToVirtualY(n.beat)) === expandedBpmGroupKey);
        if (!member) { setExpandedBpmGroupKey(null); return; }
        const lineCanvasYOf = (beat: number) => virtualToCanvas(0, beatToVirtualY(beat)).y;
        const layout = layoutBpmGutter(notes, lineCanvasYOf, beatToVirtualY, fontPx, expandedBpmGroupKey, geometry.startBeat);
        const ys = layout.numerals.filter((n) => n.groupKey === expandedBpmGroupKey).map((n) => n.y);
        if (!bpmExpandedNumeralsOnCanvas(ys, fontPx, surf.h)) setExpandedBpmGroupKey(null);
    }, [expandedBpmGroupKey, notes, viewport, surf.h, display.labelScale, beatToVirtualY, virtualToCanvas, geometry.startBeat]);


    // 虚拟高度同步（原 renderCanvas 内副作用，现移出为纯状态同步）
    useEffect(() => {
        const totalVirtualHeight = chartEndVirtualY + surf.h / geometry.effectiveScale(viewport.scale);
        const totalVirtualWidth = LANES * LANE_WIDTH + TRACK_CHROME_TOTAL * 2;
        if (Math.abs(viewport.virtualHeight - totalVirtualHeight) > 1) {
            setViewport(prev => ({
                ...prev,
                virtualWidth: totalVirtualWidth,
                virtualHeight: totalVirtualHeight
            }));
        }
    }, [chartEndVirtualY, viewport.scale, viewport.virtualHeight, surf, geometry]);

    // ---------------------------
    // 事件处理（滚轮例外：原生 listener，需 passive:false）
    // ---------------------------
    // 渲染面动态化（ADR-0006 §1）：几何/命中/绘制均用 CSS 像素坐标（缓冲 = surface × dpr，绘制时 setTransform）。
    // 事件坐标取自 getBoundingClientRect（CSS 显示像素），与几何坐标同基准，无需再换算。
    const cssToCanvas = useCallback((e: { clientX: number; clientY: number }): { x: number; y: number } | null => {
        const rect = canvasRef.current?.getBoundingClientRect();
        if (!rect || rect.width <= 0 || rect.height <= 0) return null;
        return {
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
        };
    }, []);

    // issue 158：右键 begin 已 attachWindow，松手走 session.end（有框=框删 / 无框=点删）。
    // 不再另挂一套 mouseup，避免与 window 手势双提交。

    // issue 90/218/301：缩放锚定判定线；播放中同步补偿 scrollYRef 消除判定线偏移首帧跳动
    const judgeLineScaleDelta = useCallback((fromScale: number, toScale: number) => {
        const dOff = (judgeLineOffsetY ?? 0) * (1 / toScale - 1 / fromScale);
        if (dOff !== 0 && playbackActiveRef.current) scrollYRef.current += dOff;
        return dOff;
    }, [judgeLineOffsetY]);
    const syncViewportScale = useCallback((es: number) => {
        const dOff = judgeLineScaleDelta(viewport.scale, es);
        setViewport((p) => (Math.abs(p.scale - es) > 1e-9 ? { ...p, scale: es, scrollY: p.scrollY + dOff } : p));
    }, [viewport.scale, judgeLineScaleDelta]);

    const zoomByWheelDelta = useCallback((deltaY: number) => {
        const zoomFactor = ctrlWheelZoomFactor(deltaY);
        const newScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, viewport.scale * zoomFactor));
        const effNewScale = geometry.effectiveScale(newScale);
        // issue 144：钳住不动不改数字
        if (Math.abs(effNewScale - viewport.scale) < 1e-9) return;
        const dOff = judgeLineScaleDelta(viewport.scale, effNewScale);
        setViewport(prev => ({ ...prev, scrollY: prev.scrollY + dOff, scale: effNewScale }));
        // 回写工具栏缩放数字（issue 10 回归修复）：ui.scale 与 viewport.scale 保持同一生效值
        prevScalePropRef.current = effNewScale;
        lastScaleChangeAtRef.current = performance.now();
        setScale(effNewScale);
        // 缩放手势窗口（issue 10）：手势中瓦片只按比例 blit；停止 250ms 后 settle 一次高清重渲
        armZoomGesture(lastScaleChangeAtRef.current);
    }, [geometry, viewport.scale, judgeLineScaleDelta, setScale, armZoomGesture]);

    const handleWheel = useCallback((e: WheelEvent) => {
        // Ctrl+滚轮 = 缩放；播放中禁用非 Ctrl 普通滚轮（ADR-0004 §1 / issue 301）
        if (e.ctrlKey) {
            e.preventDefault();
            zoomByWheelDelta(e.deltaY);
            return;
        }
        if (isPlayingRef.current || playbackActiveRef.current) {
            e.preventDefault();
            return;
        }

        const invert = display.invertWheel ?? false;
        const host = scrollHostRef?.current;
        if (!host) return;
        applyChartWheelScroll({
            event: e,
            host,
            effectiveScale: geometry.effectiveScale(viewport.scale),
            invertWheel: invert,
        });
    }, [geometry, viewport.scale, zoomByWheelDelta, display.invertWheel, scrollHostRef]);

    // 暴露方法给父组件（候选 1 收窄 + ADR-0008 执行键入口；factory 每次渲染重建 → 闭包恒新）
    useImperativeHandle(ref, () => ({
        setScrollY: (scrollY: number, source?: ScrollSource) => {
            const scaledBounds = getScaledVirtualBounds(viewport.scale);
            const offsetVirtual = offsetVirtualY(judgeLineOffsetY, viewport.scale);
            const newScrollY = Math.max(scaledBounds.minY + offsetVirtual, Math.min(scaledBounds.maxY - surf.h / viewport.scale + offsetVirtual, scrollY));
            const moved = Math.abs(scrollYRef.current - newScrollY) >= 1e-9;
            // 首尾钳制未产生实际位移时不置位 manualScrollRef，避免残留到后续无关重绘
            manualScrollRef.current = moved
                ? (source === 'wheel' ? 'wheel' : (source === 'scrollbar' || source === 'playbar' ? 'drag' : null))
                : null;
            scrollYRef.current = newScrollY;
            notifyScrollListeners(newScrollY, viewport.scale);
            if (playbackActiveRef.current) {
                // issue 198：播放帧同步通知手势内核实时视口，避免框选起点/落点基于陈旧 React viewport 计算出负数
                // issue 286 #6：播放自动滚动传入 abortClick: false，不作废原地单击、不覆写未移动点击起点
                session.onViewportChange(liveViewport(), geometry, surf, source === 'playback' ? { abortClick: false } : undefined);
                renderCanvasRef.current();
                return;
            }
            setViewport(prev => {
                const bounds = getScaledVirtualBounds(prev.scale);
                const prevOffsetVirtual = offsetVirtualY(judgeLineOffsetY, prev.scale);
                const clamped = Math.max(bounds.minY + prevOffsetVirtual, Math.min(bounds.maxY - surf.h / prev.scale + prevOffsetVirtual, scrollY));
                return Math.abs(prev.scrollY - clamped) < 1e-9 ? prev : { ...prev, scrollY: clamped };
            });
        },
        setPlaybackActive: (active: boolean) => {
            playbackActiveRef.current = active;
            if (!active) {
                setViewport(prev => (
                    Math.abs(prev.scrollY - scrollYRef.current) < 1e-9
                        ? prev
                        : { ...prev, scrollY: scrollYRef.current }
                ));
            }
        },
        // issue 213：外部显式设置帧间隔（ms），驱动瓦片调度器按 60Hz/120Hz/144Hz 自适应
        setFrameInterval: (intervalMs: number) => {
            frameIntervalRef.current = intervalMs;
            targetRef.current?.configure({ frameInterval: intervalMs });
        },
        subscribeScroll: (listener: CanvasScrollListener) => {
            scrollListenersRef.current.add(listener);
            return () => {
                scrollListenersRef.current.delete(listener);
            };
        },
        getLiveScroll: () => ({
            scrollY: scrollYRef.current,
            effectiveScale: geometry.effectiveScale(viewport.scale),
        }),
        zoomByWheelDelta,
        // 起点标记访问（ADR-0004 §4）：Editor 经此做回跳
        getMarkerSeconds: () => markerSeconds,
        clearMarker: () => {
            setMarkerSeconds(null);
            setMarkerDomHovered(false);
            setMarkerLineHovered(false);
        },
        getEscapeFlags: () => ({
            ...session.escapeGestureFlags(),
            anchor: slideBuffer !== null || curveDraft !== null,
        }),
        // Esc 第②档执行（ADR-0008 §7）
        cancelActiveGesture: () => session.cancel().consumed === true,
        // Esc 第③档执行（ADR-0008 §7）
        cancelPendingSlide: () => {
            if (slideBuffer === null && curveDraft === null) return false;
            setSlideBuffer(null);
            setCurveDraft(null);
            return true;
        },
        // ADR-0008 §3 执行键（Ctrl+` / Ctrl+E）：经 ref 进画布，与鼠标路径共用 ToolActionMatrix 调度
        execBpm: () => {
            if (readOnly) { onReadonlyReject?.(); return; }
            applyOps(execBpmOps({
                notes, selectedItems, cursor: cursorChartPos(),
                slideBuffer: bufferPoint, lastBpm: lastBpmRef.current, chartEndBeat,
            }));
        },
        execSlide: () => {
            if (readOnly) { onReadonlyReject?.(); return; }
            applyOps(execSlideOps({
                notes, selectedItems, cursor: cursorChartPos(),
                slideBuffer: bufferPoint, curveDraft, lastBpm: lastBpmRef.current, chartEndBeat,
                beatDisplay,
            }));
        },
        // 验收反馈 #9（Shift+W）：执行-曲线，语义分发在 execCurveOps（CurveTool，可单测）。
        // hit 经 resolveCurrentHoverItem() 现算（与「执行-音符代码」同口径），播放期间不读取旧视口缓存。
        execCurve: () => {
            if (readOnly) { onReadonlyReject?.(); return; }
            applyOps(execCurveOps({
                notes, selectedItems, cursor: cursorChartPos(), chartEndBeat, beatDisplay,
                slideBuffer: bufferPoint, lastBpm: lastBpmRef.current, clipboard,
                curveDraft, curveConfig,
                hit: resolveCurrentHoverItem(),
            }));
        },
        // issue 59 §2：Ctrl+B = 打开光标处音符的代码。与「音符代码」工具单击共用 clickOps，
        // 故粒度（findItemAt 数组序首个）、hidden 不可达、slideRegion 回退整条、BPM 例外全部一致。
        execNoteCode: () => {
            // 与工具单击同口径：当前悬停（音符/滑条）优先，未命中再按整条 BPM 线判（issue 59 / 286）
            const deps = hitDeps();
            const hit = resolveExecNoteCodeHit({ hoverItem: resolveCurrentHoverItem(), hoverPos, deps });
            // issue 264：Ctrl+B 与工具单击共用同一个命中→组成员解析
            const { memberIndexes: bpmGroupIndexes } = resolveBpmGroupHit(deps, hit);
            applyOps(clickOps({
                tool: 'noteCode', notes, hit, bpmGroupIndexes,
                pos: null, slideBuffer: null, lastBpm: lastBpmRef.current, clipboard,
                chartEndBeat, beatDisplay, selectedItems,
            }));
        },
        // §3 键型执行键：光标不在画布 / 越过谱面末端 → 无事发生（不落子、也不清选区）
        // 末端判据与放置路径同源（CanvasGesture.canPlaceAtCursor / isPastChartEnd）
        execPlace: (tool: MatrixTool) => {
            if (readOnly) { onReadonlyReject?.(); return; }
            // 用时现算（候选 3）：用缓存的 mousePosition 会落在滚动/缩放前的旧拍
            const cursor = cursorChartPos();
            if (!canPlaceAtCursor(cursor, chartEndBeat)) return;
            applyOps(clickOps({
                tool, notes, hit: null,
                pos: { beat: cursor.beat, lane: cursor.lane },
                slideBuffer: null, lastBpm: lastBpmRef.current, clipboard,
                chartEndBeat, beatDisplay, selectedItems,
            }));
        },
        // issue 73 / 305：Ctrl+V 执行键 —— 与「粘贴」工具单击共用 clickOps 的 paste 行与 geometry.isBeyondEnd 落点闸门
        execPaste: () => {
            if (readOnly) { onReadonlyReject?.(); return; }
            const cursor = cursorChartPos();
            if (!cursor || geometry.isBeyondEnd(cursor.beat)) return;
            applyOps(clickOps({
                tool: 'paste', notes, hit: null,
                pos: { beat: cursor.beat, lane: cursor.lane },
                slideBuffer: null, lastBpm: lastBpmRef.current, clipboard, pastePattern,
                chartEndBeat, beatDisplay, selectedItems,
                chartLengthSeconds: geometry.chartLengthSeconds,
            }));
        },
        // issue 270 §3 / issue 281：Ctrl+K —— 上下翻转。有选区翻选区；无选区回落到实时悬停对象
        //（经 verticalMirrorTargets 规范化为整条整对象级）。注入现成 geometry.isBeforeOrigin（禁止新建 BpmTimeline）；
        // 完整覆盖的滑条统一折叠为整条 {kind:'note'}；空操作 / < 0 拒绝只回写选区、不发 setNotes。
        execMirrorVertical: () => {
            if (readOnly) { onReadonlyReject?.(); return; }
            applyOps(execMirrorVerticalOps({
                notes, selectedItems, beatDisplay, hit: resolveCurrentHoverItem(),
                isBeforeOrigin: (beat) => geometry.isBeforeOrigin(beat),
            }));
        },
        // issue 273 / issue 281：Ctrl+Q —— 左右翻转。有选区翻选区；无选区回落到实时悬停对象
        //（支持 slideNode / slideRegion 局部粒度）。与单击 / 框选共用水平镜像矩阵 op 入口；
        // 注入 beatDisplay 与显示设置，单端 SP 段跟随与拖拽 / 幽灵预览逐点一致；空操作不发 setNotes。
        execMirror: () => {
            if (readOnly) { onReadonlyReject?.(); return; }
            applyOps(execMirrorOps({
                notes, selectedItems, beatDisplay, hit: resolveCurrentHoverItem(),
                stretchCurveOnNodeDrag: display.stretchCurveOnNodeDrag,
            }));
        },
        // issue 281：Ctrl+T —— 删除。有选区删选区；无选区删实时悬停对象（与删除工具单击同粒度）。
        execDelete: () => {
            if (readOnly) { onReadonlyReject?.(); return; }
            applyOps(execDeleteOps({ notes, selectedItems, hit: resolveCurrentHoverItem() }));
        },
        // issue 281：Ctrl+C —— 复制。**不拦只读**（复制是读操作，不进 CHART_EDIT_FUNCTIONS）。
        execCopy: () => {
            applyOps(execCopyOps({ notes, selectedItems, hit: resolveCurrentHoverItem() }));
        },
        // issue 281：Ctrl+X —— 剪切。有选区剪切选区；无选区剪切实时悬停对象（BPM 线一律拦截）。
        execCut: () => {
            if (readOnly) { onReadonlyReject?.(); return; }
            applyOps(execCutOps({ notes, selectedItems, hit: resolveCurrentHoverItem() }));
        },
    }));

    // 切换离开滑条工具时清空待连接锚点（防止残留红点）；离开曲线工具同理清草稿（issue 09 S2）
    useEffect(() => {
        if (armedTool !== "slide") {
            setSlideBuffer(null);
        }
        if (armedTool !== "curve") {
            setCurveDraft(null);
            session.onToolChange(armedTool);
        }
    }, [armedTool]);

    // （ADR-0008 §1 对象轴）原"切换离开鼠标工具清选区"effect 已删除：选区常驻、与持工具态解耦。

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        canvas.addEventListener('wheel', handleWheel, { passive: false });
        return () => canvas.removeEventListener('wheel', handleWheel);
    }, [handleWheel]);

    // 渲染：在 React 提交后、浏览器 paint 前【同步】调用 renderChart（useLayoutEffect）。
    // issue 38（根因 b）：轨道可见宽 = LANES·LANE_WIDTH·effectiveScale，而
    // effectiveScale = min(用户scale, fitWidth(surface.w))。容器宽（surface.w）变化 - 折叠/展开侧栏、
    // 切回工作台 - 会改变 fitWidth；在 fitWidth<用户scale（钳制区）时轨道宽应跟随容器宽。
    // 但原先 viewport.scale 只在 paint 后的单独 useEffect 里按新 geometry 重新钳制，而此处渲染在
    // paint 前已用【新 geometry × 旧 viewport.scale】算 effectiveScale → 钳制区轨道宽错一帧（"先偏宽/
    // 偏窄、随后修正"）。
    // 修复：渲染前先核对 viewport.scale == effectiveScale(新 geometry)；若不等，先同步 setViewport
    // （useLayoutEffect 内的 setState 会在 paint 前引发同步重渲染），本次不绘制；重渲染后 renderCanvas
    // 闭包已带正确 scale，再按正确轨道宽原子绘制。保证 surface 变化帧轨道宽即正确、无陈旧帧。
    const wasActiveRef = useRef<boolean>(active ?? true);
    const activeRef = useRef<boolean>(active ?? true);
    activeRef.current = active ?? true;
    const prevLayoutChartEndRef = useRef<number>(chartEndVirtualY);

    const lastLayoutRenderRef = useRef<LayoutRenderSnapshot | null>(null);
    const layoutSnapshotRef = useRef<LayoutRenderSnapshot | null>(null);
    layoutSnapshotRef.current = {
        visualDeps: [
            notes, selectedItems, viewport, gestureSnap, slideBuffer, beatDisplay,
            hoverPos, hoverItem, clipboard, pastePayloadAt, markerSeconds, markerHovered,
            skinVersion, geometry, chartEndBeat, renderTick, displayOptions, display.imageQuality,
            noteIcons, background, curveDraft, bpmEdit, expandedBpmGroupKey, scale, surf,
            settings.mirrorMode, curveApplySession,
        ],
        armedTool,
        curveConfig,
        flags: {
            hoverActive: hoverPos !== null,
            selectionBoxActive: gestureSnap.selectionBox !== null,
            penActive: gestureSnap.penActive,
            slideBufferActive: slideBuffer !== null,
            curveDraftActive: curveDraft !== null,
            hasSelection: selectedItems.length > 0,
        },
    };

    useLayoutEffect(() => {
        if (Math.abs(scale - prevScalePropRef.current) > 1e-9) {
            const now = performance.now();
            if (now - lastScaleChangeAtRef.current < 300) {
                armZoomGesture(now);
            }
            prevScalePropRef.current = scale;
            lastScaleChangeAtRef.current = now;
        }
        const es = geometry.effectiveScale(Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale)));
        if (Math.abs(viewport.scale - es) > 1e-9) {
            syncViewportScale(es);
            return; // 待重渲染后再绘制
        }
        const chartEndChanged = prevLayoutChartEndRef.current !== chartEndVirtualY;
        prevLayoutChartEndRef.current = chartEndVirtualY;
        if (!activeRef.current) return;
        // 播放期间由 RAF loop() 推进与新几何匹配的 scrollY；若 chartEndVirtualY 刚变而尚未等到 loop() 更新 scrollYRef，
        // 跳过用新几何配旧 scrollY 的过渡帧，避免纵向比例拖拽时视口越界触发零瓦片空白帧。
        if (playbackActiveRef.current && chartEndChanged) return;
        const snap = layoutSnapshotRef.current;
        if (snap && !shouldRenderCanvasOnLayoutChange(lastLayoutRenderRef, snap)) return;
        renderCanvas();
    }, [renderCanvas, viewport.scale, geometry, chartEndVirtualY, scale, armZoomGesture, syncViewportScale]);

    // 回到工作台强制补一帧（issue 29 用户反馈2）：五页保活挂载（AppShell），离开工作台期间的背景皮肤的
    // 换图/开关/透明度变化不经过任何画布交互路径，可能停在旧帧直到用户滚动。经 ref 取最新 renderCanvas，
    // 仅在 active 翻转为 true 时补绘一次，不增加交互帧成本。
    const paintOnActivateRef = useRef<() => void>(() => {});
    paintOnActivateRef.current = renderCanvas;
    useEffect(() => {
        const now = active ?? true;
        if (now && !wasActiveRef.current) {
            paintOnActivateRef.current();
        } else if (!now && wasActiveRef.current) {
            // 票 88：离开工作台切到预览/其他页时释放静态背景+条带及音符瓦片离屏层，缓解 8GB 机器显存占用；切回时上面激活 branch 立即补绘
            targetRef.current?.staticLayer?.reset();
            targetRef.current?.noteLayer?.reset();
        }
        wasActiveRef.current = now;
    }, [active]);

    useEffect(() => {
        return () => {
            if (zoomSettleTimerRef.current !== undefined) {
                clearTimeout(zoomSettleTimerRef.current);
            }
        };
    }, []);

    // 初始视口设置 - 只在组件首次挂载时执行
    useEffect(() => {
        const es = geometry.effectiveScale(viewport.scale);
        const totalVirtualHeight = chartEndVirtualY + surf.h / es;
        const scaledBounds = getScaledVirtualBounds(viewport.scale);
        const initOffsetVirtual = offsetVirtualY(judgeLineOffsetY, es);
        const initialScrollY = Math.max(scaledBounds.minY + initOffsetVirtual, Math.min(scaledBounds.maxY - surf.h / es + initOffsetVirtual, totalVirtualHeight - surf.h / es + initOffsetVirtual));
        setViewport(prev => ({
            ...prev,
            scrollY: initialScrollY,
            virtualHeight: totalVirtualHeight,
            virtualWidth: LANES * LANE_WIDTH + TRACK_CHROME_TOTAL * 2
        }));
        if (onScrollChange) {
            onScrollChange(initialScrollY, totalVirtualHeight);
        }
    }, []); // 只在组件首次挂载时执行，不监听任何依赖

    // 同步外部scale变化（ADR-0006 Q4=A：视图 scale 恒等于 effectiveScale，保证渲染/命中一致）
    // issue 36 F3b：surface/chartEnd/BPM 变化都会换 geometry 实例，若此处无条件新建 viewport
    // 对象，即使 effectiveScale 值未变也会多出一次渲染 + rAF 重排（resize 结算链双渲染的来源之一）。
    // 值未变时返回 prev，与上方 [scale] effect 的守卫同款。
    useEffect(() => {
        const effective = geometry.effectiveScale(Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale)));
        setViewport(prev => {
            if (Math.abs(prev.scale - effective) <= 1e-9) return prev;
            const off = judgeLineOffsetY ?? 0;
            const sy = off > 0 ? prev.scrollY + off * (1 / effective - 1 / prev.scale) : prev.scrollY;
            return { ...prev, scale: effective, scrollY: sy };
        });
        // 候选 3-b（2026-09-10）：`ui.scale` 是"用户请求值"，被钳制时它就与生效值分家 ——
        // 工具栏数字虚高（显示 300%、画面停在 263%），且点「-」要先把虚高的那截消耗掉画面才动
        // （死行程，用户已复现）。此处把生效值回写，使两者恒等 —— `:743` 的 ctrl+滚轮路径
        // 早就这么做，工具栏按钮路径此前漏了。
        // 幂等守卫：仅在不等时写，否则会与上面的 setViewport 形成回环。
        // issue 144：只回写「画布装得下 1×（fitScale ≥ 1）、只是请求值被更细的上限钳住」的那一种
        // （这是 2026-09-10 修「显示 300% 画面停在 263% + 点 − 有死行程」要保的行为）。
        // 画布**连 1× 都装不下**（fitScale < 1，窄窗/高系统缩放）时**不回写** ——
        // 那不是用户的缩放意图，是窗口太窄；数字保持用户请求值（默认 100%），否则一打开就显示 88%。
        if (Math.abs(effective - scale) > 1e-9 && geometry.fitScale() >= 1) setScale(effective);
    }, [scale, geometry, setScale, judgeLineOffsetY]);

    // 通知滚动变化（issue 301：播放期 viewport.scrollY 冻结在开播前旧值，上报实时 scrollYRef 防止缩放拽回旧位）
    useEffect(() => {
        if (onScrollChange) {
            onScrollChange(playbackActiveRef.current ? scrollYRef.current : viewport.scrollY, viewport.virtualHeight);
        }
    }, [viewport.scrollY, viewport.virtualHeight, onScrollChange]);

    // ADR-0008 §5：BPM 就地编辑输入框定位——覆盖在沟槽数字上（与 layoutGutterLabel 同款锚定：
    // 右缘 = 轨道左外缘 − 8px；纵向跟错开后的数字走，钉线不钳进画布）
    let bpmInputBox: { left: number; top: number; width: number; height: number; fontPx: number } | null = null;
    if (bpmEdit) {
        const fontPx = Math.round(GUTTER_LABEL_FONT_PX * (display.labelScale ?? 1));
        const { trackStartX } = geometry.trackGeometry(viewport.scale);
        const gutter = layoutBpmGutter(
            notes,
            (beat) => virtualToCanvas(0, beatToVirtualY(beat)).y,
            beatToVirtualY,
            fontPx,
            expandedBpmGroupKey,
            geometry.startBeat,
        );
        const num = gutter.numerals.find((n) => Math.abs(n.beat - bpmEdit.beat) < 1e-9);
        bpmInputBox = bpmInlineInputBox(
            bpmEdit.beat,
            num?.y ?? virtualToCanvas(0, beatToVirtualY(bpmEdit.beat)).y,
            bpmEdit.value,
            fontPx,
            trackStartX,
            surf.h,
            geometry.startBeat,
        );
    }

    // issue 50（Q24 a）：surface 为 null 时不渲染（chartArea 还未就绪；保护所有依赖 surface 的几何/绘制）
    if (!surface) return null;

    return (
        <div style={{
            backgroundColor: '#000000',
            padding: '0',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            width: '100%',
            height: '100%', // 铺满外层 sticky 容器的可视高度（父级已给确定高度）
            overflow: 'hidden' // 完全禁用滚动条
        }}>

            {/* 画布区域 - 完全填充容器 */}
            <div style={{
                position: 'relative',
                backgroundColor: '#000000',
                width: '100%',
                height: '100%',
                minHeight: '100%', // 确保最小高度
                display: 'flex',
                justifyContent: 'center',
                alignItems: 'center',
                overflow: 'hidden' // 禁用滚动条
            }}>
                {/* 画布盒（尺寸=surf）：canvas 与 BPM 就地编辑输入框共锚于此，输入框坐标=画布坐标 */}
                <div style={{ position: 'relative', width: surf.w, height: surf.h, flexShrink: 0 }}>
                    <canvas
                        ref={canvasRef}
                        onMouseDown={handleMouseDown}
                        // issue 63：手势期间由 window 接管 move（画布自身监听让位，避免同一事件双份处理）；
                        // 空闲时仍走画布监听做 hover 反馈
                        onMouseMove={(e) => { if (!session.isPressed()) handlePointerMove(e); }}
                        onContextMenu={handleContextMenu}
                        onDoubleClick={handleDoubleClick}
                        onMouseLeave={() => {
                            // issue 54：hoverPos 一并清空，实时显示线不残留。
                            // issue 63：**不再清按下态**——手势已由 window 接管，越出画布继续。
                            setHoverPos(null);
                        }}
                        style={{
                            backgroundColor: '#000000',
                            display: 'block',
                            userSelect: 'none',
                            // issue 212：去除 border 改用 outline，避免 border-box 导致 CSS 内容盒比 surf 缩小 2px
                            // 进而引发全局 0.998x 双线性模糊插值。outline 不挤占盒模型内容空间，严格保证 1:1 直通，
                            // 且完全不参与布局排版，严格守住 issue 50 不变量（不超尺寸触发父级溢出或滚动条）。
                            outline: '1px solid #333',
                            boxSizing: 'content-box',
                            // ADR-0006 §1：canvas 缓冲 = surface × dpr（renderChart 设置）；React 不触碰缓冲属性
                            // （不在 JSX 里写 width={surf.w} 作为 HTML 属性，那会重设缓冲并触发错帧）。
                            // CSS 尺寸改为跟随 surf 本身（而非 100%）：缓冲 = surf×dpr，若 CSS 盒 = 容器实时宽（100%），
                            // 二者在面板展开/收起的 200ms width 过渡期间不同步——容器实时变宽/窄，surf 与缓冲滞后约一帧，
                            // 浏览器把缓冲拉伸到 CSS 盒 → 轨道横向被拉宽再回弹（单侧折叠几乎不可见，双侧折叠容器每帧变化翻倍、
                            // 误差翻倍即可见）。改为 CSS = surf 后缓冲与 CSS 盒恒等 → 无拉伸；即便某帧 surf 略旧，画布只是
                            // 在外层 #000 包装里居中、边缘留一条同为 #000 的黑缝（黑配黑不可见），轨道比例始终精确。
                            // 稳态（surf==容器宽）与原 100% 行为一致；getBoundingClientRect 命中坐标也与绘制空间对齐。
                            width: surf.w,
                            height: surf.h,
                            position: 'relative',
                            zIndex: 10 // 确保Canvas在最上层（输入框在其上另设 z）
                        }}
                    />
                    {markerSeconds !== null && (
                        <Fragment key="playback-marker">
                            <div
                                ref={markerVisualRef}
                                aria-hidden="true"
                                style={{
                                    position: 'absolute',
                                    top: 0,
                                    left: 0,
                                    display: 'none',
                                    width: PLAYBACK_MARKER_LAYOUT.width,
                                    height: PLAYBACK_MARKER_LAYOUT.height,
                                    pointerEvents: 'none',
                                    userSelect: 'none',
                                    zIndex: 24,
                                }}
                            >
                                <img
                                    src={playbackMarkerSvgUrl}
                                    alt=""
                                    draggable={false}
                                    style={{
                                        display: 'block',
                                        width: '100%',
                                        height: '100%',
                                        userSelect: 'none',
                                        // Q12：hover 必须作用在旗帜本体上（原来只改 Canvas 横线，几乎看不出来）
                                        filter: markerHovered
                                            ? 'brightness(1.35) drop-shadow(0 0 5px rgba(120, 255, 246, 0.95))'
                                            : 'none',
                                        transition: 'filter 90ms linear',
                                    }}
                                />
                            </div>
                            <div
                                ref={markerHitRef}
                                aria-label={markerAriaLabel}
                                role="img"
                                onMouseDown={(e) => e.stopPropagation()}
                                onDoubleClick={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    setMarkerSeconds(null);
                                }}
                                onMouseEnter={() => setMarkerDomHovered(true)}
                                onMouseLeave={() => setMarkerDomHovered(false)}
                                style={{
                                    position: 'absolute',
                                    top: 0,
                                    left: 0,
                                    display: 'none',
                                    width: PLAYBACK_MARKER_LAYOUT.width,
                                    height: PLAYBACK_MARKER_LAYOUT.height,
                                    clipPath: PLAYBACK_MARKER_CLIP_PATH,
                                    cursor: 'pointer',
                                    pointerEvents: 'auto',
                                    userSelect: 'none',
                                    zIndex: 25,
                                }}
                            />
                        </Fragment>
                    )}
                    {/* ADR-0008 §5：BPM 数字就地编辑（Enter 应用/Esc 取消/失焦应用；无模态打断）。
                        输入框焦点属 ADR-0002 §6 快捷键作用域放行，全局分发不抢键 */}
                    {bpmEdit && bpmInputBox && (
                        <input
                            ref={attachBpmInput}
                            value={bpmEdit.value}
                            onChange={(e) => setBpmEdit(prev => prev ? { ...prev, value: e.target.value } : prev)}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); commitBpmEdit(); }
                                else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setBpmEdit(null); }
                            }}
                            onBlur={() => commitBpmEdit()}
                            onMouseDown={(e) => e.stopPropagation()}
                            onDoubleClick={(e) => e.stopPropagation()}
                            style={{
                                position: 'absolute',
                                left: bpmInputBox.left,
                                top: bpmInputBox.top,
                                width: bpmInputBox.width,
                                height: bpmInputBox.height,
                                font: `600 ${bpmInputBox.fontPx}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`,
                                textAlign: 'right',
                                color: '#e6ecef',
                                backgroundColor: 'rgba(18, 22, 26, 0.95)',
                                border: '1px solid #53b8c9',
                                borderRadius: 3,
                                padding: '0 4px',
                                boxSizing: 'border-box',
                                outline: 'none',
                                zIndex: 30,
                            }}
                        />
                    )}
                </div>

                {/* 画布实时信息叠加层（issue 22 / issue 188）：常显，不拦截指针。
                    issue 179：左下 = 判定线处 BPM（时间与播放条时间码重复，已删），右下 = 已过 / 总数 */}
                <CanvasPlayheadHud geometry={geometry} notes={notes} beatDisplay={beatDisplay} rightInset={rightHudInset} />
            </div>
        </div>
    );
});

export default memo(FinalVirtualCanvas);
