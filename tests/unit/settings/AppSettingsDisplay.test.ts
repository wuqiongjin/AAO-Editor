import { describe, it, expect } from 'vitest';
import {
  defaultSettings,
  loadSettings,
  saveSettings,
  updateSettings,
  type AppSettings,
} from '@/src/settings/AppSettings';
import { displayOptionsFromSettings } from '@/src/rendering/displayOptions';
import { settingsMemStorage as memStorage } from '@/tests/support/storage';

describe('issue 200 · settings.display 扩展（timePrecision & invertWheel）', () => {
  it('出厂默认：timePrecision 为 standard，invertWheel 为 false', () => {
    const defaults = defaultSettings().display;
    expect(defaults.timePrecision).toBe('standard');
    expect(defaults.invertWheel).toBe(false);
  });

  it('老设置文件缺省字段时回退到默认值', () => {
    const st = memStorage(JSON.stringify({
      schemaVersion: 1,
      display: { noteSize: 1.2 },
    }));
    const loaded = loadSettings(st);
    expect(loaded.display.timePrecision).toBe('standard');
    expect(loaded.display.invertWheel).toBe(false);
    expect(loaded.display.noteSize).toBe(1.2);
  });

  it('非法值归一化回退：timePrecision 仅认 standard/centisecond/millisecond，invertWheel 仅认 boolean', () => {
    const st = memStorage(JSON.stringify({
      schemaVersion: 1,
      display: {
        timePrecision: 'invalid_mode',
        invertWheel: 'true', // string 而非 boolean
      },
    }));
    const loaded = loadSettings(st);
    expect(loaded.display.timePrecision).toBe('standard');
    expect(loaded.display.invertWheel).toBe(false);

    // centisecond 合法识别
    const validCs = loadSettings(memStorage(JSON.stringify({
      schemaVersion: 1,
      display: { timePrecision: 'centisecond' },
    })));
    expect(validCs.display.timePrecision).toBe('centisecond');
  });

  it('有效配置往返持久化保真', () => {
    const st = memStorage();
    const next: AppSettings = {
      ...defaultSettings(),
      display: {
        ...defaultSettings().display,
        timePrecision: 'millisecond',
        invertWheel: true,
      },
    };
    saveSettings(next, st);
    const loaded = loadSettings(st);
    expect(loaded.display.timePrecision).toBe('millisecond');
    expect(loaded.display.invertWheel).toBe(true);
  });

  it('updateSettings 增量合并，不抹除 display 其它字段', () => {
    const base = defaultSettings();
    const updated = updateSettings(base, {
      display: { timePrecision: 'millisecond', invertWheel: true },
    });
    expect(updated.display.timePrecision).toBe('millisecond');
    expect(updated.display.invertWheel).toBe(true);
    expect(updated.display.noteSize).toBe(base.display.noteSize);
  });

  it('displayOptionsFromSettings 透传 timePrecision', () => {
    const display = {
      ...defaultSettings().display,
      timePrecision: 'millisecond' as const,
    };
    const options = displayOptionsFromSettings(display);
    expect(options.timePrecision).toBe('millisecond');
  });
});

