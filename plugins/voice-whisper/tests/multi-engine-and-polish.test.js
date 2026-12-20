import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeWithEntries,
  safeTerm,
  buildWhisperPrompt,
  buildChatContextSnippet,
  buildPostProcessMessages,
  validatePolishedOutput
} from '../core/index.js';
import { RuntimeManager } from '../runtime/runtime-manager.js';
import { LocalLlmRuntime } from '../runtime/llm-runtime.js';
import { createVoiceService } from '../runtime/service.js';
import { createAnalyzer } from '../runtime/analyzer.js';
import { encodeWave } from '../runtime/browser.js';

const wavBytes = () => Buffer.from(encodeWave(new Float32Array(1600)));

test('normalization supports alphanumeric version terms (v2/v3/v4, Qwen3, S3, K8s) while protecting pure numbers and paths', () => {
  const mk = (id, canonical, aliases) => ({
    id, canonical, aliases, kind: 'correction', status: 'confirmed', scope: { global: true }, sourceRefs: []
  });
  const entries = [
    mk('1', 'GigaAM-v4', ['GigaAM-V4', 'Gigam-v4']),
    mk('2', 'GigaAM Multilingual-v2', ['Gigamultilingual-v2', 'Giga AM Multilingual-V2']),
    mk('3', 'Whisper Large v3', ['Visper Large V3']),
    mk('4', 'Qwen3', ['Квен3', 'квен 3']),
    mk('5', 'S3', ['эс3']),
    mk('6', 'Amount', ['2026']) // pure digits must stay unsafe
  ];
  assert.equal(safeTerm('GigaAM-v4'), true);
  assert.equal(safeTerm('Qwen3'), true);
  assert.equal(safeTerm('2026'), false);

  const input = 'Поставил Gigam-v4, Gigamultilingual-v2, Visper Large V3 и Квен3 для эс3 в 2026 году: /tmp/Gigam-v4 `Gigam-v4` https://example.com/Gigam-v4';
  const out = normalizeWithEntries(input, entries, {});
  assert.equal(
    out.text,
    'Поставил GigaAM-v4, GigaAM Multilingual-v2, Whisper Large v3 и Qwen3 для S3 в 2026 году: /tmp/Gigam-v4 `Gigam-v4` https://example.com/Gigam-v4'
  );
  assert.equal(out.replacements.length, 5);
});

test('buildWhisperPrompt truncates context on word boundary and deduplicates terms case-insensitively', () => {
  const prompt = buildWhisperPrompt({
    contexts: ['Очень длинный контекст разработки локальной диктовки'],
    terms: ['DeepSeek', 'deepseek', 'Parakeet Ultra', 'GigaAM-v4'],
    previousText: 'хвост предыдущего сегмента',
    limits: { maxChars: 220, contextChars: 36, tailChars: 40, maxTerms: 10 }
  });
  assert.ok(!prompt.includes('deepseek'));
  assert.ok(prompt.includes('DeepSeek, Parakeet Ultra, GigaAM-v4.'));
  assert.ok(prompt.includes('хвост предыдущего сегмента'));
});

test('RuntimeManager enforces single active runtime, unloads previous on switch, handles fallback and idle unload', async () => {
  const events = [];
  const mkAdapter = (id, { failTranscribe = false } = {}) => ({
    id,
    state: 'cold',
    loaded: null,
    status() { return { adapterId: id, state: this.state, modelId: this.loaded, pid: this.state === 'warm' ? 12345 : null, lastError: null }; },
    async health() { return { ready: true, warmAvailable: true }; },
    async prepare(model) { events.push(`prepare:${id}:${model.id}`); this.state = 'warm'; this.loaded = model.id; },
    async transcribe(job, model) {
      events.push(`transcribe:${id}:${model.id}`);
      if (failTranscribe) throw new Error('synthetic sidecar crash');
      this.state = 'warm'; this.loaded = model.id;
      return { text: `from-${model.id}`, audioSeconds: job.audioSeconds, inferenceSeconds: 0.05, adapterId: id, modelId: model.id };
    },
    async unload() { if (this.state !== 'cold') events.push(`unload:${id}`); this.state = 'cold'; this.loaded = null; }
  });

  const whisper = mkAdapter('whisper-server');
  const mlx = mkAdapter('mlx-sidecar');
  const broken = mkAdapter('gigaam-sidecar', { failTranscribe: true });
  const catalog = [
    { id: 'whisper-turbo', name: 'Whisper', family: 'whisper', adapter: 'whisper-server', installed: true },
    { id: 'parakeet-ultra', name: 'Parakeet', family: 'parakeet', adapter: 'mlx-sidecar', installed: true },
    { id: 'gigaam-v2', name: 'GigaAM', family: 'gigaam', adapter: 'gigaam-sidecar', installed: true }
  ];

  const mgr = new RuntimeManager({
    catalog,
    discover: async list => list,
    adapters: new Map([['whisper-server', whisper], ['mlx-sidecar', mlx], ['gigaam-sidecar', broken]]),
    readMemoryMb: async () => 1400,
    idleUnloadMs: 0
  });

  // Prepare Whisper -> switch to Parakeet -> Whisper must unload first!
  await mgr.prepare('whisper-turbo');
  assert.equal((await mgr.runtimeStatus()).ramMb, 1400);
  await mgr.prepare('parakeet-ultra');
  assert.deepEqual(events.slice(0, 3), ['prepare:whisper-server:whisper-turbo', 'unload:whisper-server', 'prepare:mlx-sidecar:parakeet-ultra']);
  assert.equal(whisper.state, 'cold');
  assert.equal(mlx.state, 'warm');

  // Transcribing with broken GigaAM automatically unloads MLX and falls back to whisper-turbo
  const res = await mgr.transcribe({ audio: wavBytes(), modelId: 'gigaam-v2', language: 'ru' });
  assert.equal(res.text, 'from-whisper-turbo');
  assert.equal(res.fallbackFrom, 'gigaam-v2');

  await mgr.dispose();
  assert.equal(whisper.state, 'cold');
  assert.equal(mlx.state, 'cold');
});

