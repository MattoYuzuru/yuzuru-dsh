import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { ModelRouter } from '../core/execution/model-router.js';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { DendremService } from '../core/memory/dendrem-service.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { RedactionEngine } from '../core/security/redactor.js';
import {
  BargeInLedger,
  CALL_API_ROUTES,
  CALL_STATES,
  CallHttpController,
  CallSessionManager,
  CloudTtsProvider,
  ControlHeaderStreamParser,
  DualBrainOrchestrator,
  GeminiTtsProvider,
  LocalMlxTtsProvider,
  ProsodicClauseChunker,
  RamGuard,
  SpeculativePrewarmer,
  TTS_CATALOG,
  TtsRouter,
  TtsRuntimeManager,
  TurnArbiter,
  YandexClauseCoalescer,
  createVoiceCallSubsystem,
  extractEntitiesAndKeywords,
  isExplicitCancelIntent,
  snapToWordBoundary,
  stripNonSpokenContent,
} from '../core/voice-call/index.js';

function makeReadableStream(chunks) {
  const list = [...chunks];
  return new ReadableStream({
    pull(controller) {
      if (list.length === 0) {
        controller.close();
        return;
      }
      const next = list.shift();
      controller.enqueue(typeof next === 'string' ? new TextEncoder().encode(next) : new Uint8Array(next));
    },
  });
}

// ============================================================================
// 1. Prosodic Clause Chunker & Spoken-Text Sanitizer
// ============================================================================

test('stripNonSpokenContent removes fenced visual/code/chart/a2ui blocks & Markdown while keeping RU+EN prose', () => {
  const input = [
    '## Быстрый ответ',
    'Для **50M строк** `DuckDB` быстрее `Postgres` в аналитике — см. [бенчмарк](https://example.com/bench) и https://duckdb.org/docs.',
    '```dsh-visual',
    '{"v":1,"title":"Benchmark","blocks":[{"type":"metrics"}]}',
    '```',
    '```mermaid',
    'flowchart LR; A-->B;',
    '```',
    '```dsh-chart',
    '{"series":[1,2,3]}',
    '```',
    '```a2ui',
    '{"component":"Card"}',
    '```',
    'Итоговый вывод сохраняем в `snake_case_table`.',
  ].join('\n');

  const cleaned = stripNonSpokenContent(input);
  assert.ok(cleaned.includes('Быстрый ответ'));
  assert.ok(cleaned.includes('50M строк DuckDB быстрее Postgres'));
  assert.ok(cleaned.includes('бенчмарк'));
  assert.ok(cleaned.includes('snake_case_table'));
  assert.ok(!cleaned.includes('dsh-visual'));
  assert.ok(!cleaned.includes('flowchart'));
  assert.ok(!cleaned.includes('https://'));
  assert.ok(!cleaned.includes('**'));
  assert.ok(!cleaned.includes('##'));
  assert.ok(!cleaned.includes('`'));
});

test('ProsodicClauseChunker protects RU+EN abbreviations/decimals across streamed deltas and tracks exact charStart/charEnd', () => {
  const chunker = new ProsodicClauseChunker();
  const deltas = [
    'В Node.',
    'js v0.',
    '7.1 мы используем модель 3.',
    '8, т.',
    'е. и т.',
    'д. в 1.',
    '5x быстрее, чем раньше, и это сразу заметно. ',
    '```dsh-visual\n{"v":1,"title":"Hidden"}\n```\n',
    'Во втором предложении, e.',
    'g. и i.',
    'e. по данным 2026 г. и др. отчётов, всё работает стабильно без разрывов. ',
    'А это финальная короткая мысль.',
  ];

  const clauses = [];
  for (const d of deltas) {
    clauses.push(...chunker.push(d));
  }
  clauses.push(...chunker.flush());

  assert.ok(clauses.length >= 2, `Expected multiple clauses, got ${clauses.length}`);
  assert.equal(clauses[0].isFirst, true);
  assert.ok(clauses[0].text.length >= 28, `First clause should be >= 28 chars: "${clauses[0].text}"`);
  assert.equal(clauses[clauses.length - 1].isFinal, true);

  // Verify abbreviations and versions were NEVER broken across clause boundaries
  const fullSpoken = chunker.getSpokenText();
  assert.ok(fullSpoken.includes('Node.js'));
  assert.ok(fullSpoken.includes('v0.7.1'));
  assert.ok(fullSpoken.includes('3.8'));
  assert.ok(fullSpoken.includes('1.5x'));
  assert.ok(fullSpoken.includes('т.е.'));
  assert.ok(fullSpoken.includes('т.д.'));
  assert.ok(fullSpoken.includes('e.g.'));
  assert.ok(fullSpoken.includes('i.e.'));
  assert.ok(!fullSpoken.includes('Hidden'), 'Streamed dsh-visual block must never leak into TTS clauses');

  // Verify exact charStart/charEnd invariant for every clause!
  for (const clause of clauses) {
    assert.equal(
      fullSpoken.slice(clause.charStart, clause.charEnd),
      clause.text,
      `Offset mismatch on clause ${clause.clauseIndex}`,
    );
  }
});

// ============================================================================
// 2. Barge-In Ledger
// ============================================================================

test('BargeInLedger snaps cleanly to word boundaries and formats canonical history block', () => {
  const text = 'Навскидку DuckDB выигрывает на порядок по скорости агрегаций без отдельного сервера';
  // Offset lands in middle of "выигрывает"
  const rawIdx = text.indexOf('выигрывает') + 4;
  const snapped = snapToWordBoundary(text, rawIdx);
  assert.equal(text.slice(0, snapped).trimEnd(), 'Навскидку DuckDB');

  const ledger = new BargeInLedger({ clock: () => 1_700_000_000_000 });
  const rec = ledger.recordBargeIn({
    callId: 'call_1',
    turnId: 'turn_04',
    fullText: text,
    spokenCharOffset: rawIdx,
    interruptedAtMs: 1_700_000_000_123,
  });

  assert.equal(rec.spokenText, 'Навскидку DuckDB');
  assert.equal(rec.unspokenText, 'выигрывает на порядок по скорости агрегаций без отдельного сервера');
  assert.ok(rec.historyBlock.includes('[Assistant · spoken until user interrupted]: "Навскидку DuckDB"'));
  assert.ok(rec.historyBlock.includes('[Interrupted unspoken remainder — user DID NOT hear this]: "выигрывает на порядок по скорости агрегаций без отдельного сервера"'));
  assert.equal(ledger.getLatestForCall('call_1').turnId, 'turn_04');
});

// ============================================================================
// 3. RAM Guard (derived memory budget)
// ============================================================================

