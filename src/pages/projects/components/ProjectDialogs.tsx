// 工程管理页的两个表单弹窗：新建（四项来源）/ 编辑工程信息。
//
// 四项来源（票 12 归类，界面按这个说话）：空白创建 / 从本地谱面导入 / 从官方谱面导入 / 从社区谱面导入。
// 官方这一支（票 08）实做在 OfficialSongPanel + officialImport；社区这一支（票 09）
// 实做在 CommunityPostPanel + communityImport —— 两支共用同一颗 lg 窗（票 13 #5/#6）。
import { useCallback, useEffect, useRef, useState } from 'react';
import { CircleHelp, Copy, Disc3, FolderPlus, Music4, Tag, Users } from 'lucide-react';
import type { ChartDifficulty, ProjectSummary, SongSource } from '../../../project/ChartProject';
import { type updateProjectInfo } from '../../../project/projectCatalog';
import { isProjectAudioLocked } from '../../../project/workspaceProject';
import DifficultyLevelField from '../../../project/ui/DifficultyLevelField';
import { displayProjectName, untitledProjectLabel, useProjectCoverUrl } from '../../../project/ui/projectUi';
import ActionBtn from '../../../ui/ActionBtn';
import AudioBar from '../../../ui/AudioBar';
import ConfirmDialog from '../../../ui/ConfirmDialog';
import CoverField, { type CoverValue } from '../../../ui/CoverField';
import Dialog from '../../../ui/Dialog';
import { showToast } from '../../../ui/Toast';
import type { CommunityTransport } from '../../../community/transport';
import { t, type MessageKey } from '../../../i18n';
import { formatDuration } from '../projectFormat';
import type { ImportStage } from '../chartImport';
import { OfficialSongPanel, type OfficialSongSelection } from './OfficialSongPanel';
import { CommunityPostPanel, type CommunityPostSelection } from './CommunityPostPanel';
import { ProjectSourcePicker } from './ProjectSourcePicker';

/** 导入阶段 → 文案键（与 ImportStage 同一处：漏一个编译不过，别用模板串拼键） */
const STAGE_KEYS = {
  audio: 'projects.official.stage.audio',
  cover: 'projects.official.stage.cover',
  chart: 'projects.official.stage.chart',
  save: 'projects.official.stage.save',
} satisfies Record<ImportStage, MessageKey>;

/** 社区导入的阶段键（与官方同一组阶段；chart 那句不同——取的是社区谱面） */
const COMMUNITY_STAGE_KEYS = {
  audio: 'projects.community.stage.audio',
  cover: 'projects.community.stage.cover',
  chart: 'projects.community.stage.chart',
  save: 'projects.community.stage.save',
} satisfies Record<ImportStage, MessageKey>;

export type NewSource = 'blank' | 'copy' | 'official' | 'community';

/** 官方导入的回执：失败时给一句能读的话（按错误域 kind 翻的）；成功可带降级警告（票 26，Toast 展示） */
export type OfficialImportReply =
  | { ok: true; warnings?: string[] }
  | { ok: false; message: string; cancelled?: boolean };

/** 社区导入的回执（形状同官方；社区导入没有「谱面降级」，警告只有封面缺失一种） */
export type CommunityImportReply = OfficialImportReply;

/** 票 67：在编辑弹窗内确认「转自定义」后使用的派生来源（不写入 project，保存时才落盘） */
const CUSTOM_SOURCE: SongSource = { type: 'custom' };

