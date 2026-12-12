// 统一 versioned settings JSON（ADR-0003 §6 / ADR-0004 §7）：
// 合并「快捷键 + 主题 + 布局 + 音频键音」为一份带 schemaVersion 的设置对象。
// 单一 localStorage 键 aao.settings.v1，冲突/schema 损坏时回退默认再按字段合并。
//
// 迁移策略：
// - 旧 aao.shortcuts.v1 仍可读（一次性回填到新 settings.shortcuts），不再写入。
// - 旧版 schema（仅有 {schemaVersion, audio.keySet}）已包含 audio 段，load 时按字段合并。
import { FUNCTIONS, getDefaultConfig, loadConfig, type ShortcutConfig, type ShortcutMasks } from './ShortcutConfig';
import { normalizeProjectSortKey, type ProjectSortKey } from '../project/projectSort';
import { normalizeSongSort, SONG_SORT_DEFAULT, type SongSort } from '../community/bestdori/songs';
import { DEFAULT_ACTIVE_KEY_SOUND_SET_ID, isKnownKeySoundSetId } from '../audio/KeySound';
import { NOTE_SKIN_DEFAULT_SELECTION } from '../rendering/skin/gen/noteSkinRegistry.gen';
import { SIM_DEFAULT_PACK_IDS, normalizeSimAssetPackId } from '../preview/video/sim/simAssetPacks';
import { GRID_STYLE_PRESETS, type GridStylePreset } from '../rendering/gridStyle';
import { DEFAULT_CURVE_CONFIG, normalizeCurveConfig, type CurveConfig } from '../chart/editing/CurveTool';
import { DEFAULT_BEAT_SNAP, normalizeBeatSnap, DEFAULT_BEAT_SNAP_CYCLE_LIST, normalizeBeatSnapCycleList } from '../chart/editing/BeatSnap';
import { DEFAULT_PATTERN_SORT, normalizePatternSort, type PatternSortPreference } from '../patterns/library';
import { detectOsLanguageTag, resolveUiLanguage, type UiLanguage } from '../i18n/resolveUiLanguage';
import { type TimePrecision } from '../chart/geometry/TimeFormat';
import {
  MINIMAP_SCALE_DEFAULT,
  normalizeMinimapScale,
} from '../chart/minimap/minimapMapping';

export type { TimePrecision } from '../chart/geometry/TimeFormat';
export const TIME_PRECISIONS: readonly TimePrecision[] = ['standard', 'centisecond', 'millisecond'] as const;

export type PinchMode = 'smooth' | 'triangle';
export const PINCH_MODES: readonly PinchMode[] = ['smooth', 'triangle'] as const;

/** 背景皮肤默认不透明度（issue 29 修订 2026-08-27）：55% ≈ 首版"满图 + 固定 0.45 暗色遮罩"的最终亮度，观感连续 */
export const DEFAULT_BACKGROUND_OPACITY = 0.55;
/** 背景填充方式缺省：cover 铺满裁剪 */
export const DEFAULT_BACKGROUND_FIT = 'cover' as const;
/** 背景显示范围缺省：仅轨道外显示（用户 grill 定案 2026-08-27：不覆盖轨道本身，不影响作谱） */
export const DEFAULT_BACKGROUND_SCOPE = 'outsideTrack' as const;

export type BackgroundFit = typeof DEFAULT_BACKGROUND_FIT | 'contain';
export type BackgroundScope = typeof DEFAULT_BACKGROUND_SCOPE | 'fullCanvas';

/** chrome 无衬线预设（issue 124）：每档是回退链，不随界面语言自动切 */
export type UiFontStackId = 'geist' | 'yahei' | 'noto';

const UI_TYPE_SCALE_MIN = 0.7;
const UI_TYPE_SCALE_MAX = 1.5;
const UI_FONT_STACK_IDS: readonly UiFontStackId[] = ['geist', 'yahei', 'noto'];

export function normalizeUiTypeScale(raw: unknown, fallback = 1): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  const snapped = Math.round(raw * 10) / 10;
  return Math.min(UI_TYPE_SCALE_MAX, Math.max(UI_TYPE_SCALE_MIN, snapped));
}

export function normalizeUiFontStack(raw: unknown, fallback: UiFontStackId = 'geist'): UiFontStackId {
  return (UI_FONT_STACK_IDS as readonly string[]).includes(raw as string) ? (raw as UiFontStackId) : fallback;
}

/**
 * 「屏蔽前的键位」归一化（issue 178）：只认注册表里存在的功能 id，值须为非空字符串并小写化；
 * 未知 id / 空串 / 非字符串一律丢弃——这份记录只服务"重新启用"，脏值宁可没有。
 */
export function normalizeShortcutMasks(raw: unknown): ShortcutMasks {
  const out: ShortcutMasks = {};
  const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  for (const f of FUNCTIONS) {
    const v = src[f.id];
    if (typeof v === 'string' && v.trim() !== '') out[f.id] = v.trim().toLowerCase();
  }
  return out;
}

export type CodeEditorFontSize = 'sm' | 'md' | 'lg';
export const CODE_EDITOR_FONT_SIZES: readonly CodeEditorFontSize[] = ['sm', 'md', 'lg'] as const;
export type CodeEditorInlineDiagnostics = 'off' | 'mark' | 'markHover';
export const CODE_EDITOR_INLINE_DIAGNOSTICS: readonly CodeEditorInlineDiagnostics[] = [
  'off',
  'mark',
  'markHover',
] as const;

export interface CodeEditorSettings {
  wordWrap: boolean;
  lineNumbers: boolean;
  fontSize: CodeEditorFontSize;
  syntaxHighlight: boolean;
  inlineDiagnostics: CodeEditorInlineDiagnostics;
}

export const DEFAULT_CODE_EDITOR_SETTINGS: CodeEditorSettings = {
  wordWrap: true,
  lineNumbers: false,
  fontSize: 'md',
  syntaxHighlight: true,
  inlineDiagnostics: 'markHover',
};

export function normalizeCodeEditorSettings(
  raw: unknown,
  fallback: CodeEditorSettings = DEFAULT_CODE_EDITOR_SETTINGS,
): CodeEditorSettings {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    wordWrap: typeof obj.wordWrap === 'boolean' ? obj.wordWrap : fallback.wordWrap,
    lineNumbers: typeof obj.lineNumbers === 'boolean' ? obj.lineNumbers : fallback.lineNumbers,
    fontSize: (CODE_EDITOR_FONT_SIZES as readonly unknown[]).includes(obj.fontSize)
      ? (obj.fontSize as CodeEditorFontSize)
      : fallback.fontSize,
    syntaxHighlight: typeof obj.syntaxHighlight === 'boolean'
      ? obj.syntaxHighlight
      : fallback.syntaxHighlight,
    inlineDiagnostics: (CODE_EDITOR_INLINE_DIAGNOSTICS as readonly unknown[]).includes(obj.inlineDiagnostics)
      ? (obj.inlineDiagnostics as CodeEditorInlineDiagnostics)
      : fallback.inlineDiagnostics,
  };
}

