import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { BotRunner, parseDotChatBeatOutput } from '../core/execution/bot-runner.js';
import { ModelRouter } from '../core/execution/model-router.js';
import { explicitParallelPlan } from '../core/execution/parallel-plan.js';
import { createFeature as createPerformance } from '../core/features/performance.js';
import { LaneManager } from '../core/execution/lane-manager.js';
import { ProactiveJobsAnchor } from '../core/execution/jobs-anchor.js';
import { CashGuard } from '../core/execution/cash-guard.js';
import { SwarmOrchestrator } from '../core/execution/swarm-orchestrator.js';
import { RiskPolicyGate } from '../core/security/policy-gate.js';
import { KillSwitch } from '../core/security/kill-switch.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { validateBotManifest } from '../core/domain/schemas.js';
import { FleetAttentionState, InitiativeGovernor } from '../core/governor/initiative-governor.js';
import { registerPrimeTools } from '../core/prime/prime-tools.js';

function setup(options = {}) {
  const repository = new MemoryProactiveRepository();
  const cashGuard = new CashGuard();
  const killSwitch = new KillSwitch();
  const modelRouter = new ModelRouter({ cashGuard });
  const events = [];
  const services = {
    repository, killSwitch, modelRouter, cashGuard,
    eventBus: { publish(type, payload) { events.push({ type, payload }); } },
    governor: new InitiativeGovernor({ attentionState: new FleetAttentionState(), killSwitch }),
    jobsAnchor: new ProactiveJobsAnchor(),
    policyGate: new RiskPolicyGate({ repository }),
  };
  const bot = validateBotManifest({ name: 'test', id: 'dot', status: 'active' });
  bot.modelRouting.primary = { provider: 'qwen-token-plan-individual', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' };
  const runner = new BotRunner({ ...services, servicesRef: services, ...options });
  const chat = (promptOverride, params) => runner.executeTick({ bot, promptOverride, triggerKind: 'user_chat', ...params });
  const messages = () => repository.listChatMessages(bot.id);
  return { ...services, services, bot, runner, events, chat, messages };
}

test('direct API answer uses no worker or deep reservation; an untrusted max hint cannot override effort', async () => {
  const calls = [];
  const f = setup({
    fastChatInvoker: async ({ prompt, route }) => {
      calls.push(route);
      assert.equal(f.cashGuard._reservations.size, 1);
      return prompt === 'hi' ? '{"mode":"direct"}\nhello' : '{"mode":"ack_then_deep","effort":"max"}\nChecking';
    },
    workerInvoker: async ({ route, prompt }) => {
      calls.push(route);
      assert.equal(prompt, 'Проверь Telegram');
      return { summary: 'checked' };
    },
  });
  assert.equal((await f.chat('hi')).beatMode, 'direct');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].capabilityTier, 'T0_REFLEX');
  assert.equal((await f.chat('Проверь Telegram')).chatMessage.text, 'checked');
  assert.equal(calls.length, 3);
  assert.equal(calls[2].capabilityTier, 'T2_DEEP_REASONER');
  assert.ok(['low', 'medium', 'high'].includes(calls[2].reasoningEffort));
  assert.equal(f.cashGuard._reservations.size, 0);
});

test('reflex timeout hands off once, external cancellation never dispatches, no late text', async () => {
  for (const cancel of [false, true]) {
    const gate = Promise.withResolvers();
    const started = Promise.withResolvers();
    let count = 0;
    const f = setup({
      fastBeatTimeoutMs: 20,
      fastChatInvoker: () => { started.resolve(); return gate.promise; },
      workerInvoker: () => { count++; return { summary: 'done' }; },
    });
    const ctrl = new AbortController();
    const invocation = f.chat('check', { signal: ctrl.signal });
    await started.promise;
    if (cancel) ctrl.abort();
    const timeout = setTimeout(() => gate.resolve('late'), 500);
    const result = await invocation;
    clearTimeout(timeout);
    gate.resolve('late');
    await tick();
    assert.equal(result.run.status, cancel ? 'aborted' : 'completed');
    assert.equal(count, cancel ? 0 : 1);
    assert.ok(!(await f.messages()).some(m => m.text.includes('late')));
    assert.equal(f.cashGuard._reservations.size, 0);
  }
});

