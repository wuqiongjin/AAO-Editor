// ADR-0008 §4：Slide 框选组合（纯模块）。
// 与两击直放并存：Slide 工具态框选（或"已有选区 + Ctrl+E"）把框内音符与滑条结点吸入成一条滑条。
// 组合与 ADR-0001 §1.2 覆盖/替换规则无关——框内任何键型一律吸入；滑条触碰即整条入链、不再拆条（ADR-0008 §4 / issue 279）。
// 排序 = beat+subBeat 升序、同拍按 lane 升序；同拍横向段在此路径合法（zigzag 样例即由此重现）。
// 形态归一表（connectionFromAbsorbedNote）与排序规则由单测逐行锁表（tests/unit/chart/editing/SlideCombination.test.ts），
// 未来变动走 ADR-0008 流程后改本表。
import type {
  ChartNote, SelectionItem, SlideNote, LongNote, ConnectionNote, SlideSpanParams, SpanParam,
  SingleNote, LDirectionalNote, RDirectionalNote,
} from '../types';
import { countVisibleNodes, effectiveSpanParams } from './SpanCurve';
import { isSlideLike, slideSpans } from './SlideSegments';

/** 可被吸入组合的音符（"键型"音符）：单键（含 flick/skill 标记）与方向键 */
export type AbsorbableNote = SingleNote | LDirectionalNote | RDirectionalNote;

export const isAbsorbable = (n: ChartNote | undefined): n is AbsorbableNote =>
  !!n && (n.type === 'Single' || n.type === 'LDirectional' || n.type === 'RDirectional');

export type NodeRole = 'start' | 'middle' | 'end';

/**
 * 排序规则（ADR-0008 §4，逐行锁单测）：beat+subBeat 升序，同拍按 lane 升序。
 * **生产路径必须复用它**（K 路归并的块间比较器取此规则），否则锁表锁的是死代码。
 */
export const compareAbsorbable = <T extends { beat: number; subBeat?: number; lane: number }>(
  a: T, b: T,
): number => (a.beat - b.beat) || ((a.subBeat || 0) - (b.subBeat || 0)) || (a.lane - b.lane);

export const sortAbsorbable = <T extends { beat: number; subBeat?: number; lane: number }>(
  arr: readonly T[],
): T[] => [...arr].sort(compareAbsorbable);

/**
 * 形态归一表（ADR-0008 §4，逐行锁单测）：被吸音符 × 结点位置 → 滑条连接结点。
 *
 * | 被吸音符   | 起始端点           | 中间结点       | 末尾端点 |
 * | 单键       | 普通端点           | 中间结点       | 普通端点 |
 * | 滑键flick  | 降为普通端点(剥标) | 统一化(剥标)   | 保留flick |
 * | 技能键skill| 保留skill          | 统一化(剥标)   | 保留skill |
 * | 方向键     | 普通端点           | 统一化         | 普通端点 |
 *
 * 方向键的 length 不随吸入保留；flick+skill 并存时按行叠加（起点留 skill、剥 flick）。
 *
 * **被吸音符 → 链结点的投影（上表第 0 步）与生产共用**：`chainPointFromNote` 既供本表使用，
 * 也供 `combineSelectionIntoSlide` 的 K 路归并构造块使用——否则改了本表而生产路径另起炉灶，
 * 单测全绿但行为已变（锁表失效）。
 */
export function chainPointFromNote(note: AbsorbableNote): ChainPoint {
  return {
    beat: note.beat, lane: note.lane, subBeat: note.subBeat || 0,
    flick: note.type === 'Single' && !!note.flick,
    skill: note.type === 'Single' && !!note.skill,
  };
}

export function connectionFromAbsorbedNote(note: AbsorbableNote, role: NodeRole): ConnectionNote {
  return connFromPoint(chainPointFromNote(note), role);
}

/** 组合产物中某逻辑段对应的原始宿主段身份（`notes[noteIndex]` 的第 `ordinal` 个逻辑段） */
export interface SpanOrigin {
  noteIndex: number;
  ordinal: number;
}

/** 构造链路期间追踪每个连接点来自原谱面哪条滑条的哪一个下标，或本次新落子的起终点 */
export type NodeSource =
  | { kind: 'existing'; noteIndex: number; connIndex: number }
  | { kind: 'new'; tag: 'start' | 'end' };

