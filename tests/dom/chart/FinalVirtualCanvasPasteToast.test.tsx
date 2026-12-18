// @vitest-environment jsdom
// issue 304 运行时 DOM 锁测：FinalVirtualCanvas 消费 paste toast op 且受 readOnly 门控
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
import { ChartCodeEditorProvider } from '@/src/chart/components/code-editor/ChartCodeEditorProvider';
import * as ToastModule from '@/src/ui/Toast';
import { t } from '@/src/i18n';
import { renderWithProviders } from '@/tests/support/providers';
import { stubPageShellEnv } from '@/tests/support/domEnv';
import { seedZhSettings } from '@/tests/support/storage';
import type { ChartNote } from '@/src/chart/types';

stubPageShellEnv();

const SURFACE = { w: 750, h: 900 };
const BEAT_DISPLAY = 4;

function setupPasteCanvas(options: { readOnly: boolean }) {
  const notes: ChartNote[] = [{ type: 'BPM', beat: 0, bpm: 120 }];
  const geometry = new ChartGeometry(
    [{ beat: 0, bpm: 120 }],
    { endBeat: 10 },
    SURFACE,
  );
  const canvasRef = createRef<FinalVirtualCanvasHandle>();
  const scrollHostRef = { current: null };
  const onReadonlyReject = vi.fn();
  let editing!: ReturnType<typeof useEditing>;
  let ui!: ReturnType<typeof useUI>;

  function Harness() {
    editing = useEditing();
    ui = useUI();
    return (
      <FinalVirtualCanvas
        ref={canvasRef}
        projectId="p-304"
        geometry={geometry}
        surface={SURFACE}
        scrollHostRef={scrollHostRef}
        readOnly={options.readOnly}
        onReadonlyReject={onReadonlyReject}
        active
      />
    );
  }

  const view = renderWithProviders(
    <ConfigProvider>
      <PlaybackProvider>
        <UIProvider>
          <EditingProvider>
            <ChartCodeEditorProvider projectId="p-304" readOnly={options.readOnly} onReadonlyReject={onReadonlyReject}>
              <Harness />
            </ChartCodeEditorProvider>
          </EditingProvider>
        </UIProvider>
      </PlaybackProvider>
    </ConfigProvider>,
  );

  // 组高 4 拍的剪贴板：在 beat 9 粘贴必然超过 endBeat=10（触发 past-end）
  act(() => {
    editing.setNotes(notes);
    editing.setClipboard([
      { type: 'Single', lane: 2, beat: 0 },
      { type: 'Single', lane: 2, beat: 4 },
    ]);
    ui.setArmedTool('paste');
  });

  const canvasEl = view.container.querySelector('canvas')!;
  vi.spyOn(canvasEl, 'getBoundingClientRect').mockReturnValue({
    left: 0, top: 0, right: SURFACE.w, bottom: SURFACE.h,
    width: SURFACE.w, height: SURFACE.h, x: 0, y: 0, toJSON: () => {},
  });

  const scaledBounds = geometry.scaledVirtualBounds(1);
  const initialScrollY = Math.max(
    scaledBounds.minY,
    Math.min(scaledBounds.maxY - SURFACE.h, geometry.totalVirtualHeight(1) - SURFACE.h),
  );

  const px = geometry.virtualToCanvas(
    geometry.noteVirtualX(2),
    geometry.noteVirtualY(9, 0, 1, BEAT_DISPLAY),
    { scrollX: 0, scrollY: initialScrollY, scale: 1 },
  );

  return { canvasEl, px, onReadonlyReject, canvasRef, geometry, initialScrollY };
}

beforeEach(() => {
  window.localStorage.clear();
  seedZhSettings();
  vi.restoreAllMocks();
});

