// chart-preview 14：导出信息字段开关（`settings.export`）的默认值 / 归一化 / 段内写回。
//
// 为什么单测：这一组决定「导出图里写什么」，八项都是布尔 —— 脏值必须静默回落、缺段（旧数据）
// 必须补默认（否则导出头带拿到 undefined 当 false 用，用户开了的项会莫名消失）。
// 与 `settings.preview` 同款 additive 段：不 bump schemaVersion。
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EXPORT_FIELDS,
  EXPORT_FIELD_KEYS,
  defaultSettings,
  loadSettings,
  saveSettings,
  updateSettings,
} from '@/src/settings/AppSettings';
import { stripComments, readSource } from '@/tests/support/source';
import { settingsMemStorage, settingsStorageOf } from '@/tests/support/storage';

describe('chart-preview 14 · 导出头带默认档', () => {
  it('默认带头带 + 信息区写谱面标题 / 难度等级 + BPM，其余关（用户 2026-10-06 拍板）', () => {
    expect(DEFAULT_EXPORT_FIELDS).toEqual({
      enabled: true,
      projectName: false,
      chartTitle: true,
      difficulty: true,
      duration: false,
      noteCount: false,
      bpm: true,
      exportedAt: false,
      // 79：静态谱师 chip 默认关（不改动老用户既有的出图版式）
      charter: false,
      // 30 起 / 79 扩：视频开场 7 项信息项默认全开；票 93 起人潮音效默认开；与上面 8 个信息区字段**互不跟随**
      opening: {
        enabled: true,
        items: {
          difficulty: true, title: true, artist: true,
          lyricist: true, composer: true, arranger: true, charter: true,
        },
        sfx: true,
      },
      // 52 起：结尾画面默认开 + ALL PERFECT（Auto 永远 PERFECT）；票 93 起结尾音效默认开
      ending: { enabled: true, stamp: 'ap', sfx: true },
    });
    expect(defaultSettings().export).toEqual(DEFAULT_EXPORT_FIELDS);
  });

  it('候选全列 = 信息区字段（不含 enabled / opening / ending）；这三项另算 —— 它们管整段，不是一项字段', () => {
    expect(EXPORT_FIELD_KEYS).toEqual([
      'projectName', 'chartTitle', 'difficulty', 'duration', 'noteCount', 'bpm', 'exportedAt', 'charter',
    ]);
    expect(EXPORT_FIELD_KEYS).not.toContain('enabled');
    expect(EXPORT_FIELD_KEYS).not.toContain('opening');
    expect(EXPORT_FIELD_KEYS).not.toContain('ending');
    expect([...EXPORT_FIELD_KEYS, 'enabled', 'opening', 'ending'].sort()).toEqual(
      Object.keys(DEFAULT_EXPORT_FIELDS).sort(),
    );
  });
});

describe('chart-preview 14 · 头带总开关 enabled', () => {
  it('缺字段按开（老数据升级后仍是图文版，不会默默变成纯面板图）', () => {
    expect(loadSettings(settingsStorageOf({
      export: { chartTitle: true, difficulty: true },   // 老数据：没有 enabled
    })).export).toEqual({ ...DEFAULT_EXPORT_FIELDS, enabled: true });
  });

  it('显式关 / 脏值走默认（只认布尔）', () => {
    expect(loadSettings(settingsStorageOf({ export: { enabled: false } })).export.enabled).toBe(false);
    expect(loadSettings(settingsStorageOf({ export: { enabled: 'off' } })).export.enabled).toBe(true);
    expect(loadSettings(settingsStorageOf({ export: { enabled: 0 } })).export.enabled).toBe(true);
  });

  it('关开关不动信息区字段的勾选（再开时原样回来）', () => {
    const st = settingsMemStorage();
    const next = updateSettings(defaultSettings(), { export: { enabled: false, noteCount: true } });
    saveSettings(next, st);
    expect(loadSettings(st).export).toEqual({ ...DEFAULT_EXPORT_FIELDS, enabled: false, noteCount: true });
  });
});

describe('chart-preview 14 · mergeSettings 归一化', () => {
  it('缺段（旧数据）补默认；部分给值 → 逐字段合并', () => {
    expect(loadSettings(settingsStorageOf({ display: { noteSize: 1 } })).export).toEqual(DEFAULT_EXPORT_FIELDS);
    expect(loadSettings(settingsStorageOf({
      export: { projectName: true, exportedAt: true },
    })).export).toEqual({ ...DEFAULT_EXPORT_FIELDS, projectName: true, exportedAt: true });
  });

  it('脏值逐字段回落（只认布尔；字符串 / 数字 / null / 段本身不是对象都不许混进来）', () => {
    const dirty = loadSettings(settingsStorageOf({
      export: {
        projectName: 'yes', chartTitle: 1, difficulty: null, duration: 'true',
        noteCount: 0, bpm: false, exportedAt: true,
      },
    }));
    expect(dirty.export).toEqual({ ...DEFAULT_EXPORT_FIELDS, bpm: false, exportedAt: true });
    expect(loadSettings(settingsStorageOf({ export: 'nope' })).export).toEqual(DEFAULT_EXPORT_FIELDS);
    expect(loadSettings(settingsStorageOf({ export: 42 })).export).toEqual(DEFAULT_EXPORT_FIELDS);
  });

  it('additive 段：不 bump schemaVersion', () => {
    expect(defaultSettings().schemaVersion).toBe(1);
    expect(stripComments(readSource('src/settings/AppSettings.ts'))).not.toMatch(/schemaVersion:\s*[2-9]/);
  });

  it('票 79 · 老配置缺 charter 回落默认关；显式开关只影响静态那一项，不碰开场 7 项', () => {
    const loaded = loadSettings(settingsStorageOf({
      export: { chartTitle: true, difficulty: true, bpm: true },
    }));
    expect(loaded.export.charter).toBe(false);
    expect(loaded.export.opening.items).toEqual({ ...DEFAULT_EXPORT_FIELDS.opening.items });

    const on = updateSettings(loaded, { export: { charter: true } });
    expect(on.export.charter).toBe(true);
    expect(on.export.opening.items).toEqual(loaded.export.opening.items);
    expect(updateSettings(loaded, {
      export: {
        opening: {
          enabled: true,
          items: { ...loaded.export.opening.items, charter: false },
          sfx: true,
        },
      },
    }).export.charter).toBe(false);
  });

  it('saveSettings → loadSettings 往返带上 export（配置导入导出同源）', () => {
    const st = settingsMemStorage();
    const next = updateSettings(defaultSettings(), { export: { projectName: true, duration: true, bpm: false } });
    saveSettings(next, st);
    expect(loadSettings(st).export).toEqual({ ...DEFAULT_EXPORT_FIELDS, projectName: true, duration: true, bpm: false });
  });
});

describe('chart-preview 14 · updateSettings 段内浅合并', () => {
  it('只改一个开关不会清掉另外几个，也不动其它段', () => {
    const prev = defaultSettings();
    const next = updateSettings(prev, { export: { exportedAt: true } });
    expect(next.export).toEqual({ ...DEFAULT_EXPORT_FIELDS, exportedAt: true });
    expect(updateSettings(prev, { export: { bpm: false } }).export.chartTitle).toBe(true);
    expect(next.preview).toEqual(prev.preview);
    expect(next.display).toEqual(prev.display);
  });
});