import { t } from '../../i18n';
import {
  formatBeatValue,
  formatValidationNoteType,
  parseCodeRaw,
  type ChartCodeNote,
  type ValidationError,
} from '../editing/ChartConverter';
import {
  buildLineStarts,
  estimateJsonSyntaxPosition,
  findBareObjectRange,
  locateJsonField,
  offsetToLineCol,
  scanArrayElementRanges,
  type CharSpan,
} from './jsonSourceMap';
import { BESTDORI_V2_RULE_SET_ID, bestdoriV2RuleSet } from './rulesets/bestdoriV2';
import type {
  Diagnostic,
  DiagnosticContext,
  DiagnosticReport,
  DiagnosticRuleSet,
  RawDiagnosticIssue,
} from './types';

export const DEFAULT_DIAGNOSTIC_RULE_SET_ID = BESTDORI_V2_RULE_SET_ID;

const ruleSetRegistry = new Map<string, DiagnosticRuleSet>([
  [bestdoriV2RuleSet.id, bestdoriV2RuleSet],
]);

export function registerDiagnosticRuleSet(ruleSet: DiagnosticRuleSet): void {
  ruleSetRegistry.set(ruleSet.id, ruleSet);
}

export function getDiagnosticRuleSet(ruleSetId: string = DEFAULT_DIAGNOSTIC_RULE_SET_ID): DiagnosticRuleSet {
  const found = ruleSetRegistry.get(ruleSetId);
  if (!found) {
    throw new Error(`Unknown diagnostic rule set: "${ruleSetId}"`);
  }
  return found;
}

export function listDiagnosticRuleSets(): DiagnosticRuleSet[] {
  return [...ruleSetRegistry.values()];
}

function makeSyntaxDiagnostic(
  text: string,
  message: string,
  ruleSetId: string,
  rootKind: 'array' | 'object',
): Diagnostic {
  const lineStarts = buildLineStarts(text);
  const span = estimateJsonSyntaxPosition(text, message, lineStarts);
  const lc = offsetToLineCol(lineStarts, span.start);
  return {
    id: 'json/syntax-0',
    severity: 'error',
    ruleId: 'json/syntax',
    ruleSet: ruleSetId,
    message,
    displayMeta: {
      beatLabel: null,
      subject: t('diagnostics.subject.syntax'),
      field: null,
    },
    localTarget: { rootKind, itemIndex: -1 },
    noteIndex: -1,
    range: { start: span.start, end: span.end, line: lc.line, col: lc.col },
  };
}

function makeRootDiagnostic(
  text: string,
  ruleId: string,
  message: string,
  ruleSetId: string,
  rootKind: 'array' | 'object',
): Diagnostic {
  const lineStarts = buildLineStarts(text);
  const start = 0;
  const end = Math.min(text.length, 20);
  const lc = offsetToLineCol(lineStarts, start);
  return {
    id: `${ruleId}-0`,
    severity: 'error',
    ruleId,
    ruleSet: ruleSetId,
    message,
    displayMeta: {
      beatLabel: null,
      subject: t('diagnostics.subject.chart'),
      field: null,
    },
    localTarget: { rootKind, itemIndex: -1 },
    noteIndex: -1,
    range: { start, end, line: lc.line, col: lc.col },
  };
}

function materializeDiagnostics(
  text: string,
  rawIssues: readonly RawDiagnosticIssue[],
  ruleSetId: string,
  rootKind: 'array' | 'object',
): Diagnostic[] {
  // 按需懒定位：0 error 且 0 warning 时完全不扫文本
  if (rawIssues.length === 0) return [];

  const lineStarts = buildLineStarts(text);
  let maxItemIndex = -1;
  for (const r of rawIssues) {
    if (r.localItemIndex > maxItemIndex) maxItemIndex = r.localItemIndex;
  }
  const itemRanges: CharSpan[] | null = rootKind === 'array' && maxItemIndex >= 0
    ? scanArrayElementRanges(text, 0, text.length, maxItemIndex + 1)
    : null;
  const bareRange: CharSpan | null = rootKind === 'object'
    ? findBareObjectRange(text)
    : null;

  return rawIssues.map((raw, idx) => {
    let span: CharSpan;
    if (raw.localItemIndex < 0) {
      span = { start: 0, end: Math.min(text.length, 20) };
    } else if (rootKind === 'object') {
      span = locateJsonField(text, bareRange ?? undefined, raw.field, raw.localConnIndex);
    } else {
      const itemSpan = itemRanges?.[raw.localItemIndex];
      span = locateJsonField(text, itemSpan, raw.field, raw.localConnIndex);
    }
    const lc = offsetToLineCol(lineStarts, span.start);
    return {
      id: `${raw.ruleId}-${raw.noteIndex}-${raw.connIndex ?? ''}-${raw.field ?? ''}-${idx}`,
      severity: raw.severity,
      ruleId: raw.ruleId,
      ruleSet: ruleSetId,
      message: raw.message,
      displayMeta: {
        beatLabel: formatBeatValue(raw.beat),
        subject: raw.subject,
        field: raw.field ?? null,
      },
      localTarget: {
        rootKind,
        itemIndex: raw.localItemIndex,
        ...(raw.localConnIndex !== undefined ? { connIndex: raw.localConnIndex } : {}),
        ...(raw.field !== undefined ? { field: raw.field } : {}),
      },
      noteIndex: raw.noteIndex,
      ...(raw.connIndex !== undefined ? { connIndex: raw.connIndex } : {}),
      range: { start: span.start, end: span.end, line: lc.line, col: lc.col },
    };
  });
}

