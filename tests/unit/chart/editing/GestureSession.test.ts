// issue 113：进行中手势的序列锁测（node，无 DOM）。
// 接缝 = GestureSession 公开接口 begin → move ×N → end / cancel / onViewportChange。
// 判定表（CanvasGesture / NoteDragging / ToolActionMatrix）本票不碰，此处只锁编排产物 ops。
import { describe, it, expect, vi } from 'vitest';
import { ChartGeometry } from '@/src/chart/geometry/ChartGeometry';
import {
  GestureSession,
  type GestureSessionHost,
  type GestureWorld,
  type GestureEndInput,
} from '@/src/chart/editing/GestureSession';
import { DEFAULT_CURVE_CONFIG, type CurveDraft } from '@/src/chart/editing/CurveTool';
import { buildChainedSlide } from '@/src/chart/editing/SpanCurve';
import { actionOnTargetsOps, resolveActionTargets } from '@/src/chart/editing/ToolActionMatrix';
import { createChartEditingState, commitNotes } from '@/src/chart/editing/ChartEditingState';
import { findItemAt } from '@/src/rendering/hitTest/hitTest';
import type { ChartNote, SlideNote } from '@/src/chart/types';
import type { ViewportState } from '@/src/rendering/types';

const bpm120 = [{ beat: 0, bpm: 120 }];
const SURFACE = { w: 750, h: 900 };
const BEAT_DISPLAY = 4;

const single = (lane: number, beat: number): ChartNote => ({ type: 'Single', lane, beat });
const bpmNote = (beat: number, bpm: number): ChartNote => ({ type: 'BPM', beat, bpm });

function makeGeometry(notes: ChartNote[], chartEndBeat = 100) {
  const geometry = new ChartGeometry(bpm120, { endBeat: chartEndBeat }, SURFACE);
  const viewport: ViewportState = {
    scrollX: 0, scrollY: 0, scale: 1,
    virtualWidth: 0, virtualHeight: 0,
  };
  const at = (lane: number, beat: number, subBeat = 0) =>
    geometry.virtualToCanvas(
      geometry.noteVirtualX(lane),
      geometry.noteVirtualY(beat, subBeat, viewport.scale, BEAT_DISPLAY),
      viewport,
    );
  const virt = (cx: number, cy: number) => geometry.canvasToVirtual(cx, cy, viewport);
  return { geometry, viewport, at, virt, chartEndBeat: geometry.chartEndBeat };
}

function makeHost(now?: () => number) {
  const setCursor = vi.fn();
  const attachWindow = vi.fn();
  const detachWindow = vi.fn();
  const host: GestureSessionHost = { setCursor, attachWindow, detachWindow, ...(now ? { now } : {}) };
  return { host, setCursor, attachWindow, detachWindow };
}

function worldOf(
  notes: ChartNote[],
  extra: Partial<GestureWorld> = {},
): { world: GestureWorld; at: (lane: number, beat: number) => { x: number; y: number }; virt: (cx: number, cy: number) => { x: number; y: number } } {
  const { geometry, viewport, at, virt, chartEndBeat } = makeGeometry(notes);
  const world: GestureWorld = {
    notes,
    selectedItems: [],
    armedTool: null,
    beatDisplay: BEAT_DISPLAY,
    chartEndBeat,
    geometry,
    viewport,
    surface: SURFACE,
    clipboard: [],
    slideBuffer: null,
    curveDraft: null,
    curveConfig: DEFAULT_CURVE_CONFIG,
    lastBpm: 120,
    noteSize: 1,
    hitPlaybackMarker: () => false,
    hitBpmGutter: () => null,
    expandedBpmGroupKey: null,
    ...extra,
  };
  return { world, at, virt };
}

/** 画布坐标里的拍位 y 远大于视口 900px；右键 insideSurface 用这份渲染面。 */
const TALL_SURFACE = { w: 750, h: 40_000 };

function press(session: GestureSession, p: { x: number; y: number }, virt: (cx: number, cy: number) => { x: number; y: number }, extra: Partial<{ button: number; shiftKey: boolean }> = {}) {
  const v = virt(p.x, p.y);
  return session.begin({
    x: p.x, y: p.y, vx: v.x, vy: v.y,
    button: extra.button ?? 0,
    shiftKey: extra.shiftKey ?? false,
  });
}

function up(p: { x: number; y: number }, extra: Partial<GestureEndInput> = {}): GestureEndInput {
  return {
    x: p.x, y: p.y,
    button: 0,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    ...extra,
  };
}

describe('GestureSession · snapshot 出口', () => {
  it('构造时五个渲染镜像均为空闲', () => {
    const { host } = makeHost();
    const s = new GestureSession(host);
    const snap = s.getSnapshot();
    expect(snap.dragGhost).toBeNull();
    expect(snap.penPreview).toBeNull();
    expect(snap.penActive).toBe(false);
    expect(snap.selectionBox).toBeNull();
    expect(snap.rightButtonHeld).toBe(false);
  });

  it('subscribe 在 snapshot 变化时回调', () => {
    const { host } = makeHost();
    const s = new GestureSession(host);
    const { world } = worldOf([bpmNote(0, 120)]);
    s.bindWorld(world);
    const seen: boolean[] = [];
    s.subscribe((snap) => seen.push(snap.rightButtonHeld));
    s.begin({ x: 10, y: 10, vx: 10, vy: 10, button: 2, shiftKey: false });
    expect(seen.at(-1)).toBe(true);
  });
});

describe('GestureSession · 单击通路（不变量 1）', () => {
  it('指针态点空白 → 清选区', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes, {
      selectedItems: [{ kind: 'note', noteIndex: 1 }],
    });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(5, 10);
    press(s, p, virt);
    const r = s.end(up(p));
    expect(r.ops).toEqual([{ t: 'setSelection', items: [] }]);
  });

  it('指针态点音符 → 选中该音符', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(2, 50);
    press(s, p, virt);
    const r = s.end(up(p));
    expect(r.ops).toContainEqual({ t: 'setSelection', items: [{ kind: 'note', noteIndex: 1 }] });
  });

  it('单击播放起点标记 → 不执行动作、不建立音符选区', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes, { hitPlaybackMarker: () => true });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(5, 10);
    press(s, p, virt);
    const r = s.end(up(p));
    expect(r.ops).toEqual([]);
  });

  it('键型工具单击空白 → 放置该键并清选区', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'single' });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(2, 50);
    press(s, p, virt);
    const r = s.end(up(p));
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    expect(setNotes.notes.some((n) => n.type === 'Single' && n.lane === 2 && n.beat === 50)).toBe(true);
    expect(r.ops).toContainEqual({ t: 'setSelection', items: [] });
  });
});

describe('GestureSession · 拖拽阈值 4px（不变量 6）', () => {
  it('位移 <4px 仍走单击，不进入拖拽', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(2, 50);
    press(s, p, virt);
    s.move({ x: p.x + 3, y: p.y });
    expect(s.getSnapshot().dragGhost).toBeNull();
    const r = s.end(up({ x: p.x + 3, y: p.y }));
    expect(r.ops).toContainEqual({ t: 'setSelection', items: [{ kind: 'note', noteIndex: 1 }] });
    expect(r.ops.some((op) => op.t === 'setNotes')).toBe(false);
  });
});

// issue 141：阈值按「按下意图」分档 —— 拖拽/画笔 4px（跟手），框选 8px。
// 4px 时持工具态放音符手一抖就越线 → 松手走 commitBox，那一击的放置被吃掉（用户报的手感问题）。
describe('GestureSession · 框选阈值 8px（issue 141）', () => {
  it('持键型工具空白按下、位移 5px 松手 → 仍按**按下点**放置音符（不是框选）', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'single' });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(3, 60);
    press(s, p, virt);
    s.move({ x: p.x + 5, y: p.y });
    expect(s.getSnapshot().selectionBox).toBeNull();
    const r = s.end(up({ x: p.x + 5, y: p.y }));
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    // 落点必须仍是**按下点** at(3, 60) —— 不是松手位置，也不是被框选吃掉
    const placed = setNotes.notes.find((n) => n.type === 'Single' && n.lane === 3) as { beat: number } | undefined;
    expect(placed?.beat).toBe(60);
    expect(setNotes.notes.filter((n) => n.type === 'Single')).toHaveLength(1);
  });

  it('位移 8px → 进入框选，且不再放置音符', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'single' });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(3, 60);
    press(s, p, virt);
    s.move({ x: p.x + 8, y: p.y });
    expect(s.getSnapshot().selectionBox).not.toBeNull();
    const r = s.end(up({ x: p.x + 8, y: p.y }));
    expect(r.ops.some((op) => op.t === 'setNotes')).toBe(false);
  });

  it('指针态按住音符 → 仍 4px 起手（拖拽不被框选阈值拖迟钝）', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(2, 50);
    press(s, p, virt);
    s.move({ x: p.x + 5, y: p.y });
    // 5px 已被拖拽通路消费 → 走拖拽（有幽灵），不是框选
    expect(s.getSnapshot().selectionBox).toBeNull();
    expect(s.getSnapshot().dragGhost).toBeNull(); // 位移未跨拍 → 幽灵为空，但意图已是拖拽
    s.end(up({ x: p.x + 5, y: p.y }));
  });
});

describe('GestureSession · 拖拽通路（不变量 7 / 8）', () => {
  it('按下快照提交：音符沿拍轴拖一拍后落在新拍', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes);
    const { host, attachWindow, detachWindow } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p0 = at(2, 50);
    const p1 = at(2, 51);
    press(s, p0, virt);
    expect(attachWindow).toHaveBeenCalledTimes(1);
    s.move(p1);
    expect(s.getSnapshot().dragGhost).not.toBeNull();
    const r = s.end(up(p1));
    expect(detachWindow).toHaveBeenCalled();
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    const moved = setNotes.notes.find((n) => n.type === 'Single') as { beat: number; lane: number } | undefined;
    expect(moved?.beat).toBe(51);
    expect(moved?.lane).toBe(2);
  });
});

