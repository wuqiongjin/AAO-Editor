// issue 272 锁测：镜像工具态幽灵预览必须与执行同源（水平镜像 core）且不被放置坐标闸门误拦。
// 旧实现把 mirror 分支放在 `if (!pos) return;` 之后、并用手写拼凑的假幽灵（段只镜像两点、
// 结点一律画成普通单键），导致悬停滑条段/结点、整片选区、框选轨外与长方向键轨外延伸体全失真或消失。
import { describe, it, expect } from 'vitest';
import { ChartGeometry } from '@/src/chart/geometry/ChartGeometry';
import { makeCoords } from '@/src/rendering/coords';
import { renderToolPreview } from '@/src/rendering/render';
import { horizontalMirrorGhostNotes } from '@/src/chart/editing/HorizontalMirror';
import { findItemAt } from '@/src/rendering/hitTest/hitTest';
import { buildActiveNoteIcons, normalizeNoteSkinSelection } from '@/src/rendering/skin/noteSkin';
import type { RenderCtx, SelectionBox } from '@/src/rendering/types';
import type { ChartNote, SelectionItem, SlideNote } from '@/src/chart/types';
import { makeRecordingCtx } from '@/tests/support/canvas';
import { readStripped } from '@/tests/support/source';

const bpm120 = [{ beat: 0, bpm: 120 }];
const SURFACE = { w: 750, h: 900 };
const BEAT_DISPLAY = 4;
const ICONS = buildActiveNoteIcons(normalizeNoteSkinSelection(undefined));

type Sprite = Record<string, unknown> & { src?: string };

interface Capture { renders: Sprite[]; decorators: unknown[] }

interface SceneOpts {
  mirrorMode?: 'horizontal' | 'vertical';
  notes?: ChartNote[];
  selectedItems?: SelectionItem[];
  /** hover 位置（不传 = 无 hoverPos）；lane 可越出 0..6 以覆盖沟槽 / 轨外命中 */
  hover?: { lane: number; beat: number } | null;
  /** 显式传入 hover 命中（null = 已算过且无命中）；不传 = 旧调用方（渲染层兜底 findItemAt） */
  hoverItem?: SelectionItem | null;
  selectionBox?: SelectionBox | null;
  stretchCurveOnNodeDrag?: boolean;
  previewSlideBands?: boolean;
  /** issue 278：右键按住 → 抑制镜像幽灵 */
  rightButtonHeld?: boolean;
  /** issue 278：拖拽手势进行中 → 抑制镜像幽灵 */
  dragging?: boolean;
  /** issue 278：拖拽幽灵载荷（与 dragging 解耦验证） */
  dragGhost?: ChartNote[];
}

function scene(opts: SceneOpts) {
  const geometry = new ChartGeometry(bpm120, { endBeat: 100 }, SURFACE);
  const viewport = { scrollX: 0, scrollY: 0, scale: 1, virtualWidth: 0, virtualHeight: 0 };
  const notes: ChartNote[] = opts.notes ?? [];
  const c = makeCoords(geometry, viewport, BEAT_DISPLAY, notes);
  const cap: Capture = { renders: [], decorators: [] };
  const at = opts.hover
    ? c.virtualToCanvas(c.getNoteVirtualX(opts.hover.lane), c.getNoteVirtualY(opts.hover.beat))
    : null;
  const rc: Record<string, unknown> = {
    geometry,
    viewport,
    surface: SURFACE,
    dpr: 1,
    beatDisplay: BEAT_DISPLAY,
    chartEndBeat: 100,
    notes,
    selectedItems: opts.selectedItems ?? [],
    selectionBox: opts.selectionBox ?? null,
    slideBuffer: null,
    hoverPos: at ? { cx: at.x, cy: at.y } : null,
    clipboard: [],
    markerSeconds: null,
    armedTool: 'mirror',
    mirrorMode: opts.mirrorMode ?? 'horizontal',
    previewSlideBands: opts.previewSlideBands ?? false,
    rightButtonHeld: opts.rightButtonHeld ?? false,
    dragging: opts.dragging ?? false,
    dragGhost: opts.dragGhost ?? null,
    spriteIcon: {
      render: (_ctx: unknown, cfg: unknown) => cap.renders.push(cfg as Sprite),
      renderDecorator: (_ctx: unknown, _anchor: unknown, dec: unknown) => cap.decorators.push(dec),
    },
    noteIcons: ICONS,
    display: {
      noteSize: 1, slideOpacity: 1, simultaneousClickLines: false, colorAssist: false,
      stretchCurveOnNodeDrag: opts.stretchCurveOnNodeDrag,
    },
  };
  if ('hoverItem' in opts) rc.hoverItem = opts.hoverItem;
  return { c, rc: rc as unknown as RenderCtx, cap, geometry, viewport };
}

