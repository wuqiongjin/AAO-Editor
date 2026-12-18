// 工具 / 拖拽幽灵预览（从 render.ts 拆出，issue 18）：
// 承接镜像 / 批量 / 草稿 / 放置 / 粘贴幽灵与 BPM 幽灵；仲裁收成纯函数 `resolveToolPreviewPlan`，
// 数据相关判定与绘制留在入口；同稳定输入走单槽记忆化跳过重复烘焙。
import type { BpmNote, ChartNote, SelectionItem, SlideNote } from '../chart/types';
import { ChartGeometry } from '../chart/geometry/ChartGeometry';
import { shiftGroupToAnchor } from '../chart/editing/NoteEditing';
import { timeMirrorGhostNotes, verticalMirrorTargets } from '../chart/editing/TimeMirror';
import { horizontalMirrorGhostNotes, horizontalMirrorTargets } from '../chart/editing/HorizontalMirror';
import { makeCoords, type Coords } from './coords';
import { findItemAt } from './hitTest/hitTest';
import { regionIdentity, visibleEnds } from '../chart/editing/SlideSegments';
import { selectionCoversHit } from '../chart/editing/SelectionPredicates';
import { freezeGestureCursor } from '../chart/editing/CanvasGesture';
import { combineSelectionGhost } from '../chart/editing/SlideCombination';
import {
  curveBoxGhostNotes, spanParamFromCurveConfig, type CurveConfig,
} from '../chart/editing/CurveTool';
import { previewSpanConnections } from '../chart/editing/SpanCurve';
import { renderSegmentBand, renderSpanBands } from './bandDrawing';
import {
  dirSideOf, flickDecoratorAnchor, noteCanvasPosIfVisible, noteSpriteScale, renderDirGroup,
  singleIconConfig, slideNodeIconConfig,
} from './noteDrawing';
import {
  NOTE_HEIGHT_SCALE, NOTE_ICON_SIZE, SLIDE_HEIGHT_SCALE, SLIDE_ICON_SIZE,
} from './primitives/noteMetrics';
import { bpmLabelColor } from './bpmLabelStyle';
import {
  bpmGutterYIntersectsCanvas, bpmLabelAnchorY, drawGutterLabel, GUTTER_LABEL_FONT_PX, layoutGutterLabel,
} from './gutterLabels';
import { normalizeGridStyle } from './gridStyle';
import { curveRegionHoverActive, frameSelectionBoxItems } from './selectionOverlay';
import type { RenderCtx } from './types';
import type { SpriteIconConfig } from '../ui/CanvasSpriteIcon';

/**
 * 幽灵透明度（issue 283：显式传参，**禁止隐式读取 `ctx.globalAlpha`** —— 单测的
 * `makeNoopCtx()` Proxy 读属性会返回函数，`NaN` 会悄悄污染整个 alpha 链）。
 * issue 287：图标与连接带体拆成两档——
 * - `icon`：音符 / 结点图标（含 flick 挂件）直接用它；
 * - `band`：连接带体按 `band × slideOpacity` 绘制。
 * 带体需较高基值才读得清（283 验收：0.45 / 0.65 偏淡），图标则须压低以免与 1.0 实绘音符混淆。
 * 值见 ADR-0002 §4；拖拽交互语义见 ADR-0008 §6。
 */
interface GhostAlpha { readonly icon: number; readonly band: number }
const TOOL_GHOST: GhostAlpha = { icon: 0.45, band: 0.6 };
/** 拖拽移动落点幽灵 */
const DRAG_GHOST: GhostAlpha = { icon: 0.65, band: 0.8 };

/** 渲染单个精灵图标（幽灵/预览用；透明度由调用方 ctx.globalAlpha 控制） */
function renderSpriteGhost(ctx: CanvasRenderingContext2D, rc: RenderCtx, icon: SpriteIconConfig, cx: number, cy: number, size: number, heightScale: number) {
  // issue 40：主音符矩形已收紧到墨迹，ghost 也用 out 保持一致；方向滑键等无 out 用传入尺寸
  const w = icon.out?.w ?? size;
  const h = icon.out?.h ?? size * heightScale;
  rc.spriteIcon.render(ctx, {
    ...icon,
    canvasX: cx, canvasY: cy,
    canvasSize: size, canvasWidth: w, canvasHeight: h,
    // issue 252：与实绘同口径（viewport.scale × noteSize）；此前只乘视口 scale，节奏图示大小对幽灵图标无效
    scale: noteSpriteScale(rc),
  });
}

/** 渲染一条滑条的完整外观幽灵（连接带 + 各结点图标） */
function renderSlideGhost(
  ctx: CanvasRenderingContext2D,
  c: Coords,
  rc: RenderCtx,
  note: { connections: SlideNote['connections'] },
  ghost: GhostAlpha,
) {
  const conns = note.connections;
  const ends = visibleEnds(conns);
  if (ends.first < 0) return; // issue 106：全 hidden → 幽灵也无（幽灵 = 实绘同形）
  // 与实绘同口径（幽灵 = 实绘同形）：同一个 renderSpanBands（逻辑段分组 + SP 材质 + 车道横向截面）。
  // issue 283 / 287：带体统一「幽灵带体档 × slideOpacity」——SP 光栅带不再以 100% 实绘亮度绘制；图标走 icon 档。
  renderSpanBands(ctx, c, rc, conns, ghost.band * (rc.display?.slideOpacity ?? 1));
  ctx.save();
  ctx.globalAlpha = ghost.icon;
  conns.forEach((conn, i) => {
    if (conn.hidden) return; // 与 renderSlideBody 同口径：重合衔接点不画图标（幽灵 = 实绘同形）
    const cpt = noteCanvasPosIfVisible(c, rc, conn.lane, conn.beat, conn.subBeat);
    if (!cpt) return; // issue 63 / 302：时间原点之前（pos < 0）的结点图标不画（与 renderSlideBody / renderSpanBands 同口径）
    // issue 65①：端点/中间结点各取各自款式（旧实现一律端点款 → 中间结点在幽灵里像单键）
    const icon = slideNodeIconConfig(rc, conn, i === ends.first, i === ends.last);
    renderSpriteGhost(ctx, rc, icon, cpt.x, cpt.y, SLIDE_ICON_SIZE, SLIDE_HEIGHT_SCALE);
  });
  // issue 286 #2：与 renderSlideBody / renderNoteGhost 同口径补尾端 flick 顶部箭头挂件
  const dec = rc.noteIcons.flickTopDecorator;
  const tail = conns[ends.last]!;
  if (dec && tail.flick) {
    const cpt = noteCanvasPosIfVisible(c, rc, tail.lane, tail.beat, tail.subBeat);
    if (cpt) {
      const anchor = flickDecoratorAnchor(rc, tail.lane, cpt.x, cpt.y);
      rc.spriteIcon.renderDecorator(ctx, anchor, dec, noteSpriteScale(rc));
    }
  }
  ctx.restore();
}

