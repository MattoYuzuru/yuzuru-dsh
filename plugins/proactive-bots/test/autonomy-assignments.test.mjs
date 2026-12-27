import test from 'node:test';
import assert from 'node:assert/strict';
import { createAssignments } from '../core/autonomy/assignments.js';
import { BotRunner } from '../core/execution/bot-runner.js';
import { ModelRouter } from '../core/execution/model-router.js';
import { ProactiveJobsAnchor } from '../core/execution/jobs-anchor.js';
import { CashGuard } from '../core/execution/cash-guard.js';
import { RiskPolicyGate } from '../core/security/policy-gate.js';
import { RedactionEngine } from '../core/security/redactor.js';
import { KillSwitch } from '../core/security/kill-switch.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { DomainProactiveRepository } from '../core/storage/domain-repository.js';
import { validateBotManifest } from '../core/domain/schemas.js';
import { InitiativeGovernor } from '../core/governor/initiative-governor.js';
import { MissionStateMachine } from '../core/governor/mission-sm.js';
import { createPrimeToolHandlers } from '../core/prime/prime-tools.js';
import { ConflictError, PolicyDeniedError, ValidationError } from '../core/shared/errors.js';

const spec = {
  action: 'create', botId: 'dot', title: 'Compare two drafts', objective: 'Check the structure of the supplied drafts',
  successCriteria: ['List the missing sections', 'Recommend the shortest coherent outline'],
  cadenceMinutes: 60, activate: true,
};
const sample = { outcome: 'submitted', note: 'Missing an introduction', refs: ['https://example.org/draft'] };
function domainStorage() {
  const tables = new Map();
  return { async open() { return {
    table(id) {
      if (!tables.has(id)) {
        const map = new Map();
        tables.set(id, { get: k => map.get(k), put: async (k, v) => map.set(k, structuredClone(v)),
          keys: () => map.keys(), entries: () => map.entries(), delete: async k => map.delete(k) });
      }
      return tables.get(id);
    },
    close: async () => {},
  }; } };
}

async function fixture(t, { storage, worker, bot = {}, time } = {}) {
  const state = time ?? { now: Date.parse('2026-03-29T00:55:00Z') };
  const clock = () => new Date(state.now);
  const repository = storage ? await DomainProactiveRepository.open(storage, { clock }) : new MemoryProactiveRepository({ clock });
  if (!await repository.getBot('dot')) await repository.saveBot(validateBotManifest({
    name: 'Test', id: 'dot', status: 'active', ...bot,
    modelRouting: { primary: { provider: 'qwen-token-plan-individual', model: 'deepseek-v4.1-flash' } },
  }));
  const events = [], calls = [];
  const cashGuard = new CashGuard({ clock });
  const killSwitch = new KillSwitch({ repository });
  const services = {
    repository, killSwitch, cashGuard, features: {}, redactor: new RedactionEngine(),
    modelRouter: new ModelRouter({ cashGuard }), jobsAnchor: new ProactiveJobsAnchor(),
    missionSm: new MissionStateMachine({ repository, clock }),
    eventBus: { publish(type, payload) { events.push({ type, payload }); } },
    governor: new InitiativeGovernor({ killSwitch, clock }), policyGate: new RiskPolicyGate({ repository, clock }),
  };
  services.botRunner = new BotRunner({
    ...services, clock, servicesRef: services, workerInvoker: async options => {
      calls.push(options);
      const data = worker ? await worker(options, calls.length) : sample;
      return { bodyMarkdown: typeof data === 'string' ? data : JSON.stringify(data), tokensIn: 100, tokensOut: 20 };
    },
  });
  const feature = services.features.autonomy = createAssignments(services, { clock });
  t.after(async () => { await feature.dispose(); services.policyGate.dispose?.(); await repository.close(); });
  const post = async body => (await feature.handle({ method: 'POST', body })).mission;
  const control = (m, action, input = {}) => post({ missionId: m.id, expectedRevision: m.revision, action, ...input });
  const get = m => repository.getMission(m.id);
  const advance = minutes => { state.now += minutes * 60_000; };
  const run = async m => { await feature.tick(); await feature.idle(); return get(m); };
  return { services, feature, repository, clock, time: state, calls, events, post, get, control, advance, run };
}

