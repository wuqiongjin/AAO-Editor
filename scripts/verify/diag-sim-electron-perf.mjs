#!/usr/bin/env node
/**
 * scripts/verify/diag-sim-electron-perf.mjs
 *
 * 零侵入 Electron 动态预览性能诊断与 A/B 消融探针（chart-preview 票 103）。
 *
 * 目标：
 *   - 不改动 src/ 渲染热路径，直接驱动构建好的 Electron 生产壳（dist/index.html，隔离临时 userData）；
 *   - 拉取社区谱（默认 150030，含真实 MP3 音频与封面）或读取本地 JSON / 内置极端高压合成谱（含真实 PCM WAV 音频）；
 *   - 自动定位谱面最高压区间，并校验真实 BGM 解码完成、AudioContext 时钟推进与键音调度；
 *   - 采集 Electron 主进程 GPU 状态（app.getGPUFeatureStatus / getGPUInfo）、WebGL2 实际状态（含是否静默回退 CPU）、
 *     多组 A/B 消融场景（含音频/无音频对照）的 rAF 帧间隔、LongTask、Canvas2D/WebGL2/WebAudio 指标与 CDP Trace 热点摘要；
 *   - 产出紧凑的结构化 Artifact（report.json、cdp-trace-summary.json、可选 trace-*.json.gz 与关键帧截图）。
 *
 * 用法：
 *   node scripts/verify/diag-sim-electron-perf.mjs [选项]
 *
 * 选项：
 *   --post-id=<id>          从社区拉取谱面 + 真实音频 + 封面（默认 150030）
 *   --chart=<path>          使用本地谱面 JSON 文件（自动配合成 WAV 音频，除非另传 --audio=<path> 或 --no-audio）
 *   --audio=<path>          显式指定本地音频文件（mp3/wav/ogg）
 *   --no-audio              强制不挂音频（仅走合成时钟）
 *   --synthetic             使用内置极端高压 SP 曲线合成谱 + 真实合成 WAV 音频（零外网依赖）
 *   --out=<dir>             产物输出目录（默认 .scratch/diagnostics/sim-electron-perf）
 *   --duration=<sec>        每个场景的稳态采样秒数（默认 10）
 *   --start=<sec>           强制指定起始秒（默认自动选取最密窗口）
 *   --viewport=<WxH>        逻辑视口尺寸（默认 1440x900）
 *   --scenarios=<list>      逗号分隔场景名，默认：
 *                           baseline-dpr2,baseline-dpr1,no-bands-dpr2,cpu-bands-dpr2,low-smooth-dpr2
 *   --with-trace            在 baseline-dpr2 额外跑一轮 CDP Tracing 并输出 cdp-trace-summary.json
 *   --save-raw-trace        同时把原始 CDP trace 压缩保存为 trace-baseline-dpr2.json.gz
 */
import { _electron as electron } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { fetchCommunityPost } from '../lib/bestdori-community.mjs';
import { audioUrlForCommunityPost } from '../lib/bestdori-audio.mjs';
import { downloadToFile } from '../lib/bestdori-http.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '../..');

const ALL_SCENARIOS = {
  'baseline-dpr2': { dpr: 2, windowMode: 'slide', ablation: { skipBands: false, forceCpuBands: false, clampSmoothingLow: false } },
  'climax-dpr2': { dpr: 2, windowMode: 'hit', ablation: { skipBands: false, forceCpuBands: false, clampSmoothingLow: false } },
  'retina-fs-dpr2': { dpr: 2, windowMode: 'hit', viewport: { w: 1728, h: 1117 }, ablation: { skipBands: false, forceCpuBands: false, clampSmoothingLow: false } },
  'baseline-dpr1': { dpr: 1, windowMode: 'slide', ablation: { skipBands: false, forceCpuBands: false, clampSmoothingLow: false } },
  'no-bands-dpr2': { dpr: 2, windowMode: 'slide', ablation: { skipBands: true, forceCpuBands: false, clampSmoothingLow: false } },
  'cpu-bands-dpr2': { dpr: 2, windowMode: 'slide', ablation: { skipBands: false, forceCpuBands: true, clampSmoothingLow: false } },
  'low-smooth-dpr2': { dpr: 2, windowMode: 'slide', ablation: { skipBands: false, forceCpuBands: false, clampSmoothingLow: true } },
};

function parseArgs(argv) {
  const opts = {
    postId: '150030',
    chartPath: '',
    audioPath: '',
    noAudio: false,
    synthetic: false,
    outDir: path.join(repoRoot, '.scratch', 'diagnostics', 'sim-electron-perf'),
    durationSec: 10,
    forcedStartSec: null,
    viewportW: 1440,
    viewportH: 900,
    scenarios: Object.keys(ALL_SCENARIOS),
    withTrace: false,
    saveRawTrace: false,
  };
  for (const arg of argv) {
    if (arg === '--synthetic') opts.synthetic = true;
    else if (arg === '--no-audio') opts.noAudio = true;
    else if (arg === '--with-trace') opts.withTrace = true;
    else if (arg === '--save-raw-trace') { opts.withTrace = true; opts.saveRawTrace = true; }
    else if (arg.startsWith('--post-id=')) opts.postId = arg.slice(10);
    else if (arg.startsWith('--chart=')) opts.chartPath = arg.slice(8);
    else if (arg.startsWith('--audio=')) opts.audioPath = arg.slice(8);
    else if (arg.startsWith('--out=')) opts.outDir = path.resolve(arg.slice(6));
    else if (arg.startsWith('--duration=')) opts.durationSec = Math.max(2, Number(arg.slice(11)) || 10);
    else if (arg.startsWith('--start=')) {
      const n = Number(arg.slice(8));
      if (Number.isFinite(n) && n >= 0) opts.forcedStartSec = n;
    } else if (arg.startsWith('--viewport=')) {
      const [w, h] = arg.slice(11).split('x').map(Number);
      if (w > 0 && h > 0) { opts.viewportW = w; opts.viewportH = h; }
    } else if (arg.startsWith('--scenarios=')) {
      opts.scenarios = arg.slice(12).split(',').map((s) => s.trim()).filter((s) => s in ALL_SCENARIOS);
    }
  }
  if (opts.scenarios.length === 0) opts.scenarios = ['baseline-dpr2'];
  return opts;
}

/**
 * 构造一份真正对标票 88（《月葬》+ 150030）压力量级的极端高压合成谱（~62s，多段 BPM）：
 * - ~2,600+ 可见命中音符（峰值窗口 55–80 击/秒：多押 + 1/16 连打 + 方向滑键 + 滑键 + 技能键）
 * - 4 条并行交错的 1/64 隐藏点 SP 曲线绿条（合计 ~18,000+ 连接点，超过 150030 的 16,220）
 */
