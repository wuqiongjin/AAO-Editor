// 滑条连接带绘制原语（渲染域叶子模块）：
// 实绘（render.ts）与幽灵预览（toolPreview.ts）共用同一份带体几何 / 贴图 / SP 光栅化，
// 避免渲染编排层与工具预览层互相 import 成环。
import type { SlideNote } from '../chart/types';
import { LANE_WIDTH } from '../chart/geometry/ChartGeometry';
import { trueBeat } from '../chart/editing/ChartEndBounds';
import { projectedSlideSpans, slideUsesSpBand } from '../chart/editing/SlideSegments';
import type { Coords } from './coords';
import {
  bandPolygonAt, createSharedBandBuffer, rasterBandRuns, rasterBandRunsIntoBuffer,
  resetSharedBandBuffer, sharedBandDirtyRect, splitBandAtFolds,
  type BandPoint, type BandRasterClipCss, type SharedBandBuffer,
} from './slideBandGeometry';
import type { ActiveNoteIcons } from './skin/noteSkin';
import type { RenderCtx } from './types';
import CanvasSpriteIcon from '../ui/CanvasSpriteIcon';
import type { SpriteIconConfig } from '../ui/CanvasSpriteIcon';

/**
 * 连接带的**单车道横截面平行四边形**贴图画法。三处共用：单 region 段实绘（`renderSpanBands`）、
 * issue 65④ 段幽灵、滑条工具两击 live 预览（`renderSegmentBand`）——幽灵 = 实绘同形（ADR-0002 §4）。
 *
 * **横截面口径 = 车道横向**（`p.x ± half`，issue 09 验收反馈六轮，用户以"选中 hover 轮廓"为预期口径拍板）：
 * 与 hover 轮廓（`collectSelectionOutlines`）、命中区（`hitTest.findItemAt`）**同一套几何**，于是
 * 带体的端点封口 = 过结点中心的**水平线段**（宽 2·half = 30·s < 端点图标墨迹宽 36·s）→ 整条封口藏在
 * 端点图标底下，带子观感为"穿进图标里"。四/五轮的**垂直法线**口径把端点封口转成斜线，其纵向伸出量
 * half·cosθ 在 θ < 44° 时超过图标墨迹半高 10.8·s → 一头戳出菱形、另一头留出楔形背景缺口（用户图1的台阶）。
 *
 * **贴图映射 = 平行四边形剪切**（不是旋转）：贴图 X（横截面：左右两条亮绿描边 + 中间光泽剖面）→ 世界横向，
 * 恰好铺到平行四边形两条斜边上（亮边沿带子两侧，三轮质感定案不变）；贴图 Y（沿带方向；普通带"两端实
 * 中间虚"纵向渐变，SP 带沿长度恒定 = seamless）→ 世界段向。旋转映射会把亮边甩到斜边之外（带角缺色）故弃用；
 * 剪切把单位矩形精确铺成该平行四边形，连 clip 都不需要。
 * @param band 连接带材质（普通 `slideBand` / SP `slideBandSp`，ADR-0009 §5 整条传染，由调用方选择）
 * @param alpha 连接带不透明度（绝对赋值）；实绘传 `slideOpacity`，幽灵传 `幽灵透明度 × slideOpacity`
 *   （issue 283：显式传参，不再靠外层 `globalAlpha` 隐式继承）
 */
function drawBandQuad(
  ctx: CanvasRenderingContext2D,
  rc: RenderCtx,
  p1: { x: number; y: number },
  p2: { x: number; y: number },
  half: number,
  band: SpriteIconConfig,
  alpha?: number,
) {
  const dx = p2.x - p1.x, dy = p2.y - p1.y;
  const len = Math.hypot(dx, dy);
  // 退化零长（同位结点）与纯横向（同拍段）不画：横向口径下其平行四边形面积为 0，与命中区同判据
  // （hitTest 的 quad 同样退化 → 点不中）→ 所见 = 所点。
  if (len < 0.5 || Math.abs(dy) < 0.5) return;
  ctx.save();
  // issue 39 #2：长压线不透明度（slide 线条透明度，1 = 完全不透明）
  if (alpha !== undefined) ctx.globalAlpha = alpha;
  ctx.transform(1, 0, dx / len, dy / len, p1.x, p1.y);
  rc.spriteIcon.render(ctx, {
    ...band,
    canvasX: 0, canvasY: len / 2,
    canvasSize: len, canvasWidth: 2 * half, canvasHeight: len,
    scale: 1,
  });
  ctx.restore();
}