test('durable assignment advances one milestone, resumes across restart without a burst, requires inspection', async t => {
  const storage = domainStorage();
  const first = await fixture(t, { storage });
  const created = await first.post({ ...spec, startAt: '2026-03-29T03:00:00+02:00' });
  assert.equal((await first.run(created)).revision, created.revision);
  first.advance(5);
  await Promise.all(Array.from({ length: 60 }, () => first.feature.tick()));
  await first.feature.idle();
  const m = await first.get(created);
  assert.equal(first.calls.length, 1);
  assert.equal(first.calls[0].readOnly, true);
  assert.equal(first.calls[0].onToolCall('bot_trigger_now', {}).abort, true);
  assert.equal(m.steps[0].checkpointNote, sample.note);
  assert.deepEqual(m.steps[0].artifactRefs, sample.refs);
  assert.equal(m.currentStepIndex, 1);
  assert.equal(m.nextCheckAt, '2026-03-29T02:00:00.000Z');
  assert.equal((await first.repository.getRun(m.runIds[0])).missionId, m.id);
  assert.equal((await first.repository.listDeliveries()).length, 0);
  assert.equal((await first.repository.listChatMessages('dot')).length, 0);
  assert.ok(!JSON.stringify(await first.repository.listRuns()).includes(sample.note));
  await assert.rejects(first.control(m, 'accept'), ConflictError);
  await first.feature.dispose();
  first.advance(60 * 72);
  const next = await fixture(t, { storage, time: first.time });
  await next.feature.start();
  await next.feature.idle();
  const reviewed = await next.run(m);
  assert.equal(next.calls.length, 1);
  assert.match(next.calls[0].prompt, /Missing an introduction/);
  assert.equal(reviewed.status, 'waiting_external');
  assert.equal(reviewed.assignment.lastOutcome, 'review');
  assert.equal(reviewed.runIds.length, 2);
  assert.equal(new Set(reviewed.runIds).size, 2);
  const sentBack = await next.control(reviewed, 'return', { stepIndex: 0, guidance: 'Include a generic sample' });
  assert.equal(sentBack.status, 'paused');
  await next.control(sentBack, 'resume');
  const corrected = await next.run(m);
  assert.match(next.calls.at(-1).prompt, /Include a generic sample/);
  const accepted = await next.control(corrected, 'accept');
  assert.equal(accepted.status, 'completed');
  await assert.rejects(next.control(accepted, 'resume'), ConflictError);
  assert.ok(next.events.some(e => e.type === 'mission/updated' && e.payload.mission.status === 'completed'));
});

test('agent proposals are inert and legacy lifecycle, custom ids and cross-bot calls cannot mutate an assignment', async t => {
  const f = await fixture(t);
  const handlers = createPrimeToolHandlers(f.services);
  const invoke = (args, botId = 'dot') => handlers.bot_mission_manage(args, { _callerContext: { kind: 'agent_tool', botId } });
  const body = { action: 'propose_assignment', botId: 'dot', payload: { ...spec, status: 'active' } };
  await assert.rejects(invoke(body, 'another'), PolicyDeniedError);
  const { mission } = await invoke(body);
  assert.equal(mission.status, 'draft');
  assert.equal((await f.run(mission)).revision, 1);
  assert.equal((await invoke({ action: 'list_assignments' })).assignments.length, 1);
  await assert.rejects(invoke({ action: 'list_assignments', botId: 'another' }), PolicyDeniedError);
  for (const action of ['activate', 'resume', 'pause', 'checkpoint', 'complete', 'link_daily_task']) {
    await assert.rejects(invoke({ action, missionId: mission.id }), PolicyDeniedError);
  }
  const created = await invoke({ action: 'create', botId: 'dot', payload: { ...mission, status: 'active' } });
  assert.notEqual(created.mission.id, mission.id);
  assert.equal(created.mission.assignment, undefined);
  await f.run(mission);
  assert.equal(f.calls.length, 0);
  await f.control(mission, 'activate');
  assert.equal((await f.run(mission)).currentStepIndex, 1);
});