describe('GestureSession · 框选通路（不变量 5 / 18）', () => {
  it('框选覆盖音符 → 选区含该音符', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(1, 48);
    const b = at(4, 52);
    press(s, a, virt);
    s.move(b);
    expect(s.getSnapshot().selectionBox).not.toBeNull();
    const r = s.end(up(b));
    const sel = r.ops.find((op) => op.t === 'setSelection');
    expect(sel).toEqual({ t: 'setSelection', items: [{ kind: 'note', noteIndex: 1 }] });
  });

  it('滚动后重算：矩形起点锁在虚拟坐标（bug 32）', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(1, 48);
    const b = at(4, 52);
    press(s, a, virt);
    s.move(b);
    const before = s.getSnapshot().selectionBox!;
    const scrolled = { ...world.viewport, scrollY: world.viewport.scrollY + 200 };
    s.bindWorld({ ...world, viewport: scrolled });
    s.onViewportChange(scrolled, world.geometry, world.surface);
    const after = s.getSnapshot().selectionBox!;
    // 起点按虚拟坐标锚定 → 画布 y 随 scrollY 变；光标端是画布坐标且钳在渲染面，滚动不改
    expect(after.y1).not.toBeCloseTo(before.y1, 5);
    expect(after.y2).toBeCloseTo(before.y2, 5);
  });

  it('issue 197：按住原地不动缩放时，不应起框（保持 null），松手安全取消单击（无误触）', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(2, 40);
    press(s, a, virt); // 按住但未移动
    expect(s.getSnapshot().selectionBox).toBeNull();

    // 缩放到 1.5 倍
    const zoomed = { ...world.viewport, scale: 1.5 };
    s.bindWorld({ ...world, viewport: zoomed });
    s.onViewportChange(zoomed, world.geometry, world.surface);

    // 未移动过阈值，缩放后绝不可凭空出现选框
    expect(s.getSnapshot().selectionBox).toBeNull();

    // 方案 1（安全取消）：原地松手，应当 abort click，不触发单击动作（无放置/删除/选区）
    const clickSpy = vi.fn();
    (s as any).clickAt = clickSpy;
    const r = s.end(up(a));
    expect(clickSpy).not.toHaveBeenCalled();
    expect(r.ops).toHaveLength(0);
  });

  it('issue 197：右键按住原地不动缩放时，松手安全取消点删（无误触）', () => {
    const notes = [bpmNote(0, 120), single(2, 40)];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(2, 40);
    press(s, a, virt, { button: 2 });
    expect(s.getSnapshot().selectionBox).toBeNull();

    // 缩放到 1.5 倍
    const zoomed = { ...world.viewport, scale: 1.5 };
    s.bindWorld({ ...world, viewport: zoomed });
    s.onViewportChange(zoomed, world.geometry, world.surface);

    expect(s.getSnapshot().selectionBox).toBeNull();

    // 方案 1（安全取消）：右键松手不执行点删
    const r = s.end(up(a, { button: 2 }));
    expect(r.ops).toHaveLength(0);
  });

  it('issue 197：按住原地不动缩放后，若继续移动拖拽，正常进入框选', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(2, 40);
    press(s, a, virt);
    expect(s.getSnapshot().selectionBox).toBeNull();

    // 缩放到 1.5 倍
    const zoomed = { ...world.viewport, scale: 1.5 };
    s.bindWorld({ ...world, viewport: zoomed });
    s.onViewportChange(zoomed, world.geometry, world.surface);
    expect(s.getSnapshot().selectionBox).toBeNull();

    // 移动超过阈值起框
    const b = { x: a.x + 20, y: a.y + 20 };
    s.move(b);
    expect(s.getSnapshot().selectionBox).not.toBeNull();
  });

  it('issue 197：框选中缩放，起点严格锚定按下时的谱面拍点与轨道，不发生反向形变', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(1, 48);
    const b = at(4, 52);
    press(s, a, virt);
    s.move(b); // 移动拉出选框
    expect(s.getSnapshot().selectionBox).not.toBeNull();

    // 缩放到 1.5 倍
    const zoomed = { ...world.viewport, scale: 1.5 };
    s.bindWorld({ ...world, viewport: zoomed });
    s.onViewportChange(zoomed, world.geometry, world.surface);

    const box = s.getSnapshot().selectionBox!;
    // 计算 a 点在 1.5 倍下的真实画布位置
    const expectedA = world.geometry.virtualToCanvas(
      world.geometry.noteVirtualX(1),
      world.geometry.noteVirtualY(48, 0, zoomed.scale, BEAT_DISPLAY),
      zoomed,
    );

    // 选框起点 x1, y1 必须精确对齐 a 点在新缩放下画布位置
    expect(box.x1).toBeCloseTo(expectedA.x, 1);
    expect(box.y1).toBeCloseTo(expectedA.y, 1);
  });

  it('issue 198：播放推进时（scrollY 减小）进行框选，选框起点不锁死画布顶端（y1 >= 0），且随视口滚动平滑延伸', () => {
    const notes = [bpmNote(0, 120), single(2, 40), single(3, 42)];
    const { world } = worldOf(notes, { surface: TALL_SURFACE });
    const { host } = makeHost();
    const s = new GestureSession(host);

    // 假设初始视口停留在开头（较大 scrollY）
    const initialVp = { ...world.viewport, scrollY: 10000 };
    s.bindWorld({ ...world, viewport: initialVp });

    // 播放向前推进，scrollY 减少至 8000
    const playingVp = { ...world.viewport, scrollY: 8000 };
    s.onViewportChange(playingVp, world.geometry, world.surface);

    // 用户在空白处 (lane 1, beat 38) 按下鼠标开始框选
    const p = world.geometry.virtualToCanvas(
      world.geometry.noteVirtualX(1),
      world.geometry.noteVirtualY(38, 0, playingVp.scale, BEAT_DISPLAY),
      playingVp,
    );
    const v = world.geometry.canvasToVirtual(p.x, p.y, playingVp);
    press(s, p, () => v);

    // 鼠标移动越过 8px
    s.move({ x: p.x + 20, y: p.y + 20 });
    const box1 = s.getSnapshot().selectionBox!;
    expect(box1).not.toBeNull();
    // 选框起点 y1 绝不可因陈旧视口减法飞窜成负数（吸附顶边 y=0）
    expect(box1.y1).toBeGreaterThanOrEqual(0);
    expect(box1.y1).toBeCloseTo(p.y, 1);
    expect(box1.y2).toBeCloseTo(p.y + 20, 1);

    // 播放继续推进，scrollY 再减少 200px
    const playingVp2 = { ...world.viewport, scrollY: 7800 };
    s.onViewportChange(playingVp2, world.geometry, world.surface);

    // 选框应在原地按住不动时随谱面向上推进（画布像素 Y 坐标向下移 200px）而自然延展
    const box2 = s.getSnapshot().selectionBox!;
    expect(box2.y1).toBeCloseTo(p.y + 200, 1);
    expect(box2.y2).toBeCloseTo(p.y + 20, 1);
  });

  it('issue 198：播放推进时框选松手，commitBox 反解出的选区不含陈旧视口跨越的历史音符', () => {
    const notes = [
      bpmNote(0, 120),
      single(2, 5),  // 历史音符（已被播放滚出屏幕）
      single(2, 40), // 目标框选音符
    ];
    const { world } = worldOf(notes, { surface: TALL_SURFACE });
    const { host } = makeHost();
    const s = new GestureSession(host);

    // 1. 播放开始前初始视口停留在谱面较早位置（较大 scrollY = 12000）
    const initialVp = { ...world.viewport, scrollY: 12000 };
    s.bindWorld({ ...world, viewport: initialVp });

    // 2. 播放向前推进至 8000（此时 single(2, 5) 已滚出屏幕，single(2, 40) 进入视口）
    const playingVp1 = { ...world.viewport, scrollY: 8000 };
    s.onViewportChange(playingVp1, world.geometry, world.surface);

    // 在空白处 (lane 1, beat 38) 按下
    const a = world.geometry.virtualToCanvas(
      world.geometry.noteVirtualX(1),
      world.geometry.noteVirtualY(38, 0, playingVp1.scale, BEAT_DISPLAY),
      playingVp1,
    );
    const va = world.geometry.canvasToVirtual(a.x, a.y, playingVp1);
    press(s, a, () => va);

    // 3. 拖拽过程中播放继续推进至 7600
    const playingVp2 = { ...world.viewport, scrollY: 7600 };
    s.onViewportChange(playingVp2, world.geometry, world.surface);

    // 鼠标在当前视口下拖拽到 (lane 3, beat 42) 圈住 single(2, 40)
    const b = world.geometry.virtualToCanvas(
      world.geometry.noteVirtualX(3),
      world.geometry.noteVirtualY(42, 0, playingVp2.scale, BEAT_DISPLAY),
      playingVp2,
    );
    s.move(b);

    // 4. 松手结算
    const r = s.end(up(b));
    const sel = r.ops.find((op) => op.t === 'setSelection');
    expect(sel).toBeDefined();
    if (sel?.t !== 'setSelection') throw new Error('expected setSelection');
    // 只选中了 noteIndex: 2（即 single(2, 40)），绝不因视口脱节漏选或误选历史音符
    expect(sel.items).toEqual([{ kind: 'note', noteIndex: 2 }]);
  });
});

describe('GestureSession · Slide 两击（不变量 10）', () => {
  it('第一击挂锚点，第二击落一条滑条', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'slide' });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(2, 40);
    press(s, a, virt);
    const first = s.end(up(a));
    const buf = first.ops.find((op) => op.t === 'setSlideBuffer');
    expect(buf).toMatchObject({ t: 'setSlideBuffer', point: { beat: 40, lane: 2 } });

    const point = buf && buf.t === 'setSlideBuffer' ? buf.point : null;
    s.bindWorld({ ...world, slideBuffer: point });
    const b = at(4, 48);
    press(s, b, virt);
    const second = s.end(up(b));
    const setNotes = second.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    expect(setNotes.notes.some((n) => n.type === 'Slide')).toBe(true);
  });
});