export interface AppSettings {
  schemaVersion: 1;
  theme: 'light' | 'dark' | 'system';
  /** 界面语言（issue 128）。additive，不 bump schemaVersion；不进谱面工程 */
  uiLanguage: UiLanguage;
  /** chrome 字号相对出厂 `--text-*` 的比例（issue 124）：0.7..1.5 步长 0.1，默认 1。additive，不 bump schemaVersion */
  uiTypeScale: number;
  /** chrome 无衬线字体档（issue 124）。additive，不 bump schemaVersion */
  uiFontStack: UiFontStackId;
  /** 启动时自动检查更新（ADR-0021）。additive，不 bump schemaVersion；默认开 */
  autoCheck: boolean;
  layout: {
    /**
     * 工作台片段库抽屉（issue 180 Q14 / 票 183）：开合态与宽度跨会话，默认收起。
     * 旧版工作台左右面板（`leftPanel` / `rightPanel`）随换壳删除，读盘时丢弃。
     */
    patternDrawer: { open: boolean; width: number };
    /**
     * 工程详情页左栏（工程列表）宽度，issue 23 #2。additive，不 bump schemaVersion。
     * 与工作台抽屉是**两套独立的分栏**：夹取为绝对区间（见 PROJECT_LIST_WIDTH）。
     */
    projectList: { width: number };
    /**
     * 曲线选项胶囊的展开态（issue 242）：曲线工具频繁对照调整，展开后不该被点击画布打断，
     * 故与临时弹层分道——只有点胶囊顶栏才切换，偏好在切走工具 / 重启后仍沿用。
     * additive，不 bump schemaVersion；出厂默认折叠，缺字段 / 脏值回落 false。
     */
    curveCapsuleOpen: boolean;
  };
  shortcuts: ShortcutConfig;
  /**
   * 屏蔽前的键位（issue 178，用户 2026-10-28 定案 Q1=A）：`FunctionId → 屏蔽瞬间的绑定串`。
   * `shortcuts` 里置 `null` 的表达力不够——自定义键位会被就地覆盖，重新启用只能回落出厂默认；
   * 这份附属记录让"屏蔽 = 暂停"成立。additive，不 bump schemaVersion；缺段 = 没有历史（旧存档）。
   * **不参与**绑定索引与冲突检测（屏蔽期间该键仍算空闲，Q3 定案）。
   */
  shortcutLast: ShortcutMasks;
  audio: {
    keySet: string;
    /** 节奏图示 SE 音量（键音独立音量，0..1，0=静音），issue 39 #7 */
    seVolume: number;
    /**
     * 播放器主音量（BGM + 键音的统一前置增益，0..1；chart-preview 20）。
     * 票 60 起为**全局主音量**：动态预览 / 工作台 / 导入详情试听条三处播放条共读写它（存盘、跨重启记住），
     * 视频导出按它取"与播放一致"的音量；`seVolume` 是另一根独立滑杆。默认 1（Q9 定案，未改）。
     */
    volume: number;
  };
  /** 画布显示 / 播放参数（issue 39 功能设置组）。数值均以比例存储：100% = 1。 */
  display: {
    /** 节奏图示大小（音符占轨道比例），0.1..2.0，issue 39 #1 */
    noteSize: number;
    /** 长压线不透明度，0.1..1.0，issue 39 #2 */
    slideOpacity: number;
    /** 同时点击线开关（同节拍音符连接线），issue 39 #3 */
    simultaneousClickLines: boolean;
    /** 色觉辅助开关（tap 实/虚拍款式），issue 39 #4：非半拍整数倍位置的单键渲染为虚拍款（判定见 rendering/render.ts isHalfBeatAligned） */
    colorAssist: boolean;
    /** 纵向比例（每小节纵向高度），0.5..2.0，与画布整体缩放正交，issue 39 #5 */
    verticalRatio: number;
    /** 图像品质（三档），issue 39 #6 */
    imageQuality: 'smooth' | 'standard' | 'hd';
    /** 轨道颜色主题（issue 53 第二轮）：网格线层级配色；类型与白名单单一来源 rendering/gridStyle.ts */
    gridStyle: GridStylePreset;
    /** 线形分层开关（issue 53 第二轮 Q3=A）：默认关（全实线，仅颜色分层） */
    lineShapeTiers: boolean;
    /** 轨道线透明度（issue 53 第三轮补）：网格线（节拍线+子节拍线）整体不透明度系数，0.1..1 */
    gridOpacity: number;
    /** 谱面文字大小系数（issue 51 第二轮 Q1=A）：0.5..3，默认 1（基准 14px/11px 已上调） */
    labelScale: number;
    /** 时间显示精度（issue 200）：'standard' (0.1s) | 'millisecond' (0.001s)，默认 standard */
    timePrecision: TimePrecision;
    /** 滚轮反转（issue 200）：是否反转时间轴纵向滚动方向，默认 false */
    invertWheel: boolean;
    /** 滑条拖拽变形风格（issue 204）：'smooth' (圆滑曲线) | 'triangle' (三角拉弓)，默认 smooth */
    pinchMode: PinchMode;
    /** 拖动滑条可见结点（含端点）时，是否跳过缓动/模板重烘焙并直接仿射拉伸既有曲线，默认 false */
    stretchCurveOnNodeDrag: boolean;
    /** 判定线向上偏移比例（issue 218）：0..0.4 画布高，默认 0 = 贴底原样 */
    judgeLineOffsetRatio: number;
    /** 谱面画布小地图开关（issue 299）：默认开；关闭后卸载 */
    minimap: boolean;
    /** 小地图比例（倍率，issue 299）：0.25..4.0，默认 1 */
    minimapScale: number;
  };
  /** 素材域（issue 29 音符皮肤）：六条目 → 皮肤包 id。包合法性由 renderer/noteSkin.ts 归一化（缺省/非法回退默认包） */
  visual: {
    noteSkin: Partial<NoteSkinSelectionRaw>;
    /** 谱面背景皮肤（issue 29 Q4 最小模型，2026-08-27 定案；同日用户实机反馈修订加 opacity）。图片本体不在设置对象
     *  （浏览器 IndexedDB / Electron 数据根文件），此处仅存引用状态；enabled=true 但图不存在时按无背景渲染（静默降级），
     *  additive 不 bump schemaVersion。opacity 0..1：图片不透明度，越低画布原始黑底占比越多，默认 DEFAULT_BACKGROUND_OPACITY */
    backgroundSkin?: {
      enabled: boolean;
      opacity?: number;
      fit?: BackgroundFit;
      scope?: BackgroundScope;
    };
  };
  /**
   * 曲线工具配置（issue 114 定案：全局一份、跨会话沿用上次值，**不随谱面工程走**——
   * 它是"我的习惯"而非谱面属性）。additive 字段，不 bump schemaVersion；
   * 缺段/脏值经 `normalizeCurveConfig` 归一化回落。
   */
  curve: CurveConfig;
  /**
   * 节拍吸附档位 1/N 的 N（issue 180 Q6 / 票 181）：与 `curve` 同属"我的习惯"——全局一份、跨会话沿用。
   * 1–192 整数，缺字段 / 脏值经 `normalizeBeatSnap` 回落 4。additive 字段，不 bump schemaVersion。
   */
  beatSnap: number;
  /**
   * 节拍吸附常用循环列表（issue 216）：与 beatSnap 同属偏好设置。
   * 1–192 升序去重整数数组，缺字段 / 脏值回落 [4, 8, 12, 16]。additive 字段，不 bump schemaVersion。
   */
  beatSnapCycleList: number[];
  /**
   * 镜像工具模式（issue 270 / ADR-0026）：`horizontal` = 左右翻转（默认），`vertical` = 上下翻转
   * （时间轴镜像）。与只读预览的「镜向」（`preview.mirror`）不是同一字段、不是同一概念。
   * additive，不 bump schemaVersion；缺字段 / 脏值归一化为 `horizontal`。
   */
  mirrorMode: 'horizontal' | 'vertical';
  /**
   * 键盘 seek 后退 / 前进步长（issue 251）：一次按键推进的播放时钟秒数。
   * 两套独立、出厂都是 1、范围 0.1–10（0.1 一档）。additive，不 bump schemaVersion；
   * 与 `settings.shortcuts` 解耦——快捷键页「恢复默认」只重置键位，不清步长。
   * **不**写入 `playbar`（那是工作台标记点按钮 chrome）。
   */
  seekStepBackSeconds: number;
  seekStepForwardSeconds: number;
  /**
   * 片段粘贴模式（issue 186 / ADR-0023 §2）：`withBpm` = 含 BPM（默认）还是不含 BPM。
   * 只是**偏好**（"我上次怎么贴的"），与 `beatSnap` 同属"我的习惯"；**片段数据本身不进设置对象**
   * （ADR-0023 §3 只约束后者）。additive 字段，不 bump schemaVersion；缺字段 / 脏值回落 true。
   */
  patternPaste: { withBpm: boolean };
  /**
   * 片段库偏好（issue 192）：抽屉内片段排序方式（键与方向）。
   * 与 `patternPaste` 同属"我的习惯"；additive 字段，不 bump schemaVersion；
   * 缺字段 / 未知 key / 非法 direction 回落默认（createdAt desc）。
   */
  patternLibrary: { sort: PatternSortPreference };
  /**
   * 工作台播放条（issue 180 Q25 / 票 182）：`markerButton` = 时间码旁的播放起点按钮显不显示，默认开。
   * 与 `display`（画布显示项）分段：显示面板「恢复默认」只重置画布那段。additive，不 bump schemaVersion。
   */
  playbar: { markerButton: boolean };
  /**
   * 工程管理页配置（启动台排序 issue 19 #4；同步导入谱面代码 issue 28
   * ；官方选曲面板排序 票 31）。
   * additive 字段，不 bump schemaVersion。
   */
  projects: {
    sort: ProjectSortKey;
    /** 同步导入谱面代码（票 28 定案 2026-10-12：跨官方/社区共用，默认 true） */
    importWithChart: boolean;
    /** 官方选曲面板的列表排序（票 31 验收回修 2026-10-13：要跨会话记住，默认发布时间降序） */
    songSort: SongSort;
  };
  /**
   * 预览标注（chart-preview 08 定案 2026-09-30）：预览页的「看谱方式」，跨会话记住。
   * 与 `display`（画布通性设置）刻意分开：这几项只有预览面板画，编辑器画布没有对应装饰，
   * 所以不走 `display`，也不进 ADR-0016 §2 的「预览显示档」（那是叠加在 display 之上的一层）。
   * additive 字段，不 bump schemaVersion。
   */
  preview: PreviewSettings;
  /**
   * 导出图文版的「头带」开关 + 「信息区」字段开关（chart-preview 14 定案 2026-10-06，
   * 2026-10-06 验收后追加 `enabled`）：跨会话记住。
   * 与 `preview`（看谱习惯）同样刻意分开：那是"自己怎么看"，这是"导出物里写什么"。
   * additive 字段，不 bump schemaVersion。
   */
  export: ExportFieldSettings;
  /**
   * 社区素材缓存的**回收策略**（票 18，用户 2026-10-10 拍板：可配「闲置天数 + 总量上限」，默认 30 天 / 1GB）。
   * 只管**回收**；鲜度（json / text 24h 后台刷新）与「手动清除」不在这里。
   * additive 字段，不 bump schemaVersion。
   */
  cachePolicy: AssetCachePolicy;
  /** 谱面代码弹窗编辑器显示偏好（issue 296）：自动换行 / 行号 / 代码字号。additive，不 bump schemaVersion */
  codeEditor: CodeEditorSettings;
}

