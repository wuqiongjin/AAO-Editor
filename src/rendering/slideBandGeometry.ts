/**
 * 滑条连接带的**横截面口径 = 唯一定义处**（issue 09 验收反馈六轮）。
 *
 * 口径：**车道横向** —— 中心线各点整体横移 ±half（half = `LANE_WIDTH × viewport.scale × noteSize / 2`），
 * 首尾用**过结点中心的水平线段**封口。带子因此是"沿拍位扫过的一格车道"，与 Bestdori / Sonolus 的
 * 连接带画法同构。
 *
 * 为什么必须集中一处：本模块的三个消费者——
 *   1. 带体实绘（`render.ts` 的 `drawBandQuad` / `renderSpBandStrip`，含幽灵与 live 预览），
 *   2. 选中 / hover 描边（`render.ts` 的 `collectSelectionOutlines` 的 `quad`），
 *   3. 命中判定（`hitTest.ts` 的 `slideRegion` 平行四边形），
 * —— 只要口径不同就会分别漂移：四轮/五轮把 ① 改成**垂直法线**（保持法向等宽），② ③ 仍是横向，
 * 于是"点得中、亮对圈，但带子本身错位"；更直接的是端点衔接——斜封口纵向伸出 `half·cosθ`，
 * 平缓带超过端点图标墨迹半高（10.8·s）→ 绿色一头戳出图标、另一头留楔形背景缺口（用户图1）。
 * 与 `noteMetrics.ts` 同一教训：**渲染与命中/描边共用的尺寸口径必须下沉到叶子模块**。
 *
 * 不变量（`tests/unit/rendering/render/SlideBandGeometry.test.ts` 锁测）：
 * - 封口过结点中心且水平，宽 = 2·half < 端点图标墨迹宽（`SLIDE_ICON_SIZE`）→ 封口被图标盖住；
 * - 相邻逻辑段在共享结点上产生**同一条**封口线段 → 跨段天然连续，无需角平分线法线；
 * - 纯横向段（同拍，Δy = 0）面积退化为 0 → 实绘不画、命中不中（所见 = 所点）；
 * - 带体形状 = 采样折线**原样**（实绘不做渲染期平滑 → 与 ② ③ 逐顶点重合，验收反馈 #2）。
 *
 * 另有 `splitBandAtFolds`：中心线**拍位回折**（画笔中途折返 / 导入谱合法点序）时把折线切成
 * dy 单调的 run，供条带逐 run 填充——单条自叠路径在"外环+反向内孔"下环绕数相消会出黑线洞
 * （验收反馈 #1）。
 */

/** 画布坐标点（px） */
export interface BandPoint {
  x: number;
  y: number;
}

/**
 * 中心线两侧的轨道（左轨 = x − half，右轨 = x + half，逐点同 y）。
 * 入参是段的中心线采样点（**含两端可见结点**，段内为 hidden 采样点或其渲染期细分点）。
 */
export function bandRails(pts: readonly BandPoint[], half: number): { left: BandPoint[]; right: BandPoint[] } {
  return {
    left: pts.map((p) => ({ x: p.x - half, y: p.y })),
    right: pts.map((p) => ({ x: p.x + half, y: p.y })),
  };
}

/** 闭合多边形（左轨正序 → 右轨逆序）。带体填充、描边、命中都从它派生，顶点序由各侧自行决定。 */
export function bandPolygon(pts: readonly BandPoint[], half: number): BandPoint[] {
  const { left, right } = bandRails(pts, half);
  return [...left, ...right.reverse()];
}

/**
 * 描边 / 命中用的**顶点序**：`[左₀, 右₀, 右₁, 左₁, …]`——两端封口边各由 0/1 与末两点相邻给出，
 * 保持 issue 56/77 定案以来的顶点顺序（既有锁测按"上下边水平"断言，勿随意轮换）。
 */
