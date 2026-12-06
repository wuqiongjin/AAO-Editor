/**
 * 等级窗口（票 38 #2 上收共用；票 69 改为「区间 = 单边可空」语义）。
 *
 * 口径（v2，2026-11-30）：
 *   - 每一边独立：Number.isFinite 才算填了，null / undefined / NaN / ±Infinity 都算「没填」；
 *   - 只填最低 = `≥ lo`；只填最高 = `≤ hi`；两端都填 = 闭区间；
 *   - 两端都没填 = 窗口不生效；
 *   - `lo > hi` 不在构造层产生（界面联动保证），纯函数侧自然表现为空窗口（没有等级能同时 ≥lo 且 ≤hi）。
 *
 * 旧口径（票 13 #9 / 38 #2）的「只填一边 = 另一边取同值」「填反按 min/max 排序」已作废：
 * 前者把单边筛选偷偷变成单点，后者会把用户填反的意图静默改成另一个窗口。
 */
export interface LevelWindowFilter {
  levelMin?: number | null;
  levelMax?: number | null;
}

export interface LevelWindow {
  lo: number | null;
  hi: number | null;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 归一化后的等级窗口；`lo` / `hi` 为 null = 该边不限 */
export function normalizeLevelWindow(filter: LevelWindowFilter): LevelWindow {
  return { lo: finiteOrNull(filter.levelMin), hi: finiteOrNull(filter.levelMax) };
}

/** 窗口是否生效（任一边有值） */
export function isLevelWindowActive({ lo, hi }: LevelWindow): boolean {
  return lo != null || hi != null;
}

/** 等级是否落在窗口内；空窗口（lo > hi）对任何等级都返回 false */
export function levelInWindow(level: number, { lo, hi }: LevelWindow): boolean {
  if (lo != null && level < lo) return false;
  if (hi != null && level > hi) return false;
  return true;
}

/** 摘要文案：`Lv 28–30` / `Lv ≥28` / `Lv ≤30`；两端都不限 = null（不显示摘要） */
export function formatLevelWindow({ lo, hi }: LevelWindow): string | null {
  if (lo != null && hi != null) return `Lv ${lo}–${hi}`;
  if (lo != null) return `Lv ≥${lo}`;
  if (hi != null) return `Lv ≤${hi}`;
  return null;
}
