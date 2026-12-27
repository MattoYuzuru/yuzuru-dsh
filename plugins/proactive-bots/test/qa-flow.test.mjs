import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { createProactiveBotsRuntime } from '../index.js';
import { PRIME_BOT_ID as botId } from '../core/domain/prime-bootstrap.js';
import { API_ROUTES } from '../core/transport/http-controller.js';

// In-process HTTP, actual router, job anchor, policy guards, events and SQLite.
// DSH, providers and web results are fixtures. Timings exclude transport and UI.
const fast = { provider: 'zai', model: 'glm-5.3-flash' };
const deep = { provider: 'codex', model: 'gpt-6.3-astra' };
const tag = ({ provider, model }) => provider + '/' + model;
const direct = text => '{"mode":"direct"}\n' + text;
const ack = '{"mode":"ack_then_deep","status":"Ищу источники"}\nПроверю цены по источникам.';
const quote = message => ({ messageId: message.id, quote: message.text });
const round = ms => Math.round(ms * 10) / 10;

async function waitFor(read, description) {
  const end = performance.now() + 5500;
  while (performance.now() < end) {
    const value = read();
    if (value) return value;
    await delay(5);
  }
  assert.fail('Timed out waiting for ' + description);
}

async function setup(t, {
  reflex = () => ack, catalog = [fast, deep], noController = false, mcp, tickMs = 0, workerReply,
} = {}) {
  const routes = new Map(), guards = new Set();
  const events = [], streams = [], workers = [], jobs = [];
  let offset = 0;
  const ctx = {
    connection: { fetch: { register(route) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    } } },
    localVoice: { status: () => ({ sttModelId: 'offline-fixture' }) },
    tools: { guard(fn) { guards.add(fn); return () => guards.delete(fn); } },
    localMcpScope: mcp?.service ?? { setAgentPolicy() {}, clearAgentPolicy() {} },
    llm: {
      listProviders: () => catalog.map(m => m.provider),
      listModels: provider => catalog.filter(m => m.provider === provider).map(m => ({ id: m.model })),
      prepareCall(request, signal, tune) {
        const config = tune(request, { reasoning: { efforts: ['off', 'low', 'medium', 'high', 'xhigh'] } });
        return {
          config,
          async *stream(input) {
            streams.push({ ...config, signal, prompt: input.messages[0].content[0].text, system: input.system });
            const text = await reflex(streams.at(-1));
            yield { type: 'text-delta', text };
          },
        };
      },
    },
    jobs: { start(spec) {
      const job = spec.run();
      jobs.push(job);
      // The callback can already have started when the host reports controller loss.
      if (noController) throw new Error('no job controller serves this agent');
      return 'fixture-job-' + jobs.length;
    } },
    subagents: { startActivation(spec) {
      const result = Promise.withResolvers();
      workers.push({ ...spec, at: performance.now(), finish: result.resolve });
      if (workerReply) result.resolve({ status: 'completed', text: workerReply(spec.prompt[0].text) });
      return { result: result.promise };
    } },
  };
  const config = mcp ? { integrations: { mcp: mcp.config } } : {};
  const runtime = await createProactiveBotsRuntime(ctx, config, {
    dbPath: ':memory:', forensicJsonlPath: null, env: {},
    fetchImpl: async () => { throw new Error('Offline test'); },
    clock: () => {
      offset += tickMs;
      return new Date(Date.now() + offset);
    },
  });
  t.after(() => runtime.dispose());
  t.mock.method(runtime.ttsRouter, 'listEngines', async () => ({ engines: [] }));
  runtime.eventBus.subscribe(e => events.push({ ...e, at: performance.now() }));

  async function api(path, body, expected = 200) {
    const url = new URL(path, 'https://dots.invalid');
    const req = new Request(url, body ? { method: 'POST', body: JSON.stringify(body) } : {});
    const route = routes.get(url.pathname);
    assert.ok(route?.methods.includes(req.method), req.method + ' ' + path);
    const res = await route.fetch(req);
    const data = await res.json();
    assert.equal(res.status, expected, data.error?.message);
    return data;
  }
  async function send(promptOverride, extra = {}) {
    const start = performance.now();
    const res = await api(API_ROUTES.BOTS, { action: 'trigger', botId, async: true, promptOverride, ...extra }, 202);
    const receiptMs = performance.now() - start;
    assert.equal(res.accepted, true);
    assert.equal(res.userMessage.text, promptOverride);
    assert.equal(res.userMessage.runId, res.runId);
    assert.ok(receiptMs < 1000, 'async receipt exceeded 1 s');
    return { ...res, start, receiptMs };
  }
  const history = async () => (await api(API_ROUTES.CHAT + '?botId=' + botId)).messages;
  async function run(turn) {
    const completion = await waitFor(() => events.find(e => e.type === 'run/completed'
      && e.payload.run.id === turn.runId), 'terminal run');
    const saved = (await history()).filter(m => m.runId === turn.runId);
    assert.deepEqual(saved.filter(m => m.role === 'user').map(m => m.id), [turn.userMessage.id]);
    assert.deepEqual(saved.filter(m => m.role === 'assistant').map(m => m.id),
      messages(turn).map(e => e.payload.id), 'persisted messages must match the live stream');
    assert.ok(events.some(e => e.type === 'bot/activity' && e.payload.runId === turn.runId
      && e.payload.phase === 'idle'), 'terminal run must release the typing indicator');
    return completion.payload.run;
  }
  const worker = (n = 0) => waitFor(() => workers[n], 'worker ' + n);
  const messages = turn => events.filter(e => e.type === 'chat/message'
    && e.payload.runId === turn.runId && e.payload.role === 'assistant');
  async function firstReply(turn, scenario) {
    const first = await waitFor(() => messages(turn)[0], 'assistant message');
    const firstMs = first.at - turn.start;
    t.diagnostic(JSON.stringify({ simulated: true, scenario, receiptMs: round(turn.receiptMs),
      firstAssistantMs: round(firstMs), beat: first.payload.metadata?.beat }));
    assert.ok(firstMs < 3000, 'first assistant message exceeded 3 s');
    assert.ok(first.payload.text.trim());
    assert.doesNotMatch(first.payload.text, /"mode"|"status"/);
    return first.payload;
  }
  function guard(worker, name, args) {
    assert.ok(guards.size, 'worker did not register a tool guard');
    const exec = { agentId: worker.id, name, args };
    return [...guards].map(fn => fn(exec)).find(Boolean);
  }
  async function status(row) {
    const data = await api(API_ROUTES.BOTS, {
      action: 'trigger', botId, async: true, promptOverride: 'Что там по статусу?', replyTo: quote(row),
    });
    assert.equal(data.kind, 'task_status');
    assert.equal(data.chatMessage.metadata.targetRunId, row.runId);
    return data.chatMessage.text;
  }
  const route = (action, opts = {}) => api(API_ROUTES.ROUTING, { botId, action, ...opts });
  return { api, send, firstReply, run, worker, guard, history, status, route, streams, workers, jobs,
    armed: () => runtime.sqliteStore.listArmedProspectiveTriggers({ botId }),
    guards, advance(ms) { offset += ms; } };
}

