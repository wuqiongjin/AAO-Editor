// ADR-0008 §2 统一交互语义矩阵 + §3 执行键语义 的纯调度层（逐行锁表见
// tests/unit/chart/editing/ToolActionMatrix.test.ts——矩阵任何一行变动必须先改 ADR-0008 再改此表）。
// 画布（FinalVirtualCanvas）负责几何→命中/落点/框内条目的换算，本模块只吃换算好的输入、
// 输出副作用指令（op）序列；一次手势 = 一个 setNotes = 一个可回退快照（§8）。
// 指针行（点选/加选/框选建选区）不在此表——它只操作选区、语义未变，留在画布选择路径。
import type { ChartNote, SelectionItem, SlideNote } from '../types';
import {
  applyPlacement, handleSlideToSlideCombination, keyTargetsFromItems,
  batchApplyKeyType, pasteChartNotes,
} from './NoteReplacementRules';
import { copySelection, cutSelection, deleteSelection, isSlide, remapSelection } from './SelectionEditing';
import { horizontalMirrorSelection, horizontalMirrorTargets, type HorizontalMirrorOptions } from './HorizontalMirror';
import { sameSelectionItem, selectionCoversHit } from './SelectionPredicates';
import { combineSelectionIntoSlide, compareAbsorbable } from './SlideCombination';
import { projectedSlideSpans } from './SlideSegments';
import { timeMirrorSelection, verticalMirrorTargets, type MirrorMode } from './TimeMirror';

export type { MirrorMode } from './TimeMirror';
import { buildPatternPastePayload, type PatternPasteRequest } from '../../patterns/paste';
import { resolvePasteWarning, type PasteWarningKey, type PasteWarningNotice } from './PasteWarning';
export type { PasteWarningKey } from './PasteWarning';
import type { CurveApplyTarget } from './CurveApplySession';
import { curveBoxOps, curveToolClickOps, type CurveConfig, type CurveDraft } from './CurveTool';
// 对象视图目标（issue 59 §4）在 NoteCodeOps 定义（回写走同一类型），转出供 op 与调用方使用
import { noteCodeTargetForHit, type NoteCodeTarget } from './NoteCodeOps';
export type { NoteCodeTarget } from './NoteCodeOps';

/**
 * 持工具态（与 UIProvider.ArmedTool 同构；本模块保持零 UI 依赖）。
 * issue 256 / ADR-0008 §2.1：复制 / 剪切与删除 / 镜像同属动作族，占工具轴。
 */
export type MatrixTool =
  | 'single' | 'flick' | 'skill' | 'ldirectional' | 'rdirectional'
  | 'bpm' | 'slide'
  | 'curve' // issue 09 S2（ADR-0009 §3）：曲线工具——单击链式缓动段 / 拖动画笔自由段 / 点段重应用
  | 'delete' | 'paste' | 'mirror' | 'copy' | 'cut'
  | 'noteCode'; // issue 59 §2：持工具态，点音符 = 打开该音符代码弹窗（唯一不改谱面的工具）

/** 画布动作族（不含粘贴 / 音符代码：那两行不走 `actionOnTargetsOps`） */
type MatrixActionTool = 'delete' | 'mirror' | 'copy' | 'cut';

export interface SlidePoint { beat: number; lane: number; subBeat: number }
export interface SnapPos { beat: number; lane: number }

/**
 * issue 270 / ADR-0026：镜像工具的模式上下文（由画布注入现成的 `geometry.isBeforeOrigin`，
 * 禁止在纯函数层构造 BpmTimeline）。缺省 = horizontal（既有语义不变）。
 */
export interface MirrorContext {
  mode: MirrorMode;
  isBeforeOrigin?: (beat: number) => boolean;
}

export type MatrixOp =
  | {
      t: 'setNotes';
      notes: ChartNote[];
      /** issue 294：仅由曲线工具既有段重烘焙（单段单击 / 非组合选区批量）显式携带，杜绝误判镜像/删段等操作 */
      curveApplyTargets?: CurveApplyTarget[];
    } // handleNotesChange（单快照）
  | { t: 'setSelection'; items: SelectionItem[] }  // setSelectedItems
  | { t: 'setClipboard'; notes: ChartNote[] }      // setClipboard
  | { t: 'setSlideBuffer'; point: SlidePoint | null }
  | { t: 'setCurveBuffer'; draft: CurveDraft | null } // issue 09 S2：曲线草稿（组件侧 state，不入历史）
  | { t: 'openBpmEditor'; beat: number; value: string } // §5 就地编辑
  | { t: 'openNoteCode'; target: NoteCodeTarget }        // issue 59 §3：打开该音符/结点的代码弹窗
  | { t: 'openBpmGroupCode'; memberIndexes: number[] }   // issue 264：打开同位BPM 视图
  | { t: 'toast'; key: PasteWarningKey; tone: PasteWarningNotice['tone'] }; // issue 304：粘贴越界 / 含 BPM 风险提示

const isKeyTool = (tool: MatrixTool): tool is 'single' | 'flick' | 'skill' | 'ldirectional' | 'rdirectional' =>
  tool === 'single' || tool === 'flick' || tool === 'skill' || tool === 'ldirectional' || tool === 'rdirectional';
const isActionTool = (tool: MatrixTool): tool is MatrixActionTool =>
  tool === 'delete' || tool === 'mirror' || tool === 'copy' || tool === 'cut';

/** 命中的是否是一条**已有** BPM 线（issue 56 Q14=A：单击 BPM 线默认无效果，只有删除/音符代码两个例外） */
const hitIsBpm = (notes: ChartNote[], hit: SelectionItem | null): boolean =>
  hit !== null && hit.kind === 'note' && notes[hit.noteIndex]?.type === 'BPM';

