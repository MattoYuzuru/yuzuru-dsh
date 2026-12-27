import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createProactiveBotsRuntime } from '../index.js';
import { commands } from '../core/remote/shared/panels.js';

const ownerId = 123456;
const botId = 'bot_prime';
const path = '/api/proactive-bots/remote';

async function until(predicate, label) {
  for (let i = 0; i < 500; i++) {
    if (await predicate()) return;
    await sleep(10);
  }
  assert.fail('Timed out waiting for ' + label);
}

// Real registry, HTTP handlers, Telegram polling, private store and BotRunner.
// All HTTP requests terminate in this function, including after a hot restart.
async function fixture(t, { taskTimeoutMs, verify, nowFn = Date.now } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-runtime-telegram-'));
  const token = '7654321:' + randomUUID();
  const calls = [], sent = [], offsets = [], queue = [], workers = [];
  const release = Promise.withResolvers();
  let active, menu = commands('local');

  async function fetchImpl(url, { signal, body }) {
    signal.throwIfAborted();
    const method = url.split('/').at(-1);
    const data = JSON.parse(body);
    const ok = result => Response.json({ ok: true, result });
    switch (method) {
      case 'getMe':
        await verify?.(signal);
        return ok({ id: 7654321, username: 'test_dots', is_bot: true });
      case 'getWebhookInfo': return ok({ url: '' });
      case 'getMyCommands': return ok(menu);
      case 'deleteMyCommands': menu = []; return ok(true);
      case 'getUpdates':
        offsets.push(data.offset);
        return ok(queue.splice(0));
      case 'sendChatAction': return ok(true);
      case 'sendMessage':
      case 'editMessageText':
        sent.push(data);
        return ok({ message_id: data.message_id ?? sent.length + 100 });
      default: throw new Error('Unexpected method');
    }
  }

  async function open() {
    const routes = new Map();
    const runtime = await createProactiveBotsRuntime({
      connection: { fetch: { register(route) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      } } },
      llm: {
        listProviders: () => ['zai'],
        listModels: () => [{ id: 'glm-5.3-flash' }],
        prepareCall: config => ({ config, async *stream(input) {
          calls.push(input);
          if (calls.length === 1) {
            yield { type: 'text-delta', text: 'partial-marker' };
            await release.promise; // Simulates a provider returning after cancellation.
            yield { type: 'text-delta', text: 'late-marker' };
          } else yield { type: 'text-delta', text: 'Ответ №2 <принят>' };
        } }),
      },
      subagents: { startActivation(spec) { workers.push(spec); throw new Error('no worker'); } },
    }, { dataDir }, { dbPath: ':memory:', dataDir, env: {}, forensicJsonlPath: null, fetchImpl, taskTimeoutMs, nowFn });
    active = runtime;
    async function request(body, target = path) {
      const response = await routes.get(target).fetch(new Request('http://dsh.internal' + target,
        body ? { method: 'POST', body: JSON.stringify(body) } : {}));
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const result = await response.json();
      assert.equal(JSON.stringify(result).includes(token), false);
      return result;
    }
    const connect = (owner = ownerId) => request({ action: 'connect', ownerId: owner, token, botId });
    return { runtime, routes, connect, request, status: async () => (await request()).status };
  }

  function message(id, text, from = ownerId) {
    return { update_id: id, message: {
      date: Math.floor(nowFn() / 1000), message_id: id, from: { id: from, is_bot: false },
      chat: { id: from, type: 'private' }, text,
    } };
  }
  t.after(async () => {
    release.resolve();
    await active?.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  return { ...await open(), open, release, calls, offsets, queue, sent, workers, message, dataDir };
}

test('hot shutdown fences an unfinished Telegram stream and resumes at the committed update', async t => {
  const f = await fixture(t);
  assert.equal((await f.status()).enabled, false);
  assert.equal(f.offsets.length, 0);
  const first = f.message(41, 'Первый запрос');
  f.queue.push(f.message(40, 'other-owner-marker', ownerId + 1), first);
  assert.ok((await f.connect()).ok);
  await until(() => f.calls.length, 'first stream');
  assert.match(JSON.stringify(f.calls[0].messages), /Первый запрос/);
  assert.ok((await f.status()).running);
  await f.runtime.dispose();
  assert.ok(f.calls[0].signal.aborted);
  assert.ok(!f.routes.has(path));

  const cursor = f.offsets.length;
  const next = await f.open();
  await until(() => f.offsets.length > cursor, 'poll after reload');
  assert.equal(f.offsets[cursor], 42);
  assert.ok((await next.status()).interrupted);
  f.release.resolve();
  f.queue.push(first, f.message(42, 'Числа 01, 02 и 03\nОставь порядок.'));
  await until(() => f.sent.some(row => row.text.includes('Ответ №2')), 'fresh reply');
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(input => !input.tools));
  assert.deepEqual(f.workers, []);
  assert.ok(f.calls[1].messages.at(-1).content[0].text.endsWith('Числа 01, 02 и 03\nОставь порядок.'));
  assert.ok(f.sent.every(row => row.chat_id === String(ownerId)));
  assert.match(f.sent.at(-1).text, /Ответ №2 &lt;принят&gt;/);
  assert.doesNotMatch(JSON.stringify([f.sent, f.calls]), /partial-marker|late-marker|other-owner-marker/);
  assert.equal((await next.status()).interrupted, false);

  const reset = await next.request({ action: 'reset' }, '/api/proactive-bots/onboarding');
  assert.ok(reset.ok);
  assert.equal((await next.status()).enabled, false);
  assert.ok(!(await readdir(join(f.dataDir, 'telegram-remote'))).includes('remote.key'));
  await next.runtime.dispose();
  const clean = await f.open();
  assert.equal((await clean.status()).ownerId, null);
});

