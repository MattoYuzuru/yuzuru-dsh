import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createProactiveBotsRuntime } from '../index.js';
import { voiceChatContext } from '../core/voice-call/call-continuity.js';

const botId = 'bot_prime';
const excerpt = 'Сравни остатки в Вологде';
const outside = 'Продажи в Гатчине';
const answer = 'Открой фильтр склада и проверь остаток на дату отчёта.';
const installed = { provider: 'ollama', model: 'qwen3:4b', billingTier: 'free_local' };
const cloud = { provider: 'zai', model: 'glm-5.3-flash', billingTier: 'flat_subscription' };
const gguf = { details: { format: 'gguf' }, model_info: { 'general.architecture': 'qwen3', 'general.parameter_count': 4000000000 } };

// Exercise the actual loopback client without ever talking to a running Ollama.
function fakeLoopback(t, response) {
  const calls = [];
  const original = http.request;
  http.request = (options, receive) => {
    const request = new EventEmitter();
    request.end = bytes => {
      const call = { options, body: bytes ? JSON.parse(bytes.toString()) : null };
      calls.push(call);
      const res = new EventEmitter();
      res.destroy = () => {};
      queueMicrotask(() => {
        const fixture = response(call);
        if (!fixture) return;
        res.statusCode = fixture.statusCode ?? 200;
        receive(res);
        res.emit('data', Buffer.from(JSON.stringify(fixture)));
        res.emit('end');
      });
      options.signal.addEventListener('abort', () => request.emit('error', options.signal.reason), { once: true });
    };
    return request;
  };
  syncBuiltinESMExports();
  t.after(() => { http.request = original; syncBuiltinESMExports(); });
  return calls;
}

async function setup(t, config = {}) {
  const model = config.route ?? installed;
  const local = fakeLoopback(t, call => call.options.path === '/api/tags'
    ? (config.inventory ?? { models: [{ model: installed.model }] }) : config.reply ? config.reply(call)
    : call.options.path === '/api/show' ? gguf
      : { model: installed.model, done: true, done_reason: 'stop', response: answer, prompt_eval_count: 111, eval_count: 21 });
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-window-chat-'));
  const routes = new Map(), provider = [], agents = [], memories = [], captures = [];
  let time = Date.now();
  const ctx = {
    connection: { fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } } },
    llm: {
      listProviders: () => config.noOllama ? ['zai'] : ['zai', 'ollama'],
      listModels: provider => [{ id: provider === 'ollama' ? installed.model : cloud.model }],
      prepareCall: config => ({ config, async *stream(input) {
        provider.push(input);
        yield { type: 'text-delta', text: 'Облачный ответ.' };
        yield { type: 'finish', stopReason: 'completed' };
      } }),
    },
    subagents: { startActivation(input) { agents.push(input); throw new Error('No subagents'); } },
  };
  const runtime = await createProactiveBotsRuntime(ctx, { dataDir }, {
    dbPath: ':memory:', env: {}, forensicJsonlPath: null, available: true, now: () => time,
    fetchImpl: async () => { throw new Error('offline'); },
    fastChatInvoker: async input => { agents.push(input); throw new Error('No reflex'); },
    workerInvoker: async input => { agents.push(input); throw new Error('No worker'); },
    async launchNative({ onMessage, onClose }) {
      captures.push(() => {
        const phase = phase => onMessage({ kind: 'state', phase, source: 'snapshot' });
        phase('idle'); phase('picking'); phase('recording');
        onMessage({ kind: 'frame', app: 'Numbers', labels: [excerpt, outside], jpeg: '/9j/AAAA' });
        phase('review');
      });
      return { send() {}, close() { onClose(false); } };
    },
  });
  t.after(async () => { await runtime.dispose(); await rm(dataDir, { recursive: true, force: true }); });
  runtime.memoryIngestor.ingestTurn = async args => memories.push(args);
  if (config.route) runtime.modelRouter.resolveRoute = () => ({ action: 'selected', selected: model });
  if (config.baseUrl) runtime.modelRouter.ollamaBaseUrl = config.baseUrl;
  const send = async (action, data) => {
    const path = '/api/proactive-bots/' + (action === 'trigger' ? 'bots' : action === 'pause_bot' ? 'kill-switch' : 'dive');
    const response = await routes.get(path).fetch(new Request('http://dsh.internal' + path,
      { method: 'POST', body: JSON.stringify({ action, botId, ...data }) }));
    return response.json();
  };
  const grant = async (localOnly = true, destination = 'chat') => {
    const { session: { id } } = await send('snapshot');
    captures.at(-1)();
    const { events } = await send('review', { id });
    assert.deepEqual(events[0].labels, [excerpt, outside]);
    const share = { id, destination, localOnly, prompt: excerpt };
    if (!localOnly) assert.equal((await send('share', share)).ok, false);
    const granted = await send('share', { ...share, cloudConsent: !localOnly });
    assert.equal(granted.localOnly, localOnly);
    assert.ok(granted.shareId);
    return granted.shareId;
  };
  const post = (shareId, data) => send('trigger', { contextSource: 'deepdive', shareId, promptOverride: excerpt, ...data });
  return { runtime, local, provider, agents, memories, grant, post, pause: () => send('pause_bot'), advance(ms) { time += ms; } };
}