/** 渲染一个音符的完整外观幽灵（真实图标；方向键保留 length 变体） */
function renderNoteGhost(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx, note: ChartNote, ghost: GhostAlpha) {
  const icons = rc.noteIcons;
  if (note.type === "Single") {
    const cpt = noteCanvasPosIfVisible(c, rc, note.lane, note.beat, note.subBeat);
    if (!cpt) return; // issue 63 / 302：时间原点之前（pos < 0）的幽灵图标不画（与 renderNotesBody 同口径）
    // issue 147：选款并入 `singleIconConfig`（含色觉辅助的虚拍款），与实绘共用一份优先级，
    // 不再在这里重写一遍标记链（重写过一次就已经漂过一次的方向）。
    const icon = singleIconConfig(rc, note);
    ctx.save();
    ctx.globalAlpha = ghost.icon;
    renderSpriteGhost(ctx, rc, icon, cpt.x, cpt.y, NOTE_ICON_SIZE, NOTE_HEIGHT_SCALE);
    // 滑键幽灵此前只有本体、缺顶部箭头（与画布实绘不一致）→ 补挂件，锚点口径同 renderNotes 的第二层
    if (note.flick && icons.flickTopDecorator) {
      const anchor = flickDecoratorAnchor(rc, note.lane, cpt.x, cpt.y);
      rc.spriteIcon.renderDecorator(ctx, anchor, icons.flickTopDecorator, noteSpriteScale(rc));
    }
    ctx.restore();
  } else if (note.type === "LDirectional" || note.type === "RDirectional") {
    const cpt = noteCanvasPosIfVisible(c, rc, note.lane, note.beat, note.subBeat);
    if (!cpt) return;
    // issue 29：与 renderNotes 同构（扁平本体 ×N + 外侧箭头）；侧别交给 dirSideOf（镜像会互换）
    const len = note.length;
    ctx.save();
    ctx.globalAlpha = ghost.icon;
    renderDirGroup(ctx, rc.spriteIcon, icons.dirGroup(dirSideOf(rc, note.type === "LDirectional"), len), cpt.x, cpt.y, noteSpriteScale(rc), rc.viewport.scale);
    ctx.restore();
  } else if (note.type === "Slide" || note.type === "Long") {
    renderSlideGhost(ctx, c, rc, note, ghost);
  }
}

/** 放置工具态幽灵：按工具构造一个代表音符（方向键默认 length=1） */
function ghostNoteForTool(tool: string, lane: number, beat: number): ChartNote | null {
  switch (tool) {
    case 'single': return { type: "Single", lane, beat, subBeat: 0 };
    case 'flick': return { type: "Single", lane, beat, subBeat: 0, flick: true };
    case 'skill': return { type: "Single", lane, beat, subBeat: 0, skill: true };
    case 'ldirectional': return { type: "LDirectional", lane, beat, subBeat: 0, length: 1 };
    case 'rdirectional': return { type: "RDirectional", lane, beat, subBeat: 0, length: 1 };
    default: return null;
  }
}

/** 按音符类型分派幽灵绘制（左右 / 上下镜像共用；core 已滤掉不可镜像类型） */
function drawGhostNotes(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx, notes: readonly ChartNote[], ghost: GhostAlpha) {
  for (const note of notes) {
    if (note.type === "Slide" || note.type === "Long") renderSlideGhost(ctx, c, rc, note, ghost);
    else renderNoteGhost(ctx, c, rc, note, ghost);
  }
}

/** 幽灵单槽记忆化键（issue 18）：用稳定输入 + 目标条目**内容**比对，不挂每帧新建的临时数组引用 */
interface MirrorGhostKey {
  mode: 'horizontal' | 'vertical';
  notes: readonly ChartNote[];
  items: readonly SelectionItem[];
  beatDisplay: number;
  stretchCurveOnNodeDrag: boolean | undefined;
  geometry: RenderCtx['geometry'];
}

let mirrorGhostSlot: { key: MirrorGhostKey; ghosts: ChartNote[] } | null = null;

/** 选区条目内容比较（`horizontalMirrorTargets` / `verticalMirrorTargets` 每帧会重建目标数组引用） */
function sameSelectionItems(a: readonly SelectionItem[], b: readonly SelectionItem[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!;
    if (x.kind !== y.kind || x.noteIndex !== y.noteIndex) return false;
    if (x.kind === 'note') continue;
    if (y.kind === 'note' || x.connIndex !== y.connIndex) return false;
  }
  return true;
}

