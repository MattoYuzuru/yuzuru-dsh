import test from 'node:test';
import assert from 'node:assert/strict';
import { launchSelfRepairSession } from '../core/prime/self-runtime.js';
import { CashGuard } from '../core/execution/cash-guard.js';
import { ProactiveJobsAnchor } from '../core/execution/jobs-anchor.js';
import { MissionStateMachine } from '../core/governor/mission-sm.js';
import { KillSwitch } from '../core/security/kill-switch.js';
import { RedactionEngine } from '../core/security/redactor.js';

const route = { provider: 'deepseek-official', model: 'deepseek-chat' };
const success = { text: '3 tests pass', status: 'completed', checks: { executedChecks: 3, failedChecks: 0 } };

function fixture(result = success) {
  const calls = [], messages = [], activations = [], transitions = [];
  let mission = null, disposed = 0;
  const started = Promise.withResolvers();
  const done = Promise.withResolvers();
  const repository = {
    async saveMission(data) { mission = data; return data; },
    async getMission() { return mission; },
    async appendChatMessage(message) { messages.push(message); return message; },
  };
  const bot = {
    id: 'bot_prime', status: 'active', governance: { budgets: { maxStepsPerRun: 4 } },
    modelRouting: { billingPolicy: 'unrestricted' },
  };
  const killSwitch = new KillSwitch();
  const register = killSwitch.registerRunController.bind(killSwitch);
  killSwitch.registerRunController = (...args) => {
    const off = register(...args);
    return () => { off(); done.resolve(); };
  };
  const services = {
    repository, killSwitch, redactor: new RedactionEngine(),
    missionSm: new MissionStateMachine({ repository }),
    cashGuard: new CashGuard(), jobsAnchor: new ProactiveJobsAnchor(),
    modelRouter: { resolveRoute: () => ({ action: 'selected', selected: route }) },
    botRunner: { async _resolvePreparedAgentOptions(selected) { return selected; } },
    ctx: { subagents: { async startActivation(spec) {
      activations.push(spec);
      started.resolve();
      return { result, dispose() { disposed++; } };
    } } },
    callManager: {
      getState: () => ({ activeCall: { callId: 'original', botId: bot.id } }),
      async announceSystemMessage(...args) { calls.push(args); },
    },
  };
  const transition = services.missionSm.transition.bind(services.missionSm);
  services.missionSm.transition = (...args) => { transitions.push(args); return transition(...args); };
  const launch = options => launchSelfRepairSession({ bot, services, issueSummary: 'repair', endCallOnComplete: true, ...options });
  const finish = async () => {
    await done.promise;
    assert.equal(services.jobsAnchor.active.size, 0);
    assert.equal(services.cashGuard._reservations.size, 0);
    assert.equal(killSwitch._controllers.size, 0);
    return mission.status;
  };
  return { services, bot, launch, finish, calls, messages, activations, transitions, started: started.promise, disposed: () => disposed };
}

test('self-repair requires explicit, consistent counters and never derives evidence from prose', async () => {
  for (const fields of [
    {}, { checks: { executedChecks: 3 } }, { checks: { executedChecks: '3', failedChecks: 0 } },
    { checks: { executedChecks: 0, failedChecks: 0 } }, { checks: { executedChecks: 3, failedChecks: 1 } },
    { ...success, testsPassed: false }, { ...success, failedChecks: 2 }, { ...success, skippedChecks: 1 },
  ]) {
    const f = fixture({ text: '56/56 tests pass', stopReason: 'completed', ...fields });
    assert.equal((await f.launch()).launched, true);
    assert.equal(await f.finish(), 'waiting_approval');
    assert.deepEqual(f.transitions.map(t => t[1]), ['waiting_approval']);
    assert.equal(f.messages[0].metadata.verified, false);
    assert.equal(f.calls[0][2].endCallAfter, false);
  }
});

test('verified repair settles actual spend and only ends its own call', async () => {
  const f = fixture({ ...success, usage: { costUsd: 0.02 } });
  await f.launch();
  assert.equal(await f.finish(), 'completed');
  assert.equal(f.messages[0].metadata.testsPassed, true);
  assert.equal(f.calls[0][2].endCallAfter, true);
  assert.equal(f.services.cashGuard.getDailyCashUsd(), 0.02);
  assert.equal(f.activations[0].agentOptions.maxSteps, 4);
  assert.equal(f.disposed(), 1);
  const second = fixture();
  await second.launch();
  second.services.callManager.getState = () => ({ activeCall: { callId: 'different', botId: second.bot.id } });
  assert.equal(await second.finish(), 'completed');
  assert.equal(second.calls.length, 0);
});