function buildSyntheticStressChart() {
  const notes = [
    { type: 'BPM', beat: 0, bpm: 210 },
    { type: 'BPM', beat: 64, bpm: 240 },
    { type: 'BPM', beat: 144, bpm: 260 },
    { type: 'BPM', beat: 208, bpm: 225 },
  ];

  // 共 56 小节（224 拍 ≈ 57s），中段 16..44 小节为极端密集爆发段
  for (let bar = 0; bar < 56; bar++) {
    const base = 4 + bar * 4;
    const isBurst = bar >= 16 && bar < 44;

    // 1. 密集打击层：常规段 1/4 双押，爆发段 1/8 ~ 1/16 三到四押 + 方向键 + 滑键 + 技能键
    const subSteps = isBurst ? 16 : 8;
    for (let step = 0; step < subSteps; step++) {
      const beat = base + (step * 4) / subSteps;
      const primary = (bar * 3 + step) % 7;
      if (isBurst && step % 4 === 0) {
        // 四押齐落（叠加双押线、轨道闪、+inc 与并发键音调度）
        notes.push({ type: 'Single', beat, lane: 0, skill: step === 0 });
        notes.push({ type: 'Single', beat, lane: 2, flick: step === 8 });
        notes.push({ type: 'Single', beat, lane: 4 });
        notes.push({ type: 'Single', beat, lane: 6, flick: step === 12 });
      } else if (step % 4 === 2) {
        notes.push({
          type: 'Directional',
          beat,
          lane: primary <= 3 ? primary : 6 - primary,
          direction: (bar + step) % 2 === 0 ? 'Right' : 'Left',
          width: 3,
        });
        notes.push({ type: 'Single', beat, lane: (primary + 4) % 7, flick: true });
      } else {
        notes.push({ type: 'Single', beat, lane: primary });
        notes.push({ type: 'Single', beat, lane: (primary + 3) % 7, flick: step % 3 === 1 });
        if (isBurst && step % 2 === 1) {
          notes.push({ type: 'Single', beat, lane: (primary + 5) % 7 });
        }
      }
    }

    // 2. 多条并行交错 1/64 弯曲 SP 滑条（爆发段 4 条并行交叠，常规段 2 条）
    const slideCount = isBurst ? 4 : 2;
    for (let sIdx = 0; sIdx < slideCount; sIdx++) {
      const conns = [];
      const steps = isBurst ? 96 : 64;
      const spanBeats = 3.75;
      const phase = (sIdx * Math.PI) / 2 + bar * 0.4;
      const baseLane = 1.2 + (sIdx / Math.max(1, slideCount - 1)) * 3.6;
      for (let k = 0; k <= steps; k++) {
        const t = k / steps;
        const beat = base + t * spanBeats;
        const wave = Math.sin(t * Math.PI * 6 + phase) * 1.65;
        const lane = Math.max(0, Math.min(6, baseLane + wave));
        const c = { beat, lane };
        // 每隔 24 步留一个可见中间结点（触发 holdAmong 切换 + 命中特效），其余为 hidden
        if (k > 0 && k < steps && k % 24 !== 0) c.hidden = true;
        if (k === steps && sIdx % 2 === 1) c.flick = true;
        conns.push(c);
      }
      notes.push({ type: 'Slide', connections: conns });
    }
  }
  return notes;
}

/**
 * 生成一份真实可解码、非全零的 44.1kHz 16-bit 单声道 PCM WAV Buffer（供无外网或音频下载失败时兜底），
 * 确保 AudioEngine 完整走 `clock === 'audio'`（decodeAudioData + AudioBufferSourceNode + getVisualSeconds）。
 */
function generateSyntheticWavBuffer(durationSec, sampleRate = 44100) {
  const totalSamples = Math.max(sampleRate, Math.ceil(durationSec * sampleRate));
  const dataBytes = totalSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byteRate
  buf.writeUInt16LE(2, 32); // blockAlign
  buf.writeUInt16LE(16, 34); // bitsPerSample
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);

  // 低幅值柔和律动正弦波（避免全零静音被 OS 音频硬件休眠跳过，同时不刺耳）
  const amp = 1800;
  const twoPi = Math.PI * 2;
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const beatEnv = 0.4 + 0.6 * Math.abs(Math.sin(t * Math.PI * 3.5));
    const sample = Math.round(amp * beatEnv * (0.65 * Math.sin(twoPi * 220 * t) + 0.35 * Math.sin(twoPi * 330 * t)));
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

/** 轻量 Bestdori 拍→秒映射，用于分析谱面统计与定位最密集的连续窗口 */
function analyzeChart(chart, windowSec) {
  const bpmEvents = chart
    .filter((n) => n && n.type === 'BPM' && Number.isFinite(n.beat) && Number.isFinite(n.bpm) && n.bpm !== 0)
    .sort((a, b) => a.beat - b.beat);
  if (bpmEvents.length === 0) bpmEvents.push({ beat: 0, bpm: 120 });

  const segs = [];
  let accSec = 0;
  for (let i = 0; i < bpmEvents.length; i++) {
    const cur = bpmEvents[i];
    if (i > 0) {
      const prev = bpmEvents[i - 1];
      accSec += ((cur.beat - prev.beat) * 60) / prev.bpm;
    }
    segs.push({ beat: cur.beat, bpm: cur.bpm, sec: accSec });
  }
  const beatToSec = (beat) => {
    let idx = 0;
    for (let i = segs.length - 1; i >= 0; i--) {
      if (beat >= segs[i].beat) { idx = i; break; }
    }
    const s = segs[idx];
    return s.sec + ((beat - s.beat) * 60) / s.bpm;
  };

  const hitTimes = [];
  const connTimes = [];
  let slides = 0;
  let totalConns = 0;
  let hiddenConns = 0;
  let maxSec = 0;

  for (const n of chart) {
    if (!n || typeof n !== 'object') continue;
    if (n.type === 'Single' || n.type === 'Directional' || n.type === 'LDirectional' || n.type === 'RDirectional') {
      const t = beatToSec(n.beat ?? 0);
      if (t >= 0) { hitTimes.push(t); if (t > maxSec) maxSec = t; }
    } else if ((n.type === 'Slide' || n.type === 'Long') && Array.isArray(n.connections)) {
      slides++;
      totalConns += n.connections.length;
      for (const c of n.connections) {
        const t = beatToSec(c.beat ?? 0);
        if (t >= 0) {
          connTimes.push(t);
          if (c.hidden) hiddenConns++;
          else hitTimes.push(t);
          if (t > maxSec) maxSec = t;
        }
      }
    }
  }

  const totalSec = Math.ceil(maxSec) + 2;
  const hitBins = new Int32Array(totalSec + 1);
  const connBins = new Int32Array(totalSec + 1);
  for (const t of hitTimes) {
    const b = Math.max(0, Math.min(totalSec, Math.floor(t)));
    hitBins[b]++;
  }
  for (const t of connTimes) {
    const b = Math.max(0, Math.min(totalSec, Math.floor(t)));
    connBins[b]++;
  }

  const win = Math.max(2, Math.min(Math.floor(windowSec), Math.max(2, totalSec - 4)));
  let bestStart = 0;
  let bestScore = -1;
  let bestHits = 0;
  let bestConns = 0;
  let bestHitStart = 0;
  let bestHitScore = -1;
  let bestHitHits = 0;
  let bestHitConns = 0;
  const maxStart = Math.max(0, Math.floor(maxSec - win - 2));
  for (let s = 0; s <= maxStart; s++) {
    let h = 0;
    let c = 0;
    for (let k = 0; k < win; k++) {
      h += hitBins[s + k] ?? 0;
      c += connBins[s + k] ?? 0;
    }
    const score = h * 4 + c;
    if (score > bestScore) {
      bestScore = score;
      bestStart = s;
      bestHits = h;
      bestConns = c;
    }
    // 打击 + 滑条综合高潮窗（高音符密度优先，覆盖高打击特效 + 键音 + 带体叠加场景）
    const hitScore = h * 40 + c;
    if (hitScore > bestHitScore) {
      bestHitScore = hitScore;
      bestHitStart = s;
      bestHitHits = h;
      bestHitConns = c;
    }
  }

  return {
    totalObjects: chart.length,
    bpmCount: bpmEvents.length,
    slides,
    totalConns,
    hiddenConns,
    visibleHits: hitTimes.length,
    durationSec: Math.round(maxSec * 100) / 100,
    densestWindow: {
      startSec: bestStart,
      durationSec: win,
      hitsInWindow: bestHits,
      slideConnsInWindow: bestConns,
    },
    climaxWindow: {
      startSec: bestHitStart,
      durationSec: win,
      hitsInWindow: bestHitHits,
      slideConnsInWindow: bestHitConns,
    },
  };
}

