// 曲线工具配置面板（issue 114 抽出；issue 235 图形化选型；issue 241 连续参数；issue 242 缓动页同为图形化选型）。
import { memo, useRef, useState } from 'react';
import {
  CURVE_PRECISIONS, EASING_FAMILIES, EASING_TYPES,
  type CurvePrecision,
} from '../../chart/editing/Easing';
import {
  SHAPE_TEMPLATES,
  TEMPLATE_BASELINE_RANGE,
  TEMPLATE_DENSITIES,
  TEMPLATE_DENSITY_RANGE,
  TEMPLATE_SCALES,
  TEMPLATE_SCALE_RANGE,
  clampTemplateNumber,
  resolveTemplateEnvelope,
  resolveTemplateExtra,
  shapeTemplateById,
  snapTemplateRangeValue,
  stripDefaultTemplateExtra,
  templateSupportsAmplitude,
  templateSupportsMirror,
  type TemplateExtraParamSpec,
  type TemplateNumberRange,
} from '../../chart/editing/ShapeTemplates';
import type { TemplateExtraValue } from '../../chart/types';
import {
  DEFAULT_CURVE_CONFIG, TEMPLATE_CATEGORY_FILTERS, curveConfigExtraView, resolveLastTemplateId,
  type CurveConfig, type TemplateCategoryFilter,
} from '../../chart/editing/CurveTool';
import { t, type MessageKey } from '../../i18n';
import { MiniEasingSvg, MiniTemplateSvg } from './CurveMiniSvg';
import {
  easingFamilyLabel, easingTypeLabel, easingTypeShort,
  formatTemplateNumber, shapeLabel, shapeTooltip, splitBilingualLabel,
} from './curveLabels';
import './CurveConfigPanel.css';

function PrecisionPills({
  precision,
  disabled = false,
  onSelect,
}: {
  precision: CurvePrecision;
  disabled?: boolean;
  onSelect: (p: CurvePrecision) => void;
}) {
  return (
    <div className="ccp__pills" role="group" aria-label={t('curve.precisionShort')}>
      {CURVE_PRECISIONS.map((p) => (
        <button
          key={p}
          type="button"
          disabled={disabled}
          aria-pressed={precision === p}
          className={`ccp__pill-btn${precision === p ? ' is-active' : ''}`}
          onClick={() => onSelect(p)}
        >
          {`1/${p}`}
        </button>
      ))}
    </div>
  );
}

interface NumberPresetItem {
  value: number;
  label: string;
  tip?: string;
}

const appendResetHint = (hint: string | undefined, resetHint: string) =>
  (hint ? `${hint} (${resetHint})` : resetHint);

function PrecisionRow({
  config,
  onChange,
}: {
  config: CurveConfig;
  onChange: (next: CurveConfig) => void;
}) {
  return (
    <div className="ccp__ctrl-row" title={appendResetHint(t('curve.precision'), t('curve.resetLabelHint'))}>
      <span
        className="ccp__ctrl-label ccp__ctrl-label--reset"
        onDoubleClick={() => onChange({ ...config, precision: DEFAULT_CURVE_CONFIG.precision })}
      >
        {t('curve.precisionShort')}
      </span>
      <PrecisionPills
        precision={config.precision}
        onSelect={(p) => onChange({ ...config, precision: p })}
      />
    </div>
  );
}

