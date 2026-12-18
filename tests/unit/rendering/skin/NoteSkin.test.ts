// issue 29 音符皮肤：注册表完整性 + 选择归一化 + 图标集解析 + 设置合并
import { describe, it, expect } from 'vitest';
import { hasAssetSnapshot } from '@/tests/support/assetSnapshot';
import {
  NOTE_SKIN_PACKS,
  NOTE_SKIN_DEFAULT_SELECTION,
  type NoteSkinPackDirectional,
  type NoteSkinPackNote,
} from '@/src/rendering/skin/gen/noteSkinRegistry.gen';
import {
  buildActiveNoteIcons,
  normalizeNoteSkinSelection,
  FLAT_LANE,
  NOTE_SKIN_ITEM_IDS,
  NOTE_SKIN_GEOMETRY,
} from '@/src/rendering/skin/noteSkin';
import { LANE_WIDTH } from '@/src/chart/geometry/ChartGeometry';
import { readPackSkinName } from '@/src/rendering/skin/skinDisplayName';
import type { SpriteIconConfig } from '@/src/ui/CanvasSpriteIcon';
import { defaultSettings, loadSettings, updateSettings } from '@/src/settings/AppSettings';

const notePacks = NOTE_SKIN_PACKS.filter((p): p is NoteSkinPackNote => p.kind === 'note');
const dirPacks = NOTE_SKIN_PACKS.filter((p): p is NoteSkinPackDirectional => p.kind === 'directional');
const skin00 = notePacks.find((p) => p.id === 'skin00')!;

// 守约套件：钉的是构建脚本产出的真实快照数据（包清单 / 精确坐标 / 墨迹覆盖）。
// 无快照环境（PR 门禁走最小合法桩，release-pipeline 10）跳过；push / tag_push 门禁有真快照，全量执行。
describe.skipIf(!hasAssetSnapshot)('音符皮肤注册表完整性（生成器产物守约）', () => {
  it('至少包含默认包 skin00 与 directionalflickskin00', () => {
    expect(notePacks.some((p) => p.id === 'skin00')).toBe(true);
    expect(dirPacks.some((p) => p.id === 'directionalflickskin00')).toBe(true);
  });

  it('坐标系约定：.sprites 的 Unity 底部原点 y 已翻转为顶部原点（回归钉子）', () => {
    // skin00 note_normal_3 原始 m_Rect={x:1550,y:0,h:120}，图集 1024 高
    // → 翻转后 y = 1024-0-120 = 904（与 issue 40/41 旧手量 tap (1553,912) 吻合）
    const tap3 = skin00.tap[3]!;
    expect(tap3).toEqual({ x: 1550, y: 904, w: 308, h: 120 });
    // directionalflickskin00 note_flick_l_3 原始 m_Rect={x:0,y:122,h:120} → 翻转后 782（=旧 leftFlick 手量值）
    const dir00 = dirPacks.find((p) => p.id === 'directionalflickskin00')!;
    expect(dir00.dirL[3]).toEqual({ x: 0, y: 782, w: 308, h: 120 });
  });

  for (const pack of notePacks) {
    it(`${pack.id}: 七轨道 tap/flick/skill/long 精灵齐全且矩形在图集内`, () => {
      for (const arr of [pack.tap, pack.flick, pack.skill, pack.long]) {
        expect(arr).toHaveLength(7);
        for (const r of arr) {
          expect(r).not.toBeNull();
          expect(r!.x).toBeGreaterThanOrEqual(0);
          expect(r!.y).toBeGreaterThanOrEqual(0);
          expect(r!.x + r!.w).toBeLessThanOrEqual(pack.atlasW);
          expect(r!.y + r!.h).toBeLessThanOrEqual(pack.atlasH);
        }
      }
      expect(pack.slideAmong).not.toBeNull();
      expect(pack.band).toContain(pack.id);
      expect(pack.bandW).toBeGreaterThan(0);
    });

    it(`${pack.id}: 墨迹实测覆盖组合所需精灵（note_flick_top 等）`, () => {
      expect(pack.ink['note_flick_top']).toBeDefined();
      expect(pack.ink['note_slide_among']).toBeDefined();
      expect(pack.ink['note_long_3']).toBeDefined();
    });

    it(`${pack.id}: 整包预设配对（若有）指向存在的方向包`, () => {
      if (pack.pairedDir !== null) {
        expect(dirPacks.some((d) => d.id === pack.pairedDir)).toBe(true);
      }
    });

    it(`${pack.id}: skinName（issue 49 契约）若快照带了该字段，形状为五服字符串 [jp,en,tw,cn,kr]`, () => {
      // 旧快照未带该字段 → 应用侧回落 label（灰度安全）；带了就必须是五服原样。
      const skinName = readPackSkinName(pack);
      if (skinName === undefined) return;
      expect(skinName).toHaveLength(5);
      for (const name of skinName) expect(typeof name).toBe('string');
    });
  }

  for (const pack of dirPacks) {
    it(`${pack.id}: 七轨道 dirL/dirR 精灵齐全且矩形在图集内；外侧箭头精灵在册`, () => {
      for (const arr of [pack.dirL, pack.dirR]) {
        expect(arr).toHaveLength(7);
        for (const r of arr) {
          expect(r).not.toBeNull();
          expect(r!.x + r!.w).toBeLessThanOrEqual(pack.atlasW);
          expect(r!.y + r!.h).toBeLessThanOrEqual(pack.atlasH);
        }
      }
      expect(pack.flickTopL).not.toBeNull();
      expect(pack.flickTopR).not.toBeNull();
      expect(pack.ink['note_flick_top_l']).toBeDefined();
      expect(pack.ink['note_flick_top_r']).toBeDefined();
    });
  }
});