async function loadChartAndMedia(opts, scratchDir) {
  let meta;
  let post = null;

  if (opts.synthetic) {
    const chart = buildSyntheticStressChart();
    meta = { source: 'synthetic', title: 'Synthetic Extreme SP Stress Chart', level: 35, diff: 4, chart };
  } else if (opts.chartPath) {
    const raw = JSON.parse(fs.readFileSync(path.resolve(opts.chartPath), 'utf8'));
    const chart = Array.isArray(raw) ? raw : raw?.post?.chart;
    if (!Array.isArray(chart)) throw new Error(`无效谱面 JSON：${opts.chartPath}`);
    post = raw?.post ?? null;
    meta = { source: `file:${opts.chartPath}`, title: post?.title ?? path.basename(opts.chartPath), level: post?.level ?? null, diff: post?.diff ?? null, chart };
  } else {
    console.log(`[chart] 正在拉取社区谱 ID=${opts.postId} ...`);
    post = await fetchCommunityPost(opts.postId);
    if (!Array.isArray(post?.chart)) throw new Error(`社区谱 ${opts.postId} 缺少有效 chart 数组`);
    meta = {
      source: `community:${opts.postId}`,
      title: post.title ?? `Post ${opts.postId}`,
      level: post.level ?? null,
      diff: post.diff ?? null,
      chart: post.chart,
    };
  }

  const analysis = analyzeChart(meta.chart, opts.durationSec);
  const targetDuration = Math.max(60, Math.ceil(analysis.durationSec) + 5);

  // 准备真实音频（优先显式本地文件 → 社区帖真实 BGM → 合成 44.1kHz PCM WAV）
  let audioInfo = { source: 'none', fileName: null, filePath: null, bytes: 0 };
  if (!opts.noAudio) {
    if (opts.audioPath) {
      const resolved = path.resolve(opts.audioPath);
      const stat = fs.statSync(resolved);
      audioInfo = { source: 'local-file', fileName: path.basename(resolved), filePath: resolved, bytes: stat.size };
    } else if (post?.song) {
      try {
        const audioUrl = await audioUrlForCommunityPost(post);
        const dest = path.join(scratchDir, `post-${opts.postId}-bgm.mp3`);
        console.log(`[media] 正在下载社区谱真实音频: ${audioUrl}`);
        await downloadToFile(audioUrl, dest);
        const stat = fs.statSync(dest);
        if (stat.size > 1024) {
          audioInfo = { source: 'community-bgm', fileName: `post-${opts.postId}.mp3`, filePath: dest, bytes: stat.size };
          console.log(`[media] 真实音频下载完成 (${Math.round(stat.size / 1024)} KB)`);
        }
      } catch (err) {
        console.warn(`[media] 下载社区谱真实音频失败，回退合成 PCM WAV：${err?.message ?? err}`);
      }
    }
    if (!audioInfo.filePath) {
      const wavPath = path.join(scratchDir, 'synthetic-bgm.wav');
      const wavBuf = generateSyntheticWavBuffer(targetDuration);
      fs.writeFileSync(wavPath, wavBuf);
      audioInfo = { source: 'synthetic-wav', fileName: 'synthetic-bgm.wav', filePath: wavPath, bytes: wavBuf.length };
      console.log(`[media] 已生成真实 44.1kHz PCM WAV 音轨 (${Math.round(wavBuf.length / 1024)} KB, ${targetDuration}s)`);
    }
  }

  // 可选下载社区谱真实封面（覆盖 AAO 舞台相框封面渲染路径）
  let coverInfo = { source: 'none', fileName: null, filePath: null, bytes: 0 };
  if (post?.song?.cover && typeof post.song.cover === 'string') {
    try {
      const coverDest = path.join(scratchDir, `post-${opts.postId}-cover.bin`);
      await downloadToFile(post.song.cover, coverDest);
      const stat = fs.statSync(coverDest);
      if (stat.size > 256) {
        coverInfo = { source: 'community-cover', fileName: 'cover.jpg', filePath: coverDest, bytes: stat.size };
        console.log(`[media] 真实封面下载完成 (${Math.round(stat.size / 1024)} KB)`);
      }
    } catch (err) {
      console.warn(`[media] 下载封面失败（跳过封面，不影响测试）：${err?.message ?? err}`);
    }
  }

  return { meta, analysis, targetDuration, audioInfo, coverInfo };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx];
}

function summarizeDts(dts) {
  if (dts.length === 0) {
    return { frames: 0, avgMs: 0, fps: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, over20: 0, over33: 0, over50: 0 };
  }
  const sorted = [...dts].sort((a, b) => a - b);
  const sum = dts.reduce((a, b) => a + b, 0);
  const avg = sum / dts.length;
  const r1 = (v) => Math.round(v * 100) / 100;
  return {
    frames: dts.length,
    avgMs: r1(avg),
    fps: avg > 0 ? r1(1000 / avg) : 0,
    p50Ms: r1(percentile(sorted, 0.5)),
    p95Ms: r1(percentile(sorted, 0.95)),
    p99Ms: r1(percentile(sorted, 0.99)),
    maxMs: r1(sorted[sorted.length - 1]),
    over20: dts.filter((d) => d > 20).length,
    over33: dts.filter((d) => d > 33.3).length,
    over50: dts.filter((d) => d > 50).length,
  };
}

