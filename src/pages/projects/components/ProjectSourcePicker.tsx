// 复制工程的选源列表（chart-projects 47）：从一堆工程里挑一个模板。
//
// 为什么不是原生 select：名字不是身份——未命名都叫「未命名工程」、副本都带「（副本）」，
// 同名工程在 `name（N 张谱面）` 里直接坍缩成同一行。这里用摘要里已有的封面 / 歌手 /
// 谱面 chips / 最近修改把它们分开。
//
// 选中语义用按钮 + aria-pressed，不挂 listbox/option：那两种 role 承诺方向键 roving
// tabindex，本组件没做；每行是独立 Tab 站已经是完整可用的键盘路径。
// 再点已选行 = 取消（票 49）：aria-pressed 是 toggle 语义，选中态必须能弹起；
// 取消后由弹窗侧走既有未选分支（主按钮禁用、底栏「先选一个工程」）。
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Check, Search } from 'lucide-react';
import type { ProjectSummary } from '../../../project/ChartProject';
import { DIFF_COLORS, DIFF_NAMES, DIFF_SHORT } from '../../../project/projectCatalog';
import { projectTimeAt } from '../../../project/projectSort';
import { displayProjectName } from '../../../project/ui/projectUi';
import { useNow } from '../../../app/ProviderTree';
import { t, tPlural } from '../../../i18n';
import { projectTimeTag, relTime, statusLabel } from '../projectFormat';
import { Cover } from './ProjectBits';

/** 行内最多画几枚难度 chips；余下折成 +N，别让一行随谱面数长高 */
const MAX_CHIPS = 4;

/** chips 的 title：难度全名 · 等级 · 状态（票 47 的「名字不是身份」） */
const chipTitle = (chart: ProjectSummary['charts'][number]) =>
  `${DIFF_NAMES[chart.diff]} ${chart.level ?? '—'} · ${statusLabel(chart)}`;

export function ProjectSourcePicker({
  projects, selectedId, currentId, onSelect,
}: {
  projects: ProjectSummary[];
  selectedId: string | null;
  /** 当前工程（「当前」标签）；只影响展示，不影响选中 */
  currentId?: string | null;
  /** 传 null = 取消选中（再点已选行） */
  onSelect: (id: string | null) => void;
}) {
  // 时间文案走共享 ticker（issue 36）：弹窗挂在 Dialog 的 portal 里，不在 hub 的子树下，
  // 从外面传 now 会冻在打开那一刻，30s 一跳只有组件自己订阅才生效。
  const now = useNow();
  const [search, setSearch] = useState('');
  const selectedRef = useRef<HTMLButtonElement>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter((p) => (
      displayProjectName(p).toLowerCase().includes(q)
      || (p.artist ?? '').toLowerCase().includes(q)
    ));
  }, [projects, search]);

  // 预选行滚到可见（卡片 ⋯ 入口可能点在列表深处）。jsdom 没有 scrollIntoView —— 必须可选调用。
  useEffect(() => {
    selectedRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [selectedId]);

  return (
    <div className="pcp">
      <div className="pcp__head">
        <label className="pcp__search">
          <Search size={14} aria-hidden />
          <input
            value={search}
            autoFocus={selectedId == null}
            placeholder={t('projects.copySearchPlaceholder')}
            aria-label={t('projects.copySearchPlaceholder')}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <span className="pcp__count pp-muted">
          {tPlural('projects.copyCount', filtered.length)}
        </span>
      </div>

      {filtered.length === 0 ? (
        <div className="pcp__empty">
          <b>{t('projects.copySearchEmpty')}</b>
          <span className="pp-muted">{t('projects.copySearchEmptyHint')}</span>
          <button type="button" className="pp-btn" onClick={() => setSearch('')}>
            {t('projects.copySearchClear')}
          </button>
        </div>
      ) : (
        <div className="pcp__list" role="group" aria-label={t('projects.copyListLabel')}>
          {filtered.map((p) => {
            const isSelected = p.id === selectedId;
            const hidden = p.charts.slice(MAX_CHIPS);
            return (
              <button
                key={p.id}
                ref={isSelected ? selectedRef : undefined}
                type="button"
                data-project-id={p.id}
                aria-pressed={isSelected}
                title={displayProjectName(p)}
                className={`pcp-row${isSelected ? ' is-selected' : ''}`}
                onClick={() => onSelect(isSelected ? null : p.id)}
              >
                <span className="pcp-row__check" aria-hidden>{isSelected && <Check size={13} />}</span>
                <Cover project={p} size={44} />
                <span className="pcp-row__main">
                  <span className="pcp-row__title">
                    <b className={p.name ? '' : 'pp-muted'}>{displayProjectName(p)}</b>
                    {p.id === currentId && <em className="pp-current-tag">{t('projects.current')}</em>}
                  </span>
                  <span className="pcp-row__sub">{p.artist ?? t('projects.artistMissing')}</span>
                </span>
                <span className="pcp-row__chips">
                  {p.charts.slice(0, MAX_CHIPS).map((c) => (
                    <span
                      key={c.id}
                      className="pcp-chip"
                      style={{ '--c': DIFF_COLORS[c.diff] } as CSSProperties}
                      title={chipTitle(c)}
                    >
                      <i>{DIFF_SHORT[c.diff]}</i><b>{c.level ?? '—'}</b>
                    </span>
                  ))}
                  {hidden.length > 0 && (
                    <span
                      className="pcp-chip pcp-chip--more"
                      title={hidden.map(chipTitle).join(' · ')}
                    >
                      {t('projects.copyMoreCharts', { count: hidden.length })}
                    </span>
                  )}
                </span>
                <span className="pcp-row__meta">
                  <span>{t('projects.copyChartCount', { count: p.charts.length })}</span>
                  <span>{projectTimeTag('lastModified')} {relTime(projectTimeAt(p, 'lastModified'), now)}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
