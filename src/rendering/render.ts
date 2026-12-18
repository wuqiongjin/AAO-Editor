// 谱面渲染编排层（ADR-0003 候选 B + 候选 3）：把 FinalVirtualCanvas 的 15 个 render* 函数
// 从组件闭包中提出为依赖注入的纯函数。组件每次 RAF 组装 view，`frameFor(target, view)`
// 装配成帧、`renderChart(target, view)` 一次调用出帧。
// issue 18：描边叠加拆到 `selectionOverlay.ts`、工具幽灵拆到 `toolPreview.ts`，共享绘制原语
// 下沉到 `noteDrawing.ts` / `bandDrawing.ts` / `bpmLabelStyle.ts`；本模块保留实绘（网格/音符/
// 沟槽/判定线）与全帧编排，并原样 re-export 既有外部入口，保持 import / 单测路径零破坏。
// 本模块不含任何 React 状态；性能热路径（视口剔除/缓存/增量重绘）将来在此落地。
import type { ChartNote, SlideNote } from '../chart/types';
import { LANES, LANE_WIDTH, TRACK_CHROME_TOTAL, type ChartGeometry, type GeometryViewport } from '../chart/geometry/ChartGeometry';
import type { BpmBeatRange } from '../chart/geometry/BpmTimeline';
import { isPastChartEnd, trueBeat } from '../chart/editing/ChartEndBounds';
import { indexOfTrailingNegativeBpm } from '../chart/editing/BpmTail';
import { countNotesUpToPos, comboNodePreciseBeats } from '../chart/editing/NoteEditing';
import { perf } from '../chart/perf';
import { formatInMinuteTime, formatTimeCompact } from '../chart/geometry/TimeFormat';
import { makeCoords, type Coords } from './coords';
import { displayConnections, visibleEnds } from '../chart/editing/SlideSegments';
import { bufferSizeFor } from './rasterScale';
import type { RenderTarget } from './RenderTarget';
import { drawGutterLabel, drawBpmSummary, layoutGutterLabel, layoutGutterLabelRight, layoutBpmGutter, clampGutterLabelX, clampGutterLabelRightX, clampGutterLabelY, bpmGutterYIntersectsCanvas, bpmLabelAnchorY, measureGutterLabelWidth, GUTTER_LABEL_FONT_PX } from './gutterLabels';
import { GRID_STYLES, GRID_TIER_ORDER, gridBpmLineColor, gridDivisionOf, gridLineDash, gridTierOf, normalizeGridStyle, type GridTier } from './gridStyle';
import type { FrameView, RenderCtx } from './types';
import {
  dirSideOf, flickDecoratorAnchor, noteCanvasPosIfVisible, noteSpriteScale, renderDirGroup,
  singleIconConfig, slideNodeIconConfig,
} from './noteDrawing';
import { beginPreviewSpBatch, flushPreviewSpBatch, renderSpanBands } from './bandDrawing';
import { primeFrameSelectionBoxItems } from './selectionOverlay';
import { renderDragGhost, renderToolPreview } from './toolPreview';
import { BPM_TAIL_WARNING_COLOR, bpmLabelColor } from './bpmLabelStyle';
import {
  NOTE_ICON_SIZE, SLIDE_ICON_SIZE, DIRECTIONAL_ICON_SIZE,
  NOTE_HEIGHT_SCALE, SLIDE_HEIGHT_SCALE, DIRECTIONAL_HEIGHT_SCALE,
} from './primitives/noteMetrics';

// —— 拆分后模块的对外 re-export（既有 import / 单测路径保持不变）——
export { collectSelectionOutlines, renderSelectionOverlay } from './selectionOverlay';
export type { SelectionOutlineMode, SelectionOutline } from './selectionOverlay';
export { renderToolPreview, renderDragGhost } from './toolPreview';
export {
  singleIconConfig, slideNodeIconConfig, dirSideOf, renderDirGroup, isHalfBeatAligned,
  type IconChoiceCtx,
} from './noteDrawing';
export { renderSpanBands, renderBandStrip, warmupBandStripStyles } from './bandDrawing';
export { BPM_TAIL_WARNING_COLOR } from './bpmLabelStyle';
export {
  NOTE_ICON_SIZE, SLIDE_ICON_SIZE, DIRECTIONAL_ICON_SIZE,
  NOTE_HEIGHT_SCALE, SLIDE_HEIGHT_SCALE, DIRECTIONAL_HEIGHT_SCALE,
};

export const PLAYBACK_MARKER_COLOR = '#55d6d0';
/** 悬停色刻意拉到近白（issue 152 二轮：原来的 #b8fffa 与常态色几乎分不出）。 */
export const PLAYBACK_MARKER_HOVER_COLOR = '#eafffd';
/** 悬停时线宽也加一档，配合旗帜本体的 filter 提亮，让 hover 可发现。 */
const PLAYBACK_MARKER_LINE_WIDTH = 2;
const PLAYBACK_MARKER_HOVER_LINE_WIDTH = 3;

/**
 * 播放起点（ADR-0004 §4 / issue 152）：Canvas 只绘制定位横线，旗帜由共享 SVG 叠加。
 * 起点是**时间轴锚定**：`markerSeconds` 直读布局轴，不经 BPM 换算。
 */
export function renderPlaybackMarker(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx) {
  if (rc.markerSeconds === null) return;
  const { trackStartX } = c.trackGeometry(rc.viewport.scale);
  const markerCanvasY = c.virtualToCanvas(0, c.secondsToVirtualY(rc.markerSeconds)).y;
  if (markerCanvasY < -20 || markerCanvasY > rc.surface.h + 20) return;
  const color = rc.markerHovered ? PLAYBACK_MARKER_HOVER_COLOR : PLAYBACK_MARKER_COLOR;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineCap = 'round';
  ctx.lineWidth = rc.markerHovered ? PLAYBACK_MARKER_HOVER_LINE_WIDTH : PLAYBACK_MARKER_LINE_WIDTH;
  ctx.beginPath();
  ctx.moveTo(0, markerCanvasY);
  // 只到轨道外壳外沿；不要把标记线画进轨道 chrome 或轨道内容。
  ctx.lineTo(trackStartX, markerCanvasY);
  ctx.stroke();
  ctx.restore();
}

/**
 * 视口可见**拍区间集合**（issue 10 性能 + issue 104 修法 4，纯函数供单测）：
 * 由视口**布局坐标**边界正向求出每个 BPM 段内落进窗口的拍区间，网格只迭代这些区间
 * 而非 [0, chartEndBeat] 全量。倒流区里同一 y 会被多个拍经过 → **多段区间**（旧实现反解成
 * 单个 beat 窗口，折返带上"该画的没画"）；单调谱面下退化为单个区间，与旧口径等价。
 */
export function visibleBeatRanges(
  geometry: ChartGeometry,
  viewport: GeometryViewport,
  chartEndBeat: number,
  viewHeightCss?: number,
): BpmBeatRange[] {
  const out: BpmBeatRange[] = [];
  for (const r of geometry.visibleBeatRanges(viewport, viewHeightCss)) {
    // issue 63：区间本身来自视口的**布局坐标**（pos ≥ 0），已天然落在时间原点之上；
    // 不再按拍位钳制（首条 BPM 为负时可见区就在 startBeat 之前）。
    const start = r.start;
    const end = Math.min(chartEndBeat, r.end);
    if (end >= start) out.push({ start, end });
  }
  return out;
}

