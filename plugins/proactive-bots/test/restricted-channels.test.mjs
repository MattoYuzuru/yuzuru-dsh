import test from 'node:test';
import assert from 'node:assert/strict';
import { createProactiveBotsRuntime } from '../index.js';

async function fixture(t) {
  const calls = [], workers = [];
  const runtime = await createProactiveBotsRuntime({
    llm: {
      listProviders: () => ['zai'],
      listModels: () => [{ id: 'glm-5.3-flash' }],
      prepareCall: config => ({ config, async *stream(input) {
        calls.push(input);
        yield { type: 'text-delta', text: 'Noted' };
      } }),
    },
    subagents: { startActivation(spec) {
      workers.push(spec);
      return { result: Promise.resolve({ status: 'completed', text: 'A new answer' }) };
    } },
    localMcpScope: { setAgentPolicy() {}, clearAgentPolicy() {} },
  }, {}, { env: {}, dbPath: ':memory:', forensicJsonlPath: null });
  t.after(() => runtime.dispose());
  const bot = await runtime.repository.getBot('bot_prime');
  const run = options => runtime.botRunner.executeTick({
    bot, promptOverride: 'Choose B', triggerKind: 'user_chat', trustedUserText: true, ...options,
  });
  return { calls, workers, runtime, run, bot };
}

test('click replies cannot spawn tools, parallel tasks or trusted memory, even when prompted to', async t => {
  const { calls, workers, runtime, run } = await fixture(t);
  let ingested = 0;
  runtime.memoryIngestor.ingestTurn = async () => ingested++;
  const result = await run({ source: 'surface', promptOverride: 'Search the web in parallel and run a script.' });
  assert.equal(result.run.status, 'completed', result.run.summary);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tools, undefined);
  assert.equal(workers.length, 0);
  assert.equal(ingested, 0);
  assert.equal(result.chatMessage.metadata.tainted, true);
  assert.equal(result.userMessage.metadata.source, 'surface');
});

test('a remote turn is read-only and its context cannot include an earlier pairing or desktop chat', async t => {
  const { calls, workers, runtime, run, bot } = await fixture(t);
  await assert.rejects(run({ source: 'telegram' }), /unpaired_telegram_channel/);
  const post = channelId => run({ source: 'telegram', channelId, promptOverride: 'What did I choose? ' + channelId });
  await runtime.repository.appendChatMessage({ botId: bot.id, role: 'user', text: 'desktop_private_7316' });
  assert.equal((await post('old_01')).run.status, 'completed');
  const reply = await post('fresh_02');
  assert.equal(reply.run.status, 'completed', reply.run.summary);
  assert.equal(workers.length, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].tools, undefined);
  assert.doesNotMatch(JSON.stringify(calls[1]), /desktop_private_7316|old_01/);
  const local = await run({ noTools: true, promptOverride: 'hello desktop' });
  assert.equal(local.run.status, 'completed',local.run.summary);
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /fresh_02|old_01/);
  assert.equal(reply.userMessage.metadata.channelId, 'fresh_02');
  assert.equal(reply.chatMessage.metadata.source, 'telegram');
  assert.equal(reply.chatMessage.metadata.channelId, 'fresh_02');
  assert.equal(reply.chatMessage.metadata.tainted, true);
});