/** 链结点位置点（键音符与滑条连接点的公共投影）；归一表按 role 施加 */
interface ChainPoint {
  beat: number; lane: number; subBeat: number;
  flick: boolean; skill: boolean;
  /** 仅当来源是滑条既有连接点时携带（保持原 hidden 语义）；重合合并后 = false（可见接合点） */
  hidden?: boolean;
  /** 来源连接点身份列表（同位去重时合并两侧来源） */
  sources?: NodeSource[];
}

function mergeNodeSources(
  a?: readonly NodeSource[],
  b?: readonly NodeSource[],
): NodeSource[] | undefined {
  if ((!a || a.length === 0) && (!b || b.length === 0)) return undefined;
  return [...(a ?? []), ...(b ?? [])];
}

function connFromPoint(p: ChainPoint, role: NodeRole): ConnectionNote {
  const conn: ConnectionNote = { beat: p.beat, lane: p.lane, subBeat: p.subBeat };
  // hidden 只在中间结点保留；若隐点落到链端点 → 升为可见端点（无 hidden 字段）
  if (p.hidden !== undefined && role === 'middle') conn.hidden = p.hidden;
  if (role === 'end') {
    if (p.flick) conn.flick = true;
    if (p.skill) conn.skill = true;
  } else if (role === 'start') {
    // 滑键不可作起点（ADR-0001 §5）→ flick 剥除；技能键起始保留
    if (p.skill) conn.skill = true;
  }
  // middle：统一化（剥所有标记）
  return conn;
}

/** 结点退化为独立音符（ADR-0001 §1.2 拆条退化语义）：保 flick/skill，Long 残段同规则降为 Single */
export function connectionToNote(conn: ConnectionNote): ChartNote {
  const note: { beat: number; lane: number; subBeat: number; type: "Single"; flick?: boolean; skill?: boolean } = {
    beat: conn.beat,
    lane: conn.lane,
    subBeat: conn.subBeat || 0,
    type: "Single"
  };
  if (conn.flick) note.flick = true;
  if (conn.skill) note.skill = true;
  return note;
}

export interface SlideCombineResult {
  shouldCombine: boolean;
  newNotes: ChartNote[];
  /** 组合滑条在 newNotes 中的下标（push 在数组末尾；仅 shouldCombine 时有效） */
  slideIndex?: number;
  /** 被消耗的原 `notes` 下标（键音符 + 被触碰滑条 + 级联接合的既有滑条）——curve 组合保参用 */
  consumed: ReadonlySet<number>;
  /** 产物各段序数 → 未被打断的原滑条段身份（issue 285 #6：避免同位端点签名碰撞） */
  intactSpans?: ReadonlyMap<number, SpanOrigin>;
  message?: string;
}

/** 组合核心产物（执行与幽灵预览共用；不含 `newNotes`，避免热路径复制全谱） */
interface SlideCombineCore {
  /** 最终链接点（含与既有滑条的级联接合）；null = 组合不成立 */
  connections: ConnectionNote[] | null;
  /** 组合链的结点数（接合前，用于既有提示文案） */
  nodeCount: number;
  /** 被消耗的原 `notes` 下标（键音符 + 被触碰滑条 + 级联接合的既有滑条） */
  consumed: Set<number>;
  /** 产物各段序数 → 未被打断的原滑条段身份 */
  intactSpans: Map<number, SpanOrigin>;
  /** 按源段身份回收的未被打断既有段参数（issue 279 / 285 #6；无 → 全部自由/直线段） */
  spanParams?: SlideSpanParams;
}

const sameConn = (
  a: { beat: number; lane: number; subBeat?: number },
  b: { beat: number; lane: number; subBeat?: number },
) => a.beat === b.beat && a.lane === b.lane && (a.subBeat || 0) === (b.subBeat || 0);