/**
 * 将回写阶段返回的 `ValidationError[]`（如对象视图删光最后一条 BPM）物化为带源码区间的 `Diagnostic[]`，
 * 复用同一套懒定位器，避免弹窗回写拒绝时出现空诊断列表（issue 296）。
 */
export function materializeValidationErrors(
  text: string,
  errors: readonly ValidationError[],
  ctx: DiagnosticContext,
  ruleSetId: string = DEFAULT_DIAGNOSTIC_RULE_SET_ID,
): DiagnosticReport {
  const ruleSet = getDiagnosticRuleSet(ruleSetId);
  const trimmed = text.trimStart();
  const rootKind: 'array' | 'object' = ctx.scope === 'note' && trimmed.startsWith('{') ? 'object' : 'array';
  const rawIssues: RawDiagnosticIssue[] = errors.map((e) => ({
    severity: 'error',
    ruleId: e.ruleId ?? 'noteCode/apply-rejected',
    message: e.reason,
    ...(e.beat !== undefined ? { beat: e.beat } : {}),
    subject: formatValidationNoteType(e.noteType) ?? (e.noteIndex < 0 ? t('diagnostics.subject.chart') : t('diagnostics.subject.item')),
    ...(e.field !== undefined ? { field: e.field } : {}),
    localItemIndex: e.noteIndex < 0 ? -1 : (ctx.scope === 'note' ? 0 : e.noteIndex),
    ...(ctx.scope === 'chart' && e.connIndex !== undefined ? { localConnIndex: e.connIndex } : {}),
    noteIndex: e.noteIndex,
    ...(e.connIndex !== undefined ? { connIndex: e.connIndex } : {}),
  }));
  const diagnostics = materializeDiagnostics(text, rawIssues, ruleSet.id, rootKind);
  return {
    ruleSetId: ruleSet.id,
    ruleSetLabel: ruleSet.label,
    ok: diagnostics.length === 0,
    parsedCode: null,
    diagnostics,
    errorCount: diagnostics.length,
    warningCount: 0,
  };
}

/**
 * 统一谱面代码诊断入口（issue 296）：
 * - 底层仅经 `ChartConverter.parseCodeRaw` 做唯一一次 `JSON.parse`；
 * - 仅在存在诊断项时按需扫描源码位置；
 * - 规则判定完全委托给当前 `DiagnosticRuleSet`（默认 `'bestdori-v2'`）。
 */
export function diagnoseChartCodeText(
  text: string,
  ctx: DiagnosticContext,
  ruleSetId: string = DEFAULT_DIAGNOSTIC_RULE_SET_ID,
): DiagnosticReport {
  const ruleSet = getDiagnosticRuleSet(ruleSetId);

  // issue 62 Q4b-a：完整视图空文本按"重置为默认 BPM"处理，视作合法空数组
  if (ctx.scope === 'chart' && text.trim() === '') {
    return {
      ruleSetId: ruleSet.id,
      ruleSetLabel: ruleSet.label,
      ok: true,
      parsedCode: [],
      diagnostics: [],
      errorCount: 0,
      warningCount: 0,
    };
  }

  const raw = parseCodeRaw(text);
  const defaultRootKind: 'array' | 'object' = ctx.scope === 'note' ? 'object' : 'array';

  if (raw.errors.length > 0) {
    const diag = makeSyntaxDiagnostic(text, raw.errors[0]!.reason, ruleSet.id, defaultRootKind);
    return {
      ruleSetId: ruleSet.id,
      ruleSetLabel: ruleSet.label,
      ok: false,
      parsedCode: null,
      diagnostics: [diag],
      errorCount: 1,
      warningCount: 0,
    };
  }

  let codeArray: ChartCodeNote[];
  let rootKind: 'array' | 'object';

  if (Array.isArray(raw.value)) {
    rootKind = 'array';
    codeArray = raw.value as ChartCodeNote[];
  } else if (ctx.scope === 'note' && raw.value !== null && typeof raw.value === 'object') {
    rootKind = 'object';
    codeArray = [raw.value as ChartCodeNote];
  } else {
    const isNoteScope = ctx.scope === 'note';
    const diag = makeRootDiagnostic(
      text,
      isNoteScope ? 'noteCode/need-object' : 'chart/root-array',
      isNoteScope ? t('noteCode.objectViewNeedOne') : t('validate.mustBeArray'),
      ruleSet.id,
      defaultRootKind,
    );
    return {
      ruleSetId: ruleSet.id,
      ruleSetLabel: ruleSet.label,
      ok: false,
      parsedCode: null,
      diagnostics: [diag],
      errorCount: 1,
      warningCount: 0,
    };
  }

  const rawIssues = ruleSet.validateChart(codeArray, {
    ...ctx,
    fragment: ctx.scope !== 'chart',
    rootKind,
  });

  const diagnostics = materializeDiagnostics(text, rawIssues, ruleSet.id, rootKind);
  let errorCount = 0;
  let warningCount = 0;
  for (const d of diagnostics) {
    if (d.severity === 'error') errorCount++;
    else warningCount++;
  }

  const ok = errorCount === 0;
  return {
    ruleSetId: ruleSet.id,
    ruleSetLabel: ruleSet.label,
    ok,
    parsedCode: ok ? codeArray : null,
    diagnostics,
    errorCount,
    warningCount,
  };
}