/** 轨道竖线 + 左右边条（屏幕空间，不随 scrollY）。 */
export function renderTrackChrome(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx) {
  const { trackStartX } = c.trackGeometry(rc.viewport.scale);

  for (let lane = 0; lane <= LANES; lane++) {
    const x = trackStartX + TRACK_CHROME_TOTAL * rc.viewport.scale + lane * LANE_WIDTH * rc.viewport.scale;
    if (lane === 0 || lane === LANES) {
      const borderColors = ['#004C4C', '#004D4D', '#009898', '#00A6A6', '#008186', '#003D44'];
      const borderWidths = [1, 4, 1, 1, 1, 1];
      let currentOffset = 0;
      const isRightBorder = lane === LANES;
      borderColors.forEach((color, index) => {
        const width = borderWidths[index] * rc.viewport.scale;
        const rectX = isRightBorder ? (x + currentOffset) : (x - currentOffset - width);
        ctx.fillStyle = color;
        ctx.fillRect(rectX, 0, width, rc.surface.h);
        currentOffset += width;
      });
    } else {
      ctx.strokeStyle = '#333333';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, rc.surface.h);
      ctx.stroke();
    }
  }
}

/** 节拍横线贴画布顶/底时收到线宽内侧，避免判定线处整拍被裁没。 */
function snapStrokeY(y: number, surfaceH: number, lineWidth: number): number | null {
  const half = Math.max(lineWidth, 1) / 2;
  if (y < -half || y > surfaceH + half) return null;
  return Math.min(Math.max(y, half), surfaceH - half);
}

/** 节拍/子节拍横线。`rc.surface.h` 与 `viewport.scrollY` 决定枚举窗与 clip（pos 条带可加高）。 */
export function renderGridBeatLines(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx) {
  const { trackBgX, trackBgWidth } = c.trackGeometry(rc.viewport.scale);
  const ranges = visibleBeatRanges(rc.geometry, rc.viewport, rc.chartEndBeat, rc.surface.h);
  const es = rc.viewport.scale;
  const style = GRID_STYLES[normalizeGridStyle(rc.display?.gridStyle)];
  const lineShapeTiers = rc.display?.lineShapeTiers === true;
  const gridOpacity = rc.display?.gridOpacity ?? 1; // 轨道线透明度（第三轮补，用户可调）
  // 网格细节档（chart-preview 03 起 / 08 扩成"画到第几级细分"）：'off' 不画横网格；
  // 数字 N = 只画约分分母 ≤ N 的线（1 = 只整拍线）；'all' = 按 beatDisplay 全量（编辑器现状）
  const gridDetail = rc.display?.gridDetail ?? 'all';
  if (gridDetail === 'off') return;
  const maxDivision = gridDetail === 'all' ? Infinity : gridDetail;

  interface GridCandidate { y: number; tier: GridTier }
  const candidates: GridCandidate[] = [];
  // issue 104 修法 4：按**布局坐标派生的拍区间**逐段枚举（每段内 pos 单调、区间连续）；
  // 每个候选独立求 y，不做任何"pos 随 beat 递增"的假设。
  const geom = rc.geometry;
  for (const range of ranges) {
    for (let beat = Math.floor(range.start + 1e-9); beat <= range.end + 1e-9; beat++) {
      // issue 63：时间原点之前（时间 < 0）不画网格 —— 按时间判，不用 `beat < startBeat`
      const pastBeatEnd = rc.chartEndBeat >= geom.startBeat
        ? isPastChartEnd(beat, rc.chartEndBeat)
        : geom.isBeyondEnd(beat);
      if (geom.isBeforeOrigin(beat) || pastBeatEnd) continue;
      const y = c.virtualToCanvas(0, c.beatToVirtualY(beat)).y;
      if (y >= -8 && y <= rc.surface.h + 8) candidates.push({ y, tier: 'beat' });
      if (maxDivision <= 1) continue;
      for (let subBeat = 1; subBeat < rc.beatDisplay; subBeat++) {
        if (gridDivisionOf(subBeat, rc.beatDisplay) > maxDivision) continue;
        const preciseBeat = trueBeat(beat, subBeat, rc.beatDisplay);
        const pastSubEnd = rc.chartEndBeat >= geom.startBeat
          ? isPastChartEnd(preciseBeat, rc.chartEndBeat)
          : geom.isBeyondEnd(preciseBeat);
        if (geom.isBeforeOrigin(preciseBeat) || pastSubEnd) continue;
        const subY = c.virtualToCanvas(0, c.beatToVirtualY(preciseBeat)).y;
        if (subY < -8 || subY > rc.surface.h + 8) continue;
        candidates.push({ y: subY, tier: gridTierOf(subBeat, rc.beatDisplay) });
      }
    }
  }

  const drawn: number[] = [];
  const tooClose = (y: number, threshold: number) => {
    for (const d of drawn) if (Math.abs(d - y) < threshold) return true;
    return false;
  };

  for (const tier of GRID_TIER_ORDER) {
    const s = style[tier];
    const threshold = tier === 'beat' ? 2 : 5;
    const lw = tier === 'beat' ? Math.max(0.75, s.width * es) : Math.max(0.5, s.width * es);
    ctx.strokeStyle = s.color;
    ctx.lineWidth = lw;
    ctx.globalAlpha = (s.alpha ?? 1) * gridOpacity;
    const dash = gridLineDash(tier, lineShapeTiers, es);
    ctx.setLineDash(dash ?? []);
    // issue 78：虚线相位从路径起点起算，而线长 L = trackBgWidth = 210·es 恰为周期（10·es）的整数倍
    // → 右端点正好落在"下一段 dash 的起点"，末端前 [L−gap, L) 是空档：左端贴边、右端缺一段。
    // 左移半个 dash 长，使左右端相位相同（L ≡ 0 mod period 时两端都被 dash 覆盖到轨道边缘）。
    ctx.lineDashOffset = dash && dash.length > 0 ? dash[0] / 2 : 0;
    for (const cand of candidates) {
      if (cand.tier !== tier) continue;
      const y = snapStrokeY(cand.y, rc.surface.h, lw);
      if (y == null) continue;
      if (tooClose(y, threshold)) continue;
      ctx.beginPath();
      ctx.moveTo(trackBgX, y);
      ctx.lineTo(trackBgX + trackBgWidth, y);
      ctx.stroke();
      drawn.push(y);
    }
  }
  ctx.setLineDash([]);
  ctx.lineDashOffset = 0; // issue 78：ctx 状态，必须复位，否则污染后续虚线（如 renderBoundLines）
  ctx.globalAlpha = 1;
}

/** 绘制网格（轨道竖线 + 节拍/子节拍横线）。只迭代可见拍范围；极小间距时按像素间距抽稀。 */
export function renderGrid(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx) {
  renderTrackChrome(ctx, c, rc);
  renderGridBeatLines(ctx, c, rc);
}

/**
 * 绘制音符（第一层：主体；第二层：装饰器）。
 * issue 56 a)：本函数**不画任何选中/hover 描边**——一律由 renderSelectionOverlay 在叠加层绘制，
 * 瓦片与直渲两条路径共用同一实现（issue 35 F1：选择变化 0 瓦片重建）。
 */
function renderPreNoteLayers(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx, visibleNotes: { note: ChartNote; index: number }[]) {
  // 同时点击线（issue 39 #3）：画在音符层内、音符主体之前 → 与音符同一瓦片/同一缩放基准，
  // 缩放下线随音符一起比例缩放（修回归）；slide 起止端点也参与双押线。
  if (rc.display?.simultaneousClickLines) {
    renderSimultaneousClickLines(ctx, c, rc, visibleNotes);
  }
}

function isDrawableSlide(note: ChartNote): note is SlideNote {
  return (note.type === 'Slide' || note.type === 'Long') && visibleEnds(note.connections).first >= 0;
}

