import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProactiveBotsRuntime } from '../index.js';
import { createLocalAdapter } from '../core/remote/local.js';
import { voiceChatContext } from '../core/voice-call/call-continuity.js';

const botId = 'bot_prime';
const channelId = 'paired_test';
const remote = { botId, channelId, modelId: 'zai/glm-5.3-flash' };

for (const failure of ['stream', 'budget']) {
  test('Telegram ' + failure + ' failure stays out of desktop, voice and subsequent model prompts', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'dots-telegram-failed-'));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const calls = [];
    const runtime = await createProactiveBotsRuntime({ llm: {
      listProviders: () => ['zai'],
      listModels: () => [{ id: 'glm-5.3-flash' }],
      prepareCall: config => ({ config, async *stream(input) {
        calls.push(input);
        if (calls.length === 1) {
          yield { type: 'text-delta', text: 'partial-marker' };
          if (failure === 'stream') throw new Error('provider-marker');
          yield { type: 'usage', usage: { inputTokens: 200_001, outputTokens: 2 } };
        } else {
          yield { type: 'text-delta', text: 'Готово' };
        }
      } }),
    } }, { dataDir }, { dbPath: ':memory:', env: {}, forensicJsonlPath: null });
    t.after(() => runtime.dispose());
    const adapter = createLocalAdapter(runtime);
    const { repository, botRunner } = runtime;
    await repository.appendChatMessage({ botId, role: 'user', text: 'desktop-marker' });
    await assert.rejects(adapter.ask({ ...remote, text: 'telegram-marker' }),
      { code: failure === 'stream' ? 'unavailable' : 'budget' });
    const rows = await repository.listChatMessages(botId);
    const attempted = rows.find(row => row.text === 'telegram-marker');
    assert.equal(attempted.metadata.channelId, channelId);
    const errors = rows.filter(row => row.runId === attempted.runId && row.role === 'assistant');
    const voice = await voiceChatContext(runtime, { botId, callId: 'test_call' });
    assert.ok(voice.some(row => row.text === 'desktop-marker'));
    const bot = await repository.getBot(botId);
    const desktop = await botRunner.executeTick({
      bot: { ...bot, chatConfig: { twoBeat: false } }, promptOverride: 'Привет', triggerKind: 'user_chat',
    });
    assert.equal(desktop.run.status, 'completed');
    assert.match(JSON.stringify(calls[1].messages), /desktop-marker/);
    const retry = await adapter.ask({ ...remote, text: 'Ещё раз' });
    assert.equal(retry.text, 'Готово');
    assert.equal(calls.length, 3);
    const localInput = JSON.stringify([voice, calls[1].messages]);
    const remoteInput = JSON.stringify([calls[2].messages, await adapter.history(remote)]);
    assert.doesNotMatch(localInput, /telegram-marker|provider-marker|partial-marker/);
    assert.doesNotMatch(remoteInput, /desktop-marker|provider-marker|partial-marker/);
    for (const row of errors) {
      assert.equal(row.metadata?.source, 'telegram');
      assert.equal(row.metadata?.channelId, channelId);
      assert.equal(row.metadata?.error, true);
      assert.ok(!localInput.includes(row.text));
      assert.ok(!remoteInput.includes(row.text));
    }
  });
}
