// 工作台播放期交互回归冒烟脚本（Playwright，需 dev server）：
//   - issue 258：工作台播放条倍速弹层（.pv-rate__panel）命中与切档不被画布遮挡
//   - issue 259：播放中滚轮/弹窗/快捷键切换节拍吸附及拖动显示设置滑杆/开关均真实改值，且无音符闪空（zeroBlitFrames === 0、几何项走直绘兜底）
//   - issue 260：播放中首次/重复点击「画布显示设置」与展开态切入「曲线」工具/形状模板页零 >50ms LongTask、零闪空且弹层命中正常
//   - issue 261：播种多张片段卡，播放中首次与重复展开/收起「片段库抽屉」零 >50ms LongTask、零闪空、复用保活 DOM 且轨道零拉伸
//
// 用法：
//   node scripts/verify/smoke-workspace-playback.mjs [--url=http://localhost:5173/]
// 退出码：0 = 全部断言通过；1 = 存在断言失败。
import { chromium } from 'playwright';

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
};
// 云环境（AGENTS.md）：CNB_VSCODE_PROXY_URI 形如 https://<id>-{{port}}.cnb.run ⇒ 换 5173；
// 本地 / 普通远程开发走 localhost。
const proxy = process.env.CNB_VSCODE_PROXY_URI;
const rawUrl = opt('url', process.env.URL ?? (proxy ? proxy.replace('{{port}}', '5173') : 'http://localhost:5173/'));
const parsedUrl = new URL(rawUrl);
parsedUrl.searchParams.set('perf', '1');
const url = parsedUrl.toString();

function assert(cond, msg) {
  if (!cond) throw new Error(`断言失败：${msg}`);
}

// 零外部语料依赖：合成一段包含单键、滑条的 160 BPM 密集谱面（持续 ~48s，覆盖全部播放期回归探针）
const notes = [{ type: 'BPM', beat: 0, bpm: 160 }];
for (let b = 0; b < 128; b += 0.5) {
  notes.push({ type: 'Single', beat: b, lane: Math.floor(b * 2) % 7 });
}
notes.push({
  type: 'Slide',
  connections: [
    { beat: 2, lane: 1 },
    { beat: 6, lane: 3, hidden: true },
    { beat: 10, lane: 5 },
  ],
});
const CHART = JSON.stringify(notes);
const LAUNCH_OPTIONS = process.platform === 'win32'
  ? { headless: true, args: ['--use-gl=angle', '--use-angle=d3d11'] }
  : { headless: true };

const browser = await chromium.launch(LAUNCH_OPTIONS);
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const pageErrors = [];
page.on('pageerror', (e) => {
  pageErrors.push(e.message);
  console.error('[pageerror]', e.message);
});

