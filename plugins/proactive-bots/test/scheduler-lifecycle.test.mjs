import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createProactiveBotsRuntime } from '../index.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';

const botId = 'bot_prime';
const now = '2026-03-08T10:00:00.000Z';
const overdue = '2026-03-08T09:55:00.000Z';
const interval = id => ({
  id, kind: 'interval', interval: { everyMs: 60_000 }, promptTemplate: 'Check the plan',
  misfirePolicy: 'run_once_coalesced', runtimeState: { nextFireAt: overdue },
});

function fixture(t) {
  const clock = () => new Date(now);
  const repository = new MemoryProactiveRepository({ clock });
  // Drive the real scheduler callback directly, without sleeping or ticking other features.
  const intervals = t.mock.method(globalThis, 'setInterval');
  const schedulerPollMs = 3_654_321;
  async function start(botRunner) {
    const runtime = await createProactiveBotsRuntime({}, { enableSchedulerLoop: true, schedulerPollMs }, {
      clock, repository, botRunner, env: {}, dbPath: ':memory:', forensicJsonlPath: null,
      fetchImpl: async () => { throw Error('offline'); },
    });
    t.after(() => runtime.dispose());
    const [poll] = intervals.mock.calls.findLast(c => c.arguments[1] === schedulerPollMs).arguments;
    return { runtime, poll };
  }
  return { repository, start };
}

test('resume during global cleanup survives a cold start', async t => {
  const { repository, start } = fixture(t);
  const { runtime: { killSwitch, attentionState, dispose } } = await start();
  const release = Promise.withResolvers();
  killSwitch.registerActuatorRelease('slow', () => release.promise);
  const controller = new AbortController();
  killSwitch.registerRunController('active', botId, controller);
  const pausing = killSwitch.triggerGlobal();
  assert.ok(controller.signal.aborted);
  assert.ok(killSwitch.isGlobalPaused());
  try {
    await killSwitch.resumeGlobal();
  } finally { release.resolve(); }
  await pausing;
  assert.equal(killSwitch.isGlobalPaused(), false);
  assert.equal(attentionState.globalPaused, false);
  assert.equal((await repository.getSettings()).globalPaused, false);
  await dispose();
  const { runtime } = await start();
  assert.equal(runtime.killSwitch.isGlobalPaused(), false);
  assert.equal(runtime.attentionState.globalPaused, false);
});

test('unloading mid-list keeps a completed trigger and leaves interrupted work due', async t => {
  const { repository, start } = fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const runner = {
    async executeTick({ trigger }) {
      calls.push(trigger.id);
      if (trigger.id === 'second') {
        entered.resolve();
        await release.promise;
      }
      return { run: { status: 'completed' } };
    },
  };
  const { runtime, poll } = await start(runner);
  await repository.saveTriggers(botId, [interval('first'), interval('second')]);
  const polling = poll();
  await entered.promise;
  try {
    await runtime.dispose();
  } finally { release.resolve(); }
  await polling;
  const [first, second] = await repository.getTriggers(botId);
  assert.equal(first.runtimeState.lastOutcome, 'acted');
  assert.equal(first.runtimeState.nextFireAt, '2026-03-08T10:01:00.000Z');
  assert.equal(second.runtimeState.nextFireAt, overdue);
  await (await start(runner)).poll();
  assert.deepEqual(calls, ['first', 'second', 'second']);
});

test('unloading waits for the started trigger write before closing storage', async t => {
  const { repository, start } = fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const events = [];
  const { runtime, poll } = await start({
    async executeTick() { return { envelope: {} }; },
  });
  await repository.saveTriggers(botId, [interval('first')]);
  const save = repository.updateTriggerRuntimeStates.bind(repository);
  repository.updateTriggerRuntimeStates = async (...args) => {
    entered.resolve();
    await release.promise;
    events.push('write');
    return save(...args);
  };
  repository.close = async () => { events.push('close'); };
  const polling = poll();
  await entered.promise;
  const disposing = runtime.dispose();
  await setImmediate();
  release.resolve();
  await Promise.all([disposing, polling]);
  assert.deepEqual(events, ['write', 'close']);
  assert.equal((await repository.getTriggers(botId))[0].runtimeState.lastOutcome, 'delivered');
});

test('a saved run prevents a second execution if the trigger write failed before restart', async t => {
  const { repository, start } = fixture(t);
  const calls = [];
  async function attempt(seed = false) {
    const { runtime, poll } = await start();
    if (seed) await repository.saveTriggers(botId, [interval('first')]);
    // Keep BotRunner admission and duplicate lookup, replacing only the worker.
    runtime.botRunner._executeTick = async ({ bot, trigger, runId }) => {
      calls.push(trigger.id);
      const run = await repository.saveRun({ id: runId, botId: bot.id, triggerId: trigger.id,
        triggerKind: trigger.kind, status: 'completed' });
      return { run };
    };
    await poll();
    await runtime.dispose();
  }
  const save = repository.updateTriggerRuntimeStates;
  repository.updateTriggerRuntimeStates = async () => { throw Error('write unavailable'); };
  await attempt(true);
  repository.updateTriggerRuntimeStates = save;
  assert.equal((await repository.getTriggers(botId))[0].runtimeState.nextFireAt, overdue);
  await attempt();
  assert.deepEqual(calls, ['first']);
  assert.equal((await repository.getTriggers(botId))[0].runtimeState.lastOutcome, 'acted');
});

test('distinct triggers, bounded catch-up runs and subsequent slots keep separate identities', async t => {
  const { repository, start } = fixture(t);
  const runs = [];
  const { poll } = await start({
    async executeTick({ runId }) {
      runs.push(runId);
      return { run: { status: 'completed' } };
    },
  });
  await repository.saveTriggers(botId, [
    interval('first'), { ...interval('second'), misfirePolicy: 'catch_up_bounded' },
  ]);
  await poll();
  assert.equal(runs.length, 4);
  const next = interval('first');
  next.runtimeState.nextFireAt = now;
  await repository.saveTriggers(botId, [next]);
  await poll();
  assert.equal(runs.length, 5);
  assert.equal(new Set(runs).size, 5);
});
