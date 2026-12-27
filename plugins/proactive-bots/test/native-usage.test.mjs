import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { BotRunner } from '../core/execution/bot-runner.js';
import { LaneManager } from '../core/execution/lane-manager.js';
import { CashGuard } from '../core/execution/cash-guard.js';
import { ProactiveJobsAnchor } from '../core/execution/jobs-anchor.js';
import { ModelRouter } from '../core/execution/model-router.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { validateBotManifest } from '../core/domain/schemas.js';
import { FleetAttentionState, InitiativeGovernor } from '../core/governor/initiative-governor.js';
import { KillSwitch } from '../core/security/kill-switch.js';
import { createFeature as createPerformance } from '../core/features/performance.js';

const route = { provider: 'deepseek-official', model: 'deepseek-flash' };
const result = { output: [{ type: 'text', text: 'Complete' }], stopReason: 'completed' };
const first = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 5000, cacheWriteTokens: 100, totalTokens: 6200 };
const last = { inputTokens: 800, outputTokens: 50, cacheReadTokens: 7000, reasoningTokens: 20, totalTokens: 7850 };
const chunk = usage => ({ type: 'chunk', time: 1, chunk: { type: 'usage', usage } });

function setup(start, selected = route) {
  const handlers = new Map(), traces = [];
  const ctx = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(handler);
      return () => handlers.get(event).delete(handler);
    },
    subagents: { startActivation: spec => start(spec) },
    localMcpScope: { setAgentPolicy() {}, clearAgentPolicy() {} },
  };
  const emit = (event, ...args) => [...handlers.get(event) ?? []].map(fn => fn(...args));
  const durable = (id, seq, data, type = 'assistant/message') =>
    emit('session/event', { id }, { type, seq, data: { turn: 1, step: 1, ...data } });
  const live = (id, frame) => emit('agent/assistant-stream', { agent: { id }, frame });
  const repository = new MemoryProactiveRepository();
  const cashGuard = new CashGuard();
  const killSwitch = new KillSwitch();
  const services = {
    repository, killSwitch, cashGuard, modelRouter: new ModelRouter({ cashGuard }),
    governor: new InitiativeGovernor({ attentionState: new FleetAttentionState(), killSwitch }),
    jobsAnchor: new ProactiveJobsAnchor(),
  };
  const performance = createPerformance(services);
  services.features = { performance: { ...performance, begin(role) {
    const trace = performance.begin(role);
    return { end(event) { traces.push(event); trace.end(event); } };
  } } };
  const runner = new BotRunner({ ...services, ctx, servicesRef: services });
  const bot = validateBotManifest({ name: 'Test', id: 'dot', status: 'active' });
  bot.modelRouting.pinnedRoute = selected;
  bot.chatConfig.twoBeat = false;
  bot.capabilities.browser.mode = 'local_agent_chrome';
  const chat = signal => runner.executeTick({ bot, promptOverride: 'Check the document', triggerKind: 'user_chat', signal });
  const worker = attempt => runner.invokeIsolatedWorker({ bot, route: selected, purpose: 'lane', prompt: 'Check', attempt,
    parent: { id: 'parent', session: { id: 'parent-session' } }, runId: 'reusable' });
  function cleaned() {
    for (const [event, listeners] of handlers) assert.equal(listeners.size, 0, event);
    assert.equal(cashGuard._reservations.size, 0);
  }
  const calls = [];
  function dispatch(sessionId, maxTokens = 2048) {
    const hooks = [...handlers.get('llm/stream') ?? []];
    const request = Object.freeze({ sessionId, maxTokens, get messages() { throw Error('Must not inspect messages'); } });
    const next = () => hooks.length ? hooks.shift()(request, next) : calls.push(sessionId);
    return next();
  }
  ctx.sessions = { get: id => ({ id }) };
  return { emit, durable, live, chat, worker, bot, repository, cashGuard, traces, performance, cleaned,
    ctx, runner, services, dispatch, calls };
}

