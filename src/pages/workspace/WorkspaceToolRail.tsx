// 工作台窄工具轨（issue 180 Q2 / Q10 / Q11，票 183）：固定宽、不折叠、不拖宽；15 键 5 组。
// 节拍吸附在顶栏（票 181）、曲线配置在画布左上角胶囊（票 182）、撤销 / 重做与谱面代码在顶栏。
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { MousePointer2, Music, Copy, Scissors, Clipboard, Trash2, FlipHorizontal2, FlipVertical2, FileCode } from 'lucide-react';
import NoteIconGlyph from '../../rendering/primitives/NoteIconGlyph';
import type { ToolGlyphItem } from '../../rendering/primitives/noteGlyph';
import { buildActiveNoteIcons, normalizeNoteSkinSelection } from '../../rendering/skin/noteSkin';
import { categoryShortcuts, formatKey } from '../../settings/ShortcutConfig';
import { useConfig, useEditing, useUI } from '../../app/ProviderTree';
import type { ArmedTool } from '../../app/providers/UIProvider';
import { t, type MessageKey } from '../../i18n';
import './WorkspaceToolRail.css';

interface RailTool {
  /** 工具轴 id，同时也是快捷键类别（`categoryShortcuts`） */
  id: string;
  icon: ReactNode;
  labelKey: MessageKey;
  danger?: boolean;
  disabled?: boolean;
  disabledTip?: string;
}

