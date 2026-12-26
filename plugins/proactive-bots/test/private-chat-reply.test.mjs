import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createProactiveBotsRuntime } from '../index.js';
import { voiceChatContext } from '../core/voice-call/call-continuity.js';
import { createLocalAdapter } from '../core/remote/local.js';

const botId = 'bot_prime';

async function setup(t, workerInvoker, llm) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-reply-history-'));
  const tools = new Map(), ctx = { llm, tools: { register(item) {
    tools.set(item.name, item);
    return () => tools.delete(item.name);
  } } };
  const runtime = await createProactiveBotsRuntime(ctx, { dataDir }, {
    env: {}, dbPath: ':memory:', forensicJsonlPath: null, workerInvoker,
    fetchImpl: async () => { throw new Error('offline'); },
  });
  t.after(async () => {
    await runtime.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  runtime.agentBotRegistry.set('test', botId);
  const invoke = (name, args) => tools.get(name).execute({ botId, ...args }, { agentId: 'test' });
  const send = async (promptOverride, replyTo, async = false) => {
    const res = await runtime.http.handleBots(new Request('http://dsh.internal/api/proactive-bots/bots', {
      method: 'POST', body: JSON.stringify({ action: 'trigger', botId, promptOverride, replyTo, async }),
    }));
    return res.json();
  };
  return { runtime, invoke, send };
}

test('one-use and suppressed content cannot be replayed via replies, saved previews, status or registered tools', async t => {
  const seen = [];
  const { runtime, invoke, send } = await setup(t, async ({ prompt }) => {
    seen.push(prompt);
    return { text: 'Готово' };
  });
  const add = row => runtime.repository.appendChatMessage({ botId, role: 'user', ...row });
  runtime.sqliteStore.suppressHistory(botId, 'hidden');
  for (const [index, fields] of [
    { runId: 'hidden' }, { metadata: { targetRunId: 'hidden' } },
    { callId: 'hidden', role: 'call_summary' }, { metadata: { source: 'deepdive', localOnly: false } },
    { metadata: { source: 'telegram' } }, { metadata: { channelId: 'paired' } },
    { metadata: { beat: 'lane_steer' } }, { metadata: { localOnly: true } },
  ].entries()) {
    const text = 'Личный фрагмент ' + index;
    const row = await add({ ...fields, text });
    const replyTo = { messageId: row.id, quote: text };
    const count = (await runtime.repository.listChatMessages(botId)).length;
    assert.equal((await send('Статус?', replyTo)).ok, false);
    assert.equal((await send('Объясни', replyTo, true)).ok, false);
    await assert.rejects(invoke('bot_trigger_now', { promptOverride: 'Напомни', replyTo }));
    assert.equal((await runtime.repository.listChatMessages(botId)).length, count);
    await add({ text: 'Сохранённый ответ', metadata: { replyTo, legacy: true } });
  }
  assert.equal(seen.length, 0);
  const tool = await invoke('bot_get', { includeRecentRuns: 100 });
  assert.doesNotMatch(JSON.stringify(tool), /Личный фрагмент/);
  assert.equal(tool.chatMessages.length, 8);
  assert.ok(tool.chatMessages.every(row => row.metadata.legacy && !row.metadata.replyTo));
  const chat = await invoke('bot_sessions_query', { action: 'chat' });
  assert.equal(chat.count, 8);
  assert.doesNotMatch(JSON.stringify(chat), /Личный фрагмент/);
  const owner = await runtime.primeHandlers.bot_get({ botId });
  assert.ok(owner.chatMessages.some(row => row.metadata?.replyTo?.quote === 'Личный фрагмент 0'));
  const normal = await add({ text: 'Открытый фрагмент' });
  const answer = await send('Объясни', { messageId: normal.id, quote: normal.text });
  assert.equal(answer.ok, true);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /Открытый фрагмент/);
});

