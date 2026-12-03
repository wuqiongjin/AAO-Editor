// issue 56（谱面画布音符选中状态整改）行锁测试：
// - a) 描边形态：贴合 sprite ink 的圆角矩形 / 滑条段沿平行四边形四边（斜段描斜的，不退化为包围盒）/ BPM 整条线
// - a) 缩放：描边随 noteSize 等比缩放；hidden 结点无任何描边
// - c) hover 层级：hover 只画亮面（mode=hover）、删除持工具态转危险色、已选中音符被 hover 整体转红、
//     幽灵态（放置/粘贴/镜像）不画、色觉辅助不影响（A8）
import { describe, it, expect } from 'vitest';
import { ChartGeometry, LANE_WIDTH } from '@/src/chart/geometry/ChartGeometry';
import { makeCoords } from '@/src/rendering/coords';
import { collectSelectionOutlines, type SelectionOutline } from '@/src/rendering/render';
import { findItemAt, computeItemsInBox, type HitTestDeps } from '@/src/rendering/hitTest/hitTest';
import { buildActiveNoteIcons, normalizeNoteSkinSelection } from '@/src/rendering/skin/noteSkin';
import { SELECTION_OUTLINE } from '@/src/rendering/selectionStyle';
import { NOTE_ICON_SIZE, DIRECTIONAL_ICON_SIZE, DIRECTIONAL_HEIGHT_SCALE, NOTE_HEIGHT_SCALE } from '@/src/rendering/render';
import type { RenderCtx } from '@/src/rendering/types';
import type { ChartNote, SelectionItem } from '@/src/chart/types';

const bpm120 = [{ beat: 0, bpm: 120 }];
const SURFACE = { w: 750, h: 900 };
const BEAT_DISPLAY = 4;
const ICONS = buildActiveNoteIcons(normalizeNoteSkinSelection(undefined));

interface Opts {
  notes: ChartNote[];
  select?: SelectionItem[];
  hover?: SelectionItem | null;
  armedTool?: string | null;
  noteSize?: number;
  colorAssist?: boolean;
  scale?: number;
  /** issue 67：框选手势进行中的矩形（画布坐标）；传了即启用"框选实时预览"描边 */
  selectionBox?: { x1: number; y1: number; x2: number; y2: number } | null;
  /** issue 74：右键按住未松手（右键 = 删除光标下的对象）→ hover 转 danger */
  rightButtonHeld?: boolean;
  /** issue 278：拖拽手势进行中 → 屏蔽单件 hover（含 BPM） */
  dragging?: boolean;
  /** issue 283：曲线工具无锚点悬停段的浅黄描边（有锚点 / 画笔激活时让位） */
  slideBuffer?: { beat: number; lane: number; subBeat?: number } | null;
  curveDraft?: { points: { beat: number; lane: number; subBeat?: number }[] } | null;
  penActive?: boolean;
  penPending?: boolean;
  penPendingPos?: { lane: number; preciseBeat: number } | null;
  penPendingRegion?: SelectionItem | null;
  curveClickHeld?: boolean;
}

/** 收集本次描边（视口 scale=1 / scrollY=0，传入的全部音符都视为可见） */
function outlinesOf(o: Opts): SelectionOutline[] {
  const geometry = new ChartGeometry(bpm120, { endBeat: 100 } , SURFACE);
  const viewport = { scrollX: 0, scrollY: 0, scale: o.scale ?? 1, virtualWidth: 0, virtualHeight: 0 };
  const rc = {
    geometry,
    viewport,
    surface: SURFACE,
    dpr: 1,
    beatDisplay: BEAT_DISPLAY,
    chartEndBeat: 100,
    notes: o.notes,
    selectedItems: o.select ?? [],
    selectionBox: o.selectionBox ?? null,
    slideBuffer: o.slideBuffer ?? null,
    curveDraft: o.curveDraft ?? null,
    penActive: o.penActive ?? false,
    penPending: o.penPending ?? false,
    penPendingPos: o.penPendingPos ?? null,
    ...(o.penPendingRegion !== undefined ? { penPendingRegion: o.penPendingRegion } : {}),
    curveClickHeld: o.curveClickHeld ?? false,
    hoverPos: null,
    hoverItem: o.hover ?? null,
    clipboard: [],
    markerSeconds: null,
    armedTool: o.armedTool ?? null,
    rightButtonHeld: o.rightButtonHeld ?? false, // issue 74
    dragging: o.dragging ?? false, // issue 278
    spriteIcon: { render: () => undefined, renderDecorator: () => undefined },
    noteIcons: ICONS,
    display: {
      noteSize: o.noteSize ?? 1,
      slideOpacity: 1,
      simultaneousClickLines: false,
      colorAssist: o.colorAssist ?? false,
    },
  } as unknown as RenderCtx;
  const c = makeCoords(geometry, viewport, BEAT_DISPLAY, o.notes);
  return collectSelectionOutlines(c, rc, o.notes.map((note, index) => ({ note, index })));
}

const single = (beat: number, lane = 3): ChartNote => ({ type: 'Single', lane, beat, subBeat: 0 }) as ChartNote;
const slide = (conns: { lane: number; beat: number; hidden?: boolean }[]): ChartNote =>
  ({ type: 'Slide', connections: conns }) as ChartNote;

