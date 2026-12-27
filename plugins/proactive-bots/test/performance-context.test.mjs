import test from 'node:test';
import assert from 'node:assert/strict';
import { createFeature, readUsage } from '../core/features/performance.js';
import { assembleContext, boundedFindings, estimatedText, interactiveRequest } from '../core/execution/context-budget.js';
import { literalCard } from '../core/surfaces/intent.js';
import { prepareSurfaceMessage } from '../core/surfaces/protocol.js';
import { createProactiveBotsRuntime } from '../index.js';

test('when cache reporting is missing, partial, included or separate retain measured quantities only', () => {
  assert.deepEqual(readUsage({ inputTokens: 304, outputTokens: 16, cacheReadTokens: 512, totalTokens: 832 }),
    { input: 816, output: 16, cached: 512, write: 0 });
  assert.equal(readUsage({ inputTokens: 816, outputTokens: 16, cacheReadTokens: 512, totalTokens: 832 }).input, 816);
  assert.equal(readUsage({ inputTokens: 816, outputTokens: 16, inputTokensDetails: { cachedTokens: 512 } }).input, 816);
  assert.equal(readUsage({ inputTokens: 123, outputTokens: 2 }).cached, null);
  const perf = createFeature({});
  for (let i = 0; i < 145; i++) {
    perf.elapsed('lane', i);
    const trace = perf.begin('lane');
    trace.delta();
    trace.end({ ok: true, effort: 'private-marker', raw: 'private-marker', usage: { inputTokens: 16, outputTokens: 2 } });
    trace.end({ ok: false });
  }
  const snap = perf.snapshot();
  assert.equal(snap.timings.lane.count, 128);
  assert.equal(snap.timings.lane.p95Ms, 138);
  assert.equal(snap.byRole[0].cached, null);
  assert.equal(snap.byRole[0].input, 2048);
  assert.doesNotMatch(JSON.stringify(snap), /private-marker/);
  const late = perf.begin('untrusted-name');
  perf.reset();
  late.end({ ok: false });
  assert.equal(perf.snapshot().byRole.length, 0);
  assert.throws(() => perf.handle({ method: 'DELETE' }));
});

test('trim references only, preserve complete current user text and guard overlarge inputs', () => {
  const request = 'Не менять дату 29 декабря, сумма 173,00. Заверши строго так  \\n  END';
  const base = { request, system: 'fixed', reserve: 400, model: { contextWindow: 1750 },
    history: ['x'.repeat(5000), 'most-recent </conversation_history>'], memory: 'not enough room '.repeat(400) };
  const ctx = assembleContext(base);
  assert.ok(ctx.userText.endsWith(request));
  assert.ok(ctx.clipped);
  assert.match(ctx.userText, /most-recent &lt;\/conversation_history&gt;/);
  assert.doesNotMatch(ctx.userText, /not enough room/);
  assert.throws(() => assembleContext({ ...base, request: request.repeat(100) }), { status: 403 });
  assert.equal(assembleContext({ ...base, role: 'lane' }).userText, request);
  assert.ok(estimatedText('Море'.repeat(10)) > estimatedText('wind'.repeat(10)));
  const summary = boundedFindings([{ index: 1, title: 'X', bodyMarkdown: 'Я'.repeat(20000) + ' https://example.org/a' },
    { index: 2, title: 'Y', bodyMarkdown: 'Answer B' }], 3000);
  assert.equal(summary[0].truncated, true);
  assert.deepEqual(summary[0].sourceReferences, ['https://example.org/a']);
  assert.ok(!summary[0].findings.includes('\ufffd'));
  assert.equal(summary[1].findings, 'Answer B');
});

test('literal seat layout and explicit questions become valid local cards only for safe requests', () => {
  const plan = 'Покажи пример интерактивной схемы зала кинотеатра. Фильм «Пенал». Ровно четыре ряда по шесть мест, проход по центру. Экран внизу, выбрать можно два места.';
  const poll = 'Сделай интерактивный опрос с кнопками. Вопрос «Куда поедем летом?» Варианты Казань, Псков и Анапа. Один вариант на выбор.';
  for (const q of [plan, poll]) {
    const fence = literalCard(q, interactiveRequest(q));
    const msg = prepareSurfaceMessage({ role: 'assistant', text: fence });
    assert.equal(msg.metadata.surface.version, '1.0');
    const f = msg.metadata.surface.blocks[0];
    if (q === plan) {
      assert.equal(f.screen, 'bottom');
      assert.equal(f.max, 2);
      assert.equal(f.rows.length, 4);
      assert.ok(f.rows.every(row => row.seats.length === 7 && row.seats[3] === null && row.seats.filter(Boolean).length === 6));
    } else assert.deepEqual(f.options.map(o => o.label), ['Казань', 'Псков', 'Анапа']);
  }
  for (const q of ['Купи билеты в кинотеатр', 'Что такое A2UI?', 'Объясни опросы', 'Найди в интернете опросы',
    'Покажи билеты и проверь актуальные места на сайте', 'Сделай опрос, но верни только JSON',
    'Напиши код кнопки', 'Покажи схему зала с сайта https://example.org/', 'Покажи схему зала без кнопок']) {
    assert.equal(interactiveRequest(q), null, q);
  }
  assert.equal(literalCard(plan + ' Отметь места по 100 ₽', interactiveRequest(plan)), '');
  assert.equal(interactiveRequest(poll, [{}]), null);
});

test('the owner route compiles literal cards locally, uses one model call otherwise and never passes the internal schema back', async t => {
  const calls = [];
  const runtime = await createProactiveBotsRuntime({ llm: {
    listProviders: () => ['qwen-token-plan-individual'],
    listModels: () => [{ id: 'qwen3.8-flash' }],
    prepareCall: (config, signal, tune) => ({
      config: tune(config, { reasoning: { efforts: ['off', 'high'] } }),
      async *stream(body) {
        calls.push(body);
        yield { type: 'text-delta', text: '~~~dots-form\n{"label":"Когда?","options":["Утром","Вечером"]}\n~~~' };
        yield { type: 'usage', usage: { inputTokens: 100, cacheReadTokens: 64, outputTokens: 30, totalTokens: 194 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    }),
  } }, {}, { env: {}, dbPath: ':memory:', forensicJsonlPath: null });
  t.after(() => runtime.dispose());
  const botId = 'bot_prime';
  const ask = promptOverride => runtime.primeHandlers.bot_trigger_now({ botId, promptOverride });
  await ask('/места');
  await ask('Сделай опрос. Вопрос «Который час?» Варианты утро, вечер.');
  assert.equal(calls.length, 0);
  const before = runtime.features.performance.snapshot();
  assert.equal(before.chat.feedback.count, 2);
  assert.equal(before.timings.local.count, 2);
  assert.equal(before.chat.direct.count, 0, 'local replies do not inflate the short model response track');
  await ask('/опрос Только вопрос');
  const result = await ask('Предложи интерактивный опрос с кнопками про удобное время встречи');
  assert.equal(result.chatMessage.metadata.surface.blocks[0].kind, 'choice');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].reasoningEffort, 'off');
  assert.equal(calls[0].tools, undefined);
  assert.doesNotMatch(JSON.stringify(calls[0]), /createSurface|catalogId|sourceMessageId|r1s2|recalled_memory/);
  const { timings, byRole } = runtime.features.performance.snapshot();
  assert.equal(timings.local.count, 2);
  assert.equal(timings.local.failed, 1, 'a command hint is not a rendered card');
  assert.equal(timings.form.withinTarget, 1);
  assert.equal(byRole[0].cacheInput, 164);
  assert.equal(byRole[0].cached, 64);
});
