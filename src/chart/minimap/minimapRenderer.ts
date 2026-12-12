// 谱面画布小地图渲染器（issue 299 切片 3）：
// - 按布局轴 pos 投影（与画布同一 BpmTimeline 口径，倒流区自动折返；滑条带跨折返走 splitBandAtFolds）。
// - 简化色块（Q10）：单键 / 滑键 / 技能键 / 左右方向键 / 滑条·长条 / SP 滑条 + 结束线；固定深色底。
// - 长谱面按 MINIMAP_CHUNK_HEIGHT（1024 CSS px）纵向分块懒光栅 + LRU 淘汰，只合成可见块。
// - 失效依据仅含 notes / bpmEvents / chartLengthSeconds / pxPerSecond / density / (有 subBeat 时的 beatDisplay)：
//   画布缩放、纵向比例、窗口高度、选区变化均不重绘音符分块。
// - 密度遵守 ADR-0017 整数比不变量：density = dpr × imageQualitySupersample(imageQuality)。
import {
  LANES,
  directionalLanes,
  type ChartGeometry,
} from '../geometry/ChartGeometry';
import { bpmEventsContentEqual } from '../geometry/ChartSpace';
import type { BpmTimelineEvent } from '../geometry/BpmTimeline';
import type { ChartNote, ConnectionNote, SelectionItem, SlideNote } from '../types';
import { hasNonZeroSubBeat, trueBeat } from '../editing/ChartEndBounds';
import { displayConnections, slideUsesSpBand, spanConnIndices } from '../editing/SlideSegments';
import { bandPolygonAt, splitBandAtFolds, type BandPoint } from '../../rendering/slideBandGeometry';
import { imageQualitySupersample } from '../../rendering/rasterScale';
import {
  MINIMAP_WIDTH,
  posToChartBitmapY,
  posToMinimapY,
  type MinimapLayout,
} from './minimapMapping';

/** 单块离屏音符位图高度上限（CSS px），防止超长谱面触发浏览器 canvas 高度限制 */
export const MINIMAP_CHUNK_HEIGHT = 1024;
/** 分块 LRU 缓存上限 */
const MAX_CHUNKS = 24;
/** 左右内边距（CSS px） */
const PAD_X = 4;
const INNER_W = MINIMAP_WIDTH - PAD_X * 2; // 52px
const LANE_W = INNER_W / LANES;
const NOTE_PAD_X = 0.75;
const NOTE_H = 2.5;
const NODE_H = 2.2;
const BAND_HALF_W = LANE_W * 0.34;
const CHUNK_QUERY_PAD_PX = 6;

export const MINIMAP_COLORS = {
  background: '#0c0e11',
  laneEven: 'rgba(255, 255, 255, 0.025)',
  laneOdd: 'rgba(255, 255, 255, 0.045)',
  endLine: 'rgba(255, 255, 255, 0.48)',
  startLine: 'rgba(255, 255, 255, 0.16)',
  single: '#4cc3ff',
  flick: '#ff5ca8',
  skill: '#ffd24a',
  dirL: '#c084fc',
  dirR: '#fb923c',
  slideBand: '#3ad668',
  slideBandSp: '#4ef07c',
  slideNode: '#63f58d',
  selectionFill: 'rgba(56, 189, 248, 0.45)',
  selectionStroke: 'rgba(186, 230, 253, 0.9)',
  selectionBand: 'rgba(56, 189, 248, 0.55)',
} as const;

/** ADR-0017：静态位图缓冲密度必须为设备像素比的整数倍（dpr × k）。 */
export function resolveMinimapDensity(
  imageQuality: string | undefined,
  devicePixelRatio: number = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
): number {
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  return dpr * imageQualitySupersample(imageQuality);
}

const laneLeft = (lane: number) => PAD_X + lane * LANE_W;
const laneCenterX = (lane: number) => laneLeft(lane) + LANE_W / 2;

