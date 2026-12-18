// SP 段曲线生成器（issue 09 S2 / ADR-0009 §1-§2）——纯函数，零 UI 依赖。
//
// 数据模型（ADR-0009 §1）：段参数随行、hidden 采样点是渲染/命中/导出的唯一真相。
// - 烘焙（bake）= 把段参数生成为密集 hidden 结点，写入 connections；
// - 参数自失效护栏（SlideSpanParams.visibleCount）：可见结点数失配 → 参数整体视为不存在，
//   故删结点/拆条/组合/代码回写等任何改动可见序列的路径无需逐个清参数；
// - 自由段 = 参数缺席（画笔/导入/拨弯产物），点集本身就是形态。
//
// 生成语义对标 Bestdori 曲线工具：段两端可见结点之间，按 `f = ceil(拍差 × precision)`
// 细分，p = 1..f-1 逐个生成 `{ beat: 起始拍 + p/precision, lane: clamp(起 lane + lane 差 × ease(p/f)), hidden: true }`。
// beat/lane 用十进制小数（Bestdori 同构：官方 SP 谱大量小数 lane）。
import type { ConnectionNote, SlideNote, LongNote, SpanEasingParam, SpanParam, SpanTemplateParam, SlideSpanParams } from '../types';
import { trueBeat } from './ChartEndBounds';
import { slideSpans, regionIdentity, type ConnSpan } from './SlideSegments';
import { easing, type CurvePrecision } from './Easing';
import { bakeTemplateParam, mirrorTemplateExtra, positiveOrOne, relativeChordOffset, resolveTemplateExtra, shapeTemplateById, templateFillsBothSides, templateSupportsMirror, templateSupportsSpanApply, TEMPLATE_AMPLITUDE, type SpanApplyMode } from './ShapeTemplates';