describe('GestureSession · Esc ②档（不变量 13 / 19）', () => {
  it('取消拖拽：end 不再提交，选区/工具态无 op', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes, {
      selectedItems: [{ kind: 'note', noteIndex: 1 }],
      armedTool: 'single',
    });
    const { host, detachWindow } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p0 = at(2, 50);
    const p1 = at(2, 51);
    press(s, p0, virt);
    s.move(p1);
    const c = s.cancel();
    expect(c.consumed).toBe(true);
    expect(c.ops).toEqual([]);
    expect(detachWindow).toHaveBeenCalled();
    expect(s.getSnapshot().dragGhost).toBeNull();
    const after = s.end(up(p1));
    expect(after.ops).toEqual([]);
    expect(s.getSnapshot().selectionBox).toBeNull();
  });

  it('取消后 move 不再推进幽灵（作废到下一次按下）', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p0 = at(2, 50);
    const p1 = at(2, 51);
    const p2 = at(2, 52);
    press(s, p0, virt);
    s.move(p1);
    s.cancel();
    s.move(p2);
    expect(s.getSnapshot().dragGhost).toBeNull();
    expect(s.end(up(p2)).ops).toEqual([]);
  });

  it('无进行中手势时 cancel 不消费', () => {
    const { world } = worldOf([bpmNote(0, 120)]);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    expect(s.cancel().consumed).toBe(false);
    expect(s.escapeGestureFlags()).toEqual({
      pen: false, drag: false, box: false, rightHeld: false,
    });
  });

  it('按下未抬起时 escapeGestureFlags.box 为真，cancel 仍只消费手势', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    press(s, at(2, 50), virt);
    expect(s.escapeGestureFlags().box).toBe(true);
    expect(s.cancel().consumed).toBe(true);
    expect(s.escapeGestureFlags()).toEqual({
      pen: false, drag: false, box: false, rightHeld: false,
    });
  });
});

describe('GestureSession · 画笔编排（issue 282 v3：200ms arm + 8px 确认 / 24px 大位移旁路）', () => {
  const anchorDraft = {
    t: 'setCurveBuffer' as const,
    draft: { points: [{ beat: 40, lane: 2, subBeat: 0 }], params: {}, noteIndex: null },
  };

  it('快速小拖（<200ms 且 <24px 欧氏）不起画笔：pending 锁按下点，松手按按下点单击挂锚点', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, {
      armedTool: 'curve',
      selectedItems: [{ kind: 'note', noteIndex: 0 }],
    });
    const { host } = makeHost(() => 0);
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(2, 40);
    const down = press(s, a, virt);
    // 按下 / arm 前都不清选区（Q6 只在真正起笔时清）
    expect(down.ops.some((op) => op.t === 'setSelection')).toBe(false);
    expect(s.getSnapshot().penPending).toBe(true);
    expect(s.getSnapshot().penPendingPos).toEqual({ lane: 2, preciseBeat: 40 });
    // 单轴 20px（欧氏 <24，已跨到第 3 轨）仍 pending，静默采样不发布预览
    const moved = s.move({ x: a.x + 20, y: a.y });
    expect(moved.ops.some((op) => op.t === 'setSelection')).toBe(false);
    expect(s.getSnapshot().penActive).toBe(false);
    expect(s.getSnapshot().penPending).toBe(true);
    expect(s.getSnapshot().penPendingPos).toEqual({ lane: 2, preciseBeat: 40 });
    expect(s.getSnapshot().penPreview).toBeNull();
    // 未起笔松手 = 按按下点（第 2 轨）单击，而不是松手点（第 3 轨）
    const r = s.end(up({ x: a.x + 20, y: a.y }));
    expect(r.ops.some((op) => op.t === 'setNotes')).toBe(false);
    expect(r.ops).toContainEqual(anchorDraft);
  });

  it('按住 ≥200ms arm 后再单轴 8px 起笔 + 清选区；arm 本身不变视觉', () => {
    let now = 0;
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, {
      armedTool: 'curve',
      selectedItems: [{ kind: 'note', noteIndex: 0 }],
    });
    const { host, setCursor } = makeHost(() => now);
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(2, 40);
    press(s, a, virt);
    // 199ms：移动 10px 仍 pending（arm 前的小幅移动不触发）
    now = 199;
    s.move({ x: a.x + 10, y: a.y });
    expect(s.getSnapshot().penActive).toBe(false);
    // 300ms：本次 move 只 arm（基准 = 上一次指针位置 x+10），不起笔
    now = 300;
    s.move({ x: a.x + 10, y: a.y });
    expect(s.getSnapshot().penActive).toBe(false);
    expect(s.getSnapshot().penPending).toBe(true);
    // arm 基准之后仅 7px（距按下点已 17px ≥8）：仍不起笔 —— 锁住「基准 = arm 位置」而非按下点
    now = 310;
    s.move({ x: a.x + 17, y: a.y });
    expect(s.getSnapshot().penActive).toBe(false);
    // arm 基准之后 8px：真正起笔 + 清选区
    now = 320;
    const start = s.move({ x: a.x + 18, y: a.y });
    expect(start.ops).toContainEqual({ t: 'setSelection', items: [] });
    expect(s.getSnapshot().penActive).toBe(true);
    expect(s.getSnapshot().penPending).toBe(false);
    expect(s.getSnapshot().penPendingPos).toBeNull();
    expect(setCursor).toHaveBeenCalled();
    // 继续绘制并成条
    const b = at(3, 48);
    s.move(b);
    expect(s.getSnapshot().penPreview).not.toBeNull();
    const r = s.end(up(b));
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    expect(setNotes.notes.some((n) => n.type === 'Slide')).toBe(true);
  });

  it('pending 静默采样回溯：起笔预览包含 arm 前的轨迹', () => {
    let now = 0;
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'curve' });
    // 0.1× 下同样的像素位移对应更长拍域，足以构成有效笔画
    world.viewport.scale = 0.1;
    const { host } = makeHost(() => now);
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(2, 30);
    press(s, a, virt);
    // arm 前静默向下移动（拍位变小），沿轨迹先采一段
    now = 100;
    s.move({ x: a.x, y: a.y + 20 });
    // 到点 arm，基准 = 上一点；再向上回 8px 起笔（欧氏 12px，不走大位移旁路）
    now = 260;
    s.move({ x: a.x, y: a.y + 20 });
    now = 270;
    s.move({ x: a.x, y: a.y + 12 });
    expect(s.getSnapshot().penActive).toBe(true);
    const preview = s.getSnapshot().penPreview;
    if (!preview) throw new Error('expected penPreview');
    const minBeat = Math.min(...preview.connections.map((c) => c.beat));
    // 画布向下 = 拍位变小：有 pending 回溯时笔迹下行到 ≈29.1；
    // 没有回溯时起笔帧只向上采样，最低拍位仍是 30。
    expect(minBeat).toBeLessThan(29.5);
  });

  it('cancel 清理 pending 状态', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'curve' });
    const { host } = makeHost(() => 0);
    const s = new GestureSession(host);
    s.bindWorld(world);
    press(s, at(2, 40), virt);
    expect(s.getSnapshot().penPending).toBe(true);
    const r = s.cancel();
    expect(r.consumed).toBe(true);
    expect(s.getSnapshot().penPending).toBe(false);
    expect(s.getSnapshot().penPendingPos).toBeNull();
    expect(s.getSnapshot().penActive).toBe(false);
  });

  it('按下点起欧氏 ≥24px 立即起笔（不等 200ms）', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'curve' });
    const { host } = makeHost(() => 0);
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(2, 40);
    press(s, a, virt);
    s.move({ x: a.x + 24, y: a.y });
    expect(s.getSnapshot().penActive).toBe(true);
    expect(s.getSnapshot().penPending).toBe(false);
    s.end(up({ x: a.x + 40, y: a.y }));
  });

  it('大位移按欧氏判：dx=16, dy=16（≈22.6px）快速移动仍不起笔', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'curve' });
    const { host } = makeHost(() => 0);
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(2, 40);
    press(s, a, virt);
    s.move({ x: a.x + 16, y: a.y + 16 });
    expect(s.getSnapshot().penActive).toBe(false);
    expect(s.getSnapshot().penPending).toBe(true);
    const r = s.end(up({ x: a.x + 16, y: a.y + 16 }));
    expect(r.ops.some((op) => op.t === 'setNotes')).toBe(false);
  });

  it('按下点命中既有滑条段：pending 不画端点幽灵（lock 为 null）、锁定段信息，松手单击走段重烘焙而非挂锚点', () => {
    const slide: ChartNote = { type: 'Slide', connections: [{ beat: 50, lane: 2 }, { beat: 54, lane: 2 }] };
    const { world, at, virt } = worldOf([bpmNote(0, 120), slide], { armedTool: 'curve' });
    const { host } = makeHost(() => 0);
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(2, 52);
    press(s, p, virt);
    expect(s.getSnapshot().penPending).toBe(true);
    expect(s.getSnapshot().penPendingPos).toBeNull();
    expect(s.getSnapshot().penPendingRegion).toEqual({ kind: 'slideRegion', noteIndex: 1, connIndex: 0 });
    const r = s.end(up(p));
    expect(s.getSnapshot().penPendingRegion).toBeNull();
    // 命中既有段 = 单击重烘焙该段，不会挂首击锚点
    expect(r.ops.some((op) => op.t === 'setCurveBuffer')).toBe(false);
  });

  it('issue 284 #1：1/64 精度下 pending 期间反向微抖 2px，arm 后正向起笔不锁死反向并正常成条', () => {
    let now = 0;
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, {
      armedTool: 'curve',
      curveConfig: { family: 'sine', type: 'in', precision: 64 },
    });
    // 缩小视图使 2px 已跨越多个 1/64 步长，复现「静默采样提前锁方向」
    world.viewport.scale = 0.25;
    const { host } = makeHost(() => now);
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(2, 30);
    press(s, a, virt);
    // < 200ms 内往反方向（画布向下 = 拍位变小）微抖 2px
    now = 60;
    s.move({ x: a.x, y: a.y + 2 });
    expect(s.getSnapshot().penActive).toBe(false);
    // 满 200ms arm 后朝正向（画布向上 = 拍位变大）划出完整曲线
    now = 220;
    s.move({ x: a.x, y: a.y + 2 });
    now = 240;
    s.move({ x: a.x, y: a.y - 50 });
    expect(s.getSnapshot().penActive).toBe(true);
    expect(s.getSnapshot().penPreview).not.toBeNull();
    const b = at(3, 34);
    s.move(b);
    const r = s.end(up(b));
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    const created = setNotes.notes.find((n) => n.type === 'Slide') as SlideNote | undefined;
    expect(created).toBeTruthy();
    expect(created!.connections.at(-1)!.beat).toBeGreaterThan(30);
  });

  it('issue 284 #1：pending 先反向抖动再纯横向回正到起点步长内起笔，不被旧抖动锁成反向', () => {
    let now = 0;
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, {
      armedTool: 'curve',
      curveConfig: { family: 'sine', type: 'in', precision: 64 },
    });
    world.viewport.scale = 0.25;
    const { host } = makeHost(() => now);
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(2, 30);
    press(s, a, virt);
    now = 50;
    s.move({ x: a.x, y: a.y + 4 });
    // 横向大位移回到起点 y（净拍差 < 1 step）并直接旁路起笔
    now = 80;
    s.move({ x: a.x + 25, y: a.y });
    expect(s.getSnapshot().penActive).toBe(true);
    const b = at(3, 34);
    s.move(b);
    const r = s.end(up(b));
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    const created = setNotes.notes.find((n) => n.type === 'Slide') as SlideNote | undefined;
    expect(created).toBeTruthy();
    expect(created!.connections.at(-1)!.beat).toBeGreaterThan(30);
  });

  it('issue 284 #5：penPending 期间触发视口变化，解除按下点视觉锁定恢复跟随实时光标（松手仍作废、续拖仍可起笔）', () => {
    const slide: ChartNote = { type: 'Slide', connections: [{ beat: 50, lane: 2 }, { beat: 54, lane: 2 }] };
    const { world, at, virt } = worldOf([bpmNote(0, 120), slide], { armedTool: 'curve' });
    const { host } = makeHost(() => 0);
    const s = new GestureSession(host);
    s.bindWorld(world);

    // 1. 空白按下后缩放 → 解除 penPending 视觉锁定（跟随 livePos），松手仍作废
    const blank = at(4, 40);
    press(s, blank, virt);
    expect(s.getSnapshot().penPendingPos).toEqual({ lane: 4, preciseBeat: 40 });
    const zoomed = { ...world.viewport, scale: 1.5 };
    s.bindWorld({ ...world, viewport: zoomed });
    s.onViewportChange(zoomed, world.geometry, world.surface);
    expect(s.getSnapshot().penPending).toBe(false);
    expect(s.getSnapshot().penPendingPos).toBeNull();
    expect(s.end(up(blank)).ops).toEqual([]);

    // 2. 段上按下后滚动 → 解除 penPendingRegion 视觉锁定，继续大位移仍可起笔
    s.bindWorld(world);
    const onRegion = at(2, 52);
    press(s, onRegion, virt);
    expect(s.getSnapshot().penPendingRegion).toEqual({ kind: 'slideRegion', noteIndex: 1, connIndex: 0 });
    const scrolled = { ...world.viewport, scrollY: world.viewport.scrollY + 120 };
    s.bindWorld({ ...world, viewport: scrolled });
    s.onViewportChange(scrolled, world.geometry, world.surface);
    expect(s.getSnapshot().penPending).toBe(false);
    expect(s.getSnapshot().penPendingRegion).toBeNull();
    s.move({ x: onRegion.x, y: onRegion.y - 30 });
    expect(s.getSnapshot().penActive).toBe(true);
    s.end(up({ x: onRegion.x, y: onRegion.y - 30 }));
  });

  it('长按不动松手 = 单击（不因时长自动落笔）', () => {
    let now = 0;
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'curve' });
    const { host } = makeHost(() => now);
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(2, 40);
    press(s, a, virt);
    now = 350;
    const r = s.end(up(a));
    expect(r.ops.some((op) => op.t === 'setNotes')).toBe(false);
    expect(r.ops).toContainEqual(anchorDraft);
  });

  it('arm 后仅移动 7px 仍不起笔，松手 = 单击', () => {
    let now = 0;
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'curve' });
    const { host } = makeHost(() => now);
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(2, 40);
    press(s, a, virt);
    now = 300;
    s.move(a); // 到点 arm，基准 = 按下点
    s.move({ x: a.x + 7, y: a.y });
    expect(s.getSnapshot().penActive).toBe(false);
    const r = s.end(up({ x: a.x + 7, y: a.y }));
    expect(r.ops.some((op) => op.t === 'setNotes')).toBe(false);
  });

  it('单轴 7px（含对角 7,7）快速松手 = 单击挂锚点（不落自由段、不起画笔）', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'curve' });
    const { host } = makeHost(() => 0);
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(2, 40);
    press(s, a, virt);
    s.move({ x: a.x + 7, y: a.y + 7 });
    expect(s.getSnapshot().penActive).toBe(false);
    const r = s.end(up({ x: a.x + 7, y: a.y + 7 }));
    expect(r.ops.some((op) => op.t === 'setNotes')).toBe(false);
    expect(r.ops).toContainEqual(anchorDraft);
  });

  it('离开曲线工具清画笔 pending / 预览', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'curve' });
    const { host } = makeHost(() => 0);
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(2, 40);
    const b = at(3, 48);
    press(s, a, virt);
    s.move(b); // 距离 ≥24px → 起笔
    expect(s.getSnapshot().penActive).toBe(true);
    s.onToolChange('single');
    expect(s.getSnapshot().penPreview).toBeNull();
    expect(s.getSnapshot().penActive).toBe(false);
    expect(s.getSnapshot().penPending).toBe(false);
  });
});