/**
 * 能否进选区（issue 71：BPM / System / Opaque 不是音符，选中无意义）。
 * 剪贴板路径天然不会产出它们，片段粘贴会连 BPM 一起写进去 —— 故产物转选区时统一过这一道。
 */
const isSelectableNote = (n: ChartNote | undefined): boolean =>
  n !== undefined && n.type !== 'BPM' && n.type !== 'System' && n.type !== 'Opaque';

const samePos = (a: SlidePoint, b: SlidePoint) =>
  a.beat === b.beat && (a.subBeat || 0) === (b.subBeat || 0);

export { sameSelectionItem, hitCoveredByWholeNote, selectionCoversHit } from './SelectionPredicates';

/**
 * 把选区里的整条滑条 `{kind:'note'}` 展开成可见结点 + 逻辑段
 * （与 `computeItemsInBox` 整框该条的条目同构）。框选产物本身已是子件，原样穿过。
 * `keyTargetsFromItems` 会跳过整条滑条，不展开则键型空操作。
 */
export function expandWholeSlideItems(
  notes: readonly ChartNote[],
  items: readonly SelectionItem[],
): SelectionItem[] {
  const out: SelectionItem[] = [];
  const expanded = new Set<number>();
  for (const it of items) {
    if (it.kind === 'note') {
      const n = notes[it.noteIndex];
      if (n && isSlide(n)) {
        if (!expanded.has(it.noteIndex)) {
          expanded.add(it.noteIndex);
          out.push(...slidePartsAsBoxItems(n, it.noteIndex));
        }
        continue;
      }
    }
    out.push(it);
  }
  return out;
}

/** 与 `computeItemsInBox` 整框一条滑条同序：先可见结点、再投影逻辑段。 */
function slidePartsAsBoxItems(note: SlideNote, noteIndex: number): SelectionItem[] {
  const nodes: SelectionItem[] = [];
  note.connections.forEach((conn, ci) => {
    if (conn.hidden) return;
    nodes.push({ kind: 'slideNode', noteIndex, connIndex: ci });
  });
  const regions = projectedSlideSpans(note.connections).regions.map((sp): SelectionItem => (
    { kind: 'slideRegion', noteIndex, connIndex: sp.connIndex }
  ));
  return [...nodes, ...regions];
}

/**
 * §2 指针行·单击：音符 = 选中该目标（替换选区；Shift 加选/去选；Ctrl 选整条滑条，
 * 加选整条时清同条子部分——ADR-0001 §6.1 互斥）；空白 = 清空选区（非加选）。
 * 起点标记命中/互斥清标记由画布在调用前后处置（标记不入 notes）。
 */
export function pointerClickSelection(
  current: SelectionItem[],
  hit: SelectionItem | null,
  additive: boolean,
  ctrl: boolean,
): SelectionItem[] {
  if (!hit) return additive ? current : [];
  const target: SelectionItem = ctrl ? { kind: 'note', noteIndex: hit.noteIndex } : hit;
  if (!additive) return [target];
  if (current.some(it => sameSelectionItem(it, target))) {
    return current.filter(it => !sameSelectionItem(it, target));
  }
  const base = ctrl ? current.filter(it => it.noteIndex !== target.noteIndex) : current;
  return [...base, target];
}

/** §5：放置 BPM 线（同拍覆盖为 lastBpm；无则追加）→ 打开就地编辑。§3 Ctrl+` 与 BPM 工具点击共用 */
export function bpmPlaceOps(notes: ChartNote[], beat: number, lastBpm: number): MatrixOp[] {
  const ops: MatrixOp[] = [];
  const idx = notes.findIndex(n => n.type === 'BPM' && Math.abs(n.beat - beat) < 1e-9);
  if (idx >= 0) {
    const cur = notes[idx] as Extract<ChartNote, { type: 'BPM' }>;
    if (cur.bpm !== lastBpm) ops.push({ t: 'setNotes', notes: notes.map((n, i) => i === idx ? { ...cur, bpm: lastBpm } : n) });
  } else {
    ops.push({ t: 'setNotes', notes: [...notes, { type: 'BPM', beat, bpm: lastBpm } as ChartNote] });
  }
  ops.push({ t: 'openBpmEditor', beat, value: String(lastBpm) });
  return ops;
}

/** §4 两击首击挂滑条锚点（清选区，并与 curveDraft 互斥） */
function slideAnchorOps(
  point: SlidePoint,
  curveDraft: CurveDraft | null | undefined,
  clearSel: MatrixOp = { t: 'setSelection', items: [] },
): MatrixOp[] {
  const ops: MatrixOp[] = [{ t: 'setSlideBuffer', point }, clearSel];
  if (curveDraft) ops.push({ t: 'setCurveBuffer', draft: null });
  return ops;
}

/**
 * §4 两击直放的"第二次合法点击"→ 成条/接合。Ctrl+E 无选区档与鼠标两击共用。
 * @param clearSel 成条/取消锚点后清选区的 op（原则 6）；由 clickOps 传入以复用同一实例
 */
