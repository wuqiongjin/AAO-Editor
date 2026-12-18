// 曲线工具深模块（issue 136 / ADR-0009 §3）：配置、草稿、两击/框选/执行键/点段重应用、带组合落子。
// 烘焙仍在 SpanCurve（hidden 采样点是唯一真相）。矩阵只调度持工具态行。
// 单击选区内走曲线框选行（组合 / 子段精确应用）；框选与执行键有选区同 `curveBoxOps`（issue 279）。
import type { ChartNote, ConnectionNote, SelectionItem, SlideNote, LongNote, SpanParam, TemplateExtraValue } from '../types';
import { removeOverlappedNotes } from './NoteReplacementRules';
import { connEqual, noteEqual } from './NotesEqual';
import {
  carriedSpanParams, combineSelectionGhost, combineSelectionIntoSlide, compareAbsorbable,
  mergeChainWithSources, packSlideSpanParams, resolveIntactSpans, type NodeSource, type SpanOrigin,
} from './SlideCombination';
import type { CurveApplyTarget } from './CurveApplySession';
import { isSlideLike, slideSpans, regionIdentity } from './SlideSegments';
import {
  applyParamToSelectedSpans, applyTemplateToSpan, bakeSpanPoints, connTrueBeat,
} from './SpanCurve';
import { CURVE_PRECISIONS, EASING_FAMILIES, EASING_TYPES, type CurvePrecision, type EasingFamily, type EasingType } from './Easing';
import {
  TEMPLATE_BASELINE_RANGE, TEMPLATE_CATEGORIES, TEMPLATE_DENSITY_RANGE, TEMPLATE_ENVELOPES, TEMPLATE_SCALE_RANGE,
  clampTemplateNumber, shapeTemplateById, snapTemplateRangeValue, stripDefaultTemplateExtra,
  templateSupportsAmplitude, templateSupportsBaseline, templateSupportsEnvelope, templateSupportsMirror,
  type ShapeTemplate, type TemplateEnvelope,
} from './ShapeTemplates';
import {
  clickOps,
  combineOps,
  selectionCoversHit,
  type ExecInput,
  type MatrixOp,
  type SlidePoint,
  type SnapPos,
} from './ToolActionMatrix';

export const TEMPLATE_PARAM_MODES = ['preset', 'free'] as const;
export type TemplateParamMode = (typeof TEMPLATE_PARAM_MODES)[number];

/** 模板页分类筛选的白名单（`all` + 内置分类，单一来源）；issue 242 起随 `settings.curve` 持久化。
 *  从 `TEMPLATE_CATEGORIES` 派生而不是手抄一遍：加一档分类时 Tab 与归一化必须同时认它，
 *  否则新 Tab 点下去的值会被 `pickEnum` 当场丢掉、界面弹回「全部」。 */
export const TEMPLATE_CATEGORY_FILTERS = ['all', ...TEMPLATE_CATEGORIES] as const;
export type TemplateCategoryFilter = (typeof TEMPLATE_CATEGORY_FILTERS)[number];

/** 「上次选用的模板」的出厂回落（issue 242）。沿用旧面板 ref 的 `s-curve`：
 *  它是最接近出厂缓动（Sine / In）的平滑形状，首次切到模板页不会跳到突兀的形态。 */
export const DEFAULT_LAST_TEMPLATE_ID = 's-curve';

/** 曲线工具当前配置（issue 114 起持久化于 `settings.curve`，全局一份、跨会话沿用；放置与段重应用共用）。
 *  `templateId` 非空 = 形状模板优先（ADR-0009 §2 三来源之三），缓动三字段被忽略。 */
export interface CurveConfig {
  family: EasingFamily;
  type: EasingType;
  precision: CurvePrecision;
  templateId?: string | null;
  templateParamMode?: TemplateParamMode;
  templateMirrored?: boolean;
  templateScale?: number;
  templateDensity?: number;
  /** 振荡基线百分比（-200…200，步长 5）：与偏向/幅度/段密同层的**跨模板通用单值**，
   *  切模板不归零；仅声明了 `baseline` 的模板生效。 */
  templateBaseline?: number;
  /** 通用包络（`flat` / `fade-out` / `fade-in`）：与偏向/幅度/段密/基线同层的**跨模板通用单值**，
   *  切模板不归零；仅无内置固定包络的周期/面筋/锁链模板生效。 */
  templateEnvelope?: TemplateEnvelope;
  templateExtras?: Record<string, Record<string, TemplateExtraValue>>;
  /** 模板页的分类筛选（issue 242）：只影响浏览，不改生效模板；跨会话忠实恢复上次点击的分类 */
  templateCategory?: TemplateCategoryFilter;
  /** 上次选用的模板 ID（issue 242）：缓动页把 `templateId` 摘成 null 后，靠它把模板页恢复回来 */
  lastTemplateId?: string;
}

