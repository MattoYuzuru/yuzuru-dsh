import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import {
  validateWav, filterSttHallucination, parseWhisperVerboseOutput, WhisperEngine,
  WhisperServerAdapter, HttpSidecarAdapter, inspectModelEntry,
  DictationLog, validatePolishedOutput, normalizeWithEntries,
  rankTermsForPrompt, VocabularyStore, buildBenchmarkVocabulary
} from '../core/index.js';
import { SpeechSegmenter, encodeWave } from '../runtime/browser.js';
import { RuntimeManager } from '../runtime/runtime-manager.js';
import { LocalLlmRuntime } from '../runtime/llm-runtime.js';
import { createAnalyzer } from '../runtime/analyzer.js';
import { createVoiceService } from '../runtime/service.js';
import { createUiFixture, fakeReact, elements, find, visibleText, syntheticStatus, tick, deferred } from './helpers-ui.js';

function ambientNoise(seconds, db, rate = 16000, seedStart = 1234567) {
  const rms = Math.pow(10, db / 20);
  const out = new Float32Array(Math.round(seconds * rate));
  let seed = seedStart >>> 0;
  for (let i = 0; i < out.length; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const u = (seed / 0xffffffff) * 2 - 1;
    out[i] = u * rms * Math.sqrt(3);
  }
  return out;
}

function sineSpeech(seconds, db = -18, rate = 16000) {
  const rms = Math.pow(10, db / 20);
  const amp = rms * Math.sqrt(2);
  const out = new Float32Array(Math.round(seconds * rate));
  for (let i = 0; i < out.length; i++) {
    // Amplitude-modulated tone simulating speech envelope
    const env = 0.65 + 0.35 * Math.sin(i / 600);
    out[i] = amp * env * Math.sin(i / 8);
  }
  return out;
}

test('streaming polish preserves strict segment order when seg 0 is short or fails background polish, handles multi-segment runs without duplication, and surfaces fallback notice', async t => {
  // Case A: seg 0 (<12 chars, skipped in bg) + seg 1 (polished in bg) + seg 2 (Stop tail)
  let segCalls = 0;
  const polishCalls = [];
  const f = await createUiFixture({
    onRpc: async call => {
      if (call.endpoint === 'localVoice/status') {
        return { ...syntheticStatus(), settings: { ...syntheticStatus().settings, revision: 1, postProcess: { mode: 'clean', backend: 'ollama', model: 'qwen3.5:4b', keepAlive: '5m', useChatContext: true } } };
      }
      if (call.endpoint === 'localVoice/transcribe') {
        segCalls++;
        const texts = ['Ок, да.', 'Ну вот типа второй длинный сегмент.', 'А это третий сегмент.'];
        return { text: texts[segCalls - 1], rawText: texts[segCalls - 1], replacements: [], project: { id: 'project-a' }, dictionaryRevision: 1 };
      }
      if (call.endpoint === 'localVoice/polish') {
        polishCalls.push(call.payload);
        return { text: call.payload.text.replace(/Ну вот типа /g, ''), applied: true, fallbackReason: null, latencyMs: 80 };
      }
    }
  });
  t.after(() => f.dispose());
  const act = await f.activity();
  await f.click(act, 'record'); await act.update();
  f.captures[0].segment(); // seg 0: "Ок, да." (<12 chars -> NOT bg-polished!)
  for (let i = 0; i < 6; i++) await tick();
  assert.equal(polishCalls.length, 0);
  f.captures[0].segment(); // seg 1: bg-polished!
  for (let i = 0; i < 6; i++) await tick();
  assert.equal(polishCalls.length, 1);
  assert.equal(polishCalls[0].segment, 1);
  await f.click(act, 'stop'); await act.update(); // seg 2: Stop tail
  // Must stay strictly in order 0 -> 1 -> 2, NEVER 1 -> 0 -> 2!
  assert.equal(f.counts.inserts.at(-1)[0], 'Ок, да. второй длинный сегмент. А это третий сегмент.');
  assert.equal(polishCalls[1].segment, 0);
  assert.equal(polishCalls[2].segment, 2);

  // Case B: bg polish returns fallbackReason (Ollama offline) AND Stop-tail also fails -> non-blocking notice + raw normalized text in order
  let segB = 0;
  const g = await createUiFixture({
    onRpc: async call => {
      if (call.endpoint === 'localVoice/status') {
        return { ...syntheticStatus(), settings: { ...syntheticStatus().settings, revision: 1, postProcess: { mode: 'clean', backend: 'ollama', model: 'qwen3.5:4b', keepAlive: '5m', useChatContext: true } } };
      }
      if (call.endpoint === 'localVoice/transcribe') {
        segB++;
        const texts = ['Первый длинный сегмент для проверки.', 'Второй сегмент на стопе.'];
        return { text: texts[segB - 1], rawText: texts[segB - 1], replacements: [], project: { id: 'project-a' }, dictionaryRevision: 1 };
      }
      if (call.endpoint === 'localVoice/polish') {
        return { text: call.payload.text, rawText: call.payload.text, applied: false, fallbackReason: 'fetch failed', latencyMs: 12 };
      }
    }
  });
  t.after(() => g.dispose());
  const actB = await g.activity();
  await g.click(actB, 'record'); await actB.update();
  g.captures[0].segment();
  for (let i = 0; i < 6; i++) await tick();
  await g.click(actB, 'stop'); await actB.update();
  assert.equal(g.counts.inserts.at(-1)[0], 'Первый длинный сегмент для проверки. Второй сегмент на стопе.');
  assert.equal(g.api.dictation.getSnapshot().notices['session-a']?.key, 'polishFallback');
  assert.equal(g.api.dictation.getSnapshot().notices['session-a']?.detail, 'fetch failed');

  // Case C: multi-segment contiguous unpolished run (e.g. seg 0 & seg 1 both unpolished after bg failure -> merged run) never duplicates absorbed seg 1
  let segC = 0;
  let polishAttemptsC = 0;
  const h = await createUiFixture({
    onRpc: async call => {
      if (call.endpoint === 'localVoice/status') {
        return { ...syntheticStatus(), settings: { ...syntheticStatus().settings, revision: 1, postProcess: { mode: 'clean', backend: 'ollama', model: 'qwen3.5:4b', keepAlive: '5m', useChatContext: true } } };
      }
      if (call.endpoint === 'localVoice/transcribe') {
        segC++;
        const texts = ['Сегмент ноль длинный.', '', 'Сегмент два на стопе.']; // seg 1 empty (filtered hallucination!)
        return { text: texts[segC - 1], rawText: texts[segC - 1], replacements: [], project: { id: 'project-a' }, dictionaryRevision: 1 };
      }
      if (call.endpoint === 'localVoice/polish') {
        polishAttemptsC++;
        if (polishAttemptsC === 1) return { text: call.payload.text, applied: false, fallbackReason: 'transient timeout', latencyMs: 50 };
        return { text: 'Объединённый чистый результат.', applied: true, fallbackReason: null, latencyMs: 90 };
      }
    }
  });
  t.after(() => h.dispose());
  const actC = await h.activity();
  await h.click(actC, 'record'); await actC.update();
  h.captures[0].segment(); // seg 0 (bg polish transient fail)
  for (let i = 0; i < 6; i++) await tick();
  h.captures[0].segment(); // seg 1 (empty filtered hallucination)
  for (let i = 0; i < 6; i++) await tick();
  await h.click(actC, 'stop'); await actC.update(); // seg 2 -> merged run [0, 2] recovers cleanly!
  assert.equal(h.counts.inserts.at(-1)[0], 'Объединённый чистый результат.');
  assert.equal(h.api.dictation.getSnapshot().notices['session-a'], undefined, 'Transient bg fallback must clear when finish recovers all segments');
});