export function slideSecondClickOps(
  notes: ChartNote[],
  buf: SlidePoint,
  point: SlidePoint,
  clearSel: MatrixOp = { t: 'setSelection', items: [] },
): MatrixOp[] {
  if (samePos(buf, point)) {
    // 同 beat+subBeat 的两点（**不看 lane**）→ 不成条并清空缓冲。
    // 该分支同时承担两条语义：① bug 32「同位再点 = 取消锚点」；② ADR-0001 §2「禁止横向放置（仅两击直放）」
    // ——同拍不同轨即横向段，在此被拦下（框选组合路径不受此限，见 §4）。
    return [{ t: 'setSlideBuffer', point: null }, clearSel];
  }
  const comb = handleSlideToSlideCombination(notes, [buf, point]);
  if (comb.shouldCombine) return [{ t: 'setNotes', notes: comb.newNotes }, { t: 'setSlideBuffer', point: null }, clearSel];
  const newNotes = [...comb.newNotes];
  // 与 §4 排序规则同口径（beat → subBeat → lane），保证两击次序无关。
  // 候选 4 归一：此前此处内联了一份与 `compareAbsorbable` 逐字相同的比较器，而 §4 锁表锁的是
  // 后者 —— 改了排序规则这里不会红（正是 SlideCombination 注释警告的"锁表锁成死代码"）。
  const [start, end] = [buf, point].sort(compareAbsorbable);
  // clone：start/end 来自 slideBuffer / 落点对象，直接塞进谱面会让 UI 态与历史快照共享同一可变对象
  newNotes.push({ type: 'Slide', connections: [{ ...start }, { ...end }] });
  return [{ t: 'setNotes', notes: newNotes }, { t: 'setSlideBuffer', point: null }, clearSel];
}

/** §4 框选组合 / §3 Ctrl+E 有选区档：吸入键型音符与滑条结点/连接带成条（来源 <2 无事发生）；
 *  组合是一次性动作 → 完成后**清空选区**（§2 原则 4 的例外，三轮修订：来源已消耗、
 *  结果滑条不自动进入选中态，避免"组合后多出选中描边"）；
 *  顺带清两击锚点（其位置可能已被本次组合消耗，保留会产生悬空端点）。
 *  issue 279 / 285 #6：既有段 `spanParams` 由 `combineSelectionIntoSlide` 按源段身份回收。 */
export function combineOps(notes: ChartNote[], items: SelectionItem[]): MatrixOp[] {
  const r = combineSelectionIntoSlide(notes, items);
  if (!r.shouldCombine) return [];
  return [
    { t: 'setNotes', notes: r.newNotes },
    { t: 'setSelection', items: [] },
    { t: 'setSlideBuffer', point: null },
  ];
}

export interface ClickInput {
  tool: MatrixTool;
  notes: ChartNote[];
  /** findItemAt 命中（音符上点击）；空白 = null */
  hit: SelectionItem | null;
  /** snapPos 合法栅格落点（轨道内 ∧ beat ≥ startBeat ∧ ≤谱面末端）；非法 = null（§1"无事发生"） */
  pos: SnapPos | null;
  slideBuffer: SlidePoint | null;
  lastBpm: number;
  clipboard: ChartNote[];
  /**
   * issue 186 / ADR-0023 §4：粘贴的**另一个负载来源** —— 片段。
   * 非 null 时 paste 行改用该片段而非剪贴板（点卡片进态），落点规则一字不改。
   */
  pastePattern?: PatternPasteRequest | null;
  /** 谱面末端（ADR-0005 §5）；issue 73：粘贴按**整组**校验末端，与放置同口径 */
  chartEndBeat: number;
  /** issue 305：显式谱面总时长（秒）；传入时粘贴越界按落子后秒域与区间峰值校验 */
  chartLengthSeconds?: number;
  /** 子拍细分（subBeat 的单位分母）；粘贴的末端校验需要它折算真实拍位 */
  beatDisplay: number;
  /** 当前选区（issue 88 / 254）：命中 ∈ 选区或被子件所属的整条 `{kind:'note'}` 覆盖 → 整片；否则只作用被点那一个 */
  selectedItems: SelectionItem[];
  /** issue 264：noteCode 命中 BPM 时由命中层算出的同位 BPM 组成员下标（≥2 才进组视图） */
  bpmGroupIndexes?: number[];
  /** 曲线草稿与当前配置（curve 行及 execSlide 互斥清理用；slideBuffer 与 curveDraft 互斥，后置者清前者） */
  curveDraft?: CurveDraft | null;
  curveConfig?: CurveConfig | null;
  /** issue 270：镜像模式（缺省 horizontal）；vertical 时镜像行走时间轴镜像 */
  mirror?: MirrorContext | null;
  /** issue 273：左右翻转单端 SP 段的曲线跟随口径（与拖拽 / 幽灵预览同源） */
  stretchCurveOnNodeDrag?: boolean;
}

