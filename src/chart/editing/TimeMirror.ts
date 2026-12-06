// issue 270 / ADR-0026：镜像工具的**上下翻转 = 时间轴镜像**（作者轴 beat 域反射）——纯函数，零 UI 依赖。
//
// 语义速览：
// - 轴 = 实际参与集合（actionable）可见音符真实拍的 bbox 中点；每个结点 `b' = min + max - b`，lane 不变；
// - 作用对象 = 全部时间 >= 0 的点音符 + 完整覆盖且未跨时间原点的 Slide/Long；部分滑条与跨原点残缺滑条
//   保留在选区但不参与（excluded）；
// - 整对象级：connections 数组反转 + 全部结点（含 hidden）反射，绝不裁剪 hidden；
// - 段参数：缓动型时间反转、模板按 13 款无损变换 / 5 款非对称退自由段（见 ShapeTemplates）；
// - 空操作（无变化 / 单点 / 退化滑条 / 自对称滑条 / < 0 拒绝）不发 setNotes（由动作层据 changed 判定）；
// - 结果统一写 decimal beat、省略 subBeat；只消 < 1e-12 的浮点尾噪，严禁 toFixed 截断三连音。
import type {
  ChartNote, ConnectionNote, LDirectionalNote, LongNote, RDirectionalNote, SelectionItem, SingleNote,
  SlideNote, SlideSpanParams, SpanParam,
} from '../types';
import { trueBeat } from './ChartEndBounds';
import { countVisibleNodes, effectiveSpanParams } from './SpanCurve';
import { slideSpans, spanConnIndices } from './SlideSegments';
import { isCanvasHiddenConn } from './NoteEditing';
import { timeReverseEasingType } from './Easing';
import { timeReverseTemplateParam } from './ShapeTemplates';

/** 镜像模式（settings.mirrorMode；ADR-0026） */
export type MirrorMode = 'horizontal' | 'vertical';

export interface TimeMirrorOptions {
  /** 子拍细分（subBeat 单位分母，与 `ChartEndBounds.trueBeat` 同口径） */
  beatDisplay: number;
  /**
   * 时间原点判据（由画布注入现成 `geometry.isBeforeOrigin`；禁止在本模块构造 BpmTimeline）。
   * 缺省 = 不做 < 0 检查（纯函数单测 / 非倒流场景）。
   */
  isBeforeOrigin?: (beat: number) => boolean;
}

export interface TimeMirrorResult {
  /** 变换后的谱面（无变化时 = 入参引用） */
  notes: ChartNote[];
  /** 是否有实际变化；false ⇒ 动作层**不得**产出 `{ t: 'setNotes' }` */
  changed: boolean;
  /** 实际产生新对象的音符下标 */
  changedIndices: number[];
  /** 参与翻转（actionable）的音符下标 */
  actionable: number[];
  /** 全入口统一产物选区：actionable 滑条折叠为整条 `{kind:'note'}`，excluded 子件原样保留 */
  selection: SelectionItem[];
}

/** 浮点尾噪阈值（只消噪声，不截断 1/3、1/6、1/12 等三连音双精度值） */
const BEAT_EPS = 1e-12;

const normalizedBeatDisplay = (bd: number) => (bd > 0 && Number.isFinite(bd) ? bd : 4);

/**
 * 有理重建的分母上限：固定常量，**不随 beatDisplay 变**（ADR-0026 §3.1：结果不绑定当前吸附档）。
 * 192 = `BEAT_SNAP_RANGE.max`（UIProvider 把 `settings.beatSnap` 直接当 `beatDisplay`），
 * 同时覆盖曲线精度上限 64 与 Bestdori PPQ 192 的任意公分母组合；再大只会空转更多分母。
 */
const BEAT_RECONSTRUCT_MAX_DEN = 192;

