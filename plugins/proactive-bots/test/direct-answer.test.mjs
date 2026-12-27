import test from 'node:test';
import assert from 'node:assert/strict';
import { createProactiveBotsRuntime } from '../index.js';
import { estimateStepUsd } from '../core/execution/model-router.js';
import { BotRunner } from '../core/execution/bot-runner.js';
import { CashGuard } from '../core/execution/cash-guard.js';
import { CallSessionManager, DualBrainOrchestrator } from '../core/voice-call/index.js';

const route = { provider: 'deepseek-official', model: 'deepseek-flash', billingTier: 'cash_api' };
const policy = { billingPolicy: 'unrestricted', pinnedRoute: route };
const usage = { inputTokens: 484, outputTokens: 81 };
const billed = estimateStepUsd(route, usage.inputTokens, usage.outputTokens);
const frame = [
  '<｜｜DSML｜｜ calls>',
  '<｜｜DSML｜｜ invoke name="bot_sessions_query">',
  '<｜｜DSML｜｜ parameter name="query" string="true">test-marker</｜｜DSML｜｜ parameter>',
  '</｜｜DSML｜｜ invoke>',
  '</｜｜DSML｜｜ calls>',
].join('\n');
const v4 = frame.replaceAll('｜｜DSML｜｜ ', '｜DSML｜').replaceAll('calls>', 'tool_calls>');
const v32 = v4.replaceAll('tool_calls>', 'function_calls>');
const ctxFor = fixture => ({ llm: {
  listProviders: () => [route.provider],
  listModels: () => [{ id: route.model }],
  prepareCall: config => ({ config, async *stream(body) {
    fixture.calls.push(body);
    if (fixture.stream) { yield* fixture.stream(body, fixture.calls.length); return; }
    for (const text of fixture.replies?.shift() ?? fixture.chunks) yield { type: 'text-delta', text };
    yield { type: 'usage', usage };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } }),
} });

async function setup(t, chunks) {
  const events = [], ingested = [], fixture = { calls: [], chunks };
  const runtime = await createProactiveBotsRuntime(ctxFor(fixture), {}, {
    dbPath: ':memory:', env: {}, forensicJsonlPath: null, fetchImpl: async () => { throw Error('offline'); },
  });
  t.after(() => runtime.dispose());
  runtime.eventBus.subscribe(e => events.push(e));
  runtime.memoryIngestor.ingestTurn = async args => ingested.push(args.assistantText);
  const bot = await runtime.repository.getBot('bot_prime');
  bot.modelRouting = { ...bot.modelRouting, ...policy };
  const ask = (promptOverride, twoBeat = false) => runtime.botRunner.executeTick({
    bot: { ...bot, chatConfig: { twoBeat } }, triggerKind: 'user_chat', directUserRequest: true,
    trustedUserText: true, promptOverride,
  });
  return { runtime, bot, ask, events, ingested, fixture };
}

for (const [role, prompt, raw, expected] of [
  ['worker', 'Напиши короткий ответ', frame, /инструмент/],
  ['reflex', 'Hi', '{"mode":"direct"}' + v4, /tool/],
  ['historyAnswer', 'Поищи в нашей переписке. Где мой зонт?', 'Проверяю.\n' + v32, /инструмент/],
]) test(role + ' rejects a split text tool request once, retaining usage and no partial answer', async t => {
  const { runtime, bot, ask, events, ingested, fixture } = await setup(t, [...raw]);
  const outcome = await ask(prompt, role === 'reflex');
  assert.equal(fixture.calls.length, 1);
  assert.equal(outcome.run.status, 'failed');
  assert.equal(outcome.error, 'unexpected_tool_request');
  assert.equal(outcome.envelope, null);
  assert.equal(outcome.chatMessage.metadata.error, true);
  assert.match(outcome.chatMessage.text, expected);
  assert.equal(outcome.run.metrics.totalTokensIn, usage.inputTokens);
  assert.equal(outcome.run.metrics.totalTokensOut, usage.outputTokens);
  assert.ok(billed > 0);
  assert.equal(outcome.run.metrics.totalUsd, billed);
  assert.equal(runtime.cashGuard.getDailyCashUsd(), billed);
  assert.equal(runtime.cashGuard._reservations.size, 0);
  const row = runtime.features.performance.snapshot().byRole.find(r => r.role === role);
  assert.equal(row.failed, 1);
  assert.equal(row.output, usage.outputTokens);
  assert.deepEqual(ingested, []);
  const messages = await runtime.repository.listChatMessages(bot.id);
  assert.doesNotMatch(JSON.stringify({ outcome, events, messages }), /DSML|bot_sessions_query|test-marker|Проверяю\./);
});

