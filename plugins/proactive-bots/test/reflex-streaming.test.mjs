import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick, setTimeout as pause } from 'node:timers/promises';
import { createProactiveBotsRuntime } from '../index.js';
import { reflexDeadline } from '../core/execution/reflex-deadline.js';
import { createFeature } from '../core/features/performance.js';

test('a stream that goes silent, runs forever, or arrives after expiry cannot reset the original clock', () => {
  for (const [beats, last] of [
    [[], 2500], [[2500], 2500], [[100, 200], 2500],
    [[2100], 3350], [[1600, 2600, 3500, 4500, 4900], 5000],
  ]) {
    let ms = 100;
    const parent = new AbortController();
    const d = reflexDeadline(parent.signal, 2500, () => ms);
    for (const time of beats) {
      ms = 100 + time;
      assert.equal(d.progress(), time < last);
    }
    ms = 100 + last;
    assert.equal(d.progress(), false);
    assert.equal(d.timedOut, true);
    assert.equal(parent.signal.aborted, false);
    assert.equal(d.signal.reason?.name, 'TimeoutError');
    d.close();
  }
  for (const abort of [true, false]) {
    const parent = new AbortController();
    const d = reflexDeadline(parent.signal, 40);
    if (abort) parent.abort();
    d.close();
    assert.equal(d.progress(), false);
    assert.equal(d.signal.aborted, abort);
    assert.equal(d.timedOut, false);
  }
});

const delta = text => ({ type: 'text-delta', text });
const header = '{"mode":"direct"}\n';
const botId = 'bot_prime';
const usage = { inputTokens: 111, outputTokens: 18 };
const prompt = 'Расскажи смешную историю про цветы.';

