// @vitest-environment jsdom
// issue 170：工作台顶栏「画布显示」浮层面板行为锁
import '@testing-library/jest-dom/vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { AppNavProvider } from '@/src/layouts/AppNav';
import { ConfigProvider, useConfig } from '@/src/app/providers/ConfigProvider';
import WorkspaceDisplayPanel from '@/src/pages/workspace/WorkspaceDisplayPanel';
import { WorkspacePrewarmContext } from '@/src/pages/workspace/WorkspacePrewarmContext';
import { defaultSettings } from '@/src/settings/AppSettings';
import { buildGridOptions, buildQualityOptions } from '@/src/pages/displayPanelOptions';
import { setActiveUiLanguage, t } from '@/src/i18n';
import { optionLabels, pickOption } from '@/tests/support/select';
import { SETTINGS_KEY, seedZhSettings } from '@/tests/support/storage';

interface StoredSettings {
  display: Record<string, unknown>;
  audio: Record<string, unknown>;
  playbar: Record<string, unknown>;
}

function setup() {
  seedZhSettings();
  render(
    <ConfigProvider>
      <WorkspaceDisplayPanel />
    </ConfigProvider>,
  );
  fireEvent.click(trigger());
}

const trigger = () => screen.getByRole('button', { name: '画布显示设置' });
const panel = () => screen.getByRole('dialog', { name: '画布显示设置' });
const clickOutside = () => fireEvent.pointerDown(document.body);
const stored = (): StoredSettings => JSON.parse(localStorage.getItem(SETTINGS_KEY)!) as StoredSettings;

const noteSizeSlider = () => within(panel()).getByRole('slider', { name: '节奏图示大小' });
const slideOpacitySlider = () => within(panel()).getByRole('slider', { name: '长压线不透明度' });
const dualSwitch = () => within(panel()).getByRole('switch', { name: '同时点击线' });
const colorAssistSwitch = () => within(panel()).getByRole('switch', { name: '色觉辅助' });
const verticalRatioSlider = () => within(panel()).getByRole('slider', { name: '纵向比例' });
const qualitySelect = () => within(panel()).getByRole('combobox', { name: '图像品质' });
const gridStyleSelect = () => within(panel()).getByRole('combobox', { name: '轨道颜色' });
const lineShapeTiersSwitch = () => within(panel()).getByRole('switch', { name: '线形分层' });
const gridOpacitySlider = () => within(panel()).getByRole('slider', { name: '轨道线透明度' });
const labelScaleSlider = () => within(panel()).getByRole('slider', { name: '文字大小' });
const timePrecisionSelect = () => within(panel()).getByRole('combobox', { name: '时间显示精度' });
const seVolumeSlider = () => within(panel()).getByRole('slider', { name: '节奏图示 SE 音量' });
const invertWheelSwitch = () => within(panel()).getByRole('switch', { name: '反转滚轮方向' });
const pinchModeSelect = () => within(panel()).getByRole('combobox', { name: '滑条拖拽变形风格' });
const pinchModeHelpBtn = () => within(panel()).getByRole('button', { name: /设置在画布上直接拖拽滑条连接段时的默认形态/ });
const stretchCurveSwitch = () => within(panel()).getByRole('switch', { name: '拖动滑条结点直接拉伸曲线' });
const stretchCurveHelpBtn = () => within(panel()).getByRole('button', { name: /开启后，拖动滑条中的可见结点时（含端点）/ });
const judgeLineOffsetSlider = () => within(panel()).getByRole('slider', { name: '判定线偏移' });
const minimapSwitch = () => within(panel()).getByRole('switch', { name: '小地图' });
const minimapScaleSlider = () => within(panel()).getByRole('slider', { name: '小地图比例' });
const resetBtn = () => within(panel()).getByRole('button', { name: '恢复默认' });

/** 值 → 当前语言下的选项文案（票 288：触发钮显示的是文案，不再是原生 select 的 value） */
const qualityLabel = (value: string) => buildQualityOptions().find((o) => o.value === value)!.label;
const gridLabel = (value: string) => buildGridOptions().find((o) => o.value === value)!.label;

