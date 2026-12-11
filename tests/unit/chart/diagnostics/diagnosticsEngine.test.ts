import { describe, expect, test, vi } from 'vitest';
import {
  diagnoseChartCodeText,
  registerDiagnosticRuleSet,
  getDiagnosticRuleSet,
  DEFAULT_DIAGNOSTIC_RULE_SET_ID,
} from '@/src/chart/diagnostics/engine';
import type { DiagnosticRuleSet } from '@/src/chart/diagnostics/types';
import * as jsonSourceMap from '@/src/chart/diagnostics/jsonSourceMap';
import { chartCodeToCompactJSON, convertNotesToChartCode } from '@/src/chart/editing/ChartConverter';
import type { ChartNote } from '@/src/chart/types';

describe('issue 296 · 通用诊断引擎与 Bestdori v2 规则集', () => {
  test('默认规则集为 bestdori-v2（展示代号 Bestdori v2），支持 error / warning 两级制（无 info）', () => {
    const rs = getDiagnosticRuleSet(DEFAULT_DIAGNOSTIC_RULE_SET_ID);
    expect(rs.id).toBe('bestdori-v2');
    expect(rs.label).toBe('Bestdori v2');

    const text = [
      '[',
      '{"beat":0,"type":"BPM","bpm":160},',
      '{"beat":2,"lane":3,"type":"Directional","direction":"Left","width":1.5},',
      '{"beat":3,"lane":4,"type":"Directional","direction":"Right","width":5},',
      '{"beat":5,"lane":2.5,"type":"Single"},',
      '{"type":"Slide","connections":[{"beat":6,"lane":1},{"beat":6.5,"lane":-0.8,"hidden":true},{"beat":7,"lane":2}]}',
      ']',
    ].join('\n');

    const report = diagnoseChartCodeText(text, { scope: 'chart' });
    expect(report.ruleSetId).toBe('bestdori-v2');
    expect(report.ruleSetLabel).toBe('Bestdori v2');
    expect(report.ok).toBe(false);
    expect(report.parsedCode).toBeNull();
    expect(report.errorCount).toBe(1);
    expect(report.warningCount).toBe(3);
    expect(report.diagnostics.every((d) => d.severity === 'error' || d.severity === 'warning')).toBe(true);

    const widthErr = report.diagnostics.find((d) => d.ruleId === 'bestdori-v2/directional-width-pos-int');
    expect(widthErr).toMatchObject({
      severity: 'error',
      noteIndex: 1,
      displayMeta: { beatLabel: '2', field: 'width' },
    });
    expect(text.slice(widthErr!.range.start, widthErr!.range.end)).toBe('"width":1.5');
    expect(widthErr!.range.line).toBe(3);

    const slideWarn = report.diagnostics.find((d) => d.ruleId === 'bestdori-v2/lane-range');
    expect(slideWarn).toMatchObject({
      severity: 'warning',
      noteIndex: 4,
      connIndex: 1,
      displayMeta: { beatLabel: '6.5', field: 'lane' },
    });
    expect(text.slice(slideWarn!.range.start, slideWarn!.range.end)).toBe('"lane":-0.8');
  });

  test('107 三项（非单调点序 / 首尾 hidden / 可见结点 < 2）与 System / charge / Long / t < 0 → 0 诊断', () => {
    const text = JSON.stringify([
      { beat: 0, type: 'BPM', bpm: 160 },
      { beat: 0, type: 'System', data: 'bgm001.wav' },
      { beat: -2, lane: 2, type: 'Single', charge: true },
      { type: 'Long', connections: [{ beat: 4, lane: 1 }, { beat: 5, lane: 2 }] },
      { type: 'Slide', connections: [{ beat: 8, lane: 3, hidden: true }, { beat: 7.5, lane: 4 }, { beat: 9, lane: 2, hidden: true }] },
      { type: 'Slide', connections: [{ beat: 10, lane: 1 }] },
    ]);
    const report = diagnoseChartCodeText(text, { scope: 'chart' });
    expect(report.ok).toBe(true);
    expect(report.diagnostics).toEqual([]);
    expect(report.errorCount).toBe(0);
    expect(report.warningCount).toBe(0);
  });

  test('0 error 且 0 warning 时按需源码扫描器完全不扫文本（懒定位）', () => {
    const notes: ChartNote[] = [{ beat: 0, type: 'BPM', bpm: 120 }];
    for (let i = 0; i < 5000; i++) {
      notes.push({ beat: i * 0.25, lane: i % 7, type: 'Single' });
    }
    const text = chartCodeToCompactJSON(convertNotesToChartCode(notes));

    const scanSpy = vi.spyOn(jsonSourceMap, 'scanArrayElementRanges');
    const lineSpy = vi.spyOn(jsonSourceMap, 'buildLineStarts');
    try {
      const report = diagnoseChartCodeText(text, { scope: 'chart' });
      expect(report.ok).toBe(true);
      expect(report.diagnostics).toEqual([]);
      expect(scanSpy).not.toHaveBeenCalled();
      expect(lineSpy).not.toHaveBeenCalled();
    } finally {
      scanSpy.mockRestore();
      lineSpy.mockRestore();
    }
  });

  test('对象视图（裸 JSON 对象）与结点视图：displayMeta / 真实下标 / 局部定位分离且认 hidden: true', () => {
    // 滑条第 7 条的第 2 个结点（隐藏结点，以顶层 Single + hidden:true 投影）：小数 lane 不报错，但越界 > 6.5 报 warning
    const hiddenOkText = '{\n  "beat": 12.5,\n  "lane": 2.5,\n  "type": "Single",\n  "hidden": true\n}';
    const okReport = diagnoseChartCodeText(hiddenOkText, { scope: 'note', noteIndex: 7, connIndex: 2 });
    expect(okReport.ok).toBe(true);
    expect(okReport.diagnostics).toEqual([]);

    const hiddenOutText = '{\n  "beat": 12.5,\n  "lane": 6.8,\n  "type": "Single",\n  "hidden": true\n}';
    const outReport = diagnoseChartCodeText(hiddenOutText, { scope: 'note', noteIndex: 7, connIndex: 2 });
    expect(outReport.ok).toBe(true);
    expect(outReport.warningCount).toBe(1);
    const diag = outReport.diagnostics[0]!;
    expect(diag.noteIndex).toBe(7);
    expect(diag.connIndex).toBe(2);
    expect(diag.localTarget).toEqual({ rootKind: 'object', itemIndex: 0, field: 'lane' });
    expect(diag.displayMeta.beatLabel).toBe('12.5');
    expect(hiddenOutText.slice(diag.range.start, diag.range.end)).toBe('"lane": 6.8');
    expect(diag.range.line).toBe(3);

    // 结点视图改成 Directional → 报结点视图只接受 Single 的 error
    const wrongType = '{\n  "beat": 12.5,\n  "lane": 2,\n  "type": "Directional",\n  "direction": "Left",\n  "width": 2\n}';
    const wrongTypeReport = diagnoseChartCodeText(wrongType, { scope: 'note', noteIndex: 7, connIndex: 2 });
    expect(wrongTypeReport.ok).toBe(false);
    expect(wrongTypeReport.diagnostics[0]).toMatchObject({
      severity: 'error',
      noteIndex: 7,
      connIndex: 2,
      displayMeta: { field: 'type' },
    });
    expect(wrongType.slice(wrongTypeReport.diagnostics[0]!.range.start, wrongTypeReport.diagnostics[0]!.range.end)).toBe('"type": "Directional"');
  });

  test('同位 BPM 组视图：fragment 跳过整谱倒流校验，但组内第 2 条类型错误仍准确抬升到真实 memberIndexes[1]', () => {
    const text = '[\n{"beat":3,"type":"BPM","bpm":-160},\n{"beat":5,"type":"Single","lane":2}\n]';
    const report = diagnoseChartCodeText(text, { scope: 'bpmGroup', memberIndexes: [4, 9] });
    expect(report.ok).toBe(false);
    expect(report.diagnostics).toHaveLength(1);
    expect(report.diagnostics[0]).toMatchObject({
      severity: 'error',
      noteIndex: 9,
      displayMeta: { field: 'type' },
    });
    expect(report.diagnostics[0]!.range.line).toBe(3);
  });

  test('规则集可插拔切换：注册自定义 mock 规则集后诊断结果完全由它决定，零 Bestdori 耦合', () => {
    const mockRuleSet: DiagnosticRuleSet = {
      id: 'mock-aao-v1',
      label: 'Mock AAO v1',
      validateChart(code) {
        // 允许 width: 5，但禁止 charge: true
        const out = [];
        for (let i = 0; i < code.length; i++) {
          const item = code[i] as Record<string, unknown>;
          if (item?.charge === true) {
            out.push({
              severity: 'warning' as const,
              ruleId: 'mock/no-charge',
              message: 'mock rule forbids charge',
              beat: typeof item.beat === 'number' ? item.beat : undefined,
              subject: 'Single',
              field: 'charge',
              localItemIndex: i,
              noteIndex: i,
            });
          }
        }
        return out;
      },
    };
    registerDiagnosticRuleSet(mockRuleSet);

    const text = JSON.stringify([
      { beat: 0, type: 'BPM', bpm: 120 },
      { beat: 1, lane: 2, type: 'Directional', direction: 'Left', width: 5 },
      { beat: 2, lane: 1, type: 'Single', charge: true },
    ]);

    const bestdori = diagnoseChartCodeText(text, { scope: 'chart' }, 'bestdori-v2');
    expect(bestdori.diagnostics.map((d) => d.ruleId)).toEqual(['bestdori-v2/directional-width-range']);

    const mock = diagnoseChartCodeText(text, { scope: 'chart' }, 'mock-aao-v1');
    expect(mock.ruleSetLabel).toBe('Mock AAO v1');
    expect(mock.diagnostics.map((d) => d.ruleId)).toEqual(['mock/no-charge']);
  });
});