/** §2 单击矩阵（工具族行 × 音符/空白列）；指针行不走此函数（指针行在画布侧 selectItemAtPoint） */
export function clickOps(input: ClickInput): MatrixOp[] {
  const { tool, notes, hit, pos, slideBuffer, lastBpm, clipboard, pastePattern, chartEndBeat, chartLengthSeconds, beatDisplay, selectedItems } = input;
  const mirror = input.mirror ?? null;
  // §2 原则 6：**非指针态单击画布 = 新意图 → 清空选区**，与落点是否合法、动作是否生效无关
  // （含"点轨道外/谱面末端外"这种非法落点：动作按 §1 无事发生，但选中态照样取消——
  // 用户点了画布，注意力已经转移；选中态留着只是噪音）。
  // 唯一保留选区的例外见原则 6：镜像/粘贴后 = 本次产物、框选批量后、拖拽后、复制后。
  // **issue 88 追加例外**：命中项 ∈ 选区时，这一击被选区消费 → 作用于整片，且**不清**选区
  // （清不清交给动作自身：删除清 / 镜像→选区=产物 / 键型保留 / 组合清）。
  const clearSel: MatrixOp = { t: 'setSelection', items: [] };
  /** issue 88 / 254：命中 ∈ 选区，或子件被 Ctrl+左键的整条 `{kind:'note'}` 覆盖 */
  const hitInSelection = selectionCoversHit(hit, selectedItems);
  // issue 273：只有键型工具真正需要把整条滑条 `{kind:'note'}` 展开成可见结点 + 逻辑段
  //（`keyTargetsFromItems` 会跳过整条滑条）；动作族 / 镜像保留整条身份，防首尾悬空 hidden 漏翻、
  // 选区被拆碎，以及 issue 254 的键型路径回退。
  const actionItems = hitInSelection && isKeyTool(tool)
    ? expandWholeSlideItems(notes, selectedItems)
    : selectedItems;
  // issue 56 Q14=A：点击**已有** BPM 线 = 无效果（BPM 的通路 = 完整框选 / 右键删除 / 沟槽数字就地编辑）。
  // 例外（issue 59 定案）：**删除** = 删除该线；**音符代码** = 打开该 BPM 的代码（走下方 noteCode 行，同结果）。
  // 作用域只到**非放置类**工具：键型 / Slide / 粘贴是栅格位放置，BPM 线不拦放置
  //（否则 lane 0 上恰好有 BPM 的拍就永远放不下音符）。
  if (hit && hitIsBpm(notes, hit)) {
    if (tool === 'delete') return actionOnTargetsOps('delete', notes, resolveActionTargets(hit, selectedItems));
    // issue 256：复制 / 剪切对 BPM 走镜像档（受限：无效果、清选区、不写剪贴板）
    if (tool === 'bpm' || tool === 'mirror' || tool === 'copy' || tool === 'cut') return [clearSel];
  }
  if (isKeyTool(tool)) {
    // issue 88：命中 ∈ 选区 → **与「先切键型工具、再框选」完全同源** —— 直接复用框选矩阵的键型行
    //（`batchApplyKeyType` → ADR-0001 替换规则，含滑条结点拆条 / 端点标记覆盖 / 方向键 length+1 到 3 回 1；
    // 选区按结果 remap 保留）。空 op = 无事发生（不清选区），同样与框选口径一致。
    if (hitInSelection) return boxSelectOps(tool, notes, actionItems);
    // 键型放置：音符/空白两列同格 = 栅格位放置（ADR-0001 由 applyPlacement 处置）
    if (!pos) return [clearSel];
    const r = applyPlacement(notes, { beat: pos.beat, lane: pos.lane, subBeat: 0, tool });
    return r.shouldReplace ? [{ t: 'setNotes', notes: r.newNotes }, clearSel] : [clearSel];
  }
  if (tool === 'bpm') {
    if (!pos) return [clearSel];
    // 放置 → 进入 §5 就地编辑（音符上/空白同左）
    return [...bpmPlaceOps(notes, pos.beat, lastBpm), clearSel];
  }
  if (tool === 'slide') {
    // issue 88（2026-09-11 用户口径修正）：命中 ∈ 选区 → **与「先切 Slide 工具、再框选」完全同源** ——
    // 直接复用框选矩阵 slide 行的同一入口 `combineOps`（§4 组合，**同拍横向合法**，与框选组合一致）。
    // 来源 <2 时 `combineOps` 返回空 → 回落到下面的两击直放（可组合就组合，否则当普通单击）。
    if (hitInSelection) {
      const ops = combineOps(notes, actionItems);
      if (ops.length > 0) return ops;
    }
    // 非法位置点击 = 取消待连接锚点（issue 57 bug2 语义保留）+ 清选区
    if (!pos) return slideBuffer ? [{ t: 'setSlideBuffer', point: null }, clearSel] : [clearSel];
    const point: SlidePoint = { beat: pos.beat, lane: pos.lane, subBeat: 0 };
    // 第一击（挂锚点）同样清选区：与"点轨道外清"保持一致，不留"改不改谱面"的双轨判定；与 curveDraft 互斥
    if (!slideBuffer) return slideAnchorOps(point, input.curveDraft, clearSel);
    return slideSecondClickOps(notes, slideBuffer, point, clearSel);
  }
  if (tool === 'curve') {
    return curveToolClickOps(input, clearSel);
  }
  if (tool === 'paste') {
    // §2.1：粘贴作用于位置 —— 剪贴板组的包围盒左上角对齐到该落点（锚点语义归 shiftGroupToAnchor）。
    // 持工具态**驻留**（矩阵只产出 op，不清 armedTool）→ 连续粘贴；粘贴产物成为新选区。
    if (!pos) return [clearSel]; // 非法落点：只清选区（§2 原则 6）
    // issue 186：负载来源有两个 —— 剪贴板（工具轨 / 快捷键）或某个片段（点卡片）。
    // 两者走**同一条 paste 行**：锚点、lane 夹取、越末端整组拒绝、同拍原位替换全在 pasteChartNotes 里，
    // 片段侧只多一步"要不要连 BPM 一起构造"（ADR-0023 §2）。
    const payload = pastePattern
      ? buildPatternPastePayload(pastePattern, { anchorBeat: pos.beat, targetNotes: notes, beatDisplay })
      : clipboard;
    if (payload.length === 0) return [clearSel]; // 空剪贴板 / 空片段：只清选区
    // 选区 = 实际写入/改动的下标（重叠替换与拆条会让下标不连续，不能用 newStartIndex+i）
    const { newNotes, written, rejected } = pasteChartNotes(notes, payload, pos.beat, pos.lane,
      { chartEndBeat, beatDisplay, chartLengthSeconds });
    // issue 73 / 304：整组越出谱面末端 → 拒绝整组（清选区，不写谱面，弹越界提示）
    if (rejected === 'past-end') {
      return [clearSel, { t: 'toast', key: 'pasteToast.pastEnd', tone: 'warn' }];
    }
    if (rejected) return [clearSel];
    // BPM / System 不进选区（issue 71）：剪贴板里本来就没有它们，但片段粘贴会把 BPM 一起写进去
    const items = written
      .filter(i => isSelectableNote(newNotes[i]))
      .map(i => ({ kind: 'note' as const, noteIndex: i }));
    const ops: MatrixOp[] = [{ t: 'setNotes', notes: newNotes }, { t: 'setSelection', items }];
    const toast = resolvePasteWarning(notes, newNotes, written, pos.beat, beatDisplay);
    if (toast) ops.push({ t: 'toast', key: toast.key, tone: toast.tone });
    return ops;
  }
  if (tool === 'noteCode') {
    // §3「音符代码」：点音符 = 打开该音符/结点的代码（点击优先于选区，粒度沿用 findItemAt）；
    // **并清空选区**（issue 83，2026-09-11 用户重新定案：noteCode 不再是 §2 原则 6 的例外 ——
    // 用户点了画布，注意力就已转移，上一个工具留下的选中态继续亮着是噪音；
    // 尤其"选中 A → 切音符代码 → 点 B"时，A 的选中框还挂在那儿）。
    // 点空白 / 轨道外（无命中）同样清选区（原则 6：与动作是否生效无关）。
    if (!hit) return [clearSel];
    // issue 264：同位 BPM 组 ≥2 条 → 打开中间层组视图（成员由命中层按虚拟 Y 键算出）；单条 / 未带组字段维持旧口径
    const bpmGroup = input.bpmGroupIndexes;
    if (bpmGroup && bpmGroup.length >= 2 && bpmGroup.includes(hit.noteIndex) && hitIsBpm(notes, hit)) {
        return [{ t: 'openBpmGroupCode', memberIndexes: bpmGroup }, clearSel];
    }
    // §4（issue 93）：多段滑条的「段」/中间结点 = 子段视图（target 带 span）——点段默认子段视图、
    // 点中间结点默认结点视图（面包屑多一档"子段代码"可点）。单段滑条（A—B / A—H—B）维持旧口径：
    // region 回退整条、结点走结点视图（单段的"段视图"与整条层内容相同，隐藏子段层）。端点 = 结点视图。
    return [{ t: 'openNoteCode', target: noteCodeTargetForHit(notes, hit) }, clearSel];
  }
  if (isActionTool(tool)) {
    // 音符 = 选中并立即执行（Model A，ADR-0002 §3.2）；
    // issue 88：命中 ∈ 选区 → **与「先切动作工具、再框选」完全同源** —— 复用框选矩阵的删除/镜像行；
    // 命中在选区外 → 只作用被点那一个（现状）。
    // 空白（轨道内）与轨道**外**（落点非法）**一律清选区**（issue 83，2026-09-11 扩订）：
    // 旧口径只有"落点非法才清"，于是"点轨道内空白"成了双轨 —— 按用户口径，点了画布
    // 注意力就已转移，与动作是否生效、落点是否合法都无关。
    if (!hit) return [clearSel];
    // issue 270 §6/§7：上下镜像态点击滑条 = 整条归属（与 issue 88 同源，但先按整条规范化选区）
    if (tool === 'mirror' && mirror?.mode === 'vertical') {
      const targets = verticalMirrorTargets(notes, hit, selectedItems);
      if (!targets) return [clearSel];
      return boxSelectOps(tool, notes, targets, [], null, beatDisplay, mirror);
    }
    // issue 273：左右镜像的点击目标与悬停预览同源 —— 命中 ∈ 选区 → 整片，
    // 且保留 `{kind:'note'}` 不展开（首尾悬空 hidden 同步翻转）。
    if (tool === 'mirror') {
      const targets = horizontalMirrorTargets(notes, hit, selectedItems);
      if (!targets) return [clearSel];
      return boxSelectOps(tool, notes, targets, [], null, beatDisplay, mirror, input.stretchCurveOnNodeDrag);
    }
    if (hitInSelection) {
      return boxSelectOps(tool, notes, actionItems, [], null, beatDisplay, mirror, input.stretchCurveOnNodeDrag);
    }
    return actionOnTargetsOps(tool, notes, [hit], {
      beatDisplay, stretchCurveOnNodeDrag: input.stretchCurveOnNodeDrag,
    });
  }
  return [];
}