test('DSH spawn counts tool requests and final answer once each, including disjoint cache buckets', async () => {
  const f = setup(async ({ childId, parent }) => {
    assert.ok(childId);
    f.durable(parent.id, 100, { usage: { ...first, costUsd: 99 } });
    f.live(childId, { type: 'start' });
    f.live(childId, chunk(last));
    f.live(childId, chunk(first));
    const data = { usage: { ...first, extra: 'sensitive' }, stream: [chunk(first)], message: { content: 'sensitive' } };
    f.durable(childId, 5, data);
    f.durable(childId, 5, data);
    f.live(childId, { type: 'end', outcome: { kind: 'committed', seq: 5 } });
    await Promise.all(f.emit('tools/pre-execute', { agent: { id: childId }, name: 'web_search', args: {} }, () => {}));
    f.durable(childId, 6, { usage: first }, 'tool/result');
    f.durable(childId, 8, { step: 2, stream: [chunk(first), chunk(last)] });
    return { childId, result };
  });
  const { run } = await f.chat();
  assert.equal(run.status, 'completed', run.summary);
  assert.equal(run.metrics.totalTokensIn, 13900);
  assert.equal(run.metrics.totalTokensOut, 150);
  assert.equal(run.metrics.totalUsd, 0.000822);
  assert.equal(run.metrics.toolCallCount, 1);
  assert.equal(run.metrics.usageIncomplete, undefined);
  assert.equal(f.cashGuard.getDailyCashUsd(), 0.000822);
  const perf = f.performance.snapshot().byRole.find(r => r.role === 'worker');
  assert.equal(perf.input, 13900);
  assert.equal(perf.output, 150);
  assert.equal(perf.cached, 12000);
  assert.equal(perf.cacheWrite, 100);
  assert.doesNotMatch(JSON.stringify([run.metrics, f.traces]), /sensitive/);
  f.cleaned();
});

test('retry and interrupted message keep their own receipts on failure, never adding the terminal aggregate', async () => {
  const f = setup(({ childId }) => {
    f.durable(childId, 2, { usage: last, stream: [chunk(last), chunk(first)] }, 'assistant/attempt');
    f.durable(childId, 3, {}, 'llm/retry-started');
    f.durable(childId, 4, { interrupted: true, usage: last, stream: [chunk(first)] });
    return { childId, result: { ...result, stopReason: 'error', usage: { ...first, costUsd: 9 } } };
  });
  const { run } = await f.chat();
  assert.equal(run.status, 'failed');
  assert.equal(run.metrics.totalTokensIn, 13900);
  assert.equal(run.metrics.totalTokensOut, 150);
  assert.equal(run.metrics.totalUsd, 0.000822);
  assert.equal(f.cashGuard.getDailyCashUsd(), 0.000822);
  assert.equal(f.traces[0].ok, false);
  f.cleaned();
});

test('owner cancellation keeps live usage before a delayed or missing final child event', async () => {
  const controller = new AbortController();
  const ready = Promise.withResolvers();
  let disposed = 0;
  const f = setup(({ childId }) => {
    ready.resolve(childId);
    return { childId, result: new Promise(() => {}), dispose() { disposed++; } };
  });
  const response = f.chat(controller.signal);
  const id = await ready.promise;
  await tick();
  f.durable(id, 1, { usage: first });
  f.live(id, { type: 'start' });
  f.live(id, chunk(first));
  f.live(id, chunk(last));
  controller.abort();
  const { run } = await response;
  assert.equal(run.status, 'aborted');
  assert.equal(run.metrics.totalTokensIn, 13900);
  assert.equal(run.metrics.totalUsd, 0.000822);
  assert.equal(f.cashGuard.getDailyCashUsd(), 0.000822);
  await tick();
  assert.equal(disposed, 1);
  f.cleaned();
});

test('missing usage keeps a budget estimate without inventing token counts, even on a rejected tool frame', async () => {
  for (const output of ['Complete', '<|DSML|tool_calls>']) {
    let reserved;
    const f = setup(({ childId }) => {
      reserved = f.cashGuard.getDailyCashUsd();
      return { childId, result: { text: output } };
    });
    const { run } = await f.chat();
    assert.equal(run.status, output === 'Complete' ? 'completed' : 'failed');
    assert.ok(reserved > 0);
    assert.equal(run.metrics.usageIncomplete, true);
    assert.equal(run.metrics.totalTokensIn, 0);
    assert.equal(run.metrics.totalTokensOut, 0);
    assert.equal(run.metrics.totalUsd, reserved);
    assert.equal(f.cashGuard.getDailyCashUsd(), reserved);
    assert.equal(f.performance.snapshot().byRole[0].measured, 0);
    f.cleaned();
  }
});

