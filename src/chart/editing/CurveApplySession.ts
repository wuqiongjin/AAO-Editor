// 曲线作用浮标（Curve apply chip，issue 294 / ADR-0009 2026-12-17 修订）纯逻辑模块：
// 负责探测既有弯曲段变更、计算可用作用方式、预存目标段极值、重算目标段与浮标轨外定位（零 React 依赖）。
import type { ChartNote, ConnectionNote, LongNote, SlideNote } from '../types';
import { isSlideLike, slideSpans } from './SlideSegments';
import { applyParamToSelectedSpans, connTrueBeat, sampleLaneProfile } from './SpanCurve';
import { noteEqual } from './NotesEqual';
import { spanParamFromCurveConfig, type CurveConfig } from './CurveTool';
import type { MatrixTool } from './ToolActionMatrix';
import {
  shapeTemplateById,
  templateSupportsFill,
  templateSupportsSpanApply,
  type SpanApplyMode,
} from './ShapeTemplates';

export interface CurveApplyTarget {
  noteIndex: number;
  ordinals: Set<number>;
}

/** 目标段在谱面坐标中的极值（用于渲染帧 O(1) 投影，兼容镜向与倒流区） */
export interface CurveApplyBounds {
  minBeat: number;
  maxBeat: number;
  minLane: number;
  maxLane: number;
  spanCount: number;
}

export interface CurveApplySession {
  /** 操作前的谱面快照（改口与实时调参始终基于此处原曲线重算） */
  baseNotes: ChartNote[];
  targets: CurveApplyTarget[];
  /** 当前生效的作用方式 */
  mode: SpanApplyMode;
  /** 是否主动点击过浮标（false = 阶段一改面板直接落定防误改；true = 阶段二实时跟随调参） */
  engaged: boolean;
  /** 当前历史栈顶谱面引用（与外部 notes 不等说明已被其它编辑/撤销覆盖 → 结束会话） */
  appliedNotes: ChartNote[];
  /** 最近一次用于计算本次结果的曲线配置 */
  config: CurveConfig;
  /** 预计算的谱面坐标极值（按当前 appliedNotes，改口/调参后更新） */
  bounds: CurveApplyBounds;
  /** 开启会话时的持工具态（用于兼容非 curve 态按 Shift+W 弹出，并在切换工具时自动落定关闭） */
  armedTool: MatrixTool | null;
}

/** 画布每帧投影出的屏幕锚点（画布 CSS 像素） */
export interface CurveApplyAnchor {
  left: number;
  right: number;
  top: number;
  bottom: number;
  trackLeft: number;
  trackRight: number;
  canvasW: number;
  canvasH: number;
  spanCount: number;
  /** 右侧安全留白（避让边缘/叠加滚动条；瞬时浮标允许覆于小地图上方，issue 306） */
  rightSafeInset: number;
}

export interface ChipPlacement {
  left: number;
  top: number;
  side: 'right' | 'left';
  leader?: { x1: number; x2: number; y: number };
}

/** 当前配置下可用作用方式（前提：目标段已验证存在弯曲偏离，故满足相对弦偏移型即支持 `along`） */
export function availableSpanApplyModes(config: CurveConfig): SpanApplyMode[] {
  const tp = config.templateId ? shapeTemplateById(config.templateId) : undefined;
  const out: SpanApplyMode[] = ['replace'];
  if (!tp || !templateSupportsSpanApply(tp)) return out;
  out.push('along');
  if (templateSupportsFill(tp)) out.push('fill');
  return out;
}

type SetNotesObservedOp = {
  t: 'setNotes';
  notes: ChartNote[];
  curveApplyTargets?: CurveApplyTarget[];
};

/** `applyOps` 中用于判定曲线作用浮标生命周期的最小 op 切片（兼容 `MatrixOp | GestureOp`） */
export type CurveApplyObservedOp = SetNotesObservedOp | { t: Exclude<string, 'setNotes'> };

function isSetNotesObservedOp(op: CurveApplyObservedOp): op is SetNotesObservedOp {
  return op.t === 'setNotes';
}

/**
 * 根据一次实际执行的 `applyOps` 批次，决定曲线作用浮标的下一步状态：
 * - `ops.length === 0`（空操作）→ `'keep'`，不打断现有浮标；
 * - 仅当批次中含有曲线工具显式标记 `curveApplyTargets` 的 `setNotes`、且当前模板支持叠加、
 *   且操作前至少有一段存在弯曲偏离时 → 开启新会话；
 * - 其余任何生效 op（镜像、删段拉直、右键删、键型换型、画笔/两击新建、组合、复制、开弹窗、挂锚点等）
 *   → 统一落定关闭 `{ session: null }`，彻底杜绝误判与状态重叠。
 */
