#!/usr/bin/env node
/**
 * Reproducible multi-engine STT + Super-Edit local LLM benchmark harness.
 * Loads each STT model ONCE and runs warm inference across all supplied audio files.
 *
 * Usage:
 *   node tools/benchmark.mjs file1.ogg file2.ogg ... [--llm qwen3:1.7b,qwen3.5:2b] [--modes light,clean,structured] [--out report.md]
 */

import { execFile as nodeExecFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { RuntimeManager } from '../runtime/runtime-manager.js';
import { LocalLlmRuntime } from '../runtime/llm-runtime.js';
import { buildWhisperPrompt } from '../core/prompt.js';
import { normalizeWithEntries } from '../core/normalization.js';

const execFile = promisify(nodeExecFile);

const DEFAULT_TERMS = [
  { canonical: 'DeepSeek Harness', aliases: ['DPC Harness', 'DPC Carnes', 'DeepSea Karnas', 'Deep See Carness', 'дипси карнес', 'DeepSeeKharness', 'DPC-Carnes', 'дипсик харнес'] },
  { canonical: 'Antigravity', aliases: ['антигравити', 'Антигравити'] },
  { canonical: 'Parakeet Ultra', aliases: ['Parakit Ultra', 'ParakeeT Ultra', 'паракит ультра', 'паракид ультра', 'паракит Ultra', 'Паракит Ультра'] },
  { canonical: 'GigaAM-v4', aliases: ['GigaAM-V4', 'Giga AM-V4', 'Gigam-v4', 'GigaAM v4', 'GigaAM тире v4', 'гiga am тире в четыре'] },
  { canonical: 'GigaAM Multilingual-v2', aliases: ['GigaAM Multilingual-V2', 'Giga AM Multilingual-V2', 'Gigamultilingual-v2', 'Gigam Multilingual-v2', 'Giga AM Multilingual тире v два', 'Giga AM Multilingual тире в два'] },
  { canonical: 'Whisper Turbo', aliases: ['Visper Turbo', 'Whisper Turбо', 'Виспер Турбо'] },
  { canonical: 'Whisper Large v3', aliases: ['Visper Large V3', 'Whisper Large V три', 'Виспер Ларч V3'] },
  { canonical: 'SuperWhisper', aliases: ['Super Visper', 'Supervisper', 'Super Whisper', 'Супер Виспер', 'супер Whisper'] },
  { canonical: 'Greenplum', aliases: ['Greenplama', 'Гринплама', 'Green Plama', 'гринплам'] },
  { canonical: 'ClickHouse', aliases: ['Кликхаус', 'кликхаус'] },
  { canonical: 'Kotlin', aliases: ['Котлине', 'Kotline', 'Котлин'] },
  { canonical: 'Ollama', aliases: ['Оллама', 'оллама'] },
  { canonical: 'Qwen3', aliases: ['Квен3', 'квен 3', 'Квен 3'] },
  { canonical: 'GitHub', aliases: ['Гитхаб', 'гитхаб'] },
  { canonical: 'Docker', aliases: ['Докер', 'докер'] },
  { canonical: 'Kubernetes', aliases: ['Кубернетес', 'кубернетес'] }
];

function parseArgs(argv) {
  const files = [];
  let llmModels = ['qwen3:1.7b', 'qwen3.5:2b'];
  let modes = ['clean'];
  let skipGigaam = false;
  let skipLlm = false;
  let only = null;
  let outPath = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--llm' && argv[i + 1]) llmModels = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if ((a === '--mode' || a === '--modes') && argv[i + 1]) modes = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--only' && argv[i + 1]) only = new Set(argv[++i].split(',').map(s => s.trim()));
    else if (a === '--out' && argv[i + 1]) outPath = argv[++i];
    else if (a === '--skip-gigaam') skipGigaam = true;
    else if (a === '--skip-llm') skipLlm = true;
    else if (!a.startsWith('--')) files.push(a);
  }
  return { files, llmModels, modes, skipGigaam, skipLlm, only, outPath };
}

