import type { ChartNote, SingleNote, LDirectionalNote, RDirectionalNote, SlideNote, LongNote, SystemNote, OpaqueNote, ConnectionNote, ChartSourceObject } from '../types';
import { t } from '../../i18n';
import { DEFAULT_BPM } from '../../audio/AudioTiming';
import { checkChartDomainRules } from './ChartDomainRules';
import { indexOfFirstBpmLike, indexOfLastBpmLike } from './BpmPredecessor';

export type DiagnosticNoteType =
    | 'BPM'
    | 'Single'
    | 'Directional'
    | 'Slide'
    | 'Long'
    | 'System'
    | 'SlideNode'
    | 'SlideHiddenNode'
    | 'LongNode'
    | 'LongHiddenNode'
    | 'HiddenNode';

export function finiteBeatOf(note: Record<string, unknown> | null | undefined): number | undefined {
    if (!note) return undefined;
    return typeof note.beat === 'number' && Number.isFinite(note.beat) ? note.beat : undefined;
}

export function slideNodeTypeOf(chartType: 'Slide' | 'Long', hidden: boolean): DiagnosticNoteType {
    if (chartType === 'Long') return hidden ? 'LongHiddenNode' : 'LongNode';
    return hidden ? 'SlideHiddenNode' : 'SlideNode';
}

// 谱面代码类型定义
export interface ChartCodeBPM {
    beat: number;
    type: "BPM";
    bpm: number;
}

export interface ChartCodeSingle {
    beat: number;
    lane: number;
    type: "Single";
    flick?: boolean;
    skill?: boolean;
    charge?: boolean;
    [key: string]: unknown;
}

export interface ChartCodeDirectional {
    beat: number;
    lane: number;
    type: "Directional";
    direction: string;
    width: number;
    flick?: boolean;
    skill?: boolean;
    charge?: boolean;
    [key: string]: unknown;
}

export interface ChartCodeSlideConnection {
    beat: number;
    lane: number;
    hidden?: boolean;
    flick?: boolean;
    skill?: boolean;
    charge?: boolean;
    [key: string]: unknown;
}

/**
 * 滑条 / 长条：源 `type` 保持 `"Long"` 或 `"Slide"`（ADR-0014）；画布同构。
 */
export interface ChartCodeSlide {
    type: "Slide" | "Long";
    connections: ChartCodeSlideConnection[];
    [key: string]: unknown;
}

export interface ChartCodeSystem {
    beat: number;
    type: "System";
    data?: string;
    [key: string]: unknown;
}

export type ChartCodeNote = ChartCodeBPM | ChartCodeSingle | ChartCodeDirectional | ChartCodeSlide | ChartCodeSystem | Record<string, unknown>;

type RawNote = Record<string, unknown>;

function sourceIfExtra(raw: object, known: readonly string[]): ChartSourceObject | undefined {
    const keys = Object.keys(raw);
    return keys.some(k => !known.includes(k)) ? asSource(raw) : undefined;
}

/**
 * 各 type 的**受管字段**（单一真相源，issue 266）：解析判未知字段、序列化剔除已清除标记、
 * `NotesEqual` 忽略外层已比对项，三处共用同一份清单。
 */
export const KNOWN_BPM: readonly string[] = ['beat', 'type', 'bpm'];
export const KNOWN_SINGLE: readonly string[] = ['beat', 'lane', 'type', 'flick', 'skill', 'charge'];
export const KNOWN_DIR: readonly string[] = ['beat', 'lane', 'type', 'direction', 'width', 'flick', 'skill', 'charge'];
export const KNOWN_SLIDE: readonly string[] = ['type', 'connections'];
export const KNOWN_SYS: readonly string[] = ['beat', 'type', 'data'];
export const KNOWN_CONN: readonly string[] = ['beat', 'lane', 'hidden', 'flick', 'skill', 'charge'];

function asSource(obj: object): ChartSourceObject {
    return obj as ChartSourceObject;
}

/**
 * source 叠加到映射字段（issue 266）：**已知受管字段**里未出现在 `mapped` 的键一律剔除——
 * 否则画布上已清除的 `flick` / `skill` / `hidden` / `charge` 会从旧 source 复活；
 * 未知字段与跨类型字段照常保留。返回新对象（`Object.fromEntries` 防 `__proto__` 原型污染），
 * 不就地改写历史快照里的 source 引用。
 */
export function overlaySource(
    source: ChartSourceObject | undefined,
    mapped: Record<string, unknown>,
    known: readonly string[],
): Record<string, unknown> {
    if (!source) return mapped;
    const kept = Object.entries(source).filter(
        ([k]) => !known.includes(k) || Object.prototype.hasOwnProperty.call(mapped, k),
    );
    return { ...Object.fromEntries(kept), ...mapped };
}

/**
 * 方向键镜像时的 source 清理（issue 266，ADR-0014 §4「直接编辑的源字段不保留」）：
 * 剥掉 `direction` 后若只剩受管字段（无未知扩展字段）→ 整个 source 作废；
 * 否则返回不含 direction 的新对象（`"Other"` 镜像一次后即退化为标准方向）。
 */
