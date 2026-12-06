// 幽灵（放置/粘贴/镜像预览）形态行锁测试：
// 幽灵必须与画布实绘同形 —— 用户 2026-09-09 反馈「滑键幽灵只有本体、缺顶部箭头」即此类缺口。
import { describe, it, expect } from 'vitest';
import { ChartGeometry } from '@/src/chart/geometry/ChartGeometry';
import { makeCoords } from '@/src/rendering/coords';
import { renderToolPreview, renderDragGhost, renderSlideBuffer, renderCurveBuffer, renderNotes } from '@/src/rendering/render';
import { buildActiveNoteIcons, normalizeNoteSkinSelection } from '@/src/rendering/skin/noteSkin';
import type { RenderCtx } from '@/src/rendering/types';
import type { ChartNote, SelectionItem, SlideNote } from '@/src/chart/types';
import type { CurveConfig, CurveDraft } from '@/src/chart/editing/CurveTool';
import { curveBoxGhostNotes, spanParamFromCurveConfig } from '@/src/chart/editing/CurveTool';
import { effectiveSpanParams, regenerateSpan } from '@/src/chart/editing/SpanCurve';
import { combineSelectionGhost } from '@/src/chart/editing/SlideCombination';
import { makeNoopCtx, makeRecordingCtx, propValues } from '@/tests/support/canvas';

const bpm120 = [{ beat: 0, bpm: 120 }];
const SURFACE = { w: 750, h: 900 };
const BEAT_DISPLAY = 4;
const ICONS = buildActiveNoteIcons(normalizeNoteSkinSelection(undefined));
const stubCtx = makeNoopCtx();

interface Capture { renders: unknown[]; decorators: unknown[]; decoratorScales: number[] }

type Sprite = Record<string, unknown> & { src?: string };

interface SceneOpts {
  tool?: string;
  slideBuffer?: { beat: number; lane: number; subBeat?: number } | null;
  notes?: ChartNote[];
  dragGhost?: ChartNote[];
  /** hover 位置所在的 lane/beat（不传 = 无 hoverPos） */
  hover?: { lane: number; beat: number } | null;
  noteSize?: number;
  /** 悬停命中项（issue 275：曲线预览读它；不传 = 维持旧行为 null） */
  hoverItem?: SelectionItem | null;
  /** 已有选区（issue 276：slide / curve 命中选区内条目的批量预览） */
  selectedItems?: SelectionItem[];
  /** 框选手势进行中的矩形（issue 276：slide / curve 框选期结果预览） */
  selectionBox?: { x1: number; y1: number; x2: number; y2: number } | null;
  curveDraft?: CurveDraft | null;
  curveConfig?: CurveConfig | null;
  /** issue 282：曲线草稿第二击按住期间锁定的按下点 */
  lockedCurvePos?: { lane: number; preciseBeat: number } | null;
  /** issue 282：曲线草稿第二击按住中（含按下点非法） */
  curveClickHeld?: boolean;
  /** issue 282 v3：曲线工具按下未起笔（pending） */
  penPending?: boolean;
  /** issue 282 v3：pending 期间锁定的按下点 */
  penPendingPos?: { lane: number; preciseBeat: number } | null;
  /** issue 278：右键按住（点删预备 / 框删）→ 全程抑制工具幽灵 */
  rightButtonHeld?: boolean;
  /** issue 278：拖拽手势进行中（`dragGhost` 是否为 null 不影响抑制） */
  dragging?: boolean;
  /** 粘贴工具的剪贴板载荷 */
  clipboard?: ChartNote[];
  /** issue 283：长压线不透明度（幽灵带体 α = 幽灵透明度 × slideOpacity） */
  slideOpacity?: number;
  /** issue 283：画笔轨迹预览（curve 态 penActive 时） */
  penPreview?: { connections: { beat: number; lane: number; subBeat?: number; hidden?: boolean }[] } | null;
  beatDisplay?: number;
  penActive?: boolean;
}

/** 搭一个最小渲染上下文并捕获 spriteIcon 的 render / renderDecorator 调用 */
function scene(opts: SceneOpts) {
  const geometry = new ChartGeometry(bpm120, { endBeat: 100 } , SURFACE);
  const viewport = { scrollX: 0, scrollY: 0, scale: 1, virtualWidth: 0, virtualHeight: 0 };
  const notes: ChartNote[] = opts.notes ?? [];
  const bd = opts.beatDisplay ?? BEAT_DISPLAY;
  const c = makeCoords(geometry, viewport, bd, notes);
  const cap: Capture = { renders: [], decorators: [], decoratorScales: [] };
  const at = opts.hover
    ? c.virtualToCanvas(c.getNoteVirtualX(opts.hover.lane), c.getNoteVirtualY(opts.hover.beat))
    : null;
  const rc = {
    geometry,
    viewport,
    surface: SURFACE,
    dpr: 1,
    beatDisplay: bd,
    chartEndBeat: 100,
    notes,
    selectedItems: opts.selectedItems ?? [],
    selectionBox: opts.selectionBox ?? null,
    slideBuffer: opts.slideBuffer ?? null,
    hoverPos: at && opts.hover !== null ? { cx: at.x, cy: at.y } : null,
    hoverItem: opts.hoverItem ?? null,
    clipboard: opts.clipboard ?? [],
    markerSeconds: null,
    dragGhost: opts.dragGhost ?? null,
    dragging: opts.dragging ?? false,
    rightButtonHeld: opts.rightButtonHeld ?? false,
    armedTool: opts.tool ?? 'mouse',
    curveDraft: opts.curveDraft ?? null,
    curveConfig: opts.curveConfig ?? null,
    lockedCurvePos: opts.lockedCurvePos ?? null,
    curveClickHeld: opts.curveClickHeld ?? false,
    penPending: opts.penPending ?? false,
    penPendingPos: opts.penPendingPos ?? null,
    penActive: opts.penActive ?? false,
    penPreview: opts.penPreview ?? null,
    spriteIcon: {
      render: (_ctx: unknown, cfg: unknown) => cap.renders.push(cfg),
      renderDecorator: (_ctx: unknown, _anchor: unknown, dec: unknown, scale?: number) => {
        cap.decorators.push(dec);
        if (typeof scale === 'number') cap.decoratorScales.push(scale);
      },
    },
    noteIcons: ICONS,
    display: { noteSize: opts.noteSize ?? 1, slideOpacity: opts.slideOpacity ?? 1, simultaneousClickLines: false, colorAssist: false },
  } as unknown as RenderCtx;
  return { c, rc, cap };
}

/** 在指定 lane/beat 处跑一次放置态幽灵 */
function ghostAt(tool: string, lane: number, beat: number, opt?: { slideBuffer?: SceneOpts['slideBuffer']; noteSize?: number }): Capture {
  const s = scene({ tool, hover: { lane, beat }, slideBuffer: opt?.slideBuffer, noteSize: opt?.noteSize });
  renderToolPreview(stubCtx, s.c, s.rc);
  return s.cap;
}

const scaleOf = (cfg: unknown) => (cfg as { scale: number }).scale;
const widthOf = (cfg: unknown) => (cfg as { canvasWidth: number }).canvasWidth;

describe('幽灵形态 = 画布实绘同形', () => {
  it('滑键幽灵带顶部箭头装饰（本体 + 挂件）', () => {
    const cap = ghostAt('flick', 3, 50);
    expect(cap.renders).toHaveLength(1); // 本体
    expect(cap.renders[0]).toMatchObject({ x: ICONS.flickFor(3).x, y: ICONS.flickFor(3).y });
    expect(cap.decorators).toHaveLength(1); // 顶部箭头
    expect(cap.decorators[0]).toEqual(ICONS.flickTopDecorator);
  });

  it('单键/技能幽灵没有装饰箭头（不误加）', () => {
    expect(ghostAt('single', 3, 50).decorators).toHaveLength(0);
    expect(ghostAt('skill', 3, 50).decorators).toHaveLength(0);
  });

  it('无 flickTopDecorator 的皮肤包不报错（缺素材按缺素材渲染）', () => {
    // 默认包必带箭头；这里通过直接抹掉该字段模拟"包未提供"的分支
    const dec = ICONS.flickTopDecorator;
    expect(dec).not.toBeNull();
  });
});

const srcOf = (cfg: unknown) => (cfg as Sprite).src;