/** 两击预览入口（虚拟坐标 → 画布坐标）：成条后的实绘走 `renderSpanBands`，两者同一 `drawBandQuad` 画法 */
export function renderSegmentBand(
  ctx: CanvasRenderingContext2D,
  c: Coords,
  rc: RenderCtx,
  from: { lane: number; beat: number; subBeat?: number },
  to: { lane: number; beat: number; subBeat?: number },
  band: SpriteIconConfig,
  alpha?: number,
) {
  const p1 = c.virtualToCanvas(c.getNoteVirtualX(from.lane), c.getNoteVirtualY(from.beat, from.subBeat || 0));
  const p2 = c.virtualToCanvas(c.getNoteVirtualX(to.lane), c.getNoteVirtualY(to.beat, to.subBeat || 0));
  // issue 39 #1 补修：连接带宽度与结点图标同步 × noteSize，避免调大小后带与结点脱节
  const half = (LANE_WIDTH * rc.viewport.scale * (rc.display?.noteSize ?? 1)) / 2;
  drawBandQuad(ctx, rc, p1, p2, half, band, alpha);
}

/**
 * 按逻辑段渲染连接带（材质选择 = ADR-0009 §5 整条传染；几何口径 = 六轮统一的**车道横向截面**）。
 * - **单 region 段**（无 hidden，普通滑条）：`drawBandQuad` 剪切贴图，一段铺满，无拼接。
 * - **含 hidden 的段**（SP 段/画笔/导入）：`renderSpBandStrip` **扫描线光栅化**（八轮 #1）——
 *   横截面 α 是 `|x−cx(y)|/half` 的连续函数，逐设备像素写入离屏缓冲后 1:1 贴回；每像素至多一次
 *   写入（自叠在像素内合成）→ 数学上零接缝。此前"16 层半透明同心环带逐层 fill"的画法在任何
 *   相邻层边界必留一道暗发丝线（半透明两笔覆盖同一像素的固有亏缺），放大=黑条纹、常态=发虚。
 * 两类共用同一横截面口径 ⇒ ① 带体轮廓与 hover 轮廓 / 命中区逐顶点重合（所见 = 所点）；② 相邻逻辑段在
 * 共享可见结点上天然连续（两端都是过结点的水平封口，同宽同位）——五轮为消除"段间台阶"引入的
 * **跨段共享角平分线法线整套作废删除**，台阶的根源（各段独立法线）不复存在；③ 端点/中间结点的封口
 * 落在图标墨迹内 → 与端点的衔接由图标遮住。带体贴合采样折线（七轮定案：实绘/描边/命中**顶点同源**，
 * 不做渲染期平滑）。
 */
