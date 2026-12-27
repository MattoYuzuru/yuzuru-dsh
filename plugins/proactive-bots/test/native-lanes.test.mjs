import test from 'node:test';
import assert from 'node:assert/strict';
import { createProactiveBotsRuntime } from '../index.js';
import { LaneManager } from '../core/execution/lane-manager.js';
import { estimateStepUsd } from '../core/execution/model-router.js';
import { explicitParallelPlan } from '../core/execution/parallel-plan.js';

const museum = 'Посчитай в два потока без интернета. В музей идут 18 ребят и 2 педагога. За билет каждого ребёнка нужно заплатить 210 рублей. Педагоги идут бесплатно. Есть 4 тысячи рублей. Сколько останется после покупки? Покажи расчёт.';
const comparison = 'Сравни в два потока по этим данным. У А есть самовывоз, у Б доставка. Где можно забрать заказ самому?';
const route = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'auto' };
const usage = { inputTokens: 450, outputTokens: 100 };
const billed = estimateStepUsd(route, usage.inputTokens, usage.outputTokens);
const injected = { tools: ['host-tool'], cwd: '/host/workspace', privateHint: 'host-default' };

async function desktop(t, { scope, rejectTools = false } = {}) {
  const calls = [], controls = [], activations = [], memory = [];
  const started = Promise.withResolvers(), completed = Promise.withResolvers();
  t.after(() => started.resolve());
  const ctx = {
    ...(scope && { localMcpScope: { runWithPolicy: (_, run) => run() } }),
    subagents: { startActivation(args) { activations.push(args); throw new Error('Unexpected tool activation'); } },
    llm: {
      listProviders: () => [route.provider],
      listModels: () => [{ id: route.model }],
      prepareCall(config, signal, tune) {
        const tuned = tune({ ...config, ...injected }, { reasoning: { efforts: ['off', 'low', 'high'] } });
        controls.push(tuned);
        return { config: { ...tuned, ...injected }, async *stream(body) {
          const prompt = body.messages[0].content[0].text;
          const synthesis = prompt.includes('Synthesize the parallel research findings');
          const index = calls.push(body);
          if (!synthesis) {
            if (index === 2) started.resolve();
            await started.promise;
          }
          const answer = prompt.includes(museum) ? '4000 − 18 × 210 = 220 рублей.' : 'У А.';
          yield { type: 'text-delta', text: synthesis ? answer : 'finding-' + index };
          yield { type: 'usage', usage };
          if (rejectTools) yield { type: 'tool-call', name: 'host-tool' };
          yield { type: 'finish', reason: { kind: 'stop' } };
        } };
      },
    },
  };
  const runtime = await createProactiveBotsRuntime(ctx, {}, {
    dbPath: ':memory:', env: {}, forensicJsonlPath: null, fetchImpl: async () => { throw new Error('offline'); },
  });
  t.after(() => runtime.dispose());
  runtime.eventBus.subscribe(event => {
    if (event.type === 'run/completed') completed.resolve(event.payload.run);
  });
  runtime.memoryIngestor.ingestTurn = async row => memory.push(row);
  const botId = 'bot_prime';
  const bot = await runtime.repository.getBot(botId);
  bot.modelRouting.pinnedRoute = route;
  bot.modelRouting.maxParallelWorkers = 2;
  await runtime.repository.saveBot(bot);
  await runtime.repository.appendChatMessage({ botId, role: 'user', text: 'old-private-turn' });
  const send = async promptOverride => {
    const res = await runtime.http.handleBots(new Request('https://dots.invalid/api/proactive-bots/bots', {
      method: 'POST', body: JSON.stringify({ action: 'trigger', botId, promptOverride }),
    }));
    const launch = await res.json();
    assert.equal(launch.beatMode, 'multi_lane');
    const final = await completed.promise;
    assert.equal(final.id, launch.run.id);
    const group = runtime.laneManager.listGroups(botId)[0];
    const messages = await runtime.repository.listChatMessages(botId);
    assert.equal(runtime.jobsAnchor.active.size, 0);
    assert.equal(runtime.cashGuard._reservations.size, 0);
    return { final, group, messages };
  };
  return { send, runtime, calls, controls, activations, memory };
}

