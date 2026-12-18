// @vitest-environment jsdom
// issue 286 #3 / #6 锁测：FinalVirtualCanvas 播放态视口同步
// 1. 播放中 scrollYRef 推进而 React viewport state 未变时：
//    - execDelete / execMirror / execMirrorVertical / execCurve / execCopy / execCut / execNoteCode
//      命中当前 liveViewport 下的音符（及 BPM 兜底）而非开播前旧音符；
// 2. 播放 RAF setScrollY(scrollY, 'playback') 期间：
//    - 左键单击正常在按下瞄准的拍位/轨道放置音符；
//    - 右键单击正常点删按下时瞄准的音符。
import '@testing-library/jest-dom/vitest';
import { createRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent } from '@testing-library/react';
import FinalVirtualCanvas, { type FinalVirtualCanvasHandle } from '@/src/chart/components/canvas/FinalVirtualCanvas';
import { ChartGeometry } from '@/src/chart/geometry/ChartGeometry';
import { ConfigProvider } from '@/src/app/providers/ConfigProvider';
import { PlaybackProvider } from '@/src/app/providers/PlaybackProvider';
import { UIProvider } from '@/src/app/providers/UIProvider';
import { EditingProvider } from '@/src/app/providers/EditingProvider';
import { useEditing, useUI } from '@/src/app/ProviderTree';
import { ChartCodeEditorProvider, useChartCodeEditor } from '@/src/chart/components/code-editor/ChartCodeEditorProvider';
import { renderWithProviders } from '@/tests/support/providers';
import { stubPageShellEnv } from '@/tests/support/domEnv';
import { seedZhSettings } from '@/tests/support/storage';
import type { ChartNote, SlideNote } from '@/src/chart/types';

stubPageShellEnv();

const SURFACE = { w: 750, h: 900 };
const BEAT_DISPLAY = 4;

function setupCanvas(
  initialNotes: ChartNote[],
  initialTool: Parameters<ReturnType<typeof useUI>['setArmedTool']>[0] = null,
  extra?: {
    onScrollChange?: (scrollY: number, virtualHeight: number) => void;
    scrollHostEl?: HTMLDivElement | null;
    judgeLineOffsetY?: number;
  },
) {
  const geometry = new ChartGeometry(
    initialNotes.filter((n): n is Extract<ChartNote, { type: 'BPM' }> => n.type === 'BPM'),
    { endBeat: 100 },
    SURFACE,
  );
  const canvasRef = createRef<FinalVirtualCanvasHandle>();
  const scrollHostRef = { current: extra?.scrollHostEl ?? null };
  let editing!: ReturnType<typeof useEditing>;
  let ui!: ReturnType<typeof useUI>;
  let codeEditor!: ReturnType<typeof useChartCodeEditor>;

  function Harness() {
    editing = useEditing();
    ui = useUI();
    codeEditor = useChartCodeEditor();
    return (
      <FinalVirtualCanvas
        ref={canvasRef}
        projectId="p-286"
        geometry={geometry}
        surface={SURFACE}
        scrollHostRef={scrollHostRef}
        onScrollChange={extra?.onScrollChange}
        judgeLineOffsetY={extra?.judgeLineOffsetY}
        active
      />
    );
  }

  const view = renderWithProviders(
    <ConfigProvider>
      <PlaybackProvider>
        <UIProvider>
          <EditingProvider>
            <ChartCodeEditorProvider projectId="p-286">
              <Harness />
            </ChartCodeEditorProvider>
          </EditingProvider>
        </UIProvider>
      </PlaybackProvider>
    </ConfigProvider>,
  );

  act(() => {
    editing.setNotes(initialNotes);
    ui.setArmedTool(initialTool);
  });

  const canvasEl = view.container.querySelector('canvas')!;
  vi.spyOn(canvasEl, 'getBoundingClientRect').mockReturnValue({
    left: 0, top: 0, right: SURFACE.w, bottom: SURFACE.h,
    width: SURFACE.w, height: SURFACE.h, x: 0, y: 0, toJSON: () => {},
  });

  // 初始 React viewport.scrollY = initialScrollY（底部对齐）
  const scaledBounds = geometry.scaledVirtualBounds(1);
  const initialScrollY = Math.max(
    scaledBounds.minY,
    Math.min(scaledBounds.maxY - SURFACE.h, geometry.totalVirtualHeight(1) - SURFACE.h),
  );

  const canvasPxAt = (lane: number, beat: number, scrollY: number) =>
    geometry.virtualToCanvas(
      geometry.noteVirtualX(lane),
      geometry.noteVirtualY(beat, 0, 1, BEAT_DISPLAY),
      { scrollX: 0, scrollY, scale: 1 },
    );

  return {
    geometry,
    canvasEl,
    canvasRef,
    initialScrollY,
    canvasPxAt,
    getNotes: () => editing.notes,
    getClipboard: () => editing.clipboard,
    getCodeTarget: () => codeEditor.target,
    closeCode: () => codeEditor.close(),
    getUi: () => ui,
  };
}