/** 跑一次镜像预览；返回捕获 + 连接带多边形填充次数（SP 带在 node 下走 previewSlideBands 的 fill） */
function ghost(opts: SceneOpts) {
  const { proxy, calls } = makeRecordingCtx();
  const s = scene(opts);
  renderToolPreview(proxy, s.c, s.rc);
  const fills = calls.filter(([k]) => k === 'fill').length;
  // 带体多边形路径（moveTo/lineTo）：用于验证参数段重烘焙 vs 弦仿射的跟随口径确实被注入
  const path = calls.filter(([k]) => k === 'moveTo' || k === 'lineTo');
  return { ...s, fills, path };
}

/** 把某 lane/beat 的虚拟位置折成画布坐标（框选用） */
function canvasPoint(opts: SceneOpts, lane: number, beat: number) {
  const s = scene({ ...opts, hover: null });
  const p = s.c.virtualToCanvas(s.c.getNoteVirtualX(lane), s.c.getNoteVirtualY(beat));
  return p;
}

const posOf = (opts: SceneOpts, lane: number, beat: number) => canvasPoint(opts, lane, beat);
const canvasXOf = (sprite: Sprite) => sprite.canvasX as number;

/** 默认皮肤各音符共用一张图集 —— 图标身份必须比 atlas 矩形（src + x/y），不能只比 src */
const sameRect = (sprite: Sprite, cfg: { src?: string; x?: number; y?: number }) =>
  sprite.src === cfg.src && sprite.x === cfg.x && sprite.y === cfg.y;

/** 以若干画布点为包围盒造选框（beat 50 的虚拟 Y 远超 900px 渲染面，不能拿整屏当框） */
function boxAround(points: Array<{ x: number; y: number }>): SelectionBox {
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  return {
    x1: Math.min(...xs) - 5,
    y1: Math.min(...ys) - 5,
    x2: Math.max(...xs) + 5,
    y2: Math.max(...ys) + 5,
  };
}

const single = (lane: number, beat: number, extra: Partial<ChartNote> = {}): ChartNote =>
  ({ type: 'Single', lane, beat, subBeat: 0, ...extra }) as ChartNote;

const slide = (conns: Array<{ beat: number; lane: number; hidden?: boolean; flick?: boolean; skill?: boolean }>): SlideNote =>
  ({ type: 'Slide', connections: conns.map((c) => ({ ...c, subBeat: 0 })) }) as SlideNote;

const isBand = (sprite: Sprite) => sprite.src === ICONS.slideBand.src || sprite.src === ICONS.slideBandSp.src;
const isSingleSprite = (sprite: Sprite) =>
  sameRect(sprite, ICONS.tapFor(3)) || sameRect(sprite, ICONS.flickFor(3)) || sameRect(sprite, ICONS.skillFor(3));