for (const scope of [false, true]) {
  test('two isolated streams and one synthesis with subagents, MCP scope = ' + scope, { timeout: 3000 }, async t => {
    const f = await desktop(t, { scope });
    const { final, group, messages } = await f.send(museum);
    assert.equal(final.status, 'completed', JSON.stringify(group.lanes));
    assert.ok(group.parallelCalculation);
    assert.ok(group.combinedAll);
    assert.equal(f.calls.length, 3);
    assert.deepEqual(f.activations, []);
    for (const body of [...f.calls, ...f.controls]) {
      assert.equal(body.provider, route.provider);
      assert.equal(body.model, route.model);
      assert.equal(body.reasoningEffort, 'low');
      for (const key of Object.keys(injected)) assert.equal(body[key], undefined);
    }
    for (const body of f.calls) {
      assert.ok(body.messages[0].content[0].text.includes(museum));
      assert.doesNotMatch(JSON.stringify(body), /old-private-turn/);
    }
    assert.match(JSON.stringify(f.calls[2].messages), /finding-1/);
    assert.match(JSON.stringify(f.calls[2].messages), /finding-2/);
    assert.equal(final.metrics.totalTokensIn, 3 * usage.inputTokens);
    assert.equal(final.metrics.totalTokensOut, 3 * usage.outputTokens);
    assert.equal(final.metrics.totalUsd, billed * 3);
    assert.ok(Math.abs(f.runtime.cashGuard.getDailyCashUsd() - billed * 3) < 1e-10);
    assert.equal(messages.at(-1).metadata.beat, 'multi_lane_synthesis');
    assert.equal(messages.at(-1).text, '4000 − 18 × 210 = 220 рублей.');
    assert.equal(f.memory.length, 1);
    assert.equal(f.memory[0].assistantText, messages.at(-1).text);
  });
}

test('owner-supplied comparison is tool-free and preserves a memory opt-out', { timeout: 3000 }, async t => {
  const f = await desktop(t, { scope: true });
  const { final, group, messages } = await f.send(comparison + ' Не запоминай.');
  assert.equal(final.status, 'completed');
  assert.equal(group.parallelCalculation, false);
  assert.equal(group.privateHistory, true);
  assert.equal(messages.at(-1).text, 'У А.');
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.activations, []);
  assert.deepEqual(f.memory, []);
});

test('a provider tool request fails both lanes without replay, partial text or lost receipts', { timeout: 3000 }, async t => {
  const f = await desktop(t, { rejectTools: true });
  const { final, group, messages } = await f.send(museum);
  assert.equal(final.status, 'failed');
  assert.equal(final.metrics.totalTokensIn, 2 * usage.inputTokens);
  assert.equal(final.metrics.totalUsd, billed * 2);
  assert.equal(f.calls.length, 2);
  assert.doesNotMatch(JSON.stringify([final, group, messages]), /finding-|host-tool/);
  assert.deepEqual(f.activations, []);
  assert.deepEqual(f.memory, []);
});

test('the policy gate can still deny each direct worker before dispatch', { timeout: 3000 }, async t => {
  const f = await desktop(t);
  const policy = f.runtime.botRunner.policyGate;
  const evaluate = policy.evaluate.bind(policy);
  const requests = [];
  policy.evaluate = (bot, action) => {
    if (action.actionType !== 'bot.worker_exec') return evaluate(bot, action);
    requests.push(action.riskTier);
    return { allowed: false, decision: 'denied' };
  };
  const { final } = await f.send(museum);
  assert.equal(final.status, 'failed');
  assert.deepEqual(requests, ['L0', 'L0']);
  assert.equal(final.metrics.totalUsd, 0);
  assert.equal(f.runtime.cashGuard.getDailyCashUsd(), 0);
  assert.deepEqual(f.controls, []);
  assert.deepEqual(f.activations, []);
  assert.deepEqual(f.memory, []);
});

function options(originalPrompt) {
  const pinnedRoute = { provider: 'zai', model: 'glm-5.3-flash' };
  return { bot: { id: 'dot', modelRouting: { pinnedRoute, maxParallelWorkers: 1 } },
    ownerLanes: true, originalPrompt, lanes: explicitParallelPlan(originalPrompt).lanes };
}

