import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { TranscribeQueue } from '../core/transcribe-queue.js';
import { createVoiceService } from '../runtime/service.js';
import { encodeWave } from '../runtime/browser.js';

function makeWav(seconds = 0.05) {
  const samples = Math.round(16000 * seconds);
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVE', 8);
  bytes.write('fmt ', 12); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24); bytes.writeUInt32LE(32000, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40);
  // Put a small non-zero sine sample so it's not digital silence
  for (let i = 0; i < samples; i++) {
    bytes.writeInt16LE(Math.round(Math.sin(i / 8) * 6000), 44 + i * 2);
  }
  return bytes;
}

test('TranscribeQueue coalesceKey replaces queued partial in-place without BUSY and removes old abort listener', async () => {
  const queue = new TranscribeQueue({ maxQueue: 1 });
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const executedTags = [];

  const activeJob = queue.enqueue({ audio: makeWav(), coalesceKey: 'call:s1:partial', tag: 'active' }, async job => {
    executedTags.push(job.tag);
    await firstGate;
    return { text: 'active-done' };
  });

  // Queue is now full (maxQueue = 1) with queued1
  const oldAc = new AbortController();
  const queued1 = queue.enqueue({ audio: makeWav(), coalesceKey: 'call:s1:partial', tag: 'queued-1' }, async job => {
    executedTags.push(job.tag);
    return { text: 'should-never-run' };
  }, oldAc.signal);
  const queued1Rejection = assert.rejects(queued1, err => err.code === 'SUPERSEDED');

  // Enqueuing a newer chunk with the SAME coalesceKey succeeds despite queue.length === maxQueue!
  const queued2 = queue.enqueue({ audio: makeWav(), coalesceKey: 'call:s1:partial', tag: 'queued-2' }, async job => {
    executedTags.push(job.tag);
    return { text: 'latest-partial' };
  });

  await queued1Rejection;
  // Aborting oldAc after superseding must NOT disturb queued2
  oldAc.abort();

  // Different coalesceKey or omitted coalesceKey still hits BUSY at maxQueue = 1
  await assert.rejects(
    queue.enqueue({ audio: makeWav(), coalesceKey: 'call:s2:partial', tag: 'other' }, async () => ({ text: 'x' })),
    err => err.code === 'BUSY'
  );
  await assert.rejects(
    queue.enqueue({ audio: makeWav(), tag: 'no-key' }, async () => ({ text: 'y' })),
    err => err.code === 'BUSY'
  );

  releaseFirst();
  assert.deepEqual(await activeJob, { text: 'active-done' });
  assert.deepEqual(await queued2, { text: 'latest-partial' });
  assert.deepEqual(executedTags, ['active', 'queued-2']);
  await queue.dispose();
});

test('TranscribeQueue rejects invalid audio before superseding an existing queued partial', async () => {
  const queue = new TranscribeQueue({ maxQueue: 1 });
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });

  const active = queue.enqueue({ audio: makeWav(), tag: 'a' }, async () => { await firstGate; return { text: 'a' }; });
  const queued = queue.enqueue({ audio: makeWav(), coalesceKey: 'call:c1:partial', tag: 'q1' }, async () => ({ text: 'q1' }));

  // Invalid WAV must fail without evicting queued
  await assert.rejects(
    queue.enqueue({ audio: 'not-valid-base64!!!', coalesceKey: 'call:c1:partial' }, async () => ({ text: 'bad' })),
    err => err.code === 'INVALID_AUDIO'
  );

  releaseFirst();
  assert.deepEqual(await active, { text: 'a' });
  assert.deepEqual(await queued, { text: 'q1' });
  await queue.dispose();
});