/**
 * 拍位归整（ADR-0026 §1 / §3.1）：
 * 1. 消掉 < 1e-12 的整数尾噪（如 2.9999999999999996 → 3）；
 * 2. 对小分母网格做**有理重建**：`num / den` 用整数分子分母重新相除，保证结果与同网格新放音符
 *    的双精度表示逐位一致（如 `8 - 1/3` 归一到 `23/3` 的 double，而不是差 1 ulp 的邻值）。
 * 严禁 `toFixed(6)` / 定点截断——那会破坏三连音拍位与拖拽占位表的 `===` 匹配。
 */
const cleanBeat = (v: number): number => {
  if (!Number.isFinite(v)) return v;
  const rounded = Math.round(v);
  if (Math.abs(v - rounded) < BEAT_EPS) return rounded;
  for (let den = 2; den <= BEAT_RECONSTRUCT_MAX_DEN; den++) {
    const num = Math.round(v * den);
    if (Math.abs(v - num / den) < BEAT_EPS) return num / den;
  }
  return v;
};

const reflectBeat = (beat: number, axisSum: number): number => cleanBeat(axisSum - beat);

const isSlideNote = (n: ChartNote | undefined): n is SlideNote | LongNote =>
  n !== undefined && (n.type === 'Slide' || n.type === 'Long');

type PointNote = SingleNote | LDirectionalNote | RDirectionalNote;

const isPointNote = (n: ChartNote): n is PointNote =>
  n.type === 'Single' || n.type === 'LDirectional' || n.type === 'RDirectional';

const connBeat = (c: ConnectionNote, bd: number) => trueBeat(c.beat, c.subBeat, bd);

/** 深比较（段参数 / source 等纯 JSON 值）；键序无关 */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao);
  const bk = Object.keys(bo);
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    if (!Object.prototype.hasOwnProperty.call(bo, k)) return false;
    if (!deepEqual(ao[k], bo[k])) return false;
  }
  return true;
}

/** 逐点语义等价（真实拍 + lane + 标记 + source；忽略 subBeat 表示差异） */
function connectionsEquivalent(a: readonly ConnectionNote[], b: readonly ConnectionNote[], bd: number): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (Math.abs(connBeat(x, bd) - connBeat(y, bd)) > BEAT_EPS) return false;
    if (x.lane !== y.lane) return false;
    if (!!x.hidden !== !!y.hidden) return false;
    if (!!x.flick !== !!y.flick) return false;
    if (!!x.skill !== !!y.skill) return false;
    if (!!x.charge !== !!y.charge) return false;
    if (!deepEqual(x.source, y.source)) return false;
  }
  return true;
}

/** 可见结点序列（只用于"是否值得重写"判断；hidden 不参与） */
function visibleConns(cs: readonly ConnectionNote[]): ConnectionNote[] {
  return cs.filter((c) => !isCanvasHiddenConn(c));
}

/** 选区条目是否覆盖该滑条的**全部可见结点**（框选不要求包住鼓出框外的采样弧顶） */
function coversVisibleNodes(note: SlideNote | LongNote, items: readonly SelectionItem[]): boolean {
  if (items.some((it) => it.kind === 'note')) return true;
  const covered = new Set<number>();
  for (const it of items) {
    if (it.kind === 'slideNode') covered.add(it.connIndex);
    else if (it.kind === 'slideRegion') {
      for (const ci of spanConnIndices(note.connections, it.connIndex)) covered.add(ci);
    }
  }
  let visible = 0;
  for (let ci = 0; ci < note.connections.length; ci++) {
    if (isCanvasHiddenConn(note.connections[ci]!)) continue;
    visible++;
    if (!covered.has(ci)) return false;
  }
  return visible > 0;
}

function reflectConnection(c: ConnectionNote, axisSum: number, bd: number): ConnectionNote {
  const next: ConnectionNote = { ...c, beat: reflectBeat(connBeat(c, bd), axisSum) };
  delete next.subBeat;
  return next;
}

/**
 * 段参数时间反转：bySpan 键按可见段序数倒排；缓动型 in↔out / inOut、outIn 自对称；
 * 模板按 `timeReverseTemplateParam`（13 款保参 / 5 款非对称 + 未知 ID 退自由段）。
 */
