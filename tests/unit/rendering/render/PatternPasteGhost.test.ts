// issue 186：片段粘贴态的幽灵。
// ① 带 BPM 时把**将写入的 BPM** 画成虚线 + 沟槽数值（不含 BPM 档一条都不画）；
// ② 幽灵的 y 必须按"落子后"的时间线算 —— 倒流区片段要预览出折返形状（不能永远朝正方向延伸）；
// ③ 数值与线同行居中、走实线数值同一条布局链（用户定案：不做让行、不偏离线）。
import { describe, expect, it } from 'vitest';
import { ChartGeometry } from '@/src/chart/geometry/ChartGeometry';
import { buildPatternPastePayload } from '@/src/patterns/paste';
import type { Pattern } from '@/src/patterns/types';
import type { ChartNote } from '@/src/chart/types';
import { makeCoords } from '@/src/rendering/coords';
import { renderToolPreview } from '@/src/rendering/render';
import { GUTTER_LABEL_FONT_PX, bpmLabelAnchorY } from '@/src/rendering/gutterLabels';
import type { RenderCtx } from '@/src/rendering/types';
import { makeRecordingCtx } from '@/tests/support/canvas';

const CHART_BPM: ChartNote[] = [{ type: 'BPM', beat: 0, bpm: 120 }];
const SURFACE = { w: 750, h: 900 };

/** 倒流区片段：起点 −120 → 贴到 120 的谱面上以后，落点之后的时间轴反向（折返） */
const BACKFLOW: Pattern = {
  id: 'p1',
  name: '片段 1',
  createdAt: 1,
  notes: [
    { type: 'Single', beat: 2, lane: 3 } as ChartNote,
    { type: 'Single', beat: 3, lane: 4 } as ChartNote,
  ],
  bpmContext: { startBpm: -120, events: [] },
};

interface RigOpts {
  surface?: { w: number; h: number };
  rightReservedWidth?: number;
  anchorBeat?: number;
  previewSlideBands?: boolean;
}

function makeRig(pattern: Pattern, withBpm: boolean, opts: RigOpts = {}) {
  const surface = opts.surface ?? SURFACE;
  const targetBeat = opts.anchorBeat ?? 2;
  const geometry = new ChartGeometry(
    [{ beat: 0, bpm: 120 }],
    { seconds: 10 },
    surface,
    1,
    opts.rightReservedWidth ?? 0,
  );
  // 视口滚到让 targetBeat 落在画布中段（布局轴：越晚的音符 y 越小，scrollY=0 时 targetBeat 远在画布上方）
  const viewport = { scrollX: 0, scrollY: Math.max(0, geometry.noteVirtualY(targetBeat, 0, 1, 4) - surface.h / 2), scale: 1 };
  const c = makeCoords(geometry, viewport, 4, CHART_BPM);
  const track = geometry.trackGeometry(1);
  const hoverCy = c.virtualToCanvas(0, c.getNoteVirtualY(targetBeat)).y;
  const anchored = c.getLaneBeatFromCanvas(track.trackBgX + track.trackBgWidth / 2, hoverCy)!;
  /** 每次精灵绘制的落点（断言折返形状与对齐用；跳过 drawBandQuad 的带体贴图） */
  const drawnAt: number[] = [];
  const drawnPoints: { x: number; y: number }[] = [];
  const drawnBandHeights: number[] = [];
  const decoratorsAt: number[] = [];
  const rc = {
    geometry,
    viewport,
    surface,
    chartEndBeat: geometry.chartEndBeat,
    beatDisplay: 4,
    notes: CHART_BPM,
    clipboard: [],
    armedTool: 'paste',
    previewSlideBands: opts.previewSlideBands,
    hoverPos: { cx: track.trackBgX + track.trackBgWidth / 2, cy: hoverCy },
    pastePayloadAt: (anchorBeat: number) => buildPatternPastePayload(
      { pattern, withBpm },
      { anchorBeat, targetNotes: CHART_BPM, beatDisplay: 4 },
    ),
    noteIcons: new Proxy(
      {
        flickTopDecorator: { src: 'flick-top.png' },
        slideBand: { src: 'band.png' },
        slideBandSp: { src: 'band-sp.png' },
      },
      {
        get(target, prop) {
          if (prop in target) return target[prop as keyof typeof target];
          return () => ({ src: `${String(prop)}.png`, out: { w: 10, h: 10 } });
        },
      },
    ),
    spriteIcon: {
      render: (_ctx: unknown, renderOpts: { src?: string; canvasX: number; canvasY: number; canvasHeight?: number }) => {
        if (renderOpts.src === 'band.png' || renderOpts.src === 'band-sp.png') {
          drawnBandHeights.push(renderOpts.canvasHeight ?? 0);
          return;
        }
        drawnAt.push(renderOpts.canvasY);
        drawnPoints.push({ x: renderOpts.canvasX, y: renderOpts.canvasY });
      },
      renderDecorator: (_ctx: unknown, anchor: { canvasY: number }) => {
        decoratorsAt.push(anchor.canvasY);
      },
    },
    display: { noteSize: 1, slideOpacity: 1, simultaneousClickLines: true, labelScale: 1 },
  } as unknown as RenderCtx;
  return { c, rc, anchorBeat: anchored.preciseBeat, anchorLane: anchored.lane, track, drawnAt, drawnPoints, drawnBandHeights, decoratorsAt };
}