test('invalid input, overlong fields, duplicate criteria, dates and registered secrets do not enter storage', async t => {
  const f = await fixture(t);
  f.services.redactor.registerSecret('fixture', 'synthetic-value-under-test');
  for (const patch of [
    { title: '' }, { objective: 'synthetic-value-under-test' }, { title: 'password=abc' },
    { deadlineAt: '2026-03-28T00:00:00Z' }, { deadlineAt: '2027-02-29T07:30:00Z' },
    { startAt: '2026-03-29T05:30' }, { startAt: '2026-06-02T03:00:00Z', deadlineAt: '2026-06-01T04:00:00Z' },
    { cadenceMinutes: 14 }, { cadenceMinutes: NaN }, { cadenceMinutes: 'daily' }, { successCriteria: [] },
    { successCriteria: ['one', ' one '] }, { successCriteria: ['z'.repeat(241)] }, { objective: 'z'.repeat(4001) },
  ]) await assert.rejects(f.post({ ...spec, ...patch }), ValidationError);
  assert.deepEqual(await f.repository.listMissions(), []);
});

test('scheduled and manual run claims obey kill switches, settings, dates, and stale owner revisions', async t => {
  const f = await fixture(t);
  const initial = await f.post({ ...spec, deadlineAt: '2026-03-29T03:00:00Z' });
  await f.repository.saveSettings({ dotsEnabled: false });
  await assert.rejects(f.control(initial, 'run'), PolicyDeniedError);
  await f.run(initial);
  await f.repository.saveSettings({ dotsEnabled: true, globalPaused: true });
  await f.run(initial);
  await f.repository.saveSettings({ globalPaused: false });
  f.services.killSwitch.pausedBots.add('dot');
  await f.run(initial);
  assert.equal(f.calls.length, 0);
  f.services.killSwitch.pausedBots.delete('dot');
  const pause = await f.control(initial, 'pause', { pauseUntil: '2026-03-29T01:15:00Z' });
  await assert.rejects(f.control(initial, 'resume'), ConflictError);
  f.advance(19);
  assert.equal((await f.run(pause)).status, 'paused');
  f.advance(1);
  await f.run(pause);
  const partial = await f.run(pause);
  assert.equal(partial.steps[0].status, 'done');
  f.advance(120);
  const expired = await f.run(partial);
  assert.equal(expired.assignment.lastOutcome, 'deadline');
  assert.equal(f.calls.length, 1);
  await assert.rejects(f.control(expired, 'resume'), ConflictError);
  const updated = await f.control(expired, 'edit', { deadlineAt: null, guidance: 'Use plain language' });
  await f.control(updated, 'resume');
  assert.equal((await f.run(updated)).assignment.lastOutcome, 'review');
});

test('pausing or cancelling the actual worker fences a late completion and never records false progress', async t => {
  for (const action of ['cancel', 'pause']) {
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const f = await fixture(t, { worker: async opt => { entered.resolve(opt); await gate.promise; return sample; } });
    const m = await f.post(spec);
    const claimed = await f.control(m, 'run');
    const { signal } = await entered.promise;
    const updated = await f.control(claimed, action);
    assert.ok(signal.aborted);
    gate.resolve();
    await f.feature.idle();
    assert.deepEqual(await f.get(m), updated);
    assert.equal(updated.steps[0].status, 'pending');
    assert.equal(updated.assignment.inFlight, null);
  }
});

test('restart during an ambiguous claim parks it without replay, even after an old worker returns', async t => {
  const storage = domainStorage();
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const f = await fixture(t, { storage, worker: async () => { entered.resolve(); await gate.promise; return sample; } });
  const m = await f.post(spec);
  await f.feature.tick();
  await entered.promise;
  await f.feature.dispose();
  const next = await fixture(t, { storage, time: f.time });
  const interrupted = await next.run(m);
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(interrupted.assignment.lastOutcome, 'interrupted');
  assert.equal(interrupted.status, 'stalled');
  assert.deepEqual(await next.run(m), interrupted);
  assert.equal(next.calls.length, 0);
});

