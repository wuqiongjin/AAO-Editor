// 音符绘制共享原语（渲染域叶子模块）：
// 实绘（render.ts）/ 选中描边（selectionOverlay.ts）/ 幽灵预览（toolPreview.ts）三处共用同一份
// 坐标换算、精灵缩放、选款与方向键整组几何，避免「编排层 ↔ 子模块」反向 import 成环。
import { trueBeat } from '../chart/editing/ChartEndBounds';
import type { Coords } from './coords';
import {
  DIRECTIONAL_HEIGHT_SCALE, DIRECTIONAL_ICON_SIZE, NOTE_HEIGHT_SCALE, NOTE_ICON_SIZE,
} from './primitives/noteMetrics';
import type { ActiveNoteIcons, DirGroupVisual } from './skin/noteSkin';
import type { RenderCtx } from './types';
import type CanvasSpriteIcon from '../ui/CanvasSpriteIcon';
import type { SpriteIconConfig } from '../ui/CanvasSpriteIcon';

/**
 * 音符 / 滑条结点**选款**真正读到的输入：图标集 + 细分档 + 色觉辅助与镜向两个开关。
 * 收成结构子集是为了让**仿真场**（chart-preview 05）用同一份选款口径 —— 那边没有 `RenderCtx`
 * （不是编辑器画布），只有这几样；编辑器侧传完整帧天然满足，调用点不用改。
 */
export interface IconChoiceCtx {
  noteIcons: ActiveNoteIcons;
  beatDisplay: number;
  display?: { colorAssist?: boolean; mirror?: boolean } | undefined;
  /** 仿真场专用（chart-preview 104）：为 true 时按轨号取带舞台透视倾角的逐轨切片；默认 false（编辑器扁平） */
  perLane?: boolean;
}

/** 单次计算音符/结点的画布坐标；落在时间原点之前（pos < 0）返回 null（issue 63） */
export function noteCanvasPosIfVisible(
  c: Coords,
  rc: RenderCtx,
  lane: number,
  beat: number,
  subBeat?: number,
): { x: number; y: number } | null {
  const pos = rc.geometry.timeline.positionOfBeat(trueBeat(beat, subBeat, rc.beatDisplay));
  if (pos < 0) return null;
  return c.virtualToCanvas(c.getNoteVirtualX(lane), rc.geometry.virtualYOfPos(pos, rc.viewport.scale));
}

/** 音符精灵缩放：视口 scale × 节奏图示大小。实绘与幽灵必须同口径（ADR-0002 §4 / issue 252）。 */
export function noteSpriteScale(rc: Pick<RenderCtx, 'viewport' | 'display'>): number {
  return rc.viewport.scale * (rc.display?.noteSize ?? 1);
}

/**
 * 单键主精灵选款（与 renderNotes 同口径：描边贴合实际绘制的那枚墨迹）。
 * **标记优先级**：flick > skill > tapVirtual > tap —— issue 147 定案：只有**不带 flick 的单键**
 * 才会变成技能键款式，滑键自身带 `skill` 仍是滑键。幽灵预览（`renderNoteGhost`）也走这里，
 * 保证「幽灵 = 画布实绘同形」（ADR-0002 §4）。
 * 导出仅为可测（与 `slideNodeIconConfig` 同款）。
 */
export function singleIconConfig(rc: IconChoiceCtx, note: { lane: number; beat: number; subBeat?: number; flick?: boolean; skill?: boolean }): SpriteIconConfig {
  const icons = rc.noteIcons;
  const perLane = rc.perLane === true;
  if (note.flick) return perLane ? icons.flickLaneFor(note.lane) : icons.flickFor(note.lane);
  if (note.skill) return perLane ? icons.skillLaneFor(note.lane) : icons.skillFor(note.lane);
  // 色觉辅助（issue 39 #4）：款式会变 → ink 矩形可能随之变，描边跟着实际绘制走（配色不变，A8）
  if (rc.display?.colorAssist && !isHalfBeatAligned(note.beat, note.subBeat || 0, rc.beatDisplay)) {
    return perLane ? icons.tapVirtualLaneFor(note.lane) : icons.tapVirtualFor(note.lane);
  }
  return perLane ? icons.tapLaneFor(note.lane) : icons.tapFor(note.lane);
}

/** 滑条结点精灵选款（端点基底 / 中间结点 + flick·skill 覆盖）
 * **实绘（renderSlideBody）/ 选中描边（collectSelectionOutlines）/ 幽灵（renderSlideGhost、
 * slide 态 hover）/ 待连接锚点（renderSlideBuffer）四处共用这一份**（issue 65①）——
 * 旧 `renderSlideGhost` 对所有结点一律取端点款，拖中间结点时"中间那颗长得像单键"，
 * 违反 ADR-0002 §4 的既有不变式「幽灵 = 画布实绘同形」。 */