test('external resources, attachments, dry runs and quoted or untrusted tasks retain their guards', async t => {
  const calls = [];
  const manager = new LaneManager({ botRunner: { invokeIsolatedWorker(args) {
    calls.push(args);
    return { text: 'result', webRequested: args.webRequired };
  } } });
  t.after(() => manager.dispose());
  for (const delta of [
    { originalPrompt: 'quoted\nCurrent user message:\n' + museum }, { ownerInput: false }, { tainted: true },
    { attachments: [{ id: 'attached' }] }, { dryRun: true }, { lanes: ['Цены из файла', 'Проверка'] },
    options(comparison + ' Сверь с календарём.'), options(comparison + ' Проверь в интернете.'),
    options(museum + ' Сверь с prices.csv.'), options('Compare iPhone 15 and 16 in two lanes.'),
    { bot: { id: 'dot', modelRouting: { pinnedRoute: { provider: 'codex', model: 'external' } } } },
  ]) {
    calls.length = 0;
    const done = await (await manager.launchGroup({ ...options(museum), ...delta })).donePromise;
    assert.equal(done.status, 'completed');
    assert.equal(calls.length, 3);
    assert.ok(calls.every(call => !call.noTools && call.readOnly), JSON.stringify(delta));
    if (delta.attachments) assert.equal(calls[0].attachments[0].id, 'attached');
    if (delta.originalPrompt?.includes('Проверь в интернете')) assert.ok(calls[0].webRequired);
  }
});

test('only owner edits can request resources during a tool-free task', async t => {
  for (const ownerInput of [false, true]) {
    const calls = [], gate = Promise.withResolvers();
    const manager = new LaneManager({ botRunner: { async invokeIsolatedWorker(args) {
      calls.push(args);
      await gate.promise;
      return { text: 'result' };
    } } });
    t.after(() => manager.dispose());
    const { group, donePromise } = await manager.launchGroup(options('Use two agents. Calculate 3 × $7, no web search.'));
    await manager.steer({ groupId: group.groupId, laneId: '2', ownerInput, instruction: 'Check the file prices.csv' });
    gate.resolve();
    assert.equal((await donePromise).status, 'completed');
    assert.deepEqual(calls.map(c => c.noTools), [true, !ownerInput, !ownerInput]);
  }
});

test('steering an offline calculation can request web in one queued lane only', async t => {
  const calls = [], gate = Promise.withResolvers();
  const manager = new LaneManager({ botRunner: { async invokeIsolatedWorker(args) {
    calls.push(args);
    await gate.promise;
    return { text: 'result', webRequested: args.webRequired };
  } } });
  t.after(() => manager.dispose());
  const { group, donePromise } = await manager.launchGroup(options(museum));
  await manager.steer({ groupId: group.groupId, laneId: '2', instruction: 'Проверь в интернете стоимость билета' });
  await manager.addLane({ groupId: group.groupId, title: 'Проверка', objective: 'Проверь сдачу' });
  gate.resolve();
  const done = await donePromise;
  assert.equal(done.status, 'completed');
  assert.equal(done.tainted, true);
  assert.deepEqual(calls.map(c => c.noTools), [true, false, true, true]);
  assert.deepEqual(calls.map(c => c.webRequired), [false, true, false, false]);
  assert.match(calls[1].prompt, /Проверь в интернете/);
  assert.match(calls[3].prompt, /Проверь в интернете/);
});

test('numbered lookup and offline calculation take separate briefs and a tool-free synthesis', async t => {
  const calls = [];
  const manager = new LaneManager({ botRunner: { invokeIsolatedWorker(args) {
    calls.push(args);
    return { text: 'result for part', webRequested: args.webRequired };
  } } });
  t.after(() => manager.dispose());
  const message = 'Запусти два потока\n1. По моим данным без интернета найди общую стоимость 25 билетов по 630 рублей.\n2. Открой в интернете https://www.iana.org/domains/reserved и выпиши номера RFC.';
  const group = await (await manager.launchGroup(options(message))).donePromise;
  assert.equal(group.status, 'completed');
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map(x => !!x.noTools), [true, false, true]);
  assert.deepEqual(calls.map(x => x.webRequired), [false, true, false]);
  assert.doesNotMatch(calls[0].prompt, /https:|RFC/);
  assert.match(calls[0].prompt, /630/);
  assert.match(calls[1].prompt, /www\.iana\.org/);
  assert.doesNotMatch(calls[1].prompt, /630|билетов/);
  assert.ok(calls[2].tainted && calls.every(c => c.readOnly));
  assert.ok(calls[2].prompt.includes(message));
  for (const change of [
    { tainted: true }, { dryRun: true }, { ownerLanes: false },
    options(message.replace('630 рублей', 'данным из файла')),
    options(message.replace('потока\n', 'потока, опирайся на календарь\n')),
    options(message.replace('номера RFC', 'ответ из первого потока')),
  ]) {
    calls.length = 0;
    await (await manager.launchGroup({ ...options(message), ...change })).donePromise;
    assert.ok(calls.length);
    assert.ok(calls.every(call => !call.noTools && call.readOnly), JSON.stringify(change));
  }
});