export function renderNotes(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx, visibleNotes: { note: ChartNote; index: number }[]) {
  renderPreNoteLayers(ctx, c, rc, visibleNotes);
  // issue 160：滑条两轮 — 先全谱段（后放置者在上），再全谱可见结点 + flick 挂件。
  // 不再一条 renderSlideBody 原子画完，否则后放滑条的段会盖住先放端点。
  renderNoteBands(ctx, c, rc, visibleNotes);
  renderNotesBody(ctx, c, rc, visibleNotes);
}

function renderNotesBody(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx, visibleNotes: { note: ChartNote; index: number }[]) {
  const spriteScale = noteSpriteScale(rc);
  const icons = rc.noteIcons;
  visibleNotes.forEach(({ note }) => {
    if (note.type === "Slide" || note.type === "Long") {
      renderSlideBody(ctx, c, rc, note);
    }
  });

  // 键型在全体滑条之上（issue 85 ①）
  visibleNotes.forEach(({ note }) => {
    if (note.type === "Single") {
      const canvasPos = noteCanvasPosIfVisible(c, rc, note.lane, note.beat, note.subBeat);
      if (!canvasPos) return;
      // 选款与描边收集端共用（描边贴合实际绘制的墨迹）
      const iconConfig = singleIconConfig(rc, note);
      rc.spriteIcon.render(ctx, {
        ...iconConfig,
        canvasX: canvasPos.x, canvasY: canvasPos.y,
        canvasSize: NOTE_ICON_SIZE,
        // issue 40：主音符矩形已收紧到墨迹，绘制尺寸取 out（墨迹屏幕尺寸），默认回退 NOTE_ICON_SIZE
        canvasWidth: iconConfig.out?.w ?? NOTE_ICON_SIZE,
        canvasHeight: iconConfig.out?.h ?? NOTE_ICON_SIZE * NOTE_HEIGHT_SCALE,
        scale: spriteScale, renderLayer: 'main',
      });
    } else if (note.type === "LDirectional" || note.type === "RDirectional") {
      const canvasPos = noteCanvasPosIfVisible(c, rc, note.lane, note.beat, note.subBeat);
      if (!canvasPos) return;
      // 镜像由 renderDirGroup 内部取反（组内偏移 + 侧别），调用方只负责传组
      // issue 29：N 条覆盖轨道扁平本体 + 最外侧箭头（dirGroup 几何由墨迹推导）
      const len = note.length;
      renderDirGroup(ctx, rc.spriteIcon, icons.dirGroup(dirSideOf(rc, note.type === "LDirectional"), len), canvasPos.x, canvasPos.y, spriteScale, rc.viewport.scale);
    }
  });

  // 第二层：装饰器层 - 确保装饰器在所有音符之上
  // 用户 2026-08-25 反馈：flick 实际放置时无装饰箭头（皮肤预览有，画布没有）。
  // 根因：之前用 renderLayer: 'decorators' 单独渲染 dec，该分支要求主精灵传 decorators
  // 才会触发挂件渲染；直接 ...dec 当主精灵又会被 drawSingle 忽略 offsetX/offsetY。
  // 修法：调 spriteIcon.renderDecorator（专门为"主精灵已画、补一个挂件"设计），
  // offsetX/offsetY 正确按 spriteScale 应用。
  visibleNotes.forEach(({ note }) => {
    if (note.type === "Single" && note.flick) {
      // issue 63：与主精灵同一道时间原点过滤，否则首条之前的 flick 会只剩一枚箭头
      const dec = icons.flickTopDecorator;
      if (!dec) return;
      const canvasPos = noteCanvasPosIfVisible(c, rc, note.lane, note.beat, note.subBeat);
      if (!canvasPos) return;
      const anchor = flickDecoratorAnchor(rc, note.lane, canvasPos.x, canvasPos.y);
      rc.spriteIcon.renderDecorator(ctx, anchor, dec, spriteScale);
    }
  });
}

/** 与 renderNotes 同一带体遍历；瓦片预取先收集光栅输入，完成后按原顺序绘制。 */
export function renderNoteBands(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx, visibleNotes: { note: ChartNote; index: number }[]) {
  const slideAlpha = rc.display?.slideOpacity ?? 1;
  // issue 292（路 2）：快拖兜底直绘时，全帧 SP 带体合批写入同一张 50% 低分共享缓冲，整帧仅 1 次回写
  // （有意取舍：为守住 issue 249 单次上传护栏，快拖瞬态下 SP 带体统一在普通带体之后贴回；两者同色且均在结点图标之下，松手即由正式瓦片恢复严格放置序）。
  const previewBatch = rc.previewSlideBands ? beginPreviewSpBatch(ctx) : null;
  visibleNotes.forEach(({ note }) => {
    if (isDrawableSlide(note)) renderSpanBands(ctx, c, rc, note.connections, slideAlpha, previewBatch);
  });
  if (previewBatch) flushPreviewSpBatch(ctx, previewBatch);
}

/** 分步版 `renderNotes`：每画完一条滑条连接带让出一次，供后台瓦片光栅按帧预算切片执行。 */
export function* renderNotesSteps(
  ctx: CanvasRenderingContext2D,
  c: Coords,
  rc: RenderCtx,
  visibleNotes: { note: ChartNote; index: number }[],
): Generator<void, void> {
  renderPreNoteLayers(ctx, c, rc, visibleNotes);
  const slideAlpha = rc.display?.slideOpacity ?? 1;
  for (const { note } of visibleNotes) {
    if (!isDrawableSlide(note)) continue;
    renderSpanBands(ctx, c, rc, note.connections, slideAlpha);
    yield;
  }
  renderNotesBody(ctx, c, rc, visibleNotes);
}

/** 渲染一条滑条/长条的可见结点 + flick 挂件（段由 renderNotes 全谱先画，issue 160） */
function renderSlideBody(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx, note: ChartNote) {
  const connections = (note as SlideNote).connections;
  // issue 106：可见结点 < 2 不再被校验拒收 → 这里按"有无可见结点"收口：全 hidden 时画布上没有任何效果；
  // 只剩 1 个可见结点时它按端点（= 单键皮肤）款画（`visibleEnds` 里 first === last）。
  const ends = visibleEnds(connections);
  if (ends.first < 0) return;
  // issue 39 #1：slide 结点（起止/中间）图标随节奏图示大小缩放；连接带是线条，不随。
  const spriteScale = noteSpriteScale(rc);
  const icons = rc.noteIcons;

  connections.forEach((conn, i) => {
    if (conn.hidden) return;
    const canvasPos = noteCanvasPosIfVisible(c, rc, conn.lane, conn.beat, conn.subBeat);
    if (!canvasPos) return; // issue 63：时间原点之前（pos < 0）的滑条结点不渲染（直渲/静态预览同口径）
    // 端点 = 单键皮肤（定案），结点带 flick/skill 时换对应图（spread 覆盖 src/矩形）；
    // 选款与描边收集端共用（描边贴合实际绘制的墨迹）
    const iconConfig = slideNodeIconConfig(rc, conn, i === ends.first, i === ends.last);
    rc.spriteIcon.render(ctx, {
      ...iconConfig,
      canvasX: canvasPos.x, canvasY: canvasPos.y,
      canvasSize: SLIDE_ICON_SIZE, canvasWidth: SLIDE_ICON_SIZE,
      canvasHeight: SLIDE_ICON_SIZE * SLIDE_HEIGHT_SCALE,
      scale: spriteScale,
    });
  });

  // 补 flick 装饰箭头（fix: "flick 覆盖 Slide 尾部时装饰箭头缺失"）：
  // 上面 spread 了 flickFor() 替换主精灵,但 flickFor 不含 flickTopDecorator 字段
  // （Single 类型的装饰箭头在调用方 renderChart 的第二层显式补,见 line 290 注释）。
  // slide/long 走 renderSlideBody 单点处理,这里必须自己补,否则尾部带 flick 的
  // connection 画不出墨迹箭头,与 Single flick 视觉不一致。
  const dec = icons.flickTopDecorator;
  if (dec) {
    connections.forEach((conn, i) => {
      // issue 145 #3：与主精灵同口径 —— 中间结点的 flick 不画箭头（只端点补）
      // issue 145 #3 / issue 221：与主精灵同口径 —— 只有尾端点才画 flick 箭头
      if (!conn.flick || i !== ends.last) return;
      const pos = noteCanvasPosIfVisible(c, rc, conn.lane, conn.beat, conn.subBeat);
      if (!pos) return;
      const anchor = flickDecoratorAnchor(rc, conn.lane, pos.x, pos.y);
      rc.spriteIcon.renderDecorator(ctx, anchor, dec, spriteScale);
    });
  }

}

