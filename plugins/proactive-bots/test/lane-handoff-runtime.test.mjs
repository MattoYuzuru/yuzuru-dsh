import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createProactiveBotsRuntime } from '../index.js';
import { ProactiveJobsAnchor } from '../core/execution/jobs-anchor.js';
import { isConversationTurn } from '../core/execution/chat-progress.js';

const botId = 'bot_prime';

async function setup(t, { ctx = {}, ...overrides } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-lane-runtime-'));
  const runtime = await createProactiveBotsRuntime(ctx, { dataDir }, {
    env: {}, dbPath: ':memory:', forensicJsonlPath: null,
    fetchImpl: async () => { throw new Error('offline'); }, ...overrides,
  });
  t.after(async () => {
    await runtime.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  const bot = await runtime.repository.getBot(botId);
  const send = async (promptOverride, options) => {
    const res = await runtime.http.handleBots(new Request('http://dsh.internal/api/proactive-bots/bots', {
      method: 'POST', body: JSON.stringify({ action: 'trigger', botId, promptOverride, ...options }),
    }));
    return res.json();
  };
  return { runtime, bot, send };
}

test('desktop status uses the last visible run even if private channel turns arrived more recently', async t => {
  const { runtime, send } = await setup(t);
  const repo = runtime.repository;
  const add = async (id, metadata, seconds) => {
    const startedAt = new Date(Date.UTC(2026, 11, 1, 0, 0, seconds)).toISOString();
    await repo.saveRun({ id, botId, startedAt, triggerKind: 'user_chat', status: 'executing' });
    await repo.appendChatMessage({ botId, role: 'user', runId: id, text: id, metadata, createdAt: startedAt });
  };
  await add('secret-telegram', { source: 'telegram', channelId: 'private' }, 1);
  await add('secret-screen', { source: 'deepdive' }, 2);
  const empty = await send('Статус?');
  assert.equal(empty.kind, 'task_status');
  assert.equal(empty.chatMessage.metadata.targetRunId, undefined);
  assert.doesNotMatch(empty.chatMessage.text, /secret/);
  await add('desktop', {}, 3);
  await add('secret-other', { channelId: 'side' }, 4);
  await add('secret-second', { source: 'deepdive', localOnly: true }, 5);
  const stale = await send('Статус?');
  assert.equal(stale.chatMessage.metadata.targetRunId, 'desktop');
  assert.match(stale.chatMessage.text, /Не могу подтвердить/);
  assert.doesNotMatch(stale.chatMessage.text, /secret/);
});

test('cancelling the final lane reports that no active lanes remain', { timeout: 3000 }, async t => {
  const { runtime, bot, send } = await setup(t, { workerInvoker: () => new Promise(() => {}) });
  const { donePromise } = await runtime.laneManager.launchGroup({
    bot, maxParallel: 1, originalPrompt: 'Сравни варианты', lanes: ['План', 'Сроки'],
  });
  const first = await send('Останови поток 1');
  assert.match(first.replyMessage.text, /продолжают работу/);
  const last = await send('Останови поток 2');
  assert.match(last.replyMessage.text, /Активных потоков больше нет/);
  assert.equal((await donePromise).status, 'cancelled');
  assert.equal(runtime.jobsAnchor.active.size, 0);
});

test('a reply steers only the quoted group, even after another starts, and cannot revive a stopped group', { timeout: 3000 }, async t => {
  const calls = [];
  const { runtime, bot, send } = await setup(t, {
    workerInvoker: ({ runId }) => { calls.push(runId); return new Promise(() => {}); },
  });
  const launch = originalPrompt => runtime.laneManager.launchGroup({
    bot, maxParallel: 1, originalPrompt, lanes: ['Безопасность', 'Качество'],
  });
  const first = await launch('Сравни редакторы');
  const other = await launch('Сравни телефоны');
  const groupId = first.group.groupId;
  const replyTo = {
    messageId: first.ackMessage.id, quote: 'Безопасность', groupId: other.group.groupId,
  };
  const note = await send('В потоке 2 учти удобство', { replyTo, async: true });
  assert.equal(note.steered, true);
  assert.equal(note.laneResult.group.groupId, groupId);
  assert.equal(note.laneResult.note.laneId, 'lane_2');
  assert.equal(isConversationTurn(note.userMessage), false);
  assert.equal(isConversationTurn(note.replyMessage), false);
  const stop = await send('Останови поток 1', { replyTo });
  assert.equal(stop.kind, 'cancel_lane');
  assert.equal(stop.laneResult.group.groupId, groupId);
  assert.equal(isConversationTurn(stop.replyMessage), false);
  assert.equal((await send('Останови все потоки', { replyTo })).kind, 'cancel');
  assert.equal((await first.donePromise).status, 'cancelled');
  const messages = await runtime.repository.listChatMessages(botId);
  assert.equal((await send('Останови поток 2', { replyTo })).ok, false);
  assert.deepEqual(await runtime.repository.listChatMessages(botId), messages);
  const active = runtime.laneManager.getActiveGroup(botId);
  assert.equal(active.groupId, other.group.groupId);
  assert.equal(active.steeringNotes.length, 0);
  assert.ok(active.lanes.every(lane => ['queued', 'running'].includes(lane.status)));
  assert.ok(calls.every(id => id.includes('_L')));
  await runtime.laneManager.cancelAll();
  await other.donePromise;
});

test('direct research controls stop protected input before dispatch, acknowledgement or steering', async t => {
  const tools = new Map(), calls = [];
  const { runtime, bot } = await setup(t, {
    ctx: { tools: { register(item) { tools.set(item.name, item); return () => tools.delete(item.name); } } },
    workerInvoker: args => { calls.push(args.prompt); return new Promise(() => {}); },
  });
  runtime.agentBotRegistry.set('worker', botId);
  const marker = 'synthetic-protected-input';
  runtime.redactor.registerSecret('fixture', marker);
  const post = async (handler, body) => {
    const res = await runtime.http[handler](new Request('http://dsh.internal/', {
      method: 'POST', body: JSON.stringify({ botId, ...body }),
    }));
    assert.equal(res.status, 403);
    assert.ok(!(await res.text()).includes(marker));
  };
  await post('handleLanes', { action: 'launch', originalPrompt: marker });
  await post('handleLanes', { action: 'launch', lanes: ['Цена', { title: 'План', objective: marker }] });
  assert.equal(calls.length, 0);
  const { group, donePromise } = await runtime.laneManager.launchGroup({
    bot, maxParallel: 1, originalPrompt: 'Сравни редакторы', lanes: ['План', 'Сроки'],
  });
  const spec = { botId, groupId: group.groupId, laneId: 'lane_2', instruction: 'Учти ' + marker };
  await post('handleLanes', { ...spec, action: 'steer' });
  await post('handleLanes', { ...spec, action: 'add_lane', title: 'Цена', objective: marker });
  await post('handleBots', { ...spec, action: 'steer_lane' });
  await assert.rejects(tools.get('bot_lanes_manage').execute({ ...spec, action: 'steer' }, { agentId: 'worker' }));
  const active = runtime.laneManager.getActiveGroup(bot.id);
  assert.equal(active.lanes.length, 2);
  assert.equal(active.steeringNotes.length, 0);
  const messages = await runtime.repository.listChatMessages(botId);
  assert.ok(!JSON.stringify([active, calls, messages, runtime.eventBus.eventsSince()]).includes(marker));
  await runtime.laneManager.cancelAll();
  await donePromise;
});

for (const stage of ['prompt', 'steering', 'new lane']) {
  test('a memory opt-out in the ' + stage + ' applies to the whole research result', async t => {
    const gate = Promise.withResolvers();
    const { runtime, bot } = await setup(t, {
      workerInvoker: async () => { await gate.promise; return { text: 'Результаты готовы.' }; },
    });
    const writes = [];
    runtime.memoryIngestor.ingestTurn = async args => { writes.push(args); };
    const parentRunId = 'parent-run';
    const { group, donePromise } = await runtime.laneManager.launchGroup({
      bot, parentRunId, maxParallel: 1, lanes: ['План', 'Сроки'],
      originalPrompt: stage === 'prompt' ? 'Сравни варианты, не запоминай' : 'Сравни варианты',
    });
    const spec = { botId, groupId: group.groupId };
    assert.equal(group.privateHistory, stage === 'prompt');
    if (stage === 'steering') await runtime.laneManager.steer({ ...spec, instruction: 'Учти скидку, не запоминай' });
    if (stage === 'new lane') await runtime.laneManager.addLane({ ...spec, objective: 'Сравни ещё цены без сохранения' });
    assert.ok(runtime.sqliteStore.isHistorySuppressed(botId, parentRunId));
    assert.ok(runtime.sqliteStore.isHistorySuppressed(botId, group.groupId));
    gate.resolve();
    const final = await donePromise;
    assert.equal(final.status, 'completed');
    assert.equal(final.privateHistory, true);
    assert.equal(writes.length, 0);
    assert.equal(runtime.laneManager.listGroups(botId)[0].privateHistory, true);
    const last = (await runtime.repository.listChatMessages(botId)).at(-1);
    assert.equal(last.runId, parentRunId);
    assert.equal(last.metadata.beat, 'multi_lane_synthesis');
  });
}

for (const stage of ['create', 'start', 'worker', 'wait', 'dispose']) {
  test('a stalled ' + stage + ' cannot starve the next research lane or deliver a late result', { timeout: 3000 }, async t => {
    const gate = Promise.withResolvers();
    let blocked = false, attached = 0, disposed = 0, created = 0;
    async function pause(phase) {
      if (stage !== phase || blocked) return;
      blocked = true;
      await gate.promise;
    }
    const jobsAnchor = new ProactiveJobsAnchor({ agents: { async create({ setup, sessionId }) {
      created++;
      await pause('create');
      setup({ jobs: { attachController() { attached++; return () => attached--; } } });
      return { agent: { id: sessionId }, async dispose() { await pause('dispose'); disposed++; } };
    } } }, {
      async start(job) { await pause('start'); job.run(); return job.owner; },
      async wait() { await pause('wait'); },
    });
    const calls = [];
    const { runtime, bot } = await setup(t, {
      jobsAnchor, workerInvoker: async ({ runId, signal }) => {
        calls.push({ runId, signal });
        await pause('worker');
        return { text: runId.includes('_L1_') ? 'Первый результат' : 'Проверено' };
      },
    });
    t.after(() => gate.resolve());
    // Narrow only the in-memory bot's budget. A single slot makes a leaked
    // parent, stalled registration or hung cleanup block the next real worker.
    bot.governance.budgets.maxWallClockMs = 50;
    const { donePromise } = await runtime.laneManager.launchGroup({
      bot, maxParallel: 1, originalPrompt: 'Сравни варианты', lanes: ['План', 'Сроки'],
    });
    const done = await donePromise;
    assert.ok(blocked);
    assert.equal(done.lanes[1].status, 'completed');
    assert.equal(done.status, 'completed');
    assert.equal(jobsAnchor.active.size, 0);
    assert.equal(runtime.laneManager._workerPools.size, 0);
    const before = await runtime.repository.listChatMessages(botId);
    gate.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attached, 0);
    assert.equal(disposed, created);
    assert.deepEqual(await runtime.repository.listChatMessages(botId), before);
    const first = calls.filter(c => c.runId.includes('_L1_'));
    if (stage === 'create' || stage === 'start') assert.equal(first.length, 0);
    if (stage === 'worker') assert.ok(first[0].signal.aborted);
    if (['create', 'start', 'worker'].includes(stage)) {
      assert.equal(done.lanes[0].status, 'failed');
      assert.doesNotMatch(JSON.stringify(before), /Первый результат/);
    }
  });
}