test('one approved local window uses verified Ollama only, no attachment, history, agent or subsequent recall', async t => {
  const f = await setup(t);
  const { repository } = f.runtime;
  await repository.appendChatMessage({ botId, role: 'user', text: 'Предыдущий диалог' });
  const id = await f.grant();
  const result = await f.post(id, { localOnly: false, cloudConsent: true });
  assert.equal(result.run.status, 'completed', result.run.summary);
  assert.deepEqual(f.local.map(c => c.options.path), ['/api/tags', '/api/show', '/api/generate']);
  for (const { options } of f.local) {
    assert.equal(options.hostname, '127.0.0.1');
    assert.equal(options.port, 11434);
    assert.equal(options.agent, false);
    assert.equal(options.method, options.path === '/api/tags' ? 'GET' : 'POST');
  }
  assert.equal(f.local[0].body, null);
  assert.deepEqual(f.local[1].body, { model: installed.model });
  const body = f.local[2].body;
  assert.equal(body.model, installed.model);
  assert.equal(body.stream, false);
  assert.match(body.prompt, /Сравни остатки в Вологде/);
  assert.doesNotMatch(JSON.stringify(body), /Предыдущий диалог|Гатчине|\/9j\/AAAA|"tools"|"images"/);
  assert.equal(result.chatMessage.text, answer);
  assert.equal(result.chatMessage.metadata.localOnly, true);
  assert.equal(result.chatMessage.metadata.source, 'deepdive');
  assert.equal(result.run.metrics.totalTokensIn, 111);
  assert.equal(result.run.metrics.toolCallCount, 0);
  assert.equal(result.envelope, null);
  assert.deepEqual([f.agents, f.memories, f.provider], [[], [], []]);
  assert.doesNotMatch(JSON.stringify([result, f.runtime.eventBus.eventsSince(), await repository.listChatMessages(botId)]), /Вологде|Гатчине/);
  assert.equal((await f.post(id)).ok, false);
  assert.equal(f.local.length, 3);
  const voice = await voiceChatContext(f.runtime, { botId, callId: 'other' });
  assert.deepEqual(voice.map(m => m.text), ['Предыдущий диалог']);
  const ordinary = await f.runtime.botRunner.executeTick({
    bot: await repository.getBot(botId), promptOverride: 'И дальше?', triggerKind: 'user_chat', noTools: true,
  });
  assert.equal(ordinary.run.status, 'completed');
  assert.equal(f.provider.length, 1);
  assert.doesNotMatch(JSON.stringify(f.provider), /Вологде|Гатчине|фильтр склада/);
  assert.match(JSON.stringify(f.provider), /Предыдущий диалог/);
});