test('DictationLog stamps per-segment polish telemetry, sums polishMs across segments, separates loadSeconds, and survives multiline structured previews on reload', async () => {
  let saved = null;
  let clock = Date.UTC(2026, 11, 10, 12, 0, 0);
  const mkLog = () => new DictationLog({ load: async () => saved, save: async v => { saved = structuredClone(v); }, now: () => clock });
  const log = mkLog();
  await log.append({ dictationId: 'd-multi', segment: 0, sessionId: 's1', projectId: 'p1', seconds: 20, modelId: 'gigaam-v4', inferSeconds: 0.4, loadSeconds: 0.6, raw: 'первый', text: 'первый', hits: [] });
  await log.append({ dictationId: 'd-multi', segment: 1, sessionId: 's1', projectId: 'p1', seconds: 5, modelId: 'gigaam-v4', inferSeconds: 0.1, raw: 'второй', text: 'второй', hits: [] });
  await log.recordPolish({
    dictationId: 'd-multi', segment: 0, polishMs: 1200, polishMode: 'structured', polishModel: 'qwen3.5:4b',
    polishAttempted: true, polishApplied: true, polishChanged: true, polishFallbackReason: null,
    polishedPreview: 'Первый абзац.\n\n- Пункт 1\n- Пункт 2'
  });
  await log.recordPolish({
    dictationId: 'd-multi', segment: 1, polishMs: 450, polishMode: 'structured', polishModel: 'qwen3.5:4b',
    polishAttempted: true, polishApplied: false, polishChanged: false,
    polishFallbackReason: 'Line1\nLine2\terror'
  });

  // Reload from persisted JSON to verify validEntry() never drops multiline sanitized metadata!
  const reloaded = mkLog();
  const list = await reloaded.list();
  assert.equal(list.length, 2, 'Both segments must survive reload');
  assert.equal(list[0].polishMs, 1200);
  assert.equal(list[0].polishedPreview, 'Первый абзац. - Пункт 1 - Пункт 2');
  assert.equal(list[1].polishMs, 450);
  assert.equal(list[1].polishFallbackReason, 'Line1 Line2 error');

  const dicts = await reloaded.dictations();
  assert.equal(dicts.length, 1);
  assert.equal(dicts[0].polishMs, 1650, 'dictations() must SUM polishMs across segments');
  assert.equal(dicts[0].loadSeconds, 0.6);
  assert.equal(dicts[0].inferSeconds, 0.5);
  assert.equal(dicts[0].polishAttempted, true);
  assert.equal(dicts[0].polishApplied, true);
  assert.equal(dicts[0].polishChanged, true);
  const an = await reloaded.analytics({ days: 30 });
  assert.equal(an.totals.avgRtfx, 50, 'avgRtfx must use pure inferSeconds (25s / 0.5s = 50x), never distorted by loadSeconds');
  assert.equal(an.recent[0].loadMs, 600);
});

test('SpeechSegmenter rejects ambient noise, handles macOS warmup digital zeros, adapts after immediate speech in noisy room, and trims dead silence', () => {
  // 1. Pure ambient room noise across -55..-39 dBFS must NEVER trigger speech
  for (const db of [-55, -50, -48, -45, -42, -39]) {
    const seg = new SpeechSegmenter({ sampleRate: 16000, minSeconds: 14, maxSeconds: 28 });
    seg.push(ambientNoise(2.0, db));
    const res = seg.flush();
    assert.equal(res.speech, false, `Pure ambient noise at ${db} dBFS must not be classified as speech`);
  }

  // 2. macOS AudioWorklet warmup digital zeros (0.25s) followed by steady -39 dBFS fan noise -> still NOT speech!
  const warmupSeg = new SpeechSegmenter({ sampleRate: 16000, minSeconds: 14, maxSeconds: 28 });
  warmupSeg.push(new Float32Array(16000 * 0.25)); // exact 0.0 digital zeros
  warmupSeg.push(ambientNoise(2.0, -39));
  assert.equal(warmupSeg.flush().speech, false, 'Warmup zeros must not defeat fan-noise calibration');

  // 3. Immediate loud speech on frame 0 in a noisy -38 dBFS room -> speech detected AND pause in -38 dBFS room triggers cut!
  const noisyRoomSeg = new SpeechSegmenter({ sampleRate: 16000, minSeconds: 2, maxSeconds: 8 });
  noisyRoomSeg.push(sineSpeech(2.4, -18));
  const cut = noisyRoomSeg.push(ambientNoise(1.4, -38));
  assert.equal(cut.length, 1, 'Stationary room noise tracker must recover after immediate speech and cut at pause');
  assert.equal(cut[0].speech, true);

  // 4. Leading & trailing silence trimming removes excess dead room noise while preserving 160ms padding
  const trimSeg = new SpeechSegmenter({ sampleRate: 16000, minSeconds: 10, maxSeconds: 20 });
  trimSeg.push(ambientNoise(3.0, -48));
  trimSeg.push(sineSpeech(1.0, -18));
  trimSeg.push(ambientNoise(3.0, -48));
  const flushed = trimSeg.flush();
  assert.equal(flushed.speech, true);
  assert.ok(flushed.samples.length < 2.2 * 16000, `Expected silence trimmed (<2.2s), got ${flushed.samples.length / 16000}s`);
  assert.ok(flushed.samples.length >= 1.0 * 16000, 'Speech itself must never be clipped');
});