export function NewProjectDialog({
  initialSource, initialCopyFrom, projects, currentId, onClose, onCreate, onCopy,
  onImportOfficial, onImportCommunity, transport, importSources = false,
}: {
  initialSource: NewSource;
  /** 预选的源工程（卡片 ⋯ 带进来）；不在 projects 里按未选处理，不回落第一张 */
  initialCopyFrom?: string;
  projects: ProjectSummary[];
  /** 「当前」标签用；不参与默认选中 */
  currentId?: string | null;
  onClose: () => void;
  onCreate: (input: { name: string; artist: string; diff: ChartDifficulty }) => void;
  onCopy: (projectId: string) => Promise<void>;
  onImportOfficial: (
    selection: OfficialSongSelection,
    onStage: (stage: ImportStage) => void,
    signal?: AbortSignal,
  ) => Promise<OfficialImportReply>;
  onImportCommunity: (
    selection: CommunityPostSelection,
    onStage: (stage: ImportStage) => void,
    signal?: AbortSignal,
  ) => Promise<CommunityImportReply>;
  /** 注入点：测试塞假出口；不传走 IPC 出口 */
  transport?: CommunityTransport;
  /** 有没有社区平台出口：静态演示版只留前两支（票 12 / ADR-0011 §1） */
  importSources?: boolean;
}) {
  const noLocalProject = projects.length === 0;
  // 复制 tab 没有工程可挑时回落空白（防御；两个入口都已禁用）。历史默认值 projects[0]
  // 会把「排序第一张」当成用户的选择——正是票 47 要修掉的静默。
  const [source, setSource] = useState<NewSource>(
    initialSource === 'copy' && noLocalProject ? 'blank' : initialSource,
  );
  const [name, setName] = useState('');
  const [artist, setArtist] = useState('');
  const [diff, setDiff] = useState<ChartDifficulty>(3);
  const [copyFrom, setCopyFrom] = useState(
    initialCopyFrom && projects.some((p) => p.id === initialCopyFrom) ? initialCopyFrom : '',
  );
  const [official, setOfficial] = useState<OfficialSongSelection | null>(null);
  const [community, setCommunity] = useState<CommunityPostSelection | null>(null);
  // 票 45：导入中可以取消。关窗 / 取消键 abort，编排在落盘前看到 aborted 就不建工程。
  const [stage, setStage] = useState<ImportStage | null>(null);
  // 票 47：复制是异步落盘，确认键在期间禁用——双击不能再建出两份副本
  const [copying, setCopying] = useState(false);
  const busy = stage !== null;
  const importAbort = useRef<AbortController | null>(null);

  const pickOfficial = useCallback((next: OfficialSongSelection | null) => setOfficial(next), []);
  const pickCommunity = useCallback((next: CommunityPostSelection | null) => setCommunity(next), []);
  const close = () => {
    importAbort.current?.abort();
    importAbort.current = null;
    onClose();
  };

  const submit = () => {
    if (source === 'copy') {
      if (!copySelected || copying) return;
      setCopying(true);
      void onCopy(copySelected.id).finally(() => setCopying(false));
      return;
    }
    if (source === 'official') {
      if (!official) return;
      const abort = new AbortController();
      importAbort.current = abort;
      setStage('audio');
      void onImportOfficial(official, setStage, abort.signal)
        .then((reply) => {
          if (abort.signal.aborted || (!reply.ok && reply.cancelled)) return;
          if (!reply.ok) {
            showToast(reply.message, 'danger');
            setStage(null);
          }
        })
        .catch(() => {
          if (abort.signal.aborted) return;
          showToast(t('projects.official.err.generic'), 'danger');
          setStage(null);
        });
      return;
    }
    if (source === 'community') {
      if (!community) return;
      const abort = new AbortController();
      importAbort.current = abort;
      setStage('audio');
      void onImportCommunity(community, setStage, abort.signal)
        .then((reply) => {
          if (abort.signal.aborted || (!reply.ok && reply.cancelled)) return;
          if (!reply.ok) {
            showToast(reply.message, 'danger');
            setStage(null);
          }
        })
        .catch(() => {
          if (abort.signal.aborted) return;
          showToast(t('projects.community.err.generic'), 'danger');
          setStage(null);
        });
      return;
    }
    onCreate({ name, artist, diff });
  };

  // 源工程按 id 投影到**最新**列表（票 47）：弹窗开着时被后台删除 / 目录重排 → 未选 + 主按钮禁用，
  // 不拿旧 id 去 store.get（那里只会在落盘时静默失败，用户看不出为什么没复制）。
  const copySelected = projects.find((p) => p.id === copyFrom) ?? null;
  const confirmDisabled = busy || copying
    || (source === 'copy' && copySelected == null)
    || (source === 'official' && !official)
    || (source === 'community' && !community);
  // 复制 tab 也走 lg（票 47：选源要放得下密集行）——四支同一颗窗改 size + 宽高过渡
  const pickerShell = source === 'copy' || source === 'official' || source === 'community';

  return (
    <Dialog
      // 空白/本地 md、复制/官方/社区 lg：同一颗窗改 size + 宽高过渡，遮罩不卸（票 13 #6）
      size={pickerShell ? 'lg' : 'md'}
      clipBody={pickerShell}
      title={t('projects.newDialogTitle')}
      hint={source === 'copy' ? t('projects.copyHint') : undefined}
      onClose={close}
      footer={(
        <>
          <span className="pcp__foot-note pp-muted">
            {source === 'copy' && (copySelected
              ? t('projects.copySelected', { name: displayProjectName(copySelected) })
              : t('projects.copyPickOne'))}
          </span>
          <ActionBtn onClick={close}>{t('projects.cancel')}</ActionBtn>
          <ActionBtn
            variant="primary"
            disabled={confirmDisabled}
            autoFocus={source === 'copy' && copySelected != null}
            onClick={submit}
          >
            {source === 'copy' ? t('projects.copyAction') : t('projects.createOpen')}
          </ActionBtn>
        </>
      )}
    >
      <div className="dialog-tabs">
        <button type="button" className={source === 'blank' ? 'is-active' : ''} disabled={busy || copying} onClick={() => setSource('blank')}>
          <FolderPlus size={14} />{t('projects.tabBlank')}
        </button>
        <button
          type="button"
          className={source === 'copy' ? 'is-active' : ''}
          disabled={busy || copying || noLocalProject}
          title={noLocalProject ? t('projects.copyDisabledHint') : undefined}
          onClick={() => setSource('copy')}
        >
          <Copy size={14} />{t('projects.tabCopy')}
        </button>
        {importSources && (
          <>
            <button type="button" className={source === 'official' ? 'is-active' : ''} disabled={busy || copying} onClick={() => setSource('official')}>
              <Music4 size={14} />{t('projects.tabOfficial')}
            </button>
            <button type="button" className={source === 'community' ? 'is-active' : ''} disabled={busy || copying} onClick={() => setSource('community')}>
              <Users size={14} />{t('projects.tabCommunity')}
            </button>
          </>
        )}
      </div>

      {source === 'copy' && (
        <ProjectSourcePicker
          projects={projects}
          selectedId={copyFrom || null}
          currentId={currentId}
          onSelect={(id) => setCopyFrom(id ?? '')}
        />
      )}

      {source === 'blank' && (
        <>
          <div className="dialog-field-row">
            <label className="dialog-field"><span>{t('projects.name')}</span><input value={name} placeholder={untitledProjectLabel()} onChange={(e) => setName(e.target.value)} /></label>
            <label className="dialog-field"><span>{t('projects.artist')}</span><input value={artist} placeholder={t('projects.artistLater')} onChange={(e) => setArtist(e.target.value)} /></label>
          </div>
          <div className="dialog-field">
            <span>{t('projects.firstDiff')}</span>
            <DifficultyLevelField
              diff={diff}
              onDiffChange={setDiff}
              showLevel={false}
            />
          </div>
        </>
      )}

      {source === 'official' && (
        <>
          <OfficialSongPanel selection={official} onSelectionChange={pickOfficial} transport={transport} />
          {stage && (
            <p className="off-status off-status--busy" role="status">
              <span className="off-spinner" aria-hidden="true" />
              {t(STAGE_KEYS[stage])}
            </p>
          )}
        </>
      )}

      {source === 'community' && (
        <>
          <CommunityPostPanel onSelectionChange={pickCommunity} transport={transport} />
          {stage && (
            <p className="off-status off-status--busy" role="status">
              <span className="off-spinner" aria-hidden="true" />
              {t(COMMUNITY_STAGE_KEYS[stage])}
            </p>
          )}
        </>
      )}
    </Dialog>
  );
}

