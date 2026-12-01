// 等级区间筛选（票 69；2026-12-01 验收回修）：两枚紧凑数字框，空 = 不限。
//
// 为什么不用下拉：等级不是 1..35 的封闭集合（实曲有 36+），把 1..35 摊成两列选项，
// 在筛选条里又长又丑，而且默认那格永远显示「不限」，和旁边的难度芯片比重量失衡。
// 为什么不是「每次按键 Number(...)」：空串在 JS 里是 0，删到一半就落 0。这里用字符串草稿：
// 空 = 不限，非负整数才提交，非法 / 小数回退，失焦 / 回车提交，Esc 回退。
import { useEffect, useRef, useState } from 'react';
import { t } from '../../../i18n';

export interface LevelRange {
  min: number | null;
  max: number | null;
}

const draftOf = (value: number | null) => (value == null ? '' : String(value));

/** 单边输入：只收非负整数；空串提交 null（= 不限） */
function LevelBound({ value, ariaLabel, onCommit }: {
  value: number | null;
  ariaLabel: string;
  onCommit: (next: number | null) => void;
}) {
  const [draft, setDraft] = useState(() => draftOf(value));
  const editingRef = useRef(false);
  // 外部改值（联动 / 清除）只在非编辑态同步，别把正在输入的半截数字盖掉
  useEffect(() => {
    if (!editingRef.current) setDraft(draftOf(value));
  }, [value]);

  const commit = (raw: string) => {
    editingRef.current = false;
    const text = raw.trim();
    if (text === '') {
      setDraft('');
      if (value !== null) onCommit(null);
      return;
    }
    // 等级没有小数；'2a' 这类半截输入按非法回退，不让 parseInt 替用户猜
    if (!/^\d{1,4}$/.test(text)) {
      setDraft(draftOf(value));
      return;
    }
    const next = Number.parseInt(text, 10);
    setDraft(String(next));
    if (next !== value) onCommit(next);
  };

  return (
    <input
      type="text"
      inputMode="numeric"
      className="off-filters__lv-input"
      data-esc-layer=""
      value={draft}
      placeholder={t('projects.filterLevelAny')}
      aria-label={ariaLabel}
      onFocus={(e) => {
        editingRef.current = true;
        e.currentTarget.select();
      }}
      onChange={(e) => {
        editingRef.current = true;
        setDraft(e.target.value);
      }}
      onBlur={(e) => {
        if (editingRef.current) commit(e.currentTarget.value);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit(e.currentTarget.value);
          e.currentTarget.blur();
        } else if (e.key === 'Escape') {
          // 只回退这一格：Dialog 在 window 捕获阶段接管 Esc，靠 input 上的 data-esc-layer 让它让位，
          // 否则这里（React 冒泡层）根本轮不到，Esc 会把整个弹窗关掉。
          e.preventDefault();
          e.stopPropagation();
          editingRef.current = false;
          setDraft(draftOf(value));
          e.currentTarget.blur();
        }
      }}
    />
  );
}

export function LevelRangeFilter({ min, max, onChange }: {
  min: number | null;
  max: number | null;
  onChange: (next: LevelRange) => void;
}) {
  return (
    <div className="off-filters__lv" role="group" aria-label={t('projects.official.filterLevel')}>
      <span>{t('projects.official.filterLevel')}</span>
      <LevelBound
        value={min}
        ariaLabel={t('projects.official.filterLevelMin')}
        // 最低高于已知最高 → 清掉最高（用户刚改的这端说了算），不是把区间收成单点
        onCommit={(next) => onChange({ min: next, max: next != null && max != null && next > max ? null : max })}
      />
      <span aria-hidden>–</span>
      <LevelBound
        value={max}
        ariaLabel={t('projects.official.filterLevelMax')}
        onCommit={(next) => onChange({ min: min != null && next != null && next < min ? null : min, max: next })}
      />
    </div>
  );
}