test('long text, documented protocol samples and requested JSON data remain literal', async t => {
  const { ask, fixture } = await setup(t, []);
  const tick = String.fromCharCode(96);
  for (const [prompt, text] of [
    ['Explain', 'Text\n'.repeat(700) + 'Final paragraph: DSML, tool_calls, <invoke name="ok">, <calls>.'],
    ['Explain', 'Example\n' + tick.repeat(3) + 'xml\n' + frame + '\n' + tick.repeat(3) + '\nEnd.'],
    ['Explain', 'Syntax ' + tick + '<｜DSML｜invoke name="demo">' + tick + ' is shown here.'],
    ['Explain', 'The documentation calls this "<｜DSML｜tool_calls>" or «<｜DSML｜function_calls>».'],
    ['Explain', v32.split('\n').map(line => '> ' + line).join('\n')],
    ['Return only JSON', JSON.stringify({ mode: 'direct', example: v4 })],
  ]) {
    fixture.chunks = [text];
    const outcome = await ask(prompt);
    assert.equal(outcome.run.status, 'completed');
    assert.equal(outcome.chatMessage.text, text);
  }
});

test('a later unquoted invocation after a literal example still fails, including legacy text collectors', async () => {
  for (const raw of [
    '~~~xml\n' + frame + '\n~~~\n' + v4,
    'An introduction.\n<|DSML|invoke name="example">',
    'A'.repeat(48_000) + frame.replaceAll('｜', '|'),
    '<｜DSML｜tool_calls>\n<｜DSML｜invoke name=',
    '~~~\n' + frame,
  ]) {
    const runner = new BotRunner({ ctx: { llm: { prepareCall: () => ({ collectText: async () => raw }) } } });
    const reply = await runner._streamDirectLlm({ route, purpose: 'worker', userText: 'Hi' });
    assert.equal(reply.status, 'failed');
    assert.ok(reply.tokensOut > 0);
    assert.doesNotMatch(JSON.stringify(reply), /DSML|test-marker/);
  }
});

test('a rejected final answer after an acknowledgement retains both receipts and stops', async t => {
  const { ask, fixture, runtime } = await setup(t, []);
  fixture.replies = [['{"mode":"ack_then_deep"}\nOne moment.'], [frame]];
  const { run } = await ask('Hi', true);
  assert.equal(fixture.calls.length, 2);
  assert.equal(run.status, 'failed');
  assert.equal(run.metrics.totalTokensOut, 2 * usage.outputTokens);
  assert.equal(run.metrics.totalUsd, 2 * billed);
  assert.equal(runtime.cashGuard.getDailyCashUsd(), 2 * billed);
});

function voice(chunks) {
  const fixture = { calls: [], chunks };
  const ctx = ctxFor(fixture);
  const cashGuard = new CashGuard();
  const modelRouter = { cashGuard, resolveRoute: () => ({ action: 'selected', selected: route }) };
  const orchestrator = new DualBrainOrchestrator({ ctx, modelRouter });
  return { fixture, ctx, cashGuard, modelRouter, orchestrator };
}

for (const role of ['fast', 'deep']) test('voice ' + role + ' blocks split frames before captions or speech, charges once', async () => {
  const prefix = role === 'fast' ? '{"track":"fast_only"}\n' : '';
  const { fixture, cashGuard, orchestrator } = voice([prefix, ...frame]);
  const exposed = [];
  const opts = { policy, turnId: 'offline', transcript: 'Hi',
    onDelta: delta => exposed.push(delta), onClause: clause => exposed.push(clause.text) };
  await assert.rejects(role === 'fast' ? orchestrator.runFastTurn(opts) : orchestrator.runDeepTrack(opts),
    { code: 'unexpected_tool_request' });
  assert.equal(fixture.calls.length, 1);
  assert.equal(cashGuard.getDailyCashUsd(), billed);
  assert.deepEqual(exposed, []);
});

test('call summary falls back to actual dialogue without replaying the model', async () => {
  const deps = voice([frame]);
  const manager = new CallSessionManager(deps);
  const summary = await manager._summarizeCall({
    botId: 'bot_prime', bot: { id: 'bot_prime', modelRouting: policy }, language: 'en',
    routingPolicy: policy, fastBrain: route, fullTranscript: [{ role: 'user', text: 'Umbrella' }],
  });
  assert.equal(deps.fixture.calls.length, 1);
  assert.equal(summary, 'Umbrella');
  assert.equal(deps.cashGuard.getDailyCashUsd(), billed);
});

test('speech streams comparisons immediately and suppresses a subsequent frame even after a visible prefix', async () => {
  const exposed = [];
  const orchestrator = new DualBrainOrchestrator({
    modelRouter: { resolveRoute: () => ({ action: 'selected', selected: route }) },
    async *fastInvoker() {
      yield 'Compare: 2 ';
      assert.equal(exposed.join(''), 'Compare: 2 ');
      yield '<';
      yield ' 3. ';
      assert.equal(exposed.join(''), 'Compare: 2 < 3. ');
      yield '<';
      yield* v4.slice(1);
    },
  });
  await assert.rejects(orchestrator.runFastTurn({ transcript: 'Hi', policy, onDelta: d => exposed.push(d) }),
    { code: 'unexpected_tool_request' });
  assert.equal(exposed.join(''), 'Compare: 2 < 3. ');
});