describe('issue 204 · settings.display 扩展（pinchMode 滑条拖拽变形风格）', () => {
  it('出厂默认：pinchMode 为 smooth', () => {
    const defaults = defaultSettings().display;
    expect(defaults.pinchMode).toBe('smooth');
  });

  it('老设置文件缺省字段时回退到 smooth', () => {
    const st = memStorage(JSON.stringify({
      schemaVersion: 1,
      display: { noteSize: 1.2 },
    }));
    const loaded = loadSettings(st);
    expect(loaded.display.pinchMode).toBe('smooth');
  });

  it('非法值归一化回退：pinchMode 仅认 smooth/triangle，其余回退 smooth', () => {
    const st = memStorage(JSON.stringify({
      schemaVersion: 1,
      display: {
        pinchMode: 'invalid_mode',
      },
    }));
    const loaded = loadSettings(st);
    expect(loaded.display.pinchMode).toBe('smooth');

    const validTriangle = loadSettings(memStorage(JSON.stringify({
      schemaVersion: 1,
      display: { pinchMode: 'triangle' },
    })));
    expect(validTriangle.display.pinchMode).toBe('triangle');
  });

  it('有效配置往返持久化保真', () => {
    const st = memStorage();
    const next: AppSettings = {
      ...defaultSettings(),
      display: {
        ...defaultSettings().display,
        pinchMode: 'triangle',
      },
    };
    saveSettings(next, st);
    const loaded = loadSettings(st);
    expect(loaded.display.pinchMode).toBe('triangle');
  });

  it('updateSettings 增量合并，不抹除 display 其它字段', () => {
    const base = defaultSettings();
    const updated = updateSettings(base, {
      display: { pinchMode: 'triangle' },
    });
    expect(updated.display.pinchMode).toBe('triangle');
    expect(updated.display.noteSize).toBe(base.display.noteSize);
  });
});

describe('issue 218 · settings.display 扩展（judgeLineOffsetRatio 判定线向上偏移）', () => {
  it('出厂默认：judgeLineOffsetRatio 为 0（贴底原样）', () => {
    const defaults = defaultSettings().display;
    expect(defaults.judgeLineOffsetRatio).toBe(0);
  });

  it('老设置文件缺省字段时回退到 0', () => {
    const st = memStorage(JSON.stringify({
      schemaVersion: 1,
      display: { noteSize: 1.2 },
    }));
    const loaded = loadSettings(st);
    expect(loaded.display.judgeLineOffsetRatio).toBe(0);
  });

  it('合法数值与边界钳制：clamp 在 [0, 0.4] 之间', () => {
    // 正常合法值 0.2
    const s1 = loadSettings(memStorage(JSON.stringify({
      schemaVersion: 1,
      display: { judgeLineOffsetRatio: 0.2 },
    })));
    expect(s1.display.judgeLineOffsetRatio).toBe(0.2);

    // 负数钳制到 0
    const sNeg = loadSettings(memStorage(JSON.stringify({
      schemaVersion: 1,
      display: { judgeLineOffsetRatio: -0.1 },
    })));
    expect(sNeg.display.judgeLineOffsetRatio).toBe(0);

    // 超过 0.4 钳制到 0.4
    const sOver = loadSettings(memStorage(JSON.stringify({
      schemaVersion: 1,
      display: { judgeLineOffsetRatio: 0.5 },
    })));
    expect(sOver.display.judgeLineOffsetRatio).toBe(0.4);

    // 非数值（NaN/字符串）回退到默认 0
    const sInvalid = loadSettings(memStorage(JSON.stringify({
      schemaVersion: 1,
      display: { judgeLineOffsetRatio: 'invalid' },
    })));
    expect(sInvalid.display.judgeLineOffsetRatio).toBe(0);
  });

  it('有效配置往返持久化保真', () => {
    const st = memStorage();
    const next: AppSettings = {
      ...defaultSettings(),
      display: {
        ...defaultSettings().display,
        judgeLineOffsetRatio: 0.25,
      },
    };
    saveSettings(next, st);
    const loaded = loadSettings(st);
    expect(loaded.display.judgeLineOffsetRatio).toBe(0.25);
  });

  it('updateSettings 增量合并，不抹除 display 其它字段', () => {
    const base = defaultSettings();
    const updated = updateSettings(base, {
      display: { judgeLineOffsetRatio: 0.3 },
    });
    expect(updated.display.judgeLineOffsetRatio).toBe(0.3);
    expect(updated.display.noteSize).toBe(base.display.noteSize);
  });
});