/** 社区素材缓存的回收策略（票 18）。改了**立即生效**（下一次清扫就按新值算），不用重启。 */
export interface AssetCachePolicy {
  /** 多少天没用就清（1..365） */
  maxIdleDays: number;
  /** 占用上限（MB，64..65536） */
  maxMegabytes: number;
}

export const CACHE_POLICY_RANGE = {
  idleDays: { min: 1, max: 365 },
  megabytes: { min: 64, max: 65536 },
} as const;

/** 默认值 = 票 14 定案的那两个常数（30 天 / 1GB） */
export const DEFAULT_CACHE_POLICY: AssetCachePolicy = {
  maxIdleDays: 30,
  maxMegabytes: 1024,
};

/** 策略归一化：缺段 / 非有限值 / 越界一律落到区间内（界面输入与导入共用同一把尺） */
export function normalizeCachePolicy(
  raw: unknown,
  fallback: AssetCachePolicy = DEFAULT_CACHE_POLICY,
): AssetCachePolicy {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const clamp = (value: unknown, { min, max }: { min: number; max: number }, dft: number) =>
    typeof value === 'number' && Number.isFinite(value)
      ? Math.min(max, Math.max(min, Math.round(value)))
      : dft;
  return {
    maxIdleDays: clamp(obj.maxIdleDays, CACHE_POLICY_RANGE.idleDays, fallback.maxIdleDays),
    maxMegabytes: clamp(obj.maxMegabytes, CACHE_POLICY_RANGE.megabytes, fallback.maxMegabytes),
  };
}

/**
 * 导出头带 + 信息区字段（chart-preview 14，字段候选 2026-10-06 用户拍板；`enabled` 2026-10-06 追加；
 * `charter` 2026-11-15 票 79 追加）：导出图**要不要带头带**（封面区 + 信息区），以及信息区显示哪些项。
 * 八项里「谱师」是票 79 补上的第 8 枚 chip（默认关），值来自谱面的「谱师署名」。
 */
export interface ExportFieldSettings {
  /**
   * **头带总开关**（默认开）：关 = 导出图**只画面板区**（没有封面、没有标题 / chips）。
   * 与下面 7 个"信息区写哪些项"的开关是两件事 —— 关了它是"图纸"而不是"空信息的头带"。
   */
  enabled: boolean;
  /** 工程名（副行；与标题重复时自动去重不显示） */
  projectName: boolean;
  /** 谱面标题（大字标题；未填回落工程名） */
  chartTitle: boolean;
  /** 难度 + 等级（如「EXP 32」；level 为空只写难度缩写） */
  difficulty: boolean;
  /** 谱面时长 */
  duration: boolean;
  /** 音符数（口径走 `countChartNotes`） */
  noteCount: boolean;
  /** BPM（多条取绝对值 min–max；单条只写一个值） */
  bpm: boolean;
  /** 导出时间（本地时区，写到分钟） */
  exportedAt: boolean;
  /**
   * **谱师**（票 79）：信息区 chips 行末位的一枚 chip，值来自谱面的「谱师署名」。
   * 默认关 —— 不改动老用户既有的出图版式；开关开但值为空 ⇒ 不画。
   */
  charter: boolean;
  /**
   * **视频开场**（chart-preview 30 / 79 / 93）：动态预览导出物最前面那段的总开关 + 7 项信息项开关
   * + 入场人潮音效开关（`sfx`）。
   * 与上面 8 个「信息区字段」**互不跟随**（那是长图头带的谱面信息，这是歌曲信息）。
   */
  opening: OpeningSettings;
  /**
   * **结尾画面**（chart-preview 52）：谱面播完之后那段（中央章 → 黑幕转场 → 结算）。
   * 与开场同样是视频导出专属、**只在导出里演**（实时预览不加后置段）。
   */
  ending: EndingSettings;
}

/**
 * 视频开场设置（chart-preview 30 / 79 / 93）：`enabled` 关掉 = 回到"第 0 帧即前导负秒、总长 = 前导 + 谱面时长 + 末击尾段"；
 * 7 项信息项 = 难度 / 歌曲标题 / 乐队 / 作词 / 作曲 / 编曲 / 谱师，每枚开关 gate 自己那一行；
 * `sfx` = 入场人潮音效（票 93，默认开），与那 7 项**互不跟随**。
 */
export interface OpeningSettings {
  enabled: boolean;
  items: Record<OpeningItemId, boolean>;
  /**
   * **入场人潮音效**（票 93，默认开）：开 = 开场段第 0 秒起播 `SE_RHYTHM_GAYA`（现状）；
   * 关 = 该段只演画面、不播人潮。段总开关关掉时置灰不可改、值保留。
   * 注意它是 `items` 的**兄弟字段** —— 那 7 项是绘制信息项，不是声音开关。
   */
  sfx: boolean;
}

/**
 * 结尾画面设置（chart-preview 52 / 93）：`enabled` 关掉 = 回到"末击尾段播完切末帧、总长 = 开场 + 前导 + 谱面 + 尾段"；
 * `stamp` = 中央章形态三档（Auto 永远 PERFECT，故默认 ALL PERFECT；不是按漏判算的）；
 * `sfx` = 结尾音效（票 93，默认开），一个总开关同管人声 + 伴奏两层。
 */
export interface EndingSettings {
  enabled: boolean;
  stamp: EndingStamp;
  /**
   * **结尾音效**（票 93，默认开）：一个总开关同管两层 —— 固定人声 + 按 `stamp` 选的伴奏；
   * 关 = 该段只演画面。段总开关关掉时置灰不可改、值保留。
   */
  sfx: boolean;
}

/** 中央章形态（`clear` = 普通 Clear，无章） */
export type EndingStamp = 'ap' | 'fc' | 'clear';

/** 中央章候选全列（归一化与「结算形态」下拉共用同一份） */
export const ENDING_STAMP_IDS: readonly EndingStamp[] = ['ap', 'fc', 'clear'];

/** 结尾画面默认档（用户 2026-10-26 拍板）：**开**、ALL PERFECT；结尾音效默认开（票 93） */
export const DEFAULT_ENDING: EndingSettings = { enabled: true, stamp: 'ap', sfx: true };

/** 开场信息项的候选全列（声明式：未来加项 = 加一个 id + 默认值 + 文案 + 一处绘制） */
export const OPENING_ITEM_IDS = [
  'difficulty', 'title', 'artist',
  // 票 79：曲目署名的 4 行（工程级 3 项 + 谱面级谱师），逐项 gate 绘制层
  'lyricist', 'composer', 'arranger', 'charter',
] as const;

/** 开场信息项 id */
export type OpeningItemId = (typeof OPENING_ITEM_IDS)[number];

/** 开场信息项默认值（**全开**；票 79 新增 4 项同样默认开、缺字段回落 true） */
export const DEFAULT_OPENING_ITEMS: Record<OpeningItemId, boolean> = {
  difficulty: true,
  title: true,
  artist: true,
  lyricist: true,
  composer: true,
  arranger: true,
  charter: true,
};

/** 导出信息字段的候选全列（归一化与「导出信息」UI 组共用同一份，免得两处各列一遍） */
export const EXPORT_FIELD_KEYS: readonly Exclude<
  keyof ExportFieldSettings,
  'enabled' | 'opening' | 'ending'
>[] = [
  'projectName', 'chartTitle', 'difficulty', 'duration', 'noteCount', 'bpm', 'exportedAt', 'charter',
];

/**
 * 导出默认档（chart-preview 14，用户 2026-10-06 拍板）：**带头带**（`enabled`），
 * 信息区写 **谱面标题 + 难度等级 + BPM**，其余关（工程名 / 时长 / 音符数 / 导出时间）。
 * 票 79 新增的「谱师」默认**关**（不改动老用户既有的出图版式）。
 */
export const DEFAULT_EXPORT_FIELDS: ExportFieldSettings = {
  enabled: true,
  projectName: false,
  chartTitle: true,
  difficulty: true,
  duration: false,
  noteCount: false,
  bpm: true,
  exportedAt: false,
  charter: false,
  // 视频开场默认全开（票 93 起含人潮音效）；**缺字段回落 true**（老用户不得被静默关掉，定案 5）
  opening: { enabled: true, items: { ...DEFAULT_OPENING_ITEMS }, sfx: true },
  // 结尾画面默认开 + ALL PERFECT（票 52 Q8）；票 93 起含结尾音效
  ending: { ...DEFAULT_ENDING },
};