/** 连接点真实拍位（复用 `ChartEndBounds.trueBeat`：负 `subBeat` 归 0，且防护 `beatDisplay <= 0`） */
export function connTrueBeat(conn: { beat: number; subBeat?: number }, beatDisplay: number): number {
  return trueBeat(conn.beat, conn.subBeat, beatDisplay > 0 ? beatDisplay : 1);
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/**
 * 段参数 → 段内 hidden 采样点（不含两端可见端点）。三来源的统一烘焙入口：
 * 缓动 = Penner 函数逐细分采样；模板 = 库内点列直接映射；其余（自由段）不走本函数。
 */
export function bakeSpanPoints(
  from: { lane: number },
  to: { lane: number },
  fromBeat: number,
  toBeat: number,
  param: SpanParam,
): ConnectionNote[] {
  if (param.kind === 'template') return bakeTemplateParam(from, to, fromBeat, toBeat, param);
  return bakeEasingPoints(from, to, fromBeat, toBeat, param);
}

/**
 * 生成段内 hidden 采样点（**不含**两端可见端点）。
 * @param fromBeat/toBeat 两端真实拍位（toBeat 必须严格大于 fromBeat，调用方保证）
 */
export function bakeEasingPoints(
  from: { lane: number },
  to: { lane: number },
  fromBeat: number,
  toBeat: number,
  param: SpanEasingParam,
): ConnectionNote[] {
  const diff = toBeat - fromBeat;
  const f = Math.max(1, Math.ceil(diff * param.precision - 1e-9));
  const ease = easing(param.family, param.type);
  const out: ConnectionNote[] = [];
  for (let p = 1; p < f; p++) {
    out.push({
      beat: fromBeat + p / param.precision,
      lane: clamp(from.lane + (to.lane - from.lane) * ease(p / f), 0, 6),
      hidden: true,
    });
  }
  return out;
}

/** 幽灵/预览用：按段参数生成"若现在放置"的段连接点（端点 + 烘焙点）；缓动/模板两形态通吃 */
export function previewSpanConnections(
  from: { beat: number; lane: number },
  to: { beat: number; lane: number },
  param: SpanParam,
  beatDisplay: number,
): ConnectionNote[] {
  const fromBeat = connTrueBeat(from, beatDisplay);
  const toBeat = connTrueBeat(to, beatDisplay);
  if (!(toBeat > fromBeat)) return [{ ...from }, { ...to }];
  return [{ ...from }, ...bakeSpanPoints(from, to, fromBeat, toBeat, param), { ...to }];
}

/** 可见结点计数（hidden 不计） */
export function countVisibleNodes(conns: ConnectionNote[]): number {
  return conns.reduce((n, c) => (c.hidden ? n : n + 1), 0);
}

/**
 * 段端点签名（真拍位 + lane，issue 279）：跨对象序数变化（组合吞并 / 并入结点）后
 * 仍能定位"同一既有段"的唯一键。与 `connTrueBeat` 同口径，subBeat 折叠进真拍位。
 */
export function spanSignature(
  a: { beat: number; lane: number; subBeat?: number },
  b: { beat: number; lane: number; subBeat?: number },
  beatDisplay: number,
): string {
  return `${connTrueBeat(a, beatDisplay)},${a.lane}|${connTrueBeat(b, beatDisplay)},${b.lane}`;
}

/**
 * 参数自失效护栏（ADR-0009 §1）：可见结点数与创建时不符 → 全部参数视为不存在。
 * 一切"读参数"的路径（重投影/就地编辑/导出判断）都必须经过本函数，不得直读 `slide.spanParams`。
 */
export function effectiveSpanParams(slide: SlideNote | LongNote): Record<number, SpanParam> {
  const sp: SlideSpanParams | undefined = slide.spanParams;
  if (!sp) return {};
  if (sp.visibleCount !== countVisibleNodes(slide.connections)) return {};
  return sp.bySpan;
}

/**
 * 水平镜像单段参数（issue 225 / issue 240 / ADR-0009 §4）：
 * - 模板段：相对弦偏移型翻转 mirrored（mirrored: !p.mirrored）；端点插值型与缓动段同口径不翻转 mirrored；
 *   专属参数按 schema 可选 mirrorValue 钩子处理；
 * - 缓动段：保持原缓动原型不变（时间单调递增）；上下翻转的型映射另走 `timeReverseEasingType`。
 */
export function mirrorSpanParam(param: SpanParam): SpanParam {
  if (param.kind === 'template') {
    const tp = shapeTemplateById(param.templateId);
    const next: SpanTemplateParam = { ...param };
    if (!tp || templateSupportsMirror(tp)) {
      next.mirrored = !param.mirrored;
    } else {
      delete next.mirrored;
    }
    if (tp) {
      const mirroredExtra = mirrorTemplateExtra(tp, param.extra);
      if (mirroredExtra) {
        next.extra = mirroredExtra;
      } else {
        delete next.extra;
      }
    }
    return next;
  }
  return { ...param };
}

/**
 * 安全剔除指定段参数（一动就自由化 / ADR-0009 §1 一致性规则）：
 * 基于 effectiveSpanParams 守卫，若可见结点数不符则返回 undefined；
 * 否则剔除指定 ordinal，若仍有其余段参数则维持原 visibleCount 打包，否则返回 undefined。
 */
export function pruneSpanParam(slide: SlideNote | LongNote, ordinal: number): SlideSpanParams | undefined {
  const effective = effectiveSpanParams(slide);
  if (Object.keys(effective).length === 0) return undefined;
  const bySpan: Record<number, SpanParam> = {};
  for (const [k, v] of Object.entries(effective)) {
    const ord = Number(k);
    if (ord !== ordinal) {
      bySpan[ord] = v;
    }
  }
  if (Object.keys(bySpan).length === 0) return undefined;
  return {
    visibleCount: countVisibleNodes(slide.connections),
    bySpan,
  };
}

/**
 * 组一条"链式草稿"滑条：可见锚点 + 各段按 params[序数] 烘焙（缺参数的段 = 直线）。
 * 曲线工具放置链与渲染预览共用（同一确定性重建，避免增量拼接的状态漂移）。
 */
export function buildChainedSlide(
  points: { beat: number; lane: number; subBeat?: number }[],
  params: Record<number, SpanParam>,
  beatDisplay: number,
): SlideNote {
  const connections: ConnectionNote[] = [];
  for (let k = 0; k < points.length; k++) {
    const pt = points[k]!;
    if (k > 0) {
      const prev = points[k - 1]!;
      const param = params[k - 1];
      if (param) {
        const fromBeat = connTrueBeat(prev, beatDisplay);
        const toBeat = connTrueBeat(pt, beatDisplay);
        if (toBeat > fromBeat) {
          connections.push(...bakeSpanPoints(prev, pt, fromBeat, toBeat, param));
        }
      }
    }
    connections.push({ beat: pt.beat, lane: pt.lane, subBeat: pt.subBeat });
  }
  return {
    type: 'Slide',
    connections,
    spanParams: { visibleCount: points.length, bySpan: { ...params } },
  };
}

/** 画笔（自由段）：起终点可见、途中采样点全 hidden；无参数（自由段 = 参数缺席） */
export function buildPenSlide(
  start: { beat: number; lane: number },
  samples: { beat: number; lane: number }[],
  end: { beat: number; lane: number },
): SlideNote {
  return {
    type: 'Slide',
    connections: [
      { beat: start.beat, lane: start.lane },
      ...samples.map((s) => ({ beat: s.beat, lane: s.lane, hidden: true as const })),
      { beat: end.beat, lane: end.lane },
    ],
  };
}

/**
 * 对滑条**选中的逻辑段**应用同一参数（issue 279：曲线工具按选区精确粒度重烘焙）。
 * 未选中的段**原样保留**（含段内既有 hidden 与 `spanParams`）；
 * 选中段的 hidden 重新烘焙、参数覆盖写入。一次扫描完成，禁止在循环内重复调用 `regenerateSpan`。
 * `mode` = 既有段三态（issue 294，缺省 `replace`）。
 */
export function applyParamToSelectedSpans(
  slide: SlideNote | LongNote,
  ordinals: ReadonlySet<number>,
  param: SpanParam,
  beatDisplay: number,
  mode: SpanApplyMode = 'replace',
): SlideNote | LongNote {
  if (ordinals.size === 0) return slide;
  return applyParamToSpans(slide, (ordinal) => ordinals.has(ordinal), param, beatDisplay, mode);
}

/**
 * 对滑条**每个逻辑段**应用同一参数（issue 09 验收反馈 #7：曲线工具整条目标 = 全部段应用）。
 * 逐段选中的统一入口；无段的滑条原样返回。
 */
export function applyParamToAllSpans(
  slide: SlideNote | LongNote,
  param: SpanParam,
  beatDisplay: number,
): SlideNote | LongNote {
  return applyParamToSpans(slide, () => true, param, beatDisplay);
}

/**
 * 段应用的单趟核心（issue 276 性能自检 / issue 279 共用）：
 * 逐段调 `regenerateSpan` 会在每段复制整条 connections，选区组合出的大滑条（段数 × 点数）
 * 呈超线性；这里一次扫描完成：
 * - 选中段：段内 hidden 换成按 param 重烘焙的点，`bySpan[ordinal] = param`；
 * - 未选中段：段内既有 hidden 原样搬运，`bySpan` 保留原有有效参数；
 * - 保留可见结点与段外 hidden，护栏 `visibleCount` 取重建后的可见数。
 */
function applyParamToSpans(
  slide: SlideNote | LongNote,
  shouldApply: (ordinal: number) => boolean,
  param: SpanParam,
  beatDisplay: number,
  mode: SpanApplyMode = 'replace',
): SlideNote | LongNote {
  return rebuildSpans(slide, (ordinal) => (shouldApply(ordinal) ? param : undefined), beatDisplay, mode);
}

/**
 * 仅对指定段序数集合重烘焙（单趟扫描，$O(\sum P)$）：未在 `ordinals` 中或无参数的段原样搬运。
 */
function reprojectSelectedSpans(
  slide: SlideNote | LongNote,
  ordinals: ReadonlySet<number>,
  beatDisplay: number,
): SlideNote | LongNote {
  if (ordinals.size === 0) return slide;
  const bySpan = effectiveSpanParams(slide);
  if (Object.keys(bySpan).length === 0) return slide;
  return rebuildSpans(slide, (ordinal) => (ordinals.has(ordinal) ? bySpan[ordinal] : undefined), beatDisplay);
}

/** 单趟段重烘焙共享核心：按 `paramForOrdinal(ordinal)` 决定重烘焙该段或原样搬运既有 hidden。 */
function rebuildSpans(
  slide: SlideNote | LongNote,
  paramForOrdinal: (ordinal: number) => SpanParam | undefined,
  beatDisplay: number,
  mode: SpanApplyMode = 'replace',
): SlideNote | LongNote {
  const conns = slide.connections;
  const spans = slideSpans(conns);
  if (spans.length === 0) return slide;
  const out: ConnectionNote[] = [];
  const bySpan = { ...effectiveSpanParams(slide) };
  let mutated = false;
  let cursor = 0;
  for (let ordinal = 0; ordinal < spans.length; ordinal++) {
    const sp = spans[ordinal]!;
    for (let i = cursor; i <= sp.start; i++) out.push(conns[i]!);
    const param = paramForOrdinal(ordinal);
    if (param) {
      const from = conns[sp.start]!;
      const to = conns[sp.end]!;
      const fromBeat = connTrueBeat(from, beatDisplay);
      const toBeat = connTrueBeat(to, beatDisplay);
      const middle = conns.slice(sp.start + 1, sp.end);
      const spanHasLength = toBeat > fromBeat;
      const baked = spanHasLength
        ? bakeSpanByApplyMode(from, to, fromBeat, toBeat, param, middle, mode, beatDisplay)
        : null;
      if (!spanHasLength) {
        // 零跨度段：替换沿用现行口径（只写段参数、丢弃失效 hidden）；沿线/填充无事发生原样保留
        if (mode === 'replace') {
          bySpan[ordinal] = param;
          mutated = true;
        } else {
          for (let i = sp.start + 1; i < sp.end; i++) out.push(conns[i]!);
        }
      } else if (baked === null) {
        // 「填充」遇到完全贴弦的原段：无事发生，整段（含原参数）原样保留
        for (let i = sp.start + 1; i < sp.end; i++) out.push(conns[i]!);
      } else {
        out.push(...baked);
        mutated = true;
        // 「沿线 / 填充」产物退化为自由段；「替换」维持现行覆盖重烘焙并写入段参数
        if (mode === 'replace') bySpan[ordinal] = param;
        else delete bySpan[ordinal];
      }
    } else {
      for (let i = sp.start + 1; i < sp.end; i++) out.push(conns[i]!);
    }
    cursor = sp.end;
  }
  for (let i = cursor; i < conns.length; i++) out.push(conns[i]!);
  if (!mutated) return slide;
  const hasParams = Object.keys(bySpan).length > 0;
  return {
    ...slide,
    connections: out,
    spanParams: hasParams ? { visibleCount: countVisibleNodes(out), bySpan } : undefined,
  };
}

/**
 * 既有段轨迹在给定归一化拍位处的 lane 采样（issue 294）：
 * 单调双指针单趟扫描 $O(N_{\text{old}} + M)$。旧点 beat 非单调（代码导入的异常点序）时
 * 回落按 beat 稳定排序再采（与 `displayConnections` 的投影口径一致）；同拍点取数组序最后一个。
 */
export function sampleLaneProfile(
  from: { beat: number; lane: number; subBeat?: number },
  middle: readonly ConnectionNote[],
  to: { beat: number; lane: number; subBeat?: number },
  ratios: readonly number[],
  beatDisplay: number,
): number[] {
  const fromBeat = connTrueBeat(from, beatDisplay);
  const toBeat = connTrueBeat(to, beatDisplay);
  if (!(toBeat > fromBeat)) return ratios.map(() => from.lane);
  const pts: { beat: number; lane: number }[] = [
    { beat: fromBeat, lane: from.lane },
    ...middle.map((p) => ({ beat: connTrueBeat(p, beatDisplay), lane: p.lane })),
    { beat: toBeat, lane: to.lane },
  ];
  let monotonic = true;
  for (let i = 1; i < pts.length; i++) {
    if (pts[i]!.beat < pts[i - 1]!.beat) {
      monotonic = false;
      break;
    }
  }
  if (!monotonic) pts.sort((a, b) => a.beat - b.beat);
  const out: number[] = [];
  let j = 1;
  for (const t of ratios) {
    const b = clamp(fromBeat + t * (toBeat - fromBeat), fromBeat, toBeat);
    while (j < pts.length - 1 && pts[j]!.beat <= b) j++;
    if (b <= fromBeat) {
      out.push(from.lane);
      continue;
    }
    const prev = pts[j - 1]!;
    const cur = pts[j]!;
    const w = cur.beat - prev.beat;
    out.push(w > 0 ? prev.lane + ((cur.lane - prev.lane) * (b - prev.beat)) / w : cur.lane);
  }
  return out;
}

/** 采样点列的最大 |off|：把模板波归一化为 $u(t) \in [0,1]$（「填充」的单侧口径） */
function templateWavePeak(points: readonly { off: number }[]): number {
  let peak = 0;
  for (const p of points) peak = Math.max(peak, Math.abs(p.off));
  return peak;
}

/**
 * 按既有段作用方式生成段内 hidden（issue 294 三态统一入口）。
 * @returns `null` = 「填充」遇到完全贴弦的原段，无事发生（调用方原样保留该段）
 */
function bakeSpanByApplyMode(
  from: ConnectionNote,
  to: ConnectionNote,
  fromBeat: number,
  toBeat: number,
  param: SpanParam,
  middle: readonly ConnectionNote[],
  mode: SpanApplyMode,
  beatDisplay: number,
): ConnectionNote[] | null {
  if (mode === 'replace' || param.kind !== 'template') {
    return bakeSpanPoints(from, to, fromBeat, toBeat, param);
  }
  const tp = shapeTemplateById(param.templateId);
  if (!tp || !templateSupportsSpanApply(tp)) {
    return bakeSpanPoints(from, to, fromBeat, toBeat, param);
  }
  const span = toBeat - fromBeat;
  const extra = resolveTemplateExtra(tp, param.extra);
  const pts = tp.sample
    ? tp.sample(span, param.precision ?? 16, param.densityScale ?? 1, extra)
    : tp.points;
  if (pts.length === 0) return [];
  const lanes = sampleLaneProfile(from, middle, to, pts.map((p) => p.t), beatDisplay);
  const mapBeat = (t: number) => clamp(fromBeat + t * span, fromBeat, toBeat);

  if (mode === 'along') {
    // 沿线：原轨迹 = 弯曲中心线，模板相对弦偏移（含幅度 / 包络 / 基线）等宽叠上去
    const ampScale = positiveOrOne(param.amplitudeScale);
    const mirrored = !!param.mirrored;
    return pts.map(({ t, off, env }, i) => ({
      beat: mapBeat(t),
      lane: clamp(
        lanes[i]! + TEMPLATE_AMPLITUDE * ampScale * relativeChordOffset(off, mirrored, tp, extra, t, env),
        0,
        6,
      ),
      hidden: true as const,
    }));
  }

  // 填充：原轨迹相对直弦的带符号偏离 = 外轮廓；显式忽略幅度与包络（外轮廓已由原曲线 1:1 决定）。
  // 注意：这里的 baseline 语义与烘焙期 `relativeChordOffset` 的内侧基线不同（ADR-0009 §2.3 定的
  // 「贴边单侧 1:1 / 居中双侧 ±|E|」过渡），故不复用那条公式。
  const baseline = clamp(typeof extra.baseline === 'number' ? extra.baseline : 0, -100, 100) / 100;
  const bothSides = templateFillsBothSides(tp);
  const peak = templateWavePeak(pts);
  const sign = param.mirrored ? -1 : 1;
  let changed = false;
  const out = pts.map(({ t, off }, i) => {
    const chord = from.lane + (to.lane - from.lane) * t;
    const dev = lanes[i]! - chord;
    if (Math.abs(dev) > 1e-9) changed = true;
    const offset = bothSides
      // 双侧：居中 0% 绕弦对称贴合 ±|E|；贴边 ±100% 单侧 1:1 贴合「弦 ↔ 原曲线」
      ? dev * (baseline + (1 - Math.abs(baseline)) * (off < 0 ? -1 : 1) * sign)
      // 单侧：按归一化波 u(t) ∈ [0,1] 从弦映射到原曲线
      : dev * (peak > 0 ? Math.abs(off) / peak : 0);
    return { beat: mapBeat(t), lane: clamp(chord + offset, 0, 6), hidden: true as const };
  });
  return changed ? out : null;
}

/**
 * 对既有滑条的某个段**重新应用**缓动参数（就地编辑/换缓动的唯一写路径，ADR-0009 §2 三来源切换）：
 * 清掉段内既有 hidden 点 → 按 param 重烘焙 → 记录参数（护栏计数取重烘焙后的可见数，不变）。
 * `mode` = 既有段三态（issue 294，缺省 `replace`；`along` / `fill` 产物清参退自由段）。
 */
export function regenerateSpan(
  slide: SlideNote | LongNote,
  spanOrdinal: number,
  param: SpanParam,
  beatDisplay: number,
  mode: SpanApplyMode = 'replace',
): SlideNote | LongNote {
  return applyTemplateToSpan(slide, spanOrdinal, param, mode, beatDisplay);
}

/**
 * 既有段应用当前模板（issue 294 三态统一入口）：
 * - `replace`：现行覆盖重烘焙并写入段参数；
 * - `along`：以该段当前轨迹为中心线叠加当前模板相对弦偏移，产物清参退化为自由段；
 * - `fill`：以该段当前轨迹相对直弦的偏离为外轮廓 1:1 填充，产物清参退化为自由段
 *   （显式忽略幅度与包络；原段完全贴弦时无事发生，返回**原引用**）。
 * 段序数不存在 / 滑条无逻辑段 → 原引用。
 */
export function applyTemplateToSpan(
  slide: SlideNote | LongNote,
  spanOrdinal: number,
  param: SpanParam,
  mode: SpanApplyMode,
  beatDisplay: number,
): SlideNote | LongNote {
  if (!slideSpans(slide.connections)[spanOrdinal]) return slide;
  return rebuildSpans(slide, (ordinal) => (ordinal === spanOrdinal ? param : undefined), beatDisplay, mode);
}

/**
 * 端点移动后的**重投影**（ADR-0009 §4 拖端点 = 移动意图，参数保留）：
 * 段内 hidden 点按参数重新烘焙（端点新位、缓动不变）；无参数的段保持原 hidden 点原样。
 * 调用方（拖拽）已把新端点写进 connections，这里按段重生成 hidden 并保序合并参数。
 */
export function reprojectSpanParams(slide: SlideNote | LongNote, beatDisplay: number): SlideNote | LongNote {
  const bySpan = effectiveSpanParams(slide);
  const ordinals = Object.keys(bySpan);
  if (ordinals.length === 0) return slide;
  return reprojectSelectedSpans(slide, new Set(ordinals.map(Number)), beatDisplay);
}

/** 抓取点归一化位置的兜底下限（防止 `t_grab` 落在 0/1 时分段线性除零） */
const GRAB_EPS = 1e-6;

/**
 * **捏形**权重（issue 108 / ADR-0009 §4 修订，**取代**原"拉弓变形"）：
 * 峰值在**抓取点** `grabT`、两端归零、分段线性——左 `w = t/g`、右 `w = (1−t)/(1−g)`。
 * `grabT = 0.5` 时与旧三角权重（`1−|2t−1|`）**逐点相同**：拉弓 = 抓中点的特例。
 */
export const pinchWeight = (t: number, grabT: number): number => {
  const g = clamp(grabT, GRAB_EPS, 1 - GRAB_EPS);
  return t <= g ? Math.max(0, t) / g : Math.max(0, 1 - t) / (1 - g);
};

/**
 * 抓取点的归一化位置：段内**拍位距 `grabBeat` 最近**的采样点（按下即锁定，整个拖拽期间不变）。
 * `grabBeat` 缺省（旧调用路径）或段内无采样点 → `0.5`（= 旧拉弓行为）。
 */
function grabRatioOf(
  middle: readonly ConnectionNote[],
  fromBeat: number,
  toBeat: number,
  grabBeat: number | undefined,
  beatDisplay: number,
): number {
  if (middle.length === 0 || grabBeat === undefined || !(toBeat > fromBeat)) return 0.5;
  let best = Infinity;
  let bestT = 0.5;
  for (const p of middle) {
    const b = connTrueBeat(p, beatDisplay);
    const d = Math.abs(b - grabBeat);
    if (d < best) {
      best = d;
      bestT = (b - fromBeat) / (toBeat - fromBeat);
    }
  }
  return clamp(bestT, GRAB_EPS, 1 - GRAB_EPS);
}

/**
 * 三角捏形（issue 09 S3 / ADR-0009 §4，**2026-09-16 由"拉弓变形"改为"捏形"**；issue 203 起为 `Alt+拖` 形态）：
 * 拖该滑条的某段（region）= **lane 方向拨弯**——两端可见结点锚定不动，段内 hidden 点按
 * **以抓取点为峰值的分段线性权重**跟随 `dLane` 位移（`dLane` 可为小数，issue 203 Q7）；beat 不动（时间单向）。
 * `grabBeat` = 按下时锁定的抓取点拍位（缺省 = 段中点 = 旧拉弓）。
 * **拨弯即转化（Q10=B）**：普通段（无 hidden）先按 `precision` 栅格补直线上采样点再弯，
 * 就地成为自由段（SP 段）。
 * **一动就自由化**：被拨段的缓动参数清除（其余段参数保留——visibleCount 不变、护栏不破）。
 * 返回新对象；`dLane = 0` 或段不存在 → 原引用（无变化）。
 */
export function bendSpan(
  slide: SlideNote | LongNote,
  connIndex: number,
  dLane: number,
  beatDisplay: number,
  precision: CurvePrecision = 16,
  /** 按下时锁定的抓取点拍位（未量化）。缺省 = 段中点（旧拉弓行为） */
  grabBeat?: number,
): SlideNote | LongNote {
  if (dLane === 0) return slide;
  const ctx = bendContext(slide, connIndex, beatDisplay, precision);
  if (!ctx) return slide;
  const { fromBeat, toBeat, sampled } = ctx;
  const grabT = grabRatioOf(sampled, fromBeat, toBeat, grabBeat, beatDisplay);
  const middle = sampled.map((p) => {
    const t = (connTrueBeat(p, beatDisplay) - fromBeat) / (toBeat - fromBeat);
    const w = pinchWeight(t, grabT);
    return { ...p, lane: clamp(p.lane + dLane * w, 0, 6) };
  });
  return commitBend(slide, ctx, middle);
}

/** 捏形的段上下文：段识别 + 两端拍位 + 段内参与变形的采样点（普通段 = 弦上补点） */
interface BendContext {
  span: ConnSpan;
  ordinal: number;
  fromBeat: number;
  toBeat: number;
  /** 段内既有 hidden（数组序）或普通段新补的采样点；非空 */
  sampled: ConnectionNote[];
}

/** 段不存在 / 零或负跨度 / 段内补不出采样点 → null（调用方返回原引用，不制造"无变化的 undo 步"） */
function bendContext(
  slide: SlideNote | LongNote,
  connIndex: number,
  beatDisplay: number,
  precision: CurvePrecision,
): BendContext | null {
  const conns = slide.connections;
  const id = regionIdentity(conns, connIndex);
  if (!id) return null;
  const sp = id.span;
  const from = conns[sp.start]!;
  const to = conns[sp.end]!;
  const fromBeat = connTrueBeat(from, beatDisplay);
  const toBeat = connTrueBeat(to, beatDisplay);
  if (!(toBeat > fromBeat)) return null;

  // 段内既有 hidden + （普通段时）新补的采样点，一起参与捏形
  const inserted: ConnectionNote[] = sp.end - sp.start === 1
    ? (() => {
        // 普通段（无 hidden）：在**原直线弦**上按 1/precision 栅格补采样点 → 一并拉弯（Q10=B 拨弯即转化；
        // 线性插值，不引入任何缓动形状——弯出来的形 = 位移场本身）
        const f = Math.max(1, Math.ceil((toBeat - fromBeat) * precision - 1e-9));
        const out: ConnectionNote[] = [];
        for (let p = 1; p < f; p++) {
          out.push({
            beat: fromBeat + p / precision,
            lane: clamp(from.lane + (to.lane - from.lane) * (p / f), 0, 6),
            hidden: true,
          });
        }
        return out;
      })()
    : [];
  const sampled = [...conns.slice(sp.start + 1, sp.end), ...inserted];
  // 段内一个采样点都没有（段极短 → 补点也是 0）→ 无从捏形
  if (sampled.length === 0) return null;
  return { span: sp, ordinal: id.ordinal, fromBeat, toBeat, sampled };
}

/** 把变形后的段内点写回，并"一动就自由化"：清除被拨段的参数（可见数不变，其余段参数保留） */
function commitBend(slide: SlideNote | LongNote, ctx: BendContext, middle: ConnectionNote[]): SlideNote | LongNote {
  const conns = slide.connections;
  const connections = [...conns.slice(0, ctx.span.start + 1), ...middle, ...conns.slice(ctx.span.end)];
  const bySpan = { ...effectiveSpanParams(slide) };
  if (ctx.ordinal >= 0) delete bySpan[ctx.ordinal];
  const hasParams = Object.keys(bySpan).length > 0;
  // 注意 spanParams 必须显式覆写（undefined 也在内）：`...slide` 会把旧参数原样带回
  return { ...slide, connections, spanParams: hasParams ? { visibleCount: countVisibleNodes(connections), bySpan } : undefined };
}

/** 圆滑捏形的光标输入：按下与当前光标的**未量化拍位**与**连续 lane**（同一拍层） */
export interface SmoothPinchCursor {
  pressBeat: number;
  pressLane: number;
  curBeat: number;
  curLane: number;
}

/** 控制点拍钳在段内的内缩比例（issue 203 Q9：越界 = 贴端点的急弯钩子，不贴死端点避免 h 发散） */
export const SMOOTH_PINCH_INSET = 0.02;

/**
 * 圆滑捏形（issue 203 / ADR-0009 §4 2026-11-01 修订，默认拖段形态，对标 Windows 画图曲线）：
 * 在 (拍, lane 位移) 平面上叠加一个**三次贝塞尔鼓包** `P0=(起拍,0)、P1=P2=(c,h)、P3=(终拍,0)`：
 * - 控制点拍 `c` = 当前光标拍（钳在段内、留 `SMOOTH_PINCH_INSET` 内缩）；
 * - `h` 取闭式解使变形后曲线在拍 `c` 处**恰穿过光标**（按下时光标离线的偏移先扣除，起拖不跳）；
 * - 越出 `0..6` → **整体等比缩小**鼓包使其刚好贴边（不逐点削平，保持圆滑）。
 * 每次都从传入快照 + 当前光标计算（路径无关）。beat 不动、两端锚定、拨弯即转化、一动就自由化同三角捏形。
 * 无可见变化 → 原引用。
 */
export function smoothBendSpan(
  slide: SlideNote | LongNote,
  connIndex: number,
  cursor: SmoothPinchCursor,
  beatDisplay: number,
  precision: CurvePrecision = 16,
): SlideNote | LongNote {
  const ctx = bendContext(slide, connIndex, beatDisplay, precision);
  if (!ctx) return slide;
  const { fromBeat, toBeat, sampled } = ctx;
  const conns = slide.connections;
  const shape = laneProfile(
    { beat: fromBeat, lane: conns[ctx.span.start]!.lane },
    sampled.map((p) => ({ beat: connTrueBeat(p, beatDisplay), lane: p.lane })),
    { beat: toBeat, lane: conns[ctx.span.end]!.lane },
  );
  const span = toBeat - fromBeat;
  const ctrlBeat = clamp(cursor.curBeat, fromBeat + SMOOTH_PINCH_INSET * span, toBeat - SMOOTH_PINCH_INSET * span);
  const offset = cursor.pressLane - shape(clamp(cursor.pressBeat, fromBeat, toBeat));
  const kAt = (b: number) => bumpBasis(fromBeat, ctrlBeat, toBeat, b);
  const peakHeight = (cursor.curLane - offset - shape(ctrlBeat)) / kAt(ctrlBeat);
  if (!Number.isFinite(peakHeight) || peakHeight === 0) return slide;

  const disp = sampled.map((p) => peakHeight * kAt(connTrueBeat(p, beatDisplay)));
  // 贴边：最大 boundaryScale ∈ [0,1] 使 lane + boundaryScale·disp 全部落在 0..6
  let boundaryScale = 1;
  sampled.forEach((p, i) => {
    const dispLane = disp[i]!;
    if (dispLane > 0 && p.lane + dispLane > 6) boundaryScale = Math.min(boundaryScale, Math.max(0, (6 - p.lane) / dispLane));
    if (dispLane < 0 && p.lane + dispLane < 0) boundaryScale = Math.min(boundaryScale, Math.max(0, -p.lane / dispLane));
  });
  if (boundaryScale === 0) return slide;
  const middle = sampled.map((p, i) => ({ ...p, lane: clamp(p.lane + boundaryScale * disp[i]!, 0, 6) }));
  return commitBend(slide, ctx, middle);
}

/**
 * 原形 lane 剖面 `L(b)`：两端可见结点 + 段内采样点按拍稳定排序后逐段线性插值（拍域外钳到端点）。
 * 同拍点取数组序最后一个（零宽跳变，插值退化）。
 */
function laneProfile(
  from: { beat: number; lane: number },
  middle: { beat: number; lane: number }[],
  to: { beat: number; lane: number },
): (b: number) => number {
  const pts = [from, ...[...middle].sort((a, b) => a.beat - b.beat), to];
  return (b: number) => {
    if (b <= pts[0]!.beat) return pts[0]!.lane;
    for (let i = 1; i < pts.length; i++) {
      if (b <= pts[i]!.beat) {
        // 同拍点取数组序最后一个（零宽跳变，插值退化）
        while (i + 1 < pts.length && pts[i + 1]!.beat <= b) {
          i++;
        }
        const cur = pts[i]!;
        const prev = pts[i - 1]!;
        const w = cur.beat - prev.beat;
        return w > 0 ? prev.lane + ((cur.lane - prev.lane) * (b - prev.beat)) / w : cur.lane;
      }
    }
    return pts[pts.length - 1]!.lane;
  };
}

/**
 * 鼓包基函数 `k(b) = 3t(1−t)`，其中 `t` 解 `x(t) = B0(1−t)³ + 3c·t(1−t) + B1·t³ = b`
 * （两控制点重合于拍 `c ∈ [B0,B1]` ⇒ `x` 单调，二分求解）。鼓包位移 = `h · k(b)`。
 */
function bumpBasis(b0: number, c: number, b1: number, b: number): number {
  const x = (t: number) => b0 * (1 - t) ** 3 + 3 * c * t * (1 - t) + b1 * t ** 3;
  if (b <= b0 || b >= b1) return 0;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if (x(mid) < b) lo = mid;
    else hi = mid;
  }
  const t = (lo + hi) / 2;
  return 3 * t * (1 - t);
}