describe('issue 304 · FinalVirtualCanvas 粘贴 Toast 运行时与 readOnly 门控', () => {
  it('可编辑画布粘贴越出末端（past-end）时通过 showToast 提示 warn', () => {
    const toastSpy = vi.spyOn(ToastModule, 'showToast');
    const { canvasEl, px } = setupPasteCanvas({ readOnly: false });

    act(() => {
      fireEvent.mouseDown(canvasEl, { clientX: px.x, clientY: px.y, button: 0 });
      fireEvent.mouseUp(canvasEl, { clientX: px.x, clientY: px.y, button: 0 });
    });

    expect(toastSpy).toHaveBeenCalledTimes(1);
    expect(toastSpy).toHaveBeenCalledWith(t('pasteToast.pastEnd'), 'warn');
  });

  it('只读画布（readOnly=true）点击触发 past-end 时不弹 pastEnd toast', () => {
    const toastSpy = vi.spyOn(ToastModule, 'showToast');
    const { canvasEl, px } = setupPasteCanvas({ readOnly: true });

    act(() => {
      fireEvent.mouseDown(canvasEl, { clientX: px.x, clientY: px.y, button: 0 });
      fireEvent.mouseUp(canvasEl, { clientX: px.x, clientY: px.y, button: 0 });
    });

    expect(toastSpy).not.toHaveBeenCalled();
  });

  it('issue 305：末条负 BPM 谱面上 execPaste（Ctrl+V）不因 chartEndBeat 倒退被静默拦截', () => {
    const notes: ChartNote[] = [{ type: 'BPM', beat: 0, bpm: 120 }, { type: 'BPM', beat: 8, bpm: -120 }];
    const geometry = new ChartGeometry(
      [{ beat: 0, bpm: 120 }, { beat: 8, bpm: -120 }],
      { seconds: 10 },
      SURFACE,
    );
    // 末条负 BPM 导致 chartEndBeat 反向外推小于 beat 4（t=2s）
    expect(geometry.chartEndBeat).toBeLessThan(4);

    const canvasRef = createRef<FinalVirtualCanvasHandle>();
    const scrollHostRef = { current: null };
    let editing!: ReturnType<typeof useEditing>;
    function Harness() {
      editing = useEditing();
      return (
        <FinalVirtualCanvas
          ref={canvasRef}
          projectId="p-305"
          geometry={geometry}
          surface={SURFACE}
          scrollHostRef={scrollHostRef}
          active
        />
      );
    }

    const view = renderWithProviders(
      <ConfigProvider>
        <PlaybackProvider>
          <UIProvider>
            <EditingProvider>
              <ChartCodeEditorProvider projectId="p-305">
                <Harness />
              </ChartCodeEditorProvider>
            </EditingProvider>
          </UIProvider>
        </PlaybackProvider>
      </ConfigProvider>,
    );

    const canvasEl = view.container.querySelector('canvas')!;
    vi.spyOn(canvasEl, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, right: SURFACE.w, bottom: SURFACE.h,
      width: SURFACE.w, height: SURFACE.h, x: 0, y: 0, toJSON: () => {},
    });

    act(() => {
      editing.setNotes(notes);
      editing.setClipboard([{ type: 'Single', lane: 2, beat: 0 }]);
    });

    const scaledBounds = geometry.scaledVirtualBounds(1);
    const initialScrollY = Math.max(
      scaledBounds.minY,
      Math.min(scaledBounds.maxY - SURFACE.h, geometry.totalVirtualHeight(1) - SURFACE.h),
    );
    const px = geometry.virtualToCanvas(
      geometry.noteVirtualX(2),
      geometry.noteVirtualY(4, 0, 1, BEAT_DISPLAY),
      { scrollX: 0, scrollY: initialScrollY, scale: 1 },
    );

    act(() => {
      fireEvent.mouseMove(canvasEl, { clientX: px.x, clientY: px.y });
    });
    act(() => {
      canvasRef.current?.execPaste?.();
    });

    // t = 2s 在 [{0,120}, {8,-120}] 倒流区上对应最大 beat 解 beat = 12（均满足 pos <= chartEndVirtualY）
    expect(editing.notes.some((n) => n.type === 'Single' && n.beat === 12 && n.lane === 2)).toBe(true);
  });
});
