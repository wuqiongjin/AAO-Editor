// 画布「进行中手势」深模块（issue 113）：生命周期 + 状态所有权 + 视口变化重算。
// 判定表（CanvasGesture / NoteDragging / ToolActionMatrix）一行不动；本类只编排。
// React 层通过 subscribe(snapshot) 拿五个渲染镜像，通过 begin/move/end/cancel 拿 ops。
import type { ChartNote, SelectionItem, SlideNote } from '../types';
import type { ChartGeometry, SurfaceSize } from '../geometry/ChartGeometry';
import type { HitTestDeps } from '../../rendering/hitTest/hitTest';
import { computeBpmLinesInBox, computeItemsInBox, findBpmLineAt, findItemAt } from '../../rendering/hitTest/hitTest';
import type { ViewportState, SelectionBox } from '../../rendering/types';
import { planDragMove, dragDeltaBeat, type DragDelta, type DragMoveResult } from './NoteDragging';
import {
  actionOnTargetsOps,
  boxSelectOps,
  clickOps,
  pointerClickSelection,
  resolveActionTargets,
  type MatrixOp,
  type MatrixTool,
  type MirrorContext,
  type MirrorMode,
  type SlidePoint,
} from './ToolActionMatrix';
import { placeSpanWithCombination, type CurveConfig, type CurveDraft } from './CurveTool';
import type { PinchMode } from '../../settings/AppSettings';
import type { PatternPasteRequest } from '../../patterns/paste';
import { buildPenSlide } from './SpanCurve';
import {
  snapChartPos,
  resolvePressIntent,
  resolveReleaseIntent,
  resolveClickPlan,
  hasMovedBeyondThreshold,
  marqueeRect,
  anchorToCanvas,
  canStartMarquee,
  resolveBoxPlan,
  penCursorAt,
  penAppendSamples,
  penExitCrossing,
  penMaxBeatsForCanvasDy,
  resolvePenStroke,
  finalizePenStrokeCommit,
  nextBpmGutterAction,
  type DragAnchor,
  type BpmGutterHit,
  type PenPoint,
} from './CanvasGesture';

/** 画笔光标（验收反馈 #6）：内联 data-uri SVG（铅笔、笔尖为热点） */
export const PEN_CURSOR = `url("data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='24'%20height='24'%3E%3Cpath%20d='M3%2021%20L5.5%2014.5%20L17%203%20L21%207%20L9.5%2018.5%20Z'%20fill='%23ffe082'%20stroke='%23333'%20stroke-width='1.5'%20stroke-linejoin='round'/%3E%3Cpath%20d='M3%2021%20L5.5%2014.5%20L9.5%2018.5%20Z'%20fill='%23333'/%3E%3C/svg%3E") 3 21, crosshair`;

const DRAG_THRESHOLD_PX = 4;
/**
 * 框选阈值（issue 141）：拖拽移动仍是 4px（要跟手），**框选抬到 8px**。
 * 4px 时持工具态放音符手一抖就越线，松手走 commitBox → 那一击的放置被吃掉（框内有音符时还会变成批量换型）。
 */
const MARQUEE_THRESHOLD_PX = 8;
/**
 * 画笔起笔阈值（issue 282 v3）：**按下时长门控 + 距离确认**。
 * 纯距离（4px / 8px）实机仍易误触 —— 曲线工具放置时手一抖就越线。
 * - 按下后按住满 `PEN_ARM_MS` 才 arm（不改变光标/视觉），arm 后相对 arm 位置再**单轴 8px** 才起笔；
 * - 从按下点起**欧氏距离** ≥ `PEN_LARGE_MOVE_PX` 立即起笔（快速甩笔旁路，不等时长）；
 * - arm 前的小幅移动不触发；未起笔松手 = 按按下点单击（不吞点击）。
 */
const PEN_ARM_MS = 200;
const PEN_THRESHOLD_PX = 8;
const PEN_LARGE_MOVE_PX = 24;

const hasDragMovement = (d: DragDelta | null): d is DragDelta => {
  if (!d) return false;
  if (d.dBeat !== 0 || d.dLane !== 0) return true;
  if (d.exactDLane !== undefined && d.exactDLane !== 0) return true;
  if (d.pinchCursor && (d.pinchCursor.curBeat !== d.pinchCursor.pressBeat || d.pinchCursor.curLane !== d.pinchCursor.pressLane)) return true;
  return false;
};

export type GestureOp =
  | MatrixOp
  | { t: 'closeBpmEditor' }
  | { t: 'setBpmExpansion'; key: number | null };

export interface GestureSnapshot {
  dragGhost: ChartNote[] | null;
  /** 拖拽手势进行中（issue 278）：越 4px 阈值才 true；碰撞/归位时 `dragGhost` 为 null 但它仍为 true。 */
  dragging: boolean;
  penPreview: SlideNote | null;
  penActive: boolean;
  selectionBox: SelectionBox | null;
  rightButtonHeld: boolean;
  cursorStyle: string;
  /**
   * issue 282：曲线草稿第二击按住期间锁定的落点（终点幽灵与缓动连线固定画在这里，不跟光标跑）。
   * null = 无此状态或按下点非法（后者由 `curveClickHeld` 区分：按住但无合法落点 → 不画终点预览）。
   */
  lockedCurvePos: { lane: number; preciseBeat: number } | null;
  /** issue 282：曲线草稿第二击按住中（不论按下点是否合法）。 */
  curveClickHeld: boolean;
  /**
   * issue 282 v3：曲线工具按下但**尚未起笔**（200ms 时长门控内 / arm 后未再移动 8px）。
   * 按住期间端点幽灵锁在按下点、让位 hover 批量/段预览；未起笔松手 = 按按下点单击。
   */
  penPending: boolean;
  /** issue 282 v3：pending 期间锁定的按下点（= 未起笔松手单击的真实落点） */
  penPendingPos: { lane: number; preciseBeat: number } | null;
  /** issue 284 #3：按在既有滑条段上进入 pending 时锁定的段（不漂移到邻段、不灭） */
  penPendingRegion: SelectionItem | null;
}

export interface GestureResult {
  ops: GestureOp[];
  preview: GestureSnapshot;
  /** cancel()：本档是否消费了 Esc */
  consumed?: boolean;
}

