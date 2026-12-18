import type { ChartCodeNote } from '../editing/ChartConverter';

/** 诊断级别（issue 296 定案：两级制，不设 info） */
export type DiagnosticSeverity = 'error' | 'warning';

export interface SourceRange {
  /** 0-based UTF-16 起始偏移 */
  start: number;
  /** 0-based UTF-16 结束偏移 */
  end: number;
  /** 1-based 行号 */
  line: number;
  /** 1-based 列号 */
  col: number;
}

export interface DiagnosticDisplayMeta {
  /** 格式化后的拍位文本（无合法 beat 时为 null） */
  beatLabel: string | null;
  /** 谱师视角主体标签（单键 / 方向滑键 / 滑条结点 / JSON 语法 等） */
  subject: string;
  /** 出错字段名（如 width / lane / bpm / connections / type，无字段时为 null） */
  field: string | null;
}

export interface DiagnosticLocalTarget {
  rootKind: 'array' | 'object';
  /** 当前文本框内的数组元素下标（裸对象根为 0，整体级错误为 -1） */
  itemIndex: number;
  connIndex?: number;
  field?: string;
}

export interface Diagnostic {
  id: string;
  severity: DiagnosticSeverity;
  ruleId: string;
  ruleSet: string;
  message: string;
  displayMeta: DiagnosticDisplayMeta;
  localTarget: DiagnosticLocalTarget;
  /** 整谱真实下标（整体级错误为 -1） */
  noteIndex: number;
  connIndex?: number;
  range: SourceRange;
}

export type DiagnosticScope = 'chart' | 'note' | 'bpmGroup';

export interface DiagnosticContext {
  scope: DiagnosticScope;
  /** 对象视图 / 滑条结点视图在整谱中的真实下标 */
  noteIndex?: number;
  connIndex?: number;
  /** 滑条子段视图区间（无 connIndex 时表示子段视图） */
  span?: { start: number; end: number };
  /** 同位 BPM 组视图成员在整谱中的真实下标列表 */
  memberIndexes?: readonly number[];
}

export interface DiagnosticRuleSetInput extends DiagnosticContext {
  fragment: boolean;
  rootKind: 'array' | 'object';
}

export interface RawDiagnosticIssue {
  severity: DiagnosticSeverity;
  ruleId: string;
  message: string;
  beat?: number;
  subject: string;
  field?: string;
  /** 当前文本框内的局部元素下标（裸对象为 0，整体级为 -1） */
  localItemIndex: number;
  localConnIndex?: number;
  /** 整谱真实下标（整体级为 -1） */
  noteIndex: number;
  connIndex?: number;
}

export interface DiagnosticRuleSet {
  readonly id: string;
  readonly label: string;
  validateChart(code: readonly ChartCodeNote[], input: DiagnosticRuleSetInput): RawDiagnosticIssue[];
}

export interface DiagnosticReport {
  ruleSetId: string;
  ruleSetLabel: string;
  ok: boolean;
  /** 合法或仅含 warning 时附带本次 JSON.parse 结果，Apply 直接复用（零二次 parse） */
  parsedCode: ChartCodeNote[] | null;
  diagnostics: Diagnostic[];
  errorCount: number;
  warningCount: number;
}
