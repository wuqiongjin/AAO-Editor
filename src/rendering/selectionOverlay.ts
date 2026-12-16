// 选中 / hover 描边叠加层（从 render.ts 拆出，issue 18）：
// 承接选中状态判定、框选预览集、描边收集与叠加绘制；框选条目经帧级缓存与工具预览层共享。
import type { ChartNote, SelectionItem, SlideNote } from '../chart/types';
import { LANE_WIDTH } from '../chart/geometry/ChartGeometry';
import { trueBeat } from '../chart/editing/ChartEndBounds';
import { projectedSlideSpans, visibleEnds } from '../chart/editing/SlideSegments';
import { selectionCoversHit } from '../chart/editing/SelectionPredicates';
import type { Coords } from './coords';
import { computeBpmLinesInBox, computeItemsInBox } from './hitTest/hitTest';
import {
  dirSideOf, noteCanvasPosIfVisible, noteSpriteScale, singleIconConfig, slideNodeIconConfig,
} from './noteDrawing';
import {
  DIRECTIONAL_HEIGHT_SCALE, DIRECTIONAL_ICON_SIZE, NOTE_HEIGHT_SCALE, NOTE_ICON_SIZE,
  SLIDE_HEIGHT_SCALE, SLIDE_ICON_SIZE,
} from './primitives/noteMetrics';
import { bandPolygonAt } from './slideBandGeometry';
import { SELECTION_COLORS, SELECTION_OUTLINE } from './selectionStyle';
import type { RenderCtx } from './types';

/** 选中状态判定辅助（ADR-0001 §6：整条/结点/区域）。一次构建 Set/Map，密集音符下避免每音符 O(选择数) 扫描 */
interface SelectionSets {
  notes: Set<number>;
  slideNodes: Map<number, Set<number>>;
  slideRegions: Map<number, Set<number>>;
}
const buildSets = (items: readonly SelectionItem[]): SelectionSets => {
  const notes = new Set<number>();
  const slideNodes = new Map<number, Set<number>>();
  const slideRegions = new Map<number, Set<number>>();
  for (const it of items) {
    if (it.kind === 'note') notes.add(it.noteIndex);
    else if (it.kind === 'slideNode') {
      (slideNodes.get(it.noteIndex) ?? slideNodes.set(it.noteIndex, new Set()).get(it.noteIndex)!).add((it as { connIndex: number }).connIndex);
    } else if (it.kind === 'slideRegion') {
      (slideRegions.get(it.noteIndex) ?? slideRegions.set(it.noteIndex, new Set()).get(it.noteIndex)!).add((it as { connIndex: number }).connIndex);
    }
  }
  return { notes, slideNodes, slideRegions };
};
const buildSelectionSets = (rc: RenderCtx): SelectionSets => buildSets(rc.selectedItems);

/** 框选命中依赖（与实时预览 / 工具预览 / 执行层同源） */
const selectionBoxDeps = (rc: RenderCtx) => ({
  geometry: rc.geometry,
  viewport: rc.viewport,
  beatDisplay: rc.beatDisplay,
  notes: rc.notes,
});

/**
 * issue 18：帧级框选条目缓存 —— `renderChart` 在当帧构造后预计算一次（`selectionBox` 非空时），
 * 供描边层（`buildPreviewSets`）与工具预览层（`drawMirrorPreview` / `drawSlideCurveBatchPreview`）复用，
 * 消除同帧双次 `computeItemsInBox`。直接调用渲染子入口（单测）未预置时仍按需自算并回写兜底。
 */
interface FrameSelectionBoxCacheEntry {
  box: NonNullable<RenderCtx['selectionBox']>;
  geometry: RenderCtx['geometry'];
  viewport: RenderCtx['viewport'];
  beatDisplay: number;
  notes: RenderCtx['notes'];
  items: readonly SelectionItem[];
}
const frameSelectionBoxItemsCache = new WeakMap<RenderCtx, FrameSelectionBoxCacheEntry>();