/** 预览标注设置（= `settings.preview`；预览面板的叠加项由它推出） */
export interface PreviewSettings {
  /** BPM 标记：沟槽常显的 BPM 数值 / 同位组摘要 */
  bpmMarks: boolean;
  /** Time 标记：沟槽时间刻度的间隔；`'off'` = 不画 */
  timeMarks: PreviewTimeMarkInterval;
  /** Beat 标记：横网格画到第几级细分（约分分母 ≤ N）；`'off'` = 不画横网格 */
  beatMarks: PreviewBeatMarkDivision;
  /** Combo 标记：每 50 combo 在右沟槽写一个数字（照 Bestdori `chartCombo`） */
  comboMarks: boolean;
  /** 镜向：整条轨道水平镜像（车道左右互换 + 方向箭头翻转，照 Bestdori `styleMirror`） */
  mirror: boolean;
  /**
   * **PERFECT 显示状态**（chart-preview 51，2026-10-27）：combo 是否走 AP 态
   * （白芯 + 竖向渐变描边 + 呼吸光晕）。默认**开** —— Auto 恒 PERFECT，实机这时就是变色态；
   * 关掉 = 游戏常态的纯白数字。实时预览与导出视频读同一个值。
   */
  apCombo: boolean;
  /**
   * **AUTO 模式**（chart-preview 71；2026-11-08 验收改默认**关**）。
   * 开 = 打歌判定字切官方 `judge_auto` + 显示用户自备 `AUTO LIVE` 胶囊；
   * 关 = 判定字回 `judge_perfect`、不显示胶囊。
   * **不影响 `apCombo`**（PERFECT 显示状态各自独立）、也不改结算画面与分数口径。
   * 实时预览与导出视频读同一个值。
   */
  autoMode: boolean;
  /**
   * **分数条与生命条显示**（票 72；2026-11-09 验收定案）：一枚总开关管分数框 / 生命 / 暂停钮 /
   * `AUTO LIVE` 整层。默认开；关掉只收顶栏，场地与音符照常。标签直接写清组件名、试一下即懂，
   * 不挂 `?` 说明，界面不露「HUD」行话。
   */
  showGameUi: boolean;
  /**
   * 仿真场音符速度档（chart-preview 05；照 Bestdori `simNoteSpeed`）：
   * 只作用于动态预览，决定接近模型的 T = 游戏分段映射（票 48）：n ≤ 11 → (12 − n)/2、
   * n > 11 → (16 − n)/10 秒（口径来源 = sonolus-bandori-engine `note.duration`）。
   * 白名单与步长见 `SIM_NOTE_SPEED_RANGE`。
   */
  noteSpeed: number;
  /**
   * 仿真场**表演背景**包 ID（chart-preview 41 · ADR-0018 §3：应用级，"我的默认口味"；
   * 新建工程默认沿用上次选的包）。取值 = 包清单里的包 ID —— 取件侧 `skin*` / 主题包，
   * 或**应用自带**的 `aao-stage`（票 84 · ADR-0018 §7，出厂默认）；`bgPackId` 非法 / 不在
   * 清单里 → 归一化回落默认包（见 `normalizeSimAssetPackId`），**已存的合法值不迁移**。
   */
  bgPackId: string;
  /**
   * 仿真场**场地皮肤包**（轨道）ID（chart-preview 41 · ADR-0018 §3：应用级，
   * 等同音符速度 / 镜向，是"我看着舒服"）。口径同 `bgPackId`。
   */
  fieldPackId: string;
  /**
   * 表演背景**亮度**（chart-preview 43 · ADR-0018 §5）：`1` = 原图，只向下压暗
   * （绘制层叠 `alpha = 1 − 亮度` 的黑罩，数学上等价于 RGB × 亮度），**只压背景层**，
   * 不动场地图 / 判定线 / 音符。白名单与步长见 `BG_BRIGHTNESS_RANGE`。
   *
   * 归属 = 应用级（ADR-0018 §3"观看偏好"）；实时预览 + 视频导出 + 开场③段共用同一份
   * `SimScene.bgBrightness` ⇒ 三处画面一致。
   */
  bgBrightness: number;
}

/**
 * 音符速度档白名单（chart-preview 05；**范围 2026-10-08 票 24 定案**）：`1..12` 步长 `0.1`，
 * 默认 **9.5**（用户 2026-10-07 定案："比较适合预览谱面的速度"）。
 *
 * 上界 **12 = 现代 BanG Dream 自己的档位上限**（Bestdori 模拟器封在 11，因为它用的
 * `(12 − n)/2` 在 12 处退化成 0）。映射本体在 `simGeometry.approachSeconds`：票 24 当时只接了
 * 第一支 + 0.1s 地板，票 48（2026-10-18）换成游戏同款分段（第二支 `(16 − n)/10`，12 档 = 0.4s）
 * —— 定的都是同一条口径：**Bestdori 参照实现与游戏本身冲突时优先游戏**
 * （现代游戏是 1..12，1..11 是老版本）。
 */
export const SIM_NOTE_SPEED_RANGE = { min: 1, max: 12, step: 0.1, fallback: 9.5 } as const;

/**
 * 表演背景亮度档（票 43）：`0..1`，步长 `0.05`，**1 = 原图**。
 *
 * **只压暗、不提亮**（ADR-0018 §5：提亮会把画面洗白，刚需是"亮背景压暗以便看清音符"）——
 * 所以上界就是 1，不做 >1 的提亮区。默认 **0.7**（用户 2026-10-29 实测验收定档：
 * 压到 70% 既压住亮背景，又不把暗部吃掉）。
 */
export const BG_BRIGHTNESS_RANGE = { min: 0, max: 1, step: 0.05, fallback: 0.7 } as const;

/** 背景亮度归一化（读写同一个白名单；快照值对齐步长，写法照 `normalizeNoteSpeed`） */
export function normalizeBgBrightness(
  raw: unknown,
  fallback: number = BG_BRIGHTNESS_RANGE.fallback,
): number {
  const { min, max, step } = BG_BRIGHTNESS_RANGE;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  // 吸附走 `× (1/step)`：0.05 不能被二进制精确表示（与音符速度档同因）
  const inv = 1 / step;
  const snapped = Math.round(raw * inv) / inv;
  return Math.min(max, Math.max(min, snapped));
}

/** Time 标记间隔（秒）——照 Bestdori 的 `chartTime`：off / 1s / 2s / 5s / 10s（chart-preview 08） */
export type PreviewTimeMarkInterval = 'off' | 1 | 2 | 5 | 10;
/** Beat 标记细分档 —— off / 1/1 / 1/2 / 1/3 / 1/4 / 1/6 / 1/8 / 1/12 / 1/16 */
export type PreviewBeatMarkDivision = 'off' | 1 | 2 | 3 | 4 | 6 | 8 | 12 | 16;
/** 预览标注白名单（归一化与 UI 选项共用同一份，免得两处各列一遍） */
export const PREVIEW_TIME_MARK_INTERVALS: readonly PreviewTimeMarkInterval[] = ['off', 1, 2, 5, 10];
export const PREVIEW_BEAT_MARK_DIVISIONS: readonly PreviewBeatMarkDivision[] = [
  'off', 1, 2, 3, 4, 6, 8, 12, 16,
];
/**
 * 预览标注默认档（用户 2026-09-30 二轮定案）：BPM 标记开、时间标记 5 秒、节拍线 1/1、
 * Combo 标记关、不镜像。
 * 注意：**宽图导出不走这一份**（导出是固定精简档，见 `preview/static/exportPanels` 的 `EXPORT_MARKERS`）——
 * 用户改的是"自己看谱的习惯"，不该顺手改掉导出物的样子。
 */
export const DEFAULT_PREVIEW_SETTINGS: PreviewSettings = {
  bpmMarks: true,
  timeMarks: 5,
  beatMarks: 1,
  comboMarks: true,
  mirror: false,
  apCombo: true,
  // AUTO 模式默认关（2026-11-08 验收定案）；旧数据缺字段 / 脏值一律回落关
  autoMode: false,
  // 顶部状态栏总开关缺省全开（additive：旧数据缺字段不静默藏掉顶栏）
  showGameUi: true,
  noteSpeed: SIM_NOTE_SPEED_RANGE.fallback,
  // 表演背景默认应用自带包「AAO 舞台」（票 84 · ADR-0018 §7）、场地皮肤包默认 skin00；
  // 非法 ID 读盘时归一化回落各自默认，已存的合法值（含老设置的 skin00）不迁移
  bgPackId: SIM_DEFAULT_PACK_IDS.background,
  fieldPackId: SIM_DEFAULT_PACK_IDS.field,
  // 背景亮度默认 0.7（用户 2026-10-29 验收定档；1 = 原图）
  bgBrightness: BG_BRIGHTNESS_RANGE.fallback,
};

/** 键盘 seek 步长（issue 251）：缺 / 非数 / ≤0 → 1；量化到 0.1；钳在 0.1–10。 */
export const DEFAULT_SEEK_STEP_SECONDS = 1;
export const SEEK_STEP_MIN = 0.1;
export const SEEK_STEP_MAX = 10;

export function normalizeSeekStepSeconds(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return DEFAULT_SEEK_STEP_SECONDS;
  const snapped = Math.round(raw * 10) / 10;
  return Math.min(SEEK_STEP_MAX, Math.max(SEEK_STEP_MIN, snapped));
}

/** 镜像工具模式归一化（issue 270）：只认 'vertical'，缺字段 / 脏值一律回落 horizontal */
export function normalizeMirrorMode(raw: unknown): 'horizontal' | 'vertical' {
  return raw === 'vertical' ? 'vertical' : 'horizontal';
}