function reverseSpanParams(
  note: SlideNote | LongNote,
  connections: ConnectionNote[],
  bd: number,
): SlideSpanParams | undefined {
  const effective = effectiveSpanParams(note);
  const ordinals = Object.keys(effective).map(Number);
  const spans = slideSpans(note.connections);
  if (ordinals.length === 0 || spans.length === 0) return undefined;
  const bySpan: Record<number, SpanParam> = {};
  const spanBeatsOf = (k: number): number => {
    const sp = spans[k];
    if (!sp) return 0;
    return connBeat(note.connections[sp.end]!, bd) - connBeat(note.connections[sp.start]!, bd);
  };
  for (const k of ordinals) {
    const param = effective[k];
    if (!param || !spans[k]) continue;
    const next: SpanParam | null = param.kind === 'easing'
      ? { ...param, type: timeReverseEasingType(param.type) }
      : timeReverseTemplateParam(param, spanBeatsOf(k));
    if (!next) continue; // 非对称模板 / 未知 ID → 该段退自由段
    bySpan[spans.length - 1 - k] = next;
  }
  if (Object.keys(bySpan).length === 0) return undefined;
  return { visibleCount: countVisibleNodes(connections), bySpan };
}

/** 单条滑条的时间反转（含 hidden 原样反射、段参数倒排）；语义无变化 → 原引用 */
function timeReverseSlide(note: SlideNote | LongNote, axisSum: number, bd: number): SlideNote | LongNote {
  const connections = [...note.connections].reverse().map((c) => reflectConnection(c, axisSum, bd));
  const spanParams = reverseSpanParams(note, connections, bd);
  const paramsEqual = deepEqual(effectiveSpanParams(note), spanParams?.bySpan ?? {});
  // 先做候选，再按语义等价决定是否保留原对象（防自对称滑条产生幽灵历史步）：
  // - 全部结点（含 hidden 顺序）等价 → 无变化；同拍 hidden 点对换序是时间反转的垂直阶跃，算变化；
  // - 退化滑条（可见结点 === 1）的可见拍位未变 → 不暗改首尾悬空 hidden（ADR-0026 §1）。
  const fullUnchanged = connectionsEquivalent(note.connections, connections, bd) && paramsEqual;
  const degenerateVisibleUnchanged = countVisibleNodes(note.connections) === 1
    && connectionsEquivalent(visibleConns(note.connections), visibleConns(connections), bd)
    && paramsEqual;
  if (fullUnchanged || degenerateVisibleUnchanged) {
    return note;
  }
  const next: SlideNote | LongNote = { ...note, connections };
  if (spanParams) next.spanParams = spanParams;
  else delete next.spanParams;
  return next;
}

/** 单个点音符的时间反转（只改 beat；lane / direction / length / flick / skill / charge 全保留） */
function timeReversePoint(note: PointNote, axisSum: number, bd: number): PointNote {
  const beat = trueBeat(note.beat, note.subBeat, bd);
  const nextBeat = reflectBeat(beat, axisSum);
  if (Math.abs(nextBeat - beat) < BEAT_EPS) return note;
  const next = { ...note, beat: nextBeat };
  delete next.subBeat;
  return next;
}

/** 把 actionable 滑条在选区里的全部条目折叠为整条 `{kind:'note'}`（excluded 原样保留） */
function foldSlideItems(
  notes: readonly ChartNote[],
  items: readonly SelectionItem[],
  actionable: readonly number[],
): SelectionItem[] {
  const slides = new Set(actionable.filter((ni) => isSlideNote(notes[ni])));
  if (slides.size === 0) return [...items];
  const out: SelectionItem[] = [];
  const emitted = new Set<number>();
  for (const it of items) {
    if (slides.has(it.noteIndex)) {
      if (!emitted.has(it.noteIndex)) {
        emitted.add(it.noteIndex);
        out.push({ kind: 'note', noteIndex: it.noteIndex });
      }
      continue;
    }
    out.push(it);
  }
  return out;
}