export function bandPolygonAt(pts: readonly BandPoint[], half: number): [number, number][] {
  if (pts.length === 2) {
    const { left, right } = bandRails(pts, half);
    return [[left[0]!.x, left[0]!.y], [right[0]!.x, right[0]!.y], [right[1]!.x, right[1]!.y], [left[1]!.x, left[1]!.y]];
  }
  return bandPolygon(pts, half).map((p) => [p.x, p.y]);
}

/**
 * 回折切分（issue 09 验收反馈七轮-#1）：导入谱的连接点拍位可**倒退**（bestdori 合法），带体在回折处
 * **自叠**。分层环带（外环实心 + 内环反向挖孔）在自叠区会让一臂的外环与另一臂的内孔环绕数相消
 * → 非零填充判定成洞 → 一条黑线穿过带身。修法 = 按"行进方向反转点"（dy 变号）把中心线切成若干
 * **单调折线段**，每段各自跑环带（段内不自叠，抵消不可能发生）；相邻段共享反转点 → 无缝；
 * 两臂真正重叠处改由**跨段 source-over 合成** = 重叠更亮（与 bestori/物理叠加一致，用户已接受"叠亮"）。
 * 无回折（正常笔画/烘焙段）→ 原样一段返回，渲染路径与改动前逐像素一致。
 */
export function splitBandAtFolds(pts: readonly BandPoint[]): BandPoint[][] {
  const n = pts.length;
  if (n < 3) return [pts.slice()];
  const sign = (v: number) => (v > 1e-9 ? 1 : v < -1e-9 ? -1 : 0);
  const runs: BandPoint[][] = [];
  let start = 0;
  // 当前 run 的行进方向：**只记非零 dy 的符号**。横跳段（Δy = 0，如倒流区同拍换轨）对方向透明——
  // 否则"横跳之后再反向"会被判成没变方向，run 里就会塞进多条同高的平行臂，而 `bandRunAtY`
  // 每行只取第一条命中的臂 → 其余臂被静默丢弃（issue 116）。
  let dir = 0;
  for (let i = 1; i < n; i++) {
    const s = sign(pts[i]!.y - pts[i - 1]!.y);
    if (s === 0) continue;
    if (dir === 0) dir = s;
    else if (s !== dir) {
      runs.push(pts.slice(start, i)); // 折返点 pts[i-1] 由下一 run 共享 → 无缝
      start = i - 1;
      dir = s;
    }
  }
  if (runs.length === 0) return [pts.slice()];
  runs.push(pts.slice(start));
  return runs;
}

// ───────────────────────── 扫描线光栅化（issue 09 验收反馈八轮 #1） ─────────────────────────
//
// 七轮前的环带分层画法 = 16 条半透明同心环带逐层 `fill()`——相邻层共享边界的像素被两侧各覆盖
// 约一半，source-over 合成 `1−(1−½a₁)(1−½a₂)` **低于任一侧目标 alpha** → 每条环带边界必留一道
// 暗发丝线；直线带亚像素间隔整体混叠 = "发虚"，曲率处缝距拉伸到 1px 级 = 逐条可见的"黑色条纹"
// （dpr4 实测：直线带内部亮脊旁暗约 30/255，弯曲带沿长度出现成排暗谷）。加层只会加缝。
//
// 本画法把横截面当**连续函数**按设备像素行扫描直接写出：每行中心 `cx(y)`（折线线性插值，
// 与路径画法的公共顶点逐点一致），像素 α = `sampleProfileAt(|x−cx|/half)` × 1px 边缘覆盖 × 基 α；
// 每像素至多一次写入（自叠多臂在**像素内**做 screen 合成 `1−(1−a₁)(1−a₂)`，等价 source-over
// 叠亮口径、七轮定案不变）→ 数学上不存在"两笔覆盖一个像素"→ 零暗缝，任意曲率/斜率都连续。
// 产物是纯 RGBA 缓冲（无 DOM 依赖，可单测），render.ts 只负责贴到主画布/瓦片。

