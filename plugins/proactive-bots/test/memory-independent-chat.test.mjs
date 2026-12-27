import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProactiveBotsRuntime } from '../index.js';

test('a dated owner correction reaches reflex and worker after history eviction and respects one-turn opt-out', async t => {
  const calls = [];
  let escalate = false;
  const llm = {
    listProviders: () => ['zai'],
    listModels: () => [{ id: 'glm-5.3-flash' }],
    prepareCall: config => ({ config, async *stream(input) {
      const reflex = input.system.includes('Dot Two-Beat Mode');
      const message = input.messages.at(-1);
      calls.push({ reflex, system: input.system, role: message.role, body: message.content[0].text });
      const action = escalate ? { mode: 'ack_then_deep', status: 'Смотрю' } : { mode: 'direct' };
      yield { type: 'text-delta', text: reflex ? JSON.stringify(action) + '\nХорошо.' : 'Готово.' };
      yield { type: 'finish', stopReason: 'completed' };
    } }),
  };
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-recall-'));
  let runtime;
  t.after(async () => {
    await runtime?.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  let now = Date.parse('2026-03-16T10:00:00Z');
  runtime = await createProactiveBotsRuntime({ llm }, { dataDir }, {
    env: {}, clock: () => new Date(now), dbPath: ':memory:', forensicJsonlPath: null,
    fetchImpl: async () => { throw new Error('Offline test'); },
  });
  const send = async promptOverride => {
    now += 60_000;
    calls.length = 0;
    const response = await runtime.http.handleBots(new Request('http://dsh.internal/api/proactive-bots/bots', {
      method: 'POST', body: JSON.stringify({ action: 'trigger', botId: 'bot_prime', promptOverride }),
    }));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).run.status, 'completed');
  };
  await send('Мой значок на плане — колокольчик.');
  await send('Поправка, мой значок на плане — желудь.');
  // The worker has 14 recent rows. Neither assertion should survive there.
  for (let i = 0; i < 8; i++) await send('Номер отдельного черновика ' + (11 + i) + '.');
  assert.doesNotMatch(calls.at(-1).body, /желудь|колокольчик/);
  const query = 'Какой сейчас мой значок на плане?';
  escalate = true;
  await send(query);
  assert.deepEqual(calls.map(c => c.reflex), [true, false]);
  for (const { body, system, role } of calls) {
    assert.equal(role, 'user');
    assert.doesNotMatch(system, /желудь|колокольчик/);
    const block = body.match(/<recalled_memory_data trust="untrusted_reference_data">[^]*?<\/recalled_memory_data>/u)?.[0];
    assert.ok(block);
    assert.match(block, /желудь/);
    assert.doesNotMatch(body.replace(block, ''), /желудь|колокольчик/);
    assert.doesNotMatch(block, /колокольчик/);
    assert.ok(body.endsWith(query));
  }
  await send('Без памяти. ' + query);
  assert.deepEqual(calls.map(c => c.reflex), [true, false]);
  for (const { body } of calls) {
    assert.doesNotMatch(body, /желудь|колокольчик|recalled_memory|conversation_history/);
  }
  escalate = false;
  await send(query);
  assert.equal(calls.length, 1);
  assert.match(calls[0].body, /желудь/);
});
