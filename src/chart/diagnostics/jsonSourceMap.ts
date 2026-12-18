/**
 * 轻量 JSON 源码位置映射器（issue 296）：
 * - 按需懒执行：0 error 且 0 warning 时调用方完全不调用这里；
 * - 单趟 O(N) 扫描顶层数组元素区间 + 局部对象键值定位，适配 5,000 音符规模；
 * - 不使用 JSON.parse，守住全仓唯一 JSON.parse 原语不变量。
 */

export interface CharSpan {
  start: number;
  end: number;
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function skipWs(text: string, from: number, limit = text.length): number {
  let i = from;
  while (i < limit && isWhitespace(text.charCodeAt(i))) i++;
  return i;
}

function skipStringEnd(text: string, quotePos: number, limit = text.length): number {
  let i = quotePos + 1;
  while (i < limit) {
    const q = text.indexOf('"', i);
    if (q < 0 || q >= limit) return limit;
    let bs = 0;
    for (let k = q - 1; k >= i && text.charCodeAt(k) === 92 /* \ */; k--) bs++;
    if ((bs & 1) === 0) return q + 1;
    i = q + 1;
  }
  return limit;
}

function skipCompositeEnd(text: string, openPos: number, limit = text.length): number {
  let depth = 0;
  let i = openPos;
  while (i < limit) {
    const ch = text.charCodeAt(i);
    if (ch === 34 /* " */) {
      i = skipStringEnd(text, i, limit);
      continue;
    }
    if (ch === 123 /* { */ || ch === 91 /* [ */) {
      depth++;
    } else if (ch === 125 /* } */ || ch === 93 /* ] */) {
      depth--;
      if (depth <= 0) return i + 1;
    }
    i++;
  }
  return limit;
}

/** 构造换行起始偏移索引表，供 O(log L) offset → (line, col) 查询（原生 indexOf 跳跃，适配 1w+ 音符） */
export function buildLineStarts(text: string): Int32Array {
  const arr: number[] = [0];
  let pos = 0;
  while (true) {
    const nl = text.indexOf('\n', pos);
    if (nl < 0) break;
    arr.push(nl + 1);
    pos = nl + 1;
  }
  return Int32Array.from(arr);
}

/** 二分查找 1-based 行号与列号 */
export function offsetToLineCol(lineStarts: Int32Array, offset: number): { line: number; col: number } {
  const clamped = Math.max(0, offset);
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= clamped) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, col: clamped - lineStarts[lo]! + 1 };
}

/**
 * 单趟扫描 JSON 数组 `[ ... ]` 内每个顶层元素的精确字符区间（不含首尾空白）。
 * 可传入数组的 `[` 偏移与上界以复用扫描 `connections` 等嵌套数组。
 */
export function scanArrayElementRanges(
  text: string,
  fromOffset = 0,
  endOffset = text.length,
  maxItems = Infinity,
): CharSpan[] {
  const ranges: CharSpan[] = [];
  if (maxItems <= 0) return ranges;
  let i = skipWs(text, fromOffset, endOffset);
  if (i >= endOffset || text.charCodeAt(i) !== 91 /* [ */) return ranges;
  i++;

  let depth = 0;
  let itemStart = -1;

  while (i < endOffset) {
    const ch = text.charCodeAt(i);
    if (ch === 34 /* " */) {
      if (depth === 0 && itemStart < 0) itemStart = i;
      i = skipStringEnd(text, i, endOffset);
      continue;
    }
    if (ch === 123 /* { */ || ch === 91 /* [ */) {
      if (depth === 0 && itemStart < 0) itemStart = i;
      depth++;
      i++;
      continue;
    }
    if (ch === 125 /* } */ || ch === 93 /* ] */) {
      if (depth === 0 && ch === 93 /* ] */) {
        if (itemStart >= 0) {
          let end = i;
          while (end > itemStart && isWhitespace(text.charCodeAt(end - 1))) end--;
          ranges.push({ start: itemStart, end });
        }
        break;
      }
      if (depth > 0) depth--;
      if (depth === 0 && itemStart >= 0) {
        ranges.push({ start: itemStart, end: i + 1 });
        if (ranges.length >= maxItems) break;
        itemStart = -1;
      }
      i++;
      continue;
    }
    if (depth === 0 && ch === 44 /* , */) {
      if (itemStart >= 0) {
        let end = i;
        while (end > itemStart && isWhitespace(text.charCodeAt(end - 1))) end--;
        ranges.push({ start: itemStart, end });
        if (ranges.length >= maxItems) break;
        itemStart = -1;
      }
      i++;
      continue;
    }
    if (depth === 0 && !isWhitespace(ch) && itemStart < 0) {
      itemStart = i;
    }
    i++;
  }
  return ranges;
}