beforeEach(() => {
  window.localStorage.clear();
  seedZhSettings();
});

describe('issue 286 #3 / #6 · FinalVirtualCanvas 播放态 hover/执行键视口同步与点击不吞', () => {
  it('播放中 scrollYRef 推进而 viewport state 未变时，各 exec* 命中当前 liveViewport 下的音符与 BPM 兜底', () => {
    const notes: ChartNote[] = [
      { type: 'BPM', beat: 0, bpm: 120 },
      // Note A：开播瞬间光标悬停其上（lane 1, beat 2）
      { type: 'Single', lane: 1, beat: 2, subBeat: 0 },
      // Note B：播放推进后滚入光标同一像素下的音符（lane 1, beat 10）
      { type: 'Single', lane: 1, beat: 10, subBeat: 0 },
      // BPM 线：进一步滚动后滚入同一像素 Y 的 BPM 线（beat 16）
      { type: 'BPM', beat: 16, bpm: 160 },
      // 滑条：滚入光标同一像素的斜向滑条段（lane 1→5, beat 20..24），供 execCurve 与 execMirrorVertical 测试
      {
        type: 'Slide',
        connections: [
          { beat: 20, lane: 1, subBeat: 0 },
          { beat: 24, lane: 5, subBeat: 0 },
        ],
      } as SlideNote,
    ];

    const h = setupCanvas(notes);
    // 开播前悬停在 Note A (lane 1, beat 2) — y ≈ 460px（画布内）
    const ptA = h.canvasPxAt(1, 2, h.initialScrollY);
    act(() => {
      fireEvent.mouseMove(h.canvasEl, { clientX: ptA.x, clientY: ptA.y });
    });

    // 算出让指定 beat 恰好滚到同一像素 Y = ptA.y 的 scrollY
    const scrollYFor = (beat: number) =>
      h.geometry.noteVirtualY(beat, 0, 1, BEAT_DISPLAY) - ptA.y;

    const scrollB = scrollYFor(10);
    act(() => {
      h.canvasRef.current!.setPlaybackActive?.(true);
      h.canvasRef.current!.setScrollY(scrollB, 'playback');
    });

    // 1. execCopy：复制的是 Note B (beat 10) 而非旧 Note A (beat 2)
    act(() => h.canvasRef.current!.execCopy?.());
    expect(h.getClipboard()).toEqual([{ type: 'Single', lane: 1, beat: 10, subBeat: 0 }]);

    // 2. execMirror：左右翻转 Note B (lane 1 → lane 5)，Note A 保持在 lane 1
    act(() => h.canvasRef.current!.execMirror?.());
    expect(h.getNotes()).toContainEqual({ type: 'Single', lane: 5, beat: 10, subBeat: 0 });
    expect(h.getNotes()).toContainEqual({ type: 'Single', lane: 1, beat: 2, subBeat: 0 });

    // 把光标移回翻转后的 Note B (lane 5, beat 10) 对应的像素位置后再继续测其余 exec*
    const ptB5 = h.canvasPxAt(5, 10, scrollB);
    act(() => {
      fireEvent.mouseMove(h.canvasEl, { clientX: ptB5.x, clientY: ptB5.y });
      h.canvasRef.current!.setScrollY(scrollB, 'playback');
    });

    // 3. execNoteCode：打开 Note B（索引 2）而非 Note A（索引 1）
    act(() => h.canvasRef.current!.execNoteCode?.());
    expect(h.getCodeTarget()).toEqual({ kind: 'note', noteIndex: 2 });
    act(() => h.closeCode());

    // 4. 滚到斜向滑条中部（lane 3, beat 22）→ 先测 execMirrorVertical（上下翻转端点 lane 1@20 ↔ lane 5@24），再测 execCurve 重烘焙
    const scrollSlide = scrollYFor(22);
    const ptSlide = h.canvasPxAt(3, 22, scrollSlide);
    act(() => {
      fireEvent.mouseMove(h.canvasEl, { clientX: ptSlide.x, clientY: ptSlide.y });
      h.canvasRef.current!.setScrollY(scrollSlide, 'playback');
    });
    act(() => h.canvasRef.current!.execMirrorVertical?.());
    const slideAfterFlip = h.getNotes().find((n): n is SlideNote => n.type === 'Slide')!;
    expect(slideAfterFlip.connections[0]!.lane).toBe(5);
    expect(slideAfterFlip.connections[slideAfterFlip.connections.length - 1]!.lane).toBe(1);
    expect(h.getNotes()).toContainEqual({ type: 'Single', lane: 1, beat: 2, subBeat: 0 });

    // 5. 翻转后的滑条仍穿过 (lane 3, beat 22)，execCurve 重烘焙该滑条段而非停在旧音符上
    act(() => h.canvasRef.current!.execCurve?.());
    const slideAfterCurve = h.getNotes().find((n): n is SlideNote => n.type === 'Slide');
    expect(slideAfterCurve?.connections.length).toBeGreaterThan(2);

    // 6. 滚到 BPM 16 线恰好位于 ptA.y → 旧 Note A 不得遮蔽 execNoteCode 的 BPM 兜底
    act(() => {
      fireEvent.mouseMove(h.canvasEl, { clientX: ptA.x, clientY: ptA.y });
      h.canvasRef.current!.setScrollY(scrollYFor(16), 'playback');
    });
    act(() => h.canvasRef.current!.execNoteCode?.());
    expect(h.getCodeTarget()).toEqual({ kind: 'note', noteIndex: 3 });
    act(() => h.closeCode());

    // 7. 滚回 Note B（lane 5, beat 10）测 execCut 与 execDelete：
    act(() => {
      fireEvent.mouseMove(h.canvasEl, { clientX: ptB5.x, clientY: ptB5.y });
      h.canvasRef.current!.setScrollY(scrollB, 'playback');
    });
    act(() => h.canvasRef.current!.execCut?.());
    expect(h.getNotes().some((n) => n.type === 'Single' && n.beat === 10)).toBe(false);
    expect(h.getNotes().some((n) => n.type === 'Single' && n.beat === 2)).toBe(true);

    const h2 = setupCanvas([
      { type: 'BPM', beat: 0, bpm: 120 },
      { type: 'Single', lane: 1, beat: 2, subBeat: 0 },
      { type: 'Single', lane: 1, beat: 12, subBeat: 0 },
    ]);
    const ptA2 = h2.canvasPxAt(1, 2, h2.initialScrollY);
    act(() => {
      fireEvent.mouseMove(h2.canvasEl, { clientX: ptA2.x, clientY: ptA2.y });
    });
    act(() => {
      h2.canvasRef.current!.setPlaybackActive?.(true);
      h2.canvasRef.current!.setScrollY(
        h2.geometry.noteVirtualY(12, 0, 1, BEAT_DISPLAY) - ptA2.y,
        'playback',
      );
      h2.canvasRef.current!.execDelete?.();
    });
    expect(h2.getNotes()).toContainEqual({ type: 'Single', lane: 1, beat: 2, subBeat: 0 });
    expect(h2.getNotes().some((n) => n.type === 'Single' && n.beat === 12)).toBe(false);
  });

  it('播放期间 setScrollY(..., "playback") 后左键单击放音符与右键点删均不被吞', () => {
    const h = setupCanvas([
      { type: 'BPM', beat: 0, bpm: 120 },
      { type: 'Single', lane: 4, beat: 3, subBeat: 0 },
    ], 'single');

    act(() => {
      h.canvasRef.current!.setPlaybackActive?.(true);
    });

    // 1. 左键单击在 (lane 2, beat 2) 放置单键，期间触发两帧 playback scrollY 推进
    const placePx = h.canvasPxAt(2, 2, h.initialScrollY);
    act(() => {
      fireEvent.mouseDown(h.canvasEl, { button: 0, clientX: placePx.x, clientY: placePx.y });
      h.canvasRef.current!.setScrollY(h.initialScrollY - 120, 'playback');
      fireEvent.mouseUp(window, { button: 0, clientX: placePx.x, clientY: placePx.y });
    });
    expect(h.getNotes()).toContainEqual({ type: 'Single', lane: 2, beat: 2, subBeat: 0 });

    // 2. 右键点删 (lane 4, beat 3)，期间触发 playback scrollY 推进
    const scrollAfter = h.initialScrollY - 120;
    const delPx = h.canvasPxAt(4, 3, scrollAfter);
    act(() => {
      fireEvent.mouseDown(h.canvasEl, { button: 2, clientX: delPx.x, clientY: delPx.y });
      h.canvasRef.current!.setScrollY(scrollAfter - 120, 'playback');
      fireEvent.mouseUp(window, { button: 2, clientX: delPx.x, clientY: delPx.y });
    });
    expect(h.getNotes().some((n) => n.type === 'Single' && n.lane === 4 && n.beat === 3)).toBe(false);
    expect(h.getNotes()).toContainEqual({ type: 'Single', lane: 2, beat: 2, subBeat: 0 });
  });

  it('issue 301 · 播放中画布非 Ctrl 滚轮被拦截不改 scrollHost，缩放时 onScrollChange 上报实时 scrollYRef 且补偿判定线偏移', () => {
    const hostEl = document.createElement('div');
    let hostScrollTop = 500;
    Object.defineProperty(hostEl, 'clientHeight', { configurable: true, get: () => SURFACE.h });
    Object.defineProperty(hostEl, 'scrollTop', {
      configurable: true,
      get: () => hostScrollTop,
      set: (v: number) => { hostScrollTop = v; },
    });

    const onScrollChange = vi.fn();
    const h = setupCanvas([{ type: 'BPM', beat: 0, bpm: 120 }], null, {
      onScrollChange,
      scrollHostEl: hostEl,
      judgeLineOffsetY: 180,
    });

    const liveScrollY = h.initialScrollY - 2400;
    act(() => {
      h.canvasRef.current!.setPlaybackActive?.(true);
      h.canvasRef.current!.setScrollY(liveScrollY, 'playback');
    });
    onScrollChange.mockClear();

    // 1) 播放中 Shift+滚轮（原本会走 applyChartWheelScroll 写 host.scrollTop）与普通滚轮均被 preventDefault 拦截
    const shiftWheel = new WheelEvent('wheel', { deltaY: 120, shiftKey: true, bubbles: true, cancelable: true });
    h.canvasEl.dispatchEvent(shiftWheel);
    expect(shiftWheel.defaultPrevented).toBe(true);
    expect(hostScrollTop).toBe(500);

    const plainWheel = new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true });
    h.canvasEl.dispatchEvent(plainWheel);
    expect(plainWheel.defaultPrevented).toBe(true);
    expect(hostScrollTop).toBe(500);

    // 2) 播放中 Ctrl+滚轮缩放：照常生效，judgeLineOffsetY>0 时同步补偿 scrollYRef，且 onScrollChange 上报实时值而非开播前旧值
    const beforeScale = h.canvasRef.current!.getLiveScroll!().effectiveScale;
    act(() => {
      const ctrlWheel = new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, bubbles: true, cancelable: true });
      h.canvasEl.dispatchEvent(ctrlWheel);
      expect(ctrlWheel.defaultPrevented).toBe(true);
    });
    const afterLive = h.canvasRef.current!.getLiveScroll!();
    expect(afterLive.effectiveScale).toBeGreaterThan(beforeScale);
    const expectedLiveY = liveScrollY + 180 * (1 / afterLive.effectiveScale - 1 / beforeScale);
    expect(afterLive.scrollY).toBeCloseTo(expectedLiveY, 6);
    expect(onScrollChange).toHaveBeenCalled();
    const lastReport = onScrollChange.mock.calls[onScrollChange.mock.calls.length - 1]!;
    expect(lastReport[0]).toBeCloseTo(expectedLiveY, 6);
    expect(Math.abs(lastReport[0] - h.initialScrollY)).toBeGreaterThan(1000);
  });

  it('issue 301 · 暂停态顶栏缩放（ui.scale 通路）同样锚定判定线：scrollY 按 dOff 同步位移并上报新值', () => {
    const onScrollChange = vi.fn();
    const h = setupCanvas([{ type: 'BPM', beat: 0, bpm: 120 }], null, {
      onScrollChange,
      judgeLineOffsetY: 180,
    });

    const before = h.canvasRef.current!.getLiveScroll!();
    // 缩小一档（保证不受 fitScale 钳制影响，必然产生真实缩放）
    const requested = before.effectiveScale * 0.85;
    onScrollChange.mockClear();
    act(() => { h.getUi().setScale(requested); });

    const after = h.canvasRef.current!.getLiveScroll!();
    expect(after.effectiveScale).toBeLessThan(before.effectiveScale);
    // 与 Ctrl+滚轮同一条判定线锚定公式：判定线处内容不动，scrollY 必然位移
    const expectedY = before.scrollY + 180 * (1 / after.effectiveScale - 1 / before.effectiveScale);
    expect(after.scrollY).toBeCloseTo(expectedY, 4);
    expect(Math.abs(after.scrollY - before.scrollY)).toBeGreaterThan(1);
    const last = onScrollChange.mock.calls[onScrollChange.mock.calls.length - 1]!;
    expect(last[0]).toBeCloseTo(expectedY, 4);
  });
});