function sameMirrorGhostKey(a: MirrorGhostKey, b: MirrorGhostKey): boolean {
  return a.mode === b.mode
    && a.notes === b.notes
    && a.beatDisplay === b.beatDisplay
    && a.stretchCurveOnNodeDrag === b.stretchCurveOnNodeDrag
    && a.geometry === b.geometry
    && sameSelectionItems(a.items, b.items);
}

/**
 * issue 272：左右翻转幽灵——与执行层**同源**（`horizontalMirrorGhostNotes`）。
 * 旧实现按子件手写拼凑幽灵（段只镜像两点、结点一律画成普通单键），与点击实际执行的
 * 「逻辑段整体 / 单端曲线跟随」脱节；现直接消费 issue 273 的纯函数核心：
 * - 有变化的音符 = 整条变换后的形态（含 hidden 连接带、端帽 / among / flick / skill 选款随重烘焙同步）；
 * - 无变化的目标里只有点音符画原地幽灵（悬停反馈），自对称直滑条不叠画冗余带体。
 * 目标集由 `horizontalMirrorTargets` 解析（与单击同源），本函数只负责按音符类型分派绘制。
 * issue 18：同稳定输入（光标在选区内微移）复用单槽记忆化结果，跳过重复烘焙。
 */
function drawHorizontalMirrorGhosts(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx, items: readonly SelectionItem[], ghost: GhostAlpha) {
  const key: MirrorGhostKey = {
    mode: 'horizontal',
    notes: rc.notes,
    items,
    beatDisplay: rc.beatDisplay,
    stretchCurveOnNodeDrag: rc.display?.stretchCurveOnNodeDrag,
    geometry: rc.geometry,
  };
  let ghosts: ChartNote[];
  if (mirrorGhostSlot && sameMirrorGhostKey(mirrorGhostSlot.key, key)) {
    ghosts = mirrorGhostSlot.ghosts;
  } else {
    ghosts = horizontalMirrorGhostNotes(rc.notes, items, {
      beatDisplay: rc.beatDisplay,
      stretchCurveOnNodeDrag: rc.display?.stretchCurveOnNodeDrag,
    });
    mirrorGhostSlot = { key, ghosts };
  }
  drawGhostNotes(ctx, c, rc, ghosts, ghost);
}

/**
 * issue 270：上下翻转（时间轴镜像）的幽灵预览——**与实际执行同源**（同一 `timeMirrorSelection`），
 * 只画 actionable 的结果（changed 的位移幽灵 + 无位移的原地幽灵）；`< 0` 拒绝时 actionable = [] → 不画。
 * 每帧只过滤已算好的选区条目，不重扫全谱。
 * issue 18：同稳定输入复用单槽记忆化结果（`geometry` 计入键，原点判据变化必失效）。
 */
function drawTimeMirrorGhosts(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx, items: readonly SelectionItem[], ghost: GhostAlpha) {
  const key: MirrorGhostKey = {
    mode: 'vertical',
    notes: rc.notes,
    items,
    beatDisplay: rc.beatDisplay,
    stretchCurveOnNodeDrag: undefined,
    geometry: rc.geometry,
  };
  let ghosts: ChartNote[];
  if (mirrorGhostSlot && sameMirrorGhostKey(mirrorGhostSlot.key, key)) {
    ghosts = mirrorGhostSlot.ghosts;
  } else {
    ghosts = timeMirrorGhostNotes(rc.notes, items, {
      beatDisplay: rc.beatDisplay,
      isBeforeOrigin: (beat) => rc.geometry.isBeforeOrigin(beat),
    });
    mirrorGhostSlot = { key, ghosts };
  }
  drawGhostNotes(ctx, c, rc, ghosts, ghost);
}

/**
 * 悬停命中项（渲染层兜底口径）：优先复用组件注入的 `rc.hoverItem`（issue 56 C6：热路径不重跑命中），
 * 仅旧调用方未传（`undefined`）时按 `hoverPos` 现算；显式 `null` = 已算过且无命中。
 * 镜像 / 曲线段幽灵共用同一份口径（issue 275），避免两处手写时漂移。
 */
function previewHoverHit(rc: RenderCtx): SelectionItem | null {
  if (rc.hoverItem !== undefined) return rc.hoverItem;
  if (!rc.hoverPos) return null;
  // noteSize 必须与画布七处命中同口径（issue 82：命中盒随节奏图示大小缩放）
  return findItemAt(rc.hoverPos.cx, rc.hoverPos.cy, {
    geometry: rc.geometry, viewport: rc.viewport, beatDisplay: rc.beatDisplay,
    notes: rc.notes, noteSize: rc.display?.noteSize,
  });
}

/**
 * 镜像工具态幽灵（issue 272）：框选与悬停都只读**对象**信息，不消费栅格落点 `pos`。
 * - 框选：直接用 `rc.selectionBox` 现算框内条目（松手前即预览实际执行结果）；
 * - 悬停：优先复用画布在 `hoverPos` 变更时算好的 `rc.hoverItem`（issue 56 C6，热路径不重跑命中），
 *   仅旧调用方未传（`undefined`）时兜底 `findItemAt`；显式 `null` = 已算过且无命中。
 * 目标集解析与点击执行同源：上下翻转 `verticalMirrorTargets` / 左右翻转 `horizontalMirrorTargets`。
 */
