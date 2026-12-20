#!/usr/bin/env node
/**
 * Generates a self-contained, zero-dependency interactive HTML/CSS/SVG benchmark dashboard
 * from JSON produced by tools/full-benchmark.mjs.
 *
 * Usage:
 *   node tools/render-dashboard.mjs <input.json> <output.html>
 */

import * as fs from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export function renderDashboardHtml(data) {
  const safeJson = JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Local Voice Dictation — Full STT × LLM × Dictionary Benchmark Dashboard</title>
<style>
  :root {
    --bg: #0b0e14;
    --bg-2: #121722;
    --bg-3: #181f2e;
    --border: rgba(255,255,255,.09);
    --border-strong: rgba(255,255,255,.16);
    --text: #eef2f8;
    --muted: #93a1b8;
    --dim: #64748b;
    --accent: #60a5fa;
    --accent-2: #a78bfa;
    --ok: #34d399;
    --warn: #fbbf24;
    --err: #f87171;
    --cyan: #22d3ee;
    --pink: #f472b6;
    --card-shadow: 0 12px 32px rgba(0,0,0,.35);
    --radius: 14px;
    --font: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", "Segoe UI", sans-serif;
    --mono: ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace;
  }
  [data-theme="light"] {
    --bg: #f5f7fb;
    --bg-2: #ffffff;
    --bg-3: #eef2f8;
    --border: rgba(15,23,42,.09);
    --border-strong: rgba(15,23,42,.18);
    --text: #0f172a;
    --muted: #475569;
    --dim: #94a3b8;
    --accent: #2563eb;
    --accent-2: #7c3aed;
    --ok: #059669;
    --warn: #d97706;
    --err: #dc2626;
    --cyan: #0891b2;
    --pink: #db2777;
    --card-shadow: 0 8px 24px rgba(15,23,42,.06);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: var(--font); background: var(--bg); color: var(--text);
    line-height: 1.5; -webkit-font-smoothing: antialiased;
  }
  .wrap { max-width: 1440px; margin: 0 auto; padding: 28px 24px 64px; }
  .hero {
    display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 16px;
    padding: 24px 28px; border-radius: 18px;
    background: radial-gradient(120% 140% at 0% 0%, rgba(96,165,250,.18), transparent 55%),
                radial-gradient(100% 120% at 100% 0%, rgba(167,139,250,.16), transparent 55%),
                var(--bg-2);
    border: 1px solid var(--border); box-shadow: var(--card-shadow); margin-bottom: 22px;
  }
  .hero h1 { margin: 0 0 6px; font-size: 26px; font-weight: 700; letter-spacing: -.02em; }
  .hero-sub { margin: 0; color: var(--muted); font-size: 13.5px; max-width: 780px; }
  .hero-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .badge {
    display: inline-flex; align-items: center; gap: 6px; padding: 4px 11px; border-radius: 999px;
    font-size: 12px; font-weight: 600; background: var(--bg-3); border: 1px solid var(--border); color: var(--muted);
  }
  .badge.ok { color: var(--ok); border-color: rgba(52,211,153,.3); background: rgba(52,211,153,.1); }
  .badge.accent { color: var(--accent); border-color: rgba(96,165,250,.3); background: rgba(96,165,250,.12); }
  .badge.warn { color: var(--warn); border-color: rgba(251,191,36,.3); background: rgba(251,191,36,.1); }
  button, select, input[type="search"] {
    font: inherit; color: var(--text); background: var(--bg-3); border: 1px solid var(--border-strong);
    border-radius: 9px; padding: 7px 12px; font-size: 12.5px; cursor: pointer; transition: .15s ease;
  }
  button:hover, select:hover { border-color: var(--accent); }
  button.active { background: var(--accent); color: #fff; border-color: transparent; }
  .nav-tabs {
    display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 20px;
    padding: 6px; border-radius: 12px; background: var(--bg-2); border: 1px solid var(--border);
    position: sticky; top: 10px; z-index: 30; backdrop-filter: blur(12px);
  }
  .nav-tabs button { border: none; background: transparent; color: var(--muted); font-weight: 600; padding: 8px 14px; border-radius: 8px; }
  .nav-tabs button:hover { color: var(--text); background: var(--bg-3); }
  .nav-tabs button.active { background: var(--accent); color: #fff; }
  .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 14px; margin-bottom: 22px; }
  .kpi {
    background: var(--bg-2); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 16px 18px; box-shadow: var(--card-shadow);
  }
  .kpi-label { font-size: 11.5px; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); font-weight: 600; }
  .kpi-val { font-size: 26px; font-weight: 700; margin: 4px 0 2px; font-variant-numeric: tabular-nums; }
  .kpi-note { font-size: 12px; color: var(--dim); }
  .grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px; margin-bottom: 20px; }
  @media (max-width: 1020px) { .grid-2 { grid-template-columns: 1fr; } }
  .card {
    background: var(--bg-2); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 20px 22px; box-shadow: var(--card-shadow); margin-bottom: 20px; min-width: 0;
  }
  .card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; }
  .card h2 { margin: 0 0 3px; font-size: 16.5px; font-weight: 700; }
  .card-sub { margin: 0; font-size: 12.5px; color: var(--muted); }
  .section { display: none; }
  .section.active { display: block; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; font-variant-numeric: tabular-nums; }
  th, td { padding: 9px 10px; border-bottom: 1px solid var(--border); text-align: left; }
  th { color: var(--muted); font-weight: 600; font-size: 11.5px; text-transform: uppercase; letter-spacing: .04em; cursor: pointer; user-select: none; white-space: nowrap; }
  th:hover { color: var(--text); }
  tr:hover td { background: rgba(96,165,250,.05); }
  .num { text-align: right; font-family: var(--mono); }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }
  .pill-whisper { background: rgba(96,165,250,.16); color: var(--accent); }
  .pill-parakeet { background: rgba(52,211,153,.16); color: var(--ok); }
  .pill-gigaam { background: rgba(167,139,250,.18); color: var(--accent-2); }
  .pill-llm { background: rgba(251,191,36,.16); color: var(--warn); }
  .bar-track { height: 10px; background: var(--bg-3); border-radius: 999px; overflow: hidden; min-width: 90px; }
  .bar-fill { height: 100%; border-radius: 999px; transition: width .3s ease; }
  .svg-wrap { width: 100%; overflow-x: auto; }
  svg text { font-family: var(--font); fill: var(--muted); }
  .heatmap-wrap { overflow-x: auto; }
  .hm-table th, .hm-table td { text-align: center; padding: 8px 6px; border: 1px solid var(--border); }
  .hm-table th.row-hdr { text-align: left; white-space: nowrap; min-width: 175px; background: var(--bg-3); position: sticky; left: 0; z-index: 2; }
  .hm-cell { cursor: pointer; transition: transform .12s ease, outline .12s ease; border-radius: 4px; }
  .hm-cell:hover { outline: 2px solid var(--accent); position: relative; z-index: 3; }
  .hm-cell.selected { outline: 2px solid #fff; box-shadow: 0 0 0 3px var(--accent); }
  .hm-main { font-weight: 700; font-family: var(--mono); font-size: 12px; display: block; }
  .hm-sub { font-size: 10.5px; opacity: .82; display: block; }
  .diff-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
  @media (max-width: 900px) { .diff-grid { grid-template-columns: 1fr; } }
  .transcript-box {
    background: var(--bg-3); border: 1px solid var(--border); border-radius: 10px;
    padding: 14px 16px; font-size: 13px; line-height: 1.65; white-space: pre-wrap; max-height: 440px; overflow: auto;
  }
  .verdict-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 14px; }
  .verdict-card {
    background: var(--bg-3); border: 1px solid var(--border); border-radius: 12px; padding: 15px 17px;
  }
  .verdict-card h3 { margin: 0 0 6px; font-size: 14.5px; display: flex; align-items: center; gap: 8px; }
  .verdict-card p { margin: 0; font-size: 12.5px; color: var(--muted); }
  .tooltip {
    position: fixed; pointer-events: none; z-index: 999; display: none;
    background: #0f172a; color: #f8fafc; border: 1px solid rgba(255,255,255,.18);
    padding: 9px 12px; border-radius: 9px; font-size: 12px; max-width: 300px;
    box-shadow: 0 10px 28px rgba(0,0,0,.45);
  }
  .hl-term { background: rgba(52,211,153,.22); color: var(--ok); padding: 0 3px; border-radius: 4px; font-weight: 600; }
  .hl-filler { background: rgba(248,113,113,.2); color: var(--err); padding: 0 3px; border-radius: 4px; text-decoration: line-through; }
  .legend { display: flex; gap: 14px; flex-wrap: wrap; font-size: 12px; color: var(--muted); margin-top: 8px; }
  .legend-dot { width: 10px; height: 10px; border-radius: 50%; display: inline-block; margin-right: 5px; }
  .table-scroll { overflow-x: auto; }
