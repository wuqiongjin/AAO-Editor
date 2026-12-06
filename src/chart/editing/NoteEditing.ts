import type { ChartNote, ConnectionNote } from '../types';
import { effectiveSpanParams, mirrorSpanParam } from './SpanCurve';
import { stripDirectionalSourceDirection } from './ChartConverter';
import { trueBeat } from './ChartEndBounds';
import { visibleConnections } from './SlideSegments';


/**
 * 画布上当 hidden：**只看 `hidden` 标记**（issue 63）。
 * 首条 BPM 之前的负拍结点不再是"隐藏"——它们是正常数据，画布可见性由 `pos < 0`
 * （时间 < 0，判定线以下）兜底；这样段结构 / 拖拽 / 粘贴夹取不必再穿 `startBeat`。
 */
export function isCanvasHiddenConn(c: Pick<ConnectionNote, 'hidden'>): boolean {
  return !!c.hidden;
}

// 轨道总数（与 FinalVirtualCanvas 的 LANES 保持一致）
export const TOTAL_LANES = 7;

/**
 * 谱面音符数统计（issue 36）：与按键音事件（AudioTiming.buildKeyEvents）同一口径——
 * 滑条/长条按**非 hidden 结点数**计（两端点 + 非 hidden 中间结点，每个可击打结点各计 1）：
 * `A→B` = 2、`A→B→C` = 3、`A→H→C` = 2（H = hidden，不可击打）。
 * 其余**可击打**音符（单键 / 方向键）各计 1；
 * **BPM / System 不计入**（issue 84：它们不是音符，只是谱面标线/元信息）——
 * 与下方 `countNotesUpToPos` 同一枚举（读数按精确时间，issue 269）。
 */
/** 滑条/长条的**可击打结点**（hidden 结点不可击打，不计数）——两处计数共用同一判据（issue 84）。
 *  `subBeat` 一并带出：时间域计数要先折成精确拍再映射到布局坐标（issue 269）。 */
const hittableConnections = (n: ChartNote): { beat: number; subBeat?: number }[] => {
  if (n.type !== "Slide" && n.type !== "Long") return [];
  return n.connections.filter(c => !c.hidden);
};

/** 是否计入音符数（BPM/System 不是音符：只是谱面标线/元信息，issue 84） */
const isCountableNote = (n: ChartNote): boolean =>
  n.type !== "BPM" && n.type !== "System" && n.type !== "Opaque";

export const countChartNotes = (notes: readonly ChartNote[]): number => {
  let count = 0;
  for (const n of notes) {
    if (n.type === "Slide" || n.type === "Long") {
      count += hittableConnections(n).length;
    } else if (isCountableNote(n)) {
      count++;
    }
  }
  return count;
};

// 单键/方向键的"起始**精确拍**"（subBeat 已折算，issue 269）。
// 只服务单键/方向键 —— 滑条/长条在 issue 84 后改按**逐结点**判过线（不再用首结点代表整条）。
const noteStartBeat = (n: ChartNote, beatDisplay: number): number =>
  trueBeat((n as { beat: number }).beat, (n as { subBeat?: number }).subBeat, beatDisplay);

/** 布局坐标比较的容差（虚拟 px，issue 269）：秒 ↔ px 折算后，"恰好在线上的音符"仍要算已过线 */
const NOTE_PASSED_EPS_POS = 1e-6;

/**
 * 已到达/越过判定线的可打击音符数（issue 22 画布右下角实时统计 / 实时显示线右沟槽读数）。
 * **时间域口径（issue 269）**：可击打结点的**精确时间** ≤ 当前播放时间（含恰好在线上的音符）。
 * 实现比较**布局坐标 pos**（= 秒 × `virtualPxPerSecond`，与时间等价）：倒流区里 beat → 时间非单调，
 * 按拍阈值会把折返带里还没到的层提前计入、真正经过时又不动；按 pos 比较才等于「时间轴上已走过」。
 *
 * 枚举与 `countChartNotes` 同集（issue 84）：滑条/长条按**非 hidden 结点**逐点（`A→B` 全过线算 2），
 * 单键/方向键各 1；BPM/System/Opaque 无击打语义不计入。
 *
 * @param positionOfBeat 拍 → 布局坐标的映射，由调用方注入 `geometry.timeline.positionOfBeat`。
 *        不在函数内构造时间线：HUD 每 tick / hover 每帧都调用（O(n·log BPM段)，BPM 段为小常数，
 *        实际与旧 O(n) 相当）。
 */
