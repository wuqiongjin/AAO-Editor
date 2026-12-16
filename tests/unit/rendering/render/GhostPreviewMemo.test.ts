// issue 18：幽灵预览单槽记忆化锁测。
// 同稳定输入（光标在选区内微移）复用上一次烘焙结果（下游纯函数只调用一次）；
// notes / items / curveConfig / beatDisplay / stretchCurveOnNodeDrag 任一变化必须重算，
// 且 horizontalMirrorTargets 每帧重建目标数组引用不得导致每帧 miss。
import { describe, it, expect, vi } from 'vitest';
import { ChartGeometry } from '@/src/chart/geometry/ChartGeometry';
import { makeCoords } from '@/src/rendering/coords';
import { renderToolPreview } from '@/src/rendering/toolPreview';
import { buildActiveNoteIcons, normalizeNoteSkinSelection } from '@/src/rendering/skin/noteSkin';
import { makeNoopCtx } from '@/tests/support/canvas';
import type { RenderCtx } from '@/src/rendering/types';
import type { ChartNote, SelectionItem } from '@/src/chart/types';
import type { CurveConfig } from '@/src/chart/editing/CurveTool';

const spies = vi.hoisted(() => ({
  curveBoxGhostNotes: vi.fn(),
  horizontalMirrorGhostNotes: vi.fn(),
  timeMirrorGhostNotes: vi.fn(),
}));

vi.mock('@/src/chart/editing/CurveTool', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/src/chart/editing/CurveTool')>();
  spies.curveBoxGhostNotes.mockImplementation((...args: Parameters<typeof actual.curveBoxGhostNotes>) =>
    actual.curveBoxGhostNotes(...args));
  return { ...actual, curveBoxGhostNotes: spies.curveBoxGhostNotes };
});
vi.mock('@/src/chart/editing/HorizontalMirror', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/src/chart/editing/HorizontalMirror')>();
  spies.horizontalMirrorGhostNotes.mockImplementation((...args: Parameters<typeof actual.horizontalMirrorGhostNotes>) =>
    actual.horizontalMirrorGhostNotes(...args));
  return { ...actual, horizontalMirrorGhostNotes: spies.horizontalMirrorGhostNotes };
});
vi.mock('@/src/chart/editing/TimeMirror', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/src/chart/editing/TimeMirror')>();
  spies.timeMirrorGhostNotes.mockImplementation((...args: Parameters<typeof actual.timeMirrorGhostNotes>) =>
    actual.timeMirrorGhostNotes(...args));
  return { ...actual, timeMirrorGhostNotes: spies.timeMirrorGhostNotes };
});

const bpm120 = [{ beat: 0, bpm: 120 }];
const SURFACE = { w: 750, h: 900 };
const BEAT_DISPLAY = 4;
const ICONS = buildActiveNoteIcons(normalizeNoteSkinSelection(undefined));
const CTX = makeNoopCtx();

const single = (beat: number, lane = 3): ChartNote => ({ type: 'Single', lane, beat, subBeat: 0 } as ChartNote);
const slide = (lane: number, beat: number): ChartNote => ({
  type: 'Slide',
  connections: [
    { lane, beat },
    { lane: (lane + 1) % 7, beat: beat + 1 },
  ],
} as ChartNote);

const CFG_A = {} as CurveConfig;
const CFG_B = {} as CurveConfig;

interface SceneOpts {
  tool: string;
  notes?: ChartNote[];
  selectedItems?: SelectionItem[];
  hoverItem?: SelectionItem | null;
  curveConfig?: CurveConfig | null;
  beatDisplay?: number;
  mirrorMode?: 'horizontal' | 'vertical';
  stretchCurveOnNodeDrag?: boolean;
  hover?: { lane: number; beat: number };
}

