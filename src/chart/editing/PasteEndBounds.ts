// 粘贴末端边界的落子后秒域校验（issue 305 · ADR-0005 / ADR-0010 / ADR-0023）。
//
// 纯逻辑模块（零 UI 依赖），与 `PasteWarning.ts` 同层（在 `AudioTiming` 之上，避免
// `AudioTiming -> ChartEndBounds -> AudioTiming` 循环依赖）。
import { getBpmEvents, secondsTimeline } from '../../audio/AudioTiming';
import type { BpmTimeline } from '../geometry/BpmTimeline';
import type { ChartNote, SlideNote } from '../types';
import { trueBeat } from './ChartEndBounds';
import { visibleConnections } from './SlideSegments';

/** 秒域校验容差（与 `PasteWarning.ts` 共用，避免重复定义） */
export const PASTE_END_TIME_EPS = 1e-6;

function extractSortedBpms(notes: readonly ChartNote[]): { beat: number; bpm: number }[] {
  const out: { beat: number; bpm: number }[] = [];
  for (const n of notes) {
    if (n.type === 'BPM' && Number.isFinite(n.beat) && Number.isFinite(n.bpm)) {
      out.push({ beat: n.beat, bpm: n.bpm });
    }
  }
  return out.sort((a, b) => a.beat - b.beat);
}

/** 比较粘贴前后生效 BPM 序列是否发生实质变化（同拍同值覆写不视为变化） */
export function bpmTimelineChanged(notes: readonly ChartNote[], newNotes: readonly ChartNote[]): boolean {
  const before = extractSortedBpms(notes);
  const after = extractSortedBpms(newNotes);
  if (before.length !== after.length) return true;
  for (let i = 0; i < before.length; i++) {
    if (before[i]!.beat !== after[i]!.beat || before[i]!.bpm !== after[i]!.bpm) return true;
  }
  return false;
}

/**
 * 单条音符 / 滑条（按 `visibleConnections` 区间折返峰值）在指定秒时间线上的最大时刻。
 * 滑条退化为空或 Opaque 无有限拍位时返回 `-Infinity`。
 */
export function noteMaxSeconds(
  note: ChartNote,
  beatDisplay: number,
  timeline: BpmTimeline,
): number {
  const bd = beatDisplay > 0 ? beatDisplay : 1;
  if (note.type === 'Slide' || note.type === 'Long') {
    const conns = visibleConnections((note as SlideNote).connections);
    if (conns.length === 0) return -Infinity;
    let minBeat = Infinity;
    let maxBeat = -Infinity;
    for (const c of conns) {
      const b = trueBeat(c.beat, c.subBeat, bd);
      if (b < minBeat) minBeat = b;
      if (b > maxBeat) maxBeat = b;
    }
    return timeline.positionRangeOfBeats(minBeat, maxBeat).max;
  }
  if (note.type === 'Single' || note.type === 'LDirectional' || note.type === 'RDirectional') {
    return timeline.positionOfBeat(trueBeat(note.beat, note.subBeat, bd));
  }
  const beat = (note as { beat?: number }).beat;
  return typeof beat === 'number' && Number.isFinite(beat)
    ? timeline.positionOfBeat(beat)
    : -Infinity;
}

/**
 * 落子后秒域 `past-end` 校验：
 * 1. 本次新写入/改写成员（`written`）任一峰值时刻 `> chartLengthSeconds + eps` → 拒绝；
 * 2. 若本次改变了 BPM 时间线，留存既有音符（`original.has(n)`）原本在界内而被推过界外，
 *    或原本已越界且被进一步推远 → 拒绝（未恶化的存量越界放行防死锁）。
 */
export function isPastePastEnd(
  notes: readonly ChartNote[],
  candidateNotes: readonly ChartNote[],
  written: readonly number[],
  chartLengthSeconds: number,
  beatDisplay: number,
  originalSet?: ReadonlySet<ChartNote>,
): boolean {
  if (!Number.isFinite(chartLengthSeconds)) return false;
  const limit = chartLengthSeconds + PASTE_END_TIME_EPS;
  const afterTimeline = secondsTimeline(getBpmEvents(candidateNotes));

  for (const idx of written) {
    const note = candidateNotes[idx];
    if (note && noteMaxSeconds(note, beatDisplay, afterTimeline) > limit) {
      return true;
    }
  }

  if (!bpmTimelineChanged(notes, candidateNotes)) {
    return false;
  }

  const beforeTimeline = secondsTimeline(getBpmEvents(notes));
  const original = originalSet ?? new Set(notes);
  for (const note of candidateNotes) {
    if (!original.has(note)) continue;
    const sAfter = noteMaxSeconds(note, beatDisplay, afterTimeline);
    if (!(sAfter > limit)) continue;
    const sBefore = noteMaxSeconds(note, beatDisplay, beforeTimeline);
    if (sBefore <= limit || sAfter > sBefore + PASTE_END_TIME_EPS) {
      return true;
    }
  }
  return false;
}