export function renderSpanBands(
  ctx: CanvasRenderingContext2D,
  c: Coords,
  rc: RenderCtx,
  connections: SlideNote['connections'],
  alpha?: number,
  previewBatch?: PreviewSpBatch | null,
) {
  const half = (LANE_WIDTH * rc.viewport.scale * (rc.display?.noteSize ?? 1)) / 2;
  // issue 106：画布按实机口径做**显示投影**（稳定排序 + 掐首尾 hidden，数据一字不动）——
  // 实绘 / 描边 / 命中三处共用它，非单调点序在画布上只表现为横向折线，永不画出回头弯。
  const proj = projectedSlideSpans(connections);
  const dconns = proj.conns;
  const spans = proj.regions;
  if (spans.length === 0) return;
  const band = slideUsesSpBand(connections) ? rc.noteIcons.slideBandSp : rc.noteIcons.slideBand;
  const drawPointRun = (pts: { x: number; y: number }[]) => {
    if (pts.length > 2) {
      if (rc.previewSlideBands) {
        drawPreviewSpBand(ctx, pts, half, band, alpha, previewBatch);
      } else {
        renderBandStrip(ctx, pts, half, band, alpha, rc.rasterizeBand);
      }
    } else if (pts.length === 2) {
      drawBandQuad(ctx, rc, pts[0]!, pts[1]!, half, band, alpha);
    }
  };
  const pointAt = (cn: SlideNote['connections'][number], pos: number) =>
    c.virtualToCanvas(c.getNoteVirtualX(cn.lane), rc.geometry.virtualYOfPos(pos, rc.viewport.scale));
  for (const sp of spans) {
    let runPts: { x: number; y: number }[] = [];
    const first = dconns[sp.start]!;
    let prevPos = rc.geometry.timeline.positionOfBeat(trueBeat(first.beat, first.subBeat, rc.beatDisplay));
    for (let i = sp.start; i < sp.end; i++) {
      const a = dconns[i]!;
      const b = dconns[i + 1]!;
      const nextPos = rc.geometry.timeline.positionOfBeat(trueBeat(b.beat, b.subBeat, rc.beatDisplay));
      // issue 63：两端均在时间原点之前（pos < 0）的子段不铺带；跨过原点的段照常铺
      if (prevPos < 0 && nextPos < 0) {
        if (runPts.length >= 2) drawPointRun(runPts);
        runPts = [];
      } else {
        if (runPts.length === 0) runPts.push(pointAt(a, prevPos));
        runPts.push(pointAt(b, nextPos));
      }
      prevPos = nextPos;
    }
    if (runPts.length >= 2) drawPointRun(runPts);
  }
}

/**
 * SP 带剖面（从带贴图横截面采样；src → 参数缓存）：center→edge 17 点不透明度 + 体色。
 * 剖面即贴图本来的设计（skin00：中心 0.38 → 亮缘 ~0.9 → 最外 1px 软边），由
 * `rasterBandRuns` 按连续插值逐像素复现（八轮 #1，环带分层画法作废），横截面口径见
 * `slideBandGeometry`；不再手工近似。
 */
interface BandStripStyle {
  color: string;
  /** 体色 RGB（光栅化写像素用，免每帧解析 color） */
  rgb: readonly [number, number, number];
  profile: number[];
}
const STRIP_STYLE_FRACS = Array.from({ length: 17 }, (_, i) => i / 16);
const STRIP_STYLE_CACHE = new Map<string, BandStripStyle>();
/** skin00/longNoteLine2 像素实测兜底（采样未就绪/失败时使用；其余皮肤采样后自动覆盖） */
const STRIP_STYLE_DEFAULT: BandStripStyle = {
  color: '#4be371',
  rgb: [0x4b, 0xe3, 0x71],
  profile: [0.38, 0.38, 0.39, 0.40, 0.41, 0.43, 0.45, 0.48, 0.52, 0.56, 0.61, 0.67, 0.74, 0.82, 0.89, 0.62, 0.25],
};