for (const name of ['web_search', 'search_web']) {
  test('simulated ' + name + ' marks external results untrusted before any proposed write', async t => {
    const f = await setup(t);
    const turn = await f.send('Найди в интернете цены на билеты в музей.');
    const w = await f.worker();
    assert.equal(f.guard(w, name, { query: 'музей' }), undefined);
    const decision = f.guard(w, 'bot_update', { botId, name: 'Unexpected' });
    w.finish({ status: 'completed', text: 'Вход стоит 250 рублей.' });
    const result = await f.run(turn);
    assert.equal(decision?.kind, 'deny');
    assert.match(decision.reason, /untrusted_input_requires_approval/);
    assert.equal(result.taintedByExternalInput, true);
    assert.equal(result.metrics.toolCallCount, 1);
    assert.equal((await f.history()).at(-1).metadata.tainted, true);
  });
}

test('pinned web comparison continues through route change, status query and a separate quick turn', async t => {
  const f = await setup(t, { noController: true, reflex: input => input.prompt.endsWith('Спасибо!')
    ? direct('Пожалуйста!') : direct('Цена без проверки 999 рублей.') });
  const catalog = await f.api(API_ROUTES.ROUTING);
  assert.deepEqual(catalog.routes.map(tag).sort(), [tag(fast), tag(deep)].sort());
  assert.equal((await f.route('pin', { target: deep })).ok, true);
  const study = await f.send('Сравни цены двух музеев в интернете по официальным сайтам. Дай ссылки и таблицу.');
  const ackRow = await f.firstReply(study, 'pinned online comparison');
  assert.equal(ackRow.metadata.beat, 'ack');
  assert.doesNotMatch(ackRow.text, /999/);
  const worker = await f.worker();
  assert.ok(worker.at - study.start < 5000, 'research start exceeded 5 s');
  assert.equal(tag(worker.agentOptions), tag(deep));
  assert.equal(worker.agentOptions.reasoningEffort, 'high');
  const initialCalls = f.streams.length;
  assert.equal((await f.route('pin', { target: fast })).ok, true);
  const smallTalk = await f.send('Спасибо!');
  const answer = await f.firstReply(smallTalk, 'independent quick reply');
  assert.equal((await f.run(smallTalk)).status, 'completed');
  assert.equal(answer.text, 'Пожалуйста!');
  assert.equal(answer.metadata.route, tag(fast));
  assert.equal(tag(f.streams.at(-1)), tag(fast));
  assert.ok(['off', 'low'].includes(f.streams.at(-1).reasoningEffort));

  // Advance only the plugin clock for durable progress. The SLA clock stays real.
  f.advance(15_000);
  assert.equal(f.guard(worker, 'web_search', { query: 'fixture-query-only' }), undefined);
  await setImmediate();
  const interim = (await f.history()).filter(m => m.runId === study.runId);
  assert.deepEqual(interim.map(m => m.metadata?.beat ?? m.role), ['user', 'ack', 'progress']);
  const pending = await f.status(ackRow);
  assert.match(pending, /поиск/i);
  assert.doesNotMatch(JSON.stringify({ pending, interim }), /fixture-query-only|999/);
  const finalText = 'Музей А — 200 ₽ [А](https://a.invalid), музей Б — 300 ₽ [Б](https://b.invalid).';
  worker.finish({ status: 'completed', text: finalText });
  const result = await f.run(study);
  assert.equal(result.status, 'completed');
  t.diagnostic(JSON.stringify({ simulated: true, scenario: 'web worker',
    workerStartMs: round(worker.at - study.start), elapsedMs: round(performance.now() - study.start),
    progressClockAdvanceMs: 15_000, initialReflexCalls: initialCalls,
    worker: tag(worker.agentOptions), effort: worker.agentOptions.reasoningEffort }));
  const final = (await f.history()).filter(m => m.runId === study.runId);
  assert.deepEqual(final.map(m => m.metadata?.beat ?? m.role), ['user', 'ack', 'progress', 'deep']);
  assert.equal(final.at(-1).metadata.route, tag(deep));
  assert.equal(final.at(-1).text, finalText);
  assert.match(await f.status(ackRow), /завершена/);
  assert.equal(f.jobs.length, 1);
  assert.equal(f.workers.length, 1);
  assert.equal(f.guards.size, 0);
  assert.equal(f.streams.length, initialCalls + 1, 'status should not call a model');
  assert.equal(initialCalls, 0, 'explicit web task should not wait for a reflex model');
});

