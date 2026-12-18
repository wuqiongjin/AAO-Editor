// 画布左上角的镜像模式胶囊（issue 270 / ADR-0026）：
// 只在**镜像持工具态**出现，显示当前模式（左右翻转 / 上下翻转）；点开 = 两行模式选择（各带切换键与执行键）。
// 切走工具即消失（工具态本身没了）；选择只改 settings.mirrorMode，不执行、不改持工具态；下次沿用。
//
// a11y 采用 ADR-0026 允许的简化档：两枚 `aria-pressed` 双按钮（照 PatternPastePill），不保留半成品 radiogroup。
import { memo } from 'react';
import { ChevronDown, FlipHorizontal2, FlipVertical2 } from 'lucide-react';
import { useConfig } from '../../app/providers/ConfigProvider';
import { useUI } from '../../app/ProviderTree';
import { formatKey, type FunctionId } from '../../settings/ShortcutConfig';
import type { MirrorMode } from '../../chart/editing/TimeMirror';
import { t, type MessageKey } from '../../i18n';
import { useCanvasCapsule } from './useCanvasCapsule';
import { useCapsuleMaxHeight } from './useCapsuleMaxHeight';
import { useCapsuleWheelContainment } from './useCapsuleWheelContainment';
import { useSuppressEnterAnimOnPlay } from '../../ui/useSuppressEnterAnimOnPlay';
import './CanvasCapsule.css';
import './MirrorOptionsCapsule.css';

const MODES: {
  id: MirrorMode;
  icon: typeof FlipHorizontal2;
  labelKey: MessageKey;
  switchId: FunctionId;
  execId: FunctionId;
}[] = [
  { id: 'horizontal', icon: FlipHorizontal2, labelKey: 'mirror.mode.horizontal', switchId: 'switchMirror', execId: 'execMirror' },
  { id: 'vertical', icon: FlipVertical2, labelKey: 'mirror.mode.vertical', switchId: 'switchMirrorVertical', execId: 'execMirrorVertical' },
];

export default memo(function MirrorOptionsCapsule() {
  const { armedTool } = useUI();
  const { settings, setMirrorMode } = useConfig();
  const visible = armedTool === 'mirror';
  const mode = settings.mirrorMode ?? 'horizontal';
  const { open, toggle, dismiss, rootRef, pillRef } = useCanvasCapsule(visible);
  useCapsuleMaxHeight(rootRef, visible);
  useCapsuleWheelContainment(rootRef, visible);
  useSuppressEnterAnimOnPlay(rootRef, visible);

  const current = mode === 'vertical' ? MODES[1]! : MODES[0]!;
  const CurrentIcon = current.icon;
  const modeText = t(current.labelKey);
  const bodyId = 'mirror-capsule-body';

  return (
    <div className={`ccap mirror-cap${open ? ' is-open' : ''}`} ref={rootRef} hidden={!visible}>
      <button
        ref={pillRef}
        type="button"
        className="ccap__pill"
        aria-label={`${t('mirror.title')}：${modeText}`}
        aria-expanded={open}
        aria-controls={bodyId}
        title={t('mirror.title')}
        onClick={toggle}
      >
        <span className="ccap__tag">{t('mirror.title')}</span>
        <CurrentIcon size={14} className="mirror-cap__icon" aria-hidden="true" />
        <span className="ccap__sum">{modeText}</span>
        <ChevronDown size={13} className="ccap__chev" />
      </button>

      <div className="ccap__body mirror-cap__body" id={bodyId} role="group" aria-label={t('mirror.title')} hidden={!open}>
        {MODES.map(({ id, icon: Icon, labelKey, switchId, execId }) => {
          const active = id === mode;
          const switchKey = formatKey(settings.shortcuts[switchId]);
          const execKey = formatKey(settings.shortcuts[execId]);
          return (
            <button
              key={id}
              type="button"
              className={`mirror-cap__row${active ? ' is-active' : ''}`}
              aria-pressed={active}
              onClick={() => {
                setMirrorMode(id);
                dismiss();
                pillRef.current?.focus();
              }}
            >
              <Icon size={14} className="mirror-cap__icon" aria-hidden="true" />
              <span className="mirror-cap__name">{t(labelKey)}</span>
              <span className="mirror-cap__keys">
                {switchKey !== '—' && <kbd>{switchKey}</kbd>}
                {execKey !== '—' && <kbd>{execKey}</kbd>}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
});
