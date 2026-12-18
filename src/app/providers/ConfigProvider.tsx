// ConfigContext（ADR-0003 §7.3）：统一 versioned settings JSON（ADR-0003 §6）。
// 承载：theme / layout / shortcuts / audio 等设置段；React 侧只做接线，
// 字段级写回全在 `commitSettings` 一处，整体替换（导入）走 `replaceSettings`（14 票）。
import { createContext, useContext, useCallback, useMemo, useState, type ReactNode } from 'react';
import {
  loadSettings, commitSettings, replaceSettings,
  clampProjectListWidth, clampPatternDrawerWidth,
  DEFAULT_BACKGROUND_OPACITY, DEFAULT_BACKGROUND_FIT, DEFAULT_BACKGROUND_SCOPE,
  type AppSettings, type SettingsPatch,
} from '../../settings/AppSettings';
import { getDefaultConfig, pruneShortcutMasks, type ShortcutConfig } from '../../settings/ShortcutConfig';
import type { CurveConfig } from '../../chart/editing/CurveTool';
import { setActiveUiLanguage } from '../../i18n';
import { syncAssetCachePolicy } from '../../community/assetCachePolicy';
import { trail } from '../../diagnostics/trail';

function noteSettingsChange(keys: string[]): void {
  trail.record({ module: 'settings', action: 'change', meta: { keys } });
}

interface CommitOptions {
  /** 轨迹里记哪些键；对象 patch 默认由顶层键派生，与旧版逐 setter 手写的键逐字一致。 */
  keys?: string[];
  /** 落盘后的即时副作用（目前只有缓存策略要推主进程），仍在 updater 内执行。 */
  onCommit?: (next: AppSettings) => void;
}

/** 依赖 prev 的 patch 无法预先知道顶层键：调用方必须显式给 keys，避免静默记空轨迹。 */
interface CommitFn {
  (patch: SettingsPatch, options?: CommitOptions): void;
  (patch: (prev: AppSettings) => SettingsPatch, options: CommitOptions & { keys: string[] }): void;
}