test('filterSttHallucination catches Whisper subtitle/YouTube phantoms and loops while preserving genuine dictation', () => {
  assert.equal(filterSttHallucination('Субтитры создавал DimaTorzok', { audioSeconds: 1.4, rmsDb: -40 }).text, '');
  assert.equal(filterSttHallucination('Редактор субтитров А.Синецкая', { audioSeconds: 2.0 }).text, '');
  assert.equal(filterSttHallucination('Продолжение следует...', { audioSeconds: 1.2, rmsDb: -46 }).text, '');
  assert.equal(filterSttHallucination('[Музыка]', { audioSeconds: 2.0 }).text, '');
  assert.equal(filterSttHallucination('спасибо спасибо спасибо спасибо спасибо спасибо', { audioSeconds: 3.0 }).text, '');
  assert.equal(filterSttHallucination('Ок хорошо', { audioSeconds: 1.0, rmsDb: -56, peakDb: -48 }).reason, 'silent-audio');

  // Trailing credit stripped ONLY after sentence boundary
  const trailing = filterSttHallucination('Проверь файл index.js. Субтитры создавал DimaTorzok.', { audioSeconds: 5.0, rmsDb: -20 });
  assert.equal(trailing.text, 'Проверь файл index.js.');
  assert.equal(trailing.reason, 'trailing-subtitle-credit');

  // Zero false positives on legitimate dictation!
  const genuine1 = filterSttHallucination('Убери фразу Продолжение следует из шаблона', { audioSeconds: 3.0, rmsDb: -22 });
  assert.equal(genuine1.filtered, false);
  assert.equal(genuine1.text, 'Убери фразу Продолжение следует из шаблона');
  const genuine2 = filterSttHallucination('Да, да', { audioSeconds: 0.8, rmsDb: -20 });
  assert.equal(genuine2.filtered, false);
  const genuine3 = filterSttHallucination('Тест, тест', { audioSeconds: 1.0, rmsDb: -20 });
  assert.equal(genuine3.filtered, false);
});

test('validateWav computes finite dB metrics, parseWhisperVerboseOutput filters high no_speech_prob segments authoritatively, and WhisperEngine respects carryInitialPrompt=false', async () => {
  const silentWav = encodeWave(new Float32Array(1600));
  const vSilent = validateWav(silentWav);
  assert.equal(vSilent.rmsDb, -120);
  assert.equal(vSilent.peakDb, -120);
  const vLoud = validateWav(encodeWave(sineSpeech(0.2, -18)));
  assert.ok(vLoud.rmsDb > -25 && vLoud.rmsDb < -12);

  // Authoritative segments[] filtering: all filtered -> returns empty text (must NOT fall back to value.text!)
  const filteredAll = parseWhisperVerboseOutput(JSON.stringify({
    text: 'Продолжение следует...',
    segments: [{ text: 'Продолжение следует...', no_speech_prob: 0.91, avg_logprob: -0.9 }]
  }));
  assert.equal(filteredAll.text, '');
  assert.equal(filteredAll.filteredSegments, 1);

  const partial = parseWhisperVerboseOutput(JSON.stringify({
    text: 'Привет мир. Субтитры...',
    segments: [
      { text: 'Привет мир.', no_speech_prob: 0.05, avg_logprob: -0.2 },
      { text: ' Субтитры...', no_speech_prob: 0.72, avg_logprob: -1.1 }
    ]
  }));
  assert.equal(partial.text, 'Привет мир.');
  assert.equal(partial.filteredSegments, 1);

  // WhisperEngine respects carryInitialPrompt: false and optional threshold flags
  let seenArgs = null;
  const eng = new WhisperEngine({
    cliPath: '/fixture/whisper-cli', modelPath: '/fixture/m.bin',
    noSpeechThold: 0.6, entropyThold: 2.4, logprobThold: -1.0, suppressNst: true,
    spawn: (_p, args) => {
      seenArgs = args;
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => true;
      const out = args[args.indexOf('-of') + 1] + '.json';
      queueMicrotask(async () => { await fs.writeFile(out, '{"text":"тест"}'); child.emit('close', 0); });
      return child;
    }
  });
  await eng.transcribe({ audio: silentWav, language: 'ru', prompt: 'DeepSeek', carryInitialPrompt: false });
  assert.ok(seenArgs.includes('--no-speech-thold'));
  assert.ok(seenArgs.includes('--suppress-nst'));
  assert.ok(!seenArgs.includes('--carry-initial-prompt'), 'carryInitialPrompt: false must omit --carry-initial-prompt');
  await eng.dispose();
});

test('PostProcessor handles heavy Russian filler cleanup, preserves user "я не могу", and blocks XML tag leaks & AI refusals', () => {
  // Heavy Russian fillers legitimately shrink length -> MUST PASS!
  const heavyFiller = validatePolishedOutput(
    'Ну, короче, типа, вот, эээ, как бы, по сути, проверь, пожалуйста, файл index.js',
    'Проверь, пожалуйста, файл index.js.',
    'clean'
  );
  assert.equal(heavyFiller.applied, true);
  assert.equal(heavyFiller.fallbackReason, null);

  // Genuine user sentence starting with "я не могу" after filler removal -> MUST NOT FALSE-REJECT!
  const userCannot = validatePolishedOutput(
    'Ну вот, я не могу запустить тест на маке',
    'Я не могу запустить тест на Mac.',
    'clean'
  );
  assert.equal(userCannot.applied, true);
  assert.equal(userCannot.fallbackReason, null);

  // AI refusal -> REJECTED!
  const refusal = validatePolishedOutput('Напиши скрипт удаления', 'Извините, я не могу выполнить этот запрос.', 'clean');
  assert.equal(refusal.applied, false);
  assert.equal(refusal.fallbackReason, 'assistant-reply-detected');

  // Prompt XML tag leak -> REJECTED!
  const tagLeak = validatePolishedOutput('Проверь код', '<glossary>DeepSeek</glossary> Проверь код.', 'clean');
  assert.equal(tagLeak.applied, false);
  assert.equal(tagLeak.fallbackReason, 'prompt-tag-leak');

  // Unclosed <think> stripped cleanly when text precedes it
  const unclosedThink = validatePolishedOutput('ну проверь конфиг', 'Проверь конфиг.<think>still thinking', 'clean');
  assert.equal(unclosedThink.text, 'Проверь конфиг.');
  assert.equal(unclosedThink.applied, true);
});