describe('issue 186 · 片段粘贴幽灵的 BPM 虚线', () => {
  it('载荷里的 BPM 画成中性虚线，数值写在轨道左侧沟槽（不是轨道内）', () => {
    const { c, rc, anchorBeat, track } = makeRig(BACKFLOW, true);
    const { proxy, calls } = makeRecordingCtx();
    renderToolPreview(proxy, c, rc);

    const dashes = calls.filter(([k]) => k === 'setLineDash').map(([, v]) => v[0]);
    expect(dashes[0]).toEqual([6, 4]);

    const fills = calls.filter(([k]) => k === 'fillText') as [string, [string, number, number]][];
    const label = fills.find(([, v]) => v[0] === '-120');
    expect(label).toBeDefined();
    expect(label![1][1]).toBeLessThan(track.trackBgX); // 沟槽在轨道左缘之外

    // 横线落在"锚点那一拍"的 y 上
    expect(calls.filter(([k]) => k === 'moveTo').map(([, v]) => v[1])).toContain(
      c.virtualToCanvas(0, c.getNoteVirtualY(anchorBeat, 0)).y,
    );
  });

  it('倒流片段：幽灵按落子后的时间线折返（第二枚音符画到锚点下方，不是继续向上）', () => {
    const plain = makeRig(BACKFLOW, false);
    const { proxy: plainCtx } = makeRecordingCtx();
    renderToolPreview(plainCtx, plain.c, plain.rc);
    // 不带 BPM：两枚音符沿正方向排（第二枚更靠上 → canvasY 更小）
    expect(plain.drawnAt).toHaveLength(2);
    expect(plain.drawnAt[1]).toBeLessThan(plain.drawnAt[0]!);

    const folded = makeRig(BACKFLOW, true);
    const { proxy: foldedCtx } = makeRecordingCtx();
    renderToolPreview(foldedCtx, folded.c, folded.rc);
    // 带 BPM：落点之后时间轴反向 → 第二枚折回下方
    expect(folded.drawnAt).toHaveLength(2);
    expect(folded.drawnAt[1]).toBeGreaterThan(folded.drawnAt[0]!);
  });

  it('不含 BPM 档 → 一条虚线都不画（落子也不会写线）', () => {
    const { c, rc } = makeRig(BACKFLOW, false);
    const { proxy, calls } = makeRecordingCtx();
    renderToolPreview(proxy, c, rc);
    expect(calls.filter(([k]) => k === 'setLineDash')).toHaveLength(0);
  });
});

describe('issue 186 · 幽灵 BPM 数值的位置', () => {
  it('与线同一行居中（走实线数值同一条布局链，不做任何让行）', () => {
    const { c, rc, track } = makeRig(BACKFLOW, true);
    const { proxy, calls } = makeRecordingCtx();
    renderToolPreview(proxy, c, rc);

    const fills = calls.filter(([k]) => k === 'fillText') as [string, [string, number, number]][];
    const label = fills.find(([, v]) => v[0] === '-120');
    expect(label).toBeDefined();
    // 同为沟槽右对齐：x 落在轨道左缘之外
    expect(label![1][1]).toBeLessThan(track.trackBgX);
    // y 与该拍位的 BPM 标线同一行（`bpmLabelAnchorY` 的居中锚点），与实线数值完全同款
    const lineY = c.virtualToCanvas(0, c.getNoteVirtualY(2)).y;
    expect(label![1][2]).toBe(bpmLabelAnchorY(2, lineY, GUTTER_LABEL_FONT_PX, 0));
    expect(calls.filter(([k]) => k === 'textBaseline').map(([, v]) => v[0])).toContain('middle');
  });
});