export interface ConfigContextValue {
  settings: AppSettings;
  /**
   * 写快捷键配置。`shortcutLast`（issue 178：屏蔽前的键位）与 `shortcuts` 同一笔写回，
   * 不传则保留原值——屏蔽 / 启用必须原子，否则会短暂出现"记录已改、配置未改"。
   */
  setShortcutConfig: (next: ShortcutConfig, shortcutLast?: AppSettings['shortcutLast']) => void;
  setKeySetId: (id: string) => void;
  setTheme: (theme: AppSettings['theme']) => void;
  setUiLanguage: (uiLanguage: AppSettings['uiLanguage']) => void;
  /** chrome 字号比例（issue 124）：0.7..1.5 步长 0.1 */
  setUiTypeScale: (uiTypeScale: number) => void;
  /** chrome 无衬线字体档（issue 124） */
  setUiFontStack: (uiFontStack: AppSettings['uiFontStack']) => void;
  /** 启动自动检查（ADR-0021）：写入设置对象 */
  setAutoCheck: (autoCheck: boolean) => void;
  /** 布局（面板宽/折叠，ADR-0003 §6）：字段级写回并持久化 */
  setPatternDrawer: (patch: Partial<AppSettings['layout']['patternDrawer']>) => void;
  /** 曲线选项胶囊展开态（issue 242）：跨工具切换与跨会话沿用，出厂默认折叠 */
  setCurveCapsuleOpen: (open: boolean) => void;
  /** 画布显示参数（issue 39 功能设置·画布显示）：字段级写回并持久化 */
  setDisplay: (patch: Partial<AppSettings['display']>) => void;
  /** 预览标注（chart-preview 08）：字段级写回并持久化（预览页的面板与设置页「画布显示」各改各的段） */
  setPreview: (patch: Partial<AppSettings['preview']>) => void;
  /** 导出图文版的信息字段（chart-preview 14）：字段级写回并持久化（与 setPreview 同范式） */
  setExport: (patch: Partial<AppSettings['export']>) => void;
  /** 节奏图示 SE 音量（issue 39 功能设置·播放）：0..1 字段级写回并持久化 */
  setSeVolume: (volume: number) => void;
  /** 播放器主音量（chart-preview 20）：0..1 字段级写回并持久化 */
  setAudioVolume: (volume: number) => void;
  /** 音符皮肤（issue 29）：六条目字段级写回并持久化；包合法性由 renderer/noteSkin.ts 归一化 */
  setNoteSkin: (patch: Partial<AppSettings['visual']['noteSkin']>) => void;
  /** 谱面背景皮肤（issue 29 Q4 + 修订）：字段级写回 settings.visual.backgroundSkin（enabled/opacity/fit/scope）；
   *  图片本体经 utils/backgroundSkin.ts 存取，本方法只管配置位 */
  setBackgroundSkin: (patch: { enabled?: boolean; opacity?: number; fit?: 'cover' | 'contain'; scope?: 'outsideTrack' | 'fullCanvas' }) => void;
  /** 曲线工具配置（issue 114）：整份写回 settings.curve 并持久化（跨会话沿用上次值） */
  setCurveConfig: (config: CurveConfig) => void;
  /** 节拍吸附档位（票 181）：写回 settings.beatSnap 并持久化（跨会话沿用上次值） */
  setBeatSnap: (beatSnap: number) => void;
  /** issue 270 / ADR-0026：镜像工具模式（左右 / 上下翻转），跨会话沿用 */
  setMirrorMode: (mode: AppSettings['mirrorMode']) => void;
  /** 节拍吸附常用循环列表（issue 216）：写回 settings.beatSnapCycleList 并持久化 */
  setBeatSnapCycleList: (list: number[]) => void;
  /** 键盘 seek 步长（issue 251）：段内写回后退 / 前进步长并持久化；与快捷键重置解耦 */
  setSeekStepSeconds: (patch: { back?: number; forward?: number }) => void;
  /** 片段粘贴模式（issue 186）：写回 settings.patternPaste.withBpm 并持久化（记住上次选择） */
  setPatternPasteWithBpm: (withBpm: boolean) => void;
  /** 片段库排序（issue 192）：写回 settings.patternLibrary.sort 并持久化 */
  setPatternLibrarySort: (sort: AppSettings['patternLibrary']['sort']) => void;
  /** 工作台播放条（票 182）：段内浅合并写回 settings.playbar 并持久化 */
  setPlaybar: (patch: Partial<AppSettings['playbar']>) => void;
  /** 工程启动台排序（issue 19 #4）：字段级写回 settings.projects.sort 并持久化 */
  setProjectSort: (sort: AppSettings['projects']['sort']) => void;
  /** 同步导入谱面代码（票 28）：字段级写回 settings.projects.importWithChart 并持久化 */
  setImportWithChart: (importWithChart: boolean) => void;
  /** 官方选曲面板排序（票 31 验收回修）：字段级写回 settings.projects.songSort 并持久化 */
  setSongSort: (songSort: AppSettings['projects']['songSort']) => void;
  /** 工程详情页左栏宽度（issue 23 #2）：已夹取到 PROJECT_LIST_WIDTH 区间 */
  setProjectListWidth: (width: number) => void;
  /** 整体替换设置（Q13 配置数据-导入）：经 loadSettings 校验合并后写回 */
  setAllSettings: (next: AppSettings) => void;
  /**
   * 社区素材缓存的回收策略（票 18）：段内浅合并 + 立即推给主进程（下一次清扫就按新值算，不用重启）。
   * 静态演示版没有那条桥 → 静默跳过。
   */
  setCachePolicy: (patch: Partial<AppSettings['cachePolicy']>) => void;
  /** 谱面代码弹窗编辑器显示偏好（issue 296）：字段级浅合并写回并持久化 */
  setCodeEditor: (patch: Partial<AppSettings['codeEditor']>) => void;
}

export const ConfigContext = createContext<ConfigContextValue | null>(null);

