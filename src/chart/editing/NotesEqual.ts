// 谱面音符的语义相等比较（issue 57 bug4：历史去重；issue 221：对齐 source 与 charge 保真）。
// 背景：同位置重复放置同类音符时，handleNoteReplacement 按覆盖规则返回 shouldReplace=true，
// 产出一个"内容未变但对象重建"的新快照；若照常压栈，Ctrl+Z 要按同样多次才能退掉第一次真实改动。
// 比较口径 = 渲染/编辑与数据语义：
//   - boolean 标记（flick/skill/hidden/charge）按键缺省 === false（所有消费点均真值判断）；
//   - subBeat 键缺省 === 0；
//   - source 携带未知字段 / 自定义属性 / 跨类型字段（issue 221）：按深层 JSON 值比对，有属性改动不被去重吞掉；
//   - source 里**已由外层显式比对的受管字段**不参与比较（issue 266）：拖拽 / 镜像 / 端点去标后
//     存量 source 还留着旧 beat/lane/flick/direction，代码弹窗空点「应用」不得产生幽灵历史步；
//   - 其余字段严格 ===。
// 语义不同的快照（如方向键 length+1、flick→skill 切换、source 属性增删改）不会被误判相等。
import type {
  ChartNote, SingleNote, LDirectionalNote, SlideNote, BpmNote, SystemNote, ConnectionNote, OpaqueNote, ChartSourceObject,
} from '../types';
import { KNOWN_BPM, KNOWN_CONN, KNOWN_DIR, KNOWN_SINGLE, KNOWN_SLIDE, KNOWN_SYS, getNoteSortBeat } from './ChartConverter';
import { effectiveSpanParams } from './SpanCurve';

function jsonValueEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  const aArr = Array.isArray(a);
  if (aArr !== Array.isArray(b)) return false;
  if (aArr) {
    const bArr = b as unknown[];
    return a.length === bArr.length && a.every((v, i) => jsonValueEqual(v, bArr[i]));
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  for (const k of Object.keys(aObj)) {
    if (aObj[k] === undefined) continue;
    if (!jsonValueEqual(aObj[k], bObj[k])) return false;
  }
  for (const k of Object.keys(bObj)) {
    if (bObj[k] === undefined) continue;
    if (aObj[k] === undefined) return false;
  }
  return true;
}

function isEmptyObject(obj: Record<string, unknown>): boolean {
  for (const k of Object.keys(obj)) {
    if (obj[k] !== undefined) return false;
  }
  return true;
}

export interface SourceEqualOptions {
  /** 已由外层显式比对的受管字段：比较前剔除（issue 266，各类型传 `KNOWN_*`） */
  ignore?: readonly string[];
  /**
   * Directional 专用（issue 266）：内部类型只承载 Left/Right 二态，但 `RDirectional` 的
   * source 可能携带非标准源方向（如 `"Other"`）——它没有外层字段可比，须继续按值参与比较。
   */
  keepNonStandardDirection?: boolean;
}

/** 取出 source 中需要参与比较的键（剔除 `ignore`，按需保留非标准方向） */
function comparableSource(
  source: ChartSourceObject | undefined,
  options: SourceEqualOptions,
): ChartSourceObject {
  const ignore = options.ignore ?? [];
  const out: ChartSourceObject = {};
  if (!source) return out;
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined || ignore.includes(k)) continue;
    out[k] = v;
  }
  if (options.keepNonStandardDirection) {
    const d = source.direction;
    if (typeof d === 'string' && d !== 'Left' && d !== 'Right') out.direction = d;
  }
  return out;
}

/** 比较 source 自定义属性 / 跨类型字段（issue 221；issue 266 支持忽略外层已比对的受管字段） */
export function sourceEqual(
  a: ChartSourceObject | undefined,
  b: ChartSourceObject | undefined,
  options: SourceEqualOptions = {},
): boolean {
  if (a === b) return true;
  if (!options.ignore?.length && !options.keepNonStandardDirection) {
    const aEmpty = !a || isEmptyObject(a);
    const bEmpty = !b || isEmptyObject(b);
    if (aEmpty && bEmpty) return true;
    if (aEmpty !== bEmpty) return false;
    return jsonValueEqual(a, b);
  }
  const aComparable = comparableSource(a, options);
  const bComparable = comparableSource(b, options);
  return jsonValueEqual(aComparable, bComparable);
}

