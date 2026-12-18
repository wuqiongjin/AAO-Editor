import { describe, expect, test } from 'vitest';
import {
  buildLineStarts,
  offsetToLineCol,
  scanArrayElementRanges,
  findBareObjectRange,
  locateJsonField,
  estimateJsonSyntaxPosition,
} from '@/src/chart/diagnostics/jsonSourceMap';
import { chartCodeToCompactJSON, convertNotesToChartCode } from '@/src/chart/editing/ChartConverter';
import type { ChartNote } from '@/src/chart/types';
import { minCpuMs } from '@/tests/support/perfTiming';

describe('issue 296 · jsonSourceMap 源码定位', () => {
  test('紧凑单行数组：精确定位顶层元素、connections[j] 与指定字段的 (line, col, start, end)', () => {
    const text = [
      '[',
      '{"beat":0,"type":"BPM","bpm":160},',
      '{"beat":2,"lane":3,"type":"Directional","direction":"Left","width":1.5},',
      '{"type":"Slide","connections":[{"beat":6,"lane":1},{"beat":6.5,"lane":-0.8,"hidden":true},{"beat":7,"lane":2}]}',
      ']',
    ].join('\n');

    const lineStarts = buildLineStarts(text);
    const items = scanArrayElementRanges(text);
    expect(items).toHaveLength(3);

    // 第 1 条（index 1）Directional.width
    const widthRange = locateJsonField(text, items[1]!, 'width');
    expect(text.slice(widthRange.start, widthRange.end)).toBe('"width":1.5');
    expect(offsetToLineCol(lineStarts, widthRange.start)).toEqual({ line: 3, col: 60 });

    // 第 2 条（index 2）Slide.connections[1].lane
    const connLaneRange = locateJsonField(text, items[2]!, 'lane', 1);
    expect(text.slice(connLaneRange.start, connLaneRange.end)).toBe('"lane":-0.8');
    expect(offsetToLineCol(lineStarts, connLaneRange.start)).toEqual({ line: 4, col: 64 });
  });

  test('多行缩进 JSON + 字符串内含括号/逗号/转义引号：仍准确不串位', () => {
    const text = `{
    "beat": 4,
    "note": "hello { [ , ] } \\"lane\\": 9",
    "lane": 2.5,
    "type": "Single"
}`;
    const lineStarts = buildLineStarts(text);
    const bare = findBareObjectRange(text);
    expect(bare).not.toBeNull();

    const laneRange = locateJsonField(text, bare!, 'lane');
    expect(text.slice(laneRange.start, laneRange.end)).toBe('"lane": 2.5');
    expect(offsetToLineCol(lineStarts, laneRange.start)).toEqual({ line: 4, col: 5 });
  });

  test('对象视图（裸对象根）与多行 Slide connections[j] 嵌套字段', () => {
    const text = `{
    "type": "Slide",
    "connections": [
        { "beat": 1, "lane": 2 },
        { "beat": 2, "lane": 7.5 }
    ]
}`;
    const lineStarts = buildLineStarts(text);
    const bare = findBareObjectRange(text)!;
    const range = locateJsonField(text, bare, 'lane', 1);
    expect(text.slice(range.start, range.end)).toBe('"lane": 7.5');
    expect(offsetToLineCol(lineStarts, range.start)).toEqual({ line: 5, col: 22 });
  });

  test('缺失字段时回退到条目（或结点）区间，不越界也不返回空负数', () => {
    const text = '[\n{"beat":1,"type":"Single"}\n]';
    const items = scanArrayElementRanges(text);
    const range = locateJsonField(text, items[0]!, 'lane');
    expect(text.slice(range.start, range.end)).toBe('{"beat":1,"type":"Single"}');
  });

  test('JSON 语法错误位置估算：支持 position N、line L column C 与末尾兜底', () => {
    const text = '[\n{"beat":0,"type":"BPM","bpm":120},\n{"beat":1,"lane":2 "type":"Single"}\n]';
    const lineStarts = buildLineStarts(text);
    const p1 = estimateJsonSyntaxPosition(text, "Expected ',' or '}' after property value in JSON at position 55", lineStarts);
    expect(p1.start).toBe(55);
    expect(offsetToLineCol(lineStarts, p1.start).line).toBe(3);

    const p2 = estimateJsonSyntaxPosition(text, 'Expected comma at line 3 column 20', lineStarts);
    expect(offsetToLineCol(lineStarts, p2.start)).toEqual({ line: 3, col: 20 });

    const p3 = estimateJsonSyntaxPosition(text, 'Unexpected end of JSON input', lineStarts);
    expect(p3.start).toBeGreaterThanOrEqual(0);
    expect(p3.end).toBeLessThanOrEqual(text.length);
  });

  test('5000 音符规模预算：单趟定位在 20ms CPU 时间以内', () => {
    const notes: ChartNote[] = [{ beat: 0, type: 'BPM', bpm: 120 }];
    for (let i = 0; i < 5000; i++) {
      if (i % 10 === 3) {
        notes.push({
          type: 'Slide',
          connections: Array.from({ length: 8 }, (_, k) => ({ beat: i * 0.25 + k * 0.125, lane: k % 7, hidden: k % 3 === 0 })),
        });
      } else {
        notes.push({ beat: i * 0.25, lane: i % 7, type: 'Single' });
      }
    }
    const text = chartCodeToCompactJSON(convertNotesToChartCode(notes));
    const ms = minCpuMs(() => {
      const ls = buildLineStarts(text);
      const items = scanArrayElementRanges(text);
      const r = locateJsonField(text, items[4993]!, 'lane', 2);
      offsetToLineCol(ls, r.start);
    });
    expect(ms).toBeLessThan(20);
  });
});