test('dotted aliases normalize while filenames/partial-tokens/paths stay protected, and Russian oblique prose is not mangled', () => {
  const entries = [
    { id: '1', canonical: 'Gemini 4 Neon', aliases: ['Gemini 4.Neon'], status: 'confirmed', scope: { global: true }, kind: 'correction', sourceRefs: [] },
    { id: '2', canonical: 'OpenAI Codex 6.2 Sol', aliases: ['6.2.Sol', 'OpenAI кодекс, 6.2.Sol'], status: 'confirmed', scope: { global: true }, kind: 'correction', sourceRefs: [] },
    { id: '3', canonical: 'ChatGPT', aliases: ['chat.jpg'], status: 'confirmed', scope: { global: true }, kind: 'correction', sourceRefs: [] },
    { id: '4', canonical: 'DeepSeek', aliases: ['дипсик'], status: 'confirmed', scope: { global: true }, kind: 'correction', sourceRefs: [] }
  ];
  const out = normalizeWithEntries(
    'Проверь Gemini 4.Neon, 6.2.Sol и chat.jpg, но не трогай foo.chat.jpg, дипсик.js, `Gemini 4.Neon`, /tmp/6.2.Sol и https://chat.jpg',
    entries,
    {}
  );
  assert.equal(
    out.text,
    'Проверь Gemini 4 Neon, OpenAI Codex 6.2 Sol и ChatGPT, но не трогай foo.chat.jpg, дипсик.js, `Gemini 4.Neon`, /tmp/6.2.Sol и https://chat.jpg'
  );
  assert.equal(out.replacements.length, 3);

  // Russian inflected prose + "раст" must NOT be mangled by preset packs
  const vocab = buildBenchmarkVocabulary(415);
  const prose = 'Я нашёл это в гугле, спросил у дипсика и яндекса, открыл в сбере и почитал про рост и раст на реакте и в телеграме.';
  const res = normalizeWithEntries(prose, vocab, {});
  assert.equal(res.replacements.length, 0, `Unexpected Russian prose replacements: ${JSON.stringify(res.replacements)}`);
});

test('rankTermsForPrompt eliminates A-D alphabetical starvation on Segment 0', () => {
  const vocab = buildBenchmarkVocabulary(415);
  const ranked = rankTermsForPrompt(vocab, { recentText: '', maxTerms: 48 });
  const startsAfterD = ranked.filter(term => term[0].toUpperCase() > 'D');
  assert.ok(startsAfterD.length >= 25, `Expected balanced A-Z distribution (>25 E-Z terms), got ${startsAfterD.length}: ${ranked.slice(0, 15).join(', ')}`);
});

test('VocabularyStore compacts journal & sourceRefs without breaking undo, cross-scope isolation, or revision', async () => {
  let persisted = null;
  const store = new VocabularyStore({
    load: async () => persisted,
    save: async state => { persisted = structuredClone(state); },
    now: () => '2026-12-10T00:00:00.000Z'
  });
  // Add entry with duplicate quote/why and 12 session refs -> compacted automatically
  const added = await store.apply({
    expectedRevision: 0, requestId: 'r1',
    items: [{
      scope: { projectId: 'p1' }, canonical: 'Cordis', aliases: ['кордис'], kind: 'correction', status: 'confirmed',
      sourceRefs: [
        'audit:a1', 'quote:old quote', 'quote:new quote', 'why:old why', 'why:new why',
        ...Array.from({ length: 12 }, (_, i) => `session:s${i}`)
      ]
    }]
  });
  const refs = added.state.entries[0].sourceRefs;
  assert.equal(refs.filter(r => r.startsWith('quote:')).length, 1);
  assert.ok(refs.includes('quote:new quote'));
  assert.equal(refs.filter(r => r.startsWith('why:')).length, 1);
  assert.ok(refs.includes('why:new why'));
  assert.equal(refs.filter(r => r.startsWith('session:')).length, 8);

  // Move across scope (p1 -> global) records BOTH scopes in compact journal change
  const moved = await store.move({ expectedRevision: 1, requestId: 'r2', ids: [added.state.entries[0].id], scope: { global: true } });
  const moveChange = moved.state.journal.at(-1).changes[0];
  assert.equal(moveChange.after, null, 'Compact journal omits duplicate full after entry');
  assert.match(moveChange.afterHash, /^[a-f0-9]{64}$/);
  assert.equal(moveChange.scopes.length, 2, 'Cross-scope move preserves both before and after scopes');

  // Undo works identically with compact afterHash!
  const undone = await store.undo({ expectedRevision: 2, requestId: 'r3', journalId: moved.journalId });
  assert.deepEqual(undone.state.entries[0].scope, { projectId: 'p1' });

  // compact() shrinks bloated legacy journal without bumping revision
  const revBefore = undone.state.revision;
  const comp = await store.compact();
  assert.equal(comp.revision, revBefore);
});

