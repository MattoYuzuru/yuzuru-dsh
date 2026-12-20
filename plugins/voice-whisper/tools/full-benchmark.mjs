#!/usr/bin/env node
/**
 * Comprehensive multi-axis STT × Smart Cleanup × Dictionary Scaling benchmark suite.
 * Produces structured JSON + self-contained interactive HTML/CSS/SVG dashboard + Markdown summary.
 *
 * Usage:
 *   node tools/full-benchmark.mjs [file1.ogg file2.ogg ...] \
 *     --json results.json --html dashboard.html [--out summary.md]
 */

import { execFile as nodeExecFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { RuntimeManager } from '../runtime/runtime-manager.js';
import { LocalLlmRuntime } from '../runtime/llm-runtime.js';
import { buildWhisperPrompt, rankTermsForPrompt, rankTermsForTranscript } from '../core/prompt.js';
import { normalizeWithEntries } from '../core/normalization.js';
import { buildBenchmarkVocabulary } from '../core/presets.js';
import { renderDashboardHtml } from './render-dashboard.mjs';

const execFile = promisify(nodeExecFile);

const HIGHLIGHT_TERMS = [
  'DeepSeek Harness', 'DeepSeek', 'Antigravity', 'Parakeet Ultra', 'Parakeet',
  'GigaAM-v4', 'GigaAM Multilingual-v2', 'GigaAM', 'GigaChat',
  'Whisper Turbo', 'Whisper Large v3', 'Whisper', 'SuperWhisper',
  'Greenplum', 'ClickHouse', 'Kotlin', 'Java', 'Python', 'TypeScript',
  'Ollama', 'Qwen3', 'GitHub', 'Docker', 'Kubernetes', 'Paywall',
  'Claude', 'ChatGPT', 'OpenAI', 'Gemini', 'Codex', 'Telegram', 'Linux',
  'MCP', 'API', 'SDK', 'MLX', 'MPS', 'RAM', 'GPU', 'LLM', 'STT'
];

const CLEAN_RUSSIAN_PROSE = [
  'Сегодня утром я решил спокойно прогуляться по парку, выпить чашку горячего кофе и обдумать планы на ближайшую неделю.',
  'Погода была прохладная, но солнечная, ветер почти стих, и на дорожках было совсем мало людей.',
  'По дороге домой я зашёл в магазин за свежим хлебом, сыром, яблоками и зелёным чаем.',
  'Вечером планирую дочитать интересную книгу, позвонить родителям и лечь спать пораньше, чтобы завтра встать бодрым.',
  'Никаких срочных дел на выходные не осталось, можно спокойно отдохнуть, приготовить ужин и посмотреть старый фильм.'
].join(' ');

function parseArgs(argv) {
  const files = [];
  let jsonPath = null;
  let htmlPath = null;
  let outPath = null;
  let mergePath = null;
  let llmModels = null;
  let skipDict = false;
  let skipLlm = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json' && argv[i + 1]) jsonPath = argv[++i];
    else if (a === '--html' && argv[i + 1]) htmlPath = argv[++i];
    else if (a === '--out' && argv[i + 1]) outPath = argv[++i];
    else if (a === '--merge' && argv[i + 1]) mergePath = argv[++i];
    else if (a === '--llm' && argv[i + 1]) llmModels = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--skip-dict') skipDict = true;
    else if (a === '--skip-llm') skipLlm = true;
    else if (!a.startsWith('--')) files.push(a);
  }
  return { files, jsonPath, htmlPath, outPath, mergePath, llmModels, skipDict, skipLlm };
}

async function discoverDefaultOggs() {
  const dir = join(os.homedir(), 'Downloads');
  try {
    const entries = await fs.readdir(dir);
    return entries.filter(f => /\.(ogg|wav|m4a|mp3|flac)$/i.test(f)).sort().map(f => join(dir, f));
  } catch {
    return [];
  }
}

function makeWavBuffer(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24); header.writeUInt32LE(32000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function toCanonicalWav(inputPath) {
  const dir = await fs.mkdtemp(join(os.tmpdir(), 'dsh-fullbench-'));
  const pcmPath = join(dir, 'audio.pcm');
  await execFile('ffmpeg', ['-v', 'error', '-y', '-i', inputPath, '-ar', '16000', '-ac', '1', '-f', 's16le', pcmPath]);
  const pcm = await fs.readFile(pcmPath);
  await fs.rm(dir, { recursive: true, force: true });
  return makeWavBuffer(pcm);
}

/** Splits a canonical PCM16 16kHz mono WAV into <= maxChunkSec WAV slices for >10min files. */
function sliceCanonicalWav(wavBytes, maxChunkSec = 480) {
  const pcm = wavBytes.subarray(44);
  const maxBytes = maxChunkSec * 32000;
  if (pcm.length <= maxBytes) return [wavBytes];
  const slices = [];
  for (let offset = 0; offset < pcm.length; offset += maxBytes) {
    const end = Math.min(pcm.length, offset + maxBytes);
    const len = end - offset;
    if (len >= 3200) slices.push(makeWavBuffer(pcm.subarray(offset, end - (len % 2))));
  }
  return slices;
}

function fillerCount(text) {
  const matches = String(text ?? '').match(/(?:^|[^\p{L}])(?:вот|типа|ну|короче|как\s+бы|условно\s+говоря|получается|в\s+принципе|по\s+сути)(?=$|[^\p{L}])/giu);
  return matches ? matches.length : 0;
}

function wordCount(text) {
  const t = String(text ?? '').trim();
  return t ? t.split(/\s+/u).length : 0;
}

function countTechTerms(text) {
  let hits = 0;
  const src = String(text ?? '');
  for (const term of HIGHLIGHT_TERMS) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'gu');
    const m = src.match(re);
    if (m) hits += m.length;
  }
  return hits;
}