export function EditInfoDialog({ project, onClose, onSave, onOpenAudio }: {
  project: ProjectSummary;
  onClose: () => void;
  onSave: (patch: Parameters<typeof updateProjectInfo>[1]) => void;
  onOpenAudio?: () => void;
}) {
  const [name, setName] = useState(project.name ?? '');
  const [artist, setArtist] = useState(project.artist ?? '');
  // 曲目署名（票 79）：工程级 3 项；谱师署名在谱面信息弹窗（谱面级）
  const [lyricist, setLyricist] = useState(project.lyricist ?? '');
  const [composer, setComposer] = useState(project.composer ?? '');
  const [arranger, setArranger] = useState(project.arranger ?? '');
  // 封面三态：null 沿用既有 / File 新选 / 'clear' 清除（保存时按此推导 patch 出参）
  const [cover, setCover] = useState<CoverValue>(null);
  // 只管既有封面的 URL：新选的 File 由 CoverField 自己开，同一张图不建两次 objectURL。
  const existingPreview = useProjectCoverUrl(project);
  // 票 67：bandori 工程的封面由曲库固定，添加 / 更换 / 清除前须确认「转自定义」。
  // converted 只是弹窗内的派生态，点「保存」才随 patch.source 落盘。
  const [converted, setConverted] = useState(false);
  const [pendingCover, setPendingCover] = useState<CoverValue>(null);

  const [showSourceHelp, setShowSourceHelp] = useState(false);
  const showSourceHelpRef = useRef(showSourceHelp);
  showSourceHelpRef.current = showSourceHelp;
  const helpRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!showSourceHelp) return;
    const handleClickOutside = (e: PointerEvent | MouseEvent) => {
      if (helpRef.current && !helpRef.current.contains(e.target as Node)) {
        setShowSourceHelp(false);
      }
    };
    window.addEventListener('pointerdown', handleClickOutside, true);
    return () => {
      window.removeEventListener('pointerdown', handleClickOutside, true);
    };
  }, [showSourceHelp]);

  // 当问号气泡展开时，Esc 或外层触发先仅收起气泡，不误关整个编辑弹窗
  const handleDialogClose = () => {
    if (showSourceHelpRef.current) {
      setShowSourceHelp(false);
      return;
    }
    // 两层都听 window 捕获的 Esc：转换确认开着时让路，只关最上面那层（票 67）
    if (pendingCover != null) {
      setPendingCover(null);
      return;
    }
    onClose();
  };

  // 来源读派生值，不要快照 project.source：后台 realign / 音频异常修复可能在本弹窗打开期间
  // 把 source 改成 custom，快照会在保存时把它覆盖回去。
  // 封面与音频同闸：isProjectAudioLocked 现在同时作为封面锁定闸门（票 67）。
  const locked = isProjectAudioLocked(project);
  const source = converted ? CUSTOM_SOURCE : project.source;
  const isBandori = source.type === 'bandori';
  const coverEditable = !locked;
  const sourceHint = isBandori
    ? t('projects.sourceBandoriHint')
    : t('projects.sourceCustomHint');

  /** 封面变更拦截（票 67）：bandori 未锁时先确认转自定义，确认前不落到封面状态。 */
  const handleCoverChange = (next: CoverValue) => {
    if (next == null || locked) return;
    if (isBandori) {
      setPendingCover(next);
      return;
    }
    setCover(next);
  };
  const confirmCoverConvert = () => {
    if (pendingCover == null) return;
    setConverted(true);
    setCover(pendingCover);
    setPendingCover(null);
  };
  // 与上面的 source 一样读派生值：确认弹窗里的官方曲 id 不回头读 project.source（票 67）
  const coverConvertId = source.type === 'bandori' ? source.id : '';

  const buildPatch = () => ({
    name,
    artist,
    lyricist,
    composer,
    arranger,
    source,
    coverName: cover instanceof File ? cover.name : undefined,
    coverBlob: cover instanceof File ? cover : undefined,
    clearCover: cover === 'clear',
  });

  const handleJumpAudio = () => {
    onSave(buildPatch());
    onOpenAudio?.();
  };

  return (
    <>
      <Dialog
        size="xl"
        title={t('projects.editTitle')}
        onClose={handleDialogClose}
        footer={(
          <>
            <ActionBtn onClick={onClose}>{t('projects.cancel')}</ActionBtn>
            <ActionBtn
              variant="primary"
              onClick={() => onSave(buildPatch())}
            >
              {t('projects.save')}
            </ActionBtn>
          </>
        )}
      >
        {/* 上半区：封面放大成 200px 方块，右栏只放工程名 + 曲目署名，两边高度基本齐平。
            下半区的音频 / 曲目归属改为整行铺满，不再挤在右栏底部（票 79 二次 UI 回修）。 */}
        <div className="dialog-edit-main">
          <div className="dialog-edit-grid">
            <CoverField
              label={t('projects.cover')}
              value={cover}
              previewUrl={existingPreview}
              onChange={handleCoverChange}
              readOnly={!coverEditable}
              lockedToast={locked ? t('projects.coverLockedToast') : undefined}
            />
            <div className="dialog-edit-fields">
              <label className="dialog-field">
                <span>{t('projects.name')}</span>
                <input value={name} placeholder={untitledProjectLabel()} onChange={(e) => setName(e.target.value)} />
              </label>

              {/* 曲目署名（票 79 / ADR-0024 §2）：四项同属工程级，收进一张紧凑分组卡、2×2 排布，
                  别再把四个输入框竖着堆成一条长龙；空着即不画，不需要「可稍后填写」占位提示。 */}
              <section className="dialog-credits-section" aria-label={t('projects.credit.group')}>
                <div className="dialog-credits-section__title">{t('projects.credit.group')}</div>
                <div className="dialog-credits-section__grid">
                  <label className="dialog-field">
                    <span>{t('projects.artist')}</span>
                    <input value={artist} placeholder={t('projects.artistMissing')} onChange={(e) => setArtist(e.target.value)} />
                  </label>
                  <label className="dialog-field">
                    <span>{t('projects.credit.lyricist')}</span>
                    <input value={lyricist} onChange={(e) => setLyricist(e.target.value)} />
                  </label>
                  <label className="dialog-field">
                    <span>{t('projects.credit.composer')}</span>
                    <input value={composer} onChange={(e) => setComposer(e.target.value)} />
                  </label>
                  <label className="dialog-field">
                    <span>{t('projects.credit.arranger')}</span>
                    <input value={arranger} onChange={(e) => setArranger(e.target.value)} />
                  </label>
                </div>
              </section>
            </div>
          </div>

          <div className="dialog-edit-meta-row">
            {/* 音频信息与管理跳转：与发布弹窗共用同一条 AudioBar，设置按钮内嵌在右侧 */}
            <div className="dialog-field">
              <span>{t('projects.audio')}</span>
              <AudioBar
                name={project.audioName}
                durationText={formatDuration(project.durationSeconds)}
                onOpenAudio={onOpenAudio ? handleJumpAudio : undefined}
              />
            </div>

            {/* 曲目归属（chart-projects 票 30）：工程出生属性，只读胶囊徽标展示，问号气泡按需展开说明。
                官方曲用 Disc3 唱片图标，自定义用 Tag 标签图标，与音频声波图标彻底区隔。 */}
            <div className="dialog-field dialog-source-field">
              <div className="dialog-field__label-row">
                <div className="dialog-field__label-left" ref={helpRef}>
                  <span>{t('projects.source')}</span>
                  <button
                    type="button"
                    className="dialog-field__help-btn"
                    title={sourceHint}
                    aria-label={sourceHint}
                    data-tooltip="off"
                    onClick={() => setShowSourceHelp((prev) => !prev)}
                  >
                    <CircleHelp size={13} />
                  </button>
                  {showSourceHelp && (
                    <div className="dialog-field__popover ui-tooltip" role="tooltip">
                      {sourceHint}
                    </div>
                  )}
                </div>
              </div>
              <div className="dialog-source-pill">
                {source.type === 'bandori' ? <Disc3 size={12} /> : <Tag size={12} />}
                <span>
                  {source.type === 'bandori'
                    ? t('projects.sourceBadgeBandori', { id: source.id })
                    : t('projects.sourceBadgeCustom')}
                </span>
              </div>
            </div>
          </div>
        </div>
      </Dialog>

      {/* 换 / 清封面会转成自定义曲目（票 67）：确认在选完文件之后，确认前不动封面与来源 */}
      {pendingCover != null && (
        <ConfirmDialog
          title={t('projects.coverConvertTitle')}
          message={pendingCover === 'clear'
            ? t('projects.coverConvertClearMessage', { id: coverConvertId })
            : t('projects.coverConvertMessage', { id: coverConvertId })}
          confirmLabel={t('projects.coverConvertConfirm')}
          onConfirm={confirmCoverConvert}
          onCancel={() => setPendingCover(null)}
        />
      )}
    </>
  );
}