export function resolveCurveApplySessionFromOps(
  ops: readonly CurveApplyObservedOp[],
  beforeNotes: ChartNote[],
  curveConfig: CurveConfig | null | undefined,
  beatDisplay: number,
  armedTool: MatrixTool | null,
): 'keep' | { session: CurveApplySession | null } {
  if (ops.length === 0) return 'keep';
  if (curveConfig && availableSpanApplyModes(curveConfig).length >= 2) {
    for (const op of ops) {
      if (!isSetNotesObservedOp(op)) continue;
      const targets = op.curveApplyTargets;
      if (targets && targets.length > 0 && targetsHaveCurvedContour(beforeNotes, targets, beatDisplay)) {
        const bounds = computeSessionBounds(op.notes, targets, beatDisplay);
        if (bounds) {
          return {
            session: {
              baseNotes: beforeNotes,
              targets,
              mode: 'replace',
              engaged: false,
              appliedNotes: op.notes,
              config: curveConfig,
              bounds,
              armedTool,
            },
          };
        }
      }
    }
  }
  return { session: null };
}

const CONTOUR_SAMPLE_RATIOS = [0.1, 0.25, 0.4, 0.5, 0.6, 0.75, 0.9] as const;

/** 目标段中是否至少有一段相对起终点直弦存在有效弯曲偏离（普通直线段 / 被捏直段返回 false） */
export function targetsHaveCurvedContour(
  notes: readonly ChartNote[],
  targets: readonly CurveApplyTarget[],
  beatDisplay: number,
): boolean {
  for (const target of targets) {
    const slide = notes[target.noteIndex];
    if (!isSlideLike(slide)) continue;
    const spans = slideSpans(slide.connections);
    for (const ord of target.ordinals) {
      const sp = spans[ord];
      if (!sp) continue;
      const from = slide.connections[sp.start]!;
      const to = slide.connections[sp.end]!;
      const middle = slide.connections.slice(sp.start + 1, sp.end);
      if (middle.length === 0) continue;
      const lanes = sampleLaneProfile(from, middle, to, CONTOUR_SAMPLE_RATIOS, beatDisplay);
      for (let i = 0; i < CONTOUR_SAMPLE_RATIOS.length; i++) {
        const chord = from.lane + (to.lane - from.lane) * CONTOUR_SAMPLE_RATIOS[i]!;
        if (Math.abs(lanes[i]! - chord) > 1e-4) return true;
      }
    }
  }
  return false;
}

/** 预计算目标段在谱面坐标中的 (beat, lane) 极值，供渲染帧 O(1) 投影 */
export function computeSessionBounds(
  notes: readonly ChartNote[],
  targets: readonly CurveApplyTarget[],
  beatDisplay: number,
): CurveApplyBounds | null {
  let minBeat = Infinity;
  let maxBeat = -Infinity;
  let minLane = Infinity;
  let maxLane = -Infinity;
  let spanCount = 0;
  for (const target of targets) {
    const slide = notes[target.noteIndex];
    if (!isSlideLike(slide)) continue;
    const spans = slideSpans(slide.connections);
    for (const ord of target.ordinals) {
      const sp = spans[ord];
      if (!sp) continue;
      spanCount++;
      for (let i = sp.start; i <= sp.end; i++) {
        const pt = slide.connections[i]!;
        const tb = connTrueBeat(pt, beatDisplay);
        if (tb < minBeat) minBeat = tb;
        if (tb > maxBeat) maxBeat = tb;
        if (pt.lane < minLane) minLane = pt.lane;
        if (pt.lane > maxLane) maxLane = pt.lane;
      }
    }
  }
  if (spanCount === 0 || !Number.isFinite(minBeat)) return null;
  return { minBeat, maxBeat, minLane, maxLane, spanCount };
}

/** 基于操作前原谱面快照 + 新方式/新配置重算目标段 */
export function recomputeSessionNotes(
  baseNotes: readonly ChartNote[],
  targets: readonly CurveApplyTarget[],
  config: CurveConfig,
  mode: SpanApplyMode,
  beatDisplay: number,
): ChartNote[] {
  const param = spanParamFromCurveConfig(config);
  const replacements = new Map<number, SlideNote | LongNote>();
  for (const target of targets) {
    const slide = baseNotes[target.noteIndex];
    if (!isSlideLike(slide)) continue;
    const next = applyParamToSelectedSpans(slide, target.ordinals, param, beatDisplay, mode);
    if (!noteEqual(slide, next)) replacements.set(target.noteIndex, next);
  }
  return baseNotes.map((n, i) => replacements.get(i) ?? n);
}

