import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createProactiveBotsRuntime } from '../index.js';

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