test('cloud consent sends one approved fragment, no other labels, image, history, tools or memory', async t => {
  const f = await setup(t);
  await f.runtime.repository.appendChatMessage({ botId, role: 'user', text: 'Предыдущий диалог' });
  const id = await f.grant(false);
  const res = await f.post(id);
  assert.equal(res.run.status, 'completed');
  assert.equal(res.chatMessage.text, 'Облачный ответ.');
  assert.equal(res.chatMessage.metadata.localOnly, false);
  assert.equal(res.chatMessage.metadata.source, 'deepdive');
  assert.equal((await f.post(id)).ok, false);
  assert.equal(f.provider.length, 1);
  assert.equal(f.provider[0].tools, undefined);
  assert.match(JSON.stringify(f.provider), /Сравни остатки в Вологде/);
  assert.doesNotMatch(JSON.stringify(f.provider), /Гатчине|Предыдущий диалог|\/9j\/AAAA/);
  assert.deepEqual([f.local, f.agents, f.memories], [[], [], []]);
});

test('async desktop shows a useful local receipt without exposing text when no model is installed', async t => {
  const f = await setup(t, { noOllama: true });
  const result = await f.post(await f.grant(), { async: true });
  assert.equal(result.accepted, true);
  assert.equal(result.userMessage.text, 'DeepDive · локальный фрагмент');
  await f.runtime.botRunner.drain();
  const messages = await f.runtime.repository.listChatMessages(botId);
  const receipt = messages.find(row => row.role === 'assistant' && row.runId === result.runId);
  assert.equal(receipt.metadata.localOnly, true);
  assert.equal(receipt.metadata.error, true);
  assert.match(receipt.text, /Проверь, что Ollama запущена/);
  assert.ok(f.runtime.eventBus.eventsSince().some(evt => evt.type === 'chat/message' && evt.payload.id === receipt.id));
  assert.doesNotMatch(JSON.stringify([result, messages, f.runtime.eventBus.eventsSince()]), /Вологде|Гатчине/);
  assert.deepEqual([f.local, f.provider, f.agents, f.memories], [[], [], [], []]);
});

test('a value registered during verification never reaches generation', async t => {
  const f = await setup(t, { reply() {
    f.runtime.redactor.registerSecret('fixture', excerpt);
    return gguf;
  } });
  const result = await f.post(await f.grant());
  assert.equal(result.run.status, 'failed');
  assert.deepEqual(f.local.map(c => c.options.path), ['/api/tags', '/api/show']);
  assert.doesNotMatch(JSON.stringify([result, f.local, f.provider, f.runtime.eventBus.eventsSince()]), /Вологде|Гатчине/);
});

test('wrong bot, destination, edited text, missing and expired grants fail before chat or inference', async t => {
  const f = await setup(t);
  const { repository } = f.runtime;
  await repository.saveBot({ ...await repository.getBot(botId), id: 'bot_other', slug: 'other' });
  for (const [id, data] of [[undefined, {}], [await f.grant(), { botId: 'bot_other' }]]) {
    assert.equal((await f.post(id, data)).ok, false);
    assert.equal((await f.post(id)).ok, false);
  }
  const voice = await f.grant(false, 'voice');
  assert.equal((await f.post(voice)).ok, false);
  const edited = await f.grant();
  assert.equal((await f.post(edited, { promptOverride: outside })).ok, false);
  assert.equal((await f.post(edited)).ok, false);
  const expired = await f.grant();
  f.advance(60_000);
  assert.equal((await f.post(expired)).ok, false);
  assert.deepEqual(await repository.listChatMessages(botId), []);
  assert.deepEqual([f.local, f.provider, f.agents, f.memories], [[], [], [], []]);
});