describe('settings.display 扩展（stretchCurveOnNodeDrag 拖动滑条结点直接拉伸曲线）', () => {
  it('出厂默认：stretchCurveOnNodeDrag 为 false（默认关闭）', () => {
    expect(defaultSettings().display.stretchCurveOnNodeDrag).toBe(false);
  });

  it('老设置文件缺省或非布尔脏值时回退到 false', () => {
    const missing = loadSettings(memStorage(JSON.stringify({
      schemaVersion: 1,
      display: { noteSize: 1.2 },
    })));
    expect(missing.display.stretchCurveOnNodeDrag).toBe(false);

    const dirty = loadSettings(memStorage(JSON.stringify({
      schemaVersion: 1,
      display: { stretchCurveOnNodeDrag: 'true' },
    })));
    expect(dirty.display.stretchCurveOnNodeDrag).toBe(false);
  });

  it('有效配置往返持久化保真且增量合并保持其它字段不变', () => {
    const st = memStorage();
    const next: AppSettings = {
      ...defaultSettings(),
      display: {
        ...defaultSettings().display,
        stretchCurveOnNodeDrag: true,
      },
    };
    saveSettings(next, st);
    const loaded = loadSettings(st);
    expect(loaded.display.stretchCurveOnNodeDrag).toBe(true);

    const updated = updateSettings(defaultSettings(), {
      display: { stretchCurveOnNodeDrag: true },
    });
    expect(updated.display.stretchCurveOnNodeDrag).toBe(true);
    expect(updated.display.pinchMode).toBe('smooth');
  });
});

describe('issue 299 · settings.display 扩展（minimap 小地图开关与 minimapScale 比例）', () => {
  it('出厂默认：minimap 为 true，minimapScale 为 1，不升 schemaVersion', () => {
    const defaults = defaultSettings();
    expect(defaults.schemaVersion).toBe(1);
    expect(defaults.display.minimap).toBe(true);
    expect(defaults.display.minimapScale).toBe(1);
  });

  it('老设置文件缺省字段时回退到默认值（minimap: true, minimapScale: 1）', () => {
    const st = memStorage(JSON.stringify({
      schemaVersion: 1,
      display: { noteSize: 1.2 },
    }));
    const loaded = loadSettings(st);
    expect(loaded.display.minimap).toBe(true);
    expect(loaded.display.minimapScale).toBe(1);
    expect(loaded.display.noteSize).toBe(1.2);
  });

  it('非法类型回退默认，越界 minimapScale 钳回 [0.25, 2]', () => {
    const dirty = loadSettings(memStorage(JSON.stringify({
      schemaVersion: 1,
      display: {
        minimap: 'false',
        minimapScale: '200%',
      },
    })));
    expect(dirty.display.minimap).toBe(true);
    expect(dirty.display.minimapScale).toBe(1);

    const low = loadSettings(memStorage(JSON.stringify({
      schemaVersion: 1,
      display: { minimapScale: 0.1 },
    })));
    expect(low.display.minimapScale).toBe(0.25);

    const high = loadSettings(memStorage(JSON.stringify({
      schemaVersion: 1,
      display: { minimapScale: 5 },
    })));
    expect(high.display.minimapScale).toBe(2);

    const valid = loadSettings(memStorage(JSON.stringify({
      schemaVersion: 1,
      display: { minimap: false, minimapScale: 1.5 },
    })));
    expect(valid.display.minimap).toBe(false);
    expect(valid.display.minimapScale).toBe(1.5);
  });

  it('有效配置往返持久化保真且增量合并保持其它字段不变', () => {
    const st = memStorage();
    const next: AppSettings = {
      ...defaultSettings(),
      display: {
        ...defaultSettings().display,
        minimap: false,
        minimapScale: 1.3,
      },
    };
    saveSettings(next, st);
    const loaded = loadSettings(st);
    expect(loaded.display.minimap).toBe(false);
    expect(loaded.display.minimapScale).toBe(1.3);

    const updated = updateSettings(defaultSettings(), {
      display: { minimap: false, minimapScale: 0.7 },
    });
    expect(updated.display.minimap).toBe(false);
    expect(updated.display.minimapScale).toBe(0.7);
    expect(updated.display.verticalRatio).toBe(1);
  });
});