test('concurrent children with a common parent and run id do not share counters', async () => {
  const children = [];
  const f = setup(({ childId }) => {
    const gate = Promise.withResolvers();
    children.push({ childId, gate });
    return { childId, result: gate.promise };
  });
  const a = {}, b = {};
  const pair = Promise.all([f.worker(a), f.worker(b)]);
  await tick();
  const [x, y] = children;
  assert.notEqual(x.childId, y.childId);
  for (const id of ['parent', 'parent-session', 'reusable']) {
    f.live(id, chunk(first));
    f.durable(id, 3, { usage: first });
  }
  f.durable(x.childId, 1, { usage: first });
  f.durable(y.childId, 1, { usage: last });
  assert.equal(a.tokensIn, 6100);
  assert.equal(a.cacheReadTokens, 5000);
  assert.equal(a.cacheWriteTokens, 100);
  assert.equal(b.tokensIn, 7800);
  x.gate.resolve(result);
  y.gate.resolve(result);
  assert.deepEqual((await pair).map(out => out.costUsd), [0.00048, 0.000342]);
  f.cleaned();
});

test('legacy result.usage supports inclusive cache and subscription prices never become cash', async () => {
  for (const selected of [route, { provider: 'zai-54', model: 'glm-5.4' }, { provider: 'ollama', model: 'local' }]) {
    const f = setup(() => ({ childId: 'legacy', result: { ...result, usage: {
      inputTokens: 1000, outputTokens: 25, cacheReadTokens: 900, totalTokens: 1025,
      costUsd: 0.1, text: 'sensitive',
    } } }), selected);
    const out = await f.worker({ reservedUsd: 0.5 });
    assert.equal(out.tokensIn, 1000);
    assert.equal(out.tokensOut, 25);
    assert.equal(out.costUsd, selected === route ? 0.1 : 0);
    assert.equal(out.usageIncomplete, undefined);
    assert.doesNotMatch(JSON.stringify(f.traces), /sensitive/);
    f.cleaned();
  }
});

test('incomplete child receipts keep only known counts and at least the reservation, without a second charge', async () => {
  for (const reservedUsd of [0.01, 0.00001]) {
    const f = setup(({ childId }) => {
      f.durable(childId, 1, { usage: first });
      f.live(childId, { type: 'start' });
      f.durable(childId, 3, { step: 2, interrupted: true, stream: [] }, 'assistant/attempt');
      f.live(childId, { type: 'end', outcome: { seq: 3 } });
      return { childId, result };
    });
    const attempt = { reservedUsd };
    const out = await f.worker(attempt);
    assert.equal(out.tokensIn, 6100);
    assert.equal(out.tokensOut, 100);
    assert.equal(out.usageIncomplete, true);
    assert.equal(out.costUsd, Math.max(reservedUsd, 0.00048));
    assert.equal(attempt.costUsd, out.costUsd);
    f.cleaned();
  }
});

test('host rejection before admission releases the reservation, a lost admitted result retains it', async () => {
  for (const admitted of [false, true]) {
    let reserved;
    const f = setup(({ childId }) => {
      reserved = f.cashGuard.getDailyCashUsd();
      if (!admitted) throw new Error('Rejected');
      return { childId, result: Promise.reject(new Error('Lost handle')) };
    });
    const { run } = await f.chat();
    assert.equal(run.status, 'failed');
    assert.ok(reserved > 0);
    assert.equal(f.cashGuard.getDailyCashUsd(), admitted ? reserved : 0);
    assert.equal(run.metrics.usageIncomplete, admitted ? true : undefined);
    f.cleaned();
  }
});

test('legacy host assigning a different id binds only that child and prices each request before summing', async () => {
  const end = Promise.withResolvers();
  const f = setup(() => ({ childId: 'legacy-child', result: end.promise }), { provider: 'openai', model: 'gpt-6.3-astra' });
  const worker = f.worker({});
  await tick();
  const usage = { inputTokens: 150_000, outputTokens: 500 };
  f.durable('legacy-child', 1, { usage });
  f.durable('legacy-child', 3, { step: 2, usage });
  end.resolve(result);
  const out = await worker;
  assert.equal(out.tokensIn, 300_000);
  assert.equal(out.costUsd, 2.44); // neither request crossed the 272k threshold
  f.cleaned();
});

test('a budget cap suppresses delivery only after settling the full observed amount', async () => {
  const f = setup(({ childId }) => {
    f.durable(childId, 1, { usage: { inputTokens: 500_000, outputTokens: 25_000 } });
    return { childId, result };
  });
  f.bot.governance.budgets.maxUsdPerRun = 0.1;
  const { run, envelope } = await f.chat();
  assert.equal(run.status, 'budget_capped');
  assert.equal(run.metrics.totalUsd, 0.18);
  assert.equal(f.cashGuard.getDailyCashUsd(), 0.18);
  assert.equal(envelope, null);
  f.cleaned();
});

