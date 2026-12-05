// chart-preview 07 落点锁：视频导出的**接线事实**（DOM 测不到、端到端才测得动的那几条）。
//
// 手法照 PreviewBinarySaveWiring.test.ts：读源码做字符串断言。锁的是票面的四条硬约定：
//   ① 导出只经 05 的出帧函数（`drawSimFrameAt`）——**不开第二份渲染真相**；
//   ② 离线音轨不另立音量 / 调度口径（采样与包络都从 `audio/keySoundSamples` 来）；
//   ③ 落盘只走 03 建的二进制通道（`saveBinaryAs`）；票 96 起长视频另走**流式临时文件会话**，
//      但静态宽图与内存兜底仍走 `preview:saveBinary`，文件名清洗口径仍只有 saveDialog 一份；
//   ④ 新增依赖在 `package.json` 可见，且按容器**动态 import**（只付一份体积）。
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readSource, readSources, readStripped, repoRoot } from '@/tests/support/source';

const ENCODE_DIR = 'src/preview/video/encode';

/** `encode/` 下全部 .ts（不含 index barrel 也一起扫，它只做导出） */
function encodeFiles(dir: string = ENCODE_DIR): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(repoRoot, dir))) {
    const rel = `${dir}/${entry}`;
    if (statSync(join(repoRoot, rel)).isDirectory()) out.push(...encodeFiles(rel));
    else if (/\.ts$/.test(entry)) out.push(rel);
  }
  return out;
}

const file = (name: string) => readStripped(`${ENCODE_DIR}/${name}`);
const frameDriver = file('frameDriver.ts');
const muxer = file('muxer.ts');
const renderAudio = file('renderAudioTrack.ts');
const exportVideo = file('exportVideo.ts');
const exportSpec = file('exportSpec.ts');
const simField = readStripped('src/preview/video/sim/simField.ts');
const page = readStripped('src/pages/preview/PreviewPage.tsx');
const control = readStripped('src/pages/preview/VideoExportControl.tsx');
const engine = readStripped('src/audio/AudioEngine.ts');
const keySamples = readStripped('src/audio/keySoundSamples.ts');
const main = readSources(['electron/main.cjs', 'electron/assets/previewExport.cjs'], true);
const pkg = readSource('package.json');
const endingFrame = readStripped('src/preview/video/ending/endingFrame.ts');
const endingSpec = readStripped('src/preview/video/ending/endingSpec.ts');

