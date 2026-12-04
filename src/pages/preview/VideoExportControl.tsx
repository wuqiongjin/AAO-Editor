// 动态形态工具栏的**导出入口**（chart-preview 07；票 20 定案：这一枚随本票落地，不做禁用占位钮）。
//
// 两块，都是**非模态**（票面：长谱导出不得阻塞页面交互）：
//   ① 规格弹层（文件格式 / 清晰度 / 声音 + 说明行 + 开始导出）—— 与「显示」面板同一套浮层壳；
//   ② 进度卡（按帧数走 + 取消 + 失败文案）—— portal 到 body、贴视口右下角，不带 scrim。
//
// **控件词汇与「显示」面板同一套**：
//   - **文件格式** / **清晰度** = 下拉（`.select-control`，同「图像品质」「轨道颜色」）；
//   - **声音** = 开关（`.switch`，同「色觉辅助」）——开 = 视频带声音，状态在控件上，不靠说明句；
//   - **文件格式**默认「自动（推荐）」= 按本机编码能力挑最通用的一格；
//   - **清晰度**只给档位名（1080p / 720p），尺寸在触发钮的 tooltip；
//   - **文案去术语化**：不说「容器」「编码器」「H.264 / AAC」；说明行见 `outcomeNote`。
//
// 为什么不复用全站弹窗壳：弹窗是模态的，导出期间会把舞台与工具栏整块遮住 ——
// 而导出一次可能要好几分钟（06 §5.4：软光栅下 1080p 约 0.26× 实时），那几分钟页面应当还能用。
//
// 组件本身**纯展示**（规格 / 进度 / 文案都从 props 进），跑导出的是 `useVideoExport` ——
// 锁测因此能在 jsdom 里直接驱动它，不必伪造 WebCodecs。
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Clapperboard, HelpCircle, X } from 'lucide-react';
import IconButton from '../../ui/IconButton';
import { t, type MessageKey } from '../../i18n';
import {
  CONTAINER_FALLBACK_ORDER,
  ENDING_SECONDS,
  EXPORT_FPS,
  OPENING_ITEM_IDS,
  OPENING_SECONDS,
  VIDEO_EXPORT_TIERS,
  isAacCodec,
  probeVideoExportSupport,
  tierOf,
  type EndingStamp,
  type OpeningItemId,
  type VideoContainerChoice,
  type VideoExportProgress,
  type VideoExportSupport,
  type VideoTierId,
} from '../../preview';
import type { VideoExportNotice, VideoExportSpec } from './useVideoExport';
// 面板定位的量算与「显示」面板共用一份（同一块浮层壳，盒宽口径必须一致，见 issue 29）
import { panelLayoutFor } from './PreviewDisplayPanel';
// 浮层复用菜单壳（与 PreviewDisplayPanel 同因：`.pp-menu__*` 定义在 ProjectsPage.css）
import '../projects/ProjectsPage.css';
import './PreviewPage.css';

/** 一行：[标签] [控件]（与「显示」面板同一套行版式；标签不许被控件挤成竖排） */
function Row({
  label, disabled, children,
}: { label: string; disabled?: boolean; children: React.ReactNode }) {
  return (
    <div className={`pvex__row${disabled ? ' is-disabled' : ''}`}>
      <div className="pvex__row-text"><strong>{label}</strong></div>
      {children}
    </div>
  );
}

