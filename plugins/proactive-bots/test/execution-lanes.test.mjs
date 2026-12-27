import test from 'node:test';
import assert from 'node:assert/strict';
import { LaneManager } from '../core/execution/lane-manager.js';
import { explicitParallelPlan, simpleParallelCalculation } from '../core/execution/parallel-plan.js';
import { ModelRouter } from '../core/execution/model-router.js';
import { KillSwitch } from '../core/security/kill-switch.js';
import { MAX_PARALLEL_WORKERS_HARD_CAP } from '../core/domain/defaults.js';

const bot = { id: 'local', modelRouting: { maxParallelWorkers: 1, pinnedRoute: { provider: 'qwen-token-plan-individual', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } } };
const task = { bot, originalPrompt: 'Study', lanes: ['A', 'B'] };
const isSynthesis = ({ runId }) => runId.includes('_synth_');
function setup(worker, options = {}) {
  const calls = [], chat = [], memory = [], events = [];
  const manager = new LaneManager({
    botRunner: worker && { async invokeIsolatedWorker(args) { calls.push(args); return worker(args); } },
    repository: { async appendChatMessage(message) { chat.push(message); return message; } },
    memoryIngestor: { async ingestTurn(turn) { memory.push(turn); } },
    eventBus: { publish(topic, data) { events.push([topic, data]); } },
    ...options,
  });
  return { manager, calls, chat, memory, events };
}

test('research lanes retain explicit off on a pin or configured worker with and without a router', async () => {
  const route = { provider: 'qwen-token-plan-individual', model: 'qwen3.8-flash', reasoningEffort: 'off' };
  for (const modelRouter of [undefined, new ModelRouter()]) {
    for (const modelRouting of [{ pinnedRoute: route }, { primary: route }, { swarmWorkers: [route] }]) {
      const { manager, calls } = setup(() => ({ text: 'result' }), { modelRouter });
      const done = await (await manager.launchGroup({ ...task, bot: { ...bot, modelRouting } })).donePromise;
      assert.equal(done.status, 'completed');
      const lanes = calls.filter(call => !isSynthesis(call));
      assert.equal(lanes.length, 2);
      for (const { route: selected } of lanes) {
        assert.equal(selected.provider, route.provider);
        assert.equal(selected.model, route.model);
        assert.equal(selected.reasoningEffort, 'off');
      }
    }
  }
});

test('no runner, unusable outputs, denied actions and approvals cannot become findings', async () => {
  for (const result of [null, {}, { text: ' ' }, { summary: { message: 'invalid' } },
    { text: '{"mode":"direct"}' }, { ok: false }, { status: 'failed' }, { error: 'invalid' },
    { isError: true }, { abortedByLoopBreaker: true }, { stopReason: 'error' },
    { policyDenied: true }, { awaitingApproval: true }, { status: 'awaiting_approval' }]) {
    const { manager, calls, chat, memory } = setup(result && (() => ({
      ...(Object.keys(result).length && !('text' in result) ? { summary: 'bad' } : {}), ...result,
    })));
    const done = await (await manager.launchGroup(task)).donePromise;
    assert.equal(done.status, 'failed', JSON.stringify(result));
    assert.ok(done.lanes.every(lane => lane.status === 'failed' && lane.error));
    assert.equal(calls.some(isSynthesis), false);
    assert.equal(memory.length, 0);
    assert.doesNotMatch(chat.at(-1).text, /bad/);
    assert.equal(chat.at(-1).metadata.lanesCompleted, 0);
  }
});

test('read-only work, accounting and taint reach synthesis and the consumer', async () => {
  const { manager, calls, memory } = setup(args => ({
    text: isSynthesis(args) ? 'synthesis' : 'finding', tainted: args.runId.includes('_L2_'),
    tokensIn: 4, tokensOut: 2, costUsd: 1, toolCallCount: 1,
  }));
  const done = await (await manager.launchGroup(task)).donePromise;
  assert.equal(done.status, 'completed');
  assert.equal(done.synthesisSummary, 'synthesis');
  assert.ok(calls.every(call => call.readOnly));
  assert.equal(calls.at(-1).tainted, true);
  assert.equal(memory[0].tainted, true);
  assert.equal(done.tainted, true);
  assert.deepEqual(done.metrics, { totalTokensIn: 12, totalTokensOut: 6, totalUsd: 3, toolCallCount: 3 });
});