test('agent call lists, exact records and audit explanations omit suppressed rows while retaining ordinary records', async t => {
  const { runtime, invoke } = await setup(t);
  for (const id of ['private', 'public']) {
    const summary = id + '-marker';
    const callId = 'call_' + id;
    await runtime.repository.saveCallRecord({ callId, botId, summary, transcript: [{ role: 'user', text: summary }] });
    await runtime.repository.saveRun({ id, botId, triggerKind: 'user_chat', status: 'completed', summary });
    await runtime.auditLedger.append({ botId, runId: id, actionType: 'test', redactedSummary: summary });
  }
  runtime.sqliteStore.suppressHistory(botId, 'private');
  runtime.sqliteStore.suppressHistory(botId, 'call_private');
  const records = await invoke('bot_get', { includeRecentRuns: 10 });
  assert.deepEqual(records.callRecords.map(call => call.callId), ['call_public']);
  assert.doesNotMatch(JSON.stringify(records), /private-marker/);
  const calls = await invoke('bot_sessions_query', { action: 'calls', sessionId: 'call_private' });
  assert.deepEqual(calls.calls.map(call => call.summary), ['public-marker']);
  const inspect = sessionId => invoke('bot_sessions_query', { action: 'inspect', sessionId });
  assert.equal((await inspect('call_public')).call.transcript[0].text, 'public-marker');
  await assert.rejects(inspect('call_private'), /Call unavailable/);
  await assert.rejects(inspect('call_missing'), /Call unavailable/);
  const hidden = await invoke('bot_audit_query', { explainRunId: 'private' });
  assert.equal(hidden.count, 0);
  assert.equal(hidden.runExplanation, null);
  const report = await invoke('bot_audit_query', { explainRunId: 'public' });
  assert.equal(report.runExplanation.summary, 'public-marker');
  assert.equal(report.events[0].redactedSummary, 'public-marker');
  const owner = await runtime.primeHandlers.bot_audit_query({ botId, explainRunId: 'private' });
  assert.equal(owner.runExplanation.summary, 'private-marker');
  assert.equal(owner.events[0].redactedSummary, 'private-marker');
  assert.equal(owner.chainVerification.valid, true);
});

test('the owner can cancel private research by replying, without disclosing its acknowledgement to a worker', { timeout: 3000 }, async t => {
  const calls = [];
  const { runtime, invoke, send } = await setup(t, ({ runId }) => { calls.push(runId); return new Promise(() => {}); });
  const { group, ackMessage, donePromise } = await runtime.laneManager.launchGroup({
    bot: await runtime.repository.getBot(botId), parentRunId: 'parent', originalPrompt: 'Не запоминай, сравни',
    ackText: 'Приватная задача', lanes: ['План', 'Даты'],
  });
  const replyTo = { messageId: ackMessage.id, quote: ackMessage.text };
  assert.equal((await send('Расскажи ещё', replyTo)).ok, false);
  assert.equal((await invoke('bot_lanes_manage', { action: 'list' })).groups.length, 0);
  await assert.rejects(invoke('bot_lanes_manage', { action: 'cancel_group', groupId: group.groupId }));
  assert.equal((await send('Останови все потоки', replyTo)).steered, true);
  assert.equal((await donePromise).status, 'cancelled');
  assert.ok(calls.every(id => id.includes('_L')));
  assert.doesNotMatch(JSON.stringify(await invoke('bot_get', {})), /Приватная задача/);
});

test('Telegram provider and paired history keep ordinary channel turns but exclude suppressed or local-only text', async t => {
  const inputs = [];
  const { runtime } = await setup(t, undefined, {
    listProviders: () => ['zai'], listModels: () => [{ id: 'glm-5.3-flash' }],
    prepareCall: config => ({ config, async *stream(input) {
      inputs.push(input);
      yield { type: 'text-delta', text: 'Принято.' };
      yield { type: 'finish', stopReason: 'completed' };
    } }),
  });
  const remote = { botId, channelId: 'paired_test', modelId: 'zai/glm-5.3-flash' };
  const adapter = createLocalAdapter(runtime);
  const metadata = { source: 'telegram', channelId: remote.channelId };
  runtime.sqliteStore.suppressHistory(botId, 'hidden');
  for (const fields of [
    { metadata, runId: 'hidden' },
    { metadata: { ...metadata, targetRunId: 'hidden' } },
    { metadata: { ...metadata, groupId: 'hidden' } },
    { metadata: { ...metadata, localOnly: true } },
    { metadata: { ...metadata, channelId: 'other' } },
    { metadata: { source: 'deepdive' } },
    {},
  ]) await runtime.repository.appendChatMessage({ botId, role: 'user', text: 'Приватная запись', ...fields });
  await runtime.repository.appendChatMessage({ botId, role: 'user', text: 'Сообщение канала', metadata });
  await runtime.repository.appendChatMessage({ botId, role: 'assistant', text: 'Ответ из канала', metadata });
  await adapter.ask({ ...remote, text: 'Сделай вывод' });
  assert.equal(inputs.length, 1);
  for (const rows of [inputs, await adapter.history(remote)]) {
    assert.match(JSON.stringify(rows), /Сообщение канала/);
    assert.match(JSON.stringify(rows), /Ответ из канала/);
    assert.doesNotMatch(JSON.stringify(rows), /Приватная запись/);
  }
});