test('the Telegram deadline aborts a pending model and releases the chat for a new question', async t => {
  const f = await fixture(t, { taskTimeoutMs: 1000 });
  f.queue.push(f.message(1, 'Задание'));
  assert.ok((await f.connect()).ok);
  await until(() => f.sent.some(row => row.text.includes('слишком много времени')), 'timeout notice');
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0].signal.aborted);
  await until(async () => !(await f.status()).running, 'idle status');
  f.queue.push(f.message(2, 'Продолжим'));
  await until(() => f.sent.some(row => row.text.includes('Ответ №2')), 'second reply');
  f.release.resolve();
  await sleep(0);
  assert.equal(f.calls.length, 2);
  const rows = await f.runtime.repository.listChatMessages(botId);
  assert.doesNotMatch(JSON.stringify([f.sent, rows]), /partial-marker|late-marker/);
  assert.equal(rows.filter(row => row.role === 'assistant' && row.metadata?.source === 'telegram').length, 1);
});

test('reset cancels an unverified pairing before it can persist or start a poll', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers();
  const f = await fixture(t, { verify: signal => new Promise((resolve, reject) => {
    entered.resolve(signal);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) });
  const pending = f.connect();
  const signal = await entered.promise;
  const result = await f.request({ action: 'reset' }, '/api/proactive-bots/onboarding');
  assert.ok(result.ok);
  assert.ok(signal.aborted);
  assert.equal((await pending).ok, false);
  assert.equal((await f.status()).enabled, false);
  await f.runtime.dispose();
  const next = await f.open();
  assert.equal((await next.status()).ownerId, null);
  assert.deepEqual(f.offsets, []);
});

test('renewal replaces the code and an expired pending owner is not restored after a restart', async t => {
  let now = Date.now();
  const f = await fixture(t, { nowFn: () => now });
  const first = await f.connect('');
  assert.ok(first.pairingCode);
  now += 60_000;
  const renewed = await f.request({ action: 'renew' });
  assert.ok(renewed.pairingCode && renewed.pairingCode !== first.pairingCode);
  assert.ok(renewed.status.expiresAt > first.status.expiresAt);
  await f.runtime.dispose();

  // Only the renewed code may nominate an owner, and nomination alone does
  // not grant chat access. A second sender cannot replace a pending owner.
  now = first.status.expiresAt - 1000;
  f.queue.push(
    f.message(1, '/start ' + first.pairingCode, ownerId + 1),
    f.message(2, '/start ' + renewed.pairingCode),
    f.message(3, '/start ' + renewed.pairingCode, ownerId + 2),
    f.message(4, 'Привет'),
    f.message(5, '/history'),
  );
  const pending = await f.open();
  await until(() => f.offsets.includes(6), 'unconfirmed updates consumed');
  const status = await pending.status();
  assert.equal(status.pendingOwnerId, String(ownerId));
  assert.equal(status.ownerId, null);
  assert.ok(!JSON.stringify(status).includes(renewed.pairingCode));
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.sent, []);
  now = renewed.status.expiresAt;
  assert.equal((await pending.request({ action: 'confirm', ownerId })).ok, false);
  await pending.runtime.dispose();

  const polls = f.offsets.length;
  const next = await f.open();
  const expired = await next.status();
  assert.equal(expired.enabled, false);
  assert.equal(expired.pendingOwnerId, null);
  assert.equal(expired.ownerId, null);
  assert.equal(expired.error, 'expired');
  assert.equal(f.offsets.length, polls);
  assert.ok(!(await readdir(join(f.dataDir, 'telegram-remote'))).includes('remote.key'));
});
