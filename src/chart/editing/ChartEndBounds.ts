// 谱面末端判据（ADR-0005 §5）：**放置 / 执行键 / 粘贴 / 拖拽四条入口共用同一份**，
// 不得各写一份 epsilon 或各写一份"组的最大拍位"（issue 73：此前粘贴漏了末端校验，
// 只有锚点被 `snapChartPos` 校验过，组尾可以越出 END）。
import type { ChartNote, SlideNote } from '../types';
import { visibleConnections } from './SlideSegments';

/** 越过谱面末端的容差（唯一实现） */
export const CHART_END_EPS = 1e-6;

export function isPastChartEnd(beat: number, chartEndBeat: number): boolean {
  return beat > chartEndBeat + CHART_END_EPS;
}

/** 子拍的真实拍位（**唯一实现**）：subBeat 的单位是 1/beatDisplay（与 ChartGeometry 同口径）。 */
export const trueBeat = (beat: number, subBeat: number | undefined, beatDisplay: number) =>
  beat + (subBeat && subBeat > 0 ? subBeat / beatDisplay : 0);

/**
 * 谱面是否包含任一非零 `subBeat`（含单键/方向键/滑条可见或隐藏结点）。
 * 按 `CONTEXT.md`「改档不重排已有音符」：不含非零 `subBeat` 时，切换 `beatDisplay`
 * 不改变任何音符/键音的真实拍位与视觉款式。
 */
export function hasNonZeroSubBeat(notes: readonly ChartNote[]): boolean {
  for (const n of notes) {
    if (n.type === 'Slide' || n.type === 'Long') {
      for (const c of (n as SlideNote).connections) {
        if (c.subBeat !== undefined && c.subBeat !== 0) return true;
      }
    } else if ('subBeat' in n && n.subBeat !== undefined && n.subBeat !== 0) {
      return true;
    }
  }
  return false;
}

/**
 * 一组音符（含滑条/长条的**可见投影结点**）的**最大真实拍位**。
 * 用于粘贴等"整组落子"的入口：只要组里任一成员越出谱面末端，就整组拒绝。
 * issue 271：滑条/长条按 `displayConnections` 显示投影计 —— 首尾悬空 hidden 已被掐掉，
 * 不因尾挂 `hidden` 越出 `chartEndBeat` 整组误拒；全 hidden 退化滑条回退原 connections。
 */
export function groupMaxBeat(notes: readonly ChartNote[], beatDisplay = 1): number {
  const bd = beatDisplay > 0 ? beatDisplay : 1;
  let max = -Infinity;
  for (const n of notes) {
    if (n.type === 'Slide' || n.type === 'Long') {
      for (const c of visibleConnections((n as SlideNote).connections)) {
        max = Math.max(max, trueBeat(c.beat, c.subBeat, bd));
      }
    } else {
      // BPM / System 无 subBeat 字段：只按整数拍计
      const sub = 'subBeat' in n ? (n.subBeat as number | undefined) : undefined;
      max = Math.max(max, trueBeat(n.beat, sub, bd));
    }
  }
  return max;
}