test('checkpoint validation rejects malformed output, secret-bearing links, unverified online work and dry runs', async t => {
  for (const [result, outcome, extra = {}, bot = {}] of [
    ['completed!', 'invalid'], [{ outcome: 'submitted', note: '' }, 'invalid'],
    [{ ...sample, refs: ['javascript:alert(0)'] }, 'invalid'],
    [{ ...sample, refs: ['https://example.org/?secret=abc'] }, 'invalid'],
    [{ ...sample, refs: ['https://name:pass@example.org/'] }, 'invalid'],
    [{ ...sample, outcome: 'blocked' }, 'blocked'],
    [sample, 'failed', { objective: 'Search the web for concise outlines' }],
    [sample, 'dry_run', {}, { governance: { defaultMode: 'dry_run' } }],
    [sample, 'approval', {}, { governance: { riskOverrides: { L1: 'ask_first' } } }],
  ]) {
    const f = await fixture(t, { worker: () => result, bot });
    const m = await f.run(await f.post({ ...spec, ...extra }));
    assert.equal(m.assignment.lastOutcome, outcome);
    assert.notEqual(m.steps[0].status, 'done');
    assert.equal(m.nextCheckAt, null);
    if (outcome === 'approval') assert.equal(f.calls.length, 0);
  }
});

test('three identical partial observations stall further automatic work, with the evidence intact', async t => {
  const f = await fixture(t, { worker: () => ({ ...sample, outcome: 'progress' }) });
  const m = await f.post(spec);
  for (let n = 0; n < 9; n++) { await f.run(m); f.advance(61); }
  const stalled = await f.get(m);
  assert.equal(f.calls.length, 3);
  assert.equal(stalled.status, 'stalled');
  assert.equal(stalled.stallState.stallReason, 'repeated_progress_hash_3x');
  assert.equal(stalled.steps[0].checkpointNote, sample.note);
  assert.equal(stalled.assignment.history.length, 7);
});

test('retries share one creation across concurrent HTTP requests and cold reopen, new intent conflicts', async t => {
  const storage = domainStorage();
  const first = await fixture(t, { storage });
  const request = { ...spec, requestKey: 'owner-form-session-1' };
  const results = await Promise.all(Array.from({ length: 64 }, () => first.post(request)));
  assert.equal(new Set(results.map(m => m.id)).size, 1);
  assert.equal((await first.repository.listMissions()).length, 1);
  const completed = await first.run(results[0]);
  assert.equal(completed.assignment.runCount, 1);
  await first.feature.dispose();
  const second = await fixture(t, { storage });
  assert.deepEqual(await second.post(request), completed);
  await assert.rejects(second.post({ ...request, objective: 'Different' }), ConflictError);
  await assert.rejects(second.post({ ...request, requestKey: 'x' }), ValidationError);
  assert.equal((await second.repository.listMissions()).length, 1);
});

test('changing the cadence updates the next check and controls cannot rewrite past criteria', async t => {
  const f = await fixture(t);
  const m = await f.run(await f.post(spec));
  f.advance(5);
  const changed = await f.control(m, 'edit', { cadenceMinutes: 15 });
  assert.equal(Date.parse(changed.nextCheckAt) - +f.clock(), 10 * 60_000);
  await assert.rejects(f.control(changed, 'edit', { objective: 'Quietly move the goalposts' }), ConflictError);
  await assert.rejects(f.control(changed, 'edit', { successCriteria: ['Something unrelated'] }), ConflictError);
  f.advance(9);
  await f.run(changed);
  assert.equal(f.calls.length, 1);
  f.advance(1);
  assert.equal((await f.run(changed)).assignment.lastOutcome, 'review');
  assert.equal(f.calls.length, 2);
});

test('stage zero suppresses work at a spent daily cap and the normal worker budget gates remain in force', async t => {
  const f = await fixture(t);
  f.services.governor.attentionState.getBotSpendUsd = () => 1e4;
  const deferred = await f.run(await f.post(spec));
  assert.equal(deferred.assignment.lastOutcome, 'deferred');
  assert.equal((await f.repository.getRun(deferred.runIds[0])).status, 'preflight_skipped');
  assert.equal(f.calls.length, 0);
  assert.ok(Date.parse(deferred.nextCheckAt) > +f.clock());
  assert.equal(f.services.cashGuard._reservations.size, 0);
  const g = await fixture(t);
  await g.repository.saveSettings({ billingPolicy: 'free_only' });
  const local = await g.run(await g.post(spec));
  assert.equal(local.assignment.lastOutcome, 'submitted');
  assert.equal(g.calls[0].route.billingTier ?? g.calls[0].route.billing, 'free_local');
  const bot = await g.repository.getBot('dot');
  bot.modelRouting.pinnedRoute = { provider: 'openai', model: 'gpt-6.3-astra' };
  await g.repository.saveBot(bot, { expectedRevision: bot.revision });
  const blocked = await g.run(await g.post(spec));
  assert.equal(blocked.assignment.lastOutcome, 'budget');
  assert.equal(g.calls.length, 1);
});

