import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { BotRunner } from '../core/execution/bot-runner.js';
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
  return { emit, durable, live, chat, worker, bot, repository, cashGuard, traces, performance, cleaned };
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