describe('GestureSession · 草稿态第二击（issue 282）', () => {
  const draft = (): CurveDraft => ({ points: [{ beat: 30, lane: 1, subBeat: 0 }], params: {}, noteIndex: null });

  it('按住不动任意时长：penActive 恒 false、草稿保留、锁定按下点供预览', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'curve', curveDraft: draft() });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(3, 40);
    press(s, p, virt);
    expect(s.getSnapshot().penActive).toBe(false);
    expect(s.getSnapshot().curveClickHeld).toBe(true);
    expect(s.getSnapshot().lockedCurvePos).toEqual({ lane: 3, preciseBeat: 40 });
    s.move({ x: p.x + 3, y: p.y + 3 });
    expect(s.getSnapshot().penActive).toBe(false);
    expect(s.getSnapshot().lockedCurvePos).toEqual({ lane: 3, preciseBeat: 40 });
    s.cancel();
  });

  it('静止按住（未挪动）松手：仍按按下点成条并清草稿（视觉误报不再吞草稿）', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'curve', curveDraft: draft() });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(3, 40);
    press(s, p, virt);
    s.move({ x: p.x + 2, y: p.y + 2 });
    const r = s.end(up({ x: p.x + 2, y: p.y + 2 }));
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    const slide = setNotes.notes.find((n) => n.type === 'Slide') as SlideNote | undefined;
    expect(slide?.connections.at(-1)).toMatchObject({ lane: 3, beat: 40 });
    expect(r.ops).toContainEqual({ t: 'setCurveBuffer', draft: null });
  });

  it('按下点非法（轨道外）时按住：curveClickHeld 为 true 但无锁定落点', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'curve', curveDraft: draft() });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const { trackBgX } = world.geometry.trackGeometry(world.viewport.scale);
    const p = { x: trackBgX - 5, y: at(3, 40).y };
    press(s, p, virt);
    expect(s.getSnapshot().curveClickHeld).toBe(true);
    expect(s.getSnapshot().lockedCurvePos).toBeNull();
    const r = s.end(up(p));
    // 非法落点的第二击 = 清草稿（与现行单击语义一致）
    expect(r.ops).toContainEqual({ t: 'setCurveBuffer', draft: null });
  });

  it('按住挪动 ≥8px 后松手 = 按**按下点**成条并清 curveDraft（不启画笔、不进入框选）', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'curve', curveDraft: draft() });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(3, 40);
    press(s, p, virt);
    const moved = { x: p.x + 40, y: p.y + 40 };
    s.move(moved);
    expect(s.getSnapshot().penActive).toBe(false);
    expect(s.getSnapshot().selectionBox).toBeNull();
    const r = s.end(up(moved));
    // 终点必须落在按下点 (lane 3, beat 40)，而不是松手点
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    const slide = setNotes.notes.find((n) => n.type === 'Slide') as SlideNote | undefined;
    expect(slide?.connections.at(-1)).toMatchObject({ lane: 3, beat: 40 });
    expect(r.ops).toContainEqual({ t: 'setCurveBuffer', draft: null });
    expect(s.getSnapshot().lockedCurvePos).toBeNull();
  });

  it('Esc ②档取消本次按下：cursor 锁清除，草稿保留（不发 setCurveBuffer）', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'curve', curveDraft: draft() });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(3, 40);
    press(s, p, virt);
    const c = s.cancel();
    expect(c.consumed).toBe(true);
    expect(s.getSnapshot().lockedCurvePos).toBeNull();
    const r = s.end(up({ x: p.x + 40, y: p.y + 40 }));
    expect(r.ops.some((op) => op.t === 'setCurveBuffer' || op.t === 'setNotes')).toBe(false);
  });

  it('按住期间视口缩放/滚动 → 仍按 issue 197 作废本次单击（解除锁定改跟实时光标、移动不起框、不落终点不丢草稿）', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'curve', curveDraft: draft() });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(3, 40);
    press(s, p, virt);
    expect(s.getSnapshot().lockedCurvePos).toEqual({ lane: 3, preciseBeat: 40 });
    const zoomed = { ...world.viewport, scale: 1.5 };
    s.bindWorld({ ...world, viewport: zoomed });
    s.onViewportChange(zoomed, world.geometry, world.surface);
    expect(s.getSnapshot().lockedCurvePos).toBeNull();
    expect(s.getSnapshot().curveClickHeld).toBe(false);
    s.move({ x: p.x + 20, y: p.y + 20 });
    expect(s.getSnapshot().selectionBox).toBeNull();
    const r = s.end(up({ x: p.x + 20, y: p.y + 20 }));
    expect(r.ops).toEqual([]);
  });

  it('有 slideBuffer 但无 curveDraft → 仍是画笔（issue 282 Q9 只判 curveDraft）', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, {
      armedTool: 'curve', slideBuffer: { beat: 20, lane: 2, subBeat: 0 },
    });
    const { host } = makeHost(() => 0);
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(2, 40);
    press(s, a, virt);
    // issue 282 v3：用按下点欧氏 24px 大位移旁路直接起笔（slideBuffer 不阻挡）
    s.move({ x: a.x, y: a.y + 24 });
    expect(s.getSnapshot().penActive).toBe(true);
    s.end(up({ x: a.x, y: a.y + 40 }));
  });
});

