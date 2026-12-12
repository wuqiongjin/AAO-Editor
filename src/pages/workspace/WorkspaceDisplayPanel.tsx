// 工作台顶栏画布显示浮层面板（issue 170）
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { RotateCcw, SlidersHorizontal } from 'lucide-react';
import { useOptionalAppNav } from '../../layouts/AppNav';
import { useConfig } from '../../app/ProviderTree';
import { defaultSettings, type AppSettings, type PinchMode, type TimePrecision } from '../../settings/AppSettings';
import { MINIMAP_SCALE_MAX, MINIMAP_SCALE_MIN } from '../../chart/minimap/minimapMapping';
import type { GridStylePreset } from '../../rendering/gridStyle';
import { normalizeNoteSkinSelection, noteSkinPresetLabel } from '../../rendering/skin/noteSkin';
import HelpHint from '../../ui/HelpHint';
import Select from '../../ui/Select';
import { useDismissOnOutside } from '../../ui/useDismissOnOutside';
import { getActiveUiLanguage, t, type MessageKey } from '../../i18n';
import { buildGridOptions, buildQualityOptions } from '../displayPanelOptions';
import { useOncePrewarmLayout, useWorkspacePrewarmMount } from './WorkspacePrewarmContext';
// 菜单壳 + 控件词汇（票 288：菜单壳已从 ProjectsPage.css 下沉到 ui.css）
import '../../ui/ui.css';
import './WorkspaceDisplayPanel.css';

/** 时间精度选项（映射至 settings.timePrecision.* 键） */
const TIME_PRECISION_OPTIONS: ReadonlyArray<{ value: TimePrecision; labelKey: MessageKey }> = [
  { value: 'standard', labelKey: 'settings.timePrecision.standard' },
  { value: 'centisecond', labelKey: 'settings.timePrecision.centisecond' },
  { value: 'millisecond', labelKey: 'settings.timePrecision.millisecond' },
];

/** 滑条拖拽变形风格选项（映射至 settings.pinchMode.* 键） */
const PINCH_MODE_OPTIONS: ReadonlyArray<{ value: PinchMode; labelKey: MessageKey }> = [
  { value: 'smooth', labelKey: 'settings.pinchMode.smooth' },
  { value: 'triangle', labelKey: 'settings.pinchMode.triangle' },
];

/** 面板内容宽 */
const PANEL_W = 320;
/** 面板盒宽 = 内容宽 320 + padding 6×2 + 菜单壳 border 1×2 = 334 */
const PANEL_CHROME_W = 14;
const PANEL_BOX_W = PANEL_W + PANEL_CHROME_W;
const VIEWPORT_MARGIN = 8;

export function panelLayoutFor(rect: { right: number; bottom: number }) {
  const left = Math.min(
    Math.max(VIEWPORT_MARGIN, rect.right - PANEL_BOX_W),
    Math.max(VIEWPORT_MARGIN, window.innerWidth - PANEL_BOX_W - VIEWPORT_MARGIN),
  );
  return { top: rect.bottom + 3, left };
}

function Row({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="wdp__row">
      <div className="wdp__row-text">
        <strong className={hint ? 'wdp__row-label--with-hint' : undefined}>
          {label}
          {hint}
        </strong>
      </div>
      {children}
    </div>
  );
}

