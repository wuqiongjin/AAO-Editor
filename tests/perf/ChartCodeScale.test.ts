// issue 102 性能回归：**5000 音符**谱面代码的序列化 / stringify / 全量校验必须在预算内，
// 且规模线性增长（不是平方）。
//
// 这条线守的是「打开弹窗 / 在代码框里打字」主线程时间的**纯 JS 部分**（浏览器侧的 textarea 布局另有
// 数量级更大的常量成本，见票内实测）。这里钉住的是：不得让这段纯函数退化成 O(n²)
// （比如在校验里对每条音符再扫一遍全谱），以及不得引入数量级变慢的写法。
//
// 计时口径（test-infra 02）：进程 CPU 时间 + 多次取最小，见 `tests/support/perfTiming.ts`。
// 单样本墙钟会把「进程被抢占」算成函数成本 —— 实测同一函数空载中位数 0.5ms、8× 抢占下单样本
// 最大 78.7ms，曾经让 60ms 预算随机红（CI 82.96ms）。
import { describe, it, expect } from 'vitest';
import {
  convertNotesToChartCode,
  convertChartCodeToNotes,
  chartCodeToCompactJSON,
  getNoteSortBeat,
  parseCodeText,
} from '@/src/chart/editing/ChartConverter';
import { diagnoseChartCodeText } from '@/src/chart/diagnostics/engine';
import { buildLineStarts } from '@/src/chart/diagnostics/jsonSourceMap';
import { applyChartCode, createChartEditingState } from '@/src/chart/editing/ChartEditingState';
import { currentHistory } from '@/src/chart/editing/History';
import type { ChartNote } from '@/src/chart/types';
import { minCpuMs } from '@/tests/support/perfTiming';

/** 混合谱面：单键 / 左右方向键 / 8 结点滑条（含 hidden），第 0 拍一条 BPM */
function makeChart(notes: number): ChartNote[] {
  const out: ChartNote[] = [{ beat: 0, type: 'BPM', bpm: 120 } as ChartNote];
  for (let i = 0; i < notes; i++) {
    const beat = i * 0.25;
    const lane = i % 7;
    const kind = i % 10;
    if (kind === 1) out.push({ beat, lane, type: 'LDirectional', length: (i % 3) + 1 } as ChartNote);
    else if (kind === 2) out.push({ beat, lane, type: 'RDirectional', length: (i % 3) + 1 } as ChartNote);
    else if (kind === 3) {
      out.push({
        type: 'Slide',
        connections: Array.from({ length: 8 }, (_, k) => ({ beat: beat + k * 0.125, lane: (lane + k) % 7, hidden: k % 3 === 0 })),
      } as unknown as ChartNote);
    } else out.push({ beat, lane, type: 'Single', flick: i % 7 === 0 } as ChartNote);
  }
  return out;
}

// 预算按 CPU 最小值定：实测空载 min ≈ convert 0.4ms / stringify 1.4ms / parse 5.0ms。
// 这几条是**灾难性退化**的护栏（convert 约 50×、stringify 约 14×、parse 约 10× 才会红），
// O(n²) 这类结构性退化由下面的「规模 10 倍」用例看守 —— 调阈值前先想清楚守的是哪一类。
const CONVERT_BUDGET_MS = 20;
const STRINGIFY_BUDGET_MS = 20;
const PARSE_BUDGET_MS = 50;

const BIG = 5000;
const SMALL = 500;

const big = makeChart(BIG);
const bigCode = convertNotesToChartCode(big);
const bigJson = chartCodeToCompactJSON(bigCode);
/** 弹窗里真正显示的那份文本（每条音符一行） */
const bigEditorText = bigJson;

/** 文本解析回画布音符（整份 Apply 的真实输入，顺序 = 代码顺序） */
function parseRoundTrip(text: string): ChartNote[] {
  const parsed = parseCodeText(text);
  if (!parsed.ok) throw new Error(`投影文本应通过校验：${JSON.stringify(parsed.errors)}`);
  return convertChartCodeToNotes(parsed.code);
}
const bigRoundTrip = parseRoundTrip(bigEditorText);

/** 只倒**跨 beat** 的组序，同 beat 组内保持原序（同 beat 顺序是语义，不能动） */
function descendingByBeat(notes: ChartNote[]): ChartNote[] {
  return [...notes].sort((a, b) => getNoteSortBeat(b) - getNoteSortBeat(a));
}