/** 音符速度档归一化（读写同一个白名单；快照值对齐步长） */
export function normalizeNoteSpeed(raw: unknown, fallback: number = SIM_NOTE_SPEED_RANGE.fallback): number {
  const { min, max, step } = SIM_NOTE_SPEED_RANGE;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  // 吸附走 `× (1/step)` 而不是 `÷ step`：0.1 不能被二进制精确表示，
  // `9.45 / 0.1` 算出 94.499… ⇒ 半档会被吸到**下**一档（步长 0.1 时逐位都可能错一格）。
  const inv = 1 / step;
  const snapped = Math.round(raw * inv) / inv;
  return Math.min(max, Math.max(min, snapped));
}

/** 音符皮肤六条目（与 renderer/noteSkin.ts 的 NoteSkinItemId 一致；此处独立声明避免 utils→renderer 运行时依赖） */
export interface NoteSkinSelectionRaw {
  tap: string;
  flick: string;
  skill: string;
  dirL: string;
  dirR: string;
  slide: string;
}

const STORAGE_KEY = 'aao.settings.v1';

/** 谱面时长上限（秒）：30 分钟，防误输入把画布撑爆（issue 28 第 2 轮 P6） */
export const MAX_DURATION_SECONDS = 1800;

/** 片段库抽屉宽度（票 183）：下限在这里夹，上限 32vw 交给 CSS `max-width`（随视口瞬时生效，issue 87 口径） */
export const PATTERN_DRAWER_WIDTH = { min: 220, default: 300 } as const;

export function clampPatternDrawerWidth(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return PATTERN_DRAWER_WIDTH.default;
  return Math.max(PATTERN_DRAWER_WIDTH.min, Math.round(value));
}

/**
 * 工程详情页左栏（工程列表）宽度的绝对区间，issue 23 #2。
 * 与工作台面板刻意不同口径：那边是可无限压缩的工具/属性面板（夹取随视口 20vw / 50vw），
 * 这边是导航列表、内容宽度固定，所以上下都封死，窄窗口也不该被压到不可用。
 */
export const PROJECT_LIST_WIDTH = { min: 220, max: 420, default: 300 } as const;