function Toggle({
  label, checked, onChange,
}: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`switch${checked ? ' is-on' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  );
}

function Percent({
  value, label, min, max, step = 10, onChange,
}: {
  value: number;
  label: string;
  min: number;
  max: number;
  step?: number;
  onChange: (v: number) => void;
}) {
  return (
    <div className="slider-control wdp__slider">
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={Math.round(value * 100)}
        aria-label={label}
        onChange={(e) => onChange(Number(e.target.value) / 100)}
      />
      <span className="slider-value">{Math.round(value * 100)}%</span>
    </div>
  );
}

interface WorkspaceDisplaySnapshot {
  display: AppSettings['display'];
  markerButton: boolean;
  seVolume: number;
  noteSkin: AppSettings['visual']['noteSkin'] | undefined;
  lang: string;
}

interface WorkspaceDisplayPanelBodyProps {
  open: boolean;
  snapshot: WorkspaceDisplaySnapshot;
  confirmingReset: boolean;
  setDisplay: (patch: Partial<AppSettings['display']>) => void;
  setPlaybar: (patch: Partial<AppSettings['playbar']>) => void;
  setSeVolume: (v: number) => void;
  onOpenAssets: () => void;
  onReset: () => void;
  onStartResetConfirm: () => void;
  onCancelResetConfirm: () => void;
}

const WorkspaceDisplayPanelBody = memo(function WorkspaceDisplayPanelBody({
  open,
  snapshot: { display, markerButton, seVolume, noteSkin, lang },
  confirmingReset,
  setDisplay,
  setPlaybar,
  setSeVolume,
  onOpenAssets,
  onReset,
  onStartResetConfirm,
  onCancelResetConfirm,
}: WorkspaceDisplayPanelBodyProps) {
  const skinName = useMemo(() => {
    void lang;
    return noteSkinPresetLabel(normalizeNoteSkinSelection(noteSkin)) ?? t('preview.display.skin.custom');
  }, [noteSkin, lang]);

  const { qualityOptions, gridOptions, precisionOptions, pinchModeOptions } = useMemo(() => {
    void lang;
    return {
      qualityOptions: buildQualityOptions(),
      gridOptions: buildGridOptions(),
      precisionOptions: TIME_PRECISION_OPTIONS.map((o) => ({ value: o.value, label: t(o.labelKey) })),
      pinchModeOptions: PINCH_MODE_OPTIONS.map((o) => ({ value: o.value, label: t(o.labelKey) })),
    };
  }, [lang]);

  return (
    <>
      <section className="wdp__group" aria-label={t('workspace.displayGroup.canvas')}>
        <div className="wdp__group-head">
          <h3 className="wdp__group-title">{t('workspace.displayGroup.canvas')}</h3>
        </div>
        <Row label={t('settings.noteSize')}>
          <Percent
            label={t('settings.noteSize')}
            value={display.noteSize}
            min={10}
            max={200}
            onChange={(noteSize) => setDisplay({ noteSize })}
          />
        </Row>
        <Row label={t('settings.slideOpacity')}>
          <Percent
            label={t('settings.slideOpacity')}
            value={display.slideOpacity}
            min={10}
            max={100}
            onChange={(slideOpacity) => setDisplay({ slideOpacity })}
          />
        </Row>
        <Row label={t('settings.simultaneousClickLines')}>
          <Toggle
            label={t('settings.simultaneousClickLines')}
            checked={display.simultaneousClickLines}
            onChange={(simultaneousClickLines) => setDisplay({ simultaneousClickLines })}
          />
        </Row>
        <Row label={t('settings.colorAssist')}>
          <Toggle
            label={t('settings.colorAssist')}
            checked={display.colorAssist}
            onChange={(colorAssist) => setDisplay({ colorAssist })}
          />
        </Row>
        <Row label={t('settings.verticalRatio')}>
          <Percent
            label={t('settings.verticalRatio')}
            value={display.verticalRatio}
            min={50}
            max={200}
            onChange={(verticalRatio) => setDisplay({ verticalRatio })}
          />
        </Row>
        <Row
          label={t('settings.judgeLineOffset')}
          hint={<HelpHint text={t('settings.judgeLineOffset.hint')} placement="down" active={open} />}
        >
          <Percent
            label={t('settings.judgeLineOffset')}
            value={display.judgeLineOffsetRatio}
            min={0}
            max={40}
            step={1}
            onChange={(v) => setDisplay({ judgeLineOffsetRatio: v })}
          />
        </Row>
        <Row label={t('settings.gridStyle')}>
          <Select<GridStylePreset>
            compact
            label={t('settings.gridStyle')}
            value={display.gridStyle}
            options={gridOptions}
            onChange={(gridStyle) => setDisplay({ gridStyle })}
          />
        </Row>
        <Row label={t('settings.gridOpacity')}>
          <Percent
            label={t('settings.gridOpacity')}
            value={display.gridOpacity}
            min={10}
            max={100}
            onChange={(gridOpacity) => setDisplay({ gridOpacity })}
          />
        </Row>
        <Row label={t('settings.lineShapeTiers')}>
          <Toggle
            label={t('settings.lineShapeTiers')}
            checked={display.lineShapeTiers}
            onChange={(lineShapeTiers) => setDisplay({ lineShapeTiers })}
          />
        </Row>
        <Row label={t('settings.labelScale')}>
          <Percent
            label={t('settings.labelScale')}
            value={display.labelScale}
            min={50}
            max={300}
            onChange={(labelScale) => setDisplay({ labelScale })}
          />
        </Row>
        <Row label={t('settings.timePrecision')}>
          <Select<TimePrecision>
            compact
            label={t('settings.timePrecision')}
            value={display.timePrecision}
            options={precisionOptions}
            onChange={(timePrecision) => setDisplay({ timePrecision })}
          />
        </Row>
        <Row label={t('settings.imageQuality')}>
          <Select<AppSettings['display']['imageQuality']>
            compact
            label={t('settings.imageQuality')}
            value={display.imageQuality}
            options={qualityOptions}
            onChange={(imageQuality) => setDisplay({ imageQuality })}
          />
        </Row>
        <Row label={t('settings.minimap')}>
          <Toggle
            label={t('settings.minimap')}
            checked={display.minimap}
            onChange={(minimap) => setDisplay({ minimap })}
          />
        </Row>
        {display.minimap && (
          <Row label={t('settings.minimapScale')}>
            <Percent
              label={t('settings.minimapScale')}
              value={display.minimapScale}
              min={MINIMAP_SCALE_MIN * 100}
              max={MINIMAP_SCALE_MAX * 100}
              step={5}
              onChange={(minimapScale) => setDisplay({ minimapScale })}
            />
          </Row>
        )}
      </section>

      <section className="wdp__group" aria-label={t('workspace.displayGroup.playbackAndAudio')}>
        <div className="wdp__group-head">
          <h3 className="wdp__group-title">{t('workspace.displayGroup.playbackAndAudio')}</h3>
        </div>
        <Row label={t('workspace.playbar.markerButton')}>
          <Toggle
            label={t('workspace.playbar.markerButton')}
            checked={markerButton}
            onChange={(nextMarkerButton) => setPlaybar({ markerButton: nextMarkerButton })}
          />
        </Row>
        <Row label={t('settings.seVolume')}>
          <Percent
            label={t('settings.seVolume')}
            value={seVolume}
            min={0}
            max={100}
            step={5}
            onChange={(nextSeVolume) => setSeVolume(nextSeVolume)}
          />
        </Row>
      </section>

      <section className="wdp__group" aria-label={t('workspace.displayGroup.preferences')}>
        <div className="wdp__group-head">
          <h3 className="wdp__group-title">{t('workspace.displayGroup.preferences')}</h3>
        </div>
        <Row label={t('settings.invertWheel')}>
          <Toggle
            label={t('settings.invertWheel')}
            checked={display.invertWheel}
            onChange={(invertWheel) => setDisplay({ invertWheel })}
          />
        </Row>
        <Row
          label={t('settings.pinchMode')}
          hint={<HelpHint text={t('settings.pinchMode.hint')} placement="up" active={open} />}
        >
          <Select<PinchMode>
            compact
            label={t('settings.pinchMode')}
            value={display.pinchMode}
            options={pinchModeOptions}
            onChange={(pinchMode) => setDisplay({ pinchMode })}
          />
        </Row>
        <Row
          label={t('settings.stretchCurveOnNodeDrag')}
          hint={<HelpHint text={t('settings.stretchCurveOnNodeDrag.hint')} placement="up" active={open} />}
        >
          <Toggle
            label={t('settings.stretchCurveOnNodeDrag')}
            checked={display.stretchCurveOnNodeDrag}
            onChange={(stretchCurveOnNodeDrag) => setDisplay({ stretchCurveOnNodeDrag })}
          />
        </Row>
      </section>

      <section className="wdp__group" aria-label={t('workspace.displayGroup.skin')}>
        <div className="wdp__group-head">
          <h3 className="wdp__group-title">{t('workspace.displayGroup.skin')}</h3>
        </div>
        <Row label={skinName}>
          <button
            type="button"
            className="action-btn wdp__skin-open"
            onClick={onOpenAssets}
          >
            {t('preview.display.skin.open')}
          </button>
        </Row>
      </section>

      <div className="wdp__reset-row">
        {!confirmingReset ? (
          <button
            type="button"
            className="action-btn wdp__reset-btn"
            onClick={onStartResetConfirm}
          >
            <RotateCcw size={13} />
            <span>{t('settings.reset')}</span>
          </button>
        ) : (
          <div className="wdp__reset-confirm">
            <span className="wdp__reset-prompt">{t('settings.reset.confirm', { hint: '' })}</span>
            <div className="wdp__reset-actions">
              <button
                type="button"
                className="action-btn action-btn--danger"
                onClick={onReset}
              >
                {t('settings.reset.confirmBtn')}
              </button>
              <button
                type="button"
                className="action-btn"
                onClick={onCancelResetConfirm}
              >
                {t('settings.reset.cancel')}
              </button>
            </div>
          </div>
        )}
      </div>
    </>
  );
});

export default memo(function WorkspaceDisplayPanel() {
  const { settings, setDisplay, setPlaybar, setSeVolume } = useConfig();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const [confirmingReset, setConfirmingReset] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { shouldMount, prewarmMounted } = useWorkspacePrewarmMount(open);

  const close = useCallback(() => {
    setOpen(false);
    setConfirmingReset(false);
  }, []);

  const computePos = useCallback(() => {
    const btn = btnRef.current;
    if (!btn) return;
    const next = panelLayoutFor(btn.getBoundingClientRect());
    setPos((prev) => (prev.top === next.top && prev.left === next.left ? prev : next));
  }, []);

  useOncePrewarmLayout(prewarmMounted, panelRef, open, computePos);

  const toggle = useCallback(() => {
    if (!open) computePos();
    setOpen(!open);
    setConfirmingReset(false);
  }, [open, computePos]);

  useEffect(() => {
    if (!open) return;
    let raf1 = 0;
    let raf2 = 0;
    const onResize = () => {
      computePos();
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      raf1 = requestAnimationFrame(() => {
        computePos();
        raf2 = requestAnimationFrame(computePos);
      });
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [open, computePos]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      close();
      btnRef.current?.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, close]);

  useDismissOnOutside(open, close, [btnRef, panelRef]);

  const nav = useOptionalAppNav();
  const lang = getActiveUiLanguage();

  // issue 265：收起态（hidden）下隔离无关 ConfigContext 段变更，避免 200+ 隐藏节点陪跑重渲
  const mountedBodyRef = useRef(false);
  const frozenSnapshotRef = useRef<WorkspaceDisplaySnapshot | null>(null);
  if (open || !mountedBodyRef.current || !frozenSnapshotRef.current) {
    frozenSnapshotRef.current = {
      display: settings.display,
      markerButton: settings.playbar.markerButton,
      seVolume: settings.audio.seVolume,
      noteSkin: settings.visual?.noteSkin,
      lang,
    };
  }
  if (shouldMount) {
    mountedBodyRef.current = true;
  }
  const bodySnapshot = frozenSnapshotRef.current;

  const handleOpenAssets = useCallback(() => {
    close();
    nav?.setActivePage('assets');
  }, [close, nav]);

  const handleReset = useCallback(() => {
    setDisplay(defaultSettings().display);
    setConfirmingReset(false);
  }, [setDisplay]);

  const startResetConfirm = useCallback(() => setConfirmingReset(true), []);
  const cancelResetConfirm = useCallback(() => setConfirmingReset(false), []);

  return (
    <div className="wdp">
      <button
        ref={btnRef}
        type="button"
        className={`ws-topbar-icon-btn${open ? ' is-active' : ''}`}
        title={t('workspace.displaySettings')}
        aria-label={t('workspace.displaySettings')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={toggle}
      >
        <SlidersHorizontal size={14} />
      </button>

      {shouldMount && createPortal(
        <div
          ref={panelRef}
          className="pp-menu__panel is-portaled wdp__panel"
          style={{ top: pos.top, left: pos.left }}
          role="dialog"
          aria-label={t('workspace.displaySettings')}
          hidden={!open}
        >
          <WorkspaceDisplayPanelBody
            open={open}
            snapshot={bodySnapshot}
            confirmingReset={confirmingReset}
            setDisplay={setDisplay}
            setPlaybar={setPlaybar}
            setSeVolume={setSeVolume}
            onOpenAssets={handleOpenAssets}
            onReset={handleReset}
            onStartResetConfirm={startResetConfirm}
            onCancelResetConfirm={cancelResetConfirm}
          />
        </div>,
        document.body,
      )}
    </div>
  );
});
