import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createProactiveBotsRuntime } from '../index.js';

const botId = 'bot_prime';

async function setup(t, workerInvoker) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-reply-history-'));
  const tools = new Map(), ctx = { tools: { register(item) {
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
  const owner = await runtime.primeHandlers.bot_get({ botId });
  assert.ok(owner.chatMessages.some(row => row.metadata?.replyTo?.quote === 'Личный фрагмент 0'));
  const normal = await add({ text: 'Открытый фрагмент' });
  const answer = await send('Объясни', { messageId: normal.id, quote: normal.text });
  assert.equal(answer.ok, true);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /Открытый фрагмент/);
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