test('RamGuard derives a safe AI memory budget, probes Ollama /api/ps, and recommends fallback', async () => {
  const workstationOs = { totalmem: () => 25_769_803_776, freemem: () => 4_000_000_000 };

  // Profile 2: GigaAM-Dev (1773) + Qwen3-TTS-1.7B (2800) + Ollama idle (0) = 4573 MB -> ALLOWED
  const guardOk = new RamGuard({
    osImpl: workstationOs,
    fetchImpl: async () => new Response(JSON.stringify({ models: [] }), { status: 200 }),
  });
  const okCheck = await guardOk.check({ ttsEngineId: 'local-qwen3-tts-1.7b', sttModelId: 'gigaam-dev' });
  assert.equal(okCheck.allowed, true);
  assert.equal(okCheck.projectedMb, 1773 + 2800);
  assert.equal(okCheck.totalRamGb, 25.8);
  assert.equal(okCheck.fallbackEngineId, null);

  // Profile 5 (Danger Zone): Whisper Large v3 (3946) + CosyVoice3 (4200) + Ollama 6.5 GB = 14646 MB -> BLOCKED!
  const guardPressure = new RamGuard({
    osImpl: workstationOs,
    fetchImpl: async () => new Response(JSON.stringify({
      models: [{ name: 'qwen3.5:9b', size_vram: 6500 * 1024 * 1024 }],
    }), { status: 200 }),
  });
  const danger = await guardPressure.check({ ttsEngineId: 'local-cosyvoice3-0.5b', sttModelId: 'whisper-large-v3' });
  assert.equal(danger.allowed, false);
  assert.equal(danger.projectedMb, 3946 + 4200 + 6500);
  assert.equal(danger.fallbackEngineId, 'browser-webspeech');
  assert.equal(danger.sttDowngradeSuggestion, 'parakeet-v3');

  // Medium pressure where silero-v5 (200 MB) DOES fit: Ollama 6.5 GB + GigaAM 1773 + Qwen3-1.7B 2800 = 11073 > 10240
  const medium = await guardPressure.check({ ttsEngineId: 'local-qwen3-tts-1.7b', sttModelId: 'gigaam-dev' });
  assert.equal(medium.allowed, false);
  assert.equal(medium.fallbackEngineId, 'local-silero-v5');

  // Graceful degradation when Ollama is stopped / unreachable
  const guardOffline = new RamGuard({
    osImpl: workstationOs,
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  const offlineRes = await guardOffline.check({ ttsEngineId: 'local-qwen3-tts-0.6b', sttModelId: 'parakeet-v3' });
  assert.equal(offlineRes.allowed, true);
  assert.equal(offlineRes.ollamaReachable, false);
  assert.equal(offlineRes.projectedMb, 592 + 1500);
});

// ============================================================================
// 4. Speculative Pre-Warm Engine
// ============================================================================

test('SpeculativePrewarmer debounces partials, runs strictly READ-ONLY DendrEM + BotMemory lookups, and hits hot cache at EOU', async () => {
  const store = new SqliteDendremStore({ dbPath: ':memory:' });
  const dendrem = new DendremService(store);
  const botMemory = new BotMemoryService(store);
  let nowMs = 1_700_000_000_000;

  dendrem.registerBotAccessProfile('bot_prime', { allowedCompartments: ['PUBLIC', 'INTERNAL'], isOwner: true });
  const entA = dendrem.upsertEntity({ canonicalName: 'DuckDB', entityType: 'tech', summary: 'In-process analytical SQL database' }, { caller: 'user' });
  const entB = dendrem.upsertEntity({ canonicalName: 'Telemetry', entityType: 'project', summary: '50M row pipeline' }, { caller: 'user' });
  dendrem.upsertEdge({
    fromEntityId: entB.id,
    toEntityId: entA.id,
    relation: 'uses',
    summaryText: 'Telemetry pipeline evaluates DuckDB vs Postgres for 50M rows',
  }, { caller: 'user' });

  botMemory.upsert({
    botId: 'bot_prime',
    layer: 'working_core',
    title: 'Active DB Migration',
    content: 'Target hardware is 24 GB machine with DuckDB telemetry benchmarks.',
    trustTier: 'T0_USER_EXPLICIT',
  }, { caller: 'user' });

  const prewarmer = new SpeculativePrewarmer({
    dendrem,
    botMemory,
    minNewWords: 5,
    debounceMs: 1500,
    clock: () => nowMs,
  });

  // Rejects non-read-only probe!
  assert.throws(
    () => prewarmer.registerReadOnlyProbe({ id: 'mutating', readOnly: false, fn: () => {} }),
    err => err.code === 'proactive_bots/security_invariant',
  );

  let probeCalls = 0;
  prewarmer.registerReadOnlyProbe({
    id: 'quota_snap',
    readOnly: true,
    fn: async ({ keywords }) => { probeCalls += 1; return { keywordsCount: keywords.length }; },
  });

  // Initial partial (>=2 words) triggers read-only pre-warm
  const p1 = await prewarmer.onPartialTranscript({
    callId: 'call_p1',
    turnId: 'turn_1',
    botId: 'bot_prime',
    text: 'Сравни DuckDB и Postgres',
  });
  assert.equal(p1.triggered, true);
  assert.ok(p1.bundle.keywords.some(k => /duckdb/i.test(k)));
  assert.ok(p1.bundle.lifeGraphHits.length >= 1);
  assert.equal(p1.bundle.workingCore.length, 1);
  assert.equal(probeCalls, 1);

  // Small increment (+2 words, +200ms) -> debounced!
  nowMs += 200;
  const p2 = await prewarmer.onPartialTranscript({
    callId: 'call_p1',
    turnId: 'turn_1',
    botId: 'bot_prime',
    text: 'Сравни DuckDB и Postgres для нашей',
  });
  assert.equal(p2.triggered, false);
  assert.equal(probeCalls, 1);

  // +1600ms elapsed with new words -> triggers refresh
  nowMs += 1600;
  const p3 = await prewarmer.onPartialTranscript({
    callId: 'call_p1',
    turnId: 'turn_1',
    botId: 'bot_prime',
    text: 'Сравни DuckDB и Postgres для нашей телеметрии на 50M строк',
  });
  assert.equal(p3.triggered, true);
  assert.equal(probeCalls, 2);

  // EOU with same keywords -> 0ms cache hit without refetching!
  const fin = await prewarmer.finalizeForTurn({
    callId: 'call_p1',
    turnId: 'turn_1',
    botId: 'bot_prime',
    finalText: 'Сравни DuckDB и Postgres для нашей телеметрии на 50M строк',
  });
  assert.equal(fin.cacheHit, true);
  assert.equal(fin.deltaFetched, false);
  assert.equal(probeCalls, 2);

  const kw = extractEntitiesAndKeywords('Подними Docker и проверь Node.js v0.7.1');
  assert.ok(kw.includes('Docker'));
  assert.ok(kw.includes('Node.js'));

  store.close();
});

// ============================================================================
// 5. Turn Arbiter
// ============================================================================

test('TurnArbiter speaks when silent >= 900ms, queues during active speech, suppresses on topic drift, and supports 1-click Speak', () => {
  const arbiter = new TurnArbiter({ minSilentMs: 900, maxStaleTurns: 2 });
  const card = { v: 1, title: 'DuckDB vs Postgres', blocks: [{ type: 'callout', text: 'DuckDB 12x faster' }] };

  // 1. User is silent >= 900ms -> speak_now with chime + publish card
  const d1 = arbiter.submitDeepResult({
    callId: 'c1',
    turnId: 't1',
    turnIndex: 1,
    spokenAmendment: 'По бенчмаркам DuckDB быстрее в 12 раз на агрегациях.',
    visualCard: card,
    callState: 'LISTENING',
    silentMs: 1200,
    currentTurnIndex: 1,
  });
  assert.equal(d1.action, 'speak_now');
  assert.equal(d1.chime, true);
  assert.equal(d1.publishCard, true);

  // 2. User/System 1 speaking -> queued, NEVER interrupts!
  const d2 = arbiter.submitDeepResult({
    callId: 'c1',
    turnId: 't2',
    turnIndex: 2,
    spokenAmendment: 'Дополнительно проверил квоты на сервере.',
    visualCard: card,
    lanesSummary: '2 lanes',
    callState: 'USER_SPEAKING',
    silentMs: 100,
    currentTurnIndex: 2,
  });
  assert.equal(d2.action, 'queued');
  assert.equal(d2.publishCard, true);
  assert.ok(d2.badgeText.includes('Deep analysis ready'));

  // 3. Topic drifted (>= 2 turns later) -> suppress_speech_keep_card
  const boundaryDrift = arbiter.onTurnBoundary({
    callId: 'c1',
    callState: 'LISTENING',
    silentMs: 1500,
    userUtterance: 'А какая завтра погода в Москве?',
    currentTurnIndex: 4,
  });
  assert.equal(boundaryDrift.action, 'suppress_speech_keep_card');
  assert.equal(boundaryDrift.suppressed.length, 1);

  // 4. Manual 1-click "Озвучить" still works even on suppressed amendment!
  const manual = arbiter.markSpeakNow('c1', d2.amendment.amendmentId);
  assert.equal(manual.action, 'speak_now');
  assert.equal(manual.manual, true);
  assert.equal(manual.chime, false);
});

// ============================================================================
// 6. Dual-Brain Orchestrator & Control Header Parser
// ============================================================================

test('ControlHeaderStreamParser strips JSON control header incrementally with zero extra round-trip', () => {
  const parser = new ControlHeaderStreamParser();
  const r1 = parser.push('{"track":"spawn_deep","deep_brief":"Check DuckDB","lanes":["bench","arch"]}');
  assert.equal(r1.textDelta, '');
  assert.equal(r1.controlReady, false);

  const r2 = parser.push('\nНавскидку DuckDB быстрее.');
  assert.equal(r2.controlReady, true);
  assert.equal(r2.control.track, 'spawn_deep');
  assert.equal(r2.control.deep_brief, 'Check DuckDB');
  assert.deepEqual(r2.control.lanes, ['bench', 'arch']);
  assert.equal(r2.textDelta, 'Навскидку DuckDB быстрее.');
  assert.ok(!r2.textDelta.includes('spawn_deep'));

  // Plain prose without `{` flushes immediately with zero buffering!
  const plainParser = new ControlHeaderStreamParser();
  const rp = plainParser.push('Привет! ');
  assert.equal(rp.controlReady, true);
  assert.equal(rp.control.track, 'fast_only');
  assert.equal(rp.textDelta, 'Привет! ');
});

test('DualBrainOrchestrator routes System 1 via voiceFastTrack (skips cold CLI) and System 2 via T3 subscription_first', async () => {
  const router = new ModelRouter();
  const orchestrator = new DualBrainOrchestrator({ modelRouter: router });

  const fast = orchestrator.resolveFastBrain();
  assert.ok(fast.selected);
  assert.ok(!['codex', 'antigravity', 'claude-code'].includes(fast.selected.provider), `Fast Brain must skip cold CLI, got ${fast.selected.provider}`);

  const deep = orchestrator.resolveDeepBrain();
  assert.ok(deep.selected);
  assert.equal(deep.selected.billingTier, 'flat_subscription');

  assert.equal(isExplicitCancelIntent('отмена'), true);
  assert.equal(isExplicitCancelIntent('стоп глубокий разбор'), true);
  assert.equal(isExplicitCancelIntent('расскажи подробнее про Postgres'), false);
});

// ============================================================================
// 7. TTS Catalog, Cloud Providers, Local Sidecar Runtime Manager & TTS Router
// ============================================================================

test('TTS_CATALOG includes Dec 2026 RU+EN Cloud + Local + browser-webspeech engines and excludes Hume/Kokoro/Chatterbox Turbo', () => {
  const ids = new Set(TTS_CATALOG.map(e => e.id));
  for (const required of [
    'gemini-3.8-flash-tts',
    'gemini-3.8-flash-lite-tts',
    'fish-s3-pro',
    'cartesia-sonic-3.6',
    'inworld-tts-2-flash',
    'elevenlabs-v4-turbo',
    'openai-gpt-4o-mini-tts',
    'yandex-speechkit-v3',
    'local-qwen3-tts-1.7b',
    'local-qwen3-tts-0.6b',
    'local-cosyvoice3-0.5b',
    'local-silero-v5',
    'browser-webspeech',
  ]) {
    assert.ok(ids.has(required), `Missing required TTS engine: ${required}`);
  }
  for (const entry of TTS_CATALOG) {
    assert.ok(!/hume|octave|kokoro|chatterbox/i.test(entry.id), `Forbidden/retired TTS engine found: ${entry.id}`);
  }
});

test('GeminiTtsProvider streams 24 kHz PCM16 from SSE step.delta and auto-falls back to flash-lite on primary error', async () => {
  const seenModels = [];
  const pcmSample = Buffer.alloc(960, 1).toString('base64'); // 20ms @ 24kHz PCM16

  const provider = new GeminiTtsProvider({
    env: { GEMINI_API_KEY: 'gm-secret-test-key' },
    fetchImpl: async (_url, init) => {
      assert.equal(init.headers['x-goog-api-key'], 'gm-secret-test-key');
      const body = JSON.parse(init.body);
      seenModels.push(body.model);
      if (body.model === 'gemini-3.8-flash-tts') {
        return new Response('model overloaded', { status: 503 });
      }
      const sse = [
        `data: ${JSON.stringify({ event_type: 'step.delta', delta: { type: 'audio', data: pcmSample } })}\n\n`,
        `data: ${JSON.stringify({ event_type: 'step.delta', delta: { type: 'audio', data: pcmSample } })}\n\n`,
        'data: [DONE]\n\n',
      ];
      return new Response(makeReadableStream(sse), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });

  const chunks = [];
  for await (const chunk of provider.synthesizeStream({ text: 'Привет, мир!', engineId: 'gemini-3.8-flash-tts' })) {
    chunks.push(chunk);
  }

  assert.deepEqual(seenModels, ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts']);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].format, 'pcm16');
  assert.equal(chunks[0].sampleRate, 24000);
  assert.equal(chunks[0].fallbackUsed, true);
  assert.equal(chunks[0].audioBase64, pcmSample);
});

test('CloudTtsProvider streams Fish S3 Pro, Cartesia Sonic 3.6, and Yandex SpeechKit v3 (>=200-char coalescer)', async () => {
  const pcmBuf = Buffer.alloc(960, 2);
  const pcmB64 = pcmBuf.toString('base64');
  const seenUrls = [];

  const provider = new CloudTtsProvider({
    env: {
      FISH_API_KEY: 'fish-key',
      CARTESIA_API_KEY: 'cartesia-key',
      YANDEX_API_KEY: 'yandex-key',
    },
    fetchImpl: async (url, init) => {
      seenUrls.push({ url, headers: init.headers });
      if (url.includes('fish.audio')) {
        return new Response(makeReadableStream([pcmBuf]), { status: 200 });
      }
      if (url.includes('cartesia.ai')) {
        const sse = `data: ${JSON.stringify({ data: pcmB64, word_timestamps: [{ word: 'Привет', start: 0, end: 0.3 }] })}\n\n`;
        return new Response(makeReadableStream([sse]), { status: 200 });
      }
      if (url.includes('yandex.net')) {
        const ndjson = `${JSON.stringify({ result: { audioChunk: { data: pcmB64 } } })}\n`;
        return new Response(makeReadableStream([ndjson]), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const fishChunks = [];
  for await (const c of provider.synthesizeStream({ text: 'Тест Docker', engineId: 'fish-s3-pro' })) fishChunks.push(c);
  assert.equal(fishChunks.length, 1);
  assert.ok(fishChunks[0].utf8Bytes > 'Тест Docker'.length, 'Cyrillic UTF-8 byte telemetry must reflect multi-byte encoding');

  const cartesiaChunks = [];
  for await (const c of provider.synthesizeStream({ text: 'Привет', engineId: 'cartesia-sonic-3.6' })) cartesiaChunks.push(c);
  assert.equal(cartesiaChunks.length, 1);
  assert.equal(cartesiaChunks[0].wordTimings[0].word, 'Привет');

  // Yandex coalescer batches short clauses until >= 200 chars or isFinal
  const coalescer = new YandexClauseCoalescer({ minChars: 200 });
  assert.equal(coalescer.push('Короткая фраза раз.'), null);
  assert.equal(coalescer.push('Короткая фраза два.'), null);
  const flushed = coalescer.push('Финал.', { isFinal: true });
  assert.equal(flushed, 'Короткая фраза раз. Короткая фраза два. Финал.');

  const yandexChunks = [];
  for await (const c of provider.synthesizeStream({ text: flushed, engineId: 'yandex-speechkit-v3' })) yandexChunks.push(c);
  assert.equal(yandexChunks.length, 1);
  assert.equal(yandexChunks[0].billingBlocks250, 1);
});

test('TtsRuntimeManager enforces RamGuard, passes DSH_TTS_TOKEN via env (never argv), streams PCM16, and cleanly disposes', async () => {
  const spawns = [];
  const children = [];
  const pcmBuf = Buffer.alloc(1920, 3); // 40ms @ 24kHz PCM16

  const fakeSpawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.pid = 42424;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kills = [];
    child.kill = (sig) => {
      child.kills.push(sig);
      queueMicrotask(() => child.emit('close', 0));
      return true;
    };
    spawns.push({ cmd, args, opts });
    children.push(child);
    return child;
  };

  let unloadCalled = false;
  const fakeFetch = async (url, init) => {
    if (url.endsWith('/health')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    if (url.endsWith('/load')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    if (url.endsWith('/unload')) { unloadCalled = true; return new Response(JSON.stringify({ ok: true }), { status: 200 }); }
    if (url.endsWith('/synthesize')) {
      assert.ok(init.headers.authorization.startsWith('Bearer '));
      return new Response(makeReadableStream([pcmBuf]), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const ramGuard = new RamGuard({
    osImpl: { totalmem: () => 25_769_803_776, freemem: () => 8_000_000_000 },
    fetchImpl: async () => new Response(JSON.stringify({ models: [] }), { status: 200 }),
  });

  const mgr = new TtsRuntimeManager({
    ramGuard,
    pythonPath: '/fake/python3',
    localFilesOnly: true,
    spawn: fakeSpawn,
    fs: { stat: async () => ({ isFile: () => true, size: 100, mode: 0o755 }) },
    fetchImpl: fakeFetch,
    allocatePort: async () => 51234,
  });

  const chunks = [];
  for await (const c of mgr.synthesizeStream({ text: 'Привет из MLX!', engineId: 'local-qwen3-tts-1.7b' })) {
    chunks.push(c);
  }

  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].sampleRate, 24000);
  assert.equal(chunks[0].format, 'pcm16');
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].opts.shell, false);
  assert.equal(spawns[0].opts.env.HF_HUB_OFFLINE, '1');
  assert.ok(spawns[0].opts.env.DSH_TTS_TOKEN.length >= 32);
  assert.ok(!spawns[0].args.join(' ').includes(spawns[0].opts.env.DSH_TTS_TOKEN), 'Token must NEVER appear in argv');

  await mgr.dispose();
  assert.equal(unloadCalled, true);
  assert.deepEqual(children[0].kills, ['SIGTERM']);
  assert.equal(mgr.status().state, 'cold');
});

test('TtsRouter supports mid-call hot-swap, cloud->browser-webspeech fallback, and zero secret leaks in listEngines()', async () => {
  const redactor = new RedactionEngine();
  const secretKey = 'sk-super-secret-tts-key-99999';
  const pcmB64 = Buffer.alloc(960, 4).toString('base64');

  const router = new TtsRouter({
    redactor,
    env: { GEMINI_API_KEY: secretKey },
    localProvider: new LocalMlxTtsProvider({
      runtimeManager: new TtsRuntimeManager({
        pythonPath: '/nonexistent/python3',
        fs: { stat: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } },
        ramGuard: new RamGuard({ fetchImpl: async () => { throw new Error('offline'); } }),
      }),
    }),
    fetchImpl: async () => new Response(
      makeReadableStream([`data: ${JSON.stringify({ event_type: 'step.delta', delta: { type: 'audio', data: pcmB64 } })}\n\n`]),
      { status: 200 },
    ),
    defaultEngineId: 'fish-s3-pro', // NOT configured -> must auto-fallback!
  });

  // 1. listEngines returns configured booleans and NEVER leaks secretKey
  const catalog = await router.listEngines();
  const jsonDump = JSON.stringify(catalog);
  assert.ok(!jsonDump.includes(secretKey), 'listEngines MUST NEVER leak raw API keys');
  assert.equal(catalog.engines.find(e => e.id === 'gemini-3.8-flash-tts').configured, true);
  assert.equal(catalog.engines.find(e => e.id === 'fish-s3-pro').configured, false);
  assert.equal(catalog.engines.find(e => e.id === 'browser-webspeech').configured, true);

  // 2. Unconfigured fish-s3-pro falls back automatically to configured Gemini TTS
  const c1 = [];
  for await (const chunk of router.synthesizeClause({ text: 'Первый фрагмент.', turnId: 't1', clauseIndex: 0 })) {
    c1.push(chunk);
  }
  assert.equal(c1.length, 1);
  assert.equal(c1[0].engineId, 'gemini-3.8-flash-lite-tts');
  assert.equal(c1[0].fallbackFrom, 'fish-s3-pro');

  // 3. Mid-call hot-swap to browser-webspeech -> next clause immediately switches!
  router.setEngine('browser-webspeech');
  const c2 = [];
  for await (const chunk of router.synthesizeClause({ text: 'Второй фрагмент.', turnId: 't1', clauseIndex: 1 })) {
    c2.push(chunk);
  }
  assert.equal(c2.length, 1);
  assert.equal(c2[0].engineId, 'browser-webspeech');
  assert.equal(c2[0].format, 'webspeech_directive');

  await router.dispose();
});

// ============================================================================
// 8. End-to-End CallSessionManager & CallHttpController
// ============================================================================

test('End-to-end Dual-Brain Voice Call via CallHttpController: partials, prewarm, System 1+2, barge-in keeping Deep alive, voice switch, cancel & dispose', async () => {
  const eventBus = new ProactiveEventBus();
  const liveFrames = [];
  eventBus.subscribe(frame => liveFrames.push(frame));
  const modelRouter = new ModelRouter();
  const store = new SqliteDendremStore({ dbPath: ':memory:' });
  const dendrem = new DendremService(store);
  const botMemory = new BotMemoryService(store);
  const redactor = new RedactionEngine();

  dendrem.registerBotAccessProfile('bot_prime', { allowedCompartments: ['PUBLIC', 'INTERNAL'], isOwner: true });
  const e1 = dendrem.upsertEntity({ canonicalName: 'Postgres', entityType: 'tech', summary: 'OLTP database' }, { caller: 'user' });
  const e2 = dendrem.upsertEntity({ canonicalName: 'DuckDB', entityType: 'tech', summary: 'OLAP database' }, { caller: 'user' });
  dendrem.upsertEdge({
    fromEntityId: e1.id,
    toEntityId: e2.id,
    relation: 'compared_with',
    summaryText: 'DuckDB beats Postgres 10x on 50M analytical telemetry rows',
  }, { caller: 'user' });

  let deepRelease;
  const deepGate = new Promise(resolve => { deepRelease = resolve; });
  let fastAbortedSeen = false;
  let deepCancelledSeen = false;
  let sttPreparedModel = null;
  const sttCalls = [];

  const mockLocalVoice = {
    async prepareModel(modelId) { sttPreparedModel = modelId; return { ready: true, modelId }; },
    async transcribeCallChunk(req) {
      sttCalls.push(req);
      return {
        text: req.isPartial ? 'Сравни Postgres и DuckDB для 50M строк' : 'Сравни Postgres и DuckDB для 50M аналитических строк',
        rawText: 'raw',
        filtered: false,
        modelId: 'gigaam-dev',
        durationMs: 1200,
        latencyMs: 32,
        isPartial: Boolean(req.isPartial),
      };
    },
  };

  let fastCallCount = 0;
  const orchestrator = new DualBrainOrchestrator({
    modelRouter,
    fastInvoker: async function* ({ transcript, bargeInRecord, signal }) {
      fastCallCount += 1;
      if (fastCallCount === 1) {
        yield '{"track":"spawn_deep","deep_brief":"Compare Postgres vs DuckDB for 50M rows","lanes":["benchmarks","architecture"]}\n';
        yield 'Навскидку, для пятидесяти миллионов аналитических строк DuckDB выигрывает на порядок, ';
        yield 'а я уже запустил глубокий разбор с актуальными бенчмарками и таблицей.';
        return;
      }
      if (fastCallCount === 2) {
        // Turn 2: slow stream so we can test barge-in abort mid-flight!
        yield '{"track":"fast_only"}\n';
        yield 'Начинаю длинное объяснение архитектуры микросервисов с кучей деталей, ';
        try {
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, 400);
            t.unref?.();
            signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
          });
          yield 'которое пользователь не должен услышать до конца.';
        } catch (err) {
          fastAbortedSeen = true;
          throw err;
        }
        return;
      }
      // Turn 3: verify bargeInRecord was passed!
      assert.ok(bargeInRecord?.historyBlock?.includes('[Assistant · spoken until user interrupted]'));
      yield '{"track":"fast_only"}\n';
      yield `Понял, без лишних деталей отвечаю на: ${transcript}.`;
    },
    deepInvoker: async ({ signal, updateLane }) => {
      await updateLane('lane_1', { state: 'running', elapsedSec: 1.2 });
      try {
        await new Promise((resolve, reject) => {
          signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
          deepGate.then(resolve);
        });
      } catch (err) {
        deepCancelledSeen = true;
        throw err;
      }
      return {
        spokenAmendment: 'Бенчмарки готовы: DuckDB выполняет агрегацию за 0.4 секунды против 6.2 секунды у Postgres.',
        visualCard: {
          v: 1,
          title: 'DuckDB vs Postgres (50M rows)',
          blocks: [{ type: 'metrics', items: [{ label: 'DuckDB', value: '0.4s' }, { label: 'Postgres', value: '6.2s' }] }],
        },
        lanesSummary: '2 lanes (glm-5.4)',
      };
    },
  });

  const subsystem = createVoiceCallSubsystem({
    eventBus,
    modelRouter,
    dendrem,
    botMemory,
    redactor,
    localVoice: mockLocalVoice,
    overrides: {
      defaultTtsEngineId: 'browser-webspeech',
      orchestrator,
      env: {},
      fetchImpl: async () => { throw new Error('offline'); },
    },
  });

  // Register finite HTTP routes on mock ctx.connection.fetch
  const routes = new Map();
  const mockCtx = {
    connection: {
      fetch: {
        register(spec) {
          routes.set(spec.path, spec);
          return () => routes.delete(spec.path);
        },
      },
    },
  };
  const unregisterHttp = subsystem.register(mockCtx);
  assert.equal(routes.size, 5);

  const post = async (path, body) => {
    const res = await routes.get(path).fetch(new Request(`http://dsh.internal${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }));
    return { status: res.status, data: await res.json() };
  };
  const get = async (path) => {
    const basePath = path.split('?')[0];
    const res = await routes.get(basePath).fetch(new Request(`http://dsh.internal${path}`, { method: 'GET' }));
    return { status: res.status, data: await res.json() };
  };

  // 1. GET /engines (stat-only, zero secrets)
  const engRes = await get(CALL_API_ROUTES.ENGINES);
  assert.equal(engRes.status, 200);
  assert.equal(engRes.data.ok, true);
  assert.ok(engRes.data.engines.length >= 13);

  // 2. POST /start
  const startRes = await post(CALL_API_ROUTES.START, {
    botId: 'bot_prime',
    language: 'ru',
    ttsEngineId: 'browser-webspeech',
    sttModelId: 'gigaam-dev',
  });
  assert.equal(startRes.status, 201);
  const callId = startRes.data.call.callId;
  assert.equal(startRes.data.call.state, CALL_STATES.LISTENING);
  assert.equal(sttPreparedModel, 'gigaam-dev');

  // 3. Partial audio chunk -> invokes localVoice.transcribeCallChunk(isPartial=true) + prewarmer!
  const partialRes = await post(CALL_API_ROUTES.AUDIO_CHUNK, {
    callId,
    turnId: 'turn_1',
    seq: 1,
    isPartial: true,
    audioBase64: 'UklGRg==',
  });
  assert.equal(partialRes.status, 200);
  assert.equal(partialRes.data.isPartial, true);
  assert.equal(partialRes.data.prewarmTriggered, true);
  assert.equal(sttCalls[0].coalesceKey, `call:${callId}:partial`);

  // 4. Final audio chunk -> System 1 streams clauses + TTS + spawns async System 2!
  const finalRes = await post(CALL_API_ROUTES.AUDIO_CHUNK, {
    callId,
    turnId: 'turn_1',
    seq: 2,
    isPartial: false,
    audioBase64: 'UklGRg==',
  });
  assert.equal(finalRes.status, 200);
  assert.equal(finalRes.data.deepSpawned, true);
  assert.equal(finalRes.data.prewarmCacheHit, true);
  assert.equal(finalRes.data.prewarmDeltaFetched, true); // "аналитических" was a new delta word in final
  assert.ok(finalRes.data.clausesCount >= 1);

  // 5. Turn 2 + mid-sentence Barge-In: aborts System 1 + TTS immediately while KEEPING System 2 alive!
  const turn2Promise = subsystem.callManager.handleAudioChunk({
    callId,
    turnId: 'turn_2',
    isPartial: false,
    text: 'Расскажи про архитектуру микросервисов',
  });

  // Give System 1 a brief tick to emit first delta and enter the 400ms wait
  await new Promise(r => setTimeout(r, 25));

  const bargeRes = await post(CALL_API_ROUTES.CONTROL, {
    callId,
    action: 'barge_in',
    turnId: 'turn_2',
    spokenCharOffset: 30,
  });
  assert.equal(bargeRes.status, 200);
  assert.equal(bargeRes.data.deepKeptRunning, true, 'Normal barge-in MUST keep System 2 running!');
  assert.ok(bargeRes.data.record.historyBlock.includes('[Assistant · spoken until user interrupted]'));

  const turn2Res = await turn2Promise;
  assert.equal(turn2Res.aborted, true);
  assert.equal(fastAbortedSeen, true);
  assert.equal(deepCancelledSeen, false);

  // Release System 2 -> publishes dsh-visual card (`call.deep.card`)!
  deepRelease();
  await new Promise(r => setTimeout(r, 30));

  const eventsAfterDeep = liveFrames;
  assert.equal(eventBus.eventsSince(0).some(e => e.type === 'call.tts.chunk'), false);
  const eventTypes = new Set(eventsAfterDeep.map(e => e.type));
  assert.ok(eventTypes.has('call.started'));
  assert.ok(eventTypes.has('call.state'));
  assert.ok(eventTypes.has('call.transcript.partial'));
  assert.ok(eventTypes.has('call.transcript.final'));
  assert.ok(eventTypes.has('call.fast.delta'));
  assert.ok(eventTypes.has('call.tts.chunk'));
  assert.ok(eventTypes.has('call.deep.status'));
  assert.ok(eventTypes.has('call.deep.card'));
  assert.ok(eventTypes.has('call.barge_in_ack'));

  // 6. Turn 3 receives exact barge-in record from Turn 2
  const turn3Res = await post(CALL_API_ROUTES.AUDIO_CHUNK, {
    callId,
    isPartial: false,
    text: 'Давай короче, только про кэширование',
  });
  assert.equal(turn3Res.status, 200);

  // 7. Live natural-language voice switch ("переключись на GLM")
  const switchVoiceCmd = await post(CALL_API_ROUTES.AUDIO_CHUNK, {
    callId,
    isPartial: false,
    text: 'переключись на GLM',
  });
  assert.equal(switchVoiceCmd.status, 200);
  assert.equal(switchVoiceCmd.data.switchedBrain, true);
  assert.equal(switchVoiceCmd.data.deepBrain.model, 'glm-5.4');

  // 8. Control actions: mute, hold, toggle_deep_auto, switch_voice, state, hangup
  assert.equal((await post(CALL_API_ROUTES.CONTROL, { callId, action: 'mute', muted: true })).data.muted, true);
  assert.equal((await post(CALL_API_ROUTES.CONTROL, { callId, action: 'hold', held: true })).data.state, CALL_STATES.HOLD);
  assert.equal((await post(CALL_API_ROUTES.CONTROL, { callId, action: 'hold', held: false })).data.state, CALL_STATES.LISTENING);
  assert.equal((await post(CALL_API_ROUTES.CONTROL, { callId, action: 'toggle_deep_auto', autoDeep: false })).data.autoDeep, false);

  const stateRes = await get(`${CALL_API_ROUTES.STATE}?callId=${encodeURIComponent(callId)}`);
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.data.call.callId, callId);

  const hangupRes = await post(CALL_API_ROUTES.CONTROL, { callId, action: 'hangup' });
  assert.equal(hangupRes.status, 200);
  assert.equal(hangupRes.data.state, CALL_STATES.ENDED);

  const finalEventTypes = new Set(eventBus.eventsSince(0).map(e => e.type));
  assert.ok(finalEventTypes.has('call.config.updated'));
  assert.ok(finalEventTypes.has('call.ended'));

  unregisterHttp();
  assert.equal(routes.size, 0);
  await subsystem.dispose();
  store.close();
});

test('Explicit voice cancel ("отмена") aborts active System 2 Deep track and "включи локальную модель" switches to free_only', async () => {
  const eventBus = new ProactiveEventBus();
  const modelRouter = new ModelRouter();
  let deepAborted = false;

  const orchestrator = new DualBrainOrchestrator({
    modelRouter,
    fastInvoker: async function* () {
      yield '{"track":"spawn_deep","deep_brief":"Long research","lanes":["research"]}\n';
      yield 'Запустил долгий разбор, скоро вернусь с ответом.';
    },
    deepInvoker: async ({ signal }) => {
      await new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          deepAborted = true;
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    },
  });

  const manager = new CallSessionManager({
    eventBus,
    modelRouter,
    orchestrator,
    ttsRouter: new TtsRouter({ defaultEngineId: 'browser-webspeech', env: {} }),
  });

  const started = await manager.startCall({ botId: 'bot_prime', ttsEngineId: 'browser-webspeech' });
  const turn1 = await manager.handleAudioChunk({
    callId: started.callId,
    text: 'Сравни архитектуру пяти очередей сообщений',
    isPartial: false,
  });
  assert.equal(turn1.deepSpawned, true);

  // User explicitly says "отмена" -> cancels running System 2!
  const cancelRes = await manager.handleAudioChunk({
    callId: started.callId,
    text: 'отмена',
    isPartial: false,
  });
  assert.equal(cancelRes.cancelledDeep, true);
  await turn1.deepPromise;
  assert.equal(deepAborted, true);

  // User says "включи локальную модель" -> switches routing policy to free_only (Ollama)!
  const localSwitch = await manager.handleAudioChunk({
    callId: started.callId,
    text: 'включи локальную модель',
    isPartial: false,
  });
  assert.equal(localSwitch.switchedBrain, true);
  assert.equal(localSwitch.routingPolicy.billingPolicy, 'free_only');
  assert.equal(localSwitch.fastBrain.provider, 'ollama');

  await manager.dispose();
});

test('Voice Call v2: Local MLX VoiceDesign catalog, 429 cooldown meta, System-2 tool worker routing, and persistent Call Summary Card', async () => {
  // 1. Local Apple Silicon MLX engines present in catalog
  const ids = new Set(TTS_CATALOG.map(e => e.id));
  assert.ok(ids.has('local-qwen3-tts-voicedesign'));
  assert.ok(ids.has('local-voxcpm2'));

  // 2. TtsRouter 429 cooldown + transparent fallback metadata
  let geminiCalls = 0;
  const router429 = new TtsRouter({
    env: { GOOGLE_API_KEY: 'gm-test-429' },
    defaultEngineId: 'gemini-3.8-flash-tts',
    localProvider: new LocalMlxTtsProvider({
      runtimeManager: new TtsRuntimeManager({
        pythonPath: '/nonexistent/python3',
        fs: { stat: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } },
        ramGuard: new RamGuard({ fetchImpl: async () => { throw new Error('offline'); } }),
      }),
    }),
    fetchImpl: async () => {
      geminiCalls += 1;
      return new Response('Rate limit exceeded (429)', { status: 429 });
    },
  });

  const chunks429 = [];
  for await (const ch of router429.synthesizeClause({ text: 'Проверка 429 фоллбэка.', turnId: 't_429', clauseIndex: 0 })) {
    chunks429.push(ch);
  }
  assert.equal(chunks429.length, 1);
  assert.equal(chunks429[0].engineId, 'browser-webspeech');
  assert.equal(chunks429[0].fallbackFrom, 'gemini-3.8-flash-tts');
  assert.ok(geminiCalls >= 1);
  const meta = router429.getLastRuntimeMeta();
  assert.equal(meta.actualEngineId, 'browser-webspeech');
  assert.equal(meta.fallbackFrom, 'gemini-3.8-flash-tts');
  assert.match(String(meta.fallbackReason || ''), /429|quota|rate/i);
  await router429.dispose();

  // 3. ControlHeaderStreamParser parses track: "action" + needs_tools: true
  const actionParser = new ControlHeaderStreamParser();
  const parsed = actionParser.push('{"track":"action","needs_tools":true,"deep_brief":"Message friend in Telegram"}\nСекунду, открываю Telegram.\n');
  assert.equal(parsed.controlReady, true);
  assert.equal(parsed.control.track, 'action');
  assert.equal(parsed.control.needs_tools, true);

  // 4. System 2 tool-enabled subagent invocation + Call Summary Card persistence on endCall()
  const eventBus = new ProactiveEventBus();
  const modelRouter = new ModelRouter();
  const savedCalls = [];
  const savedChatMessages = [];
  let workerCalled = false;

  const mockRepository = {
    async getBot(id) {
      return { id, name: 'Prime', role: 'chief_meta', governance: { budgets:{ maxWallClockMs:42000 } }, capabilities: { mcpServers: ['telegram', 'github'] } };
    },
    async saveCallRecord(rec) {
      savedCalls.push(rec);
      return rec;
    },
    async appendChatMessage(msg) {
      savedChatMessages.push(msg);
      return msg;
    },
  };

  const mockBotRunner = {
    jobsAnchor: {
      async admit(_id, { runFn, maxWallClockMs }) {
        assert.equal(maxWallClockMs, 42000);
        return runFn({ parent: { id: 'anchor_call_1' }, signal: new AbortController().signal });
      },
    },
    async invokeIsolatedWorker({ prompt }) {
      workerCalled = true;
      assert.match(prompt, /Telegram/i);
      return {
        text: 'Отправил сообщение другу в Telegram через подключённый MCP.',
        tokensIn: 120,
        tokensOut: 40,
      };
    },
  };

  let seenSelfAwareness = false;
  const orchestrator = new DualBrainOrchestrator({
    modelRouter,
    botRunner: mockBotRunner,
    servicesRef: { repository: mockRepository },
    fastInvoker: async function* ({ systemPrompt }) {
      if (systemPrompt && systemPrompt.includes('LIVE RUNTIME SELF-AWARENESS')) seenSelfAwareness = true;
      yield '{"track":"spawn_deep","needs_tools":true,"deep_brief":"Send message via Telegram MCP","lanes":["telegram"]}\n';
      yield 'Секунду, сейчас свяжусь с Telegram и выполню задачу.';
    },
  });

  const manager = new CallSessionManager({
    eventBus,
    modelRouter,
    orchestrator,
    botRunner: mockBotRunner,
    servicesRef: { repository: mockRepository },
    ttsRouter: new TtsRouter({ defaultEngineId: 'browser-webspeech', env: {} }),
  });

  const started = await manager.startCall({ botId: 'bot_prime', ttsEngineId: 'browser-webspeech' });
  const turn = await manager.handleAudioChunk({
    callId: started.callId,
    text: 'Напиши другу в Telegram что я скоро буду',
    isPartial: false,
  });
  assert.equal(seenSelfAwareness, true, 'System 1 must receive runtime selfAwarenessPrompt');
  assert.equal(turn.deepSpawned, true, 'Tool/Telegram intent must spawn tool-enabled System 2');
  await turn.deepPromise;
  assert.equal(workerCalled, true, 'System 2 must invoke real DSH tool-enabled worker');

  const ended = await manager.endCall(started.callId, { reason: 'user_hangup' });
  assert.equal(ended.state, CALL_STATES.ENDED);
  assert.equal(savedCalls.length, 1, 'Call record must be persisted to repository');
  assert.ok(savedCalls[0].summary.length > 5, 'Call record must contain auto-generated summary');
  assert.equal(savedChatMessages.length, 1, 'Call summary card must be appended to bot chat_messages');
  assert.equal(savedChatMessages[0].role, 'call_summary');
  assert.equal(savedChatMessages[0].callId, started.callId);

  await manager.dispose();
});

test('Voice Call v3 regressions: no voice-topic false model switch, phantom filler filter, 0-turn call skip, fast-track failover & live lane heartbeat', async () => {
  const { isLikelyCallPhantomTranscript } = await import('../core/voice-call/index.js');
  const { parseSwitchIntent } = await import('../core/execution/model-router.js');

  // 1. Talking about "локальный голос" MUST NOT switch LLM to Ollama/free_only
  assert.equal(parseSwitchIntent('У тебя локальный голос какой-то непонятный').action, 'unknown');
  assert.equal(parseSwitchIntent('Локальная озвучка звучит странно').action, 'unknown');
  assert.equal(parseSwitchIntent('включи локальную модель').policy, 'free_only');

  // 2. Phantom transcript filter suppresses low-energy / echo-window fillers, keeps real speech
  assert.equal(isLikelyCallPhantomTranscript('Спасибо.', { rmsDb: -41, audioSeconds: 0.9 }), true);
  assert.equal(isLikelyCallPhantomTranscript('Mm-hmm.', { sinceBotStoppedMs: 600, audioSeconds: 1.0 }), true);
  assert.equal(isLikelyCallPhantomTranscript('Окей.', { audioSeconds: 0.7 }), true);
  assert.equal(isLikelyCallPhantomTranscript('Проверь мои сообщения в Telegram', { rmsDb: -22, audioSeconds: 2.1 }), false);

  // 3. End-to-end: voice-topic comment does NOT swap model, 0-turn call skips empty summary card, and fast failover prevents silence
  const eventBus = new ProactiveEventBus();
  const modelRouter = new ModelRouter();
  const savedCalls = [];
  const savedChat = [];
  const mockRepository = {
    async getBot(id) { return { id, name: 'Prime', role: 'chief_meta', capabilities: { mcpServers: ['telegram'] } }; },
    async saveCallRecord(rec) { savedCalls.push(rec); return rec; },
    async appendChatMessage(msg) { savedChat.push(msg); return msg; },
  };

  // 3a. 0-turn call MUST NOT persist an empty call card
  const zeroManager = new CallSessionManager({
    eventBus,
    modelRouter,
    servicesRef: { repository: mockRepository },
    ttsRouter: new TtsRouter({ defaultEngineId: 'browser-webspeech', env: {} }),
  });
  const zeroStarted = await zeroManager.startCall({ botId: 'bot_prime', ttsEngineId: 'browser-webspeech' });
  await zeroManager.endCall(zeroStarted.callId, { reason: 'user_hangup' });
  assert.equal(savedCalls.length, 0, '0-turn call must NOT persist an empty call record');
  assert.equal(savedChat.length, 0, '0-turn call must NOT append an empty call summary card');
  await zeroManager.dispose();

  // 3b. Fast-track failover prevents silence when primary route (e.g. cold Ollama) throws
  let prepareAttempts = 0;
  const mockLlmCtx = {
    llm: {
      async prepareCall(config) {
        prepareAttempts += 1;
        if (config.provider === 'ollama') {
          throw new Error('Ollama model not loaded');
        }
        return {
          config,
          async *stream() {
            yield { type: 'text-delta', text: '{"track":"fast_only"}\n' };
            yield { type: 'text-delta', text: 'Слышу тебя отлично, продолжаю на быстром маршруте.' };
          },
        };
      },
    },
  };
  const failoverOrch = new DualBrainOrchestrator({ ctx: mockLlmCtx, modelRouter });
  const fastResult = await failoverOrch.runFastTurn({
    callId: 'c_failover',
    turnId: 't_failover',
    transcript: 'Почему голос странный?',
    fastOverride: { provider: 'ollama', model: 'qwen3.5:4b' },
    callSession: {
      callId: 'c_failover',
      botId: 'bot_prime',
      botName: 'Prime',
      language: 'ru',
    },
    onClause: async () => {},
  });
  assert.ok(prepareAttempts >= 2, 'Should fail over from broken Ollama route to direct-HTTP subscription route');
  assert.match(fastResult.spokenText, /Слышу тебя отлично/);

  // 3c. Deep track emits startedAtMs on status events
  const laneEvents = [];
  const tickOrch = new DualBrainOrchestrator({
    modelRouter,
    deepInvoker: async ({ updateLane }) => {
      await updateLane('lane_1', { state: 'running' });
      return { spokenAmendment: 'Готово.' };
    },
  });
  await tickOrch.runDeepTrack({
    callId: 'c_tick',
    turnId: 't_tick',
    transcript: 'Сравни два подхода',
    deepBrief: 'Compare approaches',
    lanes: ['benchmarks'],
    onStatus: ev => laneEvents.push(ev),
  });
  assert.ok(laneEvents.length >= 2);
  assert.ok(Number.isFinite(laneEvents[0].lanes[0].startedAtMs), 'Deep lane must include startedAtMs for live client timer');
});