function formatTimecode(sec) {
  const s = Math.max(0, sec);
  const mins = Math.floor(s / 60);
  const rem = (s - mins * 60).toFixed(1).padStart(4, '0');
  return `${mins}:${rem}`;
}

function parseTimecodeSec(tc) {
  const m = String(tc ?? '').trim().match(/^(\d+):(\d+(?:\.\d+)?)$/);
  if (!m) return Number.NaN;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** 聚合 CDP Trace，产出紧凑的 GPU / 主线程热点表，便于直接分析与上传 Artifact */
function summarizeCdpTrace(events) {
  const byName = new Map();
  const watchlistPatterns = [
    /DoEndRasterCHROMIUM::Flush/i,
    /WaitForCommandsToBeScheduled/i,
    /CommandBufferService/i,
    /PutChanged/i,
    /MemoryPressure/i,
    /LocalFrameView::layout/i,
    /UpdateLayoutTree/i,
    /BeginMainFrame/i,
    /AnimationFrame::Presentation/i,
    /PipelineReporter/i,
    /FireAnimationFrame/i,
    /Audio/i,
    /ANGLE/i,
    /Metal/i,
    /ReadPixels/i,
    /CopyTexture/i,
    /TransferToImageBitmap/i,
    /Canvas2DLayerBridge/i,
    /CanvasResourceProvider/i,
    /GpuMemoryBuffer/i,
    /Skia/i,
  ];
  const watchlist = new Map();

  for (const ev of events) {
    if (!ev || ev.ph !== 'X' || typeof ev.dur !== 'number' || ev.dur <= 0) continue;
    const name = ev.name || 'unknown';
    const durMs = ev.dur / 1000;
    let entry = byName.get(name);
    if (!entry) {
      entry = { name, cat: ev.cat ?? '', count: 0, totalMs: 0, maxMs: 0, durs: [] };
      byName.set(name, entry);
    }
    entry.count++;
    entry.totalMs += durMs;
    if (durMs > entry.maxMs) entry.maxMs = durMs;
    if (entry.durs.length < 5000) entry.durs.push(durMs);

    for (const re of watchlistPatterns) {
      if (re.test(name)) {
        const key = name;
        let w = watchlist.get(key);
        if (!w) {
          w = { name: key, cat: ev.cat ?? '', count: 0, totalMs: 0, maxMs: 0, over16: 0, over33: 0, durs: [] };
          watchlist.set(key, w);
        }
        w.count++;
        w.totalMs += durMs;
        if (durMs > w.maxMs) w.maxMs = durMs;
        if (durMs > 16.67) w.over16++;
        if (durMs > 33.33) w.over33++;
        if (w.durs.length < 5000) w.durs.push(durMs);
        break;
      }
    }
  }

  const r2 = (v) => Math.round(v * 100) / 100;
  const formatEntry = (e) => {
    const sorted = e.durs.sort((a, b) => a - b);
    return {
      name: e.name,
      cat: e.cat,
      count: e.count,
      totalMs: r2(e.totalMs),
      avgMs: r2(e.totalMs / Math.max(1, e.count)),
      p95Ms: r2(percentile(sorted, 0.95)),
      maxMs: r2(e.maxMs),
      ...(e.over16 !== undefined ? { over16: e.over16, over33: e.over33 } : {}),
    };
  };

  const all = [...byName.values()];
  const topByTotal = [...all].sort((a, b) => b.totalMs - a.totalMs).slice(0, 30).map(formatEntry);
  const topByMax = [...all].sort((a, b) => b.maxMs - a.maxMs).slice(0, 30).map(formatEntry);
  const watchSummary = [...watchlist.values()].sort((a, b) => b.totalMs - a.totalMs).map(formatEntry);

  return {
    totalTraceEvents: events.length,
    completeEvents: all.reduce((s, e) => s + e.count, 0),
    topByTotal,
    topByMax,
    watchlist: watchSummary,
  };
}

/** 注入到渲染进程的零业务改动探针（仅测量 Canvas2D/WebGL2/WebAudio/rAF 并支持消融开关） */
function installRendererDiagnosticsInitScript() {
  if (window.__simDiagInstalled) return;
  window.__simDiagInstalled = true;

  const webglCanvases = new WeakSet();
  const putImageCanvases = new WeakSet();
  const audioContexts = [];
  const webglEvents = [];
  const decodedBgms = [];
  let decodeInFlight = 0;

  const makeStats = () => ({
    drawImage_webglCanvas: { count: 0, ms: 0 },
    drawImage_imageBitmap: { count: 0, ms: 0 },
    drawImage_htmlCanvas: { count: 0, ms: 0 },
    drawImage_htmlImage: { count: 0, ms: 0 },
    drawImage_other: { count: 0, ms: 0 },
    putImageData: { count: 0, ms: 0 },
    getImageData: { count: 0, ms: 0 },
    fillText: { count: 0, ms: 0 },
    strokeText: { count: 0, ms: 0 },
    fill: { count: 0, ms: 0 },
    fillRect: { count: 0, ms: 0 },
    clip: { count: 0, ms: 0 },
    gl_bufferSubData: { count: 0, ms: 0 },
    gl_bufferData: { count: 0, ms: 0 },
    gl_drawArrays: { count: 0, ms: 0 },
    gl_clear: { count: 0, ms: 0 },
    gl_texImage2D: { count: 0, ms: 0 },
    audioNodesStarted: 0,
    skippedBandCalls: 0,
  });

  const diag = {
    active: false,
    ablation: { skipBands: false, forceCpuBands: false, clampSmoothingLow: false },
    stats: makeStats(),
    dts: [],
    longTasks: [],
    webglEvents,
    webglMeta: null,
    decodedBgms,
    getDecodeInFlight: () => decodeInFlight,
    reset(ablationPatch) {
      if (ablationPatch) Object.assign(diag.ablation, ablationPatch);
      diag.stats = makeStats();
      diag.dts = [];
      diag.longTasks = [];
    },
    getAudioSnapshot() {
      return audioContexts.map((ctx) => ({
        state: ctx.state,
        sampleRate: ctx.sampleRate,
        baseLatency: ctx.baseLatency ?? null,
        outputLatency: ctx.outputLatency ?? null,
        currentTime: Math.round((ctx.currentTime ?? 0) * 1000) / 1000,
      }));
    },
    getLatestOpenAudioTime() {
      for (let i = audioContexts.length - 1; i >= 0; i--) {
        const c = audioContexts[i];
        if (c && c.state !== 'closed') return c.currentTime ?? 0;
      }
      return null;
    },
  };
  window.__simDiag = diag;

  // 1. 观测 AudioContext 构造、decodeAudioData 解码与 AudioBufferSourceNode 调度（不改行为）
  const OrigAC = window.AudioContext || window.webkitAudioContext;
  if (typeof OrigAC === 'function') {
    const WrappedAC = function (...args) {
      const ctx = new OrigAC(...args);
      audioContexts.push(ctx);
      return ctx;
    };
    WrappedAC.prototype = OrigAC.prototype;
    Object.setPrototypeOf(WrappedAC, OrigAC);
    window.AudioContext = WrappedAC;
    if (window.webkitAudioContext) window.webkitAudioContext = WrappedAC;
  }

  if (typeof BaseAudioContext !== 'undefined' && BaseAudioContext.prototype.decodeAudioData) {
    const origDecode = BaseAudioContext.prototype.decodeAudioData;
    BaseAudioContext.prototype.decodeAudioData = function (...args) {
      decodeInFlight++;
      const t0 = performance.now();
      const done = (buf) => {
        decodeInFlight = Math.max(0, decodeInFlight - 1);
        if (buf && buf.duration > 5) {
          decodedBgms.push({
            ts: Math.round(performance.now()),
            decodeMs: Math.round((performance.now() - t0) * 10) / 10,
            durationSec: Math.round(buf.duration * 100) / 100,
            sampleRate: buf.sampleRate,
            channels: buf.numberOfChannels,
          });
        }
      };
      const fail = () => { decodeInFlight = Math.max(0, decodeInFlight - 1); };
      const res = origDecode.apply(this, args);
      if (res && typeof res.then === 'function') {
        res.then(done, fail);
      } else {
        decodeInFlight = Math.max(0, decodeInFlight - 1);
      }
      return res;
    };
  }

  if (typeof AudioBufferSourceNode !== 'undefined' && AudioBufferSourceNode.prototype.start) {
    const origStart = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (diag.active) diag.stats.audioNodesStarted++;
      return origStart.apply(this, args);
    };
  }

  // 2. 拦截 HTMLCanvasElement.prototype.getContext：标记 WebGL2 画布、采集 GPU 信息、支持 cpu-bands 消融
  const origGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (type === 'webgl2') {
      if (diag.ablation.forceCpuBands) {
        webglEvents.push({ ts: Math.round(performance.now()), event: 'blocked_by_ablation_cpu_bands' });
        return null;
      }
      const gl = origGetContext.call(this, type, attrs);
      if (gl) {
        webglCanvases.add(this);
        if (!diag.webglMeta) {
          try {
            const dbg = gl.getExtension('WEBGL_debug_renderer_info');
            diag.webglMeta = {
              version: gl.getParameter(gl.VERSION),
              shadingLanguage: gl.getParameter(gl.SHADING_LANGUAGE_VERSION),
              vendor: gl.getParameter(gl.VENDOR),
              renderer: gl.getParameter(gl.RENDERER),
              unmaskedVendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null,
              unmaskedRenderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null,
              maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
              attrs: attrs ?? null,
            };
          } catch { /* ignore */ }
        }
        webglEvents.push({ ts: Math.round(performance.now()), event: 'webgl2_created', ok: true });
      } else {
        webglEvents.push({ ts: Math.round(performance.now()), event: 'webgl2_null', attrs: attrs ?? null });
      }
      return gl;
    }
    return origGetContext.call(this, type, attrs);
  };

  // 3. 拦截 imageSmoothingQuality setter（用于 low-smooth 消融）
  const smoothDesc = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, 'imageSmoothingQuality');
  if (smoothDesc && smoothDesc.set && smoothDesc.get) {
    Object.defineProperty(CanvasRenderingContext2D.prototype, 'imageSmoothingQuality', {
      configurable: true,
      enumerable: smoothDesc.enumerable,
      get() { return smoothDesc.get.call(this); },
      set(val) {
        if (diag.ablation.clampSmoothingLow && val === 'high') {
          return smoothDesc.set.call(this, 'low');
        }
        return smoothDesc.set.call(this, val);
      },
    });
  }

  // 4. 包装 Canvas2D 热路径 API
  const origDrawImage = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (source, ...rest) {
    const isGlCanvas = source instanceof HTMLCanvasElement && webglCanvases.has(source);
    const isPutCanvas = source instanceof HTMLCanvasElement && putImageCanvases.has(source);
    if (diag.ablation.skipBands && (isGlCanvas || isPutCanvas)) {
      if (diag.active) diag.stats.skippedBandCalls++;
      return;
    }
    if (!diag.active) return origDrawImage.call(this, source, ...rest);
    const t0 = performance.now();
    try {
      return origDrawImage.call(this, source, ...rest);
    } finally {
      const dt = performance.now() - t0;
      let bucket;
      if (isGlCanvas) bucket = diag.stats.drawImage_webglCanvas;
      else if (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) bucket = diag.stats.drawImage_imageBitmap;
      else if (source instanceof HTMLCanvasElement) bucket = diag.stats.drawImage_htmlCanvas;
      else if (source instanceof HTMLImageElement) bucket = diag.stats.drawImage_htmlImage;
      else bucket = diag.stats.drawImage_other;
      bucket.count++;
      bucket.ms += dt;
    }
  };

  const origPutImageData = CanvasRenderingContext2D.prototype.putImageData;
  CanvasRenderingContext2D.prototype.putImageData = function (...args) {
    if (this.canvas) putImageCanvases.add(this.canvas);
    if (diag.ablation.skipBands && diag.active) {
      diag.stats.skippedBandCalls++;
      return;
    }
    if (!diag.active) return origPutImageData.apply(this, args);
    const t0 = performance.now();
    try {
      return origPutImageData.apply(this, args);
    } finally {
      diag.stats.putImageData.count++;
      diag.stats.putImageData.ms += performance.now() - t0;
    }
  };

  for (const method of ['getImageData', 'fillText', 'strokeText', 'fill', 'fillRect', 'clip']) {
    const orig = CanvasRenderingContext2D.prototype[method];
    if (typeof orig !== 'function') continue;
    CanvasRenderingContext2D.prototype[method] = function (...args) {
      if (!diag.active) return orig.apply(this, args);
      const t0 = performance.now();
      try {
        return orig.apply(this, args);
      } finally {
        diag.stats[method].count++;
        diag.stats[method].ms += performance.now() - t0;
      }
    };
  }

  // 5. 包装 WebGL2 热路径 API
  if (typeof WebGL2RenderingContext !== 'undefined') {
    for (const [method, key] of [
      ['bufferSubData', 'gl_bufferSubData'],
      ['bufferData', 'gl_bufferData'],
      ['drawArrays', 'gl_drawArrays'],
      ['clear', 'gl_clear'],
      ['texImage2D', 'gl_texImage2D'],
    ]) {
      const orig = WebGL2RenderingContext.prototype[method];
      if (typeof orig !== 'function') continue;
      WebGL2RenderingContext.prototype[method] = function (...args) {
        if (diag.ablation.skipBands && (method === 'drawArrays' || method === 'clear')) {
          if (diag.active) diag.stats.skippedBandCalls++;
          return;
        }
        if (!diag.active) return orig.apply(this, args);
        const t0 = performance.now();
        try {
          return orig.apply(this, args);
        } finally {
          diag.stats[key].count++;
          diag.stats[key].ms += performance.now() - t0;
        }
      };
    }
  }

  // 6. LongTask 观察器
  try {
    const lto = new PerformanceObserver((list) => {
      if (!diag.active) return;
      for (const entry of list.getEntries()) {
        if (entry.duration > 50) {
          diag.longTasks.push({
            name: entry.name,
            duration: Math.round(entry.duration * 10) / 10,
            startTime: Math.round(entry.startTime * 10) / 10,
          });
        }
      }
    });
    lto.observe({ type: 'longtask', buffered: false });
  } catch { /* ignore */ }
}