test('createAnalyzer uses direct DSH 0.3.0-rc.1 ctx.llm.prepareCall().stream() with zero durable sessions and enforces callConfigEquals & tool/size guards', async () => {
  let agentCreateCalls = 0;
  let capturedOptions = null;
  let capturedPrepareInput = null;
  const makeCtx = (chunks, { efforts = [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } = {}) => ({
    agents: { async create() { agentCreateCalls++; throw new Error('Must not create durable agent session!'); } },
    llm: {
      async prepareCall(input, _signal, configure) {
        capturedPrepareInput = structuredClone(input);
        const info = { maxOutputTokens: 65536, ...(efforts.length ? { reasoning: { efforts, defaultEffort: 'high' } } : {}) };
        const configured = configure ? configure({}, info) : {};
        const resolvedConfig = Object.freeze({ ...input, ...configured });
        let dispatched = false;
        return {
          config: resolvedConfig,
          async *stream(options) {
            if (dispatched) throw new Error('INVALID_PREPARED_CALL: dispatched twice');
            // Exact DSH callConfigEquals check!
            assert.equal(options.provider, resolvedConfig.provider);
            assert.equal(options.model, resolvedConfig.model);
            assert.equal(options.maxTokens, resolvedConfig.maxTokens);
            assert.equal(options.reasoningEffort, resolvedConfig.reasoningEffort);
            assert.equal(options.tools, undefined);
            dispatched = true;
            capturedOptions = options;
            for (const c of chunks) yield c;
          }
        };
      }
    }
  });

  // 1. Happy path with reasoning + text blocks
  const ctx1 = makeCtx([
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'hidden thinking' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'hidden thinking' } },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: '{"findings":[],' },
    { type: 'text-delta', index: 1, text: '"terms":[],"context":"Test"}' },
    { type: 'block-end', index: 1, block: { type: 'text', text: '{"findings":[],"terms":[],"context":"Test"}' } },
    { type: 'usage', usage: { inputTokens: 120, outputTokens: 25, reasoningTokens: 10 } },
    { type: 'finish', reason: { kind: 'stop' } }
  ]);
  const invoke1 = createAnalyzer(ctx1, { provider: 'deepseek', model: 'deepseek-r1', reasoningEffort: 'high', totalTokens: 50000 });
  const res1 = await invoke1({ messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'DATA:{}' }], maxOutputTokens: 6000, responseSchema: {} });
  assert.equal(agentCreateCalls, 0);
  assert.equal(capturedPrepareInput.maxTokens, undefined);
  assert.equal(capturedPrepareInput.reasoningEffort, undefined);
  assert.equal(capturedOptions.maxTokens, 32768);
  assert.equal(capturedOptions.reasoningEffort, 'high');
  assert.equal(res1.auditSessionId, null);
  assert.equal(res1.text, '{"findings":[],"terms":[],"context":"Test"}');
  assert.equal(res1.usage.inputTokens, 120);

  // 2. Non-reasoning model omits reasoningEffort cleanly (never triggers UNSUPPORTED_REASONING_EFFORT)
  const ctx2 = makeCtx([
    { type: 'text-delta', index: 0, text: '{"findings":[],"terms":[],"context":""}' },
    { type: 'finish', reason: { kind: 'stop' } }
  ], { efforts: [] });
  await createAnalyzer(ctx2, { provider: 'openai', model: 'plain-model', reasoningEffort: 'max', totalTokens: 50000 })({
    messages: [{ role: 'user', content: 'DATA:{}' }], maxOutputTokens: 6000, responseSchema: {}
  });
  assert.equal(capturedOptions.reasoningEffort, undefined);
  assert.equal(capturedOptions.maxTokens, 6000);

  // 3. Rejects tool-call-delta and max-tokens cleanly
  const ctxTool = makeCtx([{ type: 'tool-call-delta', index: 0, id: 'c1', name: 'bash', argumentsDelta: '{}' }]);
  await assert.rejects(createAnalyzer(ctxTool, { provider: 'p', model: 'm', totalTokens: 50000 })({ messages: [{ role: 'user', content: 'x' }], maxOutputTokens: 1000 }), /unsupported blocks or tool calls/);
  const ctxMax = makeCtx([{ type: 'reasoning-delta', index: 0, text: '...' }, { type: 'finish', reason: { kind: 'max-tokens' } }]);
  await assert.rejects(createAnalyzer(ctxMax, { provider: 'p', model: 'm', totalTokens: 50000 })({ messages: [{ role: 'user', content: 'x' }], maxOutputTokens: 1000 }), /output\/reasoning token limit/);
});

test('inspectModelEntry follows HF symlinks (including .ckpt), rejects empty dirs, and HttpSidecarAdapter unloads on /load failure & separates loadSeconds', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-voice-hf-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const py = join(dir, 'python');
  await fs.writeFile(py, '#!/bin/sh\n', { mode: 0o755 });

  // Empty cache dir -> installed: false
  const emptyCache = join(dir, 'empty-cache');
  await fs.mkdir(emptyCache);
  const resEmpty = await inspectModelEntry({
    id: 'test-hf', artifact: { kind: 'gigaam-hf', hfRepo: 'a/b', revision: 'rnnt', pythonPaths: [py], cacheDirs: [emptyCache] }
  });
  assert.equal(resEmpty.installed, false);
  assert.equal(resEmpty.resolved.snapshotDir, null);

  // Real HF symlink structure with .ckpt weight -> installed: true
  const validCache = join(dir, 'valid-cache');
  const hash = '9fe3ebf50c9e0cce5eed60d546938632238b6a96';
  await fs.mkdir(join(validCache, 'blobs'), { recursive: true });
  await fs.mkdir(join(validCache, 'refs'), { recursive: true });
  await fs.mkdir(join(validCache, 'snapshots', hash), { recursive: true });
  await fs.writeFile(join(validCache, 'blobs', 'cfg'), '{}');
  await fs.writeFile(join(validCache, 'blobs', 'weights'), 'binary-weights');
  await fs.symlink('../../blobs/cfg', join(validCache, 'snapshots', hash, 'config.json'));
  await fs.symlink('../../blobs/weights', join(validCache, 'snapshots', hash, 'model.ckpt'));
  await fs.writeFile(join(validCache, 'refs', 'rnnt'), `${hash}\n`);

  const resValid = await inspectModelEntry({
    id: 'test-hf', artifact: { kind: 'gigaam-hf', hfRepo: 'a/b', revision: 'rnnt', pythonPaths: [py], cacheDirs: [validCache] }
  });
  assert.equal(resValid.installed, true);
  assert.equal(resValid.resolved.snapshotDir, join(validCache, 'snapshots', hash));
  assert.equal(resValid.resolved.commitHash, hash);

  // HttpSidecarAdapter health matches fail-fast prepare & unloads spawned child on /load failure
  let killed = 0;
  const adapter = new HttpSidecarAdapter({
    id: 'test-sidecar', displayName: 'Test', scriptPath: py,
    spawn: () => {
      const child = new EventEmitter();
      child.pid = 42424;
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => { killed++; queueMicrotask(() => child.emit('close', 0)); return true; };
      return child;
    },
    fetchImpl: async url => {
      if (String(url).endsWith('/health')) return new Response(JSON.stringify({ ok: true }));
      if (String(url).endsWith('/load')) return new Response(JSON.stringify({ ok: false, error: 'OOM' }), { status: 500 });
      return new Response(JSON.stringify({ ok: true }));
    }
  });
  assert.equal((await adapter.health(resEmpty)).ready, false, 'Uncached HF model must not report ready');
  assert.equal((await adapter.health(resValid)).ready, true);
  await assert.rejects(adapter.prepare(resValid), /OOM/);
  assert.equal(killed, 1, 'Failed /load must immediately unload spawned sidecar process');
  assert.equal(adapter.proc, null);
  assert.equal(adapter.state, 'error');
});