/**
 * §2 框选矩阵（工具族 → 松手动作）；指针行不走此函数
 * @param bpmInBox 被框"整条覆盖"的 BPM 线（画布侧 `computeBpmLinesInBox` 单独收集）。
 *   issue 71：BPM **不进选区**，但删除工具的框选是批量执行而非建选区 → 仍按此集合删除。
 * @param curveConfig 曲线工具配置（验收反馈 #7 / issue 279：curve 行 = 按选区精确粒度应用，需要它派生参数）
 */
export function boxSelectOps(
  tool: MatrixTool,
  notes: ChartNote[],
  items: SelectionItem[],
  bpmInBox: readonly SelectionItem[] = [],
  curveConfig?: CurveConfig | null,
  beatDisplay?: number,
  mirror?: MirrorContext | null,
  /** issue 273：左右翻转单端 SP 段跟随口径（与拖拽 / 幽灵预览同源） */
  stretchCurveOnNodeDrag?: boolean,
): MatrixOp[] {
  if (isKeyTool(tool)) {
    // 框内音符逐个应用 ADR-0001 替换规则；可替换换型、不可替换跳过；原则4：批量后选区保留
    const r = batchApplyKeyType(notes, keyTargetsFromItems(notes, items), tool);
    return r.shouldReplace
      ? [{ t: 'setNotes', notes: r.newNotes }, { t: 'setSelection', items: remapSelection(notes, items, r.newNotes) }]
      : [];
  }
  // §3：「音符代码」= **不可框选**（画布侧按下拖拽根本不启动框选；此处兜底为无效果）
  if (tool === 'noteCode') return [];
  // §2 框选矩阵 BPM 格（issue 71 修订）：BPM 线**不入选**（不是音符，选中无意义），
  // 故 BPM 工具框选 = 无效果。它对框选生效的唯一通路是下面 delete 行的 `bpmInBox`。
  if (tool === 'bpm') return [];
  // issue 72：粘贴态在画布侧**根本不启动框选**（`canStartMarquee`），此处只是兜底无效果
  if (tool === 'paste') return [];
  if (tool === 'slide') return combineOps(notes, items); // §4 组合成滑条
  // issue 09 验收反馈 #7：曲线工具态框选（Shift+拖）= 按选区精确粒度应用当前曲线配置
  // （issue 279：≥2 来源先组合并保参，未选中既有段保形保参）
  // （配置/beatDisplay 缺席时兜底退回纯组合，与 S2 口径一致）
  if (tool === 'curve') {
    if (curveConfig && beatDisplay !== undefined) {
      return curveBoxOps(notes, items, curveConfig, beatDisplay);
    }
    return combineOps(notes, items);
  }
  if (tool === 'delete') {
    // issue 71 例外（用户拍板 A）：删除是"批量执行"不是建选区 → 被整条框住的 BPM 线照删。
    // 它不进选区，故只在删除目标集合里合并一次（去重，防与 items 重复）。
    const targets = [...items];
    for (const b of bpmInBox) {
      if (!targets.some(t => sameSelectionItem(t, b))) targets.push(b);
    }
    if (targets.length === 0) return [];
    return [{ t: 'setNotes', notes: deleteSelection(notes, targets) }, { t: 'setSelection', items: [] }];
  }
  if (items.length === 0) return [];
  if (tool === 'mirror') {
    // mirror：拖拽期间预览（渲染器），松手立即执行（§2"无需二次确认"）
    if (mirror?.mode === 'vertical') {
      // issue 270：上下翻转 = 时间轴镜像；空操作 / < 0 拒绝不发 setNotes（防作废 pristine）
      return verticalMirrorOps(notes, items, beatDisplay ?? 4, mirror.isBeforeOrigin);
    }
    // issue 273：空操作（含第 3 轨自对称）只回写选区，不发 setNotes（防作废 pristine）
    return horizontalMirrorOps(notes, items, { beatDisplay: beatDisplay ?? 4, stretchCurveOnNodeDrag });
  }
  if (tool === 'copy' || tool === 'cut') return actionOnTargetsOps(tool, notes, items);
  return [];
}