function ContinuousParamRow({
  isFree,
  label,
  hint,
  value,
  range,
  unit,
  presets,
  onChange,
  disabled = false,
  disabledHint,
}: {
  isFree: boolean;
  label: string;
  hint?: string;
  value: number;
  range: TemplateNumberRange;
  unit: string;
  presets: readonly NumberPresetItem[];
  onChange: (val: number) => void;
  /** issue 294：填充态显式忽略幅度/包络 → 轻度置灰并改挂说明 tooltip */
  disabled?: boolean;
  disabledHint?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const skipBlurCommitRef = useRef(false);

  const displayText = draft !== null ? draft : formatTemplateNumber(value);
  const resetHint = t(isFree ? 'curve.freeResetRowHint' : 'curve.resetLabelHint');
  const fullHint = disabled && disabledHint ? disabledHint : appendResetHint(hint, resetHint);

  const commitValue = (raw: number) => {
    const next = clampTemplateNumber(raw, range, value);
    onChange(range.step >= 1 ? Math.round(next) : next);
  };

  const commitDraft = () => {
    if (draft === null) return;
    const trimmed = draft.trim();
    const parsed = Number(trimmed);
    setDraft(null);
    if (!trimmed || !Number.isFinite(parsed)) return;
    commitValue(parsed);
  };

  return (
    <div
      className={`ccp__ctrl-row${disabled ? ' is-disabled' : ''}`}
      title={fullHint}
      aria-disabled={disabled || undefined}
    >
      <span
        className="ccp__ctrl-label ccp__ctrl-label--reset"
        onDoubleClick={disabled ? undefined : () => {
          setDraft(null);
          onChange(range.defaultValue);
        }}
      >
        {label}
      </span>
      <div className="ccp__free-ctrl" hidden={!isFree}>
        <input
          type="range"
          className="ccp__slider"
          aria-label={label}
          min={range.min}
          max={range.max}
          step={range.step}
          value={value}
          disabled={disabled}
          onChange={(e) => {
            setDraft(null);
            commitValue(Number(e.target.value));
          }}
          onDoubleClick={disabled ? undefined : () => {
            setDraft(null);
            onChange(range.defaultValue);
          }}
        />
        <div className="ccp__num-wrap">
          <input
            ref={inputRef}
            type="text"
            inputMode="decimal"
            className="ccp__num-input"
            aria-label={label}
            value={displayText}
            disabled={disabled}
            onFocus={() => setDraft(formatTemplateNumber(value))}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => {
              if (skipBlurCommitRef.current) {
                skipBlurCommitRef.current = false;
                setDraft(null);
                return;
              }
              commitDraft();
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commitDraft();
                inputRef.current?.blur();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                e.nativeEvent.stopImmediatePropagation?.();
                skipBlurCommitRef.current = true;
                setDraft(null);
                inputRef.current?.blur();
              }
            }}
          />
          {unit && <span className="ccp__unit" aria-hidden="true">{unit}</span>}
        </div>
      </div>
      <div className="ccp__pills" role="group" aria-label={label} hidden={isFree}>
        {presets.map((item) => (
          <button
            key={item.value}
            type="button"
            disabled={disabled}
            aria-pressed={value === item.value}
            title={item.tip}
            className={`ccp__pill-btn${value === item.value ? ' is-active' : ''}`}
            onClick={() => onChange(item.value)}
          >
            {item.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function ExtraParamRow({
  spec,
  value,
  isFree,
  onChange,
  disabled = false,
  disabledHint,
}: {
  spec: TemplateExtraParamSpec;
  value: TemplateExtraValue;
  isFree: boolean;
  onChange: (val: TemplateExtraValue) => void;
  disabled?: boolean;
  disabledHint?: string;
}) {
  const label = t(spec.labelKey as MessageKey);
  const hint = spec.hintKey ? t(spec.hintKey as MessageKey) : undefined;
  if (spec.kind === 'range') {
    const presets: NumberPresetItem[] = (spec.presets ?? []).map((p) => ({
      value: p.value,
      label: t(p.labelKey as MessageKey),
    }));
    return (
      <ContinuousParamRow
        isFree={isFree}
        label={label}
        hint={hint}
        value={typeof value === 'number' ? value : spec.defaultValue}
        range={spec}
        unit={spec.unit ?? ''}
        presets={presets}
        onChange={(v) => onChange(v)}
        disabled={disabled}
        disabledHint={disabledHint}
      />
    );
  }
  const items = spec.options.map((opt) => ({ value: opt.value, label: t(opt.labelKey as MessageKey) }));
  return (
    <div
      className={`ccp__ctrl-row${disabled ? ' is-disabled' : ''}`}
      title={disabled && disabledHint ? disabledHint : appendResetHint(hint, t('curve.resetLabelHint'))}
      aria-disabled={disabled || undefined}
    >
      <span
        className="ccp__ctrl-label ccp__ctrl-label--reset"
        onDoubleClick={disabled ? undefined : () => onChange(spec.defaultValue)}
      >
        {label}
      </span>
      <div className="ccp__pills" role="group" aria-label={label}>
        {items.map((item) => (
          <button
            key={String(item.value)}
            type="button"
            disabled={disabled}
            aria-pressed={value === item.value}
            className={`ccp__pill-btn${value === item.value ? ' is-active' : ''}`}
            onClick={() => onChange(item.value)}
          >
            {item.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export default memo(function CurveConfigPanel({
  config,
  onChange,
  fillDimmed = false,
}: {
  config: CurveConfig;
  onChange: (next: CurveConfig) => void;
  /** issue 294：曲线作用浮标处于 `fill` 时轻度置灰幅度与包络行并附提示 */
  fillDimmed?: boolean;
}) {
  // issue 242：分类筛选与「上次选用的模板」都是常态偏好，随 settings.curve 跨会话——
  // 组件卸载（胶囊收起 / 切走工具）不该把它们一起丢掉。合法性与迁移口径收在 CurveTool 一处。
  const category: TemplateCategoryFilter = config.templateCategory ?? 'all';
  const lastTemplateId = resolveLastTemplateId(config);

  const currentTemplate = config.templateId ? shapeTemplateById(config.templateId) : undefined;
  const templateActive = currentTemplate !== undefined;
  // issue 260：两页签节点同时保活以消除切换至「形状模板」时的首次挂载与字体回退尖峰；
  // 处于缓动页时，模板页以 `hidden` 收起并沿用 `lastTemplateId` 预热 18 张模板卡与偏向控件。
  const displayTemplate = currentTemplate ?? shapeTemplateById(lastTemplateId) ?? SHAPE_TEMPLATES[0]!;
  const isFreeMode = config.templateParamMode === 'free';
  const mirrored = !!config.templateMirrored;
  const ampScale = config.templateScale ?? 1;
  const densityScale = config.templateDensity ?? 1;
  const showMirror = templateSupportsMirror(displayTemplate);
  const showAmplitude = templateSupportsAmplitude(displayTemplate);
  const resolvedExtra = resolveTemplateExtra(displayTemplate, curveConfigExtraView(displayTemplate, config));
  const fillActive = fillDimmed;

  const updateExtra = (key: string, value: TemplateExtraValue) => {
    const merged = { ...(config.templateExtras?.[displayTemplate.id] ?? {}), [key]: value };
    const stripped = stripDefaultTemplateExtra(displayTemplate, merged);
    const nextExtras = { ...(config.templateExtras ?? {}) };
    if (stripped) nextExtras[displayTemplate.id] = stripped;
    else delete nextExtras[displayTemplate.id];
    const nextConfig: CurveConfig = { ...config };
    if (Object.keys(nextExtras).length > 0) nextConfig.templateExtras = nextExtras;
    else delete nextConfig.templateExtras;
    onChange(nextConfig);
  };

  // 振荡基线与包络是跨模板通用单值：写回配置而非按模板 ID 记 extras；范围/白名单在出口就收敛
  const updateExtraParam = (spec: TemplateExtraParamSpec, value: TemplateExtraValue) => {
    if (spec.key === 'baseline') {
      onChange({ ...config, templateBaseline: snapTemplateRangeValue(value, TEMPLATE_BASELINE_RANGE) });
      return;
    }
    if (spec.key === 'envelope') {
      onChange({ ...config, templateEnvelope: resolveTemplateEnvelope(value) });
      return;
    }
    updateExtra(spec.key, value);
  };

  const filteredTemplates = SHAPE_TEMPLATES.filter(
    (tp) => category === 'all' || tp.category === category,
  );

  return (
    <div className="ccp">
      {/* 顶部模式切换：缓动函数 | 形状模板 */}
      <div className="ccp__seg" role="tablist" aria-label={t('curve.title')}>
        <button
          type="button"
          role="tab"
          aria-selected={!templateActive}
          className={`ccp__seg-btn${!templateActive ? ' is-active' : ''}`}
          onClick={() => onChange({ ...config, templateId: null })}
        >
          {t('curve.mode.easing')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={templateActive}
          className={`ccp__seg-btn${templateActive ? ' is-active' : ''}`}
          onClick={() => onChange({ ...config, templateId: currentTemplate?.id ?? lastTemplateId })}
        >
          {t('curve.mode.template')}
        </button>
      </div>

      <div className="ccp__template" hidden={!templateActive}>
        <div className="ccp__tabs" role="tablist" aria-label={t('curve.templateShort')}>
          {TEMPLATE_CATEGORY_FILTERS.map((cat) => {
            const label = t(`curve.cat.${cat}` as MessageKey);
            return (
              <button
                key={cat}
                type="button"
                role="tab"
                aria-selected={category === cat}
                data-label={label}
                className={`ccp__tab${category === cat ? ' is-active' : ''}`}
                onClick={() => onChange({ ...config, templateCategory: cat })}
              >
                {label}
              </button>
            );
          })}
        </div>

        {/* 4 列 SVG 缩略图网格 */}
        <div className="ccp__grid">
          {filteredTemplates.map((tp) => {
            const active = displayTemplate.id === tp.id;
            const name = shapeLabel(tp.id);
            return (
              <button
                key={tp.id}
                type="button"
                aria-pressed={active}
                className={`ccp__card${active ? ' is-active' : ''}`}
                title={shapeTooltip(tp)}
                onClick={() => onChange({ ...config, templateId: tp.id, lastTemplateId: tp.id })}
              >
                <MiniTemplateSvg
                  template={tp}
                  width={46}
                  height={48}
                  mirrored={mirrored}
                  ampScale={ampScale}
                  densityScale={densityScale}
                  extra={curveConfigExtraView(tp, config)}
                />
                <span className="ccp__card-name">{name}</span>
              </button>
            );
          })}
        </div>

        {/* 底部控制区：按模板能力展示 偏向 + 幅度 + 段密/精度 + 模板专属参数 */}
        <div className="ccp__controls">

          {showMirror && (
            <div className="ccp__ctrl-row" title={appendResetHint(t('curve.dirHint'), t('curve.resetLabelHint'))}>
              <span
                className="ccp__ctrl-label ccp__ctrl-label--reset"
                onDoubleClick={() => onChange({ ...config, templateMirrored: !!DEFAULT_CURVE_CONFIG.templateMirrored })}
              >
                {t('curve.dir')}
              </span>
              <div className="ccp__pills" role="group" aria-label={t('curve.dir')}>
                <button
                  type="button"
                  aria-pressed={mirrored}
                  className={`ccp__pill-btn${mirrored ? ' is-active' : ''}`}
                  onClick={() => onChange({ ...config, templateMirrored: true })}
                >
                  {`↰ ${t('curve.dirLeft')}`}
                </button>
                <button
                  type="button"
                  aria-pressed={!mirrored}
                  className={`ccp__pill-btn${!mirrored ? ' is-active' : ''}`}
                  onClick={() => onChange({ ...config, templateMirrored: false })}
                >
                  {`${t('curve.dirRight')} ↱`}
                </button>
              </div>
            </div>
          )}

          {showAmplitude && (
            <ContinuousParamRow
              isFree={isFreeMode}
              label={t('curve.scale')}
              hint={t('curve.scaleHint')}
              value={ampScale}
              range={TEMPLATE_SCALE_RANGE}
              unit="×"
              presets={TEMPLATE_SCALES.map((s) => ({
                value: s,
                label: t(`curve.scale.${s}` as MessageKey),
                tip: t(`curve.scaleTip.${s}` as MessageKey),
              }))}
              onChange={(s) => onChange({ ...config, templateScale: s })}
              disabled={fillActive}
              disabledHint={t('curve.apply.fillIgnores')}
            />
          )}

          {displayTemplate.adjustableDensity ? (
            <ContinuousParamRow
              isFree={isFreeMode}
              label={t('curve.density')}
              hint={t('curve.densityHint')}
              value={densityScale}
              range={TEMPLATE_DENSITY_RANGE}
              unit="×"
              presets={TEMPLATE_DENSITIES.map((d) => ({
                value: d,
                label: t(`curve.density.${d}` as MessageKey),
                tip: t(`curve.densityTip.${d}` as MessageKey),
              }))}
              onChange={(d) => onChange({ ...config, templateDensity: d })}
            />
          ) : templateActive ? (
            <PrecisionRow config={config} onChange={onChange} />
          ) : null}

          {displayTemplate.extraParams?.map((spec) => (
            <ExtraParamRow
              key={spec.key}
              spec={spec}
              isFree={isFreeMode}
              value={resolvedExtra[spec.key] ?? spec.defaultValue}
              onChange={(val) => updateExtraParam(spec, val)}
              disabled={fillActive && spec.key === 'envelope'}
              disabledHint={t('curve.apply.fillIgnores')}
            />
          ))}
        </div>
      </div>

      {/* 缓动函数视图（issue 242）：上排缓动型胶囊 → 5×2 缓动族缩略图网格 → 底部精度 */}
      <div className="ccp__easing" hidden={templateActive}>
          <div className="ccp__pills" role="group" aria-label={t('curve.type')}>
            {EASING_TYPES.map((tp) => (
              <button
                key={tp}
                type="button"
                aria-pressed={config.type === tp}
                title={easingTypeLabel(tp)}
                className={`ccp__pill-btn${config.type === tp ? ' is-active' : ''}`}
                onClick={() => onChange({ ...config, type: tp })}
              >
                {easingTypeShort(tp)}
              </button>
            ))}
          </div>

          <div className="ccp__easing-grid" role="group" aria-label={t('curve.family')}>
            {EASING_FAMILIES.map((family) => {
              const label = easingFamilyLabel(family);
              const { primary, secondary } = splitBilingualLabel(label);
              const active = config.family === family;
              return (
                <button
                  key={family}
                  type="button"
                  aria-pressed={active}
                  title={label}
                  className={`ccp__easing-card${active ? ' is-active' : ''}`}
                  onClick={() => onChange({ ...config, family })}
                >
                  <MiniEasingSvg family={family} type={config.type} width={44} height={46} />
                  <span className="ccp__card-name">{primary}</span>
                  {secondary && <span className="ccp__card-sub">{secondary}</span>}
                </button>
              );
            })}
          </div>

          {!templateActive && (
            <PrecisionRow config={config} onChange={onChange} />
          )}
        </div>
    </div>
  );
});
