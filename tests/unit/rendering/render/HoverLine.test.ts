import { describe, it, expect } from 'vitest';
import { ChartGeometry } from '@/src/chart/geometry/ChartGeometry';
import { makeCoords } from '@/src/rendering/coords';
import { renderHoverInfo, renderHoverLine } from '@/src/rendering/render';
import { formatInMinuteTime } from '@/src/chart/geometry/TimeFormat';
import type { RenderCtx } from '@/src/rendering/types';
import type { ChartNote } from '@/src/chart/types';
import { makeRecordingCtx } from '@/tests/support/canvas';

const TEST_SURFACE = { w: 750, h: 900 };

describe('formatInMinuteTime 分内时间（issue 54 / issue 200）', () => {
  it('基本格式：默认标准档 SS.s 一位小数、分钟位省略', () => {
    expect(formatInMinuteTime(0)).toBe('00.0');
    expect(formatInMinuteTime(5.5)).toBe('05.5');
    expect(formatInMinuteTime(12.345)).toBe('12.3');
    expect(formatInMinuteTime(12.345, 'centisecond')).toBe('12.35'); // 高精度档两位小数
  });

  it('mod 60 循环：1 分钟后重置为 00.0，59.96+ 回绕', () => {
    expect(formatInMinuteTime(60)).toBe('00.0');
    expect(formatInMinuteTime(119.96)).toBe('00.0'); // 四舍五入到 120.0 → 回绕
    expect(formatInMinuteTime(121.5)).toBe('01.5');
  });

  it('负值与非有限值按 00.0 处理', () => {
    expect(formatInMinuteTime(-0.5)).toBe('00.0');
    expect(formatInMinuteTime(NaN)).toBe('00.0');
    expect(formatInMinuteTime(Infinity)).toBe('00.0');
  });
});

describe('renderHoverLine / renderHoverInfo（issue 54）', () => {
  const bpm120 = [{ beat: 0, bpm: 120 }]; // 120bpm：1 拍 = 0.5s
  const notes: ChartNote[] = [
    { type: 'Single', lane: 0, beat: 1, subBeat: 0 },
    { type: 'Single', lane: 1, beat: 3, subBeat: 0 },
    { type: 'BPM', beat: 5, bpm: 180 },
  ];

  function makeRc(hover: { cx: number; cy: number } | null) {
    const geometry = new ChartGeometry(bpm120, { endBeat: 8 } , TEST_SURFACE);
    const viewport = { scrollX: 0, scrollY: geometry.chartEndVirtualY, scale: 1 }; // 底部：beat0 在画布底边
    const c = makeCoords(geometry, viewport, 4, notes);
    const rc = { geometry, viewport, surface: TEST_SURFACE, chartEndBeat: 8, notes, hoverPos: hover, beatDisplay: 4 } as unknown as RenderCtx;
    return { c, rc };
  }

  it('hoverPos 为 null 时完全不绘制', () => {
    const { c, rc } = makeRc(null);
    const { proxy, calls } = makeRecordingCtx();
    renderHoverLine(proxy, c, rc);
    renderHoverInfo(proxy, c, rc);
    expect(calls.length).toBe(0);
  });

  it('线只在轨道宽度内：moveTo(trackBgX) → lineTo(trackBgX+trackBgWidth)，y = 鼠标 cy', () => {
    const { c, rc } = makeRc({ cx: 100, cy: 400 });
    const { trackBgX, trackBgWidth } = c.trackGeometry(1);
    const { proxy, calls } = makeRecordingCtx();
    renderHoverLine(proxy, c, rc);
    const moveTo = calls.filter(([k]) => k === 'moveTo');
    const lineTo = calls.filter(([k]) => k === 'lineTo');
    expect(moveTo[0]?.[1]).toEqual([trackBgX, 400]);
    expect(lineTo[0]?.[1]).toEqual([trackBgX + trackBgWidth, 400]);
  });

  it('左侧分内时间 / 右侧音符数，锚在轨道两侧外缘', () => {
    // 画布底部 scrollY=chartEndVirtualY：cy=900 处为 beat 0，cy=460 处为 beat 2（pos=440px）
    const { c, rc } = makeRc({ cx: 100, cy: 460 });
    const { proxy, calls } = makeRecordingCtx();
    renderHoverInfo(proxy, c, rc);
    const texts = calls.filter(([k]) => k === 'fillText') as [string, [string, number, number]][];
    expect(texts.length).toBe(2);
    const [timeText, countText] = texts.map(t => t[1][0]) as [string, string];
    expect(timeText).toBe('01.0'); // beat 2 @120bpm = 1.0s（分内时间，标准 1 位小数）
    expect(countText).toBe('♪ 1'); // 恰好在线上的音符计入（beat2 无音符，beat1 已过 → 1 条；beat3 未到）
    const aligns = calls.filter(([k]) => k === 'textAlign').map(([, v]) => v[0]);
    expect(aligns).toEqual(['right', 'left']);
  });

  it('高精度档：display.timePrecision 为 centisecond 时输出 2 位小数 SS.ss', () => {
    const { c, rc } = makeRc({ cx: 100, cy: 460 });
    rc.display = { timePrecision: 'centisecond' } as RenderCtx['display'];
    const { proxy, calls } = makeRecordingCtx();
    renderHoverInfo(proxy, c, rc);
    const texts = calls.filter(([k]) => k === 'fillText') as [string, [string, number, number]][];
    const [timeText] = texts.map(t => t[1][0]) as [string, string];
    expect(timeText).toBe('01.00');
  });

  it('毫秒档：display.timePrecision 为 millisecond 时输出 3 位小数 SS.sss', () => {
    const { c, rc } = makeRc({ cx: 100, cy: 460 });
    rc.display = { timePrecision: 'millisecond' } as RenderCtx['display'];
    const { proxy, calls } = makeRecordingCtx();
    renderHoverInfo(proxy, c, rc);
    const texts = calls.filter(([k]) => k === 'fillText') as [string, [string, number, number]][];
    const [timeText] = texts.map(t => t[1][0]) as [string, string];
    expect(timeText).toBe('01.000');
  });

  it('连续跟随：非整拍 Y 的读数按连续时间计算（不吸附）', () => {
    // cy=40 → pos = 2660 − (1760+40) = 860 → 时间 1.9545s → "01.95"；beat1、beat3 已过 → ♪ 2
    const { c, rc } = makeRc({ cx: 100, cy: 40 });
    rc.display = { timePrecision: 'centisecond' } as RenderCtx['display'];
    const { proxy, calls } = makeRecordingCtx();
    renderHoverInfo(proxy, c, rc);
    const texts = calls.filter(([k]) => k === 'fillText') as [string, [string, number, number]][];
    const [timeText, countText] = texts.map(t => t[1][0]) as [string, string];
    expect(timeText).toBe('01.95');
    expect(countText).toBe('♪ 2');
    void c;
  });
});