/** 导出仅为可测（与 `computeBackgroundDrawRect` 同款）：实绘/描边/幽灵/待连接锚点四处共用它。 */
export function slideNodeIconConfig(rc: IconChoiceCtx, conn: { lane: number; flick?: boolean; skill?: boolean }, isFirst: boolean, isLast: boolean): SpriteIconConfig {
  const icons = rc.noteIcons;
  const perLane = rc.perLane === true;
  const isEndpoint = isFirst || isLast;
  const base = isEndpoint
    ? (perLane ? icons.slideEndpointLaneFor(conn.lane) : icons.slideEndpointFor(conn.lane))
    : icons.slideAmongFor(conn.lane);
  // issue 145 #3：flick/skill 只有**端点**才渲染（中间结点一律按普通中间结点画）。
  // 数据仍允许带这些标记（谱面代码可改、导出原样），只是画布不表现 —— 实机也不表现。
  if (!isEndpoint) return base;
  // issue 147：端点同时带 flick + skill 时按**与单键同一份优先级**（flick 胜出）。
  // 此前这里 skill 在 spread 顺序上盖住 flick，与 `singleIconConfig` 相反 —— 两端点出现
  // 「技能键底图」而单键出现「滑键 + 箭头」，同一份标记在两种音符上表现不一致。
  // issue 221：flick 只有尾端点（isLast）才渲染；起始端点（isFirst）与中间结点均忽略 flick（对齐实机与 Bestdori）。
  if (isLast && conn.flick) return { ...base, ...(perLane ? icons.flickLaneFor(conn.lane) : icons.flickFor(conn.lane)) };
  if (conn.skill) return { ...base, ...(perLane ? icons.skillLaneFor(conn.lane) : icons.skillFor(conn.lane)) };
  return base;
}

/**
 * 方向键的侧别（只区分"组内几何朝哪边"）：预览镜像下左右互换（照 Bestdori `styleMirror` 的
 * `isLeft` 取反），因此调用方一律经本函数取图标组，别自己写 `isLeft ? 'L' : 'R'`。
 */
export const dirSideOf = (rc: IconChoiceCtx, isLeft: boolean): 'L' | 'R' =>
  isLeft !== (rc.display?.mirror === true) ? 'L' : 'R';

/**
 * 绘制方向键整组（issue 29 视觉修订 2026-08-24）：N 条覆盖轨道各贴一枚扁平本体 +
 * note_flick_top_l/r 箭头组合到最外侧（几何由构建期墨迹推导，见 noteSkin.ts）。
 * 本体轨道间距只随视口 scale（贴轨道）；箭头重叠量随 spriteScale（随 noteSize 等比）。
 *
 * **导出**（issue 185）：片段缩略图要画"组合形态"的方向键 —— 自己按轨摆散点会画成几个互不相连的
 * 小块（用户 2026-10-31 验收指出）。抽成只吃 `spriteIcon` + 缩放的结构参数，两处共用同一份组合几何。
 */
export function renderDirGroup(
  ctx: CanvasRenderingContext2D,
  spriteIcon: Pick<CanvasSpriteIcon, 'render'>,
  group: DirGroupVisual,
  anchorX: number,
  anchorY: number,
  spriteScale: number,
  /** 本体逐轨偏移的换算（默认 = 调用方视口 scale；缩略图传自己的"每虚拟 px 的屏幕 px"） */
  viewportScale: number = 1,
) {
  // 预览镜像（chart-preview 08）：整组连箭头一起翻到另一侧 —— **锚点**由 Coords 镜像（lane → 6-lane）、
  // **侧别**由 dirSideOf 互换（组内偏移/箭头朝向是相对锚点定义的，随侧别自然翻过去，别再取反一次）。
  for (const b of group.bodies) {
    spriteIcon.render(ctx, {
      ...b.config,
      canvasX: anchorX + b.offsetVirtualX * viewportScale,
      canvasY: anchorY,
      canvasSize: DIRECTIONAL_ICON_SIZE, canvasWidth: DIRECTIONAL_ICON_SIZE,
      canvasHeight: DIRECTIONAL_ICON_SIZE * DIRECTIONAL_HEIGHT_SCALE,
      scale: spriteScale, renderLayer: 'main',
    });
  }
  const cv = group.chevron;
  if (cv) {
    spriteIcon.render(ctx, {
      ...cv.config,
      canvasX: anchorX + cv.offsetVirtualX * viewportScale + cv.extraDesignX * spriteScale,
      canvasY: anchorY,
      canvasSize: DIRECTIONAL_ICON_SIZE, canvasWidth: cv.drawW, canvasHeight: cv.drawH,
      scale: spriteScale, renderLayer: 'main',
    });
  }
}

/**
 * 色觉辅助（issue 39 #4）半拍判断：音符精确拍位 pos = beat + subBeat/beatDisplay
 * （与 getNoteVirtualY 同一折算口径）是否落在 0.5 拍整数倍上。
 * 实拍（普通）款式 = 半拍整数倍；其余细分（如 1/4 拍的 0.25 偏移）→ 虚拍款式。
 * beatDisplay 含 3/6/12 等非 2 幂网格（1/3 拍二进制不可精确表示），故用容差判整。
 */
export function isHalfBeatAligned(beat: number, subBeat: number, beatDisplay: number): boolean {
  const pos = beat + (subBeat > 0 ? subBeat / beatDisplay : 0);
  return Math.abs(pos * 2 - Math.round(pos * 2)) < 1e-9;
}

/** 构造 flick 顶部箭头装饰器锚点（实绘与幽灵共用同一宽高与缩放口径） */
export function flickDecoratorAnchor(
  rc: RenderCtx,
  lane: number,
  canvasX: number,
  canvasY: number,
) {
  const flickCfg = rc.noteIcons.flickFor(lane);
  return {
    canvasX,
    canvasY,
    drawW: flickCfg.out?.w ?? NOTE_ICON_SIZE,
    drawH: flickCfg.out?.h ?? NOTE_ICON_SIZE * NOTE_HEIGHT_SCALE,
  };
}