describe('normalizeNoteSkinSelection（缺省/非法回退默认包）', () => {
  it('空输入 → 全默认', () => {
    expect(normalizeNoteSkinSelection(undefined)).toEqual(NOTE_SKIN_DEFAULT_SELECTION);
    expect(normalizeNoteSkinSelection({})).toEqual(NOTE_SKIN_DEFAULT_SELECTION);
  });

  it('非法包 id / 类别不符 → 该条目回退默认', () => {
    const sel = normalizeNoteSkinSelection({
      tap: 'skin00',
      flick: 'not-exist',            // 不存在的包
      skill: 'directionalflickskin00', // 类别不符（方向包不能当 skill）
      dirL: 'skin00',                // 类别不符（普通包不能当方向键）
      dirR: 'directionalflickskin00',
      slide: 'skin00',
      bogus: 'x',                    // 多余字段忽略
    });
    expect(sel.tap).toBe('skin00');
    expect(sel.flick).toBe(NOTE_SKIN_DEFAULT_SELECTION.flick);
    expect(sel.skill).toBe(NOTE_SKIN_DEFAULT_SELECTION.skill);
    expect(sel.dirL).toBe(NOTE_SKIN_DEFAULT_SELECTION.dirL);
    expect(sel.dirR).toBe('directionalflickskin00');
    expect(sel.slide).toBe('skin00');
    expect(Object.keys(sel).sort()).toEqual([...NOTE_SKIN_ITEM_IDS].sort());
  });
});