describe('GestureSession · 曲线点选区内', () => {
  it('选区 ≥2 单击选区内音符 → 组合+刷缓动，不挂锚点、不清选区于按下', () => {
    const notes = [bpmNote(0, 120), single(1, 1), single(2, 2)];
    const { world, at, virt } = worldOf(notes, {
      armedTool: 'curve',
      selectedItems: [{ kind: 'note', noteIndex: 1 }, { kind: 'note', noteIndex: 2 }],
    });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(1, 1);
    const down = press(s, p, virt);
    expect(down.ops.some((op) => op.t === 'setSelection')).toBe(false);
    const r = s.end(up(p));
    expect(r.ops.some((op) => op.t === 'setCurveBuffer')).toBe(false);
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    const slide = setNotes.notes.find((n) => n.type === 'Slide') as Extract<ChartNote, { type: 'Slide' }> | undefined;
    expect(slide).toBeTruthy();
    expect(slide!.spanParams?.bySpan[0]).toMatchObject({ kind: 'easing', family: 'sine', type: 'in' });
  });
});

// issue 158：右键未过 8px = 点删；过阈值 = 删除工具框选（任意持工具态，含粘贴）。
describe('GestureSession · 右键双模态（issue 158）', () => {
  it('位移 7px 松手 → 点删（actionOnTargetsOps delete），不起框', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes, { surface: TALL_SURFACE });
    const { host, attachWindow } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(2, 50);
    press(s, p, virt, { button: 2 });
    expect(attachWindow).toHaveBeenCalled();
    expect(s.getSnapshot().rightButtonHeld).toBe(true);
    s.move({ x: p.x + 7, y: p.y });
    expect(s.getSnapshot().selectionBox).toBeNull();
    const r = s.end(up({ x: p.x + 7, y: p.y }, { button: 2 }));
    const hit = findItemAt(p.x + 7, p.y, {
      geometry: world.geometry, viewport: world.viewport,
      beatDisplay: world.beatDisplay, notes, noteSize: world.noteSize,
    });
    expect(hit).toBeTruthy();
    // issue 278：右键点删保留挂起的 slideBuffer / curveDraft（不发送清理 op）
    expect(r.ops).toEqual([
      ...actionOnTargetsOps('delete', notes, resolveActionTargets(hit, [])),
      { t: 'closeBpmEditor' },
    ]);
    expect(s.getSnapshot().rightButtonHeld).toBe(false);
  });

  it('issue 285 #4：右键点删选区内音符时，同选区 {kind:note} 全 hidden 退化滑条一并移除', () => {
    // 已知选区含同组 Single 与仅余全 hidden 连接点的退化 Slide，右键点删 Single 时走 selectedItems 直传并同时删掉退化 Slide
    const notes: ChartNote[] = [
      bpmNote(0, 120),
      single(2, 50),
      {
        type: 'Slide',
        connections: [
          { beat: 50, lane: 4, subBeat: 0, hidden: true },
          { beat: 52, lane: 4, subBeat: 0, hidden: true },
        ],
      },
    ];
    const selectedItems = [
      { kind: 'note' as const, noteIndex: 1 },
      { kind: 'note' as const, noteIndex: 2 },
    ];
    const { world, at, virt } = worldOf(notes, { surface: TALL_SURFACE, selectedItems });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(2, 50);
    press(s, p, virt, { button: 2 });
    const r = s.end(up(p, { button: 2 }));
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    expect(setNotes.notes.filter((n) => n.type !== 'BPM')).toEqual([]);
  });

  it('位移 8px → setNotes 删框内且 setSelection []', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes, { surface: TALL_SURFACE });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(2, 50);
    press(s, p, virt, { button: 2 });
    s.move({ x: p.x + 8, y: p.y });
    expect(s.getSnapshot().selectionBox).not.toBeNull();
    const r = s.end(up({ x: p.x + 8, y: p.y }, { button: 2 }));
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    expect(setNotes.notes.some((n) => n.type === 'Single')).toBe(false);
    expect(r.ops).toContainEqual({ t: 'setSelection', items: [] });
    expect(s.getSnapshot().selectionBox).toBeNull();
  });

  it('框住 BPM 横线（整轨覆盖）→ BPM 进删除集', () => {
    const notes = [bpmNote(0, 120), bpmNote(40, 180)];
    const { world, virt } = worldOf(notes, { surface: TALL_SURFACE });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const { trackBgX, trackBgWidth } = world.geometry.trackGeometry(world.viewport.scale);
    const y = world.geometry.virtualToCanvas(
      0, world.geometry.noteVirtualY(40, 0, world.viewport.scale, BEAT_DISPLAY), world.viewport,
    ).y;
    const a = { x: trackBgX - 5, y: y - 20 };
    const b = { x: trackBgX + trackBgWidth + 5, y: y + 20 };
    press(s, a, virt, { button: 2 });
    s.move(b);
    expect(s.getSnapshot().selectionBox).not.toBeNull();
    const r = s.end(up(b, { button: 2 }));
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    expect(setNotes.notes.filter((n) => n.type === 'BPM')).toEqual([bpmNote(0, 120)]);
  });

  it('粘贴态同样能右键框删', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'paste', surface: TALL_SURFACE });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(1, 48);
    const b = at(4, 52);
    press(s, a, virt, { button: 2 });
    s.move(b);
    expect(s.getSnapshot().selectionBox).not.toBeNull();
    const r = s.end(up(b, { button: 2 }));
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    expect(setNotes.notes.some((n) => n.type === 'Single')).toBe(false);
  });

  it('音符代码态同样能右键框删', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'noteCode', surface: TALL_SURFACE });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(2, 50);
    press(s, p, virt, { button: 2 });
    s.move({ x: p.x + 8, y: p.y });
    expect(s.getSnapshot().selectionBox).not.toBeNull();
    const r = s.end(up({ x: p.x + 8, y: p.y }, { button: 2 }));
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    expect(setNotes.notes.some((n) => n.type === 'Single')).toBe(false);
  });
});