async function toCanonicalWav(inputPath) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-bench-'));
  const pcmPath = join(dir, 'audio.pcm');
  await execFile('ffmpeg', ['-v', 'error', '-y', '-i', inputPath, '-ar', '16000', '-ac', '1', '-f', 's16le', pcmPath]);
  const pcm = await fs.readFile(pcmPath);
  await fs.rm(dir, { recursive: true, force: true });
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24); header.writeUInt32LE(32000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function fillerCount(text) {
  const matches = String(text ?? '').match(/(?:^|[^\p{L}])(?:вот|типа|ну|короче|как\s+бы|условно\s+говоря|получается|в\s+принципе)(?=$|[^\p{L}])/giu);
  return matches ? matches.length : 0;
}

async function main() {
  const { files, llmModels, modes, skipGigaam, skipLlm, only, outPath } = parseArgs(process.argv.slice(2));
  if (!files.length) { console.error('Usage: node tools/benchmark.mjs <audio-file> [...]'); process.exit(1); }
  const targets = files;

  const manager = new RuntimeManager({ config: { timeoutMs: 300000 }, maxAudioSeconds: 600, idleUnloadMs: 0 });
  const llm = new LocalLlmRuntime({ timeoutMs: 120000 });
  const catalog = await manager.catalog();
  const entries = DEFAULT_TERMS.map((t, idx) => ({
    id: `t${idx}`, canonical: t.canonical, aliases: t.aliases, kind: 'correction', status: 'confirmed', scope: { global: true }, sourceRefs: []
  }));
  const hints = DEFAULT_TERMS.map(t => t.canonical);
  const prompt = buildWhisperPrompt({
    contexts: ['Разработка плагина диктовки для DeepSeek Harness на русском с английскими техническими терминами.'],
    terms: hints
  });

  const configs = [
    { key: 'whisper-turbo', label: 'Whisper Turbo (warm + prompt)', modelId: 'whisper-turbo', usePrompt: true, options: { carryInitialPrompt: true } },
    { key: 'whisper-turbo-q5', label: 'Whisper Turbo q5_0 (warm + prompt)', modelId: 'whisper-turbo-q5', usePrompt: true, options: { carryInitialPrompt: true } },
    { key: 'whisper-large-v3', label: 'Whisper Large v3 (warm + prompt)', modelId: 'whisper-large-v3', usePrompt: true, options: { carryInitialPrompt: true } },
    { key: 'parakeet-ultra-greedy', label: 'Parakeet Ultra (greedy)', modelId: 'parakeet-ultra', usePrompt: false, options: { decodeMode: 'greedy' } },
    { key: 'parakeet-ultra-boost', label: 'Parakeet Ultra (beam+boost 2.0)', modelId: 'parakeet-ultra', usePrompt: false, options: { decodeMode: 'beam-boost', boostWeight: 2.0, beamSize: 4 } },
    ...(!skipGigaam ? [
      { key: 'gigaam-v4', label: 'GigaAM-v4 (MPS)', modelId: 'gigaam-v4', usePrompt: false, options: {} },
      { key: 'gigaam-v2', label: 'GigaAM Multi-v2 (MPS auto)', modelId: 'gigaam-v2', usePrompt: false, options: { gigaamLanguage: 'auto' } }
    ] : [])
  ].filter(c => {
    if (only && !only.has(c.modelId) && !only.has(c.key)) return false;
    return catalog.find(m => m.id === c.modelId)?.installed;
  });

  const audioItems = [];
  for (const file of targets) {
    const wavBytes = await toCanonicalWav(file);
    audioItems.push({ file, name: basename(file), wavBytes, seconds: (wavBytes.length - 44) / 32000 });
  }
  const totalAudioSec = audioItems.reduce((sum, a) => sum + a.seconds, 0);

  const lines = [];
  const log = s => { console.log(s); lines.push(s); };

  log(`# Multi-Engine STT & Super-Edit Benchmark (${audioItems.length} файлов, итого ${totalAudioSec.toFixed(1)}s = ${(totalAudioSec / 60).toFixed(1)} мин)\n`);
  log('Файлы: ' + audioItems.map(a => `\`${a.name}\` (${a.seconds.toFixed(1)}s)`).join(', ') + '\n');

  // Results matrix: results[fileName][cfg.key] = {...}
  const matrix = Object.fromEntries(audioItems.map(a => [a.name, {}]));
  const summaryRows = [];

  try {
    for (const cfg of configs) {
      await manager.unloadAll();
      let loadSec = 0;
      let ramMb = null;
      let totalInfer = 0;
      let totalFixes = 0;
      let totalWords = 0;
      let okCount = 0;
      let loadErr = null;
      try {
        const tLoad = performance.now();
        await manager.prepare(cfg.modelId, undefined, cfg.options);
        loadSec = (performance.now() - tLoad) / 1000;
      } catch (error) {
        loadErr = String(error?.message ?? error).slice(0, 80);
      }

      if (!loadErr) {
        for (const audio of audioItems) {
          try {
            const res = await manager.transcribe({
              audio: audio.wavBytes,
              language: 'ru',
              hints,
              prompt: cfg.usePrompt ? prompt : '',
              modelId: cfg.modelId,
              options: { ...cfg.options, fallbackToWhisper: false }
            });
            const rt = await manager.runtimeStatus();
            if (rt?.ramMb) ramMb = Math.max(ramMb ?? 0, rt.ramMb);
            const norm = normalizeWithEntries(res.text, entries, {});
            const words = norm.text.split(/\s+/).filter(Boolean).length;
            const fillers = fillerCount(norm.text);
            matrix[audio.name][cfg.key] = {
              label: cfg.label,
              seconds: res.inferenceSeconds,
              rtfx: res.inferenceSeconds > 0 ? audio.seconds / res.inferenceSeconds : 0,
              raw: res.text,
              text: norm.text,
              fixes: norm.replacements,
              words,
              fillers
            };
            totalInfer += res.inferenceSeconds;
            totalFixes += norm.replacements.length;
            totalWords += words;
            okCount++;
          } catch (error) {
            matrix[audio.name][cfg.key] = { label: cfg.label, error: String(error?.message ?? error).slice(0, 100) };
          }
        }
      }
      await manager.unloadAll();
      summaryRows.push({
        label: cfg.label,
        loadSec,
        totalInfer,
        rtfx: totalInfer > 0 ? totalAudioSec / totalInfer : 0,
        ramMb,
        totalFixes,
        totalWords,
        okCount,
        loadErr
      });
      console.error(`[done] ${cfg.label}: load=${loadSec.toFixed(2)}s totalInfer=${totalInfer.toFixed(2)}s (${okCount}/${audioItems.length})`);
    }

    log('## 1. Сводная таблица скорости и RAM (по всем файлам)\n');
    log('| Модель | Холодный старт | Сумм. инференс | Средний RTFx | Пик RAM | Замен словаря | Слов | OK |');
    log('|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const r of summaryRows) {
      if (r.loadErr) log(`| ${r.label} | ERR | ${r.loadErr} | — | — | — | — | 0/${audioItems.length} |`);
      else log(`| ${r.label} | ${r.loadSec.toFixed(2)}s | **${r.totalInfer.toFixed(2)}s** | **${r.rtfx.toFixed(1)}×** | ${r.ramMb ? `${r.ramMb} MB` : '—'} | ${r.totalFixes} | ${r.totalWords} | ${r.okCount}/${audioItems.length} |`);
    }

    log('\n## 2. По каждому файлу (время / RTFx / слов / замен)\n');
    for (const audio of audioItems) {
      log(`### \`${audio.name}\` (${audio.seconds.toFixed(1)}s)\n`);
      log('| Модель | Время | RTFx | Слов | Паразитов | Замен словаря | Фрагмент (первые 220 симв.) |');
      log('|---|---:|---:|---:|---:|---:|---|');
      for (const cfg of configs) {
        const cell = matrix[audio.name][cfg.key];
        if (!cell || cell.error) log(`| ${cfg.label} | ERR | — | — | — | — | ${cell?.error ?? 'skipped'} |`);
        else log(`| ${cfg.label} | ${cell.seconds.toFixed(2)}s | ${cell.rtfx.toFixed(1)}× | ${cell.words} | ${cell.fillers} | ${cell.fixes.length} | ${cell.text.replace(/\s+/g, ' ').slice(0, 220)}… |`);
      }
      log('');
    }

    if (!skipLlm) {
      const ollama = await llm.inspectOllama();
      // Pick the shortest file (full) + a ~1200-char excerpt from the 5-min file for crisp Super-Edit comparison
      const sorted = [...audioItems].sort((a, b) => a.seconds - b.seconds);
      const llmSamples = [];
      for (const pick of [sorted[0], sorted.find(a => a.seconds >= 250) ?? sorted.at(-1)].filter(Boolean)) {
        const base = matrix[pick.name]['whisper-turbo'] ?? matrix[pick.name]['parakeet-ultra-greedy'];
        if (base?.text) {
          const text = base.text.length > 1800 ? base.text.slice(0, 1800) : base.text;
          llmSamples.push({ name: pick.name, source: base.label, text, words: text.split(/\s+/).length, fillers: fillerCount(text) });
        }
      }

      log('\n## 3. Super-Edit (Локальная LLM пост-обработка)\n');
      for (const sample of llmSamples) {
        log(`### Вход: \`${sample.name}\` (${sample.source}, ${sample.words} слов, паразитов: ${sample.fillers})\n`);
        log(`> **Оригинал (после словаря):** ${sample.text.replace(/\s+/g, ' ')}\n`);
        log('| LLM | Режим | Warm мс | Применено | Слов до→после | Паразитов до→после | Статус |');
        log('|---|---|---:|---|---|---|----|');
        const outputs = [];
        for (const modelName of llmModels) {
          if (!ollama.available || !ollama.models.some(m => m.name === modelName)) {
            log(`| ${modelName} | — | — | — | — | — | не установлена в Ollama |`);
            continue;
          }
          for (const mode of modes) {
            // Warmup once if first mode, then measured warm run
            await llm.polish({ text: 'Ну вот типа тест.', mode, backend: 'ollama', model: modelName, keepAlive: '2m', terms: hints });
            const res = await llm.polish({ text: sample.text, mode, backend: 'ollama', model: modelName, keepAlive: '2m', terms: hints });
            const outWords = res.text.split(/\s+/).filter(Boolean).length;
            const outFillers = fillerCount(res.text);
            log(`| \`${modelName}\` | \`${mode}\` | **${res.latencyMs} ms** | ${res.applied ? 'да' : 'нет'} | ${sample.words} → ${outWords} | **${sample.fillers} → ${outFillers}** | ${res.fallbackReason ?? 'ok'} |`);
            outputs.push({ modelName, mode, res });
          }
          await llm.unload('ollama', modelName);
        }
        log('');
        for (const o of outputs) {
          log(`#### \`${o.modelName}\` (${o.mode}, ${o.res.latencyMs} ms)\n> ${o.res.text}\n`);
        }
      }
    }

    log('\n## 4. Полные расшифровки ключевых моделей\n');
    for (const audio of audioItems) {
      log(`### Файл \`${audio.name}\` (${audio.seconds.toFixed(1)}s)\n`);
      for (const key of ['whisper-turbo', 'whisper-large-v3', 'parakeet-ultra-greedy', 'parakeet-ultra-boost', 'gigaam-v2']) {
        const cell = matrix[audio.name][key];
        if (!cell || cell.error) continue;
        log(`#### ${cell.label} (${cell.seconds.toFixed(2)}s, ${cell.words} слов, замен: ${cell.fixes.length})`);
        if (cell.fixes.length) log(`Замены: ${cell.fixes.map(f => `\`${f.from}→${f.to}\``).join(', ')}`);
        log(`> ${cell.text.replace(/\n+/g, ' ')}\n`);
      }
    }

    if (outPath) {
      await fs.writeFile(outPath, lines.join('\n'), 'utf8');
      console.error(`[saved] ${outPath}`);
    }
  } finally {
    await manager.dispose();
    await llm.dispose();
  }
}

main().catch(err => { console.error(err); process.exit(1); });