// issue 269：倒流区里「y → 拍」多值，hover 右沟槽 `♪ N` 必须与左侧时间取**同一时间轴口径**，
// 不能按最大 beat 解（否则进折返带提前计入、音符经过时不动）。
describe('issue 269 · 倒流区 hover 读数按时间轴', () => {
  const backflowBpm = [
    { beat: 0, bpm: 120 },
    { beat: 5, bpm: -240 },
    { beat: 6.5, bpm: 120 },
  ];
  const notes: ChartNote[] = [
    { type: 'Single', lane: 0, beat: 4.5 },  // t = 2.25
    { type: 'Single', lane: 1, beat: 6.25 }, // t = 2.1875
    { type: 'Single', lane: 2, beat: 7 },    // t = 2.375
  ];
  const geometry = new ChartGeometry(backflowBpm, { seconds: 4 }, TEST_SURFACE);
  // 让折返带 t ≈ 2.1~2.4 落在画布内（scrollY = chartEndVirtualY − 300）
  const viewport = { scrollX: 0, scrollY: geometry.chartEndVirtualY - 300, scale: 1 };
  const c = makeCoords(geometry, viewport, 4, notes);
  // 布局坐标 ↔ 画布 cy：pos = (chartEndVirtualY + surface.h − scrollY) − cy
  const posBase = geometry.chartEndVirtualY + TEST_SURFACE.h - viewport.scrollY;

  const readoutAt = (seconds: number): string => {
    const cy = posBase - seconds * geometry.virtualPxPerSecond;
    const rc = {
      geometry, viewport, surface: TEST_SURFACE, chartEndBeat: geometry.chartEndBeat,
      notes, hoverPos: { cx: 100, cy }, beatDisplay: 4,
    } as unknown as RenderCtx;
    const { proxy, calls } = makeRecordingCtx();
    renderHoverInfo(proxy, c, rc);
    const texts = calls.filter(([k]) => k === 'fillText') as [string, [string, number, number]][];
    return texts.map(t => t[1][0])[1] as string;
  };

  it('t=2.125（进折返带）：右读数 ♪ 0，不是按最大 beat 解的 2', () => {
    expect(readoutAt(2.125)).toBe('♪ 0');
  });

  it('B / A / C 依时间序经过时逐次 +1', () => {
    expect(readoutAt(2.1875)).toBe('♪ 1'); // B
    expect(readoutAt(2.25)).toBe('♪ 2');   // A
    expect(readoutAt(2.375)).toBe('♪ 3');  // C
  });
});