describe('issue 203 · 拖段捏形与 Alt 实时切换', () => {
  const slideNote: ChartNote = {
    type: 'Slide',
    connections: [{ beat: 50, lane: 2 }, { beat: 52, lane: 2 }],
  };

  it('拖动滑条段：默认走圆滑捏形，按住 Alt 切换为三角捏形（无指针移动时即刻重算幽灵）', () => {
    const notes = [bpmNote(0, 120), slideNote];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p0 = at(2, 51);
    const p1 = at(4, 51);
    press(s, p0, virt);
    expect(s.isDragging()).toBe(true);
    s.move(p1);
    const smoothGhost = s.getSnapshot().dragGhost;
    expect(smoothGhost).not.toBeNull();
    const smoothSlide = smoothGhost![0] as SlideNote;

    // Alt 按下 -> 实时切换为三角捏形
    s.onAltChange(true);
    const triGhost = s.getSnapshot().dragGhost;
    expect(triGhost).not.toBeNull();
    const triSlide = triGhost![0] as SlideNote;
    // 两者形态不同（圆滑贝塞尔鼓包 vs 三角折线）
    expect(smoothSlide.connections.map(c => c.lane)).not.toEqual(triSlide.connections.map(c => c.lane));

    // Alt 松开 -> 恢复圆滑捏形
    s.onAltChange(false);
    const restoredGhost = s.getSnapshot().dragGhost;
    const restoredSlide = restoredGhost![0] as SlideNote;
    expect(restoredSlide.connections.map(c => c.lane)).toEqual(smoothSlide.connections.map(c => c.lane));

    // 抬手提交
    const r = s.end(up(p1));
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    const committed = setNotes.notes.find((n) => n.type === 'Slide') as SlideNote;
    expect(committed.connections.map(c => c.lane)).toEqual(smoothSlide.connections.map(c => c.lane));
  });

  it('pinchMode 为 triangle 时：默认三角捏形，按住 Alt 切换为圆滑捏形', () => {
    // 先获取默认 smooth 下的 smooth 和 triangle 参考连线
    const notesRef = [bpmNote(0, 120), slideNote];
    const { world: worldRef, at: atRef, virt: virtRef } = worldOf(notesRef);
    const { host: hostRef } = makeHost();
    const sRef = new GestureSession(hostRef);
    sRef.bindWorld(worldRef);
    const p0 = atRef(2, 51);
    const p1 = atRef(4, 51);
    press(sRef, p0, virtRef);
    sRef.move(p1);
    const refSmoothLanes = (sRef.getSnapshot().dragGhost![0] as SlideNote).connections.map((c) => c.lane);
    sRef.onAltChange(true);
    const refTriangleLanes = (sRef.getSnapshot().dragGhost![0] as SlideNote).connections.map((c) => c.lane);
    expect(refSmoothLanes).not.toEqual(refTriangleLanes);

    // 在 pinchMode: 'triangle' 下测试：默认应为 refTriangleLanes，按住 Alt 应为 refSmoothLanes
    const notes = [bpmNote(0, 120), slideNote];
    const { world, at, virt } = worldOf(notes, { pinchMode: 'triangle' });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p0Tri = at(2, 51);
    const p1Tri = at(4, 51);
    press(s, p0Tri, virt);
    s.move(p1Tri);
    const triGhost = s.getSnapshot().dragGhost;
    expect(triGhost).not.toBeNull();
    const triSlide = triGhost![0] as SlideNote;
    expect(triSlide.connections.map((c) => c.lane)).toEqual(refTriangleLanes);

    // Alt 按下 -> 反转为圆滑捏形
    s.onAltChange(true);
    const smoothGhost = s.getSnapshot().dragGhost;
    expect(smoothGhost).not.toBeNull();
    const smoothSlide = smoothGhost![0] as SlideNote;
    expect(smoothSlide.connections.map((c) => c.lane)).toEqual(refSmoothLanes);

    // Alt 松开 -> 恢复三角捏形
    s.onAltChange(false);
    const restoredGhost = s.getSnapshot().dragGhost;
    const restoredSlide = restoredGhost![0] as SlideNote;
    expect(restoredSlide.connections.map((c) => c.lane)).toEqual(refTriangleLanes);

    // 抬手提交为三角捏形
    const r = s.end(up(p1Tri));
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    const committed = setNotes.notes.find((n) => n.type === 'Slide') as SlideNote;
    expect(committed.connections.map((c) => c.lane)).toEqual(refTriangleLanes);
  });

  it('stretchCurveOnNodeDrag 为 true 时：拖动缓动滑条端点，预览幽灵与提交产物均拉伸原曲线且清除 spanParams', () => {
    const curveSlide = buildChainedSlide(
      [{ beat: 50, lane: 1 }, { beat: 52, lane: 5 }],
      { 0: { kind: 'easing', family: 'quad', type: 'in', precision: 16 } },
      BEAT_DISPLAY,
    );
    const origHiddenCount = curveSlide.connections.filter((c) => c.hidden).length;
    const notes = [bpmNote(0, 120), curveSlide];
    const { world, at, virt } = worldOf(notes, { stretchCurveOnNodeDrag: true });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);

    const p0 = at(5, 52);
    const p1 = at(1, 54);
    press(s, p0, virt);
    s.move(p1);

    const ghost = s.getSnapshot().dragGhost;
    expect(ghost).not.toBeNull();
    const ghostSlide = ghost![0] as SlideNote;
    expect(ghostSlide.connections.filter((c) => c.hidden)).toHaveLength(origHiddenCount);
    expect(ghostSlide.spanParams).toBeUndefined();

    const r = s.end(up(p1));
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    const committed = setNotes.notes.find((n) => n.type === 'Slide') as SlideNote;
    expect(committed.connections.filter((c) => c.hidden)).toHaveLength(origHiddenCount);
    expect(committed.spanParams).toBeUndefined();
    expect(committed.connections[committed.connections.length - 1]).toMatchObject({ beat: 54, lane: 1 });
  });

  it('issue 63 P3 回归：首条 BPM 为负时，负拍正秒区间内可拖拽，拖过时间原点进负秒回弹', () => {
    const notes: ChartNote[] = [bpmNote(0, -120), single(2, -2)];
    const geometry = new ChartGeometry([{ beat: 0, bpm: -120 }], { seconds: 10 }, SURFACE);
    const viewport: ViewportState = { scrollX: 0, scrollY: geometry.chartEndVirtualY, scale: 1, virtualWidth: 0, virtualHeight: 0 };
    const at = (lane: number, beat: number) => geometry.virtualToCanvas(
      geometry.noteVirtualX(lane),
      geometry.noteVirtualY(beat, 0, viewport.scale, BEAT_DISPLAY),
      viewport,
    );
    const virt = (cx: number, cy: number) => geometry.canvasToVirtual(cx, cy, viewport);
    const { world } = worldOf(notes, {
      geometry,
      viewport,
      chartEndBeat: geometry.chartEndBeat,
      lastBpm: -120,
    });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);

    // 1. 在正秒区间 (-2 → -3, lane 2 → 3) 拖动成功
    const pStart = at(2, -2);
    const pValid = at(3, -3);
    press(s, pStart, virt);
    s.move(pValid);
    expect(s.getSnapshot().dragGhost).not.toBeNull();
    const validEnd = s.end(up(pValid));
    const setNotes = validEnd.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    expect(setNotes.notes[1]).toMatchObject({ type: 'Single', beat: -3, lane: 3 });

    // 2. 拖越时间原点进负秒 (beat -2 → beat +1, t = -0.5s) → 刚体贴在时间原点 beat 0（issue 277 Q4=A2）
    const s2 = new GestureSession(host);
    s2.bindWorld(world);
    const pInvalid = at(2, 1);
    press(s2, pStart, virt);
    s2.move(pInvalid);
    expect(s2.getSnapshot().dragGhost).not.toBeNull(); // 幽灵贴边保持可见（所见即所得）
    const invalidEnd = s2.end(up(pInvalid));
    const clamped = invalidEnd.ops.find((op) => op.t === 'setNotes');
    expect(clamped).toBeDefined();
    if (clamped?.t !== 'setNotes') throw new Error('expected setNotes');
    expect(clamped.notes[1]).toMatchObject({ type: 'Single', beat: 0, lane: 2 });

    // 3. 已在 beat 0 继续往负秒侧拖 → 净位移 0，无 setNotes（不污染 pristine）
    const atZero = new ChartGeometry([{ beat: 0, bpm: -120 }], { seconds: 10 }, SURFACE);
    const zeroViewport: ViewportState = { scrollX: 0, scrollY: atZero.chartEndVirtualY, scale: 1, virtualWidth: 0, virtualHeight: 0 };
    const { world: zeroWorld } = worldOf([bpmNote(0, -120), single(2, 0)], {
      geometry: atZero,
      viewport: zeroViewport,
      chartEndBeat: atZero.chartEndBeat,
      lastBpm: -120,
    });
    const s3 = new GestureSession(host);
    s3.bindWorld(zeroWorld);
    const zAt = (lane: number, beat: number) => atZero.virtualToCanvas(
      atZero.noteVirtualX(lane),
      atZero.noteVirtualY(beat, 0, 1, BEAT_DISPLAY),
      zeroViewport,
    );
    const zVirt = (cx: number, cy: number) => atZero.canvasToVirtual(cx, cy, zeroViewport);
    const z0 = zAt(2, 0);
    const z1 = zAt(2, 1);
    press(s3, z0, zVirt);
    s3.move(z1);
    expect(s3.getSnapshot().dragGhost).toBeNull(); // 贴边净位移 0 → 无幽灵
    const zeroEnd = s3.end(up(z1));
    expect(zeroEnd.ops.find((op) => op.t === 'setNotes')).toBeUndefined();
  });
});