describe('issue 272 · 左右翻转悬停滑条（段 / 结点）幽灵与执行同源', () => {
  const normal = slide([
    { beat: 48, lane: 0 },
    { beat: 50, lane: 2 },
    { beat: 52, lane: 5 },
  ]);

  it('悬停普通滑条段：整段两端结点 + among + 连接带（不是一枚孤立蓝单键）', () => {
    const s = ghost({ notes: [normal], hoverItem: { kind: 'slideRegion', noteIndex: 0, connIndex: 1 } });
    const icons = s.cap.renders.filter((r) => !isBand(r));
    expect(icons).toHaveLength(3); // A(0) 原位 + B'(4) + C'(1)
    expect(icons.some(isSingleSprite)).toBe(false);
    const xs = icons.map(canvasXOf);
    expect(xs[0]).toBeCloseTo(posOf({ notes: [normal] }, 0, 48).x, 6);
    expect(xs[1]).toBeCloseTo(posOf({ notes: [normal] }, 4, 50).x, 6);
    expect(xs[2]).toBeCloseTo(posOf({ notes: [normal] }, 1, 52).x, 6);
    expect(sameRect(icons[1]!, ICONS.slideAmongFor(4))).toBe(true);
    expect(s.cap.renders.filter(isBand)).toHaveLength(2); // A-B 原样 + B-C 翻转
  });

  it('悬停 SP 曲线滑条段：整条变形幽灵（hidden 一并翻转），连接带不消失', () => {
    const sp = slide([
      { beat: 48, lane: 1 },
      { beat: 49, lane: 6.5, hidden: true },
      { beat: 52, lane: 5 },
    ]);
    const ghosts = horizontalMirrorGhostNotes([sp], [{ kind: 'slideRegion', noteIndex: 0, connIndex: 0 }], { beatDisplay: BEAT_DISPLAY });
    expect(ghosts).toHaveLength(1);
    const g = ghosts[0] as SlideNote;
    expect(g.connections).toHaveLength(3);
    expect(g.connections.map((c) => c.lane)).toEqual([5, -0.5, 1]);
    const s = ghost({ notes: [sp], hoverItem: { kind: 'slideRegion', noteIndex: 0, connIndex: 0 }, previewSlideBands: true });
    expect(s.fills).toBeGreaterThan(0); // 曲线带体（SP 带）照常输出
    expect(s.cap.renders.some(isSingleSprite)).toBe(false);
    expect(s.cap.renders).toHaveLength(2); // 两端端点图标
  });

  it('悬停滑条端点（单端翻转）：端帽 + 曲线跟随，不是普通蓝单键', () => {
    const sp = slide([
      { beat: 48, lane: 1 },
      { beat: 49, lane: 2, hidden: true },
      { beat: 52, lane: 5 },
    ]);
    const ghosts = horizontalMirrorGhostNotes([sp], [{ kind: 'slideNode', noteIndex: 0, connIndex: 0 }], { beatDisplay: BEAT_DISPLAY });
    expect(ghosts).toHaveLength(1);
    const g = ghosts[0] as SlideNote;
    expect(g.connections[0]!.lane).toBe(5); // 端点翻到对称轨
    expect(g.connections[1]!.lane).not.toBe(2); // 段内 hidden 按新端点跟随重映射（不是留在原轨）
    const s = ghost({ notes: [sp], hoverItem: { kind: 'slideNode', noteIndex: 0, connIndex: 0 } });
    expect(s.cap.renders.some((r) => sameRect(r, ICONS.slideEndpointFor(5)))).toBe(true);
    expect(s.cap.renders.some(isSingleSprite)).toBe(false);
  });

  it('stretchCurveOnNodeDrag 注入幽灵核心：单端 SP 段跟随口径与落子一致', () => {
    const paramSlide = {
      ...slide([
        { beat: 48, lane: 1 },
        { beat: 50, lane: 4, hidden: true },
        { beat: 52, lane: 5 },
      ]),
      spanParams: {
        visibleCount: 2,
        bySpan: { 0: { kind: 'easing', family: 'sine', type: 'in', precision: 16 } },
      },
    } as SlideNote;
    const base = {
      notes: [paramSlide],
      hoverItem: { kind: 'slideNode', noteIndex: 0, connIndex: 0 } as SelectionItem,
      previewSlideBands: true,
    };
    // 默认 = 参数段按新端点重新烘焙保参；开启 = 弦仿射拉伸既有采样点（带体路径逐点不同）
    const rebaked = ghost({ ...base, stretchCurveOnNodeDrag: false });
    const stretched = ghost({ ...base, stretchCurveOnNodeDrag: true });
    expect(rebaked.path.length).toBeGreaterThan(0);
    expect(stretched.path).not.toEqual(rebaked.path);
  });

  it('悬停尾端 flick 结点：保留箭头挂件（端点款覆盖单键款，仅尾端绘制 flickTopDecorator）', () => {
    const flickSlide = slide([
      { beat: 48, lane: 0 },
      { beat: 52, lane: 5, flick: true },
    ]);
    const s = ghost({ notes: [flickSlide], hoverItem: { kind: 'slideNode', noteIndex: 0, connIndex: 0 } });
    expect(s.cap.renders.some((r) => sameRect(r, ICONS.flickFor(5)))).toBe(true);
    expect(s.cap.decorators).toEqual([ICONS.flickTopDecorator]);

    // 首端与中间结点带 flick 时不画顶部箭头挂件（与实绘 renderSlideBody 同口径）
    const nonTailFlickSlide = slide([
      { beat: 48, lane: 0, flick: true },
      { beat: 50, lane: 2, flick: true },
      { beat: 52, lane: 5 },
    ]);
    const nonTail = ghost({ notes: [nonTailFlickSlide], hoverItem: { kind: 'slideNode', noteIndex: 0, connIndex: 0 } });
    expect(nonTail.cap.decorators).toHaveLength(0);
  });

  it('悬停尾端 skill 结点：保留技能键选款', () => {
    const skillSlide = slide([
      { beat: 48, lane: 0 },
      { beat: 52, lane: 5, skill: true },
    ]);
    const s = ghost({ notes: [skillSlide], hoverItem: { kind: 'slideNode', noteIndex: 0, connIndex: 0 } });
    expect(s.cap.renders.some((r) => sameRect(r, ICONS.skillFor(5)))).toBe(true);
  });

  it('悬停多段滑条的中间结点：整条幽灵（相邻段连带变形，不只画被点结点）', () => {
    const s = ghost({
      notes: [normal],
      hoverItem: { kind: 'slideNode', noteIndex: 0, connIndex: 1 },
    });
    const icons = s.cap.renders.filter((r) => !isBand(r));
    expect(icons).toHaveLength(3);
    expect(sameRect(icons[1]!, ICONS.slideAmongFor(4))).toBe(true); // lane 2 → 4
    expect(s.cap.renders.filter(isBand)).toHaveLength(2);
  });
});