export function stripDirectionalSourceDirection(source: ChartSourceObject | undefined): ChartSourceObject | undefined {
    if (!source) return undefined;
    const rest = Object.fromEntries(Object.entries(source).filter(([k]) => k !== 'direction'));
    return sourceIfExtra(rest, KNOWN_DIR);
}

function connToCode(conn: ConnectionNote): ChartCodeSlideConnection {
    const mapped: ChartCodeSlideConnection = { beat: conn.beat, lane: conn.lane };
    if (conn.hidden) mapped.hidden = true;
    if (conn.flick) mapped.flick = true;
    if (conn.skill) mapped.skill = true;
    if (conn.charge) mapped.charge = true;
    return overlaySource(conn.source, mapped, KNOWN_CONN) as ChartCodeSlideConnection;
}

function connFromCode(conn: ChartCodeSlideConnection): ConnectionNote {
    const n: ConnectionNote = { beat: conn.beat, lane: conn.lane };
    const src = sourceIfExtra(conn, KNOWN_CONN);
    if (src) n.source = src;
    if (conn.hidden) n.hidden = true;
    if (conn.flick) n.flick = true;
    if (conn.skill) n.skill = true;
    if (conn.charge) n.charge = true;
    return n;
}

/**
 * 将谱面音符的编辑操作转换为谱面代码
 */
export function convertNotesToChartCode(notes: ChartNote[]): ChartCodeNote[] {
    const chartCode: ChartCodeNote[] = [];

    for (const note of notes) {
        switch (note.type) {
            case "BPM":
                chartCode.push(overlaySource(note.source, {
                    beat: note.beat, type: "BPM", bpm: note.bpm,
                }, KNOWN_BPM) as unknown as ChartCodeBPM);
                break;
            case "Single": {
                const mapped: Record<string, unknown> = {
                    beat: note.beat, lane: note.lane, type: "Single",
                };
                if (note.flick) mapped.flick = true;
                if (note.skill) mapped.skill = true;
                if (note.charge) mapped.charge = true;
                chartCode.push(overlaySource(note.source, mapped, KNOWN_SINGLE));
                break;
            }
            case "LDirectional":
            case "RDirectional": {
                const mapped: Record<string, unknown> = {
                    beat: note.beat,
                    lane: note.lane,
                    type: "Directional",
                    direction: note.type === "LDirectional" ? "Left" : "Right",
                    width: note.length,
                };
                // issue 266：只有 RDirectional 才允许回填源方向。LDirectional 恒为 "Left"，
                // 存量脏 source.direction（历史镜像残留）因此自动自愈，无需手工迁移工程。
                if (note.type === 'RDirectional'
                    && note.source && typeof note.source.direction === 'string'
                    && note.source.direction !== 'Left') {
                    mapped.direction = note.source.direction;
                }
                if (note.flick) mapped.flick = true;
                if (note.skill) mapped.skill = true;
                if (note.charge) mapped.charge = true;
                chartCode.push(overlaySource(note.source, mapped, KNOWN_DIR));
                break;
            }
            case "Slide":
            case "Long": {
                const mapped: Record<string, unknown> = {
                    type: note.type,
                    connections: note.connections.map(connToCode),
                };
                chartCode.push(overlaySource(note.source, mapped, KNOWN_SLIDE));
                break;
            }
            case "System":
                chartCode.push(overlaySource(note.source, {
                    beat: note.beat, type: "System", data: note.data,
                }, KNOWN_SYS));
                break;
            case "Opaque":
                chartCode.push({ ...note.source });
                break;
        }
    }

    return chartCode
        .map((note, index) => ({ note, index }))
        .sort((a, b) => {
            const diff = getBeatFromNote(a.note) - getBeatFromNote(b.note);
            return diff !== 0 ? diff : a.index - b.index;
        })
        .map(entry => entry.note);
}

/**
 * 获取音符的节拍位置
 */
export function getBeatFromNote(note: ChartCodeNote): number {
    if (note && typeof note === 'object' && 'connections' in note) {
        const conns = (note as ChartCodeSlide).connections;
        if (Array.isArray(conns) && typeof conns[0]?.beat === 'number') return conns[0].beat;
        return 0;
    }
    const b = (note as { beat?: unknown }).beat;
    return typeof b === 'number' && Number.isFinite(b) ? b : 0;
}

/**
 * 画布音符的**代码排序键**（issue 267）：先还原该类型序列化后的形状，再走同一个 `getBeatFromNote`。
 * 两边的键必须同口径，否则「整份代码原样应用」会把仅跨 beat 的顺序变化误判成内容改动。
 * - 滑条 / 长条看首连接点；
 * - Opaque 的代码形态就是 `source`（source 带 `connections` 的怪例同样命中首连接点）；
 * - 其余类型代码形态 = `overlaySource(source, { beat })`：未知 / 跨类型字段会保留，
 *   source 里的 `connections` 也照旧会命中 `getBeatFromNote` 的第一个分支。
 */