// issue 277：归位幽灵残留、所见即所得与四向刚体贴边
describe('GestureSession · 归位与四向刚体贴边（issue 277）', () => {
  it('拖出邻格再移回原位：幽灵立即清空，松手无任何 op（不改按下前选区）', () => {
    const notes = [bpmNote(0, 120), single(2, 50), single(5, 60)];
    const { world, at, virt } = worldOf(notes, {
      selectedItems: [{ kind: 'note', noteIndex: 1 }, { kind: 'note', noteIndex: 2 }],
    });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p0 = at(2, 50);
    const p1 = at(2, 51);
    press(s, p0, virt);
    s.move(p1);
    expect(s.getSnapshot().dragGhost).not.toBeNull();
    s.move(p0); // 回到原格（dBeat === 0 && dLane === 0）
    expect(s.getSnapshot().dragGhost).toBeNull();
    const r = s.end(up(p0));
    expect(r.ops).toEqual([]);
  });

  it('beat 0 音符拖出再拖回、继续越过时间原点松手：绝不瞬移到此前邻格（旧 dragFrozen 幽灵提交 bug）', () => {
    const notes = [bpmNote(0, 120), single(2, 0)];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p0 = at(2, 0);
    const p1 = at(2, 0.25);
    press(s, p0, virt);
    s.move(p1);
    expect(s.getSnapshot().dragGhost).not.toBeNull();
    s.move(p0);
    expect(s.getSnapshot().dragGhost).toBeNull();
    // 继续往下越过时间原点（pos < 0）：贴边净位移 0 → 幽灵仍空，松手绝不提交此前邻格
    const below = { x: p0.x, y: p0.y + 30 };
    s.move(below);
    expect(s.getSnapshot().dragGhost).toBeNull();
    const r = s.end(up(below));
    expect(r.ops).toEqual([]);
  });

  it('滑条段捏形拉弯再移回按下点：幽灵清空，松手返回 []', () => {
    const notes: ChartNote[] = [
      bpmNote(0, 120),
      { type: 'Slide', connections: [{ beat: 50, lane: 2 }, { beat: 52, lane: 2 }] },
    ];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p0 = at(2, 51);
    const p1 = at(4, 51);
    press(s, p0, virt);
    s.move(p1);
    expect(s.getSnapshot().dragGhost).not.toBeNull();
    s.move(p0);
    expect(s.getSnapshot().dragGhost).toBeNull();
    const r = s.end(up(p0));
    expect(r.ops).toEqual([]);
  });

  it('拖到不可裁决碰撞格：幽灵隐藏；继续拖到合法空位幽灵恢复；碰撞格松手回弹', () => {
    const notes: ChartNote[] = [
      bpmNote(0, 120),
      single(2, 50),
      { type: 'Slide', connections: [{ beat: 52, lane: 5 }, { beat: 54, lane: 5 }] },
    ];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    press(s, at(2, 50), virt);
    // 单键拖到既有滑条端点 → 放置规则忽略 → collision
    s.move(at(5, 52));
    expect(s.getSnapshot().dragGhost).toBeNull();
    expect(s.getSnapshot().cursorStyle).toBe('not-allowed'); // 不可放置的原因反馈
    // 继续拖过碰撞格到合法空位 → 幽灵恢复（所见即所得）
    s.move(at(5, 56));
    expect(s.getSnapshot().dragGhost).not.toBeNull();
    expect(s.getSnapshot().cursorStyle).toBe('grabbing');
    // 回到碰撞格松手 → 回弹原位（无 setNotes）
    s.move(at(5, 52));
    expect(s.getSnapshot().dragGhost).toBeNull();
    expect(s.getSnapshot().cursorStyle).toBe('not-allowed');
    const r = s.end(up(at(5, 52)));
    expect(r.ops.find((op) => op.t === 'setNotes')).toBeUndefined();
  });

  it('纵向拖过谱面末端：幽灵贴边保持可见，松手提交到贴边格', () => {
    const notes = [bpmNote(0, 120), single(2, 99)];
    const { world, at, virt } = worldOf(notes); // chartEndBeat = 100
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const past = at(2, 103);
    press(s, at(2, 99), virt);
    s.move(past);
    const ghost = s.getSnapshot().dragGhost;
    expect(ghost).not.toBeNull();
    expect(ghost![0]).toMatchObject({ type: 'Single', beat: 100, lane: 2 });
    const r = s.end(up(past));
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    expect(setNotes.notes[1]).toMatchObject({ type: 'Single', beat: 100, lane: 2 });
  });

  it('非整格 chartEndBeat（16.3）：幽灵停在界内最后一根吸附线 16.25，松手即落该格', () => {
    const notes = [bpmNote(0, 120), single(2, 15)];
    const { world, at, virt } = worldOf(notes, { chartEndBeat: 16.3 });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    press(s, at(2, 15), virt);
    const past = at(2, 17);
    s.move(past);
    const ghost = s.getSnapshot().dragGhost;
    expect(ghost).not.toBeNull();
    expect(ghost![0]).toMatchObject({ type: 'Single', beat: 16.25, lane: 2 });
    const r = s.end(up(past));
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    expect(setNotes.notes[1]).toMatchObject({ type: 'Single', beat: 16.25, lane: 2 });
  });

  it('贴在 beat 0 的音符按在图标下半截（pos < 0）起拖：正常拖拽而非退化为框选', () => {
    const notes = [bpmNote(0, 120), single(2, 0)];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p0 = at(2, 0);
    const lowerHalf = { x: p0.x, y: p0.y + 8 }; // 图标下半截：pos < 0
    press(s, lowerHalf, virt);
    expect(s.isDragging()).toBe(true);
    s.move(at(2, 1));
    expect(s.getSnapshot().dragGhost).not.toBeNull();
    const r = s.end(up(at(2, 1)));
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    expect(setNotes.notes[1]).toMatchObject({ type: 'Single', beat: 1, lane: 2 });
  });

  it('贴墙音符向墙外拖 / 拖出再归位：pristine 保持（零净改动不发空 setNotes）', () => {
    const notes = [bpmNote(0, 120), single(0, 50)];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();

    const applyOps = (ops: ReturnType<GestureSession['end']>['ops']) => {
      let state = { ...createChartEditingState(notes), fidelity: { text: '[]', pristine: true } };
      for (const op of ops) {
        if (op.t === 'setNotes') state = commitNotes(state, op.notes);
      }
      return state;
    };

    const s = new GestureSession(host);
    s.bindWorld(world);
    press(s, at(0, 50), virt);
    s.move(at(-1, 50)); // 横向夹取后净位移 0
    expect(s.getSnapshot().dragGhost).toBeNull();
    const r = s.end(up(at(-1, 50)));
    expect(r.ops.find((op) => op.t === 'setNotes')).toBeUndefined();
    expect(applyOps(r.ops).fidelity.pristine).toBe(true);

    // 拖出邻格再移回 → 零净改动，同样不破 pristine
    const s2 = new GestureSession(host);
    s2.bindWorld(world);
    press(s2, at(0, 50), virt);
    s2.move(at(1, 51));
    expect(s2.getSnapshot().dragGhost).not.toBeNull();
    s2.move(at(0, 50));
    const r2 = s2.end(up(at(0, 50)));
    expect(applyOps(r2.ops).fidelity.pristine).toBe(true);
  });
});

// issue 278：拖拽手势进行中由显式 `dragging` 表达（不能只看 dragGhost —— 碰撞/归位时幽灵为 null）。
describe('GestureSession · dragging 标志（issue 278）', () => {
  it('按下未越 4px 阈值 → false；越阈值 → true；end 复位 false', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    press(s, at(2, 50), virt);
    expect(s.getSnapshot().dragging).toBe(false); // 按住 = 候选，尚未起拖
    s.move({ x: at(2, 50).x + 3, y: at(2, 50).y }); // < 4px
    expect(s.getSnapshot().dragging).toBe(false);
    s.move(at(2, 51));
    expect(s.getSnapshot().dragging).toBe(true);
    s.end(up(at(2, 51)));
    expect(s.getSnapshot().dragging).toBe(false);
  });

  it('碰撞 / 拖回原位导致 dragGhost === null 时 dragging 仍为 true（手势未结束）', () => {
    const notes: ChartNote[] = [
      bpmNote(0, 120),
      single(2, 50),
      { type: 'Slide', connections: [{ beat: 52, lane: 5 }, { beat: 54, lane: 5 }] },
    ];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    press(s, at(2, 50), virt);
    s.move(at(5, 52)); // 碰撞 → dragGhost null
    expect(s.getSnapshot().dragGhost).toBeNull();
    expect(s.getSnapshot().dragging).toBe(true);
    s.move(at(2, 50)); // 拖回原位 → dragGhost null
    expect(s.getSnapshot().dragGhost).toBeNull();
    expect(s.getSnapshot().dragging).toBe(true);
    s.end(up(at(2, 50)));
    expect(s.getSnapshot().dragging).toBe(false);
  });

  it('cancel（Esc）复位 dragging=false', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes);
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    press(s, at(2, 50), virt);
    s.move(at(2, 51));
    expect(s.getSnapshot().dragging).toBe(true);
    const r = s.cancel();
    expect(r.consumed).toBe(true);
    expect(s.getSnapshot().dragging).toBe(false);
  });
});

// issue 278：右键删除（点删 / 框删）统一保留挂起的两击锚点 —— 纯坐标、不依赖被删音符下标。
describe('GestureSession · 右键删除保留 slideBuffer / curveDraft（issue 278）', () => {
  const buf = { beat: 40, lane: 2, subBeat: 0 };
  const draft: CurveDraft = { points: [{ beat: 30, lane: 1, subBeat: 0 }], params: {}, noteIndex: null };
  const hasBufferCleanupOp = (ops: ReturnType<GestureSession['end']>['ops']) =>
    ops.some((op) => op.t === 'setSlideBuffer' || op.t === 'setCurveBuffer');

  it('右键点删不发送 setSlideBuffer / setCurveBuffer', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes, {
      surface: TALL_SURFACE, slideBuffer: buf, curveDraft: draft, armedTool: 'curve',
    });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    press(s, at(2, 50), virt, { button: 2 });
    const r = s.end(up(at(2, 50), { button: 2 }));
    expect(r.ops.some((op) => op.t === 'setNotes')).toBe(true);
    expect(hasBufferCleanupOp(r.ops)).toBe(false);
  });

  it('右键框删不发送 setSlideBuffer / setCurveBuffer', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes, {
      surface: TALL_SURFACE, slideBuffer: buf, curveDraft: draft, armedTool: 'curve',
    });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(2, 50);
    press(s, p, virt, { button: 2 });
    s.move({ x: p.x + 8, y: p.y });
    expect(s.getSnapshot().selectionBox).not.toBeNull();
    const r = s.end(up({ x: p.x + 8, y: p.y }, { button: 2 }));
    expect(r.ops.some((op) => op.t === 'setNotes')).toBe(true);
    expect(hasBufferCleanupOp(r.ops)).toBe(false);
  });
});

// issue 278：curve 工具下挂起草稿后，Shift+空白起框即清（对齐 slide 首击锚点）；
// Shift+按住音符拖拽移动是全局逃生口，草稿保留。
describe('GestureSession · 曲线草稿在框选 / 拖拽下的清理边界（issue 278）', () => {
  const draft = (): CurveDraft => ({ points: [{ beat: 30, lane: 1, subBeat: 0 }], params: {}, noteIndex: null });

  it('Shift+空白拖过 8px 起框 → 立刻发 setCurveBuffer: null', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'curve', curveDraft: draft() });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(3, 60); // 空白处
    press(s, p, virt, { shiftKey: true });
    const r = s.move({ x: p.x + 8, y: p.y });
    expect(r.ops).toContainEqual({ t: 'setCurveBuffer', draft: null });
  });

  it('Shift+按住音符拖拽 → 不发 setCurveBuffer / setSlideBuffer（草稿保留）', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes, {
      armedTool: 'curve', curveDraft: draft(), slideBuffer: { beat: 40, lane: 2, subBeat: 0 },
    });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    press(s, at(2, 50), virt, { shiftKey: true });
    const r = s.move(at(2, 54));
    expect(r.ops.some((op) => op.t === 'setCurveBuffer' || op.t === 'setSlideBuffer')).toBe(false);
    expect(s.getSnapshot().dragging).toBe(true);
  });
});

describe('issue 280 · 曲线画笔成条清理跨工具滑条锚点', () => {
  it('curve 态画笔成条提交 → 同步清除残留的 slideBuffer', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, {
      armedTool: 'curve', slideBuffer: { beat: 40, lane: 2, subBeat: 0 },
    });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(1, 10);
    const b = at(3, 14);
    press(s, a, virt);
    s.move(b);
    const r = s.end(up(b));
    expect(r.ops.some((op) => op.t === 'setNotes')).toBe(true);
    expect(r.ops).toContainEqual({ t: 'setSlideBuffer', point: null });
  });
});

