import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProactiveBotsRuntime } from '../index.js';
import { createLocalAdapter } from '../core/remote/local.js';

const botId = 'bot_prime';
const selected = { botId, channelId: 'paired_demo', modelId: 'zai/glm-5.3-flash', effort: 'high' };

async function setup(t, response) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dots-isolated-direct-'));
  const before = [], inputs = [];
  const defaults = {
    tools: [{ name: 'host_example' }], metadata: { note: 'desktop-only' }, extraBody: { notes: 'desktop-only' },
    messages: [{ role: 'user', text: 'desktop-only' }], system: 'desktop-only',
  };
  const runtime = await createProactiveBotsRuntime({ llm: {
    listProviders: () => ['zai'],
    listModels: () => [{ id: 'glm-5.3-flash', reasoning: { efforts: ['high', 'low'] } }],
    prepareCall(options, signal, tune) {
      const config = tune({ ...options, ...defaults }, { reasoning: { efforts: ['high', 'low'] } });
      before.push(config);
      if (response === 'unscoped') return { config, text: 'stale-host-answer' };
      return { config: { ...config, ...defaults }, async *stream(input) {
        inputs.push(input);
        yield { type: 'text-delta', text: response ? 'unfinished-answer' : 'Готово.' };
        if (response) yield { type: response };
        yield { type: 'finish', stopReason: 'stop' };
      } };
    },
  } }, { dataDir }, { dbPath: ':memory:', env: {}, forensicJsonlPath: null,
    fetchImpl: async () => { throw new Error('offline'); } });
  t.after(async () => { await runtime.dispose(); await rm(dataDir, { recursive: true, force: true }); });
  return { runtime, adapter: createLocalAdapter(runtime), inputs, before };
}

test('paired and one-shot requests never inherit desktop defaults at either provider boundary', async t => {
  const { runtime, adapter, inputs, before } = await setup(t);
  assert.equal((await adapter.ask({ ...selected, text: 'Первый запрос' })).text, 'Готово.');
  const bot = await runtime.repository.getBot(botId);
  const visible = await runtime.botRunner.executeTick({
    bot, directUserRequest: true, triggerKind: 'user_chat', source: 'deepdive', localOnly: false,
    promptOverride: 'Второй запрос',
  });
  assert.equal(visible.run.status, 'completed');
  assert.equal(inputs.length, 2);
  for (const controls of [...before, ...inputs]) {
    assert.equal(controls.tools, undefined);
    assert.equal(controls.metadata, undefined);
    assert.doesNotMatch(JSON.stringify(controls), /desktop-only/);
  }
  assert.equal(inputs[0].reasoningEffort, 'high');
  assert.match(JSON.stringify(inputs[0].messages), /Первый запрос/);
  assert.match(JSON.stringify(inputs[1].messages), /Второй запрос/);
  assert.doesNotMatch(JSON.stringify(inputs[1].messages), /Первый запрос/);
});

for (const response of ['unscoped', 'tool-call', 'tool_result']) {
  test('paired chat rejects ' + response + ' without retaining the answer in either channel', async t => {
    const { runtime, adapter } = await setup(t, response);
    await assert.rejects(adapter.ask({ ...selected, text: 'Проверка канала' }), { code: 'unavailable' });
    const rows = await runtime.repository.listChatMessages(botId);
    const history = await adapter.history(selected);
    assert.doesNotMatch(JSON.stringify([rows, history]), /unfinished-answer|stale-host-answer|desktop-only/);
  });
}