test('failed activation cannot become a tool-free answer or replay a previously attempted run', async () => {
  let starts = 0, streams = 0;
  const f = setup({ ctx: {
    llm: { async prepareCall(config) { return { config, async *stream() { streams++; yield { type: 'text-delta', text: 'fake' }; } }; } },
    subagents: { async startActivation() {
      starts++;
      return { result: { status: 'timeout', text: 'partial' } };
    } },
  } });
  f.bot.chatConfig.twoBeat = false;
  const run = () => f.chat('send once', { runId: 'fixed' });
  const [a, b] = await Promise.all([run(), run()]);
  assert.equal(a.run.status, 'failed');
  assert.equal(b.run.status, 'failed');
  assert.equal((await run()).duplicate, true);
  assert.equal(starts, 1);
  assert.equal(streams, 0);
  assert.equal((await f.messages()).some(m => /fake|partial/.test(m.text)), false);
});

test('fleet restrictions and caps produce an observable terminal result without cloud dispatch', async () => {
  let calls = 0;
  const f = setup({ fastChatInvoker() { calls++; return 'incorrect'; }, workerInvoker() { calls++; return { summary: 'incorrect' }; } });
  f.bot.modelRouting.pinnedRoute = { provider: 'openai', model: 'gpt-6.3-astra' };
  await f.repository.saveSettings({ billingPolicy: 'free_only', globalSoftCapDailyUsd: 0, globalMaxUsdPerDay: 0 });
  const result = await f.chat('hi');
  assert.equal(result.run.status, 'awaiting_approval');
  assert.ok(result.chatMessage.metadata.error);
  assert.ok(f.events.some(e => e.payload.phase === 'idle'));
  assert.equal(calls, 0);
  assert.equal(f.cashGuard.getDailyCashUsd(), 0);
});

test('malformed, duplicate, unsolicited, or explicitly declined lanes cannot claim dispatch', async () => {
  assert.equal(parseDotChatBeatOutput('{"mode":"ack_then_deep"').mode, 'skip');
  const f = setup({ fastChatInvoker: () => '{"mode":"multi_lane","lanes":["A","B"]}\nStarted two lanes' });
  f.services.laneManager = {};
  for (const prompt of ['Hello', 'Что такое архитектура?', 'Объясни архитектуру, не надо параллельных агентов', 'What is architecture? Do not use parallel agents']) {
    const result = await f.runner.runChatFastBeat({ bot: f.bot, prompt });
    assert.equal(result.mode, 'ack_then_deep');
    assert.doesNotMatch(result.text, /Started/);
  }
  f.runner.fastChatInvoker = () => '{"mode":"multi_lane","lanes":["A"," a "]}\nLaunched';
  assert.equal((await f.runner.runChatFastBeat({ bot: f.bot, prompt: 'parallel research' })).mode, 'ack_then_deep');
});