/**
 * 把选区组合成一条滑条（ADR-0008 §4，2026-09-08 五轮修订 = **触碰即整条入链**；
 * issue 279 起 `slideRegion` 同样是触碰来源）。
 * 吸入来源 = ①kind:'note' 键型音符（本体消耗）；②滑条——**任一结点入框（slideNode）、
 * 逻辑段入选（slideRegion）或整条选中即整条入链、本体消耗**（不再区分完整/部分覆盖，
 * 也不再拆条：组合 = 往滑条里并东西，不是切东西）。
 * 排序 = **K 路保序归并**：每个被触碰滑条的结点序列是一整块（块内保原顺序，不重排宿主形状），
 * 键音符各为单例块，块间按 §4 排序规则（beat→subBeat→lane）取最小头 —— 于是"框 A + 中间的新音符"
 * → `A→新音符→B`（宿主残段不再被拆成孤立音符）。
 * BPM/System 不参与不消耗。来源对象（键音符 + 被触碰滑条）<2 → 无事发生。
 * 同位结点重合 → 合并单结点（hidden:false 可见接合点）；与未被触碰的既有滑条仍走 §3 接合。
 * 结果 type：任一被吸入/消耗/接合滑条为 Long → Long（现实现固定 Slide，见 mergeChainWithSlides）。
 * 既有段的 `spanParams` 按**源段身份（`resolveIntactSpans`）**回收（issue 279 / 285 #6）：未被打断的既有段保留原配方，
 * 被插入结点切开的旧段自动拆为新段（无参数）。
 * 无就地变异：未受影响音符复用原引用（ADR-0001 §4 结构共享约束）。
 */
export function combineSelectionIntoSlide(
  notes: ChartNote[],
  items: SelectionItem[],
): SlideCombineResult {
  const core = computeSlideCombine(notes, items);
  if (!core.connections) {
    return { shouldCombine: false, newNotes: notes, consumed: new Set(), message: '组合来源不足 2 个' };
  }
  const newNotes: ChartNote[] = [];
  for (let i = 0; i < notes.length; i++) {
    if (!core.consumed.has(i)) newNotes.push(notes[i]!);
  }
  newNotes.push({
    type: 'Slide',
    connections: core.connections,
    ...(core.spanParams ? { spanParams: core.spanParams } : {}),
  } as SlideNote);
  return {
    shouldCombine: true,
    newNotes,
    slideIndex: newNotes.length - 1,
    consumed: core.consumed,
    intactSpans: core.intactSpans,
    message: `框选组合 ${core.nodeCount} 个来源成滑条`,
  };
}

/**
 * issue 276：组合的**幽灵预览**（与 `combineSelectionIntoSlide` 同一核心；
 * issue 279 / 285 起同样携带按源段身份回收的既有段参数，不再依赖 `beatDisplay`）。
 * 只产出组合后的滑条本身 + 被消耗的下标，不重建 `newNotes`（渲染热路径避免全谱数组复制）；
 * `consumed` 让 curve 幽灵跳过已被组合吸收的旧滑条，防止同一目标既画旧形态又画新形态。
 */
export function combineSelectionGhost(
  notes: readonly ChartNote[],
  items: readonly SelectionItem[],
): { slide: SlideNote; consumed: ReadonlySet<number>; intactSpans: ReadonlyMap<number, SpanOrigin> } | null {
  const core = computeSlideCombine(notes, items);
  return core.connections
    ? {
        slide: {
          type: 'Slide',
          connections: core.connections,
          ...(core.spanParams ? { spanParams: core.spanParams } : {}),
        } as SlideNote,
        consumed: core.consumed,
        intactSpans: core.intactSpans,
      }
    : null;
}

