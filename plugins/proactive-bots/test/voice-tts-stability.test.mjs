import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TtsRouter } from '../core/voice-call/tts/tts-router.js';
import { TtsRuntimeManager } from '../core/voice-call/tts/tts-runtime-manager.js';

const cloud = 'openai-gpt-4o-mini-tts';
const browser = 'browser-webspeech';
const local = 'local-qwen3-tts-0.6b';
const yandex = 'yandex-speechkit-v3';
const gemini = 'gemini-3.8-flash-tts';
const pcm = { audioBase64: 'AQI=', format: 'pcm16' };
const collect = stream => Array.fromAsync(stream);
const speak = (router, options) => collect(router.synthesizeClause({ callId: 'c', text: 'Тест.', ...options }));

function live(options = {}) {
  const router = new TtsRouter({
    defaultEngineId: cloud, defaultVoice: 'echo', env: {},
    ramGuard: { check: async () => ({ allowed: true }) },
    localProvider: { isAvailable: async () => false, status: () => ({}) },
    ...options,
  }).forCall();
  return router;
}

test('first PCM pins the primary across clauses, transient failures, and explicit mid-call changes', async () => {
  const seen = [];
  const router = live({ cloudProvider: {
    async *synthesizeStream({ voice, engineId }) {
      seen.push([voice, engineId]);
      if (seen.length === 2) throw Error('unavailable');
      yield pcm;
    },
  } });
  const first = router.synthesizeClause({ callId: 'c', text: 'Первая.' });
  assert.equal((await first.next()).value.voice, 'echo');
  assert.equal(router.hasVoiceOutput('c'), true);
  await first.return();
  assert.equal(router.setCallFallback('c', { fallbackEngineId: browser }), null);
  await assert.rejects(speak(router, { voice: 'coral' }), /unavailable/);
  const [next] = await speak(router, { engineId: browser, turnId: 'new', language: 'en' });
  assert.equal(next.voice, 'echo');
  assert.deepEqual(seen, Array(3).fill(['echo', cloud]));
  router.setEngine(browser, { callId: 'c', voice: 'Milena (Premium)', language: 'ru' });
  assert.equal(router.hasVoiceOutput('c'), false);
  const [directive] = await speak(router, { language: 'en' });
  assert.equal(directive.voice, 'Milena (Premium)');
  assert.equal(directive.voiceExplicit, true);
  assert.equal(directive.callLanguage, 'ru');
  assert.equal(directive.lang, 'ru-RU');
});

test('local fallback pins on its first chunk even when the stream then fails', async () => {
  let tries = 0;
  const router = live({
    cloudProvider: { async *synthesizeStream() { tries++; yield {}; yield { audioBase64: '!!!' }; } },
    localProvider: {
      isAvailable: async id => id === local,
      async *synthesizeStream({ voice }) { yield { ...pcm, voice }; throw Error('cut'); },
    },
  });
  const stream = router.synthesizeClause({ callId: 'c', text: 'Тест.' });
  const { value } = await stream.next();
  assert.equal(value.engineId, local);
  assert.equal(value.voice, 'Ryan');
  assert.equal(router.getCallFallback('c').fallbackEngineId, local);
  await assert.rejects(stream.next(), /cut/);
  router.localProvider.isAvailable = async () => false;
  await assert.rejects(speak(router, { turnId: 'later' }), /unavailable/);
  assert.equal(tries, 1);
  assert.equal(router.getLastRuntimeMeta().actualEngineId, local);
});

test('automatic browser voice keeps call language and never changes after a failed playback receipt', async () => {
  const router = live();
  router.setEngine(cloud, { voice: 'echo', language: 'ru', callId: 'c' });
  const [first] = await speak(router, { language: 'en' });
  assert.equal(first.engineId, browser);
  assert.equal(first.voiceExplicit, false);
  assert.equal(first.localOnly, true);
  assert.equal(first.voice, 'Yuri');
  assert.equal(first.lang, 'ru-RU');
  const [second] = await speak(router, { voice: 'coral', language: 'ru' });
  assert.equal(second.voice, first.voice);
  router.failedEngines.add(browser);
  router.localProvider.isAvailable = async () => true;
  await assert.rejects(speak(router), /unavailable/);
});