function bandStripStyle(band: SpriteIconConfig, createCanvas?: () => HTMLCanvasElement | null): BandStripStyle {
  const cached = STRIP_STYLE_CACHE.get(band.src);
  if (cached) return cached;
  const sample = (img: HTMLImageElement) => {
    if (!createCanvas && typeof document === 'undefined') return;
    try {
      const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
      if (!w || !h) return;
      const cv = createCanvas ? createCanvas() : document.createElement('canvas');
      if (!cv) return;
      cv.width = w; cv.height = h;
      const cx = cv.getContext('2d');
      if (!cx) return;
      cx.drawImage(img, 0, 0);
      const d = cx.getImageData(0, 0, w, h).data;
      const colAvg = (x: number) => {
        const xx = Math.max(0, Math.min(w - 1, x));
        let s = 0;
        for (let y = 0; y < h; y++) s += d[(y * w + xx) * 4 + 3];
        return s / h / 255;
      };
      const midX = w >> 1;
      const midRow = Math.floor(h / 2) * w;
      let r = d[(midRow + midX) * 4]!;
      let g = d[(midRow + midX) * 4 + 1]!;
      let b = d[(midRow + midX) * 4 + 2]!;
      if (colAvg(midX) < 0.01) { // 中心不透明（部分皮肤贴图如此）→ 体色取亮缘列
        const bright = midX + Math.round(0.875 * (w / 2 - 1));
        r = d[(midRow + bright) * 4]!; g = d[(midRow + bright) * 4 + 1]!; b = d[(midRow + bright) * 4 + 2]!;
      }
      const profile = STRIP_STYLE_FRACS.map((f) => {
        const off = Math.round(f * (w / 2 - 1));
        return (colAvg(midX - off) + colAvg(midX + off)) / 2;
      });
      STRIP_STYLE_CACHE.set(band.src, { color: `rgb(${r},${g},${b})`, rgb: [r, g, b], profile });
    } catch { /* 采样失败保持兜底/上次值 */ }
  };
  const preloaded = CanvasSpriteIcon.getCachedImage(band.src);
  if (preloaded && (preloaded.naturalWidth || preloaded.width) > 0) {
    sample(preloaded);
    return STRIP_STYLE_CACHE.get(band.src) ?? STRIP_STYLE_DEFAULT;
  }
  if (typeof Image === 'undefined') return STRIP_STYLE_DEFAULT; // 无 DOM（node 单测/SSR）→ 实测常量兜底剖面
  const img = new Image();
  img.src = band.src;
  if (img.complete && (img.naturalWidth || img.width) > 0) {
    sample(img);
    return STRIP_STYLE_CACHE.get(band.src) ?? STRIP_STYLE_DEFAULT;
  }
  img.decode?.().then(() => sample(img)).catch(() => undefined);
  return STRIP_STYLE_DEFAULT;
}

/**
 * 预采样当前音符皮肤的普通 / SP 连接带横截面剖面（issue 179）：
 * 在皮肤图集预加载完成时提前写入 `STRIP_STYLE_CACHE`，消除首次绘制含 hidden 滑条瓦片时
 * 在渲染热路径内同步新建 canvas + getImageData 回读 GPU 像素的突发卡顿。
 */
export function warmupBandStripStyles(
  icons: Pick<ActiveNoteIcons, 'slideBand' | 'slideBandSp'>,
  createCanvas?: () => HTMLCanvasElement | null,
): void {
  bandStripStyle(icons.slideBand, createCanvas);
  bandStripStyle(icons.slideBandSp, createCanvas);
}

/** 快拖兜底低分光栅倍率（0.5× CSS px，面积相对 dpr=1.25 缩小 6.25×，双线性放大后保留真实 17 点平滑渐变） */
const PREVIEW_SP_RASTER_SCALE = 0.5;

interface PreviewSpScratch {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  imgData: ImageData;
  buffer: SharedBandBuffer;
}

interface PreviewSpBatch {
  scratch: PreviewSpScratch;
  originXCss: number;
  originYCss: number;
  scale: number;
}

let previewSpScratch: PreviewSpScratch | null = null;

function ensurePreviewSpScratch(
  bw: number,
  bh: number,
  bxDev: number,
  byDev: number,
  scale: number,
): PreviewSpScratch | null {
  if (typeof document === 'undefined' || typeof ImageData !== 'function') return null;
  if (previewSpScratch && previewSpScratch.buffer.bw === bw && previewSpScratch.buffer.bh === bh) {
    resetSharedBandBuffer(previewSpScratch.buffer, bxDev, byDev, scale, scale);
    return previewSpScratch;
  }
  const canvas = previewSpScratch?.canvas ?? document.createElement('canvas');
  canvas.width = bw;
  canvas.height = bh;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const imgData = new ImageData(bw, bh);
  const buffer = createSharedBandBuffer(imgData.data, bw, bh, bxDev, byDev, scale, scale);
  previewSpScratch = { canvas, ctx, imgData, buffer };
  return previewSpScratch;
}

/**
 * issue 292（路 2）：为当前帧建立共享 50% 低分辨率 SP 兜底光栅缓冲。
 * 无 DOM / 无真实画布尺寸（Node 单测环境）时返回 null，调用方自动回退到单层平涂多边形。
 */