export const connEqual = (a: ConnectionNote, b: ConnectionNote): boolean =>
  a.beat === b.beat && a.lane === b.lane &&
  (a.subBeat || 0) === (b.subBeat || 0) &&
  !!a.flick === !!b.flick && !!a.skill === !!b.skill && !!a.hidden === !!b.hidden &&
  !!a.charge === !!b.charge &&
  sourceEqual(a.source, b.source, { ignore: KNOWN_CONN });

export function noteEqual(a: ChartNote, b: ChartNote): boolean {
  if (a === b) return true;
  if (a.type !== b.type) return false;
  switch (a.type) {
    case 'Single': {
      const o = b as SingleNote;
      return a.beat === o.beat && a.lane === o.lane &&
        (a.subBeat || 0) === (o.subBeat || 0) &&
        !!a.flick === !!o.flick && !!a.skill === !!o.skill &&
        !!a.charge === !!o.charge &&
        sourceEqual(a.source, o.source, { ignore: KNOWN_SINGLE });
    }
    case 'LDirectional':
    case 'RDirectional': {
      const o = b as LDirectionalNote;
      return a.beat === o.beat && a.lane === o.lane &&
        (a.subBeat || 0) === (o.subBeat || 0) && a.length === o.length &&
        !!a.flick === !!o.flick && !!a.skill === !!o.skill &&
        !!a.charge === !!o.charge &&
        sourceEqual(a.source, o.source, {
          ignore: KNOWN_DIR,
          keepNonStandardDirection: a.type === 'RDirectional',
        });
    }
    case 'Slide':
    case 'Long': {
      // type 相等已在上方判定（Slide ≠ Long）；结点顺序是连接语义的一部分，逐下标比较
      const o = b as SlideNote;
      return sourceEqual(a.source, o.source, { ignore: KNOWN_SLIDE }) &&
        a.connections.length === o.connections.length &&
        a.connections.every((c, i) => connEqual(c, o.connections[i])) &&
        // issue 270：点集与 source 均未变、仅 spanParams 变化（如上下翻转同轨偶对称滑条）时
        // 必须判为不等，否则 pushHistoryIfChanged 会吞掉翻转结果。走 effective 护栏，脏参数视为不存在。
        jsonValueEqual(effectiveSpanParams(a), effectiveSpanParams(o));
    }
    case 'BPM': {
      const o = b as BpmNote;
      return a.beat === o.beat && a.bpm === o.bpm && sourceEqual(a.source, o.source, { ignore: KNOWN_BPM });
    }
    case 'System': {
      const o = b as SystemNote;
      return a.beat === o.beat && a.data === o.data && sourceEqual(a.source, o.source, { ignore: KNOWN_SYS });
    }
    case 'Opaque': {
      const o = b as OpaqueNote;
      // Opaque 的 source 就是整份源对象（未知 type 无法区分受管字段）→ 不忽略任何键
      return a.beat === o.beat && a.sourceType === o.sourceType && sourceEqual(a.source, o.source);
    }
  }
  return false;
}

/** 两个谱面快照是否语义相等（长度一致且逐音符相等；先引用相等短路） */
export function notesEqual(a: readonly ChartNote[], b: readonly ChartNote[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((n, i) => noteEqual(n, b[i]));
}

/**
 * 「仅顶层顺序不同」的快照判等（issue 267）：两边按**与 `convertNotesToChartCode` 相同的 beat 键**
 * 稳定排序后逐条 `noteEqual`。
 *
 * 排序只消除**跨 beat** 的位置差：同 beat 的相对顺序原样保留（BPM 生效值 / 同 pos 绘制序是语义），
 * 滑条 `connections` 不排序（滑条内走序是作者点序，ADR-0009）。顺序真变了 → 仍判不等。
 * 先走一次有序 `notesEqual`：顺序本来就一样（或两边是同一引用）时省掉两次排序，
 * 也保住「有序相等必然不压栈」这条既有语义。
 */
export function notesEqualAfterSortByBeat(a: readonly ChartNote[], b: readonly ChartNote[]): boolean {
  if (notesEqual(a, b)) return true;
  if (a.length !== b.length) return false;
  const byBeat = (x: ChartNote, y: ChartNote) => getNoteSortBeat(x) - getNoteSortBeat(y);
  return notesEqual([...a].sort(byBeat), [...b].sort(byBeat));
}
