import { describe, it, expect } from 'vitest';
import { defaultSettings, loadSettings, normalizeMirrorMode, updateSettings } from '@/src/settings/AppSettings';
import { buildBindingIndex, getDefaultConfig } from '@/src/settings/ShortcutConfig';
import { isChartEditFunction } from '@/src/project/chartReadonlyGate';
import { readSource, stripComments } from '@/tests/support/source';

const storage = (raw: string | null) => ({ getItem: () => raw });

describe('issue 270 · settings.mirrorMode', () => {
  it('默认 horizontal；旧存档缺字段 / 脏值归一化为 horizontal', () => {
    expect(defaultSettings('zh-CN').mirrorMode).toBe('horizontal');
    expect(loadSettings(storage(null), 'zh-CN').mirrorMode).toBe('horizontal');
    expect(loadSettings(storage(JSON.stringify({})), 'zh-CN').mirrorMode).toBe('horizontal');
    expect(loadSettings(storage(JSON.stringify({ mirrorMode: 'bogus' })), 'zh-CN').mirrorMode).toBe('horizontal');
  });

  it('vertical 可持久读取；任意其它 patch 后仍为 vertical', () => {
    expect(loadSettings(storage(JSON.stringify({ mirrorMode: 'vertical' })), 'zh-CN').mirrorMode).toBe('vertical');
    const v = updateSettings(defaultSettings('zh-CN'), { mirrorMode: 'vertical' });
    expect(v.mirrorMode).toBe('vertical');
    expect(updateSettings(v, { beatSnap: 8 }).mirrorMode).toBe('vertical');
    expect(updateSettings(v, { shortcuts: getDefaultConfig() }).mirrorMode).toBe('vertical');
  });

  it('normalizeMirrorMode：只认 vertical，缺省 / 脏值回落 horizontal', () => {
    expect(normalizeMirrorMode('vertical')).toBe('vertical');
    expect(normalizeMirrorMode('horizontal')).toBe('horizontal');
    expect(normalizeMirrorMode('VERTICAL')).toBe('horizontal');
    expect(normalizeMirrorMode(undefined)).toBe('horizontal');
    expect(normalizeMirrorMode(1)).toBe('horizontal');
  });
});

describe('issue 270 · 快捷键默认值与只读闸门', () => {
  it('K = switchMirrorVertical、Ctrl+K = execMirrorVertical，且与既有默认零冲突', () => {
    const cfg = getDefaultConfig();
    expect(cfg.switchMirrorVertical).toBe('k');
    expect(cfg.execMirrorVertical).toBe('ctrl+k');
    // 旧用户 Q / Ctrl+Q 不变
    expect(cfg.switchMirror).toBe('q');
    expect(cfg.execMirror).toBe('ctrl+q');
    const index = buildBindingIndex(cfg, 'canvas');
    expect(index.get('k')).toBe('switchMirrorVertical');
    expect(index.get('ctrl+k')).toBe('execMirrorVertical');
    // 每个绑定最多一个 function
    const bindings = Object.values(cfg).filter((b): b is string => !!b);
    expect(new Set(bindings).size).toBe(bindings.length);
  });

  it('execMirrorVertical 进 CHART_EDIT_FUNCTIONS；switchMirrorVertical 只进态不拦截', () => {
    expect(isChartEditFunction('execMirrorVertical')).toBe(true);
    expect(isChartEditFunction('switchMirrorVertical')).toBe(false);
  });

  it('Q/K 幂等设模式 + 进/驻留态；Ctrl+Q/Ctrl+K 只执行、不改模式（静态接线锁）', () => {
    const src = stripComments(readSource('src/pages/workspace/WorkspacePage.tsx'));
    expect(src).toContain("case 'switchMirror': setMirrorMode('horizontal'); setArmedTool('mirror'); break;");
    expect(src).toContain("case 'switchMirrorVertical': setMirrorMode('vertical'); setArmedTool('mirror'); break;");
    expect(src).toContain("case 'execMirrorVertical': virtualCanvasRef.current?.execMirrorVertical?.(); break;");
  });

  it('翻转纯函数层不新建 BpmTimeline / 不重扫全谱（ADR-0026 §7.10 性能红线）', () => {
    const src = stripComments(readSource('src/chart/editing/TimeMirror.ts'));
    expect(src).not.toContain('BpmTimeline');
    expect(src).not.toContain('getBpmEvents');
  });
});
