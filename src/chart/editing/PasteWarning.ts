// 粘贴成功后的 BPM / 时间轴风险判定（issue 304）。
//
// 纯逻辑模块（零 UI 依赖），消费方为 `ToolActionMatrix.clickOps` 的 paste 分支，
// 实际提示由画布 `applyOps` 调全局 `showToast` 完成。
import { beatSecondsAt, getBpmEvents } from '../../audio/AudioTiming';
import type { BpmNote, ChartNote } from '../types';
import { indexOfFirstBpm } from './BpmPredecessor';
import { indexOfTrailingNegativeBpm } from './BpmTail';
import { trueBeat } from './ChartEndBounds';

export type PasteWarningKey =
  | 'pasteToast.pastEnd'
  | 'pasteToast.firstBpmNegative'
  | 'pasteToast.trailingBpmNegative'
  | 'pasteToast.notesBeforeOrigin'
  | 'pasteToast.timelineShifted';

export interface PasteWarningNotice {
  key: PasteWarningKey;
  tone: 'warn' | 'danger';
}

const TIME_EPS = 1e-6;
const BEAT_EPS = 1e-9;

function extractSortedBpms(notes: readonly ChartNote[]): { beat: number; bpm: number }[] {
  const out: { beat: number; bpm: number }[] = [];
  for (const n of notes) {
    if (n.type === 'BPM' && Number.isFinite(n.beat) && Number.isFinite(n.bpm)) {
      out.push({ beat: n.beat, bpm: n.bpm });
    }
  }
  return out.sort((a, b) => a.beat - b.beat);
}

function bpmTimelineChanged(notes: readonly ChartNote[], newNotes: readonly ChartNote[]): boolean {
  const before = extractSortedBpms(notes);
  const after = extractSortedBpms(newNotes);
  if (before.length !== after.length) return true;
  for (let i = 0; i < before.length; i++) {
    if (before[i]!.beat !== after[i]!.beat || before[i]!.bpm !== after[i]!.bpm) return true;
  }
  return false;
}

function hasAnyNegativeBpm(notes: readonly ChartNote[]): boolean {
  for (const note of notes) {
    if (note.type === 'BPM' && Number.isFinite(note.bpm) && note.bpm < 0) return true;
  }
  return false;
}

function isBpmNegativeAt(notes: readonly ChartNote[], idx: number): boolean {
  if (idx < 0) return false;
  const bpm = (notes[idx] as BpmNote).bpm;
  return Number.isFinite(bpm) && bpm < 0;
}

function sameBpmValueAt(
  a: readonly ChartNote[],
  idxA: number,
  b: readonly ChartNote[],
  idxB: number,
): boolean {
  if (idxA < 0 || idxB < 0) return false;
  const na = a[idxA] as BpmNote;
  const nb = b[idxB] as BpmNote;
  return na.beat === nb.beat && na.bpm === nb.bpm;
}

/**
 * 枚举击打音符的非 hidden 真实拍位（含 subBeat，对齐 CONTEXT.md「首条 BPM 之前的击打物」）。
 * 回调返回 true 时立即短路停止。
 */
function someHittableTrueBeat(
  note: ChartNote,
  beatDisplay: number,
  predicate: (beat: number) => boolean,
): boolean {
  const bd = beatDisplay > 0 ? beatDisplay : 1;
  if (note.type === 'Slide' || note.type === 'Long') {
    for (const c of note.connections) {
      if (c.hidden) continue;
      if (predicate(trueBeat(c.beat, c.subBeat, bd))) return true;
    }
    return false;
  }
  if (note.type === 'Single' || note.type === 'LDirectional' || note.type === 'RDirectional') {
    return predicate(trueBeat(note.beat, note.subBeat, bd));
  }
  return false;
}

/**
 * 计算本次粘贴是否需要弹出风险提示；若同时命中多项，按严重度只返回最高优先级 1 条。
 */
export function resolvePasteWarning(
  notes: readonly ChartNote[],
  newNotes: readonly ChartNote[],
  written: readonly number[],
  anchorBeat: number,
  beatDisplay: number,
): PasteWarningNotice | null {
  const bpmChanged = bpmTimelineChanged(notes, newNotes);

  // 快路径：BPM 序列未实质变化且原谱面不含负 BPM 时，不可能制造倒流 / 首末负 BPM / 时间轴偏移
  if (!bpmChanged && !hasAnyNegativeBpm(notes)) {
    return null;
  }

  // 1. 首条 BPM（时间原点）新变为负，或被本次粘贴替换为不同的负值/拍位 → danger
  if (bpmChanged) {
    const firstAfter = indexOfFirstBpm(newNotes);
    if (isBpmNegativeAt(newNotes, firstAfter)) {
      const firstBefore = indexOfFirstBpm(notes);
      if (!isBpmNegativeAt(notes, firstBefore) || !sameBpmValueAt(notes, firstBefore, newNotes, firstAfter)) {
        return { key: 'pasteToast.firstBpmNegative', tone: 'danger' };
      }
    }

    // 2. 末条 BPM 新变为负，或被本次粘贴替换为不同的负值/拍位 → danger
    const tailAfter = indexOfTrailingNegativeBpm(newNotes);
    if (tailAfter >= 0) {
      const tailBefore = indexOfTrailingNegativeBpm(notes);
      if (tailBefore < 0 || !sameBpmValueAt(notes, tailBefore, newNotes, tailAfter)) {
        return { key: 'pasteToast.trailingBpmNegative', tone: 'danger' };
      }
    }
  }

  const secondsAfter = beatSecondsAt(getBpmEvents(newNotes));
  const secondsBefore = bpmChanged ? beatSecondsAt(getBpmEvents(notes)) : null;

  // 3. 新写入的非 hidden 音符落入时间原点之前（t < 0 隐身区）→ warn
  for (const idx of written) {
    const note = newNotes[idx];
    if (note && someHittableTrueBeat(note, beatDisplay, (b) => secondsAfter(b) < -TIME_EPS)) {
      return { key: 'pasteToast.notesBeforeOrigin', tone: 'warn' };
    }
  }

  // 单趟扫描保留的原谱面音符：同时检查（3）被倒扣入 t < 0 与（4）落点之后时间轴偏移；
  // 命中（4）先暂存而不提前返回，防止数组末段出现优先级更高的（3）。
  if (secondsBefore) {
    const original = new Set(notes);
    let timelineShifted = false;
    for (const note of newNotes) {
      if (!original.has(note)) continue;
      if (someHittableTrueBeat(note, beatDisplay, (b) => {
        const after = secondsAfter(b);
        const before = secondsBefore(b);
        if (before >= -TIME_EPS && after < -TIME_EPS) return true;
        if (!timelineShifted && b > anchorBeat + BEAT_EPS && Math.abs(after - before) > TIME_EPS) {
          timelineShifted = true;
        }
        return false;
      })) {
        return { key: 'pasteToast.notesBeforeOrigin', tone: 'warn' };
      }
    }

    // 4. 落点之后存在保留音符的时间轴位置偏移 → warn
    if (timelineShifted) {
      return { key: 'pasteToast.timelineShifted', tone: 'warn' };
    }
  }

  return null;
}