/**
 * 动作族作用于单个条目（= 原 editToolAction 的纯函数化，Model A）。
 * 导出供**右键删除**复用（issue 70）：右键此前绕过本矩阵直连 deleteSelection，
 * 与「删除工具点音符」是同一语义的两份实现。两类调用方的差异只在于画布侧
 * 是否额外清理悬垂 UI 态（Slide 锚点 / BPM 就地编辑框）——那是 UI 态，不进矩阵。
 */
/**
 * issue 88 / 254 / 285 #4：单击的**目标集合** —— 供删除路径（右键点删 / 删除工具点 BPM 线）使用。
 * 命中项 ∈ 当前选区（含被整条 `{kind:'note'}` 覆盖的子件）→ 作用于**整片选区**（保留 `{kind:'note'}`
 * 原样，不展开成子件——全 hidden 退化滑条才不会被展开成空数组）；否则只作用于被点那一个（issue 83）。
 *
 * 这是 §2 原则 6「非指针态单击 = 清选区」的**新例外**：这一击被选区消费 → 不清，
 * 清不清由动作自身决定（删除清 / 镜像→ 选区 = 镜像产物 / 键型保留 / 组合清）。
 */
export function resolveActionTargets(
  hit: SelectionItem | null,
  selectedItems: readonly SelectionItem[],
): SelectionItem[] {
  if (!hit) return [];
  if (!selectionCoversHit(hit, selectedItems)) return [hit];
  return [...selectedItems];
}

/** 动作族作用于一组目标条目（删除 / 剪切 → 清选区；镜像 / 复制 → 选区 = 本次产物） */
export function actionOnTargetsOps(
  tool: MatrixActionTool,
  notes: ChartNote[],
  targets: SelectionItem[],
  /** issue 273：左右镜像的段曲线跟随口径（其它动作族不使用） */
  mirrorOptions?: Partial<HorizontalMirrorOptions>,
): MatrixOp[] {
  if (targets.length === 0) return [];
  if (tool === 'delete') return [{ t: 'setNotes', notes: deleteSelection(notes, targets) }, { t: 'setSelection', items: [] }];
  if (tool === 'copy') {
    return [{ t: 'setClipboard', notes: copySelection(notes, targets) }, { t: 'setSelection', items: targets }];
  }
  if (tool === 'cut') {
    const { clipboard, newNotes } = cutSelection(notes, targets);
    return [
      { t: 'setNotes', notes: newNotes },
      { t: 'setClipboard', notes: clipboard },
      { t: 'setSelection', items: [] },
    ];
  }
  return horizontalMirrorOps(notes, targets, {
    beatDisplay: mirrorOptions?.beatDisplay ?? 4,
    stretchCurveOnNodeDrag: mirrorOptions?.stretchCurveOnNodeDrag,
  });
}