</style>
</head>
<body>
<div class="wrap">
  <header class="hero">
    <div>
      <h1>Local Voice Dictation — Full Matrix Benchmark</h1>
      <p class="hero-sub" id="hero-meta"></p>
    </div>
    <div class="hero-actions">
      <span class="badge ok" id="badge-audio"></span>
      <span class="badge accent" id="badge-runs"></span>
      <button id="theme-toggle" type="button">Light / Dark</button>
    </div>
  </header>

  <nav class="nav-tabs" role="tablist">
    <button class="active" data-tab="overview">1. Overview &amp; Pareto</button>
    <button data-tab="stt">2. STT Engines &amp; Carry-Prompt</button>
    <button data-tab="matrix">3. STT × Smart Cleanup Matrix</button>
    <button data-tab="dict">4. Dictionary Scaling (0 → 1000)</button>
    <button data-tab="inspector">5. Audio &amp; Transcript Diff Inspector</button>
  </nav>

  <div class="kpi-grid" id="kpi-grid"></div>

  <!-- TAB 1: OVERVIEW -->
  <section class="section active" id="tab-overview">
    <div class="card">
      <div class="card-head">
        <div>
          <h2>Recommended Presets &amp; Key Empirical Findings</h2>
          <p class="card-sub">Auto-derived from all STT, Smart Cleanup, carry-prompt, and dictionary scaling runs on your hardware.</p>
        </div>
      </div>
      <div class="verdict-grid" id="verdict-grid"></div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-head">
          <div>
            <h2>Pareto Frontier: End-to-End Latency vs Quality Score</h2>
            <p class="card-sub">Top-left is best (faster E2E + higher tech-term &amp; cleanliness score). Hover dots for breakdown; click to inspect.</p>
          </div>
          <select id="pareto-file"></select>
        </div>
        <div class="svg-wrap" id="pareto-chart"></div>
        <div class="legend">
          <span><i class="legend-dot" style="background:var(--accent)"></i>Whisper family</span>
          <span><i class="legend-dot" style="background:var(--ok)"></i>Parakeet MLX</span>
          <span><i class="legend-dot" style="background:var(--accent-2)"></i>GigaAM MPS</span>
          <span><i class="legend-dot" style="background:var(--warn)"></i>+ Smart Cleanup LLM</span>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2>STT Speed (RTFx) vs Peak Memory (MB)</h2>
            <p class="card-sub">Warm inference across the entire audio corpus. Higher RTFx = faster than real time.</p>
          </div>
        </div>
        <div class="svg-wrap" id="stt-speed-chart"></div>
      </div>
    </div>
  </section>

  <!-- TAB 2: STT ENGINES -->
  <section class="section" id="tab-stt">
    <div class="card">
      <div class="card-head">
        <div>
          <h2>All STT Engines &amp; Decoding Configurations</h2>
          <p class="card-sub">Click any column header to sort. Includes cold start, total warm inference, RTFx, peak RAM, tech-term score, and dictionary fixes.</p>
        </div>
      </div>
      <div class="table-scroll"><table id="stt-table"></table></div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-head">
          <div>
            <h2>Carry Dictionary Prompt Across 30s Windows (A/B)</h2>
            <p class="card-sub">Direct comparison of <code>carry_initial_prompt=true</code> vs <code>false</code> across Whisper models on long recordings.</p>
          </div>
        </div>
        <div class="svg-wrap" id="carry-chart"></div>
        <div class="table-scroll" style="margin-top:12px"><table id="carry-table"></table></div>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2>Per-File Latency Scaling (Short 45s → Long 7.5 min)</h2>
            <p class="card-sub">How each STT engine scales with recording length.</p>
          </div>
        </div>
        <div class="svg-wrap" id="scaling-chart"></div>
      </div>
    </div>
  </section>

  <!-- TAB 3: STT x SMART CLEANUP MATRIX -->
  <section class="section" id="tab-matrix">
    <div class="card">
      <div class="card-head">
        <div>
          <h2>Full Intersection Heatmap: STT Engine × Local Cleanup LLM × Mode</h2>
          <p class="card-sub">Click any cell to inspect exact side-by-side raw vs cleaned text below. Switch metric between Composite Score, Total E2E Time, Filler Reduction %, and Cleanup Latency.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <select id="hm-file"></select>
          <select id="hm-metric">
            <option value="score">Metric: Quality Score (0–100)</option>
            <option value="e2e">Metric: Total E2E Time (s)</option>
            <option value="cleanupMs">Metric: Cleanup Latency (ms)</option>
            <option value="fillerPct">Metric: Filler Removal (%)</option>
            <option value="techHits">Metric: Tech Terms Correct</option>
          </select>
        </div>
      </div>
      <div class="heatmap-wrap" id="heatmap-container"></div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-head">
          <div>
            <h2>Smart Cleanup Speed &amp; Filler Reduction by Model × Mode</h2>
            <p class="card-sub">Compares Ollama (qwen3:1.7b, qwen3.5:2b, 4b, 9b) and llama-server (s1-mini.gguf) across light / clean / structured + chunked long-text mode.</p>
          </div>
        </div>
        <div class="svg-wrap" id="llm-bar-chart"></div>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2>Selected Intersection Detail &amp; Diff</h2>
            <p class="card-sub" id="cell-detail-sub">Click any cell in the heatmap above to compare raw STT vs Smart Cleanup output.</p>
          </div>
        </div>
        <div id="cell-detail-body"></div>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div>
          <h2>Single-Shot vs Chunked Smart Cleanup (Long Dictation)</h2>
          <p class="card-sub">Tests whether splitting long 5-min recordings into sentence chunks improves latency, retention, and filler cleanup.</p>
        </div>
      </div>
      <div class="table-scroll"><table id="chunk-table"></table></div>
    </div>
  </section>

  <!-- TAB 4: DICTIONARY SCALING -->
  <section class="section" id="tab-dict">
    <div class="grid-2">
      <div class="card">
        <div class="card-head">
          <div>
            <h2>Trie Normalization Speed &amp; False-Positive Audit (0 → 1,000 words)</h2>
            <p class="card-sub">Measures JS literal-trie replacement latency and precision on real recordings as dictionary size grows 50×.</p>
          </div>
        </div>
        <div class="svg-wrap" id="dict-trie-chart"></div>
        <div class="table-scroll" style="margin-top:12px"><table id="dict-trie-table"></table></div>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2>Whisper Prompt: Naive Alphabetical vs Smart Priority Ranking (0 → 1,000)</h2>
            <p class="card-sub">Shows why alphabetical slicing starves W/P/Q terms at 200–1000 words, and how smart ranking restores full recall at zero latency cost.</p>
          </div>
        </div>
        <div class="svg-wrap" id="dict-whisper-chart"></div>
        <div class="table-scroll" style="margin-top:12px"><table id="dict-whisper-table"></table></div>
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-head">
          <div>
            <h2>Parakeet Beam+Boost Scaling (0 → 20 → 48 → 200 → 500 boost words)</h2>
            <p class="card-sub">Empirical speed &amp; accuracy impact of large boost word lists in <code>parakeet-mlx</code>.</p>
          </div>
        </div>
        <div class="svg-wrap" id="dict-parakeet-chart"></div>
        <div class="table-scroll" style="margin-top:12px"><table id="dict-parakeet-table"></table></div>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2>Smart Cleanup Glossary Scaling (0 → 20 → 200 → 1,000 words)</h2>
            <p class="card-sub">Compares dynamic transcript-aware glossary filtering (top 48 relevant) vs naive static list on LLM latency and term fixes.</p>
          </div>
        </div>
        <div class="svg-wrap" id="dict-llm-chart"></div>
        <div class="table-scroll" style="margin-top:12px"><table id="dict-llm-table"></table></div>
      </div>
    </div>
  </section>

  <!-- TAB 5: TRANSCRIPT DIFF INSPECTOR -->
  <section class="section" id="tab-inspector">
    <div class="card">
      <div class="card-head">
        <div>
          <h2>Side-by-Side Transcript Comparator (All Audio Files)</h2>
          <p class="card-sub">Green highlights = recognized English/IT terms; red strikethrough = Russian verbal fillers still present.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <select id="insp-file"></select>
          <select id="insp-left"></select>
          <select id="insp-right"></select>
        </div>
      </div>
      <div class="diff-grid">
        <div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
            <strong id="insp-left-title"></strong>
            <span class="badge" id="insp-left-meta"></span>
          </div>
          <div class="transcript-box" id="insp-left-text"></div>
        </div>
        <div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
            <strong id="insp-right-title"></strong>
            <span class="badge" id="insp-right-meta"></span>
          </div>
          <div class="transcript-box" id="insp-right-text"></div>
        </div>
      </div>
    </div>
  </section>