test('PostProcessor builds safe prompts, redacts chat context, and blocks assistant replies or hallucinations', () => {
  const snippet = buildChatContextSnippet([
    { role: 'user', text: 'Используй токен sk-1234567890abcdefghijklmno для DeepSeek Harness' },
    { role: 'assistant', text: 'Готово, обновил конфигурацию.' }
  ]);
  assert.ok(!snippet.includes('sk-1234567890abcdefghijklmno'));
  assert.ok(snippet.includes('DeepSeek Harness'));

  const msgs = buildPostProcessMessages({ text: 'ну вот типа проверь ssh', mode: 'clean', terms: ['SSH'], chatContext: snippet });
  assert.equal(msgs.length, 2);
  assert.ok(msgs[0].content.includes('NEVER answer'));
  assert.ok(msgs[1].content.includes('<glossary>SSH</glossary>'));
  assert.ok(msgs[1].content.includes('<transcript>\nну вот типа проверь ssh\n</transcript>'));

  // Strips think tags & transcript wrappers
  const ok = validatePolishedOutput('ну вот проверь ssh на сервере', '<think>reasoning</think><transcript>Проверь SSH на сервере.</transcript>', 'clean');
  assert.equal(ok.applied, true);
  assert.equal(ok.text, 'Проверь SSH на сервере.');

  // Rejects assistant answering the prompt instead of editing
  const reply = validatePolishedOutput('Зайди на сервер и проверь логи', 'Конечно! Вот команда для проверки логов: ssh user@host', 'clean');
  assert.equal(reply.applied, false);
  assert.equal(reply.fallbackReason, 'assistant-reply-detected');
  assert.equal(reply.text, 'Зайди на сервер и проверь логи');

  // Rejects catastrophic truncation
  const cut = validatePolishedOutput('Очень длинная диктовка про разработку плагина диктовки для DeepSeek Harness и тестирование моделей.', 'Ок.', 'clean');
  assert.equal(cut.applied, false);
  assert.equal(cut.fallbackReason, 'excessive-truncation');
});

test('LocalLlmRuntime Ollama backend disables thinking, respects keep_alive, and supports unload', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, body: init?.body ? JSON.parse(init.body) : null });
    if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'qwen3.5:2b', size: 1500 * 1048576 }, { name: 'bge-m3:latest', size: 1200 * 1048576 }] }));
    if (url.endsWith('/api/ps')) return new Response(JSON.stringify({ models: [{ name: 'qwen3.5:2b', size_vram: 1600 * 1048576 }] }));
    if (url.endsWith('/api/chat')) return new Response(JSON.stringify({ message: { content: 'Проверь работу SSH и Kotlin.' } }));
    return new Response(JSON.stringify({ done: true }));
  };
  const llm = new LocalLlmRuntime({ fetchImpl });
  const ollama = await llm.inspectOllama();
  assert.equal(ollama.available, true);
  // Embedding models must be filtered out
  assert.deepEqual(ollama.models.map(m => m.name), ['qwen3.5:2b']);

  const res = await llm.polish({ text: 'ну типа проверь работу ssh и котлин', mode: 'clean', backend: 'ollama', model: 'qwen3.5:2b', keepAlive: '2m' });
  assert.equal(res.applied, true);
  assert.equal(res.text, 'Проверь работу SSH и Kotlin.');
  const chatReq = requests.find(r => r.url.endsWith('/api/chat'));
  assert.equal(chatReq.body.think, false);
  assert.equal(chatReq.body.keep_alive, '2m');
  assert.equal(chatReq.body.options.temperature, 0);

  await llm.unload('ollama', 'qwen3.5:2b');
  const unloadReq = requests.find(r => r.url.endsWith('/api/generate'));
  assert.equal(unloadReq.body.keep_alive, 0);
  await llm.dispose();
});

