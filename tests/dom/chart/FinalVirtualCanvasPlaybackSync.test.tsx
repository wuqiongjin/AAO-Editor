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

function setupCanvas(initialNotes: ChartNote[], initialTool: Parameters<ReturnType<typeof useUI>['setArmedTool']>[0] = null) {
  const geometry = new ChartGeometry(
    initialNotes.filter((n): n is Extract<ChartNote, { type: 'BPM' }> => n.type === 'BPM'),
    { endBeat: 100 },
    SURFACE,
  );
  const canvasRef = createRef<FinalVirtualCanvasHandle>();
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
});