export function getNoteSortBeat(note: ChartNote): number {
    switch (note.type) {
        case 'Slide':
        case 'Long':
            return getBeatFromNote({ connections: note.connections } as ChartCodeNote);
        case 'Opaque':
            return getBeatFromNote(note.source as ChartCodeNote);
        default:
            return getBeatFromNote({ ...note.source, beat: note.beat } as ChartCodeNote);
    }
}


/**
 * 谱面代码 → JSON 文本（**唯一的**序列化形态，issue 102 方案 A）：**每条音符一行**。
 * 弹窗显示、复制、另存为、粘贴重排都走它。
 *
 * 为什么不是缩进排版：大文本框的排版成本由**行数**主导，不是字节数（把缩进从 4 降到 2、
 * 体积小了但行数不变 —— 几乎没收益，这就是行数说了算的证据）。每条一行让行数回到音符数量级。
 *
 * 解析侧完全不受影响（JSON 不认空白），也接近 Bestdori 自己的谱面代码风格。
 * 行数预算由 `tests/perf/ChartCodeScale.test.ts` 看守（改回缩进形态会红）。
 */
export function chartCodeToCompactJSON(chartCode: ChartCodeNote[]): string {
    if (chartCode.length === 0) return '[]';
    return `[\n${chartCode.map(note => JSON.stringify(note)).join(',\n')}\n]`;
}

/**
 * 谱面代码保真（CONTEXT「谱面代码源数据」）：Apply 成功留下的**源文本** + 一个 pristine 标志。
 * 两者是一个整体 —— 只有 pristine（且仍留着源文本）时，导出才发原文，见 `chartCodeExportText`。
 *
 * 类型放 chart 域（与序列化同一 module）：工程记录继续用 `appliedChartCodeText` / `chartCodePristine`
 * 两个扁平字段，映射在编辑态边界做，不引入 `chart → project` 反向依赖。
 */
export interface ChartCodeFidelity {
    /** Apply 留下的源文本（未经画布往返的原文）；从未 Apply 过为 null */
    text: string | null;
    /** 源文本是否仍是画布的来源：任何改动画布音符的操作（含撤销 / 重做）作废它，且不还原 */
    pristine: boolean;
}

/** 未保真（新谱面 / 从未 Apply）：保真的初始值（冻结，防止被就地改写） */
export const EMPTY_CHART_CODE_FIDELITY: Readonly<ChartCodeFidelity> = Object.freeze({
    text: null,
    pristine: false,
});

/**
 * **投影文本**（画布 → 文本）：画布音符序列化成紧凑 JSON。弹窗显示、以及未保真时的导出回退都走它。
 * 仓库里 `convertNotesToChartCode` + `chartCodeToCompactJSON` 的组合只允许出现在这里（05 收口）。
 */
export function chartCodeProjectionText(notes: ChartNote[]): string {
    return chartCodeToCompactJSON(convertNotesToChartCode(notes));
}

/**
 * **导出文本**（文本 → 文件/上传）：保真 pristine 且有源文本时**原文返回**（未知字段与原始排版一并保留），
 * 否则回退画布投影。
 *
 * 口径只活在**这里**：弹窗显示的是投影，另存为（以及将来 Bestdori 上传）走本入口，
 * 未 Apply 的草稿自然发不出去（`fidelity` 缺省 = 未保真 = 投影）。
 */
export function chartCodeExportText(
    notes: ChartNote[],
    fidelity: ChartCodeFidelity | null = EMPTY_CHART_CODE_FIDELITY,
): string {
    if (fidelity?.pristine && fidelity.text != null && fidelity.text !== '') return fidelity.text;
    return chartCodeProjectionText(notes);
}

/**
 * 把一段文本重排成显示形态（每条一行）—— **只敢在"它本来就是合法谱面代码数组"时动手**。
 *
 * 用途：粘贴。外部代码多半是 4 空格缩进（5000 音符 = 30,007 行），原样落进 textarea 会让
 * 这次粘贴卡 ~200ms、并且之后每输入一个字都按那个行数付费；重排后 5,003 行 ≈ 53ms。
 * 解析失败 / 不是数组（半成品、非法代码、粘的是单个对象）→ **原样返回**，绝不擅自改写用户粘进来的东西。
 */
export function normalizeChartCodeText(text: string): string {
    const { value, errors } = parseCodeRaw(text);
    if (errors.length > 0 || !Array.isArray(value)) return text;
    return chartCodeToCompactJSON(value as ChartCodeNote[]);
}

/**
 * 将谱面代码转换回编辑器音符
 */