describe('issue 272 · 左右翻转悬停已有选区（issue 88 整片预览）', () => {
  it('悬停选区内音符 → 预览整组选区', () => {
    const notes = [single(1, 50), single(5, 51)];
    const s = ghost({
      notes,
      selectedItems: [{ kind: 'note', noteIndex: 0 }, { kind: 'note', noteIndex: 1 }],
      hoverItem: { kind: 'note', noteIndex: 0 },
    });
    expect(s.cap.renders).toHaveLength(2);
    expect(canvasXOf(s.cap.renders[0]!)).toBeCloseTo(posOf({ notes }, 5, 50).x, 6);
    expect(canvasXOf(s.cap.renders[1]!)).toBeCloseTo(posOf({ notes }, 1, 51).x, 6);
  });

  it('整条滑条 {kind:note} 选区：悬停任一子件 → 整条（含首尾悬空 hidden）一起翻', () => {
    const dangling = slide([
      { beat: 47, lane: 7, hidden: true },
      { beat: 48, lane: 1 },
      { beat: 52, lane: 5 },
      { beat: 53, lane: -2, hidden: true },
    ]);
    const ghosts = horizontalMirrorGhostNotes([dangling], [{ kind: 'note', noteIndex: 0 }], { beatDisplay: BEAT_DISPLAY });
    expect(ghosts).toHaveLength(1);
    expect((ghosts[0] as SlideNote).connections.map((c) => c.lane)).toEqual([-1, 5, 1, 8]);
    const s = ghost({
      notes: [dangling],
      selectedItems: [{ kind: 'note', noteIndex: 0 }],
      hoverItem: { kind: 'slideNode', noteIndex: 0, connIndex: 1 },
    });
    expect(s.cap.renders.filter((r) => !isBand(r))).toHaveLength(2); // 只有两个可见端点
  });

  it('悬停选区外音符 → 只预览该单个目标', () => {
    const notes = [single(1, 50), single(5, 51)];
    const s = ghost({
      notes,
      selectedItems: [{ kind: 'note', noteIndex: 0 }],
      hoverItem: { kind: 'note', noteIndex: 1 },
    });
    expect(s.cap.renders).toHaveLength(1);
    expect(canvasXOf(s.cap.renders[0]!)).toBeCloseTo(posOf({ notes }, 1, 51).x, 6);
  });
});