test('a stream-only host closes live samples once and does not add result.usage', async () => {
  const f = setup(({ childId }) => {
    f.live(childId, { type: 'start' });
    f.live(childId, chunk(first));
    f.live(childId, { type: 'end', outcome: { seq: 3 } });
    f.live(childId, { type: 'start' });
    f.live(childId, chunk(last));
    f.live(childId, { type: 'end', outcome: { seq: 6 } });
    return { childId, result: { ...result, usage: { ...first, costUsd: 90 } } };
  });
  const out = await f.worker({});
  assert.equal(out.tokensIn, 13900);
  assert.equal(out.tokensOut, 150);
  assert.equal(out.costUsd, 0.000822);
  assert.equal(out.usageIncomplete, undefined);
  f.cleaned();
});

test('cancellation keeps the child guard installed while disposal drains the host', async () => {
  const started = Promise.withResolvers(), stopping = Promise.withResolvers(), stopped = Promise.withResolvers();
  const controller = new AbortController();
  const f = setup(({ childId }) => {
    started.resolve(childId);
    return { childId, result: new Promise(() => {}), async dispose() {
      stopping.resolve();
      await stopped.promise;
    } };
  });
  const reply = f.chat(controller.signal);
  const id = await started.promise;
  await tick();
  controller.abort();
  await stopping.promise;
  try {
    const [guard] = await Promise.all(f.emit('tools/pre-execute', { agent: { id }, name: 'web_fetch' }, () => {}));
    assert.equal(guard.kind, 'deny');
    assert.equal(guard.reason, 'worker_aborted');
  } finally { stopped.resolve(); }
  assert.equal((await reply).run.status, 'aborted');
  await tick();
  f.cleaned();
});

test('native cap rejects the first assembled request without billing admission or a delayed abort event', async () => {
  const started = Promise.withResolvers();
  const f = setup(({ childId }) => {
    started.resolve(childId);
    return { childId, result: new Promise(() => {}) };
  });
  f.ctx.tokenMeter = { measure: () => ({ totalTokens: 2000 }) };
  f.bot.governance.budgets.maxTokensPerRun = 1024;
  const reply = f.chat();
  const id = await started.promise;
  await tick();
  f.dispatch('other');
  f.live(id, { type: 'start' });
  assert.throws(() => f.dispatch(id, 50), { code: 'proactive_bots/budget_exceeded' });
  f.durable(id, 5, { stream: [] }, 'assistant/attempt');
  const { run, chatMessage, envelope } = await reply;
  assert.equal(run.status, 'budget_capped');
  assert.equal(run.error, 'budget');
  assert.match(chatMessage.text, /budget/);
  assert.equal(envelope, null);
  assert.equal(run.metrics.totalUsd, 0);
  assert.equal(run.metrics.usageIncomplete, undefined);
  assert.deepEqual(f.calls, ['other']);
  assert.equal(f.runner.chatProgress.size, 0);
  assert.equal(f.cashGuard.getDailyCashUsd(), 0);
  f.cleaned();
});

test('native cap prices assembled tool context and stops a retry in the same step before dispatch', async () => {
  const f = setup(({ childId }) => {
    for (let i = 1; i <= 3; i++) {
      f.dispatch(childId);
      f.durable(childId, i, { step: Math.min(i, 2), stream: [
        chunk({ inputTokens: 5000, cacheReadTokens: 50000, outputTokens: 4000 }),
      ] }, i === 2 ? 'assistant/attempt' : 'assistant/message');
    }
    return { childId, result };
  });
  const input = [55000, 55000, 60000];
  f.ctx.tokenMeter = { measure: () => ({ totalTokens: input.shift() }) };
  f.bot.governance.budgets.maxTokensPerRun = 180000;
  const { run } = await f.chat();
  assert.equal(run.status, 'budget_capped');
  assert.equal(f.calls.length, 2);
  assert.equal(run.metrics.totalTokensIn, 110000);
  assert.equal(run.metrics.totalTokensOut, 8000);
  assert.equal(run.metrics.totalUsd, 0.0132);
  assert.equal(f.cashGuard.getDailyCashUsd(), 0.0132);
  assert.equal(f.cashGuard.getMonthlyCashUsd(), 0.0132);
  f.cleaned();
});