export function primeFrameSelectionBoxItems(rc: RenderCtx): void {
  frameSelectionBoxItems(rc);
}

export function frameSelectionBoxItems(rc: RenderCtx): readonly SelectionItem[] {
  if (!rc.selectionBox) return [];
  const box = rc.selectionBox;
  const cached = frameSelectionBoxItemsCache.get(rc);
  if (
    cached
    && cached.box === box
    && cached.geometry === rc.geometry
    && cached.viewport === rc.viewport
    && cached.beatDisplay === rc.beatDisplay
    && cached.notes === rc.notes
  ) {
    return cached.items;
  }
  const items = computeItemsInBox(box, selectionBoxDeps(rc));
  frameSelectionBoxItemsCache.set(rc, {
    box, geometry: rc.geometry, viewport: rc.viewport, beatDisplay: rc.beatDisplay, notes: rc.notes, items,
  });
  return items;
}

/**
 * issue 67：**框选预览集** —— 左键按住（未松手）期间，用 `computeItemsInBox` 实时算出
 * "当前这个矩形会纳入哪些音符"，给**尚未真正入选**的那部分即时加 hover 描边，
 * 让用户松手前就看清"会选中谁"（真实选区要到 mouseup 才由 `applyBoxAction` 建立）。
 * null = 无框选手势。判据与真实框选同源（BPM 整线覆盖、hidden 跳过），不另写一套。
 */
const buildPreviewSets = (rc: RenderCtx): SelectionSets | null => {
  if (!rc.selectionBox) return null;
  const items = frameSelectionBoxItems(rc);
  // issue 71：BPM 不进选区 → 非删除态**不预览**它（画了却选不中 = 误导）。
  // 删除态例外：框选删除会真删掉被整条框住的 BPM 线，故仍要预告（并转危险红）。
  // issue 158：右键过阈值后的框 = 删除工具框选，同样要预告 BPM。
  const withBpm = rc.armedTool === 'delete' || rc.rightButtonHeld === true
    ? [...items, ...computeBpmLinesInBox(rc.selectionBox, selectionBoxDeps(rc))]
    : items;
  return buildSets(withBpm);
};
const isNoteSelected = (sel: SelectionSets, index: number) => sel.notes.has(index);

// ---------------- issue 56：选中态视觉（a）+ hover 层级（c） ----------------
// 形态 = 贴合 sprite ink 矩形的圆角矩形描边（双色：外侧暗底 + 内侧亮面，不用 shadowBlur）；
// 废除旧的正圆黄圈。滑条段沿平行四边形四边描边（斜段描斜的，不退化为轴对齐包围盒）；
// BPM 整条改浅黄 + 加粗。选中 / hover / 删除态危险色共用同一形态，仅配色与 α 分档。
// hover 适用范围 = **任何工具态**（C4 原"幽灵态不画"已被用户 2026-09-09 推翻）。

/** 描边模式：真实选中 = 暗底+亮面；hover = 亮面 α0.85；删除持工具态 hover = 危险红亮面 α0.85 */
export type SelectionOutlineMode = 'selected' | 'hover' | 'danger';

/** 一条描边图形：ink 圆角矩形 / 滑条段的平行四边形 / BPM 整条横线 */
export type SelectionOutline =
  | { shape: 'rect'; x: number; y: number; w: number; h: number; mode: SelectionOutlineMode; compact?: boolean }
  | { shape: 'quad'; points: [number, number][]; mode: SelectionOutlineMode; compact?: boolean }
  | { shape: 'line'; x1: number; y1: number; x2: number; y2: number; mode: SelectionOutlineMode };

/**
 * C4（用户 2026-09-09 修正）：hover **在任何工具态都画**（放置/粘贴/镜像的幽灵态同样画，
 * 与 Q6=A 的"幽灵 + 描边叠加"一致）。hidden 结点在 findItemAt 侧已跳过（A6），
 * BPM 在下方按 Q14：普通工具不参与 hover；删除 / 右键按住除外（issue 163 / 74）。
 */