function noteColorOf(flick?: boolean, skill?: boolean, fallback: string = MINIMAP_COLORS.single): string {
  // 与主画布 singleIconConfig / slideNodeIconConfig 同口径：flick 优先于 skill
  if (flick) return MINIMAP_COLORS.flick;
  if (skill) return MINIMAP_COLORS.skill;
  return fallback;
}

function drawLaneBackdrop(ctx: CanvasRenderingContext2D, height: number): void {
  ctx.fillStyle = MINIMAP_COLORS.background;
  ctx.fillRect(0, 0, MINIMAP_WIDTH, height);
  for (let lane = 0; lane < LANES; lane++) {
    ctx.fillStyle = lane % 2 === 0 ? MINIMAP_COLORS.laneEven : MINIMAP_COLORS.laneOdd;
    ctx.fillRect(laneLeft(lane), 0, LANE_W, height);
  }
}

function drawFoldedBand(
  ctx: CanvasRenderingContext2D,
  points: readonly BandPoint[],
  halfW: number,
  color: string,
  alpha: number,
): void {
  if (points.length < 2) return;
  ctx.save();
  ctx.fillStyle = color;
  ctx.globalAlpha = alpha;
  for (const run of splitBandAtFolds(points)) {
    if (run.length < 2) continue;
    const poly = bandPolygonAt(run, halfW);
    if (poly.length < 3) continue;
    ctx.beginPath();
    for (let i = 0; i < poly.length; i++) {
      const [x, y] = poly[i]!;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function drawDirectionalBar(
  ctx: CanvasRenderingContext2D,
  lane: number,
  type: 'LDirectional' | 'RDirectional',
  length: number,
  y: number,
  color: string,
  h: number = NOTE_H,
): void {
  const lanes = directionalLanes(lane, type, length);
  if (lanes.length === 0) return;
  const minL = Math.min(...lanes);
  const maxL = Math.max(...lanes);
  const x0 = laneLeft(minL) + NOTE_PAD_X;
  const x1 = laneLeft(maxL) + LANE_W - NOTE_PAD_X;
  ctx.fillStyle = color;
  ctx.fillRect(x0, y - h / 2, Math.max(2, x1 - x0), h);
}

interface ChunkEntry {
  canvas: HTMLCanvasElement;
  cssH: number;
  topY: number;
}

interface NoteCacheBasis {
  notes: readonly ChartNote[];
  bpmEvents: readonly BpmTimelineEvent[];
  chartLengthSeconds: number;
  pxPerSecond: number;
  density: number;
  beatDisplay: number;
  hasSubBeat: boolean;
}

export interface MinimapBlitInput {
  geometry: ChartGeometry;
  notes: readonly ChartNote[];
  beatDisplay: number;
  layout: MinimapLayout;
  density: number;
}

export interface MinimapNoteChunkCache {
  /** 把当前视口内可见的音符分块合成到目标 2D 上下文（目标上下文应已设 CSS 像素变换）。 */
  blitVisible(ctx: CanvasRenderingContext2D, input: MinimapBlitInput): void;
  /** 立即释放全部分块位图并清空失效依据。 */
  reset(): void;
}

function defaultCanvasFactory(): HTMLCanvasElement {
  return document.createElement('canvas');
}

export function createMinimapNoteChunkCache(
  canvasFactory: () => HTMLCanvasElement = defaultCanvasFactory,
): MinimapNoteChunkCache {
  let basis: NoteCacheBasis | null = null;
  const chunks = new Map<number, ChunkEntry>();

  function shrinkCanvas(c: HTMLCanvasElement) {
    c.width = 1;
    c.height = 1;
  }

  function clearChunks() {
    for (const entry of chunks.values()) {
      shrinkCanvas(entry.canvas);
    }
    chunks.clear();
  }

  function ensureBasis(input: MinimapBlitInput): void {
    const { geometry, notes, beatDisplay, layout, density } = input;
    const nextHasSubBeat = basis && basis.notes === notes ? basis.hasSubBeat : hasNonZeroSubBeat(notes);
    if (
      basis &&
      basis.notes === notes &&
      basis.chartLengthSeconds === layout.chartLengthSeconds &&
      basis.pxPerSecond === layout.pxPerSecond &&
      Math.abs(basis.density - density) < 1e-6 &&
      (basis.beatDisplay === beatDisplay || (!basis.hasSubBeat && !nextHasSubBeat)) &&
      bpmEventsContentEqual(basis.bpmEvents, geometry.bpmEvents)
    ) {
      return;
    }
    clearChunks();
    basis = {
      notes,
      bpmEvents: geometry.bpmEvents,
      chartLengthSeconds: layout.chartLengthSeconds,
      pxPerSecond: layout.pxPerSecond,
      density,
      beatDisplay,
      hasSubBeat: nextHasSubBeat,
    };
  }

  function buildChunk(chunkId: number, input: MinimapBlitInput): ChunkEntry {
    const { geometry, notes, beatDisplay, layout, density } = input;
    const { chartHeight, chartLengthSeconds, pxPerSecond } = layout;
    const topY = chunkId * MINIMAP_CHUNK_HEIGHT;
    const cssH = Math.min(MINIMAP_CHUNK_HEIGHT, Math.max(1, Math.ceil(chartHeight - topY)));
    const canvas = canvasFactory();
    const bw = Math.max(1, Math.round(MINIMAP_WIDTH * density));
    const bh = Math.max(1, Math.round(cssH * density));
    canvas.width = bw;
    canvas.height = bh;

    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.setTransform(bw / MINIMAP_WIDTH, 0, 0, bh / cssH, 0, 0);
      drawLaneBackdrop(ctx, cssH);

      const vps = geometry.virtualPxPerSecond;
      const yLocalOfPos = (pos: number) =>
        posToChartBitmapY(pos, chartLengthSeconds, vps, pxPerSecond) - topY;
      const posOfBeat = (beat: number, subBeat?: number) =>
        geometry.timeline.positionOfBeat(trueBeat(beat, subBeat, beatDisplay));

      const secMax = chartLengthSeconds - (topY - CHUNK_QUERY_PAD_PX) / pxPerSecond;
      const secMin = chartLengthSeconds - (topY + cssH + CHUNK_QUERY_PAD_PX) / pxPerSecond;
      const posMin = Math.max(0, secMin * vps);
      const posMax = secMax * vps;
      const indexes = posMax >= posMin
        ? geometry.noteIndexesInPosRange(notes, beatDisplay, posMin, posMax, true)
        : [];

      const slideNodes: { lane: number; y: number; color: string }[] = [];
      const keyNotes: ChartNote[] = [];

      // 图层顺序与画布一致：滑条带 → 滑条可见结点 → 键型音符 → 起止线
      for (const idx of indexes) {
        const note = notes[idx];
        if (!note) continue;
        if (note.type === 'Slide' || note.type === 'Long') {
          const { conns } = displayConnections(note.connections);
          if (conns.length === 0) continue;
          const sp = slideUsesSpBand(note.connections);
          const pts: BandPoint[] = [];
          for (const cn of conns) {
            const pos = posOfBeat(cn.beat, cn.subBeat);
            pts.push({ x: laneCenterX(cn.lane), y: yLocalOfPos(pos) });
            if (!cn.hidden && pos >= 0) {
              const y = yLocalOfPos(pos);
              if (y >= -NODE_H && y <= cssH + NODE_H) {
                slideNodes.push({
                  lane: cn.lane,
                  y,
                  color: noteColorOf(cn.flick, cn.skill, MINIMAP_COLORS.slideNode),
                });
              }
            }
          }
          if (pts.length >= 2) {
            drawFoldedBand(
              ctx,
              pts,
              BAND_HALF_W,
              sp ? MINIMAP_COLORS.slideBandSp : MINIMAP_COLORS.slideBand,
              sp ? 0.62 : 0.55,
            );
          }
        } else if (note.type === 'Single' || note.type === 'LDirectional' || note.type === 'RDirectional') {
          keyNotes.push(note);
        }
      }

      const rectW = Math.max(2, LANE_W - NOTE_PAD_X * 2);
      for (const node of slideNodes) {
        ctx.fillStyle = node.color;
        ctx.fillRect(laneLeft(node.lane) + NOTE_PAD_X, node.y - NODE_H / 2, rectW, NODE_H);
      }

      for (const note of keyNotes) {
        if (note.type === 'Single') {
          const pos = posOfBeat(note.beat, note.subBeat);
          if (pos < 0) continue;
          const y = yLocalOfPos(pos);
          if (y < -NOTE_H || y > cssH + NOTE_H) continue;
          ctx.fillStyle = noteColorOf(note.flick, note.skill, MINIMAP_COLORS.single);
          ctx.fillRect(laneLeft(note.lane) + NOTE_PAD_X, y - NOTE_H / 2, rectW, NOTE_H);
        } else if (note.type === 'LDirectional' || note.type === 'RDirectional') {
          const pos = posOfBeat(note.beat, note.subBeat);
          if (pos < 0) continue;
          const y = yLocalOfPos(pos);
          if (y < -NOTE_H || y > cssH + NOTE_H) continue;
          const color = note.type === 'LDirectional' ? MINIMAP_COLORS.dirL : MINIMAP_COLORS.dirR;
          drawDirectionalBar(ctx, note.lane, note.type, note.length, y, color);
        }
      }

      // END 线（chartBitmapY = 0）与时间原点底线（chartBitmapY = chartHeight）
      if (topY <= 1 && topY + cssH >= 0) {
        ctx.fillStyle = MINIMAP_COLORS.endLine;
        ctx.fillRect(PAD_X, Math.max(0, -topY), INNER_W, 1);
      }
      const startLocalY = chartHeight - topY;
      if (startLocalY >= -1 && startLocalY <= cssH + 1) {
        ctx.fillStyle = MINIMAP_COLORS.startLine;
        ctx.fillRect(PAD_X, Math.min(cssH - 1, Math.max(0, startLocalY - 1)), INNER_W, 1);
      }
    }

    const entry: ChunkEntry = { canvas, cssH, topY };
    chunks.set(chunkId, entry);
    if (chunks.size > MAX_CHUNKS) {
      const oldestKey = chunks.keys().next().value;
      if (oldestKey !== undefined && oldestKey !== chunkId) {
        const evicted = chunks.get(oldestKey);
        if (evicted) shrinkCanvas(evicted.canvas);
        chunks.delete(oldestKey);
      }
    }
    return entry;
  }

  function blitVisible(ctx: CanvasRenderingContext2D, input: MinimapBlitInput): void {
    ensureBasis(input);
    const { layout } = input;
    // 纯深色铺满整条小地图；车道底纹只随谱面分块绘制，令贴底上方留空与 END 线边界一目了然（Q14）
    ctx.fillStyle = MINIMAP_COLORS.background;
    ctx.fillRect(0, 0, MINIMAP_WIDTH, layout.minimapHeight);
    if (!(layout.chartHeight > 0) || !(layout.minimapHeight > 0)) return;

    const visTop = Math.max(0, -layout.chartTopY);
    const visBot = Math.min(layout.chartHeight, layout.minimapHeight - layout.chartTopY);
    if (visBot <= visTop) return;

    const firstChunk = Math.max(0, Math.floor(visTop / MINIMAP_CHUNK_HEIGHT));
    const lastChunk = Math.max(firstChunk, Math.floor((visBot - 1e-6) / MINIMAP_CHUNK_HEIGHT));
    ctx.imageSmoothingEnabled = false;
    for (let id = firstChunk; id <= lastChunk; id++) {
      let entry = chunks.get(id);
      if (entry) {
        // LRU touch
        chunks.delete(id);
        chunks.set(id, entry);
      } else {
        entry = buildChunk(id, input);
      }
      const destY = layout.chartTopY + entry.topY;
      ctx.drawImage(entry.canvas, 0, destY, MINIMAP_WIDTH, entry.cssH);
    }
  }

  return {
    blitVisible,
    reset() {
      clearChunks();
      basis = null;
    },
  };
}

export interface MinimapSelectionInput {
  geometry: ChartGeometry;
  notes: readonly ChartNote[];
  selectedItems: readonly SelectionItem[];
  beatDisplay: number;
  layout: MinimapLayout;
}

/**
 * 独立选区高亮层：直接画在显示画布上，不触碰、不重绘音符分块缓存。
 * 仅绘制与当前小地图可视窗口相交的选中条目。
 */
export function drawMinimapSelection(
  ctx: CanvasRenderingContext2D,
  input: MinimapSelectionInput,
): void {
  const { geometry, notes, selectedItems, beatDisplay, layout } = input;
  if (selectedItems.length === 0 || !(layout.minimapHeight > 0)) return;

  const vps = geometry.virtualPxPerSecond;
  const minY = -6;
  const maxY = layout.minimapHeight + 6;
  const rectW = Math.max(2, LANE_W - NOTE_PAD_X * 2) + 2;
  const selH = NOTE_H + 2;

  const posOf = (beat: number, subBeat?: number) =>
    geometry.timeline.positionOfBeat(trueBeat(beat, subBeat, beatDisplay));
  const yOf = (pos: number) => posToMinimapY(pos, layout, vps);

  const drawNodeHighlight = (lane: number, y: number) => {
    if (y < minY || y > maxY) return;
    ctx.fillStyle = MINIMAP_COLORS.selectionFill;
    ctx.fillRect(laneLeft(lane) + NOTE_PAD_X - 1, y - selH / 2, rectW, selH);
    ctx.fillStyle = MINIMAP_COLORS.selectionStroke;
    ctx.fillRect(laneLeft(lane) + NOTE_PAD_X - 1, y - 0.75, rectW, 1.5);
  };

  const drawConnsBandHighlight = (conns: readonly ConnectionNote[]) => {
    if (conns.length < 2) return;
    let loY = Infinity;
    let hiY = -Infinity;
    const pts: BandPoint[] = [];
    for (const cn of conns) {
      const y = yOf(posOf(cn.beat, cn.subBeat));
      if (y < loY) loY = y;
      if (y > hiY) hiY = y;
      pts.push({ x: laneCenterX(cn.lane), y });
    }
    if (hiY < minY || loY > maxY) return;
    drawFoldedBand(ctx, pts, BAND_HALF_W + 0.8, MINIMAP_COLORS.selectionBand, 0.75);
  };

  for (const item of selectedItems) {
    const note = notes[item.noteIndex];
    if (!note) continue;

    if (item.kind === 'note') {
      if (note.type === 'Single') {
        const pos = posOf(note.beat, note.subBeat);
        if (pos < 0) continue;
        drawNodeHighlight(note.lane, yOf(pos));
      } else if (note.type === 'LDirectional' || note.type === 'RDirectional') {
        const pos = posOf(note.beat, note.subBeat);
        if (pos < 0) continue;
        const y = yOf(pos);
        if (y < minY || y > maxY) continue;
        drawDirectionalBar(ctx, note.lane, note.type, note.length, y, MINIMAP_COLORS.selectionStroke, selH);
      } else if (note.type === 'Slide' || note.type === 'Long') {
        const { conns } = displayConnections(note.connections);
        drawConnsBandHighlight(conns);
        for (const cn of conns) {
          if (cn.hidden) continue;
          const pos = posOf(cn.beat, cn.subBeat);
          if (pos < 0) continue;
          drawNodeHighlight(cn.lane, yOf(pos));
        }
      }
      continue;
    }

    if (note.type !== 'Slide' && note.type !== 'Long') continue;
    const slide = note as SlideNote;

    if (item.kind === 'slideNode') {
      const cn = slide.connections[item.connIndex];
      if (!cn || cn.hidden) continue;
      const pos = posOf(cn.beat, cn.subBeat);
      if (pos < 0) continue;
      drawNodeHighlight(cn.lane, yOf(pos));
    } else if (item.kind === 'slideRegion') {
      const indices = spanConnIndices(slide.connections, item.connIndex);
      if (indices.length >= 2) {
        const subConns = indices.map((i) => slide.connections[i]!).filter(Boolean);
        drawConnsBandHighlight(subConns);
      }
    }
  }
}
