#!/usr/bin/env node
/**
 * Real end-to-end integration tests & benchmarks for @local/dsh-voice-whisper.
 * Runs exclusively in os.tmpdir() — NEVER modifies ~/.dsh/* or live user storages.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  defaultModelCatalog, discoverCatalog, WhisperServerAdapter, WhisperEngine, HttpSidecarAdapter,
  filterSttHallucination, normalizeWithEntries, rankTermsForPrompt, validateWav
} from '../core/index.js';
import { SpeechSegmenter, encodeWave } from '../runtime/browser.js';
import { RuntimeManager } from '../runtime/runtime-manager.js';
import { LocalLlmRuntime } from '../runtime/llm-runtime.js';
import { createVoiceService } from '../runtime/service.js';
import { createUiFixture, find, visibleText } from '../tests/helpers-ui.js';

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const workDir = await fs.mkdtemp(join(tmpdir(), 'dsh-voice-e2e-'));

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function makePinkNoise(seconds, db = -46, rate = 16000) {
  const samples = new Float32Array(Math.round(seconds * rate));
  let seed = 42, prev = 0;
  for (let i = 0; i < samples.length; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const u = (seed / 0xffffffff) * 2 - 1;
    prev = 0.85 * prev + 0.15 * u;
    samples[i] = prev;
  }
  // Normalize RMS to exact target dBFS
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) sumSq += samples[i] * samples[i];
  const currentRms = Math.sqrt(sumSq / samples.length) || 1;
  const targetRms = Math.pow(10, db / 20);
  const gain = targetRms / currentRms;
  for (let i = 0; i < samples.length; i++) samples[i] = Math.max(-1, Math.min(1, samples[i] * gain));
  return samples;
}

async function synthesizeSpeechWav(text, filename, voice = 'Milena') {
  const aiff = join(workDir, `${filename}.aiff`);
  const wav = join(workDir, `${filename}.wav`);
  try {
    await execFileAsync('/usr/bin/say', ['-v', voice, '-o', aiff, text], { timeout: 15000 });
  } catch {
    await execFileAsync('/usr/bin/say', ['-o', aiff, text], { timeout: 15000 });
  }
  // Convert to canonical 16 kHz mono 16-bit PCM WAV with 44-byte header
  await execFileAsync('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', aiff, wav], { timeout: 15000 });
  const raw = await fs.readFile(wav);
  // afconvert sometimes inserts a FLLR chunk before `data`; re-encode through our canonical PCM16 WAV encoder!
  const dataIdx = raw.indexOf(Buffer.from('data'));
  assert.ok(dataIdx > 12, 'Missing data chunk in synthesized WAV');
  const dataLen = raw.readUInt32LE(dataIdx + 4);
  const pcm = raw.subarray(dataIdx + 8, dataIdx + 8 + dataLen);
  const floats = new Float32Array(pcm.length >> 1);
  for (let i = 0; i < floats.length; i++) floats[i] = pcm.readInt16LE(i * 2) / 32768;
  return { floats, wavBytes: Buffer.from(encodeWave(floats)) };
}

const results = {};

try {
  console.log(`\n=== E2E Workspace: ${workDir} ===`);

  // ---------------------------------------------------------------------------
  // E2E 1: Real Live Storage Migration + Compaction + ComposerStatus Benchmark
  // ---------------------------------------------------------------------------
  console.log('\n[E2E 1] Live storage copy migration, compaction, normalization, prompt diversity & composerStatus latency...');
  const liveStoragePath = join(homedir(), '.dsh/storages/local_voice_whisper.json');
  const tempStoragePath = join(workDir, 'local_voice_whisper.copy.json');
  await fs.copyFile(liveStoragePath, tempStoragePath);
  const copiedRaw = JSON.parse(await fs.readFile(tempStoragePath, 'utf8'));
  const recs = copiedRaw.tables.records;

  let vocabPayload = structuredClone(recs.vocabulary.payload);
  let prefsPayload = structuredClone(recs.preferences.payload);
  let dictPayload = structuredClone(recs.dictations.payload);
  let auditsPayload = structuredClone(recs.audits.payload);
  const beforeVocabBytes = Buffer.byteLength(JSON.stringify(vocabPayload), 'utf8');
  const beforeJournalBytes = Buffer.byteLength(JSON.stringify(vocabPayload.journal), 'utf8');
  const beforeEntryCount = vocabPayload.entries.length;
  const beforeDictCount = dictPayload.entries.length;

  const mockCtx = {
    workspaceRegistry: {
      list: () => [{ id: 'w1', path: '/tmp/deepseek-harness', title: 'deepseek-harness', updatedAt: '2026-12-10' }],
      resolveByPath: async () => ({ id: 'w1', path: '/tmp/deepseek-harness', title: 'deepseek-harness' })
    },
    sessions: {
      get: id => id === 'e2e-sess' ? {
        id: 'e2e-sess',
        cwd: '/tmp/deepseek-harness',
        deriveMessages: () => [
          { role: 'user', content: [{ type: 'text', text: 'Настрой Whisper, Qwen3 и GitHub Actions в Figma проекте' }] }
        ]
      } : null
    },
    workingDirectory: { get: s => s.cwd },
    speechToText: { listProviders: () => [{ id: 'whisper-local', name: 'Local Voice', languages: ['auto', 'ru', 'en'] }] },
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) },
    llm: {
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } })
    },
    sessionQuery: { filterEvents: async () => [], filterSessions: async () => [], readTitleSnapshots: async () => [] }
  };

  const bootStart = performance.now();
  const svc = await createVoiceService(mockCtx, {
    config: {
      cliPath: '/opt/homebrew/bin/whisper-cli',
      serverPath: '/opt/homebrew/bin/whisper-server',
      modelPath: join(homedir(), 'Library/Application Support/superwhisper/ggml-large-v3-turbo.bin'),
      timeoutMs: 120000,
      maxAudioSeconds: 120
    },
    loadState: async () => structuredClone(vocabPayload),
    saveState: async v => { vocabPayload = structuredClone(v); },
    loadSettings: async () => structuredClone(prefsPayload),
    saveSettings: async v => { prefsPayload = structuredClone(v); },
    loadLog: async () => structuredClone(dictPayload),
    saveLog: async v => { dictPayload = structuredClone(v); },
    loadAudits: async () => structuredClone(auditsPayload),
    saveAudits: async v => { auditsPayload = structuredClone(v); }
  });
  const bootHealth = await svc.engineHealth();
  const bootMs = Math.round((performance.now() - bootStart) * 100) / 100;
  assert.equal(bootHealth.ready, true);

  // Verify zero data loss on load
  const loadedSnap = await svc.store.snapshot();
  assert.equal(loadedSnap.entries.length, beforeEntryCount, 'All 258 live entries must load without loss');
  assert.equal(await svc.log.size(), beforeDictCount, 'All 92 live dictation segments must load without loss');

  // Verify live dotted aliases now normalize!
  const dotNorm = normalizeWithEntries('Проверь Gemini 4.Neon и 6.2.Sol, но не файл test.js', loadedSnap.entries, {});
  assert.equal(dotNorm.text, 'Проверь Gemini 4 Neon и OpenAI Codex 6.2 Sol, но не файл test.js');
  assert.equal(dotNorm.replacements.length, 2);

  // Verify Segment 0 prompt eliminates A-D starvation on real live 258-entry vocabulary!
  const ranked0 = rankTermsForPrompt(loadedSnap.entries, { recentText: '', contextText: loadedSnap.contexts?.global?.text ?? '', maxTerms: 48 });
  const afterD = ranked0.filter(term => term[0].toUpperCase() > 'D').length;
  assert.ok(afterD >= 20, `Expected balanced A-Z distribution on real live vocab, got ${afterD} E-Z terms`);
  assert.ok(ranked0.some(t => /Whisper|Qwen|GitHub|Figma|Kubernetes/i.test(t)), `Expected key E-Z tech terms in Segment 0 prompt: ${ranked0.slice(0, 20).join(', ')}`);

  // Compact live vocabulary + verify revision unchanged + round-trip add & undo
  const compStats = await svc.store.compact();
  const afterVocabBytes = Buffer.byteLength(JSON.stringify(vocabPayload), 'utf8');
  const afterJournalBytes = Buffer.byteLength(JSON.stringify(vocabPayload.journal), 'utf8');
  assert.equal(vocabPayload.entries.length, beforeEntryCount, 'Compaction must preserve 100% of user terms');
  assert.ok(afterVocabBytes < beforeVocabBytes * 0.5, `Expected >50% vocab shrink (${beforeVocabBytes} -> ${afterVocabBytes})`);
  assert.ok(afterJournalBytes < 48000, `Expected journal < 48 KB, got ${afterJournalBytes}`);

  // Round-trip write & undo on migrated storage
  const revBefore = vocabPayload.revision;
  const added = await svc.dispatch('localVoice/dictionary', {
    operation: 'add', global: true, expectedRevision: revBefore, requestId: 'e2e-add-1',
    candidates: [{ canonical: 'E2ETestTerm', aliases: ['едватест'], kind: 'correction' }]
  }, new AbortController().signal);
  assert.equal(added.entries.some(e => e.canonical === 'E2ETestTerm'), true);
  const undone = await svc.dispatch('localVoice/dictionary', {
    operation: 'undo', global: true, expectedRevision: added.revision, requestId: 'e2e-undo-1', journalId: added.journalId
  }, new AbortController().signal);
  assert.equal(undone.entries.some(e => e.canonical === 'E2ETestTerm'), false);
  assert.equal(vocabPayload.entries.length, beforeEntryCount);

  // Benchmark composerStatus vs full status!
  const composerTimes = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    const cs = await svc.status({ sessionId: 'e2e-sess', mode: 'composer' });
    composerTimes.push(performance.now() - t0);
    assert.equal(cs.mode, 'composer');
    assert.equal(cs.engine.ready, true);
  }
  const fullTimes = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const fsRes = await svc.status({ sessionId: 'e2e-sess' });
    fullTimes.push(performance.now() - t0);
    assert.ok(Array.isArray(fsRes.catalog) && fsRes.catalog.length >= 8);
  }
  await svc.dispose();

  const median = arr => { const s = [...arr].sort((a, b) => a - b); return Math.round(s[Math.floor(s.length / 2)] * 100) / 100; };
  results.storageMigration = {
    entriesPreserved: beforeEntryCount,
    dictationsPreserved: beforeDictCount,
    beforeVocabBytes, afterVocabBytes,
    beforeJournalBytes, afterJournalBytes,
    vocabReductionPct: Math.round((1 - afterVocabBytes / beforeVocabBytes) * 1000) / 10,
    journalReductionPct: Math.round((1 - afterJournalBytes / beforeJournalBytes) * 1000) / 10,
    compStats
  };
  results.statusBenchmark = {
    bootMs,
    composerColdMs: Math.round(composerTimes[0] * 100) / 100,
    composerWarmMedianMs: median(composerTimes.slice(1)),
    fullStatusMedianMs: median(fullTimes)
  };
  console.log('  ✓ Storage migration:', JSON.stringify(results.storageMigration));
  console.log('  ✓ Status benchmark:', JSON.stringify(results.statusBenchmark));
  assert.ok(results.statusBenchmark.composerWarmMedianMs < 2.0, `Expected warm composerStatus < 2ms, got ${results.statusBenchmark.composerWarmMedianMs}ms`);

  // ---------------------------------------------------------------------------
  // E2E 2: Real whisper-server + Ambient Noise VAD/Hallucination Guard + Real Speech
  // ---------------------------------------------------------------------------
  console.log('\n[E2E 2] Real whisper-server E2E (ambient noise VAD drop + hallucination guard + real speech)...');
  const catalog = await discoverCatalog(defaultModelCatalog());
  const whisperModel = catalog.find(m => m.id === 'whisper-turbo-q5' && m.installed) ?? catalog.find(m => m.family === 'whisper' && m.installed);
  assert.ok(whisperModel, 'Expected at least one local Whisper model installed');

  // 2a. Browser SpeechSegmenter drops ambient noise across -50..-42 dBFS
  const noiseResults = [];
  for (const db of [-50, -48, -45, -42]) {
    const seg = new SpeechSegmenter({ sampleRate: 16000, minSeconds: 14, maxSeconds: 28 });
    seg.push(makePinkNoise(1.5, db));
    noiseResults.push({ db, speech: seg.flush().speech });
  }
  assert.ok(noiseResults.every(r => r.speech === false), `Expected 0/4 ambient noise false positives: ${JSON.stringify(noiseResults)}`);

  // 2b. Even if 1.2s pink noise (-46 dBFS) is fed directly to real whisper-server, hallucination filter catches it!
  const whisperAdapter = new WhisperServerAdapter({ timeoutMs: 30000 });
  const pinkWav = Buffer.from(encodeWave(makePinkNoise(1.2, -46)));
  const pinkVal = validateWav(pinkWav);
  let whisperPid = null;
  try {
    const rawNoiseOut = await whisperAdapter.transcribe({ ...pinkVal, language: 'ru', hints: [], prompt: '' }, whisperModel);
    whisperPid = whisperAdapter.status().pid;
    const filteredNoise = filterSttHallucination(rawNoiseOut.text, {
      audioSeconds: rawNoiseOut.audioSeconds,
      rmsDb: rawNoiseOut.rmsDb,
      peakDb: rawNoiseOut.peakDb,
      avgNoSpeechProb: rawNoiseOut.avgNoSpeechProb,
      avgLogprob: rawNoiseOut.avgLogprob
    });
    assert.equal(filteredNoise.text, '', `Expected real whisper-server pink-noise output "${rawNoiseOut.text}" to be filtered cleanly`);

    // 2c. Real macOS `say` speech clip passes SpeechSegmenter AND transcribes accurately via warm whisper-server!
    const speech = await synthesizeSpeechWav('Привет, проверь пожалуйста настройки локальной диктовки.', 'ru-speech', 'Milena');
    const speechSeg = new SpeechSegmenter({ sampleRate: 16000, minSeconds: 14, maxSeconds: 28 });
    speechSeg.push(makePinkNoise(0.4, -48));
    speechSeg.push(speech.floats);
    speechSeg.push(makePinkNoise(0.4, -48));
    const segOut = speechSeg.flush();
    assert.equal(segOut.speech, true, 'Real speech must pass SpeechSegmenter');
    const speechVal = validateWav(Buffer.from(encodeWave(segOut.samples)));
    const speechOut = await whisperAdapter.transcribe({ ...speechVal, language: 'ru', hints: [], prompt: '' }, whisperModel);
    const guardSpeech = filterSttHallucination(speechOut.text, {
      audioSeconds: speechOut.audioSeconds, rmsDb: speechOut.rmsDb, peakDb: speechOut.peakDb,
      avgNoSpeechProb: speechOut.avgNoSpeechProb, avgLogprob: speechOut.avgLogprob
    });
    assert.equal(guardSpeech.filtered, false, `Real speech must NOT be filtered: "${speechOut.text}"`);
    assert.ok(guardSpeech.text.length >= 10, `Expected real Russian transcript, got "${guardSpeech.text}"`);
    assert.equal(speechOut.loadSeconds, 0, 'Warm second whisper-server call must have loadSeconds === 0');

    // 2d. Real whisper-cli fallback with all new hallucination thresholds & carryInitialPrompt: false
    const cli = new WhisperEngine({
      cliPath: whisperModel.resolved.cliPath,
      modelPath: whisperModel.resolved.modelPath,
      noSpeechThold: 0.6, entropyThold: 2.4, logprobThold: -1.0, suppressNst: true
    });
    const cliOut = await cli.transcribe({
      audio: speech.wavBytes, language: 'ru', hints: ['Whisper'], prompt: 'Whisper', carryInitialPrompt: false
    });
    await cli.dispose();
    assert.ok(cliOut.text.length >= 10, `Expected real whisper-cli fallback transcript, got "${cliOut.text}"`);

    results.whisperE2e = {
      modelId: whisperModel.id,
      vadNoiseFalsePositives: noiseResults.filter(r => r.speech).length,
      rawNoiseText: rawNoiseOut.text,
      filteredNoiseReason: filteredNoise.reason,
      coldLoadSeconds: rawNoiseOut.loadSeconds,
      warmSpeechText: guardSpeech.text,
      warmSpeechInferSeconds: Math.round(speechOut.inferenceSeconds * 1000) / 1000,
      warmSpeechLoadSeconds: speechOut.loadSeconds,
      cliFallbackInferSeconds: Math.round(cliOut.inferenceSeconds * 1000) / 1000
    };
    console.log('  ✓ Real whisper-server & whisper-cli E2E:', JSON.stringify(results.whisperE2e));
  } finally {
    await whisperAdapter.unload();
  }
  assert.equal(isPidAlive(whisperPid), false, 'whisper-server PID must be cleanly terminated after unload()');

  // ---------------------------------------------------------------------------
  // E2E 3: Real Python Sidecars — Fail-Closed Auth, Offline GigaAM-v4 Load (<5s!), Parent-PID Watchdog
  // ---------------------------------------------------------------------------
  console.log('\n[E2E 3] Real Python sidecars (fail-closed auth, offline GigaAM-v4 speed, parent-PID watchdog)...');
  const gigaModel = catalog.find(m => m.id === 'gigaam-v4' && m.installed);
  assert.ok(gigaModel && gigaModel.resolved.snapshotDir, 'Expected locally cached gigaam-v4 snapshot');

  // 3a. Fail-closed auth: starting either sidecar without DSH_STT_TOKEN must exit non-zero immediately
  for (const script of ['sidecars/gigaam_stt_server.py', 'sidecars/mlx_stt_server.py']) {
    const child = spawn('python3', ['-B', join(root, script), '--host', '127.0.0.1', '--port', '0'], {
      env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', d => { stderr += String(d); });
    const [code] = await once(child, 'close');
    assert.notEqual(code, 0, `${script} must fail closed when DSH_STT_TOKEN is unset`);
    assert.match(stderr, /DSH_STT_TOKEN/);
  }

  // 3b. Offline GigaAM-v4 cold load + unauthorized 401 check + real WAV transcription + separated loadSeconds vs inferenceSeconds
  const gigaAdapter = new HttpSidecarAdapter({
    id: 'gigaam-sidecar',
    displayName: 'GigaAM MPS Sidecar',
    scriptPath: join(root, 'sidecars/gigaam_stt_server.py'),
    timeoutMs: 60000
  });
  let gigaPid = null;
  try {
    const speech = await synthesizeSpeechWav('Привет мир, локальный тест работает быстро.', 'giga-speech', 'Milena');
    const speechVal = validateWav(speech.wavBytes);
    const coldOut = await gigaAdapter.transcribe({ ...speechVal, language: 'ru', hints: [], prompt: '' }, gigaModel);
    gigaPid = gigaAdapter.status().pid;
    const gigaPort = gigaAdapter.status().port;
    assert.ok(coldOut.loadSeconds < 10, `Expected offline GigaAM-v4 cold load << 60s baseline (got ${coldOut.loadSeconds}s)`);
    assert.ok(coldOut.inferenceSeconds < 5, `Expected pure inferenceSeconds < 5s (got ${coldOut.inferenceSeconds}s)`);
    assert.ok(coldOut.text.length >= 6, `Expected GigaAM transcript, got "${coldOut.text}"`);

    // Unauthorized HTTP request to running sidecar MUST return 401
    const unauth = await fetch(`http://127.0.0.1:${gigaPort}/health`);
    assert.equal(unauth.status, 401, 'Missing Bearer token must return 401');
    const badAuth = await fetch(`http://127.0.0.1:${gigaPort}/health`, { headers: { authorization: 'Bearer wrong-token' } });
    assert.equal(badAuth.status, 401, 'Invalid Bearer token must return 401');

    // Second warm call has loadSeconds === 0
    const warmOut = await gigaAdapter.transcribe({ ...speechVal, language: 'ru', hints: [], prompt: '' }, gigaModel);
    assert.equal(warmOut.loadSeconds, 0);

    results.gigaamE2e = {
      snapshotDir: gigaModel.resolved.snapshotDir,
      coldLoadSeconds: coldOut.loadSeconds,
      coldInferSeconds: Math.round(coldOut.inferenceSeconds * 1000) / 1000,
      warmInferSeconds: Math.round(warmOut.inferenceSeconds * 1000) / 1000,
      transcript: coldOut.text,
      unauthStatus: unauth.status
    };
    console.log('  ✓ Real GigaAM-v4 offline E2E:', JSON.stringify(results.gigaamE2e));
  } finally {
    await gigaAdapter.unload();
  }
  assert.equal(isPidAlive(gigaPid), false, 'GigaAM sidecar PID must be cleanly terminated after unload()');

  // 3b-bis. Real MLX sidecar (parakeet-ultra greedy -> beam-boost loadSeconds tracking + fluid-speech-pro cleanMode)
  const ultraModel = catalog.find(m => m.id === 'parakeet-ultra' && m.installed);
  const fluidModel = catalog.find(m => m.id === 'fluid-speech-pro' && m.installed);
  if (ultraModel && fluidModel) {
    const mlxAdapter = new HttpSidecarAdapter({
      id: 'mlx-sidecar',
      displayName: 'Parakeet MLX Sidecar',
      scriptPath: join(root, 'sidecars/mlx_stt_server.py'),
      timeoutMs: 60000
    });
    let mlxPid = null;
    try {
      const speech = await synthesizeSpeechWav('Привет мир, тестируем локальный паракит и виспер.', 'mlx-speech', 'Milena');
      const speechVal = validateWav(speech.wavBytes);
      const ultraGreedy = await mlxAdapter.transcribe({ ...speechVal, language: 'ru', hints: [], options: { decodeMode: 'greedy' } }, ultraModel);
      mlxPid = mlxAdapter.status().pid;
      const ultraBoost = await mlxAdapter.transcribe({ ...speechVal, language: 'ru', hints: ['Whisper', 'DeepSeek'], options: { decodeMode: 'beam-boost', boostWeight: 2.0 } }, ultraModel);
      const fluidClean = await mlxAdapter.transcribe({ ...speechVal, language: 'ru', hints: [], options: { cleanMode: true } }, fluidModel);
      assert.ok(ultraGreedy.loadSeconds > 0 && ultraGreedy.loadSeconds < 5);
      assert.ok(ultraBoost.loadSeconds > 0 && ultraBoost.meta.decodeMode === 'beam-boost');
      assert.ok(fluidClean.loadSeconds > 0 && fluidClean.meta.cleanMode === true);
      results.mlxSidecarE2e = {
        ultraGreedyLoadSeconds: ultraGreedy.loadSeconds,
        ultraGreedyInferSeconds: Math.round(ultraGreedy.inferenceSeconds * 1000) / 1000,
        ultraBoostLoadSeconds: ultraBoost.loadSeconds,
        ultraBoostInferSeconds: Math.round(ultraBoost.inferenceSeconds * 1000) / 1000,
        fluidCleanLoadSeconds: fluidClean.loadSeconds,
        fluidCleanInferSeconds: Math.round(fluidClean.inferenceSeconds * 1000) / 1000
      };
      console.log('  ✓ Real MLX sidecar offline E2E:', JSON.stringify(results.mlxSidecarE2e));
    } finally {
      await mlxAdapter.unload();
    }
    assert.equal(isPidAlive(mlxPid), false, 'MLX sidecar PID must be cleanly terminated after unload()');
  }

  // 3c. Parent-PID watchdog test: SIGKILL helper parent, reap helper, verify sidecar self-exits!
  const pidFile = join(workDir, 'sidecar.pid');
  const helperCode = `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const child = spawn(${JSON.stringify(gigaModel.resolved.pythonPath)}, [
      '-B', ${JSON.stringify(join(root, 'sidecars/gigaam_stt_server.py'))},
      '--host', '127.0.0.1', '--port', '0', '--parent-pid', String(process.pid)
    ], {
      env: { ...process.env, DSH_STT_TOKEN: 'watchdog-test-token' },
      detached: true,
      stdio: 'ignore'
    });
    child.unref();
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    setInterval(() => {}, 1000);
  `;
  const helper = spawn(process.execPath, ['-e', helperCode], { stdio: 'ignore' });
  let watchedPid = 0;
  for (let i = 0; i < 40; i++) {
    try {
      const txt = (await fs.readFile(pidFile, 'utf8')).trim();
      if (txt) { watchedPid = Number(txt); break; }
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(watchedPid > 0 && isPidAlive(watchedPid), 'Watchdog sidecar did not start');
  helper.kill('SIGKILL');
  await once(helper, 'exit'); // Reap helper so it doesn't stay zombie!
  const watchdogStart = performance.now();
  let exited = false;
  for (let i = 0; i < 50; i++) {
    if (!isPidAlive(watchedPid)) { exited = true; break; }
    await new Promise(r => setTimeout(r, 150));
  }
  if (!exited) { try { process.kill(watchedPid, 'SIGKILL'); } catch {} }
  assert.equal(exited, true, 'Sidecar watchdog must self-exit within 7.5s when parent is SIGKILLed');
  results.watchdogE2e = { watchedPid, selfExitedMs: Math.round(performance.now() - watchdogStart) };
  console.log('  ✓ Parent-PID watchdog E2E:', JSON.stringify(results.watchdogE2e));

  // ---------------------------------------------------------------------------
  // E2E 4: RuntimeManager real single-runtime switch (Whisper -> GigaAM -> Unload)
  // ---------------------------------------------------------------------------
  console.log('\n[E2E 4] RuntimeManager real single-runtime mutual exclusion (Whisper -> GigaAM -> unloadAll)...');
  const mgr = new RuntimeManager({ idleUnloadMs: 0 });
  let wPid2 = null, gPid2 = null;
  try {
    const st1 = await mgr.prepare(whisperModel.id);
    wPid2 = st1.pid;
    assert.equal(st1.state, 'warm');
    assert.ok(isPidAlive(wPid2));

    const st2 = await mgr.prepare(gigaModel.id);
    gPid2 = st2.pid;
    assert.equal(st2.state, 'warm');
    assert.ok(isPidAlive(gPid2));
    assert.equal(isPidAlive(wPid2), false, 'Switching to GigaAM MUST have terminated previous whisper-server PID');
  } finally {
    await mgr.dispose();
  }
  assert.equal(isPidAlive(gPid2), false, 'dispose() MUST terminate active GigaAM PID');
  console.log('  ✓ RuntimeManager real switch & zero-orphan dispose passed');

  // ---------------------------------------------------------------------------
  // E2E 5: Real HTTP Local Ollama + createVoiceService + UI & Bundled client.js Multi-Segment Streaming Polish
  // ---------------------------------------------------------------------------
  console.log('\n[E2E 5] Real HTTP local Ollama + createVoiceService + bundled client.js & multi-segment streaming polish...');
  // 5a. Verify actual compiled client.js bundle mounts cleanly and requests mode='composer'
  const bundledUi = await createUiFixture({ generated: true });
  try {
    await bundledUi.activity('session-a');
    assert.equal(bundledUi.requests[0].endpoint, 'localVoice/status');
    assert.equal(bundledUi.requests[0].payload.mode, 'composer');
  } finally {
    await bundledUi.dispose();
  }

  // 5b. Real loopback HTTP Ollama server + out-of-order segment polish + per-segment dictation-log sum + HTTP 500 fallback notice
  const projDir = join(workDir, 'proj-ollama');
  await fs.mkdir(projDir, { recursive: true });
  let failNextOllama = false;
  const ollamaServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:4b', size: 2500000000 }] }));
      return;
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (req.url === '/api/chat') {
      if (failNextOllama) {
        failNextOllama = false;
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'simulated ollama overload' }));
        return;
      }
      const userMsg = body.messages?.find(m => m.role === 'user')?.content ?? '';
      const raw = (userMsg.match(/<transcript>\n([\s\S]*?)\n<\/transcript>/)?.[1] ?? '').trim();
      const cleaned = raw.replace(/(?:^|\s)(?:типа|короче)\s+/giu, ' ').trim();
      const polished = cleaned ? cleaned[0].toUpperCase() + cleaned.slice(1) + (/[.!?]$/.test(cleaned) ? '' : '.') : '';
      await new Promise(r => setTimeout(r, 12));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: { content: polished } }));
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise(r => ollamaServer.listen(0, '127.0.0.1', r));
  const ollamaPort = ollamaServer.address().port;
  try {
    let savedLog = null;
    let savedSettings = {
      schemaVersion: 1, revision: 3, providerId: 'whisper-local', language: 'ru', hotkey: 'option',
      keepDictationLog: true, auditTokenBudget: 400000, model: {}, lastAuditAt: 0,
      sttModelId: 'whisper-turbo',
      postProcess: { mode: 'clean', backend: 'ollama', model: 'qwen3.5:4b', ggufPath: '', keepAlive: '15m', useChatContext: true }
    };
    const segTexts = [
      'типа ок',
      'короче вторая длинная фраза для проверки порядка',
      'типа третья финальная фраза',
      'типа проверка фолбека при ошибке олламы'
    ];
    let segIdx = 0;
    const svc5 = await createVoiceService({
      workspaceRegistry: { list: () => [{ id: 'p1', path: projDir, title: 'P1', updatedAt: '2026-12-10' }], resolveByPath: async () => ({ id: 'p1', path: projDir, title: 'P1' }) },
      sessions: { get: () => ({ id: 's1', cwd: projDir, deriveMessages: () => [{ role: 'user', content: 'Проверь код' }] }) },
      workingDirectory: { get: s => s.cwd },
      speechToText: { listProviders: () => [{ id: 'whisper-local', name: 'Local Voice', languages: ['auto', 'ru', 'en'] }] },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
      llm: { listProviders: () => [], listModels: async () => [] },
      sessionQuery: { filterEvents: async () => [], filterSessions: async () => [], readTitleSnapshots: async () => [] }
    }, {
      config: { cliPath: '/bin/true', serverPath: '/bin/true', modelPath: '/tmp/m.bin', timeoutMs: 10000, maxAudioSeconds: 120 },
      engine: {
        health: async () => ({ ready: true, modelId: 'whisper-turbo' }),
        quickHealth: async () => ({ ready: true, modelId: 'whisper-turbo' }),
        runtimeStatus: async () => ({ state: 'warm', modelId: 'whisper-turbo', pid: null }),
        catalog: async () => [{ id: 'whisper-turbo', name: 'Whisper Turbo', installed: true, runtimeReady: true }],
        transcribe: async () => ({ text: segTexts[segIdx++], audioSeconds: 2.5, inferenceSeconds: 0.2, loadSeconds: 0, modelId: 'whisper-turbo' }),
        dispose: async () => {}
      },
      llmRuntime: new LocalLlmRuntime({ ollamaUrl: `http://127.0.0.1:${ollamaPort}` }),
      loadState: async () => null, saveState: async () => {},
      loadSettings: async () => structuredClone(savedSettings), saveSettings: async s => { savedSettings = structuredClone(s); },
      loadLog: async () => savedLog ? structuredClone(savedLog) : null, saveLog: async l => { savedLog = structuredClone(l); },
      loadAudits: async () => null, saveAudits: async () => {}
    });
    const ui5 = await createUiFixture({
      onRpc: async call => svc5.dispatch(call.endpoint, JSON.parse(JSON.stringify(call.payload)), call.signal ?? new AbortController().signal, { kind: 'ui' })
    });
    try {
      const act5 = await ui5.activity('s1');
      await ui5.click(act5, 'record'); await act5.update();
      ui5.captures[0].segment(); await new Promise(r => setTimeout(r, 35));
      ui5.captures[0].segment(); await new Promise(r => setTimeout(r, 70));
      await ui5.click(act5, 'stop'); await act5.update();
      assert.equal(ui5.counts.inserts[0][0], 'Ок. Вторая длинная фраза для проверки порядка. Третья финальная фраза.');
      const dicts5 = await svc5.log.dictations();
      const segSum = savedLog.entries.slice(0, 3).reduce((s, e) => s + e.polishMs, 0);
      assert.equal(dicts5[0].polishMs, segSum);
      assert.equal(dicts5[0].polishApplied, true);

      failNextOllama = true;
      await ui5.click(act5, 'record'); await act5.update();
      await ui5.click(act5, 'stop'); await act5.update();
      assert.equal(ui5.counts.inserts[1][0], 'типа проверка фолбека при ошибке олламы');
      const alertNode = find(act5.tree, n => n.props?.role === 'alert');
      assert.ok(alertNode && visibleText(alertNode).includes('polishFallback'));
      results.streamingPolishE2e = {
        bundledClientComposerMode: true,
        orderedMultiSegmentText: ui5.counts.inserts[0][0],
        segmentPolishMsSum: segSum,
        fallbackNotice: visibleText(alertNode)
      };
      console.log('  ✓ Real HTTP Ollama + bundled client.js + streaming polish E2E:', JSON.stringify(results.streamingPolishE2e));
    } finally {
      await ui5.dispose();
      await svc5.dispose();
    }
  } finally {
    ollamaServer.close();
  }

  console.log('\n=== ALL REAL E2E TESTS & BENCHMARKS PASSED ===');
  console.log(JSON.stringify(results, null, 2));
} finally {
  await fs.rm(workDir, { recursive: true, force: true });
}