try {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  // issue 261：在工作台片段库首次读取前播种 12 张片段卡，并 reload 确保 usePatternLibrary 完整载入
  await page.evaluate(async () => {
    const patterns = Array.from({ length: 12 }, (_, idx) => ({
      id: `smoke-pat-${idx + 1}`,
      name: `冒烟片段 ${idx + 1}`,
      createdAt: 1700000000000 + idx * 1000,
      notes: [
        { type: 'Single', beat: 0, lane: idx % 7 },
        { type: 'Single', beat: 1, lane: (idx + 2) % 7 },
        {
          type: 'Slide',
          connections: [
            { beat: 1.5, lane: (idx + 1) % 7 },
            { beat: 3.5, lane: (idx + 4) % 7 },
          ],
        },
      ],
      bpmContext: { startBpm: 160, events: idx % 3 === 0 ? [{ deltaBeat: 2, bpm: 180 }] : [] },
    }));
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('aao.patterns', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('library')) db.createObjectStore('library');
      };
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('library', 'readwrite');
        tx.objectStore('library').put({ schemaVersion: 1, patterns }, 'library');
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1000);

  // 在线版首启说明弹窗（桌面版无）
  const notice = page.getByRole('button', { name: '我已知晓' });
  if (await notice.count()) await notice.first().click();

  // 1. 新建工程并导入合成谱面，进入工作台
  await page.getByRole('button', { name: '创建第一个工程' }).first().click();
  await page.getByLabel('工程名称').fill('工作台播放期交互冒烟');
  await page.locator('[role="dialog"] button', { hasText: '创建' }).last().click();
  await page.waitForTimeout(1000);

  await page.getByRole('button', { name: '新增谱面' }).first().click();
  await page.waitForSelector('[role="dialog"] textarea');
  await page.evaluate((text) => {
    const ta = document.querySelector('[role="dialog"] textarea');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, text);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }, CHART);
  await page.waitForTimeout(200);
  await page.locator('[role="dialog"] button', { hasText: '添加' }).last().click();
  await page.waitForTimeout(1200);

  await page.getByRole('button', { name: '打开' }).last().click();
  await page.waitForSelector('.ws-canvas-col > .play-bar--workspace', { timeout: 15000 });
  await page.waitForSelector('.ws-chart-area canvas', { timeout: 15000 });
  await page.waitForTimeout(600);

  // 2. 启动工作台播放，并开启基线对照 + 帧采样 + #260/#261 共用 LongTask / Click / 零闪空探针
  await page.evaluate(() => {
    const emptyBucket = () => ({ longTasks: [], clicks: [], tileCount: 0, zeroBlit: 0, dts: [], maxStretchPx: 0 });
    window.__probePhase = 'baseline';
    window.__probeBuckets = { baseline: emptyBucket(), 260: emptyBucket(), 261: emptyBucket() };
    window.__probeLongTaskObserver = new PerformanceObserver((list) => {
      const bucket = window.__probeBuckets[window.__probePhase];
      if (!bucket) return;
      for (const entry of list.getEntries()) {
        bucket.longTasks.push({
          name: entry.name,
          duration: Math.round(entry.duration * 10) / 10,
          startTime: Math.round(entry.startTime * 10) / 10,
        });
      }
    });
    window.__probeLongTaskObserver.observe({ type: 'longtask', buffered: false });
    try {
      window.__probeEventObserver = new PerformanceObserver((list) => {
        const bucket = window.__probeBuckets[window.__probePhase];
        if (!bucket) return;
        for (const entry of list.getEntries()) {
          if (entry.name === 'click') {
            bucket.clicks.push({
              startTime: Math.round(entry.startTime * 10) / 10,
              duration: Math.round(entry.duration * 10) / 10,
              processingMs: Math.round((entry.processingEnd - entry.processingStart) * 10) / 10,
            });
          }
        }
      });
      window.__probeEventObserver.observe({ type: 'event', durationThreshold: 16, buffered: false });
    } catch {
      // 忽略不支持 event timing 的环境
    }
  });

  const playBtn = page.locator('.play-bar--workspace .play-bar__play-btn');
  await playBtn.click();
  await page.waitForTimeout(600);
  await page.evaluate(() => { window.__probePhase = null; });

  // 3. issue 258：点击播放条「倍速」按钮，校验 .pv-rate__panel 命中不被画布遮挡并可切换档位
  const rateBtn = page.locator('.play-bar--workspace button[title="倍速"]');
  await rateBtn.waitFor({ state: 'visible' });
  await rateBtn.click();

  const ratePanel = page.locator('.play-bar--workspace .pv-rate__panel');
  await ratePanel.waitFor({ state: 'visible', timeout: 5000 });
  const panelBox = await ratePanel.boundingBox();
  assert(panelBox && panelBox.width > 0 && panelBox.height > 0, '.pv-rate__panel 盒模型可见且尺寸非零');

  const hitCheck = await page.evaluate(() => {
    const panel = document.querySelector('.play-bar--workspace .pv-rate__panel');
    if (!panel) return { ok: false, reason: 'missing panel' };
    const r = panel.getBoundingClientRect();
    const samples = [
      { label: 'top', x: r.left + r.width / 2, y: r.top + Math.min(16, r.height * 0.2) },
      { label: 'center', x: r.left + r.width / 2, y: r.top + r.height / 2 },
      { label: 'bottom', x: r.left + r.width / 2, y: r.bottom - Math.min(16, r.height * 0.2) },
    ];
    const results = samples.map((pt) => {
      const el = document.elementFromPoint(pt.x, pt.y);
      return {
        label: pt.label,
        inside: Boolean(el && panel.contains(el)),
        tag: el ? `${el.tagName}.${el.className}` : 'null',
      };
    });
    return {
      ok: results.every((x) => x.inside),
      results,
    };
  });
  console.log('[258 hitCheck]', JSON.stringify(hitCheck));
  assert(hitCheck.ok, `.pv-rate__panel 命中测试被遮挡: ${JSON.stringify(hitCheck.results)}`);

  await ratePanel.getByRole('menuitem', { name: '2×' }).click();
  await ratePanel.waitFor({ state: 'hidden', timeout: 3000 });
  const updatedRateText = (await rateBtn.textContent())?.trim();
  console.log('[258 rateText]', updatedRateText);
  assert(updatedRateText === '2×', `切换档位后倍速按钮应显示 2×，实际为 ${updatedRateText}`);

  // 4. issue 259：切回 1× 倍速继续播放，采样切换节拍吸附（滚轮/弹窗/快捷键）与显示设置滑杆/开关期间 zeroBlitFrames === 0
  await rateBtn.click();
  await ratePanel.getByRole('menuitem', { name: '1×' }).click();
  await ratePanel.waitFor({ state: 'hidden', timeout: 3000 });
  await page.waitForTimeout(200);

  await page.evaluate(() => {
    window.__probe259Frames = [];
    const p = window.__perf;
    if (!p) throw new Error('window.__perf 未启用（需 ?perf=1）');
    const origRecord = p.record.bind(p);
    p.record = (ms) => {
      origRecord(ms);
      if (window.__probe259Active) {
        window.__probe259Frames.push({ ms, info: { ...p.snapshot().info } });
      } else {
        const bucket = window.__probeBuckets?.[window.__probePhase];
        if (!bucket) return;
        const snap = p.snapshot();
        if (snap.info.layerMode === 'tiles') {
          bucket.tileCount += 1;
          if ((snap.info.blitted ?? 0) === 0 && (snap.info.deferred ?? 0) === 0) {
            bucket.zeroBlit += 1;
          }
        }
      }
    };
    window.__probe259Active = true;
  });

  const pill = page.locator('.bsc__pill');
  const pillBox = await pill.boundingBox();
  assert(pillBox, '.bsc__pill 盒模型可见');
  const beatText = () => pill.locator('.bsc__val').innerText();
  const beatBeforeWheel = await beatText();
  await page.mouse.move(pillBox.x + pillBox.width / 2, pillBox.y + pillBox.height / 2);
  for (const dy of [-120, -120, -120, 120, -120]) {
    await page.mouse.wheel(0, dy);
    await page.waitForTimeout(100);
  }
  const beatAfterWheel = await beatText();
  assert(beatAfterWheel !== beatBeforeWheel, `滚轮未改变节拍吸附：${beatBeforeWheel} → ${beatAfterWheel}`);

  await pill.click();
  await page.locator('.bsc__pop').waitFor({ state: 'visible', timeout: 3000 });
  await page.getByRole('button', { name: '1/6', exact: true }).click();
  const beatPicked6 = await beatText();
  assert(beatPicked6 === '1/6', `弹窗点选 1/6 未生效：${beatPicked6}`);
  await page.waitForTimeout(120);
  await pill.click();
  await page.getByRole('button', { name: '1/16', exact: true }).click();
  const beatPicked16 = await beatText();
  assert(beatPicked16 === '1/16', `弹窗点选 1/16 未生效：${beatPicked16}`);
  await page.waitForTimeout(120);

  for (const [key, expected] of [['6', '1/6'], ['9', '1/12'], ['0', '1/16'], ['4', '1/4']]) {
    await page.keyboard.press(key);
    await page.waitForTimeout(100);
    const actual = await beatText();
    assert(actual === expected, `快捷键 ${key} 应切到 ${expected}，实际 ${actual}`);
  }
  await page.waitForTimeout(200);

  const dispBtn = page.locator('.wdp button').first();
  await page.evaluate(() => { window.__probePhase = '260'; });
  await dispBtn.click();
  await page.locator('.wdp__panel').waitFor({ state: 'visible', timeout: 3000 });
  await page.waitForTimeout(120);
  await page.evaluate(() => { window.__probePhase = null; });

  const dragRange = async (labelRegex, val) => {
    const inp = page.getByRole('slider', { name: labelRegex }).first();
    const box = await inp.boundingBox();
    assert(box, `缺少滑杆 ${labelRegex}`);
    const before = Number(await inp.inputValue());
    const min = Number((await inp.getAttribute('min')) ?? 0);
    const max = Number((await inp.getAttribute('max')) ?? 100);
    const ratio = (val - min) / (max - min);
    const x = box.x + Math.max(2, Math.min(box.width - 2, box.width * ratio));
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(x, y, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(50);
    const after = Number(await inp.inputValue());
    assert(after !== before, `滑杆 ${labelRegex} 拖拽未改值：${before} → ${after}`);
  };

  await dragRange(/节奏图示大小|Note size/i, 150);
  await page.waitForTimeout(150);
  await dragRange(/节奏图示大小|Note size/i, 100);
  await page.waitForTimeout(150);

  const colorAssist = page.getByRole('switch', { name: /色觉辅助|Color assist/i }).first();
  const colorBefore = await colorAssist.isChecked();
  await colorAssist.click();
  await page.waitForTimeout(150);
  assert((await colorAssist.isChecked()) !== colorBefore, '色觉辅助开关点击后状态未变化');
  await colorAssist.click();
  await page.waitForTimeout(150);
  assert((await colorAssist.isChecked()) === colorBefore, '色觉辅助开关未恢复原状态');

  await dragRange(/纵向比例|Vertical scale/i, 150);
  await page.waitForTimeout(180);
  await dragRange(/纵向比例|Vertical scale/i, 100);
  await page.waitForTimeout(500);

  const probe259 = await page.evaluate(() => {
    window.__probe259Active = false;
    const frames = window.__probe259Frames ?? [];
    const tileFrames = frames.filter((f) => f.info.layerMode === 'tiles');
    const zeroBlitFrames = tileFrames.filter((f) => (f.info.blitted ?? 0) === 0 && (f.info.deferred ?? 0) === 0);
    const deferredUsed = tileFrames.filter((f) => (f.info.deferred ?? 0) > 0).length;
    return { totalFrames: frames.length, tileFrames: tileFrames.length, zeroBlitFrames: zeroBlitFrames.length, deferredUsed };
  });
  console.log('[259 zeroBlitProbe]', JSON.stringify(probe259));
  assert(probe259.tileFrames > 0, '259 采样窗口应记录到 tiles 帧');
  assert(probe259.zeroBlitFrames === 0, `259 播放期切换采样窗口出现 ${probe259.zeroBlitFrames} 个零像素空白帧`);
  assert(probe259.deferredUsed > 0, `纵向比例变更未触发直绘兜底：${JSON.stringify(probe259)}`);

  // 5. issue 260：关闭并重复点击「画布显示设置」、首次展开「曲线」胶囊与切换「形状模板」页、展开态重入曲线工具
  const domIdentity = await page.evaluate(() => {
    window.__prewarmedWdp = document.querySelector('.wdp__panel');
    window.__prewarmedCoc = document.querySelector('.coc');
    window.__probePhase = '260';
    return {
      hasWdp: Boolean(window.__prewarmedWdp),
      hasCoc: Boolean(window.__prewarmedCoc),
      cocHidden: window.__prewarmedCoc?.hasAttribute('hidden') ?? false,
      noScrim: document.querySelector('.wdp-scrim') === null,
    };
  });
  assert(domIdentity.hasWdp && domIdentity.hasCoc && domIdentity.cocHidden && domIdentity.noScrim,
    `260 预热保活前置态异常: ${JSON.stringify(domIdentity)}`);
  await page.keyboard.press('Escape');
  await page.locator('.wdp__panel').waitFor({ state: 'hidden', timeout: 3000 });
  await page.waitForTimeout(150);

  // 重复点击显示设置并验证弹层命中不被遮挡
  await dispBtn.click();
  await page.locator('.wdp__panel').waitFor({ state: 'visible', timeout: 3000 });
  const wdpHit = await page.evaluate(() => {
    const panel = document.querySelector('.wdp__panel');
    if (!panel) return { ok: false };
    const r = panel.getBoundingClientRect();
    const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { ok: Boolean(el && panel.contains(el)) };
  });
  assert(wdpHit.ok, '.wdp__panel 中心点 elementFromPoint 应命中面板内部');
  await page.keyboard.press('Escape');
  await page.locator('.wdp__panel').waitFor({ state: 'hidden', timeout: 3000 });
  await page.waitForTimeout(150);

  // 首次进入曲线工具 → 展开胶囊 → 切到「形状模板」页 → 切走再以展开态重入
  const curveToolBtn = page.locator('.wtr button[aria-label="曲线"]');
  const pointerToolBtn = page.locator('.wtr button[aria-label="指针"]');
  await curveToolBtn.click();
  const curvePill = page.locator('.coc .ccap__pill');
  await curvePill.waitFor({ state: 'visible', timeout: 3000 });
  await page.waitForTimeout(150);

  await curvePill.click();
  const curveBody = page.locator('.coc__body');
  await curveBody.waitFor({ state: 'visible', timeout: 3000 });
  await page.waitForTimeout(150);

  await curveBody.getByRole('tab', { name: '形状模板' }).click();
  await curveBody.getByRole('button', { name: '↰ 左偏' }).waitFor({ state: 'visible', timeout: 3000 });
  await page.waitForTimeout(150);

  // 切走工具再切回（展开态重入 ×2）
  await pointerToolBtn.click();
  await page.locator('.coc').waitFor({ state: 'hidden', timeout: 3000 });
  await page.waitForTimeout(150);
  await curveToolBtn.click();
  await curveBody.waitFor({ state: 'visible', timeout: 3000 });
  await page.waitForTimeout(150);
  await pointerToolBtn.click();
  await page.locator('.coc').waitFor({ state: 'hidden', timeout: 3000 });
  await page.waitForTimeout(150);
  await curveToolBtn.click();
  await curveBody.waitFor({ state: 'visible', timeout: 3000 });
  await page.waitForTimeout(150);

  // 切回指针关闭浮层后，采集稳态播放帧与全程 zeroBlitFrames / LongTask(>50ms)
  await pointerToolBtn.click();
  await page.locator('.coc').waitFor({ state: 'hidden', timeout: 3000 });
  await page.waitForTimeout(400);

  const summarizeBucket = (phase) => page.evaluate((key) => {
    const bucket = window.__probeBuckets[key];
    const longTasks = bucket.longTasks.filter((t) => t.duration > 50);
    const clickEvents = bucket.clicks;
    const maxClickProcessingMs = clickEvents.reduce((m, e) => Math.max(m, e.processingMs), 0);
    const clickLongTasks = longTasks.filter((lt) =>
      clickEvents.some((ev) => lt.startTime <= ev.startTime + ev.duration + 16 && lt.startTime + lt.duration >= ev.startTime - 16),
    );
    return {
      tileFrames: bucket.tileCount,
      zeroBlitFrames: bucket.zeroBlit,
      longTasks,
      clickLongTasks,
      maxClickProcessingMs,
      maxDt: Math.round(bucket.dts.reduce((m, d) => Math.max(m, d), 0) * 10) / 10,
      maxStretchPx: bucket.maxStretchPx,
    };
  }, phase);

  const probe260Extra = await page.evaluate(() => {
    window.__probePhase = null;
    const baselineLongTasks = (window.__probeBuckets.baseline.longTasks ?? []).filter((t) => t.duration > 50);
    return {
      sameWdpDom: document.querySelector('.wdp__panel') === window.__prewarmedWdp,
      sameCocDom: document.querySelector('.coc') === window.__prewarmedCoc,
      noScrim: document.querySelector('.wdp-scrim') === null,
      baselineMaxMs: baselineLongTasks.reduce((m, t) => Math.max(m, t.duration), 0),
    };
  });
  const probe260 = { ...(await summarizeBucket('260')), ...probe260Extra };
  console.log('[260 playbackProbe]', JSON.stringify(probe260));
  assert(probe260.sameWdpDom && probe260.sameCocDom && probe260.noScrim, `260 保活 DOM 复用或零遮罩断言失败: ${JSON.stringify(probe260)}`);
  assert(probe260.tileFrames > 0, '260 采样窗口应记录到 tiles 帧');
  assert(probe260.zeroBlitFrames === 0, `260 采样窗口出现 ${probe260.zeroBlitFrames} 个零像素空白帧`);
  assert(probe260.maxClickProcessingMs <= 50, `260 点击主线程处理超过 50ms: ${JSON.stringify(probe260)}`);
  assert(probe260.clickLongTasks.length === 0, `260 交互点击窗口出现 >50ms LongTask: ${JSON.stringify(probe260.clickLongTasks)}`);

  // 6. issue 261：播放中首次与重复展开/收起「片段库抽屉」，校验保活 DOM 复用、缩略图上屏、零闪空、零 LongTask 与逐帧轨道零拉伸
  const pldPre = await page.evaluate(() => {
    const pld = document.querySelector('.pld');
    const area = document.querySelector('.ws-chart-area');
    window.__prewarmedPld = pld;
    window.__probePhase = '261';
    const bucket = window.__probeBuckets['261'];
    let lastTs = performance.now();
    const rafStep = (now) => {
      if (window.__probePhase !== '261') return;
      bucket.dts.push(now - lastTs);
      lastTs = now;
      requestAnimationFrame(rafStep);
    };
    requestAnimationFrame(rafStep);
    // 在 useSurfaceSize 之后注册 ResizeObserver：校验同一帧 paint 前 canvas CSS 宽已与容器同步，无外弹/回弹
    if (area) {
      const ro = new ResizeObserver(() => {
        if (window.__probePhase !== '261') return;
        const curCanvas = area.querySelector('canvas');
        if (!curCanvas) return;
        const stretch = Math.abs(curCanvas.getBoundingClientRect().width - area.getBoundingClientRect().width);
        bucket.maxStretchPx = Math.max(bucket.maxStretchPx, Math.round(stretch * 10) / 10);
      });
      ro.observe(area);
      window.__probe261Ro = ro;
    }
    return {
      hasPld: Boolean(pld),
      pldHidden: pld?.hasAttribute('hidden') ?? false,
      noPldMenu: document.querySelector('.pld-menu') === null,
      areaW: area ? Math.round(area.getBoundingClientRect().width) : 0,
    };
  });
  assert(pldPre.hasPld && pldPre.pldHidden && pldPre.noPldMenu, `261 预热保活前置态异常: ${JSON.stringify(pldPre)}`);

  const drawerToggleBtn = page.locator('.ws-topbar button[aria-label="片段库"]');
  await drawerToggleBtn.click();
  await page.locator('.pld').waitFor({ state: 'visible', timeout: 3000 });
  await page.waitForTimeout(350);

  const afterFirstOpen = await page.evaluate(() => {
    const area = document.querySelector('.ws-chart-area');
    const canvas = document.querySelector('.ws-chart-area canvas');
    const thumbs = Array.from(document.querySelectorAll('.pld-card__thumb-canvas'));
    const paintedThumbs = thumbs.filter((c) => c.width > 0 && c.height > 0).length;
    return {
      areaW: area ? Math.round(area.getBoundingClientRect().width) : 0,
      canvasCssW: canvas ? Math.round(canvas.getBoundingClientRect().width) : 0,
      cardCount: document.querySelectorAll('.pld-card').length,
      paintedThumbs,
    };
  });
  assert(afterFirstOpen.cardCount >= 12, `261 片段卡数量不足: ${JSON.stringify(afterFirstOpen)}`);
  assert(afterFirstOpen.paintedThumbs > 0, `261 缩略图未绘制: ${JSON.stringify(afterFirstOpen)}`);
  assert(afterFirstOpen.areaW < pldPre.areaW, `261 展开抽屉后画布容器应让出宽度: ${JSON.stringify({ before: pldPre.areaW, after: afterFirstOpen.areaW })}`);
  assert(afterFirstOpen.canvasCssW <= afterFirstOpen.areaW + 1, `261 展开后画布超出容器发生拉伸: ${JSON.stringify(afterFirstOpen)}`);

  // 收起再二次展开/收起
  await drawerToggleBtn.click();
  await page.locator('.pld').waitFor({ state: 'hidden', timeout: 3000 });
  await page.waitForTimeout(250);
  await drawerToggleBtn.click();
  await page.locator('.pld').waitFor({ state: 'visible', timeout: 3000 });
  await page.waitForTimeout(250);
  await drawerToggleBtn.click();
  await page.locator('.pld').waitFor({ state: 'hidden', timeout: 3000 });
  await page.waitForTimeout(300);

  const probe261Extra = await page.evaluate(() => {
    window.__probePhase = null;
    window.__probe261Ro?.disconnect();
    window.__probeLongTaskObserver?.disconnect();
    window.__probeEventObserver?.disconnect();
    const area = document.querySelector('.ws-chart-area');
    return {
      samePldDom: document.querySelector('.pld') === window.__prewarmedPld,
      areaWRestored: area ? Math.round(area.getBoundingClientRect().width) : 0,
    };
  });
  const probe261 = { ...(await summarizeBucket('261')), ...probe261Extra };
  console.log('[261 playbackProbe]', JSON.stringify({ pldPre, afterFirstOpen, probe261 }));
  assert(probe261.samePldDom, `261 片段库抽屉未复用保活 DOM: ${JSON.stringify(probe261)}`);
  assert(Math.abs(probe261.areaWRestored - pldPre.areaW) <= 1, `261 收起后画布列未恢复原宽: ${JSON.stringify({ before: pldPre.areaW, restored: probe261.areaWRestored })}`);
  assert(probe261.maxStretchPx <= 1, `261 抽屉开合过渡帧出现画布拉伸回弹: maxStretchPx=${probe261.maxStretchPx}`);
  assert(probe261.tileFrames > 0, '261 采样窗口应记录到 tiles 帧');
  assert(probe261.zeroBlitFrames === 0, `261 采样窗口出现 ${probe261.zeroBlitFrames} 个零像素空白帧`);
  assert(probe261.maxClickProcessingMs <= 50, `261 点击主线程处理超过 50ms: ${JSON.stringify(probe261)}`);
  assert(probe261.clickLongTasks.length === 0, `261 展开/收起点击窗口出现 >50ms LongTask: ${JSON.stringify(probe261.clickLongTasks)}`);

  // 停止播放收尾
  await playBtn.click();
  assert(pageErrors.length === 0, `运行期间出现未捕获页面错误: ${pageErrors.join('; ')}`);
  console.log('✓ warm playback smoke passed');
} finally {
  await browser.close();
}