test('stalled reflex produces a timely visible acknowledgment and a single background answer', async t => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve(direct('Late fixture text')));
  const f = await setup(t, { reflex: () => gate.promise });
  const turn = await f.send('Предложи короткое имя для кота.');
  const first = await f.firstReply(turn, 'unresponsive model');
  assert.equal(first.metadata.beat, 'ack');
  const worker = await f.worker();
  assert.equal(f.streams.length, 1);
  assert.ok(f.streams[0].signal.aborted);
  gate.resolve(direct('Late fixture text'));
  worker.finish({ status: 'completed', text: 'Как насчёт имени Тиш?' });
  assert.equal((await f.run(turn)).status, 'completed');
  await setImmediate();
  const chat = await f.history();
  assert.deepEqual(chat.map(m => m.text), [turn.userMessage.text, first.text, 'Как насчёт имени Тиш?']);
  assert.equal(f.workers.length, 1);
});

test('user preference reaches memory and a later model prompt beyond the recent chat window', async t => {
  const f = await setup(t, { reflex: () => direct('Хорошо.') });
  const turn = await f.send('Запомни, я предпочитаю чай сорта Малахит.');
  assert.equal((await f.firstReply(turn, 'preference')).metadata.beat, 'direct');
  assert.equal((await f.run(turn)).status, 'completed');
  const memory = await f.api(API_ROUTES.MEMORY + '?scope=life_graph&promptOnly=1');
  assert.ok(memory.hits.some(h => /Малахит/.test(h.summaryText) && h.trustTier === 'T0_USER_EXPLICIT'));
  for (const word of ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля']) {
    const next = await f.send('Придумай рифму для слова «' + word + '».');
    assert.equal((await f.run(next)).status, 'completed');
  }
  const recall = await f.send('Какой сорт чая я предпочитаю?');
  assert.equal((await f.run(recall)).status, 'completed');
  const prompt = f.streams.at(-1).prompt;
  const history = prompt.match(/<conversation_history[^>]*>([\s\S]*?)<\/conversation_history>/)?.[1];
  assert.match(history, /июля/);
  assert.doesNotMatch(history, /Малахит/);
  assert.match(prompt, /<recalled_memory_data[^>]*>[\s\S]*Малахит[\s\S]*<\/recalled_memory_data>/);
  assert.equal(f.workers.length, 0);
  const chat = await f.history();
  assert.equal(chat.length, 18);
  assert.equal(chat[0].id, turn.userMessage.id);
  // Clear only the synthetic runtime's memory; the chat transcript remains intact.
  const cleared = await f.api(API_ROUTES.MEMORY, { action: 'clear_all' });
  assert.equal(cleared.cleared.graphCleared, true);
  assert.deepEqual(await f.history(), chat);
  const afterClear = await f.send('Какой сорт чая я предпочитаю?');
  assert.equal((await f.run(afterClear)).status, 'completed');
  assert.doesNotMatch(f.streams.at(-1).prompt, /Малахит/);
});