/**
 * 曲线工具出厂默认（issue 114 定案：默认缓动型由 `inOut` 改为 `in`；issue 235 追加模板三正交默认；issue 241 追加参数模式默认 `'preset'`；
 * issue 242 追加分类筛选与上次模板）。
 * 放本模块——`AppSettings` 需要它做持久化归一化，且不依赖任何 Provider。
 */
export const DEFAULT_CURVE_CONFIG: CurveConfig = {
  family: 'sine',
  type: 'in',
  precision: 16,
  templateId: null,
  templateParamMode: 'preset',
  templateMirrored: false,
  templateScale: 1,
  templateDensity: 1,
  templateBaseline: 0,
  templateEnvelope: 'flat',
  templateCategory: 'all',
  lastTemplateId: DEFAULT_LAST_TEMPLATE_ID,
};

const pickEnum = <T,>(allowed: readonly T[], raw: unknown, fallback: T): T =>
  allowed.includes(raw as T) ? (raw as T) : fallback;

/** 只把「普通对象」当记录看：数组 / null / 标量一律视为缺失 */
const asRecord = (raw: unknown): Record<string, unknown> | undefined =>
  raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;

/** 能解析到现存内置模板的 ID 才算数（模板库改名 / 删项后老设置不该带出幽灵 id） */
function validTemplateId(raw: unknown): string | null {
  return typeof raw === 'string' && shapeTemplateById(raw) ? raw : null;
}

/**
 * 「上次选用的模板」的唯一解析口径（面板与归一化共用）：
 * 显式记忆 > 当前生效模板 > 出厂回落。
 * 中间一档是 242 之前落盘设置的迁移——那时只有 `templateId`，它同时就是"上次选用的"，
 * 漏了它会让升级后第一次「缓动 → 模板」把用户的形状悄悄换成 S 形。
 * 入参收 `unknown`：这里读的就是持久化原值，脏值由本函数自己筛。
 */
export function resolveLastTemplateId(raw: {
  lastTemplateId?: unknown;
  templateId?: unknown;
}): string {
  return validTemplateId(raw.lastTemplateId) ?? validTemplateId(raw.templateId) ?? DEFAULT_LAST_TEMPLATE_ID;
}