describe('07 · 画面只经 05 的出帧函数（不开第二份渲染真相）', () => {
  // 票 74 起谱面秒 = 视频秒 − simStartSeconds（开场 + 前导）；开场四段仍画干净场地
  it('frameDriver 逐帧调 drawSimFrameAt（05 的同一份任意秒出帧）', () => {
    expect(frameDriver).toMatch(/drawSimFrameAt\(ctx, input, t - simStartSeconds, \{ noteAlpha, hudAlpha \}\)/);
  });

  it('66 · 导出固定 100% 光栅：离线逐帧显式给比例，覆盖实时 50% 默认值', () => {
    // 票 66 补修：导出离线无实时时钟，成片要最锐；实时侧省略该字段固定 50%
    expect(frameDriver).toMatch(/const input: SimFrameInput = \{[^}]*bandRasterScale: 1/);
    // 显式比例只改输入，不改唯一出帧入口（上面的精确字符串断言继续绿）
    expect(frameDriver).not.toMatch(/drawSimFrameAt\(ctx, \{/);
  });

  it('开场段的画面不进 drawSimFrameAt（③ / ④ 走场地的分层绘制）', () => {
    expect(frameDriver).toMatch(/openingSegmentAt\(t\)/);
    expect(frameDriver).toMatch(/drawOpeningFieldBackground\(/);
    expect(frameDriver).toMatch(/drawOpeningTrack\(/);
  });

  it('票 76 · 三段共用一条跨段 HUD alpha，入场窗落在开场 ③ / ④ 也照样画', () => {
    expect(frameDriver).toMatch(/const hudTimeline: VideoHudTimeline = \{/);
    expect(frameDriver).toMatch(/stampDur: ENDING_SPEC\.stampDur/);
    expect(frameDriver).toMatch(/openEnd: req\.opening \? OPENING_SECONDS : 0/);
    expect(frameDriver).toMatch(/const hudAlpha = videoHudAlphaAt\(t, hudTimeline\)/);
    expect(frameDriver).toMatch(/drawSimHudLayer\(hudCtx, input, hudSeconds, alpha, flowSeconds \?\? hudSeconds\)/);
    // HUD 内容秒与原型同口径钳到 [-leadIn, chartSeconds]（开场段别拿负得离谱的秒算分数）
    expect(frameDriver).toMatch(/Math\.max\(-leadIn, Math\.min\(chartSeconds, seconds\)\)/);
    // 开场两支（封面 / 场地分层）各画一次；谱面段走 drawSimFrameAt 的 hudAlpha
    expect((frameDriver.match(/drawHudLayer\(ctx, t - simStartSeconds, hudAlpha\)/g) ?? []).length).toBe(2);
  });

  it('frameDriver 不自己画场地 / 音符 / 特效（只有铺留边那一笔 fillRect）', () => {
    expect(frameDriver).not.toMatch(/drawImage\(/);
    expect(frameDriver).not.toMatch(/spriteIcon\.render/);
    expect(frameDriver).not.toMatch(/createPanelPainter|renderChart|renderDecorator/);
    expect(frameDriver).not.toMatch(/createLinearGradient/);
    // 铺底那一笔是"留边不透明"（H.264 没有 alpha 通道），不是第二套画笔
    expect(frameDriver).toMatch(/ctx\.fillRect\(0, 0, geometry\.width, geometry\.height\)/);
  });

  it('encode/ 里 drawSimFrameAt 只出现一次（唯一的出帧入口）', () => {
    const hits = encodeFiles()
      .map((rel) => readStripped(rel))
      .filter((src) => src.includes('drawSimFrameAt('));
    expect(hits.length).toBe(1);
  });

  it('编排层用 05 的谱面派生表（buildSimChart），不自己把谱面折成元素', () => {
    expect(exportVideo).toMatch(/buildSimChart\(req\.scene, noteIcons, bpmEvents\)/);
    expect(exportVideo).not.toMatch(/type: 'Single'/);
  });

  it('逐帧循环分片让出主线程（与宽图导出同一份原语）', () => {
    expect(frameDriver).toMatch(/yieldToMainThread\(\)/);
    expect(frameDriver).toMatch(/from '\.\.\/\.\.\/static\/exportPanels'/);
  });
});

describe('07 · 离线音轨不另立音量 / 调度口径', () => {
  it('事件表由编排层用 AudioTiming.buildKeyEvents 建（与引擎 setChart 同源）', () => {
    // 票 69：BPM 事件只提取一次，画面派生与键音表共用（不再各扫一遍谱面）
    expect(exportVideo).toMatch(/const bpmEvents = getBpmEvents\(req\.scene\.notes\)/);
    expect(exportVideo.match(/getBpmEvents\(/g)).toHaveLength(1);
    expect(exportVideo).toMatch(/buildKeyEvents\(req\.scene\.notes, req\.scene\.beatDisplay, bpmEvents\)/);
  });

  it('采样加载与发声都从 audio/keySoundSamples 来（不写第二份包络 / 取文件规则）', () => {
    expect(renderAudio).toMatch(/from '\.\.\/\.\.\/\.\.\/audio\/keySoundSamples'/);
    expect(renderAudio).toMatch(/keySoundBank\.load\(/);
    expect(renderAudio).toMatch(/scheduleKeySample\(/);
    expect(renderAudio).toMatch(/scheduleKeyTone\(/);
    expect(renderAudio).toMatch(/sampleSrcFor\(/);
    // 兜底音的参数与包络只在 keySoundSamples 里定义一次
    expect(renderAudio).not.toMatch(/KEY_SOUND_DEFAULT_TONES/);
    expect(renderAudio).not.toMatch(/oscillatorType/);
  });

  it('音量链与实时同构：BGM → master(volume) → destination，键音 → se(seVolume) → master', () => {
    expect(renderAudio).toMatch(/se\.connect\(master\)/);
    expect(renderAudio).toMatch(/master\.gain\.value = Math\.max\(0, Math\.min\(1, req\.volume\)\)/);
    expect(renderAudio).toMatch(/se\.gain\.value = Math\.max\(0, Math\.min\(1, req\.seVolume\)\)/);
  });

  it('AudioEngine 已改用共享采样模块（票面「接缝」：不再是 private 的 sampleCache / loadSample）', () => {
    expect(engine).toMatch(/from '\.\/keySoundSamples'/);
    expect(engine).toMatch(/keySoundBank/);
    expect(engine).not.toMatch(/sampleCache/);
    expect(engine).not.toMatch(/private async loadSample/);
  });

  it('采样 / 包络 / 取文件规则在 keySoundSamples 里各只定义一份', () => {
    expect(keySamples).toMatch(/export function sampleSrcFor\(/);
    expect(keySamples).toMatch(/export function scheduleKeySample\(/);
    expect(keySamples).toMatch(/export function scheduleKeyTone\(/);
    expect(keySamples).toMatch(/export const keySoundBank/);
  });

  it('不落中间音轨文件（内存里直接喂 AudioEncoder）', () => {
    expect(renderAudio).not.toMatch(/toBlob|showSaveDialog|writeFile/);
    expect(renderAudio).toMatch(/ctx\.startRendering\(\)/);
  });

  it('音轨**编码**这一步要上报自己的阶段（否则卡片停在上一条 frames 进度上，看着像卡在 100%）', () => {
    expect(exportVideo).toMatch(/phase: 'audioEncode'/);
    // 上报必须在 `addAudio` 之前——它是那一段唯一的进度信号
    expect(exportVideo.indexOf("phase: 'audioEncode'")).toBeLessThan(
      exportVideo.indexOf('await sink.addAudio('),
    );
  });
});

describe('07 · 落盘只走既有二进制通道', () => {
  it('内存兜底交给 saveBinaryAs（03 建的通道）；流式通道归票 96', () => {
    expect(exportVideo).toMatch(/from '\.\.\/\.\.\/static\/saveBinary'/);
    expect(exportVideo).toMatch(/await saveBinaryAs\(\{/);
    expect(exportVideo).not.toMatch(/a\.click\(\)/);
    expect(exportVideo).not.toMatch(/createObjectURL/);
    expect(exportVideo).not.toMatch(/showSaveDialog|writeFile/);
  });

  it('Electron 侧：同一条 preview:saveBinary，只给 binaryFilter 补了视频两种 mime', () => {
    expect(main).toMatch(/if \(mime === 'video\/mp4'\) return \{ label: 'MP4', ext: 'mp4' \}/);
    expect(main).toMatch(/if \(mime === 'video\/webm'\) return \{ label: 'WebM', ext: 'webm' \}/);
    // 票 96：视频另开 4 条流式会话通道（open / write / commit / abort），静态宽图仍是 saveBinary
    expect(main.match(/ipcMain\.handle\(\s*['"]preview:/g)?.length).toBe(5);
    expect(main).toMatch(/ipcMain\.handle\(\s*'preview:saveBinary'/);
  });

  it('mime 与扩展名由 CONTAINER_SPECS 出（不散落在页面里）', () => {
    expect(exportSpec).toMatch(/mime: 'video\/webm'/);
    expect(exportSpec).toMatch(/mime: 'video\/mp4'/);
    expect(exportSpec).toMatch(/extension: 'webm'/);
    expect(exportSpec).toMatch(/extension: 'mp4'/);
    expect(control).not.toMatch(/'\.\w+'\s*\);?\s*$/);
  });
});

describe('07 · 依赖与体积（新增依赖在 package.json 可见）', () => {
  it('package.json 里两个封装库都在（照票面要求记账）', () => {
    const deps = JSON.parse(pkg).dependencies as Record<string, string>;
    expect(deps['mp4-muxer']).toBeDefined();
    expect(deps['webm-muxer']).toBeDefined();
  });

  it('按容器**动态** import：一次导出只付一份（不自写 EBML / ISOBMFF）', () => {
    expect(muxer).toMatch(/await import\(\s*\n?\s*opts\.spec\.id === 'webm' \? 'webm-muxer' : 'mp4-muxer'/);
    expect(muxer).not.toMatch(/from 'webm-muxer'/);
    expect(muxer).not.toMatch(/from 'mp4-muxer'/);
  });

  it('不自写容器格式：没有 EBML / ISOBMFF 的手搓痕迹', () => {
    const src = encodeFiles().map((rel) => readStripped(rel)).join('\n');
    expect(src).not.toMatch(/0x1a45dfa3|EBML|moov|mdat|trak\b/);
  });
});

describe('07 · 导出与预览解耦（不读窗口，不阻塞页面）', () => {
  it('encode/ 不读窗口尺寸 / 设备像素比（尺寸只从分辨率档来，ADR-0016 §7）', () => {
    const src = encodeFiles().map((rel) => readStripped(rel)).join('\n');
    expect(src).not.toMatch(/devicePixelRatio/);
    expect(src).not.toMatch(/window\.inner/);
    expect(src).not.toMatch(/clientWidth|clientHeight/);
    expect(src).not.toMatch(/resolveCanvasDpr/);
    expect(src).not.toMatch(/getBoundingClientRect/);
  });

  it('进度卡非模态：不用全站弹窗壳，也没有 scrim', () => {
    expect(control).not.toMatch(/pp-menu__scrim/);
    expect(control).not.toMatch(/Dialog/);
    expect(control).toMatch(/createPortal\(/);
    expect(control).toMatch(/role="status"/);
    // 失败文案要读屏立刻打断
    expect(control).toMatch(/role="alert"/);
  });

  it('页面只走预览域 barrel，不直摸 encode/ 内部', () => {
    expect(page).toMatch(/from '\.\.\/\.\.\/preview'/);
    expect(page).not.toMatch(/preview\/video\/encode/);
    expect(page).toMatch(/<VideoExportControl/);
  });

  it('导出入口在动态形态工具栏（票 20 定案），全屏仍在末位', () => {
    const toolbar = page.slice(page.indexOf("mode === 'static' ? ("));
    // 84 起面板还接一个作用域工程封面（相框用），这里只锁"动态形态里有它"
    expect(toolbar).toMatch(/<PreviewDisplayPanel\s+mode="video"/);
    expect(toolbar).toMatch(/<VideoExportControl/);
    expect(toolbar.indexOf('<VideoExportControl')).toBeLessThan(toolbar.indexOf('<PreviewEnterFullscreenButton'));
  });
});

describe('07 · 容器口径跟运行时走（不在代码里断言"AAC 不可用"）', () => {
  it('默认是 auto：交给运行时探测，不钉死某一格', () => {
    expect(exportSpec).toMatch(/DEFAULT_VIDEO_CONTAINER: VideoContainerChoice = 'auto'/);
    expect(readStripped('src/preview/video/encode/exportSpec.ts')).toMatch(/export type VideoContainerChoice = VideoContainer \| 'auto'/);
  });

  it('mp4 的音频候选表 AAC 在前（平台有编码器就白拿真 mp4），webm 恒 Opus', () => {
    expect(exportSpec).toMatch(/audioCodecs: \[\.\.\.AAC_AUDIO_CODECS, OPUS_AUDIO_CODEC\]/);
    expect(exportSpec).toMatch(/audioCodecs: \['opus'\]/);
    expect(exportSpec).toMatch(/AAC_AUDIO_CODECS: readonly string\[\] = \['mp4a\.40\.2'\]/);
  });

  it('候选顺序：auto = ① mp4+AAC ② webm+Opus；手选才把该容器提到最前', () => {
    expect(exportSpec).toMatch(/const auto: TargetCandidate\[\] = \[\{ container: 'mp4', aacOnly: true \}, full\('webm'\)\];/);
    expect(exportSpec).toMatch(/return dedupeCandidates\(\[full\(preferred\), \.\.\.auto\]\);/);
  });

  it('封装库要的音频 codec 归一（WebCodecs 说 `mp4a.40.2`，mp4-muxer 只认 `aac`）', () => {
    expect(exportSpec).toMatch(/export function muxerAudioCodecFor/);
    expect(exportSpec).toMatch(/isAacCodec\(audioCodec\) \? 'aac' : 'opus'/);
    expect(muxer).toMatch(/codec: muxerAudioCodecFor\(opts\.spec, opts\.audioCodec\)/);
  });

  it('探测允许限定 codec（探"这台机器有没有 AAC"的那道闸）', () => {
    expect(muxer).toMatch(/numberOfChannels: number; codecs\?: readonly string\[\] \} \| null;/);
    expect(muxer).toMatch(/for \(const codec of input\.audio\.codecs \?\? spec\.audioCodecs\)/);
  });

  it('面板那行说明跟着探测结论走，且**只在有异常时才说话**（常识不占行）', () => {
    const raw = readSource('src/i18n/messages/zh-CN.json');
    const zh = JSON.parse(raw) as Record<string, string>;
    for (const key of [
      'preview.video.export.note.webm',
      'preview.video.export.note.webmFallback',
      'preview.video.export.note.mp4Opus',
    ]) {
      expect(zh[key]).toBeTruthy();
    }
    // MP4 + 有 AAC ⇒ 不占一行（常识）。按 key 判，不能按子串：`note.mp4Opus` 含有 `note.mp4`
    expect(zh['preview.video.export.note.mp4']).toBeUndefined();
    expect(raw).not.toContain('手机和电脑');
    // 没有结论就不出现这一行：不许再有"尚未检测"、"正在检测"这类占位文案（避免弹窗高度瞬态跳变与闪烁，issue 40）
    expect(zh['preview.video.export.note.unknown']).toBeUndefined();
    expect(zh['preview.video.export.note.muted']).toBeUndefined();
    expect(zh['preview.video.export.note.probing']).toBeUndefined();
    expect(control).toMatch(/\{note && <p className="pvex__note">\{note\}<\/p>\}/);
    // 探测结论是**面板打开后 idle** 再问，不是挂载就问，也不在 PreviewPage 上同步 setProbing
    expect(control).toMatch(/scheduleProbe/);
    expect(control).toMatch(/requestIdleCallback/);
    expect(control).toMatch(/probeVideoExportSupport/);
    expect(readStripped('src/pages/preview/PreviewPage.tsx')).not.toMatch(/onProbe=\{videoExport\.probe\}/);
    expect(readStripped('src/pages/preview/useVideoExport.ts')).toMatch(/probeVideoExportSupport\(\{ tier: spec\.tier, muted: spec\.muted, preferred: spec\.container \}\)/);
  });

  it('真导出与面板探测走同一个判定函数（说的事和做的事是同一件）', () => {
    expect(exportVideo).toMatch(/async function resolveTarget\(/);
    const probeIdx = exportVideo.indexOf('export async function probeVideoExportSupport');
    const runIdx = exportVideo.indexOf('export async function runVideoExport');
    expect(probeIdx).toBeGreaterThan(-1);
    expect(runIdx).toBeGreaterThan(probeIdx);
    // probeVideoExportSupport 内部就是 resolveTarget(...)；runVideoExport 也调它
    expect(exportVideo.slice(probeIdx, runIdx)).toMatch(/await resolveTarget\(/);
    expect(exportVideo.slice(runIdx)).toMatch(/await resolveTarget\(/);
  });
});

describe('07 · 导出面板的用词与跟随（2026-10-10 验收回修；三轮控件词汇对齐「显示」面板）', () => {
  const zh = JSON.parse(readSource('src/i18n/messages/zh-CN.json')) as Record<string, string>;

  it('界面文案去术语化：普通用户看得懂（不说容器 / codec / 编码器）', () => {
    // 三轮验收原话："MP4（H.264 + AAC）这到底在说啥玩意呢" —— 用户看得见的字全要人话
    const visible = Object.keys(zh)
      .filter((k) => k.startsWith('preview.video.export.'))
      .map((k) => zh[k])
      .join('\n');
    expect(visible).not.toMatch(/容器|H\.264|AAC|VP9|Opus|WebCodecs|编码器|封装|逐帧/);
    expect(zh['preview.video.export.container']).toBeUndefined();
    expect(control).not.toMatch(/preview\.video\.export\.container/);
  });

  it('行版式不许把标签挤成竖排（标签曾被控件压成三行）', () => {
    const css = readStripped('src/pages/preview/PreviewPage.css');
    expect(css).toMatch(/\.pvex__row-text strong \{[\s\S]*?white-space: nowrap;/);
    expect(css).toMatch(/\.pvex__row \{[\s\S]*?flex-wrap: wrap;/);
  });

  it('清晰度 / 声音 / 文件格式三行与「显示」面板同一套控件（下拉 + 开关，不新造样式）', () => {
    expect(zh['preview.video.export.tier']).toBe('清晰度');
    expect(zh['preview.video.export.audio']).toBe('声音');
    expect(zh['preview.video.export.format']).toBe('文件格式');
    expect(zh['preview.video.export.format.auto']).toBe('自动（推荐）');
    // 旧键（分段钮 / 更改展开态那一套）全部退役
    expect(zh['preview.video.export.format.change']).toBeUndefined();
    expect(zh['preview.video.export.format.override']).toBeUndefined();
    expect(zh['preview.video.export.audio.on']).toBeUndefined();
    expect(zh['preview.video.export.audio.off']).toBeUndefined();
    expect(zh['preview.video.export.tierHint']).toBeUndefined();
    // 档位只留数字（常识不写进标签；"导出更快"还会随机器真伪变化）
    expect(zh['preview.video.export.tier.1080p']).toBe('1080p');
    expect(zh['preview.video.export.tier.720p']).toBe('720p');
    expect(control).toMatch(/import Select from '\.\.\/\.\.\/ui\/Select';/);
    expect(control).toMatch(/<Select</);
    expect(control).toMatch(/role="switch"/);
    // 分段药丸钮那一套已撤（三轮验收：与全站控件词汇不一致）
    expect(control).not.toMatch(/role="radiogroup"/);
    expect(control).not.toMatch(/pvex__seg|pickingFormat/);
  });

  it('面板几何与「显示」面板**共用一份**（同一块壳 + 同一个 panelLayoutFor）', () => {
    // 自己不再声明 320 / 14 / 334：两块面板各写一份的话，改一处就会朝不同边缘对齐（issue 29）
    expect(control).not.toMatch(/const PANEL_W = \d+/);
    expect(control).not.toMatch(/const PANEL_CHROME_W = \d+/);
    expect(control).toMatch(/import \{ panelLayoutFor \} from '\.\/PreviewDisplayPanel'/);
    // 挂的是同一块壳的 class（宽度 / padding 走 .pdp__panel）
    expect(control).toMatch(/pp-menu__panel is-portaled pdp__panel pvex__panel/);
    expect(readStripped('src/pages/preview/PreviewDisplayPanel.tsx')).toMatch(/export function panelLayoutFor\(/);
  });

  it('开着时跟随触发钮：resize 监听 + 跨帧补测 + 等值守卫（issue 29 同款病灶）', () => {
    expect(control).toMatch(/window\.addEventListener\('resize', onResize\)/);
    expect(control).toMatch(/window\.removeEventListener\('resize', onResize\)/);
    // 跨帧补测：触发钮几何未必在 resize 当帧落定，延后两帧各量一次
    expect(control).toMatch(/raf1 = requestAnimationFrame\(\(\) => \{/);
    expect(control).toMatch(/raf2 = requestAnimationFrame\(computePos\)/);
    // 等值守卫：几何没变时别平白制造一次重渲
    expect(control).toMatch(/prev\.top === next\.top && prev\.left === next\.left \? prev : next/);
  });

  it('面板里的控件不再被判成"点外面"（触发钮 + 面板两个 ref 都算里面）', () => {
    expect(control).toMatch(/useDismissOnOutside\(open, \(\) => setOpen\(false\), \[btnRef, panelRef\]\);/);
    expect(control).toMatch(/ref=\{panelRef\}/);
  });
});

describe('票 62 · 写盘失败单独成档（不再混进 unknown）', () => {
  const zh = JSON.parse(readSource('src/i18n/messages/zh-CN.json')) as Record<string, string>;
  const en = JSON.parse(readSource('src/i18n/messages/en.json')) as Record<string, string>;
  const hook = readStripped('src/pages/preview/useVideoExport.ts');

  it('域层把 saveBinaryAs 单独 try/catch，写盘失败回 failure: save', () => {
    expect(exportVideo).toMatch(/failure: 'save', container: target\.container/);
    // 编码段的 unknown 仍在（不是被 save 顶掉）
    expect(exportVideo).toMatch(/failure: 'unknown', container: target\.container/);
  });

  it('可照做的保存失败文案走 i18n，两个语言都补齐', () => {
    expect(zh['preview.video.export.failedSave']).toBeTruthy();
    expect(en['preview.video.export.failedSave']).toBeTruthy();
    expect(hook).toMatch(/preview\.video\.export\.failedSave/);
  });

  it('文件名换算仍只有一份，且清洗在域内就地实现', () => {
    expect(exportVideo).toMatch(/videoExportBasename\(req\.suggestedBaseName, spec\.extension\)/);
    expect(readStripped('src/preview/video/encode/exportSpec.ts')).toMatch(/sanitizeFileNameStem/);
  });
});

describe('07 · 代码评审回修（2026-10-10）：文案与文件名各只有一份', () => {
  const zh = JSON.parse(readSource('src/i18n/messages/zh-CN.json')) as Record<string, string>;
  const hook = readStripped('src/pages/preview/useVideoExport.ts');

  it('失败文案全走 i18n：域层只回失败档，不产出用户可见文字', () => {
    // 死掉的 reason 文案（无处显示、还带术语）与直投 UI 的 err.message 一起退役
    expect(exportVideo).not.toMatch(/unsupportedDetail/);
    expect(exportVideo).not.toMatch(/err\.message/);
    expect(exportVideo).toMatch(/failure: 'assets'/);
    expect(exportVideo).toMatch(/failure: 'unknown', container: target\.container/);
    expect(zh['preview.video.export.failedAssets']).toBeTruthy();
    expect(hook).toMatch(/preview\.video\.export\.failedAssets/);
    expect(hook).not.toMatch(/outcome\.detail/);
  });

  it('静音导出不占说明行：没有音轨，MP4 兼容性警告是假命题（探到 null ≠ 本机没有 AAC）', () => {
    expect(control).toMatch(/outcomeNote\(resolvedSupport, probing, spec\.container, spec\.muted\)/);
    expect(control).toMatch(/if \(muted\) return null;/);
  });

  it('文件名换算只有一份：生产路径走 exportSpec 的 videoExportBasename（单测钉的那份是活的）', () => {
    expect(exportVideo).toMatch(/videoExportBasename\(req\.suggestedBaseName, spec\.extension\)/);
    expect(exportVideo).not.toMatch(/suggestedName: `\$\{req\.suggestedBaseName\}/);
  });
});

describe('07 · 走实时录制的那条路没有回来（离线逐帧是主路）', () => {
  it('encode/ 里没有 MediaRecorder / captureStream', () => {
    const src = encodeFiles().map((rel) => readStripped(rel)).join('\n');
    expect(src).not.toMatch(/MediaRecorder/);
    expect(src).not.toMatch(/captureStream/);
  });

  it('扫描没扫空（免得文件改名后静默放行）', () => {
    expect(encodeFiles().length).toBeGreaterThanOrEqual(5);
    expect(frameDriver.length).toBeGreaterThan(500);
    expect(exportVideo.length).toBeGreaterThan(500);
  });
});

// 30：导出物最前面多一段**纯前置**开场（6.75s，票 74 起后接前导补偿）。这几条盯的是"接线"，观感归原型目视验收。
// 50：堆叠缓出（定案 A 轻推）只动**垫层厚度**，不改版式几何、不改字体
describe('50 · Opening 堆叠 A 轻推', () => {
  const frame = readStripped('src/preview/video/opening/openingFrame.ts');

  it('frameDriver 把开场秒喂给 drawOpeningFrameAt（两处：①② 整屏画 / ③ 淡出叠画）', () => {
    const calls = frameDriver.match(
      /drawOpeningFrameAt\(ctx, geometry\.width, geometry\.height, req\.opening!, openingAlphaAt\(t\), t\)/g,
    );
    expect(calls).toHaveLength(2);
  });

  it('缓出只缩放垫层露出厚度；封面 / 白条 / 文字全按原几何画', () => {
    // 票 50 的轻推：露出厚度 = `stackD × 缓出进度`，垫层起点/时长/距离可由调用方覆盖（缺省 = 定稿）
    expect(frame).toMatch(/const stackD = Math\.round\(m\.stackD \* openingStackDriftAt\(seconds, stack\)\)/);
    expect(frame).toMatch(/openingStackMetrics\(w, h, input\.items, creditLines\.length, stack\.distance\)/);
    expect(frame).toMatch(/drawSquareCover\(ctx, cover, m\.coverX, m\.top, m\.cover\)/);
    expect(frame).not.toMatch(/openingStackDriftAt\(seconds, stack\) \* m\.(top|cover)/);
  });

  it('缺省 = 已推完（单测 / 定格帧看最终版式，不必模拟入场）', () => {
    expect(frame).toMatch(/seconds: number = Number\.POSITIVE_INFINITY/);
  });
});

describe('30 · 视频开场是纯前置段（不占谱面时间、不与前奏重叠）', () => {
  it('时间轴总长 = 开场 + 前导 + 谱面 + 末击尾段 + 结尾（关掉开场仍有前导）', () => {
    // 52 起再叠一段结尾（关掉时 endingSeconds = 0，公式不变）；74 起加 leadIn；75 起加 tail
    expect(exportVideo).toMatch(/buildExportTimeline\(\{/);
    expect(exportVideo).toMatch(/chartDurationSeconds: req\.durationSeconds/);
    expect(exportVideo).toMatch(/req\.opening \? OPENING_SECONDS : 0/);
  });

  it('音轨：轨长带上开场 + 前导 + 末击尾段、BGM 与键音整体 + simStartSeconds', () => {
    expect(exportVideo).toMatch(/openingSeconds,/);
    expect(exportVideo).toMatch(/simStartSeconds,/);
    expect(exportVideo).toMatch(/chartTailSeconds,/);
    // 52 起尾部再接一段静音（结尾段），轨长与视频等长
    expect(renderAudio).toMatch(
      /audioFramesFor\(req\.durationSeconds \+ chartTail \+ offset \+ endingSeconds, sampleRate\)/,
    );
    expect(renderAudio).toMatch(/src\.start\(offset\)/);
    expect(renderAudio).toMatch(/const at = evt\.time \+ offset/);
  });

  it('键音的过滤仍按**谱面时间**判（票 75 起右端点 = D + tail，末拍必发声）', () => {
    expect(renderAudio).toMatch(/const chartEndSeconds = req\.durationSeconds \+ chartTail/);
    expect(renderAudio).toMatch(/evt\.time > chartEndSeconds/);
    expect(renderAudio).not.toMatch(/evt\.time >= req\.durationSeconds/);
    expect(renderAudio).not.toMatch(/evt\.time \+ offset >= req\.durationSeconds \+ offset/);
  });

  it('开场段的画面由 opening/ 那一层画（encode/ 不自己画装饰 / 白条 / 文字）', () => {
    const src = encodeFiles().map((rel) => readStripped(rel)).join('\n');
    expect(src).not.toMatch(/drawOpeningDecor\(/);
    expect(frameDriver).toMatch(/drawOpeningFrameAt\(/);
    // 开场段不进 drawSimFrameAt（负秒下它会画出正在接近的音符 / 带体）
    expect(frameDriver).toMatch(/openingSegmentAt\(t\)/);
  });
});

describe('74 · 开头前导补偿（lead-in）', () => {
  it('总长 = 开场 + leadIn + 谱面 + 末击尾段 + 结尾；谱面 0 秒落在 simStartSeconds', () => {
    expect(exportSpec).toMatch(/export const LEAD_IN_CAP_SECONDS = 2/);
    expect(exportSpec).toMatch(/export function leadInSeconds\(/);
    expect(exportVideo).toMatch(/const leadIn = leadInSeconds\(/);
    // T 必须由谱面速度档算出来，不写死某一档的秒数
    expect(exportVideo).toMatch(
      /leadInSeconds\(\{ approachS: approachSeconds\(req\.scene\.noteSpeed\) \}, EXPORT_FPS\)/,
    );
    expect(exportVideo).toMatch(/buildExportTimeline\(\{/);
    expect(exportVideo).toMatch(/leadIn,/);
    expect(exportVideo).toMatch(/simStartSeconds: timeline\.simStartSeconds/);
  });

  it('出帧：谱面秒 = t − simStartSeconds（开场 ④ 之后与关开场时都从负秒起）', () => {
    expect(frameDriver).toMatch(
      /const simStartSeconds = Math\.max\(0, timeline\.simStartSeconds\)/,
    );
    expect(frameDriver).toMatch(/drawSimFrameAt\(ctx, input, t - simStartSeconds, \{ noteAlpha, hudAlpha \}\)/);
    expect(frameDriver).toMatch(/const seg = req\.opening \? openingSegmentAt\(t\) : 'sim'/);
    expect(frameDriver).toMatch(/const endingAt = timeline\.endingAt/);
    // 票 75：总长含 tail ⇒ chartSeconds = D + tail，结尾舞台各层按既有窗口自然判空
    expect(frameDriver).toMatch(/seconds: chartSeconds/);
  });

  it('音轨：BGM / 键音 / 轨长都按 simStartSeconds 后移；结尾 SE 落在新 endingAt', () => {
    expect(renderAudio).toMatch(/const offset = Number\.isFinite\(req\.simStartSeconds\)/);
    expect(exportVideo).toMatch(/openingSfxCues\(openingSeconds\)/);
    expect(exportVideo).toMatch(/endingSfxCues\(timeline\.endingAt, req\.ending\.stamp\)/);
  });

  it('票 93 · 两端游戏音效由 sfx 开关 gate（缺省 / 非 false 视为开）', () => {
    expect(exportVideo).toMatch(/req\.opening && req\.opening\.sfx !== false/);
    expect(exportVideo).toMatch(/req\.ending && req\.ending\.sfx !== false/);
  });

  it('开场四段仍不进 drawSimFrameAt（干净场地口径不变）', () => {
    expect(frameDriver).toMatch(/openingSegmentAt\(t\)/);
    expect(frameDriver).toMatch(/drawOpeningFieldBackground\(/);
    expect(frameDriver).toMatch(/drawOpeningTrack\(/);
  });

  it('票 74 回修 · 低速档前导给音符层 0.25s 淡入（不增长时长）', () => {
    expect(exportSpec).toMatch(/export const LEAD_IN_NOTE_FADE_FRAMES = 15/);
    expect(exportSpec).toMatch(/export function leadInNoteAlphaAt\(/);
    expect(frameDriver).toMatch(/leadInNoteAlphaAt\(/);
    expect(frameDriver).toMatch(/t < simStartSeconds\s*\?/);
    expect(simField).toMatch(/noteAlpha\?: number/);
    expect(simField).toMatch(/drawBands\(ctx, input, seconds, noteAlpha, layers\?\.bandRenderer\)/);
    expect(simField).toMatch(/const alpha = clamp01\(scene\.slideOpacity\) \* noteAlpha/);
    expect(simField).toMatch(/ctx\.globalAlpha = noteAlpha/);
  });
});

// 75：末击贴 D 时，旧时间线把「Δ=0 的音符 + 命中特效 + 按住环」冻结在结算下，
// 末拍键音还被 `evt.time >= D` 吞掉。锁的是 tail 的唯一入口与四处接线。
describe('75 · 末击收尾补偿（tail）与结算画面残留', () => {
  it('life / 公式只在 exportSpec 定义一次；endingAt 与总长都由 tail 派生', () => {
    expect(exportSpec).toMatch(
      /export const ENDING_HIT_LIFE_SECONDS = Math\.max\(SIM_SPRITE_EFFECT_DURATION, SIM_JUDGE\.life\)/,
    );
    expect(exportSpec).toMatch(/export function lastHitSeconds\(/);
    expect(exportSpec).toMatch(/export function endingTailSeconds\(/);
    expect(exportVideo).toMatch(
      /const chartTailSeconds = endingTailSeconds\(chart, req\.durationSeconds, EXPORT_FPS\)/,
    );
    expect(exportVideo).toMatch(/buildExportTimeline\(\{/);
    expect(exportVideo).toMatch(/chartDurationSeconds: req\.durationSeconds/);
    expect(exportVideo).toMatch(/chartTailSeconds,/);
    expect(frameDriver).toMatch(/const endingAt = timeline\.endingAt/);
    expect(frameDriver).not.toMatch(/timeline\.durationSeconds - simStartSeconds/);
  });

  it('尾段沿用同一条 seconds = t − simStart（帧循环不新增分支），结尾 SE 落在结算第一帧', () => {
    expect(frameDriver).toMatch(/drawSimFrameAt\(ctx, input, t - simStartSeconds, \{ noteAlpha, hudAlpha \}\)/);
    expect(frameDriver).toMatch(/t >= endingAt/);
    expect(exportVideo).toMatch(/endingSfxCues\(timeline\.endingAt, req\.ending\.stamp\)/);
    expect(renderAudio).toMatch(/const chartTail = Number\.isFinite\(req\.chartTailSeconds\)/);
    expect(renderAudio).toMatch(/const chartEndSeconds = req\.durationSeconds \+ chartTail/);
  });

  it('结尾舞台固定秒 = D + tail；不给 SimFrameLayers 加 notes / effects alpha，三段 7.5s 不动', () => {
    expect(frameDriver).toMatch(/seconds: chartSeconds/);
    expect(simField).not.toMatch(/notesAlpha|effectsAlpha|effectAlpha\?: number/);
    expect(endingFrame).toMatch(/drawSimFrameAt\(ctx, frame, stage\.seconds, \{/);
    expect(endingSpec).toMatch(
      /ENDING_SECONDS = ENDING_SPEC\.stampDur \+ ENDING_SPEC\.transDur \+ ENDING_SPEC\.resultDur/,
    );
  });
});

// 67：audio 段曾经零检查点 + 长任务不让出主线程，点取消要等到下一个阶段才生效。
describe('67 · 取消在合成声音阶段就能生效（不拖到下一阶段）', () => {
  const zh = JSON.parse(readSource('src/i18n/messages/zh-CN.json')) as Record<string, string>;
  const en = JSON.parse(readSource('src/i18n/messages/en.json')) as Record<string, string>;
  const hook = readStripped('src/pages/preview/useVideoExport.ts');
  const run = exportVideo.slice(exportVideo.indexOf('export async function runVideoExport'));

  it('点了取消当帧有反馈：两种语言都有文案，进度卡换文案并锁住取消钮', () => {
    expect(zh['preview.video.export.cancelling']).toBeTruthy();
    expect(en['preview.video.export.cancelling']).toBeTruthy();
    expect(control).toMatch(/cancelling \? t\('preview\.video\.export\.cancelling'\) : phaseText\(progress\)/);
    expect(control).toMatch(/disabled=\{cancelling\}/);
    expect(page).toMatch(/cancelling=\{videoExport\.cancelling\}/);
    expect(hook).toMatch(/setCancelling\(true\)/);
  });

  it('离线音轨收取消信号：键音循环分批让出，等渲染时轮询取消', () => {
    expect(renderAudio).toMatch(/yieldToMainThread\(\)/);
    expect(renderAudio).toMatch(/from '\.\.\/\.\.\/static\/exportPanels'/);
    expect(renderAudio).toMatch(/Promise\.race\(\[/);
    expect(exportVideo).toMatch(/isCancelled: req\.isCancelled,/);
    expect(exportVideo).toMatch(/rendered === AUDIO_TRACK_CANCELLED \|\| cancelled\(\)/);
  });

  it('audio 段前后都有取消检查点，且上报进度后先让出一拍再干同步长活', () => {
    const targetIdx = run.indexOf('await resolveTarget(');
    const audioIdx = run.indexOf("phase: 'audio'");
    const renderIdx = run.indexOf('await renderAudioTrack(');
    const sinkIdx = run.indexOf('await createVideoSink(');
    const framesIdx = run.indexOf('driveExportFrames(');
    expect(targetIdx).toBeGreaterThan(-1);
    expect(audioIdx).toBeGreaterThan(targetIdx);
    expect(renderIdx).toBeGreaterThan(audioIdx);
    expect(sinkIdx).toBeGreaterThan(renderIdx);
    expect(framesIdx).toBeGreaterThan(sinkIdx);
    // 探完编码器 → 报 audio 之间也有一次，别把取消拖进下一段
    expect(run.slice(targetIdx, audioIdx)).toMatch(/cancelled\(\)/);
    const audioSegment = run.slice(audioIdx, renderIdx);
    expect(audioSegment).toMatch(/yieldToMainThread\(\)/);
    expect(audioSegment.match(/cancelled\(\)/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(run.slice(renderIdx, sinkIdx)).toMatch(/cancelled\(\)/);
    expect(run.slice(sinkIdx, framesIdx)).toMatch(/cancelled\(\)/);
  });
});

// 94：长谱的键音节点一次性全建进同一个 `OfflineAudioContext` ⇒ 成本 ≈ 渲染时长 × 节点数（O(n²)），
// 且这一段零进度。修法 = A（`suspend()` 窗口化），这里锁「窗口调度 + audio 段进度」的接线事实。
describe('94 · audio 阶段窗口调度与进度', () => {
  const zh = JSON.parse(readSource('src/i18n/messages/zh-CN.json')) as Record<string, string>;
  const en = JSON.parse(readSource('src/i18n/messages/en.json')) as Record<string, string>;
  const hook = readStripped('src/pages/preview/useVideoExport.ts');
  const run = exportVideo.slice(exportVideo.indexOf('export async function runVideoExport'));

  it('窗口长度 W = 10s；只有 suspend() 可用时才窗口化，缺失回落一次性调度', () => {
    expect(renderAudio).toMatch(/export const AUDIO_SCHEDULE_WINDOW_SECONDS = 10;/);
    expect(renderAudio).toMatch(/typeof ctx\.suspend === 'function'/);
    expect(renderAudio).toMatch(/ctx\.suspend\(suspendAt\)/);
    expect(renderAudio).toMatch(/ctx\.resume\(\)/);
    // 挂起时刻按 render quantum 量化（同帧两次挂起会抛 InvalidStateError）
    expect(renderAudio).toMatch(/RENDER_QUANTUM_FRAMES = 128/);
    // 回落路径仍是「一次性摆完再渲染」（测试替身 / Firefox 全系）
    expect(renderAudio).toMatch(/scheduleWindow\(0, Number\.POSITIVE_INFINITY\)/);
  });

  it('进度上报：audio 段早于 frames，且不挪用 frame / totalFrames 的帧语义', () => {
    const audioIdx = run.indexOf("phase: 'audio'");
    const framesIdx = run.indexOf("phase: 'frames'");
    const renderIdx = run.indexOf('await renderAudioTrack(');
    expect(audioIdx).toBeGreaterThan(-1);
    expect(renderIdx).toBeGreaterThan(audioIdx);
    expect(framesIdx).toBeGreaterThan(renderIdx);
    // 窗口调度带来的阶段内进度走 done / total（秒），不写进 frame / totalFrames
    expect(run).toMatch(/onProgress: \(doneSeconds, totalSeconds\) => \{/);
    expect(run).toMatch(/done: doneSeconds/);
    expect(run).toMatch(/total: totalSeconds/);
    expect(exportVideo).toMatch(/done\?: number;/);
    expect(exportVideo).toMatch(/total\?: number;/);
    // 初始 audio 上报仍是帧语义（0 / 帧总数），保持既有位形
    expect(run).toMatch(/phase: 'audio', frame: 0, totalFrames: timeline\.frameCount/);
  });

  it('卡片在 audio 阶段按 done / total 画进度条（不再只有一行静态文案）', () => {
    expect(control).toMatch(/progress\.phase === 'audio'/);
    expect(control).toMatch(/max=\{progress\.total\}/);
    expect(control).toMatch(/value=\{progress\.done \?\? 0\}/);
    // 没有阶段内进度（旧调用方）时不画进度条
    expect(control).toMatch(/\(progress\.total \?\? 0\) > 0/);
  });

  it('不需要新的用户文案：audio 阶段沿用既有键（中英齐全）', () => {
    expect(zh['preview.video.export.phase.audio']).toBeTruthy();
    expect(en['preview.video.export.phase.audio']).toBeTruthy();
  });

  it('hook 的初始进度保持 { phase: assets, frame: 0, totalFrames: 0 }（新字段可选）', () => {
    expect(hook).toMatch(/phase: 'assets', frame: 0, totalFrames: 0/);
  });
});

// 94 · 阶段 2：尾段反馈（`audioEncode` 进度 + `saving` 阶段）。
// 锁测第 6–7 条：编码回调的接线、保存阶段的时序、卡片与 i18n。
// 阶段 3 的 `frames` ETA 已按 2026-12-04 真机反馈（数字闪烁 + 挤坏一行布局）整块移除，不再锁。
describe('94 · audioEncode 进度 / saving 阶段', () => {
  const zh = JSON.parse(readSource('src/i18n/messages/zh-CN.json')) as Record<string, string>;
  const en = JSON.parse(readSource('src/i18n/messages/en.json')) as Record<string, string>;
  const run = exportVideo.slice(exportVideo.indexOf('export async function runVideoExport'));

  it('muxer.addAudio 每约 1% 回调一次（已编码采样 / 总采样），终值必报', () => {
    expect(muxer).toMatch(/onProgress\?: \(doneSamples: number, totalSamples: number\) => void/);
    expect(muxer).toMatch(/Math\.ceil\(totalSamples \/ 100\)/);
    expect(muxer).toMatch(/doneSamples === totalSamples/);
    expect(muxer).toMatch(/onProgress\(doneSamples, totalSamples\)/);
  });

  it('audioEncode 带上 done / total；先报阶段名再喂 addAudio（既有位形不回退）', () => {
    const encodeIdx = run.indexOf("phase: 'audioEncode'");
    const addAudioIdx = run.indexOf('await sink.addAudio(');
    expect(encodeIdx).toBeGreaterThan(-1);
    expect(addAudioIdx).toBeGreaterThan(encodeIdx);
    expect(run).toMatch(/done: doneSamples/);
    expect(run).toMatch(/total: totalSamples/);
  });

  it('saving 在 finish 之后、saveBinaryAs 之前上报；前五段顺序不变', () => {
    expect(exportVideo).toMatch(
      /export type VideoExportPhase = 'assets' \| 'audio' \| 'audioEncode' \| 'frames' \| 'muxing' \| 'saving'/,
    );
    const muxingIdx = run.indexOf("phase: 'muxing'");
    const finishIdx = run.indexOf('await sink.finish()');
    const savingIdx = run.indexOf("phase: 'saving'");
    const saveIdx = run.indexOf('await saveBinaryAs(');
    expect(muxingIdx).toBeGreaterThan(-1);
    expect(finishIdx).toBeGreaterThan(muxingIdx);
    expect(savingIdx).toBeGreaterThan(finishIdx);
    expect(saveIdx).toBeGreaterThan(savingIdx);
  });

  it('卡片在 audioEncode 阶段画进度条；saving 文案中英齐全', () => {
    expect(control).toMatch(/progress\.phase === 'audio' \|\| progress\.phase === 'audioEncode'/);
    expect(zh['preview.video.export.phase.saving']).toBeTruthy();
    expect(en['preview.video.export.phase.saving']).toBeTruthy();
  });
});

// 53：离线音轨渲染的异常不能越过域层冒到页面 hook（用户现场那条 InvalidStateError
// 就是从 `runVideoExport` 逃出去的，进度卡只剩页面那条通用 catch）。
describe('53 · 音轨渲染的失败口径', () => {
  it('`renderAudioTrack` 包在 try 里，失败走域层 failure: unknown', () => {
    const at = exportVideo.indexOf('await renderAudioTrack({');
    expect(at).toBeGreaterThan(-1);
    // 用索引切块，不锁字符距离（加注释不该变红）
    const open = exportVideo.lastIndexOf('try {', at);
    const close = exportVideo.indexOf('catch (err)', at);
    expect(open).toBeGreaterThan(-1);
    expect(close).toBeGreaterThan(at);
    expect(exportVideo.slice(open, close)).toContain('await renderAudioTrack({');
    // catch 块（到建 sink 为止）里要落日志并回同一失败档
    const blockEnd = exportVideo.indexOf('sink = await createVideoSink', close);
    expect(blockEnd).toBeGreaterThan(close);
    const catchBlock = exportVideo.slice(close, blockEnd);
    expect(catchBlock).toMatch(/logger\.error\('\[preview\]', '导出音轨失败', err\)/);
    expect(catchBlock).toMatch(/failure: 'unknown'/);
  });
});

// 票 76：跨段 HUD 时序落生产后，默认档必须与原型第四版快照逐项同值，
// 且「分数条与生命条显示」这一枚总开关仍同时管住两条出帧路径。
describe('76 · 跨段 HUD：生产默认档 = 原型第四版快照', () => {
  it('入场 / 退场时长同名同值；锚点只留在原型调参 UI（原型调完改生产时别只改一边）', () => {
    expect(exportSpec).toMatch(/inOffset: -2/);
    expect(exportSpec).toMatch(/inDur: 1/);
    expect(exportSpec).toMatch(/outOffset: 0/);
    expect(exportSpec).toMatch(/outDur: 0\.34/);
    // 生产不再复制黑幕 / 结算入场比例，也不暴露用不到的锚点表
    expect(exportSpec).not.toMatch(/curtainFull|settlementIn|videoHudAnchorTimes/);
  });

  it('showGameUi 总开关同时管住 drawSimFrameAt 与跨段独立层两条路径', () => {
    expect(simField).toMatch(/if \(layers\?\.hud !== false && showGameUi\)/);
    expect(simField).toMatch(/if \(\(input\.scene\.showGameUi \?\? true\) === false\) return/);
    expect(simField).toMatch(/hudAlpha\?: number/);
  });

  it('结尾舞台仍传 hud:false；HUD 只由独立层在舞台与烟花之间画一次', () => {
    expect(endingFrame).toMatch(/hud: false,/);
    expect(endingFrame).toMatch(/hud\?\.\(ctx, w, h\)/);
    expect(frameDriver).toMatch(/drawHudLayer\(hudCtx, chartSeconds, hudAlpha, t - simStartSeconds\)/);
  });
});

describe('票 76 回修 · SS+ 星点续动到分数条消失', () => {
  it('结尾段仍喂内容秒 chartSeconds，另把未钳的连续秒当相位时钟传进独立层', () => {
    expect(frameDriver).toMatch(/drawHudLayer\(hudCtx, chartSeconds, hudAlpha, t - simStartSeconds\)/);
    expect(frameDriver).toMatch(/const hudSeconds = Math\.max\(-leadIn, Math\.min\(chartSeconds, seconds\)\)/);
    expect(frameDriver).toMatch(/flowSeconds\?: number/);
    expect(frameDriver).toMatch(/drawSimHudLayer\(hudCtx, input, hudSeconds, alpha, flowSeconds \?\? hudSeconds\)/);
    // 开场两支不传 flowSeconds
    expect((frameDriver.match(/drawHudLayer\(ctx, t - simStartSeconds, hudAlpha\)/g) ?? []).length).toBe(2);
  });

  it('相位时钟沿 drawSimHudLayer → drawTopBar → drawScoreBox → drawStarFlow 单走一条线', () => {
    expect(simField).toMatch(/flowSeconds: number = seconds/);
    expect(simField).toMatch(/drawScoreBox\(ctx, hud, s, flowSeconds, score, inc/);
    expect(simField).toMatch(/drawStarFlow\(ctx, hud\.starFlow, band, fillW, flowSeconds, s, alpha\)/);
    expect(simField).toMatch(/const phase = \(flowSeconds \* speed \* SIM_HUD\.starSpeed \+ i \/ n\) % 1/);
    // 内容秒不被相位时钟带跑
    expect(simField).toMatch(/const score = scoreAt\(chart, seconds\)/);
    expect(simField).toMatch(/plusAgesAt\(chart, seconds, SIM_HUD\.plusDur\)/);
  });
});

// 97：页面在切页 / 换背景时会 close 自定义表演背景位图；导出必须在点击开始时自持一份快照，
// 并在出帧结束立即释放（不陪跑 muxing / saving 的峰值段）。
describe('97 · 自定义表演背景快照归导出所有', () => {
  const hook = readStripped('src/pages/preview/useVideoExport.ts');
  const run = exportVideo.slice(exportVideo.indexOf('export async function runVideoExport'));

  it('点击开始那一刻（waitForPaint 之前）克隆，并把快照 scene 交给域层', () => {
    const snapIdx = hook.indexOf('await snapshotLiveBg(');
    const paintIdx = hook.indexOf('await waitForPaint()');
    expect(snapIdx).toBeGreaterThan(-1);
    expect(paintIdx).toBeGreaterThan(snapIdx);
    expect(hook).toMatch(
      /const exportScene = snapshot \? \{ \.\.\.args\.scene, customLiveBg: snapshot \} : args\.scene;/,
    );
    expect(hook).toMatch(/scene: exportScene,/);
  });

  it('释放交给域层，页面 finally 幂等兜底（域层先关也不会二次 close）', () => {
    expect(exportVideo).toMatch(/releaseLiveBg\?: \(\) => void;/);
    expect(hook).toMatch(/releaseLiveBg: releaseSnapshot,/);
    expect(hook).toMatch(/if \(snapshotReleased\) return;/);
    expect(hook).toMatch(/finally \{\s*releaseLiveBg\?\.\(\);/);
  });

  it('快照在帧循环结束后释放，异常退出也释放（票 98：音轨编码已前移，取消路径也要放）', () => {
    const encodeIdx = run.indexOf("phase: 'audioEncode'");
    const framesIdx = run.indexOf('const driven = await driveExportFrames(');
    // 正常路径：出帧结束后那一条（不是音轨编码期间取消的早退路径）
    const releaseIdx = run.indexOf('req.releaseLiveBg?.()', framesIdx);
    expect(encodeIdx).toBeGreaterThan(-1);
    expect(framesIdx).toBeGreaterThan(encodeIdx);
    expect(releaseIdx).toBeGreaterThan(framesIdx);
    // 音轨编码期间取消：在出帧之前就要释放（幂等，页面 finally 另有兜底）
    const earlyReleaseIdx = run.indexOf('req.releaseLiveBg?.()');
    expect(earlyReleaseIdx).toBeGreaterThan(encodeIdx);
    expect(earlyReleaseIdx).toBeLessThan(framesIdx);
    // 外层 catch 兜住出帧中抛错：最后一条 release 落在那儿
    const catchIdx = run.lastIndexOf('} catch (err) {');
    expect(catchIdx).toBeGreaterThan(releaseIdx);
    expect(run.slice(catchIdx)).toMatch(/req\.releaseLiveBg\?\.\(\);/);
  });

  it('域层不自己做第二份快照：素材就用 scene 里换进来的那一份', () => {
    expect(exportVideo).toMatch(/customLiveBg: req\.scene\.customLiveBg \?\? null/);
    expect(exportVideo).not.toMatch(/snapshotLiveBg/);
  });
});

// 98：WebM 有声在出帧后才 addAudio ⇒ webm-muxer 把全片视频块压进 `_videoChunkQueue`
// （10 分钟 1080p ≈ 1 GB）。修法（方案 C）：audioEncode 前移到 frames 前；
// muxer 内部暂存编码后的音频块，出帧时按视频时间戳交错送入封装。
describe('98 · 音轨编码前移 + 出帧期音频交错', () => {
  const run = exportVideo.slice(exportVideo.indexOf('export async function runVideoExport'));

  it('audioEncode / addAudio / track = null 都在 driveExportFrames 之前', () => {
    const encodeIdx = run.indexOf("phase: 'audioEncode'");
    const addAudioIdx = run.indexOf('await sink.addAudio(');
    const releaseIdx = run.indexOf('track = null');
    const framesIdx = run.indexOf('const driven = await driveExportFrames(');
    expect(encodeIdx).toBeGreaterThan(-1);
    expect(addAudioIdx).toBeGreaterThan(encodeIdx);
    expect(releaseIdx).toBeGreaterThan(addAudioIdx);
    expect(framesIdx).toBeGreaterThan(releaseIdx);
  });

  it('音轨编码期间取消：释放快照、abort sink、清 .part', () => {
    const addAudioIdx = run.indexOf('await sink.addAudio(');
    const framesIdx = run.indexOf('const driven = await driveExportFrames(');
    const segment = run.slice(addAudioIdx, framesIdx);
    expect(segment).toMatch(/cancelled\(\)/);
    expect(segment).toMatch(/req\.releaseLiveBg\?\.\(\)/);
    expect(segment).toMatch(/sink\.abort\(\)/);
    expect(segment).toMatch(/await discardWriter\(\)/);
  });
});

// 96：10 分钟 1080p（~1 GB）末段白屏 = `AudioBuffer` 未释放 + `fastStart:'in-memory'` +
// `ArrayBufferTarget` 2× 扩容 + 整块 IPC 四层叠加。这里只锁「不再把成片压回渲染进程内存」的
// 接线事实；字节正确性与会话行为归 MuxerStreamOptions / MuxerStreamBytes / VideoFileWriter /
// PreviewVideoStream 四个行为测。
describe('96 · 长谱末段：流式封装 + 流式落盘', () => {
  const run = exportVideo.slice(exportVideo.indexOf('export async function runVideoExport'));
  const writerSrc = readStripped('src/preview/video/encode/videoFileWriter.ts');
  const preload = readStripped('electron/preload.js');
  const bridge = readStripped('src/app/electronBridge.ts');
  const previewExport = readStripped('electron/assets/previewExport.cjs');
  const saveDialog = readStripped('electron/foundation/saveDialog.cjs');

  it('音频编码完立刻释放 AudioBuffer（10 分钟轨 ~237 MB 不陪跑 finish / 保存峰值段）', () => {
    const addAudioIdx = exportVideo.indexOf('await sink.addAudio(');
    const releaseIdx = exportVideo.indexOf('track = null');
    const finishIdx = exportVideo.indexOf('await sink.finish()');
    expect(addAudioIdx).toBeGreaterThan(-1);
    expect(releaseIdx).toBeGreaterThan(addAudioIdx);
    expect(finishIdx).toBeGreaterThan(releaseIdx);
  });

  it('mp4 流式改用 StreamTarget(chunked) + fastStart 对象模式（带安全余量），不再 in-memory', () => {
    expect(muxer).toMatch(/new mod\.StreamTarget\(\{/);
    expect(muxer).toMatch(/chunked: true/);
    expect(muxer).toMatch(/fastStart = streaming/);
    expect(muxer).toMatch(/expectedVideoChunks: chunkBudget\(streaming\.expectedVideoChunks\)/);
    // 估小会令 finalize 的 free(mdatPos - pos) 变负：10% + 64 的余量只有这一处
    expect(muxer).toMatch(/Math\.ceil\(\(n \* 11\) \/ 10\) \+ 64/);
  });

  it('streaming 是可选项：不传就保持 ArrayBufferTarget + in-memory（既有单测 / 浏览器兜底零破坏）', () => {
    expect(muxer).toMatch(/new mod\.ArrayBufferTarget\(\)/);
    expect(muxer).toMatch(/fastStart = streaming[\s\S]{0,500}: 'in-memory'/);
  });

  it('exportVideo：开跑前 open（保存框此时弹、取消直接收场；打不开是落盘档），无则回落内存', () => {
    // 2026-12-05 真机复盘：临时文件从 %TEMP% 挪到目标目录旁的 .part —— open 必须带文件名 / mime
    expect(exportVideo).toMatch(/openVideoFileWriter\(\{ suggestedName, mime: spec\.mime \}\)/);
    expect(exportVideo).toMatch(/opened\.status === 'cancelled'[\s\S]{0,160}cancelled: true/);
    expect(exportVideo).toMatch(/opened\.status === 'writer'/);
    expect(exportVideo).toMatch(/openVideoFileWriter\([\s\S]{0,400}failure: 'save'/);
    expect(exportVideo).toMatch(/streaming: writer/);
    expect(exportVideo).toMatch(/onData: \(data, position\) => writer\.write\(data, position\)/);
    expect(exportVideo).toMatch(/drain: \(\) => writer\.drain\(\)/);
    // 顺序：finish（含最后一片落盘）→ saving 上报 → writer.save（commit 只改名，不再弹框）
    expect(exportVideo.indexOf('await sink.finish()')).toBeLessThan(exportVideo.indexOf("phase: 'saving'"));
    expect(exportVideo.indexOf("phase: 'saving'")).toBeLessThan(exportVideo.indexOf('await writer.save('));
  });

  it('保存框在音轨渲染之前就弹（不等到「正在合成声音…」结束才问存哪里）', () => {
    const openIdx = run.indexOf('await openVideoFileWriter(');
    const audioIdx = run.indexOf("phase: 'audio'");
    const renderIdx = run.indexOf('await renderAudioTrack(');
    expect(openIdx).toBeGreaterThan(-1);
    expect(openIdx).toBeLessThan(audioIdx);
    expect(openIdx).toBeLessThan(renderIdx);
    // 音轨阶段每条早退（取消 / 失败）都先清 `.part`，别把刚建的临时文件留到用户目录里
    const audioSegment = run.slice(audioIdx, run.indexOf('// ---------------- 编码 + 逐帧出帧 ----------------'));
    expect(audioSegment.match(/await discardWriter\(\)/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
  });

  it('取消 / 失败都清临时资源（不在目标目录留上 GB 的 .part 孤儿）', () => {
    expect(exportVideo).toMatch(/const discardWriter = async/);
    expect(run.match(/await discardWriter\(\)/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
    expect(exportVideo).toMatch(/err instanceof VideoWriteError[\s\S]{0,160}failure: 'save'/);
  });

  it('写入器按视图复制分片（subarray 的 byteOffset 非 0 时严禁读 data.buffer）', () => {
    expect(writerSrc).toMatch(/data\.slice\(\)/);
    expect(writerSrc).not.toMatch(/data\.buffer/);
    expect(writerSrc).toMatch(/class WriteQueue/);
  });

  it('浏览器：OPFS 随机位置写 + 复用 03 的下载动作；下载后只 revoke，残留在下次打开时过期清扫', () => {
    expect(writerSrc).toMatch(/navigator\.storage/);
    expect(writerSrc).toContain("getDirectoryHandle('video-export', { create: true })");
    // 下载动作只有 saveBinary 一份（`<a download>` + createObjectURL）
    expect(writerSrc).toMatch(/from '\.\.\/\.\.\/static\/saveBinary'/);
    expect(writerSrc).toMatch(/downloadBlob\(req\.suggestedName, file, OPFS_URL_REVOKE_DELAY_MS\)/);
    expect(writerSrc).toMatch(/OPFS_STALE_EXPORT_MS/);
    expect(writerSrc).toMatch(/lastModified/);
    expect(writerSrc).toMatch(/removeEntry/);
    // 下载后不能定时删源文件：旧常量必须已移除，只保留 URL revoke
    expect(writerSrc).not.toContain('OPFS_CLEANUP_DELAY_MS');
    expect(writerSrc).toMatch(/status: 'unavailable'/);
  });

  it('Electron 桥：preload 四条会话通道 + 桥类型可选（老 preload 没有就回落）', () => {
    for (const name of ['openVideoStream', 'writeVideoStream', 'commitVideoStream', 'abortVideoStream']) {
      expect(preload).toContain(`ipcRenderer.invoke('preview:${name}'`);
    }
    expect(bridge).toContain('openVideoStream?(payload: PreviewVideoStreamStart): Promise<PreviewVideoStreamOpen>');
    expect(bridge).toContain("export type PreviewVideoStreamOpen = { sessionId: string } | { cancelled: true }");
    expect(bridge).toMatch(/abortVideoStream\?\(sessionId: string\)/);
  });

  it('主进程：open 先注册会话再弹保存框、写目标旁的 .part，commit 原子改名；崩溃 / 刷新 / 退出清理', () => {
    // 2026-12-05：不再用 %TEMP%（C 盘只剩 ~1.4 GB 时 1 GB 成片 ENOSPC）
    expect(main).not.toContain("tempDir: () => app.getPath('temp')");
    expect(previewExport).toMatch(/ipcMain\.handle\('preview:openVideoStream'/);
    expect(previewExport).toMatch(/ipcMain\.handle\('preview:writeVideoStream'/);
    expect(previewExport).toMatch(/ipcMain\.handle\('preview:commitVideoStream'/);
    expect(previewExport).toMatch(/ipcMain\.handle\('preview:abortVideoStream'/);
    // open：先建会话、挂 watcher，再弹保存框（弹框期间崩溃 / 重载也要能清）
    expect(previewExport).toContain('watchSender(event && event.sender, session)');
    expect(previewExport.indexOf('watchSender(event && event.sender, session)'))
      .toBeLessThan(previewExport.indexOf('await promptSaveDialog('));
    // open：取消不建文件 → `.part` 与目标同目录
    expect(previewExport).toMatch(/if \(!result\)[\s\S]{0,80}return \{ cancelled: true \}/);
    expect(previewExport).toContain('`${result.filePath}.part`');
    // commit：只在同目录 renameOver，不再有跨盘 copyFile / 二次弹框
    expect(previewExport).toMatch(/renameOver\(session\.partPath, session\.targetPath\)/);
    expect(previewExport).not.toMatch(/copyFile/);
    // 崩溃 / 关窗 / 刷新清理（目标目录不得留 .part 孤儿）；导航只在提交后触发
    expect(previewExport).toMatch(/sender\.once\('destroyed', cleanup\)/);
    expect(previewExport).toMatch(/sender\.once\('render-process-gone', cleanup\)/);
    expect(previewExport).toMatch(/sender\.on\('did-navigate', cleanup\)/);
    expect(previewExport).not.toMatch(/did-start-navigation/);
    // 票 99：app.quit() 不等异步清理，退出时同步删 .part
    expect(previewExport).toMatch(/function cleanupResidualVideoPartsSync\(/);
    expect(main).toContain("process.on('exit', cleanupResidualVideoPartsSync)");
    // 文件名清洗仍是 saveDialog 那一份（票 62 口径不新增第二份）
    expect(saveDialog).toMatch(/module\.exports = \{\s*promptSaveDialog,/);
  });

  it('失败提示不再 5 秒自动消失（长谱导出几分钟，用户不一定在看右下角）', () => {
    const hook = readStripped('src/pages/preview/useVideoExport.ts');
    expect(hook).toMatch(/n\.tone !== 'danger'/);
  });
});
