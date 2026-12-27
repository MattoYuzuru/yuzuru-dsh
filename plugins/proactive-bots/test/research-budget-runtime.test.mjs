import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProactiveBotsRuntime } from '../index.js';

const botId = 'bot_prime';
const task = 'Запусти 2 потока, сравни два способа обучения';

async function setup(t, respond, { maxTokensPerRun = 12000, maxParallelWorkers = 2 } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-research-budget-'));
  const workers = [], memory = [], completed = Promise.withResolvers();
  const runtime = await createProactiveBotsRuntime({ llm: {
    listProviders: () => ['zai'], listModels: () => [{ id: 'glm-5.3-flash' }],
  } }, { dataDir }, {
    dbPath: ':memory:', env: {}, forensicJsonlPath: null,
    fetchImpl: async () => { throw new Error('offline'); },
    fastChatInvoker: async () => { throw new Error('No planning turn required'); },
    workerInvoker: async input => {
      const step = input.runId.includes('_synth_') ? 'synthesis' : 'lane';
      workers.push(step);
      return respond(step, input);
    },
  });
  t.after(async () => { await runtime.dispose(); await rm(dataDir, { recursive: true, force: true }); });
  const bot = await runtime.repository.getBot(botId);
  bot.modelRouting.maxParallelWorkers = maxParallelWorkers;
  bot.governance.budgets.maxTokensPerRun = maxTokensPerRun;
  bot.governance.budgets.maxUsdPerRun = 0.25;
  await runtime.repository.saveBot(bot);
  runtime.eventBus.subscribe(event => {
    if (event.type === 'run/completed') completed.resolve(event.payload.run);
  });
  runtime.memoryIngestor.ingestTurn = async row => memory.push(row);
  const send = async promptOverride => (await runtime.http.handleBots(new Request('https://dots.invalid/api/proactive-bots/bots', {
    method: 'POST', body: JSON.stringify({ action: 'trigger', botId, promptOverride }),
  }))).json();
  const run = async (prompt = task) => {
    const launch = await send(prompt);
    assert.equal(launch.beatMode, 'multi_lane');
    const final = await completed.promise;
    assert.equal(final.id, launch.run.id);
    assert.equal(runtime.jobsAnchor.active.size, 0);
    const group = runtime.laneManager.listGroups(botId)[0];
    const message = (await runtime.repository.listChatMessages(botId)).at(-1);
    return { final, group, message };
  };
  return { runtime, run, workers, memory, send };
}

test('budget exhaustion releases a stuck sibling and drops queued lanes', { timeout: 3000 }, async t => {
  const admitted = Promise.withResolvers();
  const f = await setup(t, async (_, { runId, signal }) => {
    if (runId.includes('_L1_')) {
      await admitted.promise;
      return { text: 'over-budget-result', tokensOut: 13000 };
    }
    admitted.resolve(signal);
    return new Promise(() => {});
  });
  const { final, group } = await f.run('Запусти 4 потока, сравни четыре варианта');
  assert.equal(final.status, 'budget_capped');
  assert.deepEqual(group.lanes.map(lane => lane.status), ['failed', 'cancelled', 'cancelled', 'cancelled']);
  assert.equal((await admitted.promise).aborted, true);
  assert.deepEqual(f.workers, ['lane', 'lane']);
  assert.equal(f.memory.length, 0);
});

test('individually affordable workers cannot exceed their combined cap', { timeout: 3000 }, async t => {
  const f = await setup(t, () => ({ text: 'sample', tokensIn: 6600, tokensOut: 250 }));
  const { final } = await f.run();
  assert.equal(final.status, 'budget_capped');
  assert.equal(final.metrics.totalTokensIn, 13200);
  assert.equal(final.metrics.totalTokensOut, 500);
  assert.deepEqual(f.workers, ['lane', 'lane']);
});

for (const stage of ['lane', 'synthesis']) {
  for (const resource of ['tokens', 'cash']) {
    test('actual ' + stage + ' ' + resource + ' overrun is billed but never published or learned', { timeout: 3000 }, async t => {
      const f = await setup(t, step => ({
        text: step === stage ? 'over-budget-result' : 'admitted-finding',
        tokensIn: step === stage && resource === 'tokens' ? 13000 : 25, tokensOut: 2,
        costUsd: step === stage && resource === 'cash' ? 0.45 : 0,
      }));
      const { final, group, message } = await f.run();
      assert.equal(final.status, 'budget_capped');
      assert.equal(group.status, 'failed');
      assert.equal(message.metadata.error, true);
      assert.equal(message.metadata.budgetReason, resource === 'tokens' ? 'run_tokens' : 'run_usd');
      assert.match(message.text, resource === 'tokens' ? /лимита токенов.*12000/iu : /лимита расходов.*\$0\.25/iu);
      assert.doesNotMatch(message.text, /не запускались/iu);
      assert.doesNotMatch(JSON.stringify([final, group, message]), /over-budget-result/);
      assert.equal(f.memory.length, 0);
      assert.equal(f.workers.includes('synthesis'), stage === 'synthesis');
      if (resource === 'tokens') assert.ok(final.metrics.totalTokensIn >= 13000);
      else assert.ok(final.metrics.totalUsd >= 0.45);
      const status = await f.send('Статус?');
      assert.match(status.chatMessage.text, /лимит бюджета/iu);
    });
  }
}

for (const blocked of ['quota', 'tokens', 'unavailable']) {
  test('parallel owner chat explains ' + blocked + ' without billing or saving a failed answer', { timeout: 3000 }, async t => {
    const f = await setup(t, () => ({ text: 'unexpected' }), blocked === 'tokens' ? { maxTokensPerRun: 1024 } : {});
    if (blocked === 'quota') f.runtime.modelRouter.readQuota = () => ({ status: 'ok', kind: 'balance', tone: 'critical' });
    if (blocked === 'unavailable') f.runtime.modelRouter.models = [];
    const { message, final, group } = await f.run();
    assert.equal(final.status, blocked === 'tokens' ? 'budget_capped' : 'failed');
    assert.equal(message.metadata.error, true);
    assert.match(message.text, blocked === 'tokens' ? /лимит/iu : /модел/iu);
    if (blocked === 'tokens') {
      assert.equal(message.metadata.status, 'budget_capped');
      assert.equal(message.metadata.budgetReason, 'run_tokens');
      assert.equal(group.status, 'failed');
      assert.equal(group.error, 'budget_capped');
      assert.equal(group.budgetReason, 'run_tokens');
      assert.ok(group.lanes.every(lane => lane.status === 'failed' && lane.budgetReason === 'run_tokens' && /1024/.test(lane.error)));
      assert.match(message.text, /Потоки не запускались.*лимита токенов.*1024/iu);
      assert.equal(final.summary, message.text);
      assert.equal(group.synthesisSummary, message.text);
    } else assert.equal(message.metadata.budgetReason, undefined);
    assert.equal(final.metrics.totalUsd, 0);
    assert.deepEqual(f.workers, []);
    assert.deepEqual(f.memory, []);
  });
}

test('a budgeted two-lane result keeps its metrics, answer and one memory', { timeout: 3000 }, async t => {
  const f = await setup(t, step => ({ text: 'result-' + step, tokensIn: 100, tokensOut: 7, costUsd: 0.05 }));
  const { final, group, message } = await f.run();
  assert.equal(final.status, 'completed');
  assert.equal(group.status, 'completed');
  assert.equal(final.metrics.totalTokensIn, 300);
  assert.equal(final.metrics.totalTokensOut, 21);
  assert.equal(message.text, 'result-synthesis');
  assert.equal(f.memory.length, 1);
});