describe('谱面代码 · 大谱面预算（5000 音符）', () => {
  it('文本规模落在「大文本」量级（保证下面的限时是在真 workload 上跑的）', () => {
    // 每条一行后 5000 音符 ≈ 364KB（历史 4 空格形态是 982KB）
    expect(bigJson.length).toBeGreaterThan(300_000);
  });

  // 这条是本票的**头号约束**：textarea 的排版成本由**行数**决定（不是字节数）。
  // 4 空格缩进 = 49,507 行 → 同机裸 textarea 首次布局 289ms / 输入一个字 42~66ms；
  // 每条一行 = 5,003 行 → 30ms / 7.5~22.7ms。谁把显示改回缩进形态，这条会红。
  it('显示文本行数 ≈ 音符数（不得回退成多行缩进）', () => {
    const lines = bigEditorText.split('\n').length;
    expect(lines).toBeLessThanOrEqual(BIG * 1.2 + 4);
    // 顺便钉住"确实比缩进形态少一个数量级"（缩进形态作对照）
    expect(JSON.stringify(bigCode, null, 4).split('\n').length).toBeGreaterThan(lines * 5);
  });

  it('notes → 谱面代码（含 beat 稳定排序）在 20ms 内（CPU 时间最小值）', () => {
    expect(minCpuMs(() => convertNotesToChartCode(big))).toBeLessThan(CONVERT_BUDGET_MS);
  });

  it('序列化成文本（每条音符一行）在 20ms 内（CPU 时间最小值）', () => {
    expect(minCpuMs(() => chartCodeToCompactJSON(bigCode))).toBeLessThan(STRINGIFY_BUDGET_MS);
  });

  it('全量 parse + 逐条校验在 50ms 内（CPU 时间最小值）', () => {
    expect(minCpuMs(() => parseCodeText(bigJson))).toBeLessThan(PARSE_BUDGET_MS);
  });

  it('5000 音符 0 诊断场景：diagnoseChartCodeText 零源码扫描并在 50ms 内完成', () => {
    expect(minCpuMs(() => diagnoseChartCodeText(bigEditorText, { scope: 'chart' }))).toBeLessThan(PARSE_BUDGET_MS);
  });

  it('规模 10 倍 → 耗时同量级增长（抓 O(n²) 退化）', () => {
    const small = makeChart(SMALL);
    const smallJson = chartCodeToCompactJSON(convertNotesToChartCode(small));
    const smallMs = minCpuMs(() => parseCodeText(smallJson));
    const bigMs = minCpuMs(() => parseCodeText(bigJson));
    // 线性 = 10x；平方 = 100x。留到 25x 足够宽松又足以抓住平方退化。
    expect(bigMs).toBeLessThan(Math.max(20, smallMs * 25));
  });

  // issue 267：整份代码原样应用要先判「仅跨 beat 顺序不同」（两边按 beat 稳定排序后 notesEqual），
  // 判等必须是 O(n log n)、与 convert 同量级——不许对每条音符再扫一遍全谱。
  // 快照故意倒跨 beat 组序：确保走到「排序后判等」而不是有序 early-return。
  it('5000 音符「仅顺序不同」的 Apply 判等（排序 + notesEqual）在 20ms 内', () => {
    const unsorted = descendingByBeat(big);
    const state = createChartEditingState(unsorted);
    expect(currentHistory(applyChartCode(state, bigRoundTrip, bigEditorText).history)).toBe(unsorted);
    expect(minCpuMs(() => applyChartCode(state, bigRoundTrip, bigEditorText))).toBeLessThan(CONVERT_BUDGET_MS);
  });

  it('Apply 判等规模 10 倍 → 耗时同量级增长（抓 O(n²) 退化）', () => {
    const small = makeChart(SMALL);
    const smallRoundTrip = parseRoundTrip(chartCodeToCompactJSON(convertNotesToChartCode(small)));
    const smallState = createChartEditingState(descendingByBeat(small));
    const bigState = createChartEditingState(descendingByBeat(big));
    const smallMs = minCpuMs(() => applyChartCode(smallState, smallRoundTrip, ''));
    const bigMs = minCpuMs(() => applyChartCode(bigState, bigRoundTrip, ''));
    expect(bigMs).toBeLessThan(Math.max(5, smallMs * 25));
  });

  // 2026-12-12 issue 297 10k + 256KB 超长滑条回归守卫：
  // 禁止 validateChartCode 对正常音符/滑条结点急切拼 t() 文案，禁止 buildLineStarts 退回 charCodeAt 双趟慢扫
  it('10,000 音符 + 4,500 结点超长滑条：parse+校验与首错源码行号索引在预算内', () => {
    const chart10k = makeChart(10_000);
    chart10k.push({
      type: 'Slide',
      connections: Array.from({ length: 4500 }, (_, k) => ({
        beat: 2500 + k * 0.0625,
        lane: k % 7,
        hidden: k > 0 && k < 4499,
      })),
    } as unknown as ChartNote);
    const text10k = chartCodeToCompactJSON(convertNotesToChartCode(chart10k));
    expect(text10k.length).toBeGreaterThan(900_000);

    expect(minCpuMs(() => diagnoseChartCodeText(text10k, { scope: 'chart' }))).toBeLessThan(80);
    expect(minCpuMs(() => buildLineStarts(text10k))).toBeLessThan(10);
  });
});
