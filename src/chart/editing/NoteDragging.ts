// ADR-0008 §6：指针态拖拽移动已放置音符（纯模块，可单测）。
// 语义：吸附落点 = beat 栅格 × lane 整格（换算在画布侧完成）；整体位移 = 单一 delta；
// 非法落点（越界/不可裁决的碰撞/不支持）→ ok=false，画布据此隐藏幽灵并回弹。
// 落点碰撞不一律回弹，按 ADR-0001 既有规则裁决（§6 四轮修订）：滑条端点↔滑条端点 = §3 接合；
// 键音符↔键音符 = §1.1 替换；滑条端点→键音符 = 覆盖删除（removeOverlappedNotes 同语义）。
// 无就地变异：受影响音符构造新对象，其余复用原引用（ADR-0001 §4 结构共享）。
import type { ChartNote, SelectionItem, SlideNote, LongNote, ConnectionNote } from '../types';
import { quantizeBeat } from '../geometry/ChartGeometry';
import { mergeChainWithSlides } from './SlideCombination';
import { applyPlacement, cleanReplacePosition, keyToolIdOf } from './NoteReplacementRules';
import { slideSpans, displayConnections } from './SlideSegments';
import { isCanvasHiddenConn } from './NoteEditing';
import { bakeSpanPoints, bendSpan, effectiveSpanParams, smoothBendSpan, followSpanCurves, remapFreeSpanHidden, remapVisibleIndex, type SmoothPinchCursor } from './SpanCurve';
import type { CurvePrecision } from './Easing';

/**
 * 拖拽的拍位移（issue 61）：**量化对象 = 被拖对象的落点**，不是光标。
 *
 * 旧实现在画布侧算 `dBeat = snap(cursor_now) − snap(cursor_press)` 再把这个"光标吸附拍位差"
 * 加到音符自己的拍位上。音符落在非当前网格（1/8 吸附放的，之后切到 1/4）时，
 * `snap(按下点) − 音符真实拍位` 这个相位偏移被永久带进落点 → 每次位移确实是 1/4 的整数倍，
 * 但只能在 1/8 的相位线上走，永远踩不到当前网格线。
 *
 * 新算法：先把抓取偏移（按下时光标相对对象中心的偏移，保住"按住哪儿拖哪儿"的手感）从当前
 * 光标拍位里减掉，再量化到当前网格 → 落点恒在网格上；对象已在网格上时结果与旧算法完全一致。
 *
 * @param anchorBeat 被按住那件对象的**真实**拍位（`beat + subBeat/beatDisplay`）
 * @param rawPressBeat 按下时光标的**未量化**拍位
 * @param rawCurBeat 当前光标的**未量化**拍位
 */
export function dragDeltaBeat(input: {
  anchorBeat: number;
  rawPressBeat: number;
  rawCurBeat: number;
  beatDisplay: number;
}): number {
  const grab = input.rawPressBeat - input.anchorBeat;
  const target = quantizeBeat(input.rawCurBeat - grab, input.beatDisplay);
  return target - input.anchorBeat;
}

/**
 * 该对象在虚拟时间轴上的**真实拍位**（含 subBeat 折算，口径与 `ChartGeometry.noteVirtualY` 一致）。
 * 拖拽锚点用它：按住哪件对象，就以哪件对象的拍位为量化基准（issue 61）。
 * BPM/System 不可拖 → null。
 */
export function itemTrueBeat(notes: readonly ChartNote[], item: SelectionItem, beatDisplay: number): number | null {
  const n = notes[item.noteIndex];
  if (!n) return null;
  const bd = beatDisplay > 0 ? beatDisplay : 1;
  if (item.kind === 'slideNode') {
    if (n.type !== 'Slide' && n.type !== 'Long') return null;
    const conn = (n as SlideNote).connections[item.connIndex];
    return conn ? conn.beat + (conn.subBeat && conn.subBeat > 0 ? conn.subBeat / bd : 0) : null;
  }
  if (item.kind === 'slideRegion') {
    // issue 09 S3 / issue 108 / issue 203：区域可拖 = 捏形（圆滑/三角两形态）；锚拍取段起点（只改 lane 形态，beat 分量不改变点拍位）
    if (n.type !== 'Slide' && n.type !== 'Long') return null;
    const conn = (n as SlideNote).connections[item.connIndex];
    return conn ? conn.beat + (conn.subBeat && conn.subBeat > 0 ? conn.subBeat / bd : 0) : null;
  }
  if (n.type === 'Single' || n.type === 'LDirectional' || n.type === 'RDirectional') {
    return n.beat + (n.subBeat && n.subBeat > 0 ? n.subBeat / bd : 0);
  }
  if (n.type === 'Slide' || n.type === 'Long') {
    const first = (n as SlideNote).connections[0];
    return first ? first.beat + (first.subBeat && first.subBeat > 0 ? first.subBeat / bd : 0) : null;
  }
  return null; // BPM / System
}

export interface DragDelta {
  /** 拍位移（已是栅格整数倍） */
  dBeat: number;
  /** 轨道位移（整数） */
  dLane: number;
  /**
   * 按下时光标的**未量化**拍位（issue 108：拖带捏形的**抓取点**，按下即锁定）。
   * 只被"拖段（slideRegion）"消费；缺省 = 段中点（旧拉弓行为）。
   */
  grabBeat?: number;
  /**
   * issue 203：捏形模式（支持 pinch 与 pinchMode 别名）。
   * 'smooth' = 默认圆滑捏形（对标 Windows 画图曲线）
   * 'triangle' = Alt+拖 三角捏形
   * 缺省时：若提供了 pinchCursor 则为 'smooth'，否则保持兼容走 'triangle'。
   */
  pinchMode?: 'smooth' | 'triangle';
  pinch?: 'smooth' | 'triangle';
  /**
   * issue 203：圆滑捏形所需的光标位置（未量化拍位 + 连续 lane）。
   */
  pinchCursor?: SmoothPinchCursor;
  /**
   * issue 203：连续 lane 位移（用于 Alt 三角捏形，小数 dLane）。
   */
  exactDLane?: number;
}