interface TimeMirrorCore {
  actionable: number[];
  /** 只含真正产生新对象的音符（预览 / 提交共用，避免无变化项进历史） */
  transformed: Map<number, ChartNote>;
  selection: SelectionItem[];
}

/** 核心计算：只处理选区涉及的音符，不复制 / 扫描全谱 */
function computeTimeMirror(
  notes: readonly ChartNote[],
  items: readonly SelectionItem[],
  options: TimeMirrorOptions,
): TimeMirrorCore {
  const bd = normalizedBeatDisplay(options.beatDisplay);
  const before = options.isBeforeOrigin ?? (() => false);
  const unchanged = (): TimeMirrorCore => ({ actionable: [], transformed: new Map(), selection: [...items] });

  // 按 noteIndex 聚合选区条目（部分滑条的子件保留在选区，但不参与翻转）
  const groups = new Map<number, SelectionItem[]>();
  for (const it of items) {
    if (!notes[it.noteIndex]) continue;
    const group = groups.get(it.noteIndex);
    if (group) group.push(it);
    else groups.set(it.noteIndex, [it]);
  }

  // actionable：时间 >= 0 的点音符 + 完整覆盖且未跨时间原点的滑条
  const actionable: number[] = [];
  for (const [ni, group] of groups) {
    const n = notes[ni]!;
    if (n.type === 'BPM' || n.type === 'System' || n.type === 'Opaque') continue;
    if (isSlideNote(n)) {
      const visible: number[] = [];
      n.connections.forEach((c, ci) => {
        if (!isCanvasHiddenConn(c)) visible.push(ci);
      });
      if (visible.length === 0) continue; // 全隐藏退化滑条不参与
      if (visible.some((ci) => before(connBeat(n.connections[ci]!, bd)))) continue; // 跨时间原点 → excluded
      if (!coversVisibleNodes(n, group)) continue; // 部分滑条 → excluded
      actionable.push(ni);
    } else if (isPointNote(n)) {
      if (before(trueBeat(n.beat, n.subBeat, bd))) continue;
      actionable.push(ni);
    }
  }
  actionable.sort((a, b) => a - b);

  if (actionable.length === 0) return unchanged();

  // 可见结点仅 1 的退化滑条**单独**选中 = 与单颗点音符同构的静默空操作：
  // 轴就是它自己，不反射（否则会暗改首尾悬空 hidden 的相对位置）；在多音符组内随组正常反射。
  if (actionable.length === 1) {
    const only = notes[actionable[0]!]!;
    if (isSlideNote(only) && countVisibleNodes(only.connections) === 1) {
      return { actionable, transformed: new Map(), selection: foldSlideItems(notes, items, actionable) };
    }
  }

  // 轴 = actionable 可见音符真实拍的 bbox 中点
  let min = Infinity;
  let max = -Infinity;
  for (const ni of actionable) {
    const n = notes[ni]!;
    if (isSlideNote(n)) {
      for (const c of n.connections) {
        if (isCanvasHiddenConn(c)) continue;
        const b = connBeat(c, bd);
        if (b < min) min = b;
        if (b > max) max = b;
      }
    } else if (isPointNote(n)) {
      const b = trueBeat(n.beat, n.subBeat, bd);
      if (b < min) min = b;
      if (b > max) max = b;
    }
  }
  const axisSum = min + max;

  // 时间 < 0 红线：反射结果使任何参与的点音符 / 滑条可见结点落入深倒流负秒区 → 整次静默拒绝
  for (const ni of actionable) {
    const n = notes[ni]!;
    if (isSlideNote(n)) {
      for (const c of n.connections) {
        if (isCanvasHiddenConn(c)) continue;
        if (before(reflectBeat(connBeat(c, bd), axisSum))) return unchanged();
      }
    } else if (isPointNote(n) && before(reflectBeat(trueBeat(n.beat, n.subBeat, bd), axisSum))) {
      return unchanged();
    }
  }

  const transformed = new Map<number, ChartNote>();
  for (const ni of actionable) {
    const n = notes[ni]!;
    // actionable 已滤掉 BPM/System/Opaque，非滑条只能是点音符
    const next = isSlideNote(n)
      ? timeReverseSlide(n, axisSum, bd)
      : timeReversePoint(n as PointNote, axisSum, bd);
    if (next !== n) transformed.set(ni, next);
  }
  return { actionable, transformed, selection: foldSlideItems(notes, items, actionable) };
}