async function setup(t, respond, timeout = 500) {
  const calls = [], events = [];
  const runtime = await createProactiveBotsRuntime({ llm: {
    listProviders: () => ['qwen-token-plan-individual'],
    listModels: () => [{ id: 'qwen3.8-flash' }],
    prepareCall: (config, signal, tune) => ({
      config: tune(config, { reasoning: { efforts: ['off', 'low', 'high'] } }),
      async *stream(body) {
        const reflex = body.system.includes('Dot Two-Beat Mode');
        calls.push({ reflex, signal, maxTokens: body.maxTokens, request: JSON.stringify(body.messages) });
        if (reflex) yield* respond(body);
        else yield delta('Готовый ответ');
        yield { type: 'usage', usage };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    }),
  } }, {}, { env: {}, dbPath: ':memory:', forensicJsonlPath: null,
    fetchImpl: async () => { throw Error('offline'); } });
  t.after(() => runtime.dispose());
  runtime.eventBus.subscribe(e => events.push(e));
  runtime.botRunner.fastBeatTimeoutMs = timeout;
  const ask = (text = prompt, owner = true) => runtime.primeHandlers.bot_trigger_now({
    botId, promptOverride: text,
  }, owner ? { _callerContext: { kind: 'http_owner' } } : {});
  return { runtime, ask, calls, events,
    metrics: () => runtime.features.performance.snapshot(),
    messages: () => runtime.repository.listChatMessages(botId),
    writing: () => events.filter(e => e.type === 'bot/activity' && e.payload.stage === 'writing') };
}

test('known worker tasks receive a local acknowledgement without a paid routing call', async t => {
  const f = await setup(t, async function* () { yield delta(header + 'Discarded draft'); });
  for (const prompt of [
    'Export failed and printing was skipped. Which check should I repeat first?',
    'Какие есть способы ускорить код?',
    'Compare the two options, a direct route and a transfer, without parallel workers.',
  ]) {
    const start = f.calls.length;
    const response = await f.ask(prompt);
    assert.equal(response.chatMessage.text, 'Готовый ответ');
    assert.deepEqual(f.calls.slice(start).map(c => c.reflex), [false], prompt);
    assert.doesNotMatch(f.calls[start].request, /sourceMessageId|msg_[a-z0-9]+_[a-z0-9]+/u);
    const ack = (await f.messages()).find(m => m.runId === response.run.id && m.metadata?.beat === 'ack');
    assert.equal(ack?.metadata.route, 'local');
    assert.doesNotMatch(ack.text, /Discarded/);
  }
});

test('open-ended research can still ask the planner and ordinary messages keep the fast route', async t => {
  const f = await setup(t, async function* () { yield delta(header + 'Быстро'); });
  const first = await f.ask('Compare the technical architecture of two distributed queues in detail.');
  assert.equal(first.chatMessage.text, 'Готовый ответ');
  assert.deepEqual(f.calls.map(c => c.reflex), [true, false]);
  const second = await f.ask('Как сказать «привет» по-итальянски?');
  assert.equal(second.chatMessage.text, 'Быстро');
  assert.deepEqual(f.calls.map(c => c.reflex), [true, false, true]);
});

test('split direct header, active stream beyond the cutoff, one reply and one model bill', async t => {
  const f = await setup(t, async function* () {
    yield delta('{"mo');
    yield delta('de":"direct"}\n');
    await pause(230);
    yield delta('Незабудка ');
    await pause(300);
    yield delta('не забыла.');
  });
  const result = await f.ask();
  assert.equal(result.chatMessage.text, 'Незабудка не забыла.');
  assert.equal(f.calls.length, 1);
  assert.equal(f.writing().length, 1);
  assert.equal(f.writing()[0].payload.label, 'Пишу ответ…');
  assert.doesNotMatch(JSON.stringify(f.writing()), /Незабудка|direct/);
  assert.deepEqual((await f.messages()).map(m => m.role), ['user', 'assistant']);
  const { timings, chat, byRole } = f.metrics();
  assert.equal(chat.timedOut, 0);
  assert.equal(chat.direct.count, 1);
  assert.equal(chat.worker.count, 0);
  assert.ok(chat.feedback.p50Ms < chat.direct.p50Ms);
  assert.equal(timings.firstText.count, 1);
  assert.equal(byRole[0].input, 111);
  assert.equal(byRole[0].count, 1);
  assert.equal(f.runtime.cashGuard._reservations.size, 0);
  assert.equal(f.runtime.botRunner.chatProgress.size, 0);
});

for (const [name, raw, owner = true, text = prompt] of [
  ['a header alone', header + '  '],
  ['a tool marker', header + '<|DSML|tool_calls>'],
  ['a nested JSON instruction', header + '{"mode":"direct"}'],
  ['a different control', '{"mode":"ack_then_deep"} Проверю'],
  ['extra control fields', '{"mode":"direct","action":"run"} Покажу'],
  ['a missing header', 'Сочиняю'],
  ['an agent-originated request', header + 'Не показывать', false],
  ['forced handoff', header + 'Не показывать', true, 'Сравни две архитектуры приложения.'],
]) {
  test(name + ' cannot use the extension or publish draft text', async t => {
    const f = await setup(t, async function* (body) {
      yield delta(raw);
      await pause(500, undefined, { signal: body.signal });
      yield delta('Поздний фрагмент');
    }, 140);
    const result = await f.ask(text, owner);
    assert.equal(result.chatMessage.text, 'Готовый ответ');
    assert.equal(f.calls.filter(c => !c.reflex).length, 1);
    assert.equal(f.writing().length, 0);
    if (f.calls[0].reflex) {
      assert.equal(f.calls[0].signal.aborted, true);
      assert.equal(f.metrics().chat.timedOut, 1);
      assert.equal(f.metrics().timings.firstText.failed, 1);
    }
    assert.doesNotMatch(JSON.stringify(await f.messages()), /Поздний фрагмент|Не показывать|DSML/);
  });
}

test('an aborted answer does not start a fallback or count a successful first token, even if the provider continues', async t => {
  const writing = Promise.withResolvers(), release = Promise.withResolvers();
  const f = await setup(t, async function* () {
    yield delta(header + 'Черновой текст');
    writing.resolve();
    await release.promise;
    yield delta('Слишком поздно');
  });
  const response = f.ask();
  await writing.promise;
  f.runtime.killSwitch.abortBotRuns(botId);
  await response.catch(() => {});
  assert.equal(f.metrics().timings.firstText.failed, 1);
  assert.equal(f.metrics().timings.firstText.count, 0);
  release.resolve();
  await tick();
  assert.equal(f.calls.length, 1);
  assert.equal(f.metrics().timings.firstText.failed, 1);
  assert.equal(f.runtime.botRunner.chatProgress.size, 0);
  assert.doesNotMatch(JSON.stringify(await f.messages()), /Черновой текст|Слишком поздно/);
});

test('missing time to first text is a stream failure, not a successful measure or a penalty for a nonstreaming job', () => {
  const feature = createFeature({});
  feature.begin('worker').end({ ok: true });
  feature.begin('reflex', { stream: true }).end({ ok: false });
  const trace = feature.begin('historyAnswer', { stream: true });
  trace.delta();
  trace.end({ ok: false });
  trace.end({ ok: true });
  const first = feature.snapshot().timings.firstText;
  assert.equal(first.count, 0);
  assert.equal(first.failed, 2);
});

test('a calculation and a history answer have their own clocks and never inflate the general worker target', async t => {
  const f = await setup(t, async function* () { yield delta(header + 'Обычный ответ'); });
  await f.ask('Сколько будет 650 минус 15 процентов? Только число.');
  await f.ask('Поищи в нашей переписке. Какое число я назвал для скидки?');
  const { chat, timings } = f.metrics();
  assert.equal(timings.calculation.count, 1);
  assert.equal(timings.historyAnswer.count, 1);
  assert.equal(chat.worker.count, 0);
  assert.equal(chat.feedback.count, 2);
});

test('provider activity permits one fixed wait, never an unbounded extension or a late revival', () => {
  for (const [first, stop] of [[350, 3750], [2550, 2500]]) {
    let ms = 0;
    const d = reflexDeadline(new AbortController().signal, 2500, () => ms);
    ms = first;
    d.generating();
    ms = Math.max(first + 1, stop - 25);
    d.generating();
    ms = Math.max(first + 2, stop);
    assert.equal(d.progress(), false);
    assert.equal(d.timedOut, true);
    d.close();
  }
});

for (const pin of ['low', 'off', null]) {
  test('a provider generation event is not reply text or a new turn, owner effort ' + pin, async t => {
    const f = await setup(t, async function* (body) {
      // No handler may look inside a reasoning block.
      yield { type: 'reasoning-delta', get text() { throw Error('private block'); } };
      await pause(645, undefined, { signal: body.signal });
      yield delta(header + 'Уже здесь.');
    }, 550);
    if (pin) {
      const current = await f.runtime.repository.getBot(botId);
      await f.runtime.repository.saveBot({ ...current, modelRouting: { ...current.modelRouting,
        pinnedRoute: { provider: 'qwen-token-plan-individual', model: 'qwen3.8-flash', reasoningEffort: pin } } });
    }
    const result = await f.ask();
    const waiting = pin === 'low';
    assert.equal(result.chatMessage.text, waiting ? 'Уже здесь.' : 'Готовый ответ');
    assert.equal(f.calls.length, waiting ? 1 : 2);
    assert.equal(f.calls[0].maxTokens, waiting ? 960 : 600);
    assert.equal(f.metrics().chat.timedOut, waiting ? 0 : 1);
    assert.equal(f.metrics().timings.firstText.failed, waiting ? 0 : 1);
    assert.equal(f.writing().length, waiting ? 1 : 0);
    if (waiting) assert.ok(f.metrics().timings.firstText.p50Ms >= 600);
    assert.doesNotMatch(JSON.stringify(f.events), /private block|reasoning-delta/);
  });
}