function drawMirrorPreview(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx, ghost: GhostAlpha) {
  const vertical = rc.mirrorMode === 'vertical';
  if (rc.selectionBox) {
    // issue 18：复用帧级框选条目（renderChart 预计算一次，未预置时按需自算兜底）
    const boxItems = frameSelectionBoxItems(rc);
    if (vertical) drawTimeMirrorGhosts(ctx, c, rc, boxItems, ghost);
    else drawHorizontalMirrorGhosts(ctx, c, rc, boxItems, ghost);
    return;
  }
  const hit = previewHoverHit(rc);
  if (!hit) return;
  if (vertical) {
    const targets = verticalMirrorTargets(rc.notes, hit, rc.selectedItems);
    if (targets) drawTimeMirrorGhosts(ctx, c, rc, targets, ghost);
  } else {
    const targets = horizontalMirrorTargets(rc.notes, hit, rc.selectedItems);
    if (targets) drawHorizontalMirrorGhosts(ctx, c, rc, targets, ghost);
  }
}

/**
 * issue 276 / ADR-0002 §4：`slide` / `curve` 的**批量结果**幽灵（选区命中 / 框选拖拽）。
 * 这两种工具命中选区、或在框选期间松手时执行的是批量动作（`clickOps` / `curveToolClickOps` /
 * `boxSelectOps`），预览必须画批量结果，而不是光标吸附格处的孤立单格幽灵：
 * - `slide` = `combineSelectionIntoSlide` 口径（来源 ≥ 2 才成条）；
 * - `curve` = `curveBoxOps` 口径（组合 + 按选区精确粒度作用于被选中的逻辑段，issue 279）。
 * 与执行共用 SlideCombination / CurveTool 的纯函数核心，只产出变更滑条，不复制全谱。
 * 对象预览不消费栅格落点 `pos` → 放在 `renderToolPreview` 前半段；批量成立时连锚点连线一并
 * 让位（Q4=1：已挂首击锚点仍以批量动作为先）。
 * issue 18：同稳定输入（光标在选区内微移）复用单槽记忆化结果，跳过重复组合/重烘焙。
 *
 * @returns `'handled'` = 已按批量结果绘制（框选期无结果也返回它——框角不得再画孤立端点，
 *          只留 `collectSelectionOutlines` 的框选高亮）；
 *          `'fallback'` = 命中选区但批量不成立（来源 < 2 / 无实际变更）→ 走工具自身回落；
 *          `null` = 不在批量场景。
 */
interface BatchGhostKey {
  tool: 'slide' | 'curve';
  notes: readonly ChartNote[];
  items: readonly SelectionItem[];
  curveConfig: CurveConfig | null;
  beatDisplay: number;
}

let batchGhostSlot: { key: BatchGhostKey; ghosts: ChartNote[] } | null = null;

function sameBatchGhostKey(a: BatchGhostKey, b: BatchGhostKey): boolean {
  return a.tool === b.tool
    && a.notes === b.notes
    && a.curveConfig === b.curveConfig
    && a.beatDisplay === b.beatDisplay
    && sameSelectionItems(a.items, b.items);
}

function drawSlideCurveBatchPreview(
  ctx: CanvasRenderingContext2D,
  c: Coords,
  rc: RenderCtx,
): 'handled' | 'fallback' | null {
  const sliding = rc.armedTool === 'slide';
  const curving = rc.armedTool === 'curve' && !rc.penActive;
  if (!sliding && !curving) return null;

  let items: readonly SelectionItem[];
  const inBox = rc.selectionBox !== null;
  if (rc.selectionBox) {
    // 框选与松手执行同源：松手时 `boxSelectOps` 就吃这一份框内条目
    // issue 18：复用帧级框选条目（renderChart 预计算一次，未预置时按需自算兜底）
    items = frameSelectionBoxItems(rc);
  } else {
    const hit = previewHoverHit(rc);
    if (!hit || !selectionCoversHit(hit, rc.selectedItems)) return null;
    // 与执行同源：`curveBoxOps`（`curveToolClickOps`）与 `combineSelectionIntoSlide`
    // 均原生支持 `{kind:'note'}` 整条滑条，不再展开（issue 285 #4）。
    items = rc.selectedItems;
  }

  const tool: 'slide' | 'curve' = sliding ? 'slide' : 'curve';
  const curveConfig = sliding ? null : (rc.curveConfig ?? null);
  const key: BatchGhostKey = {
    tool,
    notes: rc.notes,
    items,
    curveConfig,
    beatDisplay: rc.beatDisplay,
  };
  let ghosts: ChartNote[];
  if (batchGhostSlot && sameBatchGhostKey(batchGhostSlot.key, key)) {
    ghosts = batchGhostSlot.ghosts;
  } else if (sliding) {
    const combined = combineSelectionGhost(rc.notes, items);
    ghosts = combined ? [combined.slide] : [];
    batchGhostSlot = { key, ghosts };
  } else {
    ghosts = curveBoxGhostNotes(rc.notes, items, curveConfig, rc.beatDisplay);
    batchGhostSlot = { key, ghosts };
  }
  if (ghosts.length > 0) drawGhostNotes(ctx, c, rc, ghosts, TOOL_GHOST);
  if (inBox) return 'handled';
  return ghosts.length > 0 ? 'handled' : 'fallback';
}

/** 绘制光标落点处的滑条端点幽灵（滑条 / 曲线工具及执行键草稿共用） */
function renderSlideEndpointGhost(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx, lane: number, beat: number, ghost: GhostAlpha) {
  const cpt = c.virtualToCanvas(c.getNoteVirtualX(lane), c.getNoteVirtualY(beat, 0));
  ctx.save();
  ctx.globalAlpha = ghost.icon;
  renderSpriteGhost(ctx, rc, slideNodeIconConfig(rc, { lane }, true, true),
    cpt.x, cpt.y, SLIDE_ICON_SIZE, SLIDE_HEIGHT_SCALE);
  ctx.restore();
}