test('deadline during work, and a reset with a late provider, cannot commit a checkpoint', async t => {
  for (const reset of [false, true]) {
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    const f = await fixture(t, { worker: async () => { entered.resolve(); await gate.promise; return sample; } });
    const m = await f.post({ ...spec, deadlineAt: new Date(+f.clock() + 60_000).toISOString() });
    await f.feature.tick();
    await entered.promise;
    if (reset) {
      await f.feature.reset();
      await f.repository.wipeAllData();
    } else f.advance(5);
    gate.resolve();
    await f.feature.idle();
    await new Promise(resolve => setImmediate(resolve));
    const after = await f.get(m);
    if (!reset) {
      assert.equal(after.status, 'paused');
      assert.equal(after.assignment.lastOutcome, 'deadline');
    }
    if (reset) assert.equal(after, null);
    else assert.equal(after.steps[0].status, 'pending');
    assert.ok(!f.events.some(e => e.payload?.mission?.steps[0].status === 'done'));
  }
});

test('a timed pause ends on the eligible poll and the earliest expiring task goes first', async t => {
  const f = await fixture(t);
  const end = ms => new Date(+f.clock() + ms).toISOString();
  const task = { ...spec, successCriteria: ['Present the outline'] };
  const first = await f.post({ ...task, deadlineAt: end(85_000) });
  const second = await f.post({ ...task, deadlineAt: end(75_000) });
  const paused = await f.control(second, 'pause', { pauseUntil: end(60_000) });
  f.advance(1);
  const result = await f.run(paused);
  assert.equal(result.assignment.lastOutcome, 'review');
  assert.equal((await f.get(first)).assignment.runCount, 0);
  assert.equal((await f.run(first)).assignment.lastOutcome, 'review');
  assert.equal(f.calls.length, 2);
});

test('seven bots, 15 assignments, pending work added mid-run and simultaneous polls preserve concurrency limits', async t => {
  const release = Promise.withResolvers(), entered = Promise.withResolvers();
  let active = 0, peak = 0, overlap = false;
  const byBot = new Set();
  const f = await fixture(t, { worker: async ({ bot }) => {
    if (byBot.has(bot.id)) overlap = true;
    byBot.add(bot.id);
    peak = Math.max(peak, ++active);
    if (active === 3) entered.resolve();
    await release.promise;
    byBot.delete(bot.id);
    active--;
    return sample;
  } });
  const baseBot = await f.repository.getBot('dot');
  const missions = [];
  for (let i = 0; i < 7; i++) {
    const botId = 'worker-' + i;
    await f.repository.saveBot(validateBotManifest({ ...baseBot, id: botId, slug: botId, name: botId }));
    for (let j = 0; j < 2; j++) {
      missions.push(await f.post({ ...spec, botId, title: botId + '-' + j, successCriteria: ['One outline'] }));
    }
  }
  await f.feature.tick();
  await entered.promise;
  try {
    assert.equal(f.calls.length, 3);
    const botId = f.calls[0].bot.id;
    const added = await f.post({ ...spec, botId, title: 'Added', successCriteria: ['One outline'],
      deadlineAt: new Date(+f.clock() + 27_000).toISOString() });
    missions.push(added);
    await assert.rejects(f.control(added, 'run'), ConflictError);
    await Promise.all(Array.from({ length: 60 }, () => f.feature.tick()));
    assert.equal(f.calls.length, 3);
    assert.equal((await f.get(added)).assignment.runCount, 0);
  } finally { release.resolve(); }
  await f.feature.idle();
  await f.run(missions[0]);
  assert.equal((await f.get(missions.at(-1))).assignment.lastOutcome, 'review');
  for (let i = 0; i < missions.length; i++) await f.run(missions[0]);
  for (const m of missions) {
    const finished = await f.get(m);
    assert.equal(finished.assignment.runCount, 1);
    assert.equal(finished.assignment.lastOutcome, 'review');
  }
  assert.equal(peak, 3);
  assert.equal(overlap, false);
  assert.equal(f.calls.length, missions.length);
  assert.equal((await f.repository.listDeliveries()).length, 0);
});