test('free-only auto selection, list, prewarm, and SpeechKit synthesis avoid all cloud credentials and requests', async () => {
  let probes = 0;
  const router = live({
    credentials: { resolve: async () => { probes++; return null; } },
    fetchImpl: async () => { probes++; throw new Error('unexpected network'); },
  });
  router.localOnly = true;
  assert.equal(await router.resolveBestAvailableEngine(cloud), browser);
  assert.equal((await router.prewarm(cloud)).fallbackEngineId, browser);
  const catalog = await router.listEngines();
  assert.equal(catalog.engines.some(e => e.location === 'cloud' && e.available), false);
  const [first] = await speak(router, { engineId: yandex, clauseIndex: 1 });
  assert.equal(first.engineId, browser);
  assert.equal(first.localOnly, true);
  assert.equal(probes, 0);
});

test('a later free-only restriction never silently replaces a pinned cloud voice', async () => {
  let attempts = 0;
  const router = live({ cloudProvider: { async *synthesizeStream() { attempts++; yield pcm; } } });
  await speak(router);
  router.localOnly = true;
  await assert.rejects(speak(router), /disabled/);
  assert.equal(attempts, 1);
});

test('a stalled request times out before first playable audio and aborts its provider', { timeout: 1000 }, async () => {
  let request;
  const router = live({ firstAudioTimeoutMs: 20, cloudProvider: {
    async *synthesizeStream({ signal }) {
      request = signal;
      yield { metadata: true };
      await new Promise(() => {});
    },
  } });
  const [first] = await speak(router);
  assert.equal(first.engineId, browser);
  assert.equal(request.aborted, true);
});