function normalizeTemplateExtras(
  raw: unknown,
): Record<string, Record<string, TemplateExtraValue>> | undefined {
  const extras = asRecord(raw);
  if (!extras) return undefined;
  const out: Record<string, Record<string, TemplateExtraValue>> = {};
  for (const [tplId, tplRaw] of Object.entries(extras)) {
    const tp = shapeTemplateById(tplId);
    const ownRaw = asRecord(tplRaw);
    if (!tp || !tp.extraParams?.length || !ownRaw) continue;
    // extras 只承载模板自有语义：基线与包络的旧/脏键在此剔除（迁移/单值见 resolveTemplateBaseline & templateEnvelope）
    const own = { ...ownRaw };
    delete own.baseline;
    delete own.envelope;
    const cleaned = stripDefaultTemplateExtra(tp, own);
    if (cleaned) out[tplId] = cleaned;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * 振荡基线归一化：显式字段（跨模板单值）优先；缺省时兼容旧设置里按模板记的
 * `templateExtras[模板].baseline`——当前模板的记忆值优先，其次按对象键序取第一个非零值。
 */
function resolveTemplateBaseline(
  explicit: unknown,
  rawExtras: unknown,
  templateId: string | null,
): number {
  const fallback = TEMPLATE_BASELINE_RANGE.defaultValue;
  if (typeof explicit === 'number' && Number.isFinite(explicit)) {
    return snapTemplateRangeValue(explicit, TEMPLATE_BASELINE_RANGE);
  }
  const extras = asRecord(rawExtras);
  if (!extras) return fallback;
  const baselineOf = (tplId: string): number | undefined => {
    const val = asRecord(extras[tplId])?.baseline;
    return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
  };
  const current = templateId ? baselineOf(templateId) : undefined;
  if (current !== undefined && current !== fallback) {
    return snapTemplateRangeValue(current, TEMPLATE_BASELINE_RANGE);
  }
  for (const tplId of Object.keys(extras)) {
    const val = baselineOf(tplId);
    if (val !== undefined && val !== fallback) {
      return snapTemplateRangeValue(val, TEMPLATE_BASELINE_RANGE);
    }
  }
  return fallback;
}

/**
 * 持久化归一化（白名单校验 + 缺字段回落）：老设置文件没有 `curve` 段、或存了已下线的模板 id
 * / 非法枚举时，一律回落到出厂默认的那一项，绝不把脏值带进运行时。
 */
export function normalizeCurveConfig(raw: unknown): CurveConfig {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_CURVE_CONFIG;
  const templateId = validTemplateId(o.templateId);
  const templateExtras = normalizeTemplateExtras(o.templateExtras);
  return {
    family: pickEnum(EASING_FAMILIES, o.family, d.family),
    type: pickEnum(EASING_TYPES, o.type, d.type),
    precision: pickEnum(CURVE_PRECISIONS, o.precision, d.precision),
    templateId,
    templateParamMode: pickEnum(TEMPLATE_PARAM_MODES, o.templateParamMode, d.templateParamMode ?? 'preset'),
    templateMirrored: typeof o.templateMirrored === 'boolean' ? o.templateMirrored : false,
    templateScale: clampTemplateNumber(o.templateScale, TEMPLATE_SCALE_RANGE, 1),
    templateDensity: clampTemplateNumber(o.templateDensity, TEMPLATE_DENSITY_RANGE, 1),
    templateBaseline: resolveTemplateBaseline(o.templateBaseline, o.templateExtras, templateId),
    templateEnvelope: pickEnum(TEMPLATE_ENVELOPES, o.templateEnvelope, 'flat'),
    templateCategory: pickEnum(TEMPLATE_CATEGORY_FILTERS, o.templateCategory, 'all'),
    lastTemplateId: resolveLastTemplateId({ lastTemplateId: o.lastTemplateId, templateId }),
    ...(templateExtras ? { templateExtras } : {}),
  };
}

/**
 * 配置 → 模板额外参数视图：面板 / 摘要 / SVG 预览与段参数共用同一份取值口径。
 * 振荡基线与通用包络是跨模板通用单值，在此投影成 `extra.baseline` / `extra.envelope`；
 * 模板自有项（如 `pulsePos`、`pulseWidth`、`waveShape`）原样透传。
 * 未声明对应能力的模板不注入对应键。
 */
export function curveConfigExtraView(
  template: ShapeTemplate,
  config: CurveConfig,
): Record<string, TemplateExtraValue> | undefined {
  const own = config.templateExtras?.[template.id];
  const needsBaseline = templateSupportsBaseline(template);
  const needsEnvelope = templateSupportsEnvelope(template);
  if (!needsBaseline && !needsEnvelope) return own;
  return {
    ...own,
    ...(needsBaseline ? { baseline: config.templateBaseline ?? TEMPLATE_BASELINE_RANGE.defaultValue } : {}),
    ...(needsEnvelope ? { envelope: config.templateEnvelope ?? 'flat' } : {}),
  };
}

/** 配置 → 段参数（模板优先；S4 起放置/重应用/预览三路共用，保证"所见即所得"） */
export const spanParamFromCurveConfig = (config: CurveConfig): SpanParam => {
  if (!config.templateId) {
    return { kind: 'easing', family: config.family, type: config.type, precision: config.precision };
  }
  const tp = shapeTemplateById(config.templateId);
  const param: SpanParam = {
    kind: 'template',
    templateId: config.templateId,
    precision: config.precision,
  };
  if (!tp || templateSupportsMirror(tp)) {
    if (config.templateMirrored) param.mirrored = true;
  }
  if (!tp || templateSupportsAmplitude(tp)) {
    if (config.templateScale && config.templateScale !== 1) param.amplitudeScale = config.templateScale;
  }
  if (!tp || tp.adjustableDensity) {
    if (config.templateDensity && config.templateDensity !== 1) param.densityScale = config.templateDensity;
  }
  if (tp) {
    // 段上仍写 `extra.baseline` / `extra.envelope`：烘焙与旧谱读取只认段参数，配置层单值在此投影
    const extra = stripDefaultTemplateExtra(tp, curveConfigExtraView(tp, config));
    if (extra) param.extra = extra;
  }
  return param;
};

/** 曲线工具链式草稿：可见锚点序列 + 各段参数 + 首段落地后的滑条下标（完整性检查用） */
export interface CurveDraft {
  points: SlidePoint[];
  params: Record<number, SpanParam>;
  /** 首段写入 notes 的下标；null = 尚未落子（第一击前的锚点态） */
  noteIndex: number | null;
}

const samePos = (a: SlidePoint, b: SlidePoint) =>
  a.beat === b.beat && (a.subBeat || 0) === (b.subBeat || 0);

/**
 * **带组合的滑条落子**（issue 09 三/四轮，两击直放与画笔落子共用）：复用普通滑条的
 * `removeOverlappedNotes`（端点覆盖键型音符）+ `mergeChainWithSlides`（链端与既有滑条头/尾
 * 相接 = 合并，双向级联）；链自身的可见端点为 [start, end]，`hidden` 为调用方预烘焙的段内
 * 采样点（两击 = 缓动/模板烘焙；画笔 = 轨迹采样，可倒序反转后传入）；`param` = 新段参数
 * （画笔自由段传 null）。被消耗滑条的既有段参数按**源段身份（`resolveIntactSpans`）**找回（合并后序数平移与同位重合不影响
 * 源段匹配），被插断或修改的段退化为自由段。端点不相接任何滑条 = 独立新滑条（重叠位置合法）。
 * @returns 落子后的完整音符数组（合并结果写回首条被消耗滑条原下标，与普通两击路径同口径）
 */
export function placeSpanWithCombination(
  notes: ChartNote[],
  start: { beat: number; lane: number; subBeat?: number },
  end: { beat: number; lane: number; subBeat?: number },
  hidden: ConnectionNote[],
  param: SpanParam | null,
): ChartNote[] {
  const work = [...notes];
  removeOverlappedNotes(work, start);
  removeOverlappedNotes(work, end);
  const chain: ConnectionNote[] = [
    { beat: start.beat, lane: start.lane, subBeat: start.subBeat || 0 },
    ...hidden,
    { beat: end.beat, lane: end.lane, subBeat: end.subBeat || 0 },
  ];
  const chainSources: (readonly NodeSource[] | undefined)[] = [
    [{ kind: 'new', tag: 'start' }],
    ...hidden.map(() => undefined),
    [{ kind: 'new', tag: 'end' }],
  ];
  const merged = mergeChainWithSources(work, chain, chainSources);

  if (merged.consumed.length === 0) {
    const slide: SlideNote = {
      type: 'Slide',
      connections: chain,
      ...(param ? { spanParams: { visibleCount: 2, bySpan: { 0: param } } } : {}),
    } as SlideNote;
    return [...work, slide];
  }

  const finalConns = merged.connections;
  const intactSpans = resolveIntactSpans(work, finalConns, merged.sources);
  const bySpan = carriedSpanParams(work, intactSpans);
  if (param) {
    slideSpans(finalConns).forEach((sp, ordinal) => {
      if (intactSpans.has(ordinal)) return;
      const isNewChain =
        merged.sources[sp.start]?.some((src) => src.kind === 'new' && src.tag === 'start') &&
        merged.sources[sp.end]?.some((src) => src.kind === 'new' && src.tag === 'end');
      if (isNewChain) bySpan[ordinal] = param;
    });
  }
  const consumedSet = new Set(merged.consumed);
  const spanParams = packSlideSpanParams(finalConns, bySpan);
  const slide: SlideNote = {
    type: merged.type,
    connections: finalConns,
    ...(spanParams ? { spanParams } : {}),
  } as SlideNote;
  const result: ChartNote[] = [];
  work.forEach((n, i) => {
    if (consumedSet.has(i)) {
      if (i === Math.min(...merged.consumed)) result.push(slide);
      return;
    }
    result.push(n);
  });
  return result;
}

/**
 * §4 曲线工具两击直放（issue 09 / ADR-0009 §3；2026-09-13 三轮修订）：
 * 第一击 = 挂锚点；第二击 = 落子并清草稿（不残留"可连续放置"UI 态）。
 * 组合规则与落子本体都在 `placeSpanWithCombination`（与画笔落子共用）；此处只负责：
 * 点击次序无关（`compareAbsorbable` 排序）、新段按当前缓动/模板烘焙、同拍位取消（对标滑条两击）。
 */
export function curveChainClickOps(
  notes: ChartNote[],
  draft: CurveDraft,
  point: SlidePoint,
  config: CurveConfig,
  beatDisplay: number,
  clearSel: MatrixOp = { t: 'setSelection', items: [] },
): MatrixOp[] {
  const param = spanParamFromCurveConfig(config);
  if (draft.points.length === 0) {
    return [{ t: 'setCurveBuffer', draft: { points: [point], params: {}, noteIndex: null } }, clearSel];
  }
  const anchor = draft.points[0]!;
  if (samePos(anchor, point)) {
    return [{ t: 'setCurveBuffer', draft: null }, clearSel];
  }
  const [start, end] = compareAbsorbable(anchor, point) <= 0 ? [anchor, point] : [point, anchor];
  const fromBeat = connTrueBeat(start, beatDisplay);
  const toBeat = connTrueBeat(end, beatDisplay);
  const baked = toBeat > fromBeat ? bakeSpanPoints(start, end, fromBeat, toBeat, param) : [];
  return [
    { t: 'setNotes', notes: placeSpanWithCombination(notes, start, end, baked, param) },
    { t: 'setCurveBuffer', draft: null },
    clearSel,
  ];
}

/**
 * issue 279：选区 → 每条滑条被选中的逻辑段序数集合（曲线按选区精确粒度的唯一解析处）。
 * - `{kind:'note'}` 整条 → 该条全部逻辑段；
 * - `{kind:'slideRegion'}` → `regionIdentity` 对应到的单个逻辑段；
 * - **大弧闭包**：某逻辑段两端可见结点（`sp.start` / `sp.end`）均以 `slideNode` 入选 → 选中该段
 *   （弧顶 `hidden` 鼓出选框外时选区里没有 `slideRegion`，仍按两端结点认定）；
 * - 仅孤立 `slideNode`（未覆盖任何逻辑段两端）→ 不构成段，无事发生。
 */
function selectedSpanOrdinals(
  notes: readonly ChartNote[],
  items: readonly SelectionItem[],
): Map<number, Set<number>> {
  const whole = new Set<number>();
  const regions = new Map<number, number[]>();
  const nodeSel = new Map<number, Set<number>>();
  for (const it of items) {
    if (it.kind === 'note') {
      if (isSlideLike(notes[it.noteIndex])) whole.add(it.noteIndex);
      continue;
    }
    if (!isSlideLike(notes[it.noteIndex])) continue;
    if (it.kind === 'slideRegion') {
      const arr = regions.get(it.noteIndex);
      if (arr) arr.push(it.connIndex);
      else regions.set(it.noteIndex, [it.connIndex]);
    } else {
      const set = nodeSel.get(it.noteIndex);
      if (set) set.add(it.connIndex);
      else nodeSel.set(it.noteIndex, new Set([it.connIndex]));
    }
  }
  const out = new Map<number, Set<number>>();
  for (const idx of new Set([...whole, ...regions.keys(), ...nodeSel.keys()])) {
    const n = notes[idx];
    if (!isSlideLike(n)) continue;
    const spans = slideSpans(n.connections);
    const ordinals = new Set<number>();
    if (whole.has(idx)) {
      spans.forEach((_, ordinal) => ordinals.add(ordinal));
    } else {
      for (const ci of regions.get(idx) ?? []) {
        const id = regionIdentity(n.connections, ci);
        if (id) ordinals.add(id.ordinal);
      }
      const nodes = nodeSel.get(idx);
      if (nodes) {
        spans.forEach((sp, ordinal) => {
          if (nodes.has(sp.start) && nodes.has(sp.end)) ordinals.add(ordinal);
        });
      }
    }
    if (ordinals.size > 0) out.set(idx, ordinals);
  }
  return out;
}

/**
 * 组合产物中需刷当前配置的段序数（`curveBoxOps` 与 `curveBoxGhostNotes` 共用）：
 * 新连段（未保留原段身份）∪ 本次选区明确选中的既有段；
 * 其余未选中且未被内部插入结点打断的既有段保持原形状与原参数。
 */
function combinedApplyOrdinals(
  made: SlideNote | LongNote,
  intactSpans: ReadonlyMap<number, SpanOrigin> | undefined,
  selected: ReadonlyMap<number, ReadonlySet<number>>,
): Set<number> {
  const ordinals = new Set<number>();
  slideSpans(made.connections).forEach((_, ordinal) => {
    const origin = intactSpans?.get(ordinal);
    if (!origin || selected.get(origin.noteIndex)?.has(origin.ordinal)) ordinals.add(ordinal);
  });
  return ordinals;
}

/** 组合侧已解析结果（执行侧来自 `combineSelectionIntoSlide`、幽灵侧来自 `combineSelectionGhost`，核心同源） */
interface CurveBoxCombined {
  slide: SlideNote | LongNote;
  consumed: ReadonlySet<number>;
  intactSpans: ReadonlyMap<number, SpanOrigin> | undefined;
}

interface CurveBoxPlan {
  /** 触发组合时的产物：原样 `source` 与按配置刷后的 `applied`（配置缺省 = null → 原样） */
  combined: { source: SlideNote | LongNote; applied: (SlideNote | LongNote) | null } | null;
  /** 选区覆盖逻辑段的应用结果（`noteEqual` 过滤无实际变更；key = notes 原对象引用；被组合吸收的旧滑条跳过） */
  replacements: Map<ChartNote, SlideNote | LongNote>;
  /** 实际发生重烘焙变更的目标滑条与段序数（仅未触发组合时透出给曲线作用浮标） */
  appliedTargets: CurveApplyTarget[];
}

function spanConnectionsEqual(
  a: SlideNote | LongNote,
  b: SlideNote | LongNote,
  ordinal: number,
): boolean {
  const sa = slideSpans(a.connections)[ordinal];
  const sb = slideSpans(b.connections)[ordinal];
  if (!sa || !sb) return sa === sb;
  const lenA = sa.end - sa.start + 1;
  const lenB = sb.end - sb.start + 1;
  if (lenA !== lenB) return false;
  for (let i = 0; i < lenA; i++) {
    if (!connEqual(a.connections[sa.start + i]!, b.connections[sb.start + i]!)) return false;
  }
  return true;
}

/**
 * `curveBoxOps` 与 `curveBoxGhostNotes` 的共享核心：选区 → 组合 + 按逻辑段精确应用当前配置。
 * 组合产物与被组合吸收的旧滑条互斥（幽灵侧跳过 `consumed`，避免同一目标既画旧形态又画新形态）；
 * 执行侧的整谱 `setNotes` 拼装与幽灵侧 `config === null` 纯组合档由各自包装处理。
 */
function computeCurveBox(
  notes: readonly ChartNote[],
  items: readonly SelectionItem[],
  param: SpanParam | null,
  beatDisplay: number,
  combined: CurveBoxCombined | null,
): CurveBoxPlan {
  const selected = selectedSpanOrdinals(notes, items);
  const consumed = combined?.consumed;
  let combinedPlan: CurveBoxPlan['combined'] = null;
  if (combined) {
    let applied: (SlideNote | LongNote) | null = null;
    if (param) {
      const applyOrdinals = combinedApplyOrdinals(combined.slide, combined.intactSpans, selected);
      applied = applyParamToSelectedSpans(combined.slide, applyOrdinals, param, beatDisplay);
    }
    combinedPlan = { source: combined.slide, applied };
  }
  const replacements = new Map<ChartNote, SlideNote | LongNote>();
  const appliedTargets: CurveApplyTarget[] = [];
  if (param) {
    for (const [idx, ordinals] of selected) {
      if (consumed?.has(idx)) continue;
      const n = notes[idx];
      if (!isSlideLike(n)) continue;
      const applied = applyParamToSelectedSpans(n, ordinals, param, beatDisplay);
      // 语义比对而非引用比对：等价重应用 = 无实际变更，不写快照（issue 275 同口径）
      if (!noteEqual(n, applied)) {
        replacements.set(n, applied);
        const changedOrdinals = new Set<number>();
        for (const ord of ordinals) {
          if (!spanConnectionsEqual(n, applied, ord)) changedOrdinals.add(ord);
        }
        if (changedOrdinals.size > 0) appliedTargets.push({ noteIndex: idx, ordinals: changedOrdinals });
      }
    }
  }
  return { combined: combinedPlan, replacements, appliedTargets };
}

/**
 * §4 曲线工具框选/执行键选区档（issue 09 验收反馈 #7；issue 279 起**按选区精确粒度**）：
 * 先走滑条组合（`combineSelectionIntoSlide`，与滑条工具框选同源），再应用当前曲线配置：
 * - **不触发组合**（`!comb.shouldCombine`）：每条滑条只重烘焙选区覆盖到的逻辑段
 *   （`{kind:'note'}` 全条、`slideRegion` 该段、两端可见结点均入选的大弧逻辑段按闭包选中；
 *   仅孤立 `slideNode` 无事发生）；未选中段保持原 `connections` 与 `spanParams`。
 * - **触发组合**（来源 `≥ 2`）：产物中仅对「新连段 + 本次选区明确选中的既有段」应用当前配置；
 *   未选中且未被内部插入结点打断的既有段保留原形状与原 `spanParams`（由组合按签名回收）。
 * 两者都未发生 = 无事发生（空 op）。
 */
export function curveBoxOps(
  notes: ChartNote[],
  items: SelectionItem[],
  config: CurveConfig,
  beatDisplay: number,
  clearSel: MatrixOp = { t: 'setSelection', items: [] },
): MatrixOp[] {
  if (items.length === 0) return [];
  const param = spanParamFromCurveConfig(config);
  const comb = combineSelectionIntoSlide(notes, items);
  const newNotes = comb.shouldCombine ? comb.newNotes : notes;
  const made = comb.shouldCombine && comb.slideIndex !== undefined ? newNotes[comb.slideIndex] : undefined;
  const plan = computeCurveBox(
    notes, items, param, beatDisplay,
    isSlideLike(made) ? { slide: made, consumed: comb.consumed, intactSpans: comb.intactSpans } : null,
  );
  const replacements = new Map<ChartNote, ChartNote>();
  let changed = comb.shouldCombine;
  if (plan.combined) {
    // 组合成立：产物按对象引用替换（等价重应用不替换，保留组合原样对象）
    if (plan.combined.applied && !noteEqual(plan.combined.source, plan.combined.applied)) {
      replacements.set(plan.combined.source, plan.combined.applied);
    }
  } else {
    for (const [source, applied] of plan.replacements) replacements.set(source, applied);
    changed = changed || replacements.size > 0;
  }
  if (!changed) return [];
  // 目标滑条按**对象引用**定位（issue 276 自检 3）：组合会摘除被消耗音符，newNotes 下标整体前移，
  // 沿用旧下标会指到别的音符 → 打偏或漏刷（框选天然含结点不触发，手工点选 slideRegion 加选可触发）。
  const next = newNotes.map((n) => replacements.get(n) ?? n);
  const setNotesOp: MatrixOp = !comb.shouldCombine && plan.appliedTargets.length > 0
    ? { t: 'setNotes', notes: next, curveApplyTargets: plan.appliedTargets }
    : { t: 'setNotes', notes: next };
  return [setNotesOp, clearSel];
}

/**
 * issue 276 / issue 279：`curve` 的选区/框选批量结果幽灵（与 `curveBoxOps` **同一口径**，
 * 但不复制全谱）——组合产物 + 选区覆盖的逻辑段应用当前配置，只返回**实际变更**的滑条。
 * 空数组 = 无实际变更（来源 < 2 且无滑条命中 / 选区无逻辑段 / 配置与既有段等价），调用方按
 * `curveToolClickOps` 顺序回落到单段重烘焙或光标端点预览。
 */
export function curveBoxGhostNotes(
  notes: readonly ChartNote[],
  items: readonly SelectionItem[],
  config: CurveConfig | null,
  beatDisplay: number,
): (SlideNote | LongNote)[] {
  if (items.length === 0) return [];
  const combined = combineSelectionGhost(notes, items);
  const param = config ? spanParamFromCurveConfig(config) : null;
  const plan = computeCurveBox(notes, items, param, beatDisplay, combined);
  const out: (SlideNote | LongNote)[] = [];
  if (plan.combined) {
    // 缺少配置 = `combineOps` 档（纯组合，原样输出）；有配置则输出刷后的结果
    out.push(plan.combined.applied ?? plan.combined.source);
  }
  if (!param) return out;
  for (const applied of plan.replacements.values()) out.push(applied);
  return out;
}

/**
 * ADR-0008 单击矩阵曲线行本体（命中 ∈ 选区 = 框选行）。
 * issue 275：点段重应用只在**无挂起首击锚点**时成立——已挂草稿的第二击一律走两击成条，
 * 不能因下方路过既有滑条段就改写它并残留草稿（与滑条工具两击直放同口径）；
 * 重烘焙结果与原段 `noteEqual` 时只清选区，不发 `setNotes`（保 `chartCodeFidelity.pristine`）。
 */
export function curveToolClickOps(
  input: {
    notes: ChartNote[];
    hit: SelectionItem | null;
    pos: SnapPos | null;
    selectedItems: SelectionItem[];
    beatDisplay: number;
    slideBuffer?: SlidePoint | null;
    curveDraft?: CurveDraft | null;
    curveConfig?: CurveConfig | null;
  },
  clearSel: MatrixOp,
): MatrixOp[] {
  const { notes, hit, pos, selectedItems, beatDisplay } = input;
  const hitInSelection = selectionCoversHit(hit, selectedItems);
  if (hitInSelection) {
    const ops = input.curveConfig
      ? curveBoxOps(notes, selectedItems, input.curveConfig, beatDisplay)
      : combineOps(notes, selectedItems);
    if (ops.length > 0) {
      // issue 276：批量动作已消费这一击 → 挂起的首击锚点一并清理
      // （同 `combineOps` 的 setSlideBuffer 口径，避免留下悬空草稿）
      return input.curveDraft ? [...ops, { t: 'setCurveBuffer', draft: null }] : ops;
    }
  }
  if (!input.curveDraft && hit && hit.kind === 'slideRegion' && input.curveConfig) {
    const target = notes[hit.noteIndex];
    if (target && (target.type === 'Slide' || target.type === 'Long')) {
      const id = regionIdentity((target as SlideNote | LongNote).connections, hit.connIndex);
      if (id) {
        const param = spanParamFromCurveConfig(input.curveConfig);
        const next = applyTemplateToSpan(target as SlideNote | LongNote, id.ordinal, param, 'replace', beatDisplay);
        if (noteEqual(next, target)) return [clearSel];
        return [
          {
            t: 'setNotes',
            notes: notes.map((n, i) => (i === hit.noteIndex ? next : n)),
            curveApplyTargets: [{ noteIndex: hit.noteIndex, ordinals: new Set([id.ordinal]) }],
          },
          clearSel,
        ];
      }
    }
  }
  if (!pos) return input.curveDraft ? [{ t: 'setCurveBuffer', draft: null }, clearSel] : [clearSel];
  const point: SlidePoint = { beat: pos.beat, lane: pos.lane, subBeat: 0 };
  const draft = input.curveDraft ?? null;
  if (!draft) {
    const ops: MatrixOp[] = [{ t: 'setCurveBuffer', draft: { points: [point], params: {}, noteIndex: null } }, clearSel];
    if (input.slideBuffer) ops.push({ t: 'setSlideBuffer', point: null });
    return ops;
  }
  if (!input.curveConfig) return [{ t: 'setCurveBuffer', draft: null }, clearSel];
  return curveChainClickOps(notes, draft, point, input.curveConfig, beatDisplay, clearSel);
}

/**
 * §3 执行-曲线（Shift+W，验收反馈 #9；issue 279 选区门槛对齐 Ctrl+E）：
 * **有选区（`selectedItems.length > 0`）** → 优先按 `curveBoxOps` 精确粒度作用于当前选区
 * （单选 1 个 `slideRegion` 或 `Ctrl+左键` 1 整条滑条均直接生效；无可作用对象 / 配置等价 →
 * 静默返回 `[]`，**不回落**到光标处挂锚点）；**无选区** → 光标不在画布/越末端 → 无事发生
 * （issue 275 例外：无草稿锚点且命中合法 `slideRegion` 时，轨外大弧段 `cursor === null` 也按点段重应用）；
 * 否则与曲线工具**单击**完全同源（`clickOps` curve 行）。
 */
export function execCurveOps(input: ExecInput & {
  beatDisplay: number;
  curveDraft?: CurveDraft | null;
  curveConfig?: CurveConfig | null;
  hit: SelectionItem | null;
  clipboard: ChartNote[];
}): MatrixOp[] {
  const { notes, selectedItems, cursor, chartEndBeat, beatDisplay, curveDraft, curveConfig, hit } = input;
  if (selectedItems.length > 0) {
    if (!curveConfig) return [];
    const ops = curveBoxOps(notes, selectedItems, curveConfig, beatDisplay);
    // issue 278：批量实际生效时清掉挂起草稿；无变更则保留，可继续连点。
    return ops.length > 0 && curveDraft ? [...ops, { t: 'setCurveBuffer', draft: null }] : ops;
  }
  // issue 275：无挂起草稿时命中合法 `slideRegion`（大弧鼓出 0..6 轨外 → `cursor === null`）
  // 与左键单击「点段重应用」同口径放行；其余光标越界 / 不在画布仍按 §3 惯例无事发生。
  const regionRecast = !curveDraft && hit?.kind === 'slideRegion';
  if (!curveConfig || (!cursor && !regionRecast)) return [];
  if (cursor && cursor.beat > chartEndBeat + 1e-6) return [];
  return clickOps({
    tool: 'curve', notes, hit,
    pos: cursor ? { beat: cursor.beat, lane: cursor.lane } : null,
    slideBuffer: input.slideBuffer ?? null, lastBpm: input.lastBpm, clipboard: input.clipboard,
    chartEndBeat, beatDisplay, selectedItems, curveDraft, curveConfig,
  });
}