test('365 daily checkpoints carry the recurrence through history truncation and twelve repository reopenings', async t => {
  const storage = domainStorage();
  const worker = ({ prompt }) => {
    // No in-process accumulator. Recover only the last recorded step from the
    // real worker request, even after the 48-event and 256-run windows roll.
    const [prior] = JSON.parse(prompt.split('\n')[3]);
    const [n, sum] = prior.evidence ? prior.evidence.split(' ').map(Number) : [0, 0];
    const next = n + 1;
    return { outcome: next === 365 ? 'submitted' : 'progress', note: next + ' ' + (sum + next), refs: [] };
  };
  let f = await fixture(t, { storage, worker });
  const task = await f.post({ ...spec, title: 'Annual recurrence', objective: 'Sum the integers from 1 through 365',
    successCriteria: ['Show the count and cumulative sum, adding one number daily'], cadenceMinutes: 1440 });
  for (let day = 1; day <= 365; day++) {
    if (day > 1) f.advance(1440);
    if (day % 30 === 0) {
      await f.feature.dispose();
      f = await fixture(t, { storage, worker, time: f.time });
      await f.feature.start();
    }
    const result = await f.run(task);
    assert.equal(result.assignment.runCount, day);
    assert.equal(result.steps[0].checkpointNote, day + ' ' + (day * (day + 1) / 2));
    assert.equal(result.status, day === 365 ? 'waiting_external' : 'active');
  }
  const done = await f.get(task);
  assert.equal(done.steps[0].checkpointNote, '365 66795');
  assert.equal(done.assignment.history.length, 48);
  assert.equal(done.runIds.length, 256);
  const runs = await f.repository.listRuns({ missionId: task.id, limit: 500 });
  assert.equal(new Set(runs.map(run => run.id)).size, 365);
  assert.equal((await f.control(done, 'accept')).status, 'completed');
  assert.equal((await f.repository.listDeliveries()).length, 0);
});

test('assignment references stay in their own brief, confer no permission and cannot turn the next task into research', async t => {
  const link = 'https://example.org/press/report';
  const f = await fixture(t, { worker: () => ({ ...sample, refs: [link] }) });
  const decisions = [];
  const original = f.services.modelRouter.resolveRoute.bind(f.services.modelRouter);
  f.services.modelRouter.resolveRoute = args => { decisions.push(args); return original(args); };
  const m = await f.run(await f.post(spec));
  f.advance(60);
  assert.equal((await f.run(m)).assignment.lastOutcome, 'review');
  assert.ok(f.calls[1].prompt.includes(link));
  assert.equal(f.calls[1].readOnly, true);
  assert.equal(f.calls[1].onToolCall('bot_trigger_now', {}).abort, true);
  assert.equal(f.calls[1].onToolCall('bot_browser', { action: 'read', url: link }).abort, true);
  assert.equal(decisions[1].requiresTools, false);
  assert.equal(decisions[1].taskDomain, 'hybrid');
  assert.ok(!decisions[1].prompt.includes(link));
  const other = await f.run(await f.post({ ...spec, title: 'Another brief', objective: 'Separate calculation' }));
  assert.notEqual(other.id, m.id);
  assert.ok(!f.calls[2].prompt.includes(link));
  assert.equal((await f.repository.listChatMessages(spec.botId)).length, 0);
});

test('when mandatory research was skipped the unverified report is rejected but the model cost is retained', async t => {
  const f = await fixture(t);
  f.services.botRunner.workerInvoker = async () => ({
    bodyMarkdown: JSON.stringify(sample), tokensIn: 100, tokensOut: 25, costUsd: 0.016,
  });
  const m = await f.run(await f.post({ ...spec, objective: 'Search the web for paper prices' }));
  assert.equal(m.steps[0].status, 'pending');
  assert.equal(m.assignment.lastOutcome, 'failed');
  assert.equal(m.totalUsdSpent, 0.016);
  const run = await f.repository.getRun(m.runIds[0]);
  assert.equal(run.error, 'search_skipped');
  assert.equal(run.metrics.totalTokensIn, 100);
  assert.equal(run.metrics.totalTokensOut, 25);
  assert.equal(run.metrics.totalUsd, m.totalUsdSpent);
});

