// chart-projects 03 / 20：当前工程会话。ensure 按选工程规则落盘；open 切工程并刷新 lastOpened；
// issue 20 起当前工程跨刷新存活（指针注入内存实现，测试不碰真 localStorage）。
import { describe, expect, it, vi } from 'vitest';
import {
  ChartProjectStore,
  summarizeProject,
  type ChartProject,
  type ChartProjectBackend,
  type ProjectSummary,
} from '@/src/project/ChartProject';
import { CurrentProjectSession, shouldResetSessionAfterDataRootSwitch } from '@/src/project/CurrentProjectSession';
import {
  loadCurrentProjectPointer,
  saveCurrentProjectPointer,
  type PointerStorage,
} from '@/src/project/currentProjectPointer';
import {
  loadRememberedChartId,
  rememberChartId,
} from '@/src/project/projectChartMemory';
import { createUnnamedProject } from '@/src/project/workspaceProject';
import type { ChartNote } from '@/src/chart/types';

/** 内存版存储：指针与每工程记忆两个键都认。 */
function memStorage(): PointerStorage {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => { data.set(k, v); },
    removeItem: (k) => { data.delete(k); },
  };
}

class MemoryBackend implements ChartProjectBackend {
  readonly data = new Map<string, ChartProject>();
  async get(id: string): Promise<ChartProject | null> {
    return this.data.get(id) ?? null;
  }
  async save(project: ChartProject): Promise<void> {
    this.data.set(project.id, project);
  }
  async list(): Promise<ProjectSummary[]> {
    return [...this.data.values()].map(summarizeProject);
  }
  async getSummary(id: string): Promise<ProjectSummary | null> {
    const p = this.data.get(id);
    return p ? summarizeProject(p) : null;
  }
  async touchLastOpened(id: string, now: number): Promise<boolean> {
    const p = this.data.get(id);
    if (!p) return false;
    this.data.set(id, { ...p, lastOpened: now });
    return true;
  }
  async delete(id: string): Promise<void> {
    this.data.delete(id);
  }
}

function sessionOf(backend: MemoryBackend, now = 1_700_000_000_000, pointer: PointerStorage | null = null) {
  let n = 0;
  return new CurrentProjectSession(new ChartProjectStore(backend), {
    now: () => now,
    newProjectId: () => `pNew${++n}`,
    newChartId: () => `cNew${n}`,
  }, pointer);
}

const bpm: ChartNote = { type: 'BPM', beat: 0, bpm: 120 };

function saved(overrides: Partial<ChartProject> & Pick<ChartProject, 'id' | 'lastOpened'>): ChartProject {
  return createUnnamedProject({ id: overrides.id, chartId: `c-${overrides.id}`, now: overrides.lastOpened });
}

/** 指定工程的谱面 id 顺序（首张 = chartIds[0]），内容沿用未命名工程模板。 */
function savedWithCharts(
  id: string,
  chartIds: readonly string[],
  lastOpened: number,
): ChartProject {
  const project = saved({ id, lastOpened });
  project.charts = chartIds.map((chartId) => ({ ...project.charts[0], id: chartId }));
  return project;
}

describe('CurrentProjectSession · ensure', () => {
  it('无工程 → 新建未命名工程并立即落盘', async () => {
    const backend = new MemoryBackend();
    const session = sessionOf(backend);
    const result = await session.ensure();
    expect(result.created).toBe(true);
    expect(result.project.id).toBe('pNew1');
    expect(result.project.name).toBeNull();
    expect(result.chart.diff).toBe(3);
    const stored = await backend.get('pNew1');
    expect(stored).not.toBeNull();
    expect(stored!.charts[0].diff).toBe(3);
    expect(session.projectId).toBe('pNew1');
  });

  it('已有当前工程则不再新建', async () => {
    const backend = new MemoryBackend();
    const session = sessionOf(backend);
    await session.ensure();
    const second = await session.ensure();
    expect(second.created).toBe(false);
    expect(second.project.id).toBe('pNew1');
    expect(backend.data.size).toBe(1);
  });

  it('只有已完成工程 → 新建并落盘', async () => {
    const backend = new MemoryBackend();
    const done = saved({ id: 'done1', lastOpened: 50 });
    done.charts[0].completed = true;
    await backend.save(done);
    const session = sessionOf(backend);
    const result = await session.ensure();
    expect(result.created).toBe(true);
    expect(result.project.id).toBe('pNew1');
    expect(backend.data.size).toBe(2);
  });

  it('并发 ensure 只新建一个工程', async () => {
    const backend = new MemoryBackend();
    const session = sessionOf(backend);
    const [a, b] = await Promise.all([session.ensure(), session.ensure()]);
    expect(a.project.id).toBe(b.project.id);
    expect(backend.data.size).toBe(1);
  });
});