export function convertChartCodeToNotes(chartCode: ChartCodeNote[]): ChartNote[] {
    const notes: ChartNote[] = [];

    for (const codeNote of chartCode) {
        const raw = codeNote as RawNote;
        switch (raw.type) {
            case "BPM": {
                const src = sourceIfExtra(raw, KNOWN_BPM);
                notes.push({
                    beat: (codeNote as ChartCodeBPM).beat,
                    type: "BPM",
                    bpm: (codeNote as ChartCodeBPM).bpm,
                    ...(src ? { source: src } : {}),
                });
                break;
            }

            case "Single": {
                const c = codeNote as ChartCodeSingle;
                const singleNote: SingleNote = {
                    beat: c.beat,
                    lane: c.lane,
                    type: "Single",
                };
                const extra = sourceIfExtra(raw, KNOWN_SINGLE);
                if (extra) singleNote.source = extra;
                if (c.flick) singleNote.flick = true;
                if (c.skill) singleNote.skill = true;
                if (c.charge) singleNote.charge = true;
                notes.push(singleNote);
                break;
            }

            case "Directional": {
                const c = codeNote as ChartCodeDirectional;
                const isLeft = c.direction === "Left";
                const directionalNote: LDirectionalNote | RDirectionalNote = isLeft
                    ? { beat: c.beat, lane: c.lane, type: "LDirectional", length: c.width }
                    : { beat: c.beat, lane: c.lane, type: "RDirectional", length: c.width };
                // issue 266：标准 Left / Right 且无未知扩展字段时不挂冗余 source——
                // 冗余的 source.direction 会在镜像后反向覆盖新的 note.type（谱面代码与上传方向脑裂）。
                const extra = sourceIfExtra(raw, KNOWN_DIR);
                if (extra || (c.direction !== 'Left' && c.direction !== 'Right')) {
                    directionalNote.source = asSource(raw);
                }
                if (c.flick) directionalNote.flick = true;
                if (c.skill) directionalNote.skill = true;
                if (c.charge) directionalNote.charge = true;
                notes.push(directionalNote);
                break;
            }

            case "Slide":
            case "Long": {
                const c = codeNote as ChartCodeSlide;
                const slide: SlideNote | LongNote = {
                    type: raw.type === "Long" ? "Long" : "Slide",
                    connections: (c.connections ?? []).map(connFromCode),
                };
                const extra = sourceIfExtra(raw, KNOWN_SLIDE);
                if (extra) slide.source = extra;
                notes.push(slide);
                break;
            }

            case "System": {
                const c = codeNote as ChartCodeSystem;
                const sys: SystemNote = {
                    type: "System",
                    beat: typeof c.beat === 'number' ? c.beat : 0,
                    data: typeof c.data === 'string' ? c.data : '',
                };
                const extra = sourceIfExtra(raw, KNOWN_SYS);
                if (extra) sys.source = extra;
                notes.push(sys);
                break;
            }

            default: {
                const beat = typeof raw.beat === 'number' && Number.isFinite(raw.beat) ? raw.beat : 0;
                const opaque: OpaqueNote = {
                    type: "Opaque",
                    sourceType: String(raw.type ?? ''),
                    beat,
                    source: asSource(raw),
                };
                notes.push(opaque);
                break;
            }
        }
    }

    return notes;
}

/** 轨道取值范围（lane 共 7 道） */
const LANE_MIN = 0;
const LANE_MAX = 6;

/**
 * 单条校验错误（issue 59 §1.1 / issue 296）：带**定位路径**与可选拍位/类型，UI 一次列完。
 * - noteIndex：出错音符在谱面代码数组中的下标；整体级错误（非某条音符）用 -1。
 * - connIndex：滑条结点下标（仅滑条内部错误）。
 */
export interface ValidationError {
    noteIndex: number;
    connIndex?: number;
    field?: string;
    reason: string;
    expected?: string;
    /** 所在拍位（可选，供 Beat 优先展示与发布预检明细，issue 296） */
    beat?: number;
    /** 音符/结点类型标识（可选，供展示渲染，issue 296） */
    noteType?: DiagnosticNoteType;
    /** 域/结构规则标识（可选，供诊断引擎关联 ruleId，issue 296） */
    ruleId?: string;
}

export interface ValidationResult {
    valid: boolean;
    errors: ValidationError[];
    /**
     * 谱面域警告通道（issue 49）：越出值域的点名（如 Directional width ∉ 1..3），
     * 复用 ValidationError 的结构（formatValidationError 可直接渲染），但**语义分道**——
     * 「errors 非空即拒」的闸门（导入 / 应用）不看它：width 5 结构合法，只警告、不拒收。
     */
    warnings: ValidationError[];
}

/**
 * 校验作用域（issue 103）。默认 = **整份谱面**（导入 / 应用 / 完整代码视图）。
 * `fragment` = 单音符 / 滑条结点 / 子段三类**对象视图**：弹窗里只看得到这一小段代码，
 * 依赖整份谱面上下文的规则会误判（详见 `checkBackflowBoundaries`）。
 */
export interface ValidateChartCodeOptions {
    fragment?: boolean;
}

/** beat 必须是有限数字 */
function checkBeat(
    note: RawNote, noteIndex: number, connIndex: number | undefined, getLabel: () => string, noteType: DiagnosticNoteType, errors: ValidationError[]
): void {
    if (typeof note.beat !== 'number' || !Number.isFinite(note.beat)) {
        errors.push({
            noteIndex, connIndex, field: 'beat',
            reason: t('validate.beatMustBeNumber', { label: getLabel() }), expected: t('validate.expectedFiniteBeat'),
            noteType,
            ruleId: 'chart/beat-number',
        });
    }
}