/** 绘制选择框 */
export function renderSelectionBox(ctx: CanvasRenderingContext2D, rc: RenderCtx) {
  if (!rc.selectionBox) return;
  const { x1, y1, x2, y2 } = rc.selectionBox;
  const minX = Math.min(x1, x2), maxX = Math.max(x1, x2);
  const minY = Math.min(y1, y2), maxY = Math.max(y1, y2);
  ctx.fillStyle = 'rgba(0, 123, 255, 0.2)';
  ctx.fillRect(minX, minY, maxX - minX, maxY - minY);
  ctx.strokeStyle = 'rgba(0, 123, 255, 0.8)';
  ctx.lineWidth = 1;
  ctx.setLineDash([5, 5]);
  ctx.strokeRect(minX, minY, maxX - minX, maxY - minY);
  ctx.setLineDash([]);
}

/** 锚点实体精灵绘制（`renderSlideBuffer` 与 `renderCurveBuffer` 共用） */
function renderAnchorSprite(
  ctx: CanvasRenderingContext2D,
  c: Coords,
  rc: RenderCtx,
  point: { beat: number; lane: number; subBeat?: number },
) {
  const { x, y } = c.virtualToCanvas(c.getNoteVirtualX(point.lane), c.getNoteVirtualY(point.beat, point.subBeat || 0));
  const icon = slideNodeIconConfig(rc, { lane: point.lane }, true, true);
  const spriteScale = noteSpriteScale(rc);
  rc.spriteIcon.render(ctx, {
    ...icon,
    canvasX: x, canvasY: y,
    canvasSize: SLIDE_ICON_SIZE, canvasWidth: SLIDE_ICON_SIZE,
    canvasHeight: SLIDE_ICON_SIZE * SLIDE_HEIGHT_SCALE,
    scale: spriteScale,
  });
}

/**
 * 绘制待连接锚点（第一击落下的临时滑条端点）。
 * issue 65③：锚点在语义上**就是滑条的起点端点** → 直接画与成条后同一枚端点精灵
 * （旧实现的青色同心圆靶标整体删除，用户定案"不加待连接光环、不加透明度"）。
 */
export function renderSlideBuffer(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx) {
  if (!rc.slideBuffer) return;
  // issue 284 验收追加：W 态进入画笔拖动（penActive）期间暂隐 Ctrl+E 实心锚点，
  // 避免画笔旁残留孤立端点；中途 Esc / 无效笔画取消未成条时 penActive 归 false 自然恢复。
  if (rc.armedTool === 'curve' && rc.penActive) return;
  renderAnchorSprite(ctx, c, rc, rc.slideBuffer);
}

/**
 * 绘制曲线工具待连接锚点（第一击落下的临时 SP 端点，对齐 `renderSlideBuffer`）。
 * 与 `slideBuffer` 同口径：不透明实绘、不受 `armedTool` / 光标同拍 / `hoverPos === null` 限制。
 */
export function renderCurveBuffer(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx) {
  const anchor = rc.curveDraft?.points.at(-1);
  if (!anchor) return;
  renderAnchorSprite(ctx, c, rc, anchor);
}

/**
 * 渲染 BPM 标线（issue 163）：专用弱紫/蓝紫实线，细于整拍、α 0.5；末条非法负值警示色。
 * 横跨轨道宽度。**由 renderChart 编排在音符层之下**（用户反馈：BPM 线不得覆盖音符，
 * 与轨道线同层语义）；数值文字由 renderBpmLabels 在沟槽层绘制。
 * issue 10：基于可见集而非全量 notes.filter（省 O(n) 扫描与数组分配）。
 */