function makeScene(opts: SceneOpts) {
  const notes = opts.notes ?? [slide(2, 10), single(10, 4), single(12, 5)];
  const geometry = new ChartGeometry(bpm120, { endBeat: 100 }, SURFACE);
  const viewport = { scrollX: 0, scrollY: 0, scale: 1, virtualWidth: 0, virtualHeight: 0 };
  const bd = opts.beatDisplay ?? BEAT_DISPLAY;
  const c = makeCoords(geometry, viewport, bd, notes);
  const hv = opts.hover ?? { lane: 2, beat: 10 };
  const at = c.virtualToCanvas(c.getNoteVirtualX(hv.lane), c.getNoteVirtualY(hv.beat));
  const rc = {
    geometry,
    viewport,
    surface: SURFACE,
    dpr: 1,
    beatDisplay: bd,
    chartEndBeat: 100,
    notes,
    selectedItems: opts.selectedItems ?? [],
    selectionBox: null,
    slideBuffer: null,
    hoverPos: { cx: at.x, cy: at.y },
    hoverItem: opts.hoverItem ?? null,
    clipboard: [],
    markerSeconds: null,
    armedTool: opts.tool,
    mirrorMode: opts.mirrorMode ?? 'horizontal',
    rightButtonHeld: false,
    dragging: false,
    curveDraft: null,
    curveConfig: opts.curveConfig ?? null,
    spriteIcon: { render: () => undefined, renderDecorator: () => undefined },
    noteIcons: ICONS,
    display: {
      noteSize: 1,
      slideOpacity: 1,
      simultaneousClickLines: false,
      colorAssist: false,
      stretchCurveOnNodeDrag: opts.stretchCurveOnNodeDrag,
    },
  } as unknown as RenderCtx;
  return { c, rc };
}

const run = (s: { c: ReturnType<typeof makeCoords>; rc: RenderCtx }) => renderToolPreview(CTX, s.c, s.rc);