/** lane 必须是有限数字（可越界，ADR-0014） */
function checkLane(
    note: RawNote, noteIndex: number, connIndex: number | undefined, getLabel: () => string, noteType: DiagnosticNoteType, errors: ValidationError[]
): void {
    if (typeof note.lane !== 'number' || !Number.isFinite(note.lane)) {
        const beat = finiteBeatOf(note);
        errors.push({
            noteIndex, connIndex, field: 'lane',
            reason: t('validate.laneRange', { label: getLabel(), min: LANE_MIN, max: LANE_MAX }), expected: t('validate.expectedFiniteBeat'),
            ...(beat !== undefined ? { beat } : {}),
            noteType,
            ruleId: 'chart/lane-number',
        });
    }
}

/** 非滑条类型不得残留 connections（字段集必须与 type 匹配，issue 59 §1.2） */
function checkNoConnections(note: RawNote, noteIndex: number, getLabel: () => string, noteType: DiagnosticNoteType, errors: ValidationError[]): void {
    if (note.connections !== undefined) {
        const beat = finiteBeatOf(note);
        errors.push({
            noteIndex, field: 'connections',
            reason: t('validate.noConnections', { label: getLabel() }),
            expected: t('validate.noConnectionsExpected'),
            ...(beat !== undefined ? { beat } : {}),
            noteType,
            ruleId: 'chart/no-connections',
        });
    }
}

/**
 * 倒流区边界（ADR-0010 结论 7，比 Bestdori 严的两条）——这两条都依赖**整份谱面**上下文：
 * ① **首条 BPM**（稳定排序最小 beat 上的生效值 = 时间原点）不得为负
 *    （会让全谱秒坐标倒置，无意义输入）；
 * ② 最后一条 BPM 事件必须为正（谱面以负 BPM 收尾会让制谱器内存溢出崩溃）。
 * 「首条」= 按 beat 稳定排序后的第一条（同 beat 取数组序最后一条，与 `indexOfFirstBpm` 同口径）；
 * 「最后一条」= 稳定排序后的最后一条。同一音符只报一条错（①优先，②不重复报）。
 * `fragment`（对象视图）①②都跳过 —— 视图里只有被编辑的这一条，任何 BPM 都"看起来是首条/末条"，
 * 会把「把中途某条 BPM 改成负值」误判成非法（ADR-0010 结论 8 要求编辑器内能创建负值）。
 * 导入 / 完整代码编辑器 Apply / `applyChartCodeText` 仍按整谱判。
 */
function checkBackflowBoundaries(
    chartCode: ChartCodeNote[], errors: ValidationError[], fragment: boolean,
): void {
    // 与逐条检查同口径：这里看到的也可能是脏对象（JSON.parse 来的），一律按 RawNote 读
    const at = (i: number): RawNote => chartCode[i] as unknown as RawNote;
    const hasBpm = chartCode.some((raw) => raw !== null && typeof raw === 'object' && (raw as RawNote).type === 'BPM');
    if (!hasBpm) return;
    // 对象视图单条校验：①②都是整谱上下文规则，跳过（ADR-0010 结论 8）
    if (fragment) return;

    // 只对"本身合法的数值"判边界：0 / 非有限数 / 非数字已由逐条检查报过，不重复报
    const isNegNumber = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v < 0;

    // 「首条 / 末条」用 `BpmPredecessor` 的**唯一口径**（脏对象可直接喂），不在这里再写一份。
    const first = indexOfFirstBpmLike(chartCode);
    const firstFlagged = new Set<number>();
    if (first >= 0 && isNegNumber(at(first).bpm)) {
        firstFlagged.add(first);
        const beat = finiteBeatOf(at(first));
        errors.push({
            noteIndex: first, field: 'bpm',
            reason: t('validate.firstBpmNegative'),
            expected: '> 0',
            ...(beat !== undefined ? { beat } : {}),
            noteType: 'BPM',
            ruleId: 'chart/backflow-first-bpm',
        });
    }

    // ② 末条 BPM 为负 → 拒（①已报过同一条时跳过：同一条音符列两条同源错误＝噪音）
    const last = indexOfLastBpmLike(chartCode);
    if (last >= 0 && isNegNumber(at(last).bpm) && !firstFlagged.has(last)) {
        const beat = finiteBeatOf(at(last));
        errors.push({
            noteIndex: last, field: 'bpm',
            reason: t('validate.lastBpmNegative'),
            expected: t('validate.lastBpmExpected'),
            ...(beat !== undefined ? { beat } : {}),
            noteType: 'BPM',
            ruleId: 'chart/backflow-last-bpm',
        });
    }
}

/**
 * 验证谱面代码格式（issue 59 §1）：**一次收集全部错误**，不首条即停。
 * 口径：只拦"无意义 / 无法解释"的输入（类型缺字段、beat / lane 非法、BPM 非法等），
 * 由调用方决定"整份拒"（导入 / 应用）。**滑条可见结点不足（< 2）与首尾 hidden 不在此拦**——
 * issue 106 定案：这类外部数据按实机口径处置（画布 `displaySlide` 投影掐首尾 hidden；
 * 可见 1 个 → 按单键形态显示；可见 0 个 → 画布上没有任何效果），数据原样保留。
 *
 * BPM 边界（ADR-0010 结论 7，issue 103）：`bpm < 0` **放行**（倒流区是一等语义）；
 * 仍拒 `0`（含 `-0`）与非有限数；另加两条整份谱面级规则，见 `checkBackflowBoundaries`。
 */