export const countNotesUpToPos = (
  notes: readonly ChartNote[],
  playheadPos: number,
  beatDisplay: number,
  positionOfBeat: (preciseBeat: number) => number,
): number => {
  const limit = playheadPos + NOTE_PASSED_EPS_POS;
  let count = 0;
  for (const n of notes) {
    switch (n.type) {
      case "Single":
      case "LDirectional":
      case "RDirectional":
        if (positionOfBeat(noteStartBeat(n, beatDisplay)) <= limit) count++;
        break;
      case "Slide":
      case "Long":
        // issue 84：每个结点各自是一击，各自按自己的**精确时间**判"是否已过线"
        for (const c of hittableConnections(n)) {
          if (positionOfBeat(trueBeat(c.beat, c.subBeat, beatDisplay)) <= limit) count++;
        }
        break;
      case "BPM":
      case "System":
      case "Opaque":
        break;
    }
  }
  return count;
};

// 轨道镜像（唯一实现，调用点收敛于此——NoteEditing/SelectionEditing）
export const mirrorLane = (lane: number) => TOTAL_LANES - 1 - lane;

/**
 * combo 计数单位的**有序落点**（chart-preview 08 的「Combo 标记」用）：与 `countNotesUpToPos`
 * 同一枚举（单键/方向键各 1；滑条/长条按**每个非 hidden 结点**各 1；BPM/System/Opaque 不计），
 * 返回按拍升序的**精确拍**（含 subBeat 折算）。刻度是**拍域显示**，与读数的时域计数是两套域——
 * issue 269 只改读数，不动刻度落点。
 */
export const comboNodePreciseBeats = (
  notes: readonly ChartNote[],
  beatDisplay: number,
): number[] => {
  const out: number[] = [];
  for (const n of notes) {
    switch (n.type) {
      case "Single":
      case "LDirectional":
      case "RDirectional":
        out.push(noteStartBeat(n, beatDisplay));
        break;
      case "Slide":
      case "Long":
        for (const c of hittableConnections(n)) out.push(trueBeat(c.beat, c.subBeat, beatDisplay));
        break;
      default:
        break;
    }
  }
  return out.sort((a, b) => a - b);
};

// 对单个音符做左右镜像：lane 翻转 + 方向键 L↔R 翻转 + 滑条端点 lane 同步；BPM/System 不参与。
// issue 09 S3（ADR-0009 §4）：SP 解析段同步做缓动**型翻转**（In↔Out / In-Out↔Out-In，族不变）——
// 点集镜像后只有翻转的型才能重烘焙出同一形状（否则拖端点重投影会把形状"弹回"未镜像态）；
// issue 225（ADR-0009 2026-11-09 修订）：模板段记录 param.mirrored: !p.mirrored；缓动段参数保持不变；自由段无参数。
export const mirrorNote = (n: ChartNote): ChartNote => {
  switch (n.type) {
    case "Single":
      return { ...n, lane: mirrorLane(n.lane) };
    case "LDirectional":
    case "RDirectional": {
      // issue 266 / ADR-0014 §4：镜像直接编辑了方向 → 剥掉 source.direction（无未知扩展字段则整个 source 作废），
      // 否则旧源方向会反向覆盖新 type（画布 LDirectional、谱面代码却写 "Right"）。
      const { source, ...rest } = n;
      const nextSource = stripDirectionalSourceDirection(source);
      return {
        ...rest,
        lane: mirrorLane(n.lane),
        type: n.type === "LDirectional" ? "RDirectional" : "LDirectional",
        ...(nextSource ? { source: nextSource } : {}),
      };
    }
    case "Slide":
    case "Long": {
      const effective = effectiveSpanParams(n);
      const hasEffective = Object.keys(effective).length > 0;
      const bySpan = hasEffective
        ? Object.fromEntries(Object.entries(effective).map(([k, p]) => [k, mirrorSpanParam(p)]))
        : undefined;
      return {
        ...n,
        connections: n.connections.map(c => ({ ...c, lane: mirrorLane(c.lane) })),
        ...(bySpan ? { spanParams: { visibleCount: n.spanParams!.visibleCount, bySpan } } : {}),
      };
    }
    case "BPM":
    case "System":
    case "Opaque":
      return n;
  }
};

// 对选中的下标音符做镜像，未选中的保持不变
export const mirrorNotes = (notes: ChartNote[], selected: number[]): ChartNote[] =>
  notes.map((n, i) => (selected.includes(i) ? mirrorNote(n) : n));

