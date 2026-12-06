// issue 273 / ADR-0001 §6.3 / ADR-0009 §4：左右翻转（lane 轴反射 `6 - lane`）的纯函数核心。
//
// 语义速览（与上下翻转 `TimeMirror` 同构的三件套：执行入口 / 目标选区解析 / 幽灵预览）：
// - 子部分翻转保留（ADR-0001 §6.3）：结点 → 该结点；区域 → 逻辑段两端可见结点；
// - **大弧 SP 整段闭包**：逻辑段两端可见结点均被覆盖 → 整段（含段内 hidden 与 `spanParams`）一起翻；
// - **全部可见结点被覆盖**（含 `{kind:'note'}`）→ 整条翻转（含首尾悬空 hidden，`6 - lane` 不钳制）；
// - **单端 SP 段曲线跟随**（ADR-0009 §4）：仅一端可见结点被覆盖时，与「单结点拖拽移动」同口径——
//   参数段按新端点重烘焙保参，自由段或 `stretchCurveOnNodeDrag` 时弦仿射跟随并清该段参数
//   （分流共用 `SpanCurve.followSpanCurves`，消除 1/16 拍直角断崖）；
// - 空操作（无实际变化 / lane = 3 自对称）不产出 `setNotes`（保住 `chartCodeFidelity.pristine`）。
import type { ChartNote, SelectionItem, SlideNote, LongNote } from '../types';
import { mirrorLane, mirrorNote } from './NoteEditing';
import {
  effectiveSpanParams, followSpanCurves, mirrorSpanParam, remapVisibleIndex,
} from './SpanCurve';
import { slideSpans, spanConnIndices } from './SlideSegments';
import { noteEqual } from './NotesEqual';
import { selectionCoversHit } from './SelectionPredicates';

export interface HorizontalMirrorOptions {
  /** 子拍细分（subBeat 单位分母，与拖拽 / 曲线重烘焙同口径） */
  beatDisplay: number;
  /** 与拖拽同口径：单端翻转时直接仿射拉伸既有采样点并清除该段参数 */
  stretchCurveOnNodeDrag?: boolean;
}

export interface HorizontalMirrorResult {
  /** 变换后的谱面（无变化时 = 入参引用） */
  notes: ChartNote[];
  /** 是否有实际变化；false ⇒ 动作层**不得**产出 `{ t: 'setNotes' }` */
  changed: boolean;
  /** 实际产生新对象的音符下标 */
  changedIndices: number[];
  /** 全入口统一产物选区（重烘焙增删 hidden 后 `connIndex` 已按可见序数重映射） */
  selection: SelectionItem[];
}

const isSlideNote = (n: ChartNote | undefined): n is SlideNote | LongNote =>
  n !== undefined && (n.type === 'Slide' || n.type === 'Long');

const isUnmirrorableNote = (n: ChartNote): boolean =>
  n.type === 'BPM' || n.type === 'System' || n.type === 'Opaque';

interface NoteMirrorOutcome {
  /** 变换结果（无变化时 = 入参引用） */
  note: ChartNote;
  /** connections 因重烘焙增删 hidden 而变长/变短时，可见下标的重映射 */
  connRemap?: (ci: number) => number;
}

/** 单个音符的左右翻转（滑条按覆盖范围分流；非滑条走 `mirrorNote`） */
function mirrorOne(
  note: ChartNote,
  group: readonly SelectionItem[],
  options: HorizontalMirrorOptions,
): NoteMirrorOutcome {
  if (!isSlideNote(note) || group.some((it) => it.kind === 'note')) {
    // 整条音符 / 整条滑条（含首尾悬空 hidden）+ 全部段参数
    const next = mirrorNote(note);
    return { note: noteEqual(note, next) ? note : next };
  }

  const conns = note.connections;
  const covered = new Set<number>();
  for (const it of group) {
    if (it.kind === 'slideNode') {
      if (conns[it.connIndex] && !conns[it.connIndex]!.hidden) covered.add(it.connIndex);
    } else if (it.kind === 'slideRegion') {
      // issue 77 二轮：段 = **逻辑段**（跨过 hidden 的整段）→ 整段一起被覆盖/翻转
      for (const ci of spanConnIndices(conns, it.connIndex)) covered.add(ci);
    }
  }
  const coveredVisible = new Set<number>();
  for (const ci of covered) if (conns[ci] && !conns[ci]!.hidden) coveredVisible.add(ci);
  if (coveredVisible.size === 0) return { note };

  const visible: number[] = [];
  conns.forEach((c, ci) => { if (!c.hidden) visible.push(ci); });
  if (visible.length === 0) return { note };

  // 全部可见结点被覆盖（框选整条 / 全选端点 / 大弧首尾入框）→ 整条翻转：
  // 含首尾悬空 hidden，`mirrorLane` 不做 0..6 钳制（ADR-0014 有限越界源数据自反性）
  if (visible.every((ci) => coveredVisible.has(ci))) {
    const next = mirrorNote(note);
    return { note: noteEqual(note, next) ? note : next };
  }

  // 大弧 SP 整段闭包：逻辑段两端可见结点均被覆盖 → 段内 hidden 一并翻转
  const mirrored = new Set(coveredVisible);
  for (const sp of slideSpans(conns)) {
    if (coveredVisible.has(sp.start) && coveredVisible.has(sp.end)) {
      for (let k = sp.start; k <= sp.end; k++) mirrored.add(k);
    }
  }

  const nextConns = conns.map((c, ci) => (mirrored.has(ci) ? { ...c, lane: mirrorLane(c.lane) } : c));
  const effective = effectiveSpanParams(note);
  const follow = followSpanCurves(note, nextConns, coveredVisible, {
    beatDisplay: options.beatDisplay,
    stretchCurveOnNodeDrag: options.stretchCurveOnNodeDrag,
    mapBothMovedParam: mirrorSpanParam,
  });
  const spanParams = Object.keys(effective).length > 0 ? follow.spanParams : undefined;
  const next: SlideNote | LongNote = { ...note, connections: follow.connections };
  if (spanParams) next.spanParams = spanParams;
  else delete next.spanParams;

  if (noteEqual(note, next)) return { note };
  // 只有重烘焙产出新连接数组（可见序数不变、下标可能平移，含总长恰巧不变的场景）才需要重映射选区 connIndex
  const connRemap = follow.connections !== nextConns
    ? (ci: number) => remapVisibleIndex(follow.connections, conns, ci)
    : undefined;
  return { note: next, connRemap };
}

