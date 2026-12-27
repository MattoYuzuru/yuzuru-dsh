import test from 'node:test';
import assert from 'node:assert/strict';
import { createProactiveBotsRuntime } from '../index.js';
import { createEvidenceReviewer } from '../core/execution/review-worker.js';

const botId = 'bot_prime';
const DAY = 86400_000;
async function setup(t, answer) {
  let ms = Date.UTC(2026, 9, 1, 10);
  const calls = [];
  const runtime = await createProactiveBotsRuntime({ llm: {
    listProviders: () => ['zai', 'qwen-token-plan-individual'],
    listModels: p => [{ id: p === 'zai' ? 'glm-5.3-flash' : 'qwen3.8-flash' }],
    prepareCall: config => ({ config, async *stream(request) {
      calls.push(request);
      yield { type: 'text-delta', text: answer(request, calls.length) };
      yield { type: 'finish', reason: { kind: 'stop' } };
    } }),
  } }, {}, { clock: () => new Date(ms), env: {}, dbPath: ':memory:', forensicJsonlPath: null });
  t.after(() => runtime.dispose());
  return { runtime, calls, bot: await runtime.repository.getBot(botId), next: () => { ms += DAY; } };
}

test('two independent tool-free reviews use separate models and only closed aggregate features', async t => {
  const { runtime, calls, bot, next } = await setup(t, ({system, messages}) => {
    const analyst = /Assess whether/.test(system);
    assert.match(system, /comparison \(skill\): .*comparisons/);
    assert.match(system, /table \(preset\): .*table/);
    assert.doesNotMatch(system, /weather \(skill\)/);
    const batch = JSON.parse(messages[0].content[0].text);
    assert.equal(batch.length, 2);
    for (const row of batch) {
      assert.deepEqual(Object.keys(row).sort(), ['code', 'days', 'distinctRequests', 'limitation', 'reason']);
      assert.deepEqual([row.distinctRequests, row.days, row.reason, row.limitation], [3, 2, '', '']);
    }
    return JSON.stringify(JSON.parse(messages[0].content[0].text).map(({code, distinctRequests, days}) => ({
      code, distinctRequests, days, reason: analyst ? 'distinct_requests' : 'bounded_reversible', limitation: 'narrow_sample',
    })));
  });
  const post = (action, opts = {}) => runtime.featureRegistry.invoke('autonomy', {
    method: 'POST', body: { area: 'dreams', action, botId, ...opts },
  });
  await post('configure', { dailyTime: '03:15', enabled: true, localOnly: false });
  for (const [id, topic] of ['Orchid', 'Cedar', 'Maple'].entries()) {
    if (id === 2) next();
    await runtime.memoryIngestor.ingestTurn({ bot, runId: 'privateRun' + id, source: 'user_chat', trustedUserText: true,
      userText: 'Сравни в таблице вариант ' + topic });
  }
  const view = await post('run');
  assert.equal(view.digest.state, 'reviewed');
  assert.equal(view.digest.applied, 2);
  assert.equal(calls.length, 2);
  assert.equal(new Set(calls.map(r => r.provider)).size, 2);
  assert.doesNotMatch(JSON.stringify(calls), /privateRun|Orchid|Cedar|Maple|Сравни|bot_prime/);
  assert.doesNotMatch(JSON.stringify(calls[1]), /distinct_requests/);
  for (const call of calls) {
    assert.equal(call.tools, undefined);
    assert.equal(call.messages.length, 1);
    assert.equal(call.messages[0].role, 'user');
  }
  assert.equal((await post('run')).digest.proposals, 0);
});