/** 左右翻转的 op 拼装（单击 / 框选 / Ctrl+Q 共用）：空操作不产出 setNotes（保住 pristine） */
function horizontalMirrorOps(
  notes: ChartNote[],
  items: SelectionItem[],
  options: HorizontalMirrorOptions,
): MatrixOp[] {
  const r = horizontalMirrorSelection(notes, items, options);
  const ops: MatrixOp[] = [{ t: 'setSelection', items: r.selection }];
  if (r.changed) ops.push({ t: 'setNotes', notes: r.notes });
  return ops;
}

/**
 * 动作族执行键（Ctrl+C / X / T / Q / K）的统一输入（issue 281 / ADR-0008 §3）。
 * 有选区（`selectedItems.length > 0`）→ 作用于选区并**忽略 `hit`**；
 * 无选区 → 回落到光标悬停对象 `hit`，且**不写回选区**（`selectedItems` 保持 `[]`，不发 `setSelection`）。
 */
export interface ExecActionInput {
  notes: ChartNote[];
  selectedItems: SelectionItem[];
  /** 画布现取的 `hoverItem`；null = 无悬停 → 无事发生 */
  hit?: SelectionItem | null;
}

/** 无选区回落时，命中对象是否可被动作族消费（`System` / `Opaque` 永不可；`BPM` 仅删除放行） */
const isActionableHit = (
  notes: readonly ChartNote[],
  hit: SelectionItem | null,
  allowBpm: boolean,
): hit is SelectionItem => {
  if (!hit) return false;
  const n = notes[hit.noteIndex];
  if (!n || n.type === 'System' || n.type === 'Opaque') return false;
  return allowBpm || n.type !== 'BPM';
};

/**
 * issue 273 §修法 3 + issue 281：`Ctrl+Q`（`execMirror`）——左右翻转。
 * 有选区 → 翻转选区（空操作只回写选区，不产出 setNotes）；无选区 → 按 issue 281 回落到
 * 光标悬停对象 `hit`（粒度沿用 `hoverItem`：支持 `slideNode` / `slideRegion` 局部），
 * 仅实际变化时产出 setNotes，**不产出 setSelection**（选区保持为空，支持连续悬停执行）。
 * 经画布注入 `beatDisplay` 与 `settings.display.stretchCurveOnNodeDrag`，与单击 / 框选走同一矩阵 op 入口。
 */
export function execMirrorOps(input: {
  notes: ChartNote[];
  selectedItems: SelectionItem[];
  beatDisplay: number;
  stretchCurveOnNodeDrag?: boolean;
  /** issue 281：无选区时回落的光标悬停对象（有选区时忽略） */
  hit?: SelectionItem | null;
}): MatrixOp[] {
  const options: HorizontalMirrorOptions = {
    beatDisplay: input.beatDisplay,
    stretchCurveOnNodeDrag: input.stretchCurveOnNodeDrag,
  };
  if (input.selectedItems.length > 0) {
    return horizontalMirrorOps(input.notes, input.selectedItems, options);
  }
  const targets = horizontalMirrorTargets(input.notes, input.hit ?? null, []);
  if (!targets) return [];
  const r = horizontalMirrorSelection(input.notes, targets, options);
  return r.changed ? [{ t: 'setNotes', notes: r.notes }] : [];
}

export function actionOnItemOps(tool: 'delete' | 'mirror', notes: ChartNote[], hit: SelectionItem): MatrixOp[] {
  return actionOnTargetsOps(tool, notes, [hit]);
}

/**
 * issue 270 §3 + issue 281：`Ctrl+K`（`execMirrorVertical`）——上下翻转。
 * 有选区 → 对选区执行（与画布单击 / 框选同源：产物选区把完整覆盖的滑条折叠为整条 `{kind:'note'}`）；
 * 无选区 → 按 issue 281 回落到 `hit`，经 `verticalMirrorTargets` 规范化为**整对象级**
 * （悬停滑条任意可见结点或段带 = 整条翻转），仅实际变化时产出 setNotes、**不产出 setSelection**。
 * 空操作 / `< 0` 拒绝 / 单颗点音符 / BPM 线 → 不产出 setNotes（不作废 `chartCodeFidelity.pristine`）。
 */
export function execMirrorVerticalOps(input: {
  notes: ChartNote[];
  selectedItems: SelectionItem[];
  beatDisplay: number;
  isBeforeOrigin?: (beat: number) => boolean;
  /** issue 281：无选区时回落的光标悬停对象（有选区时忽略） */
  hit?: SelectionItem | null;
}): MatrixOp[] {
  if (input.selectedItems.length > 0) {
    return verticalMirrorOps(input.notes, input.selectedItems, input.beatDisplay, input.isBeforeOrigin);
  }
  const targets = verticalMirrorTargets(input.notes, input.hit ?? null, []);
  if (!targets) return [];
  const r = timeMirrorSelection(input.notes, targets, {
    beatDisplay: input.beatDisplay,
    isBeforeOrigin: input.isBeforeOrigin,
  });
  return r.changed ? [{ t: 'setNotes', notes: r.notes }] : [];
}

