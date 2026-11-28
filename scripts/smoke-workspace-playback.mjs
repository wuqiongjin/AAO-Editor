// 工作台播放期交互回归冒烟脚本（Playwright，需 dev server）：
//   - issue 258：工作台播放条倍速弹层（.pv-rate__panel）命中与切档不被画布遮挡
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
const url = opt('url', process.env.URL ?? (proxy ? proxy.replace('{{port}}', '5173') : 'http://localhost:5173/'));

function assert(cond, msg) {
  if (!cond) throw new Error(`断言失败：${msg}`);
}

// 零外部语料依赖：合成一段包含单键、滑条的 160 BPM 密集谱面（持续 ~24s）
const notes = [{ type: 'BPM', beat: 0, bpm: 160 }];
for (let b = 0; b < 64; b += 0.5) {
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

  // 2. 启动工作台播放
  const playBtn = page.locator('.play-bar--workspace .play-bar__play-btn');
  await playBtn.click();
  await page.waitForTimeout(300);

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

  // 停止播放收尾
  await playBtn.click();
  assert(pageErrors.length === 0, `运行期间出现未捕获页面错误: ${pageErrors.join('; ')}`);
  console.log('✓ smoke-workspace-playback passed');
} finally {
  await browser.close();
}