describe('issue 286 #5/#6 · 播放自动滚动不吞单击 & 右键框删出画布外松手', () => {
  it('播放自动滚动（abortClick: false）期间未移动松手 → 左键放置落点锚定按下拍位，缩放仍作废单击', () => {
    const notes = [bpmNote(0, 120)];
    const { world } = worldOf(notes, { armedTool: 'single', surface: TALL_SURFACE });
    const { host } = makeHost();
    const s = new GestureSession(host);
    const vp0 = { ...world.viewport, scrollY: 4000 };
    s.bindWorld({ ...world, viewport: vp0 });

    const pressPx = world.geometry.virtualToCanvas(
      world.geometry.noteVirtualX(2),
      world.geometry.noteVirtualY(40, 0, vp0.scale, BEAT_DISPLAY),
      vp0,
    );
    press(s, pressPx, (cx, cy) => world.geometry.canvasToVirtual(cx, cy, vp0));

    // 播放滚动推进 scrollY 200px，传入 abortClick: false
    const vpPlay = { ...vp0, scrollY: 3800 };
    s.onViewportChange(vpPlay, world.geometry, world.surface, { abortClick: false });
    const r = s.end(up(pressPx));
    const setNotes = r.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    // 落点必须精准对应按下时刻瞄准的 beat 40 lane 2（而非新视口该像素对应的拍位）
    expect(setNotes.notes).toContainEqual({ type: 'Single', lane: 2, beat: 40, subBeat: 0 });

    // 对照组：默认缩放/手动滚动（abortClick !== false）仍安全作废单击（issue 197 不回归）
    s.bindWorld({ ...world, viewport: vp0 });
    press(s, pressPx, (cx, cy) => world.geometry.canvasToVirtual(cx, cy, vp0));
    s.onViewportChange({ ...vp0, scale: 1.5 }, world.geometry, world.surface);
    expect(s.end(up(pressPx)).ops).toHaveLength(0);
  });

  it('播放自动滚动（abortClick: false）保留 curveClick / penPending 并完成两击与右键点删', () => {
    const notes = [bpmNote(0, 120), single(2, 40), single(5, 36)];
    const { world } = worldOf(notes, { armedTool: 'curve', surface: TALL_SURFACE });
    const { host } = makeHost();
    const s = new GestureSession(host);
    const vp0 = { ...world.viewport, scrollY: 4000 };
    const atVp0 = (lane: number, beat: number) => world.geometry.virtualToCanvas(
      world.geometry.noteVirtualX(lane),
      world.geometry.noteVirtualY(beat, 0, vp0.scale, BEAT_DISPLAY),
      vp0,
    );

    // 1. curve 工具空白按下（penPending）+ 播放滚动 → penPending 不清、松手挂锚点
    s.bindWorld({ ...world, viewport: vp0 });
    const p1 = atVp0(1, 30);
    press(s, p1, (cx, cy) => world.geometry.canvasToVirtual(cx, cy, vp0));
    expect(s.getSnapshot().penPending).toBe(true);
    const vpPlay = { ...vp0, scrollY: 3880 };
    s.onViewportChange(vpPlay, world.geometry, world.surface, { abortClick: false });
    expect(s.getSnapshot().penPending).toBe(true);
    expect(s.getSnapshot().penPendingPos).toEqual({ lane: 1, preciseBeat: 30 });
    const r1 = s.end(up(p1));
    expect(r1.ops).toContainEqual({
      t: 'setCurveBuffer',
      draft: { points: [{ beat: 30, lane: 1, subBeat: 0 }], params: {}, noteIndex: null },
    });

    // 2. curveDraft 第二击按住（curveClickHeld）+ 播放滚动 → 锁定不清除、松手精确落成曲线滑条
    const draft: CurveDraft = { points: [{ beat: 30, lane: 1, subBeat: 0 }], params: {}, noteIndex: null };
    s.bindWorld({ ...world, viewport: vp0, curveDraft: draft });
    const p2 = atVp0(4, 34);
    press(s, p2, (cx, cy) => world.geometry.canvasToVirtual(cx, cy, vp0));
    expect(s.getSnapshot().curveClickHeld).toBe(true);
    expect(s.getSnapshot().lockedCurvePos).toEqual({ lane: 4, preciseBeat: 34 });
    s.onViewportChange(vpPlay, world.geometry, world.surface, { abortClick: false });
    expect(s.getSnapshot().curveClickHeld).toBe(true);
    expect(s.getSnapshot().lockedCurvePos).toEqual({ lane: 4, preciseBeat: 34 });
    const r2 = s.end(up(p2));
    const setSlide = r2.ops.find((op) => op.t === 'setNotes');
    expect(setSlide).toBeDefined();

    // 3. 右键点删 + 播放滚动 → 不吞点删，且精准删掉按下时瞄准的 single(2, 40)
    s.bindWorld({ ...world, armedTool: null, viewport: vp0 });
    const pRight = atVp0(2, 40);
    press(s, pRight, (cx, cy) => world.geometry.canvasToVirtual(cx, cy, vp0), { button: 2 });
    s.onViewportChange({ ...vp0, scrollY: 3700 }, world.geometry, world.surface, { abortClick: false });
    const rRight = s.end(up(pRight, { button: 2 }));
    const afterRight = rRight.ops.find((op) => op.t === 'setNotes');
    expect(afterRight).toBeDefined();
    if (afterRight?.t !== 'setNotes') throw new Error('expected setNotes');
    expect(afterRight.notes.some((n) => n.type === 'Single' && n.beat === 40 && n.lane === 2)).toBe(false);
    expect(afterRight.notes.some((n) => n.type === 'Single' && n.beat === 36 && n.lane === 5)).toBe(true);
  });

  it('issue 286 B2：右键拖过 8px 起框后在画布边界外松手 → 仍按边缘钳制框执行删除；未起框在画布外松手 → 不点删', () => {
    const notes = [bpmNote(0, 120), single(2, 50)];
    const { world, at, virt } = worldOf(notes, { surface: TALL_SURFACE });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);

    // 1. 从右下角 (lane 4, beat 48) 起手往左上拖过 8px 拉出选框包住 single(2, 50)，再拖到画布边界外 (-20, -20) 松手 → 按边缘钳制框正常删除
    const a = at(4, 48);
    const b = at(1, 52);
    press(s, a, virt, { button: 2 });
    s.move(b);
    expect(s.getSnapshot().selectionBox).not.toBeNull();
    s.move({ x: -20, y: -20 });
    const boxedOut = s.end(up({ x: -20, y: -20 }, { button: 2 }));
    const setNotes = boxedOut.ops.find((op) => op.t === 'setNotes');
    expect(setNotes).toBeDefined();
    if (setNotes?.t !== 'setNotes') throw new Error('expected setNotes');
    expect(setNotes.notes.some((n) => n.type === 'Single')).toBe(false);

    // 2. 未拉出选框（无 selectionBox）在画布外松手 → 安全跳过不删
    const p = at(2, 50);
    press(s, p, virt, { button: 2 });
    expect(s.getSnapshot().selectionBox).toBeNull();
    const unboxedOut = s.end(up({ x: -10, y: p.y }, { button: 2 }));
    expect(unboxedOut.ops).toHaveLength(0);
  });

  it('issue 305：GestureSession 粘贴在 chartEndBeat 未被测试覆写时透传 chartLengthSeconds，覆写时保持兼容', () => {
    // 1. geometry 与 chartEndBeat 一致（100 拍 @ 120 BPM = 50s）：在 beat 96 (48s) 贴总跨度 8 拍、净时长 0s 倒流组 → 成功
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, {
      armedTool: 'paste',
      surface: TALL_SURFACE,
      clipboard: [single(0, 1), bpmNote(2, -120), bpmNote(6, 120), single(8, 2)],
    });
    const { host } = makeHost();
    const s = new GestureSession(host);
    s.bindWorld(world);
    const p = at(1, 96);
    press(s, p, virt);
    const okRes = s.end(up(p));
    expect(okRes.ops.some((op) => op.t === 'setNotes')).toBe(true);

    // 2. 单测显式覆写 chartEndBeat（与 geometry.chartEndBeat 不一致）→ 尊重覆写的 chartEndBeat
    const smallerBeat = 86; // < geometry.chartEndBeat (100)，但 86 + 8 = 94 > overridden chartEndBeat (90)
    const pOver = at(1, smallerBeat);
    s.bindWorld({
      ...world,
      chartEndBeat: 90,
    });
    press(s, pOver, virt);
    const overriddenRes = s.end(up(pOver));
    expect(overriddenRes.ops).toEqual([
      { t: 'setSelection', items: [] },
      { t: 'toast', key: 'pasteToast.pastEnd', tone: 'warn' },
    ]);
  });
});

// issue 17：原 begin(左键) 只清 drag/curveClick，漏清 pen；统一走 resetToIdle 后由本用例锁定
describe('issue 17 · 左键 begin 清理残留画笔态', () => {
  it('残留 penActive 未经 end/onToolChange，左键重新按下不得带着旧画笔进入新手势', () => {
    const notes = [bpmNote(0, 120)];
    const { world, at, virt } = worldOf(notes, { armedTool: 'curve' });
    let now = 0;
    const { host } = makeHost(() => now);
    const s = new GestureSession(host);
    s.bindWorld(world);
    const a = at(2, 40);
    press(s, a, virt);
    now = 300;
    s.move({ x: a.x + 10, y: a.y }); // arm
    now = 310;
    s.move({ x: a.x + 18, y: a.y }); // arm 后单轴 8px 真正起笔
    expect(s.getSnapshot().penActive).toBe(true);
    expect(s.escapeGestureFlags().pen).toBe(true);

    // 不经 end / onToolChange，换工具（armedTool: null）后左键重新按下
    s.bindWorld({ ...world, armedTool: null });
    press(s, at(2, 40), virt);
    expect(s.escapeGestureFlags().pen).toBe(false);
    expect(s.getSnapshot().penActive).toBe(false);
    expect(s.getSnapshot().penPending).toBe(false);
  });
});