/** 组合链核心：来源收集 → K 路保序归并 → 去重 → 与既有滑条级联接合 → 按源段身份回收既有段参数 */
function computeSlideCombine(
  notes: readonly ChartNote[],
  items: readonly SelectionItem[],
): SlideCombineCore {
  const keyIdxs = new Set<number>();
  const slideIdxs = new Set<number>();
  for (const it of items) {
    if (it.kind === 'note') {
      if (isAbsorbable(notes[it.noteIndex])) keyIdxs.add(it.noteIndex);
      else if (isSlideLike(notes[it.noteIndex])) slideIdxs.add(it.noteIndex);
    } else if ((it.kind === 'slideNode' || it.kind === 'slideRegion') && isSlideLike(notes[it.noteIndex])) {
      // 触碰即整条入链（issue 279：连接带 slideRegion 与结点等价）
      slideIdxs.add(it.noteIndex);
    }
  }
  // 来源计数（§4）：键音符 + 被触碰滑条 ≥2
  if (keyIdxs.size + slideIdxs.size < 2) {
    return { connections: null, consumed: new Set(), nodeCount: 0, intactSpans: new Map() };
  }

  // 成链块：键音符 = 单例块；被触碰滑条 = 保序块（宿主形状不被重排，携带源结点标签）
  const blocks: ChainPoint[][] = [];
  for (const i of keyIdxs) {
    blocks.push([chainPointFromNote(notes[i] as AbsorbableNote)]);
  }
  for (const i of slideIdxs) {
    blocks.push((notes[i] as SlideNote).connections.map((c, ci) => ({
      beat: c.beat, lane: c.lane, subBeat: c.subBeat || 0,
      flick: !!c.flick, skill: !!c.skill, hidden: c.hidden,
      sources: [{ kind: 'existing', noteIndex: i, connIndex: ci }],
    })));
  }
  // K 路归并：块内保序，块间按 §4 排序规则（compareAbsorbable，与 sortAbsorbable 同一份）取最小头
  const cursor = blocks.map(() => 0);
  const ordered: ChainPoint[] = [];
  for (;;) {
    let best = -1;
    for (let b = 0; b < blocks.length; b++) {
      if (cursor[b] >= blocks[b].length) continue;
      if (best < 0 || compareAbsorbable(blocks[b][cursor[b]], blocks[best][cursor[best]]) < 0) best = b;
    }
    if (best < 0) break;
    ordered.push(blocks[best][cursor[best]++]);
  }
  // 同位置重合 → 合并单结点（标记 OR 汇集，接合点可见，源身份列表一并归并）
  const dedup: ChainPoint[] = [];
  for (const p of ordered) {
    const prev = dedup[dedup.length - 1];
    if (prev && prev.beat === p.beat && prev.subBeat === p.subBeat && prev.lane === p.lane) {
      prev.flick = prev.flick || p.flick;
      prev.skill = prev.skill || p.skill;
      prev.hidden = false;
      prev.sources = mergeNodeSources(prev.sources, p.sources);
    } else {
      dedup.push({ ...p, ...(p.sources ? { sources: [...p.sources] } : {}) });
    }
  }
  if (dedup.length < 2) {
    return { connections: null, consumed: new Set(), nodeCount: 0, intactSpans: new Map() };
  }
  const last = dedup.length - 1;
  const conns = dedup.map((p, k) => connFromPoint(p, k === 0 ? 'start' : k === last ? 'end' : 'middle'));
  const chainSources = dedup.map((p) => p.sources);

  // 与未被触碰的既有滑条仍走 §3 接合（链端点重合 → 级联合并）。
  const consumedSources = [...keyIdxs, ...slideIdxs];
  const merged = mergeChainWithSources(notes, conns, chainSources, consumedSources);
  const consumed = new Set([...consumedSources, ...merged.consumed]);
  const intactSpans = resolveIntactSpans(notes, merged.connections, merged.sources);
  return {
    connections: merged.connections,
    consumed,
    nodeCount: conns.length,
    intactSpans,
    spanParams: carryIntactSpanParams(notes, merged.connections, intactSpans),
  };
}

/**
 * 解析产物滑条中每个**未被打断**的既有段（issue 285 #6）：
 * 仅当结果段两可见端点及其间全部 hidden 逐一对应同一条原滑条的连续逻辑段 `origSpan` 时才认定为 intact，
 * 彻底消除同位端点重合滑条的坐标签名碰撞。
 */