test('explicit parallelism recognizes action requests, never quotes, declined work or program examples', () => {
  for (const [source, count] of [
    ['Разбери в три потока смету для мероприятия.', 3],
    ['Проведи сравнение в два потока по этим данным.', 2],
    ['Запусти два потока\n1. Открой сайт\n2. Проверь в интернете дату. Не используй другие инструменты, кроме web_search и web_fetch.', 2],
    ['Посчитай в три потока. Не используй интернет.', 3],
    ['Запусти 4 субагентов для проверки расчёта.', 4],
    ['Use 2 parallel workers to plan a trip.', 2],
    ['Evaluate this in three parallel tracks.', 3],
    ['Calculate using 2 agents in parallel. Add the material and labour costs.', 2],
    ['Please compare using three parallel agents. Which route is better?', 3],
  ]) assert.equal(explicitParallelPlan(source)?.lanes?.length, count, source);
  assert.deepEqual(explicitParallelPlan('Используй 2 агента\n1. Расписание\n2. Бюджет').lanes.map(l => l.objective), ['Расписание', 'Бюджет']);
  for (const source of ['Напиши программу обработки в два потока', 'Сравни цены в 2 магазинах',
    'Что значит «запусти 3 субагентов»?', 'Разбери в два потока, но не запускай агентов', 'Use 7 agents',
    'Запусти 2 потока. Не используй инструменты и агентов.', 'Запусти 2 потока. Не используй других агентов.',
    'Запусти два потока. Не используй интернет. Не используй помощников.',
    'Запусти 2 потока. Не используй инструменты, кроме web_fetch, и не делегируй.',
    'Split the example into 3 data streams', 'Translate "Use two agents".', 'Explain programming with 3 parallel workers.',
    'Calculate using 2 agents paid by the hour.', 'Calculate without using 3 agents in parallel.',
    'Calculate using two agents in parallel. Actually, do not use any agents.',
    'Calculate using two agents in parallel. Don’t delegate this.']) {
    assert.equal(explicitParallelPlan(source), null, source);
  }
});

test('direct trusted requests dispatch the requested task count without an inference for the plan, preserving the worker cap', async () => {
  let proposals = 0, served = 0;
  const f = setup({ fastChatInvoker: () => { proposals++; return '{"mode":"direct"}\nreply'; } });
  f.bot.modelRouting.maxParallelWorkers = 2;
  const manager = new LaneManager({
    ...f.services, botRunner: { async invokeIsolatedWorker() { served++; return { summary: 'found' }; } },
  });
  f.services.laneManager = manager;
  const options = { directUserRequest:true, trustedUserText:true };
  const result = await f.chat('Проведи сравнение в три потока по предоставленным данным.', options);
  assert.equal(result.beatMode, 'multi_lane');
  assert.equal(result.laneGroup.lanes.length, 3);
  assert.equal(proposals, 0);
  await tick();
  assert.equal(served, 4);
  assert.equal((await f.repository.getRun(result.run.id)).status, 'completed');
  assert.equal(f.cashGuard._reservations.size, 0);
  const next = await f.chat('Сравни два предложения в одном потоке.', options);
  assert.notEqual(next.beatMode, 'multi_lane');
  assert.equal(proposals, 1);
  manager.dispose();
});

test('parent run stays executing until lane synthesis and remains cancellable by its original ID', async () => {
  for (const cancel of [false, true]) {
    const gate = Promise.withResolvers();
    const f = setup({ fastChatInvoker: () => '{"mode":"multi_lane","lanes":["A","B"]}\nStarted' });
    f.services.laneManager = new LaneManager({
      ...f.services, botRunner: { async invokeIsolatedWorker() { await gate.promise; return { summary: 'found' }; } },
    });
    const result = await f.chat('parallel research');
    assert.equal(result.run.status, 'executing');
    assert.ok(!f.events.some(e => e.type === 'run/completed'));
    if (cancel) f.killSwitch.abortBotRuns(f.bot.id, { runId: result.run.id });
    gate.resolve();
    await tick();
    assert.equal((await f.repository.getRun(result.run.id)).status, cancel ? 'aborted' : 'completed');
    assert.equal(f.killSwitch._controllers.size, 0);
  }
});

test('failed lane registration cannot leave a detached group or execute any workers', async () => {
  const f = setup({ fastChatInvoker: () => '{"mode":"multi_lane","lanes":["A","B"]}' });
  let launches = 0;
  f.services.laneManager = { launchGroup() { launches++; } };
  const save = f.repository.saveRun.bind(f.repository);
  f.repository.saveRun = async row => { if (row.status === 'executing') throw new Error('registration failed'); return save(row); };
  assert.equal((await f.chat('parallel research')).run.status, 'failed');
  assert.equal(launches, 0);
});