/** 绘制滑条两击草稿（`slideBuffer` → 当前落点）的 live 幽灵预览 */
function renderSlideDraftPreview(
  ctx: CanvasRenderingContext2D,
  c: Coords,
  rc: RenderCtx,
  pos: { lane: number; preciseBeat: number },
  buf: NonNullable<RenderCtx['slideBuffer']>,
  ghost: GhostAlpha,
) {
  const bufBeat = buf.beat + (buf.subBeat || 0) / rc.beatDisplay;
  // 与锚点同拍（含同轨同位与"横向段"）→ 第二击走的是取消/禁令分支，永远不成段 → 不画带子
  if (Math.abs(pos.preciseBeat - bufBeat) > 1e-6) {
    // 两击预览 = 纯直线段（无 hidden）→ 恒普通带；曲线工具的缓动预览自带动材质（issue 09 S2）。
    // issue 283 / 287：带体透明 = 幽灵带体档 × slideOpacity（不再继承调用方 globalAlpha）。
    renderSegmentBand(ctx, c, rc,
      { lane: buf.lane, beat: buf.beat, subBeat: buf.subBeat || 0 },
      { lane: pos.lane, beat: pos.preciseBeat, subBeat: 0 },
      rc.noteIcons.slideBand,
      ghost.band * (rc.display?.slideOpacity ?? 1));
  }
  renderSlideEndpointGhost(ctx, c, rc, pos.lane, pos.preciseBeat, ghost);
}

/** 绘制曲线两击草稿（`curveDraft` 末点 → 当前落点）的 live 幽灵预览 */
function renderCurveDraftPreview(
  ctx: CanvasRenderingContext2D,
  c: Coords,
  rc: RenderCtx,
  pos: { lane: number; preciseBeat: number },
  ghost: GhostAlpha,
) {
  const anchor = rc.curveDraft?.points.at(-1) ?? null;
  const cfg = rc.curveConfig;
  if (anchor && cfg) {
    const anchorBeat = anchor.beat + (anchor.subBeat || 0) / rc.beatDisplay;
    const cursorBeat = pos.preciseBeat;
    const forward = cursorBeat > anchorBeat + 1e-6;
    const backwardLegal = (rc.curveDraft?.points.length ?? 0) <= 1;
    if (forward || (backwardLegal && cursorBeat < anchorBeat - 1e-6)) {
      const from = forward
        ? { beat: anchorBeat, lane: anchor.lane }
        : { beat: cursorBeat, lane: pos.lane };
      const to = forward
        ? { beat: cursorBeat, lane: pos.lane }
        : { beat: anchorBeat, lane: anchor.lane };
      const conns = previewSpanConnections(from, to, spanParamFromCurveConfig(cfg), rc.beatDisplay);
      renderSlideGhost(ctx, c, rc, { connections: conns }, ghost);
      return;
    }
  }
  // issue 286 #1：仅在未进入 renderSlideGhost 时绘孤立光标端点，防止与 renderSlideGhost 叠画成 α=0.84
  renderSlideEndpointGhost(ctx, c, rc, pos.lane, pos.preciseBeat, ghost);
}

/** 工具预览落点（与绘制栅格落点同形） */
export interface ToolPreviewPos {
  readonly lane: number;
  readonly preciseBeat: number;
}

/** 落点来源：草稿第二击锁定点 / 画笔 pending 锁定点 / 实时光标（含越界冻结） */
export type ToolPreviewPosSource =
  | { readonly kind: 'locked'; readonly pos: ToolPreviewPos }
  | { readonly kind: 'pending'; readonly pos: ToolPreviewPos | null }
  | {
      readonly kind: 'freeze';
      readonly anchored: boolean;
      readonly frozenCursor: ToolPreviewPos | null;
    };

/** 落点确定后的绘制动作（数据相关载荷留在绘制入口现取） */
export type ToolPreviewAction =
  | { readonly kind: 'slideDraft'; readonly buffer: NonNullable<RenderCtx['slideBuffer']> }
  | { readonly kind: 'curveDraft'; readonly suppressed: boolean }
  | { readonly kind: 'place'; readonly tool: string }
  | { readonly kind: 'endpoint' }
  | { readonly kind: 'paste' }
  | { readonly kind: 'none' };

/**
 * 工具预览优先级计划（issue 18）：纯状态门控 + 优先级仲裁，不读画布 / 命中 / 幽灵数据。
 * 优先级链按现行实现锁死：
 * `pen`（画笔激活）→ `mirror` → `batch`（可回落）→ `curveRegionSuppress`（可回落）→
 * `positioned`（落点来源 + 动作：slideDraft / curveDraft / place / endpoint / paste / none）。
 */
export type ToolPreviewPlan =
  | { readonly kind: 'pen' }
  | { readonly kind: 'mirror' }
  | { readonly kind: 'batch'; readonly fallback: ToolPreviewPlan }
  | { readonly kind: 'curveRegionSuppress'; readonly fallback: ToolPreviewPlan }
  | { readonly kind: 'positioned'; readonly pos: ToolPreviewPosSource; readonly action: ToolPreviewAction };

const PLACEMENT_TOOLS: ReadonlySet<string> = new Set([
  'single', 'flick', 'skill', 'ldirectional', 'rdirectional',
]);

/**
 * 工具预览仲裁纯函数（issue 18）：由状态旗标产出判别联合，供 `renderToolPreview` 执行与单测锁表。
 * 数据相关结果（批量 `handled / fallback / null`、命中、粘贴载荷）留给绘制入口。
 */