test('two returned criteria keep independent revision requests, the original conditions and execution order after restart', async t => {
  const storage = domainStorage();
  const f = await fixture(t, { storage });
  const task = await f.post({ ...spec, guidance: 'Keep both headings. Use only the supplied text.' });
  await f.run(task);
  f.advance(60);
  const review = await f.run(task);
  const one = await f.control(review, 'return', { stepIndex: 0, guidance: 'Count omissions in draft A.' });
  const both = await f.control(one, 'return', { stepIndex: 1, guidance: 'Give a two-line outline.' });
  assert.equal(both.assignment.guidance, task.assignment.guidance);
  assert.equal(both.currentStepIndex, 0);
  assert.deepEqual(both.assignment.history.slice(-2).map(row => row.stepIndex), [0, 1]);
  assert.equal(both.status, 'paused');
  assert.equal(both.nextCheckAt, null);
  await f.feature.dispose();
  const next = await fixture(t, { storage, time: f.time });
  await next.control(both, 'resume');
  const first = await next.run(task);
  const brief = index => JSON.parse(next.calls[index].prompt.split('\n')[1]);
  assert.equal(brief(0).ownerGuidance, task.assignment.guidance);
  assert.equal(brief(0).revisionRequest, 'Count omissions in draft A.');
  assert.doesNotMatch(next.calls[0].prompt, /two-line outline/);
  assert.equal(first.currentStepIndex, 1);
  next.advance(60);
  const done = await next.run(task);
  assert.equal(brief(1).ownerGuidance, task.assignment.guidance);
  assert.equal(brief(1).revisionRequest, 'Give a two-line outline.');
  assert.doesNotMatch(next.calls[1].prompt, /Count omissions/);
  assert.equal(done.assignment.lastOutcome, 'review');
  assert.equal((await next.control(done, 'accept')).status, 'completed');
});

test('a returned calculation can withdraw web lookup for one step without changing the selected bot or its next step', async t => {
  const reads = [];
  const f = await fixture(t, {
    bot: { capabilities: { browser: { mode: 'hybrid' } } },
    worker: ({ onToolCall }) => {
      reads.push(onToolCall('web_search', { query: 'example price' }));
      return sample;
    },
  });
  const task = await f.post({ ...spec, objective: 'Проверь в интернете две цены', successCriteria: ['Бумага', 'Краска'] });
  await f.run(task);
  f.advance(60);
  const review = await f.run(task);
  assert.equal(review.assignment.lastOutcome, 'review');
  const first = await f.control(review, 'return', { stepIndex: 0, guidance: 'Отмени веб-поиск. Возьми цену из моей сметы.' });
  const both = await f.control(first, 'return', { stepIndex: 1, guidance: 'Укажи валюту поставщика.' });
  await f.control(both, 'resume');
  await f.run(task);
  f.advance(60);
  const updated = await f.run(task);
  assert.deepEqual(reads.map(read => read.abort), [false, false, true, false]);
  assert.equal(reads[2].reason, 'web_lookup_cancelled');
  assert.equal(updated.assignment.lastOutcome, 'review');
  assert.equal((await f.repository.getBot(spec.botId)).capabilities.browser.mode, 'hybrid');
});

test('editing conditions to use only an offline estimate blocks a previously permitted lookup on the next step', async t => {
  const reads = [];
  const f = await fixture(t, {
    bot: { capabilities: { browser: { mode: 'hybrid' } } },
    worker: ({ onToolCall }) => {
      reads.push(onToolCall('web_fetch', { url: 'https://example.org/quote' }));
      return sample;
    },
  });
  const task = await f.post({ ...spec, objective: 'Проверь в интернете две цены', successCriteria: ['А', 'Б'] });
  const first = await f.run(task);
  await f.control(first, 'edit', { guidance: 'Не проверяй цены в интернете. Бери цену 500 ₽.' });
  f.advance(60);
  const review = await f.run(task);
  assert.deepEqual(reads.map(read => read.abort), [false, true]);
  assert.equal(review.assignment.lastOutcome, 'review');
});