/**
 * 对选区执行上下翻转（时间轴镜像）。全入口统一：
 * - 画布单击 / 框选：先按选区规矩得到 items，再走本函数；
 * - 快捷键 `Ctrl+K`：直接对当前选区走本函数；
 * - 预览走 `timeMirrorGhostNotes`（同一核心，但不复制全谱）。
 */
export function timeMirrorSelection(
  notes: ChartNote[],
  items: SelectionItem[],
  options: TimeMirrorOptions,
): TimeMirrorResult {
  const core = computeTimeMirror(notes, items, options);
  const changedIndices = [...core.transformed.keys()].sort((a, b) => a - b);
  if (changedIndices.length === 0) {
    return { notes, changed: false, changedIndices, actionable: core.actionable, selection: core.selection };
  }
  const out = [...notes];
  for (const [ni, n] of core.transformed) out[ni] = n;
  return { notes: out, changed: true, changedIndices, actionable: core.actionable, selection: core.selection };
}

/**
 * 幽灵预览（悬停 / 框选）：返回 actionable 的**实际执行结果**，不复制全谱、不进历史。
 * - 有变化 → 位移幽灵；
 * - 无变化 → 只给点音符画原地幽灵（ADR-0026 §5.2）；自对称 / 退化滑条不画，避免误导；
 * - `< 0` 拒绝 / 无可动音符 → 空数组。
 */
export function timeMirrorGhostNotes(
  notes: readonly ChartNote[],
  items: readonly SelectionItem[],
  options: TimeMirrorOptions,
): ChartNote[] {
  const core = computeTimeMirror(notes, items, options);
  const ghosts: ChartNote[] = [];
  for (const ni of core.actionable) {
    const changed = core.transformed.get(ni);
    if (changed) {
      ghosts.push(changed);
      continue;
    }
    const note = notes[ni];
    if (note && isPointNote(note)) ghosts.push(note); // 单颗点音符 = 原地幽灵
  }
  return ghosts;
}

/**
 * 上下镜像态的点击/悬停**目标选区**（issue 270 §6/§7）：
 * - 命中点音符：命中 ∈ 选区 → 整片；否则清旧选区只作用该件（走 issue 88）；
 * - 命中滑条任意可见结点/段带：只要该条**已有任意条目**在选区中 → 先规范化为整条 `{kind:'note'}`，
 *   再作用于整片选区（含未高亮的另一端）；否则清旧选区、整条参与。
 * 返回 null = 无可作用目标（BPM/System/Opaque 或悬空命中）。
 */
export function verticalMirrorTargets(
  notes: readonly ChartNote[],
  hit: SelectionItem | null,
  selectedItems: readonly SelectionItem[],
): SelectionItem[] | null {
  if (!hit) return null;
  const n = notes[hit.noteIndex];
  if (!n || n.type === 'BPM' || n.type === 'System' || n.type === 'Opaque') return null;

  if (hit.kind === 'note') {
    const inSelection = selectedItems.some(
      (it) => it.kind === 'note' && it.noteIndex === hit.noteIndex,
    );
    return inSelection ? [...selectedItems] : [hit];
  }

  // 滑条子件：按整条归属判选区命中（同一 noteIndex 的任意条目都算）
  const inSelection = selectedItems.some((it) => it.noteIndex === hit.noteIndex);
  if (!inSelection) return [{ kind: 'note', noteIndex: hit.noteIndex }];
  const out: SelectionItem[] = [];
  let placed = false;
  for (const it of selectedItems) {
    if (it.noteIndex !== hit.noteIndex) {
      out.push(it);
    } else if (!placed) {
      out.push({ kind: 'note', noteIndex: hit.noteIndex });
      placed = true;
    }
  }
  return out;
}