test('partial failure and bad synthesis show genuine findings with coverage', async () => {
  const { manager, chat } = setup(args => args.runId.includes('_L1_') ? { text: 'verified' }
    : { status: 'failed', bodyMarkdown: 'wrong' });
  const done = await (await manager.launchGroup(task)).donePromise;
  assert.equal(done.status, 'completed');
  assert.match(chat.at(-1).text, /verified/);
  assert.match(chat.at(-1).text, /1\/2/);
  assert.doesNotMatch(chat.at(-1).text, /wrong/);
});

test('no synthesis or memory if workers report cancellation or group is invalidated', async () => {
  for (const mode of ['cancelled', 'signal', 'reset', 'kill']) {
    const controller = new AbortController();
    const servicesRef = { resetEpoch: 0 };
    const killSwitch = new KillSwitch();
    const gate = Promise.withResolvers();
    const { manager, chat, memory, events } = setup(() => gate.promise, { servicesRef, killSwitch });
    const { donePromise } = await manager.launchGroup({ ...task, signal: controller.signal });
    if (mode === 'signal') controller.abort();
    if (mode === 'reset') servicesRef.resetEpoch++;
    if (mode === 'kill') killSwitch.abortAllRuns();
    gate.resolve(mode === 'cancelled' ? { status: 'cancelled', summary: 'wrong' } : { text: 'late' });
    const done = await donePromise;
    assert.equal(done.status, 'cancelled', mode);
    assert.ok(done.lanes.every(lane => lane.status === 'cancelled'));
    assert.equal(manager.hasActiveGroup(), false);
    assert.equal(manager._groupControllers.size, 0);
    assert.equal(chat.length, 1);
    assert.equal(memory.length, 0);
    assert.equal(events.filter(([topic, data]) => topic === 'bot/activity' && data.phase === 'idle').length, 1);
  }
});

test('single queue respects policy, scopes queued instructions and attachments, rejects bad targets', async () => {
  const gate = Promise.withResolvers();
  const { manager, calls, events } = setup(async () => { await gate.promise; return { text: 'result' }; });
  const { group, donePromise } = await manager.launchGroup({ ...task, maxParallel: 5, lanes: ['A','B','C'] });
  const target = { groupId: group.groupId, botId: bot.id };
  assert.equal(calls.length, 1);
  assert.deepEqual(group.targets, { queue: 2500, lane: 45000, synthesis: 20000, research: 90000 });
  assert.ok(group.lanes.every(lane => Number.isSafeInteger(lane.queuedAtMs)));
  assert.ok(group.lanes[0].admittedAtMs >= group.lanes[0].queuedAtMs);
  assert.equal(group.lanes[1].admittedAtMs, null);
  assert.equal(group.lanes[2].admittedAtMs, null);
  await assert.rejects(manager.steer({ ...target, laneId: 'lane_9', instruction: 'bad' }));
  const bad = await manager.tryHandleMidFlightSteering({ bot, text: 'cancel lane 9' });
  assert.equal(bad.result.ok, false);
  assert.equal(manager.getActiveGroup().steeringNotes.length, 0);
  await manager.steer({ ...target, laneId: '2', instruction: 'special', attachments: [{ id: 'special' }] });
  gate.resolve();
  const done = await donePromise;
  assert.equal(done.lanes.length, 3);
  assert.ok(events.some(([topic, data]) => topic === 'lanes/updated' &&
    data.group.synthesizing && Number.isSafeInteger(data.group.synthesisStartedAtMs)));
  assert.equal(done.synthesisStartedAtMs, null);
  for (const lane of done.lanes) {
    assert.equal(lane.queueMs, lane.admittedAtMs - lane.queuedAtMs);
    assert.ok(events.some(([topic, data]) => topic === 'lanes/updated' &&
      data.group.lanes.some(l => l.laneId === lane.laneId && l.status === 'running' &&
        l.admittedAtMs === lane.admittedAtMs && l.elapsedMs === null)));
  }
  assert.equal(calls[1].prompt.match(/special/g)?.length, 1);
  assert.equal(calls[1].attachments[0].id, 'special');
  assert.doesNotMatch(calls[2].prompt, /special/);
  assert.equal(calls[3].prompt.match(/special/g)?.length, 1);
  assert.equal((await manager.cancelLane({ ...target, laneId: '1' })).ok, false);
  assert.equal((await manager.cancelGroup(target)).ok, false);
  await assert.rejects(manager.addLane({ ...target, objective: 'too late' }));
  await assert.rejects(manager.steer({ ...target, instruction: 'too late' }));
  assert.deepEqual(manager.listGroups()[0], done);
});