export function resolveToolPreviewPlan(rc: RenderCtx): ToolPreviewPlan {
  // issue 278：右键按住 / 拖拽移动只抑制与当前手势无关的工具幽灵（判据用状态信号，不用 dragGhost）；
  // 挂起锚点的 live 预览与 danger 高亮保留，避免草稿幽灵「消失 → 闪现」。
  const suppressTool = rc.rightButtonHeld || rc.dragging === true;
  const hasSlideAnchor = rc.slideBuffer != null;
  const hasCurveAnchor = (rc.curveDraft?.points.length ?? 0) > 0;
  const anchored = hasSlideAnchor || hasCurveAnchor;
  // issue 282：草稿第二击按住期间，终点预览锁在按下点（hover 在按住时仍会更新，必须压住它）；
  // 按下点非法（轨道外）时 `lockedCurvePos` 为 null，但按住态仍需让 hover 幽灵全部让位。
  const lockedCurvePos = hasCurveAnchor ? (rc.lockedCurvePos ?? null) : null;
  const curveClickHeld = hasCurveAnchor && rc.curveClickHeld === true;
  // issue 282 v3：曲线工具按下未起笔（pending）——端点幽灵锁在按下点，hover 批量/段预览让位；
  // arm 不改变视觉，真正起笔后本状态转 false（由 penActive 接管轨迹预览）。
  // 仅排除草稿第二击（两者互斥）；跨工具 `slideBuffer` 挂起时仍算 pending（issue 280 / Q9）。
  const penPending = rc.penPending === true && rc.armedTool === 'curve' && !rc.penActive && !hasCurveAnchor;
  // issue 282：草稿第二击 / 画笔 pending 期间，hover 驱动的批量/段预览一律让位。
  const hoverPreviewHeld = curveClickHeld || penPending;

  // ── 前半段：不依赖栅格落点 `pos` 的对象 / 手势预览 ──────────────────────────────
  // issue 09 验收反馈八轮 #2：**画笔草稿幽灵不依赖光标落点合法性**。
  if (rc.armedTool === 'curve' && rc.penActive) return { kind: 'pen' };

  // issue 272：镜像（左右 / 上下）的预览对象是**既有音符 / 框选结果**，与光标能否映射到 `(lane, beat)` 无关。
  // 非 slide/curve 态按 Ctrl+E / Shift+W 挂起草稿时，由挂起草稿的 live 预览优先接管光标反馈。
  if (!suppressTool && !anchored && rc.armedTool === 'mirror') return { kind: 'mirror' };

  // ── 后半段前置：落点来源与落点后的动作 ─────────────────────────────────────────
  let pos: ToolPreviewPosSource;
  if (lockedCurvePos) pos = { kind: 'locked', pos: lockedCurvePos };
  else if (penPending && !hasSlideAnchor) pos = { kind: 'pending', pos: rc.penPendingPos ?? null };
  else {
    pos = {
      kind: 'freeze',
      anchored,
      frozenCursor: rc.frozenCursor
        ? { lane: rc.frozenCursor.lane, preciseBeat: rc.frozenCursor.preciseBeat }
        : null,
    };
  }

  let action: ToolPreviewAction;
  // 已挂起锚点（来自工具点击或跨工具 Ctrl+E / Shift+W）优先画 live 预览，且在右键/拖拽中保持连续可见（issue 278）。
  if (hasSlideAnchor) action = { kind: 'slideDraft', buffer: rc.slideBuffer! };
  // issue 282：第二击按住但按下点非法（轨道外）→ 松手只会清草稿，不画任何候选终点/缓动连线
  else if (hasCurveAnchor) action = { kind: 'curveDraft', suppressed: curveClickHeld && !lockedCurvePos };
  else if (!suppressTool && rc.armedTool && PLACEMENT_TOOLS.has(rc.armedTool)) {
    action = { kind: 'place', tool: rc.armedTool };
  } else if (!suppressTool && (rc.armedTool === 'slide' || rc.armedTool === 'curve')) {
    action = { kind: 'endpoint' };
  } else if (!suppressTool && rc.armedTool === 'paste') action = { kind: 'paste' };
  else action = { kind: 'none' };

  const positioned: ToolPreviewPlan = { kind: 'positioned', pos, action };

  // issue 283（取代 issue 275 的悬停重烘焙幽灵）：曲线工具态、**无任何挂起锚点**时悬停既有滑条段，
  // 单击语义仍是「就地重烘焙该段」，但预览不再整段重烘焙叠画幽灵，也不画光标吸附位的孤立端点
  // （否则看着像要放锚点、点下却改了滑条）。反馈改由 `collectSelectionOutlines` 的浅黄段描边承担。
  // 覆盖批量档 no-op 回落（选区与该段配置已等价）的场景 —— 与点击只清选区、不挂锚点同口径。
  let fallback: ToolPreviewPlan = positioned;
  if (!suppressTool && !anchored && !hoverPreviewHeld && rc.curveConfig && curveRegionHoverActive(rc)) {
    fallback = { kind: 'curveRegionSuppress', fallback: positioned };
  }

  // issue 276：slide / curve 命中已有选区或拖拽框选期间的批量结果预览（组合 / 选中逻辑段精确应用）。
  // 同工具态内（slide + slideBuffer / curve + curveDraft）批量成立时仍优先（Q4=1）；
  // 若当前持另一种工具但通过执行键挂起了对侧草稿（如 curve 态按 Ctrl+E），则由挂起草稿优先。
  const hasOppositeToolDraft =
    (rc.armedTool === 'slide' && hasCurveAnchor) ||
    (rc.armedTool === 'curve' && hasSlideAnchor);
  // issue 282：按住第二击 / 画笔 pending 时 hover 驱动的批量/段预览一律让位给锁定的落点预览。
  if (!suppressTool && !hasOppositeToolDraft && !hoverPreviewHeld
    && (rc.armedTool === 'slide' || (rc.armedTool === 'curve' && !rc.penActive))) {
    return { kind: 'batch', fallback };
  }
  return fallback;
}