for (const [phase, twoBeat, calls] of [
  ['truncated fast answer and successful worker', true, 2],
  ['truncated worker', false, 1],
  ['both streams truncated', true, 2],
]) test(phase + ': retain each reported charge once, publish no drafts', async t => {
  const f = await setup(t, []);
  const accepted = phase.includes('successful');
  f.fixture.stream = async function* (body, index) {
    const ok = accepted && index === 2;
    yield { type: 'text-delta', text: ok ? 'final' : 'abandoned prefix' };
    yield { type: 'usage', usage };
    yield { type: 'finish', reason: { kind: ok ? 'stop' : 'length' } };
  };
  const out = await f.ask('Hello', twoBeat);
  assert.equal(out.run.status, accepted ? 'completed' : 'failed');
  assert.equal(f.fixture.calls.length, calls);
  assert.equal(f.runtime.cashGuard.getDailyCashUsd(), billed * calls);
  assert.equal(out.run.metrics.totalTokensIn, usage.inputTokens * calls);
  assert.equal(out.run.metrics.totalTokensOut, usage.outputTokens * calls);
  assert.equal(out.run.metrics.totalUsd, billed * calls);
  assert.equal(f.runtime.cashGuard._reservations.size, 0);
  assert.doesNotMatch(JSON.stringify({ out, events: f.events, ingested: f.ingested }), /abandoned prefix/);
});

test('an aborted stream with generation in progress and no usage keeps its conservative cash estimate but claims no measured tokens', async t => {
  const f = await setup(t, []);
  let retained;
  f.fixture.stream = async function* () {
    retained = [...f.runtime.cashGuard._reservations.values()][0].reservedUsd;
    yield { type: 'reasoning-delta' };
    yield { type: 'finish', reason: { kind: 'incomplete' } };
  };
  const out = await f.ask('Hello');
  assert.ok(retained > 0);
  assert.equal(out.run.status, 'failed');
  assert.equal(f.runtime.cashGuard.getDailyCashUsd(), retained);
  assert.equal(out.run.metrics.totalUsd, retained);
  assert.equal(out.run.metrics.totalTokensOut, 0);
  assert.equal(f.runtime.features.performance.snapshot().byRole[0].measured, 0);
  assert.equal(f.runtime.cashGuard._reservations.size, 0);
});

test('a provider error before generation releases the estimate', async t => {
  const f = await setup(t, []);
  f.fixture.stream = async function* () { throw Error('provider refused'); };
  const out = await f.ask('Hello', true);
  assert.equal(out.run.status, 'failed');
  assert.equal(f.runtime.cashGuard.getDailyCashUsd(), 0);
  assert.equal(f.runtime.cashGuard._reservations.size, 0);
});

for (const [channel, reported] of [
  ['fast', { inputTokens: 200, outputTokens: 100, cacheReadTokens: 800, totalTokens: 1100 }],
  ['worker', { inputTokens: 1000, outputTokens: 100, inputTokensDetails: { cachedTokens: 800 }, totalTokens: 1100 }],
]) test(channel + ': discount only the reported cache read at settlement, retaining all input tokens', async t => {
  const f = await setup(t, []);
  f.fixture.stream = async function* () {
    yield { type: 'text-delta', text: channel === 'fast' ? '{"mode":"direct"}\nhello' : 'hello' };
    yield { type: 'usage', usage: reported };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  const out = await f.ask('Hello', channel === 'fast');
  assert.equal(out.run.status, 'completed');
  assert.equal(f.fixture.calls.length, 1);
  assert.equal(out.run.metrics.totalTokensIn, 1000);
  assert.equal(out.run.metrics.totalTokensOut, 100);
  assert.equal(f.runtime.cashGuard.getDailyCashUsd(), 0.000185);
  assert.equal(out.run.metrics.totalUsd, 0.000185);
  assert.equal(estimateStepUsd(route, 1000, 100), 0.00042);
  assert.equal(estimateStepUsd(route, 1000, 100, null, 1001), 0.00042);
  assert.equal(f.runtime.features.performance.snapshot().byRole[0].cached, 800);
});

test('a refused second reservation retains the first receipt and budget boundary without a second dispatch', async t => {
  const f = await setup(t, []);
  const high = { inputTokens: 10_000, outputTokens: 300 };
  const spent = estimateStepUsd(route, high.inputTokens, high.outputTokens);
  f.bot.governance.budgets.maxUsdPerRun = spent + 0.0001;
  f.fixture.stream = async function* () {
    yield { type: 'usage', usage: high };
    yield { type: 'finish', reason: { kind: 'length' } };
  };
  const out = await f.ask('Hello', true);
  assert.equal(f.fixture.calls.length, 1);
  assert.equal(out.run.status, 'budget_capped');
  assert.equal(out.run.metrics.totalTokensIn, high.inputTokens);
  assert.equal(out.run.metrics.totalUsd, spent);
  assert.equal(f.runtime.cashGuard.getDailyCashUsd(), spent);
  assert.equal(f.runtime.cashGuard._reservations.size, 0);
});