/**
 * 剪贴板组的"左上角"(最小 beat/lane)，作为粘贴锚点（ADR-0008 §2.1）。
 * **BPM / System 不参与锚点计算**：它们没有 lane，参与 min 会污染组的左上角（把整组推远/推偏）；
 * 它们只随最终的 beat 位移平移（见 shiftNote）。
 */
const isLaned = (n: ChartNote) => n.type !== "BPM" && n.type !== "System" && n.type !== "Opaque";
/** 真实拍位（subBeat 单位 1/beatDisplay）：唯一实现在 `ChartEndBounds.trueBeat`（与 ChartGeometry.noteVirtualY 同口径） */
const noteMinBeat = (n: ChartNote, beatDisplay: number) => {
  if (n.type === "Slide" || n.type === "Long") {
    // issue 271：锚点与画布显示投影同口径 —— 首尾悬空 hidden 已被掐掉，不把组左缘拽到它上面
    return Math.min(...visibleConnections(n.connections).map(c => trueBeat(c.beat, c.subBeat, beatDisplay)));
  }
  return trueBeat(n.beat, (n as { subBeat?: number }).subBeat, beatDisplay);
};
const noteMinLane = (n: ChartNote) => {
  if (n.type !== "Slide" && n.type !== "Long") return (n as { lane: number }).lane;
  const vis = n.connections.filter(c => !isCanvasHiddenConn(c));
  return Math.min(...(vis.length > 0 ? vis : n.connections).map(c => c.lane));
};
const noteMaxLane = (n: ChartNote) => {
  if (n.type !== "Slide" && n.type !== "Long") return (n as { lane: number }).lane;
  const vis = n.connections.filter(c => !isCanvasHiddenConn(c));
  return Math.max(...(vis.length > 0 ? vis : n.connections).map(c => c.lane));
};

/**
 * 组的**真实最小拍位** = 粘贴锚点对齐的那条边（BPM/System/Opaque 不参与，见 `isLaned`）。
 * 导出给片段粘贴用（issue 186）：片段的速度语境要落在"片段起点对齐到落点"之后的位置上，
 * 得知道锚点会把组挪多少 —— 与 `shiftGroupToAnchor` 同一份口径，不另算一套。
 */
export const groupMinBeat = (clip: ChartNote[], beatDisplay: number) => {
  const laned = clip.filter(isLaned);
  return Math.min(...(laned.length > 0 ? laned : clip).map(n => noteMinBeat(n, beatDisplay)));
};

const groupMinLane = (clip: ChartNote[]) => {
  const laned = clip.filter(isLaned);
  return Math.min(...(laned.length > 0 ? laned : clip).map(noteMinLane));
};

const groupMaxLane = (clip: ChartNote[]) => {
  const laned = clip.filter(isLaned);
  return Math.max(...(laned.length > 0 ? laned : clip).map(noteMaxLane));
};

const shiftNote = (n: ChartNote, dBeat: number, dLane: number): ChartNote => {
  if (n.type === "BPM" || n.type === "System" || n.type === "Opaque") {
    return { ...n, beat: n.beat + dBeat };
  }
  if (n.type === "Slide" || n.type === "Long") {
    return {
      ...n,
      connections: n.connections.map(c => ({
        ...c,
        beat: c.beat + dBeat,
        lane: c.lane + dLane
      }))
    };
  }
  return { ...n, beat: n.beat + dBeat, lane: n.lane + dLane };
};

/**
 * 把剪贴板组粘贴到 (anchorBeat, anchorLane) 处，保持组内相对位移与整体宽度。
 * @param beatDisplay 子拍细分（subBeat 的单位分母）；用于把组的 min 拍位换算成真实拍位，
 *                    否则带 subBeat 的结点会让锚点被低估（内容溢出到光标左/上侧）。
 */
export const shiftGroupToAnchor = (
  clip: ChartNote[],
  anchorBeat: number,
  anchorLane: number,
  beatDisplay = 4,
): ChartNote[] => {
  if (clip.length === 0) return [];
  const deltaBeat = anchorBeat - groupMinBeat(clip, beatDisplay);
  // 以组"左上角"为锚点；若把组左缘对齐到光标 lane 会超出轨道，则整体平移至恰好能放下的位置，保持组宽度不变
  const minLane = groupMinLane(clip);
  const maxLane = groupMaxLane(clip);
  const rawDeltaLane = anchorLane - minLane;
  const deltaLane = Math.max(-minLane, Math.min(TOTAL_LANES - 1 - maxLane, rawDeltaLane));
  return clip.map(n => shiftNote(n, deltaBeat, deltaLane));
};