describe('CurrentProjectSession · open', () => {
  it('切到指定工程并记下当前谱面', async () => {
    const backend = new MemoryBackend();
    const src = saved({ id: 'songA', lastOpened: 1 });
    src.charts.push({
      ...src.charts[0],
      id: 'cHard',
      diff: 2,
      notes: [bpm, { type: 'Single', beat: 4, lane: 1 }],
    });
    await backend.save(src);
    const session = sessionOf(backend, 80);
    const result = await session.open('songA', 'cHard');
    expect(result.project.id).toBe('songA');
    expect(result.chart.id).toBe('cHard');
    expect(session.chartId).toBe('cHard');
    expect((await backend.get('songA'))!.lastOpened).toBe(80);
  });

  it('chart-projects 45 · open 走轻量 touchLastOpened，0 次 backend.get 与 0 次 backend.list，不存在仍抛错', async () => {
    const backend = new MemoryBackend();
    await backend.save(saved({ id: 'songA', lastOpened: 1 }));
    const getSpy = vi.spyOn(backend, 'get');
    const listSpy = vi.spyOn(backend, 'list');
    const touchSpy = vi.spyOn(backend, 'touchLastOpened');

    const session = sessionOf(backend, 123);
    const result = await session.open('songA');
    expect(result.project.id).toBe('songA');
    expect(result.chart.id).toBe('c-songA');
    expect(touchSpy).toHaveBeenCalledWith('songA', 123);
    expect(getSpy).not.toHaveBeenCalled();
    expect(listSpy).not.toHaveBeenCalled();

    await expect(session.open('missing')).rejects.toThrow('谱面工程不存在');
  });
});

describe('CurrentProjectSession · 当前工程跨刷新（issue 20）', () => {
  it('有指针 → 首次 ensure 直接恢复该工程（不选"最近未完成"、不新建）', async () => {
    const backend = new MemoryBackend();
    const done = saved({ id: 'pDone', lastOpened: 10 });
    done.charts[0].completed = true; // 已完成也照样回到它（用户 2026-09-28 定案）
    await backend.save(done);
    await backend.save(saved({ id: 'pOpen', lastOpened: 999 })); // 更近的未完成工程不该被选

    const pointer = memStorage();
    saveCurrentProjectPointer({ projectId: 'pDone', chartId: 'c-pDone' }, pointer);
    const session = sessionOf(backend, 100, pointer);

    expect(session.projectId).toBe('pDone'); // 启动首帧（React 初始化）就有当前工程
    const result = await session.ensure();
    expect(result.created).toBe(false);
    expect(result.project.id).toBe('pDone');
    expect(result.chart.id).toBe('c-pDone');
    expect(backend.data.size).toBe(2); // 没有多建工程
  });

  it('指针指向已删工程 → 清指针并回落既有规则', async () => {
    const backend = new MemoryBackend();
    await backend.save(saved({ id: 'pAlive', lastOpened: 10 }));
    const pointer = memStorage();
    saveCurrentProjectPointer({ projectId: 'pGone', chartId: null }, pointer);

    const session = sessionOf(backend, 100, pointer);
    const result = await session.ensure();

    expect(result.project.id).toBe('pAlive'); // 最近未完成
    // 陈旧指针被真实当前工程改写（回落走的 open 会写指针）
    expect(loadCurrentProjectPointer(pointer)).toEqual({ projectId: 'pAlive', chartId: 'c-pAlive' });
  });

  it('恢复的 chartId 不在工程里 → 回退到该工程的第一张谱面并把指针改写', async () => {
    const backend = new MemoryBackend();
    await backend.save(saved({ id: 'pA', lastOpened: 10 }));
    const pointer = memStorage();
    saveCurrentProjectPointer({ projectId: 'pA', chartId: 'cGhost' }, pointer);

    const result = await sessionOf(backend, 100, pointer).ensure();
    expect(result.chart.id).toBe('c-pA');
    expect(loadCurrentProjectPointer(pointer)).toEqual({ projectId: 'pA', chartId: 'c-pA' });
  });

  it('open / 新建都会写指针；reset 清指针', async () => {
    const backend = new MemoryBackend();
    await backend.save(saved({ id: 'pA', lastOpened: 1 }));
    const pointer = memStorage();
    const session = sessionOf(backend, 50, pointer);

    await session.open('pA');
    expect(loadCurrentProjectPointer(pointer)).toEqual({ projectId: 'pA', chartId: 'c-pA' });

    session.reset();
    expect(loadCurrentProjectPointer(pointer)).toBeNull();

    const created = await sessionOf(new MemoryBackend(), 60, pointer).ensure();
    expect(loadCurrentProjectPointer(pointer)).toEqual({ projectId: created.project.id, chartId: created.chart.id });
  });
});