test('blocked route, missing guard, dry run, pause and depleted budgets never dispatch', async () => {
  for (const configure of [
    f => { f.services.killSwitch.globalPaused = true; },
    f => { f.bot.status = 'paused'; },
    f => { f.bot.governance.defaultMode = 'dry_run'; },
    f => { f.bot.governance.riskOverrides = { L2: 'dry_run' }; },
    f => { f.bot.modelRouting.billingPolicy = 'free_only'; },
    f => { f.services.modelRouter.resolveRoute = () => ({ selected: null, action: 'pause_and_ask' }); },
    f => { f.services.cashGuard = null; },
    f => { f.bot.governance.budgets.maxUsdPerDay = 0; },
    f => { f.bot.governance.budgets.maxUsdPerRun = 0; },
    f => { f.bot.modelRouting.cashGuard = { hardCapDailyUsd: 0 }; },
    () => ({ dryRun: true }), () => ({ readOnly: true }), () => ({ signal: AbortSignal.abort() }),
  ]) {
    const f = fixture();
    assert.equal((await f.launch(configure(f))).launched, false);
    assert.equal(f.activations.length, 0);
    assert.equal(await f.services.repository.getMission(), null);
    assert.equal(f.services.cashGuard?._reservations.size ?? 0, 0);
  }
});

test('interruption overrides successful counters, and no secret reaches prompts or records', async () => {
  const marker = 'syntheticSensitiveValue';
  for (const fields of [{ stopReason: 'error' }, { stopReason: 'max_tokens' }, { status: 'aborted' }, { interrupted: true }]) {
    const f = fixture({ ...success, ...fields, text: marker });
    f.services.redactor.registerSecret('fixture', marker);
    await f.launch({ issueSummary: marker, reproductionSteps: marker });
    assert.equal(await f.finish(), 'failed');
    assert.equal(f.calls.length, 0);
    assert.equal(JSON.stringify([f.messages, f.activations, f.transitions, await f.services.repository.getMission()]).includes(marker), false);
  }
});

test('cancel drains hung child, disposes it and suppresses late success', async () => {
  for (const cancel of [f => f.services.jobsAnchor.abortAll(), f => f.services.killSwitch.abortAllRuns()]) {
    const pending = Promise.withResolvers();
    const f = fixture(pending.promise);
    await f.launch();
    await f.started;
    cancel(f);
    assert.equal(await f.finish(), 'cancelled');
    pending.resolve(success);
    assert.equal(f.disposed(), 1);
    assert.equal(f.calls.length + f.messages.length, 0);
  }
});

test('route changes and cancellation while preparing block activation and release reserved cash', async () => {
  for (const abort of [true, false]) {
    const f = fixture();
    f.services.botRunner._resolvePreparedAgentOptions = async () => {
      if (abort) f.services.killSwitch.abortAllRuns();
      return abort ? route : { ...route, provider: 'openai' };
    };
    await f.launch();
    assert.equal(await f.finish(), abort ? 'cancelled' : 'failed');
    assert.equal(f.services.cashGuard.getDailyCashUsd(), 0);
    assert.equal(f.activations.length, 0);
  }
});

test('ambiguous evidence and failed review writes cannot turn into verified completion', async () => {
  for (const result of [{ ...success, status: undefined }, { ...success, checks: { ...success.checks, status: 'aborted' } }]) {
    const f = fixture(result);
    await f.launch();
    assert.equal(await f.finish(), 'waiting_approval');
  }
  const f = fixture({ text: '3 tests pass' });
  const transition = f.services.missionSm.transition;
  f.services.missionSm.transition = async (...args) => {
    if (args[1] === 'waiting_approval') throw new Error('review unavailable');
    return transition(...args);
  };
  await f.launch();
  assert.equal(await f.finish(), 'failed');
  assert.equal(f.messages[0].metadata.verified, false);
  assert.equal(f.calls.length, 0);
});

test('failed chat delivery never reopens a completed mission or ends a call', async () => {
  const f = fixture();
  f.services.repository.appendChatMessage = async () => { throw new Error('offline'); };
  await f.launch();
  assert.equal(await f.finish(), 'completed');
  assert.deepEqual(f.transitions.map(t => t[1]), ['completed']);
  assert.equal(f.calls.length, 0);
});