export interface GestureWorld {
  notes: ChartNote[];
  selectedItems: SelectionItem[];
  armedTool: MatrixTool | null;
  beatDisplay: number;
  chartEndBeat: number;
  geometry: ChartGeometry;
  viewport: ViewportState;
  surface: SurfaceSize;
  clipboard: ChartNote[];
  /** issue 186：非 null 时粘贴的负载改取自该片段（点卡片进态），剪贴板原样不动 */
  pastePattern: PatternPasteRequest | null;
  slideBuffer: SlidePoint | null;
  curveDraft: CurveDraft | null;
  curveConfig: CurveConfig;
  lastBpm: number;
  noteSize: number;
  hitPlaybackMarker: (cx: number, cy: number) => boolean;
  hitBpmGutter: (cx: number, cy: number) => BpmGutterHit | null;
  expandedBpmGroupKey: number | null;
  /** issue 204：滑条拖拽变形风格，默认 'smooth' */
  pinchMode?: PinchMode;
  /** 拖动滑条可见结点（含端点）时跳过缓动/模板重烘焙并直接拉伸曲线，默认 false */
  stretchCurveOnNodeDrag?: boolean;
  /** issue 270：镜像模式（缺省 horizontal）；vertical = 上下翻转（时间轴镜像） */
  mirrorMode?: MirrorMode;
}

export interface GestureBeginInput {
  x: number;
  y: number;
  vx: number;
  vy: number;
  button: number;
  shiftKey: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
}

export interface GestureMoveInput {
  x: number;
  y: number;
  altKey?: boolean;
}

export interface GestureEndInput {
  x: number;
  y: number;
  button?: number;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey?: boolean;
}

export interface GestureSessionHost {
  setCursor: (style: string) => void;
  attachWindow: () => void;
  detachWindow: () => void;
  /** issue 282 v3：单调时钟（ms），缺省 `performance.now`。单测注入假时钟以锁 200ms arm。 */
  now?: () => number;
}

type PenState = {
  start: SlidePoint;
  samples: { beat: number; lane: number }[];
  last: { beat: number; lane: number };
  dir: 0 | 1 | -1;
  lastValid: { x: number; y: number };
  exitFrozen: boolean;
  /** issue 282 v3：按下点画布坐标（欧氏 24px 大位移旁路的基准） */
  pressPx: { x: number; y: number };
  /** issue 282 v3：按下时刻（单调时钟 ms） */
  pressAt: number;
  /** issue 282 v3：已过 200ms 时长门控（arm 只解除门控，不改变视觉，仍要再单轴移动 8px 才起笔） */
  armed: boolean;
  /** issue 282 v3：arm 时刻的指针画布坐标（armed 后 8px 确认的基准） */
  armPx: { x: number; y: number } | null;
  /** issue 284 #1：pending 阶段按当时视口换算的原始轨迹点（起笔帧才定方向并回放采样） */
  pendingTrail: { target: PenPoint; maxBeats: number }[];
};

/**
 * issue 277：非捏形拖拽的落点结果缓存。同格内高频 `mousemove`（60–240Hz）与紧随其后的
 * `mouseup` 复用同一份 `planDragMove` 产物，零重复曲线重烘焙与占位表分配。
 * 命中条件 = 全输入同一（notes 引用 / 离散位移 / 边界参数 / 几何），任一变化即重算。
 */
type DragMoveCacheEntry = {
  notes: ChartNote[];
  dBeat: number;
  dLane: number;
  chartEndBeat: number;
  beatDisplay: number;
  geometry: ChartGeometry;
  stretchCurveOnNodeDrag: boolean | undefined;
  result: DragMoveResult;
};

type PointerPos = { x: number; y: number };

/**
 * 进行中手势的互斥阶段（判别联合）：任一时刻只可能处于其中一种，
 * 各阶段自带自己的 anchor / moved / cache / pen / curveClick 数据，
 * 取代原先散落且需在 6 处手工平铺清零的可空字段。
 */
type GesturePhase =
  | { kind: 'idle' }
  /** 左键已按下、尚未越过阈值，且未进入拖拽/画笔/曲线第二击 */
  | { kind: 'pressed'; start: GestureStartAnchor }
  /** 右键按住（过 8px 起框，否则松手点删） */
  | { kind: 'right'; start: GestureStartAnchor; moved: boolean }
  /** 左键越过 8px 阈值后的框选阶段（不可起框的工具也算已越过阈值、无选框） */
  | { kind: 'marquee'; start: GestureStartAnchor }
  /** 拖拽候选/拖拽中（过 4px 阈值后 moved = true） */
  | { kind: 'drag'; start: GestureStartAnchor; anchor: DragAnchor; moved: boolean; cache: DragMoveCacheEntry | null; altHeld: boolean }
  /** 曲线画笔按下但尚未起笔（200ms 时长门控 / arm 后 8px） */
  | { kind: 'penPending'; start: GestureStartAnchor; pen: PenState }
  /** 曲线画笔已起笔（实时采样） */
  | { kind: 'penActive'; start: GestureStartAnchor; pen: PenState }
  /** 曲线草稿第二击按住（只等松手放终点） */
  | { kind: 'curveClick'; start: GestureStartAnchor; pos: { lane: number; preciseBeat: number } | null };

const IDLE_PHASE: GesturePhase = { kind: 'idle' };
type RightPhase = Extract<GesturePhase, { kind: 'right' }>;
type DragPhase = Extract<GesturePhase, { kind: 'drag' }>;

const isPhaseMoved = (phase: GesturePhase): boolean => {
  switch (phase.kind) {
    case 'marquee':
    case 'penActive':
      return true;
    case 'drag':
    case 'right':
      return phase.moved;
    default:
      return false;
  }
};

const CLEARED_CURVE_HOLD = {
  lockedCurvePos: null,
  curveClickHeld: false,
  penPending: false,
  penPendingPos: null,
  penPendingRegion: null,
} as const;

const emptySnapshot = (): GestureSnapshot => ({
  dragGhost: null,
  dragging: false,
  penPreview: null,
  penActive: false,
  selectionBox: null,
  rightButtonHeld: false,
  cursorStyle: '',
  ...CLEARED_CURVE_HOLD,
});

