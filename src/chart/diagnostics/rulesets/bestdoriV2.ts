import { t } from '../../../i18n';
import {
  finiteBeatOf,
  formatValidationNoteType,
  validateChartCode,
  type ChartCodeNote,
  type ValidationError,
} from '../../editing/ChartConverter';
import type { DiagnosticRuleSet, DiagnosticRuleSetInput, RawDiagnosticIssue } from '../types';

export const BESTDORI_V2_RULE_SET_ID = 'bestdori-v2';

type RawNote = Record<string, unknown>;

function subjectOf(e: ValidationError, fallbackRuleId: string): string {
  const label = formatValidationNoteType(e.noteType);
  if (label) return label;
  if (fallbackRuleId === 'chart/unknown-type') return t('diagnostics.subject.unknownType');
  if (e.noteIndex < 0) return t('diagnostics.subject.chart');
  return t('diagnostics.subject.item');
}

function liftTarget(
  localItemIndex: number,
  localConnIndex: number | undefined,
  input: DiagnosticRuleSetInput,
): { noteIndex: number; connIndex?: number } {
  if (localItemIndex < 0) return { noteIndex: -1 };
  if (input.scope === 'note') {
    return {
      noteIndex: input.noteIndex ?? localItemIndex,
      connIndex: input.connIndex !== undefined ? input.connIndex : localConnIndex,
    };
  }
  if (input.scope === 'bpmGroup') {
    const lifted = input.memberIndexes?.[localItemIndex];
    return { noteIndex: lifted ?? -1 };
  }
  return {
    noteIndex: localItemIndex,
    ...(localConnIndex !== undefined ? { connIndex: localConnIndex } : {}),
  };
}

function mapValidationIssue(
  severity: 'error' | 'warning',
  e: ValidationError,
  input: DiagnosticRuleSetInput,
): RawDiagnosticIssue {
  const lifted = liftTarget(e.noteIndex, e.connIndex, input);
  const ruleId = e.ruleId ?? (severity === 'warning' ? 'bestdori-v2/domain-warning' : 'chart/validation-error');
  return {
    severity,
    ruleId,
    message: e.reason,
    ...(e.beat !== undefined ? { beat: e.beat } : {}),
    subject: subjectOf(e, ruleId),
    ...(e.field !== undefined ? { field: e.field } : {}),
    localItemIndex: e.noteIndex,
    ...(e.connIndex !== undefined ? { localConnIndex: e.connIndex } : {}),
    noteIndex: lifted.noteIndex,
    ...(lifted.connIndex !== undefined ? { connIndex: lifted.connIndex } : {}),
  };
}

export const bestdoriV2RuleSet: DiagnosticRuleSet = {
  id: BESTDORI_V2_RULE_SET_ID,
  label: 'Bestdori v2',
  validateChart(code: readonly ChartCodeNote[], input: DiagnosticRuleSetInput): RawDiagnosticIssue[] {
    const issues: RawDiagnosticIssue[] = [];
    const result = validateChartCode([...code], { fragment: input.fragment });

    for (const e of result.errors) {
      issues.push(mapValidationIssue('error', e, input));
    }
    for (const w of result.warnings) {
      issues.push(mapValidationIssue('warning', w, input));
    }

    // 局部对象视图 / 同位 BPM 组视图的附加约束（与 NoteCodeOps 回写闸门同源）
    if (input.scope === 'note') {
      if (input.connIndex !== undefined) {
        if (code.length !== 1) {
          issues.push({
            severity: 'error',
            ruleId: 'noteCode/node-count',
            message: t('noteCode.nodeCount', { count: code.length }),
            subject: t('diagnostics.subject.chart'),
            localItemIndex: -1,
            noteIndex: -1,
          });
        } else {
          const item = code[0] as RawNote | null | undefined;
          const itemType = item && typeof item === 'object' ? item.type : undefined;
          if (typeof itemType === 'string' && itemType !== 'Single' && !result.errors.some((e) => e.field === 'type')) {
            issues.push({
              severity: 'error',
              ruleId: 'noteCode/node-type',
              message: t('noteCode.nodeType', { type: itemType }),
              beat: finiteBeatOf(item),
              subject: formatValidationNoteType(itemType) ?? t('diagnostics.subject.item'),
              field: 'type',
              localItemIndex: 0,
              noteIndex: input.noteIndex ?? 0,
              connIndex: input.connIndex,
            });
          }
        }
      } else if (input.span !== undefined) {
        if (code.length !== 1 || !code[0] || typeof code[0] !== 'object' || !('connections' in code[0])) {
          if (!result.errors.some((e) => e.field === 'type' || e.field === 'connections')) {
            issues.push({
              severity: 'error',
              ruleId: 'noteCode/segment-count',
              message: t('noteCode.segmentCount', { count: code.length }),
              subject: t('diagnostics.subject.chart'),
              localItemIndex: -1,
              noteIndex: -1,
            });
          }
        }
      } else if (code.length !== 1) {
        issues.push({
          severity: 'error',
          ruleId: 'noteCode/note-count',
          message: t('noteCode.noteCount', { count: code.length }),
          subject: t('diagnostics.subject.chart'),
          localItemIndex: -1,
          noteIndex: -1,
        });
      }
    } else if (input.scope === 'bpmGroup') {
      const expectedCount = input.memberIndexes?.length;
      if (expectedCount !== undefined && code.length !== expectedCount) {
        issues.push({
          severity: 'error',
          ruleId: 'noteCode/bpm-group-count',
          message: t('noteCode.bpmGroupCount', { expected: expectedCount, count: code.length }),
          subject: t('diagnostics.subject.chart'),
          localItemIndex: -1,
          noteIndex: -1,
        });
      }
      for (let i = 0; i < code.length; i++) {
        const item = code[i] as RawNote | null | undefined;
        if (!item || typeof item !== 'object') continue;
        const itemType = item.type;
        if (typeof itemType === 'string' && itemType !== 'BPM' && !result.errors.some((e) => e.noteIndex === i && e.field === 'type')) {
          issues.push({
            severity: 'error',
            ruleId: 'noteCode/bpm-group-type',
            message: t('noteCode.bpmGroupType', { type: itemType }),
            beat: finiteBeatOf(item),
            subject: formatValidationNoteType(itemType) ?? t('diagnostics.subject.item'),
            field: 'type',
            localItemIndex: i,
            noteIndex: input.memberIndexes?.[i] ?? -1,
          });
        }
      }
    }

    return issues;
  },
};