test('composerStatus fast path, live chat context without disk query, ggufPath validation, and RuntimeManager switchLock/quickHealth', async () => {
  let filterEventsCalls = 0;
  let unloadCalls = 0;
  const ctx = {
    workspaceRegistry: {
      list: () => [{ id: 'w1', path: '/p/a', title: 'Alpha', updatedAt: '2026-12-10' }],
      resolveByPath: async () => ({ id: 'w1', path: '/p/a', title: 'Alpha' })
    },
    sessions: {
      get: id => id === 's1' ? {
        id: 's1', cwd: '/p/a',
        deriveMessages: () => [
          { role: 'user', content: [{ type: 'text', text: 'Обсуждаем Kubernetes и Figma' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'Хорошо, проверяю Kubernetes.' }] }
        ]
      } : null
    },
    workingDirectory: { get: s => s.cwd },
    speechToText: { listProviders: () => [{ id: 'whisper-local', name: 'Local', languages: ['ru', 'en', 'auto'] }] },
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    llm: { listProviders: () => [], listModels: async () => [] },
    sessionQuery: {
      filterEvents: async () => { filterEventsCalls++; return []; },
      filterSessions: async () => [],
      readTitleSnapshots: async () => []
    }
  };
  let seenHints = null;
  const service = await createVoiceService(ctx, {
    config: { maxAudioSeconds: 120 },
    resolvePath: async p => p,
    loadState: async () => null, saveState: async () => {},
    loadSettings: async () => null, saveSettings: async () => {},
    engine: {
      health: async () => ({ ready: true }),
      quickHealth: async () => ({ ready: true, modelId: 'whisper-turbo' }),
      unloadAll: async () => { unloadCalls++; },
      transcribe: async req => { seenHints = req.hints; return { text: 'Субтитры создавал DimaTorzok', audioSeconds: 1.2, rmsDb: -45, peakDb: -38 }; },
      dispose: async () => {}
    },
    llmRuntime: {
      status: async () => ({ ollama: { available: false, models: [], running: [] }, llamaServer: { available: false } }),
      polish: async req => ({ text: req.text, rawText: req.text, applied: false, fallbackReason: null, latencyMs: 5 }),
      dispose: async () => {}
    }
  });
  const sig = () => new AbortController().signal;

  // composerStatus includes settings.revision and runs ultra-fast without heavy fields
  const cs = await service.dispatch('localVoice/status', { sessionId: 's1', mode: 'composer' }, sig());
  assert.equal(cs.mode, 'composer');
  assert.equal(cs.settings.revision, 0);
  assert.equal(cs.settings.postProcess.mode, 'off');
  assert.equal(cs.catalog, undefined);

  // Hallucination filtered before logging; live chat context read without calling sessionQuery.filterEvents!
  const audioBase64 = Buffer.from(encodeWave(new Float32Array(1600))).toString('base64');
  const tr = await service.dispatch('localVoice/transcribe', { sessionId: 's1', expectedProjectId: cs.currentProject.id, audioBase64 }, sig());
  assert.equal(tr.text, '');
  assert.equal(tr.filteredHallucination, 'subtitle-credit');
  assert.equal(filterEventsCalls, 0, 'transcribe() must NEVER hit disk sessionQuery.filterEvents');
  assert.equal(await service.log.size(), 0, 'Filtered hallucinations must NEVER be logged to DictationLog');

  // ggufPath validation in both settings and polish
  await assert.rejects(service.dispatch('localVoice/settings', { expectedRevision: 0, postProcess: { ggufPath: 'relative/model.gguf' } }, sig()), /absolute path/);
  await assert.rejects(service.dispatch('localVoice/settings', { expectedRevision: 0, postProcess: { ggufPath: '/tmp/not-a-model.txt' } }, sig()), /\.gguf/);
  await assert.rejects(service.dispatch('localVoice/polish', { text: 'hello', ggufPath: '/tmp/bad.bin' }, sig()), /\.gguf/);

  // Model switch awaits unloadAll() before returning
  await service.dispatch('localVoice/settings', { expectedRevision: 0, sttModelId: 'whisper-turbo-q5' }, sig());
  assert.equal(unloadCalls, 1);
  await service.dispose();

  // RuntimeManager switchLock serializes concurrent transcribe + unloadAll
  const events = [];
  const gate = deferred();
  const mgr = new RuntimeManager({
    catalog: [{ id: 'whisper-turbo', name: 'W', family: 'whisper', adapter: 'w', installed: true }],
    discover: async list => list,
    adapters: new Map([['w', {
      id: 'w',
      status: () => ({ adapterId: 'w', state: 'warm', modelId: 'whisper-turbo', pid: null, lastError: null }),
      async health() { return { ready: true }; },
      async prepare() {},
      async transcribe(job) { events.push('transcribe-start'); await gate.promise; events.push('transcribe-end'); return { text: 'ok', audioSeconds: job.audioSeconds, inferenceSeconds: 0.1 }; },
      async unload() { events.push('unload'); }
    }]]),
    idleUnloadMs: 0
  });
  const trP = mgr.transcribe({ audio: encodeWave(new Float32Array(1600)), language: 'ru' });
  await tick();
  const unlP = mgr.unloadAll();
  gate.resolve();
  await Promise.all([trP, unlP]);
  assert.deepEqual(events, ['transcribe-start', 'transcribe-end', 'unload']);
  await mgr.dispose();
});