export function resolveIntactSpans(
  notes: readonly ChartNote[],
  connections: ConnectionNote[],
  connSources: readonly (readonly NodeSource[] | undefined)[],
): Map<number, SpanOrigin> {
  const origByNote = new Map<number, {
    byStart: Map<number, { end: number; ordinal: number }>;
    bySpan: Record<number, SpanParam>;
  }>();
  const getOrig = (noteIndex: number) => {
    let entry = origByNote.get(noteIndex);
    if (entry) return entry;
    const n = notes[noteIndex];
    if (!isSlideLike(n)) return undefined;
    const byStart = new Map<number, { end: number; ordinal: number }>();
    slideSpans((n as SlideNote | LongNote).connections).forEach((sp, ordinal) => {
      byStart.set(sp.start, { end: sp.end, ordinal });
    });
    entry = { byStart, bySpan: effectiveSpanParams(n as SlideNote | LongNote) };
    origByNote.set(noteIndex, entry);
    return entry;
  };

  const intact = new Map<number, SpanOrigin>();
  const spans = slideSpans(connections);
  for (let resOrd = 0; resOrd < spans.length; resOrd++) {
    const sp = spans[resOrd]!;
    const sSrc = connSources[sp.start];
    const eSrc = connSources[sp.end];
    if (!sSrc?.length || !eSrc?.length) continue;
    let chosen: SpanOrigin | null = null;
    let chosenHasParam = false;
    for (const s of sSrc) {
      if (s.kind !== 'existing') continue;
      const info = getOrig(s.noteIndex);
      const orig = info?.byStart.get(s.connIndex);
      if (!info || !orig) continue;
      const len = orig.end - s.connIndex;
      if (sp.end - sp.start !== len) continue;
      if (!eSrc.some((e) => e.kind === 'existing' && e.noteIndex === s.noteIndex && e.connIndex === orig.end)) continue;
      let middlesIntact = true;
      for (let offset = 1; offset < len; offset++) {
        const midSrc = connSources[sp.start + offset];
        if (!midSrc?.some((m) => m.kind === 'existing' && m.noteIndex === s.noteIndex && m.connIndex === s.connIndex + offset)) {
          middlesIntact = false;
          break;
        }
      }
      if (!middlesIntact) continue;
      const hasParam = !!info.bySpan[orig.ordinal];
      if (!chosen || (!chosenHasParam && hasParam)) {
        chosen = { noteIndex: s.noteIndex, ordinal: orig.ordinal };
        chosenHasParam = hasParam;
      }
    }
    if (chosen) intact.set(resOrd, chosen);
  }
  return intact;
}

/** 按源段身份回收未被打断的既有段参数映射（供 `SlideCombination` 与 `CurveTool` 共用） */
export function carriedSpanParams(
  notes: readonly ChartNote[],
  intactSpans: ReadonlyMap<number, SpanOrigin>,
): Record<number, SpanParam> {
  const bySpan: Record<number, SpanParam> = {};
  for (const [resOrd, origin] of intactSpans) {
    const s = notes[origin.noteIndex];
    if (!isSlideLike(s)) continue;
    const p = effectiveSpanParams(s as SlideNote | LongNote)[origin.ordinal];
    if (p) bySpan[resOrd] = p;
  }
  return bySpan;
}

/**
 * 段参数表打包（`visibleCount` 失效护栏 + 空判定）：无任何段参数 → undefined（不写 `spanParams` 字段）。
 * 供 `SlideCombination` 组合保参与 `CurveTool.placeSpanWithCombination` 共用，避免两处各拼一份护栏。
 */
export function packSlideSpanParams(
  connections: ConnectionNote[],
  bySpan: Record<number, SpanParam>,
): SlideSpanParams | undefined {
  if (Object.keys(bySpan).length === 0) return undefined;
  return { visibleCount: countVisibleNodes(connections), bySpan };
}

/**
 * issue 279 / 285 #6 组合保参：按源段身份将未被打断的既有段原参数回收到组合产物上。
 */
function carryIntactSpanParams(
  notes: readonly ChartNote[],
  connections: ConnectionNote[],
  intactSpans: ReadonlyMap<number, SpanOrigin>,
): SlideSpanParams | undefined {
  if (intactSpans.size === 0) return undefined;
  return packSlideSpanParams(connections, carriedSpanParams(notes, intactSpans));
}

/**
 * 接合（ADR-0008 §4"组合产生的端点若与既有滑条端点重合，仍走 ADR-0001 §3 合并"）：
 * - 既有滑条【末尾端点】== 链【起始】→ 合并（既有在前，共享点降为中间结点 hidden:false）
 * - 既有滑条【起始端点】== 链【末尾】→ 合并（既有在后）
 * - 端点同向重合（起点+起点 / 终点+终点）→ 不合并（§3 情况 3/4），保持独立滑条
 * 循环直至无匹配（链合并后新端点可能又与另一条滑条重合 → 级联）。
 * 合并消耗既有滑条本体；链首/尾结点的 flick/skill 标记在降为中间结点时剥除（与两击路径一致）。
 * @param exclude 不参与合并的 notes 下标（拖拽接合时排除被拖滑条自身，防自合并）
 */