export function validateChartCode(
    chartCode: ChartCodeNote[],
    options: ValidateChartCodeOptions = {},
): ValidationResult {
    const errors: ValidationError[] = [];

    // 整体级：连数组都不是（外部粘来的脏代码）
    if (!Array.isArray(chartCode)) {
        return {
            valid: false,
            errors: [{ noteIndex: -1, reason: t('validate.mustBeArray'), expected: t('validate.mustBeArrayExpected'), ruleId: 'chart/root-array' }],
            warnings: [],
        };
    }

    const bpmLabel = () => t('validate.label.bpm');
    const singleLabel = () => t('validate.label.single');
    const dirLabel = () => t('validate.label.directional');
    const slideLabel = () => t('validate.label.slide');
    const longLabel = () => t('validate.label.long');

    for (let i = 0; i < chartCode.length; i++) {
        const raw: unknown = chartCode[i];

        // 检查必需字段
        if (raw === null || typeof raw !== 'object') {
            errors.push({ noteIndex: i, reason: t('validate.noteMustBeObject'), expected: t('validate.noteMustBeObjectExpected'), ruleId: 'chart/note-object' });
            continue;
        }
        const note = raw as RawNote;
        if (!note.type) {
            const beat = finiteBeatOf(note);
            errors.push({
                noteIndex: i, field: 'type', reason: t('validate.missingType'), expected: t('validate.typeExpected'),
                ...(beat !== undefined ? { beat } : {}),
                ruleId: 'chart/missing-type',
            });
            continue;
        }

        switch (note.type) {
            case "BPM":
                checkBeat(note, i, undefined, bpmLabel, 'BPM', errors);
                if (typeof note.bpm !== 'number' || !Number.isFinite(note.bpm)) {
                    const beat = finiteBeatOf(note);
                    errors.push({
                        noteIndex: i, field: 'bpm',
                        reason: t('validate.bpmNotFinite'),
                        expected: t('validate.bpmExpected'),
                        ...(beat !== undefined ? { beat } : {}),
                        noteType: 'BPM',
                        ruleId: 'chart/bpm-not-finite',
                    });
                } else if (note.bpm === 0) {
                    const beat = finiteBeatOf(note);
                    errors.push({
                        noteIndex: i, field: 'bpm',
                        reason: t('validate.bpmNotZero'),
                        expected: t('validate.bpmExpected'),
                        ...(beat !== undefined ? { beat } : {}),
                        noteType: 'BPM',
                        ruleId: 'chart/bpm-nonzero',
                    });
                }
                break;

            case "Single":
                checkBeat(note, i, undefined, singleLabel, 'Single', errors);
                checkLane(note, i, undefined, singleLabel, 'Single', errors);
                checkNoConnections(note, i, singleLabel, 'Single', errors);
                break;

            case "Directional":
                checkBeat(note, i, undefined, dirLabel, 'Directional', errors);
                checkLane(note, i, undefined, dirLabel, 'Directional', errors);
                if (typeof note.direction !== 'string') {
                    const beat = finiteBeatOf(note);
                    errors.push({
                        noteIndex: i, field: 'direction',
                        reason: t('validate.dirInvalid'), expected: t('validate.dirExpected'),
                        ...(beat !== undefined ? { beat } : {}),
                        noteType: 'Directional',
                        ruleId: 'chart/directional-direction',
                    });
                }
                if (typeof note.width !== 'number' || !Number.isFinite(note.width) || !Number.isInteger(note.width) || note.width < 1) {
                    const beat = finiteBeatOf(note);
                    errors.push({
                        noteIndex: i, field: 'width',
                        reason: t('validate.widthPosInt'), expected: t('validate.widthPosIntExpected'),
                        ...(beat !== undefined ? { beat } : {}),
                        noteType: 'Directional',
                        ruleId: 'bestdori-v2/directional-width-pos-int',
                    });
                }
                checkNoConnections(note, i, dirLabel, 'Directional', errors);
                break;

            // Slide / Long 同构（Bestdori 一等类型，同一套规则）
            case "Slide":
            case "Long": {
                const isLong = note.type === "Long";
                const noteType = isLong ? "Long" : "Slide";
                const getSlideLabel = isLong ? longLabel : slideLabel;
                const conns = note.connections;
                if (!Array.isArray(conns)) {
                    errors.push({
                        noteIndex: i, field: 'connections',
                        reason: t('validate.connectionsArray', { label: getSlideLabel() }), expected: t('validate.connectionsExpected'),
                        noteType,
                        ruleId: 'chart/slide-conns',
                    });
                    break;
                }
                for (let connIndex = 0; connIndex < conns.length; connIndex++) {
                    const rawConn: unknown = conns[connIndex];
                    if (rawConn === null || typeof rawConn !== 'object') {
                        errors.push({
                            noteIndex: i, connIndex,
                            reason: t('validate.connMustBeObject'), expected: t('validate.connMustBeObjectExpected'),
                            noteType: slideNodeTypeOf(noteType, false),
                            ruleId: 'chart/conn-object',
                        });
                        continue;
                    }
                    const conn = rawConn as RawNote;
                    const isHidden = conn.hidden === true;
                    const connType = slideNodeTypeOf(noteType, isHidden);
                    const getNodeLabel = () => isHidden
                        ? t('validate.label.hiddenNode', { label: getSlideLabel() })
                        : t('validate.label.node', { label: getSlideLabel() });
                    checkBeat(conn, i, connIndex, getNodeLabel, connType, errors);
                    checkLane(conn, i, connIndex, getNodeLabel, connType, errors);
                }
                break;
            }

            case "System":
                if (note.beat !== undefined && (typeof note.beat !== 'number' || !Number.isFinite(note.beat))) {
                    errors.push({
                        noteIndex: i, field: 'beat',
                        reason: t('validate.beatMustBeNumber', { label: 'System' }), expected: t('validate.expectedFiniteBeat'),
                        noteType: 'System',
                        ruleId: 'chart/beat-number',
                    });
                }
                break;

            default: {
                const beat = finiteBeatOf(note);
                errors.push({
                    noteIndex: i,
                    field: 'type',
                    reason: t('validate.unknownType', { type: String(note.type) }),
                    expected: t('validate.typeExpected'),
                    ...(beat !== undefined ? { beat } : {}),
                    ruleId: 'chart/unknown-type',
                });
                break;
            }
        }
    }

    // 整份谱面级的倒流区边界（放行负 BPM 之后才可能触发；见 checkBackflowBoundaries）
    checkBackflowBoundaries(chartCode, errors, options.fragment === true);

    // 谱面域规则（issue 49）：越出值域的值走 warnings，不进 errors。同一处已被
    // 结构错误点名的（如 width 非数字已在 errors 里）不重复报——警告只补
    // 「结构合法但值域外」的增量信息。
    const rawWarnings = checkChartDomainRules(chartCode);
    const warnings = errors.length === 0
        ? rawWarnings
        : (() => {
            const errKeys = new Set(errors.map(e => `${e.noteIndex}:${e.connIndex ?? ''}:${e.field ?? ''}`));
            return rawWarnings.filter(w => !errKeys.has(`${w.noteIndex}:${w.connIndex ?? ''}:${w.field ?? ''}`));
        })();

    return {
        valid: errors.length === 0,
        errors,
        warnings,
    };
}