export interface DragMoveResult {
  ok: boolean;
  /** ok=true 时的新谱面；ok=false 时为原数组引用 */
  notes: ChartNote[];
  /** ok=true 时拖拽集合在新数组中的等价条目（下标可能因覆盖/接合而变，已重映射） */
  items: SelectionItem[];
  /** 幽灵预览要绘制的音符（下标已随覆盖/接合变动，不能由新旧数组逐位比对得出） */
  ghost?: ChartNote[];
  reason?: 'out-of-bounds' | 'collision' | 'unsupported';
}

const isKey = (n: ChartNote) => n.type === 'Single' || n.type === 'LDirectional' || n.type === 'RDirectional';

// keyToolIdOf 已迁至 NoteReplacementRules（issue 130：拖拽与粘贴共用同一份「音符 → 工具 id」映射）
const isSlideish = (n: ChartNote): n is SlideNote | LongNote => n.type === 'Slide' || n.type === 'Long';

const TOTAL_LANES = 7; // 与 NoteEditing.TOTAL_LANES 一致（此处内联避免引动历史模块）
const EPS = 1e-6;
/** 归零吸附容差（仅抹平非 2 幂 beatDisplay 夹取回拉时的 ±2.2e-16 二进制残差） */
const ZERO_SNAP_EPS = 1e-10;
/** 存量越界步进探测上限（超过时按粗步+边界种子探测并二分收口，避免 beatDisplay=192 单帧卡死） */
const MAX_LINEAR_SCAN_STEPS = 2048;

function minMaxBeat(values: readonly number[]): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of values) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return [lo, hi];
}

interface OutOfBoundsStepSearch {
  totalSteps: number;
  dir: number;
  step: number;
  dBeat: number;
  beatRange: [number, number];
  startBeat: number;
  chartEndBeat: number;
  cand: (m: number) => number;
  fitsAt: (db: number) => boolean;
}

/**
 * 在 `[0, totalSteps]` 内寻找最小合法回退步 `m`（`fitsAt(cand(m))`）。
 * 步数小时精确逐格扫；步数超大时用粗步 + `[startBeat, chartEndBeat]` 边界种子探测再二分收口。
 */
function findFirstValidStep(q: OutOfBoundsStepSearch): number {
  const { totalSteps, dir, step, dBeat, beatRange: [bMin, bMax], startBeat, chartEndBeat, cand, fitsAt } = q;
  if (totalSteps <= MAX_LINEAR_SCAN_STEPS) {
    for (let m = 0; m <= totalSteps; m++) {
      if (fitsAt(cand(m))) return m;
    }
    return -1;
  }
  const stride = Math.ceil(totalSteps / MAX_LINEAR_SCAN_STEPS);
  const seedSet = new Set<number>();
  for (const edge of [startBeat, chartEndBeat]) {
    for (const anchor of [bMin, bMax]) {
      const mRaw = (dBeat - (edge - anchor)) / (dir * step);
      if (!Number.isFinite(mRaw)) continue;
      for (const m of [Math.floor(mRaw), Math.ceil(mRaw)]) {
        if (m >= 0 && m <= totalSteps) seedSet.add(m);
      }
    }
  }
  const seeds = [...seedSet].sort((a, b) => a - b);
  let si = 0;
  let coarse = 0;
  let prevM = -1;
  let hitCoarse = -1;
  while (coarse <= totalSteps || si < seeds.length) {
    let m: number;
    if (si < seeds.length && (coarse > totalSteps || seeds[si]! <= coarse)) {
      m = seeds[si++]!;
      if (m === coarse) coarse += stride;
    } else {
      m = coarse;
      coarse += stride;
    }
    if (m <= prevM) continue;
    if (fitsAt(cand(m))) {
      hitCoarse = m;
      break;
    }
    prevM = m;
  }
  if (hitCoarse < 0) return -1;
  let lo = Math.max(0, prevM + 1);
  let hi = hitCoarse;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fitsAt(cand(mid))) hi = mid;
    else lo = mid + 1;
  }
  return hi;
}


const posKey = (beat: number, subBeat: number, lane: number) => `${beat}|${subBeat}|${lane}`;
/**
 * 真实拍位：subBeat 的单位是 **1/beatDisplay**（与 ChartGeometry.noteVirtualY、
 * hitTest 索引同口径），不能当作拍的小数部分直接相加。
 */
const sumBeat = (beat: number, subBeat: number, beatDisplay: number) =>
  beat + (subBeat > 0 ? subBeat / beatDisplay : 0);

/**
 * 刚体平移某段内部未在 `alreadyMoved` 中的 hidden 采样点（用于整条框选或同段双端一起平移时保形）。
 */
function translateSpanHidden(
  conns: ConnectionNote[],
  sp: { start: number; end: number },
  dBeat: number,
  dLane: number,
  alreadyMoved: ReadonlySet<number>,
): ConnectionNote[] {
  let out = conns;
  for (let ci = sp.start + 1; ci < sp.end; ci++) {
    const c = out[ci]!;
    if (!isCanvasHiddenConn(c) || alreadyMoved.has(ci)) continue;
    if (out === conns) out = conns.map((x) => ({ ...x }));
    out[ci] = { ...c, beat: c.beat + dBeat, lane: c.lane + dLane };
  }
  return out;
}

/** 工作数组元素：note + 其在入参 notes 中的原下标（覆盖/接合会增删元素，靠它重映射选区） */
interface Tagged { note: ChartNote; orig: number }

