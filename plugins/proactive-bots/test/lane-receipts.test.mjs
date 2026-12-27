import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { LaneManager } from '../core/execution/lane-manager.js';

async function launch(t, invokeIsolatedWorker, { maxUsdPerRun = 1, subscription = false } = {}) {
  const reservations = [], settlements = [], memory = [];
  const pinnedRoute = subscription ? { provider: 'zai', model: 'glm-5.3-flash' }
    : { provider: 'deepseek-official', model: 'deepseek-flash' };
  const bot = {
    id: 'dot', modelRouting: { pinnedRoute, maxParallelWorkers: 1 }, governance: { budgets: { maxUsdPerRun } },
  };
  const manager = new LaneManager({
    botRunner: { invokeIsolatedWorker },
    memoryIngestor: { async ingestTurn(turn) { memory.push(turn); } },
    cashGuard: {
      evaluatePreStep: () => ({ allowed: true, marginalCashUsd: subscription ? 0 : 0.125 }),
      reserveSpend({ estimatedUsd }) {
        return { ok: true, reservationId: reservations.push(estimatedUsd), reservedUsd: estimatedUsd };
      },
      settleSpend({ reservationId, actualUsd, releaseOnly }) { settlements.push([reservationId, actualUsd, releaseOnly]); },
    },
  });
  t.after(() => manager.dispose());
  const started = await manager.launchGroup({ bot, originalPrompt: 'Study', lanes: ['A', 'B'] });
  return { ...started, manager, reservations, settlements, memory };
}

for (const subscription of [false, true]) {
  test('failed lane, partial receipt and rejected synthesis settle once on ' + (subscription ? 'subscription' : 'cash'), async t => {
    const reserve = subscription ? 0 : 0.125;
    const f = await launch(t, ({ attempt, purpose, runId }) => {
      assert.equal(attempt.reservedUsd, reserve);
      if (runId.includes('_L1_')) {
        Object.assign(attempt, { costUsd: reserve, tokensIn: 31, tokensOut: 0, usageIncomplete: true, toolCallCount: 1 });
        throw new Error('partial activation');
      }
      if (purpose === 'synthesis') {
        Object.assign(attempt, { tokensIn: 4, tokensOut: 3, costUsd: reserve / 2 });
        throw new Error('rejected synthesis');
      }
      Object.assign(attempt, { costUsd: reserve, tokensIn: 2, tokensOut: 1 });
      return { text: 'Valid finding', tokensIn: 0, tokensOut: 8, costUsd: reserve, usageIncomplete: true };
    }, { subscription });
    const final = await f.donePromise;
    assert.deepEqual(final.metrics, {
      totalTokensIn: 35, totalTokensOut: 11, totalUsd: reserve * 2.5, toolCallCount: 1, usageIncomplete: true,
    });
    assert.deepEqual(f.settlements, [[1, reserve, false], [2, reserve, false], [3, reserve / 2, false]]);
    assert.equal(final.combinedAll, false);
    assert.match(final.synthesisSummary, /Valid finding/);
    assert.deepEqual(f.memory, []);
  });
}

test('preflight denial releases reservations without billing policy text', async t => {
  const f = await launch(t, ({ runId }) => {
    if (runId.includes('_L1_')) throw new Error('No permitted tool');
    return { policyDenied: true, summary: 'denied', tokensIn: 0, tokensOut: 0, costUsd: 0 };
  });
  const final = await f.donePromise;
  assert.equal(final.status, 'failed');
  assert.deepEqual(f.settlements, [[1, 0, true], [2, 0, true]]);
  assert.equal(final.metrics.totalUsd, 0);
});

test('a failed attempt over budget stops the queue before another paid call', async t => {
  const f = await launch(t, ({ attempt }) => {
    Object.assign(attempt, { costUsd: 0.5, tokensIn: 60, tokensOut: 10 });
    throw new Error('worker failed');
  }, { maxUsdPerRun: 0.25 });
  const final = await f.donePromise;
  assert.equal(final.error, 'budget_capped');
  assert.equal(final.metrics.totalUsd, 0.5);
  assert.deepEqual(f.settlements, [[1, 0.5, false]]);
  assert.deepEqual(f.memory, []);
});

test('cancellation snapshots already received usage and settles a late receipt only once', async t => {
  const gate = Promise.withResolvers();
  const f = await launch(t, ({ attempt }) => {
    Object.assign(attempt, { costUsd: attempt.reservedUsd, tokensIn: 13, usageIncomplete: true });
    return gate.promise;
  });
  await f.manager.cancelGroup({ groupId: f.group.groupId });
  const final = await f.donePromise;
  assert.equal(final.status, 'cancelled');
  assert.equal(final.metrics.totalUsd, 0.125);
  assert.equal(final.metrics.totalTokensIn, 13);
  assert.equal(final.metrics.usageIncomplete, true);
  gate.resolve({ text: 'late result', tokensIn: 13, tokensOut: 4, costUsd: 0.0625 });
  await tick();
  assert.deepEqual(f.settlements, [[1, 0.0625, false]]);
  assert.deepEqual(f.manager.listGroups()[0], final);
  assert.deepEqual(f.memory, []);
});