for (const limit of ['run', 'bot', 'fleet', 'month']) {
  test('native cash guard revises a single reservation against the ' + limit + ' cap', async () => {
    const f = setup(({ childId }) => {
      f.dispatch(childId, 1000);
      f.durable(childId, 3, { usage: { inputTokens: 4000, outputTokens: 200, costUsd: 0.02 } });
      // One more request would cost $0.0042 before any cache discount.
      f.dispatch(childId, 1000);
      return { childId, result };
    });
    f.ctx.tokenMeter = { measure: () => ({ totalTokens: 10000 }) };
    if (limit === 'run') f.bot.governance.budgets.maxUsdPerRun = 0.024;
    if (limit === 'bot') f.bot.governance.budgets.maxUsdPerDay = 0.024;
    if (limit === 'fleet') f.bot.modelRouting.cashGuard.hardCapDailyUsd = 0.024;
    if (limit === 'month') f.cashGuard.monthlyCapUsd = 0.024;
    const { run } = await f.chat();
    assert.equal(run.status, 'budget_capped');
    assert.equal(f.calls.length, 1);
    assert.equal(run.metrics.totalUsd, 0.02);
    assert.equal(f.cashGuard.getDailyCashUsd(), 0.02);
    assert.equal(f.cashGuard.getBotDailyCashUsd('dot'), 0.02);
    assert.equal(f.cashGuard.getMonthlyCashUsd(), 0.02);
    f.cleaned();
  });
}

test('subscription still admits a second step at the exact token limit when all cash limits are zero', async () => {
  const f = setup(({ childId }) => {
    for (let i = 1; i <= 2; i++) {
      f.dispatch(childId, 1000);
      f.durable(childId, i, { usage: { inputTokens: 4000, outputTokens: 1000, costUsd: 9 } });
    }
    return { childId, result };
  }, { provider: 'zai-54', model: 'glm-5.4' });
  f.ctx.tokenMeter = { measure: () => ({ totalTokens: 4000 }) };
  Object.assign(f.bot.governance.budgets, { maxUsdPerDay: 0, maxUsdPerRun: 0, maxTokensPerRun: 10000 });
  f.cashGuard.monthlyCapUsd = 0;
  const { run } = await f.chat();
  assert.equal(run.status, 'completed', run.summary);
  assert.equal(f.calls.length, 2);
  assert.equal(run.metrics.totalUsd, 0);
  assert.equal(f.cashGuard.getDailyCashUsd(), 0);
  f.cleaned();
});

async function parallel(t, maxTokensPerRun, meter, limits = {}, { selected, originalPrompt = 'Study', spentUsd = 0 } = {}) {
  const children = [];
  const f = setup(({ childId }) => {
    children.push(childId);
    return { childId, result: new Promise(() => {}) };
  }, selected);
  const manager = new LaneManager({
    botRunner: f.runner, jobsAnchor: f.services.jobsAnchor, cashGuard: f.cashGuard, repository: f.repository,
  });
  t.after(() => manager.dispose());
  f.bot.modelRouting.maxParallelWorkers = 2;
  Object.assign(f.bot.governance.budgets, { maxTokensPerRun, ...limits });
  f.ctx.tokenMeter = { measure: ({ id }) => ({ totalTokens: meter[children.indexOf(id)] }) };
  const group = await manager.launchGroup({ bot: f.bot, originalPrompt, lanes: ['A', 'B'], spentTokens: 500, spentUsd });
  await tick();
  assert.equal(children.length, 2);
  return { f, group, a: children[0], b: children[1] };
}