/**
 * **解析原语**：文本 → 尚未定型的 JSON 值。本文件（也就全仓）**唯一一处**对谱面代码文本的 `JSON.parse`
 * —— `parseCodeText` / `normalizeChartCodeText` / 对象视图的 `coerceNoteViewCode` 都基于它。
 * 只负责 JSON 层（语法错误 → `errors`，noteIndex -1）；**结构校验不在这里**：各调用方按自己的口径做
 * （整份谱面 `validateChartCode`、对象视图片段口径 + 裸对象容错）。
 */
export interface ParseCodeRawResult {
    /** JSON.parse 的结果；语法错误时为 null。可能是数组 / 对象 / 标量，调用方自行判定 */
    value: unknown;
    /** 语法错误（文案 `validate.jsonError`）；成功时为空数组 */
    errors: ValidationError[];
}

export function parseCodeRaw(text: string): ParseCodeRawResult {
    try {
        return { value: JSON.parse(text), errors: [] };
    } catch (error) {
        return {
            value: null,
            errors: [{ noteIndex: -1, reason: t('validate.jsonError', { message: (error as Error).message }) }],
        };
    }
}

/**
 * **文本 → 已校验 code 的唯一入口**（04 票）：内部 `JSON.parse` **一次**，解析出的数组**不再丢**
 * —— 要画布音符的调用方直接把 `code` 交给 `convertChartCodeToNotes`，不必自己再 parse 一遍
 * （二次 parse 正是历史上「JSON 语法错误被误报成缺第 0 拍 BPM」的来源）。
 *
 * 结构校验照旧走 `validateChartCode`（**一次收全部错误**），由调用方决定「errors 非空即拒」。
 * 返回值是判别联合：`ok === false` 时 `code` 恒为 null，成功的 code 一定是数组，不必再校验一次。
 * **校验与转换分离**：只要错误列表的路径（弹窗 250ms 防抖）不付 `convertChartCodeToNotes` 的成本。
 */
export type ParseCodeTextResult =
    | { ok: true; code: ChartCodeNote[]; errors: ValidationError[]; warnings: ValidationError[] }
    | { ok: false; code: null; errors: ValidationError[]; warnings: ValidationError[] };

export function parseCodeText(text: string): ParseCodeTextResult {
    const raw = parseCodeRaw(text);
    if (raw.errors.length > 0) return { ok: false, code: null, errors: raw.errors, warnings: [] };
    // 根不是数组 → validateChartCode 自己报整体级错误（`validate.mustBeArray`）
    // warnings 随错误一起带出（errors 挡在前面时弹窗两块并列展示，issue 49）
    const { errors, warnings } = validateChartCode(raw.value as ChartCodeNote[]);
    if (errors.length > 0) return { ok: false, code: null, errors, warnings };
    return { ok: true, code: raw.value as ChartCodeNote[], errors, warnings };
}