test('UI: single <style> in document.head with hot-reload cleanup, Escape skips polish & fixes armed closure, hotkey skips polish, Sandbox omits @all, stale status never clobbers Settings', async t => {
  // 1. Single <style> injection into real-like window.document.head
  const headChildren = [];
  const doc = {
    head: {
      appendChild(el) { headChildren.push(el); return el; }
    },
    createElement(tag) {
      const attrs = {};
      const el = {
        tagName: tag.toUpperCase(), textContent: '', attrs,
        setAttribute(k, v) { attrs[k] = v; },
        remove() { const idx = headChildren.indexOf(el); if (idx !== -1) headChildren.splice(idx, 1); }
      };
      return el;
    }
  };
  const win = { document: doc, addEventListener() {}, removeEventListener() {} };
  const { React, mount } = fakeReact();
  const slots = [], effects = [];
  const sandbox = vm.createContext({ window: win, document: doc, AbortController, AbortSignal, setTimeout, clearTimeout, crypto: { randomUUID: () => 'id' } });
  const sourceParts = [];
  for (const rel of ['../ui/composer.js', '../ui/settings.js', '../ui/module.js']) {
    sourceParts.push((await fs.readFile(new URL(rel, import.meta.url), 'utf8')).replace(/^export /gm, ''));
  }
  vm.runInContext(`${sourceParts.join('\n')}\nglobalThis.make = createClientPlugin;`, sandbox, { timeout: 1000 });
  const plugin = sandbox.make(() => React, { en: {} }, { VoiceCapture: class {}, toBase64: () => '' });
  plugin.apply({
    effect(fn) { effects.push(fn()); }, locale: { register: () => () => {} }, pluginNavigation: { openBundle() {} },
    connection: { rpc: { async call(_r, ep) { return { ok: true, value: ep.endsWith('/status') ? syntheticStatus() : { revision: 0, entries: [], contexts: { own: '', global: '' }, journal: [] } }; } } },
    slots: { inject(_n, fn) { fn(); }, register(spec, Component) { slots.push({ spec, Component }); return () => {}; } }
  });
  assert.equal(headChildren.length, 1, 'Exactly one <style> must be injected into document.head');
  assert.ok(headChildren[0].textContent.includes('.lv-mark'), 'Head style must include markCss');
  const actSlot = slots.find(s => s.spec.name === 'conversation.input.activity');
  const m1 = await mount(actSlot.Component, { ...actSlot.spec.inject(), sessionId: 's1', t: k => k, onActiveChange() {}, inputActions: { captureInsertion: () => ({}), insertText: () => true } });
  assert.equal(elements(m1.tree).filter(n => n.type === 'style').length, 0, 'No inline <style> when document.head style is mounted');
  m1.unmount();
  for (const cleanup of effects.reverse()) await cleanup?.();
  assert.equal(headChildren.length, 0, 'Dispose must remove injected <style> via direct element ref');

  // 2. Escape skips polishing, hotkey skips polishing, Sandbox never sends projectId: '@all', stale status never clobbers Settings
  const polishGate = deferred();
  let sandboxPolishPayload = null;
  const f = await createUiFixture({
    onRpc: async call => {
      if (call.endpoint === 'localVoice/status') {
        return { ...syntheticStatus(), settings: { ...syntheticStatus().settings, revision: 1, postProcess: { mode: 'clean', backend: 'ollama', model: 'qwen3.5:4b', keepAlive: '5m', useChatContext: true } } };
      }
      if (call.endpoint === 'localVoice/polish') {
        if (call.payload.text === 'sandbox sample') {
          sandboxPolishPayload = call.payload;
          return { text: 'Sandbox clean', applied: true, latencyMs: 10 };
        }
        return new Promise((resolve, reject) => {
          call.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          polishGate.promise.then(resolve);
        });
      }
    }
  });
  t.after(() => f.dispose());

  // Stale revision sync guard: Settings bumps revision 2 (hotkey='off'), subsequent start with rev 1 must NOT revert hotkey!
  const act = await f.activity('session-a');
  f.api.dictation.syncSettings({ revision: 2, hotkey: 'off', postProcess: { mode: 'clean' } }, { force: true });
  await f.click(act, 'record'); await act.update();
  assert.equal(f.api.dictation.getHotkey(), 'off', 'Stale status.value revision 1 must not clobber newer revision 2 Settings');

  // Escape during long recording (45s): 1st Escape arms, 2nd Escape cancels (proves armed closure is NOT stale!)
  f.captures[0].seconds = 45;
  f.dispatchWindow('keydown', { key: 'Escape', target: {} });
  await act.update();
  assert.equal(f.api.dictation.getSnapshot().phase, 'recording');
  f.dispatchWindow('keydown', { key: 'Escape', target: {} });
  await act.update();
  assert.equal(f.api.dictation.getSnapshot().phase, 'idle');

  // Escape during polishing calls skipPolish() and delivers raw transcript without losing speech!
  await f.click(act, 'record'); await act.update();
  const stopP = f.click(act, 'stop');
  for (let i = 0; i < 6; i++) await tick();
  await act.update();
  assert.equal(f.api.dictation.getSnapshot().phase, 'polishing');
  f.dispatchWindow('keydown', { key: 'Escape', target: {} });
  await stopP; await act.update();
  assert.equal(f.counts.inserts.at(-1)[0], 'DeepSeek fixture');

  // Sandbox Preview with default projectId='@all' sends projectId: undefined
  const settings = await f.settings();
  const textarea = find(settings.tree, n => n.type === 'textarea' && n.props.placeholder === 'sandboxPlaceholder');
  assert.ok(textarea);
  textarea.props.onChange({ target: { value: 'sandbox sample' } });
  await settings.update();
  await f.click(settings, 'sandboxRun');
  await settings.update();
  assert.equal(sandboxPolishPayload?.projectId, undefined);
});