describe('CurrentProjectSession · 每工程记住上次打开的谱面（issue 46）', () => {
  it('open 不给 chartId → 回到该工程记忆的谱面，而不是首张', async () => {
    const backend = new MemoryBackend();
    await backend.save(savedWithCharts('pA', ['cFirst', 'cEX'], 1));
    const pointer = memStorage();
    rememberChartId('pA', 'cEX', pointer);

    const result = await sessionOf(backend, 50, pointer).open('pA');
    expect(result.chart.id).toBe('cEX');
  });

  it('显式 chartId 优先于记忆，并改写记忆', async () => {
    const backend = new MemoryBackend();
    await backend.save(savedWithCharts('pA', ['cFirst', 'cEX'], 1));
    const pointer = memStorage();
    rememberChartId('pA', 'cFirst', pointer);

    const result = await sessionOf(backend, 50, pointer).open('pA', 'cEX');
    expect(result.chart.id).toBe('cEX');
    expect(loadRememberedChartId('pA', pointer)).toBe('cEX');
  });

  it('显式 chartId 已失效 → 记忆兜底（不是 ?? 直接落首张）', async () => {
    const backend = new MemoryBackend();
    await backend.save(savedWithCharts('pA', ['cFirst', 'cEX'], 1));
    const pointer = memStorage();
    rememberChartId('pA', 'cEX', pointer);

    const result = await sessionOf(backend, 50, pointer).open('pA', 'cGhost');
    expect(result.chart.id).toBe('cEX');
  });

  it('记忆的谱面已被删 → 首张，并把记忆改写为首张', async () => {
    const backend = new MemoryBackend();
    await backend.save(savedWithCharts('pA', ['cFirst', 'cEX'], 1));
    const pointer = memStorage();
    rememberChartId('pA', 'cGone', pointer);

    const result = await sessionOf(backend, 50, pointer).open('pA');
    expect(result.chart.id).toBe('cFirst');
    expect(loadRememberedChartId('pA', pointer)).toBe('cFirst');
  });

  it('A → B → A：各记各的，回到 A 时仍是 A 上次的谱面', async () => {
    const backend = new MemoryBackend();
    await backend.save(savedWithCharts('pA', ['cA1', 'cA2'], 1));
    await backend.save(savedWithCharts('pB', ['cB1', 'cB2'], 2));
    const pointer = memStorage();
    const session = sessionOf(backend, 50, pointer);

    await session.open('pA', 'cA2');
    await session.open('pB', 'cB2');
    const back = await session.open('pA');
    expect(back.chart.id).toBe('cA2');
    expect(loadRememberedChartId('pB', pointer)).toBe('cB2');
  });

  it('ensure 恢复时指针 chartId 失效 → 记忆兜底，并把指针改写过去', async () => {
    const backend = new MemoryBackend();
    await backend.save(savedWithCharts('pA', ['cFirst', 'cEX'], 10));
    const pointer = memStorage();
    saveCurrentProjectPointer({ projectId: 'pA', chartId: 'cGhost' }, pointer);
    rememberChartId('pA', 'cEX', pointer);

    const result = await sessionOf(backend, 100, pointer).ensure();
    expect(result.chart.id).toBe('cEX');
    expect(loadCurrentProjectPointer(pointer)).toEqual({ projectId: 'pA', chartId: 'cEX' });
    expect(loadRememberedChartId('pA', pointer)).toBe('cEX');
  });

  it('自动新建工程 → 记忆写入它唯一的那张谱面', async () => {
    const backend = new MemoryBackend();
    const pointer = memStorage();
    const session = sessionOf(backend, 60, pointer);

    const created = await session.ensure();
    expect(created.created).toBe(true);
    expect(loadRememberedChartId(created.project.id, pointer)).toBe(created.chart.id);
  });
});

describe('shouldResetSessionAfterDataRootSwitch（chart-projects 39：切根后的会话校验）', () => {
  it('无会话（projectId=null）：没什么可重置的', () => {
    expect(shouldResetSessionAfterDataRootSwitch(null, [saved({ id: 'p1', lastOpened: 1 })])).toBe(false);
    expect(shouldResetSessionAfterDataRootSwitch(null, [])).toBe(false);
  });

  it('旧工程在新目录里存在（含同 id）：保留会话，不误重置', () => {
    const listed = [saved({ id: 'p1', lastOpened: 1 }), saved({ id: 'p2', lastOpened: 2 })];
    expect(shouldResetSessionAfterDataRootSwitch('p1', listed)).toBe(false);
    expect(shouldResetSessionAfterDataRootSwitch('p2', listed)).toBe(false);
  });

  it('旧工程在新目录不存在：必须重置（否则工作台悬空 + 旧根内容可能写进新目录）', () => {
    expect(shouldResetSessionAfterDataRootSwitch('pOld', [saved({ id: 'p1', lastOpened: 1 })])).toBe(true);
    expect(shouldResetSessionAfterDataRootSwitch('pOld', [])).toBe(true);
  });
});
