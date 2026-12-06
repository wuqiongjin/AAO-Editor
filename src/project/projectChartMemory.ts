// 每工程记住上次打开的谱面（chart-projects 46 / ADR-0015 §3 修订）：
// `{ projectId: chartId }` 映射落在本机独立存储 —— 有几个工程就有几条。
//
// 与「当前工程指针」（currentProjectPointer.ts）的区别：指针全软件只有一条（上次去过哪个工程）；
// 这里是**每个工程各自**上次看的是哪张谱面，切到 B 再回 A 不丢 A 的谱面。
// 不进工程记录、不进设置对象：它只是"这台机器上上次看的是哪张"，与配置导入导出 / 数据根迁移无关。
//
// 一切读失败（无存储 / 无值 / JSON 坏 / 非字符串 / 空串）静默回 null，
// 写失败也不影响会话 —— 行为回到"打开首张"，不把进工作台卡住。

import type { PointerStorage } from './currentProjectPointer';

export const PROJECT_CHART_MEMORY_KEY = 'aao.projectChartMemory.v1';

type ChartMemoryMap = Record<string, string>;

function defaultStorage(): PointerStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** 读整张映射；坏数据一律当空表（下次写入会覆盖掉）。 */
function readMap(storage: PointerStorage): ChartMemoryMap {
  try {
    const raw = storage.getItem(PROJECT_CHART_MEMORY_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const map: ChartMemoryMap = {};
    for (const [projectId, chartId] of Object.entries(parsed)) {
      if (projectId !== '' && typeof chartId === 'string' && chartId !== '') map[projectId] = chartId;
    }
    return map;
  } catch {
    return {};
  }
}

/** 该工程上次打开的谱面 id；没有 / 读不出 → null（调用方回落首张）。 */
export function loadRememberedChartId(
  projectId: string,
  storage: PointerStorage | null = defaultStorage(),
): string | null {
  if (!storage || !projectId) return null;
  const remembered = readMap(storage)[projectId];
  return typeof remembered === 'string' && remembered !== '' ? remembered : null;
}

/** 记下该工程上次打开的谱面；同值不重复落盘。 */
export function rememberChartId(
  projectId: string,
  chartId: string,
  storage: PointerStorage | null = defaultStorage(),
): void {
  if (!storage || !projectId || !chartId) return;
  try {
    const map = readMap(storage);
    if (map[projectId] === chartId) return;
    map[projectId] = chartId;
    storage.setItem(PROJECT_CHART_MEMORY_KEY, JSON.stringify(map));
  } catch {
    // 写失败不影响会话：下次进入只是回落首张
  }
}

/** 删除工程时清掉它的记忆；删空后连键一起移除。 */
export function forgetRememberedChart(
  projectId: string,
  storage: PointerStorage | null = defaultStorage(),
): void {
  if (!storage || !projectId) return;
  try {
    const map = readMap(storage);
    if (!Object.prototype.hasOwnProperty.call(map, projectId)) return;
    delete map[projectId];
    if (Object.keys(map).length === 0) storage.removeItem(PROJECT_CHART_MEMORY_KEY);
    else storage.setItem(PROJECT_CHART_MEMORY_KEY, JSON.stringify(map));
  } catch {
    // 同上
  }
}