for (const [limit, usage, estimate] of [
  [16000, null, 0.004548],
  [24000, { inputTokens: 12521, outputTokens: 232, costUsd: 0.001517 }, 0.006065],
  [32000, { inputTokens: 12525, outputTokens: 114, costUsd: 0.001369 }, 0.005917],
]) {
  test('budget chat distinguishes missing and partial token reports at ' + limit, { timeout: 2000 }, async t => {
    // Synthetic meter and output allowance give a $0.004548 hold for each
    // in-flight DeepSeek Flash request. Only one lacks a final receipt.
    const { f, group, a, b } = await parallel(t, limit, [9160, 9160], {}, { originalPrompt: 'Исследуй' });
    f.dispatch(a, 1500);
    if (usage) {
      f.dispatch(b, 1500);
      f.durable(a, 1, { usage });
    }
    assert.throws(() => f.dispatch(usage ? a : b, 1500), { code: 'proactive_bots/budget_exceeded' });
    const final = await group.donePromise;
    const message = (await f.repository.listChatMessages(f.bot.id)).at(-1);
    assert.deepEqual(f.calls, usage ? [a, b] : [a]);
    assert.equal(final.metrics.totalTokensIn, usage?.inputTokens ?? 0);
    assert.equal(final.metrics.totalTokensOut, usage?.outputTokens ?? 0);
    assert.equal(final.metrics.usageIncomplete, true);
    assert.equal(f.cashGuard.getDailyCashUsd(), estimate);
    assert.equal(message.metadata.status, 'budget_capped');
    assert.equal(message.metadata.usageIncomplete, true);
    assert.equal(message.text, final.synthesisSummary);
    assert.match(message.text, usage ? /токен.*неполный/iu : /токен.*неизвест/iu);
    assert.ok(message.text.includes('$' + estimate + '.'));
    assert.match(message.text, /резерв.*провайдер/iu);
    assert.doesNotMatch(message.text, /потоки не запускались/iu);
    await tick();
    f.cleaned();
  });
}

test('a subscription with missing token counts has no dollar hold even when planning was paid', { timeout: 2000 }, async t => {
  const { f, group, a, b } = await parallel(t, 16000, [9160, 9160], {}, {
    selected: { provider: 'zai-54', model: 'glm-5.4' }, spentUsd: 0.001,
  });
  f.dispatch(a, 1500);
  assert.throws(() => f.dispatch(b, 1500), { code: 'proactive_bots/budget_exceeded' });
  const final = await group.donePromise;
  assert.equal(final.metrics.totalUsd, 0);
  assert.equal(final.metrics.usageIncomplete, true);
  assert.match(final.synthesisSummary, /token counts.*unknown/i);
  assert.doesNotMatch(final.synthesisSummary, /\$|reserve|provider/i);
  await tick();
  f.cleaned();
});

test('parallel research shares the planner, completed requests and sibling holds before the next dispatch', { timeout: 2000 }, async t => {
  const { f, group, a, b } = await parallel(t, 16000, [4000, 6000], {}, { spentUsd: 0.001 });
  f.dispatch(a, 1000);
  f.durable(a, 3, { usage: { inputTokens: 4000, outputTokens: 100 } });
  f.dispatch(b, 1000);
  // 500 planning + 4100 observed + 7000 held + 5000 proposed > 16000.
  assert.throws(() => f.dispatch(a, 1000), { code: 'proactive_bots/budget_exceeded' });
  const final = await group.donePromise;
  assert.equal(final.error, 'budget_capped');
  assert.equal(final.budgetReason, 'run_tokens');
  assert.match(final.synthesisSummary, /Research stopped.*16000 tokens/);
  assert.deepEqual(f.calls, [a, b]);
  assert.equal(final.metrics.totalTokensIn, 4000);
  assert.equal(final.metrics.totalTokensOut, 100);
  assert.equal(final.metrics.usageIncomplete, true);
  assert.match(final.synthesisSummary, /partial token.*reserve.*provider/is);
  assert.ok(final.synthesisSummary.includes('$' + Number((0.001 + final.metrics.totalUsd).toFixed(6))));
  assert.ok(Math.abs(final.metrics.totalUsd - f.cashGuard.getDailyCashUsd()) < 1e-10);
  await tick();
  f.cleaned();
});

test('a live partial receipt above the estimate protects both holds before its sibling dispatches', { timeout: 2000 }, async t => {
  const { f, group, a, b } = await parallel(t, 12000, [4000, 5000]);
  f.dispatch(a, 1000);
  f.live(a, chunk({ inputTokens: 6600, costUsd: 0.02 }));
  // 500 planning + 6600 already observed (5000 initially held) + 6000 proposed.
  assert.throws(() => f.dispatch(b, 1000), { code: 'proactive_bots/budget_exceeded' });
  assert.ok(f.cashGuard.getDailyCashUsd() >= 0.02);
  const final = await group.donePromise;
  assert.equal(final.error, 'budget_capped');
  assert.deepEqual(f.calls, [a]);
  assert.equal(final.metrics.totalTokensIn, 6600);
  assert.equal(final.metrics.totalTokensOut, 0);
  assert.equal(final.metrics.usageIncomplete, true);
  assert.equal(final.metrics.totalUsd, 0.02);
  assert.equal(f.cashGuard.getDailyCashUsd(), 0.02);
  await tick();
  f.cleaned();
});