/**
 * 可见结点下标重映射（issue 09 验收反馈 #4 / issue 273）：
 * 重烘焙（拖端点 → `reprojectSpanParams`）只增删段内 **hidden** 点 → 可见结点的**序数**不变、
 * 下标会变。调用方必须先把旧下标按可见序数映射到新数组，否则 `conns[16]` 直接 undefined
 * 或检查/写回错位的 hidden 点。
 */
export function remapVisibleIndex(conns: ConnectionNote[], origConns: ConnectionNote[], ci: number): number {
  if (conns === origConns) return ci; // 未被重烘焙挪动（同数组引用）
  if (ci < 0 || ci >= origConns.length) return ci;
  let ord = 0;
  for (let k = 0; k < ci; k++) if (!origConns[k]!.hidden) ord++;
  let seen = 0;
  for (let k = 0; k < conns.length; k++) {
    if (conns[k]!.hidden) continue;
    if (seen === ord) return k;
    seen++;
  }
  return ci; // 不应发生（可见结点不会因重烘焙消失）；兜底返回原值
}

/** 两端可见结点同动时对段内 hidden 的变换（拖拽 = 刚体平移；缺省 = 调用方已处理） */
export type BothEndsFollow = (conns: ConnectionNote[], sp: ConnSpan) => ConnectionNote[];