test('concurrent addLane never crosses the hard cap or loses launch policy', async () => {
  const gate = Promise.withResolvers();
  const { manager, calls } = setup(() => gate.promise, {
    repository: { async getBot() { return null; } },
  });
  const restricted = { ...bot, modelRouting: { billingPolicy: 'free_only', maxParallelWorkers: 1,
    primary: { provider: 'ollama', model: 'local' } } };
  const { group, donePromise } = await manager.launchGroup({ ...task, bot: restricted });
  const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) =>
    manager.addLane({ groupId: group.groupId, objective: String(i) })));
  gate.resolve({ text: 'ok' });
  const done = await donePromise;
  assert.equal(results.filter(r => r.status === 'fulfilled').length, MAX_PARALLEL_WORKERS_HARD_CAP - 2);
  assert.equal(done.lanes.length, MAX_PARALLEL_WORKERS_HARD_CAP);
  assert.ok(calls.every(c => c.route.provider === 'ollama'));
});

test('addLane and repeated steering during synthesis cannot commit stale results or overlap maxParallel=1', async () => {
  const starts = Array.from({ length: 3 }, () => Promise.withResolvers());
  const gates = starts.map(() => Promise.withResolvers());
  let round = 0;
  const { manager, calls, chat } = setup(async args => {
    if (!isSynthesis(args)) return { text: 'lane result' };
    const idx = round++;
    starts[idx].resolve();
    await gates[idx].promise;
    return { text: 'round ' + idx };
  });
  const { group, donePromise } = await manager.launchGroup(task);
  await starts[0].promise;
  await manager.addLane({ groupId: group.groupId, objective: 'added' });
  assert.equal(calls.length, 3);
  gates[0].resolve();
  await starts[1].promise;
  await manager.steer({ groupId: group.groupId, instruction: 'final detail' });
  gates[1].resolve();
  await starts[2].promise;
  gates[2].resolve();
  const done = await donePromise;
  assert.equal(done.synthesisSummary, 'round 2');
  assert.match(calls.at(-1).prompt, /final detail/);
  assert.equal(chat.filter(m => m.metadata.beat === 'multi_lane_synthesis').length, 1);
  assert.equal(chat.at(-1).metadata.lanesCompleted, 3);
});

test('failed final persistence does not publish success or ingest memory', async () => {
  const { manager, memory } = setup(() => ({ text: 'result' }), {
    repository: { async appendChatMessage(msg) {
      if (msg.metadata.beat === 'multi_lane_synthesis') throw new Error('disk');
      return msg;
    } },
  });
  const done = await (await manager.launchGroup(task)).donePromise;
  assert.equal(done.status, 'failed');
  assert.equal(memory.length, 0);
});