test('transcribeCallChunk normalizes via Trie, filters hallucinations, skips DictationLog on partials, bypasses Super-Edit, and wires coalesceKey', async () => {
  const roots = ['/fixtures/call-proj'];
  const workspaces = [{ id: 'ws-0', path: roots[0], title: 'Dots Project', updatedAt: '2026-12-18T00:00:00Z' }];
  const sessions = new Map([['sess-call-1', { id: 'sess-call-1', cwd: roots[0] }]]);
  const calls = { transcribe: [], prepare: [], polish: [] };
  let persistedState = null;
  let persistedLog = null;
  let nextTranscript = { text: 'проверь кордис и дакдб', audioSeconds: 1.5, inferenceSeconds: 0.03, modelId: 'gigaam-dev', rmsDb: -18, peakDb: -6 };

  const ctx = {
    sessions: { get: id => sessions.get(id) },
    workingDirectory: { get: s => s.cwd },
    workspaceRegistry: { list: () => workspaces, resolveByPath: async root => workspaces.find(w => w.path === root) },
    speechToText: { listProviders: () => [{ id: 'whisper-local', name: 'Whisper', languages: ['ru', 'en', 'auto'] }] },
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    llm: { listProviders: () => [], listModels: async () => [] }
  };

  const engine = {
    health: async () => ({ ready: true }),
    runtimeStatus: async () => ({ state: 'warm', modelId: 'gigaam-dev' }),
    prepare: async (modelId, _signal, options) => {
      calls.prepare.push({ modelId, options });
      return { state: 'warm', modelId };
    },
    transcribe: async request => {
      calls.transcribe.push(request);
      return nextTranscript;
    },
    dispose: async () => {}
  };

  const llmRuntime = {
    status: async () => ({ ollama: { available: true } }),
    polish: async req => {
      calls.polish.push(req);
      throw new Error('Super-Edit MUST NOT be called on transcribeCallChunk!');
    },
    dispose: async () => {}
  };

  const service = await createVoiceService(ctx, {
    config: { cliPath: '/fixture/whisper', modelPath: '/fixture/model', timeoutMs: 1000, maxAudioSeconds: 120 },
    loadState: async () => persistedState,
    saveState: async s => { persistedState = structuredClone(s); },
    loadSettings: async () => ({ sttModelId: 'gigaam-dev', postProcess: { mode: 'clean', backend: 'ollama', model: 'qwen3.5:4b' } }),
    saveSettings: async () => {},
    loadLog: async () => persistedLog,
    saveLog: async v => { persistedLog = structuredClone(v); },
    engine,
    llmRuntime,
    resolvePath: async r => r
  });

  const ac = new AbortController();
  const status = await service.status({ sessionId: 'sess-call-1' });
  const projectId = status.currentProject.id;

  // Add confirmed dictionary entries
  await service.dispatch('localVoice/dictionary', {
    operation: 'add',
    projectId,
    expectedRevision: 0,
    requestId: 'add-terms-1',
    candidates: [
      { canonical: 'Cordis', aliases: ['кордис'], kind: 'proper_name' },
      { canonical: 'DuckDB', aliases: ['дакдб'], kind: 'term' }
    ]
  }, ac.signal);

  // 1. prepareModel warms target STT model
  const prep = await service.prepareModel('parakeet-ultra', ac.signal);
  assert.equal(prep.ready, true);
  assert.equal(prep.modelId, 'parakeet-ultra');
  assert.equal(calls.prepare.length, 1);
  assert.equal(calls.prepare[0].modelId, 'parakeet-ultra');

  const audioBase64 = Buffer.from(encodeWave(new Float32Array(320))).toString('base64');

  // 2. Speculative partial: Trie normalizes, coalesceKey set, DictationLog skipped, Super-Edit bypassed
  const partialRes = await service.transcribeCallChunk({
    audio: audioBase64,
    language: 'ru',
    sessionId: 'sess-call-1',
    previousText: 'начало фразы',
    isPartial: true
  }, ac.signal);

  assert.equal(partialRes.text, 'проверь Cordis и DuckDB');
  assert.equal(partialRes.rawText, 'проверь кордис и дакдб');
  assert.equal(partialRes.filtered, false);
  assert.equal(partialRes.modelId, 'gigaam-dev');
  assert.equal(partialRes.durationMs, 1500);
  assert.equal(partialRes.isPartial, true);
  assert.ok(Number.isFinite(partialRes.latencyMs) && partialRes.latencyMs >= 0);
  assert.equal(calls.transcribe[0].coalesceKey, 'call:sess-call-1:partial');
  assert.ok(calls.transcribe[0].hints.includes('Cordis'));
  assert.ok(calls.transcribe[0].prompt.includes('начало фразы'));
  assert.equal(calls.polish.length, 0);
  assert.equal(await service.log.size(), 0, 'Partial chunk must NOT write to DictationLog');

  // 3. Final chunk: coalesceKey omitted, DictationLog written, Super-Edit still bypassed
  const finalRes = await service.transcribeCallChunk({
    audio: audioBase64,
    language: 'ru',
    sessionId: 'sess-call-1',
    isPartial: false
  }, ac.signal);

  assert.equal(finalRes.text, 'проверь Cordis и DuckDB');
  assert.equal(finalRes.isPartial, false);
  assert.equal(calls.transcribe[1].coalesceKey, undefined);
  assert.equal(calls.polish.length, 0);
  assert.equal(await service.log.size(), 1, 'Final chunk logs cleanly when session & project are valid');

  // 4. Hallucination filter strips Whisper subtitle phantoms cleanly
  nextTranscript = { text: 'Редактор субтитров А.Семкин Корректор А.Егорова', audioSeconds: 1.0, rmsDb: -48, peakDb: -32, modelId: 'gigaam-dev' };
  const hallRes = await service.transcribeCallChunk({
    audio: audioBase64,
    isPartial: true,
    coalesceKey: 'call:custom:key'
  }, ac.signal);
  assert.equal(hallRes.filtered, true);
  assert.equal(hallRes.text, '');
  assert.equal(hallRes.rmsDb, -48);
  assert.equal(calls.transcribe[2].coalesceKey, 'call:custom:key');
  assert.equal(calls.polish.length, 0);

  // 5. Low-energy short phantom filler ("Спасибо.") is suppressed, while loud genuine "Спасибо." passes
  nextTranscript = { text: 'Спасибо.', audioSeconds: 0.9, rmsDb: -41, peakDb: -28, modelId: 'gigaam-dev' };
  const phantomFiller = await service.transcribeCallChunk({ audio: audioBase64, isPartial: false }, ac.signal);
  assert.equal(phantomFiller.filtered, true);
  assert.equal(phantomFiller.text, '');
  assert.equal(phantomFiller.rmsDb, -41);
  assert.equal(phantomFiller.audioSeconds, 0.9);

  nextTranscript = { text: 'Спасибо.', audioSeconds: 0.9, rmsDb: -19, peakDb: -7, modelId: 'gigaam-dev' };
  const realThanks = await service.transcribeCallChunk({ audio: audioBase64, isPartial: false }, ac.signal);
  assert.equal(realThanks.filtered, false);
  assert.equal(realThanks.text, 'Спасибо.');

  await service.dispose();
});

test('LocalVoice Cordis service class in index.js exposes transcribeCallChunk and prepareModel', async () => {
  const src = await readFile(new URL('../index.js', import.meta.url), 'utf8');
  assert.match(src, /transcribeCallChunk\s*\(/);
  assert.match(src, /prepareModel\s*\(/);
});