/** 2 点倒流滑条：起点 -120，贴到 120 谱面上后连接带应向下折返并与尾端图标重合 */
const BACKFLOW_SLIDE_2PT: Pattern = {
  id: 'p-slide-2pt',
  name: '倒流直条',
  createdAt: 2,
  notes: [
    {
      type: 'Slide',
      connections: [
        { beat: 0, lane: 2 },
        { beat: 1, lane: 4 },
      ],
    } as ChartNote,
  ],
  bpmContext: { startBpm: -120, events: [] },
};

/** 含 hidden 结点的 SP 折返滑条：先正(0→2) → 负折返(2→4) → 再正(4→6) */
const BACKFLOW_SP_SLIDE: Pattern = {
  id: 'p-slide-sp',
  name: 'SP 折返条',
  createdAt: 3,
  notes: [
    {
      type: 'Slide',
      connections: [
        { beat: 0, lane: 1 },
        { beat: 2, lane: 3, hidden: true },
        { beat: 4, lane: 5, hidden: true },
        { beat: 6, lane: 1 },
      ],
    } as ChartNote,
  ],
  bpmContext: {
    startBpm: 120,
    events: [
      { deltaBeat: 2, bpm: -120 },
      { deltaBeat: 4, bpm: 120 },
    ],
  },
};

/** 贴近 START 线粘贴时会被负 BPM 折到时间原点（pos < 0）之前的单键与滑条 */
const BACKFLOW_PAST_ORIGIN: Pattern = {
  id: 'p-past-origin',
  name: '折过原点',
  createdAt: 4,
  notes: [
    { type: 'Single', beat: 0, lane: 1, flick: true } as ChartNote,
    { type: 'Single', beat: 3, lane: 2, flick: true } as ChartNote,
    {
      type: 'Slide',
      connections: [
        { beat: 0, lane: 3 },
        { beat: 2, lane: 3 },
        { beat: 4, lane: 3, flick: true },
      ],
    } as ChartNote,
  ],
  bpmContext: { startBpm: -120, events: [] },
};