/** 详情页左栏宽度的归一化：非有限值 / 越界一律落到区间内（拖拽与导入共用同一把尺） */
export function clampProjectListWidth(value: unknown): number {
  const { min, max, default: dft } = PROJECT_LIST_WIDTH;
  if (typeof value !== 'number' || !Number.isFinite(value)) return dft;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function defaultSettings(osLanguage: string = detectOsLanguageTag()): AppSettings {
  return {
    schemaVersion: 1,
    theme: 'system',
    uiLanguage: resolveUiLanguage(undefined, osLanguage),
    uiTypeScale: 1,
    uiFontStack: 'geist',
    autoCheck: true,
    layout: {
      patternDrawer: { open: false, width: PATTERN_DRAWER_WIDTH.default },
      projectList: { width: PROJECT_LIST_WIDTH.default },
      curveCapsuleOpen: false,
    },
    shortcuts: getDefaultConfig(),
    shortcutLast: {},
    audio: { keySet: DEFAULT_ACTIVE_KEY_SOUND_SET_ID, seVolume: 1, volume: 1 },
    display: {
      noteSize: 1,
      // 长压线不透明度（issue 39 #2）：默认 0.8（用户 2026-09-30 三轮定案：100% 太实）
      slideOpacity: 0.8,
      simultaneousClickLines: true,
      colorAssist: true,
      verticalRatio: 1,
      // 图像品质默认高清（用户 2026-09-30 二轮定案）：画布侧 min(设备像素比, 3)、预览侧 max(设备像素比, 3)
      imageQuality: 'hd',
      gridStyle: 'vivid',
      lineShapeTiers: false,
      gridOpacity: 0.8,
      labelScale: 1,
      timePrecision: 'standard',
      invertWheel: false,
      pinchMode: 'smooth',
      stretchCurveOnNodeDrag: false,
      judgeLineOffsetRatio: 0,
      minimap: true,
      minimapScale: MINIMAP_SCALE_DEFAULT,
    },
    visual: { noteSkin: { ...NOTE_SKIN_DEFAULT_SELECTION }, backgroundSkin: { enabled: false, opacity: DEFAULT_BACKGROUND_OPACITY, fit: DEFAULT_BACKGROUND_FIT, scope: DEFAULT_BACKGROUND_SCOPE } },
    curve: { ...DEFAULT_CURVE_CONFIG },
    beatSnap: DEFAULT_BEAT_SNAP,
    beatSnapCycleList: [...DEFAULT_BEAT_SNAP_CYCLE_LIST],
    // 镜像工具默认左右翻转（issue 270 / ADR-0026）
    mirrorMode: 'horizontal',
    seekStepBackSeconds: DEFAULT_SEEK_STEP_SECONDS,
    seekStepForwardSeconds: DEFAULT_SEEK_STEP_SECONDS,
    // 片段粘贴默认「含 BPM」（ADR-0023 §2）
    patternPaste: { withBpm: true },
    // 片段库排序默认「最新收藏在前」（issue 192）
    patternLibrary: { sort: { ...DEFAULT_PATTERN_SORT } },
    playbar: { markerButton: true },
    projects: { sort: 'lastOpened', importWithChart: true, songSort: { ...SONG_SORT_DEFAULT } },
    preview: { ...DEFAULT_PREVIEW_SETTINGS },
    export: { ...DEFAULT_EXPORT_FIELDS },
    cachePolicy: { ...DEFAULT_CACHE_POLICY },
    codeEditor: { ...DEFAULT_CODE_EDITOR_SETTINGS },
  };
}

/** 字段级合并：从 parsed 读到的有效字段覆盖 defaults，未提供的字段保持默认；保持结构稳定。 */
function mergeSettings(parsed: unknown, osLanguage: string): AppSettings {
  const defaults = defaultSettings(osLanguage);
  const obj = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
  const audio = (obj.audio && typeof obj.audio === 'object' ? obj.audio : {}) as Record<string, unknown>;
  const layout = (obj.layout && typeof obj.layout === 'object' ? obj.layout : {}) as Record<string, unknown>;
  const patternDrawer = (layout.patternDrawer && typeof layout.patternDrawer === 'object' ? layout.patternDrawer : {}) as Record<string, unknown>;
  const projectList = (layout.projectList && typeof layout.projectList === 'object' ? layout.projectList : {}) as Record<string, unknown>;
  const display = (obj.display && typeof obj.display === 'object' ? obj.display : {}) as Record<string, unknown>;
  const preview = (obj.preview && typeof obj.preview === 'object' ? obj.preview : {}) as Record<string, unknown>;
  const projects = (obj.projects && typeof obj.projects === 'object' ? obj.projects : {}) as Record<string, unknown>;
  const playbar = (obj.playbar && typeof obj.playbar === 'object' ? obj.playbar : {}) as Record<string, unknown>;
  const patternPaste = (obj.patternPaste && typeof obj.patternPaste === 'object' ? obj.patternPaste : {}) as Record<string, unknown>;
  const patternLibrary = (obj.patternLibrary && typeof obj.patternLibrary === 'object' ? obj.patternLibrary : {}) as Record<string, unknown>;
  const exportRaw = (obj.export && typeof obj.export === 'object' ? obj.export : {}) as Record<string, unknown>;
  const visual = (obj.visual && typeof obj.visual === 'object' ? obj.visual : {}) as Record<string, unknown>;
  const rawNoteSkin = (visual.noteSkin && typeof visual.noteSkin === 'object' ? visual.noteSkin : {}) as Record<string, unknown>;
  // 音符皮肤：仅保留六条目的字符串值；包 id 合法性由 renderer/noteSkin.ts 在读取时归一化
  const noteSkin: Partial<NoteSkinSelectionRaw> = {};
  for (const k of ['tap', 'flick', 'skill', 'dirL', 'dirR', 'slide'] as const) {
    if (typeof rawNoteSkin[k] === 'string') noteSkin[k] = rawNoteSkin[k] as string;
  }
  const clamp = (v: unknown, min: number, max: number, dft: number) => typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : dft;
  // 背景皮肤（issue 29 Q4 + 修订）：缺字段/非法值归一化；opacity 缺失 = 默认 0.55（additive，不 bump schemaVersion）
  const rawBackgroundSkin = (visual.backgroundSkin && typeof visual.backgroundSkin === 'object' ? visual.backgroundSkin : {}) as Record<string, unknown>;
  const fitRaw = rawBackgroundSkin.fit;
  const scopeRaw = rawBackgroundSkin.scope;
  const backgroundSkin: NonNullable<AppSettings['visual']['backgroundSkin']> = {
    enabled: typeof rawBackgroundSkin.enabled === 'boolean' ? rawBackgroundSkin.enabled : defaults.visual.backgroundSkin?.enabled ?? false,
    opacity: clamp(rawBackgroundSkin.opacity, 0, 1, DEFAULT_BACKGROUND_OPACITY),
    // 枚举字段白名单归一化：白名单外 → 默认（fit 默认 cover；scope 默认 outsideTrack）
    fit: fitRaw === 'cover' || fitRaw === 'contain' ? fitRaw : DEFAULT_BACKGROUND_FIT,
    scope: scopeRaw === 'outsideTrack' || scopeRaw === 'fullCanvas' ? scopeRaw : DEFAULT_BACKGROUND_SCOPE,
  };
  const quality =
    display.imageQuality === 'smooth' || display.imageQuality === 'standard' || display.imageQuality === 'hd'
      ? display.imageQuality
      : defaults.display.imageQuality;
  // 轨道颜色主题（issue 53 第二轮）：枚举白名单归一化（单一来源 GRID_STYLE_PRESETS），白名单外 → vivid
  const gridStyle = (GRID_STYLE_PRESETS as readonly string[]).includes(display.gridStyle as string)
    ? (display.gridStyle as GridStylePreset)
    : defaults.display.gridStyle;
  return {
    schemaVersion: 1,
    theme: obj.theme === 'light' || obj.theme === 'dark' || obj.theme === 'system' ? obj.theme : defaults.theme,
    uiLanguage: resolveUiLanguage(obj.uiLanguage, osLanguage),
    uiTypeScale: normalizeUiTypeScale(obj.uiTypeScale, defaults.uiTypeScale),
    uiFontStack: normalizeUiFontStack(obj.uiFontStack, defaults.uiFontStack),
    autoCheck: typeof obj.autoCheck === 'boolean' ? obj.autoCheck : defaults.autoCheck,
    layout: {
      patternDrawer: {
        open: typeof patternDrawer.open === 'boolean' ? patternDrawer.open : defaults.layout.patternDrawer.open,
        width: clampPatternDrawerWidth(patternDrawer.width),
      },
      projectList: { width: clampProjectListWidth(projectList.width) },
      // 曲线选项胶囊展开态（issue 242）：只认布尔，缺字段 / 脏值 = 折叠
      curveCapsuleOpen: typeof layout.curveCapsuleOpen === 'boolean'
        ? layout.curveCapsuleOpen
        : defaults.layout.curveCapsuleOpen,
    },
    // 段内合并：若新 settings 里没有 shortcuts，则沿用 defaults 整体；之后由调用方尝试从旧 key 补齐
    shortcuts: defaults.shortcuts,
    // 屏蔽前的键位（issue 178）：逐条白名单归一化，缺段 / 脏值 = 没有历史（重新启用回落出厂默认）
    shortcutLast: normalizeShortcutMasks(obj.shortcutLast),
    audio: {
      // issue 29 删占位包：未知 id（含历史 'placeholder'/'bangdream'）归一化回落默认包，避免脏 id 驻留持久层
      keySet: typeof audio.keySet === 'string' && isKnownKeySoundSetId(audio.keySet) ? audio.keySet : defaults.audio.keySet,
      seVolume: clamp(audio.seVolume, 0, 1, defaults.audio.seVolume),
      // 播放器主音量（chart-preview 20）：additive 不 bump schemaVersion，缺字段 / 脏值回落 1
      volume: clamp(audio.volume, 0, 1, defaults.audio.volume),
    },
    display: {
      noteSize: clamp(display.noteSize, 0.1, 2, defaults.display.noteSize),
      slideOpacity: clamp(display.slideOpacity, 0.1, 1, defaults.display.slideOpacity),
      simultaneousClickLines: typeof display.simultaneousClickLines === 'boolean' ? display.simultaneousClickLines : defaults.display.simultaneousClickLines,
      colorAssist: typeof display.colorAssist === 'boolean' ? display.colorAssist : defaults.display.colorAssist,
      verticalRatio: clamp(display.verticalRatio, 0.5, 2, defaults.display.verticalRatio),
      imageQuality: quality,
      gridStyle,
      lineShapeTiers: typeof display.lineShapeTiers === 'boolean' ? display.lineShapeTiers : defaults.display.lineShapeTiers,
      gridOpacity: clamp(display.gridOpacity, 0.1, 1, defaults.display.gridOpacity),
      labelScale: clamp(display.labelScale, 0.5, 3, defaults.display.labelScale),
      timePrecision: (TIME_PRECISIONS as readonly unknown[]).includes(display.timePrecision)
        ? (display.timePrecision as TimePrecision)
        : defaults.display.timePrecision,
      invertWheel: typeof display.invertWheel === 'boolean' ? display.invertWheel : defaults.display.invertWheel,
      pinchMode: (PINCH_MODES as readonly unknown[]).includes(display.pinchMode)
        ? (display.pinchMode as PinchMode)
        : defaults.display.pinchMode,
      stretchCurveOnNodeDrag: typeof display.stretchCurveOnNodeDrag === 'boolean'
        ? display.stretchCurveOnNodeDrag
        : defaults.display.stretchCurveOnNodeDrag,
      judgeLineOffsetRatio: clamp(display.judgeLineOffsetRatio, 0, 0.4, defaults.display.judgeLineOffsetRatio),
      minimap: typeof display.minimap === 'boolean' ? display.minimap : defaults.display.minimap,
      minimapScale: normalizeMinimapScale(display.minimapScale, defaults.display.minimapScale),
    },
    visual: { noteSkin, backgroundSkin },
    curve: normalizeCurveConfig(obj.curve),
    beatSnap: normalizeBeatSnap(obj.beatSnap),
    beatSnapCycleList: normalizeBeatSnapCycleList(obj.beatSnapCycleList),
    // 镜像模式（issue 270）：只认 'vertical'，缺字段 / 脏值一律回落 horizontal
    mirrorMode: normalizeMirrorMode(obj.mirrorMode),
    seekStepBackSeconds: normalizeSeekStepSeconds(obj.seekStepBackSeconds),
    seekStepForwardSeconds: normalizeSeekStepSeconds(obj.seekStepForwardSeconds),
    // 片段粘贴模式（issue 186）：只认布尔，缺字段 / 脏值 = 带 BPM（默认档）
    patternPaste: {
      withBpm: typeof patternPaste.withBpm === 'boolean' ? patternPaste.withBpm : defaults.patternPaste.withBpm,
    },
    // 片段库偏好（issue 192）：缺字段 / 非法值回落默认档（createdAt desc）
    patternLibrary: {
      sort: normalizePatternSort(patternLibrary.sort, defaults.patternLibrary.sort),
    },
    playbar: {
      markerButton: typeof playbar.markerButton === 'boolean' ? playbar.markerButton : defaults.playbar.markerButton,
    },
    // 工程管理页配置（启动台排序 issue 19 #4；同步导入谱面代码 issue 28；官方选曲面板排序 票 31）
    projects: {
      sort: normalizeProjectSortKey(projects.sort, defaults.projects.sort),
      importWithChart: typeof projects.importWithChart === 'boolean'
        ? projects.importWithChart
        : defaults.projects.importWithChart,
      songSort: normalizeSongSort(projects.songSort, defaults.projects.songSort),
    },
    // 预览标注（chart-preview 08）：枚举白名单归一化，缺字段 → 默认精简档
    preview: {
      bpmMarks: typeof preview.bpmMarks === 'boolean' ? preview.bpmMarks : defaults.preview.bpmMarks,
      timeMarks: (PREVIEW_TIME_MARK_INTERVALS as readonly unknown[]).includes(preview.timeMarks)
        ? preview.timeMarks as PreviewTimeMarkInterval
        : defaults.preview.timeMarks,
      beatMarks: (PREVIEW_BEAT_MARK_DIVISIONS as readonly unknown[]).includes(preview.beatMarks)
        ? preview.beatMarks as PreviewBeatMarkDivision
        : defaults.preview.beatMarks,
      comboMarks: typeof preview.comboMarks === 'boolean' ? preview.comboMarks : defaults.preview.comboMarks,
      mirror: typeof preview.mirror === 'boolean' ? preview.mirror : defaults.preview.mirror,
      apCombo: typeof preview.apCombo === 'boolean' ? preview.apCombo : defaults.preview.apCombo,
      // AUTO 模式 / 顶部状态栏总开关（票 71/72）：additive，缺字段 / 脏值一律回落默认档
      autoMode: typeof preview.autoMode === 'boolean' ? preview.autoMode : defaults.preview.autoMode,
      showGameUi: typeof preview.showGameUi === 'boolean'
        ? preview.showGameUi : defaults.preview.showGameUi,
      noteSpeed: normalizeNoteSpeed(preview.noteSpeed, defaults.preview.noteSpeed),
      // 仿真场素材包（chart-preview 41）：按取件侧包清单归一化，清单里没有的 ID（含脏值 /
      // 快照缩水后残留的旧选择）静默回落默认 skin00 —— "列表即真相"
      bgPackId: normalizeSimAssetPackId('background', preview.bgPackId),
      fieldPackId: normalizeSimAssetPackId('field', preview.fieldPackId),
      // 脏值 / 缺字段回落默认（老设置 additive，不 bump）
      bgBrightness: normalizeBgBrightness(preview.bgBrightness, defaults.preview.bgBrightness),
    },
    // 导出信息字段（chart-preview 14）：逐字段布尔归一化，缺字段 / 脏值回落默认档
    export: normalizeExportFields(exportRaw, defaults.export),
    // 社区素材缓存回收策略（票 18）：缺段 / 脏值回落 30 天 / 1GB
    cachePolicy: normalizeCachePolicy(obj.cachePolicy, defaults.cachePolicy),
    // 谱面代码编辑器偏好（issue 296）：缺段 / 脏值回落默认
    codeEditor: normalizeCodeEditorSettings(obj.codeEditor, defaults.codeEditor),
  };
}

/**
 * 导出头带 + 信息区字段归一化：只认布尔值，其余（缺字段 / 字符串 / 数字）逐字段回落默认档。
 * `enabled` 不算字段候选（不进 `EXPORT_FIELD_KEYS`），单独归一 —— **缺按开**（老数据升级后
 * 行为与升级前一致，不会默默变成纯面板图）。
 */
export function normalizeExportFields(
  raw: Record<string, unknown>,
  fallback: ExportFieldSettings = DEFAULT_EXPORT_FIELDS,
): ExportFieldSettings {
  const out = { ...fallback };
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
  for (const k of EXPORT_FIELD_KEYS) {
    if (typeof raw[k] === 'boolean') out[k] = raw[k] as boolean;
  }
  // `opening` 是嵌套对象：`{ ...fallback }` 是浅拷贝，直接改会写脏 `DEFAULT_EXPORT_FIELDS.opening`
  // ⇒ 必须显式造一个新对象（含 items 的新对象）
  out.opening = normalizeOpening(raw.opening, fallback.opening);
  out.ending = normalizeEnding(raw.ending, fallback.ending);
  return out;
}

/**
 * 结尾画面归一化（票 52 / 93）：`enabled` 缺 = **开**（老数据升级后不得被默默关掉）；
 * `stamp` 只认三档白名单，脏值 / 缺字段回落 `ap`；
 * `sfx` 缺 = **开**（老数据不得被静默关声）。
 */
export function normalizeEnding(
  raw: unknown,
  fallback: EndingSettings = DEFAULT_ENDING,
): EndingSettings {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : fallback.enabled !== false,
    stamp: (ENDING_STAMP_IDS as readonly unknown[]).includes(src.stamp)
      ? (src.stamp as EndingStamp)
      : fallback.stamp,
    sfx: typeof src.sfx === 'boolean' ? src.sfx : fallback.sfx !== false,
  };
}

