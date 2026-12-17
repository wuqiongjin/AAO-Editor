// @vitest-environment jsdom
// issue 294 · 曲线作用浮标（CurveApplyChip）DOM 与生命周期锁测：
// 覆盖弹出条件、两阶段面板调参跟随（防误改 vs 实时重算）、单步原子替换历史、
// 填充态面板幅度/包络置灰提示、以及滚出视口/播放/切工具/切页/Esc 自动落定。
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ConfigProvider } from '@/src/app/providers/ConfigProvider';
import { EditingProvider } from '@/src/app/providers/EditingProvider';
import { PlaybackProvider } from '@/src/app/providers/PlaybackProvider';
import { UIProvider, useUI, type ArmedTool } from '@/src/app/providers/UIProvider';
import { useEditing, usePlaybackState } from '@/src/app/ProviderTree';
import CurveApplyChip from '@/src/pages/workspace/CurveApplyChip';
import CurveOptionsCapsule from '@/src/pages/workspace/CurveOptionsCapsule';
import {
  getCurveApplySession,
  setCurveApplyAnchor,
  setCurveApplySession,
} from '@/src/chart/editing/curveApplyStore';
import {
  computeSessionBounds,
  recomputeSessionNotes,
  type CurveApplyAnchor,
} from '@/src/chart/editing/CurveApplySession';
import { effectiveSpanParams, regenerateSpan } from '@/src/chart/editing/SpanCurve';
import type { CurveConfig } from '@/src/chart/editing/CurveTool';
import type { ChartNote, SlideNote } from '@/src/chart/types';
import { setActiveUiLanguage } from '@/src/i18n';
import { seedZhSettings } from '@/tests/support/storage';

const BPM: ChartNote = { type: 'BPM', beat: 0, bpm: 120 };

const DEFAULT_ANCHOR: CurveApplyAnchor = {
  left: 300,
  right: 380,
  top: 120,
  bottom: 260,
  trackLeft: 260,
  trackRight: 420,
  canvasW: 900,
  canvasH: 600,
  spanCount: 1,
  rightSafeInset: 16,
};

let latestEditing: ReturnType<typeof useEditing> | null = null;
let latestUI: ReturnType<typeof useUI> | null = null;
let latestPlayback: ReturnType<typeof usePlaybackState> | null = null;

function Harness({ active = true }: { active?: boolean }) {
  latestEditing = useEditing();
  latestUI = useUI();
  latestPlayback = usePlaybackState();
  return (
    <>
      <CurveOptionsCapsule />
      <CurveApplyChip active={active} />
    </>
  );
}

function mountHarness(curvePatch: Record<string, unknown> = {}, active = true) {
  seedZhSettings({
    curve: { family: 'sine', type: 'in', precision: 16, templateId: 'zigzag', ...curvePatch },
    layout: { curveCapsuleOpen: true },
  });
  return render(
    <ConfigProvider>
      <EditingProvider>
        <PlaybackProvider>
          <UIProvider>
            <Harness active={active} />
          </UIProvider>
        </PlaybackProvider>
      </EditingProvider>
    </ConfigProvider>,
  );
}

function openSession(config: CurveConfig, baseTemplateId = 'arc') {
  const baseSlide = regenerateSpan(
    { type: 'Slide', connections: [{ beat: 4, lane: 2 }, { beat: 8, lane: 2 }] },
    0,
    { kind: 'template', templateId: baseTemplateId, precision: 16 },
    4,
  ) as SlideNote;
  const baseNotes: ChartNote[] = [BPM, baseSlide];
  const targets = [{ noteIndex: 1, ordinals: new Set([0]) }];
  const appliedNotes = recomputeSessionNotes(baseNotes, targets, config, 'replace', 4);
  const bounds = computeSessionBounds(appliedNotes, targets, 4)!;
  act(() => {
    latestUI!.setArmedTool('curve' as ArmedTool);
    latestEditing!.resetNotes(baseNotes);
    latestEditing!.handleNotesChange(appliedNotes);
    setCurveApplyAnchor(DEFAULT_ANCHOR);
    setCurveApplySession({
      baseNotes,
      targets,
      mode: 'replace',
      engaged: false,
      appliedNotes,
      config,
      bounds,
    });
  });
  return { baseNotes, appliedNotes };
}

const chip = () => screen.queryByRole('group', { name: '曲线作用浮标' });
const chipBtn = (name: string) => within(chip()!).getByRole('button', { name });