async function waitForSimReady(page, expectAudio, prevDecodeCount, timeoutMs = 45000) {
  await page.waitForSelector('.pv-field__canvas', { timeout: timeoutMs });
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.pv-field__canvas');
    if (!canvas || canvas.width < 10 || canvas.height < 10) return false;
    const pending = document.querySelector('.pv-field__pending, .preview-stage__paint-pending');
    return !pending;
  }, { timeout: timeoutMs });

  // 若工程带真实音频，等待 decodeAudioData 完成再开播，确保实测走 clock==='audio' 真实 BGM + 键音链路
  if (expectAudio) {
    try {
      await page.waitForFunction(
        (prev) => window.__simDiag.decodedBgms.length > prev && window.__simDiag.getDecodeInFlight() === 0,
        prevDecodeCount,
        { timeout: 15000 },
      );
    } catch {
      console.warn('[audio] 等待 BGM decodeAudioData 超时（继续采集并记录实际 AudioContext 状态）');
    }
  }
}

async function seekPreviewTo(page, seconds) {
  const timeEl = page.locator('.play-bar--preview .play-bar__time-current');
  await timeEl.dblclick();
  const input = page.locator('.play-bar--preview .play-bar__time-input');
  await input.waitFor({ state: 'visible', timeout: 5000 });
  await input.fill(formatTimecode(seconds));
  await input.press('Enter');
  await page.waitForTimeout(300);
}