export function renderBpmLines(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx, visibleNotes: { note: ChartNote; index: number }[]) {
  const { trackBgX, trackBgWidth } = c.trackGeometry(rc.viewport.scale);
  const lineColor = gridBpmLineColor(normalizeGridStyle(rc.display?.gridStyle));
  const es = rc.viewport.scale;
  const lw = Math.max(1, es);
  // issue 142：末条 BPM 为负（导出后 Bestdori 打不开）→ 那条线一并改警示色，与数值文字同口径。
  const tailIdx = indexOfTrailingNegativeBpm(rc.notes);
  for (const { note, index } of visibleNotes) {
    if (note.type !== "BPM") continue;
    const y = c.virtualToCanvas(0, c.getNoteVirtualY(note.beat)).y;
    if (y < -50 || y > rc.surface.h + 50) continue;
    const warning = index === tailIdx;
    ctx.strokeStyle = warning ? BPM_TAIL_WARNING_COLOR : lineColor;
    ctx.lineWidth = lw;
    ctx.globalAlpha = warning ? 1 : 0.5;
    ctx.beginPath();
    ctx.moveTo(trackBgX, y);
    ctx.lineTo(trackBgX + trackBgWidth, y);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

/**
 * 渲染 BPM 数值（issue 51 + 第二轮修订）：仅数值（不带 "BPM" 前缀），内带锚定
 * （贴轨道左外缘 8px）、默认垂直居中于线；撞 y 时纵向错开（issue 159）。
 * 字号 = 21px × labelScale。同位组（线 y 相同）折成摘要；展开后钉线错开、画布裁切。
 * 由 renderChart 编排在沟槽层（音符之上，沟槽内无音符）。
 */
export function renderBpmLabels(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx) {
  // chart-preview 03 预览显示档：沟槽常显文字可整体关掉（窄面板下它们本来也放不下，
  // drawGutterLabel 会自己隐藏；这里省掉整套布局与测量）
  if (rc.display?.gutterLabels === false) return;
  const preset = normalizeGridStyle(rc.display?.gridStyle);
  // issue 105 修法 1：**负值（倒流区）数值换色** —— 倒流区唯一的视觉标识（不做区域底纹）。
  // 作用域 = 只作用于数值文字；横线走 `gridBpmLineColor`（issue 163）。
  // 折返带里正/负事件在画布上常常同位（同一 y 逆序排列），数值色是区分两者的唯一线索。
  // 具体取色统一在 `bpmLabelColor`（唯一决定处）。
  // issue 142：末条 BPM 为负（导出后 Bestdori 打不开）→ 数值改**警示色**并附 `!`，
  // 与「倒流区负值」（只换倒流色、无后缀）区分开 —— 两者语义不同：后者是合法写法，前者是打不开的谱。
  const tailIdx = indexOfTrailingNegativeBpm(rc.notes);
  const scale = rc.viewport.scale;
  const userLabelScale = rc.display?.labelScale ?? 1;
  const fontPx = Math.round(GUTTER_LABEL_FONT_PX * userLabelScale * scale);
  const expandedKey = rc.expandedBpmGroupKey ?? null;
  const layoutModel = layoutBpmGutter(
    rc.notes,
    (beat) => c.virtualToCanvas(0, c.getNoteVirtualY(beat)).y,
    (beat) => c.getNoteVirtualY(beat),
    fontPx,
    expandedKey,
    c.startBeat,
  );
  const colorOf = (bpm: number, noteIndex?: number) => bpmLabelColor(bpm, preset, noteIndex === tailIdx);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, rc.surface.w, rc.surface.h);
  ctx.clip();
  for (const sum of layoutModel.summaries) {
    const minBeat = Math.min(...sum.memberIndexes.map((i) => {
      const n = rc.notes[i];
      return n && 'beat' in n ? n.beat : Infinity;
    }));
    const y = bpmLabelAnchorY(minBeat, sum.lineCanvasY, fontPx, c.startBeat);
    if (!bpmGutterYIntersectsCanvas(y, fontPx, rc.surface.h)) continue;
    const gl = layoutGutterLabel(c, rc.viewport.scale, y, 'centered', 'bpm', userLabelScale);
    drawBpmSummary(ctx, gl, sum.tokens, (bpm) => {
      const warning = sum.memberIndexes.some((i) => {
        const n = rc.notes[i];
        return i === tailIdx && n && n.type === 'BPM' && (n as ChartNote & { bpm: number }).bpm === bpm;
      });
      return bpmLabelColor(bpm, preset, warning);
    });
  }
  for (const num of layoutModel.numerals) {
    const note = rc.notes[num.noteIndex];
    if (!note || note.type !== 'BPM') continue;
    if (rc.bpmEditBeat !== null && rc.bpmEditBeat !== undefined
        && Math.abs(note.beat - rc.bpmEditBeat) < 1e-9) continue;
    const y = bpmLabelAnchorY(note.beat, num.y, fontPx, c.startBeat);
    if (!bpmGutterYIntersectsCanvas(y, fontPx, rc.surface.h)) continue;
    const gl = layoutGutterLabel(c, rc.viewport.scale, y, 'centered', 'bpm', userLabelScale);
    const bpm = (note as ChartNote & { bpm: number }).bpm;
    drawGutterLabel(ctx, gl, String(bpm), colorOf(bpm, num.noteIndex));
  }
  ctx.restore();
}

/** 沟槽标记配色（chart-preview 08 的 Time 标记 / Combo 标记共用）：中性灰，比 BPM 数值弱一档
 *  （读谱参考，不是谱面信息） */
const MARKER_TEXT_COLOR = 'rgba(203, 213, 224, 0.7)';
/** 时间刻度贴轨道左缘的长度（CSS px） */
const TIME_MARK_TICK_PX = 4;
/** 刻度枚举上限（可见秒区间 ÷ 间隔的理论值远小于它；防脏 interval 把循环拖死） */
const TIME_MARK_MAX = 400;

/**
 * 沟槽时间刻度（chart-preview 08「Time 标记」，照 Bestdori 的 `chartTime`）：
 * 每 N 秒（1 / 2 / 5 / 10）在**轨道左侧沟槽**画一枚贴轨道左缘的短刻度线 + 时间文字（`0:25` / `1:05`）。
 * - 落点走**秒 → 布局轴**（`secondsToVirtualY`）而不是"秒 → 拍 → 布局轴"：倒流区里拍多解、秒单值（ADR-0010）；
 * - 锚定与字号沿用沟槽文字那套（右对齐到轨道左外缘 − 8px、`21px × labelScale`），
 *   但标签盒越出画布左缘时**钳制**而不是隐藏（`clampGutterLabelX`）——预览面板沟槽只有 ~30px；
 * - 由 renderChart 编排在沟槽层（与 BPM 数值同带，后画的 BPM 数值盖在上面）。
 */
export function renderTimeMarks(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx) {
  const interval = rc.display?.timeMarks ?? 0;
  if (!Number.isFinite(interval) || interval <= 0) return;
  const es = rc.viewport.scale;
  const userLabelScale = rc.display?.labelScale ?? 1;
  const fontPx = Math.round(GUTTER_LABEL_FONT_PX * userLabelScale * es);
  const { trackStartX } = c.trackGeometry(es);
  // 可见秒区间：画布底 = 时间更早、画布顶 = 更晚（y → 秒恒单值且单调）；上下各留一屏外余量
  const margin = fontPx + Math.round(16 * es);
  const secBottom = c.virtualYToSeconds(c.canvasToVirtual(0, rc.surface.h + margin).y);
  const secTop = c.virtualYToSeconds(c.canvasToVirtual(0, -margin).y);
  const lo = Math.min(secBottom, secTop);
  const hi = Math.max(secBottom, secTop);

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, rc.surface.w, rc.surface.h);
  ctx.clip();
  ctx.fillStyle = MARKER_TEXT_COLOR;
  ctx.strokeStyle = MARKER_TEXT_COLOR;
  ctx.lineWidth = 1;
  let count = 0;
  const tickPx = Math.max(1, Math.round(TIME_MARK_TICK_PX * es));
  for (let seconds = Math.ceil(lo / interval - 1e-9) * interval; seconds <= hi + 1e-9; seconds += interval) {
    if (count++ >= TIME_MARK_MAX) break;
    const y = c.virtualToCanvas(0, c.secondsToVirtualY(seconds)).y;
    if (y < -fontPx || y > rc.surface.h + fontPx) continue;
    ctx.beginPath();
    ctx.moveTo(trackStartX - tickPx, y);
    ctx.lineTo(trackStartX - 1, y);
    ctx.stroke();
    const text = formatTimeCompact(seconds);
    const layout = clampGutterLabelX(
      layoutGutterLabel(c, es, y, 'centered', 'bpm', userLabelScale),
      measureGutterLabelWidth(text, fontPx, ctx),
    );
    drawGutterLabel(ctx, layout, text, MARKER_TEXT_COLOR);
  }
  ctx.restore();
}

/** Combo 标记的间隔（照 Bestdori `chartCombo`：每 50 combo 一枚） */
export const COMBO_MARK_INTERVAL = 50;

/**
 * 沟槽 Combo 刻度（chart-preview 08「Combo 标记」，照 Bestdori `chartCombo`）：
 * 每 `COMBO_MARK_INTERVAL` 个 combo 在**轨道右侧沟槽**写一个数字（50 / 100 / …）。
 * - 落点 = 第 N 个**可击打结点**的位置（`comboNodePreciseBeats`，与 `countNotesUpToPos` 同一枚举：
 *   单键/方向键各 1、滑条逐结点、BPM/System 不计）；
 * - 横向越出画布右缘时左移（`clampGutterLabelRightX`），纵向居中并钳进画布（照 Bestdori 的钳制）；
 * - 由 renderChart 编排在沟槽层（与 Time 标记同带、分居两侧）。
 */
export function renderComboMarks(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx) {
  if (rc.display?.comboMarks !== true) return;
  const beats = comboNodePreciseBeats(rc.notes, rc.beatDisplay);
  if (beats.length < COMBO_MARK_INTERVAL) return;
  const es = rc.viewport.scale;
  const userLabelScale = rc.display?.labelScale ?? 1;
  const fontPx = Math.round(GUTTER_LABEL_FONT_PX * userLabelScale * es);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, rc.surface.w, rc.surface.h);
  ctx.clip();
  for (let combo = COMBO_MARK_INTERVAL; combo <= beats.length; combo += COMBO_MARK_INTERVAL) {
    const y = c.virtualToCanvas(0, c.beatToVirtualY(beats[combo - 1]!)).y;
    // 画布外的刻度直接跳过（长谱面 40+ 枚里通常只有几枚可见）
    if (y < -fontPx || y > rc.surface.h + fontPx) continue;
    const text = String(combo);
    const layout = clampGutterLabelY(
      clampGutterLabelRightX(
        layoutGutterLabelRight(c, es, y, userLabelScale),
        measureGutterLabelWidth(text, fontPx, ctx),
        rc.surface.w,
      ),
      rc.surface.h,
      fontPx,
    );
    drawGutterLabel(ctx, layout, text, MARKER_TEXT_COLOR);
  }
  ctx.restore();
}