// 7. issue 265：全新冷启动浏览器上下文（DPR 1.25、1400+ 音符含 SP 滑条、12 张片段卡）直入工作台即刻开播 + CDP Trace
async function runColdStart265Probe() {
  const coldBrowser = await chromium.launch(LAUNCH_OPTIONS);
  const coldContext = await coldBrowser.newContext({
    viewport: { width: 1920, height: 1040 },
    deviceScaleFactor: 1.25,
  });
  const coldPage = await coldContext.newPage();
  const coldErrors = [];
  coldPage.on('pageerror', (e) => {
    coldErrors.push(e.message);
    console.error('[265 cold pageerror]', e.message);
  });

  // 合成 1400+ 音符（含 SP 滑条）高密谱面
  const denseNotes = [{ type: 'BPM', beat: 0, bpm: 160 }];
  for (let i = 0; i < 1400; i += 1) {
    denseNotes.push({ type: 'Single', beat: i * 0.25, lane: i % 7 });
  }
  denseNotes.push({
    type: 'Slide',
    connections: [
      { beat: 4, lane: 1 },
      { beat: 12, lane: 3, hidden: true },
      { beat: 20, lane: 5 },
    ],
  });
  const denseChartJson = JSON.stringify(denseNotes);

  try {
    await coldPage.goto(url, { waitUntil: 'domcontentloaded' });
    await coldPage.waitForTimeout(800);
    const notice = coldPage.getByRole('button', { name: '我已知晓' });
    if (await notice.count()) await notice.first().click();

    // 播种 12 张片段卡并创建高密工程
    await coldPage.evaluate(async () => {
      const patterns = Array.from({ length: 12 }, (_, idx) => ({
        id: `cold-pat-${idx + 1}`,
        name: `冷启片段 ${idx + 1}`,
        createdAt: 1700000000000 + idx * 1000,
        notes: [
          { type: 'Single', beat: 0, lane: idx % 7 },
          { type: 'Single', beat: 1, lane: (idx + 2) % 7 },
          {
            type: 'Slide',
            connections: [
              { beat: 1.5, lane: (idx + 1) % 7 },
              { beat: 3.5, lane: (idx + 4) % 7 },
            ],
          },
        ],
        bpmContext: { startBpm: 160, events: idx % 3 === 0 ? [{ deltaBeat: 2, bpm: 180 }] : [] },
      }));
      await new Promise((resolve, reject) => {
        const req = indexedDB.open('aao.patterns', 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('library')) db.createObjectStore('library');
        };
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('library', 'readwrite');
          tx.objectStore('library').put({ schemaVersion: 1, patterns }, 'library');
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      });
    });

    await coldPage.getByRole('button', { name: '创建第一个工程' }).first().click();
    await coldPage.getByLabel('工程名称').fill('265冷启动高密探针');
    await coldPage.locator('[role="dialog"] button', { hasText: '创建' }).last().click();
    await coldPage.waitForTimeout(800);
    await coldPage.getByRole('button', { name: '新增谱面' }).first().click();
    await coldPage.waitForSelector('[role="dialog"] textarea');
    await coldPage.evaluate((text) => {
      const ta = document.querySelector('[role="dialog"] textarea');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, text);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }, denseChartJson);
    await coldPage.waitForTimeout(200);
    await coldPage.locator('[role="dialog"] button', { hasText: '添加' }).last().click();
    await coldPage.getByRole('button', { name: '打开' }).last().waitFor({ state: 'visible', timeout: 10000 });
    await coldPage.waitForTimeout(500);

    // 重新加载到冷启动工程页后，1 秒内快速点击刚导入的高密谱面卡（.pb-chart-btn.last）直入工作台（复现快速进工作台竞态路径）
    await coldPage.reload({ waitUntil: 'domcontentloaded' });
    await coldPage.locator('.pb-chart-btn').last().waitFor({ state: 'visible', timeout: 15000 });
    await coldPage.locator('.pb-chart-btn').last().click();
    await coldPage.waitForSelector('.ws-loading-host[aria-busy="false"]', { timeout: 15000 });
    await coldPage.waitForSelector('.ws-chart-area canvas', { timeout: 15000 });
    // 等待 Stage B 分帧光栅预热队列排空（~9 帧 ≈ 150ms）
    await coldPage.waitForTimeout(350);

    // 开启 CDP Trace 与性能采样探针
    const cdp = await coldContext.newCDPSession(coldPage);
    const traceEvents = [];
    cdp.on('Tracing.dataCollected', (ev) => {
      if (Array.isArray(ev.value)) traceEvents.push(...ev.value);
    });
    await cdp.send('Tracing.start', {
      categories: 'devtools.timeline,gpu,cc,blink',
    });

    await coldPage.evaluate(() => {
      window.__cold265 = { longTasks: [], clicks: [], dts: [], tileCount: 0, zeroBlit: 0, active: true };
      const p = window.__perf;
      if (p) {
        const origRecord = p.record.bind(p);
        p.record = (ms) => {
          origRecord(ms);
          if (!window.__cold265.active) return;
          const snap = p.snapshot();
          if (snap.info.layerMode === 'tiles') {
            window.__cold265.tileCount += 1;
            if ((snap.info.blitted ?? 0) === 0 && (snap.info.deferred ?? 0) === 0) {
              window.__cold265.zeroBlit += 1;
            }
          }
        };
      }
      window.__cold265Lto = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.duration > 50) {
            window.__cold265.longTasks.push({ name: entry.name, duration: Math.round(entry.duration * 10) / 10 });
          }
        }
      });
      window.__cold265Lto.observe({ type: 'longtask', buffered: false });
      try {
        window.__cold265Evt = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.name === 'click') {
              window.__cold265.clicks.push({
                duration: Math.round(entry.duration * 10) / 10,
                processingMs: Math.round((entry.processingEnd - entry.processingStart) * 10) / 10,
              });
            }
          }
        });
        window.__cold265Evt.observe({ type: 'event', durationThreshold: 16, buffered: false });
      } catch { /* ignore */ }
      let lastTs = performance.now();
      const step = (now) => {
        if (!window.__cold265.active) return;
        window.__cold265.dts.push(now - lastTs);
        lastTs = now;
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });

    const playBtn = coldPage.locator('.play-bar--workspace .play-bar__play-btn');
    await playBtn.click();
    await coldPage.waitForTimeout(250);

    // 依次首次展开工作台全部高频浮层与弹窗（不靠前置测试暖机）
    await coldPage.locator('.wdp button').first().click();
    await coldPage.locator('.wdp__panel').waitFor({ state: 'visible', timeout: 3000 });
    await coldPage.keyboard.press('Escape');
    await coldPage.waitForTimeout(120);

    await coldPage.locator('.bsc__pill').click();
    await coldPage.locator('.bsc__pop').waitFor({ state: 'visible', timeout: 3000 });
    await coldPage.keyboard.press('Escape');
    await coldPage.waitForTimeout(120);

    await coldPage.locator('.chart-switcher__current').click();
    await coldPage.locator('.chart-switcher__panel').waitFor({ state: 'visible', timeout: 3000 });
    await coldPage.keyboard.press('Escape');
    await coldPage.waitForTimeout(120);

    await coldPage.locator('.play-bar--workspace button[title="倍速"]').click();
    await coldPage.locator('.play-bar--workspace .pv-rate__panel').waitFor({ state: 'visible', timeout: 3000 });
    await coldPage.keyboard.press('Escape');
    await coldPage.waitForTimeout(120);

    await coldPage.locator('.wtr button[aria-label="曲线"]').click();
    await coldPage.locator('.coc .ccap__pill').click();
    await coldPage.locator('.coc__body').getByRole('tab', { name: '形状模板' }).click();
    await coldPage.locator('.coc__mode-seg').getByRole('button', { name: '自由' }).click();
    await coldPage.locator('.coc__body input[type="range"]').first().waitFor({ state: 'visible', timeout: 3000 });
    await coldPage.locator('.wtr button[aria-label="指针"]').click();
    await coldPage.waitForTimeout(120);

    await coldPage.locator('.ws-topbar button[aria-label="片段库"]').click();
    await coldPage.locator('.pld').waitFor({ state: 'visible', timeout: 3000 });
    await coldPage.waitForTimeout(200);
    await coldPage.locator('.pld-card__hit').first().click();
    await coldPage.locator('.ppp .ccap__pill').click();
    await coldPage.locator('.ppp__body').waitFor({ state: 'visible', timeout: 3000 });
    await coldPage.keyboard.press('Escape');
    await coldPage.locator('.wtr button[aria-label="指针"]').click();
    await coldPage.locator('.ws-topbar button[aria-label="片段库"]').click();
    await coldPage.waitForTimeout(120);

    // 首次打开谱面代码弹窗，且断言弹窗打开期间播放时钟持续推进（不自动暂停）
    const timeEl = coldPage.locator('.play-bar--workspace .play-bar__time');
    await coldPage.locator('.ws-topbar button[aria-label="谱面代码"]').click();
    await coldPage.locator('[role="dialog"] textarea.chart-code-modal__editor').waitFor({ state: 'visible', timeout: 3000 });
    const timeAtOpen = (await timeEl.textContent())?.trim();
    await coldPage.waitForTimeout(450);
    const timeDuringModal = (await timeEl.textContent())?.trim();
    assert(timeAtOpen !== timeDuringModal, `弹窗打开期间播放应保持推进：${timeAtOpen} -> ${timeDuringModal}`);
    await coldPage.keyboard.press('Escape');
    await coldPage.waitForTimeout(150);

    const coldSummary = await coldPage.evaluate(() => {
      window.__cold265.active = false;
      window.__cold265Lto?.disconnect();
      window.__cold265Evt?.disconnect();
      const dts = window.__cold265.dts;
      const clicks = window.__cold265.clicks;
      return {
        longTasks: window.__cold265.longTasks,
        tileCount: window.__cold265.tileCount,
        zeroBlitFrames: window.__cold265.zeroBlit,
        maxDt: Math.round(dts.reduce((m, d) => Math.max(m, d), 0) * 10) / 10,
        maxClickProcessingMs: clicks.reduce((m, c) => Math.max(m, c.processingMs), 0),
        maxEventDurationMs: clicks.reduce((m, c) => Math.max(m, c.duration), 0),
      };
    });

    await new Promise((resolve) => {
      cdp.once('Tracing.tracingComplete', resolve);
      void cdp.send('Tracing.end');
    });
    const gpuFlushEvents = traceEvents.filter(
      (ev) => ev.ph === 'X' && typeof ev.dur === 'number' && /DoEndRasterCHROMIUM::Flush/i.test(ev.name ?? ''),
    );
    const maxGpuFlushMs = Math.round((gpuFlushEvents.reduce((m, ev) => Math.max(m, ev.dur), 0) / 1000) * 10) / 10;
    const topGpuFlushes = gpuFlushEvents
      .map((ev) => Math.round((ev.dur / 1000) * 10) / 10)
      .sort((a, b) => b - a)
      .slice(0, 8);

    console.log('[265 coldStartPlayback]', JSON.stringify({ ...coldSummary, maxGpuFlushMs, topGpuFlushes, gpuFlushCount: gpuFlushEvents.length }));
    assert(coldSummary.longTasks.length === 0, `265 冷启动交互出现 >50ms LongTask: ${JSON.stringify(coldSummary.longTasks)}`);
    assert(coldSummary.zeroBlitFrames === 0, `265 冷启动出现 ${coldSummary.zeroBlitFrames} 个零像素空白帧`);
    assert(coldSummary.maxDt <= 50, `265 冷启动逐帧 rAF 间隔超限: ${coldSummary.maxDt}ms`);
    assert(coldSummary.maxClickProcessingMs <= 50, `265 冷启动点击主线程耗时超限: ${JSON.stringify(coldSummary)}`);
    assert(coldSummary.maxEventDurationMs <= 100, `265 冷启动 Event Timing 呈现延迟超限: ${coldSummary.maxEventDurationMs}ms`);
    assert(maxGpuFlushMs <= 28, `265 冷启动 GPU 光栅 Flush 峰值超限（预热前基线 30~86ms）: ${maxGpuFlushMs}ms`);
    assert(coldErrors.length === 0, `265 冷启动运行出现页面错误: ${coldErrors.join('; ')}`);
    console.log('✓ 265 cold-start playback smoke passed');
  } finally {
    await coldBrowser.close();
  }
}

await runColdStart265Probe();
