// ADR-0008 §4：Slide 框选组合（纯模块）。
// 与两击直放并存：Slide 工具态框选（或"已有选区 + Ctrl+E"）把框内音符与滑条结点吸入成一条滑条。
// 组合与 ADR-0001 §1.2 覆盖/替换规则无关——框内任何键型一律吸入；滑条按结点级吸入，宿主未覆盖段拆条保留（§4 三轮修订）。
// 排序 = beat+subBeat 升序、同拍按 lane 升序；同拍横向段在此路径合法（zigzag 样例即由此重现）。
// 形态归一表（connectionFromAbsorbedNote）与排序规则由单测逐行锁表（tests/unit/chart/editing/SlideCombination.test.ts），
// 未来变动走 ADR-0008 流程后改本表。
import type {
  ChartNote, SelectionItem, SlideNote, ConnectionNote, SlideSpanParams, SpanParam,
  SingleNote, LDirectionalNote, RDirectionalNote,
} from '../types';
import { countVisibleNodes, effectiveSpanParams, spanSignature } from './SpanCurve';
import { slideSpans } from './SlideSegments';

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

/** 链结点位置点（键音符与滑条连接点的公共投影）；归一表按 role 施加 */
interface ChainPoint {
  beat: number; lane: number; subBeat: number;
  flick: boolean; skill: boolean;
  /** 仅当来源是滑条既有连接点时携带（保持原 hidden 语义）；重合合并后 = false（可见接合点） */
  hidden?: boolean;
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

const isSlideLike = (n: ChartNote | undefined) => !!n && (n.type === 'Slide' || n.type === 'Long');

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
  /** 按段端点签名回收的未被打断既有段参数（issue 279；无 → 全部自由/直线段） */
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
 * 既有段的 `spanParams` 按**段端点签名**回收（issue 279）：未被打断的既有段保留原配方，
 * 被插入结点切开的旧段因签名消失自然拆为新段（无参数）。
 * 无就地变异：未受影响音符复用原引用（ADR-0001 §4 结构共享约束）。
 * @param beatDisplay 子拍细分（段端点签名折算真拍位用；缺省 4，兼容旧调用签名）
 */
export function combineSelectionIntoSlide(
  notes: ChartNote[],
  items: SelectionItem[],
  beatDisplay = 4,
): SlideCombineResult {
  const core = computeSlideCombine(notes, items, beatDisplay);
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
    message: `框选组合 ${core.nodeCount} 个来源成滑条`,
  };
}

/**
 * issue 276：组合的**幽灵预览**（与 `combineSelectionIntoSlide` 同一核心；
 * issue 279 起同样携带按签名回收的既有段参数）。
 * 只产出组合后的滑条本身 + 被消耗的下标，不重建 `newNotes`（渲染热路径避免全谱数组复制）；
 * `consumed` 让 curve 幽灵跳过已被组合吸收的旧滑条，防止同一目标既画旧形态又画新形态。
 */
export function combineSelectionGhost(
  notes: readonly ChartNote[],
  items: readonly SelectionItem[],
  beatDisplay = 4,
): { slide: SlideNote; consumed: ReadonlySet<number> } | null {
  const core = computeSlideCombine(notes, items, beatDisplay);
  return core.connections
    ? {
        slide: {
          type: 'Slide',
          connections: core.connections,
          ...(core.spanParams ? { spanParams: core.spanParams } : {}),
        } as SlideNote,
        consumed: core.consumed,
      }
    : null;
}