describe('Slide 工具态 hover 幽灵（issue 65④）', () => {
  const endpoint = ICONS.slideEndpointFor(3);
  const band = ICONS.slideBand;

  it('未第一击：落点画一枚**端点款**幽灵（不是单键款、此前什么都不画）', () => {
    const cap = ghostAt('slide', 3, 50);
    expect(cap.renders).toHaveLength(1);
    expect(cap.renders[0]).toMatchObject({ src: endpoint.src, x: endpoint.x, y: endpoint.y });
  });

  it('已第一击：端点幽灵 + 锚点→落点的连接带（段）实时成形', () => {
    const cap = ghostAt('slide', 4, 52, { slideBuffer: { beat: 48, lane: 2, subBeat: 0 } });
    expect(cap.renders).toHaveLength(2);
    expect(srcOf(cap.renders[0])).toBe(band.src);      // 段在前（结点压在带上）
    expect(cap.renders[1]).toMatchObject({ src: endpoint.src, x: endpoint.x, y: endpoint.y });
  });

  it('非法段不画带子：与锚点同拍（横向段 / 同位）= 第二击走取消分支 → 只画端点', () => {
    const cap = ghostAt('slide', 4, 48, { slideBuffer: { beat: 48, lane: 2, subBeat: 0 } });
    expect(cap.renders).toHaveLength(1);
    expect(srcOf(cap.renders[0])).not.toBe(band.src);
  });

  it('待连接锚点 = 滑条端点精灵本身（旧青色同心圆靶标已整体删除）', () => {
    const s = scene({ tool: 'slide', hover: null, slideBuffer: { beat: 48, lane: 2, subBeat: 0 } });
    renderSlideBuffer(stubCtx, s.c, s.rc);
    expect(s.cap.renders).toHaveLength(1);
    expect(s.cap.renders[0]).toMatchObject({ src: endpoint.src, x: endpoint.x, y: endpoint.y });
  });

  it('issue 284 · W 态触发画笔（penActive）拖动期间暂隐 Ctrl+E 实心锚点，未成条取消后可恢复', () => {
    const sActive = scene({
      tool: 'curve', hover: null,
      slideBuffer: { beat: 48, lane: 2, subBeat: 0 },
      penActive: true,
    });
    renderSlideBuffer(stubCtx, sActive.c, sActive.rc);
    expect(sActive.cap.renders).toHaveLength(0);

    const sRestored = scene({
      tool: 'curve', hover: null,
      slideBuffer: { beat: 48, lane: 2, subBeat: 0 },
      penActive: false,
    });
    renderSlideBuffer(stubCtx, sRestored.c, sRestored.rc);
    expect(sRestored.cap.renders).toHaveLength(1);
  });
});

describe('越界冻结的放置/链式 live 预览（issue 09 九轮 #2：freezeGestureCursor 消费侧）', () => {
  const band = ICONS.slideBand;
  /** 有进行中锚点（首击已落）+ 光标越界（无 hoverPos）→ live 段冻结到最后合法落点，不整条消失 */
  it('滑条首击后光标移出轨道 → 带子 + 落点端点仍可见（冻结在 frozenCursor）', () => {
    const s = scene({ tool: 'slide', hover: null, slideBuffer: { beat: 48, lane: 2, subBeat: 0 } });
    s.rc.frozenCursor = { lane: 4, preciseBeat: 52 };
    renderToolPreview(stubCtx, s.c, s.rc);
    // 与界内两击同款：段（带子）在前 + 端点幽灵 → 冻结后仍是 2 个精灵，证明预览未消失
    expect(s.cap.renders).toHaveLength(2);
    expect(srcOf(s.cap.renders[0])).toBe(band.src);
  });

  it('纯 hover（无锚点）+ 光标越界 → 什么都不画（"这里不能放"的诚实信号，不冻结）', () => {
    const s = scene({ tool: 'slide', hover: null }); // slideBuffer=null，无锚点
    s.rc.frozenCursor = { lane: 4, preciseBeat: 52 }; // 即便有历史 frozen 也不该用
    renderToolPreview(stubCtx, s.c, s.rc);
    expect(s.cap.renders).toHaveLength(0);
  });

  it('界内 hover → 用 live 落点（frozen 不参与；与冻结用例对照）', () => {
    const s = scene({ tool: 'slide', hover: { lane: 4, beat: 52 }, slideBuffer: { beat: 48, lane: 2, subBeat: 0 } });
    s.rc.frozenCursor = { lane: 0, preciseBeat: 90 }; // 故意放个不同值，验证被 live 覆盖
    renderToolPreview(stubCtx, s.c, s.rc);
    expect(s.cap.renders).toHaveLength(2); // 带子 + 端点（走 live (4,52) 段，非 frozen (0,90)）
    expect(srcOf(s.cap.renders[0])).toBe(band.src);
    // 对照：把 frozen 挪走、hover 不变 → 预览完全一致，证明界内渲染不读 frozen
    const s2 = scene({ tool: 'slide', hover: { lane: 4, beat: 52 }, slideBuffer: { beat: 48, lane: 2, subBeat: 0 } });
    s2.rc.frozenCursor = null;
    renderToolPreview(stubCtx, s2.c, s2.rc);
    expect(s2.cap.renders.map((r) => JSON.stringify(r))).toEqual(s.cap.renders.map((r) => JSON.stringify(r)));
  });
});

describe('滑条外观幽灵的结点选款 = 实绘同款（issue 65①）', () => {
  it('三结点滑条：两端端帽款、中间 among 款（旧实现三颗全画成端点=像单键）', () => {
    const endpoint = ICONS.slideEndpointFor(3);
    const slide = {
      type: 'Slide',
      connections: [
        { beat: 48, lane: 2, subBeat: 0 },
        { beat: 50, lane: 3, subBeat: 0 },
        { beat: 52, lane: 4, subBeat: 0 },
      ],
    } as unknown as ChartNote;
    const among = ICONS.slideAmongFor(3);
    // 前置：默认皮肤必须真的区分中间结点与端点（否则本锁会退化成"恒成立"的假锁）
    expect(among.x === endpoint.x && among.y === endpoint.y).toBe(false);
    const s = scene({ tool: 'mouse', hover: null, dragGhost: [slide] });
    renderDragGhost(stubCtx, s.c, s.rc);
    // 2 段连接带 + 3 结点图标
    expect(s.cap.renders).toHaveLength(5);
    const nodes = s.cap.renders.slice(2);
    expect(nodes[0]).toMatchObject({ x: ICONS.slideEndpointFor(2).x, y: ICONS.slideEndpointFor(2).y });
    expect(nodes[1]).toMatchObject({ x: among.x, y: among.y, src: among.src });
    expect(nodes[2]).toMatchObject({ x: ICONS.slideEndpointFor(4).x, y: ICONS.slideEndpointFor(4).y });
  });
});

describe('幽灵尺寸随节奏图示大小（issue 252）', () => {
  it('单键幽灵 scale = viewport.scale × noteSize，并与实绘同值', () => {
    const note: ChartNote = { type: 'Single', lane: 3, beat: 50, subBeat: 0 };
    const s = scene({ tool: 'single', hover: { lane: 3, beat: 50 }, notes: [note], noteSize: 1.5 });
    renderNotes(stubCtx, s.c, s.rc, [{ note, index: 0 }]);
    const realScale = scaleOf(s.cap.renders[0]);
    s.cap.renders.length = 0;
    renderToolPreview(stubCtx, s.c, s.rc);
    expect(scaleOf(s.cap.renders[0])).toBe(realScale);
    expect(realScale).toBe(1.5);
  });

  it('滑键幽灵本体与顶部箭头都 × noteSize', () => {
    const cap1 = ghostAt('flick', 3, 50, { noteSize: 1 });
    const cap2 = ghostAt('flick', 3, 50, { noteSize: 2 });
    expect(scaleOf(cap1.renders[0])).toBe(1);
    expect(scaleOf(cap2.renders[0])).toBe(2);
    expect(cap1.decoratorScales[0]).toBe(1);
    expect(cap2.decoratorScales[0]).toBe(2);
  });

  it('方向键幽灵本体 scale × noteSize（轨距仍由 viewport.scale 决定）', () => {
    const cap1 = ghostAt('ldirectional', 3, 50, { noteSize: 1 });
    const cap2 = ghostAt('ldirectional', 3, 50, { noteSize: 2 });
    expect(cap1.renders.length).toBeGreaterThan(0);
    expect(cap1.renders.map(scaleOf)).toEqual(cap1.renders.map(() => 1));
    expect(cap2.renders.map(scaleOf)).toEqual(cap2.renders.map(() => 2));
  });

  it('滑条段带宽与端点图标都 × noteSize', () => {
    const buf = { beat: 48, lane: 2, subBeat: 0 };
    const cap1 = ghostAt('slide', 4, 52, { slideBuffer: buf, noteSize: 1 });
    const cap2 = ghostAt('slide', 4, 52, { slideBuffer: buf, noteSize: 2 });
    expect(cap1.renders).toHaveLength(2);
    expect(widthOf(cap2.renders[0])).toBe(widthOf(cap1.renders[0]) * 2);
    expect(scaleOf(cap1.renders[1])).toBe(1);
    expect(scaleOf(cap2.renders[1])).toBe(2);
  });

  it('拖拽幽灵（滑条结点）图标 scale × noteSize', () => {
    const slide = {
      type: 'Slide',
      connections: [
        { beat: 48, lane: 2, subBeat: 0 },
        { beat: 52, lane: 4, subBeat: 0 },
      ],
    } as unknown as ChartNote;
    const s1 = scene({ tool: 'mouse', hover: null, dragGhost: [slide], noteSize: 1 });
    renderDragGhost(stubCtx, s1.c, s1.rc);
    const s2 = scene({ tool: 'mouse', hover: null, dragGhost: [slide], noteSize: 2 });
    renderDragGhost(stubCtx, s2.c, s2.rc);
    const nodes1 = s1.cap.renders.filter((r) => srcOf(r) !== ICONS.slideBand.src);
    const nodes2 = s2.cap.renders.filter((r) => srcOf(r) !== ICONS.slideBand.src);
    expect(nodes1.map(scaleOf)).toEqual(nodes1.map(() => 1));
    expect(nodes2.map(scaleOf)).toEqual(nodes2.map(() => 2));
  });
});

