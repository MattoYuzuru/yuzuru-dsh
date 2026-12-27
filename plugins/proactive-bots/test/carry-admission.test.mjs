import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createProactiveBotsRuntime } from '../index.js';
import { carryTime } from '../core/remote/shared/carry.js';

const botId = 'bot_prime';
const context = 'Сбор в девятнадцать у школы';
const question = 'Где встречаемся?';
const answer = 'У школы в девятнадцать часов.';

async function fixture(t, { paid = true, tokenCap = 12000 } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-carry-admission-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const stub = { now: Date.now(), sent: [], prepare: () => {}, inputTokens: 20, outputTokens: 24 };
  const runtime = await createProactiveBotsRuntime({
    llm: {
      listProviders: () => ['zai'],
      listModels: () => [{ id: 'glm-5.3-flash' }],
      async prepareCall(config) {
        await stub.prepare();
        return { config, async *stream(input) {
          stub.sent.push(input);
          stub.inFlight?.();
          yield { type: 'text-delta', text: answer };
          yield { type: 'usage', usage: { inputTokens: stub.inputTokens, outputTokens: stub.outputTokens } };
          yield { type: 'finish', stopReason: 'stop' };
        } };
      },
    },
  }, { dataDir }, { dbPath: ':memory:', env: {}, nowFn: () => stub.now, forensicJsonlPath: null,
    fetchImpl: async () => { throw new Error('offline'); } });
  t.after(() => runtime.dispose());
  const { modelRouter, repository, cashGuard, redactor } = runtime;
  const bot = await repository.getBot(botId);
  bot.governance.budgets.maxTokensPerRun = tokenCap;
  bot.governance.budgets.maxUsdPerRun = 0.1;
  if (paid) {
    modelRouter.models.push({ ...modelRouter.models[0], provider: 'openai', id: 'metered-example' });
    bot.modelRouting.pinnedRoute = { provider: 'openai', model: 'metered-example' };
  }
  await repository.saveBot(bot);
  const api = (op, data) => runtime.features.remote.handle({ method: 'POST',
    body: { action: 'transfer', op, botId, ...data } });
  const review = await api('review', { text: context });
  const { sessionId } = review;
  assert.equal(review.paid, paid);
  await api('accept', { sessionId });
  const ask = (version = 0) => api('ask', { sessionId, version, text: question });
  t.after(async () => {
    assert.equal((await repository.listChatMessages(botId)).length, 0);
    assert.equal(cashGuard._reservations.size, 0);
  });
  return { ask, stub, modelRouter, redactor, guard: cashGuard, rates: review.rates };
}

for (const stage of ['expiry', 'context', 'question', 'previous', 'quota']) {
  test('Transfer admission rechecks ' + stage + ' after the asynchronous model preparation', async t => {
    const { ask, stub, modelRouter, redactor, guard } = await fixture(t, { paid: stage !== 'quota' });
    const version = stage === 'previous' ? 1 : 0;
    if (version) assert.deepEqual(await ask(), { answer, version: 1 });
    const spent = guard.getDailyCashUsd();
    stub.prepare = () => {
      if (stage === 'expiry') stub.now += carryTime;
      else if (stage === 'quota') modelRouter.readQuota = () => ({ status: 'ok', kind: 'balance', tone: 'critical' });
      else redactor.registerSecret('fixture', { context, question, previous: answer }[stage]);
    };
    const code = stage === 'expiry' ? 'expired' : stage === 'quota' ? 'budget' : 'private';
    await assert.rejects(ask(version), { message: 'transfer_' + code });
    assert.equal(stub.sent.length, version);
    assert.equal(guard.getDailyCashUsd(), spent);
    if (stage === 'expiry') await assert.rejects(ask(), /expired/);
  });
}

for (const stage of ['tokens', 'output', 'usd']) {
  test('A transfer exceeding actual ' + stage + ' is billed without advancing the temporary thread', async t => {
    const { ask, stub, guard, rates } = await fixture(t, { tokenCap: stage === 'usd' ? 100000 : 12000 });
    if (stage === 'output') stub.outputTokens = 1537;
    else stub.inputTokens = stage === 'usd' ? 60000 : 22000;
    await assert.rejects(ask(), /transfer_budget/);
    assert.equal(stub.sent.length, 1);
    const cost = (rates[0] * stub.inputTokens + rates[1] * stub.outputTokens) / 1e6;
    assert.equal(cost > 0.1, stage === 'usd');
    assert.equal(guard.getDailyCashUsd(), cost);
    stub.inputTokens = 20;
    stub.outputTokens = 24;
    assert.deepEqual(await ask(), { answer, version: 1 });
    assert.deepEqual(JSON.parse(stub.sent[1].messages[0].content[0].text).prior_turns, []);
  });
}

test('A request that expires after dispatch remains billed and cannot restore the temporary thread', async t => {
  const { ask, stub, guard } = await fixture(t);
  stub.inFlight = () => { stub.now += carryTime; };
  await assert.rejects(ask(), /transfer_expired/);
  assert.ok(guard.getDailyCashUsd() > 0);
  await assert.rejects(ask(), /transfer_expired/);
  assert.equal(stub.sent.length, 1);
});