test('cancel all during non-cooperative synthesis drains the group and rejects late publication', async () => {
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const { manager, memory, chat } = setup(args => {
    if (!isSynthesis(args)) return { text: 'result' };
    started.resolve();
    return gate.promise;
  });
  const { donePromise } = await manager.launchGroup(task);
  await started.promise;
  const cancelled = await manager.tryHandleMidFlightSteering({ bot, text: 'cancel all lanes' });
  assert.equal(cancelled.kind, 'cancel');
  const done = await donePromise;
  gate.resolve({ text: 'too late' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done.status, 'cancelled');
  assert.deepEqual(manager.listGroups()[0], done);
  assert.deepEqual(chat.map(msg => msg.metadata.beat), ['multi_lane_ack', 'lane_cancel']);
  assert.equal(memory.length, 0);
});

test('dry-run governance and spending caps survive handoff, without memory writes', async () => {
  const reservations = [], settlements = [];
  const { manager, calls, memory, chat } = setup(() => ({ text: 'result' }), {
    cashGuard: {
      evaluatePreStep(params) { reservations.push(params); return { allowed: true }; },
      settleSpend(params) { settlements.push(params); },
    },
  });
  const governed = { ...bot, governance: { budgets: { maxUsdPerRun: 1, maxUsdPerDay: 3 } } };
  const done = await (await manager.launchGroup({ ...task, bot: governed, dryRun: true, tainted: true })).donePromise;
  assert.equal(done.status, 'completed');
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.readOnly && call.dryRun && call.tainted));
  assert.ok(chat.every(m => m.dryRun));
  assert.equal(memory.length, 0);
  assert.equal(reservations.length, 3);
  assert.ok(reservations.every(r => r.maxUsdPerRun === 1 && r.botHardCapDailyUsd === 3));
  assert.equal(settlements.length, 3);
});

test('explicit parallel online checks require an observed web request in each lane and propagate taint to the final message', async () => {
  const request = { ...task, originalPrompt: 'Проверь в интернете две цены.' };
  const failed = setup(() => ({ text: 'unsupported claim', tokensOut: 1 }));
  const stopped = await (await failed.manager.launchGroup(request)).donePromise;
  assert.equal(stopped.status, 'failed');
  assert.equal(stopped.metrics.totalTokensOut, 2);
  assert.doesNotMatch(failed.chat.at(-1).text, /unsupported claim/);
  const partial = setup(args => {
    if (isSynthesis(args)) {
      assert.equal(args.webRequired, false);
      assert.equal(args.tainted, true);
      assert.doesNotMatch(args.prompt, /unchecked/);
      return { text: 'One source.' };
    }
    assert.equal(args.webRequired, true);
    assert.equal(args.readOnly, true);
    return args.runId.includes('_L1_') ? { text: 'First source', webRequested: true } : { text: 'unchecked' };
  });
  const result = await (await partial.manager.launchGroup(request)).donePromise;
  assert.equal(result.status, 'completed');
  assert.equal(partial.chat.at(-1).metadata.tainted, true);
  assert.equal(partial.chat.at(-1).metadata.lanesCompleted, 1);
  assert.match(partial.chat.at(-1).text, /One source/);
});

const shortBill = 'Посчитай в два потока. Три рулона по 120 ₽ и скидка 20%. Сколько платить?';
const simpleTask = { originalPrompt: shortBill, ownerInput: true, ownerLanes: true, lanes: explicitParallelPlan(shortBill).lanes };

test('only an explicit local arithmetic plan gets the short parallel goal', async () => {
  const size = text => simpleParallelCalculation(text, explicitParallelPlan(text)?.lanes);
  assert.equal(size(shortBill), true);
  assert.equal(size('Посчитай в два потока, когда оба закончат. Задачи на 30 минут и 45 минут.'), true);
  assert.equal(size('Use three agents. What do 5 packs at $4 cost with a 10% discount?'), true);
  for (const suffix of ['Исследуй риски.', 'Проверь в интернете.', 'По новым законам.', 'Ставка налога?',
    'Выполни максимально тщательно.', 'Сохрани в файл.', 'Включи High.', 'Речь о здоровье.',
    'Research the sources.', 'Also check online.', 'Double-check the prescription.', '@user', 'https://example.org',
    '\n1. Compute this\n2. Check it', 'x'.repeat(500)]) {
    assert.equal(size(shortBill + ' ' + suffix), false, suffix);
  }
  assert.equal(size('За 3 билета по 240 ₽ сколько?'), false);
  assert.equal(size('Запусти два агента. Сравни цену работ.'), false);
  const modelRouter = new ModelRouter();
  for (const delta of [
    { ownerInput: false }, { ownerLanes: false }, { tainted: true }, { attachments: [{ id: 'one' }] },
    { lanes: [{ title: 'Cost', objective: 'Look up the cost' }, { title: 'Check', objective: 'Check it' }] },
    { originalPrompt: 'Original request\nCurrent user message:\n' + shortBill },
    { lanes: simpleTask.lanes.map(lane => ({ ...lane, focus: 'Research news' })) },
  ]) {
    const { manager } = setup(() => ({ text: 'result' }), { modelRouter });
    const { group, donePromise } = await manager.launchGroup({ bot, ...simpleTask, ...delta });
    assert.equal(group.parallelCalculation, false);
    assert.equal(group.targets.research, 90000);
    await donePromise;
  }
});