for (const [limit, reason] of [['maxUsdPerRun', 'run_usd'], ['maxUsdPerDay', 'cash_guard']]) {
  test('live usage protects ' + limit + ' while the other lane still has room for tokens', { timeout: 2000 }, async t => {
    const { f, group, a, b } = await parallel(t, 24000, [4000, 5000], { [limit]: 0.02 });
    f.dispatch(a, 1000);
    f.live(a, chunk({ inputTokens: 4000, costUsd: 0.02 }));
    f.live(a, chunk({ inputTokens: 4000, costUsd: 0.02 }));
    assert.throws(() => f.dispatch(b, 1000), { code: 'proactive_bots/budget_exceeded' });
    const final = await group.donePromise;
    assert.equal(final.budgetReason, reason);
    assert.equal(final.metrics.totalUsd, 0.02);
    assert.equal(f.cashGuard.getDailyCashUsd(), 0.02);
    assert.deepEqual(f.calls, [a]);
    await tick();
    f.cleaned();
  });
}

test('a partial report never frees in-flight tokens and the exact boundary is still allowed', { timeout: 2000 }, async t => {
  const { f, group, a, b } = await parallel(t, 24000, [13500, 8000]);
  f.dispatch(a, 1000);
  f.live(a, chunk({ inputTokens: 800, costUsd: 0.002 }));
  f.dispatch(b, 1000); // 500 planning + 14500 in flight + 9000 proposed.
  f.durable(b, 1, { usage: { inputTokens: 1, outputTokens: 1 } });
  assert.throws(() => f.dispatch(b, 1000), { code: 'proactive_bots/budget_exceeded' });
  const final = await group.donePromise;
  assert.deepEqual(f.calls, [a, b]);
  assert.equal(final.metrics.totalTokensIn, 801);
  assert.equal(final.metrics.totalTokensOut, 1);
  assert.equal(final.metrics.usageIncomplete, true);
  assert.ok(Math.abs(final.metrics.totalUsd - f.cashGuard.getDailyCashUsd()) < 1e-10);
  await tick();
  f.cleaned();
});

test('a committed receipt releases a larger provisional hold for the sibling exactly once', { timeout: 2000 }, async t => {
  const { f, group, a, b } = await parallel(t, 12000, [4000, 5000], { maxUsdPerDay: 0.02 });
  f.dispatch(a, 1000);
  f.live(a, chunk({ inputTokens: 6600, costUsd: 0.02 }));
  f.durable(a, 1, { usage: { inputTokens: 5400, outputTokens: 100, costUsd: 0.005 } });
  f.dispatch(b, 1000); // 500 planning + 5500 committed + 6000 proposed.
  f.durable(b, 1, { usage: { inputTokens: 5000, outputTokens: 100, costUsd: 0.006 } });
  assert.throws(() => f.dispatch(a, 1000), { code: 'proactive_bots/budget_exceeded' });
  const final = await group.donePromise;
  assert.deepEqual(f.calls, [a, b]);
  assert.equal(final.metrics.totalTokensIn, 10400);
  assert.equal(final.metrics.totalTokensOut, 200);
  assert.equal(final.metrics.usageIncomplete, undefined);
  assert.equal(final.metrics.totalUsd, 0.011);
  assert.equal(f.cashGuard.getDailyCashUsd(), 0.011);
  assert.doesNotMatch(final.synthesisSummary, /reserve|provider/i);
  await tick();
  f.cleaned();
});

test('maxStepsPerRun records a fourth request but refuses to execute it', async () => {
  let executed = 0;
  const f = setup(async ({ childId }) => {
    f.durable(childId, 1, { usage: first });
    for (let i = 0; i < 4; i++) {
      await Promise.all(f.emit('tools/pre-execute', { agent: { id: childId }, name: 'web_search', args: { query: String(i) } },
        () => { executed++; }));
    }
    return { childId, result };
  });
  f.bot.governance.budgets.maxStepsPerRun = 3;
  const { run } = await f.chat();
  assert.equal(executed, 3);
  assert.equal(run.metrics.toolCallCount, 4);
  assert.equal(run.status, 'failed');
  f.cleaned();
});