test('VoiceService enforces user-only boundary on runtime and polish endpoints and validates new settings', async () => {
  const signal = new AbortController().signal;
  const polishCalls = [];
  const ctx = {
    sessions: { get: id => id === 's1' ? { id: 's1', cwd: '/proj/a' } : null },
    workingDirectory: { get: s => s.cwd },
    workspaceRegistry: { list: () => [{ id: 'w1', path: '/proj/a', title: 'Alpha', updatedAt: '2026-12-09' }], resolveByPath: async () => ({ id: 'w1', path: '/proj/a', title: 'Alpha' }) },
    speechToText: { listProviders: () => [{ id: 'whisper-local', name: 'Local', languages: ['ru', 'en', 'auto'] }] },
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    llm: { listProviders: () => [], listModels: async () => [] },
    sessionQuery: { filterEvents: async () => [{ type: 'user/message', text: 'Проверяем Parakeet Ultra в Alpha' }] }
  };
  const service = await createVoiceService(ctx, {
    config: { cliPath: '/bin/true', modelPath: '/tmp/m.bin', timeoutMs: 1000, maxAudioSeconds: 120 },
    loadState: async () => null,
    saveState: async () => {},
    engine: { health: async () => ({ ready: true }), transcribe: async () => ({ text: 'ok' }), dispose: async () => {} },
    llmRuntime: {
      status: async () => ({ ollama: { available: true, models: [{ name: 'qwen3.5:2b' }], running: [] }, llamaServer: { available: false } }),
      polish: async req => { polishCalls.push(req); return { text: 'Чистый текст.', rawText: req.text, applied: true, fallbackReason: null, latencyMs: 120 }; },
      unload: async () => {},
      dispose: async () => {}
    },
    resolvePath: async p => p
  });

  // Tools must be rejected
  await assert.rejects(service.dispatch('localVoice/runtime', { operation: 'unload' }, signal, { kind: 'tool', sessionId: 's1' }), /user-only/);
  await assert.rejects(service.dispatch('localVoice/polish', { text: 'abc' }, signal, { kind: 'tool', sessionId: 's1' }), /user-only/);

  // Settings update + polish with chat context
  const updated = await service.dispatch('localVoice/settings', {
    expectedRevision: 0,
    sttIdleUnloadMs: 300000,
    parakeetDecodeMode: 'beam-boost',
    parakeetBoostWeight: 2.5,
    postProcess: { mode: 'clean', backend: 'ollama', model: 'qwen3.5:2b', keepAlive: '2m', useChatContext: true }
  }, signal, { kind: 'ui' });
  assert.equal(updated.parakeetDecodeMode, 'beam-boost');
  assert.equal(updated.postProcess.mode, 'clean');

  const polished = await service.dispatch('localVoice/polish', { text: 'ну типа чистый текст', sessionId: 's1' }, signal, { kind: 'ui' });
  assert.equal(polished.text, 'Чистый текст.');
  assert.ok(polishCalls[0].chatContext.includes('Parakeet Ultra'));
  await service.dispose();
});

test('PostProcessor rejects multi-word Russian assistant preambles and Analyzer tolerates missing tools.presentAs', async () => {
  const verbosePreamble = validatePolishedOutput(
    'Проверь настройки плагина',
    'Вот исправленный и стилистически улучшенный транскрипт:\n\n«Проверь настройки плагина.»',
    'clean'
  );
  assert.equal(verbosePreamble.applied, false);
  assert.equal(verbosePreamble.fallbackReason, 'assistant-reply-detected');

  // Simulate DSH 0.2.2-rc.5 agentCtx where tools.presentAs does not exist
  let restricted = false;
  let guarded = false;
  const fakeCtx = {
    agentPresets: { async mount() {} },
    sessions: { async flush() { return true; } },
    agents: {
      async create({ sessionId, setup }) {
        const hooks = new Map();
        const agentCtx = {
          tools: {
            restrict(arg) { restricted = Array.isArray(arg?.allow) && arg.allow.length === 0; },
            guard() { guarded = true; },
            schemas() { return []; }
            // deliberately omit presentAs
          },
          on(ev, fn) { hooks.set(ev, fn); }
        };
        await setup(agentCtx);
        const events = [];
        return {
          agent: {
            ctx: agentCtx,
            session: { snapshotEvents: () => events },
            cancel() {},
            followup(msg) {
              this._pending = (async () => {
                await hooks.get('agent/request')();
                const stream = hooks.get('llm/stream')({ sessionId, messages: [msg], tools: [] }, async function* () {});
                for await (const _ of stream) {}
                events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '{"candidates":[],"context":"Test"}' }] }, usage: { inputTokens: 10, outputTokens: 5 } } });
                events.push({ type: 'turn/end', data: { reason: { kind: 'completed' }, interrupted: false } });
              })();
            },
            async whenIdle() { await this._pending; }
          },
          async dispose() {}
        };
      }
    }
  };
  const analyze = createAnalyzer(fakeCtx, { provider: 'p', model: 'm', totalTokens: 10000 });
  const out = await analyze({ messages: [{ role: 'user', content: 'hello' }], maxOutputTokens: 200 });
  assert.equal(restricted, true);
  assert.equal(guarded, true);
  assert.equal(out.usage.inputTokens, 10);
});