test('barge-in is not an engine failure and cannot trigger fallback', async () => {
  const controller = new AbortController();
  const router = live({ cloudProvider: {
    async *synthesizeStream() { controller.abort(); yield pcm; },
  } });
  await assert.rejects(speak(router, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(router.hasVoiceOutput('c'), false);
  assert.equal(router.failedEngines.size, 0);
});

test('a suspended old request cannot repin the previous selection after a manual switch', async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const router = live({ cloudProvider: {
    async *synthesizeStream() { started.resolve(); await release.promise; yield pcm; },
  } });
  const previous = speak(router);
  await started.promise;
  router.setEngine(browser, { voice: 'Milena', callId: 'c' });
  release.resolve();
  assert.deepEqual(await previous, []);
  assert.equal((await speak(router))[0].voice, 'Milena');
});

test('live SpeechKit speaks first phrase immediately, batches the tail with exact offsets and discards interrupted turns', async () => {
  const sent = [];
  const router = live({ defaultEngineId: yandex, defaultVoice: 'filipp', cloudProvider: {
    async *synthesizeStream({ text, voice }) { sent.push([text, voice]); yield pcm; },
  } });
  assert.equal((await speak(router, { text: 'Первая.' })).length, 1);
  assert.deepEqual(await speak(router, { text: 'Вторая.', clauseIndex: 1, charStart: 8, charEnd: 15 }), []);
  assert.deepEqual(await speak(router, { text: 'Третья.', clauseIndex: 2, charStart: 16, charEnd: 23 }), []);
  const [tail] = await collect(router.finalizeTurn({ callId: 'c' }));
  assert.deepEqual([tail.charStart, tail.charEnd, tail.clauseIndex, tail.isFinal], [8, 23, 2, true]);
  assert.deepEqual(sent, [['Первая.', 'filipp'], ['Вторая. Третья.', 'filipp']]);
  assert.deepEqual(await collect(router.finalizeTurn({ callId: 'c' })), []);
  // A filtered-out first clause can leave a nonzero starting index.
  assert.equal((await speak(router, { turnId: 'cut', clauseIndex: 1 })).length, 1);
  assert.deepEqual(await speak(router, { turnId: 'cut', clauseIndex: 2 }), []);
  router.discardTurn('c', 'cut');
  assert.deepEqual(await collect(router.finalizeTurn({ callId: 'c', turnId: 'cut' })), []);
  assert.equal(router.hasVoiceOutput('c'), true);
});

test('SpeechKit coalescing cannot delay a previously chosen fallback', async () => {
  const router = live({ defaultEngineId: yandex, defaultVoice: 'alena' });
  const [first] = await speak(router);
  const [second] = await speak(router, { clauseIndex: 1 });
  assert.equal(first.engineId, browser);
  assert.equal(second.engineId, browser);
  assert.equal(second.voice, 'Milena');
});

test('Gemini terminal SSE on an open connection finishes once, subsequent errors cannot retry a different model', { timeout: 1000 }, async () => {
  const models = [];
  let cancelled = false;
  const router = live({ defaultEngineId: gemini, env: { GEMINI_API_KEY: 'synthetic' },
    fetchImpl: async (_url, init) => {
      models.push(JSON.parse(init.body).model);
      if (models.length > 1) return new Response('unavailable', { status: 503 });
      const audio = { type: 'audio', data: pcm.audioBase64 };
      return new Response(new ReadableStream({
        start(controller) {
          for (const event of [{ delta: audio }, { interaction: { outputs: [audio] } }]) {
            controller.enqueue(Buffer.from('data: ' + JSON.stringify(event) + '\n\n'));
          }
          controller.enqueue(Buffer.from('data: [DONE]\n\n'));
        },
        cancel() { cancelled = true; },
      }));
    },
  });
  assert.equal((await speak(router)).length, 1);
  assert.equal(cancelled, true);
  await assert.rejects(speak(router), /503/);
  assert.deepEqual(models, [gemini, gemini]);
});

test('offline health checks for cached weights even with custom Python', async () => {
  const runtime = new TtsRuntimeManager({
    pythonPath: '/synthetic/python3', scriptPath: '/synthetic/script',
    fs: {
      stat: async path => {
        if (!path.startsWith('/synthetic/')) throw Error('no cache');
        return { isFile: () => true, mode: 0o755, size: 12 };
      },
      readdir: async () => [],
    },
  });
  for (const id of [local, 'local-silero-v5']) assert.equal((await runtime.health(id)).ready, false);
});

test('offline Silero cannot fetch from torch.hub and a shared sidecar rejects a mismatched model', () => {
  const path = fileURLToPath(new URL('../core/voice-call/tts/sidecars/mlx_tts_server.py', import.meta.url));
  execFileSync('python3', ['-I', '-B', '-S', '-c', `
import runpy, sys, types
mod = runpy.run_path(sys.argv[1])
sys.modules['torch'] = types.SimpleNamespace(set_num_threads=lambda n: None)
try:
    mod['load_model']({'backend':'silero-v5', 'localFilesOnly':True})
    raise AssertionError('unexpected load')
except RuntimeError as err:
    assert 'offline weights unavailable' in str(err)
mod['STATE'].update(model=object(), backend='mlx-audio', model_id='other')
try:
    list(mod['iter_synthesize_pcm16']({'modelId':'requested', 'text':'test'}))
    raise AssertionError('expected rejection')
except RuntimeError as err:
    assert 'changed' in str(err)
`, path], { timeout: 5000 });
});

test('one first-audio timeout covers local discovery, including adapters that do not honor abort', { timeout: 1000 }, async () => {
  let checks = 0;
  const router = live({
    firstAudioTimeoutMs: 20,
    localProvider: { isAvailable: async () => { checks++; return new Promise(() => {}); } },
  });
  assert.equal((await speak(router))[0].engineId, browser);
  assert.equal(checks, 1);
});

test('late warmup cannot override the speaker after a completed fallback', async () => {
  const started = Promise.withResolvers();
  const warming = Promise.withResolvers();
  const router = live({
    defaultEngineId: local,
    localProvider: {
      isAvailable: async id => id === local,
      prepare: async () => { started.resolve(); return warming.promise; },
      async *synthesizeStream() { throw Error('unavailable'); },
    },
  });
  const result = router.prewarm(local);
  await started.promise;
  assert.equal((await speak(router))[0].engineId, browser);
  warming.resolve({});
  assert.equal((await result).ready, true);
  assert.equal(router.getLastRuntimeMeta().actualEngineId, browser);
  assert.equal((await speak(router))[0].engineId, browser);
});

test('mismatched audio in a running stream is rejected before the second voice is emitted', async () => {
  const router = live({ cloudProvider: {
    async *synthesizeStream() { yield { ...pcm, voice: 'echo' }; yield { ...pcm, voice: 'coral' }; },
  } });
  const stream = router.synthesizeClause({ callId: 'c', text: 'Тест.' });
  assert.equal((await stream.next()).value.voice, 'echo');
  await assert.rejects(stream.next(), /changed voice/);
  assert.equal(router.getLastRuntimeMeta().voice, 'echo');
});

test('missing weights never start the local runtime and a wrong HTTP payload never becomes PCM', async () => {
  let spawned = false;
  const router = live({
    env: { OPENAI_API_KEY: 'synthetic' },
    localProvider: {
      isAvailable: async () => false,
      prepare: async () => { spawned = true; },
    },
    fetchImpl: async () => Response.json({ error: 'bad response' }),
  });
  assert.equal((await router.prewarm(local)).ready, false);
  assert.equal(spawned, false);
  assert.equal((await speak(router))[0].engineId, browser);
});

test('switching to local-only while resolving credentials cancels the queued cloud request', async () => {
  const started = Promise.withResolvers();
  const key = Promise.withResolvers();
  let requests = 0;
  const router = live({
    credentials: { resolve: async () => { started.resolve(); return key.promise; } },
    fetchImpl: async () => { requests++; return new Response(Buffer.from([0, 1])); },
  });
  const result = speak(router);
  await started.promise;
  router.localOnly = true;
  key.resolve('synthetic');
  const [directive] = await result;
  assert.equal(directive.engineId, browser);
  assert.equal(directive.localOnly, true);
  assert.equal(requests, 0);
});

test('aborted offline startup cleans up the child and forwards only permitted environment fields', async t => {
  const { EventEmitter } = await import('node:events');
  const controller = new AbortController();
  const child = new EventEmitter();
  let stopped = false;
  child.kill = () => { stopped = true; queueMicrotask(() => child.emit('close', 0)); };
  const runtime = new TtsRuntimeManager({
    ramGuard: { check: async () => ({ allowed: true }) },
    pythonPath: '/synthetic/python3',
    fs: { stat: async () => ({ isFile: () => true, mode: 0o755, size: 12 }) },
    allocatePort: async () => 0,
    spawn: (_path, _args, { env }) => {
      assert.equal(env.HF_HUB_OFFLINE, '1');
      assert.equal(Object.hasOwn(env, 'DSH_TEST_TTS_PRIVATE_MARKER'), false);
      return child;
    },
    fetchImpl: async url => {
      if (url.endsWith('/health')) {
        controller.abort();
        throw new Error('aborted');
      }
      return Response.json({ ok: true });
    },
  });
  t.after(() => runtime.dispose());
  process.env.DSH_TEST_TTS_PRIVATE_MARKER = 'synthetic';
  try {
    await assert.rejects(runtime.prepare(local, controller.signal), { code: 'ABORTED' });
  } finally {
    delete process.env.DSH_TEST_TTS_PRIVATE_MARKER;
  }
  assert.equal(stopped, true);
  assert.equal(runtime.status().state, 'cold');
});