function hoverItemForRender(rc: RenderCtx): SelectionItem | null {
  return rc.hoverItem ?? null;
}

/**
 * issue 283：曲线工具「无挂起锚点悬停既有滑条段」状态（= 单击就地重烘焙的反馈档）。
 * 渲染侧据此抑制孤立端点幽灵（`renderToolPreview`），描边侧据此画浅黄段 hover
 * （`collectSelectionOutlines`），两处共用一份判据避免漂移。
 * 已挂首击锚点（`curveDraft` / 跨工具 `slideBuffer`）、画笔激活、或空白按下 `penPending`
 * 拖到段上时一律退出，完整交还终点 / 轨迹预览；直接按在段上（`penPendingPos == null`）
 * 仍属本档（描边保持连续不闪灭，直到起笔转 `penActive`）。
 */
export function curveRegionHoverActive(rc: RenderCtx): boolean {
  return rc.armedTool === 'curve' && !rc.penActive
    && rc.slideBuffer == null
    && !(rc.curveDraft?.points.length)
    && !(rc.penPending && (rc.penPendingPos != null || rc.penPendingRegion === null));
}

/**
 * issue 284 #3：按住态（框选/拖拽/草稿第二击/画笔起笔与 pending）下隔离 live hover：
 * - `curveClickHeld` / `penActive` / `selectionBox` / `dragging`：一律不画 live hover；
 * - `penPending`：显式传入 `penPendingRegion` 时锁定该按下段（不灭、不漂移到邻段或其它音符）；
 *   未传时保持旧口径仅在 `penPendingPos == null` 兜底 `hoverItem`。
 */
function resolveOutlineHover(rc: RenderCtx): SelectionItem | null {
  if (rc.selectionBox || rc.dragging || rc.curveClickHeld || rc.penActive) return null;
  if (rc.penPending) {
    if (rc.penPendingRegion !== undefined) return rc.penPendingRegion;
    return rc.penPendingPos != null ? null : hoverItemForRender(rc);
  }
  return hoverItemForRender(rc);
}

/**
 * 收集本次要画的选中 / hover 描边（纯函数，供单测）：
 * 逐音符按「选中范围 ∪ hover 子部分」决定每条描边的模式，同一图形可叠两圈（选中 + hover 外圈）。
 */