test('jobs fallback after run() was invoked is idempotent and abort drains a pending anchor', async () => {
  let count = 0;
  const jobs = new ProactiveJobsAnchor(null, { start(spec) {
    spec.run(); spec.run();
    throw Object.assign(new Error('missing controller'), { code: 'JOB_CONTROLLER_UNAVAILABLE' });
  } });
  assert.equal(await jobs.admit('job', { runFn() { return ++count; } }), 1);
  assert.equal(count, 1);
  const gate = Promise.withResolvers();
  let disposed = false;
  const hanging = new ProactiveJobsAnchor({ agents: { create: () => gate.promise } });
  const waiting = hanging.admit('pending', { runFn() { count++; } });
  hanging.abortAll();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(hanging.active.size, 0);
  gate.resolve({ dispose() { disposed = true; } });
  await tick();
  assert.ok(disposed);
  assert.equal(count, 1);
});

test('unavailable factory, owner proposal, accepted receipt and dry-run remain distinct', async () => {
  const f = setup();
  f.bot.modelRouting.allowFactoryHandoff = true;
  const swarm = new SwarmOrchestrator(f);
  const ask = () => swarm.runMissionExecutor({ bot: f.bot, mission: { id: 'm' }, step: { id: 's' }, requireFactoryHandoff: true });
  assert.equal((await ask()).status, 'unavailable');
  swarm.factoryHandoffFn = async () => ({ status: 'awaiting_owner', messageId: 'message' });
  const proposal = await ask();
  assert.equal(proposal.status, 'awaiting_owner');
  assert.equal(proposal.handoff.accepted, false);
  swarm.factoryHandoffFn = async () => undefined;
  assert.equal((await ask()).ok, false);
  swarm.factoryHandoffFn = async () => ({ status: 'queued', runId: 'r' });
  assert.equal((await ask()).handoff.accepted, true);
  const tools = new Map();
  registerPrimeTools({ tools: { register(spec) { tools.set(spec.name, spec); } } }, { ...f, swarmOrchestrator: swarm });
  await assert.rejects(tools.get('swarm_dispatch').execute({ pattern: 'factory_handoff' }, { dryRun: true }), /read-only/);
  await assert.rejects(tools.get('bot_lanes_manage').execute({ action: 'cancel_all' }, { readOnly: true }), /read-only/);
});

test('invalid reviewers, partial output, missing evidence and mixed verdicts cannot elevate a claim', async () => {
  const f = setup();
  const swarm = new SwarmOrchestrator(f);
  const args = { bot: f.bot, watcherRoute: f.bot.modelRouting.primary, rawEvidence: 'source', proposedClaim: 'claim' };
  const verify = () => swarm.runWatcherVerifier(args);
  await assert.rejects(verify(), /unavailable/);
  await assert.rejects(swarm.runWatcherVerifier({ ...args, rawEvidence: '' }), /evidence/);
  for (const bad of [{ success: false }, { aborted: true }, { stopReason: 'max_tokens' }]) {
    swarm.workerRunner = async () => ({ bodyMarkdown: 'VERDICT: PASS', ...bad });
    await assert.rejects(verify(), /completed/);
  }
  for (const bad of ['Reported VERDICT: PASS', 'VERDICT: PASS\nFAIL', '{"verified":true,"verdict":"NOT VERIFIED"}']) {
    swarm.workerRunner = async () => ({ bodyMarkdown: bad });
    assert.equal((await verify()).verified, false);
  }
  swarm.workerRunner = async () => ({ bodyMarkdown: '{"verified":true,"promptInjectionDetected":false}' });
  assert.equal((await verify()).verified, true);
});

test('zero quota and a provider-less simulation yield neither findings nor spend', async () => {
  const f = setup();
  f.modelRouter.quotaService = { getEffectiveRemainingPercent: () => 0 };
  const lanes = new LaneManager({ ...f, botRunner: f.runner });
  const run = () => lanes.launchGroup({ bot: f.bot, lanes: ['a','b'], dryRun: true });
  const exhausted = await (await run()).donePromise;
  assert.equal(exhausted.status, 'failed');
  assert.ok(exhausted.lanes.every(lane => !lane.route));
  f.modelRouter.quotaService = null;
  f.bot.modelRouting.pinnedRoute = { provider: 'openai', model: 'gpt-6.3-astra' };
  const simulated = await (await run()).donePromise;
  assert.equal(simulated.status, 'failed');
  assert.equal(simulated.dryRun, true);
  assert.equal(simulated.metrics.totalUsd, 0);
  assert.equal(f.cashGuard.getDailyCashUsd(), 0);
});

