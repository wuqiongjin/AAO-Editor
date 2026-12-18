import { describe, it, expect } from 'vitest';
import { readStripped, readSource } from '@/tests/support/source';

describe('chart-projects 06: 只读闸门与音频锁静态装配锁测', () => {
  it('FinalVirtualCanvas: applyOps 拦截 setNotes / openBpmEditor / setSlideBuffer / setCurveBuffer', () => {
    const src = readStripped('src/chart/components/canvas/FinalVirtualCanvas.tsx');
    expect(src).toMatch(/op\.t === 'setNotes'[\s\S]*?if \(readOnly\)[\s\S]*?onReadonlyReject\?.?\(\)/);
    expect(src).toMatch(/op\.t === 'setSlideBuffer'[\s\S]*?if \(readOnly/);
    expect(src).toMatch(/op\.t === 'setCurveBuffer'[\s\S]*?if \(readOnly/);
    expect(src).toMatch(/op\.t === 'openBpmEditor'[\s\S]*?if \(readOnly/);
    expect(src).toMatch(/commitBpmEdit[\s\S]*?if \(readOnly\)[\s\S]*?onReadonlyReject\?.?\(\)/);
  });

  it('FinalVirtualCanvas: 命令式执行键在只读时拦截（含 issue 17 动作族写操作，只读复制除外）', () => {
    const src = readStripped('src/chart/components/canvas/FinalVirtualCanvas.tsx');
    expect(src).toMatch(/execBpm:[\s\S]*?if \(readOnly\) \{ onReadonlyReject\?.?\(\); return; \}/);
    expect(src).toMatch(/execSlide:[\s\S]*?if \(readOnly\) \{ onReadonlyReject\?.?\(\); return; \}/);
    expect(src).toMatch(/execCurve:[\s\S]*?if \(readOnly\) \{ onReadonlyReject\?.?\(\); return; \}/);
    expect(src).toMatch(/execPlace:[\s\S]*?if \(readOnly\) \{ onReadonlyReject\?.?\(\); return; \}/);
    expect(src).toMatch(/execPaste:[\s\S]*?if \(readOnly\) \{ onReadonlyReject\?.?\(\); return; \}/);
    expect(src).toMatch(/execMirrorVertical:[\s\S]*?if \(readOnly\) \{ onReadonlyReject\?.?\(\); return; \}/);
    expect(src).toMatch(/execMirror:[\s\S]*?if \(readOnly\) \{ onReadonlyReject\?.?\(\); return; \}/);
    expect(src).toMatch(/execDelete:[\s\S]*?if \(readOnly\) \{ onReadonlyReject\?.?\(\); return; \}/);
    expect(src).toMatch(/execCut:[\s\S]*?if \(readOnly\) \{ onReadonlyReject\?.?\(\); return; \}/);
    expect(src).toMatch(/execCopy: \(\) => \{\s*applyOps\(execCopyOps\(/);
  });

  it('EditingProvider: setReadonlyGate 拦截所有谱面变更操作（issue 17 后剩余写入口）', () => {
    const src = readStripped('src/app/providers/EditingProvider.tsx');
    expect(src).toMatch(/const applyChartCodeToCanvas = useCallback\([\s\S]*?readonlyGateRef\.current\?\.isReadOnly\(\)/);
    expect(src).toMatch(/const handleNotesChange = useCallback\([\s\S]*?readonlyGateRef\.current\?\.isReadOnly\(\)/);
    expect(src).toMatch(/const setNotes = useCallback\([\s\S]*?readonlyGateRef\.current\?\.isReadOnly\(\)/);
    expect(src).toMatch(/const undo = useCallback\([\s\S]*?readonlyGateRef\.current\?\.isReadOnly\(\)/);
    expect(src).toMatch(/const redo = useCallback\([\s\S]*?readonlyGateRef\.current\?\.isReadOnly\(\)/);
    expect(src).toMatch(/setReadonlyGate/);
    // issue 17：copy / cut / deleteSelected / mirror 旧通道已删除（动作族统一经画布句柄 → ToolActionMatrix）
    expect(src).not.toMatch(/\b(copy|cut|deleteSelected|mirror)\b/);
  });

  it('issue 17：动作族执行键（Ctrl+C / X / T / Q / K）只经画布句柄 → ToolActionMatrix', () => {
    const page = readStripped('src/pages/workspace/WorkspacePage.tsx');
    const canvas = readStripped('src/chart/components/canvas/FinalVirtualCanvas.tsx');
    for (const [key, ops] of [
      ['execCopy', 'execCopyOps'],
      ['execCut', 'execCutOps'],
      ['execDelete', 'execDeleteOps'],
      ['execMirror', 'execMirrorOps'],
      ['execMirrorVertical', 'execMirrorVerticalOps'],
    ] as const) {
      expect(page).toMatch(new RegExp(`case '${key}':\\s*virtualCanvasRef\\.current\\?\\.${key}\\?\\.\\(\\)`));
      expect(canvas).toMatch(new RegExp(`${key}: \\(\\) => \\{[\\s\\S]*?${ops}\\(`));
    }
  });

  it('ChartCodeEditorModal: handleApply 拦截只读谱面', () => {
    const src = readStripped('src/chart/components/code-editor/ChartCodeEditorModal.tsx');
    expect(src).toMatch(/const handleApply = \(\) => \{\s*if \(readOnly\) \{\s*onReadonlyReject\?\.?\(\);/);
  });

  it('Editor: 接入只读态、注入 FinalVirtualCanvas 与 ChartCodeEditorProvider、挂载提示浮条与复制按钮', () => {
    const src = readStripped('src/pages/workspace/WorkspacePage.tsx');
    expect(src).toMatch(/isChartReadonly/);
    expect(src).toMatch(/isProjectAudioLocked/);
    expect(src).toMatch(/setReadonlyGate/);
    expect(src).toMatch(/readOnly=\{isReadOnly\}/);
    expect(src).toMatch(/onReadonlyReject=\{triggerReadonlyPrompt\}/);
    expect(src).toMatch(/readonly-toast/);
    expect(src).toMatch(/handleCopyCurrentChart/);
    expect(src).toMatch(/duplicateChartInProject/);
  });

  it('AudioPage: 音频锁定提示横幅与禁用替换/清除/改时长', () => {
    const src = readStripped('src/pages/audio/AudioPage.tsx');
    // 锁定态现在来自工程记录（projectAudio 的读路径）而不是会话快照（票 15 定案 8）
    expect(src).toMatch(/const locked = view\.locked;/);
    expect(src).toMatch(/audio-locked-banner/);
    // 横幅点名是哪几张已上传谱面（票 15 定案 6），不是一句"已锁定"；
    // 票 50 #4 起点名走 lockedChartsSummary（封顶 + 全量名单一体递出）
    expect(src).toMatch(/projects\.audioLockedNamed/);
    expect(src).toMatch(/lockedChartsSummary/);
    expect(src).toMatch(/audio\.lockedPrompt/);
    expect(src).toMatch(/disabled=\{locked\}/);
    expect(src).toMatch(/readOnly=\{locked \|\| hasAudio\}/);
  });

  it('useChartProjectPersistence: 已上传谱面与锁定工程防抖落盘防篡改', () => {
    const src = readStripped('src/project/useChartProjectPersistence.ts');
    // 票 58：待确认与已上传同一把闸，防抖落盘不得把只读谱面写回去
    expect(src).toMatch(/if \(isChartReadonly\(c\)\) return c;/);
    expect(src).toMatch(/isProjectAudioLocked\(prev\)/);
  });

  it('i18n: 中英文翻译齐备', () => {
    const zh = JSON.parse(readSource('src/i18n/messages/zh-CN.json'));
    const en = JSON.parse(readSource('src/i18n/messages/en.json'));
    expect(zh['workspace.readonlyPrompt']).toBe('已上传谱面本体不可修改');
    expect(zh['workspace.readonlyCopyBtn']).toBe('复制并编辑');
    expect(zh['audio.lockedPrompt']).toBe('复制这个工程或新建工程后再换音频');
    expect(en['workspace.readonlyPrompt']).toBeTruthy();
    expect(en['workspace.readonlyCopyBtn']).toBeTruthy();
    expect(en['audio.lockedPrompt']).toBeTruthy();
  });
});