/**
 * 视频开场归一化：缺 `enabled` / 缺任一项 / 缺 `sfx` 都**回落 true**，未知键忽略。
 * `enabled` 缺 = 开（老数据升级后不得被默默关掉，定案 5）；`sfx` 缺 = 开（票 93 同口径）。
 */
export function normalizeOpening(
  raw: unknown,
  fallback: OpeningSettings = DEFAULT_EXPORT_FIELDS.opening,
): OpeningSettings {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const enabled = typeof src.enabled === 'boolean' ? src.enabled : fallback.enabled !== false;
  // 整段缺失 ⇒ items 全开（fallback 的 items 已经默认全开，这里再兜一层防脏值）
  const rawItems =
    src.items && typeof src.items === 'object'
      ? (src.items as Record<string, unknown>)
      : (fallback.items as unknown as Record<string, unknown>);
  const items: Record<OpeningItemId, boolean> = { ...DEFAULT_OPENING_ITEMS };
  for (const id of OPENING_ITEM_IDS) {
    items[id] = typeof rawItems[id] === 'boolean' ? (rawItems[id] as boolean) : DEFAULT_OPENING_ITEMS[id];
  }
  return { enabled, items, sfx: typeof src.sfx === 'boolean' ? src.sfx : fallback.sfx !== false };
}

export function loadSettings(
  storage: Pick<Storage, 'getItem'> = localStorage,
  osLanguage: string = detectOsLanguageTag(),
): AppSettings {
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (raw) {
      const merged = mergeSettings(JSON.parse(raw), osLanguage);
      // 新版 settings 暂未存 shortcuts 段时，从旧 key 补齐；并存时旧 key 不再被读
      if (!('shortcuts' in (JSON.parse(raw) as Record<string, unknown>))) {
        merged.shortcuts = loadConfig(storage);
      } else {
        // 新版直接以 settings.shortcuts 为准（mergeSettings 写入 defaults 后，调用方覆盖）
        const parsed = JSON.parse(raw) as { shortcuts?: unknown };
        if (parsed.shortcuts && typeof parsed.shortcuts === 'object') {
          // 复用 loadConfig 的归一化逻辑
          merged.shortcuts = loadConfig({ getItem: () => JSON.stringify(parsed.shortcuts) });
        }
      }
      return merged;
    }
    // 旧 keys 迁移：快捷键 + audio（audio 已统一在 settings.v1 中，若都没有则全默认）
    const legacyShortcuts = loadConfig(storage);
    // 旧版 settings 仅含 audio，尝试单独读 audio 段
    let audioKeySet: string | null = null;
    try {
      const legacyRaw = storage.getItem(STORAGE_KEY);
      if (legacyRaw) {
        const legacy = JSON.parse(legacyRaw) as { audio?: { keySet?: string } };
        if (legacy.audio && typeof legacy.audio.keySet === 'string') audioKeySet = legacy.audio.keySet;
      }
    } catch { /* ignore */ }
    return {
      ...defaultSettings(osLanguage),
      shortcuts: legacyShortcuts,
      audio: { ...defaultSettings(osLanguage).audio, keySet: audioKeySet && isKnownKeySoundSetId(audioKeySet) ? audioKeySet : DEFAULT_ACTIVE_KEY_SOUND_SET_ID },
    };
  } catch {
    return defaultSettings(osLanguage);
  }
}

export function saveSettings(settings: AppSettings, storage: Pick<Storage, 'setItem'> = localStorage): void {
  storage.setItem(STORAGE_KEY, JSON.stringify(settings));
  // M2 收口：旧快捷键 key 不再写，避免双份
}

/** 字段级写回的 patch 形状：与 `updateSettings` / `commitSettings` 共用一份声明。 */
export type SettingsPatch = Partial<{
  theme: AppSettings['theme'];
  uiLanguage: UiLanguage;
  uiTypeScale: number;
  uiFontStack: UiFontStackId;
  autoCheck: boolean;
  layout: AppSettings['layout'];
  shortcuts: AppSettings['shortcuts'];
  shortcutLast: AppSettings['shortcutLast'];
  audio: Partial<AppSettings['audio']>;
  display: Partial<AppSettings['display']>;
  visual: Partial<AppSettings['visual']>;
  curve?: CurveConfig;
  beatSnap?: number;
  beatSnapCycleList?: number[];
  mirrorMode?: AppSettings['mirrorMode'];
  seekStepBackSeconds?: number;
  seekStepForwardSeconds?: number;
  patternPaste?: Partial<AppSettings['patternPaste']>;
  patternLibrary?: Partial<AppSettings['patternLibrary']>;
  playbar?: Partial<AppSettings['playbar']>;
  projects?: Partial<AppSettings['projects']>;
  preview?: Partial<AppSettings['preview']>;
  export?: Partial<AppSettings['export']>;
  cachePolicy?: Partial<AppSettings['cachePolicy']>;
  codeEditor?: Partial<AppSettings['codeEditor']>;
}>;

function shallowEqualRecord(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  if (Object.is(a, b)) return true;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !Object.is(a[key], b[key])) {
      return false;
    }
  }
  return true;
}

function jsonValueEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!jsonValueEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA);
  const keysB = Object.keys(recB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(recB, key) || !jsonValueEqual(recA[key], recB[key])) {
      return false;
    }
  }
  return true;
}

function mergeFlatSection<T extends object>(prev: T, patch: Partial<T> | undefined): T {
  if (!patch) return prev;
  const prevRec = prev as Record<string, unknown>;
  const patchRec = patch as Record<string, unknown>;
  let changed = false;
  for (const key of Object.keys(patchRec)) {
    const val = patchRec[key];
    if (val !== undefined && !Object.is(val, prevRec[key])) {
      changed = true;
      break;
    }
  }
  if (!changed) return prev;
  const next: Record<string, unknown> = { ...prevRec };
  for (const key of Object.keys(patchRec)) {
    if (patchRec[key] !== undefined) next[key] = patchRec[key];
  }
  return next as T;
}

function mergeLayoutSection(
  prev: AppSettings['layout'],
  patch: AppSettings['layout'] | undefined,
): AppSettings['layout'] {
  if (!patch) return prev;
  const patternDrawer =
    patch.patternDrawer.open === prev.patternDrawer.open &&
    patch.patternDrawer.width === prev.patternDrawer.width
      ? prev.patternDrawer
      : { open: patch.patternDrawer.open, width: patch.patternDrawer.width };
  const projectList =
    patch.projectList.width === prev.projectList.width
      ? prev.projectList
      : { width: patch.projectList.width };
  const curveCapsuleOpen = patch.curveCapsuleOpen;
  if (
    patternDrawer === prev.patternDrawer &&
    projectList === prev.projectList &&
    curveCapsuleOpen === prev.curveCapsuleOpen
  ) {
    return prev;
  }
  return { patternDrawer, projectList, curveCapsuleOpen };
}

function mergeVisualSection(
  prev: AppSettings['visual'],
  patch: Partial<AppSettings['visual']> | undefined,
): AppSettings['visual'] {
  if (!patch) return prev;
  const noteSkin = patch.noteSkin
    ? (shallowEqualRecord(patch.noteSkin as Record<string, unknown>, prev.noteSkin as Record<string, unknown>)
      ? prev.noteSkin
      : patch.noteSkin)
    : prev.noteSkin;
  let backgroundSkin = prev.backgroundSkin;
  if (patch.backgroundSkin !== undefined) {
    if (
      prev.backgroundSkin &&
      shallowEqualRecord(patch.backgroundSkin as Record<string, unknown>, prev.backgroundSkin as Record<string, unknown>)
    ) {
      backgroundSkin = prev.backgroundSkin;
    } else {
      backgroundSkin = patch.backgroundSkin;
    }
  }
  if (noteSkin === prev.noteSkin && backgroundSkin === prev.backgroundSkin) {
    return prev;
  }
  return { ...prev, ...patch, noteSkin, backgroundSkin };
}