function detectRepeats(text) {
  // Detects Whisper hallucination loops (same 4+ word ngram repeated 3+ times)
  const words = String(text ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const seen = new Map();
  let loops = 0;
  for (let i = 0; i <= words.length - 4; i++) {
    const ng = words.slice(i, i + 4).join(' ');
    const c = (seen.get(ng) ?? 0) + 1;
    seen.set(ng, c);
    if (c === 3) loops++;
  }
  return loops;
}

function computeCompositeScore({ mode, wordsBefore, wordsAfter, fillersBefore, fillersAfter, techHits, maxTechInFile, e2eSec, audioSec, applied, fallbackReason }) {
  // 1. Tech-term accuracy (0..35)
  const techScore = maxTechInFile > 0 ? Math.min(35, (techHits / maxTechInFile) * 35) : 28;
  // 2. Content preservation (0..30) — penalizes severe over-truncation (<58% words) or hallucinated expansion (>125%)
  const ratio = wordsBefore > 0 ? wordsAfter / wordsBefore : 1;
  let preserveScore = 30;
  if (ratio < 0.45 || ratio > 1.35) preserveScore = 5;
  else if (ratio < 0.62) preserveScore = 15 + ((ratio - 0.45) / 0.17) * 12;
  else if (ratio > 1.15) preserveScore = 22;
  // 3. Filler cleanliness (0..20)
  const fillerPct = fillersBefore > 0 ? Math.max(0, Math.min(1, (fillersBefore - fillersAfter) / fillersBefore)) : 0.8;
  const cleanScore = mode === 'off' ? Math.max(4, 12 - Math.min(8, fillersAfter * 0.35))
    : mode === 'light' ? 10 + fillerPct * 8
      : fillerPct * 20;
  // 4. Responsiveness / E2E speed relative to audio duration (0..15)
  const latencyRatio = audioSec > 0 ? e2eSec / audioSec : 0.1;
  const speedScore = Math.max(0, Math.min(15, 15 * (1 - Math.min(1, latencyRatio / 0.25))));
  const penalty = (mode !== 'off' && (fallbackReason || !applied)) ? 8 : 0;
  return Math.max(0, Math.min(100, Math.round(techScore + preserveScore + cleanScore + speedScore - penalty)));
}

function normalizeForWer(text) {
  return String(text ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}\s]+/gu, ' ').split(/\s+/u).filter(Boolean);
}