export function mergeChainWithSlides(
  notes: readonly ChartNote[],
  chain: ConnectionNote[],
  exclude: readonly number[] = [],
): { connections: ConnectionNote[]; type: 'Slide' | 'Long'; consumed: number[] } {
  const { connections, type, consumed } = mergeChainCore(notes, chain, undefined, exclude);
  return { connections, type, consumed };
}

/** 带源结点身份追踪的接合入口（供组合保参 / `CurveTool` 精准定位原段与新段） */
export function mergeChainWithSources(
  notes: readonly ChartNote[],
  chain: ConnectionNote[],
  chainSources: (readonly NodeSource[] | undefined)[],
  exclude: readonly number[] = [],
): {
  connections: ConnectionNote[];
  sources: (readonly NodeSource[] | undefined)[];
  type: 'Slide' | 'Long';
  consumed: number[];
} {
  return mergeChainCore(notes, chain, chainSources, exclude);
}

function mergeChainCore(
  notes: readonly ChartNote[],
  chain: ConnectionNote[],
  chainSources: (readonly NodeSource[] | undefined)[] | undefined,
  exclude: readonly number[],
): {
  connections: ConnectionNote[];
  sources: (readonly NodeSource[] | undefined)[];
  type: 'Slide' | 'Long';
  consumed: number[];
} {
  const skip = new Set(exclude);
  let out = [...chain];
  let outSources: (readonly NodeSource[] | undefined)[] | undefined = chainSources ? [...chainSources] : undefined;
  const type: 'Slide' | 'Long' = 'Slide';
  // 工作副本只收候选滑条（含原下标；idx=在 notes 中的原下标）——纯滑条扫描，
  // 不为整谱建索引对象（issue 276：幽灵预览每帧走本函数，别让它变成全谱分配热点）
  const pool: { n: ChartNote; idx: number }[] = [];
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i]!;
    if (n.type === 'Slide' || n.type === 'Long') pool.push({ n, idx: i });
  }
  const consumed: number[] = [];
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < pool.length; i++) {
      const cand = pool[i]!;
      if (skip.has(cand.idx)) continue;
      const n = cand.n;
      if (n.type !== 'Slide' && n.type !== 'Long') continue;
      const cs = n.connections;
      if (cs.length < 2) continue;
      const head = cs[0];
      const tail = cs[cs.length - 1];
      if (sameConn(tail, out[0])) {
        const pathway: ConnectionNote = { beat: tail.beat, lane: tail.lane, subBeat: tail.subBeat || 0, hidden: false };
        out = [...cs.slice(0, -1), pathway, ...out.slice(1)];
        if (outSources) {
          const headSources: NodeSource[][] = cs.slice(0, -1).map((_, ci) => [{ kind: 'existing', noteIndex: cand.idx, connIndex: ci }]);
          const junction = mergeNodeSources([{ kind: 'existing', noteIndex: cand.idx, connIndex: cs.length - 1 }], outSources[0]);
          outSources = [...headSources, junction, ...outSources.slice(1)];
        }
        consumed.push(cand.idx);
        pool.splice(i, 1);
        merged = true;
        break;
      }
      if (sameConn(head, out[out.length - 1])) {
        const pathway: ConnectionNote = { beat: head.beat, lane: head.lane, subBeat: head.subBeat || 0, hidden: false };
        out = [...out.slice(0, -1), pathway, ...cs.slice(1)];
        if (outSources) {
          const tailSources: NodeSource[][] = cs.slice(1).map((_, offset) => [{ kind: 'existing', noteIndex: cand.idx, connIndex: offset + 1 }]);
          const junction = mergeNodeSources(outSources[outSources.length - 1], [{ kind: 'existing', noteIndex: cand.idx, connIndex: 0 }]);
          outSources = [...outSources.slice(0, -1), junction, ...tailSources];
        }
        consumed.push(cand.idx);
        pool.splice(i, 1);
        merged = true;
        break;
      }
    }
  }
  return { connections: out, sources: outSources ?? [], type, consumed };
}