/** 起始线/结束线配色（issue 52：低饱和青蓝 / 暖橙；END 文字同色系更亮一档） */
export const START_LINE_COLOR = '#53b8c9';
export const END_LINE_COLOR = '#d97b5a';
export const END_TEXT_COLOR = '#f0a07e';

/**
 * 谱面起始线 / 结束线（issue 52 线样式 + issue 151 文字）：
 * - 线 = 低饱和青蓝 / 暖橙虚线，**只画轨道两侧沟槽段**；
 * - 起始线画在**时间原点**（首条 BPM 的 beat，issue 63），不再固定 beat 0；
 * - 起始线不画字；结束线 `END` 在线下方、外带锚定，文字盒钳制在画布内。
 */
export function renderBoundLines(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx) {
  // chart-preview 03 预览显示档：起止线（含 END 文字）可整体关掉（预览 panelW≈130 时属"编辑器装饰"）
  if (rc.display?.boundLines === false) return;
  const drawLine = (beat: number, lineColor: string): number | null => {
    const canvasY = c.virtualToCanvas(0, c.beatToVirtualY(beat)).y;
    if (canvasY < -24 || canvasY > rc.surface.h + 24) return null;
    const { trackStartX, totalTrackWidth } = c.trackGeometry(rc.viewport.scale);
    ctx.save();
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 2 * rc.viewport.scale;
    ctx.setLineDash([6 * rc.viewport.scale, 5 * rc.viewport.scale]);
    ctx.globalAlpha = 0.9;
    ctx.beginPath();
    ctx.moveTo(0, canvasY);
    ctx.lineTo(trackStartX, canvasY);
    ctx.moveTo(trackStartX + totalTrackWidth, canvasY);
    ctx.lineTo(rc.surface.w, canvasY);
    ctx.stroke();
    ctx.restore();
    return canvasY;
  };
  drawLine(c.startBeat, START_LINE_COLOR);
  const endY = drawLine(rc.chartEndBeat, END_LINE_COLOR);
  if (endY == null) return;
  const es = rc.viewport.scale;
  const userLabelScale = rc.display?.labelScale ?? 1;
  const fontPx = Math.round(GUTTER_LABEL_FONT_PX * userLabelScale * es);
  const layout = clampGutterLabelY(
    layoutGutterLabel(c, es, endY, 'below', 'bound', userLabelScale),
    rc.surface.h, fontPx,
  );
  drawGutterLabel(ctx, layout, 'END', END_TEXT_COLOR);
}

/** 实时显示线线色（issue 54：中性白半透明细线，不占用主题色——主题色留给常显装饰） */
const HOVER_LINE_COLOR = 'rgba(240, 244, 248, 0.55)';
/** 实时信息文字（issue 54 + 第二轮 Q1=A）：基准 11px（比常显标线 14px 小一档）× labelScale、
 *  等宽（数值变化不跳动）、中性白半透明——"临时读数 ≠ 常显装饰" */