export function formatValidationNoteType(noteType: DiagnosticNoteType | string | undefined): string | null {
    switch (noteType) {
        case 'BPM': return t('validate.label.bpm');
        case 'Single': return t('validate.label.single');
        case 'Directional': return t('validate.label.directional');
        case 'Slide': return t('validate.label.slide');
        case 'Long': return t('validate.label.long');
        case 'System': return t('validate.label.system');
        case 'SlideNode': return t('validate.label.node', { label: t('validate.label.slide') });
        case 'SlideHiddenNode': return t('validate.label.hiddenNode', { label: t('validate.label.slide') });
        case 'LongNode': return t('validate.label.node', { label: t('validate.label.long') });
        case 'LongHiddenNode': return t('validate.label.hiddenNode', { label: t('validate.label.long') });
        case 'HiddenNode': return t('validate.label.hiddenNode', { label: t('validate.label.slide') });
        default: return noteType ?? null;
    }
}

export function formatBeatValue(beat: unknown): string | null {
    if (typeof beat !== 'number' || !Number.isFinite(beat)) return null;
    return String(Math.round(beat * 1000) / 1000);
}

/**
 * 把一条校验错误渲染成带定位路径的单行文案（供发布预检明细 / 错误提示使用，纯函数可单测）。
 * issue 296：优先展示 `Beat X · 音符类型 · 字段`（去掉 0-based `音符 #N`）；无合法 beat/noteType 时优雅降级。
 */
export function formatValidationError(error: ValidationError): string {
    const beatStr = formatBeatValue(error.beat);
    const typeLabel = formatValidationNoteType(error.noteType);
    const field = error.field ? t('validate.formatField', { field: error.field }) : '';
    const expected = error.expected ? t('validate.formatExpected', { expected: error.expected }) : '';
    if (beatStr !== null || typeLabel !== null) {
        const parts: string[] = [];
        if (beatStr !== null) parts.push(t('validate.formatBeat', { beat: beatStr }));
        if (typeLabel !== null) parts.push(typeLabel);
        return t('validate.formatBeatLine', {
            subject: parts.join(' · '),
            field,
            reason: error.reason,
            expected,
        });
    }
    const path = error.noteIndex >= 0 ? t('validate.formatNote', { index: error.noteIndex }) : t('validate.formatChart');
    const conn = error.connIndex !== undefined ? t('validate.formatConn', { index: error.connIndex }) : '';
    return t('validate.formatLine', { path, conn, field, reason: error.reason, expected });
}

/**
 * 完整谱面代码是否包含第 0 拍的 BPM 音符。
 * issue 62 起 beat 0 不再特殊：生产链路不再用它把关，仅保留给压力测试脚本盘点语料。
 */
export function hasBeat0Bpm(chartCode: readonly ChartCodeNote[]): boolean {
    return chartCode.some(note => note.type === 'BPM' && note.beat === 0);
}

/**
 * 谱面代码是否至少包含一条 BPM 音符（位置不限，可为负拍）。
 * issue 62 的数据有效性规则：首条 BPM 决定时间原点，完全没有 BPM 的谱面没有可用的时间轴。
 */
export function hasBpm(chartCode: readonly ChartCodeNote[]): boolean {
    return chartCode.some(note => note.type === 'BPM');
}

/** `hasBpm` 的内部音符数组版本：画布删除 / 局部编辑的最后一条 BPM 保护。 */
export function hasAnyBpmNote(notes: readonly ChartNote[]): boolean {
    return notes.some(note => note.type === 'BPM');
}

/** 默认谱面代码：beat 0 的 `DEFAULT_BPM`（空代码应用与"重置"共用，issue 62 Q4b）。 */
export function defaultChartCode(): ChartCodeNote[] {
    return [{ beat: 0, type: 'BPM', bpm: DEFAULT_BPM }];
}

export interface ChartCodeBpmEnsured {
    code: ChartCodeNote[];
    /** true = 原代码没有任何 BPM，已插入默认 `120@0`（调用方需刷新代码文本） */
    injected: boolean;
}

/**
 * 完整谱面代码「应用」前的 BPM 保底（issue 62，2026-11-27 用户修正口径）：
 * 只保证应用后**至少一条 BPM** —— 允许删 beat 0（时间原点自动变成剩余首条 BPM）；
 * 一条 BPM 都没有时强制在 beat 0 插入 `DEFAULT_BPM`，由调用方刷新代码文本。
 *
 * 外部来源（官方 / 社区导入、新增谱面）仍按 `hasBpm` 拒绝，不替来源补数据。
 */
export function ensureChartCodeBpm(chartCode: readonly ChartCodeNote[]): ChartCodeBpmEnsured {
    if (hasBpm(chartCode)) return { code: [...chartCode], injected: false };
    return { code: [...defaultChartCode(), ...chartCode], injected: true };
}