test('Post-E2E regressions: click/tap hangover immunity, HttpSidecarAdapter loadKey timing, RuntimeManager unload failed primary before Whisper fallback, analyzer missing-finish rejection, and atomic DictationLog validation', async t => {
  // 1. SpeechSegmenter: a 60ms keyboard/mouse click at -18 dBFS inside -48 dBFS noise must NOT be inflated by hangoverFrames into speech!
  const seg = new SpeechSegmenter({ sampleRate: 16000, minSeconds: 14, maxSeconds: 28 });
  seg.push(ambientNoise(0.5, -48));
  seg.push(sineSpeech(0.06, -18)); // 3 raw frames only — previously inflated by 6 hangover frames to 9 frames (>= minSpeechFrames)!
  seg.push(ambientNoise(0.6, -48));
  assert.equal(seg.flush().speech, false, '60ms desk/mouse click must NOT pass SpeechSegmenter VAD');

  // Genuine 0.35s speech still passes cleanly
  const seg2 = new SpeechSegmenter({ sampleRate: 16000, minSeconds: 14, maxSeconds: 28 });
  seg2.push(ambientNoise(0.5, -48));
  seg2.push(sineSpeech(0.35, -18));
  seg2.push(ambientNoise(0.5, -48));
  assert.equal(seg2.flush().speech, true, '350ms speech must pass SpeechSegmenter VAD');

  // 2. HttpSidecarAdapter: changing decodeMode on the SAME model.id must NOT falsely report loadSeconds === 0
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-voice-post-e2e-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const py = join(dir, 'py');
  await fs.writeFile(py, '#!/bin/sh\n', { mode: 0o755 });
  let loadCalls = 0;
  const adapter = new HttpSidecarAdapter({
    id: 'mlx-test', displayName: 'MLX Test', scriptPath: py,
    spawn: () => {
      const child = new EventEmitter();
      child.pid = 55555;
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.kill = () => { queueMicrotask(() => child.emit('close', 0)); return true; };
      return child;
    },
    fetchImpl: async url => {
      if (String(url).endsWith('/health')) return new Response(JSON.stringify({ ok: true }));
      if (String(url).endsWith('/load')) {
        loadCalls++;
        await new Promise(r => setTimeout(r, 25));
        return new Response(JSON.stringify({ ok: true, model: 'parakeet-ultra' }));
      }
      if (String(url).endsWith('/transcribe')) return new Response(JSON.stringify({ ok: true, text: 'hello', inferenceSeconds: 0.05 }));
      return new Response(JSON.stringify({ ok: true }));
    }
  });
  const model = {
    id: 'parakeet-ultra', name: 'Parakeet Ultra',
    artifact: { hfRepo: 'moondream/parakeet-ultra', backend: 'mlx-audio', boostBackend: 'parakeet-mlx-ultra' },
    resolved: { pythonPath: py, boostPythonPath: py, snapshotDir: dir }
  };
  const job = { bytes: Buffer.from(encodeWave(new Float32Array(1600))), audioSeconds: 0.1, rmsDb: -20, peakDb: -10, language: 'ru', hints: [] };
  const r1 = await adapter.transcribe({ ...job, options: { decodeMode: 'greedy' } }, model);
  assert.equal(loadCalls, 1);
  assert.ok(r1.loadSeconds > 0, 'Cold load must measure loadSeconds > 0');
  const r2 = await adapter.transcribe({ ...job, options: { decodeMode: 'greedy' } }, model);
  assert.equal(loadCalls, 1);
  assert.equal(r2.loadSeconds, 0, 'Same loadKey stays warm');
  const r3 = await adapter.transcribe({ ...job, options: { decodeMode: 'beam-boost' } }, model);
  assert.equal(loadCalls, 2);
  assert.ok(r3.loadSeconds > 0, 'Switching decodeMode on same modelId reloads weights and must measure loadSeconds > 0');
  await adapter.unload();

  // 3. RuntimeManager: if primary sidecar fails mid-transcribe while PID is alive, it MUST be unloaded BEFORE Whisper fallback starts
  const order = [];
  let primaryAlive = false;
  const mgr = new RuntimeManager({
    catalog: [
      { id: 'gigaam-v4', name: 'GigaAM', family: 'gigaam', adapter: 'g', installed: true },
      { id: 'whisper-turbo', name: 'Whisper', family: 'whisper', adapter: 'w', installed: true }
    ],
    discover: async list => list,
    adapters: new Map([
      ['g', {
        id: 'g',
        status: () => ({ adapterId: 'g', state: primaryAlive ? 'warm' : 'cold', modelId: 'gigaam-v4', pid: primaryAlive ? 77777 : null }),
        async health() { return { ready: true }; },
        async prepare() {},
        async transcribe() { primaryAlive = true; order.push('g-fail'); throw new Error('MPS OOM'); },
        async unload() { primaryAlive = false; order.push('g-unload'); }
      }],
      ['w', {
        id: 'w',
        status: () => ({ adapterId: 'w', state: 'warm', modelId: 'whisper-turbo', pid: 88888 }),
        async health() { return { ready: true }; },
        async prepare() {},
        async transcribe(j) {
          assert.equal(primaryAlive, false, 'Primary sidecar MUST be unloaded before Whisper fallback starts');
          order.push('w-fallback');
          return { text: 'fallback ok', audioSeconds: j.audioSeconds, inferenceSeconds: 0.1 };
        },
        async unload() { order.push('w-unload'); }
      }]
    ]),
    idleUnloadMs: 0
  });
  const fbRes = await mgr.transcribe({ audio: encodeWave(new Float32Array(1600)), language: 'ru', modelId: 'gigaam-v4' });
  assert.equal(fbRes.text, 'fallback ok');
  assert.equal(fbRes.fallbackFrom, 'gigaam-v4');
  assert.deepEqual(order, ['g-fail', 'g-unload', 'w-fallback']);
  await mgr.dispose();

  // 4. Analyzer direct prepared.stream(): rejects truncated stream missing terminal `{ type: 'finish', reason: { kind: 'stop' } }`
  const truncatedCtx = {
    llm: {
      async prepareCall(input, _sig, configure) {
        const cfg = configure ? { ...input, ...configure({}, { maxOutputTokens: 8192 }) } : input;
        return {
          config: cfg,
          async *stream() {
            yield { type: 'block-start', index: 0, blockType: 'text' };
            yield { type: 'text-delta', index: 0, text: '{"findings":[]' };
            // Stream ends abruptly without `{ type: 'finish' }`!
          }
        };
      }
    }
  };
  await assert.rejects(
    createAnalyzer(truncatedCtx, { provider: 'p', model: 'm', totalTokens: 50000 })({ messages: [{ role: 'user', content: 'x' }], maxOutputTokens: 1000 }),
    /missing-finish/
  );

  // 5. DictationLog: recordPolish preserves polishFallbackReason when entry update is rejected by validation
  let saved = null;
  const log = new DictationLog({ load: async () => saved, save: async v => { saved = structuredClone(v); }, now: () => 1700000000000 });
  await log.append({ dictationId: 'd-atomic', segment: 0, sessionId: 's1', projectId: 'p1', seconds: 2, raw: 'a', text: 'a', hits: [] });
  await log.recordPolish({ dictationId: 'd-atomic', segment: 0, polishMs: 10, polishAttempted: true, polishApplied: false, polishFallbackReason: 'timeout' });
  assert.equal((await log.list())[0].polishFallbackReason, 'timeout');
  await log.recordPolish({ dictationId: 'd-atomic', segment: 0, polishMs: 15, polishAttempted: true, polishApplied: true, polishFallbackReason: null });
  assert.equal((await log.list())[0].polishFallbackReason, undefined);
});