/** 查找裸 JSON 对象根 `{ ... }` 的字符区间（对象视图用） */
export function findBareObjectRange(text: string): CharSpan | null {
  const start = skipWs(text, 0, text.length);
  if (start >= text.length || text.charCodeAt(start) !== 123 /* { */) return null;
  const end = skipCompositeEnd(text, start, text.length);
  return { start, end };
}

/** 在对象区间 `{ ... }` 的第一层键中查找 `"field": <value>` 精确区间 */
function findObjectFieldSpan(
  text: string,
  objSpan: CharSpan,
  field: string,
): { full: CharSpan; value: CharSpan } | null {
  let i = skipWs(text, objSpan.start, objSpan.end);
  if (i >= objSpan.end || text.charCodeAt(i) !== 123 /* { */) return null;
  i++;

  while (i < objSpan.end) {
    i = skipWs(text, i, objSpan.end);
    if (i >= objSpan.end || text.charCodeAt(i) === 125 /* } */) break;
    if (text.charCodeAt(i) === 44 /* , */) {
      i++;
      continue;
    }
    if (text.charCodeAt(i) !== 34 /* " */) {
      // 非标准起始，向后跳到下一个逗号或结束
      if (text.charCodeAt(i) === 123 || text.charCodeAt(i) === 91) {
        i = skipCompositeEnd(text, i, objSpan.end);
      } else {
        i++;
      }
      continue;
    }

    const keyStart = i;
    const keyEnd = skipStringEnd(text, keyStart, objSpan.end);
    const keyName = text.slice(keyStart + 1, keyEnd - 1);

    const afterKey = skipWs(text, keyEnd, objSpan.end);
    if (afterKey >= objSpan.end || text.charCodeAt(afterKey) !== 58 /* : */) {
      i = afterKey;
      continue;
    }
    const valStart = skipWs(text, afterKey + 1, objSpan.end);
    let valEnd = valStart;
    if (valStart < objSpan.end) {
      const vch = text.charCodeAt(valStart);
      if (vch === 34 /* " */) {
        valEnd = skipStringEnd(text, valStart, objSpan.end);
      } else if (vch === 123 /* { */ || vch === 91 /* [ */) {
        valEnd = skipCompositeEnd(text, valStart, objSpan.end);
      } else {
        while (valEnd < objSpan.end) {
          const c = text.charCodeAt(valEnd);
          if (c === 44 /* , */ || c === 125 /* } */ || isWhitespace(c)) break;
          valEnd++;
        }
      }
    }

    if (keyName === field) {
      return {
        full: { start: keyStart, end: valEnd },
        value: { start: valStart, end: valEnd },
      };
    }
    i = valEnd;
  }

  return null;
}

/**
 * 定位指定条目（可选嵌套 `connections[connIndex]`）与字段 `field` 的精确字符区间。
 * 若字段缺失则回退至条目（或结点）区间。
 */
export function locateJsonField(
  text: string,
  itemRange: CharSpan | undefined,
  field?: string,
  connIndex?: number,
): CharSpan {
  if (!itemRange) {
    return { start: 0, end: Math.min(text.length, 1) };
  }
  if (typeof connIndex === 'number') {
    const connsField = findObjectFieldSpan(text, itemRange, 'connections');
    if (connsField && text.charCodeAt(connsField.value.start) === 91 /* [ */) {
      const connRanges = scanArrayElementRanges(text, connsField.value.start, connsField.value.end);
      const connRange = connRanges[connIndex];
      if (connRange) {
        return locateJsonField(text, connRange, field);
      }
    }
  }
  if (!field) return itemRange;
  const hit = findObjectFieldSpan(text, itemRange, field);
  return hit ? hit.full : itemRange;
}

/** 根据 JSON.parse 异常文案估算源码出错位置（兼容 V8 position 与 line/column 两种格式） */
export function estimateJsonSyntaxPosition(
  text: string,
  errorMessage: string,
  lineStarts: Int32Array,
): CharSpan {
  const len = text.length;
  if (len === 0) return { start: 0, end: 0 };

  let pos = -1;
  const posMatch = /position\s+(\d+)/i.exec(errorMessage);
  if (posMatch) {
    pos = Number(posMatch[1]);
  } else {
    const lcMatch = /line\s+(\d+)\s+column\s+(\d+)/i.exec(errorMessage);
    if (lcMatch) {
      const lineIdx = Math.max(0, Math.min(lineStarts.length - 1, Number(lcMatch[1]) - 1));
      const colOffset = Math.max(0, Number(lcMatch[2]) - 1);
      pos = lineStarts[lineIdx]! + colOffset;
    }
  }

  if (pos < 0 || !Number.isFinite(pos)) {
    const trimmedLen = text.trimEnd().length;
    pos = trimmedLen > 0 ? Math.max(0, trimmedLen - 1) : 0;
  }

  const start = Math.max(0, Math.min(pos, Math.max(0, len - 1)));
  const end = Math.min(len, Math.max(start + 1, Math.min(len, start + 12)));
  return { start, end };
}