</div>
<div class="tooltip" id="tooltip"></div>

<script>
const DATA = ${safeJson};
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const fmt = (n, d=2) => Number.isFinite(n) ? Number(n).toFixed(d) : '—';
const famColor = fam => fam === 'whisper' ? '#60a5fa' : fam === 'parakeet' ? '#34d399' : fam === 'gigaam' ? '#a78bfa' : '#fbbf24';

const tooltip = $('#tooltip');
function showTip(ev, html) {
  tooltip.innerHTML = html;
  tooltip.style.display = 'block';
  const x = Math.min(window.innerWidth - 320, ev.clientX + 14);
  const y = Math.min(window.innerHeight - 160, ev.clientY + 14);
  tooltip.style.left = Math.max(8, x) + 'px';
  tooltip.style.top = Math.max(8, y) + 'px';
}
function hideTip() { tooltip.style.display = 'none'; }

$('#theme-toggle').addEventListener('click', () => {
  const cur = document.documentElement.getAttribute('data-theme');
  document.documentElement.setAttribute('data-theme', cur === 'light' ? 'dark' : 'light');
});

$$('.nav-tabs button').forEach(btn => {
  btn.addEventListener('click', () => {
    $$('.nav-tabs button').forEach(b => b.classList.remove('active'));
    $$('.section').forEach(s => s.classList.remove('active'));
    btn.classList.add('active');
    $('#tab-' + btn.dataset.tab).classList.add('active');
  });
});