interface HorizontalMirrorCore {
  /** 参与镜像的音符下标（BPM / System / Opaque 除外） */
  actionable: number[];
  /** 只含真正产生新对象的音符（预览 / 提交共用，避免无变化项进历史） */
  transformed: Map<number, ChartNote>;
  /** 每音符的可见下标重映射（仅重烘焙改变 connections 时存在） */
  connRemaps: Map<number, (ci: number) => number>;
}

/** 核心计算：只遍历选区涉及的音符，不复制 / 扫描全谱 */
function computeHorizontalMirror(
  notes: readonly ChartNote[],
  items: readonly SelectionItem[],
  options: HorizontalMirrorOptions,
): HorizontalMirrorCore {
  const groups = new Map<number, SelectionItem[]>();
  for (const it of items) {
    if (!notes[it.noteIndex]) continue;
    const group = groups.get(it.noteIndex);
    if (group) group.push(it);
    else groups.set(it.noteIndex, [it]);
  }
  const actionable: number[] = [];
  const transformed = new Map<number, ChartNote>();
  const connRemaps = new Map<number, (ci: number) => number>();
  for (const [noteIndex, group] of groups) {
    const note = notes[noteIndex]!;
    if (isUnmirrorableNote(note)) continue;
    actionable.push(noteIndex);
    const outcome = mirrorOne(note, group, options);
    if (outcome.note !== note) transformed.set(noteIndex, outcome.note);
    if (outcome.connRemap) connRemaps.set(noteIndex, outcome.connRemap);
  }
  actionable.sort((a, b) => a - b);
  return { actionable, transformed, connRemaps };
}

/** 产物选区：整条条目原样保留；滑条子件随重烘焙把 connIndex 迁到同一可见序数 */
function remapSelection(
  items: readonly SelectionItem[],
  connRemaps: ReadonlyMap<number, (ci: number) => number>,
): SelectionItem[] {
  return items.map((it) => {
    if (it.kind === 'note') return it;
    const remap = connRemaps.get(it.noteIndex);
    if (!remap) return it;
    const connIndex = remap(it.connIndex);
    return connIndex === it.connIndex ? it : { ...it, connIndex };
  });
}

/**
 * 对选区执行左右翻转。全入口统一：
 * - 画布单击 / 框选：先按选区规矩得到 items，再走本函数；
 * - 快捷键 `Ctrl+Q`：直接对当前选区走本函数；
 * - 预览走 `horizontalMirrorGhostNotes`（同一核心，但不复制全谱）。
 */
export function horizontalMirrorSelection(
  notes: ChartNote[],
  items: SelectionItem[],
  options: HorizontalMirrorOptions,
): HorizontalMirrorResult {
  const core = computeHorizontalMirror(notes, items, options);
  const changedIndices = [...core.transformed.keys()].sort((a, b) => a - b);
  const selection = remapSelection(items, core.connRemaps);
  if (changedIndices.length === 0) {
    return { notes, changed: false, changedIndices, selection };
  }
  const out = [...notes];
  for (const [noteIndex, note] of core.transformed) out[noteIndex] = note;
  return { notes: out, changed: true, changedIndices, selection };
}

/**
 * 左右镜像态的点击 / 悬停**目标选区**（issue 273 症状 3）：
 * 命中 ∈ 选区（含被整条 `{kind:'note'}` 覆盖的子件）→ 整片选区原样（**保留 `{kind:'note'}` 不展开**）；
 * 否则只作用被点那一个。BPM / System / Opaque 返回 null（无镜像语义）。
 */
export function horizontalMirrorTargets(
  notes: readonly ChartNote[],
  hit: SelectionItem | null,
  selectedItems: readonly SelectionItem[],
): SelectionItem[] | null {
  if (!hit) return null;
  const n = notes[hit.noteIndex];
  if (!n || isUnmirrorableNote(n)) return null;
  return selectionCoversHit(hit, selectedItems) ? [...selectedItems] : [hit];
}

/**
 * 幽灵预览（悬停 / 框选）：返回目标的**实际执行结果**，不复制全谱、不进历史。
 * - 有变化 → 变换后幽灵；
 * - 无变化 → 只给点音符画原地幽灵（保留悬停反馈）；自对称直滑条不叠画冗余带体。
 */
export function horizontalMirrorGhostNotes(
  notes: readonly ChartNote[],
  items: readonly SelectionItem[],
  options: HorizontalMirrorOptions,
): ChartNote[] {
  const core = computeHorizontalMirror(notes, items, options);
  const ghosts: ChartNote[] = [];
  for (const noteIndex of core.actionable) {
    const changed = core.transformed.get(noteIndex);
    if (changed) {
      ghosts.push(changed);
      continue;
    }
    const note = notes[noteIndex];
    if (note && !isSlideNote(note)) ghosts.push(note);
  }
  return ghosts;
}