function mergeProjectsSection(
  prev: AppSettings['projects'],
  patch: Partial<AppSettings['projects']> | undefined,
): AppSettings['projects'] {
  if (!patch) return prev;
  const sort = patch.sort ?? prev.sort;
  const importWithChart = patch.importWithChart ?? prev.importWithChart;
  const songSort = patch.songSort
    ? (patch.songSort.key === prev.songSort.key && patch.songSort.dir === prev.songSort.dir
      ? prev.songSort
      : patch.songSort)
    : prev.songSort;
  if (sort === prev.sort && importWithChart === prev.importWithChart && songSort === prev.songSort) {
    return prev;
  }
  return { sort, importWithChart, songSort };
}

function mergeExportSection(
  prev: AppSettings['export'],
  patch: Partial<AppSettings['export']> | undefined,
): AppSettings['export'] {
  if (!patch) return prev;
  const rawOpening = patch.opening ? mergeOpening(prev.opening, patch.opening) : prev.opening;
  const opening = jsonValueEqual(rawOpening, prev.opening) ? prev.opening : rawOpening;
  const rawEnding = patch.ending
    ? normalizeEnding({ ...prev.ending, ...patch.ending }, prev.ending)
    : prev.ending;
  const ending =
    rawEnding.enabled === prev.ending.enabled &&
    rawEnding.stamp === prev.ending.stamp &&
    rawEnding.sfx === prev.ending.sfx
      ? prev.ending
      : rawEnding;
  const next = mergeFlatSection(prev, {
    ...patch,
    opening,
    ending,
  });
  return next;
}

/** 字段级更新助手：M2 收口，ConfigContext 改用此函数做单字段写回，避免重读+整对象覆盖。 */
export function updateSettings(prev: AppSettings, patch: SettingsPatch): AppSettings {
  const shortcutLast = patch.shortcutLast
    ? (() => {
        const normalized = normalizeShortcutMasks(patch.shortcutLast);
        return shallowEqualRecord(normalized, prev.shortcutLast) ? prev.shortcutLast : normalized;
      })()
    : prev.shortcutLast;
  const shortcuts = patch.shortcuts
    ? (shallowEqualRecord(patch.shortcuts as unknown as Record<string, unknown>, prev.shortcuts as unknown as Record<string, unknown>)
      ? prev.shortcuts
      : patch.shortcuts)
    : prev.shortcuts;
  const curve = patch.curve
    ? (() => {
        const normalized = normalizeCurveConfig(patch.curve);
        return jsonValueEqual(normalized, prev.curve) ? prev.curve : normalized;
      })()
    : prev.curve;
  const beatSnapCycleList = patch.beatSnapCycleList !== undefined
    ? (() => {
        const normalized = normalizeBeatSnapCycleList(patch.beatSnapCycleList);
        return normalized.length === prev.beatSnapCycleList.length &&
          normalized.every((v, i) => v === prev.beatSnapCycleList[i])
          ? prev.beatSnapCycleList
          : normalized;
      })()
    : prev.beatSnapCycleList;
  const patternPaste = patch.patternPaste
    ? (() => {
        const nextWithBpm =
          typeof patch.patternPaste.withBpm === 'boolean' ? patch.patternPaste.withBpm : prev.patternPaste.withBpm;
        return nextWithBpm === prev.patternPaste.withBpm ? prev.patternPaste : { withBpm: nextWithBpm };
      })()
    : prev.patternPaste;
  const patternLibrary = patch.patternLibrary?.sort
    ? (() => {
        const normalized = normalizePatternSort(patch.patternLibrary.sort, prev.patternLibrary.sort);
        return normalized.key === prev.patternLibrary.sort.key && normalized.direction === prev.patternLibrary.sort.direction
          ? prev.patternLibrary
          : { sort: normalized };
      })()
    : prev.patternLibrary;
  const cachePolicy = patch.cachePolicy
    ? (() => {
        const normalized = normalizeCachePolicy({ ...prev.cachePolicy, ...patch.cachePolicy }, prev.cachePolicy);
        return normalized.maxIdleDays === prev.cachePolicy.maxIdleDays &&
          normalized.maxMegabytes === prev.cachePolicy.maxMegabytes
          ? prev.cachePolicy
          : normalized;
      })()
    : prev.cachePolicy;
  const codeEditor = patch.codeEditor
    ? (() => {
        const normalized = normalizeCodeEditorSettings({ ...prev.codeEditor, ...patch.codeEditor }, prev.codeEditor);
        return normalized.wordWrap === prev.codeEditor.wordWrap &&
          normalized.lineNumbers === prev.codeEditor.lineNumbers &&
          normalized.fontSize === prev.codeEditor.fontSize &&
          normalized.syntaxHighlight === prev.codeEditor.syntaxHighlight &&
          normalized.inlineDiagnostics === prev.codeEditor.inlineDiagnostics
          ? prev.codeEditor
          : normalized;
      })()
    : prev.codeEditor;

  const next: AppSettings = {
    schemaVersion: 1,
    theme: patch.theme ?? prev.theme,
    uiLanguage: patch.uiLanguage ?? prev.uiLanguage,
    uiTypeScale: patch.uiTypeScale !== undefined ? normalizeUiTypeScale(patch.uiTypeScale, prev.uiTypeScale) : prev.uiTypeScale,
    uiFontStack: patch.uiFontStack !== undefined ? normalizeUiFontStack(patch.uiFontStack, prev.uiFontStack) : prev.uiFontStack,
    autoCheck: patch.autoCheck ?? prev.autoCheck,
    layout: mergeLayoutSection(prev.layout, patch.layout),
    shortcuts,
    shortcutLast,
    audio: mergeFlatSection(prev.audio, patch.audio),
    display: mergeFlatSection(prev.display, patch.display),
    visual: mergeVisualSection(prev.visual, patch.visual),
    curve,
    beatSnap: patch.beatSnap !== undefined ? normalizeBeatSnap(patch.beatSnap) : prev.beatSnap,
    beatSnapCycleList,
    mirrorMode: patch.mirrorMode !== undefined
      ? normalizeMirrorMode(patch.mirrorMode)
      : prev.mirrorMode,
    seekStepBackSeconds: patch.seekStepBackSeconds !== undefined ? normalizeSeekStepSeconds(patch.seekStepBackSeconds) : prev.seekStepBackSeconds,
    seekStepForwardSeconds: patch.seekStepForwardSeconds !== undefined ? normalizeSeekStepSeconds(patch.seekStepForwardSeconds) : prev.seekStepForwardSeconds,
    patternPaste,
    patternLibrary,
    playbar: mergeFlatSection(prev.playbar, patch.playbar),
    projects: mergeProjectsSection(prev.projects, patch.projects),
    preview: mergeFlatSection(prev.preview, patch.preview),
    export: mergeExportSection(prev.export, patch.export),
    cachePolicy,
    codeEditor,
  };

  return shallowEqualRecord(next as unknown as Record<string, unknown>, prev as unknown as Record<string, unknown>)
    ? prev
    : next;
}

/**
 * 14 票：设置对象字段级写回的唯一入口。变换 / 归一化 / 落盘是不可拆的一笔，
 * 调用方只交 patch —— 漏一次落盘就静默丢写的问题由 implementation 吸收。
 * 整体替换（导入）见 `replaceSettings`，两者共用 `saveSettings` 这一处落盘。
 * storage 可注入，供行为断言同时观察返回的新对象与落盘内容。
 */
export function commitSettings(
  prev: AppSettings,
  patch: SettingsPatch,
  storage: Pick<Storage, 'setItem'> = localStorage,
): AppSettings {
  const next = updateSettings(prev, patch);
  saveSettings(next, storage);
  return next;
}

/** 整体替换（导入 / 恢复配置）：对象已经过校验，不再走字段级归一化，但落盘仍只此一处。 */
export function replaceSettings(
  next: AppSettings,
  storage: Pick<Storage, 'setItem'> = localStorage,
): AppSettings {
  saveSettings(next, storage);
  return next;
}

/**
 * 开场设置的**三层**合并：`enabled` / `sfx` 取新值，`items` 逐项合并（未提的项保持原值）。
 * `sfx` 必须显式带上 —— 否则 UI 关掉人潮后任何一次改 `enabled` / `items` 都会把它丢回默认。
 */
export function mergeOpening(
  prev: OpeningSettings | undefined,
  patch: Partial<OpeningSettings> | undefined,
): OpeningSettings {
  const base = normalizeOpening(prev);
  if (!patch) return base;
  const enabled = typeof patch.enabled === 'boolean' ? patch.enabled : base.enabled;
  const sfx = typeof patch.sfx === 'boolean' ? patch.sfx : base.sfx;
  const items: Record<OpeningItemId, boolean> = { ...base.items };
  if (patch.items) {
    for (const id of OPENING_ITEM_IDS) {
      if (typeof patch.items[id] === 'boolean') items[id] = patch.items[id] as boolean;
    }
  }
  return { enabled, items, sfx };
}