export function beginPreviewSpBatch(ctx: CanvasRenderingContext2D): PreviewSpBatch | null {
  if (typeof document === 'undefined' || typeof ImageData !== 'function' || typeof ctx.getTransform !== 'function') {
    return null;
  }
  const t = ctx.getTransform();
  if (!t || !t.a || !t.d) return null;
  const clip = canvasClipCss(ctx, t.a, t.d, t.e, t.f);
  if (!clip) return null;
  const scale = PREVIEW_SP_RASTER_SCALE;
  const bxDev = Math.floor(clip.minX * scale);
  const byDev = Math.floor(clip.minY * scale);
  const bw = Math.max(1, Math.ceil(clip.maxX * scale) - bxDev);
  const bh = Math.max(1, Math.ceil(clip.maxY * scale) - byDev);
  const scratch = ensurePreviewSpScratch(bw, bh, bxDev, byDev, scale);
  if (!scratch) return null;
  return { scratch, originXCss: bxDev / scale, originYCss: byDev / scale, scale };
}

export function flushPreviewSpBatch(ctx: CanvasRenderingContext2D, batch: PreviewSpBatch) {
  const { scratch, originXCss, originYCss, scale } = batch;
  const dirty = sharedBandDirtyRect(scratch.buffer, 1);
  if (!dirty) return;

  scratch.ctx.putImageData(scratch.imgData, 0, 0, dirty.x, dirty.y, dirty.w, dirty.h);
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'medium';
  ctx.drawImage(
    scratch.canvas,
    dirty.x, dirty.y, dirty.w, dirty.h,
    originXCss + dirty.x / scale, originYCss + dirty.y / scale, dirty.w / scale, dirty.h / scale,
  );
  ctx.restore();
}