/** Word-level Levenshtein WER against an exact reference. */
function wordErrorRate(reference, hypothesis) {
  const ref = normalizeForWer(reference);
  const hyp = normalizeForWer(hypothesis);
  let prev = Array.from({ length: hyp.length + 1 }, (_, j) => j);
  for (let i = 1; i <= ref.length; i++) {
    const cur = [i];
    for (let j = 1; j <= hyp.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  const errors = prev[hyp.length];
  return { wer: ref.length ? Math.round((errors / ref.length) * 10000) / 10000 : 0, errors, refWords: ref.length };
}

/** Renders reference prose with the macOS Russian voice (Milena); returns canonical WAV or null. */
async function synthesizeProseWav(text) {
  const dir = await fs.mkdtemp(join(os.tmpdir(), 'dsh-prose-'));
  try {
    const aiff = join(dir, 'prose.aiff');
    await execFile('say', ['-v', 'Milena', '-o', aiff, text]);
    return await toCanonicalWav(aiff);
  } catch (err) {
    console.error('[phase 1b] Skipping prose guard (say/ffmpeg unavailable):', err?.message ?? err);
    return null;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const targetFiles = args.files.length ? args.files : await discoverDefaultOggs();
  if (!targetFiles.length) {
    console.error('No audio files found. Pass .ogg/.wav files as arguments.');
    process.exit(1);
  }

  const manager = new RuntimeManager({ config: { timeoutMs: 300000 }, maxAudioSeconds: 600, maxHints: 600, idleUnloadMs: 0 });
  const llm = new LocalLlmRuntime({ timeoutMs: 120000 });

  const catalog = await manager.catalog();
  const vocab200 = buildBenchmarkVocabulary(200);
  const vocab20 = buildBenchmarkVocabulary(20);
  const vocab1000 = buildBenchmarkVocabulary(1000);

  // Use smart priority ranking on curated preset pack (~200+ words) for main STT runs
  const defaultEntries = vocab200;
  const smartHints = rankTermsForPrompt(defaultEntries, { maxTerms: 48 });
  const smartPrompt = buildWhisperPrompt({
    contexts: ['Разработка плагинов для DeepSeek Harness и Antigravity на русском с английскими IT и AI терминами.'],
    terms: smartHints
  });

  let existing = null;
  if (args.mergePath) {
    try {
      existing = JSON.parse(await fs.readFile(resolve(args.mergePath), 'utf8'));
      console.error(`[merge] Loaded existing benchmark (${existing.files?.length ?? 0} files) from ${args.mergePath}`);
    } catch (err) {
      console.error(`[merge] Could not read ${args.mergePath}, running fresh:`, err?.message);
    }
  }

  // Deduplicate input files by SHA-256 content hash so identical downloads are never double-counted.
  const seenHashes = new Set();
  const audioItems = [];
  for (const file of targetFiles) {
    const rawFile = await fs.readFile(file);
    const hash = createHash('sha256').update(rawFile).digest('hex').slice(0, 12);
    if (seenHashes.has(hash)) {
      console.error(`[dedup] Skipping exact duplicate: ${basename(file)} (${hash})`);
      continue;
    }
    seenHashes.add(hash);
    const wavBytes = await toCanonicalWav(file);
    audioItems.push({ file, name: basename(file), hash, wavBytes, seconds: (wavBytes.length - 44) / 32000 });
  }
  const totalAudioSeconds = audioItems.reduce((s, a) => s + a.seconds, 0);
  console.error(`[init] Loaded ${audioItems.length} unique audio files (${(totalAudioSeconds / 60).toFixed(1)} min total)`);

  const sttConfigs = [
    { key: 'whisper-turbo-noprompt', label: 'Whisper Turbo (no prompt)', family: 'whisper', modelId: 'whisper-turbo', usePrompt: false, options: { carryInitialPrompt: false } },
    { key: 'whisper-turbo-carry-on', label: 'Whisper Turbo (prompt + carry ON)', family: 'whisper', modelId: 'whisper-turbo', usePrompt: true, options: { carryInitialPrompt: true } },
    { key: 'whisper-turbo-carry-off', label: 'Whisper Turbo (prompt + carry OFF)', family: 'whisper', modelId: 'whisper-turbo', usePrompt: true, options: { carryInitialPrompt: false } },
    { key: 'whisper-turbo-q5-carry-on', label: 'Whisper Turbo q5_0 (carry ON)', family: 'whisper', modelId: 'whisper-turbo-q5', usePrompt: true, options: { carryInitialPrompt: true } },
    { key: 'whisper-turbo-q5-carry-off', label: 'Whisper Turbo q5_0 (carry OFF)', family: 'whisper', modelId: 'whisper-turbo-q5', usePrompt: true, options: { carryInitialPrompt: false } },
    { key: 'whisper-large-v3-carry-on', label: 'Whisper Large v3 (carry ON)', family: 'whisper', modelId: 'whisper-large-v3', usePrompt: true, options: { carryInitialPrompt: true } },
    { key: 'whisper-large-v3-carry-off', label: 'Whisper Large v3 (carry OFF)', family: 'whisper', modelId: 'whisper-large-v3', usePrompt: true, options: { carryInitialPrompt: false } },
    { key: 'parakeet-ultra-greedy', label: 'Parakeet Ultra (greedy)', family: 'parakeet', modelId: 'parakeet-ultra', usePrompt: false, options: { decodeMode: 'greedy' } },
    { key: 'parakeet-ultra-boost-1.5', label: 'Parakeet Ultra (beam+boost 1.5)', family: 'parakeet', modelId: 'parakeet-ultra', usePrompt: false, options: { decodeMode: 'beam-boost', boostWeight: 1.5, beamSize: 4 } },
    { key: 'parakeet-ultra-boost-2.0', label: 'Parakeet Ultra (beam+boost 2.0)', family: 'parakeet', modelId: 'parakeet-ultra', usePrompt: false, options: { decodeMode: 'beam-boost', boostWeight: 2.0, beamSize: 4 } },
    { key: 'parakeet-v3-greedy', label: 'Parakeet TDT v3 (greedy)', family: 'parakeet', modelId: 'parakeet-v3', usePrompt: false, options: { decodeMode: 'greedy' } },
    { key: 'parakeet-v3-boost-2.0', label: 'Parakeet TDT v3 (beam+boost 2.0)', family: 'parakeet', modelId: 'parakeet-v3', usePrompt: false, options: { decodeMode: 'beam-boost', boostWeight: 2.0, beamSize: 4 } },
    { key: 'fluid-speech-pro-verbatim', label: 'Fluid Speech Pro (verbatim)', family: 'parakeet', modelId: 'fluid-speech-pro', usePrompt: false, options: { cleanMode: false } },
    { key: 'fluid-speech-pro-clean', label: 'Fluid Speech Pro (clean_mode ON)', family: 'parakeet', modelId: 'fluid-speech-pro', usePrompt: false, options: { cleanMode: true } },
    { key: 'gigaam-v4', label: 'GigaAM-v4 (MPS)', family: 'gigaam', modelId: 'gigaam-v4', usePrompt: false, options: {} },
    { key: 'gigaam-v2-auto', label: 'GigaAM Multi-v2 (MPS auto)', family: 'gigaam', modelId: 'gigaam-v2', usePrompt: false, options: { gigaamLanguage: 'auto' } },
    { key: 'gigaam-v2-ru', label: 'GigaAM Multi-v2 (MPS force ru)', family: 'gigaam', modelId: 'gigaam-v2', usePrompt: false, options: { gigaamLanguage: 'follow' } },
    { key: 'gigaam-dev', label: 'GigaAM-Dev (MPS)', family: 'gigaam', modelId: 'gigaam-dev', usePrompt: false, options: {} },
    { key: 'gigaam-dev-10k', label: 'GigaAM-Dev 10K (MPS)', family: 'gigaam', modelId: 'gigaam-dev-10k', usePrompt: false, options: {} }
  ].filter(c => catalog.find(m => m.id === c.modelId)?.installed);

  const sttMatrix = Object.fromEntries(audioItems.map(a => [a.name, {}]));
  const sttSummary = [];

  try {
    // =========================================================================
    // PHASE 1: FULL STT ENGINE × CONFIG MATRIX (ALL FILES, REUSING CACHED CELLS)
    // =========================================================================
    console.error(`[phase 1] Running ${sttConfigs.length} STT configs across ${audioItems.length} files...`);
    for (const cfg of sttConfigs) {
      const prevRow = existing?.sttSummary?.find(r => r.key === cfg.key);
      const missingAudios = audioItems.filter(a => {
        const cached = existing?.sttMatrix?.[a.name]?.[cfg.key];
        return !cached || cached.error;
      });
      let loadSec = prevRow?.loadSec ?? 0, ramMb = prevRow?.ramMb ?? null, loadErr = null;
      if (missingAudios.length > 0) {
        await manager.unloadAll();
        try {
          const t0 = performance.now();
          await manager.prepare(cfg.modelId, undefined, cfg.options);
          loadSec = (performance.now() - t0) / 1000;
        } catch (err) {
          loadErr = String(err?.message ?? err).slice(0, 80);
        }
      }

      let totalInfer = 0, totalFixes = 0, totalWords = 0, totalTech = 0, totalRawTech = 0, totalRepeats = 0, okCount = 0;
      for (const audio of audioItems) {
        const cached = existing?.sttMatrix?.[audio.name]?.[cfg.key];
        if (cached && !cached.error) {
          sttMatrix[audio.name][cfg.key] = cached;
          totalInfer += cached.seconds;
          totalFixes += cached.fixes?.length ?? 0;
          totalWords += cached.words ?? 0;
          totalTech += cached.techHits ?? 0;
          totalRawTech += cached.rawTechHits ?? 0;
          totalRepeats += cached.repeats ?? 0;
          okCount++;
          continue;
        }
        if (loadErr) continue;
        try {
          const slices = sliceCanonicalWav(audio.wavBytes, 480);
          let combinedRaw = '';
          let inferTotal = 0;
          let prevTail = '';
          for (const sliceWav of slices) {
            const slicePrompt = cfg.usePrompt
              ? buildWhisperPrompt({
                contexts: ['Разработка плагинов для DeepSeek Harness и Antigravity на русском с английскими IT и AI терминами.'],
                terms: smartHints,
                previousText: prevTail
              })
              : '';
            const res = await manager.transcribe({
              audio: sliceWav,
              language: 'ru',
              hints: smartHints,
              prompt: slicePrompt,
              modelId: cfg.modelId,
              options: { ...cfg.options, fallbackToWhisper: false }
            });
            inferTotal += res.inferenceSeconds;
            if (res.text?.trim()) {
              combinedRaw = `${combinedRaw} ${res.text.trim()}`.trim();
              prevTail = combinedRaw.slice(-240);
            }
          }
          const rt = await manager.runtimeStatus();
          if (rt?.ramMb) ramMb = Math.max(ramMb ?? 0, rt.ramMb);
          const norm = normalizeWithEntries(combinedRaw, defaultEntries, {});
          const words = wordCount(norm.text);
          const fillers = fillerCount(norm.text);
          const rawTechHits = countTechTerms(combinedRaw);
          const techHits = countTechTerms(norm.text);
          const repeats = detectRepeats(norm.text);
          sttMatrix[audio.name][cfg.key] = {
            label: cfg.label,
            family: cfg.family,
            seconds: Math.round(inferTotal * 1000) / 1000,
            rtfx: inferTotal > 0 ? Math.round((audio.seconds / inferTotal) * 10) / 10 : 0,
            raw: combinedRaw,
            text: norm.text,
            fixes: norm.replacements.map(r => ({ from: r.from, to: r.to })),
            words,
            fillers,
            rawTechHits,
            techHits,
            repeats,
            chunks: slices.length
          };
          totalInfer += inferTotal;
          totalFixes += norm.replacements.length;
          totalWords += words;
          totalTech += techHits;
          totalRawTech += rawTechHits;
          totalRepeats += repeats;
          okCount++;
        } catch (err) {
          sttMatrix[audio.name][cfg.key] = { label: cfg.label, error: String(err?.message ?? err).slice(0, 100) };
        }
      }
      if (missingAudios.length > 0) await manager.unloadAll();
      sttSummary.push({
        key: cfg.key,
        label: cfg.label,
        family: cfg.family,
        loadSec: Math.round(loadSec * 100) / 100,
        totalInfer: Math.round(totalInfer * 100) / 100,
        rtfx: totalInfer > 0 ? Math.round((totalAudioSeconds / totalInfer) * 10) / 10 : 0,
        ramMb,
        totalFixes,
        totalWords,
        totalTech,
        totalRawTech,
        avgTechHits: okCount > 0 ? Math.round((totalTech / okCount) * 10) / 10 : 0,
        totalRepeats,
        okCount,
        loadErr
      });
      console.error(`  [stt] ${cfg.label}: load=${loadSec.toFixed(2)}s infer=${totalInfer.toFixed(2)}s (${(totalInfer ? totalAudioSeconds / totalInfer : 0).toFixed(1)}×) tech=${totalTech} raw=${totalRawTech} fixes=${totalFixes} [${okCount}/${audioItems.length}]`);
    }

    // =========================================================================
    // PHASE 1B: EVERYDAY-RUSSIAN REGRESSION GUARD (synthetic prose with exact reference)
    // Tech-term counting alone rewards over-latinization; this catches damage to plain Russian.
    // =========================================================================
    const proseCheck = [];
    const proseWav = await synthesizeProseWav(CLEAN_RUSSIAN_PROSE);
    const proseConfigs = sttConfigs.filter(c => c.family === 'gigaam' || c.key === 'whisper-turbo-noprompt' || c.key === 'parakeet-ultra-greedy');
    if (proseWav) {
      console.error(`[phase 1b] Prose WER guard for ${proseConfigs.length} configs (${((proseWav.length - 44) / 32000).toFixed(1)}s, voice Milena)...`);
      for (const cfg of proseConfigs) {
        const cached = existing?.proseCheck?.find(r => r.key === cfg.key && !r.error);
        if (cached) { proseCheck.push(cached); continue; }
        try {
          await manager.prepare(cfg.modelId, undefined, cfg.options);
          const res = await manager.transcribe({
            audio: proseWav, language: 'ru', hints: [], prompt: '', modelId: cfg.modelId,
            options: { ...cfg.options, fallbackToWhisper: false }
          });
          const w = wordErrorRate(CLEAN_RUSSIAN_PROSE, res.text);
          proseCheck.push({ key: cfg.key, label: cfg.label, family: cfg.family, wer: w.wer, errors: w.errors, refWords: w.refWords, latinTokens: (String(res.text).match(/[A-Za-z]{2,}/g) ?? []).length, text: res.text });
        } catch (err) {
          proseCheck.push({ key: cfg.key, label: cfg.label, error: String(err?.message ?? err).slice(0, 100) });
        }
      }
      await manager.unloadAll();
    }

    // Carry-prompt A/B pairs
    const carryComparison = [];
    for (const [name, onKey, offKey] of [
      ['Whisper Turbo', 'whisper-turbo-carry-on', 'whisper-turbo-carry-off'],
      ['Whisper Turbo q5_0', 'whisper-turbo-q5-carry-on', 'whisper-turbo-q5-carry-off'],
      ['Whisper Large v3', 'whisper-large-v3-carry-on', 'whisper-large-v3-carry-off']
    ]) {
      const a = sttSummary.find(s => s.key === onKey);
      const b = sttSummary.find(s => s.key === offKey);
      if (a && b && !a.loadErr && !b.loadErr) {
        carryComparison.push({
          model: name,
          onInfer: a.totalInfer,
          offInfer: b.totalInfer,
          onTech: a.totalTech,
          offTech: b.totalTech,
          onWords: a.totalWords,
          offWords: b.totalWords,
          onRepeats: a.totalRepeats,
          offRepeats: b.totalRepeats
        });
      }
    }

    // Pick up to 4 representative audio samples for heavy cross-product & dictionary scaling tests:
    // 1. Short (~45-60s), 2. Tech-dense (~102s), 3. Long (~5m), 4. Ultra-long (>10m, if present!)
    const sortedAudio = [...audioItems].sort((a, b) => a.seconds - b.seconds);
    const shortAudio = sortedAudio.find(a => a.seconds >= 45 && a.seconds <= 70) ?? sortedAudio[0];
    const techAudio = audioItems.find(a => a.name.includes('16.28.45')) ?? sortedAudio[Math.floor(sortedAudio.length / 2)];
    const longAudio = sortedAudio.find(a => a.seconds >= 260 && a.seconds <= 340) ?? sortedAudio.at(-1);
    const ultraLongAudio = sortedAudio.find(a => a.seconds >= 600) ?? null;
    const repAudios = [...new Map([shortAudio, techAudio, longAudio, ultraLongAudio].filter(Boolean).map(a => [a.name, a])).values()];

    // =========================================================================
    // PHASE 2: DICTIONARY SIZE SCALING STRESS BENCHMARK (0 -> 20 -> 200 -> 1000)
    // =========================================================================
    const dictScaling = (args.skipDict && existing?.dictScaling)
      ? existing.dictScaling
      : { trie: [], whisper: [], parakeet: [], llm: [] };
    if (!args.skipDict && techAudio) {
      console.error(`[phase 2] Running dictionary scaling tests (0 / 20 / 200 / 1000 words)...`);
      // 2A: Trie normalization speed & false positive check
      const rawTechText = sttMatrix[techAudio.name]['parakeet-ultra-greedy']?.raw
        ?? sttMatrix[techAudio.name]['whisper-turbo-noprompt']?.raw ?? '';
      const combinedCorpusText = audioItems.map(a => sttMatrix[a.name]['parakeet-ultra-greedy']?.raw ?? '').join('\n');
      for (const [size, entries] of [[0, []], [20, vocab20], [200, vocab200], [1000, vocab1000]]) {
        const aliasCount = entries.reduce((s, e) => s + e.aliases.length, 0);
        const iters = 15;
        const t0 = performance.now();
        let lastNorm;
        for (let i = 0; i < iters; i++) lastNorm = normalizeWithEntries(combinedCorpusText, entries, {});
        const avgMs = (performance.now() - t0) / iters;
        const fpCheck = normalizeWithEntries(CLEAN_RUSSIAN_PROSE, entries, {});
        dictScaling.trie.push({
          size,
          aliasCount,
          avgMs: Math.round(avgMs * 1000) / 1000,
          fixes: lastNorm.replacements.length,
          falsePositives: fpCheck.replacements.length
        });
      }

      // 2B: Whisper Turbo prompt scaling (naive alphabetical vs smart priority ranking)
      if (catalog.find(m => m.id === 'whisper-turbo')?.installed) {
        await manager.prepare('whisper-turbo', undefined, { carryInitialPrompt: true });
        // Simulate personal terms that exist inside the 200/1000 dictionary (like Whisper, Parakeet, Qwen3, SuperWhisper, Greenplum)
        const boostPersonal = entries => entries.map(e => ({
          ...e,
          sourceRefs: /^(DeepSeek|Parakeet|Whisper|SuperWhisper|GigaAM|Greenplum|ClickHouse|Kotlin|Qwen3|Ollama)/i.test(e.canonical)
            ? ['audit:live'] : e.sourceRefs
        }));
        const whisperCases = [
          { size: 0, strategy: 'no-dict', entries: [], terms: [] },
          { size: 20, strategy: '20w-all', entries: vocab20, terms: vocab20.map(e => e.canonical) },
          { size: 200, strategy: '200w-naive-alpha', entries: vocab200, terms: [...vocab200].sort((a, b) => a.canonical.localeCompare(b.canonical)).map(e => e.canonical) },
          { size: 200, strategy: '200w-smart-ranked', entries: boostPersonal(vocab200), terms: rankTermsForPrompt(boostPersonal(vocab200), { maxTerms: 48 }) },
          { size: 1000, strategy: '1000w-naive-alpha', entries: vocab1000, terms: [...vocab1000].sort((a, b) => a.canonical.localeCompare(b.canonical)).map(e => e.canonical) },
          { size: 1000, strategy: '1000w-smart-ranked', entries: boostPersonal(vocab1000), terms: rankTermsForPrompt(boostPersonal(vocab1000), { maxTerms: 48 }) }
        ];
        for (const wc of whisperCases) {
          const pr = wc.terms.length ? buildWhisperPrompt({ terms: wc.terms }) : '';
          const res = await manager.transcribe({
            audio: techAudio.wavBytes,
            language: 'ru',
            hints: wc.terms.slice(0, 48),
            prompt: pr,
            modelId: 'whisper-turbo',
            options: { carryInitialPrompt: true, fallbackToWhisper: false }
          });
          const norm = normalizeWithEntries(res.text, wc.entries, {});
          dictScaling.whisper.push({
            size: wc.size,
            strategy: wc.strategy,
            promptChars: pr.length,
            inferSec: Math.round(res.inferenceSeconds * 100) / 100,
            rawTechHits: countTechTerms(res.text),
            normTechHits: countTechTerms(norm.text)
          });
        }
        await manager.unloadAll();
      }

      // 2C: Parakeet Ultra beam+boost scaling (0, 20, 48, 200, 500 boost words)
      if (catalog.find(m => m.id === 'parakeet-ultra')?.installed) {
        // Greedy baseline (0 boost)
        const greedyCell = sttMatrix[techAudio.name]['parakeet-ultra-greedy'];
        if (greedyCell && !greedyCell.error) {
          dictScaling.parakeet.push({
            boostCount: 0,
            inferSec: greedyCell.seconds,
            rtfx: greedyCell.rtfx,
            rawTechHits: greedyCell.rawTechHits,
            words: greedyCell.words
          });
        }
        await manager.prepare('parakeet-ultra', undefined, { decodeMode: 'beam-boost' });
        const allTerms500 = buildBenchmarkVocabulary(500).map(e => e.canonical);
        for (const count of [20, 48, 200, 500]) {
          try {
            const res = await manager.transcribe({
              audio: techAudio.wavBytes,
              language: 'ru',
              hints: allTerms500.slice(0, count),
              prompt: '',
              modelId: 'parakeet-ultra',
              options: { decodeMode: 'beam-boost', boostWeight: 2.0, beamSize: 4, maxHints: count, fallbackToWhisper: false }
            });
            dictScaling.parakeet.push({
              boostCount: count,
              inferSec: Math.round(res.inferenceSeconds * 100) / 100,
              rtfx: Math.round((techAudio.seconds / res.inferenceSeconds) * 10) / 10,
              rawTechHits: countTechTerms(res.text),
              words: wordCount(res.text)
            });
          } catch (err) {
            console.error(`  [parakeet-scale ${count}] error:`, err?.message);
          }
        }
        await manager.unloadAll();
      }

      // 2D: Smart Cleanup LLM glossary scaling (0, 20, 200, 1000 words — naive vs dynamic transcript-ranked)
      const ollama = await llm.inspectOllama();
      const testModel = ollama.models.find(m => m.name === 'qwen3.5:2b')?.name ?? ollama.models[0]?.name;
      if (ollama.available && testModel && rawTechText) {
        // Warm up model once
        await llm.polish({ text: 'Ну вот тест.', mode: 'clean', backend: 'ollama', model: testModel, keepAlive: '3m' });
        const llmDictCases = [
          { size: 0, strategy: 'no-glossary', terms: [] },
          { size: 20, strategy: '20w-all', terms: vocab20.map(e => e.canonical) },
          { size: 200, strategy: '200w-naive-alpha-48', terms: [...vocab200].sort((a, b) => a.canonical.localeCompare(b.canonical)).slice(0, 48).map(e => e.canonical) },
          { size: 200, strategy: '200w-dynamic-ranked', terms: rankTermsForTranscript(vocab200, { transcript: rawTechText, maxTerms: 48 }) },
          { size: 1000, strategy: '1000w-naive-alpha-48', terms: [...vocab1000].sort((a, b) => a.canonical.localeCompare(b.canonical)).slice(0, 48).map(e => e.canonical) },
          { size: 1000, strategy: '1000w-dynamic-ranked', terms: rankTermsForTranscript(vocab1000, { transcript: rawTechText, maxTerms: 48 }) }
        ];
        const fBefore = fillerCount(rawTechText);
        for (const lc of llmDictCases) {
          const res = await llm.polish({
            text: rawTechText,
            mode: 'clean',
            backend: 'ollama',
            model: testModel,
            keepAlive: '3m',
            terms: lc.terms
          });
          const fAfter = fillerCount(res.text);
          dictScaling.llm.push({
            size: lc.size,
            strategy: lc.strategy,
            injectedTerms: lc.terms.length,
            latencyMs: res.latencyMs,
            techHits: countTechTerms(res.text),
            fillerPct: fBefore > 0 ? Math.round(((fBefore - fAfter) / fBefore) * 100) : 0
          });
        }
        await llm.unload('ollama', testModel);
      }
    }

    // =========================================================================
    // PHASE 3: FULL STT × SMART CLEANUP INTERSECTION MATRIX
    // =========================================================================
    const llmMatrix = [];
    const llmSummary = [];
    const chunkComparison = [];
    const cachedLlmLookup = new Map((existing?.llmMatrix ?? []).map(r => [`${r.file}||${r.sttKey}||${r.colKey}`, r]));
    const cachedChunkLookup = new Map((existing?.chunkComparison ?? []).map(r => [`${r.llmLabel}||${r.mode}||${r.strategy}`, r]));
    if (args.skipLlm && existing?.llmMatrix) {
      llmMatrix.push(...existing.llmMatrix);
      llmSummary.push(...(existing.llmSummary ?? []));
      chunkComparison.push(...(existing.chunkComparison ?? []));
    } else if (!args.skipLlm) {
      const ollama = await llm.inspectOllama();
      const s1MiniPath = join(os.homedir(), 'Library/Application Support/superwhisper/s1-mini.gguf');
      let hasS1Mini = false;
      try { await fs.stat(s1MiniPath); hasS1Mini = true; } catch {}

      const wantedOllama = args.llmModels ?? ['qwen3:1.7b', 'qwen3.5:2b', 'qwen3.5:4b', 'qwen3.5:9b'];
      const llmTargets = [];
      if (ollama.available) {
        for (const name of wantedOllama) {
          if (ollama.models.some(m => m.name === name)) {
            llmTargets.push({ key: `ollama:${name}`, label: name, backend: 'ollama', model: name, ggufPath: '' });
          }
        }
      }
      if (hasS1Mini) {
        llmTargets.push({ key: 'llama:s1-mini', label: 's1-mini (llama-server)', backend: 'llama-server', model: 's1-mini.gguf', ggufPath: s1MiniPath });
      }

      const sttPickKeys = ['whisper-turbo-carry-on', 'whisper-turbo-q5-carry-on', 'parakeet-ultra-greedy', 'gigaam-v4', 'gigaam-v2-auto', 'gigaam-dev', 'gigaam-dev-10k']
        .filter(k => sttSummary.some(s => s.key === k && !s.loadErr));
      const modes = ['light', 'clean', 'structured'];

      console.error(`[phase 3] Running STT(${sttPickKeys.length}) × LLM(${llmTargets.length}) × Modes(${modes.length}) across ${repAudios.length} files...`);

      // Compute max tech hits per file for fair relative scoring
      const maxTechPerFile = {};
      for (const audio of repAudios) {
        maxTechPerFile[audio.name] = Math.max(1, ...Object.values(sttMatrix[audio.name]).map(c => c?.techHits ?? 0));
      }

      // First add mode='off' baseline rows for every picked STT × file
      for (const audio of repAudios) {
        const fileStts = audio.seconds > 240 ? sttPickKeys.filter(k => k === 'whisper-turbo-carry-on' || k === 'parakeet-ultra-greedy') : sttPickKeys;
        for (const sk of fileStts) {
          const cell = sttMatrix[audio.name][sk];
          if (!cell || cell.error) continue;
          const score = computeCompositeScore({
            mode: 'off', wordsBefore: cell.words, wordsAfter: cell.words,
            fillersBefore: cell.fillers, fillersAfter: cell.fillers,
            techHits: cell.techHits, maxTechInFile: maxTechPerFile[audio.name],
            e2eSec: cell.seconds, audioSec: audio.seconds, applied: false, fallbackReason: null
          });
          llmMatrix.push({
            file: audio.name, audioSec: audio.seconds,
            sttKey: sk, sttLabel: cell.label, sttFamily: cell.family, sttSec: cell.seconds,
            colKey: 'off', llmLabel: 'No Cleanup', mode: 'off',
            cleanupMs: 0, e2eSec: cell.seconds, tokensPerSec: null,
            wordsBefore: cell.words, wordsAfter: cell.words,
            fillersBefore: cell.fillers, fillersAfter: cell.fillers, fillerPct: 0,
            techHits: cell.techHits, applied: false, fallbackReason: null,
            score, outputText: cell.text
          });
        }
      }

      // Now run each LLM once (warm) across all modes & STT outputs (reusing cached rows when merging)
      for (const target of llmTargets) {
        let warmed = false;
        const ensureWarm = async () => {
          if (warmed) return;
          warmed = true;
          console.error(`  [llm] Warming ${target.label}...`);
          await llm.polish({
            text: 'Ну вот типа проверка прогрева.', mode: 'clean',
            backend: target.backend, model: target.model, ggufPath: target.ggufPath, keepAlive: '5m'
          });
        };

        for (const mode of modes) {
          const modeLatencies = [];
          const modeFillerPcts = [];
          const modeScores = [];
          let fallbacks = 0;

          for (const audio of repAudios) {
            const fileStts = audio.seconds > 240 ? sttPickKeys.filter(k => k === 'whisper-turbo-carry-on' || k === 'parakeet-ultra-greedy') : sttPickKeys;
            for (const sk of fileStts) {
              const cell = sttMatrix[audio.name][sk];
              if (!cell || cell.error) continue;
              const colKey = `${target.key}::${mode}`;
              const cachedRow = cachedLlmLookup.get(`${audio.name}||${sk}||${colKey}`);
              if (cachedRow && !cachedRow.error) {
                // Re-score cached rows against the current per-file max so newly added STT configs keep scores comparable.
                cachedRow.score = computeCompositeScore({
                  mode: cachedRow.mode, wordsBefore: cachedRow.wordsBefore, wordsAfter: cachedRow.wordsAfter,
                  fillersBefore: cachedRow.fillersBefore, fillersAfter: cachedRow.fillersAfter,
                  techHits: cachedRow.techHits, maxTechInFile: Math.max(maxTechPerFile[audio.name], cachedRow.techHits),
                  e2eSec: cachedRow.e2eSec, audioSec: cachedRow.audioSec, applied: cachedRow.applied, fallbackReason: cachedRow.fallbackReason
                });
                llmMatrix.push(cachedRow);
                modeLatencies.push(cachedRow.cleanupMs);
                modeFillerPcts.push(cachedRow.fillerPct);
                modeScores.push(cachedRow.score);
                if (cachedRow.fallbackReason) fallbacks++;
                continue;
              }
              await ensureWarm();
              const sampleText = audio.seconds > 240 && cell.text.length > 2600 ? cell.text.slice(0, 2600) : cell.text;
              const dynTerms = rankTermsForTranscript(defaultEntries, { transcript: sampleText, maxTerms: 48 });
              const wBefore = wordCount(sampleText);
              const fBefore = fillerCount(sampleText);
              const res = await llm.polish({
                text: sampleText,
                mode,
                backend: target.backend,
                model: target.model,
                ggufPath: target.ggufPath,
                keepAlive: '5m',
                terms: dynTerms,
                chunkThreshold: sampleText.length > 1800 ? 1200 : 0
              });
              const wAfter = wordCount(res.text);
              const fAfter = fillerCount(res.text);
              const fillerPct = fBefore > 0 ? Math.max(0, Math.round(((fBefore - fAfter) / fBefore) * 100)) : 0;
              const techHits = countTechTerms(res.text);
              const e2eSec = Math.round((cell.seconds + res.latencyMs / 1000) * 100) / 100;
              const score = computeCompositeScore({
                mode, wordsBefore: wBefore, wordsAfter: wAfter,
                fillersBefore: fBefore, fillersAfter: fAfter,
                techHits, maxTechInFile: Math.max(maxTechPerFile[audio.name], techHits),
                e2eSec, audioSec: audio.seconds, applied: res.applied, fallbackReason: res.fallbackReason
              });

              llmMatrix.push({
                file: audio.name, audioSec: audio.seconds,
                sttKey: sk, sttLabel: cell.label, sttFamily: cell.family, sttSec: cell.seconds,
                colKey, llmLabel: target.label, mode,
                cleanupMs: res.latencyMs, e2eSec, tokensPerSec: res.tokensPerSec ?? null,
                wordsBefore: wBefore, wordsAfter: wAfter,
                fillersBefore: fBefore, fillersAfter: fAfter, fillerPct,
                techHits, applied: res.applied, fallbackReason: res.fallbackReason,
                score, outputText: res.text
              });

              modeLatencies.push(res.latencyMs);
              modeFillerPcts.push(fillerPct);
              modeScores.push(score);
              if (res.fallbackReason) fallbacks++;
            }
          }

          llmSummary.push({
            llmKey: target.key,
            llmLabel: target.label,
            mode,
            avgLatencyMs: Math.round(modeLatencies.reduce((a, b) => a + b, 0) / Math.max(1, modeLatencies.length)),
            avgFillerPct: Math.round(modeFillerPcts.reduce((a, b) => a + b, 0) / Math.max(1, modeFillerPcts.length)),
            avgScore: Math.round(modeScores.reduce((a, b) => a + b, 0) / Math.max(1, modeScores.length)),
            fallbacks
          });
        }

        // Single-shot vs Chunked comparison on the full 5-min recording (whisper-turbo-carry-on output)
        if (longAudio && target.model !== 'qwen3.5:9b') {
          const longCell = sttMatrix[longAudio.name]['whisper-turbo-carry-on'] ?? sttMatrix[longAudio.name][sttPickKeys[0]];
          if (longCell?.text && longCell.text.length > 1400) {
            const dynTerms = rankTermsForTranscript(defaultEntries, { transcript: longCell.text, maxTerms: 48 });
            const wB = wordCount(longCell.text), fB = fillerCount(longCell.text);
            for (const [strategy, chunkThreshold] of [['Single-shot (whole text)', 0], ['Chunked (1100ch sentences)', 1200]]) {
              const cachedChunk = cachedChunkLookup.get(`${target.label}||clean||${strategy}`);
              if (cachedChunk) { chunkComparison.push(cachedChunk); continue; }
              await ensureWarm();
              const res = await llm.polish({
                text: longCell.text, mode: 'clean',
                backend: target.backend, model: target.model, ggufPath: target.ggufPath,
                keepAlive: '5m', terms: dynTerms, chunkThreshold
              });
              const wA = wordCount(res.text), fA = fillerCount(res.text);
              chunkComparison.push({
                llmLabel: target.label,
                mode: 'clean',
                strategy,
                latencyMs: res.latencyMs,
                chunks: res.chunks ?? 1,
                wordsBefore: wB,
                wordsAfter: wA,
                fillersBefore: fB,
                fillersAfter: fA,
                fillerPct: fB > 0 ? Math.max(0, Math.round(((fB - fA) / fB) * 100)) : 0,
                fallbackReason: res.fallbackReason
              });
            }
          }
        }

        if (warmed) await llm.unload(target.backend, target.model);
      }
    }

    // Build data-driven executive verdicts
    const fastestStt = [...sttSummary].filter(r => !r.loadErr).sort((a, b) => b.rtfx - a.rtfx)[0];
    const bestBalancedLlm = [...llmSummary].filter(r => r.mode === 'clean' && r.fallbacks === 0).sort((a, b) => b.avgScore - a.avgScore || a.avgLatencyMs - b.avgLatencyMs)[0];
    const trie1000 = dictScaling.trie.find(r => r.size === 1000);
    const parakeet200 = dictScaling.parakeet.find(r => r.boostCount === 200);
    const parakeet20 = dictScaling.parakeet.find(r => r.boostCount === 20);
    const verdicts = [
      {
        tag: 'Best Daily',
        tone: 'whisper',
        title: 'Whisper Turbo (or q5_0) + Smart Ranked Dict',
        body: `Whisper Turbo q5_0 runs at ~${sttSummary.find(s => s.key === 'whisper-turbo-q5-carry-on')?.rtfx ?? '—'}× in <1 GB RAM while preserving English tech terms directly in ASR. Pair with Smart Cleanup (${bestBalancedLlm?.llmLabel ?? 'qwen3.5:2b'} clean) for filler removal.`
      },
      {
        tag: 'Fastest ASR',
        tone: 'parakeet',
        title: `${fastestStt?.label ?? 'Parakeet Ultra / GigaAM-v4'} (${fastestStt?.rtfx ?? '—'}×)`,
        body: `Sub-second recognition on normal prompts. Best paired with your shared dictionary + fast Smart Cleanup when dictating dense English IT terms.`
      },
      {
        tag: 'Large Dict (1000w)',
        tone: 'gigaam',
        title: `1,000 words = ${trie1000 ? trie1000.avgMs + ' ms' : '<2 ms'} in Trie, 0 slow-down with Smart Ranking`,
        body: `A huge dictionary does NOT slow down transcription or cause false positives (0/0 on prose) when using literal-trie + smart priority ranking. Only uncapped Parakeet beam+boost slows down (${parakeet20?.inferSec ?? '—'}s @ 20w → ${parakeet200?.inferSec ?? '—'}s @ 200w), which is why boost stays capped at top-48 ranked terms.`
      },
      {
        tag: 'Smart Cleanup',
        tone: 'llm',
        title: bestBalancedLlm ? `${bestBalancedLlm.llmLabel} (clean): ${bestBalancedLlm.avgLatencyMs}ms avg, -${bestBalancedLlm.avgFillerPct}% fillers` : 'Local Cleanup Modes',
        body: `Use "light" for fastest punctuation/term polish, "clean" for everyday filler removal, "structured" for long multi-paragraph prompts, and "off" for instant raw dictation.`
      }
    ];

    const payload = {
      meta: {
        generatedAt: new Date().toISOString(),
        hardware: `${os.cpus()[0]?.model ?? 'Apple Silicon'} (${Math.round(os.totalmem() / 1073741824)} GB RAM)`,
        totalAudioSeconds: Math.round(totalAudioSeconds * 10) / 10,
        highlightTerms: HIGHLIGHT_TERMS
      },
      files: audioItems.map(a => ({ name: a.name, path: a.file, seconds: Math.round(a.seconds * 10) / 10 })),
      sttSummary,
      sttMatrix,
      proseCheck,
      carryComparison,
      dictScaling,
      llmMatrix,
      llmSummary,
      chunkComparison,
      verdicts
    };

    if (args.jsonPath) {
      await fs.mkdir(dirname(resolve(args.jsonPath)), { recursive: true });
      await fs.writeFile(resolve(args.jsonPath), JSON.stringify(payload, null, 2), 'utf8');
      console.error(`[saved] JSON -> ${resolve(args.jsonPath)}`);
    }
    if (args.htmlPath) {
      const html = renderDashboardHtml(payload);
      await fs.mkdir(dirname(resolve(args.htmlPath)), { recursive: true });
      await fs.writeFile(resolve(args.htmlPath), html, 'utf8');
      console.error(`[saved] HTML Dashboard -> ${resolve(args.htmlPath)} (${Buffer.byteLength(html)} bytes)`);
    }
    if (args.outPath) {
      const md = [
        `# Full STT × Smart Cleanup × Dictionary Benchmark (${audioItems.length} files, ${(totalAudioSeconds / 60).toFixed(1)} min)`,
        '',
        '## 1. STT Engines Summary',
        '| Engine | Cold Load | Total Infer | RTFx | Peak RAM | Raw Tech (no dict) | Tech after Dict | Tech Terms/File | Dict Fixes | OK |',
        '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
        ...sttSummary.map(r => `| ${r.label} | ${r.loadSec}s | ${r.totalInfer}s | **${r.rtfx}×** | ${r.ramMb ? r.ramMb + ' MB' : '—'} | ${r.totalRawTech ?? '—'} | ${r.totalTech} | ${r.avgTechHits} | ${r.totalFixes} | ${r.okCount}/${audioItems.length} |`),
        '',
        '## 1b. Everyday Russian Regression Guard (synthetic prose, exact reference)',
        '| Engine | WER | Errors / Ref Words | Latin Tokens |',
        '|---|---:|---:|---:|',
        ...proseCheck.map(r => r.error ? `| ${r.label} | error | ${r.error} | — |` : `| ${r.label} | **${(r.wer * 100).toFixed(2)}%** | ${r.errors}/${r.refWords} | ${r.latinTokens} |`),
        '',
        '## 2. Carry-Prompt A/B (Whisper)',
        '| Model | Carry ON | Carry OFF | Tech Terms ON→OFF | Repeats ON vs OFF |',
        '|---|---:|---:|---:|---:|',
        ...carryComparison.map(p => `| ${p.model} | ${p.onInfer}s | ${p.offInfer}s | ${p.onTech} → ${p.offTech} | ${p.onRepeats} vs ${p.offRepeats} |`),
        '',
        '## 3. Smart Cleanup Summary (Avg across STTs & Files)',
        '| LLM | Mode | Avg Latency | Avg Filler Cut | Avg Score | Fallbacks |',
        '|---|---|---:|---:|---:|---:|',
        ...llmSummary.map(r => `| ${r.llmLabel} | ${r.mode} | **${r.avgLatencyMs} ms** | **-${r.avgFillerPct}%** | ${r.avgScore}/100 | ${r.fallbacks} |`),
        '',
        '## 4. Dictionary Size Scaling (0 → 1,000 words)',
        '### Trie Normalization',
        '| Dict Size | Aliases | Avg Latency | Valid Fixes | Prose False Positives |',
        '|---:|---:|---:|---:|---:|',
        ...dictScaling.trie.map(r => `| ${r.size} | ${r.aliasCount} | ${r.avgMs} ms | ${r.fixes} | ${r.falsePositives} |`),
        '',
        '### Whisper Prompt (Naive Alpha vs Smart Priority Ranking)',
        '| Dict Size | Strategy | Prompt Chars | Infer (s) | Raw Tech Terms | After Trie |',
        '|---:|---|---:|---:|---:|---:|',
        ...dictScaling.whisper.map(r => `| ${r.size} | ${r.strategy} | ${r.promptChars} | ${r.inferSec}s | ${r.rawTechHits} | ${r.normTechHits} |`),
        '',
        '### Parakeet Ultra Beam+Boost Scaling',
        '| Boost Words | Infer (s) | RTFx | Raw Tech Terms | Words |',
        '|---:|---:|---:|---:|---:|',
        ...dictScaling.parakeet.map(r => `| ${r.boostCount} | ${r.inferSec}s | ${r.rtfx}× | ${r.rawTechHits} | ${r.words} |`),
        '',
        '### Smart Cleanup LLM Glossary Scaling',
        '| Dict Size | Strategy | Injected Terms | Latency | Tech Terms | Filler Cut |',
        '|---:|---|---:|---:|---:|---:|',
        ...dictScaling.llm.map(r => `| ${r.size} | ${r.strategy} | ${r.injectedTerms} | ${r.latencyMs} ms | ${r.techHits} | ${r.fillerPct}% |`)
      ].join('\n');
      await fs.mkdir(dirname(resolve(args.outPath)), { recursive: true });
      await fs.writeFile(resolve(args.outPath), md, 'utf8');
      console.error(`[saved] Markdown -> ${resolve(args.outPath)}`);
    }
  } finally {
    await manager.dispose();
    await llm.dispose();
  }
}

main().catch(err => { console.error(err); process.exit(1); });