test('local-only review refuses a paid provider, forged features, cancellation and over-budget reservations', async () => {
  let calls = 0, cap = 1, enabled = true, settled;
  const services = {
    botRunner: { async _streamDirectLlm() { calls++; return { text: '[]' }; } },
    repository: {
      getBot: async () => ({ status: 'active', governance: { budgets: { maxUsdPerRun: cap } }, modelRouting: { billingPolicy: 'unrestricted' } }),
      getSettings: async () => ({ dotsEnabled: enabled }),
    },
    modelRouter: { resolveRoute: () => ({ selected: { provider: 'deepseek-official', model: 'deepseek-flash', billingTier: 'cash_api' } }) },
    cashGuard: { evaluatePreStep: () => ({ allowed: true, marginalCashUsd: .02 }), reserveSpend: () => ({ ok: true, reservationId: 'q', reservedUsd: .02 }),
      settleSpend: x => { settled = x; } },
  };
  const review = createEvidenceReviewer(services);
  const base = { botId, role: 'analyst', task: 'Review', evidence: [{ code: 'table', distinctRequests: 4, days: 2 }] };
  await assert.rejects(review({ ...base, localOnly: true }));
  await assert.rejects(review({ ...base, evidence: [{ ...base.evidence[0], code: 'prototype' }] }));
  await assert.rejects(review({ ...base, evidence: [{ ...base.evidence[0], days: 7 }] }));
  await assert.rejects(review({ ...base, signal: AbortSignal.abort() }));
  enabled = false;
  await assert.rejects(review(base));
  enabled = true;
  cap = 0;
  await assert.rejects(review(base));
  assert.equal(calls, 0);
  cap = 1;
  await review(base);
  assert.equal(calls, 1);
  assert.equal(settled.reservationId, 'q');
  services.botRunner._streamDirectLlm = async () => { throw new Error('dropped'); };
  await assert.rejects(review(base));
  assert.equal(settled.actualUsd, .02);
});

for (const twoBeat of [true, false]) {
  test('no-memory request omits DendrEM, DeepDive and recent turns and is never recalled, twoBeat=' + twoBeat, async t => {
    const { runtime, calls, bot } = await setup(t, ({system}) =>
      (/Two-Beat Mode/.test(system) ? '{"mode":"direct"}\n' : '') + 'Тест без ответа из истории');
    const ask = promptOverride => runtime.botRunner.executeTick({
      bot: { ...bot, chatConfig: { twoBeat } }, triggerKind: 'user_chat', promptOverride,
    });
    runtime.features.dive.recall = async () => 'lesson-marker';
    await runtime.repository.appendChatMessage({ botId, role: 'user', text: 'desktop-marker' });
    const first = await ask('Без памяти. Назови цвет private-marker');
    assert.equal(calls.length, 1, JSON.stringify(first.run));
    assert.doesNotMatch(JSON.stringify(calls[0]), /lesson-marker|desktop-marker/);
    const prompt = calls[0].messages[0].content[0].text;
    assert.match(prompt, /private-marker/);
    await ask('Привет!');
    assert.doesNotMatch(JSON.stringify(calls[1]), /private-marker|Тест без ответа/);
    assert.match(JSON.stringify(calls[1]), /desktop-marker/);
  });
}

test('an unchanged ballot is not a review, and an empty counterargument never activates a hint', async t => {
  for (const onlyFirst of [true, false]) {
    const { runtime, calls, bot, next } = await setup(t, ({ messages }, count) => {
      const blank = messages[0].content[0].text;
      if (onlyFirst) return blank;
      return JSON.stringify(JSON.parse(blank).map(v => ({...v, reason: count === 1 ? 'distinct_requests' : 'bounded_reversible',
        limitation: count === 1 ? 'narrow_sample' : '' })));
    });
    const post = (action, opts = {}) => runtime.featureRegistry.invoke('autonomy', {
      method: 'POST', body: { area: 'dreams', action, botId, ...opts },
    });
    await post('configure', { dailyTime: '03:15', enabled: true, localOnly: false });
    for (const [i, topic] of ['Apple', 'Moss', 'Reed'].entries()) {
      if (i === 2) next();
      await runtime.memoryIngestor.ingestTurn({ bot, runId: 'privateRun' + i, source: 'user_chat', trustedUserText: true,
        userText: 'Сравни в таблице вариант ' + topic });
    }
    const review = await post('run');
    assert.equal(calls.length, onlyFirst ? 1 : 2);
    assert.equal(review.digest.state, 'invalid');
    assert.equal(review.digest.applied, 0);
    assert.equal(review.history.length, 0);
  }
});