async function measureWindow(page, durationSec) {
  const playBtn = page.locator('.play-bar--preview .play-bar__play-btn');
  const timeEl = page.locator('.play-bar--preview .play-bar__time-current');
  const startTimecode = ((await timeEl.textContent()) ?? '').trim();

  const audioTimeStart = await page.evaluate(() => {
    window.__simDiag.reset();
    window.__simDiag.active = true;
    let lastTs = 0;
    window.__simDiagStopRaf = false;
    const step = (now) => {
      if (window.__simDiagStopRaf) return;
      if (lastTs > 0) window.__simDiag.dts.push(now - lastTs);
      lastTs = now;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
    return window.__simDiag.getLatestOpenAudioTime();
  });

  await playBtn.click();
  await page.waitForTimeout(Math.round(durationSec * 1000));
  await playBtn.click();

  const snapshot = await page.evaluate(() => {
    window.__simDiagStopRaf = true;
    window.__simDiag.active = false;
    const c = document.querySelector('.pv-field__canvas');
    const roundedStats = {};
    for (const [k, v] of Object.entries(window.__simDiag.stats)) {
      if (typeof v === 'number') {
        roundedStats[k] = v;
      } else {
        roundedStats[k] = {
          count: v.count,
          totalMs: Math.round(v.ms * 100) / 100,
          avgUs: v.count > 0 ? Math.round((v.ms * 1000 / v.count) * 10) / 10 : 0,
        };
      }
    }
    return {
      dts: window.__simDiag.dts,
      longTasks: window.__simDiag.longTasks,
      stats: roundedStats,
      canvas: c ? {
        width: c.width,
        height: c.height,
        cssWidth: Math.round(c.getBoundingClientRect().width * 10) / 10,
        cssHeight: Math.round(c.getBoundingClientRect().height * 10) / 10,
      } : null,
      viewport: {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio,
      },
      webglMeta: window.__simDiag.webglMeta,
      webglEvents: window.__simDiag.webglEvents.slice(-16),
      audio: window.__simDiag.getAudioSnapshot(),
      audioTimeEnd: window.__simDiag.getLatestOpenAudioTime(),
      decodedBgms: window.__simDiag.decodedBgms.slice(-6),
    };
  });

  const endTimecode = ((await timeEl.textContent()) ?? '').trim();
  const frameSummary = summarizeDts(snapshot.dts);
  const startSecParsed = parseTimecodeSec(startTimecode);
  const endSecParsed = parseTimecodeSec(endTimecode);
  const playbackDeltaSec = Number.isFinite(startSecParsed) && Number.isFinite(endSecParsed)
    ? Math.round((endSecParsed - startSecParsed) * 100) / 100
    : null;
  const audioClockDeltaSec = audioTimeStart != null && snapshot.audioTimeEnd != null
    ? Math.round((snapshot.audioTimeEnd - audioTimeStart) * 1000) / 1000
    : null;

  const perFrame = {};
  const frames = Math.max(1, frameSummary.frames);
  for (const [k, v] of Object.entries(snapshot.stats)) {
    if (typeof v === 'object' && v.count > 0) {
      perFrame[k] = {
        callsPerFrame: Math.round((v.count / frames) * 100) / 100,
        msPerFrame: Math.round((v.totalMs / frames) * 1000) / 1000,
      };
    }
  }

  return {
    startTimecode,
    endTimecode,
    playbackDeltaSec,
    audioClockDeltaSec,
    audioNodesStarted: snapshot.stats.audioNodesStarted ?? 0,
    advanced: startTimecode !== endTimecode,
    frameSummary,
    longTaskCount: snapshot.longTasks.length,
    longTasks: snapshot.longTasks.slice(0, 20),
    viewport: snapshot.viewport,
    canvas: snapshot.canvas,
    perFrameApi: perFrame,
    rawApiStats: snapshot.stats,
    webglMeta: snapshot.webglMeta,
    webglEvents: snapshot.webglEvents,
    audio: snapshot.audio,
    decodedBgms: snapshot.decodedBgms,
  };
}

/** 修改隔离临时 userData 下工程的曲长、音频（audio.bin）与封面（cover.bin），并刷新进工程详情 */
async function patchProjectMediaAndReload(page, userData, { targetDuration, audioInfo, coverInfo }) {
  const projectsRoot = path.join(userData, 'data', 'projects');
  if (!fs.existsSync(projectsRoot)) return;
  for (const entry of fs.readdirSync(projectsRoot)) {
    const dir = path.join(projectsRoot, entry);
    const pJson = path.join(dir, 'project.json');
    if (!fs.existsSync(pJson)) continue;
    const doc = JSON.parse(fs.readFileSync(pJson, 'utf8'));
    doc.durationSeconds = targetDuration;
    if (audioInfo?.filePath) {
      fs.copyFileSync(audioInfo.filePath, path.join(dir, 'audio.bin'));
      doc.audioPresent = true;
      doc.audioName = audioInfo.fileName;
    } else {
      fs.rmSync(path.join(dir, 'audio.bin'), { force: true });
      doc.audioPresent = false;
      doc.audioName = null;
    }
    if (coverInfo?.filePath) {
      fs.copyFileSync(coverInfo.filePath, path.join(dir, 'cover.bin'));
      doc.coverPresent = true;
      doc.coverName = coverInfo.fileName;
    }
    fs.writeFileSync(pJson, JSON.stringify(doc, null, 2), 'utf8');
  }
  // 清掉摘要缓存索引，确保刷新时重新读取 project.json
  const cacheIndex = path.join(userData, 'data', 'cache', 'projects-summary.json');
  fs.rmSync(cacheIndex, { force: true });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(800);
  const detailLink = page.locator('button, a').filter({ hasText: /详情|Details/i }).first();
  if (await detailLink.count()) {
    await detailLink.click();
    await page.waitForTimeout(600);
  }
  await page.getByRole('button', { name: /^(打开|Open)$/ }).last().click();
  await page.waitForTimeout(1200);
  await page.locator('.app-nav button').filter({ hasText: /预览|Preview/i }).first().click();
  await page.waitForSelector('.preview-modes__btn', { timeout: 15000 });
  await page.waitForTimeout(600);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(opts.outDir, { recursive: true });
  const mediaTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aao-sim-media-'));
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aao-sim-perf-'));

  const distIndex = path.join(repoRoot, 'dist', 'index.html');
  if (!fs.existsSync(distIndex)) {
    throw new Error(`找不到 ${distIndex}，请先执行 npm run build`);
  }

  let app = null;
  try {
    const { meta: chartData, analysis, targetDuration, audioInfo, coverInfo } = await loadChartAndMedia(opts, mediaTmpDir);
    const startSec = opts.forcedStartSec ?? analysis.densestWindow.startSec;
    console.log(
      `[chart] ${chartData.title} (${chartData.source}) | 音符=${analysis.visibleHits}, 滑条=${analysis.slides} ` +
      `(连接点=${analysis.totalConns}, hidden=${analysis.hiddenConns}), 时长=${analysis.durationSec}s, ` +
      `音频=${audioInfo.source}(${Math.round(audioInfo.bytes / 1024)}KB), 封面=${coverInfo.source}`,
    );
    console.log(
      `[window] 采样起点=${startSec}s (${formatTimecode(startSec)}), 长度=${opts.durationSec}s ` +
      `(窗口内命中=${analysis.densestWindow.hitsInWindow}, 滑条点=${analysis.densestWindow.slideConnsInWindow})`,
    );

    console.log(`[electron] 启动隔离实例 userData=${userDataDir}`);
    const launchEnv = { ...process.env, NODE_ENV: 'production' };
    delete launchEnv.ELECTRON_RUN_AS_NODE;

    app = await electron.launch({
      args: ['.', `--user-data-dir=${userDataDir}`],
      cwd: repoRoot,
      env: launchEnv,
    });

    const consoleLogs = [];
    const pageErrors = [];

    const mainEnv = await app.evaluate(async ({ app: electronApp, screen }) => {
      const display = screen.getPrimaryDisplay();
      let gpuInfo = null;
      try { gpuInfo = await electronApp.getGPUInfo('complete'); } catch {
        try { gpuInfo = await electronApp.getGPUInfo('basic'); } catch { /* ignore */ }
      }
      return {
        platform: process.platform,
        arch: process.arch,
        versions: {
          electron: process.versions.electron,
          chrome: process.versions.chrome,
          node: process.versions.node,
        },
        userData: electronApp.getPath('userData'),
        gpuFeatureStatus: electronApp.getGPUFeatureStatus(),
        gpuInfo,
        primaryDisplay: {
          size: display.size,
          workAreaSize: display.workAreaSize,
          scaleFactor: display.scaleFactor,
          displayFrequency: display.displayFrequency ?? null,
        },
      };
    });

    const page = await app.firstWindow();
    page.on('console', (msg) => {
      const type = msg.type();
      if (type === 'warning' || type === 'error' || /\[preview\]/i.test(msg.text())) {
        consoleLogs.push({ ts: Date.now(), type, text: msg.text() });
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
      console.error('[pageerror]', err.message);
    });

    await page.addInitScript(installRendererDiagnosticsInitScript);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);

    const cdp = await page.context().newCDPSession(page);

    // 1. 建工程并导入目标谱面（兼容中文 / 英文 OS locale）
    await page.getByRole('button', { name: /创建第一个工程|Create your first project/i }).first().click();
    await page.getByLabel(/工程名称|Project name/i).fill(`MacSimPerf-${opts.postId}`);
    await page.locator('[role="dialog"] button').filter({ hasText: /^(创建|Create)$/ }).last().click();
    await page.waitForTimeout(900);

    await page.getByRole('button', { name: /新增谱面|Add chart/i }).first().click();
    await page.waitForSelector('[role="dialog"] textarea', { timeout: 10000 });
    const chartJson = JSON.stringify(chartData.chart);
    await page.evaluate((text) => {
      const ta = document.querySelector('[role="dialog"] textarea');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, text);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }, chartJson);
    await page.waitForTimeout(200);
    await page.locator('[role="dialog"] button').filter({ hasText: /^(添加|Add)$/ }).last().click();
    await page.waitForTimeout(1200);

    // 2. 注入真实音频（audio.bin）+ 封面（cover.bin）+ 真实曲长并进入预览页
    let activeAudio = audioInfo;
    await patchProjectMediaAndReload(page, mainEnv.userData, { targetDuration, audioInfo: activeAudio, coverInfo });

    const staticModeBtn = page.locator('.preview-modes__btn').filter({ hasText: /静态|Static/i }).first();
    const videoModeBtn = page.locator('.preview-modes__btn').filter({ hasText: /动态|Dynamic/i }).first();

    const scenarioResults = {};
    let traceSummary = null;
    let audioClockStalledOnHeadless = false;

    const runScenario = async (name, cfg, runTrace) => {
      const vw = cfg.viewport?.w ?? opts.viewportW;
      const vh = cfg.viewport?.h ?? opts.viewportH;
      const scenarioStartSec = opts.forcedStartSec ?? (
        cfg.windowMode === 'hit' ? analysis.climaxWindow.startSec : analysis.densestWindow.startSec
      );
      console.log(
        `\n[scenario] === ${name} (viewport=${vw}x${vh}, dpr=${cfg.dpr}, start=${formatTimecode(scenarioStartSec)}, audio=${activeAudio.source}) ===`,
      );

      if (await page.locator('.pv-field__canvas').count()) {
        await staticModeBtn.click();
        await page.waitForTimeout(400);
      }

      await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vw,
        height: vh,
        deviceScaleFactor: cfg.dpr,
        mobile: false,
      });
      await page.waitForFunction(
        (expectedDpr) => Math.abs(window.devicePixelRatio - expectedDpr) < 0.01,
        cfg.dpr,
        { timeout: 5000 },
      );

      const prevDecodeCount = await page.evaluate((ablation) => {
        window.__simDiag.reset(ablation);
        return window.__simDiag.decodedBgms.length;
      }, cfg.ablation);

      const tEnter0 = Date.now();
      await videoModeBtn.click();
      await page.waitForTimeout(500);
      if (await page.locator('.pv-stage.is-empty').count()) {
        const emptyMsg = ((await page.locator('.pv-stage.is-empty').textContent()) ?? '').trim();
        throw new Error(`动态预览进入缺素材空态，请先运行素材取件：${emptyMsg}`);
      }

      await waitForSimReady(page, Boolean(activeAudio.filePath), prevDecodeCount, 45000);
      const coldWarmupMs = Date.now() - tEnter0;
      await page.waitForTimeout(400);

      await seekPreviewTo(page, scenarioStartSec);

      const res = await measureWindow(page, opts.durationSec);
      res.coldWarmupMs = coldWarmupMs;
      res.audioSource = activeAudio.source;
      res.config = { ...cfg, viewport: { w: vw, h: vh }, startSec: scenarioStartSec };

      console.log(
        `  -> frames=${res.frameSummary.frames}, avg=${res.frameSummary.avgMs}ms (${res.frameSummary.fps} fps), ` +
        `p95=${res.frameSummary.p95Ms}ms, max=${res.frameSummary.maxMs}ms, >20ms=${res.frameSummary.over20}, ` +
        `>33ms=${res.frameSummary.over33}, longTasks=${res.longTaskCount}, canvas=${res.canvas?.width}x${res.canvas?.height}, ` +
        `audioNodes=${res.audioNodesStarted}, audioDt=${res.audioClockDeltaSec}s, time=${res.startTimecode}->${res.endTimecode}`,
      );

      if (runTrace) {
        console.log(`[trace] 启动 CDP Tracing 采集（${name}，单独一轮不污染纯净 FPS）...`);
        await seekPreviewTo(page, scenarioStartSec);
        const traceEvents = [];
        const onTraceData = (ev) => {
          if (Array.isArray(ev.value)) traceEvents.push(...ev.value);
        };
        cdp.on('Tracing.dataCollected', onTraceData);
        await cdp.send('Tracing.start', {
          categories: 'devtools.timeline,gpu,cc,blink,v8.execute',
          transferMode: 'ReportEvents',
        });
        const traceDur = Math.min(opts.durationSec, 8);
        const tracedRun = await measureWindow(page, traceDur);
        await new Promise((resolve) => {
          cdp.once('Tracing.tracingComplete', resolve);
          void cdp.send('Tracing.end');
        });
        cdp.off('Tracing.dataCollected', onTraceData);

        traceSummary = {
          scenario: name,
          audioSource: activeAudio.source,
          durationSec: traceDur,
          tracedFrameSummary: tracedRun.frameSummary,
          ...summarizeCdpTrace(traceEvents),
        };
        fs.writeFileSync(
          path.join(opts.outDir, 'cdp-trace-summary.json'),
          JSON.stringify(traceSummary, null, 2),
          'utf8',
        );
        if (opts.saveRawTrace) {
          const gz = zlib.gzipSync(JSON.stringify({ traceEvents }));
          fs.writeFileSync(path.join(opts.outDir, `trace-${name}.json.gz`), gz);
          console.log(`[trace] 已保存原始 trace (${Math.round(gz.byteLength / 1024)} KB gzip)`);
        }
        console.log(`[trace] 汇总完成：events=${traceSummary.totalTraceEvents}, watchlist=${traceSummary.watchlist.length} 项`);
      }

      if (name === 'baseline-dpr2' || name === opts.scenarios[0]) {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
        if (shot?.data) {
          fs.writeFileSync(path.join(opts.outDir, `shot-${name}.png`), Buffer.from(shot.data, 'base64'));
        }
      }
      return res;
    };

    for (let i = 0; i < opts.scenarios.length; i++) {
      const name = opts.scenarios[i];
      const cfg = ALL_SCENARIOS[name];
      const isPrimaryTrace = opts.withTrace && name === 'baseline-dpr2';
      let res = await runScenario(name, cfg, isPrimaryTrace);

      // 关键兜底：若无头 CI 宿主机没有音频输出设备导致 AudioContext.currentTime 停转（时间码完全不前进），
      // 显式记录 audioClockStalledOnHeadless=true，并立即剥离音频重跑渲染链路（不让整轮 CI 空转报废！）
      if (i === 0 && activeAudio.filePath && !res.advanced && (res.audioClockDeltaSec ?? 0) < 0.05) {
        console.warn('[audio] ⚠️ 检测到当前无头宿主机 AudioContext 时钟未推进（缺少音频输出设备），保留带音频停转记录并切无音频合成时钟继续完成渲染诊断！');
        audioClockStalledOnHeadless = true;
        scenarioResults[`${name}-with-audio-stalled`] = res;
        activeAudio = { source: 'none-after-headless-audio-stall', fileName: null, filePath: null, bytes: 0 };
        await patchProjectMediaAndReload(page, mainEnv.userData, { targetDuration, audioInfo: activeAudio, coverInfo });
        res = await runScenario(name, cfg, isPrimaryTrace);
      }

      scenarioResults[name] = res;
    }

    // 若本次正常跑完了带音频的 baseline-dpr2，顺手再跑一组 no-audio-dpr2 对照，直接剥离 CoreAudio / AudioEngine 影响！
    if (activeAudio.filePath && opts.scenarios.includes('baseline-dpr2')) {
      activeAudio = { source: 'none-ablation', fileName: null, filePath: null, bytes: 0 };
      await patchProjectMediaAndReload(page, mainEnv.userData, { targetDuration, audioInfo: activeAudio, coverInfo });
      scenarioResults['no-audio-dpr2'] = await runScenario('no-audio-dpr2', ALL_SCENARIOS['baseline-dpr2'], false);
    }

    const report = {
      generatedAt: new Date().toISOString(),
      chart: {
        source: chartData.source,
        title: chartData.title,
        level: chartData.level ?? null,
        diff: chartData.diff ?? null,
        ...analysis,
      },
      media: {
        initialAudio: { source: audioInfo.source, fileName: audioInfo.fileName, bytes: audioInfo.bytes },
        cover: { source: coverInfo.source, fileName: coverInfo.fileName, bytes: coverInfo.bytes },
        audioClockStalledOnHeadless,
      },
      sampledWindow: { startSec, startTimecode: formatTimecode(startSec), durationSec: opts.durationSec },
      environment: mainEnv,
      scenarios: scenarioResults,
      consoleLogs,
      pageErrors,
      hasTraceSummary: traceSummary !== null,
    };

    const reportPath = path.join(opts.outDir, 'report.json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(`\n✓ 诊断报告已写入：${reportPath}`);

    if (pageErrors.length > 0) {
      console.error(`⚠ 运行期间检测到 ${pageErrors.length} 条未捕获 pageerror`);
      process.exitCode = 1;
    }
  } finally {
    if (app) await app.close().catch(() => {});
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(mediaTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error('[diag-sim-electron-perf] 失败:', err);
  process.exit(1);
});