export interface SpanFollowOptions {
  /** 子拍细分（subBeat 单位分母，与 `connTrueBeat` 同口径） */
  beatDisplay: number;
  /** issue 09 S3：跳过缓动/模板重烘焙，直接仿射拉伸既有采样点并清除受影响段参数 */
  stretchCurveOnNodeDrag?: boolean;
  /** 两端可见结点同动时的段参数变换（水平镜像 = `mirrorSpanParam`；缺省 = 原样保留） */
  mapBothMovedParam?: (param: SpanParam) => SpanParam;
  /** 两端可见结点同动时段内 hidden 的变换（拖拽 = 刚体平移；缺省 = 原样，调用方已处理） */
  onBothEndsMoved?: BothEndsFollow;
}

/**
 * 部分可见结点移动后的段曲线跟随（issue 273 §修法 1；`NoteDragging` 与水平镜像共用一份实现）。
 * 按逻辑段分流：
 * - 两端可见结点同动 → hidden 由 `onBothEndsMoved` 变换，段参数由 `mapBothMovedParam` 变换；
 * - 仅单端动 → 参数段按新端点重烘焙保参（`reprojectSpanParams`），自由段或
 *   `stretchCurveOnNodeDrag` 时按弦仿射重映射（`remapFreeSpanHidden`）并清该段参数；
 * - 两端均未动 → 原样。
 * 返回新连接点（无改动时 = 入参引用）与应写入的段参数（`undefined` = 该滑条不带参数）。
 */