export function collectSelectionOutlines(c: Coords, rc: RenderCtx, visibleNotes: { note: ChartNote; index: number }[]): SelectionOutline[] {
  const sel = buildSelectionSets(rc);
  // issue 278 / 284 #3：框选 / 拖拽 / 曲线按住态屏蔽无关 live hover，避免漂移误亮。
  const hover = resolveOutlineHover(rc);
  // issue 67：框选预览集（按住未松手期间实时算"框里有什么"），null = 无框选手势
  const preview = buildPreviewSets(rc);
  if (sel.notes.size === 0 && sel.slideNodes.size === 0 && sel.slideRegions.size === 0 && !hover && !preview) return [];
  // A5：描边随 noteSize 缩放（与音符本体同一 spriteScale），永远贴合外边缘
  const ns = rc.display?.noteSize ?? 1;
  const s = noteSpriteScale(rc);
  // issue 74：右键按住（未松手）时，光标下对象的 hover 也要用删除红 ——
  // 右键 = 删除该对象，按住期间就该用与"删除工具"同款的 danger 反馈作预览。
  // 与"删除持工具态"是同一形态的两种触发源，故合并成一个开关。
  const dangerTool = rc.armedTool === 'delete' || rc.rightButtonHeld === true;
  // issue 89：**删除持工具态这一状态本身**就把整个选区变成"待删预告"（切到删除工具即转红，
  // 不必等鼠标悬停上去）。issue 274：右键按住未起框且命中选区内对象时，执行侧会删**整片选区**
  // （issue 88 的 `selectionCoversHit`），渲染侧必须同源预告 —— 两种触发源合并成一个开关。
  // 一旦拉出右键框（`selectionBox`），执行语义切成"只删框内、不删框外原选区"（issue 158），
  // 故框外原选区立即退回 selected，不参与本项。
  const deleteToolArmed = rc.armedTool === 'delete';
  const rightHeldDeletesSelection = rc.rightButtonHeld === true && !rc.selectionBox
    && selectionCoversHit(hover, rc.selectedItems);
  const wholeSelectionDanger = deleteToolArmed || rightHeldDeletesSelection;
  // issue 283：曲线工具无挂起锚点时，悬停既有滑条段的反馈改为浅黄段描边（重烘焙幽灵已取消）。
  const curveRegionHover = curveRegionHoverActive(rc);
  const out: SelectionOutline[] = [];

  for (const { note, index } of visibleNotes) {
    const hv = hover && hover.noteIndex === index ? hover : null;
    const whole = isNoteSelected(sel, index);
    // issue 67：本音符是否落在框选矩形内（尚未真正入选 —— 入选要等 mouseup）
    const previewWhole = preview ? isNoteSelected(preview, index) : false;
    const previewNodes = preview?.slideNodes.get(index);
    const previewRegions = preview?.slideRegions.get(index);
    // Q51：删除持工具态下 hover 到某个音符 → 该轮廓整体转红（覆盖浅黄选中色）
    const danger = dangerTool && hv !== null;
    /**
     * 同一图形叠圈：连续重复的模式只画一次（选中 + 危险 hover 都是红 → 一圈）。
     *
     * @param inPreviewBox 该对象**被框选矩形覆盖**（**不论是否已选中**）。
     *   删除工具态下即为"这些会被删"的预告 → 用**危险红**（`danger`），与鼠标 hover 同款
     *   （Q49 同形态换色；Q51 已选中被框住也**整体转红**、覆盖浅黄选中色）。
     *   注意它决定的是**颜色**，与第 2 参（决定是否**额外多画一圈**）是两回事 ——
     *   已选中的对象被框住时不再多画一圈，但颜色照样要转红。
     */
    const emit = (
      inSel: boolean,
      isHoverPart: boolean,
      make: (mode: SelectionOutlineMode) => void,
      inPreviewBox = false,
    ) => {
      let prev: SelectionOutlineMode | null = null;
      const push = (m: SelectionOutlineMode) => { if (m === prev) return; prev = m; make(m); };
      // issue 89 / 274：删除持工具态或右键按住命中选区 → **选区本身**即走 danger
      // （形态与"删除 hover"同款：危险红 + hover 线宽 + hover α，见 renderSelectionOverlay
      // 按 mode 分派），于是"点它就删整片"在执行前已可见。
      const dangerMode = danger || (dangerTool && inPreviewBox) || (wholeSelectionDanger && inSel);
      if (inSel) push(dangerMode ? 'danger' : 'selected');
      if (isHoverPart) push(dangerMode ? 'danger' : 'hover');
    };

    if (note.type === 'BPM') {
      // issue 71：BPM 不进选区。框选预览只在删除态画（框选真会删）。
      // issue 74 / 163：右键按住或删除工具命中 → 危险色。普通工具仍无 hover。
      const bpmActHover = hv !== null && (rc.rightButtonHeld === true || deleteToolArmed);
      if (!whole && !previewWhole && !bpmActHover) continue;
      const y = c.virtualToCanvas(0, c.getNoteVirtualY(note.beat)).y;
      const { trackBgX, trackBgWidth } = c.trackGeometry(rc.viewport.scale);
      // 框选预览仍转红（issue 67 / 71：删除框选真会删 BPM）。
      out.push({
        shape: 'line', x1: trackBgX, y1: y, x2: trackBgX + trackBgWidth, y2: y,
        // issue 89：删除持工具态下"已入选的整条线"同样是待删预告 → 与其它类型一致走 danger
        mode: whole && !deleteToolArmed ? 'selected' : (dangerTool ? 'danger' : 'hover'),
      });
      continue;
    }

    if (note.type === 'Single') {
      if (!whole && !hv && !previewWhole) continue;
      const p = noteCanvasPosIfVisible(c, rc, note.lane, note.beat, note.subBeat);
      if (!p) continue;
      const cfg = singleIconConfig(rc, note);
      const w = (cfg.out?.w ?? NOTE_ICON_SIZE) * s;
      const h = (cfg.out?.h ?? NOTE_ICON_SIZE * NOTE_HEIGHT_SCALE) * s;
      // issue 66 §2：与 Slide 结点/段同口径走 **compact** —— 不外扩、不画暗底，亮面贴 ink 边。
      // 旧的"外扩 outset + 暗底 halo"会盖住紧邻的其它音符（用户复报的"一圈遮罩"），全类型统一消除。
      // issue 67：`previewWhole && !whole` = 在框里但还没真入选 → hover 档（松手才转 selected）。
      emit(whole, hv !== null || (previewWhole && !whole), (mode) => out.push({ shape: 'rect', x: p.x - w / 2, y: p.y - h / 2, w, h, mode, compact: true }), previewWhole);
      continue;
    }

    if (note.type === 'LDirectional' || note.type === 'RDirectional') {
      if (!whole && !hv && !previewWhole) continue;
      const p = noteCanvasPosIfVisible(c, rc, note.lane, note.beat, note.subBeat);
      if (!p) continue;
      const len = note.length;
      const side = dirSideOf(rc, note.type === 'LDirectional');
      const group = rc.noteIcons.dirGroup(side, len);
      // 本体精灵框内左右有透明留白 → 用构建期实测墨迹（dirInk，与同时点击线同一口径）收紧到可见墨迹
      const ink = rc.noteIcons.dirInk(side);
      const bodyW = DIRECTIONAL_ICON_SIZE * (ink.w > 0 ? Math.max(0, (ink.w - ink.inkLeft - ink.inkRight) / ink.w) : 1) * s;
      const inkCenterOffset = DIRECTIONAL_ICON_SIZE * (ink.w > 0 ? (ink.inkLeft - ink.inkRight) / 2 / ink.w : 0) * s;
      const h = DIRECTIONAL_ICON_SIZE * DIRECTIONAL_HEIGHT_SCALE * s;
      // 方向键 = **一个整体矩形**（用户 2026-09-09）：所有本体 + 最外侧箭头 围成的最小外接矩形
      // 原 A4「每条本体各一个矩形」改为整体 —— 多段分开的环不像一个连体滑键。
      const bodyCenters = group.bodies.map(b => p.x + b.offsetVirtualX * rc.viewport.scale + inkCenterOffset);
      let minX = Infinity, maxX = -Infinity;
      for (const cx of bodyCenters) {
        if (cx - bodyW / 2 < minX) minX = cx - bodyW / 2;
        if (cx + bodyW / 2 > maxX) maxX = cx + bodyW / 2;
      }
      if (group.chevron) {
        const cv = group.chevron;
        const chevCx = p.x + cv.offsetVirtualX * rc.viewport.scale + cv.extraDesignX * s;
        const chevHalfW = cv.drawW * s / 2;
        if (chevCx - chevHalfW < minX) minX = chevCx - chevHalfW;
        if (chevCx + chevHalfW > maxX) maxX = chevCx + chevHalfW;
      }
      const w = maxX - minX;
      // issue 66 §2：方向键同样走 compact（同单键）——整组最小外接矩形不外扩、不画暗底。
      // issue 67：框选预览同单键（在框里未入选 → hover 档）。
      emit(whole, hv !== null || (previewWhole && !whole), (mode) => out.push({ shape: 'rect', x: minX, y: p.y - h / 2, w, h, mode, compact: true }), previewWhole);
      continue;
    }

    if (note.type === 'Slide' || note.type === 'Long') {
      const conns = (note as SlideNote).connections;
      // issue 106：端点款判据按**可见**结点（不再是下标 0 / 末位）——首尾 hidden 的外部数据不再被拒收，
      // 且"只剩 1 个可见结点"的退化滑条按单键（端点）款画（实机同形）；全 hidden → 无可画。
      const ends = visibleEnds(conns);
      if (ends.first < 0) continue;
      const nodes = sel.slideNodes.get(index);
      const regions = sel.slideRegions.get(index);
      if (!whole && !nodes && !regions && !hv && !previewWhole && !previewNodes && !previewRegions) continue;
      conns.forEach((conn, ci) => {
        if (conn.hidden) return; // A6：hidden 结点不画（findItemAt/computeItemsInBox 已跳过，选不中自然画不出）
        const inSel = whole || nodes?.has(ci) === true;
        // issue 67：框选预览（整条被框住 → 所有结点；或该结点单独被框住）
        const inPreviewBox = previewWhole || previewNodes?.has(ci) === true; // 被框住（不论选中与否）→ 决定颜色
        const inPreview = !inSel && inPreviewBox;                            // 未选中才额外多画一圈
        const isHoverPart = hv?.kind === 'slideNode' && hv.connIndex === ci;
        if (!inSel && !isHoverPart && !inPreview) return;
        const p = noteCanvasPosIfVisible(c, rc, conn.lane, conn.beat, conn.subBeat);
        if (!p) return; // issue 63：时间原点之前的结点不可选中/不画描边
        const cfg = slideNodeIconConfig(rc, conn, ci === ends.first, ci === ends.last);
        const w = (cfg.out?.w ?? SLIDE_ICON_SIZE) * s;
        const h = (cfg.out?.h ?? SLIDE_ICON_SIZE * SLIDE_HEIGHT_SCALE) * s;
        // 滑条结点紧贴连接带：选中外圈（暗底 + outset）会盖住带子造成"段被截断"的观感（用户 2026-09-09）
        // → 结点矩形用 compact：不外扩、不画暗底，亮面贴 ink 边即可，带子自由穿过。
        emit(inSel, isHoverPart || inPreview, (mode) => out.push({ shape: 'rect', x: p.x - w / 2, y: p.y - h / 2, w, h, mode, compact: true }), inPreviewBox);
      });
      // 段带宽与连接带同宽（× noteSize，A5）
      const half = (LANE_WIDTH * rc.viewport.scale * ns) / 2;
      // issue 77 二轮：段以**逻辑段**为单位（跨过 hidden 的整段一起亮/一起灭），
      // 逐子块描边（斜段拼斜段），但选中/命中/预览的判据用的是同一段起点下标。
      // issue 106：段的取点走**显示投影**（与实绘 / 命中同源），但选中/hover 的身份仍用**原数组下标**
      // （`view.src` 换算）——否则非单调点序的滑条会"亮的那段不是画的那段"。
      const proj = projectedSlideSpans(conns);
      for (const sp of proj.regions) {
        const realStart = sp.connIndex;
        const inSel = whole || regions?.has(realStart) === true;
        // issue 67：框选预览（整条被框住 → 所有段；或该段单独被框住）。
        // 与"鼠标 hover 仅限删除/音符代码工具"不同：框选是"即将入选"的预告，
        // 段确实会被选入 → 一律给反馈，所见即所得。
        const inPreviewBox = previewWhole || previewRegions?.has(realStart) === true; // 被框住 → 决定颜色
        const inPreview = !inSel && inPreviewBox;                              // 未选中才额外多画一圈
        // 段（连接带）默认不是可点对象 → 只在**会对它表态的工具**下给 hover 反馈：
        //   ① 删除工具：拆条语义需要"这一段会被拆"的预告（用户 2026-09-09）；
        //   ② 音符代码工具：点段会打开所属滑条的代码视图（§4 回退整条），段同样是"点得动"的目标；
        //   ③ 复制 / 剪切（issue 256 / 276 A2）：无幽灵预览，段上必须补 hover 才不出现零反馈盲区；
        //   ④ 曲线工具（issue 283）：无锚点时悬停段不再叠画重烘焙幽灵，改由浅黄段描边承担反馈
        //      （单击 = 就地重烘焙）；已挂首击锚点 / 画笔激活 / 空白 penPending 时描边让位给终点预览。
        // 其余工具态段完全不参与 hover，只有真正的结点有（镜像靠结果幽灵表达；指针态
        // 浏览谱面经过绿条不闪框——用户 2026-12-01 定案）。
        // 段被框选入选时照常按选中态绘制（inSel 分支，不受此限）。
        const isHoverPart = (dangerTool || rc.armedTool === 'noteCode'
              || rc.armedTool === 'copy' || rc.armedTool === 'cut' || curveRegionHover)
            && hv?.kind === 'slideRegion' && hv.connIndex === realStart;
        if (!inSel && !isHoverPart && !inPreview) continue;
        // 该段的轮廓 = **一整条封闭图形**（issue 77 三轮，用户截图反馈）：
        // 跨过 hidden 的整段是一条折线带，中间的拐点不能各自封口 —— 否则 hidden 处会多出
        // 一道横向的"衔接线"（观感上段被切成两个图形）。两侧各串成一条折线，只有首尾封口。
        const cents: { x: number; y: number }[] = [];
        let anyAtOrAfterOrigin = false;
        for (let ci = sp.start; ci <= sp.end; ci++) {
          const cc = proj.conns[ci]!;
          const connPos = rc.geometry.timeline.positionOfBeat(trueBeat(cc.beat, cc.subBeat, rc.beatDisplay));
          if (connPos >= 0) anyAtOrAfterOrigin = true;
          cents.push(c.virtualToCanvas(c.getNoteVirtualX(cc.lane), rc.geometry.virtualYOfPos(connPos, rc.viewport.scale)));
        }
        if (!anyAtOrAfterOrigin) continue;
        // 横截面口径与带体实绘 / 命中区同源（`slideBandGeometry`，issue 09 验收反馈六轮）
        const points = bandPolygonAt(cents, half);
        // 段（连接带）的描边 = compact（用户 2026-09-09 二轮反馈）：不外扩、不画暗底，
        // 亮面贴平行四边形边即可，避免外圈盖住带子造成"段被截断"的观感。
        // 段与结点同款：所有"贴在带子上"的描边都用 compact 让带子自由穿过。
        emit(inSel, isHoverPart || inPreview, (mode) => out.push({ shape: 'quad', points, mode, compact: true }), inPreviewBox);
      }
    }
  }
  return out;
}