describe('issue 294 · CurveApplyChip 交互与生命周期', () => {
  beforeEach(() => {
    window.localStorage.clear();
    setActiveUiLanguage('zh-CN');
    setCurveApplySession(null);
    setCurveApplyAnchor(null);
    latestEditing = null;
    latestUI = null;
    latestPlayback = null;
  });

  afterEach(() => {
    act(() => {
      setCurveApplySession(null);
      setCurveApplyAnchor(null);
    });
  });

  it('阶段一（未点浮标）改曲线面板直接落定关闭、不反改刚才那条滑条', () => {
    mountHarness({ templateId: 'zigzag' });
    const { appliedNotes } = openSession(latestUI!.curveConfig);
    expect(chip()).toBeInTheDocument();
    expect(chipBtn('替换')).toHaveAttribute('aria-pressed', 'true');
    expect(chipBtn('沿线')).toBeInTheDocument();
    expect(chipBtn('填充')).toBeInTheDocument();

    // 未点浮标直接改面板参数 → 浮标立刻关闭，刚才那条滑条保持 appliedNotes 不变
    act(() => {
      latestUI!.setCurveConfig({ ...latestUI!.curveConfig, templateDensity: 2 });
    });
    expect(chip()).not.toBeInTheDocument();
    expect(getCurveApplySession()).toBeNull();
    expect(latestEditing!.notes).toBe(appliedNotes);
  });

  it('阶段二（点过沿线/填充）实时基于原曲线重算，只占 1 步撤销且填充时置灰面板幅度与包络', () => {
    mountHarness({ templateId: 'zigzag' });
    const { baseNotes } = openSession(latestUI!.curveConfig);
    expect(latestEditing!.history).toHaveLength(2);

    // 点「填充」→ 进入阶段二，只占 1 步撤销，面板幅度与包络置灰
    fireEvent.click(chipBtn('填充'));
    expect(getCurveApplySession()?.mode).toBe('fill');
    expect(getCurveApplySession()?.engaged).toBe(true);
    expect(latestEditing!.history).toHaveLength(2);
    expect(effectiveSpanParams(latestEditing!.notes[1] as SlideNote)[0]).toBeUndefined();

    const form = screen.getByRole('group', { name: '曲线配置' });
    expect(within(form).getByText('幅度').closest('.ccp__ctrl-row')).toHaveClass('is-disabled');
    const envGroup = within(form).getByRole('group', { name: '包络' });
    expect(within(envGroup).getAllByRole('button').every((b) => (b as HTMLButtonElement).disabled)).toBe(true);

    // 阶段二调段密 → 基于原曲线实时重算，栈深仍为 2
    const beforeTweak = latestEditing!.notes;
    act(() => {
      latestUI!.setCurveConfig({ ...latestUI!.curveConfig, templateDensity: 2 });
    });
    expect(chip()).toBeInTheDocument();
    expect(latestEditing!.notes).not.toBe(beforeTweak);
    expect(latestEditing!.history).toHaveLength(2);

    // 回切「替换」仍保持 engaged = true（可继续对比调参），且面板解除置灰
    fireEvent.click(chipBtn('替换'));
    expect(getCurveApplySession()?.engaged).toBe(true);
    expect(within(form).getByText('幅度').closest('.ccp__ctrl-row')).not.toHaveClass('is-disabled');

    // 撤销一次直接回到操作前的 baseNotes，且浮标自动关闭
    act(() => {
      latestEditing!.undo();
    });
    expect(latestEditing!.notes).toEqual(baseNotes);
    expect(chip()).not.toBeInTheDocument();
  });

  it('pulse（尖刺）露出三态按钮；arc 仅露出替换/沿线', () => {
    mountHarness({ templateId: 'pulse' });
    openSession(latestUI!.curveConfig);
    expect(chipBtn('替换')).toBeInTheDocument();
    expect(chipBtn('沿线')).toBeInTheDocument();
    expect(chipBtn('填充')).toBeInTheDocument();

    act(() => {
      setCurveApplySession(null);
      latestUI!.setCurveConfig({ ...latestUI!.curveConfig, templateId: 'arc' });
    });
    openSession(latestUI!.curveConfig, 's-curve');
    expect(chipBtn('替换')).toBeInTheDocument();
    expect(chipBtn('沿线')).toBeInTheDocument();
    expect(within(chip()!).queryByRole('button', { name: '填充' })).not.toBeInTheDocument();
  });

  it('Esc 仅落定浮标且不冒泡；滚出视口 / 播放 / 切工具 / 切页 / 点 ✓ 均自动落定', () => {
    const view = mountHarness({ templateId: 'zigzag' });

    // 1. Esc 只关浮标，不传播到外层监听器，也不退出曲线工具
    openSession(latestUI!.curveConfig);
    const outerEsc = vi.fn();
    window.addEventListener('keydown', outerEsc);
    fireEvent.keyDown(window, { key: 'Escape' });
    window.removeEventListener('keydown', outerEsc);
    expect(chip()).not.toBeInTheDocument();
    expect(outerEsc).not.toHaveBeenCalled();
    expect(latestUI!.armedTool).toBe('curve');

    // 2. 点 ✓ 落定
    openSession(latestUI!.curveConfig);
    fireEvent.click(chipBtn('落定'));
    expect(chip()).not.toBeInTheDocument();

    // 3. 完全滚出视口自动落定
    openSession(latestUI!.curveConfig);
    act(() => {
      setCurveApplyAnchor({ ...DEFAULT_ANCHOR, top: -180, bottom: -10 });
    });
    expect(chip()).not.toBeInTheDocument();

    // 4. 开始播放自动落定
    openSession(latestUI!.curveConfig);
    act(() => {
      latestPlayback!.setIsPlaying(true);
    });
    expect(chip()).not.toBeInTheDocument();
    act(() => {
      latestPlayback!.setIsPlaying(false);
    });

    // 5. 切走曲线工具自动落定
    openSession(latestUI!.curveConfig);
    act(() => {
      latestUI!.setArmedTool('single');
    });
    expect(chip()).not.toBeInTheDocument();

    // 6. 切走工作台页（active=false）自动落定
    openSession(latestUI!.curveConfig);
    view.rerender(
      <ConfigProvider>
        <EditingProvider>
          <PlaybackProvider>
            <UIProvider>
              <Harness active={false} />
            </UIProvider>
          </PlaybackProvider>
        </EditingProvider>
      </ConfigProvider>,
    );
    expect(chip()).not.toBeInTheDocument();
  });
});