/** 曲线段 hover 抑制判定（issue 283）：命中必须落在既有滑条的合法逻辑段上 */
function isCurveRegionHoverHit(rc: RenderCtx): boolean {
  const hit = previewHoverHit(rc);
  if (hit?.kind !== 'slideRegion') return false;
  const target = rc.notes[hit.noteIndex];
  return !!target && (target.type === 'Slide' || target.type === 'Long')
    && regionIdentity(target.connections, hit.connIndex) !== null;
}

/** 把落点来源解析成画布可用的落点（freeze 分支才需现算 livePos，与执行同源） */
function resolveToolPreviewCursor(c: Coords, rc: RenderCtx, source: ToolPreviewPosSource): ToolPreviewPos | null {
  if (source.kind === 'locked') return source.pos;
  if (source.kind === 'pending') return source.pos;
  // livePos 合法与否都继续：越界时若有进行中锚点（含非 slide/curve 态经 Ctrl+E / Shift+W 挂起），冻结到最后合法位。
  const livePos = rc.hoverPos ? c.getLaneBeatFromCanvas(rc.hoverPos.cx, rc.hoverPos.cy) : null;
  return freezeGestureCursor(livePos, source.frozenCursor, source.anchored);
}

/** issue 294：曲线作用浮标处于 `along` / `fill` 时，用轻盈淡青虚线描出操作前原段轨迹作参照 */
function renderCurveApplyGuidePaths(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx) {
  const paths = rc.curveApplyGuidePaths;
  if (!paths || paths.length === 0) return;
  const es = rc.viewport.scale;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = 'rgba(125, 211, 252, 0.85)';
  ctx.lineWidth = Math.max(1.5, 1.8 * es);
  ctx.setLineDash([5 * es, 4 * es]);
  for (const gp of paths) {
    if (gp.points.length < 2) continue;
    ctx.beginPath();
    gp.points.forEach((pt, idx) => {
      const p = c.virtualToCanvas(c.getNoteVirtualX(pt.lane), c.getNoteVirtualY(pt.beat, pt.subBeat));
      if (idx === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    });
    ctx.stroke();
  }
  ctx.restore();
}

/** 工具态预览：光标/框选处绘制低透明度结果幽灵（ADR-0002 §4） */
export function renderToolPreview(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx) {
  if (rc.curveApplyGuidePaths && rc.curveApplyGuidePaths.length > 0) renderCurveApplyGuidePaths(ctx, c, rc);
  let plan = resolveToolPreviewPlan(rc);
  // 候选档位按优先级回落：批量结果（数据相关 handled / fallback / null）→ 曲线段悬停抑制 → 落点/锚点档
  for (;;) {
    if (plan.kind === 'pen') {
      if (rc.penPreview && rc.penPreview.connections.length >= 2) {
        renderSlideGhost(ctx, c, rc, rc.penPreview, TOOL_GHOST);
      }
      return;
    }
    if (plan.kind === 'mirror') {
      drawMirrorPreview(ctx, c, rc, TOOL_GHOST);
      return;
    }
    if (plan.kind === 'batch') {
      if (drawSlideCurveBatchPreview(ctx, c, rc) === 'handled') return;
      plan = plan.fallback;
      continue;
    }
    if (plan.kind === 'curveRegionSuppress') {
      if (isCurveRegionHoverHit(rc)) return;
      plan = plan.fallback;
      continue;
    }
    break;
  }
  if (plan.kind !== 'positioned') return;
  const pos = resolveToolPreviewCursor(c, rc, plan.pos);
  if (!pos) return;
  const action = plan.action;
  if (action.kind === 'slideDraft') {
    renderSlideDraftPreview(ctx, c, rc, pos, action.buffer, TOOL_GHOST);
    return;
  }
  if (action.kind === 'curveDraft') {
    if (!action.suppressed) renderCurveDraftPreview(ctx, c, rc, pos, TOOL_GHOST);
    return;
  }
  if (action.kind === 'place') {
    const ghost = ghostNoteForTool(action.tool, pos.lane, pos.preciseBeat);
    if (ghost) renderNoteGhost(ctx, c, rc, ghost, TOOL_GHOST);
    return;
  }
  if (action.kind === 'endpoint') {
    // issue 65④ / issue 09 S2：无锚点时的滑条 / 曲线工具态 hover 端点幽灵
    renderSlideEndpointGhost(ctx, c, rc, pos.lane, pos.preciseBeat, TOOL_GHOST);
    return;
  }
  if (action.kind === 'paste') {
    // issue 186：片段粘贴态下负载由组件注入的回调**按当前落点现算**（带 BPM 时"同速不写线"
    // 取决于落点处的生效 BPM），幽灵拿到的与真正落子同一份载荷，预览才不会骗人。
    const group = rc.pastePayloadAt ? rc.pastePayloadAt(pos.preciseBeat) : rc.clipboard;
    if (group && group.length > 0) {
      // 传入 beatDisplay：带 subBeat 的剪贴板结点才能按真实拍位锚定（与粘贴执行路径一致）
      const shifted = shiftGroupToAnchor(group, pos.preciseBeat, pos.lane, rc.beatDisplay);
      // 幽灵的 **y 必须按"落子后"的时间线算**：BPM 一写进去，后半段的布局就变了。
      // 倒流区片段尤其明显 —— 不合并 BPM 的话幽灵永远朝正方向延伸，折返形状完全出不来
      //（落子结果是折的、预览是直的，用户 2026-10-31 报的就是这条）。
      const bpmGhosts = shifted.filter((n): n is BpmNote => n.type === 'BPM');
      // issue 302：c 与 rc.geometry 必须同源指向落子后几何 —— renderSpanBands / noteCanvasPosIfVisible
      // 直接读 rc.geometry.timeline；只换 ghostCoords 不换 rc.geometry 会导致滑条带体仍按原时间线直绘、不随负 BPM 折返。
      const ghostGeometry = bpmGhosts.length > 0 ? previewGeometry(rc, bpmGhosts) : null;
      const ghostCoords = ghostGeometry
        ? makeCoords(ghostGeometry, rc.viewport, rc.beatDisplay, rc.notes, rc.display?.mirror === true)
        : c;
      const ghostRc = ghostGeometry ? { ...rc, geometry: ghostGeometry } : rc;
      for (const n of shifted) {
        if (n.type === 'BPM') renderBpmGhost(ctx, ghostCoords, ghostRc, n);
        else renderNoteGhost(ctx, ghostCoords, ghostRc, n, TOOL_GHOST);
      }
      return;
    }
  }
}

/**
 * 拖拽移动落点幽灵（ADR-0008 §6）：指针态拖拽期间在吸附落点绘制移动结果的半透明幽灵，
 * 原位置音符保持不动；松手非法（越界/碰撞）幽灵消失 = 回弹。原音符淡出标记由组件在
 * dragGhost 中排除（未动的音符不进 ghost，瓦片层照常绘制）。
 */
export function renderDragGhost(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx) {
  if (!rc.dragGhost || rc.dragGhost.length === 0) return;
  for (const n of rc.dragGhost) renderNoteGhost(ctx, c, rc, n, DRAG_GHOST);
}

/** 片段粘贴的 BPM 幽灵色（issue 186）：中性白 —— 压得住"预览"的强度，又不至于像选中亮黄那样抢戏 */
const BPM_GHOST_COLOR = 'rgba(255, 255, 255, 0.86)';

/**
 * 把"即将写入的 BPM"并进谱面 BPM 表，得到**落子后**的布局几何（issue 186 三段）。
 *
 * 只借用它的 `timeline`（beat → 布局坐标）：`chartEndVirtualY` 由谱面**秒数**决定、与 BPM 无关，
 * 所以基线不动，纯 y 映射变 —— 正是幽灵要的"这一步之后会变成什么样"。
 * 同拍由片段覆盖（与 `pasteChartNotes` 的同拍原位替换同口径）。
 * 开销 = 一次 O(BPM 事件数) 的时间线构建，且只在"确实要写 BPM"的帧上发生。
 */
function previewGeometry(rc: RenderCtx, bpmGhosts: readonly BpmNote[]): ChartGeometry {
  const patched = new Set(bpmGhosts.map((n) => n.beat));
  const merged: BpmNote[] = [
    ...(rc.notes.filter((n): n is BpmNote => n.type === 'BPM' && !patched.has(n.beat))),
    ...bpmGhosts,
  ].sort((a, b) => a.beat - b.beat);
  return new ChartGeometry(
    merged,
    { seconds: rc.geometry.chartLengthSeconds },
    rc.surface,
    rc.geometry.verticalRatio,
    rc.geometry.rightReservedWidth,
  );
}

/**
 * 片段粘贴的 BPM 幽灵（issue 186 二~五轮）：一条**中性虚线** + 沟槽里的数值。
 *
 * 数值**永远与线同行居中**，且直接复用实线数值那条渲染链（同字号、同沟槽间距、同配色，
 * 连撞行时的错开都不做）—— 用户 2026-10-31 定案：重叠不可怕，两枚数字字体与位置一模一样时
 * 反而读得清（就是"这条会被改成这个值"的观感）；任何"让行"机制都会带来跳变，不做。
 *
 * 线本身仍是幽灵档：中性白虚线，与实线那枚弱紫分得开。
 */
function renderBpmGhost(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx, note: BpmNote) {
  const es = rc.viewport.scale;
  const y = c.virtualToCanvas(0, c.getNoteVirtualY(note.beat)).y;
  if (y < -50 || y > rc.surface.h + 50) return;
  const { trackBgX, trackBgWidth } = c.trackGeometry(es);

  // 线：幽灵档（中性白虚，α 只压线，不压下面的数字）
  ctx.save();
  ctx.globalAlpha = 0.8;
  ctx.strokeStyle = BPM_GHOST_COLOR;
  ctx.lineWidth = Math.max(1, 1.5 * es);
  ctx.setLineDash([6 * es, 4 * es]);
  ctx.beginPath();
  ctx.moveTo(trackBgX, y);
  ctx.lineTo(trackBgX + trackBgWidth, y);
  ctx.stroke();
  ctx.restore();

  // 数值：与 renderBpmLabels 走**同一条**布局/绘制链（唯一差别是没有末条负值警示色）。
  // alpha 必须回到 1：幽灵虚线自身压到 0.8，若把数值也一起压暗，就变成"旧值上面浮着一层淡影"，
  // 与"同一个位置换个值"的观感正好相反。
  // 就地编辑那一条不画（与实线数值同一豁免，否则两个值叠在同一行）。
  if (rc.bpmEditBeat != null && Math.abs(note.beat - rc.bpmEditBeat) < 1e-9) return;
  const userLabelScale = rc.display?.labelScale ?? 1;
  const fontPx = Math.round(GUTTER_LABEL_FONT_PX * userLabelScale * es);
  // issue 63：ghost 可能来自 `previewGeometry`（BPM 表已变），原点随本次布局的 c 走
  const labelY = bpmLabelAnchorY(note.beat, y, fontPx, c.startBeat);
  if (!bpmGutterYIntersectsCanvas(labelY, fontPx, rc.surface.h)) return;
  const preset = normalizeGridStyle(rc.display?.gridStyle);
  const gl = layoutGutterLabel(c, es, labelY, 'centered', 'bpm', userLabelScale);
  ctx.save();
  ctx.globalAlpha = 1;
  drawGutterLabel(ctx, gl, String(note.bpm), bpmLabelColor(note.bpm, preset));
  ctx.restore();
}