/** 归一化横截面 α 采样：`profile` 为等距 frac 0..1（中心→边缘）上的 α 序列，线性插值。 */
export function sampleProfileAt(profile: readonly number[], absF: number): number {
  const n = profile.length - 1;
  if (n <= 0) return profile[0] ?? 0;
  const f = Math.min(Math.abs(absF), 1);
  const x = f * n;
  const i = Math.min(Math.floor(x), n - 1);
  const t = x - i;
  return profile[i]! * (1 - t) + profile[i + 1]! * t;
}

/**
 * y 单调 run 在画布行 `yCss` 上的中心线 x；行不在 run 的 [首末 y 区间) 内 → null。
 * 行归属口径 = `[lo, hi)`（半开）：相邻 run 共享的回折点行只归后一个 run 一次，
 * 带体两端终点行不计（该半行本就落在端点图标墨迹下）。
 */
export function bandRunAtY(run: readonly BandPoint[], yCss: number): number | null {
  for (let i = 0; i + 1 < run.length; i++) {
    const a = run[i]!, b = run[i + 1]!;
    if (a.y === b.y) continue; // 同拍点对行无贡献（面积 0，与 drawBandQuad 同判据）
    const lo = Math.min(a.y, b.y), hi = Math.max(a.y, b.y);
    if (yCss >= lo && yCss < hi) {
      const t = (yCss - a.y) / (b.y - a.y);
      return a.x + (b.x - a.x) * t;
    }
  }
  return null;
}