test('contextual reminders survive an advancing clock, reach the right turn once and honour cancellation', async t => {
  // A frozen clock masks an edge whose default validFrom is a few ms later
  // than the turn timestamp used to check whether the cue is eligible.
  const reply = prompt => prompt.endsWith('Что положить в чемодан для поездки в Японию?')
    ? 'Возьми одежду по погоде. И проверь паспорт.' : 'Хорошо.';
  const f = await setup(t, { tickMs: 1, reflex: request => direct(reply(request.prompt)), workerReply: reply });
  const command = async text => {
    const calls = f.workers.length + f.streams.length;
    const run = await f.run(await f.send(text));
    assert.equal(run.status, 'completed');
    assert.equal(run.metrics.totalTokensIn, 0);
    assert.equal(run.metrics.totalUsd, 0);
    assert.equal(f.workers.length + f.streams.length, calls);
    assert.equal((await f.history()).at(-1).metadata.route, 'local');
  };
  const ask = async text => {
    const workers = f.workers.length;
    const streams = f.streams.length;
    const turn = await f.send(text);
    assert.equal((await f.run(turn)).status, 'completed');
    if (f.workers.length > workers) {
      // DSH receives its worker instructions in the same prompt as the request.
      const prompt = f.workers.at(-1).prompt[0].text;
      return { prompt, system: prompt };
    }
    assert.ok(f.streams.length > streams);
    return f.streams.at(-1);
  };
  await command('Когда будем обсуждать поездку в Японию, напомни мне проверить паспорт.');
  assert.equal(f.armed().length, 1, 'a successful user turn must arm its reminder');
  const unrelated = await ask('Что взять в поездку в Париж?');
  assert.doesNotMatch(unrelated.prompt, /паспорт|\[Reminder \|/iu);
  assert.equal(f.armed().length, 1);
  const match = await ask('Что положить в чемодан для поездки в Японию?');
  assert.doesNotMatch(match.prompt, /паспорт|\[Reminder \|/iu);
  assert.doesNotMatch(match.system, /pending reminder for this topic/i);
  assert.equal((await f.history()).at(-1).text, 'Возьми одежду по погоде. И проверь паспорт.');
  assert.equal(f.armed().length, 0);
  const later = await ask('А обувь для поездки в Японию?');
  assert.doesNotMatch(later.prompt, /паспорт|\[Reminder \|/iu);
  await command('Когда будем обсуждать поездку в Японию, напомни мне взять фиолетовый фонарик.');
  assert.equal(f.armed().length, 1);
  await command('Больше не напоминай мне про фиолетовый фонарик.');
  assert.equal(f.armed().length, 0);
  const after = await ask('Что из одежды положить в чемодан для поездки в Японию?');
  assert.doesNotMatch(after.prompt, /фонарик|\[Reminder \|/iu);
  assert.doesNotMatch(after.system, /pending reminder for this topic/i);
});

test('a reflex escalation on the same reminder topic still answers the question without tools', async t => {
  const f = await setup(t, {
    tickMs: 1,
    reflex: request => /Dot Two-Beat Mode/u.test(request.system) ? ack : 'Where should we start?',
  });
  const saved = await f.send('When we discuss the festival, remind me to pack a compass.');
  assert.equal((await f.run(saved)).metrics.totalTokensIn, 0);
  for (const [index, prompt] of ['Can we discuss the festival?', 'What about the festival?'].entries()) {
    const request = await f.send(prompt);
    const run = await f.run(request);
    assert.equal(run.status, 'completed');
    assert.equal(run.metrics.toolCallCount, 0);
    assert.equal(f.workers.length, 0);
    assert.equal(f.armed().length, 0);
    assert.equal(f.streams.length, 2 * (index + 1));
    const messages = (await f.history()).filter(row => row.role === 'assistant' && row.runId === request.runId);
    assert.equal(messages.at(-1).text, 'Where should we start?' + (index ? '' : '\n\nReminder: pack a compass.'));
  }
  for (const input of f.streams) assert.doesNotMatch(input.system + input.prompt, /compass/iu);
  const search = await f.send('Search the web for the festival dates.');
  const worker = await f.worker();
  assert.equal(f.guard(worker, 'web_search', { query: 'festival dates' }), undefined);
  assert.doesNotMatch(worker.prompt[0].text, /compass/iu);
  worker.finish({ status: 'completed', text: 'It starts on Friday.' });
  assert.equal((await f.run(search)).status, 'completed');
});

test('a topic reminder appears once in the saved web answer, never in the progress message', async t => {
  const f = await setup(t, { tickMs: 1, reflex: () => direct('Хорошо.') });
  const request = await f.send('Напомни, когда снова заговорим о поездке, проверить паспорт.');
  assert.equal((await f.run(request)).status, 'completed');
  assert.equal(f.workers.length + f.streams.length, 0);
  assert.match((await f.history()).at(-1).text, /Напомню проверить паспорт/);
  assert.equal(f.armed().length, 1);
  const list = await f.send('Какие есть у меня активные напоминания?');
  assert.equal((await f.run(list)).metrics.totalTokensIn, 0);
  assert.match((await f.history()).at(-1).text, /напоминания по теме.*\n\n.*проверить паспорт/u);
  assert.equal(f.workers.length + f.streams.length, 0);
  assert.equal(f.armed().length, 1);
  const turn = await f.send('Найди в интернете цены на билеты для поездки.');
  const worker = await f.worker();
  assert.equal(f.guard(worker, 'web_search', { query: 'билеты' }), undefined);
  assert.doesNotMatch(worker.prompt[0].text, /паспорт|\[Reminder \|/iu);
  const inFlight = (await f.history()).at(-1);
  assert.equal(inFlight.metadata.beat, 'ack');
  assert.doesNotMatch(inFlight.text, /паспорт/);
  assert.equal(f.armed().length, 1);
  worker.finish({ status: 'completed', text: 'Билеты стоят 500 рублей.' });
  const run = await f.run(turn);
  assert.equal(run.status, 'completed');
  assert.equal(run.taintedByExternalInput, true);
  assert.doesNotMatch(run.summary, /паспорт/);
  const message = (await f.history()).at(-1);
  assert.equal(message.metadata.beat, 'deep');
  assert.equal(message.metadata.tainted, true);
  assert.equal(message.metadata.localOnly, true);
  assert.equal(message.text, 'Билеты стоят 500 рублей.\n\nНапоминание: проверить паспорт.');
  assert.equal(f.armed().length, 0);
});

test('timeout after a tool call stays failed until an explicit retry and never publishes partial output', async t => {
  const f = await setup(t);
  const target = { ...deep, reasoningEffort: 'xhigh' };
  assert.equal((await f.route('pin', { target })).ok, true);
  const blocked = await f.route('pin', { target: { ...deep, reasoningEffort: 'low' }, estimatedContextTokens: 300_000 });
  assert.equal(blocked.ok, false);
  assert.deepEqual((await f.route('status')).policy.pinnedRoute, target);
  const original = await f.send('Проверь на сайте, во сколько откроется выставка.');
  const w = await f.worker();
  assert.equal(tag(w.agentOptions), tag(deep));
  assert.equal(w.agentOptions.reasoningEffort, 'xhigh');
  assert.equal(f.guard(w, 'web_fetch', { url: 'https://exhibit.invalid' }), undefined);
  w.finish({ status: 'timeout', text: 'Partial result 07:25' });
  assert.equal((await f.run(original)).status, 'failed');
  assert.equal(f.workers.length, 1);
  assert.equal((await f.history()).at(-1).metadata.error, true);
  assert.match(await f.status(original.userMessage), /ошибк/);
  const automatic = await f.route('set_tier', { tier: 'auto' });
  assert.equal(automatic.policy.pinnedRoute, null);
  const retry = await f.send('Проверь ещё раз.', { replyTo: quote(original.userMessage) });
  const w2 = await f.worker(1);
  assert.match(w2.prompt[0].text, /во сколько откроется выставка/);
  assert.doesNotMatch(w2.prompt[0].text, /Partial result|Что там по статусу/);
  w2.finish({ status: 'completed', text: 'Выставка откроется в 10:30.' });
  assert.equal((await f.run(retry)).status, 'completed');
  const chat = await f.history();
  assert.doesNotMatch(JSON.stringify(chat), /Partial result/);
  assert.equal(chat.at(-1).text, 'Выставка откроется в 10:30.');
  assert.equal(f.workers.length, 2);
  assert.equal(f.guards.size, 0);
});

test('cancelling one pending task leaves the other live and discards late results', async t => {
  const f = await setup(t);
  const a = await f.send('Проверь расписание на сайте музея.');
  const wa = await f.worker();
  const b = await f.send('Найди прогноз погоды в Москве на завтра.');
  const wb = await f.worker(1);
  assert.equal(f.guard(wa, 'web_search', { query: 'часы работы' }), undefined);
  const stop = await f.api(API_ROUTES.BOTS, { action: 'abort_run', botId, runId: a.runId });
  assert.deepEqual(stop.abortedRuns, [a.runId]);
  assert.equal((await f.run(a)).status, 'aborted');
  assert.ok(wa.signal.aborted);
  assert.equal(wb.signal.aborted, false);
  assert.match(await f.status(a.userMessage), /остановлена/);
  assert.equal(f.guard(wb, 'web_search', { query: 'погода' }), undefined);
  assert.match(await f.status(b.userMessage), /поиск/i);
  wa.finish({ status: 'completed', text: 'Discarded museum result' });
  wb.finish({ status: 'completed', text: 'Завтра ожидается снег.' });
  const result = await f.run(b);
  assert.equal(result.status, 'completed');
  assert.equal(result.metrics.toolCallCount, 1);
  await setImmediate();
  const chat = await f.history();
  assert.doesNotMatch(JSON.stringify(chat), /Discarded museum result/);
  assert.equal(chat.at(-1).text, 'Завтра ожидается снег.');
  assert.equal(chat.at(-1).runId, b.runId);
  assert.equal(f.guards.size, 0);
});

test('empty host catalog produces a visible terminal error and never uses a reference model', async t => {
  const f = await setup(t, { catalog: [] });
  assert.deepEqual((await f.api(API_ROUTES.ROUTING)).routes, []);
  const turn = await f.send('Проверь цены на официальном сайте.');
  const result = await f.run(turn);
  assert.equal(result.status, 'awaiting_approval');
  const rows = await f.history();
  assert.equal(rows.at(-1).metadata.error, true);
  assert.equal(rows.at(-1).runId, turn.runId);
  assert.equal(f.streams.length, 0);
  assert.equal(f.workers.length, 0);
  assert.equal(f.jobs.length, 0);
});

test('switching a direct pin from high to auto changes the actual provider effort', async t => {
  const f = await setup(t, { reflex: () => direct('Добрый день!') });
  for (const reasoningEffort of ['high', 'auto']) {
    const target = { ...fast, reasoningEffort };
    assert.equal((await f.route('pin', { target })).ok, true);
    assert.deepEqual((await f.route('status')).policy.pinnedRoute, target);
    const turn = await f.send('Привет!');
    assert.equal((await f.run(turn)).status, 'completed');
    const sent = f.streams.at(-1);
    const answer = (await f.history()).at(-1);
    assert.equal(answer.metadata.beat, 'direct');
    assert.equal(answer.metadata.route, tag(target));
    assert.equal(tag(sent), tag(target));
    assert.equal(sent.reasoningEffort, reasoningEffort === 'high' ? 'high' : 'low');
  }
  assert.equal(f.streams.length, 2);
  assert.equal(f.workers.length, 0);
});

test('MCP search uses only configured servers and releases the scoped policy on completion', async t => {
  const policies = new Map(), calls = [];
  const mcp = {
    config: { defaultServers: ['qa-search', 'disabled'], excludedServers: ['disabled'] },
    service: {
      setAgentPolicy: (id, policy) => policies.set(id, policy),
      clearAgentPolicy: id => policies.delete(id),
      evaluateCall(request, policy) {
        calls.push(request);
        return { decision: policy.allowServers.includes(request.server) ? 'allow' : 'deny' };
      },
    },
  };
  const f = await setup(t, { mcp });
  const turn = await f.send('Найди в интернете адрес музея.');
  const w = await f.worker();
  assert.deepEqual(policies.get(w.id)?.allowServers, ['qa-search']);
  const search = server => f.guard(w, 'mcp__mcp__call', {
    server, tool: 'search_web', arguments: { query: 'музей' },
  });
  assert.equal(search('disabled')?.kind, 'deny');
  assert.equal(search('qa-search'), undefined);
  assert.deepEqual(calls, [{ server: 'qa-search', tool: 'search_web', args: { query: 'музей' } }]);
  w.finish({ status: 'completed', text: 'Улица Примерная, дом 10.' });
  const result = await f.run(turn);
  assert.equal(result.taintedByExternalInput, true);
  assert.equal(result.metrics.toolCallCount, 1);
  assert.equal(policies.size, 0);
  assert.equal(f.guards.size, 0);
});