test('short plans observe model and effort pins even at synthesis', async () => {
  for (const effort of ['auto','off','high']) {
    const pinnedRoute = { provider: 'qwen-token-plan-individual', model: 'qwen3.8-flash', reasoningEffort: effort };
    const { manager, calls } = setup(() => ({ text: 'result' }), { modelRouter: new ModelRouter() });
    const { group, donePromise } = await manager.launchGroup({ ...simpleTask, bot: { ...bot, modelRouting: { pinnedRoute } } });
    assert.equal(group.parallelCalculation, true);
    assert.equal(group.targets.research, 15000);
    assert.equal((await donePromise).status, 'completed');
    assert.equal(calls.length, 3);
    assert.ok(calls.slice(0, -1).every(call => !call.prompt.includes('Cross-check every stated number')));
    assert.match(calls.at(-1).prompt, /Cross-check every stated number/);
    for (const { route } of calls) {
      assert.equal(route.provider, pinnedRoute.provider);
      assert.equal(route.model, pinnedRoute.model);
      assert.equal(route.reasoningEffort, effort === 'auto' ? 'low' : effort);
    }
  }
});

test('four short calculation lanes retain the exact question, two solutions and two focused checks', async () => {
  for (const [originalPrompt, expected] of [
    [shortBill.replace('два', 'четыре'), ['Расчёт', 'Независимая проверка', 'Условия', 'Границы']],
    ['Use four agents. What do 5 packs at $4 cost with a 10% discount?', ['Calculation', 'Independent check', 'Conditions', 'Boundaries']],
    [shortBill, null],
    [shortBill.replace('два', 'три'), null],
  ]) {
    const lanes = explicitParallelPlan(originalPrompt).lanes;
    const { manager, calls } = setup(() => ({ text: 'result' }), { modelRouter: new ModelRouter() });
    const { group, donePromise } = await manager.launchGroup({ bot, ...simpleTask, originalPrompt, lanes });
    assert.equal(group.parallelCalculation, true);
    assert.deepEqual(group.lanes.map(lane => lane.title), expected || lanes.map(lane => lane.title));
    assert.equal((await donePromise).status, 'completed');
    assert.equal(calls.length, lanes.length + 1);
    for (const { prompt } of calls.slice(0, -1)) {
      assert.ok(prompt.includes(originalPrompt));
      assert.equal(prompt.includes('at most 40 words'), !!expected);
    }
    assert.ok(calls.slice(0, -1).every(({ prompt }) => group.lanes.some(lane => prompt.includes(lane.objective))));
    assert.doesNotMatch(calls.at(-1).prompt, /at most 40 words/);
  }
});