/** 扫描线裁剪窗（CSS 画布坐标）。与瓦片/主画布可见矩形对齐；省略 = 整条带 bbox（单测画质路径）。 */
export interface BandRasterClipCss {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface BandRasterInput {
  /** `splitBandAtFolds` 的产物（每条 y 单调） */
  runs: readonly (readonly BandPoint[])[];
  /** 带半宽（CSS px，车道横向口径） */
  half: number;
  /** 中心→边缘等距 α 剖面（`bandStripStyle` 的 profile） */
  profile: readonly number[];
  /** 体色 RGB（0..255，非预乘） */
  rgb: readonly [number, number, number];
  /** 设备像素 / CSS 像素（来自主上下文的变换，保证 1:1 无重采样） */
  sx: number;
  sy: number;
  /** 基 α（slideOpacity）；幽灵亮度口径由调用方处理 */
  baseAlpha: number;
  /** issue 138：只光栅与该窗相交的行/臂；倒流长条不得按整条 bbox 分配位图 */
  clipCss?: BandRasterClipCss;
}

export interface BandRaster {
  /** 位图左上角（设备像素，主画布当前变换空间） */
  bxDev: number;
  byDev: number;
  bw: number;
  bh: number;
  /** RGBA（非预乘）缓冲，bw·bh·4 */
  data: Uint8ClampedArray;
}

/**
 * issue 292（路 2）：全帧共享离屏光栅缓冲。
 * 快拖冷区兜底时，将当前帧所有可见 SP 带体按低分辨率（50% CSS px）直接光栅进同一张复用的
 * RGBA 缓冲，最后整帧仅执行 1 次 putImageData + 1 次平滑 drawImage，同时保留真正的 17 点连续剖面。
 */
export interface SharedBandBuffer {
  /** 缓冲左上角在画布变换（CSS × scale）空间的整数像素偏移 */
  bxDev: number;
  byDev: number;
  bw: number;
  bh: number;
  sx: number;
  sy: number;
  data: Uint8ClampedArray;
  u32: Uint32Array | null;
  dirtyMinX: number;
  dirtyMaxX: number;
  dirtyMinY: number;
  dirtyMaxY: number;
  /** 复用 LUT（同皮肤同透明度下整帧仅构建一次，免每条带体重复分配） */
  alphaByteLut: Uint8Array;
  rgbaLut: Uint32Array | null;
  lutProfile: readonly number[] | null;
  lutRgbKey: number;
  lutBaseAlpha: number;
}

const PROFILE_LUT_MAX = 256;
const PROFILE_LUT_CACHE = new WeakMap<readonly number[], Float32Array>();
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

function getProfileLut(profile: readonly number[]): Float32Array {
  let lut = PROFILE_LUT_CACHE.get(profile);
  if (lut) return lut;
  lut = new Float32Array(PROFILE_LUT_MAX + 1);
  for (let k = 0; k <= PROFILE_LUT_MAX; k++) {
    lut[k] = sampleProfileAt(profile, k / PROFILE_LUT_MAX);
  }
  PROFILE_LUT_CACHE.set(profile, lut);
  return lut;
}

function fillAlphaLuts(
  baseLut: Float32Array,
  rgbBase: number,
  baseAlpha: number,
  alphaByteLut: Uint8Array,
  rgbaLut: Uint32Array | null,
): void {
  for (let k = 0; k <= PROFILE_LUT_MAX; k++) {
    const raw = baseLut[k]! * baseAlpha;
    const clamped = raw <= 0 ? 0 : (raw >= 1 ? 1 : raw);
    const aByte = (clamped * 255 + 0.5) | 0;
    alphaByteLut[k] = aByte;
    if (rgbaLut) rgbaLut[k] = aByte === 0 ? 0 : (rgbBase | (aByte << 24)) >>> 0;
  }
}

/** 创建可复用的共享低分光栅缓冲，封装端序 u32 视图与脏矩形哨兵。 */
export function createSharedBandBuffer(
  data: Uint8ClampedArray,
  bw: number,
  bh: number,
  bxDev: number,
  byDev: number,
  sx: number,
  sy: number,
): SharedBandBuffer {
  const u32 = IS_LITTLE_ENDIAN ? new Uint32Array(data.buffer, data.byteOffset, bw * bh) : null;
  return {
    bxDev, byDev, bw, bh, sx, sy, data, u32,
    dirtyMinX: bw, dirtyMaxX: 0, dirtyMinY: bh, dirtyMaxY: 0,
    alphaByteLut: new Uint8Array(PROFILE_LUT_MAX + 1),
    rgbaLut: u32 ? new Uint32Array(PROFILE_LUT_MAX + 1) : null,
    lutProfile: null, lutRgbKey: -1, lutBaseAlpha: -1,
  };
}

/** 重置共享缓冲像素与坐标系（零新数组分配）。 */
export function resetSharedBandBuffer(
  buf: SharedBandBuffer,
  bxDev: number,
  byDev: number,
  sx: number,
  sy: number,
): void {
  if (buf.u32) buf.u32.fill(0);
  else buf.data.fill(0);
  buf.bxDev = bxDev;
  buf.byDev = byDev;
  buf.sx = sx;
  buf.sy = sy;
  buf.dirtyMinX = buf.bw;
  buf.dirtyMaxX = 0;
  buf.dirtyMinY = buf.bh;
  buf.dirtyMaxY = 0;
}

/** 返回含 1px 透明外扩（供双线性滤波采样）的脏矩形；未写入任何像素时返回 null。 */
export function sharedBandDirtyRect(buf: SharedBandBuffer, padPx = 1): { x: number; y: number; w: number; h: number } | null {
  if (buf.dirtyMaxX <= buf.dirtyMinX || buf.dirtyMaxY <= buf.dirtyMinY) return null;
  const x = Math.max(0, buf.dirtyMinX - padPx);
  const y = Math.max(0, buf.dirtyMinY - padPx);
  const w = Math.min(buf.bw, buf.dirtyMaxX + padPx) - x;
  const h = Math.min(buf.bh, buf.dirtyMaxY + padPx) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}

interface RowRasterParams {
  data: Uint8ClampedArray;
  u32: Uint32Array | null;
  bw: number;
  bxDev: number;
  sx: number;
  halfDev: number;
  lutScale: number;
  baseLut: Float32Array;
  alphaByteLut: Uint8Array;
  rgbaLut: Uint32Array | null;
  rC: number;
  gC: number;
  bC: number;
  rgbBase: number;
  baseAlpha: number;
}

/** 单行扫描线像素写入核（供 `rasterBandRunsSteps` 与 `rasterBandRunsIntoBuffer` 共享，消除重复）。 */
function rasterBandRow(
  p: RowRasterParams,
  j: number,
  cx: number,
  dirty?: SharedBandBuffer,
): void {
  const cxDev = cx * p.sx - p.bxDev;
  const leftDev = cxDev - p.halfDev;
  const rightDev = cxDev + p.halfDev;
  const i0 = Math.max(0, Math.floor(leftDev));
  const i1 = Math.min(p.bw - 1, Math.ceil(rightDev));
  if (i0 > i1) return;

  if (dirty) {
    if (i0 < dirty.dirtyMinX) dirty.dirtyMinX = i0;
    if (i1 + 1 > dirty.dirtyMaxX) dirty.dirtyMaxX = i1 + 1;
    if (j < dirty.dirtyMinY) dirty.dirtyMinY = j;
    if (j + 1 > dirty.dirtyMaxY) dirty.dirtyMaxY = j + 1;
  }

  const { data, u32, bw, halfDev, lutScale, baseLut, alphaByteLut, rgbaLut, rC, gC, bC, rgbBase, baseAlpha } = p;
  const writeEdgePixel = (byteOff: number, ic: number) => {
    const dl = ic - leftDev;
    if (dl <= 0) return;
    const dr = rightDev - ic;
    if (dr <= 0) return;
    const cov = dl < dr ? (dl < 1 ? dl : 1) : (dr < 1 ? dr : 1);
    let dist = ic - cxDev;
    if (dist < 0) dist = -dist;
    const idx = dist >= halfDev ? PROFILE_LUT_MAX : ((dist * lutScale + 0.5) | 0);
    let a = baseLut[idx]! * cov * baseAlpha;
    if (a <= 0) return;
    if (a > 1) a = 1;
    const prevA = data[byteOff + 3]!;
    data[byteOff] = rC;
    data[byteOff + 1] = gC;
    data[byteOff + 2] = bC;
    data[byteOff + 3] = prevA === 0
      ? ((a * 255 + 0.5) | 0)
      : (prevA + (((255 - prevA) * a + 0.5) | 0));
  };

  const rowPixel = j * bw;
  if (u32 && rgbaLut) {
    const iInner0 = Math.max(i0, Math.ceil(leftDev + 0.5));
    const iInner1 = Math.min(i1, Math.floor(rightDev - 1.5));
    if (iInner0 <= iInner1) {
      for (let i = i0; i < iInner0; i++) writeEdgePixel((rowPixel + i) * 4, i + 0.5);
      // 内侧全覆盖区间（cov === 1）：32-bit 整像素查表写入，单臂零合成算术
      let px = rowPixel + iInner0;
      for (let i = iInner0; i <= iInner1; i++, px++) {
        let dist = i + 0.5 - cxDev;
        if (dist < 0) dist = -dist;
        const idx = dist >= halfDev ? PROFILE_LUT_MAX : ((dist * lutScale + 0.5) | 0);
        const packed = rgbaLut[idx]!;
        if (packed === 0) continue;
        const prev = u32[px]!;
        if (prev === 0) {
          u32[px] = packed;
        } else {
          const prevA = prev >>> 24;
          const aByte = alphaByteLut[idx]!;
          const nextA = prevA + ((((255 - prevA) * aByte + 127) / 255) | 0);
          u32[px] = (rgbBase | (nextA << 24)) >>> 0;
        }
      }
      for (let i = iInner1 + 1; i <= i1; i++) writeEdgePixel((rowPixel + i) * 4, i + 0.5);
      return;
    }
  }
  for (let i = i0; i <= i1; i++) writeEdgePixel((rowPixel + i) * 4, i + 0.5);
}

/** 单调游标求 `yCss` 处中心 x（O(H+N) 推进，非单调回退 `bandRunAtY`）。 */
function advanceRunCursor(
  run: readonly BandPoint[],
  monoDir: 1 | -1 | 0,
  lastSeg: number,
  cursor: { seg: number },
  yCss: number,
): number | null {
  if (monoDir === 1) {
    let seg = cursor.seg;
    while (seg <= lastSeg) {
      const a = run[seg]!, b = run[seg + 1]!;
      if (a.y !== b.y && yCss < b.y) break;
      seg++;
    }
    cursor.seg = seg;
    if (seg <= lastSeg) {
      const a = run[seg]!, b = run[seg + 1]!;
      if (yCss >= a.y) return a.x + (b.x - a.x) * ((yCss - a.y) / (b.y - a.y));
    }
    return null;
  }
  if (monoDir === -1) {
    let seg = cursor.seg;
    while (seg >= 0) {
      const a = run[seg]!, b = run[seg + 1]!;
      if (a.y !== b.y && yCss < a.y) break;
      seg--;
    }
    cursor.seg = seg;
    if (seg >= 0) {
      const a = run[seg]!, b = run[seg + 1]!;
      if (yCss >= b.y) return a.x + (b.x - a.x) * ((yCss - a.y) / (b.y - a.y));
    }
    return null;
  }
  return bandRunAtY(run, yCss);
}

/**
 * 扫描线光栅化整个带体（多 run 自叠区在像素内 screen 合成 = 叠亮）。
 * 空输入 / 非法缩放 / 与 clip 不相交 → null（调用方不画）。
 * issue 138：clipCss 把位图裁到可见窗；每个 run 只扫自己的 y 区间。
 */
export function rasterBandRuns(input: BandRasterInput): BandRaster | null {
  const job = rasterBandRunsSteps(input);
  for (;;) {
    const step = job.next();
    if (step.done) return step.value;
  }
}

/** 同一像素算法的分步入口：每 8 行交还控制权，调用者决定何时让出主线程。 */
export function* rasterBandRunsSteps(input: BandRasterInput): Generator<void, BandRaster | null> {
  const { runs, half, profile, rgb, sx, sy, baseAlpha, clipCss } = input;
  if (runs.length === 0 || sx <= 0 || sy <= 0 || half <= 0 || baseAlpha <= 0) return null;
  const padCss = 2; // 边缘 1px AA 余量
  const clipMinY = clipCss ? clipCss.minY - padCss : -Infinity;
  const clipMaxY = clipCss ? clipCss.maxY + padCss : Infinity;

  // issue 292（方向 C）：按 clipCss 垂直窗口裁剪每个 run 的实际可见子段，收紧水平/垂直 bbox
  // （避免跨多瓦片的长斜 SP 带按整条全局 X 跨度分配数 MB 空白像素），并记录单调方向供 O(H+N) 双指针扫描。
  interface ActiveRun {
    run: readonly BandPoint[];
    minY: number;
    maxY: number;
    monoDir: 1 | -1 | 0;
  }

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const activeRuns: ActiveRun[] = [];

  for (const run of runs) {
    const len = run.length;
    if (len < 2) continue;
    let rMinY = Infinity, rMaxY = -Infinity;
    let nonDec = true, nonInc = true;
    for (let i = 0; i + 1 < len; i++) {
      const a = run[i]!, b = run[i + 1]!;
      const dy = b.y - a.y;
      if (dy < 0) nonDec = false;
      else if (dy > 0) nonInc = false;
      if (dy === 0) continue;
      const segLo = a.y < b.y ? a.y : b.y;
      const segHi = a.y < b.y ? b.y : a.y;
      if (segHi <= clipMinY || segLo >= clipMaxY) continue;
      const cy0 = segLo > clipMinY ? segLo : clipMinY;
      const cy1 = segHi < clipMaxY ? segHi : clipMaxY;
      const x0 = cy0 === a.y ? a.x : (cy0 === b.y ? b.x : a.x + (b.x - a.x) * ((cy0 - a.y) / dy));
      const x1 = cy1 === a.y ? a.x : (cy1 === b.y ? b.x : a.x + (b.x - a.x) * ((cy1 - a.y) / dy));
      if (x0 < minX) minX = x0;
      if (x0 > maxX) maxX = x0;
      if (x1 < minX) minX = x1;
      if (x1 > maxX) maxX = x1;
      if (cy0 < minY) minY = cy0;
      if (cy1 > maxY) maxY = cy1;
      if (cy0 < rMinY) rMinY = cy0;
      if (cy1 > rMaxY) rMaxY = cy1;
    }
    if (rMinY <= rMaxY) {
      activeRuns.push({ run, minY: rMinY, maxY: rMaxY, monoDir: nonDec ? 1 : (nonInc ? -1 : 0) });
    }
  }

  if (activeRuns.length === 0 || !Number.isFinite(minX)) return null;
  let boxMinX = minX - half - padCss;
  let boxMaxX = maxX + half + padCss;
  let boxMinY = minY - padCss;
  let boxMaxY = maxY + padCss;
  if (clipCss) {
    boxMinX = Math.max(boxMinX, clipCss.minX - padCss);
    boxMaxX = Math.min(boxMaxX, clipCss.maxX + padCss);
    boxMinY = Math.max(boxMinY, clipCss.minY - padCss);
    boxMaxY = Math.min(boxMaxY, clipCss.maxY + padCss);
    if (boxMaxX <= boxMinX || boxMaxY <= boxMinY) return null;
  }
  const bxDev = Math.floor(boxMinX * sx);
  const byDev = Math.floor(boxMinY * sy);
  const bw = Math.max(1, Math.ceil(boxMaxX * sx) - bxDev);
  const bh = Math.max(1, Math.ceil(boxMaxY * sy) - byDev);
  if (bw * bh === 0) return null;

  const data = new Uint8ClampedArray(bw * bh * 4);
  const u32 = IS_LITTLE_ENDIAN ? new Uint32Array(data.buffer) : null;
  const [rC, gC, bC] = rgb;
  const rgbBase = (rC & 255) | ((gC & 255) << 8) | ((bC & 255) << 16);
  const baseLut = getProfileLut(profile);
  const alphaByteLut = new Uint8Array(PROFILE_LUT_MAX + 1);
  const rgbaLut = u32 ? new Uint32Array(PROFILE_LUT_MAX + 1) : null;
  fillAlphaLuts(baseLut, rgbBase, baseAlpha, alphaByteLut, rgbaLut);

  const halfDev = half * sx;
  const rowParams: RowRasterParams = {
    data, u32, bw, bxDev, sx, halfDev, lutScale: PROFILE_LUT_MAX / halfDev,
    baseLut, alphaByteLut, rgbaLut, rC, gC, bC, rgbBase, baseAlpha,
  };
  const invSy = 1 / sy;
  const yLoCss = byDev * invSy;
  const yHiCss = (byDev + bh) * invSy;
  const cursor = { seg: 0 };

  for (const active of activeRuns) {
    if (active.maxY < yLoCss || active.minY > yHiCss) continue;
    const { run, monoDir } = active;
    const lastSeg = run.length - 2;
    const j0 = Math.max(0, Math.floor(active.minY * sy - byDev));
    const j1 = Math.min(bh, Math.ceil(active.maxY * sy - byDev));
    cursor.seg = monoDir === -1 ? lastSeg : 0;

    for (let j = j0; j < j1; j++) {
      const cx = advanceRunCursor(run, monoDir, lastSeg, cursor, (byDev + j + 0.5) * invSy);
      if (cx !== null) rasterBandRow(rowParams, j, cx);
      if ((j & 7) === 7) yield;
    }
  }
  return { bxDev, byDev, bw, bh, data };
}

/**
 * issue 292（路 2）：将一条 SP 带体直接按连续 17 点剖面光栅写入外部共享缓冲 `target`，
 * 并同步扩张 `target` 的脏矩形（供调用方仅上传与贴回实际有像素的最小子区域）。
 * 与 `rasterBandRunsSteps` 共用同一行扫描核，并在 `target` 内复用 LUT（同皮肤同透明度整帧零 LUT 分配）。
 */
export function rasterBandRunsIntoBuffer(
  target: SharedBandBuffer,
  runs: readonly (readonly BandPoint[])[],
  half: number,
  profile: readonly number[],
  rgb: readonly [number, number, number],
  baseAlpha: number,
): boolean {
  const { bxDev, byDev, bw, bh, sx, sy, data, u32 } = target;
  if (runs.length === 0 || bw <= 0 || bh <= 0 || sx <= 0 || sy <= 0 || half <= 0 || baseAlpha <= 0) {
    return false;
  }

  const invSy = 1 / sy;
  const yLoCss = byDev * invSy;
  const yHiCss = (byDev + bh) * invSy;
  const [rC, gC, bC] = rgb;
  const rgbBase = (rC & 255) | ((gC & 255) << 8) | ((bC & 255) << 16);
  const baseLut = getProfileLut(profile);
  if (target.lutProfile !== profile || target.lutRgbKey !== rgbBase || target.lutBaseAlpha !== baseAlpha) {
    fillAlphaLuts(baseLut, rgbBase, baseAlpha, target.alphaByteLut, target.rgbaLut);
    target.lutProfile = profile;
    target.lutRgbKey = rgbBase;
    target.lutBaseAlpha = baseAlpha;
  }

  const halfDev = half * sx;
  const rowParams: RowRasterParams = {
    data, u32, bw, bxDev, sx, halfDev, lutScale: PROFILE_LUT_MAX / halfDev,
    baseLut, alphaByteLut: target.alphaByteLut, rgbaLut: target.rgbaLut,
    rC, gC, bC, rgbBase, baseAlpha,
  };
  const prevMinX = target.dirtyMinX;
  const prevMaxX = target.dirtyMaxX;
  const prevMinY = target.dirtyMinY;
  const prevMaxY = target.dirtyMaxY;
  const cursor = { seg: 0 };

  for (const run of runs) {
    const len = run.length;
    if (len < 2) continue;
    let rMinY = Infinity, rMaxY = -Infinity;
    let nonDec = true, nonInc = true;
    for (let i = 0; i + 1 < len; i++) {
      const a = run[i]!, b = run[i + 1]!;
      const dy = b.y - a.y;
      if (dy < 0) nonDec = false;
      else if (dy > 0) nonInc = false;
      if (dy === 0) continue;
      const segLo = a.y < b.y ? a.y : b.y;
      const segHi = a.y < b.y ? b.y : a.y;
      if (segLo < rMinY) rMinY = segLo;
      if (segHi > rMaxY) rMaxY = segHi;
    }
    if (rMinY > rMaxY || rMaxY < yLoCss || rMinY > yHiCss) continue;

    const monoDir: 1 | -1 | 0 = nonDec ? 1 : (nonInc ? -1 : 0);
    const lastSeg = len - 2;
    const j0 = Math.max(0, Math.floor(rMinY * sy - byDev));
    const j1 = Math.min(bh, Math.ceil(rMaxY * sy - byDev));
    cursor.seg = monoDir === -1 ? lastSeg : 0;

    for (let j = j0; j < j1; j++) {
      const cx = advanceRunCursor(run, monoDir, lastSeg, cursor, (byDev + j + 0.5) * invSy);
      if (cx !== null) rasterBandRow(rowParams, j, cx, target);
    }
  }

  return (
    target.dirtyMinX !== prevMinX ||
    target.dirtyMaxX !== prevMaxX ||
    target.dirtyMinY !== prevMinY ||
    target.dirtyMaxY !== prevMaxY ||
    (target.dirtyMaxX > target.dirtyMinX && target.dirtyMaxY > target.dirtyMinY)
  );
}