/** 圆角矩形路径（不依赖 ctx.roundRect 的浏览器支持） */
function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, Math.min(w, h) / 2));
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

/** 凸多边形等距外扩（滑条斜段用）：顶点沿相邻两边外法线的合成方向外移 */
function offsetConvexPolygon(pts: readonly [number, number][], d: number): [number, number][] {
  const n = pts.length;
  if (d === 0 || n < 3) return pts.map(p => [p[0], p[1]] as [number, number]);
  // 绕向（带符号面积）定外法线朝向：(dx,dy) 的外法线 = (dy,-dx)（正面积时）
  let area2 = 0;
  for (let i = 0; i < n; i++) {
    const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % n];
    area2 += x1 * y2 - x2 * y1;
  }
  const sign = area2 >= 0 ? 1 : -1;
  const normals: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % n];
    const dx = x2 - x1, dy = y2 - y1;
    const len = Math.hypot(dx, dy) || 1;
    normals.push([(sign * dy) / len, (-sign * dx) / len]);
  }
  const cap = SELECTION_OUTLINE.miterLimit * Math.abs(d);
  return pts.map((_, i) => {
    const a = normals[(i - 1 + n) % n], b = normals[i];
    const denom = 1 + (a[0] * b[0] + a[1] * b[1]);
    const f = Math.abs(denom) < 1e-6 ? 0 : d / denom;
    let mx = (a[0] + b[0]) * f, my = (a[1] + b[1]) * f;
    // 近水平的细段（锐角）外扩会拉出长尖刺 → 按 miter 上限裁剪位移
    const len = Math.hypot(mx, my);
    if (len > cap) { const k = cap / len; mx *= k; my *= k; }
    return [pts[i][0] + mx, pts[i][1] + my] as [number, number];
  });
}

