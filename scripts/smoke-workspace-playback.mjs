// 工作台播放期交互回归冒烟脚本（Playwright，需 dev server）：
//   - issue 258：工作台播放条倍速弹层（.pv-rate__panel）命中与切档不被画布遮挡
//   - issue 259：播放中滚轮/弹窗/快捷键切换节拍吸附及拖动显示设置滑杆/开关均真实改值，且无音符闪空（zeroBlitFrames === 0、几何项走直绘兜底）
//   - issue 260：播放中首次/重复点击「画布显示设置」与展开态切入「曲线」工具/形状模板页零 >50ms LongTask、零闪空且弹层命中正常
//
// 用法：
//   node scripts/smoke-workspace-playback.mjs [--url=http://localhost:5173/]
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

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const pageErrors = [];
page.on('pageerror', (e) => {
  pageErrors.push(e.message);
  console.error('[pageerror]', e.message);
});

try {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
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

  // 2. 启动工作台播放，并开启基线对照 + 帧采样 + #260 LongTask / Click 事件耗时监测
  await page.evaluate(() => {
    window.__probeBaselineActive = true;
    window.__probeBaselineLongTasks = [];
    window.__probe260Active = false;
    window.__probe260LongTasks = [];
    window.__probe260ClickDurations = [];
    window.__probe260TileCount = 0;
    window.__probe260ZeroBlit = 0;
    window.__probeLongTaskObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const item = {
          name: entry.name,
          duration: Math.round(entry.duration * 10) / 10,
          startTime: Math.round(entry.startTime * 10) / 10,
        };
        if (window.__probeBaselineActive) window.__probeBaselineLongTasks.push(item);
        if (window.__probe260Active) window.__probe260LongTasks.push(item);
      }
    });
    window.__probeLongTaskObserver.observe({ type: 'longtask', buffered: false });
    try {
      window.__probeEventObserver = new PerformanceObserver((list) => {
        if (!window.__probe260Active) return;
        for (const entry of list.getEntries()) {
          if (entry.name === 'click') {
            window.__probe260ClickDurations.push({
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
  await page.evaluate(() => { window.__probeBaselineActive = false; });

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
      } else if (window.__probe260Active) {
        const snap = p.snapshot();
        if (snap.info.layerMode === 'tiles') {
          window.__probe260TileCount += 1;
          if ((snap.info.blitted ?? 0) === 0 && (snap.info.deferred ?? 0) === 0) {
            window.__probe260ZeroBlit += 1;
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
  await page.evaluate(() => { window.__probe260Active = true; });
  await dispBtn.click();
  await page.locator('.wdp__panel').waitFor({ state: 'visible', timeout: 3000 });
  await page.waitForTimeout(120);
  await page.evaluate(() => { window.__probe260Active = false; });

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
    window.__probe260Active = true;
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

  const probe260 = await page.evaluate(() => {
    window.__probe260Active = false;
    window.__probeLongTaskObserver?.disconnect();
    window.__probeEventObserver?.disconnect();
    const sameWdpDom = document.querySelector('.wdp__panel') === window.__prewarmedWdp;
    const sameCocDom = document.querySelector('.coc') === window.__prewarmedCoc;
    const noScrim = document.querySelector('.wdp-scrim') === null;
    const baselineLongTasks = (window.__probeBaselineLongTasks ?? []).filter((t) => t.duration > 50);
    const baselineMaxMs = baselineLongTasks.reduce((m, t) => Math.max(m, t.duration), 0);
    const longTasks = (window.__probe260LongTasks ?? []).filter((t) => t.duration > 50);
    const clickEvents = window.__probe260ClickDurations ?? [];
    const maxClickProcessingMs = clickEvents.reduce((m, e) => Math.max(m, e.processingMs), 0);
    const clickLongTasks = longTasks.filter((lt) =>
      clickEvents.some((ev) => lt.startTime <= ev.startTime + ev.duration + 16 && lt.startTime + lt.duration >= ev.startTime - 16),
    );
    return {
      tileFrames: window.__probe260TileCount ?? 0,
      zeroBlitFrames: window.__probe260ZeroBlit ?? 0,
      sameWdpDom,
      sameCocDom,
      noScrim,
      baselineMaxMs,
      longTasks,
      clickLongTasks,
      maxClickProcessingMs,
    };
  });
  console.log('[260 playbackProbe]', JSON.stringify(probe260));
  assert(probe260.sameWdpDom && probe260.sameCocDom && probe260.noScrim, `260 保活 DOM 复用或零遮罩断言失败: ${JSON.stringify(probe260)}`);
  assert(probe260.tileFrames > 0, '260 采样窗口应记录到 tiles 帧');
  assert(probe260.zeroBlitFrames === 0, `260 采样窗口出现 ${probe260.zeroBlitFrames} 个零像素空白帧`);
  assert(probe260.maxClickProcessingMs <= 50, `260 点击主线程处理超过 50ms: ${JSON.stringify(probe260)}`);
  assert(probe260.clickLongTasks.length === 0, `260 交互点击窗口出现 >50ms LongTask: ${JSON.stringify(probe260.clickLongTasks)}`);

  // 停止播放收尾
  await playBtn.click();
  assert(pageErrors.length === 0, `运行期间出现未捕获页面错误: ${pageErrors.join('; ')}`);
  console.log('✓ smoke-workspace-playback passed');
} finally {
  await browser.close();
}