describe('issue 170 · 工作台画布显示浮层面板', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('触发按钮形态：使用 SlidersHorizontal 单图标按钮，带 Tooltip 与无障碍属性', () => {
    seedZhSettings();
    render(
      <ConfigProvider>
        <WorkspaceDisplayPanel />
      </ConfigProvider>,
    );
    const btn = trigger();
    expect(btn).toBeInTheDocument();
    expect(btn).toHaveAttribute('title', '画布显示设置');
    expect(btn).toHaveAttribute('aria-haspopup', 'dialog');
    expect(btn).toHaveAttribute('aria-expanded', 'false');
    expect(btn).toHaveClass('ws-topbar-icon-btn');
    // 没有中文全文本或展开箭头
    expect(btn).not.toHaveTextContent('画布显示');
  });

  it('点击弹出浮层：包含完整的 11 项画布呈现项与出厂默认初值', () => {
    setup();
    expect(panel()).toBeInTheDocument();
    expect(trigger()).toHaveAttribute('aria-expanded', 'true');
    expect(trigger()).toHaveClass('is-active');

    // 画布项存在且值与 defaultSettings 一致
    const defaults = defaultSettings().display;
    expect(noteSizeSlider()).toHaveValue(String(Math.round(defaults.noteSize * 100)));
    expect(slideOpacitySlider()).toHaveValue(String(Math.round(defaults.slideOpacity * 100)));
    expect(dualSwitch()).toHaveAttribute('aria-checked', String(defaults.simultaneousClickLines));
    expect(colorAssistSwitch()).toHaveAttribute('aria-checked', String(defaults.colorAssist));
    expect(verticalRatioSlider()).toHaveValue(String(Math.round(defaults.verticalRatio * 100)));
    expect(qualitySelect()).toHaveTextContent(qualityLabel(defaults.imageQuality));
    expect(gridStyleSelect()).toHaveTextContent(gridLabel(defaults.gridStyle));
    expect(lineShapeTiersSwitch()).toHaveAttribute('aria-checked', String(defaults.lineShapeTiers));
    expect(gridOpacitySlider()).toHaveValue(String(Math.round(defaults.gridOpacity * 100)));
    expect(labelScaleSlider()).toHaveValue(String(Math.round(defaults.labelScale * 100)));
    expect(timePrecisionSelect()).toHaveTextContent(t('settings.timePrecision.standard'));
    expect(seVolumeSlider()).toHaveValue(String(Math.round(defaultSettings().audio.seVolume * 100)));
    expect(invertWheelSwitch()).toHaveAttribute('aria-checked', String(defaults.invertWheel));
    expect(pinchModeSelect()).toHaveTextContent(t('settings.pinchMode.smooth'));
    expect(pinchModeHelpBtn()).toBeInTheDocument();
    expect(stretchCurveSwitch()).toHaveAttribute('aria-checked', String(defaults.stretchCurveOnNodeDrag));
    expect(stretchCurveHelpBtn()).toBeInTheDocument();
    expect(resetBtn()).toBeInTheDocument();
  });

  it('写回逻辑：修改滑杆/开关/下拉即时调用 setDisplay 并写入落盘设置', () => {
    setup();

    // 调整节奏图示大小
    fireEvent.change(noteSizeSlider(), { target: { value: '150' } });
    expect(stored().display.noteSize).toBe(1.5);

    // 调整长压线不透明度
    fireEvent.change(slideOpacitySlider(), { target: { value: '50' } });
    expect(stored().display.slideOpacity).toBe(0.5);

    // 调整开关项
    fireEvent.click(dualSwitch());
    expect(stored().display.simultaneousClickLines).toBe(false);

    fireEvent.click(colorAssistSwitch());
    expect(stored().display.colorAssist).toBe(false);

    fireEvent.click(lineShapeTiersSwitch());
    expect(stored().display.lineShapeTiers).toBe(true);

    // 调整纵向比例、轨道透明度、文字大小
    fireEvent.change(verticalRatioSlider(), { target: { value: '120' } });
    expect(stored().display.verticalRatio).toBe(1.2);

    fireEvent.change(gridOpacitySlider(), { target: { value: '40' } });
    expect(stored().display.gridOpacity).toBe(0.4);

    fireEvent.change(labelScaleSlider(), { target: { value: '180' } });
    expect(stored().display.labelScale).toBe(1.8);

    // 调整画质与轨道样式下拉框
    pickOption(qualitySelect(), qualityLabel('smooth'));
    expect(stored().display.imageQuality).toBe('smooth');

    pickOption(gridStyleSelect(), gridLabel('amber'));
    expect(stored().display.gridStyle).toBe('amber');

    // 调整时间显示精度（3档测试）
    pickOption(timePrecisionSelect(), t('settings.timePrecision.centisecond'));
    expect(stored().display.timePrecision).toBe('centisecond');
    pickOption(timePrecisionSelect(), t('settings.timePrecision.millisecond'));
    expect(stored().display.timePrecision).toBe('millisecond');

    // 调整 SE 音量
    fireEvent.change(seVolumeSlider(), { target: { value: '75' } });
    expect(stored().audio.seVolume).toBe(0.75);

    // 调整反转滚轮
    fireEvent.click(invertWheelSwitch());
    expect(stored().display.invertWheel).toBe(true);

    // 调整滑条拖拽变形风格
    pickOption(pinchModeSelect(), t('settings.pinchMode.triangle'));
    expect(stored().display.pinchMode).toBe('triangle');
  });

  it('issue 299 · 小地图比例滑条：25%–400%、5% 一档，默认 100%，端点可写回；关闭开关隐藏比例行', () => {
    setup();
    expect(minimapSwitch()).toHaveAttribute('aria-checked', 'true');
    const slider = minimapScaleSlider();
    expect(slider).toHaveValue('100');
    expect(slider).toHaveAttribute('min', '25');
    expect(slider).toHaveAttribute('max', '400');
    expect(slider).toHaveAttribute('step', '5');

    fireEvent.change(slider, { target: { value: '400' } });
    expect(stored().display.minimapScale).toBe(4);
    fireEvent.change(slider, { target: { value: '25' } });
    expect(stored().display.minimapScale).toBe(0.25);

    fireEvent.click(minimapSwitch());
    expect(stored().display.minimap).toBe(false);
    expect(within(panel()).queryByRole('slider', { name: '小地图比例' })).not.toBeInTheDocument();
  });

  it('恢复出厂默认：带二次确认；确认后重置画布与显示项，不重置音频与播放条', () => {
    setup();

    // 先改动画布项、音频 SE 音量与播放条按钮
    fireEvent.change(noteSizeSlider(), { target: { value: '160' } });
    pickOption(gridStyleSelect(), gridLabel('cyan'));
    pickOption(timePrecisionSelect(), t('settings.timePrecision.millisecond'));
    fireEvent.click(invertWheelSwitch());
    pickOption(pinchModeSelect(), t('settings.pinchMode.triangle'));
    fireEvent.change(seVolumeSlider(), { target: { value: '70' } });

    expect(stored().display.noteSize).toBe(1.6);
    expect(stored().display.gridStyle).toBe('cyan');
    expect(stored().display.timePrecision).toBe('millisecond');
    expect(stored().display.invertWheel).toBe(true);
    expect(stored().display.pinchMode).toBe('triangle');
    expect(stored().audio.seVolume).toBe(0.7);

    // 点恢复默认，弹出二次确认
    fireEvent.click(resetBtn());
    const confirmBtn = within(panel()).getByRole('button', { name: '确认恢复' });
    const cancelBtn = within(panel()).getByRole('button', { name: '取消' });
    expect(confirmBtn).toBeInTheDocument();
    expect(cancelBtn).toBeInTheDocument();

    // 点取消，维持自定义值
    fireEvent.click(cancelBtn);
    expect(stored().display.noteSize).toBe(1.6);
    expect(stored().display.timePrecision).toBe('millisecond');
    expect(stored().display.pinchMode).toBe('triangle');
    expect(stored().audio.seVolume).toBe(0.7);

    // 再次点恢复默认并确认
    fireEvent.click(resetBtn());
    fireEvent.click(within(panel()).getByRole('button', { name: '确认恢复' }));

    const defaults = defaultSettings().display;
    expect(stored().display.noteSize).toBe(defaults.noteSize);
    expect(stored().display.gridStyle).toBe(defaults.gridStyle);
    expect(stored().display.slideOpacity).toBe(defaults.slideOpacity);
    expect(stored().display.timePrecision).toBe('standard');
    expect(stored().display.invertWheel).toBe(false);
    expect(stored().display.pinchMode).toBe('smooth');
    // 音频 SE 音量保持用户设置不变
    expect(stored().audio.seVolume).toBe(0.7);
  });

  it('issue 204 · 滑条拖拽变形风格配置项与帮助气泡展开收起', () => {
    setup();
    const select = pinchModeSelect();
    expect(select).toBeInTheDocument();
    expect(select).toHaveTextContent('圆滑曲线');

    // 选项只在打开时 portal 到 body 的 listbox 里（票 288）
    expect(optionLabels(select)).toEqual(['圆滑曲线', '三角拉弓']);

    // 帮助气泡交互
    const helpBtn = pinchModeHelpBtn();
    expect(helpBtn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    // 点击打开帮助气泡
    fireEvent.click(helpBtn);
    expect(helpBtn).toHaveAttribute('aria-expanded', 'true');
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toBeInTheDocument();
    expect(tooltip).toHaveTextContent('直接拖拽滑条连接段时的默认形态');
    expect(tooltip).toHaveTextContent('Alt');

    // 再次点击收起帮助气泡
    fireEvent.click(helpBtn);
    expect(helpBtn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('issue 200：浮层按「画布 / 播放与音频 / 操作偏好」三组排布；修改各组项正常写盘；恢复默认仅重置画布段', () => {
    setup();
    const canvasGroup = within(panel()).getByRole('region', { name: '画布' });
    const playbackAudioGroup = within(panel()).getByRole('region', { name: '播放与音频' });
    const preferencesGroup = within(panel()).getByRole('region', { name: '操作偏好' });

    expect(canvasGroup.compareDocumentPosition(playbackAudioGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(playbackAudioGroup.compareDocumentPosition(preferencesGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(preferencesGroup.compareDocumentPosition(resetBtn()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const markerSwitch = within(playbackAudioGroup).getByRole('switch', { name: '显示标记点跳转按钮' });
    expect(markerSwitch).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(markerSwitch);
    expect(stored().playbar.markerButton).toBe(false);

    const seSlider = within(playbackAudioGroup).getByRole('slider', { name: '节奏图示 SE 音量' });
    fireEvent.change(seSlider, { target: { value: '85' } });
    expect(stored().audio.seVolume).toBe(0.85);

    const invertSwitch = within(preferencesGroup).getByRole('switch', { name: '反转滚轮方向' });
    expect(invertSwitch).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(invertSwitch);
    expect(stored().display.invertWheel).toBe(true);

    fireEvent.click(resetBtn());
    fireEvent.click(within(panel()).getByRole('button', { name: '确认恢复' }));
    expect(stored().playbar.markerButton).toBe(false);
    expect(stored().audio.seVolume).toBe(0.85);
    expect(stored().display.invertWheel).toBe(false);
  });

  it('关闭行为：Esc 键收起面板并将焦点还给触发钮；点击遮罩收起面板', () => {
    setup();
    expect(panel()).toBeInTheDocument();

    // Esc 关
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '画布显示设置' })).not.toBeInTheDocument();
    expect(trigger()).toHaveFocus();

    // 再次打开
    fireEvent.click(trigger());
    expect(panel()).toBeInTheDocument();

    // 点面板外关
    clickOutside();
    expect(screen.queryByRole('dialog', { name: '画布显示设置' })).not.toBeInTheDocument();
  });

  it('issue 205：新增音符皮肤分组与跳转，画布项按音符→轨道网格→读数画质顺化', () => {
    seedZhSettings();
    const setActivePage = vi.fn();
    render(
      <AppNavProvider value={{ activePage: 'workspace', setActivePage, pageScope: null, navCollapsed: false, setNavCollapsed: vi.fn() }}>
        <ConfigProvider>
          <WorkspaceDisplayPanel />
        </ConfigProvider>
      </AppNavProvider>,
    );
    fireEvent.click(trigger());

    // 检查四个分组次序：画布 -> 播放与音频 -> 操作偏好 -> 音符皮肤
    const canvasGroup = within(panel()).getByRole('region', { name: '画布' });
    const audioGroup = within(panel()).getByRole('region', { name: '播放与音频' });
    const prefGroup = within(panel()).getByRole('region', { name: '操作偏好' });
    const skinGroup = within(panel()).getByRole('region', { name: '音符皮肤' });

    expect(canvasGroup.compareDocumentPosition(audioGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(audioGroup.compareDocumentPosition(prefGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(prefGroup.compareDocumentPosition(skinGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(skinGroup.compareDocumentPosition(resetBtn()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // 画布项次序：音符外观 (noteSize, slideOpacity, dual, colorAssist) -> 轨道与网格 (verticalRatio, gridStyle, gridOpacity, lineShapeTiers) -> 读数与画质 (labelScale, timePrecision, imageQuality)
    expect(noteSizeSlider().compareDocumentPosition(slideOpacitySlider()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(slideOpacitySlider().compareDocumentPosition(dualSwitch()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(dualSwitch().compareDocumentPosition(colorAssistSwitch()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(colorAssistSwitch().compareDocumentPosition(verticalRatioSlider()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(verticalRatioSlider().compareDocumentPosition(gridStyleSelect()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(gridStyleSelect().compareDocumentPosition(gridOpacitySlider()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(gridOpacitySlider().compareDocumentPosition(lineShapeTiersSwitch()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(lineShapeTiersSwitch().compareDocumentPosition(labelScaleSlider()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(labelScaleSlider().compareDocumentPosition(timePrecisionSelect()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(timePrecisionSelect().compareDocumentPosition(qualitySelect()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // 音符皮肤跳转
    const skinOpenBtn = within(skinGroup).getByRole('button', { name: '去素材页' });
    expect(skinOpenBtn).toBeInTheDocument();
    fireEvent.click(skinOpenBtn);
    expect(setActivePage).toHaveBeenCalledWith('assets');
    expect(screen.queryByRole('dialog', { name: '画布显示设置' })).not.toBeInTheDocument();
  });

  it('issue 206：运行中切界面语言，下拉选项文案（画质 / 轨道颜色 / 时间精度 / 变形风格）立即更新为对应语言', () => {
    setup();

    // 1. 中文状态下各下拉选项文案
    const qSelect = qualitySelect();
    const gSelect = gridStyleSelect();
    const tpSelect = timePrecisionSelect();
    const pmSelect = pinchModeSelect();

    expect(optionLabels(qSelect)).toEqual(expect.arrayContaining(['标准', '流畅', '高清']));

    expect(optionLabels(gSelect)).toEqual(expect.arrayContaining(['灰阶', '多彩']));

    expect(optionLabels(tpSelect)).toEqual(expect.arrayContaining(['0.1 秒', '0.01 秒', '0.001 秒']));

    expect(optionLabels(pmSelect)).toEqual(expect.arrayContaining(['圆滑曲线', '三角拉弓']));

    // 2. 切换语言为 en 并触发重渲（模拟运行时切语言）
    setActiveUiLanguage('en');
    fireEvent.click(dualSwitch());

    // 3. 英文状态下各下拉选项文案立即更新
    const panelEn = screen.getByRole('dialog');
    const qSelectEn = within(panelEn).getByRole('combobox', { name: 'Image quality' });
    const gSelectEn = within(panelEn).getByRole('combobox', { name: 'Lane colors' });
    const tpSelectEn = within(panelEn).getByRole('combobox', { name: 'Time display precision' });
    const pmSelectEn = within(panelEn).getByRole('combobox', { name: 'Slide Pinch Mode' });

    expect(optionLabels(qSelectEn)).toEqual(expect.arrayContaining(['Standard', 'Smooth', 'HD']));

    expect(optionLabels(gSelectEn)).toEqual(expect.arrayContaining(['Mono', 'Vivid']));

    expect(optionLabels(tpSelectEn)).toEqual(expect.arrayContaining(['0.1s', '0.01s', '0.001s']));

    expect(optionLabels(pmSelectEn)).toEqual(expect.arrayContaining(['Smooth Curve', 'Triangle Pull']));

    setActiveUiLanguage('zh-CN');
  });

  it('issue 218：判定线向上偏移滑杆默认 0，调节后持久化写盘，恢复默认重置回 0', () => {
    setup();
    const slider = judgeLineOffsetSlider();
    expect(slider).toBeInTheDocument();
    expect(slider).toHaveValue('0');

    // 拖动滑块至 25%
    fireEvent.change(slider, { target: { value: '25' } });
    expect(stored().display.judgeLineOffsetRatio).toBe(0.25);

    // 恢复默认
    fireEvent.click(resetBtn());
    fireEvent.click(within(panel()).getByRole('button', { name: '确认恢复' }));
    expect(stored().display.judgeLineOffsetRatio).toBe(0);
  });

  it('拖动滑条结点直接拉伸曲线开关：默认关闭，切换写盘、帮助气泡及恢复默认生效', () => {
    setup();
    const sw = stretchCurveSwitch();
    expect(sw).toHaveAttribute('aria-checked', 'false');

    const helpBtn = stretchCurveHelpBtn();
    fireEvent.click(helpBtn);
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveTextContent('不再按缓动函数或形状模板重新生成曲线');

    fireEvent.click(sw);
    expect(stored().display.stretchCurveOnNodeDrag).toBe(true);
    expect(sw).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(resetBtn());
    fireEvent.click(within(panel()).getByRole('button', { name: '确认恢复' }));
    expect(stored().display.stretchCurveOnNodeDrag).toBe(false);
  });

  it('issue 260 · 空闲预热后保活挂载并用 hidden 隐藏，关闭态零可见角色、零遮罩与全局监听', () => {
    vi.useFakeTimers();
    try {
      seedZhSettings();
      const { rerender } = render(
        <WorkspacePrewarmContext.Provider value={false}>
          <ConfigProvider>
            <WorkspaceDisplayPanel />
          </ConfigProvider>
        </WorkspacePrewarmContext.Provider>,
      );

      // 未允许预热时不抢跑挂载
      act(() => { vi.advanceTimersByTime(500); });
      expect(document.querySelector('.wdp__panel')).toBeNull();

      // 进入工作台空闲窗口后一次性预热挂载，并保持 hidden 收起
      rerender(
        <WorkspacePrewarmContext.Provider value={true}>
          <ConfigProvider>
            <WorkspaceDisplayPanel />
          </ConfigProvider>
        </WorkspacePrewarmContext.Provider>,
      );
      act(() => { vi.advanceTimersByTime(50); });

      const prewarmedPanel = document.querySelector('.wdp__panel') as HTMLElement | null;
      expect(prewarmedPanel).not.toBeNull();
      expect(prewarmedPanel).toHaveAttribute('hidden');
      expect(document.querySelector('.wdp-scrim')).toBeNull();
      expect(screen.queryByRole('dialog', { name: '画布显示设置' })).toBeNull();
      expect(screen.queryByRole('switch')).toBeNull();
      expect(screen.queryByRole('slider')).toBeNull();

      // 点开复用同一保活节点，不重新创建 DOM
      fireEvent.click(trigger());
      expect(panel()).toBe(prewarmedPanel);
      expect(prewarmedPanel).not.toHaveAttribute('hidden');

      // 打开帮助气泡后按 Esc 收起面板，气泡一并收起且 Esc 不残留全局拦截
      fireEvent.click(pinchModeHelpBtn());
      expect(screen.getByRole('tooltip')).toBeInTheDocument();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByRole('dialog', { name: '画布显示设置' })).toBeNull();
      expect(screen.queryByRole('tooltip')).toBeNull();
      expect(prewarmedPanel).toHaveAttribute('hidden');
      expect(document.querySelector('.wdp-scrim')).toBeNull();

      // 关闭态下再按 Esc 不拦截事件冒泡
      const seen: KeyboardEvent[] = [];
      const onKey = (e: KeyboardEvent) => seen.push(e);
      window.addEventListener('keydown', onKey);
      const notPrevented = fireEvent.keyDown(window, { key: 'Escape' });
      window.removeEventListener('keydown', onKey);
      expect(notPrevented).toBe(true);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.cancelBubble).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('issue 265 · 收起保活态下修改无关设置段（curve / beatSnap / layout），隐藏面板节点与内容不陪跑重渲', () => {
    vi.useFakeTimers();
    try {
      seedZhSettings();
      function Driver() {
        const { setCurveConfig, setBeatSnap, setCurveCapsuleOpen, settings } = useConfig();
        return (
          <>
            <button type="button" onClick={() => setCurveConfig({ ...settings.curve, precision: 32 })}>mut-curve</button>
            <button type="button" onClick={() => setBeatSnap(16)}>mut-snap</button>
            <button type="button" onClick={() => setCurveCapsuleOpen(true)}>mut-layout</button>
            <WorkspaceDisplayPanel />
          </>
        );
      }
      render(
        <WorkspacePrewarmContext.Provider value={true}>
          <ConfigProvider>
            <Driver />
          </ConfigProvider>
        </WorkspacePrewarmContext.Provider>,
      );
      act(() => { vi.advanceTimersByTime(50); });

      const panelEl = document.querySelector('.wdp__panel') as HTMLElement;
      expect(panelEl).toHaveAttribute('hidden');
      const firstSlider = panelEl.querySelector('input[type="range"]') as HTMLInputElement;
      // 在隐藏面板子节点上记录一次引用标记：若 WorkspaceDisplayPanelBody 被重新协调或替换，结构检查可感知
      let rendersAfterMutation = 0;
      const observer = new MutationObserver(() => { rendersAfterMutation += 1; });
      observer.observe(panelEl, { childList: true, subtree: true, attributes: true, characterData: true });

      fireEvent.click(screen.getByRole('button', { name: 'mut-curve' }));
      fireEvent.click(screen.getByRole('button', { name: 'mut-snap' }));
      fireEvent.click(screen.getByRole('button', { name: 'mut-layout' }));
      observer.disconnect();

      expect(panelEl.querySelector('input[type="range"]')).toBe(firstSlider);
      expect(rendersAfterMutation).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