const HOVER_INFO_FONT_PX = 16.5;
const HOVER_INFO_FONT = (labelScale: number) => `${HOVER_INFO_FONT_PX * labelScale}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
const HOVER_INFO_COLOR = 'rgba(232, 238, 244, 0.65)';
const HOVER_INFO_GAP_PX = 8;
/** 读数盒贴画布缘的最小留白（钳制用；见 clampHoverInfoX） */
const HOVER_INFO_EDGE_PX = 2;

/**
 * 实时显示线（issue 54）：鼠标所在位置的水平线，**只在轨道宽度内绘制**（沟槽不画），
 * 由 renderChart 编排在音符层之下。连续跟随鼠标 Y（不吸附网格）。
 */
export function renderHoverLine(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx) {
  if (!rc.hoverPos) return;
  const { trackBgX, trackBgWidth } = c.trackGeometry(rc.viewport.scale);
  ctx.save();
  ctx.strokeStyle = HOVER_LINE_COLOR;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(trackBgX, rc.hoverPos.cy);
  ctx.lineTo(trackBgX + trackBgWidth, rc.hoverPos.cy);
  ctx.stroke();
  ctx.restore();
}

/** 实时读数文字宽度（等宽字体）：给 ctx 精确测量，否则按 0.62em 估算（与沟槽文字同一套估法） */
function measureHoverInfoWidth(text: string, fontPx: number, font: string, ctx: CanvasRenderingContext2D): number {
  const measured = (ctx.font = font, ctx.measureText(text)?.width ?? 0);
  return measured > 0 ? measured : Math.max(text.length * fontPx * 0.62, fontPx);
}

/**
 * 读数盒在画布内的横坐标钳制（chart-preview 03）：右对齐盒左缘越出画布就右移、左对齐盒右缘越出就左移。
 * 窄画布（预览面板 ~130px）里宁可让读数压一点轨道，也不切掉字；宽画布（工作台）上钳制从不触发，
 * 位置与既有口径逐像素一致。
 */
function clampHoverInfoX(anchorX: number, textWidth: number, surfaceW: number, align: 'right' | 'left'): number {
  if (align === 'right') return Math.max(anchorX, textWidth + HOVER_INFO_EDGE_PX);
  return Math.min(anchorX, surfaceW - textWidth - HOVER_INFO_EDGE_PX);
}

/**
 * 实时显示线两侧沟槽信息（issue 54）：左 = 分内时间 `SS.ss`（00.00–59.99 循环），
 * 右 = 已过音符数 `♪ N`（与判定线计数同口径 countNotesUpToPos：**时间域**，含恰好在线上的音符、
 * 滑条按非 hidden 结点逐点计、BPM/System 不计）。由 renderChart 编排在常显装饰文字（BPM 数值/END）
 * **之上**——临时浮动信息优先于常显装饰。
 */
export function renderHoverInfo(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx) {
  if (!rc.hoverPos) return;
  const es = rc.viewport.scale;
  const { trackStartX, totalTrackWidth } = c.trackGeometry(es);
  const userLabelScale = rc.display?.labelScale ?? 1;
  const effectiveLabelScale = userLabelScale * es;
  const virtualY = c.canvasToVirtual(rc.hoverPos.cx, rc.hoverPos.cy).y;
  // issue 104 修法 3：秒读数走布局轴**直读**（倒流区里「y → 拍」多值，经 beat 往返会取到错层的拍，
  // 读数在折返带上会跳）。issue 269：已过音符数同样改走**时间域**——pos 与左侧时间读数同一来源
  // （秒 × virtualPxPerSecond = 布局坐标），不再按「最大 beat 解」判过线。
  const seconds = c.virtualYToSeconds(virtualY);
  const count = countNotesUpToPos(
    rc.notes,
    seconds * rc.geometry.virtualPxPerSecond,
    rc.beatDisplay,
    (beat) => rc.geometry.timeline.positionOfBeat(beat),
  );
  const font = HOVER_INFO_FONT(effectiveLabelScale);
  const fontPx = HOVER_INFO_FONT_PX * effectiveLabelScale;
  const timeText = formatInMinuteTime(seconds, rc.display?.timePrecision);
  const countText = `♪ ${count}`;
  const gap = Math.max(2, Math.round(HOVER_INFO_GAP_PX * es));
  ctx.save();
  ctx.fillStyle = HOVER_INFO_COLOR;
  ctx.textBaseline = 'middle';
  // 左边锚轨道**左外缘**（含外框 chrome）之外，右边锚轨道**右外缘**之外（用户反馈：锚内容边缘会陷进边条）
  const leftX = clampHoverInfoX(
    trackStartX - gap,
    measureHoverInfoWidth(timeText, fontPx, font, ctx),
    rc.surface.w,
    'right',
  );
  const rightX = clampHoverInfoX(
    trackStartX + totalTrackWidth + gap,
    measureHoverInfoWidth(countText, fontPx, font, ctx),
    rc.surface.w,
    'left',
  );
  ctx.font = font;
  ctx.textAlign = 'right';
  ctx.fillText(timeText, leftX, rc.hoverPos.cy);
  ctx.textAlign = 'left';
  ctx.fillText(countText, rightX, rc.hoverPos.cy);
  ctx.restore();
}

/**
 * 同时点击线（issue 39 #3）：同节拍（同一 tick）的水平线音符之间绘制连接线。
 * - 参与音符：Single / 方向滑键 / Slide·Long 的**起止结点**（其内部中间结点即"slide 中间节点"，不参与）；
 *   BPM 不参与。
 * - 按节拍分组（浮点容差），组内按 lane（左→右）链式相邻串联，非全连接；
 * - 普通音符（含 slide 起止结点）端点 = 正中心；方向滑键端点 = 其靠内的边缘（避免线穿过方向图标主体）；
 * - 画在音符主体之前（notes 覆盖过中点的线，故中心连线不"透过"音符本体），颜色 #fefefe 细线贴合水平轨道。
 * - 在 renderNotes 内调用 → 与音符同一瓦片/同一缩放基准，缩放下线随音符一起缩放（修回归）。
 */
export function renderSimultaneousClickLines(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx, visibleNotes: { note: ChartNote; index: number }[]) {
  const base = noteSpriteScale(rc); // 图标基础缩放（canvas px / 设计尺寸）
  // 方向滑键连接线端点 = 可见墨迹边缘（issue 40）：精灵框内含横向透明留白，若按精灵框边缘定位，
  // 线头会与可见墨迹之间留空隙。这里用规范化后的 inkLeft/inkRight（源像素缩进）换算成
  // 「墨迹边缘距图标中心」的 canvas px，线头天然贴合真实墨迹边缘；普通音符（含 slide 起止结点）仍用正中心。
  type P = { x: number; y: number; dirEdge: { left: number; right: number } | null };
  const groups = new Map<number, P[]>();
  const EPS = 1e-6;
  const key = (beat: number, subBeat?: number): number => beat + (subBeat && subBeat > 0 ? subBeat / rc.beatDisplay : 0);

  const push = (k: number, lane: number, beat: number, subBeat: number | undefined, dirEdge: P['dirEdge']) => {
    const pos = noteCanvasPosIfVisible(c, rc, lane, beat, subBeat);
    if (!pos) return; // issue 63：时间原点之前的端点不画同时点击线（与 simField 一致）
    let arr: P[] | undefined;
    for (const [gk, g] of groups) {
      if (Math.abs(gk - k) < EPS) { arr = g; break; }
    }
    if (!arr) { arr = []; groups.set(k, arr); }
    arr.push({ x: pos.x, y: pos.y, dirEdge });
  };

  for (const { note } of visibleNotes) {
    if (note.type === 'Single') {
      push(key(note.beat, note.subBeat), note.lane, note.beat, note.subBeat, null);
    } else if (note.type === 'LDirectional' || note.type === 'RDirectional') {
      // issue 29：墨迹取当前皮肤该轨道方向键精灵的覆写/缺省值
      const ink = rc.noteIcons.dirInk(note.type === 'LDirectional' ? 'L' : 'R');
      push(key(note.beat, note.subBeat), note.lane, note.beat, note.subBeat, {
        left: DIRECTIONAL_ICON_SIZE * base * (0.5 - ink.inkLeft / ink.w),
        right: DIRECTIONAL_ICON_SIZE * base * (0.5 - ink.inkRight / ink.w),
      });
    } else if (note.type === 'Slide' || note.type === 'Long') {
      const conns = (note as SlideNote).connections;
      // 起止结点参与（中间结点 = slide 中间节点，不参与）；issue 106：走**显示投影**，
      // 两端 = 投影后的首尾（首尾 hidden 的外部数据不再被拒收，可见结点不足时也就是画布上的两端）
      // ——与实绘 / 描边 / 命中同源，别再按数组下标 0 / 末位另判一份。
      const dconns = displayConnections(conns).conns;
      if (dconns.length === 0) continue;
      const first = dconns[0]!, last = dconns[dconns.length - 1]!;
      push(key(first.beat, first.subBeat), first.lane, first.beat, first.subBeat, null);
      if (dconns.length > 1) {
        push(key(last.beat, last.subBeat), last.lane, last.beat, last.subBeat, null);
      }
    }
  }

  ctx.save();
  ctx.strokeStyle = '#fefefe';
  ctx.lineWidth = Math.max(1, 1.5 * rc.viewport.scale);
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    g.sort((a, b) => a.x - b.x);
    for (let i = 0; i < g.length - 1; i++) {
      const a = g[i], b = g[i + 1];
      // 左端点取 a 的右缘墨迹，右端点取 b 的左缘墨迹；普通音符（含 slide 起止结点）用正中心
      const fromX = a.dirEdge != null ? a.x + a.dirEdge.right : a.x;
      const toX = b.dirEdge != null ? b.x - b.dirEdge.left : b.x;
      ctx.beginPath();
      ctx.moveTo(fromX, a.y);
      ctx.lineTo(toX, b.y);
      ctx.stroke();
    }
  }
  ctx.restore();
}

/**
 * issue 218：判定线向上偏移渲染（定案款：街机光刃 + 徽标双层标尺卡榫端饰 + 香槟金 + 过线半透）
 * - 0% 贴底时完全隐匿（由底栏自然充当基线，零侵入）；
 * - >0% 时绘制严格对齐 7 轨绿松石内缘的街机光刃，两侧带徽标定位卡榫；
 * - 下方施加 50% 柔和暗化半透蒙版，为已过线音符预留可视余量。
 */
export const JUDGE_THEME_GOLD = {
  hex: '#ffd54f',
  rgb: '255, 213, 79',
  core: '#fffde7',
};

/** 绘制过线音符柔和半透蒙版（保持约 50% 辨识度，主次分明） */
export function renderPassedNotesScrim(ctx: CanvasRenderingContext2D, rc: RenderCtx, lineY: number) {
  const bottom = rc.surface.h;
  if (bottom <= lineY) return;

  const scrimH = bottom - lineY;
  ctx.save();
  const grad = ctx.createLinearGradient(0, lineY, 0, bottom);
  grad.addColorStop(0, 'rgba(10, 12, 16, 0)');
  grad.addColorStop(0.25, 'rgba(10, 12, 16, 0.35)');
  grad.addColorStop(1, 'rgba(10, 12, 16, 0.55)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, lineY, rc.surface.w, scrimH);
  ctx.restore();
}

/** 绘制判定线（街机光刃 + 徽标端饰） */
export function renderJudgmentLine(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx) {
  const offsetY = rc.display?.judgeLineOffsetY;
  // 0% 偏移时不渲染判定线，也不渲染暗化蒙版（天然由画布底边与播放栏顶边充当基线）
  if (offsetY == null || offsetY <= 0) return;

  const es = rc.viewport.scale;
  const lineY = Math.round(rc.surface.h - offsetY);

  // 1. 过线音符半透暗化蒙版
  renderPassedNotesScrim(ctx, rc, lineY);

  // 2. 7 轨内缘边界（严格贴合绿松石边框线，0 像素外溢）
  const { trackBgX, trackBgWidth } = c.trackGeometry(es);
  const x1 = trackBgX;
  const x2 = trackBgX + trackBgWidth;
  const theme = JUDGE_THEME_GOLD;

  ctx.save();

  // 3. 街机光刃垂直柔光光幕
  const beamH = Math.max(8, 12 * es);
  const vGrad = ctx.createLinearGradient(0, lineY - beamH, 0, lineY + beamH);
  vGrad.addColorStop(0, `rgba(${theme.rgb}, 0)`);
  vGrad.addColorStop(0.35, `rgba(${theme.rgb}, 0.12)`);
  vGrad.addColorStop(0.5, `rgba(${theme.rgb}, 0.36)`);
  vGrad.addColorStop(0.65, `rgba(${theme.rgb}, 0.12)`);
  vGrad.addColorStop(1, `rgba(${theme.rgb}, 0)`);
  ctx.fillStyle = vGrad;
  ctx.fillRect(x1, lineY - beamH, x2 - x1, beamH * 2);

  // 4. 外层光晕横线
  ctx.strokeStyle = `rgba(${theme.rgb}, 0.95)`;
  ctx.lineWidth = Math.max(2, 2.4 * es);
  ctx.beginPath();
  ctx.moveTo(x1, lineY);
  ctx.lineTo(x2, lineY);
  ctx.stroke();

  // 5. 内层纯白发光能量核
  ctx.strokeStyle = theme.core;
  ctx.lineWidth = Math.max(1, 1.2 * es);
  ctx.beginPath();
  ctx.moveTo(x1, lineY);
  ctx.lineTo(x2, lineY);
  ctx.stroke();

  // 6. 左右两端「徽标」双层标尺定位卡榫
  const sH = Math.max(5.5, 7.5 * es);
  // 外层金辉
  ctx.strokeStyle = theme.hex;
  ctx.lineWidth = Math.max(2.5, 3.2 * es);
  ctx.beginPath();
  ctx.moveTo(x1, lineY - sH);
  ctx.lineTo(x1, lineY + sH);
  ctx.moveTo(x2, lineY - sH);
  ctx.lineTo(x2, lineY + sH);
  ctx.stroke();

  // 内层高光芯
  ctx.strokeStyle = theme.core;
  ctx.lineWidth = Math.max(1.2, 1.6 * es);
  ctx.beginPath();
  ctx.moveTo(x1, lineY - sH + 1);
  ctx.lineTo(x1, lineY + sH - 1);
  ctx.moveTo(x2, lineY - sH + 1);
  ctx.lineTo(x2, lineY + sH - 1);
  ctx.stroke();

  ctx.restore();
}

export function frameFor(target: RenderTarget, view: FrameView): RenderCtx {
  return { ...view, surface: target.surface, dpr: target.dpr };
}

/**
 * 单次全量绘制编排（ADR-0003 候选 B 的组件薄层入口 / 候选 3 收进 RenderTarget）：
 * 设置画布尺寸 → 静态层 blit（离屏缓存，issue 36 F2）→ 音符（离屏瓦片层）→ BPM → 选择框 → 滑条缓冲 → 工具预览 → 判定线 → 起点标记。
 * 不持有任何 React 状态；虚拟高度同步等副作用由组件自行处理。
 * issue 10：缓冲尺寸仅在变化时重设（每帧重设会强制重分配像素缓冲并清空画布状态）；
 * issue 36 F2 / 139：屏幕层 + pos 条带 blit；仅 scrollY 变不重建网格。
 *
 * 候选 3：画布 / surface / dpr / 两层缓存全归 target —— 本函数只收 target + view（帧由 `frameFor` 装配），
 * 不再接收裸 ctx/canvas，也不再读调用方给的 surface/dpr。
 */
export function renderChart(target: RenderTarget, view: FrameView) {
  // 画布不可用（无 2d 上下文）时不渲染——保护所有依赖 surface 的绘制（几何/缓冲/像素坐标）
  const ctx = target.context();
  if (!ctx) return;
  const t0 = perf.enabled ? performance.now() : 0;
  const frame: RenderCtx = frameFor(target, view);
  // issue 18：框选期间帧级只算一次框内命中，供描边层与工具预览层复用（消除同帧双次扫描）
  primeFrameSelectionBoxItems(frame);
  // buffer = surface × dpr（ADR-0006 §1，尺寸口径走 rasterScale 唯一处）；此后绘制/命中均用 CSS 像素坐标
  const canvas = target.canvas;
  const { w: bw, h: bh } = bufferSizeFor(target.surface, target.dpr);
  if (canvas.width !== bw) canvas.width = bw;
  if (canvas.height !== bh) canvas.height = bh;
  ctx.setTransform(target.dpr, 0, 0, target.dpr, 0, 0);

  // issue 40（渲染质量）：统一/声明精灵图平滑策略——源图缩到音符尺寸用**双线性平滑**缩放
  // （能保留边缘层次，优于 DOM 版的 'pixelated' 硬边；'pixelated' 仅用于工具栏等小 UI 图标的
  // DOM 展示，两者用途不同）。quality='high' 用更高阶滤波（双三次）进一步压低缩小时的
  // 子像素混色/边缘杂色（配合源矩形已收紧到墨迹）。
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  // 静态层（黑底+轨道底+网格+起止线，含整幅清屏）离屏缓存 blit（issue 36 F2）
  target.staticLayer.draw(ctx, frame);

  const c = makeCoords(frame.geometry, frame.viewport, frame.beatDisplay, frame.notes, frame.display?.mirror === true);

  // BPM 标线（issue 51 + 用户反馈）：在音符层**之下**（与轨道线同层语义，不覆盖音符）
  renderBpmLines(ctx, c, frame, c.getVisibleNotes());
  // 实时显示线（issue 54）：鼠标 Y 水平线，画在音符层之下
  renderHoverLine(ctx, c, frame);

  // 同时点击线只在 renderNotes 内画（进瓦片）。
  // 音符层走离屏瓦片缓存（issue 10）：缩放/滚动帧只 blit 瓦片
  target.noteLayer.draw(ctx, frame);
  // #218 原型判定线渲染
  if (frame.display?.judgeLineOffsetY != null) {
    renderJudgmentLine(ctx, c, frame);
  }
  // 沟槽标记（chart-preview 08）：Time 在左沟槽、Combo 数字在右沟槽；先画，BPM 数值盖在它上面
  renderTimeMarks(ctx, c, frame);
  renderComboMarks(ctx, c, frame);
  // BPM 数值（issue 51 / 161）：沟槽层，全量布局 + 画布裁切（不按可见集漏画展开叠）
  renderBpmLabels(ctx, c, frame);
  // 实时信息文字（issue 54）：两侧沟槽，画在常显装饰文字之上
  renderHoverInfo(ctx, c, frame);

  if (frame.selectionBox) renderSelectionBox(ctx, frame);
  if (frame.dragGhost) renderDragGhost(ctx, c, frame);
  renderToolPreview(ctx, c, frame);
  // 锚点在语义上是"已经定下的实绘端点"→ 画在滑条 hover 幽灵**之上**（issue 65③④：
  // 否则第一击后那条幽灵带体档（TOOL_GHOST.band × slideOpacity）的段带会糊在锚点上，看起来像锚点被染色）
  renderSlideBuffer(ctx, c, frame);
  renderCurveBuffer(ctx, c, frame);
  renderPlaybackMarker(ctx, c, frame);

  if (perf.enabled) perf.record(performance.now() - t0);
}