/** 组合链核心：来源收集 → K 路保序归并 → 去重 → 与既有滑条级联接合 → 回收既有段参数 */
function computeSlideCombine(
  notes: readonly ChartNote[],
  items: readonly SelectionItem[],
  beatDisplay: number,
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
  if (keyIdxs.size + slideIdxs.size < 2) return { connections: null, consumed: new Set(), nodeCount: 0 };

  // 成链块：键音符 = 单例块；被触碰滑条 = 保序块（宿主形状不被重排）
  const blocks: ChainPoint[][] = [];
  for (const i of keyIdxs) {
    blocks.push([chainPointFromNote(notes[i] as AbsorbableNote)]);
  }
  for (const i of slideIdxs) {
    blocks.push((notes[i] as SlideNote).connections.map(c => ({
      beat: c.beat, lane: c.lane, subBeat: c.subBeat || 0,
      flick: !!c.flick, skill: !!c.skill, hidden: c.hidden,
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
  // 同位置重合 → 合并单结点（标记 OR 汇集，接合点可见）
  const dedup: ChainPoint[] = [];
  for (const p of ordered) {
    const prev = dedup[dedup.length - 1];
    if (prev && prev.beat === p.beat && prev.subBeat === p.subBeat && prev.lane === p.lane) {
      prev.flick = prev.flick || p.flick;
      prev.skill = prev.skill || p.skill;
      prev.hidden = false;
    } else {
      dedup.push({ ...p });
    }
  }
  if (dedup.length < 2) return { connections: null, consumed: new Set(), nodeCount: 0 };
  const last = dedup.length - 1;
  const conns = dedup.map((p, k) => connFromPoint(p, k === 0 ? 'start' : k === last ? 'end' : 'middle'));

  // 与未被触碰的既有滑条仍走 §3 接合（链端点重合 → 级联合并）。
  // 直接拿原数组 + 排除被消耗来源（而不是先重建 rest）：执行与幽灵共用同一份，
  // 且 `merged.consumed` 天然是原下标，后续过滤一处即可。
  const consumedSources = [...keyIdxs, ...slideIdxs];
  const merged = mergeChainWithSlides(notes, conns, consumedSources);
  const consumed = new Set([...consumedSources, ...merged.consumed]);
  return {
    connections: merged.connections,
    consumed,
    nodeCount: conns.length,
    spanParams: carryIntactSpanParams(notes, merged.connections, consumed, beatDisplay),
  };
}

/**
 * issue 279 组合保参：被消耗滑条的既有段参数按**段端点签名**回收到组合产物上。
 * 只有端点签名在产物中**原封不动**出现的段才携带参数——段内被插入结点打断的旧段
 * 签名消失，自然拆为新段（无参数，符合 ADR-0009 §1「被修改/切开的新段参数清除」）。
 * 性能：只扫描被消耗滑条的连接点；既有滑条全部无参数时仅一次轻量扫描后返回（零烘焙、零全谱复制）。
 */
function carryIntactSpanParams(
  notes: readonly ChartNote[],
  connections: ConnectionNote[],
  consumed: ReadonlySet<number>,
  beatDisplay: number,
): SlideSpanParams | undefined {
  const sigParams = new Map<string, SpanParam>();
  for (const idx of consumed) {
    const s = notes[idx];
    if (!s || (s.type !== 'Slide' && s.type !== 'Long')) continue;
    const bySpan = effectiveSpanParams(s);
    slideSpans(s.connections).forEach((sp, ordinal) => {
      const p = bySpan[ordinal];
      if (p) sigParams.set(spanSignature(s.connections[sp.start]!, s.connections[sp.end]!, beatDisplay), p);
    });
  }
  if (sigParams.size === 0) return undefined;
  const bySpan: Record<number, SpanParam> = {};
  slideSpans(connections).forEach((sp, ordinal) => {
    const p = sigParams.get(spanSignature(connections[sp.start]!, connections[sp.end]!, beatDisplay));
    if (p) bySpan[ordinal] = p;
  });
  if (Object.keys(bySpan).length === 0) return undefined;
  return { visibleCount: countVisibleNodes(connections), bySpan };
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
  const skip = new Set(exclude);
  let out = [...chain];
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
        consumed.push(cand.idx);
        pool.splice(i, 1);
        merged = true;
        break;
      }
      if (sameConn(head, out[out.length - 1])) {
        const pathway: ConnectionNote = { beat: head.beat, lane: head.lane, subBeat: head.subBeat || 0, hidden: false };
        out = [...out.slice(0, -1), pathway, ...cs.slice(1)];
        consumed.push(cand.idx);
        pool.splice(i, 1);
        merged = true;
        break;
      }
    }
  }
  return { connections: out, type, consumed };
}