export function ConfigProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<AppSettings>(() => {
    const loaded = loadSettings();
    setActiveUiLanguage(loaded.uiLanguage);
    // 素材缓存的回收策略在主进程里，启动时先按已存的策略拨一次（票 18）
    syncAssetCachePolicy(loaded.cachePolicy);
    return loaded;
  });

  // 14 票：一次变更的唯一编排。patch 可依赖 prev（如 shortcutLast 剪枝 / 段内浅合并），
  // 变换 + 归一化 + 落盘由 `commitSettings` 一处完成；轨迹与即时副作用在这里统一收口。
  const commit = useCallback<CommitFn>((patch: SettingsPatch | ((prev: AppSettings) => SettingsPatch), options: CommitOptions = {}) => {
    // CommitFn 已保证函数式 patch 必带 keys；此处的 [] 只用于类型收窄，实际不可达。
    const keys = options.keys ?? (typeof patch === 'function' ? [] : Object.keys(patch));
    setSettings(prev => {
      const resolved = typeof patch === 'function' ? patch(prev) : patch;
      const next = commitSettings(prev, resolved);
      options.onCommit?.(next);
      return next;
    });
    noteSettingsChange(keys);
  }, []);

  const setShortcutConfig = useCallback((next: ShortcutConfig, shortcutLast?: AppSettings['shortcutLast']) => {
    // 记录只保留"当前仍被屏蔽"的条目（启用 / 恢复默认即刻失效）——不变量收在唯一写入口，
    // 调用点不必各自剪，漏一处就会让旧自定义键在下次启用时复活。
    commit(prev => ({
      shortcuts: next,
      shortcutLast: pruneShortcutMasks(shortcutLast ?? prev.shortcutLast, next),
    }), { keys: shortcutLast ? ['shortcuts', 'shortcutLast'] : ['shortcuts'] });
  }, [commit]);

  const setKeySetId = useCallback((id: string) => {
    commit({ audio: { keySet: id } });
  }, [commit]);

  const setTheme = useCallback((theme: AppSettings['theme']) => {
    commit({ theme });
  }, [commit]);

  const setUiLanguage = useCallback((uiLanguage: AppSettings['uiLanguage']) => {
    setActiveUiLanguage(uiLanguage);
    commit({ uiLanguage });
  }, [commit]);

  const setUiTypeScale = useCallback((uiTypeScale: number) => {
    commit({ uiTypeScale });
  }, [commit]);

  const setUiFontStack = useCallback((uiFontStack: AppSettings['uiFontStack']) => {
    commit({ uiFontStack });
  }, [commit]);

  const setAutoCheck = useCallback((autoCheck: boolean) => {
    commit({ autoCheck });
  }, [commit]);

  // 片段库抽屉（票 183）：只改 layout.patternDrawer（段内浅合并），不动工程列表宽度
  const setPatternDrawer = useCallback((patch: Partial<AppSettings['layout']['patternDrawer']>) => {
    commit(prev => {
      const patternDrawer = { ...prev.layout.patternDrawer, ...patch };
      return {
        layout: { ...prev.layout, patternDrawer: { open: patternDrawer.open, width: clampPatternDrawerWidth(patternDrawer.width) } },
      };
    }, { keys: ['layout'] });
  }, [commit]);

  // 曲线选项胶囊展开态（issue 242）：只改 layout 这一段；曲线配置本身（settings.curve）不受影响
  const setCurveCapsuleOpen = useCallback((curveCapsuleOpen: boolean) => {
    commit(prev => ({ layout: { ...prev.layout, curveCapsuleOpen } }), { keys: ['layout'] });
  }, [commit]);

  const setDisplay = useCallback((patch: Partial<AppSettings['display']>) => {
    commit({ display: patch });
  }, [commit]);

  // 预览标注（chart-preview 08）：与 setDisplay 同范式（段内浅合并 + 整份写盘）
  const setPreview = useCallback((patch: Partial<AppSettings['preview']>) => {
    commit({ preview: patch });
  }, [commit]);

  // 导出信息字段（chart-preview 14）：与 setPreview 同范式（段内浅合并 + 整份写盘）
  const setExport = useCallback((patch: Partial<AppSettings['export']>) => {
    commit({ export: patch });
  }, [commit]);

  const setSeVolume = useCallback((volume: number) => {
    commit({ audio: { seVolume: volume } });
  }, [commit]);

  // 全局主音量（chart-preview 20 起、票 60 统一）：与 setSeVolume 同范式（段内浅合并 + 整份写盘）。
  // 入口 = 动态预览 / 工作台 / 导入详情试听条三处播放条（共读写同一份，跨重启记住）
  const setAudioVolume = useCallback((volume: number) => {
    commit({ audio: { volume } });
  }, [commit]);

  // 音符皮肤（issue 29）：与键音同范式——字段级写回、立即生效并持久化
  const setNoteSkin = useCallback((patch: Partial<AppSettings['visual']['noteSkin']>) => {
    commit(prev => ({ visual: { noteSkin: { ...prev.visual.noteSkin, ...patch } } }), { keys: ['visual'] });
  }, [commit]);

  // 背景皮肤（issue 29 Q4 + 修订）：字段级 patch（enabled/opacity/fit/scope）写回，段内合并保留其余字段
  const setBackgroundSkin = useCallback((patch: { enabled?: boolean; opacity?: number; fit?: 'cover' | 'contain'; scope?: 'outsideTrack' | 'fullCanvas' }) => {
    commit(prev => {
      const prevBg = prev.visual.backgroundSkin ?? { enabled: false, opacity: DEFAULT_BACKGROUND_OPACITY, fit: DEFAULT_BACKGROUND_FIT, scope: DEFAULT_BACKGROUND_SCOPE };
      const bg = {
        enabled: prevBg.enabled,
        opacity: prevBg.opacity,
        fit: prevBg.fit,
        scope: prevBg.scope,
        ...patch,
      };
      return { visual: { backgroundSkin: bg } };
    }, { keys: ['visual'] });
  }, [commit]);

  // 曲线工具配置（issue 114）：与皮肤/键音同范式——字段级写回、立即生效并持久化。
  // 引用必须稳定：UIProvider 的 setCurveConfig 依赖它做写透（deps 变化会让工具栏每次渲染换新回调）。
  const setCurveConfig = useCallback((config: CurveConfig) => {
    commit({ curve: config });
  }, [commit]);

  // 节拍吸附档位（票 181）：与曲线配置同范式；引用稳定理由同上（UIProvider 直接透传）
  const setBeatSnap = useCallback((beatSnap: number) => {
    commit({ beatSnap });
  }, [commit]);

  // 镜像工具模式（issue 270）：胶囊选择 / Q / K 的写入口；执行键不写
  const setMirrorMode = useCallback((mirrorMode: AppSettings['mirrorMode']) => {
    commit({ mirrorMode });
  }, [commit]);

  // 节拍吸附常用循环列表（issue 216）：写回 settings.beatSnapCycleList 并持久化
  const setBeatSnapCycleList = useCallback((list: number[]) => {
    commit({ beatSnapCycleList: list });
  }, [commit]);

  const setSeekStepSeconds = useCallback((patch: { back?: number; forward?: number }) => {
    commit({
      ...(patch.back !== undefined ? { seekStepBackSeconds: patch.back } : {}),
      ...(patch.forward !== undefined ? { seekStepForwardSeconds: patch.forward } : {}),
    });
  }, [commit]);

  // 片段粘贴模式（issue 186）：与节拍吸附同范式——引用稳定（UIProvider 直接透传）
  const setPatternPasteWithBpm = useCallback((withBpm: boolean) => {
    commit({ patternPaste: { withBpm } });
  }, [commit]);

  // 片段库排序（issue 192）：写回 settings.patternLibrary.sort 并持久化
  const setPatternLibrarySort = useCallback((sort: AppSettings['patternLibrary']['sort']) => {
    commit({ patternLibrary: { sort } });
  }, [commit]);

  const setPlaybar = useCallback((patch: Partial<AppSettings['playbar']>) => {
    commit({ playbar: patch });
  }, [commit]);

  // 启动台排序（issue 19 #4）：与皮肤/键音同范式——字段级写回、立即生效并持久化
  const setProjectSort = useCallback((sort: AppSettings['projects']['sort']) => {
    commit({ projects: { sort } });
  }, [commit]);

  // 同步导入谱面代码（票 28）：字段级写回 settings.projects.importWithChart 并持久化
  const setImportWithChart = useCallback((importWithChart: boolean) => {
    commit({ projects: { importWithChart } });
  }, [commit]);

  // 官方选曲面板排序（票 31 验收回修）：键 + 方向一起写回 settings.projects.songSort 并持久化
  const setSongSort = useCallback((songSort: AppSettings['projects']['songSort']) => {
    commit({ projects: { songSort } });
  }, [commit]);

  // 工程详情页左栏宽度（issue 23 #2）：只改 layout.projectList，不动工作台抽屉
  const setProjectListWidth = useCallback((width: number) => {
    commit(prev => ({
      layout: { ...prev.layout, projectList: { width: clampProjectListWidth(width) } },
    }), { keys: ['layout'] });
  }, [commit]);

  // 整体替换（配置导入）不走字段级归一化；落盘仍在 updater 外，与改前逐字同序。
  const setAllSettings = useCallback((next: AppSettings) => {
    setActiveUiLanguage(next.uiLanguage);
    syncAssetCachePolicy(next.cachePolicy);
    replaceSettings(next);
    setSettings(next);
    noteSettingsChange(Object.keys(next));
  }, []);

  // 社区素材缓存回收策略（票 18）：与上面同范式；写完顺手推给主进程（改了就生效）
  const setCachePolicy = useCallback((patch: Partial<AppSettings['cachePolicy']>) => {
    commit({ cachePolicy: patch }, { onCommit: next => syncAssetCachePolicy(next.cachePolicy) });
  }, [commit]);

  const setCodeEditor = useCallback((patch: Partial<AppSettings['codeEditor']>) => {
    commit({ codeEditor: patch });
  }, [commit]);

  // 兼容旧 API 形态（保留 default shortcut config 作为回退）
  void getDefaultConfig;

  const value = useMemo<ConfigContextValue>(() => ({
    settings,
    setShortcutConfig,
    setKeySetId,
    setTheme,
    setUiLanguage,
    setUiTypeScale,
    setUiFontStack,
    setAutoCheck,
    setPatternDrawer,
    setCurveCapsuleOpen,
    setDisplay,
    setPreview,
    setExport,
    setSeVolume,
    setAudioVolume,
    setNoteSkin,
    setBackgroundSkin,
    setCurveConfig,
    setBeatSnap,
    setBeatSnapCycleList,
    setMirrorMode,
    setSeekStepSeconds,
    setPatternPasteWithBpm,
    setPatternLibrarySort,
    setPlaybar,
    setProjectSort,
    setImportWithChart,
    setSongSort,
    setProjectListWidth,
    setAllSettings,
    setCachePolicy,
    setCodeEditor,
  }), [
    settings,
    setShortcutConfig,
    setKeySetId,
    setTheme,
    setUiLanguage,
    setUiTypeScale,
    setUiFontStack,
    setAutoCheck,
    setPatternDrawer,
    setCurveCapsuleOpen,
    setDisplay,
    setPreview,
    setExport,
    setSeVolume,
    setAudioVolume,
    setNoteSkin,
    setBackgroundSkin,
    setCurveConfig,
    setBeatSnap,
    setBeatSnapCycleList,
    setMirrorMode,
    setSeekStepSeconds,
    setPatternPasteWithBpm,
    setPatternLibrarySort,
    setPlaybar,
    setProjectSort,
    setImportWithChart,
    setSongSort,
    setProjectListWidth,
    setAllSettings,
    setCachePolicy,
    setCodeEditor,
  ]);
  return <ConfigContext.Provider value={value}>{children}</ConfigContext.Provider>;
}

export function useConfig(): ConfigContextValue {
  const ctx = useContext(ConfigContext);
  if (!ctx) throw new Error('useConfig must be used within ConfigProvider');
  return ctx;
}