/**
 * 拖拽落点判定 + 构造（纯函数）。
 * items = 画布侧过滤后的拖拽集合（可能含 kind:'note' 键型/整条滑条 与 kind:'slideNode'）。
 * 同一条滑条既有整条条目又有子结点条目 → 按整条处置（子结点条目忽略）。
 * 同一滑条多个子结点被分别拖动 → 各自位移后用最终邻居位置互校（防退化交叉）。
 * 落点碰撞裁决表（§6 四轮修订，规则全部复用 ADR-0001 既有实现）：
 * | 拖拽件 \ 落点既有 | 键音符            | 滑条端点         | 滑条中间结点 |
 * | 键音符            | §1.1 替换(目标消耗)| 回弹             | 回弹         |
 * | 滑条端点          | 覆盖删除(§6.3)     | §3 接合(异条)    | 回弹         |
 * | 滑条中间结点      | 回弹               | 回弹             | 回弹         |
 * 拖拽件之间互撞（含同一位置被两件认领）→ 回弹（组内不自覆盖、不互接合）。
 */
export function planDragMove(
  notes: ChartNote[],
  items: SelectionItem[],
  delta: DragDelta,
  /** chartEndBeat = 谱面末端；beatDisplay = 子拍细分（subBeat 的单位分母，用于真实拍位换算）；
   *  startBeat = 时间原点（首条 BPM，issue 63；缺省 0 = 旧口径：不允许拖到 beat 0 之前）；
   *  isBeatInBounds = 由调用方从 geometry 注入的时间/布局边界（负首 BPM 与倒流区需按时间判，优先于拍域）；
   *  bendPrecision = 拨弯普通段时的补采样密度（issue 09 S3，缺省 1/16）；
   *  stretchCurveOnNodeDrag = 拖动可见结点时跳过缓动/模板重烘焙，直接拉伸既有采样点并清除受影响段参数 */
  bounds: { chartEndBeat: number; beatDisplay: number; startBeat?: number; isBeatInBounds?: (beat: number) => boolean; bendPrecision?: CurvePrecision; stretchCurveOnNodeDrag?: boolean },
): DragMoveResult {
  const noChange: DragMoveResult = { ok: false, notes, items: [], reason: 'unsupported' };
  const fail = (reason: 'out-of-bounds' | 'collision' | 'unsupported'): DragMoveResult =>
    ({ ok: false, notes, items: [], reason });

  const isRegionDrag = items.length === 1 && items[0]!.kind === 'slideRegion';
  const hasRegionMovement = isRegionDrag && (
    (delta.pinchCursor && (delta.pinchCursor.curBeat !== delta.pinchCursor.pressBeat || delta.pinchCursor.curLane !== delta.pinchCursor.pressLane)) ||
    (delta.exactDLane !== undefined && delta.exactDLane !== 0)
  );

  if (delta.dBeat === 0 && delta.dLane === 0 && !hasRegionMovement) {
    return { ok: true, notes, items, ghost: undefined };
  }
  const beatDisplay = bounds.beatDisplay > 0 ? bounds.beatDisplay : 1;

  // issue 09 S3 / issue 108 / issue 203：单独拖一个滑条段 = 捏形
  // 默认（或 pinchMode === 'smooth' 且传了 pinchCursor）= 圆滑捏形（对标 Windows 画图曲线）
  // pinchMode === 'triangle'（或缺省 pinchCursor）= 三角捏形（Alt+拖；支持连续小数 exactDLane）
  if (items.length === 1 && items[0]!.kind === 'slideRegion') {
    const it = items[0]!;
    const n = notes[it.noteIndex];
    if (!n || !isSlideish(n)) return noChange;
    const mode = delta.pinch ?? delta.pinchMode ?? (delta.pinchCursor ? 'smooth' : 'triangle');
    const effectiveDLane = delta.exactDLane ?? delta.dLane;
    // issue 277 Q3=B：捏形零净变形 → 归一为"无位移"，不发空 setNotes、不残留幽灵
    if (mode === 'triangle' && effectiveDLane === 0) {
      return { ok: true, notes, items, ghost: undefined };
    }
    const bent = mode === 'smooth' && delta.pinchCursor
      ? smoothBendSpan(n as SlideNote | LongNote, it.connIndex, delta.pinchCursor, beatDisplay, bounds.bendPrecision ?? 16)
      : bendSpan(n as SlideNote | LongNote, it.connIndex, effectiveDLane, beatDisplay, bounds.bendPrecision ?? 16, delta.grabBeat);
    if (bent === (n as SlideNote | LongNote)) {
      return { ok: true, notes, items, ghost: undefined };
    }
    const newNotes = notes.map((x, i) => (i === it.noteIndex ? (bent as ChartNote) : x));
    return { ok: true, notes: newNotes, items: [it], ghost: [bent as ChartNote] };
  }

  // 归组：noteIndex → 拖拽方式（whole=整条移动；nodes=指定 conn 下标集合）
  type Plan = { kind: 'whole' } | { kind: 'nodes'; conns: Set<number> };
  const plans = new Map<number, Plan>();
  // 验收反馈 #4：拖端点触发重烘焙 → 可见结点下标平移；noteIndex → (原 conn 下标 → 新下标)
  const connIdxRemap = new Map<number, Map<number, number>>();
  let hasDraggable = false;
  for (const it of items) {
    const n = notes[it.noteIndex];
    if (!n) continue;
    if (it.kind === 'slideRegion') continue; // 区域不可单独拖（画布侧已过滤，防御）
    if (it.kind === 'note') {
      if (!isKey(n) && !isSlideish(n)) continue; // BPM/System 不支持
      plans.set(it.noteIndex, { kind: 'whole' });
      hasDraggable = true;
    } else {
      // slideNode
      if (!isSlideish(n)) continue;
      const existing = plans.get(it.noteIndex);
      if (existing?.kind === 'whole') continue; // 整条优先
      if (!existing) plans.set(it.noteIndex, { kind: 'nodes', conns: new Set([it.connIndex]) });
      else existing.conns.add(it.connIndex);
      hasDraggable = true;
    }
  }
  if (!hasDraggable) return noChange;

  const dragItems = items.filter(it => plans.has(it.noteIndex));

  /** 真拍位是否在合法时间区间内（`isBeatInBounds` 优先：负首条 BPM / 倒流区按时间判；否则闭区间拍域） */
  const trueBeatIn = (b: number): boolean => {
    if (bounds.isBeatInBounds) return bounds.isBeatInBounds(b);
    // issue 63：下界 = 时间原点（首条 BPM）；缺省 0 保持旧口径
    return b >= (bounds.startBeat ?? 0) - EPS && b <= bounds.chartEndBeat + EPS;
  };
  const inBeat = (beat: number, sub: number) => trueBeatIn(sumBeat(beat, sub, beatDisplay));

  // 整组 / 整条滑条与粘贴同口径：可见包围盒共用一个 dLane，贴墙刚体停下，不夹扁相对位置。
  // 只拖部分结点时包围盒 = 那些可见结点，允许单独改形。hidden 结点不进包围盒，随组平移可继续越界。
  const movedVisibleLanes = (n: ChartNote, plan: Plan): number[] => {
    if (isKey(n)) return [n.lane];
    if (!isSlideish(n)) return [];
    const idxs = plan.kind === 'whole' ? n.connections.map((_, ci) => ci) : [...plan.conns];
    return idxs
      .map(ci => n.connections[ci])
      .filter((c): c is ConnectionNote => !!c && !isCanvasHiddenConn(c))
      .map(c => c.lane);
  };
  let visMin = Infinity, visMax = -Infinity;
  for (const [i, plan] of plans) {
    for (const lane of movedVisibleLanes(notes[i]!, plan)) {
      if (lane < visMin) visMin = lane;
      if (lane > visMax) visMax = lane;
    }
  }
  // 可见包围盒放不进 0..6（宽 > 7 轨）时不能为了救一侧把另一侧顶出去 → 横向位移整组回弹。
  // 仍允许纯纵向拖（dLane=0）。能放进时才按粘贴公式把整组刚体滑进合法区。
  const cannotFit = visMin !== Infinity && visMax - visMin > TOTAL_LANES - 1 + EPS;
  if (cannotFit && delta.dLane !== 0) return fail('out-of-bounds');
  const dLane = visMin === Infinity || cannotFit
    ? delta.dLane
    : Math.max(-visMin, Math.min(TOTAL_LANES - 1 - visMax, delta.dLane));

  // ── 纵向刚体拍位夹取（issue 277 Q4=A2）：与横向 0..6 同构的时间边界 ─────────────────────
  // 受检成员 = 参与越界判据的可见成员（整条滑条走显示投影，首尾悬空 hidden 不参与，issue 271）。
  const checkedBeats: number[] = [];
  for (const [i, plan] of plans) {
    const n = notes[i]!;
    if (isKey(n)) {
      checkedBeats.push(sumBeat(n.beat, n.subBeat || 0, beatDisplay));
    } else if (isSlideish(n)) {
      const conns = (n as SlideNote | LongNote).connections;
      let idxs: number[];
      if (plan.kind === 'whole') {
        const proj = displayConnections(conns);
        // 全 hidden 退化滑条投影为空 → 回退原 connections（与下方越界判据同口径）
        idxs = proj.conns.length > 0 ? proj.src : conns.map((_, ci) => ci);
      } else {
        idxs = [...plan.conns];
      }
      for (const ci of idxs) {
        const c = conns[ci];
        if (c) checkedBeats.push(sumBeat(c.beat, c.subBeat || 0, beatDisplay));
      }
    }
  }
  const fitsAt = (db: number) => checkedBeats.every((b) => trueBeatIn(b + db));
  let dBeat = delta.dBeat;
  if (!fitsAt(dBeat)) {
    // 候选位移 = `delta.dBeat − sign·m·step`（m ≥ 1）或 0：落点相位恒等于 `anchorBeat` 的吸附相位，
    // 非整格 `chartEndBeat`（音频秒数折算）与 subBeat / off-grid 锚点都不会被吸到野生小数拍。
    const step = 1 / beatDisplay;
    const dir = Math.sign(delta.dBeat);
    if (dir === 0) return fail('out-of-bounds');
    const totalSteps = Math.floor(Math.abs(delta.dBeat) / step + 1e-9);
    const cand = (m: number) => delta.dBeat - dir * m * step;
    if (bounds.isBeatInBounds) {
      if (fitsAt(0)) {
        // 起点合法：二分最靠近 delta.dBeat 的合法网格步（合法域含 0，朝 0 回拉单调）；
        // 一个网格步内都放不进（合法域比一步还窄）→ 兜底 0（净零位移 = 归位）。
        let lo = 0;
        let hi = totalSteps;
        let hit = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (fitsAt(cand(mid))) { hit = mid; hi = mid - 1; } else { lo = mid + 1; }
        }
        dBeat = hit >= 0 ? cand(hit) : 0;
      } else {
        // 起点存量越界：仅当拖入合法区时夹到该侧边界，否则回弹（不凭空跳去其它合法区段）
        const hit = findFirstValidStep({
          totalSteps, dir, step, dBeat: delta.dBeat,
          beatRange: minMaxBeat(checkedBeats),
          startBeat: bounds.startBeat ?? 0,
          chartEndBeat: bounds.chartEndBeat,
          cand, fitsAt,
        });
        if (hit < 0) return fail('out-of-bounds');
        dBeat = cand(hit);
      }
    } else {
      // 闭区间 [startBeat ?? 0, chartEndBeat]：O(1) 求最近合法网格步
      const [bMin, bMax] = minMaxBeat(checkedBeats);
      const dMin = (bounds.startBeat ?? 0) - bMin;
      const dMax = bounds.chartEndBeat - bMax;
      if (dMin > dMax + EPS) return fail('out-of-bounds');
      if (dir > 0) {
        dBeat = cand(Math.max(0, Math.ceil((delta.dBeat - dMax) / step - 1e-9)));
        if (dBeat < -EPS) dBeat = 0;
      } else {
        dBeat = cand(Math.max(0, Math.ceil((dMin - delta.dBeat) / step - 1e-9)));
        if (dBeat > EPS) dBeat = 0;
      }
      if (dBeat < dMin - EPS || dBeat > dMax + EPS) return fail('out-of-bounds');
    }
  }
  // 非 2 幂 `beatDisplay`（3 / 6 / 12…）的步长在二进制里不可精确表示，夹取回拉会留下
  // `±2.2e-16` 级残差；吸附到 0 才能兑现「贴墙空拖松手零副作用」（不破 `pristine`）。
  if (Math.abs(dBeat) <= ZERO_SNAP_EPS) dBeat = 0;
  if (dBeat === 0 && dLane === 0) return { ok: true, notes, items, ghost: undefined };

  // ① 位移后的音符 + 越界 / 邻居序校验（无就地变异）
  // 顺带累积**落点窗口**（② 占位表的裁剪依据，见下方 ② 的正确性说明）：
  // 只在既有类型分支里加一行标记，不为此再开一遍全谱循环。
  let winLo = Infinity, winHi = -Infinity;
  const markWindow = (beat: number, sub: number) => {
    const b = sumBeat(beat, sub, beatDisplay);
    if (b < winLo) winLo = b;
    if (b > winHi) winHi = b;
  };
  const moved = new Map<number, ChartNote>();
  for (const [i, plan] of plans) {
    const n = notes[i];
    if (isKey(n)) {
      const beat = n.beat + dBeat;
      const lane = n.lane + dLane;
      markWindow(beat, n.subBeat || 0);
      if (!inBeat(beat, n.subBeat || 0)) return fail('out-of-bounds');
      moved.set(i, { ...n, beat, lane });
    } else if (isSlideish(n)) {
      const conns = n.connections.map((c, ci) => {
        if (!(plan.kind === 'whole' || plan.conns.has(ci))) return { ...c };
        const nextLane = c.lane + dLane;
        return { ...c, beat: c.beat + dBeat, lane: nextLane };
      });
      // issue 271：整条平移时，显示投影已掐掉的首尾悬空 hidden 只随组平移（可继续落在
      // 时间原点之前 / 谱面末端之外），不参与窗口累积与越界判据；可见段自身仍照常校验。
      // 全 hidden 退化滑条投影为空 → 回退原 connections（= 旧行为：全部结点照常校验）。
      const displayProj = plan.kind === 'whole' ? displayConnections(conns) : null;
      const keptConnIndices = displayProj && displayProj.conns.length > 0 ? new Set(displayProj.src) : null;
      // 保留结点仍是"仅受动结点"的超集；被掐掉的悬空 hidden 不再拉宽窗口
      // （③ 落点裁决仍遍历它们，但窗口外的坐标不会命中占位表）。
      for (const c of (keptConnIndices ? displayProj!.conns : conns)) markWindow(c.beat, c.subBeat || 0);
      const touched = plan.kind === 'whole' ? conns.map((_, ci) => ci) : [...plan.conns];
      for (const ci of touched) {
        if (keptConnIndices && !keptConnIndices.has(ci)) continue; // 被投影掐掉的悬空 hidden：不阻断 inBeat
        const c = conns[ci]!;
        if (!inBeat(c.beat, c.subBeat || 0)) return fail('out-of-bounds');
      }
      if (plan.kind === 'nodes') {
        const prevConns = (n as SlideNote | LongNote).connections;
        const movedVisible = [...plan.conns].filter(ci => !prevConns[ci]?.hidden);

        // issue 220：允许跨越邻居结点。检查可见结点是否发生拓扑颠倒（跨越）：
        const origVisIndices: number[] = [];
        for (let k = 0; k < prevConns.length; k++) {
          if (!isCanvasHiddenConn(prevConns[k]!)) origVisIndices.push(k);
        }

        let hasCrossing = false;
        for (let k = 0; k < origVisIndices.length - 1; k++) {
          const idxA = origVisIndices[k]!;
          const idxB = origVisIndices[k + 1]!;
          const beatA = sumBeat(conns[idxA]!.beat, conns[idxA]!.subBeat || 0, beatDisplay);
          const beatB = sumBeat(conns[idxB]!.beat, conns[idxB]!.subBeat || 0, beatDisplay);
          if (beatA > beatB + EPS) {
            hasCrossing = true;
            break;
          }
        }

        if (hasCrossing) {
          // issue 220 / 285（对齐 Bestdori）：结点发生跨越
          // 1. 既有曲线段先做几何相对拉伸；若某受动段跨越前恰巧因同拍/同轨归零为 0 hidden
          //    但仍保留有效 spanParams，则按新跨度补出采样点（对齐"一口气跨过邻居"的一致行为）。
          let conns2 = conns;
          const extraTagged: Array<{ conn: ConnectionNote; origIdx: number | null; order: number }> = [];
          if (movedVisible.length > 0) {
            const movedSet = new Set(movedVisible);
            const bySpan = bounds.stretchCurveOnNodeDrag ? {} : effectiveSpanParams(n as SlideNote | LongNote);
            slideSpans(prevConns).forEach((sp, ordinal) => {
              if (!movedSet.has(sp.start) && !movedSet.has(sp.end)) return;
              if (sp.end - sp.start > 1) {
                conns2 = remapFreeSpanHidden(conns2, prevConns, sp, beatDisplay);
                return;
              }
              const param = bySpan[ordinal];
              if (!param) return;
              const nFrom = conns2[sp.start]!;
              const nTo = conns2[sp.end]!;
              const nFromBeat = sumBeat(nFrom.beat, nFrom.subBeat || 0, beatDisplay);
              const nToBeat = sumBeat(nTo.beat, nTo.subBeat || 0, beatDisplay);
              const spanBeats = Math.abs(nToBeat - nFromBeat);
              if (!(spanBeats > EPS)) return;
              const baked = bakeSpanPoints(nFrom, nTo, 0, spanBeats, param);
              const stepRatio = (nToBeat - nFromBeat) / spanBeats;
              baked.forEach((pt, k) => {
                extraTagged.push({
                  conn: { ...pt, beat: nFromBeat + pt.beat * stepRatio },
                  origIdx: null,
                  order: sp.start + (k + 1) / (baked.length + 1),
                });
              });
            });
          }

          // 2. 全部结点（可见点 + hidden 采样点）完整保留，按 beat 升序统一稳定排序
          //    跨越的可见点自然穿插到对应拍位的采样点之间或两端（完全等同于 Bestdori 分支 1、2、3）
          const tagged: Array<{ conn: ConnectionNote; origIdx: number | null; order: number }> = [
            ...conns2.map((c, origIdx) => ({ conn: c, origIdx, order: origIdx })),
            ...extraTagged,
          ];
          tagged.sort((a, b) => {
            const beatA = sumBeat(a.conn.beat, a.conn.subBeat || 0, beatDisplay);
            const beatB = sumBeat(b.conn.beat, b.conn.subBeat || 0, beatDisplay);
            const diff = beatA - beatB;
            if (Math.abs(diff) > EPS) return diff;
            return a.order - b.order; // 稳定排序：同拍保持原相对数组顺序
          });

          const finalConns: ConnectionNote[] = tagged.map(t => t.conn);
          const map = new Map<number, number>();
          tagged.forEach((t, newIdx) => {
            if (t.origIdx !== null) map.set(t.origIdx, newIdx);
          });
          connIdxRemap.set(i, map);

          const m: SlideNote | LongNote = {
            ...(n as SlideNote | LongNote),
            connections: finalConns,
          };
          // 跨越后段结构被打乱重组，原按旧序数绑定的 spanParams 清空，转为自由点集段（Free Span），所有 hidden 点 100% 保留
          delete (m as { spanParams?: unknown }).spanParams;
          moved.set(i, m as ChartNote);
        } else {
          // 未发生可见跨越：
          // - 某段两可见端点同移（含框选整条滑条）：hidden 随刚体平移，不拉伸也不自由化（Q5）
          // - 仅单端移动：默认重烘焙参数段 + 拉伸自由段；开启 stretchCurveOnNodeDrag 时统一仿射拉伸并清除该段参数
          // （issue 273：分流与水平镜像共用 `SpanCurve.followSpanCurves`，不再各写一份）
          moved.set(i, { ...n, connections: conns });
          if (movedVisible.length > 0) {
            const follow = followSpanCurves(n as SlideNote | LongNote, conns, new Set(movedVisible), {
              beatDisplay,
              stretchCurveOnNodeDrag: bounds.stretchCurveOnNodeDrag,
              onBothEndsMoved: (cs, sp) => translateSpanHidden(cs, sp, dBeat, dLane, plan.conns),
            });
            const m: SlideNote | LongNote = { ...(moved.get(i) as SlideNote | LongNote), connections: follow.connections };
            if (follow.spanParams) m.spanParams = follow.spanParams;
            else delete (m as { spanParams?: unknown }).spanParams;
            moved.set(i, m as ChartNote);

            // 验收反馈 #4：重烘焙增删 hidden → 被拖可见结点的下标可能整体平移。
            if (m.connections !== conns) {
              const map = new Map<number, number>();
              for (const ci of plan.conns) map.set(ci, remapVisibleIndex(m.connections, conns, ci));
              connIdxRemap.set(i, map);
            }
          }
        }
      } else {
        // plan.kind === 'whole'：整条移动，平移保形
        moved.set(i, { ...n, connections: conns });
      }
    }
  }

  // ② 未动对象占位表（被拖走的位置让出；部分拖动的滑条，其未动结点仍占位）
  //
  // issue 70 候选 2（实测）：原实现为**全谱**每个对象建一个 posKey 字符串 + Map.set
  // （5000 音符 ≈ 1.25ms/次），而查询只发生在拖拽件的落点上（≤ 几十次键比较）。
  // 本函数被**每次 mousemove** 调用算拖拽幽灵，故这是「单次交互响应成本」的最大项。
  //
  // 优化：先按**落点窗口**做一次纯数值预筛，只为窗口内的对象建表。
  // 正确性：占位键 = `beat|subBeat|lane` **精确相等**才可能命中，故真实拍位落在窗口外的
  // 对象不可能与任何落点键相等 —— 跳过它们是保守超集裁剪，不漏不误判（EPS 只放宽不收紧）。
  // issue 224: occ 支持多重音符列表，确保同坐标既有重叠音符被完全清理
  const occ = new Map<string, Array<{ orig: number; isKey: boolean; endpoint: boolean }>>();
  const addToOcc = (key: string, entry: { orig: number; isKey: boolean; endpoint: boolean }) => {
    const list = occ.get(key);
    if (!list) occ.set(key, [entry]);
    else list.push(entry);
  };
  const inWindow = (beat: number, sub: number) => {
    const b = sumBeat(beat, sub, beatDisplay);
    return b >= winLo - EPS && b <= winHi + EPS;
  };
  notes.forEach((n, i) => {
    const plan = plans.get(i);
    if (isKey(n)) {
      if (plan) return; // 原位置让出
      if (!inWindow(n.beat, n.subBeat || 0)) return;
      addToOcc(posKey(n.beat, n.subBeat || 0, n.lane), { orig: i, isKey: true, endpoint: false });
    } else if (isSlideish(n)) {
      const last = n.connections.length - 1;
      // 整条都不在窗口内 → 一个键都不必建（先纯数值扫一遍，避免逐结点建键）
      let anyInWindow = false;
      for (const c of n.connections) {
        if (inWindow(c.beat, c.subBeat || 0)) { anyInWindow = true; break; }
      }
      if (!anyInWindow) return;
      n.connections.forEach((c, ci) => {
        if (plan && (plan.kind === 'whole' || plan.conns.has(ci))) return;
        // issue 77 #8：hidden 结点不占位 —— 它不可见/不可选中/不可 hover（issue 56 A6），
        // 拖任何音符到它所在位置都应被允许（它自己也照旧留在原 connections 里）。
        if (c.hidden) return;
        addToOcc(posKey(c.beat, c.subBeat || 0, c.lane), { orig: i, isKey: false, endpoint: ci === 0 || ci === last });
      });
    }
  });

  // ③ 落点裁决：可覆盖/可接合 → 记录；不可裁决 → 回弹
  // issue 224: claimed 记录 destKey -> origKey。若两件目标相同但初始坐标完全一致（预存重叠），豁免 collision 判定
  const claimed = new Map<string, string>();
  const covered = new Set<number>();   // 被覆盖消耗的音符（notes 原下标）
  const joins: number[] = [];          // 需要走 §3 接合的拖拽滑条（notes 原下标）
  const joinedBy = new Set<number>();  // 已被认领的接合目标（防两件抢同一条）
  // issue 224: 重叠音符落点或落点存在既有重叠音符/滑条时，执行完全替换与拆条
  const cleanReplaceCoords = new Map<string, { beat: number; lane: number; subBeat: number }>();

  // 预统计每个落点坐标上的拖拽项数量
  const incomingByDest = new Map<string, number>();
  for (const [i, plan] of plans) {
    const nn = moved.get(i)!;
    if (isKey(nn)) {
      const k = posKey(nn.beat, nn.subBeat || 0, nn.lane);
      incomingByDest.set(k, (incomingByDest.get(k) || 0) + 1);
    } else if (isSlideish(nn)) {
      const conns = (nn as SlideNote).connections;
      const remap = connIdxRemap.get(i);
      const touched = plan.kind === 'whole'
        ? conns.map((_, ci) => ci)
        : [...plan.conns].map(ci => remap?.get(ci) ?? ci);
      for (const ci of touched) {
        const c = conns[ci];
        if (c) {
          const k = posKey(c.beat, c.subBeat || 0, c.lane);
          incomingByDest.set(k, (incomingByDest.get(k) || 0) + 1);
        }
      }
    }
  }

  // issue 76：键音符拖到滑条结点 → 交回**放置**规则（ADR-0001 §1.2）。
  // 放置规则会把拖拽件本身消耗掉（技能键/滑键加标记、方向键拆条），故与"移动"是两条不同产物路径。
  // key = 被消耗的拖拽件下标；value = 落点 + 工具 id + 目标滑条下标（同一条滑条只许一次，防规则交叠）。
  // src：被拖的键音符本体（issue 130 移动口径）—— 走放置规则时由它提供 length / flick / skill；
  // 工具 id 不再另存一份，一律由 `keyToolIdOf(src)` 现算（与粘贴路径同一份映射）。
  const placements = new Map<number, { beat: number; lane: number; subBeat: number; targetNote: number; src: ChartNote }>();
  for (const [i, plan] of plans) {
    const nn = moved.get(i)!;
    if (isKey(nn)) {
      const origN = notes[i] as { beat: number; lane: number; subBeat?: number };
      const origK = posKey(origN.beat, origN.subBeat || 0, origN.lane);
      const k = posKey(nn.beat, nn.subBeat || 0, nn.lane);
      const prevOrig = claimed.get(k);
      if (prevOrig !== undefined && prevOrig !== origK) return fail('collision');
      claimed.set(k, origK);

      const targets = occ.get(k);
      if (!targets || targets.length === 0) continue;

      const isOverlapAtDest = (incomingByDest.get(k) || 0) > 1 || targets.length > 1;
      if (isOverlapAtDest) {
        cleanReplaceCoords.set(k, { beat: nn.beat, lane: nn.lane, subBeat: nn.subBeat || 0 });
        for (const t of targets) {
          if (t.isKey) covered.add(t.orig);
        }
        continue;
      }

      if (targets.every(t => t.isKey)) {
        for (const t of targets) covered.add(t.orig);
        continue; // §1.1 替换：目标被拖拽件取代（完全替换既有位置上的所有键音符）
      }
      const slideTarget = targets.find(t => !t.isKey);
      if (!slideTarget) continue;
      // issue 76：键音符 → 滑条结点**不再一律回弹**，改由放置规则裁决（与放置同源）：
      //   skill → 首/尾端点加 skill；flick → 尾端点加 flick；方向键 → 起/中/止结点拆条。
      //   放置规则判定为"忽略"的（单键→任意结点、滑键→非尾端点等）→ 仍回弹。
      //   仅**单件**拖拽走这条路径：组内多件同时落滑条会叠多条规则，保持回弹。
      // 同一条滑条上已有另一件要走放置规则 → 回弹（两条规则会互相改变对方的目标，先不支持）
      for (const p of placements.values()) {
        if (p.targetNote === slideTarget.orig) return fail('collision');
      }
      // 可行性交给应用阶段的 applyPlacement（ADR-0001「忽略」→ collision）；此处只报意图
      placements.set(i, {
        beat: nn.beat, lane: nn.lane, subBeat: nn.subBeat || 0,
        targetNote: slideTarget.orig, src: nn,
      });
      continue;
    }
    const conns = (nn as SlideNote).connections;
    const last = conns.length - 1;
    const remap = connIdxRemap.get(i);
    const origConns = (notes[i] as SlideNote).connections;
    const touched = plan.kind === 'whole'
      ? conns.map((_, ci) => ci)
      : [...plan.conns].map(ci => remap?.get(ci) ?? ci); // 验收反馈 #4：重烘焙后按新下标取被拖结点
    for (const ci of touched) {
      const c = conns[ci];
      let origCi = ci;
      if (remap) {
        for (const [o, n] of remap) {
          if (n === ci) { origCi = o; break; }
        }
      }
      const origC = origConns[origCi] ?? origConns[ci] ?? c;
      const origK = posKey(origC.beat, origC.subBeat || 0, origC.lane);
      const k = posKey(c.beat, c.subBeat || 0, c.lane);
      const prevOrig = claimed.get(k);
      if (prevOrig !== undefined && prevOrig !== origK) return fail('collision');
      claimed.set(k, origK);

      const targets = occ.get(k);
      if (!targets || targets.length === 0) continue;

      const isOverlapAtDest = (incomingByDest.get(k) || 0) > 1 || targets.length > 1;
      if (isOverlapAtDest) {
        cleanReplaceCoords.set(k, { beat: c.beat, lane: c.lane, subBeat: c.subBeat || 0 });
        for (const t of targets) {
          if (t.isKey) covered.add(t.orig);
        }
        continue;
      }

      if (targets.every(t => t.isKey)) {
        if (ci !== 0 && ci !== last) return fail('collision'); // 仅端点覆盖键音符（§6.3 同语义）
        for (const t of targets) covered.add(t.orig);
        continue;
      }
      const slideTarget = targets.find(t => !t.isKey);
      if (slideTarget && slideTarget.endpoint && (ci === 0 || ci === last) && slideTarget.orig !== i && !joinedBy.has(slideTarget.orig)) {
        joinedBy.add(slideTarget.orig);
        joins.push(i);
        continue;
      }
      return fail('collision');
    }
  }

  // ④ 应用：覆盖消耗 → 端点接合（级联）→ 重映射选区 / 幽灵
  // issue 224: 若触发了完全替换（重叠音符落点或落点存在既有多重音符/滑条），走 Clean Slate 路径
  if (cleanReplaceCoords.size > 0) {
    if (placements.size > 0 || joins.length > 0) return fail('collision');
    const unmovedNotes: ChartNote[] = [];
    notes.forEach((n, i) => {
      if (!plans.has(i) && !covered.has(i)) unmovedNotes.push(n);
    });
    for (const coord of cleanReplaceCoords.values()) {
      cleanReplacePosition(unmovedNotes, coord.beat, coord.lane, coord.subBeat);
    }
    const movedEntries: Array<{ orig: number; note: ChartNote }> = [];
    for (const i of plans.keys()) {
      movedEntries.push({ orig: i, note: moved.get(i)! });
    }
    const newNotes: ChartNote[] = [...unmovedNotes, ...movedEntries.map(m => m.note)];
    const idxOf = new Map<number, number>();
    movedEntries.forEach((m, k) => idxOf.set(m.orig, unmovedNotes.length + k));
    const newItems = dragItems.map(it => {
      const re = connIdxRemap.get(it.noteIndex);
      return {
        ...it,
        noteIndex: idxOf.get(it.noteIndex) ?? it.noteIndex,
        ...(re && 'connIndex' in it && re.has(it.connIndex) ? { connIndex: re.get(it.connIndex)! } : {}),
      } as SelectionItem;
    });
    const ghost = [...new Set(newItems.map(it => it.noteIndex))].map(k => newNotes[k]);
    return { ok: true, notes: newNotes, items: newItems, ghost };
  }

  // issue 76：走放置规则的那条路径 —— 被放置规则吃掉的拖拽件**不落子**（从产物里移除），
  // 其余成员照常移动；幽灵仍画全部拖拽件的落点形态（覆盖/扣入也要有幽灵）。
  if (placements.size > 0) {
    // 放置规则与 §3 端点接合叠加的产物未定义 → 直接回弹（两者同时发生极罕见）
    if (joins.length > 0) return fail('collision');
    let arr: ChartNote[] = [];
    notes.forEach((n, i) => {
      if (placements.has(i)) return; // 被放置规则消耗
      if (covered.has(i)) return;    // 被覆盖消耗（§1.1）
      arr.push(moved.get(i) || n);
    });
    for (const p of placements.values()) {
      const r = applyPlacement(arr, {
        beat: p.beat, lane: p.lane, subBeat: p.subBeat,
        tool: keyToolIdOf(p.src), source: p.src,
      });
      if (!r.shouldReplace) return fail('collision');
      arr = r.newNotes;
    }
    const ghost = [...plans.keys()].map(i => moved.get(i)).filter((n): n is ChartNote => !!n);
    return { ok: true, notes: arr, items: [], ghost };
  }
  let work: Tagged[] = notes.map((n, i) => ({ note: moved.get(i) || n, orig: i }));
  if (covered.size > 0) work = work.filter(w => !covered.has(w.orig));
  for (const orig of joins) {
    const pos = work.findIndex(w => w.orig === orig);
    if (pos < 0) continue;
    const chain = (work[pos].note as SlideNote).connections.map(c => ({ ...c }));
    // 排除自身：链端点与自身端点天然相等，不排除会自合并
    const merged = mergeChainWithSlides(work.map(w => w.note), chain, [pos]);
    if (merged.consumed.length === 0) continue;
    const type: 'Slide' | 'Long' = 'Slide';
    const consumedSet = new Set(merged.consumed);
    const out: Tagged[] = [];
    work.forEach((w, k) => {
      // 合并结果写回被拖滑条所在位置；其余被消耗滑条移除
      if (k === pos) {
        out.push({ note: { type, connections: merged.connections } as ChartNote, orig });
        return;
      }
      if (consumedSet.has(k)) return;
      out.push(w);
    });
    work = out;
  }

  const newNotes = work.map(w => w.note);
  const idxOf = new Map<number, number>();
  work.forEach((w, k) => idxOf.set(w.orig, k));
  const newItems = dragItems.map(it => {
    const re = connIdxRemap.get(it.noteIndex);
    return {
      ...it,
      noteIndex: idxOf.get(it.noteIndex) ?? it.noteIndex,
      ...(re && 'connIndex' in it && re.has(it.connIndex) ? { connIndex: re.get(it.connIndex)! } : {}),
    } as SelectionItem;
  });
  const ghost = [...new Set(newItems.map(it => it.noteIndex))].map(k => newNotes[k]);
  return { ok: true, notes: newNotes, items: newItems, ghost };
}

/**
 * 拖拽集合是否可作为拖拽起点（画布按下时判定，避免无意义拖拽）：
 * 过滤后存在可拖条目 = true。
 */
export function draggableFromItems(notes: readonly ChartNote[], items: readonly SelectionItem[]): SelectionItem[] {
  return items.filter(it => {
    const n = notes[it.noteIndex];
    if (!n) return false;
    if (it.kind === 'note') return isKey(n) || isSlideish(n);
    if (it.kind === 'slideNode') return isSlideish(n);
    // issue 09 S3（ADR-0009 §4；issue 108 拉弓 → 捏形）：slideRegion 可拖 = 捏形（planDragMove 的 bend 分支处置）
    if (it.kind === 'slideRegion') return isSlideish(n);
    return false;
  });
}