describe('issue 302 · 倒流区片段幽灵的滑条带体、原点裁切与小地图对齐', () => {
  it('普通 2 点倒流滑条：含 BPM 时带体向下折返且终点与尾端图标重合；不含 BPM 时向上延伸', () => {
    const plain = makeRig(BACKFLOW_SLIDE_2PT, false);
    const { proxy: plainCtx, calls: plainCalls } = makeRecordingCtx();
    renderToolPreview(plainCtx, plain.c, plain.rc);
    const plainTx = plainCalls.filter(([k]) => k === 'transform').map(([, v]) => v as number[]);
    expect(plainTx).toHaveLength(1);
    expect(plainTx[0]![3]).toBeLessThan(0); // dy/len < 0：向上延伸
    expect(plain.drawnAt).toHaveLength(2);
    expect(plain.drawnAt[1]).toBeLessThan(plain.drawnAt[0]!);

    const folded = makeRig(BACKFLOW_SLIDE_2PT, true);
    const { proxy: foldedCtx, calls: foldedCalls } = makeRecordingCtx();
    renderToolPreview(foldedCtx, folded.c, folded.rc);
    const foldedTx = foldedCalls.filter(([k]) => k === 'transform').map(([, v]) => v as number[]);
    expect(foldedTx).toHaveLength(1);
    const [, , , dyDir, , p1y] = foldedTx[0]!;
    expect(dyDir).toBeGreaterThan(0); // dy/len > 0：向下折返
    expect(folded.drawnAt).toHaveLength(2);
    expect(folded.drawnAt[1]).toBeGreaterThan(folded.drawnAt[0]!);
    // 带体起终点与两个端点图标的 canvasY 严格重合（不再脱节）
    expect(p1y).toBeCloseTo(folded.drawnAt[0]!, 6);
    expect(p1y + dyDir * folded.drawnBandHeights[0]!).toBeCloseTo(folded.drawnAt[1]!, 6);
  });

  it('SP 折返滑条：含 BPM 时带体按倒流区切成三段折返并贴合端点；不含 BPM 时单调向上', () => {
    const plain = makeRig(BACKFLOW_SP_SLIDE, false, { previewSlideBands: true });
    const { proxy: plainCtx, calls: plainCalls } = makeRecordingCtx();
    renderToolPreview(plainCtx, plain.c, plain.rc);
    const plainFills = plainCalls.filter(([k]) => k === 'fill');
    expect(plainFills).toHaveLength(1); // 无折返 → 1 条单调 run

    const folded = makeRig(BACKFLOW_SP_SLIDE, true, { previewSlideBands: true });
    const { proxy: foldedCtx, calls: foldedCalls } = makeRecordingCtx();
    renderToolPreview(foldedCtx, folded.c, folded.rc);
    const foldedFills = foldedCalls.filter(([k]) => k === 'fill');
    expect(foldedFills).toHaveLength(3); // 正 → 负折返 → 正：切成 3 条 y 单调 run

    // 只收集带体多边形（beginPath → fill）的顶点 y，排除 BPM 虚线（beginPath → stroke）
    const polyYs: number[] = [];
    let currentPathYs: number[] = [];
    for (const [k, v] of foldedCalls) {
      if (k === 'beginPath') currentPathYs = [];
      else if (k === 'moveTo' || k === 'lineTo') currentPathYs.push((v as number[])[1]!);
      else if (k === 'fill') polyYs.push(...currentPathYs);
    }
    const yAtBeat2 = folded.c.virtualToCanvas(0, folded.c.getNoteVirtualY(2)).y;
    const yAtBeat4 = folded.c.virtualToCanvas(0, folded.c.getNoteVirtualY(4)).y;
    const yAtBeat8 = folded.c.virtualToCanvas(0, folded.c.getNoteVirtualY(8)).y;
    expect(folded.drawnAt).toHaveLength(2);
    expect(folded.drawnAt[0]).toBeCloseTo(yAtBeat2, 6);
    expect(folded.drawnAt[1]).toBeCloseTo(yAtBeat4, 6);
    // 带体最高点停在折返峰 beat 4，绝不冲到原正 BPM 的 beat 8
    expect(Math.min(...polyYs)).toBeCloseTo(yAtBeat4, 6);
    expect(Math.min(...polyYs)).toBeGreaterThan(yAtBeat8 + 100);
    expect(Math.max(...polyYs)).toBeCloseTo(yAtBeat2, 6);
  });

  it('负 BPM 把尾部折到 START 线以下（pos < 0）时，幽灵图标、flick 挂件与全负子段同步隐藏（与实绘一致）', () => {
    // 锚点在 beat 1（pos = +220）：beat 1 可见，beat 3/4/5 均被 -120 折到 pos < 0
    const rig = makeRig(BACKFLOW_PAST_ORIGIN, true, { anchorBeat: 1 });
    const { proxy, calls } = makeRecordingCtx();
    renderToolPreview(proxy, rig.c, rig.rc);

    // 仅 beat 1 的单键 + beat 1 的滑条首端点共 2 枚图标渲染；pos < 0 的单键/中间结点/尾端点全部隐藏
    expect(rig.drawnAt).toHaveLength(2);
    // 仅 beat 1 的单键 flick 画挂件；pos < 0 的单键 flick 与滑条尾端 flick 均不画
    expect(rig.decoratorsAt).toHaveLength(1);
    // 滑条两段里只有跨原点的 beat 1→3 铺带（1 次 transform），两端全负的 beat 3→5 裁掉
    expect(calls.filter(([k]) => k === 'transform')).toHaveLength(1);
  });

  it('窄画布启用 rightReservedWidth（小地图）时，含 BPM 幽灵与主画布几何对齐不漂移', () => {
    const rig = makeRig(BACKFLOW, true, { surface: { w: 260, h: 900 }, rightReservedWidth: 60 });
    const { proxy } = makeRecordingCtx();
    renderToolPreview(proxy, rig.c, rig.rc);

    expect(rig.drawnPoints).toHaveLength(2);
    const expectedFirst = rig.c.virtualToCanvas(
      rig.c.getNoteVirtualX(rig.anchorLane),
      rig.c.getNoteVirtualY(rig.anchorBeat),
    );
    expect(rig.drawnPoints[0]!.x).toBeCloseTo(expectedFirst.x, 6);
    expect(rig.drawnPoints[0]!.y).toBeCloseTo(expectedFirst.y, 6);
  });
});