export default memo(function WorkspaceToolRail() {
  const { armedTool, setArmedTool, patternPaste } = useUI();
  const { settings } = useConfig();
  const { clipboard } = useEditing();
  // issue 268：工具被切走时让旧按钮的 tooltip 失效，直到新一次进入 / 再次点击；
  // 若焦点仍在旧按钮则一并 blur，焦点环随之消失（实测 Tab 起点仍停在该工具后方）。
  const [suppressedTipIds, setSuppressedTipIds] = useState<Set<string>>(new Set());
  const prevArmedRef = useRef<ArmedTool | null>(armedTool);
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());
  // issue 86：音符图标直接读当前音符皮肤 → 与素材页 / 画布同一套素材与绘制器，换肤即时联动
  const noteIcons = useMemo(
    () => buildActiveNoteIcons(normalizeNoteSkinSelection(settings.visual?.noteSkin)),
    [settings.visual?.noteSkin],
  );

  // issue 194：字形用 28px（与 main 一致）。28 是 4 的倍数，dpr 1.25 / 1.75 下画布盒
  // 仍是整数物理像素；183 的 26px 会落在半像素，方向键边缘出现台阶锯齿。
  // issue 270 / ADR-0026：镜像工具按当前模式换图标与名称；tooltip 只显示当前模式的两键（切换 / 执行），
  // 完整四键在画布左上角的镜像胶囊两行里（ADR-0002 §5 例外）。
  const mirrorMode = settings.mirrorMode ?? 'horizontal';
  const mirrorLabelKey: MessageKey = mirrorMode === 'vertical' ? 'tool.mirror.vertical' : 'tool.mirror.horizontal';
  const mirrorIcon = mirrorMode === 'vertical' ? <FlipVertical2 size={17} /> : <FlipHorizontal2 size={17} />;
  const glyph = (item: ToolGlyphItem) => <NoteIconGlyph icons={noteIcons} item={item} size={28} />;
  const groups: RailTool[][] = [
    [{ id: 'mouse', icon: <MousePointer2 size={18} />, labelKey: 'tool.pointer' }],
    [
      { id: 'single', icon: glyph('tap'), labelKey: 'tool.single' },
      { id: 'flick', icon: glyph('flick'), labelKey: 'tool.flick' },
      { id: 'skill', icon: glyph('skill'), labelKey: 'tool.skill' },
      { id: 'ldirectional', icon: glyph('dirL'), labelKey: 'tool.dirL.full' },
      { id: 'rdirectional', icon: glyph('dirR'), labelKey: 'tool.dirR.full' },
      { id: 'slide', icon: glyph('slide'), labelKey: 'tool.slide' },
      { id: 'curve', icon: glyph('curve'), labelKey: 'tool.curve' },
    ],
    [{ id: 'bpm', icon: <Music size={18} />, labelKey: 'tool.bpm' }],
    [
      { id: 'copy', icon: <Copy size={17} />, labelKey: 'tool.copy' },
      { id: 'cut', icon: <Scissors size={17} />, labelKey: 'tool.cut' },
      // §2.1（六轮）：粘贴 = 持工具态；空剪贴板 = 不可进态（唯一"前提缺失即完全空转"的工具），`V` 键同步。
      // issue 186：片段粘贴态下这个钮仍是"回剪贴板来源"的唯一入口（ADR-0023 §4），故不能因剪贴板为空而置灰。
      { id: 'paste', icon: <Clipboard size={17} />, labelKey: 'tool.paste', disabled: clipboard.length === 0 && !patternPaste, disabledTip: t('toolbar.pasteEmpty') },
    ],
    [
      { id: 'delete', icon: <Trash2 size={17} />, labelKey: 'tool.delete', danger: true },
      // issue 86 #2：镜像用 FlipHorizontal2（左右镜像），不用 RotateCcw（重置 / 撤销语义）
      { id: 'mirror', icon: mirrorIcon, labelKey: mirrorLabelKey },
      { id: 'noteCode', icon: <FileCode size={17} />, labelKey: 'tool.noteCode' },
    ],
  ];

  const keysOf = (id: string) => {
    if (id === 'mirror') {
      // 当前模式的两键（切换 / 执行）；屏蔽（null）的功能不显示
      const switchId = mirrorMode === 'vertical' ? 'switchMirrorVertical' : 'switchMirror';
      const execId = mirrorMode === 'vertical' ? 'execMirrorVertical' : 'execMirror';
      return [formatKey(settings.shortcuts[switchId]), formatKey(settings.shortcuts[execId])]
        .filter((k) => k !== '—');
    }
    return [...new Set(categoryShortcuts(settings.shortcuts, id).map((l) => l.key))];
  };
  const toolIdOf = (tool: ArmedTool | null) => tool ?? 'mouse';
  const isActive = (tool: RailTool) => tool.id === toolIdOf(armedTool);
  const armOrRelease = (tool: RailTool) => {
    if (tool.id === 'mouse') { setArmedTool(null); return; }
    // issue 186 / ADR-0023 §4：片段粘贴态下再点「粘贴」= 回剪贴板来源，而不是退出工具。
    // 例外的例外：剪贴板为空时「回剪贴板」= 纯空转，而 ADR-0008 §2.1 明令空剪贴板不进粘贴态，
    // 故这一击退到指针（既守 ADR，也不留一个点了没反应的持工具态）。
    if (tool.id === 'paste' && patternPaste) {
      setArmedTool(clipboard.length > 0 ? 'paste' : null);
      return;
    }
    // 退出三出口之一（§2 原则 3）：点击当前高亮工具 = 落回指针
    setArmedTool(armedTool === tool.id ? null : (tool.id as ArmedTool));
  };
  const updateSuppression = useCallback((id: string, suppress: boolean) => {
    setSuppressedTipIds((prev) => {
      if (prev.has(id) === suppress) return prev;
      const next = new Set(prev);
      if (suppress) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  useEffect(() => {
    const prevId = toolIdOf(prevArmedRef.current);
    const nextId = toolIdOf(armedTool);
    if (prevId !== nextId) {
      updateSuppression(prevId, true);
      updateSuppression(nextId, false);
      const prevBtn = buttonRefs.current.get(prevId);
      if (prevBtn && document.activeElement === prevBtn) prevBtn.blur();
    }
    prevArmedRef.current = armedTool;
  }, [armedTool, updateSuppression]);
  const clearTipSuppression = (id: string) => updateSuppression(id, false);

  return (
    <nav className="wtr ws-island" aria-label={t('toolbar.title')}>
      {groups.map((group, gi) => (
        <div key={gi} className="wtr__group">
          {group.map((tool) => {
            const active = isActive(tool);
            const keys = tool.disabled ? [] : keysOf(tool.id);
            const tipSuppressed = !tool.disabled && suppressedTipIds.has(tool.id);
            return (
              <button
                key={tool.id}
                ref={(el) => { if (el) buttonRefs.current.set(tool.id, el); else buttonRefs.current.delete(tool.id); }}
                type="button"
                className={`wtr__btn${active ? ' is-active' : ''}${tipSuppressed ? ' is-tip-suppressed' : ''}${tool.danger ? ' is-danger' : ''}`}
                disabled={tool.disabled}
                aria-pressed={active}
                aria-label={t(tool.labelKey)}
                onClick={() => { clearTipSuppression(tool.id); armOrRelease(tool); }}
                onPointerEnter={() => clearTipSuppression(tool.id)}
              >
                {tool.icon}
                <span className="wtr__tip" role="tooltip">
                  <span>{tool.disabled && tool.disabledTip ? tool.disabledTip : t(tool.labelKey)}</span>
                  {keys.length > 0 && (
                    <span className="wtr__tip-keys">{keys.map((k) => <kbd key={k}>{k}</kbd>)}</span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      ))}
    </nav>
  );
});