/** 上下翻转的 op 拼装（框选 / Ctrl+K 共用）：空操作不产出 setNotes */
function verticalMirrorOps(
  notes: ChartNote[],
  items: SelectionItem[],
  beatDisplay: number,
  isBeforeOrigin?: (beat: number) => boolean,
): MatrixOp[] {
  const r = timeMirrorSelection(notes, items, { beatDisplay, isBeforeOrigin });
  const ops: MatrixOp[] = [{ t: 'setSelection', items: r.selection }];
  if (r.changed) ops.push({ t: 'setNotes', notes: r.notes });
  return ops;
}

/**
 * issue 281 / ADR-0008 §3：`Ctrl+T`（`execDelete`）——删除。
 * 有选区 → 删选区并清空选区（与原 `EditingProvider.deleteSelected` 同口径）；
 * 无选区 → 删除光标悬停对象 `hit`（粒度沿用 `hoverItem`：`slideNode` 删中间结点 = 原位转 hidden、
 * `slideRegion` = 拆段/清 hidden），**不产出 setSelection**（选区保持为空）。
 * `hit` 为 BPM 线时照删（普通态 `hoverItem` 本就跳过 BPM，仅删除态 / 右键亮红时可达）；
 * `System` / `Opaque` 静默拦截。
 */
export function execDeleteOps(input: ExecActionInput): MatrixOp[] {
  if (input.selectedItems.length > 0) return actionOnTargetsOps('delete', input.notes, input.selectedItems);
  const hit = input.hit ?? null;
  if (!isActionableHit(input.notes, hit, true)) return [];
  return [{ t: 'setNotes', notes: deleteSelection(input.notes, [hit]) }];
}

/**
 * issue 281 / ADR-0008 §3：`Ctrl+C`（`execCopy`）——复制。
 * 有选区 → 复制选区（选区保留为本次产物，与原 `EditingProvider.copy` 同口径）；
 * 无选区 → 复制光标悬停对象 `hit`，仅产出 `setClipboard`、**不产出 setSelection**。
 * `BPM` / `System` / `Opaque` 静默拦截（剪贴板保持纯净，与框选隔离同口径）。
 */
export function execCopyOps(input: ExecActionInput): MatrixOp[] {
  if (input.selectedItems.length > 0) return actionOnTargetsOps('copy', input.notes, input.selectedItems);
  const hit = input.hit ?? null;
  if (!isActionableHit(input.notes, hit, false)) return [];
  const clipboard = copySelection(input.notes, [hit]);
  return clipboard.length > 0 ? [{ t: 'setClipboard', notes: clipboard }] : [];
}

/**
 * issue 281 / ADR-0008 §3：`Ctrl+X`（`execCut`）——剪切。
 * 有选区 → 剪切选区并清空选区（与原 `EditingProvider.cut` 同口径）；
 * 无选区 → 剪切光标悬停对象 `hit`，产出 `setNotes` + `setClipboard`，**不产出 setSelection**。
 * `BPM` / `System` / `Opaque` 静默拦截（不移除、不写剪贴板）。
 */
export function execCutOps(input: ExecActionInput): MatrixOp[] {
  if (input.selectedItems.length > 0) return actionOnTargetsOps('cut', input.notes, input.selectedItems);
  const hit = input.hit ?? null;
  if (!isActionableHit(input.notes, hit, false)) return [];
  const { clipboard, newNotes } = cutSelection(input.notes, [hit]);
  if (clipboard.length === 0) return [];
  return [{ t: 'setNotes', notes: newNotes }, { t: 'setClipboard', notes: clipboard }];
}

export interface ExecInput {
  notes: ChartNote[];
  selectedItems: SelectionItem[];
  /** 谱面光标；null = 光标不在画布 → 无事发生（§3）。
   *  候选 3：由调用方按当前 viewport **现算**传入，不接受缓存值（缓存会在滚动/缩放后落到旧拍）。 */
  cursor: SnapPos | null;
  slideBuffer: SlidePoint | null;
  /** 挂起的曲线草稿（Ctrl+E 挂 slideBuffer 时用于互斥清理） */
  curveDraft?: CurveDraft | null;
  lastBpm: number;
  chartEndBeat: number;
  /** issue 279：组合保参的段端点签名子拍细分（Ctrl+E 组合档透传；缺省 4） */
  beatDisplay?: number;
}

/** §3 Ctrl+E：有选区 → 组合（<2 无事发生，不落两击档）；无选区 → 光标处临时端点（与鼠标两击共用 buffer） */
export function execSlideOps(input: ExecInput): MatrixOp[] {
  const { notes, selectedItems, cursor, slideBuffer, chartEndBeat } = input;
  if (selectedItems.length > 0) return combineOps(notes, selectedItems);
  if (!cursor || cursor.beat > chartEndBeat + 1e-6) return [];
  const point: SlidePoint = { beat: cursor.beat, lane: cursor.lane, subBeat: 0 };
  // 与 clickOps 同口径：挂锚点也清选区（§2 原则 6），且与 curveDraft 互斥
  if (!slideBuffer) return slideAnchorOps(point, input.curveDraft);
  return slideSecondClickOps(notes, slideBuffer, point);
}

/** §3 Ctrl+`：光标处放置 BPM 线 → 就地编辑；光标不在画布 = 无事发生 */
export function execBpmOps(input: ExecInput): MatrixOp[] {
  const { notes, cursor, lastBpm, chartEndBeat } = input;
  if (!cursor || cursor.beat > chartEndBeat + 1e-6) return [];
  // §2 原则 6：执行键与单击同语义 → 放置后清选区
  return [...bpmPlaceOps(notes, cursor.beat, lastBpm), { t: 'setSelection', items: [] }];
}