export function followSpanCurves(
  slide: SlideNote | LongNote,
  connections: ConnectionNote[],
  movedVisible: ReadonlySet<number>,
  options: SpanFollowOptions,
): { connections: ConnectionNote[]; spanParams?: SlideSpanParams } {
  const bySpan = effectiveSpanParams(slide);
  const hasParams = Object.keys(bySpan).length > 0;
  const spans = slideSpans(connections);
  const stretch = !!options.stretchCurveOnNodeDrag;
  const nextBySpan: Record<number, SpanParam> = hasParams ? { ...bySpan } : {};
  let conns = connections;
  const reprojectOrdinals = new Set<number>();

  for (let ordinal = 0; ordinal < spans.length; ordinal++) {
    const sp = spans[ordinal]!;
    const movedStart = movedVisible.has(sp.start);
    const movedEnd = movedVisible.has(sp.end);
    if (movedStart && movedEnd) {
      if (options.onBothEndsMoved) conns = options.onBothEndsMoved(conns, sp);
      const param = nextBySpan[ordinal];
      if (param && options.mapBothMovedParam) nextBySpan[ordinal] = options.mapBothMovedParam(param);
      continue;
    }
    if (movedStart === movedEnd) continue;
    // 单端动：参数段默认按新端点重烘焙保参；自由段 / stretchCurveOnNodeDrag 走弦仿射
    if (stretch || !bySpan[ordinal]) {
      conns = remapFreeSpanHidden(conns, slide.connections, sp, options.beatDisplay);
    } else {
      reprojectOrdinals.add(ordinal);
    }
    if (stretch) delete nextBySpan[ordinal];
  }

  let spanParams: SlideSpanParams | undefined;
  if (reprojectOrdinals.size > 0) {
    // 先把"两端同动段的参数镜像"写进临时快照，再只重烘焙单端移动段（两端同动与未动段原样保真）
    const source: SlideNote | LongNote = {
      ...slide,
      connections: conns,
      spanParams: { visibleCount: countVisibleNodes(conns), bySpan: nextBySpan },
    };
    const projected = reprojectSelectedSpans(source, reprojectOrdinals, options.beatDisplay);
    conns = projected.connections;
    spanParams = projected.spanParams;
  } else if (hasParams) {
    spanParams = Object.keys(nextBySpan).length > 0
      ? { visibleCount: countVisibleNodes(conns), bySpan: nextBySpan }
      : undefined;
  } else {
    spanParams = slide.spanParams; // 无有效参数：原样（含陈旧参数），清不清由调用方决定
  }
  return { connections: conns, spanParams };
}