describe('issue 272 · 拖拽框选幽灵（轨外 / 画布外不消失）', () => {
  /** 只包住首尾两个可见端点、弧顶 hidden 鼓出框外的选框 */
  function arcBox(): SelectionBox {
    return boxAround([posOf({}, 1, 48), posOf({}, 5, 52)]);
  }

  it('框选 SP 大弧（弧顶出框）：曲线带 + 两端点幽灵完整，无假 Single 重影', () => {
    const arc = slide([
      { beat: 48, lane: 1 },
      { beat: 49, lane: 6.5, hidden: true },
      { beat: 50, lane: 6.2, hidden: true },
      { beat: 52, lane: 5 },
    ]);
    const s = ghost({ notes: [arc], selectionBox: arcBox(), hoverItem: null, previewSlideBands: true });
    expect(s.cap.renders).toHaveLength(2); // 仅两端端点图标（旧实现叠一枚假 Single）
    expect(s.cap.renders.some(isSingleSprite)).toBe(false);
    expect(s.fills).toBeGreaterThan(0); // 曲线连接带幽灵
  });

  it('左右翻转框选：光标拖出画布（hoverPos = null）框内幽灵照常渲染', () => {
    const notes = [single(1, 50)];
    const s = ghost({ notes, selectionBox: boxAround([posOf({ notes }, 1, 50)]), hoverItem: null });
    expect(s.cap.renders).toHaveLength(1);
    expect(canvasXOf(s.cap.renders[0]!)).toBeCloseTo(posOf({ notes }, 5, 50).x, 6);
  });

  it('上下翻转框选：光标拖出画布（hoverPos = null）框内幽灵照常渲染', () => {
    const notes = [single(2, 48), single(2, 52)];
    const s = ghost({
      notes,
      mirrorMode: 'vertical',
      selectionBox: boxAround([posOf({ notes }, 2, 48), posOf({ notes }, 2, 52)]),
      hoverItem: null,
    });
    expect(s.cap.renders).toHaveLength(2);
    expect(s.cap.renders[0]!.canvasY).toBeCloseTo(posOf({ notes }, 2, 52).y, 6);
    expect(s.cap.renders[1]!.canvasY).toBeCloseTo(posOf({ notes }, 2, 48).y, 6);
  });

  it('第 3 轨自对称直滑条框选：不叠画冗余带体幽灵（半透明带不被压亮）', () => {
    const straight = slide([
      { beat: 48, lane: 3 },
      { beat: 52, lane: 3 },
    ]);
    const s = ghost({
      notes: [straight],
      selectionBox: boxAround([posOf({ notes: [straight] }, 3, 48), posOf({ notes: [straight] }, 3, 52)]),
      previewSlideBands: true,
    });
    expect(s.cap.renders).toHaveLength(0);
    expect(s.fills).toBe(0);
  });

  it('第 3 轨单键框选：保留原地幽灵（悬停反馈）', () => {
    const notes = [single(3, 50)];
    const s = ghost({ notes, selectionBox: boxAround([posOf({ notes }, 3, 50)]) });
    expect(s.cap.renders).toHaveLength(1);
    expect(canvasXOf(s.cap.renders[0]!)).toBeCloseTo(posOf({ notes }, 3, 50).x, 6);
  });
});

describe('issue 272 · 镜像悬停不受 0..6 轨坐标闸门限制', () => {
  const wide: ChartNote = { type: 'RDirectional', lane: 6, beat: 50, subBeat: 0, length: 3 } as ChartNote;

  it('第 6 轨 RDirectional(length=3) 轨外延伸箭体：hoverItem 命中即渲染左右翻转幽灵', () => {
    const base = scene({ notes: [wide], hover: { lane: 8, beat: 50 } });
    const p = base.c.virtualToCanvas(base.c.getNoteVirtualX(8), base.c.getNoteVirtualY(50));
    const hit = findItemAt(p.x, p.y, {
      geometry: base.geometry, viewport: base.viewport, beatDisplay: BEAT_DISPLAY, notes: [wide],
    });
    expect(hit).toEqual({ kind: 'note', noteIndex: 0 });
    const s = ghost({ notes: [wide], hover: { lane: 8, beat: 50 }, hoverItem: hit });
    expect(s.cap.renders.length).toBeGreaterThan(0);
    expect(canvasXOf(s.cap.renders[0]!)).toBeCloseTo(posOf({ notes: [wide] }, 0, 50).x, 6);
  });

  it('同一轨外箭体的上下翻转悬停：无位移单键仍保留原地幽灵', () => {
    const base = scene({ notes: [wide], mirrorMode: 'vertical', hover: { lane: 8, beat: 50 } });
    const p = base.c.virtualToCanvas(base.c.getNoteVirtualX(8), base.c.getNoteVirtualY(50));
    const hit = findItemAt(p.x, p.y, {
      geometry: base.geometry, viewport: base.viewport, beatDisplay: BEAT_DISPLAY, notes: [wide],
    });
    const s = ghost({ notes: [wide], mirrorMode: 'vertical', hover: { lane: 8, beat: 50 }, hoverItem: hit });
    expect(s.cap.renders.length).toBeGreaterThan(0);
  });

  it('光标落在左右沟槽（lane < 0 / >= 7）但框选仍在：左右 / 上下翻转幽灵都不消失', () => {
    const notes = [single(2, 50)];
    const box = boxAround([posOf({ notes }, 2, 50)]);
    for (const mirrorMode of ['horizontal', 'vertical'] as const) {
      for (const lane of [-1, 7]) {
        const s = ghost({ notes, mirrorMode, selectionBox: box, hover: { lane, beat: 50 }, hoverItem: null });
        expect(s.cap.renders).toHaveLength(1);
      }
    }
  });
});

