#!/usr/bin/env node
// 将 diag-sim-electron-perf.mjs 产出的 report.json / cdp-trace-summary.json
// 格式化为 GitHub Actions Step Summary Markdown 表格。
import fs from 'node:fs';
import path from 'node:path';

const outDir = process.argv[2] || process.env.AAO_SIM_PERF_OUT;
if (!outDir) {
  console.error('用法：node scripts/ci/macos-preview-perf-summary.mjs <perf-out-dir>');
  process.exit(1);
}

const reportPath = path.join(outDir, 'report.json');
const tracePath = path.join(outDir, 'cdp-trace-summary.json');
const summaryFile = process.env.GITHUB_STEP_SUMMARY;

const writeSummary = (text) => {
  if (summaryFile) {
    fs.appendFileSync(summaryFile, text);
  } else {
    process.stdout.write(text);
  }
};

if (!fs.existsSync(reportPath)) {
  writeSummary('未生成 report.json\n');
  process.exit(0);
}

const r = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
const lines = [];
lines.push('## macOS Electron 动态预览性能冒烟测试摘要（票 103）');
lines.push('');
lines.push(
  `- **谱面**：${r.chart.title} (\`${r.chart.source}\`) · 音符 ${r.chart.visibleHits} / 滑条 ${r.chart.slides}（连接点 ${r.chart.totalConns}）`,
);
lines.push(`- **采样窗口**：${r.sampledWindow.startTimecode} 起 ${r.sampledWindow.durationSec}s`);
lines.push(
  `- **运行环境**：${r.environment.platform}/${r.environment.arch} · Electron ${r.environment.versions.electron} · Chrome ${r.environment.versions.chrome}`,
);
lines.push(
  `- **Skia / GPU 后端**：\`skiaBackendType=${r.environment.gpuInfo?.auxAttributes?.skiaBackendType ?? 'unknown'}\` · \`skia_graphite=${r.environment.gpuFeatureStatus?.skia_graphite ?? 'unknown'}\` · \`displayType=${r.environment.gpuInfo?.auxAttributes?.displayType ?? 'unknown'}\``,
);
lines.push(
  `- **音频与封面**：audio=${r.media?.initialAudio?.source ?? 'none'} (${Math.round((r.media?.initialAudio?.bytes ?? 0) / 1024)} KB) · cover=${r.media?.cover?.source ?? 'none'}${r.media?.audioClockStalledOnHeadless ? ' · ⚠️ 无头宿主机 AudioContext 停转，已自动回退无音频完成渲染采集' : ''}`,
);
const first = Object.values(r.scenarios)[0];
lines.push(
  `- **WebGL2**：${first?.webglMeta ? (first.webglMeta.unmaskedRenderer || first.webglMeta.renderer || 'unknown') : '⚠️ 未创建或已回退 CPU'}`,
);

if (fs.existsSync(tracePath)) {
  const t = JSON.parse(fs.readFileSync(tracePath, 'utf8'));
  const dawnWait = (t.watchlist || []).find((w) => w.name === 'IOSurfaceImageBacking::WaitForCommandsToBeScheduled::Dawn');
  const flush = (t.watchlist || []).find((w) => w.name === 'RasterDecoderImpl::DoEndRasterCHROMIUM::Flush');
  lines.push(
    `- **CDP Trace 关键同步**：\`WaitForCommandsToBeScheduled::Dawn\`=${dawnWait ? `${dawnWait.count}次 / total ${dawnWait.totalMs}ms / max ${dawnWait.maxMs}ms` : '0次'} · \`DoEndRasterCHROMIUM::Flush\`=${flush ? `${flush.count}次 / total ${flush.totalMs}ms / max ${flush.maxMs}ms` : '-'}`,
  );
}

lines.push('');
lines.push(
  '| 场景 | 窗口 | 音频 | 画布像素 | FPS | avg(ms) | p95(ms) | max(ms) | >20ms | >33ms | LongTask | 键音节点 | WebGL2→2D(ms/f) | putImageData(ms/f) |',
);
lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
for (const [name, s] of Object.entries(r.scenarios)) {
  const f = s.frameSummary;
  const cv = s.canvas ? `${s.canvas.width}x${s.canvas.height}` : '-';
  const glBlit = s.perFrameApi?.drawImage_webglCanvas?.msPerFrame ?? 0;
  const putImg = s.perFrameApi?.putImageData?.msPerFrame ?? 0;
  lines.push(
    `| ${name} | ${s.startTimecode}→${s.endTimecode} | ${s.audioSource ?? '-'} | ${cv} | ${f.fps} | ${f.avgMs} | ${f.p95Ms} | ${f.maxMs} | ${f.over20} | ${f.over33} | ${s.longTaskCount} | ${s.audioNodesStarted ?? 0} | ${glBlit} | ${putImg} |`,
  );
}

writeSummary(lines.join('\n') + '\n');