/**
 * 自由段端点跟随重映射（ADR-0009 §4 拖端点 = 移动意图：自由段**相对形态保持**、整体拉伸）。
 * `prevConns` = 拖拽前的连接点（提供旧端点用于求投影参数 t），`conns` = 已写新端点的连接点
 * （会被浅拷贝后改写段内 hidden 点）。段端点在两次快照中必须同下标（拖拽不增删结点，成立）。
 * 无 hidden 的段 → 原样返回。
 */
export function remapFreeSpanHidden(
  conns: ConnectionNote[],
  prevConns: ConnectionNote[],
  sp: ConnSpan,
  beatDisplay: number,
): ConnectionNote[] {
  const hasHidden = sp.end - sp.start > 1;
  if (!hasHidden) return conns;
  const oFrom = prevConns[sp.start]!;
  const oTo = prevConns[sp.end]!;
  const nFrom = conns[sp.start]!;
  const nTo = conns[sp.end]!;
  const oFromBeat = connTrueBeat(oFrom, beatDisplay);
  const oToBeat = connTrueBeat(oTo, beatDisplay);
  if (!(oToBeat > oFromBeat)) return conns;
  const nFromBeat = connTrueBeat(nFrom, beatDisplay);
  const nToBeat = connTrueBeat(nTo, beatDisplay);
  const out = [...conns];
  for (let i = sp.start + 1; i < sp.end; i++) {
    const p = prevConns[i]!;
    const t = (connTrueBeat(p, beatDisplay) - oFromBeat) / (oToBeat - oFromBeat);
    const laneChordOld = oFrom.lane + (oTo.lane - oFrom.lane) * t;
    const laneChordNew = nFrom.lane + (nTo.lane - nFrom.lane) * t;
    out[i] = {
      ...p,
      beat: nFromBeat + (nToBeat - nFromBeat) * t,
      lane: clamp(laneChordNew + (p.lane - laneChordOld), 0, 6),
    };
  }
  return out;
}