describe('buildActiveNoteIcons（扁平化 + 墨迹组合，2026-08-24 视觉修订）', () => {
  const icons = buildActiveNoteIcons(normalizeNoteSkinSelection(undefined));

  it('tapFor(lane) 全轨道扁平化：任意轨道都取中间轨（lane 3）精灵', () => {
    const flat = skin00.tap[3]!;
    for (const lane of [0, 1, 3, 6]) {
      const cfg = icons.tapFor(lane);
      expect(cfg.src).toBe(skin00.atlas);
      expect(cfg.x).toBe(flat.x);
      expect(cfg.y).toBe(flat.y);
      expect(cfg.w).toBe(flat.w);
      expect(cfg.h).toBe(flat.h);
    }
  });

  it('dirFor 返回方向包中间轨精灵（扁平化）', () => {
    const dirPack = dirPacks.find((p) => p.id === 'directionalflickskin00')!;
    const l = icons.dirFor('L', 2);
    const r = icons.dirFor('R', 2);
    expect(l.src).toBe(dirPack.atlas);
    expect(l.x).toBe(dirPack.dirL[3]!.x);
    expect(r.x).toBe(dirPack.dirR[3]!.x);
  });

  it('dirLaneFor 逐轨取图（票 25 #1）：仿真场用，图集 0..6 各轨一张；越界钳到边界轨', () => {
    const dirPack = dirPacks.find((p) => p.id === 'directionalflickskin00')!;
    for (const lane of [0, 3, 6]) {
      const cfg = icons.dirLaneFor('L', lane);
      expect(cfg.src).toBe(dirPack.atlas);
      expect(cfg.x).toBe(dirPack.dirL[lane]!.x);
      expect(cfg.y).toBe(dirPack.dirL[lane]!.y);
      expect(icons.dirLaneFor('R', lane).x).toBe(dirPack.dirR[lane]!.x);
    }
    // 七张互不相同（各自带该轨位的舞台倾角）
    const rects = [0, 1, 2, 3, 4, 5, 6].map((l) => `${icons.dirLaneFor('L', l).x},${icons.dirLaneFor('L', l).y}`);
    expect(new Set(rects).size).toBe(7);
    // 越界 / 小数轨位：就近取整后钳到 0..6（与 bundle 的 clamp(K+3, 0, 6) 同口径）
    expect(icons.dirLaneFor('L', -3).x).toBe(dirPack.dirL[0]!.x);
    expect(icons.dirLaneFor('L', 9).x).toBe(dirPack.dirL[6]!.x);
    expect(icons.dirLaneFor('L', 2.6).x).toBe(dirPack.dirL[3]!.x);
    // 编辑器那条扁平口径没被改（`dirFor` 恒回中间轨）
    expect(icons.dirFor('L', 0).x).toBe(dirPack.dirL[3]!.x);
  });

  it('slideEndpointFor 保持扁平（编辑器口径），*LaneFor 全部逐轨取图（票 104：仿真场对标游戏实机）', () => {
    const flat = skin00.long[FLAT_LANE]!;
    // 编辑器扁平口径不变：含小数 / 越界轨位一律恒回中间轨
    for (const lane of [0, 2, 3, 6, -1, 2.6, 9]) {
      const cfg = icons.slideEndpointFor(lane);
      expect(cfg.src).toBe(skin00.atlas);
      expect(cfg.x).toBe(flat.x);
      expect(cfg.y).toBe(flat.y);
    }

    // 仿真场逐轨口径：tap / tapVirtual / flick / skill / slideEndpoint 各自 0..6 七张互异 + 小数/越界钳位
    const cases = [
      ['tapLaneFor', (l: number) => icons.tapLaneFor(l), skin00.tap],
      ['tapVirtualLaneFor', (l: number) => icons.tapVirtualLaneFor(l), skin00.tapVirtual],
      ['flickLaneFor', (l: number) => icons.flickLaneFor(l), skin00.flick],
      ['skillLaneFor', (l: number) => icons.skillLaneFor(l), skin00.skill],
      ['slideEndpointLaneFor', (l: number) => icons.slideEndpointLaneFor(l), skin00.long],
    ] as const;
    for (const [, getter, arr] of cases) {
      for (const lane of [0, 2, 3, 6]) {
        const cfg = getter(lane);
        expect(cfg.src).toBe(skin00.atlas);
        expect(cfg.x).toBe(arr[lane]!.x);
        expect(cfg.y).toBe(arr[lane]!.y);
      }
      const rects = [0, 1, 2, 3, 4, 5, 6].map((l) => `${getter(l).x},${getter(l).y}`);
      expect(new Set(rects).size).toBe(7);
      // 小数就近取整 + 越界钳位 + 非有限值安全回落 FLAT_LANE
      expect(getter(2.4).x).toBe(arr[2]!.x);
      expect(getter(2.6).x).toBe(arr[3]!.x);
      expect(getter(-2).x).toBe(arr[0]!.x);
      expect(getter(9).x).toBe(arr[6]!.x);
      expect(getter(Number.NaN).x).toBe(arr[FLAT_LANE]!.x);
      expect(getter(Number.POSITIVE_INFINITY).x).toBe(arr[FLAT_LANE]!.x);
      expect(getter(Number.NEGATIVE_INFINITY).x).toBe(arr[FLAT_LANE]!.x);
    }
    expect(icons.dirLaneFor('L', Number.NaN).x).toBe(dirPacks.find((p) => p.id === 'directionalflickskin00')!.dirL[FLAT_LANE]!.x);
    // 编辑器普通扁平方法不受影响
    expect(icons.tapFor(0).x).toBe(skin00.tap[FLAT_LANE]!.x);
    expect(icons.tapVirtualFor(0).x).toBe(skin00.tapVirtual[FLAT_LANE]!.x);
    expect(icons.flickFor(0).x).toBe(skin00.flick[FLAT_LANE]!.x);
    expect(icons.skillFor(0).x).toBe(skin00.skill[FLAT_LANE]!.x);
  });

  // 钉的是构建期对真实图集实测的墨迹值（note_flick_l_3 left 42 / right 56），
  // 无快照环境（PR 门禁走最小合法桩，release-pipeline 10）跳过；push / tag_push 门禁有真快照，全量执行。
  it.skipIf(!hasAssetSnapshot)('dirInk：优先构建期实测墨迹（回退 overrides/缺省），附源宽', () => {
    const ink = icons.dirInk('L');
    expect(ink.w).toBeGreaterThan(0);
    expect(ink.inkLeft).toBeGreaterThanOrEqual(0);
    expect(ink.inkRight).toBeGreaterThanOrEqual(0);
    // skin00 directionalflickskin00 note_flick_l_3 实测：left 42 / right 56
    expect(ink.inkLeft).toBe(42);
    expect(ink.inkRight).toBe(56);
  });

  it('slideBand 指向所选包连接带整图', () => {
    expect(icons.slideBand.src).toBe(skin00.band);
    expect(icons.slideBand.w).toBe(skin00.bandW);
  });

  it('滑条端点基底 = note_long 长条端帽（用户定案问题2），非普通单键', () => {
    const ep = icons.slideEndpointFor(4);
    expect(ep.src).toBe(skin00.atlas);
    expect(ep.x).toBe(skin00.long[3]!.x);
    expect(ep.y).toBe(skin00.long[3]!.y);
    expect(ep.x).not.toBe(skin00.tap[3]!.x);
  });

  it('flickTopDecorator：墨迹精确组合——墨迹底部 ≈ 主体中心线上方 3px、墨迹宽 ≈ 主体 0.68', () => {
    const dec = icons.flickTopDecorator;
    expect(dec).not.toBeNull();
    expect(dec!.zIndex).toBe(10);
    expect(dec!.src).toBe(skin00.atlas);
    // 由注册表墨迹反推绘制几何
    const top = skin00.flickTop!;
    const ink = skin00.ink['note_flick_top']!;
    const inkW = top.w - ink.left - ink.right;
    const drawW = NOTE_SKIN_GEOMETRY.FLICK_TOP_INK_W_RATIO * NOTE_SKIN_GEOMETRY.MAIN_W * (top.w / inkW);
    const drawH = drawW * (top.h / top.w);
    expect(dec!.scaleX! * NOTE_SKIN_GEOMETRY.MAIN_W).toBeCloseTo(drawW, 5);
    expect(dec!.scaleY! * NOTE_SKIN_GEOMETRY.MAIN_H).toBeCloseTo(drawH, 5);
    const inkBottomY = dec!.offsetY! + drawH * (((top.h - ink.bottom) / top.h) - 0.5);
    expect(inkBottomY).toBeCloseTo(NOTE_SKIN_GEOMETRY.FLICK_TOP_INK_BOTTOM_Y, 5);
  });

  it('dirGroup：N 条覆盖轨道本体 + 最外侧箭头', () => {
    const g2 = icons.dirGroup('L', 2);
    expect(g2.bodies).toHaveLength(2);
    expect(g2.bodies[0].offsetVirtualX).toBeCloseTo(0, 8);
    expect(g2.bodies[1].offsetVirtualX).toBeCloseTo(-LANE_WIDTH, 8);
    expect(g2.chevron).not.toBeNull();
    expect(g2.chevron!.offsetVirtualX).toBeCloseTo(-LANE_WIDTH, 8);
    // 箭头在本体外侧（extraDesignX 为负）
    expect(g2.chevron!.extraDesignX).toBeLessThan(0);
    expect(g2.chevron!.drawW).toBeGreaterThan(0);
    expect(g2.chevron!.drawH).toBeGreaterThan(0);
    // len=1 时箭头仍在锚点轨外侧
    const g1 = icons.dirGroup('R', 1);
    expect(g1.bodies).toHaveLength(1);
    expect(g1.chevron!.offsetVirtualX).toBe(0);
    expect(g1.chevron!.extraDesignX).toBeGreaterThan(0);
    // ADR-0014：width 无上限，本体数 = ceil(width)
    expect(icons.dirGroup('L', 9).bodies).toHaveLength(9);
    expect(icons.dirGroup('R', 4.25).bodies).toHaveLength(5);
    expect(icons.dirGroup('R', 4.25).chevron!.offsetVirtualX).toBeCloseTo(3.25 * LANE_WIDTH, 8);
    expect(icons.dirGroup('R', 0.25).bodies).toHaveLength(1);
    expect(icons.dirGroup('L', 0).bodies).toHaveLength(0);
  });

  it('issue 29/222：方向键外侧箭头咬合量对齐（保持官方 3px 紧密咬合标准）', () => {
    // 维持 Bestdori 官方实机基准（3px 紧密咬合，箭头内凹自然包裹本体尖端，严禁脱节分离）
    expect(NOTE_SKIN_GEOMETRY.DIR_CHEVRON_INTO_BODY).toBe(3);
  });

  it('dirGroup：方向键装饰箭头与本体部分重叠（用户 2026-08-25 第 2/3 轮反馈，参照图2 穿越观感）', () => {
    // 不变式（dirGroup 注释）：箭头中线 = 本体远缘 - sign * DIR_CHEVRON_INTO_BODY
    //   化简：L 方向 (sign=-1) 箭头中线 = -DIR_BODY_HALF_W + INTO_BODY
    //        R 方向 (sign=+1) 箭头中线 = +DIR_BODY_HALF_W - INTO_BODY
    //   中线相对本体中线 = sign * (DIR_BODY_HALF_W - INTO_BODY)
    //   INTO_BODY =  0  : 中线在本体远缘
    //   INTO_BODY =  5  : 中线在本体远缘内 5px（外缘塞本体内 ~3px）
    //   INTO_BODY = 10  : 中线在本体远缘外 10px（外缘略外露 ~2px）—— 第 3 轮"一点点距离"
    //   INTO_BODY = 15  : 中线在本体远缘外 15px（外缘明显外露 ~7px）—— 第 2 轮图2 观感
    //   实际 extraDesignX = 中线 - (inkCenterXF - 0.5) * drawW（墨迹偏心修正）
    //   箭头外缘 = 中线 - inkHalfW（设计 px，相对本体中线）
    //   L 外缘在本体远缘外  =  (-DIR_BODY_HALF_W + INTO_BODY) - inkHalfW - (-DIR_BODY_HALF_W)
    //                       =  INTO_BODY - inkHalfW
    //   R 对称：外露 = INTO_BODY - inkHalfW
    //   通用：beyondBody = INTO_BODY - inkHalfW
    for (const type of ['L', 'R'] as const) {
      for (const len of [1, 2, 3] as const) {
        const g = icons.dirGroup(type, len);
        expect(g.chevron, `dirGroup(${type}, ${len}) 必须有 chevron`).not.toBeNull();
        const topRect = type === 'L'
          ? dirPacks.find((p) => p.id === 'directionalflickskin00')!.flickTopL!
          : dirPacks.find((p) => p.id === 'directionalflickskin00')!.flickTopR!;
        const ink = dirPacks.find((p) => p.id === 'directionalflickskin00')!.ink[
          type === 'L' ? 'note_flick_top_l' : 'note_flick_top_r'
        ]!;
        const inkW = topRect.w - ink.left - ink.right;
        const inkHalfW = (g.chevron!.drawW * inkW) / topRect.w / 2;
        // 几何算"外缘外露本体外多少"（设计 px，符号约定：L 用 extraDesignX - inkHalfW 偏左为更外）
        //   真实：extraDesignX = 中线 - bias = sign*(DIR_BODY_HALF_W - INTO_BODY) - (inkCenterXF - 0.5)*drawW
        //   不去手算偏心，改为：通过 beyondBody = bodyEdge - sign*extraDesignX - inkHalfW 反推
        const bodyEdge = NOTE_SKIN_GEOMETRY.DIR_BODY_HALF_W;
        const sign = type === 'L' ? -1 : 1;
        const beyondBody = bodyEdge - sign * g.chevron!.extraDesignX - inkHalfW;
        // 第 3 轮（INTO_BODY=10）：箭头外缘相对本体远缘外露约 (INTO_BODY - inkHalfW) px
        const expectedBeyond = NOTE_SKIN_GEOMETRY.DIR_CHEVRON_INTO_BODY - inkHalfW;
        // 容许 ±2.5px 容差（墨迹偏心 + drawW 推导浮点误差）
        expect(beyondBody, `dirGroup(${type}, ${len}) 外缘外露 ${beyondBody.toFixed(2)}px 应≈ ${expectedBeyond.toFixed(2)}px (±2.5)`)
          .toBeGreaterThan(expectedBeyond - 2.5);
        expect(beyondBody).toBeLessThan(expectedBeyond + 2.5);
        // 不变量：箭头**尖端**应始终在本体外（露本体外至少 inkHalfW * 0.4）
        //   防止"完全脱开成两个独立元素"（INTO_BODY 过大时）
        expect(beyondBody, `dirGroup(${type}, ${len}) 箭头完全脱开本体 ${beyondBody.toFixed(2)}px`)
          .toBeLessThan(inkHalfW * 2);
      }
    }
  });

  it('preloadSrcs 覆盖当前选择涉及的全部图片（issue 99 跨包不变量：全部产出精灵 src ⊆ 清单）', () => {
    // 六条目各指向不同包：默认组合全部同包时，缺预热恰好被掩盖（滑条端点曾因此切换后空白）
    const cross = buildActiveNoteIcons(normalizeNoteSkinSelection({
      tap: notePacks[0].id,
      flick: notePacks[1 % notePacks.length].id,
      skill: notePacks[2 % notePacks.length].id,
      slide: notePacks[3 % notePacks.length].id,
      dirL: dirPacks[0].id,
      dirR: dirPacks[1 % dirPacks.length].id,
    }));
    for (const set of [icons, cross]) {
      const preloaded = new Set(set.preloadSrcs());
      const refs: SpriteIconConfig[] = [
        set.slideBand,
        set.slideBandSp,
        set.dirFor('L', 3),
        set.dirFor('R', 3),
        ...(set.flickTopDecorator ? [set.flickTopDecorator] : []),
      ];
      for (const lane of [0, 3, 6]) {
        refs.push(
          set.tapFor(lane), set.tapVirtualFor(lane), set.flickFor(lane),
          set.skillFor(lane), set.slideEndpointFor(lane), set.slideAmongFor(lane),
        );
      }
      for (const type of ['L', 'R'] as const) {
        for (const len of [1, 2, 3]) {
          const g = set.dirGroup(type, len);
          refs.push(...g.bodies.map((b) => b.config));
          if (g.chevron) refs.push(g.chevron.config);
        }
      }
      for (const r of refs) expect(preloaded.has(r.src), `精灵未入预热清单: ${r.src}`).toBe(true);
      expect(new Set(set.preloadSrcs()).size).toBe(set.preloadSrcs().length);
    }
    // 现状钉子：默认组合的清单也含图集与连接带
    expect(icons.preloadSrcs()).toContain(skin00.atlas);
    expect(icons.preloadSrcs()).toContain(skin00.band);
  });

  it('SP 带（issue 09 S1 / ADR-0009 §5）：slideBandSp = longNoteLine2，与普通带并存且独立入预热清单', () => {
    // 全部音符皮肤包都带 longNoteLine2（注册表 bandSp 非 null）
    for (const pack of notePacks) {
      expect(pack.bandSp, `${pack.id} 缺 bandSp`).not.toBeNull();
    }
    expect(icons.slideBandSp.src).toContain('longNoteLine2.png');
    expect(icons.slideBand.src).toContain('longNoteLine.png');
    expect(icons.slideBandSp.src).not.toBe(icons.slideBand.src);
    expect(icons.preloadSrcs()).toContain(skin00.bandSp!);
    // 矩形沿用注册表整图尺寸
    expect(icons.slideBandSp.w).toBe(skin00.bandSpW);
    expect(icons.slideBandSp.h).toBe(skin00.bandSpH);
  });

  it('跨包组合：tap 用 A 包、slide 用 A 包、dirL/dirR 用方向包（条目独立）', () => {
    const mixed = buildActiveNoteIcons(normalizeNoteSkinSelection({
      tap: 'skin00', flick: 'skin00', skill: 'skin00',
      dirL: 'directionalflickskin00', dirR: 'directionalflickskin00', slide: 'skin00',
    }));
    expect(mixed.tapFor(3).src).toBe(skin00.atlas);
    expect(mixed.dirFor('L', 3).src).toContain('directionalflickskin00');
  });
});

describe('AppSettings.visual.noteSkin（additive 合并）', () => {
  it('默认设置含六条目默认包', () => {
    const s = defaultSettings();
    expect(s.visual.noteSkin).toEqual(NOTE_SKIN_DEFAULT_SELECTION);
  });

  it('loadSettings 保留已存的有效字符串、丢弃非字符串', () => {
    const stored = JSON.stringify({
      ...defaultSettings(),
      visual: { noteSkin: { tap: 'skin00', flick: 42, skill: null } },
    });
    const s = loadSettings({ getItem: () => stored } as Storage);
    expect(s.visual.noteSkin.tap).toBe('skin00');
    expect(s.visual.noteSkin.flick).toBeUndefined();
    expect(s.visual.noteSkin.skill).toBeUndefined();
  });

  it('updateSettings 字段级写回 visual', () => {
    const prev = defaultSettings();
    const next = updateSettings(prev, { visual: { noteSkin: { ...prev.visual.noteSkin, slide: 'skin00' } } });
    expect(next.visual.noteSkin.slide).toBe('skin00');
    expect(next.display).toEqual(prev.display);
  });
});