// ---------------- a) 形态与缩放 ----------------
describe('选中描边形态（issue 56 a）', () => {
  it('单键选中 = 贴合 ink 的一个圆角矩形（不再是正圆）', () => {
    const out = outlinesOf({ notes: [single(50)], select: [{ kind: 'note', noteIndex: 0 }] });
    expect(out).toHaveLength(1);
    const o = out[0]!;
    expect(o.shape).toBe('rect');
    expect(o.mode).toBe('selected');
    // 尺寸 = sprite ink 尺寸 × spriteScale（scale × noteSize）
    const inkW = ICONS.tapFor(3).out?.w ?? NOTE_ICON_SIZE;
    const inkH = ICONS.tapFor(3).out?.h ?? NOTE_ICON_SIZE * NOTE_HEIGHT_SCALE;
    expect((o as { w: number }).w).toBeCloseTo(inkW, 6);
    expect((o as { h: number }).h).toBeCloseTo(inkH, 6);
  });

  it('描边随 noteSize 缩放（A5）：三档（0.5 / 1 / 2）严格等比', () => {
    const pick = (noteSize: number) =>
      outlinesOf({ notes: [single(50)], select: [{ kind: 'note', noteIndex: 0 }], noteSize })[0] as { w: number; h: number };
    const a = pick(1), half = pick(0.5), dbl = pick(2);
    expect(half.w).toBeCloseTo(a.w * 0.5, 6);
    expect(half.h).toBeCloseTo(a.h * 0.5, 6);
    expect(dbl.w).toBeCloseTo(a.w * 2, 6);
    expect(dbl.h).toBeCloseTo(a.h * 2, 6);
  });

  it('画布缩放：描边随 viewport.scale 等比（验收矩阵「画布缩放」轴）', () => {
    const pick = (scale: number) =>
      outlinesOf({ notes: [single(50)], select: [{ kind: 'note', noteIndex: 0 }], scale })[0] as { w: number; h: number };
    const a = pick(1), small = pick(0.5), big = pick(2);
    expect(small.w).toBeCloseTo(a.w * 0.5, 6);
    expect(big.h).toBeCloseTo(a.h * 2, 6);
  });

  it('方向键 = 整体一个矩形（用户 2026-09-09：覆盖所有本体 + 最外侧箭头）', () => {
    for (const len of [1, 2, 3]) {
      const note = { type: 'LDirectional', lane: 2, beat: 50, subBeat: 0, length: len } as ChartNote;
      const out = outlinesOf({ notes: [note], select: [{ kind: 'note', noteIndex: 0 }] });
      expect(out).toHaveLength(1);
      const o = out[0]!;
      expect(o.shape).toBe('rect');
      // 高度 = 单本体墨迹高度（与画布实绘一致）
      expect((o as { h: number }).h).toBeCloseTo(DIRECTIONAL_ICON_SIZE * DIRECTIONAL_HEIGHT_SCALE, 6);
      // 宽度 ≥ 单本体墨迹宽，length 越大宽度越大
      const ink = ICONS.dirInk('L');
      const singleBodyW = DIRECTIONAL_ICON_SIZE * ((ink.w - ink.inkLeft - ink.inkRight) / ink.w);
      expect((o as { w: number }).w).toBeGreaterThan(singleBodyW * 0.9);
      if (len >= 2) {
        // length=2/3 至少多覆盖一格 LANE_WIDTH
        expect((o as { w: number }).w).toBeGreaterThan(singleBodyW + 30 * 0.5);
      }
    }
  });

  it('整条滑条选中 = 逐子部分并集（3 结点 → 2 rect + 2 quad... 即 3 rect + 2 quad）', () => {
    const out = outlinesOf({
      notes: [slide([{ lane: 0, beat: 10 }, { lane: 3, beat: 12 }, { lane: 6, beat: 14 }])],
      select: [{ kind: 'note', noteIndex: 0 }],
    });
    expect(out.filter(o => o.shape === 'rect')).toHaveLength(3);
    expect(out.filter(o => o.shape === 'quad')).toHaveLength(2);
    for (const o of out) expect(o.mode).toBe('selected');
  });

  it('斜段沿平行四边形四边描边：不是轴对齐包围盒（A4）', () => {
    const notes = [slide([{ lane: 0, beat: 10 }, { lane: 3, beat: 12 }])];
    const out = outlinesOf({ notes, select: [{ kind: 'note', noteIndex: 0 }] });
    const quad = out.find(o => o.shape === 'quad') as { points: [number, number][] };
    // 平行四边形：上下边水平、左右边斜（两端 x 不同 → 四顶点不是包围盒四角）
    const [p1, p2, p3, p4] = quad.points;
    expect(p1[1]).toBeCloseTo(p2[1], 6);
    expect(p3[1]).toBeCloseTo(p4[1], 6);
    const shoelace = Math.abs(
      quad.points.reduce((acc, p, i) => {
        const q = quad.points[(i + 1) % quad.points.length]!;
        return acc + (p[0] * q[1] - q[0] * p[1]);
      }, 0) / 2,
    );
    const xs = quad.points.map(p => p[0]), ys = quad.points.map(p => p[1]);
    const aabb = (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
    expect(shoelace).toBeGreaterThan(0);
    expect(shoelace).toBeLessThan(aabb); // 斜段的平行四边形面积严格小于其包围盒
  });

  it('段宽与连接带同宽（× noteSize，A5）', () => {
    const notes = [slide([{ lane: 0, beat: 10 }, { lane: 0, beat: 14 }])];
    const base = outlinesOf({ notes, select: [{ kind: 'note', noteIndex: 0 }] }).find(o => o.shape === 'quad') as { points: [number, number][] };
    const big = outlinesOf({ notes, select: [{ kind: 'note', noteIndex: 0 }], noteSize: 2 }).find(o => o.shape === 'quad') as { points: [number, number][] };
    const widthOf = (p: [number, number][]) => Math.abs(p[1]![0] - p[0]![0]);
    expect(widthOf(base.points)).toBeCloseTo(LANE_WIDTH, 6);
    expect(widthOf(big.points)).toBeCloseTo(LANE_WIDTH * 2, 6);
  });

  it('Long ≡ Slide：同结构产生同一套描边（A4/Q47）', () => {
    const conns = [{ lane: 1, beat: 10 }, { lane: 4, beat: 13 }];
    const a = outlinesOf({ notes: [slide(conns)], select: [{ kind: 'note', noteIndex: 0 }] });
    const b = outlinesOf({
      notes: [{ type: 'Long', connections: conns } as ChartNote],
      select: [{ kind: 'note', noteIndex: 0 }],
    });
    expect(b).toEqual(a);
  });

  it('hidden 结点不画描边（A6）', () => {
    const notes = [slide([{ lane: 0, beat: 10 }, { lane: 3, beat: 12, hidden: true }, { lane: 6, beat: 14 }])];
    const out = outlinesOf({ notes, select: [{ kind: 'note', noteIndex: 0 }] });
    expect(out.filter(o => o.shape === 'rect')).toHaveLength(2); // 3 结点 - 1 hidden
    // issue 77 三轮：跨 hidden 的整段 = **一条**闭合轮廓（不是两条子块各封一次口）
    expect(out.filter(o => o.shape === 'quad')).toHaveLength(1);
  });

  it('滑条结点矩形 = compact（用户 2026-09-09：避免外圈压住连接带）', () => {
    const notes = [slide([{ lane: 0, beat: 10 }, { lane: 3, beat: 12 }, { lane: 6, beat: 14 }])];
    const out = outlinesOf({ notes, select: [{ kind: 'note', noteIndex: 0 }] });
    // 3 个结点的 rect + 2 个段 quad 都标 compact=true（与连接带同款的描边都贴边、不外扩）
    const nodeRects = out.filter(o => o.shape === 'rect') as Array<{ compact?: boolean }>;
    const regionQuads = out.filter(o => o.shape === 'quad') as Array<{ compact?: boolean }>;
    for (const r of nodeRects) expect(r.compact).toBe(true);
    for (const q of regionQuads) expect(q.compact).toBe(true);
  });

  it('段被框选入选后仍按选中态绘制（compact 但 mode=selected）', () => {
    const notes = [slide([{ lane: 0, beat: 10 }, { lane: 3, beat: 12 }])];
    const out = outlinesOf({ notes, select: [{ kind: 'slideRegion', noteIndex: 0, connIndex: 0 }] });
    expect(out).toHaveLength(1);
    expect(out[0]!.shape).toBe('quad');
    expect(out[0]!.mode).toBe('selected');
    expect((out[0]! as { compact?: boolean }).compact).toBe(true);
  });

  // issue 66 §2（用户 2026-09-09 拍板）：单键/方向键**也**走 compact（与 Slide 结点/段同口径）——
  // 旧的"外扩 outset + 暗底 halo"会盖住紧邻的其它音符（用户复报的"一圈遮罩"）。
  // 本用例由 56 的「≠ compact」翻转为「= compact」，锁住"全类型统一无遮罩"这个不变量。
  it('单键/方向键矩形 = compact（同 Slide：不外扩、无暗底，消除遮罩）', () => {
    const single = { type: 'Single', lane: 2, beat: 50, subBeat: 0 } as ChartNote;
    const sOut = outlinesOf({ notes: [single], select: [{ kind: 'note', noteIndex: 0 }] });
    expect((sOut[0] as { compact?: boolean }).compact).toBe(true);

    const dir = { type: 'LDirectional', lane: 2, beat: 50, subBeat: 0, length: 2 } as ChartNote;
    const dOut = outlinesOf({ notes: [dir], select: [{ kind: 'note', noteIndex: 0 }] });
    expect((dOut[0] as { compact?: boolean }).compact).toBe(true);
  });

  it('BPM 选中 = 整条横线改色（Q45）', () => {
    const out = outlinesOf({
      notes: [{ type: 'BPM', beat: 40, bpm: 120 } as ChartNote],
      select: [{ kind: 'note', noteIndex: 0 }],
    });
    expect(out).toHaveLength(1);
    expect(out[0]!.shape).toBe('line');
    expect(out[0]!.mode).toBe('selected');
  });

  it('色觉辅助开关不改变描边（A8）', () => {
    const notes = [single(50.25), single(51)];
    const a = outlinesOf({ notes, select: [{ kind: 'note', noteIndex: 0 }, { kind: 'note', noteIndex: 1 }], colorAssist: false });
    const b = outlinesOf({ notes, select: [{ kind: 'note', noteIndex: 0 }, { kind: 'note', noteIndex: 1 }], colorAssist: true });
    expect(b).toHaveLength(a.length);
    for (let i = 0; i < a.length; i++) expect(b[i]!.mode).toBe(a[i]!.mode);
  });

  it('常量模块：浅黄共用一套、危险红独立；hover 比选中粗且外扩（A2/C7 + 用户 09-09 反馈）', () => {
    expect(SELECTION_OUTLINE.hoverAlpha).toBeLessThan(SELECTION_OUTLINE.selectedAlpha); // hover 仍比真实选中轻一档（Q11）
    expect(SELECTION_OUTLINE.hoverAlpha).toBeGreaterThanOrEqual(0.8); // 但不能淡到与危险红难辨
    expect(SELECTION_OUTLINE.hoverLineWidth).toBeGreaterThan(SELECTION_OUTLINE.lineWidth); // 加粗
    expect(SELECTION_OUTLINE.hoverOutset).toBeGreaterThan(0); // 与真实选中叠加时可辨
  });
});

// ---------------- c) hover 层级 ----------------
describe('hover 描边层级（issue 56 c）', () => {
  it('未选中音符被 hover → 一条 hover 描边（只画亮面）', () => {
    const out = outlinesOf({ notes: [single(50)], hover: { kind: 'note', noteIndex: 0 } });
    expect(out).toHaveLength(1);
    expect(out[0]!.mode).toBe('hover');
  });

  it('删除持工具态 hover → 危险色（Q48/Q49）', () => {
    const out = outlinesOf({ notes: [single(50)], hover: { kind: 'note', noteIndex: 0 }, armedTool: 'delete' });
    expect(out).toHaveLength(1);
    expect(out[0]!.mode).toBe('danger');
  });

  it('已选中音符被删除态 hover → 整体转红、覆盖浅黄（Q51）', () => {
    const out = outlinesOf({
      notes: [single(50)],
      select: [{ kind: 'note', noteIndex: 0 }],
      hover: { kind: 'note', noteIndex: 0 },
      armedTool: 'delete',
    });
    expect(out).toHaveLength(1); // 不是「选中 + hover」两圈
    expect(out[0]!.mode).toBe('danger');
  });

  it('已选中音符被 hover（非删除态）→ 选中 + hover 两圈（可辨，Q11）', () => {
    const out = outlinesOf({
      notes: [single(50)],
      select: [{ kind: 'note', noteIndex: 0 }],
      hover: { kind: 'note', noteIndex: 0 },
    });
    expect(out.map(o => o.mode)).toEqual(['selected', 'hover']);
  });

  it('hover 滑条：结点任何工具态都画；段只在删除 / 音符代码 / 复制 / 剪切 / 曲线工具下画（issue 56 / 276 / 283）', () => {
    const notes = [slide([{ lane: 0, beat: 10 }, { lane: 3, beat: 12 }, { lane: 6, beat: 14 }])];
    const nodeHover: SelectionItem = { kind: 'slideNode', noteIndex: 0, connIndex: 1 };
    const regionHover: SelectionItem = { kind: 'slideRegion', noteIndex: 0, connIndex: 0 };

    // 结点 = 真正的可点对象 → 所有工具态都有 hover
    for (const tool of [null, 'single', 'delete', 'mirror', 'slide', 'bpm']) {
      const out = outlinesOf({ notes, hover: nodeHover, armedTool: tool });
      expect(out).toHaveLength(1);
      expect(out[0]!.shape).toBe('rect');
    }
    // 段（连接带）不是"所有工具都点得动" → 只有会对它表态的工具给 hover。
    // 镜像靠结果幽灵表达；指针态浏览谱面经过绿条不闪框（issue 276 A2 定案）。
    for (const tool of [null, 'single', 'mirror', 'slide', 'bpm', 'paste']) {
      expect(outlinesOf({ notes, hover: regionHover, armedTool: tool }), `工具 ${String(tool)}`).toHaveLength(0);
    }
    // issue 256 / 276：复制 / 剪切无幽灵预览，段上必须补浅黄 hover（否则零反馈盲区）
    for (const tool of ['copy', 'cut']) {
      const out = outlinesOf({ notes, hover: regionHover, armedTool: tool });
      expect(out).toHaveLength(1);
      expect(out[0]!.shape).toBe('quad');
      expect(out[0]!.mode).toBe('hover');
    }
    // issue 283：曲线工具无锚点悬停既有段 → 取消重烘焙幽灵，改由同一道浅黄段描边承担反馈
    const curve = outlinesOf({ notes, hover: regionHover, armedTool: 'curve' });
    expect(curve).toHaveLength(1);
    expect(curve[0]!.shape).toBe('quad');
    expect(curve[0]!.mode).toBe('hover');
    const danger = outlinesOf({ notes, hover: regionHover, armedTool: 'delete' });
    expect(danger).toHaveLength(1);
    expect(danger[0]!.shape).toBe('quad');
    expect(danger[0]!.mode).toBe('danger');
  });

  // issue 283：曲线段 hover 描边只在「段悬停 = 单击就地重烘焙」语义成立时出现；
  // 一旦有锚点 / 画笔轨迹接管，描边必须让位，避免双反馈打架。
  it('issue 283：curve 段 hover 描边的门控（锚点 / 画笔 / penPending）', () => {
    const notes = [slide([{ lane: 0, beat: 10 }, { lane: 3, beat: 12 }, { lane: 6, beat: 14 }])];
    const regionHover: SelectionItem = { kind: 'slideRegion', noteIndex: 0, connIndex: 0 };

    // 无锚点 → 画
    expect(outlinesOf({ notes, hover: regionHover, armedTool: 'curve' }).map(o => o.mode)).toEqual(['hover']);
    // 已选中 + hover → 两圈
    const both = outlinesOf({
      notes, select: [regionHover], hover: regionHover, armedTool: 'curve',
    });
    expect(both.map(o => o.mode)).toEqual(['selected', 'hover']);
    // 右键按住 → danger（与 issue 74 同口径）
    const danger = outlinesOf({ notes, hover: regionHover, armedTool: 'curve', rightButtonHeld: true });
    expect(danger.map(o => o.mode)).toEqual(['danger']);

    // 已挂首击锚点（curveDraft / 跨工具 slideBuffer）/ 画笔激活 / 空白按下 pending 拖到段上 → 不画段描边
    const gated: Opts[] = [
      { notes, hover: regionHover, armedTool: 'curve', curveDraft: { points: [{ beat: 10, lane: 0, subBeat: 0 }] } },
      { notes, hover: regionHover, armedTool: 'curve', slideBuffer: { beat: 10, lane: 0, subBeat: 0 } },
      { notes, hover: regionHover, armedTool: 'curve', penActive: true },
      { notes, hover: regionHover, armedTool: 'curve', penPending: true, penPendingPos: { lane: 2, preciseBeat: 4 } },
    ];
    for (const o of gated) expect(outlinesOf(o), JSON.stringify(o)).toHaveLength(0);

    // 直接按在段上（penPendingPos == null）→ 描边保持连续不闪灭（直到起笔转 penActive）
    const pressedOnRegion = outlinesOf({
      notes, hover: regionHover, armedTool: 'curve', penPending: true, penPendingPos: null,
    });
    expect(pressedOnRegion.map(o => o.mode)).toEqual(['hover']);
  });

  it('issue 284 #3 + B1：penPending 按在段 A 时锁亮 A、不亮邻段 B/单键；空白 pending / curveClickHeld / penActive / 视口作废均屏蔽 live hover', () => {
    const notes = [
      slide([{ lane: 0, beat: 10 }, { lane: 0, beat: 14 }]),
      slide([{ lane: 3, beat: 10 }, { lane: 3, beat: 14 }]),
      single(12, 5),
    ];
    const segA: SelectionItem = { kind: 'slideRegion', noteIndex: 0, connIndex: 0 };
    const segB: SelectionItem = { kind: 'slideRegion', noteIndex: 1, connIndex: 0 };
    const noteC: SelectionItem = { kind: 'note', noteIndex: 2 };

    // 1. 按在段 A 进入 penPending 后拖擦到邻段 B 或单键 C → 只亮 A（不熄灭、也不漂移亮 B/C）
    for (const driftHover of [segB, noteC, null]) {
      const out = outlinesOf({
        notes, hover: driftHover, armedTool: 'curve',
        penPending: true, penPendingPos: null, penPendingRegion: segA,
      });
      expect(out).toHaveLength(1);
      expect(out[0]!.shape).toBe('quad');
      expect(out[0]!.mode).toBe('hover');
    }

    // 2. 视口变化作废后（penPendingRegion: null, penPendingPos: null）→ 不画段描边也不画 live hover
    expect(outlinesOf({
      notes, hover: segB, armedTool: 'curve',
      penPending: true, penPendingPos: null, penPendingRegion: null,
    })).toHaveLength(0);

    // 3. 空白 penPending / penActive / curveClickHeld → 无论 hover 指向单键还是段，均不画 hover 描边
    for (const h of [noteC, segA]) {
      expect(outlinesOf({
        notes, hover: h, armedTool: 'curve',
        penPending: true, penPendingPos: { lane: 2, preciseBeat: 8 }, penPendingRegion: null,
      })).toHaveLength(0);
      expect(outlinesOf({
        notes, hover: h, armedTool: 'curve', penActive: true,
      })).toHaveLength(0);
      expect(outlinesOf({
        notes, hover: h, armedTool: 'curve', curveClickHeld: true,
        curveDraft: { points: [{ beat: 8, lane: 2, subBeat: 0 }] },
      })).toHaveLength(0);
    }
  });

  it('issue 276：复制 / 剪切悬停已选中的段 → selected + hover 两圈；右键按住仍优先 danger', () => {
    const notes = [slide([{ lane: 0, beat: 10 }, { lane: 3, beat: 12 }])];
    const regionHover: SelectionItem = { kind: 'slideRegion', noteIndex: 0, connIndex: 0 };
    const select = [regionHover];
    for (const tool of ['copy', 'cut']) {
      const out = outlinesOf({ notes, select, hover: regionHover, armedTool: tool });
      expect(out.map(o => o.mode), tool).toEqual(['selected', 'hover']);
    }
    for (const tool of ['copy', 'cut']) {
      const out = outlinesOf({ notes, select, hover: regionHover, armedTool: tool, rightButtonHeld: true });
      expect(out).toHaveLength(1); // 两圈同转 danger → 去重成一圈
      expect(out[0]!.mode).toBe('danger');
    }
  });

  it('段被框选入选后照常按选中态绘制（不受"段无 hover"影响）', () => {
    const notes = [slide([{ lane: 0, beat: 10 }, { lane: 3, beat: 12 }])];
    const out = outlinesOf({ notes, select: [{ kind: 'slideRegion', noteIndex: 0, connIndex: 0 }] });
    expect(out).toHaveLength(1);
    expect(out[0]!.shape).toBe('quad');
    expect(out[0]!.mode).toBe('selected');
  });

  it('删除态 hover 滑条：已选中的段与结点一起转红（Q51 覆盖整条轮廓）', () => {
    const notes = [slide([{ lane: 0, beat: 10 }, { lane: 3, beat: 12 }, { lane: 6, beat: 14 }])];
    const out = outlinesOf({
      notes,
      select: [{ kind: 'note', noteIndex: 0 }],
      hover: { kind: 'slideNode', noteIndex: 0, connIndex: 1 },
      armedTool: 'delete',
    });
    expect(out.every(o => o.mode === 'danger')).toBe(true);
    expect(out).toHaveLength(5); // 3 结点 + 2 段
  });

  it('任何工具态都画 hover（幽灵态不再屏蔽）；仅删除态换成危险色', () => {
    const notes = [single(50)];
    const hover: SelectionItem = { kind: 'note', noteIndex: 0 };
    for (const tool of [null, 'single', 'flick', 'skill', 'ldirectional', 'rdirectional', 'paste', 'mirror', 'bpm', 'slide']) {
      const out = outlinesOf({ notes, hover, armedTool: tool });
      expect(out).toHaveLength(1);
      expect(out[0]!.mode).toBe('hover');
    }
    expect(outlinesOf({ notes, hover, armedTool: 'delete' })[0]!.mode).toBe('danger');
  });

  it('BPM：普通工具仍无 hover；删除工具命中给危险色（issue 163，重开 56 C5）', () => {
    const notes = [{ type: 'BPM', beat: 40, bpm: 120 } as ChartNote];
    const hover = { kind: 'note' as const, noteIndex: 0 };
    expect(outlinesOf({ notes, hover })).toHaveLength(0);
    expect(outlinesOf({ notes, hover, armedTool: 'bpm' })).toHaveLength(0);
    const del = outlinesOf({ notes, hover, armedTool: 'delete' });
    expect(del).toHaveLength(1);
    expect(del[0]!.mode).toBe('danger');
  });

  it('无选中、无 hover → 零描边（不进绘制路径）', () => {
    expect(outlinesOf({ notes: [single(50)] })).toHaveLength(0);
  });
});

// ---------------- A6：hidden 结点不可命中 ----------------
describe('hidden 结点不可选中 / 不可 hover（A6）', () => {
  const notes = [slide([{ lane: 0, beat: 10 }, { lane: 3, beat: 12, hidden: true }, { lane: 6, beat: 14 }])];
  const geometry = new ChartGeometry(bpm120, { endBeat: 100 } , SURFACE);
  const viewport = { scrollX: 0, scrollY: 0, scale: 1 };
  const deps: HitTestDeps = { geometry, viewport, beatDisplay: BEAT_DISPLAY, notes };
  const at = (lane: number, beat: number) =>
    geometry.virtualToCanvas(geometry.noteVirtualX(lane), geometry.noteVirtualY(beat, 0, viewport.scale, BEAT_DISPLAY), viewport);

  it('findItemAt 跳过 hidden 结点（命中落在相邻段上）', () => {
    const p = at(3, 12);
    const hit = findItemAt(p.x, p.y, deps);
    expect(hit).not.toEqual({ kind: 'slideNode', noteIndex: 0, connIndex: 1 });
  });

  it('可见结点照常命中', () => {
    const p = at(0, 10);
    expect(findItemAt(p.x, p.y, deps)).toEqual({ kind: 'slideNode', noteIndex: 0, connIndex: 0 });
  });

  it('computeItemsInBox 不把 hidden 结点收进选区', () => {
    const p1 = at(0, 10), p2 = at(6, 14);
    const box = { x1: p1.x - 10, y1: p2.y - 10, x2: p2.x + 10, y2: p1.y + 10 };
    const items = computeItemsInBox(box, deps);
    expect(items).not.toContainEqual({ kind: 'slideNode', noteIndex: 0, connIndex: 1 });
    expect(items).toContainEqual({ kind: 'slideNode', noteIndex: 0, connIndex: 0 });
    expect(items).toContainEqual({ kind: 'slideNode', noteIndex: 0, connIndex: 2 });
  });

  it('even if 选区里含 hidden 结点（脏数据），描边也不画它', () => {
    const out = outlinesOf({
      notes,
      select: [{ kind: 'slideNode', noteIndex: 0, connIndex: 1 }],
    });
    expect(out).toHaveLength(0);
  });
});

// ───────────────────────── issue 67：框选按住（未松手）时矩形内音符实时高亮 ─────────────────────────
// 新特性：左键按住拖出框选矩形期间，选区还没建立（要等 mouseup），
// 此刻框内的音符必须即时显示 hover 档描边，让用户看清"松手会选中谁"。
describe('框选实时预览描边（issue 67）', () => {
  const GEO = new ChartGeometry(bpm120, { endBeat: 100 } , SURFACE);
  const VP = { scrollX: 0, scrollY: 0, scale: 1 };
  /** lane/beat → 画布坐标（与 computeItemsInBox 同一几何） */
  const at = (lane: number, beat: number) =>
    GEO.virtualToCanvas(GEO.noteVirtualX(lane), GEO.noteVirtualY(beat, 0, VP.scale, BEAT_DISPLAY), VP);
  /** 包住一段 lane×beat 区间的框（四周留 10px 余量，确保音符中心落在框内） */
  const boxAround = (laneLo: number, beatHi: number, laneHi: number, beatLo: number) => {
    const a = at(laneLo, beatHi), b = at(laneHi, beatLo);
    return {
      x1: Math.min(a.x, b.x) - 10, y1: Math.min(a.y, b.y) - 10,
      x2: Math.max(a.x, b.x) + 10, y2: Math.max(a.y, b.y) + 10,
    };
  };

  it('框住未选中的单键 → 即时出现 hover 描边（松手前就有反馈）', () => {
    const out = outlinesOf({ notes: [single(50, 3)], selectionBox: boxAround(3, 51, 3, 49) });
    expect(out).toHaveLength(1);
    expect(out[0]!.shape).toBe('rect');
    expect(out[0]!.mode).toBe('hover'); // 尚未入选 → hover 档；松手后才转 selected
  });

  it('已选中的音符被框住 → 不叠第二圈 hover（仍只有一圈 selected）', () => {
    const out = outlinesOf({
      notes: [single(50, 3)],
      select: [{ kind: 'note', noteIndex: 0 }],
      selectionBox: boxAround(3, 51, 3, 49),
    });
    expect(out).toHaveLength(1);
    expect(out[0]!.mode).toBe('selected');
  });

  it('框外的音符不产生任何预览描边', () => {
    const out = outlinesOf({ notes: [single(50, 3)], selectionBox: boxAround(0, 12, 0, 10) });
    expect(out).toHaveLength(0);
  });

  // issue 71：BPM 不进选区 → 非删除态**不预览**它（画了却选不中 = 误导）
  it('issue 71：框住 BPM（整线覆盖）→ 非删除态不产生预览描边', () => {
    const { trackBgX, trackBgWidth } = GEO.trackGeometry(VP.scale);
    const y = GEO.virtualToCanvas(0, GEO.noteVirtualY(40, 0, VP.scale, BEAT_DISPLAY), VP).y;
    const box = { x1: trackBgX - 5, y1: y - 5, x2: trackBgX + trackBgWidth + 5, y2: y + 5 };
    const out = outlinesOf({ notes: [{ type: 'BPM', beat: 40, bpm: 120 } as ChartNote], selectionBox: box });
    expect(out).toHaveLength(0);
  });

  it('框住滑条 → 结点与段都出预览（段的预览不受"仅删除/音符代码工具"的鼠标 hover 限制）', () => {
    const out = outlinesOf({
      notes: [slide([{ lane: 1, beat: 10 }, { lane: 3, beat: 12 }])],
      selectionBox: boxAround(1, 13, 3, 9),
    });
    expect(out.filter(o => o.shape === 'rect').length).toBe(2); // 两个结点
    expect(out.filter(o => o.shape === 'quad').length).toBe(1); // 一个段
    for (const o of out) expect(o.mode).toBe('hover');
  });

  // issue 77 三轮：含 hidden 的滑条，横跨 hidden 的整段 = **一个封闭图形**
  // （二轮时按子块各画一条平行四边形 → hidden 处多一道横向衔接线，用户截图复报）
  it('issue 77 三轮：hover 跨 hidden 的整段 → 单条闭合多边形（6 顶点，拐点不封口）', () => {
    const s = slide([{ lane: 1, beat: 10 }, { lane: 2, beat: 11, hidden: true }, { lane: 3, beat: 12 }]);
    const out = outlinesOf({
      notes: [s],
      hover: { kind: 'slideRegion', noteIndex: 0, connIndex: 0 }, // 段起点（逻辑段）
      armedTool: 'delete',
    });
    const quads = out.filter(o => o.shape === 'quad') as Array<{ points: [number, number][]; mode: string }>;
    expect(quads).toHaveLength(1);                                  // 一个图形，不是两个
    expect(quads[0]!.mode).toBe('danger');
    const pts = quads[0]!.points;
    expect(pts).toHaveLength(6);                                    // 3 个结点 × 两侧
    // 顶点序 = 一侧去程（含拐点）→ 末端封口 → 另一侧回程（含拐点）→（closePath 回首端）
    const at = (lane: number, beat: number) =>
      GEO.virtualToCanvas(GEO.noteVirtualX(lane), GEO.noteVirtualY(beat, 0, VP.scale, BEAT_DISPLAY), VP);
    const A = at(1, 10), H = at(2, 11), B = at(3, 12);
    const half = LANE_WIDTH / 2;
    const expected: [number, number][] = [
      [A.x - half, A.y], [H.x - half, H.y], [B.x - half, B.y],
      [B.x + half, B.y], [H.x + half, H.y], [A.x + half, A.y],
    ];
    expected.forEach((e, i) => {
      expect(pts[i]![0]).toBeCloseTo(e[0], 6);
      expect(pts[i]![1]).toBeCloseTo(e[1], 6);
    });
    // 拐点 H 的两侧顶点 **相邻**（pts[1] 与 pts[4] 分别在两段上）→ 该处没有横向封口边
    expect(pts[1]![1]).toBeCloseTo(H.y, 6);
    expect(pts[4]![1]).toBeCloseTo(H.y, 6);
  });

  it('issue 77 二轮：无 hidden 的滑条行为不变（2 结点 = 1 条子块）', () => {
    const out = outlinesOf({
      notes: [slide([{ lane: 1, beat: 10 }, { lane: 3, beat: 12 }])],
      hover: { kind: 'slideRegion', noteIndex: 0, connIndex: 0 },
      armedTool: 'delete',
    });
    expect(out.filter(o => o.shape === 'quad')).toHaveLength(1);
  });

  it('hidden 结点不进框选预览', () => {
    const out = outlinesOf({
      notes: [slide([{ lane: 1, beat: 10 }, { lane: 2, beat: 11, hidden: true }, { lane: 3, beat: 12 }])],
      selectionBox: boxAround(1, 13, 3, 9),
    });
    expect(out.filter(o => o.shape === 'rect').length).toBe(2); // 中间 hidden 不画
  });

  // 删除工具态下框选 = "这些会被删"的预告 → 预览用危险红（与鼠标 hover 同款，Q49/Q51），
  // 而不是默认的浅黄 hover。
  it('删除工具态下框选预览 = 危险红 danger（不是浅黄 hover）', () => {
    const out = outlinesOf({
      notes: [single(50, 3)], armedTool: 'delete', selectionBox: boxAround(3, 51, 3, 49),
    });
    expect(out).toHaveLength(1);
    expect(out[0]!.mode).toBe('danger');
  });

  it('删除态：已选中的音符被框住 → 整体转红（Q51 同款，覆盖浅黄选中）', () => {
    const out = outlinesOf({
      notes: [single(50, 3)],
      select: [{ kind: 'note', noteIndex: 0 }],
      armedTool: 'delete',
      selectionBox: boxAround(3, 51, 3, 49),
    });
    expect(out).toHaveLength(1);
    expect(out[0]!.mode).toBe('danger');
  });

  it('删除态：框住滑条 → 结点与段的预览都是 danger', () => {
    const out = outlinesOf({
      notes: [slide([{ lane: 1, beat: 10 }, { lane: 3, beat: 12 }])],
      armedTool: 'delete', selectionBox: boxAround(1, 13, 3, 9),
    });
    expect(out.length).toBeGreaterThan(0);
    for (const o of out) expect(o.mode).toBe('danger');
  });

  it('删除态：框住 BPM → 预览画红（区别于"鼠标 hover BPM 不画红"）', () => {
    const { trackBgX, trackBgWidth } = GEO.trackGeometry(VP.scale);
    const y = GEO.virtualToCanvas(0, GEO.noteVirtualY(40, 0, VP.scale, BEAT_DISPLAY), VP).y;
    const box = { x1: trackBgX - 5, y1: y - 5, x2: trackBgX + trackBgWidth + 5, y2: y + 5 };
    const out = outlinesOf({
      notes: [{ type: 'BPM', beat: 40, bpm: 120 } as ChartNote],
      armedTool: 'delete', selectionBox: box,
    });
    expect(out).toHaveLength(1);
    expect(out[0]!.mode).toBe('danger');
  });

  it('非删除工具态：框选预览仍是浅黄 hover（不受影响）', () => {
    const out = outlinesOf({ notes: [single(50, 3)], armedTool: 'mirror', selectionBox: boxAround(3, 51, 3, 49) });
    expect(out[0]!.mode).toBe('hover');
  });
});

// issue 74：右键按住（未松手）时，光标下对象的 hover 从浅黄切到删除红 ——
// 右键 = 删除该对象，按住期间就要给出"松手即删"的预览（非删除工具态同样生效）。
describe('右键按住 → hover 转删除红（issue 74）', () => {
  it('指针态 + 右键按住 → hover 变 danger（松开/未按 = hover）', () => {
    const hover = { kind: 'note' as const, noteIndex: 0 };
    const base = { notes: [single(50, 3)], hover };
    expect(outlinesOf(base)[0]!.mode).toBe('hover');
    expect(outlinesOf({ ...base, rightButtonHeld: true })[0]!.mode).toBe('danger');
  });

  it('任意持工具态同样生效（不只删除工具）', () => {
    const hover = { kind: 'note' as const, noteIndex: 0 };
    for (const armedTool of ['single', 'slide', 'mirror', 'paste'] as const) {
      const out = outlinesOf({ notes: [single(50, 3)], hover, armedTool, rightButtonHeld: true });
      expect(out[0]!.mode).toBe('danger');
    }
  });

  it('hover 到滑条结点 / 段 → 都转 danger', () => {
    const s = slide([{ lane: 1, beat: 10 }, { lane: 3, beat: 12 }]);
    const node = outlinesOf({
      notes: [s], hover: { kind: 'slideNode', noteIndex: 0, connIndex: 0 }, rightButtonHeld: true,
    });
    expect(node.some(o => o.mode === 'danger')).toBe(true);
    const region = outlinesOf({
      notes: [s], hover: { kind: 'slideRegion', noteIndex: 0, connIndex: 0 }, rightButtonHeld: true,
    });
    expect(region.some(o => o.mode === 'danger')).toBe(true);
  });

  it('BPM 线：右键按住也转红（右键能删它）', () => {
    const out = outlinesOf({
      notes: [{ type: 'BPM', beat: 40, bpm: 120 } as ChartNote],
      hover: { kind: 'note', noteIndex: 0 }, rightButtonHeld: true,
    });
    expect(out).toHaveLength(1);
    expect(out[0]!.mode).toBe('danger');
  });

  it('回归：未按右键时，非删除工具态的 hover 仍是浅黄', () => {
    const out = outlinesOf({
      notes: [single(50, 3)], hover: { kind: 'note' as const, noteIndex: 0 }, armedTool: 'single',
    });
    expect(out[0]!.mode).toBe('hover');
  });
});

// issue 158：右键拖过阈值后框选预览走删除工具框选同一套（框内全红，含 BPM）。
describe('右键框选预览转 danger（issue 158）', () => {
  const GEO = new ChartGeometry(bpm120, { endBeat: 100 } , SURFACE);
  const VP = { scrollX: 0, scrollY: 0, scale: 1 };
  const at = (lane: number, beat: number) =>
    GEO.virtualToCanvas(GEO.noteVirtualX(lane), GEO.noteVirtualY(beat, 0, VP.scale, BEAT_DISPLAY), VP);
  const boxAround = (laneLo: number, beatHi: number, laneHi: number, beatLo: number) => {
    const a = at(laneLo, beatHi), b = at(laneHi, beatLo);
    return {
      x1: Math.min(a.x, b.x) - 10, y1: Math.min(a.y, b.y) - 10,
      x2: Math.max(a.x, b.x) + 10, y2: Math.max(a.y, b.y) + 10,
    };
  };

  it('rightButtonHeld + selectionBox → 框内 danger（含 BPM）', () => {
    const noteOut = outlinesOf({
      notes: [single(50, 3)],
      rightButtonHeld: true,
      selectionBox: boxAround(3, 51, 3, 49),
    });
    expect(noteOut).toHaveLength(1);
    expect(noteOut[0]!.mode).toBe('danger');

    const { trackBgX, trackBgWidth } = GEO.trackGeometry(VP.scale);
    const y = GEO.virtualToCanvas(0, GEO.noteVirtualY(40, 0, VP.scale, BEAT_DISPLAY), VP).y;
    const bpmBox = { x1: trackBgX - 5, y1: y - 5, x2: trackBgX + trackBgWidth + 5, y2: y + 5 };
    const bpmOut = outlinesOf({
      notes: [{ type: 'BPM', beat: 40, bpm: 120 } as ChartNote],
      rightButtonHeld: true,
      selectionBox: bpmBox,
    });
    expect(bpmOut).toHaveLength(1);
    expect(bpmOut[0]!.mode).toBe('danger');
  });

  it('仅 rightButtonHeld 无框 → 仍只红 hover', () => {
    const hover = { kind: 'note' as const, noteIndex: 0 };
    const held = outlinesOf({ notes: [single(50, 3)], hover, rightButtonHeld: true });
    expect(held).toHaveLength(1);
    expect(held[0]!.mode).toBe('danger');
    const noHover = outlinesOf({ notes: [single(50, 3)], rightButtonHeld: true });
    expect(noHover).toHaveLength(0);
  });
});

// ---------------- issue 89：删除持工具态 → 选区整体转 danger ----------------
// 用户 2026-09-11：非删除工具下框选后切到删除工具，选中态应**立刻**变成删除 hover 的效果
// （不必等鼠标悬停）；切回非删除工具恢复浅黄选中。核心 = "删除态这一状态本身"驱动颜色。
describe('删除持工具态下选区整体转 danger（issue 89）', () => {
  it('删除态 + 有选区 + 无 hover → 全部 danger（修复前是 selected）', () => {
    const out = outlinesOf({
      notes: [single(50), single(51)],
      select: [{ kind: 'note', noteIndex: 0 }, { kind: 'note', noteIndex: 1 }],
      armedTool: 'delete',
    });
    expect(out).toHaveLength(2);
    expect(out.every(o => o.mode === 'danger')).toBe(true);
  });

  it('删除态 + 选区含滑条（结点 + 段）→ 全部 danger', () => {
    const out = outlinesOf({
      notes: [slide([{ lane: 0, beat: 10 }, { lane: 3, beat: 12 }, { lane: 6, beat: 14 }])],
      select: [{ kind: 'note', noteIndex: 0 }],
      armedTool: 'delete',
    });
    expect(out).toHaveLength(5); // 3 结点 rect + 2 段 quad
    expect(out.every(o => o.mode === 'danger')).toBe(true);
  });

  it('切回非删除工具 → 选区回落 selected（回归）', () => {
    for (const tool of [null, 'single', 'mirror', 'slide', 'bpm', 'paste']) {
      const out = outlinesOf({
        notes: [single(50)],
        select: [{ kind: 'note', noteIndex: 0 }],
        armedTool: tool,
      });
      expect(out).toHaveLength(1);
      expect(out[0]!.mode, `工具 ${String(tool)} 下应为 selected`).toBe('selected');
    }
  });

  it('右键按住 + 有选区 + 无 hover → 仍 selected（只有光标下那一个转 danger，回归 issue 74）', () => {
    const out = outlinesOf({
      notes: [single(50)],
      select: [{ kind: 'note', noteIndex: 0 }],
      rightButtonHeld: true,
    });
    expect(out).toHaveLength(1);
    expect(out[0]!.mode).toBe('selected');
  });

  it('issue 63 回归：时间原点之前的音符与滑条结点/全负段不产生选中描边', () => {
    const geometry = new ChartGeometry([{ beat: 4, bpm: 120 }], { endBeat: 40 }, SURFACE);
    const viewport = { scrollX: 0, scrollY: geometry.chartEndVirtualY, scale: 1, virtualWidth: 0, virtualHeight: 0 };
    const notes: ChartNote[] = [
      single(1, 2),
      slide([{ lane: 1, beat: 0 }, { lane: 1, beat: 2 }]), // 全在原点前
      slide([{ lane: 5, beat: 2 }, { lane: 5, beat: 6 }]), // 跨原点：只画结点 1 + 段 0
    ];
    const rc = {
      geometry, viewport, surface: SURFACE, dpr: 1, beatDisplay: BEAT_DISPLAY, chartEndBeat: 40, notes,
      selectedItems: [{ kind: 'note', noteIndex: 0 }, { kind: 'note', noteIndex: 1 }, { kind: 'note', noteIndex: 2 }],
      selectionBox: null, slideBuffer: null, hoverPos: null, hoverItem: null, clipboard: [], markerSeconds: null,
      armedTool: null, rightButtonHeld: false,
      spriteIcon: { render: () => undefined, renderDecorator: () => undefined },
      noteIcons: ICONS,
      display: { noteSize: 1, slideOpacity: 1, simultaneousClickLines: false, colorAssist: false },
    } as unknown as RenderCtx;
    const c = makeCoords(geometry, viewport, BEAT_DISPLAY, notes);
    const out = collectSelectionOutlines(c, rc, notes.map((note, index) => ({ note, index })));
    // notes[0]、notes[1] 全部跳过；notes[2] 只保留 beat 6 结点（rect）与跨原点段（quad）
    expect(out.map(o => o.shape)).toEqual(['rect', 'quad']);
  });
});

// ---------------- issue 274：右键按住命中选区内音符 → 整片选区转 danger ----------------
// 执行侧 commitRightUp → resolveActionTargets 在命中属于选区时删**整片选区**（issue 88），
// 渲染侧必须同源预告：右键按住未起框、且 hover 命中选区内对象（含 `{kind:'note'}` 覆盖的滑条子件）
// 时，选区条目全部转 danger；一旦拉出右键框（selectionBox），整片选区语义让位给框删（issue 158）。
describe('右键按住命中选区内音符 → 整片选区转 danger（issue 274）', () => {
  const GEO = new ChartGeometry(bpm120, { endBeat: 100 }, SURFACE);
  const VP = { scrollX: 0, scrollY: 0, scale: 1 };
  const at = (lane: number, beat: number) =>
    GEO.virtualToCanvas(GEO.noteVirtualX(lane), GEO.noteVirtualY(beat, 0, VP.scale, BEAT_DISPLAY), VP);
  const boxTight = (lane: number, beat: number) => {
    const p = at(lane, beat);
    return { x1: p.x - 20, y1: p.y - 20, x2: p.x + 20, y2: p.y + 20 };
  };

  it('右键按住 + hover 选区内音符 → 选区全部 danger（不是只红脚下那一颗）', () => {
    const out = outlinesOf({
      notes: [single(50), single(51)],
      select: [{ kind: 'note', noteIndex: 0 }, { kind: 'note', noteIndex: 1 }],
      hover: { kind: 'note', noteIndex: 0 },
      rightButtonHeld: true,
    });
    expect(out).toHaveLength(2);
    expect(out.every(o => o.mode === 'danger')).toBe(true);
  });

  it('右键按住 + 整条滑条入选 + hover 命中其结点/段 → 滑条全部子件与另一单键都 danger', () => {
    const notes = [
      slide([{ lane: 0, beat: 10 }, { lane: 3, beat: 12 }, { lane: 6, beat: 14 }]),
      single(50),
    ];
    const select = [{ kind: 'note' as const, noteIndex: 0 }, { kind: 'note' as const, noteIndex: 1 }];
    for (const hover of [
      { kind: 'slideNode' as const, noteIndex: 0, connIndex: 1 },
      { kind: 'slideRegion' as const, noteIndex: 0, connIndex: 0 },
    ]) {
      const out = outlinesOf({ notes, select, hover, rightButtonHeld: true });
      expect(out).toHaveLength(6); // 3 结点 rect + 2 段 quad + 1 单键
      expect(out.every(o => o.mode === 'danger'), `hover=${hover.kind}`).toBe(true);
    }
  });

  it('右键按住并已拉出框删 → 框外原选区退回 selected（对齐 issue 158 执行语义）', () => {
    const out = outlinesOf({
      notes: [single(50), single(51)],
      select: [{ kind: 'note', noteIndex: 0 }, { kind: 'note', noteIndex: 1 }],
      hover: { kind: 'note', noteIndex: 0 },
      rightButtonHeld: true,
      selectionBox: boxTight(3, 50), // 只框住 0
    });
    expect(out).toHaveLength(2);
    expect(out[0]!.mode).toBe('danger');   // 框内 0
    expect(out[1]!.mode).toBe('selected'); // 框外 1（松手只删框内）
  });

  it('右键按住 + hover 选区外音符 / BPM 线 → 选区保持 selected，仅命中项 danger', () => {
    const outSingle = outlinesOf({
      notes: [single(50), single(51)],
      select: [{ kind: 'note', noteIndex: 0 }],
      hover: { kind: 'note', noteIndex: 1 },
      rightButtonHeld: true,
    });
    expect(outSingle).toHaveLength(2);
    expect(outSingle[0]!.mode).toBe('selected'); // 选区外命中 → 只删单件
    expect(outSingle[1]!.mode).toBe('danger');

    // BPM 永不进选区 → 右键按在 BPM 线上同样只红那一条线
    const bpm = { type: 'BPM', beat: 40, bpm: 120 } as ChartNote;
    const outBpm = outlinesOf({
      notes: [single(50), bpm],
      select: [{ kind: 'note', noteIndex: 0 }],
      hover: { kind: 'note', noteIndex: 1 },
      rightButtonHeld: true,
    });
    expect(outBpm).toHaveLength(2);
    expect(outBpm[0]!.mode).toBe('selected');
    expect(outBpm[1]!.shape).toBe('line');
    expect(outBpm[1]!.mode).toBe('danger');
  });
});

// issue 278：一旦拉出选框 / 进入拖拽手势，"谁被选中 / 删除"只由选框矩形与既有选区决定，
// 光标擦到的框外对象不能再亮单件 hover / danger。
describe('框选 / 拖拽手势期间屏蔽单件 hover（issue 278）', () => {
  const GEO = new ChartGeometry(bpm120, { endBeat: 100 } , SURFACE);
  const VP = { scrollX: 0, scrollY: 0, scale: 1 };
  const at = (lane: number, beat: number) =>
    GEO.virtualToCanvas(GEO.noteVirtualX(lane), GEO.noteVirtualY(beat, 0, VP.scale, BEAT_DISPLAY), VP);

  it('窄框经过 BPM 线（未横跨全轨）→ BPM 不亮 danger（右键框 / 删除框）', () => {
    const bpm = { type: 'BPM', beat: 40, bpm: 120 } as ChartNote;
    const y = at(3, 40).y;
    const narrowBox = { x1: at(2, 40).x - 40, y1: y - 5, x2: at(4, 40).x + 40, y2: y + 5 };
    const hover = { kind: 'note' as const, noteIndex: 0 };
    expect(outlinesOf({ notes: [bpm], hover, selectionBox: narrowBox, rightButtonHeld: true })).toHaveLength(0);
    expect(outlinesOf({ notes: [bpm], hover, selectionBox: narrowBox, armedTool: 'delete' })).toHaveLength(0);
  });

  it('选框只覆盖滑条段的一半 → 框外段不亮 hover / danger（左键与右键）', () => {
    const s = slide([{ lane: 0, beat: 10 }, { lane: 6, beat: 20 }]);
    const mid = at(3, 15);
    const box = { x1: mid.x - 5, y1: mid.y - 5, x2: mid.x + 5, y2: mid.y + 5 };
    const hover = { kind: 'slideRegion' as const, noteIndex: 0, connIndex: 0 };
    // 左键：copy 态下段本来会亮 hover；右键 / 删除态本来会亮 danger
    expect(outlinesOf({ notes: [s], hover, selectionBox: box, armedTool: 'copy' })).toHaveLength(0);
    expect(outlinesOf({ notes: [s], hover, selectionBox: box, armedTool: 'delete' })).toHaveLength(0);
    expect(outlinesOf({ notes: [s], hover, selectionBox: box, rightButtonHeld: true })).toHaveLength(0);
  });

  it('选框未包住单键中心（只擦到放大后的命中边缘）→ 框外单键不亮 hover', () => {
    const note = single(50, 3);
    const p = at(3, 50);
    const box = { x1: p.x - 40, y1: p.y - 60, x2: p.x + 40, y2: p.y - 20 };
    const hover = { kind: 'note' as const, noteIndex: 0 };
    expect(outlinesOf({ notes: [note], hover, selectionBox: box })).toHaveLength(0);
    expect(outlinesOf({ notes: [note], hover, selectionBox: box, rightButtonHeld: true })).toHaveLength(0);
  });

  it('dragging → 途经未选中音符 / BPM 不闪 hover / danger', () => {
    const hover = { kind: 'note' as const, noteIndex: 0 };
    const bpm = { type: 'BPM', beat: 40, bpm: 120 } as ChartNote;
    expect(outlinesOf({ notes: [single(50)], hover, dragging: true })).toHaveLength(0);
    expect(outlinesOf({ notes: [single(50)], hover, dragging: true, armedTool: 'delete' })).toHaveLength(0);
    expect(outlinesOf({ notes: [bpm], hover, dragging: true, armedTool: 'delete' })).toHaveLength(0);
  });

  it('dragging → 既有选区照常绘制（selected / 删除态 danger）', () => {
    const hover = { kind: 'note' as const, noteIndex: 0 };
    const select = [{ kind: 'note' as const, noteIndex: 0 }];
    const selected = outlinesOf({ notes: [single(50)], select, hover, dragging: true });
    expect(selected).toHaveLength(1);
    expect(selected[0]!.mode).toBe('selected');
    const danger = outlinesOf({ notes: [single(50)], select, dragging: true, armedTool: 'delete' });
    expect(danger).toHaveLength(1);
    expect(danger[0]!.mode).toBe('danger');
  });
});