/** 操作前的原段轨迹（用于 `along` / `fill` 时画布淡青虚线参照；按 ADR-0009 §2.2 稳定 beat 排序匹配显示投影） */
export function sessionGuidePaths(
  baseNotes: readonly ChartNote[],
  targets: readonly CurveApplyTarget[],
  beatDisplay: number,
): { points: readonly ConnectionNote[] }[] {
  const out: { points: readonly ConnectionNote[] }[] = [];
  for (const target of targets) {
    const slide = baseNotes[target.noteIndex];
    if (!isSlideLike(slide)) continue;
    const spans = slideSpans(slide.connections);
    for (const ord of target.ordinals) {
      const sp = spans[ord];
      if (!sp) continue;
      const pts = slide.connections.slice(sp.start, sp.end + 1);
      // 稳定按真拍排序（保留同拍数组序），与 displayConnections / sampleLaneProfile 同口径
      pts.sort((a, b) => connTrueBeat(a, beatDisplay) - connTrueBeat(b, beatDisplay));
      out.push({ points: pts });
    }
  }
  return out;
}

const EDGE_PAD = 8;
const GUTTER_GAP = 12;
const LEADER_GAP = 6;
/** 预留给右下角 HUD（已过/总数）的底部安全区，避免右侧浮标与其撞车 */
const BOTTOM_HUD_SAFE_H = 38;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(v, hi));
}

/**
 * 计算轨外浮标落位（同行轨外 `gutter`，目标段完全滚出视口返回 null）：
 * - 优先轨道右外沿（`max(trackRight, 段右缘) + 12px`），扣除右侧边缘/叠加滚动条留白（瞬时浮标允许覆于小地图上方，issue 306）；
 * - 右侧放不下时自动翻转至轨道左外沿（`min(trackLeft, 段左缘) - chipW - 12px`）；
 * - 两侧都放不下时退化钳制在画布安全区内；
 * - 单段且浮标与段体存在水平间隙、且纵向上落在段高范围内时输出淡青虚引线。
 */
export function placeCurveApplyChip(
  anchor: CurveApplyAnchor,
  chipW: number,
  chipH: number,
): ChipPlacement | null {
  if (anchor.bottom < 0 || anchor.top > anchor.canvasH) return null;

  const visTop = clamp(anchor.top, 0, anchor.canvasH);
  const visBottom = clamp(anchor.bottom, 0, anchor.canvasH);
  const midY = (visTop + visBottom) / 2;

  const rightBound = anchor.canvasW - anchor.rightSafeInset - EDGE_PAD;
  const preferredRightX = Math.max(anchor.trackRight, anchor.right) + GUTTER_GAP;
  const preferredLeftX = Math.min(anchor.trackLeft, anchor.left) - chipW - GUTTER_GAP;

  let side: 'right' | 'left';
  let left: number;
  if (preferredRightX + chipW <= rightBound) {
    side = 'right';
    left = preferredRightX;
  } else if (preferredLeftX >= EDGE_PAD) {
    side = 'left';
    left = preferredLeftX;
  } else {
    // 两侧轨外都放不下：选空间更大的一侧贴边钳制
    const spaceRight = rightBound - anchor.trackRight;
    const spaceLeft = anchor.trackLeft - EDGE_PAD;
    side = spaceRight >= spaceLeft ? 'right' : 'left';
    left = clamp(side === 'right' ? preferredRightX : preferredLeftX, EDGE_PAD, Math.max(EDGE_PAD, rightBound - chipW));
  }

  const maxTop = Math.max(
    EDGE_PAD,
    anchor.canvasH - chipH - (side === 'right' ? BOTTOM_HUD_SAFE_H : EDGE_PAD),
  );
  const top = clamp(midY - chipH / 2, EDGE_PAD, maxTop);
  const cy = top + chipH / 2;

  let leader: { x1: number; x2: number; y: number } | undefined;
  if (anchor.spanCount === 1 && cy >= anchor.top - 4 && cy <= anchor.bottom + 4) {
    if (side === 'right' && left > anchor.right + LEADER_GAP + 4) {
      leader = { x1: anchor.right + LEADER_GAP, x2: left, y: cy };
    } else if (side === 'left' && left + chipW + LEADER_GAP + 4 < anchor.left) {
      leader = { x1: left + chipW, x2: anchor.left - LEADER_GAP, y: cy };
    }
  }

  return { left, top, side, leader };
}