function drawPreviewSpBand(
  ctx: CanvasRenderingContext2D,
  pts: readonly BandPoint[],
  half: number,
  band: SpriteIconConfig,
  alpha?: number,
  batch?: PreviewSpBatch | null,
) {
  const style = bandStripStyle(band);
  const baseAlpha = Math.max(0, Math.min(1, alpha ?? 1));
  if (baseAlpha <= 0 || half <= 0) return;

  const activeBatch = batch === undefined ? beginPreviewSpBatch(ctx) : batch;
  if (activeBatch) {
    rasterBandRunsIntoBuffer(activeBatch.scratch.buffer, splitBandAtFolds(pts), half, style.profile, style.rgb, baseAlpha);
    if (batch === undefined) flushPreviewSpBatch(ctx, activeBatch);
    return;
  }

  // 无 DOM / 无真实画布尺寸（单测环境）回退为简洁单层平涂多边形
  ctx.save();
  ctx.globalAlpha = baseAlpha * style.profile.reduce((sum, value) => sum + value, 0) / style.profile.length;
  ctx.fillStyle = style.color;
  for (const run of splitBandAtFolds(pts)) {
    const polygon = bandPolygonAt(run, half);
    ctx.beginPath();
    ctx.moveTo(polygon[0]![0], polygon[0]![1]);
    for (let i = 1; i < polygon.length; i++) ctx.lineTo(polygon[i]![0], polygon[i]![1]);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

/** 当前画布在 CSS 空间的可见矩形（逆变换；无位图尺寸则不裁，走整条 bbox）。issue 138 */
function canvasClipCss(
  ctx: CanvasRenderingContext2D,
  sx: number,
  sy: number,
  tx: number,
  ty: number,
): BandRasterClipCss | undefined {
  const cv = ctx.canvas;
  if (!cv || !cv.width || !cv.height) return undefined;
  return {
    minX: (0 - tx) / sx,
    maxX: (cv.width - tx) / sx,
    minY: (0 - ty) / sy,
    maxY: (cv.height - ty) / sy,
  };
}

/**
 * 带体光栅化（材质 = 采样截面：中心暗、亮缘、软边；回折切分后逐行合成 = 自叠更亮）。
 *
 * **导出**（issue 185）：片段缩略图复用同一份材质 —— 自己用实心多边形画会变成一块死绿、
 * 且普通带与 SP 带长得一模一样（用户 2026-10-31 验收指出）。材质由 `band` 决定：
 * 传 `slideBandSp` 就是 SP 的剖面。返回是否画出（无 DOM / 无变换时 false，调用方可退多边形）。
 *
 * SP 段条带 = **扫描线光栅 + 离屏 1:1 贴回**（`rasterBandRuns`，issue 09 验收反馈八轮 #1）。
 * 七轮及以前 = 16 层半透明同心环带逐层 `fill()`：相邻层共享边界被两侧各覆盖约一半，
 * `1−(1−½a₁)(1−½a₂)` 低于任一侧目标 α → 每条边界一道暗发丝线（默认带宽下缝距 ~0.8 CSS px
 * 整体混叠 = "发虚"；曲率拉伸到 1px 级 = 放大可见的"黑色条纹"）。半透明多笔叠涂数学上
 * 无法两全（重叠=亮缝、相接=暗缝），故改为**每像素至多一笔**：横截面 α 作为 `|x−cx(y)|/half`
 * 的连续插值函数逐设备像素写入离屏缓冲（自叠臂在像素内 screen 合成 = 保持七轮"叠亮"口径），
 * 再按当前变换缩放 1:1 贴回（不重采样）。几何不变量（车道横向 ±half、端点水平封口、回折切分、
 * 顶点同源不细分）全部由纯函数 `rasterBandRuns` 承载并锁测。
 * 亮度口径与七轮逐层 `globalAlpha=a` 一致：**不吃调用方 globalAlpha**，α 由显式 `alpha` 参数
 * 决定并逐像素乘进缓冲（issue 283：幽灵态统一传 `幽灵透明度 × slideOpacity`，不再以 100% 实绘
 * 亮度绘制；slideOpacity 语义由此在 SP 带体上生效）。
 * node 环境（单测/SSR）无 DOM/变换 → 静默跳过；离屏画布模块级复用，尺寸只增不减。
 */
export function renderBandStrip(
  ctx: CanvasRenderingContext2D,
  pts: { x: number; y: number }[],
  half: number,
  band: SpriteIconConfig,
  alpha?: number,
  rasterize: NonNullable<RenderCtx['rasterizeBand']> = rasterBandRuns,
): boolean {
  if (typeof document === "undefined" || typeof ctx.getTransform !== "function") return false;
  const st = bandStripStyle(band);
  const t = ctx.getTransform();
  const sx = t.a, sy = t.d;
  if (!sx || !sy) return false;
  // 回折（导入谱拍位倒退）切成 y 单调 run：逐行光栅天然处理自叠（同像素两臂 screen 合成 = 叠亮）
  const runs = splitBandAtFolds(pts);
  const clipCss = canvasClipCss(ctx, sx, sy, t.e, t.f);
  const raster = rasterize({ runs, half, profile: st.profile, rgb: st.rgb, sx, sy, baseAlpha: alpha ?? 1, clipCss });
  if (!raster) return false;
  const off = ensureRasterScratch(raster.bw, raster.bh);
  const octx = off.getContext("2d");
  if (!octx) return false;
  const clamped = raster.data;
  const img = typeof ImageData === "function" &&
    clamped.buffer instanceof ArrayBuffer &&
    clamped.byteOffset === 0 &&
    clamped.byteLength === raster.bw * raster.bh * 4
    ? new ImageData(clamped as Uint8ClampedArray<ArrayBuffer>, raster.bw, raster.bh)
    : (() => { const d = octx.createImageData(raster.bw, raster.bh); d.data.set(clamped); return d; })();
  octx.putImageData(img, 0, 0);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0); // 贴回按设备像素 1:1，横截面已在正确分辨率烘焙
  ctx.globalAlpha = 1;
  ctx.drawImage(off, 0, 0, raster.bw, raster.bh, raster.bxDev, raster.byDev, raster.bw, raster.bh);
  ctx.restore();
  return true;
}

let rasterScratch: HTMLCanvasElement | null = null;
function ensureRasterScratch(w: number, h: number): HTMLCanvasElement {
  if (!rasterScratch) rasterScratch = document.createElement("canvas");
  if (rasterScratch.width < w) rasterScratch.width = w;
  if (rasterScratch.height < h) rasterScratch.height = h;
  return rasterScratch;
}
