import { describe, expect, test } from 'vitest';
import {
  DEFAULT_CODE_EDITOR_SETTINGS,
  defaultSettings,
  loadSettings,
  saveSettings,
  updateSettings,
} from '@/src/settings/AppSettings';

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

describe('issue 296 / 297 · codeEditor 编辑器显示偏好持久化', () => {
  test('默认配置：自动换行开、显示行号关、字号中 (md)、代码着色开、代码区标错标出+浮窗', () => {
    expect(DEFAULT_CODE_EDITOR_SETTINGS).toEqual({
      wordWrap: true,
      lineNumbers: false,
      fontSize: 'md',
      syntaxHighlight: true,
      inlineDiagnostics: 'markHover',
    });
    expect(defaultSettings().codeEditor).toEqual(DEFAULT_CODE_EDITOR_SETTINGS);
  });

  test('缺段 / 脏值 / 老三字段存档读盘安全回落或无损补全默认值，合法值完整保留', () => {
    const missing = loadSettings(memoryStorage({
      'aao.settings.v1': JSON.stringify({ schemaVersion: 1 }),
    }));
    expect(missing.codeEditor).toEqual(DEFAULT_CODE_EDITOR_SETTINGS);

    // 296 老存档只有 wordWrap / lineNumbers / fontSize → 无损补齐 297 新字段默认
    const legacy296 = loadSettings(memoryStorage({
      'aao.settings.v1': JSON.stringify({
        schemaVersion: 1,
        codeEditor: { wordWrap: false, lineNumbers: true, fontSize: 'sm' },
      }),
    }));
    expect(legacy296.codeEditor).toEqual({
      wordWrap: false,
      lineNumbers: true,
      fontSize: 'sm',
      syntaxHighlight: true,
      inlineDiagnostics: 'markHover',
    });

    const dirty = loadSettings(memoryStorage({
      'aao.settings.v1': JSON.stringify({
        schemaVersion: 1,
        codeEditor: {
          wordWrap: 'yes',
          lineNumbers: 123,
          fontSize: 'xl',
          syntaxHighlight: 'on',
          inlineDiagnostics: 'bogus',
        },
      }),
    }));
    expect(dirty.codeEditor).toEqual(DEFAULT_CODE_EDITOR_SETTINGS);

    const valid = loadSettings(memoryStorage({
      'aao.settings.v1': JSON.stringify({
        schemaVersion: 1,
        codeEditor: {
          wordWrap: false,
          lineNumbers: true,
          fontSize: 'lg',
          syntaxHighlight: false,
          inlineDiagnostics: 'mark',
        },
      }),
    }));
    expect(valid.codeEditor).toEqual({
      wordWrap: false,
      lineNumbers: true,
      fontSize: 'lg',
      syntaxHighlight: false,
      inlineDiagnostics: 'mark',
    });
  });

  test('updateSettings 浅合并与引用稳定，save/load 往返一致', () => {
    const base = defaultSettings();
    expect(updateSettings(base, { codeEditor: { wordWrap: true } })).toBe(base);

    const updated = updateSettings(base, {
      codeEditor: { lineNumbers: true, fontSize: 'sm', syntaxHighlight: false, inlineDiagnostics: 'off' },
    });
    expect(updated.codeEditor).toEqual({
      wordWrap: true,
      lineNumbers: true,
      fontSize: 'sm',
      syntaxHighlight: false,
      inlineDiagnostics: 'off',
    });

    const st = memoryStorage();
    saveSettings(updated, st);
    const reloaded = loadSettings(st);
    expect(reloaded.codeEditor).toEqual({
      wordWrap: true,
      lineNumbers: true,
      fontSize: 'sm',
      syntaxHighlight: false,
      inlineDiagnostics: 'off',
    });
  });
});