test('without a host meter, a prior sample still blocks a retry and unrelated calls pass through', async () => {
  const f = setup(({ childId, parent }) => {
    f.durable(childId, 1, { usage: { inputTokens: 91000, outputTokens: 1000 } });
    f.dispatch(parent.id);
    f.dispatch(childId);
    return { childId, result };
  });
  const { run } = await f.chat();
  assert.equal(f.calls.length, 1);
  assert.equal(run.status, 'budget_capped');
  assert.equal(run.metrics.totalTokensIn, 91000);
  f.cleaned();
});

test('missing receipts take up room for further calls without becoming fabricated token metrics', async () => {
  const f = setup(({ childId }) => {
    f.dispatch(childId, 1000);
    f.durable(childId, 1, { stream: [] }, 'assistant/attempt');
    f.dispatch(childId, 1000);
    return { childId, result };
  });
  f.ctx.tokenMeter = { measure: () => ({ totalTokens: 20000 }) };
  f.bot.governance.budgets.maxTokensPerRun = 41999;
  const { run } = await f.chat();
  assert.equal(run.status, 'budget_capped');
  assert.equal(run.metrics.usageIncomplete, true);
  assert.equal(run.metrics.totalTokensIn + run.metrics.totalTokensOut, 0);
  assert.equal(f.calls.length, 1);
  assert.equal(f.cashGuard.getDailyCashUsd(), 0.0072);
  f.cleaned();
});

test('cancellation while waiting for usage keeps the current hold, superseded by a receipt if one arrived', async () => {
  for (const received of [false, true]) {
    const ready = Promise.withResolvers();
    const f = setup(({ childId }) => {
      ready.resolve(childId);
      return { childId, result: new Promise(() => {}) };
    });
    const ctrl = new AbortController();
    f.ctx.tokenMeter = { measure: () => ({ totalTokens: 20000 }) };
    const done = f.chat(ctrl.signal);
    const id = await ready.promise;
    await tick();
    f.dispatch(id, 1000);
    f.live(id, { type: 'start' });
    if (received) f.live(id, chunk(first));
    ctrl.abort();
    const { run } = await done;
    assert.equal(run.status, 'aborted');
    assert.equal(run.metrics.totalUsd, received ? 0.00048 : 0.0072);
    assert.equal(run.metrics.totalTokensIn, received ? 6100 : 0);
    assert.equal(f.cashGuard.getDailyCashUsd(), run.metrics.totalUsd);
    await tick();
    f.cleaned();
  }
});

test('an in-flight reservation leaves the daily remainder to other workers, without a duplicate charge', () => {
  const cg = new CashGuard();
  const reserve = botId => cg.reserveSpend({ botId, provider: route.provider, estimatedUsd: 0.01, hardCapDailyUsd: 0.1 });
  const a = reserve('A'), b = reserve('B');
  assert.equal(cg.reviseSpend({ reservationId: a.reservationId, spentUsd: 0.02, nextUsd: 0.05 }), true);
  assert.equal(cg.getDailyCashUsd(), 0.08);
  assert.equal(cg.reviseSpend({ reservationId: b.reservationId, spentUsd: 0.01, nextUsd: 0.021 }), false);
  assert.equal(cg.getDailyCashUsd(), 0.08);
  assert.equal(cg.reviseSpend({ reservationId: b.reservationId, spentUsd: 0.01, nextUsd: 0.02 }), true);
  assert.equal(cg.getDailyCashUsd(), 0.1);
  cg.settleSpend({ reservationId: b.reservationId, actualUsd: 0.015 });
  cg.settleSpend({ reservationId: a.reservationId, actualUsd: 0.025 });
  assert.equal(cg.getDailyCashUsd(), 0.04);
  assert.equal(cg.getBotDailyCashUsd('B'), 0.015);
  assert.equal(cg.getMonthlyCashUsd(), 0.04);
  assert.equal(cg.reviseSpend({ reservationId: a.reservationId, spentUsd: 2 }), false);
  assert.equal(cg._reservations.size, 0);
});

test('missing settlement blocks another dispatch without losing the outstanding hold', async () => {
  const f = setup(({ childId }) => {
    f.dispatch(childId, 1000);
    f.dispatch(childId, 1000);
    return { childId, result };
  });
  f.ctx.tokenMeter = { measure: () => ({ totalTokens: 20000 }) };
  const { run } = await f.chat();
  assert.equal(run.status, 'budget_capped');
  assert.equal(f.calls.length, 1);
  assert.equal(run.metrics.usageIncomplete, true);
  assert.equal(run.metrics.totalTokensIn, 0);
  assert.equal(f.cashGuard.getDailyCashUsd(), 0.0072);
  f.cleaned();
});