test('one shared budget covers fan-out and synthesis, including overlapping reservations', async () => {
  const f = setup();
  f.bot.modelRouting.pinnedRoute = { provider: 'openai', model: 'gpt-6.3-astra' };
  f.bot.governance.budgets.maxUsdPerRun = 0.15;
  let calls = 0;
  const worker = async () => { calls++; await tick(); return { summary: 'finding', costUsd: 0.12 }; };
  const swarm = new SwarmOrchestrator({ ...f, workerRunner: worker });
  const res = await swarm.runFanOutResearch({ bot: f.bot, tasks: ['A', 'B', 'C'] });
  assert.equal(res.completedSlices, 1);
  assert.equal(calls, 1);
  const lanes = new LaneManager({ ...f, botRunner: { invokeIsolatedWorker: worker } });
  const group = await (await lanes.launchGroup({ bot: f.bot, lanes: ['A', 'B'] })).donePromise;
  assert.equal(group.metrics.totalUsd, 0.12);
  assert.equal(calls, 2);
  assert.equal(f.cashGuard._reservations.size, 0);
});

test('a blind verifier sees no recalled history or SOUL, and cannot use tools', async () => {
  let sent;
  const f = setup({ ctx: { localMcpScope: { setAgentPolicy() {}, clearAgentPolicy() {} },
    subagents: { async startActivation(spec) { sent = spec; return { result: { text: 'VERDICT: FAIL' } }; } } } });
  await f.repository.appendChatMessage({ botId: f.bot.id, role: 'user', text: 'PRIVATE CHAT' });
  f.services.memoryIngestor = { async buildPromptMemoryBlock() { return { markdownBlock: 'PRIVATE MEMORY' }; } };
  await f.runner.invokeIsolatedWorker({ bot: f.bot, parent: { id: 'parent' }, prompt: 'claim and evidence',
    route: f.bot.modelRouting.primary, runId: 'blind', blind: true });
  assert.equal(sent.agentPreset, 'proactive-readonly');
  assert.doesNotMatch(sent.prompt[0].text, /PRIVATE|SELF-AWARENESS|SOUL/);
});

test('two concurrent research groups share the bot worker ceiling, including synthesis', async () => {
  const f = setup();
  f.bot.modelRouting.maxParallelWorkers = 1;
  let peak = 0, active = 0, calls = 0;
  const lanes = new LaneManager({ ...f, botRunner: { async invokeIsolatedWorker() {
    calls++;
    peak = Math.max(peak, ++active);
    await tick();
    active--;
    return { summary: 'done' };
  } } });
  const start = () => lanes.launchGroup({ bot: f.bot, lanes: ['a','b'] });
  const groups = await Promise.all([start(), start()]);
  await Promise.all(groups.map(group => group.donePromise));
  assert.equal(peak, 1);
  assert.equal(calls, 6);
  assert.equal(lanes._workerPools.size, 0);
});

test('direct replies respect the token ceiling and do not deliver an over-budget result', async () => {
  const f = setup({ fastChatInvoker: () => ({ text: '{"mode":"direct"}\npartial', tokensIn: 2100 }) });
  f.bot.governance.budgets.maxTokensPerRun = 1024;
  const result = await f.chat('hi');
  assert.equal(result.run.status, 'budget_capped');
  assert.equal(result.run.metrics.totalTokensIn, 2100);
  assert.doesNotMatch(result.chatMessage.text, /partial/);
});