describe('issue 272 · 热路径接线与零全谱拷贝', () => {
  it('hoverItem 已显式传入（含 null）时不再兜底重跑 findItemAt', () => {
    const notes = [single(2, 50)];
    const s = ghost({ notes, hover: { lane: 2, beat: 50 }, hoverItem: null });
    expect(s.cap.renders).toHaveLength(0);
  });

  it('旧调用方未传 hoverItem 时兜底 findItemAt（兼容既有单测）', () => {
    const notes = [single(2, 50)];
    const s = ghost({ notes, hover: { lane: 2, beat: 50 } });
    expect(s.cap.renders).toHaveLength(1);
  });

  it('horizontalMirrorGhostNotes 只遍历目标音符，不复制全谱 notes', () => {
    const src = readStripped('src/chart/editing/HorizontalMirror.ts');
    // 分组核心 + 幽灵出口都不得触碰全谱数组；执行入口的 `[...notes]` 提交拷贝不在本锁范围
    const core = src.slice(src.indexOf('function computeHorizontalMirror'), src.indexOf('function remapSelection'));
    const ghostBody = src.slice(src.indexOf('export function horizontalMirrorGhostNotes'));
    for (const body of [core, ghostBody]) {
      expect(body).not.toMatch(/notes\.(map|filter|slice|flatMap|concat)\(/);
      expect(body).not.toMatch(/\[\s*\.\.\.notes\s*\]/);
      expect(body).not.toMatch(/notes\.forEach/);
    }
  });
});

// issue 278：右键从按下到松手只删不镜像；拖拽移动进行中也只移动 —— 镜像幽灵必须抑制。
describe('issue 278 · 右键 / 拖拽手势抑制镜像幽灵', () => {
  const notes = [single(2, 50)];
  const hit: SelectionItem = { kind: 'note', noteIndex: 0 };
  const box = boxAround([posOf({ notes }, 2, 50)]);

  it('rightButtonHeld（无框悬停）→ 左右 / 上下都不画镜像幽灵', () => {
    for (const mirrorMode of ['horizontal', 'vertical'] as const) {
      const s = ghost({ notes, mirrorMode, hoverItem: hit, rightButtonHeld: true });
      expect(s.cap.renders, mirrorMode).toHaveLength(0);
      expect(s.fills).toBe(0);
    }
  });

  it('rightButtonHeld（已拉出右键选框）→ 左右 / 上下都不画镜像幽灵', () => {
    for (const mirrorMode of ['horizontal', 'vertical'] as const) {
      const s = ghost({ notes, mirrorMode, selectionBox: box, hoverItem: null, rightButtonHeld: true });
      expect(s.cap.renders, mirrorMode).toHaveLength(0);
    }
  });

  it('dragging（dragGhost 非空 / null）→ 左右 / 上下都不画镜像幽灵', () => {
    for (const mirrorMode of ['horizontal', 'vertical'] as const) {
      for (const dragGhost of [[single(3, 50)], undefined]) {
        const s = ghost({ notes, mirrorMode, hoverItem: hit, dragging: true, dragGhost });
        expect(s.cap.renders, `${mirrorMode}/${String(dragGhost)}`).toHaveLength(0);
      }
    }
  });
});