describe('issue 18 · 幽灵预览单槽记忆化', () => {
  it('curve 批量：同稳定输入复用幽灵烘焙；config / beatDisplay / notes / items 变化必重算', () => {
    spies.curveBoxGhostNotes.mockClear();
    const notes = [slide(2, 10), single(10, 4)];
    const selected: SelectionItem[] = [{ kind: 'note', noteIndex: 0 }];
    const s = makeScene({
      tool: 'curve',
      notes,
      selectedItems: selected,
      hoverItem: { kind: 'note', noteIndex: 0 },
      curveConfig: CFG_A,
    });

    run(s);
    run(s);
    expect(spies.curveBoxGhostNotes).toHaveBeenCalledTimes(1);

    // 仅 hoverItem 换成新对象（同内容）→ 仍命中
    s.rc.hoverItem = { kind: 'note', noteIndex: 0 };
    run(s);
    expect(spies.curveBoxGhostNotes).toHaveBeenCalledTimes(1);

    // beatDisplay 变化 → 重算
    s.rc.beatDisplay = BEAT_DISPLAY * 2;
    s.c = makeCoords(s.rc.geometry, s.rc.viewport, s.rc.beatDisplay, s.rc.notes);
    run(s);
    expect(spies.curveBoxGhostNotes).toHaveBeenCalledTimes(2);
    s.rc.beatDisplay = BEAT_DISPLAY;
    s.c = makeCoords(s.rc.geometry, s.rc.viewport, s.rc.beatDisplay, s.rc.notes);

    // curveConfig 引用变化 → 重算
    s.rc.curveConfig = CFG_B;
    run(s);
    expect(spies.curveBoxGhostNotes).toHaveBeenCalledTimes(3);

    // notes 数组引用变化 → 重算
    s.rc.notes = [...notes];
    run(s);
    expect(spies.curveBoxGhostNotes).toHaveBeenCalledTimes(4);

    // 选区条目内容变化 → 重算
    s.rc.selectedItems = [{ kind: 'note', noteIndex: 0 }, { kind: 'note', noteIndex: 1 }];
    s.rc.hoverItem = { kind: 'note', noteIndex: 0 };
    run(s);
    expect(spies.curveBoxGhostNotes).toHaveBeenCalledTimes(5);
  });

  it('horizontal 镜像：horizontalMirrorTargets 每帧重建数组不导致 miss；stretchCurveOnNodeDrag / beatDisplay / notes / items 变化必重算', () => {
    spies.horizontalMirrorGhostNotes.mockClear();
    const notes = [single(10, 2), single(10, 4)];
    const selected: SelectionItem[] = [{ kind: 'note', noteIndex: 0 }, { kind: 'note', noteIndex: 1 }];
    const s = makeScene({
      tool: 'mirror',
      mirrorMode: 'horizontal',
      notes,
      selectedItems: selected,
      hoverItem: { kind: 'note', noteIndex: 0 },
    });

    run(s);
    run(s);
    // 每次 hoverItem 都是新对象（模拟组件 useMemo 随 hoverPos 重算）但语义相同；targets 数组每帧重建
    s.rc.hoverItem = { kind: 'note', noteIndex: 0 };
    run(s);
    expect(spies.horizontalMirrorGhostNotes).toHaveBeenCalledTimes(1);

    s.rc.display = { ...s.rc.display!, stretchCurveOnNodeDrag: true };
    run(s);
    expect(spies.horizontalMirrorGhostNotes).toHaveBeenCalledTimes(2);

    s.rc.beatDisplay = BEAT_DISPLAY * 2;
    s.c = makeCoords(s.rc.geometry, s.rc.viewport, s.rc.beatDisplay, s.rc.notes);
    run(s);
    expect(spies.horizontalMirrorGhostNotes).toHaveBeenCalledTimes(3);
    s.rc.beatDisplay = BEAT_DISPLAY;
    s.c = makeCoords(s.rc.geometry, s.rc.viewport, s.rc.beatDisplay, s.rc.notes);

    s.rc.notes = [...notes];
    s.rc.display = { ...s.rc.display!, stretchCurveOnNodeDrag: true };
    run(s);
    expect(spies.horizontalMirrorGhostNotes).toHaveBeenCalledTimes(4);

    s.rc.selectedItems = [{ kind: 'note', noteIndex: 1 }];
    s.rc.hoverItem = { kind: 'note', noteIndex: 1 };
    run(s);
    expect(spies.horizontalMirrorGhostNotes).toHaveBeenCalledTimes(5);
  });

  it('vertical 镜像同样命中缓存，geometry / mode 变化必重算', () => {
    spies.timeMirrorGhostNotes.mockClear();
    const notes = [single(10, 2), single(12, 4)];
    const selected: SelectionItem[] = [{ kind: 'note', noteIndex: 0 }];
    const s = makeScene({
      tool: 'mirror',
      mirrorMode: 'vertical',
      notes,
      selectedItems: selected,
      hoverItem: { kind: 'note', noteIndex: 0 },
    });
    run(s);
    const fresh = makeScene({
      tool: 'mirror',
      mirrorMode: 'vertical',
      notes,
      selectedItems: selected,
      hoverItem: { kind: 'note', noteIndex: 0 },
    });
    // 另建几何 → 键不同，必重算
    run(fresh);
    // 同场景再跑一次 → 命中
    run(fresh);
    expect(spies.timeMirrorGhostNotes).toHaveBeenCalledTimes(2);
    // 切回原场景 → 键又不同（geometry 引用）→ 重算，但输出与 fresh 等价
    run(s);
    expect(spies.timeMirrorGhostNotes).toHaveBeenCalledTimes(3);
  });

  it('缓存输出与未缓存计算等价：同输入复用同一 ghosts 渲染结果（捕获 sprite 调用一致）', () => {
    const notes = [slide(2, 10), single(10, 4)];
    const selected: SelectionItem[] = [{ kind: 'note', noteIndex: 0 }];
    const renders: unknown[] = [];
    const make = () => makeScene({
      tool: 'curve',
      notes,
      selectedItems: selected,
      hoverItem: { kind: 'note', noteIndex: 0 },
      curveConfig: CFG_A,
    });
    const s1 = make();
    s1.rc.spriteIcon = {
      render: (_ctx: unknown, cfg: unknown) => { renders.push(cfg); },
      renderDecorator: () => undefined,
    } as unknown as RenderCtx['spriteIcon'];
    run(s1);
    const first = renders.slice();
    renders.length = 0;
    run(s1); // 缓存命中
    expect(renders).toEqual(first);
  });
});