export interface GestureStartAnchor {
  x: number;
  y: number;
  vx: number;
  vy: number;
  pos: number;
}

export type GestureSessionListener = (snapshot: GestureSnapshot) => void;

/**
 * 进行中手势的单一所有者。不持有 React state；外部 subscribe + applyOps。
 * 内核只保留一份「当前手势输入位置（px）」。
 */
export class GestureSession {
  private host: GestureSessionHost;
  private world: GestureWorld | null = null;
  private listeners = new Set<GestureSessionListener>();
  private snap: GestureSnapshot = emptySnapshot();

  private phase: GesturePhase = IDLE_PHASE;
  private cancelled = false;
  /** issue 197（方案 1，用户拍板）：按下期间若触发视口缩放/滚动，抬手作废本次单击（abort click） */
  private viewportChangedDuringPress = false;
  /** 手势进行中最后一次输入的画布坐标（拖拽/框选/画笔共用这一份） */
  private pointerPx: PointerPos | null = null;

  constructor(host: GestureSessionHost) {
    this.host = host;
  }

  bindWorld(world: GestureWorld): void {
    this.world = world;
  }

  subscribe(listener: GestureSessionListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  getSnapshot(): GestureSnapshot {
    return this.snap;
  }

  /** Esc 快照的手势四旗（②档）；③–⑤ 由 Editor 另填，本会话不伪造。 */
  escapeGestureFlags(): { pen: boolean; drag: boolean; box: boolean; rightHeld: boolean } {
    const phase = this.phase;
    return {
      pen: phase.kind === 'penPending' || phase.kind === 'penActive',
      drag: phase.kind === 'drag',
      box: phase.kind !== 'idle',
      rightHeld: phase.kind === 'right',
    };
  }

  /** 左键已按下、window 正在接管手势 */
  isPressed(): boolean {
    return this.phase.kind !== 'idle';
  }

  /** 正在拖拽音符/段 */
  isDragging(): boolean {
    return this.phase.kind === 'drag';
  }

  /** issue 203：是否正在对滑条段进行捏形拖拽 */
  isPinchDragging(): boolean {
    const phase = this.phase;
    return phase.kind === 'drag'
      && phase.anchor.items.length === 1
      && phase.anchor.items[0]!.kind === 'slideRegion';
  }

  /**
   * issue 203：拖拽中按下或松开 Alt（Q6 实时切换，仅对 slideRegion 捏形生效）
   */
  onAltChange(altKey: boolean): GestureResult {
    const phase = this.phase;
    if (phase.kind !== 'drag') return this.result();
    phase.altHeld = altKey;
    if (!this.isPinchDragging() || !this.pointerPx) return this.result();
    this.updateDragState(phase, this.pointerPx.x, this.pointerPx.y, altKey);
    return this.result();
  }

  private dragMoveBounds(w: GestureWorld) {
    const geom = w.geometry;
    const POS_EPS = 1e-3;
    return {
      chartEndBeat: w.chartEndBeat,
      beatDisplay: w.beatDisplay,
      startBeat: geom.startBeat,
      isBeatInBounds: (b: number) => {
        const pos = geom.timeline.positionOfBeat(b);
        if (pos < -POS_EPS) return false;
        return w.chartEndBeat === geom.chartEndBeat
          ? !geom.isBeyondEnd(b)
          : b <= w.chartEndBeat + 1e-6;
      },
      stretchCurveOnNodeDrag: w.stretchCurveOnNodeDrag,
    };
  }

  private updateDragState(phase: DragPhase, cx: number, cy: number, altKey: boolean): void {
    const w = this.requireWorld();
    const d = this.dragDelta(cx, cy, phase.anchor, altKey);
    if (!d || !hasDragMovement(d)) {
      // issue 277 Q1/Q3：光标回到原位（或捏形回到零净变形）→ 立即清幽灵，
      // 露出底下静止原音符作为明确的「已归位」反馈（松手零副作用）。
      this.patchSnap({ dragGhost: null });
      this.setDragCursor('grabbing');
      return;
    }
    const r = this.evalDragMove(w, phase, d);
    // 所见即所得：有幽灵 = 松手必落幽灵位；碰撞 / 放不进合法区 → 隐藏幽灵预告回弹
    this.patchSnap({ dragGhost: r.ok && r.ghost && r.ghost.length > 0 ? r.ghost : null });
    // 不可放置（碰撞 / 跨度放不进）时用 not-allowed 讲清"为什么松手无事发生"
    this.setDragCursor(r.ok ? 'grabbing' : 'not-allowed');
  }

  /** 拖拽光标：仅在变化时写样式与快照（避免同格高频 mousemove 重复写 DOM） */
  private setDragCursor(style: string): void {
    if (this.snap.cursorStyle === style) return;
    this.host.setCursor(style);
    this.patchSnap({ cursorStyle: style });
  }

  destroy(): void {
    this.host.detachWindow();
  }

  /**
   * 单一全量重置入口：清 phase / 取消与视口作废标志 / 指针缓存 / 光标 / 快照并释放 window 监听。
   * 平铺重置收口到此（begin 左右键、end、cancel、commitRightUp；onToolChange 的半重置走 phase 降级）。
   */
  private resetToIdle(): void {
    this.phase = IDLE_PHASE;
    this.cancelled = false;
    this.viewportChangedDuringPress = false;
    this.pointerPx = null;
    this.host.setCursor('');
    this.patchSnap(emptySnapshot());
    this.host.detachWindow();
  }

  begin(input: GestureBeginInput): GestureResult {
    this.cancelled = false;
    this.viewportChangedDuringPress = false;
    const w = this.requireWorld();
    const pos = w.geometry.posOfVirtualY(input.vy, w.viewport.scale);
    if (input.button === 2) {
      // issue 158：右键也记按下点 + 接管 window，才能过 8px 起框；不启拖拽。
      this.resetToIdle();
      const start: GestureStartAnchor = { x: input.x, y: input.y, vx: input.vx, vy: input.vy, pos };
      this.phase = { kind: 'right', start, moved: false };
      this.pointerPx = { x: input.x, y: input.y };
      this.patchSnap({ rightButtonHeld: true });
      this.host.attachWindow();
      return this.result();
    }
    if (input.button !== 0) {
      // 其它按键（中键等）：不改既有手势，只清本次按下相关的瞬态
      if (this.phase.kind === 'drag') this.phase.altHeld = false;
      return this.result();
    }
    this.resetToIdle();
    const start: GestureStartAnchor = { x: input.x, y: input.y, vx: input.vx, vy: input.vy, pos };
    this.phase = { kind: 'pressed', start };
    this.pointerPx = { x: input.x, y: input.y };
    const ops = this.beginDragCandidate(start.x, start.y, input.shiftKey, start);
    this.host.attachWindow();
    return this.result(ops);
  }

  move(input: GestureMoveInput): GestureResult {
    const w = this.requireWorld();
    const prevPx = this.pointerPx;
    this.pointerPx = { x: input.x, y: input.y };
    if (this.cancelled) return this.result();
    const phase = this.phase;
    if (phase.kind === 'idle') return this.result();
    if (phase.kind === 'right') return this.moveRightMarquee(phase, input);
    // issue 282：草稿态第二击按住 = 只等松手放终点——移动再远也不起画笔、不起框、不清草稿。
    // 未越阈值（moved 恒 false），故 resolveReleaseIntent 天然归 'click'，issue 197 的视口变化作废也复用。
    if (phase.kind === 'curveClick') return this.result();
    // issue 282 v3：画笔候选 = 时长门控 + 距离确认。
    // - pending（未起笔）：每次 move 都**静默采样**（按当时视口转 chart 坐标），不发布预览；
    // - 按住满 200ms 惰性 arm（以本次 move 前最近一次指针位置为基准）；
    // - arm 后单轴 8px、或按下点欧氏 24px 才真正起笔；未起笔松手保持单击。
    if (phase.kind === 'penPending') {
      const pen = phase.pen;
      this.recordPendingPen(pen, input.x, input.y);
      if (!pen.armed && this.penElapsed(pen) >= PEN_ARM_MS) {
        pen.armed = true;
        pen.armPx = prevPx ?? { x: input.x, y: input.y };
      }
      if (!this.penCanStart(pen, input.x, input.y)) return this.result();
      this.phase = { kind: 'penActive', start: phase.start, pen };
      this.replayPendingPen(pen);
      this.activatePenVisual();
      this.patchSnap({ penPending: false, penPendingPos: null, penPendingRegion: null });
      // issue 282 Q6：选区在**真正起笔**这一帧才清（按下/arm 均不提前清，单击结果不变）。
      const ops: GestureOp[] = w.selectedItems.length > 0 ? [{ t: 'setSelection', items: [] }] : [];
      this.refreshPenPreview(pen);
      return this.result(ops);
    }
    if (phase.kind === 'penActive') {
      // 已起笔：持续采样并刷新轨迹预览
      this.activatePenVisual();
      this.samplePen(phase.pen, input.x, input.y);
      return this.result();
    }
    if (phase.kind === 'drag') {
      // issue 141：阈值按**按下意图**分档 —— 拖拽 4px（要跟手），框选 8px（防手抖）。
      // issue 277：阈值只是**起手**闸门——越过一次之后光标再回到按下点附近仍要持续更新手势
      // （否则拖回原位时幽灵会冻结在最后经过的邻格，见 Q1/Q3）。
      if (!phase.moved && !hasMovedBeyondThreshold(phase.start, { x: input.x, y: input.y }, DRAG_THRESHOLD_PX)) {
        return this.result();
      }
      phase.moved = true;
      this.patchSnap({ dragging: true, cursorStyle: 'grabbing' });
      this.host.setCursor('grabbing');
      if (input.altKey !== undefined) phase.altHeld = input.altKey;
      this.updateDragState(phase, input.x, input.y, phase.altHeld);
      return this.result();
    }
    // pressed / marquee：8px 阈值后进入框选（不可起框的工具也记 moved，只是不产出矩形）
    const start = phase.start;
    if (phase.kind === 'pressed'
      && !hasMovedBeyondThreshold(start, { x: input.x, y: input.y }, MARQUEE_THRESHOLD_PX)) {
      return this.result();
    }
    if (phase.kind === 'pressed') this.phase = { kind: 'marquee', start };
    const ops: GestureOp[] = [];
    if (w.slideBuffer !== null) ops.push({ t: 'setSlideBuffer', point: null });
    // issue 278：起框与 slideBuffer 同款清理 curveDraft，避免残留锚点连线。
    if (w.curveDraft !== null) ops.push({ t: 'setCurveBuffer', draft: null });
    if (!canStartMarquee(w.armedTool)) return this.result(ops);
    this.patchSnap({
      selectionBox: marqueeRect({
        start,
        curCanvas: { x: input.x, y: input.y },
        deps: { geometry: w.geometry, viewport: w.viewport },
        surface: w.surface,
      }),
    });
    return this.result(ops);
  }

  end(e: GestureEndInput | null): GestureResult {
    if (this.cancelled) {
      this.cancelled = false;
      return this.result();
    }
    const phase = this.phase;
    if (phase.kind === 'right') {
      if (!e || e.button === 2) return this.commitRightUp(phase, e);
      return this.result();
    }
    const start = phase.kind === 'idle' ? null : phase.start;
    const moved = isPhaseMoved(phase);
    const box = this.snap.selectionBox;
    const dragPhase = phase.kind === 'drag' ? phase : null;
    const pen = phase.kind === 'penPending' || phase.kind === 'penActive' ? phase.pen : null;
    const viewportChanged = this.viewportChangedDuringPress;
    const intent = resolveReleaseIntent({
      e, start, moved, drag: dragPhase?.anchor ?? null, box, pen: pen !== null,
    });
    if (intent === 'continue') return this.result();

    this.resetToIdle();

    if (intent === 'abort' || !start || !e) return this.result();

    let ops: GestureOp[] = [];
    if (intent === 'commitPen' && pen) {
      ops = this.commitPen(pen, e);
    } else if (intent === 'commitDrag' && dragPhase) {
      ops = this.commitDrag(dragPhase, e);
    } else if (intent === 'commitBox' && box) {
      ops = this.commitBox(box);
    } else if (intent === 'click') {
      // issue 197（方案 1，用户拍板）：按下期间若发生视口变化且未移动（未产生拖拽/选框），
      // 抬手安全作废本次单击（abort click），防止用户缩放视口后误触放置/删除/选区。
      if (viewportChanged) return this.result();
      const w = this.requireWorld();
      const p = anchorToCanvas(start, { geometry: w.geometry, viewport: w.viewport });
      ops = this.clickAt(p.x, p.y, e);
    }
    return this.result(ops);
  }

  cancel(): GestureResult {
    const g = this.escapeGestureFlags();
    if (!g.pen && !g.drag && !g.box && !g.rightHeld) return { ...this.result(), consumed: false };
    this.resetToIdle();
    // 作废到下一次 end/begin：期间 move 全部短路（issue「取消后 move 不再推进幽灵」）
    this.cancelled = true;
    return { ...this.result(), consumed: true };
  }

  onViewportChange(
    viewport: ViewportState,
    geometry: ChartGeometry,
    surface: SurfaceSize,
    options?: { abortClick?: boolean },
  ): GestureResult {
    if (this.world) {
      this.world = { ...this.world, viewport, geometry, surface };
    }
    const w = this.world;
    const phase = this.phase;
    if (!w || phase.kind === 'idle') return this.result();
    const abortClick = options?.abortClick !== false;
    if (abortClick) {
      this.viewportChangedDuringPress = true;
    }
    const cursor = this.pointerPx;

    // issue 197：若尚未越过阈值（原地按住未移动），缩放不产生选框；
    // 仅在 abortClick === true（缩放/手动滚动）时重锚起点并解除曲线锁定预览；
    // issue 286 #6：播放自动滚动（abortClick === false）保留按下点虚拟锚点与锁定态，不作废单击。
    if (!isPhaseMoved(phase)) {
      if (abortClick) {
        if (cursor) {
          const v = geometry.canvasToVirtual(cursor.x, cursor.y, viewport);
          const pos = geometry.posOfVirtualY(v.y, viewport.scale);
          phase.start = { x: cursor.x, y: cursor.y, vx: v.x, vy: v.y, pos };
        }
        // issue 284 #5（方案 A）：视口变化已使未起笔的本次单击作废，解除按下点视觉锁定
        // 恢复跟随实时光标（不断流、不闪回）；保留 curveClick / pen 阶段占位拦截框选或允许起笔。
        if (phase.kind === 'curveClick') phase.pos = null;
        this.patchSnap(CLEARED_CURVE_HOLD);
      }
      return this.result();
    }

    if (cursor && phase.kind !== 'drag') {
      const isMarquee = phase.kind === 'right'
        || (phase.kind !== 'penActive' && canStartMarquee(w.armedTool));
      if (isMarquee) {
        this.patchSnap({
          selectionBox: marqueeRect({
            start: phase.start,
            curCanvas: cursor,
            deps: { geometry, viewport },
            surface,
          }),
        });
      }
      return this.result();
    }
    if (phase.kind !== 'drag' || !cursor) return this.result();
    this.updateDragState(phase, cursor.x, cursor.y, phase.altHeld);
    return this.result();
  }

  onToolChange(armedTool: MatrixTool | null): GestureResult {
    if (armedTool !== 'curve') {
      // 半重置（issue 282）：只清画笔/曲线第二击子态，保留按下锚点与已越阈值的阶段；
      // 表达为 phase 降级，不走 resetToIdle。
      const phase = this.phase;
      if (phase.kind === 'penPending') this.phase = { kind: 'pressed', start: phase.start };
      else if (phase.kind === 'penActive') this.phase = { kind: 'marquee', start: phase.start };
      else if (phase.kind === 'curveClick') this.phase = { kind: 'pressed', start: phase.start };
      const dropPenCursor = this.snap.cursorStyle === PEN_CURSOR;
      if (this.snap.penPreview || this.snap.penActive || dropPenCursor || this.snap.curveClickHeld
        || this.snap.penPending) {
        if (dropPenCursor) this.host.setCursor('');
        this.patchSnap({
          penPreview: null,
          penActive: false,
          cursorStyle: dropPenCursor ? '' : this.snap.cursorStyle,
          ...CLEARED_CURVE_HOLD,
        });
      }
    }
    return this.result();
  }

  private commitRightUp(phase: RightPhase, e: GestureEndInput | null): GestureResult {
    const box = this.snap.selectionBox;
    const start = phase.start;
    const viewportChanged = this.viewportChangedDuringPress;
    this.resetToIdle();
    if (!e) return this.result();
    const w = this.requireWorld();
    // issue 286 B2（修订 issue 158）：右键已起框后移出画布边界松手，同样按边缘钳制框执行删除
    if (box) {
      const boxDeps = {
        geometry: w.geometry,
        viewport: w.viewport,
        beatDisplay: w.beatDisplay,
        notes: w.notes,
      };
      const items = computeItemsInBox(box, boxDeps);
      const bpmInBox = computeBpmLinesInBox(box, boxDeps);
      return this.result(boxSelectOps('delete', w.notes, items, bpmInBox, w.curveConfig, w.beatDisplay));
    }
    if (!this.insideSurface(e.x, e.y)) return this.result();
    // issue 197（方案 1，用户拍板）：右键按下期间若发生视口变化且无选框，抬手安全作废点删
    if (viewportChanged || !start) return this.result();
    // issue 286 #6：点删与左键单击同口径取虚拟锚点按下位，确保播放自动滚动期间松手仍精准删除按下时瞄准的对象
    const p = anchorToCanvas(start, { geometry: w.geometry, viewport: w.viewport });
    const hit = findItemAt(p.x, p.y, this.hitDeps()) ?? findBpmLineAt(p.x, p.y, this.hitDeps());
    if (!hit) return this.result();
    // issue 278：右键点删保留纯坐标的两击锚点（slideBuffer / curveDraft），可中途修错。
    return this.result([
      ...actionOnTargetsOps('delete', w.notes, resolveActionTargets(hit, w.selectedItems)),
      { t: 'closeBpmEditor' },
    ]);
  }

  /** 右键框选：过 8px 起框；不走 canStartMarquee（粘贴/音符代码左键例外不套右键）。 */
  private moveRightMarquee(phase: RightPhase, input: GestureMoveInput): GestureResult {
    if (!hasMovedBeyondThreshold(phase.start, { x: input.x, y: input.y }, MARQUEE_THRESHOLD_PX)) {
      return this.result();
    }
    phase.moved = true;
    const w = this.requireWorld();
    this.patchSnap({
      selectionBox: marqueeRect({
        start: phase.start,
        curCanvas: { x: input.x, y: input.y },
        deps: { geometry: w.geometry, viewport: w.viewport },
        surface: w.surface,
      }),
    });
    return this.result();
  }

  private beginDragCandidate(
    cx: number, cy: number, shiftKey: boolean, start: GestureStartAnchor,
  ): GestureOp[] {
    const w = this.requireWorld();
    const intent = resolvePressIntent({
      cx, cy, armedTool: w.armedTool, shiftKey,
      onMarker: w.hitPlaybackMarker(cx, cy),
      deps: this.hitDeps(),
      selectedItems: w.selectedItems,
      chartEndBeat: w.chartEndBeat,
      hasCurveDraft: w.curveDraft !== null,
    });
    const ops: GestureOp[] = [];
    if (intent.kind === 'drag') {
      this.phase = { kind: 'drag', start, anchor: intent.anchor, moved: false, cache: null, altHeld: false };
    }
    if (intent.kind === 'curveClick') {
      // issue 282：第二击只等松手——锁住按下点给渲染层画终点幽灵，按住期间不起任何手势。
      const pos = intent.pos ? { lane: intent.pos.lane, preciseBeat: intent.pos.beat } : null;
      this.phase = { kind: 'curveClick', start, pos };
      this.patchSnap({ lockedCurvePos: pos, curveClickHeld: true });
    }
    if (intent.kind === 'pen') {
      // issue 282 Q6 / v3：选区不再在按下瞬间清空；按下只进入候选（pending），
      // 真正起笔（arm 后单轴 8px / 按下点欧氏 24px）那一帧才清。
      // 按下点命中既有滑条段时，单击语义是「重烘焙该段」而非「挂锚点」——
      // pending 期间不画端点幽灵，避免把整段重烘焙的单击画成挂锚点（所见即所得）。
      const pressHit = intent.hit;
      const pendingRegion = pressHit?.kind === 'slideRegion' ? pressHit : null;
      const pen: PenState = {
        start: { beat: intent.start.beat, lane: intent.start.lane, subBeat: 0 },
        samples: [],
        last: { beat: intent.start.beat, lane: intent.start.lane },
        dir: 0,
        lastValid: { x: cx, y: cy },
        exitFrozen: false,
        pressPx: { x: cx, y: cy },
        pressAt: this.nowMs(),
        armed: false,
        armPx: null,
        pendingTrail: [],
      };
      this.phase = { kind: 'penPending', start, pen };
      this.patchSnap({
        penPreview: null,
        penPending: true,
        penPendingPos: pendingRegion
          ? null
          : { lane: intent.start.lane, preciseBeat: intent.start.beat },
        penPendingRegion: pendingRegion,
      });
    }
    return ops;
  }

  private nowMs(): number {
    return this.host.now ? this.host.now() : performance.now();
  }

  private penElapsed(pen: PenState): number {
    return this.nowMs() - pen.pressAt;
  }

  /**
   * issue 282 v3：未起笔的画笔候选是否应在本帧真正起笔。
   * - 大位移旁路：按下点起**欧氏**距离 ≥ 24px（快速甩笔，不等 200ms）；
   * - 时长确认：arm 后相对 arm 时刻位置**单轴**移动 ≥ 8px。
   */
  private penCanStart(pen: PenState, cx: number, cy: number): boolean {
    const dx = cx - pen.pressPx.x;
    const dy = cy - pen.pressPx.y;
    if (dx * dx + dy * dy >= PEN_LARGE_MOVE_PX * PEN_LARGE_MOVE_PX) return true;
    if (!pen.armed || !pen.armPx) return false;
    return hasMovedBeyondThreshold(pen.armPx, { x: cx, y: cy }, PEN_THRESHOLD_PX);
  }

  /** 按当时视口把光标换算为画笔采样点与跨层 Δy 上限（pending 记录与实时采样共用）。 */
  private resolvePenStep(
    pen: PenState, mouseX: number, mouseY: number,
  ): { target: PenPoint; maxBeats: number } | null {
    const w = this.requireWorld();
    const oracle = (cx: number, cy: number) =>
      penCursorAt({ geometry: w.geometry, viewport: w.viewport, beatDisplay: w.beatDisplay }, w.chartEndBeat, cx, cy);
    const prevCanvasY = pen.lastValid.y;
    const cur = oracle(mouseX, mouseY);
    let target = cur;
    if (target) {
      pen.exitFrozen = false;
      pen.lastValid = { x: mouseX, y: mouseY };
    } else if (!pen.exitFrozen) {
      const hit = penExitCrossing(oracle, pen.lastValid, { x: mouseX, y: mouseY });
      if (hit) {
        pen.exitFrozen = true;
        target = hit.point;
        pen.lastValid = { x: hit.x, y: hit.y };
      }
    }
    if (!target) return null;
    const maxBeats = penMaxBeatsForCanvasDy(
      { geometry: w.geometry, viewport: w.viewport }, target.beat, Math.abs(mouseY - prevCanvasY));
    return { target, maxBeats };
  }

  private appendPenStep(pen: PenState, stepBeat: number, entry: { target: PenPoint; maxBeats: number }): void {
    const { samples: appended, dir } = penAppendSamples(pen.last, entry.target, stepBeat, pen.dir, entry.maxBeats);
    pen.dir = dir;
    for (const s of appended) {
      pen.samples.push(s);
      pen.last = s;
    }
  }

  /** issue 284 #1：pending 阶段只按当时视口记录原始轨迹点，不提前写 pen.dir。 */
  private recordPendingPen(pen: PenState, mouseX: number, mouseY: number): void {
    const step = this.resolvePenStep(pen, mouseX, mouseY);
    if (step) pen.pendingTrail.push(step);
  }

  /** issue 284 #1：真正起笔帧以净拍差定方向并回放 pendingTrail（净拍差不足 1 步则清掉亚步长抖动）。 */
  private replayPendingPen(pen: PenState): void {
    const w = this.requireWorld();
    if (pen.pendingTrail.length === 0) return;
    const stepBeat = 1 / w.curveConfig.precision;
    const endPt = pen.pendingTrail[pen.pendingTrail.length - 1]!.target;
    const netBeat = endPt.beat - pen.start.beat;
    if (Math.abs(netBeat) < stepBeat) {
      pen.pendingTrail = [];
      return;
    }
    pen.dir = netBeat > 0 ? 1 : -1;
    for (const entry of pen.pendingTrail) {
      this.appendPenStep(pen, stepBeat, entry);
    }
    pen.pendingTrail = [];
  }

  /** 已起笔：实时采样并刷新画笔轨迹预览。 */
  private samplePen(pen: PenState, mouseX: number, mouseY: number): void {
    const w = this.requireWorld();
    const entry = this.resolvePenStep(pen, mouseX, mouseY);
    if (!entry) return;
    this.appendPenStep(pen, 1 / w.curveConfig.precision, entry);
    this.refreshPenPreview(pen);
  }

  /** issue 282 v3：按当前采样序列刷新画笔轨迹预览（起笔帧回溯 pending 采样后复用）。 */
  private refreshPenPreview(pen: PenState): void {
    const far = pen.samples.at(-1);
    const stroke = far
      ? resolvePenStroke(pen.start, pen.samples, pen.dir, { beat: far.beat, lane: far.lane })
      : null;
    this.patchSnap({
      penPreview: stroke ? buildPenSlide(stroke.from, stroke.middles, stroke.to) : null,
    });
  }

  private commitPen(pen: PenState, e: GestureEndInput): GestureOp[] {
    const w = this.requireWorld();
    let release = this.snapPos(e.x, e.y);
    if (!release) release = this.snapPos(pen.lastValid.x, pen.lastValid.y);
    if (!release) return [];
    const raw = resolvePenStroke(pen.start, pen.samples, pen.dir, { beat: release.beat, lane: release.lane });
    const stroke = raw ? finalizePenStrokeCommit(pen.start, raw, w.beatDisplay) : null;
    if (!stroke) return [];
    const samples = stroke.middles.map((s) => ({ beat: s.beat, lane: s.lane, hidden: true as const }));
    const notes = placeSpanWithCombination(w.notes, stroke.from, stroke.to, samples, null);
    const ops: GestureOp[] = [{ t: 'setNotes', notes }];
    if (w.curveDraft) ops.push({ t: 'setCurveBuffer', draft: null });
    if (w.slideBuffer) ops.push({ t: 'setSlideBuffer', point: null });
    return ops;
  }

  private commitDrag(phase: DragPhase, e: GestureEndInput): GestureOp[] {
    const w = this.requireWorld();
    const altKey = e.altKey ?? phase.altHeld;
    const d = this.dragDelta(e.x, e.y, phase.anchor, altKey);
    if (!d || !hasDragMovement(d)) {
      // issue 277 Q1/Q3：拖回原位 / 零净变形 = 与 Esc 取消同效（不提交、不改选区、不压栈）
      return [];
    }
    const r = this.evalDragMove(w, phase, d);
    // 碰撞 / 放不进合法区 → 回弹；`notes` 引用全等 = 无净改动 → 不发空 setNotes
    // （保护 ChartEditingState 的 fidelity.pristine，issue 277 Q4/Q5）
    if (!r.ok || r.notes === w.notes) return [];
    return [
      { t: 'setNotes', notes: r.notes },
      { t: 'setSelection', items: r.items },
    ];
  }

  /**
   * issue 277：拖拽落点统一入口（幽灵预览与松手提交同源 = 所见即所得）。
   * 非捏形（离散网格移动）在单次拖拽会话内缓存最近一次产物，同格高频 mousemove 与
   * 紧随其后的 mouseup 直接 O(1) 复用；捏形每帧都要按光标重算，不进缓存。
   */
  private evalDragMove(w: GestureWorld, phase: DragPhase, d: DragDelta): DragMoveResult {
    const drag = phase.anchor;
    const isPinch = drag.items.length === 1 && drag.items[0]!.kind === 'slideRegion';
    if (isPinch) return planDragMove(w.notes, drag.items, d, this.dragMoveBounds(w));
    const c = phase.cache;
    if (c && c.notes === w.notes && c.dBeat === d.dBeat && c.dLane === d.dLane
      && c.chartEndBeat === w.chartEndBeat && c.beatDisplay === w.beatDisplay
      && c.geometry === w.geometry && c.stretchCurveOnNodeDrag === w.stretchCurveOnNodeDrag) {
      return c.result;
    }
    const result = planDragMove(w.notes, drag.items, d, this.dragMoveBounds(w));
    phase.cache = {
      notes: w.notes,
      dBeat: d.dBeat,
      dLane: d.dLane,
      chartEndBeat: w.chartEndBeat,
      beatDisplay: w.beatDisplay,
      geometry: w.geometry,
      stretchCurveOnNodeDrag: w.stretchCurveOnNodeDrag,
      result,
    };
    return result;
  }

  private commitBox(box: SelectionBox): GestureOp[] {
    const w = this.requireWorld();
    const boxDeps = {
      geometry: w.geometry,
      viewport: w.viewport,
      beatDisplay: w.beatDisplay,
      notes: w.notes,
    };
    const items = computeItemsInBox(box, boxDeps);
    if (resolveBoxPlan(w.armedTool) === 'select') {
      return [{ t: 'setSelection', items }];
    }
    const bpmInBox = w.armedTool === 'delete' ? computeBpmLinesInBox(box, boxDeps) : [];
    return boxSelectOps(
      w.armedTool as MatrixTool, w.notes, items, bpmInBox, w.curveConfig, w.beatDisplay, this.mirrorContext(w),
      w.stretchCurveOnNodeDrag,
    );
  }

  /** issue 270：镜像上下文（注入现成 geometry.isBeforeOrigin，禁止在翻转函数里新建 BpmTimeline） */
  private mirrorContext(w: GestureWorld): MirrorContext {
    return {
      mode: w.mirrorMode ?? 'horizontal',
      isBeforeOrigin: (beat) => w.geometry.isBeforeOrigin(beat),
    };
  }

  private clickAt(cx: number, cy: number, e: GestureEndInput): GestureOp[] {
    const w = this.requireWorld();
    const gutterHit = w.hitBpmGutter(cx, cy);
    const expansion = nextBpmGutterAction(gutterHit);
    const plan = resolveClickPlan({
      cx, cy, armedTool: w.armedTool,
      shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey,
      deps: this.hitDeps(),
      notes: w.notes,
      snap: this.snapPos(cx, cy),
      bpmGutterHit: gutterHit,
      onMarker: w.hitPlaybackMarker(cx, cy),
    });
    const ops: GestureOp[] = [];
    if (expansion.expandedKey !== w.expandedBpmGroupKey) {
      ops.push({ t: 'setBpmExpansion', key: expansion.expandedKey });
    }
    if (plan.kind === 'expandBpmSummary' || plan.kind === 'keepBpmExpansion') {
      return ops;
    }
    if (plan.kind === 'editBpm') {
      ops.push({ t: 'openBpmEditor', beat: plan.beat, value: plan.value });
      return ops;
    }
    if (plan.kind === 'ignoreMarker') {
      return ops;
    }
    if (plan.kind === 'selectItem') {
      return [
        ...ops,
        { t: 'setSelection', items: pointerClickSelection(w.selectedItems, findItemAt(cx, cy, this.hitDeps()), plan.additive, plan.ctrl) },
      ];
    }
    return [
      ...ops,
      ...clickOps({
        tool: w.armedTool as MatrixTool,
        notes: w.notes,
        hit: plan.hit,
        pos: plan.pos,
        bpmGroupIndexes: plan.bpmGroupIndexes,
        slideBuffer: w.slideBuffer,
        lastBpm: w.lastBpm,
        clipboard: w.clipboard,
        pastePattern: w.pastePattern,
        chartEndBeat: w.chartEndBeat,
        chartLengthSeconds: w.chartEndBeat === w.geometry.chartEndBeat ? w.geometry.chartLengthSeconds : undefined,
        beatDisplay: w.beatDisplay,
        selectedItems: w.selectedItems,
        curveDraft: w.curveDraft,
        curveConfig: w.curveConfig,
        mirror: this.mirrorContext(w),
        stretchCurveOnNodeDrag: w.stretchCurveOnNodeDrag,
      }),
    ];
  }

  private dragDelta(mx: number, my: number, drag: DragAnchor | null, altKey: boolean): DragDelta | null {
    if (!drag) return null;
    const w = this.requireWorld();
    // issue 277：只取层内连续拍位 + 离散轨号（三者对任意画布坐标连续有定义），
    // 不再经放置闸门 `snapChartPos`——它在 `pos < 0` / 越过 END 时返回 null，
    // 会切断拖拽全周期连续计算并逼出旧的 `dragFrozen` 补丁。
    const rawCurBeat = w.geometry.layerBeatFromCanvas(my, w.viewport, drag.layerSegment);
    const rawCurLane = w.geometry.continuousLaneFromCanvas(mx, w.viewport);
    const curLane = w.geometry.laneFromCanvas(mx, w.viewport);
    const pressLane = drag.rawPressLane ?? drag.pressLane;
    const isRegion = drag.items.length === 1 && drag.items[0]!.kind === 'slideRegion';
    const defaultMode = w.pinchMode ?? 'smooth';
    const pinchMode: PinchMode = altKey
      ? (defaultMode === 'smooth' ? 'triangle' : 'smooth')
      : defaultMode;

    return {
      dBeat: dragDeltaBeat({
        anchorBeat: drag.anchorBeat,
        rawPressBeat: drag.rawPressBeat,
        rawCurBeat,
        beatDisplay: w.beatDisplay,
      }),
      dLane: curLane - drag.pressLane,
      grabBeat: drag.rawPressBeat,
      ...(isRegion ? {
        pinchMode,
        pinchCursor: {
          pressBeat: drag.rawPressBeat,
          pressLane,
          curBeat: rawCurBeat,
          curLane: rawCurLane,
        },
        exactDLane: rawCurLane - pressLane,
      } : {}),
    };
  }

  private snapPos(cx: number, cy: number, allowOutsideLane = false) {
    const w = this.requireWorld();
    return snapChartPos(
      { geometry: w.geometry, viewport: w.viewport, beatDisplay: w.beatDisplay },
      w.chartEndBeat, cx, cy, allowOutsideLane,
    );
  }

  private hitDeps(): HitTestDeps {
    const w = this.requireWorld();
    return {
      geometry: w.geometry,
      viewport: w.viewport,
      beatDisplay: w.beatDisplay,
      notes: w.notes,
      noteSize: w.noteSize,
    };
  }

  private insideSurface(x: number, y: number): boolean {
    const w = this.requireWorld();
    return x >= 0 && y >= 0 && x < w.surface.w && y < w.surface.h;
  }

  private activatePenVisual(): void {
    if (this.snap.penActive) return;
    this.host.setCursor(PEN_CURSOR);
    this.patchSnap({ penActive: true, cursorStyle: PEN_CURSOR });
  }

  private patchSnap(partial: Partial<GestureSnapshot>): void {
    // issue 277：幂等短路——所有键均未变化时不克隆快照、不通知订阅者（避免同格拖拽每帧重渲染）
    let changed = false;
    for (const k of Object.keys(partial) as (keyof GestureSnapshot)[]) {
      if (!Object.is(this.snap[k], partial[k])) { changed = true; break; }
    }
    if (!changed) return;
    this.snap = { ...this.snap, ...partial };
    for (const l of this.listeners) l(this.snap);
  }

  private result(ops: GestureOp[] = []): GestureResult {
    return { ops, preview: this.snap };
  }

  private requireWorld(): GestureWorld {
    if (!this.world) throw new Error('GestureSession.bindWorld() 必须在 begin/move/end 之前调用');
    return this.world;
  }
}