for (const [name, config, expected] of [
  ['no installed model', { noOllama: true }, []],
  ['remote endpoint', { baseUrl: 'https://example.invalid' }, []],
  ['adapter labelled free', { route: { ...installed, provider: 'local' } }, []],
  ['cloud model alias', { route: { ...installed, model: 'qwen3:cloud' } }, []],
  ['empty inventory', { inventory: { models: [] } }, ['/api/tags']],
  ['remote inventory', { inventory: { models: [{ model: installed.model, remote_model: 'cloud' }] } }, ['/api/tags']],
  ['remote model metadata', { reply: () => ({ ...gguf, remote_host: 'example.invalid' }) }, ['/api/tags', '/api/show']],
  ['absent local metadata', { reply: () => ({}) }, ['/api/tags', '/api/show']],
  ['redirect', { reply: () => ({ statusCode: 307 }) }, ['/api/tags', '/api/show']],
  ['incomplete response', { reply: c => c.options.path === '/api/show' ? gguf
    : { done: true, done_reason: 'length', response: excerpt } }, ['/api/tags', '/api/show', '/api/generate']],
  ['model mismatch', { reply: c => c.options.path === '/api/show' ? gguf
    : { model: 'other', done: true, done_reason: 'stop', response: answer } }, ['/api/tags', '/api/show', '/api/generate']],
  ['unredacted echo', { reply: c => c.options.path === '/api/show' ? gguf
    : { model: installed.model, done: true, done_reason: 'stop', response: excerpt } }, ['/api/tags', '/api/show', '/api/generate']],
]) test('local window rejects ' + name + ' without retrying on a provider', async t => {
  const f = await setup(t, config);
  const res = await f.post(await f.grant());
  assert.deepEqual(f.local.map(c => c.options.path), expected);
  assert.deepEqual([f.provider, f.agents, f.memories], [[], [], []]);
  assert.notEqual(res.run.status, 'completed');
  assert.equal(res.chatMessage.metadata.localOnly, true);
  assert.match(res.chatMessage.text, /Ollama/);
  assert.doesNotMatch(JSON.stringify([res, f.runtime.eventBus.eventsSince()]), /Вологде|Гатчине/);
});

for (const stage of ['/api/show', '/api/generate']) {
  test('pausing at ' + stage + ' aborts the pending request and discards the private turn', { timeout: 3500 }, async t => {
    const pending = Promise.withResolvers();
    const f = await setup(t, { reply(call) {
      if (call.options.path !== stage) return gguf;
      pending.resolve(call.options.signal);
    } });
    const request = f.post(await f.grant());
    const signal = await pending.promise;
    assert.equal(signal.aborted, false);
    assert.equal((await f.pause()).paused, true);
    assert.equal(signal.aborted, true);
    const result = await request;
    assert.notEqual(result.run?.status, 'completed');
    assert.equal(f.runtime.jobsAnchor.active.size, 0);
    assert.equal(f.local.at(-1).options.path, stage);
    assert.deepEqual([f.provider, f.agents, f.memories], [[], [], []]);
    assert.doesNotMatch(JSON.stringify([result, f.runtime.eventBus.eventsSince()]), /Вологде|Гатчине/);
  });
}

for (const approval of ['bot.tick', 'bot.worker_exec']) {
  test('approval preview at ' + approval + ' contains no reviewed text', async t => {
    const f = await setup(t);
    const gate = f.runtime.policyGate;
    const evaluate = gate.evaluate.bind(gate);
    gate.evaluate = (bot, action) => action.actionType === approval
      ? { requiresApproval: true, reason: 'Confirm' } : evaluate(bot, action);
    const res = await f.post(await f.grant());
    assert.equal(res.run.status, 'awaiting_approval');
    assert.equal(res.approval.preview, 'DeepDive');
    assert.deepEqual([f.local, f.provider, f.agents, f.memories], [[], [], [], []]);
    assert.doesNotMatch(JSON.stringify([res, f.runtime.eventBus.eventsSince()]), /Вологде|Гатчине/);
  });
}
