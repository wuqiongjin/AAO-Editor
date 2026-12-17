// 曲线作用浮标（Curve apply chip，issue 294 / ADR-0009 2026-12-17 修订）：
// 曲线工具对既有弯曲段执行替换后，在同行轨外浮出「替换 | 沿线 | 填充 · ✓」供事后改口；
// 两阶段响应曲线面板调参（未点浮标前改面板即落定，点过后开启基于原曲线的实时重算），
// 改口通过原子替换栈顶历史（replaceTopNotes）只占 1 步撤销且不误清选区。
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import { useEditing, usePlaybackState, useUI } from '../../app/ProviderTree';
import type { SpanApplyMode } from '../../chart/editing/ShapeTemplates';
import { notesEqual } from '../../chart/editing/NotesEqual';
import {
  availableSpanApplyModes,
  computeSessionBounds,
  placeCurveApplyChip,
  recomputeSessionNotes,
  type CurveApplySession,
} from '../../chart/editing/CurveApplySession';
import { t, type MessageKey } from '../../i18n';
import {
  getCurveApplySession,
  setCurveApplySession,
  useCurveApplyAnchor,
  useCurveApplySession,
} from '../../chart/editing/curveApplyStore';
import './CurveApplyChip.css';

interface CurveApplyChipProps {
  /** 应用壳工作台激活态：切去其它页面时立即落定关闭 */
  active?: boolean;
}

const DEFAULT_CHIP_W = 160;
const DEFAULT_CHIP_H = 28;

export default memo(function CurveApplyChip({ active = true }: CurveApplyChipProps) {
  const session = useCurveApplySession();
  const anchor = useCurveApplyAnchor();
  const { notes, replaceTopNotes } = useEditing();
  const { armedTool, curveConfig, beatDisplay } = useUI();
  const { isPlaying } = usePlaybackState();
  const chipRef = useRef<HTMLDivElement>(null);
  const [chipSize, setChipSize] = useState({ w: DEFAULT_CHIP_W, h: DEFAULT_CHIP_H });

  const reapply = useCallback(
    (
      cur: CurveApplySession,
      patch: Partial<Pick<CurveApplySession, 'mode' | 'config' | 'engaged'>>,
    ) => {
      const nextMode = patch.mode ?? cur.mode;
      const nextConfig = patch.config ?? cur.config;
      const nextEngaged = patch.engaged ?? cur.engaged;
      const nextNotes = recomputeSessionNotes(
        cur.baseNotes,
        cur.targets,
        nextConfig,
        nextMode,
        beatDisplay,
      );
      const changed = !notesEqual(notes, nextNotes);
      const appliedNotes = changed ? nextNotes : notes;
      const nextBounds = computeSessionBounds(appliedNotes, cur.targets, beatDisplay) ?? cur.bounds;
      if (changed) replaceTopNotes(nextNotes);
      setCurveApplySession({
        ...cur,
        mode: nextMode,
        config: nextConfig,
        engaged: nextEngaged,
        appliedNotes,
        bounds: nextBounds,
      });
    },
    [beatDisplay, notes, replaceTopNotes],
  );

  // 外部编辑 / 手动撤销 / 切谱使 notes 脱离当前快照 → 落定关闭
  useEffect(() => {
    if (session && notes !== session.appliedNotes) setCurveApplySession(null);
  }, [session, notes]);

  // 切走曲线工具 / 开始播放 / 离开工作台页 → 落定关闭
  useEffect(() => {
    if (session && (armedTool !== 'curve' || isPlaying || !active)) {
      setCurveApplySession(null);
    }
  }, [session, armedTool, isPlaying, active]);

  // 目标段完全滚出视口 → 自动落定关闭
  useEffect(() => {
    if (session && anchor && (anchor.bottom < 0 || anchor.top > anchor.canvasH)) {
      setCurveApplySession(null);
    }
  }, [session, anchor]);

  // 两阶段响应曲线面板调参：
  // - 阶段一（!engaged）：用户未碰浮标，改曲线面板 = 准备画下一条 → 直接落定关闭，不反改旧段；
  // - 阶段二（engaged）：用户主动点过浮标 → 基于原曲线实时重算（切到不支持模板自动回落 replace）。
  useEffect(() => {
    if (!session || curveConfig === session.config) return;
    if (!session.engaged) {
      setCurveApplySession(null);
      return;
    }
    const modes = availableSpanApplyModes(curveConfig);
    if (modes.length < 2) {
      // 切到缓动页或不支持叠加的模板（如 step）：按新配置降级替换一次并直接落定关闭，不留隐形僵尸会话
      const nextNotes = recomputeSessionNotes(session.baseNotes, session.targets, curveConfig, 'replace', beatDisplay);
      if (!notesEqual(notes, nextNotes)) replaceTopNotes(nextNotes);
      setCurveApplySession(null);
      return;
    }
    const nextMode = modes.includes(session.mode) ? session.mode : 'replace';
    reapply(session, { config: curveConfig, mode: nextMode });
  }, [session, curveConfig, beatDisplay, notes, replaceTopNotes, reapply]);

  // Esc（ADR-0008 §7 第①档瞬时浮层）：仅落定关闭浮标，不推进画布五档链；有模态弹窗或已被消费时让位
  useEffect(() => {
    if (!session) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setCurveApplySession(null);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [session]);

  const modes = useMemo(
    () => (session ? availableSpanApplyModes(session.config) : []),
    [session],
  );

  // 实测浮标 DOM 宽高（兼容英文长文案与 70%–150% 界面字号缩放）
  useLayoutEffect(() => {
    const el = chipRef.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    if (w > 0 && h > 0 && (Math.abs(w - chipSize.w) >= 1 || Math.abs(h - chipSize.h) >= 1)) {
      setChipSize({ w, h });
    }
  }, [modes.length, chipSize.w, chipSize.h, session]);

  if (!session || !anchor || modes.length < 2) return null;

  const place = placeCurveApplyChip(anchor, chipSize.w, chipSize.h);
  if (!place) return null;

  const handleSelectMode = (mode: SpanApplyMode) => {
    const cur = getCurveApplySession();
    if (!cur) return;
    if (cur.mode === mode) {
      if (!cur.engaged) setCurveApplySession({ ...cur, engaged: true });
      return;
    }
    reapply(cur, { mode, engaged: true });
  };

  return (
    <>
      {place.leader && (
        <div
          className="cac__leader"
          style={{
            left: place.leader.x1,
            top: place.leader.y,
            width: Math.max(0, place.leader.x2 - place.leader.x1),
          }}
          aria-hidden="true"
        />
      )}
      <div
        ref={chipRef}
        className={`cac cac--${place.side}${session.engaged ? ' is-engaged' : ''}`}
        style={{ left: place.left, top: place.top }}
        role="group"
        aria-label={t('curve.apply.chipAria')}
        title={t('curve.apply.chipHint')}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {modes.map((m) => (
          <button
            key={m}
            type="button"
            className={`cac__seg${session.mode === m ? ' is-active' : ''}`}
            aria-pressed={session.mode === m}
            title={t(`curve.apply.${m}Hint` as MessageKey)}
            onClick={() => handleSelectMode(m)}
          >
            {t(`curve.apply.${m}` as MessageKey)}
          </button>
        ))}
        <button
          type="button"
          className="cac__done"
          aria-label={t('curve.apply.done')}
          title={t('curve.apply.doneHint')}
          onClick={() => setCurveApplySession(null)}
        >
          <Check size={13} />
        </button>
      </div>
    </>
  );
});
