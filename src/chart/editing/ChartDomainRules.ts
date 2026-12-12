/**
 * 谱面域规则清单（issue 49 / issue 296）：谱面代码「值域外」点名的单一来源，两条通道共用——
 * 代码诊断的警告（`Bestdori v2` ruleset 的 warnings，只提示不拦 Apply）与发布硬拦
 * （`community/bestdori/publish.ts`，域外值不发任何网络）。规则本身是谱面域自己的
 * 事实，**不引入任何发布渠道的概念**——编辑器只说「值域外」，不说「平台收不收」。
 *
 * 本轮清单（三条，2026-12-11 社区发布实测 + 794 张语料 0 误伤验证）：
 *   1. Directional `width` 必须是 1 / 2 / 3 整数；
 *   2. 非 `hidden` 音符/结点的 `lane` 须为整数（`hidden: true` 的曲线采样点允许小数 `lane`）；
 *   3. 任何音符/结点（含 `hidden`）的 `lane` 须落在 `[-0.5, 6.5]` 闭区间内。
 */
import { t } from '../../i18n';
import {
    finiteBeatOf,
    slideNodeTypeOf,
    type ChartCodeNote,
    type DiagnosticNoteType,
    type ValidationError,
} from './ChartConverter';

type RawNote = Record<string, unknown>;

/** Directional width 的值域（issue 49 定案：4 也不行，不为 4 留口子） */
const WIDTH_MIN = 1;
const WIDTH_MAX = 3;

/** 实测 Bestdori 社区发布允许的 lane 闭区间（issue 296，覆盖 794 张语料全量轨外 hidden 点） */
export const LANE_BOUNDS_MIN = -0.5;
export const LANE_BOUNDS_MAX = 6.5;

function checkLaneRules(
    obj: RawNote,
    noteIndex: number,
    connIndex: number | undefined,
    noteType: DiagnosticNoteType,
    issues: ValidationError[],
): void {
    const lane = obj.lane;
    if (typeof lane !== 'number' || !Number.isFinite(lane)) return;
    // 结点对象视图中隐藏结点以顶层 { type: "Single", hidden: true } 形态投影，须认 obj.hidden === true
    if (obj.hidden !== true && !Number.isInteger(lane)) {
        const beat = finiteBeatOf(obj);
        issues.push({
            noteIndex,
            ...(connIndex !== undefined ? { connIndex } : {}),
            field: 'lane',
            reason: t('validate.laneInteger', { lane }),
            ...(beat !== undefined ? { beat } : {}),
            noteType,
            ruleId: 'bestdori-v2/lane-integer',
        });
    }
    if (lane < LANE_BOUNDS_MIN || lane > LANE_BOUNDS_MAX) {
        const beat = finiteBeatOf(obj);
        issues.push({
            noteIndex,
            ...(connIndex !== undefined ? { connIndex } : {}),
            field: 'lane',
            reason: t('validate.laneBounds', { lane }),
            ...(beat !== undefined ? { beat } : {}),
            noteType,
            ruleId: 'bestdori-v2/lane-range',
        });
    }
}

/**
 * 逐条过规则清单（纯函数，一次收集全部，带定位路径）。
 * 输入可能是 JSON.parse 来的脏对象，按原样读。结构错误（缺 type、width/lane 非数字等）
 * 不归这里翻案——那是 `validateChartCode` errors 通道的辖区；这里只回答一个问题：
 * **这条谱面代码里有没有越出值域的值。**
 */
export function checkChartDomainRules(chartCode: readonly ChartCodeNote[]): ValidationError[] {
    const issues: ValidationError[] = [];
    if (!Array.isArray(chartCode)) return issues;
    for (let i = 0; i < chartCode.length; i++) {
        const raw: unknown = chartCode[i];
        if (raw === null || typeof raw !== 'object') continue;
        const note = raw as RawNote;
        const type = note.type;
        if (type === 'Single') {
            checkLaneRules(note, i, undefined, note.hidden === true ? 'HiddenNode' : 'Single', issues);
            continue;
        }
        if (type === 'Directional') {
            checkLaneRules(note, i, undefined, 'Directional', issues);
            const width = note.width;
            if (!(typeof width === 'number' && Number.isInteger(width) && width >= WIDTH_MIN && width <= WIDTH_MAX)) {
                const beat = finiteBeatOf(note);
                // 文案复用 errors 通道同字段的既有键（值域口径只有一份）；不设 expected——
                // reason 已写明范围，再挂一段「期望：1-3」是重复
                issues.push({
                    noteIndex: i,
                    field: 'width',
                    reason: t('validate.widthRange'),
                    ...(beat !== undefined ? { beat } : {}),
                    noteType: 'Directional',
                    ruleId: 'bestdori-v2/directional-width-range',
                });
            }
            continue;
        }
        if (type === 'Slide' || type === 'Long') {
            const conns = note.connections;
            if (!Array.isArray(conns)) continue;
            for (let j = 0; j < conns.length; j++) {
                const rawConn: unknown = conns[j];
                if (rawConn === null || typeof rawConn !== 'object') continue;
                const conn = rawConn as RawNote;
                const nodeType = slideNodeTypeOf(type, conn.hidden === true);
                checkLaneRules(conn, i, j, nodeType, issues);
            }
        }
    }
    return issues;
}