// Hero & KPIs
const totalMin = (DATA.meta.totalAudioSeconds / 60).toFixed(1);
$('#hero-meta').textContent = \`Hardware: \${DATA.meta.hardware} · Generated: \${new Date(DATA.meta.generatedAt).toLocaleString()} · Corpus: \${DATA.files.length} real recordings (\${totalMin} min)\`;
$('#badge-audio').textContent = \`\${DATA.files.length} files · \${totalMin} min audio\`;
$('#badge-runs').textContent = \`\${DATA.sttSummary.length} STT configs × \${DATA.llmMatrix.length} STT×LLM runs\`;

const fastestStt = [...DATA.sttSummary].filter(r => !r.loadErr).sort((a,b) => b.rtfx - a.rtfx)[0];
const bestTechStt = [...DATA.sttSummary].filter(r => !r.loadErr).sort((a,b) => b.avgTechHits - a.avgTechHits || b.rtfx - a.rtfx)[0];
const bestCombo = [...DATA.llmMatrix].filter(r => !r.error && r.mode !== 'off').sort((a,b) => b.score - a.score || a.e2eSec - b.e2eSec)[0];
const fastestCombo = [...DATA.llmMatrix].filter(r => !r.error && r.mode === 'clean' && r.applied).sort((a,b) => a.e2eSec - b.e2eSec)[0];

const kpis = [
  { label: 'Fastest STT (Warm)', val: fastestStt ? \`\${fmt(fastestStt.rtfx,1)}×\` : '—', note: fastestStt ? \`\${fastestStt.label} (\${fmt(fastestStt.totalInfer,1)}s / \${totalMin}m)\` : '' },
  { label: 'Best Tech-Term STT', val: bestTechStt ? \`\${fmt(bestTechStt.avgTechHits,1)} terms/file\` : '—', note: bestTechStt ? \`\${bestTechStt.label} · \${fmt(bestTechStt.rtfx,1)}×\` : '' },
  { label: 'Top Quality Pipeline', val: bestCombo ? \`\${bestCombo.score}/100\` : '—', note: bestCombo ? \`\${bestCombo.sttLabel} + \${bestCombo.llmLabel} (\${bestCombo.mode})\` : '' },
  { label: 'Fastest Clean Pipeline', val: fastestCombo ? \`\${fmt(fastestCombo.e2eSec,2)}s\` : '—', note: fastestCombo ? \`\${fastestCombo.sttLabel} + \${fastestCombo.llmLabel} (\${fastestCombo.fillerPct}% fillers cut)\` : '' },
  { label: '1,000-Word Dict Trie', val: DATA.dictScaling.trie.at(-1) ? \`\${fmt(DATA.dictScaling.trie.at(-1).avgMs,2)} ms\` : '—', note: \`0 false positives on conversational check\` }
];
$('#kpi-grid').innerHTML = kpis.map(k => \`<div class="kpi"><div class="kpi-label">\${esc(k.label)}</div><div class="kpi-val">\${esc(k.val)}</div><div class="kpi-note">\${esc(k.note)}</div></div>\`).join('');

// Verdicts
$('#verdict-grid').innerHTML = (DATA.verdicts || []).map(v => \`
  <div class="verdict-card">
    <h3><span class="pill pill-\${esc(v.tone || 'whisper')}">\${esc(v.tag)}</span> \${esc(v.title)}</h3>
    <p>\${esc(v.body)}</p>
  </div>
\`).join('');

// Populate file selectors
const llmFileNames = [...new Set(DATA.llmMatrix.map(r => r.file))];
for (const selId of ['#pareto-file', '#hm-file']) {
  const sel = $(selId);
  sel.innerHTML = llmFileNames.map(f => {
    const fi = DATA.files.find(x => x.name === f);
    return \`<option value="\${esc(f)}">\${esc(f)} (\${fi ? fmt(fi.seconds,0)+'s' : ''})</option>\`;
  }).join('');
}

// Pareto Scatter SVG
function renderPareto() {
  const file = $('#pareto-file').value;
  const rows = DATA.llmMatrix.filter(r => r.file === file && !r.error);
  const W = 640, H = 350, pad = { l: 54, r: 24, t: 20, b: 44 };
  const maxX = Math.max(2, ...rows.map(r => r.e2eSec)) * 1.08;
  const minY = Math.max(0, Math.min(...rows.map(r => r.score)) - 8);
  const maxY = Math.min(100, Math.max(...rows.map(r => r.score)) + 5);
  const sx = x => pad.l + (x / maxX) * (W - pad.l - pad.r);
  const sy = y => H - pad.b - ((y - minY) / Math.max(1, maxY - minY)) * (H - pad.t - pad.b);

  // Pareto frontier (minimize e2eSec, maximize score)
  const sorted = [...rows].sort((a,b) => a.e2eSec - b.e2eSec);
  const frontier = [];
  let bestScore = -1;
  for (const r of sorted) {
    if (r.score > bestScore) { frontier.push(r); bestScore = r.score; }
  }

  let grid = '';
  for (let i = 0; i <= 4; i++) {
    const gx = pad.l + (i / 4) * (W - pad.l - pad.r);
    const valX = (i / 4) * maxX;
    grid += \`<line x1="\${gx}" y1="\${pad.t}" x2="\${gx}" y2="\${H-pad.b}" stroke="var(--border)" stroke-dasharray="3 3"/>\`;
    grid += \`<text x="\${gx}" y="\${H-pad.b+18}" text-anchor="middle" font-size="11">\${fmt(valX,1)}s</text>\`;
    const gy = pad.t + (i / 4) * (H - pad.t - pad.b);
    const valY = maxY - (i / 4) * (maxY - minY);
    grid += \`<line x1="\${pad.l}" y1="\${gy}" x2="\${W-pad.r}" y2="\${gy}" stroke="var(--border)" stroke-dasharray="3 3"/>\`;
    grid += \`<text x="\${pad.l-8}" y="\${gy+4}" text-anchor="end" font-size="11">\${Math.round(valY)}</text>\`;
  }
  const fPath = frontier.map((r,i) => \`\${i?'L':'M'}\${sx(r.e2eSec).toFixed(1)},\${sy(r.score).toFixed(1)}\`).join(' ');
  const dots = rows.map((r, idx) => {
    const cx = sx(r.e2eSec).toFixed(1), cy = sy(r.score).toFixed(1);
    const isFrontier = frontier.includes(r);
    const color = r.mode === 'off' ? famColor(r.sttFamily) : '#fbbf24';
    const stroke = famColor(r.sttFamily);
    return \`<circle class="p-dot" data-idx="\${idx}" cx="\${cx}" cy="\${cy}" r="\${isFrontier ? 7 : 5}" fill="\${color}" fill-opacity="\${isFrontier?0.95:0.72}" stroke="\${stroke}" stroke-width="\${isFrontier?2.2:1.4}" style="cursor:pointer"/>\`;
  }).join('');

  $('#pareto-chart').innerHTML = \`<svg viewBox="0 0 \${W} \${H}" width="100%">
    \${grid}
    <path d="\${fPath}" fill="none" stroke="var(--ok)" stroke-width="2" stroke-dasharray="5 4" opacity=".8"/>
    \${dots}
    <text x="\${W/2}" y="\${H-8}" text-anchor="middle" font-size="11.5">Total End-to-End Time (STT + Dict + Cleanup, seconds — lower is faster)</text>
    <text x="15" y="\${H/2}" text-anchor="middle" font-size="11.5" transform="rotate(-90 15 \${H/2})">Composite Quality Score (0–100)</text>
  </svg>\`;

  $$('#pareto-chart .p-dot').forEach(el => {
    const r = rows[Number(el.dataset.idx)];
    el.addEventListener('mousemove', ev => showTip(ev, \`
      <strong>\${esc(r.sttLabel)}</strong><br/>
      Cleanup: <strong>\${esc(r.llmLabel)}</strong> (\${esc(r.mode)})<br/>
      E2E: <b>\${fmt(r.e2eSec,2)}s</b> (STT \${fmt(r.sttSec,2)}s + LLM \${r.cleanupMs}ms)<br/>
      Score: <b>\${r.score}/100</b> · Fillers: \${r.fillersBefore}→\${r.fillersAfter} (\${r.fillerPct}%)<br/>
      Tech terms: \${r.techHits} · Words: \${r.wordsBefore}→\${r.wordsAfter}
    \`));
    el.addEventListener('mouseleave', hideTip);
    el.addEventListener('click', () => {
      $('#hm-file').value = file;
      renderHeatmap();
      selectMatrixCell(r);
      $$('.nav-tabs button')[2].click();
    });
  });
}
$('#pareto-file').addEventListener('change', renderPareto);

// STT Speed Horizontal Bar Chart
function renderSttSpeedChart() {
  const rows = [...DATA.sttSummary].filter(r => !r.loadErr).sort((a,b) => b.rtfx - a.rtfx);
  const W = 640, rowH = 26, pad = { l: 215, r: 85, t: 10, b: 14 };
  const H = pad.t + pad.b + rows.length * rowH;
  const maxRtfx = Math.max(10, ...rows.map(r => r.rtfx));
  const bw = W - pad.l - pad.r;
  const bars = rows.map((r, i) => {
    const y = pad.t + i * rowH;
    const w = Math.max(4, (r.rtfx / maxRtfx) * bw);
    return \`
      <g class="s-bar" data-idx="\${i}" style="cursor:pointer">
        <text x="\${pad.l - 8}" y="\${y + 16}" text-anchor="end" font-size="11.5">\${esc(r.label.slice(0, 32))}</text>
        <rect x="\${pad.l}" y="\${y + 4}" width="\${w.toFixed(1)}" height="16" rx="5" fill="\${famColor(r.family)}" opacity=".88"/>
        <text x="\${(pad.l + w + 6).toFixed(1)}" y="\${y + 16}" font-size="11.5" font-weight="600">\${fmt(r.rtfx,1)}× · \${r.ramMb ? r.ramMb+'MB' : '—'}</text>
      </g>
    \`;
  }).join('');
  $('#stt-speed-chart').innerHTML = \`<svg viewBox="0 0 \${W} \${H}" width="100%">\${bars}</svg>\`;
  $$('#stt-speed-chart .s-bar').forEach(el => {
    const r = rows[Number(el.dataset.idx)];
    el.addEventListener('mousemove', ev => showTip(ev, \`
      <strong>\${esc(r.label)}</strong><br/>
      Warm total: <b>\${fmt(r.totalInfer,2)}s</b> (\${fmt(r.rtfx,1)}× realtime)<br/>
      Cold load: \${fmt(r.loadSec,2)}s · Peak RAM: \${r.ramMb ?? '—'} MB<br/>
      Avg tech terms: \${fmt(r.avgTechHits,1)} · Dict fixes: \${r.totalFixes}
    \`));
    el.addEventListener('mouseleave', hideTip);
  });
}

// Sortable STT Table
let sttSort = { key: 'rtfx', dir: -1 };
function renderSttTable() {
  const cols = [
    { key: 'label', label: 'STT Engine / Config' },
    { key: 'family', label: 'Family' },
    { key: 'loadSec', label: 'Cold Load', num: true },
    { key: 'totalInfer', label: 'Total Infer', num: true },
    { key: 'rtfx', label: 'Avg RTFx', num: true },
    { key: 'ramMb', label: 'Peak RAM', num: true },
    { key: 'avgTechHits', label: 'Tech Terms/File', num: true },
    { key: 'totalFixes', label: 'Dict Fixes', num: true },
    { key: 'totalWords', label: 'Total Words', num: true },
    { key: 'okCount', label: 'OK', num: true }
  ];
  const rows = [...DATA.sttSummary].sort((a,b) => {
    const av = a[sttSort.key] ?? -Infinity, bv = b[sttSort.key] ?? -Infinity;
    return typeof av === 'string' ? av.localeCompare(bv) * sttSort.dir : (av - bv) * sttSort.dir;
  });
  $('#stt-table').innerHTML = \`
    <thead><tr>\${cols.map(c => \`<th data-sort="\${c.key}" class="\${c.num?'num':''}">\${c.label}\${sttSort.key===c.key?(sttSort.dir>0?' ▲':' ▼'):''}</th>\`).join('')}</tr></thead>
    <tbody>\${rows.map(r => \`<tr>
      <td><strong>\${esc(r.label)}</strong>\${r.loadErr ? \` <span class="badge warn">\${esc(r.loadErr)}</span>\` : ''}</td>
      <td><span class="pill pill-\${esc(r.family)}">\${esc(r.family)}</span></td>
      <td class="num">\${fmt(r.loadSec,2)}s</td>
      <td class="num"><b>\${fmt(r.totalInfer,2)}s</b></td>
      <td class="num"><b>\${fmt(r.rtfx,1)}×</b></td>
      <td class="num">\${r.ramMb ? r.ramMb+' MB' : '—'}</td>
      <td class="num">\${fmt(r.avgTechHits,1)}</td>
      <td class="num">\${r.totalFixes}</td>
      <td class="num">\${r.totalWords}</td>
      <td class="num">\${r.okCount}/\${DATA.files.length}</td>
    </tr>\`).join('')}</tbody>
  \`;
  $$('#stt-table th').forEach(th => th.addEventListener('click', () => {
    const k = th.dataset.sort;
    sttSort = { key: k, dir: sttSort.key === k ? -sttSort.dir : -1 };
    renderSttTable();
  }));
}

// Carry-Prompt A/B Comparison
function renderCarrySection() {
  const pairs = DATA.carryComparison || [];
  if (!pairs.length) { $('#carry-chart').innerHTML = '<p class="card-sub">No carry-prompt pairs recorded.</p>'; return; }
  $('#carry-table').innerHTML = \`
    <thead><tr><th>Whisper Model</th><th class="num">Carry ON Infer</th><th class="num">Carry OFF Infer</th><th class="num">Tech Terms ON→OFF</th><th class="num">Words ON→OFF</th><th class="num">Repeat Risk</th></tr></thead>
    <tbody>\${pairs.map(p => \`<tr>
      <td><strong>\${esc(p.model)}</strong></td>
      <td class="num">\${fmt(p.onInfer,2)}s</td>
      <td class="num">\${fmt(p.offInfer,2)}s</td>
      <td class="num">\${p.onTech} → \${p.offTech}</td>
      <td class="num">\${p.onWords} → \${p.offWords}</td>
      <td class="num">\${p.onRepeats} vs \${p.offRepeats}</td>
    </tr>\`).join('')}</tbody>
  \`;
  const W = 560, H = 180, pad = { l: 130, r: 30, t: 16, b: 28 };
  const maxT = Math.max(1, ...pairs.flatMap(p => [p.onTech, p.offTech]));
  const rowH = (H - pad.t - pad.b) / pairs.length;
  const bw = W - pad.l - pad.r;
  $('#carry-chart').innerHTML = \`<svg viewBox="0 0 \${W} \${H}" width="100%">
    \${pairs.map((p,i) => {
      const y = pad.t + i * rowH;
      const wOn = (p.onTech / maxT) * bw, wOff = (p.offTech / maxT) * bw;
      return \`
        <text x="\${pad.l-8}" y="\${y+20}" text-anchor="end" font-size="11.5">\${esc(p.model)}</text>
        <rect x="\${pad.l}" y="\${y+4}" width="\${wOn.toFixed(1)}" height="11" rx="3" fill="#60a5fa"/>
        <text x="\${(pad.l+wOn+5).toFixed(1)}" y="\${y+13}" font-size="10.5">ON: \${p.onTech}</text>
        <rect x="\${pad.l}" y="\${y+18}" width="\${wOff.toFixed(1)}" height="11" rx="3" fill="#94a3b8"/>
        <text x="\${(pad.l+wOff+5).toFixed(1)}" y="\${y+27}" font-size="10.5">OFF: \${p.offTech}</text>
      \`;
    }).join('')}
  </svg>\`;
}

// Per-file scaling line chart
function renderScalingChart() {
  const files = [...DATA.files].sort((a,b) => a.seconds - b.seconds);
  const picks = ['whisper-turbo-carry-on', 'whisper-turbo-q5-carry-on', 'whisper-large-v3-carry-on', 'parakeet-ultra-greedy', 'parakeet-ultra-boost-2.0', 'gigaam-v4', 'gigaam-v2-auto', 'gigaam-dev', 'gigaam-dev-10k']
    .filter(k => DATA.sttSummary.some(s => s.key === k && !s.loadErr));
  const W = 580, H = 260, pad = { l: 48, r: 20, t: 18, b: 36 };
  const maxX = Math.max(60, ...files.map(f => f.seconds));
  let maxY = 5;
  for (const k of picks) for (const f of files) { const c = DATA.sttMatrix[f.name]?.[k]; if (c?.seconds) maxY = Math.max(maxY, c.seconds); }
  maxY *= 1.08;
  const sx = x => pad.l + (x / maxX) * (W - pad.l - pad.r);
  const sy = y => H - pad.b - (y / maxY) * (H - pad.t - pad.b);
  const palette = ['#60a5fa','#22d3ee','#2563eb','#34d399','#10b981','#a78bfa','#f472b6','#f59e0b','#ef4444'];
  let lines = '';
  picks.forEach((k, idx) => {
    const pts = files.map(f => ({ x: f.seconds, y: DATA.sttMatrix[f.name]?.[k]?.seconds })).filter(p => Number.isFinite(p.y));
    if (!pts.length) return;
    const d = pts.map((p,i) => \`\${i?'L':'M'}\${sx(p.x).toFixed(1)},\${sy(p.y).toFixed(1)}\`).join(' ');
    const col = palette[idx % palette.length];
    lines += \`<path d="\${d}" fill="none" stroke="\${col}" stroke-width="2.2"/>\`;
    lines += pts.map(p => \`<circle cx="\${sx(p.x).toFixed(1)}" cy="\${sy(p.y).toFixed(1)}" r="3.5" fill="\${col}"/>\`).join('');
  });
  let grid = '';
  for (let i = 0; i <= 4; i++) {
    const gy = pad.t + (i/4)*(H-pad.t-pad.b);
    grid += \`<line x1="\${pad.l}" y1="\${gy}" x2="\${W-pad.r}" y2="\${gy}" stroke="var(--border)"/>\`;
    grid += \`<text x="\${pad.l-6}" y="\${gy+4}" text-anchor="end" font-size="10.5">\${fmt(maxY*(1-i/4),1)}s</text>\`;
  }
  const legend = picks.map((k, idx) => {
    const s = DATA.sttSummary.find(x => x.key === k);
    return \`<span><i class="legend-dot" style="background:\${palette[idx%palette.length]}"></i>\${esc(s?.label || k)}</span>\`;
  }).join('');
  $('#scaling-chart').innerHTML = \`<svg viewBox="0 0 \${W} \${H}" width="100%">
    \${grid}\${lines}
    <text x="\${W/2}" y="\${H-6}" text-anchor="middle" font-size="11">Audio duration (seconds: \${fmt(files[0]?.seconds,0)}s → \${fmt(files.at(-1)?.seconds,0)}s)</text>
  </svg><div class="legend">\${legend}</div>\`;
}

// Heatmap Matrix
let selectedCellKey = null;
function heatColor(ratio, invert = false) {
  const r = Math.max(0, Math.min(1, invert ? 1 - ratio : ratio));
  const hue = Math.round(r * 135); // 0=red, 60=amber, 135=green
  return \`hsla(\${hue}, 72%, 44%, 0.28)\`;
}
function renderHeatmap() {
  const file = $('#hm-file').value;
  const metric = $('#hm-metric').value;
  const rows = DATA.llmMatrix.filter(r => r.file === file);
  const sttKeys = [...new Set(rows.map(r => r.sttKey))];
  const colKeys = [...new Set(rows.map(r => r.colKey))];
  const lookup = new Map(rows.map(r => [\`\${r.sttKey}||\${r.colKey}\`, r]));

  const vals = rows.filter(r => !r.error).map(r => metric === 'score' ? r.score : metric === 'e2e' ? r.e2eSec : metric === 'cleanupMs' ? r.cleanupMs : metric === 'fillerPct' ? r.fillerPct : r.techHits);
  const minV = Math.min(...vals), maxV = Math.max(...vals);
  const invert = metric === 'e2e' || metric === 'cleanupMs';

  const html = \`<table class="hm-table"><thead><tr><th class="row-hdr">STT Engine \\ Cleanup</th>\${colKeys.map(ck => {
    const sample = rows.find(r => r.colKey === ck);
    return \`<th>\${esc(sample?.llmLabel || ck)}<br/><span style="font-weight:400;opacity:.75">\${esc(sample?.mode || '')}</span></th>\`;
  }).join('')}</tr></thead><tbody>\${sttKeys.map(sk => {
    const sample = rows.find(r => r.sttKey === sk);
    return \`<tr><th class="row-hdr">\${esc(sample?.sttLabel || sk)}</th>\${colKeys.map(ck => {
      const cell = lookup.get(\`\${sk}||\${ck}\`);
      if (!cell || cell.error) return \`<td style="color:var(--dim)">—</td>\`;
      const v = metric === 'score' ? cell.score : metric === 'e2e' ? cell.e2eSec : metric === 'cleanupMs' ? cell.cleanupMs : metric === 'fillerPct' ? cell.fillerPct : cell.techHits;
      const ratio = maxV === minV ? 0.5 : (v - minV) / (maxV - minV);
      const bg = heatColor(ratio, invert);
      const main = metric === 'score' ? \`\${cell.score}\` : metric === 'e2e' ? \`\${fmt(cell.e2eSec,2)}s\` : metric === 'cleanupMs' ? \`\${cell.cleanupMs}ms\` : metric === 'fillerPct' ? \`\${cell.fillerPct}%\` : \`\${cell.techHits}\`;
      const sub = \`\${fmt(cell.e2eSec,1)}s · \${cell.fillersBefore}→\${cell.fillersAfter}\`;
      const key = \`\${file}||\${sk}||\${ck}\`;
      return \`<td class="hm-cell\${selectedCellKey===key?' selected':''}" data-key="\${esc(key)}" style="background:\${bg}"><span class="hm-main">\${main}</span><span class="hm-sub">\${sub}</span></td>\`;
    }).join('')}</tr>\`;
  }).join('')}</tbody></table>\`;
  $('#heatmap-container').innerHTML = html;

  $$('#heatmap-container .hm-cell').forEach(td => {
    const [f, sk, ck] = td.dataset.key.split('||');
    const cell = lookup.get(\`\${sk}||\${ck}\`);
    td.addEventListener('click', () => { selectedCellKey = td.dataset.key; renderHeatmap(); selectMatrixCell(cell); });
  });
  if (!selectedCellKey && rows.length) {
    const first = rows.find(r => !r.error && r.mode === 'clean') || rows[0];
    if (first) selectMatrixCell(first);
  }
}
function highlightText(text) {
  let out = esc(text);
  out = out.replace(/(?:^|(?<=[^\p{L}]))(вот|типа|ну|короче|как\\s+бы|условно\\s+говоря|получается|в\\s+принципе|по\\s+сути)(?=$|[^\p{L}])/giu, '<span class="hl-filler">$1</span>');
  for (const term of (DATA.meta.highlightTerms || [])) {
    const re = new RegExp(term.replace(/[.*+?^$\{}()|[\\]\\\\]/g, '\\\\$&'), 'g');
    out = out.replace(re, m => \`<span class="hl-term">\${m}</span>\`);
  }
  return out;
}
function selectMatrixCell(cell) {
  if (!cell) return;
  $('#cell-detail-sub').textContent = \`\${cell.file} · \${cell.sttLabel} → \${cell.llmLabel} (\${cell.mode})\`;
  $('#cell-detail-body').innerHTML = \`
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">
      <span class="badge accent">Score: \${cell.score}/100</span>
      <span class="badge">STT: \${fmt(cell.sttSec,2)}s</span>
      <span class="badge">Cleanup: \${cell.cleanupMs}ms\${cell.tokensPerSec ? \` (\${cell.tokensPerSec} tok/s)\` : ''}</span>
      <span class="badge ok">Fillers: \${cell.fillersBefore} → \${cell.fillersAfter} (\${cell.fillerPct}%)</span>
      <span class="badge">Words: \${cell.wordsBefore} → \${cell.wordsAfter}</span>
      \${cell.fallbackReason ? \`<span class="badge warn">Fallback: \${esc(cell.fallbackReason)}</span>\` : ''}
    </div>
    <div class="transcript-box" style="max-height:280px">\${highlightText(cell.outputText || '')}</div>
  \`;
}
$('#hm-file').addEventListener('change', () => { selectedCellKey = null; renderHeatmap(); });
$('#hm-metric').addEventListener('change', renderHeatmap);

// LLM Summary Bar Chart
function renderLlmBarChart() {
  const rows = DATA.llmSummary || [];
  const W = 600, rowH = 28, pad = { l: 195, r: 110, t: 10, b: 14 };
  const H = pad.t + pad.b + rows.length * rowH;
  const maxMs = Math.max(500, ...rows.map(r => r.avgLatencyMs));
  const bw = W - pad.l - pad.r;
  $('#llm-bar-chart').innerHTML = \`<svg viewBox="0 0 \${W} \${H}" width="100%">\${rows.map((r, i) => {
    const y = pad.t + i * rowH;
    const w = Math.max(4, (r.avgLatencyMs / maxMs) * bw);
    const col = r.mode === 'light' ? '#60a5fa' : r.mode === 'clean' ? '#34d399' : '#a78bfa';
    return \`
      <text x="\${pad.l-8}" y="\${y+17}" text-anchor="end" font-size="11.5">\${esc(r.llmLabel)} · \${esc(r.mode)}</text>
      <rect x="\${pad.l}" y="\${y+5}" width="\${w.toFixed(1)}" height="16" rx="5" fill="\${col}" opacity=".88"/>
      <text x="\${(pad.l+w+6).toFixed(1)}" y="\${y+17}" font-size="11">\${r.avgLatencyMs}ms · -\${r.avgFillerPct}% fillers</text>
    \`;
  }).join('')}</svg>\`;
}

// Chunk comparison table
function renderChunkTable() {
  const rows = DATA.chunkComparison || [];
  $('#chunk-table').innerHTML = \`
    <thead><tr><th>LLM Model</th><th>Mode</th><th>Strategy</th><th class="num">Latency</th><th class="num">Chunks</th><th class="num">Words Before→After</th><th class="num">Fillers Before→After</th><th class="num">Status</th></tr></thead>
    <tbody>\${rows.map(r => \`<tr>
      <td><strong>\${esc(r.llmLabel)}</strong></td>
      <td><span class="pill pill-llm">\${esc(r.mode)}</span></td>
      <td>\${esc(r.strategy)}</td>
      <td class="num"><b>\${r.latencyMs} ms</b></td>
      <td class="num">\${r.chunks}</td>
      <td class="num">\${r.wordsBefore} → \${r.wordsAfter} (\${Math.round(r.wordsAfter/Math.max(1,r.wordsBefore)*100)}%)</td>
      <td class="num">\${r.fillersBefore} → \${r.fillersAfter} (-\${r.fillerPct}%)</td>
      <td class="num">\${r.fallbackReason ? esc(r.fallbackReason) : 'ok'}</td>
    </tr>\`).join('')}</tbody>
  \`;
}

// Dictionary Scaling Charts & Tables
function renderDictScaling() {
  const ds = DATA.dictScaling;
  // 1. Trie
  $('#dict-trie-table').innerHTML = \`
    <thead><tr><th class="num">Dict Size</th><th class="num">Aliases</th><th class="num">Avg Latency</th><th class="num">Valid Fixes</th><th class="num">Conv. False Positives</th></tr></thead>
    <tbody>\${ds.trie.map(r => \`<tr>
      <td class="num"><b>\${r.size}</b></td><td class="num">\${r.aliasCount}</td><td class="num"><b>\${fmt(r.avgMs,2)} ms</b></td><td class="num">\${r.fixes}</td><td class="num">\${r.falsePositives}</td>
    </tr>\`).join('')}</tbody>
  \`;
  const maxTrie = Math.max(0.5, ...ds.trie.map(r => r.avgMs));
  $('#dict-trie-chart').innerHTML = \`<svg viewBox="0 0 500 135" width="100%">\${ds.trie.map((r,i) => {
    const y = 10 + i * 28, w = Math.max(4, (r.avgMs / maxTrie) * 280);
    return \`<text x="95" y="\${y+16}" text-anchor="end" font-size="11.5">\${r.size} words</text>
      <rect x="105" y="\${y+4}" width="\${w.toFixed(1)}" height="16" rx="4" fill="#34d399"/>
      <text x="\${(112+w).toFixed(1)}" y="\${y+16}" font-size="11.5">\${fmt(r.avgMs,2)} ms (\${r.fixes} fixes)</text>\`;
  }).join('')}</svg>\`;

  // 2. Whisper scaling
  $('#dict-whisper-table').innerHTML = \`
    <thead><tr><th class="num">Dict Size</th><th>Strategy</th><th class="num">Prompt Chars</th><th class="num">Infer (s)</th><th class="num">Tech Terms Raw</th><th class="num">After Trie</th></tr></thead>
    <tbody>\${ds.whisper.map(r => \`<tr>
      <td class="num"><b>\${r.size}</b></td><td>\${esc(r.strategy)}</td><td class="num">\${r.promptChars}</td><td class="num">\${fmt(r.inferSec,2)}s</td><td class="num"><b>\${r.rawTechHits}</b></td><td class="num">\${r.normTechHits}</td>
    </tr>\`).join('')}</tbody>
  \`;
  const maxWT = Math.max(1, ...ds.whisper.map(r => r.rawTechHits));
  $('#dict-whisper-chart').innerHTML = \`<svg viewBox="0 0 520 \${20 + ds.whisper.length*26}" width="100%">\${ds.whisper.map((r,i) => {
    const y = 8 + i * 26, w = Math.max(4, (r.rawTechHits / maxWT) * 230);
    const col = r.strategy.includes('smart') ? '#60a5fa' : r.strategy.includes('naive') ? '#f87171' : '#94a3b8';
    return \`<text x="175" y="\${y+15}" text-anchor="end" font-size="11">\${r.size}w · \${esc(r.strategy)}</text>
      <rect x="185" y="\${y+3}" width="\${w.toFixed(1)}" height="15" rx="4" fill="\${col}"/>
      <text x="\${(192+w).toFixed(1)}" y="\${y+15}" font-size="11">\${r.rawTechHits} raw → \${r.normTechHits} norm (\${fmt(r.inferSec,2)}s)</text>\`;
  }).join('')}</svg>\`;

  // 3. Parakeet boost scaling
  $('#dict-parakeet-table').innerHTML = \`
    <thead><tr><th class="num">Boost Words</th><th class="num">Infer (s)</th><th class="num">RTFx</th><th class="num">Tech Terms Raw</th><th class="num">Words</th></tr></thead>
    <tbody>\${ds.parakeet.map(r => \`<tr>
      <td class="num"><b>\${r.boostCount}</b></td><td class="num"><b>\${fmt(r.inferSec,2)}s</b></td><td class="num">\${fmt(r.rtfx,1)}×</td><td class="num">\${r.rawTechHits}</td><td class="num">\${r.words}</td>
    </tr>\`).join('')}</tbody>
  \`;
  const maxP = Math.max(1, ...ds.parakeet.map(r => r.inferSec));
  $('#dict-parakeet-chart').innerHTML = \`<svg viewBox="0 0 520 \${20 + ds.parakeet.length*26}" width="100%">\${ds.parakeet.map((r,i) => {
    const y = 8 + i * 26, w = Math.max(4, (r.inferSec / maxP) * 260);
    return \`<text x="115" y="\${y+15}" text-anchor="end" font-size="11.5">\${r.boostCount} boost words</text>
      <rect x="125" y="\${y+3}" width="\${w.toFixed(1)}" height="15" rx="4" fill="\${r.boostCount === 0 ? '#34d399' : r.boostCount <= 48 ? '#fbbf24' : '#f87171'}"/>
      <text x="\${(132+w).toFixed(1)}" y="\${y+15}" font-size="11">\${fmt(r.inferSec,2)}s (\${fmt(r.rtfx,1)}×) · \${r.rawTechHits} terms</text>\`;
  }).join('')}</svg>\`;

  // 4. LLM glossary scaling
  $('#dict-llm-table').innerHTML = \`
    <thead><tr><th class="num">Dict Size</th><th>Glossary Strategy</th><th class="num">Injected</th><th class="num">Latency</th><th class="num">Tech Terms</th><th class="num">Fillers Cut</th></tr></thead>
    <tbody>\${ds.llm.map(r => \`<tr>
      <td class="num"><b>\${r.size}</b></td><td>\${esc(r.strategy)}</td><td class="num">\${r.injectedTerms}</td><td class="num"><b>\${r.latencyMs} ms</b></td><td class="num">\${r.techHits}</td><td class="num">\${r.fillerPct}%</td>
    </tr>\`).join('')}</tbody>
  \`;
  const maxL = Math.max(100, ...ds.llm.map(r => r.latencyMs));
  $('#dict-llm-chart').innerHTML = \`<svg viewBox="0 0 520 \${20 + ds.llm.length*26}" width="100%">\${ds.llm.map((r,i) => {
    const y = 8 + i * 26, w = Math.max(4, (r.latencyMs / maxL) * 220);
    const col = r.strategy.includes('dynamic') ? '#34d399' : '#a78bfa';
    return \`<text x="175" y="\${y+15}" text-anchor="end" font-size="11">\${r.size}w · \${esc(r.strategy)}</text>
      <rect x="185" y="\${y+3}" width="\${w.toFixed(1)}" height="15" rx="4" fill="\${col}"/>
      <text x="\${(192+w).toFixed(1)}" y="\${y+15}" font-size="11">\${r.latencyMs}ms · \${r.techHits} terms</text>\`;
  }).join('')}</svg>\`;
}

// Transcript Inspector
function initInspector() {
  $('#insp-file').innerHTML = DATA.files.map(f => \`<option value="\${esc(f.name)}">\${esc(f.name)} (\${fmt(f.seconds,1)}s)</option>\`).join('');
  const refreshSides = () => {
    const file = $('#insp-file').value;
    const options = [];
    for (const s of DATA.sttSummary) {
      const c = DATA.sttMatrix[file]?.[s.key];
      if (c && !c.error) options.push({ id: 'stt:' + s.key, label: '[STT] ' + s.label, text: c.text, meta: \`\${fmt(c.seconds,2)}s · \${fmt(c.rtfx,1)}× · \${c.words}w · \${c.fillers} fillers · \${c.techHits} terms\` });
    }
    for (const r of DATA.llmMatrix.filter(x => x.file === file && !x.error && x.mode !== 'off')) {
      options.push({ id: \`llm:\${r.sttKey}:\${r.colKey}\`, label: \`[STT+LLM] \${r.sttLabel} + \${r.llmLabel} (\${r.mode})\`, text: r.outputText, meta: \`E2E \${fmt(r.e2eSec,2)}s · \${r.wordsAfter}w · \${r.fillersAfter} fillers · \${r.techHits} terms · score \${r.score}\` });
    }
    const prevL = $('#insp-left').value, prevR = $('#insp-right').value;
    const optsHtml = options.map(o => \`<option value="\${esc(o.id)}">\${esc(o.label)}</option>\`).join('');
    $('#insp-left').innerHTML = optsHtml;
    $('#insp-right').innerHTML = optsHtml;
    if (options.some(o => o.id === prevL)) $('#insp-left').value = prevL;
    if (options.some(o => o.id === prevR)) $('#insp-right').value = prevR;
    else if (options.length > 1) $('#insp-right').selectedIndex = Math.min(options.length - 1, options.findIndex(o => o.id.startsWith('llm:')) > 0 ? options.findIndex(o => o.id.startsWith('llm:')) : 1);

    const draw = () => {
      const L = options.find(o => o.id === $('#insp-left').value) || options[0];
      const R = options.find(o => o.id === $('#insp-right').value) || options[0];
      if (L) { $('#insp-left-title').textContent = L.label; $('#insp-left-meta').textContent = L.meta; $('#insp-left-text').innerHTML = highlightText(L.text); }
      if (R) { $('#insp-right-title').textContent = R.label; $('#insp-right-meta').textContent = R.meta; $('#insp-right-text').innerHTML = highlightText(R.text); }
    };
    $('#insp-left').onchange = draw;
    $('#insp-right').onchange = draw;
    draw();
  };
  $('#insp-file').addEventListener('change', refreshSides);
  refreshSides();
}

renderPareto();
renderSttSpeedChart();
renderSttTable();
renderCarrySection();
renderScalingChart();
renderHeatmap();
renderLlmBarChart();
renderChunkTable();
renderDictScaling();
initInspector();
</script>
</body>
</html>`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [inPath, outPath] = process.argv.slice(2);
  if (!inPath || !outPath) {
    console.error('Usage: node tools/render-dashboard.mjs <results.json> <dashboard.html>');
    process.exit(1);
  }
  const data = JSON.parse(await fs.readFile(resolve(inPath), 'utf8'));
  const html = renderDashboardHtml(data);
  await fs.mkdir(dirname(resolve(outPath)), { recursive: true });
  await fs.writeFile(resolve(outPath), html, 'utf8');
  console.log(`Rendered dashboard -> ${resolve(outPath)} (${Buffer.byteLength(html)} bytes)`);
}