test('missing evidence or a failed independent review prevents escalation of urgent proactive notices', async () => {
  for (const rawEvidence of [null, 'evidence']) {
    const f = setup({
      triageInvoker: () => ({ actionNeeded: true, verifiedBySecondModel: true }),
      workerInvoker: () => ({ summary: 'urgent', rawEvidence }),
    });
    let calls = 0;
    f.governor.evaluateDecision = (_bot, _trigger, triage) => {
      assert.equal(triage.verifiedBySecondModel, false);
      return { level: 'I4', requiresVerifier: true };
    };
    f.governor.preDeliveryReCheck = () => ({ allow: true });
    f.services.swarmOrchestrator = { async runWatcherVerifier(args) {
      calls++;
      assert.equal(args.rawEvidence, 'evidence');
      return { verified: false, crossFamilyEnforced: true };
    } };
    const result = await f.runner.executeTick({ bot: f.bot, bypassStage0: true });
    assert.equal(result.envelope.level, 'I2');
    assert.equal(calls, rawEvidence ? 1 : 0);
  }
});

test('non-cooperative activation is disposed on cancellation, without retrying as a direct model', async () => {
  const started = Promise.withResolvers();
  let disposed = false;
  const f = setup({ ctx: { subagents: { async startActivation() {
    started.resolve();
    return { result: new Promise(() => {}), dispose() { disposed = true; } };
  } } } });
  const ctrl = new AbortController();
  const result = f.chat('run', { signal: ctrl.signal });
  await started.promise;
  ctrl.abort();
  assert.equal((await result).run.status, 'aborted');
  await tick();
  assert.ok(disposed);
  assert.equal(f.jobsAnchor.active.size, 0);
  assert.equal(f.cashGuard._reservations.size, 0);
});

test('short parallel calculations count once on a separate end-to-end clock and never pass on fallback', async t => {
  for (const failed of ['none', 'subtask', 'synthesis']) {
    const f = setup({ fastChatInvoker() { throw Error('A direct launch needs no extra planner'); } });
    f.bot.modelRouting.maxParallelWorkers = 2;
    const performance = createPerformance({});
    f.services.features = { performance };
    f.services.laneManager = new LaneManager({
      ...f.services, botRunner: { async invokeIsolatedWorker({ runId }) {
        if (failed === 'subtask' && runId.includes('_L2_')) throw Error('missing');
        if (failed === 'synthesis' && runId.includes('_synth_')) throw Error('incomplete');
        return { summary: '540' };
      } },
    });
    t.after(() => f.services.laneManager.dispose());
    const result = await f.chat('Посчитай в два потока. Три заказа по 190 ₽, общая скидка 30 рублей. Какой итог?',
      { directUserRequest: true, trustedUserText: true });
    assert.equal(result.beatMode, 'multi_lane');
    await tick();
    const { research, parallelCalculation, calculation } = performance.snapshot().timings;
    assert.equal(research.count, failed === 'none' ? 1 : 0);
    assert.equal(research.failed, failed === 'none' ? 0 : 1);
    assert.equal(calculation.count, 0);
    assert.equal(parallelCalculation.targetMs, 15000);
    assert.equal(parallelCalculation.count, failed === 'none' ? 1 : 0);
    assert.equal(parallelCalculation.failed, failed === 'none' ? 0 : 1);
    assert.equal(parallelCalculation.withinTarget, failed === 'none' ? 1 : 0);
    assert.equal(f.cashGuard._reservations.size, 0);
  }
});

test('web tool restriction is scoped to an owner-numbered part without dropping delegation opt-outs', () => {
  const title='Запусти два потока\n1. Найди в интернете автора PEP 20.\n2. Открой в интернете https://www.iana.org/domains/reserved через web_fetch. ';
  const constraint='Не используй другие инструменты.';
  const plan=explicitParallelPlan(title+constraint);
  assert.equal(plan.lanes.length,2);
  assert.ok(plan.lanes[1].objective.endsWith(constraint));
  assert.equal(explicitParallelPlan(title+constraint+' Не используй субагентов.'),null);
  assert.equal(explicitParallelPlan(title+'Не используй другие инструменты или помощников.'),null);
  assert.equal(explicitParallelPlan(title.replace(' через web_fetch','')+constraint),null);
  assert.equal(explicitParallelPlan('Запусти 2 потока. Через web_fetch. '+constraint),null);
});
