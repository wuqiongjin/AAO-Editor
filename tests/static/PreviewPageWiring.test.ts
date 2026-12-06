// chart-preview 02 落点锁：预览页的**壳接线**与**域骨架**是结构事实，DOM 测试抓不住——
// 它只认源码路径与 import 形态。手法照 RenderingConvergence.test.ts：读源码 / 扫目录 /
// 解析 import specifier。
import { readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PAGE_NAV } from '@/src/layouts/pageNav';
import { PAGE_REGISTRY } from '@/src/pages/PageRegistry';
import { FUNCTIONS } from '@/src/settings/ShortcutConfig';
import { cssRuleBody, readStripped, repoRoot } from '@/tests/support/source';

/** dir 下全部源码文件（相对仓库根的路径） */
function sourceFiles(dir: string, re = /\.(ts|tsx|css)$/): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry);
    if (statSync(abs).isDirectory()) {
      out.push(...sourceFiles(abs, re));
    } else if (re.test(entry)) {
      out.push(relative(repoRoot, abs).split('\\').join('/'));
    }
  }
  return out;
}

/** 目录下直接子项（文件 + 目录）名，排序后返回 */
function entries(dir: string): string[] {
  return readdirSync(join(repoRoot, dir)).sort();
}

/** 单个源码文件里的 import specifier（含 `from '…'`、`import('…')`） */
function importSpecifiers(src: string): string[] {
  return [...src.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
}

/** 把 specifier 解析成仓库相对路径（裸包名返回 null） */
function resolveSpec(spec: string, file: string): string | null {
  if (spec.startsWith('@/')) return spec.slice(2);
  if (spec.startsWith('.')) {
    return relative(repoRoot, resolve(dirname(join(repoRoot, file)), spec)).split('\\').join('/');
  }
  return null;
}

/** 预览页紧随音频页（2026-09-30 用户验收拍板）：末位留给工具类页面（快捷键 / 设置） */
const PAGE_ORDER = ['projects', 'workspace', 'audio', 'preview', 'assets', 'shortcuts', 'settings'];

describe('chart-preview 02 · 预览页的壳接线', () => {
  it('壳三处同步：PageId / PAGE_NAV / PAGE_REGISTRY 都有 preview，导航位次紧随音频页', () => {
    // PageId union：Record<PageId,…> 只保证"注册表不漏"，反向（联合里有、别处没有）靠这条
    expect(readStripped('src/layouts/AppNav.tsx')).toMatch(/export type PageId =[^;]*'preview'/);

    const navIds = PAGE_NAV.map((item) => item.id);
    expect(navIds).toEqual(PAGE_ORDER);
    expect(PAGE_NAV.find((item) => item.id === 'preview')).toMatchObject({ functionId: 'pagePreview' });

    expect(Object.keys(PAGE_REGISTRY).sort()).toEqual([...navIds].sort());
    expect(readStripped('src/pages/PageRegistry.tsx')).toContain("lazy(() => import('./preview/PreviewPage'))");
  });

  it('切页键表跟着预览页多一项（pagePreview · Alt+4），与 PAGE_NAV 同序同键', () => {
    const pages = FUNCTIONS.filter((f) => f.scope === 'app');
    expect(pages.map((f) => f.label)).toEqual([
      'pageSwitch.projects', 'pageSwitch.workspace', 'pageSwitch.audio', 'pageSwitch.preview',
      'pageSwitch.assets', 'pageSwitch.shortcuts', 'pageSwitch.settings',
    ]);
    expect(pages[3].id).toBe('pagePreview');
    expect(pages[3].binding).toBe('alt+4');
    expect(pages).toHaveLength(PAGE_NAV.length);
  });

  it('进预览页不 ensure 当前工程：NEEDS_CURRENT_PROJECT 仍只有工作台', () => {
    const src = readStripped('src/layouts/AppShell.tsx');
    const literal = src.match(/NEEDS_CURRENT_PROJECT[^=]*=\s*new Set\(\[([^\]]*)\]\)/);
    expect(literal?.[1].match(/'[^']+'/g)).toEqual(["'workspace'"]);
  });

  it('预览页自渲染全幅布局（票 10）：脱离 AppPageShell、标题区撤销、模式切换当页头', () => {
    const src = readStripped('src/pages/preview/PreviewPage.tsx');
    expect(src).not.toContain('AppPageShell');
    // 标题区（eyebrow + 标题）整块撤销（2026-10-02 用户验收：模式名即标题），i18n 键一并退场
    expect(src).not.toContain('page-intro');
    expect(src).not.toContain('preview.header.');
    // 页头 = 模式切换独占一行（样式变体 D 定案；原型原件留档在 proto/ 分支，不进 main）
    expect(src).toMatch(/preview-header/);
    expect(src).toContain('preview.modes.aria');
    expect(src).not.toMatch(/PreviewHeaderProto|pvproto/);
    // 左簇只剩作用对象：作用域条 →「/」→ 谱面切换器（模式切换不在工具栏；
    // 分隔符 = issue 11 #5，纯视觉、aria-hidden）
    const left = src.slice(src.indexOf('preview-toolbar__left'), src.indexOf('preview-stage'));
    expect(left).toMatch(/ScopePicker[\s\S]*preview-toolbar__sep[\s\S]*PreviewChartSwitcher/);
    expect(left).toContain('aria-hidden="true"');
    expect(left).not.toContain('preview-modes');
    // 显示控件不再套外壳（2026-10-02 用户验收：外壳多余、白占高度）
    expect(src).not.toContain('preview-toolbar__controls');
  });

  it('全屏只留一枚退出钮（issue 12）：.preview-fs 不再整体挂那一排控件', () => {
    const src = readStripped('src/pages/preview/PreviewPage.tsx');
    const fsBlock = src.slice(src.indexOf('preview-fs'));
    expect(fsBlock).not.toMatch(/PreviewStaticToolbar/);
    expect(fsBlock).toMatch(/PreviewExitFullscreenButton/);

    // 退出钮 icon-only：不传 `label`（IconButton 一见 label 就出文字），可访问名 / tooltip 仍在
    const toolbar = readStripped('src/pages/preview/PreviewStaticToolbar.tsx');
    const exitBlock = toolbar.slice(toolbar.indexOf('export function PreviewExitFullscreenButton'));
    expect(exitBlock).not.toMatch(/\slabel=/);
    expect(exitBlock).toMatch(/aria-label=/);
    expect(exitBlock).toMatch(/title=/);
  });

  it('页头分割线是页头级的层次所在（样式变体 D 的落点）', () => {
    const css = readStripped('src/pages/preview/PreviewPage.css');
    expect(css).toMatch(/\.preview-modes\s*\{[^}]*border-bottom:\s*1px solid var\(--border\)/);
    expect(css).not.toContain('preview-toolbar__controls');
  });

  it('动态形态全屏：底色规则排在 `.is-filled` 之后，台上配色不引用主题变量（票 23 #3）', () => {
    const css = readStripped('src/pages/preview/PreviewPage.css');
    // 两条规则特异性同为 0-2-0 ⇒ 源码序决胜负：`is-filled` 的 `background: none` 必须排在前面，
    // 否则全屏下那圈是"透明 + 浏览器默认黑 backdrop"（底色不归我们管）
    const filled = css.indexOf('.preview-stage.is-filled');
    const fullscreen = css.indexOf('.preview-stage:fullscreen');
    expect(filled).toBeGreaterThan(-1);
    expect(fullscreen).toBeGreaterThan(filled);

    const block = css.slice(fullscreen, css.indexOf('}', fullscreen));
    expect(block).toMatch(/background:\s*var\(--canvas-bg\)/);
    // 全屏 = 台上态：前景 / 控件色换到 `--stage-*`（tokens.css 的"固定深色，两主题一致"）。
    // 亮主题的 `--text`(深) / `--bg-inset`(近白) 压在黑底上就是用户报的"播放钮看不见" ——
    // 这一块不许再引用任何主题文字 / 底色 token（`--stage-*` / `--canvas-*` 之外一律不要）。
    expect(block).toMatch(/--text:\s*var\(--stage-text\)/);
    expect(block).toMatch(/--bg-inset:\s*var\(--stage-fill\)/);
    expect(block).not.toMatch(
      /var\(--(text|text-muted|text-subtle|bg-inset|bg-hover|bg-elevated|border|danger-text|focus-ring)\)/,
    );
    const tokens = readStripped('src/app/styles/tokens.css');
    expect(tokens).toMatch(/--stage-text: #f2f5f9/);
    // 暗主题不重写这一组（"台上"与主题无关）
    expect(tokens.slice(tokens.indexOf('[data-theme="dark"]'))).not.toMatch(/--stage-/);
    // 播放条留在台上（与静态形态"整排退场"是两个形态各自的口径）：页面里 `!fullscreen` 只护住
    // 工具栏那一排，动态形态的舞台（播放条在它里面）根本不在护住的范围里
    const page = readStripped('src/pages/preview/PreviewPage.tsx');
    const guard = page.slice(page.indexOf('{!fullscreen &&'), page.indexOf('preview-stage'));
    expect(guard).toMatch(/PreviewEnterFullscreenButton/);
    expect(guard).not.toMatch(/PreviewVideoStage|PlayBar/);

    // 换档那一拍要抑制过渡（2026-10-08 验收回修）：配色是"同一帧里前后两个值"，而按钮自己带
    // hover 那套 transition ⇒ 不抑制就是亮主题的浅色方块在黑影里淡出 180ms（用户："闪一下"）。
    // 规则在 CSS（摁掉整棵子树），类由页面在点下钮时挂上、换档画完两帧摘掉。
    expect(css).toMatch(/\.preview-stage\.is-palette-swap\b/);
    expect(css.slice(css.indexOf('.preview-stage.is-palette-swap'))).toMatch(/transition: none !important/);
    expect(page).toMatch(/classList\.toggle\('is-palette-swap'/);
  });

  it('票 69：切动态形态先等绘制，长谱派生分批让出主线程', () => {
    const page = readStripped('src/pages/preview/PreviewPage.tsx');
    const stage = readStripped('src/pages/preview/PreviewVideoStage.tsx');

    // 切模式这一支：加载态先提交 → await waitForPaint() → 才挂仿真场（setMode）
    const switchBlock = page.slice(
      page.indexOf('const switchMode'),
      page.indexOf('onClick={() => void switchMode'),
    );
    expect(switchBlock).toMatch(/setPendingMode\(/);
    const wait = switchBlock.indexOf('await waitForPaint()');
    const flip = switchBlock.indexOf('setMode(next)');
    expect(wait).toBeGreaterThan(-1);
    expect(flip).toBeGreaterThan(wait);
    expect(page).toMatch(/preview\.video\.loading/);

    // 舞台：派生挪进 effect 的分批驱动，不再有同步 useMemo(buildSimChart)
    expect(stage).toMatch(/buildSimChartInChunks\(/);
    expect(stage).toMatch(/yieldToMainThread/);
    expect(stage).not.toMatch(/useMemo\(\(\) => buildSimChart/);
    expect(stage).toContain('onSyncComplete');

    // 直切保活动态形态的更新遮罩（与静态共享 .preview-stage__paint-pending）
    expect(page).toContain('videoSyncToken');
    expect(page).toContain('videoPaintPending');
    expect(page).toContain('preview.video.updating');
  });

  it('动态形态把底部留白收一档让给场地（chart-preview 19：contain 下画面变大的唯一来源是高度）', () => {
    const src = readStripped('src/pages/preview/PreviewPage.tsx');
    expect(src).toMatch(/preview-page\$\{mode === 'video' \? ' is-video' : ''\}/);
    const css = readStripped('src/pages/preview/PreviewPage.css');
    // 票 26：只收**底部** —— padding-top / padding-left 是页头模式按钮的锚点，跟着收就会让
    // 切模式时页头整体上移 + 左移 12px（实测 Δx = Δy = −12）
    // 票 26 #3：还只在**舞台有画面**时才收 —— 空态收它什么也喂不到，只是把居中内容推下去 4px
    expect(css).toMatch(/\.preview-page\.is-video:has\(\.preview-stage\.is-filled\)\s*\{[^}]*padding-bottom:\s*8px/);
    // 播放条自 issue 22 起是工作台同一件 PlayBar（变体类 `.play-bar--preview`）
    expect(css).toMatch(/\.preview-page\.is-video \.play-bar--preview\s*\{[^}]*min-height:\s*32px/);
  });

  it('票 86：切形态那一帧的加载文案在 is-filled 舞台上仍垂直居中', () => {
    const css = readStripped('src/pages/preview/PreviewPage.css');
    // is-filled 把 align-items 改成 stretch，过渡帧那句裸 <p> 会被拉满高度贴顶；
    // 只锁行为：该帧文案要么用 align-self 收回居中，要么按遮罩口径绝对居中。
    expect(cssRuleBody(css, '.preview-stage.is-filled')).toMatch(/align-items:\s*stretch/);
    const pending = css.match(/\.preview-stage\.is-filled[^{}]*\.preview-stage__pending[^{}]*\{([^}]*)\}/)?.[1];
    expect(pending).toMatch(/align-self:\s*center|(?:position:\s*absolute[\s\S]*align-items:\s*center)/);
  });
});

describe('chart-preview 02 · 预览域骨架与依赖方向', () => {
  it('src/preview 是新顶层域：barrel + static/ + video/（各自带类型契约）', () => {
    // 30 起多一枚 `fontStack.ts`：导出物（长图头带 / 视频开场）共用的字体栈，
    // 抽出来是为了让两处不再各抄一份字面量（ADR-0016 §5.1「文字沿用既有 HEADER_SANS 链」）
    expect(entries('src/preview')).toEqual(['fontStack.ts', 'index.ts', 'static', 'types.ts', 'video']);
    // 03 起 static/ 是实件：面板模型（panelLayout）/ 出图器（panelPainter）/ 显示档（displayProfile）
    // / 画面（StaticPreviewView）/ 头带（sheetHeader，14）/ 宽图导出（exportPanels）/ 二进制另存（saveBinary）
    expect(entries('src/preview/static')).toEqual([
      'StaticPreviewView.css',
      'StaticPreviewView.tsx',
      'displayProfile.ts',
      'exportPanels.ts',
      'index.ts',
      'panelLayout.ts',
      'panelPainter.ts',
      'saveBinary.ts',
      'sheetHeader.ts',
    ]);
    // 05 起 video/ 是实件：仿真场落在 sim/ 子目录（几何 / 一帧绘制 / 素材 / 回放 / Bestdori 精灵，
    // ADR-0016 §3 的树；`simSprites` 由 chart-preview 21 引入）；
    // 41 起 sim/ 多两件：`simAssetPacks.ts`（包清单消费侧：按包 ID 查清单 + 非法 ID 回落
    // skin00）与 `gen/`（取件侧产出的包清单，git 忽略、assets:sync 取件，照 skin/gen 先例）；
    // 07 起旁出一支 encode/（规格 / 逐帧出帧 / 离线音轨 / 编码封装 / 编排），与 sim/ 平级；
    // 30 起再旁出一支 opening/（视频开场的常量 / 信息项 / 装饰 / 一帧绘制），与 sim/ 平级；
    // 52 起再旁出一支 ending/（结尾段的参数表 / 素材 / 一帧绘制），同样与 sim/ 平级；
    // 52 起同层多一枚 `sfx.ts`：导出两端的游戏音效（开场人潮 / 结尾章双声）的 cue 表
    expect(entries('src/preview/video')).toEqual(['encode', 'ending', 'index.ts', 'opening', 'sfx.ts', 'sim']);
    expect(entries('src/preview/video/sim')).toEqual([
      'appAssetPacks.ts', // 84：应用自带素材包（不进快照清单，由应用侧前置合并）
      'gen',
      'index.ts',
      'prepareSimNoteSprites.ts', // 68：开播前准备独立音符切片与 mip（含按住端帽和挂件）
      'prepareSimRendering.ts', // 80：完整绘制冷路径准备与播放门禁
      'simAssetPacks.ts',
      'simAssets.ts',
      'simBandGpu.ts',
      'simBandRaster.ts', // 65：带体贴图剖面 / LUT / 一张共享缓冲的逐像素光栅
      'simField.ts',
      'simGeometry.ts',
      'simHud.ts',
      'simPlayback.ts',
      'simSprites.ts',
    ]);
    expect(entries('src/preview/video/encode')).toEqual([
      'exportSpec.ts',
      'exportVideo.ts',
      'frameDriver.ts',
      'index.ts',
      'muxer.ts',
      'renderAudioTrack.ts',
      'snapshotLiveBg.ts', // 97：导出启动时克隆自定义表演背景（导出自有，不随页面失活释放）
      'videoFileWriter.ts', // 96：长视频流式落盘（Electron 临时文件 / OPFS / 内存兜底）
    ]);
  });

  it('预览域不 import pages/（ADR-0016 §3 单向依赖）', () => {
    const offenders = sourceFiles(join(repoRoot, 'src/preview'))
      .filter((file) => importSpecifiers(readStripped(file))
        .some((spec) => (resolveSpec(spec, file) ?? '').startsWith('src/pages/')));
    expect(offenders).toEqual([]);
  });
});

// 票 84（相框封面）× issue 80（首播冷路径）：封面是**后到**的一张图，接线不能让它的晚到
// 把场地素材与播放器重来一遍 ——
//   ① 解码未落定前不取素材（否则按"空相框"取两遍、`assets` 换两次身份）；
//   ② 播放器只在「音频身份 / 就绪门禁 / GPU 渲染器」变化时重建，素材换代走 `setFrame`。
describe('84 · 相框封面不吃 issue 80 的冷路径', () => {
  const stage = readStripped('src/pages/preview/PreviewVideoStage.tsx');
  const page = readStripped('src/pages/preview/PreviewPage.tsx');

  it('页面把 `pending` 交给舞台当取素材门禁', () => {
    expect(page).toMatch(/cover=\{stageCover\.image\}/);
    expect(page).toMatch(/coverPending=\{stageCover\.pending\}/);
    expect(page).toMatch(/liveBgPending=\{liveBg\.pending\}/);
    expect(stage).toMatch(/if \(coverPending \|\| liveBgPending\) return;/);
  });

  it('票 42：自定义背景 pending 不跟页面 active 走，遮罩盖住保活画布', () => {
    const hook = readStripped('src/pages/preview/useLiveBg.ts');
    // 保活切走会 close 位图；若 pending 随 active 变 false，隐藏的舞台会按「没用自定义」去取内置包
    expect(hook).toMatch(/const pending = Boolean\(projectId && useCustom && hasImage && full == null\)/);
    expect(hook).not.toMatch(/active && projectId && useCustom/);
    expect(stage).toMatch(/if \(!pb \|\| liveBgPending \|\| !frameReady/);

    const css = readStripped('src/pages/preview/PreviewPage.css');
    expect(css).toMatch(/\.pv-field__pending\s*\{[^}]*position:\s*absolute/s);
    expect(css).toMatch(/\.pv-field__pending\s*\{[^}]*inset:\s*0/s);
    expect(css).toMatch(/\.pv-field__pending\s*\{[^}]*background:/s);
  });

  it('播放器不跟 `assets` 重建（换包 / 封面晚到只重烤场地底图）', () => {
    expect(stage).toMatch(/\}, \[stageReady, audio, gpuBands\]\);/);
    expect(stage).not.toMatch(/\}, \[stageReady, audio, assets, gpuBands\]\);/);
  });
});

describe('票 85 · 舞台遮罩与预热门禁', () => {
  it('遮罩不再等于任意 `!renderingReady`，预热也不跟 scene 身份', () => {
    const stage = readStripped('src/pages/preview/PreviewVideoStage.tsx');
    const prepare = readStripped('src/preview/video/sim/prepareSimRendering.ts');
    // 票 42 那句会把亮度 / 全屏也盖住；收窄后不能再当回归锁
    expect(stage).not.toMatch(/stageReady && \(liveBgPending \|\| !renderingReady\)/);
    expect(stage).toMatch(/liveBgPending/);
    expect(stage).toMatch(/pv-field__pending/);
    expect(stage).toMatch(/simRenderingNeedsWarmup/);
    expect(prepare).toMatch(/export function simRenderingNeedsWarmup/);
    expect(prepare).not.toMatch(/scene === /);
  });
});