test('owner-defined plans and late corrections do not receive the four-way shortcut', async () => {
  const originalPrompt = shortBill.replace('два', 'четыре');
  const lanes = explicitParallelPlan(originalPrompt).lanes;
  const manual = lanes.map((lane, i) => i !== 3 ? lane : { ...lane, title: 'Проверка условий', objective: 'Сверь со списком пожеланий' });
  const a = setup(() => ({ text: 'ready' }), { modelRouter: new ModelRouter() });
  const own = await a.manager.launchGroup({ bot, ...simpleTask, originalPrompt, lanes: manual });
  assert.equal(own.group.parallelCalculation, false);
  assert.equal(own.group.lanes.at(-1).objective, manual.at(-1).objective);
  assert.equal((await own.donePromise).status, 'completed');
  assert.ok(a.calls.every(c => !c.prompt.includes('at most 40 words')));
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const { manager, calls } = setup(async args => {
    if (args.runId.includes('_L1_')) { entered.resolve(); await gate.promise; }
    return { text: 'ready' };
  }, { modelRouter: new ModelRouter() });
  const { group, donePromise } = await manager.launchGroup({
    ...simpleTask, bot: { ...bot, modelRouting: { maxParallelWorkers: 1 } }, originalPrompt, lanes,
  });
  await entered.promise;
  await manager.steer({ groupId: group.groupId, botId: bot.id, instruction: 'Проверь изменения подробно.' });
  gate.resolve();
  await donePromise;
  assert.match(calls[0].prompt, /at most 40 words/);
  assert.ok(calls.length >= 5);
  assert.ok(calls.slice(1).every(c => !c.prompt.includes('at most 40 words')));
  assert.ok(calls.slice(1, -1).every(c => c.prompt.includes('Проверь изменения подробно.')));
});

test('an edit, addition, cancellation or partial result keeps synthesis on the research plan', async () => {
  for (const action of ['steer','add','cancel','fail']) {
    const gate = Promise.withResolvers(), entered = Promise.withResolvers(), choices = [];
    const modelRouter = new ModelRouter(), pick = modelRouter.resolveRoute.bind(modelRouter);
    modelRouter.resolveRoute = data => {
      if (data.prompt?.startsWith('Synthesize') && data.userPinned === undefined) {
        choices.push(data.taskDomain);
      }
      return pick(data);
    };
    const { manager, calls } = setup(async args => {
      if (args.runId.includes('_L1_')) {
        entered.resolve();
        await gate.promise;
        if (action === 'fail') throw new Error('partial result');
      }
      return { text: 'ready' };
    }, { modelRouter });
    const { group, donePromise } = await manager.launchGroup({ ...simpleTask, bot: { ...bot, modelRouting: {
      maxParallelWorkers: 1, pinnedRoute: { provider: 'qwen-token-plan-individual', model: 'qwen3.8-flash', reasoningEffort: 'auto' },
    } } });
    await entered.promise;
    const target = { groupId: group.groupId, botId: bot.id };
    if (action === 'steer') await manager.steer({ ...target, instruction: 'Проверь изменения подробно.' });
    if (action === 'add') await manager.addLane({ ...target, objective: 'Найди ограничения' });
    if (action === 'cancel') await manager.cancelLane({ ...target, laneId: '2' });
    gate.resolve();
    const done = await donePromise;
    assert.equal(done.parallelCalculation, action === 'fail');
    assert.equal(calls[0].route.reasoningEffort, 'low');
    assert.ok(choices.length, action);
    assert.ok(choices.every(domain => domain === 'research'), action);
    assert.equal(isSynthesis(calls.at(-1)), true);
    assert.doesNotMatch(calls.at(-1).prompt, /Cross-check every stated number/);
  }
});

test('unmerged outputs are marked in both languages and never ingested as a verified result', async t => {
  for (const [originalPrompt, label] of [['Study', /separate answers/i], ['Изучи', /ответы по отдельности/i]]) {
    const { manager, chat, memory, calls } = setup(args => {
      if (isSynthesis(args)) throw new Error('incomplete');
      return { text: args.runId.includes('_L1_') ? 'First' : 'Second' };
    });
    t.after(() => manager.dispose());
    const done = await (await manager.launchGroup({ ...task, originalPrompt })).donePromise;
    assert.equal(done.combinedAll, false);
    assert.equal(done.status, 'completed');
    const final = chat.at(-1);
    assert.match(final.text, label);
    assert.doesNotMatch(final.text, /Research Synthesis|Итоги исследования/);
    assert.match(final.text, /First[\s\S]*Second/);
    assert.equal(final.metadata.unmerged, true);
    assert.equal(final.metadata.lanesCompleted, 2);
    assert.equal(memory.length, 0);
    assert.equal(calls.length, 3);
  }
});