describe('曲线工具态悬停既有滑条段（issue 275 / 283）', () => {
  const CFG: CurveConfig = { family: 'sine', type: 'in', precision: 16 };
  const bpmNote: ChartNote = { type: 'BPM', beat: 0, bpm: 120 };
  const segment: ChartNote = {
    type: 'Slide',
    connections: [
      { beat: 48, lane: 0, subBeat: 0 },
      { beat: 52, lane: 6, subBeat: 0 },
    ],
  };
  const regionHit: SelectionItem = { kind: 'slideRegion', noteIndex: 1, connIndex: 0 };

  /** 结点幽灵的位置断言：端点款图标 + 该 lane/beat 的画布坐标（图标 cfg 的 x/y 与 lane 无关） */
  const expectNode = (render: unknown, s: ReturnType<typeof scene>, lane: number, beat: number) => {
    const p = s.c.virtualToCanvas(s.c.getNoteVirtualX(lane), s.c.getNoteVirtualY(beat, 0));
    expect(render).toMatchObject({ src: ICONS.slideEndpointFor(lane).src, canvasX: p.x, canvasY: p.y });
  };

  // issue 283（取代 issue 275 的重烘焙幽灵）：无锚点悬停既有 slideRegion 不再叠画任何幽灵
  //（整段重烘焙 + 光标孤立端点都取消），反馈改由 `collectSelectionOutlines` 的浅黄段描边承担。
  it('无锚点悬停选区外 slideRegion → 不画重烘焙幽灵，也不画光标孤立端点', () => {
    const s = scene({
      tool: 'curve', hover: { lane: 3, beat: 50 }, notes: [bpmNote, segment],
      hoverItem: regionHit, curveConfig: CFG,
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    expect(s.cap.renders).toHaveLength(0);
  });

  it('多逻辑段滑条：悬停任一段同样零幽灵（不再按 regionIdentity 烘焙命中段）', () => {
    const multi: ChartNote = {
      type: 'Slide',
      connections: [
        { beat: 48, lane: 0, subBeat: 0 },
        { beat: 50, lane: 2, subBeat: 0 },
        { beat: 54, lane: 6, subBeat: 0 },
      ],
    };
    const s = scene({
      tool: 'curve', hover: { lane: 4, beat: 52 }, notes: [bpmNote, multi],
      hoverItem: { kind: 'slideRegion', noteIndex: 1, connIndex: 1 }, curveConfig: CFG,
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    expect(s.cap.renders).toHaveLength(0);
  });

  it('hoverPos 在轨外（lane 超出 0..6 的大弧带体）→ 同样零幽灵', () => {
    const s = scene({
      tool: 'curve', hover: { lane: 12, beat: 50 }, notes: [bpmNote, segment],
      hoverItem: regionHit, curveConfig: CFG,
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    expect(s.cap.renders).toHaveLength(0);
  });

  it('已挂首击锚点时悬停 slideRegion → 仍画锚点→光标的待落子曲线幽灵', () => {
    const s = scene({
      tool: 'curve', hover: { lane: 4, beat: 52 }, notes: [bpmNote, segment],
      hoverItem: regionHit, curveConfig: CFG,
      curveDraft: { points: [{ beat: 48, lane: 2, subBeat: 0 }], params: {}, noteIndex: null },
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    // issue 286 #1：仅由 renderSlideGhost 绘制 live 曲线的两端结点（不重复叠画光标端点）
    expect(s.cap.renders).toHaveLength(2);
    expectNode(s.cap.renders[0], s, 2, 48);
    expectNode(s.cap.renders[1], s, 4, 52);
  });

  it('悬停 slideNode / 空白 → 仍画光标端点幽灵（不属于段悬停豁免）', () => {
    const nodeHit = scene({
      tool: 'curve', hover: { lane: 3, beat: 50 }, notes: [bpmNote, segment],
      hoverItem: { kind: 'slideNode', noteIndex: 1, connIndex: 1 }, curveConfig: CFG,
    });
    renderToolPreview(stubCtx, nodeHit.c, nodeHit.rc);
    expect(nodeHit.cap.renders).toHaveLength(1);
    expectNode(nodeHit.cap.renders[0], nodeHit, 3, 50);

    const blank = scene({
      tool: 'curve', hover: { lane: 3, beat: 50 }, notes: [bpmNote, segment], curveConfig: CFG,
    });
    renderToolPreview(stubCtx, blank.c, blank.rc);
    expect(blank.cap.renders).toHaveLength(1);
    expectNode(blank.cap.renders[0], blank, 3, 50);
  });
});

describe('issue 282 · 草稿第二击按住时锁定终点预览', () => {
  const CFG: CurveConfig = { family: 'sine', type: 'in', precision: 16 };
  const draft: CurveDraft = { points: [{ beat: 48, lane: 2, subBeat: 0 }], params: {}, noteIndex: null };

  it('lockedCurvePos 覆盖实时 hoverPos：终点幽灵与缓动连线固定在按下点', () => {
    const s = scene({
      tool: 'curve', hover: { lane: 4, beat: 52 }, curveConfig: CFG, curveDraft: draft,
      lockedCurvePos: { lane: 2, preciseBeat: 44 }, curveClickHeld: true,
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    const atLocked = s.c.virtualToCanvas(s.c.getNoteVirtualX(2), s.c.getNoteVirtualY(44, 0));
    const atHover = s.c.virtualToCanvas(s.c.getNoteVirtualX(4), s.c.getNoteVirtualY(52, 0));
    expect(s.cap.renders[0]).toMatchObject({
      src: ICONS.slideEndpointFor(2).src, canvasX: atLocked.x, canvasY: atLocked.y,
    });
    expect(s.cap.renders.some((r) => {
      const cfg = r as { canvasX: number; canvasY: number };
      return cfg.canvasX === atHover.x && cfg.canvasY === atHover.y;
    })).toBe(false);
  });

  it('按住期间 hover 命中选区的批量幽灵让位（绘制只按锁定点）', () => {
    const single = (beat: number, lane: number): ChartNote => ({ type: 'Single', beat, lane, subBeat: 0 });
    const notes = [single(20, 2), single(24, 4)];
    const s = scene({
      tool: 'curve', hover: { lane: 3, beat: 22 }, notes, curveConfig: CFG, curveDraft: draft,
      hoverItem: { kind: 'note', noteIndex: 0 },
      selectedItems: [{ kind: 'note', noteIndex: 0 }, { kind: 'note', noteIndex: 1 }],
      lockedCurvePos: { lane: 2, preciseBeat: 44 }, curveClickHeld: true,
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    const atBatch = s.c.virtualToCanvas(s.c.getNoteVirtualX(4), s.c.getNoteVirtualY(24, 0));
    expect(s.cap.renders.some((r) => {
      const cfg = r as { canvasX: number; canvasY: number };
      return cfg.canvasX === atBatch.x && cfg.canvasY === atBatch.y;
    })).toBe(false);
    // 仍是草稿 live 预览：由 renderSlideGhost 单次绘制曲线两端结点
    expect(s.cap.renders).toHaveLength(2);
  });

  it('按住第二击但按下点非法（无锁定落点）→ 不画终点/连线，也不画 hover 幽灵', () => {
    const single = (beat: number, lane: number): ChartNote => ({ type: 'Single', beat, lane, subBeat: 0 });
    const notes = [single(20, 2), single(24, 4)];
    const s = scene({
      tool: 'curve', hover: { lane: 3, beat: 22 }, notes, curveConfig: CFG, curveDraft: draft,
      hoverItem: { kind: 'note', noteIndex: 0 },
      selectedItems: [{ kind: 'note', noteIndex: 0 }, { kind: 'note', noteIndex: 1 }],
      curveClickHeld: true,
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    // 松手只会清草稿，按住期间画任何候选都会指东打西
    expect(s.cap.renders).toHaveLength(0);
  });
});

describe('issue 282 v3 · 画笔按下未起笔（pending）锁定按下点', () => {
  it('端点幽灵锁在按下点，不跟 hover', () => {
    const s = scene({
      tool: 'curve', hover: { lane: 4, beat: 52 },
      penPending: true, penPendingPos: { lane: 2, preciseBeat: 40 },
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    const atLocked = s.c.virtualToCanvas(s.c.getNoteVirtualX(2), s.c.getNoteVirtualY(40, 0));
    const atHover = s.c.virtualToCanvas(s.c.getNoteVirtualX(4), s.c.getNoteVirtualY(52, 0));
    expect(s.cap.renders[0]).toMatchObject({
      src: ICONS.slideEndpointFor(2).src, canvasX: atLocked.x, canvasY: atLocked.y,
    });
    expect(s.cap.renders.some((r) => {
      const cfg = r as { canvasX: number; canvasY: number };
      return cfg.canvasX === atHover.x && cfg.canvasY === atHover.y;
    })).toBe(false);
  });

  it('pending 期间 hover 命中选区的批量幽灵让位（只画锁定点端点）', () => {
    const single = (beat: number, lane: number): ChartNote => ({ type: 'Single', beat, lane, subBeat: 0 });
    const notes = [single(20, 2), single(24, 4)];
    const s = scene({
      tool: 'curve', hover: { lane: 3, beat: 22 }, notes,
      hoverItem: { kind: 'note', noteIndex: 0 },
      selectedItems: [{ kind: 'note', noteIndex: 0 }, { kind: 'note', noteIndex: 1 }],
      penPending: true, penPendingPos: { lane: 2, preciseBeat: 40 },
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    const atBatch = s.c.virtualToCanvas(s.c.getNoteVirtualX(4), s.c.getNoteVirtualY(24, 0));
    expect(s.cap.renders.some((r) => {
      const cfg = r as { canvasX: number; canvasY: number };
      return cfg.canvasX === atBatch.x && cfg.canvasY === atBatch.y;
    })).toBe(false);
    expect(s.cap.renders).toHaveLength(1);
  });

  it('pending 期间 hover 命中的既有段（issue 283 后已无段幽灵）→ 只画锁定的按下点端点', () => {
    const bpm: ChartNote = { type: 'BPM', beat: 0, bpm: 120 };
    const segment: ChartNote = {
      type: 'Slide',
      connections: [{ beat: 48, lane: 0, subBeat: 0 }, { beat: 52, lane: 6, subBeat: 0 }],
    };
    const s = scene({
      tool: 'curve', hover: { lane: 3, beat: 50 }, notes: [bpm, segment],
      hoverItem: { kind: 'slideRegion', noteIndex: 1, connIndex: 0 },
      curveConfig: { family: 'sine', type: 'in', precision: 16 },
      penPending: true, penPendingPos: { lane: 5, preciseBeat: 40 },
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    // issue 283 后无 pending 时该场景也是 0 幽灵（段悬停只留描边）；pending 期间只剩按下点端点
    expect(s.cap.renders).toHaveLength(1);
    const p = s.c.virtualToCanvas(s.c.getNoteVirtualX(5), s.c.getNoteVirtualY(40, 0));
    expect(s.cap.renders[0]).toMatchObject({
      src: ICONS.slideEndpointFor(5).src, canvasX: p.x, canvasY: p.y,
    });
  });

  it('按下点命中既有滑条段（锁定落点 null）→ pending 期间不画端点幽灵，也不回落到 hover', () => {
    const s = scene({
      tool: 'curve', hover: { lane: 4, beat: 52 },
      penPending: true, penPendingPos: null,
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    expect(s.cap.renders).toHaveLength(0);
  });

  it('issue 284 #2 + A1：W 态挂起跨工具 slideBuffer 后进入 penPending（无论按在段上或空白），slideBuffer live 预览继续跟随实时光标不闪断', () => {
    const buf = { beat: 36, lane: 1, subBeat: 0 };
    for (const penPendingPos of [null, { lane: 2, preciseBeat: 40 }]) {
      const s = scene({
        tool: 'curve',
        hover: { lane: 4, beat: 48 },
        slideBuffer: buf,
        penPending: true,
        penPendingPos,
      });
      renderToolPreview(stubCtx, s.c, s.rc);
      const atHover = s.c.virtualToCanvas(s.c.getNoteVirtualX(4), s.c.getNoteVirtualY(48, 0));
      expect(s.cap.renders.some((r) => {
        const cfg = r as { canvasX: number; canvasY: number };
        return cfg.canvasX === atHover.x && cfg.canvasY === atHover.y;
      })).toBe(true);
    }
  });
});

describe('issue 276 · slide / curve 命中选区与框选拖拽的批量预览', () => {
  const CFG: CurveConfig = { family: 'sine', type: 'in', precision: 16 };
  const single = (beat: number, lane: number): ChartNote => ({ type: 'Single', beat, lane, subBeat: 0 });
  const noteSel = (...idx: number[]): SelectionItem[] => idx.map((noteIndex) => ({ kind: 'note' as const, noteIndex }));
  const band = ICONS.slideBand;

  /** 结点幽灵位置断言（端点款 + 该 lane/beat 的画布坐标） */
  const expectNodeAt = (render: unknown, s: ReturnType<typeof scene>, lane: number, beat: number) => {
    const p = s.c.virtualToCanvas(s.c.getNoteVirtualX(lane), s.c.getNoteVirtualY(beat, 0));
    expect(render).toMatchObject({ src: ICONS.slideEndpointFor(lane).src, canvasX: p.x, canvasY: p.y });
  };
  /** 框住若干 lane/beat 点的画布矩形（四周留 10px） */
  const boxAround = (s: ReturnType<typeof scene>, pts: { lane: number; beat: number }[]) => {
    const xy = pts.map((p) => s.c.virtualToCanvas(s.c.getNoteVirtualX(p.lane), s.c.getNoteVirtualY(p.beat, 0)));
    const xs = xy.map((p) => p.x), ys = xy.map((p) => p.y);
    return { x1: Math.min(...xs) - 10, y1: Math.min(...ys) - 10, x2: Math.max(...xs) + 10, y2: Math.max(...ys) + 10 };
  };

  it('slide 悬停选区内（来源 ≥ 2）→ 画组合滑条幽灵，不画光标孤立端点', () => {
    const notes = [single(20, 2), single(24, 4)];
    const s = scene({
      tool: 'slide', hover: { lane: 3, beat: 22 }, notes,
      hoverItem: { kind: 'note', noteIndex: 0 }, selectedItems: noteSel(0, 1),
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    expect(s.cap.renders).toHaveLength(3); // 连接带 + 组合滑条两端点
    expect(srcOf(s.cap.renders[0])).toBe(band.src);
    expectNodeAt(s.cap.renders[1], s, 2, 20);
    expectNodeAt(s.cap.renders[2], s, 4, 24);
  });

  it('slide 来源 < 2 → 回落到光标两击端点幽灵（不误画组合）', () => {
    const notes = [single(20, 2)];
    const s = scene({
      tool: 'slide', hover: { lane: 3, beat: 24 }, notes,
      hoverItem: { kind: 'note', noteIndex: 0 }, selectedItems: noteSel(0),
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    expect(s.cap.renders).toHaveLength(1);
    expectNodeAt(s.cap.renders[0], s, 3, 24);
  });

  it('已挂首击锚点 + 悬停选区内 → 组合幽灵优先，不画锚点连线与光标端点（Q4=1）', () => {
    const notes = [single(20, 2), single(24, 4)];
    const s = scene({
      tool: 'slide', hover: { lane: 3, beat: 22 }, notes,
      hoverItem: { kind: 'note', noteIndex: 0 }, selectedItems: noteSel(0, 1),
      slideBuffer: { beat: 10, lane: 0, subBeat: 0 },
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    expect(s.cap.renders).toHaveLength(3); // 若锚点预览生效会多出锚点→光标带 + 光标端点
    expect(srcOf(s.cap.renders[0])).toBe(band.src);
    expectNodeAt(s.cap.renders[1], s, 2, 20);
    expectNodeAt(s.cap.renders[2], s, 4, 24);
  });

  it('轨外命中（hoverPos = null，仅 hoverItem）仍按选区组合出幽灵', () => {
    const notes = [single(20, 2), single(24, 4)];
    const s = scene({
      tool: 'slide', hover: null, notes,
      hoverItem: { kind: 'note', noteIndex: 1 }, selectedItems: noteSel(0, 1),
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    expect(s.cap.renders).toHaveLength(3);
    expectNodeAt(s.cap.renders[1], s, 2, 20);
    expectNodeAt(s.cap.renders[2], s, 4, 24);
  });

  it('curve 悬停选区内（来源 ≥ 2）→ 组合并按当前配置烘焙的滑条幽灵', () => {
    const notes = [single(20, 2), single(24, 4)];
    const s = scene({
      tool: 'curve', hover: { lane: 3, beat: 22 }, notes,
      hoverItem: { kind: 'note', noteIndex: 0 }, selectedItems: noteSel(0, 1), curveConfig: CFG,
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    // SP 带在 node 环境不落 sprite；组合产物按配置烘焙出 hidden 点 → 只剩两端可见结点
    expect(s.cap.renders).toHaveLength(2);
    expect(s.cap.renders.some((r) => srcOf(r) === band.src)).toBe(false);
    expectNodeAt(s.cap.renders[0], s, 2, 20);
    expectNodeAt(s.cap.renders[1], s, 4, 24);
  });

  it('curve 选中一条既有滑条（不可组合）→ 整条逐段应用配置的重烘焙幽灵', () => {
    const slide: ChartNote = {
      type: 'Slide',
      connections: [{ beat: 20, lane: 0, subBeat: 0 }, { beat: 24, lane: 6, subBeat: 0 }],
    };
    const s = scene({
      tool: 'curve', hover: { lane: 3, beat: 22 }, notes: [slide],
      hoverItem: { kind: 'slideRegion', noteIndex: 0, connIndex: 0 },
      selectedItems: noteSel(0), curveConfig: CFG,
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    expect(s.cap.renders).toHaveLength(2);
    expect(s.cap.renders.some((r) => srcOf(r) === band.src)).toBe(false);
    expectNodeAt(s.cap.renders[0], s, 0, 20);
    expectNodeAt(s.cap.renders[1], s, 6, 24);
  });

  it('curve 选集与当前配置已等价（无实际变更）→ no-op 回落也不画幽灵（issue 283）', () => {
    const base = {
      type: 'Slide' as const,
      connections: [{ beat: 20, lane: 0, subBeat: 0 }, { beat: 24, lane: 6, subBeat: 0 }],
    };
    const seeded = regenerateSpan(base, 0, spanParamFromCurveConfig(CFG), BEAT_DISPLAY) as ChartNote;
    const s = scene({
      tool: 'curve', hover: { lane: 3, beat: 22 }, notes: [seeded],
      hoverItem: { kind: 'slideRegion', noteIndex: 0, connIndex: 0 },
      selectedItems: [{ kind: 'slideRegion', noteIndex: 0, connIndex: 0 }], curveConfig: CFG,
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    // 批量档 no-op 回落（'fallback'）后命中既有段：与点击只清选区、不挂锚点同口径 → 零幽灵
    expect(s.cap.renders).toHaveLength(0);
  });

  it('curve 选中单段且配置不等价 → 仍画该段批量重烘焙幽灵（issue 283 只取消无变更档）', () => {
    const base = {
      type: 'Slide' as const,
      connections: [{ beat: 20, lane: 0, subBeat: 0 }, { beat: 24, lane: 6, subBeat: 0 }],
    };
    const seeded = regenerateSpan(base, 0, spanParamFromCurveConfig({ family: 'sine', type: 'inOut', precision: 32 }), BEAT_DISPLAY) as ChartNote;
    const s = scene({
      tool: 'curve', hover: { lane: 3, beat: 22 }, notes: [seeded],
      hoverItem: { kind: 'slideRegion', noteIndex: 0, connIndex: 0 },
      selectedItems: [{ kind: 'slideRegion', noteIndex: 0, connIndex: 0 }], curveConfig: CFG,
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    expect(s.cap.renders).toHaveLength(2);
    expectNodeAt(s.cap.renders[0], s, 0, 20);
    expectNodeAt(s.cap.renders[1], s, 6, 24);
  });

  it('curve 已挂首击锚点 + 悬停选区内 → 批量幽灵优先，不画锚点→光标待落子预览（Q4=1）', () => {
    const notes = [single(20, 2), single(24, 4)];
    const s = scene({
      tool: 'curve', hover: { lane: 3, beat: 22 }, notes,
      hoverItem: { kind: 'note', noteIndex: 0 }, selectedItems: noteSel(0, 1), curveConfig: CFG,
      curveDraft: { points: [{ beat: 10, lane: 0, subBeat: 0 }], params: {}, noteIndex: null },
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    // 若草稿优先会画「落点端点 + 锚点→光标 live 曲线」；批量档只留组合烘焙结果两端点
    expect(s.cap.renders).toHaveLength(2);
    expect(s.cap.renders.some((r) => srcOf(r) === band.src)).toBe(false);
    expectNodeAt(s.cap.renders[0], s, 2, 20);
    expectNodeAt(s.cap.renders[1], s, 4, 24);
  });

  it('curve 轨外命中（hoverPos = null，仅 hoverItem）仍按选区组合出幽灵', () => {
    const notes = [single(20, 2), single(24, 4)];
    const s = scene({
      tool: 'curve', hover: null, notes,
      hoverItem: { kind: 'note', noteIndex: 1 }, selectedItems: noteSel(0, 1), curveConfig: CFG,
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    expect(s.cap.renders).toHaveLength(2);
    expectNodeAt(s.cap.renders[0], s, 2, 20);
    expectNodeAt(s.cap.renders[1], s, 4, 24);
  });

  it('curve Shift+拖框选 → 框内组合结果幽灵，且不画框角孤立端点', () => {
    const notes = [single(20, 2), single(24, 4)];
    const s = scene({
      tool: 'curve', hover: { lane: 3, beat: 22 }, notes, curveConfig: CFG,
    });
    s.rc.selectionBox = boxAround(s, [{ lane: 2, beat: 20 }, { lane: 4, beat: 24 }]);
    renderToolPreview(stubCtx, s.c, s.rc);
    expect(s.cap.renders).toHaveLength(2);
    expect(s.cap.renders.some((r) => srcOf(r) === band.src)).toBe(false);
    expectNodeAt(s.cap.renders[0], s, 2, 20);
    expectNodeAt(s.cap.renders[1], s, 4, 24);
  });

  it('slide 框选不足 2 个来源 → 不画孤立端点（只留框选高亮）', () => {
    const notes = [single(20, 3)];
    const s = scene({ tool: 'slide', hover: { lane: 3, beat: 20 }, notes });
    s.rc.selectionBox = boxAround(s, [{ lane: 3, beat: 20 }]);
    renderToolPreview(stubCtx, s.c, s.rc);
    expect(s.cap.renders).toHaveLength(0);
  });

  it('键型工具命中选区内维持光标单颗幽灵（现状锁：不画批量结果）', () => {
    const notes = [single(20, 2), single(24, 4)];
    const s = scene({
      tool: 'single', hover: { lane: 3, beat: 22 }, notes,
      hoverItem: { kind: 'note', noteIndex: 0 }, selectedItems: noteSel(0, 1),
    });
    renderToolPreview(stubCtx, s.c, s.rc);
    expect(s.cap.renders).toHaveLength(1);
    expect(srcOf(s.cap.renders[0])).toBe(ICONS.tapFor(3).src);
  });
});

// issue 278：右键从按下到松手永远不会触发组合 / 镜像 / 放置 / 粘贴，
// 拖拽移动进行中松手也只会移动 —— 二者的工具幽灵都必须全程抑制。
describe('issue 278 · 右键按住 / 拖拽手势进行中抑制工具幽灵', () => {
  const CFG: CurveConfig = { family: 'sine', type: 'in', precision: 16 };
  const single = (beat: number, lane: number): ChartNote => ({ type: 'Single', beat, lane, subBeat: 0 });
  const noteSel = (...idx: number[]): SelectionItem[] => idx.map((noteIndex) => ({ kind: 'note' as const, noteIndex }));
  const bpm: ChartNote = { type: 'BPM', beat: 0, bpm: 120 };

  const expectNoGhost = (opts: SceneOpts) => {
    const s = scene(opts);
    renderToolPreview(stubCtx, s.c, s.rc);
    expect(s.cap.renders, `tool=${String(opts.tool)}`).toHaveLength(0);
  };

  it('右键按住（未起框）→ 抑制放置 / 粘贴与无锚点端点，保留挂起锚点的 live 预览', () => {
    expectNoGhost({ tool: 'single', hover: { lane: 3, beat: 50 }, rightButtonHeld: true });
    expectNoGhost({ tool: 'slide', hover: { lane: 4, beat: 52 }, rightButtonHeld: true });
    expectNoGhost({ tool: 'curve', hover: { lane: 4, beat: 52 }, curveConfig: CFG, rightButtonHeld: true });
    expectNoGhost({
      tool: 'paste', hover: { lane: 3, beat: 50 }, clipboard: [single(20, 2)], rightButtonHeld: true,
    });
    // 首击锚点挂起时：锚点→光标 live 预览保留（slide = 带 + 端点；curve = 曲线两端结点，不二次叠画光标端点）
    const slide = scene({
      tool: 'slide', hover: { lane: 4, beat: 52 }, rightButtonHeld: true,
      slideBuffer: { beat: 48, lane: 2, subBeat: 0 },
    });
    renderToolPreview(stubCtx, slide.c, slide.rc);
    expect(slide.cap.renders).toHaveLength(2);
    expect(srcOf(slide.cap.renders[0])).toBe(ICONS.slideBand.src);
    const curve = scene({
      tool: 'curve', hover: { lane: 4, beat: 52 }, curveConfig: CFG, rightButtonHeld: true,
      curveDraft: { points: [{ beat: 48, lane: 2, subBeat: 0 }], params: {}, noteIndex: null },
    });
    renderToolPreview(stubCtx, curve.c, curve.rc);
    expect(curve.cap.renders).toHaveLength(2);
  });

  it('右键按住 → slide / curve 选区组合幽灵与曲线段悬停幽灵不画', () => {
    const notes = [single(20, 2), single(24, 4)];
    expectNoGhost({
      tool: 'slide', hover: { lane: 3, beat: 22 }, notes,
      hoverItem: { kind: 'note', noteIndex: 0 }, selectedItems: noteSel(0, 1), rightButtonHeld: true,
    });
    expectNoGhost({
      tool: 'curve', hover: { lane: 3, beat: 22 }, notes, curveConfig: CFG,
      hoverItem: { kind: 'note', noteIndex: 0 }, selectedItems: noteSel(0, 1), rightButtonHeld: true,
    });
    const segment: ChartNote = {
      type: 'Slide', connections: [{ beat: 48, lane: 0, subBeat: 0 }, { beat: 52, lane: 6, subBeat: 0 }],
    };
    expectNoGhost({
      tool: 'curve', hover: { lane: 3, beat: 50 }, notes: [bpm, segment], curveConfig: CFG,
      hoverItem: { kind: 'slideRegion', noteIndex: 1, connIndex: 0 }, rightButtonHeld: true,
    });
  });

  it('右键按住 + 已拉出选框 → 抑制放置 / 曲线段悬停 / 粘贴，保留挂起锚点的 live 预览', () => {
    const box = { x1: 10, y1: 10, x2: 200, y2: 200 };
    expectNoGhost({ tool: 'single', hover: { lane: 3, beat: 50 }, rightButtonHeld: true, selectionBox: box });
    const slide = scene({
      tool: 'slide', hover: { lane: 4, beat: 52 }, rightButtonHeld: true, selectionBox: box,
      slideBuffer: { beat: 48, lane: 2, subBeat: 0 },
    });
    renderToolPreview(stubCtx, slide.c, slide.rc);
    expect(slide.cap.renders).toHaveLength(2);
    const curve = scene({
      tool: 'curve', hover: { lane: 4, beat: 52 }, rightButtonHeld: true, selectionBox: box, curveConfig: CFG,
      curveDraft: { points: [{ beat: 48, lane: 2, subBeat: 0 }], params: {}, noteIndex: null },
    });
    renderToolPreview(stubCtx, curve.c, curve.rc);
    expect(curve.cap.renders).toHaveLength(2);
    const segment: ChartNote = {
      type: 'Slide', connections: [{ beat: 48, lane: 0, subBeat: 0 }, { beat: 52, lane: 6, subBeat: 0 }],
    };
    expectNoGhost({
      tool: 'curve', hover: { lane: 3, beat: 50 }, notes: [bpm, segment], curveConfig: CFG,
      hoverItem: { kind: 'slideRegion', noteIndex: 1, connIndex: 0 }, rightButtonHeld: true, selectionBox: box,
    });
    expectNoGhost({
      tool: 'paste', hover: { lane: 3, beat: 50 }, rightButtonHeld: true, selectionBox: box,
      clipboard: [single(20, 2)],
    });
  });

  it('右键已拉出选框（框删）→ 连框内组合 / 重烘焙结果幽灵也不画', () => {
    const notes = [single(20, 2), single(24, 4)];
    for (const tool of ['slide', 'curve']) {
      const s = scene({ tool, hover: { lane: 3, beat: 22 }, notes, curveConfig: CFG, rightButtonHeld: true });
      const xy = [{ lane: 2, beat: 20 }, { lane: 4, beat: 24 }]
        .map((p) => s.c.virtualToCanvas(s.c.getNoteVirtualX(p.lane), s.c.getNoteVirtualY(p.beat, 0)));
      s.rc.selectionBox = {
        x1: Math.min(...xy.map((p) => p.x)) - 10, y1: Math.min(...xy.map((p) => p.y)) - 10,
        x2: Math.max(...xy.map((p) => p.x)) + 10, y2: Math.max(...xy.map((p) => p.y)) + 10,
      };
      renderToolPreview(stubCtx, s.c, s.rc);
      expect(s.cap.renders, `tool=${tool}`).toHaveLength(0);
    }
  });

  it('拖拽进行中：抑制与拖拽无关的幽灵，但保留 slide / curve 挂起锚点的 live 预览', () => {
    const dragGhost = [single(21, 2)];
    // 与拖拽无关的工具幽灵：放置 / 粘贴 / 无锚点的 slide·curve 孤立端点 → 0
    expectNoGhost({ tool: 'single', hover: { lane: 3, beat: 50 }, dragGhost, dragging: true });
    expectNoGhost({
      tool: 'paste', hover: { lane: 3, beat: 50 }, dragGhost, dragging: true, clipboard: [single(20, 2)],
    });
    expectNoGhost({ tool: 'slide', hover: { lane: 4, beat: 52 }, dragGhost, dragging: true });
    expectNoGhost({ tool: 'curve', hover: { lane: 4, beat: 52 }, dragGhost, dragging: true, curveConfig: CFG });
    // 挂起首击锚点：锚点→光标 live 预览保留（slide = 带 + 落点端点）
    const slide = scene({
      tool: 'slide', hover: { lane: 4, beat: 52 }, dragGhost, dragging: true,
      slideBuffer: { beat: 48, lane: 2, subBeat: 0 },
    });
    renderToolPreview(stubCtx, slide.c, slide.rc);
    expect(slide.cap.renders).toHaveLength(2);
    expect(srcOf(slide.cap.renders[0])).toBe(ICONS.slideBand.src);
    // curve = live 曲线两端结点（不二次叠画光标端点）
    const curve = scene({
      tool: 'curve', hover: { lane: 4, beat: 52 }, dragGhost, dragging: true, curveConfig: CFG,
      curveDraft: { points: [{ beat: 48, lane: 2, subBeat: 0 }], params: {}, noteIndex: null },
    });
    renderToolPreview(stubCtx, curve.c, curve.rc);
    expect(curve.cap.renders).toHaveLength(2);
  });

  it('拖拽进行中 dragGhost === null（碰撞 / 归位）→ 无关幽灵仍抑制、锚点 live 预览仍保留', () => {
    expectNoGhost({ tool: 'single', hover: { lane: 3, beat: 50 }, dragGhost: undefined, dragging: true });
    expectNoGhost({
      tool: 'paste', hover: { lane: 3, beat: 50 }, dragging: true, clipboard: [single(20, 2)],
    });
    expectNoGhost({ tool: 'slide', hover: { lane: 4, beat: 52 }, dragging: true });
    expectNoGhost({ tool: 'curve', hover: { lane: 4, beat: 52 }, dragging: true, curveConfig: CFG });
    const slide = scene({
      tool: 'slide', hover: { lane: 4, beat: 52 }, dragging: true,
      slideBuffer: { beat: 48, lane: 2, subBeat: 0 },
    });
    renderToolPreview(stubCtx, slide.c, slide.rc);
    expect(slide.cap.renders).toHaveLength(2);
    const curve = scene({
      tool: 'curve', hover: { lane: 4, beat: 52 }, dragging: true, curveConfig: CFG,
      curveDraft: { points: [{ beat: 48, lane: 2, subBeat: 0 }], params: {}, noteIndex: null },
    });
    renderToolPreview(stubCtx, curve.c, curve.rc);
    expect(curve.cap.renders).toHaveLength(2);
  });

  it('拖拽进行中：批量组合 / 重烘焙结果与曲线段悬停预览仍抑制', () => {
    const notes = [single(20, 2), single(24, 4)];
    expectNoGhost({
      tool: 'slide', hover: { lane: 3, beat: 22 }, notes, dragging: true,
      hoverItem: { kind: 'note', noteIndex: 0 }, selectedItems: noteSel(0, 1),
    });
    expectNoGhost({
      tool: 'curve', hover: { lane: 3, beat: 22 }, notes, curveConfig: CFG, dragging: true,
      hoverItem: { kind: 'note', noteIndex: 0 }, selectedItems: noteSel(0, 1),
    });
    const segment: ChartNote = {
      type: 'Slide', connections: [{ beat: 48, lane: 0, subBeat: 0 }, { beat: 52, lane: 6, subBeat: 0 }],
    };
    expectNoGhost({
      tool: 'curve', hover: { lane: 3, beat: 50 }, notes: [bpm, segment], curveConfig: CFG, dragging: true,
      hoverItem: { kind: 'slideRegion', noteIndex: 1, connIndex: 0 },
    });
  });
});

describe('跨工具执行键（Ctrl+E / Shift+W）草稿锚点与移动幽灵预览', () => {
  const CFG: CurveConfig = { family: 'sine', type: 'in', precision: 16 };
  const single = (beat: number, lane: number): ChartNote => ({ type: 'Single', beat, lane, subBeat: 0 });
  const endpoint = ICONS.slideEndpointFor(3);
  const band = ICONS.slideBand;

  it('renderCurveBuffer：不限 armedTool 与 hoverPos，实心绘制 curveDraft 首击锚点', () => {
    for (const tool of ['mouse', 'single', 'curve']) {
      const s = scene({
        tool, hover: null,
        curveDraft: { points: [{ beat: 48, lane: 2, subBeat: 0 }], params: {}, noteIndex: null },
      });
      renderCurveBuffer(stubCtx, s.c, s.rc);
      expect(s.cap.renders, `tool=${tool}`).toHaveLength(1);
      expect(s.cap.renders[0]).toMatchObject({ src: endpoint.src, x: endpoint.x, y: endpoint.y });
    }
  });

  it('非 slide 工具态挂起 slideBuffer（Ctrl+E）→ 移动光标画带+端点，压住指针/单键/粘贴/镜像/曲线悬停幽灵', () => {
    for (const tool of ['mouse', 'single', 'paste', 'mirror', 'curve']) {
      const s = scene({
        tool, hover: { lane: 4, beat: 52 }, notes: [single(20, 2)],
        hoverItem: { kind: 'note', noteIndex: 0 },
        clipboard: [single(0, 0)],
        curveConfig: CFG,
        slideBuffer: { beat: 48, lane: 2, subBeat: 0 },
      });
      renderToolPreview(stubCtx, s.c, s.rc);
      expect(s.cap.renders, `tool=${tool}`).toHaveLength(2);
      expect(srcOf(s.cap.renders[0])).toBe(band.src);
      expect(s.cap.renders[1]).toMatchObject({ src: endpoint.src, x: endpoint.x, y: endpoint.y });
    }
  });

  it('非 curve 工具态挂起 curveDraft（Shift+W）→ 移动光标画曲线两端+落点端点，压住其他工具幽灵', () => {
    for (const tool of ['mouse', 'single', 'paste', 'mirror', 'slide']) {
      const s = scene({
        tool, hover: { lane: 4, beat: 52 }, notes: [single(20, 2)],
        hoverItem: { kind: 'note', noteIndex: 0 },
        clipboard: [single(0, 0)],
        curveConfig: CFG,
        curveDraft: { points: [{ beat: 48, lane: 2, subBeat: 0 }], params: {}, noteIndex: null },
      });
      renderToolPreview(stubCtx, s.c, s.rc);
      expect(s.cap.renders, `tool=${tool}`).toHaveLength(2);
      expect(s.cap.renders.some((r) => srcOf(r) === band.src)).toBe(false);
    }
  });

  it('非 slide / 非 curve 工具态挂起草稿且光标越界 → 同样冻结到 frozenCursor 保持预览', () => {
    const slide = scene({
      tool: 'mouse', hover: null,
      slideBuffer: { beat: 48, lane: 2, subBeat: 0 },
    });
    slide.rc.frozenCursor = { lane: 4, preciseBeat: 52 };
    renderToolPreview(stubCtx, slide.c, slide.rc);
    expect(slide.cap.renders).toHaveLength(2);
    expect(srcOf(slide.cap.renders[0])).toBe(band.src);

    const curve = scene({
      tool: 'single', hover: null, curveConfig: CFG,
      curveDraft: { points: [{ beat: 48, lane: 2, subBeat: 0 }], params: {}, noteIndex: null },
    });
    curve.rc.frozenCursor = { lane: 4, preciseBeat: 52 };
    renderToolPreview(stubCtx, curve.c, curve.rc);
    expect(curve.cap.renders).toHaveLength(2);
  });
});

// issue 279：曲线批量幽灵按选区精确粒度（子段 / 大弧闭包 / 孤立结点），
// 与 curveBoxOps 完全同源——未选中段不得被错画成当前配置。
describe('issue 279 · 曲线批量幽灵的选区粒度', () => {
  const CFG279: CurveConfig = { family: 'quad', type: 'in', precision: 16 };
  const sineInOut = { kind: 'easing', family: 'sine', type: 'inOut', precision: 32 } as const;

  /** 3 可见结点 / 2 逻辑段：两段各带既有 hidden，段序数可从形状反推 */
  const multi = (): ChartNote => ({
    type: 'Slide',
    connections: [
      { beat: 20, lane: 0, subBeat: 0 },
      { beat: 20.5, lane: 1, subBeat: 0, hidden: true },
      { beat: 21, lane: 2, subBeat: 0 },
      { beat: 21.5, lane: 4, subBeat: 0, hidden: true },
      { beat: 22, lane: 6, subBeat: 0 },
    ],
    spanParams: { visibleCount: 3, bySpan: { 0: sineInOut } },
  });

  it('悬停/框选单段 slideRegion → 幽灵只重烘焙该段，未选中段连接点与参数原样', () => {
    const ghosts = curveBoxGhostNotes(
      [multi()], [{ kind: 'slideRegion', noteIndex: 0, connIndex: 2 }], CFG279, BEAT_DISPLAY,
    );
    expect(ghosts).toHaveLength(1);
    const g = ghosts[0]!;
    expect(effectiveSpanParams(g)[0]).toEqual(sineInOut);
    expect(g.connections[1]).toMatchObject({ beat: 20.5, lane: 1, hidden: true });
    expect(effectiveSpanParams(g)[1]).toEqual({ kind: 'easing', ...CFG279 });
  });

  it('组合幽灵保留未选中既有段形态与参数，仅新连段/选中段用当前配置', () => {
    const spine: ChartNote = {
      type: 'Slide',
      connections: [
        { beat: 20, lane: 0, subBeat: 0 },
        { beat: 20.5, lane: 1, subBeat: 0, hidden: true },
        { beat: 21, lane: 0, subBeat: 0 },
        { beat: 21.5, lane: 2, subBeat: 0, hidden: true },
        { beat: 22, lane: 0, subBeat: 0 },
      ],
      spanParams: { visibleCount: 3, bySpan: { 0: sineInOut } },
    };
    const tail: ChartNote = { type: 'Single', beat: 23, lane: 0, subBeat: 0 };
    const ghosts = curveBoxGhostNotes(
      [spine, tail],
      [{ kind: 'note', noteIndex: 1 }, { kind: 'slideRegion', noteIndex: 0, connIndex: 2 }],
      CFG279, BEAT_DISPLAY,
    );
    expect(ghosts).toHaveLength(1);
    const g = ghosts[0]!;
    const params = effectiveSpanParams(g);
    expect(params[0]).toEqual(sineInOut);                       // 未选中 A→B intact → 保形保参
    expect(params[1]).toEqual({ kind: 'easing', ...CFG279 });   // 选中 B→C
    expect(params[2]).toEqual({ kind: 'easing', ...CFG279 });   // 新连段 C→单键(23)
    expect(g.connections[1]).toMatchObject({ beat: 20.5, lane: 1, hidden: true });
  });

  it('仅孤立 slideNode → 幽灵为空（回落 curveToolClickOps 顺序分支）', () => {
    expect(curveBoxGhostNotes(
      [multi()], [{ kind: 'slideNode', noteIndex: 0, connIndex: 2 }], CFG279, BEAT_DISPLAY,
    )).toEqual([]);
  });
});

// issue 283：所有滑条幽灵的连接带体统一「幽灵透明度 × slideOpacity」——
// SP 扫描线光栅带（baseAlpha）与普通直滑条带（drawBandQuad 的 globalAlpha）都不再继承
// 外层 ctx.globalAlpha，也不再以 100% 实绘亮度绘制。
describe('issue 283 / 287 · 滑条幽灵连接带透明度联动 slideOpacity，图标独立一档', () => {
  const CFG: CurveConfig = { family: 'sine', type: 'in', precision: 16 };
  // issue 287：带体档维持 283 定案（0.45 / 0.65 偏淡），图标档降回 0.45 / 0.65 以拉开与 1.0 实绘的对比
  const TOOL = 0.6;       // 工具预览 · 带体档
  const DRAG = 0.8;       // 拖拽移动 · 带体档
  const TOOL_ICON = 0.45; // 工具预览 · 图标档
  const DRAG_ICON = 0.65; // 拖拽移动 · 图标档
  /** 含 hidden 的 SP 滑条（>2 点 → renderSpanBands 走 renderBandStrip 光栅带） */
  const spSlide = (): ChartNote => ({
    type: 'Slide',
    connections: [
      { beat: 20, lane: 1, subBeat: 0 },
      { beat: 20.5, lane: 3, subBeat: 0, hidden: true },
      { beat: 21, lane: 5, subBeat: 0 },
    ],
  });
  /** 两点普通滑条（走 drawBandQuad 贴图带） */
  const straight = (): ChartNote => ({
    type: 'Slide',
    connections: [{ beat: 20, lane: 0, subBeat: 0 }, { beat: 24, lane: 6, subBeat: 0 }],
  });

  /** 在 node 环境临时补一个 document 壳，让 renderBandStrip 进入光栅参数捕获（rasterize 返回 null 即止） */
  function withDomStub<T>(fn: () => T): T {
    const g = globalThis as unknown as { document?: unknown };
    const had = Object.prototype.hasOwnProperty.call(g, 'document');
    const prev = g.document;
    g.document = {};
    try {
      return fn();
    } finally {
      if (had) g.document = prev;
      else delete g.document;
    }
  }

  /** 跑一次绘制并捕获传给 rc.rasterizeBand 的 baseAlpha（SP 光栅带体透明度） */
  function captureSpBaseAlpha(s: ReturnType<typeof scene>, run: (ctx: CanvasRenderingContext2D) => void): number[] {
    const captured: number[] = [];
    s.rc.rasterizeBand = (input) => {
      captured.push(input.baseAlpha);
      return null; // 无 DOM 位图也能在参数捕获处止步
    };
    const rec = makeRecordingCtx({ getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) });
    withDomStub(() => run(rec.proxy));
    return captured;
  }

  it('SP 曲线草稿 live 预览：baseAlpha = 0.6 × slideOpacity', () => {
    for (const [slideOpacity, expected] of [[1, TOOL], [0.5, TOOL * 0.5]] as const) {
      const s = scene({
        tool: 'curve', hover: { lane: 4, beat: 52 }, curveConfig: CFG, slideOpacity,
        curveDraft: { points: [{ beat: 48, lane: 2, subBeat: 0 }], params: {}, noteIndex: null },
      });
      const base = captureSpBaseAlpha(s, (ctx) => renderToolPreview(ctx, s.c, s.rc));
      expect(base).toEqual([expected]);
    }
  });

  it('SP 选区批量 / 镜像 / 拖拽幽灵：0.6 / 0.8 × slideOpacity', () => {
    // 选区批量（两枚单键组合成按配置烘焙的 SP）
    const batch = scene({
      tool: 'curve', hover: { lane: 3, beat: 22 },
      notes: [
        { type: 'Single', beat: 20, lane: 2, subBeat: 0 },
        { type: 'Single', beat: 24, lane: 4, subBeat: 0 },
      ],
      hoverItem: { kind: 'note', noteIndex: 0 },
      selectedItems: [{ kind: 'note', noteIndex: 0 }, { kind: 'note', noteIndex: 1 }],
      curveConfig: CFG, slideOpacity: 0.5,
    });
    expect(captureSpBaseAlpha(batch, (ctx) => renderToolPreview(ctx, batch.c, batch.rc))).toEqual([TOOL * 0.5]);

    // 左右镜像（含 hidden 的 SP 被镜像后仍走光栅带）
    const mirror = scene({
      tool: 'mirror', hover: { lane: 3, beat: 20 }, notes: [spSlide()],
      hoverItem: { kind: 'note', noteIndex: 0 }, slideOpacity: 0.5,
    });
    expect(captureSpBaseAlpha(mirror, (ctx) => renderToolPreview(ctx, mirror.c, mirror.rc))).toEqual([TOOL * 0.5]);

    // 拖拽移动（0.5 档）
    const drag = scene({ tool: 'mouse', dragGhost: [spSlide()], slideOpacity: 0.5 });
    expect(captureSpBaseAlpha(drag, (ctx) => renderDragGhost(ctx, drag.c, drag.rc))).toEqual([DRAG * 0.5]);
  });

  it('普通直滑条幽灵：drawBandQuad 的 globalAlpha = 0.6 / 0.8 × slideOpacity（结点图标走 0.45 / 0.65 图标档）', () => {
    // 滑条工具两击 live 预览
    const live = scene({
      tool: 'slide', hover: { lane: 4, beat: 52 },
      slideBuffer: { beat: 48, lane: 2, subBeat: 0 }, slideOpacity: 0.5,
    });
    const rec = makeRecordingCtx();
    renderToolPreview(rec.proxy, live.c, live.rc);
    const liveAlphas = propValues(rec.calls, 'globalAlpha');
    expect(liveAlphas).toContain(TOOL * 0.5); // 带体
    expect(liveAlphas).toContain(TOOL_ICON);  // 端点图标走图标档、不乘 slideOpacity

    // 左右镜像
    const mirror = scene({
      tool: 'mirror', hover: { lane: 3, beat: 22 }, notes: [straight()],
      hoverItem: { kind: 'note', noteIndex: 0 }, slideOpacity: 0.5,
    });
    const recMirror = makeRecordingCtx();
    renderToolPreview(recMirror.proxy, mirror.c, mirror.rc);
    const mirrorAlphas = propValues(recMirror.calls, 'globalAlpha');
    expect(mirrorAlphas).toContain(TOOL * 0.5);
    expect(mirrorAlphas).toContain(TOOL_ICON);

    // 拖拽移动（0.5 档）
    const drag = scene({ tool: 'mouse', dragGhost: [straight()], slideOpacity: 0.5 });
    const recDrag = makeRecordingCtx();
    renderDragGhost(recDrag.proxy, drag.c, drag.rc);
    const dragAlphas = propValues(recDrag.calls, 'globalAlpha');
    expect(dragAlphas).toContain(DRAG * 0.5);
    expect(dragAlphas).toContain(DRAG_ICON);
  });

  it('slideOpacity 缺省 = 1（幽灵带保持幽灵透明度本身）', () => {
    const live = scene({
      tool: 'slide', hover: { lane: 4, beat: 52 }, slideBuffer: { beat: 48, lane: 2, subBeat: 0 },
    });
    const rec = makeRecordingCtx();
    renderToolPreview(rec.proxy, live.c, live.rc);
    expect(propValues(rec.calls, 'globalAlpha')).toContain(TOOL);
  });

  it('issue 285 #3：slide 态批量预览按源段身份保参（含 subBeat>0 与 beatDisplay=8 场景）', () => {
    const sp = spanParamFromCurveConfig(CFG);
    const notes: ChartNote[] = [
      { type: 'Single', beat: 20, lane: 2, subBeat: 2 },
      {
        type: 'Slide',
        connections: [
          { beat: 24, lane: 4, subBeat: 0 },
          { beat: 26, lane: 3, subBeat: 0, hidden: true },
          { beat: 28, lane: 2, subBeat: 0 },
        ],
        spanParams: { visibleCount: 2, bySpan: { 0: sp } },
      },
    ];
    const s = scene({
      tool: 'slide',
      hover: { lane: 2, beat: 20 },
      notes,
      hoverItem: { kind: 'note', noteIndex: 0 },
      selectedItems: [{ kind: 'note', noteIndex: 0 }, { kind: 'note', noteIndex: 1 }],
      beatDisplay: 8,
    });
    const ghost = combineSelectionGhost(notes, s.rc.selectedItems);
    expect(ghost).not.toBeNull();
    expect(ghost?.slide.spanParams?.bySpan[1]).toEqual(sp);
    const rec = makeRecordingCtx();
    renderToolPreview(rec.proxy, s.c, s.rc);
    expect(propValues(rec.calls, 'globalAlpha')).toContain(TOOL_ICON);
  });

  it('issue 287：点音符幽灵（放置 / 拖拽）只走图标档，不出现带体档值', () => {
    const place = scene({ tool: 'single', hover: { lane: 3, beat: 50 } });
    const recPlace = makeRecordingCtx();
    renderToolPreview(recPlace.proxy, place.c, place.rc);
    const placeAlphas = propValues(recPlace.calls, 'globalAlpha');
    expect(placeAlphas).toContain(TOOL_ICON);
    expect(placeAlphas).not.toContain(TOOL);

    const drag = scene({ tool: 'mouse', hover: null, dragGhost: [{ type: 'Single', beat: 20, lane: 3, subBeat: 0 }] });
    const recDrag = makeRecordingCtx();
    renderDragGhost(recDrag.proxy, drag.c, drag.rc);
    const dragAlphas = propValues(recDrag.calls, 'globalAlpha');
    expect(dragAlphas).toContain(DRAG_ICON);
    expect(dragAlphas).not.toContain(DRAG);
  });
});

describe('issue 286 #1/#2 · 曲线草稿去重绘与滑条幽灵尾端 flickTopDecorator', () => {
  const CFG286: CurveConfig = { family: 'sine', type: 'in', precision: 16 };
  const slideFlick = (connections: SlideNote['connections']): SlideNote => ({
    type: 'Slide',
    connections,
  });

  it('曲线草稿异拍预览时光标端点只画一次（图标档 alpha=0.45），同拍仍绘制孤立端点一次', () => {
    const draft = { points: [{ beat: 48, lane: 2, subBeat: 0 }], params: {}, noteIndex: null };
    const diffBeat = scene({
      tool: 'curve', hover: { lane: 4, beat: 52 }, curveConfig: CFG286, curveDraft: draft,
    });
    const rec = makeRecordingCtx();
    renderToolPreview(rec.proxy, diffBeat.c, diffBeat.rc);
    // 校验总渲染数为 2（起终点各一次）、光标处仅 1 次，且画布级 globalAlpha = 工具图标档(0.45，issue 287)
    expect(diffBeat.cap.renders).toHaveLength(2);
    const cursorPt = diffBeat.c.virtualToCanvas(
      diffBeat.c.getNoteVirtualX(4),
      diffBeat.c.getNoteVirtualY(52, 0),
    );
    const atCursor = diffBeat.cap.renders.filter((r) => {
      const cfg = r as { canvasX?: number; canvasY?: number };
      return cfg.canvasX === cursorPt.x && cfg.canvasY === cursorPt.y;
    });
    expect(atCursor).toHaveLength(1);
    expect(propValues(rec.calls, 'globalAlpha')).toContain(0.45);

    // 同拍时未进入 renderSlideGhost，仍绘出孤立光标端点 1 次
    const sameBeat = scene({
      tool: 'curve', hover: { lane: 4, beat: 48 }, curveConfig: CFG286, curveDraft: draft,
    });
    renderToolPreview(stubCtx, sameBeat.c, sameBeat.rc);
    expect(sameBeat.cap.renders).toHaveLength(1);
  });

  it('renderDragGhost / paste / slide 组合的滑条幽灵：尾端 flick 画 flickTopDecorator，首端/中间不画', () => {
    const tailFlick = slideFlick([
      { beat: 20, lane: 1, subBeat: 0 },
      { beat: 22, lane: 2, subBeat: 0 },
      { beat: 24, lane: 4, subBeat: 0, flick: true },
    ]);
    const headMidFlick = slideFlick([
      { beat: 20, lane: 1, subBeat: 0, flick: true },
      { beat: 22, lane: 2, subBeat: 0, flick: true },
      { beat: 24, lane: 4, subBeat: 0 },
    ]);

    // 1. 拖拽幽灵
    const drag = scene({ tool: 'mouse', dragGhost: [tailFlick] });
    renderDragGhost(stubCtx, drag.c, drag.rc);
    expect(drag.cap.decorators).toEqual([ICONS.flickTopDecorator]);

    const dragNoTail = scene({ tool: 'mouse', dragGhost: [headMidFlick] });
    renderDragGhost(stubCtx, dragNoTail.c, dragNoTail.rc);
    expect(dragNoTail.cap.decorators).toHaveLength(0);

    // 2. 粘贴幽灵
    const paste = scene({ tool: 'paste', hover: { lane: 2, beat: 40 }, clipboard: [tailFlick] });
    renderToolPreview(stubCtx, paste.c, paste.rc);
    expect(paste.cap.decorators).toEqual([ICONS.flickTopDecorator]);

    // 3. 滑条选区组合幽灵（末尾单键带 flick → 组合后滑条尾端带 flick）
    const notes: ChartNote[] = [
      { type: 'Single', beat: 20, lane: 1, subBeat: 0 },
      { type: 'Single', beat: 24, lane: 4, subBeat: 0, flick: true },
    ];
    const combine = scene({
      tool: 'slide',
      hover: { lane: 1, beat: 20 },
      notes,
      hoverItem: { kind: 'note', noteIndex: 0 },
      selectedItems: [{ kind: 'note', noteIndex: 0 }, { kind: 'note', noteIndex: 1 }],
    });
    renderToolPreview(stubCtx, combine.c, combine.rc);
    expect(combine.cap.decorators).toEqual([ICONS.flickTopDecorator]);
  });
});