/** 按外扩量铺一条描边路径（矩形圆角、平行四边形保斜、BPM 线不扩） */
function traceOutline(ctx: CanvasRenderingContext2D, o: SelectionOutline, outset: number, radius: number) {
  ctx.beginPath();
  if (o.shape === 'rect') {
    roundRectPath(ctx, o.x - outset, o.y - outset, o.w + outset * 2, o.h + outset * 2, radius);
  } else if (o.shape === 'quad') {
    const pts = outset !== 0 ? offsetConvexPolygon(o.points, outset) : o.points;
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
  } else {
    ctx.moveTo(o.x1, o.y1);
    ctx.lineTo(o.x2, o.y2);
  }
}

/**
 * 选中 / hover 高亮叠加层（issue 35 F1 + issue 56）：
 * 瓦片不含选中态，选中与 hover 一律由主画布在瓦片 blit 之上逐帧叠加 → 选择/hover 变化 0 瓦片重建。
 * 层级（C3）：真实选中（暗底 + 亮面）> hover 亮面（α0.85）> 幽灵（由 toolPreview.ts 绘制：
 * 工具档图标 0.45 / 带体 0.6，拖拽档 0.65 / 0.8）。
 */
export function renderSelectionOverlay(ctx: CanvasRenderingContext2D, c: Coords, rc: RenderCtx, visibleNotes: { note: ChartNote; index: number }[]) {
  const outlines = collectSelectionOutlines(c, rc, visibleNotes);
  if (outlines.length === 0) return;
  const s = noteSpriteScale(rc);
  const lw = Math.max(1, SELECTION_OUTLINE.lineWidth * s);
  // hover / 危险描边更粗一档（与删除红区分；用户 2026-09-09 反馈）
  const hoverLw = Math.max(lw, SELECTION_OUTLINE.hoverLineWidth * s);
  const darkLw = lw + 2 * Math.max(0.5, SELECTION_OUTLINE.darkBand * s);
  const bpmLw = Math.max(2, SELECTION_OUTLINE.bpmLineWidth * s);
  const radius = SELECTION_OUTLINE.radius * s;
  const selectedOutset = SELECTION_OUTLINE.outset * s;
  const hoverOutset = (SELECTION_OUTLINE.outset + SELECTION_OUTLINE.hoverOutset) * s;
  ctx.save();
  ctx.lineJoin = 'round';
  for (const o of outlines) {
    const width = o.shape === 'line' ? bpmLw : (o.mode === 'selected' ? lw : hoverLw);
    // compact（滑条结点/段）不外扩、不画暗底：避免外圈压住紧邻的连接带
    const compact = (o.shape === 'rect' || o.shape === 'quad') && o.compact === true;
    const outset = compact ? 0 : (o.mode === 'selected' ? selectedOutset : hoverOutset);
    // 暗底：只给真实选中（Q11：hover 只画亮面）；BPM 线无外圈；compact 跳过。
    // 暗底画在**更外侧**的路径上（外扩 +darkBand）→ 内缘与亮面内缘齐平，暗色整圈落在音符外，不压墨迹。
    if (o.mode === 'selected' && o.shape !== 'line' && !compact) {
      ctx.globalAlpha = SELECTION_OUTLINE.selectedAlpha;
      ctx.strokeStyle = SELECTION_COLORS.dark;
      ctx.lineWidth = darkLw;
      traceOutline(ctx, o, outset + Math.max(0.5, SELECTION_OUTLINE.darkBand * s), radius);
      ctx.stroke();
    }
    ctx.globalAlpha = o.mode === 'selected' ? SELECTION_OUTLINE.selectedAlpha : SELECTION_OUTLINE.hoverAlpha;
    ctx.strokeStyle = o.mode === 'danger' ? SELECTION_COLORS.danger : SELECTION_COLORS.bright;
    ctx.lineWidth = width;
    traceOutline(ctx, o, outset, radius);
    ctx.stroke();
  }
  ctx.restore();
}