test('a private asynchronous request is suppressed before its first publication, even while startup waits', { timeout: 3000 }, async t => {
  const { runtime, invoke, send } = await setup(t, async () => ({ text: 'Принято.' }));
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  const getTriggers = runtime.repository.getTriggers.bind(runtime.repository);
  runtime.repository.getTriggers = async id => { arrived.resolve(); await release.promise; return getTriggers(id); };
  const publication = [];
  runtime.eventBus.subscribe(e => {
    if (e.type === 'chat/message' && e.payload.role === 'user') {
      publication.push(runtime.sqliteStore.isHistorySuppressed(botId, e.payload.runId));
    }
  });
  const accepted = send('Не запоминай, проверь приватный расчёт', undefined, true);
  try {
    await arrived.promise;
    const active = await invoke('bot_get', { includeTriggers: false });
    assert.deepEqual(publication, [true]);
    assert.doesNotMatch(JSON.stringify(active), /приватный расчёт/);
  } finally {
    release.resolve();
    assert.ok((await accepted).accepted);
  }
});

test('multi-task status keeps ordinary titles and cannot copy a private prompt into a public reply', { timeout: 3000 }, async t => {
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  let count = 0;
  const { runtime, invoke, send } = await setup(t, async () => {
    if (++count === 2) arrived.resolve();
    await release.promise;
    return { text: 'Принято.' };
  });
  const turns = [send('Не запоминай, проверь приватный расчёт'), send('Проверь открытое расписание')];
  try {
    await arrived.promise;
    const status = await send('Статус?');
    assert.match(status.chatMessage.text, /Активных задач 2/);
    assert.match(status.chatMessage.text, /открытое расписание/);
    assert.doesNotMatch(status.chatMessage.text, /приватный расчёт/);
    assert.doesNotMatch(JSON.stringify(await invoke('bot_get', {})), /приватный расчёт/);
    const owner = await runtime.repository.listChatMessages(botId);
    assert.ok(owner.some(row => row.text.includes('приватный расчёт')));
  } finally {
    release.resolve();
    await Promise.all(turns);
  }
});

test('ordinary provider messages and voice history exclude suppressed calls and groups without run IDs', async t => {
  const fast = [], deep = [];
  const { runtime } = await setup(t, undefined, {
    listProviders: () => ['zai'], listModels: () => [{ id: 'glm-5.3-flash' }],
    prepareCall: config => ({ config, async *stream(input) {
      deep.push(input);
      yield { type: 'text-delta', text: 'Подтверждаю.' };
      yield { type: 'finish', stopReason: 'completed' };
    } }),
  });
  runtime.botRunner.fastChatInvoker = async args => { fast.push(args); return '{"mode":"direct"}\nОтвет'; };
  runtime.sqliteStore.suppressHistory(botId, 'hidden');
  for (const fields of [
    { role: 'call_summary', callId: 'hidden' },
    { metadata: { groupId: 'hidden', beat: 'multi_lane_synthesis' } },
    { metadata: { source: 'deepdive' } },
    { metadata: { source: 'telegram' } },
    { metadata: { beat: 'lane_steer' } },
    { metadata: { localOnly: true } },
  ]) await runtime.repository.appendChatMessage({ botId, role: 'user', text: 'Приватная пометка', ...fields });
  await runtime.repository.appendChatMessage({
    botId, role: 'user', text: 'Видимая пометка',
    metadata: { replyTo: { messageId: 'old', quote: 'Приватная пометка' } },
  });
  const voice = await voiceChatContext({ repository: runtime.repository, servicesRef: runtime }, { botId, callId: 'other' });
  const manifest = await runtime.repository.getBot(botId);
  for (const twoBeat of [true, false]) {
    const bot = { ...manifest, chatConfig: { twoBeat } };
    const result = await runtime.botRunner.executeTick({ bot, promptOverride: 'Какой сегодня день?', triggerKind: 'user_chat' });
    assert.equal(result.run.status, 'completed');
  }
  for (const [phase, input] of Object.entries({ fast, deep, voice })) {
    const data = JSON.stringify(input);
    assert.ok(data.includes('Видимая пометка'), phase + ' missed ordinary conversation');
    assert.ok(!data.includes('Приватная пометка'), phase + ' included a private row');
  }
});