/** 下拉（与「显示」面板同一枚 `.select-control`——图像品质 / 轨道颜色那一套，不新造样式） */
function Select<T extends string>({
  value, label, options, onChange, disabled,
}: {
  value: T;
  label: string;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  return (
    <select
      className="select-control"
      value={value}
      aria-label={label}
      disabled={disabled}
      onChange={(e) => {
        const hit = options.find((o) => o.value === e.target.value);
        if (hit) onChange(hit.value);
      }}
    >
      {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  );
}

/**
 * 分段组的标题 + 可选的问号说明（说明不单独占行：点问号弹一小片气泡）。
 * 自持展开态与"点外面收起"—— 两个分段组（开场 / 结尾）各有一枚，互不牵连。
 */
function GroupHead({ title, help }: { title: string; help?: string }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [open]);

  return (
    <div className="pvex__group-title-wrap" ref={wrapRef}>
      <h4 className="pvex__group-title">{title}</h4>
      {help && (
        <>
          <button
            type="button"
            className={`pvex__help-btn${open ? ' is-active' : ''}`}
            title={help}
            aria-label={help}
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            <HelpCircle size={13} />
          </button>
          {open && (
            <div className="pvex__help-popover" role="tooltip">
              {help}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** 开关（与「显示」面板同一枚 `.switch`——色觉辅助那一套）：开 / 关本身就是状态，不需要说明句 */
function Toggle({
  label, checked, disabled, onChange,
}: { label: string; checked: boolean; disabled?: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`switch${checked ? ' is-on' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  );
}

/** 进度卡的阶段文案 */
function phaseText(progress: VideoExportProgress): string {
  if (progress.phase === 'frames') {
    return t('preview.video.export.phase.frames', { frame: progress.frame, total: progress.totalFrames });
  }
  return t(`preview.video.export.phase.${progress.phase}` as MessageKey);
}

/**
 * 文件格式行下的说明行（`probeVideoExportSupport` 的结论，与真正导出同一判定）。
 *
 * 口径：**常识不占行** —— MP4 + 有 AAC 不出现（MP4 到处能放人人知道）；WebM 的兼容面用户未必知道，
 * 讲；自动降级与 mp4 + Opus 要讲（用户需要应对）。探不出结论不占位（探测中不占行，issue 40：避免
 * 打开弹窗瞬间因临时占位文字撑开高度又收缩的视觉闪烁）；"能不能导出来"归 `unsupported` 那条。
 * 措辞去术语化：不出现容器 / codec 名。
 */
function outcomeNote(
  support: VideoExportSupport | null,
  _probing: boolean,
  choice: VideoContainerChoice,
  muted: boolean,
): string | null {
  // 探不出结论不占位（探测中不占行，issue 40）：避免打开弹窗瞬态高度抖动，仅在探出异常结论时才展示说明行
  if (!support) return null;
  if (!support.ok) return t('preview.video.export.unsupported');
  if (support.container === 'mp4') {
    // 静音导出文件里**没有音轨**，"MP4 放不出"这个前提不成立 ⇒ 警告是假命题，不占行
    // （此时探测回 audioCodec = null 只是"没探音频"，不是"本机没有 AAC"）
    if (muted) return null;
    // 有 AAC ⇒ 无可补充（常识）；无 AAC ⇒ mp4 壳装 Opus，要警告
    return support.audioCodec && isAacCodec(support.audioCodec)
      ? null
      : t('preview.video.export.note.mp4Opus');
  }
  return choice === 'auto'
    ? t('preview.video.export.note.webmFallback')
    : t('preview.video.export.note.webm');
}

/**
 * 视频开场的设置视图（chart-preview 30）：组件纯展示，设置从 props 进。
 * 口径同「导出信息」组（总开关 + 缩进子项区，关掉置灰）。
 */
export interface VideoExportOpeningView {
  enabled: boolean;
  items: Record<OpeningItemId, boolean>;
  /** 入场人潮音效（票 93，默认开）：关段时置灰、值保留 */
  sfx: boolean;
}

/**
 * 结尾画面的设置视图（chart-preview 52）：总开关 + 结算形态下拉。
 *
 * 三档（ALL PERFECT / FULL COMBO / CLEAR）都能选（2026-11-09 用户验收：CLEAR 正式支持）。
 * `clear` = 普通 Clear：无中央章、无角标，但仍有金星徽与普通烟花。形态是渲染层 / 音效的
 * 输入（`settings.export.ending.stamp`）；默认仍是 AP。
 */
export interface VideoExportEndingView {
  enabled: boolean;
  /** 结算形态：`ap` = ALL PERFECT、`fc` = FULL COMBO、`clear` = 普通 Clear */
  stamp: EndingStamp;
  /** 结尾音效（票 93，默认开）：一个开关同管人声 + 伴奏两层；关段时置灰、值保留 */
  sfx: boolean;
}

/** 弹窗里「结算形态」三档全暴露（与 `ENDING_STAMP_IDS` 归一化白名单同序） */
const ENDING_STAMP_CHOICES = ['ap', 'fc', 'clear'] as const satisfies readonly EndingStamp[];

export interface VideoExportControlProps {
  /** 没有可导出的谱面 / 素材未就绪 */
  disabled?: boolean;
  spec: VideoExportSpec;
  /** 结尾画面设置（null = 本弹层不显示结尾那一组） */
  ending?: VideoExportEndingView | null;
  /** 改结尾画面设置：只传要改的字段（`updateSettings` 段内合并） */
  onEndingChange?: (patch: Partial<VideoExportEndingView>) => void;
  /** 视频开场设置（null = 本弹层不显示开场那一组） */
  opening?: VideoExportOpeningView | null;
  /**
   * 改开场设置：**只传要改的那一段**（`{ enabled }` 或 `{ items: {...全量} }`）。
   * 由调用处做两段合并（`mergeOpening`）—— `updateSettings({export})` 是浅合并，
   * 这里直接传嵌套对象会把没提的项抹掉。
   */
  onOpeningChange?: (patch: { enabled?: boolean; items?: Record<OpeningItemId, boolean>; sfx?: boolean }) => void;
  onSpecChange: (patch: Partial<VideoExportSpec>) => void;
  onStart: () => void;
  onCancel: () => void;
  /** null = 空闲（进度卡不出现） */
  progress: VideoExportProgress | null;
  /** 已点取消、域层还在收尾（票 67）：卡片立刻换文案并锁住取消钮 */
  cancelling?: boolean;
  /** 结果文案（失败 / 编码器不可用 / 已取消） */
  notice: VideoExportNotice | null;
  /** 清除结果文案 */
  onDismissNotice?: () => void;
  /** 本机实际会用的编码组合（null = 还没探 / 由面板自己探） */
  support?: VideoExportSupport | null;
  probing?: boolean;
  /** 测试注入：若传入则面板打开时 idle 后再调，避免 PreviewPage 同步 setState */
  onProbe?: () => void;
}

export default function VideoExportControl({
  disabled = false,
  spec,
  ending = null,
  onEndingChange,
  opening = null,
  onOpeningChange,
  onSpecChange,
  onStart,
  onCancel,
  progress,
  cancelling = false,
  notice,
  onDismissNotice,
  support,
  probing = false,
  onProbe,
}: VideoExportControlProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const [localSupport, setLocalSupport] = useState<VideoExportSupport | null>(null);
  const [probedKey, setProbedKey] = useState<string | null>(null);
  const btnRef = useRef<HTMLSpanElement>(null);
  /** 面板 portal 到 body ⇒ 它**不在** `btnRef` 里，判"点外面"必须把它也算进来 */
  const panelRef = useRef<HTMLDivElement>(null);

  const tier = tierOf(spec.tier);
  const busy = progress != null;
  const specKey = `${spec.tier}|${spec.muted}|${spec.container}`;
  const parentOwnsSupport = support !== undefined;
  const resolvedSupport = parentOwnsSupport ? support : (probedKey === specKey ? localSupport : null);

  // 票 87：探测排进 idle，不在 PreviewPage 上同步 setProbing；规格没变就复用上次结论。
  useEffect(() => {
    if (!open || parentOwnsSupport) return;
    if (probedKey === specKey) return;
    let idleId: number | undefined;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let rafId = 0;
    let cancelled = false;
    const scheduleProbe = () => {
      const run = () => {
        if (cancelled) return;
        if (onProbe) {
          setProbedKey(specKey);
          onProbe();
          return;
        }
        void probeVideoExportSupport({
          tier: spec.tier,
          muted: spec.muted,
          preferred: spec.container,
        }).then((result) => {
          if (cancelled) return;
          setProbedKey(specKey);
          setLocalSupport(result);
        }).catch(() => {
          if (cancelled) return;
          setProbedKey(specKey);
          setLocalSupport(null);
        });
      };
      const idle = globalThis as {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        cancelIdleCallback?: (id: number) => void;
      };
      if (typeof idle.requestIdleCallback === 'function') {
        idleId = idle.requestIdleCallback(run, { timeout: 400 });
      } else {
        timeoutId = window.setTimeout(run, 0);
      }
    };
    // 先让面板那一帧画完，探测不要跟挂载挤在同一次 longtask 里。
    rafId = requestAnimationFrame(() => scheduleProbe());
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      const idle = globalThis as { cancelIdleCallback?: (id: number) => void };
      if (idleId != null) idle.cancelIdleCallback?.(idleId);
      if (timeoutId != null) window.clearTimeout(timeoutId);
    };
  }, [open, parentOwnsSupport, probedKey, specKey, onProbe, spec.tier, spec.muted, spec.container]);

  /** 量触发钮定面板位；等值守卫免得平白制造一次重渲 */
  const computePos = useCallback(() => {
    const btn = btnRef.current;
    if (!btn) return;
    const next = panelLayoutFor(btn.getBoundingClientRect());
    setPos((prev) => (prev.top === next.top && prev.left === next.left ? prev : next));
  }, []);

  // 点面板外 / Esc 收起（不做焦点陷阱）。
  // **触发钮与面板都要算"里面"**：面板是 portal 出去的，只认触发钮的话，点面板里任何一颗
  // 控件都会被判成"点在外面" ⇒ mousedown 先把面板卸载，后面的 click 落在已摘除的节点上，
  // 表现为"弹窗里点什么都是关窗、且那个控件根本没生效"（2026-10-10 验收缺陷）。
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (btnRef.current?.contains(target)) return;
      if (panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  // 开着时跟随触发钮（issue 29 同款病灶：这一排贴页面右缘，伸缩窗口就把它挪走；
  // 不重新量的话面板停在旧位置、与触发钮脱节，右缘还会跑出视口）。
  // 跨帧补测：触发钮几何未必在 resize 当帧落定，延后两帧各量一次兜住字体 / 滚动条那类迟到几何。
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

  const tierOptions = VIDEO_EXPORT_TIERS.map((v) => ({
    value: v.id,
    label: t(`preview.video.export.tier.${v.id}` as MessageKey),
  }));
  // 「自动（推荐）」在最前 = 出厂默认（按本机编码能力挑最通用的一格）；
  // 后两档是"明确要某个格式"，顺序照容器兜底表（MP4 在前，它通用性最好）
  const formatOptions: ReadonlyArray<{ value: VideoContainerChoice; label: string }> = [
    { value: 'auto', label: t('preview.video.export.format.auto') },
    ...CONTAINER_FALLBACK_ORDER.map((id) => ({
      value: id,
      label: t(`preview.video.export.format.${id}` as MessageKey),
    })),
  ];
  const note = outcomeNote(resolvedSupport, probing, spec.container, spec.muted);

  return (
    <div className="pvex">
      <span className="pvex__trigger" ref={btnRef}>
        <IconButton
          width="auto"
          size="sm"
          disabled={disabled || busy}
          icon={<Clapperboard size={15} />}
          label={busy ? t('preview.video.export') : t('preview.video.export.open')}
          title={t('preview.video.export.hint', { w: tier.width, h: tier.height, fps: EXPORT_FPS })}
          active={open}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => {
            if (!open) computePos();
            setOpen(!open);
          }}
        />
      </span>

      {open && !busy && createPortal(
        <div
          ref={panelRef}
          className="pp-menu__panel is-portaled pdp__panel pvex__panel"
          style={{ top: pos.top, left: pos.left }}
          role="dialog"
          aria-label={t('preview.video.export.title')}
        >
          <section className="pvex__group">
            <h3 className="pvex__group-title">{t('preview.video.export.title')}</h3>
            {/* 行序：文件格式 → 清晰度 → 声音（声音收尾）；说明行是格式行的脚注，不与它隔开 */}
            <Row label={t('preview.video.export.format')}>
              <Select<VideoContainerChoice>
                label={t('preview.video.export.format')}
                value={spec.container}
                options={formatOptions}
                onChange={(v) => onSpecChange({ container: v })}
              />
            </Row>

            {note && <p className="pvex__note">{note}</p>}

            <Row label={t('preview.video.export.tier')}>
              <Select<VideoTierId>
                label={t('preview.video.export.tier')}
                value={spec.tier}
                options={tierOptions}
                onChange={(v) => onSpecChange({ tier: v })}
              />
            </Row>

            <Row label={t('preview.video.export.audio')}>
              <Toggle
                label={t('preview.video.export.audio')}
                checked={!spec.muted}
                onChange={(on) => onSpecChange({ muted: !on })}
              />
            </Row>

            {/* 曲目信息片头（chart-preview 30 / 79）：总开关管整段，下面 7 行是开场里画哪些信息项。
                关掉时当场置灰（与「导出信息」那一组同一套行为，管什么由这个行为自己说明）。 */}
            {opening && onOpeningChange && (
              <section className="pvex__group pvex__group--sub">
                <div className="pvex__group-head">
                  <GroupHead
                    title={t('preview.video.export.opening')}
                    help={t('preview.video.export.opening.note', { seconds: OPENING_SECONDS })}
                  />
                  <Toggle
                    label={t('preview.video.export.opening')}
                    checked={opening.enabled}
                    onChange={(v) => onOpeningChange({ enabled: v })}
                  />
                </div>
                {OPENING_ITEM_IDS.map((id) => {
                  const label = t(`preview.video.export.opening.${id}` as MessageKey);
                  return (
                    <Row key={id} label={label} disabled={!opening.enabled}>
                      <Toggle
                        label={label}
                        checked={opening.items[id]}
                        disabled={!opening.enabled}
                        onChange={(v) => onOpeningChange({ items: { ...opening.items, [id]: v } })}
                      />
                    </Row>
                  );
                })}
                {/* 票 93：人潮音效是 `items` 的兄弟开关（管"有没有声"，不管画哪些字） */}
                <Row label={t('preview.video.export.opening.sfx')} disabled={!opening.enabled}>
                  <Toggle
                    label={t('preview.video.export.opening.sfx')}
                    checked={opening.sfx}
                    disabled={!opening.enabled}
                    onChange={(v) => onOpeningChange({ sfx: v })}
                  />
                </Row>
              </section>
            )}

            {/* 结尾画面（chart-preview 52）：同「曲目信息片头」——总开关 + 缩进子项（结算形态三档）。
                关掉 = 回到旧行为（末击尾段播完切末帧、总长 = 开场 + 前导 + 谱面 + 尾段）。 */}
            {ending && onEndingChange && (
              <section className="pvex__group pvex__group--sub">
                <div className="pvex__group-head">
                  <GroupHead
                    title={t('preview.video.export.ending')}
                    help={t('preview.video.export.ending.note', { seconds: ENDING_SECONDS })}
                  />
                  <Toggle
                    label={t('preview.video.export.ending')}
                    checked={ending.enabled}
                    onChange={(v) => onEndingChange({ enabled: v })}
                  />
                </div>
                <Row label={t('preview.video.export.ending.stamp')} disabled={!ending.enabled}>
                  <Select<EndingStamp>
                    label={t('preview.video.export.ending.stamp')}
                    value={ending.stamp}
                    disabled={!ending.enabled}
                    options={ENDING_STAMP_CHOICES.map((id) => ({
                      value: id,
                      label: t(`preview.video.export.ending.stamp.${id}` as MessageKey),
                    }))}
                    onChange={(stamp) => onEndingChange({ stamp })}
                  />
                </Row>
                {/* 票 93：一个总开关同管人声 + 伴奏两层 */}
                <Row label={t('preview.video.export.ending.sfx')} disabled={!ending.enabled}>
                  <Toggle
                    label={t('preview.video.export.ending.sfx')}
                    checked={ending.sfx}
                    disabled={!ending.enabled}
                    onChange={(v) => onEndingChange({ sfx: v })}
                  />
                </Row>
              </section>
            )}

            <button
              type="button"
              className="action-btn pvex__start"
              onClick={() => {
                setOpen(false);
                onStart();
              }}
            >
              {t('preview.video.export.start')}
            </button>
          </section>
        </div>,
        document.body,
      )}

      {/* 进度卡（非模态）：贴视口右下角，不带 scrim —— 导出期间页面其余部分照样能点 */}
      {busy && progress && createPortal(
        <div className="pvex__card" role="status" aria-live="polite">
          <span className="pvex__card-text">
            {cancelling ? t('preview.video.export.cancelling') : phaseText(progress)}
          </span>
          {progress.phase === 'frames' && progress.totalFrames > 0 && (
            <progress
              className="pvex__card-bar"
              max={progress.totalFrames}
              value={progress.frame}
              aria-label={t('preview.video.export.title')}
            />
          )}
          {/* 票 94：合成声音 / 编码音轨都不再是一行静止文案 —— 各有自己的阶段内进度条 */}
          {(progress.phase === 'audio' || progress.phase === 'audioEncode') && (progress.total ?? 0) > 0 && (
            <progress
              className="pvex__card-bar"
              max={progress.total}
              value={progress.done ?? 0}
              aria-label={t('preview.video.export.title')}
            />
          )}
          <button
            type="button"
            className="action-btn pvex__card-cancel"
            onClick={onCancel}
            disabled={cancelling}
          >
            {t('preview.video.export.cancel')}
          </button>
        </div>,
        document.body,
      )}

      {/* 结果文案（失败 / 编码器不可用 / 已取消）：读屏立刻打断，带手动关闭按钮 */}
      {notice && createPortal(
        <div className={`pvex__card pvex__card--${notice.tone}`} role="alert">
          <span className="pvex__card-text">{notice.text}</span>
          {onDismissNotice && (
            <IconButton
              size="sm"
              width="auto"
              className="pvex__card-close"
              aria-label={t('ui.dismiss')}
              title={t('ui.dismiss')}
              icon={<X size={14} />}
              onClick={onDismissNotice}
            />
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}